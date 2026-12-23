import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tileDataSchema, tileRequestSchema } from '../../src/lib/contract/tiles';
import {
  ADD_TILE_LABEL,
  ADD_TILE_WINDOW_TITLE,
  ASK_AGENT_LABEL,
  AVAILABLE_HEADING,
  CANCEL_LABEL,
  CATALOGUE_TAB_LABEL,
  CHECK_AND_PREVIEW_LABEL,
  GROUPING_LABELS,
  GROUPING_OPTIONS,
  MEASURE_LABELS,
  MEASURE_OPTIONS,
  NOT_CONNECTED_WORDS,
  NOTHING_ADDED_LINE,
  PERIOD_OPTIONS,
  WAITING_FOR_AGENT_LINE,
  WORDS_TAB_LABEL,
  addTileReducer,
  agentAnswerSignature,
  askAgentForTile,
  availableLines,
  buildCatalogueRequest,
  canAddTile,
  defaultCatalogueDraft,
  defaultTitle,
  describeTileRequest,
  extractTileRequest,
  initialAddTileState,
  loadTilePreview,
  periodFromSelectValue,
  periodLabel,
  periodSelectValue,
  prepareAgentAnswer,
  prepareCatalogueTile,
  prepareTile,
  requestCheckedTile,
  tileRequestSignature,
  tileToAdd,
  tileValueText,
  type AddTileState,
  type SendWordsInput,
  type TileCommandRunner,
  type TileData,
  type TileEngineCommand,
  type TileQuery,
  type TileRequest,
} from '../../src/lib/tile-request';
import { AddTileWindow, ADD_TILE_CSS, type AddTileWindowProps } from '../../src/components/asktile/AddTileWindow';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const libFile = join(webRoot, 'src/lib/tile-request.ts');
const componentFile = join(webRoot, 'src/components/asktile/AddTileWindow.tsx');
const requestFixture = JSON.parse(
  readFileSync(join(webRoot, 'tests/fixtures/tile-request.json'), 'utf8'),
) as TileRequest;
const dataFixture = JSON.parse(
  readFileSync(join(webRoot, 'tests/fixtures/tile-data.json'), 'utf8'),
) as TileData;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function renderWindow(props: Partial<AddTileWindowProps> & { dashboard_name: string }): string {
  return renderToStaticMarkup(createElement(AddTileWindow, { open: true, ...props }));
}

function dataFor(query: TileQuery, overrides: Partial<TileData> = {}): TileData {
  return {
    ...clone(dataFixture),
    request: {
      measure: query.measure,
      grouping: query.grouping,
      period: clone(query.period),
      filters: clone(query.filters),
    },
    ...overrides,
  };
}

type StandInOptions = {
  requestAnswer?: unknown;
  dataAnswer?: unknown;
  dataFor?: (query: TileQuery) => TileData;
};

function engineStandIn(options: StandInOptions = {}) {
  const calls: TileEngineCommand[] = [];
  const run: TileCommandRunner = async (command) => {
    calls.push(command);
    if (command.name === 'tile.request') {
      if (options.requestAnswer !== undefined) return clone(options.requestAnswer);
      return { state: 'done', message: 'Tile request checked', details: clone(command.input) };
    }
    if (command.name === 'tile.data') {
      if (options.dataAnswer !== undefined) return clone(options.dataAnswer);
      const query = command.input as TileQuery;
      const data = options.dataFor ? options.dataFor(query) : dataFor(query);
      return { state: 'done', message: 'Tile data', details: clone(data) };
    }
    return { state: 'refused', message: `unknown command ${command.name}` };
  };
  return { calls, run };
}

function previewState(request: TileRequest, data: TileData): AddTileState {
  return addTileReducer(
    addTileReducer(initialAddTileState(), { type: 'checking' }),
    { type: 'preview_ready', request, data },
  );
}

// ---------------------------------------------------------------------------
// F89-A1 — a sentence becomes a tile only through a tile request the engine
// has checked; a refused request shows what is available and adds nothing.
// ---------------------------------------------------------------------------

