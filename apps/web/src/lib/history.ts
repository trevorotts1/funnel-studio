// F83 — versions, experiments, history, undo and redo (S6).
//
// Four parts of the editor's top bar read and move along the page's chain of
// revisions. All of it is the engine's (F69): page.history, page.versions,
// page.undo_revision, page.redo_revision and page.restore_revision, built
// against F64's app command contract and sent through the host's run_command.
// The app shows and asks. Nothing here makes a page live, calls a model or
// writes a revision of its own: viewing an older revision only changes what is
// shown; only undo, redo and Restore (after one confirmation) send a write.
//
// Version B's idea, reason and test result come from stored records passed in
// by the host: phase one's version_b record (idea, reason) and decision record
// (verdict, reason), or an experiment record carrying them. A version with no
// stored idea is shown as its stored name alone, never with invented words.

import type { z } from 'zod';
import {
  PAGE_BLOCK_ID,
  appCommandSchema,
  idSchema,
  revisionSchema,
  type AppCommand,
} from './contract';
import { APP_COMMANDS } from './contract/commands';
import {
  historyEntrySchema,
  historyListSchema,
  versionEntrySchema,
  versionsListSchema,
} from './contract/cards';

export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export type HistoryList = z.infer<typeof historyListSchema>;
export type VersionEntry = z.infer<typeof versionEntrySchema>;
export type VersionsList = z.infer<typeof versionsListSchema>;
export type VersionTag = VersionEntry['tag'];

// ---------------------------------------------------------------------------
// The five F69 commands and the words this screen uses
// ---------------------------------------------------------------------------

export const HISTORY_LIST_COMMAND = 'page.history';
export const VERSIONS_LIST_COMMAND = 'page.versions';
export const UNDO_COMMAND = 'page.undo_revision';
export const REDO_COMMAND = 'page.redo_revision';
export const RESTORE_COMMAND = 'page.restore_revision';

// The only commands this piece ever builds or sends. Every one belongs to F69;
// none publishes, approves or changes what is live.
export const F83_COMMAND_NAMES = [
  HISTORY_LIST_COMMAND,
  VERSIONS_LIST_COMMAND,
  UNDO_COMMAND,
  REDO_COMMAND,
  RESTORE_COMMAND,
] as const;
export type F83CommandName = (typeof F83_COMMAND_NAMES)[number];

export const TAG_LABELS: Record<VersionTag, string> = {
  original: 'Original',
  test: 'Test',
  waiting_for_yes: 'Waiting for yes',
};

export const MAKER_LABELS: Record<HistoryEntry['by'], string> = {
  owner_app: 'You',
  owner_chat: 'You (chat)',
  agent: 'Agent',
};

export const SAVING_LABEL = 'Saving';
export const SAVED_DRAFT_LABEL = 'Saved as draft';
export const NOT_SAVED_LABEL = 'Not saved';
export const NOT_SAVED_YET_LABEL = 'Not saved yet';
export const OLDER_VERSION_LABEL = 'an older version';
export const LIVE_LABEL = 'Live';
export const UNDO_LABEL = 'Undo';
export const REDO_LABEL = 'Redo';
export const HISTORY_LABEL = 'History';
export const HISTORY_HEADING = 'History';
export const RESTORE_THIS_LABEL = 'Restore this';
export const RESTORE_CONFIRM_LABEL = 'Restore revision';
export const CANCEL_LABEL = 'Cancel';
export const BACK_TO_CURRENT_LABEL = 'Back to current';
export const CLOSE_HISTORY_LABEL = 'Close history';
export const CURRENT_VERSION_LABEL = 'Current version';
export const VERSION_B_NAME = 'Version B';
export const IDEA_LABEL = 'Idea';
export const REASON_LABEL = 'Reason';
export const TEST_RESULT_LABEL = 'Test result';
export const NEXT_IDEA_LABEL = 'Next idea';
export const HISTORY_LOADING_LABEL = 'Loading history';
export const VERSIONS_LOADING_LABEL = 'Loading versions';
export const NO_HISTORY_LABEL = 'No revisions yet.';
export const NO_VERSIONS_LABEL = 'No versions yet.';
export const HISTORY_LOAD_ERROR = 'The history could not be loaded.';
export const VERSIONS_LOAD_ERROR = 'The versions could not be loaded.';
export const ENGINE_DOWN_MESSAGE = 'The engine could not be reached.';
export const NO_ENGINE_MESSAGE = 'The page engine is not here right now.';
export const ENGINE_REFUSED_MESSAGE = 'The engine refused that action.';
export const INVALID_COMMAND_MESSAGE = 'That history action is not valid.';
export const HISTORY_UNREADABLE_MESSAGE = 'The history answer could not be read.';
export const VERSIONS_UNREADABLE_MESSAGE = 'The versions answer could not be read.';
export const NOT_SAVED_FALLBACK = 'The command was not saved.';

export function restoreQuestion(targetRevision: number): string {
  return `Restore revision ${targetRevision}? A new revision is written; nothing is deleted.`;
}

// ---------------------------------------------------------------------------
// Small guards and normalizers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanLine(value: unknown, max = 300): string | null {
  if (typeof value !== 'string') return null;
  const line = value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > 0 ? line.slice(0, max) : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

