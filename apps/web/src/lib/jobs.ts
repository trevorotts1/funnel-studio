import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { z } from 'zod';
import { idSchema } from './contract/common';
import { jobStateSchema } from './contract/cloud';

// F98 — jobs and the keeper (Design 3, Design 9, Design 10).
//
// A job is one durable row in the jobs table. The keeper runs every minute
// (and when a job is queued): it queues due timed engine work once per quarter hour,
// starts what can run, takes back running jobs whose lease ran out, and leaves
// everything alone while the kill switch reports "paused".
//
// No secret value, person's name or contact detail belongs in a job row.
// Nothing here opens a browser, starts a sandbox, or reaches a live service.

export type JobState = z.infer<typeof jobStateSchema>;
export type JobKind = JobState['kind'];
export type JobStatus = JobState['state'];
export type WaitingOn = NonNullable<JobState['waiting_on']>;

export type CompanyAppFlag = { company_id: string; app_on: boolean };

export type JobRow = JobState & {
  payload: Record<string, unknown>;
  stop_requested: boolean;
};

export type InsertJob = {
  company_id: string;
  kind: JobKind;
  request_key: string;
  chat_id?: string | null;
  run_id?: string | null;
  state?: 'queued' | 'waiting';
  waiting_on?: WaitingOn | null;
  reason?: string | null;
  payload?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type JobGuard = {
  company_id?: string;
  state?: JobStatus;
  attempts?: number;
  lease_expires_at?: string | null;
  stop_requested?: boolean;
};

export type JobPatch = Partial<
  Pick<
    JobRow,
    | 'state'
    | 'waiting_on'
    | 'reason'
    | 'lease_expires_at'
    | 'heartbeat_at'
    | 'attempts'
    | 'updated_at'
    | 'stop_requested'
    | 'payload'
  >
>;

export type JobListQuery = {
  company_id?: string;
  states?: JobStatus[];
  kind?: JobKind;
  run_id?: string;
  chat_id?: string;
};

export type DailyUsageRow = {
  company_id: string;
  day: string;
  jobs_started: number;
  sandbox_seconds: number;
  pictures: number;
};

export type DailyUsageDelta = {
  jobs?: number;
  sandbox_seconds?: number;
  pictures?: number;
};

export type DailyCaps = {
  jobs?: number | null;
  sandbox_seconds?: number | null;
  pictures?: number | null;
};

export interface JobStore {
  listCompanies(): Promise<CompanyAppFlag[]>;
  insertJob(input: InsertJob): Promise<{ job: JobRow; created: boolean }>;
  getJob(jobId: string, companyId?: string): Promise<JobRow | null>;
  listJobs(query?: JobListQuery): Promise<JobRow[]>;
  transition(jobId: string, guard: JobGuard, patch: JobPatch): Promise<JobRow | null>;
  claimQueued(
    jobId: string,
    companyId: string,
    expectedAttempts: number,
    now: string,
    leaseExpiresAt: string,
    reason: string | null,
  ): Promise<JobRow | null>;
  heartbeat(
    jobId: string,
    companyId: string,
    attempt: number,
    beatAt: string,
    leaseExpiresAt: string,
  ): Promise<JobRow | null>;
  getDailyUsage(companyId: string, day: string): Promise<DailyUsageRow>;
  bumpDailyUsage(companyId: string, day: string, delta: DailyUsageDelta): Promise<void>;
  // The caps set in the admin console; null is not set.
  getDailyCaps(companyId: string): Promise<DailyCaps>;
  deleteFinishedTimedJobs(companyId: string, before: string): Promise<void>;
  // One time for the whole app: when the keeper last ran. Null: never.
  recordKeeperBeat(at: string): Promise<void>;
  lastKeeperBeat(): Promise<string | null>;
}

export const DEFAULT_GLOBAL_SANDBOX_CAP = 10;
export const DEFAULT_LEASE_SECONDS = 90;
export const REASON_FIRST_HEAVY = 'waiting for the first to finish';
export const REASON_FREE_BUILDER = 'waiting for a free builder';
export const REASON_PICKED_UP = 'picked up after a restart';
export const REASON_DATABASE_BUSY = 'waiting for the database, which is busy';
export const DAILY_LIMIT_LINE = "You have reached today's limit. It resets at midnight Eastern.";
// A job that comes back picked up on three Eastern days in a row is stopped on the third, and the owner told.
const PICKED_UP_DAYS_KEY = 'picked_up_days';
const PICKED_UP_DAY_LIMIT = 3;
const PICKED_UP_TOO_LONG_LINE = 'This job ran out of its time three days in a row, so it has been stopped.';
export const TIMED_ENGINE_PREFIX = 'engine_tick:';
// The engine's own table (its scheduler's schedule.json) has a check every 15 minutes; its
// morning import and weekly report are local times, which fall on the same quarter hours.
export const TIMED_ENGINE_MINUTES = 15;
// The Health page counts the failures of the last hour; older finished rows only pile up, 96 a day.
const TIMED_JOB_KEPT_SECONDS = 60 * 60;

export type CreateJobInput = {
  company_id: string;
  kind: JobKind;
  request_key: string;
  chat_id?: string | null;
  run_id?: string | null;
  waiting_on?: WaitingOn | null;
  reason?: string | null;
  payload?: Record<string, unknown>;
};

export type TimedEngineDue = { company_id: string; period_key: string };
export type TimedEngineSchedule = (
  companies: CompanyAppFlag[],
  now: Date,
) => TimedEngineDue[] | Promise<TimedEngineDue[]>;

export type JobOutcome =
  | { state: 'done'; reason?: string | null }
  | { state: 'stopped'; reason?: string | null }
  | { state: 'failed'; reason: string }
  // payload: what the waiting job must keep about its wait, in place of the job's payload.
  | { state: 'waiting'; waiting_on: WaitingOn; reason: string; payload?: Record<string, unknown> }
  // It could not begin, or its sandbox is gone: the next keeper starts it.
  | { state: 'queued'; reason: typeof REASON_DATABASE_BUSY | typeof REASON_PICKED_UP }
  | { state: 'running' };

export type JobRunContext = {
  now: () => Date;
  // A longer lease than usual keeps the job from being started again for that long.
  heartbeat: (leaseSeconds?: number) => Promise<JobRow>;
  shouldStop: () => Promise<boolean>;
};

export type JobRunner = (job: JobRow, ctx: JobRunContext) => Promise<JobOutcome>;

export type KeeperDeps = {
  store: JobStore;
  runner: JobRunner;
  killSwitch?: () => boolean | Promise<boolean>;
  globalSandboxCap?: number;
  leaseSeconds?: number;
  dailyCaps?: (companyId: string) => DailyCaps | null | Promise<DailyCaps | null>;
  timedEngine?: TimedEngineSchedule | false;
  now?: () => Date;
};

// The seam where the runners built by F95 (light command), F100 (one turn) and
// F101 (a sandbox job) connect before the keeper route runs. Until one is
// connected the route answers 503 and claims nothing.
const JOB_RUNNER_SLOT = Symbol.for('funnel-studio.keeper.job-runner');

export function connectJobRunner(runner: JobRunner | null): void {
  (globalThis as Record<PropertyKey, unknown>)[JOB_RUNNER_SLOT] = runner;
}

export function currentJobRunner(): JobRunner | null {
  const runner = (globalThis as Record<PropertyKey, unknown>)[JOB_RUNNER_SLOT];
  return typeof runner === 'function' ? (runner as JobRunner) : null;
}

export type KeeperResult = {
  status: 'ok' | 'paused';
  started: Array<{ job_id: string; kind: JobKind; state: JobStatus }>;
  reclaimed: string[];
  stopped: string[];
  timed_queued: string[];
  waiting: Array<{ job_id: string; company_id: string; reason: string }>;
};

const WAITING_ON_VALUES: readonly WaitingOn[] = ['owner', 'model', 'approval', 'sign-in'];
const JOB_KINDS: readonly JobKind[] = ['turn', 'light', 'heavy'];
const MAX_PAYLOAD_BYTES = 65536;
const SECRET_FIELD =
  /(^|_)(token|password|passwd|secret|credential|authorization|cookie|email|e_mail|phone|mobile|first_name|last_name|full_name|owner_name|user_name|api_key|access_token|refresh_token|private_key)(_|$)/i;

export function utcSeconds(date: Date): string {
  const floored = new Date(Math.floor(date.getTime() / 1000) * 1000);
  return floored.toISOString().replace(/\.000Z$/, 'Z');
}

function plusSeconds(date: Date, seconds: number): Date {
  const floored = Math.floor(date.getTime() / 1000) * 1000;
  return new Date(floored + seconds * 1000);
}

function easternDateFormatter(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

// The daily clock resets at midnight Eastern (Design 9).
export function easternDay(date: Date): string {
  const parts = easternDateFormatter().formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

// Step an Eastern calendar day as a UTC date, not by subtracting 24 hours, which skips a day across the spring clock change.
function dayBefore(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date) - 86_400_000).toISOString().slice(0, 10);
}

export function defaultTimedEngineSchedule(companies: CompanyAppFlag[], now: Date): TimedEngineDue[] {
  const step = TIMED_ENGINE_MINUTES * 60_000;
  const period = utcSeconds(new Date(Math.floor(now.getTime() / step) * step));
  return companies
    .filter((company) => company.app_on)
    .map((company) => ({ company_id: company.company_id, period_key: period }));
}

function isTimedEngineJob(job: JobRow): boolean {
  return job.kind === 'light' && job.request_key.startsWith(TIMED_ENGINE_PREFIX);
}

export function timedEngineRequestKey(periodKey: string): string {
  return idSchema.parse(`${TIMED_ENGINE_PREFIX}${periodKey}`);
}

function oneLine(value: string, label: string): string {
  const text = value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) throw new Error(`${label} must be one line of 1 to 300 characters`);
  return text.slice(0, 300);
}

