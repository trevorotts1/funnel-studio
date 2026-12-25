import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { canonicalJson } from '../../src/lib/contract/common';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { SESSION_HEADER } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import type { SessionClaims } from '../../src/lib/auth/session';
import {
  CAF_NEEDS_SIGN_IN_LINE,
  CAF_NOT_LINKED_LINE,
  CAF_SECRET_NAMES,
  CAF_SIGNIN_HARD_LIMIT_MS,
  CAF_SKILL6_ENV_NAMES,
  CAF_SIGNIN_IDLE_MS,
  CAF_SIGNIN_IDLE_SECONDS,
  CAF_SIGNIN_PLAIN_LINE,
  SKILL6_REVOKED_EXIT_CODE,
  CafRefusal,
  CafWaiting,
  MemoryCafLinkStore,
  cafLinkRequestSigningText,
  createCafLinkService,
  createCafSignInManager,
  createMemoryCafLinkStore,
  currentSignInWindowStarter,
  publicCafLinkView,
  registerSignInWindowStarter,
  type CafAccount,
  type CafLinkView,
  type SignedCafLinkRequest,
  type SignInWindowHandle,
  type SignInWindowHandleSnapshot,
  type SignInWindowStarter,
  type SignInWindowStartRequest,
} from '../../src/lib/caf-link';
import {
  SIGNIN_SANDBOX_DRIVER_PATH,
  SIGNIN_SCREENSHOT_PATH,
  SIGNIN_TOKEN_PATH,
  createSandboxSignInStarter,
} from '../../src/app/api/caf-link/sandbox-starter';
import type {
  SandboxCreateParams,
  SandboxFactory,
  SandboxLike,
  SandboxRunCommandParams,
} from '../../src/lib/sandbox';
import {
  CAF_SIGNIN_DONE_LINE,
  cafSignInClickRequest,
  cafSignInKeyRequest,
  idleExpired,
  idleRemainingMs,
  signInWindowCloseReason,
} from '../../src/components/caf-signin/window-rules';
import { CafSignInWindow } from '../../src/components/caf-signin/CafSignInWindow';
import {
  CAF_LINK_DEPS_SLOT,
  getCafLinkDeps,
  makeCafKeysHandlers,
  makeCafLinkHandlers,
  makeCafWindowHandlers,
  type CafLinkDeps,
} from '../../src/app/api/caf-link/route-factory';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const migrationSql = readFileSync(join(repoRoot, 'supabase/migrations/0008_vault.sql'), 'utf8');
const componentSource = readFileSync(join(repoRoot, 'apps/web/src/components/caf-signin/CafSignInWindow.tsx'), 'utf8');
const keysRouteSource = readFileSync(join(repoRoot, 'apps/web/src/app/api/caf-link/window/keys/route.ts'), 'utf8');
const routeFactorySource = readFileSync(join(repoRoot, 'apps/web/src/app/api/caf-link/route-factory.ts'), 'utf8');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const OWNER_A = 'a0000000-0000-4000-8000-000000000001';
const OWNER_B = 'b0000000-0000-4000-8000-000000000001';
const MEMBER_A = 'a0000000-0000-4000-8000-000000000002';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const JOB_A = '30000000-0000-4000-8000-000000000001';
const JOB_B = '30000000-0000-4000-8000-000000000002';
const JOB_EXPIRED = '30000000-0000-4000-8000-000000000003';
const JOB_QUEUED = '30000000-0000-4000-8000-000000000004';
const JOB_OTHER_A = '30000000-0000-4000-8000-000000000005';

const PLANTED_LOCATION = 'planted-fake-location-value-0001';
const PLANTED_PRIVATE = 'planted-fake-private-token-value-0002';
const PLANTED_SIGNIN = 'planted-fake-signin-token-value-0003';
const PLANTED_B_LOCATION = 'planted-fake-b-location-value-0004';
const PLANTED_B_PRIVATE = 'planted-fake-b-private-value-0005';
const PLANTED_B_SIGNIN = 'planted-fake-b-signin-value-0006';
const PLANTED_WINDOW_TOKEN = 'planted-window-' + 'sign-in-token-0007';
const PLANTED_KEY = 'planted-password-hunter2-0008';

const SKILL6_PREFIX = 'GOHIGH' + 'LEVEL';

function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, 'Z');
}

type KeyPair = { publicKeyPem: string; privateKey: KeyObject };

function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

let requestCounter = 0;

function boxRequest(input: {
  box_id: string;
  company_id: string;
  values: { location_id: string; private_token: string; signin_token?: string };
  issued_at?: string;
  request_key?: string;
}): Record<string, unknown> {
  return {
    box_id: input.box_id,
    company_id: input.company_id,
    issued_at: input.issued_at ?? iso(T0),
    request_key: input.request_key ?? `req_f104_${++requestCounter}`,
    values: input.values,
  };
}

