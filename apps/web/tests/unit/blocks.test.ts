import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EditorBlocks, SwapPictureWindow, BLOCKS_CSS } from '../../src/components/blocks';
import {
  APP_COMMANDS,
  appCommandSchema,
  blockMapSchema,
  type AppCommand,
  type BlockMap,
} from '../../src/lib/contract';
import {
  ASK_SENTENCE_PREFIX,
  BLOCK_TEXT,
  CORNER_MESSAGE,
  ENGINE_DOWN_MESSAGE,
  ENGINE_REFUSED_MESSAGE,
  F82_COMMAND_NAMES,
  F82_STYLE_PROPERTIES,
  FIT_MESSAGE,
  FIT_VALUES,
  NO_EDIT_MESSAGE,
  OPACITY_MESSAGE,
  SECTION_COMMANDS,
  askAgentForGap,
  blocksReducer,
  buildSectionCommand,
  buildStyleCommand,
  buildSwapPictureCommand,
  checkStyleValue,
  confirmSectionDelete,
  deliverAgentEntry,
  dispatchBlockCommand,
  f82CommandSpecs,
  interpretCommandAnswer,
  makeInitialBlocksState,
  parseCornerInput,
  parseOpacityInput,
  pictureBlocks,
  pictureDefaultsFor,
  pointAndTellRequest,
  sectionBlocks,
  sectionGaps,
  selectedPicture,
  selectedSection,
  sendSectionAction,
  sendStyleChange,
  sendSwapPicture,
  stepPictureSelection,
  usableMediaItems,
  type AgentEntry,
  type BlocksState,
  type F82StyleProperty,
  type PictureDefaults,
  type SectionAction,
} from '../../src/lib/blocks';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const PAGE = 'run-a:solo:A';

const MAP: BlockMap = {
  page: PAGE,
  revision: 3,
  blocks: [
    { block_id: 'block_section_1', kind: 'section', parent_id: null, start: 0, end: 500 },
    { block_id: 'block_heading_1', kind: 'heading', parent_id: 'block_section_1', start: 10, end: 60 },
    { block_id: 'block_picture_1', kind: 'picture', parent_id: 'block_section_1', start: 100, end: 200 },
    { block_id: 'block_form_1', kind: 'form', parent_id: 'block_section_1', start: 210, end: 300 },
    { block_id: 'block_section_2', kind: 'section', parent_id: null, start: 500, end: 900 },
    { block_id: 'block_text_1', kind: 'text', parent_id: 'block_section_2', start: 510, end: 560 },
    { block_id: 'block_picture_2', kind: 'picture', parent_id: 'block_section_2', start: 600, end: 700 },
    { block_id: 'block_picture_3', kind: 'picture', parent_id: 'block_section_2', start: 750, end: 850 },
  ],
};

const SAMPLE_MAP: BlockMap = blockMapSchema.parse(
  JSON.parse(readFileSync(join(webRoot, 'tests/fixtures/block-map.json'), 'utf8')),
);

const DEFAULTS: PictureDefaults = pictureDefaultsFor();

type Runner = { calls: AppCommand[]; run: (command: AppCommand) => Promise<unknown> };

function recorder(answer?: unknown | ((command: AppCommand, count: number) => unknown)): Runner {
  const calls: AppCommand[] = [];
  return {
    calls,
    run: async (command: AppCommand) => {
      calls.push(command);
      if (typeof answer === 'function') return (answer as (c: AppCommand, n: number) => unknown)(command, calls.length);
      return answer ?? { state: 'done', message: 'Saved.', details: { revision: 4 } };
    },
  };
}

function renderBlocks(overrides: Partial<Parameters<typeof EditorBlocks>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(EditorBlocks, {
      page_ref: PAGE,
      revision: 3,
      block_map: MAP,
      ...overrides,
    }),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buttonTags(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*>/g)].map((match) => match[0]);
}

function buttonTag(html: string, ariaLabel: string): string {
  const tag = buttonTags(html).find((item) => item.includes(`aria-label="${ariaLabel}"`));
  assert.ok(tag, `button with name "${ariaLabel}" exists`);
  return tag;
}

function hasDisabled(html: string, ariaLabel: string): boolean {
  return /\sdisabled(=|\s|>)/.test(buttonTag(html, ariaLabel));
}

function sourceFile(relative: string): string {
  return readFileSync(join(webRoot, relative), 'utf8');
}

function commandInput(command: AppCommand): Record<string, unknown> {
  return command.input as Record<string, unknown>;
}

function target(block_id: string, revision = 3) {
  return { page_ref: PAGE, revision, block_id };
}

