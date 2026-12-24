// F76 — working steps and progress (S5, F76-A1 to F76-A5).
//
// Everything shown comes from stored step and card events that carry this
// chat's origin tag (studio:<chat id>, F66), in their stored order. Nothing is
// invented. A step event of a linked campaign with no origin is work started
// outside this chat: it is kept under the plain line "Done outside this chat"
// and is not counted as a step of this turn.
//
// This module stays free of server-only imports so the S5 part can import it
// in the browser. The route's server side lives in components/steps/events-server.ts.

import { z } from 'zod';
import { apiFetch } from './auth/client';
import { idSchema, lineSchema, timeSchema } from './contract/common';
import { originTagForChat } from './contract/header';

export const EVENTS_ROUTE = '/api/events';
export const STEPS_POLL_MS = 3000;
export const DONE_OUTSIDE_LINE = 'Done outside this chat';

export const STEP_STATES = ['waiting', 'now', 'done', 'failed'] as const;
export type StepState = (typeof STEP_STATES)[number];

export const eventOriginSchema = z.looseObject({
  door: z.enum(['chat', 'app', 'claude-nine', 'schedule']),
  ref: z.string().regex(/^\S{1,200}$/).optional(),
});

// Phase one's step event shape (step_event.json), plus the app's optional
// turn_id when the stored row carries one and any fields the pack adds later.
export const stepEventSchema = z.looseObject({
  event_id: idSchema,
  run_id: idSchema,
  occurred_at: timeSchema,
  event_type: z.literal('step'),
  step: z.string().regex(/^[a-z][a-z0-9_.]{0,79}$/, 'must be a step name'),
  state: z.enum(STEP_STATES),
  line: lineSchema,
  origin: eventOriginSchema.optional(),
  command_id: idSchema.optional(),
  command_outcome: z.enum(['done', 'refused']).optional(),
  stage: z.enum(['plan', 'ads', 'pictures', 'pages', 'follow-up']).optional(),
  stage_state: z.enum(['working', 'checking', 'waiting_on_owner', 'failed', 'done', 'cancelled']).optional(),
  approval_id: idSchema.optional(),
  result_ref: z.string().optional(),
  links: z.looseObject({ ad_job_id: idSchema.optional(), build_card_id: idSchema.optional() }).optional(),
  turn_id: idSchema.optional(),
});

export type StepEvent = z.infer<typeof stepEventSchema>;

// Phase one's card event shape (card_event.json), kept whole so F77 can read
// the card payloads from the same route answer (F77 depends on F76).
export const cardEventSchema = z.looseObject({
  event_id: idSchema,
  run_id: idSchema,
  occurred_at: timeSchema,
  event_type: z.literal('card'),
  card_kind: z.string().min(1).max(80),
  record: z.looseObject({ kind: z.string().min(1), id: idSchema, revision: z.number().int().min(1).optional() }),
  title: lineSchema,
  state: z.enum(['draft', 'waiting_on_owner', 'blocked', 'ready', 'live', 'done']),
  origin: eventOriginSchema.optional(),
  turn_id: idSchema.optional(),
});

export type CardEvent = z.infer<typeof cardEventSchema>;
export type ChatEvent = StepEvent | CardEvent;

export type EventsAnswer = {
  ok: true;
  chat_id: string;
  origin_tag: string;
  events: ChatEvent[];
  next_after: string | null;
  running: boolean;
};