function firstString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    if (typeof record[key] === 'string' && (record[key] as string).trim().length > 0) {
      return cleanLine(record[key]);
    }
  }
  return null;
}

// Eval-time contract table check helper (tests compare with APP_COMMANDS).
export function f83CommandSpecs() {
  return F83_COMMAND_NAMES.map((name) => APP_COMMANDS.find((spec) => spec.name === name) ?? null);
}

export function isF83CommandName(name: unknown): name is F83CommandName {
  return typeof name === 'string' && (F83_COMMAND_NAMES as readonly string[]).includes(name);
}

// ---------------------------------------------------------------------------
// F69's read payloads, checked against F64 and kept as stored
// ---------------------------------------------------------------------------

// Every revision once, newest first. A repeated revision keeps the first
// stored record; an unreadable entry refuses the whole payload rather than
// inventing a list.
export function normalizeHistoryList(input: unknown): HistoryList | null {
  if (!isRecord(input)) return null;
  const page = idSchema.safeParse(input.page);
  if (!page.success || !Array.isArray(input.entries)) return null;
  const byRevision = new Map<number, HistoryEntry>();
  for (const raw of input.entries) {
    const parsed = historyEntrySchema.safeParse(raw);
    if (!parsed.success) return null;
    if (!byRevision.has(parsed.data.revision)) byRevision.set(parsed.data.revision, parsed.data);
  }
  const entries = [...byRevision.values()].sort((a, b) => b.revision - a.revision);
  const checked = historyListSchema.safeParse({ page: page.data, entries });
  return checked.success ? checked.data : null;
}

// Every version once, each with exactly one of the three tags.
export function normalizeVersionsList(input: unknown): VersionsList | null {
  if (!isRecord(input)) return null;
  const page = idSchema.safeParse(input.page);
  if (!page.success || !Array.isArray(input.versions)) return null;
  const seen = new Set<string>();
  const versions: VersionEntry[] = [];
  for (const raw of input.versions) {
    const parsed = versionEntrySchema.safeParse(raw);
    if (!parsed.success) return null;
    if (seen.has(parsed.data.version_id)) continue;
    seen.add(parsed.data.version_id);
    versions.push(parsed.data);
  }
  const checked = versionsListSchema.safeParse({ page: page.data, versions });
  return checked.success ? checked.data : null;
}

