import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createHash, createHmac, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MemoryAuthStore } from '../../src/lib/auth/store';
import type { SessionIssuer, IssueOwnerResult, VerifySignInResult } from '../../src/lib/auth/issuer';
import type { RawIssuedSession } from '../../src/lib/auth/session';
import { SESSION_COOKIE } from '../../src/lib/auth/session-constants';
import { INTERFACE_CALLS, interfaceCallSchema, moveFileSchema, type MoveFile } from '../../src/lib/contract/cloud';
import { moveFileDigest } from '../../src/lib/contract/digest';
import { originTagForChat } from '../../src/lib/contract/header';
import {
  DOOR_BOX_HEADER,
  DOOR_CALLS,
  DOOR_CALL_WINDOW_MS,
  DOOR_FUTURE_SKEW_MS,
  DOOR_OWNER_LINK_TTL_MS,
  DOOR_RATE_LIMIT_PER_MINUTE,
  DOOR_RESULT_BYTES,
  DOOR_RESULT_WAIT_MS,
  DOOR_SIGNATURE_HEADER,
  DOOR_TIME_HEADER,
  DOORS_ROUTE,
  ENGINE_NOT_ANSWERING_WORDS,
  KEEPER_STOPPED_WORDS,
  MemoryDoorStore,
  OPEN_LINK_ROUTE,
  RECORDS_NOT_READY_WORDS,
  SLOW_DOWN_WORDS,
  SlidingWindowRateLimiter,
  SupabaseDoorStore,
  chatIdForRequest,
  defaultKeeperStatus,
  doorSigningText,
  makeDoorHandler,
  makeOpenLinkHandler,
  ownerLinkHash,
  type DoorsDeps,
} from '../../src/lib/doors';
import { createKeeperHandler } from '../../src/app/api/keeper/route-factory';
import { SupabaseJobStore, createInMemoryJobStore, utcSeconds, type JobRow } from '../../src/lib/jobs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const appDir = join(webRoot, 'src/app');
const docsFile = join(repoRoot, 'docs/INTERFACE.md');
const v1Dir = join(appDir, 'api/v1');

const APP = 'https://app.example.test';
const CC_A = 'https://cc-a.example.test';
const CC_B = 'https://cc-b.example.test';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const COMPANY_A = 'company_demo_a';
const COMPANY_B = 'company_demo_b';
const OWNER_LINK_SECRET_A = 'fixture-owner-link-alpha';
const OWNER_LINK_SECRET_B = 'fixture-owner-link-beta';

function iso(ms: number): string {
  return utcSeconds(new Date(ms));
}

type KeyPair = { publicKeyPem: string; privateKey: KeyObject };

function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

