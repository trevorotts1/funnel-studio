import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PAGE_BLOCK_ID,
  appCommandSchema,
  historyListSchema,
  versionsListSchema,
  type AppCommand,
} from '../../src/lib/contract';
import { APP_COMMANDS } from '../../src/lib/contract/commands';
import {
  DECISION_VERDICT_LABELS,
  F83_COMMAND_NAMES,
  HISTORY_LIST_COMMAND,
  HISTORY_LOAD_ERROR,
  LIVE_LABEL,
  MAKER_LABELS,
  NOT_SAVED_LABEL,
  NOT_SAVED_YET_LABEL,
  OLDER_VERSION_LABEL,
  REDO_COMMAND,
  REDO_LABEL,
  RESTORE_COMMAND,
  SAVED_DRAFT_LABEL,
  SAVING_LABEL,
  TAG_LABELS,
  UNDO_COMMAND,
  UNDO_LABEL,
  VERSIONS_LIST_COMMAND,
  availabilityAfterOutcome,
  chooseVersion,
  confirmRestoreFromState,
  deriveUndoRedoAvailability,
  editorHistoryReducer,
  f83CommandSpecs,
  historyCommand,
  historyListFromAnswer,
  historyShortcutFor,
  initialEditorHistoryState,
  initialPageChooserState,
  isF83CommandName,
  normalizeHistoryList,
  normalizeVersionsList,
  openVersionFor,
  pageChooserReducer,
  redoCommand,
  restoreCommand,
  restoreQuestion,
  savedMarkFromOutcome,
  savedMarkFromOutcomes,
  sendHistoryList,
  sendRedo,
  sendRestore,
  sendUndo,
  sendVersionsList,
  shortcutCommand,
  undoCommand,
  validateF83Command,
  versionBSummaryFromRecords,
  versionChoiceFor,
  versionsCommand,
  versionsListFromAnswer,
  writeOutcomeFromAnswer,
  type HistoryCommandRunner,
  type HistoryList,
  type VersionChoice,
  type VersionsList,
} from '../../src/lib/history';
import {
  HISTORY_CSS,
  HistoryControls,
  OlderVersionMark,
  PageChooser,
  SavedMark,
} from '../../src/components/history';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const fixturesDir = join(webRoot, 'tests/fixtures');
const historyFixture = JSON.parse(readFileSync(join(fixturesDir, 'history-list.json'), 'utf8')) as HistoryList;
const versionsFixture = JSON.parse(readFileSync(join(fixturesDir, 'versions-list.json'), 'utf8')) as VersionsList;

const PAGE = 'run-a:solo:A';

function render(component: ComponentType<any>, props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(component, props));
}

function recordingRunner(respond: (command: AppCommand) => unknown) {
  const calls: AppCommand[] = [];
  const runner: HistoryCommandRunner = async (command) => {
    calls.push(command);
    return respond(command);
  };
  return { calls, runner };
}

const VERSION_B_RECORD = {
  idea: 'B3',
  reason: 'A clearer opening claim should lift sign-ups',
  number_to_move: 'sign_ups',
  unchanged: ['the look', 'the form', 'every picture'],
  file: 'runs/run-a/solo/version-b.json',
  sha256: '0'.repeat(64),
};

const DECISION_RECORD = {
  decision_id: 'decision-1',
  verdict: 'recommend_b',
  reason: 'The recorded verdict is recommend_b.',
  number_verdict: { winner: 'B', difference_points: 6.0, z: 3.34 },
  decided_at: '2026-12-22T14:30:00Z',
};

// ---------------------------------------------------------------------------
// F83 commands: only F69's five, built against F64's app-command contract.
// ---------------------------------------------------------------------------