test('F89-A1: words sent to the agent add nothing until the engine checks a tile request', async () => {
  const checkedRequest = tileRequestSchema.parse(requestFixture);
  const sent: SendWordsInput[] = [];
  const untouched: TileCommandRunner = (command) => {
    assert.fail(`the sentence alone must not reach the engine (${command.name})`);
  };

  const waiting = await askAgentForTile(
    {
      sendWords: (input) => {
        sent.push(input);
        return { ok: true };
      },
      runCommand: untouched,
    },
    { dashboard_name: 'Main', sentence: 'Sign-ups by audience, last 7 days' },
  );
  assert.equal(waiting.ok, true);
  if (waiting.ok) {
    assert.equal(waiting.waiting, true);
    assert.ok(waiting.prompt.includes('Main'));
    assert.ok(waiting.prompt.includes('Sign-ups by audience, last 7 days'));
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].dashboard_name, 'Main');
  assert.equal(sent[0].words, 'Sign-ups by audience, last 7 days');
  assert.equal(sent[0].chat_id, null);
  assert.ok(sent[0].text.includes('"Main" dashboard'));

  let state = addTileReducer(initialAddTileState(), { type: 'set_mode', mode: 'words' });
  state = addTileReducer(state, { type: 'set_words', words: 'Sign-ups by audience, last 7 days' });
  state = addTileReducer(state, { type: 'checking' });
  state = addTileReducer(state, { type: 'waiting', notice: WAITING_FOR_AGENT_LINE });
  assert.equal(state.status, 'waiting');
  assert.equal(canAddTile(state), false);
  assert.equal(tileToAdd(state), null, 'words alone add nothing');
  const waitingHtml = renderWindow({ dashboard_name: 'Main', initial_state: state });
  assert.ok(waitingHtml.includes(WAITING_FOR_AGENT_LINE));
  assert.ok(!waitingHtml.includes('data-tile-preview'));
  assert.match(waitingHtml, /<button[^>]*disabled=""[^>]*>Add<\/button>/);

  // The agent's tile_request card still goes through F71's tile.request and
  // tile.data before the preview exists.
  const stand = engineStandIn();
  const card = { card_kind: 'tile_request', content: clone(checkedRequest), title: 'Tile request: checked' };
  const prepared = await prepareAgentAnswer(stand.run, card);
  assert.equal(prepared.ok, true);
  if (prepared.ok) {
    assert.deepEqual(prepared.request, checkedRequest);
    assert.deepEqual(prepared.data, dataFor({
      measure: checkedRequest.measure,
      grouping: checkedRequest.grouping,
      period: checkedRequest.period,
      filters: checkedRequest.filters,
    }));
  }
  assert.deepEqual(stand.calls.map((call) => call.name), ['tile.request', 'tile.data']);
  assert.deepEqual(stand.calls[0].input, checkedRequest);
  assert.equal(agentAnswerSignature(card), tileRequestSignature(checkedRequest));
});

