import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseAuthStore, SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import {
  CafLinkService,
  CafRefusal,
  CafSignInManager,
  CafWaiting,
  SupabaseCafLinkStore,
  currentSignInWindowStarter,
  registerSignInWindowStarter,
  type CafLinkStore,
} from '../../../lib/caf-link';
import { idSchema } from '../../../lib/contract/common';
import { validateSession, type StoreSession } from '../../../lib/store';
import { createSandboxSignInStarter } from './sandbox-starter';

// F104 — /api/caf-link routes (C12).
//
// Every handler checks the signed-in session first; the company always comes
// from the verified session, never from a request body. Reading the link state
// is open to the company's session; link, unlink and the sign-in window are
// the owner's alone. Typed keys are forwarded to the sandbox's browser and
// never stored, logged or echoed.

export type CafLinkDeps = {
  verifier: SessionVerifier;
  store: CafLinkStore;
  service: CafLinkService;
  signIn: CafSignInManager;
};

export const CAF_LINK_DEPS_SLOT = Symbol.for('funnel-studio.caf-link.deps');

function buildCafLinkDeps(): CafLinkDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  const verifier = new SupabaseSessionVerifier(client);
  const boxes = new SupabaseAuthStore(client);
  const store = new SupabaseCafLinkStore(client);
  const service = new CafLinkService({ store, boxes });
  const signInUrl = process.env.CAF_SIGNIN_URL ?? null;
  // Register the production starter before the first manager is built: the
  // deps are cached for the life of the server process (CF-7).
  if (currentSignInWindowStarter() === null) {
    registerSignInWindowStarter(
      createSandboxSignInStarter({
        signInUrl,
        supabaseUrl: admin.url,
      }),
    );
  }
  const signIn = new CafSignInManager({
    store,
    starter: currentSignInWindowStarter(),
    signInUrl,
  });
  return { verifier, store, service, signIn };
}

// One CafSignInManager (and its open-window Map) serves every request and every
// route bundle in the server process; a window opened by another process is
// found again by its id (sandbox-starter.ts).
export function getCafLinkDeps(): CafLinkDeps | null {
  const host = globalThis as Record<PropertyKey, unknown>;
  const cached = host[CAF_LINK_DEPS_SLOT];
  if (cached) return cached as CafLinkDeps;
  const deps = buildCafLinkDeps();
  if (deps) host[CAF_LINK_DEPS_SLOT] = deps;
  return deps;
}

type Authorised =
  | { ok: true; deps: CafLinkDeps; session: StoreSession }
  | { ok: false; response: Response };

async function authorise(
  request: Request,
  getDeps: () => CafLinkDeps | null,
  options: { ownerOnly: boolean; whileOff?: boolean },
): Promise<Authorised> {
  if (!readSessionHeader(request) && !readSessionCookieToken(request)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401),
    };
  }
  const deps = getDeps();
  if (!deps) {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, refusal: 'caf_link_unavailable', message: 'Convert & Flow link is not available right now.' },
        503,
      ),
    };
  }
  const verified = await requireSession(request, deps.verifier, { allowCookie: true, whileOff: options.whileOff });
  if (!verified.ok) return { ok: false, response: verified.response };
  try {
    const session = validateSession({
      userId: verified.claims.owner_id,
      companyId: verified.claims.company_id,
      role: verified.claims.role,
    });
    if (options.ownerOnly && session.role !== 'owner') {
      return {
        ok: false,
        response: jsonResponse(
          { ok: false, refusal: 'owner_only', message: 'Only the owner can link or unlink Convert & Flow.' },
          403,
        ),
      };
    }
    return { ok: true, deps, session };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return isObject(body) ? body : null;
  } catch {
    return null;
  }
}

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function refusalResponse(error: unknown): Response {
  if (error instanceof CafRefusal) {
    const body: Record<string, unknown> = { ok: false, refusal: error.code, message: error.message };
    if (error instanceof CafWaiting) body.waiting_on = error.waiting_on;
    return jsonResponse(body, error.status);
  }
  return jsonResponse(
    { ok: false, refusal: 'caf_link_unavailable', message: 'Convert & Flow link is not available right now.' },
    503,
  );
}

function checkKeys(body: Record<string, unknown>, allowed: readonly string[]): Response | null {
  if ('company_id' in body) return badRequest('The company comes from the signed-in session.');
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) return badRequest(`Unknown field ${key}.`);
  }
  return null;
}

function windowIdFrom(body: Record<string, unknown>): string | null {
  if (typeof body.window_id !== 'string') return null;
  const parsed = idSchema.safeParse(body.window_id);
  return parsed.success ? parsed.data : null;
}

