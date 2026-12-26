import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createClient } from '@supabase/supabase-js';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DAILY_LIMIT_LINE,
  DEFAULT_GLOBAL_SANDBOX_CAP,
  REASON_FIRST_HEAVY,
  REASON_FREE_BUILDER,
  REASON_PICKED_UP,
  connectJobRunner,
  createInMemoryJobStore,
  createJob,
  createSupabaseJobStore,
  currentJobRunner,
  defaultTimedEngineSchedule,
  easternDay,
  failedJobWords,
  finishJob,
  heartbeatJob,
  keeperRun,
  requestJobStop,
  resumeWaitingJob,
  WORKS_WITHOUT_SIGN_IN,
  timedEngineRequestKey,
  toJobState,
  utcSeconds,
  type InMemoryJobStore,
  type JobOutcome,
  type JobRow,
  type JobRunContext,
  type JobRunner,
  type KeeperDeps,
  type TimedEngineSchedule,
} from '../../src/lib/jobs';
import { GET, POST } from '../../src/app/api/keeper/route';
import { createKeeperHandler, isVercelScheduler } from '../../src/app/api/keeper/route-factory';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const migrationSql = readFileSync(join(repoRoot, 'supabase/migrations/0003_jobs.sql'), 'utf8');
const vercelConfig = JSON.parse(readFileSync(join(repoRoot, 'apps/web/vercel.json'), 'utf8')) as {
  crons: Array<{ path: string; schedule: string }>;
};

const T0 = new Date('2026-12-23T05:00:00Z');
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const A = 'company_demo_a';
const B = 'company_demo_b';
const C = 'company_demo_c';
const D = 'company_demo_d';
const E = 'company_demo_e';

function keeper(
  store: InMemoryJobStore,
  runner: JobRunner,
  extra: Partial<KeeperDeps> = {},
  nowSeconds = 0,
): KeeperDeps {
  return {
    store,
    runner,
    timedEngine: false,
    now: () => at(nowSeconds),
    ...extra,
  };
}

const doneRunner = (log: string[] = []): JobRunner => async (job) => {
  log.push(job.job_id);
  return { state: 'done' };
};

async function seedQueued(
  store: InMemoryJobStore,
  companyId: string,
  kind: JobRow['kind'],
  requestKey: string,
  nowSeconds = 0,
  extra: { run_id?: string; chat_id?: string; payload?: Record<string, unknown> } = {},
): Promise<JobRow> {
  const { job } = await createJob(
    store,
    {
      company_id: companyId,
      kind,
      request_key: requestKey,
      run_id: extra.run_id ?? null,
      chat_id: extra.chat_id ?? null,
      payload: extra.payload,
    },
    at(nowSeconds),
  );
  return job;
}

async function seedRunning(
  store: InMemoryJobStore,
  companyId: string,
  kind: JobRow['kind'],
  requestKey: string,
  nowSeconds = 0,
  leaseSeconds = 90,
  extra: { run_id?: string; attempts?: number } = {},
): Promise<JobRow> {
  const job = await seedQueued(store, companyId, kind, requestKey, nowSeconds, { run_id: extra.run_id });
  const now = at(nowSeconds);
  const claimed = await store.claimQueued(
    job.job_id,
    companyId,
    0,
    utcSeconds(now),
    utcSeconds(new Date(now.getTime() + leaseSeconds * 1000)),
    null,
  );
  assert.ok(claimed, 'seeded job was claimed');
  if (extra.attempts && extra.attempts > 1) {
    await store.transition(
      job.job_id,
      { company_id: companyId, state: 'running', attempts: 1 },
      { attempts: extra.attempts },
    );
  }
  return (await store.getJob(job.job_id)) as JobRow;
}

function schedulerRequest(
  headers: Record<string, string>,
  url = 'https://studio.example.test/api/keeper',
  method = 'POST',
): Request {
  return new Request(url, { method, headers });
}

// ---------------------------------------------------------------------------
// F98-A1 — two keepers running at the same moment start a job once.
// ---------------------------------------------------------------------------

test('F98-A1: two keepers at the same moment start one job once', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedQueued(store, A, 'light', 'req_f98_a1', 0);
  let starts = 0;
  let active = 0;
  let maxActive = 0;
  const runner: JobRunner = async () => {
    starts += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
    active -= 1;
    return { state: 'done' };
  };

  const [first, second] = await Promise.all([
    keeperRun(keeper(store, runner, {}, 1)),
    keeperRun(keeper(store, runner, {}, 1)),
  ]);

  assert.equal(starts, 1, 'the stand-in engine ran the job once');
  assert.equal(maxActive, 1, 'never two attempts at once');
  assert.equal(first.started.length + second.started.length, 1, 'only one keeper reported it started');
  const started = [...first.started, ...second.started][0];
  assert.equal(started.job_id, job.job_id);
  assert.equal(started.state, 'done');

  const final = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(final.state, 'done');
  assert.equal(final.attempts, 1, 'claimed once');
  assert.equal(final.lease_expires_at, null);
  assert.equal(toJobState(final).state, 'done');
});

test('F98-A1: two keepers at the same moment start one heavy job per company', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const first = await seedQueued(store, A, 'heavy', 'req_f98_two_heavy_1', 0);
  const second = await seedQueued(store, A, 'heavy', 'req_f98_two_heavy_2', 1);
  let activeForA = 0;
  let maxActiveForA = 0;
  const runner: JobRunner = async () => {
    activeForA += 1;
    maxActiveForA = Math.max(maxActiveForA, activeForA);
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
    activeForA -= 1;
    return { state: 'running' };
  };

  const [run1, run2] = await Promise.all([
    keeperRun(keeper(store, runner, {}, 1)),
    keeperRun(keeper(store, runner, {}, 1)),
  ]);

  assert.ok(maxActiveForA <= 1, `at most one heavy job active for company A (was ${maxActiveForA})`);
  const started = [...run1.started, ...run2.started];
  assert.equal(started.length, 1, 'only one of the two keepers started a heavy job');
  assert.equal(started[0].job_id, first.job_id, 'the first queued heavy job started');
  const one = (await store.getJob(first.job_id)) as JobRow;
  const other = (await store.getJob(second.job_id)) as JobRow;
  assert.ok(one.state === 'running' || one.state === 'done', `the first heavy job ran (state=${one.state})`);
  assert.equal(other.state, 'queued', 'the second heavy job stayed queued');
  assert.equal(other.reason, REASON_FIRST_HEAVY);
  assert.equal(other.reason, 'waiting for the first to finish');
  assert.equal(other.attempts, 0, 'the second heavy job was never claimed');
  assert.equal(one.attempts, 1, 'the first heavy job was claimed once');
});

