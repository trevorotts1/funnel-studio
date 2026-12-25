import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { pairingCodeHash } from '../../src/lib/auth/keys';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SESSION_COOKIE, encodeSessionCookie, type SessionClaims } from '../../src/lib/auth/session';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { createStore, StoreRefusal } from '../../src/lib/store';
import {
  ADMIN_ACCOUNTS_ENV,
  ADMIN_CONSOLE_PATH,
  NO_WINDOW_MESSAGE,
  SCREEN_MAX,
  SUPPORT_REASON_MAX,
  SUPPORT_WINDOW_MS,
  WHO_LOOKED_ROUTE,
  WINDOW_ENDED_MESSAGE,
  SupportRefusal,
  adminRefusal,
  authoriseAdminClaims,
  authoriseAdminToken,
  createMemoryOversightStore,
  createPairingCode,
  createCompany,
  freezeCompany,
  getSupportDeps,
  hasSecondSignInStep,
  isNamedAdminAccount,
  isoSeconds,
  makeAdminRoute,
  makeWhoLookedRoute,
  normalizeReason,
  normalizeScreen,
  openSupportWindow,
  parseAdminAccounts,
  readCompanyRowsAsSupport,
  setCompanyCaps,
  supportSessionForWindow,
  switchCompanyApp,
  whoLookedForCompany,
  windowIsOpen,
  windowStatus,
  type AdminClaims,
  type AdminVerifier,
  type MemoryOversightStore,
  type SupportCompanyRows,
  type SupportDeps,
  type SupportReader,
} from '../../src/lib/support';
import {
  WHO_LOOKED_PATH,
  WhoLooked,
  fetchWhoLooked,
  parseWhoLookedAnswer,
  type WhoLookedEntry,
} from '../../src/components/who-looked/WhoLooked';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const migration = readFileSync(join(repoRoot, 'supabase/migrations/0007_oversight.sql'), 'utf8');
const supportSource = readFileSync(join(webRoot, 'src/lib/support.ts'), 'utf8');
const adminPageSource = readFileSync(join(webRoot, 'src/app/admin/page.tsx'), 'utf8');
const adminConsoleSource = readFileSync(join(webRoot, 'src/app/admin/AdminConsole.tsx'), 'utf8');
const whoLookedSource = readFileSync(join(webRoot, 'src/components/who-looked/WhoLooked.tsx'), 'utf8');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const SUPPORT_A = 'd0000000-0000-4000-8000-000000000001';
const SUPPORT_B = 'd0000000-0000-4000-8000-000000000002';
const OUTSIDER = 'd0000000-0000-4000-8000-000000000003';
const OWNER_A = 'a0000000-0000-4000-8000-000000000001';
const OWNER_B = 'b0000000-0000-4000-8000-000000000001';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const TOKEN_ADMIN = 'tok_admin_aal2';
const TOKEN_ADMIN_B = 'tok_second_aal2';
const TOKEN_AAL1 = 'tok_admin_aal1';
const TOKEN_UNNAMED = 'tok_unnamed_aal2';
const TOKEN_OWNER_A = 'tok_owner_a';
const TOKEN_OWNER_B = 'tok_owner_b';
const TOKEN_MEMBER_A = 'tok_member_a';

const ACTOR_A: { account_id: string; aal: 'aal2' } = { account_id: SUPPORT_A, aal: 'aal2' };

class StandInAdminVerifier implements AdminVerifier {
  tokens = new Map<string, AdminClaims>();

  add(token: string, account_id: string, aal: string | null): void {
    this.tokens.set(token, { account_id, aal });
  }

  async verify(token: string): Promise<{ ok: true; claims: AdminClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims: { ...claims } } : { ok: false };
  }
}

class StandInCompanyVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  add(token: string, claims: SessionClaims): void {
    this.tokens.set(token, { ...claims });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims: { ...claims } } : { ok: false };
  }
}

class StandInReader {
  calls: Array<{ role: string; company_id: string; user_id: string }> = [];
  fail = false;

  async read(session: { role: string; companyId: string; userId: string }): Promise<SupportCompanyRows> {
    this.calls.push({ role: session.role, company_id: session.companyId, user_id: session.userId });
    if (this.fail) throw new Error('the rows could not be read');
    return {
      chats: [{ id: `chat_${session.companyId}`, company_id: session.companyId }],
      dashboards: [{ id: `dash_${session.companyId}`, company_id: session.companyId }],
      notes: [{ id: `note_${session.companyId}`, company_id: session.companyId }],
    };
  }
}

function makeHarness(over: { named?: string[] } = {}) {
  const store = createMemoryOversightStore();
  store.seedCompany({ company_id: COMPANY_A, company_name: 'Sample Bakery Co.', app_on: true });
  store.seedCompany({ company_id: COMPANY_B, company_name: 'Sample Roofing Co.' });
  const authStore = new MemoryAuthStore();
  const adminVerifier = new StandInAdminVerifier();
  const companyVerifier = new StandInCompanyVerifier();
  const readerStandIn = new StandInReader();
  const reader: SupportReader = (session) => readerStandIn.read(session);
  const clock = { now: T0 };
  const namedAccounts = over.named ?? [SUPPORT_A, SUPPORT_B];
  const deps: SupportDeps = {
    store,
    authStore,
    adminVerifier,
    companyVerifier,
    reader,
    namedAccounts,
    now: () => clock.now,
  };
  adminVerifier.add(TOKEN_ADMIN, SUPPORT_A, 'aal2');
  adminVerifier.add(TOKEN_ADMIN_B, SUPPORT_B, 'aal2');
  adminVerifier.add(TOKEN_AAL1, SUPPORT_A, 'aal1');
  adminVerifier.add(TOKEN_UNNAMED, OUTSIDER, 'aal2');
  companyVerifier.add(TOKEN_OWNER_A, {
    company_id: COMPANY_A,
    owner_id: OWNER_A,
    role: 'owner',
    expires_at: isoSeconds(T0 + 3_600_000),
    app_on: true,
  });
  companyVerifier.add(TOKEN_OWNER_B, {
    company_id: COMPANY_B,
    owner_id: OWNER_B,
    role: 'owner',
    expires_at: isoSeconds(T0 + 3_600_000),
    app_on: true,
  });
  companyVerifier.add(TOKEN_MEMBER_A, {
    company_id: COMPANY_A,
    owner_id: 'a0000000-0000-4000-8000-000000000002',
    role: 'member',
    expires_at: isoSeconds(T0 + 3_600_000),
    app_on: true,
  });
  return {
    store,
    authStore,
    adminVerifier,
    companyVerifier,
    readerStandIn,
    clock,
    deps,
    adminRoute: makeAdminRoute(() => deps),
    whoRoute: makeWhoLookedRoute(() => deps),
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

async function callAdmin(
  route: ReturnType<typeof makeAdminRoute>,
  method: 'GET' | 'POST',
  path: string,
  options: { token?: string; body?: unknown; query?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  // The console is a top page: its session is the first-party cookie, never the framed header.
  if (options.token) headers.cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: options.token })}`;
  let body: string | undefined;
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body ?? {});
  }
  const action = path.split('/').filter(Boolean);
  const request = new Request(`https://app.example.com/admin/actions/${path}${options.query ?? ''}`, {
    method,
    headers,
    body,
  });
  const res = await route[method](request, { params: Promise.resolve({ action }) });
  return { status: res.status, json: await readJson(res) };
}