test('F89-A1: a refused request shows what is available and nothing is added', async () => {
  const available = {
    measures: ['visitors', 'sign_ups'],
    groupings: ['funnel', 'audience'],
    filters: ['campaign_id', 'source', 'ad_network'],
    periods: '1, 7 or 30 days, or two dates YYYY-MM-DD',
  };
  const refusalAnswer = {
    state: 'refused',
    message: 'Not a tile request in the catalogue: measure "profit" is not in the catalogue.',
    failure_code: 'invalid_input',
    recovery_action: 'Ask for one of the available measures.',
    details: { problems: ['measure "profit" is not in the catalogue'], available },
  };
  // Out-of-catalogue names are refused before any command; the available list shows.
  const localStand = engineStandIn();
  const local = await prepareTile(localStand.run, { ...requestFixture, measure: 'profit' });
  assert.equal(local.ok, false);
  assert.equal(localStand.calls.length, 0, 'a shape outside the catalogue is refused at once');
  if (!local.ok) {
    assert.match(local.refusal.message, /Not a tile request in the catalogue/);
    assert.ok(local.refusal.available.measures.includes('visitors'));
  }

  // A valid-shaped request the engine refuses stops after tile.request and
  // never asks for numbers; the engine's available list is shown as given.
  const stand = engineStandIn({ requestAnswer: refusalAnswer });
  const result = await prepareTile(stand.run, {
    ...requestFixture,
    period: { kind: 'range', start: '2026-12-10', end: '2026-12-01' },
  });
  assert.equal(result.ok, false);
  assert.equal(stand.calls.length, 1, 'a refused request never asks for numbers');
  assert.equal(stand.calls[0].name, 'tile.request');
  if (!result.ok) {
    assert.match(result.refusal.message, /Not a tile request in the catalogue/);
    assert.deepEqual(result.refusal.available, available);
    const lines = availableLines(result.refusal.available);
    assert.equal(lines[0], 'Measures: Visitors, Sign-ups');
    assert.equal(lines[1], 'Groupings: by funnel, by audience');
    assert.equal(lines[2], 'Filters: campaign, source, ad network');
    assert.equal(lines[3], 'Periods: 1, 7 or 30 days, or two dates YYYY-MM-DD');
  }

  const refusal = result.ok ? null : result.refusal;
  assert.ok(refusal);
  const state = addTileReducer(addTileReducer(initialAddTileState(), { type: 'checking' }), {
    type: 'refused',
    refusal,
  });
  assert.equal(canAddTile(state), false);
  assert.equal(tileToAdd(state), null);
  const html = renderWindow({ dashboard_name: 'Main', initial_state: state });
  assert.ok(html.includes('That request was refused.'));
  assert.ok(html.includes('Not a tile request in the catalogue'));
  assert.ok(html.includes(NOTHING_ADDED_LINE));
  assert.ok(html.includes(AVAILABLE_HEADING));
  assert.ok(html.includes('Measures: Visitors, Sign-ups'));
  assert.ok(html.includes('Groupings: by funnel, by audience'));
  assert.ok(html.includes('Periods: 1, 7 or 30 days, or two dates YYYY-MM-DD'));
  assert.ok(!html.includes('data-tile-preview'));
  assert.match(html, /<button[^>]*disabled=""[^>]*>Add<\/button>/);

  // An agent reply that is not a tile request, or carries a request outside the
  // catalogue, is refused with the available list and triggers no command.
  const untouched = engineStandIn();
  const noRequest = await prepareAgentAnswer(untouched.run, { ok: true, message: 'Sent.' });
  assert.equal(noRequest.ok, false);
  if (!noRequest.ok) {
    assert.match(noRequest.refusal.message, /did not contain a tile request/);
    assert.ok(availableLines(noRequest.refusal.available).some((line) => line.includes('Measures:')));
  }
  const badCard = { card_kind: 'tile_request', content: { ...requestFixture, grouping: 'zodiac' } };
  const bad = await prepareAgentAnswer(untouched.run, badCard);
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.match(bad.refusal.message, /Not a tile request in the catalogue/);
    assert.ok(availableLines(bad.refusal.available).some((line) => line.startsWith('Groupings:')));
  }
  assert.equal(untouched.calls.length, 0);

  // A malformed reply in words is shown as a refusal with the available list.
  const wordsRefused = await askAgentForTile(
    {
      sendWords: () => ({ state: 'refused', message: 'Nothing like that can be asked for.', details: { available } }),
      runCommand: untouched.run,
    },
    { dashboard_name: 'Main', sentence: 'Profit by zodiac' },
  );
  assert.equal(wordsRefused.ok, false);
  if (!wordsRefused.ok) {
    assert.equal(wordsRefused.refusal.message, 'Nothing like that can be asked for.');
    assert.deepEqual(wordsRefused.refusal.available.measures, ['visitors', 'sign_ups']);
  }
  assert.equal(untouched.calls.length, 0);
});

