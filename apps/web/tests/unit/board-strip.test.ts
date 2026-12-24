import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeDom } from '../setup/fake-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  BOARD_LANE_LABELS,
  BOARD_STAGES,
  BOARD_STRIP_UNCONNECTED_LINE,
  OWNER_BLOCK_LINE,
  SYSTEM_BLOCK_LINE,
  boardStripEventQuery,
  boardUrlFor,
  buildBoardStripModel,
  deriveBoardStrip,
  resultRefReachable,
  type BoardStripEvent,
} from '../../src/lib/board-strip';
import { PathnameContext, SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { BoardStripSlot } from '../../src/components/board-strip/BoardStripSlot';
import { BoardStrip, BOARD_STRIP_CSS, type BoardStripProps } from '../../src/components/board-strip/BoardStrip';

const here = dirname(fileURLToPath(import.meta.url));
const samplePath = join(here, '../../src/components/board-strip/board-strip-events.sample.json');
// Command Center's tests/unit/funnel-board.test.ts applies a byte-identical copy
// (tests/fixtures/board-strip-events.sample.json) to the real board writer (K01).
const SAMPLE = JSON.parse(readFileSync(samplePath, 'utf8')) as BoardStripEvent[];
const SAMPLE_SHA256 = 'c281507970bec2adcb80f32ebc73583051e374a0508b37273b003cb545f5e95a';

const RUN = 'run_demo_1';
// The one run file of the sample that exists; follow-up/missing.html does not.
const RESULT_FILE = 'runs/company_placeholder/run_demo_1/plan/page-plan.json';
const resultReachable = (ref: string) => ref === RESULT_FILE;

function makeEvent(overrides: Record<string, unknown> = {}): BoardStripEvent {
  return {
    schema_version: '1.0',
    client_id: 'company_placeholder',
    workspace_id: 'company_placeholder-workspace',
    location_id: 'location_placeholder',
    run_id: RUN,
    event_id: 'event_x',
    occurred_at: '2026-12-22T15:00:00Z',
    event_type: 'step',
    step: 'page.assemble',
    state: 'now',
    line: 'A plain stored line.',
    stage: 'plan',
    stage_state: 'working',
    origin: { door: 'app' },
    seq: 1,
    ...overrides,
  };
}

function render(props: Partial<BoardStripProps> = {}): string {
  return renderToStaticMarkup(
    createElement(BoardStrip, {
      campaign_run_id: RUN,
      paired_board_url: null,
      resultReachable,
      ...props,
    } as BoardStripProps),
  );
}

// ---------------------------------------------------------------------------
// F113-A1 — same stages and states phase one's board piece gives for a stored
// set of events (the same sample file is used by both tests).
// ---------------------------------------------------------------------------

test('F113-A1: the strip gives the same stages and states as phase one\'s board piece for the sample file', () => {
  assert.equal(createHash('sha256').update(readFileSync(samplePath)).digest('hex'), SAMPLE_SHA256, 'change Command Center\'s copy of the sample too');
  assert.ok(Array.isArray(SAMPLE) && SAMPLE.length === 8, 'the shared sample holds the stored events');
  assert.ok(SAMPLE.every((event) => event.run_id === RUN && typeof event.event_id === 'string'));

  // Phase one's board writer (K01) reads: working -> in_progress; checking ->
  // testing, shown in Review; waiting_on_owner -> blocked "we need something
  // from you"; failed -> blocked (OWNER with an approval, else SYSTEM "our
  // side"); done -> done only when the result_ref can be opened. A stage card
  // is made by its first valid event; a later event replaces its state; a
  // replayed event_id changes nothing.
  const k01Lanes: Record<string, keyof typeof BOARD_LANE_LABELS> = {
    working: 'in_progress',
    checking: 'review',
    waiting_on_owner: 'blocked',
    failed: 'blocked',
    done: 'done',
  };
  assert.deepEqual(
    Object.keys(k01Lanes).map((state) => BOARD_LANE_LABELS[k01Lanes[state]]),
    ['In Progress', 'Review', 'Blocked', 'Blocked', 'Done'],
  );

  const { stages, cancelled } = deriveBoardStrip(SAMPLE, { campaign_run_id: RUN, resultReachable });
  assert.equal(cancelled, false);
  assert.deepEqual(stages.map((s) => s.stage), ['plan', 'ads', 'pictures', 'pages', 'follow-up']);
  assert.deepEqual(stages.map((s) => s.title), ['Plan', 'Ads', 'Pictures', 'Pages', 'Follow-up and tracking']);
  assert.deepEqual(stages.map((s) => s.state), ['done', 'review', 'blocked', 'blocked', 'in_progress']);
  assert.deepEqual(stages.map((s) => s.label), ['Done', 'Review', 'Blocked', 'Blocked', 'In Progress']);
  assert.equal(stages[0].detail, null, 'plan is done: its run file can be opened');
  assert.equal(stages[1].detail, null, 'ads checking shows in Review');
  assert.equal(stages[2].detail, OWNER_BLOCK_LINE, 'pictures waits on the owner');
  assert.equal(stages[3].detail, SYSTEM_BLOCK_LINE, 'pages failed without an approval is our side');
  assert.equal(stages[4].detail, null, 'follow-up done with a workspace file nobody can open stays In Progress');
  assert.ok(stages.every((stage) => !stage.archived));
  assert.equal(
    deriveBoardStrip(SAMPLE, { campaign_run_id: RUN, resultReachable: () => false }).stages[0].state,
    'in_progress',
    'with its run file gone the plan is not Done',
  );

  // A card exists only once its stage has a valid event: the first four events
  // have made plan, ads and pictures only.
  const early = deriveBoardStrip(SAMPLE.slice(0, 4), { campaign_run_id: RUN });
  assert.deepEqual(early.stages.map((s) => [s.stage, s.state]), [
    ['plan', 'done'],
    ['ads', 'review'],
    ['pictures', 'blocked'],
  ]);

  // A replayed event id changes nothing, the same as K01's replay marker.
  const replayed = deriveBoardStrip([...SAMPLE, SAMPLE[1]], { campaign_run_id: RUN, resultReachable });
  assert.deepEqual(
    replayed.stages.map((s) => [s.stage, s.state, s.label, s.detail]),
    stages.map((s) => [s.stage, s.state, s.label, s.detail]),
  );

  // The part draws the same stages and words, in board order.
  const html = render({ events: SAMPLE, paired_board_url: 'https://command.example.com' });
  let last = -1;
  for (const stage of BOARD_STAGES) {
    const at = html.indexOf(`>${stage.title}<`);
    assert.ok(at > last, `${stage.title} is drawn in board order`);
    last = at;
  }
  for (const word of ['Done', 'Review', 'Blocked', 'In Progress', OWNER_BLOCK_LINE, SYSTEM_BLOCK_LINE]) {
    assert.ok(html.includes(word), `the board's word ${word} is drawn`);
  }
  assert.equal((html.match(/<li /g) ?? []).length, 5);
});

test('F113-A1: derivation follows the board writer on invalid events, result rules, stored order and cancel', () => {
  assert.deepEqual(deriveBoardStrip([], { campaign_run_id: RUN }).stages, []);

  // No card for a card event, an unknown stage, an unknown stage state, a
  // missing event id or another campaign.
  const ignored = [
    makeEvent({ event_id: 'bad1', event_type: 'card' }),
    makeEvent({ event_id: 'bad2', stage: 'reports' }),
    makeEvent({ event_id: 'bad3', stage_state: 'paused' }),
    makeEvent({ event_id: '', stage: 'plan' }),
    makeEvent({ event_id: 'bad5', run_id: 'run_other' }),
  ];
  assert.deepEqual(deriveBoardStrip(ignored, { campaign_run_id: RUN }), { stages: [], cancelled: false });

  // Done counts only when the result can be opened (K01-A3).
  const doneWith = (ref: unknown, id: string) =>
    deriveBoardStrip(
      [
        makeEvent({ event_id: `${id}_w`, seq: 1, stage: 'plan', stage_state: 'working' }),
        makeEvent({ event_id: `${id}_d`, seq: 2, stage: 'plan', stage_state: 'done', result_ref: ref }),
      ],
      { campaign_run_id: RUN },
    ).stages[0].state;
  for (const bad of [undefined, '', 'http://example.com/a', '../outside.html', '/tmp/file.html', '~/.page.html', 'a:b', 'https://bad host/a']) {
    assert.equal(doneWith(bad, 'bad'), 'in_progress', `refused result ${String(bad)}`);
  }
  assert.equal(doneWith('https://example.com/live', 'ok1'), 'done');
  assert.equal(doneWith('plan.html', 'ok2'), 'in_progress', 'a workspace file nobody checked is not Done');

  // The app cannot stat Command Center's workspace folder; a host check can say.
  const workspaceResult = [makeEvent({ event_id: 'ws_d', stage: 'plan', stage_state: 'done', result_ref: 'plan.html' })];
  assert.equal(deriveBoardStrip(workspaceResult, { campaign_run_id: RUN, resultReachable: () => false }).stages[0].state, 'in_progress');
  assert.equal(deriveBoardStrip(workspaceResult, { campaign_run_id: RUN, resultReachable: (ref) => ref === 'plan.html' }).stages[0].state, 'done');
  assert.equal(resultRefReachable('https://example.com/a'), true);
  assert.equal(resultRefReachable('plan.html'), false);
  assert.equal(resultRefReachable('../plan.html'), false);
  assert.equal(resultRefReachable('plan.html', () => { throw new Error('no folder'); }), false);

  // Every state moves to every other by the board's own mapping, and a block
  // clears when the stage moves on.
  const moves = [
    makeEvent({ event_id: 'm1', seq: 1, stage: 'ads', stage_state: 'waiting_on_owner', approval_id: 'approval_1' }),
    makeEvent({ event_id: 'm2', seq: 2, stage: 'pictures', stage_state: 'failed' }),
    makeEvent({ event_id: 'm3', seq: 3, stage: 'pages', stage_state: 'failed', approval_id: 'approval_2' }),
    makeEvent({ event_id: 'm4', seq: 4, stage: 'ads', stage_state: 'working' }),
    makeEvent({ event_id: 'm5', seq: 5, stage: 'pictures', stage_state: 'checking' }),
    makeEvent({ event_id: 'm6', seq: 6, stage: 'pages', stage_state: 'done', result_ref: 'https://example.com/pages' }),
  ];
  assert.deepEqual(
    deriveBoardStrip(moves, { campaign_run_id: RUN }).stages.map((s) => [s.stage, s.state, s.detail]),
    [
      ['ads', 'in_progress', null],
      ['pictures', 'review', null],
      ['pages', 'done', null],
    ],
  );

  // A replayed event id with different content changes nothing.
  const replay = deriveBoardStrip(
    [
      makeEvent({ event_id: 'r1', seq: 1, stage: 'plan', stage_state: 'done', result_ref: 'https://example.com/a' }),
      makeEvent({ event_id: 'r1', seq: 2, stage: 'plan', stage_state: 'failed' }),
    ],
    { campaign_run_id: RUN },
  );
  assert.equal(replay.stages[0].state, 'done');

  // Stored order is seq order (K01's arrival order), not the order of a caller's list.
  const ordered = deriveBoardStrip(
    [
      makeEvent({ event_id: 'o2', seq: 2, stage: 'plan', stage_state: 'working' }),
      makeEvent({ event_id: 'o1', seq: 1, stage: 'plan', stage_state: 'done', result_ref: 'https://example.com/a' }),
    ],
    { campaign_run_id: RUN },
  );
  assert.equal(ordered.stages[0].state, 'in_progress', 'seq 2 working is stored after seq 1 done');

  // Stages come out in board order even when their first events arrive out of order.
  const boardOrder = deriveBoardStrip(
    [
      makeEvent({ event_id: 'b1', seq: 1, stage: 'pages', stage_state: 'working' }),
      makeEvent({ event_id: 'b2', seq: 2, stage: 'ads', stage_state: 'working' }),
    ],
    { campaign_run_id: RUN },
  );
  assert.deepEqual(boardOrder.stages.map((s) => s.stage), ['ads', 'pages']);

  // F105's flattened LiveEvent (event JSON in body) and a raw stored row (JSON in text).
  const live = {
    event_id: 'live_1',
    company_id: 'company_placeholder',
    run_id: RUN,
    event_type: 'step',
    seq: 1,
    occurred_at: '2026-12-22T14:30:01Z',
    body: { event_type: 'step', run_id: RUN, event_id: 'live_1', stage: 'plan', stage_state: 'working', line: 'Working.' },
  };
  const rawRow = {
    event_id: 'raw_1',
    client_id: 'company_placeholder',
    run_id: RUN,
    kind: 'step_event',
    seq: 2,
    occurred_at: '2026-12-22T14:30:02Z',
    text: JSON.stringify({ event_type: 'step', run_id: RUN, event_id: 'raw_1', stage: 'ads', stage_state: 'checking', line: 'Checking.' }),
  };
  assert.deepEqual(
    deriveBoardStrip([rawRow, live], { campaign_run_id: RUN }).stages.map((s) => [s.stage, s.state]),
    [['plan', 'in_progress'], ['ads', 'review']],
  );

  // Cancel archives open stage cards and leaves done ones; later events are ignored.
  const cancelledEvents = [
    makeEvent({ event_id: 'c1', seq: 1, stage: 'plan', stage_state: 'done', result_ref: 'https://example.com/plan' }),
    makeEvent({ event_id: 'c2', seq: 2, stage: 'ads', stage_state: 'working' }),
    makeEvent({ event_id: 'c3', seq: 3, stage: 'pictures', stage_state: 'waiting_on_owner' }),
    makeEvent({ event_id: 'c4', seq: 4, stage: 'follow-up', stage_state: 'cancelled', line: 'Cancelled by the owner.' }),
    makeEvent({ event_id: 'c5', seq: 5, stage: 'ads', stage_state: 'done', result_ref: 'https://example.com/ads' }),
  ];
  const afterCancel = deriveBoardStrip(cancelledEvents, { campaign_run_id: RUN });
  assert.equal(afterCancel.cancelled, true);
  assert.deepEqual(
    afterCancel.stages.map((s) => [s.stage, s.archived, s.state]),
    [['plan', false, 'done'], ['ads', true, 'in_progress'], ['pictures', true, 'blocked']],
  );
  const cancelledHtml = render({ events: cancelledEvents });
  assert.ok(cancelledHtml.includes('Plan'));
  assert.ok(!cancelledHtml.includes('data-stage="ads"'));
  assert.ok(!cancelledHtml.includes('data-stage="pictures"'));

  // A cancel before any card exists archives nothing and starts nothing (K01 edge).
  const cancelFirst = deriveBoardStrip(
    [
      makeEvent({ event_id: 'cf1', seq: 1, stage: 'plan', stage_state: 'cancelled' }),
      makeEvent({ event_id: 'cf2', seq: 2, stage: 'plan', stage_state: 'working' }),
    ],
    { campaign_run_id: RUN },
  );
  assert.equal(cancelFirst.cancelled, false);
  assert.deepEqual(cancelFirst.stages.map((s) => [s.stage, s.state]), [['plan', 'in_progress']]);
});

// ---------------------------------------------------------------------------
// F113-A2 — with no paired Command Center the link is not shown and nothing errors.
// ---------------------------------------------------------------------------

test('F113-A2: with no paired Command Center the link is not shown and nothing errors', () => {
  assert.equal(boardUrlFor(null, RUN), null);
  assert.equal(boardUrlFor(undefined, RUN), null);
  assert.equal(boardUrlFor('', RUN), null);
  assert.equal(boardUrlFor('not-a-url', RUN), null);
  assert.equal(boardUrlFor('http://command.example.com', RUN), null);
  assert.equal(boardUrlFor('javascript:alert(1)', RUN), null);
  assert.equal(boardUrlFor('https://command.example.com', ''), null);
  assert.equal(boardUrlFor('https://command.example.com', RUN), 'https://command.example.com/tasks/all?campaign=run_demo_1');
  assert.equal(boardUrlFor('https://command.example.com/tasks/all', RUN), 'https://command.example.com/tasks/all?campaign=run_demo_1');
  assert.equal(
    boardUrlFor('https://command.example.com/funnel-studio?campaign=old', RUN),
    'https://command.example.com/funnel-studio?campaign=run_demo_1',
  );

  for (const unpaired of [null, undefined, '', 'not-a-url', 'http://command.example.com']) {
    const html = render({ events: SAMPLE, paired_board_url: unpaired as string | null | undefined });
    assert.ok(!html.includes('Open on the board'), `no link for ${String(unpaired)}`);
    assert.ok(!html.includes('href='), `no anchor for ${String(unpaired)}`);
    assert.ok(html.includes(BOARD_STRIP_UNCONNECTED_LINE), 'the strip says the board is not connected');
    assert.ok(html.includes('Pictures') && html.includes(OWNER_BLOCK_LINE), 'stages still draw without error');
  }

  // A missing prop, not just a null one, is safe.
  assert.doesNotThrow(() =>
    renderToStaticMarkup(
      createElement(BoardStrip, { campaign_run_id: RUN, events: SAMPLE } as unknown as BoardStripProps),
    ),
  );

  const model = buildBoardStripModel(SAMPLE, { campaign_run_id: RUN, paired_board_url: null });
  assert.equal(model.board_url, null);
  assert.equal(model.board_connected, false);

  const paired = render({ events: SAMPLE, paired_board_url: 'https://command.example.com' });
  assert.ok(paired.includes('Open on the board'));
  assert.ok(paired.includes('href="https://command.example.com/tasks/all?campaign=run_demo_1"'));
  assert.ok(paired.includes('rel="noopener noreferrer"'));
  assert.ok(!paired.includes(BOARD_STRIP_UNCONNECTED_LINE));

  const pairedPath = render({ events: SAMPLE, paired_board_url: 'https://command.example.com/funnel-studio' });
  assert.ok(pairedPath.includes('href="https://command.example.com/funnel-studio?campaign=run_demo_1"'));

  const empty = render({ events: [] });
  assert.ok(empty.includes('No stages yet.'));
  assert.ok(!empty.includes('Open on the board'));
});

// ---------------------------------------------------------------------------
// F113-A3 — at 390 pixels it is one column with no sideways scroll.
// ---------------------------------------------------------------------------

test('F113-A3: at 390 pixels it is one column with no sideways scroll', () => {
  const html = render({ events: SAMPLE, paired_board_url: 'https://command.example.com' });

  // One list, one item per stage, in board order; state in words, never colour alone.
  assert.equal((html.match(/<ol /g) ?? []).length, 1);
  assert.equal((html.match(/<li /g) ?? []).length, 5);
  let last = -1;
  for (const stage of BOARD_STAGES) {
    const at = html.indexOf(`data-stage="${stage.key}"`);
    assert.ok(at > last, `${stage.key} in board order`);
    last = at;
  }
  for (const word of ['Done', 'Review', 'Blocked', 'In Progress', OWNER_BLOCK_LINE]) {
    assert.ok(html.includes(word), `${word} is written`);
  }
  assert.equal((html.match(/<button|<input|<select|<textarea/g) ?? []).length, 0, 'the strip has no controls but its link');
  assert.ok(!/tabindex="[1-9]/.test(html), 'no positive tabindex');

  // Same 767px phone breakpoint as F65: the strip collapses to one column.
  assert.ok(BOARD_STRIP_CSS.includes('@media (max-width: 767px)'));
  const phoneRules = BOARD_STRIP_CSS.slice(BOARD_STRIP_CSS.indexOf('@media (max-width: 767px)'));
  assert.ok(phoneRules.includes('.fs-board-strip-stages'));
  assert.ok(phoneRules.includes('grid-auto-flow: row'));
  assert.ok(phoneRules.includes('grid-template-columns: minmax(0, 1fr)'));
  assert.ok(phoneRules.includes('.fs-board-strip-stage { width: 100%; }'));

  // No sideways scroll: every layer can shrink and wrap, and nothing scrolls or nowraps.
  assert.ok(BOARD_STRIP_CSS.includes('min-width: 0'));
  assert.ok(BOARD_STRIP_CSS.includes('max-width: 100%'));
  assert.ok(BOARD_STRIP_CSS.includes('overflow-wrap: anywhere'));
  assert.ok(!/overflow-x\s*:\s*(auto|scroll)/.test(BOARD_STRIP_CSS));
  assert.ok(!/white-space\s*:\s*nowrap/.test(BOARD_STRIP_CSS));
  assert.ok(!/(?<![-a-z])width\s*:\s*\d{3,}px/.test(BOARD_STRIP_CSS));

  // The link is a keyboard-reachable anchor with the app focus ring.
  assert.match(
    html,
    /<a class="fs-board-strip-link" href="https:\/\/command\.example\.com\/tasks\/all\?campaign=run_demo_1" target="_blank" rel="noopener noreferrer">Open on the board<\/a>/,
  );
  assert.ok(BOARD_STRIP_CSS.includes('.fs-board-strip-link:focus-visible'));
  assert.ok(BOARD_STRIP_CSS.includes('outline: 2px solid var(--fs-focus)'));
});

// ---------------------------------------------------------------------------
// "It writes nothing" — read-only, no mutation, no write call.
// ---------------------------------------------------------------------------

test('F113: the strip writes nothing and cannot change its stored events', () => {
  const frozen = JSON.stringify(SAMPLE);
  buildBoardStripModel(SAMPLE, { campaign_run_id: RUN, paired_board_url: 'https://command.example.com' });
  assert.equal(JSON.stringify(SAMPLE), frozen, 'deriving does not mutate the events');

  const libSource = readFileSync(join(here, '../../src/lib/board-strip.ts'), 'utf8');
  const componentSource = readFileSync(join(here, '../../src/components/board-strip/BoardStrip.tsx'), 'utf8');
  for (const source of [libSource, componentSource]) {
    assert.ok(!/method\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/i.test(source), 'no write HTTP method');
    assert.ok(!/\.insert\(|\.update\(|\.upsert\(|\.delete\(/.test(source), 'no database write');
    assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(source), 'no stored side effect');
  }

  const html = render({ events: SAMPLE });
  assert.ok(!/<form|<button/i.test(html));
  assert.ok(!/method="post"/i.test(html));

  assert.deepEqual(boardStripEventQuery(RUN), { run_id: RUN, event_types: ['step'] });

  // The F105 live feed seam: server render uses the events already held and
  // starts nothing until the browser effect runs.
  let started = false;
  const feedHtml = renderToStaticMarkup(
    createElement(BoardStrip, {
      campaign_run_id: RUN,
      paired_board_url: null,
      resultReachable,
      feed: {
        events: SAMPLE,
        status: 'live',
        start: () => {
          started = true;
        },
        stop: () => {},
      },
    }),
  );
  assert.ok(feedHtml.includes('Pictures') && feedHtml.includes('Done'));
  assert.ok(feedHtml.includes('data-live-status="live"'));
  assert.equal(started, false, 'server render does not start the live feed');

  // The loader seam shows a loading line during server render; no error throws.
  const loadingHtml = render({ load: async () => SAMPLE });
  assert.ok(loadingHtml.includes('Loading the board strip...'));
  assert.ok(!loadingHtml.includes('Open on the board'));
});

// The frame's slot: the open campaign's stored steps and the paired address.
test('F113: the frame slot draws the strip of the open campaign and nothing when none is open', async () => {
  const { document, window } = installFakeDom();
  const requests: string[] = [];
  let openResults = [RESULT_FILE];
  const globals = globalThis as unknown as Record<string, unknown>;
  const session = JSON.parse(readFileSync(join(here, '../fixtures/session-answer.json'), 'utf8'));
  session.company.paired_command_center_url = 'https://command.example.com';
  const chat = {
    chat_id: 'chat_1',
    company_id: session.company.company_id,
    title: 'Spring',
    state: 'idle',
    last_activity_at: '2026-12-23T10:00:00Z',
    hidden: false,
    campaign_run_ids: [RUN],
    created_at: '2026-12-23T10:00:00Z',
  };
  const standIns: Record<string, unknown> = {
    document,
    window,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: unknown) => {
      requests.push(String(input));
      if (String(input) === '/api/session') return Response.json(session);
      if (String(input) === '/api/chats') return Response.json({ ok: true, chats: [chat] });
      return Response.json({ ok: true, run_id: RUN, events: SAMPLE, open_results: openResults });
    },
  };
  const saved = Object.keys(standIns).map((name) => [name, globals[name]] as const);
  Object.assign(globals, standIns);
  const drawAt = async (path: string, query = '') => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    requests.length = 0;
    await act(async () =>
      root.render(
        createElement(
          PathnameContext.Provider,
          { value: path },
          createElement(SearchParamsContext.Provider, { value: new URLSearchParams(query) }, createElement(BoardStripSlot)),
        ),
      ),
    );
    await act(async () => {
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const words = container.textContent ?? '';
    await act(async () => root.unmount());
    return words;
  };
  try {
    for (const [path, query] of [[`/p/${RUN}/page`, ''], ['/embed/pages', `campaign=${RUN}`], ['/c/chat_1', '']]) {
      const words = await drawAt(path, query);
      for (const word of ['Plan', 'Follow-up and tracking', 'Blocked', OWNER_BLOCK_LINE, 'Open on the board']) {
        assert.ok(words.includes(word), `${path} draws ${word}`);
      }
      assert.ok(requests.includes(`/api/events?run_id=${RUN}`), path);
    }
    // F113-A1: the slot passes on which run files open, so the plan is Done only with its file there.
    assert.ok((await drawAt(`/p/${RUN}/page`)).includes('PlanDone'));
    openResults = [];
    assert.ok((await drawAt(`/p/${RUN}/page`)).includes('PlanIn Progress'));
    for (const path of ['/', '/brain', '/c/new']) {
      assert.equal(await drawAt(path), '', `${path} has no campaign open`);
      assert.deepEqual(requests, ['/api/session'], `${path} asks for no events`);
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
});
