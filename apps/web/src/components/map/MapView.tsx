'use client';

import * as React from 'react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { Image as ImageIcon, Lock, Maximize2, Unlock, ZoomIn, ZoomOut } from 'lucide-react';
import {
  DEFAULT_VIEWPORT,
  MAP_EMPTY_TEXT,
  MAP_EMPTY_TITLE,
  MAP_LABELS,
  MAP_LOADING_LABEL,
  MAP_LOAD_ERROR,
  MAP_NO_BOXES_TITLE,
  MAP_LIST_EMPTY_CONNECTIONS,
  boxHref,
  checkMapPayload,
  connectionLines,
  fitView,
  initialMapView,
  keyboardMapAction,
  layoutMap,
  mapFromCommandResult,
  mapReadCommand,
  panBy,
  pictureLabel,
  pinchZoom,
  toggleLock,
  wheelZoom,
  zoomIn,
  zoomOut,
  type MapBox,
  type MapPayload,
  type MapTarget,
  type MapViewState,
  type MapViewport,
} from '../../lib/map';
import { cx, EmptyState, LoadingCard } from '../ui/primitives';

// S10 — the funnel map. The third mode of the quiz view (F84's map-view slot)
// and of a campaign or a multi-step page set:
//   <MapView target={{ target_kind: 'quiz', target_id: quizId }} map={mapPayload} />
// The boxes and connections are F70's map payload, drawn unchanged; the layout
// is computed left to right and never stored. Panning is kept for the visit
// only. No line can be drawn or removed by hand here: a connection changes
// only by asking the agent, which runs F70 again.

export const MAP_CSS = `
.fs-map { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; width: 100%; }
.fs-map-stage { position: relative; width: 100%; min-width: 0; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); background-image: radial-gradient(circle, var(--fs-line) 1px, transparent 1px); background-size: 18px 18px; overflow: hidden; }
.fs-map-canvas { position: relative; width: 100%; height: 520px; overflow: hidden; touch-action: none; overscroll-behavior: contain; cursor: grab; user-select: none; }
.fs-map-canvas.is-locked { cursor: default; }
.fs-map-canvas.is-dragging { cursor: grabbing; }
.fs-map-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.fs-map-edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.fs-map-edge { stroke: var(--fs-ink-muted); stroke-width: 1.5; stroke-dasharray: 2 6; stroke-linecap: round; fill: none; }
.fs-map-edge-dot { fill: var(--fs-ink-muted); }
.fs-map-edge-label { position: absolute; transform: translate(-50%, -50%); max-width: 220px; padding: 1px 6px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-pill); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }
.fs-map-box { position: absolute; display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); text-align: left; overflow: hidden; transition: border-color var(--fs-motion-fast); }
.fs-map-box:hover, .fs-map-box:focus-visible { border-color: var(--fs-accent); }
.fs-map-box-head { display: flex; align-items: flex-start; gap: var(--fs-space-xs); min-width: 0; }
.fs-map-box-num { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 4px; border-radius: var(--fs-radius-pill); background-color: var(--fs-accent-soft); color: var(--fs-ink); font-size: var(--fs-text-label); font-weight: 700; flex: none; }
.fs-map-box-name { min-width: 0; font-size: var(--fs-text-body); font-weight: 600; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.fs-map-box-meta { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-xs); flex-wrap: wrap; margin-top: auto; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-map-box-state { padding: 0 6px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-pill); background-color: var(--fs-panel); color: var(--fs-ink); }
.fs-map-box-picture { display: inline-flex; align-items: center; gap: 4px; }
.fs-map-box-picture.no-picture { font-style: italic; }
.fs-map-box-pic { display: inline-flex; align-items: center; color: var(--fs-ink-muted); }
.fs-map-box-img { display: block; max-width: 48px; max-height: 28px; border: 1px solid var(--fs-line); border-radius: 4px; }
.fs-map-controls { position: absolute; left: var(--fs-space-sm); bottom: var(--fs-space-sm); z-index: 5; display: flex; flex-direction: column; gap: 4px; }
.fs-map-ctl { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); }
.fs-map-ctl:hover:not(:disabled) { border-color: var(--fs-accent); }
.fs-map-ctl[aria-pressed="true"] { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-map-ctl:disabled { opacity: 0.5; cursor: not-allowed; }
.fs-map-overview { position: absolute; right: var(--fs-space-sm); bottom: var(--fs-space-sm); z-index: 5; width: 168px; height: 104px; padding: 4px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-map-overview svg { display: block; width: 100%; height: 100%; }
.fs-map-overview-box { fill: var(--fs-panel); stroke: var(--fs-line); stroke-width: 2; }
.fs-map-error { margin: 0; padding: var(--fs-space-md); border: 1px solid var(--fs-danger); border-radius: var(--fs-radius-small); color: var(--fs-danger); font-size: var(--fs-text-body); overflow-wrap: anywhere; }
.fs-map-list { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-map-list-title { margin: 0; font-size: var(--fs-text-label); text-transform: uppercase; letter-spacing: 0.08em; color: var(--fs-ink-muted); }
.fs-map-list-items { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 2px; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-map-list-link { color: var(--fs-accent); }
.fs-map-list-link:hover { text-decoration: underline; }
.fs-map-list-meta { color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
@media (max-width: 767px) {
  .fs-map-canvas { height: 420px; }
  .fs-map-overview { display: none; }
  .fs-map-edge-label { max-width: 150px; }
}
`;

