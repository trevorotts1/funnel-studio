// F75 — the shared conversation view types and pure helpers. Kept free of
// Node and Supabase imports so both the server data layer (lib/thread.ts) and
// the browser parts (components/thread/) use the same contract shapes.

import type { ReactNode } from 'react';
import { z } from 'zod';
import { apiFetch } from '../../lib/auth/client';
import {
  chatSchema,
  jobStateSchema,
  stoppedCardSchema,
  turnSchema,
  workingModeSchema,
} from '../../lib/contract';
import type {
  ApprovalDecider,
  ApprovalViewer,
  MessageSender,
  StoredCardEvent,
} from '../../lib/cards';

export type Chat = z.infer<typeof chatSchema>;
export type Turn = z.infer<typeof turnSchema>;
export type JobState = z.infer<typeof jobStateSchema>;
export type WorkingMode = z.infer<typeof workingModeSchema>;
export type StoppedCard = z.infer<typeof stoppedCardSchema>;

export type UndoCommand = {
  name: 'page.undo_revision';
  input: { page: string; revision: number; block_id: 'page' };
};

export type ThreadEvent = {
  event_id: string;
  chat_id: string;
  turn_id: string | null;
  kind: 'message' | 'step' | 'card';
  text: string | null;
  card_kind: string | null;
  card: unknown;
  state?: string | null;
  updated_at?: string | null;
  created_at: string | null;
  seq?: number | null;
};

export type QueuedMessageView = {
  queued_id: string;
  chat_id: string;
  text: string;
  page_ref: string | null;
  request_key: string | null;
  created_at: string;
};

export type AnswerMarkView = {
  turn_id: string;
  mark: 'up' | 'down';
};

export type ChatSummary = {
  chat_id: string;
  title: string;
  state: Chat['state'];
  last_activity_at: string;
  hidden: boolean;
};

export type UndoRevisionView = {
  page: string;
  revision: number;
  description: string;
  turn_id: string;
  created_at: string;
  command: UndoCommand;
};

export type ThreadView = {
  chat: Chat | null;
  turns: Turn[];
  queued: QueuedMessageView[];
  jobs: JobState[];
  active_job: JobState | null;
  active_job_stop_requested: boolean;
  build: 'working' | 'stopping' | null; // the chat's page build or other long job; it goes on after its turn is over
  marks: AnswerMarkView[];
  events: ThreadEvent[];
  chats: ChatSummary[];
  working_mode: WorkingMode;
  working: boolean;
  notice: string | null;
  // Why this chat's newest long job stands still or ended; apart from `notice`, which speaks of the turn.
  build_notice: string | null;
  question_id: string | null;
  now_ms?: number;
};

export type ComposerSlotProps = {
  chat_id: string | null;
  page_ref: string | null;
  working_mode: WorkingMode;
  on_sent?: (chat_id: string) => void;
  campaign_run_id: string | null;
};
// newest_event_id: the last event the open chat has; a new one means the steps are asked for again.
export type StepsSlotProps = { chat_id: string; origin_tag: string; turn_id: string; newest_event_id: string | null };
export type CardsSlotProps = {
  chat_id: string;
  turn_id: string;
  open_page_ref: string | null;
  events: StoredCardEvent[];
  viewer: ApprovalViewer | null;
  on_decide: ApprovalDecider;
  on_send_message: MessageSender;
  confirmed_audience_event_ids: string[];
};
export type QuestionCardSlotProps = { chat_id: string; question_id: string };
// refresh_key changes when a turn starts or ends, so the bar reads its list again.
export type ChangesBarSlotProps = { chat_id: string; page_ref: string | null; refresh_key: string };
export type PageChipSlotProps = { page_ref: string };

export type SlotRender<T> = ReactNode | ((props: T) => ReactNode);

export type ThreadSlots = {
  composer?: SlotRender<ComposerSlotProps>;
  steps?: SlotRender<StepsSlotProps>;
  cards?: SlotRender<CardsSlotProps>;
  questionCard?: SlotRender<QuestionCardSlotProps>;
  changesBar?: SlotRender<ChangesBarSlotProps>;
  pageChip?: SlotRender<PageChipSlotProps>;
};

export type SendInput = {
  chat_id: string | null;
  text: string;
  request_key: string;
  page_ref?: string | null;
  edited_from_id?: string | null;
};

export type SendResult = {
  kind: 'turn' | 'queued';
  chat: Chat;
  turn: Turn | null;
  queued: QueuedMessageView | null;
  job: JobState | null;
  created: boolean;
};