async function callWhoLooked(
  route: ReturnType<typeof makeWhoLookedRoute>,
  token?: string,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = {};
  if (token) headers['x-ufa-session'] = token;
  const res = await route.GET(new Request('https://app.example.com/admin/who-looked', { method: 'GET', headers }));
  return { status: res.status, json: await readJson(res) };
}

function hasNoCompanyData(json: Record<string, unknown> | null): boolean {
  if (!json) return true;
  for (const key of ['companies', 'company', 'windows', 'window', 'log', 'rows', 'chats', 'dashboards', 'notes']) {
    if (key in json) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// F109-A1 — without an open window, support reads no company's rows
// ---------------------------------------------------------------------------

test('F109-A1: without an open window support reads no company rows, and an expired window stops by itself', async () => {
  const h = makeHarness();

  // No window exists at all: there is no support session and no read.
  assert.equal(supportSessionForWindow(null, ACTOR_A, T0), null);
  await assert.rejects(
    readCompanyRowsAsSupport(h.deps, { actor: ACTOR_A, window_id: 'no-such-window', screen: '/overview' }, T0),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'window_not_found',
  );
  assert.equal(h.readerStandIn.calls.length, 0, 'the reader was never called without a window');
  assert.equal(h.store.logs.length, 0, 'nothing was written to the log');

  // A window opened by another support account cannot be read.
  const openedForB = await openSupportWindow(
    h.deps,
    { actor: { account_id: SUPPORT_B, aal: 'aal2' }, company_id: COMPANY_A, reason: 'Check the copy' },
    T0,
  );
  await assert.rejects(
    readCompanyRowsAsSupport(h.deps, { actor: ACTOR_A, window_id: openedForB.window.id, screen: '/overview' }, T0 + 1000),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'window_not_found',
  );
  assert.equal(h.readerStandIn.calls.length, 0, 'another account\'s window does not open the rows');

  // An open window: the read goes through a read-only support session for that company only.
  const opened = await openSupportWindow(
    h.deps,
    { actor: ACTOR_A, company_id: COMPANY_A, reason: 'Check the page copy' },
    T0,
  );
  const read = await readCompanyRowsAsSupport(
    h.deps,
    { actor: ACTOR_A, window_id: opened.window.id, screen: '/overview' },
    T0 + 1000,
  );
  assert.equal(read.session.role, 'support', 'the support session is read only');
  assert.equal(read.session.companyId, COMPANY_A);
  assert.equal(read.rows.chats.length, 1);
  assert.equal(h.readerStandIn.calls.length, 1);
  assert.equal(h.readerStandIn.calls[0].company_id, COMPANY_A);

  // The route path agrees: the company comes from the open window, not the body.
  const viaRoute = await callAdmin(h.adminRoute, 'POST', `windows/${opened.window.id}/read`, {
    token: TOKEN_ADMIN,
    body: { screen: '/chats', company_id: COMPANY_B, window_id: openedForB.window.id },
  });
  assert.equal(viaRoute.status, 200);
  assert.equal(viaRoute.json?.company_id, COMPANY_A);
  assert.equal((viaRoute.json?.rows as { chats: Array<{ company_id: string }> }).chats[0].company_id, COMPANY_A);

  // At 60 minutes the window ends by itself: the same row refuses the read and the reader is not called.
  const afterExpiry = T0 + SUPPORT_WINDOW_MS;
  assert.equal(windowIsOpen(opened.window, afterExpiry), false);
  assert.equal(windowStatus(opened.window, afterExpiry), 'ended');
  assert.equal(supportSessionForWindow(opened.window, ACTOR_A, afterExpiry), null);
  const callsBefore = h.readerStandIn.calls.length;
  await assert.rejects(
    readCompanyRowsAsSupport(h.deps, { actor: ACTOR_A, window_id: opened.window.id, screen: '/brain' }, afterExpiry),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'window_ended' && error.message === WINDOW_ENDED_MESSAGE,
  );
  assert.equal(h.readerStandIn.calls.length, callsBefore, 'an expired window calls no reader');
  h.clock.now = afterExpiry;
  const refusedRoute = await callAdmin(h.adminRoute, 'POST', `windows/${opened.window.id}/read`, {
    token: TOKEN_ADMIN,
    body: { screen: '/brain' },
  });
  assert.equal(refusedRoute.status, 410);
  assert.equal(refusedRoute.json?.refusal, 'window_ended');
  assert.equal(hasNoCompanyData(refusedRoute.json), true, 'a refused read carries no company rows');

  // The database session hook stamps support only from an open window (F109-A1).
  assert.ok(migration.includes('from public.support_windows w'));
  assert.ok(migration.includes('w.started_at <= now()'));
  assert.ok(migration.includes('w.expires_at > now()'));
  assert.ok(migration.includes("v_company_role := 'support';"));
  assert.ok(supportSource.includes(NO_WINDOW_MESSAGE));
});

// ---------------------------------------------------------------------------
// F109-A2 — a window needs a reason, ends by itself at 60 minutes, read only
// ---------------------------------------------------------------------------

test('F109-A2: a window needs a reason, ends by itself at exactly 60 minutes, and is read only', async () => {
  const h = makeHarness();

  // No reason: missing, empty, blank, too long.
  for (const reason of [undefined, null, '', '   ', '\n\t ', 'x'.repeat(SUPPORT_REASON_MAX + 1)]) {
    await assert.rejects(
      openSupportWindow(h.deps, { actor: ACTOR_A, company_id: COMPANY_A, reason }, T0),
      (error: unknown) => error instanceof SupportRefusal && error.refusal === 'reason_required',
      `reason ${JSON.stringify(reason)} is refused`,
    );
  }
  assert.equal(h.store.windows.length, 0, 'a refused window is not stored');
  assert.equal(h.store.logs.length, 0, 'a refused window is not logged');

  assert.equal(normalizeReason('  Check\n the copy  '), 'Check the copy');
  assert.equal(normalizeReason(''), null);
  assert.equal(normalizeScreen(' /overview '), '/overview');
  assert.equal(normalizeScreen('x'.repeat(SCREEN_MAX + 1)), null);
  assert.equal(normalizeScreen('has spaces'), null);

  // A good window: exactly 60 minutes, logged as opened.
  const opened = await openSupportWindow(
    h.deps,
    { actor: ACTOR_A, company_id: COMPANY_A, reason: 'Check the page copy' },
    T0,
  );
  assert.equal(opened.reused, false);
  assert.equal(opened.window.started_at, isoSeconds(T0));
  assert.equal(opened.window.expires_at, isoSeconds(T0 + SUPPORT_WINDOW_MS));
  assert.equal(Date.parse(opened.window.expires_at) - Date.parse(opened.window.started_at), 60 * 60 * 1000);
  assert.equal(opened.window.reason, 'Check the page copy');
  assert.equal(opened.window.support_account, SUPPORT_A);
  assert.equal(h.store.windows.length, 1);
  assert.equal(h.store.logs.filter((row) => row.action === 'window_opened').length, 1);

  // Opening again while open reuses the same window and adds no second log line.
  const again = await openSupportWindow(
    h.deps,
    { actor: ACTOR_A, company_id: COMPANY_A, reason: 'Another reason' },
    T0 + 1000,
  );
  assert.equal(again.reused, true);
  assert.equal(again.window.id, opened.window.id);
  assert.equal(h.store.windows.length, 1);
  assert.equal(h.store.logs.length, 1);

  // One millisecond before the hour the window is open; at the hour it has ended.
  assert.equal(windowIsOpen(opened.window, T0 + SUPPORT_WINDOW_MS - 1), true);
  assert.equal(windowIsOpen(opened.window, T0 + SUPPORT_WINDOW_MS), false);
  const inTime = await readCompanyRowsAsSupport(
    h.deps,
    { actor: ACTOR_A, window_id: opened.window.id, screen: '/chats' },
    T0 + SUPPORT_WINDOW_MS - 1,
  );
  assert.equal(inTime.screen, '/chats');
  await assert.rejects(
    readCompanyRowsAsSupport(h.deps, { actor: ACTOR_A, window_id: opened.window.id, screen: '/chats' }, T0 + SUPPORT_WINDOW_MS),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'window_ended',
  );
  // The window row was never updated to end it: expiry is a fact of the clock.
  assert.equal(h.store.windows.length, 1);
  assert.equal(h.store.windows[0].expires_at, isoSeconds(T0 + SUPPORT_WINDOW_MS));

  // After it ends, a fresh reason opens a fresh 60-minute window and a new log line.
  const second = await openSupportWindow(
    h.deps,
    { actor: ACTOR_A, company_id: COMPANY_A, reason: 'Second look' },
    T0 + SUPPORT_WINDOW_MS,
  );
  assert.equal(second.reused, false);
  assert.notEqual(second.window.id, opened.window.id);
  assert.equal(second.window.started_at, isoSeconds(T0 + SUPPORT_WINDOW_MS));
  assert.equal(second.window.expires_at, isoSeconds(T0 + 2 * SUPPORT_WINDOW_MS));
  assert.equal(h.store.logs.filter((row) => row.action === 'window_opened').length, 2);

  // Read only: the support session cannot write through F94's store.
  const session = supportSessionForWindow(opened.window, ACTOR_A, T0 + 1000);
  assert.ok(session);
  assert.equal(session?.role, 'support');
  const trapClient = {
    from: () => {
      throw new Error('no write may reach the database from a support session');
    },
  } as unknown as SupabaseClient;
  const supportStore = createStore(trapClient, session!);
  await assert.rejects(
    supportStore.createChat({ title: 'Support write' }),
    (error: unknown) => error instanceof StoreRefusal && /support sessions are read-only/.test(error.message),
  );
  await assert.rejects(
    supportStore.updateNote('10000008-1111-4000-8000-000000000001', { text: 'Support write' }),
    (error: unknown) => error instanceof StoreRefusal && /support sessions are read-only/.test(error.message),
  );
  await assert.rejects(
    supportStore.deleteDashboard('10000007-1111-4000-8000-000000000001'),
    (error: unknown) => error instanceof StoreRefusal && /support sessions are read-only/.test(error.message),
  );

  // The database fixes the same rules: exactly 60 minutes, select only.
  assert.ok(migration.includes("check (expires_at = started_at + interval '60 minutes')"));
  assert.ok(migration.includes('revoke insert, update, delete, truncate on public.support_windows, public.access_log, public.secret_reads from authenticated, worker;'));
});

// ---------------------------------------------------------------------------
// F109-A3 — every window is in the log and in "Who looked"; the log is append only
// ---------------------------------------------------------------------------

test('F109-A3: every window is in the log and in the owner\'s Who looked; the log cannot be changed or deleted', async () => {
  const h = makeHarness();
  const opened = await openSupportWindow(
    h.deps,
    { actor: ACTOR_A, company_id: COMPANY_A, reason: 'Check the page copy' },
    T0,
  );
  await readCompanyRowsAsSupport(h.deps, { actor: ACTOR_A, window_id: opened.window.id, screen: '/chats' }, T0 + 1000);
  await readCompanyRowsAsSupport(h.deps, { actor: ACTOR_A, window_id: opened.window.id, screen: '/brain' }, T0 + 2000);
  // A second company gets its own window and must never show in company A's list.
  const openedB = await openSupportWindow(
    h.deps,
    { actor: { account_id: SUPPORT_B, aal: 'aal2' }, company_id: COMPANY_B, reason: 'Billing question' },
    T0 + 3000,
  );

  // Every window is in the log.
  const log = await h.store.listLog();
  const windowLogs = log.filter((row) => row.action === 'window_opened');
  assert.equal(windowLogs.length, 2);
  assert.deepEqual(new Set(windowLogs.map((row) => row.window_id)), new Set([opened.window.id, openedB.window.id]));
  const screensLogged = log.filter((row) => row.action === 'screen_viewed').map((row) => row.screen);
  assert.deepEqual(screensLogged.sort(), ['/brain', '/chats']);

  // Who looked shows who, why, when and which screens, for that company only.
  const whoA = await whoLookedForCompany(h.store, COMPANY_A, T0 + 4000);
  assert.equal(whoA.length, 1);
  assert.equal(whoA[0].window_id, opened.window.id);
  assert.equal(whoA[0].who, SUPPORT_A);
  assert.equal(whoA[0].why, 'Check the page copy');
  assert.equal(whoA[0].started_at, isoSeconds(T0));
  assert.equal(whoA[0].expires_at, isoSeconds(T0 + SUPPORT_WINDOW_MS));
  assert.equal(whoA[0].status, 'open');
  assert.deepEqual(whoA[0].screens, ['/chats', '/brain']);
  assert.equal((await whoLookedForCompany(h.store, COMPANY_A, T0 + SUPPORT_WINDOW_MS))[0].status, 'ended');

  const whoB = await whoLookedForCompany(h.store, COMPANY_B, T0 + 4000);
  assert.equal(whoB.length, 1);
  assert.equal(whoB[0].window_id, openedB.window.id);
  assert.equal(whoB[0].why, 'Billing question');

  // The owner's route: company comes from the session; only owner sees it.
  const ownerA = await callWhoLooked(h.whoRoute, TOKEN_OWNER_A);
  assert.equal(ownerA.status, 200);
  const ownerAWindows = ownerA.json?.windows as WhoLookedEntry[];
  assert.equal(ownerAWindows.length, 1);
  assert.equal(ownerAWindows[0].window_id, opened.window.id);
  assert.equal(JSON.stringify(ownerA.json).includes(openedB.window.id), false, 'company A never sees company B');
  assert.equal(JSON.stringify(ownerA.json).includes('Billing question'), false);

  const ownerB = await callWhoLooked(h.whoRoute, TOKEN_OWNER_B);
  assert.equal(ownerB.status, 200);
  assert.equal((ownerB.json?.windows as WhoLookedEntry[])[0].window_id, openedB.window.id);

  const member = await callWhoLooked(h.whoRoute, TOKEN_MEMBER_A);
  assert.equal(member.status, 403);
  assert.equal(member.json?.refusal, 'owner_only');
  assert.equal(hasNoCompanyData(member.json), true);
  assert.equal((await callWhoLooked(h.whoRoute)).status, 401);
  h.companyVerifier.add(TOKEN_MEMBER_A, { ...h.companyVerifier.tokens.get(TOKEN_OWNER_A)!, app_on: false });
  assert.equal((await callWhoLooked(h.whoRoute, TOKEN_MEMBER_A)).status, 404, 'a frozen company\'s live session is refused');
  assert.equal((await callWhoLooked(h.whoRoute, 'not-a-token')).status, 401);

  // The admin sees the same log.
  const adminLog = await callAdmin(h.adminRoute, 'GET', 'log', { token: TOKEN_ADMIN });
  assert.equal(adminLog.status, 200);
  assert.ok((adminLog.json?.log as unknown[]).length >= 4, 'two windows and two screens are in the log');
  const filtered = await callAdmin(h.adminRoute, 'GET', 'log', { token: TOKEN_ADMIN, query: `?company_id=${COMPANY_A}` });
  assert.equal(filtered.status, 200);
  const filteredRows = filtered.json?.log as Array<{ company_id: string; action: string }>;
  assert.ok(filteredRows.length >= 3);
  assert.ok(filteredRows.every((row) => row.company_id === COMPANY_A));

  // Append only: the app has no way to change or delete a log line.
  assert.equal(typeof (h.adminRoute as Record<string, unknown>).DELETE, 'undefined');
  assert.equal(typeof (h.adminRoute as Record<string, unknown>).PATCH, 'undefined');
  assert.equal(typeof (h.adminRoute as Record<string, unknown>).PUT, 'undefined');
  for (const name of ['updateLog', 'deleteLog', 'updateWindow', 'deleteWindow', 'updateAccessLog', 'deleteAccessLog']) {
    assert.equal(name in h.store, false, `the store has no ${name}`);
  }
  assert.ok(migration.includes('create or replace function public.app_oversight_append_only()'));
  assert.ok(migration.includes("raise exception 'the access log cannot be changed or deleted'"));
  assert.ok(migration.includes('array[\'support_windows\', \'access_log\', \'secret_reads\']'));
  assert.ok(migration.includes('before update or delete on public.%I for each row'));
  assert.ok(migration.includes('before truncate on public.%I for each statement'));
  assert.equal(/grant\s+[^;]*(update|delete)[^;]*on public\.(support_windows|access_log|secret_reads)[^;]*to authenticated/i.test(migration), false);
  assert.ok(migration.includes('revoke insert, update, delete, truncate on public.support_windows, public.access_log, public.secret_reads from authenticated, worker;'));
  assert.ok(migration.includes('grant select on public.support_windows, public.access_log, public.secret_reads to authenticated, worker;'));

  // Only GET and POST routes exist; the admin route module exports no change/delete method.
  const adminRouteMod = (await import(
    pathToFileURL(join(webRoot, 'src/app/admin/actions/[...action]/route.ts')).href
  )) as Record<string, unknown>;
  assert.equal(typeof adminRouteMod.GET, 'function');
  assert.equal(typeof adminRouteMod.POST, 'function');
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    assert.equal(typeof adminRouteMod[method], 'undefined', `the admin route exports no ${method}`);
  }
  const whoRouteMod = (await import(
    pathToFileURL(join(webRoot, 'src/app/admin/who-looked/route.ts')).href
  )) as Record<string, unknown>;
  assert.equal(typeof whoRouteMod.GET, 'function');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(typeof whoRouteMod[method], 'undefined', `the who-looked route exports no ${method}`);
  }
});

