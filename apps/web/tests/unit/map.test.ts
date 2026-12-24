import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { installFakeDom, type FakeElement } from '../setup/fake-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mapSchema } from '../../src/lib/contract/cards';
import {
  BOX_HEIGHT,
  BOX_WIDTH,
  DEFAULT_VIEWPORT,
  KEY_PAN_STEP,
  MAP_LABELS,
  MAP_LOAD_ERROR,
  MAP_PADDING,
  MAP_READ_COMMAND,
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_FACTOR,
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
  parseMapPayload,
  pictureLabel,
  pinchZoom,
  toggleLock,
  wheelZoom,
  zoomIn,
  zoomOut,
  type MapBox,
  type MapPayload,
} from '../../src/lib/map';
import { MAP_CSS, MapView, type MapViewProps } from '../../src/components/map/MapView';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const mapSource = readFileSync(join(webRoot, 'src/lib/map.ts'), 'utf8');
const viewSource = readFileSync(join(webRoot, 'src/components/map/MapView.tsx'), 'utf8');

const quizMap = mapSchema.parse(
  JSON.parse(readFileSync(join(webRoot, 'tests/fixtures/map.json'), 'utf8')),
) as MapPayload;

// Recorded from the engine: a quiz with an added question, a page set and a campaign.
const engineAnswers = JSON.parse(readFileSync(join(webRoot, 'tests/fixtures/engine/quiz.json'), 'utf8'));
const f70QuizMap = mapSchema.parse(engineAnswers.after_add.map) as MapPayload;
const f70PageSetMap = mapSchema.parse(engineAnswers.page_set_map) as MapPayload;
const f70CampaignMap = mapSchema.parse(engineAnswers.campaign_map) as MapPayload;

function render(props: MapViewProps): string {
  return renderToStaticMarkup(createElement(MapView, props));
}

function renderMap(map: MapPayload, extra: Partial<MapViewProps> = {}): string {
  return render({ target: map.target, map, ...extra });
}

function boxOf(map: MapPayload, boxId: string): MapBox {
  const found = map.boxes.find((box) => box.box_id === boxId);
  assert.ok(found, `box ${boxId} exists`);
  return found as MapBox;
}

function anchorFor(html: string, boxId: string): string {
  const at = html.indexOf(`data-box-id="${boxId}"`);
  assert.ok(at >= 0, `box ${boxId} is drawn`);
  const start = html.lastIndexOf('<a ', at);
  const end = html.indexOf('</a>', at);
  return html.slice(start, end + 4);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return value;
}

const ALL_MAPS: Array<[string, MapPayload]> = [
  ['sample quiz fixture', quizMap],
  ['F70 quiz', f70QuizMap],
  ['F70 page set', f70PageSetMap],
  ['F70 campaign', f70CampaignMap],
];

// ---------------------------------------------------------------------------
// F85-A1 — the boxes and lines equal F70's map for the same quiz, page set or
// campaign, with every connection labelled, and a box without a picture says so.
// ---------------------------------------------------------------------------

