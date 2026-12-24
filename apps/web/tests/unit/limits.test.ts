import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DAILY_LIMIT_LINE,
  DEFAULT_DAILY_LIMITS,
  InMemoryRateLimiter,
  RATE_LIMIT_RULES,
  RESET_LINE,
  SLOW_DOWN_LINE,
  dailyLimitPlainLine,
  evaluateDailyLimit,
  keeperRunWithDailyLimits,
  normalizeDailyLimits,
  rateLimitKey,
  resolveDailyLimits,
  toDailyCaps,
  todayLimitsLines,
} from '../../src/lib/limits';
import {
  createInMemoryJobStore,
  createJob,
  easternDay,
  utcSeconds,
  type JobRow,
  type JobRunner,
} from '../../src/lib/jobs';
import {
  KEEPER_STOPPED_SECONDS,
  alertsForSnapshot,
  buildHealthSnapshot,
  canOpenHealthPage,
  evaluateKeeperHealth,
  loadHealthSnapshot,
  parseSupportIds,
  sendSupportAlert,
  supportDirectory,
  validateSupportDirectory,
  type HealthAlert,
  type HealthSnapshot,
} from '../../src/lib/usage';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { loadHealthPageModel } from '../../src/app/health/loader';
import { makeTodayLimitsHandler } from '../../src/app/health/today/handler';
import { TodayLimits, type TodayLimitsData } from '../../src/components/limits/TodayLimits';
import { HealthView } from '../../src/components/limits/HealthView';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const runbook = readFileSync(join(repoRoot, 'docs/RUNBOOK.md'), 'utf8');

const T0 = new Date('2026-12-23T05:00:00Z');
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const A = 'company_demo_a';
const B = 'company_demo_b';

async function seedQueued(
  store: ReturnType<typeof createInMemoryJobStore>,
  companyId: string,
  kind: JobRow['kind'],
  requestKey: string,
  nowSeconds = 0,
): Promise<JobRow> {
  const { job } = await createJob(store, { company_id: companyId, kind, request_key: requestKey }, at(nowSeconds));
  return job;
}

type Claims = { company_id: string; owner_id: string; role: 'owner' | 'member'; expires_at: string; app_on?: boolean };

function verifierFor(claimsByToken: Record<string, Claims>): SessionVerifier {
  return {
    async verify(token: string) {
      const claims = claimsByToken[token];
      return claims ? { ok: true as const, claims: { app_on: true, ...claims } } : { ok: false as const };
    },
  };
}

function getRequest(token?: string, cookie?: string): Request {
  const headers: Record<string, string> = {};
  if (token) headers['x-ufa-session'] = token;
  if (cookie) headers.cookie = cookie;
  return new Request('https://studio.example.test/health/today', { headers });
}

type TodayLimitsBody = {
  ok: boolean;
  day?: string;
  usage?: { company_id: string; jobs_started: number; sandbox_seconds: number; pictures: number };
  limits?: { jobs: number | null; sandbox_minutes: number | null; pictures: number | null };
  rows?: Array<{ key: string; label: string; used: number; cap: number | null; at_cap: boolean; line: string | null }>;
  plain_line?: string | null;
  reset_line?: string;
};

// ---------------------------------------------------------------------------
// F111-A1 — a company at its daily cap gets the plain line and no new job
// starts; another company is not affected.
// ---------------------------------------------------------------------------

