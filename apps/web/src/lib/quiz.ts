// F84 — the quiz step view (S9).
//
// The Steps column, the Preview walk and the "Ask to publish" step of a quiz
// draft. Every change is one F72 command (docs/CONTRACT.md section 2) sent
// through the host's run_command; nothing here calls the engine by itself.
// The preview walk reads F70's map payload and never sends anything.

import { approvalRequestSchema } from './contract/cloud';
import { mapSchema, quizStepsSchema } from './contract/cards';
import { TIME_PATTERN } from './contract/common';
import type { Block, BlockMap } from './contract/blocks';
import { DOMAIN_WORDS, FIRST_UNDO } from './preview';
import { charCount, charIndexes } from './select';
import type { z } from 'zod';

export type QuizSteps = z.infer<typeof quizStepsSchema>;
export type QuizFrame = QuizSteps['frame'];
export type QuizStep = QuizSteps['steps'][number];
export type QuizMap = z.infer<typeof mapSchema>;
export type QuizMapBox = QuizMap['boxes'][number];
export type QuizMapConnection = QuizMap['connections'][number];
// What the stored draft says each answer leads to: F63's own answer paths, for walking the quiz.
export type QuizAnswers = {
  revision: number;
  map: QuizMap; // the draft's own boxes: the steps in order, then every end
  questions: Array<Array<{ answer: string | null; label: string }>>;
  ends: Record<string, string>; // answerKey of one whole path -> its end box
};
export type QuizHistoryEntry = {
  revision: number;
  at: string;
  by: 'owner_app' | 'owner_chat' | 'agent';
  description: string;
};
export type QuizApprovalRequest = z.infer<typeof approvalRequestSchema>;

export type QuizStepCommand = {
  name: 'quiz.add_step' | 'quiz.remove_step' | 'quiz.move_step_up' | 'quiz.move_step_down';
  input: { page: string; revision: number; block_id: string };
};

export type QuizWordCommand = {
  name: 'quiz.change_text';
  input: {
    page: string;
    revision: number;
    block_id: string;
    offset: number;
    old_words: string;
    new_words: string;
  };
};

export type QuizAppCommand = QuizStepCommand | QuizWordCommand;

export type PhaseOneAskCommand = {
  action: 'approval.ask';
  inputs: { request: QuizApprovalRequest };
  run_id?: string;
};

export type QuizRunCommand = (
  command: QuizAppCommand | PhaseOneAskCommand,
) => Promise<unknown> | unknown;

export type StepCommandKind = 'add' | 'move_up' | 'move_down' | 'remove';
export type QuizOpenItem = { kind: 'frame' } | { kind: 'step'; step_id: string };
export type QuizDevice = 'desktop' | 'tablet' | 'phone';
export type QuizMode = 'edit' | 'preview' | 'map';
export type SaveState = 'idle' | 'saving' | 'saved' | 'refused';
export type PublishState = 'idle' | 'asking' | 'waiting' | 'error';
export type QuizDraftInfo = {
  offered?: boolean;
  placeholder_words?: readonly string[];
};

export const STEPS_HEADING = 'Steps';
export const NEW_STEP_LABEL = 'New step';
export const CHANGE_LABEL = 'Change';
export const LAST_STEP_LABEL = 'Last step';
export const FRAME_FALLBACK_NAME = 'Frame';
export const FRAME_ROW_LABEL = 'Frame';
export const EDIT_LABEL = 'Edit';
export const PREVIEW_LABEL = 'Preview';
export const MAP_LABEL = 'Map';
export const BACK_TO_CONVERSATION_LABEL = 'Back to conversation';
export const BACK_LABEL = 'Back';
export const START_OVER_LABEL = 'Start over';
export const DISCARD_LABEL = 'Discard';
export const ASK_PUBLISH_LABEL = 'Ask to publish';
export const MORE_LABEL = 'More actions';
export const OPEN_CAMPAIGN_LABEL = 'Open its campaign';
export const OPEN_CONVERT_FLOW_LABEL = 'Open in Convert & Flow';
export const SAVED_DRAFT_LABEL = 'Saved as draft';
export const SAVING_LABEL = 'Saving';
export const NOT_SAVED_LABEL = 'Not saved';
export const WAITING_FOR_YES_LABEL = 'Waiting for your yes';
export const HISTORY_HEADING = 'History';
export const NO_HISTORY = 'No changes yet.';
export const WORDS_HEADING = 'Words';
export const NO_WORDS = 'This page has no words to change.';
export const NO_PREVIEW_WORDS = 'The stored preview is needed to change words here.';
export const NO_PICTURE_LABEL = 'No picture';
export const NO_MAP_NOTE = 'The map for this quiz is not here yet.';
export const PREVIEW_NEEDS_MAP = 'The map for this quiz is needed to walk it.';
export const OPENING_QUIZ_LABEL = 'Opening your quiz';
export const EMPTY_QUIZ_NOTE = 'This quiz could not be opened.';
export const PLACEHOLDER_MARK = 'to be written';
export const PLACEHOLDER_NOTE_PREFIX = 'Cannot be offered yet:';
export const SAVE_WORDS_LABEL = 'Save words';
export const DISCARDED_NOTE = 'Changes discarded.';
export const EDITOR_FRAME_SLOT = 'editor-frame';
export const MAP_VIEW_SLOT = 'map-view';

export const TEXT_BLOCK_KINDS: readonly Block['kind'][] = ['heading', 'text', 'list_item', 'button'];
export const ASK_WINDOW_MS = 30 * 60 * 1000;
export const MAX_PREVIEW_STEPS = 100;