export type StopResult = {
  stopped: boolean;
  already: boolean;
  job: (JobState & { stop_requested?: boolean }) | null;
};

export type UndoPreviewResult = { revisions: UndoRevisionView[] };

export type UndoConfirmResult = {
  revisions: UndoRevisionView[];
  queued: Array<{
    job_id: string;
    request_key: string;
    created: boolean;
    command: UndoCommand;
    job: JobState;
  }>;
};

export type NewChatResult = {
  chat: Chat;
  copied_turns: number;
  created: boolean;
};

export type MarkResult = { turn_id: string; mark: 'up' | 'down' };

export type ThreadTransport = {
  load(chatId: string | null, afterEventId?: string | null): Promise<ThreadView>;
  send(input: SendInput): Promise<SendResult>;
  stop(chatId: string): Promise<StopResult>;
  tryAgain(chatId: string): Promise<{ queued: boolean }>;
  previewUndo(chatId: string, turnId: string): Promise<UndoPreviewResult>;
  confirmUndo(chatId: string, turnId: string): Promise<UndoConfirmResult>;
  newChatFromHere(chatId: string, turnId: string): Promise<NewChatResult>;
  mark(chatId: string, turnId: string, mark: 'up' | 'down'): Promise<MarkResult>;
};

export class ThreadTransportError extends Error {
  readonly refusal: string;
  readonly status: number;

  constructor(message: string, refusal: string, status: number) {
    super(message);
    this.name = 'ThreadTransportError';
    this.refusal = refusal;
    this.status = status;
  }
}