function answerRecords(answer: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  function add(value: unknown) {
    if (isRecord(value) && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  add(answer);
  if (isRecord(answer)) {
    add(answer.details);
    add(answer.result);
    add(answer.payload);
    add(answer.data);
    add(answer.content);
    if (isRecord(answer.card)) add(answer.card.content);
    if (isRecord(answer.result)) {
      add(answer.result.details);
      add(answer.result.payload);
      add(answer.result.card);
      if (isRecord(answer.result.card)) add(answer.result.card.content);
    }
    if (isRecord(answer.details)) {
      add(answer.details.result);
      if (isRecord(answer.details.result)) add(answer.details.result.details);
    }
  }
  return out;
}

function extractHistoryCandidate(answer: unknown): unknown {
  for (const candidate of answerRecords(answer)) {
    if (Array.isArray(candidate.entries) && 'page' in candidate) return candidate;
  }
  return null;
}

function extractVersionsCandidate(answer: unknown): unknown {
  for (const candidate of answerRecords(answer)) {
    if (Array.isArray(candidate.versions) && 'page' in candidate) return candidate;
  }
  return null;
}

export function historyListFromAnswer(answer: unknown): HistoryList | null {
  return normalizeHistoryList(extractHistoryCandidate(answer));
}

export function versionsListFromAnswer(answer: unknown): VersionsList | null {
  return normalizeVersionsList(extractVersionsCandidate(answer));
}

// ---------------------------------------------------------------------------
// Answers: the engine Result or F95's wrapped route answer
// ---------------------------------------------------------------------------

type UnwrappedAnswer = {
  outer: Record<string, unknown> | null;
  inner: Record<string, unknown> | null;
  details: Record<string, unknown> | null;
  state: string | null;
  message: string | null;
  failure_code: string | null;
  ok_flag: boolean | null;
  saving: boolean;
  refused: boolean;
  done: boolean;
};

const REFUSED_STATES = new Set(['refused', 'failed', 'blocked', 'cancelled', 'canceled', 'error', 'unknown']);
const SAVING_STATES = new Set(['queued', 'running', 'pending', 'submitted', 'saving', 'waiting', 'waiting_on_owner']);
const DONE_STATES = new Set(['done', 'saved', 'accepted', 'complete', 'completed', 'ok']);

function hasErrorField(record: Record<string, unknown> | null): boolean {
  if (!record || !('error' in record)) return false;
  const value = record.error;
  if (value === null || value === undefined || value === false) return false;
  return value === true || (typeof value === 'string' && value.trim().length > 0);
}

function unwrapAnswer(answer: unknown): UnwrappedAnswer {
  if (typeof answer === 'string') {
    const message = cleanLine(answer);
    return {
      outer: null,
      inner: null,
      details: null,
      state: 'refused',
      message,
      failure_code: null,
      ok_flag: false,
      saving: false,
      refused: true,
      done: false,
    };
  }
  if (!isRecord(answer)) {
    return {
      outer: null,
      inner: null,
      details: null,
      state: null,
      message: null,
      failure_code: null,
      ok_flag: null,
      saving: false,
      refused: false,
      done: false,
    };
  }
  const inner = isRecord(answer.result) ? answer.result : null;
  const details = isRecord(answer.details)
    ? answer.details
    : inner && isRecord(inner.details)
      ? inner.details
      : null;
  const state =
    (firstString(answer, ['state', 'status']) ?? firstString(inner, ['state', 'status']))?.toLowerCase() ?? null;
  const okFlag =
    typeof answer.ok === 'boolean'
      ? answer.ok
      : inner && typeof inner.ok === 'boolean'
        ? inner.ok
        : null;
  const message =
    firstString(answer, ['message', 'reason', 'refusal']) ??
    firstString(inner, ['message', 'reason', 'refusal']) ??
    firstString(details, ['message', 'reason']);
  const failureCode =
    firstString(answer, ['failure_code']) ??
    firstString(inner, ['failure_code']) ??
    firstString(details, ['failure_code']);
  const saving =
    (state !== null && SAVING_STATES.has(state)) ||
    answer.queued === true ||
    answer.saving === true ||
    inner?.queued === true ||
    inner?.saving === true;
  const refused =
    answer.ok === false ||
    inner?.ok === false ||
    (state !== null && REFUSED_STATES.has(state)) ||
    hasErrorField(answer) ||
    hasErrorField(inner);
  const done =
    !refused &&
    !saving &&
    ((state !== null && DONE_STATES.has(state)) ||
      okFlag === true ||
      (state === null && (details !== null || inner !== null || 'revision' in answer)));
  return { outer: answer, inner, details, state, message, failure_code: failureCode, ok_flag: okFlag, saving, refused, done };
}

// ---------------------------------------------------------------------------
// Command builders (F64 section 2)
// ---------------------------------------------------------------------------

export type CommandBuild = { ok: true; command: AppCommand } | { ok: false; reason: string };

function buildF83Command(name: F83CommandName, input: Record<string, unknown>): CommandBuild {
  const parsed = appCommandSchema.safeParse({ name, input });
  if (!parsed.success || !isF83CommandName(parsed.data.name)) {
    return { ok: false, reason: INVALID_COMMAND_MESSAGE };
  }
  return { ok: true, command: parsed.data as AppCommand };
}

export function historyCommand(page_ref: string): CommandBuild {
  const page = idSchema.safeParse(page_ref);
  if (!page.success) return { ok: false, reason: 'That page address cannot be read.' };
  return buildF83Command(HISTORY_LIST_COMMAND, { page: page.data });
}

export function versionsCommand(page_ref: string): CommandBuild {
  const page = idSchema.safeParse(page_ref);
  if (!page.success) return { ok: false, reason: 'That page address cannot be read.' };
  return buildF83Command(VERSIONS_LIST_COMMAND, { page: page.data });
}

function pageLevelCommand(name: F83CommandName, page_ref: string, revision: number, extra?: Record<string, unknown>): CommandBuild {
  const page = idSchema.safeParse(page_ref);
  const rev = revisionSchema.safeParse(revision);
  if (!page.success || !rev.success) return { ok: false, reason: 'That page revision is not valid.' };
  return buildF83Command(name, { page: page.data, revision: rev.data, block_id: PAGE_BLOCK_ID, ...extra });
}

export function undoCommand(page_ref: string, revision: number): CommandBuild {
  return pageLevelCommand(UNDO_COMMAND, page_ref, revision);
}

export function redoCommand(page_ref: string, revision: number): CommandBuild {
  return pageLevelCommand(REDO_COMMAND, page_ref, revision);
}

export function restoreCommand(page_ref: string, revision: number, target_revision: number): CommandBuild {
  const target = revisionSchema.safeParse(target_revision);
  if (!target.success) return { ok: false, reason: 'Choose a revision from the history list.' };
  return pageLevelCommand(RESTORE_COMMAND, page_ref, revision, { target_revision: target.data });
}

// The only gate a command from outside passes: one of F69's five commands.
export function validateF83Command(candidate: unknown): CommandBuild {
  if (!isRecord(candidate) || !isF83CommandName(candidate.name)) {
    return { ok: false, reason: INVALID_COMMAND_MESSAGE };
  }
  const parsed = appCommandSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: INVALID_COMMAND_MESSAGE };
  return { ok: true, command: parsed.data as AppCommand };
}

// ---------------------------------------------------------------------------
// Sending: one command per action, never a retry
// ---------------------------------------------------------------------------

export type HistoryCommandRunner = (command: AppCommand) => Promise<unknown> | unknown;

function thrownReason(error: unknown): string {
  return cleanLine(error instanceof Error ? error.message : '') ?? ENGINE_DOWN_MESSAGE;
}

// ---------------------------------------------------------------------------
// Reading history and versions
// ---------------------------------------------------------------------------

export type ListResult<T> = {
  ok: boolean;
  sent: boolean;
  list: T | null;
  reason: string | null;
  command: AppCommand | null;
};

async function sendList<T>(
  built: CommandBuild,
  run_command: HistoryCommandRunner | undefined,
  extract: (answer: unknown) => T | null,
  unreadable: string,
): Promise<ListResult<T>> {
  if (!built.ok) return { ok: false, sent: false, list: null, reason: built.reason, command: null };
  if (typeof run_command !== 'function') {
    return { ok: false, sent: false, list: null, reason: NO_ENGINE_MESSAGE, command: built.command };
  }
  let answer: unknown;
  try {
    answer = await run_command(built.command);
  } catch (error) {
    return { ok: false, sent: true, list: null, reason: thrownReason(error), command: built.command };
  }
  const unwrapped = unwrapAnswer(answer);
  if (unwrapped.refused) {
    return { ok: false, sent: true, list: null, reason: unwrapped.message ?? ENGINE_REFUSED_MESSAGE, command: built.command };
  }
  const list = extract(answer);
  if (!list) {
    return { ok: false, sent: true, list: null, reason: unwrapped.message ?? unreadable, command: built.command };
  }
  return { ok: true, sent: true, list, reason: null, command: built.command };
}

export async function sendHistoryList(
  page_ref: string,
  run_command?: HistoryCommandRunner,
): Promise<ListResult<HistoryList>> {
  return sendList(historyCommand(page_ref), run_command, historyListFromAnswer, HISTORY_UNREADABLE_MESSAGE);
}

export async function sendVersionsList(
  page_ref: string,
  run_command?: HistoryCommandRunner,
): Promise<ListResult<VersionsList>> {
  return sendList(versionsCommand(page_ref), run_command, versionsListFromAnswer, VERSIONS_UNREADABLE_MESSAGE);
}

// ---------------------------------------------------------------------------
// Writing: undo, redo and restore
// ---------------------------------------------------------------------------

export type WriteOutcome = {
  ok: boolean;
  state: 'done' | 'refused' | 'saving' | 'idle';
  revision: number | null;
  restored_from: number | null;
  message: string | null;
  reason: string | null;
  failure_code: string | null;
  nothing_to_undo: boolean;
  nothing_to_redo: boolean;
};

export type WriteResult = WriteOutcome & {
  sent: boolean;
  command: AppCommand | null;
};

export function writeOutcomeFromAnswer(answer: unknown): WriteOutcome {
  if (answer === null || answer === undefined) {
    return {
      ok: false,
      state: 'refused',
      revision: null,
      restored_from: null,
      message: null,
      reason: 'The engine did not answer.',
      failure_code: null,
      nothing_to_undo: false,
      nothing_to_redo: false,
    };
  }
  const unwrapped = unwrapAnswer(answer);
  const details = unwrapped.details;
  const outer = unwrapped.outer;
  const inner = unwrapped.inner;
  const revision =
    positiveInt(details?.revision) ??
    positiveInt(details?.observed_version) ??
    positiveInt(outer?.revision) ??
    positiveInt(outer?.observed_version) ??
    positiveInt(inner?.revision) ??
    positiveInt(inner?.observed_version);
  const restoredFrom =
    positiveInt(details?.restored_from) ??
    positiveInt(outer?.restored_from) ??
    positiveInt(inner?.restored_from) ??
    positiveInt(outer?.target_revision);
  const message = unwrapped.message;
  const recovery =
    firstString(outer, ['recovery_action']) ??
    firstString(inner, ['recovery_action']) ??
    firstString(details, ['recovery_action']);
  if (unwrapped.refused) {
    const reason = message ?? recovery ?? unwrapped.failure_code ?? ENGINE_REFUSED_MESSAGE;
    const text = `${message ?? ''} ${recovery ?? ''} ${reason}`.toLowerCase();
    return {
      ok: false,
      state: 'refused',
      revision,
      restored_from: restoredFrom,
      message,
      reason,
      failure_code: unwrapped.failure_code,
      nothing_to_undo: text.includes('nothing to undo'),
      nothing_to_redo: text.includes('nothing to redo'),
    };
  }
  if (unwrapped.saving) {
    return {
      ok: false,
      state: 'saving',
      revision,
      restored_from: restoredFrom,
      message: message ?? SAVING_LABEL,
      reason: null,
      failure_code: null,
      nothing_to_undo: false,
      nothing_to_redo: false,
    };
  }
  if (unwrapped.done) {
    return {
      ok: true,
      state: 'done',
      revision,
      restored_from: restoredFrom,
      message,
      reason: null,
      failure_code: null,
      nothing_to_undo: false,
      nothing_to_redo: false,
    };
  }
  return {
    ok: false,
    state: 'refused',
    revision,
    restored_from: restoredFrom,
    message,
    reason: 'The engine did not answer.',
    failure_code: unwrapped.failure_code,
    nothing_to_undo: false,
    nothing_to_redo: false,
  };
}

async function sendWrite(
  built: CommandBuild,
  run_command: HistoryCommandRunner | undefined,
): Promise<WriteResult> {
  const base: WriteOutcome = {
    ok: false,
    state: 'refused',
    revision: null,
    restored_from: null,
    message: null,
    reason: null,
    failure_code: null,
    nothing_to_undo: false,
    nothing_to_redo: false,
  };
  if (!built.ok) return { ...base, reason: built.reason, sent: false, command: null };
  if (typeof run_command !== 'function') {
    return { ...base, reason: NO_ENGINE_MESSAGE, sent: false, command: built.command };
  }
  let answer: unknown;
  try {
    answer = await run_command(built.command);
  } catch (error) {
    return { ...base, reason: thrownReason(error), sent: true, command: built.command };
  }
  return { ...writeOutcomeFromAnswer(answer), sent: true, command: built.command };
}

export async function sendUndo(
  page_ref: string,
  revision: number,
  run_command?: HistoryCommandRunner,
): Promise<WriteResult> {
  return sendWrite(undoCommand(page_ref, revision), run_command);
}

export async function sendRedo(
  page_ref: string,
  revision: number,
  run_command?: HistoryCommandRunner,
): Promise<WriteResult> {
  return sendWrite(redoCommand(page_ref, revision), run_command);
}

export async function sendRestore(
  page_ref: string,
  revision: number,
  target_revision: number,
  run_command?: HistoryCommandRunner,
): Promise<WriteResult> {
  return sendWrite(restoreCommand(page_ref, revision, target_revision), run_command);
}

// ---------------------------------------------------------------------------
// The saved mark: in words, from the command's stored outcome, never a timer
// ---------------------------------------------------------------------------

export type SavedMarkState = 'idle' | 'saving' | 'saved' | 'refused';
export type SavedMarkInfo = { state: SavedMarkState; label: string; reason: string | null };

export function savedMarkForState(state: SavedMarkState, reason?: string | null): SavedMarkInfo {
  if (state === 'saving') return { state, label: SAVING_LABEL, reason: null };
  if (state === 'saved') return { state, label: SAVED_DRAFT_LABEL, reason: null };
  if (state === 'refused') {
    return { state, label: NOT_SAVED_LABEL, reason: cleanLine(reason) ?? NOT_SAVED_FALLBACK };
  }
  return { state: 'idle', label: '', reason: null };
}

export function savedMarkFromOutcome(outcome: unknown): SavedMarkInfo {
  if (outcome === null || outcome === undefined) return savedMarkForState('idle');
  const unwrapped = unwrapAnswer(outcome);
  if (unwrapped.refused) {
    const recovery =
      firstString(unwrapped.outer, ['recovery_action']) ?? firstString(unwrapped.inner, ['recovery_action']);
    return savedMarkForState('refused', unwrapped.message ?? recovery ?? unwrapped.failure_code ?? NOT_SAVED_FALLBACK);
  }
  if (unwrapped.saving) return savedMarkForState('saving');
  if (unwrapped.done) return savedMarkForState('saved');
  return savedMarkForState('refused', 'The command outcome is not known.');
}

export function savedMarkFromOutcomes(outcomes: readonly unknown[] | undefined | null): SavedMarkInfo {
  if (!Array.isArray(outcomes) || outcomes.length === 0) return savedMarkForState('idle');
  return savedMarkFromOutcome(outcomes[0]);
}

// ---------------------------------------------------------------------------
// Undo/redo availability, from stored outcomes or the engine's answer
// ---------------------------------------------------------------------------

export type UndoRedoAvailability = { undo_available: boolean; redo_available: boolean };

export function availabilityAfterOutcome(
  state: UndoRedoAvailability,
  action: F83CommandName | string | null,
  outcome: WriteOutcome,
): UndoRedoAvailability {
  if (outcome.state === 'saving' || outcome.state === 'idle') return state;
  if (outcome.ok) {
    if (action === RESTORE_COMMAND) return { undo_available: true, redo_available: false };
    if (action === UNDO_COMMAND || action === REDO_COMMAND) return { undo_available: true, redo_available: true };
    return { undo_available: true, redo_available: true };
  }
  if (outcome.state === 'refused') {
    if (outcome.nothing_to_undo) return { ...state, undo_available: false };
    if (outcome.nothing_to_redo) return { ...state, redo_available: false };
  }
  return state;
}

function outcomeActionName(outcome: unknown): string | null {
  if (!isRecord(outcome)) return null;
  const direct = firstString(outcome, ['action', 'name']);
  if (direct) return direct;
  for (const key of ['command', 'request', 'payload']) {
    const nested = outcome[key];
    if (isRecord(nested)) {
      const name = firstString(nested, ['name', 'action']);
      if (name) return name;
    }
  }
  if (isRecord(outcome.result)) {
    const inner = firstString(outcome.result, ['action', 'name']);
    if (inner) return inner;
  }
  return null;
}

// Reads stored F69 outcomes oldest to newest and works out whether F69 last
// said there was something to undo or redo. With no stored outcome both start
// available; F69's first refusal turns the matching button off.
export function deriveUndoRedoAvailability(outcomes: readonly unknown[] | unknown): UndoRedoAvailability {
  const list = Array.isArray(outcomes) ? outcomes : outcomes === null || outcomes === undefined ? [] : [outcomes];
  let current: UndoRedoAvailability = { undo_available: true, redo_available: true };
  for (const outcome of list) {
    const action = outcomeActionName(outcome);
    const parsed = writeOutcomeFromAnswer(outcome);
    if (parsed.state === 'idle' || parsed.state === 'saving') continue;
    if (parsed.ok) {
      if (action === RESTORE_COMMAND) current = { undo_available: true, redo_available: false };
      else if (action === UNDO_COMMAND || action === REDO_COMMAND) current = { undo_available: true, redo_available: true };
      else current = { undo_available: true, redo_available: true };
    } else if (parsed.nothing_to_undo) {
      current = { ...current, undo_available: false };
    } else if (parsed.nothing_to_redo) {
      current = { ...current, redo_available: false };
    }
  }
  return current;
}

// ---------------------------------------------------------------------------
// Keyboard: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo
// ---------------------------------------------------------------------------

export type ShortcutEventLike = {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  target?: unknown;
};

export type HistoryShortcut = 'undo' | 'redo';

export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as { tagName?: unknown; isContentEditable?: unknown };
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function historyShortcutFor(event: ShortcutEventLike): HistoryShortcut | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.altKey) return null;
  if (!event.metaKey && !event.ctrlKey) return null;
  if (isEditableTarget(event.target)) return null;
  const key = event.key.toLowerCase();
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && event.ctrlKey && !event.metaKey) return 'redo';
  return null;
}

