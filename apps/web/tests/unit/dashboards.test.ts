import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';

import type { SupabaseClient } from '@supabase/supabase-js';

import { SESSION_COOKIE, SESSION_HEADER, encodeSessionCookie, type SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { ID_PATTERN } from '../../src/lib/contract/common';
import {
  DEFAULT_FILTERS,
  STARTING_TILES,
  currentTileDataSource,
  dashboardViewSchema,
  fetchDashboards,
  fetchTileData,
  createDashboard,
  updateDashboard,
  startingLayout,
  tileQueriesFor,
  type DashboardLayout,
  type DashboardTile,
  type DashboardView,
  type TileData,
  type TileDataSource,
  type TileQuery,
  type TileQueryItem,
} from '../../src/lib/tiles';
import {
  makeDashboardsHandlers,
  makeSupabaseDashboardsStore,
  type DashboardRouteContext,
  type DashboardsHandlers,
} from '../../src/app/api/dashboards/route-factory';
import {
  buildTileEngineCommand,
  defaultTileDataSource,
  engineCommandEndpoint,
  makeEngineCommandTransport,
  makeF95TileDataSource,
  parseTileCommand,
  type EngineCommand,
  type EngineCommandTransport,
} from '../../src/app/api/dashboards/engine-command';
import * as dashboardsRoute from '../../src/app/api/dashboards/route';
import * as dashboardItemRoute from '../../src/app/api/dashboards/[dashboardId]/route';
import * as tileDataRoute from '../../src/app/api/dashboards/tile-data/route';
import * as engineRoute from '../../src/app/api/dashboards/engine/route';

const APP = 'https://app.example.test';
const NOW_ISO = '2026-12-23T12:00:00Z';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const USER_MEMBER_A = 'a0000000-0000-4000-8000-000000000002';
const USER_SUPPORT = 'a0000000-0000-4000-8000-000000000003';

const DASH_MAIN_A = '40000000-1111-4000-8000-000000000001';
const DASH_OTHER_A = '40000000-1111-4000-8000-000000000002';
const DASH_B = '40000000-2222-4000-8000-000000000003';

const TOKEN_A = 'standin-session-a';
const TOKEN_B = 'standin-session-b';
const TOKEN_MEMBER_A = 'standin-session-member-a';
const TOKEN_SUPPORT_A = 'standin-session-support-a';
const TOKEN_BAD_CLAIMS = 'standin-session-not-uuid';

// ---------------------------------------------------------------------------
// Stand-ins: a recording fake of the Supabase server client, a stand-in
// session verifier and a stand-in F71 tile source. No test reaches a database,
// a live service or the engine.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Filter = { col: string; val: unknown };
type Call = {
  table: string;
  op: string;
  filters: Filter[];
  order: { col: string; ascending: boolean } | null;
  payload: Row | null;
  changed?: number;
};
type Result = { data: unknown; error: { message: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { dashboards: [] };
  calls: Call[] = [];
  dropCompanyFilter = false;
  failOn: string | null = null;
  private nextId = 1;

  seed(table: string, row: Row): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push({ ...row });
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  newId(): string {
    const id = `40000000-0000-4000-8000-${String(this.nextId).padStart(12, '0')}`;
    this.nextId += 1;
    return id;
  }

  from(table: string) {
    return new FakeTable(this, table);
  }
}

class FakeTable {
  private db: FakeSupabase;
  private table: string;

  constructor(db: FakeSupabase, table: string) {
    this.db = db;
    this.table = table;
  }
  select(_columns?: string) {
    return new FakeQuery(this.db, this.table, 'select');
  }
  insert(values: Row) {
    return new FakeQuery(this.db, this.table, 'insert', { ...values });
  }
  update(values: Row) {
    return new FakeQuery(this.db, this.table, 'update', { ...values });
  }
  delete() {
    return new FakeQuery(this.db, this.table, 'delete');
  }
}

class FakeQuery {
  private filters: Filter[] = [];
  private orderBy: { col: string; ascending: boolean } | null = null;
  private db: FakeSupabase;
  private table: string;
  private op: string;
  private payload: Row | null;

  constructor(db: FakeSupabase, table: string, op: string, payload: Row | null = null) {
    this.db = db;
    this.table = table;
    this.op = op;
    this.payload = payload;
  }

  select(_columns = '*'): this {
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orderBy = { col, ascending: opts?.ascending !== false };
    return this;
  }

  maybeSingle(): Promise<Result> {
    return Promise.resolve(this.run('maybeSingle'));
  }

  single(): Promise<Result> {
    return Promise.resolve(this.run('single'));
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.run('list')).then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (this.db.dropCompanyFilter && filter.col === 'company_id') return true;
      return row[filter.col] === filter.val;
    });
  }

  private duplicate(row: Row, exclude: Row | null): boolean {
    return this.db
      .rows(this.table)
      .some(
        (other) =>
          other !== exclude && other.company_id === row.company_id && other.dashboard_name === row.dashboard_name,
      );
  }

  private run(mode: 'list' | 'single' | 'maybeSingle'): Result {
    const call: Call = {
      table: this.table,
      op: this.op,
      filters: this.filters.map((filter) => ({ ...filter })),
      order: this.orderBy ? { ...this.orderBy } : null,
      payload: this.payload ? { ...this.payload } : null,
    };
    this.db.calls.push(call);
    if (this.db.failOn === this.table) {
      return { data: null, error: { message: 'stand-in database refused' } };
    }
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    if (this.op === 'insert') {
      const defaults: Row =
        this.table === 'dashboards' ? { layout: {}, tiles: [], created_at: NOW_ISO, updated_at: NOW_ISO } : {};
      const row: Row = { id: this.db.newId(), ...defaults, ...this.payload };
      if (this.duplicate(row, null)) {
        return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
      }
      rows.push(row);
      call.changed = 1;
      return this.finish([{ ...row }], mode);
    }
    if (this.op === 'update') {
      const changed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          const candidate = { ...row, ...this.payload };
          if (this.duplicate(candidate, row)) {
            return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
          }
          Object.assign(row, this.payload);
          changed.push({ ...row });
        }
      }
      call.changed = changed.length;
      return this.finish(changed, mode);
    }
    if (this.op === 'delete') {
      const removed: Row[] = [];
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (this.matches(rows[i])) removed.unshift(...rows.splice(i, 1));
      }
      call.changed = removed.length;
      return this.finish(removed, mode);
    }
    const selected = rows.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    if (this.orderBy) {
      const { col, ascending } = this.orderBy;
      selected.sort((a, b) => {
        const left = String(a[col]);
        const right = String(b[col]);
        const cmp = left < right ? -1 : left > right ? 1 : 0;
        return ascending ? cmp : -cmp;
      });
    }
    return this.finish(selected, mode);
  }

  private finish(rows: Row[], mode: 'list' | 'single' | 'maybeSingle'): Result {
    if (mode === 'list') return { data: rows, error: null };
    if (rows.length === 0) return { data: null, error: mode === 'single' ? { message: 'no row' } : null };
    if (rows.length > 1) return { data: null, error: { message: 'more than one row' } };
    return { data: rows[0], error: null };
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, companyId: string, ownerId: string, role: 'owner' | 'member' | 'support' = 'owner'): void {
    this.tokens.set(token, {
      company_id: companyId,
      owner_id: ownerId,
      role: role as SessionClaims['role'],
      expires_at: '2026-12-23T13:00:00Z',
      app_on: true,
    });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function sampleData(query: TileQuery, marker = 0): TileData {
  return {
    request: query,
    comparison_period: query.period.kind === 'days' ? { kind: 'days', days: query.period.days } : null,
    rows: [{ row_key: 'funnel_run_spring', row_label: 'Spring cakes', value: 100 + marker, comparison: 90 }],
    source: 'Outcome ledger (F36) assignment lines; business metrics (F38)',
    last_reconciled_at: '2026-12-22T14:30:00Z',
    partial: false,
    no_data_reason: null,
  };
}

function seeded(): FakeSupabase {
  const db = new FakeSupabase();
  const add = (id: string, company: string, name: string, tiles: readonly unknown[], layout: unknown) => {
    db.seed('dashboards', {
      id,
      company_id: company,
      dashboard_name: name,
      layout,
      tiles,
      created_at: '2026-12-22T10:00:00Z',
      updated_at: '2026-12-22T10:00:00Z',
    });
  };
  add(DASH_MAIN_A, COMPANY_A, 'Main', STARTING_TILES, { columns: 12, items: startingLayout(STARTING_TILES) });
  add(
    DASH_OTHER_A,
    COMPANY_A,
    'Board B',
    [{ ...STARTING_TILES[0], tile_id: 'tile_b_visitors', title: 'Visitors on board B' }],
    { columns: 12, items: [{ i: 'tile_b_visitors', x: 0, y: 0, w: 4, h: 2 }] },
  );
  add(DASH_B, COMPANY_B, 'Main', STARTING_TILES, { columns: 12, items: startingLayout(STARTING_TILES) });
  return db;
}

type TileSourceMode = 'ok' | 'throw' | 'bad' | null;

type Harness = {
  db: FakeSupabase;
  verifier: StandInVerifier;
  handlers: DashboardsHandlers;
  sourceCalls: TileQuery[];
};

function harness(
  options: {
    deps?: boolean;
    tileSource?: TileSourceMode;
    f95?: EngineCommandTransport;
    engineTransport?: EngineCommandTransport;
  } = {},
): Harness {
  const db = seeded();
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_MEMBER_A, COMPANY_A, USER_MEMBER_A, 'member');
  verifier.register(TOKEN_SUPPORT_A, COMPANY_A, USER_SUPPORT, 'support');
  verifier.register(TOKEN_B, COMPANY_B, USER_B, 'owner');
  verifier.register(TOKEN_BAD_CLAIMS, 'company-a', 'owner-a');
  const sourceCalls: TileQuery[] = [];
  const mode = options.tileSource === undefined ? 'ok' : options.tileSource;
  const tileSource: TileDataSource | null = options.f95
    ? makeF95TileDataSource(options.f95)
    : mode === null
      ? null
      : {
          async tileData(query: TileQuery): Promise<TileData> {
            sourceCalls.push(query);
            if (mode === 'throw') throw new Error('stand-in engine unavailable');
            if (mode === 'bad') return { nope: true } as unknown as TileData;
            return sampleData(query, sourceCalls.length);
          },
        };
  const handlers = makeDashboardsHandlers(() =>
    options.deps === false
      ? null
      : {
          verifier,
          storeFor: (session) => makeSupabaseDashboardsStore(db as unknown as SupabaseClient, session),
          tileSource,
          ...(options.engineTransport ? { engineTransport: options.engineTransport } : {}),
        },
  );
  return { db, verifier, handlers, sourceCalls };
}