test('F83 commands: the five F69 commands build and validate against the app contract', () => {
  assert.deepEqual([...F83_COMMAND_NAMES], [
    'page.history',
    'page.versions',
    'page.undo_revision',
    'page.redo_revision',
    'page.restore_revision',
  ]);

  const specs = f83CommandSpecs();
  for (const spec of specs) {
    assert.ok(spec, 'the command is in APP_COMMANDS');
    assert.equal(spec!.piece, 'F69');
    assert.equal(spec!.needs_model, false);
  }
  const byName = Object.fromEntries(specs.map((spec) => [spec!.name, spec!]));
  assert.equal(byName['page.history'].changes_page, false);
  assert.equal(byName['page.history'].reads_only, true);
  assert.equal(byName['page.versions'].changes_page, false);
  assert.equal(byName['page.versions'].reads_only, true);
  for (const name of ['page.undo_revision', 'page.redo_revision', 'page.restore_revision']) {
    assert.equal(byName[name].changes_page, true);
    assert.equal(byName[name].reads_only, false);
  }

  const h = historyCommand(PAGE);
  assert.equal(h.ok, true);
  if (h.ok) assert.deepEqual(h.command, { name: HISTORY_LIST_COMMAND, input: { page: PAGE } });
  const v = versionsCommand(PAGE);
  assert.equal(v.ok, true);
  if (v.ok) assert.deepEqual(v.command, { name: VERSIONS_LIST_COMMAND, input: { page: PAGE } });

  const u = undoCommand(PAGE, 3);
  assert.equal(u.ok, true);
  if (u.ok) {
    assert.deepEqual(u.command, { name: UNDO_COMMAND, input: { page: PAGE, revision: 3, block_id: PAGE_BLOCK_ID } });
    assert.ok(appCommandSchema.safeParse(u.command).success);
  }
  const r = redoCommand(PAGE, 3);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.command, { name: REDO_COMMAND, input: { page: PAGE, revision: 3, block_id: PAGE_BLOCK_ID } });

  const restore = restoreCommand(PAGE, 3, 1);
  assert.equal(restore.ok, true);
  if (restore.ok) {
    assert.deepEqual(restore.command, {
      name: RESTORE_COMMAND,
      input: { page: PAGE, revision: 3, block_id: PAGE_BLOCK_ID, target_revision: 1 },
    });
    assert.ok(appCommandSchema.safeParse(restore.command).success);
  }

  assert.equal(historyCommand('not a page').ok, false);
  assert.equal(undoCommand(PAGE, 0).ok, false);
  assert.equal(restoreCommand(PAGE, 3, 0).ok, false);

  assert.equal(isF83CommandName('page.history'), true);
  assert.equal(isF83CommandName('approval.ask'), false);
  for (const bad of [
    { name: 'approval.ask', input: {} },
    { name: 'page.publish', input: { page: PAGE } },
    { name: 'page.undo_revision', input: { page: PAGE, revision: 3, block_id: 'block_1' } },
    { name: 'page.restore_revision', input: { page: PAGE, revision: 3, block_id: 'page' } },
  ]) {
    assert.equal(validateF83Command(bad).ok, false);
  }
});

// ---------------------------------------------------------------------------
// F83-A1 — every version from F69, one tag each, choosing loads its revision.
// ---------------------------------------------------------------------------

test('F83-A1: the chooser lists every F69 version with one tag and choosing one loads its current revision', async () => {
  const list = normalizeVersionsList(versionsFixture);
  assert.ok(list);
  assert.equal(list!.versions.length, 3);
  assert.deepEqual(list!.versions.map((entry) => TAG_LABELS[entry.tag]), ['Original', 'Test', 'Waiting for yes']);
  assert.ok(versionsListSchema.safeParse(list).success);

  // An unknown tag is refused rather than guessed.
  assert.equal(
    normalizeVersionsList({
      page: PAGE,
      versions: [{ ...versionsFixture.versions[0], tag: 'control' }],
    }),
    null,
  );
  // Repeated version ids are listed once.
  const repeated = normalizeVersionsList({ page: PAGE, versions: [versionsFixture.versions[0], versionsFixture.versions[0]] });
  assert.equal(repeated?.versions.length, 1);

  // F69's Result details and wrapped route answers carry the same list.
  assert.deepEqual(versionsListFromAnswer({ state: 'done', details: versionsFixture }), list);
  assert.deepEqual(versionsListFromAnswer({ ok: true, details: versionsFixture }), list);
  assert.deepEqual(versionsListFromAnswer({ result: { state: 'done', details: versionsFixture } }), list);
  assert.deepEqual(versionsListFromAnswer({ card: { content: versionsFixture } }), list);
  assert.equal(versionsListFromAnswer({ ok: false, message: 'refused' }), null);

  const { calls, runner } = recordingRunner(() => ({ state: 'done', details: versionsFixture }));
  const sent = await sendVersionsList(PAGE, runner);
  assert.equal(sent.ok, true);
  assert.deepEqual(sent.list, list);
  assert.deepEqual(calls, [{ name: 'page.versions', input: { page: PAGE } }]);
  const noRunner = await sendVersionsList(PAGE);
  assert.equal(noRunner.ok, false);
  assert.equal(noRunner.sent, false);

  const [a, b, c] = list!.versions;
  assert.deepEqual(versionChoiceFor(PAGE, a), {
    version_id: 'version_a',
    version_name: 'Version A',
    tag: 'original',
    revision: 3,
    live: true,
    page_ref: 'run-a:solo:A',
  });
  assert.deepEqual(versionChoiceFor(PAGE, b), {
    version_id: 'version_b',
    version_name: 'Version B',
    tag: 'test',
    revision: 1,
    live: false,
    page_ref: 'run-a:solo:B',
  });
  assert.deepEqual(versionChoiceFor(PAGE, c), {
    version_id: 'version_c',
    version_name: 'Draft for solo owners',
    tag: 'waiting_for_yes',
    revision: 4,
    live: false,
    page_ref: 'run-a:solo:A',
  });
  assert.equal(openVersionFor(list, 3)?.version_id, 'version_a');
  assert.equal(openVersionFor(list, 4)?.version_id, 'version_c');
  assert.equal(openVersionFor(list, 99), null);

  // The open chooser button shows the matching version and tag.
  const closed = render(PageChooser, { page_ref: PAGE, revision: 3, versions: versionsFixture });
  assert.ok(closed.includes('Version A'));
  assert.ok(closed.includes('Original'));
  assert.ok(closed.includes('data-shown-revision="3"'));

  // Opening it lists every version with exactly one of our three tags.
  const open = render(PageChooser, { page_ref: PAGE, revision: 3, versions: versionsFixture, initial_open: true });
  assert.ok(open.includes('role="listbox"'));
  assert.equal((open.match(/class="fs-page-chooser-item"/g) ?? []).length, 3);
  const rows = ['version_a', 'version_b', 'version_c'].map((id, index, ids) => {
    const start = open.indexOf(`data-version-id="${id}"`);
    const end = index + 1 < ids.length ? open.indexOf(`data-version-id="${ids[index + 1]}"`) : open.length;
    return open.slice(start, end);
  });
  assert.ok(rows[0].includes('Version A') && rows[0].includes('>Original<'));
  assert.ok(rows[1].includes('Version B') && rows[1].includes('>Test<'));
  assert.ok(rows[2].includes('Draft for solo owners') && rows[2].includes('>Waiting for yes<'));
  for (const [row, expected] of rows.map((row, i) => [row, ['Original', 'Test', 'Waiting for yes'][i]] as const)) {
    for (const tag of ['Original', 'Test', 'Waiting for yes']) {
      assert.equal((row.match(new RegExp(`>${tag}<`, 'g')) ?? []).length, tag === expected ? 1 : 0, `${expected} row tag ${tag}`);
    }
  }
  assert.ok(open.includes('Current version'));

  // A revision not in the stored list is a version still being made.
  const unsaved = render(PageChooser, { page_ref: PAGE, revision: 99, versions: versionsFixture });
  assert.ok(unsaved.includes(NOT_SAVED_YET_LABEL));

  // Choosing a version carries that version's current revision to the host.
  const chosen: VersionChoice[] = [];
  const loadedRevisions: number[] = [];
  const choiceB = chooseVersion(PAGE, b, (choice) => chosen.push(choice), (rev) => loadedRevisions.push(rev));
  assert.deepEqual(loadedRevisions, [1], 'choosing Version B loads its current revision');
  assert.deepEqual(chosen, [choiceB]);
  assert.equal(choiceB.page_ref, 'run-a:solo:B');
  const choiceC = chooseVersion(PAGE, c, undefined, (rev) => loadedRevisions.push(rev));
  assert.deepEqual(loadedRevisions, [1, 4], 'choosing the waiting draft loads its current revision');
  assert.equal(choiceC.revision, 4);
  let chooserState = initialPageChooserState({ versions: list, versions_given: true, open: true });
  chooserState = pageChooserReducer(chooserState, { type: 'choose', choice: choiceB });
  assert.equal(chooserState.open, false);
  assert.equal(chooserState.chosen?.revision, 1);
  assert.equal(chooserState.chosen?.page_ref, 'run-a:solo:B');
});