test('F98-A1: two keepers at once never put more than ten heavy jobs running across companies', async () => {
  const companyIds = Array.from({ length: 11 }, (_, index) => `company_demo_cap_${index + 1}`);
  const store = createInMemoryJobStore({
    companies: companyIds.map((companyId) => ({ company_id: companyId, app_on: false })),
  });
  for (let index = 0; index < companyIds.length; index += 1) {
    await seedQueued(store, companyIds[index], 'heavy', 'req_f98_cap_many', index);
  }
  let active = 0;
  let maxActive = 0;
  const runner: JobRunner = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
    active -= 1;
    return { state: 'running' };
  };

  const [run1, run2] = await Promise.all([
    keeperRun(keeper(store, runner, {}, 1)),
    keeperRun(keeper(store, runner, {}, 1)),
  ]);

  assert.ok(maxActive <= DEFAULT_GLOBAL_SANDBOX_CAP, `never more than ten heavy jobs active (was ${maxActive})`);
  const started = [...run1.started, ...run2.started];
  assert.ok(started.length >= 1, 'the keepers started some heavy jobs');
  assert.ok(started.length <= DEFAULT_GLOBAL_SANDBOX_CAP, `at most ten heavy jobs started (was ${started.length})`);
  const running = await store.listJobs({ states: ['running'], kind: 'heavy' });
  assert.ok(running.length <= DEFAULT_GLOBAL_SANDBOX_CAP, `at most ten heavy rows running (was ${running.length})`);
  assert.equal(running.length, started.length, 'every started heavy job is running');
  const queued = await store.listJobs({ states: ['queued'], kind: 'heavy' });
  assert.ok(queued.length >= 1, 'at least one heavy job waited');
  for (const job of queued) assert.equal(job.reason, REASON_FREE_BUILDER);
});

// ---------------------------------------------------------------------------
// F98-A2 — a job whose heartbeat stopped is taken back within two keeper runs
// and carried on from stored Results; no finished step runs twice.
// ---------------------------------------------------------------------------

class StandInEngine {
  readonly finished = new Map<string, string[]>();
  readonly stepRuns: string[] = [];
  readonly attemptsSeen: number[] = [];
  readonly reasonsSeen: Array<string | null> = [];
  readonly steps = ['step_1', 'step_2', 'step_3'];

  constructor(initial: Record<string, string[]> = {}) {
    for (const [key, steps] of Object.entries(initial)) this.finished.set(key, [...steps]);
  }

  runner: JobRunner = async (job: JobRow, ctx: JobRunContext): Promise<JobOutcome> => {
    const key = job.run_id ?? job.job_id;
    const done = new Set(this.finished.get(key) ?? []);
    this.attemptsSeen.push(job.attempts);
    this.reasonsSeen.push(job.reason);
    for (const step of this.steps) {
      if (done.has(step)) continue;
      this.stepRuns.push(`${step}:attempt_${job.attempts}`);
      done.add(step);
      this.finished.set(key, [...done]);
      await ctx.heartbeat();
    }
    return { state: 'done' };
  };
}

test('F98-A2: a stopped heartbeat is taken back within two keeper runs and finished steps never run twice', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const runId = 'run_demo_a2';
  const job = await seedRunning(store, A, 'heavy', 'req_f98_a2', 0, 90, { run_id: runId });
  // The worker died after writing the first step's stored Result at T0.
  const engine = new StandInEngine({ [runId]: ['step_1'] });
  engine.stepRuns.push('step_1:attempt_1');

  // First keeper run 60 seconds later: lease still alive, nothing taken back.
  const run1 = await keeperRun(keeper(store, engine.runner, {}, 60));
  assert.deepEqual(run1.reclaimed, [], 'a live lease is not taken back');
  assert.equal(engine.attemptsSeen.length, 0, 'no second attempt while the lease lives');
  const stillRunning = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stillRunning.state, 'running');
  assert.equal(stillRunning.attempts, 1);

  // Second keeper run 120 seconds after the last heartbeat: lease expired.
  const run2 = await keeperRun(keeper(store, engine.runner, {}, 120));
  assert.deepEqual(run2.reclaimed, [job.job_id], 'taken back within two keeper runs');
  assert.equal(run2.started.length, 1);
  assert.equal(run2.started[0].state, 'done');
  assert.deepEqual(engine.attemptsSeen, [2], 'a second attempt ran the job');
  assert.deepEqual(engine.reasonsSeen, [REASON_PICKED_UP], 'the pickup is shown in words');
  assert.deepEqual(engine.stepRuns, ['step_1:attempt_1', 'step_2:attempt_2', 'step_3:attempt_2']);

  const finished = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(finished.state, 'done');
  assert.equal(finished.attempts, 2);
  assert.equal(finished.lease_expires_at, null);
  const counts = new Map<string, number>();
  for (const entry of engine.stepRuns) {
    const step = entry.split(':')[0];
    counts.set(step, (counts.get(step) ?? 0) + 1);
  }
  for (const step of engine.steps) {
    assert.equal(counts.get(step), 1, `${step} ran exactly once across attempts`);
  }
  assert.equal(store.heartbeatsFor(job.job_id).length, 2, 'each finished step wrote a heartbeat');
});

test('F98-A2: a late heartbeat from a lost attempt renews nothing', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedRunning(store, A, 'heavy', 'req_f98_hb', 0);
  const renewed = await heartbeatJob(store, job.job_id, A, job.attempts, { now: () => at(30), leaseSeconds: 90 });
  assert.ok(renewed);
  assert.equal(renewed.heartbeat_at, utcSeconds(at(30)));
  assert.equal(renewed.lease_expires_at, utcSeconds(at(120)));
  assert.equal(store.heartbeatsFor(job.job_id).length, 1);
  const stale = await heartbeatJob(store, job.job_id, A, job.attempts + 1, { now: () => at(40), leaseSeconds: 90 });
  assert.equal(stale, null, 'a different attempt cannot renew the lease');
});

// ---------------------------------------------------------------------------
// F98-A3 — a second heavy job for the same company waits; a talking-only turn
// is answered while a heavy job runs.
// ---------------------------------------------------------------------------

test('F98-A3: second heavy job waits for the first, and a turn is answered while the heavy job runs', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const launched: string[] = [];
  const firstHeavy = await seedQueued(store, A, 'heavy', 'req_f98_heavy_1', 0, { run_id: 'run_h1' });
  const startFirst = await keeperRun(
    keeper(store, async (job) => {
      launched.push(job.job_id);
      return { state: 'running' };
    }, {}, 1),
  );
  assert.deepEqual(startFirst.started.map((entry) => entry.job_id), [firstHeavy.job_id]);
  assert.equal((await store.getJob(firstHeavy.job_id))?.state, 'running');

  const secondHeavy = await seedQueued(store, A, 'heavy', 'req_f98_heavy_2', 2, { run_id: 'run_h2' });
  const turn = await seedQueued(store, A, 'turn', 'req_f98_turn', 3, { chat_id: 'chat_demo_a' });
  const answered: string[] = [];
  const run = await keeperRun(
    keeper(store, async (job) => {
      answered.push(job.kind);
      return { state: 'done' };
    }, {}, 5),
  );

  assert.deepEqual(run.started.map((entry) => entry.job_id), [turn.job_id], 'only the talking turn started');
  assert.deepEqual(run.started.map((entry) => entry.kind), ['turn']);
  assert.deepEqual(answered, ['turn'], 'the turning-only turn was answered while heavy ran');
  const waitingEntry = run.waiting.find((entry) => entry.job_id === secondHeavy.job_id);
  assert.ok(waitingEntry, 'the second heavy job is reported waiting');
  assert.equal(waitingEntry.reason, REASON_FIRST_HEAVY);
  assert.equal(waitingEntry.reason, 'waiting for the first to finish');

  const waited = (await store.getJob(secondHeavy.job_id)) as JobRow;
  assert.equal(waited.state, 'queued', 'a cap wait stays queued (the contract has no waiting_on value for a slot)');
  assert.equal(waited.reason, 'waiting for the first to finish');
  assert.equal(waited.waiting_on, null);
  assert.equal(waited.attempts, 0, 'never claimed');
  assert.equal((await store.getJob(turn.job_id))?.state, 'done');
  assert.equal((await store.getJob(firstHeavy.job_id))?.state, 'running', 'the first heavy job was not disturbed');

  // Once the first heavy finishes, the second heavy starts on a later run.
  const finished = await finishJob(store, firstHeavy.job_id, A, 1, { state: 'done' }, { now: () => at(10) });
  assert.equal(finished?.state, 'done');
  const next = await keeperRun(keeper(store, async (job) => ({ state: 'done' }), {}, 20));
  assert.deepEqual(next.started.map((entry) => entry.job_id), [secondHeavy.job_id]);
  assert.equal((await store.getJob(secondHeavy.job_id))?.state, 'done');
  assert.equal((await store.getJob(secondHeavy.job_id))?.attempts, 1);
});