export function makeCafLinkHandlers(getDeps: () => CafLinkDeps | null) {
  async function GET(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps, { ownerOnly: false });
    if (!auth.ok) return auth.response;
    try {
      const link = await auth.deps.service.status(auth.session.companyId);
      return jsonResponse({ ok: true, link });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function POST(request: Request): Promise<Response> {
    // The owner pairs and sends the sign-in before support turns the app on. A frozen company's boxes are unpaired, so its signed request is still refused.
    const auth = await authorise(request, getDeps, { ownerOnly: true, whileOff: true });
    if (!auth.ok) return auth.response;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const keyError = checkKeys(body, ['action', 'owner_approved', 'request']);
    if (keyError) return keyError;
    if (body.action === 'link_from_box') {
      if (body.owner_approved !== true) {
        return jsonResponse(
          { ok: false, refusal: 'owner_yes_needed', message: 'The owner must say yes before the link is saved.' },
          403,
        );
      }
      try {
        const link = await auth.deps.service.linkFromBox({
          companyId: auth.session.companyId,
          actorId: auth.session.userId,
          ownerApproved: true,
          request: body.request,
        });
        return jsonResponse({ ok: true, link }, 201);
      } catch (error) {
        return refusalResponse(error);
      }
    }
    if (body.action === 'unlink') {
      const unlinkKeyError = checkKeys(body, ['action']);
      if (unlinkKeyError) return unlinkKeyError;
      try {
        const result = await auth.deps.service.unlink(auth.session.companyId);
        return jsonResponse({ ok: true, link: result.link, waiting_line: result.waiting_line });
      } catch (error) {
        return refusalResponse(error);
      }
    }
    return badRequest("Send action 'link_from_box' or 'unlink'.");
  }

  async function DELETE(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps, { ownerOnly: true });
    if (!auth.ok) return auth.response;
    try {
      const result = await auth.deps.service.unlink(auth.session.companyId);
      return jsonResponse({ ok: true, link: result.link, waiting_line: result.waiting_line });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return { GET, POST, DELETE };
}

export function makeCafWindowHandlers(getDeps: () => CafLinkDeps | null) {
  async function POST(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps, { ownerOnly: true });
    if (!auth.ok) return auth.response;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const keyError = checkKeys(body, ['action', 'window_id']);
    if (keyError) return keyError;
    if (body.action === 'start') {
      const startKeyError = checkKeys(body, ['action']);
      if (startKeyError) return startKeyError;
      try {
        const window = await auth.deps.signIn.start(auth.session.companyId, auth.session.userId);
        return jsonResponse({ ok: true, window }, 201);
      } catch (error) {
        return refusalResponse(error);
      }
    }
    if (body.action === 'poll' || body.action === 'close') {
      const windowId = windowIdFrom(body);
      if (!windowId) return badRequest('Send the window_id of the sign-in window.');
      try {
        const window =
          body.action === 'poll'
            ? await auth.deps.signIn.poll(auth.session.companyId, windowId)
            : await auth.deps.signIn.close(auth.session.companyId, windowId);
        return jsonResponse({ ok: true, window });
      } catch (error) {
        return refusalResponse(error);
      }
    }
    return badRequest("Send action 'start', 'poll' or 'close'.");
  }

  return { POST };
}

export function makeCafKeysHandlers(getDeps: () => CafLinkDeps | null) {
  async function POST(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps, { ownerOnly: true });
    if (!auth.ok) return auth.response;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const keyError = checkKeys(body, ['window_id', 'kind', 'key', 'x', 'y']);
    if (keyError) return keyError;
    const windowId = windowIdFrom(body);
    if (!windowId) return badRequest('Send the window_id of the sign-in window.');
    try {
      if (body.kind === 'key') {
        if ('x' in body || 'y' in body) return badRequest('A key carries only key.');
        if (typeof body.key !== 'string') return badRequest('A typed key is one short string.');
        const result = await auth.deps.signIn.sendKey(auth.session.companyId, windowId, body.key);
        return jsonResponse({ ok: true, accepted: true, plain_line: result.plain_line });
      }
      if (body.kind === 'click') {
        if ('key' in body) return badRequest('A click carries only x and y.');
        if (
          typeof body.x !== 'number' ||
          typeof body.y !== 'number' ||
          !Number.isInteger(body.x) ||
          !Number.isInteger(body.y)
        ) {
          return badRequest('A click needs whole screen positions.');
        }
        const result = await auth.deps.signIn.sendClick(auth.session.companyId, windowId, body.x, body.y);
        return jsonResponse({ ok: true, accepted: true, plain_line: result.plain_line });
      }
      return badRequest("Send kind 'key' or 'click'.");
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return { POST };
}