test('F111-A1: a company at its daily cap gets the plain line and starts no new job; another company is unaffected', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: false },
      { company_id: B, app_on: false },
    ],
  });
  const a1 = await seedQueued(store, A, 'light', 'req_a1', 0);
  const a2 = await seedQueued(store, A, 'light', 'req_a2', 1);
  const b1 = await seedQueued(store, B, 'light', 'req_b1', 2);
  const started: string[] = [];
  const runner: JobRunner = async (job) => {
    started.push(job.job_id);
    return { state: 'done' };
  };

  const result = await keeperRunWithDailyLimits(
    { store, runner, timedEngine: false, now: () => at(5) },
    { overrides: { [A]: { jobs: 1 } } },
  );

  assert.equal(result.status, 'ok');
  assert.deepEqual(started, [a1.job_id, b1.job_id], 'A started one job; the capped job did not start; B ran');
  assert.equal(DAILY_LIMIT_LINE, "You have reached today's limit. It resets at midnight Eastern.");
  assert.equal(result.waiting.find((entry) => entry.job_id === a2.job_id)?.reason, DAILY_LIMIT_LINE);

  const storedA2 = (await store.getJob(a2.job_id)) as JobRow;
  assert.equal(storedA2.state, 'queued');
  assert.equal(storedA2.reason, DAILY_LIMIT_LINE);
  assert.equal(storedA2.attempts, 0, 'the capped job was never claimed');
  assert.equal((await store.getJob(a1.job_id))?.state, 'done');
  assert.equal((await store.getJob(b1.job_id))?.state, 'done', 'the other company is not affected');

  const day = easternDay(at(5));
  const usageA = await store.getDailyUsage(A, day);
  const usageB = await store.getDailyUsage(B, day);
  assert.equal(usageA.jobs_started, 1);
  assert.equal(usageB.jobs_started, 1);

  // The owner's plain line and the rows of Today's limits.
  const limitsA = resolveDailyLimits(A, { overrides: { [A]: { jobs: 1 } } });
  assert.equal(evaluateDailyLimit(limitsA, usageA, 'job').allowed, false);
  assert.equal(evaluateDailyLimit(limitsA, usageA, 'job').line, DAILY_LIMIT_LINE);
  const rowsA = todayLimitsLines(limitsA, usageA);
  assert.equal(rowsA.find((row) => row.key === 'jobs')?.at_cap, true);
  assert.equal(dailyLimitPlainLine(rowsA), DAILY_LIMIT_LINE);

  const limitsB = resolveDailyLimits(B, { overrides: { [A]: { jobs: 1 } } });
  assert.equal(evaluateDailyLimit(limitsB, usageB, 'job').allowed, true);
  assert.equal(dailyLimitPlainLine(todayLimitsLines(limitsB, usageB)), null);
});

test('F111-A1: builder minutes and pictures caps each give the plain line, and a heavy job waits at the builder cap', async () => {
  assert.deepEqual(DEFAULT_DAILY_LIMITS, { jobs: 100, sandbox_minutes: 120, pictures: 50 });
  assert.deepEqual(toDailyCaps({ jobs: 2, sandbox_minutes: 10, pictures: 1 }), {
    jobs: 2,
    sandbox_seconds: 600,
    pictures: 1,
  });
  assert.throws(() => normalizeDailyLimits({ jobs: -1 }), /whole number/);
  assert.throws(() => normalizeDailyLimits({ sandbox_minutes: 1.5 }), /whole number/);
  assert.throws(() => normalizeDailyLimits({ pictures: Number.NaN }), /whole number/);

  const limits = normalizeDailyLimits({ jobs: 10, sandbox_minutes: 1, pictures: 2 });
  const atSandboxCap = { company_id: A, day: '2026-12-23', jobs_started: 1, sandbox_seconds: 60, pictures: 0 };
  assert.equal(evaluateDailyLimit(limits, atSandboxCap, 'heavy').reached, 'sandbox_minutes');
  assert.equal(evaluateDailyLimit(limits, atSandboxCap, 'heavy').line, DAILY_LIMIT_LINE);
  assert.equal(evaluateDailyLimit(limits, atSandboxCap, 'job').allowed, true, 'a talking turn is not a builder minute');

  const atPictureCap = { ...atSandboxCap, sandbox_seconds: 0, pictures: 2 };
  assert.equal(evaluateDailyLimit(limits, atPictureCap, 'picture').reached, 'pictures');
  assert.equal(evaluateDailyLimit(limits, atPictureCap, 'picture').line, DAILY_LIMIT_LINE);
  assert.equal(evaluateDailyLimit(limits, atPictureCap, 'job').allowed, true);

  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: false },
      { company_id: B, app_on: false },
    ],
  });
  await store.bumpDailyUsage(A, easternDay(at(0)), { sandbox_seconds: 60 });
  const heavyA = await seedQueued(store, A, 'heavy', 'req_heavy_a', 0);
  const heavyB = await seedQueued(store, B, 'heavy', 'req_heavy_b', 1);
  const started: string[] = [];
  const run = await keeperRunWithDailyLimits(
    {
      store,
      runner: async (job) => {
        started.push(job.job_id);
        return { state: 'done' };
      },
      timedEngine: false,
      now: () => at(5),
    },
    { defaults: { jobs: 10, sandbox_minutes: 1, pictures: 2 } },
  );
  assert.deepEqual(started, [heavyB.job_id], 'B built; A waited at its builder-minute cap');
  assert.equal(run.waiting.find((entry) => entry.job_id === heavyA.job_id)?.reason, DAILY_LIMIT_LINE);
  assert.equal((await store.getJob(heavyA.job_id))?.state, 'queued');
});