test('F98-A3: a heavy job that waits on the owner holds no slot, and taken up again it stands in line', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const first = await seedQueued(store, A, 'heavy', 'req_f98_appr_1', 0);
  const run1 = await keeperRun(
    keeper(store, async () => ({ state: 'waiting', waiting_on: 'approval', reason: 'Waiting for your yes.' }), {}, 1),
  );
  assert.equal(run1.started[0].state, 'waiting');
  assert.equal((await store.getJob(first.job_id))?.state, 'waiting');

  const second = await seedQueued(store, A, 'heavy', 'req_f98_appr_2', 2);
  const run2 = await keeperRun(keeper(store, async () => ({ state: 'running' }), {}, 5));
  assert.deepEqual(run2.started.map((entry) => entry.job_id), [second.job_id], 'nothing runs, so the second starts');

  // When the first is resumed (approval decided), it queues; the second still runs, and two never run at once.
  const resumed = await resumeWaitingJob(store, first.job_id, A, at(10));
  assert.equal(resumed?.state, 'queued');
  assert.equal(resumed?.waiting_on, null);
  const run3 = await keeperRun(keeper(store, doneRunner(), {}, 15));
  assert.deepEqual(run3.started, []);
  assert.equal((await store.getJob(first.job_id))?.reason, REASON_FIRST_HEAVY);
  assert.equal(await store.claimQueued(first.job_id, A, 1, at(16).toISOString(), at(99).toISOString(), null), null, 'the store refuses it too');
  await finishJob(store, second.job_id, A, 1, { state: 'done' }, { now: () => at(20) });
  const run4 = await keeperRun(keeper(store, doneRunner(), {}, 25));
  assert.deepEqual(run4.started.map((entry) => entry.job_id), [first.job_id]);
});

// ---------------------------------------------------------------------------
// F98-A4 — over the global cap, jobs wait in order and say "waiting for a free
// builder".
// ---------------------------------------------------------------------------

test('F98-A4: over the global cap heavy jobs wait in order and say waiting for a free builder', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: false },
      { company_id: B, app_on: false },
      { company_id: C, app_on: false },
      { company_id: D, app_on: false },
      { company_id: E, app_on: false },
    ],
  });
  assert.equal(DEFAULT_GLOBAL_SANDBOX_CAP, 10, 'Design 4 default cap is 10 sandboxes');
  const runningA = await seedRunning(store, A, 'heavy', 'req_f98_cap_a', 0, 600);
  const runningB = await seedRunning(store, B, 'heavy', 'req_f98_cap_b', 0, 600);
  const third = await seedQueued(store, C, 'heavy', 'req_f98_cap_c', 1);
  const fourth = await seedQueued(store, D, 'heavy', 'req_f98_cap_d', 2);
  const fifth = await seedQueued(store, E, 'heavy', 'req_f98_cap_e', 3);

  let starts = 0;
  const capped = await keeperRun(
    keeper(store, async () => {
      starts += 1;
      return { state: 'done' };
    }, { globalSandboxCap: 2 }, 10),
  );
  assert.equal(starts, 0, 'no job started over the cap');
  assert.deepEqual(capped.started, []);
  assert.deepEqual(capped.waiting.map((entry) => entry.job_id), [third.job_id, fourth.job_id, fifth.job_id]);
  for (const entry of capped.waiting) assert.equal(entry.reason, 'waiting for a free builder');
  for (const job of [third, fourth, fifth]) {
    const stored = (await store.getJob(job.job_id)) as JobRow;
    assert.equal(stored.state, 'queued');
    assert.equal(stored.reason, 'waiting for a free builder');
    assert.equal(stored.waiting_on, null);
    assert.equal(stored.attempts, 0);
  }

  // One sandbox frees up; the earliest job starts, the others keep waiting in order.
  await finishJob(store, runningA.job_id, A, 1, { state: 'done' }, { now: () => at(15) });
  const freed = await keeperRun(
    keeper(store, async (job) => {
      starts += 1;
      return job.job_id === third.job_id ? { state: 'running' } : { state: 'done' };
    }, { globalSandboxCap: 2 }, 20),
  );
  assert.equal(starts, 1, 'one job started');
  assert.deepEqual(freed.started.map((entry) => entry.job_id), [third.job_id], 'the earliest job started first');
  assert.deepEqual(freed.waiting.map((entry) => entry.job_id), [fourth.job_id, fifth.job_id]);
  assert.equal((await store.getJob(runningB.job_id))?.state, 'running');
  assert.equal((await store.getJob(third.job_id))?.state, 'running');
  assert.equal((await store.getJob(fourth.job_id))?.reason, REASON_FREE_BUILDER);
  assert.equal((await store.getJob(fifth.job_id))?.reason, REASON_FREE_BUILDER);
});

test('F98-A4: light and talking jobs do not take sandbox slots', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  await seedRunning(store, A, 'heavy', 'req_f98_slot_heavy', 0, 600);
  const light = await seedQueued(store, A, 'light', 'req_f98_slot_light', 1);
  const turn = await seedQueued(store, A, 'turn', 'req_f98_slot_turn', 2, { chat_id: 'chat_demo_a' });
  const run = await keeperRun(keeper(store, doneRunner(), { globalSandboxCap: 1 }, 5));
  assert.deepEqual(run.started.map((entry) => entry.job_id), [light.job_id, turn.job_id]);
});

// ---------------------------------------------------------------------------
// F98-A5 — the kill switch stops new work and reports "paused", never an error.
// ---------------------------------------------------------------------------

test('F98-A5: the kill switch stops new work and reports paused, never an error', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: true }] });
  const queued = await seedQueued(store, A, 'heavy', 'req_f98_pause_q', 0);
  const running = await seedRunning(store, A, 'heavy', 'req_f98_pause_r', 0, 10);
  let calls = 0;
  const run = await keeperRun(
    keeper(store, async () => {
      calls += 1;
      return { state: 'done' };
    }, { killSwitch: () => true, now: () => at(100) }, 100),
  );
  assert.equal(run.status, 'paused');
  assert.deepEqual(run.started, []);
  assert.deepEqual(run.reclaimed, []);
  assert.deepEqual(run.timed_queued, []);
  assert.equal(calls, 0);
  assert.equal((await store.getJob(queued.job_id))?.state, 'queued');
  assert.equal((await store.getJob(running.job_id))?.state, 'running', 'nothing is taken back or stopped while paused');
  assert.equal((await store.listJobs({ kind: 'light' })).length, 0, 'no timed tick was queued while paused');

  const failingSwitch = await keeperRun(
    keeper(store, async () => ({ state: 'done' }), {
      killSwitch: () => {
        throw new Error('switch unreadable');
      },
    }),
  );
  assert.equal(failingSwitch.status, 'paused', 'an unreadable switch holds everything paused');

  const handler = createKeeperHandler(keeper(store, async () => ({ state: 'done' }), { killSwitch: () => true }), {
    schedulerToken: 'cron_secret_test_f98',
  });
  const response = await handler(
    schedulerRequest({ 'x-vercel-cron': '1', authorization: 'Bearer cron_secret_test_f98' }),
  );
  assert.equal(response.status, 200, 'paused is a normal answer, not an error');
  const body = (await response.json()) as { status: string };
  assert.equal(body.status, 'paused');
  assert.equal((await store.getJob(queued.job_id))?.state, 'queued');
});