function stateWith(overrides: Partial<Parameters<typeof makeInitialBlocksState>[0]> = {}): BlocksState {
  return makeInitialBlocksState({
    revision: 3,
    selected_block_id: 'block_section_1',
    defaults: DEFAULTS,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// F82-A1 — each section action sends exactly one F67 command against the shown
// revision; the page then shows the revision the engine returns.
// ---------------------------------------------------------------------------

test('F82-A1: up, down, copy, hide, show and delete each send one F67 command against the shown revision', async () => {
  assert.deepEqual(SECTION_COMMANDS, {
    up: 'page.move_section_up',
    down: 'page.move_section_down',
    copy: 'page.copy_section',
    hide: 'page.hide_section',
    show: 'page.show_section',
    delete: 'page.delete_section',
  });
  assert.equal(blockMapSchema.safeParse(MAP).success, true, 'the test block map follows F64');

  for (const action of Object.keys(SECTION_COMMANDS) as SectionAction[]) {
    const fake = recorder({ state: 'done', message: `done ${action}`, details: { revision: 4 } });
    const result = await sendSectionAction(action, target('block_section_1'), fake.run);
    assert.equal(fake.calls.length, 1, `${action} sends exactly one command`);
    assert.deepEqual(fake.calls[0], {
      name: SECTION_COMMANDS[action],
      input: { page: PAGE, revision: 3, block_id: 'block_section_1' },
    });
    assert.equal(appCommandSchema.safeParse(fake.calls[0]).success, true, `${action} follows the app command contract`);
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.equal(result.revision, 4, `${action} returns the revision the engine returned`);
  }

  // Every command is an F67 page change and names the block, never the page.
  for (const action of Object.keys(SECTION_COMMANDS) as SectionAction[]) {
    const spec = APP_COMMANDS.find((item) => item.name === SECTION_COMMANDS[action]);
    assert.ok(spec, `${action} is in the app command list`);
    assert.equal(spec.piece, 'F67');
    assert.equal(spec.changes_page, true);
    assert.equal(spec.needs_model, false);
  }

  // The shown revision moves with the engine's answer, and the next command uses it.
  let state = stateWith({ selected_block_id: 'block_section_1' });
  state = blocksReducer(state, { type: 'start', action: 'up' });
  assert.equal(state.shown_revision, 3, 'no revision change before the engine answers');
  state = blocksReducer(state, { type: 'section_done', action: 'up', block_id: 'block_section_1', revision: 4, message: 'Moved section up.' });
  assert.equal(state.shown_revision, 4);
  const next = recorder({ state: 'done', message: 'Copied.', details: { revision: 5 } });
  await sendSectionAction('copy', target('block_section_1', state.shown_revision), next.run);
  assert.equal(commandInput(next.calls[0]).revision, 4, 'the next command is made against the revision shown');
});

test('F82-A1: up and down are greyed at the ends and the map helpers use top-level sections', () => {
  const list = sectionBlocks(MAP);
  assert.deepEqual(list.map((block) => block.block_id), ['block_section_1', 'block_section_2']);

  const first = selectedSection(MAP, 'block_section_1');
  assert.ok(first);
  assert.deepEqual([first.index, first.total, first.can_up, first.can_down], [0, 2, false, true]);
  const second = selectedSection(MAP, 'block_section_2');
  assert.ok(second);
  assert.deepEqual([second.index, second.total, second.can_up, second.can_down], [1, 2, true, false]);

  const only = selectedSection(SAMPLE_MAP, 'block_section_1');
  assert.ok(only);
  assert.deepEqual([only.total, only.can_up, only.can_down], [1, false, false]);
  assert.equal(selectedSection(MAP, 'block_picture_1'), null, 'a picture is not a section');
  assert.equal(selectedSection(MAP, 'block_heading_1'), null, 'a child block is not a top-level section');

  const firstHtml = renderBlocks({ selected_block_id: 'block_section_1' });
  assert.equal(hasDisabled(firstHtml, BLOCK_TEXT.up), true, 'up is greyed on the first section');
  assert.equal(hasDisabled(firstHtml, BLOCK_TEXT.down), false);
  const secondHtml = renderBlocks({ selected_block_id: 'block_section_2' });
  assert.equal(hasDisabled(secondHtml, BLOCK_TEXT.up), false);
  assert.equal(hasDisabled(secondHtml, BLOCK_TEXT.down), true, 'down is greyed on the last section');
  const oneHtml = renderBlocks({ block_map: SAMPLE_MAP, selected_block_id: 'block_section_1' });
  assert.equal(hasDisabled(oneHtml, BLOCK_TEXT.up), true);
  assert.equal(hasDisabled(oneHtml, BLOCK_TEXT.down), true);

  // Invalid input is refused before any command is sent.
  const bad = buildSectionCommand('up', target('../bad'));
  assert.equal(bad.ok, false);
});

test('F82-A1: the section bar offers the six F67 actions under their names', () => {
  const html = renderBlocks({
    selected_block_id: 'block_section_1',
    initial_state: { more_open: true },
  });
  for (const name of [BLOCK_TEXT.up, BLOCK_TEXT.down, BLOCK_TEXT.change, BLOCK_TEXT.delete, BLOCK_TEXT.more]) {
    assert.ok(buttonTag(html, name), `section bar has ${name}`);
  }
  assert.ok(html.includes('role="toolbar"'));
  assert.ok(html.includes('aria-label="Section actions"'));
  for (const text of [BLOCK_TEXT.copy_section, BLOCK_TEXT.hide_section, BLOCK_TEXT.show_section]) {
    assert.ok(html.includes(`>${text}<`), `the More menu offers ${text}`);
  }
  assert.ok(html.includes('role="menu"'));
});

// ---------------------------------------------------------------------------
// F82-A2 — corner, fit, opacity, show/hide and swap send one F68 command;
// out-of-range values cannot be entered; the two arrows only move selection.
// ---------------------------------------------------------------------------

test('F82-A2: corner, fit, opacity, show/hide and swap each send one F68 command', async () => {
  const cases: Array<{ property: F82StyleProperty; value: unknown; expected: unknown }> = [
    { property: 'corner', value: 0, expected: 0 },
    { property: 'corner', value: 12, expected: 12 },
    { property: 'corner', value: 48, expected: 48 },
    { property: 'fit', value: 'fill the box', expected: 'fill the box' },
    { property: 'fit', value: 'fit inside it', expected: 'fit inside it' },
    { property: 'opacity', value: 10, expected: 10 },
    { property: 'opacity', value: 55, expected: 55 },
    { property: 'opacity', value: 100, expected: 100 },
    { property: 'visible', value: false, expected: false },
    { property: 'visible', value: true, expected: true },
  ];
  for (const item of cases) {
    const fake = recorder({ state: 'done', message: 'Restyled.', details: { revision: 4 } });
    const result = await sendStyleChange(target('block_picture_1'), item.property, item.value, fake.run);
    assert.equal(fake.calls.length, 1, `${item.property}=${String(item.value)} sends exactly one command`);
    assert.deepEqual(fake.calls[0], {
      name: 'page.set_style',
      input: { page: PAGE, revision: 3, block_id: 'block_picture_1', property: item.property, value: item.expected },
    });
    assert.equal(appCommandSchema.safeParse(fake.calls[0]).success, true);
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.equal(result.revision, 4);
  }

  const swap = recorder({ state: 'done', message: 'Swapped.', details: { revision: 7 } });
  const swapped = await sendSwapPicture(target('block_picture_2'), 'media_upload_1', swap.run);
  assert.equal(swap.calls.length, 1, 'swap sends exactly one command');
  assert.deepEqual(swap.calls[0], {
    name: 'page.swap_picture',
    input: { page: PAGE, revision: 3, block_id: 'block_picture_2', media_ref: 'media_upload_1' },
  });
  assert.equal(swapped.ok, true);
  assert.equal(swapped.revision, 7);

  for (const name of ['page.set_style', 'page.swap_picture']) {
    const spec = APP_COMMANDS.find((item) => item.name === name);
    assert.ok(spec);
    assert.equal(spec.piece, 'F68');
    assert.equal(spec.changes_page, true);
    assert.equal(spec.needs_model, false);
  }
});

test('F82-A2: a value outside the contract range cannot be entered or sent', async () => {
  for (const [raw, expected] of [['0', 0], ['12', 12], ['48', 48], ['007', 7]] as const) {
    assert.equal(parseCornerInput(raw), expected);
  }
  for (const raw of ['-1', '49', '1.5', '', 'abc', '4.0', '12px', '999']) {
    assert.equal(parseCornerInput(raw), null, `corner rejects ${JSON.stringify(raw)}`);
  }
  for (const [raw, expected] of [['10', 10], ['55', 55], ['100', 100]] as const) {
    assert.equal(parseOpacityInput(raw), expected);
  }
  for (const raw of ['9', '101', '10.5', '', '-10', 'abc', '1e2']) {
    assert.equal(parseOpacityInput(raw), null, `opacity rejects ${JSON.stringify(raw)}`);
  }
  assert.deepEqual([...FIT_VALUES], ['fill the box', 'fit inside it']);
  assert.equal(checkStyleValue('corner', -1).ok, false);
  assert.equal(checkStyleValue('corner', 49).ok, false);
  assert.equal(checkStyleValue('corner', 12.5).ok, false);
  const lowOpacity = checkStyleValue('opacity', 9);
  assert.equal(lowOpacity.ok, false);
  if (!lowOpacity.ok) assert.equal(lowOpacity.message, OPACITY_MESSAGE);
  const badFit = checkStyleValue('fit', 'stretch');
  assert.equal(badFit.ok, false);
  if (!badFit.ok) assert.equal(badFit.message, FIT_MESSAGE);
  assert.equal(checkStyleValue('visible', 'yes').ok, false);

  const fake = recorder();
  const badValues: Array<[F82StyleProperty, unknown]> = [
    ['corner', -1],
    ['corner', 49],
    ['corner', 1.5],
    ['corner', '12'],
    ['opacity', 9],
    ['opacity', 101],
    ['opacity', 10.5],
    ['opacity', '50'],
    ['fit', 'stretch'],
    ['fit', 'mixed'],
    ['visible', 'yes'],
    ['visible', 1],
  ];
  for (const [property, value] of badValues) {
    const result = await sendStyleChange(target('block_picture_1'), property, value, fake.run);
    assert.equal(result.ok, false, `${property}=${String(value)} is refused`);
    assert.equal(result.sent, false, `${property}=${String(value)} sends nothing`);
  }
  const colourResult = await sendStyleChange(
    target('block_picture_1'),
    'colour' as F82StyleProperty,
    'a colour value',
    fake.run,
  );
  assert.equal(colourResult.ok, false);
  assert.equal(colourResult.sent, false);
  assert.equal(fake.calls.length, 0, 'no invalid style reaches the dispatcher');

  // The inputs carry the contract's bounds and a mixed fit where the page sets none.
  const html = renderBlocks({ selected_block_id: 'block_picture_1' });
  const cornerTag = html.match(/<input[^>]*aria-label="Corner radius"[^>]*>/)?.[0] ?? '';
  assert.ok(cornerTag.includes('min="0"') && cornerTag.includes('max="48"') && cornerTag.includes('step="1"'));
  const opacityTag = html.match(/<input[^>]*aria-label="Opacity"[^>]*>/)?.[0] ?? '';
  assert.ok(opacityTag.includes('min="10"') && opacityTag.includes('max="100"') && opacityTag.includes('step="1"'));
  assert.ok(html.includes('>Mixed<'));
  assert.ok(html.includes('>fill the box<') && html.includes('>fit inside it<'));
  assert.equal(html.includes(CORNER_MESSAGE), false, 'no error is shown before a value is typed');
});

test('F82-A2: the two arrows only move the selection to the previous or next picture and send nothing', () => {
  assert.deepEqual(pictureBlocks(MAP).map((block) => block.block_id), ['block_picture_1', 'block_picture_2', 'block_picture_3']);
  assert.equal(selectedPicture(MAP, 'block_picture_2')?.has_previous, true);
  assert.equal(selectedPicture(MAP, 'block_picture_2')?.has_next, true);

  const first = stepPictureSelection(MAP, 'block_picture_1', 'next');
  assert.deepEqual(first, { block_id: 'block_picture_2', moved: true });
  const middle = stepPictureSelection(MAP, 'block_picture_2', 'previous');
  assert.deepEqual(middle, { block_id: 'block_picture_1', moved: true });
  const last = stepPictureSelection(MAP, 'block_picture_3', 'next');
  assert.deepEqual(last, { block_id: 'block_picture_3', moved: false });
  const start = stepPictureSelection(MAP, 'block_picture_1', 'previous');
  assert.deepEqual(start, { block_id: 'block_picture_1', moved: false });

  const seen: Array<string | null> = [];
  const moved = stepPictureSelection(MAP, 'block_picture_1', 'next', (id) => seen.push(id));
  assert.equal(moved.moved, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], 'block_picture_2');
  stepPictureSelection(MAP, 'block_picture_3', 'next', (id) => seen.push(id));
  assert.equal(seen.length, 1, 'an arrow at the end selects nothing');
  assert.equal(seen[0], 'block_picture_2');

  // Moving the selection through the reducer leaves revision, busy and notice alone.
  const before = stateWith({ selected_block_id: 'block_picture_1', defaults: pictureDefaultsFor() });
  const after = blocksReducer(before, { type: 'select', block_id: 'block_picture_2', defaults: pictureDefaultsFor() });
  assert.equal(after.selected_block_id, 'block_picture_2');
  assert.equal(after.shown_revision, 3);
  assert.equal(after.busy, null);
  assert.equal(after.notice, null);

  const firstHtml = renderBlocks({ selected_block_id: 'block_picture_1' });
  assert.equal(hasDisabled(firstHtml, BLOCK_TEXT.previous_picture), true);
  assert.equal(hasDisabled(firstHtml, BLOCK_TEXT.next_picture), false);
  const lastHtml = renderBlocks({ selected_block_id: 'block_picture_3' });
  assert.equal(hasDisabled(lastHtml, BLOCK_TEXT.previous_picture), false);
  assert.equal(hasDisabled(lastHtml, BLOCK_TEXT.next_picture), true);

  // The arrow handler has no command runner at all.
  const source = sourceFile('src/components/blocks/EditorBlocks.tsx');
  const stepBlock = source.slice(source.indexOf('function stepPicture'), source.indexOf('function closeBar'));
  assert.ok(stepBlock.includes('stepPictureSelection'));
  assert.ok(!stepBlock.includes('run_command') && !stepBlock.includes('runSection') && !stepBlock.includes('runStyle'));
});

test('F82-A2: the picture bar shows the current style, show/hide and swap picture', () => {
  const mixed = renderBlocks({ selected_block_id: 'block_picture_1' });
  assert.ok(mixed.includes('aria-label="Picture actions"'));
  assert.ok(buttonTag(mixed, BLOCK_TEXT.hide_picture).includes('aria-pressed="false"'));
  assert.ok(mixed.includes('>Swap picture<'));
  assert.ok(mixed.includes('>Mixed<'));
  assert.ok(buttonTag(mixed, BLOCK_TEXT.swap_picture));
  assert.ok(buttonTag(mixed, BLOCK_TEXT.close_bar));

  const hidden = renderBlocks({ selected_block_id: 'block_picture_1', hidden_block_ids: ['block_picture_1'] });
  assert.ok(buttonTag(hidden, BLOCK_TEXT.show_picture).includes('aria-pressed="true"'));
  assert.ok(!buttonTag(hidden, BLOCK_TEXT.show_picture).includes('disabled'));

  const known = renderBlocks({
    selected_block_id: 'block_picture_1',
    picture_style: { fit: 'fit inside it', corner: 12, opacity: 80 },
  });
  assert.ok(known.includes('value="12"'));
  assert.ok(known.includes('value="80"'));
  assert.ok(known.includes('value="fit inside it"'));
  assert.ok(!known.includes('>Mixed<'));

  const styleState = blocksReducer(
    stateWith({ selected_block_id: 'block_picture_1', defaults: pictureDefaultsFor({ fit: 'fill the box', corner: 4, opacity: 50 }) }),
    { type: 'start', action: 'style:corner' },
  );
  assert.equal(styleState.shown_revision, 3, 'nothing changes before the engine answers');
  const done = blocksReducer(styleState, {
    type: 'style_done',
    property: 'corner',
    block_id: 'block_picture_1',
    value: 16,
    revision: 5,
    message: 'Changed corner.',
  });
  assert.equal(done.shown_revision, 5);
  assert.equal(done.corner_text, '16');
  assert.equal(done.applied_corner, 16);
  assert.equal(done.busy, null);

  // Show or hide: visible false hides the picture, visible true shows it again.
  let hid = stateWith({ selected_block_id: 'block_picture_1', defaults: pictureDefaultsFor() });
  hid = blocksReducer(hid, {
    type: 'style_done',
    property: 'visible',
    block_id: 'block_picture_1',
    value: false,
    revision: 4,
    message: 'Hidden.',
  });
  assert.deepEqual(hid.hidden_pictures, ['block_picture_1']);
  hid = blocksReducer(hid, {
    type: 'style_done',
    property: 'visible',
    block_id: 'block_picture_1',
    value: true,
    revision: 5,
    message: 'Shown.',
  });
  assert.deepEqual(hid.hidden_pictures, []);
});

// ---------------------------------------------------------------------------
// F82-A3 — delete asks once, the engine's refusal reason shows, and nothing
// on screen changes until the engine answers.
// ---------------------------------------------------------------------------

test('F82-A3: delete asks once, then sends one command; the engine refusal reason shows and nothing changes', async () => {
  const reason = "Deleting this section would remove the page's only form.";
  const unconfirmed = recorder();
  const asked = await confirmSectionDelete(false, target('block_section_1'), unconfirmed.run);
  assert.equal(asked.ok, false);
  assert.equal(asked.sent, false);
  assert.equal(unconfirmed.calls.length, 0, 'without the one confirmation nothing is sent');

  const refusedRunner = recorder({ state: 'refused', failure_code: 'invalid_input', message: reason });
  const refused = await confirmSectionDelete(true, target('block_section_1'), refusedRunner.run);
  assert.equal(refusedRunner.calls.length, 1);
  assert.equal(refusedRunner.calls[0].name, 'page.delete_section');
  assert.equal(refused.ok, false);
  assert.equal(refused.sent, true);
  assert.equal(refused.message, reason, "the engine's reason is shown as it is");
  assert.equal(refused.revision, null);

  // Stale refusal: the engine's own words and the current revision are kept.
  const staleRunner = recorder({
    state: 'refused',
    failure_code: 'stale_revision',
    message: 'That page changed to revision 5. Reload and try again.',
    observed_version: 5,
  });
  const stale = await confirmSectionDelete(true, target('block_section_1'), staleRunner.run);
  assert.equal(stale.ok, false);
  assert.equal(stale.message, 'That page changed to revision 5. Reload and try again.');
  assert.equal(stale.observed_version, 5);

  // First Delete click only asks; the state and revision wait for the answer.
  let state = stateWith({ selected_block_id: 'block_section_1' });
  state = blocksReducer(state, { type: 'request_delete' });
  assert.equal(state.delete_confirm, true, 'Delete asks once');
  assert.equal(state.shown_revision, 3);
  assert.equal(state.selected_block_id, 'block_section_1');
  assert.equal(state.busy, null, 'asking sends nothing');
  state = blocksReducer(state, { type: 'request_delete' });
  assert.equal(state.delete_confirm, true, 'a second press asks no second time');

  state = blocksReducer(state, { type: 'start', action: 'delete' });
  assert.equal(state.busy, 'delete');
  assert.equal(state.shown_revision, 3, 'still the shown revision while the engine works');
  assert.equal(state.selected_block_id, 'block_section_1', 'still the shown block while the engine works');
  assert.equal(state.delete_confirm, true);

  const afterRefusal = blocksReducer(state, { type: 'refused', message: reason });
  assert.equal(afterRefusal.error, reason);
  assert.equal(afterRefusal.busy, null);
  assert.equal(afterRefusal.shown_revision, 3, 'a refusal changes no revision');
  assert.equal(afterRefusal.selected_block_id, 'block_section_1', 'a refusal changes no selection');
  assert.equal(afterRefusal.delete_confirm, false);

  const afterDone = blocksReducer(state, {
    type: 'section_done',
    action: 'delete',
    block_id: 'block_section_1',
    revision: 4,
    message: 'Deleted section.',
  });
  assert.equal(afterDone.shown_revision, 4);
  assert.equal(afterDone.selected_block_id, null, 'the deleted block is no longer selected');
  assert.equal(afterDone.notice, 'Deleted section.');
  assert.equal(afterDone.busy, null);

  // A move keeps the selection and shows the returned revision.
  const moved = blocksReducer(
    blocksReducer(stateWith({ selected_block_id: 'block_section_2' }), { type: 'start', action: 'up' }),
    { type: 'section_done', action: 'up', block_id: 'block_section_2', revision: 6, message: 'Moved section 2 up.' },
  );
  assert.equal(moved.shown_revision, 6);
  assert.equal(moved.selected_block_id, 'block_section_2');
});

test('F82-A3: delete confirmation and refusal markup show the engine reason with the revision unchanged', () => {
  const fake = recorder();
  const confirmHtml = renderBlocks({
    selected_block_id: 'block_section_1',
    run_command: fake.run,
    initial_state: { delete_confirm: true },
  });
  assert.equal(fake.calls.length, 0, 'rendering the confirmation sends nothing');
  assert.ok(confirmHtml.includes('role="alertdialog"'));
  assert.ok(confirmHtml.includes(BLOCK_TEXT.delete_question));
  assert.ok(confirmHtml.includes(BLOCK_TEXT.delete_confirm));
  assert.ok(confirmHtml.includes(BLOCK_TEXT.cancel));
  assert.ok(confirmHtml.includes('data-revision="3"'));

  const reason = 'Deleting this section would remove the only way forward.';
  const refusedHtml = renderBlocks({
    selected_block_id: 'block_section_1',
    initial_state: { error: reason },
  });
  assert.ok(refusedHtml.includes('role="alert"'));
  assert.ok(refusedHtml.includes(reason));
  assert.ok(refusedHtml.includes('data-revision="3"'), 'the shown revision is unchanged');
  assert.ok(refusedHtml.includes('data-bar="section"'), 'the section remains selected');

  const busyHtml = renderBlocks({
    selected_block_id: 'block_section_1',
    initial_state: { delete_confirm: true, busy: 'delete' },
  });
  assert.ok(busyHtml.includes('aria-busy="true"'));
  assert.equal(hasDisabled(busyHtml, BLOCK_TEXT.delete), true);
  assert.ok(busyHtml.includes('data-revision="3"'));
});

test('F82-A3: the engine answer shapes are read without inventing a revision or a reason', async () => {
  assert.deepEqual(interpretCommandAnswer({ state: 'done', message: 'Moved.', details: { revision: 9 } }), {
    ok: true,
    revision: 9,
    message: 'Moved.',
    failure_code: null,
    observed_version: null,
    description: null,
  });
  assert.equal(interpretCommandAnswer({ state: 'done', details: { observed_version: 10 } }).revision, 10);
  const refused = interpretCommandAnswer({ state: 'refused', message: 'No block with that id.', failure_code: 'invalid_input' });
  assert.equal(refused.ok, false);
  assert.equal(refused.revision, null);
  assert.equal(refused.message, 'No block with that id.');
  assert.equal(refused.failure_code, 'invalid_input');
  assert.equal(interpretCommandAnswer({ ok: false, message: 'Not allowed.' }).ok, false);
  assert.equal(interpretCommandAnswer({ state: 'failed' }).message, ENGINE_REFUSED_MESSAGE);
  assert.equal(interpretCommandAnswer('nope').ok, false);
  assert.equal(interpretCommandAnswer({ state: 'done', message: 'Saved.' }).revision, null);

  const down = recorder(() => {
    throw new Error('socket closed');
  });
  const offline = await sendSectionAction('up', target('block_section_1'), down.run);
  assert.equal(offline.ok, false);
  assert.equal(offline.sent, true);
  assert.equal(offline.message, ENGINE_DOWN_MESSAGE);

  const missing = await sendSectionAction('up', target('block_section_1'));
  assert.equal(missing.ok, false);
  assert.equal(missing.sent, false);
  assert.equal(missing.message, NO_EDIT_MESSAGE);
});

// ---------------------------------------------------------------------------
// F82-A4 — asking the agent puts the position and a ready sentence into the
// box and sends nothing; the app writes no copy itself.
// ---------------------------------------------------------------------------

test('F82-A4: New section gaps carry a position; ask the agent delivers a chip and ready sentence only', () => {
  const gaps = sectionGaps(MAP);
  assert.equal(gaps.length, 3, 'before the first section, between the two, and after the last');
  assert.deepEqual(
    gaps.map((gap) => [gap.index, gap.after_block_id, gap.before_block_id, gap.can_copy_above]),
    [
      [0, null, 'block_section_1', false],
      [1, 'block_section_1', 'block_section_2', true],
      [2, 'block_section_2', null, true],
    ],
  );
  assert.match(gaps[0].label, /before section 1/);
  assert.match(gaps[1].label, /between section 1 and section 2/);
  assert.match(gaps[2].label, /after section 2/);
  assert.equal(sectionGaps(SAMPLE_MAP).length, 2, 'one section has a gap before and a gap after');
  assert.equal(sectionGaps({ page: PAGE, revision: 1, blocks: [] })[0].label, 'at the start of the page');

  const received: AgentEntry[] = [];
  const delivery = askAgentForGap(MAP, 1, PAGE, 3, (entry) => received.push(entry));
  assert.equal(delivery.sent, false, 'asking never sends a command');
  assert.equal(delivery.delivered, true);
  assert.equal(received.length, 1);
  const entry = delivery.entry;
  assert.ok(entry);
  assert.equal(entry.kind, 'write_section');
  assert.equal(entry.page_ref, PAGE);
  assert.equal(entry.revision, 3);
  assert.deepEqual(entry.position, {
    page_ref: PAGE,
    revision: 3,
    index: 1,
    total_sections: 2,
    after_block_id: 'block_section_1',
    before_block_id: 'block_section_2',
  });
  assert.ok(entry.chip.includes(PAGE));
  assert.ok(entry.chip.includes('between section 1 and section 2'));
  assert.equal(entry.sentence.startsWith(ASK_SENTENCE_PREFIX), true);
  assert.ok(entry.sentence.includes('between section 1 and section 2'));
  assert.ok(entry.sentence.includes(PAGE) && entry.sentence.includes('3'));
  assert.deepEqual(received[0], entry);

  const missingGap = askAgentForGap(MAP, 9, PAGE, 3, (value) => received.push(value));
  assert.equal(missingGap.entry, null);
  assert.equal(missingGap.sent, false);
  assert.equal(received.length, 1, 'an unknown position delivers nothing');

  const noBox = askAgentForGap(MAP, 0, PAGE, 3);
  assert.equal(noBox.entry?.kind, 'write_section');
  assert.equal(noBox.delivered, false);
  assert.equal(noBox.sent, false);

  // Change opens the agent with this section as a Point and tell chip, not a command.
  const change = pointAndTellRequest(MAP, 'block_section_2', PAGE, 3);
  assert.ok(change);
  assert.equal(change.kind, 'change_section');
  assert.equal(change.sentence, '');
  assert.deepEqual(change.point_and_tell, {
    page_ref: PAGE,
    revision: 3,
    block_id: 'block_section_2',
    block_kind: 'section',
  });
  assert.ok(change.chip.includes(PAGE));
  assert.ok(change.chip.includes('Section 2 of 2'));
  assert.ok(change.chip.includes('block_section_2'));
  assert.equal(pointAndTellRequest(MAP, 'block_missing', PAGE, 3), null);

  const delivered = deliverAgentEntry(change, (value) => received.push(value));
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.sent, false);
  assert.deepEqual(received[1], change);
  assert.equal(deliverAgentEntry(change).delivered, false);
});

test('F82-A4: New section menu offers asking the agent and copying above; rendering sends nothing', () => {
  const fake = recorder();
  const entries: AgentEntry[] = [];
  const html = renderBlocks({
    selected_block_id: 'block_section_1',
    run_command: fake.run,
    on_agent_entry: (entry) => entries.push(entry),
    initial_state: { gap_menu: 1 },
  });
  assert.equal(fake.calls.length, 0, 'showing the menu sends nothing');
  assert.equal(entries.length, 0, 'showing the menu puts nothing in the box');
  assert.equal((html.match(/class="fs-blocks-gap"/g) ?? []).length, 3);
  assert.ok(html.includes('aria-label="New section before section 1 of 2"'));
  assert.ok(html.includes('aria-label="New section between section 1 and section 2 of 2"'));
  assert.ok(html.includes('aria-label="New section after section 2 of 2"'));
  assert.ok(html.includes(`>${BLOCK_TEXT.ask_agent_write}<`));
  assert.ok(html.includes(`>${BLOCK_TEXT.copy_section_above}<`));
  assert.ok(html.includes('aria-expanded="true"'));
  const menu = html.slice(html.indexOf('role="menu"'));
  assert.ok(menu.includes(`>${BLOCK_TEXT.ask_agent_write}<`));
  assert.ok(menu.includes(`>${BLOCK_TEXT.copy_section_above}<`));
  const copyIndex = html.indexOf(`>${BLOCK_TEXT.copy_section_above}<`);
  const copyTag = html.slice(html.lastIndexOf('<button', copyIndex), html.indexOf('>', html.lastIndexOf('<button', copyIndex)) + 1);
  assert.ok(copyTag.includes('role="menuitem"'));
  assert.ok(!/\sdisabled(=|\s|>)/.test(copyTag), 'the middle gap has a section above to copy');

  // The app writes no copy: the ask path builds only an instruction and has no runner.
  const lib = sourceFile('src/lib/blocks.ts');
  const askBlock = lib.slice(lib.indexOf('export function askAgentForGap'), lib.indexOf('export function pointAndTellRequest'));
  assert.ok(lib.includes("ASK_SENTENCE_PREFIX = 'Write a new section here'"));
  assert.ok(askBlock.includes('ASK_SENTENCE_PREFIX'));
  assert.ok(!askBlock.includes('run_command'));
  const component = sourceFile('src/components/blocks/EditorBlocks.tsx');
  const askHandler = component.slice(component.indexOf('function askAgentHere'), component.indexOf('function onCornerInput'));
  assert.ok(askHandler.includes('askAgentForGap'));
  assert.ok(!askHandler.includes('run_command') && !askHandler.includes('runSection') && !askHandler.includes('runStyle'));
  const changeHandler = component.slice(component.indexOf('function handleChangeSection'), component.indexOf('function openGapMenu'));
  assert.ok(!changeHandler.includes('run_command') && !changeHandler.includes('runSection') && !changeHandler.includes('runStyle'));
});

// ---------------------------------------------------------------------------
// F82-A5 — every change is an F67/F68 page revision that appears in history,
// can be undone there, and is never live until a publish approval is decided.
// ---------------------------------------------------------------------------

test('F82-A5: every command this piece can build changes a page revision, needs no model and makes nothing live', async () => {
  assert.deepEqual([...F82_COMMAND_NAMES], [
    'page.move_section_up',
    'page.move_section_down',
    'page.copy_section',
    'page.hide_section',
    'page.show_section',
    'page.delete_section',
    'page.set_style',
    'page.swap_picture',
  ]);
  const specs = f82CommandSpecs();
  assert.equal(specs.length, F82_COMMAND_NAMES.length);
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    assert.ok(spec, `${F82_COMMAND_NAMES[index]} exists in the app command list`);
    assert.ok(spec.piece === 'F67' || spec.piece === 'F68');
    assert.equal(spec.changes_page, true, `${spec.name} writes a new revision and its undo point`);
    assert.equal(spec.reads_only, false);
    assert.equal(spec.needs_model, false, `${spec.name} makes no model call`);
    assert.ok(!spec.name.includes('publish') && !spec.name.includes('approval') && !spec.name.includes('campaign'));
  }
  assert.equal(new Set(F82_COMMAND_NAMES).size, F82_COMMAND_NAMES.length);
  assert.deepEqual([...F82_STYLE_PROPERTIES], ['corner', 'fit', 'opacity', 'visible']);

  // Every input this piece builds names page, revision and a block (never "page").
  const all = [
    ...(Object.keys(SECTION_COMMANDS) as SectionAction[]).map((action) => buildSectionCommand(action, target('block_section_1'))),
    buildStyleCommand(target('block_picture_1'), 'corner', 12),
    buildStyleCommand(target('block_picture_1'), 'fit', 'fill the box'),
    buildStyleCommand(target('block_picture_1'), 'opacity', 50),
    buildStyleCommand(target('block_picture_1'), 'visible', false),
    buildSwapPictureCommand(target('block_picture_1'), 'media_upload_1'),
  ];
  for (const built of all) {
    assert.equal(built.ok, true);
    if (!built.ok) continue;
    const input = built.command.input as Record<string, unknown>;
    assert.equal(input.page, PAGE);
    assert.equal(input.revision, 3);
    assert.equal(typeof input.block_id, 'string');
    assert.notEqual(input.block_id, 'page');
    assert.equal(appCommandSchema.safeParse(built.command).success, true);
  }

  // Only F82's own page edits are accepted by the dispatcher; history, publish,
  // approval, campaign and undo commands are refused before the runner is called.
  const fake = recorder();
  const rejected: unknown[] = [
    { name: 'page.publish', input: { page: PAGE, revision: 3, block_id: 'block_section_1' } },
    { name: 'approval.ask', input: { page_ref: PAGE, revision: 3 } },
    { name: 'campaign.stop', input: { run_id: 'run_demo_1' } },
    { name: 'page.undo_revision', input: { page: PAGE, revision: 3, block_id: 'page' } },
    { name: 'page.redo_revision', input: { page: PAGE, revision: 3, block_id: 'page' } },
    { name: 'page.restore_revision', input: { page: PAGE, revision: 3, block_id: 'page', target_revision: 2 } },
    { name: 'page.history', input: { page: PAGE } },
    { name: 'page.block_map', input: { page: PAGE, revision: 3 } },
  ];
  for (const candidate of rejected) {
    const answer = await dispatchBlockCommand(fake.run, candidate);
    assert.equal(answer.ok, false, `${String((candidate as { name: string }).name)} is refused`);
    assert.equal(answer.sent, false);
  }
  assert.equal(fake.calls.length, 0, 'none of the refused commands reaches the engine');

  // Every change moves the shown revision forward; the next command is made
  // against that returned revision, which is what F69's history undoes.
  let state = stateWith({ selected_block_id: 'block_picture_1', defaults: pictureDefaultsFor() });
  const first = recorder({ state: 'done', message: 'Changed corner.', details: { revision: 4 } });
  const one = await sendStyleChange(target('block_picture_1', state.shown_revision), 'corner', 20, first.run);
  assert.equal(one.revision, 4);
  state = blocksReducer(state, { type: 'start', action: 'style:corner' });
  state = blocksReducer(state, {
    type: 'style_done',
    property: 'corner',
    block_id: 'block_picture_1',
    value: 20,
    revision: one.revision,
    message: one.message,
  });
  assert.equal(state.shown_revision, 4);
  const second = recorder({ state: 'done', message: 'Hidden.', details: { revision: 5 } });
  await sendStyleChange(target('block_picture_1', state.shown_revision), 'visible', false, second.run);
  assert.equal(commandInput(second.calls[0]).revision, 4, 'each change is made against the revision shown before it');

  // No network path and no publish path exist in this piece.
  for (const file of ['src/lib/blocks.ts', 'src/components/blocks/EditorBlocks.tsx']) {
    const text = sourceFile(file);
    for (const banned of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'page.publish', 'approval.', 'campaign.']) {
      assert.ok(!text.includes(banned), `${file} holds no ${banned}`);
    }
  }
});