function requireOneLine(value: string, label: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${label} must be one line`);
  if (value.length < 1 || value.length > 300) throw new Error(`${label} must be 1 to 300 characters`);
  return value;
}

function assertJsonPayload(value: unknown, path = 'payload'): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonPayload(item, `${path}[${index}]`));
    return;
  }
  if (typeof value !== 'object') {
    throw new Error(`${path} must hold only JSON values`);
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_FIELD.test(key)) {
      throw new Error(`${path}.${key} looks like a secret, a person's name or a contact detail`);
    }
    assertJsonPayload(item, `${path}.${key}`);
  }
}

function checkPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('job payload must be a JSON object');
  }
  assertJsonPayload(payload);
  let encoded: string;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    throw new Error('job payload must be JSON-serialisable');
  }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new Error('job payload is too big');
  }
  return JSON.parse(encoded) as Record<string, unknown>;
}

export function toJobState(job: JobRow): JobState {
  return jobStateSchema.parse({
    job_id: job.job_id,
    company_id: job.company_id,
    kind: job.kind,
    state: job.state,
    waiting_on: job.waiting_on,
    reason: job.reason,
    lease_expires_at: job.lease_expires_at,
    heartbeat_at: job.heartbeat_at,
    attempts: job.attempts,
    request_key: job.request_key,
    chat_id: job.chat_id,
    run_id: job.run_id,
    created_at: job.created_at,
    updated_at: job.updated_at,
  });
}

function cloneJob(job: JobRow): JobRow {
  return { ...job, payload: JSON.parse(JSON.stringify(job.payload)) as Record<string, unknown> };
}

function assertIds(input: CreateJobInput): void {
  idSchema.parse(input.company_id);
  idSchema.parse(input.request_key);
  if (!JOB_KINDS.includes(input.kind)) throw new Error('unknown job kind');
  if (input.chat_id != null) idSchema.parse(input.chat_id);
  if (input.run_id != null) idSchema.parse(input.run_id);
}

export async function createJob(
  store: JobStore,
  input: CreateJobInput,
  now: Date,
): Promise<{ job: JobRow; created: boolean }> {
  assertIds(input);
  const waitingOn = input.waiting_on ?? null;
  const reason = input.reason == null ? null : requireOneLine(input.reason, 'reason');
  if (waitingOn != null) {
    if (!WAITING_ON_VALUES.includes(waitingOn)) throw new Error('unknown waiting_on value');
    if (reason == null) throw new Error('a waiting job requires a reason');
  } else if (reason != null) {
    throw new Error('a queued job carries no waiting reason');
  }
  const payload = input.payload == null ? {} : checkPayload(input.payload);
  const at = utcSeconds(now);
  return store.insertJob({
    company_id: input.company_id,
    kind: input.kind,
    request_key: input.request_key,
    chat_id: input.chat_id ?? null,
    run_id: input.run_id ?? null,
    state: waitingOn == null ? 'queued' : 'waiting',
    waiting_on: waitingOn,
    reason,
    payload,
    created_at: at,
    updated_at: at,
  });
}

