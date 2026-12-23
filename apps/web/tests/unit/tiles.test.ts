import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ResultsScreen, TileCard, type AddTileSlotProps } from '../../src/components/results/ResultsScreen';
import { ResultsHost, makeAddTileSlot } from '../../src/app/results/results-host';
import { AddTileWindow } from '../../src/components/asktile/AddTileWindow';
import {
  MESSAGE_ROUTE,
  TILE_ENGINE_ROUTE,
  makeTileCommandRunner,
  makeTileWordsSender,
} from '../../src/components/results/tile-command-client';
import { ID_PATTERN } from '../../src/lib/contract/common';
import { askAgentForTile, type TileCommandRunner } from '../../src/lib/tile-request';
import {
  DEFAULT_DASHBOARD_NAME,
  DEFAULT_FILTERS,
  GROUPING_LABELS,
  GRID_COLUMNS,
  MEASURE_LABELS,
  NO_NUMBERS_YET,
  NOT_COUNTED,
  PERIOD_CHOICES,
  STARTING_TILES,
  activeDashboard,
  activeLayoutItems,
  activeTiles,
  alignLayout,
  changeText,
  comparisonLine,
  connectTileDataSource,
  currentTileDataSource,
  dashboardViewFromRow,
  fetchTileData,
  formatTileValue,
  initialResultsState,
  layoutMatchesTiles,
  makeEngineTileDataSource,
  nextTileId,
  noDataReason,
  normalizeDashboardName,
  normalizeLayout,
  reaskTiles,
  reconciledLine,
  resultsReducer,
  saveDraftFor,
  sourceLine,
  startingLayout,
  tileQueriesFor,
  tileQueryFor,
  virtualMain,
  type DashboardTile,
  type DashboardView,
  type LayoutItem,
  type ResultsAction,
  type ResultsView,
  type TileData,
  type TileQuery,
  type TileRequest,
} from '../../src/lib/tiles';
import { TILE_DATA_ROUTE, type TileQueryItem } from '../../src/lib/tiles';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(repoRoot, 'apps/web/tests/fixtures', name), 'utf8'));

function sampleData(over: Partial<TileData> = {}): TileData {
  return {
    request: {
      measure: 'visitors',
      grouping: 'funnel',
      period: { kind: 'days', days: 7 },
      filters: { ...DEFAULT_FILTERS },
    },
    comparison_period: { kind: 'days', days: 7 },
    rows: [{ row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: 1240, comparison: 1100 }],
    source: 'Outcome ledger (F36) assignment lines; business metrics (F38)',
    last_reconciled_at: '2026-12-22T14:30:00Z',
    partial: false,
    no_data_reason: null,
    ...over,
  };
}

function cloneStarting(): DashboardTile[] {
  return STARTING_TILES.map((tile) => ({
    ...tile,
    period: tile.period.kind === 'days' ? { kind: 'days' as const, days: tile.period.days } : { ...tile.period },
    filters: { ...tile.filters },
  }));
}

function savedMain(over: Partial<DashboardView> = {}): DashboardView {
  return {
    id: 'dashboard_main',
    dashboard_name: DEFAULT_DASHBOARD_NAME,
    layout: { columns: GRID_COLUMNS, items: startingLayout(STARTING_TILES) },
    tiles: STARTING_TILES.map((tile) => ({ ...tile, filters: { ...tile.filters } })),
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
    ...over,
  };
}

function startingData(): Record<string, TileData> {
  return {
    tile_visitors: sampleData(),
    tile_sign_ups: sampleData({
      request: { measure: 'sign_ups', grouping: 'funnel', period: { kind: 'days', days: 7 }, filters: { ...DEFAULT_FILTERS } },
      rows: [{ row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: 96, comparison: 84 }],
    }),
    tile_sign_up_rate: sampleData({
      request: { measure: 'sign_up_rate', grouping: 'funnel', period: { kind: 'days', days: 7 }, filters: { ...DEFAULT_FILTERS } },
      rows: [{ row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: 0.077, comparison: 0.048 }],
    }),
    tile_top_funnels: sampleData({
      rows: [
        { row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: 1240, comparison: 1100 },
        { row_key: 'funnel_run_wedding', row_label: 'Wedding tasting', value: 310, comparison: 280 },
      ],
    }),
    tile_top_sources: sampleData({
      rows: [
        { row_key: 'source_meta_ad_1', row_label: 'meta:ad-1', value: 42, comparison: 30 },
        { row_key: 'source_google_ad_2', row_label: 'google:ad-2', value: 'not counted', comparison: null },
      ],
    }),
    tile_top_ad_networks: sampleData({
      rows: [],
      no_data_reason: 'no data: the outcome ledger is empty for this campaign',
      last_reconciled_at: null,
    }),
    tile_sign_ups_by_day: sampleData({
      request: { measure: 'sign_ups', grouping: 'day', period: { kind: 'days', days: 7 }, filters: { ...DEFAULT_FILTERS } },
      rows: [
        { row_key: 'day_2026_12_21', row_label: '2026-12-21', value: 41, comparison: 35 },
        { row_key: 'day_2026_12_22', row_label: '2026-12-22', value: 55, comparison: 49 },
      ],
    }),
  };
}

// ---------------------------------------------------------------------------
// F88-A1 — every number is F71's value, with its source and last
// reconciliation time; a tile with no data says "No numbers yet" and why.
// ---------------------------------------------------------------------------