// ---------------------------------------------------------------------------
// F109-A4 — freezing destroys secrets, stops jobs and sign-ins, deletes no campaign
// ---------------------------------------------------------------------------

test('F109-A4: freezing a company destroys its stored secrets, stops its jobs and sign-ins, and deletes no campaign record', async () => {
  const h = makeHarness();
  const store: MemoryOversightStore = h.store;

  // Company A: live app, three active jobs and one finished, a paired box, an
  // unused pairing code, two stored secrets and two campaign records.
  store.jobs.push(
    { job_id: 'j1', company_id: COMPANY_A, state: 'queued', waiting_on: null, lease_expires_at: null, stop_requested: false, reason: null, updated_at: isoSeconds(T0) },
    { job_id: 'j2', company_id: COMPANY_A, state: 'running', waiting_on: null, lease_expires_at: isoSeconds(T0 + 60_000), stop_requested: false, reason: null, updated_at: isoSeconds(T0) },
    { job_id: 'j3', company_id: COMPANY_A, state: 'waiting', waiting_on: 'owner', lease_expires_at: null, stop_requested: false, reason: 'waiting on you', updated_at: isoSeconds(T0) },
    { job_id: 'j4', company_id: COMPANY_A, state: 'done', waiting_on: null, lease_expires_at: null, stop_requested: false, reason: null, updated_at: isoSeconds(T0) },
  );
  store.boxes.push(
    { id: 'box_a1', company_id: COMPANY_A, revoked_at: null },
    { id: 'box_a2', company_id: COMPANY_A, revoked_at: isoSeconds(T0 - 1000) },
  );
  store.codes.push(
    { code_hash: 'hash_a1', company_id: COMPANY_A, used_at: null },
    { code_hash: 'hash_a2', company_id: COMPANY_A, used_at: isoSeconds(T0 - 2000) },
  );
  store.secrets.push(
    { company_id: COMPANY_A, name: `company:${COMPANY_A}:caf_token` },
    { company_id: COMPANY_A, name: `company:${COMPANY_A}:model_key` },
  );
  store.campaigns.push(
    { company_id: COMPANY_A, run_id: 'run-a-1' },
    { company_id: COMPANY_A, run_id: 'run-a-2' },
  );
  // Company B is untouched by A's freeze.
  store.jobs.push({ job_id: 'jb1', company_id: COMPANY_B, state: 'queued', waiting_on: null, lease_expires_at: null, stop_requested: false, reason: null, updated_at: isoSeconds(T0) });
  store.boxes.push({ id: 'box_b1', company_id: COMPANY_B, revoked_at: null });
  store.secrets.push({ company_id: COMPANY_B, name: `company:${COMPANY_B}:caf_token` });
  store.campaigns.push({ company_id: COMPANY_B, run_id: 'run-b-1' });

  // Only a named account with the second sign-in step may freeze.
  const at = T0 + 5000;
  await assert.rejects(
    freezeCompany(h.deps, { actor: { account_id: SUPPORT_A, aal: 'aal1' } as unknown as typeof ACTOR_A, company_id: COMPANY_A }, at),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'second_step_required',
  );
  await assert.rejects(
    freezeCompany(h.deps, { actor: { account_id: OUTSIDER, aal: 'aal2' }, company_id: COMPANY_A }, at),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'not_named_account',
  );
  assert.equal((await store.getCompany(COMPANY_A))?.frozen_at, null, 'refused freezes change nothing');

  // Freeze through the admin route.
  h.clock.now = at;
  const frozen = await callAdmin(h.adminRoute, 'POST', `companies/${COMPANY_A}/freeze`, { token: TOKEN_ADMIN, body: {} });
  assert.equal(frozen.status, 200);
  const result = frozen.json?.result as Record<string, unknown>;
  assert.equal(result.secrets_destroyed, 2);
  assert.equal(result.jobs_stopped, 3);
  assert.equal(result.boxes_revoked, 1);
  assert.equal(result.pairing_codes_closed, 1);
  assert.equal(result.campaigns_deleted, 0);

  // Company A: frozen, app off, secrets destroyed, jobs stopped, sign-ins closed, campaigns kept.
  const companyA = await store.getCompany(COMPANY_A);
  assert.equal(companyA?.app_on, false);
  assert.equal(companyA?.frozen_at, isoSeconds(at));
  assert.equal(store.secrets.some((secret) => secret.company_id === COMPANY_A), false, 'every stored secret of A is destroyed');
  assert.equal(store.secrets.some((secret) => secret.company_id === COMPANY_B), true, 'B\'s secret is untouched');

  const jobsA = store.jobs.filter((job) => job.company_id === COMPANY_A);
  for (const id of ['j1', 'j2', 'j3']) {
    const job = jobsA.find((row) => row.job_id === id);
    assert.equal(job?.state, 'stopped', `${id} is stopped`);
    assert.equal(job?.stop_requested, true);
    assert.equal(job?.reason, 'company frozen');
    assert.equal(job?.waiting_on, null);
    assert.equal(job?.lease_expires_at, null);
  }
  assert.equal(jobsA.find((job) => job.job_id === 'j4')?.state, 'done', 'a finished job stays finished');
  assert.equal(store.jobs.find((job) => job.job_id === 'jb1')?.state, 'queued', 'B\'s job is untouched');

  const boxesA = store.boxes.filter((box) => box.company_id === COMPANY_A);
  assert.equal(boxesA.find((box) => box.id === 'box_a1')?.revoked_at, isoSeconds(at), 'the active box is revoked');
  assert.equal(boxesA.find((box) => box.id === 'box_a2')?.revoked_at, isoSeconds(T0 - 1000), 'an old revocation time is kept');
  assert.equal(store.boxes.find((box) => box.id === 'box_b1')?.revoked_at, null);

  const codesA = store.codes.filter((code) => code.company_id === COMPANY_A);
  assert.equal(codesA.find((code) => code.code_hash === 'hash_a1')?.used_at, isoSeconds(at));
  assert.equal(codesA.find((code) => code.code_hash === 'hash_a2')?.used_at, isoSeconds(T0 - 2000));

  // No campaign record is deleted, for A or for B.
  assert.deepEqual(
    store.campaigns.filter((row) => row.company_id === COMPANY_A).map((row) => row.run_id).sort(),
    ['run-a-1', 'run-a-2'],
  );
  assert.deepEqual(
    store.campaigns.filter((row) => row.company_id === COMPANY_B).map((row) => row.run_id),
    ['run-b-1'],
  );

  // The freeze is in the log; no secret value or name appears in it.
  const log = await store.listLog({ companyId: COMPANY_A });
  const freezeRows = log.filter((row) => row.action === 'freeze');
  assert.equal(freezeRows.length, 1);
  assert.equal(freezeRows[0].actor_kind, 'admin');
  assert.equal(freezeRows[0].actor_id, SUPPORT_A);
  assert.equal(freezeRows[0].detail.campaigns_deleted, 0);
  assert.equal(JSON.stringify(freezeRows[0]).includes('caf_token'), false);
  assert.equal(JSON.stringify(freezeRows[0]).includes('model_key'), false);

  // Freezing again is safe: nothing more is destroyed and no second log line is written.
  const again = await freezeCompany(h.deps, { actor: ACTOR_A, company_id: COMPANY_A }, at + 1000);
  assert.equal(again.already_frozen, true);
  assert.equal(again.jobs_stopped, 0);
  assert.equal((await store.listLog({ companyId: COMPANY_A })).filter((row) => row.action === 'freeze').length, 1);

  // A frozen company cannot be switched on, paired or looked at.
  const switchOn = await callAdmin(h.adminRoute, 'POST', `companies/${COMPANY_A}/app`, { token: TOKEN_ADMIN, body: { app_on: true } });
  assert.equal(switchOn.status, 409);
  assert.equal(switchOn.json?.refusal, 'company_frozen');
  const pair = await callAdmin(h.adminRoute, 'POST', 'pairing-codes', { token: TOKEN_ADMIN, body: { company_id: COMPANY_A, owner_email: 'owner_a@example.test' } });
  assert.equal(h.authStore.memberships.length, 0, 'a frozen company gets no owner seat');
  assert.equal(pair.status, 409);
  assert.equal(pair.json?.refusal, 'company_frozen');
  await assert.rejects(
    openSupportWindow(h.deps, { actor: ACTOR_A, company_id: COMPANY_A, reason: 'Look after freeze' }, at + 2000),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'company_frozen',
  );
  assert.equal(store.windows.length, 0);

  // The database does the same: one function, campaign tables never touched,
  // frozen companies get no sign-in claim.
  assert.ok(migration.includes('create or replace function public.app_freeze_company('));
  assert.ok(migration.includes('set app_on = false,'));
  assert.ok(migration.includes("set state = 'stopped',"));
  assert.ok(migration.includes("reason = 'company frozen'"));
  assert.ok(migration.includes('update public.paired_boxes'));
  assert.ok(migration.includes('update public.pairing_codes'));
  assert.ok(migration.includes('delete from vault.secrets'));
  assert.ok(migration.includes("'campaigns_deleted', 0"));
  assert.equal(/delete\s+from\s+public\./i.test(migration), false, 'no app table row is deleted by the freeze');
  assert.ok(migration.includes("select 1 from public.companies c"));
  assert.ok(migration.includes('c.frozen_at is not null'));
  // Frozen companies fail closed at the row rules too: no session or worker reads or writes.
  assert.ok(migration.includes('create or replace function public.app_company_is_frozen(p_company_id uuid)'));
  assert.ok(migration.includes('create or replace function public.app_company_id()'));
  assert.ok(migration.includes('create or replace function public.worker_company_id()'));
  assert.ok(migration.includes('if v_company is null or public.app_company_is_frozen(v_company) then'));
  assert.ok(migration.includes('not public.app_company_is_frozen(w.company_id)'));
  assert.ok(migration.includes('revoke all on function public.app_freeze_company(uuid, text) from public;'));
  assert.ok(migration.includes('grant execute on function public.app_freeze_company(uuid, text) to service_role'));
  assert.ok(migration.includes("order by w.started_at desc"));
});