// ---------------------------------------------------------------------------
// F83-A2 — undo and redo: one F69 command each, disabled when nothing to do,
// and working from the keyboard.
// ---------------------------------------------------------------------------

test('F83-A2: undo and redo send one F69 command each, turn off on F69 refusal and work by keyboard', async () => {
  const { calls, runner } = recordingRunner(() => ({
    state: 'done',
    message: 'Undid revision 3; revision 2 is back as revision 4',
    details: { revision: 4, restored_from: 2, message: 'Undid revision 3; revision 2 is back as revision 4' },
  }));
  const undone = await sendUndo(PAGE, 3, runner);
  assert.equal(undone.ok, true);
  assert.equal(undone.sent, true);
  assert.equal(undone.revision, 4);
  assert.equal(undone.restored_from, 2);
  assert.deepEqual(calls, [{ name: UNDO_COMMAND, input: { page: PAGE, revision: 3, block_id: 'page' } }]);

  const redoCalls: unknown[] = [];
  const redone = await sendRedo(PAGE, 4, async (command) => {
    redoCalls.push(command);
    return { state: 'done', details: { revision: 5, restored_from: 3 } };
  });
  assert.equal(redone.ok, true);
  assert.equal(redone.revision, 5);
  assert.deepEqual(redoCalls, [{ name: REDO_COMMAND, input: { page: PAGE, revision: 4, block_id: 'page' } }]);

  // F69's plain refusals say there is nothing to do.
  const noUndo = writeOutcomeFromAnswer({
    state: 'refused',
    failure_code: 'invalid_input',
    message: 'There is nothing to undo.',
  });
  assert.equal(noUndo.ok, false);
  assert.equal(noUndo.nothing_to_undo, true);
  assert.equal(noUndo.nothing_to_redo, false);
  const noRedo = writeOutcomeFromAnswer({
    state: 'refused',
    failure_code: 'invalid_input',
    message: 'There is nothing to redo.',
  });
  assert.equal(noRedo.nothing_to_redo, true);
  assert.equal(noRedo.nothing_to_undo, false);

  assert.deepEqual(deriveUndoRedoAvailability([]), { undo_available: true, redo_available: true });
  assert.deepEqual(
    deriveUndoRedoAvailability([{ action: UNDO_COMMAND, state: 'refused', failure_code: 'invalid_input', message: 'There is nothing to undo.' }]),
    { undo_available: false, redo_available: true },
  );
  assert.deepEqual(
    deriveUndoRedoAvailability([{ action: REDO_COMMAND, state: 'refused', failure_code: 'invalid_input', message: 'There is nothing to redo.' }]),
    { undo_available: true, redo_available: false },
  );
  assert.deepEqual(
    availabilityAfterOutcome({ undo_available: true, redo_available: true }, RESTORE_COMMAND, writeOutcomeFromAnswer({ state: 'done', details: { revision: 4 } })),
    { undo_available: true, redo_available: false },
  );

  // The buttons are greyed when F69's stored outcome said nothing to do, or
  // when the host marks them so.
  const storedHtml = render(HistoryControls, {
    page_ref: PAGE,
    revision: 2,
    stored_outcomes: [
      { action: UNDO_COMMAND, state: 'refused', failure_code: 'invalid_input', message: 'There is nothing to undo.' },
    ],
  });
  assert.match(storedHtml, /aria-label="Undo"[^>]*disabled=""/);
  assert.doesNotMatch(storedHtml, /aria-label="Redo"[^>]*disabled=""/);
  const bothOff = render(HistoryControls, { page_ref: PAGE, revision: 2, can_undo: false, can_redo: false });
  assert.match(bothOff, /aria-label="Undo"[^>]*disabled=""/);
  assert.match(bothOff, /aria-label="Redo"[^>]*disabled=""/);
  assert.ok(storedHtml.includes(UNDO_LABEL) && storedHtml.includes(REDO_LABEL));
  assert.ok(storedHtml.includes('aria-keyshortcuts="Control+Z Meta+Z"'));
  assert.ok(storedHtml.includes('aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"'));

  // The usual keys on Mac and Windows; typing in a field is left alone.
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true }), 'undo');
  assert.equal(historyShortcutFor({ key: 'z', ctrlKey: true }), 'undo');
  assert.equal(historyShortcutFor({ key: 'Z', metaKey: true, shiftKey: true }), 'redo');
  assert.equal(historyShortcutFor({ key: 'z', ctrlKey: true, shiftKey: true }), 'redo');
  assert.equal(historyShortcutFor({ key: 'y', ctrlKey: true }), 'redo');
  assert.equal(historyShortcutFor({ key: 'z' }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, altKey: true }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, target: { tagName: 'INPUT' } }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, target: { tagName: 'TEXTAREA' } }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, target: { tagName: 'SELECT' } }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, target: { isContentEditable: true } }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, defaultPrevented: true }), null);
  assert.equal(historyShortcutFor({ key: 'z', metaKey: true, isComposing: true }), null);

  // A shortcut sends nothing when the button is disabled or a write is busy.
  assert.equal(shortcutCommand('undo', { busy: null, undo_available: false, redo_available: true }, PAGE, 2), null);
  assert.equal(shortcutCommand('undo', { busy: 'redo', undo_available: true, redo_available: true }, PAGE, 2), null);
  const undoShortcut = shortcutCommand('undo', { busy: null, undo_available: true, redo_available: false }, PAGE, 2);
  assert.ok(undoShortcut && undoShortcut.ok);
  if (undoShortcut && undoShortcut.ok) assert.equal(undoShortcut.command.name, UNDO_COMMAND);
  const redoShortcut = shortcutCommand('redo', { busy: null, undo_available: true, redo_available: true }, PAGE, 2);
  assert.ok(redoShortcut && redoShortcut.ok);
  if (redoShortcut && redoShortcut.ok) assert.equal(redoShortcut.command.name, REDO_COMMAND);

  // State after one undo, then a redo F69 refuses; a busy write ignores a second start.
  let state = initialEditorHistoryState({ revision: 3 });
  state = editorHistoryReducer(state, { type: 'write_start', action: 'undo' });
  assert.equal(state.busy, 'undo');
  assert.equal(editorHistoryReducer(state, { type: 'write_start', action: 'redo' }).busy, 'undo');
  state = editorHistoryReducer(state, { type: 'write_done', action: 'undo', result: undone });
  assert.equal(state.revision, 4);
  assert.equal(state.busy, null);
  assert.equal(state.undo_available, true);
  assert.equal(state.redo_available, true);
  state = editorHistoryReducer(state, { type: 'write_start', action: 'redo' });
  state = editorHistoryReducer(state, { type: 'write_refused', action: 'redo', result: noRedo });
  assert.equal(state.redo_available, false);
  assert.equal(state.error, 'There is nothing to redo.');
  assert.equal(state.busy, null);

  // The same revision again changes nothing; a change made elsewhere does.
  assert.equal(editorHistoryReducer(state, { type: 'set_revision', revision: state.revision }), state);
  assert.equal(editorHistoryReducer(state, { type: 'set_revision', revision: 5 }).redo_available, true);
});