test('F88-A1: Main starts with seven tiles and every tile shows F71 values, source and time', () => {
  assert.equal(STARTING_TILES.length, 7);
  assert.deepEqual(
    STARTING_TILES.map((tile) => tile.title),
    ['Visitors', 'Sign-ups', 'Sign-up rate', 'Top funnels', 'Top sources', 'Top ad networks', 'Sign-ups by day'],
  );
  assert.deepEqual(
    STARTING_TILES.map((tile) => tile.measure),
    ['visitors', 'sign_ups', 'sign_up_rate', 'visitors', 'visitors', 'visitors', 'sign_ups'],
  );
  const layout = startingLayout(STARTING_TILES);
  assert.equal(layout.length, 7);
  assert.deepEqual(layout[0], { i: 'tile_visitors', x: 0, y: 0, w: 4, h: 2 });
  assert.deepEqual(layout[6], { i: 'tile_sign_ups_by_day', x: 0, y: 5, w: 12, h: 3 });
  assert.equal(new Set(STARTING_TILES.map((tile) => tile.tile_id)).size, 7);
  assert.equal(new Set(STARTING_TILES.map((tile) => tile.title)).size, 7);
  assert.ok(Object.keys(MEASURE_LABELS).length === 7 && Object.keys(GROUPING_LABELS).length === 7);
  assert.deepEqual(PERIOD_CHOICES.map((choice) => choice.label), ['1 day', '7 days', '30 days']);

  const html = renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: false,
    }),
  );

  // Every figure is F71's own value, never a computed zero.
  assert.ok(html.includes('1240'));
  assert.ok(html.includes('Previous period: 1100 (+140)'), 'number tile shows the change against the period before');
  assert.ok(html.includes('96'));
  assert.ok(html.includes('7.7%'), 'sign-up rate is F71 ratio shown as a percentage');
  assert.ok(html.includes('Previous period: 4.8% (+2.9 points)'));
  assert.ok(html.includes('Spring cakes'));
  assert.ok(html.includes('Wedding tasting'));
  assert.ok(html.includes('meta:ad-1'));
  assert.ok(html.includes('(was 30)'));
  assert.ok(html.includes(NOT_COUNTED), 'not counted is shown as not counted, never zero');
  assert.ok(html.includes('2026-12-21') && html.includes('2026-12-22'));
  assert.ok(html.includes('41') && html.includes('55'), 'the trend tile has its numbers as text without the chart');
  assert.equal(html.includes('recharts-surface'), false, 'no chart is drawn in a static render; the text carries the numbers');
  assert.equal(html.includes('class="recharts-wrapper"'), false);

  // Source and last reconciliation time appear on every tile that has an answer.
  const source = 'Source: Outcome ledger (F36) assignment lines; business metrics (F38)';
  assert.equal((html.match(new RegExp(source.replace(/[()]/g, '\\$&'), 'g')) ?? []).length, 7);
  assert.equal((html.match(/Last reconciled: 2026-12-22T14:30:00Z/g) ?? []).length, 6);
  assert.ok(html.includes('Last reconciled: not yet'), 'F71 null reconciliation time is shown as not yet');

  // A tile with no data says "No numbers yet" with F71's reason.
  assert.ok(html.includes('No numbers yet'));
  assert.ok(html.includes('no data: the outcome ledger is empty for this campaign'));

  // Helper checks on the same rules.
  assert.equal(formatTileValue('sign_up_rate', 0.077), '7.7%');
  assert.equal(formatTileValue('visitors', NOT_COUNTED), NOT_COUNTED);
  assert.equal(formatTileValue('visitors', 0), '0');
  assert.equal(changeText('visitors', 1240, 1100), '+140');
  assert.equal(changeText('visitors', 90, 100), '-10');
  assert.equal(changeText('visitors', 100, 100), 'no change');
  assert.equal(changeText('sign_up_rate', 0.077, 0.048), '+2.9 points');
  assert.equal(changeText('visitors', NOT_COUNTED, 10), null);
  assert.equal(comparisonLine('visitors', 1240, null), 'No period before to compare');
  assert.equal(comparisonLine('visitors', 1240, NOT_COUNTED), 'Previous period: not counted');
  assert.equal(comparisonLine('visitors', NOT_COUNTED, 10), 'Previous period: 10');
  assert.equal(sourceLine(sampleData()), source);
  assert.equal(reconciledLine(sampleData()), 'Last reconciled: 2026-12-22T14:30:00Z');
  assert.equal(reconciledLine(sampleData({ last_reconciled_at: null })), 'Last reconciled: not yet');
  assert.equal(noDataReason(sampleData({ rows: [], no_data_reason: 'the ledger is stale' })), 'the ledger is stale');
});

test('F88-A1: a tile with no data from F71 renders No numbers yet with the reason, and partial is marked', () => {
  const tile: DashboardTile = {
    tile_id: 'tile_bookings',
    title: 'Bookings',
    measure: 'bookings',
    grouping: 'funnel',
    period: { kind: 'days', days: 7 },
    filters: { ...DEFAULT_FILTERS },
  };
  const empty = sampleData({
    rows: [],
    no_data_reason: 'no data: the ledger is stale (Meta read at 2026-12-22T10:00:00Z)',
    partial: true,
  });
  const html = renderToStaticMarkup(
    createElement(TileCard, {
      tile,
      data: empty,
      data_state: 'ready',
      arrangement: false,
      phone: false,
      mounted: false,
      index: 0,
      count: 1,
      editing: false,
      edit_title: '',
      edit_measure: 'bookings',
      edit_grouping: 'funnel',
      onMove: () => {},
      onRemove: () => {},
      onStartEdit: () => {},
      onEditTitle: () => {},
      onEditMeasure: () => {},
      onEditGrouping: () => {},
      onApplyEdit: () => {},
      onCancelEdit: () => {},
    }),
  );
  assert.ok(html.includes(NO_NUMBERS_YET));
  assert.ok(html.includes('no data: the ledger is stale (Meta read at 2026-12-22T10:00:00Z)'));
  assert.ok(html.includes('Source: Outcome ledger (F36) assignment lines; business metrics (F38)'));
  assert.ok(html.includes('Partial period'));

  // A failed F71 answer says No numbers yet with a plain reason, never a zero.
  const failed = renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: {},
      initial_state: { mode: 'view' },
      phone: false,
    }),
  );
  assert.ok(failed.includes(NO_NUMBERS_YET));
});

// ---------------------------------------------------------------------------
// F88-A2 — the period switch, the two dates and the filter each re-ask F71 and
// change every tile together.
// ---------------------------------------------------------------------------