// ---------------------------------------------------------------------------
// F89-A2 — the preview shows F71's real numbers and names the measure and
// grouping in plain words before the owner adds it.
// ---------------------------------------------------------------------------

test('F89-A2: the preview shows F71’s real numbers and plain words for measure and grouping', async () => {
  const checkedRequest = tileRequestSchema.parse(requestFixture);
  assert.equal(describeTileRequest(checkedRequest), 'Sign-ups by audience');
  assert.equal(periodLabel(checkedRequest.period), 'Last 7 days');

  const preciseData = dataFor(
    {
      measure: checkedRequest.measure,
      grouping: checkedRequest.grouping,
      period: checkedRequest.period,
      filters: checkedRequest.filters,
    },
    {
      rows: [
        { row_key: 'audience_solo', row_label: 'Solo owners', value: 42, comparison: 30 },
        { row_key: 'audience_creators', row_label: 'Creators', value: 'not counted', comparison: null },
        { row_key: 'audience_precise', row_label: 'Precise group', value: 0.123456789, comparison: 0.5 },
      ],
    },
  );
  tileDataSchema.parse(preciseData);

  const stand = engineStandIn({ dataAnswer: { state: 'done', message: 'Tile data', details: preciseData } });
  const result = await prepareTile(stand.run, checkedRequest);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.data.rows, preciseData.rows);
  assert.deepEqual(stand.calls.map((call) => call.name), ['tile.request', 'tile.data']);
  assert.deepEqual(stand.calls[0].input, checkedRequest);
  assert.deepEqual(stand.calls[1].input, {
    measure: 'sign_ups',
    grouping: 'audience',
    period: { kind: 'days', days: 7 },
    filters: { campaign_id: null, source: null, ad_network: null },
  });

  const state = previewState(checkedRequest, preciseData);
  const html = renderWindow({ dashboard_name: 'Main', initial_state: state });
  assert.ok(html.includes('data-tile-preview'));
  assert.ok(html.includes('Sign-ups by audience, last 7 days'), 'tile title');
  assert.ok(html.includes('Sign-ups by audience'), 'measure and grouping in plain words');
  assert.ok(html.includes('Measure: Sign-ups'));
  assert.ok(html.includes('Grouping: by audience'));
  assert.ok(html.includes('Period: Last 7 days'));
  assert.ok(html.includes('Filters: All campaigns, all sources, all ad networks'));
  assert.ok(html.includes('Solo owners'));
  assert.ok(html.includes('>42<'));
  assert.ok(html.includes('Previous period: 30'));
  assert.ok(html.includes('>not counted<'));
  assert.ok(html.includes('Previous period: No comparison'));
  assert.ok(html.includes('0.123456789'), 'the number is shown exactly, never rounded');
  assert.ok(html.includes('Source: Outcome ledger (F36)'));
  assert.ok(html.includes('Last reconciled: 2026-12-22T14:30:00Z'));
  assert.ok(!html.includes('Partial period:'), 'not partial when the engine says false');
  assert.match(html, /<button type="button" class="fs-btn fs-btn-primary">Add<\/button>/);

  // A partial preview says so; a tile with no data shows the engine's reason.
  const partialData = { ...preciseData, partial: true };
  const partialHtml = renderWindow({ dashboard_name: 'Main', initial_state: previewState(checkedRequest, partialData) });
  assert.ok(partialHtml.includes('Partial period: the ledger does not cover the whole period.'));
  const emptyData = dataFor(
    { measure: checkedRequest.measure, grouping: checkedRequest.grouping, period: checkedRequest.period, filters: checkedRequest.filters },
    { rows: [], no_data_reason: 'no data: the outcome ledger is empty for this campaign', partial: true },
  );
  tileDataSchema.parse(emptyData);
  const emptyHtml = renderWindow({ dashboard_name: 'Main', initial_state: previewState(checkedRequest, emptyData) });
  assert.ok(emptyHtml.includes('No numbers yet: no data: the outcome ledger is empty for this campaign'));
  assert.match(emptyHtml, /<button type="button" class="fs-btn fs-btn-primary">Add<\/button>/);
});

