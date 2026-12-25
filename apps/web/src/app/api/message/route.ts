import { z } from 'zod';
import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import type { SessionClaims } from '../../../lib/auth/session';
import { getAuthDeps } from '../../../lib/auth/server';
import { idSchema, textSchema } from '../../../lib/contract';
import {
  ThreadRefusal,
  confirmUndoAfter,
  createSessionThreadDeps,
  loadThreadView,
  newChatFromHere,
  previewUndoAfter,
  sendOwnerMessage,
  setAnswerMark,
  stopTurn,
  tryTurnAgain,
  type ThreadContext,
  type ThreadDeps,
} from '../../../lib/thread';

// F75 — the message path and the conversation's handlers (S4).
//
// GET  /api/message?chat_id=<id>&after=<event id>   read the chat, turns, queue,
//      jobs, marks and stored events for the signed-in company.
// POST /api/message                                 send or queue a message, stop
//      once, try again when the model did not answer, preview or confirm "Undo the work after this", start a new chat
//      from a turn, or store one thumbs mark.
//
// Every handler takes the company from the verified session, never from the
// request body, and refuses a chat or turn of another company. No handler calls
// a model or a provider: F100 runs the turn through F99.

export type MessageRouteDeps = {
  verifier: SessionVerifier;
  now?: () => number;
  build: (session: { token: string; claims: SessionClaims }) => ThreadDeps | null;
};

export type MessageRoute = {
  GET: (request: Request) => Promise<Response>;
  POST: (request: Request) => Promise<Response>;
};

const getQuerySchema = z.strictObject({
  chat_id: idSchema.optional(),
  after: idSchema.optional(),
});

const sendSchema = z.strictObject({
  action: z.literal('send'),
  chat_id: idSchema.nullable().optional(),
  text: textSchema,
  request_key: idSchema,
  page_ref: idSchema.nullable().optional(),
  edited_from_id: idSchema.nullable().optional(),
});

const stopSchema = z.strictObject({
  action: z.literal('stop'),
  chat_id: idSchema,
});

const tryAgainSchema = z.strictObject({
  action: z.literal('try_again'),
  chat_id: idSchema,
});

const previewSchema = z.strictObject({
  action: z.literal('undo_after_preview'),
  chat_id: idSchema,
  turn_id: idSchema,
});

const confirmSchema = z.strictObject({
  action: z.literal('undo_after_confirm'),
  chat_id: idSchema,
  turn_id: idSchema,
  confirmed: z.boolean(),
});

const newChatSchema = z.strictObject({
  action: z.literal('new_chat_from_here'),
  chat_id: idSchema,
  turn_id: idSchema,
});

const markSchema = z.strictObject({
  action: z.literal('mark'),
  chat_id: idSchema,
  turn_id: idSchema,
  mark: z.enum(['up', 'down']),
});

const postSchema = z.discriminatedUnion('action', [
  sendSchema,
  stopSchema,
  tryAgainSchema,
  previewSchema,
  confirmSchema,
  newChatSchema,
  markSchema,
]);

function refusalResponse(error: ThreadRefusal): Response {
  return jsonResponse({ ok: false, refusal: error.refusal, message: error.message }, error.status);
}

function badRequest(message = 'The request is not in the expected shape.'): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function unavailable(): Response {
  return jsonResponse(
    { ok: false, refusal: 'chat_unavailable', message: 'Chat is not available right now.' },
    503,
  );
}