function fakeAccessToken(ownerId: string, companyId: string, nowSec: number): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: ownerId,
    exp: nowSec + 3600,
    app_metadata: { company_id: companyId, role: 'owner' },
  })}.standin`;
}

class StandInIssuer implements SessionIssuer {
  accounts = new Map<string, { company_id: string }>();
  issued: string[] = [];
  nowMs: () => number = () => T0;

  addOwner(ownerId: string, companyId: string): void {
    this.accounts.set(ownerId, { company_id: companyId });
  }

  async issueForOwner(ownerId: string, companyId: string): Promise<IssueOwnerResult> {
    const acct = this.accounts.get(ownerId);
    if (!acct || acct.company_id !== companyId) return { ok: false, reason: 'unknown_owner' };
    this.issued.push(ownerId);
    const nowSec = Math.floor(this.nowMs() / 1000);
    const raw: RawIssuedSession = {
      access_token: fakeAccessToken(ownerId, companyId, nowSec),
      refresh_token: 'standin-refresh',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: nowSec + 3600,
      user: { id: ownerId, app_metadata: { company_id: companyId, role: 'owner' } },
    };
    return { ok: true, raw };
  }

  async setChosenCompany(_ownerId: string, _companyId: string): Promise<void> {
    return;
  }

  async sendSignInCode(_email: string): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> {
    return { ok: true };
  }

  async verifySignInCode(_email: string, _code: string): Promise<VerifySignInResult> {
    return { ok: false, reason: 'wrong_code' };
  }
}

function makeHarness(over: Partial<DoorsDeps> = {}) {
  const boxes = new MemoryAuthStore();
  const store = new MemoryDoorStore();
  const jobs = createInMemoryJobStore({
    companies: [
      { company_id: COMPANY_A, app_on: true },
      { company_id: COMPANY_B, app_on: true },
    ],
  });
  const keyA = newKeyPair();
  const keyB = newKeyPair();
  boxes.addCompany({ company_id: COMPANY_A, company_name: 'Company A', app_on: true });
  boxes.addCompany({ company_id: COMPANY_B, company_name: 'Company B', app_on: true });
  boxes.addBox({ id: 'box_a', company_id: COMPANY_A, public_key: keyA.publicKeyPem, box_address: CC_A });
  boxes.addBox({ id: 'box_b', company_id: COMPANY_B, public_key: keyB.publicKeyPem, box_address: CC_B });
  store.seedOwner(COMPANY_A, 'owner_a');
  store.seedOwner(COMPANY_B, 'owner_b');
  const issuer = new StandInIssuer();
  issuer.addOwner('owner_a', COMPANY_A);
  issuer.addOwner('owner_b', COMPANY_B);
  const clock = { now: T0 };
  issuer.nowMs = () => clock.now;
  const deps: DoorsDeps = {
    boxes,
    store,
    jobs,
    appAddress: APP,
    ownerLinkSecret: OWNER_LINK_SECRET_A,
    issuer,
    now: () => clock.now,
    rateLimiter: new SlidingWindowRateLimiter(),
    keeperStatus: () => ({ running: true, last_seen_at: iso(T0 - 30_000) }),
    ...over,
  };
  return {
    deps,
    boxes,
    store,
    jobs,
    issuer,
    keyA,
    keyB,
    clock,
    handler: makeDoorHandler(() => deps),
    open: makeOpenLinkHandler(() => deps),
  };
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function signedHeaders(
  boxId: string,
  privateKey: KeyObject,
  body: Record<string, unknown>,
  timestamp: number,
): Record<string, string> {
  const stamp = iso(timestamp);
  const signature = cryptoSign(
    null,
    Buffer.from(doorSigningText({ box_id: boxId, timestamp: stamp, call: body }), 'utf8'),
    privateKey,
  ).toString('base64url');
  return {
    'content-type': 'application/json',
    [DOOR_BOX_HEADER]: boxId,
    [DOOR_TIME_HEADER]: stamp,
    [DOOR_SIGNATURE_HEADER]: signature,
  };
}

async function callDoor(
  handler: (request: Request) => Promise<Response>,
  boxId: string,
  privateKey: KeyObject,
  body: Record<string, unknown>,
  timestamp: number,
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  const res = await handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: signedHeaders(boxId, privateKey, body, timestamp),
      body: JSON.stringify(body),
    }),
  );
  return { res, json: await readJson(res) };
}

async function callA(
  h: ReturnType<typeof makeHarness>,
  body: Record<string, unknown>,
  timestamp = h.clock.now,
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  return callDoor(h.handler, 'box_a', h.keyA.privateKey, body, timestamp);
}

async function callB(
  h: ReturnType<typeof makeHarness>,
  body: Record<string, unknown>,
  timestamp = h.clock.now,
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  return callDoor(h.handler, 'box_b', h.keyB.privateKey, body, timestamp);
}

const CHAT_A = 'chat_demo_a1';
const CHAT_B = 'chat_demo_b1';

function seedChat(
  h: ReturnType<typeof makeHarness>,
  companyId: string,
  chatId: string,
  extra: { state?: 'idle' | 'working' | 'waiting'; title?: string } = {},
): void {
  h.store.seedChat({
    chat_id: chatId,
    company_id: companyId,
    title: extra.title ?? 'Plan my next move',
    state: extra.state ?? 'idle',
    last_activity_at: iso(T0 - 60_000),
    created_at: iso(T0 - 120_000),
  });
}

function buildMove(
  from: 'box' | 'app',
  to: 'box' | 'app',
  companyId: string,
  campaigns: Array<Record<string, unknown>>,
  exportedAt = iso(T0),
): MoveFile {
  const unsigned: Omit<MoveFile, 'digest'> = {
    version: 1,
    from,
    to,
    company_id: companyId,
    exported_at: exportedAt,
    campaigns,
  };
  return moveFileSchema.parse({ ...unsigned, digest: moveFileDigest(unsigned) });
}

function campaignRecord(companyId: string, runId: string, revision = 1): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: companyId,
    workspace_id: 'workspace_demo',
    location_id: 'location_demo',
    run_id: runId,
    revision,
    offer_revision: 1,
    build_state: 'draft',
    provider_delivery_state: 'absent',
    experiment_state: 'none',
    working_mode: 'do_it_for_me',
  };
}

function walkFiles(dir: string): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walkFiles(full));
    else found.push(full);
  }
  return found;
}

// A small recording stand-in for the Supabase client: it keeps rows in memory
// and records the table, operation, payload and filters of every query the
// production store sends. No network and no real database.
type StoredRow = Record<string, unknown>;
type RecordingFilter = { kind: 'eq' | 'is' | 'gt'; column: string; value: unknown };
type RecordedQuery = {
  table: string;
  op: 'select' | 'insert' | 'update';
  columns: string | null;
  payload: unknown;
  filters: RecordingFilter[];
  order: Array<{ column: string; ascending: boolean }>;
  limit: number | null;
  mode: 'many' | 'maybeSingle' | 'single';
};
type RecordingResult = { data: unknown; error: { code?: string; message?: string } | null };

function filterMatches(row: StoredRow, filters: RecordingFilter[]): boolean {
  for (const filter of filters) {
    const value = row[filter.column];
    if (filter.kind === 'eq' || filter.kind === 'is') {
      if (value !== filter.value) return false;
    } else {
      const left = typeof value === 'string' ? Date.parse(value) : value;
      const right = typeof filter.value === 'string' ? Date.parse(filter.value) : filter.value;
      if (!(typeof left === 'number' && typeof right === 'number' && left > right)) return false;
    }
  }
  return true;
}

class RecordingQuery implements PromiseLike<RecordingResult> {
  op: RecordedQuery['op'] = 'select';
  columns: string | null = null;
  payload: unknown = null;
  filters: RecordingFilter[] = [];
  orderBy: Array<{ column: string; ascending: boolean }> = [];
  limitCount: number | null = null;
  mode: RecordedQuery['mode'] = 'many';
  private executed: RecordingResult | null = null;

  constructor(private readonly client: RecordingClient, private readonly table: string) {}

  select(columns: string): this {
    this.columns = columns;
    return this;
  }
  insert(payload: unknown): this {
    this.op = 'insert';
    this.payload = payload;
    return this;
  }
  update(payload: unknown): this {
    this.op = 'update';
    this.payload = payload;
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push({ kind: 'eq', column, value });
    return this;
  }
  is(column: string, value: unknown): this {
    this.filters.push({ kind: 'is', column, value });
    return this;
  }
  gt(column: string, value: unknown): this {
    this.filters.push({ kind: 'gt', column, value });
    return this;
  }
  order(column: string, options?: { ascending?: boolean }): this {
    this.orderBy.push({ column, ascending: options?.ascending ?? true });
    return this;
  }
  limit(count: number): this {
    this.limitCount = count;
    return this;
  }
  maybeSingle(): this {
    this.mode = 'maybeSingle';
    return this;
  }
  single(): this {
    this.mode = 'single';
    return this;
  }

  private snapshot(): RecordedQuery {
    return {
      table: this.table,
      op: this.op,
      columns: this.columns,
      payload: this.payload,
      filters: this.filters.map((filter) => ({ ...filter })),
      order: this.orderBy.map((entry) => ({ ...entry })),
      limit: this.limitCount,
      mode: this.mode,
    };
  }

  private execute(): RecordingResult {
    if (!this.executed) this.executed = this.client.run(this.snapshot());
    return this.executed;
  }

  then<TResult1 = RecordingResult, TResult2 = never>(
    onfulfilled?: ((value: RecordingResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve()
      .then(() => this.execute())
      .then(onfulfilled, onrejected);
  }
}

class RecordingClient {
  readonly queries: RecordedQuery[] = [];
  private readonly tables = new Map<string, StoredRow[]>();
  private idSeq = 0;

  schema(name: string) {
    assert.equal(name, 'ufa', "engine tables are read in the engine's schema");
    return this;
  }

  from(table: string): RecordingQuery {
    return new RecordingQuery(this, table);
  }

  rows(table: string): StoredRow[] {
    return (this.tables.get(table) ?? []).map((row) => ({ ...row }));
  }

  private tableRows(table: string): StoredRow[] {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  run(query: RecordedQuery): RecordingResult {
    this.queries.push(query);
    if (query.op === 'select') return this.runSelect(query);
    if (query.op === 'insert') return this.runInsert(query);
    return this.runUpdate(query);
  }

  private resultFor(rows: StoredRow[], mode: RecordedQuery['mode']): RecordingResult {
    const copies = rows.map((row) => ({ ...row }));
    if (mode === 'maybeSingle') return { data: copies[0] ?? null, error: null };
    if (mode === 'single') {
      if (copies.length === 0) return { data: null, error: { code: 'PGRST116', message: 'no row' } };
      return { data: copies[0], error: null };
    }
    return { data: copies, error: null };
  }

  private runSelect(query: RecordedQuery): RecordingResult {
    const rows = this.tableRows(query.table)
      .filter((row) => filterMatches(row, query.filters))
      .sort((a, b) => {
        for (const entry of query.order) {
          const left = a[entry.column];
          const right = b[entry.column];
          let cmp: number;
          if (typeof left === 'number' && typeof right === 'number') cmp = left - right;
          else cmp = String(left ?? '').localeCompare(String(right ?? ''));
          if (cmp !== 0) return entry.ascending ? cmp : -cmp;
        }
        return 0;
      });
    const limited = query.limit === null ? rows : rows.slice(0, query.limit);
    return this.resultFor(limited, query.mode);
  }

  private violatesUnique(table: string, row: StoredRow, rows: StoredRow[]): boolean {
    if (rows.some((existing) => existing.id === row.id)) return true;
    if (table === 'pairing_codes' && rows.some((existing) => existing.code_hash === row.code_hash)) return true;
    if (table === 'turns') {
      if (rows.some((existing) => existing.chat_id === row.chat_id && existing.seq === row.seq)) return true;
      if (
        row.request_key !== null &&
        row.request_key !== undefined &&
        rows.some((existing) => existing.company_id === row.company_id && existing.request_key === row.request_key)
      ) {
        return true;
      }
    }
    if (
      table === 'chat_campaign_links' &&
      rows.some((existing) => existing.chat_id === row.chat_id && existing.run_id === row.run_id)
    ) {
      return true;
    }
    return false;
  }

  private runInsert(query: RecordedQuery): RecordingResult {
    const rows = this.tableRows(query.table);
    const incoming = Array.isArray(query.payload) ? (query.payload as StoredRow[]) : [query.payload as StoredRow];
    const inserted: StoredRow[] = [];
    for (const raw of incoming) {
      const row: StoredRow = { ...raw };
      if (row.id === undefined) row.id = `${query.table}_${++this.idSeq}`;
      if (this.violatesUnique(query.table, row, rows)) {
        return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
      }
      rows.push(row);
      inserted.push({ ...row });
    }
    return this.resultFor(inserted, query.mode);
  }

  private runUpdate(query: RecordedQuery): RecordingResult {
    const patch = query.payload as StoredRow;
    const changed: StoredRow[] = [];
    for (const row of this.tableRows(query.table)) {
      if (!filterMatches(row, query.filters)) continue;
      Object.assign(row, patch);
      changed.push({ ...row });
    }
    return this.resultFor(changed, query.mode);
  }
}

// ---------------------------------------------------------------------------
// F97-A2 — an unsigned call, a call signed by an unpaired key and a call older
// than its time window are refused.
// ---------------------------------------------------------------------------

test('F97-A2: unsigned calls, unpaired keys and calls older than the time window are refused', async () => {
  const h = makeHarness();
  const readEvents = { version: 1, call: 'read_events', request_key: 'req_sig_1', door: 'chat', after: null, run_id: null };

  // No signature headers at all.
  let res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(readEvents),
    }),
  );
  assert.equal(res.status, 401);
  let json = await readJson(res);
  assert.equal(json?.refusal, 'door_unsigned');
  assert.deepEqual(Object.keys(json ?? {}).sort(), ['message', 'ok', 'refusal'], 'a refusal carries no company data');
  assert.equal(res.headers.get('set-cookie'), null);

  // Only part of the signature headers.
  res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [DOOR_BOX_HEADER]: 'box_a', [DOOR_TIME_HEADER]: iso(T0) },
      body: JSON.stringify(readEvents),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal((await readJson(res))?.refusal, 'door_unsigned');

  // A good signed call works.
  let r = await callA(h, readEvents);
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.ok, true);

  // Box not paired at all.
  const stranger = newKeyPair();
  r = await callDoor(h.handler, 'box_missing', stranger.privateKey, readEvents, T0);
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_box_not_paired');

  // Signed by an unpaired key under a paired box's id.
  r = await callDoor(h.handler, 'box_a', stranger.privateKey, readEvents, T0);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_wrong_signature');

  // Signed by another paired box's key.
  r = await callDoor(h.handler, 'box_a', h.keyB.privateKey, readEvents, T0);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_wrong_signature');

  // Body changed after signing.
  const headers = signedHeaders('box_a', h.keyA.privateKey, readEvents, T0);
  res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...readEvents, after: 'evt_changed' }),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal((await readJson(res))?.refusal, 'door_wrong_signature');

  // Revoked box is treated as unpaired.
  h.boxes.addBox({
    id: 'box_old',
    company_id: COMPANY_A,
    public_key: newKeyPair().publicKeyPem,
    box_address: CC_A,
    revoked_at: iso(T0 - 1000),
  });
  r = await callDoor(h.handler, 'box_old', newKeyPair().privateKey, readEvents, T0);
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_box_not_paired');

  // Older than the five-minute window.
  r = await callA(h, { ...readEvents, request_key: 'req_old' }, T0 - DOOR_CALL_WINDOW_MS - 1);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_too_old');
  assert.match(String(r.json?.message), /older than its time window/i);

  // Exactly at the edge of the window still passes; one second beyond does not.
  r = await callA(h, { ...readEvents, request_key: 'req_edge' }, T0 - DOOR_CALL_WINDOW_MS);
  assert.equal(r.res.status, 200);
  r = await callA(h, { ...readEvents, request_key: 'req_late' }, T0 - DOOR_CALL_WINDOW_MS - 1000);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_too_old');

  // Too far in the future.
  r = await callA(h, { ...readEvents, request_key: 'req_future' }, T0 + DOOR_FUTURE_SKEW_MS + 1000);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_not_yet_valid');
  r = await callA(h, { ...readEvents, request_key: 'req_skew' }, T0 + 30_000);
  assert.equal(r.res.status, 200, 'a small clock difference is allowed');

  // A time that is not a UTC time.
  res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [DOOR_BOX_HEADER]: 'box_a',
        [DOOR_TIME_HEADER]: 'yesterday',
        [DOOR_SIGNATURE_HEADER]: 'AAAA',
      },
      body: JSON.stringify(readEvents),
    }),
  );
  assert.equal(res.status, 400);
  assert.equal((await readJson(res))?.refusal, 'door_time_invalid');
});

// ---------------------------------------------------------------------------
// F97-A1 — the same words sent twice with one request key make one chat and
// one job.
// ---------------------------------------------------------------------------

test('F97-A1: the same words sent twice with one request key make one chat and one job', async () => {
  const h = makeHarness();
  const body = {
    version: 1,
    call: 'start_chat',
    request_key: 'req_a1_once',
    door: 'chat',
    chat_id: null,
    words: 'Make me a page for the evening class.',
    page_ref: null,
  };

  const first = await callA(h, body);
  assert.equal(first.res.status, 200);
  assert.equal(first.json?.ok, true);
  assert.equal(first.json?.call, 'start_chat');
  assert.equal(first.json?.company_id, COMPANY_A, 'company comes from the pairing');
  const chatId = String(first.json?.chat_id);
  const turnId = String(first.json?.turn_id);
  const jobId = String(first.json?.job_id);
  assert.ok(chatId.length > 0 && turnId.length > 0 && jobId.length > 0);
  assert.equal(first.json?.job_state, 'queued');

  assert.equal(h.store.allChats().length, 1);
  assert.equal(h.store.allTurns().length, 1);
  let jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1, 'one job queued');
  assert.equal(jobs[0].job_id, jobId);
  assert.equal(jobs[0].kind, 'turn');
  assert.equal(jobs[0].request_key, 'req_a1_once');
  assert.equal(jobs[0].chat_id, chatId);
  assert.equal(jobs[0].state, 'queued');
  const turn = h.store.allTurns()[0];
  assert.equal(turn.turn_id, turnId);
  assert.equal(turn.text, body.words);
  assert.equal(turn.role, 'owner');
  assert.equal(turn.origin_tag, originTagForChat(chatId));
  assert.equal(turn.request_key, 'req_a1_once');

  // The same words again with the same request key: one chat, one job, same answer.
  const second = await callA(h, body);
  assert.equal(second.res.status, 200);
  assert.equal(second.json?.chat_id, chatId);
  assert.equal(second.json?.turn_id, turnId);
  assert.equal(second.json?.job_id, jobId);
  assert.equal(h.store.allChats().length, 1, 'still one chat');
  assert.equal(h.store.allTurns().length, 1, 'still one turn');
  jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1, 'still one job');

  // The same key with different words is refused and writes nothing.
  const changed = await callA(h, { ...body, words: 'Something else entirely.' });
  assert.equal(changed.res.status, 409);
  assert.equal(changed.json?.refusal, 'door_request_key_reused');
  assert.equal(h.store.allChats().length, 1);
  assert.equal(h.store.allTurns().length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 1);

  // Two calls at the same moment with one key still make one chat and one job.
  const raceBody = { ...body, request_key: 'req_a1_race', words: 'Race me to one chat.' };
  const [r1, r2] = await Promise.all([callA(h, raceBody), callA(h, raceBody)]);
  assert.equal(r1.res.status, 200);
  assert.equal(r2.res.status, 200);
  assert.equal(r1.json?.chat_id, r2.json?.chat_id);
  assert.equal(r1.json?.turn_id, r2.json?.turn_id);
  assert.equal(r1.json?.job_id, r2.json?.job_id);
  assert.equal(h.store.allChats().length, 2);
  assert.equal(h.store.allTurns().length, 2);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 2);

  // The same request key from another company is that company's own call.
  const other = await callB(h, body);
  assert.equal(other.res.status, 200);
  assert.notEqual(other.json?.chat_id, chatId, 'the other company gets its own chat');
  assert.equal(other.json?.company_id, COMPANY_B);
  assert.equal(h.store.allChats().filter((chat) => chat.company_id === COMPANY_B).length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_B })).length, 1);

  // Continuing an existing chat adds one turn and one job.
  seedChat(h, COMPANY_A, CHAT_A);
  const cont1 = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_cont_1',
    door: 'chat',
    chat_id: CHAT_A,
    words: 'First in this chat.',
    page_ref: 'page_demo_1',
  });
  assert.equal(cont1.res.status, 200);
  assert.equal(cont1.json?.chat_id, CHAT_A);
  assert.equal(h.store.allTurns().filter((t) => t.chat_id === CHAT_A).length, 1);
  assert.equal(h.store.allTurns().find((t) => t.chat_id === CHAT_A)?.page_ref, 'page_demo_1');
  const cont2 = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_cont_2',
    door: 'chat',
    chat_id: CHAT_A,
    words: 'Second in this chat.',
    page_ref: null,
  });
  assert.equal(cont2.res.status, 200);
  assert.notEqual(cont2.json?.turn_id, cont1.json?.turn_id);
  assert.equal(h.store.allTurns().filter((t) => t.chat_id === CHAT_A).length, 2);
  assert.equal((await h.store.getChat(COMPANY_A, CHAT_A))?.state, 'working');

  // A chat id of another company is refused and nothing is written.
  seedChat(h, COMPANY_B, CHAT_B);
  const before = h.store.allTurns().length;
  const wrong = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_wrong_chat',
    door: 'chat',
    chat_id: CHAT_B,
    words: 'This chat is not mine.',
    page_ref: null,
  });
  assert.equal(wrong.res.status, 404);
  assert.equal(wrong.json?.refusal, 'door_chat_not_found');
  assert.equal(h.store.allTurns().length, before);
});

// ---------------------------------------------------------------------------
// F97-A3 — no call exists that decides an approval (a test lists the routes).
// ---------------------------------------------------------------------------

test('F122-A4: with the company app off its paired box is refused and nothing is kept, but campaigns still move', async () => {
  const h = makeHarness();
  h.boxes.companies.find((row) => row.company_id === COMPANY_A)!.app_on = false;
  const start = { version: 1, call: 'start_chat', request_key: 'req_off', door: 'claude-nine', chat_id: null, words: 'Build it.', page_ref: null };
  const read = { version: 1, call: 'read_events', door: 'claude-nine', after: null, run_id: null };
  for (const body of [start, { ...read, request_key: 'req_off_read' }]) {
    const r = await callA(h, body);
    assert.deepEqual([r.res.status, r.json?.refusal], [403, 'app_not_on']);
  }
  assert.equal(h.store.allTurns().length, 0);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 0);

  // Moving campaigns in comes before the switch, and Command Center's event pull keeps reading.
  const mayMove = await callA(h, { ...read, request_key: 'req_off_may_move', door: 'chat', run_id: 'move-check' });
  assert.equal(mayMove.res.status, 200, 'Command Center asks this before the box locks its campaigns');
  const file = buildMove('box', 'app', COMPANY_A, []);
  const moved = await callA(h, {
    version: 1, call: 'transfer_campaign', request_key: 'req_off_move', door: 'chat', direction: 'import', run_id: 'none', move_file: file,
  });
  assert.equal(moved.res.status, 200);
  assert.equal((await callA(h, { ...read, request_key: 'req_off_pull', door: 'schedule' })).res.status, 200);

  // The same words with the same key work once the app is on.
  h.boxes.companies.find((row) => row.company_id === COMPANY_A)!.app_on = true;
  assert.equal((await callA(h, start)).res.status, 200);
});

test('F97-A3: the v1 routes hold only the six signed calls, and no call or route decides an approval', async () => {
  const routeFiles = walkFiles(v1Dir)
    .filter((file) => file.endsWith('/route.ts'))
    .sort();
  assert.ok(routeFiles.length >= 2, 'the route walk finds the v1 routes');
  const routes = routeFiles.map((file) => '/' + relative(appDir, dirname(file)).split('\\').join('/'));
  assert.deepEqual(routes.sort(), ['/api/v1/doors', '/api/v1/open'], 'exactly the two v1 routes exist');

  const approvalWords = /approv|decid|decision|grant|permit|allow_|yes_|consent/i;
  for (const route of routes) {
    assert.equal(approvalWords.test(route), false, `${route} is not an approval route`);
  }

  // The doors route is POST only; the open-link route is GET only.
  const doorsMod = (await import(pathToFileURL(join(appDir, 'api/v1/doors/route.ts')).href)) as Record<string, unknown>;
  const openMod = (await import(pathToFileURL(join(appDir, 'api/v1/open/route.ts')).href)) as Record<string, unknown>;
  const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];
  assert.deepEqual(httpMethods.filter((m) => typeof doorsMod[m] === 'function'), ['POST']);
  assert.deepEqual(httpMethods.filter((m) => typeof openMod[m] === 'function'), ['GET']);

  // The six call names equal the frozen contract's list and none of them is an approval call.
  assert.deepEqual([...DOOR_CALLS], [...INTERFACE_CALLS]);
  assert.deepEqual([...INTERFACE_CALLS], [
    'start_chat',
    'read_chat',
    'answer_question',
    'owner_link',
    'read_events',
    'transfer_campaign',
  ]);
  assert.equal(DOOR_CALLS.length, 6);
  for (const name of DOOR_CALLS) assert.equal(approvalWords.test(name), false, `${name} is not an approval call`);

  // An approval-deciding call name is refused by the frozen contract and by the route.
  const h = makeHarness();
  const fakeCall = { version: 1, call: 'decide_approval', request_key: 'req_approve_1', door: 'chat' };
  assert.equal(interfaceCallSchema.safeParse(fakeCall).success, false);
  const signed = await callA(h, fakeCall);
  assert.equal(signed.res.status, 400);
  assert.equal(signed.json?.refusal, 'door_call_malformed');
  assert.equal(h.store.allTurns().length, 0);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 0);

  // The doors source names exactly the contract's six calls and no approval call.
  const doorsSource = readFileSync(join(webRoot, 'src/lib/doors.ts'), 'utf8');
  const quotedCalls = [...doorsSource.matchAll(/'([a-z_]+)'/g)]
    .map((match) => match[1])
    .filter((word) => INTERFACE_CALLS.includes(word as (typeof INTERFACE_CALLS)[number]));
  const uniqueQuoted = [...new Set(quotedCalls)].sort();
  assert.deepEqual(uniqueQuoted, [...INTERFACE_CALLS].sort());
  assert.equal(/call:\s*['"][^'"]*(approv|decid)[^'"]*['"]/i.test(doorsSource), false, 'no approval call literal');

  // The route walk F96-A7 and F93-A1 run: an anonymous caller gets 401, no company data, no cookie.
  const companyKeys = ['company_id', 'companies', 'chats', 'turns', 'jobs', 'events', 'session', 'data', 'move_file'];
  for (const [routePath, mod, method] of [
    ['/api/v1/doors', doorsMod, 'POST'],
    ['/api/v1/open', openMod, 'GET'],
  ] as const) {
    const handler = mod[method] as (request: Request) => Promise<Response>;
    const response = await handler(
      new Request(`${APP}${routePath}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      }),
    );
    assert.ok(response.status === 401 || response.status === 403, `${method} ${routePath} refuses anonymous callers`);
    const body = await response.text();
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const key of companyKeys) assert.equal(key in parsed, false, `${method} ${routePath} leaks no ${key}`);
    assert.equal(response.headers.get('set-cookie'), null);
  }
});

