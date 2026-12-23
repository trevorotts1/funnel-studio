// F76 — working steps and progress (S5, slot `thread-steps`).
//
// Everything shown comes from stored step events that carry this chat's
// origin tag (`studio:<chat id>`), or from step events of a linked campaign
// marked "Done outside this chat". Nothing is invented and the stored order is
// kept. A campaign becomes linked to a chat the first time one of its events
// carries that chat's origin tag.
//
// No test and no code path here reaches a live service, a browser or a model.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { idSchema, originTagForChat } from './contract';

export const STEP_EVENTS_ROUTE = '/api/events';
export const STEP_POLL_MS = 3000;
export const OUTSIDE_CHAT_LINE = 'Done outside this chat';

export const STEP_STATES = ['waiting', 'now', 'done', 'failed'] as const;
export type StepState = (typeof STEP_STATES)[number];

export const STEP_STATE_LABELS: Record<StepState, string> = {
  waiting: 'Waiting',
  now: 'Working now',
  done: 'Done',
  failed: 'Failed',
};

export function workingLine(count: number): string {
  return `Working, step ${count}`;
}

export function waitingLine(count: number): string {
  return `Waiting, step ${count}`;
}

export function doneLine(count: number): string {
  return `Done in ${count} ${count === 1 ? 'step' : 'steps'}`;
}

// ---------------------------------------------------------------------------
// Stored events
// ---------------------------------------------------------------------------

export type EventOrigin = { door: string; ref?: string };

export type TurnRecord = {
  turn_id: string;
  role: 'owner' | 'agent' | string;
  seq: number;
  created_at: string;
};

export type StoredStepEvent = {
  event_id: string;
  company_id: string | null;
  run_id: string;
  seq: number;
  kind: 'step';
  occurred_at: string;
  step: string;
  state: StepState;
  line: string;
  origin: EventOrigin | null;
  turn_id: string | null;
  chat_id: string | null;
};

export type StoredCardEvent = {
  event_id: string;
  company_id: string | null;
  run_id: string;
  seq: number;
  kind: 'card';
  occurred_at: string;
  card_kind: string;
  card: unknown;
  origin: EventOrigin | null;
  turn_id: string | null;
  chat_id: string | null;
};

export type StoredEvent = StoredStepEvent | StoredCardEvent;

// One event as the screen reads it (also accepted by F75's
// normalizeThreadEvent: event_id, chat_id, turn_id, kind, text, card_kind,
// card, created_at, seq).
export type EventView = {
  event_id: string;
  chat_id: string;
  turn_id: string | null;
  run_id: string;
  seq: number;
  kind: 'step' | 'card';
  text: string | null;
  step: string | null;
  state: StepState | null;
  line: string | null;
  card_kind: string | null;
  card: unknown;
  origin_tag: string | null;
  created_at: string;
  outside: boolean;
};

const TIME_PATTERN =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asId(value: unknown): string | null {
  const parsed = idSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function asTime(value: unknown): string | null {
  return typeof value === 'string' && TIME_PATTERN.test(value) ? value : null;
}

function asLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length < 1 || value.length > 300) return null;
  if (/[\r\n]/.test(value)) return null;
  return value;
}

function asOrigin(value: unknown): EventOrigin | null {
  if (!isRecord(value)) return null;
  const door = typeof value.door === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value.door) ? value.door : null;
  if (!door) return null;
  if (value.ref === undefined) return { door };
  if (typeof value.ref !== 'string' || value.ref.length < 1 || value.ref.length > 200 || /\s/.test(value.ref)) {
    return { door };
  }
  return { door, ref: value.ref };
}

function asStepState(value: unknown): StepState | null {
  return typeof value === 'string' && (STEP_STATES as readonly string[]).includes(value)
    ? (value as StepState)
    : null;
}