// The one command a shortcut may send, or null when the button is disabled or
// a write is already on its way.
export function shortcutCommand(
  action: HistoryShortcut,
  state: { busy: EditorHistoryState['busy']; undo_available: boolean; redo_available: boolean },
  page_ref: string,
  revision: number,
): CommandBuild | null {
  if (state.busy !== null) return null;
  if (action === 'undo') return state.undo_available ? undoCommand(page_ref, revision) : null;
  return state.redo_available ? redoCommand(page_ref, revision) : null;
}

// ---------------------------------------------------------------------------
// Version choice and Version B's stored idea, reason and test result
// ---------------------------------------------------------------------------

export type VersionChoice = {
  version_id: string;
  version_name: string;
  tag: VersionTag;
  revision: number;
  live: boolean;
  page_ref: string;
};

// F69 names the two stored versions version_a and version_b; a waiting draft
// is for the page its stored approval names, or else the page it is opened under.
export function versionPageRef(page_ref: string, version: VersionEntry, drafts?: Record<string, string>): string {
  const draft = drafts?.[version.version_id.replace(/^draft:/, '')];
  if (draft) return draft;
  const parts = page_ref.split(':');
  if (parts.length >= 3) {
    const prefix = parts.slice(0, -1).join(':');
    if (version.version_id === 'version_a') return `${prefix}:A`;
    if (version.version_id === 'version_b') return `${prefix}:B`;
  }
  return page_ref;
}