test('F88-A2: period, dates and filter change every tile query together', () => {
  const oneDay = tileQueriesFor(STARTING_TILES, { period: { kind: 'days', days: 1 }, filters: { ...DEFAULT_FILTERS } });
  assert.equal(oneDay.length, 7);
  assert.deepEqual(oneDay.map((item) => item.tile_id), STARTING_TILES.map((tile) => tile.tile_id));
  for (const item of oneDay) assert.deepEqual(item.query.period, { kind: 'days', days: 1 });

  const range = { kind: 'range' as const, start: '2026-12-01', end: '2026-12-15' };
  const ranged = tileQueriesFor(STARTING_TILES, { period: range, filters: { ...DEFAULT_FILTERS } });
  for (const item of ranged) assert.deepEqual(item.query.period, range);

  const filters = { campaign_id: 'run_spring', source: 'meta:ad-1', ad_network: 'meta' };
  const filtered = tileQueriesFor(STARTING_TILES, { period: range, filters });
  for (const item of filtered) assert.deepEqual(item.query.filters, filters);

  const thirty = tileQueriesFor(STARTING_TILES, { period: { kind: 'days', days: 30 }, filters });
  for (const item of thirty) {
    assert.deepEqual(item.query.period, { kind: 'days', days: 30 });
    assert.deepEqual(item.query.filters, filters);
  }

  // A tile keeps its own filter only where the screen's filter is empty.
  const own: DashboardTile = {
    ...STARTING_TILES[0],
    filters: { campaign_id: 'run_own', source: 'meta:ad-own', ad_network: 'meta' },
  };
  assert.equal(tileQueryFor(own, { period: { kind: 'days', days: 7 }, filters: filters }).filters.campaign_id, 'run_spring');
  assert.equal(tileQueryFor(own, { period: { kind: 'days', days: 7 }, filters: { ...DEFAULT_FILTERS } }).filters.campaign_id, 'run_own');

  // The reducer changes the view fields alone; the period switch, dates and
  // filter then re-ask all tiles together.
  const actions: ResultsAction[] = [
    { type: 'set_period', period: { kind: 'days', days: 30 } },
    { type: 'set_period', period: range },
    { type: 'set_filters', filters },
  ];
  let state = initialResultsState({ dashboards: [savedMain()] });
  for (const action of actions) state = resultsReducer(state, action);
  assert.deepEqual(state.period, range);
  assert.deepEqual(state.filters, filters);
  assert.equal(state.mode, 'view', 'changing the view never opens Arrange');
});

test('F88-A2: one re-ask asks F71 for every tile and replaces every tile\'s numbers', async () => {
  const calls: TileQueryItem[][] = [];
  async function ask(queries: TileQueryItem[]): Promise<Array<{ tile_id: string; data: TileData }>> {
    calls.push(queries);
    return queries.map((item) => ({
      tile_id: item.tile_id,
      data: sampleData({
        request: item.query,
        rows: [{ row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: item.query.period.kind === 'days' ? item.query.period.days : 99, comparison: null }],
      }),
    }));
  }
  const viewA: ResultsView = { period: { kind: 'days', days: 7 }, filters: { ...DEFAULT_FILTERS } };
  const first = await reaskTiles(ask, STARTING_TILES, viewA);
  assert.equal(calls.length, 1, 'all seven tiles are asked together in one request');
  assert.equal(calls[0].length, 7);
  assert.equal(Object.keys(first).length, 7);
  assert.equal(first.tile_visitors.rows[0].value, 7);

  const viewB: ResultsView = {
    period: { kind: 'range', start: '2026-12-01', end: '2026-12-15' },
    filters: { campaign_id: 'run_spring', source: null, ad_network: null },
  };
  const second = await reaskTiles(ask, STARTING_TILES, viewB);
  assert.equal(calls.length, 2);
  assert.equal(Object.keys(second).length, 7, 'every tile gets new numbers');
  for (const data of Object.values(second)) assert.equal(data.rows[0].value, 99);
  assert.equal(new Set(calls[1].map((item) => JSON.stringify(item.query.period))).size, 1);
  assert.equal(new Set(calls[1].map((item) => JSON.stringify(item.query.filters))).size, 1);

  // An answer missing a tile leaves that tile without data rather than keeping stale numbers.
  const partial = await reaskTiles(
    async (queries) => [{ tile_id: queries[0].tile_id, data: sampleData({ request: queries[0].query }) }],
    STARTING_TILES,
    viewA,
  );
  assert.deepEqual(Object.keys(partial), ['tile_visitors']);
  assert.deepEqual(await reaskTiles(ask, [], viewA), {});
});