// ---------------------------------------------------------------------------
// F97-A4 — events after a point come back in order, for the caller's company
// only, and asking again with the same point returns the same events.
// ---------------------------------------------------------------------------

test('F97-A4: events after a point come back in order, for the caller company only, and the same point returns the same events', async () => {
  const h = makeHarness();
  const ev = (eventId: string, runId: string, eventType: string, extra: Record<string, unknown> = {}) => ({
    schema_version: '1.0',
    event_id: eventId,
    run_id: runId,
    event_type: eventType,
    occurred_at: iso(T0 - 1000),
    ...extra,
  });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a1', 'run_demo_a', 'step', { step: 'step_1', state: 'done', line: 'First step' }) });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a2', 'run_demo_a', 'card', { card_kind: 'page', title: 'Draft page' }) });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a3', 'run_demo_a', 'step', { step: 'step_2', state: 'done', line: 'Second step' }) });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_b', event: ev('evt_a4', 'run_demo_b', 'named', { event_type: 'mode', body: { working_mode: 'drive_it_myself' } }) });
  h.store.seedEvent({ company_id: COMPANY_B, run_id: 'run_demo_b', event: ev('evt_b1', 'run_demo_b', 'step', { step: 'step_1', state: 'done', line: 'B step' }) });

  const base = { version: 1, call: 'read_events', door: 'schedule' };

  // Everything, in stored order.
  let r = await callA(h, { ...base, request_key: 'req_ev_all', after: null, run_id: null });
  assert.equal(r.res.status, 200);
  let events = r.json?.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.event_id), ['evt_a1', 'evt_a2', 'evt_a3', 'evt_a4']);
  assert.equal(r.json?.next_after, 'evt_a4');

  // After a point returns only later events.
  r = await callA(h, { ...base, request_key: 'req_ev_after', after: 'evt_a2', run_id: null });
  assert.equal(r.res.status, 200);
  events = r.json?.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.event_id), ['evt_a3', 'evt_a4']);
  assert.equal(events[0].event_type, 'step');
  assert.equal(events[1].event_type, 'mode');

  // Asking again with the same point returns exactly the same events.
  const again = await callA(h, { ...base, request_key: 'req_ev_after_again', after: 'evt_a2', run_id: null });
  assert.deepEqual(again.json?.events, events);
  assert.equal(again.json?.next_after, 'evt_a4');

  // At the end: no events, point unchanged.
  r = await callA(h, { ...base, request_key: 'req_ev_end', after: 'evt_a4', run_id: null });
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json?.events, []);
  assert.equal(r.json?.next_after, 'evt_a4');

  // Filter by run.
  r = await callA(h, { ...base, request_key: 'req_ev_run_b', after: null, run_id: 'run_demo_b' });
  assert.deepEqual((r.json?.events as Array<Record<string, unknown>>).map((e) => e.event_id), ['evt_a4']);
  r = await callA(h, { ...base, request_key: 'req_ev_run_a', after: 'evt_a1', run_id: 'run_demo_a' });
  assert.deepEqual((r.json?.events as Array<Record<string, unknown>>).map((e) => e.event_id), ['evt_a2', 'evt_a3']);

  // The other company sees only its own events, never company A's.
  r = await callB(h, { ...base, request_key: 'req_ev_b', after: null, run_id: null });
  assert.equal(r.res.status, 200);
  events = r.json?.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.event_id), ['evt_b1']);
  assert.equal(JSON.stringify(events).includes('evt_a'), false);

  // A point of another company, or an unknown point, is refused.
  r = await callA(h, { ...base, request_key: 'req_ev_other_point', after: 'evt_b1', run_id: null });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_after_not_found');
  r = await callA(h, { ...base, request_key: 'req_ev_missing_point', after: 'evt_nope', run_id: null });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_after_not_found');

  // New events join the end; the same point keeps the same order.
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a5', 'run_demo_a', 'step', { step: 'step_3', state: 'done', line: 'Third step' }) });
  r = await callA(h, { ...base, request_key: 'req_ev_new', after: 'evt_a4', run_id: null });
  assert.deepEqual((r.json?.events as Array<Record<string, unknown>>).map((e) => e.event_id), ['evt_a5']);
});