// Accepts the engine's stored events table row (kind step_event/card_event and
// the canonical event JSON in `text`) and an already-normalised stored event.
// Anything that is not a step or card event, or does not keep the event shape,
// is dropped so nothing is ever invented.
export function parseEventRow(row: unknown): StoredEvent | null {
  if (!isRecord(row)) return null;

  let embedded: Record<string, unknown> | null = null;
  if (typeof row.text === 'string') {
    const trimmed = row.text.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) embedded = parsed;
      } catch {
        embedded = null;
      }
    }
  }
  const event: Record<string, unknown> = embedded ?? row;

  const rawKind = event.event_type ?? row.event_type ?? event.kind ?? row.kind;
  const kind =
    rawKind === 'step' || rawKind === 'step_event'
      ? 'step'
      : rawKind === 'card' || rawKind === 'card_event'
        ? 'card'
        : null;
  if (!kind) return null;

  const eventId = asId(event.event_id ?? row.event_id ?? row.id);
  const runId = asId(event.run_id ?? row.run_id);
  const occurredAt = asTime(event.occurred_at ?? row.occurred_at ?? row.created_at);
  if (!eventId || !runId || !occurredAt) return null;

  const rawSeq = row.seq ?? event.seq;
  const seq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? Math.floor(rawSeq) : 0;
  const origin = asOrigin(event.origin ?? row.origin);
  const turnId = asId(event.turn_id ?? row.turn_id);
  const chatId = asId(event.chat_id ?? row.chat_id);
  const companyId = asId(event.client_id ?? row.client_id ?? event.company_id ?? row.company_id);

  if (kind === 'step') {
    const step = asId(event.step ?? row.step);
    const state = asStepState(event.state ?? row.state);
    const line =
      asLine(event.line ?? row.line) ??
      asLine(event.text) ??
      (typeof row.text === 'string' && embedded === null ? asLine(row.text) : null);
    if (!step || !state || !line) return null;
    return {
      event_id: eventId,
      company_id: companyId,
      run_id: runId,
      seq,
      kind: 'step',
      occurred_at: occurredAt,
      step,
      state,
      line,
      origin,
      turn_id: turnId,
      chat_id: chatId,
    };
  }

  const rawCardKind = event.card_kind ?? row.card_kind;
  const cardKind = typeof rawCardKind === 'string' && rawCardKind.length > 0 ? rawCardKind.slice(0, 64) : 'unknown';
  const card =
    event.card ?? event.payload ?? event.content ?? row.card ?? row.payload ?? row.content ?? event;
  return {
    event_id: eventId,
    company_id: companyId,
    run_id: runId,
    seq,
    kind: 'card',
    occurred_at: occurredAt,
    card_kind: cardKind,
    card,
    origin,
    turn_id: turnId,
    chat_id: chatId,
  };
}

export function utcSeconds(date: Date): string {
  return new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().replace(/\.000Z$/, 'Z');
}

// ---------------------------------------------------------------------------
// Store interface, in-memory stand-in and Supabase store
// ---------------------------------------------------------------------------

export type StepsChat = { id: string; company_id: string; created_at?: string };

export interface StepsStore {
  getChat(chatId: string, companyId: string): Promise<StepsChat | null>;
  listChatLinks(chatId: string, companyId: string): Promise<string[]>;
  linkCampaign(chatId: string, companyId: string, runId: string, at: string): Promise<void>;
  listCompanyEvents(companyId: string): Promise<StoredEvent[]>;
  listTurns(chatId: string, companyId: string): Promise<TurnRecord[]>;
}

type MemoryEvent = StoredEvent & { company_id: string | null };
type MemoryTurn = TurnRecord & { chat_id: string; company_id: string };

export class InMemoryStepsStore implements StepsStore {
  chats: StepsChat[] = [];
  links: Array<{ chat_id: string; company_id: string; run_id: string; linked_at: string }> = [];
  events: MemoryEvent[] = [];
  turns: MemoryTurn[] = [];
  linkWrites = 0;

  addChat(chat: StepsChat): this {
    this.chats.push({ ...chat });
    return this;
  }