test('F89-A2: preview data must match the checked request and be F71 shape; the app invents nothing', async () => {
  const checkedRequest = tileRequestSchema.parse(requestFixture);
  const mismatched = dataFor({
    measure: 'visitors',
    grouping: 'audience',
    period: { kind: 'days', days: 7 },
    filters: { campaign_id: null, source: null, ad_network: null },
  });
  const mismatch = await loadTilePreview(
    engineStandIn({ dataAnswer: { state: 'done', details: mismatched } }).run,
    checkedRequest,
  );
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.match(mismatch.refusal.message, /different tile request/);

  const malformed = await loadTilePreview(
    engineStandIn({ dataAnswer: { state: 'done', details: { rows: 'lots' } } }).run,
    checkedRequest,
  );
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.match(malformed.refusal.message, /did not return tile numbers in the catalogue shape/);

  const noReason = await loadTilePreview(
    engineStandIn({ dataAnswer: { state: 'done', details: dataFor({
      measure: checkedRequest.measure,
      grouping: checkedRequest.grouping,
      period: checkedRequest.period,
      filters: checkedRequest.filters,
    }, { rows: [], no_data_reason: null }) } }).run,
    checkedRequest,
  );
  assert.equal(noReason.ok, false);
  if (!noReason.ok) assert.match(noReason.refusal.message, /gave no reason/);
});

// ---------------------------------------------------------------------------
// F89-A3 — picking from the catalogue makes the same tile request with no
// model call.
// ---------------------------------------------------------------------------