test('F85-A1: boxes and connections equal F70 map for quiz, page set and campaign; every line labelled', () => {
  for (const [name, map] of ALL_MAPS) {
    assert.equal(mapSchema.safeParse(map).success, true, `${name}: F64's map shape`);
    const html = renderMap(map);

    // Canvas boxes: one per F70 box, F70 order, number, name, state and picture line.
    const canvasBoxIds = [...html.matchAll(/data-box-id="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(canvasBoxIds, map.boxes.map((box) => box.box_id), `${name}: canvas boxes equal F70 boxes in order`);
    assert.equal((html.match(/class="fs-map-box"/g) ?? []).length, map.boxes.length, `${name}: one box per F70 box`);

    for (const box of map.boxes) {
      const anchor = anchorFor(html, box.box_id);
      assert.ok(anchor.includes(`data-box-number="${box.box_number}"`), `${name}: ${box.box_id} number`);
      assert.ok(anchor.includes(`>${box.box_number}<`), `${name}: ${box.box_id} number drawn`);
      assert.ok(anchor.includes(`>${box.box_name}<`), `${name}: ${box.box_id} name drawn`);
      assert.ok(anchor.includes(`data-box-state="${box.state}"`), `${name}: ${box.box_id} state`);
      assert.ok(anchor.includes(`>${box.state}<`), `${name}: ${box.box_id} state word drawn`);
      assert.ok(anchor.includes(`data-has-picture="${box.picture_ref ? 'true' : 'false'}"`));
      assert.ok(anchor.includes(pictureLabel(box)), `${name}: ${box.box_id} picture line`);
      if (box.picture_ref) {
        assert.equal(anchor.includes('No picture'), false, `${name}: ${box.box_id} has a picture`);
        assert.ok(anchor.includes('Picture on file'));
      } else {
        assert.ok(anchor.includes('No picture'), `${name}: a box without a picture says so`);
        assert.equal(anchor.includes('Picture on file'), false);
      }
    }

    // Lines: one per F70 connection, F70 order, from, to and label.
    const edges = [...html.matchAll(/<g [^>]*data-edge-from="([^"]+)"[^>]*data-edge-to="([^"]+)"[^>]*data-edge-label="([^"]+)"/g)];
    assert.equal(edges.length, map.connections.length, `${name}: one line per F70 connection`);
    assert.deepEqual(
      edges.map((match) => [match[1], match[2], match[3]]),
      map.connections.map((connection) => [connection.from_box_id, connection.to_box_id, connection.label]),
      `${name}: the lines equal F70's connections, labelled`,
    );
    for (const connection of map.connections) {
      assert.ok(
        html.includes(`data-edge-label-for="${connection.from_box_id} to ${connection.to_box_id}"`),
        `${name}: label drawn for ${connection.from_box_id} to ${connection.to_box_id}`,
      );
      assert.ok(
        html.includes(`>${connection.label}</span>`),
        `${name}: the words "${connection.label}" are drawn`,
      );
    }
    assert.equal((html.match(/class="fs-map-edge-dot"/g) ?? []).length, map.connections.length * 2, `${name}: a dot at each end of each line`);

    // The computed layout keeps every box and line once, left to right.
    const layout = layoutMap(map);
    assert.equal(layout.nodes.length, map.boxes.length);
    assert.deepEqual(
      layout.nodes.map((node) => node.box.box_id).sort(),
      map.boxes.map((box) => box.box_id).sort(),
      `${name}: layout keeps every box`,
    );
    assert.equal(layout.edges.length, map.connections.length, `${name}: layout keeps every line`);
    for (const edge of layout.edges) {
      assert.ok(edge.to.x >= edge.from.x, `${name}: layout runs left to right`);
      assert.ok(edge.x1 >= MAP_PADDING && edge.x2 >= MAP_PADDING);
    }
    for (const node of layout.nodes) {
      assert.equal(node.width, BOX_WIDTH);
      assert.equal(node.height, BOX_HEIGHT);
      assert.ok(node.x >= MAP_PADDING && node.y >= MAP_PADDING);
    }
  }

  // The sample quiz: F70's labels read exactly, boxes without pictures say so.
  const quizHtml = renderMap(quizMap);
  for (const label of ['Answer: Yes', 'Answer: Not yet', 'Always']) {
    assert.ok(quizHtml.includes(`>${label}</span>`), `sample quiz draws "${label}"`);
  }
  assert.ok(anchorFor(quizHtml, 'box_step_1').includes('Picture on file'));
  assert.ok(anchorFor(quizHtml, 'box_step_2').includes('No picture'));
  assert.ok(anchorFor(quizHtml, 'box_end').includes('No picture'));
  assert.ok(anchorFor(quizHtml, 'box_end').includes('Audience page: solo owners'));

  // The page set's accept and decline branches keep F70's words.
  const setHtml = renderMap(f70PageSetMap);
  assert.ok(setHtml.includes('>Answer: accept</span>'));
  assert.ok(setHtml.includes('>Answer: decline</span>'));

  // The campaign's rule labels and page boxes keep F70's words.
  const campaignHtml = renderMap(f70CampaignMap);
  assert.ok(campaignHtml.includes('>Rule: tag solo; ad group adset-solo</span>'));
  assert.ok(campaignHtml.includes('>Audience page: Solo founders (versions A revision 1, B revision 1)<'));

  // A connection to a box outside the map is refused by F64's shape; the map
  // shows an error and invents no line.
  const broken = {
    ...quizMap,
    connections: [...quizMap.connections, { from_box_id: 'box_step_1', to_box_id: 'box_missing', label: 'Always' }],
  };
  assert.throws(() => parseMapPayload(broken));
  assert.equal(checkMapPayload(broken), null);
  const brokenHtml = renderToStaticMarkup(
    createElement(MapView, { target: quizMap.target, map: broken as unknown as MapPayload }),
  );
  assert.ok(brokenHtml.includes('role="alert"'));
  assert.ok(brokenHtml.includes(MAP_LOAD_ERROR));
  assert.equal(brokenHtml.includes('data-map-stage="true"'), false, 'a refused map draws nothing');
  assert.equal(brokenHtml.includes('data-edge-from'), false);

  // A map with no boxes has a plain empty state.
  const noBoxes = { target: quizMap.target, boxes: [], connections: [] };
  const noBoxesHtml = renderToStaticMarkup(
    createElement(MapView, { target: quizMap.target, map: noBoxes as unknown as MapPayload }),
  );
  assert.ok(noBoxesHtml.includes('This map has no boxes yet.'));
});

// ---------------------------------------------------------------------------
// F85-A2 — zoom, fit, lock and pan work by button, keyboard and touch, and
// opening a box leads to that step or page.
// ---------------------------------------------------------------------------

test('F85-A2: opening a box leads to that step or page for quiz, campaign and page set', () => {
  const hrefs = (map: MapPayload, options = {}) => map.boxes.map((box) => [box.box_id, boxHref(map.target, box, options)]);

  // Quiz: a step box opens the quiz view at that step; an audience or default box opens its page.
  assert.deepEqual(hrefs(f70QuizMap), [
    ['step:q1', '/q/run-a%3Aquiz?step=q1'],
    ['step:q4', '/q/run-a%3Aquiz?step=q4'],
    ['step:q2', '/q/run-a%3Aquiz?step=q2'],
    ['step:q3', '/q/run-a%3Aquiz?step=q3'],
    ['audience:solo', '/p/run-a/run-a%3Asolo%3AA'],
    ['audience:creators', '/p/run-a/run-a%3Acreators%3AA'],
    ['default:main', '/p/run-a/run-a%3Amain%3AA'],
  ]);
  const hyphened = { ...boxOf(f70QuizMap, 'audience:solo'), box_id: 'audience:solo-owners' };
  assert.equal(boxHref(f70QuizMap.target, hyphened), '/p/run-a/run-a%3Asolo_owners%3AA');

  // Campaign and page set: a stored picture names the page and revision it was taken of.
  assert.deepEqual(hrefs(f70CampaignMap), [
    ['ad:creative-1', '/ads?campaign=run-a'],
    ['page:main', '/p/run-a/run-a%3Amain%3AA?revision=1'],
    ['page:solo', '/p/run-a/run-a%3Asolo%3AA?revision=1'],
    ['page:creators', '/p/run-a/run-a%3Acreators%3AA'],
    ['form:solo', '/p/run-a/run-a%3Asolo%3AA'],
    ['form:creators', '/p/run-a/run-a%3Acreators%3AA'],
    ['thanks:ty-1', '/p/run-a/run-a%3Aty-1%3AA?revision=1'],
  ]);
  assert.deepEqual(hrefs(f70PageSetMap).slice(0, 3), [
    ['page:class-main', '/p/run-a/run-a%3Aclass-main%3AA?revision=1'],
    ['page:class-checkout', '/p/run-a/run-a%3Aclass-checkout%3AA?revision=1'],
    ['page:class-upsell', '/p/run-a/run-a%3Aclass-upsell%3AA'],
  ]);
  const bareSet = { target_kind: 'page_set' as const, target_id: 'class' };
  const upsell = boxOf(f70PageSetMap, 'page:class-upsell');
  assert.equal(boxHref(bareSet, upsell, { campaign_id: 'run-a' }), '/p/run-a/run-a%3Aclass-upsell%3AA');
  assert.equal(boxHref(bareSet, upsell), '/pages?set=class&page=class-upsell');

  // The rendered boxes are real links with those addresses, in the canvas and
  // in the plain list; the host may override or handle the press.
  const quizHtml = renderMap(f70QuizMap);
  assert.equal((quizHtml.match(/href="\/q\/run-a%3Aquiz\?step=q1"/g) ?? []).length, 2, 'canvas and list both open the step');
  const customHtml = renderMap(quizMap, { open_href: (box) => `/custom/${box.box_id}` });
  assert.ok(anchorFor(customHtml, 'box_step_1').includes('href="/custom/box_step_1"'));
  assert.ok(customHtml.includes('href="/custom/box_step_2"'));
});

test('F85-A2: zoom, fit, lock and pan work by button, keyboard and touch', () => {
  // The four controls at the bottom left and the overview at the bottom right.
  const html = renderMap(quizMap);
  for (const action of ['zoom-in', 'zoom-out', 'lock', 'fit']) {
    assert.ok(html.includes(`data-map-action="${action}"`), `${action} button is drawn`);
  }
  assert.ok(html.includes(`aria-label="${MAP_LABELS.zoom_in}"`));
  assert.ok(html.includes(`aria-label="${MAP_LABELS.zoom_out}"`));
  assert.ok(html.includes(`aria-label="${MAP_LABELS.lock}"`));
  assert.ok(html.includes(`aria-label="${MAP_LABELS.fit}"`));
  assert.ok(html.includes('aria-pressed="false"'));
  assert.ok(html.includes('data-overview="true"'));
  assert.equal((html.match(/class="fs-map-overview-box"/g) ?? []).length, quizMap.boxes.length, 'overview draws a small copy of every box');
  assert.equal((html.match(/<button/g) ?? []).length, 4, 'only the four map controls');

  // Keyboard and touch wiring on the canvas.
  assert.ok(html.includes('tabindex="0"'));
  assert.ok(html.includes('role="group"'));
  assert.ok(html.includes('aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown + - 0 L"'));
  assert.ok(html.includes('Map boxes and lines'));
  assert.ok(MAP_CSS.includes('touch-action: none'));
  assert.ok(MAP_CSS.includes('overscroll-behavior: contain'));
  for (const handler of ['onKeyDown', 'onWheel', 'onPointerDown', 'onPointerMove', 'onPointerUp', 'onPointerCancel']) {
    assert.ok(viewSource.includes(handler), `the canvas handles ${handler}`);
  }
  for (const touch of ['setPointerCapture', 'releasePointerCapture', 'pointerType', 'pinchZoom', 'panBy']) {
    assert.ok(viewSource.includes(touch), `touch pan and pinch use ${touch}`);
  }

  const vp = DEFAULT_VIEWPORT;
  const center = { x: vp.width / 2, y: vp.height / 2 };
  const zero = initialMapView();
  assert.deepEqual(zero, { zoom: 1, x: 0, y: 0, locked: false });
  assert.deepEqual(initialMapView({ zoom: 99, x: 10, y: -5, locked: true }), {
    zoom: MAX_ZOOM,
    x: 10,
    y: -5,
    locked: true,
  });

  // Zoom by button: in, out, clamped, keeping the world point at the middle.
  const zoomedIn = zoomIn(zero, center);
  assert.equal(zoomedIn.zoom, ZOOM_FACTOR);
  assert.ok(Math.abs((center.x - zoomedIn.x) / zoomedIn.zoom - center.x) < 1e-6, 'zoom in keeps the middle point');
  assert.equal(zoomOut(zoomedIn, center).zoom, 1);
  let high = zero;
  for (let i = 0; i < 20; i += 1) high = zoomIn(high, center);
  assert.equal(high.zoom, MAX_ZOOM);
  let low = zero;
  for (let i = 0; i < 40; i += 1) low = zoomOut(low, center);
  assert.equal(low.zoom, MIN_ZOOM);

  // Fit by button: the whole computed map sits inside the viewport, up to 100%.
  const layout = layoutMap(f70CampaignMap);
  const fitted = fitView(initialMapView({ zoom: 2, x: -500, y: 400 }), layout, vp);
  assert.ok(fitted.zoom > 0 && fitted.zoom <= 1);
  assert.ok(layout.width * fitted.zoom <= vp.width + 1);
  assert.ok(layout.height * fitted.zoom <= vp.height + 1);
  for (const node of layout.nodes) {
    assert.ok(node.x * fitted.zoom + fitted.x >= -1, 'box inside the left edge');
    assert.ok(node.y * fitted.zoom + fitted.y >= -1, 'box inside the top edge');
    assert.ok((node.x + node.width) * fitted.zoom + fitted.x <= vp.width + 1, 'box inside the right edge');
    assert.ok((node.y + node.height) * fitted.zoom + fitted.y <= vp.height + 1, 'box inside the bottom edge');
  }
  const tiny = fitView(zero, { nodes: [], edges: [], width: 100, height: 80 }, vp);
  assert.equal(tiny.zoom, 1, 'fit never enlarges past 100 per cent');

  // Pan by pointer drag (and touch drag) moves the view.
  assert.deepEqual(panBy(zero, 25, -12), { zoom: 1, x: 25, y: -12, locked: false });

  // Lock: pressed again unlocks; a locked map ignores pan, zoom, wheel and pinch.
  const locked = toggleLock(zero);
  assert.equal(locked.locked, true);
  assert.deepEqual(toggleLock(locked), zero);
  assert.deepEqual(panBy(locked, 50, 50), locked);
  assert.deepEqual(zoomIn(locked, center), locked);
  assert.deepEqual(zoomOut(locked, center), locked);
  assert.deepEqual(wheelZoom(locked, -100, center), locked);
  assert.deepEqual(pinchZoom(locked, 100, 200, center), locked);
  assert.deepEqual(fitView(locked, layout, vp), locked);

  // Wheel zoom about the pointer.
  const byWheel = wheelZoom(zero, -120, { x: 200, y: 150 });
  assert.equal(byWheel.zoom, ZOOM_FACTOR);
  assert.ok(Math.abs((200 - byWheel.x) / byWheel.zoom - 200) < 1e-6);
  assert.equal(wheelZoom(zero, 120, { x: 200, y: 150 }).zoom, 1 / ZOOM_FACTOR);

  // Touch pinch: two fingers 100 apart to 150 apart zooms 1.5x about the pinch centre.
  const pinched = pinchZoom(zero, 100, 150, { x: 300, y: 200 });
  assert.equal(pinched.zoom, 1.5);
  assert.ok(Math.abs((300 - pinched.x) / pinched.zoom - 300) < 1e-6);
  assert.ok(Math.abs((200 - pinched.y) / pinched.zoom - 200) < 1e-6);
  assert.deepEqual(pinchZoom(zero, 0, 100, center), zero, 'a zero start distance is ignored');

  // Keyboard on the focused map: arrows pan in the arrow's direction, + and -
  // zoom, 0 fits, L locks and unlocks.
  const right = keyboardMapAction(zero, 'ArrowRight', layout, vp);
  assert.deepEqual([right.handled, right.view.x, right.view.y], [true, -KEY_PAN_STEP, 0]);
  assert.equal(keyboardMapAction(zero, 'ArrowLeft', layout, vp).view.x, KEY_PAN_STEP);
  assert.equal(keyboardMapAction(zero, 'ArrowDown', layout, vp).view.y, -KEY_PAN_STEP);
  assert.equal(keyboardMapAction(zero, 'ArrowUp', layout, vp).view.y, KEY_PAN_STEP);
  assert.equal(keyboardMapAction(zero, '+', layout, vp).view.zoom, ZOOM_FACTOR);
  assert.equal(keyboardMapAction(zero, '=', layout, vp).view.zoom, ZOOM_FACTOR);
  assert.equal(keyboardMapAction(zero, '-', layout, vp).view.zoom, 1 / ZOOM_FACTOR);
  assert.deepEqual(keyboardMapAction(zero, '0', layout, vp).view, fitView(zero, layout, vp));
  const keyLock = keyboardMapAction(zero, 'l', layout, vp);
  assert.equal(keyLock.handled, true);
  assert.equal(keyLock.view.locked, true);
  assert.equal(keyboardMapAction(keyLock.view, 'L', layout, vp).view.locked, false);
  assert.equal(keyboardMapAction(locked, 'ArrowRight', layout, vp).view.x, 0, 'locked map ignores pan keys');
  assert.equal(keyboardMapAction(locked, '+', layout, vp).view.zoom, 1, 'locked map ignores zoom keys');
  assert.deepEqual(keyboardMapAction(locked, '0', layout, vp).view, locked, 'locked map ignores fit');
  const unknown = keyboardMapAction(zero, 'x', layout, vp);
  assert.equal(unknown.handled, false);
  assert.deepEqual(unknown.view, zero);

  // A locked map disables zoom in, zoom out and fit; lock stays pressable.
  const lockedHtml = renderToStaticMarkup(
    createElement(MapView, { target: quizMap.target, map: quizMap, initial_view: { locked: true } }),
  );
  assert.ok(lockedHtml.includes(`aria-label="${MAP_LABELS.unlock}"`));
  assert.ok(lockedHtml.includes('aria-pressed="true"'));
  assert.equal((lockedHtml.match(/disabled=""/g) ?? []).length, 3, 'zoom in, zoom out and fit are disabled while locked');
  assert.ok(lockedHtml.includes('data-locked="true"'));
});

type Fire = (target: FakeElement, type: string, fields?: Record<string, unknown>) => Promise<{ defaultPrevented: boolean }>;
type Mounted = {
  canvas: FakeElement;
  fire: Fire;
  press: (action: string) => Promise<unknown>;
  view: () => string;
  one: (name: string, value: string) => FakeElement;
};

// The map mounted by react-dom. An event goes in at the root, as a browser's
// does, so React itself finds the control, bubbles, and skips a disabled button.
async function withMountedMap(props: Partial<MapViewProps>, look: (map: Mounted) => Promise<void>): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = ['document', 'window', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = names.map((name) => [name, globals[name]] as const);
  Object.assign(globals, installFakeDom(), { IS_REACT_ACT_ENVIRONMENT: true });
  const document = globals.document as ReturnType<typeof installFakeDom>['document'];
  const container = document.createElement('div');
  const listeners: Array<[string, boolean, (event: unknown) => void]> = [];
  Object.assign(container, {
    addEventListener: (type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) =>
      listeners.push([type, typeof options === 'object' ? options.capture === true : options === true, listener]),
  });
  document.body.appendChild(container);
  const all = (node: FakeElement): FakeElement[] =>
    (node.children as FakeElement[]).flatMap((child) => [child, ...all(child)]);
  const one = (name: string, value: string) => {
    const found = all(container).filter((entry) => entry.getAttribute(name) === value);
    assert.equal(found.length, 1, `one ${name}="${value}" is on screen`);
    return found[0];
  };
  const fire: Fire = async (target, type, fields = {}) => {
    const event = {
      type,
      target,
      button: 0,
      defaultPrevented: false,
      preventDefault: () => void (event.defaultPrevented = true),
      stopPropagation() {},
      ...fields,
    };
    await act(async () => {
      for (const capture of [true, false]) {
        for (const [name, atCapture, listener] of listeners) if (name === type && atCapture === capture) listener(event);
      }
    });
    return event;
  };
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => root.render(createElement(MapView, { target: f70QuizMap.target, map: f70QuizMap, ...props })));
    const canvas = one('aria-label', MAP_LABELS.canvas);
    Object.assign(canvas, { getBoundingClientRect: () => ({ left: 10, top: 20 }) });
    await look({
      canvas,
      fire,
      one,
      press: (action) => fire(one('data-map-action', action), 'click'),
      view: () => {
        const world = all(canvas).find((entry) => entry.className === 'fs-map-world');
        return `${world?.style.transform}${world?.getAttribute('data-locked') === 'true' ? ' locked' : ''}`;
      },
    });
  } finally {
    await act(async () => root.unmount());
    for (const [name, value] of saved) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
}

const at = (x: number, y: number, zoom: number) => `translate(${x}px, ${y}px) scale(${zoom})`;
const START = { initial_view: { zoom: 1, x: 0, y: 0 } };
const FITTED = fitView(initialMapView(), layoutMap(f70QuizMap), DEFAULT_VIEWPORT);

test('F85-A2: each of the four buttons, pressed on the mounted map, moves or locks the view', async () => {
  await withMountedMap({}, async ({ view }) => {
    assert.equal(view(), at(FITTED.x, FITTED.y, FITTED.zoom), 'the map opens fitted');
  });
  await withMountedMap(START, async ({ press, view, one }) => {
    await press('zoom-in');
    assert.equal(view(), at(-120, -65, 1.25));
    await press('fit');
    assert.equal(view(), at(FITTED.x, FITTED.y, FITTED.zoom));
    await press('lock');
    const locked = `${at(FITTED.x, FITTED.y, FITTED.zoom)} locked`;
    assert.equal(view(), locked);
    assert.equal(one('data-map-action', 'lock').getAttribute('aria-label'), MAP_LABELS.unlock);
    for (const action of ['zoom-in', 'zoom-out', 'fit']) {
      await press(action);
      assert.equal(view(), locked, `${action} does nothing while locked`);
    }
    await press('lock');
    assert.equal(view(), at(FITTED.x, FITTED.y, FITTED.zoom), 'pressed again, it unlocks');
  });
  await withMountedMap(START, async ({ press, view }) => {
    await press('zoom-out');
    assert.equal(view(), at(96, 52, 0.8));
  });
});

test('F85-A2: the arrow, zoom, fit and lock keys work on the mounted map', async () => {
  await withMountedMap(START, async ({ canvas, fire, view }) => {
    const seen: string[] = [];
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', '+', '-', '0', 'l', 'ArrowRight', '+', 'L']) {
      assert.equal((await fire(canvas, 'keydown', { key })).defaultPrevented, true, `${key} does not also scroll the page`);
      seen.push(view());
    }
    const fitted = at(FITTED.x, FITTED.y, FITTED.zoom);
    assert.deepEqual(seen, [
      at(-40, 0, 1),
      at(-40, -40, 1),
      at(0, -40, 1),
      at(0, 0, 1),
      at(-120, -65, 1.25),
      at(0, 0, 1),
      fitted,
      `${fitted} locked`,
      `${fitted} locked`,
      `${fitted} locked`,
      fitted,
    ]);
    assert.equal((await fire(canvas, 'keydown', { key: 'Tab' })).defaultPrevented, false, 'Tab still leaves the map');
  });
});