export async function heartbeatJob(
  store: JobStore,
  jobId: string,
  companyId: string,
  attempt: number,
  deps: Pick<KeeperDeps, 'leaseSeconds' | 'now'> = {},
): Promise<JobRow | null> {
  const clock = deps.now ?? (() => new Date());
  const leaseSeconds = Math.max(1, Math.floor(deps.leaseSeconds ?? DEFAULT_LEASE_SECONDS));
  const beatAt = clock();
  return store.heartbeat(
    jobId,
    companyId,
    attempt,
    utcSeconds(beatAt),
    utcSeconds(plusSeconds(beatAt, leaseSeconds)),
  );
}

export async function finishJob(
  store: JobStore,
  jobId: string,
  companyId: string,
  attempt: number,
  outcome: Exclude<JobOutcome, { state: 'running' }>,
  deps: Pick<KeeperDeps, 'now'> = {},
): Promise<JobRow | null> {
  const clock = deps.now ?? (() => new Date());
  const at = utcSeconds(clock());
  const guard: JobGuard = { company_id: companyId, state: 'running', attempts: attempt };
  if (outcome.state === 'waiting') {
    if (!WAITING_ON_VALUES.includes(outcome.waiting_on)) throw new Error('unknown waiting_on value');
    return store.transition(jobId, guard, {
      state: 'waiting',
      waiting_on: outcome.waiting_on,
      reason: oneLine(outcome.reason, 'waiting reason'),
      lease_expires_at: null,
      updated_at: at,
      ...(outcome.payload ? { payload: checkPayload(outcome.payload) } : {}),
    });
  }
  if (outcome.state === 'failed') {
    return store.transition(jobId, guard, {
      state: 'failed',
      waiting_on: null,
      reason: oneLine(outcome.reason, 'failure reason'),
      lease_expires_at: null,
      updated_at: at,
    });
  }
  return store.transition(jobId, guard, {
    state: outcome.state,
    waiting_on: null,
    reason: outcome.reason == null ? null : oneLine(outcome.reason, 'stop reason'),
    lease_expires_at: null,
    updated_at: at,
  });
}

export async function resumeWaitingJob(
  store: JobStore,
  jobId: string,
  companyId: string,
  now: Date,
): Promise<JobRow | null> {
  const job = await store.getJob(jobId, companyId);
  if (!job) return null;
  if (job.state !== 'waiting') return job;
  const resumed = await store.transition(
    jobId,
    { company_id: companyId, state: 'waiting', attempts: job.attempts },
    { state: 'queued', waiting_on: null, reason: null, updated_at: utcSeconds(now) },
  );
  return resumed ?? store.getJob(jobId, companyId);
}

export async function requestJobStop(
  store: JobStore,
  jobId: string,
  companyId: string,
  now: Date,
): Promise<JobRow | null> {
  const job = await store.getJob(jobId, companyId);
  if (!job) return null;
  if (job.state === 'done' || job.state === 'failed' || job.state === 'stopped') return job;
  const at = utcSeconds(now);
  if (job.state === 'running') {
    const marked = await store.transition(
      jobId,
      { company_id: companyId, state: 'running', attempts: job.attempts },
      { stop_requested: true, updated_at: at },
    );
    return marked ?? store.getJob(jobId, companyId);
  }
  const stopped = await store.transition(
    jobId,
    { company_id: companyId, state: job.state, attempts: job.attempts },
    {
      state: 'stopped',
      waiting_on: null,
      reason: null,
      lease_expires_at: null,
      stop_requested: true,
      updated_at: at,
    },
  );
  return stopped ?? store.getJob(jobId, companyId);
}

function leaseExpired(job: JobRow, nowMs: number): boolean {
  if (!job.lease_expires_at) return true;
  const expiry = Date.parse(job.lease_expires_at);
  return !Number.isFinite(expiry) || expiry <= nowMs;
}

function safeFailureReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : '';
  const cleaned = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  return cleaned || 'The job failed.';
}

// Which engine command a heavy job carries out.
export function jobAction(job: Pick<JobRow, 'payload'>): string | null {
  const command = job.payload.command;
  return Array.isArray(command) ? String(command[command.indexOf('--action') + 1]) : null;
}

// These write whole pages and look at them (WHOLE_PAGES in engine/host/compose.py).
export const PAGE_BUILDS = new Set(['page.build', 'page.build_version_b', 'page_set.build']);

