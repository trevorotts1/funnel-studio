// F85 — the funnel map's rules (S10).
//
// A picture of what the engine already knows: F70's `map` payload for a quiz,
// a multi-step page set or a campaign. The boxes and connections are F70's own
// and are drawn unchanged; the left-to-right layout is computed here and never
// stored. The map stores nothing and changes nothing: the only command it
// reads is F70's no-model `map.read`, and no line can be drawn or removed by
// hand.

import type { z } from 'zod';
import { mapBoxSchema, mapConnectionSchema, mapSchema } from './contract/cards';

export type MapTarget = { target_kind: 'quiz' | 'page_set' | 'campaign'; target_id: string };
export type MapPayload = z.infer<typeof mapSchema>;
export type MapBox = z.infer<typeof mapBoxSchema>;
export type MapConnection = z.infer<typeof mapConnectionSchema>;

export const MAP_READ_COMMAND = 'map.read';
export const MAP_EMPTY_TITLE = 'No map to show yet';
export const MAP_EMPTY_TEXT = 'Open a quiz, page set or campaign to see its boxes and lines.';
export const MAP_NO_BOXES_TITLE = 'This map has no boxes yet.';
export const MAP_LOAD_ERROR = 'The map could not be read.';
export const MAP_LOADING_LABEL = 'Loading the map';
export const NO_PICTURE_LABEL = 'No picture';
export const PICTURE_LABEL = 'Picture on file';
export const MAP_LIST_EMPTY_CONNECTIONS = 'No connections yet.';

export const MAP_LABELS = {
  region: 'Funnel map',
  canvas: 'Map boxes and lines',
  controls: 'Map controls',
  zoom_in: 'Zoom in',
  zoom_out: 'Zoom out',
  lock: 'Lock map',
  unlock: 'Unlock map',
  fit: 'Fit map',
  list: 'Boxes and connections',
  boxes: 'Boxes',
  connections: 'Connections',
} as const;

export type MapReadCommand = {
  action: typeof MAP_READ_COMMAND;
  inputs: { target: MapTarget };
  run_id?: string;
};

// The one command the map reads: F70's map.read over { target_kind, target_id }.
export function mapReadCommand(target: MapTarget): MapReadCommand {
  return {
    action: MAP_READ_COMMAND,
    inputs: { target: { target_kind: target.target_kind, target_id: target.target_id } },
  };
}

export function parseMapPayload(value: unknown): MapPayload {
  return mapSchema.parse(value);
}

// The same check without throwing: the map payload, or null when it is not F64's shape.
export function checkMapPayload(value: unknown): MapPayload | null {
  const parsed = mapSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type MapReadOutcome = { ok: true; map: MapPayload } | { ok: false; message: string };

// F70 answers with a command Result: state "done" and the payload in details,
// or state "refused" and a plain message. A stand-in may hand back the payload
// itself; all of them are checked against F64's map shape before drawing.
export function mapFromCommandResult(result: unknown): MapReadOutcome {
  if (!result || typeof result !== 'object') return { ok: false, message: MAP_LOAD_ERROR };
  const record = result as Record<string, unknown>;
  const refused = record.state === 'refused' || record.state === 'failed' || record.ok === false;
  if (refused) {
    const message =
      typeof record.message === 'string' && record.message.trim().length > 0
        ? record.message
        : MAP_LOAD_ERROR;
    return { ok: false, message };
  }
  const candidate =
    'details' in record ? record.details : 'map' in record ? record.map : record;
  const parsed = mapSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, map: parsed.data };
  const message =
    typeof record.message === 'string' && record.message.trim().length > 0
      ? record.message
      : MAP_LOAD_ERROR;
  return { ok: false, message };
}

// ---------------------------------------------------------------------------
// Opening a box (F85-A2)
//
// F70's map carries no address, so the address is made here from the target and
// F70's own box ids (ufa/studio/map/map.py):
//   step:<step id>                       -> /q/<quiz>?step=<step id>
//   page: form: thanks: default:<page key>, audience:<tag>
//                                        -> that page in the editor
//   ad:<creative id>                     -> Ads
//   main (an address that is not a page of ours) -> the campaign's pages
// A host whose records use other page keys passes open_href to MapView.
// ---------------------------------------------------------------------------

