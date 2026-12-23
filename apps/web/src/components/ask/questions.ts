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
  const prompt = asLine(record.prompt ?? record.question ?? record.title ?? record.text);
  if (!prompt) return null;
  const why = asLine(record.why ?? record.reason ?? record.why_asked ?? record.description);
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

// Reads a question card event (phase one F09) or a stand-in payload. A card
// carries one question or several; an unknown shape is refused, not guessed.
export function parseQuestionCard(raw: unknown): QuestionCardData | null {
  const top = asRecord(raw);
  if (!top) return null;
  const kind = top.card_kind ?? top.kind ?? top.type ?? top.event_type;
  if (typeof kind === 'string' && kind !== 'question' && kind !== 'question_card') return null;

  const inner = asRecord(top.payload) ?? asRecord(top.content) ?? asRecord(top.card);
  const source =
    inner && (Array.isArray(inner.questions) || inner.question !== undefined || inner.choices !== undefined)
      ? inner
      : top;

  const cardId = asId(source.question_id ?? source.id ?? top.question_id ?? top.id);
  if (!cardId) return null;

  let rawQuestions: unknown[];
  if (Array.isArray(source.questions)) rawQuestions = source.questions;
  else if (source.question !== undefined || Array.isArray(source.choices)) rawQuestions = [source];
  else return null;

  const questions: QuestionItem[] = [];
  for (const rawItem of rawQuestions) {
    const item = parseItem(rawItem, cardId);
    if (!item) return null;
    questions.push(item);
  }
  if (questions.length === 0) return null;

  const chatId = asId(source.chat_id ?? top.chat_id);
  return { question_id: cardId, chat_id: chatId, questions };
}

// Looks through an events answer (array or { events }) for the waiting card.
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
    if (parsed && parsed.question_id === questionId) return parsed;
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

export type QuestionLoader = (input: { chat_id: string; question_id: string }) => Promise<QuestionCardData | null>;
export type QuestionSender = (input: {
  chat_id: string;
  question_id: string;
  answer: QuestionAnswer;
}) => Promise<void>;

// One stable request key per question of a card: a retry after a lost answer
// cannot store the same answer twice (F75-A1 keeps one turn per request key).
export function answerRequestKey(input: {
  chat_id: string;
  question_id: string;
  question_index: number;
}): string {
  const raw = `${input.chat_id}\u0000${input.question_id}\u0000${input.question_index}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < raw.length; index += 1) {
    hash ^= raw.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `ans_${hash.toString(16).padStart(8, '0')}_${input.question_index}`;
}

// F75's GET /api/message returns the stored view, including the stored events.
export const defaultLoadQuestion: QuestionLoader = async ({ chat_id, question_id }) => {
  const response = await fetch(`/api/message?chat_id=${encodeURIComponent(chat_id)}`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) return null;
  return findQuestionCardInEvents(await response.json(), question_id);
};

// The answer is the owner's message, stored as one turn by F75's message path.
export const defaultSendAnswer: QuestionSender = async ({ chat_id, answer }) => {
  const response = await fetch('/api/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify({
      action: 'send',
      chat_id,
      text: answer.text,
      request_key: answerRequestKey({
        chat_id,
        question_id: answer.question_id,
        question_index: answer.question_index,
      }),
      page_ref: null,
    }),
  });
  if (!response.ok) {
    let message = 'The answer could not be sent.';
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body?.message === 'string' && body.message.trim()) message = body.message;
    } catch {
      // keep the plain line
    }
    throw new Error(message);
  }
};