export function emptyThreadView(chats: ChatSummary[] = []): ThreadView {
  return {
    chat: null,
    turns: [],
    queued: [],
    jobs: [],
    active_job: null,
    active_job_stop_requested: false,
    build: null,
    marks: [],
    events: [],
    chats,
    working_mode: 'do_it_for_me',
    working: false,
    notice: null,
    build_notice: null,
    question_id: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalText(value: unknown, max = 128): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

// Accepts the stored event shape from F105/F76 (and the common aliases the
// engine's own event records use) and returns the one shape this screen reads.
export function normalizeThreadEvent(raw: unknown, expectedChatId?: string): ThreadEvent | null {
  if (!isRecord(raw)) return null;
  const eventId = optionalText(raw.event_id ?? raw.id, 128);
  if (!eventId) return null;
  const rawChat = optionalText(raw.chat_id, 128);
  if (expectedChatId && rawChat && rawChat !== expectedChatId) return null;
  const chatId = rawChat ?? expectedChatId ?? null;
  if (!chatId) return null;
  const turnId = optionalText(raw.turn_id, 128);

  let cardKind = optionalText(raw.card_kind, 64);
  let card: unknown = raw.card ?? raw.payload ?? null;
  let text = typeof raw.text === 'string' ? raw.text : null;
  const rawKind =
    typeof raw.kind === 'string'
      ? raw.kind
      : typeof raw.event_type === 'string'
        ? raw.event_type
        : '';
  let kind: ThreadEvent['kind'];

  if (rawKind === 'message') {
    if (text === null && typeof raw.content === 'string') text = raw.content;
    kind = 'message';
  } else if (rawKind === 'step') {
    kind = 'step';
    if (text === null && typeof raw.words === 'string') text = raw.words;
  } else if (rawKind === 'card' || rawKind === 'question' || rawKind === 'approval') {
    kind = 'card';
    if (text === null && typeof raw.content === 'string') text = raw.content;
    if (card === null && isRecord(raw.content)) card = raw.content;
    if (card === null && isRecord(raw.record)) card = raw.record;
    if (card === null && isRecord(raw.body) && isRecord(raw.body.approval)) card = raw.body.approval;
    if (rawKind === 'question' && !cardKind) cardKind = cardKind ?? 'question';
    if (rawKind === 'approval' && !cardKind) cardKind = cardKind ?? 'approval';
  } else if (cardKind || card !== null) {
    kind = 'card';
  } else if (text !== null || typeof raw.content === 'string') {
    kind = 'message';
    if (text === null) text = raw.content as string;
  } else {
    return null;
  }

  if (kind === 'card') {
    if (card === null && isRecord(raw.content)) card = raw.content;
    // The engine keeps a report card's title on the event, beside its content.
    if (cardKind === 'report' && isRecord(card) && card.title === undefined) card = { title: raw.title, ...card };
    if (isRecord(card) && typeof card.card_kind === 'string') {
      cardKind = cardKind ?? card.card_kind;
      if (card.payload !== undefined) card = card.payload;
      else if (card.content !== undefined) card = card.content;
      else {
        const rest: Record<string, unknown> = { ...card };
        delete rest.card_kind;
        card = rest;
      }
    }
    if (text === null && typeof raw.words === 'string') text = raw.words;
    if (text === null && typeof card === 'string') text = card;
    if (text === null && isRecord(raw.content) && typeof raw.content.text === 'string') text = raw.content.text;
  }

  return {
    event_id: eventId,
    chat_id: chatId,
    turn_id: turnId,
    kind,
    text,
    card_kind: cardKind,
    card,
    state: optionalText(raw.state, 64),
    updated_at: optionalText(raw.updated_at, 64),
    created_at:
      typeof raw.created_at === 'string'
        ? raw.created_at
        : typeof raw.occurred_at === 'string'
          ? raw.occurred_at
          : null,
    seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : null,
  };
}

// The cards slot draws only the stored card events of the turn, in the shape
// the cards piece reads; messages and steps stay with the thread.
export function toStoredCardEvents(events: readonly ThreadEvent[]): StoredCardEvent[] {
  const out: StoredCardEvent[] = [];
  for (const event of events) {
    if (event.kind !== 'card') continue;
    out.push({
      event_id: event.event_id,
      card_kind: event.card_kind ?? '',
      state: event.state ? (event.state as StoredCardEvent['state']) : undefined,
      payload: event.card,
      updated_at: event.updated_at || undefined,
      ...(event.text ? { text: event.text } : {}),
    });
  }
  return out;
}

// A reload and a live line may both deliver the same event. Keep each event id
// once, in the order first seen, so the whole answer is shown exactly once.
export function mergeThreadEvents(existing: readonly ThreadEvent[], incoming: readonly ThreadEvent[]): ThreadEvent[] {
  const seen = new Set<string>();
  const out: ThreadEvent[] = [];
  for (const event of [...existing, ...incoming]) {
    if (!event || seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    out.push({ ...event });
  }
  return out;
}

export function lastEventId(events: readonly ThreadEvent[]): string | null {
  return events.length > 0 ? events[events.length - 1].event_id : null;
}

function sortTurns(turns: readonly Turn[]): Turn[] {
  return [...turns].sort((a, b) => a.seq - b.seq);
}

export function mergeThreadViews(previous: ThreadView, next: ThreadView): ThreadView {
  return {
    ...next,
    turns: sortTurns(next.turns),
    events: mergeThreadEvents(previous.events, next.events),
    chats: next.chats.length > 0 ? next.chats : previous.chats,
    marks: next.marks,
    queued: next.queued,
  };
}

export function eventsForTurns(events: readonly ThreadEvent[], turnIds: readonly string[]): ThreadEvent[] {
  const ids = new Set(turnIds);
  return events.filter((event) => event.turn_id !== null && ids.has(event.turn_id));
}

export function agentParagraphsForTurn(events: readonly ThreadEvent[], turnIds: readonly string[]): string[] {
  return eventsForTurns(events, turnIds)
    .filter((event) => event.kind === 'message')
    .map((event) => (typeof event.text === 'string' ? event.text : ''))
    .filter((paragraph) => paragraph.length > 0);
}

// All the agent said in one turn: its paragraphs in stored order, then what it asked.
export function agentWordsForTurn(events: readonly ThreadEvent[], turnId: string): string {
  const prompts = eventsForTurns(events, [turnId]).flatMap((event) => {
    if (event.kind !== 'card' || event.card_kind !== 'question' || !isRecord(event.card)) return [];
    const questions = Array.isArray(event.card.questions) ? event.card.questions : [];
    return questions.flatMap((question) =>
      isRecord(question) && typeof question.prompt === 'string' && question.prompt.trim() ? [question.prompt] : [],
    );
  });
  return [...agentParagraphsForTurn(events, [turnId]), ...prompts].join('\n\n');
}

export function stoppedCardsForEvents(
  events: readonly ThreadEvent[],
  turnIds?: readonly string[],
): Array<{ event_id: string; turn_id: string | null; card: StoppedCard }> {
  const scoped = turnIds ? eventsForTurns(events, turnIds) : [...events];
  const out: Array<{ event_id: string; turn_id: string | null; card: StoppedCard }> = [];
  for (const event of scoped) {
    if (event.kind !== 'card' || event.card_kind !== 'stopped') continue;
    const parsed = stoppedCardSchema.safeParse(event.card);
    if (parsed.success) out.push({ event_id: event.event_id, turn_id: event.turn_id, card: parsed.data });
  }
  return out;
}

export function formatAge(createdAt: string | null | undefined, nowMs: number): string {
  if (!createdAt) return '';
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return '';
  const seconds = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export type TextSegment = { kind: 'text' | 'link'; value: string };

export function splitUrls(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const pattern = /https?:\/\/[^\s<>"']+/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) segments.push({ kind: 'text', value: text.slice(last, start) });
    segments.push({ kind: 'link', value: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) segments.push({ kind: 'text', value: text.slice(last) });
  if (segments.length === 0 && text.length > 0) segments.push({ kind: 'text', value: text });
  return segments;
}

export function newRequestKey(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  const id = typeof c?.randomUUID === 'function' ? c.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `msg_${id.replace(/-/g, '')}`;
}

export function buildFetchTransport(options: {
  headers?: Record<string, string>;
  frame?: boolean;
  basePath?: string;
  fetchImpl?: typeof fetch;
} = {}): ThreadTransport {
  const base = options.basePath ?? '/api/message';
  const fetchImpl = options.fetchImpl ?? apiFetch;

  async function call(path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetchImpl(`${base}${path}`, {
      method: body ? 'POST' : 'GET',
      credentials: options.frame ? 'omit' : 'same-origin',
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(options.frame ? { 'x-fs-frame': '1' } : {}),
        ...(options.headers ?? {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !isRecord(data) || data.ok !== true) {
      const message = isRecord(data) && typeof data.message === 'string' ? data.message : 'Chat is not available right now.';
      const refusal = isRecord(data) && typeof data.refusal === 'string' ? data.refusal : 'message_failed';
      throw new ThreadTransportError(message, refusal, response.status);
    }
    return data;
  }

  return {
    async load(chatId, afterEventId) {
      const params = new URLSearchParams();
      if (chatId) params.set('chat_id', chatId);
      if (afterEventId) params.set('after', afterEventId);
      const query = params.toString();
      const data = await call(query ? `?${query}` : '');
      return data.view as ThreadView;
    },
    async send(input) {
      const data = await call('', {
        action: 'send',
        chat_id: input.chat_id,
        text: input.text,
        request_key: input.request_key,
        page_ref: input.page_ref ?? null,
        edited_from_id: input.edited_from_id ?? null,
      });
      return {
        kind: data.kind as SendResult['kind'],
        chat: data.chat as Chat,
        turn: (data.turn as Turn | null) ?? null,
        queued: (data.queued as QueuedMessageView | null) ?? null,
        job: (data.job as JobState | null) ?? null,
        created: Boolean(data.created),
      };
    },
    async stop(chatId) {
      const data = await call('', { action: 'stop', chat_id: chatId });
      return {
        stopped: Boolean(data.stopped),
        already: Boolean(data.already),
        job: (data.job as StopResult['job']) ?? null,
      };
    },
    async tryAgain(chatId) {
      const data = await call('', { action: 'try_again', chat_id: chatId });
      return { queued: Boolean(data.queued) };
    },
    async previewUndo(chatId, turnId) {
      const data = await call('', { action: 'undo_after_preview', chat_id: chatId, turn_id: turnId });
      return { revisions: (data.revisions as UndoRevisionView[]) ?? [] };
    },
    async confirmUndo(chatId, turnId) {
      const data = await call('', { action: 'undo_after_confirm', chat_id: chatId, turn_id: turnId, confirmed: true });
      return {
        revisions: (data.revisions as UndoRevisionView[]) ?? [],
        queued: (data.queued as UndoConfirmResult['queued']) ?? [],
      };
    },
    async newChatFromHere(chatId, turnId) {
      const data = await call('', { action: 'new_chat_from_here', chat_id: chatId, turn_id: turnId });
      return {
        chat: data.chat as Chat,
        copied_turns: Number(data.copied_turns ?? 0),
        created: Boolean(data.created),
      };
    },
    async mark(chatId, turnId, mark) {
      const data = await call('', { action: 'mark', chat_id: chatId, turn_id: turnId, mark });
      return { turn_id: data.turn_id as string, mark: data.mark as 'up' | 'down' };
    },
  };
}