test('F88-A2: the client sends every tile query to the one tile-data route and reads F71 answers', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const query: TileQuery = {
    measure: 'visitors',
    grouping: 'funnel',
    period: { kind: 'days', days: 7 },
    filters: { ...DEFAULT_FILTERS },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(
      JSON.stringify({ ok: true, tiles: [{ tile_id: 'tile_visitors', data: sampleData({ request: query }) }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  try {
    const answered = await fetchTileData([{ tile_id: 'tile_visitors', query }]);
    assert.equal(calls[0].url, TILE_DATA_ROUTE);
    assert.equal(TILE_DATA_ROUTE, '/api/dashboards/tile-data');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');
    assert.equal(calls[0].init.body, JSON.stringify({ queries: [{ tile_id: 'tile_visitors', query }] }));
    assert.equal(answered[0].tile_id, 'tile_visitors');
    assert.equal(answered[0].data.rows[0].value, 1240);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------------------------------------------------------------------------
// F88-A3 — Arrange: drag, resize and remove change the draft only; Cancel and
// Reset restore exactly the saved or starting layout; Save writes one record.
// ---------------------------------------------------------------------------

test('F88-A3: drag, resize and remove change only the on-screen draft until Save', () => {
  const saved = savedMain();
  const savedBefore = JSON.stringify(saved);
  let state = initialResultsState({ dashboards: [saved] });
  const originalLayout = activeLayoutItems(state).map((item) => ({ ...item }));

  state = resultsReducer(state, { type: 'enter_arrange' });
  assert.equal(state.mode, 'arrange');
  assert.deepEqual(state.draft?.tiles, STARTING_TILES);
  assert.deepEqual(state.draft?.layout, originalLayout);

  // Drag and resize: one layout change from the grid.
  const moved: LayoutItem[] = (state.draft?.layout ?? []).map((item) =>
    item.i === 'tile_visitors' ? { ...item, x: 2, y: 1, w: 6, h: 3 } : item,
  );
  state = resultsReducer(state, { type: 'draft_layout', items: [...moved, { i: 'tile_unknown', x: 0, y: 0, w: 2, h: 2 }] });
  assert.deepEqual(state.draft?.layout.find((item) => item.i === 'tile_visitors'), {
    i: 'tile_visitors',
    x: 2,
    y: 1,
    w: 6,
    h: 3,
  });
  assert.equal(state.draft?.layout.some((item) => item.i === 'tile_unknown'), false, 'unknown ids are dropped');

  // The saved dashboard is untouched while arranging.
  assert.deepEqual(JSON.parse(JSON.stringify(activeDashboard(state))), JSON.parse(savedBefore));
  assert.deepEqual(state.dashboards, [saved]);

  // Remove changes the draft only.
  state = resultsReducer(state, { type: 'draft_remove', tile_id: 'tile_top_sources' });
  assert.equal(state.draft?.tiles.some((tile) => tile.tile_id === 'tile_top_sources'), false);
  assert.equal(state.draft?.layout.some((item) => item.i === 'tile_top_sources'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(activeDashboard(state))), JSON.parse(savedBefore));

  // Save sends exactly one dashboard update for the open saved dashboard.
  const payload = saveDraftFor(state);
  if (!payload) throw new Error('a draft should save');
  assert.equal(payload.create, false);
  assert.equal(payload.id, 'dashboard_main');
  assert.equal('dashboard_name' in payload.body, false);
  assert.equal(payload.body.tiles.length, 6);
  assert.equal(payload.body.layout.columns, 12);
  assert.deepEqual(payload.body.layout.items.find((item) => item.i === 'tile_visitors'), {
    i: 'tile_visitors',
    x: 2,
    y: 1,
    w: 6,
    h: 3,
  });
  assert.equal(layoutMatchesTiles(payload.body.layout, payload.body.tiles), true);

  // Save success ends Arrange; failure keeps the draft and shows the reason.
  const failed = resultsReducer(resultsReducer(state, { type: 'save_started' }), {
    type: 'save_failed',
    message: 'The dashboards could not be saved right now.',
  });
  assert.equal(failed.mode, 'arrange');
  assert.equal(failed.saving, false);
  assert.equal(failed.error, 'The dashboards could not be saved right now.');
  assert.equal(failed.draft?.tiles.length, 6);

  const savedRow = savedMain({
    layout: payload!.body.layout,
    tiles: payload!.body.tiles,
    updated_at: '2026-12-23T12:00:00Z',
  });
  const succeeded = resultsReducer(failed, { type: 'save_succeeded', dashboard: savedRow });
  assert.equal(succeeded.mode, 'view');
  assert.equal(succeeded.draft, null);
  assert.equal(succeeded.saving, false);
  assert.equal(activeDashboard(succeeded).tiles.length, 6);
  assert.deepEqual(succeeded.dashboards, [savedRow]);
});

test('F88-A3: Cancel restores the saved layout and Reset restores the starting layout exactly', () => {
  const saved = savedMain();
  let state = initialResultsState({ dashboards: [saved] });
  const savedTiles = JSON.parse(JSON.stringify(activeDashboard(state).tiles));
  const savedItems = JSON.parse(JSON.stringify(activeLayoutItems(state)));

  // Cancel from a changed draft puts back exactly the saved layout.
  state = resultsReducer(state, { type: 'enter_arrange' });
  state = resultsReducer(state, { type: 'draft_layout', items: startingLayout(STARTING_TILES).map((item) => ({ ...item, x: 0 })) });
  state = resultsReducer(state, { type: 'draft_remove', tile_id: 'tile_visitors' });
  state = resultsReducer(state, { type: 'cancel_arrange' });
  assert.equal(state.mode, 'view');
  assert.equal(state.draft, null);
  assert.deepEqual(JSON.parse(JSON.stringify(activeDashboard(state).tiles)), savedTiles);
  assert.deepEqual(JSON.parse(JSON.stringify(activeLayoutItems(state))), savedItems);

  // Reset from a changed draft puts back exactly the starting layout.
  state = resultsReducer(state, { type: 'enter_arrange' });
  state = resultsReducer(state, { type: 'draft_move', tile_id: 'tile_sign_ups_by_day', direction: 'up' });
  state = resultsReducer(state, { type: 'draft_remove', tile_id: 'tile_top_sources' });
  state = resultsReducer(state, { type: 'draft_change', tile_id: 'tile_visitors', patch: { title: 'Changed', grouping: 'day' } });
  state = resultsReducer(state, { type: 'draft_reset' });
  assert.equal(state.mode, 'arrange');
  assert.deepEqual(state.draft?.tiles, STARTING_TILES);
  assert.deepEqual(state.draft?.layout, startingLayout(STARTING_TILES));
  assert.equal(state.draft?.tiles.length, 7);

  // Reset is not affected by a saved dashboard that had a different layout.
  const movedSaved = savedMain({
    layout: {
      columns: 12,
      items: startingLayout(STARTING_TILES).map((item) => ({ ...item, y: item.y + 4 })),
    },
  });
  let fromMoved = initialResultsState({ dashboards: [movedSaved] });
  fromMoved = resultsReducer(fromMoved, { type: 'enter_arrange' });
  fromMoved = resultsReducer(fromMoved, { type: 'draft_reset' });
  assert.deepEqual(fromMoved.draft?.layout, startingLayout(STARTING_TILES));
});

test('F88-A3: move up and move down reorder the draft in place and stop at the ends', () => {
  let state = initialResultsState({ dashboards: [savedMain()] });
  state = resultsReducer(state, { type: 'enter_arrange' });
  const count = state.draft?.tiles.length ?? 0;
  assert.equal(count, 7);

  // The first tile cannot move up; the last cannot move down.
  const sameFirst = resultsReducer(state, { type: 'draft_move', tile_id: 'tile_visitors', direction: 'up' });
  assert.equal(sameFirst, state);
  const sameLast = resultsReducer(state, { type: 'draft_move', tile_id: 'tile_sign_ups_by_day', direction: 'down' });
  assert.equal(sameLast, state);

  // Moving sign-ups up swaps its place and grid position with Visitors.
  const moved = resultsReducer(state, { type: 'draft_move', tile_id: 'tile_sign_ups', direction: 'up' });
  assert.deepEqual(
    moved.draft?.tiles.map((tile) => tile.tile_id),
    ['tile_sign_ups', 'tile_visitors', 'tile_sign_up_rate', 'tile_top_funnels', 'tile_top_sources', 'tile_top_ad_networks', 'tile_sign_ups_by_day'],
  );
  const a = moved.draft?.layout.find((item) => item.i === 'tile_sign_ups');
  const b = moved.draft?.layout.find((item) => item.i === 'tile_visitors');
  assert.deepEqual({ x: a?.x, y: a?.y }, { x: 0, y: 0 });
  assert.deepEqual({ x: b?.x, y: b?.y }, { x: 4, y: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(activeDashboard(moved).tiles)), JSON.parse(JSON.stringify(STARTING_TILES)));

  // Moving it back down returns exactly to the saved order.
  const back = resultsReducer(moved, { type: 'draft_move', tile_id: 'tile_sign_ups', direction: 'down' });
  assert.deepEqual(back.draft?.tiles.map((tile) => tile.tile_id), STARTING_TILES.map((tile) => tile.tile_id));
  assert.deepEqual(back.draft?.layout, startingLayout(STARTING_TILES));
});

test('F88-A3: Save on the unsaved starting Main creates one record named Main', () => {
  let state = initialResultsState({ dashboards: [] });
  const active = activeDashboard(state);
  assert.equal(active.id, null);
  assert.equal(active.dashboard_name, 'Main');
  assert.deepEqual(active.tiles, STARTING_TILES);

  state = resultsReducer(state, { type: 'enter_arrange' });
  state = resultsReducer(state, { type: 'draft_remove', tile_id: 'tile_top_ad_networks' });
  const payload = saveDraftFor(state);
  assert.equal(payload?.create, true);
  assert.equal(payload?.id, null);
  assert.equal(payload?.body.dashboard_name, 'Main');
  assert.equal(payload?.body.tiles.length, 6);
  assert.equal(payload?.body.layout.columns, 12);
  assert.equal(saveDraftFor({ ...state, draft: null }), null);
});

test('F88-A3: adding a tile appends it to the draft and places it on the grid', () => {
  const request = fixture('tile-request.json') as TileRequest;
  let state = initialResultsState({ dashboards: [savedMain()] });
  state = resultsReducer(state, { type: 'enter_arrange' });
  state = resultsReducer(state, { type: 'draft_add', tile: request });
  assert.equal(state.draft?.tiles.length, 8);
  const added = state.draft?.tiles[7];
  assert.ok(added);
  assert.equal(added?.title, 'Sign-ups by audience, last 7 days');
  assert.equal(added?.measure, 'sign_ups');
  assert.equal(added?.grouping, 'audience');
  assert.equal(added?.tile_id, 'tile_sign_ups_by_audience_last_7_days');
  const item = state.draft?.layout.find((entry) => entry.i === added?.tile_id);
  assert.ok(item);
  assert.equal(item?.w, 4);
  assert.equal(item?.h, 2);
  assert.ok((item?.y ?? 0) >= 8);
  assert.equal(state.add_tile_open, false);
  assert.equal(activeDashboard(state).tiles.length, 7, 'the saved dashboard is still untouched');

  // A second tile with the same title gets its own id.
  assert.equal(nextTileId(state.draft?.tiles ?? [], added!.title), 'tile_sign_ups_by_audience_last_7_days_2');

  // A by-day tile added from the draft spans the full width.
  const dayRequest: TileRequest = { ...request, title: 'Sign-ups each day', grouping: 'day' };
  const withDay = resultsReducer(state, { type: 'draft_add', tile: dayRequest });
  const dayItem = withDay.draft?.layout.find((entry) => entry.i === 'tile_sign_ups_each_day');
  assert.equal(dayItem?.w, 12);
  assert.equal(dayItem?.h, 3);
});

test('F88-A3: the Add tile window opens through its slot with the dashboard name, and not before', () => {
  const draftState = resultsReducer(
    resultsReducer(initialResultsState({ dashboards: [savedMain()] }), { type: 'enter_arrange' }),
    { type: 'open_add_tile' },
  );
  assert.equal(draftState.add_tile_open, true);
  const addTile = (props: { dashboard_name: string }) =>
    createElement('div', { 'data-standin': 'add-tile' }, `Add tile window for ${props.dashboard_name}`);

  const openHtml = renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: false,
      add_tile: addTile,
      initial_state: {
        mode: 'arrange',
        draft: { tiles: cloneStarting(), layout: startingLayout(STARTING_TILES) },
        add_tile_open: true,
      },
    }),
  );
  assert.ok(openHtml.includes('id="fs-slot-add-tile"'));
  assert.ok(openHtml.includes('data-slot="add-tile"'));
  assert.ok(openHtml.includes('Add tile window for Main'));

  const closedHtml = renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: false,
      add_tile: addTile,
      initial_state: {
        mode: 'arrange',
        draft: { tiles: cloneStarting(), layout: startingLayout(STARTING_TILES) },
        add_tile_open: false,
      },
    }),
  );
  assert.ok(closedHtml.includes('id="fs-slot-add-tile"'));
  assert.equal(closedHtml.includes('Add tile window for Main'), false);
});

// ---------------------------------------------------------------------------
// F88-A5 — tiles are readable without the chart, and at 390 pixels they stack
// with move up and move down in place of dragging.
// ---------------------------------------------------------------------------

test('F88-A5: at phone width tiles stack in saved order with move up and move down in Arrange', () => {
  const phoneArrange = renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: true,
      initial_state: {
        mode: 'arrange',
        draft: { tiles: cloneStarting(), layout: startingLayout(STARTING_TILES) },
      },
    }),
  );
  assert.ok(phoneArrange.includes('Move up'));
  assert.ok(phoneArrange.includes('Move down'));
  assert.ok(phoneArrange.includes('aria-label="Move Visitors up"'));
  assert.ok(phoneArrange.includes('aria-label="Move Sign-ups by day down"'));
  assert.ok(phoneArrange.includes('Add tile'));
  assert.ok(phoneArrange.includes('Reset'));
  assert.ok(phoneArrange.includes('Not saved yet'));
  assert.ok(phoneArrange.includes('Cancel'));
  assert.ok(phoneArrange.includes('Save'));
  assert.ok(phoneArrange.includes('data-arrange-bar="true"'));
  assert.equal(phoneArrange.includes('data-arrange-grid="true"'), false, 'no drag grid is drawn on a phone');
  assert.equal(phoneArrange.includes('fs-tile-head fs-tile-handle'), false, 'no drag handle is drawn on a phone');
  // Tiles stack in the saved order: every tile id appears in order.
  let last = -1;
  for (const tile of STARTING_TILES) {
    const at = phoneArrange.indexOf(`data-tile-id="${tile.tile_id}"`);
    assert.ok(at > last, `${tile.tile_id} is in saved order`);
    last = at;
  }
  // The phone rules live in the screen's stylesheet: one column, no sideways scroll.
  const css = phoneArrange.slice(phoneArrange.indexOf('<style>'), phoneArrange.indexOf('</style>'));
  assert.ok(css.includes('@media (max-width: 767px)'));
  assert.ok(css.includes('grid-template-columns: minmax(0, 1fr)'));
  assert.ok(css.includes('grid-column: 1 / -1 !important'));
  assert.ok(css.includes('grid-row: auto !important'));
  assert.ok(css.includes('overflow-wrap: anywhere'));

  // On a wide screen Arrange has the dotted grid and no move buttons.
  const wideArrange = renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: false,
      initial_state: {
        mode: 'arrange',
        draft: { tiles: cloneStarting(), layout: startingLayout(STARTING_TILES) },
      },
    }),
  );
  assert.ok(wideArrange.includes('fs-results-tiles-arranging'));
  assert.equal(wideArrange.includes('Move up'), false);
  assert.ok(wideArrange.includes('fs-tile-head fs-tile-handle'));
  assert.ok(wideArrange.includes('Change what it shows'));
  assert.ok(wideArrange.includes('Remove'));

  // Every tile keeps its numbers as text outside the chart in view mode too.
  const viewHtml = renderToStaticMarkup(
    createElement(ResultsScreen, { dashboards: [savedMain()], tile_data: startingData(), phone: false }),
  );
  assert.ok(viewHtml.includes('aria-label="Sign-ups by day numbers"'));
  assert.ok(viewHtml.includes('aria-label="Top sources numbers"'));
  assert.equal(viewHtml.includes('data-arrange-bar'), false);
});