function makeRequest(
  method: string,
  path: string,
  options: { token?: string; cookie?: string; body?: unknown; rawBody?: string } = {},
): Request {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers['content-type'] = 'application/json';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return new Request(`${APP}${path}`, { method, headers, body });
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function idParams(dashboardId: string): DashboardRouteContext {
  return { params: Promise.resolve({ dashboardId }) };
}

function writes(db: FakeSupabase): Call[] {
  return db.calls.filter(
    (call) => (call.op === 'insert' || call.op === 'update' || call.op === 'delete') && (call.changed ?? 0) > 0,
  );
}

function snapshot(db: FakeSupabase, table: string): string {
  return JSON.stringify(db.rows(table));
}

const COMPANY_DATA_KEYS = ['dashboards', 'dashboard', 'tiles', 'tile_data', 'company_id', 'companies', 'session'];

function assertNoCompanyData(json: Record<string, unknown>, label: string): void {
  for (const key of COMPANY_DATA_KEYS) {
    assert.equal(key in json, false, `${label}: no company data key ${key}`);
  }
}

function savedBody(over: { layout?: DashboardLayout; tiles?: DashboardTile[] } = {}): {
  layout: DashboardLayout;
  tiles: DashboardTile[];
} {
  return {
    layout: over.layout ?? { columns: 12, items: startingLayout(STARTING_TILES).slice(0, 6) },
    tiles: over.tiles ?? [...STARTING_TILES.slice(0, 6)],
  };
}

// ---------------------------------------------------------------------------
// F88-A4 — a dashboard belongs to the signed-in company, and the dashboards
// routes refuse a caller who is not signed in.
// ---------------------------------------------------------------------------

test('F88-A4: every dashboards handler refuses an unsigned or invalid caller and writes nothing', async () => {
  const h = harness();
  const before = snapshot(h.db, 'dashboards');

  const cases: Array<{
    name: string;
    method: string;
    path: string;
    body?: unknown;
    run: (req: Request) => Promise<Response>;
  }> = [
    { name: 'GET /api/dashboards', method: 'GET', path: '/api/dashboards', run: (req) => h.handlers.list(req) },
    {
      name: 'POST /api/dashboards',
      method: 'POST',
      path: '/api/dashboards',
      body: { dashboard_name: 'New' },
      run: (req) => h.handlers.create(req),
    },
    {
      name: 'GET /api/dashboards/:id',
      method: 'GET',
      path: `/api/dashboards/${DASH_MAIN_A}`,
      run: (req) => h.handlers.get(req, idParams(DASH_MAIN_A)),
    },
    {
      name: 'PATCH /api/dashboards/:id',
      method: 'PATCH',
      path: `/api/dashboards/${DASH_MAIN_A}`,
      body: { dashboard_name: 'New' },
      run: (req) => h.handlers.patch(req, idParams(DASH_MAIN_A)),
    },
    {
      name: 'POST /api/dashboards/tile-data',
      method: 'POST',
      path: '/api/dashboards/tile-data',
      body: { queries: [] },
      run: (req) => h.handlers.tileData(req),
    },
  ];

  for (const one of cases) {
    let res = await one.run(makeRequest(one.method, one.path, { body: one.body }));
    assert.equal(res.status, 401, `${one.name}: no session is refused`);
    let json = await readJson(res);
    assert.equal(json.ok, false);
    assert.equal(json.refusal, 'no_session');
    assertNoCompanyData(json, `${one.name} unsigned`);
    assert.equal(res.headers.get('set-cookie'), null, `${one.name}: no cookie set`);

    res = await one.run(makeRequest(one.method, one.path, { body: one.body, token: 'not-a-real-token' }));
    assert.equal(res.status, 401, `${one.name}: an invalid session is refused`);
    json = await readJson(res);
    assert.equal(json.refusal, 'invalid_session');
    assertNoCompanyData(json, `${one.name} invalid`);
  }

  // Bad claims are refused too.
  let res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { token: TOKEN_BAD_CLAIMS }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'invalid_session');

  // Missing settings: unsigned still 401; signed-in 503.
  const noDeps = harness({ deps: false });
  res = await noDeps.handlers.list(makeRequest('GET', '/api/dashboards'));
  assert.equal(res.status, 401);
  res = await noDeps.handlers.list(makeRequest('GET', '/api/dashboards', { token: TOKEN_A }));
  assert.equal(res.status, 503);
  assert.equal((await readJson(res)).refusal, 'dashboards_unavailable');
  res = await noDeps.handlers.tileData(makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries: [] } }));
  assert.equal(res.status, 503);

  assert.equal(writes(h.db).length, 0, 'unsigned callers wrote nothing');
  assert.equal(snapshot(h.db, 'dashboards'), before);
  assert.equal(h.sourceCalls.length, 0, 'unsigned callers never asked F71');
});

