// F88 — the Results screen's rules (S8): the starting seven tiles of "Main",
// their grid layout, the Arrange draft (drag, resize, move, remove, change,
// reset), the view period and filter shared by every tile, and the client calls
// to the dashboards routes. Every number shown on a tile comes from F71's
// tile.data through a TileDataSource (the F95 engine dispatcher in the app; a
// stand-in in tests); nothing here computes a number a second way. F89's Add
// tile window joins through its part slot and places a checked tile request on
// the draft through ADD_TILE_EVENT or the host's on_add callback.

import { z } from 'zod';
import { canonicalJson, idSchema, lineSchema, periodSchema, timeSchema } from './contract/common';
import {
  groupingSchema,
  measureSchema,
  tileDataSchema,
  tileFiltersSchema,
  tileQuerySchema,
  tileRequestSchema,
} from './contract/tiles';
import { readEngineOutcome, type TileEngineCommand } from './tile-request';

export type Measure = z.infer<typeof measureSchema>;
export type Grouping = z.infer<typeof groupingSchema>;
export type Period = z.infer<typeof periodSchema>;
export type TileFilters = z.infer<typeof tileFiltersSchema>;
export type TileQuery = z.infer<typeof tileQuerySchema>;
export type TileRequest = z.infer<typeof tileRequestSchema>;
export type TileData = z.infer<typeof tileDataSchema>;
export type TileValue = TileData['rows'][number]['value'];

export const DASHBOARDS_ROUTE = '/api/dashboards';
export const TILE_DATA_ROUTE = '/api/dashboards/tile-data';
export const ADD_TILE_EVENT = 'fs:tile-added';
export const DEFAULT_DASHBOARD_NAME = 'Main';
export const NO_NUMBERS_YET = 'No numbers yet';
export const NOT_COUNTED = 'not counted';
export const NOT_SAVED_YET = 'Not saved yet';
export const GRID_COLUMNS = 12;
export const GRID_ROW_HEIGHT = 64;
export const GRID_MARGIN = 8;
export const MAX_TILES_PER_REQUEST = 60;

export const DEFAULT_PERIOD: Period = { kind: 'days', days: 7 };
export const DEFAULT_FILTERS: TileFilters = { campaign_id: null, source: null, ad_network: null };

export const PERIOD_CHOICES = [
  { days: 1, label: '1 day' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
] as const;

export const MEASURE_LABELS: Record<Measure, string> = {
  visitors: 'Visitors',
  sign_ups: 'Sign-ups',
  sign_up_rate: 'Sign-up rate',
  bookings: 'Bookings',
  attendance: 'Attendance',
  sales: 'Sales',
  cost_per_result: 'Cost per result',
};

export const GROUPING_LABELS: Record<Grouping, string> = {
  funnel: 'By funnel',
  audience: 'By audience',
  page_version: 'By page version',
  source: 'By source',
  ad_network: 'By ad network',
  ad: 'By ad',
  day: 'By day',
};

// ---------------------------------------------------------------------------
// Shapes stored in the dashboards table (tiles jsonb array, layout jsonb object)
// ---------------------------------------------------------------------------

export const dashboardNameSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^\r\n]+$/, 'a dashboard name is one plain line of 1 to 120 characters');

export const dashboardTileSchema = z.strictObject({
  tile_id: idSchema,
  title: lineSchema,
  measure: measureSchema,
  grouping: groupingSchema,
  period: periodSchema,
  filters: tileFiltersSchema,
});
export type DashboardTile = z.infer<typeof dashboardTileSchema>;

export const layoutItemSchema = z.strictObject({
  i: idSchema,
  x: z.number().int().min(0).max(GRID_COLUMNS - 1),
  y: z.number().int().min(0).max(100000),
  w: z.number().int().min(1).max(GRID_COLUMNS),
  h: z.number().int().min(1).max(24),
});
export type LayoutItem = z.infer<typeof layoutItemSchema>;

export const dashboardLayoutSchema = z.strictObject({
  columns: z.literal(GRID_COLUMNS),
  items: z.array(layoutItemSchema),
});
export type DashboardLayout = z.infer<typeof dashboardLayoutSchema>;

