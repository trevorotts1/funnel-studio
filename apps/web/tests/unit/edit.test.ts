import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { blockMapSchema, type BlockMap } from '../../src/lib/contract/blocks';
import { STYLE_PROPERTIES, styleChangeSchema } from '../../src/lib/contract/commands';
import {
  ALIGNMENT_VALUES,
  BOOL_STYLE_PROPERTIES,
  CURRENT_TEXT_LABEL,
  SET_LINK_LABEL,
  SET_STYLE_ACTION,
  TEXT_BAR_CONTROLS,
  TEXT_BAR_LABEL,
  TEXT_BAR_PROPERTIES,
  TEXT_SIZE_VALUES,
  WORD_CHANGE_ACTION,
  appliedStyleFor,
  editReducer,
  initialEditState,
  isPressed,
  nextToggleValue,
  parseEngineAnswer,
  requestStyleChange,
  requestWordChange,
  runStylePress,
  runWordCommit,
  splitPageRef,
  styleCommandFor,
  toggleStyleValue,
  wordChangeCommandFor,
  wordChangeInputsSchema,
  type EditorCommand,
  type EditState,
  type StyleValue,
  type TextBarProperty,
} from '../../src/lib/edit';
import { blockById, textRunsForBlock } from '../../src/lib/select';
import { TextBar } from '../../src/components/select/TextBar';
import { EditNoticeView } from '../../src/components/select/EditorSelection';
import { EditorSelection } from '../../src/components/select/EditorSelection';

const STORED = [
  '<section id="hero">',
  '  <h1>Start <strong>today</strong> with <em>us</em></h1>',
  '  <p>Tom &amp; Jerry save <a href="https://example.com/seat">their seat</a> now.</p>',
  '  <button type="submit">Save my seat</button>',
  '</section>',
].join('\n');

function bounds(html: string, open: string, close: string | null): { start: number; end: number } {
  const start = html.indexOf(open);
  assert.ok(start >= 0, `found ${open}`);
  if (close === null) return { start, end: start + open.length };
  const closeAt = html.indexOf(close, start + open.length);
  assert.ok(closeAt >= 0, `found ${close}`);
  return { start, end: closeAt + close.length };
}

function makeMap(html: string = STORED): BlockMap {
  const section = bounds(html, '<section id="hero">', '</section>');
  const heading = bounds(html, '<h1>', '</h1>');
  const text = bounds(html, '<p>', '</p>');
  const button = bounds(html, '<button type="submit">', '</button>');
  return blockMapSchema.parse({
    page: 'run-a:solo:A',
    revision: 3,
    blocks: [
      { block_id: 'block_section_1', kind: 'section', parent_id: null, ...section },
      { block_id: 'block_heading_1', kind: 'heading', parent_id: 'block_section_1', ...heading },
      { block_id: 'block_text_1', kind: 'text', parent_id: 'block_section_1', ...text },
      { block_id: 'block_button_1', kind: 'button', parent_id: 'block_section_1', ...button },
    ].sort((a, b) => a.start - b.start),
  });
}

// Stand-in for F39's words-only splice: replaces only the exact old words at
// the offset, leaving every other byte as it was.
function applyTextChange(html: string, offset: number, oldText: string, newText: string): string {
  assert.equal(html.slice(offset, offset + oldText.length), oldText, 'the offset cuts the old words exactly');
  return html.slice(0, offset) + newText + html.slice(offset + oldText.length);
}