  addLink(chatId: string, companyId: string, runId: string, linkedAt = '2026-12-22T14:00:00Z'): this {
    if (this.links.some((link) => link.chat_id === chatId && link.company_id === companyId && link.run_id === runId)) {
      return this;
    }
    this.links.push({ chat_id: chatId, company_id: companyId, run_id: runId, linked_at: linkedAt });
    return this;
  }

  addTurn(companyId: string, chatId: string, turn: TurnRecord): this {
    this.turns.push({ ...turn, chat_id: chatId, company_id: companyId });
    return this;
  }

  addEvent(companyId: string, event: StoredEvent): this {
    this.events.push({ ...event, company_id: event.company_id ?? companyId });
    return this;
  }

  addRow(companyId: string, row: unknown): this {
    const parsed = parseEventRow(row);
    if (parsed) this.events.push({ ...parsed, company_id: parsed.company_id ?? companyId });
    return this;
  }

  async getChat(chatId: string, companyId: string): Promise<StepsChat | null> {
    const chat = this.chats.find((item) => item.id === chatId && item.company_id === companyId);
    return chat ? { ...chat } : null;
  }

  async listChatLinks(chatId: string, companyId: string): Promise<string[]> {
    return this.links
      .filter((link) => link.chat_id === chatId && link.company_id === companyId)
      .sort((a, b) => a.linked_at.localeCompare(b.linked_at))
      .map((link) => link.run_id);
  }

  async linkCampaign(chatId: string, companyId: string, runId: string, at: string): Promise<void> {
    this.linkWrites += 1;
    this.addLink(chatId, companyId, runId, at);
  }

  async listCompanyEvents(companyId: string): Promise<StoredEvent[]> {
    return this.events
      .map((event, index) => ({ event, index }))
      .filter(({ event }) => event.company_id === companyId)
      .sort((a, b) => a.event.seq - b.event.seq || a.index - b.index)
      .map(({ event }) => ({ ...event }));
  }

  async listTurns(chatId: string, companyId: string): Promise<TurnRecord[]> {
    return this.turns
      .filter((turn) => turn.chat_id === chatId && turn.company_id === companyId)
      .sort((a, b) => a.seq - b.seq)
      .map((turn) => ({ turn_id: turn.turn_id, role: turn.role, seq: turn.seq, created_at: turn.created_at }));
  }
}

export function createInMemoryStepsStore(): InMemoryStepsStore {
  return new InMemoryStepsStore();
}

type Row = Record<string, unknown>;

type DbResult = { data: unknown; error: { message?: string; code?: string } | null };

type QueryBuilder = PromiseLike<DbResult> & {
  select: (columns: string) => QueryBuilder;
  eq: (column: string, value: unknown) => QueryBuilder;
  order: (column: string, options?: { ascending?: boolean }) => QueryBuilder;
  insert: (row: Row) => QueryBuilder;
  maybeSingle: () => Promise<DbResult>;
};

type ClientLike = {
  from: (table: string) => QueryBuilder;
};

function clientOf(client: SupabaseClient): ClientLike {
  const candidate = client as unknown as { from?: unknown } | null;
  if (!candidate || typeof candidate.from !== 'function') {
    throw new StepsRefusal('events_unavailable', 'Steps are not available right now.', 503);
  }
  return candidate as ClientLike;
}

function dbFailure(error: { message?: string } | null, what: string): StepsRefusal {
  const detail = error && typeof error.message === 'string' ? error.message : 'refused';
  return new StepsRefusal('events_unavailable', `The stored steps could not be read: ${what} (${detail}).`, 503);
}

// Reads the engine's own stored events table through the session-bound client
// (row rules stay in force). The engine's table holds one row per event:
// client_id, event_id, run_id, kind (step_event, card_event, named_event),
// seq and the canonical event JSON in `text`.
export class SupabaseStepsStore implements StepsStore {
  private readonly client: ClientLike;

  constructor(client: SupabaseClient) {
    this.client = clientOf(client);
  }

