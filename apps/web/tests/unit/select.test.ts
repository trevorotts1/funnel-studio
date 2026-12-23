import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BLOCK_KIND_LABELS, blockMapSchema, type BlockMap } from '../../src/lib/contract/blocks';
import {
  EDITABLE_TEXT_KINDS,
  FIRST_WORDS_COUNT,
  MESSAGE_CANCEL_WORDS,
  MESSAGE_CHANGE_WORDS,
  MESSAGE_EDIT_START,
  MESSAGE_HOVER,
  MESSAGE_PICKED,
  MESSAGE_PICK_MODE,
  MESSAGE_READY,
  MESSAGE_SELECT,
  PREVIEW_ONLY_ATTR,
  SELECTION_SCRIPT_ID,
  SELECTION_STYLE_ID,
  blockById,
  blockLabel,
  buildPointAndTellChip,
  annotateHtml,
  buildPreviewCopy,
  chipFromPicked,
  decodeEntities,
  escapeHtmlAttribute,
  firstWords,
  hasSelectionScript,
  initialPointAndTellState,
  isEditableKind,
  keyboardIntent,
  parseCancelWordsMessage,
  parseChangeWordsMessage,
  parseEditStartMessage,
  parsePickedMessage,
  parseReadyMessage,
  parseSelectionMessage,
  pointAndTellReducer,
  selectionChannel,
  selectionCss,
  selectionScriptBody,
  selectionScriptTag,
  stripSelectionScript,
  textRunsForBlock,
  textRunsForMap,
  type SelectionScriptOptions,
} from '../../src/lib/select';
import { COLOURS } from '../../src/components/ui/tokens';
import { SELECT_CSS } from '../../src/components/select/styles';
import {
  POINT_AND_TELL_HINT,
  PointAndTellButton,
  PointAndTellChipView,
} from '../../src/components/select/PointAndTell';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureMap = blockMapSchema.parse(
  JSON.parse(readFileSync(join(here, '../fixtures/block-map.json'), 'utf8')),
);

const STORED = [
  '<!doctype html>',
  '<html><head><title>Sample page</title></head><body>',
  '<section id="hero">',
  '  <h1>Start <strong>today</strong> with us</h1>',
  '  <p>Tom &amp; Jerry save <a href="https://example.com/seat">their seat</a> now.</p>',
  '  <ul><li>First item</li></ul>',
  '  <img src="https://example.com/pic.png" alt="Sample">',
  '  <form><button type="submit">Save my seat</button></form>',
  '</section>',
  '</body></html>',
].join('\n');

function bounds(html: string, open: string, close: string | null): { start: number; end: number } {
  const start = html.indexOf(open);
  assert.ok(start >= 0, `found ${open}`);
  if (close === null) return { start, end: start + open.length };
  const closeAt = html.indexOf(close, start + open.length);
  assert.ok(closeAt >= 0, `found ${close}`);
  return { start, end: closeAt + close.length };
}

function storedMap(): BlockMap {
  const section = bounds(STORED, '<section id="hero">', '</section>');
  const heading = bounds(STORED, '<h1>', '</h1>');
  const text = bounds(STORED, '<p>', '</p>');
  const item = bounds(STORED, '<li>', '</li>');
  const picture = bounds(STORED, '<img src="https://example.com/pic.png" alt="Sample">', null);
  const form = bounds(STORED, '<form>', '</form>');
  const button = bounds(STORED, '<button type="submit">', '</button>');
  return blockMapSchema.parse({
    page: 'run-a:solo:A',
    revision: 3,
    blocks: [
      { block_id: 'block_section_1', kind: 'section', parent_id: null, ...section },
      { block_id: 'block_heading_1', kind: 'heading', parent_id: 'block_section_1', ...heading },
      { block_id: 'block_text_1', kind: 'text', parent_id: 'block_section_1', ...text },
      { block_id: 'block_list_item_1', kind: 'list_item', parent_id: 'block_section_1', ...item },
      { block_id: 'block_picture_1', kind: 'picture', parent_id: 'block_section_1', ...picture },
      { block_id: 'block_form_1', kind: 'form', parent_id: 'block_section_1', ...form },
      { block_id: 'block_button_1', kind: 'button', parent_id: 'block_section_1', ...button },
    ].sort((a, b) => a.start - b.start),
  });
}