function signRequest(payload: Record<string, unknown>, privateKey: KeyObject): SignedCafLinkRequest {
  const signature = cryptoSign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64url');
  return { ...payload, signature } as unknown as SignedCafLinkRequest;
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, claims: SessionClaims): void {
    this.tokens.set(token, claims);
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

class FakeWindowHandle implements SignInWindowHandle {
  readonly receivedKeys: string[] = [];
  readonly receivedClicks: Array<[number, number]> = [];
  readonly closeReasons: string[] = [];
  closed = false;
  snapshot: SignInWindowHandleSnapshot = {
    state: 'open',
    done: false,
    closed: false,
    screenshot: 'data:image/png;base64,c3RhbmQtaW4tc2NyZWVu',
    message: null,
  };
  token: string | null = null;
  tokenTaken = 0;

  async sendKey(key: string): Promise<void> {
    this.receivedKeys.push(key);
  }

  async sendClick(x: number, y: number): Promise<void> {
    this.receivedClicks.push([x, y]);
  }

  async poll(): Promise<SignInWindowHandleSnapshot> {
    return { ...this.snapshot };
  }

  async takeToken(): Promise<string | null> {
    this.tokenTaken += 1;
    const value = this.token;
    this.token = null;
    return value;
  }

  async close(reason = 'owner'): Promise<void> {
    this.closed = true;
    this.closeReasons.push(reason);
    this.snapshot = { ...this.snapshot, closed: true };
  }
}

function seedJob(
  store: MemoryCafLinkStore,
  input: {
    id: string;
    company_id: string;
    state?: string;
    attempts?: number;
    lease_expires_at?: string | null;
    kind?: string;
    needs_browser?: boolean;
    payload?: Record<string, unknown>;
  },
): void {
  store.tables.jobs.push({
    id: input.id,
    company_id: input.company_id,
    kind: input.kind ?? 'heavy',
    state: input.state ?? 'running',
    attempts: input.attempts ?? 1,
    lease_expires_at: input.lease_expires_at === undefined ? iso(T0 + 300_000) : input.lease_expires_at,
    payload: input.payload ?? { needs_browser: input.needs_browser ?? true },
    updated_at: iso(T0),
  });
}

function makeHarness() {
  const clock = { now: T0 };
  const store = createMemoryCafLinkStore({ now: () => clock.now });
  const boxes = new MemoryAuthStore();
  const keyA = newKeyPair();
  const keyB = newKeyPair();
  boxes.addBox({ id: 'box_a', company_id: COMPANY_A, public_key: keyA.publicKeyPem, box_address: 'https://cc-a.example.test' });
  boxes.addBox({ id: 'box_b', company_id: COMPANY_B, public_key: keyB.publicKeyPem, box_address: 'https://cc-b.example.test' });
  // Convert & Flow confirms whatever account the box names, and the engine keeps each company's one account.
  const accounts = new Map<string, CafAccount>();
  const service = createCafLinkService({
    store,
    boxes,
    now: () => clock.now,
    confirmAccount: async (values) => ({
      location_id: values.location_id, location_name: 'Example Company', domain: null, timezone: null, currency: null,
    }),
    connectAccount: async (companyId, account) => {
      const kept = accounts.get(companyId);
      if (kept && kept.location_id !== account.location_id) throw new CafRefusal('caf_another_account', 'another account', 409);
      accounts.set(companyId, account);
    },
  });
  const starts: SignInWindowStartRequest[] = [];
  const handles: FakeWindowHandle[] = [];
  const starter: SignInWindowStarter = async (request) => {
    starts.push(request);
    const handle = new FakeWindowHandle();
    handles.push(handle);
    return handle;
  };
  const signIn = createCafSignInManager({
    store,
    starter,
    signInUrl: 'https://caf-signin.example.test/sign-in',
    now: () => clock.now,
  });
  const verifier = new StandInVerifier();
  verifier.register('token_owner_a', { company_id: COMPANY_A, owner_id: OWNER_A, role: 'owner', expires_at: iso(T0 + 3_600_000), app_on: true });
  verifier.register('token_owner_b', { company_id: COMPANY_B, owner_id: OWNER_B, role: 'owner', expires_at: iso(T0 + 3_600_000), app_on: true });
  verifier.register('token_member_a', { company_id: COMPANY_A, owner_id: MEMBER_A, role: 'member', expires_at: iso(T0 + 3_600_000), app_on: true });
  const deps: CafLinkDeps = { verifier, store, service, signIn };
  const handlers = makeCafLinkHandlers(() => deps);
  const windowHandlers = makeCafWindowHandlers(() => deps);
  const keyHandlers = makeCafKeysHandlers(() => deps);
  return {
    clock,
    store,
    boxes,
    accounts,
    keyA,
    keyB,
    service,
    starts,
    handles,
    signIn,
    verifier,
    deps,
    handlers,
    windowHandlers,
    keyHandlers,
  };
}

type Harness = ReturnType<typeof makeHarness>;

async function linkCompany(
  h: Harness,
  input: { company_id: string; box_id: string; privateKey: KeyObject; values: CafLinkViewValues; issued_at?: string },
): Promise<CafLinkView> {
  const request = signRequest(
    boxRequest({
      box_id: input.box_id,
      company_id: input.company_id,
      values: input.values,
      issued_at: input.issued_at,
    }),
    input.privateKey,
  );
  return h.service.linkFromBox({
    companyId: input.company_id,
    actorId: input.company_id === COMPANY_A ? OWNER_A : OWNER_B,
    ownerApproved: true,
    request,
  });
}

type CafLinkViewValues = { location_id: string; private_token: string; signin_token?: string };

async function linkA(h: Harness): Promise<CafLinkView> {
  return linkCompany(h, {
    company_id: COMPANY_A,
    box_id: 'box_a',
    privateKey: h.keyA.privateKey,
    values: { location_id: PLANTED_LOCATION, private_token: PLANTED_PRIVATE, signin_token: PLANTED_SIGNIN },
  });
}

async function linkB(h: Harness): Promise<CafLinkView> {
  return linkCompany(h, {
    company_id: COMPANY_B,
    box_id: 'box_b',
    privateKey: h.keyB.privateKey,
    values: { location_id: PLANTED_B_LOCATION, private_token: PLANTED_B_PRIVATE, signin_token: PLANTED_B_SIGNIN },
  });
}

type CallOptions = { method?: string; token?: string; body?: unknown };

async function call(
  handler: (request: Request) => Promise<Response>,
  options: CallOptions = {},
): Promise<{ res: Response; text: string; json: Record<string, any> | null }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  const request = new Request('https://app.example.test/api/caf-link', {
    method: options.method ?? 'POST',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const res = await handler(request);
  const text = await res.text();
  let json: Record<string, any> | null = null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, any>;
  } catch {
    json = null;
  }
  return { res, text, json };
}

async function startWindow(h: Harness, token = 'token_owner_a') {
  const started = await call(h.windowHandlers.POST, { token, body: { action: 'start' } });
  return started;
}

function stringifyNoVault(store: MemoryCafLinkStore): string {
  return store.dumpWithoutVault();
}

// ---------------------------------------------------------------------------
// F104-A1 — no table, log, event or job row holds a value; a planted fake
// token is found nowhere but Vault.
// ---------------------------------------------------------------------------

test('F104-A1: planted fake values are found only in Vault, never in a table, log, event or job row', async () => {
  const h = makeHarness();
  h.store.tables.events.push({ company_id: COMPANY_A, kind: 'page.draft', note: 'before the link' });
  h.store.tables.logs.push({ message: 'link requested' });
  seedJob(h.store, { id: JOB_A, company_id: COMPANY_A });

  const view = await linkA(h);
  assert.equal(view.state, 'linked');
  for (const planted of [PLANTED_LOCATION, PLANTED_PRIVATE, PLANTED_SIGNIN]) {
    assert.equal(JSON.stringify(view).includes(planted), false, 'the link view never carries a value');
    assert.equal(stringifyNoVault(h.store).includes(planted), false, 'no table, log, event or job row holds a value');
  }
  assert.deepEqual([...h.store.vault.keys()].sort(), [
    `${COMPANY_A}:caf_location_id`,
    `${COMPANY_A}:caf_private_token`,
    `${COMPANY_A}:caf_signin_token`,
  ]);
  assert.deepEqual([...h.store.vault.values()].sort(), [PLANTED_LOCATION, PLANTED_PRIVATE, PLANTED_SIGNIN].sort());

  const connection = h.store.tables.caf_connections[0];
  assert.equal(connection.state, 'linked');
  assert.deepEqual(Object.keys(connection).sort(), [
    'company_id',
    'created_at',
    'last_worked_at',
    'linked_at',
    'note',
    'state',
    'updated_at',
  ]);

  // Every read goes to the log by name, never by value.
  const env = await h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A });
  assert.equal(env[CAF_SKILL6_ENV_NAMES.caf_location_id], PLANTED_LOCATION);
  assert.equal(env[CAF_SKILL6_ENV_NAMES.caf_private_token], PLANTED_PRIVATE);
  assert.equal(env[CAF_SKILL6_ENV_NAMES.caf_signin_token], PLANTED_SIGNIN);
  assert.equal(h.store.tables.secret_reads.length, 3);
  for (const row of h.store.tables.secret_reads) {
    assert.equal(typeof row.secret_name, 'string');
    assert.equal('value' in row, false);
    assert.equal('secret' in row, false);
    for (const planted of [PLANTED_LOCATION, PLANTED_PRIVATE, PLANTED_SIGNIN]) {
      assert.equal(JSON.stringify(row).includes(planted), false, 'the read log never holds a value');
    }
  }
  assert.equal(stringifyNoVault(h.store).includes(PLANTED_LOCATION), false);
  assert.equal(stringifyNoVault(h.store).includes(PLANTED_PRIVATE), false);
  assert.equal(stringifyNoVault(h.store).includes(PLANTED_SIGNIN), false);

  // The status answer a screen gets has no value either.
  const got = await call(h.handlers.GET, { method: 'GET', token: 'token_owner_a' });
  assert.equal(got.res.status, 200);
  for (const planted of [PLANTED_LOCATION, PLANTED_PRIVATE, PLANTED_SIGNIN]) {
    assert.equal(got.text.includes(planted), false);
  }
  assert.equal(got.json?.link.state, 'linked');
  assert.equal(got.json?.link.company_id, COMPANY_A);

  // The public tables have no value column; values are written and read only
  // through Vault functions in 0008_vault.sql.
  const connectionTable = migrationSql.slice(
    migrationSql.indexOf('create table if not exists public.caf_connections'),
    migrationSql.indexOf('alter table public.caf_connections'),
  );
  const oversightSql = readFileSync(join(repoRoot, 'supabase/migrations/0007_oversight.sql'), 'utf8');
  const readsTable = oversightSql.slice(
    oversightSql.indexOf('create table if not exists public.secret_reads'),
    oversightSql.indexOf('create index if not exists secret_reads'),
  );
  for (const block of [connectionTable, readsTable]) {
    assert.equal(/^\s*(secret|value|secret_value|token|password|location_id|private_token|signin_token)\s/m.test(block), false, 'no value column');
  }
  const columnsOf = (block: string): string[] =>
    [...block.matchAll(/^\s{2}([a-z_]+)\s+(?:uuid|text|timestamptz|integer|bigint)/gm)].map((match) => match[1]);
  assert.deepEqual(columnsOf(connectionTable), [
    'company_id',
    'state',
    'note',
    'last_worked_at',
    'linked_at',
    'created_at',
    'updated_at',
  ]);
  assert.deepEqual(columnsOf(readsTable), ['id', 'company_id', 'job_id', 'reader', 'secret_name', 'read_at']);
  assert.ok(migrationSql.includes('vault.create_secret'));
  assert.ok(migrationSql.includes('vault.update_secret'));
  assert.ok(migrationSql.includes('vault.decrypted_secrets'));
});

// ---------------------------------------------------------------------------
// F104-A2 — the hand-over function refuses a caller with no live job lease
// for that company and logs every read.
// ---------------------------------------------------------------------------