// ---------------------------------------------------------------------------
// Shapes, defaults and builder checks
// ---------------------------------------------------------------------------

test('F88 stored shapes: dashboard rows become views with aligned layouts and contract times', () => {
  const row = dashboardViewFromRow({
    id: 'dashboard_main',
    dashboard_name: '  Main  ',
    layout: {},
    tiles: STARTING_TILES,
    created_at: '2026-12-22T10:00:00.987Z',
    updated_at: '2026-12-22T11:00:00+00:00',
  });
  assert.equal(row.dashboard_name, 'Main');
  assert.deepEqual(row.layout, { columns: 12, items: startingLayout(STARTING_TILES) });
  assert.equal(row.created_at, '2026-12-22T10:00:00Z');
  assert.equal(row.updated_at, '2026-12-22T11:00:00Z');

  const extra = dashboardViewFromRow({
    id: 'dashboard_other',
    dashboard_name: 'Other',
    layout: { columns: 12, items: [{ i: 'tile_a', x: 3, y: 2, w: 5, h: 4 }, { i: 'gone', x: 0, y: 0, w: 1, h: 1 }] },
    tiles: [{ ...STARTING_TILES[0], tile_id: 'tile_a', title: 'Mine' }],
  });
  assert.deepEqual(extra.layout.items, [{ i: 'tile_a', x: 3, y: 2, w: 5, h: 4 }]);

  const missing = normalizeLayout([STARTING_TILES[0]], { columns: 12, items: [{ i: 'unknown', x: 1, y: 1, w: 4, h: 2 }] });
  assert.deepEqual(missing.items, [{ i: 'tile_visitors', x: 0, y: 0, w: 4, h: 2 }]);

  assert.throws(() =>
    dashboardViewFromRow({ id: 'd', dashboard_name: 'Main', layout: {}, tiles: [{ tile_id: 'x', title: 'Bad' }] }),
  );
  assert.throws(() => dashboardViewFromRow({ id: 'd', dashboard_name: '   ', layout: {}, tiles: [] }));
  assert.equal(normalizeDashboardName('  Spring\nboard  '), 'Spring board');
  assert.equal(normalizeDashboardName('   '), null);
  assert.equal(normalizeDashboardName('a'.repeat(121)), null);

  // alignLayout keeps every tile once and in the tiles' order.
  const aligned = alignLayout(STARTING_TILES, [
    { i: 'tile_sign_ups', x: 1, y: 1, w: 4, h: 2 },
    { i: 'tile_sign_ups', x: 9, y: 9, w: 4, h: 2 },
    { i: 'tile_visitors', x: 99, y: -2, w: 99, h: 99 },
    { i: 'not_a_tile', x: 0, y: 0, w: 4, h: 2 },
  ]);
  assert.deepEqual(aligned.map((item) => item.i), STARTING_TILES.map((tile) => tile.tile_id));
  assert.deepEqual(aligned[0], { i: 'tile_visitors', x: 11, y: 0, w: 12, h: 24 });
  assert.deepEqual(aligned[1], { i: 'tile_sign_ups', x: 1, y: 1, w: 4, h: 2 });
  assert.equal(new Set(aligned.map((item) => item.i)).size, STARTING_TILES.length);

  // virtualMain is the unsaved starting Main.
  const virtual = virtualMain();
  assert.equal(virtual.id, null);
  assert.equal(virtual.dashboard_name, 'Main');
  assert.equal(virtual.tiles.length, 7);
  assert.equal(virtual.layout.items.length, 7);

  // loaded_dashboards picks the saved Main, else the first saved board, else virtual Main.
  const loaded = resultsReducer(initialResultsState(), {
    type: 'loaded_dashboards',
    dashboards: [savedMain({ id: 'dashboard_b', dashboard_name: 'Board B' }), savedMain()],
  });
  assert.equal(loaded.active_id, 'dashboard_main');
  const onlyOther = resultsReducer(initialResultsState(), {
    type: 'loaded_dashboards',
    dashboards: [savedMain({ id: 'dashboard_b', dashboard_name: 'Board B' })],
  });
  assert.equal(onlyOther.active_id, 'dashboard_b');
  const none = resultsReducer(initialResultsState(), { type: 'loaded_dashboards', dashboards: [] });
  assert.equal(none.active_id, null);
  assert.equal(activeDashboard(none).dashboard_name, 'Main');
});

