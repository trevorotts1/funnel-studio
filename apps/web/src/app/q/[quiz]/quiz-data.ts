// ICC-4 — the stored data behind /q/:quiz.
//
// The quiz draft record (F63/F72) and the engine's stored events (F72's
// quiz_steps card and F70's map card) are read for the signed-in company and
// turned into F84's initial props. When an event is not stored yet, the steps
// and map are built from the draft record itself so the screen never stays on
// the loading card while a stored quiz exists. Nothing here writes a record or
// invents words: only stored fields are read.

import { mapSchema, quizStepsSchema } from '../../../lib/contract/cards';
import { ID_PATTERN, TIME_PATTERN, mediaRefSchema } from '../../../lib/contract/common';
import { answerKey, placeholderLines } from '../../../lib/quiz';
import type { QuizAnswers, QuizDraftInfo, QuizHistoryEntry, QuizMap, QuizSteps } from '../../../lib/quiz';
import { ENGINE_SCHEMA } from '../../../lib/engine-store';
import { pageBuilderUrl } from '../../../lib/stored-page';

export type StoredQuizData = {
  quiz_id: string;
  initial_steps: QuizSteps | null;
  initial_map: QuizMap | null;
  initial_answers: QuizAnswers | null;
  previews: Record<string, string> | null;
  initial_draft: QuizDraftInfo;
  initial_history: QuizHistoryEntry[];
  campaign_run_id: string | null;
  campaign_href: string | null;
  convert_and_flow_url: string | null;
  quiz_installed: boolean;
};

// The small slice of the Supabase client this reader uses, so tests can pass a
// stand-in without importing the client library into this module.
export type QuizDbClient = {
  schema(name: string): { from(table: string): QuizDbQuery };
};

export type QuizDbQuery = PromiseLike<{ data?: unknown; error?: unknown }> & {
  select(columns?: string): QuizDbQuery;
  eq(column: string, value: unknown): QuizDbQuery;
  order(column: string, options?: { ascending?: boolean }): QuizDbQuery;
  limit(count: number): QuizDbQuery;
};

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function oneLine(value: unknown, limit = 300): string {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat ? flat.slice(0, limit) : '';
}

function idField(value: unknown): string | null {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : null;
}

function pictureField(value: unknown): string | null {
  return typeof value === 'string' && mediaRefSchema.safeParse(value).success ? value : null;
}

function parseText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

type ParsedRecord = {
  body: Row;
  runId: string | null;
  revision: number;
  recordId: string | null;
};

export function parseStoredRecordRow(row: unknown, expectedCompanyId?: string): ParsedRecord | null {
  if (!isRecord(row)) return null;
  const rowCompany = typeof row.client_id === 'string' ? row.client_id : null;
  if (expectedCompanyId && rowCompany && rowCompany !== expectedCompanyId) return null;
  let payload = parseText(row.text);
  if (!isRecord(payload)) payload = isRecord(row.body) ? row.body : row;
  if (!isRecord(payload)) return null;
  const payloadCompany = typeof payload.client_id === 'string' ? payload.client_id : null;
  if (expectedCompanyId && payloadCompany && payloadCompany !== expectedCompanyId) return null;
  const body = isRecord(payload.body) ? payload.body : isRecord(row.body) ? row.body : payload;
  const runId = typeof payload.run_id === 'string' ? payload.run_id : typeof row.run_id === 'string' ? row.run_id : null;
  const rawRevision = typeof payload.revision === 'number' ? payload.revision : row.revision;
  const revision = typeof rawRevision === 'number' && Number.isInteger(rawRevision) && rawRevision >= 1 ? rawRevision : 1;
  const recordId =
    typeof payload.record_id === 'string'
      ? payload.record_id
      : typeof row.record_id === 'string'
        ? row.record_id
        : null;
  return { body, runId, revision, recordId };
}

type ParsedEvent = {
  eventType: string | null;
  kind: string | null;
  content: unknown;
};