test('F104-A2: the hand-over function refuses a caller with no live job lease and logs every read', async () => {
  const h = makeHarness();
  await linkA(h);
  seedJob(h.store, { id: JOB_A, company_id: COMPANY_A, state: 'running', attempts: 1, lease_expires_at: iso(T0 + 60_000) });
  seedJob(h.store, { id: JOB_EXPIRED, company_id: COMPANY_A, state: 'running', attempts: 1, lease_expires_at: iso(T0 - 1_000) });
  seedJob(h.store, { id: JOB_QUEUED, company_id: COMPANY_A, state: 'queued', attempts: 0, lease_expires_at: null });

  const env = await h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A }, 'keeper_1');
  assert.deepEqual(Object.keys(env).sort(), [
    `${SKILL6_PREFIX}_API_KEY`,
    `${SKILL6_PREFIX}_FIREBASE_REFRESH_TOKEN`,
    `${SKILL6_PREFIX}_LOCATION_ID`,
  ]);
  assert.equal(h.store.tables.secret_reads.length, 3);
  for (const row of h.store.tables.secret_reads) {
    assert.equal(row.company_id, COMPANY_A);
    assert.equal(row.job_id, JOB_A);
    assert.equal(row.reader, 'keeper_1');
    assert.equal(row.read_at, iso(T0));
  }

  const refused = async (jobId: string, reason: string): Promise<void> => {
    await assert.rejects(
      () => h.service.handOverForJob({ job_id: jobId, company_id: COMPANY_A }),
      (error: unknown) => error instanceof CafRefusal && error.code === 'no_live_job_lease' && error.status === 403,
      reason,
    );
  };
  await refused(JOB_EXPIRED, 'expired lease');
  await refused(JOB_QUEUED, 'queued job');
  await refused('30000000-0000-4000-8000-000000000099', 'missing job');
  // A job of another company is never a live lease for company A.
  seedJob(h.store, { id: JOB_B, company_id: COMPANY_B, state: 'running', attempts: 1, lease_expires_at: iso(T0 + 60_000) });
  await refused(JOB_B, 'another company job');
  assert.equal(h.store.tables.secret_reads.length, 3, 'refused reads write no log line');
  for (const planted of [PLANTED_LOCATION, PLANTED_PRIVATE, PLANTED_SIGNIN]) {
    assert.equal(JSON.stringify(h.store.tables.secret_reads).includes(planted), false);
  }

  // The database function carries the same rule and log.
  assert.ok(migrationSql.includes("j.state = 'running'"));
  assert.ok(migrationSql.includes('j.lease_expires_at > now()'));
  assert.ok(migrationSql.includes('insert into public.secret_reads (company_id, secret_name, job_id, reader, read_at)'));
  assert.ok(migrationSql.includes('raise exception \'no live job lease for that company\''));
  assert.ok(migrationSql.includes('return v_secret'));
});

// ---------------------------------------------------------------------------
// F104-A3 — the window's typed keys are not stored, logged or sent anywhere
// but the sandbox's browser (a test reads the path).
// ---------------------------------------------------------------------------

test('F104-A3: typed keys go only to the sandbox browser, and the window starts with saved copies off', async () => {
  const h = makeHarness();
  await linkA(h);

  const started = await startWindow(h);
  assert.equal(started.res.status, 201);
  assert.equal(started.json?.window.plain_line, CAF_SIGNIN_PLAIN_LINE);
  assert.equal(started.json?.window.idle_limit_seconds, 600);
  const windowId = String(started.json?.window.window_id);
  assert.ok(windowId.startsWith('win_'));
  assert.equal(h.starts.length, 1);
  const startRequest = h.starts[0];
  assert.equal(startRequest.purpose, 'sign_in');
  assert.equal(startRequest.persistent, false, 'saved copies off on the start call');
  assert.equal(startRequest.timeout_ms, CAF_SIGNIN_HARD_LIMIT_MS);
  assert.ok(CAF_SIGNIN_HARD_LIMIT_MS > CAF_SIGNIN_IDLE_MS, 'the idle rule closes the window, not the sandbox limit');
  assert.deepEqual(startRequest.allowed_hosts, ['caf-signin.example.test']);
  assert.deepEqual(startRequest.env, {}, 'no stored value enters the sign-in sandbox');
  assert.equal(startRequest.company_id, COMPANY_A);
  assert.equal(startRequest.window_id, windowId);
  assert.deepEqual(startRequest.tags, { purpose: 'sign_in' });

  const sent = await call(h.keyHandlers.POST, {
    token: 'token_owner_a',
    body: { window_id: windowId, kind: 'key', key: PLANTED_KEY },
  });
  assert.equal(sent.res.status, 200);
  assert.equal(sent.res.headers.get('set-cookie'), null);
  assert.equal(sent.text.includes(PLANTED_KEY), false, 'the answer never echoes a typed key');
  assert.equal(h.handles[0].receivedKeys.includes(PLANTED_KEY), true, 'the typed key reaches the sandbox browser');
  assert.equal(h.store.dumpWithoutVault().includes(PLANTED_KEY), false, 'no table, log or event holds a typed key');
  assert.equal([...h.store.vault.values()].some((value) => value.includes(PLANTED_KEY)), false);

  const clicked = await call(h.keyHandlers.POST, {
    token: 'token_owner_a',
    body: { window_id: windowId, kind: 'click', x: 120, y: 240 },
  });
  assert.equal(clicked.res.status, 200);
  assert.deepEqual(h.handles[0].receivedClicks, [[120, 240]]);
  assert.equal(clicked.text.includes(PLANTED_KEY), false);

  // Keyboard-only access and forwarding helper: the request carries the key
  // straight to the browser; no storage or console path exists in the client.
  assert.deepEqual(cafSignInKeyRequest(windowId, 'a'), { window_id: windowId, kind: 'key', key: 'a' });
  assert.deepEqual(cafSignInClickRequest(windowId, 1, 2), { window_id: windowId, kind: 'click', x: 1, y: 2 });
  for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'indexedDB', 'console.']) {
    assert.equal(componentSource.includes(forbidden), false, `the sign-in window uses no ${forbidden}`);
  }
  assert.ok(componentSource.includes('transport.sendKey(request.window_id, request.key)'));
  assert.ok(componentSource.includes('onKeyDown={handleKeyDown}'));
  assert.ok(keysRouteSource.includes('makeCafKeysHandlers'));
  assert.ok(routeFactorySource.includes('await auth.deps.signIn.sendKey(auth.session.companyId, windowId, body.key)'));
  assert.ok(routeFactorySource.includes('await auth.deps.signIn.sendClick(auth.session.companyId, windowId, body.x, body.y)'));
});

// ---------------------------------------------------------------------------
// F104-D1 — production wiring gets one CafLinkDeps per server process, so a
// window started by one request is still there for the next poll and key.
// ---------------------------------------------------------------------------

test('F104-A3 route wiring: the production deps cache keeps the sign-in window across requests', async () => {
  const h = makeHarness();
  await linkA(h);
  const host = globalThis as Record<PropertyKey, unknown>;
  const previous = host[CAF_LINK_DEPS_SLOT];
  host[CAF_LINK_DEPS_SLOT] = h.deps;
  try {
    // Each route module passes the same production getter, called once per request.
    const linkRoutes = makeCafLinkHandlers(getCafLinkDeps);
    const windowRoutes = makeCafWindowHandlers(getCafLinkDeps);
    const keyRoutes = makeCafKeysHandlers(getCafLinkDeps);
    assert.equal(getCafLinkDeps(), h.deps, 'the same deps instance serves every call');

    const started = await call(windowRoutes.POST, { token: 'token_owner_a', body: { action: 'start' } });
    assert.equal(started.res.status, 201);
    const windowId = String(started.json?.window.window_id);

    const polled = await call(windowRoutes.POST, {
      token: 'token_owner_a',
      body: { action: 'poll', window_id: windowId },
    });
    assert.equal(polled.res.status, 200);
    assert.equal(polled.json?.window.state, 'open');

    const keyed = await call(keyRoutes.POST, {
      token: 'token_owner_a',
      body: { window_id: windowId, kind: 'key', key: PLANTED_KEY },
    });
    assert.equal(keyed.res.status, 200);
    assert.equal(h.handles[0].receivedKeys.includes(PLANTED_KEY), true);

    const status = await call(linkRoutes.GET, { method: 'GET', token: 'token_owner_a' });
    assert.equal(status.res.status, 200);
    assert.equal(status.json?.link.state, 'linked');

    // A done poll on a later request closes the window and stores the token in Vault only.
    h.handles[0].snapshot = { state: 'done', done: true, closed: false, screenshot: null, message: null };
    h.handles[0].token = PLANTED_WINDOW_TOKEN;
    const done = await call(windowRoutes.POST, {
      token: 'token_owner_a',
      body: { action: 'poll', window_id: windowId },
    });
    assert.equal(done.res.status, 200);
    assert.equal(done.json?.window.done, true);
    assert.equal(done.text.includes(PLANTED_WINDOW_TOKEN), false);
    assert.equal(h.store.vault.get(`${COMPANY_A}:caf_signin_token`), PLANTED_WINDOW_TOKEN);
  } finally {
    if (previous === undefined) delete host[CAF_LINK_DEPS_SLOT];
    else host[CAF_LINK_DEPS_SLOT] = previous;
  }
});

// ---------------------------------------------------------------------------
// F104-A4 — unlink destroys every stored value for that company and browser
// jobs then wait with a plain line.
// ---------------------------------------------------------------------------