test('F98-A5: the production keeper route honours FUNNEL_STUDIO_PAUSED before the runner check', async () => {
  const previousSecret = process.env.CRON_SECRET;
  const previousPaused = process.env.FUNNEL_STUDIO_PAUSED;
  const token = 'cron_secret_test_f98_paused';
  try {
    connectJobRunner(null);
    process.env.CRON_SECRET = token;
    process.env.FUNNEL_STUDIO_PAUSED = '1';
    const response = await POST(schedulerRequest({ authorization: `Bearer ${token}` }));
    assert.equal(response.status, 200, 'a paused app answers normally, not unavailable');
    const body = (await response.json()) as { status: string; started: unknown[] };
    assert.equal(body.status, 'paused');
    assert.deepEqual(body.started, [], 'a paused app starts nothing');
  } finally {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
    if (previousPaused === undefined) delete process.env.FUNNEL_STUDIO_PAUSED;
    else process.env.FUNNEL_STUDIO_PAUSED = previousPaused;
    connectJobRunner(null);
  }
});

// ---------------------------------------------------------------------------
// F98-A6 — a caller who is not Vercel's scheduler cannot run the keeper.
// ---------------------------------------------------------------------------

test('F98-A6: only Vercel scheduler requests with the cron secret can run the keeper', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedQueued(store, A, 'light', 'req_f98_auth', 0);
  let runs = 0;
  const deps = keeper(store, async () => {
    runs += 1;
    return { state: 'done' };
  });
  const token = 'cron_secret_test_f98';
  const handler = createKeeperHandler(deps, { schedulerToken: token });
  const url = 'https://studio.example.test/api/keeper';

  const badRequests: Array<[string, Request]> = [
    ['no headers', schedulerRequest({}, url)],
    ['wrong bearer', schedulerRequest({ 'x-vercel-cron': '1', authorization: 'Bearer not-the-secret' }, url)],
    ['empty bearer', schedulerRequest({ 'x-vercel-cron': '1', authorization: 'Bearer ' }, url)],
    ['another scheme', schedulerRequest({ 'x-vercel-cron': '1', authorization: `Basic ${token}` }, url)],
    ['secret in query only', schedulerRequest({ 'x-vercel-cron': '1' }, `${url}?secret=${token}`)],
  ];
  for (const [label, request] of badRequests) {
    const response = await handler(request);
    assert.equal(response.status, 401, `${label} is refused`);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, 'unauthorized');
  }
  assert.equal(runs, 0, 'no refused caller ran the keeper');
  assert.equal((await store.getJob(job.job_id))?.state, 'queued', 'no refused caller touched the job');

  const unconfigured = createKeeperHandler(deps, { schedulerToken: '' });
  const closed = await unconfigured(
    schedulerRequest({ 'x-vercel-cron': '1', authorization: 'Bearer anything' }),
  );
  assert.equal(closed.status, 401, 'an unset secret admits nobody');
  assert.equal(
    isVercelScheduler(schedulerRequest({ authorization: `Bearer ${token}` }, url), token),
    true,
    'the bearer alone is enough',
  );
  assert.equal(
    isVercelScheduler(schedulerRequest({ 'x-vercel-cron': '0', authorization: `Bearer ${token}` }, url), token),
    true,
    'a scheduler header is not required',
  );
  assert.equal(isVercelScheduler(schedulerRequest({ 'x-vercel-cron': '1' }, url), token), false);
  assert.equal(isVercelScheduler(schedulerRequest({ authorization: `Bearer ${token}` }, url), ''), false);

  const allowed = await handler(
    schedulerRequest({ authorization: `Bearer ${token}` }, url),
  );
  assert.equal(allowed.status, 200);
  const result = (await allowed.json()) as { status: string; started: Array<{ job_id: string }> };
  assert.equal(result.status, 'ok');
  assert.equal(runs, 1, 'the scheduler ran the keeper once with the right bearer and no x-vercel-cron header');
  assert.deepEqual(result.started.map((entry) => entry.job_id), [job.job_id]);

  const secondJob = await seedQueued(store, A, 'light', 'req_f98_auth_2', 2);
  const withHeader = await handler(
    schedulerRequest({ 'x-vercel-cron': '1', authorization: `Bearer ${token}` }, url),
  );
  assert.equal(withHeader.status, 200);
  const secondResult = (await withHeader.json()) as { status: string; started: Array<{ job_id: string }> };
  assert.equal(secondResult.status, 'ok');
  assert.equal(runs, 2, 'a scheduler header value neither helps nor hurts');
  assert.deepEqual(secondResult.started.map((entry) => entry.job_id), [secondJob.job_id]);
});

test('F98-A6: Vercel Cron GET requests run the keeper once and other GET callers are refused', async () => {
  assert.equal(GET, POST, 'the route exports GET alongside POST using the same keeper handler');
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedQueued(store, A, 'light', 'req_f98_auth_get', 0);
  let runs = 0;
  const deps = keeper(store, async () => {
    runs += 1;
    return { state: 'done' };
  });
  const token = 'cron_secret_test_f98';
  const handler = createKeeperHandler(deps, { schedulerToken: token });
  const url = 'https://studio.example.test/api/keeper';

  const badRequests: Array<[string, Request]> = [
    ['no headers', schedulerRequest({}, url, 'GET')],
    ['wrong bearer', schedulerRequest({ 'x-vercel-cron': '1', authorization: 'Bearer not-the-secret' }, url, 'GET')],
  ];
  for (const [label, request] of badRequests) {
    const response = await handler(request);
    assert.equal(response.status, 401, `${label} is refused`);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, 'unauthorized');
  }
  const refused = await GET(schedulerRequest({}, url, 'GET'));
  assert.equal(refused.status, 401, 'the exported GET route refuses other callers');
  assert.equal(runs, 0, 'no refused GET caller ran the keeper');

  const allowed = await handler(
    schedulerRequest({ authorization: `Bearer ${token}` }, url, 'GET'),
  );
  assert.equal(allowed.status, 200, 'a GET with the right bearer and no x-vercel-cron header runs the keeper');
  const result = (await allowed.json()) as { status: string; started: Array<{ job_id: string }> };
  assert.equal(result.status, 'ok');
  assert.equal(runs, 1, 'the GET scheduler request ran the keeper once');
  assert.deepEqual(result.started.map((entry) => entry.job_id), [job.job_id]);
});

// ---------------------------------------------------------------------------
// F98-A1 — a route file exports only what Next.js allows in a production build.
// The keeper's helpers live in route-factory.ts beside the route.
// ---------------------------------------------------------------------------

const NEXT_ROUTE_EXPORTS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'dynamic',
  'dynamicParams',
  'revalidate',
  'fetchCache',
  'runtime',
  'preferredRegion',
  'maxDuration',
  'generateStaticParams',
]);