// ---------------------------------------------------------------------------
// F83-A3 — history lists every revision once, newest first; viewing changes
// nothing; Restore asks once and writes a new revision.
// ---------------------------------------------------------------------------

test('F83-A3: the panel lists every revision once newest first, viewing changes nothing, Restore asks once and writes a new revision', async () => {
  const list = normalizeHistoryList(historyFixture);
  assert.ok(list);
  assert.deepEqual(list!.entries.map((entry) => entry.revision), [3, 2, 1]);
  assert.ok(historyListSchema.safeParse(list).success);

  // Out of order and repeated revisions still come out once, newest first.
  const messy = normalizeHistoryList({
    page: PAGE,
    entries: [historyFixture.entries[2], historyFixture.entries[0], historyFixture.entries[1], historyFixture.entries[0]],
  });
  assert.deepEqual(messy?.entries.map((entry) => entry.revision), [3, 2, 1]);
  assert.equal(normalizeHistoryList({ page: PAGE, entries: [{ ...historyFixture.entries[0], at: 'yesterday' }] }), null);

  assert.deepEqual(historyListFromAnswer({ state: 'done', details: historyFixture }), list);
  assert.deepEqual(historyListFromAnswer({ ok: true, details: historyFixture }), list);
  assert.deepEqual(historyListFromAnswer({ card: { content: historyFixture } }), list);
  assert.equal(historyListFromAnswer({ ok: false, message: 'refused' }), null);

  const { calls, runner } = recordingRunner(() => ({ state: 'done', details: historyFixture }));
  const sent = await sendHistoryList(PAGE, runner);
  assert.equal(sent.ok, true);
  assert.deepEqual(sent.list, list);
  assert.deepEqual(calls, [{ name: HISTORY_LIST_COMMAND, input: { page: PAGE } }]);

  // Panel drawn from stored records: each revision once, newest first, with
  // its stored time, maker and one-line description.
  const html = render(HistoryControls, {
    page_ref: PAGE,
    revision: 3,
    initial_history: historyFixture,
    initial_panel_open: true,
  });
  assert.ok(html.includes('History'));
  assert.equal((html.match(/class="fs-history-item"/g) ?? []).length, 3);
  const positions = historyFixture.entries.map((entry) => html.indexOf(entry.description));
  assert.ok(positions.every((at) => at >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'newest first');
  for (const entry of historyFixture.entries) {
    assert.equal(html.split(entry.description).length - 1, 1, `revision ${entry.revision} description once`);
    assert.ok(html.includes(entry.at), `revision ${entry.revision} stored time`);
    assert.ok(html.includes(MAKER_LABELS[entry.by]), `revision ${entry.revision} stored maker`);
  }

  // Viewing an old revision changes what is shown only: no command is sent,
  // and the stored list and current revision are untouched.
  let state = initialEditorHistoryState({
    revision: 3,
    history: list,
    history_given: true,
    panel_open: true,
  });
  const viewing = editorHistoryReducer(state, { type: 'view_revision', revision: 2 });
  assert.equal(viewing.viewing_revision, 2);
  assert.equal(viewing.revision, 3);
  assert.deepEqual(viewing.history, state.history);
  assert.equal(viewing.confirm_restore, null);
  assert.equal(viewing.busy, null);
  assert.equal(editorHistoryReducer(viewing, { type: 'return_current' }).viewing_revision, null);

  const viewingHtml = render(HistoryControls, {
    page_ref: PAGE,
    revision: 3,
    initial_history: historyFixture,
    initial_panel_open: true,
    initial_viewing_revision: 2,
  });
  assert.ok(viewingHtml.includes(OLDER_VERSION_LABEL));
  assert.ok(viewingHtml.includes('Back to current'));
  assert.ok(render(OlderVersionMark, { viewing_revision: 2, current_revision: 3 }).includes(OLDER_VERSION_LABEL));
  assert.equal(render(OlderVersionMark, { viewing_revision: 3, current_revision: 3 }), '');

  // Restore asks once: the first press only asks, Cancel sends nothing, and
  // the confirmed press sends exactly one page.restore_revision command.
  state = editorHistoryReducer(state, { type: 'restore_confirm_request', revision: 2 });
  assert.equal(state.confirm_restore, 2);
  const cancelled = editorHistoryReducer(state, { type: 'restore_cancel' });
  assert.equal(cancelled.confirm_restore, null);
  assert.equal(
    await confirmRestoreFromState(cancelled, PAGE, async () => {
      assert.fail('a cancelled restore must send nothing');
    }),
    null,
  );

  const restoreCalls: AppCommand[] = [];
  const restored = await confirmRestoreFromState(state, PAGE, async (command) => {
    restoreCalls.push(command);
    return {
      state: 'done',
      message: 'Restored revision 2 as revision 4',
      details: { revision: 4, restored_from: 2, message: 'Restored revision 2 as revision 4' },
    };
  });
  assert.ok(restored);
  assert.equal(restored!.ok, true);
  assert.equal(restored!.revision, 4);
  assert.equal(restored!.restored_from, 2);
  assert.deepEqual(restoreCalls, [
    {
      name: RESTORE_COMMAND,
      input: { page: PAGE, revision: 3, block_id: 'page', target_revision: 2 },
    },
  ]);

  let after = editorHistoryReducer(state, { type: 'write_start', action: 'restore' });
  after = editorHistoryReducer(after, {
    type: 'write_done',
    action: 'restore',
    result: writeOutcomeFromAnswer({
      state: 'done',
      message: 'Restored revision 2 as revision 4',
      details: { revision: 4, restored_from: 2 },
    }),
  });
  assert.equal(after.revision, 4);
  assert.equal(after.redo_available, false);
  assert.equal(after.confirm_restore, null);
  assert.equal(after.viewing_revision, null);
  assert.equal(after.notice, 'Restored revision 2 as revision 4');

  const confirmHtml = render(HistoryControls, {
    page_ref: PAGE,
    revision: 3,
    initial_history: historyFixture,
    initial_panel_open: true,
    initial_confirm_restore: 2,
  });
  assert.ok(confirmHtml.includes(restoreQuestion(2)));
  assert.ok(confirmHtml.includes('Restore revision'));
  assert.equal(confirmHtml.split('Confirm restore revision 2').length - 1, 1);

  // Reading the history again after a restore returns the new revision from
  // stored records, with every earlier revision still present.
  const updated = {
    page: PAGE,
    entries: [
      { revision: 4, at: '2026-12-22T14:40:00Z', by: 'owner_app', description: 'Restored revision 2 as revision 4' },
      ...historyFixture.entries,
    ],
  };
  const refreshed = await sendHistoryList(PAGE, async () => ({ state: 'done', details: updated }));
  assert.equal(refreshed.ok, true);
  assert.deepEqual(refreshed.list?.entries.map((entry) => entry.revision), [4, 3, 2, 1]);
});

// ---------------------------------------------------------------------------
// F83-A4 — the saved mark in words from the command's stored outcome, never
// from a timer.
// ---------------------------------------------------------------------------

test('F83-A4: the saved mark says Saving, Saved as draft or Not saved from stored outcomes, never a timer', () => {
  assert.deepEqual(savedMarkFromOutcome({ state: 'queued' }), { state: 'saving', label: SAVING_LABEL, reason: null });
  assert.equal(savedMarkFromOutcome({ state: 'running' }).label, SAVING_LABEL);
  assert.equal(savedMarkFromOutcome({ ok: true, state: 'pending' }).label, SAVING_LABEL);
  assert.equal(savedMarkFromOutcome({ state: 'waiting_on_owner' }).label, SAVING_LABEL);

  assert.deepEqual(savedMarkFromOutcome({ state: 'done', message: 'Saved', details: { revision: 4 } }), {
    state: 'saved',
    label: SAVED_DRAFT_LABEL,
    reason: null,
  });
  assert.equal(savedMarkFromOutcome({ ok: true }).label, SAVED_DRAFT_LABEL);
  assert.equal(savedMarkFromOutcome({ result: { state: 'done', message: 'ok' } }).label, SAVED_DRAFT_LABEL);

  assert.deepEqual(
    savedMarkFromOutcome({
      state: 'refused',
      failure_code: 'stale_revision',
      message: 'It has changed since you last saw it.',
    }),
    { state: 'refused', label: NOT_SAVED_LABEL, reason: 'It has changed since you last saw it.' },
  );
  assert.equal(savedMarkFromOutcome({ ok: false, message: 'Nope' }).label, NOT_SAVED_LABEL);
  assert.equal(savedMarkFromOutcome({ state: 'failed', message: 'Failed' }).reason, 'Failed');
  assert.equal(savedMarkFromOutcome({ state: 'unknown' }).state, 'refused');
  assert.equal(savedMarkFromOutcome(null).state, 'idle');
  assert.equal(savedMarkFromOutcome(undefined).state, 'idle');
  assert.equal(savedMarkFromOutcomes([{ state: 'done' }, { state: 'queued' }]).label, SAVED_DRAFT_LABEL);
  assert.equal(savedMarkFromOutcomes([]).state, 'idle');

  const savingHtml = render(SavedMark, { page_ref: PAGE, revision: 3, outcome: { state: 'queued' } });
  assert.ok(savingHtml.includes('>Saving<'));
  assert.ok(savingHtml.includes('data-save-state="saving"'));

  const savedHtml = render(SavedMark, { page_ref: PAGE, revision: 3, outcome: { state: 'done' } });
  assert.ok(savedHtml.includes('>Saved as draft<'));
  assert.ok(savedHtml.includes('data-save-state="saved"'));
  assert.ok(savedHtml.includes('<svg'), 'a tick is drawn beside Saved as draft');

  const refusedHtml = render(SavedMark, {
    page_ref: PAGE,
    revision: 3,
    outcome: { state: 'refused', message: 'It has changed since you last saw it.' },
  });
  assert.ok(refusedHtml.includes('>Not saved<'));
  assert.ok(refusedHtml.includes('It has changed since you last saw it.'));
  assert.ok(refusedHtml.includes('data-save-state="refused"'));

  assert.ok(render(SavedMark, { status: 'saved' }).includes('Saved as draft'));
  assert.equal(render(SavedMark, { status: 'idle' }), '');

  // No timer in the library or the components: the mark never moves by itself.
  const files = [
    join(webRoot, 'src/lib/history.ts'),
    join(webRoot, 'src/components/history/SavedMark.tsx'),
    join(webRoot, 'src/components/history/PageChooser.tsx'),
    join(webRoot, 'src/components/history/HistoryControls.tsx'),
    join(webRoot, 'src/components/history/styles.ts'),
  ];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!/setTimeout|setInterval|requestAnimationFrame/.test(text), `${file} uses no timer`);
  }
});