test('F104-A4: unlink destroys every stored value and browser jobs wait with a plain line', async () => {
  const h = makeHarness();
  await linkA(h);
  seedJob(h.store, { id: JOB_A, company_id: COMPANY_A, state: 'running' });
  seedJob(h.store, { id: JOB_OTHER_A, company_id: COMPANY_A, state: 'queued', kind: 'light' });
  seedJob(h.store, { id: JOB_B, company_id: COMPANY_B, state: 'queued' });

  const unlinked = await call(h.handlers.DELETE, { method: 'DELETE', token: 'token_owner_a' });
  assert.equal(unlinked.res.status, 200);
  assert.equal(unlinked.json?.link.state, 'not_linked');
  assert.equal(unlinked.json?.waiting_line, CAF_NOT_LINKED_LINE);
  assert.equal([...h.store.vault.keys()].filter((key) => key.startsWith(`${COMPANY_A}:`)).length, 0);
  for (const planted of [PLANTED_LOCATION, PLANTED_PRIVATE, PLANTED_SIGNIN]) {
    assert.equal([...h.store.vault.values()].includes(planted), false);
  }

  const browserJob = h.store.tables.jobs.find((row) => row.id === JOB_A);
  assert.equal(browserJob?.state, 'waiting');
  assert.equal(browserJob?.waiting_on, 'sign-in');
  assert.equal(browserJob?.reason, CAF_NOT_LINKED_LINE);
  assert.equal(browserJob?.lease_expires_at, null);
  const nonBrowserJob = h.store.tables.jobs.find((row) => row.id === JOB_OTHER_A);
  assert.equal(nonBrowserJob?.state, 'queued', 'a light job that needs no browser is left alone');
  const otherCompanyJob = h.store.tables.jobs.find((row) => row.id === JOB_B);
  assert.equal(otherCompanyJob?.state, 'queued', 'another company is left alone');

  const gate = await h.service.browserJobGate(COMPANY_A);
  assert.deepEqual(gate, { allowed: false, waiting_on: 'sign-in', line: CAF_NOT_LINKED_LINE });
  await assert.rejects(
    () => h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A }),
    (error: unknown) => error instanceof CafWaiting && error.line === CAF_NOT_LINKED_LINE && error.waiting_on === 'sign-in',
  );
  assert.equal(h.store.tables.secret_reads.length, 0, 'no read happens while unlinked');

  const view = await h.service.status(COMPANY_A);
  assert.equal(view.state, 'not_linked');
  assert.equal(view.plain_line, CAF_NOT_LINKED_LINE);
  assert.ok(migrationSql.includes('caf_unlink'));
  assert.ok(migrationSql.includes('delete from vault.secrets'));
  assert.ok(migrationSql.includes('caf_wait_browser_jobs'));
});

// ---------------------------------------------------------------------------
// F104-A5 — a dead token flips the state to "needs you to sign in again" and
// no job retries it in a loop.
// ---------------------------------------------------------------------------

test('F104-A5: a dead token flips the state to needs you to sign in again and no job retries it', async () => {
  const h = makeHarness();
  await linkA(h);
  seedJob(h.store, { id: JOB_A, company_id: COMPANY_A, state: 'running', attempts: 1 });
  const build = { command: ['python3', '-m', 'engine.host.compose', '--action', 'page.build'] };
  seedJob(h.store, { id: JOB_OTHER_A, company_id: COMPANY_A, state: 'queued', payload: build });

  assert.equal(SKILL6_REVOKED_EXIT_CODE, 3);
  const first = await h.service.handleSkill6Exit(COMPANY_A, 3);
  assert.equal(h.store.tables.jobs.find((row) => row.id === JOB_OTHER_A)?.state, 'queued', 'a page is written without the sign-in');
  assert.equal((await h.service.browserJobGate(COMPANY_A, false)).allowed, true);
  assert.equal(first.dead_token, true);
  assert.equal(first.retry, false);
  assert.equal(first.attempts_added, 0);
  assert.equal(first.state, 'needs_attention');
  assert.equal(first.waiting_on, 'sign-in');
  assert.equal(first.line, 'needs you to sign in again');
  assert.equal(first.line, CAF_NEEDS_SIGN_IN_LINE);

  const record = await h.store.getRecord(COMPANY_A);
  assert.equal(record?.state, 'needs_attention');
  assert.equal(record?.note, CAF_NEEDS_SIGN_IN_LINE);
  const view = await h.service.status(COMPANY_A);
  assert.equal(view.state, 'needs_attention');
  assert.equal(view.state_line, 'needs you to sign in again');
  assert.equal(view.plain_line, 'needs you to sign in again');
  const job = h.store.tables.jobs.find((row) => row.id === JOB_A);
  assert.equal(job?.state, 'waiting');
  assert.equal(job?.waiting_on, 'sign-in');
  assert.equal(job?.reason, 'needs you to sign in again');
  assert.equal(job?.attempts, 1);

  // Ten more exit-3 reports neither retry nor change the attempt count.
  const jobCount = h.store.tables.jobs.length;
  const readsBefore = h.store.tables.secret_reads.length;
  for (let i = 0; i < 10; i += 1) {
    const again = await h.service.handleSkill6Exit(COMPANY_A, 3);
    assert.equal(again.retry, false);
    assert.equal(again.attempts_added, 0);
  }
  assert.equal(h.store.tables.jobs.length, jobCount, 'no retry job is queued');
  assert.equal(h.store.tables.jobs.find((row) => row.id === JOB_A)?.attempts, 1, 'no retry attempt is added');
  assert.equal(h.store.tables.secret_reads.length, readsBefore);

  await assert.rejects(
    () => h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A }),
    (error: unknown) => error instanceof CafWaiting && error.line === 'needs you to sign in again',
  );
  const got = await call(h.handlers.GET, { method: 'GET', token: 'token_owner_a' });
  assert.equal(got.json?.link.plain_line, 'needs you to sign in again');
  assert.equal(got.json?.link.state_line, 'needs you to sign in again');
  assert.ok(migrationSql.includes('caf_mark_needs_sign_in'));
  assert.ok(migrationSql.includes("state = 'needs_attention'"));
});

// ---------------------------------------------------------------------------
// F104-A6 — company A can never read, use or see the state of company B's link.
// ---------------------------------------------------------------------------

test('F104-A6: company A never reads, uses or sees company B link', async () => {
  const h = makeHarness();
  await linkA(h);
  await linkB(h);

  const aView = await h.service.status(COMPANY_A);
  const bView = await h.service.status(COMPANY_B);
  assert.equal(aView.company_id, COMPANY_A);
  assert.equal(bView.company_id, COMPANY_B);
  assert.equal(JSON.stringify(aView).includes(COMPANY_B), false);
  assert.equal(JSON.stringify(bView).includes(COMPANY_A), false);

  const gotA = await call(h.handlers.GET, { method: 'GET', token: 'token_owner_a' });
  const gotB = await call(h.handlers.GET, { method: 'GET', token: 'token_owner_b' });
  assert.equal(gotA.json?.link.company_id, COMPANY_A);
  assert.equal(gotB.json?.link.company_id, COMPANY_B);
  for (const planted of [PLANTED_B_LOCATION, PLANTED_B_PRIVATE, PLANTED_B_SIGNIN]) {
    assert.equal(gotA.text.includes(planted), false);
  }
  const gotMember = await call(h.handlers.GET, { method: 'GET', token: 'token_member_a' });
  assert.equal(gotMember.res.status, 200);
  assert.equal(gotMember.json?.link.company_id, COMPANY_A);

  // A member cannot link, unlink or open the window; only the owner can.
  for (const [handler, body] of [
    [h.handlers.POST, { action: 'unlink' }],
    [h.windowHandlers.POST, { action: 'start' }],
    [h.keyHandlers.POST, { window_id: 'win_missing', kind: 'key', key: 'a' }],
  ] as const) {
    const denied = await call(handler, { token: 'token_member_a', body });
    assert.equal(denied.res.status, 403);
    assert.equal(denied.json?.refusal, 'owner_only');
  }
  const deniedDelete = await call(h.handlers.DELETE, { method: 'DELETE', token: 'token_member_a' });
  assert.equal(deniedDelete.res.status, 403);

  // Company A cannot hand over B's job or B's values.
  seedJob(h.store, { id: JOB_A, company_id: COMPANY_A, state: 'running', lease_expires_at: iso(T0 + 60_000) });
  seedJob(h.store, { id: JOB_B, company_id: COMPANY_B, state: 'running', lease_expires_at: iso(T0 + 60_000) });
  await assert.rejects(
    () => h.service.handOverForJob({ job_id: JOB_B, company_id: COMPANY_A }),
    (error: unknown) => error instanceof CafRefusal && error.code === 'no_live_job_lease',
  );
  await assert.rejects(
    () => h.store.handOverSecret(COMPANY_A, 'caf_location_id', JOB_B, 'owner_a'),
    (error: unknown) => error instanceof CafRefusal && error.code === 'no_live_job_lease',
  );

  // A request signed for B, or by B for A, is refused.
  const bSignedForA = signRequest(
    boxRequest({
      box_id: 'box_b',
      company_id: COMPANY_A,
      values: { location_id: 'x', private_token: 'y', signin_token: 'z' },
    }),
    h.keyB.privateKey,
  );
  await assert.rejects(
    () => h.service.linkFromBox({ companyId: COMPANY_A, actorId: OWNER_A, ownerApproved: true, request: bSignedForA }),
    (error: unknown) => error instanceof CafRefusal && (error.code === 'link_wrong_company' || error.code === 'link_bad_signature'),
  );
  const aSignedForB = signRequest(
    boxRequest({
      box_id: 'box_a',
      company_id: COMPANY_B,
      values: { location_id: 'x', private_token: 'y', signin_token: 'z' },
    }),
    h.keyA.privateKey,
  );
  await assert.rejects(
    () => h.service.linkFromBox({ companyId: COMPANY_A, actorId: OWNER_A, ownerApproved: true, request: aSignedForB }),
    (error: unknown) => error instanceof CafRefusal && error.code === 'link_wrong_company',
  );

  // A sign-in window of A cannot be polled, typed into or closed by B.
  const started = await startWindow(h, 'token_owner_a');
  const windowId = String(started.json?.window.window_id);
  for (const [handler, body] of [
    [h.windowHandlers.POST, { action: 'poll', window_id: windowId }],
    [h.windowHandlers.POST, { action: 'close', window_id: windowId }],
    [h.keyHandlers.POST, { window_id: windowId, kind: 'key', key: 'a' }],
  ] as const) {
    const foreign = await call(handler, { token: 'token_owner_b', body });
    assert.equal(foreign.res.status, 404);
    assert.equal(foreign.json?.refusal, 'window_not_found');
  }
  assert.equal(h.handles[0].receivedKeys.length, 0);

  // Unlinking A leaves B's values and link untouched; B's hand-over still works.
  const unlinkedA = await call(h.handlers.DELETE, { method: 'DELETE', token: 'token_owner_a' });
  assert.equal(unlinkedA.res.status, 200);
  assert.equal((await h.store.getRecord(COMPANY_B))?.state, 'linked');
  const bEnv = await h.service.handOverForJob({ job_id: JOB_B, company_id: COMPANY_B });
  assert.equal(bEnv[CAF_SKILL6_ENV_NAMES.caf_location_id], PLANTED_B_LOCATION);
  assert.equal(bEnv[CAF_SKILL6_ENV_NAMES.caf_private_token], PLANTED_B_PRIVATE);
  assert.equal(bEnv[CAF_SKILL6_ENV_NAMES.caf_signin_token], PLANTED_B_SIGNIN);
});