export const dashboardViewSchema = z.strictObject({
  id: idSchema.nullable(),
  dashboard_name: dashboardNameSchema,
  layout: dashboardLayoutSchema,
  tiles: z.array(dashboardTileSchema),
  created_at: timeSchema.nullable(),
  updated_at: timeSchema.nullable(),
});
export type DashboardView = z.infer<typeof dashboardViewSchema>;

export const tileQueryItemSchema = z.strictObject({
  tile_id: idSchema,
  query: tileQuerySchema,
});
export type TileQueryItem = z.infer<typeof tileQueryItemSchema>;

export const tileDataAnswerSchema = z.strictObject({
  tile_id: idSchema,
  data: tileDataSchema,
});
export type TileDataAnswer = z.infer<typeof tileDataAnswerSchema>;

export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function normalizeDashboardName(value: string): string | null {
  const clean = oneLine(value);
  if (clean.length < 1 || clean.length > 120) return null;
  return clean;
}

function clonePeriod(period: Period): Period {
  return period.kind === 'days'
    ? { kind: 'days', days: period.days }
    : { kind: 'range', start: period.start, end: period.end };
}

function cloneFilters(filters: TileFilters): TileFilters {
  return {
    campaign_id: filters.campaign_id,
    source: filters.source,
    ad_network: filters.ad_network,
  };
}

function cloneTile(tile: DashboardTile): DashboardTile {
  return {
    tile_id: tile.tile_id,
    title: tile.title,
    measure: tile.measure,
    grouping: tile.grouping,
    period: clonePeriod(tile.period),
    filters: cloneFilters(tile.filters),
  };
}

function cloneItem(item: LayoutItem): LayoutItem {
  return { i: item.i, x: item.x, y: item.y, w: item.w, h: item.h };
}

// ---------------------------------------------------------------------------
// The starting layout: Main's seven tiles (S8)
// ---------------------------------------------------------------------------

function days(daysCount: 1 | 7 | 30): Period {
  return { kind: 'days', days: daysCount };
}

function startingTile(
  tile_id: string,
  title: string,
  measure: Measure,
  grouping: Grouping,
): DashboardTile {
  return { tile_id, title, measure, grouping, period: days(7), filters: { ...DEFAULT_FILTERS } };
}

// Three number tiles (visitors, sign-ups, sign-up rate, each with the change
// against the period before), three list tiles (top funnels, top sources, top
// ad networks) and one wide trend tile.
export const STARTING_TILES: readonly DashboardTile[] = [
  startingTile('tile_visitors', 'Visitors', 'visitors', 'funnel'),
  startingTile('tile_sign_ups', 'Sign-ups', 'sign_ups', 'funnel'),
  startingTile('tile_sign_up_rate', 'Sign-up rate', 'sign_up_rate', 'funnel'),
  startingTile('tile_top_funnels', 'Top funnels', 'visitors', 'funnel'),
  startingTile('tile_top_sources', 'Top sources', 'visitors', 'source'),
  startingTile('tile_top_ad_networks', 'Top ad networks', 'visitors', 'ad_network'),
  startingTile('tile_sign_ups_by_day', 'Sign-ups by day', 'sign_ups', 'day'),
];

const STARTING_SLOTS: ReadonlyArray<{ x: number; y: number; w: number; h: number }> = [
  { x: 0, y: 0, w: 4, h: 2 },
  { x: 4, y: 0, w: 4, h: 2 },
  { x: 8, y: 0, w: 4, h: 2 },
  { x: 0, y: 2, w: 4, h: 3 },
  { x: 4, y: 2, w: 4, h: 3 },
  { x: 8, y: 2, w: 4, h: 3 },
  { x: 0, y: 5, w: 12, h: 3 },
];