// ---------------------------------------------------------------------------
// F109-A5 — the admin console is for named BlackCEO accounts with the second step
// ---------------------------------------------------------------------------

test('F109-A5: the admin console is reachable only by named BlackCEO accounts with the second sign-in step', async () => {
  const ids = `${SUPPORT_A}, ${SUPPORT_B},,not an id,${SUPPORT_A}`;
  assert.deepEqual(parseAdminAccounts(ids), [SUPPORT_A, SUPPORT_B]);
  assert.deepEqual(parseAdminAccounts(''), []);
  assert.deepEqual(parseAdminAccounts(undefined), []);
  assert.equal(ADMIN_ACCOUNTS_ENV, 'BLACKCEO_SUPPORT_ACCOUNTS');

  assert.equal(isNamedAdminAccount(SUPPORT_A, [SUPPORT_A]), true);
  assert.equal(isNamedAdminAccount(OUTSIDER, [SUPPORT_A]), false);
  assert.equal(isNamedAdminAccount(null, [SUPPORT_A]), false);
  assert.equal(hasSecondSignInStep({ aal: 'aal2' }), true);
  assert.equal(hasSecondSignInStep({ aal: 'aal1' }), false);
  assert.equal(hasSecondSignInStep(null), false);

  assert.equal(adminRefusal({ account_id: SUPPORT_A, aal: 'aal2' }, [SUPPORT_A]), null);
  assert.equal(adminRefusal({ account_id: SUPPORT_A, aal: 'aal1' }, [SUPPORT_A]), 'second_step_required');
  assert.equal(adminRefusal({ account_id: OUTSIDER, aal: 'aal2' }, [SUPPORT_A]), 'not_named_account');
  assert.equal(adminRefusal(null, [SUPPORT_A]), 'invalid_session');
  assert.equal(adminRefusal({ account_id: SUPPORT_A, aal: 'aal2' }, []), 'not_named_account', 'no named accounts means nobody');

  const ok = authoriseAdminClaims({ account_id: SUPPORT_A, aal: 'aal2' }, [SUPPORT_A]);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.actor, { account_id: SUPPORT_A, aal: 'aal2' });

  const h = makeHarness();

  // Every admin endpoint refuses no session, a bad session, an unnamed account
  // and a named account without the second step; no answer carries company data.
  const attempts: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
    { method: 'GET', path: 'companies' },
    { method: 'GET', path: 'log' },
    { method: 'GET', path: 'windows' },
    { method: 'POST', path: 'companies', body: { company_name: 'Probe Co' } },
    { method: 'POST', path: 'pairing-codes', body: { company_id: COMPANY_A, owner_email: 'owner_a@example.test' } },
    { method: 'POST', path: `companies/${COMPANY_A}/app`, body: { app_on: false } },
    { method: 'POST', path: `companies/${COMPANY_A}/freeze`, body: {} },
    { method: 'POST', path: `companies/${COMPANY_A}/caps`, body: { jobs: 1 } },
    { method: 'POST', path: 'windows', body: { company_id: COMPANY_A, reason: 'Probe' } },
  ];
  for (const attempt of attempts) {
    const anonymous = await callAdmin(h.adminRoute, attempt.method, attempt.path, { body: attempt.body });
    assert.equal(anonymous.status, 401, `${attempt.method} ${attempt.path} refuses no session`);
    assert.equal(anonymous.json?.refusal, 'no_session');
    assert.equal(hasNoCompanyData(anonymous.json), true);

    const bogus = await callAdmin(h.adminRoute, attempt.method, attempt.path, { token: 'not-a-session', body: attempt.body });
    assert.equal(bogus.status, 401, `${attempt.method} ${attempt.path} refuses a bad session`);
    assert.equal(bogus.json?.refusal, 'invalid_session');
    assert.equal(hasNoCompanyData(bogus.json), true);

    const unnamed = await callAdmin(h.adminRoute, attempt.method, attempt.path, { token: TOKEN_UNNAMED, body: attempt.body });
    assert.equal(unnamed.status, 403, `${attempt.method} ${attempt.path} refuses an unnamed account`);
    assert.equal(unnamed.json?.refusal, 'not_named_account');
    assert.equal(hasNoCompanyData(unnamed.json), true);

    const oneStep = await callAdmin(h.adminRoute, attempt.method, attempt.path, { token: TOKEN_AAL1, body: attempt.body });
    assert.equal(oneStep.status, 403, `${attempt.method} ${attempt.path} refuses a session without the second step`);
    assert.equal(oneStep.json?.refusal, 'second_step_required');
    assert.equal(hasNoCompanyData(oneStep.json), true);
  }
  assert.equal(h.store.windows.length, 0, 'no refused request opened a window');
  assert.equal(h.store.logs.length, 0, 'no refused request wrote to the log');

  // A named account with the second step reaches the console.
  const companies = await callAdmin(h.adminRoute, 'GET', 'companies', { token: TOKEN_ADMIN });
  assert.equal(companies.status, 200);
  assert.equal((companies.json?.companies as unknown[]).length, 2);
  const me = await callAdmin(h.adminRoute, 'GET', 'me', { token: TOKEN_ADMIN });
  assert.equal(me.status, 200);
  assert.equal(me.json?.account_id, SUPPORT_A);
  assert.equal(me.json?.second_step, true);

  // Missing server settings answer 503; no console without them.
  const unavailable = makeAdminRoute(() => null);
  const down = await callAdmin(unavailable, 'GET', 'companies', { token: TOKEN_ADMIN });
  assert.equal(down.status, 503);
  assert.equal(down.json?.refusal, 'unavailable');

  // authoriseAdminToken is the page's own gate: same three answers.
  const verifier = h.adminVerifier;
  assert.equal((await authoriseAdminToken(null, { adminVerifier: verifier, namedAccounts: [SUPPORT_A] })).ok, false);
  const pageDenied = await authoriseAdminToken(TOKEN_AAL1, { adminVerifier: verifier, namedAccounts: [SUPPORT_A] });
  assert.equal(pageDenied.ok, false);
  if (!pageDenied.ok) assert.equal(pageDenied.refusal, 'second_step_required');
  const pageAllowed = await authoriseAdminToken(TOKEN_ADMIN, { adminVerifier: verifier, namedAccounts: [SUPPORT_A] });
  assert.equal(pageAllowed.ok, true);

  // The page and routes really use the gate.
  assert.ok(adminPageSource.includes('authoriseAdminToken('));
  assert.ok(adminPageSource.includes('getSupportDeps()'));
  assert.ok(adminPageSource.includes('Not found'));
  assert.equal(adminPageSource.includes('AdminConsole'), true);
  assert.ok(adminConsoleSource.includes("const API = '/admin/actions';"));
  assert.equal(/method:\s*'(DELETE|PATCH|PUT)'/.test(adminConsoleSource), false, 'the console only reads and posts');
  assert.ok(supportSource.includes('createSupabaseAdminVerifier'));
  assert.ok(supportSource.includes('claims.aal'));
  assert.ok(supportSource.includes("=== 'aal2'"));
  assert.ok(supportSource.includes('BLACKCEO_SUPPORT_ACCOUNTS'));
  assert.ok(migration.includes('revoke all on function public.app_open_support_window(uuid, uuid, text, text, timestamptz, timestamptz) from public;'));
});