test('F88-A2/A3: view changes never alter saved dashboards, and active tiles come from the draft only in Arrange', () => {
  const state = initialResultsState({ dashboards: [savedMain()] });
  assert.deepEqual(activeTiles(state), STARTING_TILES);
  const arranged = resultsReducer(resultsReducer(state, { type: 'enter_arrange' }), {
    type: 'draft_remove',
    tile_id: 'tile_visitors',
  });
  assert.equal(activeTiles(arranged).length, 6);
  assert.equal(activeTiles(state).length, 7);
  assert.equal(activeTiles(arranged).some((tile) => tile.tile_id === 'tile_visitors'), false);
  assert.equal(state.dashboards[0].tiles.length, 7);
  const afterCancel = resultsReducer(arranged, { type: 'cancel_arrange' });
  assert.deepEqual(activeTiles(afterCancel), STARTING_TILES);
});

// ---------------------------------------------------------------------------
// R3 — a real TileDataSource runs F71's tile.data through the F95 dispatcher
// ---------------------------------------------------------------------------

test('R3: a real TileDataSource runs F71 tile.data through the engine command seam', async () => {
  const query: TileQuery = {
    measure: 'visitors',
    grouping: 'funnel',
    period: { kind: 'days', days: 7 },
    filters: { ...DEFAULT_FILTERS },
  };
  const calls: Array<{ command: unknown; scope: unknown }> = [];
  const source = makeEngineTileDataSource(async (command, scope) => {
    calls.push({ command, scope });
    return { state: 'done', details: sampleData({ request: query }) };
  });
  const data = await source.tileData(query, { company_id: 'company-a', owner_id: 'owner-a' });
  assert.deepEqual(data, sampleData({ request: query }));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].command, { name: 'tile.data', input: query });
  assert.deepEqual(calls[0].scope, { company_id: 'company-a', owner_id: 'owner-a' });

  // F71 refusals and mismatched or malformed answers are refused, never drawn.
  const refused = makeEngineTileDataSource(() => ({ state: 'refused', message: 'The ledger is stale.' }));
  await assert.rejects(refused.tileData(query), /The ledger is stale\./);
  const wrong = makeEngineTileDataSource(() => ({
    state: 'done',
    details: sampleData({ request: { ...query, period: { kind: 'days', days: 30 } } }),
  }));
  await assert.rejects(wrong.tileData(query), /different tile request/);
  const silent = makeEngineTileDataSource(() => ({ state: 'done', details: { nope: true } }));
  await assert.rejects(silent.tileData(query));
});

