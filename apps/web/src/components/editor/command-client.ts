// ICC-3 — the editor host's one door to the F95 engine dispatcher.
//
// The /p host hands this runner to EditorFrame and to the F81/F82/F83 parts.
// Each command becomes one POST to the F95 command route (engine/api/command.py
// mounted as /api/command); the route adds the company from the signed-in
// session and runs the command as a light job. No company id is ever sent from
// the browser. Answers are passed back unchanged so the parts' own parsers show
// the engine's revisions and refusals.

import { apiFetch } from '../../lib/auth/client';
import { blockMapSchema, type BlockMap } from '../../lib/contract';
import { pageVersionParts } from '../../lib/editor-records';

export const EDITOR_COMMAND_ROUTE = '/api/command';
// Tells the conversation beside the page to read the waiting asks again.
export const APPROVAL_ASKED_EVENT = 'fs:approval-asked';

export type EditorCommandRunner = (command: unknown) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// F64 app commands name a command and its input; F81/F80 commands name an
// action and its inputs. Both leave as the engine's Command shape.
export function toEngineCommand(command: unknown): Record<string, unknown> | null {
  if (!isRecord(command)) return null;
  if (typeof command.action === 'string' && command.action.length > 0) {
    const out: Record<string, unknown> = { ...command };
    if (!isRecord(out.inputs)) out.inputs = {};
    delete out.client_id;
    delete out.company_id;
    return out;
  }
  if (typeof command.name === 'string' && command.name.length > 0) {
    const out: Record<string, unknown> = {
      action: command.name,
      inputs: isRecord(command.input) ? command.input : {},
    };
    if (typeof command.run_id === 'string') out.run_id = command.run_id;
    if (typeof command.origin === 'string' || isRecord(command.origin)) out.origin = command.origin;
    return out;
  }
  return null;
}

export function makeEditorCommandRunner(
  options: { route?: string; fetchImpl?: typeof fetch } = {},
): EditorCommandRunner {
  const route = options.route ?? EDITOR_COMMAND_ROUTE;
  const fetcher = options.fetchImpl ?? apiFetch;
  return async (command: unknown): Promise<unknown> => {
    const wire = toEngineCommand(command);
    if (!wire) {
      return { ok: false, state: 'failed', message: 'That command cannot be sent to the page engine.' };
    }
    let response: Response;
    try {
      response = await fetcher(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ command: wire }),
      });
    } catch {
      return {
        ok: false,
        state: 'failed',
        message: 'The page engine could not be reached right now.',
      };
    }
    let answer: unknown = null;
    try {
      answer = await response.json();
    } catch {
      answer = null;
    }
    if (wire.action === 'approval.ask' && typeof window !== 'undefined') {
      window.dispatchEvent?.(new Event(APPROVAL_ASKED_EVENT));
    }
    if (isRecord(answer)) {
      if (!response.ok && answer.ok === undefined) return { ...answer, ok: false };
      return answer;
    }
    if (!response.ok) {
      return {
        ok: false,
        state: 'failed',
        message:
          response.status === 401 || response.status === 403
            ? 'Sign in again to edit this page.'
            : 'The page engine refused that change.',
      };
    }
    return { ok: false, state: 'failed', message: 'The page engine did not answer.' };
  };
}

// The stored records behind the swap window and the page chooser. A failed read
// throws; the part that asked says so or shows the plain stored name.
async function readRecords(query: string): Promise<Record<string, unknown>> {
  const response = await apiFetch(`/api/records?${query}`);
  if (!response.ok) throw new Error('The records are not available right now.');
  return (await response.json()) as Record<string, unknown>;
}

export async function loadEditorPictures(): Promise<readonly unknown[]> {
  const { pictures } = await readRecords('kind=media');
  return Array.isArray(pictures) ? pictures : [];
}

export async function loadVersionRecords(page_ref: string): Promise<unknown> {
  if (!pageVersionParts(page_ref)) return null; // a quiz step has no Version B
  return readRecords(`kind=versions&page=${encodeURIComponent(page_ref)}`);
}

// The F67 block map for one revision; refreshed whenever the shown revision changes.
export function blockMapCommand(
  page_ref: string,
  revision: number,
): { name: 'page.block_map'; input: { page: string; revision: number } } {
  return { name: 'page.block_map', input: { page: page_ref, revision } };
}

export function blockMapFromAnswer(
  answer: unknown,
  expected: { page?: string; revision?: number } = {},
): BlockMap | null {
  const queue: unknown[] = [answer];
  const seen = new Set<object>();
  for (let depth = 0; depth < 8 && queue.length > 0; depth += 1) {
    const next = queue.shift();
    if (Array.isArray(next)) {
      for (const item of next) queue.push(item);
      continue;
    }
    if (!isRecord(next) || seen.has(next)) continue;
    seen.add(next);
    const parsed = blockMapSchema.safeParse(next);
    if (
      parsed.success &&
      (expected.page === undefined || parsed.data.page === expected.page) &&
      (expected.revision === undefined || parsed.data.revision === expected.revision)
    ) {
      return parsed.data;
    }
    for (const key of ['result', 'details', 'payload', 'data', 'content', 'block_map', 'blockMap']) {
      if (key in next) queue.push(next[key]);
    }
  }
  return null;
}

export async function loadEditorBlockMap(
  run_command: EditorCommandRunner | undefined,
  page_ref: string,
  revision: number,
): Promise<BlockMap | null> {
  if (typeof run_command !== 'function') return null;
  let answer: unknown;
  try {
    answer = await run_command(blockMapCommand(page_ref, revision));
  } catch {
    return null;
  }
  return blockMapFromAnswer(answer, { page: page_ref, revision });
}

const READ_ONLY_PAGE_ACTIONS = new Set(['page.block_map', 'page.history', 'page.versions']);

// A page write returns a new revision, so the block map may have moved; the host
// reloads it after the engine accepts one.
export function commandChangesBlockMap(command: unknown): boolean {
  if (!isRecord(command)) return false;
  const action = typeof command.action === 'string' ? command.action : typeof command.name === 'string' ? command.name : '';
  return action.startsWith('page.') && !READ_ONLY_PAGE_ACTIONS.has(action);
}

const REFUSED_STATES = new Set(['refused', 'failed', 'blocked', 'cancelled', 'canceled', 'error', 'unknown']);
const DONE_STATES = new Set(['done', 'saved', 'accepted', 'complete', 'completed', 'ok']);

export function commandAnswerAccepted(answer: unknown): boolean {
  if (!isRecord(answer)) return false;
  const inner = isRecord(answer.result) ? answer.result : null;
  const outerState = typeof answer.state === 'string' ? answer.state.toLowerCase() : typeof answer.status === 'string' ? answer.status.toLowerCase() : null;
  const innerState = inner && typeof inner.state === 'string' ? inner.state.toLowerCase() : null;
  const refused =
    answer.ok === false ||
    inner?.ok === false ||
    (outerState !== null && REFUSED_STATES.has(outerState)) ||
    (innerState !== null && REFUSED_STATES.has(innerState)) ||
    hasError(answer) ||
    hasError(inner);
  if (refused) return false;
  return (
    answer.ok === true ||
    inner?.ok === true ||
    (outerState !== null && DONE_STATES.has(outerState)) ||
    (innerState !== null && DONE_STATES.has(innerState)) ||
    isRecord(answer.details) ||
    inner !== null
  );
}

function hasError(record: Record<string, unknown> | null): boolean {
  if (!record || !('error' in record)) return false;
  const value = record.error;
  if (value === null || value === undefined || value === false) return false;
  return value === true || (typeof value === 'string' && value.trim().length > 0);
}