function boxParts(box: MapBox): { kind: string; name: string } {
  const at = box.box_id.indexOf(':');
  return at < 0 ? { kind: box.box_id, name: '' } : { kind: box.box_id.slice(0, at), name: box.box_id.slice(at + 1) };
}

export function quizStepOfBox(box: MapBox): string | null {
  const { kind, name } = boxParts(box);
  return kind === 'step' ? name : null;
}

const PAGE_BOXES = ['page', 'form', 'thanks', 'default', 'audience'];

// shortcut: a box with no stored picture names no version or revision, so its
// version A opens at the editor's own default; read both when F70 sends them.
function pageHref(campaign: string, pageKey: string, box: MapBox): string {
  const enc = encodeURIComponent;
  const [, page, revision] = /^(.+):r(\d+):[^:]+$/.exec(box.picture_ref ?? '') ?? [];
  if (page?.startsWith(`${campaign}:`)) return `/p/${enc(campaign)}/${enc(page)}?revision=${revision}`;
  return `/p/${enc(campaign)}/${enc(`${campaign}:${pageKey}:A`)}`;
}

export type BoxHrefOptions = { campaign_id?: string | null };

export function boxHref(target: MapTarget, box: MapBox, options: BoxHrefOptions = {}): string {
  const enc = encodeURIComponent;
  const { kind, name } = boxParts(box);
  const colon = target.target_id.indexOf(':');
  const campaign =
    target.target_kind === 'campaign'
      ? target.target_id
      : options.campaign_id || (colon > 0 ? target.target_id.slice(0, colon) : null);
  if (kind === 'step') return `/q/${enc(target.target_id)}?step=${enc(name)}`;
  if (campaign && kind === 'ad') return `/ads?campaign=${enc(campaign)}`;
  if (campaign && PAGE_BOXES.includes(kind)) {
    // The engine's page key of an audience is its tag with _ for - (campaign/personas/rules.py).
    return pageHref(campaign, kind === 'audience' ? name.replaceAll('-', '_') : name, box);
  }
  if (target.target_kind === 'quiz') return `/q/${enc(target.target_id)}`;
  if (campaign) return `/pages?campaign=${enc(campaign)}`;
  return `/pages?set=${enc(target.target_id)}&page=${enc(name)}`;
}

// ---------------------------------------------------------------------------
// The computed left-to-right layout (never stored)
// ---------------------------------------------------------------------------

export const BOX_WIDTH = 224;
export const BOX_HEIGHT = 124;
export const COLUMN_GAP = 88;
export const ROW_GAP = 20;
export const MAP_PADDING = 32;