test('F111-A1: Today\'s limits draws use against caps and the plain line at a cap', () => {
  const capData: TodayLimitsData = {
    day: '2026-12-23',
    rows: [
      { key: 'jobs', label: 'Jobs', used: 5, cap: 5, at_cap: true, line: DAILY_LIMIT_LINE },
      { key: 'sandbox_minutes', label: 'Builder minutes', used: 2, cap: 10, at_cap: false, line: null },
      { key: 'pictures', label: 'Pictures', used: 0, cap: null, at_cap: false, line: null },
    ],
    plain_line: DAILY_LIMIT_LINE,
    reset_line: RESET_LINE,
  };
  const html = renderToStaticMarkup(createElement(TodayLimits, { data: capData })).replace(/&#x27;/g, "'");
  assert.ok(html.includes("Today's limits"));
  assert.ok(html.includes('Jobs'));
  assert.ok(html.includes('5 of 5'));
  assert.ok(html.includes('limit reached'));
  assert.ok(html.includes(DAILY_LIMIT_LINE));
  assert.ok(html.includes(RESET_LINE));
  assert.ok(html.includes('0 of no limit'));

  const underData: TodayLimitsData = {
    ...capData,
    rows: capData.rows.map((row) => ({ ...row, at_cap: false, line: null })),
    plain_line: null,
  };
  const underHtml = renderToStaticMarkup(createElement(TodayLimits, { data: underData }));
  assert.equal(underHtml.includes(DAILY_LIMIT_LINE), false);
  assert.equal(underHtml.includes('limit reached'), false);

  const loadingHtml = renderToStaticMarkup(createElement(TodayLimits, {})).replace(/&#x27;/g, "'");
  assert.ok(loadingHtml.includes("Loading today's limits"));
});

test('today\'s limits route: the company comes from the session only, the plain line shows at cap, and no session gets no data', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: true },
    ],
  });
  const day = easternDay(at(0));
  await store.bumpDailyUsage(A, day, { jobs: 1, sandbox_seconds: 300, pictures: 2 });
  const verifier = verifierFor({
    tok_off: { company_id: B, owner_id: 'owner_b', role: 'owner', expires_at: utcSeconds(at(3600)), app_on: false },
    tok_a: { company_id: A, owner_id: 'owner_a', role: 'owner', expires_at: utcSeconds(at(3600)), app_on: true },
    tok_b: { company_id: B, owner_id: 'owner_b', role: 'owner', expires_at: utcSeconds(at(3600)), app_on: true },
    tok_frozen: { company_id: A, owner_id: 'owner_a', role: 'owner', expires_at: utcSeconds(at(3600)), app_on: false },
  });
  const handler = makeTodayLimitsHandler({
    verifier,
    store,
    now: () => at(0),
  });
  store.dailyCaps.set(A, { jobs: 1, sandbox_seconds: 301, pictures: 2 }); // as the admin console stores them

  const resA = await handler(getRequest('tok_a'));
  assert.equal(resA.status, 200);
  const bodyA = (await resA.json()) as TodayLimitsBody;
  assert.equal(bodyA.ok, true);
  assert.equal(bodyA.day, day);
  assert.equal(bodyA.usage?.company_id, A);
  assert.equal(bodyA.usage?.jobs_started, 1);
  assert.equal(bodyA.plain_line, DAILY_LIMIT_LINE);
  assert.equal(bodyA.reset_line, RESET_LINE);
  const jobsRow = bodyA.rows?.find((row) => row.key === 'jobs');
  assert.equal(jobsRow?.at_cap, true);
  assert.equal(jobsRow?.line, DAILY_LIMIT_LINE);
  assert.equal(bodyA.rows?.find((row) => row.key === 'pictures')?.at_cap, true);
  assert.equal(bodyA.rows?.find((row) => row.key === 'sandbox_minutes')?.at_cap, false);

  const resB = await handler(new Request('https://studio.example.test/health/today?company_id=' + A, {
    headers: { 'x-ufa-session': 'tok_b' },
  }));
  assert.equal(resB.status, 200);
  const bodyB = (await resB.json()) as TodayLimitsBody;
  assert.equal(bodyB.usage?.company_id, B, 'a query value never changes the company');
  assert.equal(bodyB.usage?.jobs_started, 0);
  assert.equal(bodyB.plain_line, null, 'another company is not affected');

  const cookieValue = Buffer.from(JSON.stringify({ access_token: 'tok_a', refresh_token: null }), 'utf8').toString('base64url');
  const resCookie = await handler(getRequest(undefined, `ufa_session=${cookieValue}`));
  assert.equal(resCookie.status, 200, 'a top-page session cookie works');
  assert.equal(((await resCookie.json()) as TodayLimitsBody).usage?.company_id, A);

  const noSession = await handler(new Request('https://studio.example.test/health/today'));
  assert.equal(noSession.status, 401);
  assert.equal(((await noSession.json()) as { ok: boolean }).ok, false);
  assert.equal((await handler(getRequest('tok_off'))).status, 404, 'F65-A1: not found while the app is off');
  const badSession = await handler(getRequest('not_a_token'));
  assert.equal(badSession.status, 401);
  assert.equal(((await badSession.json()) as { ok: boolean }).ok, false);

  assert.equal((await handler(getRequest('tok_frozen'))).status, 404, 'a frozen company\'s live session is refused');

  const unconfigured = makeTodayLimitsHandler({ verifier: null, store: null });
  assert.equal((await unconfigured(getRequest())).status, 401, 'no session is refused before the settings are read');
  assert.equal((await unconfigured(getRequest('tok_a'))).status, 503);
});