test('F88-A4: a dashboard belongs to the signed-in company and another company reads and writes nothing', async () => {
  const h = harness();
  const rowBBefore = JSON.stringify(h.db.rows('dashboards').find((row) => row.id === DASH_B));
  const rowOtherBefore = JSON.stringify(h.db.rows('dashboards').find((row) => row.id === DASH_OTHER_A));

  // List with company A's session: only company A's dashboards.
  let res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { token: TOKEN_A }));
  assert.equal(res.status, 200);
  let json = await readJson(res);
  assert.equal(json.ok, true);
  const listed = json.dashboards as DashboardView[];
  assert.deepEqual(
    listed.map((item) => item.dashboard_name),
    ['Board B', 'Main'],
    'listed by name for the signed-in company only',
  );
  assert.deepEqual(listed.map((item) => item.id), [DASH_OTHER_A, DASH_MAIN_A]);
  const listedIds = listed.map((item) => item.id);
  assert.equal(listedIds.includes(DASH_B), false, 'company B dashboard is never listed');
  assert.equal(JSON.stringify(json).includes(COMPANY_B), false);
  assert.equal(JSON.stringify(json).includes('tile_b_visitors'), true, 'company A own board is listed');
  assert.equal(listedIds.length, 2);
  for (const item of listed) assert.equal(dashboardViewSchema.safeParse(item).success, true);

  // Company B's list sees only its own one.
  res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { token: TOKEN_B }));
  assert.equal(res.status, 200);
  const listB = (await readJson(res)).dashboards as DashboardView[];
  assert.deepEqual(listB.map((item) => item.id), [DASH_B]);

  // Company A cannot read company B's dashboard.
  res = await h.handlers.get(makeRequest('GET', `/api/dashboards/${DASH_B}`, { token: TOKEN_A }), idParams(DASH_B));
  assert.equal(res.status, 404);
  json = await readJson(res);
  assert.equal(json.refusal, 'dashboard_not_found');
  assertNoCompanyData(json, 'GET other company');
  assert.equal(JSON.stringify(json).includes(COMPANY_B), false);

  // Company A cannot save into or rename company B's dashboard.
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_B}`, { token: TOKEN_A, body: savedBody() }),
    idParams(DASH_B),
  );
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).refusal, 'dashboard_not_found');
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_B}`, { token: TOKEN_A, body: { dashboard_name: 'Taken over' } }),
    idParams(DASH_B),
  );
  assert.equal(res.status, 404);

  // Malformed or missing ids are not found, never a store call.
  res = await h.handlers.get(makeRequest('GET', '/api/dashboards/not-a-uuid', { token: TOKEN_A }), idParams('not-a-uuid'));
  assert.equal(res.status, 404);
  res = await h.handlers.patch(
    makeRequest('PATCH', '/api/dashboards/..%2Fetc', { token: TOKEN_A, body: savedBody() }),
    idParams('..%2Fetc'),
  );
  assert.equal(res.status, 404);
  res = await h.handlers.get(makeRequest('GET', '/api/dashboards', { token: TOKEN_A }), { params: Promise.resolve({}) });
  assert.equal(res.status, 404);

  assert.equal(writes(h.db).length, 0, 'another company dashboard was never written');
  for (const call of h.db.calls.filter((item) => item.op === 'update' || item.op === 'delete' || item.op === 'insert')) {
    assert.equal(call.changed, 0);
    assert.ok(
      call.filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A),
      'every write attempt is scoped to the signed-in company',
    );
  }
  assert.equal(JSON.stringify(h.db.rows('dashboards').find((row) => row.id === DASH_B)), rowBBefore);
  assert.equal(JSON.stringify(h.db.rows('dashboards').find((row) => row.id === DASH_OTHER_A)), rowOtherBefore);

  // The company comes from the session, never from the body.
  for (const body of [
    { dashboard_name: 'Sneaky', company_id: COMPANY_B },
    { dashboard_name: 'Sneaky', layout: savedBody().layout, tiles: savedBody().tiles, company_id: COMPANY_B },
  ]) {
    res = await h.handlers.create(makeRequest('POST', '/api/dashboards', { token: TOKEN_A, body }));
    assert.equal(res.status, 400);
    const refused = await readJson(res);
    assert.equal(refused.refusal, 'company_from_session');
    assertNoCompanyData(refused, 'create with company_id');
  }
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_MAIN_A}`, { token: TOKEN_A, body: { dashboard_name: 'X', company_id: COMPANY_B } }),
    idParams(DASH_MAIN_A),
  );
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).refusal, 'company_from_session');
  assert.equal(writes(h.db).length, 0);

  // The top-page cookie is accepted; the framed header is accepted; no cookie is set.
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { cookie }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { cookie: `${SESSION_COOKIE}=garbage` }));
  assert.equal(res.status, 401);
});

test('F88-A4: support sessions read only; members may save; a row filtered out by the wall is still refused', async () => {
  const h = harness();

  let res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { token: TOKEN_SUPPORT_A }));
  assert.equal(res.status, 200, 'support may read the company dashboards');

  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_MAIN_A}`, { token: TOKEN_SUPPORT_A, body: savedBody() }),
    idParams(DASH_MAIN_A),
  );
  assert.equal(res.status, 403);
  assert.equal((await readJson(res)).refusal, 'support_read_only');
  res = await h.handlers.create(
    makeRequest('POST', '/api/dashboards', { token: TOKEN_SUPPORT_A, body: { dashboard_name: 'Support board' } }),
  );
  assert.equal(res.status, 403);
  assert.equal((await readJson(res)).refusal, 'support_read_only');
  assert.equal(writes(h.db).length, 0);

  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_MAIN_A}`, { token: TOKEN_MEMBER_A, body: { dashboard_name: 'Team board' } }),
    idParams(DASH_MAIN_A),
  );
  assert.equal(res.status, 200);
  assert.equal(((await readJson(res)).dashboard as DashboardView).dashboard_name, 'Team board');

  // Even if a query filter were dropped, the store refuses a row of another company.
  h.db.dropCompanyFilter = true;
  res = await h.handlers.get(makeRequest('GET', `/api/dashboards/${DASH_B}`, { token: TOKEN_A }), idParams(DASH_B));
  assert.equal(res.status, 404, 'the row company check holds on top of the query filter');
});

// ---------------------------------------------------------------------------
// F88-A3 — Save writes one dashboard record; add and rename write one each.
// ---------------------------------------------------------------------------

test('F88-A3: Save updates one dashboard record and writes nothing else', async () => {
  const h = harness();
  const before = snapshot(h.db, 'dashboards');
  const otherBefore = JSON.stringify(h.db.rows('dashboards').find((row) => row.id === DASH_OTHER_A));
  const body = savedBody();

  let res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_MAIN_A}`, { token: TOKEN_A, body }),
    idParams(DASH_MAIN_A),
  );
  assert.equal(res.status, 200);
  const json = await readJson(res);
  assert.equal(json.ok, true);
  const saved = json.dashboard as DashboardView;
  assert.equal(saved.id, DASH_MAIN_A);
  assert.equal(saved.dashboard_name, 'Main');
  assert.equal(saved.tiles.length, 6);
  assert.deepEqual(saved.layout, body.layout);
  assert.equal(dashboardViewSchema.safeParse(saved).success, true);
  assert.equal('company_id' in (json.dashboard as Record<string, unknown>), false, 'company_id never returns to the browser');

  const recorded = writes(h.db);
  assert.equal(recorded.length, 1, 'Save writes exactly one record');
  assert.equal(recorded[0].op, 'update');
  assert.equal(recorded[0].table, 'dashboards');
  assert.equal(recorded[0].changed, 1);
  assert.ok(recorded[0].filters.some((filter) => filter.col === 'id' && filter.val === DASH_MAIN_A));
  assert.ok(recorded[0].filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A));

  const rows = h.db.rows('dashboards');
  assert.equal(rows.length, 3, 'no row created or removed by an update');
  assert.equal((rows.find((row) => row.id === DASH_MAIN_A)?.tiles as unknown[]).length, 6);
  assert.equal(JSON.stringify(rows.find((row) => row.id === DASH_OTHER_A)), otherBefore);
  assert.notEqual(snapshot(h.db, 'dashboards'), before);

  // A rename is one update and leaves the layout and tiles alone.
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_MAIN_A}`, { token: TOKEN_A, body: { dashboard_name: 'Spring board' } }),
    idParams(DASH_MAIN_A),
  );
  assert.equal(res.status, 200);
  const renamed = (await readJson(res)).dashboard as DashboardView;
  assert.equal(renamed.dashboard_name, 'Spring board');
  assert.equal(renamed.tiles.length, 6);
  assert.equal(writes(h.db).length, 2);
  assert.equal((writes(h.db)[1].payload as Row).tiles, undefined, 'a rename sends no tiles');

  // A second dashboard with the same name is refused by the database constraint.
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/dashboards/${DASH_OTHER_A}`, { token: TOKEN_A, body: { dashboard_name: 'Spring board' } }),
    idParams(DASH_OTHER_A),
  );
  assert.equal(res.status, 409);
  assert.equal((await readJson(res)).refusal, 'dashboard_name_taken');
  assert.equal(writes(h.db).length, 2);
});

