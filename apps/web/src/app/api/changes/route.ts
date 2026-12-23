// F79 — the changes route (S4, F79-A5). GET lists one chat's unaccepted
// changes for the signed-in company. POST accepts, discards, or undoes one
// line, each only on the owner's confirmation and only by the signed-in
// owner. The company always comes from the verified session, never from the
// body, and a caller with no session is refused before anything else happens.

import { z } from 'zod';
import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader, type SessionClaims } from '../../../lib/auth/session';
import { getAuthDeps } from '../../../lib/auth/server';
import { idSchema } from '../../../lib/contract/common';
import { validateSession } from '../../../lib/store';
import {
  ChangesRefusal,
  acceptChanges,
  discardChanges,
  loadChangesView,
  undoChangeLine,
  type ChangesContext,
  type ChangesDeps,
} from '../../../lib/changes';

export const dynamic = 'force-dynamic';

export type ChangesRouteDeps = {
  verifier: SessionVerifier;
  build: (session: { token: string; claims: SessionClaims }) => ChangesDeps | null;
};

export type ChangesRoute = {
  GET: (request: Request) => Promise<Response>;
  POST: (request: Request) => Promise<Response>;
};

const getQuerySchema = z.strictObject({
  chat_id: idSchema,
});

const acceptSchema = z.strictObject({
  action: z.literal('accept'),
  chat_id: idSchema,
  confirmed: z.boolean(),
});

const discardSchema = z.strictObject({
  action: z.literal('discard'),
  chat_id: idSchema,
  confirmed: z.boolean(),
});

const undoLineSchema = z.strictObject({
  action: z.literal('undo_line'),
  chat_id: idSchema,
  page: idSchema,
  revision: z.number().int().min(1),
  confirmed: z.boolean(),
});

const postSchema = z.discriminatedUnion('action', [acceptSchema, discardSchema, undoLineSchema]);

function badRequest(message = 'The request is not in the expected shape.'): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function unavailable(): Response {
  return jsonResponse({ ok: false, refusal: 'changes_unavailable', message: 'Changes are not available right now.' }, 503);
}

function errorResponse(error: unknown): Response {
  if (error instanceof ChangesRefusal) {
    return jsonResponse({ ok: false, refusal: error.refusal, message: error.message }, error.status);
  }
  if (error instanceof z.ZodError) return badRequest();
  return jsonResponse(
    { ok: false, refusal: 'changes_unavailable', message: 'The changes could not be saved right now.' },
    500,
  );
}

type Authorised =
  | { ok: true; deps: ChangesDeps; ctx: ChangesContext }
  | { ok: false; response: Response };

// The session is checked first. With no session at all this answers 401
// without touching settings or any stored change; settings absent after a
// verified session answers 503.
async function authorise(request: Request, getDeps: () => ChangesRouteDeps | null): Promise<Authorised> {
  if (!readSessionHeader(request) && !readSessionCookieToken(request)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401),
    };
  }
  const config = getDeps();
  if (!config) return { ok: false, response: unavailable() };
  const verified = await requireSession(request, config.verifier, { allowCookie: true });
  if (!verified.ok) return { ok: false, response: verified.response };
  let built: ChangesDeps | null = null;
  try {
    built = config.build({ token: verified.token, claims: verified.claims });
  } catch {
    built = null;
  }
  if (!built) return { ok: false, response: unavailable() };
  try {
    const session = validateSession({
      userId: verified.claims.owner_id,
      companyId: verified.claims.company_id,
      role: verified.claims.role,
    });
    return {
      ok: true,
      deps: built,
      ctx: { companyId: session.companyId, userId: session.userId, role: session.role },
    };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

export function makeChangesRoute(getDeps: () => ChangesRouteDeps | null): ChangesRoute {
  async function GET(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const url = new URL(request.url);
      const rawQuery: Record<string, string> = {};
      for (const [key, value] of url.searchParams.entries()) rawQuery[key] = value;
      const query = getQuerySchema.parse(rawQuery);
      const view = await loadChangesView(auth.deps, auth.ctx, query.chat_id);
      return jsonResponse({ ok: true, view });
    } catch (error) {
      return errorResponse(error);
    }
  }

  async function POST(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return badRequest('Send JSON.');
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return badRequest('Send a JSON object.');
      }
      const parsed = postSchema.parse(body);
      if (parsed.action === 'accept') {
        const result = await acceptChanges(auth.deps, auth.ctx, parsed.chat_id, parsed.confirmed);
        return jsonResponse({ ok: true, ...result });
      }
      if (parsed.action === 'discard') {
        const result = await discardChanges(auth.deps, auth.ctx, parsed.chat_id, parsed.confirmed);
        return jsonResponse({ ok: true, ...result });
      }
      const result = await undoChangeLine(
        auth.deps,
        auth.ctx,
        parsed.chat_id,
        parsed.page,
        parsed.revision,
        parsed.confirmed,
      );
      return jsonResponse({ ok: true, ...result });
    } catch (error) {
      return errorResponse(error);
    }
  }

  return { GET, POST };
}

// shortcut: the change and approval sources are wired when F105 (events),
// F95 (the engine connection) and F107 (approvals) fold in; until then a
// signed-in caller gets 503 and an unsigned one still gets 401. The
// integrator replaces build() with those sources at fold-in.
function productionChangesDeps(): ChangesRouteDeps | null {
  const auth = getAuthDeps();
  if (!auth) return null;
  return {
    verifier: auth.verifier,
    build: () => null,
  };
}

const route = makeChangesRoute(productionChangesDeps);

export const GET = route.GET;
export const POST = route.POST;