// ---------------------------------------------------------------------------
// F111-A2 — the Health page shows a stopped keeper within two minutes.
// ---------------------------------------------------------------------------

test('F111-A2: a stopped keeper shows within two minutes; a healthy keeper, a stopped keeper with no job and expired leases read right', async () => {
  assert.equal(KEEPER_STOPPED_SECONDS, 120);
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: true }] });
  const queued = await seedQueued(store, A, 'light', 'req_keeper_stale', 0);

  // With no job at all, only the keeper's own beat can say it stopped.
  const empty = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  assert.equal((await loadHealthSnapshot(empty, at(0))).keeper.state, 'stopped', 'a keeper that never ran');
  await empty.recordKeeperBeat(utcSeconds(at(0)));
  assert.equal((await loadHealthSnapshot(empty, at(119))).keeper.state, 'beating');
  const silent = await loadHealthSnapshot(empty, at(120));
  assert.deepEqual([silent.keeper.state, silent.keeper.stopped_reason], ['stopped', 'no_beat']);
  assert.equal(silent.keeper.line, 'Keeper stopped. It last ran 2 minutes ago.');
  assert.equal(alertsForSnapshot(silent).length, 1);

  const justRan = (seconds: number) => utcSeconds(at(seconds - 1));
  assert.equal(evaluateKeeperHealth([queued], at(119), justRan(119)).state, 'beating', 'one minute fifty-nine is not yet stopped');
  const stopped = evaluateKeeperHealth([queued], at(120), justRan(120));
  assert.equal(stopped.state, 'stopped', 'two minutes without the keeper starting a queued job shows stopped');
  assert.ok(stopped.line.startsWith('Keeper stopped.'));
  assert.equal(stopped.stopped_reason, 'queued_job_stale');

  // A capped job waiting with a reason is not keeper work; the keeper is not called stopped.
  const capped: JobRow = { ...queued, job_id: 'job_capped_demo', reason: DAILY_LIMIT_LINE };
  assert.equal(evaluateKeeperHealth([capped], at(600), justRan(600)).state, 'beating');

  // A running job whose lease ran out two minutes ago and was never taken back.
  const running: JobRow = {
    ...queued,
    job_id: 'job_running_demo',
    state: 'running',
    reason: null,
    attempts: 1,
    lease_expires_at: utcSeconds(at(0)),
    heartbeat_at: utcSeconds(at(-90)),
    updated_at: utcSeconds(at(0)),
  };
  assert.equal(evaluateKeeperHealth([running], at(119), justRan(119)).state, 'beating');
  const leaseStopped = evaluateKeeperHealth([running], at(120), justRan(120));
  assert.equal(leaseStopped.state, 'stopped');
  assert.equal(leaseStopped.stopped_reason, 'lease_expired');
  assert.ok(leaseStopped.line.startsWith('Keeper stopped.'));

  // The Health page's own loader + view: show stopped within two minutes.
  const verifier = verifierFor({
    support_tok: { company_id: A, owner_id: 'support_1', role: 'owner', expires_at: utcSeconds(at(3600)), app_on: true },
    owner_tok: { company_id: A, owner_id: 'owner_1', role: 'owner', expires_at: utcSeconds(at(3600)), app_on: true },
  });
  const supportIds = parseSupportIds(' support_1 ');
  const ready = await loadHealthPageModel(
    new Request('https://studio.example.test/health', { headers: { 'x-ufa-session': 'support_tok' } }),
    { verifier, store, now: () => at(120), supportIds },
  );
  assert.equal(ready.state, 'ready');
  if (ready.state === 'ready') {
    assert.equal(ready.snapshot.keeper.state, 'stopped');
    assert.equal(ready.alerts.length, 1);
  }
  const html = renderToStaticMarkup(createElement(HealthView, { model: ready }));
  assert.ok(html.includes('Keeper stopped.'));
  assert.ok(html.includes('data-keeper-state="stopped"'));
  assert.ok(html.includes('Queued: 1'));
  assert.ok(html.includes('Stuck: 1'));
  assert.ok(html.includes('Sent to BlackCEO support only.'));

  const forbidden = await loadHealthPageModel(
    new Request('https://studio.example.test/health', { headers: { 'x-ufa-session': 'owner_tok' } }),
    { verifier, store, now: () => at(120), supportIds },
  );
  assert.equal(forbidden.state, 'forbidden');
  const forbiddenHtml = renderToStaticMarkup(createElement(HealthView, { model: forbidden }));
  assert.ok(forbiddenHtml.includes('BlackCEO support only'));
  assert.equal(forbiddenHtml.includes(A), false, 'no company data for a non-support caller');

  const signedOut = await loadHealthPageModel(new Request('https://studio.example.test/health'), {
    verifier,
    store,
    now: () => at(120),
  });
  assert.equal(signedOut.state, 'signed_out');
  const signedOutHtml = renderToStaticMarkup(createElement(HealthView, { model: signedOut }));
  assert.ok(signedOutHtml.includes('Sign in with a BlackCEO support account'));
  assert.equal(signedOutHtml.includes(A), false);

  const unavailable = await loadHealthPageModel(new Request('https://studio.example.test/health'), {
    verifier: null,
    store: null,
  });
  assert.equal(unavailable.state, 'unavailable');
});