test('F89-A3: picking from the catalogue builds and checks the same tile request with no model call', async () => {
  const checkedRequest = tileRequestSchema.parse(requestFixture);
  const draft = {
    ...defaultCatalogueDraft(),
    title: 'Sign-ups by audience, last 7 days',
    measure: 'sign_ups' as const,
    grouping: 'audience' as const,
    period: { kind: 'days' as const, days: 7 as const },
  };
  const built = buildCatalogueRequest(draft);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.deepEqual(built.request, checkedRequest);

  const catalogueStand = engineStandIn();
  const preview = await prepareCatalogueTile(draft, catalogueStand.run);
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.deepEqual(preview.request, checkedRequest);
  assert.deepEqual(preview.data, dataFor({
    measure: checkedRequest.measure,
    grouping: checkedRequest.grouping,
    period: checkedRequest.period,
    filters: checkedRequest.filters,
  }));
  assert.deepEqual(catalogueStand.calls.map((call) => call.name), ['tile.request', 'tile.data']);
  assert.deepEqual(catalogueStand.calls[0].input, checkedRequest, 'the same tile request the engine checks');

  // The words path, once the agent hands back the same request card, makes
  // exactly the same request with the same engine checks.
  const wordsStand = engineStandIn();
  let sendCalls = 0;
  const words = await askAgentForTile(
    {
      sendWords: () => {
        sendCalls += 1;
        return { card_kind: 'tile_request', content: clone(checkedRequest), title: 'Tile request: checked' };
      },
      runCommand: wordsStand.run,
    },
    { dashboard_name: 'Main', sentence: 'Sign-ups by audience, last 7 days' },
  );
  assert.equal(words.ok, true);
  if (words.ok) {
    assert.equal(words.waiting, false);
    if (!words.waiting) {
      assert.deepEqual(words.request, built.request);
      assert.deepEqual(words.data, preview.data);
    }
  }
  assert.equal(sendCalls, 1);
  assert.deepEqual(wordsStand.calls.map((call) => call.name), ['tile.request', 'tile.data']);
  assert.deepEqual(wordsStand.calls[0].input, checkedRequest);

  // Every catalogue entry is offered in plain words; no model is involved in
  // the catalogue form, and there is no number field on it.
  assert.deepEqual(
    MEASURE_OPTIONS.map((option) => option.label),
    ['Visitors', 'Sign-ups', 'Sign-up rate', 'Bookings', 'Attendance', 'Sales', 'Cost per result'],
  );
  assert.deepEqual(
    GROUPING_OPTIONS.map((option) => option.label),
    ['by funnel', 'by audience', 'by page version', 'by source', 'by ad network', 'by ad', 'by day'],
  );
  assert.equal(MEASURE_OPTIONS[1].value, 'sign_ups');
  assert.equal(GROUPING_OPTIONS[1].value, 'audience');
  assert.equal(MEASURE_LABELS.cost_per_result, 'Cost per result');
  assert.equal(GROUPING_LABELS.page_version, 'by page version');
  assert.deepEqual(PERIOD_OPTIONS.map((option) => option.label), ['1 day', '7 days', '30 days', 'Two dates']);
  assert.equal(periodSelectValue({ kind: 'days', days: 30 }), 'days-30');
  assert.deepEqual(periodFromSelectValue('days-1'), { kind: 'days', days: 1 });
  assert.deepEqual(periodFromSelectValue('range'), { kind: 'range', start: '', end: '' });

  const html = renderWindow({ dashboard_name: 'Main' });
  assert.ok(html.includes(ADD_TILE_WINDOW_TITLE));
  assert.ok(html.includes(CATALOGUE_TAB_LABEL));
  assert.ok(html.includes(WORDS_TAB_LABEL));
  assert.ok(html.includes(CHECK_AND_PREVIEW_LABEL));
  for (const option of MEASURE_OPTIONS) assert.ok(html.includes(`>${option.label}</option>`), option.label);
  for (const option of GROUPING_OPTIONS) assert.ok(html.includes(`>${option.label}</option>`), option.label);
  for (const option of PERIOD_OPTIONS) assert.ok(html.includes(`>${option.label}</option>`), option.label);
  assert.ok(!html.includes('type="number"'), 'the catalogue form has no typed number');
  assert.ok(!html.includes('data-tile-preview'), 'no preview before the engine answers');
  assert.match(html, /<button[^>]*disabled=""[^>]*>Add<\/button>/);
  const componentSource = readFileSync(componentFile, 'utf8');
  assert.ok(componentSource.includes('submitCatalogue'));
  assert.ok(componentSource.includes('submitWords'));
  assert.ok(componentSource.indexOf('buildCatalogueRequest') >= 0);

  // A blank title gets a plain title from the catalogue; an out-of-order date
  // range is refused before any command is sent.
  const untitled = buildCatalogueRequest({ ...draft, title: '   ' });
  assert.equal(untitled.ok, true);
  if (untitled.ok) assert.equal(untitled.request.title, 'Sign-ups by audience');
  assert.equal(defaultTitle('sign_ups', 'audience'), 'Sign-ups by audience');
  const badRange = buildCatalogueRequest({
    ...draft,
    period: { kind: 'range', start: '2026-12-10', end: '2026-12-01' },
  });
  assert.equal(badRange.ok, false);
  if (!badRange.ok) assert.match(badRange.refusal.message, /start date must be on or before/);
});

// ---------------------------------------------------------------------------
// F89-A4 — a tile added here is saved only by the Results screen's Save, and
// no number is typed, estimated or written by the app.
// ---------------------------------------------------------------------------