function exportedNames(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(
    /^\s*export\s+(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm,
  )) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  if (/^\s*export\s+default\b/m.test(source)) names.add('default');
  return [...names];
}

// shortcut: F75's message route and F78's ads route on ufa-app/build still
// export their factories and types; they are outside FOLDCF's owned paths.
// Remove each name once its lane moves the helpers beside the route.
const PENDING_ROUTE_EXPORTS: Record<string, readonly string[]> = {
  'apps/web/src/app/api/ads/route.ts': ['AdsRouteDeps', 'makeAdsRoute', 'getAdsRouteDeps'],
  'apps/web/src/app/api/message/route.ts': ['MessageRouteDeps', 'MessageRoute', 'makeMessageRoute'],
};

function findRouteFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...findRouteFiles(full));
    else if (name === 'route.ts') files.push(full);
  }
  return files;
}

test('F98-A1: the keeper route exports only GET and POST and every route file stays inside Next.js exports', async () => {
  const keeper = await import('../../src/app/api/keeper/route');
  assert.deepEqual(Object.keys(keeper).sort(), ['GET', 'POST', 'maxDuration'], 'the keeper route module exports only GET, POST and its time limit');

  const appDir = join(repoRoot, 'apps/web/src/app');
  const routeFiles = findRouteFiles(appDir);
  assert.ok(routeFiles.length >= 4, 'scanned every route file under apps/web/src/app');
  for (const file of routeFiles) {
    const rel = relative(repoRoot, file);
    const pending = new Set(PENDING_ROUTE_EXPORTS[rel] ?? []);
    const names = exportedNames(readFileSync(file, 'utf8'));
    assert.ok(names.length > 0, `${rel} exports a request handler`);
    for (const name of names) {
      assert.ok(
        NEXT_ROUTE_EXPORTS.has(name) || pending.has(name),
        `${rel} exports ${name}, which Next.js does not allow in a route file`,
      );
    }
  }

  const keeperSource = readFileSync(join(appDir, 'api/keeper/route.ts'), 'utf8');
  assert.deepEqual(exportedNames(keeperSource).sort(), ['GET', 'POST', 'maxDuration'], 'the keeper route source exports nothing else');
});

// ---------------------------------------------------------------------------
// F98-A7 — one clock for a company with the app on; none for a company with
// the app off; once per period even with two keepers at the same moment.
// ---------------------------------------------------------------------------

test('F98-A7: timed engine work is queued once per period for app-on companies with no box present', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: false },
    ],
  });
  const dueForAll: TimedEngineSchedule = (companies) =>
    companies.map((company) => ({ company_id: company.company_id, period_key: '2026-12-23' }));
  const started: string[] = [];
  const runner: JobRunner = async (job) => {
    started.push(job.job_id);
    return { state: 'done' };
  };

  const run1 = await keeperRun(keeper(store, runner, { timedEngine: dueForAll }, 0));
  assert.equal(run1.timed_queued.length, 1, 'one timed job queued for the app-on company');
  assert.equal(started.length, 1, 'the light job ran once');
  const all = await store.listJobs({});
  assert.equal(all.length, 1, 'no job at all was queued for the app-off company');
  const timed = all[0];
  assert.equal(timed.company_id, A);
  assert.equal(timed.kind, 'light');
  assert.equal(timed.request_key, timedEngineRequestKey('2026-12-23'));
  assert.equal(timed.payload.engine_tick, true);
  assert.equal(timed.payload.period_key, '2026-12-23');
  assert.equal(timed.chat_id, null, 'the tick belongs to no chat and no box');

  // Same period again: the unique request key keeps it to one.
  const run2 = await keeperRun(keeper(store, runner, { timedEngine: dueForAll }, 10));
  assert.deepEqual(run2.timed_queued, []);
  assert.equal(started.length, 1, 'a second keeper run in the same period queues nothing');
  assert.equal((await store.listJobs({})).length, 1);

  // Next period: one new tick.
  const nextDay: TimedEngineSchedule = (companies) =>
    companies.map((company) => ({ company_id: company.company_id, period_key: '2026-12-24' }));
  const run3 = await keeperRun(keeper(store, runner, { timedEngine: nextDay }, 20));
  assert.equal(run3.timed_queued.length, 1);
  assert.equal(started.length, 2);
  const requests = (await store.listJobs({ kind: 'light' })).map((job) => job.request_key).sort();
  assert.deepEqual(requests, ['engine_tick:2026-12-23', 'engine_tick:2026-12-24']);
});

test('F98-A7: two keepers at the same moment queue the timed job once', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: false },
    ],
  });
  const dueForAll: TimedEngineSchedule = (companies) =>
    companies.map((company) => ({ company_id: company.company_id, period_key: '2026-12-23' }));
  let executions = 0;
  const runner: JobRunner = async () => {
    executions += 1;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    return { state: 'done' };
  };

  const [run1, run2] = await Promise.all([
    keeperRun(keeper(store, runner, { timedEngine: dueForAll }, 0)),
    keeperRun(keeper(store, runner, { timedEngine: dueForAll }, 0)),
  ]);
  const queued = [...run1.timed_queued, ...run2.timed_queued];
  assert.equal(queued.length, 1, 'the timed job was queued once across both keepers');
  assert.equal((await store.listJobs({})).length, 1, 'one row only, for the app-on company');
  assert.equal(executions, 1, 'the light job started once');
  assert.equal((await store.getJob(queued[0]))?.state, 'done');
});

test('F98-A7: the default clock names the quarter hour and skips app-off companies', async () => {
  const now = new Date('2026-12-23T05:10:00Z'); // 00:10 in New York
  assert.equal(easternDay(now), '2026-12-23');
  assert.equal(easternDay(new Date('2026-12-24T04:59:59Z')), '2026-12-23');
  assert.equal(easternDay(new Date('2026-12-24T05:00:00Z')), '2026-12-24');
  const due = defaultTimedEngineSchedule(
    [
      { company_id: A, app_on: true },
      { company_id: B, app_on: false },
    ],
    now,
  );
  assert.deepEqual(due, [{ company_id: A, period_key: '2026-12-23T05:00:00Z' }]);
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: false },
    ],
  });
  const run = await keeperRun({ store, runner: doneRunner(), now: () => now });
  assert.equal(run.timed_queued.length, 1);
  const jobs = await store.listJobs({});
  assert.deepEqual(jobs.map((job) => [job.company_id, job.request_key]), [[A, 'engine_tick:2026-12-23T05:00:00Z']]);
});

const minute = (count: number): Date => new Date(Date.parse('2026-12-23T11:00:00Z') + count * 60_000);

test('F98-A7: a keeper that runs every minute asks at every quarter hour, so the 7:00 import is asked for at 7:00', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: true }] });
  const asked: string[] = [];
  const runner: JobRunner = async (_job, ctx) => {
    asked.push(ctx.now().toISOString().slice(11, 16));
    return { state: 'done' };
  };
  for (let count = 0; count <= 75; count += 1) await keeperRun({ store, runner, now: () => minute(count) });
  assert.deepEqual(asked, ['11:00', '11:15', '11:30', '11:45', '12:00', '12:15'], '12:00 is 7:00 in New York');
});