function answer(state: 'done' | 'refused', extra: Record<string, unknown> = {}) {
  return {
    schema_version: '1.0',
    command_id: 'command-1',
    request_key: 'request-1',
    action: WORD_CHANGE_ACTION,
    state,
    message: state === 'done' ? 'Changed the words.' : 'The old words no longer match the page at that position.',
    details: {},
    observed_version: state === 'done' ? 4 : null,
    prior_version: 3,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// F81-A3 — one page.change_text command with the offset from the block map;
// a refusal shows the reason and the current text; Escape sends nothing.
// ---------------------------------------------------------------------------

test('F81-A3: a word change sends exactly one text-change command with the block map offset', async () => {
  const map = makeMap();
  const heading = blockById(map, 'block_heading_1')!;
  const runs = textRunsForBlock(STORED, heading, map.blocks);
  const today = runs[1];
  assert.equal(today.raw, 'today');

  assert.deepEqual(splitPageRef('run-a:solo:A'), { run_id: 'run-a', page_key: 'solo', version: 'A' });
  assert.deepEqual(splitPageRef('campaign-1:landing:B'), { run_id: 'campaign-1', page_key: 'landing', version: 'B' });
  assert.equal(splitPageRef('not-a-page'), null);
  assert.equal(splitPageRef('run a:solo:A'), null);

  const built = wordChangeCommandFor({
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: map,
    block_id: 'block_heading_1',
    offset: today.source_start,
    old_text: today.raw,
    new_text: 'tonight',
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.command.action, 'page.change_text');
  assert.deepEqual(Object.keys(built.command.inputs).sort(), [
    'new_text',
    'offset',
    'old_text',
    'page_key',
    'revision',
    'version',
  ]);
  assert.deepEqual(built.command.inputs, {
    page_key: 'solo',
    version: 'A',
    revision: 3,
    offset: today.source_start,
    old_text: 'today',
    new_text: 'tonight',
  });
  assert.equal(built.command.run_id, 'run-a');
  assert.deepEqual(built.command.target, { kind: 'page', id: 'run-a:solo:A' });
  assert.equal(built.command.expected_revision, 3);
  assert.equal(wordChangeInputsSchema.safeParse(built.command.inputs).success, true);
  assert.equal(STORED.slice(today.source_start, today.source_start + 'today'.length), 'today');
  assert.equal(STORED.slice(today.source_start, today.source_end), 'today');

  // The one dispatch call: a stand-in engine answers done and one command
  // was sent, carrying the offset from the block map.
  const sent: EditorCommand[] = [];
  const outcome = await requestWordChange(
    {
      page_ref: 'run-a:solo:A',
      revision: 3,
      block_map: map,
      block_id: 'block_heading_1',
      offset: today.source_start,
      old_text: today.raw,
      old_display: today.words,
      new_text: 'tonight',
    },
    {
      run_command: (command) => {
        sent.push(command);
        return answer('done', { details: { revision: 4, changes: [{ offset: today.source_start, old_text: 'today', new_text: 'tonight' }] } });
      },
    },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sent, true);
  assert.equal(outcome.revision, 4);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'page.change_text');
  assert.equal(sent[0].inputs.offset, today.source_start);
  assert.equal(sent[0].inputs.old_text, 'today');
  assert.equal(sent[0].inputs.new_text, 'tonight');
  assert.equal(applyTextChange(STORED, today.source_start, 'today', 'tonight').includes('<strong>tonight</strong>'), true);

  // Invalid word changes send nothing and say why.
  const local = await requestWordChange(
    {
      page_ref: 'run-a:solo:A',
      revision: 3,
      block_map: map,
      block_id: 'block_heading_1',
      offset: today.source_start,
      old_text: today.raw,
      old_display: 'today',
      new_text: '',
    },
    { run_command: () => assert.fail('nothing is sent for empty words') },
  );
  assert.equal(local.ok, false);
  assert.equal(local.sent, false);
  assert.match(local.reason ?? '', /Type some words/);
  assert.equal(local.current_text, 'today');

  const outside = wordChangeCommandFor({
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: map,
    block_id: 'block_heading_1',
    offset: heading.start,
    old_text: '<h1>Start',
    new_text: 'Start',
  });
  assert.equal(outside.ok, true, 'the offset rule is the block boundary; the engine checks visibility');
  const tooBig = wordChangeCommandFor({
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: map,
    block_id: 'block_heading_1',
    offset: heading.end - 1,
    old_text: '1234',
    new_text: 'x',
  });
  assert.equal(tooBig.ok, false);
  const unknownBlock = wordChangeCommandFor({
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: map,
    block_id: 'block_missing',
    offset: 1,
    old_text: 'a',
    new_text: 'b',
  });
  assert.equal(unknownBlock.ok, false);
  const badPage = wordChangeCommandFor({
    page_ref: 'not-a-page',
    revision: 3,
    block_map: map,
    block_id: 'block_heading_1',
    offset: today.source_start,
    old_text: 'today',
    new_text: 'tonight',
  });
  assert.equal(badPage.ok, false);
  assert.match(badPage.ok ? '' : badPage.reason, /page address/);
});

test('F81-A3: a refused change shows the reason and the current text, and Escape restores the old words with nothing sent', async () => {
  const map = makeMap();
  const heading = blockById(map, 'block_heading_1')!;
  const today = textRunsForBlock(STORED, heading, map.blocks)[1];
  const request = {
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: map,
    block_id: 'block_heading_1',
    offset: today.source_start,
    old_text: today.raw,
    old_display: 'today',
    new_text: 'tonight',
  };

  // The engine's own F39 refusal carries the reason and details.current_text.
  const sent: EditorCommand[] = [];
  const refused = await requestWordChange(request, {
    run_command: (command) => {
      sent.push(command);
      return answer('refused', {
        message: 'The old words no longer match the page at that position.',
        details: { reason: 'mismatch', current_text: 'Right now', offset: today.source_start },
      });
    },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(refused.reason, 'The old words no longer match the page at that position.');
  assert.equal(refused.current_text, 'Right now');

  // Wrapped answers and simple stand-in refusals read the same way.
  const wrapped = parseEngineAnswer({
    ok: true,
    result: answer('refused', { details: { current_text: 'Fresh words' }, message: 'Changed elsewhere.' }),
  });
  assert.equal(wrapped.refused, true);
  assert.equal(wrapped.reason, 'Changed elsewhere.');
  assert.equal(wrapped.current_text, 'Fresh words');
  assert.equal(parseEngineAnswer({ ok: false, message: 'No' }).refused, true);
  assert.equal(parseEngineAnswer({ state: 'done', message: 'Done' }).refused, false);
  assert.equal(parseEngineAnswer({ ok: true }).refused, false);
  assert.equal(parseEngineAnswer(null).refused, true);

  // The reducer keeps the old words on screen, shows reason and current text.
  let state = initialEditState(3);
  state = editReducer(state, {
    type: 'edit-start',
    editing: { block_id: 'block_heading_1', kind: 'heading', run_start: today.source_start, run_end: today.source_end, old_display: 'today', current_words: 'today' },
  });
  state = editReducer(state, { type: 'select', block_id: 'block_heading_1', kind: 'heading' });
  state = editReducer(state, {
    type: 'edit-start',
    editing: { block_id: 'block_heading_1', kind: 'heading', run_start: today.source_start, run_end: today.source_end, old_display: 'today', current_words: 'today' },
  });
  state = editReducer(state, { type: 'edit-typed', words: 'tonight' });
  assert.equal(state.editing?.current_words, 'tonight');

  let calls = 0;
  const outcome = await runWordCommit(
    state,
    request,
    {
      run_command: () => {
        calls += 1;
        return answer('refused', {
          message: 'The old words no longer match the page at that position.',
          details: { current_text: 'Right now', offset: today.source_start },
        });
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(outcome.outcome.ok, false);
  assert.equal(outcome.state.editing, null);
  assert.equal(outcome.state.pending, null);
  assert.equal(outcome.state.notice?.kind, 'refused');
  assert.equal(outcome.state.notice?.reason, 'The old words no longer match the page at that position.');
  assert.equal(outcome.state.notice?.current_text, 'Right now');
  assert.equal(outcome.state.last_revision, null, 'a refused change writes no revision');

  // Escape: the typed words go back to the old words and nothing is sent.
  let escapeCalls = 0;
  let escaped = initialEditState(3);
  escaped = editReducer(escaped, {
    type: 'edit-start',
    editing: { block_id: 'block_heading_1', kind: 'heading', run_start: today.source_start, run_end: today.source_end, old_display: 'today', current_words: 'today' },
  });
  escaped = editReducer(escaped, { type: 'edit-typed', words: 'something else' });
  escaped = editReducer(escaped, { type: 'edit-cancel' });
  assert.equal(escaped.editing?.current_words, 'today', 'the old words are back');
  assert.equal(escaped.pending, null);
  assert.equal(escaped.notice, null);
  assert.equal(escapeCalls, 0);
  const noRunner = await requestWordChange(request, {});
  assert.equal(noRunner.sent, false);
  assert.match(noRunner.reason ?? '', /page engine/);
  assert.equal(escapeCalls, 0);

  // A throwing dispatch is a real refusal with the reason and the old words.
  const thrown = await requestWordChange(request, {
    run_command: () => {
      throw new Error('The app cannot be reached right now.');
    },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.sent, true);
  assert.equal(thrown.reason, 'The app cannot be reached right now.');
  assert.equal(thrown.current_text, 'today');
});

// ---------------------------------------------------------------------------
// F81-A7 — several runs in one text block: each run is its own command, the
// other runs stay byte-for-byte, and a new word takes the run's own style.
// ---------------------------------------------------------------------------

test('F81-A7: each run is changed by its own command, other runs stay byte-for-byte, new words keep the run style', async () => {
  const map = makeMap();
  const heading = blockById(map, 'block_heading_1')!;
  const text = blockById(map, 'block_text_1')!;
  const headingRuns = textRunsForBlock(STORED, heading, map.blocks);
  const textRuns = textRunsForBlock(STORED, text, map.blocks);
  assert.equal(headingRuns.length, 4);
  assert.deepEqual(headingRuns.map((run) => run.raw), ['Start ', 'today', ' with ', 'us']);
  assert.deepEqual(textRuns.map((run) => run.raw), ['Tom &amp; Jerry save ', 'their seat', ' now.']);

  // One run, one command: the bold word "today" becomes "tonight".
  const sent: EditorCommand[] = [];
  const bold = headingRuns[1];
  const outcome = await runWordCommit(
    initialEditState(3),
    {
      page_ref: 'run-a:solo:A',
      revision: 3,
      block_map: map,
      block_id: 'block_heading_1',
      offset: bold.source_start,
      old_text: bold.raw,
      old_display: bold.words,
      new_text: 'tonight',
    },
    {
      run_command: (command) => {
        sent.push(command);
        return answer('done', { details: { revision: 4 } });
      },
    },
  );
  assert.equal(outcome.outcome.ok, true);
  assert.equal(sent.length, 1, 'one text-change command for one run');
  assert.equal(sent[0].inputs.old_text, 'today');
  assert.equal(sent[0].inputs.new_text, 'tonight');
  assert.equal(sent[0].inputs.offset, bold.source_start);

  const afterBold = applyTextChange(STORED, bold.source_start, 'today', 'tonight');
  assert.equal(afterBold, STORED.replace('Start <strong>today</strong> with <em>us</em>', 'Start <strong>tonight</strong> with <em>us</em>'));
  assert.ok(afterBold.includes('<strong>tonight</strong>'), 'the new word keeps the bold run style');
  // Every byte outside the changed run is untouched: the words before it, the
  // tags around it, the other runs and the rest of the page.
  assert.equal(afterBold.slice(0, bold.source_start), STORED.slice(0, bold.source_start));
  assert.equal(
    afterBold.slice(bold.source_start + 'tonight'.length),
    STORED.slice(bold.source_end),
    'every other run keeps its words, colour, weight and link byte-for-byte',
  );
  assert.ok(afterBold.includes('<strong>tonight</strong>'));
  assert.ok(afterBold.includes(' with <em>us</em>'));
  const afterBoldMap = makeMap(afterBold);
  const afterBoldRuns = textRunsForBlock(afterBold, blockById(afterBoldMap, 'block_heading_1')!, afterBoldMap.blocks);
  assert.deepEqual(afterBoldRuns.map((run) => run.raw), ['Start ', 'tonight', ' with ', 'us']);

  // The linked words: "their seat" becomes "your seat" and stays inside the same link.
  const linkRun = textRuns[1];
  const linkCommand = wordChangeCommandFor({
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: map,
    block_id: 'block_text_1',
    offset: linkRun.source_start,
    old_text: linkRun.raw,
    new_text: 'your seat',
  });
  assert.equal(linkCommand.ok, true);
  if (linkCommand.ok) {
    const afterLink = applyTextChange(STORED, linkRun.source_start, linkRun.raw, 'your seat');
    assert.ok(afterLink.includes('<a href="https://example.com/seat">your seat</a>'));
    assert.equal(afterLink.slice(0, linkRun.source_start), STORED.slice(0, linkRun.source_start), 'the words before the link run are byte-for-byte');
    assert.equal(
      afterLink.slice(linkRun.source_start + 'your seat'.length),
      STORED.slice(linkRun.source_end),
      'the words after the link run and every other run are byte-for-byte',
    );
    assert.ok(afterLink.includes('Tom &amp; Jerry save <a href="https://example.com/seat">your seat</a> now.'));
    const afterLinkMap = makeMap(afterLink);
    const afterLinkRuns = textRunsForBlock(afterLink, blockById(afterLinkMap, 'block_text_1')!, afterLinkMap.blocks);
    assert.equal(afterLinkRuns[1].words, 'your seat');
    assert.equal(afterLinkRuns[1].source_start, linkRun.source_start);
  }

  // The plain run before the link keeps its entity bytes when the link run changes.
  const headRun = textRuns[0];
  assert.equal(headRun.raw, 'Tom &amp; Jerry save ');
  const afterHead = applyTextChange(STORED, headRun.source_start, headRun.raw, 'Sam and Jerry save ');
  assert.ok(afterHead.includes('Sam and Jerry save <a href="https://example.com/seat">their seat</a> now.'));
  assert.equal(afterHead.slice(headRun.source_start + 'Sam and Jerry save '.length), STORED.slice(headRun.source_end), 'the link run and its link stay byte-for-byte');
  // Each run of one block makes its own offset; no two commands share an offset.
  const offsets = new Set<number>();
  for (const run of headingRuns.filter((entry) => entry.raw.length > 0)) {
    const built = wordChangeCommandFor({
      page_ref: 'run-a:solo:A',
      revision: 3,
      block_map: map,
      block_id: 'block_heading_1',
      offset: run.source_start,
      old_text: run.raw,
      new_text: 'word',
    });
    assert.equal(built.ok, true);
    if (built.ok) {
      const offset = built.command.inputs.offset as number;
      assert.equal(offsets.has(offset), false);
      offsets.add(offset);
      assert.equal(STORED.slice(offset, offset + run.raw.length), run.raw);
    }
  }
});

// ---------------------------------------------------------------------------
// F81-A4 — every text bar control sends one set-style command with a value
// from the contract's list; a refused value shows the reason and changes
// nothing on screen.
// ---------------------------------------------------------------------------

function controlValues(): Array<{ property: TextBarProperty; values: StyleValue[] }> {
  return [
    { property: 'text_size', values: [...TEXT_SIZE_VALUES] },
    { property: 'bold', values: [true, false] },
    { property: 'italic', values: [true, false] },
    { property: 'underline', values: [true, false] },
    { property: 'strike_through', values: [true, false] },
    { property: 'alignment', values: [...ALIGNMENT_VALUES] },
    { property: 'colour', values: ['#aa0000', '#00aa00'] },
    { property: 'link', values: ['https://example.com/offer', 'https://example.com/book'] },
  ];
}

test('F81-A4: each text bar control sends one set-style command with a value from the contract list', async () => {
  const contractProperties = STYLE_PROPERTIES.map((entry) => entry.property);
  assert.deepEqual([...TEXT_BAR_PROPERTIES], [
    'text_size',
    'bold',
    'italic',
    'underline',
    'strike_through',
    'alignment',
    'colour',
    'link',
  ]);
  assert.deepEqual(TEXT_BAR_CONTROLS.map((control) => control.property), [...TEXT_BAR_PROPERTIES]);
  for (const property of TEXT_BAR_PROPERTIES) {
    assert.ok(contractProperties.includes(property), `${property} is on the contract list`);
  }
  assert.deepEqual([...TEXT_SIZE_VALUES], ['xs', 'sm', 'md', 'lg', 'xl', '2xl']);
  assert.deepEqual([...ALIGNMENT_VALUES], ['left', 'centre', 'right']);
  assert.deepEqual([...BOOL_STYLE_PROPERTIES], ['bold', 'italic', 'underline', 'strike_through']);

  const map = makeMap();
  const palette = ['#aa0000', '#00aa00'];
  const heading = blockById(map, 'block_heading_1')!;

  // Every value a control can send passes the frozen contract schema and
  // builds one page.set_style command.
  const sent: EditorCommand[] = [];
  let state: EditState = editReducer(initialEditState(3), { type: 'select', block_id: 'block_heading_1', kind: 'heading' });
  let presses = 0;
  let revision = 3;

  for (const { property, values } of controlValues()) {
    for (const value of values) {
      // For toggles the control sends the next value from the accepted style.
      let actual = value;
      if ((BOOL_STYLE_PROPERTIES as readonly string[]).includes(property) && typeof value === 'boolean') {
        actual = nextToggleValue(state, 'block_heading_1', property as (typeof BOOL_STYLE_PROPERTIES)[number]);
        assert.equal(actual, value, 'the first press of a toggle turns it on from off');
      }
      const built = styleCommandFor({
        page_ref: 'run-a:solo:A',
        revision,
        block_id: 'block_heading_1',
        property,
        value: actual,
        palette,
      });
      assert.equal(built.ok, true, `${property}=${String(value)} builds`);
      if (!built.ok) continue;
      assert.equal(styleChangeSchema.safeParse(built.inputs).success, true, `${property}=${String(value)} is on the contract list`);
      assert.equal(built.command.action, SET_STYLE_ACTION);
      assert.equal(built.command.run_id, 'run-a');
      assert.deepEqual(built.command.target, { kind: 'page', id: 'run-a:solo:A' });
      assert.equal(built.command.expected_revision, revision);
      assert.deepEqual(built.command.inputs, {
        page: 'run-a:solo:A',
        revision,
        block_id: 'block_heading_1',
        property,
        value: actual,
      });

      // One press, one command, one accepted answer.
      const before = state;
      const next = await runStylePress(
        before,
        { page_ref: 'run-a:solo:A', revision, block_id: 'block_heading_1', property, value: actual },
        {
          palette,
          run_command: (command) => {
            sent.push(command);
            presses += 1;
            revision += 1;
            return { state: 'done', message: 'Styled.', details: { revision }, observed_version: revision };
          },
        },
      );
      state = next.state;
      assert.equal(next.outcome.ok, true);
      assert.equal(sent.length, presses, 'exactly one command per press');
      assert.equal(sent[sent.length - 1].action, 'page.set_style');
      assert.equal(sent[sent.length - 1].inputs.property, property);
      assert.deepEqual(sent[sent.length - 1].inputs.value, actual);
      assert.equal(({ ...state.applied_style.block_heading_1 } as Record<string, unknown>)[property], actual);
      assert.equal(state.pending, null);
      assert.equal(state.notice, null);
    }
  }
  assert.equal(sent.length, presses);
  assert.equal(presses, 21);
  assert.equal(isPressed(state, 'block_heading_1', 'colour', '#00aa00'), true);
  assert.equal(isPressed(state, 'block_heading_1', 'bold', false), true);
  assert.equal(appliedStyleFor(state, 'block_heading_1').alignment, 'right');
  assert.equal(appliedStyleFor(state, 'block_heading_1').link, 'https://example.com/book');
  assert.equal(state.revision, revision);
  assert.equal(state.last_revision, revision);

  // Toggle helper: bold turns on, then off; the next value comes from the accepted style only.
  assert.equal(toggleStyleValue('bold', undefined), true);
  assert.equal(toggleStyleValue('bold', false), true);
  assert.equal(toggleStyleValue('bold', true), false);
  assert.equal(nextToggleValue(initialEditState(3), 'block_heading_1', 'italic'), true);

  // Every text bar control appears in the rendered bar as a keyboard control.
  const html = renderToStaticMarkup(
    createElement(TextBar, {
      block_id: 'block_heading_1',
      block_label: 'Heading',
      style: { bold: true, colour: '#aa0000' },
      palette,
      on_style: () => {},
    }),
  );
  assert.ok(html.includes(`role="toolbar"`));
  assert.ok(html.includes(`aria-label="${TEXT_BAR_LABEL}"`));
  assert.ok(html.includes('data-component="text-bar"'));
  for (const size of TEXT_SIZE_VALUES) assert.ok(html.includes(`aria-label="Text size ${size}"`));
  for (const label of ['Bold', 'Italic', 'Underline', 'Strike-through', 'Align left', 'Align centre', 'Align right']) {
    assert.ok(html.includes(`aria-label="${label}"`));
  }
  assert.ok(html.includes('aria-label="Colour #aa0000"') && html.includes('aria-label="Colour #00aa00"'));
  assert.ok(html.includes('aria-label="Link address"'));
  assert.ok(html.includes(SET_LINK_LABEL));
  assert.ok(html.includes('aria-pressed="true"'), 'the accepted bold style is shown pressed');
  assert.ok(!/tabindex="[1-9]/.test(html), 'no positive tabindex');
  assert.ok(!html.includes('<a '), 'no control is a link');
  const noColours = renderToStaticMarkup(
    createElement(TextBar, {
      block_id: 'block_heading_1',
      block_label: 'Heading',
      style: {},
      palette: [],
      on_style: () => {},
    }),
  );
  assert.ok(noColours.includes('No page colours are stored yet.'));
  assert.ok(blockById(map, 'block_heading_1')?.kind === heading.kind);
});

test('F81-A4: a control whose value the engine refuses shows the reason and changes nothing on screen', async () => {
  const map = makeMap();
  const palette = ['#aa0000', '#00aa00'];
  const accepted: EditState = editReducer(
    editReducer(initialEditState(3), { type: 'select', block_id: 'block_heading_1', kind: 'heading' }),
    { type: 'style-applied', block_id: 'block_heading_1', property: 'bold', value: true, revision: 4 },
  );
  assert.equal(accepted.applied_style.block_heading_1?.bold, true);

  // Engine refusal for a colour outside the page's palette (server side).
  const sent: EditorCommand[] = [];
  const refused = await runStylePress(
    accepted,
    { page_ref: 'run-a:solo:A', revision: 4, block_id: 'block_heading_1', property: 'colour', value: '#123456' },
    {
      palette: ['#aa0000', '#00aa00', '#123456'],
      run_command: (command) => {
        sent.push(command);
        return {
          state: 'refused',
          message: "The colour #123456 is not in the page's palette or the brand's stored colours.",
          details: {},
          failure_code: 'invalid_input',
        };
      },
    },
  );
  assert.equal(sent.length, 1, 'the control sent one set-style command');
  assert.equal(sent[0].inputs.property, 'colour');
  assert.equal(sent[0].inputs.value, '#123456');
  assert.equal(refused.outcome.ok, false);
  assert.equal(refused.outcome.sent, true);
  assert.equal(refused.state.pending, null);
  assert.equal(refused.state.pending_style, null);
  assert.equal(refused.state.notice?.kind, 'refused');
  assert.match(refused.state.notice?.reason ?? '', /not in the page's palette/);
  assert.deepEqual(refused.state.applied_style.block_heading_1, { bold: true }, 'nothing on screen changed');
  assert.equal(refused.state.revision, 4);
  assert.equal(refused.state.last_revision, 4, 'the last accepted revision is unchanged by a refusal');

  // Engine refusal for a bad value (say a link the engine will not take).
  const refusedLink = await runStylePress(
    accepted,
    { page_ref: 'run-a:solo:A', revision: 4, block_id: 'block_heading_1', property: 'link', value: 'not-a-link' },
    {
      palette,
      run_command: () => ({
        ok: false,
        message: 'The link target is not a page of this campaign, a stored booking or checkout address, or a safe https address.',
      }),
    },
  );
  assert.equal(refusedLink.outcome.sent, true);
  assert.equal(refusedLink.state.notice?.kind, 'refused');
  assert.match(refusedLink.state.notice?.reason ?? '', /link target/);
  assert.deepEqual(refusedLink.state.applied_style.block_heading_1, { bold: true });

  // Values outside the contract list are refused before any command is sent.
  const invalid: Array<{ property: string; value: unknown }> = [
    { property: 'text_size', value: '3xl' },
    { property: 'alignment', value: 'justify' },
    { property: 'bold', value: 'yes' },
    { property: 'colour', value: '#12345' },
    { property: 'colour', value: '#123456' },
    { property: 'link', value: 'has a space' },
    { property: 'link', value: '' },
    { property: 'corner', value: 12 },
    { property: 'visible', value: true },
  ];
  let zeroCalls = 0;
  for (const entry of invalid) {
    const result = await runStylePress(
      accepted,
      { page_ref: 'run-a:solo:A', revision: 4, block_id: 'block_heading_1', property: entry.property as TextBarProperty, value: entry.value as StyleValue },
      {
        palette,
        run_command: () => {
          zeroCalls += 1;
          return { state: 'done' };
        },
      },
    );
    assert.equal(result.outcome.ok, false, `${entry.property}=${String(entry.value)} refused`);
    assert.equal(result.outcome.sent, false, `${entry.property}=${String(entry.value)} sends nothing`);
    assert.equal(result.state.pending, null);
    assert.equal(result.state.notice?.kind, 'refused');
    assert.ok((result.state.notice?.reason ?? '').length > 0);
    assert.deepEqual(result.state.applied_style.block_heading_1, { bold: true }, 'nothing on screen changed');
  }
  assert.equal(zeroCalls, 0);

  // The refusal notice shows both the reason and the current text (for a word change).
  const noticeHtml = renderToStaticMarkup(
    createElement(EditNoticeView, {
      notice: { kind: 'refused', reason: 'The old words no longer match the page at that position.', current_text: 'Right now' },
    }),
  );
  assert.ok(noticeHtml.includes('role="alert"'));
  assert.ok(noticeHtml.includes('The old words no longer match the page at that position.'));
  assert.ok(noticeHtml.includes(`${CURRENT_TEXT_LABEL}: Right now`));
});

test('F81-A4: requestStyleChange handles wrapped/refused/thrown answers and keeps the command to one', async () => {
  const map = makeMap();
  const palette = ['#aa0000'];
  let calls = 0;
  const done = await requestStyleChange(
    { page_ref: 'run-a:solo:A', revision: 3, block_id: 'block_heading_1', property: 'text_size', value: 'lg', palette },
    {
      run_command: () => {
        calls += 1;
        return { ok: true, result: { state: 'done', message: 'Set text_size.', details: { revision: 5 } } };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(done.ok, true);
  assert.equal(done.revision, 5);
  assert.equal(done.inputs?.property, 'text_size');

  const wrappedRefusal = await requestStyleChange(
    { page_ref: 'run-a:solo:A', revision: 5, block_id: 'block_heading_1', property: 'italic', value: true, palette },
    { run_command: () => ({ ok: true, result: { state: 'refused', message: 'Not here.', details: {} } }) },
  );
  assert.equal(wrappedRefusal.ok, false);
  assert.equal(wrappedRefusal.reason, 'Not here.');

  const thrown = await requestStyleChange(
    { page_ref: 'run-a:solo:A', revision: 5, block_id: 'block_heading_1', property: 'italic', value: true, palette },
    {
      run_command: () => {
        throw new Error('The app cannot be reached right now.');
      },
    },
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.sent, true);
  assert.equal(thrown.reason, 'The app cannot be reached right now.');

  const missing = await requestStyleChange(
    { page_ref: 'run-a:solo:A', revision: 5, block_id: 'block_heading_1', property: 'italic', value: true, palette },
    {},
  );
  assert.equal(missing.sent, false);
  assert.match(missing.reason ?? '', /page engine/);
  assert.ok(blockById(map, 'block_heading_1'));
});

// ---------------------------------------------------------------------------
// The editor state: selection, pending, accepted and refused changes.
// ---------------------------------------------------------------------------

test('F81: editReducer keeps selection, accepted styles and refusals apart', () => {
  let state = initialEditState(3);
  assert.equal(state.selected_block_id, null);
  state = editReducer(state, { type: 'select', block_id: 'block_heading_1', kind: 'heading' });
  assert.equal(state.selected_block_id, 'block_heading_1');
  assert.equal(state.selected_kind, 'heading');
  state = editReducer(state, {
    type: 'edit-start',
    editing: { block_id: 'block_heading_1', kind: 'heading', run_start: 10, run_end: 15, old_display: 'today', current_words: 'today' },
  });
  state = editReducer(state, { type: 'edit-typed', words: 'tonight' });
  assert.equal(state.editing?.current_words, 'tonight');
  state = editReducer(state, { type: 'edit-commit' });
  assert.equal(state.pending, 'words');
  state = editReducer(state, { type: 'words-applied', block_id: 'block_heading_1', run_start: 10, new_words: 'tonight', revision: 4 });
  assert.equal(state.editing, null);
  assert.equal(state.pending, null);
  assert.equal(state.notice, null);
  assert.equal(state.revision, 4);
  assert.equal(state.last_revision, 4);
  state = editReducer(state, { type: 'style-start', block_id: 'block_heading_1', property: 'bold', value: true });
  assert.equal(state.pending, 'style');
  assert.deepEqual(state.pending_style, { block_id: 'block_heading_1', property: 'bold', value: true });
  state = editReducer(state, { type: 'style-refused', block_id: 'block_heading_1', property: 'bold', reason: 'No.' });
  assert.equal(state.pending, null);
  assert.equal(state.applied_style.block_heading_1, undefined);
  assert.equal(state.notice?.reason, 'No.');
  state = editReducer(state, { type: 'style-local-refused', reason: 'Bad colour.' });
  assert.equal(state.notice?.reason, 'Bad colour.');
  state = editReducer(state, { type: 'clear-notice' });
  assert.equal(state.notice, null);
  state = editReducer(state, { type: 'clear-selection' });
  assert.equal(state.selected_block_id, null);
  assert.equal(state.editing, null);
  assert.deepEqual(appliedStyleFor(state, 'block_heading_1'), {});
  state = editReducer(state, { type: 'set-revision', revision: 6 });
  assert.equal(state.revision, 6);
});

test('F81: the editor selection part renders on its own without sending anything', () => {
  const map = makeMap();
  const html = renderToStaticMarkup(
    createElement(EditorSelection, {
      page_ref: 'run-a:solo:A',
      revision: 3,
      block_map: map,
      run_command: () => assert.fail('server render sends no command'),
    }),
  );
  assert.ok(html.includes('data-component="editor-selection"'));
  assert.ok(html.includes('data-channel="fs81:run-a:solo:A:3"'));
  assert.ok(html.includes('aria-live="polite"'));
});

test('old words of only emoji fit their block: the engine counts each as one character', () => {
  const words = '\u{1F389}'.repeat(8);
  const built = wordChangeCommandFor({
    page_ref: 'run-a:solo:A',
    revision: 3,
    block_map: {
      page: 'run-a:solo:A',
      revision: 3,
      blocks: [{ block_id: 'block_heading_1', kind: 'heading', parent_id: null, start: 0, end: 4 + 8 + 5 }],
    },
    block_id: 'block_heading_1',
    offset: 4,
    old_text: words,
    new_text: 'Party',
  });
  assert.equal(built.ok, true);
});