  async getChat(chatId: string, companyId: string): Promise<StepsChat | null> {
    const { data, error } = await this.client
      .from('chats')
      .select('id, company_id, created_at')
      .eq('company_id', companyId)
      .eq('id', chatId)
      .maybeSingle();
    if (error) throw new StepsRefusal('events_unavailable', 'The chat could not be read.', 503);
    if (!isRecord(data) || data.company_id !== companyId || typeof data.id !== 'string') return null;
    return {
      id: data.id,
      company_id: data.company_id,
      created_at: typeof data.created_at === 'string' ? data.created_at : undefined,
    };
  }

  async listChatLinks(chatId: string, companyId: string): Promise<string[]> {
    const { data, error } = await this.client
      .from('chat_campaign_links')
      .select('run_id')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('linked_at', { ascending: true });
    if (error) throw new StepsRefusal('events_unavailable', 'The linked campaigns could not be read.', 503);
    const rows = Array.isArray(data) ? (data as Row[]) : [];
    return rows.map((row) => asId(row.run_id)).filter((id): id is string => id !== null);
  }

  async linkCampaign(chatId: string, companyId: string, runId: string, at: string): Promise<void> {
    const { error } = await this.client
      .from('chat_campaign_links')
      .insert({ chat_id: chatId, company_id: companyId, run_id: runId, linked_at: at });
    if (error && error.code !== '23505') {
      throw new StepsRefusal('events_unavailable', 'The campaign could not be linked to this chat.', 503);
    }
  }

