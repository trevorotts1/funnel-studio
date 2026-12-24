// F76 — server side of /api/events (S5, F76-A1 to F76-A5).
//
// This file lives under the piece's owned components/steps/ folder because F76
// owns only apps/web/src/app/api/events/route.ts under app/api/events/ (the
// route file itself is a thin Next.js entry that exports only GET).
//
// The route returns, for one signed-in company's chat, the step and card events
// of every campaign linked to it that belong to this chat (origin tag) or were
// made outside it (no origin), in stored order, after a given event. A campaign
// becomes linked to a chat the first time one of its events carries that chat's
// origin tag. Every query is scoped to the company from the verified session;
// a chat of another company answers 404 and nothing is written.

import type { SupabaseClient } from '@supabase/supabase-js';
import { jsonResponse, requireSession } from '../../lib/auth/http';
import type { SessionVerifier } from '../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../lib/contract/common';
import { originTagForChat } from '../../lib/contract/header';
import { StoreRefusal, validateSession, type StoreSession } from '../../lib/store';
import {
  belongsToChat,
  eventOriginRef,
  parseChatEvent,
  type ChatEvent,
  type StepEvent,
} from '../../lib/steps';
import { doneResultRef, readResultFile } from '../../lib/engine-files';
import { ENGINE_SCHEMA, liftChatEvent, readAllRows } from '../../lib/engine-store';
import { SupabaseFileStorage, type FileStorage } from '../../lib/files';
import { DEFAULT_FILES_BUCKET } from '../../lib/sandbox';
import { createSupabaseThreadStore, turnIdAt, type TurnRecord } from '../../lib/thread';

export type StoredEventRow = {
  seq: number;
  company_id: string;
  event: Record<string, unknown>;
};

export type EventsStore = {
  getChat(chatId: string): Promise<{ chat_id: string; company_id: string } | null>;
  listLinkedRunIds(chatId: string): Promise<string[]>;
  linkRun(chatId: string, runId: string): Promise<void>;
  listTurns(chatId: string): Promise<TurnRecord[]>;
  // Every event of the signed-in company, in stored order.
  listEvents(): Promise<StoredEventRow[]>;
};

export type EventsDeps = {
  verifier: SessionVerifier;
  storeFor: (session: StoreSession) => EventsStore;
  // The engine's kept run files; without them no run file counts as a result that opens.
  files?: Pick<FileStorage, 'get'>;
};

export type EventsHandlers = {
  get: (request: Request) => Promise<Response>;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getEventsDeps(): EventsDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session) => makeSupabaseEventsStore(client, session),
    files: new SupabaseFileStorage(client, DEFAULT_FILES_BUCKET),
  };
}

