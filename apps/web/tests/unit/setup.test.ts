import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { AppFrame } from '../../src/components/frame/AppFrame';
import { SettingsScreen } from '../../src/components/more/SettingsScreen';
import { SetupPill } from '../../src/components/more/SetupPill';
import { makeSetupRoute, makeSupabaseScreenPrefsStore, resolvePageCaller } from '../../src/components/more/server';
import { LOOKS, MENU_WIDTHS, SETUP_STEP_COUNT } from '../../src/components/ui/tokens';
import {
  SESSION_COOKIE,
  SESSION_HEADER,
  encodeSessionCookie,
  type SessionClaims,
} from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { decideRequest, requiresPageSession } from '../../src/lib/auth/route-policy';
import {
  DEFAULT_MODE_KEY,
  DEFAULT_SCREEN_PREFS,
  EMPTY_SETUP_SNAPSHOT,
  HOME_TIP_ID,
  MENU_WIDTH_OPTIONS,
  SETUP_ROUTE,
  SETUP_STEPS,
  SETUP_STEP_IDS,
  TIP_LABELS,
  WORKING_MODES,
  WORKING_MODE_LABELS,
  clearHomeTipStorage,
  dismissedTipsView,
  fetchSetupAndPrefs,
  homeTipDismissedInBrowser,
  normalizeScreenPrefs,
  normalizeSetupSnapshot,
  parsePrefsPatch,
  parseSetupProgress,
  putSetupStepInBox,
  readDefaultWorkingMode,
  saveScreenPrefs,
  setupProgress,
  writeDefaultWorkingMode,
  type SetupSnapshot,
} from '../../src/lib/setup';
import { StoreRefusal } from '../../src/lib/store';
import * as setupRouteModule from '../../src/app/api/setup/route';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const appDir = join(webRoot, 'src/app');

const APP = 'https://app.example.test';
const NOW = '2026-12-23T12:00:00Z';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000002';
const TOKEN_A = 'standin-setup-session-a';
const TOKEN_B = 'standin-setup-session-b';
const TOKEN_BAD = 'standin-setup-session-bad';

// ---------------------------------------------------------------------------
// Stand-ins: no network, no database, no live service, no credential.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Filter = { col: string; val: unknown };
type Call = { table: string; op: string; filters: Filter[]; payload: Row | null };
type Result = { data: unknown; error: { message: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { screen_prefs: [] };
  calls: Call[] = [];
  dropCompanyFilter = false;
  overrideInsertCompany: string | null = null;
  failRead = false;
  failWrite = false;
  private nextId = 1;

  seed(table: string, row: Row): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push({ ...row });
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  newId(): string {
    const id = `00000000-0000-4000-8000-${String(this.nextId).padStart(12, '0')}`;
    this.nextId += 1;
    return id;
  }

  from(table: string) {
    return new FakeTable(this, table);
  }
}

class FakeTable {
  constructor(private db: FakeSupabase, private table: string) {}
  select() {
    return new FakeQuery(this.db, this.table, 'select');
  }
  insert(values: Row) {
    return new FakeQuery(this.db, this.table, 'insert', { ...values });
  }
  update(values: Row) {
    return new FakeQuery(this.db, this.table, 'update', { ...values });
  }
}

class FakeQuery {
  private filters: Filter[] = [];
  constructor(
    private db: FakeSupabase,
    private table: string,
    private op: string,
    private payload: Row | null = null,
  ) {}

  select(): this {
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ col, val });
    return this;
  }

  maybeSingle(): Promise<Result> {
    return Promise.resolve(this.run('maybeSingle'));
  }

  single(): Promise<Result> {
    return Promise.resolve(this.run('single'));
  }

  then<T1 = Result, T2 = never>(
    onfulfilled?: ((value: Result) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
  ): Promise<T1 | T2> {
    return Promise.resolve(this.run('list')).then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (this.db.dropCompanyFilter && filter.col === 'company_id') return true;
      return row[filter.col] === filter.val;
    });
  }

  private run(mode: 'list' | 'single' | 'maybeSingle'): Result {
    const call: Call = {
      table: this.table,
      op: this.op,
      filters: this.filters.map((f) => ({ ...f })),
      payload: this.payload ? { ...this.payload } : null,
    };
    this.db.calls.push(call);
    if (this.op === 'select' && this.db.failRead) {
      return { data: null, error: { message: 'stand-in database refused' } };
    }
    if (this.op !== 'select' && this.db.failWrite) {
      return { data: null, error: { message: 'stand-in database refused' } };
    }
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    if (this.op === 'insert') {
      const row: Row = {
        id: this.db.newId(),
        created_at: NOW,
        updated_at: NOW,
        ...this.payload,
      };
      if (this.db.overrideInsertCompany) row.company_id = this.db.overrideInsertCompany;
      rows.push(row);
      return this.finish([{ ...row }], mode);
    }
    if (this.op === 'update') {
      const changed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          Object.assign(row, this.payload);
          changed.push({ ...row });
        }
      }
      return this.finish(changed, mode);
    }
    return this.finish(rows.filter((row) => this.matches(row)).map((row) => ({ ...row })), mode);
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

  register(token: string, companyId: string, ownerId: string, role: 'owner' | 'member' = 'owner'): void {
    this.tokens.set(token, { company_id: companyId, owner_id: ownerId, role, expires_at: '2027-01-01T00:00:00Z', app_on: true });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims: { ...claims } } : { ok: false };
  }
}

