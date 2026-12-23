import { getAuthDeps } from '../../../lib/auth/server';
import { authenticateRequest, jsonResponse } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import type { SessionClaims } from '../../../lib/auth/session';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { idSchema } from '../../../lib/contract';
import {
  StepsRefusal,
  createSessionStepsStore,
  loadChatEvents,
  type StepsStore,
} from '../../../lib/steps';

// F76 — GET /api/events: the stored step and card events of one chat.
//
//   GET /api/events?chat_id=<id>&after=<event id>&turn_id=<turn id>
//
// Returns, for one chat, the step and card events of every campaign linked to
// it that carry its origin tag, in stored order, after a given event. A step
// event of a linked campaign that does not carry this chat's origin is marked
// `outside` so the screen shows it under "Done outside this chat". A campaign
// becomes linked the first time one of its events carries this chat's origin.
//
// The caller must be signed in; the company comes from the verified session,
// never from the request, and a chat of another company is refused before any
// event is read. Inside a frame no cookie is read.

export type EventsRouteDeps = {
  verifier: SessionVerifier;
  buildStore: (session: { token: string; claims: SessionClaims }) => StepsStore | null;
  now?: () => Date;
};

const QUERY_KEYS = ['chat_id', 'after', 'turn_id'] as const;

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

export function makeEventsRoute(getDeps: () => EventsRouteDeps | null) {
  async function GET(request: Request): Promise<Response> {
    const frame = request.headers.get('x-fs-frame') === '1';
    const headerToken = readSessionHeader(request);
    const cookieToken = frame || headerToken ? null : readSessionCookieToken(request);
    if (!headerToken && !cookieToken) {
      return jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401);
    }

    const deps = getDeps();
    if (!deps) {
      return jsonResponse(
        { ok: false, refusal: 'events_unavailable', message: 'Steps are not available right now.' },
        503,
      );
    }

    const found = await authenticateRequest(request, deps.verifier, { allowCookie: !frame });
    if (!found.ok) {
      return jsonResponse({ ok: false, refusal: found.refusal, message: found.message }, 401);
    }

    const url = new URL(request.url);
    for (const key of url.searchParams.keys()) {
      if (!(QUERY_KEYS as readonly string[]).includes(key)) return badRequest(`Unknown field ${key}.`);
    }
    const chatId = idSchema.safeParse(url.searchParams.get('chat_id'));
    if (!chatId.success) return badRequest('A chat id is needed.');
    const afterRaw = url.searchParams.get('after');
    const after = afterRaw === null || afterRaw === '' ? null : idSchema.safeParse(afterRaw);
    if (after !== null && !after.success) return badRequest('after must be an event id.');
    const turnRaw = url.searchParams.get('turn_id');
    const turn = turnRaw === null || turnRaw === '' ? null : idSchema.safeParse(turnRaw);
    if (turn !== null && !turn.success) return badRequest('turn_id must be a turn id.');
    const afterId = after !== null && after.success ? after.data : null;
    const turnId = turn !== null && turn.success ? turn.data : null;

    let store: StepsStore | null = null;
    try {
      store = deps.buildStore({ token: found.token, claims: found.claims });
    } catch {
      store = null;
    }
    if (!store) {
      return jsonResponse(
        { ok: false, refusal: 'events_unavailable', message: 'Steps are not available right now.' },
        503,
      );
    }

    try {
      const result = await loadChatEvents(store, {
        companyId: found.claims.company_id,
        chatId: chatId.data,
        after: afterId,
        turnId,
        now: deps.now ? deps.now() : new Date(),
      });
      return jsonResponse({ ok: true, ...result });
    } catch (error) {
      if (error instanceof StepsRefusal) {
        return jsonResponse({ ok: false, refusal: error.refusal, message: error.message }, error.status);
      }
      return jsonResponse(
        { ok: false, refusal: 'events_unavailable', message: 'Steps are not available right now.' },
        503,
      );
    }
  }

  return { GET };
}

// Production wiring: F96's session verifier and a session-scoped Supabase
// client, so the company's row rules stay in force on every read.
export function getEventsRouteDeps(): EventsRouteDeps | null {
  const auth = getAuthDeps();
  if (!auth) return null;
  return {
    verifier: auth.verifier,
    now: () => new Date(auth.now ? auth.now() : Date.now()),
    buildStore: ({ token }) => createSessionStepsStore(token),
  };
}

export const dynamic = 'force-dynamic';

const route = makeEventsRoute(getEventsRouteDeps);

export const GET = route.GET;
