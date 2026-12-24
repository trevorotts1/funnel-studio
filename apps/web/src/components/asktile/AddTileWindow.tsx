'use client';

import * as React from 'react';
import { useEffect, useId, useReducer, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { Button, LoadingCard, Tabs } from '../ui/primitives';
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
  defaultTitle,
  describeTileRequest,
  filtersLabel,
  initialAddTileState,
  periodFromSelectValue,
  periodLabel,
  periodSelectValue,
  prepareAgentAnswer,
  prepareTile,
  tileRequestSignature,
  tileToAdd,
  tileValueText,
  type AddedTile,
  type AddTileRefusal,
  type AddTileState,
  type CatalogueDraft,
  type Grouping,
  type Measure,
  type SendWords,
  type TileCommandRunner,
  type TileData,
  type TileFilters,
  type TilePeriod,
  type TileRequest,
} from '../../lib/tile-request';

export type AddTileWindowProps = {
  // F88's add-tile slot gives the dashboard an added tile joins.
  dashboard_name: string;
  open?: boolean;
  onClose?: () => void;
  // "Add" places the tile on the Results screen's grid in Arrange mode; F88
  // saves it only on its own Save.
  onAdd?: (tile: AddedTile) => void;
  // F95's engine dispatcher: answers F71's tile.request and tile.data.
  run_command?: TileCommandRunner;
  // F75's docked conversation message path: sends the owner's words with the
  // dashboard's name; the tile_request card comes back through incoming_request.
  send_words?: SendWords;
  incoming_request?: unknown;
  chat_id?: string | null;
  // The Results screen's current filter, carried into the tile request.
  filters?: Partial<TileFilters>;
  initial_state?: Partial<AddTileState>;
};

export const ADD_TILE_CSS = `
.fs-addtile { max-width: min(640px, calc(100vw - 2 * var(--fs-space-lg))); width: 100%; min-width: 0; }
.fs-addtile-head { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-addtile-form { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-addtile-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--fs-space-sm); min-width: 0; }
.fs-addtile-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.fs-addtile-label { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-addtile-input, .fs-addtile-select, .fs-addtile-textarea { width: 100%; min-width: 0; padding: 0 var(--fs-space-sm); min-height: var(--fs-row); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); }
.fs-addtile-textarea { padding: var(--fs-space-sm); min-height: 64px; resize: vertical; line-height: var(--fs-line-height); }
.fs-addtile-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; }
.fs-addtile-meta { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-addtile-hint { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-addtile-preview { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-addtile-preview-title { margin: 0; font-size: var(--fs-text-body); font-weight: 700; overflow-wrap: anywhere; }
.fs-addtile-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; min-width: 0; }
.fs-addtile-row { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--fs-space-xs); padding: 6px 0; border-bottom: 1px solid var(--fs-line); min-width: 0; }
.fs-addtile-row:last-child { border-bottom: 0; }
.fs-addtile-row-label { min-width: 0; overflow-wrap: anywhere; }
.fs-addtile-value { font-weight: 700; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-addtile-compare { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-addtile-refusal { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-md); border: 1px solid var(--fs-danger); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-addtile-refusal-title { margin: 0; font-weight: 700; overflow-wrap: anywhere; }
.fs-addtile-available { margin: 0; padding-left: var(--fs-space-lg); font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
@media (max-width: 767px) {
  .fs-addtile-grid { grid-template-columns: minmax(0, 1fr); }
  .fs-addtile { max-width: 100%; }
  .fs-addtile-row { flex-direction: column; align-items: flex-start; }
}
`;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.hasAttribute('disabled') && element.getClientRects().length > 0,
  );
}