export const HISTORY_BY_LABELS: Record<QuizHistoryEntry['by'], string> = {
  owner_app: 'You',
  owner_chat: 'You (chat)',
  agent: 'Agent',
};

export const DEVICE_LABELS: Record<QuizDevice, string> = {
  desktop: 'Desktop',
  tablet: 'Tablet',
  phone: 'Phone',
};
export const DEVICES: readonly QuizDevice[] = ['desktop', 'tablet', 'phone'];
export const MODES: readonly QuizMode[] = ['edit', 'preview', 'map'];

export const STEP_COMMAND_NAMES: Record<StepCommandKind, QuizStepCommand['name']> = {
  add: 'quiz.add_step',
  move_up: 'quiz.move_step_up',
  move_down: 'quiz.move_step_down',
  remove: 'quiz.remove_step',
};

export const CHANGE_TEXT_COMMAND = 'quiz.change_text';
export const STEP_PAGES_COMMAND = 'quiz.step_pages';
export const MAP_READ_COMMAND = 'map.read';
export const ASK_PUBLISH_COMMAND = 'approval.ask';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'That did not work.';
}

function oneLine(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const flat = value.replace(/[\r\n]+/g, ' ').trim();
  return flat ? flat.slice(0, 300) : fallback;
}

export function timeText(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && TIME_PATTERN.test(value);
}

// ---------------------------------------------------------------------------
// The Steps column: frame first, then every step in F72's order.
// ---------------------------------------------------------------------------

export function frameName(steps: QuizSteps): string {
  return steps.frame.frame_name || FRAME_FALLBACK_NAME;
}

export function firstOpenItem(steps: QuizSteps | null): QuizOpenItem {
  if (steps && steps.steps.length > 0) return { kind: 'step', step_id: steps.steps[0].step_id };
  return { kind: 'frame' };
}

export type QuizCardItem =
  | { kind: 'frame'; name: string; picture_ref: string | null }
  | { kind: 'step'; step: QuizStep; is_last: boolean };

export function quizCardItems(steps: QuizSteps): QuizCardItem[] {
  return [
    { kind: 'frame', name: frameName(steps), picture_ref: steps.frame.preview_picture_ref },
    ...steps.steps.map((step, index) => ({
      kind: 'step' as const,
      step,
      is_last: index === steps.steps.length - 1,
    })),
  ];
}

export function openItemExists(steps: QuizSteps | null, item: QuizOpenItem): boolean {
  if (item.kind === 'frame') return true;
  return Boolean(steps && steps.steps.some((step) => step.step_id === item.step_id));
}

export function normalizeOpenItem(steps: QuizSteps | null, item: QuizOpenItem | undefined | null): QuizOpenItem {
  if (item && openItemExists(steps, item)) return item;
  return firstOpenItem(steps);
}

export function openStep(steps: QuizSteps | null, open: QuizOpenItem): QuizStep | null {
  if (!steps || open.kind !== 'step') return null;
  return steps.steps.find((step) => step.step_id === open.step_id) ?? null;
}

export function openBlockMap(steps: QuizSteps | null, open: QuizOpenItem): BlockMap | null {
  if (!steps) return null;
  if (open.kind === 'frame') return steps.frame.block_map;
  return openStep(steps, open)?.block_map ?? null;
}

export function openPageRef(steps: QuizSteps | null, open: QuizOpenItem): string | null {
  if (!steps) return null;
  if (open.kind === 'frame') return steps.frame.frame_page;
  return openStep(steps, open)?.preview_page ?? null;
}