// ---------------------------------------------------------------------------
// F83-A5 — nothing here makes a page live; a live version is marked live.
// ---------------------------------------------------------------------------

test('F83-A5: nothing here makes a page live and a live version is marked so in the chooser', async () => {
  for (const name of F83_COMMAND_NAMES) {
    assert.ok(!/publish|approve|live/i.test(name), `${name} is not a live action`);
  }
  const built = [
    historyCommand(PAGE),
    versionsCommand(PAGE),
    undoCommand(PAGE, 3),
    redoCommand(PAGE, 3),
    restoreCommand(PAGE, 3, 1),
  ];
  for (const item of built) {
    assert.equal(item.ok, true);
    if (item.ok) {
      assert.ok((F83_COMMAND_NAMES as readonly string[]).includes(item.command.name));
      assert.ok(!('live' in (item.command.input as Record<string, unknown>)));
      assert.ok(appCommandSchema.safeParse(item.command).success);
    }
  }
  for (const bad of ['approval.ask', 'approval.decide', 'page.publish', 'page.publish_now']) {
    assert.equal(validateF83Command({ name: bad, input: {} }).ok, false, bad);
  }
  for (const spec of f83CommandSpecs()) {
    assert.ok(spec && spec.piece === 'F69');
  }
  const specsByName = Object.fromEntries(APP_COMMANDS.map((spec) => [spec.name, spec]));
  assert.equal(specsByName['page.restore_revision'].changes_page, true);
  assert.equal(specsByName['page.undo_revision'].changes_page, true);

  // The live version is marked in words, on its own row only.
  const open = render(PageChooser, {
    page_ref: PAGE,
    revision: 3,
    versions: versionsFixture,
    initial_open: true,
  });
  assert.match(open, /data-version-id="version_a"[^>]*data-live="true"/);
  assert.match(open, /data-version-id="version_b"[^>]*data-live="false"/);
  assert.match(open, /data-version-id="version_c"[^>]*data-live="false"/);
  assert.ok(open.includes(`>${LIVE_LABEL}<`));
  const aRow = open.slice(open.indexOf('data-version-id="version_a"'), open.indexOf('data-version-id="version_b"'));
  assert.ok(aRow.includes(`>${LIVE_LABEL}<`), 'version A is marked live');
  const bRow = open.slice(open.indexOf('data-version-id="version_b"'), open.indexOf('data-version-id="version_c"'));
  assert.ok(!bRow.includes(`>${LIVE_LABEL}<`), 'version B is not live');
  const cRow = open.slice(open.indexOf('data-version-id="version_c"'));
  assert.ok(!cRow.includes(`>${LIVE_LABEL}<`), 'the waiting draft is not live');

  // Opening on the live version shows the mark on the button too; opening on
  // the non-live version does not.
  const onLive = render(PageChooser, { page_ref: PAGE, revision: 3, versions: versionsFixture });
  assert.ok(onLive.includes(`>${LIVE_LABEL}<`));
  const onTest = render(PageChooser, { page_ref: 'run-a:solo:B', revision: 1, versions: versionsFixture });
  assert.ok(!onTest.includes(`>${LIVE_LABEL}<`));

  // Undo, redo and restore touch no live flag; the stored versions list keeps
  // its live marks exactly as F69 returned them.
  const liveBefore = normalizeVersionsList(versionsFixture)!.versions.map((entry) => [entry.version_id, entry.live]);
  const { calls, runner } = recordingRunner((command) => ({
    state: 'done',
    details: {
      revision: command.name === RESTORE_COMMAND ? 4 : command.name === UNDO_COMMAND ? 4 : 5,
      restored_from: 2,
    },
  }));
  await sendUndo(PAGE, 3, runner);
  await sendRedo(PAGE, 4, runner);
  await sendRestore(PAGE, 5, 1, runner);
  assert.deepEqual(calls.map((command) => command.name), [UNDO_COMMAND, REDO_COMMAND, RESTORE_COMMAND]);
  const liveAfter = normalizeVersionsList(versionsFixture)!.versions.map((entry) => [entry.version_id, entry.live]);
  assert.deepEqual(liveAfter, liveBefore);

  const panelHtml = render(HistoryControls, {
    page_ref: PAGE,
    revision: 3,
    initial_history: historyFixture,
    initial_panel_open: true,
  });
  assert.ok(!/publish|go live/i.test(panelHtml));
});