test('F111-A2: the health snapshot counts jobs, stuck jobs, sandboxes and today\'s use per company', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: false },
    ],
  });
  const q1 = await seedQueued(store, A, 'light', 'req_h_q1', 0);
  const q2 = await seedQueued(store, A, 'heavy', 'req_h_q2', 0);
  const running = await store.claimQueued(q2.job_id, A, 0, utcSeconds(at(0)), utcSeconds(at(90)), null);
  assert.ok(running);

  const failRecent = await seedQueued(store, A, 'light', 'req_h_fail', 0);
  await store.transition(
    failRecent.job_id,
    { company_id: A, state: 'queued', attempts: 0 },
    { state: 'failed', reason: 'failed in a test', updated_at: utcSeconds(at(10)) },
  );
  // F98 holds one heavy job per company, so the waiting job is light while q2 holds the heavy slot.
  const waiting = await seedQueued(store, A, 'light', 'req_h_wait', 0);
  await store.claimQueued(waiting.job_id, A, 0, utcSeconds(at(0)), utcSeconds(at(90)), null);
  await store.transition(
    waiting.job_id,
    { company_id: A, state: 'running', attempts: 1 },
    { state: 'waiting', waiting_on: 'approval', reason: 'Waiting for your yes.', lease_expires_at: null, updated_at: utcSeconds(at(10)) },
  );

  const day = easternDay(at(50));
  await store.bumpDailyUsage(A, day, { jobs: 3, sandbox_seconds: 600, pictures: 2 });
  await store.recordKeeperBeat(utcSeconds(at(40)));
  const loaded = await loadHealthSnapshot(store, at(50));
  assert.equal(loaded.keeper.state, 'beating');
  assert.equal(loaded.jobs.queued, 1);
  assert.equal(loaded.jobs.running, 1);
  assert.equal(loaded.jobs.waiting, 1);
  assert.equal(loaded.jobs.stuck, 0);
  assert.equal(loaded.jobs.failed_last_hour, 1);
  assert.equal(loaded.sandboxes_running, 1, 'one running heavy job is one sandbox');
  assert.deepEqual(
    loaded.companies.map((company) => [company.company_id, company.jobs_started, company.sandbox_seconds, company.pictures]),
    [
      [A, 3, 600, 2],
      [B, 0, 0, 0],
    ],
  );
  assert.deepEqual(loaded.total_today, { jobs_started: 3, sandbox_seconds: 600, pictures: 2 });

  const usageRows = [
    { company_id: A, day, jobs_started: 3, sandbox_seconds: 600, pictures: 2 },
    { company_id: B, day, jobs_started: 0, sandbox_seconds: 0, pictures: 0 },
  ];
  const rebuilt = buildHealthSnapshot({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: false },
    ],
    jobs: await store.listJobs({}),
    usages: usageRows,
    now: at(50),
    last_beat: utcSeconds(at(40)),
  });
  assert.deepEqual(rebuilt, loaded);

  // At 100 seconds the running lease (T0+90) has expired: stuck, while the keeper is still inside two minutes.
  const at100 = evaluateKeeperHealth(await store.listJobs({}), at(100), utcSeconds(at(90)));
  assert.equal(at100.state, 'beating');
  const snapshot100 = buildHealthSnapshot({
    companies: [{ company_id: A, app_on: true }],
    jobs: await store.listJobs({}),
    usages: usageRows,
    now: at(100),
    last_beat: utcSeconds(at(90)),
  });
  assert.equal(snapshot100.jobs.stuck, 1);
  assert.equal(q1.state, 'queued');
  assert.equal(q2.job_id, running.job_id);
});