test('F98-A7: a company has one timed run at a time, and the next is queued once it has ended', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: true },
      { company_id: B, app_on: true },
    ],
  });
  let hang = true;
  const runner: JobRunner = async (job) => (hang && job.company_id === A ? { state: 'running' } : { state: 'done' });
  await keeperRun({ store, runner, now: () => minute(0) });
  const [first] = await store.listJobs({ company_id: A });
  await store.heartbeat(first.job_id, A, 1, utcSeconds(minute(15)), utcSeconds(minute(17)));
  await keeperRun({ store, runner, now: () => minute(16) });
  assert.equal((await store.listJobs({ company_id: A })).length, 1, 'nothing is queued beside the open run');
  assert.equal((await store.listJobs({ company_id: B })).length, 2, 'another company is not held up');

  hang = false;
  await keeperRun({ store, runner, now: () => minute(18) }); // taken back and finished
  await keeperRun({ store, runner, now: () => minute(19) });
  assert.deepEqual((await store.listJobs({ company_id: A })).map((job) => [job.request_key, job.state]), [
    ['engine_tick:2026-12-23T11:00:00Z', 'done'],
    ['engine_tick:2026-12-23T11:15:00Z', 'done'],
  ]);
});

test('F98-A7: timed work uses none of the daily jobs, goes on at the limit, and its old rows are cleared', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: true }] });
  const caps = () => ({ jobs: 1 });
  const own = await seedQueued(store, A, 'light', 'req_own', 0);
  await keeperRun({ store, runner: doneRunner(), dailyCaps: caps, now: () => minute(0) });
  assert.equal((await store.getJob(own.job_id))?.state, 'done');
  // A turn may carry any key a caller chose: only the keeper's own light job is timed work.
  const turn = await seedQueued(store, A, 'turn', 'engine_tick:not_timed', 0);
  for (let count = 15; count <= 180; count += 15) {
    await keeperRun({ store, runner: doneRunner(), dailyCaps: caps, now: () => minute(count) });
  }
  assert.equal((await store.getDailyUsage(A, easternDay(minute(0)))).jobs_started, 1, "only the owner's job counts");
  assert.equal((await store.getJob(turn.job_id))?.reason, DAILY_LIMIT_LINE);
  const left = (await store.listJobs({ company_id: A })).map((job) => job.request_key);
  assert.deepEqual(left, [
    'req_own',
    'engine_tick:not_timed',
    ...['13:00', '13:15', '13:30', '13:45', '14:00'].map((at) => `engine_tick:2026-12-23T${at}:00Z`),
  ]);
});

test('the database store clears only finished timed jobs of the one company, and keeps a changed payload', async () => {
  const sent: Array<{ method: string; query: URLSearchParams; body: string }> = [];
  const client = createClient('https://project.supabase.example.test', 'planted-server-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: class {} as never }, // Node 20 has no WebSocket of its own
    global: {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push({ method: String(init?.method), query: new URL(String(input)).searchParams, body: String(init?.body ?? '') });
        return Response.json([]);
      }) as typeof fetch,
    },
  });
  const store = createSupabaseJobStore({ client });
  await store.deleteFinishedTimedJobs(A, '2026-12-23T11:00:00Z');
  await store.transition('job_1', { company_id: A }, { payload: { engine_refusals: 1 } });
  assert.equal(sent[0].method, 'DELETE');
  assert.deepEqual(Object.fromEntries(sent[0].query), {
    company_id: `eq.${A}`,
    kind: 'eq.light',
    'payload->>engine_tick': 'eq.true',
    state: 'in.(done,failed,stopped)',
    updated_at: 'lt.2026-12-23T11:00:00Z',
  });
  assert.deepEqual(JSON.parse(sent[1].body), { payload: { engine_refusals: 1 } });
});

test('F98-A1: the database claim takes a job only while it is still queued, unstopped and on the same attempt', async () => {
  const sent: Array<{ method: string; query: URLSearchParams; body: string }> = [];
  const client = createClient('https://project.supabase.example.test', 'planted-server-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: class {} as never }, // Node 20 has no WebSocket of its own
    global: {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push({ method: String(init?.method), query: new URL(String(input)).searchParams, body: String(init?.body ?? '') });
        return Response.json([]); // another keeper was first: the filters match no row
      }) as typeof fetch,
    },
  });
  const claimed = await createSupabaseJobStore({ client }).claimQueued('job_1', A, 2, utcSeconds(at(0)), utcSeconds(at(60)), null);
  assert.equal(claimed, null, 'the keeper that came second starts nothing');
  assert.equal(sent.length, 1, 'one statement: nothing is read first and written after');
  assert.equal(sent[0].method, 'PATCH');
  assert.deepEqual(Object.fromEntries(sent[0].query), {
    id: 'eq.job_1',
    company_id: `eq.${A}`,
    state: 'eq.queued',
    attempts: 'eq.2',
    stop_requested: 'eq.false',
    select: '*',
  });
  const body = JSON.parse(sent[0].body);
  assert.deepEqual([body.state, body.attempts], ['running', 3]);
});

// ---------------------------------------------------------------------------
// Stop, daily limits, payload guard and the tables.
// ---------------------------------------------------------------------------

test('stop ends a job after its current step and a stopped job is never started again', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const queued = await seedQueued(store, A, 'light', 'req_stop_q', 0);
  const stoppedQueued = await requestJobStop(store, queued.job_id, A, at(1));
  assert.equal(stoppedQueued?.state, 'stopped');
  let calls = 0;
  await keeperRun(keeper(store, async () => {
    calls += 1;
    return { state: 'done' };
  }, {}, 2));
  assert.equal(calls, 0, 'a queued stopped job never starts');

  const running = await seedRunning(store, A, 'heavy', 'req_stop_r', 0, 10);
  const marked = await requestJobStop(store, running.job_id, A, at(2));
  assert.equal(marked?.state, 'running', 'a running job keeps running for its current step');
  assert.equal(marked?.stop_requested, true);

  const run = await keeperRun(keeper(store, doneRunner(), {}, 100));
  assert.deepEqual(run.stopped, [running.job_id], 'an expired stopped job is ended, not restarted');
  assert.deepEqual(run.started, [], 'a stopped job is not started again');
  assert.equal((await store.getJob(running.job_id))?.state, 'stopped');

  const running2 = await seedRunning(store, A, 'heavy', 'req_stop_r2', 120, 10);
  await requestJobStop(store, running2.job_id, A, at(125));
  const run2 = await keeperRun(keeper(store, doneRunner(), {}, 300));
  assert.deepEqual(run2.reclaimed, [], 'a stopped running job is not carried on');
  assert.deepEqual(run2.stopped, [running2.job_id]);
  assert.equal((await store.getJob(running2.job_id))?.state, 'stopped');

  // Stop while the lease is alive: the runner ends it after its current step.
  const current = await seedQueued(store, A, 'light', 'req_stop_r3', 310);
  const stopDuring: JobRunner = async (job, ctx) => {
    assert.equal(await ctx.shouldStop(), false, 'not stopped before the step');
    await requestJobStop(store, job.job_id, A, at(311));
    assert.equal(await ctx.shouldStop(), true, 'stop is seen after the current step');
    return { state: 'stopped' };
  };
  const run3 = await keeperRun(keeper(store, stopDuring, {}, 320));
  assert.deepEqual(run3.started, [{ job_id: current.job_id, kind: 'light', state: 'stopped' }]);
  assert.equal((await store.getJob(current.job_id))?.state, 'stopped');
});

