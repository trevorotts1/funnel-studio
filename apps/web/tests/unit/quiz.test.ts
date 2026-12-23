import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { approvalRequestSchema } from '../../src/lib/contract/cloud';
import { mapSchema, quizStepsSchema } from '../../src/lib/contract/cards';
import { appCommandSchema } from '../../src/lib/contract/commands';
import {
  ASK_PUBLISH_LABEL,
  ASK_PUBLISH_COMMAND,
  DISCARD_LABEL,
  DISCARDED_NOTE,
  EDIT_LABEL,
  EDITOR_FRAME_SLOT,
  HISTORY_HEADING,
  LAST_STEP_LABEL,
  MAP_LABEL,
  MAP_VIEW_SLOT,
  NEW_STEP_LABEL,
  NO_HISTORY,
  NO_PICTURE_LABEL,
  NO_PREVIEW_WORDS,
  OPENING_QUIZ_LABEL,
  OPEN_CAMPAIGN_LABEL,
  OPEN_CONVERT_FLOW_LABEL,
  PLACEHOLDER_MARK,
  PLACEHOLDER_NOTE_PREFIX,
  PREVIEW_LABEL,
  PREVIEW_NEEDS_MAP,
  SAVED_DRAFT_LABEL,
  SAVE_WORDS_LABEL,
  STEPS_HEADING,
  WAITING_FOR_YES_LABEL,
  WORDS_HEADING,
  applyStepChangeLocally,
  askPublishCommand,
  askToPublish,
  blockWords,
  buildWordChangeCommand,
  commandBlockId,
  commandRefusal,
  extractQuizMap,
  extractQuizSteps,
  initialQuizState,
  openPageRef,
  placeholderProblems,
  previewBack,
  previewChoiceLabel,
  previewChoose,
  previewCurrentBox,
  previewEndName,
  previewIsEnd,
  previewStartBox,
  previewTarget,
  quizCardItems,
  quizReducer,
  sendStepCommand,
  sendWordChange,
  stepCommand,
  textBlocksInHtml,
  timeText,
  walkAllPaths,
  wordRowsForOpen,
  type QuizHistoryEntry,
  type QuizMap,
  type QuizOpenItem,
  type QuizRunCommand,
  type QuizStepCommand,
  type QuizSteps,
  type QuizWordCommand,
} from '../../src/lib/quiz';
import {
  QuizStepView,
  QUIZ_CSS,
  type EditorFrameSlotProps,
  type MapViewSlotProps,
} from '../../src/components/quiz/QuizStepView';
import QuizPage from '../../src/app/q/[quiz]/page';
import { QuizStepViewHost } from '../../src/app/q/[quiz]/quiz-host';
import {
  draftFromDraft,
  previewsFromDraft,
  quizMapFromDraft,
  quizStepsFromDraft,
  readStoredQuiz,
  storedQuizFromRows,
  storedQuizMapFromEvents,
  storedQuizStepsFromEvents,
  type QuizDbClient,
} from '../../src/app/q/[quiz]/quiz-data';
import { makeQuizHandlers, type QuizRouteDeps } from '../../src/app/q/[quiz]/quiz-server';
import { encodeSessionCookie } from '../../src/lib/auth/session';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/lib/auth/session-constants';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const srcDir = join(webRoot, 'src');
const fixtures = join(webRoot, 'tests/fixtures');
const QUIZ_LIB = join(srcDir, 'lib/quiz.ts');
const QUIZ_COMPONENT = join(srcDir, 'components/quiz/QuizStepView.tsx');
const QUIZ_PAGE = join(srcDir, 'app/q/[quiz]/page.tsx');

const NOW_MS = Date.parse('2026-12-23T12:00:00Z');
const NOW_TIME = '2026-12-23T12:00:00Z';
const LATER_TIME = '2026-12-23T12:01:00Z';
const OBSERVED = '2026-12-23T12:00:05Z';

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
}

function fixtureSteps(): QuizSteps {
  return quizStepsSchema.parse(readFixture('quiz-steps.json'));
}

function fixtureMap(): QuizMap {
  return mapSchema.parse(readFixture('map.json'));
}

function renderView(props: Parameters<typeof QuizStepView>[0]): string {
  return renderToStaticMarkup(createElement(QuizStepView, props));
}

function recordingEditorFrame() {
  const calls: EditorFrameSlotProps[] = [];
  const render = (props: EditorFrameSlotProps): ReactNode => {
    calls.push({ ...props });
    return createElement(
      'div',
      {
        'data-standin': 'editor-frame',
        'data-page-ref': props.page_ref,
        'data-revision': props.revision,
        'data-quiz-id': props.quiz_id,
      },
      `Editor frame ${props.page_ref}`,
    );
  };
  return { calls, render };
}

function recordingMapView() {
  const calls: MapViewSlotProps[] = [];
  const render = (props: MapViewSlotProps): ReactNode => {
    calls.push({ ...props });
    return createElement('div', { 'data-standin': 'map-view' }, `Map for ${props.target.target_id}`);
  };
  return { calls, render };
}

function prefixedQuiz(): { steps: QuizSteps; previews: Record<string, string> } {
  const frameHtml = '<h1>Frame</h1>';
  const stepHtml = '<h2>Question one</h2><button>Yes</button>';
  const buttonStart = stepHtml.indexOf('<button>');
  const steps = quizStepsSchema.parse({
    quiz_id: 'quiz_demo_1',
    revision: 2,
    frame: {
      frame_page: 'quiz_demo_1:frame',
      frame_name: 'Frame',
      preview_picture_ref: 'media_frame',
      block_map: {
        page: 'quiz_demo_1:frame',
        revision: 2,
        blocks: [{ block_id: 'frame:frame_heading', kind: 'heading', parent_id: null, start: 0, end: frameHtml.length }],
      },
    },
    steps: [
      {
        step_id: 'step_1',
        step_number: 1,
        step_name: 'Question 1',
        preview_page: 'quiz_demo_1:step_1',
        preview_picture_ref: 'media_step_1',
        block_map: {
          page: 'quiz_demo_1:step_1',
          revision: 2,
          blocks: [
            { block_id: 'step_1:heading', kind: 'heading', parent_id: null, start: 0, end: buttonStart },
            { block_id: 'step_1:button', kind: 'button', parent_id: null, start: buttonStart, end: stepHtml.length },
          ],
        },
      },
    ],
  });
  return {
    steps,
    previews: { 'quiz_demo_1:frame': frameHtml, 'quiz_demo_1:step_1': stepHtml },
  };
}

function stepKindFromName(name: QuizStepCommand['name']): 'add' | 'move_up' | 'move_down' | 'remove' {
  if (name === 'quiz.add_step') return 'add';
  if (name === 'quiz.move_step_up') return 'move_up';
  if (name === 'quiz.move_step_down') return 'move_down';
  return 'remove';
}

function fakeStepEngine(
  base: QuizSteps,
  options: { refuse?: string; throwMessage?: string; withPayload?: boolean } = {},
) {
  const calls: unknown[] = [];
  let current = base;
  const run_command: QuizRunCommand = async (command) => {
    calls.push(command);
    if (options.throwMessage) throw new Error(options.throwMessage);
    if (options.refuse) return { state: 'refused', message: options.refuse };
    const stepCommandSent = command as QuizStepCommand;
    const kind = stepKindFromName(stepCommandSent.name);
    const nextRevision = current.revision + 1;
    const next = applyStepChangeLocally(current, kind, stepCommandSent.input.block_id, nextRevision);
    current = next;
    const description =
      kind === 'add'
        ? 'Added a step after question 1; its words are marked \'to be written\'.'
        : kind === 'remove'
          ? 'Removed step step_1.'
          : kind === 'move_up'
            ? 'Moved step 2 up.'
            : 'Moved step 1 down.';
    const details: Record<string, unknown> = {
      revision: nextRevision,
      description,
      offered: kind !== 'add',
      placeholder_words:
        kind === 'add' ? ['question 2 still carries placeholder words marked \'to be written\''] : [],
    };
    if (options.withPayload) details.quiz_steps = next;
    return { state: 'done', observed_at: OBSERVED, details };
  };
  return { calls, run_command };
}

function fakeWordEngine(options: { refuse?: string; withPayload?: boolean; steps?: QuizSteps } = {}) {
  const calls: unknown[] = [];
  const run_command: QuizRunCommand = async (command) => {
    calls.push(command);
    if (options.refuse) return { state: 'refused', message: options.refuse };
    const details: Record<string, unknown> = {
      revision: 3,
      description: 'Changed the words of the quiz draft.',
      offered: true,
      placeholder_words: [],
    };
    if (options.withPayload && options.steps) details.quiz_steps = options.steps;
    return { state: 'done', observed_at: LATER_TIME, details };
  };
  return { calls, run_command };
}

// ---------------------------------------------------------------------------
// F84-A1 — the Steps column lists the frame and every F72 step in order, and
// choosing one shows that step's stored preview.
// ---------------------------------------------------------------------------