// ---------------------------------------------------------------------------
// F111-A3 — no alert is sent to anyone outside BlackCEO support.
// ---------------------------------------------------------------------------

test('F111-A3: no alert is sent to anyone outside BlackCEO support', async () => {
  const snapshot: HealthSnapshot = {
    checked_at: utcSeconds(at(120)),
    keeper: {
      state: 'stopped',
      line: 'Keeper stopped. A queued job has waited 2 minutes.',
      last_seen_at: utcSeconds(at(0)),
      stopped_reason: 'queued_job_stale',
    },
    jobs: { queued: 1, running: 0, waiting: 0, stuck: 1, failed_last_hour: 0 },
    sandboxes_running: 0,
    companies: [{ company_id: A, app_on: true, jobs_started: 0, sandbox_seconds: 0, pictures: 0 }],
    total_today: { jobs_started: 0, sandbox_seconds: 0, pictures: 0 },
  };

  const alerts = alertsForSnapshot(snapshot);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'keeper_stopped');
  assert.equal(alerts[0].audience, 'blackceo_support');
  assert.deepEqual(alertsForSnapshot({ ...snapshot, keeper: { ...snapshot.keeper, state: 'beating' } }), []);

  const sent: Array<{ alert: HealthAlert; recipients: readonly { recipient_id: string; kind: string }[] }> = [];
  const sink = {
    send(alert: HealthAlert, recipients: readonly { recipient_id: string; kind: string }[]) {
      sent.push({ alert, recipients: recipients.map((recipient) => ({ ...recipient })) });
    },
  };

  const directory = supportDirectory(['support_demo_1', 'support_demo_2']);
  const result = await sendSupportAlert(sink, directory, alerts[0]);
  assert.deepEqual(result, { sent: 2, recipients: ['support_demo_1', 'support_demo_2'] });
  assert.equal(sent.length, 1);
  for (const recipient of sent[0].recipients) assert.equal(recipient.kind, 'blackceo_support');

  // A directory that names an owner, a member or a company is refused whole:
  // nothing is sent to anyone, not even to the support entries.
  for (const bad of [
    { recipient_id: 'owner_demo_1', kind: 'owner' },
    { recipient_id: 'member_demo_1', kind: 'member' },
    { recipient_id: A, kind: 'client' },
    { recipient_id: 'support_demo_3', kind: 'blackceo_support_guess' },
    { recipient_id: '   ', kind: 'blackceo_support' },
  ]) {
    await assert.rejects(
      () => sendSupportAlert(sink, [...directory, bad], alerts[0]),
      /BlackCEO support accounts only/,
      `refused directory entry ${bad.kind}`,
    );
  }
  assert.equal(sent.length, 1, 'nothing was sent to anyone from a refused directory');
  assert.throws(() => validateSupportDirectory([{ recipient_id: 'owner_demo_1', kind: 'owner' }]), /BlackCEO support accounts only/);

  await assert.rejects(
    () => sendSupportAlert(sink, directory, { ...alerts[0], audience: 'clients' as unknown as HealthAlert['audience'] }),
    /BlackCEO support accounts only/,
  );
  assert.equal(sent.length, 1);

  assert.deepEqual(await sendSupportAlert(sink, [], alerts[0]), { sent: 0, recipients: [] });
  assert.equal(sent.length, 1);

  // No transport sits in these modules: sending is only through the handed-in sink.
  for (const file of ['limits.ts', 'usage.ts']) {
    const source = readFileSync(join(repoRoot, 'apps/web/src/lib', file), 'utf8');
    assert.equal(/\bfetch\s*\(/.test(source), false, `${file} makes no network call`);
    assert.equal(/node:https?|axios|nodemailer|telegram|twilio/i.test(source), false, `${file} has no message transport`);
  }
});