export function stepForBox(steps: QuizSteps | null, map: QuizMap | null, boxId: string | null): QuizStep | null {
  if (!steps || !map || !boxId) return null;
  const byStep = stepBoxIdFor(steps, map);
  for (const step of steps.steps) {
    if (byStep[step.step_id] === boxId) return step;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Commands (F72) for add, move and remove: one command each, against the shown
// draft revision. New step copies the open step, or the last step when the
// frame is open.
// ---------------------------------------------------------------------------

export function stepCommand(
  kind: StepCommandKind,
  steps: QuizSteps,
  open: QuizOpenItem,
  target?: QuizOpenItem,
): QuizStepCommand {
  const chosen = target ?? open;
  let blockId: string;
  if (kind === 'add') {
    const neighbour = openStep(steps, chosen) ?? steps.steps[steps.steps.length - 1];
    if (!neighbour) throw new Error('This quiz has no step to copy yet.');
    blockId = neighbour.step_id;
  } else {
    const step = openStep(steps, chosen);
    if (!step) throw new Error('Choose a step first.');
    blockId = step.step_id;
  }
  return {
    name: STEP_COMMAND_NAMES[kind],
    input: { page: steps.quiz_id, revision: steps.revision, block_id: blockId },
  };
}

export function commandRefusal(answer: unknown): string | null {
  if (typeof answer === 'string' && answer.trim()) return oneLine(answer);
  if (!isRecord(answer)) return null;
  const recordError = isRecord(answer.error) ? answer.error : null;
  const failed =
    answer.ok === false ||
    answer.state === 'refused' ||
    answer.state === 'failed' ||
    answer.status === 'refused' ||
    answer.error === true ||
    recordError !== null ||
    (typeof answer.error === 'string' && answer.error.trim().length > 0);
  if (!failed) return null;
  if (typeof answer.message === 'string' && answer.message.trim()) return oneLine(answer.message);
  if (recordError && typeof recordError.message === 'string' && recordError.message.trim()) {
    return oneLine(recordError.message);
  }
  if (typeof answer.error === 'string' && answer.error.trim()) return oneLine(answer.error);
  return 'That did not work.';
}

function detailsOf(answer: unknown): Record<string, unknown> | null {
  if (!isRecord(answer)) return null;
  return isRecord(answer.details) ? answer.details : answer;
}

export function extractQuizSteps(answer: unknown): QuizSteps | null {
  if (!isRecord(answer)) return null;
  const candidates: unknown[] = [];
  const details = isRecord(answer.details) ? answer.details : null;
  if (details) {
    candidates.push(details, details.quiz_steps, details.payload, details.steps_payload);
    if (isRecord(details.card)) candidates.push(details.card.content);
    if (isRecord(details.result)) candidates.push(details.result.details, details.result);
  }
  candidates.push(answer.quiz_steps, answer.payload, answer.steps_payload);
  if (isRecord(answer.card)) candidates.push(answer.card.content);
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (!('quiz_id' in candidate) || !('frame' in candidate) || !('steps' in candidate)) continue;
    const parsed = quizStepsSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

export function extractQuizMap(answer: unknown): QuizMap | null {
  if (!isRecord(answer)) return null;
  const details = isRecord(answer.details) ? answer.details : null;
  const candidates: unknown[] = [
    details,
    (details && details.map) || null,
    (details && details.payload) || null,
    answer.map,
    answer.payload,
    isRecord(answer.card) ? answer.card.content : null,
  ];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (!('target' in candidate) || !('boxes' in candidate) || !('connections' in candidate)) continue;
    const parsed = mapSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

function renumberSteps(list: readonly QuizStep[]): QuizStep[] {
  return list.map((step, index) => ({ ...step, step_number: index + 1 }));
}

export function applyStepChangeLocally(
  steps: QuizSteps,
  kind: StepCommandKind,
  blockId: string,
  revision: number,
): QuizSteps {
  if (kind === 'add') {
    const index = steps.steps.findIndex((step) => step.step_id === blockId);
    const at = index >= 0 ? index : steps.steps.length - 1;
    if (at < 0) return { ...steps, revision };
    // F72's own id and words for a new step (quizview.py, _next_step_number and _add_step).
    const numbers = steps.steps.map((step) => Number(/^q(\d+)$/.exec(step.step_id)?.[1] ?? 0));
    const newId = `q${Math.max(0, ...numbers) + 1}`;
    const previewPage = `${steps.quiz_id}:${newId}`;
    const fresh: QuizStep = {
      step_id: newId,
      step_number: at + 2,
      step_name: 'To be written: new question',
      preview_page: previewPage,
      preview_picture_ref: null,
      block_map: { page: previewPage, revision, blocks: [] },
    };
    const list = [...steps.steps];
    list.splice(at + 1, 0, fresh);
    return { ...steps, revision, steps: renumberSteps(list) };
  }
  if (kind === 'remove') {
    const list = steps.steps.filter((step) => step.step_id !== blockId);
    return { ...steps, revision, steps: renumberSteps(list) };
  }
  const index = steps.steps.findIndex((step) => step.step_id === blockId);
  const other = kind === 'move_up' ? index - 1 : index + 1;
  if (index < 0 || other < 0 || other >= steps.steps.length) return { ...steps, revision };
  const list = [...steps.steps];
  [list[index], list[other]] = [list[other], list[index]];
  return { ...steps, revision, steps: renumberSteps(list) };
}

function numberField(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

// F72 names each placeholder as { step_id, field, option_id, words }.
export function placeholderLines(words: readonly unknown[]): string[] {
  return words.flatMap((entry) => {
    if (typeof entry === 'string') return oneLine(entry) || [];
    if (!isRecord(entry)) return [];
    const field = oneLine(entry.field);
    return field
      ? `${field} still carries placeholder words marked "${PLACEHOLDER_MARK}".`
      : oneLine(entry.words, `A placeholder word is marked "${PLACEHOLDER_MARK}".`);
  });
}

// The quiz revision an accepted change made.
export function revisionAfterChange(answer: unknown, before: number): number {
  return (
    extractQuizSteps(answer)?.revision ??
    numberField(detailsOf(answer)?.revision) ??
    (isRecord(answer) ? numberField(answer.observed_version) : null) ??
    before + 1
  );
}

function draftAfterAnswer(answer: unknown, previous: QuizDraftInfo, addedStep: boolean): QuizDraftInfo {
  const next: { offered?: boolean; placeholder_words?: string[] } = {};
  if (previous.offered !== undefined) next.offered = previous.offered;
  if (previous.placeholder_words) next.placeholder_words = [...previous.placeholder_words];
  let informed = false;
  const sources = [isRecord(answer) ? answer : null, detailsOf(answer)];
  for (const source of sources) {
    if (!source) continue;
    if (typeof source.offered === 'boolean') {
      next.offered = source.offered;
      informed = true;
      if (source.offered && source.placeholder_words === undefined) next.placeholder_words = [];
    }
    const words = source.placeholder_words;
    if (Array.isArray(words)) {
      next.placeholder_words = placeholderLines(words);
      if (next.placeholder_words.length > 0) next.offered = false;
      informed = true;
    } else if (typeof words === 'string' && words.trim()) {
      next.placeholder_words = [oneLine(words)];
      next.offered = false;
      informed = true;
    }
  }
  const blocked = detailsOf(answer)?.publish_blocked;
  if (typeof blocked === 'boolean') {
    next.offered = !blocked;
    informed = true;
  }
  if (addedStep && !informed) {
    next.offered = false;
    next.placeholder_words = [
      `A new step still carries placeholder words marked "${PLACEHOLDER_MARK}".`,
    ];
  }
  return next;
}

function defaultStepDescription(kind: StepCommandKind): string {
  if (kind === 'add') return 'Added a quiz step.';
  if (kind === 'remove') return 'Removed a quiz step.';
  return kind === 'move_up' ? 'Moved a quiz step up.' : 'Moved a quiz step down.';
}

function observedAt(answer: unknown, nowMs: number): string {
  if (isRecord(answer) && isTime(answer.observed_at)) return answer.observed_at;
  return timeText(nowMs);
}

function nextOpenAfterStepCommand(
  kind: StepCommandKind,
  oldSteps: QuizSteps,
  newSteps: QuizSteps,
  open: QuizOpenItem,
): QuizOpenItem {
  if (kind === 'add') {
    const oldIds = new Set(oldSteps.steps.map((step) => step.step_id));
    const added = newSteps.steps.find((step) => !oldIds.has(step.step_id));
    if (added) return { kind: 'step', step_id: added.step_id };
    return normalizeOpenItem(newSteps, open);
  }
  if (kind === 'remove' && open.kind === 'step' && !newSteps.steps.some((step) => step.step_id === open.step_id)) {
    return { kind: 'frame' };
  }
  return normalizeOpenItem(newSteps, open);
}

export type QuizDeps = {
  run_command?: QuizRunCommand;
  now_ms?: number;
};

export type CommandSuccess = {
  ok: true;
  command: QuizAppCommand;
  steps: QuizSteps;
  open: QuizOpenItem;
  draft: QuizDraftInfo;
  history_entry: QuizHistoryEntry;
  description: string;
};

export type CommandFailure = {
  ok: false;
  command: QuizAppCommand | null;
  message: string;
};

export type CommandOutcome = CommandSuccess | CommandFailure;

export async function sendStepCommand(
  kind: StepCommandKind,
  steps: QuizSteps,
  open: QuizOpenItem,
  draft: QuizDraftInfo,
  deps: QuizDeps,
  target?: QuizOpenItem,
): Promise<CommandOutcome> {
  let command: QuizStepCommand;
  try {
    command = stepCommand(kind, steps, open, target);
  } catch (error) {
    return { ok: false, command: null, message: errorMessage(error) };
  }
  if (!deps.run_command) {
    return { ok: false, command, message: 'This change needs the engine.' };
  }
  const nowMs = deps.now_ms ?? Date.now();
  let answer: unknown;
  try {
    answer = await deps.run_command(command);
  } catch (error) {
    return { ok: false, command, message: errorMessage(error) };
  }
  const refused = commandRefusal(answer);
  if (refused !== null) return { ok: false, command, message: refused };

  const details = detailsOf(answer);
  const extracted = extractQuizSteps(answer);
  const revision = revisionAfterChange(answer, steps.revision);
  const newSteps = extracted ?? applyStepChangeLocally(steps, kind, command.input.block_id, revision);
  const draftNext = draftAfterAnswer(answer, draft, kind === 'add');
  const description = oneLine(
    typeof details?.description === 'string' ? details.description : '',
    defaultStepDescription(kind),
  );
  const history_entry: QuizHistoryEntry = {
    revision: newSteps.revision,
    at: observedAt(answer, nowMs),
    by: 'owner_app',
    description,
  };
  return {
    ok: true,
    command,
    steps: newSteps,
    open: nextOpenAfterStepCommand(kind, steps, newSteps, open),
    draft: draftNext,
    history_entry,
    description,
  };
}

// ---------------------------------------------------------------------------
// Words: read the words of a text block from the stored preview HTML by the
// block map's offsets, and send one quiz.change_text.
// ---------------------------------------------------------------------------

export type WordRow = {
  block: Block;
  display: string;
  offset: number;
  old_words: string;
};

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// shortcut: reads the first run of words in a text block; F81's selection supplies the run offsets when it is folded in.
export function blockWords(html: string, block: Block): { display: string; offset: number; old_words: string } | null {
  const indexes = charIndexes(html);
  const start = indexes[block.start] ?? html.length;
  const end = indexes[block.end] ?? html.length;
  if (end <= start) return null;
  const raw = html.slice(start, end);
  let index = raw.indexOf('>');
  if (index < 0) return null;
  index += 1;
  while (index < raw.length) {
    if (raw[index] === '<') {
      const next = raw.indexOf('>', index);
      if (next < 0) return null;
      index = next + 1;
      continue;
    }
    const close = raw.indexOf('<', index);
    const chunkEnd = close < 0 ? raw.length : close;
    const chunk = raw.slice(index, chunkEnd);
    const leading = chunk.search(/\S/);
    if (leading >= 0) {
      const trimmed = chunk.slice(leading).replace(/\s+$/, '');
      if (trimmed) {
        return {
          display: decodeEntities(trimmed),
          offset: block.start + charCount(raw.slice(0, index + leading)),
          old_words: trimmed,
        };
      }
    }
    index = chunkEnd;
  }
  return null;
}

export function textBlocksInHtml(html: string, blockMap: BlockMap): WordRow[] {
  const rows: WordRow[] = [];
  for (const block of blockMap.blocks) {
    if (!TEXT_BLOCK_KINDS.includes(block.kind)) continue;
    const words = blockWords(html, block);
    if (!words) continue;
    rows.push({ block, display: words.display, offset: words.offset, old_words: words.old_words });
  }
  return rows;
}

export function wordRowsForOpen(
  steps: QuizSteps | null,
  open: QuizOpenItem,
  previews?: Record<string, string> | null,
): WordRow[] {
  if (!steps || !previews) return [];
  const blockMap = openBlockMap(steps, open);
  const page = openPageRef(steps, open);
  if (!blockMap || !page) return [];
  const html = previews[page];
  if (typeof html !== 'string') return [];
  return textBlocksInHtml(html, blockMap);
}

export function buildWordChangeCommand(
  steps: QuizSteps,
  block: Block,
  html: string,
  newWords: string,
): QuizWordCommand {
  if (!TEXT_BLOCK_KINDS.includes(block.kind)) {
    throw new Error('That block has no words to change.');
  }
  const words = blockWords(html, block);
  if (!words) throw new Error('That block has no words to change.');
  if (newWords.length > 5000) throw new Error('The new words are too long.');
  if (newWords.includes('<') || newWords.includes('>')) {
    throw new Error('The new words cannot carry markup.');
  }
  if (newWords === words.display) {
    throw new Error('The new words are the same as the old words.');
  }
  return {
    name: CHANGE_TEXT_COMMAND,
    input: {
      page: steps.quiz_id,
      revision: steps.revision,
      block_id: block.block_id, // F72's ids are already unique across the quiz
      offset: words.offset,
      old_words: words.old_words,
      new_words: newWords,
    },
  };
}

export async function sendWordChange(
  steps: QuizSteps,
  open: QuizOpenItem,
  block: Block,
  newWords: string,
  html: string,
  draft: QuizDraftInfo,
  deps: QuizDeps,
): Promise<CommandOutcome> {
  let command: QuizWordCommand;
  try {
    command = buildWordChangeCommand(steps, block, html, newWords);
  } catch (error) {
    return { ok: false, command: null, message: errorMessage(error) };
  }
  return sendWordCommand(steps, open, command, draft, deps);
}

// A click in the editor frame sends F39's page command; a quiz step's words are F72's to change.
export async function sendFrameCommand(
  steps: QuizSteps,
  open: QuizOpenItem,
  sent: { action: string; inputs: Record<string, unknown> },
  draft: QuizDraftInfo,
  deps: QuizDeps,
): Promise<CommandOutcome> {
  const { offset, old_text, new_text } = sent.inputs;
  const at = Number(offset);
  const block = openBlockMap(steps, open)?.blocks.find(
    (item) => TEXT_BLOCK_KINDS.includes(item.kind) && item.start <= at && at < item.end,
  );
  if (sent.action !== 'page.change_text' || !block) {
    return { ok: false, command: null, message: 'Only the words of a quiz step can be changed here.' };
  }
  const input = {
    page: steps.quiz_id,
    revision: steps.revision,
    block_id: block.block_id,
    offset: at,
    old_words: String(old_text),
    new_words: String(new_text),
  };
  return sendWordCommand(steps, open, { name: CHANGE_TEXT_COMMAND, input }, draft, deps);
}

async function sendWordCommand(
  steps: QuizSteps,
  open: QuizOpenItem,
  command: QuizWordCommand,
  draft: QuizDraftInfo,
  deps: QuizDeps,
): Promise<CommandOutcome> {
  if (!deps.run_command) {
    return { ok: false, command, message: 'This change needs the engine.' };
  }
  const nowMs = deps.now_ms ?? Date.now();
  let answer: unknown;
  try {
    answer = await deps.run_command(command);
  } catch (error) {
    return { ok: false, command, message: errorMessage(error) };
  }
  const refused = commandRefusal(answer);
  if (refused !== null) return { ok: false, command, message: refused };

  const details = detailsOf(answer);
  const extracted = extractQuizSteps(answer);
  const revision = revisionAfterChange(answer, steps.revision);
  const newSteps = extracted ?? { ...steps, revision };
  const description = oneLine(
    typeof details?.description === 'string' ? details.description : '',
    'Changed the words of the quiz draft.',
  );
  const history_entry: QuizHistoryEntry = {
    revision: newSteps.revision,
    at: observedAt(answer, nowMs),
    by: 'owner_app',
    description,
  };
  return {
    ok: true,
    command,
    steps: newSteps,
    open: normalizeOpenItem(newSteps, open),
    draft: draftAfterAnswer(answer, draft, false),
    history_entry,
    description,
  };
}

// ---------------------------------------------------------------------------
// Ask to publish (F84-A5): placeholders block the offer; otherwise one
// phase one approval.ask with a checked approval request for the quiz.
// ---------------------------------------------------------------------------

export function placeholderProblems(input: {
  steps?: QuizSteps | null;
  draft?: QuizDraftInfo | null;
  previews?: Record<string, string> | null;
}): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const add = (message: string) => {
    const line = oneLine(message);
    if (line && !seen.has(line)) {
      seen.add(line);
      problems.push(line);
    }
  };
  const marked = (value: unknown, what: string) => {
    if (typeof value === 'string' && value.toLowerCase().includes(PLACEHOLDER_MARK)) {
      add(`${what} still carries placeholder words marked "${PLACEHOLDER_MARK}".`);
    }
  };

  if (input.draft?.placeholder_words?.length) {
    for (const problem of input.draft.placeholder_words) add(problem);
  }
  if (input.steps) {
    marked(input.steps.frame.frame_name, 'The frame');
    for (const step of input.steps.steps) {
      marked(step.step_name, `Step ${step.step_number}`);
    }
  }
  if (input.previews) {
    for (const [page, html] of Object.entries(input.previews)) {
      if (typeof html === 'string' && html.toLowerCase().includes(PLACEHOLDER_MARK)) {
        add(`The preview of ${page} still carries placeholder words marked "${PLACEHOLDER_MARK}".`);
      }
    }
  }
  if (input.draft?.offered === false && problems.length === 0) {
    add(`This quiz draft still carries placeholder words marked "${PLACEHOLDER_MARK}".`);
  }
  return problems;
}

export function publishRequestFor(
  steps: QuizSteps,
  opts: { now_ms?: number; revision?: number } = {},
): QuizApprovalRequest {
  const nowMs = opts.now_ms ?? Date.now();
  const revision = opts.revision ?? steps.revision;
  return {
    kind: 'publish',
    action: 'quiz.publish',
    object: { kind: 'quiz', id: steps.quiz_id, revision },
    plan: `Publish the quiz ${steps.quiz_id} at revision ${revision}. ${DOMAIN_WORDS}`,
    audience: `Everyone who takes the quiz ${steps.quiz_id}.`,
    amount: null,
    expires_at: timeText(nowMs + ASK_WINDOW_MS),
    undo: `The version that was live before can be put back. ${FIRST_UNDO}`,
  };
}

export function askPublishCommand(
  steps: QuizSteps,
  opts: { now_ms?: number; revision?: number; run_id?: string | null } = {},
): PhaseOneAskCommand {
  const request = publishRequestFor(steps, opts);
  const command: PhaseOneAskCommand = { action: ASK_PUBLISH_COMMAND, inputs: { request } };
  if (opts.run_id) command.run_id = opts.run_id;
  return command;
}

export type AskPublishOutcome = {
  ok: boolean;
  message: string | null;
  command: PhaseOneAskCommand | null;
  problems: string[];
};

export async function askToPublish(
  input: {
    steps?: QuizSteps | null;
    draft?: QuizDraftInfo | null;
    previews?: Record<string, string> | null;
    now_ms?: number;
    revision?: number;
    run_id?: string | null;
  },
  deps: { run_command?: QuizRunCommand } = {},
): Promise<AskPublishOutcome> {
  const problems = placeholderProblems(input);
  if (problems.length > 0) {
    return {
      ok: false,
      message: `${PLACEHOLDER_NOTE_PREFIX} ${problems[0]}`,
      command: null,
      problems,
    };
  }
  if (!input.steps) {
    return { ok: false, message: 'The quiz is not open yet.', command: null, problems };
  }
  let command: PhaseOneAskCommand;
  try {
    command = askPublishCommand(input.steps, {
      now_ms: input.now_ms,
      revision: input.revision,
      run_id: input.run_id,
    });
  } catch (error) {
    return { ok: false, message: errorMessage(error), command: null, problems };
  }
  const checked = approvalRequestSchema.safeParse(command.inputs.request);
  if (!checked.success) {
    return { ok: false, message: 'The publish request could not be made.', command: null, problems };
  }
  if (!deps.run_command) {
    return { ok: false, message: 'Ask to publish is not available here.', command, problems };
  }
  let answer: unknown;
  try {
    answer = await deps.run_command(command);
  } catch (error) {
    return { ok: false, message: errorMessage(error), command, problems };
  }
  const refused = commandRefusal(answer);
  if (refused !== null) return { ok: false, message: refused, command, problems };
  return { ok: true, message: null, command, problems };
}

// ---------------------------------------------------------------------------
// Preview mode: answer the quiz from the first step to an end box, with Back. The
// end belongs to the whole row of answers, which F70's map cannot carry (its steps
// are joined "Always"), so it is read from the stored answer paths; the map alone
// is walked only where no answers are given.
// Every function here changes state only; nothing is sent anywhere.
// ---------------------------------------------------------------------------

export type PreviewWalkState = {
  path: Array<{ box_id: string; via: string | null; answer?: string | null }>;
};

export type QuizPath = {
  connections: QuizMapConnection[];
  box_ids: string[];
  end_box_id: string;
  end_name: string;
};

export function previewTarget(quizId: string): { target_kind: 'quiz'; target_id: string } {
  return { target_kind: 'quiz', target_id: quizId };
}

export function stepBoxIdFor(steps: QuizSteps, map: QuizMap): Record<string, string> {
  const ids: Record<string, string> = {};
  const used = new Set<string>();
  steps.steps.forEach((step, index) => {
    const exact =
      map.boxes.find((box) => box.box_id === `step:${step.step_id}`) ??
      map.boxes.find((box) => box.box_id === `box_${step.step_id}`) ??
      map.boxes.find((box) => box.box_id === step.step_id);
    let chosen = exact && !used.has(exact.box_id) ? exact : null;
    if (!chosen) {
      for (let at = index; at < map.boxes.length; at += 1) {
        if (!used.has(map.boxes[at].box_id)) {
          chosen = map.boxes[at];
          break;
        }
      }
    }
    if (chosen) {
      ids[step.step_id] = chosen.box_id;
      used.add(chosen.box_id);
    }
  });
  return ids;
}

export function outgoingConnections(map: QuizMap, boxId: string): QuizMapConnection[] {
  return map.connections.filter((connection) => connection.from_box_id === boxId);
}

export type PreviewConnection = QuizMapConnection & { answer?: string | null };
type PreviewSource = Pick<QuizState, 'steps' | 'map' | 'answers'>;

export function answerKey(answers: ReadonlyArray<string | null>): string {
  return JSON.stringify(answers);
}

// The map Preview walks. Answers of another revision than the shown steps are never walked.
export function previewMap(state: PreviewSource): QuizMap | null {
  if (!state.answers) return state.map;
  return state.answers.revision === state.steps?.revision ? state.answers.map : null;
}

// The ways forward from the open preview step.
export function previewConnections(state: PreviewSource & Pick<QuizState, 'preview'>): PreviewConnection[] {
  const map = previewMap(state);
  const current = previewCurrentBox(state.preview, map);
  if (!map || !current) return [];
  if (!state.answers) return outgoingConnections(map, current.box_id);
  const { questions, ends } = state.answers;
  const at = state.preview.path.length - 1;
  const given = state.preview.path.slice(1).map((hop) => hop.answer ?? null);
  return (questions[at] ?? []).flatMap(({ answer, label }) => {
    const to = at === questions.length - 1 ? ends[answerKey([...given, answer])] : map.boxes[at + 1]?.box_id;
    return to ? [{ from_box_id: current.box_id, to_box_id: to, label: `Answer: ${label}`, answer }] : [];
  });
}

export function previewChoiceLabel(label: string): string {
  return label.startsWith('Answer: ') ? label.slice('Answer: '.length) : label;
}

export function previewStartBox(steps: QuizSteps | null, map: QuizMap | null): string | null {
  if (!steps || !map) return null;
  const first = steps.steps[0];
  if (first) {
    const byStep = stepBoxIdFor(steps, map);
    if (byStep[first.step_id]) return byStep[first.step_id];
  }
  return map.boxes[0]?.box_id ?? null;
}

export function initialPreviewWalk(steps: QuizSteps | null, map: QuizMap | null): PreviewWalkState {
  const start = previewStartBox(steps, map);
  return { path: start ? [{ box_id: start, via: null }] : [] };
}

export function previewCurrentBox(state: PreviewWalkState, map: QuizMap | null): QuizMapBox | null {
  const last = state.path[state.path.length - 1];
  if (!last || !map) return null;
  return map.boxes.find((box) => box.box_id === last.box_id) ?? null;
}

export function previewChoose(
  state: PreviewWalkState,
  connection: PreviewConnection,
  steps: QuizSteps | null,
  map: QuizMap | null,
): PreviewWalkState {
  if (!steps || !map) return state;
  const current = state.path[state.path.length - 1];
  if (!current || connection.from_box_id !== current.box_id) return state;
  if (!map.boxes.some((box) => box.box_id === connection.to_box_id)) return state;
  if (state.path.length >= MAX_PREVIEW_STEPS) return state;
  return {
    path: [...state.path, { box_id: connection.to_box_id, via: connection.label, answer: connection.answer }],
  };
}

export function previewBack(state: PreviewWalkState): PreviewWalkState {
  if (state.path.length <= 1) return state;
  return { path: state.path.slice(0, -1) };
}

export function previewIsEnd(steps: QuizSteps | null, map: QuizMap | null, boxId: string | null): boolean {
  if (!steps || !map || !boxId) return false;
  const byStep = Object.values(stepBoxIdFor(steps, map));
  return !byStep.includes(boxId) && map.boxes.some((box) => box.box_id === boxId);
}

export function previewEndName(steps: QuizSteps | null, map: QuizMap | null, boxId: string | null): string {
  if (!previewIsEnd(steps, map, boxId)) return '';
  return map?.boxes.find((box) => box.box_id === boxId)?.box_name ?? '';
}

export function walkAllPaths(steps: QuizSteps | null, map: QuizMap | null): QuizPath[] {
  if (!steps || !map) return [];
  const stepBoxes = new Set(Object.values(stepBoxIdFor(steps, map)));
  const start = previewStartBox(steps, map);
  if (!start) return [];
  const paths: QuizPath[] = [];
  const visit = (boxId: string, trail: QuizMapConnection[], boxIds: string[]) => {
    if (!stepBoxes.has(boxId)) {
      const box = map.boxes.find((item) => item.box_id === boxId);
      paths.push({
        connections: [...trail],
        box_ids: [...boxIds],
        end_box_id: boxId,
        end_name: box ? box.box_name : '',
      });
      return;
    }
    for (const connection of outgoingConnections(map, boxId)) {
      if (boxIds.includes(connection.to_box_id)) continue;
      if (trail.length >= MAX_PREVIEW_STEPS) continue;
      visit(connection.to_box_id, [...trail, connection], [...boxIds, connection.to_box_id]);
    }
  };
  visit(start, [], [start]);
  return paths;
}

// ---------------------------------------------------------------------------
// The screen state: open item, mode, device, saved mark, history, publish and
// the preview walk.
// ---------------------------------------------------------------------------

export type QuizState = {
  steps: QuizSteps | null;
  map: QuizMap | null;
  answers: QuizAnswers | null;
  open: QuizOpenItem;
  mode: QuizMode;
  device: QuizDevice;
  draft: QuizDraftInfo;
  history: QuizHistoryEntry[];
  history_open: boolean;
  save_state: SaveState;
  error: string | null;
  notice: string | null;
  publish: PublishState;
  publish_message: string | null;
  preview: PreviewWalkState;
};

export type QuizStateInit = Partial<QuizState> & {
  steps?: QuizSteps | null;
  map?: QuizMap | null;
  draft?: QuizDraftInfo;
  history?: QuizHistoryEntry[];
};

export type QuizAction =
  | { type: 'load'; steps: QuizSteps | null; map?: QuizMap | null; draft?: QuizDraftInfo; history?: QuizHistoryEntry[] }
  | { type: 'set_map'; map: QuizMap | null }
  | { type: 'refresh'; steps: QuizSteps | null; map: QuizMap | null }
  | { type: 'select'; item: QuizOpenItem }
  | { type: 'set_mode'; mode: QuizMode }
  | { type: 'set_device'; device: QuizDevice }
  | { type: 'command_start' }
  | { type: 'command_done'; steps: QuizSteps; open: QuizOpenItem; draft: QuizDraftInfo; history_entry: QuizHistoryEntry | null }
  | { type: 'command_failed'; message: string }
  | { type: 'publish_start' }
  | { type: 'publish_done'; message?: string }
  | { type: 'publish_failed'; message: string }
  | { type: 'set_history_open'; open: boolean }
  | { type: 'set_answers'; answers: QuizAnswers | null }
  | { type: 'preview_choose'; connection: PreviewConnection }
  | { type: 'preview_back' }
  | { type: 'preview_restart' }
  | { type: 'discard'; message?: string | null }
  | { type: 'clear_notice' };

function sortHistory(entries: readonly QuizHistoryEntry[]): QuizHistoryEntry[] {
  return [...entries].sort((left, right) => right.revision - left.revision);
}

export function initialQuizState(init: QuizStateInit = {}): QuizState {
  const steps = init.steps ?? null;
  const map = init.map ?? null;
  const answers = init.answers ?? null;
  const mode: QuizMode = init.mode && MODES.includes(init.mode) ? init.mode : 'edit';
  const device: QuizDevice = init.device && DEVICES.includes(init.device) ? init.device : 'desktop';
  const preview = init.preview ?? initialPreviewWalk(steps, previewMap({ steps, map, answers }));
  return {
    steps,
    map,
    answers,
    open: normalizeOpenItem(steps, init.open),
    mode,
    device,
    draft: init.draft
      ? {
          offered: init.draft.offered,
          placeholder_words: init.draft.placeholder_words ? [...init.draft.placeholder_words] : undefined,
        }
      : {},
    history: init.history ? sortHistory(init.history) : [],
    history_open: init.history_open ?? false,
    save_state: init.save_state ?? 'idle',
    error: init.error ?? null,
    notice: init.notice ?? null,
    publish: init.publish ?? 'idle',
    publish_message: init.publish_message ?? null,
    preview,
  };
}

export function quizReducer(state: QuizState, action: QuizAction): QuizState {
  switch (action.type) {
    case 'load': {
      const steps = action.steps;
      const map = action.map ?? state.map;
      return {
        ...state,
        steps,
        map,
        open: normalizeOpenItem(steps, state.open),
        draft: action.draft ? { ...action.draft } : {},
        history: action.history ? sortHistory(action.history) : [],
        preview: initialPreviewWalk(steps, map),
      };
    }
    case 'set_map':
      return {
        ...state,
        map: action.map,
        preview: state.mode === 'preview' && state.preview.path.length === 0
          ? initialPreviewWalk(state.steps, action.map)
          : state.preview,
      };
    // The engine's own steps and map after a change: the open step, the mode and the history stay.
    case 'refresh': {
      const steps = action.steps ?? state.steps;
      const map = action.map ?? state.map;
      let open = state.open;
      if (steps && open.kind === 'step' && !openItemExists(steps, open)) {
        // A new step carries a guessed id until the engine names it, so its place is what stays.
        const { step_id } = open;
        const here = steps.steps[state.steps?.steps.findIndex((step) => step.step_id === step_id) ?? -1];
        if (here) open = { kind: 'step', step_id: here.step_id };
      }
      const next = { ...state, steps, map, open: normalizeOpenItem(steps, open) };
      return { ...next, preview: initialPreviewWalk(steps, previewMap(next)) };
    }
    case 'select':
      if (!openItemExists(state.steps, action.item)) return state;
      return { ...state, open: action.item, mode: state.mode === 'map' ? 'edit' : state.mode };
    case 'set_mode':
      if (!MODES.includes(action.mode)) return state;
      return {
        ...state,
        mode: action.mode,
        preview:
          action.mode === 'preview' && state.mode !== 'preview'
            ? initialPreviewWalk(state.steps, previewMap(state))
            : state.preview,
      };
    case 'set_device':
      return DEVICES.includes(action.device) ? { ...state, device: action.device } : state;
    case 'command_start':
      return { ...state, save_state: 'saving', error: null, notice: null };
    case 'command_done': {
      const history = action.history_entry
        ? sortHistory([action.history_entry, ...state.history.filter((entry) => entry.revision !== action.history_entry!.revision)])
        : state.history;
      return {
        ...state,
        steps: action.steps,
        open: normalizeOpenItem(action.steps, action.open),
        draft: { ...action.draft },
        history,
        save_state: 'saved',
        error: null,
        notice: null,
        preview: initialPreviewWalk(action.steps, previewMap({ ...state, steps: action.steps })),
      };
    }
    case 'command_failed':
      return { ...state, save_state: 'refused', error: action.message };
    case 'publish_start':
      return { ...state, publish: 'asking', publish_message: null };
    case 'publish_done':
      return { ...state, publish: 'waiting', publish_message: action.message ?? WAITING_FOR_YES_LABEL };
    case 'publish_failed':
      return { ...state, publish: 'error', publish_message: action.message };
    case 'set_history_open':
      return { ...state, history_open: action.open };
    case 'set_answers': {
      const next = { ...state, answers: action.answers };
      return { ...next, preview: initialPreviewWalk(next.steps, previewMap(next)) };
    }
    case 'preview_choose':
      return {
        ...state,
        preview: previewChoose(state.preview, action.connection, state.steps, previewMap(state)),
      };
    case 'preview_back':
      return { ...state, preview: previewBack(state.preview) };
    case 'preview_restart':
      return { ...state, preview: initialPreviewWalk(state.steps, previewMap(state)) };
    case 'discard':
      return {
        ...state,
        notice: action.message === null ? null : action.message ?? DISCARDED_NOTE,
        error: null,
        save_state: state.save_state === 'refused' ? 'idle' : state.save_state,
      };
    case 'clear_notice':
      return { ...state, notice: null };
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Links and the small screen helpers.
// ---------------------------------------------------------------------------

export function safeInternalHref(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  if (value.startsWith('//') || value.includes('\\') || value.includes('..')) return null;
  return value;
}

export function safeHttpsUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}