export type MapViewStatus = 'idle' | 'loading' | 'ready' | 'error';

export type MapViewProps = {
  // The quiz, page set or campaign to draw (the map-view slot's one prop).
  target: MapTarget;
  // F70's map payload. When it is left out, the map is read through load_map
  // or run_command with F70's no-model map.read command.
  map?: MapPayload | null;
  load_map?: (target: MapTarget) => Promise<MapPayload> | MapPayload;
  run_command?: (command: ReturnType<typeof mapReadCommand>) => Promise<unknown> | unknown;
  // Opening a box: by default the box is a link made by boxHref. A host that
  // knows its own step or page ids passes open_href; on_open or navigate
  // handles the press without a full page load.
  open_href?: (box: MapBox, map: MapPayload) => string;
  on_open?: (box: MapBox, href: string) => void;
  navigate?: (href: string) => void;
  // A small picture for a stored picture reference, when the host can serve it.
  picture_url?: (pictureRef: string) => string | null;
  // The campaign id for a page set map whose target_id does not carry it.
  campaign_id?: string | null;
  initial_view?: Partial<MapViewState>;
};

const KEY_HINT = 'Use the arrow keys to pan, plus and minus to zoom, 0 to fit and L to lock.';

export function MapView({
  target,
  map,
  load_map,
  run_command,
  open_href,
  on_open,
  navigate,
  picture_url,
  campaign_id = null,
  initial_view,
}: MapViewProps) {
  const [loaded, setLoaded] = useState<MapPayload | null>(map ?? null);
  const [status, setStatus] = useState<MapViewStatus>(() => (map ? 'ready' : 'idle'));
  const [error, setError] = useState('');
  const [view, setView] = useState<MapViewState>(() => initialMapView(initial_view));
  const [dragging, setDragging] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const fittedRef = useRef(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; view: MapViewState } | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ distance: number; view: MapViewState; center: { x: number; y: number } } | null>(null);

  const hasInitialView = initial_view !== undefined;
  const targetKind = target.target_kind;
  const targetId = target.target_id;

  // A map handed in by the host is validated here too; a bad payload never draws.
  useEffect(() => {
    if (map === undefined) return;
    setLoaded(map);
    setStatus(map ? 'ready' : 'idle');
    setError('');
    fittedRef.current = false;
  }, [map]);

  // No payload handed in: read F70's map.read once for this target.
  useEffect(() => {
    if (map !== undefined) return;
    const loader =
      load_map ??
      (run_command
        ? async (asked: MapTarget) => {
            const result = await run_command(mapReadCommand(asked));
            const outcome = mapFromCommandResult(result);
            if (!outcome.ok) throw new Error(outcome.message);
            return outcome.map;
          }
        : null);
    if (!loader) {
      setStatus('idle');
      return;
    }
    let cancelled = false;
    setStatus('loading');
    setError('');
    Promise.resolve(loader({ target_kind: targetKind as MapTarget['target_kind'], target_id: targetId }))
      .then((payload) => {
        if (cancelled) return;
        const checked = checkMapPayload(payload);
        if (!checked) {
          setLoaded(null);
          setStatus('error');
          setError(MAP_LOAD_ERROR);
          return;
        }
        setLoaded(checked);
        setStatus('ready');
        fittedRef.current = false;
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setLoaded(null);
        setStatus('error');
        setError(caught instanceof Error && caught.message ? caught.message : MAP_LOAD_ERROR);
      });
    return () => {
      cancelled = true;
    };
  }, [map, targetKind, targetId, load_map, run_command]);

  const activeMap = useMemo(() => (loaded ? checkMapPayload(loaded) : null), [loaded]);
  const invalid = Boolean(loaded) && activeMap === null;
  const layout = useMemo(() => (activeMap ? layoutMap(activeMap) : null), [activeMap]);

  // The first view fits the whole map; the owner's own panning lasts the visit.
  useEffect(() => {
    if (status !== 'ready' || !layout || fittedRef.current || invalid) return;
    fittedRef.current = true;
    if (hasInitialView) return;
    const element = canvasRef.current;
    const measured: MapViewport = {
      width: element?.clientWidth || DEFAULT_VIEWPORT.width,
      height: element?.clientHeight || DEFAULT_VIEWPORT.height,
    };
    setView((current) => fitView(current, layout, measured));
  }, [status, layout, invalid, hasInitialView]);

  function currentViewport(): MapViewport {
    const element = canvasRef.current;
    return {
      width: element?.clientWidth || DEFAULT_VIEWPORT.width,
      height: element?.clientHeight || DEFAULT_VIEWPORT.height,
    };
  }

  function centerOf(viewport: MapViewport): { x: number; y: number } {
    return { x: viewport.width / 2, y: viewport.height / 2 };
  }

  function hrefFor(box: MapBox): string {
    if (open_href && activeMap) return open_href(box, activeMap);
    return boxHref(target, box, { campaign_id });
  }

  function onBoxClick(event: ReactMouseEvent<HTMLAnchorElement>, box: MapBox, href: string) {
    if (on_open) {
      event.preventDefault();
      on_open(box, href);
    } else if (navigate) {
      event.preventDefault();
      navigate(href);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!layout) return;
    const outcome = keyboardMapAction(view, event.key, layout, currentViewport());
    if (!outcome.handled) return;
    event.preventDefault();
    setView(outcome.view);
  }

  function handleWheel(event: ReactWheelEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const center = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    setView((current) => wheelZoom(current, event.deltaY, center));
  }

  function localPoint(event: ReactPointerEvent<HTMLDivElement>): { x: number; y: number } {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (view.locked) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const clicked = event.target as Element | null;
    // A press on a box opens it; dragging starts on the canvas around the boxes.
    if (clicked && typeof clicked.closest === 'function' && clicked.closest('a, button')) return;
    pointersRef.current.set(event.pointerId, localPoint(event));
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // pointer capture is an aid, not a requirement
    }
    if (pointersRef.current.size === 1) {
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        view,
      };
      setDragging(true);
    } else if (pointersRef.current.size === 2) {
      const points = [...pointersRef.current.values()];
      const distance = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
      pinchRef.current = {
        distance,
        view,
        center: { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 },
      };
      dragRef.current = null;
      setDragging(false);
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, localPoint(event));
    if (pointersRef.current.size >= 2 && pinchRef.current) {
      const points = [...pointersRef.current.values()].slice(0, 2);
      const distance = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
      const base = pinchRef.current;
      setView(pinchZoom(base.view, base.distance, distance, base.center));
      return;
    }
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      setView(panBy(drag.view, event.clientX - drag.startX, event.clientY - drag.startY));
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    pointersRef.current.delete(event.pointerId);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // the pointer may already be released
    }
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (dragRef.current && dragRef.current.pointerId === event.pointerId) {
      dragRef.current = null;
      setDragging(false);
    }
    if (pointersRef.current.size === 0) {
      dragRef.current = null;
      setDragging(false);
    }
  }

  let body: React.ReactNode;
  if (status === 'loading') {
    body = <LoadingCard label={MAP_LOADING_LABEL} lines={3} />;
  } else if (status === 'error' || invalid) {
    body = (
      <p className="fs-map-error" role="alert">
        {error || MAP_LOAD_ERROR}
      </p>
    );
  } else if (!activeMap || !layout) {
    body = <EmptyState title={MAP_EMPTY_TITLE} description={MAP_EMPTY_TEXT} />;
  } else if (activeMap.boxes.length === 0) {
    body = <EmptyState title={MAP_NO_BOXES_TITLE} />;
  } else {
    const lines = connectionLines(activeMap);
    const viewport = currentViewport();
    const center = centerOf(viewport);
    const controlDisabled = view.locked;
    body = (
      <>
        <div className="fs-map-stage" data-map-stage="true">
          <div
            ref={canvasRef}
            className={cx('fs-map-canvas', view.locked && 'is-locked', dragging && 'is-dragging')}
            tabIndex={0}
            role="group"
            aria-label={MAP_LABELS.canvas}
            aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown + - 0 L"
            onKeyDown={handleKeyDown}
            onWheel={handleWheel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <div
              className="fs-map-world"
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
              }}
              data-zoom={view.zoom}
              data-locked={view.locked ? 'true' : 'false'}
            >
              <svg
                className="fs-map-edges"
                width={layout.width}
                height={layout.height}
                aria-hidden="true"
                focusable="false"
              >
                {layout.edges.map((edge, index) => (
                  <g
                    key={`${edge.connection.from_box_id}>${edge.connection.to_box_id}:${index}`}
                    data-edge-from={edge.connection.from_box_id}
                    data-edge-to={edge.connection.to_box_id}
                    data-edge-label={edge.connection.label}
                  >
                    <line className="fs-map-edge" x1={edge.x1} y1={edge.y1} x2={edge.x2} y2={edge.y2} />
                    <circle className="fs-map-edge-dot" cx={edge.x1} cy={edge.y1} r={3} />
                    <circle className="fs-map-edge-dot" cx={edge.x2} cy={edge.y2} r={3} />
                  </g>
                ))}
              </svg>

              {layout.edges.map((edge, index) => (
                <span
                  key={`label-${edge.connection.from_box_id}>${edge.connection.to_box_id}:${index}`}
                  className="fs-map-edge-label"
                  data-edge-label-for={`${edge.connection.from_box_id} to ${edge.connection.to_box_id}`}
                  style={{ left: edge.labelX, top: edge.labelY }}
                >
                  {edge.connection.label}
                </span>
              ))}

              {layout.nodes.map((node) => {
                const box = node.box;
                const href = hrefFor(box);
                const pictureUrl =
                  box.picture_ref && picture_url ? picture_url(box.picture_ref) : null;
                return (
                  <a
                    key={box.box_id}
                    href={href}
                    className="fs-map-box"
                    data-box-id={box.box_id}
                    data-box-number={box.box_number}
                    data-has-picture={box.picture_ref ? 'true' : 'false'}
                    style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
                    onClick={(event) => onBoxClick(event, box, href)}
                  >
                    <span className="fs-map-box-head">
                      <span className="fs-map-box-num">{box.box_number}</span>
                      <span className="fs-map-box-name">{box.box_name}</span>
                    </span>
                    {box.picture_ref ? (
                      <span className="fs-map-box-pic" aria-hidden="true">
                        {pictureUrl ? (
                          <img className="fs-map-box-img" src={pictureUrl} alt="" />
                        ) : (
                          <ImageIcon size={18} aria-hidden="true" />
                        )}
                      </span>
                    ) : null}
                    <span className="fs-map-box-meta">
                      <span className="fs-map-box-state" data-box-state={box.state}>
                        {box.state}
                      </span>
                      <span
                        className={cx(
                          'fs-map-box-picture',
                          box.picture_ref ? 'has-picture' : 'no-picture',
                        )}
                      >
                        {pictureLabel(box)}
                      </span>
                    </span>
                  </a>
                );
              })}
            </div>
          </div>

          <p className="sr-only">{KEY_HINT}</p>

          <div className="fs-map-controls" role="group" aria-label={MAP_LABELS.controls}>
            <button
              type="button"
              className="fs-map-ctl"
              data-map-action="zoom-in"
              aria-label={MAP_LABELS.zoom_in}
              title={MAP_LABELS.zoom_in}
              disabled={controlDisabled}
              onClick={() => setView((current) => zoomIn(current, center))}
            >
              <ZoomIn size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-map-ctl"
              data-map-action="zoom-out"
              aria-label={MAP_LABELS.zoom_out}
              title={MAP_LABELS.zoom_out}
              disabled={controlDisabled}
              onClick={() => setView((current) => zoomOut(current, center))}
            >
              <ZoomOut size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-map-ctl"
              data-map-action="lock"
              aria-label={view.locked ? MAP_LABELS.unlock : MAP_LABELS.lock}
              aria-pressed={view.locked}
              title={view.locked ? MAP_LABELS.unlock : MAP_LABELS.lock}
              onClick={() => setView((current) => toggleLock(current))}
            >
              {view.locked ? <Lock size={16} aria-hidden="true" /> : <Unlock size={16} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="fs-map-ctl"
              data-map-action="fit"
              aria-label={MAP_LABELS.fit}
              title={MAP_LABELS.fit}
              disabled={controlDisabled}
              onClick={() => setView((current) => fitView(current, layout, currentViewport()))}
            >
              <Maximize2 size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="fs-map-overview" data-overview="true" aria-hidden="true">
            <svg
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              preserveAspectRatio="xMidYMid meet"
              focusable="false"
            >
              {layout.nodes.map((node) => (
                <rect
                  key={node.box.box_id}
                  className="fs-map-overview-box"
                  x={node.x}
                  y={node.y}
                  width={node.width}
                  height={node.height}
                  rx={8}
                />
              ))}
            </svg>
          </div>
        </div>

        <section className="fs-map-list" aria-label={MAP_LABELS.list} data-map-list="true">
          <h3 className="fs-map-list-title">{MAP_LABELS.boxes}</h3>
          <ol className="fs-map-list-items">
            {activeMap.boxes.map((box) => {
              const href = hrefFor(box);
              return (
                <li key={box.box_id} data-list-box-id={box.box_id}>
                  <a
                    className="fs-map-list-link"
                    href={href}
                    onClick={(event) => onBoxClick(event, box, href)}
                  >
                    {box.box_number}. {box.box_name}
                  </a>
                  <span className="fs-map-list-meta">
                    {' '}
                    — {box.state} · {pictureLabel(box)}
                  </span>
                </li>
              );
            })}
          </ol>
          <h3 className="fs-map-list-title">{MAP_LABELS.connections}</h3>
          <ul className="fs-map-list-items">
            {lines.length === 0 ? (
              <li>{MAP_LIST_EMPTY_CONNECTIONS}</li>
            ) : (
              lines.map((line, index) => (
                <li
                  key={`${line.from_box_id}>${line.to_box_id}:${index}`}
                  data-list-connection={`${line.from_box_id} to ${line.to_box_id}`}
                  data-connection-label={line.label}
                >
                  {line.from_name} → {line.to_name}: {line.label}
                </li>
              ))
            )}
          </ul>
        </section>
      </>
    );
  }

  return (
    <section
      className="fs-map"
      data-component="map"
      data-map-kind={target.target_kind}
      data-target-id={target.target_id}
      aria-label={MAP_LABELS.region}
    >
      <style>{MAP_CSS}</style>
      {body}
    </section>
  );
}

export default MapView;