export type MapNodeLayout = {
  box: MapBox;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type MapEdgeLayout = {
  connection: MapConnection;
  from: MapNodeLayout;
  to: MapNodeLayout;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  labelX: number;
  labelY: number;
};

export type MapLayout = {
  nodes: MapNodeLayout[];
  edges: MapEdgeLayout[];
  width: number;
  height: number;
};

// Boxes are placed in columns left to right by the longest path from a root;
// boxes in one column keep F70's own box_number order.
export function layoutMap(map: MapPayload): MapLayout {
  const known = new Set(map.boxes.map((box) => box.box_id));
  const rank = new Map<string, number>();
  for (const box of map.boxes) rank.set(box.box_id, 0);

  for (let pass = 0; pass < map.boxes.length; pass += 1) {
    let changed = false;
    for (const connection of map.connections) {
      if (connection.from_box_id === connection.to_box_id) continue;
      const fromRank = rank.get(connection.from_box_id);
      const toRank = rank.get(connection.to_box_id);
      if (fromRank === undefined || toRank === undefined) continue;
      const next = Math.min(fromRank + 1, map.boxes.length - 1);
      if (next > toRank) {
        rank.set(connection.to_box_id, next);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const columns: MapBox[][] = [];
  for (const box of map.boxes) {
    const at = rank.get(box.box_id) ?? 0;
    while (columns.length <= at) columns.push([]);
    columns[at].push(box);
  }
  const filled = columns
    .filter((column) => column.length > 0)
    .map((column) => [...column].sort((a, b) => a.box_number - b.box_number));

  const columnHeights = filled.map(
    (column) => column.length * BOX_HEIGHT + (column.length - 1) * ROW_GAP,
  );
  const contentHeight = columnHeights.length > 0 ? Math.max(...columnHeights) : 0;

  // Positions are computed column by column; nodes come back in F70's own box
  // order so the drawn boxes and the plain list read in the same order.
  const positions = new Map<string, { x: number; y: number }>();
  filled.forEach((column, columnIndex) => {
    const top = MAP_PADDING + Math.round((contentHeight - columnHeights[columnIndex]) / 2);
    column.forEach((box, rowIndex) => {
      positions.set(box.box_id, {
        x: MAP_PADDING + columnIndex * (BOX_WIDTH + COLUMN_GAP),
        y: top + rowIndex * (BOX_HEIGHT + ROW_GAP),
      });
    });
  });
  const nodes: MapNodeLayout[] = map.boxes.map((box) => {
    const place = positions.get(box.box_id) ?? { x: MAP_PADDING, y: MAP_PADDING };
    return { box, x: place.x, y: place.y, width: BOX_WIDTH, height: BOX_HEIGHT };
  });

  const byId = new Map(nodes.map((node) => [node.box.box_id, node]));
  const edges: MapEdgeLayout[] = [];
  for (const connection of map.connections) {
    if (!known.has(connection.from_box_id) || !known.has(connection.to_box_id)) continue;
    const from = byId.get(connection.from_box_id);
    const to = byId.get(connection.to_box_id);
    if (!from || !to) continue;
    const x1 = from.x + from.width;
    const y1 = from.y + Math.round(from.height / 2);
    const x2 = to.x;
    const y2 = to.y + Math.round(to.height / 2);
    edges.push({
      connection,
      from,
      to,
      x1,
      y1,
      x2,
      y2,
      labelX: Math.round((x1 + x2) / 2),
      labelY: Math.round((y1 + y2) / 2) - 12,
    });
  }

  const columnCount = filled.length;
  const width =
    MAP_PADDING * 2 +
    columnCount * BOX_WIDTH +
    Math.max(0, columnCount - 1) * COLUMN_GAP;
  const height = MAP_PADDING * 2 + contentHeight;
  return { nodes, edges, width: Math.max(width, MAP_PADDING * 2), height: Math.max(height, MAP_PADDING * 2) };
}

export function pictureLabel(box: MapBox): string {
  return box.picture_ref ? PICTURE_LABEL : NO_PICTURE_LABEL;
}

export type MapConnectionLine = {
  from_box_id: string;
  to_box_id: string;
  from_name: string;
  to_name: string;
  label: string;
};

// The plain list's view of the same connections, in F70's order and words.
export function connectionLines(map: MapPayload): MapConnectionLine[] {
  const names = new Map(map.boxes.map((box) => [box.box_id, box.box_name]));
  return map.connections.map((connection) => ({
    from_box_id: connection.from_box_id,
    to_box_id: connection.to_box_id,
    from_name: names.get(connection.from_box_id) ?? connection.from_box_id,
    to_name: names.get(connection.to_box_id) ?? connection.to_box_id,
    label: connection.label,
  }));
}

// ---------------------------------------------------------------------------
// Zoom, fit, lock and pan (F85-A2). The view lives in the page for the visit
// only; nothing is written anywhere.
// ---------------------------------------------------------------------------

export type MapViewState = { zoom: number; x: number; y: number; locked: boolean };
export type MapViewport = { width: number; height: number };
export type MapPoint = { x: number; y: number };

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2;
export const ZOOM_FACTOR = 1.25;
export const KEY_PAN_STEP = 40;
export const FIT_PADDING = 16;
export const DEFAULT_VIEWPORT: MapViewport = { width: 960, height: 520 };

export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 10000) / 10000;
}

export function initialMapView(partial: Partial<MapViewState> = {}): MapViewState {
  return {
    zoom: partial.zoom === undefined ? 1 : clampZoom(partial.zoom),
    x: typeof partial.x === 'number' && Number.isFinite(partial.x) ? partial.x : 0,
    y: typeof partial.y === 'number' && Number.isFinite(partial.y) ? partial.y : 0,
    locked: partial.locked === true,
  };
}

export function toggleLock(view: MapViewState): MapViewState {
  return { ...view, locked: !view.locked };
}

export function panBy(view: MapViewState, dx: number, dy: number): MapViewState {
  if (view.locked) return view;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return view;
  return { ...view, x: Math.round(view.x + dx), y: Math.round(view.y + dy) };
}

// Zooms about a point of the canvas (the cursor, the pinch centre or the
// middle of the view) so the world point under it stays put.
function zoomAt(view: MapViewState, factor: number, center: MapPoint): MapViewState {
  if (view.locked || !Number.isFinite(factor) || factor <= 0) return view;
  const zoom = clampZoom(view.zoom * factor);
  if (zoom === view.zoom) return view;
  const ratio = zoom / view.zoom;
  return {
    ...view,
    zoom,
    x: Math.round(center.x - (center.x - view.x) * ratio),
    y: Math.round(center.y - (center.y - view.y) * ratio),
  };
}

export function zoomIn(view: MapViewState, center: MapPoint): MapViewState {
  return zoomAt(view, ZOOM_FACTOR, center);
}

export function zoomOut(view: MapViewState, center: MapPoint): MapViewState {
  return zoomAt(view, 1 / ZOOM_FACTOR, center);
}

export function wheelZoom(view: MapViewState, deltaY: number, center: MapPoint): MapViewState {
  if (view.locked || !Number.isFinite(deltaY) || deltaY === 0) return view;
  return zoomAt(view, deltaY < 0 ? ZOOM_FACTOR : 1 / ZOOM_FACTOR, center);
}

export function pinchZoom(
  view: MapViewState,
  startDistance: number,
  currentDistance: number,
  center: MapPoint,
): MapViewState {
  if (view.locked || !Number.isFinite(startDistance) || startDistance <= 0) return view;
  if (!Number.isFinite(currentDistance) || currentDistance <= 0) return view;
  return zoomAt(view, currentDistance / startDistance, center);
}

// Fits the whole computed layout inside the viewport, up to 100 per cent.
export function fitView(
  view: MapViewState,
  layout: MapLayout,
  viewport: MapViewport,
  padding: number = FIT_PADDING,
): MapViewState {
  if (view.locked) return view;
  const width = Math.max(1, viewport.width);
  const height = Math.max(1, viewport.height);
  const availableWidth = Math.max(1, width - padding * 2);
  const availableHeight = Math.max(1, height - padding * 2);
  const zoom = clampZoom(
    Math.min(1, availableWidth / Math.max(1, layout.width), availableHeight / Math.max(1, layout.height)),
  );
  return {
    ...view,
    zoom,
    x: Math.round((width - layout.width * zoom) / 2),
    y: Math.round((height - layout.height * zoom) / 2),
  };
}

export type MapKeyResult = { view: MapViewState; handled: boolean };

// Keyboard on the focused map: arrows pan the viewport in the arrow's direction
// (Right shows what is to the right), + and - zoom at the middle, 0 fits, L locks.
export function keyboardMapAction(
  view: MapViewState,
  key: string,
  layout: MapLayout,
  viewport: MapViewport,
): MapKeyResult {
  const center = { x: viewport.width / 2, y: viewport.height / 2 };
  switch (key) {
    case '+':
    case '=':
      return { view: zoomIn(view, center), handled: true };
    case '-':
    case '_':
      return { view: zoomOut(view, center), handled: true };
    case '0':
      return { view: fitView(view, layout, viewport), handled: true };
    case 'l':
    case 'L':
      return { view: toggleLock(view), handled: true };
    case 'ArrowRight':
      return { view: panBy(view, -KEY_PAN_STEP, 0), handled: true };
    case 'ArrowLeft':
      return { view: panBy(view, KEY_PAN_STEP, 0), handled: true };
    case 'ArrowDown':
      return { view: panBy(view, 0, -KEY_PAN_STEP), handled: true };
    case 'ArrowUp':
      return { view: panBy(view, 0, KEY_PAN_STEP), handled: true };
    default:
      return { view, handled: false };
  }
}