// Packs any other set of tiles into rows of three; a by-day tile spans the row.
function packLayout(tiles: readonly DashboardTile[]): LayoutItem[] {
  const items: LayoutItem[] = [];
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const tile of tiles) {
    const wide = tile.grouping === 'day';
    const w = wide ? GRID_COLUMNS : 4;
    const h = wide ? 3 : 2;
    if (x + w > GRID_COLUMNS) {
      y += rowHeight;
      x = 0;
      rowHeight = 0;
    }
    items.push({ i: tile.tile_id, x, y, w, h });
    x += w;
    rowHeight = Math.max(rowHeight, h);
    if (x >= GRID_COLUMNS) {
      y += rowHeight;
      x = 0;
      rowHeight = 0;
    }
  }
  return items;
}

export function startingLayout(tiles: readonly DashboardTile[] = STARTING_TILES): LayoutItem[] {
  const sameAsStarting =
    tiles.length === STARTING_TILES.length &&
    tiles.every((tile, index) => tile.tile_id === STARTING_TILES[index].tile_id);
  if (sameAsStarting) {
    return tiles.map((tile, index) => ({ i: tile.tile_id, ...STARTING_SLOTS[index] }));
  }
  return packLayout(tiles);
}

export function placeNewTile(layout: readonly LayoutItem[], tile: DashboardTile): LayoutItem {
  const bottom = layout.reduce((low, item) => Math.max(low, item.y + item.h), 0);
  if (tile.grouping === 'day') return { i: tile.tile_id, x: 0, y: bottom, w: GRID_COLUMNS, h: 3 };
  return { i: tile.tile_id, x: 0, y: bottom, w: 4, h: 2 };
}

function clampInt(value: unknown, low: number, high: number, fallback: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.max(low, Math.min(high, num));
}

// One layout item for every tile and no others, in the tiles' order. Items a
// saved layout already gives keep their place; missing tiles are placed below.
export function alignLayout(tiles: readonly DashboardTile[], rawItems: readonly unknown[]): LayoutItem[] {
  const wanted = new Set(tiles.map((tile) => tile.tile_id));
  const byId = new Map<string, LayoutItem>();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.i !== 'string' || !wanted.has(record.i) || byId.has(record.i)) continue;
    byId.set(record.i, {
      i: record.i,
      x: clampInt(record.x, 0, GRID_COLUMNS - 1, 0),
      y: clampInt(record.y, 0, 100000, 0),
      w: clampInt(record.w, 1, GRID_COLUMNS, 4),
      h: clampInt(record.h, 1, 24, 2),
    });
  }
  let filled = [...byId.values()];
  for (const tile of tiles) {
    if (byId.has(tile.tile_id)) continue;
    const placed = placeNewTile(filled, tile);
    filled.push(placed);
    byId.set(tile.tile_id, placed);
  }
  filled = tiles.map((tile) => byId.get(tile.tile_id) as LayoutItem);
  return filled.map(cloneItem);
}

export function normalizeLayout(tiles: readonly DashboardTile[], rawLayout: unknown): DashboardLayout {
  if (!rawLayout || typeof rawLayout !== 'object' || Array.isArray(rawLayout)) {
    return { columns: GRID_COLUMNS, items: startingLayout(tiles) };
  }
  const record = rawLayout as Record<string, unknown>;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  if (rawItems.length === 0) {
    return { columns: GRID_COLUMNS, items: startingLayout(tiles) };
  }
  return { columns: GRID_COLUMNS, items: alignLayout(tiles, rawItems) };
}

export function virtualMain(): DashboardView {
  return {
    id: null,
    dashboard_name: DEFAULT_DASHBOARD_NAME,
    layout: { columns: GRID_COLUMNS, items: startingLayout(STARTING_TILES) },
    tiles: STARTING_TILES.map(cloneTile),
    created_at: null,
    updated_at: null,
  };
}

export type StoredDashboardRow = {
  id: string;
  dashboard_name: string;
  layout: unknown;
  tiles: unknown;
  created_at?: string | null;
  updated_at?: string | null;
};