class FakeSource {
  snapshot: unknown = null;
  thrown: Error | null = null;
  calls: string[] = [];

  async readSetupSnapshot(companyId: string): Promise<unknown> {
    this.calls.push(companyId);
    if (this.thrown) throw this.thrown;
    return this.snapshot;
  }
}

function makeHarness(options: { source?: FakeSource | null } = {}) {
  const db = new FakeSupabase();
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_B, COMPANY_B, USER_B, 'owner');
  const source = (options.source === undefined ? new FakeSource() : options.source) as FakeSource;
  const deps = {
    verifier,
    prefsStore: makeSupabaseScreenPrefsStore(db as unknown as SupabaseClient),
    setupSource: source,
  };
  const route = makeSetupRoute(() => deps);
  return { db, verifier, source, route };
}

function header(token = TOKEN_A): Record<string, string> {
  return { [SESSION_HEADER]: token };
}

function cookie(token = TOKEN_A): Record<string, string> {
  return {
    cookie: `${SESSION_COOKIE}=${encodeSessionCookie({ token, refresh_token: null })}`,
  };
}

async function call(
  handler: (request: Request) => Promise<Response>,
  method: string,
  body?: unknown,
  headers: Record<string, string> = header(),
): Promise<Response> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return handler(new Request(`${APP}${SETUP_ROUTE}`, init));
}