test('F88-A3: creating a dashboard writes one record; Main starts with the seven tiles', async () => {
  const h = harness();

  let res = await h.handlers.create(
    makeRequest('POST', '/api/dashboards', { token: TOKEN_A, body: { dashboard_name: '  Spring board  ' } }),
  );
  assert.equal(res.status, 201);
  const created = (await readJson(res)).dashboard as DashboardView;
  assert.equal(created.dashboard_name, 'Spring board');
  assert.equal(created.tiles.length, 7);
  assert.deepEqual(created.tiles, STARTING_TILES);
  assert.deepEqual(created.layout, { columns: 12, items: startingLayout(STARTING_TILES) });
  assert.ok(typeof created.id === 'string' && created.id.length > 0);
  assert.equal(dashboardViewSchema.safeParse(created).success, true);

  let recorded = writes(h.db);
  assert.equal(recorded.length, 1, 'create writes exactly one record');
  assert.equal(recorded[0].op, 'insert');
  assert.equal((recorded[0].payload as Row).company_id, COMPANY_A);
  const row = h.db.rows('dashboards').find((item) => item.id === created.id);
  assert.equal(row?.company_id, COMPANY_A);
  assert.equal(row?.dashboard_name, 'Spring board');

  // A board created with its own layout and tiles stores them exactly.
  const body = savedBody();
  res = await h.handlers.create(
    makeRequest('POST', '/api/dashboards', { token: TOKEN_A, body: { dashboard_name: 'Board C', ...body } }),
  );
  assert.equal(res.status, 201);
  const boardC = (await readJson(res)).dashboard as DashboardView;
  assert.deepEqual(boardC.layout, body.layout);
  assert.deepEqual(boardC.tiles, body.tiles);

  // A duplicate name is refused with 409 and writes nothing.
  const countBefore = h.db.rows('dashboards').length;
  res = await h.handlers.create(
    makeRequest('POST', '/api/dashboards', { token: TOKEN_A, body: { dashboard_name: 'Main' } }),
  );
  assert.equal(res.status, 409);
  assert.equal((await readJson(res)).refusal, 'dashboard_name_taken');
  assert.equal(h.db.rows('dashboards').length, countBefore);

  // The same name in another company is allowed and stamped with that company.
  res = await h.handlers.create(
    makeRequest('POST', '/api/dashboards', { token: TOKEN_B, body: { dashboard_name: 'Board C' } }),
  );
  assert.equal(res.status, 201);
  assert.equal((h.db.rows('dashboards').find((item) => item.dashboard_name === 'Board C' && item.company_id === COMPANY_B) !== undefined), true);
});