test('F85-A2: a drag, a two-finger pinch and the wheel move the mounted map', async () => {
  const point = (pointerId: number, clientX: number, clientY: number, pointerType = 'touch') => ({ pointerId, clientX, clientY, pointerType });
  for (const pointerType of ['mouse', 'touch']) {
    for (const end of ['pointerup', 'pointercancel']) {
      await withMountedMap(START, async ({ canvas, fire, view }) => {
        await fire(canvas, 'pointermove', point(1, 300, 300, pointerType));
        assert.equal(view(), at(0, 0, 1), 'moving without a press does nothing');
        await fire(canvas, 'pointerdown', point(1, 100, 100, pointerType));
        await fire(canvas, 'pointermove', point(1, 115, 95, pointerType));
        await fire(canvas, 'pointermove', point(1, 130, 90, pointerType));
        assert.equal(view(), at(30, -10, 1), `${pointerType} drag pans`);
        await fire(canvas, end, point(1, 130, 90, pointerType));
        await fire(canvas, 'pointermove', point(1, 300, 300, pointerType));
        assert.equal(view(), at(30, -10, 1), `${end} ends the drag`);
      });
    }
  }
  await withMountedMap(START, async ({ canvas, fire, view, press, one }) => {
    // Fingers 100 apart, then 200 apart: twice as large about the point between them.
    await fire(canvas, 'pointerdown', point(1, 110, 120));
    await fire(canvas, 'pointerdown', point(2, 210, 120));
    await fire(canvas, 'pointermove', point(2, 310, 120));
    assert.equal(view(), at(-150, -100, 2), 'the pinch zooms');
    await fire(canvas, 'pointerup', point(2, 310, 120));
    await fire(canvas, 'pointerup', point(1, 110, 120));
    await fire(canvas, 'pointerdown', point(3, 100, 100));
    await fire(canvas, 'pointermove', point(3, 105, 100));
    assert.equal(view(), at(-145, -100, 2), 'one finger pans again after a pinch');
    await fire(canvas, 'pointerup', point(3, 105, 100));

    const box = one('data-box-id', 'step:q1');
    Object.assign(box, { closest: () => box });
    await fire(box, 'pointerdown', point(4, 100, 100));
    await fire(canvas, 'pointermove', point(4, 200, 200));
    assert.equal(view(), at(-145, -100, 2), 'a press on a box is not a drag');

    await press('lock');
    await fire(canvas, 'pointerdown', point(5, 100, 100));
    await fire(canvas, 'pointermove', point(5, 200, 200));
    await fire(canvas, 'wheel', { deltaY: 120, clientX: 210, clientY: 170 });
    assert.equal(view(), `${at(-145, -100, 2)} locked`, 'a locked map stays');
  });
  await withMountedMap(START, async ({ canvas, fire, view }) => {
    await fire(canvas, 'wheel', { deltaY: -120, clientX: 210, clientY: 120 });
    assert.equal(view(), at(-50, -25, 1.25), 'the wheel zooms about the pointer');
  });
});