// ---------------------------------------------------------------------------
// F104-A7 — the sign-in window is reachable by keyboard, shows its plain line
// about the password, and closes itself when the sign-in is done or after ten
// idle minutes.
// ---------------------------------------------------------------------------

test('F104-A7: sign-in window is keyboard reachable, shows the plain line and closes itself on done or ten idle minutes', async () => {
  assert.equal(CAF_SIGNIN_IDLE_SECONDS, 600);
  assert.equal(CAF_SIGNIN_IDLE_MS, 600_000);
  assert.equal(
    CAF_SIGNIN_PLAIN_LINE,
    "You are typing into Convert & Flow's own sign-in page. We do not keep your password.",
  );

  // The rendered window: a dialog, the plain line, a focusable screen surface,
  // no positive tabindex and real buttons.
  const html = renderToStaticMarkup(
    createElement(CafSignInWindow, { open: true, initialWindowId: 'win_demo', now: () => T0 }),
  );
  const decodedHtml = html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.ok(decodedHtml.includes('Sign in to Convert & Flow'));
  assert.ok(decodedHtml.includes(CAF_SIGNIN_PLAIN_LINE));
  assert.ok(html.includes('role="note"'));
  assert.ok(html.includes('tabindex="0"'));
  assert.ok(html.includes('role="application"'));
  assert.ok(decodedHtml.includes('aria-label="Convert & Flow sign-in screen"'));
  assert.ok(/aria-describedby="[^"]+"/.test(html));
  assert.ok(html.includes('Close window'));
  assert.ok(html.includes('aria-label="Close"'));
  assert.equal(/tabindex="[1-9]/.test(html), false, 'no positive tabindex breaks keyboard order');
  assert.equal(/aria-hidden="true"[^>]*tabindex|tabindex="[^"]*"[^>]*aria-hidden="true"/.test(html), false);
  assert.equal(renderToStaticMarkup(createElement(CafSignInWindow, { open: false })), '');
  for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'console.']) {
    assert.equal(componentSource.includes(forbidden), false);
  }
  assert.ok(componentSource.includes('setTimeout('));
  assert.ok(componentSource.includes('CAF_SIGNIN_IDLE_LINE'));

  // The pure idle rules: ten minutes with no key or click closes the window.
  const activity = T0;
  assert.equal(signInWindowCloseReason({ done: true, lastActivityMs: activity, nowMs: activity }), 'done');
  assert.equal(signInWindowCloseReason({ done: false, lastActivityMs: activity, nowMs: activity + 599_999 }), null);
  assert.equal(signInWindowCloseReason({ done: false, lastActivityMs: activity, nowMs: activity + 600_000 }), 'idle');
  assert.equal(idleRemainingMs(activity, activity + 123_000), 477_000);
  assert.equal(idleExpired(activity, activity + 600_000), true);
  assert.equal(idleExpired(activity, activity + 599_999), false);
  assert.equal(signInWindowCloseReason({ done: false, lastActivityMs: activity + 500_000, nowMs: activity + 1_099_999 }), null);
  assert.equal(signInWindowCloseReason({ done: false, lastActivityMs: activity + 500_000, nowMs: activity + 1_100_000 }), 'idle');

  // Done closes the sandbox and keeps the resulting sign-in token in Vault only.
  const h = makeHarness();
  await linkA(h);
  const started = await startWindow(h);
  const windowId = String(started.json?.window.window_id);
  const handle = h.handles[0];
  handle.snapshot = { state: 'done', done: true, closed: false, screenshot: null, message: null };
  handle.token = PLANTED_WINDOW_TOKEN;
  const done = await call(h.windowHandlers.POST, { token: 'token_owner_a', body: { action: 'poll', window_id: windowId } });
  assert.equal(done.res.status, 200);
  assert.equal(done.json?.window.done, true);
  assert.equal(done.json?.window.closed, true);
  assert.equal(done.json?.window.message, CAF_SIGNIN_DONE_LINE);
  assert.equal(handle.closed, true);
  assert.deepEqual(handle.closeReasons, ['done']);
  assert.equal(handle.tokenTaken, 1);
  assert.equal(done.text.includes(PLANTED_WINDOW_TOKEN), false, 'the sign-in token is never returned to the screen');
  assert.equal(h.store.vault.get(`${COMPANY_A}:caf_signin_token`), PLANTED_WINDOW_TOKEN);
  assert.equal(h.store.dumpWithoutVault().includes(PLANTED_WINDOW_TOKEN), false);
  assert.equal((await h.store.getRecord(COMPANY_A))?.state, 'linked');

  // Ten idle minutes close the sandbox and the window by itself.
  const h2 = makeHarness();
  await linkA(h2);
  const started2 = await startWindow(h2);
  const windowId2 = String(started2.json?.window.window_id);
  const handle2 = h2.handles[0];
  h2.clock.now = T0 + 599_999;
  const stillOpen = await call(h2.windowHandlers.POST, {
    token: 'token_owner_a',
    body: { action: 'poll', window_id: windowId2 },
  });
  assert.equal(stillOpen.json?.window.state, 'open');
  assert.equal(handle2.closed, false);
  h2.clock.now = T0 + 600_000;
  const closed = await call(h2.windowHandlers.POST, {
    token: 'token_owner_a',
    body: { action: 'poll', window_id: windowId2 },
  });
  assert.equal(closed.json?.window.state, 'closed');
  assert.equal(closed.json?.window.closed, true);
  assert.equal(closed.json?.window.message, 'The sign-in window closed after ten idle minutes.');
  assert.equal(handle2.closed, true);
  assert.deepEqual(handle2.closeReasons, ['idle']);
  assert.equal(h2.store.vault.has(`${COMPANY_A}:caf_signin_token`), true, 'the link keeps its existing token');
  assert.notEqual(h2.store.vault.get(`${COMPANY_A}:caf_signin_token`), PLANTED_WINDOW_TOKEN);
});

// ---------------------------------------------------------------------------
// Extra design checks: signed-box rules, renewal, report shape and routes.
// ---------------------------------------------------------------------------