test('F88-A3/A4: bad dashboard bodies are refused and nothing is written', async () => {
  const h = harness();
  const before = snapshot(h.db, 'dashboards');
  const badBodies: Array<{ method: 'POST' | 'PATCH'; body: unknown }> = [
    { method: 'POST', body: {} },
    { method: 'POST', body: { dashboard_name: '' } },
    { method: 'POST', body: { dashboard_name: 'a'.repeat(121) } },
    { method: 'POST', body: { dashboard_name: 'X', extra: 1 } },
    { method: 'POST', body: { dashboard_name: 'X', layout: savedBody().layout } },
    { method: 'POST', body: { dashboard_name: 'X', tiles: savedBody().tiles } },
    { method: 'POST', body: { dashboard_name: 'X', layout: { columns: 10, items: [] }, tiles: [] } },
    { method: 'POST', body: { dashboard_name: 'X', layout: savedBody().layout, tiles: savedBody().tiles.slice(0, 2) } },
    {
      method: 'POST',
      body: {
        dashboard_name: 'X',
        layout: savedBody().layout,
        tiles: [{ ...STARTING_TILES[0], measure: 'not_a_measure' }],
      },
    },
    {
      method: 'POST',
      body: {
        dashboard_name: 'X',
        layout: savedBody().layout,
        tiles: [{ ...STARTING_TILES[0], filter: {} }],
      },
    },
    { method: 'PATCH', body: {} },
    { method: 'PATCH', body: { extra: true } },
    { method: 'PATCH', body: { layout: savedBody().layout } },
    { method: 'PATCH', body: { tiles: savedBody().tiles } },
    { method: 'PATCH', body: { dashboard_name: '   ' } },
    { method: 'PATCH', body: { dashboard_name: 'ok', layout: { columns: 12, items: [] }, tiles: savedBody().tiles } },
  ];

  for (const one of badBodies) {
    const res =
      one.method === 'POST'
        ? await h.handlers.create(makeRequest('POST', '/api/dashboards', { token: TOKEN_A, body: one.body }))
        : await h.handlers.patch(
            makeRequest('PATCH', `/api/dashboards/${DASH_MAIN_A}`, { token: TOKEN_A, body: one.body }),
            idParams(DASH_MAIN_A),
          );
    assert.equal(res.status, 400, `${one.method} ${JSON.stringify(one.body).slice(0, 60)} is refused`);
    const json = await readJson(res);
    assert.equal(json.ok, false);
    assert.equal(json.refusal, 'bad_request');
  }

  // Malformed JSON and a non-object body are refused too.
  let res = await h.handlers.create(makeRequest('POST', '/api/dashboards', { token: TOKEN_A, rawBody: 'not json' }));
  assert.equal(res.status, 400);
  res = await h.handlers.create(makeRequest('POST', '/api/dashboards', { token: TOKEN_A, rawBody: '[]' }));
  assert.equal(res.status, 400);

  assert.equal(writes(h.db).length, 0);
  assert.equal(snapshot(h.db, 'dashboards'), before);

  // A store failure is reported without company data.
  h.db.failOn = 'dashboards';
  res = await h.handlers.list(makeRequest('GET', '/api/dashboards', { token: TOKEN_A }));
  assert.equal(res.status, 500);
  const failed = await readJson(res);
  assert.equal(failed.ok, false);
  assert.equal(failed.refusal, 'dashboards_unavailable');
  assertNoCompanyData(failed, 'database failure');
});

// ---------------------------------------------------------------------------
// F88-A2 — the tile-data route re-asks F71 for every tile together.
// ---------------------------------------------------------------------------

test('F88-A2: the tile-data route asks F71 once per tile with the view period and filter', async () => {
  const h = harness();
  const view = {
    period: { kind: 'range' as const, start: '2026-12-01', end: '2026-12-15' },
    filters: { campaign_id: 'run_spring', source: 'meta:ad-1', ad_network: 'meta' },
  };
  const queries = tileQueriesFor(STARTING_TILES, view);

  let res = await h.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries } }),
  );
  assert.equal(res.status, 200);
  const json = await readJson(res);
  assert.equal(json.ok, true);
  const tiles = json.tiles as Array<{ tile_id: string; data: TileData }>;
  assert.equal(tiles.length, 7);
  assert.deepEqual(tiles.map((item) => item.tile_id), STARTING_TILES.map((tile) => tile.tile_id));
  assert.equal(h.sourceCalls.length, 7, 'F71 is asked once for every tile');
  for (let i = 0; i < queries.length; i += 1) {
    assert.deepEqual(h.sourceCalls[i], queries[i].query);
    assert.deepEqual(tiles[i].data.request, queries[i].query);
    assert.equal(tiles[i].data.rows[0].value, 100 + i + 1, 'F71 answers pass through unchanged');
  }

  // A day-switch re-ask sends the new period for every tile together.
  h.sourceCalls.length = 0;
  const oneDay = tileQueriesFor(STARTING_TILES, { period: { kind: 'days', days: 1 }, filters: { ...DEFAULT_FILTERS } });
  res = await h.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries: oneDay } }),
  );
  assert.equal(res.status, 200);
  assert.equal(h.sourceCalls.length, 7);
  for (const query of h.sourceCalls) {
    assert.deepEqual(query.period, { kind: 'days', days: 1 });
    assert.deepEqual(query.filters, DEFAULT_FILTERS);
  }

  // No queries asks nothing.
  h.sourceCalls.length = 0;
  res = await h.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries: [] } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson(res)).tiles, []);
  assert.equal(h.sourceCalls.length, 0);
});