test('daily caps stop a company\'s new jobs with the plain line and leave another company working', async () => {
  const store = createInMemoryJobStore({
    companies: [
      { company_id: A, app_on: false },
      { company_id: B, app_on: false },
    ],
  });
  const a1 = await seedQueued(store, A, 'light', 'req_day_a1', 0);
  const a2 = await seedQueued(store, A, 'light', 'req_day_a2', 1);
  const b1 = await seedQueued(store, B, 'light', 'req_day_b1', 2);
  const run = await keeperRun(
    keeper(store, doneRunner(), { dailyCaps: (companyId) => (companyId === A ? { jobs: 1 } : null) }, 5),
  );
  assert.deepEqual(run.started.map((entry) => entry.job_id), [a1.job_id, b1.job_id]);
  assert.equal((await store.getJob(a1.job_id))?.state, 'done');
  assert.equal((await store.getJob(b1.job_id))?.state, 'done');
  const capped = (await store.getJob(a2.job_id)) as JobRow;
  assert.equal(capped.state, 'queued');
  assert.equal(capped.reason, DAILY_LIMIT_LINE);
  assert.equal(capped.reason, "You have reached today's limit. It resets at midnight Eastern.");
  assert.equal((await store.getDailyUsage(A, easternDay(at(5)))).jobs_started, 1);
  assert.equal((await store.getDailyUsage(B, easternDay(at(5)))).jobs_started, 1);
});

test('a job picked up on three Eastern days is stopped on the third day and the owner is told in plain words', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const payload = {
    command: ['python3', '-m', 'engine.host.compose', '--action', 'page.build'],
    computer: { command_id: 'cmd_1' },
  };
  const job = await seedQueued(store, A, 'heavy', 'req_picked_up_days', 0, { payload });
  // The first Eastern day it comes back picked up: what a cut run leaves in the line.
  assert.ok(
    await store.transition(
      job.job_id,
      { company_id: A, state: 'queued', attempts: 0 },
      { reason: REASON_PICKED_UP, updated_at: utcSeconds(at(0)) },
    ),
  );
  let starts = 0;
  // Each time it is started it runs out of its time and comes back picked up again.
  const pickedUp: JobRunner = async () => {
    starts += 1;
    return { state: 'queued', reason: REASON_PICKED_UP };
  };
  // Day one, Eastern: picked up once more that day.
  await keeperRun(keeper(store, pickedUp, {}, 60));
  assert.equal(starts, 1);
  assert.deepEqual((await store.getJob(job.job_id))?.payload.picked_up_days, ['2026-12-23']);
  // Day two, Eastern: a second day on which it comes back picked up.
  await keeperRun(keeper(store, pickedUp, {}, 86400));
  assert.equal(starts, 2);
  assert.deepEqual((await store.getJob(job.job_id))?.payload.picked_up_days, ['2026-12-23', '2026-12-24']);
  // Day three, Eastern: the third day, so it stops instead of starting again.
  const third = await keeperRun(keeper(store, pickedUp, {}, 172800));
  assert.equal(starts, 2, 'no new attempt on the third day');
  assert.deepEqual(third.started, [], 'the third day starts nothing');
  const stopped = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.reason, 'This job ran out of its time three days in a row, so it has been stopped.');
  assert.equal(stopped.attempts, 2);
  assert.deepEqual(stopped.payload.picked_up_days, ['2026-12-23', '2026-12-24', '2026-12-25']);
  assert.equal(
    failedJobWords(stopped),
    'This job ran out of its time three days in a row, so it has been stopped. What was finished is kept. Write "please try again" here to go on from there.',
    'the owner reads a plain sentence and what to do next',
  );
});

test('a job picked up on three Eastern days that are not in a row keeps going instead of stopping', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const payload = {
    command: ['python3', '-m', 'engine.host.compose', '--action', 'page.build'],
    computer: { command_id: 'cmd_1' },
  };
  const job = await seedQueued(store, A, 'heavy', 'req_picked_up_gaps', 0, { payload });
  assert.ok(
    await store.transition(
      job.job_id,
      { company_id: A, state: 'queued', attempts: 0 },
      { reason: REASON_PICKED_UP, updated_at: utcSeconds(at(0)) },
    ),
  );
  let starts = 0;
  const pickedUp: JobRunner = async () => {
    starts += 1;
    return { state: 'queued', reason: REASON_PICKED_UP };
  };
  // Dec 23, Dec 28 and Jan 9 Eastern: three picked-up days, never three in a row.
  await keeperRun(keeper(store, pickedUp, {}, 60));
  assert.equal(starts, 1);
  await keeperRun(keeper(store, pickedUp, {}, 432060));
  assert.equal(starts, 2);
  await keeperRun(keeper(store, pickedUp, {}, 1468860));
  assert.equal(starts, 3, 'the third picked-up day is not three in a row, so the job starts again');
  const afterGap = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(afterGap.state, 'queued', 'three separate days do not fail the job');
  assert.deepEqual(afterGap.payload.picked_up_days, ['2027-01-09'], 'older days are dropped, only the run ending today is kept');
  // Three days in a row after the gap still stop it.
  await keeperRun(keeper(store, pickedUp, {}, 1555260));
  assert.equal(starts, 4);
  assert.deepEqual((await store.getJob(job.job_id))?.payload.picked_up_days, ['2027-01-09', '2027-01-10']);
  const third = await keeperRun(keeper(store, pickedUp, {}, 1641660));
  assert.equal(starts, 4, 'the third day in a row starts nothing');
  assert.deepEqual(third.started, []);
  const stopped = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.reason, 'This job ran out of its time three days in a row, so it has been stopped.');
  assert.deepEqual(stopped.payload.picked_up_days, ['2027-01-09', '2027-01-10', '2027-01-11']);
});

test('three picked-up Eastern days in a row across the spring clock change stop the job', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedQueued(store, A, 'heavy', 'req_picked_up_dst', 0, {
    payload: { command: ['python3'], picked_up_days: ['2027-03-13', '2027-03-14'] },
  });
  assert.ok(
    await store.transition(
      job.job_id,
      { company_id: A, state: 'queued', attempts: 0 },
      { reason: REASON_PICKED_UP, updated_at: utcSeconds(at(0)) },
    ),
  );
  let starts = 0;
  const pickedUp: JobRunner = async () => {
    starts += 1;
    return { state: 'queued', reason: REASON_PICKED_UP };
  };
  // March 14, 2027 is the spring clock change: 00:01 Eastern is 05:01Z on the 13th and 14th, 04:01Z on the 15th.
  const run = await keeperRun(keeper(store, pickedUp, { now: () => new Date('2027-03-15T04:01:00Z') }, 0));
  assert.equal(starts, 0, 'no third start');
  assert.deepEqual(run.started, []);
  const stopped = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.reason, 'This job ran out of its time three days in a row, so it has been stopped.');
  assert.deepEqual(stopped.payload.picked_up_days, ['2027-03-13', '2027-03-14', '2027-03-15']);
});

test('a job payload refuses secret-like keys, non-JSON values and oversize contents', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  await assert.rejects(
    () => createJob(store, { company_id: A, kind: 'turn', request_key: 'req_bad_secret', payload: { api_key: 'x' } }, T0),
    /looks like a secret/,
  );
  await assert.rejects(
    () => createJob(store, { company_id: A, kind: 'turn', request_key: 'req_bad_big', payload: { words: 'x'.repeat(70000) } }, T0),
    /too big/,
  );
  await assert.rejects(
    () => createJob(store, { company_id: A, kind: 'turn', request_key: 'req_bad_fun', payload: { fn: () => 1 as unknown } }, T0),
    /JSON values/,
  );
  await assert.rejects(
    () => createJob(store, { company_id: A, kind: 'turn', request_key: 'bad key', payload: {} }, T0),
    /opaque id/,
  );
});

