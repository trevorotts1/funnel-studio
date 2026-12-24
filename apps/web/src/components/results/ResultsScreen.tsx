'use client';

import * as React from 'react';
import { lazy, Suspense, useEffect, useReducer, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import {
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Filter as FilterIcon,
  LayoutGrid,
  MoreHorizontal,
  Plus,
} from 'lucide-react';
import { dateSchema, idSchema } from '../../lib/contract/common';
import { tileFiltersSchema, tileRequestSchema } from '../../lib/contract/tiles';
import {
  ADD_TILE_EVENT,
  DEFAULT_DASHBOARD_NAME,
  DEFAULT_FILTERS,
  GROUPING_LABELS,
  MEASURE_LABELS,
  NOT_SAVED_YET,
  NO_NUMBERS_YET,
  PERIOD_CHOICES,
  activeDashboard,
  activeLayoutItems,
  activeTiles,
  comparisonLine,
  createDashboard,
  fetchDashboards,
  fetchTileData,
  formatTileValue,
  initialResultsState,
  noDataReason,
  normalizeDashboardName,
  partialLine,
  reconciledLine,
  reaskTiles,
  resultsReducer,
  rowComparisonText,
  saveDraftFor,
  sourceLine,
  tileHasNoData,
  tileQueriesFor,
  updateDashboard,
  type DashboardTile,
  type Grouping,
  type LayoutItem,
  type Measure,
  type Period,
  type ResultsAction,
  type ResultsState,
  type TileData,
  type TileDataAnswer,
  type TileFilters,
  type TileQueryItem,
  type TileRequest,
} from '../../lib/tiles';
import { PHONE_BREAKPOINT } from '../ui/tokens';
import { Button, cx, EmptyState, LoadingCard, Tag } from '../ui/primitives';

const LazyDraggableGrid = lazy(() => import('./DraggableGrid'));
const LazyTrendChart = lazy(() => import('./TrendChart'));

// F88's add-tile slot (docs/CONTRACT.md section 5): F89's Add tile window joins
// the open arrange draft through on_add and closes through on_close.
export type AddTileSlotProps = {
  dashboard_name: string;
  on_close: () => void;
  on_add: (request: TileRequest) => void;
  filters?: TileFilters;
};

export type ResultsScreenProps = {
  // Stand-ins for rendering without a network call; when omitted the screen
  // loads GET /api/dashboards and asks F71 for every tile.
  dashboards?: ResultsState['dashboards'];
  tile_data?: Record<string, TileData>;
  initial_state?: Partial<ResultsState>;
  phone?: boolean;
  add_tile?: (props: AddTileSlotProps) => React.ReactNode;
  ask_tiles?: (queries: TileQueryItem[]) => Promise<TileDataAnswer[]>;
};

const RESULTS_CSS = `
.fs-results { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; width: 100%; }
.fs-results-top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; }
.fs-results-title { margin: 0; font-size: var(--fs-text-title); font-weight: 600; color: var(--fs-ink); }
.fs-results-select { min-height: var(--fs-row); max-width: 100%; min-width: 0; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); padding: 0 var(--fs-space-sm); }
.fs-results-right { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); margin-left: auto; min-width: 0; }
.fs-results-seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-results-seg-btn { min-height: 28px; padding: 0 var(--fs-space-sm); border-radius: 6px; color: var(--fs-ink-muted); font-size: var(--fs-text-label); border: 1px solid var(--fs-panel-raised); }
.fs-results-seg-btn-on { background-color: var(--fs-accent); color: var(--fs-accent-ink); border-color: var(--fs-accent); font-weight: 700; }
.fs-results-range { font-size: var(--fs-text-label); color: var(--fs-ink-muted); white-space: nowrap; }
.fs-results-panel { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--fs-space-sm); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-results-field { display: flex; flex-direction: column; gap: 2px; flex: 1 1 140px; min-width: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-results-input { width: 100%; min-width: 0; min-height: var(--fs-row); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); padding: 0 var(--fs-space-sm); }
.fs-results-error { margin: 0; flex-basis: 100%; font-size: var(--fs-text-label); color: var(--fs-danger); }
.fs-results-tiles { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); grid-auto-rows: minmax(64px, auto); gap: var(--fs-space-sm); min-width: 0; }
.fs-results-tiles-arranging { padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-image: radial-gradient(var(--fs-line) 1px, transparent 1px); background-size: 14px 14px; }
.fs-results-grid { min-width: 0; }
.fs-results-grid[data-arrange="true"] { padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-image: radial-gradient(var(--fs-line) 1px, transparent 1px); background-size: 14px 14px; }
.fs-results-rgl { min-height: 320px; }
.fs-results-tile-wrap { min-width: 0; display: flex; }
.fs-results-tile { flex: 1 1 auto; position: relative; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); overflow: hidden; }
.fs-results-tile-arranging { border-style: dashed; }
.fs-tile-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--fs-space-xs); min-width: 0; }
.fs-tile-handle { cursor: grab; user-select: none; }
.fs-tile-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; min-width: 0; }
.fs-tile-sub { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-tile-figure { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-tile-number { font-size: 24px; line-height: 1.2; font-weight: 700; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-tile-change { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-tile-rows { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-tile-row { display: flex; justify-content: space-between; align-items: baseline; gap: var(--fs-space-sm); min-width: 0; font-size: var(--fs-text-body); }
.fs-tile-row-label { color: var(--fs-ink); overflow-wrap: anywhere; min-width: 0; }
.fs-tile-row-value { color: var(--fs-ink); font-weight: 600; text-align: right; overflow-wrap: anywhere; }
.fs-tile-row-was { font-weight: 400; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-tile-foot { margin-top: auto; display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-tile-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--fs-space-xs); text-align: center; padding: var(--fs-space-md) 0; min-height: 72px; color: var(--fs-ink-muted); }
.fs-tile-empty-title { margin: 0; color: var(--fs-ink); font-weight: 600; }
.fs-tile-empty-reason { margin: 0; }
.fs-tile-menu { position: relative; flex: none; }
.fs-tile-menu-panel { position: absolute; right: 0; top: 100%; z-index: 20; margin-top: var(--fs-space-xs); min-width: 170px; display: flex; flex-direction: column; gap: 2px; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-tile-menu-item { display: block; width: 100%; text-align: left; padding: var(--fs-space-xs) var(--fs-space-sm); border-radius: 6px; color: var(--fs-ink); font-size: var(--fs-text-body); }
.fs-tile-menu-item:hover { background-color: var(--fs-panel); }
.fs-tile-move { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); }
.fs-tile-edit { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-tile-edit-actions { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); }
.fs-results-chart { min-width: 0; width: 100%; overflow: hidden; }
.fs-results-chart .recharts-wrapper { width: 100% !important; max-width: 100%; }
.fs-results-chart svg { max-width: 100%; height: auto; }
.fs-results-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-results-bar-right { display: flex; flex-wrap: wrap; gap: var(--fs-space-sm); margin-left: auto; }
.fs-results-slot { min-width: 0; }
@media (max-width: 767px) {
  .fs-results-title { flex-basis: 100%; }
  .fs-results-right { margin-left: 0; width: 100%; }
  .fs-results-tiles { grid-template-columns: minmax(0, 1fr); }
  .fs-results-tile-wrap { grid-column: 1 / -1 !important; grid-row: auto !important; }
  .fs-results-bar-right { margin-left: 0; width: 100%; justify-content: flex-end; }
}
`;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

function isDayPeriod(period: Period, days: number): boolean {
  return period.kind === 'days' && period.days === days;
}

export type TileCardProps = {
  tile: DashboardTile;
  data?: TileData;
  data_state: 'loading' | 'ready' | 'error';
  arrangement: boolean;
  phone: boolean;
  mounted: boolean;
  index: number;
  count: number;
  editing: boolean;
  edit_title: string;
  edit_measure: Measure;
  edit_grouping: Grouping;
  onMove: (direction: 'up' | 'down') => void;
  onRemove: () => void;
  onStartEdit: () => void;
  onEditTitle: (value: string) => void;
  onEditMeasure: (value: Measure) => void;
  onEditGrouping: (value: Grouping) => void;
  onApplyEdit: () => void;
  onCancelEdit: () => void;
};

function TileBody({
  tile,
  data,
  data_state,
  mounted,
}: {
  tile: DashboardTile;
  data?: TileData;
  data_state: 'loading' | 'ready' | 'error';
  mounted: boolean;
}) {
  if (!data) {
    if (data_state === 'loading') {
      return (
        <div className="fs-tile-empty">
          <span className="fs-tile-empty-title">Loading numbers</span>
        </div>
      );
    }
    const reason =
      data_state === 'error'
        ? 'The numbers could not be loaded right now.'
        : 'The numbers for this tile were not returned.';
    return (
      <div className="fs-tile-empty">
        <span className="fs-tile-empty-title">{NO_NUMBERS_YET}</span>
        <span className="fs-tile-empty-reason">{reason}</span>
      </div>
    );
  }

  const foot = (
    <div className="fs-tile-foot">
      <span>{sourceLine(data)}</span>
      <span>{reconciledLine(data)}</span>
      {partialLine(data) ? <Tag tone="amber">{partialLine(data)}</Tag> : null}
    </div>
  );

  if (tileHasNoData(data)) {
    return (
      <>
        <div className="fs-tile-empty">
          <span className="fs-tile-empty-title">{NO_NUMBERS_YET}</span>
          <span className="fs-tile-empty-reason">{noDataReason(data)}</span>
        </div>
        {foot}
      </>
    );
  }

  const wide = tile.grouping === 'day';
  const single = data.rows.length === 1;
  const numericCount = data.rows.filter((row) => typeof row.value === 'number').length;

  return (
    <>
      {wide && mounted && numericCount > 0 ? (
        <Suspense fallback={null}>
          <LazyTrendChart rows={data.rows} measure={tile.measure} />
        </Suspense>
      ) : null}
      {single && !wide ? (
        <div className="fs-tile-figure">
          {data.rows[0].row_label !== tile.title ? (
            <span className="fs-tile-sub">{data.rows[0].row_label}</span>
          ) : null}
          <span className="fs-tile-number">{formatTileValue(tile.measure, data.rows[0].value)}</span>
          <p className="fs-tile-change">
            {comparisonLine(tile.measure, data.rows[0].value, data.rows[0].comparison)}
          </p>
        </div>
      ) : (
        <ul className="fs-tile-rows" aria-label={`${tile.title} numbers`}>
          {data.rows.map((row) => {
            const was = rowComparisonText(tile.measure, row.comparison);
            return (
              <li key={row.row_key} className="fs-tile-row">
                <span className="fs-tile-row-label">{row.row_label}</span>
                <span className="fs-tile-row-value">
                  {formatTileValue(tile.measure, row.value)}
                  {was ? <span className="fs-tile-row-was"> ({was})</span> : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {foot}
    </>
  );
}

export function TileCard({
  tile,
  data,
  data_state,
  arrangement,
  phone,
  mounted,
  index,
  count,
  editing,
  edit_title,
  edit_measure,
  edit_grouping,
  onMove,
  onRemove,
  onStartEdit,
  onEditTitle,
  onEditMeasure,
  onEditGrouping,
  onApplyEdit,
  onCancelEdit,
}: TileCardProps) {
  return (
    <article
      className={cx('fs-results-tile', arrangement && 'fs-results-tile-arranging')}
      aria-label={tile.title}
      data-tile-id={tile.tile_id}
    >
      <div className={cx('fs-tile-head', arrangement && !phone && 'fs-tile-handle')}>
        <h2 className="fs-tile-title">{tile.title}</h2>
        {arrangement ? (
          <details className="fs-tile-menu">
            <summary className="fs-icon-btn" aria-label={`Tile options for ${tile.title}`} title="Tile options">
              <MoreHorizontal size={16} aria-hidden="true" />
            </summary>
            <div className="fs-tile-menu-panel" role="menu" aria-label={`Tile options for ${tile.title}`}>
              <button type="button" role="menuitem" className="fs-tile-menu-item" onClick={onStartEdit}>
                Change what it shows
              </button>
              <button type="button" role="menuitem" className="fs-tile-menu-item" onClick={onRemove}>
                Remove
              </button>
            </div>
          </details>
        ) : null}
      </div>

      {arrangement && phone ? (
        <div className="fs-tile-move">
          <Button
            variant="ghost"
            onClick={() => onMove('up')}
            disabled={index === 0}
            aria-label={`Move ${tile.title} up`}
          >
            <ChevronUp size={14} aria-hidden="true" />
            Move up
          </Button>
          <Button
            variant="ghost"
            onClick={() => onMove('down')}
            disabled={index === count - 1}
            aria-label={`Move ${tile.title} down`}
          >
            <ChevronDown size={14} aria-hidden="true" />
            Move down
          </Button>
        </div>
      ) : null}

      {editing ? (
        <div className="fs-tile-edit">
          <label className="fs-results-field">
            Title
            <input
              className="fs-results-input"
              value={edit_title}
              maxLength={300}
              onChange={(event) => onEditTitle(event.target.value)}
            />
          </label>
          <label className="fs-results-field">
            Measure
            <select
              className="fs-results-input"
              value={edit_measure}
              onChange={(event) => onEditMeasure(event.target.value as Measure)}
            >
              {(Object.keys(MEASURE_LABELS) as Measure[]).map((measure) => (
                <option key={measure} value={measure}>
                  {MEASURE_LABELS[measure]}
                </option>
              ))}
            </select>
          </label>
          <label className="fs-results-field">
            Grouping
            <select
              className="fs-results-input"
              value={edit_grouping}
              onChange={(event) => onEditGrouping(event.target.value as Grouping)}
            >
              {(Object.keys(GROUPING_LABELS) as Grouping[]).map((grouping) => (
                <option key={grouping} value={grouping}>
                  {GROUPING_LABELS[grouping]}
                </option>
              ))}
            </select>
          </label>
          <div className="fs-tile-edit-actions">
            <Button variant="primary" onClick={onApplyEdit}>
              Apply
            </Button>
            <Button variant="ghost" onClick={onCancelEdit}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      <TileBody tile={tile} data={data} data_state={data_state} mounted={mounted} />
    </article>
  );
}

export function ResultsScreen({
  dashboards: dashboardsProp,
  tile_data,
  initial_state,
  phone: phoneProp,
  add_tile,
  ask_tiles,
}: ResultsScreenProps) {
  const [state, dispatch] = useReducer(
    resultsReducer,
    undefined,
    () =>
      initialResultsState({
        dashboards: dashboardsProp ?? [],
        active_id: initial_state?.active_id ?? null,
        period: initial_state?.period,
        filters: initial_state?.filters,
        mode: initial_state?.mode,
        draft: initial_state?.draft,
        dates_open: initial_state?.dates_open,
        filter_open: initial_state?.filter_open,
        add_tile_open: initial_state?.add_tile_open,
        saving: initial_state?.saving,
        error: initial_state?.error,
      }),
  );

  const [loaded, setLoaded] = useState(dashboardsProp !== undefined);
  const [loadError, setLoadError] = useState('');
  const [loadTick, setLoadTick] = useState(0);
  const [data, setData] = useState<Record<string, TileData>>(tile_data ?? {});
  const [dataState, setDataState] = useState<'loading' | 'ready' | 'error'>(tile_data !== undefined ? 'ready' : 'loading');
  const [mounted, setMounted] = useState(false);
  const [detectedPhone, setDetectedPhone] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editMeasure, setEditMeasure] = useState<Measure>('visitors');
  const [editGrouping, setEditGrouping] = useState<Grouping>('funnel');

  const [newNameOpen, setNewNameOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newError, setNewError] = useState('');
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState('');

  const [dateStart, setDateStart] = useState('');
  const [dateEnd, setDateEnd] = useState('');
  const [dateError, setDateError] = useState('');
  const [filterCampaign, setFilterCampaign] = useState('');
  const [filterSource, setFilterSource] = useState('');
  const [filterNetwork, setFilterNetwork] = useState('');
  const [filterError, setFilterError] = useState('');

  const askRef = useRef(ask_tiles ?? fetchTileData);
  askRef.current = ask_tiles ?? fetchTileData;

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (phoneProp !== undefined) return;
    const query = window.matchMedia(`(max-width: ${PHONE_BREAKPOINT - 1}px)`);
    const apply = () => setDetectedPhone(query.matches);
    apply();
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, [phoneProp]);

  const phone = phoneProp ?? detectedPhone;

  useEffect(() => {
    if (dashboardsProp !== undefined) return;
    let cancelled = false;
    setLoadError('');
    fetchDashboards()
      .then((rows) => {
        if (cancelled) return;
        dispatch({ type: 'loaded_dashboards', dashboards: rows });
        setLoaded(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(errorMessage(error, 'The dashboards could not be loaded right now.'));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadTick]);

  useEffect(() => {
    function onTileAdded(event: Event) {
      const detail = (event as CustomEvent<unknown>).detail;
      const parsed = tileRequestSchema.safeParse(detail);
      if (!parsed.success) return;
      dispatch({ type: 'draft_add', tile: parsed.data });
    }
    window.addEventListener(ADD_TILE_EVENT, onTileAdded);
    return () => window.removeEventListener(ADD_TILE_EVENT, onTileAdded);
  }, []);

  const active = activeDashboard(state);
  const tiles = activeTiles(state);
  const layoutItems = activeLayoutItems(state);
  const arrangement = state.mode === 'arrange' && state.draft !== null;
  const view = { period: state.period, filters: state.filters };
  const queries = tileQueriesFor(tiles, view);
  const queriesKey = JSON.stringify(queries);

  useEffect(() => {
    if (!loaded) return;
    if (queries.length === 0) {
      setData({});
      setDataState('ready');
      return;
    }
    let cancelled = false;
    setDataState('loading');
    reaskTiles(
      askRef.current,
      activeTiles(state),
      { period: state.period, filters: state.filters },
    )
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setDataState('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setData({});
        setDataState('error');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queriesKey, loaded]);

  useEffect(() => {
    if (state.mode === 'view') {
      setEditingId(null);
    }
  }, [state.mode]);

  useEffect(() => {
    setEditingId(null);
    setRenameOpen(false);
  }, [state.active_id]);

  useEffect(() => {
    if (!state.dates_open) return;
    if (state.period.kind === 'range') {
      setDateStart(state.period.start);
      setDateEnd(state.period.end);
    } else {
      setDateStart('');
      setDateEnd('');
    }
    setDateError('');
  }, [state.dates_open]);

  useEffect(() => {
    if (!state.filter_open) return;
    setFilterCampaign(state.filters.campaign_id ?? '');
    setFilterSource(state.filters.source ?? '');
    setFilterNetwork(state.filters.ad_network ?? '');
    setFilterError('');
  }, [state.filter_open]);

  const layoutById = new Map<string, LayoutItem>(layoutItems.map((item) => [item.i, item]));
  const savedMain = state.dashboards.some((item) => item.dashboard_name === DEFAULT_DASHBOARD_NAME);
  const dashboardValue = active.id ?? '__main__';
  const activeFilterCount = [state.filters.campaign_id, state.filters.source, state.filters.ad_network].filter(
    (value) => value !== null,
  ).length;

  function retryLoad() {
    setLoadError('');
    setLoadTick((tick) => tick + 1);
  }

  function onSelectDashboard(value: string) {
    setNewError('');
    setRenameError('');
    if (value === '__new__') {
      setNewNameOpen(true);
      setRenameOpen(false);
      setNewName('');
      return;
    }
    if (value === '__main__') {
      dispatch({ type: 'select_dashboard', id: null });
      setRenameOpen(false);
      return;
    }
    dispatch({ type: 'select_dashboard', id: value });
    setRenameOpen(false);
  }

  async function submitNewDashboard(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = normalizeDashboardName(newName);
    if (name === null) {
      setNewError('A dashboard name needs 1 to 120 characters.');
      return;
    }
    try {
      const row = await createDashboard({ dashboard_name: name });
      dispatch({ type: 'dashboard_created', dashboard: row });
      setNewNameOpen(false);
      setNewName('');
      setNewError('');
    } catch (error) {
      setNewError(errorMessage(error, 'The dashboard could not be created.'));
    }
  }

  async function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = normalizeDashboardName(renameValue);
    if (name === null) {
      setRenameError('A dashboard name needs 1 to 120 characters.');
      return;
    }
    try {
      const row =
        active.id === null
          ? await createDashboard({ dashboard_name: name, layout: active.layout, tiles: active.tiles })
          : await updateDashboard(active.id, { dashboard_name: name });
      dispatch({ type: 'dashboard_renamed', dashboard: row });
      setRenameOpen(false);
      setRenameError('');
    } catch (error) {
      setRenameError(errorMessage(error, 'The dashboard could not be renamed.'));
    }
  }

  async function saveDraft() {
    const payload = saveDraftFor(state);
    if (!payload) return;
    dispatch({ type: 'save_started' });
    try {
      const row = payload.create
        ? await createDashboard(payload.body)
        : await updateDashboard(payload.id as string, payload.body);
      dispatch({ type: 'save_succeeded', dashboard: row });
    } catch (error) {
      dispatch({ type: 'save_failed', message: errorMessage(error, 'The dashboard could not be saved.') });
    }
  }

  function applyDates() {
    if (!dateSchema.safeParse(dateStart).success || !dateSchema.safeParse(dateEnd).success) {
      setDateError('Choose both dates.');
      return;
    }
    if (dateStart > dateEnd) {
      setDateError('The start date must be on or before the end date.');
      return;
    }
    setDateError('');
    dispatch({ type: 'set_period', period: { kind: 'range', start: dateStart, end: dateEnd } });
  }

  function applyFilters() {
    const campaign = filterCampaign.trim();
    if (campaign.length > 0 && !idSchema.safeParse(campaign).success) {
      setFilterError('The campaign id is not valid.');
      return;
    }
    const source = filterSource.trim();
    const adNetwork = filterNetwork.trim();
    if (source.length > 300 || adNetwork.length > 300) {
      setFilterError('A filter line is too long.');
      return;
    }
    const parsed = tileFiltersSchema.safeParse({
      campaign_id: campaign.length > 0 ? campaign : null,
      source: source.length > 0 ? source : null,
      ad_network: adNetwork.length > 0 ? adNetwork : null,
    });
    if (!parsed.success) {
      setFilterError('The filter is not valid.');
      return;
    }
    setFilterError('');
    dispatch({ type: 'set_filters', filters: parsed.data });
  }

  function clearFilters() {
    setFilterCampaign('');
    setFilterSource('');
    setFilterNetwork('');
    setFilterError('');
    dispatch({ type: 'set_filters', filters: { ...DEFAULT_FILTERS } });
  }

  function startEdit(tile: DashboardTile) {
    setEditingId(tile.tile_id);
    setEditTitle(tile.title);
    setEditMeasure(tile.measure);
    setEditGrouping(tile.grouping);
  }

  function applyEdit(tile: DashboardTile) {
    dispatch({
      type: 'draft_change',
      tile_id: tile.tile_id,
      patch: { title: editTitle, measure: editMeasure, grouping: editGrouping },
    });
    setEditingId(null);
  }

  const tileNodes = tiles.map((tile, index) => {
    const item = layoutById.get(tile.tile_id);
    const style: CSSProperties =
      !phone && item ? { gridColumn: `${item.x + 1} / span ${item.w}`, gridRow: `${item.y + 1} / span ${item.h}` } : {};
    return (
      <div key={tile.tile_id} className="fs-results-tile-wrap" style={style} data-tile-wrap={tile.tile_id}>
        <TileCard
          tile={tile}
          data={data[tile.tile_id]}
          data_state={dataState}
          arrangement={arrangement}
          phone={phone}
          mounted={mounted}
          index={index}
          count={tiles.length}
          editing={editingId === tile.tile_id}
          edit_title={editTitle}
          edit_measure={editMeasure}
          edit_grouping={editGrouping}
          onMove={(direction) => dispatch({ type: 'draft_move', tile_id: tile.tile_id, direction })}
          onRemove={() => dispatch({ type: 'draft_remove', tile_id: tile.tile_id })}
          onStartEdit={() => startEdit(tile)}
          onEditTitle={setEditTitle}
          onEditMeasure={setEditMeasure}
          onEditGrouping={setEditGrouping}
          onApplyEdit={() => applyEdit(tile)}
          onCancelEdit={() => setEditingId(null)}
        />
      </div>
    );
  });

  const grid =
    tiles.length === 0 && !arrangement ? (
      <EmptyState title="No tiles yet" description="Choose Arrange and Add tile." />
    ) : arrangement && !phone && mounted ? (
      <Suspense fallback={<div className="fs-results-tiles fs-results-tiles-arranging">{tileNodes}</div>}>
        <LazyDraggableGrid
          layout={layoutItems}
          onLayoutChange={(items) => dispatch({ type: 'draft_layout', items })}
        >
          {tileNodes}
        </LazyDraggableGrid>
      </Suspense>
    ) : (
      <div className={cx('fs-results-tiles', arrangement && 'fs-results-tiles-arranging')}>{tileNodes}</div>
    );

  return (
    <div className="fs-results" data-screen="results">
      <style>{RESULTS_CSS}</style>

      <div className="fs-results-top">
        <h1 className="fs-results-title">Results</h1>
        <select
          className="fs-results-select"
          aria-label="Dashboard"
          value={dashboardValue}
          onChange={(event) => onSelectDashboard(event.target.value)}
        >
          {!savedMain ? <option value="__main__">{DEFAULT_DASHBOARD_NAME}</option> : null}
          {state.dashboards.map((item) => (
            <option key={item.id ?? item.dashboard_name} value={item.id ?? '__main__'}>
              {item.dashboard_name}
            </option>
          ))}
          <option value="__new__">New dashboard</option>
        </select>

        <Button
          onClick={() => dispatch({ type: 'enter_arrange' })}
          disabled={!loaded || arrangement}
          aria-pressed={arrangement}
        >
          <LayoutGrid size={14} aria-hidden="true" />
          Arrange
        </Button>

        {loaded && !arrangement ? (
          <Button
            variant="ghost"
            onClick={() => {
              setRenameValue(active.dashboard_name);
              setRenameError('');
              setRenameOpen(true);
              setNewNameOpen(false);
            }}
          >
            Rename
          </Button>
        ) : null}

        <div className="fs-results-right">
          <Button
            aria-expanded={state.filter_open}
            onClick={() => dispatch({ type: 'toggle_filter' })}
          >
            <FilterIcon size={14} aria-hidden="true" />
            {activeFilterCount > 0 ? `Filter (${activeFilterCount})` : 'Filter'}
          </Button>

          <div className="fs-results-seg" role="group" aria-label="Period">
            {PERIOD_CHOICES.map((choice) => {
              const on = isDayPeriod(state.period, choice.days);
              return (
                <button
                  key={choice.days}
                  type="button"
                  className={cx('fs-results-seg-btn', on && 'fs-results-seg-btn-on')}
                  aria-pressed={on}
                  onClick={() => dispatch({ type: 'set_period', period: { kind: 'days', days: choice.days } })}
                >
                  {choice.label}
                </button>
              );
            })}
          </div>

          <Button
            aria-expanded={state.dates_open}
            aria-pressed={state.period.kind === 'range'}
            onClick={() => dispatch({ type: 'toggle_dates' })}
          >
            <CalendarDays size={14} aria-hidden="true" />
            Dates
          </Button>
          {state.period.kind === 'range' ? (
            <span className="fs-results-range">
              Dates: {state.period.start} to {state.period.end}
            </span>
          ) : null}
        </div>
      </div>

      {newNameOpen ? (
        <form className="fs-results-panel" aria-label="New dashboard" onSubmit={submitNewDashboard}>
          <label className="fs-results-field">
            New dashboard name
            <input
              className="fs-results-input"
              value={newName}
              maxLength={120}
              onChange={(event) => setNewName(event.target.value)}
            />
          </label>
          <Button type="submit" variant="primary">
            Add
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setNewNameOpen(false);
              setNewError('');
            }}
          >
            Cancel
          </Button>
          {newError ? (
            <p role="alert" className="fs-results-error">
              {newError}
            </p>
          ) : null}
        </form>
      ) : null}

      {renameOpen ? (
        <form className="fs-results-panel" aria-label="Rename dashboard" onSubmit={submitRename}>
          <label className="fs-results-field">
            Dashboard name
            <input
              className="fs-results-input"
              value={renameValue}
              maxLength={120}
              onChange={(event) => setRenameValue(event.target.value)}
            />
          </label>
          <Button type="submit" variant="primary">
            Save
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setRenameOpen(false);
              setRenameError('');
            }}
          >
            Cancel
          </Button>
          {renameError ? (
            <p role="alert" className="fs-results-error">
              {renameError}
            </p>
          ) : null}
        </form>
      ) : null}

      {state.filter_open ? (
        <div className="fs-results-panel" role="group" aria-label="Filter">
          <label className="fs-results-field">
            Campaign
            <input
              className="fs-results-input"
              value={filterCampaign}
              maxLength={128}
              placeholder="Campaign id"
              onChange={(event) => setFilterCampaign(event.target.value)}
            />
          </label>
          <label className="fs-results-field">
            Source
            <input
              className="fs-results-input"
              value={filterSource}
              maxLength={300}
              placeholder="Source"
              onChange={(event) => setFilterSource(event.target.value)}
            />
          </label>
          <label className="fs-results-field">
            Ad network
            <input
              className="fs-results-input"
              value={filterNetwork}
              maxLength={300}
              placeholder="Ad network"
              onChange={(event) => setFilterNetwork(event.target.value)}
            />
          </label>
          <Button variant="primary" onClick={applyFilters}>
            Apply
          </Button>
          <Button variant="ghost" onClick={clearFilters}>
            Clear
          </Button>
          {filterError ? (
            <p role="alert" className="fs-results-error">
              {filterError}
            </p>
          ) : null}
        </div>
      ) : null}

      {state.dates_open ? (
        <div className="fs-results-panel" role="group" aria-label="Dates">
          <label className="fs-results-field">
            Start date
            <input
              className="fs-results-input"
              type="date"
              value={dateStart}
              onChange={(event) => setDateStart(event.target.value)}
            />
          </label>
          <label className="fs-results-field">
            End date
            <input
              className="fs-results-input"
              type="date"
              value={dateEnd}
              onChange={(event) => setDateEnd(event.target.value)}
            />
          </label>
          <Button variant="primary" onClick={applyDates}>
            Apply
          </Button>
          {dateError ? (
            <p role="alert" className="fs-results-error">
              {dateError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div id="fs-slot-add-tile" data-slot="add-tile" className="fs-results-slot">
        {add_tile && state.add_tile_open
          ? add_tile({
              dashboard_name: active.dashboard_name,
              on_close: () => dispatch({ type: 'close_add_tile' }),
              on_add: (request) => dispatch({ type: 'draft_add', tile: request }),
              filters: state.filters,
            })
          : null}
      </div>

      {loadError ? (
        <EmptyState
          title="The dashboards could not be loaded right now."
          description={loadError}
          action={<Button onClick={retryLoad}>Try again</Button>}
        />
      ) : !loaded ? (
        <LoadingCard label="Loading your results" lines={4} />
      ) : !arrangement && dataState === 'loading' && Object.keys(data).length === 0 ? (
        <LoadingCard label="Loading numbers" lines={4} />
      ) : (
        <>
          {grid}
          {arrangement ? (
            <div className="fs-results-bar" data-arrange-bar="true">
              <Button onClick={() => dispatch({ type: 'open_add_tile' })} disabled={state.saving}>
                <Plus size={14} aria-hidden="true" />
                Add tile
              </Button>
              <Button
                variant="ghost"
                onClick={() => dispatch({ type: 'draft_reset' })}
                disabled={state.saving}
              >
                Reset
              </Button>
              <span className="fs-tile-sub" role="status">
                {NOT_SAVED_YET}
              </span>
              {state.error ? (
                <p role="alert" className="fs-results-error">
                  {state.error}
                </p>
              ) : null}
              <div className="fs-results-bar-right">
                <Button
                  variant="ghost"
                  onClick={() => dispatch({ type: 'cancel_arrange' })}
                  disabled={state.saving}
                >
                  Cancel
                </Button>
                <Button variant="primary" onClick={() => void saveDraft()} disabled={state.saving}>
                  {state.saving ? 'Saving' : 'Save'}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export default ResultsScreen;
