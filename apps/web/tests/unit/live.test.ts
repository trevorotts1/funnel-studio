import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  LIVE_CHANNEL_PREFIX,
  LIVE_EVENT_NAME,
  LIVE_POLL_MS,
  createLiveFeed,
  createSupabaseEventLoader,
  createSupabaseLiveFeed,
  createSupabaseLiveTransport,
  liveTopicForCompany,
  normalizeLiveEvent,
  type LiveEvent,
  type LiveEventLoader,
  type LiveTransport,
} from '../../src/lib/live';
import { validateSession, type StoreSession } from '../../src/lib/store';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const migrationSql = readFileSync(join(repoRoot, 'supabase/migrations/0005_live.sql'), 'utf8');
const liveSource = readFileSync(join(repoRoot, 'apps/web/src/lib/live.ts'), 'utf8');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const SESSION_A: StoreSession = validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'owner' });
const SESSION_B: StoreSession = validateSession({ userId: USER_B, companyId: COMPANY_B, role: 'owner' });

const T0 = Date.parse('2026-12-23T05:00:00Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString().replace(/\.000Z$/, 'Z');

type Row = Record<string, unknown>;

function stepRow(companyId: string, seq: number, extra: Row = {}): Row {
  const eventId = `evt_${companyId.slice(0, 4)}_${String(seq).padStart(3, '0')}`;
  const body = {
    schema_version: '1.0',
    client_id: companyId,
    run_id: 'run-a',
    event_id: eventId,
    occurred_at: at(seq),
    event_type: 'step',
    step: 'make_page',
    state: 'done',
    line: `step ${seq}`,
    ...extra,
  };
  return {
    client_id: companyId,
    event_id: eventId,
    run_id: 'run-a',
    kind: 'step_event',
    seq,
    given_text: JSON.stringify(body),
    text: JSON.stringify(body),
  };
}

function liveEvent(companyId: string, seq: number, extra: Row = {}): LiveEvent {
  const row = stepRow(companyId, seq, extra);
  return normalizeLiveEvent(row, companyId) as LiveEvent;
}

// ---------------------------------------------------------------------------
// A stand-in for the Supabase query builder, recording every filter.
// ---------------------------------------------------------------------------

type Filter = { op: string; col: string; val: unknown };

class FakeSupabase {
  rows: Row[] = [];
  calls: Array<{ table: string; filters: Filter[]; order: { col: string; ascending: boolean } | null }> = [];
  dropCompanyFilter = false;

  constructor(rows: Row[] = []) {
    this.rows = rows.map((row) => ({ ...row }));
  }

  schema(name: string) {
    assert.equal(name, 'ufa', "engine tables are read in the engine's schema");
    return this;
  }

  from(table: string) {
    return new FakeQuery(this, table);
  }
}

class FakeQuery {
  private filters: Filter[] = [];
  private orderBy: { col: string; ascending: boolean } | null = null;
  private db: FakeSupabase;
  private table: string;

  constructor(db: FakeSupabase, table: string) {
    this.db = db;
    this.table = table;
  }

  select(_columns = '*'): this {
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ op: 'eq', col, val });
    return this;
  }

  gt(col: string, val: unknown): this {
    this.filters.push({ op: 'gt', col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orderBy = { col, ascending: opts?.ascending !== false };
    return this;
  }

  maybeSingle(): Promise<{ data: Row | null; error: { message: string } | null }> {
    return Promise.resolve(this.run(true) as { data: Row | null; error: { message: string } | null });
  }

  single(): Promise<{ data: Row | null; error: { message: string } | null }> {
    return Promise.resolve(this.run(true) as { data: Row | null; error: { message: string } | null });
  }

  then<T1 = { data: Row[]; error: null }, T2 = never>(
    onfulfilled?: ((value: { data: Row[]; error: null }) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
  ): Promise<T1 | T2> {
    return Promise.resolve(this.run(false) as { data: Row[]; error: null }).then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (this.db.dropCompanyFilter && filter.col === 'company_id') return true;
      if (filter.op === 'gt') return Number(row[filter.col]) > Number(filter.val);
      return row[filter.col] === filter.val;
    });
  }

  private run(single: boolean): { data: Row | Row[] | null; error: { message: string } | null } {
    this.db.calls.push({ table: this.table, filters: this.filters, order: this.orderBy });
    let rows = this.db.rows.filter((row) => this.matches(row));
    if (this.orderBy) {
      const { col, ascending } = this.orderBy;
      rows = rows.slice().sort((a, b) => {
        const av = a[col] as string | number;
        const bv = b[col] as string | number;
        return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
      });
    }
    if (single) return { data: rows[0] ?? null, error: null };
    return { data: rows, error: null };
  }
}