// ---------------------------------------------------------------------------
// F83-A6 — Version B's idea, reason and test result from stored records; no
// stored idea means plain "Version B" and nothing invented.
// ---------------------------------------------------------------------------

test('F83-A6: Version B shows its stored idea, reason and test result; with no stored idea it is plain Version B', () => {
  const experiment = {
    experiment_id: 'experiment-1',
    state: 'verified',
    route: { page_key: 'solo' },
    version_b: VERSION_B_RECORD,
    decision: DECISION_RECORD,
  };
  const fromExperiment = versionBSummaryFromRecords(experiment);
  assert.ok(fromExperiment);
  assert.equal(fromExperiment!.idea, 'B3');
  assert.equal(fromExperiment!.reason, 'A clearer opening claim should lift sign-ups');
  assert.equal(fromExperiment!.test_result, 'Version B won — The recorded verdict is recommend_b.');
  assert.equal(fromExperiment!.next_idea, null);

  const fromRecords = versionBSummaryFromRecords([VERSION_B_RECORD, DECISION_RECORD]);
  assert.deepEqual(fromRecords, fromExperiment);

  const direct = versionBSummaryFromRecords({
    version_b: VERSION_B_RECORD,
    test_result: 'Sign-ups rose by 4 points',
    next_idea: 'B4',
  });
  assert.equal(direct?.test_result, 'Sign-ups rose by 4 points');
  assert.equal(direct?.next_idea, 'B4');

  const byWinner = versionBSummaryFromRecords({
    version_b: VERSION_B_RECORD,
    decision: { number_verdict: { winner: 'A' } },
  });
  assert.equal(byWinner?.test_result, DECISION_VERDICT_LABELS.keep_a);
  const inconclusive = versionBSummaryFromRecords({
    version_b: VERSION_B_RECORD,
    decision: { number_verdict: { winner: null } },
  });
  assert.equal(inconclusive?.test_result, DECISION_VERDICT_LABELS.inconclusive);

  // No stored idea: nothing is invented, not even from a hypothesis line.
  assert.equal(versionBSummaryFromRecords(null), null);
  assert.equal(versionBSummaryFromRecords(undefined), null);
  assert.equal(versionBSummaryFromRecords({ decision: DECISION_RECORD }), null);
  assert.equal(versionBSummaryFromRecords({ version_b: null }), null);
  assert.equal(
    versionBSummaryFromRecords({ experiment_id: 'e1', hypothesis: 'B3 should move sign_ups: a reason' }),
    null,
  );

  // In the chooser, the stored records appear under Version B only.
  const withRecords = render(PageChooser, {
    page_ref: PAGE,
    revision: 3,
    versions: versionsFixture,
    initial_open: true,
    version_b_records: experiment,
  });
  assert.ok(withRecords.includes('Idea: '));
  assert.ok(withRecords.includes('B3'));
  assert.ok(withRecords.includes('Reason: '));
  assert.ok(withRecords.includes('A clearer opening claim should lift sign-ups'));
  assert.ok(withRecords.includes('Test result: '));
  assert.ok(withRecords.includes('Version B won'));
  assert.equal(withRecords.split('Idea: ').length - 1, 1);
  assert.equal(withRecords.split('Reason: ').length - 1, 1);
  assert.equal(withRecords.split('Test result: ').length - 1, 1);

  // No stored idea: plain stored name "Version B", with no invented labels.
  const plain = render(PageChooser, {
    page_ref: PAGE,
    revision: 1,
    versions: versionsFixture,
    initial_open: true,
  });
  assert.ok(plain.includes('Version B'));
  assert.ok(!plain.includes('Idea: '));
  assert.ok(!plain.includes('Reason: '));
  assert.ok(!plain.includes('Test result: '));
  assert.ok(!plain.includes('Next idea: '));
  const withNext = render(PageChooser, {
    page_ref: PAGE,
    revision: 3,
    versions: versionsFixture,
    initial_open: true,
    version_b_records: { version_b: VERSION_B_RECORD, next_idea: 'B4' },
  });
  assert.ok(withNext.includes('Next idea: '));
  assert.ok(withNext.includes('B4'));
});