// Words of a program and not of a person: an exit code, an error's own name, or a folder path.
const PROGRAM_WORDS =
  /exited with code|[Ee]xit code|\b[\w-]+\.py\b|[Tt]raceback|\b[A-Z]\w+(?:Error|Exception)\b|request failed|(?:^|[\s("'`])(?!\d+\/\d+\/\d+\b)\/?(?:[\w.+:-]+\/){2,}|(?:^|[\s("'`])\/?[\w.+:-]+\/[\w.+-]+\.(?:html|json|md|png|py|txt|log)\b/;

// lib/sandbox.ts writes the command on the job's computer once the work has begun.
export function hasBegun(job: Pick<JobRow, 'payload'>): boolean {
  return Boolean((job.payload.computer as { command_id?: string | null } | undefined)?.command_id);
}

// What the owner reads of a longer job that failed: its own plain sentence, never a program's, and what to do now.
export function failedJobWords(job: JobRow, words: string | null = job.reason): string {
  const said = (words ?? '').replace(/\s+/g, ' ').trim();
  const why = said && !PROGRAM_WORDS.test(said) ? said : 'Something went wrong on our side while it was at work.';
  const next = !hasBegun(job)
    ? 'When that is put right, write "please try again" here.'
    : opensConvertAndFlow(job) // it may have changed something there, so nobody may just send it again
    ? 'Ask here how far it came before you have it done again.'
    : 'What was finished is kept. Write "please try again" here to go on from there.';
  return `${/[.!?]$/.test(why) ? why : `${why}.`} ${next}`;
}

// The engine makes a picture only through this command, and one job of it is one picture. The owner's
// yes to one comes back as this command too: the yes does not say the size, so the agent sends it.
export function makesPicture(job: JobRow): boolean {
  return job.kind === 'heavy' && jobAction(job) === 'picture.make';
}

// These write and look at pages or pictures, so they are given no sign-in and never fail for one; every other
// heavy command opens Convert & Flow itself. 0029_one_running_build.sql holds the same names.
export const WORKS_WITHOUT_SIGN_IN = new Set([
  'page.build', 'page.build_version_b', 'page.change_by_asking', 'page.change_text', 'page.check', 'page.picture',
  'page_set.build', 'pages.plan', 'picture.make', 'picture.collect', 'picture.store',
]);

export function opensConvertAndFlow(job: Pick<JobRow, 'payload'>): boolean {
  return !WORKS_WITHOUT_SIGN_IN.has(jobAction(job) ?? '');
}

// The keeper. Check the kill switch first, then queue due timed engine work,
// take back expired leases, and start queued jobs in order under the caps.
export async function keeperRun(deps: KeeperDeps): Promise<KeeperResult> {
  const clock = deps.now ?? (() => new Date());
  const emptyResult = (status: 'ok' | 'paused'): KeeperResult => ({
    status,
    started: [],
    reclaimed: [],
    stopped: [],
    timed_queued: [],
    waiting: [],
  });

  let killed = false;
  try {
    killed = Boolean(await (deps.killSwitch?.() ?? false));
  } catch {
    killed = true;
  }
  if (killed) return emptyResult('paused');

  const result = emptyResult('ok');
  const leaseSeconds = Math.max(1, Math.floor(deps.leaseSeconds ?? DEFAULT_LEASE_SECONDS));
  const globalCap = Math.max(0, Math.floor(deps.globalSandboxCap ?? DEFAULT_GLOBAL_SANDBOX_CAP));
  const { store } = deps;
  await store.recordKeeperBeat(utcSeconds(clock())).catch(() => undefined); // the work goes on even when this write fails

  // 1. Timed engine work: one clock for a company with the app on. Companies
  // with the app off get no timed work queued, whatever a schedule says.
  const companies = await store.listCompanies();
  const appOn = new Map(companies.map((company) => [company.company_id, company.app_on]));
  if (deps.timedEngine !== false) {
    const schedule = deps.timedEngine ?? defaultTimedEngineSchedule;
    const nowDate = clock();
    const due = await schedule(companies, nowDate);
    // One run at a time per company: while one is open, the next is queued by the keeper after it ends.
    const open = new Set(
      due.length === 0
        ? []
        : (await store.listJobs({ states: ['queued', 'running'], kind: 'light' }))
            .filter(isTimedEngineJob)
            .map((job) => job.company_id),
    );
    for (const tick of due) {
      if (appOn.get(tick.company_id) !== true || open.has(tick.company_id)) continue;
      const key = timedEngineRequestKey(tick.period_key);
      const { job, created } = await createJob(
        store,
        {
          company_id: tick.company_id,
          kind: 'light',
          request_key: key,
          payload: { engine_tick: true, period_key: tick.period_key },
        },
        nowDate,
      );
      if (!created) continue;
      result.timed_queued.push(job.job_id);
      await store
        .deleteFinishedTimedJobs(tick.company_id, utcSeconds(plusSeconds(nowDate, -TIMED_JOB_KEPT_SECONDS)))
        .catch(() => undefined); // the next period tries again
    }
  }

  // 2. Take back running jobs whose heartbeat stopped (lease ran out).
  {
    const nowDate = clock();
    const now = utcSeconds(nowDate);
    const nowMs = Date.parse(now);
    const running = await store.listJobs({ states: ['running'] });
    for (const job of running) {
      if (!leaseExpired(job, nowMs)) continue;
      const guard: JobGuard = {
        company_id: job.company_id,
        state: 'running',
        attempts: job.attempts,
        lease_expires_at: job.lease_expires_at,
      };
      if (job.stop_requested) {
        const stopped = await store.transition(job.job_id, guard, {
          state: 'stopped',
          waiting_on: null,
          reason: null,
          lease_expires_at: null,
          updated_at: now,
        });
        if (stopped) result.stopped.push(job.job_id);
        continue;
      }
      const back = await store.transition(job.job_id, guard, {
        state: 'queued',
        waiting_on: null,
        reason: REASON_PICKED_UP,
        lease_expires_at: null,
        updated_at: now,
      });
      if (back) result.reclaimed.push(job.job_id);
    }
  }

  // 3. Start queued jobs in order, respecting the one-heavy-per-company rule,
  // the global sandbox cap, and any daily caps for the company.
  // A job that waits on its owner holds no place: taken up again, it stands in line like the others.
  const activeHeavy = await store.listJobs({ states: ['running'], kind: 'heavy' });
  const companyHeavy = new Set(activeHeavy.map((job) => job.company_id));
  let runningHeavy = activeHeavy.length;
  const queued = await store.listJobs({ states: ['queued'] });
  const capsCache = new Map<string, DailyCaps | null>();
  const usageCache = new Map<string, DailyUsageRow>();
  const day = easternDay(clock());

  const markWaiting = async (job: JobRow, reason: string): Promise<void> => {
    // A job that found the database busy keeps saying so: its start is counted already.
    if (job.reason !== reason && job.reason !== REASON_DATABASE_BUSY) {
      const at = utcSeconds(clock());
      const updated = await store.transition(
        job.job_id,
        { company_id: job.company_id, state: 'queued', attempts: job.attempts },
        { reason, updated_at: at },
      );
      if (!updated) return;
    }
    result.waiting.push({ job_id: job.job_id, company_id: job.company_id, reason });
  };

  const dailyCapReached = async (job: JobRow, counted: boolean): Promise<boolean> => {
    const { company_id: companyId, kind } = job;
    let caps = capsCache.get(companyId);
    if (caps === undefined) {
      caps = deps.dailyCaps ? await deps.dailyCaps(companyId) : null;
      capsCache.set(companyId, caps);
    }
    if (!caps) return false;
    let usage = usageCache.get(companyId);
    if (!usage) {
      usage = await store.getDailyUsage(companyId, day);
      usageCache.set(companyId, usage);
    }
    if (!counted && caps.jobs != null && usage.jobs_started >= caps.jobs) return true;
    if (kind === 'heavy' && caps.sandbox_seconds != null && usage.sandbox_seconds >= caps.sandbox_seconds) return true;
    if (caps.pictures != null && usage.pictures >= caps.pictures && makesPicture(job)) return true;
    return false;
  };

  const pickedUpTooLong = async (job: JobRow): Promise<boolean> => {
    if (job.reason !== REASON_PICKED_UP) return false;
    const nowDate = clock();
    const today = easternDay(nowDate);
    const raw = job.payload[PICKED_UP_DAYS_KEY];
    const days = new Set(Array.isArray(raw) ? raw.filter((day): day is string => typeof day === 'string') : []);
    // Only the unbroken run of calendar days ending today counts: three days in a row, not three in all.
    const streak = [today];
    for (let day = dayBefore(today); days.has(day); day = dayBefore(day)) streak.unshift(day);
    const sameDays = streak.length === days.size && streak.every((day) => days.has(day));
    const guard: JobGuard = { company_id: job.company_id, state: 'queued', attempts: job.attempts };
    const at = utcSeconds(nowDate);
    if (streak.length >= PICKED_UP_DAY_LIMIT) {
      await store.transition(job.job_id, guard, {
        state: 'failed',
        waiting_on: null,
        reason: PICKED_UP_TOO_LONG_LINE,
        lease_expires_at: null,
        updated_at: at,
        payload: { ...job.payload, [PICKED_UP_DAYS_KEY]: streak.slice(-PICKED_UP_DAY_LIMIT) },
      });
      return true; // this copy is not started, whether this keeper or another ended it
    }
    if (!sameDays) {
      const kept = await store.transition(job.job_id, guard, {
        payload: { ...job.payload, [PICKED_UP_DAYS_KEY]: streak },
        updated_at: at,
      });
      if (!kept) return true; // another keeper moved the job on; its copy decides
    }
    return false;
  };

  for (const job of queued) {
    if (job.stop_requested) {
      const stopped = await store.transition(
        job.job_id,
        { company_id: job.company_id, state: 'queued', attempts: job.attempts },
        {
          state: 'stopped',
          waiting_on: null,
          reason: null,
          lease_expires_at: null,
          updated_at: utcSeconds(clock()),
        },
      );
      if (stopped) result.stopped.push(job.job_id);
      continue;
    }
    if (await pickedUpTooLong(job)) continue;

    // The app's own timed work uses up none of the owner's daily jobs and does not stop at their limit.
    const timed = isTimedEngineJob(job);
    const counted = job.reason === REASON_DATABASE_BUSY;
    if (!timed && (await dailyCapReached(job, counted))) {
      await markWaiting(job, DAILY_LIMIT_LINE);
      continue;
    }
    if (job.kind === 'heavy') {
      if (companyHeavy.has(job.company_id)) {
        await markWaiting(job, REASON_FIRST_HEAVY);
        continue;
      }
      if (runningHeavy >= globalCap) {
        await markWaiting(job, REASON_FREE_BUILDER);
        continue;
      }
    }

    const nowDate = clock();
    const now = utcSeconds(nowDate);
    const claimed = await store.claimQueued(
      job.job_id,
      job.company_id,
      job.attempts,
      now,
      utcSeconds(plusSeconds(nowDate, leaseSeconds)),
      job.reason === REASON_PICKED_UP ? REASON_PICKED_UP : null,
    );
    if (!claimed) {
      if (job.kind === 'heavy') {
        const latest = await store.getJob(job.job_id, job.company_id);
        // A row another keeper claimed and stepped back for the global cap has
        // a higher attempt count; keep its free-builder reason.
        if (latest && latest.state === 'queued' && latest.attempts === job.attempts) {
          companyHeavy.add(job.company_id);
          await markWaiting(latest, REASON_FIRST_HEAVY);
        }
      }
      continue;
    }

    if (claimed.kind === 'heavy') {
      // shortcut: two keepers can both step back in the same instant and the job
      // waits one more minute; replace with a counted slot table if the cap ever
      // has to be exact.
      const nowRunning = (await store.listJobs({ states: ['running'], kind: 'heavy' })).length;
      if (nowRunning > globalCap) {
        await store.transition(
          claimed.job_id,
          { company_id: claimed.company_id, state: 'running', attempts: claimed.attempts },
          { state: 'queued', reason: REASON_FREE_BUILDER, lease_expires_at: null, updated_at: now },
        );
        continue;
      }
      companyHeavy.add(claimed.company_id);
      runningHeavy += 1;
    }
    if (!timed && !counted) {
      await store.bumpDailyUsage(claimed.company_id, day, { jobs: 1 });
      const cachedUsage = usageCache.get(claimed.company_id);
      if (cachedUsage) cachedUsage.jobs_started += 1;
    }

    let finalState: JobStatus = 'running';
    try {
      const ctx: JobRunContext = {
        now: () => clock(),
        heartbeat: async (longer = 0) => {
          const renewed = await heartbeatJob(store, claimed.job_id, claimed.company_id, claimed.attempts, {
            ...deps,
            leaseSeconds: Math.max(longer, leaseSeconds),
          });
          if (!renewed) throw new Error('The job lease was lost.');
          return renewed;
        },
        shouldStop: async () => {
          const latest = await store.getJob(claimed.job_id, claimed.company_id);
          return Boolean(latest && latest.attempts === claimed.attempts && latest.stop_requested);
        },
      };
      const outcome = await deps.runner(claimed, ctx);
      let final: JobRow | null = claimed;
      if (outcome.state === 'running') {
        finalState = 'running';
      } else {
        final = await finishJob(store, claimed.job_id, claimed.company_id, claimed.attempts, outcome, deps);
        finalState = final?.state ?? outcome.state;
      }
      // shortcut: an order the provider never answered ends as a failed job and is not counted; read the
      // engine's picture_job records if those ever add up.
      if (final?.state === 'done' && makesPicture(claimed)) {
        // A count that could not be written must not turn a finished picture into a failed job.
        await store.bumpDailyUsage(claimed.company_id, easternDay(clock()), { pictures: 1 }).catch(() => undefined);
        usageCache.delete(claimed.company_id); // the next picture of this same run is checked against the new count
      }
      if (claimed.kind === 'heavy' && finalState !== 'running') {
        runningHeavy = Math.max(0, runningHeavy - 1);
        if (finalState !== 'queued') companyHeavy.delete(claimed.company_id);
      }
      result.started.push({ job_id: claimed.job_id, kind: claimed.kind, state: finalState });
    } catch (error) {
      const failed = await finishJob(
        store,
        claimed.job_id,
        claimed.company_id,
        claimed.attempts,
        { state: 'failed', reason: safeFailureReason(error) },
        deps,
      );
      finalState = failed?.state ?? 'failed';
      if (claimed.kind === 'heavy') {
        runningHeavy = Math.max(0, runningHeavy - 1);
        companyHeavy.delete(claimed.company_id);
      }
      result.started.push({ job_id: claimed.job_id, kind: claimed.kind, state: finalState });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// An in-memory store with the same shape as the database store. It is used by
// unit tests and stand-ins; it never holds a secret and never touches a network.
// ---------------------------------------------------------------------------

export class InMemoryJobStore implements JobStore {
  private keeperBeat: string | null = null;
  private readonly rows = new Map<string, JobRow>();
  private readonly seqOf = new Map<string, number>();
  private readonly uniqueKeyOf = new Map<string, string>();
  private readonly heartbeatRows: Array<{
    company_id: string;
    job_id: string;
    beat_at: string;
    lease_expires_at: string;
  }> = [];
  private readonly usageRows = new Map<string, DailyUsageRow>();
  private nextSeq = 1;
  readonly dailyCaps = new Map<string, DailyCaps>();
  companies: CompanyAppFlag[];

  constructor(options: { companies?: CompanyAppFlag[] } = {}) {
    this.companies = (options.companies ?? []).map((company) => ({ ...company }));
  }

  async recordKeeperBeat(at: string): Promise<void> {
    this.keeperBeat = at;
  }

  async lastKeeperBeat(): Promise<string | null> {
    return this.keeperBeat;
  }

  async listCompanies(): Promise<CompanyAppFlag[]> {
    return this.companies.map((company) => ({ ...company }));
  }

  async insertJob(input: InsertJob): Promise<{ job: JobRow; created: boolean }> {
    const unique = `${input.company_id}|${input.request_key}`;
    const existingId = this.uniqueKeyOf.get(unique);
    if (existingId) {
      const existing = this.rows.get(existingId);
      if (existing) return { job: cloneJob(existing), created: false };
    }
    const jobId = `job_${randomUUID()}`;
    const row: JobRow = {
      job_id: jobId,
      company_id: input.company_id,
      kind: input.kind,
      state: input.state ?? 'queued',
      waiting_on: input.waiting_on ?? null,
      reason: input.reason ?? null,
      lease_expires_at: null,
      heartbeat_at: null,
      attempts: 0,
      request_key: input.request_key,
      chat_id: input.chat_id ?? null,
      run_id: input.run_id ?? null,
      created_at: input.created_at,
      updated_at: input.updated_at,
      payload: JSON.parse(JSON.stringify(input.payload ?? {})) as Record<string, unknown>,
      stop_requested: false,
    };
    toJobState(row);
    this.rows.set(jobId, cloneJob(row));
    this.seqOf.set(jobId, this.nextSeq++);
    this.uniqueKeyOf.set(unique, jobId);
    return { job: cloneJob(row), created: true };
  }

  async getJob(jobId: string, companyId?: string): Promise<JobRow | null> {
    const row = this.rows.get(jobId);
    if (!row) return null;
    if (companyId !== undefined && row.company_id !== companyId) return null;
    return cloneJob(row);
  }

  async listJobs(query: JobListQuery = {}): Promise<JobRow[]> {
    if (query.states && query.states.length === 0) return [];
    const found: Array<{ seq: number; job: JobRow }> = [];
    for (const row of this.rows.values()) {
      if (query.company_id !== undefined && row.company_id !== query.company_id) continue;
      if (query.kind !== undefined && row.kind !== query.kind) continue;
      if (query.run_id !== undefined && row.run_id !== query.run_id) continue;
      if (query.chat_id !== undefined && row.chat_id !== query.chat_id) continue;
      if (query.states && !query.states.includes(row.state)) continue;
      found.push({ seq: this.seqOf.get(row.job_id) ?? 0, job: cloneJob(row) });
    }
    found.sort((a, b) => a.seq - b.seq);
    return found.map((entry) => entry.job);
  }

  async transition(jobId: string, guard: JobGuard, patch: JobPatch): Promise<JobRow | null> {
    const row = this.rows.get(jobId);
    if (!row) return null;
    if (guard.company_id !== undefined && row.company_id !== guard.company_id) return null;
    if (guard.state !== undefined && row.state !== guard.state) return null;
    if (guard.attempts !== undefined && row.attempts !== guard.attempts) return null;
    if (guard.lease_expires_at !== undefined && row.lease_expires_at !== guard.lease_expires_at) return null;
    if (guard.stop_requested !== undefined && row.stop_requested !== guard.stop_requested) return null;
    const next: JobRow = { ...cloneJob(row), ...patch };
    toJobState(next);
    this.rows.set(jobId, cloneJob(next));
    return cloneJob(next);
  }

  async claimQueued(
    jobId: string,
    companyId: string,
    expectedAttempts: number,
    now: string,
    leaseExpiresAt: string,
    reason: string | null,
  ): Promise<JobRow | null> {
    const row = this.rows.get(jobId);
    if (!row) return null;
    if (row.company_id !== companyId) return null;
    if (row.state !== 'queued' || row.stop_requested || row.attempts !== expectedAttempts) return null;
    if (row.kind === 'heavy') {
      for (const other of this.rows.values()) {
        if (
          other.job_id !== jobId &&
          other.company_id === companyId &&
          other.kind === 'heavy' &&
          other.state === 'running'
        ) {
          return null;
        }
      }
    }
    const next: JobRow = {
      ...cloneJob(row),
      state: 'running',
      waiting_on: null,
      reason,
      lease_expires_at: leaseExpiresAt,
      heartbeat_at: now,
      attempts: row.attempts + 1,
      updated_at: now,
    };
    toJobState(next);
    this.rows.set(jobId, cloneJob(next));
    return cloneJob(next);
  }

  async heartbeat(
    jobId: string,
    companyId: string,
    attempt: number,
    beatAt: string,
    leaseExpiresAt: string,
  ): Promise<JobRow | null> {
    const row = this.rows.get(jobId);
    if (!row) return null;
    if (row.company_id !== companyId || row.state !== 'running' || row.attempts !== attempt) return null;
    const next: JobRow = {
      ...cloneJob(row),
      heartbeat_at: beatAt,
      lease_expires_at: leaseExpiresAt,
      updated_at: beatAt,
    };
    toJobState(next);
    this.rows.set(jobId, cloneJob(next));
    this.heartbeatRows.push({ company_id: companyId, job_id: jobId, beat_at: beatAt, lease_expires_at: leaseExpiresAt });
    return cloneJob(next);
  }

  async getDailyUsage(companyId: string, day: string): Promise<DailyUsageRow> {
    const row = this.usageRows.get(`${companyId}|${day}`);
    return row ? { ...row } : { company_id: companyId, day, jobs_started: 0, sandbox_seconds: 0, pictures: 0 };
  }

  async bumpDailyUsage(companyId: string, day: string, delta: DailyUsageDelta): Promise<void> {
    const key = `${companyId}|${day}`;
    const row = this.usageRows.get(key) ?? {
      company_id: companyId,
      day,
      jobs_started: 0,
      sandbox_seconds: 0,
      pictures: 0,
    };
    row.jobs_started += Math.max(0, delta.jobs ?? 0);
    row.sandbox_seconds += Math.max(0, delta.sandbox_seconds ?? 0);
    row.pictures += Math.max(0, delta.pictures ?? 0);
    this.usageRows.set(key, row);
  }

  async deleteFinishedTimedJobs(companyId: string, before: string): Promise<void> {
    for (const job of await this.listJobs({ company_id: companyId, states: ['done', 'failed', 'stopped'] })) {
      if (!isTimedEngineJob(job) || Date.parse(job.updated_at) >= Date.parse(before)) continue;
      this.rows.delete(job.job_id);
      this.seqOf.delete(job.job_id);
      this.uniqueKeyOf.delete(`${job.company_id}|${job.request_key}`);
    }
  }

  async getDailyCaps(companyId: string): Promise<DailyCaps> {
    return { ...this.dailyCaps.get(companyId) };
  }

  heartbeatsFor(jobId: string): Array<{ company_id: string; job_id: string; beat_at: string; lease_expires_at: string }> {
    return this.heartbeatRows.filter((row) => row.job_id === jobId).map((row) => ({ ...row }));
  }
}

export function createInMemoryJobStore(options: { companies?: CompanyAppFlag[] } = {}): InMemoryJobStore {
  return new InMemoryJobStore(options);
}

// ---------------------------------------------------------------------------
// The database store. The keeper uses the powerful server key (Design 2: one
// of the three small server places allowed to skip row rules).
// ---------------------------------------------------------------------------

type DbJobRow = {
  id: string;
  company_id: string;
  kind: string;
  state: string;
  waiting_on: string | null;
  reason: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  attempts: number;
  request_key: string;
  chat_id: string | null;
  run_id: string | null;
  payload: unknown;
  stop_requested: boolean;
  created_at: string;
  updated_at: string;
};

function contractTime(value: string | null): string | null {
  if (value === null) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error('the jobs table returned a time that is not a time');
  return utcSeconds(parsed);
}

function mapDbJob(row: DbJobRow): JobRow {
  const payload = row.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('the jobs table returned a payload that is not a JSON object');
  }
  const job: JobRow = {
    job_id: row.id,
    company_id: row.company_id,
    kind: row.kind as JobKind,
    state: row.state as JobStatus,
    waiting_on: row.waiting_on as WaitingOn | null,
    reason: row.reason,
    lease_expires_at: contractTime(row.lease_expires_at),
    heartbeat_at: contractTime(row.heartbeat_at),
    attempts: Number(row.attempts),
    request_key: row.request_key,
    chat_id: row.chat_id,
    run_id: row.run_id,
    created_at: contractTime(row.created_at) ?? '',
    updated_at: contractTime(row.updated_at) ?? '',
    payload: payload as Record<string, unknown>,
    stop_requested: Boolean(row.stop_requested),
  };
  toJobState(job);
  return job;
}

function applyGuard<T extends { eq: (col: string, val: unknown) => T; is: (col: string, val: unknown) => T }>(
  query: T,
  guard: JobGuard,
): T {
  let out = query;
  if (guard.company_id !== undefined) out = out.eq('company_id', guard.company_id);
  if (guard.state !== undefined) out = out.eq('state', guard.state);
  if (guard.attempts !== undefined) out = out.eq('attempts', guard.attempts);
  if (guard.stop_requested !== undefined) out = out.eq('stop_requested', guard.stop_requested);
  if (guard.lease_expires_at !== undefined) {
    out = guard.lease_expires_at === null ? out.is('lease_expires_at', null) : out.eq('lease_expires_at', guard.lease_expires_at);
  }
  return out;
}

export type SupabaseJobStoreOptions = {
  url?: string;
  serviceRoleKey?: string;
  client?: SupabaseClient;
};

export class SupabaseJobStore implements JobStore {
  private readonly client: SupabaseClient;

  constructor(options: SupabaseJobStoreOptions = {}) {
    if (options.client) {
      this.client = options.client;
      return;
    }
    const url = options.url ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
    const serviceRoleKey = options.serviceRoleKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceRoleKey) {
      throw new Error('Supabase is not configured for the keeper.');
    }
    this.client = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  async listCompanies(): Promise<CompanyAppFlag[]> {
    const { data, error } = await this.client.from('companies').select('company_id, app_on');
    if (error) throw new Error(`could not read companies: ${error.message}`);
    const rows = (data ?? []) as Array<{ company_id: string; app_on: boolean }>;
    return rows.map((row) => ({ company_id: row.company_id, app_on: Boolean(row.app_on) }));
  }

  async insertJob(input: InsertJob): Promise<{ job: JobRow; created: boolean }> {
    const row = {
      company_id: input.company_id,
      kind: input.kind,
      state: input.state ?? 'queued',
      waiting_on: input.waiting_on ?? null,
      reason: input.reason ?? null,
      lease_expires_at: null,
      heartbeat_at: null,
      attempts: 0,
      request_key: input.request_key,
      chat_id: input.chat_id ?? null,
      run_id: input.run_id ?? null,
      payload: input.payload ?? {},
      stop_requested: false,
      created_at: input.created_at,
      updated_at: input.updated_at,
    };
    const { data, error } = await this.client.from('jobs').insert(row).select('*').single();
    if (!error) {
      return { job: mapDbJob(data as unknown as DbJobRow), created: true };
    }
    if ((error as { code?: string }).code !== '23505') {
      throw new Error(`could not create the job: ${error.message}`);
    }
    const existing = await this.client
      .from('jobs')
      .select('*')
      .eq('company_id', input.company_id)
      .eq('request_key', input.request_key)
      .maybeSingle();
    if (existing.error) throw new Error(`could not read the existing job: ${existing.error.message}`);
    if (!existing.data) throw new Error('the job conflicted with a row that could not be read');
    return { job: mapDbJob(existing.data as unknown as DbJobRow), created: false };
  }

  async getJob(jobId: string, companyId?: string): Promise<JobRow | null> {
    let query = this.client.from('jobs').select('*').eq('id', jobId);
    if (companyId !== undefined) query = query.eq('company_id', companyId);
    const { data, error } = await query.maybeSingle();
    if (error) throw new Error(`could not read the job: ${error.message}`);
    return data ? mapDbJob(data as unknown as DbJobRow) : null;
  }

  async listJobs(query: JobListQuery = {}): Promise<JobRow[]> {
    if (query.states && query.states.length === 0) return [];
    let request = this.client.from('jobs').select('*');
    if (query.company_id !== undefined) request = request.eq('company_id', query.company_id);
    if (query.kind !== undefined) request = request.eq('kind', query.kind);
    if (query.run_id !== undefined) request = request.eq('run_id', query.run_id);
    if (query.chat_id !== undefined) request = request.eq('chat_id', query.chat_id);
    if (query.states) request = request.in('state', query.states);
    const { data, error } = await request.order('sort_seq', { ascending: true });
    if (error) throw new Error(`could not list jobs: ${error.message}`);
    return ((data ?? []) as unknown as DbJobRow[]).map(mapDbJob);
  }

  async transition(jobId: string, guard: JobGuard, patch: JobPatch): Promise<JobRow | null> {
    const update: Record<string, unknown> = {};
    for (const key of [
      'state',
      'waiting_on',
      'reason',
      'lease_expires_at',
      'heartbeat_at',
      'attempts',
      'updated_at',
      'stop_requested',
      'payload',
    ] as const) {
      if (patch[key] !== undefined) update[key] = patch[key];
    }
    let request = applyGuard(this.client.from('jobs').update(update).eq('id', jobId), guard);
    const { data, error } = await request.select('*').maybeSingle();
    if (error) throw new Error(`could not update the job: ${error.message}`);
    return data ? mapDbJob(data as unknown as DbJobRow) : null;
  }

  async claimQueued(
    jobId: string,
    companyId: string,
    expectedAttempts: number,
    now: string,
    leaseExpiresAt: string,
    reason: string | null,
  ): Promise<JobRow | null> {
    const { data, error } = await this.client
      .from('jobs')
      .update({
        state: 'running',
        waiting_on: null,
        reason,
        lease_expires_at: leaseExpiresAt,
        heartbeat_at: now,
        attempts: expectedAttempts + 1,
        updated_at: now,
      })
      .eq('id', jobId)
      .eq('company_id', companyId)
      .eq('state', 'queued')
      .eq('attempts', expectedAttempts)
      .eq('stop_requested', false)
      .select('*')
      .maybeSingle();
    if (error) {
      if ((error as { code?: string }).code === '23505') return null;
      throw new Error(`could not claim the job: ${error.message}`);
    }
    return data ? mapDbJob(data as unknown as DbJobRow) : null;
  }

  async heartbeat(
    jobId: string,
    companyId: string,
    attempt: number,
    beatAt: string,
    leaseExpiresAt: string,
  ): Promise<JobRow | null> {
    const { data, error } = await this.client.rpc('app_heartbeat_job', {
      p_job_id: jobId,
      p_company_id: companyId,
      p_attempt: attempt,
      p_beat_at: beatAt,
      p_lease_expires_at: leaseExpiresAt,
    });
    if (error) throw new Error(`could not heartbeat the job: ${error.message}`);
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown as DbJobRow[];
    return rows.length > 0 ? mapDbJob(rows[0]) : null;
  }

  async getDailyUsage(companyId: string, day: string): Promise<DailyUsageRow> {
    const { data, error } = await this.client
      .from('daily_usage')
      .select('*')
      .eq('company_id', companyId)
      .eq('day', day)
      .maybeSingle();
    if (error) throw new Error(`could not read daily usage: ${error.message}`);
    if (!data) return { company_id: companyId, day, jobs_started: 0, sandbox_seconds: 0, pictures: 0 };
    const row = data as { jobs_started?: unknown; sandbox_seconds?: unknown; pictures?: unknown };
    return {
      company_id: companyId,
      day,
      jobs_started: Number(row.jobs_started ?? 0),
      sandbox_seconds: Number(row.sandbox_seconds ?? 0),
      pictures: Number(row.pictures ?? 0),
    };
  }

  async bumpDailyUsage(companyId: string, day: string, delta: DailyUsageDelta): Promise<void> {
    const { error } = await this.client.rpc('app_bump_daily_usage', {
      p_company_id: companyId,
      p_day: day,
      p_jobs: Math.max(0, delta.jobs ?? 0),
      p_sandbox_seconds: Math.max(0, delta.sandbox_seconds ?? 0),
      p_pictures: Math.max(0, delta.pictures ?? 0),
    });
    if (error) throw new Error(`could not update daily usage: ${error.message}`);
  }

  async deleteFinishedTimedJobs(companyId: string, before: string): Promise<void> {
    const { error } = await this.client
      .from('jobs')
      .delete()
      .eq('company_id', companyId)
      .eq('kind', 'light')
      .eq('payload->>engine_tick', 'true')
      .in('state', ['done', 'failed', 'stopped'])
      .lt('updated_at', before);
    if (error) throw new Error(`could not clear finished timed jobs: ${error.message}`);
  }

  async getDailyCaps(companyId: string): Promise<DailyCaps> {
    const { data, error } = await this.client
      .from('companies')
      .select('daily_jobs_cap, daily_sandbox_seconds_cap, daily_pictures_cap')
      .eq('company_id', companyId)
      .maybeSingle();
    if (error) throw new Error(`could not read the daily caps: ${error.message}`);
    const cap = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
    return {
      jobs: cap(data?.daily_jobs_cap),
      sandbox_seconds: cap(data?.daily_sandbox_seconds_cap),
      pictures: cap(data?.daily_pictures_cap),
    };
  }

  async recordKeeperBeat(at: string): Promise<void> {
    const { error } = await this.client.rpc('app_record_keeper_beat', { p_beat_at: at });
    if (error) throw new Error(`could not record the keeper run: ${error.message}`);
  }

  async lastKeeperBeat(): Promise<string | null> {
    const { data, error } = await this.client.rpc('app_last_keeper_beat');
    if (error) throw new Error(`could not read the last keeper run: ${error.message}`);
    return contractTime(data as string | null);
  }
}

export function createSupabaseJobStore(options: SupabaseJobStoreOptions = {}): SupabaseJobStore {
  return new SupabaseJobStore(options);
}