// ---------------------------------------------------------------------------
// A stand-in for one private Realtime channel.
// ---------------------------------------------------------------------------

class FakeTransport implements LiveTransport {
  calls: Array<{ session: StoreSession; onEvent: (payload: unknown) => void; onStatus: (status: string) => void }> = [];
  closed = 0;

  subscribe(args: { session: StoreSession; onEvent: (payload: unknown) => void; onStatus: (status: string) => void }): () => void {
    this.calls.push(args);
    return () => {
      this.closed += 1;
    };
  }

  status(value: string): void {
    for (const call of this.calls) call.onStatus(value);
  }

  emit(payload: unknown): void {
    for (const call of this.calls) call.onEvent(payload);
  }
}

type FakeChannel = {
  name: string;
  options: unknown;
  handlers: Array<{ event: string; callback: (message: unknown) => void }>;
  statusCallback: ((status: string) => void) | null;
  unsubscribed: number;
};

type FakeChannelApi = {
  on(event: 'broadcast', filter: { event: string }, callback: (message: unknown) => void): FakeChannelApi;
  subscribe(callback: (status: string) => void): FakeChannelApi;
  unsubscribe(): Promise<string>;
};

class FakeRealtimeClient {
  channels: FakeChannel[] = [];

  channel(name: string, options?: unknown): FakeChannelApi {
    const entry: FakeChannel = { name, options, handlers: [], statusCallback: null, unsubscribed: 0 };
    this.channels.push(entry);
    const api: FakeChannelApi = {
      on(event, filter, callback) {
        assert.equal(event, 'broadcast');
        entry.handlers.push({ event: filter.event, callback });
        return api;
      },
      subscribe(callback) {
        entry.statusCallback = callback;
        return api;
      },
      unsubscribe() {
        entry.unsubscribed += 1;
        return Promise.resolve('ok');
      },
    };
    return api;
  }

  send(status: string): void {
    for (const entry of this.channels) entry.statusCallback?.(status);
  }

  broadcast(payload: unknown): void {
    for (const entry of this.channels) {
      for (const handler of entry.handlers) {
        handler.callback({ type: 'broadcast', event: handler.event, payload });
      }
    }
  }
}

class ManualTimers {
  private now = 0;
  private nextId = 1;
  private jobs = new Map<number, { at: number; callback: () => void }>();

  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.jobs.set(id, { at: this.now + ms, callback });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.jobs.delete(handle as number);
  };

  async tick(ms: number): Promise<void> {
    this.now += ms;
    for (;;) {
      const due = [...this.jobs.entries()]
        .filter(([, job]) => job.at <= this.now)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      if (due.length === 0) break;
      const [id, job] = due[0];
      this.jobs.delete(id);
      job.callback();
      await flush();
    }
    await flush();
  }

  get pending(): number {
    return this.jobs.size;
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolveFlush) => setImmediate(resolveFlush));
}

// ---------------------------------------------------------------------------
// F105-A1 — a screen that misses ten events while offline shows all ten, once,
// in order, on return.
// ---------------------------------------------------------------------------