// The database store: chats, chat_campaign_links (F64's tables) and the
// engine's stored events table (F105's live table, created by the pinned pack's
// store through F95). Every query carries the company from the verified session
// and every row that comes back is checked against it.
export function makeSupabaseEventsStore(client: SupabaseClient, session: StoreSession): EventsStore {
  const bound = validateSession(session);

  return {
    async getChat(chatId) {
      if (!UUID_PATTERN.test(chatId)) return null;
      const { data, error } = await client
        .from('chats')
        .select('*')
        .eq('company_id', bound.companyId)
        .eq('id', chatId)
        .maybeSingle();
      if (error) throw new StoreRefusal('chat could not be read', 'chat', chatId);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
      const row = data as Record<string, unknown>;
      if (row.company_id !== bound.companyId) {
        throw new StoreRefusal('chat belongs to another company', 'chat', chatId);
      }
      if (typeof row.id !== 'string') throw new StoreRefusal('chat row is malformed', 'chat', chatId);
      return { chat_id: row.id, company_id: row.company_id };
    },

    async listLinkedRunIds(chatId) {
      const { data, error } = await client
        .from('chat_campaign_links')
        .select('*')
        .eq('company_id', bound.companyId)
        .eq('chat_id', chatId)
        .order('linked_at', { ascending: true });
      if (error) throw new StoreRefusal('chat links could not be read', 'chat', chatId);
      const runs: string[] = [];
      for (const raw of Array.isArray(data) ? data : []) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new StoreRefusal('chat link row is malformed', 'chat', chatId);
        }
        const row = raw as Record<string, unknown>;
        if (row.company_id !== bound.companyId) {
          throw new StoreRefusal('chat link belongs to another company', 'chat', chatId);
        }
        if (row.chat_id !== chatId) throw new StoreRefusal('chat link row is malformed', 'chat', chatId);
        if (typeof row.run_id !== 'string') throw new StoreRefusal('chat link row is malformed', 'chat', chatId);
        if (!runs.includes(row.run_id)) runs.push(row.run_id);
      }
      return runs;
    },

    async linkRun(chatId, runId) {
      if (!ID_PATTERN.test(chatId) || !ID_PATTERN.test(runId)) {
        throw new StoreRefusal('a campaign link needs valid ids', 'chat', chatId);
      }
      const { error } = await client
        .from('chat_campaign_links')
        .insert({ company_id: bound.companyId, chat_id: chatId, run_id: runId });
      if (error && (error as { code?: string }).code !== '23505') {
        throw new StoreRefusal('the campaign link could not be saved', 'chat', chatId);
      }
    },

    listTurns: (chatId) => createSupabaseThreadStore(client).listTurns(chatId, bound.companyId),

    async listEvents() {
      // shortcut: reads this company's events each poll to notice new links by
      // origin; add a filtered read when F105 names its index.
      const { data, error } = await readAllRows((from, to) =>
        client
          .schema(ENGINE_SCHEMA).from('events')
          .select('*')
          .eq('client_id', bound.companyId)
          .order('seq', { ascending: true })
          .range(from, to),
      );
      // The engine makes its tables at its first use: until then nobody has an event.
      if (error && ['42P01', 'PGRST205'].includes((error as { code?: string }).code ?? '')) return [];
      if (error) throw new StoreRefusal('events could not be read', 'events');
      const rows: StoredEventRow[] = [];
      for (const raw of data) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new StoreRefusal('event row is malformed', 'events');
        }
        const row = raw as Record<string, unknown>;
        const rowCompany = typeof row.client_id === 'string' ? row.client_id : row.company_id;
        if (rowCompany !== bound.companyId) {
          throw new StoreRefusal('event belongs to another company', 'events');
        }
        const seq = Number(row.seq);
        if (!Number.isFinite(seq)) throw new StoreRefusal('event row has no stored order', 'events');
        let event: Record<string, unknown>;
        const bodyText = typeof row.text === 'string' ? row.text : typeof row.payload_json === 'string' ? row.payload_json : null;
        if (bodyText !== null) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(bodyText);
          } catch {
            throw new StoreRefusal('event row is not readable JSON', 'events');
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new StoreRefusal('event row is malformed', 'events');
          }
          event = { ...(parsed as Record<string, unknown>) };
        } else if (row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)) {
          event = { ...(row.payload as Record<string, unknown>) };
        } else {
          throw new StoreRefusal('event row has no event body', 'events');
        }
        if (typeof event.event_id !== 'string' && typeof row.event_id === 'string') event.event_id = row.event_id;
        if (typeof event.run_id !== 'string' && typeof row.run_id === 'string') event.run_id = row.run_id;
        if (typeof event.event_type !== 'string') {
          if (row.kind === 'step_event') event.event_type = 'step';
          else if (row.kind === 'card_event') event.event_type = 'card';
        }
        rows.push({ seq, company_id: bound.companyId, event: liftChatEvent(event) });
      }
      return rows;
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function chatNotFound(): Response {
  return jsonResponse({ ok: false, refusal: 'chat_not_found', message: 'That chat is not in this company.' }, 404);
}

function eventsUnavailable(): Response {
  return jsonResponse(
    { ok: false, refusal: 'events_unavailable', message: 'The steps could not be loaded right now.' },
    500,
  );
}

type Authorised =
  | { ok: true; deps: EventsDeps; session: StoreSession }
  | { ok: false; response: Response };