test('F84-A1: the Steps column lists the frame then F72 steps in order; choosing one shows its stored preview', () => {
  const steps = fixtureSteps();
  const items = quizCardItems(steps);
  assert.deepEqual(
    items.map((item) => (item.kind === 'frame' ? 'frame' : item.step.step_id)),
    ['frame', 'step_1', 'step_2'],
  );
  const last = items[items.length - 1];
  assert.ok(last.kind === 'step' && last.is_last);
  assert.equal(openPageRef(steps, { kind: 'frame' }), 'quiz_demo_1:frame');
  assert.equal(openPageRef(steps, { kind: 'step', step_id: 'step_1' }), 'quiz_demo_1:step_1');

  const frameStand = recordingEditorFrame();
  const frameHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_state: { open: { kind: 'frame' } },
    editor_frame: frameStand.render,
  });
  assert.ok(frameHtml.includes(STEPS_HEADING));
  assert.ok(frameHtml.includes(NEW_STEP_LABEL));
  assert.equal(frameStand.calls.length, 1);
  assert.deepEqual(frameStand.calls[0], {
    page_ref: 'quiz_demo_1:frame',
    revision: 2,
    quiz_id: 'quiz_demo_1',
  });
  assert.ok(frameHtml.includes('data-picture-ref="media_quiz_frame"'));
  assert.ok(frameHtml.includes(`aria-label="${NO_PICTURE_LABEL}"`), 'a step without a picture says so');
  assert.ok(frameHtml.includes(NO_HISTORY), 'history starts empty');
  assert.match(frameHtml, /class="[^"]*fs-quiz-card-open[^"]*"[^>]*data-item="frame"/);

  const frameAt = frameHtml.indexOf('data-item="frame"');
  const oneAt = frameHtml.indexOf('data-step-id="step_1"');
  const twoAt = frameHtml.indexOf('data-step-id="step_2"');
  assert.ok(frameAt >= 0 && frameAt < oneAt && oneAt < twoAt, 'frame, step 1, step 2 in order');
  assert.ok(frameHtml.includes('data-step-number="1"'));
  assert.ok(frameHtml.includes('data-step-number="2"'));
  assert.ok(frameHtml.includes('Question one') && frameHtml.includes('Question two'));
  assert.equal((frameHtml.match(new RegExp(LAST_STEP_LABEL, 'g')) ?? []).length, 1, 'only the last step is labelled');
  const step2Markup = frameHtml.slice(twoAt, twoAt + 700);
  assert.ok(step2Markup.includes(LAST_STEP_LABEL));
  assert.ok(!frameHtml.slice(oneAt, twoAt).includes(LAST_STEP_LABEL));

  const stepStand = recordingEditorFrame();
  const stepHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_state: { open: { kind: 'step', step_id: 'step_2' } },
    editor_frame: stepStand.render,
  });
  assert.deepEqual(stepStand.calls[0], {
    page_ref: 'quiz_demo_1:step_2',
    revision: 2,
    quiz_id: 'quiz_demo_1',
  });
  assert.match(stepHtml, /class="[^"]*fs-quiz-card-open[^"]*"[^>]*data-step-id="step_2"/);
  assert.ok(!/class="[^"]*fs-quiz-card-open[^"]*"[^>]*data-step-id="step_1"/.test(stepHtml));

  // Default open item is the first step; choosing one changes it; a missing step is ignored.
  const initial = initialQuizState({ steps });
  assert.deepEqual(initial.open, { kind: 'step', step_id: 'step_1' });
  const chosen = quizReducer(initial, { type: 'select', item: { kind: 'frame' } });
  assert.deepEqual(chosen.open, { kind: 'frame' });
  const again = quizReducer(chosen, { type: 'select', item: { kind: 'step', step_id: 'step_2' } });
  assert.deepEqual(again.open, { kind: 'step', step_id: 'step_2' });
  assert.deepEqual(quizReducer(again, { type: 'select', item: { kind: 'step', step_id: 'not_here' } }).open, again.open);

  // The third mode opens F85's map through the map-view slot.
  const mapStand = recordingMapView();
  const mapHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_state: { mode: 'map' },
    map_view: mapStand.render,
  });
  assert.equal(mapStand.calls.length, 1);
  assert.deepEqual(mapStand.calls[0], { target: { target_kind: 'quiz', target_id: 'quiz_demo_1' } });
  assert.ok(mapHtml.includes(`id="fs-slot-${MAP_VIEW_SLOT}"`));
  assert.ok(mapHtml.includes(`data-slot="${MAP_VIEW_SLOT}"`));
  assert.ok(mapHtml.includes('data-mode="map"'));
  assert.ok(mapHtml.includes(MAP_LABEL));

  // Edit, Preview and Map are three mode buttons, with the phone layout rule.
  assert.ok(frameHtml.includes(EDIT_LABEL));
  assert.ok(frameHtml.includes(PREVIEW_LABEL));
  assert.ok(frameHtml.includes(LAST_STEP_LABEL));
  assert.ok(QUIZ_CSS.includes('@media (max-width: 767px)'));
  assert.ok(QUIZ_CSS.includes('overflow-x: auto'));
  assert.ok(QUIZ_CSS.includes('flex-direction: row'));
});

test('F84-A1: the /q/:quiz page hands the quiz id to the quiz step view', async () => {
  const element = (await QuizPage({ params: Promise.resolve({ quiz: 'quiz_demo_1' }) })) as unknown as {
    props: { quiz_id: string };
  };
  assert.equal(element.props.quiz_id, 'quiz_demo_1');
  const emptyHtml = renderToStaticMarkup(element as unknown as ReactNode);
  assert.ok(emptyHtml.includes('data-screen="quiz"'));
  assert.ok(emptyHtml.includes('Opening your quiz'));
  assert.ok(!emptyHtml.includes(`data-slot="${EDITOR_FRAME_SLOT}"`));
});

// ---------------------------------------------------------------------------
// F84-A2 — add, move and remove each send one F72 command; a refusal shows the
// engine's reason and the column does not change.
// ---------------------------------------------------------------------------