export function versionChoiceFor(
  page_ref: string,
  version: VersionEntry,
  drafts?: Record<string, string>,
): VersionChoice {
  return {
    version_id: version.version_id,
    version_name: version.version_name,
    tag: version.tag,
    revision: version.revision,
    live: version.live,
    page_ref: versionPageRef(page_ref, version, drafts),
  };
}

// Choosing a version: the host loads the version's current revision (the
// revision F69 just gave) through these two callbacks; the chooser itself
// shows the chosen version and sends no command.
export function chooseVersion(
  page_ref: string,
  version: VersionEntry,
  on_choose_version?: (choice: VersionChoice) => void,
  on_load_revision?: (revision: number) => void,
  drafts?: Record<string, string>,
): VersionChoice {
  const choice = versionChoiceFor(page_ref, version, drafts);
  on_choose_version?.(choice);
  on_load_revision?.(choice.revision);
  return choice;
}

// Versions A and B can sit at the same revision number, so the page decides too.
export function openVersionFor(
  list: VersionsList | null,
  revision: number,
  page_ref?: string,
  drafts?: Record<string, string>,
): VersionEntry | null {
  if (!list) return null;
  return (
    list.versions.find(
      (version) =>
        version.revision === revision &&
        (page_ref === undefined || versionPageRef(page_ref, version, drafts) === page_ref),
    ) ?? null
  );
}