export function parseStoredEventRow(row: unknown, expectedCompanyId?: string): ParsedEvent | null {
  if (!isRecord(row)) return null;
  const rowCompany =
    typeof row.client_id === 'string' ? row.client_id : typeof row.company_id === 'string' ? row.company_id : null;
  if (expectedCompanyId && rowCompany && rowCompany !== expectedCompanyId) return null;
  let payload = parseText(row.text);
  if (!isRecord(payload)) payload = isRecord(row.event) ? row.event : row;
  const event = isRecord(payload) ? payload : row;
  const eventCompany =
    typeof event.client_id === 'string'
      ? event.client_id
      : typeof event.company_id === 'string'
        ? event.company_id
        : null;
  if (expectedCompanyId && eventCompany && eventCompany !== expectedCompanyId) return null;
  const kind = typeof event.kind === 'string' ? event.kind : typeof row.kind === 'string' ? row.kind : null;
  const eventType =
    typeof event.event_type === 'string'
      ? event.event_type
      : typeof row.event_type === 'string'
        ? row.event_type
        : kind === 'card_event'
          ? 'card'
          : kind === 'step_event'
            ? 'step'
            : null;
  const card = isRecord(event.card) ? event.card : isRecord(row.card) ? row.card : null;
  let content: unknown = event.content;
  if (content === undefined && card) content = card.content;
  if (content === undefined && isRecord(event.body)) content = event.body.content ?? event.body;
  if (content === undefined) content = event.payload ?? row.payload;
  return { eventType, kind, content };
}

function seqOf(row: unknown): number {
  if (!isRecord(row)) return 0;
  const raw = row.seq;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(value) ? value : 0;
}

function eventContents(content: unknown): unknown[] {
  if (!isRecord(content)) return [];
  const candidates: unknown[] = [content];
  if ('content' in content) candidates.push(content.content);
  if ('payload' in content) candidates.push(content.payload);
  return candidates;
}

