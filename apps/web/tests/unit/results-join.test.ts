import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import type { ReactElement } from 'react';

import { makeAddTileSlot } from '../../src/app/results/results-host';
import { defaultTileDataSource } from '../../src/app/api/dashboards/engine-command';
import { makeDashboardsHandlers } from '../../src/app/api/dashboards/route-factory';
import type { AddTileWindowProps } from '../../src/components/asktile/AddTileWindow';
import {
  MESSAGE_ROUTE,
  NO_TILE_FROM_AGENT,
  TILE_ENGINE_ROUTE,
  makeTileCommandRunner,
  makeTileWordsSender,
} from '../../src/components/results/tile-command-client';
import { setMemorySession } from '../../src/lib/auth/client';
import { askAgentForTile, defaultCatalogueDraft, prepareCatalogueTile } from '../../src/lib/tile-request';
import {
  GRID_COLUMNS,
  STARTING_TILES,
  TILE_DATA_ROUTE,
  fetchTileData,
  initialResultsState,
  resultsReducer,
  startingLayout,
  tileQueriesFor,
  type TileQuery,
  type TileRequest,
} from '../../src/lib/tiles';

// The Results join end to end: the browser calls, the real dashboards handlers
// and the app's one engine call, over a stand-in fetch for the engine function.

const APP = 'https://app.example.test';
const COMPANY = '11111111-1111-4111-8111-111111111111';
const OWNER = 'a0000000-0000-4000-8000-000000000001';
const TOKEN = 'token-owner';
const SECRET = 'stand-in-engine-secret';
const CHAT = 'chat_tiles';

type EngineCall = { auth: string | null; body: { op: string; company_id: string; command: Record<string, unknown> } };

const handlers = makeDashboardsHandlers(() => ({
  verifier: {
    async verify(token: string) {
      if (token !== TOKEN) return { ok: false as const };
      return {
        ok: true as const,
        claims: {
          company_id: COMPANY,
          owner_id: OWNER,
          role: 'owner' as const,
          expires_at: '2026-12-23T13:00:00Z',
          app_on: true,
        },
      };
    },
  },
  storeFor: () => {
    throw new Error('no dashboard is read here');
  },
  tileSource: defaultTileDataSource(),
}));

let engineCalls: EngineCall[] = [];
let engineStatus = 200;
let chatViews: unknown[] = [];
let chatReads: string[] = [];
const saved = { fetch: globalThis.fetch, app: process.env.APP_ADDRESS, secret: process.env.UFA_ENGINE_SECRET };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function tileData(query: TileQuery) {
  return {
    request: query,
    comparison_period: query.period,
    rows: [{ row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: 1240, comparison: 1100 }],
    source: 'Outcome ledger',
    last_reconciled_at: '2026-12-22T14:30:00Z',
    partial: false,
    no_data_reason: null,
  };
}

const standInFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input), APP);
  if (url.pathname === '/api/engine') {
    const body = JSON.parse(String(init.body)) as EngineCall['body'];
    engineCalls.push({ auth: new Headers(init.headers).get('authorization'), body });
    if (engineStatus !== 200) return json({ ok: false }, engineStatus);
    const inputs = body.command.inputs as TileQuery;
    return json({ state: 'done', details: body.command.action === 'tile.data' ? tileData(inputs) : inputs });
  }
  if (url.pathname === TILE_DATA_ROUTE) return handlers.tileData(new Request(url, init));
  if (url.pathname === TILE_ENGINE_ROUTE) return handlers.engineCommand(new Request(url, init));
  if (url.pathname === MESSAGE_ROUTE) {
    if (init.method === 'POST') return json({ ok: true, kind: 'turn', chat: { chat_id: CHAT }, created: true }, 201);
    chatReads.push(url.search);
    const view = chatViews.length > 1 ? chatViews.shift() : chatViews[0];
    return view === null ? json({ ok: false }, 500) : json({ ok: true, view });
  }
  throw new Error(`unexpected call to ${url.pathname}`);
}) as typeof fetch;