export type VersionBSummary = {
  idea: string;
  reason: string | null;
  test_result: string | null;
  next_idea: string | null;
};

export const DECISION_VERDICT_LABELS: Record<string, string> = {
  keep_a: 'Version A won',
  recommend_b: 'Version B won',
  inconclusive: 'No clear winner',
  repair: 'Needs repair',
  wait: 'Waiting',
};

function flattenRecordCandidates(input: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  function visit(value: unknown, depth: number) {
    if (depth > 4) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isRecord(value) || seen.has(value)) return;
    seen.add(value);
    found.push(value);
    for (const key of ['records', 'stored_records', 'experiment', 'version_b_record', 'page_revision', 'decision', 'version_b', 'result', 'details']) {
      if (key in value) visit(value[key], depth + 1);
    }
  }
  visit(input, 0);
  return found;
}

function storedVersionBRecord(candidates: readonly Record<string, unknown>[]): { idea: string; reason: string | null } | null {
  for (const candidate of candidates) {
    const idea = cleanLine(candidate.idea);
    if (!idea) continue;
    if ('verdict' in candidate || 'number_verdict' in candidate || 'decided_at' in candidate) continue;
    const hasRecordField =
      'reason' in candidate ||
      'number_to_move' in candidate ||
      'unchanged' in candidate ||
      'sha256' in candidate ||
      'file' in candidate;
    if (!hasRecordField) continue;
    return { idea, reason: cleanLine(candidate.reason) };
  }
  return null;
}