async function json(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function snapshotWith(overrides: Partial<SetupSnapshot> = {}): SetupSnapshot {
  return { ...EMPTY_SETUP_SNAPSHOT, ...overrides };
}

function fullSnapshot(): SetupSnapshot {
  return snapshotWith({
    convert_and_flow: 'linked',
    ad_accounts_linked: true,
    offer_on_file: true,
    audiences_on_file: true,
    pages_drafted: 1,
    approvals_approved: 1,
    tracking_records: 1,
    reconciliations: 1,
    reports_read: 1,
  });
}

function prefsRow(over: Row = {}): Row {
  return {
    id: '90000000-0000-4000-8000-000000000001',
    company_id: COMPANY_A,
    user_id: USER_A,
    look: 'light',
    menu_width: 'wide',
    dismissed_tips: [HOME_TIP_ID],
    setup_progress_seen: [],
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// F91-A2 — eight steps from stored records; count equals the true steps; each
// open step leads somewhere; the pill is gone at eight of eight.
// ---------------------------------------------------------------------------

test('F91-A2: the eight setup steps are fixed in order and counted only from stored records', () => {
  assert.equal(SETUP_STEP_COUNT, 8);
  assert.equal(SETUP_STEPS.length, 8);
  assert.deepEqual(
    SETUP_STEPS.map((step) => step.number),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.deepEqual(
    SETUP_STEPS.map((step) => step.id),
    [...SETUP_STEP_IDS],
  );
  assert.deepEqual(
    SETUP_STEPS.map((step) => step.title),
    [
      'Convert & Flow linked',
      'An ad account linked',
      'Offer and audiences on file',
      'First page drafted',
      'First yes given',
      'Tracking in place',
      'First numbers reconciled',
      'First report read',
    ],
  );

  const empty = setupProgress(EMPTY_SETUP_SNAPSHOT);
  assert.equal(empty.done_count, 0);
  assert.equal(empty.total, 8);
  assert.equal(empty.complete, false);
  assert.equal(empty.steps.length, 8);
  for (const step of empty.steps) {
    assert.equal(step.done, false);
    assert.ok(step.action, `${step.id} open step has an action`);
  }

  // Each step is true only from its own stored fact.
  const cases: Array<[string, Partial<SetupSnapshot>]> = [
    ['convert_and_flow', { convert_and_flow: 'linked' }],
    ['ad_accounts_linked', { ad_accounts_linked: true }],
    ['offer_and_audiences', { offer_on_file: true, audiences_on_file: true }],
    ['first_page_drafted', { pages_drafted: 1 }],
    ['first_yes_given', { approvals_approved: 1 }],
    ['tracking_in_place', { tracking_records: 1 }],
    ['first_numbers_reconciled', { reconciliations: 1 }],
    ['first_report_read', { reports_read: 1 }],
  ];
  assert.equal(cases.length, 8);
  cases.forEach(([stepId, overrides], index) => {
    const progress = setupProgress(snapshotWith(overrides));
    const trueCount = progress.steps.filter((step) => step.done).length;
    assert.equal(progress.done_count, trueCount, `count equals the true steps for ${String(stepId)}`);
    assert.equal(progress.done_count, 1, `exactly one step for ${String(stepId)}`);
    assert.equal(progress.steps[index].done, true, `${String(stepId)} is step ${index + 1}`);
    assert.equal(progress.steps[index].action, null, 'a done step has no action');
    for (const [otherIndex, step] of progress.steps.entries()) {
      if (otherIndex !== index) assert.equal(step.done, false);
    }
  });

  // Offer and audiences need both records; one alone is not done.
  assert.equal(setupProgress(snapshotWith({ offer_on_file: true })).steps[2].done, false);
  assert.equal(setupProgress(snapshotWith({ audiences_on_file: true })).steps[2].done, false);
  assert.equal(setupProgress(snapshotWith({ convert_and_flow: 'needs_attention' })).steps[0].done, false);
  assert.equal(setupProgress(snapshotWith({ convert_and_flow: 'not_linked' })).steps[0].done, false);

  const all = fullSnapshot();
  const complete = setupProgress(all);
  assert.equal(complete.done_count, 8);
  assert.equal(complete.complete, true);
  assert.ok(complete.steps.every((step) => step.done && step.action === null));

  const seven = setupProgress(snapshotWith({ ...all, reports_read: 0 }));
  assert.equal(seven.done_count, 7);
  assert.equal(seven.complete, false);

  // A snapshot for another company or a malformed one is refused, never counted.
  assert.equal(normalizeSetupSnapshot(null, COMPANY_A)?.ad_accounts_linked, false);
  assert.equal(normalizeSetupSnapshot({ company_id: COMPANY_B, ...all }, COMPANY_A), null);
  assert.equal(normalizeSetupSnapshot([], COMPANY_A), null);
  assert.notEqual(normalizeSetupSnapshot({ company_id: COMPANY_A, ...all }, COMPANY_A), null);
});

test('F91-A2: every open step has one action that leads somewhere; sentence steps never send', () => {
  const progress = setupProgress(EMPTY_SETUP_SNAPSHOT);
  const links = progress.steps.filter((step) => step.action?.kind === 'link');
  const sentences = progress.steps.filter((step) => step.action?.kind === 'sentence');
  assert.equal(links.length, 3);
  assert.equal(sentences.length, 5);
  for (const step of progress.steps) {
    assert.ok(step.action);
    assert.ok(step.action.label.length > 0);
    if (step.action.kind === 'link') {
      assert.match(step.action.href, /^\/(?!\/)/);
    } else {
      assert.ok(step.action.sentence.length > 0);
    }
  }

  // The box stand-in receives the exact words; nothing calls the network.
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('no network');
  }) as typeof fetch;
  try {
    for (const step of sentences) {
      const box: string[] = [];
      const outcome = putSetupStepInBox(step, (words) => box.push(words));
      assert.equal(outcome.delivered, true);
      assert.equal(outcome.sent, false);
      assert.deepEqual(box, [step.action?.kind === 'sentence' ? step.action.sentence : '']);
    }
    const linkOnly = links[0];
    assert.equal(putSetupStepInBox(linkOnly, () => {}).delivered, false);
    assert.equal(putSetupStepInBox(sentences[0]).delivered, false, 'no host box means nothing delivered');
    assert.equal(fetchCalls, 0, 'a step never sends by itself');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('F91-A2: the setup pill shows the true count, opens the checklist, and is gone at eight of eight', () => {
  const three = setupProgress(snapshotWith({ convert_and_flow: 'linked', ad_accounts_linked: true, pages_drafted: 1 }));
  assert.equal(three.done_count, 3);

  const pill = renderToStaticMarkup(createElement(SetupPill, { progress: three }));
  assert.ok(pill.includes('Setup 3 of 8'));
  assert.ok(pill.includes('aria-label="Setup 3 of 8"'));
  assert.ok(pill.includes('fs-setup-pill'));
  assert.ok(pill.includes('aria-haspopup="dialog"'));
  assert.ok(pill.includes('3/8'));

  // While loading, the pill says so instead of showing a false count.
  const loading = renderToStaticMarkup(createElement(SetupPill, {}));
  assert.ok(loading.includes('aria-busy="true"'));
  assert.ok(loading.includes('Setup … of 8'));

  // At eight of eight the pill is gone.
  const complete = setupProgress(fullSnapshot());
  assert.equal(complete.done_count, 8);
  const gone = renderToStaticMarkup(createElement(SetupPill, { progress: complete }));
  assert.equal(gone, '');

  // Mounted in the menu through F65's setup-pill slot, the same holds.
  const company = {
    company_id: 'company_demo',
    company_name: 'Sample Bakery Co.',
    app_on: true,
    paired_command_center_url: null,
    owner_label: 'Owner Demo',
  };
  const frame = renderToStaticMarkup(
    createElement(AppFrame, {
      session: { company, setup_done: 3 },
      pathname: '/',
      slots: { 'setup-pill': createElement(SetupPill, { progress: three }) },
    }),
  );
  assert.ok(frame.includes('Setup 3 of 8'));
  const frameComplete = renderToStaticMarkup(
    createElement(AppFrame, {
      session: { company, setup_done: 8 },
      pathname: '/',
      slots: { 'setup-pill': createElement(SetupPill, { progress: complete }) },
    }),
  );
  assert.equal(frameComplete.includes('Setup 8 of 8'), false, 'the pill is gone at eight of eight');
  assert.equal(frameComplete.includes('fs-pill'), false);

  // The client answer parser keeps the count and the eight open-step actions.
  const parsed = parseSetupProgress(JSON.parse(JSON.stringify(three)));
  assert.deepEqual(parsed, three);
  assert.equal(parseSetupProgress({ ...three, done_count: 4 }), null, 'a count that disagrees with the steps is refused');
  assert.equal(parseSetupProgress({ ...three, total: 7 }), null);
  assert.equal(parseSetupProgress(null), null);
});

test('F91-A2: the setup route counts from the signed-in company records and refuses another company snapshot', async () => {
  const h = makeHarness();
  h.source.snapshot = {
    company_id: COMPANY_A,
    convert_and_flow: 'linked',
    ad_accounts_linked: true,
    pages_drafted: 2,
  };
  let response = await call(h.route.get, 'GET');
  assert.equal(response.status, 200);
  let body = await json(response);
  assert.equal(body?.ok, true);
  assert.deepEqual(h.source.calls, [COMPANY_A], 'the source is asked for the session company only');
  const setup = body?.setup as Record<string, unknown>;
  assert.equal(setup.done_count, 3);
  assert.equal(setup.total, 8);
  assert.equal(setup.complete, false);
  assert.equal((setup.steps as unknown[]).length, 8);
  assert.deepEqual(body?.prefs, { look: 'dark', menu_width: 'rail', dismissed_tips: [] });

  // A snapshot naming another company is refused rather than counted.
  h.source.snapshot = { company_id: COMPANY_B, ...fullSnapshot() };
  response = await call(h.route.get, 'GET');
  assert.equal(response.status, 502);
  body = await json(response);
  assert.equal(body?.refusal, 'setup_unreadable');
  assert.equal('setup' in (body ?? {}), false);

  // Without a records source the preferences still load and setup is absent.
  const noSource = makeHarness({ source: null });
  response = await call(noSource.route.get, 'GET');
  assert.equal(response.status, 200);
  body = await json(response);
  assert.equal(body?.setup, null);
  assert.deepEqual(body?.prefs, { look: 'dark', menu_width: 'rail', dismissed_tips: [] });

  // A source failure is a plain unavailable answer, not a guessed count.
  const failing = makeHarness();
  failing.source.thrown = new Error('offline');
  response = await call(failing.route.get, 'GET');
  assert.equal(response.status, 503);
  assert.equal((await json(response))?.refusal, 'setup_unavailable');
});

// ---------------------------------------------------------------------------
// F91-A3 — Settings changes only the app's own preferences; no model, key,
// credential or billing value can be seen or changed there.
// ---------------------------------------------------------------------------

test('F91-A3: only look, menu width and dismissed tips are accepted; any other field is refused before any write', () => {
  const ok = parsePrefsPatch({ look: 'light', menu_width: 'wide', dismissed_tips: ['a', 'a', 'b'] });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.patch, { look: 'light', menu_width: 'wide', dismissed_tips: ['a', 'b'] });

  assert.deepEqual(parsePrefsPatch({ look: 'dark' }), { ok: true, patch: { look: 'dark' } });
  assert.deepEqual(parsePrefsPatch({ menu_width: 'rail' }), { ok: true, patch: { menu_width: 'rail' } });
  assert.deepEqual(parsePrefsPatch({ dismissed_tips: [] }), { ok: true, patch: { dismissed_tips: [] } });

  for (const field of ['model', 'model_connections', 'key', 'api_key', 'credential', 'credentials', 'billing', 'payment', 'provider', 'token', 'secret']) {
    const refused = parsePrefsPatch({ look: 'light', [field]: 'value' });
    assert.equal(refused.ok, false, `${field} is refused`);
    if (!refused.ok) assert.equal(refused.message, "Settings changes only the app's own preferences.");
  }
  const companyField = parsePrefsPatch({ company_id: COMPANY_B });
  assert.equal(companyField.ok, false);
  if (!companyField.ok) assert.match(companyField.message, /session/);
  assert.equal(parsePrefsPatch({ user_id: USER_B }).ok, false);
  assert.equal(parsePrefsPatch({}).ok, false);
  assert.equal(parsePrefsPatch('nope').ok, false);
  assert.equal(parsePrefsPatch({ look: 'blue' }).ok, false);
  assert.equal(parsePrefsPatch({ menu_width: 'huge' }).ok, false);
  assert.equal(parsePrefsPatch({ dismissed_tips: 'one' }).ok, false);
  assert.equal(parsePrefsPatch({ dismissed_tips: ['ok', 5] }).ok, false);
  assert.equal(parsePrefsPatch({ dismissed_tips: ['line\nbreak'] }).ok, false);
  assert.equal(parsePrefsPatch({ dismissed_tips: ['x'.repeat(101)] }).ok, false);

  // Values: only the two looks and the two widths.
  for (const look of LOOKS) assert.equal(parsePrefsPatch({ look }).ok, true);
  for (const width of MENU_WIDTHS) assert.equal(parsePrefsPatch({ menu_width: width }).ok, true);
  assert.deepEqual(MENU_WIDTH_OPTIONS.map((item) => item.value), ['rail', 'wide']);
});

test('F91-A3: the setup route PATCH writes only the signed-in person\'s screen_prefs row in their company', async () => {
  const h = makeHarness();
  h.db.seed('screen_prefs', prefsRow());
  h.db.seed('screen_prefs', prefsRow({ id: '90000000-0000-4000-8000-000000000002', company_id: COMPANY_B, user_id: USER_B, look: 'dark', menu_width: 'rail', dismissed_tips: [] }));

  let response = await call(h.route.patch, 'PATCH', { look: 'dark', menu_width: 'rail' });
  assert.equal(response.status, 200);
  let body = await json(response);
  assert.equal(body?.ok, true);
  assert.deepEqual(body?.prefs, { look: 'dark', menu_width: 'rail', dismissed_tips: [HOME_TIP_ID] }, 'untouched fields are kept');

  const rows = h.db.rows('screen_prefs');
  const mine = rows.find((row) => row.company_id === COMPANY_A && row.user_id === USER_A);
  assert.ok(mine);
  assert.equal(mine?.look, 'dark');
  assert.equal(mine?.menu_width, 'rail');
  assert.deepEqual(mine?.dismissed_tips, [HOME_TIP_ID]);
  const other = rows.find((row) => row.company_id === COMPANY_B);
  assert.equal(other?.look, 'dark');
  assert.equal(other?.menu_width, 'rail');
  assert.equal(rows.length, 2, 'no row was added or removed');

  // Every write call carries the session company and person, never a body value.
  for (const writeCall of h.db.calls.filter((item) => item.op !== 'select')) {
    assert.ok(writeCall.filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A));
    assert.ok(writeCall.filters.some((filter) => filter.col === 'user_id' && filter.val === USER_A));
    assert.equal(writeCall.payload?.company_id, undefined, 'company_id is never taken from the request body');
  }

  // Dismissed tips are replaced as one stored list.
  response = await call(h.route.patch, 'PATCH', { dismissed_tips: [] });
  assert.equal(response.status, 200);
  body = await json(response);
  assert.deepEqual(body?.prefs, { look: 'dark', menu_width: 'rail', dismissed_tips: [] });

  // A first save creates the one row for this person in this company.
  const fresh = makeHarness();
  response = await call(fresh.route.patch, 'PATCH', { look: 'light' });
  assert.equal(response.status, 200);
  body = await json(response);
  assert.deepEqual(body?.prefs, { look: 'light', menu_width: 'rail', dismissed_tips: [] });
  assert.equal(fresh.db.rows('screen_prefs').length, 1);
  const inserted = fresh.db.rows('screen_prefs')[0];
  assert.equal(inserted.company_id, COMPANY_A);
  assert.equal(inserted.user_id, USER_A);
  assert.equal(inserted.look, 'light');
});

test('F91-A3: no model, key, credential or billing field can be changed through the route, and nothing is written', async () => {
  const h = makeHarness();
  h.db.seed('screen_prefs', prefsRow());
  for (const field of ['model', 'model_connections', 'key', 'api_key', 'credential', 'billing', 'provider', 'token', 'secret']) {
    const response = await call(h.route.patch, 'PATCH', { [field]: 'bad-value' });
    assert.equal(response.status, 400, `${field} refused`);
    const body = await json(response);
    assert.equal(body?.refusal, 'prefs_refused');
    assert.equal(body?.message, "Settings changes only the app's own preferences.");
  }
  for (const bad of [{ company_id: COMPANY_B }, { user_id: USER_B }, { look: 'blue' }, { menu_width: 'huge' }, { dismissed_tips: 'no' }, { dismissed_tips: ['a\nb'] }, {}, [], 'not-an-object']) {
    const response = await call(h.route.patch, 'PATCH', bad);
    assert.equal(response.status, 400);
  }
  const brokenJson = await call(h.route.patch, 'PATCH', '{not json');
  assert.equal(brokenJson.status, 400);
  assert.equal(h.db.calls.filter((item) => item.op !== 'select').length, 0, 'no refused request wrote anything');
  const mine = h.db.rows('screen_prefs')[0];
  assert.equal(mine.look, 'light');
  assert.equal(mine.menu_width, 'wide');
  assert.deepEqual(mine.dismissed_tips, [HOME_TIP_ID]);
});

test('F91-A3: GET and PATCH refuse a caller who is not signed in, an invalid session and a mismatched row', async () => {
  const h = makeHarness();
  h.db.seed('screen_prefs', prefsRow());

  for (const [method, handler] of [['GET', h.route.get], ['PATCH', h.route.patch]] as const) {
    const anon = await call(handler, method, method === 'PATCH' ? { look: 'dark' } : undefined, {});
    assert.equal(anon.status, 401, `${method} anonymous`);
    const body = await json(anon);
    assert.equal(body?.refusal, 'no_session');
    assert.equal(anon.headers.get('set-cookie'), null);
    for (const key of ['company_id', 'prefs', 'setup', 'chats', 'session']) {
      assert.equal(key in (body ?? {}), false, `${method} anonymous has no ${key}`);
    }
    const bad = await call(handler, method, method === 'PATCH' ? { look: 'dark' } : undefined, header(TOKEN_BAD));
    assert.equal(bad.status, 401, `${method} invalid session`);
    assert.equal((await json(bad))?.refusal, 'invalid_session');
  }

  // A cookie session (top page) is accepted too, never setting another cookie.
  const byCookie = await call(h.route.get, 'GET', undefined, cookie());
  assert.equal(byCookie.status, 200);
  assert.equal(byCookie.headers.get('set-cookie'), null);
  assert.equal((await json(byCookie))?.ok, true);

  // F109-A4: a session that was live when its company was frozen is refused.
  const claimsA = h.verifier.tokens.get(TOKEN_A)!;
  h.verifier.tokens.set(TOKEN_A, { ...claimsA, app_on: false });
  assert.equal((await call(h.route.get, 'GET')).status, 404);
  assert.equal((await call(h.route.patch, 'PATCH', { look: 'dark' })).status, 404);
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_A, cookieToken: null }, { verifier: h.verifier }), { state: 'unverified' }, 'its pages load no records');
  h.verifier.tokens.set(TOKEN_A, claimsA);

  // Missing settings answer 503 only after a session token was presented.
  const noDeps = makeSetupRoute(() => null);
  const missing = await call(noDeps.get, 'GET');
  assert.equal(missing.status, 503);
  const missingAnon = await call(noDeps.get, 'GET', undefined, {});
  assert.equal(missingAnon.status, 401, 'an unsigned caller is refused before settings are read');

  // A dropped company filter is still stopped by the row check: no company B data leaks.
  h.db.dropCompanyFilter = true;
  h.db.seed('screen_prefs', prefsRow({ id: '90000000-0000-4000-8000-000000000003', company_id: COMPANY_B, user_id: USER_A, look: 'light', dismissed_tips: ['secret-tip'] }));
  const crossed = await call(h.route.get, 'GET');
  assert.equal(crossed.status, 500);
  const crossedBody = await crossed.text();
  assert.equal(crossedBody.includes('secret-tip'), false);
  assert.equal(crossedBody.includes(COMPANY_B), false);

  // The store itself refuses a foreign row and a support write.
  const guardDb = new FakeSupabase();
  guardDb.dropCompanyFilter = true;
  guardDb.seed('screen_prefs', prefsRow({ company_id: COMPANY_B, user_id: USER_A }));
  const guardStore = makeSupabaseScreenPrefsStore(guardDb as unknown as SupabaseClient);
  const sessionA = { userId: USER_A, companyId: COMPANY_A, role: 'owner' as const };
  await assert.rejects(() => guardStore.readPrefs(sessionA), StoreRefusal);
  h.db.dropCompanyFilter = false;
  const store = makeSupabaseScreenPrefsStore(h.db as unknown as SupabaseClient);
  await assert.rejects(() => store.updatePrefs({ ...sessionA, role: 'support' }, { look: 'light' }), /read-only/);
  await assert.rejects(() => store.updatePrefs(sessionA, { look: 'blue' } as unknown as { look: 'light' }), StoreRefusal);
});