function PreviewPanel({ request, data }: { request: TileRequest; data: TileData }) {
  return (
    <section className="fs-addtile-preview" aria-label="Tile preview" data-tile-preview>
      <h3 className="fs-addtile-preview-title">{request.title}</h3>
      <p className="fs-addtile-meta">{describeTileRequest(request)}</p>
      <p className="fs-addtile-meta">Measure: {MEASURE_LABELS[request.measure]}</p>
      <p className="fs-addtile-meta">Grouping: {GROUPING_LABELS[request.grouping]}</p>
      <p className="fs-addtile-meta">Period: {periodLabel(request.period)}</p>
      <p className="fs-addtile-meta">Filters: {filtersLabel(request.filters)}</p>
      {data.rows.length > 0 ? (
        <ul className="fs-addtile-rows">
          {data.rows.map((row) => (
            <li key={row.row_key} className="fs-addtile-row" data-row-key={row.row_key}>
              <span className="fs-addtile-row-label">{row.row_label}</span>
              <span>
                <span className="fs-addtile-value">{tileValueText(row.value)}</span>
                {' · '}
                <span className="fs-addtile-compare">Previous period: {tileValueText(row.comparison)}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="fs-addtile-meta">
          No numbers yet{data.no_data_reason ? `: ${data.no_data_reason}` : '.'}
        </p>
      )}
      {data.partial ? (
        <p className="fs-addtile-meta">Partial period: the ledger does not cover the whole period.</p>
      ) : null}
      <p className="fs-addtile-meta">Source: {data.source}</p>
      <p className="fs-addtile-meta">
        Last reconciled: {data.last_reconciled_at ?? 'Not reconciled yet'}
      </p>
    </section>
  );
}

function RefusalPanel({ refusal }: { refusal: AddTileRefusal }) {
  return (
    <section className="fs-addtile-refusal" role="alert" aria-label="Request refused" data-tile-refusal>
      <p className="fs-addtile-refusal-title">That request was refused.</p>
      <p className="fs-addtile-meta">{refusal.message}</p>
      <p className="fs-addtile-meta">{NOTHING_ADDED_LINE}</p>
      <p className="fs-addtile-meta">{AVAILABLE_HEADING}</p>
      <ul className="fs-addtile-available">
        {availableLines(refusal.available).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}

export function AddTileWindow({
  dashboard_name,
  open = true,
  onClose,
  onAdd,
  run_command,
  send_words,
  incoming_request,
  chat_id = null,
  filters,
  initial_state,
}: AddTileWindowProps) {
  const titleId = useId();
  const baseId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const firstFieldRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const seenRequestRef = useRef<string | null>(null);
  const addedRef = useRef(false);
  const checkingRef = useRef(false);
  const runRef = useRef<TileCommandRunner | undefined>(run_command);
  runRef.current = run_command;

  const [state, dispatch] = useReducer(addTileReducer, undefined, () =>
    initialAddTileState(initial_state, filters),
  );
  const [dismissed, setDismissed] = useState(false);

  const visible = open && !dismissed;
  const busy = state.status === 'checking';

  const closeRef = useRef<() => void>(() => {});
  closeRef.current = () => {
    setDismissed(true);
    onClose?.();
  };

  useEffect(() => {
    if (!open) setDismissed(false);
  }, [open]);

  // Focus stays inside the window while open, Escape closes it, and closing
  // returns focus to the control that opened it.
  useEffect(() => {
    if (!visible) return;
    const dialog = dialogRef.current;
    const active =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    openerRef.current = active;
    const first = firstFieldRef.current ?? (dialog ? focusableIn(dialog)[0] : null);
    first?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialog) return;
      const items = focusableIn(dialog);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const current =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? items.indexOf(document.activeElement)
          : -1;
      let next: number;
      if (event.shiftKey) next = current <= 0 ? items.length - 1 : current - 1;
      else next = current === -1 || current === items.length - 1 ? 0 : current + 1;
      event.preventDefault();
      items[next]?.focus();
    };
    if (typeof document !== 'undefined') document.addEventListener('keydown', onKeyDown, true);
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('keydown', onKeyDown, true);
      const target = openerRef.current;
      openerRef.current = null;
      if (target && typeof target.focus === 'function') target.focus();
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    seenRequestRef.current = null;
    addedRef.current = false;
  }, [visible]);

  // The agent's answer arrives as a tile_request card; it still goes through
  // F71's tile.request and tile.data before the preview and Add are enabled.
  useEffect(() => {
    if (!visible || incoming_request === undefined || incoming_request === null) return;
    const signature = agentAnswerSignature(incoming_request);
    if (seenRequestRef.current === signature) return;
    seenRequestRef.current = signature;
    addedRef.current = false;
    dispatch({ type: 'checking' });
    let cancelled = false;
    void prepareAgentAnswer(runRef.current, incoming_request).then((result) => {
      if (cancelled) return;
      if (result.ok) dispatch({ type: 'preview_ready', request: result.request, data: result.data });
      else dispatch({ type: 'refused', refusal: result.refusal });
    });
    return () => {
      cancelled = true;
    };
  }, [visible, incoming_request]);

  function updateDraft(patch: Partial<CatalogueDraft>) {
    addedRef.current = false;
    dispatch({ type: 'set_draft', draft: patch });
  }

  async function submitCatalogue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checkingRef.current) return;
    checkingRef.current = true;
    seenRequestRef.current = null;
    addedRef.current = false;
    dispatch({ type: 'checking' });
    try {
      const built = buildCatalogueRequest(state.draft);
      if (!built.ok) {
        dispatch({ type: 'refused', refusal: built.refusal });
        return;
      }
      const result = await prepareTile(run_command, built.request);
      if (result.ok) {
        seenRequestRef.current = tileRequestSignature(result.request);
        dispatch({ type: 'preview_ready', request: result.request, data: result.data });
      } else {
        dispatch({ type: 'refused', refusal: result.refusal });
      }
    } finally {
      checkingRef.current = false;
    }
  }

  async function submitWords(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checkingRef.current) return;
    if (state.words.trim().length === 0) return;
    checkingRef.current = true;
    seenRequestRef.current = null;
    addedRef.current = false;
    dispatch({ type: 'checking' });
    try {
      const outcome = await askAgentForTile(
        { sendWords: send_words, runCommand: run_command, chat_id },
        { dashboard_name, sentence: state.words },
      );
      if (!outcome.ok) {
        dispatch({ type: 'refused', refusal: outcome.refusal });
      } else if (outcome.waiting) {
        dispatch({ type: 'waiting', notice: WAITING_FOR_AGENT_LINE });
      } else {
        seenRequestRef.current = tileRequestSignature(outcome.request);
        dispatch({ type: 'preview_ready', request: outcome.request, data: outcome.data });
      }
    } finally {
      checkingRef.current = false;
    }
  }

  function handleAdd() {
    if (addedRef.current) return;
    const tile = tileToAdd(state);
    if (!tile) return;
    addedRef.current = true;
    dispatch({ type: 'added' });
    onAdd?.(tile);
    closeRef.current();
  }

  if (!visible) return null;

  const canAdd = canAddTile(state);
  const preview =
    state.status === 'preview' && state.request !== null && state.data !== null
      ? { request: state.request, data: state.data }
      : null;
  const period = state.draft.period;

  return (
    <div className="fs-window-overlay">
      <style>{ADD_TILE_CSS}</style>
      <section
        ref={dialogRef}
        className="fs-window fs-addtile"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-component="add-tile-window"
        data-dashboard-name={dashboard_name}
      >
        <header className="fs-window-head">
          <div className="fs-addtile-head">
            <h2 id={titleId} className="fs-window-title">
              {ADD_TILE_WINDOW_TITLE}
            </h2>
            <p className="fs-addtile-meta">For the &quot;{dashboard_name}&quot; dashboard</p>
          </div>
          <button
            type="button"
            className="fs-icon-btn"
            aria-label="Close add tile window"
            onClick={() => closeRef.current()}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div
          className="fs-window-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--fs-space-md)', minWidth: 0 }}
        >
          <Tabs
            label="Ways to add a tile"
            tabs={[
              { id: 'catalogue', label: CATALOGUE_TAB_LABEL },
              { id: 'words', label: WORDS_TAB_LABEL },
            ]}
            active={state.mode}
            onChange={(id) => {
              if (id !== 'catalogue' && id !== 'words') return;
              dispatch({ type: 'set_mode', mode: id });
            }}
          />

          {state.mode === 'catalogue' ? (
            <form className="fs-addtile-form" onSubmit={submitCatalogue} noValidate>
              <label className="fs-addtile-field" htmlFor={`${baseId}-title`}>
                <span className="fs-addtile-label">Tile title</span>
                <input
                  ref={(element) => {
                    firstFieldRef.current = element;
                  }}
                  id={`${baseId}-title`}
                  className="fs-addtile-input"
                  type="text"
                  maxLength={300}
                  value={state.draft.title}
                  placeholder={defaultTitle(state.draft.measure, state.draft.grouping)}
                  onChange={(event: ChangeEvent<HTMLInputElement>) =>
                    updateDraft({ title: event.target.value })
                  }
                />
              </label>
              <div className="fs-addtile-grid">
                <label className="fs-addtile-field" htmlFor={`${baseId}-measure`}>
                  <span className="fs-addtile-label">Measure</span>
                  <select
                    id={`${baseId}-measure`}
                    className="fs-addtile-select"
                    value={state.draft.measure}
                    onChange={(event) =>
                      updateDraft({ measure: event.target.value as Measure })
                    }
                  >
                    {MEASURE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="fs-addtile-field" htmlFor={`${baseId}-grouping`}>
                  <span className="fs-addtile-label">Grouping</span>
                  <select
                    id={`${baseId}-grouping`}
                    className="fs-addtile-select"
                    value={state.draft.grouping}
                    onChange={(event) =>
                      updateDraft({ grouping: event.target.value as Grouping })
                    }
                  >
                    {GROUPING_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="fs-addtile-field" htmlFor={`${baseId}-period`}>
                  <span className="fs-addtile-label">Period</span>
                  <select
                    id={`${baseId}-period`}
                    className="fs-addtile-select"
                    value={periodSelectValue(period)}
                    onChange={(event) =>
                      updateDraft({ period: periodFromSelectValue(event.target.value) })
                    }
                  >
                    {PERIOD_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {period.kind === 'range' ? (
                <div className="fs-addtile-grid">
                  <label className="fs-addtile-field" htmlFor={`${baseId}-start`}>
                    <span className="fs-addtile-label">Start date</span>
                    <input
                      id={`${baseId}-start`}
                      className="fs-addtile-input"
                      type="date"
                      value={period.start}
                      onChange={(event) =>
                        updateDraft({ period: { ...period, start: event.target.value } as TilePeriod })
                      }
                    />
                  </label>
                  <label className="fs-addtile-field" htmlFor={`${baseId}-end`}>
                    <span className="fs-addtile-label">End date</span>
                    <input
                      id={`${baseId}-end`}
                      className="fs-addtile-input"
                      type="date"
                      value={period.end}
                      onChange={(event) =>
                        updateDraft({ period: { ...period, end: event.target.value } as TilePeriod })
                      }
                    />
                  </label>
                </div>
              ) : null}
              <p className="fs-addtile-hint">
                The engine checks this request against its numbers catalogue and loads the real
                figures before a tile can be added.
              </p>
              <div className="fs-addtile-actions">
                <Button type="submit" variant="primary" disabled={busy}>
                  {CHECK_AND_PREVIEW_LABEL}
                </Button>
              </div>
            </form>
          ) : (
            <form className="fs-addtile-form" onSubmit={submitWords} noValidate>
              <label className="fs-addtile-field" htmlFor={`${baseId}-words`}>
                <span className="fs-addtile-label">Say what you want to see</span>
                <textarea
                  ref={(element) => {
                    firstFieldRef.current = element;
                  }}
                  id={`${baseId}-words`}
                  className="fs-addtile-textarea"
                  rows={2}
                  maxLength={300}
                  value={state.words}
                  placeholder="e.g. Sign-ups by audience for the last 7 days"
                  onChange={(event: ChangeEvent<HTMLTextAreaElement>) => {
                    addedRef.current = false;
                    dispatch({ type: 'set_words', words: event.target.value });
                  }}
                />
              </label>
              <p className="fs-addtile-hint">
                Your words go to your agent in the docked conversation with this dashboard&apos;s
                name. The engine checks the tile request before anything is added.
              </p>
              <div className="fs-addtile-actions">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={busy || state.words.trim().length === 0}
                >
                  {ASK_AGENT_LABEL}
                </Button>
              </div>
            </form>
          )}

          {state.status === 'checking' ? (
            <LoadingCard label="Checking the tile request and loading the numbers" lines={2} />
          ) : null}

          {state.status === 'waiting' ? (
            <p className="fs-addtile-meta" role="status">
              {state.notice ?? WAITING_FOR_AGENT_LINE}
            </p>
          ) : null}

          {state.status === 'refused' && state.refusal ? (
            <RefusalPanel refusal={state.refusal} />
          ) : null}

          {preview ? <PreviewPanel request={preview.request} data={preview.data} /> : null}
        </div>

        <footer className="fs-window-foot">
          <Button variant="ghost" onClick={() => closeRef.current()}>
            {CANCEL_LABEL}
          </Button>
          <Button variant="primary" disabled={!canAdd} onClick={handleAdd}>
            {ADD_TILE_LABEL}
          </Button>
        </footer>
      </section>
    </div>
  );
}

export default AddTileWindow;