test('F113-A1: Command Center\'s pull brings the run file a finished stage names, and waits for one still being saved', async () => {
  const kept = new Map<string, Uint8Array>();
  const h = makeHarness({ files: { get: async (path) => kept.get(path) ?? null } });
  const runId = 'run_demo_a';
  const refOf = (name: string) => `runs/${COMPANY_A}/${runId}/${name}`;
  const keyOf = (name: string) => `companies/${COMPANY_A}/runs/${runId}/${name}`;
  const seed = (event_id: string, result_ref: string | undefined, occurredMs: number) =>
    h.store.seedEvent({
      company_id: COMPANY_A,
      run_id: runId,
      event: {
        schema_version: '1.0', client_id: COMPANY_A, run_id: runId, event_id, event_type: 'step', step: 'pages.plan',
        state: 'done', line: 'Done.', stage: 'plan', stage_state: result_ref ? 'done' : 'working', ...(result_ref && { result_ref }),
        occurred_at: iso(occurredMs),
      },
    });
  const pull = async (key: string, after: string | null = null, door = 'schedule') => {
    const { json } = await callA(h, { version: 1, call: 'read_events', request_key: key, door, after, run_id: null });
    return { ids: (json?.events as Array<Record<string, unknown>>).map((event) => event.event_id), files: json?.result_files, next: json?.next_after };
  };

  kept.set(keyOf('plan.json'), Buffer.from('{"plan":1}'));
  seed('evt_kept', refOf('plan.json'), T0 - 1000);
  seed('evt_gone', refOf('gone.json'), T0 - DOOR_RESULT_WAIT_MS);
  seed('evt_fresh', refOf('fresh.json'), T0 - 1000);
  seed('evt_later', undefined, T0);

  const first = await pull('req_res_1');
  assert.deepEqual(first.ids, ['evt_kept', 'evt_gone'], 'an old missing file is not waited for, a fresh one is');
  assert.equal(first.next, 'evt_gone');
  assert.deepEqual(first.files, { [refOf('plan.json')]: Buffer.from('{"plan":1}').toString('base64') });
  assert.deepEqual((await pull('req_res_2', 'evt_gone')).ids, [], 'still being saved');

  kept.set(keyOf('fresh.json'), Buffer.alloc(DOOR_RESULT_BYTES));
  const second = await pull('req_res_3', 'evt_gone');
  assert.deepEqual(second.ids, ['evt_fresh', 'evt_later']);
  assert.deepEqual(Object.keys(second.files as object), [refOf('fresh.json')]);
  assert.deepEqual((await pull('req_res_4')).ids, ['evt_kept', 'evt_gone'], 'too much for one answer: the rest comes with the next pull');

  const chat = await pull('req_res_5', null, 'chat');
  assert.equal(chat.ids.length, 4);
  assert.equal(chat.files, undefined, 'the other doors get the events alone');
});

// ---------------------------------------------------------------------------
// F97-A5 — over the rate limit the answer is a plain "slow down" and nothing
// is lost or half done.
// ---------------------------------------------------------------------------

test('F97-A5: over the rate limit the answer is a plain slow down and nothing is lost or half done', async () => {
  // The limiter itself: 20 calls a minute per copy, then slow down, then open again.
  const limiter = new SlidingWindowRateLimiter();
  for (let i = 0; i < DOOR_RATE_LIMIT_PER_MINUTE; i += 1) {
    assert.equal(limiter.hit(`${COMPANY_A}|chat`, T0 + i, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true);
  }
  const blocked = limiter.hit(`${COMPANY_A}|chat`, T0 + 61, DOOR_RATE_LIMIT_PER_MINUTE, 60_000);
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.ok(blocked.retry_after_seconds >= 1);
  assert.equal(limiter.hit(`${COMPANY_A}|claude-nine`, T0 + 61, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true, 'per door');
  assert.equal(limiter.hit(`${COMPANY_B}|chat`, T0 + 61, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true, 'per company');
  assert.equal(limiter.hit(`${COMPANY_A}|chat`, T0 + 60_000 + 1, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true, 'after a minute');

  // Through the route: fill the minute with read calls, then the 61st is slow down.
  const h = makeHarness();
  seedChat(h, COMPANY_A, CHAT_A);
  for (let i = 0; i < DOOR_RATE_LIMIT_PER_MINUTE; i += 1) {
    const r = await callA(h, { version: 1, call: 'read_chat', request_key: `req_fill_${i}`, door: 'chat', chat_id: CHAT_A });
    assert.equal(r.res.status, 200, `call ${i + 1} is allowed`);
  }
  const over = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_over_read', door: 'chat', chat_id: CHAT_A });
  assert.equal(over.res.status, 429);
  assert.equal(over.json?.ok, false);
  assert.equal(over.json?.refusal, 'slow_down');
  assert.match(String(over.json?.message), /slow down/i);
  assert.equal(String(over.json?.message), SLOW_DOWN_WORDS);
  assert.ok(Number(over.res.headers.get('retry-after')) >= 1);

  // Over the limit a start_chat writes nothing at all: no chat, no turn, no job.
  const chatsBefore = h.store.allChats().length;
  const turnsBefore = h.store.allTurns().length;
  const jobsBefore = (await h.jobs.listJobs({ company_id: COMPANY_A })).length;
  const overStart = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_over_start',
    door: 'chat',
    chat_id: null,
    words: 'This call is over the limit.',
    page_ref: null,
  });
  assert.equal(overStart.res.status, 429);
  assert.equal(overStart.json?.refusal, 'slow_down');
  assert.equal(h.store.allChats().length, chatsBefore, 'no half-made chat');
  assert.equal(h.store.allTurns().length, turnsBefore, 'no half-made turn');
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore, 'no half-made job');

  // A minute later the same request key goes through once: nothing was lost.
  h.clock.now = T0 + 60_001;
  const later = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_over_start',
    door: 'chat',
    chat_id: null,
    words: 'This call is over the limit.',
    page_ref: null,
  });
  assert.equal(later.res.status, 200);
  assert.equal(later.json?.job_state, 'queued');
  assert.equal(h.store.allChats().length, chatsBefore + 1);
  assert.equal(h.store.allTurns().length, turnsBefore + 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore + 1);
});

// ---------------------------------------------------------------------------
// F97-A6 — with the keeper stopped, each call says so in words and still
// queues the work.
// ---------------------------------------------------------------------------

test('F97-A6: with the keeper stopped each call says so in words and still queues the work', async () => {
  const h = makeHarness({ keeperStatus: () => ({ running: false, last_seen_at: iso(T0 - 180_000) }) });
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting' });
  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['yes', 'no'] });
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_keeper_1', run_id: 'run_demo_a', event_type: 'mode', occurred_at: iso(T0), body: { working_mode: 'do_it_for_me' } },
  });
  h.store.seedCampaign(COMPANY_A, campaignRecord(COMPANY_A, 'run_demo_a'));

  const assertStoppedInWords = (json: Record<string, unknown> | null, label: string) => {
    assert.equal(json?.ok, true, `${label}: the call still answers`);
    assert.equal(json?.keeper_running, false, `${label}: keeper running false`);
    assert.equal(json?.notice, KEEPER_STOPPED_WORDS);
    assert.match(String(json?.notice), /keeper is stopped/i);
    assert.match(String(json?.notice), /queued/i);
  };

  // start_chat: says so and still queues the turn job and stores the chat.
  let r = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_keeper_start',
    door: 'schedule',
    chat_id: null,
    words: 'Queue this while the keeper is stopped.',
    page_ref: null,
  });
  assertStoppedInWords(r.json, 'start_chat');
  const queuedChatId = String(r.json?.chat_id);
  const jobsAfterStart = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobsAfterStart.length, 1);
  assert.equal(jobsAfterStart[0].state, 'queued');
  assert.equal(jobsAfterStart[0].request_key, 'req_keeper_start');
  assert.equal(jobsAfterStart[0].chat_id, queuedChatId);

  // read_chat says so too.
  r = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_keeper_read', door: 'schedule', chat_id: CHAT_A });
  assertStoppedInWords(r.json, 'read_chat');

  // answer_question says so and still queues one turn job.
  r = await callA(h, {
    version: 1,
    call: 'answer_question',
    request_key: 'req_keeper_answer',
    door: 'schedule',
    chat_id: CHAT_A,
    question_id: 'q_demo_1',
    answer: 'yes',
    choice_index: 0,
  });
  assertStoppedInWords(r.json, 'answer_question');
  const jobsAfterAnswer = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobsAfterAnswer.length, 2);
  const answerJob = jobsAfterAnswer.find((job) => job.request_key === 'req_keeper_answer');
  assert.ok(answerJob);
  assert.equal(answerJob?.state, 'queued');
  assert.equal(answerJob?.chat_id, CHAT_A);

  // owner_link says so and still issues its one-use link.
  r = await callA(h, { version: 1, call: 'owner_link', request_key: 'req_keeper_link', door: 'schedule' });
  assertStoppedInWords(r.json, 'owner_link');
  assert.match(String(r.json?.link), /\/api\/v1\/open\?link=/);

  // read_events says so.
  r = await callA(h, { version: 1, call: 'read_events', request_key: 'req_keeper_events', door: 'schedule', after: null, run_id: null });
  assertStoppedInWords(r.json, 'read_events');
  assert.equal((r.json?.events as unknown[]).length, 1);

  // transfer_campaign says so and still exports.
  r = await callA(h, {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req_keeper_export',
    door: 'schedule',
    direction: 'export',
    run_id: 'run_demo_a',
    move_file: null,
  });
  assertStoppedInWords(r.json, 'transfer_campaign');
  assert.equal(((r.json?.move_file as Record<string, unknown>)?.campaigns as unknown[]).length, 1);

  // With the keeper running, the same calls carry no notice.
  const running = makeHarness();
  seedChat(running, COMPANY_A, CHAT_A);
  const ok = await callA(running, { version: 1, call: 'read_chat', request_key: 'req_running_read', door: 'chat', chat_id: CHAT_A });
  assert.equal(ok.json?.keeper_running, true);
  assert.equal(ok.json?.notice, null);
});

test('F97-A6: the real detector says stopped for a company with no job and right after a call queued one, until the keeper runs', async () => {
  const h = makeHarness({ keeperStatus: undefined });
  seedChat(h, COMPANY_A, CHAT_A);
  let calls = 0;
  const read = async () => {
    calls += 1;
    const { json } = await callA(h, { version: 1, call: 'read_chat', request_key: `req_real_${calls}`, door: 'chat', chat_id: CHAT_A });
    assert.equal(json?.ok, true);
    assert.equal(json?.notice, json?.keeper_running ? null : KEEPER_STOPPED_WORDS);
    return json?.keeper_running;
  };
  const keeper = createKeeperHandler(
    { store: h.jobs, runner: async () => ({ state: 'done' }), timedEngine: false, now: () => new Date(h.clock.now) },
    { schedulerToken: 'fixture-clock' },
  );
  const runKeeper = async () => {
    const res = await keeper(new Request(`${APP}/api/keeper`, { method: 'POST', headers: { authorization: 'Bearer fixture-clock' } }));
    assert.equal(res.status, 200);
  };
  const start = (key: string) =>
    callA(h, { version: 1, call: 'start_chat', request_key: key, door: 'chat', chat_id: null, words: 'Work for later.', page_ref: null });

  // No job at all and the keeper never ran.
  assert.equal(await read(), false);
  // The call that queues the first job says so too, and the job is there.
  const first = await start('req_real_start');
  assert.equal(first.json?.notice, KEEPER_STOPPED_WORDS);
  assert.deepEqual((await h.jobs.listJobs({ company_id: COMPANY_A })).map((job) => job.state), ['queued']);
  assert.equal(await read(), false, 'a job queued a moment ago does not hide it');

  await runKeeper();
  assert.equal(await read(), true);
  h.clock.now += 2 * 60_000;
  assert.equal(await read(), true, 'two minutes is still in time');
  h.clock.now += 1_000;
  assert.equal(await read(), false);
  assert.equal((await start('req_real_again')).json?.notice, KEEPER_STOPPED_WORDS);

  await runKeeper();
  process.env.FUNNEL_STUDIO_PAUSED = '1';
  try {
    assert.equal(await read(), false, 'a paused keeper starts nothing, so it counts as stopped');
  } finally {
    delete process.env.FUNNEL_STUDIO_PAUSED;
  }
});

test('F97-A6: the database keeps one time of the last keeper run', async () => {
  let ran: string | null = null;
  const client = {
    rpc: async (name: string, args?: { p_beat_at: string }) => {
      if (name === 'app_record_keeper_beat') ran = args?.p_beat_at.replace('Z', '+00:00') ?? null;
      else assert.equal(name, 'app_last_keeper_beat');
      return { data: name === 'app_last_keeper_beat' ? ran : null, error: null };
    },
  } as unknown as SupabaseClient;
  const jobs = new SupabaseJobStore({ client });
  assert.deepEqual(await defaultKeeperStatus({ jobs }, T0), { running: false, last_seen_at: null });
  await jobs.recordKeeperBeat(iso(T0));
  assert.deepEqual(await defaultKeeperStatus({ jobs }, T0 + 60_000), { running: true, last_seen_at: iso(T0) });
});