test('F91-A3: the Settings screen shows and changes only app preferences, with the two hosted slots', () => {
  const hiddenChat = {
    chat_id: 'chat_hidden_1',
    company_id: 'company_demo',
    title: 'Old launch plan',
    state: 'idle' as const,
    last_activity_at: '2026-12-20T10:00:00Z',
    hidden: true,
    campaign_run_ids: [],
    created_at: '2026-12-19T10:00:00Z',
  };
  const html = renderToStaticMarkup(
    createElement(SettingsScreen, {
      initial_prefs: { look: 'light', menu_width: 'wide', dismissed_tips: [HOME_TIP_ID] },
      initial_default_mode: 'drive_it_myself',
      hidden_chats: [hiddenChat],
      storage: null,
      who_looked: createElement('p', null, 'Who looked stand-in'),
      today_limits: createElement('p', null, 'Limits stand-in'),
    }),
  );
  assert.ok(html.includes('Settings'));
  assert.ok(html.includes('Look'));
  assert.ok(html.includes('Dark') && html.includes('Light'));
  assert.match(html, /checked=""[^>]*value="light"|value="light"[^>]*checked/);
  assert.ok(html.includes('Thin rail') && html.includes('Wide menu'));
  assert.match(html, /checked=""[^>]*value="wide"|value="wide"[^>]*checked/);
  assert.ok(html.includes('Default way of working'));
  assert.ok(html.includes(WORKING_MODE_LABELS.do_it_for_me) && html.includes(WORKING_MODE_LABELS.drive_it_myself));
  assert.match(html, /checked=""[^>]*value="drive_it_myself"|value="drive_it_myself"[^>]*checked/);
  assert.ok(html.includes('Hidden chats'));
  assert.ok(html.includes('Old launch plan'));
  assert.ok(html.includes('Show again'));
  assert.ok(html.includes('Dismissed tips'));
  assert.ok(html.includes(TIP_LABELS[HOME_TIP_ID]));
  assert.ok(html.includes('Who looked'));
  assert.ok(html.includes('id="fs-slot-who-looked"'));
  assert.ok(html.includes('data-slot="who-looked"'));
  assert.ok(html.includes('Who looked stand-in'));
  assert.ok(html.includes("Today&#x27;s limits"));
  assert.ok(html.includes('id="fs-slot-today-limits"'));
  assert.ok(html.includes('data-slot="today-limits"'));
  assert.ok(html.includes('Limits stand-in'));

  // Nothing about a provider, a key, a credential or a bill is shown or offered.
  const lower = html.toLowerCase();
  for (const banned of ['model', 'api key', 'api_key', 'credential', 'billing', 'password', 'secret', 'card number', 'payment']) {
    assert.equal(lower.includes(banned), false, `Settings shows no ${banned}`);
  }
  assert.equal(/tabindex="[1-9]/.test(html), false, 'no positive tabindex');

  // Empty states and loading state.
  const empty = renderToStaticMarkup(
    createElement(SettingsScreen, {
      initial_prefs: { look: 'dark', menu_width: 'rail', dismissed_tips: [] },
      hidden_chats: [],
      storage: null,
    }),
  );
  assert.ok(empty.includes('No hidden chats.'));
  assert.ok(empty.includes('No tips are dismissed.'));
  assert.ok(empty.includes('This part is not folded in yet.'));

  const loading = renderToStaticMarkup(createElement(SettingsScreen, { storage: null }));
  assert.ok(loading.includes('Loading settings'));
  const hiddenLoading = renderToStaticMarkup(
    createElement(SettingsScreen, {
      initial_prefs: { look: 'dark', menu_width: 'rail', dismissed_tips: [] },
      storage: null,
    }),
  );
  assert.ok(hiddenLoading.includes('Loading hidden chats'));

  // The component has no send, provider, model or billing path.
  const source = readFileSync(join(webRoot, 'src/components/more/SettingsScreen.tsx'), 'utf8');
  for (const forbidden of ['model_connections', 'run_command', 'campaign.set_mode', '/api/message', '/api/brain', '/api/connect', 'billing']) {
    assert.equal(source.includes(forbidden), false, `SettingsScreen has no ${forbidden}`);
  }
});

test('F91-A3: default way of working and the home tip are small per-device preferences', () => {
  const store = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  assert.equal(readDefaultWorkingMode(fakeStorage), 'do_it_for_me');
  writeDefaultWorkingMode(fakeStorage, 'drive_it_myself');
  assert.equal(store.get(DEFAULT_MODE_KEY), 'drive_it_myself');
  assert.equal(readDefaultWorkingMode(fakeStorage), 'drive_it_myself');
  writeDefaultWorkingMode(fakeStorage, 'do_it_for_me');
  assert.equal(readDefaultWorkingMode(fakeStorage), 'do_it_for_me');
  store.set(DEFAULT_MODE_KEY, 'nonsense');
  assert.equal(readDefaultWorkingMode(fakeStorage), 'do_it_for_me');
  assert.deepEqual([...WORKING_MODES], ['do_it_for_me', 'drive_it_myself']);

  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(readDefaultWorkingMode(blocked), 'do_it_for_me');
  writeDefaultWorkingMode(blocked, 'drive_it_myself');

  store.set('fs_home_link_tools_dismissed_v1', '1');
  assert.equal(homeTipDismissedInBrowser(fakeStorage), true);
  clearHomeTipStorage(fakeStorage);
  assert.equal(homeTipDismissedInBrowser(fakeStorage), false);
  assert.deepEqual(dismissedTipsView([], true), [HOME_TIP_ID]);
  assert.deepEqual(dismissedTipsView([HOME_TIP_ID], true), [HOME_TIP_ID]);
  assert.deepEqual(dismissedTipsView(['other'], false), ['other']);
  assert.deepEqual(dismissedTipsView(['home_link_tools', 'other'], false), ['home_link_tools', 'other']);
});

test('F91-A3: screen preferences normalise stored values and the browser helpers call only /api/setup', async () => {
  assert.deepEqual(normalizeScreenPrefs(null), DEFAULT_SCREEN_PREFS);
  assert.deepEqual(normalizeScreenPrefs({ look: 'light', menu_width: 'wide', dismissed_tips: ['a', 'a', '', 'b\nc', 4] }), {
    look: 'light',
    menu_width: 'wide',
    dismissed_tips: ['a'],
  });
  assert.deepEqual(normalizeScreenPrefs({ look: 'blue', menu_width: 'huge', dismissed_tips: 'nope' }), DEFAULT_SCREEN_PREFS);

  const calls: Array<{ url: string; method: string; body: unknown; credentials: string | null; cache: string | null }> = [];
  const setup = setupProgress(snapshotWith({ convert_and_flow: 'linked' }));
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      credentials: init?.credentials ?? null,
      cache: init?.cache ?? null,
    });
    if ((init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ ok: true, prefs: { look: 'light', menu_width: 'wide', dismissed_tips: [] }, setup }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, prefs: { look: 'light', menu_width: 'wide', dismissed_tips: [] } }), { status: 200 });
  }) as typeof fetch;

  const loaded = await fetchSetupAndPrefs(fakeFetch);
  assert.equal(loaded.setup?.done_count, 1);
  assert.deepEqual(loaded.prefs, { look: 'light', menu_width: 'wide', dismissed_tips: [] });
  assert.equal(calls[0].url, '/api/setup');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].credentials, 'same-origin');
  assert.equal(calls[0].cache, 'no-store');

  const saved = await saveScreenPrefs({ look: 'light' }, fakeFetch);
  assert.deepEqual(saved, { look: 'light', menu_width: 'wide', dismissed_tips: [] });
  assert.equal(calls[1].url, '/api/setup');
  assert.equal(calls[1].method, 'PATCH');
  assert.deepEqual(calls[1].body, { look: 'light' });

  const before = calls.length;
  await assert.rejects(() => saveScreenPrefs({ key: 'x' } as unknown as { look: 'light' }, fakeFetch), /only the app/);
  assert.equal(calls.length, before, 'a refused patch never reaches the network');

  const failure = (async () => new Response(JSON.stringify({ ok: false, message: 'Saved failed.' }), { status: 500 })) as typeof fetch;
  await assert.rejects(() => saveScreenPrefs({ look: 'dark' }, failure), /Saved failed\./);
  await assert.rejects(() => fetchSetupAndPrefs(failure), /Saved failed\./);
});