export function storedQuizStepsFromEvents(
  eventRows: readonly unknown[],
  quizId: string,
  expectedCompanyId?: string,
): QuizSteps | null {
  const rows = [...eventRows].sort((left, right) => seqOf(right) - seqOf(left));
  for (const row of rows) {
    const event = parseStoredEventRow(row, expectedCompanyId);
    if (!event || (event.eventType !== 'card' && event.kind !== 'card_event')) continue;
    for (const candidate of eventContents(event.content)) {
      if (!isRecord(candidate) || candidate.quiz_id !== quizId || !('frame' in candidate) || !('steps' in candidate)) {
        continue;
      }
      const parsed = quizStepsSchema.safeParse(candidate);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}

export function storedQuizMapFromEvents(
  eventRows: readonly unknown[],
  quizId: string,
  expectedCompanyId?: string,
): QuizMap | null {
  const rows = [...eventRows].sort((left, right) => seqOf(right) - seqOf(left));
  for (const row of rows) {
    const event = parseStoredEventRow(row, expectedCompanyId);
    if (!event || (event.eventType !== 'card' && event.kind !== 'card_event')) continue;
    for (const candidate of eventContents(event.content)) {
      if (!isRecord(candidate) || !isRecord(candidate.target)) continue;
      if (candidate.target.target_kind !== 'quiz' || candidate.target.target_id !== quizId) continue;
      const parsed = mapSchema.safeParse(candidate);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}

export function quizStepsFromDraft(body: unknown, quizId: string, revision = 1): QuizSteps | null {
  if (!isRecord(body) || !Array.isArray(body.questions)) return null;
  if (!ID_PATTERN.test(quizId) || !Number.isInteger(revision) || revision < 1) return null;
  const questions = body.questions.filter(isRecord);
  if (questions.length === 0) return null;
  const framePage = `${quizId}:frame`;
  const frame = {
    frame_page: framePage,
    frame_name: 'Frame',
    preview_picture_ref: null,
    block_map: { page: framePage, revision, blocks: [] },
  };
  const steps = questions.map((question, index) => {
    const stepId = idField(question.id) ?? `q${index + 1}`;
    const previewPage = `${quizId}:${stepId}`;
    return {
      step_id: stepId,
      step_number: index + 1,
      step_name: oneLine(question.question) || `Step ${index + 1}`,
      preview_page: previewPage,
      preview_picture_ref: pictureField(question.preview_picture_ref),
      block_map: { page: previewPage, revision, blocks: [] },
    };
  });
  const parsed = quizStepsSchema.safeParse({ quiz_id: quizId, revision, frame, steps });
  return parsed.success ? parsed.data : null;
}

function safeBoxId(raw: string, used: Set<string>, fallback: string): string {
  let base = raw.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120);
  if (!base) base = fallback;
  if (!/^[A-Za-z0-9_]/.test(base)) base = `b_${base}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate) || !ID_PATTERN.test(candidate)) {
    candidate = `${base.slice(0, 112)}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

export function quizMapFromDraft(body: unknown, quizId: string): QuizMap | null {
  if (!isRecord(body) || !Array.isArray(body.questions)) return null;
  if (!ID_PATTERN.test(quizId)) return null;
  const questions = body.questions.filter(isRecord);
  if (questions.length === 0) return null;

  const boxes: Array<{ box_id: string; box_number: number; box_name: string; picture_ref: string | null; state: string }> = [];
  const used = new Set<string>();
  const state = body.offered === false ? 'draft' : 'ready';
  const addBox = (name: string, rawId: string, picture: string | null, boxState: string): string => {
    const boxId = safeBoxId(rawId, used, `box_${boxes.length + 1}`);
    boxes.push({
      box_id: boxId,
      box_number: boxes.length + 1,
      box_name: oneLine(name) || `Box ${boxes.length + 1}`,
      picture_ref: picture,
      state: boxState,
    });
    return boxId;
  };

  const stepBoxes = questions.map((question, index) => {
    const stepId = idField(question.id) ?? `q${index + 1}`;
    const name = oneLine(question.question) || `Question ${index + 1}`;
    const picture = pictureField(question.preview_picture_ref);
    return addBox(name, `step:${stepId}`, picture, state);
  });

  const resultBoxes = new Map<string, string>();
  const audiences = Array.isArray(body.audiences) ? body.audiences.filter(isRecord) : [];
  audiences.forEach((audience, index) => {
    const tag = typeof audience.tag === 'string' && audience.tag ? audience.tag : null;
    const pageKey = typeof audience.page_key === 'string' && audience.page_key ? audience.page_key : null;
    const name = oneLine(audience.name, 260) || oneLine(audience.tag, 260) || oneLine(audience.page_key, 260) || `Audience ${index + 1}`;
    const boxId = addBox(`Audience page: ${name}`, `audience:${tag ?? pageKey ?? index + 1}`, null, 'ready');
    const key = tag ?? pageKey ?? `audience_${index + 1}`;
    if (!resultBoxes.has(key)) resultBoxes.set(key, boxId);
  });

  const defaultPage = isRecord(body.default) ? body.default : null;
  const defaultPageKey = defaultPage && typeof defaultPage.page_key === 'string' ? defaultPage.page_key : null;
  if (defaultPage) {
    const defaultKey = typeof body.default_key === 'string' && body.default_key ? body.default_key : 'default';
    const defaultName = defaultPageKey ? `Default page: ${defaultPageKey}` : 'Default page';
    const boxId = addBox(defaultName, `default:${defaultPageKey ?? defaultKey}`, null, 'ready');
    resultBoxes.set(defaultKey, boxId);
  }

  const connections: Array<{ from_box_id: string; to_box_id: string; label: string }> = [];
  const seenConnections = new Set<string>();
  const connect = (from: string, to: string, label: string) => {
    const line = oneLine(label);
    if (!from || !to || !line) return;
    const key = `${from}>${to}:${line}`;
    if (seenConnections.has(key)) return;
    seenConnections.add(key);
    connections.push({ from_box_id: from, to_box_id: to, label: line });
  };

  for (let index = 0; index + 1 < stepBoxes.length; index += 1) {
    connect(stepBoxes[index], stepBoxes[index + 1], 'Always');
  }

  const answerPaths = Array.isArray(body.answer_paths) ? body.answer_paths.filter(isRecord) : [];
  if (answerPaths.length > 0 && resultBoxes.size > 0) {
    const last = questions[questions.length - 1];
    const lastOptions = Array.isArray(last.options) ? last.options.filter(isRecord) : [];
    const optionLabels = new Map<string, string>();
    const choices: Array<string | null> = [];
    for (const option of lastOptions) {
      const optionId = typeof option.id === 'string' && option.id ? option.id : null;
      if (!optionId) continue;
      optionLabels.set(optionId, oneLine(option.label) || optionId);
      choices.push(optionId);
    }
    if (last.required === false) choices.push(null);
    for (const row of answerPaths) {
      const answers = Array.isArray(row.answers) ? row.answers : [];
      if (answers.length > 0 && answers[answers.length - 1] === null && !choices.includes(null)) choices.push(null);
    }
    const lastBox = stepBoxes[stepBoxes.length - 1];
    for (const [key, boxId] of resultBoxes) {
      for (const choice of choices) {
        const reached = answerPaths.some((row) => {
          const answers = Array.isArray(row.answers) ? row.answers : [];
          return row.result === key && answers.length > 0 && answers[answers.length - 1] === choice;
        });
        if (!reached) continue;
        const label = choice === null ? 'Answer: Skip this question' : `Answer: ${optionLabels.get(choice) ?? choice}`;
        connect(lastBox, boxId, label);
      }
    }
  }

  const parsed = mapSchema.safeParse({
    target: { target_kind: 'quiz', target_id: quizId },
    boxes,
    connections,
  });
  return parsed.success ? parsed.data : null;
}

// F63's stored answer paths, so Preview ends where the quiz itself would.
export function quizAnswersFromDraft(body: unknown, quizId: string, revision: number): QuizAnswers | null {
  const map = quizMapFromDraft(body, quizId);
  if (!map || !isRecord(body) || !Array.isArray(body.answer_paths)) return null;
  const rows = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
  const questions = rows(body.questions).map((question) => {
    const choices: QuizAnswers['questions'][number] = rows(question.options).flatMap((option) =>
      typeof option.id === 'string' ? [{ answer: option.id, label: oneLine(option.label, 280) || option.id }] : [],
    );
    if (question.required === false) choices.push({ answer: null, label: oneLine(body.skip_label, 280) || 'Skip this question' });
    return choices;
  });
  const endBoxes = map.boxes.slice(questions.length);
  const boxOf = new Map<unknown, string>();
  rows(body.audiences).forEach((audience, index) => boxOf.set(audience.tag, endBoxes[index].box_id));
  if (isRecord(body.default)) boxOf.set(body.default_key ?? 'default', endBoxes[endBoxes.length - 1].box_id);
  const ends: Record<string, string> = {};
  for (const row of rows(body.answer_paths)) {
    const end = boxOf.get(row.result);
    if (end && Array.isArray(row.answers)) ends[answerKey(row.answers as Array<string | null>)] = end;
  }
  return { revision, map, questions, ends };
}

const HISTORY_MAKERS: readonly unknown[] = ['owner_app', 'owner_chat', 'agent'];

// F72's page_history notes name the quiz page's revision; every change moves the draft and its page one step each.
export function quizHistoryFromNotes(rows: readonly unknown[], record: { body: unknown; revision: number }, companyId?: string): QuizHistoryEntry[] {
  const page = isRecord(record.body) && isRecord(record.body.page_revision) ? record.body.page_revision : null;
  if (!page || typeof page.record_id !== 'string' || typeof page.revision !== 'number') return [];
  const ahead = page.revision - record.revision;
  return rows.flatMap((row) => {
    const note = parseStoredRecordRow(row, companyId);
    if (!note?.recordId?.startsWith(`${page.record_id}:r`)) return [];
    const { at, by, description } = note.body;
    const revision = Number(note.body.revision) - ahead;
    if (!Number.isInteger(revision) || revision < 1 || revision > record.revision) return [];
    if (typeof at !== 'string' || !TIME_PATTERN.test(at) || !HISTORY_MAKERS.includes(by)) return [];
    return [{ revision, at, by: by as QuizHistoryEntry['by'], description: oneLine(description) }];
  });
}

export function previewsFromDraft(body: unknown): Record<string, string> | null {
  if (!isRecord(body)) return null;
  const raw = body.previews ?? body.html_previews;
  if (!isRecord(raw)) return null;
  const previews: Record<string, string> = {};
  const add = (page: unknown, html: unknown) => {
    if (typeof page === 'string' && ID_PATTERN.test(page) && typeof html === 'string' && html.trim().length > 0) {
      previews[page] = html;
    }
  };
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      add(key, value);
    } else if (isRecord(value)) {
      add(typeof value.preview_page === 'string' ? value.preview_page : key, value.html);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item)) add(item.preview_page, item.html);
      }
    }
  }
  return Object.keys(previews).length > 0 ? previews : null;
}