test('F88-A2/A4: tile-data refusals are explicit, and F71 is never asked for an unsigned caller', async () => {
  const h = harness();
  const queries = tileQueriesFor(STARTING_TILES, {
    period: { kind: 'days', days: 7 },
    filters: { ...DEFAULT_FILTERS },
  });

  // Unsigned callers never reach the engine.
  let res = await h.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { body: { queries } }),
  );
  assert.equal(res.status, 401);
  assert.equal(h.sourceCalls.length, 0);

  // No engine source connected: 503 and nothing asked.
  const noSource = harness({ tileSource: null });
  res = await noSource.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries } }),
  );
  assert.equal(res.status, 503);
  assert.equal((await readJson(res)).refusal, 'tile_data_unavailable');

  // F71 unavailable or malformed: 502 with no company data.
  for (const mode of ['throw', 'bad'] as const) {
    const broken = harness({ tileSource: mode });
    res = await broken.handlers.tileData(
      makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries } }),
    );
    assert.equal(res.status, 502, `${mode} source answers 502`);
    const json = await readJson(res);
    assert.equal(json.refusal, 'tile_data_unavailable');
    assertNoCompanyData(json, `tile-data ${mode}`);
  }

  // Bad bodies are refused before F71 is asked.
  const badBodies: unknown[] = [
    {},
    { queries: 'all' },
    { queries: [{ tile_id: 'tile_x', query: { measure: 'nope', grouping: 'funnel', period: { kind: 'days', days: 7 }, filters: DEFAULT_FILTERS } }] },
    { queries: [{ tile_id: 'tile_x', query: { measure: 'visitors', grouping: 'funnel', period: { kind: 'days', days: 2 }, filters: DEFAULT_FILTERS } }] },
    { queries: [{ tile_id: 'not valid', query: queries[0].query }] },
    { queries: [], extra: true },
    { queries: Array.from({ length: 61 }, (_, i) => ({ tile_id: `tile_${i}`, query: queries[0].query })) },
  ];
  const h2 = harness();
  for (const body of badBodies) {
    res = await h2.handlers.tileData(makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body }));
    assert.equal(res.status, 400, `bad tile-data body is refused: ${JSON.stringify(body).slice(0, 60)}`);
    assert.equal((await readJson(res)).refusal, 'bad_request');
  }
  res = await h2.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries: [], company_id: COMPANY_B } }),
  );
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).refusal, 'company_from_session');
  assert.equal(h2.sourceCalls.length, 0);
});

test('F88-A4: the exported dashboards route files refuse an anonymous caller and expose only their verbs', async () => {
  assert.equal(typeof dashboardsRoute.GET, 'function');
  assert.equal(typeof dashboardsRoute.POST, 'function');
  assert.equal('PATCH' in dashboardsRoute, false, 'no PATCH on the collection');
  assert.equal('DELETE' in dashboardsRoute, false);
  assert.equal(typeof dashboardItemRoute.GET, 'function');
  assert.equal(typeof dashboardItemRoute.PATCH, 'function');
  assert.equal('DELETE' in dashboardItemRoute, false, 'a dashboard is renamed, never deleted here');
  assert.equal(typeof tileDataRoute.POST, 'function');
  assert.equal('GET' in tileDataRoute, false, 'tile data is asked with POST only');

  const probes: Array<{ label: string; run: () => Promise<Response> }> = [
    {
      label: 'GET /api/dashboards',
      run: () => Promise.resolve(dashboardsRoute.GET(new Request(`${APP}/api/dashboards`, { method: 'GET' }))),
    },
    {
      label: 'POST /api/dashboards',
      run: () =>
        Promise.resolve(
          dashboardsRoute.POST(
            new Request(`${APP}/api/dashboards`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            }),
          ),
        ),
    },
    {
      label: 'GET /api/dashboards/test',
      run: () =>
        Promise.resolve(
          dashboardItemRoute.GET(new Request(`${APP}/api/dashboards/test`, { method: 'GET' }), {
            params: Promise.resolve({}),
          }),
        ),
    },
    {
      label: 'PATCH /api/dashboards/test',
      run: () =>
        Promise.resolve(
          dashboardItemRoute.PATCH(
            new Request(`${APP}/api/dashboards/test`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            }),
            { params: Promise.resolve({}) },
          ),
        ),
    },
    {
      label: 'POST /api/dashboards/tile-data',
      run: () =>
        Promise.resolve(
          tileDataRoute.POST(
            new Request(`${APP}/api/dashboards/tile-data`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{"queries":[]}',
            }),
          ),
        ),
    },
  ];

  for (const probe of probes) {
    const res = await probe.run();
    assert.equal(res.status, 401, `${probe.label} refuses an anonymous caller`);
    assert.equal(res.headers.get('set-cookie'), null, `${probe.label} sets no cookie`);
    const json = await readJson(res);
    assertNoCompanyData(json, probe.label);
  }
});

// ---------------------------------------------------------------------------
// Client calls to the dashboards routes
// ---------------------------------------------------------------------------

test('F88 client calls: list, create, rename, save and tile data use the routes and read answers', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const sample: DashboardView = {
    id: 'dashboard_main',
    dashboard_name: 'Main',
    layout: { columns: 12, items: startingLayout(STARTING_TILES) },
    tiles: [...STARTING_TILES],
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
  };
  const query: TileQuery = {
    measure: 'visitors',
    grouping: 'funnel',
    period: { kind: 'days', days: 7 },
    filters: { ...DEFAULT_FILTERS },
  };
  let nextAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true } };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(nextAnswer.body), {
      status: nextAnswer.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    nextAnswer = { status: 200, body: { ok: true, dashboards: [sample] } };
    const listed = await fetchDashboards();
    assert.deepEqual(listed.map((item) => item.id), ['dashboard_main']);
    assert.equal(calls[0].url, '/api/dashboards');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');

    nextAnswer = { status: 201, body: { ok: true, dashboard: { ...sample, id: 'dashboard_new', dashboard_name: 'Spring board' } } };
    const created = await createDashboard({ dashboard_name: 'Spring board' });
    assert.equal(created.id, 'dashboard_new');
    assert.equal(calls[1].url, '/api/dashboards');
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.body, JSON.stringify({ dashboard_name: 'Spring board' }));
    assert.equal((calls[1].init.body as string).includes('company_id'), false);

    nextAnswer = { status: 200, body: { ok: true, dashboard: { ...sample, dashboard_name: 'Renamed' } } };
    const renamed = await updateDashboard('dashboard_main', { dashboard_name: 'Renamed' });
    assert.equal(renamed.dashboard_name, 'Renamed');
    assert.equal(calls[2].url, '/api/dashboards/dashboard_main');
    assert.equal(calls[2].init.method, 'PATCH');
    assert.equal(calls[2].init.body, JSON.stringify({ dashboard_name: 'Renamed' }));

    const saveBody = savedBody();
    nextAnswer = { status: 200, body: { ok: true, dashboard: { ...sample, ...saveBody } } };
    const saved = await updateDashboard('dashboard_main', saveBody);
    assert.equal(saved.tiles.length, 6);
    assert.equal(calls[3].url, '/api/dashboards/dashboard_main');
    assert.equal(calls[3].init.method, 'PATCH');
    assert.equal(calls[3].init.body, JSON.stringify(saveBody));
    assert.equal((calls[3].init.body as string).includes('company_id'), false);

    const queries: TileQueryItem[] = [{ tile_id: 'tile_visitors', query }];
    nextAnswer = { status: 200, body: { ok: true, tiles: [{ tile_id: 'tile_visitors', data: sampleData(query) }] } };
    const answered = await fetchTileData(queries);
    assert.equal(answered[0].tile_id, 'tile_visitors');
    assert.equal(calls[4].url, '/api/dashboards/tile-data');
    assert.equal(calls[4].init.method, 'POST');
    assert.equal(calls[4].init.body, JSON.stringify({ queries }));

    nextAnswer = { status: 404, body: { ok: false, refusal: 'dashboard_not_found', message: 'That dashboard is not in this company.' } };
    await assert.rejects(updateDashboard('other', { dashboard_name: 'X' }), /That dashboard is not in this company\./);

    nextAnswer = { status: 500, body: { ok: false, message: 'The dashboards could not be loaded.' } };
    await assert.rejects(fetchDashboards(), /The dashboards could not be loaded\./);

    nextAnswer = { status: 200, body: { ok: true, dashboards: [{ nope: true }] } };
    await assert.rejects(fetchDashboards());
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------------------------------------------------------------------------
// R3 — a real F95 tile-data source is connected at dashboards startup and runs
// F71's tile.data through the F95 engine dispatcher for the signed-in company
// ---------------------------------------------------------------------------