// Contract times are UTC to the second (docs/CONTRACT.md conventions); a
// database row may carry fractional seconds or an offset.
function contractTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new Error('dashboard time is not a valid time');
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error('dashboard time is not a valid time');
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// A stored row becomes the view: every tile is checked against the contract's
// tile request shape, and the layout is aligned to the tiles.
export function dashboardViewFromRow(row: StoredDashboardRow): DashboardView {
  const tiles = z.array(dashboardTileSchema).parse(row.tiles ?? []);
  const layout = normalizeLayout(tiles, row.layout);
  const name = normalizeDashboardName(row.dashboard_name);
  if (name === null) throw new Error('a dashboard name needs 1 to 120 characters');
  return dashboardViewSchema.parse({
    id: row.id,
    dashboard_name: name,
    layout,
    tiles,
    created_at: contractTime(row.created_at),
    updated_at: contractTime(row.updated_at),
  });
}

// ---------------------------------------------------------------------------
// Asking F71: one query per tile, and one stand-in seam for the engine
// ---------------------------------------------------------------------------

export type ResultsView = { period: Period; filters: TileFilters };

// The screen's period and filter win for every tile together; a tile keeps its
// own filter for a field the screen leaves empty.
export function tileQueryFor(tile: DashboardTile, view: ResultsView): TileQuery {
  return {
    measure: tile.measure,
    grouping: tile.grouping,
    period: clonePeriod(view.period),
    filters: {
      campaign_id: view.filters.campaign_id ?? tile.filters.campaign_id,
      source: view.filters.source ?? tile.filters.source,
      ad_network: view.filters.ad_network ?? tile.filters.ad_network,
    },
  };
}

export function tileQueriesFor(tiles: readonly DashboardTile[], view: ResultsView): TileQueryItem[] {
  return tiles.map((tile) => ({ tile_id: tile.tile_id, query: tileQueryFor(tile, view) }));
}

// The signed-in company (and optional run) a server-side tile read is scoped
// to; a stand-in source in tests may ignore it.
export type TileSourceScope = {
  company_id: string;
  owner_id?: string;
  run_id?: string | null;
  origin?: string;
};

// The one way Results asks F71's tile.data (through the cloud engine once F95
// wires it; a stand-in in tests).
export interface TileDataSource {
  tileData(query: TileQuery, scope?: TileSourceScope): Promise<TileData>;
}

let connectedTileSource: TileDataSource | null = null;

export function connectTileDataSource(source: TileDataSource | null): void {
  connectedTileSource = source;
}

export function currentTileDataSource(): TileDataSource | null {
  return connectedTileSource;
}

// A real source: every tile read is one F71 tile.data command through the F95
// engine dispatcher, and only F71's own checked answer is returned.
export function makeEngineTileDataSource(
  runCommand: (command: TileEngineCommand, scope?: TileSourceScope) => Promise<unknown> | unknown,
): TileDataSource {
  return {
    async tileData(query, scope) {
      const checked = tileQuerySchema.parse(query);
      const answer = await runCommand({ name: 'tile.data', input: checked }, scope);
      const outcome = readEngineOutcome(answer);
      if (!outcome.ok) throw new Error(outcome.message);
      const parsed = tileDataSchema.parse(outcome.payload);
      if (canonicalJson(parsed.request) !== canonicalJson(checked)) {
        throw new Error('The numbers returned are for a different tile request.');
      }
      return parsed;
    },
  };
}