function tableBodies(sql: string): Map<string, string> {
  const found = new Map<string, string>();
  const re = /create\s+table\s+if\s+not\s+exists\s+public\.([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\n\);/gi;
  for (const match of sql.matchAll(re)) found.set(match[1], match[2]);
  return found;
}

test('0003_jobs.sql: every new table has company_id, row rules and a company policy in the same file', () => {
  const bodies = tableBodies(migrationSql);
  const expected = ['daily_usage', 'job_heartbeats', 'jobs'];
  assert.deepEqual([...bodies.keys()].sort(), expected, 'exactly the three Design 10 work tables');
  assert.equal((migrationSql.match(/create\s+table\s+if\s+not\s+exists/gi) ?? []).length, expected.length);
  const forbidden =
    /(^|_)(token|password|passwd|secret|credential|authorization|cookie|email|e_mail|phone|mobile|first_name|last_name|full_name|owner_name|user_name|api_key|access_token|refresh_token|private_key)(_|$)/i;
  for (const [table, body] of bodies) {
    assert.match(body, /^\s*company_id uuid not null references public\.companies\(company_id\)/m, `${table} carries company_id`);
    assert.match(migrationSql, new RegExp(`alter table public\\.${table} enable row level security;`), `${table} RLS on`);
    assert.match(
      migrationSql,
      new RegExp(`tablename = '${table}' and policyname = '${table}_company_isolation'`),
      `${table} policy guarded`,
    );
    assert.match(
      migrationSql,
      new RegExp(
        `create policy ${table}_company_isolation on public\\.${table} for all to authenticated using \\(company_id = public\\.app_company_id\\(\\)\\) with check \\(company_id = public\\.app_company_id\\(\\)\\)`,
      ),
      `${table} company isolation policy`,
    );
    if (table === 'daily_usage') {
      assert.match(migrationSql, /grant select on public\.daily_usage to authenticated;/, 'daily_usage is read-only to people');
    } else {
      assert.match(
        migrationSql,
        new RegExp(`grant select, insert, update, delete on public\\.${table} to authenticated;`),
        `${table} grant`,
      );
    }
    const columnLines = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !/^(unique|foreign|check|constraint)\b/i.test(line));
    for (const line of columnLines) {
      const name = /^([a-z_][a-z0-9_]*)\b/i.exec(line)?.[1] ?? '';
      assert.equal(forbidden.test(name), false, `${table}.${name} is not a secret, name or contact detail`);
    }
  }
  const jobs = bodies.get('jobs') ?? '';
  assert.match(jobs, /unique \(company_id, request_key\)/, 'one job per company and request key');
  assert.match(jobs, /unique \(id, company_id\)/);
  assert.match(jobs, /state text not null default 'queued' check \(state in \('queued', 'running', 'waiting', 'done', 'failed', 'stopped'\)\)/);
  assert.match(jobs, /check \(\(state = 'waiting'\) = \(waiting_on is not null\)\)/);
  assert.match(jobs, /payload jsonb not null default '\{\}'::jsonb/);
  assert.match(jobs, /stop_requested boolean not null default false/);
  assert.match(migrationSql, /create or replace function public\.app_heartbeat_job\(/);
  assert.match(migrationSql, /create or replace function public\.app_bump_daily_usage\(/);
  assert.match(
    migrationSql,
    /create unique index if not exists jobs_one_heavy_per_company\s+on public\.jobs \(company_id\)\s+where kind = 'heavy' and state in \('running', 'waiting'\);/,
    'the database holds the one-heavy-job-per-company rule',
  );
  const oneRunning = readFileSync(join(repoRoot, 'supabase/migrations/0029_one_running_build.sql'), 'utf8');
  assert.match(oneRunning, /create unique index jobs_one_heavy_per_company on public\.jobs \(company_id\) where kind = 'heavy' and state = 'running';/);
  const named = [...oneRunning.slice(oneRunning.indexOf('"--action"')).matchAll(/[a-z_]+\\\.[a-z_]+/g)].map(([name]) => name.replace('\\', ''));
  assert.deepEqual(named.sort(), [...WORKS_WITHOUT_SIGN_IN].sort(), 'both name the same work that is given no sign-in');
  const wallCall = 'select public.app_apply_walls();';
  const wallAt = migrationSql.indexOf(wallCall);
  assert.ok(
    wallAt > migrationSql.indexOf('create table if not exists public.daily_usage'),
    '0003_jobs.sql reapplies the wall rules after its three tables exist',
  );
  const revokeAt = migrationSql.indexOf(
    'revoke insert, update, delete, truncate on public.daily_usage from authenticated, worker;',
  );
  assert.ok(
    revokeAt > wallAt,
    'daily_usage is made read-only after app_apply_walls settles the worker grants',
  );
  for (const cmd of ['insert', 'update', 'delete']) {
    assert.match(
      migrationSql,
      new RegExp(`if not exists \\(\\s*select 1 from pg_policies\\s*where schemaname = 'public' and tablename = 'daily_usage' and policyname = 'daily_usage_server_only_${cmd}'`),
      `daily_usage_server_only_${cmd} is guarded`,
    );
    assert.match(
      migrationSql,
      new RegExp(`create policy daily_usage_server_only_${cmd} on public\\.daily_usage as restrictive for ${cmd} to authenticated, worker`),
      `daily_usage_server_only_${cmd} rule`,
    );
  }
  assert.doesNotMatch(
    migrationSql,
    /\bcreate\s+(?:unique\s+)?index\s+(?!if not exists)/i,
    'indexes are safe to apply twice',
  );
  assert.doesNotMatch(migrationSql, /\bcreate table\s+(?!if not exists)/i, 'tables are safe to apply twice');
});

test('vercel.json schedules the keeper every minute and nothing else', () => {
  assert.deepEqual(vercelConfig.crons, [{ path: '/api/keeper', schedule: '* * * * *' }]);
});

test('the keeper route takes the runner its engine pieces connect', () => {
  const runner = doneRunner();
  assert.equal(currentJobRunner(), null);
  connectJobRunner(runner);
  assert.equal(currentJobRunner(), runner);
  connectJobRunner(null);
  assert.equal(currentJobRunner(), null);
});

test('F98-A1: the keeper route exports only GET and POST, the exports Next.js allows in a route file', async () => {
  const allowed = new Set([
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'HEAD',
    'OPTIONS',
    'dynamic',
    'dynamicParams',
    'revalidate',
    'fetchCache',
    'runtime',
    'preferredRegion',
    'maxDuration',
    'generateStaticParams',
  ]);
  const source = readFileSync(
    join(repoRoot, 'apps/web/src/app/api/keeper/route.ts'),
    'utf8',
  );
  const exported: string[] = [];
  for (const match of source.matchAll(
    /^export\s+(?:async\s+)?(?:function|const|let|var|type|interface|class)\s+([A-Za-z_$][\w$]*)/gm,
  )) {
    exported.push(match[1]);
  }
  assert.deepEqual(exported.sort(), ['GET', 'POST', 'maxDuration'], 'the route source exports GET, POST and its time limit only');
  for (const name of exported) {
    assert.ok(allowed.has(name), `Next.js route files cannot export ${name}`);
  }
  const routeModule = (await import('../../src/app/api/keeper/route')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(routeModule).sort(), ['GET', 'POST', 'maxDuration'], 'the route module leaks no helper');
  assert.equal(routeModule.GET, routeModule.POST);
});