function storedTestResult(candidates: readonly Record<string, unknown>[]): string | null {
  for (const candidate of candidates) {
    const direct = cleanLine(candidate.test_result);
    if (direct) return direct;
  }
  for (const candidate of candidates) {
    const verdict = cleanLine(candidate.verdict);
    const numbers = isRecord(candidate.number_verdict) ? candidate.number_verdict : null;
    if (!verdict && !numbers) continue;
    let words: string | null = null;
    if (verdict) words = DECISION_VERDICT_LABELS[verdict] ?? verdict;
    else if (numbers) {
      if (numbers.winner === 'B') words = DECISION_VERDICT_LABELS.recommend_b;
      else if (numbers.winner === 'A') words = DECISION_VERDICT_LABELS.keep_a;
      else if (numbers.winner === null) words = DECISION_VERDICT_LABELS.inconclusive;
    }
    const decisionReason = cleanLine(candidate.reason);
    if (!words && !decisionReason) continue;
    if (words && decisionReason) return `${words} — ${decisionReason}`;
    return words ?? decisionReason;
  }
  return null;
}

// Reads phase one's stored records only. Returns null when no stored idea is
// present, so the caller shows the plain stored name ("Version B") and invents
// nothing. Stored fields:
//   version_b record: idea, reason (D15's version-b.json / page_revision.version_b)
//   decision record: verdict, reason (F44's finished decision) or test_result
//   next_idea: the learning ledger's next pick, when the caller supplies it
export function versionBSummaryFromRecords(records: unknown): VersionBSummary | null {
  const candidates = flattenRecordCandidates(records);
  const stored = storedVersionBRecord(candidates);
  if (!stored) return null;
  let nextIdea: string | null = null;
  for (const candidate of candidates) {
    const candidateNext = cleanLine(candidate.next_idea) ?? cleanLine(candidate.next_idea_code);
    if (candidateNext) {
      nextIdea = candidateNext;
      break;
    }
  }
  return {
    idea: stored.idea,
    reason: stored.reason,
    test_result: storedTestResult(candidates),
    next_idea: nextIdea,
  };
}

// ---------------------------------------------------------------------------
// The editor-history state machine (undo, redo, history panel and restore)
// ---------------------------------------------------------------------------

export type HistoryLoadStatus = 'idle' | 'loading' | 'ready' | 'error';
export type HistoryWriteAction = 'undo' | 'redo' | 'restore';

export type EditorHistoryState = {
  revision: number;
  history: HistoryList | null;
  history_status: HistoryLoadStatus;
  history_error: string | null;
  panel_open: boolean;
  busy: HistoryWriteAction | null;
  viewing_revision: number | null;
  confirm_restore: number | null;
  undo_available: boolean;
  redo_available: boolean;
  error: string | null;
  notice: string | null;
};

export type EditorHistoryAction =
  | { type: 'set_revision'; revision: number }
  | { type: 'open_panel' }
  | { type: 'close_panel' }
  | { type: 'history_loading' }
  | { type: 'history_loaded'; history: HistoryList }
  | { type: 'history_error'; message: string }
  | { type: 'write_start'; action: HistoryWriteAction }
  | { type: 'write_done'; action: HistoryWriteAction; result: WriteOutcome }
  | { type: 'write_refused'; action: HistoryWriteAction; result: WriteOutcome }
  | { type: 'restore_confirm_request'; revision: number }
  | { type: 'restore_cancel' }
  | { type: 'view_revision'; revision: number }
  | { type: 'return_current' }
  | { type: 'clear_feedback' };

export type EditorHistoryInit = {
  revision: number;
  history?: HistoryList | null;
  history_given?: boolean;
  panel_open?: boolean;
  viewing_revision?: number | null;
  confirm_restore?: number | null;
  undo_available?: boolean;
  redo_available?: boolean;
};

export function initialEditorHistoryState(input: EditorHistoryInit): EditorHistoryState {
  const historyGiven = input.history_given === true || input.history !== undefined;
  return {
    revision: input.revision,
    history: input.history ?? null,
    history_status: historyGiven ? 'ready' : 'idle',
    history_error: null,
    panel_open: input.panel_open === true,
    busy: null,
    viewing_revision: input.viewing_revision ?? null,
    confirm_restore: input.confirm_restore ?? null,
    undo_available: input.undo_available ?? true,
    redo_available: input.redo_available ?? true,
    error: null,
    notice: null,
  };
}