  async listCompanyEvents(companyId: string): Promise<StoredEvent[]> {
    const { data, error } = await this.client
      .from('events')
      .select('*')
      .eq('client_id', companyId)
      .order('seq', { ascending: true });
    if (error) throw dbFailure(error, 'events');
    const rows = Array.isArray(data) ? (data as Row[]) : [];
    const out: StoredEvent[] = [];
    for (const row of rows) {
      if (isRecord(row) && typeof row.client_id === 'string' && row.client_id !== companyId) continue;
      const parsed = parseEventRow(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async listTurns(chatId: string, companyId: string): Promise<TurnRecord[]> {
    const { data, error } = await this.client
      .from('turns')
      .select('id, role, seq, created_at')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('seq', { ascending: true });
    if (error) throw new StepsRefusal('events_unavailable', 'The turns could not be read.', 503);
    const rows = Array.isArray(data) ? (data as Row[]) : [];
    const turns: TurnRecord[] = [];
    for (const row of rows) {
      const id = asId(row.id);
      const created = asTime(typeof row.created_at === 'string' ? utcSeconds(new Date(row.created_at)) : null);
      if (!id || !created || typeof row.seq !== 'number') continue;
      turns.push({ turn_id: id, role: typeof row.role === 'string' ? row.role : 'owner', seq: row.seq, created_at: created });
    }
    return turns;
  }
}

export function createSupabaseStepsStore(client: SupabaseClient): SupabaseStepsStore {
  return new SupabaseStepsStore(client);
}

// The production store: a session-scoped client, so the company's row rules
// stay in force on every read. Null when Supabase is not configured.
export function createSessionStepsStore(token: string): SupabaseStepsStore | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publicKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !publicKey) return null;
  const client = createClient(url, publicKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  return new SupabaseStepsStore(client);
}

// ---------------------------------------------------------------------------
// Views, summaries and turn windows
// ---------------------------------------------------------------------------

export class StepsRefusal extends Error {
  readonly refusal: string;
  readonly status: number;

  constructor(refusal: string, message: string, status = 400) {
    super(message);
    this.name = 'StepsRefusal';
    this.refusal = refusal;
    this.status = status;
  }
}

export function toEventView(event: StoredEvent, chatId: string, originTag: string, linkedRuns: ReadonlySet<string>): EventView | null {
  const originTagOfEvent = event.origin?.ref ?? null;
  const isOrigin = originTagOfEvent === originTag;
  const isOutside = !isOrigin && event.kind === 'step' && linkedRuns.has(event.run_id);
  if (!isOrigin && !isOutside) return null;

  const base = {
    event_id: event.event_id,
    chat_id: chatId,
    turn_id: event.turn_id,
    run_id: event.run_id,
    seq: event.seq,
    origin_tag: originTagOfEvent,
    created_at: event.occurred_at,
    outside: isOutside,
  };
  if (event.kind === 'step') {
    return {
      ...base,
      kind: 'step',
      text: event.line,
      step: event.step,
      state: event.state,
      line: event.line,
      card_kind: null,
      card: null,
    };
  }
  return {
    ...base,
    kind: 'card',
    text: null,
    step: null,
    state: null,
    line: null,
    card_kind: event.card_kind,
    card: event.card,
  };
}

export type TurnWindow = {
  turn_id: string;
  start: string;
  end: string | null;
  inclusive_end: boolean;
};

// The events of one turn: from its message to the next turn (or the agent turn
// stored when the work finishes). An agent turn owns the work prompted by the
// owner turn before it.
// shortcut: turn boundaries use stored created_at windows, so a message queued
// mid-turn can blur a boundary; upgrade when stored events carry turn_id.
export function turnWindow(turns: readonly TurnRecord[], turnId: string): TurnWindow | null {
  const sorted = [...turns].sort((a, b) => a.seq - b.seq);
  const index = sorted.findIndex((turn) => turn.turn_id === turnId);
  if (index < 0) return null;
  const turn = sorted[index];
  const start = asTime(turn.created_at);
  if (!start) return null;
  if (turn.role === 'agent') {
    const previous = index > 0 ? sorted[index - 1] : null;
    const previousStart = previous ? asTime(previous.created_at) : null;
    return { turn_id: turnId, start: previousStart ?? start, end: start, inclusive_end: true };
  }
  const next = index + 1 < sorted.length ? sorted[index + 1] : null;
  const nextTime = next ? asTime(next.created_at) : null;
  if (!nextTime) return { turn_id: turnId, start, end: null, inclusive_end: false };
  return {
    turn_id: turnId,
    start,
    end: nextTime,
    inclusive_end: next ? next.role === 'agent' : false,
  };
}

export function eventBelongsToTurn(event: EventView, turnId: string, window: TurnWindow): boolean {
  if (event.turn_id !== null) return event.turn_id === turnId;
  if (event.created_at < window.start) return false;
  if (window.end === null) return true;
  return window.inclusive_end ? event.created_at <= window.end : event.created_at < window.end;
}

export function selectStepsForChat(
  events: readonly EventView[],
  originTag: string,
  turnId?: string | null,
): EventView[] {
  return events.filter((event) => {
    if (event.kind !== 'step') return false;
    if (turnId && event.turn_id !== null && event.turn_id !== turnId) return false;
    return event.origin_tag === originTag || event.outside;
  });
}

export type StepsStatus = 'idle' | 'working' | 'waiting' | 'done' | 'failed';

export type StepsSummary = {
  status: StepsStatus;
  running: boolean;
  count: number;
  headline: string;
  finished_line: string | null;
  steps: EventView[];
  outside: EventView[];
  current: EventView | null;
  current_index: number | null;
  failed: EventView[];
};

export function buildStepsSummary(events: readonly EventView[]): StepsSummary {
  const steps = events.filter((event) => event.kind === 'step' && !event.outside);
  const outside = events.filter((event) => event.kind === 'step' && event.outside);
  const count = steps.length;
  const failed = steps.filter((event) => event.state === 'failed');
  const latest = count > 0 ? steps[count - 1] : null;
  if (!latest) {
    return {
      status: 'idle',
      running: false,
      count: 0,
      headline: '',
      finished_line: null,
      steps,
      outside,
      current: null,
      current_index: null,
      failed,
    };
  }
  if (latest.state === 'now') {
    return {
      status: 'working',
      running: true,
      count,
      headline: workingLine(count),
      finished_line: null,
      steps,
      outside,
      current: latest,
      current_index: count - 1,
      failed,
    };
  }
  if (latest.state === 'waiting') {
    return {
      status: 'waiting',
      running: false,
      count,
      headline: waitingLine(count),
      finished_line: null,
      steps,
      outside,
      current: null,
      current_index: null,
      failed,
    };
  }
  const finished = doneLine(count);
  return {
    status: latest.state === 'failed' ? 'failed' : 'done',
    running: false,
    count,
    headline: finished,
    finished_line: finished,
    steps,
    outside,
    current: null,
    current_index: null,
    failed,
  };
}

export function isStepRunning(events: readonly EventView[]): boolean {
  return buildStepsSummary(events).running;
}

// ---------------------------------------------------------------------------
// Reading one chat's events (the route's whole job below the session check)
// ---------------------------------------------------------------------------

export type LoadEventsInput = {
  companyId: string;
  chatId: string;
  after?: string | null;
  turnId?: string | null;
  now?: Date;
};

export type LoadEventsResult = {
  chat_id: string;
  origin_tag: string;
  turn_id: string | null;
  linked_run_ids: string[];
  events: EventView[];
  last_event_id: string | null;
  running: boolean;
};

export async function loadChatEvents(store: StepsStore, input: LoadEventsInput): Promise<LoadEventsResult> {
  const companyId = asId(input.companyId);
  const chatId = asId(input.chatId);
  if (!companyId || !chatId) throw new StepsRefusal('bad_request', 'A chat id is needed.', 400);

  const chat = await store.getChat(chatId, companyId);
  if (!chat || chat.company_id !== companyId) {
    throw new StepsRefusal('chat_not_found', 'That chat is not in this company.', 404);
  }

  const originTag = originTagForChat(chatId);
  const linked = new Set<string>(await store.listChatLinks(chatId, companyId));
  const events = await store.listCompanyEvents(companyId);

  // A campaign becomes linked the first time one of its events carries this
  // chat's origin tag.
  const now = input.now ?? new Date();
  for (const event of events) {
    if (event.company_id !== null && event.company_id !== companyId) continue;
    if (event.origin?.ref !== originTag) continue;
    if (linked.has(event.run_id)) continue;
    await store.linkCampaign(chatId, companyId, event.run_id, utcSeconds(now));
    linked.add(event.run_id);
  }

  const seen = new Set<string>();
  const fullStream: EventView[] = [];
  for (const event of events) {
    if (event.company_id !== null && event.company_id !== companyId) continue;
    if (seen.has(event.event_id)) continue;
    const view = toEventView(event, chatId, originTag, linked);
    if (!view) continue;
    seen.add(event.event_id);
    fullStream.push(view);
  }
  const orderOf = new Map(fullStream.map((event, index) => [event.event_id, index]));

  const turnId = input.turnId ?? null;
  let stream = fullStream;
  if (turnId !== null) {
    if (!asId(turnId)) throw new StepsRefusal('turn_not_found', 'That turn is not in this chat.', 404);
    const turns = await store.listTurns(chatId, companyId);
    const window = turnWindow(turns, turnId);
    if (!window) throw new StepsRefusal('turn_not_found', 'That turn is not in this chat.', 404);
    stream = fullStream.filter((event) => eventBelongsToTurn(event, turnId, window));
  }

  const running = isStepRunning(stream);

  let out = stream;
  if (input.after != null && input.after !== '') {
    const at = orderOf.get(input.after);
    if (at === undefined) throw new StepsRefusal('after_not_found', 'That event is not in this chat.', 404);
    out = stream.filter((event) => (orderOf.get(event.event_id) ?? -1) > at);
  }

  const lastEventId = out.length > 0 ? out[out.length - 1].event_id : (input.after ?? null);

  return {
    chat_id: chatId,
    origin_tag: originTag,
    turn_id: turnId,
    linked_run_ids: [...linked],
    events: out,
    last_event_id: lastEventId,
    running,
  };
}

// ---------------------------------------------------------------------------
// The browser side: the transport and the poller (S5, F76-A3)
// ---------------------------------------------------------------------------

export type EventsResponse = {
  ok: true;
  events: EventView[];
  running: boolean;
  last_event_id: string | null;
};

export class StepsTransportError extends Error {
  readonly refusal: string;
  readonly status: number;

  constructor(message: string, refusal: string, status: number) {
    super(message);
    this.name = 'StepsTransportError';
    this.refusal = refusal;
    this.status = status;
  }
}

function parseEventView(raw: unknown): EventView | null {
  if (!isRecord(raw)) return null;
  const eventId = asId(raw.event_id);
  const chatId = asId(raw.chat_id);
  const runId = asId(raw.run_id);
  const createdAt = asTime(raw.created_at);
  const kind = raw.kind === 'step' || raw.kind === 'card' ? raw.kind : null;
  if (!eventId || !chatId || !runId || !createdAt || !kind) return null;
  if (typeof raw.outside !== 'boolean') return null;
  const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? Math.floor(raw.seq) : 0;
  const turnId = raw.turn_id === null ? null : asId(raw.turn_id);
  if (raw.turn_id !== null && raw.turn_id !== undefined && !turnId) return null;
  const originTag = raw.origin_tag === null ? null : asId(raw.origin_tag);
  if (raw.origin_tag !== null && raw.origin_tag !== undefined && !originTag) return null;
  const base = {
    event_id: eventId,
    chat_id: chatId,
    turn_id: turnId,
    run_id: runId,
    seq,
    origin_tag: originTag,
    created_at: createdAt,
    outside: raw.outside,
  };
  if (kind === 'step') {
    const step = asId(raw.step);
    const state = asStepState(raw.state);
    const line = asLine(raw.line);
    if (!step || !state || !line) return null;
    return { ...base, kind: 'step', text: line, step, state, line, card_kind: null, card: null };
  }
  const cardKind = typeof raw.card_kind === 'string' && raw.card_kind.length > 0 ? raw.card_kind : 'unknown';
  return { ...base, kind: 'card', text: null, step: null, state: null, line: null, card_kind: cardKind, card: raw.card ?? null };
}

export function parseEventsResponse(raw: unknown): EventsResponse {
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.events)) {
    throw new StepsTransportError('Steps are not available right now.', 'events_unreadable', 502);
  }
  const events: EventView[] = [];
  for (const item of raw.events) {
    const view = parseEventView(item);
    if (!view) throw new StepsTransportError('The stored steps could not be read.', 'events_unreadable', 502);
    events.push(view);
  }
  return {
    ok: true,
    events,
    running: raw.running === true,
    last_event_id: typeof raw.last_event_id === 'string' ? raw.last_event_id : null,
  };
}