test('F85-A2: a box pressed on the mounted map, or in its list, opens its address once', async () => {
  const opened: unknown[] = [];
  const page = '/p/run-a/run-a%3Asolo%3AA';
  const link = (list: FakeElement) => list.children[0] as FakeElement;
  await withMountedMap({ on_open: (box, href) => opened.push([box.box_id, href]) }, async ({ fire, one }) => {
    assert.equal((await fire(one('data-box-id', 'audience:solo'), 'click')).defaultPrevented, true);
    assert.equal((await fire(link(one('data-list-box-id', 'step:q2')), 'click')).defaultPrevented, true);
  });
  await withMountedMap({ navigate: (href) => opened.push(href) }, async ({ fire, one }) => {
    assert.equal((await fire(one('data-box-id', 'audience:solo'), 'click')).defaultPrevented, true);
  });
  assert.deepEqual(opened, [['audience:solo', page], ['step:q2', '/q/run-a%3Aquiz?step=q2'], page]);
  await withMountedMap({}, async ({ fire, one }) => {
    const box = one('data-box-id', 'audience:solo');
    assert.equal((await fire(box, 'click')).defaultPrevented, false, 'with no host the link itself opens');
    assert.equal(box.getAttribute('href'), page);
  });
});

// ---------------------------------------------------------------------------
// F85-A3 — the same boxes and connections are available as a plain list for
// screen readers.
// ---------------------------------------------------------------------------