export function editorHistoryReducer(state: EditorHistoryState, action: EditorHistoryAction): EditorHistoryState {
  switch (action.type) {
    case 'set_revision':
      if (!positiveInt(action.revision) || action.revision === state.revision) return state;
      // A change made elsewhere: F69's old "nothing to undo" and the older
      // revision being viewed belong to the revision before it.
      return {
        ...state,
        revision: action.revision,
        viewing_revision: null,
        undo_available: true,
        redo_available: true,
      };
    case 'open_panel':
      return { ...state, panel_open: true };
    case 'close_panel':
      return { ...state, panel_open: false, confirm_restore: null };
    case 'history_loading':
      return { ...state, history_status: 'loading', history_error: null };
    case 'history_loaded':
      return { ...state, history: action.history, history_status: 'ready', history_error: null };
    case 'history_error':
      return { ...state, history_status: 'error', history_error: action.message };
    case 'write_start':
      if (state.busy !== null) return state;
      return { ...state, busy: action.action, error: null, notice: null };
    case 'write_done': {
      const nextRevision = action.result.revision ?? state.revision;
      const availability = availabilityAfterOutcome(
        { undo_available: state.undo_available, redo_available: state.redo_available },
        action.action === 'undo' ? UNDO_COMMAND : action.action === 'redo' ? REDO_COMMAND : RESTORE_COMMAND,
        action.result,
      );
      return {
        ...state,
        revision: nextRevision,
        busy: null,
        error: null,
        notice: action.result.message,
        viewing_revision: null,
        confirm_restore: null,
        undo_available: availability.undo_available,
        redo_available: availability.redo_available,
      };
    }
    case 'write_refused': {
      if (action.result.state === 'saving') {
        return { ...state, busy: null, error: null, notice: action.result.message ?? SAVING_LABEL };
      }
      const availability = availabilityAfterOutcome(
        { undo_available: state.undo_available, redo_available: state.redo_available },
        action.action === 'undo' ? UNDO_COMMAND : action.action === 'redo' ? REDO_COMMAND : RESTORE_COMMAND,
        action.result,
      );
      return {
        ...state,
        busy: null,
        notice: null,
        error: action.result.reason ?? ENGINE_REFUSED_MESSAGE,
        confirm_restore: null,
        undo_available: availability.undo_available,
        redo_available: availability.redo_available,
      };
    }
    case 'restore_confirm_request':
      if (state.busy !== null) return state;
      return { ...state, confirm_restore: action.revision, error: null, notice: null };
    case 'restore_cancel':
      return state.confirm_restore === null ? state : { ...state, confirm_restore: null };
    case 'view_revision':
      // Viewing an old revision changes what is shown; nothing is written.
      return { ...state, viewing_revision: action.revision };
    case 'return_current':
      return { ...state, viewing_revision: null };
    case 'clear_feedback':
      return { ...state, error: null, notice: null };
    default:
      return state;
  }
}

// The one confirmed Restore. Without a stored confirmation request nothing is
// sent; with one, exactly one page.restore_revision command goes out.
export async function confirmRestoreFromState(
  state: Pick<EditorHistoryState, 'confirm_restore' | 'revision' | 'busy'>,
  page_ref: string,
  run_command?: HistoryCommandRunner,
): Promise<WriteResult | null> {
  if (state.confirm_restore === null || state.busy !== null) return null;
  return sendRestore(page_ref, state.revision, state.confirm_restore, run_command);
}

// ---------------------------------------------------------------------------
// The page-chooser state machine
// ---------------------------------------------------------------------------

export type VersionsLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export type PageChooserState = {
  versions: VersionsList | null;
  status: VersionsLoadStatus;
  error: string | null;
  open: boolean;
  chosen: VersionChoice | null;
  version_b_records: unknown;
};

export type PageChooserInit = {
  versions?: VersionsList | null;
  versions_given?: boolean;
  open?: boolean;
  chosen?: VersionChoice | null;
  version_b_records?: unknown;
};

export type PageChooserAction =
  | { type: 'versions_loading' }
  | { type: 'versions_loaded'; versions: VersionsList }
  | { type: 'versions_error'; message: string }
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'choose'; choice: VersionChoice }
  | { type: 'version_b_loaded'; records: unknown }
  | { type: 'clear_chosen' };

export function initialPageChooserState(input: PageChooserInit): PageChooserState {
  const given = input.versions_given === true || input.versions !== undefined;
  return {
    versions: input.versions ?? null,
    status: given ? 'ready' : 'idle',
    error: null,
    open: input.open === true,
    chosen: input.chosen ?? null,
    version_b_records: input.version_b_records ?? null,
  };
}

export function pageChooserReducer(state: PageChooserState, action: PageChooserAction): PageChooserState {
  switch (action.type) {
    case 'versions_loading':
      return { ...state, status: 'loading', error: null };
    case 'versions_loaded':
      return { ...state, versions: action.versions, status: 'ready', error: null };
    case 'versions_error':
      return { ...state, status: 'error', error: action.message };
    case 'open':
      return { ...state, open: true };
    case 'close':
      return { ...state, open: false };
    case 'choose':
      return { ...state, open: false, chosen: action.choice };
    case 'version_b_loaded':
      return { ...state, version_b_records: action.records };
    case 'clear_chosen':
      return state.chosen === null ? state : { ...state, chosen: null };
    default:
      return state;
  }
}