test('F89-A4: Add hands the checked request and F71 data to Results; nothing is saved here', async () => {
  const checkedRequest = tileRequestSchema.parse(requestFixture);
  const preciseData = dataFor(
    {
      measure: checkedRequest.measure,
      grouping: checkedRequest.grouping,
      period: checkedRequest.period,
      filters: checkedRequest.filters,
    },
    {
      rows: [
        { row_key: 'audience_solo', row_label: 'Solo owners', value: 42, comparison: 30 },
        { row_key: 'audience_creators', row_label: 'Creators', value: 'not counted', comparison: null },
        { row_key: 'audience_precise', row_label: 'Precise group', value: 0.123456789, comparison: null },
      ],
    },
  );
  const state = previewState(checkedRequest, preciseData);
  const tile = tileToAdd(state);
  assert.ok(tile);
  assert.equal(tile!.title, 'Sign-ups by audience, last 7 days');
  assert.deepEqual(tile!.request, checkedRequest);
  assert.deepEqual(tile!.data, preciseData, 'the preview numbers are F71’s own response');
  assert.deepEqual(tile!.data.rows.map((row) => row.value), [42, 'not counted', 0.123456789]);

  const added = addTileReducer(state, { type: 'added' });
  assert.equal(added.added, true);
  assert.equal(canAddTile(added), false);
  assert.equal(tileToAdd(added), null, 'one press of Add places one tile');

  // Editing the form drops the old preview, so a stale tile cannot be added.
  const edited = addTileReducer(state, { type: 'set_draft', draft: { title: 'Another title' } });
  assert.equal(edited.status, 'idle');
  assert.equal(edited.request, null);
  assert.equal(edited.data, null);
  assert.equal(tileToAdd(edited), null);

  assert.equal(tileValueText(0.123456789), '0.123456789');
  assert.equal(tileValueText('not counted'), 'not counted');
  assert.equal(tileValueText(null), 'No comparison');

  // The piece has no save path and no number of its own: Results owns Save.
  const libSource = readFileSync(libFile, 'utf8');
  const componentSource = readFileSync(componentFile, 'utf8');
  for (const [name, source] of [['tile-request.ts', libSource], ['AddTileWindow.tsx', componentSource]] as const) {
    assert.ok(!source.includes('fetch('), `${name} makes no network call of its own`);
    assert.ok(!source.includes('/api/dashboards'), `${name} never writes a dashboard`);
    assert.ok(!source.includes('localStorage'), `${name} stores nothing locally`);
    assert.ok(!source.includes('sessionStorage'), `${name} stores nothing in the session`);
    assert.ok(!source.includes('type="number"'), `${name} asks for no typed number`);
  }
  assert.ok(componentSource.includes('onAdd?.(tile)'));
  assert.ok(!libSource.includes('Math.round') && !libSource.includes('toFixed') && !libSource.includes('toLocaleString'));

  const html = renderWindow({ dashboard_name: 'Main', initial_state: state });
  assert.ok(!html.includes('type="number"'));
  assert.ok(!/>Save</.test(html), 'Results owns the Save button, not this window');
  assert.ok(!/>Save tile</.test(html));
  assert.ok(html.includes(ADD_TILE_LABEL));
  assert.ok(html.includes(CANCEL_LABEL));
  assert.ok(html.includes('0.123456789'));
  assert.ok(html.includes('>not counted<'));
});

// ---------------------------------------------------------------------------
// The two ways and the dialog itself.
// ---------------------------------------------------------------------------