export function buildEventsUrl(input: { chatId: string; turnId?: string | null; after?: string | null }): string {
  const params = new URLSearchParams();
  params.set('chat_id', input.chatId);
  if (input.turnId) params.set('turn_id', input.turnId);
  if (input.after) params.set('after', input.after);
  return `${STEP_EVENTS_ROUTE}?${params.toString()}`;
}

export type StepsTransport = {
  load(input: { chatId: string; turnId?: string | null; after?: string | null }): Promise<EventsResponse>;
};

export function createStepsTransport(options: {
  headers?: Record<string, string>;
  frame?: boolean;
  fetchImpl?: typeof fetch;
} = {}): StepsTransport {
  const frame = options.frame === true;
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  return {
    async load(input) {
      if (!fetchImpl) {
        throw new StepsTransportError('Steps are not available right now.', 'events_unavailable', 503);
      }
      let response: Response;
      try {
        response = await fetchImpl(buildEventsUrl(input), {
          method: 'GET',
          credentials: frame ? 'omit' : 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            ...(frame ? { 'x-fs-frame': '1' } : {}),
            ...(options.headers ?? {}),
          },
        });
      } catch {
        throw new StepsTransportError('Steps could not be reached right now.', 'events_unreachable', 503);
      }
      let data: unknown = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok || !isRecord(data) || data.ok !== true) {
        const message =
          isRecord(data) && typeof data.message === 'string' ? data.message : 'Steps are not available right now.';
        const refusal = isRecord(data) && typeof data.refusal === 'string' ? data.refusal : 'events_failed';
        throw new StepsTransportError(message, refusal, response.status);
      }
      return parseEventsResponse(data);
    },
  };
}

