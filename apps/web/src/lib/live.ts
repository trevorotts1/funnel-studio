// F105 — events and live updates (Design 3, C13; Design 12 proof 2).
//
// A screen loads stored events from the table, then listens for new ones on
// one private Realtime channel for its company. If the live line drops or goes
// quiet, it asks again every few seconds from the last event it holds. Events
// are kept once and in their stored order. Table-change updates and public
// channels are never used: every broadcast is sent on the private company
// topic, and a session is only ever given its own company's topic.

import type { SupabaseClient } from '@supabase/supabase-js';
import { idSchema, timeSchema } from './contract/common';
import { ENGINE_SCHEMA } from './engine-store';
import { validateSession, type StoreSession } from './store';

export const LIVE_CHANNEL_PREFIX = 'company:';
export const LIVE_EVENT_NAME = 'event';
export const LIVE_POLL_MS = 3000;

export type LiveEvent = {
  event_id: string;
  company_id: string;
  run_id: string | null;
  event_type: string;
  seq: number;
  occurred_at: string;
  body: Record<string, unknown>;
};

export type LiveEventQuery = {
  run_id?: string;
  event_types?: readonly string[];
};

export type LiveEventLoader = (
  session: StoreSession,
  afterEventId: string | null,
  query: LiveEventQuery,
) => Promise<LiveEvent[]>;

export type LiveStatus = 'connecting' | 'live' | 'polling' | 'stopped';

export type LiveTransport = {
  subscribe(args: {
    session: StoreSession;
    onEvent: (payload: unknown) => void;
    onStatus: (status: string) => void;
  }): () => void;
};

export type EventTableOptions = {
  table?: string;
  schema?: string;
  companyColumn?: string;
};

const EVENT_TYPE_BY_KIND: Record<string, string> = {
  step_event: 'step',
  card_event: 'card',
  named_event: 'named',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toUtcSeconds(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const text = new Date(Math.floor(parsed / 1000) * 1000).toISOString().replace(/\.000Z$/, 'Z');
  return timeSchema.safeParse(text).success ? text : null;
}

export function liveTopicForCompany(companyId: string): string {
  return LIVE_CHANNEL_PREFIX + idSchema.parse(companyId);
}

// One stored event in the app's own words. It accepts either a stored row from
// the engine's events table (its event JSON in `text`, its company in
// `client_id`) or an already flattened event. Anything malformed or belonging
// to another company returns null, so it never reaches a screen.
export function normalizeLiveEvent(raw: unknown, expectedCompanyId: string): LiveEvent | null {
  if (!isRecord(raw)) return null;
  const side = raw.company_id ?? raw.client_id;
  if (typeof side !== 'string' || side !== expectedCompanyId) return null;

  const eventId = raw.event_id;
  if (typeof eventId !== 'string' || !idSchema.safeParse(eventId).success) return null;

  const seqValue = typeof raw.seq === 'number' ? raw.seq : typeof raw.seq === 'string' ? Number(raw.seq) : NaN;
  if (!Number.isInteger(seqValue) || seqValue < 0) return null;

  let body: Record<string, unknown>;
  if (isRecord(raw.body)) {
    body = raw.body;
  } else if (typeof raw.text === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw.text);
      if (!isRecord(parsed)) return null;
      body = parsed;
    } catch {
      return null;
    }
  } else if (isRecord(raw.text)) {
    body = raw.text;
  } else {
    body = raw;
  }

  const eventType =
    typeof body.event_type === 'string'
      ? body.event_type
      : typeof raw.event_type === 'string'
        ? raw.event_type
        : typeof raw.kind === 'string'
          ? (EVENT_TYPE_BY_KIND[raw.kind] ?? raw.kind)
          : null;
  if (typeof eventType !== 'string' || eventType.length === 0 || eventType.length > 64) return null;

  const occurredAt = toUtcSeconds(raw.occurred_at ?? body.occurred_at);
  if (!occurredAt) return null;

  const rawRunId = raw.run_id ?? body.run_id;
  const runId =
    typeof rawRunId === 'string' && rawRunId.length > 0 && rawRunId.length <= 128 ? rawRunId : null;

  return Object.freeze({
    event_id: eventId,
    company_id: expectedCompanyId,
    run_id: runId,
    event_type: eventType,
    seq: seqValue,
    occurred_at: occurredAt,
    body,
  }) as LiveEvent;
}