test('F104 design: link needs the owner yes, a fresh signed box request, and renews only a changed token', async () => {
  const h = makeHarness();
  await linkA(h);

  // Owner must say yes.
  const request = signRequest(
    boxRequest({
      box_id: 'box_a',
      company_id: COMPANY_A,
      values: { location_id: 'new-location', private_token: 'new-private', signin_token: 'new-signin' },
    }),
    h.keyA.privateKey,
  );
  await assert.rejects(
    () => h.service.linkFromBox({ companyId: COMPANY_A, actorId: OWNER_A, ownerApproved: false, request }),
    (error: unknown) => error instanceof CafRefusal && error.code === 'owner_yes_needed',
  );

  // Late and tampered requests are refused before Vault is touched.
  const late = signRequest(
    boxRequest({
      box_id: 'box_a',
      company_id: COMPANY_A,
      issued_at: iso(T0 - 61_000),
      values: { location_id: 'x', private_token: 'y', signin_token: 'z' },
    }),
    h.keyA.privateKey,
  );
  await assert.rejects(
    () => h.service.linkFromBox({ companyId: COMPANY_A, actorId: OWNER_A, ownerApproved: true, request: late }),
    (error: unknown) => error instanceof CafRefusal && error.code === 'link_request_late',
  );
  const tampered = { ...request, values: { ...request.values, signin_token: 'changed' } };
  await assert.rejects(
    () => h.service.linkFromBox({ companyId: COMPANY_A, actorId: OWNER_A, ownerApproved: true, request: tampered }),
    (error: unknown) => error instanceof CafRefusal && error.code === 'link_bad_signature',
  );
  assert.equal(h.store.vault.get(`${COMPANY_A}:caf_signin_token`), PLANTED_SIGNIN, 'refused requests wrote nothing');

  // recordWork: same token leaves Vault alone; a changed one replaces it; both stamp last worked.
  h.clock.now = T0 + 10_000;
  const same = await h.service.recordWork(COMPANY_A, PLANTED_SIGNIN);
  assert.equal(same.last_worked_at, iso(T0 + 10_000));
  assert.equal(h.store.vault.get(`${COMPANY_A}:caf_signin_token`), PLANTED_SIGNIN);
  h.clock.now = T0 + 20_000;
  const renewed = await h.service.recordWork(COMPANY_A, PLANTED_WINDOW_TOKEN);
  assert.equal(renewed.last_worked_at, iso(T0 + 20_000));
  assert.equal(h.store.vault.get(`${COMPANY_A}:caf_signin_token`), PLANTED_WINDOW_TOKEN);

  const report = await h.service.connectionReportEntry(COMPANY_A);
  assert.deepEqual(report, { state: 'linked', last_worked_at: iso(T0 + 20_000), note: null });

  // Contract-facing view helpers.
  const notLinked = publicCafLinkView(null, COMPANY_A);
  assert.equal(notLinked.state, 'not_linked');
  assert.equal(notLinked.state_line, 'not linked');
  assert.equal(notLinked.plain_line, CAF_NOT_LINKED_LINE);

  // A signed request without a box is malformed; a request from an unknown box is refused.
  const malformed = await call(h.handlers.POST, {
    token: 'token_owner_a',
    body: { action: 'link_from_box', owner_approved: true, request: { nope: true } },
  });
  assert.equal(malformed.res.status, 400);
  assert.equal(malformed.json?.refusal, 'link_request_malformed');
  const stranger = signRequest(
    boxRequest({
      box_id: 'box_unknown',
      company_id: COMPANY_A,
      values: { location_id: 'x', private_token: 'y', signin_token: 'z' },
    }),
    h.keyA.privateKey,
  );
  await assert.rejects(
    () => h.service.linkFromBox({ companyId: COMPANY_A, actorId: OWNER_A, ownerApproved: true, request: stranger }),
    (error: unknown) => error instanceof CafRefusal && error.code === 'link_box_not_paired',
  );

  // Every route refuses a caller with no session, and the company never comes from a body.
  for (const handler of [h.handlers.GET, h.handlers.POST, h.handlers.DELETE, h.windowHandlers.POST, h.keyHandlers.POST]) {
    const anonymous = await call(handler, { method: handler === h.handlers.GET ? 'GET' : handler === h.handlers.DELETE ? 'DELETE' : 'POST' });
    assert.equal(anonymous.res.status, 401);
    assert.equal(anonymous.json?.refusal, 'no_session');
  }
  const bodyCompany = await call(h.handlers.POST, {
    token: 'token_owner_a',
    body: { action: 'unlink', company_id: COMPANY_B },
  });
  assert.equal(bodyCompany.res.status, 400);
  assert.equal(bodyCompany.json?.refusal, 'bad_request');

  // The signing text is the canonical JSON of the request without its signature.
  const withoutSignature = { ...request } as Record<string, unknown>;
  delete withoutSignature.signature;
  assert.equal(cafLinkRequestSigningText(request), canonicalJson(withoutSignature));

  // The route brings the three values from the box only after the owner's yes.
  const h2 = makeHarness();
  const routeRequest = signRequest(
    boxRequest({
      box_id: 'box_a',
      company_id: COMPANY_A,
      values: { location_id: PLANTED_LOCATION, private_token: PLANTED_PRIVATE, signin_token: PLANTED_SIGNIN },
    }),
    h2.keyA.privateKey,
  );
  const withoutYes = await call(h2.handlers.POST, {
    token: 'token_owner_a',
    body: { action: 'link_from_box', owner_approved: false, request: routeRequest },
  });
  assert.equal(withoutYes.res.status, 403);
  assert.equal(withoutYes.json?.refusal, 'owner_yes_needed');
  assert.equal(h2.store.vault.size, 0);
  const linkedRoute = await call(h2.handlers.POST, {
    token: 'token_owner_a',
    body: { action: 'link_from_box', owner_approved: true, request: routeRequest },
  });
  assert.equal(linkedRoute.res.status, 201);
  assert.equal(linkedRoute.json?.link.state, 'linked');
  assert.equal(linkedRoute.text.includes(PLANTED_LOCATION), false);
  assert.equal(linkedRoute.text.includes(PLANTED_PRIVATE), false);
  assert.equal(linkedRoute.text.includes(PLANTED_SIGNIN), false);
  assert.equal(h2.store.vault.get(`${COMPANY_A}:caf_private_token`), PLANTED_PRIVATE);

  // `cafLinkRequestSigningText` signs the full three values object; a changed value fails.
  assert.deepEqual(CAF_SECRET_NAMES, ['caf_location_id', 'caf_private_token', 'caf_signin_token']);
  assert.deepEqual(CAF_SKILL6_ENV_NAMES, {
    caf_location_id: `${SKILL6_PREFIX}_LOCATION_ID`,
    caf_private_token: `${SKILL6_PREFIX}_API_KEY`,
    caf_signin_token: `${SKILL6_PREFIX}_FIREBASE_REFRESH_TOKEN`,
  });
});

// ---------------------------------------------------------------------------
// CF-7 — the production sign-in starter: one F101 sign-in sandbox (saved
// copies off, short allowed-address list, empty env) driven by the sandbox
// browser, plus the route factory registering it before the first deps build.
// ---------------------------------------------------------------------------

type DriverAnswer = { exitCode: number; stdout: string };
type DriverBehaviour = (
  command: string,
  args: string[],
  sandbox: SignInStandInSandbox,
) => DriverAnswer;

class SignInStandInSandbox implements SandboxLike {
  readonly name = 'ufa-signin-standin';
  readonly files = new Map<string, Buffer>();
  readonly dirs: string[] = [];
  readonly commands: SandboxRunCommandParams[] = [];
  readonly outputs: string[] = [];
  stopCalls = 0;

  constructor(private readonly answer: DriverBehaviour) {}

  async mkDir(path: string): Promise<void> {
    this.dirs.push(path);
  }

  async writeFiles(files: Array<{ path: string; content: Buffer }>): Promise<void> {
    for (const file of files) this.files.set(file.path, Buffer.from(file.content));
  }

  async runCommand(
    params: SandboxRunCommandParams,
  ): Promise<{ exitCode: number; stdout(): Promise<string>; stderr(): Promise<string> }> {
    this.commands.push(params);
    const args = params.args ?? [];
    const out = this.answer(args[1] ?? '', args, this);
    this.outputs.push(out.stdout);
    return { exitCode: out.exitCode, stdout: async () => out.stdout, stderr: async () => '' };
  }

  async readFileToBuffer(file: { path: string }): Promise<Buffer | null> {
    return this.files.get(file.path) ?? null;
  }

  async update(): Promise<void> {}

  async stop(): Promise<unknown> {
    this.stopCalls += 1;
    return { status: 'stopped' };
  }
}

function makeSignInSandboxFactory() {
  const creates: SandboxCreateParams[] = [];
  const sandboxes: SignInStandInSandbox[] = [];
  let answer: DriverBehaviour = () => ({ exitCode: 0, stdout: '{"ok":true}\n' });
  const factory: SandboxFactory = async (params) => {
    creates.push(params);
    let sandbox: SignInStandInSandbox;
    sandbox = new SignInStandInSandbox((command, args) => answer(command, args, sandbox));
    sandboxes.push(sandbox);
    return sandbox;
  };
  return {
    creates,
    sandboxes,
    factory,
    setAnswer(next: DriverBehaviour): void {
      answer = next;
    },
  };
}

function signInStartRequest(overrides: Partial<SignInWindowStartRequest> = {}): SignInWindowStartRequest {
  return {
    purpose: 'sign_in',
    company_id: COMPANY_A,
    window_id: 'win_00000000000000c1',
    timeout_ms: CAF_SIGNIN_IDLE_MS,
    persistent: false,
    allowed_hosts: ['caf-signin.example.test'],
    env: {},
    tags: { purpose: 'sign_in' },
    ...overrides,
  };
}

function isSigninUnavailable(error: unknown): boolean {
  return error instanceof CafRefusal && error.code === 'signin_unavailable' && error.status === 503;
}