// ---------------------------------------------------------------------------
// The remaining calls: read_chat, answer_question, owner_link, transfer_campaign
// ---------------------------------------------------------------------------

// As the engine stores them (EngineBridge.emit, engine/host/compose.py): the agent has no turn of its own.
function agentEvent(companyId: string, chatId: string, turnId: string, runId: string | null, eventType: string, body: Record<string, unknown>) {
  return {
    client_id: companyId, run_id: runId, event_type: eventType,
    origin: { door: 'app', ref: originTagForChat(chatId) }, occurred_at: iso(T0 - 20_000),
    body: { chat_id: chatId, turn_id: turnId, created_at: iso(T0 - 20_000), ...body },
  };
}
function seedAgentWords(h: ReturnType<typeof makeHarness>, companyId: string, chatId: string, turnId: string, text: string, runId: string | null = null): void {
  h.store.seedEvent({
    company_id: companyId,
    run_id: runId,
    event: {
      ...agentEvent(companyId, chatId, turnId, runId, 'message', { role: 'agent', text }),
      event_id: `message:${companyId}:${chatId}:${turnId}:${text}`,
    },
  });
}
function seedQuestionCard(h: ReturnType<typeof makeHarness>, companyId: string, chatId: string, turnId: string, prompt: string): void {
  h.store.seedEvent({
    company_id: companyId,
    run_id: null,
    event: {
      ...agentEvent(companyId, chatId, turnId, null, 'question', {
        kind: 'card', card_kind: 'question', state: 'waiting_on_owner', content: { text: prompt },
        payload: { question_id: 'q_demo_1', questions: [{ question_id: 'q_demo_1', prompt, choices: [] }] },
      }),
      event_id: `card:question:${companyId}:${chatId}:${turnId}`,
    },
  });
}

test('read_chat gives the agent\'s newest words and its question in a chat with no campaign, never another chat\'s or company\'s', async () => {
  const h = makeHarness();
  const OTHER_CHAT = 'chat_other_same_company';
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting' });
  seedChat(h, COMPANY_A, OTHER_CHAT, {});
  const read = async (requestKey: string) =>
    (await callA(h, { version: 1, call: 'read_chat', request_key: requestKey, door: 'chat', chat_id: CHAT_A })).json;

  seedAgentWords(h, COMPANY_A, OTHER_CHAT, 'turn_other', 'Other chat words');
  seedAgentWords(h, COMPANY_B, CHAT_A, 'turn_demo_1', 'Other company words');
  assert.equal((await read('req_words_1'))?.latest_agent_words, null, 'the agent has said nothing here');

  seedAgentWords(h, COMPANY_A, CHAT_A, 'turn_demo_1', 'Hello.');
  seedAgentWords(h, COMPANY_A, CHAT_A, 'turn_demo_2', 'I can do that.');
  seedAgentWords(h, COMPANY_A, CHAT_A, 'turn_demo_2', 'One thing first.');
  assert.equal((await read('req_words_2'))?.latest_agent_words, 'I can do that.\n\nOne thing first.');

  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['gold', 'blue'] });
  seedQuestionCard(h, COMPANY_A, CHAT_A, 'turn_demo_2', 'Which colour?');
  seedAgentWords(h, COMPANY_A, OTHER_CHAT, 'turn_other', 'Other chat words, later');
  seedQuestionCard(h, COMPANY_A, OTHER_CHAT, 'turn_other', 'Other chat question');
  seedQuestionCard(h, COMPANY_B, CHAT_A, 'turn_demo_2', 'Other company question');
  const asked = await read('req_words_3');
  assert.deepEqual((asked?.chat as Record<string, unknown>).campaign_run_ids, []);
  assert.equal(asked?.latest_agent_words, 'I can do that.\n\nOne thing first.\n\nWhich colour?');
  assert.deepEqual(asked?.waiting_question, { question_id: 'q_demo_1', choices: ['gold', 'blue'] });

  // A turn that only asks.
  seedQuestionCard(h, COMPANY_A, CHAT_A, 'turn_demo_3', 'Which size?');
  assert.equal((await read('req_words_4'))?.latest_agent_words, 'Which size?');
});

test('read_chat returns the chat state, latest words, its cards and waiting question, for its company only', async () => {
  const h = makeHarness();
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting', title: 'Evening class' });
  seedChat(h, COMPANY_B, CHAT_B, { state: 'idle', title: 'Other company chat' });
  h.store.seedTurn({
    turn_id: 'turn_demo_1', company_id: COMPANY_A, chat_id: CHAT_A, role: 'owner',
    text: 'Make me a page.', page_ref: null, request_key: 'req_old_1', created_at: iso(T0 - 30_000),
  });
  h.store.seedTurn({
    turn_id: 'turn_demo_3', company_id: COMPANY_B, chat_id: CHAT_B, role: 'owner',
    text: 'B secret words', page_ref: null, request_key: 'req_b_1', created_at: iso(T0 - 20_000),
  });
  await h.store.linkChatRun(COMPANY_A, CHAT_A, 'run_demo_a');
  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['gold', 'blue'] });

  const origin = originTagForChat(CHAT_A);
  seedAgentWords(h, COMPANY_A, CHAT_A, 'turn_demo_1', 'I can do that.', 'run_demo_a');
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_card_1', run_id: 'run_demo_a', event_type: 'card', card_kind: 'page', title: 'Draft page', origin: { door: 'app', ref: origin } },
  });
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_card_other_chat', run_id: 'run_demo_a', event_type: 'card', card_kind: 'page', title: 'Other chat card', origin: { door: 'app', ref: 'studio:another_chat' } },
  });
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_not_linked',
    event: { schema_version: '1.0', event_id: 'evt_card_unlinked', run_id: 'run_not_linked', event_type: 'card', card_kind: 'page', title: 'Unlinked run card', origin: { door: 'app', ref: origin } },
  });
  h.store.seedEvent({
    company_id: COMPANY_B,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_card_b', run_id: 'run_demo_a', event_type: 'card', card_kind: 'page', title: 'B card', origin: { door: 'app', ref: origin } },
  });

  let r = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_read_1', door: 'chat', chat_id: CHAT_A });
  assert.equal(r.res.status, 200);
  assert.equal((r.json?.chat as Record<string, unknown>).chat_id, CHAT_A);
  assert.equal((r.json?.chat as Record<string, unknown>).title, 'Evening class');
  assert.equal((r.json?.chat as Record<string, unknown>).state, 'waiting');
  assert.deepEqual((r.json?.chat as Record<string, unknown>).campaign_run_ids, ['run_demo_a']);
  assert.equal(r.json?.latest_owner_words, 'Make me a page.');
  assert.equal(r.json?.latest_agent_words, 'I can do that.');
  assert.equal(r.json?.latest_turn_id, 'turn_demo_1');
  const cards = r.json?.cards as Array<Record<string, unknown>>;
  assert.deepEqual(cards.map((card) => card.event_id), ['evt_card_1']);
  assert.equal((r.json?.waiting_question as Record<string, unknown>).question_id, 'q_demo_1');
  assert.equal(JSON.stringify(r.json).includes('B secret words'), false, 'never another company\'s words');
  assert.equal(JSON.stringify(r.json).includes('B card'), false, 'never another company\'s card');

  // The same request key returns the same answer.
  const again = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_read_1', door: 'chat', chat_id: CHAT_A });
  assert.deepEqual(again.json, r.json);

  // Another company's chat is not found.
  r = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_read_2', door: 'chat', chat_id: CHAT_B });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_chat_not_found');
  r = await callB(h, { version: 1, call: 'read_chat', request_key: 'req_read_3', door: 'chat', chat_id: CHAT_A });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_chat_not_found');
});

test('answer_question stores the owner answer, clears the waiting question, queues one turn job and replays its request key', async () => {
  const h = makeHarness();
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting' });
  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['gold', 'blue'] });
  seedChat(h, COMPANY_B, CHAT_B, { state: 'waiting' });
  h.store.seedWaitingQuestion(COMPANY_B, CHAT_B, { question_id: 'q_demo_b', choices: ['x', 'y'] });

  const answer = {
    version: 1,
    call: 'answer_question',
    request_key: 'req_answer_1',
    door: 'chat',
    chat_id: CHAT_A,
    question_id: 'q_demo_1',
    answer: 'blue',
    choice_index: 1,
  };

  // Wrong question, out-of-range choice and another company's chat write nothing.
  let r = await callA(h, { ...answer, request_key: 'req_wrong_q', question_id: 'q_other' });
  assert.equal(r.res.status, 409);
  assert.equal(r.json?.refusal, 'door_question_not_waiting');
  r = await callA(h, { ...answer, request_key: 'req_bad_choice', choice_index: 9 });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_choice_out_of_range');
  r = await callA(h, { ...answer, request_key: 'req_other_chat', chat_id: CHAT_B });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_chat_not_found');
  assert.equal(h.store.allTurns().length, 0);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 0);

  // A real answer.
  r = await callA(h, answer);
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.chat_id, CHAT_A);
  assert.equal(r.json?.question_id, 'q_demo_1');
  assert.equal(r.json?.job_state, 'queued');
  const turnId = String(r.json?.turn_id);
  const jobId = String(r.json?.job_id);
  const turns = h.store.allTurns();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn_id, turnId);
  assert.equal(turns[0].role, 'owner');
  assert.equal(turns[0].text, 'blue');
  assert.equal(turns[0].request_key, 'req_answer_1');
  assert.equal(turns[0].origin_tag, originTagForChat(CHAT_A));
  const jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].job_id, jobId);
  assert.equal(jobs[0].kind, 'turn');
  assert.equal(jobs[0].chat_id, CHAT_A);
  assert.equal(jobs[0].payload.question_id, 'q_demo_1');
  assert.equal(jobs[0].payload.choice_index, 1);
  assert.equal((await h.store.getChat(COMPANY_A, CHAT_A))?.state, 'working');
  assert.equal(await h.store.getWaitingQuestion(COMPANY_A, CHAT_A), null);

  // Replay with the same request key returns the first answer and writes nothing new.
  const replay = await callA(h, answer);
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json?.turn_id, turnId);
  assert.equal(replay.json?.job_id, jobId);
  assert.equal(h.store.allTurns().length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 1);

  // Same key, different answer is refused.
  const changed = await callA(h, { ...answer, answer: 'gold', choice_index: 0 });
  assert.equal(changed.res.status, 409);
  assert.equal(changed.json?.refusal, 'door_request_key_reused');

  // The question is no longer waiting for a different answer.
  const second = await callA(h, { ...answer, request_key: 'req_answer_2' });
  assert.equal(second.res.status, 409);
  assert.equal(second.json?.refusal, 'door_question_not_waiting');

  // Company B's question can only be answered through box B.
  const bAnswer = await callB(h, { ...answer, request_key: 'req_b_answer', chat_id: CHAT_B, question_id: 'q_demo_b' });
  assert.equal(bAnswer.res.status, 200);
  assert.equal(bAnswer.json?.company_id, COMPANY_B);
  assert.equal(h.store.allTurns().filter((turn) => turn.company_id === COMPANY_B).length, 1);
});