// ---------------------------------------------------------------------------
// F82-A6 — both bars are reachable by keyboard from the selected block, name
// each button, and stay inside the frame at 390 pixels wide.
// ---------------------------------------------------------------------------

test('F82-A6: both bars are toolbars with a name for every button and a natural keyboard order', () => {
  const sectionHtml = renderBlocks({
    selected_block_id: 'block_section_1',
    initial_state: { more_open: true },
  });
  assert.ok(sectionHtml.includes('role="toolbar" aria-label="Section actions"'));
  const sectionOrder = [BLOCK_TEXT.up, BLOCK_TEXT.down, BLOCK_TEXT.change, BLOCK_TEXT.delete, BLOCK_TEXT.more];
  let previousAt = -1;
  for (const label of sectionOrder) {
    const at = sectionHtml.indexOf(`aria-label="${label}"`);
    assert.ok(at > previousAt, `${label} comes in reading order`);
    previousAt = at;
    assert.ok(buttonTag(sectionHtml, label), `${label} is named`);
  }
  for (const item of [BLOCK_TEXT.copy_section, BLOCK_TEXT.hide_section, BLOCK_TEXT.show_section]) {
    assert.ok(sectionHtml.includes(`>${item}<`), `menu item ${item} is named`);
  }

  const pictureHtml = renderBlocks({
    selected_block_id: 'block_picture_2',
    initial_state: { swap_open: true, swap_choice: 'media_1' },
    media_items: [
      { media_ref: 'media_1', caption: 'First picture', picture_url: 'https://media.example.com/one.png' },
      { media_ref: 'media_2', caption: 'Second picture' },
    ],
  });
  assert.ok(pictureHtml.includes('role="toolbar" aria-label="Picture actions"'));
  for (const label of [
    BLOCK_TEXT.hide_picture,
    BLOCK_TEXT.apply_corner,
    BLOCK_TEXT.apply_opacity,
    BLOCK_TEXT.swap_picture,
    BLOCK_TEXT.previous_picture,
    BLOCK_TEXT.next_picture,
    BLOCK_TEXT.close_bar,
  ]) {
    assert.ok(buttonTag(pictureHtml, label), `picture bar names ${label}`);
  }
  assert.ok(pictureHtml.includes('aria-label="Corner radius"'));
  assert.ok(pictureHtml.includes('aria-label="Picture fit"'));
  assert.ok(pictureHtml.includes('aria-label="Opacity"'));
  assert.ok(pictureHtml.includes(`>${BLOCK_TEXT.corner}<`));
  assert.ok(pictureHtml.includes(`>${BLOCK_TEXT.fit}<`));
  assert.ok(pictureHtml.includes(`>${BLOCK_TEXT.opacity}<`));

  // Every button in the bars is a native button with a name; none is hidden from
  // keyboard or given a positive tabindex.
  for (const html of [sectionHtml, pictureHtml]) {
    assert.ok(!/tabindex="[1-9-]/i.test(html), 'no positive or negative tabindex');
    for (const tag of buttonTags(html)) {
      const hasAriaName = /aria-label="[^"]+"/.test(tag);
      assert.ok(hasAriaName || /\stype="(button|submit)"/.test(tag), `button is typeable and named: ${tag}`);
      assert.ok(!/aria-hidden="true"/.test(tag), `button is not aria-hidden: ${tag}`);
      assert.ok(!/\sinert\b/.test(tag));
    }
    assert.ok(!html.includes('display: none') && !html.includes('display:none'));
  }
  // The selection slot and this slot are adjacent in F80: no focus trap sits between them.
  const source = sourceFile('src/components/blocks/EditorBlocks.tsx');
  assert.ok(source.includes('role="toolbar"'));
  assert.ok(source.includes('onKeyDown={onRootKeyDown}'));
  assert.ok(!source.includes('tabIndex={-1}') && !source.includes('tabIndex={1}'));

  // The swap window lists the media library by keyboard with named buttons.
  const swap = renderToStaticMarkup(
    createElement(SwapPictureWindow, {
      open: true,
      items: usableMediaItems([
        { media_ref: 'media_1', caption: 'First picture', picture_url: 'https://media.example.com/one.png' },
        { media_ref: 'media_2', caption: 'Second picture' },
      ]),
      choice: 'media_1',
      onChoose: () => {},
      onCancel: () => {},
      onUse: () => {},
    }),
  );
  assert.ok(swap.includes('role="dialog"'));
  assert.ok(swap.includes('aria-label="Media library"'));
  assert.ok(swap.includes('>First picture<') && swap.includes('>Second picture<'));
  assert.ok(swap.includes('aria-pressed="true"'));
  assert.ok(swap.includes(`>${BLOCK_TEXT.use_picture}<`));
  assert.ok(swap.includes(`>${BLOCK_TEXT.cancel}<`));
  assert.ok(!/tabindex="[1-9-]/i.test(swap));
});

test('F82-A6: Escape closes menus, asks and the window, and a busy command ignores it', () => {
  let state = stateWith({ selected_block_id: 'block_section_1', initial_state: { more_open: true } });
  state = blocksReducer(state, { type: 'escape' });
  assert.equal(state.more_open, false);
  assert.equal(state.selected_block_id, 'block_section_1');

  state = stateWith({ selected_block_id: 'block_section_1', initial_state: { gap_menu: 1 } });
  state = blocksReducer(state, { type: 'escape' });
  assert.equal(state.gap_menu, null);
  assert.equal(state.selected_block_id, 'block_section_1');

  state = stateWith({ selected_block_id: 'block_section_1', initial_state: { delete_confirm: true } });
  state = blocksReducer(state, { type: 'escape' });
  assert.equal(state.delete_confirm, false);
  assert.equal(state.selected_block_id, 'block_section_1');

  state = stateWith({ selected_block_id: 'block_picture_1', defaults: pictureDefaultsFor(), initial_state: { swap_open: true, swap_choice: 'media_1' } });
  state = blocksReducer(state, { type: 'escape' });
  assert.equal(state.swap_open, false);
  assert.equal(state.swap_choice, null);
  assert.equal(state.selected_block_id, 'block_picture_1');

  state = blocksReducer(state, { type: 'escape' });
  assert.equal(state.selected_block_id, null, 'a second Escape lets go of the selected block');

  const busy = stateWith({ selected_block_id: 'block_section_1', initial_state: { more_open: true, busy: 'up' } });
  assert.deepEqual(blocksReducer(busy, { type: 'escape' }), busy, 'Escape changes nothing while the engine works');
});

test('F82-A6: the bars wrap and stay inside a 390-pixel frame with colours only from tokens', () => {
  assert.ok(BLOCKS_CSS.includes('@media (max-width: 767px)'));
  const phone = BLOCKS_CSS.slice(BLOCKS_CSS.indexOf('@media (max-width: 767px)'));
  assert.ok(phone.includes('.fs-blocks-bar { position: static;'));
  assert.ok(phone.includes('max-width: 100%'));
  assert.ok(phone.includes('width: 100%'));
  assert.ok(BLOCKS_CSS.includes('flex-wrap: wrap'));
  assert.ok(BLOCKS_CSS.includes('overflow-wrap: anywhere'));
  assert.ok(BLOCKS_CSS.includes('min-width: 0'));
  assert.ok(BLOCKS_CSS.includes('max-width: calc(100% -'));
  assert.ok(BLOCKS_CSS.includes('.fs-blocks-gap:hover .fs-blocks-gap-btn'));
  assert.ok(BLOCKS_CSS.includes('.fs-blocks-gap:focus-within .fs-blocks-gap-btn'));
  assert.ok(BLOCKS_CSS.includes('opacity: 0'));
  assert.ok(BLOCKS_CSS.includes('min-height: var(--fs-row)'));
  assert.ok(!BLOCKS_CSS.includes('nowrap'), 'labels and buttons may wrap at phone width');
  assert.ok(!BLOCKS_CSS.includes('min-width: 3') && !/\bmin-width:\s*(?:3[1-9]\d|[4-9]\d\d|\d{4,})px/.test(BLOCKS_CSS));

  // No colour is written outside the token file (F65-A3); every one is a token.
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(BLOCKS_CSS), false);
  assert.equal(/\b(?:rgba?|hsla?)\s*\(/.test(BLOCKS_CSS), false);
  for (const match of BLOCKS_CSS.matchAll(/(?:background(?:-color)?|color|border(?:-[a-z]+)?|box-shadow)\s*:\s*([^;{}]+)/g)) {
    const value = match[1].replace(/var\([^)]*\)/g, '').trim();
    assert.ok(!/\b(?:white|black|red|green|blue|yellow|gray|grey|purple|orange|pink)\b/.test(value), `token colour only: ${match[0]}`);
  }

  // The swap window stays inside the frame through F65's Window (100%, max 560).
  const html = renderBlocks({ selected_block_id: 'block_picture_1' });
  assert.ok(html.includes('fs-blocks-picture-bar'));
  assert.ok(html.includes('data-revision="3"'));
});