// ---------------------------------------------------------------------------
// The rest of the admin console: make a company, pairing code, switch, caps
// ---------------------------------------------------------------------------

test('admin console: make a company, make a pairing code, switch the app, set caps, and see the log', async () => {
  const h = makeHarness();

  // Make a company.
  const made = await callAdmin(h.adminRoute, 'POST', 'companies', { token: TOKEN_ADMIN, body: { company_name: '  Sample   Bakery Co. ' } });
  assert.equal(made.status, 201);
  const company = made.json?.company as { company_id: string; company_name: string; app_on: boolean; frozen_at: string | null; daily_jobs_cap: number | null };
  assert.equal(company.company_name, 'Sample Bakery Co.');
  assert.equal(company.app_on, false);
  assert.equal(company.frozen_at, null);
  assert.equal(company.daily_jobs_cap, null);
  assert.match(company.company_id, /^[0-9a-f-]{36}$/);
  assert.equal((await h.store.getCompany(company.company_id))?.company_name, 'Sample Bakery Co.');
  const badName = await callAdmin(h.adminRoute, 'POST', 'companies', { token: TOKEN_ADMIN, body: { company_name: '   ' } });
  assert.equal(badName.status, 400);

  // Make a pairing code: the code is shown once, only its hash is kept.
  const pair = await callAdmin(h.adminRoute, 'POST', 'pairing-codes', {
    token: TOKEN_ADMIN,
    body: { company_id: company.company_id, owner_email: 'owner_a@example.test' },
  });
  assert.equal(pair.status, 201);
  const code = String(pair.json?.code);
  assert.ok(code.length >= 8);
  assert.equal(pair.json?.expires_at, isoSeconds(T0 + 10 * 60 * 1000));
  assert.equal(h.authStore.codes.length, 1);
  assert.equal(h.authStore.codes[0].company_id, company.company_id);
  assert.equal(h.authStore.codes[0].created_by, SUPPORT_A);
  assert.equal(h.authStore.codes[0].code_hash, pairingCodeHash(code), 'only the hash is stored');
  assert.notEqual(h.authStore.codes[0].code_hash, code);
  assert.equal(h.authStore.codes[0].expires_at, isoSeconds(T0 + 10 * 60 * 1000));
  assert.equal((await h.store.listLog()).some((row) => row.action === 'pairing_code_made'), true);
  assert.equal(JSON.stringify(await h.store.listLog()).includes('owner_a@example.test'), false, 'the owner email is never written to the log');
  assert.equal(JSON.stringify(await h.store.listLog()).includes(code), false, 'the code is never written to the log');

  // Not before the box's campaigns are moved in (Design 7).
  const early = await callAdmin(h.adminRoute, 'POST', `companies/${company.company_id}/app`, { token: TOKEN_ADMIN, body: { app_on: true } });
  assert.deepEqual([early.status, early.json?.refusal], [409, 'campaigns_not_moved']);
  assert.match(String(early.json?.message), /"Move my campaigns from this box"/);
  assert.doesNotMatch(String(early.json?.message), /python3/, 'nobody is told to type a command');
  assert.equal((await h.store.getCompany(company.company_id))?.app_on, false);
  h.store.companies.find((row) => row.company_id === company.company_id)!.campaigns_moved_at = isoSeconds(T0);

  // Switch the app on and off; a bad value or unknown company is refused.
  const on = await callAdmin(h.adminRoute, 'POST', `companies/${company.company_id}/app`, {
    token: TOKEN_ADMIN,
    body: { app_on: true },
  });
  assert.equal(on.status, 200);
  assert.equal((on.json?.company as { app_on: boolean }).app_on, true);
  const off = await switchCompanyApp(h.deps, { actor: ACTOR_A, company_id: company.company_id, app_on: false }, T0 + 1000);
  assert.equal(off.app_on, false);
  const badSwitch = await callAdmin(h.adminRoute, 'POST', `companies/${company.company_id}/app`, {
    token: TOKEN_ADMIN,
    body: { app_on: 'yes' },
  });
  assert.equal(badSwitch.status, 400);
  assert.equal((await callAdmin(h.adminRoute, 'POST', `companies/${COMPANY_A.replace('1111', '9999')}/app`, { token: TOKEN_ADMIN, body: { app_on: true } })).status, 404);

  // Set daily caps: numbers or null, never negative or unknown fields.
  const caps = await callAdmin(h.adminRoute, 'POST', `companies/${company.company_id}/caps`, {
    token: TOKEN_ADMIN,
    body: { jobs: 10, sandbox_seconds: 3600, pictures: 25 },
  });
  assert.equal(caps.status, 200);
  const capped = caps.json?.company as {
    daily_jobs_cap: number | null;
    daily_sandbox_seconds_cap: number | null;
    daily_pictures_cap: number | null;
  };
  assert.equal(capped.daily_jobs_cap, 10);
  assert.equal(capped.daily_sandbox_seconds_cap, 3600);
  assert.equal(capped.daily_pictures_cap, 25);
  const resetJobs = await setCompanyCaps(h.deps, { actor: ACTOR_A, company_id: company.company_id, caps: { jobs: null } }, T0 + 2000);
  assert.equal(resetJobs.daily_jobs_cap, null);
  assert.equal(resetJobs.daily_sandbox_seconds_cap, 3600);

  for (const bad of [{ jobs: -1 }, { jobs: 1.5 }, { pictures: '5' }, { nope: 1 }, { company_id: COMPANY_B, jobs: 1 }, {}]) {
    const refused = await callAdmin(h.adminRoute, 'POST', `companies/${company.company_id}/caps`, {
      token: TOKEN_ADMIN,
      body: bad,
    });
    assert.equal(refused.status, 400, `caps ${JSON.stringify(bad)} are refused`);
  }

  // See the log: every admin action is in it, newest first.
  const log = await callAdmin(h.adminRoute, 'GET', 'log', { token: TOKEN_ADMIN });
  assert.equal(log.status, 200);
  const actions = (log.json?.log as Array<{ action: string }>).map((row) => row.action);
  for (const action of ['company_created', 'pairing_code_made', 'app_switched', 'caps_set']) {
    assert.ok(actions.includes(action), `${action} is in the log`);
  }
  const logLimit = await callAdmin(h.adminRoute, 'GET', 'log', { token: TOKEN_ADMIN, query: '?limit=2' });
  assert.equal((logLimit.json?.log as unknown[]).length, 2);
  const badLimit = await callAdmin(h.adminRoute, 'GET', 'log', { token: TOKEN_ADMIN, query: '?limit=0' });
  assert.equal(badLimit.status, 400);

  // createCompany / createPairingCode refuse an unnamed caller even off the route.
  await assert.rejects(
    createCompany(h.deps, { actor: { account_id: OUTSIDER, aal: 'aal2' }, company_name: 'Nope' }, T0),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'not_named_account',
  );
  await assert.rejects(
    createPairingCode(h.deps, { actor: { account_id: SUPPORT_A, aal: 'aal1' } as unknown as typeof ACTOR_A, company_id: company.company_id, owner_email: 'owner_a@example.test' }, T0),
    (error: unknown) => error instanceof SupportRefusal && error.refusal === 'second_step_required',
  );
});