export function mergeEvents(existing: readonly EventView[], incoming: readonly EventView[]): EventView[] {
  const seen = new Set<string>();
  const out: EventView[] = [];
  for (const event of [...existing, ...incoming]) {
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    out.push(event);
  }
  return out;
}

export function lastEventId(events: readonly EventView[]): string | null {
  return events.length > 0 ? events[events.length - 1].event_id : null;
}

export type StepFeedState = {
  turn_id: string;
  events: EventView[];
  asking: boolean;
  running: boolean;
  error: string | null;
};

export type TimerHandle = unknown;

export type StepFeedOptions = {
  chatId: string;
  turnId: string;
  transport: StepsTransport;
  pollMs?: number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  onState?: (state: StepFeedState) => void;
};

// Asks again every few seconds while a step is running and stops when none
// is. When the owner sends a message the host hands a new turn id and
// startTurn begins asking again from the first event.
export class StepFeed {
  private readonly chatId: string;
  private readonly originTag: string;
  private readonly transport: StepsTransport;
  private readonly pollMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly onState: ((state: StepFeedState) => void) | undefined;
  private turnId: string;
  private state: StepFeedState;
  private active = false;
  private generation = 0;
  private timer: TimerHandle | null = null;

  constructor(options: StepFeedOptions) {
    this.chatId = options.chatId;
    this.originTag = originTagForChat(options.chatId);
    this.transport = options.transport;
    this.pollMs = Math.max(250, Math.floor(options.pollMs ?? STEP_POLL_MS));
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.onState = options.onState;
    this.turnId = options.turnId;
    this.state = { turn_id: options.turnId, events: [], asking: false, running: false, error: null };
  }