// ---------------------------------------------------------------------------
// F111-A4 — the runbook: steps in order, what a restore does not bring back,
// and the NOT DONE drill line the build never fills in.
// ---------------------------------------------------------------------------

test('F111-A4: the runbook holds the restore steps in order, the uploaded-files limit and the NOT DONE drill line', () => {
  const steps = [
    '1. **Pause new work.**',
    '2. **Restore the Test database from its backup.**',
    '3. **Apply the migrations.**',
    '4. **Check the database.**',
    '5. **Turn the kill switch off.**',
    '6. **Write down what does not match.**',
  ];
  let last = -1;
  for (const step of steps) {
    const index = runbook.indexOf(step);
    assert.ok(index > last, `${step} is present and in order`);
    last = index;
  }

  assert.match(runbook, /does not bring back uploaded files/i);
  assert.match(runbook, /Uploaded files live in\s+Supabase Storage/i);
  assert.match(runbook, /not part of a database backup/i);
  assert.match(runbook, /after the restore point is not\s+brought back/i);
  assert.match(runbook, /no second copy of files is kept/i);

  const drillLines = runbook
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('Restore drill on Test:'));
  assert.equal(drillLines.length, 1, 'one dated line for the drill');
  assert.match(drillLines[0], /date: NOT DONE/);
  assert.match(drillLines[0], /result: NOT DONE/);
  assert.doesNotMatch(drillLines[0], /\d{4}-\d{2}-\d{2}/, 'the build never fills the date in');
  assert.match(runbook, /Trevor does this drill once on the Test project/);
  assert.match(runbook, /never fills this date in/);

  // No operator path is written into the runbook.
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  assert.equal(runbook.includes(volumeRoot), false);
  assert.equal(runbook.includes(homeRoot), false);
});