test('R3: the dashboards server starts with a real F95 tile-data source connected', () => {
  const source = currentTileDataSource();
  assert.ok(source !== null && typeof source.tileData === 'function', 'startup connected a tile source');
  assert.equal(source, defaultTileDataSource(), 'the connected source is the real F95 tile source');
});

test('R3: tile-data runs F71 tile.data through the F95 dispatcher scoped to the signed-in company', async () => {
  const commands: Array<{ command: EngineCommand; context: unknown }> = [];
  const f95: EngineCommandTransport = async (command, context) => {
    commands.push({ command, context });
    return { state: 'done', details: sampleData(command.inputs as unknown as TileQuery) };
  };
  const h = harness({ f95 });
  const view = {
    period: { kind: 'days' as const, days: 7 as const },
    filters: { ...DEFAULT_FILTERS },
  };
  const queries = tileQueriesFor(STARTING_TILES, view);

  let res = await h.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries } }),
  );
  assert.equal(res.status, 200);
  const tiles = (await readJson(res)).tiles as Array<{ tile_id: string; data: TileData }>;
  assert.equal(tiles.length, 7);
  assert.equal(commands.length, 7, 'F71 was asked once for each tile through F95');
  for (let i = 0; i < queries.length; i += 1) {
    const { command, context } = commands[i];
    assert.equal(command.action, 'tile.data');
    assert.equal(command.schema_version, '1.0');
    assert.equal(command.client_id, COMPANY_A, 'company comes from the signed-in session');
    assert.equal(command.run_id, COMPANY_A);
    assert.equal(command.workspace_id, COMPANY_A);
    assert.equal(command.location_id, COMPANY_A);
    assert.equal(command.binding_id, COMPANY_A);
    assert.equal(command.source_channel, 'command_line');
    assert.deepEqual(command.principal, { kind: 'owner', id: USER_A });
    assert.deepEqual(command.origin, { door: 'app' });
    assert.match(command.command_id, ID_PATTERN);
    assert.match(command.request_key, ID_PATTERN);
    assert.deepEqual(command.inputs, queries[i].query);
    assert.deepEqual((context as { origin?: string }).origin, APP);
    assert.equal(tiles[i].tile_id, queries[i].tile_id);
    assert.deepEqual(tiles[i].data.request, queries[i].query);
  }

  // Unsigned callers never reach F95; another company is scoped to company B.
  commands.length = 0;
  res = await h.handlers.tileData(makeRequest('POST', '/api/dashboards/tile-data', { body: { queries } }));
  assert.equal(res.status, 401);
  assert.equal(commands.length, 0);
  res = await h.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_B, body: { queries: [queries[0]] } }),
  );
  assert.equal(res.status, 200);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command.client_id, COMPANY_B);
  assert.equal(commands[0].command.run_id, COMPANY_B);
  assert.equal(commands[0].command.principal.id, USER_B);

  // An F95 refusal is a 502 refusal for the browser, with no numbers invented.
  const refusing = harness({
    f95: async () => ({ state: 'refused', message: 'The ledger is stale.' }),
  });
  res = await refusing.handlers.tileData(
    makeRequest('POST', '/api/dashboards/tile-data', { token: TOKEN_A, body: { queries: [queries[0]] } }),
  );
  assert.equal(res.status, 502);
  assert.equal((await readJson(res)).refusal, 'tile_data_unavailable');
});