test('F84-A2: add, move up, move down and remove each send exactly one F72 command', async () => {
  const steps = fixtureSteps();

  // Add: copies the open step (or the last step when the frame is open).
  const addEngine = fakeStepEngine(steps);
  const added = await sendStepCommand('add', steps, { kind: 'step', step_id: 'step_1' }, {}, {
    run_command: addEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(addEngine.calls.length, 1);
  assert.deepEqual(addEngine.calls[0], {
    name: 'quiz.add_step',
    input: { page: 'quiz_demo_1', revision: 2, block_id: 'step_1' },
  });
  assert.ok(appCommandSchema.safeParse(addEngine.calls[0]).success, 'a valid app-command');
  assert.ok(added.ok);
  if (added.ok) {
    assert.equal(added.steps.steps.length, 3);
    assert.deepEqual(added.steps.steps.map((step) => step.step_number), [1, 2, 3]);
    assert.ok(added.steps.steps.some((step) => step.step_id === 'q1'), 'the placeholder step is in the column');
    assert.deepEqual(added.open, { kind: 'step', step_id: 'q1' });
    assert.equal(added.draft.offered, false, 'a placeholder draft cannot be offered');
    assert.ok((added.draft.placeholder_words ?? []).length > 0);
    assert.equal(added.history_entry.at, OBSERVED);
    assert.match(added.history_entry.description, /Added a step/);
  }

  const frameAddEngine = fakeStepEngine(steps);
  const frameAdded = await sendStepCommand('add', steps, { kind: 'frame' }, {}, {
    run_command: frameAddEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(frameAddEngine.calls.length, 1);
  assert.deepEqual(frameAddEngine.calls[0], {
    name: 'quiz.add_step',
    input: { page: 'quiz_demo_1', revision: 2, block_id: 'step_2' },
  });
  assert.ok(frameAdded.ok);

  const upEngine = fakeStepEngine(steps);
  const movedUp = await sendStepCommand('move_up', steps, { kind: 'step', step_id: 'step_2' }, {}, {
    run_command: upEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(upEngine.calls.length, 1);
  assert.deepEqual(upEngine.calls[0], {
    name: 'quiz.move_step_up',
    input: { page: 'quiz_demo_1', revision: 2, block_id: 'step_2' },
  });
  assert.ok(movedUp.ok);
  if (movedUp.ok) {
    assert.deepEqual(movedUp.steps.steps.map((step) => step.step_id), ['step_2', 'step_1']);
    assert.deepEqual(movedUp.steps.steps.map((step) => step.step_number), [1, 2]);
    assert.deepEqual(movedUp.open, { kind: 'step', step_id: 'step_2' });
  }

  const downEngine = fakeStepEngine(steps);
  const movedDown = await sendStepCommand('move_down', steps, { kind: 'step', step_id: 'step_1' }, {}, {
    run_command: downEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(downEngine.calls.length, 1);
  assert.deepEqual(downEngine.calls[0], {
    name: 'quiz.move_step_down',
    input: { page: 'quiz_demo_1', revision: 2, block_id: 'step_1' },
  });
  assert.ok(movedDown.ok);
  if (movedDown.ok) {
    assert.deepEqual(movedDown.steps.steps.map((step) => step.step_id), ['step_2', 'step_1']);
  }

  const removeEngine = fakeStepEngine(steps);
  const removed = await sendStepCommand('remove', steps, { kind: 'step', step_id: 'step_1' }, {}, {
    run_command: removeEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(removeEngine.calls.length, 1);
  assert.deepEqual(removeEngine.calls[0], {
    name: 'quiz.remove_step',
    input: { page: 'quiz_demo_1', revision: 2, block_id: 'step_1' },
  });
  assert.ok(removed.ok);
  if (removed.ok) {
    assert.deepEqual(removed.steps.steps.map((step) => step.step_id), ['step_2']);
    assert.equal(removed.steps.steps[0].step_number, 1);
    assert.equal(removed.steps.steps[0].step_name, 'Question 1');
    assert.deepEqual(removed.open, { kind: 'frame' }, 'removing the open step goes to the frame row');
  }

  // The engine's returned step pages win over the local reading of the change.
  const fullEngine = fakeStepEngine(steps, { withPayload: true });
  const refreshed = await sendStepCommand('move_up', steps, { kind: 'step', step_id: 'step_2' }, {}, {
    run_command: fullEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.ok(refreshed.ok);
  if (refreshed.ok) {
    assert.deepEqual(refreshed.steps.steps.map((step) => step.step_id), ['step_2', 'step_1']);
    assert.equal(extractQuizSteps({ details: { quiz_steps: refreshed.steps } })?.quiz_id, 'quiz_demo_1');
  }

  // The screen draws each control with its command.
  const html = renderView({ quiz_id: 'quiz_demo_1', initial_steps: steps });
  for (const command of ['quiz.add_step', 'quiz.move_step_up', 'quiz.move_step_down', 'quiz.remove_step']) {
    assert.ok(html.includes(`data-command="${command}"`), `${command} control present`);
  }
  assert.equal((html.match(/data-command="quiz.move_step_up"/g) ?? []).length, 2);
  assert.equal((html.match(/data-command="quiz.remove_step"/g) ?? []).length, 2);
});

test('F84-A2: a refusal shows the engine reason and leaves the column unchanged', async () => {
  const steps = fixtureSteps();
  const reason = 'The first step cannot be moved up.';
  const engine = fakeStepEngine(steps, { refuse: reason });
  const open: QuizOpenItem = { kind: 'step', step_id: 'step_1' };
  const outcome = await sendStepCommand('move_up', steps, open, {}, {
    run_command: engine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(engine.calls.length, 1);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.message, reason);
  assert.ok(!('steps' in outcome), 'a refusal carries no new column');

  let state = initialQuizState({ steps });
  assert.deepEqual(state.open, open);
  state = quizReducer(state, { type: 'command_start' });
  assert.equal(state.save_state, 'saving');
  state = quizReducer(state, { type: 'command_failed', message: outcome.ok ? '' : outcome.message });
  assert.equal(state.save_state, 'refused');
  assert.equal(state.error, reason);
  assert.deepEqual(state.steps, steps, 'the column data did not change');
  assert.deepEqual(state.open, open);

  const html = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_state: state,
  });
  assert.ok(html.includes(reason), 'the engine reason is shown');
  assert.match(html, /role="alert"[^>]*data-testid="quiz-error"|data-testid="quiz-error"[^>]*role="alert"/);
  assert.ok(html.includes('Not saved'));
  const afterError = html.indexOf('data-testid="quiz-error"');
  const frameAt = html.indexOf('data-item="frame"');
  const oneAt = html.indexOf('data-step-id="step_1"');
  const twoAt = html.indexOf('data-step-id="step_2"');
  assert.ok(frameAt >= 0 && oneAt > frameAt && twoAt > oneAt && afterError < frameAt, 'column keeps its order');

  // A thrown error shows its message too; a missing runner sends nothing.
  const thrown = await sendStepCommand('remove', steps, open, {}, {
    run_command: async () => {
      throw new Error('The quiz draft cannot stand like that.');
    },
    now_ms: NOW_MS,
  });
  assert.equal(thrown.ok, false);
  if (!thrown.ok) assert.equal(thrown.message, 'The quiz draft cannot stand like that.');
  const noRunner = await sendStepCommand('remove', steps, open, {}, {});
  assert.equal(noRunner.ok, false);
  if (!noRunner.ok) assert.match(noRunner.message, /needs the engine/);

  // Refusal readers cover the answer shapes the host may hand back.
  assert.equal(commandRefusal({ state: 'done' }), null);
  assert.equal(commandRefusal({ state: 'refused', message: reason }), reason);
  assert.equal(commandRefusal({ ok: false, message: 'No.' }), 'No.');
  assert.equal(commandRefusal({ state: 'failed' }), 'That did not work.');
  assert.equal(commandRefusal({ error: { message: 'Bad input.' } }), 'Bad input.');
  assert.equal(commandRefusal(null), null);

  // Add, move and remove need a step to act on.
  assert.throws(() => stepCommand('move_up', steps, { kind: 'frame' }));
  assert.equal(stepCommand('add', steps, { kind: 'frame' }).input.block_id, 'step_2');
});

// ---------------------------------------------------------------------------
// F84-A3 — a word change on a step is one F72 command and appears in history.
// ---------------------------------------------------------------------------

test('F84-A3: a word change on a step sends one quiz.change_text and appears in history', async () => {
  const { steps, previews } = prefixedQuiz();
  const open: QuizOpenItem = { kind: 'step', step_id: 'step_1' };
  const blockMap = steps.steps[0].block_map;
  const rows = wordRowsForOpen(steps, open, previews);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.display), ['Question one', 'Yes']);
  assert.deepEqual(rows.map((row) => row.block.kind), ['heading', 'button']);
  assert.deepEqual(blockWords(previews['quiz_demo_1:step_1'], blockMap.blocks[0]), {
    display: 'Question one',
    offset: 4,
    old_words: 'Question one',
  });
  assert.deepEqual(blockWords(previews['quiz_demo_1:step_1'], blockMap.blocks[1]), {
    display: 'Yes',
    offset: previews['quiz_demo_1:step_1'].indexOf('Yes'),
    old_words: 'Yes',
  });
  assert.equal(textBlocksInHtml(previews['quiz_demo_1:step_1'], blockMap).length, 2);

  const engine = fakeWordEngine();
  const heading = blockMap.blocks[0];
  const outcome = await sendWordChange(steps, open, heading, 'Question uno', previews['quiz_demo_1:step_1'], {}, {
    run_command: engine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(engine.calls.length, 1, 'exactly one command');
  const sent = engine.calls[0] as QuizWordCommand;
  assert.deepEqual(sent, {
    name: 'quiz.change_text',
    input: {
      page: 'quiz_demo_1',
      revision: 2,
      block_id: 'step_1:heading',
      offset: 4,
      old_words: 'Question one',
      new_words: 'Question uno',
    },
  });
  assert.ok(appCommandSchema.safeParse(sent).success, 'a valid app-command');
  assert.ok(outcome.ok);
  if (!outcome.ok) return;
  assert.equal(outcome.steps.revision, 3);
  assert.equal(outcome.history_entry.description, 'Changed the words of the quiz draft.');
  assert.equal(outcome.history_entry.revision, 3);
  assert.equal(outcome.history_entry.at, LATER_TIME);

  const older: QuizHistoryEntry = {
    revision: 2,
    at: NOW_TIME,
    by: 'owner_app',
    description: 'Earlier quiz change.',
  };
  let state = initialQuizState({ steps, history: [older], draft: { offered: true } });
  state = quizReducer(state, { type: 'command_start' });
  state = quizReducer(state, {
    type: 'command_done',
    steps: outcome.steps,
    open: outcome.open,
    draft: outcome.draft,
    history_entry: outcome.history_entry,
  });
  assert.equal(state.save_state, 'saved');
  assert.deepEqual(state.history.map((entry) => entry.revision), [3, 2], 'newest first');
  assert.ok(state.error === null);

  const html = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_history: [older],
    initial_state: state,
    previews,
  });
  assert.ok(html.includes(HISTORY_HEADING));
  const historyAt = html.indexOf(`aria-label="${HISTORY_HEADING}"`);
  assert.ok(historyAt >= 0);
  const historyMarkup = html.slice(historyAt, html.indexOf('</aside>', historyAt));
  assert.ok(historyMarkup.includes('Changed the words of the quiz draft.'));
  assert.ok(historyMarkup.includes('data-history-revision="3"'));
  assert.ok(
    historyMarkup.indexOf('data-history-revision="3"') < historyMarkup.indexOf('data-history-revision="2"'),
    'the new change is above the older one in history',
  );
  assert.ok(html.includes(SAVED_DRAFT_LABEL));
  assert.ok(html.includes(WORDS_HEADING));
  assert.ok(html.includes(SAVE_WORDS_LABEL));
  assert.ok(html.includes('value="Question one"'));
  assert.ok(html.includes('data-block-id="step_1:heading"'));

  // A frame word change names the frame block; a fixture-style id gets its prefix.
  const frameBlock = steps.frame.block_map.blocks[0];
  const frameCommand = buildWordChangeCommand(
    steps,
    { kind: 'frame' },
    { ...frameBlock, block_id: 'frame_heading' },
    previews['quiz_demo_1:frame'],
    'Opening frame',
  );
  assert.deepEqual(frameCommand.input, {
    page: 'quiz_demo_1',
    revision: 2,
    block_id: 'frame:frame_heading',
    offset: 4,
    old_words: 'Frame',
    new_words: 'Opening frame',
  });
  assert.equal(commandBlockId({ kind: 'step', step_id: 'step_1' }, 'heading'), 'step_1:heading');
  assert.equal(commandBlockId({ kind: 'frame' }, 'frame:frame_heading'), 'frame:frame_heading');

  // A refused word change keeps the old words and history; markup is never sent.
  const reason = 'The new words carry markup; a word change never alters a tag.';
  const markupEngine = fakeWordEngine({ refuse: reason });
  const refused = await sendWordChange(steps, open, heading, 'Question <b>uno</b>', previews['quiz_demo_1:step_1'], {}, {
    run_command: markupEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(markupEngine.calls.length, 0, 'markup is stopped before the engine');
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.message, 'The new words cannot carry markup.');

  const serverEngine = fakeWordEngine({ refuse: reason });
  const serverRefused = await sendWordChange(steps, open, heading, 'Question uno', previews['quiz_demo_1:step_1'], {}, {
    run_command: serverEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.equal(serverEngine.calls.length, 1);
  assert.equal(serverRefused.ok, false);
  if (!serverRefused.ok) assert.equal(serverRefused.message, reason);

  let failed = initialQuizState({ steps, history: [older] });
  failed = quizReducer(failed, { type: 'command_failed', message: reason });
  assert.equal(failed.history.length, 1, 'a refusal adds nothing to history');
  assert.equal(failed.history[0].description, 'Earlier quiz change.');
  const failedHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_history: [older],
    initial_state: failed,
    previews,
  });
  assert.ok(failedHtml.includes(reason));
  assert.ok(failedHtml.includes('value="Question one"'), 'the current stored words stay shown');
  assert.ok(!failedHtml.includes('Changed the words of the quiz draft.'));

  // The engine's refreshed step pages win when the host hands them back.
  const refreshedSteps = { ...steps, revision: 3 };
  const refreshedEngine = fakeWordEngine({ withPayload: true, steps: refreshedSteps });
  const refreshed = await sendWordChange(steps, open, heading, 'Question uno', previews['quiz_demo_1:step_1'], {}, {
    run_command: refreshedEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.ok(refreshed.ok);
  if (refreshed.ok) assert.equal(refreshed.steps.revision, 3);

  // Unchanged words and a non-text block send nothing.
  assert.throws(() => buildWordChangeCommand(steps, open, heading, 'Question one', previews['quiz_demo_1:step_1']));
  const pictureBlock = { block_id: 'step_1:picture', kind: 'picture' as const, parent_id: null, start: 0, end: 9 };
  assert.throws(() => buildWordChangeCommand(steps, open, pictureBlock, previews['quiz_demo_1:step_1'], 'New words'));
  assert.equal(previewChoiceLabel('Answer: Yes'), 'Yes');
  assert.equal(previewChoiceLabel('Always'), 'Always');
  const noWordsHtml = renderView({ quiz_id: 'quiz_demo_1', initial_steps: steps });
  assert.ok(noWordsHtml.includes(NO_PREVIEW_WORDS));
  assert.equal(extractQuizSteps({ state: 'done', details: { revision: 3 } }), null);
});

// ---------------------------------------------------------------------------
// F84-A4 — in Preview every path can be walked to its end, the end names the
// audience page that path leads to, and nothing is sent anywhere.
// ---------------------------------------------------------------------------

test('F84-A4: every path in the quiz map walks to an end that names its audience page', () => {
  const steps = fixtureSteps();
  const map = fixtureMap();
  assert.equal(previewStartBox(steps, map), 'box_step_1');
  assert.deepEqual(extractQuizMap({ details: map }), map);

  const paths = walkAllPaths(steps, map);
  assert.equal(paths.length, 2, 'one path per way forward');
  const simplified = paths.map((path) => ({
    labels: path.connections.map((connection) => previewChoiceLabel(connection.label)),
    end: path.end_box_id,
    name: path.end_name,
  }));
  assert.deepEqual(simplified, [
    { labels: ['Yes', 'Always'], end: 'box_end', name: 'Audience page: solo owners' },
    { labels: ['Not yet'], end: 'box_end', name: 'Audience page: solo owners' },
  ]);

  for (const path of paths) {
    let state = initialQuizState({ steps, map, mode: 'preview' });
    assert.deepEqual(state.preview.path.map((hop) => hop.box_id), ['box_step_1']);
    for (const connection of path.connections) {
      state = quizReducer(state, { type: 'preview_choose', connection });
    }
    const box = previewCurrentBox(state.preview, map);
    assert.ok(box);
    assert.equal(box?.box_id, path.end_box_id);
    assert.equal(previewIsEnd(steps, map, box?.box_id ?? null), true);
    assert.equal(previewEndName(steps, map, box?.box_id ?? null), 'Audience page: solo owners');
    assert.ok(path.box_ids.includes('box_step_1'));

    const html = renderView({
      quiz_id: 'quiz_demo_1',
      initial_steps: steps,
      initial_map: map,
      initial_state: state,
    });
    assert.ok(html.includes('data-end-box="box_end"'));
    assert.ok(html.includes('Audience page: solo owners'));
    assert.ok(html.includes('This path leads to Audience page: solo owners.'));
    assert.ok(html.includes('data-mode="preview"'));
    assert.ok(!html.includes(`data-slot="${EDITOR_FRAME_SLOT}"`), 'the end shows the audience page, not a step preview');
  }

  // Back returns to the step before; Start over returns to the first step.
  let state = initialQuizState({ steps, map, mode: 'preview' });
  state = quizReducer(state, { type: 'preview_choose', connection: paths[0].connections[0] });
  assert.equal(previewCurrentBox(state.preview, map)?.box_id, 'box_step_2');
  const back = previewBack(state.preview);
  assert.equal(previewCurrentBox(back, map)?.box_id, 'box_step_1');
  assert.equal(previewBack(back).path.length, 1, 'Back stops at the first step');
  state = quizReducer(state, { type: 'preview_back' });
  assert.equal(previewCurrentBox(state.preview, map)?.box_id, 'box_step_1');
  state = quizReducer(state, { type: 'preview_choose', connection: paths[0].connections[0] });
  state = quizReducer(state, { type: 'preview_choose', connection: paths[0].connections[1] });
  assert.equal(previewCurrentBox(state.preview, map)?.box_id, 'box_end');
  state = quizReducer(state, { type: 'preview_back' });
  assert.equal(previewCurrentBox(state.preview, map)?.box_id, 'box_step_2', 'Back works from the end');
  state = quizReducer(state, { type: 'preview_restart' });
  assert.equal(previewCurrentBox(state.preview, map)?.box_id, 'box_step_1');

  const startHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_map: map,
    initial_state: { mode: 'preview' },
  });
  assert.match(startHtml, /data-preview-action="back"[^>]*disabled=""/);
  assert.ok(startHtml.includes('data-choice-label="Answer: Yes"'));
  assert.ok(startHtml.includes('data-choice-label="Answer: Not yet"'));
  assert.ok(startHtml.includes('>Yes<'));
  assert.ok(startHtml.includes('>Not yet<'));
});

test('F84-A4: Preview walks every path of a branched map to its own end page, with no network', async () => {
  const steps = fixtureSteps();
  const branched = mapSchema.parse({
    target: { target_kind: 'quiz', target_id: 'quiz_demo_1' },
    boxes: [
      { box_id: 'box_step_1', box_number: 1, box_name: 'Question one', picture_ref: 'media_step_1', state: 'ready' },
      { box_id: 'box_step_2', box_number: 2, box_name: 'Question two', picture_ref: null, state: 'draft' },
      { box_id: 'box_audience_parents', box_number: 3, box_name: 'Audience page: parents', picture_ref: null, state: 'ready' },
      { box_id: 'box_audience_solo', box_number: 4, box_name: 'Audience page: solo owners', picture_ref: null, state: 'ready' },
      { box_id: 'box_default', box_number: 5, box_name: 'Default page', picture_ref: null, state: 'ready' },
    ],
    connections: [
      { from_box_id: 'box_step_1', to_box_id: 'box_step_2', label: 'Answer: Yes' },
      { from_box_id: 'box_step_1', to_box_id: 'box_audience_solo', label: 'Answer: Not yet' },
      { from_box_id: 'box_step_2', to_box_id: 'box_audience_parents', label: 'Answer: Yes' },
      { from_box_id: 'box_step_2', to_box_id: 'box_default', label: 'Always' },
    ],
  });

  const paths = walkAllPaths(steps, branched);
  assert.deepEqual(
    paths.map((path) => path.end_name).sort(),
    ['Audience page: parents', 'Audience page: solo owners', 'Default page'],
  );
  assert.equal(paths.length, 3);

  const fetchCalls: string[] = [];
  const commandCalls: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCalls.push(String(input));
    throw new Error('a preview must never reach the network');
  }) as typeof fetch;
  try {
    for (const path of paths) {
      let state = initialQuizState({ steps, map: branched, mode: 'preview' });
      const frames = recordingEditorFrame();
      for (let hop = 0; hop < path.connections.length; hop += 1) {
        const connection = path.connections[hop];
        assert.equal(previewCurrentBox(state.preview, branched)?.box_id, connection.from_box_id);
        if (hop === 0) {
          const pageHtml = renderView({
            quiz_id: 'quiz_demo_1',
            initial_steps: steps,
            initial_map: branched,
            initial_state: state,
            editor_frame: frames.render,
            run_command: async (command) => {
              commandCalls.push(command);
              return { state: 'done' };
            },
          });
          assert.ok(pageHtml.includes('Step 1 of 2: Question one'));
          assert.equal(frames.calls[0]?.page_ref, 'quiz_demo_1:step_1');
        }
        state = quizReducer(state, { type: 'preview_choose', connection });
      }
      const current = previewCurrentBox(state.preview, branched);
      assert.equal(current?.box_id, path.end_box_id);
      assert.equal(previewIsEnd(steps, branched, current?.box_id ?? null), true);
      assert.equal(previewEndName(steps, branched, current?.box_id ?? null), path.end_name);
      const endHtml = renderView({
        quiz_id: 'quiz_demo_1',
        initial_steps: steps,
        initial_map: branched,
        initial_state: state,
        run_command: async (command) => {
          commandCalls.push(command);
          return { state: 'done' };
        },
      });
      assert.ok(endHtml.includes(`data-end-box="${path.end_box_id}"`));
      assert.ok(endHtml.includes(path.end_name));
      assert.ok(endHtml.includes(`This path leads to ${path.end_name}.`));
      // Every path can be walked back with Back.
      let back = state;
      for (let hop = path.connections.length; hop > 0; hop -= 1) {
        back = quizReducer(back, { type: 'preview_back' });
      }
      assert.equal(previewCurrentBox(back.preview, branched)?.box_id, 'box_step_1');
    }
    await new Promise((done) => setTimeout(done, 0));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls.length, 0, 'Preview sent nothing to the network');
  assert.equal(commandCalls.length, 0, 'Preview sent no engine command');
  assert.equal(previewChoose({ path: [] }, branched.connections[0], steps, branched).path.length, 0);

  // Preview without a map asks for it and sends nothing.
  const noMapHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_state: { mode: 'preview' },
  });
  assert.ok(noMapHtml.includes(PREVIEW_NEEDS_MAP));
  assert.equal(previewTarget('quiz_demo_1').target_id, 'quiz_demo_1');
});

// ---------------------------------------------------------------------------
// F84-A5 — Ask to publish queues phase one's ask-for-yes command for the quiz;
// a draft with placeholder words cannot be offered.
// ---------------------------------------------------------------------------

test('F84-A5: Ask to publish queues one approval.ask with an approval request for the quiz', async () => {
  const steps = fixtureSteps();
  const calls: unknown[] = [];
  const run_command: QuizRunCommand = async (command) => {
    calls.push(command);
    return { state: 'done', approval_id: 'approval_demo_1', status: 'pending' };
  };
  const outcome = await askToPublish(
    {
      steps,
      draft: { offered: true },
      now_ms: NOW_MS,
      revision: 2,
      run_id: 'run_demo_1',
    },
    { run_command },
  );
  assert.equal(calls.length, 1, 'one ask-for-yes command');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.problems.length, 0);
  const command = calls[0] as {
    action: string;
    inputs: { request: Record<string, unknown> };
    run_id?: string;
    name?: string;
  };
  assert.equal(command.action, ASK_PUBLISH_COMMAND);
  assert.equal(command.action, 'approval.ask');
  assert.equal(command.run_id, 'run_demo_1');
  assert.equal(command.name, undefined, 'a phase one command, not an app-command');
  assert.ok(approvalRequestSchema.safeParse(command.inputs.request).success, 'a valid approval request');
  assert.deepEqual(command.inputs.request, {
    kind: 'publish',
    action: 'quiz.publish',
    object: { kind: 'quiz', id: 'quiz_demo_1', revision: 2 },
    plan: 'Publish the quiz quiz_demo_1 at revision 2.',
    audience: 'Everyone who takes the quiz quiz_demo_1.',
    amount: null,
    expires_at: timeText(NOW_MS + 30 * 60 * 1000),
    undo: 'The quiz goes back to a draft and nothing is published.',
  });
  assert.equal(command.inputs.request.expires_at, '2026-12-23T12:30:00Z');
  assert.ok(command.inputs.request.expires_at !== undefined);
  assert.ok(String(command.inputs.request.plan).length <= 300);
  assert.ok(String(command.inputs.request.audience).length <= 300);
  const built = askPublishCommand(steps, { now_ms: NOW_MS });
  assert.equal('run_id' in built, false);

  // A refusal from the engine becomes the shown message and sends one command.
  const refused = await askToPublish({ steps, draft: { offered: true }, now_ms: NOW_MS }, {
    run_command: async () => ({ state: 'refused', message: 'The owner has not said yes yet.' }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, 'The owner has not said yes yet.');
  assert.ok(refused.command);

  // Publish state: waiting after the ask, error after a refusal.
  let state = initialQuizState({ steps });
  state = quizReducer(state, { type: 'publish_start' });
  assert.equal(state.publish, 'asking');
  state = quizReducer(state, { type: 'publish_done', message: WAITING_FOR_YES_LABEL });
  assert.equal(state.publish, 'waiting');
  assert.equal(state.publish_message, WAITING_FOR_YES_LABEL);
  const waitingHtml = renderView({ quiz_id: 'quiz_demo_1', initial_steps: steps, initial_state: state });
  assert.ok(waitingHtml.includes(WAITING_FOR_YES_LABEL));
  assert.match(waitingHtml, /<button[^>]*data-command="approval\.ask"[^>]*disabled=""/);

  const errorState = quizReducer(initialQuizState({ steps }), {
    type: 'publish_failed',
    message: 'The owner has not said yes yet.',
  });
  const errorHtml = renderView({ quiz_id: 'quiz_demo_1', initial_steps: steps, initial_state: errorState });
  assert.ok(errorHtml.includes('The owner has not said yes yet.'));
  assert.ok(errorHtml.includes(ASK_PUBLISH_LABEL));
});

test('F84-A5: a draft with placeholder words cannot be offered', async () => {
  const steps = fixtureSteps();
  const draft = {
    offered: false,
    placeholder_words: [`question 1 still carries placeholder words marked "${PLACEHOLDER_MARK}".`],
  };
  const problems = placeholderProblems({ steps, draft });
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes(PLACEHOLDER_MARK));
  assert.deepEqual(placeholderProblems({ steps, draft: { offered: true } }), []);
  const previewPlaceholder = prefixedQuiz();
  assert.ok(
    placeholderProblems({
      steps,
      previews: {
        ...previewPlaceholder.previews,
        'quiz_demo_1:step_1': '<h2>Question to be written</h2><button>Yes</button>',
      },
      draft: { offered: true },
    }).length > 0,
    'stored previews are inspected too',
  );
  assert.ok(
    placeholderProblems({
      steps: { ...steps, frame: { ...steps.frame, frame_name: 'Frame to be written' } },
      draft: { offered: true },
    }).some((line) => line.includes(PLACEHOLDER_MARK)),
  );
  assert.ok(placeholderProblems({ steps, draft: { offered: false } }).length > 0);

  const calls: unknown[] = [];
  const outcome = await askToPublish(
    { steps, draft, now_ms: NOW_MS },
    {
      run_command: async (command) => {
        calls.push(command);
        return { state: 'done' };
      },
    },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.command, null);
  assert.equal(calls.length, 0, 'a placeholder draft sends no ask-for-yes');
  assert.ok((outcome.message ?? '').includes(PLACEHOLDER_NOTE_PREFIX));
  assert.ok((outcome.message ?? '').includes(PLACEHOLDER_MARK));

  const previewsWithPlaceholder = {
    'quiz_demo_1:step_1': '<h2>Question to be written</h2><button>Answer to be written</button>',
  };
  const previewProblems = placeholderProblems({ steps, previews: previewsWithPlaceholder, draft: { offered: true } });
  assert.ok(previewProblems.some((line) => line.includes('quiz_demo_1:step_1')));
  const previewOutcome = await askToPublish(
    { steps, previews: previewsWithPlaceholder, draft: { offered: true }, now_ms: NOW_MS },
    {
      run_command: async (command) => {
        calls.push(command);
        return { state: 'done' };
      },
    },
  );
  assert.equal(previewOutcome.ok, false);
  assert.equal(calls.length, 0);

  const blockedHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_draft: draft,
  });
  assert.match(blockedHtml, /<button[^>]*data-command="approval\.ask"[^>]*disabled=""/);
  assert.ok(blockedHtml.includes(PLACEHOLDER_NOTE_PREFIX));
  assert.ok(blockedHtml.includes(PLACEHOLDER_MARK));
  assert.ok(blockedHtml.includes('title="'));

  const openHtml = renderView({ quiz_id: 'quiz_demo_1', initial_steps: steps, initial_draft: { offered: true } });
  const askButton = /<button[^>]*data-command="approval\.ask"[^>]*>/.exec(openHtml)?.[0] ?? '';
  assert.ok(askButton.includes(ASK_PUBLISH_LABEL) || openHtml.includes(ASK_PUBLISH_LABEL));
  assert.ok(!askButton.includes('disabled'), 'the button is offered when no placeholder remains');
  assert.ok(!openHtml.includes(PLACEHOLDER_NOTE_PREFIX));

  // A step added with placeholder words blocks the offer at once.
  const addEngine = fakeStepEngine(steps);
  const added = await sendStepCommand('add', steps, { kind: 'step', step_id: 'step_1' }, { offered: true }, {
    run_command: addEngine.run_command,
    now_ms: NOW_MS,
  });
  assert.ok(added.ok);
  if (added.ok) {
    const nextProblems = placeholderProblems({ steps: added.steps, draft: added.draft });
    assert.ok(nextProblems.length > 0);
    const nextAsk = await askToPublish({ steps: added.steps, draft: added.draft, now_ms: NOW_MS }, {
      run_command: async () => ({ state: 'done' }),
    });
    assert.equal(nextAsk.ok, false);
    assert.equal(nextAsk.command, null);
  }
});

// ---------------------------------------------------------------------------
// Controls, slots and lane hygiene.
// ---------------------------------------------------------------------------

test('F84 top bar: Discard, the three-dot menu and the map/publish controls are present and safe', () => {
  const steps = fixtureSteps();
  const html = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    campaign_href: '/c/chat_demo_1',
    convert_and_flow_url: 'https://www.example.com/quiz',
    quiz_installed: true,
  });
  assert.ok(html.includes(DISCARD_LABEL));
  assert.ok(html.includes('data-command="discard"'));
  assert.ok(html.includes('data-menu="quiz-more"'));
  const convertLabelHtml = OPEN_CONVERT_FLOW_LABEL.replace(/&/g, '&amp;');
  assert.ok(html.includes(OPEN_CAMPAIGN_LABEL));
  assert.ok(html.includes('href="/c/chat_demo_1"'));
  assert.ok(html.includes(convertLabelHtml));
  assert.ok(html.includes('href="https://www.example.com/quiz"'));

  const uninstalled = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    campaign_href: '/c/chat_demo_1',
    convert_and_flow_url: 'https://www.example.com/quiz',
    quiz_installed: false,
  });
  assert.ok(uninstalled.includes(OPEN_CAMPAIGN_LABEL));
  assert.ok(!uninstalled.includes(convertLabelHtml), 'Convert & Flow opens only once installed');

  const unsafe = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    campaign_href: 'javascript:alert(1)',
    convert_and_flow_url: 'http://www.example.com/quiz',
    quiz_installed: true,
  });
  assert.ok(!unsafe.includes('javascript:'));
  assert.ok(!unsafe.includes('http://www.example.com/quiz'));

  const discardState = quizReducer(initialQuizState({ steps }), { type: 'discard', message: DISCARDED_NOTE });
  assert.equal(discardState.notice, DISCARDED_NOTE);
  const discardedHtml = renderView({
    quiz_id: 'quiz_demo_1',
    initial_steps: steps,
    initial_state: discardState,
  });
  assert.ok(discardedHtml.includes(DISCARDED_NOTE));

  const phoneHtml = renderView({ quiz_id: 'quiz_demo_1', initial_steps: steps, phone: true });
  assert.ok(!phoneHtml.includes('aria-label="Desktop"'), 'devices hide on a phone');
  assert.ok(phoneHtml.includes(LAST_STEP_LABEL));
});