export type EventsQuery = { chat_id: string; after?: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseStepEvent(raw: unknown): StepEvent | null {
  const parsed = stepEventSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseCardEvent(raw: unknown): CardEvent | null {
  const parsed = cardEventSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseChatEvent(raw: unknown): ChatEvent | null {
  if (!isRecord(raw)) return null;
  if (raw.event_type === 'step') return parseStepEvent(raw);
  if (raw.event_type === 'card') return parseCardEvent(raw);
  return null;
}

// The origin tag an event carries, or null when it carries none. The tag is
// origin.ref, as F66 copies it onto every step and card event of the work.
export function eventOriginRef(raw: unknown): string | null {
  if (!isRecord(raw) || !isRecord(raw.origin)) return null;
  const ref = raw.origin.ref;
  return typeof ref === 'string' && ref.length > 0 ? ref : null;
}

export function belongsToChat(event: Pick<ChatEvent, 'origin'>, originTag: string): boolean {
  return event.origin?.ref === originTag;
}

// A step event with no chat origin tag belongs to work started in chat or
// Telegram (or elsewhere outside this chat).
export function isDoneOutside(event: Pick<ChatEvent, 'origin'>): boolean {
  return eventOriginRef(event) === null;
}

export function eventIsForChat(event: Pick<ChatEvent, 'origin'>, originTag: string): boolean {
  return belongsToChat(event, originTag) || isDoneOutside(event);
}

export type SelectedSteps = {
  mine: StepEvent[];
  outside: StepEvent[];
  cards: CardEvent[];
};

// Keep stored order. Events with another chat's origin are not this chat's and
// are left out. If events carry turn_id, the shown turn is filtered to it; when
// they do not, every event of this chat is the turn shown.
// shortcut: without a stored turn_id, scope a turn with initial_after; add a
// stored turn_id to every event when F100's turn writer names one.
export function selectSteps(
  events: readonly ChatEvent[],
  originTag: string,
  turnId?: string | null,
): SelectedSteps {
  const turnScoped = Boolean(turnId) && events.some((event) => event.event_type === 'step' && event.turn_id !== undefined);
  const mine: StepEvent[] = [];
  const outside: StepEvent[] = [];
  const cards: CardEvent[] = [];
  for (const event of events) {
    if (!eventIsForChat(event, originTag)) continue;
    const isMine = belongsToChat(event, originTag);
    if (event.event_type === 'card') {
      if (turnScoped && event.turn_id !== undefined && event.turn_id !== turnId) continue;
      cards.push(event);
      continue;
    }
    if (isMine) {
      if (turnScoped && event.turn_id !== turnId) continue;
      mine.push(event);
    } else {
      outside.push(event);
    }
  }
  return { mine, outside, cards };
}

export const STATE_WORDS: Record<StepState, string> = {
  waiting: 'Waiting',
  now: 'Now',
  done: 'Done',
  failed: 'Failed',
};

export type StepSummary = {
  count: number;
  mine: StepEvent[];
  outside: StepEvent[];
  cards: CardEvent[];
  current: StepEvent | null;
  failed: StepEvent[];
  last: StepEvent | null;
  working: boolean;
  waiting: boolean;
  headline: string;
  finishedLine: string | null;
};

// The count while working equals the number of step events of the turn; the
// finished line equals the final count. No step is made up and no count is
// guessed.
export function summarizeSteps(
  events: readonly ChatEvent[],
  originTag: string,
  turnId?: string | null,
): StepSummary {
  const { mine, outside, cards } = selectSteps(events, originTag, turnId);
  const count = mine.length;
  const last = count > 0 ? mine[count - 1] : null;
  const working = last?.state === 'now';
  const waiting = last?.state === 'waiting';
  const finishedLine = !working && !waiting && count > 0 ? `Done in ${count} steps` : null;
  const waitingLine = waiting && count > 0 ? `Waiting at step ${count}` : null;
  const headline = working
    ? `Working, step ${count}`
    : waitingLine ?? finishedLine ?? '';
  return {
    count,
    mine,
    outside,
    cards,
    current: working ? last : null,
    failed: mine.filter((step) => step.state === 'failed'),
    last,
    working,
    waiting,
    headline,
    finishedLine,
  };
}

export function mergeEvents(existing: readonly ChatEvent[], incoming: readonly ChatEvent[]): ChatEvent[] {
  const seen = new Set(existing.map((event) => event.event_id));
  const next = [...existing];
  for (const event of incoming) {
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    next.push(event);
  }
  return next;
}

export function chatEventsPath(chatId: string, after: string | null = null): string {
  const params = new URLSearchParams({ chat_id: chatId });
  if (after) params.set('after', after);
  return `${EVENTS_ROUTE}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Client call to the events route (browser side; tests stand in for fetch).
// ---------------------------------------------------------------------------

type RawAnswer = {
  ok?: boolean;
  chat_id?: unknown;
  origin_tag?: unknown;
  events?: unknown;
  next_after?: unknown;
  running?: unknown;
  refusal?: string;
  message?: string;
};

async function readAnswer(response: Response): Promise<RawAnswer | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return isRecord(parsed) ? (parsed as RawAnswer) : null;
  } catch {
    return null;
  }
}

export async function fetchChatEvents(
  query: EventsQuery,
  fetchImpl: typeof fetch = apiFetch,
): Promise<EventsAnswer> {
  const response = await fetchImpl(chatEventsPath(query.chat_id, query.after ?? null), {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true || !Array.isArray(data.events)) {
    const message =
      typeof data?.message === 'string' && data.message.length > 0
        ? data.message
        : 'The steps could not be loaded.';
    throw new Error(message);
  }
  const events: ChatEvent[] = [];
  for (const raw of data.events) {
    const parsed = parseChatEvent(raw);
    if (parsed) events.push(parsed);
  }
  return {
    ok: true,
    chat_id: typeof data.chat_id === 'string' ? data.chat_id : query.chat_id,
    origin_tag:
      typeof data.origin_tag === 'string' ? data.origin_tag : originTagForChat(query.chat_id),
    events,
    next_after: typeof data.next_after === 'string' ? data.next_after : query.after ?? null,
    running: data.running === true,
  };
}

// ---------------------------------------------------------------------------
// Polling: ask with the last event point while a step is running; stop when no
// step is running; start again (restart) when the owner sends a message.
// ---------------------------------------------------------------------------

export type PollTimers = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type StepsPollerOptions = {
  chat_id: string;
  fetchEvents?: (query: EventsQuery) => Promise<EventsAnswer>;
  onAnswer?: (answer: EventsAnswer) => void;
  onError?: (error: unknown) => void;
  after?: string | null;
  poll_ms?: number;
  timers?: PollTimers;
};

export type StepsPoller = {
  start: (after?: string | null) => Promise<EventsAnswer | null>;
  restart: (after?: string | null) => Promise<EventsAnswer | null>;
  stop: () => void;
  isPolling: () => boolean;
  after: () => string | null;
};

const defaultTimers: PollTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createStepsPoller(options: StepsPollerOptions): StepsPoller {
  const timers = options.timers ?? defaultTimers;
  const fetcher = options.fetchEvents ?? ((query: EventsQuery) => fetchChatEvents(query));
  const pollMs = Math.max(1, options.poll_ms ?? STEPS_POLL_MS);
  let cursor: string | null = options.after ?? null;
  let timer: unknown = null;
  let active = false;
  let generation = 0;

  function clearTimer(): void {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  }

  async function ask(gen: number): Promise<EventsAnswer | null> {
    let answer: EventsAnswer;
    try {
      answer = await fetcher({ chat_id: options.chat_id, after: cursor });
    } catch (error) {
      if (gen === generation) {
        active = false;
        options.onError?.(error);
      }
      return null;
    }
    if (gen !== generation) return null;
    options.onAnswer?.(answer);
    if (typeof answer.next_after === 'string') cursor = answer.next_after;
    else if (answer.events.length > 0) cursor = answer.events[answer.events.length - 1].event_id;
    active = answer.running === true;
    if (active) {
      timer = timers.setTimeout(() => {
        timer = null;
        if (gen === generation) void ask(gen);
      }, pollMs);
    }
    return answer;
  }

  function start(after?: string | null): Promise<EventsAnswer | null> {
    generation += 1;
    clearTimer();
    active = true;
    if (after !== undefined) cursor = after;
    return ask(generation);
  }

  return {
    start,
    restart: start,
    stop(): void {
      generation += 1;
      clearTimer();
      active = false;
    },
    isPolling: (): boolean => active,
    after: (): string | null => cursor,
  };
}