test('CF-7: the production starter starts one F101 sign-in sandbox and drives the browser driver', async () => {
  assert.ok(
    readFileSync(join(repoRoot, SIGNIN_SANDBOX_DRIVER_PATH.replace('/opt/ufa/', '')), 'utf8').length > 0,
    'the worker image carries the driver',
  );
  const h = makeSignInSandboxFactory();
  const signInUrl = 'https://caf-signin.example.test/sign-in';
  const supabaseUrl = 'https://project.supabase.example';
  const starter = createSandboxSignInStarter({ signInUrl, supabaseUrl, factory: h.factory });

  // Bad starts are refused before any sandbox exists.
  for (const bad of [
    signInStartRequest({ persistent: true as unknown as false }),
    signInStartRequest({ allowed_hosts: ['other.example.test'] }),
    signInStartRequest({ allowed_hosts: ['caf-signin.example.test', 'other.example.test'] }),
    signInStartRequest({ env: { GOHIGHLEVEL_API_KEY: 'x' } }),
    signInStartRequest({ window_id: 'not_a_window' }),
  ]) {
    await assert.rejects(() => starter(bad), isSigninUnavailable);
  }
  for (const badOptions of [
    { signInUrl: null, supabaseUrl },
    { signInUrl: 'http://caf-signin.example.test/sign-in', supabaseUrl },
    { signInUrl, supabaseUrl: 'http://localhost:54321' },
    { signInUrl, supabaseUrl: null },
  ]) {
    const refusedStarter = createSandboxSignInStarter({ ...badOptions, factory: h.factory });
    await assert.rejects(() => refusedStarter(signInStartRequest()), isSigninUnavailable);
  }
  assert.equal(h.creates.length, 0, 'nothing was started for refused requests');

  const plantedToken = 'planted-caf7-window-token-0009';
  const screen = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let signedIn = false;
  h.setAnswer((command, _args, sandbox) => {
    if (command === 'state') {
      if (signedIn) return { exitCode: 0, stdout: '{"ok":true,"signed_in":true}\n' };
      sandbox.files.set(SIGNIN_SCREENSHOT_PATH, screen);
      return { exitCode: 0, stdout: '{"ok":true,"signed_in":false}\n' };
    }
    if (command === 'token') {
      sandbox.files.set(SIGNIN_TOKEN_PATH, Buffer.from(plantedToken));
      return { exitCode: 0, stdout: '{"ok":true}\n' };
    }
    if (command === 'launch' || command === 'key' || command === 'click' || command === 'close') {
      return { exitCode: 0, stdout: '{"ok":true}\n' };
    }
    return { exitCode: 1, stdout: '{"ok":false,"error":"an unknown command"}\n' };
  });

  const handle = await starter(signInStartRequest());
  try {
    assert.equal(h.creates.length, 1);
    const created = h.creates[0];
    const sandbox = h.sandboxes[0];
    assert.equal(created.persistent, false, 'saved copies stay off through the F101 starter');
    assert.equal(created.timeout, CAF_SIGNIN_IDLE_MS);
    assert.equal(created.env, undefined, 'no stored value enters the sign-in sandbox');
    assert.equal(created.tags?.purpose, 'sign_in');
    const policy = created.networkPolicy as unknown as { allow: Record<string, unknown[]> };
    assert.deepEqual(Object.keys(policy.allow).sort(), [
      '*.leadconnectorhq.com',
      'caf-signin.example.test',
      'identitytoolkit.googleapis.com',
      'project.supabase.example',
      'securetoken.googleapis.com',
    ]);
    assert.equal(sandbox.commands[0].cmd, 'python3');
    assert.deepEqual(sandbox.commands[0].args, [SIGNIN_SANDBOX_DRIVER_PATH, 'launch', signInUrl]);

    // Vercel records a command's arguments, so a typed key crosses on stdin; no key is written to a file.
    await handle.sendKey(PLANTED_KEY);
    await handle.sendClick(120, 240);
    assert.deepEqual(sandbox.commands[1].args, [SIGNIN_SANDBOX_DRIVER_PATH, 'key']);
    assert.ok(sandbox.commands[1].stdin);
    assert.equal(await text(sandbox.commands[1].stdin), PLANTED_KEY);
    assert.deepEqual(sandbox.commands[2].args, [SIGNIN_SANDBOX_DRIVER_PATH, 'click', '120', '240']);
    assert.equal([...sandbox.files.values()].some((value) => value.toString('utf8').includes(PLANTED_KEY)), false);

    const open = await handle.poll();
    assert.equal(open.state, 'open');
    assert.equal(open.done, false);
    assert.equal(open.screenshot, `data:image/png;base64,${screen.toString('base64')}`);

    signedIn = true;
    const done = await handle.poll();
    assert.equal(done.state, 'done');
    assert.equal(done.done, true);
    assert.equal(done.screenshot, null, 'no screen picture is kept once signed in');
    assert.equal(await handle.takeToken(), plantedToken);
    assert.equal(await handle.takeToken(), null, 'the token is taken once');
    const recorded = JSON.stringify([
      sandbox.commands.map(({ cmd, args, cwd, env }) => ({ cmd, args, cwd, env })),
      sandbox.outputs,
    ]);
    assert.equal(recorded.includes(PLANTED_KEY), false, 'no command record holds a typed key');
    assert.equal(recorded.includes(plantedToken), false, 'no command record holds the token');

    await handle.close('done');
    await handle.close('done');
    assert.equal(sandbox.stopCalls, 1, 'the sandbox is destroyed once');
    assert.deepEqual(sandbox.commands[sandbox.commands.length - 1].args, [SIGNIN_SANDBOX_DRIVER_PATH, 'close']);
    await assert.rejects(
      () => handle.sendKey('a'),
      (error: unknown) => error instanceof CafRefusal && error.code === 'window_not_found' && error.status === 404,
    );
    await assert.rejects(
      () => handle.sendClick(1, 2),
      (error: unknown) => error instanceof CafRefusal && error.code === 'window_not_found' && error.status === 404,
    );
    assert.equal((await handle.poll()).state, 'closed');
  } finally {
    await handle.close('test');
  }
});

test('CF-7: a sandbox whose browser driver fails is refused with 503 and destroyed', async () => {
  const h = makeSignInSandboxFactory();
  const signInUrl = 'https://caf-signin.example.test/sign-in';
  const starter = createSandboxSignInStarter({
    signInUrl,
    supabaseUrl: 'https://project.supabase.example',
    factory: h.factory,
  });

  // A failed launch refuses the start and destroys the sandbox.
  h.setAnswer((command) =>
    command === 'launch'
      ? { exitCode: 1, stdout: '{"ok":false,"error":"the sandbox browser is not installed"}\n' }
      : { exitCode: 0, stdout: '{"ok":true}\n' },
  );
  await assert.rejects(() => starter(signInStartRequest()), isSigninUnavailable);
  assert.equal(h.sandboxes.length, 1);
  assert.equal(h.sandboxes[0].stopCalls, 1, 'the failed sandbox is destroyed');

  // A later driver answer with no JSON answer is refused without leaking its text.
  h.setAnswer((command) =>
    command === 'launch' ? { exitCode: 0, stdout: '{"ok":true}\n' } : { exitCode: 0, stdout: 'not json\n' },
  );
  const handle = await starter(signInStartRequest({ window_id: 'win_00000000000000c2' }));
  try {
    await assert.rejects(
      () => handle.poll(),
      (error: unknown) => isSigninUnavailable(error) && !String((error as Error).message).includes('not json'),
    );
  } finally {
    await handle.close('test');
  }
});

test('CF-7: a sandbox command that rejects is refused with 503', async () => {
  const h = makeSignInSandboxFactory();
  const starter = createSandboxSignInStarter({
    signInUrl: 'https://caf-signin.example.test/sign-in',
    supabaseUrl: 'https://project.supabase.example',
    factory: h.factory,
  });
  h.setAnswer((command) => {
    if (command === 'launch') return { exitCode: 0, stdout: '{"ok":true}\n' };
    throw new Error('transport lost');
  });
  const handle = await starter(signInStartRequest({ window_id: 'win_00000000000000c3' }));
  try {
    await assert.rejects(() => handle.sendKey('a'), isSigninUnavailable);
    await assert.rejects(() => handle.poll(), isSigninUnavailable);
  } finally {
    await handle.close('test');
  }
});