test('R3: the dashboards engine route sends signed tile commands through F95 with the session company', async () => {
  const commands: EngineCommand[] = [];
  const contexts: Array<{ origin?: string } | undefined> = [];
  const transport: EngineCommandTransport = async (command, context) => {
    commands.push(command);
    contexts.push(context);
    return { state: 'done', details: { ...command.inputs } };
  };
  const h = harness({ engineTransport: transport });
  const request: DashboardTile = {
    ...STARTING_TILES[0],
    period: { ...STARTING_TILES[0].period },
    filters: { ...STARTING_TILES[0].filters },
  };
  const requestInput = {
    title: request.title,
    measure: request.measure,
    grouping: request.grouping,
    period: request.period,
    filters: request.filters,
  };
  const query: TileQuery = {
    measure: 'sign_ups',
    grouping: 'audience',
    period: { kind: 'range', start: '2026-12-01', end: '2026-12-15' },
    filters: { campaign_id: 'run_spring', source: 'meta:ad-1', ad_network: 'meta' },
  };

  let res = await h.handlers.engineCommand(
    makeRequest('POST', '/api/dashboards/engine', {
      token: TOKEN_A,
      body: { command: { name: 'tile.request', input: requestInput } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), { state: 'done', details: requestInput });
  assert.equal(commands.length, 1);
  const first = commands[0];
  assert.equal(first.action, 'tile.request');
  assert.equal(first.client_id, COMPANY_A);
  assert.equal(first.run_id, COMPANY_A);
  assert.equal(first.workspace_id, COMPANY_A);
  assert.equal(first.location_id, COMPANY_A);
  assert.equal(first.binding_id, COMPANY_A);
  assert.equal(first.schema_version, '1.0');
  assert.equal(first.source_channel, 'command_line');
  assert.equal(first.expected_revision, 0);
  assert.deepEqual(first.approval_refs, []);
  assert.deepEqual(first.principal, { kind: 'owner', id: USER_A });
  assert.deepEqual(first.origin, { door: 'app' });
  assert.deepEqual(first.inputs, requestInput);
  assert.equal(contexts[0]?.origin, APP);
  assert.match(first.command_id, ID_PATTERN);
  assert.match(first.request_key, ID_PATTERN);

  // Company B's signed command carries B's company, never A's.
  res = await h.handlers.engineCommand(
    makeRequest('POST', '/api/dashboards/engine', {
      token: TOKEN_B,
      body: { command: { name: 'tile.data', input: query } },
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(commands.length, 2);
  assert.equal(commands[1].action, 'tile.data');
  assert.equal(commands[1].client_id, COMPANY_B);
  assert.equal(commands[1].run_id, COMPANY_B);
  assert.equal(commands[1].principal.id, USER_B);
  assert.deepEqual(commands[1].inputs, query);

  // Unsigned callers, unknown commands, bad inputs and a request-supplied
  // company never reach F95.
  commands.length = 0;
  res = await h.handlers.engineCommand(
    makeRequest('POST', '/api/dashboards/engine', { body: { command: { name: 'tile.data', input: query } } }),
  );
  assert.equal(res.status, 401);
  const badBodies: unknown[] = [
    { command: { name: 'page.move_section_up', input: { page: 'p', revision: 1, block_id: 'b' } } },
    { command: { name: 'tile.data', input: { ...query, client_id: COMPANY_B } } },
    { command: { name: 'tile.data', input: query, client_id: COMPANY_B } },
    { command: { name: 'tile.data', input: { ...query, measure: 'nope' } } },
    { command: { name: 'tile.request', input: { title: 'x' } } },
    { command: 'tile.data' },
    { command: { name: 'tile.data', input: query }, extra: true },
  ];
  for (const body of badBodies) {
    res = await h.handlers.engineCommand(
      makeRequest('POST', '/api/dashboards/engine', { token: TOKEN_A, body }),
    );
    assert.equal(res.status, 400, `refused: ${JSON.stringify(body).slice(0, 60)}`);
    assert.equal((await readJson(res)).refusal, 'bad_request');
  }
  res = await h.handlers.engineCommand(
    makeRequest('POST', '/api/dashboards/engine', { token: TOKEN_A, body: [] }),
  );
  assert.equal(res.status, 400);
  res = await h.handlers.engineCommand(
    makeRequest('POST', '/api/dashboards/engine', {
      token: TOKEN_A,
      body: { command: { name: 'tile.data', input: query }, company_id: COMPANY_B },
    }),
  );
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).refusal, 'company_from_session');
  assert.equal(commands.length, 0, 'refused requests never ask F95');

  // A failing F95 transport answers 502 without any company data.
  const broken = harness({
    engineTransport: async () => {
      throw new Error('engine unavailable');
    },
  });
  res = await broken.handlers.engineCommand(
    makeRequest('POST', '/api/dashboards/engine', { token: TOKEN_A, body: { command: { name: 'tile.data', input: query } } }),
  );
  assert.equal(res.status, 502);
  const failedJson = await readJson(res);
  assert.equal(failedJson.refusal, 'tile_data_unavailable');
  assertNoCompanyData(failedJson, 'engine transport failure');
});

test('R3: the F95 transport posts the full engine Command to the command entry and defaults to /api/command', async () => {
  const query: TileQuery = {
    measure: 'visitors',
    grouping: 'funnel',
    period: { kind: 'days', days: 7 },
    filters: { ...DEFAULT_FILTERS },
  };
  const parsed = parseTileCommand({ name: 'tile.data', input: query });
  assert.ok(parsed);
  const command = buildTileEngineCommand(parsed, { company_id: COMPANY_A, owner_id: USER_A });

  const sent: Array<{ url: string; init: RequestInit }> = [];
  const transport = makeEngineCommandTransport({
    endpoint: () => 'https://engine.example.test/api/command',
    fetchImpl: async (url, init = {}) => {
      sent.push({ url: String(url), init });
      return new Response(JSON.stringify({ state: 'done', details: sampleData(query) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.deepEqual(await transport(command, { origin: APP }), { state: 'done', details: sampleData(query) });
  assert.equal(sent[0].url, 'https://engine.example.test/api/command');
  assert.equal(sent[0].init.method, 'POST');
  assert.equal(
    sent[0].init.body,
    JSON.stringify({ company_id: COMPANY_A, command }),
    'the wrapper company matches the command client_id, as F95 requires',
  );

  // Parsing keeps only checked tile commands; other engine actions are refused.
  assert.equal(parseTileCommand({ name: 'page.block_map', input: { page: 'p', revision: 1 } }), null);
  assert.equal(parseTileCommand({ name: 'tile.data', input: { ...query, period: { kind: 'days', days: 2 } } }), null);
  assert.deepEqual(parseTileCommand({ name: 'tile.data', input: query }), { name: 'tile.data', input: query });

  // Endpoint resolution: explicit setting wins, else the app address plus
  // /api/command (keeping any base path).
  const saved = {
    app: process.env.APP_ADDRESS,
    next: process.env.NEXT_PUBLIC_APP_URL,
    vercel: process.env.VERCEL_URL,
    explicit: process.env.UFA_ENGINE_COMMAND_URL,
  };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  try {
    delete process.env.UFA_ENGINE_COMMAND_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.VERCEL_URL;
    process.env.APP_ADDRESS = 'https://app.example.test/base/';
    assert.equal(engineCommandEndpoint(), 'https://app.example.test/base/api/command');
    delete process.env.APP_ADDRESS;
    assert.equal(engineCommandEndpoint('https://request.example.test'), 'https://request.example.test/api/command');
    process.env.UFA_ENGINE_COMMAND_URL = 'https://engine.example.test/command';
    assert.equal(engineCommandEndpoint('https://request.example.test'), 'https://engine.example.test/command');
  } finally {
    restore('APP_ADDRESS', saved.app);
    restore('NEXT_PUBLIC_APP_URL', saved.next);
    restore('VERCEL_URL', saved.vercel);
    restore('UFA_ENGINE_COMMAND_URL', saved.explicit);
  }

  const unset = makeEngineCommandTransport({ endpoint: () => null });
  await assert.rejects(unset(command), /not set/);
  const empty = makeEngineCommandTransport({
    endpoint: () => 'https://engine.example.test/api/command',
    fetchImpl: async () => new Response('not json', { status: 502 }),
  });
  await assert.rejects(empty(command), /could not be reached/);
});

test('R3: the exported engine route refuses anonymous callers and accepts POST only', async () => {
  assert.equal(typeof engineRoute.POST, 'function');
  assert.equal('GET' in engineRoute, false);
  const res = await engineRoute.POST(
    new Request(`${APP}/api/dashboards/engine`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ command: { name: 'tile.data', input: {} } }),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assertNoCompanyData(await readJson(res), 'POST /api/dashboards/engine');
});