beforeEach(() => {
  engineCalls = [];
  engineStatus = 200;
  chatViews = [];
  chatReads = [];
  process.env.APP_ADDRESS = APP;
  process.env.UFA_ENGINE_SECRET = SECRET;
  globalThis.fetch = standInFetch;
  setMemorySession({ token: TOKEN });
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  setMemorySession(null);
  for (const [name, value] of [['APP_ADDRESS', saved.app], ['UFA_ENGINE_SECRET', saved.secret]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const view = { period: { kind: 'days' as const, days: 7 as const }, filters: { campaign_id: null, source: null, ad_network: null } };

test('the framed Results screen gets every tile from the engine for the session company', async () => {
  const queries = tileQueriesFor(STARTING_TILES, view);
  const answers = await fetchTileData(queries);
  assert.deepEqual(answers.map((answer) => answer.tile_id), STARTING_TILES.map((tile) => tile.tile_id));
  assert.equal(engineCalls.length, STARTING_TILES.length);
  for (const [index, call] of engineCalls.entries()) {
    assert.equal(call.auth, `Bearer ${SECRET}`);
    assert.equal(call.body.op, 'command');
    assert.equal(call.body.company_id, COMPANY);
    assert.equal(call.body.command.client_id, COMPANY);
    assert.equal(call.body.command.action, 'tile.data');
    assert.deepEqual(call.body.command.inputs, queries[index].query);
  }
});

test('with no session, or a refusing engine, no number is shown', async () => {
  const queries = tileQueriesFor(STARTING_TILES.slice(0, 1), view);
  engineStatus = 401;
  await assert.rejects(fetchTileData(queries), /could not be loaded right now/);
  engineCalls = [];
  setMemorySession(null);
  await assert.rejects(fetchTileData(queries));
  assert.equal(engineCalls.length, 0);
});

function addOne(request: TileRequest): number {
  let state = initialResultsState({
    dashboards: [
      {
        id: 'dashboard_main',
        dashboard_name: 'Main',
        layout: { columns: GRID_COLUMNS, items: startingLayout(STARTING_TILES) },
        tiles: STARTING_TILES.map((tile) => ({ ...tile })),
        created_at: '2026-12-22T10:00:00Z',
        updated_at: '2026-12-22T10:00:00Z',
      },
    ],
  });
  state = resultsReducer(state, { type: 'enter_arrange' });
  state = resultsReducer(state, { type: 'open_add_tile' });
  const window = makeAddTileSlot()({
    dashboard_name: 'Main',
    on_close: () => {},
    on_add: (tile) => {
      state = resultsReducer(state, { type: 'draft_add', tile });
    },
  }) as ReactElement<AddTileWindowProps>;
  window.props.onAdd?.({ title: request.title, request, data: tileData({ ...request }) as never });
  return state.draft?.tiles.length ?? 0;
}

test('Add tile: a catalogue pick is checked, previewed with real numbers and adds one tile', async () => {
  const prepared = await prepareCatalogueTile(defaultCatalogueDraft(), makeTileCommandRunner());
  assert.ok(prepared.ok);
  assert.equal(prepared.data.rows[0].value, 1240);
  assert.deepEqual(engineCalls.map((call) => call.body.command.action), ['tile.request', 'tile.data']);
  assert.equal(addOne(prepared.request), STARTING_TILES.length + 1);
});

const request: TileRequest = {
  title: 'Sign-ups by audience',
  measure: 'sign_ups',
  grouping: 'audience',
  period: { kind: 'days', days: 7 },
  filters: { campaign_id: null, source: null, ad_network: null },
};
const working = { events: [], working: true, active_job: { state: 'running' }, notice: null };
const card = { event_id: 'e1', chat_id: CHAT, kind: 'card', card_kind: 'tile_request', card: request };

function ask() {
  return askAgentForTile(
    { sendWords: makeTileWordsSender({ pollMs: 1 }), runCommand: makeTileCommandRunner() },
    { dashboard_name: 'Main', sentence: 'Sign-ups by audience' },
  );
}

test('Add tile in words: the agent card comes back from the conversation and is checked by the engine', async () => {
  chatViews = [working, null, { ...working, events: [card] }];
  const outcome = await ask();
  assert.ok(outcome.ok && !outcome.waiting);
  assert.deepEqual(outcome.request, request);
  assert.equal(outcome.data.rows[0].value, 1240);
  assert.deepEqual(chatReads, Array(3).fill(`?chat_id=${CHAT}`));
  assert.deepEqual(engineCalls.map((call) => call.body.command.action), ['tile.request', 'tile.data']);
  assert.equal(addOne(outcome.request), STARTING_TILES.length + 1);
});

test('Add tile in words: a turn with no card adds nothing, and a turn waiting on the owner keeps waiting', async () => {
  chatViews = [{ ...working, working: false, active_job: null }];
  const ended = await ask();
  assert.ok(!ended.ok);
  assert.equal(ended.refusal.message, NO_TILE_FROM_AGENT);

  chatViews = [{ ...working, active_job: { state: 'waiting' } }];
  const waiting = await ask();
  assert.ok(waiting.ok && waiting.waiting);

  chatViews = [null];
  const unreadable = await ask();
  assert.ok(!unreadable.ok);
  assert.match(unreadable.refusal.message, /could not be read/);
  assert.equal(engineCalls.length, 0);
});