export function draftFromDraft(body: unknown): QuizDraftInfo {
  if (!isRecord(body)) return {};
  const placeholders = Array.isArray(body.placeholder_words) ? placeholderLines(body.placeholder_words) : [];
  const blocked = body.publish_blocked === true;
  const offered = body.offered === true && !blocked;
  if (blocked && placeholders.length === 0) {
    placeholders.push(
      oneLine(body.publish_blocked_reason) ||
        'This quiz draft still carries placeholder words marked "to be written".',
    );
  }
  return placeholders.length > 0 ? { offered, placeholder_words: placeholders } : { offered };
}

export function storedQuizFromRows(input: {
  quizId: string;
  recordRows: readonly unknown[];
  eventRows: readonly unknown[];
  noteRows?: readonly unknown[];
  installedRows?: readonly unknown[];
  companyId?: string;
}): StoredQuizData | null {
  const { quizId, recordRows, eventRows, noteRows = [], installedRows = [], companyId } = input;
  if (!ID_PATTERN.test(quizId)) return null;

  let record: ParsedRecord | null = null;
  for (const row of recordRows) {
    const parsed = parseStoredRecordRow(row, companyId);
    if (!parsed) continue;
    if (parsed.recordId && parsed.recordId !== quizId) continue;
    if (!record || parsed.revision > record.revision) record = parsed;
  }
  if (!record) return null;

  const storedSteps = storedQuizStepsFromEvents(eventRows, quizId, companyId);
  const storedMap = storedQuizMapFromEvents(eventRows, quizId, companyId);
  // A card from before the latest change names an old revision, and the engine refuses every command on it.
  const steps =
    storedSteps?.revision === record.revision ? storedSteps : quizStepsFromDraft(record.body, quizId, record.revision);
  const map = storedMap ?? quizMapFromDraft(record.body, quizId);
  if (!steps && !map) return null;
  const installed = parseText(isRecord(installedRows[0]) ? installedRows[0].text : null);
  const builderUrl =
    isRecord(installed) && isRecord(installed.body) && (!companyId || installed.client_id === companyId)
      ? pageBuilderUrl(installed.location_id, installed.body.page_id)
      : null;

  return {
    quiz_id: quizId,
    initial_steps: steps,
    initial_map: map,
    initial_answers: quizAnswersFromDraft(record.body, quizId, record.revision),
    previews: previewsFromDraft(record.body),
    initial_draft: draftFromDraft(record.body),
    initial_history: quizHistoryFromNotes(noteRows, record, companyId),
    campaign_run_id: record.runId,
    campaign_href: null,
    convert_and_flow_url: builderUrl,
    quiz_installed: builderUrl !== null,
  };
}