function scriptOptions(map: BlockMap, look: 'dark' | 'light' = 'dark'): SelectionScriptOptions {
  return { channel: selectionChannel(map.page, map.revision), look };
}

// ---------------------------------------------------------------------------
// F81-A1 — the selection script lives only in the preview copy; stored and
// published HTML stay byte-for-byte free of it.
// ---------------------------------------------------------------------------

test('F81-A1: the selection script is added only to the preview copy; stored bytes are never changed', () => {
  const map = storedMap();
  const storedBefore = String(STORED);

  assert.equal(hasSelectionScript(STORED), false, 'the stored revision has no selection script');
  assert.equal(STORED.includes('data-fs-block-id'), false);
  assert.equal(STORED.includes('data-fs-run-start'), false);
  assert.equal(STORED.includes('fs81:'), false);
  assert.equal(hasSelectionScript(readFileSync(join(here, '../fixtures/block-map.json'), 'utf8')), false);

  const preview = buildPreviewCopy(STORED, map);
  assert.equal(STORED, storedBefore, 'building a preview copy never changes the stored bytes');
  assert.equal(hasSelectionScript(STORED), false);
  assert.equal(hasSelectionScript(preview), true);
  assert.ok(preview.includes(`id="${SELECTION_SCRIPT_ID}"`));
  assert.ok(preview.includes(`${PREVIEW_ONLY_ATTR}="true"`));
  assert.ok(preview.includes('data-fs-block-id="block_heading_1"'));
  assert.ok(preview.trimEnd().endsWith('</script>'), 'the script is the last thing in the preview copy');
  assert.ok(preview.includes('<title>Sample page</title>'));
  assert.ok(preview.includes('Start ') && preview.includes('<strong>') && preview.includes('today'));
  assert.ok(preview.includes('Tom &amp; Jerry save '), 'the stored words stay in the copy');

  // A second build is exactly the same copy, and a copy that already carries
  // the script is refused instead of adding a second one.
  assert.equal(buildPreviewCopy(STORED, map), preview);
  assert.throws(() => buildPreviewCopy(preview, map), /already carries/);

  // Removing the script gives back the annotated preview copy, never a stored
  // file written back anywhere; stored bytes have no script to remove.
  assert.equal(stripSelectionScript(STORED), STORED);
  assert.equal(hasSelectionScript(stripSelectionScript(preview)), false);
  assert.ok(stripSelectionScript(preview).includes('data-fs-block-id'));

  // A published copy taken from the stored revision carries neither the script
  // nor the preview-only annotations.
  const published = STORED;
  assert.equal(published, storedBefore);
  assert.equal(hasSelectionScript(published), false);
  assert.equal(published.includes(SELECTION_STYLE_ID), false);
  assert.equal(published.includes(SELECTION_SCRIPT_ID), false);

  // The script text itself: our channel, labels, message types, no colour of
  // its own (the colours arrive from the token file).
  const body = selectionScriptBody(scriptOptions(map));
  assert.ok(body.includes(JSON.stringify(selectionChannel(map.page, map.revision))));
  assert.ok(body.includes('Section') && body.includes('List item') && body.includes('Form'));
  assert.ok(body.includes(MESSAGE_READY) && body.includes(MESSAGE_HOVER) && body.includes(MESSAGE_SELECT));
  assert.ok(body.includes(MESSAGE_EDIT_START) && body.includes(MESSAGE_CHANGE_WORDS) && body.includes(MESSAGE_CANCEL_WORDS));
  assert.ok(body.includes(MESSAGE_PICK_MODE) && body.includes(MESSAGE_PICKED));
  const tokenHexes = new Set<string>(
    Object.values(COLOURS.dark).filter((value) => /^#[0-9a-fA-F]{6}$/.test(value)),
  );
  assert.ok(tokenHexes.size > 0, 'the token file is where the colours live');
  for (const match of body.matchAll(/#[0-9a-fA-F]{6}/g)) {
    assert.ok(tokenHexes.has(match[0]), `script colour ${match[0]} comes from the token file`);
  }
  assert.ok(!body.includes('</script>'), 'the script body cannot close its own tag');
  assert.doesNotThrow(() => new Function(body), 'the emitted selection script is valid JavaScript');
  assert.ok(selectionCss('dark').includes(COLOURS.dark.accent));
  assert.ok(selectionCss('light').includes(COLOURS.light.accent));
  assert.ok(selectionScriptTag(scriptOptions(map)).includes(PREVIEW_ONLY_ATTR));
});

// ---------------------------------------------------------------------------
// F81-A2 — hover and click report the block id of that revision's block map,
// and the label is our word for its kind.
// ---------------------------------------------------------------------------

test('F81-A2: hover and click report the block id of the block map and the label is our kind word', () => {
  const map = storedMap();
  const channel = selectionChannel(map.page, map.revision);

  assert.deepEqual(BLOCK_KIND_LABELS, {
    section: 'Section',
    heading: 'Heading',
    text: 'Text',
    list_item: 'List item',
    picture: 'Picture',
    button: 'Button',
    form: 'Form',
  });
  assert.deepEqual([...EDITABLE_TEXT_KINDS], ['heading', 'text', 'list_item', 'button']);
  assert.equal(blockLabel('heading'), 'Heading');
  assert.equal(blockLabel('list_item'), 'List item');
  assert.equal(blockLabel('picture'), 'Picture');
  assert.equal(isEditableKind('heading'), true);
  assert.equal(isEditableKind('picture'), false);
  assert.equal(isEditableKind('form'), false);
  assert.equal(isEditableKind('section'), false);

  for (const block of map.blocks) {
    assert.equal(blockById(map, block.block_id)?.kind, block.kind);
    for (const type of [MESSAGE_HOVER, MESSAGE_SELECT]) {
      const report = parseSelectionMessage(
        { type, channel, block_id: block.block_id, kind: block.kind, label: 'anything' },
        map,
      );
      assert.ok(report, `${type} ${block.block_id} reports`);
      assert.equal(report.block_id, block.block_id);
      assert.equal(report.kind, block.kind);
      assert.equal(report.label, BLOCK_KIND_LABELS[block.kind], 'the label is our word, not the script label');
      assert.equal(report.action, type === MESSAGE_HOVER ? 'hover' : 'select');
    }
    assert.equal(blockById(map, block.block_id)?.block_id, block.block_id);
  }

  // The seven kinds of the fixture map all report.
  for (const block of fixtureMap.blocks) {
    const report = parseSelectionMessage(
      { type: MESSAGE_SELECT, channel: selectionChannel(fixtureMap.page, fixtureMap.revision), block_id: block.block_id },
      fixtureMap,
    );
    assert.equal(report?.label, BLOCK_KIND_LABELS[block.kind]);
  }

  // A block of another revision, another page, or a made-up id is not reported.
  assert.equal(parseSelectionMessage({ type: MESSAGE_HOVER, channel: 'fs81:other:1', block_id: 'block_heading_1' }, map), null);
  assert.equal(parseSelectionMessage({ type: MESSAGE_HOVER, channel, block_id: 'block_missing' }, map), null);
  assert.equal(parseSelectionMessage({ type: MESSAGE_HOVER, channel, block_id: 'block_heading_1', kind: 'picture' }, map), null);
  assert.equal(parseSelectionMessage({ type: 'fs81-other', channel, block_id: 'block_heading_1' }, map), null);
  assert.equal(parseSelectionMessage(null, map), null);
  assert.equal(parseReadyMessage({ type: MESSAGE_READY, channel }, map), true);
  assert.equal(parseReadyMessage({ type: MESSAGE_READY, channel: 'fs81:other:1' }, map), false);

  // The preview copy marks every block element of the map with its id and kind,
  // and the script labels its outline with the same seven words.
  const preview = buildPreviewCopy(STORED, map);
  for (const block of map.blocks) {
    assert.ok(preview.includes(`data-fs-block-id="${block.block_id}"`), `${block.block_id} marked`);
    assert.ok(preview.includes(`data-fs-block-kind="${block.kind}"`), `${block.kind} kind marked`);
  }
  const body = selectionScriptBody(scriptOptions(map));
  for (const label of Object.values(BLOCK_KIND_LABELS)) {
    assert.ok(body.includes(`"${label}"`), `script carries our label ${label}`);
  }
  assert.ok(body.includes('pointermove') && body.includes('onClick') && body.includes('post('));
  assert.ok(body.includes('fs81-hover') && body.includes('fs81-select'));
});

// ---------------------------------------------------------------------------
// F81-A5 — Point and tell places one chip (page, block, first words), sends
// nothing by itself, and is left with Escape.
// ---------------------------------------------------------------------------

test('F81-A5: Point and tell places one chip naming page, block and first words; sends nothing; Escape leaves it', () => {
  const map = storedMap();
  const heading = blockById(map, 'block_heading_1');
  assert.ok(heading);
  const channel = selectionChannel(map.page, map.revision);

  assert.equal(FIRST_WORDS_COUNT, 8);
  assert.equal(firstWords('  Save   my seat before Friday, because seats are limited.  '), 'Save my seat before Friday, because seats are');
  assert.equal(firstWords('One two three', 2), 'One two');
  assert.equal(firstWords(''), '');
  assert.equal(firstWords('supercalifragilistic'.repeat(5), 8, 20), 'supercalifragilistic');

  const chip = buildPointAndTellChip('run-a:solo:A', heading, 'Start today with us. More words here.');
  assert.equal(chip.kind, 'point_and_tell');
  assert.equal(chip.page_ref, 'run-a:solo:A');
  assert.equal(chip.block_id, 'block_heading_1');
  assert.equal(chip.block_kind, 'heading');
  assert.equal(chip.block_label, 'Heading');
  assert.equal(chip.first_words, 'Start today with us. More words here.');
  assert.ok(chip.text.includes('run-a:solo:A'));
  assert.ok(chip.text.includes('Heading'));
  assert.ok(chip.text.includes('block_heading_1'));
  assert.ok(chip.text.includes('Start today with us.'));

  const picked = { type: MESSAGE_PICKED, channel, block_id: 'block_heading_1', kind: 'heading', words: 'Start today with us' };
  const fromPicked = chipFromPicked('run-a:solo:A', map, picked);
  assert.equal(fromPicked?.block_id, 'block_heading_1');
  assert.equal(fromPicked?.first_words, 'Start today with us');
  assert.equal(chipFromPicked('run-a:solo:A', map, { ...picked, channel: 'fs81:other:9' }), null);
  assert.equal(chipFromPicked('run-a:solo:A', map, { ...picked, block_id: 'block_missing' }), null);
  assert.equal(parsePickedMessage(picked, map)?.block.block_id, 'block_heading_1');
  assert.equal(parsePickedMessage({ ...picked, words: 7 }, map), null);

  // State: arming starts the picker; a pick places exactly one chip; Escape
  // leaves the picker with no chip when nothing was placed; remove clears it.
  let state = initialPointAndTellState();
  assert.deepEqual(state, { armed: false, chip: null });
  assert.deepEqual(pointAndTellReducer(state, { type: 'pick', chip }), state, 'a pick before arming places nothing');
  assert.deepEqual(pointAndTellReducer(state, { type: 'cancel' }), state, 'Escape does nothing when not armed');
  state = pointAndTellReducer(state, { type: 'arm' });
  assert.equal(state.armed, true);
  assert.equal(state.chip, null);
  state = pointAndTellReducer(state, { type: 'cancel' });
  assert.equal(state.armed, false);
  assert.equal(state.chip, null, 'Escape leaves the picker and nothing is put in the box');
  state = pointAndTellReducer(state, { type: 'arm' });
  state = pointAndTellReducer(state, { type: 'pick', chip });
  assert.equal(state.armed, false);
  assert.equal(state.chip, chip, 'one chip in the box');
  const other = buildPointAndTellChip('run-a:solo:A', blockById(map, 'block_text_1')!, 'Tom & Jerry');
  state = pointAndTellReducer(state, { type: 'arm' });
  state = pointAndTellReducer(state, { type: 'pick', chip: other });
  assert.equal(state.chip?.block_id, 'block_text_1', 'a second pick replaces the one chip');
  state = pointAndTellReducer(state, { type: 'clear' });
  assert.equal(state.chip, null);

  // Escape in the preview leaves pick mode without placing anything.
  assert.equal(keyboardIntent('Escape', { editing: false, pick_mode: true, selected: true, target: 'none' }), 'cancel-pick');
  const body = selectionScriptBody(scriptOptions(map));
  assert.ok(body.includes(MESSAGE_PICK_MODE) && body.includes(MESSAGE_PICKED) && body.includes('fs81-pick-cancelled'));
  assert.ok(body.includes('Escape') && body.includes('fs81-pick-mode'));
  assert.ok(body.includes('wordsOf(el)') && body.includes('words:'));

  // The button and the chip on screen: the button takes no command runner.
  const buttonHtml = renderToStaticMarkup(createElement(PointAndTellButton, { page_ref: 'run-a:solo:A' }));
  assert.ok(buttonHtml.includes('Point and tell'));
  assert.ok(buttonHtml.includes('aria-pressed="false"'));
  assert.ok(buttonHtml.includes('data-component="point-and-tell"'));
  assert.equal(buttonHtml.includes('run_command'), false);
  const armedHint = POINT_AND_TELL_HINT;
  assert.ok(armedHint.includes('Escape'));
  const chipHtml = renderToStaticMarkup(createElement(PointAndTellChipView, { chip }));
  assert.ok(chipHtml.includes('run-a:solo:A'));
  assert.ok(chipHtml.includes('Heading'));
  assert.ok(chipHtml.includes('block_heading_1'));
  assert.ok(chipHtml.includes('Start today with us.'));
  assert.ok(chipHtml.includes('data-component="point-and-tell-chip"'));
});

// ---------------------------------------------------------------------------
// F81-A6 — selecting, typing and the text bar work by keyboard alone and at
// 390 pixels wide.
// ---------------------------------------------------------------------------

test('F81-A6: selection and typing have a keyboard path, and the bars fit 390 pixels', () => {
  assert.equal(keyboardIntent('Escape', { editing: true, pick_mode: false, selected: true, target: 'run' }), 'cancel-edit');
  assert.equal(keyboardIntent('Escape', { editing: false, pick_mode: true, selected: false, target: 'none' }), 'cancel-pick');
  assert.equal(keyboardIntent('Escape', { editing: false, pick_mode: false, selected: true, target: 'block' }), 'clear-selection');
  assert.equal(keyboardIntent('Escape', { editing: false, pick_mode: false, selected: false, target: 'none' }), 'none');
  assert.equal(keyboardIntent('Enter', { editing: true, pick_mode: false, selected: true, target: 'run', kind: 'heading' }), 'commit-edit');
  assert.equal(keyboardIntent('Enter', { editing: true, pick_mode: false, selected: true, target: 'run', kind: 'button' }), 'commit-edit');
  assert.equal(keyboardIntent('Enter', { editing: true, pick_mode: false, selected: true, target: 'run', kind: 'text' }), 'none');
  assert.equal(keyboardIntent('Enter', { editing: false, pick_mode: false, selected: false, target: 'run', kind: 'heading' }), 'start-edit');
  assert.equal(keyboardIntent(' ', { editing: false, pick_mode: false, selected: false, target: 'run', kind: 'heading' }), 'select-block');
  assert.equal(keyboardIntent('Enter', { editing: false, pick_mode: false, selected: false, target: 'block' }), 'select-block');
  assert.equal(keyboardIntent('Enter', { editing: false, pick_mode: false, selected: false, target: 'none' }), 'none');
  assert.equal(keyboardIntent('a', { editing: false, pick_mode: false, selected: false, target: 'run' }), 'none');

  const map = storedMap();
  const body = selectionScriptBody(scriptOptions(map));
  assert.ok(body.includes("addEventListener('keydown', onKeyDown, true)"));
  assert.ok(body.includes("setAttribute('tabindex', '0')"));
  assert.ok(body.includes('contenteditable'));
  assert.ok(body.includes("key === 'Escape'") && body.includes("key === 'Enter'") && body.includes("key !== 'Enter' && event.key !== ' '"));
  assert.ok(body.includes('aria-label'));
  assert.ok(body.includes('focusin') && body.includes('focus()'));
  assert.ok(body.includes('data-fs-added-tabindex'));
  assert.ok(body.includes('data-fs-added-aria'));

  // The styles: token colours only, wrapping bars, phone rules under 768.
  assert.ok(SELECT_CSS.includes('@media (max-width: 767px)'));
  assert.ok(SELECT_CSS.includes('flex-wrap: wrap'));
  assert.ok(SELECT_CSS.includes('max-width: 100%'));
  assert.ok(SELECT_CSS.includes('min-width: 0'));
  assert.ok(SELECT_CSS.includes('.fs81-pt-chip-text { white-space: normal; overflow-wrap: anywhere; }'));
  assert.ok(!/#[0-9a-fA-F]{3,8}/.test(SELECT_CSS), 'no colour literal in the component styles');
  assert.ok(!/\brgba?\(/.test(SELECT_CSS));
  for (const match of SELECT_CSS.matchAll(/(?:^|[;{\s])(?:min-)?width:\s*(\d+)px/g)) {
    assert.ok(Number(match[1]) <= 390, `no width over 390px: ${match[0]}`);
  }
  const scriptCss = selectionCss('dark');
  assert.ok(scriptCss.includes('max-width:calc(100vw - 16px)'));
});

// ---------------------------------------------------------------------------
// F81-A7 (selection side) — runs of a text block keep their own offsets and
// their own markup.
// ---------------------------------------------------------------------------

test('F81-A7: each run of a multi-run text block has its own exact offset and raw words', () => {
  const map = storedMap();
  const heading = blockById(map, 'block_heading_1')!;
  const runs = textRunsForBlock(STORED, heading, map.blocks);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((run) => run.raw), ['Start ', 'today', ' with us']);
  assert.deepEqual(runs.map((run) => run.words), ['Start ', 'today', ' with us']);
  for (const run of runs) {
    assert.equal(STORED.slice(run.source_start, run.source_end), run.raw, 'the offset cuts the stored file exactly');
    assert.equal(run.block_id, 'block_heading_1');
    assert.equal(run.kind, 'heading');
  }
  assert.equal(STORED.slice(runs[1].source_start - '<strong>'.length, runs[1].source_start), '<strong>', 'the run sits inside strong');

  const text = blockById(map, 'block_text_1')!;
  const textRuns = textRunsForBlock(STORED, text, map.blocks);
  assert.deepEqual(textRuns.map((run) => run.raw), ['Tom &amp; Jerry save ', 'their seat', ' now.']);
  assert.deepEqual(textRuns.map((run) => run.words), ['Tom & Jerry save ', 'their seat', ' now.']);
  assert.equal(decodeEntities('&lt;b&gt; &amp; &#39;x&#39; &#x26;'), "<b> & 'x' &");
  for (const run of textRuns) {
    assert.equal(STORED.slice(run.source_start, run.source_end), run.raw);
  }
  assert.equal(STORED.slice(textRuns[1].source_start - '<a href="https://example.com/seat">'.length, textRuns[1].source_start), '<a href="https://example.com/seat">');

  // Only editable text kinds get runs; the section, picture and form do not.
  assert.deepEqual(Object.keys(textRunsForMap(STORED, map)).sort(), [
    'block_button_1',
    'block_heading_1',
    'block_list_item_1',
    'block_text_1',
  ]);
  assert.deepEqual(textRunsForBlock(STORED, blockById(map, 'block_picture_1')!, map.blocks), []);
  assert.deepEqual(textRunsForBlock(STORED, blockById(map, 'block_form_1')!, map.blocks), []);
  assert.deepEqual(textRunsForBlock(STORED, blockById(map, 'block_section_1')!, map.blocks), []);
  const buttonRuns = textRunsForBlock(STORED, blockById(map, 'block_button_1')!, map.blocks);
  assert.deepEqual(buttonRuns.map((run) => run.raw), ['Save my seat']);

  // The preview copy wraps each run exactly where the source text sits, so
  // clicking the bold words edits those words and no others.
  const preview = buildPreviewCopy(STORED, map);
  for (const run of [...runs, ...textRuns, ...buttonRuns]) {
    const marker = `<span data-fs-run-start="${run.source_start}" data-fs-run-end="${run.source_end}" data-fs-run-block="${run.block_id}" data-fs-run-words="${escapeHtmlAttribute(run.raw)}">`;
    assert.ok(preview.includes(marker), `run at ${run.source_start} marked`);
  }
  const strongOpen = preview.indexOf('<strong>');
  const strongClose = preview.indexOf('</strong>');
  const boldSpan = preview.indexOf(`data-fs-run-start="${runs[1].source_start}"`);
  assert.ok(strongOpen >= 0 && boldSpan > strongOpen && boldSpan < strongClose, 'the bold run stays inside strong');
  const anchorOpen = preview.indexOf('<a href="https://example.com/seat">');
  const anchorClose = preview.indexOf('</a>');
  const linkSpan = preview.indexOf(`data-fs-run-start="${textRuns[1].source_start}"`);
  assert.ok(anchorOpen >= 0 && linkSpan > anchorOpen && linkSpan < anchorClose, 'the link run stays inside its anchor');

  // A change message for one run is checked against the map; another revision,
  // another revision channel, a wrong length or a non-text block is refused.
  const channel = selectionChannel(map.page, map.revision);
  const message = {
    type: MESSAGE_CHANGE_WORDS,
    channel,
    block_id: 'block_heading_1',
    run_start: runs[1].source_start,
    run_end: runs[1].source_end,
    old_words: runs[1].raw,
    new_words: 'tonight',
  };
  const parsed = parseChangeWordsMessage(message, map);
  assert.ok(parsed);
  assert.equal(parsed.old_words, 'today');
  assert.equal(parsed.new_words, 'tonight');
  assert.equal(parsed.run_start, runs[1].source_start);
  assert.equal(parsed.block.kind, 'heading');
  assert.equal(parseChangeWordsMessage({ ...message, channel: 'fs81:other:3' }, map), null);
  assert.equal(parseChangeWordsMessage({ ...message, old_words: 'toda' }, map), null);
  assert.equal(parseChangeWordsMessage({ ...message, run_start: 0 }, map), null);
  assert.equal(parseChangeWordsMessage({ ...message, block_id: 'block_picture_1', old_words: 'x', run_start: 1, run_end: 2 }, map), null);
  const editStart = parseEditStartMessage(
    { type: MESSAGE_EDIT_START, channel, block_id: 'block_heading_1', kind: 'heading', run_start: runs[1].source_start },
    map,
  );
  assert.equal(editStart?.run_start, runs[1].source_start);
  assert.equal(parseEditStartMessage({ type: MESSAGE_EDIT_START, channel, block_id: 'block_picture_1', run_start: 1 }, map), null);
  assert.equal(
    parseCancelWordsMessage({ type: MESSAGE_CANCEL_WORDS, channel, block_id: 'block_heading_1', run_start: runs[1].source_start }, map)?.run_start,
    runs[1].source_start,
  );
});

// The engine's map counts characters; a JavaScript string counts each emoji as two.
test('emoji before a section: the marks sit on whole tags and carry the offsets the engine counts', () => {
  const chars = (text: string) => [...text].length;
  const head = '<!doctype html><html><body>';
  const first = '<section><h1>\u{1F389}\u{1F389} Big day \u{1F389}</h1></section>';
  const second = '<section><h2>Second \u{1F680}</h2></section>';
  const html = `${head}${first}${second}</body></html>`;
  const firstAt = chars(head);
  const secondAt = firstAt + chars(first);
  const map = blockMapSchema.parse({
    page: 'run-a:solo:A',
    revision: 3,
    blocks: [
      { block_id: 'block_section_1', kind: 'section', parent_id: null, start: firstAt, end: secondAt },
      { block_id: 'block_heading_1', kind: 'heading', parent_id: 'block_section_1', start: firstAt + 9, end: secondAt - 10 },
      { block_id: 'block_section_2', kind: 'section', parent_id: null, start: secondAt, end: secondAt + chars(second) },
      {
        block_id: 'block_heading_2',
        kind: 'heading',
        parent_id: 'block_section_2',
        start: secondAt + 9,
        end: secondAt + chars(second) - 10,
      },
    ],
  });

  const marked = annotateHtml(html, map);
  assert.equal(
    marked.replace(/<span data-fs-run-start[^>]*>|<\/span>/g, '').replace(/ data-fs-block-(id|kind)="[^"]*"/g, ''),
    html,
    'without the marks the stored HTML is back exactly',
  );
  for (const [tag, id] of [['section', 'block_section_1'], ['h1', 'block_heading_1'], ['section', 'block_section_2'], ['h2', 'block_heading_2']]) {
    assert.ok(marked.includes(`<${tag} data-fs-block-id="${id}"`), `${id} is marked on its own tag`);
  }

  const wordsAt = secondAt + chars('<section><h2>');
  const run = /<h2[^>]*><span data-fs-run-start="(\d+)" data-fs-run-end="(\d+)"[^>]*data-fs-run-words="([^"]*)"/.exec(marked);
  assert.ok(run);
  assert.deepEqual([Number(run[1]), Number(run[2])], [wordsAt, wordsAt + chars('Second \u{1F680}')]);
  assert.equal([...html].slice(Number(run[1]), Number(run[2])).join(''), 'Second \u{1F680}');

  // The words the preview reports back are taken, emoji and all.
  const parsed = parseChangeWordsMessage(
    {
      type: MESSAGE_CHANGE_WORDS,
      channel: selectionChannel(map.page, map.revision),
      block_id: 'block_heading_2',
      run_start: Number(run[1]),
      run_end: Number(run[2]),
      old_words: run[3],
      new_words: 'Third',
    },
    map,
  );
  assert.equal(parsed?.run_start, wordsAt);
});