// ---------------------------------------------------------------------------
// F91-A5 — the setup route and every screen refuse a caller not signed in
// ---------------------------------------------------------------------------

test('F91-A5: every caller check refuses a missing or invalid session, and only verified callers load records', async () => {
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_B, COMPANY_B, USER_B, 'member');

  assert.deepEqual(await resolvePageCaller({ headerToken: null, cookieToken: null }, { verifier }), { state: 'refused' });
  assert.deepEqual(await resolvePageCaller({ headerToken: null, cookieToken: null }, null), { state: 'refused' });
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_A, cookieToken: null }, null), { state: 'unverified' });
  assert.deepEqual(await resolvePageCaller({ headerToken: null, cookieToken: 'stand-in' }, null), { state: 'unverified' });
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_BAD, cookieToken: null }, { verifier }), { state: 'refused' });
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_A, cookieToken: null }, { verifier }), {
    state: 'ok',
    company_id: COMPANY_A,
    user_id: USER_A,
    role: 'owner',
  });
  const cookieToken = encodeSessionCookie({ token: TOKEN_B, refresh_token: null });
  assert.deepEqual(await resolvePageCaller({ headerToken: null, cookieToken }, { verifier }), {
    state: 'ok',
    company_id: COMPANY_B,
    user_id: USER_B,
    role: 'member',
  });
  // F65-A1: an app that is off gives a page no company to load records for.
  verifier.tokens.get(TOKEN_A)!.app_on = false;
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_A, cookieToken: null }, { verifier }), { state: 'unverified' });
  const brokenVerifier: { verify: SessionVerifier['verify'] } = {
    verify: async () => {
      throw new Error('offline');
    },
  };
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_A, cookieToken: null }, { verifier: brokenVerifier }), { state: 'refused' });
  const badClaims: { verify: SessionVerifier['verify'] } = {
    verify: async () => ({ ok: true, claims: { company_id: 'not a valid id!', owner_id: USER_A, role: 'owner', expires_at: NOW, app_on: true } }),
  };
  assert.deepEqual(await resolvePageCaller({ headerToken: TOKEN_A, cookieToken: null }, { verifier: badClaims }), { state: 'refused' });

  // The exported route module refuses an anonymous GET and PATCH.
  for (const [method, handler] of [['GET', setupRouteModule.GET], ['PATCH', setupRouteModule.PATCH]] as const) {
    const response = await handler(new Request(`${APP}${SETUP_ROUTE}`, { method, body: method === 'PATCH' ? '{}' : undefined }));
    assert.equal(response.status, 401, `${method} /api/setup anonymous`);
    assert.equal(response.headers.get('set-cookie'), null);
    const body = await json(response);
    assert.equal(body?.refusal, 'no_session');
  }

  // Every one of the six screens needs a session in the app's route policy,
  // and its page checks the caller before drawing anything.
  const paths = ['/ads', '/alerts', '/ideas', '/team', '/settings', '/help'];
  for (const path of paths) {
    assert.equal(requiresPageSession(path), true, `${path} needs a session`);
    const decision = decideRequest({ pathname: path, method: 'GET', hasSessionToken: false });
    assert.equal(decision.kind, 'redirect', `${path} sends an unsigned caller to sign-in`);
    if (decision.kind === 'redirect') assert.equal(decision.location, '/sign-in');
    assert.equal(decideRequest({ pathname: path, method: 'GET', hasSessionToken: true }).kind, 'next');
    const pageFile = join(appDir, path.slice(1), 'page.tsx');
    assert.ok(existsSync(pageFile), `${path}/page.tsx exists`);
    const source = readFileSync(pageFile, 'utf8');
    assert.ok(source.includes('pageCaller('), `${path} checks the caller`);
    assert.ok(source.includes("redirect('/sign-in')"), `${path} sends an unsigned caller to sign-in`);
  }
  for (const screen of ['alerts', 'ideas', 'team']) {
    const loadingFile = join(appDir, screen, 'loading.tsx');
    assert.ok(existsSync(loadingFile), `${screen}/loading.tsx gives a loading state`);
    assert.ok(readFileSync(loadingFile, 'utf8').includes('LoadingCard'));
  }
  assert.ok(existsSync(join(appDir, 'api/setup/route.ts')), 'the setup route exists');
});

test('F65-A1: the setup route answers not found for a company whose app is off', async () => {
  const h = makeHarness();
  h.verifier.tokens.get(TOKEN_A)!.app_on = false;
  for (const [method, handler, body] of [['GET', h.route.get, undefined], ['PATCH', h.route.patch, '{"look":"light"}']] as const) {
    const response = await handler(new Request(`${APP}${SETUP_ROUTE}`, { method, headers: header(), body }));
    assert.equal(response.status, 404, method);
  }
  assert.deepEqual(h.source.calls, [], 'no stored record is read');
});
