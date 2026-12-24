import { apiFetch } from '../../lib/auth/client';
import { idSchema, lineSchema } from '../../lib/contract/common';

// F78 — the question card's shape and state. The card asks one or several
// questions in turn; an answer (a choice, the suggested one, or the owner's own
// words) is one owner message. Closing sends nothing and leaves it open.

export type QuestionChoice = { label: string; suggested: boolean };

export type QuestionItem = {
  question_id: string;
  prompt: string;
  why: string | null;
  choices: QuestionChoice[];
  suggested_index: number | null;
  allow_custom: boolean;
  custom_label: string | null;
};

export type QuestionCardData = {
  question_id: string;
  chat_id: string | null;
  questions: QuestionItem[];
  // The stored event id, when the card came from an events answer.
  event_id?: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return idSchema.safeParse(value).success ? value : null;
}

function asLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return lineSchema.safeParse(trimmed).success ? trimmed : null;
}

// A question's own words are a plain string in phase one's card event, with
// no 300-character line limit. Keep a sane ceiling only.
function asPrompt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  return trimmed;
}

function parseChoice(raw: unknown): QuestionChoice | null {
  if (typeof raw === 'string') {
    const label = asLine(raw);
    return label ? { label, suggested: false } : null;
  }
  const record = asRecord(raw);
  if (!record) return null;
  const label = asLine(record.label ?? record.text ?? record.title ?? record.value);
  if (!label) return null;
  return { label, suggested: record.suggested === true };
}

function parseItem(raw: unknown, fallbackId: string): QuestionItem | null {
  const record = asRecord(raw);
  if (!record) return null;
  const rawLines: unknown[] = Array.isArray(record.lines) ? record.lines : [];
  let prompt = asPrompt(record.prompt ?? record.question ?? record.title ?? record.text);
  let why = asLine(record.why ?? record.reason ?? record.why_asked ?? record.description);
  if (!prompt) {
    // Phase one's card content may carry the question and its reason in lines.
    const first = asPrompt(rawLines[0]);
    if (!first) return null;
    prompt = first;
    if (!why) why = asLine(rawLines[1]);
  } else if (!why) {
    why = asLine(rawLines[0]);
  }
  const rawChoices = Array.isArray(record.choices) ? record.choices : [];
  const parsedChoices = rawChoices.map(parseChoice);
  if (parsedChoices.some((choice) => choice === null)) return null;
  const choices = parsedChoices as QuestionChoice[];

  let suggestedIndex: number | null = null;
  const rawSuggestedIndex = record.suggested_index;
  if (
    typeof rawSuggestedIndex === 'number' &&
    Number.isInteger(rawSuggestedIndex) &&
    rawSuggestedIndex >= 0 &&
    rawSuggestedIndex < choices.length
  ) {
    suggestedIndex = rawSuggestedIndex;
  } else {
    const marker = choices.findIndex((choice) => choice.suggested);
    if (marker >= 0) suggestedIndex = marker;
    else if (typeof record.suggested === 'number' && Number.isInteger(record.suggested) && record.suggested >= 0 && record.suggested < choices.length) {
      suggestedIndex = record.suggested;
    } else if (record.suggested === true && choices.length > 0) {
      suggestedIndex = 0;
    }
  }
  if (suggestedIndex !== null) {
    choices[suggestedIndex] = { ...choices[suggestedIndex], suggested: true };
  }

  const allowCustom =
    typeof record.allow_custom === 'boolean'
      ? record.allow_custom
      : typeof record.allowCustom === 'boolean'
        ? record.allowCustom
        : true;
  const customLabel = asLine(record.custom_label ?? record.custom_placeholder ?? record.custom_hint);
  if (choices.length === 0 && !allowCustom) return null;

  return {
    question_id: asId(record.question_id ?? record.id) ?? fallbackId,
    prompt,
    why,
    choices,
    suggested_index: suggestedIndex,
    allow_custom: allowCustom,
    custom_label: customLabel,
  };
}

const QUESTION_KINDS = new Set(['question', 'question_card', 'ask', 'card']);

function hasValue(record: Record<string, unknown>, key: string): boolean {
  return record[key] !== undefined && record[key] !== null;
}

function looksLikeQuestionPayload(record: Record<string, unknown>): boolean {
  return (
    Array.isArray(record.questions) ||
    hasValue(record, 'question') ||
    hasValue(record, 'prompt') ||
    hasValue(record, 'choices') ||
    hasValue(record, 'text') ||
    hasValue(record, 'lines')
  );
}

function isCardEnvelope(record: Record<string, unknown>): boolean {
  return ['card_kind', 'event_type', 'payload', 'content', 'card', 'card_event', 'record'].some((key) =>
    hasValue(record, key),
  );
}

// Phase one's card event names the question in record { kind: "question", id }
// (or an app payload names question_id); accept either.
function recordQuestionId(record: unknown): string | null {
  const ref = asRecord(record);
  if (!ref) return null;
  const kind = ref.kind ?? ref.type;
  if (typeof kind === 'string' && kind !== 'question' && kind !== 'question_card') return null;
  return asId(ref.id ?? ref.question_id);
}

