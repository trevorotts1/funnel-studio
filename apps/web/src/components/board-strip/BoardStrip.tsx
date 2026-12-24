'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import {
  BOARD_STRIP_UNCONNECTED_LINE,
  buildBoardStripModel,
  type BoardStripEvent,
  type BoardStripModel,
  type ResultExists,
} from '../../lib/board-strip';

// F113 — the board strip part that F65's frame mounts above the screen when a
// campaign is open (docs/CONTRACT.md section 5):
//   <BoardStrip campaign_run_id={runId} paired_board_url={pairedUrl} />
// It draws the campaign's stages in the board's own words, reads nothing but
// the stored step events it is given (events, a F105 live feed, or a loader),
// and writes nothing. With no paired Command Center it shows no link.

export type BoardStripFeedLike = {
  readonly events?: readonly unknown[];
  readonly status?: string;
  start?: () => Promise<void> | void;
  stop?: () => void;
  onEvents?: (listener: (added: readonly unknown[]) => void) => (() => void) | void;
  onStatus?: (listener: (status: string) => void) => (() => void) | void;
};

export type BoardStripProps = {
  campaign_run_id: string;
  paired_board_url?: string | null;
  events?: readonly unknown[];
  feed?: BoardStripFeedLike | null;
  load?: () => Promise<readonly unknown[]>;
  resultReachable?: ResultExists;
};

export const BOARD_STRIP_CSS = `
.fs-board-strip-part { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; max-width: 100%; padding: var(--fs-space-sm) var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-board-strip-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-board-strip-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-board-strip-link { display: inline-flex; align-items: center; min-height: var(--fs-row); font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-accent); text-decoration: underline; overflow-wrap: anywhere; }
.fs-board-strip-link:focus-visible { outline: 2px solid var(--fs-focus); outline-offset: 2px; }
.fs-board-strip-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-board-strip-message { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-board-strip-stages { list-style: none; margin: 0; padding: 0; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: var(--fs-space-sm); min-width: 0; width: 100%; }
.fs-board-strip-stage { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); overflow-wrap: anywhere; }
.fs-board-strip-stage[data-state="in_progress"] { border-color: var(--fs-accent); }
.fs-board-strip-stage-name { font-size: var(--fs-text-label); font-weight: 600; color: var(--fs-ink-muted); }
.fs-board-strip-state { font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-board-strip-detail { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
@media (max-width: 767px) {
  .fs-board-strip-part { padding: var(--fs-space-sm); }
  .fs-board-strip-head { flex-direction: column; align-items: flex-start; }
  .fs-board-strip-stages { grid-auto-flow: row; grid-auto-columns: minmax(0, 1fr); grid-template-columns: minmax(0, 1fr); }
  .fs-board-strip-stage { width: 100%; }
}
`;

export const BOARD_STRIP_POLL_MS = 10_000;

type Phase = 'idle' | 'loading' | 'ready' | 'error';

export function BoardStrip({
  campaign_run_id,
  paired_board_url = null,
  events,
  feed = null,
  load,
  resultReachable,
}: BoardStripProps) {
  const usingEvents = events !== undefined;
  const usingFeed = !usingEvents && feed !== null;
  const usingLoad = !usingEvents && !usingFeed && typeof load === 'function';

  const [feedEvents, setFeedEvents] = useState<readonly unknown[]>(() =>
    feed && Array.isArray(feed.events) ? [...feed.events] : [],
  );
  const [feedStatus, setFeedStatus] = useState<string>(() => (feed && typeof feed.status === 'string' ? feed.status : ''));
  const [loaded, setLoaded] = useState<readonly unknown[]>([]);
  const [phase, setPhase] = useState<Phase>(() => (usingLoad ? 'loading' : 'idle'));

  useEffect(() => {
    if (!usingLoad || !load) return;
    let active = true;
    setPhase('loading');
    const ask = () => {
      Promise.resolve()
        .then(() => load())
        .then((rows) => {
          if (!active) return;
          setLoaded(Array.isArray(rows) ? rows : []);
          setPhase('ready');
        })
        .catch(() => {
          // A strip already drawn keeps what it holds until the next ask.
          if (active) setPhase((current) => (current === 'ready' ? current : 'error'));
        });
    };
    ask();
    const timer = setInterval(ask, BOARD_STRIP_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [usingLoad, load]);

  useEffect(() => {
    if (!usingFeed || !feed) return;
    let active = true;
    const sync = () => {
      if (active) setFeedEvents(Array.isArray(feed.events) ? [...feed.events] : []);
    };
    sync();
    const offEvents = typeof feed.onEvents === 'function' ? feed.onEvents(() => sync()) : undefined;
    const offStatus =
      typeof feed.onStatus === 'function'
        ? feed.onStatus((next) => {
            if (active) setFeedStatus(typeof next === 'string' ? next : '');
          })
        : undefined;
    try {
      const started = feed.start?.();
      if (started && typeof (started as Promise<void>).catch === 'function') {
        (started as Promise<void>).catch(() => {});
      }
    } catch {
      // A feed that will not start leaves the strip with the events it holds.
    }
    return () => {
      active = false;
      if (typeof offEvents === 'function') offEvents();
      if (typeof offStatus === 'function') offStatus();
      try {
        feed.stop?.();
      } catch {
        // A feed already gone needs no stop.
      }
    };
  }, [usingFeed, feed]);

  const effectiveEvents: readonly unknown[] = usingEvents ? events : usingFeed ? feedEvents : loaded;
  const model: BoardStripModel = buildBoardStripModel(effectiveEvents, {
    campaign_run_id,
    paired_board_url,
    resultReachable,
  });
  const visibleStages = model.stages.filter((stage) => !stage.archived);
  const showLoading = usingLoad && phase === 'loading';
  const showError = usingLoad && phase === 'error';

  return (
    <section
      className="fs-board-strip-part"
      data-board-strip="true"
      data-campaign={campaign_run_id}
      data-board-connected={model.board_connected ? 'true' : 'false'}
      data-live-status={usingFeed && feedStatus ? feedStatus : undefined}
      aria-label="Campaign board"
    >
      <style>{BOARD_STRIP_CSS}</style>
      <header className="fs-board-strip-head">
        <h2 className="fs-board-strip-title">Campaign board</h2>
        {model.board_url ? (
          <a className="fs-board-strip-link" href={model.board_url} target="_blank" rel="noopener noreferrer">
            Open on the board
          </a>
        ) : (
          <p className="fs-board-strip-note">{BOARD_STRIP_UNCONNECTED_LINE}</p>
        )}
      </header>
      {showLoading ? (
        <p className="fs-board-strip-message" role="status">
          Loading the board strip...
        </p>
      ) : null}
      {showError ? (
        <p className="fs-board-strip-message" role="status">
          The board strip could not be loaded.
        </p>
      ) : null}
      {!showLoading && !showError && visibleStages.length === 0 ? (
        <p className="fs-board-strip-message">No stages yet.</p>
      ) : null}
      {visibleStages.length > 0 ? (
        <ol className="fs-board-strip-stages" role="list" aria-label="Stages">
          {visibleStages.map((stage) => (
            <li
              key={stage.stage}
              className="fs-board-strip-stage"
              data-stage={stage.stage}
              data-state={stage.state}
              data-archived={stage.archived ? 'true' : 'false'}
            >
              <span className="fs-board-strip-stage-name">{stage.title}</span>
              <span className="fs-board-strip-state">{stage.label}</span>
              {stage.detail ? <span className="fs-board-strip-detail">{stage.detail}</span> : null}
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

export default BoardStrip;

export type { BoardStripEvent };