test('owner_link issues a one-use ten-minute link and the open target trades it for one owner session', async () => {
  const h = makeHarness();
  const call = { version: 1, call: 'owner_link', request_key: 'req_link_1', door: 'chat' };

  const first = await callA(h, call);
  assert.equal(first.res.status, 200);
  assert.equal(first.json?.one_use, true);
  assert.equal(first.json?.expires_in_seconds, 600);
  assert.equal(first.json?.expires_at, iso(T0 + DOOR_OWNER_LINK_TTL_MS));
  const link = String(first.json?.link);
  assert.ok(link.startsWith(`${APP}${OPEN_LINK_ROUTE}?link=`));
  const token = new URL(link).searchParams.get('link') ?? '';
  assert.ok(token.length >= 16);

  // Only the hash is stored; the link itself is not in the row.
  const rows = h.store.allOwnerLinks();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].link_hash, ownerLinkHash(token));
  assert.equal(rows[0].company_id, COMPANY_A);
  assert.equal(rows[0].box_id, 'box_a');
  assert.equal(JSON.stringify(rows).includes(token), false, 'the raw link token is never stored');
  assert.equal(rows[0].expires_at, iso(T0 + DOOR_OWNER_LINK_TTL_MS));

  // A repeat with the same request key returns the first link and makes no second row.
  const replay = await callA(h, call);
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json?.link, link);
  assert.equal(h.store.allOwnerLinks().length, 1);

  // Opening the link trades it for one owner session and one first-party cookie.
  const opened = await h.open(new Request(link, { method: 'GET' }));
  assert.equal(opened.status, 303);
  assert.equal(opened.headers.get('location'), '/');
  const cookies = opened.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(cookies[0], /HttpOnly/);
  assert.match(cookies[0], /Secure/);
  assert.match(cookies[0], /SameSite=Lax/);
  assert.equal(/Domain=/i.test(cookies[0]), false);
  assert.deepEqual(h.issuer.issued, ['owner_a'], 'the company owner was signed in');

  // One use: the same link is refused and sets no cookie.
  const reused = await h.open(new Request(link, { method: 'GET' }));
  assert.equal(reused.status, 401);
  assert.equal((await readJson(reused))?.refusal, 'door_link_used');
  assert.equal(reused.headers.getSetCookie().length, 0);

  // Ten minutes: a fresh link works just before expiry and fails at the edge.
  h.clock.now = T0 + 1000;
  const secondCall = await callA(h, { ...call, request_key: 'req_link_2' });
  const secondLink = String(secondCall.json?.link);
  h.clock.now = T0 + 1000 + DOOR_OWNER_LINK_TTL_MS - 1;
  const edge = await h.open(new Request(secondLink, { method: 'GET' }));
  assert.equal(edge.status, 303);
  h.clock.now = T0 + 1000 + DOOR_OWNER_LINK_TTL_MS;
  const lateCall = await callA(h, { ...call, request_key: 'req_link_3' });
  h.clock.now = T0 + 1000 + DOOR_OWNER_LINK_TTL_MS + DOOR_OWNER_LINK_TTL_MS;
  const late = await h.open(new Request(String(lateCall.json?.link), { method: 'GET' }));
  assert.equal(late.status, 401);
  assert.equal((await readJson(late))?.refusal, 'door_link_expired');

  // A link from box B signs in company B's owner, never A's.
  const bCall = await callB(h, { ...call, request_key: 'req_link_b' });
  const bOpen = await h.open(new Request(String(bCall.json?.link), { method: 'GET' }));
  assert.equal(bOpen.status, 303);
  assert.deepEqual(h.issuer.issued, ['owner_a', 'owner_a', 'owner_b']);

  // Unknown links and missing links are refused.
  assert.equal((await h.open(new Request(`${APP}${OPEN_LINK_ROUTE}?link=${'x'.repeat(24)}`, { method: 'GET' }))).status, 401);
  assert.equal((await h.open(new Request(`${APP}${OPEN_LINK_ROUTE}`, { method: 'GET' }))).status, 401);

  // A company with no owner cannot trade a link.
  const orphan = makeHarness();
  orphan.store.seedOwner(COMPANY_A, '');
  const orphanCall = await callA(orphan, { ...call, request_key: 'req_link_orphan' });
  const orphanOpen = await orphan.open(new Request(String(orphanCall.json?.link), { method: 'GET' }));
  assert.equal(orphanOpen.status, 401);
});

test('S3: the open-link redirect keeps the app base path under a proxy subpath', async () => {
  for (const appAddress of ['https://app.example.test/base/', 'https://app.example.test/base']) {
    const h = makeHarness({ appAddress });
    const call = { version: 1, call: 'owner_link', request_key: 'req_link_base', door: 'chat' };
    const issued = await callA(h, call);
    assert.equal(issued.res.status, 200);
    const link = String(issued.json?.link);
    assert.ok(link.startsWith('https://app.example.test/base/api/v1/open?link='));
    const opened = await h.open(new Request(link, { method: 'GET' }));
    assert.equal(opened.status, 303);
    assert.equal(opened.headers.get('location'), '/base/');
    assert.equal(opened.headers.getSetCookie().length, 1, 'the subpath redirect still sets the one cookie');
  }
});

test('transfer_campaign exports and imports a company move file with its digest, and never crosses the company wall', async () => {
  const h = makeHarness();
  h.store.seedCampaign(COMPANY_A, campaignRecord(COMPANY_A, 'run_demo_a'));
  h.store.seedCampaign(COMPANY_B, campaignRecord(COMPANY_B, 'run_demo_b'));

  // Export one campaign of this company as an app-to-box move file.
  let r = await callA(h, {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req_export_1',
    door: 'app',
    direction: 'export',
    run_id: 'run_demo_a',
    move_file: null,
  });
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.direction, 'export');
  const exported = moveFileSchema.parse(r.json?.move_file);
  assert.equal(exported.from, 'app');
  assert.equal(exported.to, 'box');
  assert.equal(exported.company_id, COMPANY_A);
  assert.equal(exported.campaigns.length, 1, 'only the caller company campaigns');
  assert.equal(exported.campaigns[0].run_id, 'run_demo_a');
  assert.equal(JSON.stringify(exported).includes('run_demo_b'), false);
  assert.equal(moveFileDigest(exported), exported.digest);

  // Export of a campaign that is not here is refused.
  r = await callA(h, {
    version: 1, call: 'transfer_campaign', request_key: 'req_export_missing', door: 'app',
    direction: 'export', run_id: 'run_demo_b', move_file: null,
  });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_campaign_not_found');

  // Import a box-to-app move file carrying two campaigns.
  const incoming = buildMove('box', 'app', COMPANY_A, [
    campaignRecord(COMPANY_A, 'run_move_1'),
    campaignRecord(COMPANY_A, 'run_move_2'),
  ]);
  const importCall = {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req_import_1',
    door: 'chat' as const,
    direction: 'import' as const,
    run_id: 'run_move_1',
    move_file: incoming,
  };
  r = await callA(h, importCall);
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.direction, 'import');
  assert.deepEqual(r.json?.imported_run_ids, ['run_move_1', 'run_move_2']);
  assert.equal(r.json?.campaign_count, 2);
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_A)).map((c) => c.run_id), ['run_demo_a', 'run_move_1', 'run_move_2']);
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_B)).map((c) => c.run_id), ['run_demo_b']);

  // Replay with the same request key returns the first answer; repeating with a new key
  // stores the same two campaigns once (no duplicate run ids).
  const replay = await callA(h, importCall);
  assert.equal(replay.res.status, 200);
  assert.deepEqual(replay.json?.imported_run_ids, ['run_move_1', 'run_move_2']);
  r = await callA(h, { ...importCall, request_key: 'req_import_2' });
  assert.equal(r.res.status, 200);
  // Each moved campaign has one chat that opens it, also after the same file came twice.
  for (const runId of ['run_move_1', 'run_move_2']) {
    const chatId = chatIdForRequest(COMPANY_A, `move:${runId}`);
    assert.equal((await h.store.getChat(COMPANY_A, chatId))?.state, 'idle', runId);
    assert.deepEqual(await h.store.listChatRunIds(COMPANY_A, chatId), [runId]);
  }
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_A)).map((c) => c.run_id), ['run_demo_a', 'run_move_1', 'run_move_2']);

  // A move file naming another company, a changed digest, a wrong direction and a
  // campaign record of another client are each refused and import nothing.
  const otherCompany = buildMove('box', 'app', COMPANY_B, [campaignRecord(COMPANY_B, 'run_other_1')]);
  r = await callA(h, { ...importCall, request_key: 'req_import_other', move_file: otherCompany });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_move_file_company');
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_B)).map((c) => c.run_id), ['run_demo_b']);

  const tampered = { ...buildMove('box', 'app', COMPANY_A, [campaignRecord(COMPANY_A, 'run_tamper_1')]), digest: '0'.repeat(64) };
  r = await callA(h, { ...importCall, request_key: 'req_import_tamper', run_id: 'run_tamper_1', move_file: tampered });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_move_file_digest');

  const wrongDirection = buildMove('app', 'box', COMPANY_A, [campaignRecord(COMPANY_A, 'run_wrong_dir_1')]);
  r = await callA(h, { ...importCall, request_key: 'req_import_dir', run_id: 'run_wrong_dir_1', move_file: wrongDirection });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_move_file_direction');

  const mixedClient = buildMove('box', 'app', COMPANY_A, [
    { ...campaignRecord(COMPANY_A, 'run_mixed_1'), client_id: COMPANY_B },
  ]);
  r = await callA(h, { ...importCall, request_key: 'req_import_mixed', run_id: 'run_mixed_1', move_file: mixedClient });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_move_file_company');

  // A campaign record that names no company is refused too: stored, it would make every read of the company fail.
  const namelessRecord = campaignRecord(COMPANY_A, 'run_nameless_1');
  delete namelessRecord.client_id;
  const nameless = buildMove('box', 'app', COMPANY_A, [namelessRecord]);
  r = await callA(h, { ...importCall, request_key: 'req_import_nameless', run_id: 'run_nameless_1', move_file: nameless });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_move_file_company');

  r = await callA(h, { ...importCall, request_key: 'req_import_run_mismatch', run_id: 'run_not_in_file', move_file: incoming });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_campaign_not_found');

  const noRunIdRecord = campaignRecord(COMPANY_A, 'run_no_id_1');
  delete noRunIdRecord.run_id;
  const noRunId = buildMove('box', 'app', COMPANY_A, [noRunIdRecord]);
  r = await callA(h, { ...importCall, request_key: 'req_import_no_run', run_id: 'run_no_id_1', move_file: noRunId });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_move_file_malformed');

  // None of the refused imports added a campaign.
  assert.deepEqual(
    (await h.store.exportCampaigns(COMPANY_A)).map((c) => c.run_id),
    ['run_demo_a', 'run_move_1', 'run_move_2'],
  );

  // The frozen sample move file parses and its digest is the one its contents give.
  const sample = JSON.parse(readFileSync(join(webRoot, 'tests/fixtures/move-file.json'), 'utf8')) as MoveFile;
  moveFileSchema.parse(sample);
  const { digest: sampleDigest, ...sampleUnsigned } = sample;
  assert.equal(moveFileDigest(sampleUnsigned), sampleDigest);
});

test('MOVEIN: a file that would overwrite the app is refused, and the same file again leaves the app\'s later work alone', async () => {
  const h = makeHarness();
  const send = (move_file: MoveFile, run_id = 'run_move_1') =>
    callA(h, {
      version: 1, call: 'transfer_campaign', request_key: `req_${move_file.digest.slice(0, 8)}_${Math.random()}`, door: 'chat',
      direction: 'import', run_id, move_file,
    });
  const file = buildMove('box', 'app', COMPANY_A, [campaignRecord(COMPANY_A, 'run_move_1', 3)]);
  assert.equal((await send(file)).res.status, 200);
  assert.equal(await h.store.importedMove(COMPANY_A), file.digest);
  assert.equal(await h.store.importedMove(COMPANY_B), null);

  // The app has worked on the campaign since: the box asks once more after a cut line.
  const later = { ...campaignRecord(COMPANY_A, 'run_move_1', 4), goal: 'Changed in the app' };
  h.store.seedCampaign(COMPANY_A, later);
  assert.equal((await send(file)).res.status, 200);
  assert.deepEqual(await h.store.exportCampaigns(COMPANY_A), [later]);

  const other = await send(buildMove('box', 'app', COMPANY_A, [campaignRecord(COMPANY_A, 'run_move_1', 3)], iso(T0 + 60_000)));
  assert.deepEqual([other.res.status, other.json?.refusal], [409, 'door_campaign_differs']);
  assert.deepEqual(await h.store.exportCampaigns(COMPANY_A), [later]);

  for (const revision of [0, 1.5, 5001, '3', null]) {
    const odd = buildMove('box', 'app', COMPANY_A, [{ ...campaignRecord(COMPANY_A, 'run_odd'), revision }]);
    assert.equal((await send(odd, 'run_odd')).json?.refusal, 'door_move_file_malformed', String(revision));
  }
});