// ---------------------------------------------------------------------------
// The parts and their files stay in their lane and on the token palette.
// ---------------------------------------------------------------------------

test('F83: the parts export the three top-bar slots and stay on the token palette', () => {
  assert.equal(typeof PageChooser, 'function');
  assert.equal(typeof SavedMark, 'function');
  assert.equal(typeof HistoryControls, 'function');
  assert.equal(typeof OlderVersionMark, 'function');
  assert.ok(HISTORY_CSS.includes('var(--fs-accent)'));
  assert.ok(HISTORY_CSS.includes('var(--fs-green)'));
  assert.ok(HISTORY_CSS.includes('var(--fs-amber)'));

  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  const files = [
    join(webRoot, 'src/lib/history.ts'),
    join(webRoot, 'src/components/history/SavedMark.tsx'),
    join(webRoot, 'src/components/history/PageChooser.tsx'),
    join(webRoot, 'src/components/history/HistoryControls.tsx'),
    join(webRoot, 'src/components/history/styles.ts'),
    join(webRoot, 'src/components/history/index.ts'),
  ];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(volumeRoot), `${file} has no volume path`);
    assert.ok(!text.includes(homeRoot), `${file} has no home path`);
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(text), `${file} writes no raw colour`);
  }
  // An empty history answer (no stored revisions) is not an error.
  const empty = render(HistoryControls, {
    page_ref: PAGE,
    revision: 1,
    initial_history: null,
    initial_panel_open: true,
  });
  assert.ok(empty.includes('No revisions yet.'));
  // A refused read is shown in words.
  const failed = render(HistoryControls, {
    page_ref: PAGE,
    revision: 1,
    initial_history: { page: PAGE, entries: [{ revision: -1 }] } as unknown as HistoryList,
    initial_panel_open: true,
  });
  assert.ok(failed.includes(HISTORY_LOAD_ERROR));
});