// ---------------------------------------------------------------------------
// R4 — the results host mounts the real Add tile window with real suppliers
// ---------------------------------------------------------------------------

test('R4: the results host mounts AddTileWindow in the add-tile slot with the real F95 runner and F75 sender', () => {
  const html = renderToStaticMarkup(
    createElement(ResultsHost, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: false,
      initial_state: {
        mode: 'arrange',
        draft: { tiles: cloneStarting(), layout: startingLayout(STARTING_TILES) },
        add_tile_open: true,
      },
    }),
  );
  assert.ok(html.includes('data-slot="add-tile"'));
  assert.ok(html.includes('data-component="add-tile-window"'));
  assert.ok(html.includes('data-dashboard-name="Main"'));
  assert.ok(html.includes('Add tile'));
});

test('R4: ResultsScreen passes on_add and on_close to the add-tile slot, and Add forwards AddedTile.request', () => {
  const request = fixture('tile-request.json') as TileRequest;
  const data = sampleData({
    request: { measure: request.measure, grouping: request.grouping, period: request.period, filters: request.filters },
  });

  // ResultsScreen supplies the reducer callbacks and the screen filter to its slot.
  let seen: AddTileSlotProps | null = null;
  renderToStaticMarkup(
    createElement(ResultsScreen, {
      dashboards: [savedMain()],
      tile_data: startingData(),
      phone: false,
      add_tile: (props: AddTileSlotProps) => {
        seen = props;
        return createElement('div');
      },
      initial_state: {
        mode: 'arrange',
        draft: { tiles: cloneStarting(), layout: startingLayout(STARTING_TILES) },
        add_tile_open: true,
      },
    }),
  );
  assert.ok(seen);
  const slotProps = seen as AddTileSlotProps;
  assert.equal(slotProps.dashboard_name, 'Main');
  assert.equal(typeof slotProps.on_close, 'function');
  assert.equal(typeof slotProps.on_add, 'function');
  assert.deepEqual(slotProps.filters, DEFAULT_FILTERS);

  // The host's slot mounts the real AddTileWindow with both suppliers and
  // forwards AddedTile.request through on_add, closing through on_close.
  const run_command: TileCommandRunner = async () => ({ state: 'done' });
  const send_words = async () => ({ ok: true });
  const slot = makeAddTileSlot({ run_command, send_words });
  const closed: number[] = [];
  const added: TileRequest[] = [];
  const element = slot({
    dashboard_name: 'Main',
    on_close: () => closed.push(1),
    on_add: (tileRequest) => added.push(tileRequest),
    filters: { ...DEFAULT_FILTERS },
  }) as ReactElement<{
    dashboard_name: string;
    run_command: unknown;
    send_words: unknown;
    filters: unknown;
    onAdd: (tile: { title: string; request: TileRequest; data: TileData }) => void;
    onClose: () => void;
  }>;
  assert.equal(element.type, AddTileWindow);
  assert.equal(element.props.dashboard_name, 'Main');
  assert.equal(element.props.run_command, run_command);
  assert.equal(element.props.send_words, send_words);
  assert.deepEqual(element.props.filters, DEFAULT_FILTERS);
  element.props.onAdd({ title: request.title, request, data });
  assert.deepEqual(added, [request]);
  element.props.onClose();
  assert.equal(closed.length, 1);

  // That forwarded request is the one draft_add places through addTile.
  let state = initialResultsState({ dashboards: [savedMain()] });
  state = resultsReducer(state, { type: 'enter_arrange' });
  state = resultsReducer(state, { type: 'draft_add', tile: added[0] });
  assert.equal(state.draft?.tiles.length, 8);
  assert.equal(state.draft?.tiles[7].measure, request.measure);
  assert.equal(state.draft?.tiles[7].grouping, request.grouping);
  assert.equal(state.add_tile_open, false);
});