  getState(): StepFeedState {
    return { ...this.state, events: [...this.state.events] };
  }

  start(): void {
    this.active = true;
    this.kick();
  }

  // The owner sent a message: start again for the new turn, empty and asking.
  startTurn(turnId: string): void {
    this.active = true;
    this.turnId = turnId;
    this.generation += 1;
    this.clearScheduled();
    this.state = { turn_id: turnId, events: [], asking: false, running: false, error: null };
    this.emit();
    this.kick();
  }

  retry(): void {
    if (!this.active) {
      this.active = true;
    }
    this.kick();
  }

  stop(): void {
    this.active = false;
    this.generation += 1;
    this.clearScheduled();
  }

  private emit(): void {
    this.onState?.({ ...this.state, events: [...this.state.events] });
  }

  private clearScheduled(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private kick(): void {
    if (!this.active) return;
    this.clearScheduled();
    this.generation += 1;
    const generation = this.generation;
    this.state = { ...this.state, asking: true, error: null };
    this.emit();
    void this.ask(generation);
  }

  private scheduleNext(generation: number): void {
    if (!this.active || generation !== this.generation) return;
    this.clearScheduled();
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.active || generation !== this.generation) return;
      this.generation += 1;
      const next = this.generation;
      this.state = { ...this.state, asking: true };
      this.emit();
      void this.ask(next);
    }, this.pollMs);
  }

  private async ask(generation: number): Promise<void> {
    const turnId = this.turnId;
    const after = lastEventId(this.state.events);
    try {
      const response = await this.transport.load({ chatId: this.chatId, turnId, after });
      if (!this.active || generation !== this.generation) return;
      const merged = mergeEvents(this.state.events, response.events);
      const running = isStepRunning(selectStepsForChat(merged, this.originTag, turnId));
      this.state = { turn_id: turnId, events: merged, asking: false, running, error: null };
      this.emit();
      if (running) this.scheduleNext(generation);
    } catch (error) {
      if (!this.active || generation !== this.generation) return;
      const message = error instanceof Error ? error.message : 'Steps are not available right now.';
      this.state = { ...this.state, asking: false, error: message };
      this.emit();
      if (this.state.running) this.scheduleNext(generation);
    }
  }
}