function tableClient(client: SupabaseClient, schema: string): { from(table: string): any } {
  const candidate: unknown = (client as unknown as { schema(name: string): unknown }).schema(schema);
  const scoped = candidate as { from?: unknown } | null;
  if (!scoped || typeof scoped.from !== 'function') {
    throw new Error('a database client is needed to read events');
  }
  return scoped as { from(table: string): any };
}

// Reads stored events for the session's company in stored order, after a
// point. The company filter is applied in the query and every returned row is
// checked again, so a row of another company is dropped even if a filter were
// ever lost.
export function createSupabaseEventLoader(
  client: SupabaseClient,
  options: EventTableOptions = {},
): LiveEventLoader {
  const table = options.table ?? 'events';
  // The pinned engine's events table names the company client_id; the app's
  // own shape names it company_id, so either can be passed.
  const companyColumn = options.companyColumn ?? 'client_id';
  const scope = () => tableClient(client, options.schema ?? ENGINE_SCHEMA);

  return async (sessionInput, afterEventId, query = {}) => {
    const session = validateSession(sessionInput);
    if (afterEventId !== null) idSchema.parse(afterEventId);

    let afterSeq: number | null = null;
    if (afterEventId !== null) {
      const cursor = await scope()
        .from(table)
        .select('seq')
        .eq(companyColumn, session.companyId)
        .eq('event_id', afterEventId)
        .maybeSingle();
      if (cursor?.error) {
        throw new Error(`could not read the events point: ${cursor.error.message ?? 'refused'}`);
      }
      const rawSeq = isRecord(cursor?.data) ? cursor.data.seq : null;
      const parsed = typeof rawSeq === 'number' ? rawSeq : typeof rawSeq === 'string' ? Number(rawSeq) : NaN;
      if (Number.isInteger(parsed) && parsed >= 0) afterSeq = parsed;
    }

    let request = scope().from(table).select('*').eq(companyColumn, session.companyId);
    if (afterSeq !== null) request = request.gt('seq', afterSeq);
    if (typeof query.run_id === 'string' && query.run_id.length > 0) {
      request = request.eq('run_id', query.run_id);
    }
    const { data, error } = await request.order('seq', { ascending: true });
    if (error) throw new Error(`could not read events: ${error.message ?? 'refused'}`);

    const rows: unknown[] = Array.isArray(data) ? data : [];
    const wantedTypes = query.event_types ? new Set(query.event_types) : null;
    const seen = new Set<string>();
    const events: LiveEvent[] = [];
    for (const row of rows) {
      const event = normalizeLiveEvent(row, session.companyId);
      if (!event) continue;
      if (wantedTypes && !wantedTypes.has(event.event_type)) continue;
      if (seen.has(event.event_id)) continue;
      seen.add(event.event_id);
      events.push(event);
    }
    events.sort((a, b) => a.seq - b.seq || a.event_id.localeCompare(b.event_id));
    return events;
  };
}

export async function readLiveEventsAfter(
  client: SupabaseClient,
  sessionInput: unknown,
  afterEventId: string | null,
  query: LiveEventQuery = {},
  options: EventTableOptions = {},
): Promise<LiveEvent[]> {
  const session = validateSession(sessionInput);
  return createSupabaseEventLoader(client, options)(session, afterEventId, query);
}