test('F89 words: the agent path reports connection and send problems without adding', async () => {
  const blank = await askAgentForTile({ runCommand: engineStandIn().run }, { dashboard_name: 'Main', sentence: '   ' });
  assert.equal(blank.ok, false);
  if (!blank.ok) assert.match(blank.refusal.message, /Type a few words first/);

  const disconnected = await askAgentForTile({ runCommand: engineStandIn().run }, { dashboard_name: 'Main', sentence: 'Visitors by day' });
  assert.equal(disconnected.ok, false);
  if (!disconnected.ok) assert.equal(disconnected.refusal.message, NOT_CONNECTED_WORDS);

  const stand = engineStandIn();
  const thrown = await askAgentForTile(
    {
      sendWords: () => {
        throw new Error('The message route is offline.');
      },
      runCommand: stand.run,
    },
    { dashboard_name: 'Main', sentence: 'Visitors by day' },
  );
  assert.equal(thrown.ok, false);
  if (!thrown.ok) assert.equal(thrown.refusal.message, 'The message route is offline.');
  assert.equal(stand.calls.length, 0);

  const checkedRequest = tileRequestSchema.parse(requestFixture);
  const direct = await requestCheckedTile(engineStandIn().run, checkedRequest);
  assert.equal(direct.ok, true);
  if (direct.ok) assert.deepEqual(direct.request, checkedRequest);
  const refused = await requestCheckedTile(engineStandIn({ requestAnswer: { state: 'failed', message: 'The catalogue is not loaded.' } }).run, checkedRequest);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.refusal.message, 'The catalogue is not loaded.');

  const extractedCard = extractTileRequest({ card_kind: 'tile_request', content: clone(checkedRequest) });
  assert.equal(extractedCard.kind, 'request');
  const extractedOther = extractTileRequest({ card_kind: 'map', content: { boxes: [] } });
  assert.equal(extractedOther.kind, 'none');
  const extractedDirect = extractTileRequest(clone(checkedRequest));
  assert.equal(extractedDirect.kind, 'request');
  const extractedRefusal = extractTileRequest({ state: 'refused', message: 'No.', details: { available: { measures: ['visitors'] } } });
  assert.equal(extractedRefusal.kind, 'refusal');
  if (extractedRefusal.kind === 'refusal') assert.deepEqual(extractedRefusal.available?.measures, ['visitors']);
  const extractedNested = extractTileRequest({ ok: true, result: { state: 'done', details: clone(checkedRequest) } });
  assert.equal(extractedNested.kind, 'request');
});

test('F89 S8: the Add tile window is a keyboard dialog that fits at 390 pixels', () => {
  assert.ok(ADD_TILE_CSS.includes('@media (max-width: 767px)'));
  assert.ok(ADD_TILE_CSS.includes('grid-template-columns: minmax(0, 1fr)'));
  assert.ok(ADD_TILE_CSS.includes('min-width: 0'));
  assert.ok(ADD_TILE_CSS.includes('overflow-wrap: anywhere'));
  for (const match of ADD_TILE_CSS.matchAll(/min-width:\s*(\d+(?:\.\d+)?)px/g)) {
    assert.ok(Number(match[1]) <= 320, `no phone-busting fixed width ${match[0]}`);
  }

  const html = renderWindow({ dashboard_name: 'Main' });
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));
  assert.ok(html.includes('aria-labelledby='));
  assert.ok(html.includes('aria-label="Close add tile window"'));
  assert.ok(html.includes('For the &quot;Main&quot; dashboard'));
  assert.ok(html.includes('data-component="add-tile-window"'));
  assert.ok(!/tabindex="[1-9]/.test(html), 'no positive tabindex breaks reading order');
  assert.ok(html.includes(ASK_AGENT_LABEL) === false, 'words tab is not drawn in catalogue mode');
  assert.ok(html.includes(WORDS_TAB_LABEL));

  const wordsHtml = renderWindow({
    dashboard_name: 'Main',
    initial_state: addTileReducer(initialAddTileState(), { type: 'set_mode', mode: 'words' }),
  });
  assert.ok(wordsHtml.includes('Say what you want to see'));
  assert.ok(wordsHtml.includes(ASK_AGENT_LABEL));
  assert.ok(wordsHtml.includes('dashboard'));
  assert.ok(!wordsHtml.includes(CHECK_AND_PREVIEW_LABEL));
  assert.match(wordsHtml, /<button type="submit" class="fs-btn fs-btn-primary" disabled="">Ask the agent<\/button>/);

  const closed = renderToStaticMarkup(createElement(AddTileWindow, { dashboard_name: 'Main', open: false }));
  assert.equal(closed, '');
  const componentSource = readFileSync(componentFile, 'utf8');
  assert.ok(componentSource.includes("event.key === 'Escape'"));
  assert.ok(componentSource.includes("event.key !== 'Tab'"));
  assert.ok(componentSource.includes('openerRef'));
});