// ---------------------------------------------------------------------------
// "Who looked" part: it renders every window and reads the owner's route
// ---------------------------------------------------------------------------

test('Who looked part: renders empty, open and ended windows, and reads the route with strict parsing', async () => {
  const emptyHtml = renderToStaticMarkup(createElement(WhoLooked, { windows: [] }));
  assert.ok(emptyHtml.includes('Who looked'));
  assert.ok(emptyHtml.includes('No one from BlackCEO has looked at your company.'));
  assert.ok(emptyHtml.includes('data-who-looked="true"'));

  const rows: WhoLookedEntry[] = [
    {
      window_id: 'win-1',
      who: SUPPORT_A,
      why: 'Check the page copy',
      started_at: isoSeconds(T0),
      expires_at: isoSeconds(T0 + SUPPORT_WINDOW_MS),
      status: 'open',
      screens: ['/chats', '/brain'],
    },
    {
      window_id: 'win-2',
      who: SUPPORT_B,
      why: 'Billing question',
      started_at: isoSeconds(T0 - 2 * SUPPORT_WINDOW_MS),
      expires_at: isoSeconds(T0 - SUPPORT_WINDOW_MS),
      status: 'ended',
      screens: [],
    },
  ];
  const html = renderToStaticMarkup(createElement(WhoLooked, { windows: rows, now_ms: T0 + 1000 }));
  assert.ok(html.includes(SUPPORT_A));
  assert.ok(html.includes(SUPPORT_B));
  assert.ok(html.includes('Check the page copy'));
  assert.ok(html.includes('Billing question'));
  assert.ok(html.includes('/chats, /brain'));
  assert.ok(html.includes('Open now'));
  assert.ok(html.includes('Ended'));
  assert.ok(html.includes('no screens opened yet.'));
  assert.ok(html.includes(isoSeconds(T0)));
  assert.ok(html.includes(isoSeconds(T0 + SUPPORT_WINDOW_MS)));
  // At the expiry millisecond the first window reads Ended without any server change.
  const lateHtml = renderToStaticMarkup(createElement(WhoLooked, { windows: rows, now_ms: T0 + SUPPORT_WINDOW_MS }));
  assert.ok(lateHtml.includes('data-window-id="win-1" data-status="ended"'));

  // Loader path: fetch returns the signed-in owner's rows.
  assert.equal(WHO_LOOKED_PATH, WHO_LOOKED_ROUTE);
  assert.equal(WHO_LOOKED_PATH, '/admin/who-looked');
  const savedFetch = globalThis.fetch;
  try {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true, windows: rows }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const loaded = await fetchWhoLooked();
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].window_id, 'win-1');
    assert.equal(calls[0].url, '/admin/who-looked');
    assert.equal(calls[0].init?.credentials, 'same-origin');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, message: 'A session is needed.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(fetchWhoLooked(), /A session is needed/);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, windows: [{ window_id: 'bad' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(fetchWhoLooked(), /could not be read/);
  } finally {
    globalThis.fetch = savedFetch;
  }

  assert.throws(() => parseWhoLookedAnswer({ ok: true, windows: 'nope' }));
  assert.throws(() => parseWhoLookedAnswer(null));
  assert.ok(whoLookedSource.includes(WHO_LOOKED_PATH));
  assert.ok(whoLookedSource.includes('credentials: \'same-origin\''));

  // The account id is opaque: no person's name, email or contact detail.
  assert.equal(/@/.test(JSON.stringify(rows)), false);
});