test('MOVEIN: a box with no campaign sends an empty file and its company counts as moved', async () => {
  const h = makeHarness();
  const empty = buildMove('box', 'app', COMPANY_A, []);
  const r = await callA(h, {
    version: 1, call: 'transfer_campaign', request_key: 'req_empty', door: 'chat', direction: 'import', run_id: 'none', move_file: empty,
  });
  assert.deepEqual([r.res.status, r.json?.campaign_count], [200, 0]);
  assert.equal(await h.store.importedMove(COMPANY_A), empty.digest);
});

test('MOVEIN: the database gets every revision from 1, a moved stamp for each campaign and the company mark', async () => {
  const written: Array<{ table: string; rows: Array<Record<string, any>> }> = [];
  let fail = '';
  const reads: Record<string, unknown> = { records: { seq: 7 }, companies: { campaigns_move_digest: null } };
  const from = (table: string) => {
    const query: any = {
      then: (done: (result: unknown) => unknown) => Promise.resolve({ data: null, error: fail === table ? { message: 'no' } : null }).then(done),
      maybeSingle: async () => ({ data: reads[table], error: null }),
      upsert: (rows: Array<Record<string, any>>, options: unknown) => {
        assert.deepEqual(options, { onConflict: 'client_id,kind,record_id,revision', ignoreDuplicates: true });
        written.push({ table, rows });
        return query;
      },
      update: (row: Record<string, any>) => {
        written.push({ table, rows: [row] });
        return query;
      },
    };
    for (const name of ['select', 'order', 'limit', 'eq', 'range']) query[name] = () => query;
    return query;
  };
  const store = new SupabaseDoorStore({ from, schema: () => ({ from }) } as unknown as SupabaseClient);
  const file = buildMove('box', 'app', COMPANY_A, [campaignRecord(COMPANY_A, 'run_m1', 3), campaignRecord(COMPANY_A, 'run_m2')]);
  await store.importCampaigns(COMPANY_A, file, iso(T0));

  assert.deepEqual(written.map((entry) => entry.table), ['records', 'companies'], 'every campaign in one statement, then the mark');
  assert.deepEqual(
    written[0].rows.map((row) => [row.kind, row.record_id, row.revision, row.seq]),
    [
      ['campaign', 'run_m1', 1, 8], ['campaign', 'run_m1', 2, 8], ['campaign', 'run_m1', 3, 8], ['campaign_move', 'run_m1', 1, 9],
      ['campaign', 'run_m2', 1, 10], ['campaign_move', 'run_m2', 1, 11],
    ],
  );
  assert.deepEqual(JSON.parse(written[0].rows[2].text), file.campaigns[0], 'the newest revision is the box record unchanged');
  assert.deepEqual(JSON.parse(written[0].rows[3].text).body, {
    state: 'moved', from: 'box', to: 'app', digest: file.digest, exported_at: file.exported_at, at: iso(T0),
  });
  assert.ok(written[0].rows.every((row) => row.client_id === COMPANY_A));
  assert.deepEqual(written[1].rows, [{ campaigns_moved_at: iso(T0), campaigns_move_digest: file.digest }]);

  written.length = 0;
  fail = 'records';
  await assert.rejects(store.importCampaigns(COMPANY_A, file, iso(T0)));
  assert.deepEqual(written.map((entry) => entry.table), ['records'], 'a company whose campaigns were not stored is not marked');
});

// A new database: the engine's tables are missing until its store was opened (and, with `stale`, still unseen then).
function newDatabase(code: string, { stale = false, engineDown = false, seenAfterMs = 0 } = {}) {
  let tables = false;
  const opened: string[] = [];
  const company: Record<string, unknown> = { campaigns_moved_at: null, campaigns_move_digest: null };
  const stored: Array<Record<string, unknown>> = [];
  const from = (table: string) => {
    const engineTable = table === 'events' || table === 'records';
    const answer = (data: unknown) => (engineTable && !tables ? { data: null, error: { code, message: 'no table' } } : { data, error: null });
    const query: any = {
      then: (done: (result: unknown) => unknown) => Promise.resolve(answer([])).then(done),
      maybeSingle: async () => answer(table === 'companies' ? company : null),
      update: (row: Record<string, unknown>) => (Object.assign(company, row), query),
      upsert: (rows: Array<Record<string, unknown>>) => (stored.push(...rows), query),
      insert: (row: Record<string, unknown>) => ((query.single = async () => ({ data: row, error: null })), query),
    };
    for (const name of ['select', 'order', 'limit', 'eq', 'range']) query[name] = () => query;
    return query;
  };
  const store = new SupabaseDoorStore({ from, schema: () => ({ from }) } as unknown as SupabaseClient, async (companyId) => {
    opened.push(companyId);
    if (engineDown) throw new Error('no engine');
    if (seenAfterMs) setTimeout(() => (tables = true), seenAfterMs);
    else tables = !stale;
  });
  return { h: makeHarness({ store }), store, opened, company, stored };
}

const MOVE_CHECK = { version: 1, call: 'read_events', request_key: 'req_move_check', door: 'chat', after: null, run_id: 'move-check' };
const importCall = (file: MoveFile, runId: string) => ({
  version: 1, call: 'transfer_campaign', request_key: 'req_first_move', door: 'chat', direction: 'import', run_id: runId, move_file: file,
});

test('MOVEIN: the first company of a new database moves in: the engine makes its missing tables once', async () => {
  for (const code of ['PGRST205', '42P01']) {
    const db = newDatabase(code);
    const empty = buildMove('box', 'app', COMPANY_A, []);
    assert.equal((await callA(db.h, MOVE_CHECK)).res.status, 200);
    const moved = await callA(db.h, importCall(empty, 'none'));
    assert.deepEqual([moved.res.status, moved.json?.campaign_count], [200, 0]);
    assert.deepEqual([db.company.campaigns_moved_at, db.company.campaigns_move_digest], [iso(T0), empty.digest]);
    assert.deepEqual(db.opened, [COMPANY_A], 'the engine is called once, for the paired company');
  }
  // An import that comes first, and a store that is written without a look before it.
  const file = buildMove('box', 'app', COMPANY_A, [campaignRecord(COMPANY_A, 'run_first')]);
  const imported = newDatabase('PGRST205');
  assert.equal((await callA(imported.h, importCall(file, 'run_first'))).res.status, 200);
  assert.deepEqual([imported.opened.length, imported.stored.length], [1, 2]);
  const direct = newDatabase('PGRST205');
  await direct.store.importCampaigns(COMPANY_A, file, iso(T0));
  assert.deepEqual([direct.opened.length, direct.stored.length], [1, 2]);
  // Supabase sees the new tables a moment later: the first try still goes through.
  const slow = newDatabase('PGRST205', { seenAfterMs: 400 });
  assert.equal((await callA(slow.h, MOVE_CHECK)).res.status, 200);
  assert.equal(slow.opened.length, 1);
});

test('MOVEIN: tables that are still missing are said in plain words, and nobody is marked as moved', async () => {
  const empty = buildMove('box', 'app', COMPANY_A, []);
  for (const [db, words] of [
    [newDatabase('PGRST205', { stale: true }), RECORDS_NOT_READY_WORDS],
    [newDatabase('PGRST205', { engineDown: true }), ENGINE_NOT_ANSWERING_WORDS],
  ] as const) {
    for (const body of [MOVE_CHECK, importCall(empty, 'none')]) {
      const r = await callA(db.h, body);
      assert.deepEqual([r.res.status, r.json?.refusal, r.json?.message], [503, 'door_unavailable', words]);
    }
    assert.equal(db.opened.length, 2, 'one engine call for each door call');
    assert.equal(db.company.campaigns_moved_at, null);
  }
  const other = newDatabase('42501');
  assert.equal((await callA(other.h, MOVE_CHECK)).res.status, 500);
  assert.deepEqual(other.opened, [], 'another fault does not wake the engine');
});

// ---------------------------------------------------------------------------
// F97G-D1 — the owner link is keyed with a server-only secret, the rate limit
// is stated per server copy, and the production store is tested against a
// recording stand-in client.
// ---------------------------------------------------------------------------

test('F97G-D1a: an owner link cannot be worked out without the server secret', async () => {
  const h = makeHarness();
  const call = { version: 1, call: 'owner_link', request_key: 'req_link_hmac_1', door: 'chat' };
  const first = await callA(h, call);
  assert.equal(first.res.status, 200);
  const link = String(first.json?.link);
  const token = new URL(link).searchParams.get('link') ?? '';
  const knownText = `ufa-owner-link-token:1:${COMPANY_A}:box_a:req_link_hmac_1`;
  const plainToken = createHash('sha256').update(knownText, 'utf8').digest('base64url');
  const expected = createHmac('sha256', OWNER_LINK_SECRET_A).update(knownText, 'utf8').digest('base64url');
  assert.equal(token, expected, 'the token is a keyed hash using the server secret');
  assert.notEqual(token, plainToken, 'the token is not a plain hash of the three known values');

  // Same request key and secret: the same link comes back.
  const replay = await callA(h, call);
  assert.equal(replay.json?.link, link);
  assert.equal(new URL(String(replay.json?.link)).searchParams.get('link'), token);

  // A different secret gives a different token for the same company, box and key.
  const otherSecret = makeHarness({ ownerLinkSecret: OWNER_LINK_SECRET_B });
  const other = await callA(otherSecret, call);
  assert.equal(other.res.status, 200);
  const otherToken = new URL(String(other.json?.link)).searchParams.get('link') ?? '';
  assert.notEqual(otherToken, token, 'a different secret changes the link');
  assert.notEqual(otherToken, plainToken);

  // The plain SHA-256 token is not accepted by the open-link target.
  const plainOpen = await h.open(new Request(`${APP}${OPEN_LINK_ROUTE}?link=${plainToken}`, { method: 'GET' }));
  assert.equal(plainOpen.status, 401);
  assert.equal((await readJson(plainOpen))?.refusal, 'door_link_unknown');
  assert.equal(plainOpen.headers.getSetCookie().length, 0);
});

test('F97G-D1b: owner_link answers 503 when the owner link secret is missing', async () => {
  const call = { version: 1, call: 'owner_link', request_key: 'req_link_no_secret', door: 'chat' };
  for (const secret of [undefined, '']) {
    const h = makeHarness({ ownerLinkSecret: secret });
    const r = await callA(h, call);
    assert.equal(r.res.status, 503);
    assert.equal(r.json?.ok, false);
    assert.equal(r.json?.refusal, 'door_unavailable');
    assert.equal(h.store.allOwnerLinks().length, 0, 'no link row is written');
  }
  const source = readFileSync(join(webRoot, 'src/lib/doors.ts'), 'utf8');
  assert.ok(source.includes('process.env.UFA_OWNER_LINK_SECRET'), 'the secret is read from the server environment');
});