// Supabase Realtime on a private channel named for the company. Only the
// broadcast event is listened for: no table-change listener is ever registered
// and no public channel is ever subscribed to.
export function createSupabaseLiveTransport(client: SupabaseClient): LiveTransport {
  return {
    subscribe({ session: sessionInput, onEvent, onStatus }) {
      const session = validateSession(sessionInput);
      const topic = liveTopicForCompany(session.companyId);
      type ChannelLike = {
        on(event: 'broadcast', filter: { event: string }, callback: (message: unknown) => void): ChannelLike;
        subscribe(callback: (status: string) => void): ChannelLike;
        unsubscribe(): unknown;
      };
      const realtime = client as unknown as {
        channel(name: string, options?: unknown): ChannelLike;
      };
      const channel = realtime.channel(topic, { config: { private: true } });
      channel.on('broadcast', { event: LIVE_EVENT_NAME }, (message) => {
        const payload = isRecord(message) && 'payload' in message ? message.payload : message;
        onEvent(payload);
      });
      channel.subscribe((status) => onStatus(status));
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        void channel.unsubscribe();
      };
    },
  };
}

export type LiveFeedOptions = {
  session: unknown;
  load: LiveEventLoader;
  transport?: LiveTransport | null;
  query?: LiveEventQuery;
  pollMs?: number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
};

export interface LiveFeed {
  readonly session: StoreSession;
  readonly topic: string;
  readonly status: LiveStatus;
  readonly events: readonly LiveEvent[];
  start(): Promise<void>;
  stop(): void;
  refresh(): Promise<readonly LiveEvent[]>;
  onEvents(listener: (added: readonly LiveEvent[]) => void): () => void;
  onStatus(listener: (status: LiveStatus) => void): () => void;
}