// Reads phase one's question card event (F09: card_kind, record, content with
// text, lines and choices), F76/F75's event views (card payload plus event_id)
// and app payloads that carry question_id with one or several questions. An
// unknown shape is refused, not guessed.
export function parseQuestionCard(raw: unknown): QuestionCardData | null {
  const top = asRecord(raw);
  if (!top) return null;
  const kind = top.card_kind ?? top.kind ?? top.type ?? top.event_type;
  if (typeof kind === 'string' && !QUESTION_KINDS.has(kind)) return null;

  const layers: Record<string, unknown>[] = [top];
  const seen = new Set<object>([top]);
  for (let depth = 0; depth < 4; depth += 1) {
    const current = layers[layers.length - 1];
    const inner =
      asRecord(current.payload) ??
      asRecord(current.content) ??
      asRecord(current.card) ??
      asRecord(current.card_event);
    if (!inner || seen.has(inner)) break;
    const innerKind = inner.card_kind ?? inner.kind ?? inner.type ?? inner.event_type;
    if (typeof innerKind === 'string' && !QUESTION_KINDS.has(innerKind)) return null;
    if (!looksLikeQuestionPayload(inner) && !isCardEnvelope(inner)) break;
    seen.add(inner);
    layers.push(inner);
  }

  const source = [...layers].reverse().find((layer) => looksLikeQuestionPayload(layer)) ?? top;
  const layerId = (keys: readonly string[]): string | null => {
    for (const layer of layers) {
      for (const key of keys) {
        const id = asId(layer[key]);
        if (id) return id;
      }
    }
    return null;
  };
  let recordId: string | null = null;
  for (const layer of layers) {
    recordId = recordQuestionId(layer.record ?? layer.ref);
    if (recordId) break;
  }
  const eventId = layerId(['event_id']);
  const cardId = layerId(['question_id']) ?? recordId ?? layerId(['id']) ?? eventId;
  if (!cardId) return null;

  let rawQuestions: unknown[];
  if (Array.isArray(source.questions)) rawQuestions = source.questions;
  else if (looksLikeQuestionPayload(source)) rawQuestions = [source];
  else return null;

  const questions: QuestionItem[] = [];
  for (const rawItem of rawQuestions) {
    const item = parseItem(rawItem, cardId);
    if (!item) return null;
    questions.push(item);
  }
  if (questions.length === 0) return null;

  const chatId = asId(source.chat_id) ?? asId(top.chat_id) ?? layerId(['chat_id']);
  return { question_id: cardId, chat_id: chatId, questions, event_id: eventId };
}