test('F84 lane hygiene: owned paths exist, slots are stand-ins, no absolute paths, no colours, no network in preview', () => {
  assert.ok(existsSync(QUIZ_LIB));
  assert.ok(existsSync(QUIZ_COMPONENT));
  assert.ok(existsSync(QUIZ_PAGE));
  assert.ok(existsSync(join(srcDir, 'app/q')));
  assert.ok(existsSync(join(srcDir, 'components/quiz')));

  const libSource = readFileSync(QUIZ_LIB, 'utf8');
  const componentSource = readFileSync(QUIZ_COMPONENT, 'utf8');
  const pageSource = readFileSync(QUIZ_PAGE, 'utf8');
  for (const [name, source] of [
    ['quiz.ts', libSource],
    ['QuizStepView.tsx', componentSource],
    ['page.tsx', pageSource],
  ] as const) {
    assert.ok(!/\bfetch\s*\(/.test(source), `${name} makes no network call`);
    assert.ok(!/XMLHttpRequest|sendBeacon|WebSocket/.test(source), `${name} opens no connection`);
    assert.ok(!/process\.env/.test(source), `${name} reads no environment value`);
    assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(source), `${name} reads no browser storage`);
    const volumeRoot = ['', 'Volumes', ''].join('/');
    const homeRoot = ['', 'Users', ''].join('/');
    assert.ok(!source.includes(volumeRoot), `${name} has no volume path`);
    assert.ok(!source.includes(homeRoot), `${name} has no home path`);
  }
  assert.ok(!/from ['"][^'"]*(lib\/starters|components\/editor|components\/map|lib\/preview)['"]/.test(componentSource));
  assert.ok(componentSource.includes('EDITOR_FRAME_SLOT'));
  assert.ok(componentSource.includes('MAP_VIEW_SLOT'));
  assert.ok(componentSource.includes('data-slot'));
  assert.equal(EDITOR_FRAME_SLOT, 'editor-frame');
  assert.equal(MAP_VIEW_SLOT, 'map-view');
  assert.ok(pageSource.includes('QuizStepView'));
  assert.ok(!/from ['"][^'"]*tests\/fixtures/.test(libSource + componentSource + pageSource));
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(QUIZ_CSS), 'CSS writes no hex colour');
  assert.ok(!/rgba?\(|hsla?\(/.test(QUIZ_CSS), 'CSS writes no colour function');
  assert.ok(QUIZ_CSS.includes('var(--fs-'));
  assert.equal(previewIsEnd(fixtureSteps(), fixtureMap(), 'box_step_1'), false);
  assert.equal(previewIsEnd(fixtureSteps(), fixtureMap(), 'box_end'), true);
  assert.equal(previewEndName(fixtureSteps(), fixtureMap(), 'box_step_1'), '');
});

// ---------------------------------------------------------------------------
// ICC-4 — the /q host loads the stored steps and map instead of staying on the
// loading card.
// ---------------------------------------------------------------------------

function storedDraftBody(): Record<string, unknown> {
  return {
    title: 'Frame',
    intro: 'A short quiz.',
    skip_label: 'Skip this question',
    offered: true,
    questions: [
      { id: 'step_1', question: 'Question one', required: true, options: [{ id: 'yes', label: 'Yes' }] },
      {
        id: 'step_2',
        question: 'Question two',
        required: true,
        options: [
          { id: 'always', label: 'Always' },
          { id: 'notyet', label: 'Not yet' },
        ],
      },
    ],
    audiences: [{ tag: 'solo', name: 'solo owners', page_key: 'solo' }],
    default: { page_key: 'main' },
    default_key: 'default',
    answer_paths: [
      { answers: ['yes', 'always'], result: 'solo' },
      { answers: ['yes', 'notyet'], result: 'default' },
    ],
    previews: {
      frame: { preview_page: 'quiz_demo_1:frame', html: '<h1>Frame</h1>' },
      steps: [
        { preview_page: 'quiz_demo_1:step_1', html: '<h2>Question one</h2>' },
        { preview_page: 'quiz_demo_1:step_2', html: '<h2>Question two</h2>' },
      ],
    },
    placeholder_words: [],
    publish_blocked: false,
  };
}

function quizRecordRow(companyId = 'company-a', revision = 2): Record<string, unknown> {
  return {
    client_id: companyId,
    record_id: 'quiz_demo_1',
    revision,
    run_id: 'run_demo_1',
    seq: 4,
    text: JSON.stringify({
      schema_version: '1.0',
      client_id: companyId,
      run_id: 'run_demo_1',
      kind: 'quiz',
      record_id: 'quiz_demo_1',
      revision,
      body: storedDraftBody(),
    }),
  };
}

function cardEventRow(seq: number, content: unknown, companyId = 'company-a'): Record<string, unknown> {
  return {
    client_id: companyId,
    event_id: `evt_${seq}`,
    seq,
    run_id: 'run_demo_1',
    kind: 'card_event',
    text: JSON.stringify({
      schema_version: '1.0',
      client_id: companyId,
      run_id: 'run_demo_1',
      event_id: `evt_${seq}`,
      kind: 'card_event',
      event_type: 'card',
      occurred_at: NOW_TIME,
      content,
    }),
  };
}

function fakeQuizDb(tables: Record<string, Record<string, unknown>[]>, ignoreFilters = false): QuizDbClient {
  const db = {
    schema(name: string) {
      assert.equal(name, 'ufa');
      return db;
    },
    from(table: string) {
      const rows = [...(tables[table] ?? [])];
      const filters: Array<[string, unknown]> = [];
      let orderColumn: string | null = null;
      let ascending = true;
      let limit: number | null = null;
      const query = {
        select() {
          return query;
        },
        eq(column: string, value: unknown) {
          filters.push([column, value]);
          return query;
        },
        order(column: string, options?: { ascending?: boolean }) {
          orderColumn = column;
          ascending = options?.ascending !== false;
          return query;
        },
        limit(count: number) {
          limit = count;
          return query;
        },
        then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
          onfulfilled?: ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          let out = [...rows];
          if (!ignoreFilters) {
            for (const [column, value] of filters) out = out.filter((row) => row[column] === value);
            if (orderColumn) {
              const column = orderColumn;
              out.sort((left, right) => {
                const a = left[column];
                const b = right[column];
                if (a === b) return 0;
                return (Number(a) < Number(b) ? -1 : 1) * (ascending ? 1 : -1);
              });
            }
            if (limit !== null) out = out.slice(0, limit);
          }
          return Promise.resolve({ data: out, error: null }).then(onfulfilled, onrejected);
        },
      };
      return query;
    },
  };
  return db;
}

function storedFixtureData() {
  return storedQuizFromRows({
    quizId: 'quiz_demo_1',
    recordRows: [quizRecordRow()],
    eventRows: [cardEventRow(5, fixtureSteps()), cardEventRow(6, fixtureMap())],
    companyId: 'company-a',
  });
}

test('ICC-4: the stored quiz record builds the steps column and a walkable map when no card event is stored', () => {
  const steps = quizStepsFromDraft(storedDraftBody(), 'quiz_demo_1', 2);
  assert.ok(steps);
  assert.deepEqual(quizStepsSchema.parse(steps), steps);
  assert.equal(steps?.revision, 2);
  assert.equal(steps?.frame.frame_page, 'quiz_demo_1:frame');
  assert.deepEqual(steps?.steps.map((step) => step.step_id), ['step_1', 'step_2']);
  assert.deepEqual(steps?.steps.map((step) => step.step_name), ['Question one', 'Question two']);
  assert.equal(steps?.steps[0].preview_page, 'quiz_demo_1:step_1');

  const map = quizMapFromDraft(storedDraftBody(), 'quiz_demo_1');
  assert.ok(map);
  assert.deepEqual(mapSchema.parse(map), map);
  assert.deepEqual(map?.boxes.map((box) => box.box_name), [
    'Question one',
    'Question two',
    'Audience page: solo owners',
    'Default page: main',
  ]);
  assert.deepEqual(map?.connections.map((connection) => connection.label), [
    'Always',
    'Answer: Always',
    'Answer: Not yet',
  ]);

  const paths = walkAllPaths(steps, map);
  assert.equal(paths.length, 2, 'every derived answer path can be walked');
  assert.deepEqual(paths.map((path) => path.end_name).sort(), ['Audience page: solo owners', 'Default page: main']);
  assert.equal(previewStartBox(steps, map), 'step:step_1');
  assert.equal(previewIsEnd(steps, map, 'audience:solo'), true);
  assert.equal(previewEndName(steps, map, 'audience:solo'), 'Audience page: solo owners');
  assert.equal(previewIsEnd(steps, map, 'step:step_2'), false);

  const previews = previewsFromDraft(storedDraftBody());
  assert.equal(previews?.['quiz_demo_1:frame'], '<h1>Frame</h1>');
  assert.equal(previews?.['quiz_demo_1:step_1'], '<h2>Question one</h2>');
  assert.equal(previewsFromDraft({ previews: { frame: { preview_page: 'quiz_demo_1:frame', file: 'quiz-view/q/frame/r2.html' } } }), null);

  assert.deepEqual(draftFromDraft(storedDraftBody()), { offered: true });
  const blocked = draftFromDraft({
    ...storedDraftBody(),
    publish_blocked: true,
    placeholder_words: [{ step_id: 'step_1', field: 'question 1', words: 'to be written' }],
  });
  assert.equal(blocked.offered, false);
  assert.ok((blocked.placeholder_words ?? []).some((line) => line.includes('question 1') && line.includes(PLACEHOLDER_MARK)));
});

test('ICC-4: stored quiz_steps and map card events win and rows of another company are refused', () => {
  const steps = fixtureSteps();
  const map = fixtureMap();
  const events = [cardEventRow(5, steps), cardEventRow(6, map)];
  assert.deepEqual(storedQuizStepsFromEvents(events, 'quiz_demo_1', 'company-a'), steps);
  assert.deepEqual(storedQuizMapFromEvents(events, 'quiz_demo_1', 'company-a'), map);
  assert.equal(storedQuizStepsFromEvents(events, 'quiz_demo_1', 'company-b'), null);
  assert.equal(storedQuizMapFromEvents(events, 'quiz_demo_1', 'company-b'), null);

  const data = storedFixtureData();
  assert.ok(data);
  assert.deepEqual(data?.initial_steps, steps);
  assert.deepEqual(data?.initial_map, map);
  assert.equal(data?.previews?.['quiz_demo_1:step_1'], '<h2>Question one</h2>');
  assert.equal(data?.campaign_run_id, 'run_demo_1');

  const fallback = storedQuizFromRows({
    quizId: 'quiz_demo_1',
    recordRows: [quizRecordRow()],
    eventRows: [],
    companyId: 'company-a',
  });
  assert.ok(fallback?.initial_steps);
  assert.ok(fallback?.initial_map);
  assert.equal(fallback?.initial_steps?.steps.length, 2);

  assert.equal(
    storedQuizFromRows({ quizId: 'quiz_demo_1', recordRows: [quizRecordRow('company-b')], eventRows: [], companyId: 'company-a' }),
    null,
  );
});

test('ICC-4: readStoredQuiz reads the latest quiz record and its events for the company only', async () => {
  const client = fakeQuizDb(
    {
      records: [quizRecordRow('company-a', 2), quizRecordRow('company-b', 5)],
      events: [cardEventRow(9, fixtureSteps(), 'company-b'), cardEventRow(6, fixtureMap()), cardEventRow(5, fixtureSteps())],
    },
    true,
  );
  const data = await readStoredQuiz(client, 'company-a', 'quiz_demo_1');
  assert.ok(data);
  assert.deepEqual(data?.initial_steps, fixtureSteps());
  assert.deepEqual(data?.initial_map, fixtureMap());
  assert.equal(await readStoredQuiz(client, 'company-c', 'quiz_demo_1'), null);
  assert.equal(await readStoredQuiz(client, 'company-a', 'bad/id'), null);

  const failing = {
    schema() {
      return failing;
    },
    from() {
      const query = {
        select: () => query,
        eq: () => query,
        order: () => query,
        limit: () => query,
        then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
          onfulfilled?: ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          return Promise.resolve({ data: null, error: { message: 'refused' } }).then(onfulfilled, onrejected);
        },
      };
      return query;
    },
  };
  assert.equal(await readStoredQuiz(failing, 'company-a', 'quiz_demo_1'), null);
});

test('ICC-4: GET /q/:quiz/steps returns stored steps and map; POST handles read commands and refuses changes', async () => {
  const data = storedFixtureData();
  assert.ok(data);
  const claims = {
    company_id: 'company-a',
    owner_id: 'company-a',
    role: 'owner' as const,
    expires_at: '2026-12-24T00:00:00Z',
    app_on: true,
  };
  const calls: string[] = [];
  const deps: QuizRouteDeps = {
    verifier: {
      verify: async (token) =>
        token === 'good-token' ? { ok: true, claims } : { ok: false },
    },
    readQuiz: async (companyId, quizId) => {
      calls.push(`${companyId}:${quizId}`);
      return companyId === 'company-a' && quizId === 'quiz_demo_1' ? data : null;
    },
    now: () => new Date(NOW_MS),
  };
  const handlers = makeQuizHandlers(() => deps);
  const context = { params: Promise.resolve({ quiz: 'quiz_demo_1' }) };
  const url = 'https://app.invalid/q/quiz_demo_1/steps';
  const authHeaders = { [SESSION_HEADER]: 'good-token' };

  const noSession = await handlers.get(new Request(url), context);
  assert.equal(noSession.status, 401);
  const badSession = await handlers.get(new Request(url, { headers: { [SESSION_HEADER]: 'bad-token' } }), context);
  assert.equal(badSession.status, 401);

  const answer = await handlers.get(new Request(url, { headers: authHeaders }), context);
  assert.equal(answer.status, 200);
  const body = (await answer.json()) as { ok: boolean; data: { initial_steps: unknown; initial_map: unknown } };
  assert.equal(body.ok, true);
  assert.deepEqual(body.data.initial_steps, fixtureSteps());
  assert.deepEqual(body.data.initial_map, fixtureMap());
  assert.ok(calls.includes('company-a:quiz_demo_1'));

  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: 'good-token' })}`;
  const cookieAnswer = await handlers.get(new Request(url, { headers: { cookie } }), context);
  assert.equal(cookieAnswer.status, 200);

  const unknownQuiz = await handlers.get(
    new Request('https://app.invalid/q/quiz_other/steps', { headers: authHeaders }),
    { params: Promise.resolve({ quiz: 'quiz_other' }) },
  );
  assert.equal(unknownQuiz.status, 404);
  const badId = await handlers.get(
    new Request('https://app.invalid/q/bad%2Fid/steps', { headers: authHeaders }),
    { params: Promise.resolve({ quiz: 'bad/id' }) },
  );
  assert.equal(badId.status, 400);

  const unavailableAnswer = await makeQuizHandlers(() => null).get(
    new Request(url, { headers: authHeaders }),
    context,
  );
  assert.equal(unavailableAnswer.status, 503);

  const offHandlers = makeQuizHandlers(() => ({
    ...deps,
    verifier: { verify: async () => ({ ok: true, claims: { ...claims, app_on: false } }) },
  }));
  const offAnswer = await offHandlers.get(new Request(url, { headers: authHeaders }), context);
  assert.equal(offAnswer.status, 404);
  assert.equal(((await offAnswer.json()) as { refusal: string }).refusal, 'not_found');

  const post = (payload: unknown) =>
    handlers.post(
      new Request(url, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      context,
    );

  const mapAnswer = await post({
    command: { action: 'map.read', inputs: { target: { target_kind: 'quiz', target_id: 'quiz_demo_1' } } },
  });
  const mapJson = (await mapAnswer.json()) as { state: string; details: unknown; observed_at: string };
  assert.equal(mapAnswer.status, 200);
  assert.equal(mapJson.state, 'done');
  assert.deepEqual(mapJson.details, fixtureMap());
  assert.equal(mapJson.observed_at, '2026-12-23T12:00:00Z');

  const stepsAnswer = await post({
    command: { name: 'quiz.step_pages', input: { page: 'quiz_demo_1', revision: 2 } },
  });
  const stepsJson = (await stepsAnswer.json()) as { state: string; details: unknown };
  assert.equal(stepsJson.state, 'done');
  assert.deepEqual(stepsJson.details, fixtureSteps());

  const changeAnswer = await post({
    command: { name: 'quiz.add_step', input: { page: 'quiz_demo_1', revision: 2, block_id: 'step_1' } },
  });
  const changeJson = (await changeAnswer.json()) as { state: string; message: string };
  assert.equal(changeJson.state, 'refused');
  assert.match(changeJson.message, /needs the quiz engine/);

  const wrongMap = await post({
    command: { action: 'map.read', inputs: { target: { target_kind: 'quiz', target_id: 'quiz_other' } } },
  });
  assert.equal(((await wrongMap.json()) as { state: string }).state, 'refused');

  const companyBody = await post({ company_id: 'company-b', command: { name: 'quiz.step_pages', input: {} } });
  assert.equal(companyBody.status, 400);
  const malformed = await post({ command: { nope: true } });
  assert.equal(malformed.status, 400);
});

test('ICC-4: the quiz host forwards stored steps, map, previews and run_command; the /q page hands stored data over', async () => {
  const { steps, previews } = prefixedQuiz();
  const map = fixtureMap();
  const html = renderToStaticMarkup(
    createElement(QuizStepViewHost, {
      quiz_id: 'quiz_demo_1',
      initial_steps: steps,
      initial_map: map,
      previews,
      initial_draft: { offered: false, placeholder_words: [`question 1 still carries placeholder words marked "${PLACEHOLDER_MARK}".`] },
    }),
  );
  assert.ok(html.includes('data-screen="quiz"'));
  assert.ok(html.includes(STEPS_HEADING));
  assert.ok(html.includes('Question one'));
  assert.ok(html.includes('data-step-id="step_1"'));
  assert.ok(html.includes(WORDS_HEADING), 'the stored previews reach the words editor');
  assert.ok(html.includes(SAVE_WORDS_LABEL));
  assert.ok(html.includes(PLACEHOLDER_NOTE_PREFIX), 'the stored draft blocks the publish offer');
  assert.ok(!html.includes(OPENING_QUIZ_LABEL));

  const pageSource = readFileSync(QUIZ_PAGE, 'utf8');
  assert.ok(pageSource.includes('loadStoredQuizForPage'));
  for (const prop of [
    'initial_steps={stored?.initial_steps',
    'initial_map={stored?.initial_map',
    'previews={stored?.previews',
    'initial_draft={stored?.initial_draft',
    'initial_history={stored?.initial_history',
  ]) {
    assert.ok(pageSource.includes(prop), `/q page passes ${prop}`);
  }
  const hostSource = readFileSync(join(srcDir, 'app/q/[quiz]/quiz-host.tsx'), 'utf8');
  for (const piece of ['initial_steps={steps}', 'initial_map={map}', 'run_command={run_command}', '/steps']) {
    assert.ok(hostSource.includes(piece), `quiz host carries ${piece}`);
  }

  const element = (await QuizPage({ params: Promise.resolve({ quiz: 'quiz_demo_1' }) })) as unknown as {
    props: { quiz_id: string; initial_steps: unknown };
  };
  assert.equal(element.props.quiz_id, 'quiz_demo_1');
  assert.equal(element.props.initial_steps, null);
  const loading = renderToStaticMarkup(element as unknown as ReactNode);
  assert.ok(loading.includes(OPENING_QUIZ_LABEL));
});

// ---------------------------------------------------------------------------
// ICC-4 repair: the host must adopt steps/map that arrive after the first draw.
// The unit suite has no DOM package, so this small DOM lets react-dom/client
// mount the host and run its effects in Node.
// ---------------------------------------------------------------------------

type FakeDocument = FakeNode & {
  defaultView: Record<string, unknown> | null;
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  activeElement: FakeElement | null;
  createElement(tag: string): FakeElement;
  createElementNS(namespace: string, tag: string): FakeElement;
  createTextNode(text: string): FakeNode;
  createComment(text: string): FakeNode;
  createDocumentFragment(): FakeNode;
};

function makeFakeStyle(): Record<string, unknown> {
  const style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      style[name] = value;
    },
    removeProperty(name: string) {
      const old = style[name];
      delete style[name];
      return old;
    },
    getPropertyValue(name: string) {
      return style[name] ?? '';
    },
    cssText: '',
  };
  return style;
}

class FakeNode {
  ownerDocument: FakeNode | null;
  nodeType: number;
  nodeName: string;
  nodeValue: string | null = null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];

  constructor(ownerDocument: FakeNode | null, nodeType: number, nodeName: string) {
    this.ownerDocument = ownerDocument;
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    const parent = this.parentNode;
    if (!parent) return null;
    return parent.childNodes[parent.childNodes.indexOf(this) + 1] ?? null;
  }

  get previousSibling(): FakeNode | null {
    const parent = this.parentNode;
    if (!parent) return null;
    const index = parent.childNodes.indexOf(this);
    return index > 0 ? parent.childNodes[index - 1] : null;
  }

  get firstElementChild(): FakeNode | null {
    return this.childNodes.find((child) => child.nodeType === 1) ?? null;
  }

  get children(): FakeNode[] {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string | number | null) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const text = value === null || value === undefined ? '' : String(value);
    if (text.length > 0) {
      const node = new FakeNode(this.ownerDocument, 3, '#text');
      node.nodeValue = text;
      this.appendChild(node);
    }
  }

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node) {
      if (node === this.ownerDocument) return true;
      node = node.parentNode;
    }
    return false;
  }

  appendChild<T extends FakeNode>(child: T): T {
    this.insertBefore(child, null);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (child.nodeType === 11) {
      for (const part of [...child.childNodes]) this.insertBefore(part, before);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = before ? this.childNodes.indexOf(before) : -1;
    if (index === -1) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  replaceChild<T extends FakeNode>(next: T, previous: FakeNode): T {
    this.insertBefore(next, previous);
    this.removeChild(previous);
    return next;
  }

  contains(node: FakeNode | null): boolean {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, unknown> = makeFakeStyle();
  private valueField: string | null = null;
  private checkedField = false;

  constructor(ownerDocument: FakeNode | null, tagName: string) {
    super(ownerDocument, 1, tagName.toUpperCase());
    this.tagName = this.nodeName;
    this.localName = tagName.toLowerCase();
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  setAttributeNS(_namespace: string, name: string, value: unknown): void {
    this.setAttribute(name, value);
  }

  removeAttributeNS(_namespace: string, name: string): void {
    this.removeAttribute(name);
  }

  get className(): string {
    return this.getAttribute('class') ?? '';
  }

  set className(value: string) {
    this.setAttribute('class', value);
  }

  get id(): string {
    return this.getAttribute('id') ?? '';
  }

  set id(value: string) {
    this.setAttribute('id', value);
  }

  get value(): string {
    return this.valueField ?? this.getAttribute('value') ?? '';
  }

  set value(value: string) {
    this.valueField = String(value);
  }

  get checked(): boolean {
    return this.checkedField;
  }

  set checked(value: boolean) {
    this.checkedField = Boolean(value);
  }

  get disabled(): boolean {
    return this.attributes.has('disabled');
  }

  set disabled(value: boolean) {
    if (value) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }

  get type(): string {
    return this.getAttribute('type') ?? '';
  }

  set type(value: string) {
    this.setAttribute('type', value);
  }

  get href(): string {
    return this.getAttribute('href') ?? '';
  }

  set href(value: string) {
    this.setAttribute('href', value);
  }

  get src(): string {
    return this.getAttribute('src') ?? '';
  }

  set src(value: string) {
    this.setAttribute('src', value);
  }

  get srcDoc(): string {
    return this.getAttribute('srcdoc') ?? '';
  }

  set srcDoc(value: string) {
    this.setAttribute('srcdoc', value);
  }

  get srcdoc(): string {
    return this.getAttribute('srcdoc') ?? '';
  }

  set srcdoc(value: string) {
    this.setAttribute('srcdoc', value);
  }

  get title(): string {
    return this.getAttribute('title') ?? '';
  }

  set title(value: string) {
    this.setAttribute('title', value);
  }

  get contentWindow(): null {
    return null;
  }

  focus(): void {}
  blur(): void {}
  click(): void {}
}

function installFakeDom(): { document: FakeDocument; window: Record<string, unknown> } {
  const document = new FakeNode(null, 9, '#document') as FakeDocument;
  document.ownerDocument = document;
  document.documentElement = new FakeElement(document, 'html');
  document.body = new FakeElement(document, 'body');
  document.head = new FakeElement(document, 'head');
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  document.appendChild(document.documentElement);
  document.activeElement = document.body;
  document.createElement = (tag) => new FakeElement(document, tag);
  document.createElementNS = (_namespace, tag) => new FakeElement(document, tag);
  document.createTextNode = (text) => {
    const node = new FakeNode(document, 3, '#text');
    node.nodeValue = String(text);
    return node;
  };
  document.createComment = (text) => {
    const node = new FakeNode(document, 8, '#comment');
    node.nodeValue = String(text);
    return node;
  };
  document.createDocumentFragment = () => new FakeNode(document, 11, '#document-fragment');
  const window: Record<string, unknown> = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    getComputedStyle: () => makeFakeStyle(),
    navigator: { userAgent: 'node' },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    HTMLIFrameElement: class {},
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    HTMLSelectElement: class {},
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    Document: class {},
  };
  document.defaultView = window;
  return { document, window };
}

test('ICC-4 repair: a mounted quiz host adopts the fetched steps and still draws server steps on first render', async () => {
  const { steps } = prefixedQuiz();
  const map = fixtureMap();
  const savedFetch = globalThis.fetch;
  const globals = globalThis as unknown as Record<string, unknown>;
  const savedDocument = globals.document;
  const savedWindow = globals.window;
  const savedActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const { document, window } = installFakeDom();
  globals.document = document;
  globals.window = window;
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  let releaseSteps: (() => void) | null = null;
  const stepsGate = new Promise<void>((resolve) => {
    releaseSteps = resolve;
  });
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.endsWith('/q/quiz_demo_1/steps')) {
      await stepsGate;
      return new Response(JSON.stringify({ ok: true, data: { initial_steps: steps, initial_map: map } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // Preview loads stay pending: this test is about the steps route only.
    return new Promise<Response>(() => {});
  }) as typeof fetch;

  const roots: Array<ReturnType<typeof createRoot>> = [];
  async function mount(props: Parameters<typeof QuizStepViewHost>[0]): Promise<FakeElement> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: ReturnType<typeof createRoot> | null = null;
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(createElement(QuizStepViewHost, props));
    });
    roots.push(root as unknown as ReturnType<typeof createRoot>);
    return container;
  }

  try {
    const stored = await mount({ quiz_id: 'quiz_demo_1', initial_steps: steps, initial_map: map });
    assert.ok(stored.textContent.includes(STEPS_HEADING), 'server steps draw on the first render');
    assert.ok(stored.textContent.includes('Question 1'));
    assert.ok(!stored.textContent.includes(OPENING_QUIZ_LABEL));
    assert.ok(!calls.some((call) => call.includes('/q/quiz_demo_1/steps')), 'server steps need no steps request');

    const live = await mount({ quiz_id: 'quiz_demo_1' });
    assert.ok(live.textContent.includes(OPENING_QUIZ_LABEL), 'the loading card shows before the route answers');
    assert.ok(!live.textContent.includes(STEPS_HEADING));
    assert.ok(calls.includes('GET /q/quiz_demo_1/steps'), 'the host asks the steps route for the missing steps');

    await act(async () => {
      releaseSteps?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(!live.textContent.includes(OPENING_QUIZ_LABEL), 'the loading card is replaced once the route answers');
    assert.ok(live.textContent.includes(STEPS_HEADING), 'the fetched steps are drawn');
    assert.ok(live.textContent.includes('Question 1'), 'the fetched step card is drawn');
  } finally {
    for (const root of roots) {
      await act(async () => {
        root.unmount();
      });
    }
    globalThis.fetch = savedFetch;
    if (savedDocument === undefined) delete globals.document;
    else globals.document = savedDocument;
    if (savedWindow === undefined) delete globals.window;
    else globals.window = savedWindow;
    if (savedActEnvironment === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
    else globals.IS_REACT_ACT_ENVIRONMENT = savedActEnvironment;
  }
});