test('R4: the browser tile runner posts tile.request and tile.data to the engine route, and send_words uses F75', async () => {
  const request = fixture('tile-request.json') as TileRequest;
  const query: TileQuery = {
    measure: 'sign_ups',
    grouping: 'audience',
    period: request.period,
    filters: { ...DEFAULT_FILTERS },
  };
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const runner = makeTileCommandRunner({
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ state: 'done', details: request }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.deepEqual(await runner({ name: 'tile.request', input: request }), { state: 'done', details: request });
  assert.equal(calls[0].url, TILE_ENGINE_ROUTE);
  assert.equal(TILE_ENGINE_ROUTE, '/api/dashboards/engine');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, JSON.stringify({ command: { name: 'tile.request', input: request } }));

  await runner({ name: 'tile.data', input: query });
  assert.equal(calls[1].init.body, JSON.stringify({ command: { name: 'tile.data', input: query } }));

  // A refused or unreachable engine comes back as a refusal, never a tile.
  const refused = makeTileCommandRunner({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, error: 'The engine refused that request.' }), { status: 400 }),
  });
  assert.deepEqual(await refused({ name: 'tile.data', input: query }), {
    ok: false,
    error: 'The engine refused that request.',
  });
  const offline = makeTileCommandRunner({
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  await assert.rejects(Promise.resolve(offline({ name: 'tile.data', input: query })), /could not be reached/);

  // The default runner goes through the app's framed session fetch, not a bare call.
  const savedFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ state: 'done', details: sampleData({ request: query }) }), { status: 200 });
  }) as typeof fetch;
  try {
    await makeTileCommandRunner()({ name: 'tile.data', input: query });
    assert.equal(urls[0], TILE_ENGINE_ROUTE);
  } finally {
    globalThis.fetch = savedFetch;
  }

  // send_words sends the owner's words through F75's message path; without a
  // tile request card back the window waits and asks the engine nothing.
  const messages: Array<{ url: string; body: Record<string, unknown> }> = [];
  const sender = makeTileWordsSender({
    fetchImpl: async (url, init = {}) => {
      messages.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, kind: 'turn' }), { status: 200 });
    },
  });
  const outcome = await askAgentForTile(
    {
      sendWords: sender,
      runCommand: async () => {
        throw new Error('engine must not be asked before a tile request card comes back');
      },
    },
    { dashboard_name: 'Main', sentence: 'Sign-ups by audience for the last 7 days' },
  );
  assert.ok(outcome.ok);
  assert.equal(outcome.waiting, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].url, MESSAGE_ROUTE);
  assert.equal(MESSAGE_ROUTE, '/api/message');
  assert.equal(messages[0].body.action, 'send');
  assert.equal(messages[0].body.chat_id, null);
  assert.equal(messages[0].body.page_ref, null);
  assert.equal(messages[0].body.text, 'Add a tile to the "Main" dashboard: Sign-ups by audience for the last 7 days');
  assert.match(String(messages[0].body.request_key), ID_PATTERN);

  const failing = makeTileWordsSender({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, message: 'Chat is not available right now.' }), { status: 503 }),
  });
  await assert.rejects(
    Promise.resolve(failing({ text: 'x', words: 'x', dashboard_name: 'Main', chat_id: null })),
    /Chat is not available right now\./,
  );
});

test('F88 builder checks: every owned path exists and holds no operator path', () => {
  const ownedFiles = [
    'apps/web/src/lib/tiles.ts',
    'apps/web/src/app/results/page.tsx',
    'apps/web/src/components/results/ResultsScreen.tsx',
    'apps/web/src/components/results/DraggableGrid.tsx',
    'apps/web/src/components/results/TrendChart.tsx',
    'apps/web/src/app/api/dashboards/route.ts',
    'apps/web/src/app/api/dashboards/route-factory.ts',
    'apps/web/src/app/api/dashboards/[dashboardId]/route.ts',
    'apps/web/src/app/api/dashboards/tile-data/route.ts',
    'apps/web/tests/unit/tiles.test.ts',
    'apps/web/tests/unit/dashboards.test.ts',
  ];
  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  for (const relativePath of ownedFiles) {
    const full = join(repoRoot, relativePath);
    assert.ok(existsSync(full), `${relativePath} exists`);
    const source = readFileSync(full, 'utf8');
    assert.equal(operatorPath.test(source), false, `${relativePath} holds no absolute operator path`);
  }
  // The tile source seam starts empty and can be connected by F95 later.
  connectTileDataSource(null);
  assert.equal(currentTileDataSource(), null);
  const standIn = { tileData: async () => sampleData() };
  connectTileDataSource(standIn);
  assert.equal(currentTileDataSource(), standIn);
  connectTileDataSource(null);
});