// Looks through an events answer (array or { events }) for the waiting card by
// its question id or its stored event id (F76's event view keeps the latter).
export function findQuestionCardInEvents(raw: unknown, questionId: string): QuestionCardData | null {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): QuestionCardData | null => {
    if (depth > 12 || value === null || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = visit(child, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const parsed = parseQuestionCard(value);
    if (parsed && (parsed.question_id === questionId || (parsed.event_id ?? null) === questionId)) return parsed;
    for (const child of Object.values(value as Record<string, unknown>)) {
      const found = visit(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(raw, 0);
}

export type QuestionDraft = { choice_index: number | null; custom: string };

export type QuestionAnswer = {
  question_id: string;
  question_index: number;
  text: string;
  choice_index: number | null;
};

export type QuestionStatus = 'open' | 'answered';

export type QuestionSession = {
  card: QuestionCardData;
  index: number;
  drafts: QuestionDraft[];
  sent: QuestionAnswer[];
  status: QuestionStatus;
  closed: boolean;
};

export function startQuestionSession(card: QuestionCardData): QuestionSession {
  return {
    card,
    index: 0,
    drafts: card.questions.map((question) => ({
      choice_index: question.suggested_index,
      custom: '',
    })),
    sent: [],
    status: 'open',
    closed: false,
  };
}

export function questionAt(session: QuestionSession, index = session.index): QuestionItem | null {
  return session.card.questions[index] ?? null;
}

export function selectChoice(session: QuestionSession, choiceIndex: number, index = session.index): QuestionSession {
  const question = questionAt(session, index);
  if (!question || !Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= question.choices.length) {
    return session;
  }
  return {
    ...session,
    drafts: session.drafts.map((draft, i) => (i === index ? { choice_index: choiceIndex, custom: '' } : draft)),
  };
}

export function setCustomAnswer(session: QuestionSession, text: string, index = session.index): QuestionSession {
  const question = questionAt(session, index);
  if (!question || !question.allow_custom) return session;
  const custom = text.slice(0, 2000);
  const blank = custom.trim().length === 0;
  return {
    ...session,
    drafts: session.drafts.map((draft, i) =>
      i === index ? { choice_index: blank ? draft.choice_index : null, custom } : draft,
    ),
  };
}

export function moveQuestion(session: QuestionSession, delta: number): QuestionSession {
  const last = session.card.questions.length - 1;
  const next = Math.max(0, Math.min(last, session.index + delta));
  return next === session.index ? session : { ...session, index: next };
}

export function answerDraft(session: QuestionSession, index = session.index): QuestionAnswer | null {
  const question = questionAt(session, index);
  const draft = session.drafts[index];
  if (!question || !draft) return null;
  const custom = draft.custom.trim();
  if (custom.length > 0 && question.allow_custom) {
    return { question_id: question.question_id, question_index: index, text: custom, choice_index: null };
  }
  if (draft.choice_index !== null && question.choices[draft.choice_index]) {
    return {
      question_id: question.question_id,
      question_index: index,
      text: question.choices[draft.choice_index].label,
      choice_index: draft.choice_index,
    };
  }
  return null;
}

export function findSentAnswer(session: QuestionSession, index = session.index): QuestionAnswer | null {
  return session.sent.find((answer) => answer.question_index === index) ?? null;
}

export function canSendCurrent(session: QuestionSession): boolean {
  if (session.closed || session.status !== 'open') return false;
  return findSentAnswer(session) !== null || answerDraft(session) !== null;
}

export function primaryButtonLabel(session: QuestionSession): 'Next' | 'Submit' {
  return session.index >= session.card.questions.length - 1 ? 'Submit' : 'Next';
}

export function progressLabel(session: QuestionSession): string | null {
  if (session.card.questions.length <= 1) return null;
  return `${session.index + 1} of ${session.card.questions.length}`;
}

// One press of Next or Submit. On a question not yet sent it returns exactly
// one owner message and the session after that send; on an already-sent
// question it moves on without sending a second message. The caller commits
// the returned session only once the message is stored.
export function sendCurrentAnswer(session: QuestionSession): {
  session: QuestionSession;
  message: QuestionAnswer | null;
  alreadySent: boolean;
} {
  if (session.closed || session.status !== 'open') {
    return { session, message: null, alreadySent: false };
  }
  const last = session.index >= session.card.questions.length - 1;
  const existing = findSentAnswer(session);
  if (existing) {
    return {
      session: last
        ? { ...session, status: 'answered' }
        : { ...session, index: session.index + 1 },
      message: null,
      alreadySent: true,
    };
  }
  const answer = answerDraft(session);
  if (!answer) return { session, message: null, alreadySent: false };
  return {
    session: {
      ...session,
      sent: [...session.sent, answer],
      status: last ? 'answered' : 'open',
      index: last ? session.index : session.index + 1,
    },
    message: answer,
    alreadySent: false,
  };
}

// Closing answers nothing: an unanswered card stays open, so the agent still
// knows the question waits for the owner.
export function closeQuestion(session: QuestionSession): QuestionSession {
  if (session.closed) return session;
  return { ...session, closed: true };
}

export function questionIsOpen(session: QuestionSession): boolean {
  return session.status === 'open';
}

export function newAnswerRequestKey(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const id =
    cryptoLike && typeof cryptoLike.randomUUID === 'function'
      ? cryptoLike.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `answer_${id.replace(/-/g, '')}`.slice(0, 128);
}

export type AnswerKeyState = { question_index: number; text: string; request_key: string };

// One request key per answer, kept across a retry of the same answer so F75's
// message path stores one owner message and not two.
export function answerRequestKey(
  previous: AnswerKeyState | null,
  answer: QuestionAnswer,
  makeKey: () => string = newAnswerRequestKey,
): { request_key: string; state: AnswerKeyState } {
  if (previous && previous.question_index === answer.question_index && previous.text === answer.text) {
    return { request_key: previous.request_key, state: previous };
  }
  const state: AnswerKeyState = {
    question_index: answer.question_index,
    text: answer.text,
    request_key: makeKey(),
  };
  return { request_key: state.request_key, state };
}

export type QuestionLoader = (input: { chat_id: string; question_id: string }) => Promise<QuestionCardData | null>;
export type QuestionSender = (input: {
  chat_id: string;
  question_id: string;
  answer: QuestionAnswer;
  request_key?: string;
}) => Promise<void>;

export const defaultLoadQuestion: QuestionLoader = async ({ chat_id, question_id }) => {
  const response = await apiFetch(`/api/events?chat_id=${encodeURIComponent(chat_id)}`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) return null;
  return findQuestionCardInEvents(await response.json(), question_id);
};

// The answer is the owner's message, stored as one turn by F75's message path
// (POST /api/message, action "send"; its send shape needs a request_key).
export const defaultSendAnswer: QuestionSender = async ({ chat_id, answer, request_key }) => {
  const requestKey = request_key ?? newAnswerRequestKey();
  const response = await apiFetch('/api/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify({ action: 'send', chat_id, text: answer.text, request_key: requestKey }),
  });
  let body: { ok?: unknown; message?: unknown } | null = null;
  try {
    body = (await response.json()) as { ok?: unknown; message?: unknown };
  } catch {
    body = null;
  }
  if (!response.ok || !body || body.ok !== true) {
    const message =
      body && typeof body.message === 'string' && body.message.trim()
        ? body.message
        : 'The answer could not be sent.';
    throw new Error(message);
  }
};