// Reads the signed-in company's latest quiz draft and its stored events for
// one quiz. Every query carries the company, and every returned row is checked
// against it again.
export async function readStoredQuiz(
  client: QuizDbClient,
  companyId: string,
  quizId: string,
): Promise<StoredQuizData | null> {
  if (!ID_PATTERN.test(companyId) || !ID_PATTERN.test(quizId)) return null;

  let recordRows: unknown[] = [];
  try {
    const result = await client
      .schema(ENGINE_SCHEMA).from('records')
      .select('*')
      .eq('client_id', companyId)
      .eq('kind', 'quiz')
      .eq('record_id', quizId)
      .order('revision', { ascending: false })
      .limit(1);
    if (result.error) return null;
    recordRows = Array.isArray(result.data) ? result.data : [];
  } catch {
    return null;
  }
  if (recordRows.length === 0) return null;

  let runId: string | null = null;
  let quizPage: string | null = null; // the page the engine installs this quiz as
  for (const row of recordRows) {
    const parsed = parseStoredRecordRow(row, companyId);
    if (parsed?.recordId === quizId && parsed.runId) {
      runId = parsed.runId;
      quizPage = isRecord(parsed.body.page_revision) ? idField(parsed.body.page_revision.record_id) : null;
      break;
    }
  }

  let eventRows: unknown[] = [];
  try {
    let query = client.schema(ENGINE_SCHEMA).from('events').select('*').eq('client_id', companyId);
    if (runId) query = query.eq('run_id', runId);
    const result = await query.order('seq', { ascending: false }).limit(2000);
    if (!result.error && Array.isArray(result.data)) eventRows = result.data;
  } catch {
    eventRows = [];
  }

  let noteRows: unknown[] = [];
  try {
    let query = client.schema(ENGINE_SCHEMA).from('records').select('*').eq('client_id', companyId).eq('kind', 'page_history');
    if (runId) query = query.eq('run_id', runId);
    const result = await query.order('seq', { ascending: false }).limit(1000);
    if (!result.error && Array.isArray(result.data)) noteRows = result.data;
  } catch {
    noteRows = [];
  }

  let installedRows: unknown[] = [];
  if (quizPage) {
    try {
      const result = await client
        .schema(ENGINE_SCHEMA).from('records')
        .select('*')
        .eq('client_id', companyId)
        .eq('kind', 'skill06_current')
        .eq('record_id', quizPage)
        .order('revision', { ascending: false })
        .limit(1);
      if (!result.error && Array.isArray(result.data)) installedRows = result.data;
    } catch {
      installedRows = [];
    }
  }

  return storedQuizFromRows({ quizId, recordRows, eventRows, noteRows, installedRows, companyId });
}