test('F105-A1: ten events missed while offline appear once, in order, on return', async () => {
  const table = new FakeSupabase([]);
  let offline = false;
  const loader: LiveEventLoader = async (session, after, query) => {
    if (offline) throw new Error('offline');
    return createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' })(
      session,
      after,
      query,
    );
  };
  const transport = new FakeTransport();
  const timers = new ManualTimers();
  const feed = createLiveFeed({
    session: SESSION_A,
    load: loader,
    transport,
    pollMs: 1000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  const batches: string[][] = [];
  feed.onEvents((added) => batches.push(added.map((event) => event.event_id)));

  await feed.start();
  assert.equal(transport.calls.length, 1);
  assert.equal(feed.events.length, 0);

  // The live line goes away and the screen is offline. Ten events happen.
  offline = true;
  transport.status('CHANNEL_ERROR');
  for (let seq = 1; seq <= 10; seq += 1) table.rows.push(stepRow(COMPANY_A, seq));
  await timers.tick(1000); // the fallback ask fails, and it keeps asking
  assert.equal(feed.events.length, 0);
  assert.equal(timers.pending, 1, 'it keeps asking while the live line is unavailable');

  // Back on the live line: all ten arrive from the table, in stored order.
  offline = false;
  transport.status('SUBSCRIBED');
  await flush();
  await flush();

  assert.deepEqual(batches.flat(), table.rows.map((row) => row.event_id));
  assert.deepEqual(feed.events.map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const shown = batches.flat();
  assert.equal(new Set(shown).size, 10, 'each event is shown once');
  assert.equal(feed.events.length, 10);

  // Asking again after the return, or a late broadcast, changes nothing.
  await feed.refresh();
  transport.emit(table.rows[4]);
  await flush();
  assert.equal(batches.flat().length, 10, 'no event is shown twice');
  assert.equal(feed.events.length, 10);
  feed.stop();
});

test('F105-A1: a broadcast that jumps over stored events asks for the gap first and stays in order', async () => {
  const table = new FakeSupabase([stepRow(COMPANY_A, 1)]);
  const transport = new FakeTransport();
  const timers = new ManualTimers();
  const feed = createLiveFeed({
    session: SESSION_A,
    load: createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' }),
    transport,
    pollMs: 1000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  const shown: string[] = [];
  feed.onEvents((added) => shown.push(...added.map((event) => event.event_id)));
  await feed.start();
  assert.equal(feed.events.length, 1);

  table.rows.push(stepRow(COMPANY_A, 2), stepRow(COMPANY_A, 3), stepRow(COMPANY_A, 4));
  transport.emit(table.rows[3]);
  await flush();
  await flush();
  assert.deepEqual(feed.events.map((event) => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(shown, [table.rows[0].event_id, table.rows[1].event_id, table.rows[2].event_id, table.rows[3].event_id]);
  feed.stop();
});

// ---------------------------------------------------------------------------
// F105-A2 — a session for company A is never sent an event of company B.
// ---------------------------------------------------------------------------

test('F105-A2: the channel is private and named for the company only', async () => {
  const client = new FakeRealtimeClient();
  const transport = createSupabaseLiveTransport(client as unknown as SupabaseClient);
  let payload: unknown = null;
  let unsubscribe: (() => void) | null = null;
  unsubscribe = transport.subscribe({
    session: SESSION_A,
    onEvent: (value) => {
      payload = value;
    },
    onStatus: () => {},
  });
  assert.equal(client.channels.length, 1);
  assert.equal(client.channels[0].name, `${LIVE_CHANNEL_PREFIX}${COMPANY_A}`);
  assert.equal(liveTopicForCompany(COMPANY_A), client.channels[0].name);
  assert.deepEqual(client.channels[0].options, { config: { private: true } });
  assert.equal(client.channels[0].handlers[0].event, LIVE_EVENT_NAME);

  client.broadcast({ event_id: 'evt_b_001', company_id: COMPANY_B, seq: 1 });
  assert.deepEqual(payload, { event_id: 'evt_b_001', company_id: COMPANY_B, seq: 1 });
  unsubscribe?.();
  assert.equal(client.channels[0].unsubscribed, 1);
});

test('F105-A2: company B events are dropped from broadcasts and from the table, with the session company filter', async () => {
  const table = new FakeSupabase([
    stepRow(COMPANY_A, 1),
    stepRow(COMPANY_B, 2),
    { ...stepRow(COMPANY_A, 3), client_id: COMPANY_B },
    { ...stepRow(COMPANY_A, 4), client_id: COMPANY_B, event_id: 'evt_b_requested', run_id: 'run-b' },
  ]);
  const transport = new FakeTransport();
  const timers = new ManualTimers();
  const feed = createLiveFeed({
    session: SESSION_A,
    load: createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' }),
    transport,
    pollMs: 1000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  await feed.start();
  assert.deepEqual(feed.events.map((event) => event.event_id), ['evt_1111_001']);
  assert.ok(
    table.calls.some((call) => call.filters.some((filter) => filter.col === 'client_id' && filter.val === COMPANY_A)),
    'the loader filters by the session company',
  );

  // A broadcast carrying company B's event is refused by the screen too.
  transport.emit(JSON.parse(String(stepRow(COMPANY_B, 2).text)));
  transport.emit(stepRow(COMPANY_B, 2));
  transport.emit({ ...liveEvent(COMPANY_B, 3), company_id: COMPANY_B });
  await flush();
  assert.deepEqual(feed.events.map((event) => event.event_id), ['evt_1111_001']);
  assert.equal(normalizeLiveEvent(stepRow(COMPANY_B, 2), COMPANY_A), null);
  assert.equal(normalizeLiveEvent({ ...liveEvent(COMPANY_A, 2), company_id: COMPANY_B }, COMPANY_A), null);
  feed.stop();
});

test('F105-A2: the database lets a session receive only its own company private topic and never send', () => {
  assert.match(migrationSql, /create policy app_live_company_receive on realtime\.messages\s+for select to authenticated/);
  assert.match(migrationSql, /\(select realtime\.topic\(\)\) = public\.app_live_topic\(\(select public\.app_company_id\(\)\)::text\)/);
  assert.match(migrationSql, /create or replace function public\.app_live_topic\(p_company_id text\)/);
  assert.match(migrationSql, /'company:' \|\| p_company_id/);
  assert.doesNotMatch(migrationSql, /for insert to authenticated/i, 'a session never broadcasts');
  assert.doesNotMatch(migrationSql, /for update to authenticated/i);
  assert.doesNotMatch(migrationSql, /for delete to authenticated/i);
  assert.doesNotMatch(migrationSql, /\bto anon\b/i);
  assert.match(migrationSql, /perform realtime\.send\(v_row, 'event', v_topic, true\)/, 'broadcasts are private');
  assert.doesNotMatch(migrationSql, /realtime\.broadcast_changes/i, 'never table-change updates');
  assert.doesNotMatch(liveSource, /postgres_changes/);
});

// ---------------------------------------------------------------------------
// F105-A3 — with the live line unavailable the screen still updates by asking.
// ---------------------------------------------------------------------------

test('F105-A3: polling updates the screen when the channel errors, goes silent, or is absent', async () => {
  for (const mode of ['error', 'silent', 'absent'] as const) {
    const table = new FakeSupabase([stepRow(COMPANY_A, 1)]);
    const transport = mode === 'absent' ? null : new FakeTransport();
    const timers = new ManualTimers();
    const feed = createLiveFeed({
      session: SESSION_A,
      load: createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' }),
      transport,
      pollMs: 2500,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const shown: number[] = [];
    feed.onEvents((added) => shown.push(...added.map((event) => event.seq)));
    await feed.start();
    if (mode === 'error') transport?.status('CHANNEL_ERROR');
    if (mode === 'silent') {
      assert.equal(timers.pending, 1, 'the fallback asks when the live line never answers');
      assert.equal(feed.status, 'connecting');
    }
    table.rows.push(stepRow(COMPANY_A, 2));
    await timers.tick(2500);
    await flush();
    assert.equal(feed.status, 'polling', `${mode}: polling`);
    assert.deepEqual(feed.events.map((event) => event.seq), [1, 2], `${mode}: new event by asking`);
    assert.deepEqual(shown, [1, 2]);
    table.rows.push(stepRow(COMPANY_A, 3));
    await timers.tick(2500);
    assert.deepEqual(feed.events.map((event) => event.seq), [1, 2, 3], `${mode}: keeps asking`);
    feed.stop();
    assert.equal(feed.status, 'stopped');
    assert.equal(timers.pending, 0, 'closing clears the timer');
  }
});

test('F105-A3: a failed ask is not a stop, and the screen is live again once the channel returns', async () => {
  const table = new FakeSupabase([stepRow(COMPANY_A, 1)]);
  const transport = new FakeTransport();
  const timers = new ManualTimers();
  let failNext = false;
  const base = createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' });
  const feed = createLiveFeed({
    session: SESSION_A,
    load: async (session, after, query) => {
      if (failNext) {
        failNext = false;
        throw new Error('the ask failed');
      }
      return base(session, after, query);
    },
    transport,
    pollMs: 1000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  await feed.start();
  transport.status('TIMED_OUT');
  assert.equal(feed.status, 'polling');
  failNext = true;
  table.rows.push(stepRow(COMPANY_A, 2));
  await timers.tick(1000); // fails, no throw out of the screen
  assert.equal(feed.events.length, 1);
  table.rows.push(stepRow(COMPANY_A, 3));
  await timers.tick(1000); // asks again and catches up in order
  assert.deepEqual(feed.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(timers.pending, 1);

  transport.status('SUBSCRIBED');
  await flush();
  await flush();
  assert.equal(feed.status, 'live');
  assert.equal(timers.pending, 0, 'polling stops while the live line is back');
  table.rows.push(stepRow(COMPANY_A, 4));
  await timers.tick(5000);
  assert.equal(feed.events.length, 3, 'no poll runs while live');
  transport.emit(table.rows[3]);
  await flush();
  assert.deepEqual(feed.events.map((event) => event.seq), [1, 2, 3, 4]);
  feed.stop();
});

test('F105-A3: a live line that never answers falls back to asking after the poll interval', async () => {
  const table = new FakeSupabase([stepRow(COMPANY_A, 1)]);
  const transport = new FakeTransport();
  const timers = new ManualTimers();
  const feed = createLiveFeed({
    session: SESSION_A,
    load: createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' }),
    transport,
    pollMs: 3000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  await feed.start();
  assert.equal(feed.status, 'connecting');
  table.rows.push(stepRow(COMPANY_A, 2));
  await timers.tick(3000);
  await flush();
  assert.equal(feed.status, 'polling');
  assert.deepEqual(feed.events.map((event) => event.seq), [1, 2]);
  feed.stop();
});

// ---------------------------------------------------------------------------
// Supporting behaviour: the stored row shape, the default loader, the default
// poll interval and malformed input.
// ---------------------------------------------------------------------------

test('normalizeLiveEvent accepts the engine row (text JSON, client_id) and rejects malformed rows', () => {
  const row = stepRow(COMPANY_A, 7);
  const event = normalizeLiveEvent(row, COMPANY_A);
  assert.ok(event);
  assert.equal(event.event_type, 'step');
  assert.equal(event.run_id, 'run-a');
  assert.equal(event.occurred_at, at(7));
  assert.equal(event.body.step, 'make_page');

  const card = normalizeLiveEvent(
    {
      company_id: COMPANY_A,
      event_id: 'evt_card_1',
      run_id: null,
      event_type: 'card',
      seq: 8,
      occurred_at: at(8),
      body: { card_kind: 'page', title: 'Home' },
    },
    COMPANY_A,
  );
  assert.equal(card?.event_type, 'card');
  assert.equal(card?.run_id, null);

  assert.equal(normalizeLiveEvent(null, COMPANY_A), null);
  assert.equal(normalizeLiveEvent('not an object', COMPANY_A), null);
  assert.equal(normalizeLiveEvent({ ...row, event_id: 'bad id!' }, COMPANY_A), null);
  assert.equal(normalizeLiveEvent({ ...row, seq: 1.5 }, COMPANY_A), null);
  assert.equal(normalizeLiveEvent({ ...row, occurred_at: 'yesterday' }, COMPANY_A), null);
  assert.equal(normalizeLiveEvent({ ...row, text: '{not json' }, COMPANY_A), null);
  assert.equal(normalizeLiveEvent({ ...row, client_id: COMPANY_B }, COMPANY_A), null);
});

test('the Supabase loader reads after the last event, filters by company and keeps stored order', async () => {
  const table = new FakeSupabase([
    stepRow(COMPANY_A, 1),
    stepRow(COMPANY_A, 2),
    stepRow(COMPANY_A, 3),
    stepRow(COMPANY_B, 4),
    { ...stepRow(COMPANY_A, 5), kind: 'card_event', text: JSON.stringify({ ...JSON.parse(String(stepRow(COMPANY_A, 5).text)), event_type: 'card' }) },
  ]);
  const loader = createSupabaseEventLoader(table as unknown as SupabaseClient, { companyColumn: 'client_id' });
  const first = await loader(SESSION_A, null, {});
  assert.deepEqual(first.map((event) => event.seq), [1, 2, 3, 5]);
  assert.ok(first.every((event) => event.company_id === COMPANY_A));

  const after = await loader(SESSION_A, 'evt_1111_003', {});
  assert.deepEqual(after.map((event) => event.seq), [5]);
  assert.ok(table.calls.some((call) => call.filters.some((filter) => filter.op === 'gt' && filter.col === 'seq' && filter.val === 3)));
  assert.ok(table.calls.some((call) => call.order?.col === 'seq' && call.order.ascending === true));

  // A cursor that is gone makes the loader ask from the start; the screen's
  // own seen set still keeps every event once.
  const missingCursor = await loader(SESSION_A, 'evt_missing_001', {});
  assert.deepEqual(missingCursor.map((event) => event.seq), [1, 2, 3, 5]);

  const onlySteps = await loader(SESSION_A, null, { event_types: ['step'] });
  assert.deepEqual(onlySteps.map((event) => event.seq), [1, 2, 3]);
  const onlyRunB = await loader(SESSION_A, null, { run_id: 'run-b' });
  assert.deepEqual(onlyRunB, []);
});

test('the default live feed wires the stored events, a private channel and the poll fallback', async () => {
  const table = new FakeSupabase([stepRow(COMPANY_A, 1)]);
  const realtime = new FakeRealtimeClient();
  const client = Object.assign(realtime, {
    schema(name: string) {
      assert.equal(name, 'ufa');
      return this;
    },
    from(tableName: string) {
      assert.equal(tableName, 'events');
      return table.from(tableName);
    },
  }) as unknown as SupabaseClient;
  const timers = new ManualTimers();
  const feed = createSupabaseLiveFeed(client, SESSION_A, {
    pollMs: 1000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  await feed.start();
  assert.equal(feed.events.length, 1);
  assert.equal(realtime.channels[0].name, `${LIVE_CHANNEL_PREFIX}${COMPANY_A}`);
  assert.deepEqual(realtime.channels[0].options, { config: { private: true } });

  realtime.send('SUBSCRIBED');
  await flush();
  await flush();
  assert.equal(feed.status, 'live');
  table.rows.push(stepRow(COMPANY_A, 2));
  realtime.broadcast(table.rows[1]);
  await flush();
  assert.deepEqual(feed.events.map((event) => event.seq), [1, 2]);
  feed.stop();
  assert.equal(realtime.channels[0].unsubscribed, 1);
  assert.equal(LIVE_POLL_MS, 3000);
});

test('a second screen session for company B sees only company B, with its own topic', async () => {
  const rows = [stepRow(COMPANY_A, 1), stepRow(COMPANY_B, 1)];
  const loader = createSupabaseEventLoader(new FakeSupabase(rows) as unknown as SupabaseClient, {
    companyColumn: 'client_id',
  });
  const timers = new ManualTimers();
  const feed = createLiveFeed({
    session: SESSION_B,
    load: loader,
    transport: new FakeTransport(),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  await feed.start();
  assert.deepEqual(feed.events.map((event) => event.company_id), [COMPANY_B]);
  assert.equal(feed.topic, `${LIVE_CHANNEL_PREFIX}${COMPANY_B}`);
  feed.stop();
});

test('0005_live.sql is safe to apply twice and needs no Supabase schema to parse', () => {
  assert.match(migrationSql, /create or replace function public\.app_live_broadcast_event\(\)/);
  assert.match(migrationSql, /create or replace function public\.app_live_attach_events\(\)/);
  assert.match(migrationSql, /after insert on %s for each row execute function public\.app_live_broadcast_event\(\)/);
  assert.match(migrationSql, /set search_path = public, pg_temp/);
  assert.match(migrationSql, /if to_regclass\('realtime\.messages'\) is not null then/);
  assert.match(migrationSql, /if not exists \(\s*select 1 from pg_policies/);
  assert.doesNotMatch(migrationSql, /\bcreate table\b/i, 'the engine store owns the events table');
  assert.doesNotMatch(migrationSql, /\bcreate index\b/i);
  assert.doesNotMatch(migrationSql, /\bdrop\s+(table|view|policy|function)\b(?!\s+trigger\b)/i, 'no destructive statements');
  assert.match(migrationSql, /drop trigger if exists app_live_events_broadcast on %s/);
  assert.match(migrationSql, /policyname = 'app_live_company_receive'/);
  assert.doesNotMatch(migrationSql, /\bemail\b|\bphone\b|\bsecret\b|\btoken\b/i);
});