// ---------------------------------------------------------------------------
// Support access and the Design 9 rate limits.
// ---------------------------------------------------------------------------

test('Health page access is BlackCEO support only and support ids parse cleanly', () => {
  assert.deepEqual(parseSupportIds(' support_1 , support_2,,support_1 '), ['support_1', 'support_2']);
  assert.deepEqual(parseSupportIds(undefined), []);
  assert.deepEqual(parseSupportIds(''), []);
  assert.equal(canOpenHealthPage({ owner_id: 'support_1', role: 'support' }), true);
  assert.equal(canOpenHealthPage({ owner_id: 'owner_1', role: 'owner' }), false);
  assert.equal(canOpenHealthPage({ owner_id: 'member_1', role: 'member' }), false);
  assert.equal(canOpenHealthPage({ owner_id: 'owner_1', role: 'owner' }, { supportIds: ['owner_1'] }), true);
  assert.equal(canOpenHealthPage({ owner_id: 'owner_2', role: 'owner' }, { supportIds: ['owner_1'] }), false);
  assert.equal(canOpenHealthPage(null), false);
  assert.equal(canOpenHealthPage({ owner_id: '', role: 'support' }), false);
});

test('rate limits carry Design 9 defaults and over the limit gives the plain slow down line', () => {
  assert.deepEqual(RATE_LIMIT_RULES.interface_per_minute, { limit: 60, window_seconds: 60 });
  assert.deepEqual(RATE_LIMIT_RULES.pass_trades_per_minute, { limit: 5, window_seconds: 60 });
  assert.deepEqual(RATE_LIMIT_RULES.sign_in_codes_per_email_per_hour, { limit: 3, window_seconds: 3600 });
  assert.ok(SLOW_DOWN_LINE.toLowerCase().includes('slow down'));

  let now = 1_000_000;
  const limiter = new InMemoryRateLimiter(() => now);
  for (let i = 0; i < 60; i += 1) {
    assert.equal(limiter.take('interface_per_minute', A).allowed, true);
  }
  const over = limiter.take('interface_per_minute', A);
  assert.equal(over.allowed, false);
  assert.equal(over.line, SLOW_DOWN_LINE);
  assert.ok(over.retry_after_seconds > 0);
  assert.equal(limiter.take('interface_per_minute', B).allowed, true, 'another company is not affected');
  now += 60_000;
  assert.equal(limiter.take('interface_per_minute', A).allowed, true, 'a new minute starts again');

  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.take('pass_trades_per_minute', 'box_demo_1').allowed, true);
  }
  assert.equal(limiter.take('pass_trades_per_minute', 'box_demo_1').allowed, false);
  assert.equal(limiter.take('pass_trades_per_minute', 'box_demo_2').allowed, true);

  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.take('sign_in_codes_per_email_per_hour', 'email_hash_demo_1').allowed, true);
  }
  const blocked = limiter.take('sign_in_codes_per_email_per_hour', 'email_hash_demo_1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.line, SLOW_DOWN_LINE);
  assert.equal(limiter.take('sign_in_codes_per_email_per_hour', 'email_hash_demo_2').allowed, true);
  assert.equal(rateLimitKey('interface_per_minute', A), `interface_per_minute:${A}`);
});