// Re-ask F71 for every tile together and replace every tile's numbers.
export async function reaskTiles(
  ask: (queries: TileQueryItem[]) => Promise<TileDataAnswer[]>,
  tiles: readonly DashboardTile[],
  view: ResultsView,
): Promise<Record<string, TileData>> {
  if (tiles.length === 0) return {};
  const answers = (await ask(tileQueriesFor(tiles, view))).map((answer) => tileDataAnswerSchema.parse(answer));
  const byTile = new Map(answers.map((answer) => [answer.tile_id, answer.data]));
  const out: Record<string, TileData> = {};
  for (const tile of tiles) {
    const data = byTile.get(tile.tile_id);
    if (data) out[tile.tile_id] = data;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading F71's answer as words (never a zero that looks real)
// ---------------------------------------------------------------------------

function trimNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

export function formatTileValue(measure: Measure, value: TileValue): string {
  if (value === NOT_COUNTED) return NOT_COUNTED;
  if (measure === 'sign_up_rate') return `${trimNumber(value * 100)}%`;
  return String(value);
}

export function changeText(measure: Measure, value: TileValue, comparison: TileValue): string | null {
  if (value === NOT_COUNTED || comparison === NOT_COUNTED) return null;
  if (measure === 'sign_up_rate') {
    const points = Math.round((value - comparison) * 100 * 100) / 100;
    if (points === 0) return 'no change';
    return `${points > 0 ? '+' : ''}${points} points`;
  }
  const diff = Math.round((value - comparison) * 100) / 100;
  if (diff === 0) return 'no change';
  return `${diff > 0 ? '+' : ''}${diff}`;
}

export function comparisonLine(
  measure: Measure,
  value: TileValue,
  comparison: TileValue | null,
): string {
  if (comparison === null) return 'No period before to compare';
  if (comparison === NOT_COUNTED) return `Previous period: ${NOT_COUNTED}`;
  if (value === NOT_COUNTED) return `Previous period: ${formatTileValue(measure, comparison)}`;
  const change = changeText(measure, value, comparison);
  return `Previous period: ${formatTileValue(measure, comparison)} (${change})`;
}

export function rowComparisonText(measure: Measure, comparison: TileValue | null): string | null {
  if (comparison === null) return null;
  return `was ${formatTileValue(measure, comparison)}`;
}

export function tileHasNoData(data: TileData): boolean {
  return data.rows.length === 0;
}

export function noDataReason(data: TileData): string {
  return data.no_data_reason ?? 'The ledger has no records for this period.';
}

export function sourceLine(data: TileData): string {
  return `Source: ${data.source}`;
}

export function reconciledLine(data: TileData): string {
  return `Last reconciled: ${data.last_reconciled_at ?? 'not yet'}`;
}

export function partialLine(data: TileData): string | null {
  return data.partial ? 'Partial period' : null;
}

// ---------------------------------------------------------------------------
// The Results state: view, Arrange draft and Save
// ---------------------------------------------------------------------------

export type ArrangeDraft = { tiles: DashboardTile[]; layout: LayoutItem[] };
export type ResultsMode = 'view' | 'arrange';

export type ResultsState = {
  dashboards: DashboardView[];
  active_id: string | null;
  mode: ResultsMode;
  period: Period;
  filters: TileFilters;
  dates_open: boolean;
  filter_open: boolean;
  add_tile_open: boolean;
  draft: ArrangeDraft | null;
  saving: boolean;
  error: string;
};

export function initialResultsState(partial: Partial<ResultsState> = {}): ResultsState {
  const dashboards = partial.dashboards ?? [];
  let activeId = partial.active_id ?? null;
  if (activeId === null && dashboards.length > 0) {
    const main = dashboards.find((item) => item.dashboard_name === DEFAULT_DASHBOARD_NAME);
    activeId = main ? main.id : dashboards[0].id;
  }
  return {
    dashboards,
    active_id: activeId,
    mode: partial.mode ?? 'view',
    period: clonePeriod(partial.period ?? DEFAULT_PERIOD),
    filters: cloneFilters(partial.filters ?? DEFAULT_FILTERS),
    dates_open: partial.dates_open ?? false,
    filter_open: partial.filter_open ?? false,
    add_tile_open: partial.add_tile_open ?? false,
    draft: partial.draft ?? null,
    saving: partial.saving ?? false,
    error: partial.error ?? '',
  };
}

export function activeDashboard(state: ResultsState): DashboardView {
  if (state.active_id !== null) {
    const found = state.dashboards.find((item) => item.id === state.active_id);
    if (found) return found;
  }
  return virtualMain();
}

export function activeTiles(state: ResultsState): DashboardTile[] {
  if (state.mode === 'arrange' && state.draft) return state.draft.tiles;
  return activeDashboard(state).tiles;
}

export function activeLayoutItems(state: ResultsState): LayoutItem[] {
  if (state.mode === 'arrange' && state.draft) return state.draft.layout;
  return activeDashboard(state).layout.items;
}

export function draftFromDashboard(dashboard: DashboardView): ArrangeDraft {
  return {
    tiles: dashboard.tiles.map(cloneTile),
    layout: dashboard.layout.items.map(cloneItem),
  };
}

export function nextTileId(tiles: readonly DashboardTile[], title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const base = `tile_${slug || 'new'}`;
  const used = new Set(tiles.map((tile) => tile.tile_id));
  let candidate = base;
  let count = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${count}`;
    count += 1;
  }
  return candidate;
}

function replaceDraft(state: ResultsState, draft: ArrangeDraft): ResultsState {
  return { ...state, draft };
}

export type ResultsAction =
  | { type: 'loaded_dashboards'; dashboards: DashboardView[] }
  | { type: 'select_dashboard'; id: string | null }
  | { type: 'dashboard_created'; dashboard: DashboardView }
  | { type: 'dashboard_renamed'; dashboard: DashboardView }
  | { type: 'enter_arrange' }
  | { type: 'cancel_arrange' }
  | { type: 'draft_layout'; items: readonly unknown[] }
  | { type: 'draft_move'; tile_id: string; direction: 'up' | 'down' }
  | { type: 'draft_remove'; tile_id: string }
  | { type: 'draft_add'; tile: TileRequest }
  | { type: 'draft_change'; tile_id: string; patch: { title?: string; measure?: Measure; grouping?: Grouping } }
  | { type: 'draft_reset' }
  | { type: 'set_period'; period: Period }
  | { type: 'set_filters'; filters: TileFilters }
  | { type: 'toggle_dates' }
  | { type: 'toggle_filter' }
  | { type: 'open_add_tile' }
  | { type: 'close_add_tile' }
  | { type: 'save_started' }
  | { type: 'save_succeeded'; dashboard: DashboardView }
  | { type: 'save_failed'; message: string };

function moveTile(draft: ArrangeDraft, tileId: string, direction: 'up' | 'down'): ArrangeDraft {
  const index = draft.tiles.findIndex((tile) => tile.tile_id === tileId);
  if (index < 0) return draft;
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= draft.tiles.length) return draft;
  const tiles = [...draft.tiles];
  const neighbourId = tiles[target].tile_id;
  [tiles[index], tiles[target]] = [tiles[target], tiles[index]];
  const layout = draft.layout.map((item) => ({ ...item }));
  const a = layout.find((item) => item.i === tileId);
  const b = layout.find((item) => item.i === neighbourId);
  if (a && b) {
    const ax = a.x;
    const ay = a.y;
    a.x = b.x;
    a.y = b.y;
    b.x = ax;
    b.y = ay;
  }
  return { tiles, layout };
}

function changeTile(
  draft: ArrangeDraft,
  tileId: string,
  patch: { title?: string; measure?: Measure; grouping?: Grouping },
): ArrangeDraft {
  const index = draft.tiles.findIndex((tile) => tile.tile_id === tileId);
  if (index < 0) return draft;
  const before = draft.tiles[index];
  let title = before.title;
  if (patch.title !== undefined) {
    const clean = oneLine(patch.title);
    if (clean.length > 0 && clean.length <= 300) title = clean;
  }
  const measure = patch.measure !== undefined && measureSchema.safeParse(patch.measure).success ? patch.measure : before.measure;
  const grouping = patch.grouping !== undefined && groupingSchema.safeParse(patch.grouping).success ? patch.grouping : before.grouping;
  const after: DashboardTile = { ...before, title, measure, grouping };
  const tiles = draft.tiles.map((tile, at) => (at === index ? after : tile));
  let layout = draft.layout.map((item) => ({ ...item }));
  const item = layout.find((candidate) => candidate.i === tileId);
  if (item && grouping !== before.grouping) {
    if (grouping === 'day') {
      item.x = 0;
      item.w = GRID_COLUMNS;
      item.h = Math.max(3, item.h);
    } else if (before.grouping === 'day') {
      item.x = 0;
      item.w = 4;
      item.h = 2;
    }
  }
  layout = alignLayout(tiles, layout);
  return { tiles, layout };
}

function addTile(draft: ArrangeDraft, request: TileRequest): ArrangeDraft {
  const parsed = tileRequestSchema.parse(request);
  const tile: DashboardTile = { tile_id: nextTileId(draft.tiles, parsed.title), ...parsed };
  const tiles = [...draft.tiles, tile];
  const layout = [...draft.layout, placeNewTile(draft.layout, tile)];
  return { tiles, layout };
}

export function resultsReducer(state: ResultsState, action: ResultsAction): ResultsState {
  switch (action.type) {
    case 'loaded_dashboards': {
      const dashboards = action.dashboards;
      let activeId = state.active_id;
      if (activeId === null || !dashboards.some((item) => item.id === activeId)) {
        const main = dashboards.find((item) => item.dashboard_name === DEFAULT_DASHBOARD_NAME);
        activeId = main ? main.id : dashboards.length > 0 ? dashboards[0].id : null;
      }
      return { ...state, dashboards, active_id: activeId };
    }
    case 'select_dashboard': {
      const exists = action.id === null || state.dashboards.some((item) => item.id === action.id);
      if (!exists) return state;
      return { ...state, active_id: action.id, mode: 'view', draft: null, error: '' };
    }
    case 'dashboard_created':
    case 'dashboard_renamed': {
      const incoming = action.dashboard;
      const exists = state.dashboards.some((item) => item.id === incoming.id);
      const dashboards = exists
        ? state.dashboards.map((item) => (item.id === incoming.id ? incoming : item))
        : [...state.dashboards, incoming];
      const activeId = action.type === 'dashboard_created' ? incoming.id : state.active_id;
      return { ...state, dashboards, active_id: activeId, mode: 'view', draft: null, saving: false, error: '' };
    }
    case 'enter_arrange': {
      if (state.mode === 'arrange' && state.draft) return state;
      return { ...state, mode: 'arrange', draft: draftFromDashboard(activeDashboard(state)), error: '' };
    }
    case 'cancel_arrange':
      return { ...state, mode: 'view', draft: null, add_tile_open: false, error: '', saving: false };
    case 'draft_layout': {
      if (!state.draft) return state;
      const items = alignLayout(state.draft.tiles, action.items);
      if (JSON.stringify(items) === JSON.stringify(state.draft.layout)) return state;
      return replaceDraft(state, { ...state.draft, layout: items });
    }
    case 'draft_move': {
      if (!state.draft) return state;
      const next = moveTile(state.draft, action.tile_id, action.direction);
      return next === state.draft ? state : replaceDraft(state, next);
    }
    case 'draft_remove': {
      if (!state.draft) return state;
      const tiles = state.draft.tiles.filter((tile) => tile.tile_id !== action.tile_id);
      if (tiles.length === state.draft.tiles.length) return state;
      const layout = state.draft.layout.filter((item) => item.i !== action.tile_id);
      return replaceDraft(state, { tiles, layout });
    }
    case 'draft_add': {
      const base = state.draft ?? draftFromDashboard(activeDashboard(state));
      return { ...state, mode: 'arrange', draft: addTile(base, action.tile), add_tile_open: false, error: '' };
    }
    case 'draft_change': {
      if (!state.draft) return state;
      const next = changeTile(state.draft, action.tile_id, action.patch);
      if (next === state.draft) return state;
      return replaceDraft(state, next);
    }
    case 'draft_reset':
      return {
        ...state,
        mode: 'arrange',
        draft: {
          tiles: STARTING_TILES.map(cloneTile),
          layout: startingLayout(STARTING_TILES),
        },
        error: '',
      };
    case 'set_period':
      return { ...state, period: clonePeriod(action.period), dates_open: false };
    case 'set_filters':
      return { ...state, filters: cloneFilters(action.filters), filter_open: false };
    case 'toggle_dates':
      return { ...state, dates_open: !state.dates_open, filter_open: false };
    case 'toggle_filter':
      return { ...state, filter_open: !state.filter_open, dates_open: false };
    case 'open_add_tile':
      return state.mode === 'arrange' ? { ...state, add_tile_open: true } : state;
    case 'close_add_tile':
      return state.add_tile_open ? { ...state, add_tile_open: false } : state;
    case 'save_started':
      return { ...state, saving: true, error: '' };
    case 'save_succeeded':
      return {
        ...state,
        dashboards: state.dashboards.some((item) => item.id === action.dashboard.id)
          ? state.dashboards.map((item) => (item.id === action.dashboard.id ? action.dashboard : item))
          : [...state.dashboards, action.dashboard],
        active_id: action.dashboard.id,
        mode: 'view',
        draft: null,
        add_tile_open: false,
        saving: false,
        error: '',
      };
    case 'save_failed':
      return { ...state, saving: false, error: action.message };
    default:
      return state;
  }
}

export type SaveDraft =
  | {
      create: true;
      id: null;
      body: { dashboard_name: string; layout: DashboardLayout; tiles: DashboardTile[] };
    }
  | {
      create: false;
      id: string;
      body: { layout: DashboardLayout; tiles: DashboardTile[] };
    };

// What Save sends: a new Main record when the dashboard is the unsaved starting
// Main, else one update of the open dashboard.
export function saveDraftFor(state: ResultsState): SaveDraft | null {
  if (!state.draft) return null;
  const dashboard = activeDashboard(state);
  const tiles = state.draft.tiles.map(cloneTile);
  const layout: DashboardLayout = { columns: GRID_COLUMNS, items: alignLayout(tiles, state.draft.layout) };
  if (dashboard.id === null) {
    return { create: true, id: null, body: { dashboard_name: dashboard.dashboard_name, layout, tiles } };
  }
  return { create: false, id: dashboard.id, body: { layout, tiles } };
}

// The body the routes accept: an optional name, and layout and tiles together.
export const dashboardSaveSchema = z
  .strictObject({
    dashboard_name: dashboardNameSchema.optional(),
    layout: dashboardLayoutSchema.optional(),
    tiles: z.array(dashboardTileSchema).optional(),
  })
  .refine(
    (value) => (value.layout === undefined) === (value.tiles === undefined),
    { message: 'layout and tiles are sent together' },
  );

export function layoutMatchesTiles(layout: DashboardLayout, tiles: readonly DashboardTile[]): boolean {
  if (layout.items.length !== tiles.length) return false;
  const ids = new Set(tiles.map((tile) => tile.tile_id));
  return layout.items.every((item) => ids.has(item.i)) && ids.size === layout.items.length;
}

// ---------------------------------------------------------------------------
// Client calls to the dashboards routes (browser side; tests stand in for fetch)
// ---------------------------------------------------------------------------

type ApiAnswer = {
  ok?: boolean;
  dashboards?: unknown;
  dashboard?: unknown;
  tiles?: unknown;
  refusal?: string;
  message?: string;
};

async function readAnswer(response: Response): Promise<ApiAnswer | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ApiAnswer) : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: ApiAnswer | null, fallback: string): Error {
  if (typeof data?.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function resultsRequest(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function fetchDashboards(): Promise<DashboardView[]> {
  const response = await resultsRequest('GET', DASHBOARDS_ROUTE);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true || !Array.isArray(data.dashboards)) {
    throw answerError(response, data, 'The dashboards could not be loaded.');
  }
  return (data.dashboards as unknown[]).map((raw) => dashboardViewSchema.parse(raw));
}

export async function createDashboard(input: {
  dashboard_name: string;
  layout?: DashboardLayout;
  tiles?: DashboardTile[];
}): Promise<DashboardView> {
  const response = await resultsRequest('POST', DASHBOARDS_ROUTE, input);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The dashboard could not be created.');
  return dashboardViewSchema.parse(data.dashboard);
}

export async function updateDashboard(
  dashboardId: string,
  patch: { dashboard_name?: string; layout?: DashboardLayout; tiles?: DashboardTile[] },
): Promise<DashboardView> {
  const response = await resultsRequest('PATCH', `${DASHBOARDS_ROUTE}/${encodeURIComponent(dashboardId)}`, patch);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The dashboard could not be saved.');
  return dashboardViewSchema.parse(data.dashboard);
}

export async function fetchTileData(queries: TileQueryItem[]): Promise<TileDataAnswer[]> {
  const response = await resultsRequest('POST', TILE_DATA_ROUTE, { queries });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true || !Array.isArray(data.tiles)) {
    throw answerError(response, data, 'The numbers could not be loaded.');
  }
  return (data.tiles as unknown[]).map((raw) => tileDataAnswerSchema.parse(raw));
}