function contextFromClaims(claims: SessionClaims): ThreadContext {
  return {
    companyId: claims.company_id,
    userId: claims.owner_id,
    role: claims.role,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorResponse(error: unknown): Response {
  if (error instanceof ThreadRefusal) return refusalResponse(error);
  if (error instanceof z.ZodError) return badRequest();
  return jsonResponse(
    { ok: false, refusal: 'chat_unavailable', message: 'Chat is not available right now.' },
    500,
  );
}

const anonymousVerifier: SessionVerifier = {
  async verify() {
    return { ok: false as const };
  },
};

export function makeMessageRoute(getDeps: () => MessageRouteDeps | null): MessageRoute {
  async function authenticate(
    request: Request,
  ): Promise<{ ok: true; deps: ThreadDeps; ctx: ThreadContext } | { ok: false; response: Response }> {
    const config = getDeps();
    // The session is always checked first: an anonymous caller gets 401 even
    // before the route knows whether chat storage is configured.
    const auth = await requireSession(request, config?.verifier ?? anonymousVerifier, {
      allowCookie: request.headers.get('x-fs-frame') !== '1',
    });
    if (!auth.ok) return { ok: false, response: auth.response };
    if (!config) return { ok: false, response: unavailable() };
    let built: ThreadDeps | null = null;
    try {
      built = config.build({ token: auth.token, claims: auth.claims });
    } catch {
      built = null;
    }
    if (!built) return { ok: false, response: unavailable() };
    const routeNow = config.now ?? (() => Date.now());
    const deps: ThreadDeps = built.now ? built : { ...built, now: () => new Date(routeNow()) };
    return { ok: true, deps, ctx: contextFromClaims(auth.claims) };
  }

  async function GET(request: Request): Promise<Response> {
    const authed = await authenticate(request);
    if (!authed.ok) return authed.response;
    const { deps, ctx } = authed;
    try {
      const url = new URL(request.url);
      const rawQuery: Record<string, string> = {};
      for (const [key, value] of url.searchParams.entries()) rawQuery[key] = value;
      const query = getQuerySchema.parse(rawQuery);
      const view = await loadThreadView(deps, ctx, query.chat_id ?? null, {
        afterEventId: query.after ?? null,
      });
      return jsonResponse({ ok: true, view });
    } catch (error) {
      return errorResponse(error);
    }
  }

  async function POST(request: Request): Promise<Response> {
    const authed = await authenticate(request);
    if (!authed.ok) return authed.response;
    const { deps, ctx } = authed;
    try {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return badRequest('Send JSON.');
      }
      if (!isRecord(body)) return badRequest('Send a JSON object.');
      const withAction: unknown =
        body.action === undefined && 'text' in body ? { ...body, action: 'send' } : body;
      const parsed = postSchema.parse(withAction);

      switch (parsed.action) {
        case 'send': {
          const result = await sendOwnerMessage(deps, ctx, {
            chat_id: parsed.chat_id ?? null,
            text: parsed.text,
            request_key: parsed.request_key,
            page_ref: parsed.page_ref ?? null,
            edited_from_id: parsed.edited_from_id ?? null,
          });
          return jsonResponse({ ok: true, ...result }, result.created ? 201 : 200);
        }
        case 'stop': {
          const result = await stopTurn(deps, ctx, parsed.chat_id);
          return jsonResponse({ ok: true, ...result });
        }
        case 'try_again': {
          const result = await tryTurnAgain(deps, ctx, parsed.chat_id);
          return jsonResponse({ ok: true, ...result });
        }
        case 'undo_after_preview': {
          const result = await previewUndoAfter(deps, ctx, parsed.chat_id, parsed.turn_id);
          return jsonResponse({ ok: true, revisions: result.revisions });
        }
        case 'undo_after_confirm': {
          const result = await confirmUndoAfter(deps, ctx, parsed.chat_id, parsed.turn_id, parsed.confirmed);
          return jsonResponse({ ok: true, revisions: result.revisions, queued: result.queued });
        }
        case 'new_chat_from_here': {
          const result = await newChatFromHere(deps, ctx, parsed.chat_id, parsed.turn_id);
          return jsonResponse({ ok: true, ...result });
        }
        case 'mark': {
          const result = await setAnswerMark(deps, ctx, parsed.chat_id, parsed.turn_id, parsed.mark);
          return jsonResponse({ ok: true, ...result });
        }
        default:
          return badRequest();
      }
    } catch (error) {
      return errorResponse(error);
    }
  }

  return { GET, POST };
}

// The production wiring: auth through F96's verifier, and a database client
// scoped to the signed-in session so the company's row rules stay in force.
function productionMessageDeps(): MessageRouteDeps | null {
  const auth = getAuthDeps();
  if (!auth) return null;
  return {
    verifier: auth.verifier,
    now: auth.now,
    build: ({ token }) => {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const publicKey =
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      if (!url || !publicKey) return null;
      return createSessionThreadDeps({ url, publicKey, token });
    },
  };
}

export const dynamic = 'force-dynamic';

const route = makeMessageRoute(productionMessageDeps);

export const GET = route.GET;
export const POST = route.POST;