export function createLiveFeed(options: LiveFeedOptions): LiveFeed {
  const session = validateSession(options.session);
  const topic = liveTopicForCompany(session.companyId);
  const query = options.query ?? {};
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? LIVE_POLL_MS));
  const schedule =
    options.setTimeout ?? ((callback: () => void, ms: number) => globalThis.setTimeout(callback, ms));
  const cancel =
    options.clearTimeout ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  let status: LiveStatus = 'connecting';
  let started = false;
  let stopped = false;
  let unsubscribe: (() => void) | null = null;
  let pollTimer: unknown = null;
  let fallbackTimer: unknown = null;
  let refreshQueue: Promise<readonly LiveEvent[]> = Promise.resolve([]);
  const events: LiveEvent[] = [];
  const seen = new Set<string>();
  const eventListeners = new Set<(added: readonly LiveEvent[]) => void>();
  const statusListeners = new Set<(status: LiveStatus) => void>();

  function setStatus(next: LiveStatus): void {
    if (status === next) return;
    status = next;
    for (const listener of [...statusListeners]) listener(next);
  }

  function emit(added: LiveEvent[]): void {
    if (added.length === 0) return;
    for (const listener of [...eventListeners]) listener(added);
  }

  function append(candidates: LiveEvent[]): LiveEvent[] {
    const added: LiveEvent[] = [];
    let last = events.length > 0 ? events[events.length - 1].seq : -1;
    for (const event of candidates) {
      if (seen.has(event.event_id)) continue;
      if (event.seq <= last) continue; // nothing older than what the screen holds, and never twice
      seen.add(event.event_id);
      events.push(event);
      added.push(event);
      last = event.seq;
    }
    return added;
  }

  function cursor(): string | null {
    return events.length > 0 ? events[events.length - 1].event_id : null;
  }

  async function doRefresh(): Promise<readonly LiveEvent[]> {
    const rows = await options.load(session, cursor(), query);
    const normalized: LiveEvent[] = [];
    for (const row of rows as unknown[]) {
      const event = normalizeLiveEvent(row, session.companyId);
      if (event) normalized.push(event);
    }
    normalized.sort((a, b) => a.seq - b.seq || a.event_id.localeCompare(b.event_id));
    const added = append(normalized);
    emit(added);
    return added;
  }

  function refresh(): Promise<readonly LiveEvent[]> {
    const run = refreshQueue.then(doRefresh, doRefresh);
    refreshQueue = run.catch(() => []);
    return run;
  }

  function onBroadcast(payload: unknown): void {
    if (stopped) return;
    const event = normalizeLiveEvent(payload, session.companyId);
    if (!event) return; // another company's event or a malformed one is dropped
    if (seen.has(event.event_id)) return;
    const last = events.length > 0 ? events[events.length - 1].seq : -1;
    if (event.seq <= last) return;
    const expected = events.length > 0 ? last + 1 : 1;
    if (event.seq > expected) {
      // A gap means events arrived while the live line was away: ask for all
      // of them in order rather than showing this one out of turn.
      void refresh().catch(() => {});
      return;
    }
    const added = append([event]);
    emit(added);
  }

  function cancelPoll(): void {
    if (pollTimer !== null) {
      cancel(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll(): void {
    if (stopped || pollTimer !== null) return;
    pollTimer = schedule(() => {
      pollTimer = null;
      if (stopped || status !== 'polling') return;
      void refresh().catch(() => {});
      schedulePoll();
    }, pollMs);
  }

  function startPolling(): void {
    setStatus('polling');
    schedulePoll();
  }

  function cancelFallback(): void {
    if (fallbackTimer !== null) {
      cancel(fallbackTimer);
      fallbackTimer = null;
    }
  }

  function armFallback(): void {
    if (fallbackTimer !== null || stopped) return;
    fallbackTimer = schedule(() => {
      fallbackTimer = null;
      if (stopped || status === 'live') return;
      // The live line never answered: ask once now, then keep asking.
      startPolling();
      void refresh().catch(() => {});
    }, pollMs);
  }

  function handleStatus(raw: string): void {
    if (stopped) return;
    if (raw === 'SUBSCRIBED') {
      cancelFallback();
      cancelPoll();
      setStatus('live');
      // On return, catch up on everything missed while the live line was away.
      // If the catch-up ask itself fails, fall back to asking until it works.
      void refresh()
        .then(() => {
          if (!stopped && status === 'live') cancelPoll();
        })
        .catch(() => {
          if (!stopped) startPolling();
        });
    } else if (raw === 'CHANNEL_ERROR' || raw === 'TIMED_OUT' || raw === 'CLOSED') {
      cancelFallback();
      startPolling();
    }
  }

  async function start(): Promise<void> {
    if (started) return;
    started = true;
    stopped = false;
    try {
      await refresh();
    } catch {
      // Offline at first: the screen keeps trying by asking below.
    }
    if (stopped) return;
    if (!options.transport) {
      startPolling();
      return;
    }
    try {
      unsubscribe = options.transport.subscribe({ session, onEvent: onBroadcast, onStatus: handleStatus });
    } catch {
      startPolling();
      return;
    }
    if (status === 'connecting') armFallback();
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    cancelPoll();
    cancelFallback();
    if (unsubscribe) {
      const close = unsubscribe;
      unsubscribe = null;
      try {
        close();
      } catch {
        // A channel that is already gone needs no close.
      }
    }
    setStatus('stopped');
    eventListeners.clear();
    statusListeners.clear();
  }

  return {
    session,
    topic,
    get status() {
      return status;
    },
    get events() {
      return events.slice();
    },
    start,
    stop,
    refresh,
    onEvents(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  };
}

export type SupabaseLiveFeedOptions = Omit<LiveFeedOptions, 'session' | 'load' | 'transport'> &
  EventTableOptions;

export function createSupabaseLiveFeed(
  client: SupabaseClient,
  session: unknown,
  options: SupabaseLiveFeedOptions = {},
): LiveFeed {
  const { table, schema, companyColumn, ...feedOptions } = options;
  return createLiveFeed({
    ...feedOptions,
    session,
    load: createSupabaseEventLoader(client, { table, schema, companyColumn }),
    transport: createSupabaseLiveTransport(client),
  });
}