test('F97G-D1d: the rate limit is per server copy and lowered to match', () => {
  assert.equal(DOOR_RATE_LIMIT_PER_MINUTE, 20);
  assert.ok(DOOR_RATE_LIMIT_PER_MINUTE < 60);
  const doc = readFileSync(docsFile, 'utf8');
  assert.ok(doc.includes('per server copy'));
  assert.ok(doc.includes('20 calls a minute'));
  assert.ok(doc.includes('UFA_OWNER_LINK_SECRET'));

  const limiter = new SlidingWindowRateLimiter();
  for (let i = 0; i < DOOR_RATE_LIMIT_PER_MINUTE; i += 1) {
    assert.equal(limiter.hit(`${COMPANY_A}|chat`, T0 + i, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true);
  }
  const blocked = limiter.hit(`${COMPANY_A}|chat`, T0 + DOOR_RATE_LIMIT_PER_MINUTE, DOOR_RATE_LIMIT_PER_MINUTE, 60_000);
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.ok(blocked.retry_after_seconds >= 1);

  const env = JSON.parse(readFileSync(join(repoRoot, 'supabase/config/environments.json'), 'utf8')) as {
    server_only_names?: unknown;
    environments?: Record<string, { names?: unknown }>;
  };
  const serverOnly = env.server_only_names;
  if (!Array.isArray(serverOnly)) assert.fail('server_only_names is a list');
  assert.ok(serverOnly.includes('UFA_OWNER_LINK_SECRET'));
  const testNames = env.environments?.test?.names;
  if (!Array.isArray(testNames)) assert.fail('test names is a list');
  assert.ok(testNames.includes('UFA_OWNER_LINK_SECRET'));
  const liveNames = env.environments?.live?.names;
  if (!Array.isArray(liveNames)) assert.fail('live names is a list');
  assert.ok(liveNames.includes('UFA_OWNER_LINK_SECRET'));
});

test('F97G-D1c: SupabaseDoorStore inserts an owner link and uses it once against a recording client', async () => {
  const client = new RecordingClient();
  const store = new SupabaseDoorStore(client as unknown as SupabaseClient);
  const row = {
    link_id: 'ol_demo_sb_1',
    company_id: COMPANY_A,
    box_id: 'box_a',
    link_hash: 'a'.repeat(64),
    created_at: iso(T0),
    expires_at: iso(T0 + DOOR_OWNER_LINK_TTL_MS),
    used_at: null,
  };
  const inserted = await store.insertOwnerLink(row);
  assert.equal(inserted.created, true);
  assert.equal(inserted.link.company_id, COMPANY_A);
  assert.equal(inserted.link.box_id, 'box_a');
  assert.equal(inserted.link.link_hash, row.link_hash);
  assert.equal(inserted.link.expires_at, row.expires_at);
  assert.equal(inserted.link.used_at, null);
  const insertQuery = client.queries[0];
  assert.equal(insertQuery.table, 'pairing_codes');
  assert.equal(insertQuery.op, 'insert');
  assert.equal(insertQuery.columns, '*');
  assert.equal(insertQuery.mode, 'single');
  assert.deepEqual(insertQuery.payload, {
    company_id: COMPANY_A,
    code_hash: row.link_hash,
    created_by: 'box_a',
    created_at: row.created_at,
    expires_at: row.expires_at,
    used_at: null,
    used_by_box_id: null,
  });

  // A second insert of the same hash hits the unique rule and returns the first row.
  const duplicate = await store.insertOwnerLink({ ...row, box_id: 'box_other' });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.link.box_id, 'box_a');
  assert.equal(client.rows('pairing_codes').length, 1);
  assert.equal(client.queries[1].op, 'insert');
  assert.equal(client.queries[2].op, 'select');
  assert.deepEqual(client.queries[2].filters, [{ kind: 'eq', column: 'code_hash', value: row.link_hash }]);
  assert.equal(client.queries[2].mode, 'maybeSingle');

  const claimedAt = iso(T0 + 1000);
  const claimed = await store.consumeOwnerLink(row.link_hash, claimedAt);
  assert.equal(claimed.ok, true);
  if (claimed.ok) {
    assert.equal(claimed.link.link_hash, row.link_hash);
    assert.equal(claimed.link.used_at, claimedAt);
  }
  const claimQuery = client.queries[3];
  assert.equal(claimQuery.table, 'pairing_codes');
  assert.equal(claimQuery.op, 'update');
  assert.deepEqual(claimQuery.payload, { used_at: claimedAt });
  assert.deepEqual(claimQuery.filters, [
    { kind: 'eq', column: 'code_hash', value: row.link_hash },
    { kind: 'is', column: 'used_at', value: null },
    { kind: 'gt', column: 'expires_at', value: claimedAt },
  ]);
  assert.equal(claimQuery.columns, '*');
  assert.equal(claimQuery.mode, 'many');

  const second = await store.consumeOwnerLink(row.link_hash, iso(T0 + 2000));
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, 'used');
  assert.equal(client.rows('pairing_codes')[0].used_at, claimedAt, 'the first claim time is kept');
  const reread = client.queries[5];
  assert.equal(reread.op, 'select');
  assert.equal(reread.table, 'pairing_codes');
  assert.equal(reread.mode, 'maybeSingle');
});

test('F97G-D1c: SupabaseDoorStore writes chats and turns and handles unique violations', async () => {
  const client = new RecordingClient();
  const store = new SupabaseDoorStore(client as unknown as SupabaseClient);
  const chatRow = {
    chat_id: 'chat_demo_sb_1',
    company_id: COMPANY_A,
    title: 'Plan my next move',
    state: 'working' as const,
    last_activity_at: iso(T0),
    hidden: false,
    created_at: iso(T0),
  };
  const created = await store.createChat(chatRow);
  assert.equal(created.created, true);
  assert.equal(created.chat.chat_id, chatRow.chat_id);
  const chatInsert = client.queries[0];
  assert.equal(chatInsert.table, 'chats');
  assert.equal(chatInsert.op, 'insert');
  assert.equal(chatInsert.mode, 'single');
  assert.deepEqual(chatInsert.payload, {
    id: chatRow.chat_id,
    company_id: COMPANY_A,
    title: chatRow.title,
    state: 'working',
    last_activity_at: chatRow.last_activity_at,
    hidden: false,
    created_at: chatRow.created_at,
    updated_at: chatRow.created_at,
  });

  // The same chat id again is a unique violation; the store reads and returns the first row.
  const conflict = await store.createChat({ ...chatRow, title: 'Another title' });
  assert.equal(conflict.created, false);
  assert.equal(conflict.chat.title, chatRow.title);
  assert.equal(client.rows('chats').length, 1);
  const chatQueries = client.queries.filter((query) => query.table === 'chats');
  assert.equal(chatQueries.length, 3);
  assert.equal(chatQueries[1].op, 'insert');
  assert.equal(chatQueries[2].op, 'select');
  assert.deepEqual(chatQueries[2].filters, [
    { kind: 'eq', column: 'company_id', value: COMPANY_A },
    { kind: 'eq', column: 'id', value: chatRow.chat_id },
  ]);

  const later = iso(T0 + 2000);
  const updated = await store.updateChat(COMPANY_A, chatRow.chat_id, { state: 'idle', last_activity_at: later });
  assert.equal(updated?.state, 'idle');
  assert.equal(updated?.last_activity_at, later);
  const chatUpdate = client.queries[client.queries.length - 1];
  assert.equal(chatUpdate.op, 'update');
  assert.deepEqual(chatUpdate.payload, { state: 'idle', last_activity_at: later, updated_at: later });
  assert.deepEqual(chatUpdate.filters, [
    { kind: 'eq', column: 'company_id', value: COMPANY_A },
    { kind: 'eq', column: 'id', value: chatRow.chat_id },
  ]);

  const turnInput = {
    turn_id: 'turn_demo_sb_1',
    company_id: COMPANY_A,
    chat_id: chatRow.chat_id,
    role: 'owner' as const,
    text: 'Make me a page.',
    page_ref: null,
    request_key: 'req_sb_turn_1',
    edited_from_id: null,
    origin_tag: originTagForChat(chatRow.chat_id),
    created_at: iso(T0),
  };
  const firstTurn = await store.appendTurn(turnInput);
  assert.equal(firstTurn.created, true);
  assert.equal(firstTurn.turn.seq, 1);
  let turnQueries = client.queries.filter((query) => query.table === 'turns');
  assert.equal(turnQueries.length, 2);
  assert.equal(turnQueries[0].op, 'select');
  assert.deepEqual(turnQueries[0].filters, [
    { kind: 'eq', column: 'company_id', value: COMPANY_A },
    { kind: 'eq', column: 'chat_id', value: chatRow.chat_id },
  ]);
  assert.deepEqual(turnQueries[0].order, [{ column: 'seq', ascending: true }]);
  assert.equal(turnQueries[1].op, 'insert');
  assert.equal(turnQueries[1].mode, 'single');
  assert.deepEqual(turnQueries[1].payload, {
    id: turnInput.turn_id,
    company_id: COMPANY_A,
    chat_id: chatRow.chat_id,
    seq: 1,
    role: 'owner',
    text: turnInput.text,
    page_ref: null,
    request_key: turnInput.request_key,
    edited_from_id: null,
    origin_tag: turnInput.origin_tag,
    created_at: turnInput.created_at,
  });

  // The same request key with a new turn id is a unique violation; the first turn comes back.
  const replay = await store.appendTurn({ ...turnInput, turn_id: 'turn_demo_sb_2', text: 'Different words.' });
  assert.equal(replay.created, false);
  assert.equal(replay.turn.turn_id, turnInput.turn_id);
  assert.equal(replay.turn.text, turnInput.text);
  assert.equal(client.rows('turns').length, 1);
  turnQueries = client.queries.filter((query) => query.table === 'turns');
  assert.equal(turnQueries.length, 5);
  assert.equal(turnQueries[2].op, 'select');
  assert.equal(turnQueries[3].op, 'insert');
  assert.equal(turnQueries[4].op, 'select');
  assert.deepEqual(turnQueries[4].filters, [
    { kind: 'eq', column: 'company_id', value: COMPANY_A },
    { kind: 'eq', column: 'request_key', value: turnInput.request_key },
  ]);
  assert.equal(turnQueries[4].mode, 'maybeSingle');
});

// ---------------------------------------------------------------------------
// Builder checks: owned paths exist, no operator path, contract and docs agree.
// ---------------------------------------------------------------------------

test('builder checks: owned paths exist, hold no operator path, and docs/INTERFACE.md states the whole interface', () => {
  const owned = [
    join(webRoot, 'src/lib/doors.ts'),
    join(appDir, 'api/v1/doors/route.ts'),
    join(appDir, 'api/v1/open/route.ts'),
    join(webRoot, 'tests/unit/doors.test.ts'),
    docsFile,
  ];
  for (const file of owned) assert.equal(existsSync(file), true, `${relative(repoRoot, file)} exists`);

  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  for (const file of owned) {
    const text = readFileSync(file, 'utf8');
    assert.equal(operatorPath.test(text), false, `${relative(repoRoot, file)} holds no operator path`);
  }

  const doc = readFileSync(docsFile, 'utf8');
  assert.ok(doc.includes(DOORS_ROUTE), 'the endpoint is documented');
  assert.ok(doc.includes(OPEN_LINK_ROUTE), 'the open-link target is documented');
  for (const header of [DOOR_BOX_HEADER, DOOR_TIME_HEADER, DOOR_SIGNATURE_HEADER]) {
    assert.ok(doc.includes(header), `header ${header} is documented`);
  }
  for (const name of INTERFACE_CALLS) assert.ok(doc.includes(`\`${name}\``), `call ${name} is documented`);
  assert.match(doc, /no call[^.]*decid[^.]*approval/i);
  assert.ok(doc.includes(`${DOOR_RATE_LIMIT_PER_MINUTE} calls a minute`));
  assert.ok(doc.includes('per server copy'));
  assert.ok(doc.includes('UFA_OWNER_LINK_SECRET'));
  assert.ok(doc.includes('five minutes') || doc.includes('5 minutes'));
  assert.ok(doc.includes('one-use') && doc.includes('ten minutes') || doc.includes('10 minutes'));
  assert.ok(doc.includes(KEEPER_STOPPED_WORDS) || doc.includes('keeper is stopped'));
  assert.ok(doc.includes(SLOW_DOWN_WORDS) || doc.includes('Slow down'));
  assert.ok(doc.includes('request_key'));
  assert.ok(doc.includes('company_id') && /never from the body|from the pairing/i.test(doc));
  assert.equal(/openclaw/i.test(readFileSync(join(webRoot, 'src/lib/doors.ts'), 'utf8')), false, 'doors code needs no OpenClaw');
});