// ---------------------------------------------------------------------------
// Migration, isolation and wiring checks
// ---------------------------------------------------------------------------

test('migration: three oversight tables with company walls, append-only triggers, no update or delete grants, and safe re-apply', () => {
  // The three tables of Design 10, all with company_id uuid and row rules on.
  for (const table of ['support_windows', 'access_log', 'secret_reads']) {
    assert.ok(migration.includes(`create table if not exists public.${table}`), `${table} is created`);
    assert.ok(migration.includes(`alter table public.${table} enable row level security;`), `${table} has row rules on`);
    assert.ok(
      migration.includes(`create policy ${table}_company_read on public.${table} for select to authenticated using (company_id = public.app_company_id())`),
      `${table} has one company policy`,
    );
  }
  const tables = [...migration.matchAll(/create table if not exists public\.([a-z_][a-z0-9_]*)/g)].map((m) => m[1]);
  assert.deepEqual(new Set(tables), new Set(['support_windows', 'access_log', 'secret_reads']));
  assert.equal((migration.match(/create table public\./gi) ?? []).length, 0, 'no bare create table');
  assert.equal((migration.match(/create index public\./gi) ?? []).length, 0, 'no bare create index');

  // Nothing in the oversight tables can hold a secret value or a contact detail.
  assert.equal(/secret_value|password|api_key|email|phone/i.test(migration.replace(/--[^\n]*/g, '')), false);

  // Append-only: only select for the app, no update/delete/insert grants to authenticated.
  assert.ok(migration.includes('grant select on public.support_windows, public.access_log, public.secret_reads to authenticated, worker;'));
  assert.ok(migration.includes('for select to worker using (company_id = public.worker_company_id())'), 'the worker reads only its company and never writes');
  assert.equal(/grant\s+[^;]*(insert|update|delete|truncate)[^;]*on public\.(support_windows|access_log|secret_reads)[^;]*to authenticated/i.test(migration), false);
  assert.equal(/grant\s+[^;]*(update|delete)[^;]*on public\.(support_windows|access_log|secret_reads)/i.test(migration), false, 'no one is granted update or delete on the log');
  assert.ok(migration.includes("raise exception 'the access log cannot be changed or deleted'"));

  // Policy blocks are guarded so the file applies twice.
  const doBlocks = migration.split(/do \$\$/i).slice(1);
  let policyBlocks = 0;
  for (const block of doBlocks) {
    if (block.includes('create policy')) {
      policyBlocks += 1;
      assert.ok(block.includes('if not exists'), 'a policy block is guarded by if not exists');
    }
  }
  assert.equal(policyBlocks, 4, 'one guarded policy block per read role: authenticated and worker');
  assert.ok(migration.includes('add column if not exists frozen_at timestamptz'));
  assert.ok(migration.includes('add column if not exists daily_jobs_cap integer'));
  assert.ok(migration.includes('add column if not exists daily_sandbox_seconds_cap bigint'));
  assert.ok(migration.includes('add column if not exists daily_pictures_cap integer'));

  // No contact detail or person's name columns; only opaque account ids.
  assert.ok(migration.includes('support_account text not null check (support_account ~'));
  assert.ok(migration.includes('actor_id text not null check (actor_id ~'));
  assert.ok(migration.includes('secret_name text not null check (secret_name ~'));

  // The hook still refuses the public and the worker, and the admin functions are
  // for the server key only.
  assert.ok(migration.includes('revoke all on function public.custom_access_token_hook(jsonb) from public;'));
  assert.ok(migration.includes('grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;'));
  assert.ok(migration.includes('revoke all on function public.app_open_support_window(uuid, uuid, text, text, timestamptz, timestamptz) from public;'));
  assert.ok(migration.includes('revoke all on function public.app_freeze_company(uuid, text) from public;'));
  assert.ok(migration.includes('security definer'));
});