test('F85-A3: the same boxes and connections are a plain list for screen readers', () => {
  for (const [name, map] of ALL_MAPS) {
    const html = renderMap(map);
    const listAt = html.indexOf('data-map-list="true"');
    assert.ok(listAt > 0, `${name}: the plain list is drawn`);
    assert.ok(html.includes(`aria-label="${MAP_LABELS.list}"`));
    assert.ok(html.includes(`aria-label="${MAP_LABELS.region}"`));
    assert.ok(html.indexOf('data-map-stage="true"') < listAt, `${name}: the list sits under the map`);
    const list = html.slice(listAt);

    // Every box, in F70 order, with number, name, state and picture line.
    const listedBoxIds = [...list.matchAll(/data-list-box-id="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(listedBoxIds, map.boxes.map((box) => box.box_id), `${name}: the list has every box once`);
    for (const box of map.boxes) {
      const at = list.indexOf(`data-list-box-id="${box.box_id}"`);
      const li = list.slice(at, list.indexOf('</li>', at));
      assert.ok(li.includes(`>${box.box_number}. ${box.box_name}</a>`), `${name}: list box number and name`);
      assert.ok(li.includes(`— ${box.state} · ${pictureLabel(box)}`), `${name}: list box state and picture line`);
      assert.ok(li.includes(`href="${boxHref(map.target, box)}"`), `${name}: list box opens the same step or page`);
    }

    // Every connection, in F70 order, with both names and its label.
    const listedConnections = [...list.matchAll(/data-list-connection="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(
      listedConnections,
      map.connections.map((connection) => `${connection.from_box_id} to ${connection.to_box_id}`),
      `${name}: the list has every connection once`,
    );
    const lines = connectionLines(map);
    assert.equal(lines.length, map.connections.length);
    for (const line of lines) {
      assert.ok(list.includes(`${line.from_name} → ${line.to_name}: ${line.label}`), `${name}: list line "${line.label}"`);
    }
    assert.equal((html.match(/data-map-list="true"/g) ?? []).length, 1, `${name}: one plain list`);
  }

  // Connection names come from the map's own boxes, in the connection's own words.
  const lines = connectionLines(quizMap);
  assert.deepEqual(lines[0], {
    from_box_id: 'box_step_1',
    to_box_id: 'box_step_2',
    from_name: 'Question one',
    to_name: 'Question two',
    label: 'Answer: Yes',
  });
  assert.deepEqual(lines[2], {
    from_box_id: 'box_step_2',
    to_box_id: 'box_end',
    from_name: 'Question two',
    to_name: 'Audience page: solo owners',
    label: 'Always',
  });

  // The phone form hides the overview and keeps the list underneath.
  assert.match(MAP_CSS, /@media \(max-width: 767px\) \{[\s\S]*?\.fs-map-overview \{ display: none; \}/);
  assert.ok(MAP_CSS.includes('.fs-map-canvas { height: 420px; }'));
  assert.ok(MAP_CSS.includes('.fs-map-list'));
});

// ---------------------------------------------------------------------------
// F85-A4 — the map stores nothing and changes nothing; no line can be drawn
// or removed by hand.
// ---------------------------------------------------------------------------

test('F85-A4: the map stores nothing and changes nothing; no line can be drawn or removed by hand', () => {
  // Neither file keeps state on the device, calls a store or writes anything.
  for (const [label, source] of [['lib/map.ts', mapSource], ['MapView.tsx', viewSource]] as const) {
    for (const forbidden of [
      'localStorage',
      'sessionStorage',
      'document.cookie',
      'indexedDB',
      'supabase',
      'createClient',
      'writeFile',
      'appendFile',
      'fetch(',
    ]) {
      assert.equal(source.includes(forbidden), false, `${label} touches no storage (${forbidden})`);
    }
    // No hand-drawn line: no connection-editing callback or handler anywhere.
    for (const forbidden of [
      'onConnect',
      'addEdge',
      'removeEdge',
      'deleteEdge',
      'insertEdge',
      'onNodesChange',
      'onEdgesChange',
      'onNodeDrag',
      'ConnectionMode',
    ]) {
      assert.equal(source.includes(forbidden), false, `${label} cannot draw or remove a line by hand (${forbidden})`);
    }
  }

  // The only command is F70's no-model read of the target; nothing else is sent.
  assert.equal(MAP_READ_COMMAND, 'map.read');
  const command = mapReadCommand(f70QuizMap.target);
  assert.deepEqual(command, {
    action: 'map.read',
    inputs: { target: { target_kind: 'quiz', target_id: 'run-a:quiz' } },
  });
  assert.deepEqual(Object.keys(command.inputs), ['target']);
  for (const writeAction of ["'page.", "'campaign.", "'approval.", "'quiz.", "'design.", "'tile."]) {
    assert.equal(mapSource.includes(writeAction), false, `lib/map.ts names no ${writeAction} command`);
  }

  // Helpers, the command result reader and drawing never change the payload.
  const frozen = deepFreeze(JSON.parse(JSON.stringify(f70CampaignMap)) as MapPayload);
  const before = JSON.stringify(frozen);
  layoutMap(frozen);
  connectionLines(frozen);
  boxHref(frozen.target, frozen.boxes[0]);
  pictureLabel(frozen.boxes[0]);
  mapReadCommand(frozen.target);
  mapFromCommandResult({ state: 'done', details: frozen });
  const html = renderMap(frozen);
  assert.equal(JSON.stringify(frozen), before, 'the map payload is untouched');
  assert.ok(html.includes('data-map-stage="true"'));
  assert.equal(renderMap(f70QuizMap), renderMap(f70QuizMap), 'two renders are identical: nothing kept between them');

  // No form field and only the four view controls: nothing to draw or remove a line with.
  const quizHtml = renderMap(quizMap);
  assert.equal((quizHtml.match(/<button/g) ?? []).length, 4);
  for (const tag of ['<input', '<select', '<textarea']) {
    assert.equal(quizHtml.includes(tag), false, `the map draws no ${tag}`);
  }
  for (const word of ['Add line', 'Remove line', 'Draw line', 'Connect boxes', 'Delete line']) {
    assert.equal(quizHtml.includes(word), false, `no "${word}" control`);
  }
  for (const action of ['zoom-in', 'zoom-out', 'lock', 'fit']) {
    assert.equal((quizHtml.match(new RegExp(`data-map-action="${action}"`, 'g')) ?? []).length, 1);
  }

  // Every line drawn comes from the payload: none in, none drawn.
  const noLines = { ...quizMap, connections: [] };
  const noLinesHtml = renderMap(noLines);
  assert.equal((noLinesHtml.match(/data-edge-from=/g) ?? []).length, 0, 'a map with no connections draws no line');
  assert.equal((noLinesHtml.match(/class="fs-map-edge"/g) ?? []).length, 0);
  assert.ok(noLinesHtml.includes('No connections yet.'));
  assert.equal((noLinesHtml.match(/data-box-id="/g) ?? []).length, quizMap.boxes.length, 'the boxes stay');

  // Reading the map: F70's Result shape and a plain payload both check out;
  // refusals come back as a plain message and drawing stops.
  assert.deepEqual(mapFromCommandResult({ state: 'done', details: f70QuizMap }), { ok: true, map: f70QuizMap });
  assert.deepEqual(mapFromCommandResult(f70QuizMap), { ok: true, map: f70QuizMap });
  assert.deepEqual(mapFromCommandResult({ ok: true, map: f70QuizMap }), { ok: true, map: f70QuizMap });
  assert.deepEqual(mapFromCommandResult({ state: 'refused', message: 'there is no quiz stored for this campaign' }), {
    ok: false,
    message: 'there is no quiz stored for this campaign',
  });
  assert.deepEqual(mapFromCommandResult({ state: 'done', details: null }), { ok: false, message: MAP_LOAD_ERROR });
  assert.deepEqual(mapFromCommandResult('not a map'), { ok: false, message: MAP_LOAD_ERROR });

  // With no payload and no reader, the map says so in plain words and changes nothing.
  const emptyHtml = renderToStaticMarkup(createElement(MapView, { target: quizMap.target }));
  assert.ok(emptyHtml.includes('No map to show yet'));
  assert.equal(emptyHtml.includes('data-map-stage="true"'), false);
});