// The session is checked first. With no session at all this answers 401
// without reading settings or the database.
async function authorise(request: Request, getDeps: () => EventsDeps | null): Promise<Authorised> {
  const framed = request.headers.get('x-fs-frame') === '1';
  if (!readSessionHeader(request) && (framed || !readSessionCookieToken(request))) {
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
        { ok: false, refusal: 'events_unavailable', message: 'The steps are not available right now.' },
        503,
      ),
    };
  }
  const verified = await requireSession(request, deps.verifier, { allowCookie: !framed });
  if (!verified.ok) return { ok: false, response: verified.response };
  try {
    const session = validateSession({
      userId: verified.claims.owner_id,
      companyId: verified.claims.company_id,
      role: verified.claims.role,
    });
    return { ok: true, deps, session };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

function eventRunId(event: Record<string, unknown>): string | null {
  const runId = event.run_id;
  return typeof runId === 'string' && ID_PATTERN.test(runId) ? runId : null;
}

function eventIdOf(event: Record<string, unknown>): string | null {
  const eventId = event.event_id;
  return typeof eventId === 'string' && ID_PATTERN.test(eventId) ? eventId : null;
}

export function makeEventsHandlers(getDeps: () => EventsDeps | null): EventsHandlers {
  // F113's board strip: every step event of one campaign, whichever chat or door it came from,
  // and which of the run files its finished stages name can really be opened.
  // shortcut: each ask downloads those few small files; ask storage for their size only if they grow.
  async function campaignSteps(deps: EventsDeps, session: StoreSession, runId: string): Promise<Response> {
    const { companyId } = session;
    if (!ID_PATTERN.test(runId)) return badRequest('run_id is not valid.');
    try {
      const rows = await deps.storeFor(session).listEvents();
      if (rows.some((row) => row.company_id !== companyId)) return eventsUnavailable();
      const events = [...rows]
        .sort((a, b) => a.seq - b.seq)
        .map((row) => parseChatEvent(row.event))
        .filter((event) => event?.event_type === 'step' && event.run_id === runId);
      const refs = [...new Set(events.flatMap((event) => (event && doneResultRef(event)) ?? []))];
      const { files } = deps;
      const found = await Promise.all(refs.map(async (ref) => files && (await readResultFile(files, companyId, runId, ref))));
      return jsonResponse({ ok: true, run_id: runId, events, open_results: refs.filter((_, index) => found[index]) });
    } catch {
      return eventsUnavailable();
    }
  }

  async function get(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const runParam = new URL(request.url).searchParams.get('run_id');
    if (runParam !== null) return campaignSteps(auth.deps, auth.session, runParam);

    let chatId: string;
    let after: string | null;
    try {
      const url = new URL(request.url);
      const rawChat = url.searchParams.get('chat_id');
      if (typeof rawChat !== 'string' || !ID_PATTERN.test(rawChat)) return badRequest('chat_id is required.');
      const rawAfter = url.searchParams.get('after');
      if (rawAfter !== null && rawAfter !== '' && !ID_PATTERN.test(rawAfter)) {
        return badRequest('after must be an event id.');
      }
      chatId = rawChat;
      after = rawAfter && rawAfter.length > 0 ? rawAfter : null;
    } catch {
      return badRequest('The request address is not valid.');
    }

    try {
      const store = auth.deps.storeFor(auth.session);
      const chat = await store.getChat(chatId);
      if (!chat || chat.chat_id !== chatId || chat.company_id !== auth.session.companyId) return chatNotFound();

      const originTag = originTagForChat(chatId);
      const rawRows = await store.listEvents();
      for (const row of rawRows) {
        if (!row || row.company_id !== auth.session.companyId || !isObject(row.event)) {
          throw new StoreRefusal('event belongs to another company', 'events');
        }
      }
      const stored = [...rawRows].sort((a, b) => a.seq - b.seq);
      const seqById = new Map<string, number>();
      for (const row of stored) {
        const eventId = eventIdOf(row.event);
        if (eventId !== null && !seqById.has(eventId)) seqById.set(eventId, row.seq);
      }

      // Existing campaign links plus any campaign whose event carries this
      // chat's origin tag (linked the first time such an event is seen).
      const linkedRuns: string[] = [];
      for (const runId of await store.listLinkedRunIds(chatId)) {
        if (typeof runId === 'string' && ID_PATTERN.test(runId) && !linkedRuns.includes(runId)) linkedRuns.push(runId);
      }
      for (const row of stored) {
        if (eventOriginRef(row.event) !== originTag) continue;
        const runId = eventRunId(row.event);
        if (runId === null || linkedRuns.includes(runId)) continue;
        await store.linkRun(chatId, runId);
        linkedRuns.push(runId);
      }
      const linkedSet = new Set(linkedRuns);

      const chatEvents: ChatEvent[] = [];
      const mineSteps: StepEvent[] = [];
      for (const row of stored) {
        const runId = eventRunId(row.event);
        if (runId === null || !linkedSet.has(runId)) continue;
        const originRef = eventOriginRef(row.event);
        if (originRef !== null && originRef !== originTag) continue; // another chat's work
        const parsed = parseChatEvent(row.event);
        if (!parsed) continue;
        chatEvents.push(parsed);
        if (parsed.event_type === 'step' && belongsToChat(parsed, originTag)) mineSteps.push(parsed);
      }

      // The engine's own steps name no turn: each belongs to the owner turn it was made during.
      if (mineSteps.some((step) => step.turn_id === undefined)) {
        const turns = await store.listTurns(chatId);
        for (const step of mineSteps) step.turn_id ??= turnIdAt(turns, step.occurred_at) ?? undefined;
      }

      const lastMine = mineSteps.length > 0 ? mineSteps[mineSteps.length - 1] : null;
      const running = lastMine?.state === 'now';

      let events = chatEvents;
      const anchorSeq = after !== null ? seqById.get(after) : undefined;
      if (after !== null && anchorSeq !== undefined) {
        events = chatEvents.filter((event) => {
          const seq = seqById.get(event.event_id);
          return seq !== undefined && seq > anchorSeq;
        });
      }
      const lastEvent = events.length > 0 ? events[events.length - 1] : null;
      const nextAfter = lastEvent ? lastEvent.event_id : after;

      return jsonResponse({
        ok: true,
        chat_id: chatId,
        origin_tag: originTag,
        events,
        next_after: nextAfter,
        running,
      });
    } catch (error) {
      if (error instanceof StoreRefusal && error.entity === 'chat') {
        if (/is not in this company|id is not valid/.test(error.message)) return chatNotFound();
        if (/another company|malformed/.test(error.message)) return eventsUnavailable();
      }
      return eventsUnavailable();
    }
  }

  return { get };
}