test('CF-7: production route factory registers the sandbox starter before the first deps build', async () => {
  assert.ok(routeFactorySource.includes('registerSignInWindowStarter('), 'the route factory registers a starter');
  assert.ok(
    routeFactorySource.indexOf('registerSignInWindowStarter(') < routeFactorySource.indexOf('new CafSignInManager('),
    'the starter is registered before the manager is built',
  );
  const host = globalThis as Record<PropertyKey, unknown>;
  host.WebSocket ??= class {}; // Node 20 has none and the Supabase client asks for one
  const previousDeps = host[CAF_LINK_DEPS_SLOT];
  const previousStarter = currentSignInWindowStarter();
  const envNames = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CAF_SIGNIN_URL'] as const;
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  delete host[CAF_LINK_DEPS_SLOT];
  registerSignInWindowStarter(null);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://project.supabase.example';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.CAF_SIGNIN_URL = 'https://caf-signin.example.test/sign-in';
  try {
    const deps = getCafLinkDeps();
    assert.ok(deps, 'deps were built from the admin env');
    const starter = currentSignInWindowStarter();
    assert.equal(typeof starter, 'function', 'the production starter fills the slot');
    assert.equal((deps.signIn as unknown as { starter: unknown }).starter, starter, 'the manager holds the production starter');
    assert.equal(getCafLinkDeps(), deps, 'the deps are cached for later requests');
  } finally {
    for (const name of envNames) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
    registerSignInWindowStarter(previousStarter);
    if (previousDeps === undefined) delete host[CAF_LINK_DEPS_SLOT];
    else host[CAF_LINK_DEPS_SLOT] = previousDeps;
  }
});

// ---------------------------------------------------------------------------
// ACCOUNT — the account behind the link: confirmed by Convert & Flow, kept by
// the engine as the company's one account, never another company's.
// ---------------------------------------------------------------------------

test('ACCOUNT the company gets the account Convert & Flow confirmed, and another account or company changes nothing', async () => {
  const h = makeHarness();
  assert.equal((await linkA(h)).state, 'linked');
  assert.equal(h.accounts.get(COMPANY_A)?.location_id, PLANTED_LOCATION);
  const vault = new Map(h.store.vault);
  const send = (company: 'A' | 'B', location_id: string) =>
    linkCompany(h, {
      company_id: company === 'A' ? COMPANY_A : COMPANY_B,
      box_id: company === 'A' ? 'box_a' : 'box_b',
      privateKey: company === 'A' ? h.keyA.privateKey : h.keyB.privateKey,
      values: { location_id, private_token: 'other-private', signin_token: 'other-signin' },
    });

  // Relinking to another account is refused before anything is stored.
  await assert.rejects(send('A', 'another-location'), (error: unknown) => error instanceof CafRefusal && error.code === 'caf_another_account');
  // Another company never gets this company's account.
  await assert.rejects(send('B', PLANTED_LOCATION), (error: unknown) => error instanceof CafRefusal && error.code === 'caf_account_taken');
  assert.deepEqual(h.store.vault, vault);
  assert.equal(h.accounts.has(COMPANY_B), false);
  assert.equal((await h.service.status(COMPANY_A)).state, 'linked');

  // Unlinked or broken, the campaigns' jobs wait with a plain line and the account stays theirs; the same account opens them again.
  for (const stop of [() => h.service.unlink(COMPANY_A), () => h.service.markDeadToken(COMPANY_A)]) {
    await stop();
    const gate = await h.service.browserJobGate(COMPANY_A);
    assert.equal(gate.allowed, false);
    assert.equal(gate.waiting_on, 'sign-in');
    await assert.rejects(send('A', 'another-location'), (error: unknown) => error instanceof CafRefusal && error.code === 'caf_another_account');
    await linkA(h);
    assert.equal((await h.service.browserJobGate(COMPANY_A)).allowed, true);
  }
});

test('ACCOUNT a link is saved only when Convert & Flow and the engine both answer yes', async (t) => {
  const asked: Array<{ url: string; headers: Headers; body: string | null }> = [];
  let caf: () => Response = () => Response.json({});
  let engine: () => Response = () => Response.json({ state: 'done' });
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit = {}) => {
    asked.push({ url: String(url), headers: new Headers(init.headers), body: (init.body as string) ?? null });
    return String(url).endsWith('/api/engine') ? engine() : caf();
  });
  const env = { APP_ADDRESS: 'https://studio.example.test', UFA_ENGINE_SECRET: 'engine-secret' };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const h = makeHarness();
  const service = createCafLinkService({ store: h.store, boxes: h.boxes, now: () => h.clock.now });
  const link = () => linkA({ ...h, service });
  const refused = async (code: string) => {
    await assert.rejects(link(), (error: unknown) => {
      assert.ok(error instanceof CafRefusal);
      assert.equal(error.code, code);
      assert.equal(error.message.includes(PLANTED_PRIVATE), false);
      return true;
    });
    assert.equal(h.store.vault.size, 0);
  };
  const said = (location: object) => () => Response.json({ location });
  const mine = { id: PLANTED_LOCATION, name: 'Example Company', domain: 'www.example.com', timezone: 'US/Eastern', email: 'not-kept@example.test' };

  for (const status of [401, 403, 404, 302]) {
    caf = () => new Response(null, { status });
    await refused('caf_account_not_confirmed');
  }
  caf = said({ ...mine, id: 'somebody-elses-location' });
  await refused('caf_account_not_confirmed');
  caf = () => new Response(null, { status: 500 });
  await refused('caf_not_answering');
  caf = () => {
    throw new Error('no network');
  };
  await refused('caf_not_answering');
  assert.equal(asked.some((call) => call.url.endsWith('/api/engine')), false, 'an account nobody confirmed never reaches the engine');

  caf = said(mine);
  engine = () => Response.json({ state: 'refused', message: 'One company has one account.' });
  await refused('caf_another_account');
  engine = () => new Response(null, { status: 500 });
  await refused('caf_link_unavailable');

  engine = () => Response.json({ state: 'done' });
  asked.length = 0;
  assert.equal((await link()).state, 'linked');
  assert.equal(h.store.vault.size, 3);
  assert.equal(asked[0].url, `https://services.leadconnectorhq.com/locations/${PLANTED_LOCATION}`);
  assert.equal(asked[0].headers.get('authorization'), `Bearer ${PLANTED_PRIVATE}`);
  assert.match(asked[0].headers.get('user-agent') ?? '', /^Mozilla/);
  assert.deepEqual(JSON.parse(asked[1].body ?? ''), {
    op: 'connect',
    company_id: COMPANY_A,
    account: { location_id: PLANTED_LOCATION, location_name: 'Example Company', domain: 'www.example.com', timezone: 'US/Eastern', currency: null },
  });
});

test('a box with the account id and key alone is linked, and a job is handed those two', async () => {
  const h = makeHarness();
  const view = await linkCompany(h, {
    company_id: COMPANY_A,
    box_id: 'box_a',
    privateKey: h.keyA.privateKey,
    values: { location_id: PLANTED_LOCATION, private_token: PLANTED_PRIVATE },
  });
  assert.equal(view.state, 'linked');
  seedJob(h.store, { id: JOB_A, company_id: COMPANY_A });
  const env = await h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A });
  assert.deepEqual(env, {
    [CAF_SKILL6_ENV_NAMES.caf_location_id]: PLANTED_LOCATION,
    [CAF_SKILL6_ENV_NAMES.caf_private_token]: PLANTED_PRIVATE,
  });
  await h.store.storeSignInToken(COMPANY_A, PLANTED_WINDOW_TOKEN);
  await h.store.storeValues(COMPANY_A, { location_id: PLANTED_LOCATION, private_token: PLANTED_PRIVATE });
  assert.equal((await h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A }))[CAF_SKILL6_ENV_NAMES.caf_signin_token], PLANTED_WINDOW_TOKEN);
  await h.store.storeValues(COMPANY_A, { location_id: 'another-account', private_token: PLANTED_PRIVATE });
  assert.equal(CAF_SKILL6_ENV_NAMES.caf_signin_token in (await h.service.handOverForJob({ job_id: JOB_A, company_id: COMPANY_A })), false);
});

test('the owner sends the sign-in before support turns the app on; the rest stays off, and an unpaired box is refused', async () => {
  const h = makeHarness();
  h.verifier.register('token_off_a', { company_id: COMPANY_A, owner_id: OWNER_A, role: 'owner', expires_at: iso(T0 + 3_600_000), app_on: false });
  const send = () =>
    call(h.handlers.POST, {
      method: 'POST',
      token: 'token_off_a',
      body: {
        action: 'link_from_box',
        owner_approved: true,
        request: signRequest(
          boxRequest({ box_id: 'box_a', company_id: COMPANY_A, values: { location_id: PLANTED_LOCATION, private_token: PLANTED_PRIVATE } }),
          h.keyA.privateKey,
        ),
      },
    });
  const sent = await send();
  assert.equal(sent.res.status, 201, sent.text);
  assert.equal(sent.json?.link.state, 'linked');
  assert.equal((await call(h.handlers.GET, { token: 'token_off_a' })).res.status, 404);
  assert.equal((await call(h.windowHandlers.POST, { method: 'POST', token: 'token_off_a', body: { action: 'start' } })).res.status, 404);
  // Freezing a company switches it off and unpairs its boxes.
  const box = (await h.boxes.getPairedBox('box_a'))!;
  h.boxes.getPairedBox = async () => ({ ...box, revoked_at: iso(T0) });
  const frozen = await send();
  assert.equal(frozen.res.status, 403, frozen.text);
  assert.equal(frozen.json?.refusal, 'link_box_not_paired');
});