test('builder checks: owned files hold no operator path or secret, and the part is wired where F91 mounts it', () => {
  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  for (const [label, source] of [
    ['migration', migration],
    ['support.ts', supportSource],
    ['admin page', adminPageSource],
    ['admin console', adminConsoleSource],
    ['who looked', whoLookedSource],
  ] as const) {
    assert.equal(operatorPath.test(source), false, `${label} holds no operator path`);
    assert.equal(/\bsk-[A-Za-z0-9]{10,}\b/.test(source), false, `${label} holds no key`);
  }

  // No network call at import time and no browser start anywhere here.
  assert.equal(/\bopen\s*\(|playwright|puppeteer|selenium/i.test(supportSource), false);
  assert.equal(/\bfetch\s*\(/.test(supportSource), false, 'the server support code makes no fetch of its own');
  assert.equal(/window\.open|document\.cookie/.test(adminConsoleSource), false);

  // The client part talks only to the owner's who-looked route; the server part
  // is the only place the admin checks live.
  assert.ok(whoLookedSource.includes("from '../ui/primitives'"));
  assert.equal(whoLookedSource.includes('support.ts'), false, 'the client part does not import the server library');
  assert.ok(adminPageSource.includes('ADMIN_CONSOLE_PATH'));
  assert.equal(ADMIN_CONSOLE_PATH, '/admin');

  // The app switch and the admin console share the one frozen check; the hook
  // and the admin functions are the real failure paths.
  assert.ok(supportSource.includes('company.frozen_at !== null'));
  assert.ok(supportSource.includes('supportSessionForWindow'));
  assert.ok(supportSource.includes('readSupabaseAdminEnv()'));
  assert.ok(supportSource.includes('SupabaseSessionVerifier'));
});
