import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_JOB_TIME_LIMIT_SECONDS,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SIGNIN_TIME_LIMIT_MS,
  RUNNER_HEARTBEAT_PATH,
  RUNNER_ONCE_PATH,
  RUNNER_SPEC_PATH,
  RUN_ONCE,
  buildJobEnv,
  buildJobSpec,
  buildNetworkPolicy,
  computerAtWork,
  createSandboxJobRunner,
  hostOfAddress,
  normalizeAddresses,
  sanitizeJobSecrets,
  startJobSandbox,
  startSandbox,
  startSignInSandbox,
  type JobComputer,
  type JobSandbox,
  type ModelCredential,
  type SandboxAddresses,
  type SandboxCommand,
  type SandboxCreateParams,
  type SandboxFactory,
  type SandboxRunCommandParams,
} from '../../src/lib/sandbox';
import {
  REASON_PICKED_UP,
  createInMemoryJobStore,
  createJob,
  finishJob,
  heartbeatJob,
  keeperRun,
  requestJobStop,
  utcSeconds,
  type InMemoryJobStore,
  type JobRow,
  type JobRunner,
  type KeeperDeps,
} from '../../src/lib/jobs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const sandboxSource = readFileSync(join(repoRoot, 'apps/web/src/lib/sandbox.ts'), 'utf8');
const webSrcRoot = join(repoRoot, 'apps/web/src');

const HOME_PREFIX = '/' + 'Users/';
const VOLUME_PREFIX = '/' + 'Volumes/';
const CREATE_MARKER = 'Sandbox' + '.create(';

const T0 = new Date('2026-12-23T05:00:00Z');
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const sleep = (ms: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms));

const A = 'company_demo_a';
const B = 'company_demo_b';
const MODEL_KEY = 'planted-model-key-f101';
const JOB_SECRETS: Record<string, string> = {
  GOHIGHLEVEL_API_KEY: 'stand-in-job-token-value',
  GOHIGHLEVEL_LOCATION_ID: 'loc_stand_in_value',
  GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN: 'stand-in-refresh-value',
  UFA_JOB_FILES_TOKEN: 'stand-in-files-token-value',
};
const ADDRESSES: SandboxAddresses = {
  convertAndFlow: ['app.convert-and-flow.example', 'services.convert-and-flow.example'],
  signInMint: ['mint.convert-and-flow.example'],
  model: ['models.example'],
  pictureService: ['pictures.example'],
  supabase: ['project.supabase.example'],
};
const MODEL_CREDENTIAL: ModelCredential = {
  host: 'models.example',
  headers: { 'x-api-key': MODEL_KEY },
};

type RunResult = { exitCode: number; stdout?: string; stderr?: string };
type RunBehaviour = (params: SandboxRunCommandParams, sandbox: StandInSandbox) => Promise<RunResult>;

// Its command works on by itself, as a detached one does: `behaviour` says when and how it ends.
class StandInSandbox implements JobSandbox {
  readonly name: string;
  status = 'running';
  private command: (SandboxCommand & { exitCode: number | null; broke?: unknown }) | null = null;
  readonly files = new Map<string, Buffer>();
  readonly writes: Array<{ path: string; content: Buffer }> = [];
  readonly commands: SandboxRunCommandParams[] = [];
  readonly dirs: string[] = [];
  stopCalls = 0;

  constructor(name: string, private readonly behaviour: RunBehaviour) {
    this.name = name;
  }

  async mkDir(path: string): Promise<void> {
    this.dirs.push(path);
  }

  async writeFiles(files: Array<{ path: string; content: Buffer }>): Promise<void> {
    for (const file of files) {
      const content = Buffer.from(file.content);
      this.writes.push({ path: file.path, content });
      this.files.set(file.path, content);
    }
  }

  async runCommand(params: SandboxRunCommandParams & { detached?: boolean }): Promise<any> {
    this.commands.push(params);
    assert.equal(params.detached, true, 'no keeper call holds the command');
    let said: RunResult | null = null;
    const command: NonNullable<StandInSandbox['command']> = {
      cmdId: `cmd_${this.name}`, exitCode: null, stdout: async () => said?.stdout ?? '', stderr: async () => said?.stderr ?? '',
      // As Vercel does: a plain question never tells that the command ended, only one that waits for it.
      wait: async () => {
        if (!said) throw new Error('aborted: it still works');
        return { ...command, exitCode: said.exitCode };
      },
    };
    this.command = command;
    void this.behaviour(params, this).then(
      (result) => { said = result; },
      (error) => { command.broke = error; },
    );
    return { ...command };
  }

  async getCommand(id: string): Promise<SandboxCommand> {
    assert.equal(id, this.command?.cmdId, 'the command kept on the row is asked for');
    if (this.command?.broke) throw this.command.broke;
    return { ...this.command! };
  }

  async readFileToBuffer(file: { path: string }): Promise<Buffer | null> {
    return this.files.get(file.path) ?? null;
  }

  async update(): Promise<void> {}

  async stop(): Promise<unknown> {
    this.stopCalls += 1;
    this.status = 'stopped';
    return { status: 'stopped' };
  }
}

function makeFactory(...behaviours: RunBehaviour[]): {
  creates: SandboxCreateParams[];
  sandboxes: StandInSandbox[];
  factory: SandboxFactory;
  kept: {
    findSandbox: (name: string) => Promise<JobSandbox | null>;
    keepComputer: (job: JobRow, computer: JobComputer) => Promise<boolean>;
    readHandedSecrets: () => Promise<string[]>;
  };
} {
  const creates: SandboxCreateParams[] = [];
  const sandboxes: StandInSandbox[] = [];
  const factory: SandboxFactory = async (params) => {
    creates.push(params);
    const behaviour = behaviours[Math.min(sandboxes.length, behaviours.length - 1)] ?? (async () => ({ exitCode: 0 }));
    const sandbox = new StandInSandbox(params.name, behaviour);
    sandboxes.push(sandbox);
    return sandbox;
  };
  const kept = {
    findSandbox: async (name: string) => sandboxes.find((sandbox) => sandbox.name === name) ?? null,
    keepComputer: async (job: JobRow, computer: JobComputer) => Boolean(Object.assign(job.payload, { computer: { ...computer } })),
    readHandedSecrets: async () => Object.values(JOB_SECRETS),
  };
  return { creates, sandboxes, factory, kept };
}

const worksOn: RunBehaviour = () => new Promise(() => undefined);

// The computer written on the row of the store, for the attempt that owns it, as lib/job-runner.ts does.
const keptIn = (store: InMemoryJobStore) => async (job: JobRow, computer: JobComputer) =>
  Boolean(await store.transition(job.job_id, { company_id: job.company_id, state: 'running', attempts: job.attempts }, { payload: { ...job.payload, computer: { ...computer } } }));

// One minute's keeper: it looks in on each computer at work, then does its own run (lookInOnBuilds in lib/job-runner.ts).
async function minute(store: InMemoryJobStore, runner: JobRunner, now: () => Date) {
  for (const job of (await store.listJobs({ states: ['running'] })).filter(computerAtWork)) {
    const outcome = await runner(job, {
      now,
      heartbeat: async (leaseSeconds) => {
        const beat = await heartbeatJob(store, job.job_id, job.company_id, job.attempts, { leaseSeconds, now });
        if (!beat) throw new Error('The job lease was lost.');
        return beat;
      },
      shouldStop: async () => Boolean((await store.getJob(job.job_id))?.stop_requested),
    });
    if (outcome.state !== 'running') await finishJob(store, job.job_id, job.company_id, job.attempts, outcome, { now });
  }
  return keeperRun(keeper(store, runner, now));
}

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...sourceFiles(path));
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) found.push(path);
  }
  return found;
}

function jobRow(extra: Partial<JobRow> = {}): JobRow {
  return {
    job_id: 'job_f101_demo',
    company_id: A,
    kind: 'heavy',
    state: 'running',
    waiting_on: null,
    reason: null,
    lease_expires_at: utcSeconds(at(90)),
    heartbeat_at: utcSeconds(at(0)),
    attempts: 1,
    request_key: 'req_f101_demo',
    chat_id: null,
    run_id: 'run_f101_demo',
    created_at: utcSeconds(at(0)),
    updated_at: utcSeconds(at(0)),
    payload: { command: ['python3', 'work.py'] },
    stop_requested: false,
    ...extra,
  };
}

function keeper(store: InMemoryJobStore, runner: JobRunner, now: () => Date, extra: Partial<KeeperDeps> = {}): KeeperDeps {
  return { store, runner, timedEngine: false, now, leaseSeconds: 5, ...extra };
}

async function seedHeavy(store: InMemoryJobStore, requestKey: string, runId: string): Promise<JobRow> {
  const { job } = await createJob(
    store,
    {
      company_id: A,
      kind: 'heavy',
      request_key: requestKey,
      run_id: runId,
      payload: { command: ['python3', 'work.py'] },
    },
    at(0),
  );
  return job;
}

// ---------------------------------------------------------------------------
// F101-A1 — a sandbox is started with an allowed-address list and never with
// "allow everything".
// ---------------------------------------------------------------------------

test('F101-A1: a sandbox starts with the short allowed-address list and never allow-all', async () => {
  const cap = makeFactory();
  const handle = await startJobSandbox({
    jobId: 'job_f101_a1',
    companyId: A,
    runId: 'run_f101_a1',
    timeoutMs: 600000,
    network: { addresses: ADDRESSES, modelCredential: MODEL_CREDENTIAL },
    env: JOB_SECRETS,
    factory: cap.factory,
  });
  assert.equal(cap.creates.length, 1, 'one sandbox was started');
  const started = cap.creates[0];
  assert.notEqual(started.networkPolicy, 'allow-all');
  assert.notEqual(started.networkPolicy, 'deny-all');
  assert.equal(typeof started.networkPolicy, 'object');
  const policy = started.networkPolicy as unknown as {
    allow: Record<string, Array<{ transform?: Array<{ headers: Record<string, string> }> }>>;
    subnets?: unknown;
  };
  const expectedHosts = Object.values(ADDRESSES).flat().sort();
  assert.deepEqual(Object.keys(policy.allow).sort(), expectedHosts, 'only the short list is reachable');
  assert.equal('*' in policy.allow, false, 'never a wildcard host');
  assert.equal(policy.subnets, undefined, 'never a network range');
  for (const host of expectedHosts) assert.ok(Array.isArray(policy.allow[host]), `${host} has explicit rules`);
  assert.deepEqual(policy.allow['pictures.example'], []);
  assert.deepEqual(policy.allow['app.convert-and-flow.example'], []);
  assert.deepEqual(policy.allow['models.example'], [
    { transform: [{ headers: { 'x-api-key': MODEL_KEY } }] },
  ]);
  assert.equal(started.image, DEFAULT_SANDBOX_IMAGE);
  assert.equal(started.timeout, 600000);
  assert.deepEqual(started.resources, { vcpus: 2 });
  assert.match(started.name, /^ufa-job-[a-z0-9]+$/);
  assert.deepEqual(handle.sandbox, cap.sandboxes[0]);

  // Anything that could mean "allow everything" or a local range is refused.
  const badLists: Array<[string, Record<string, string[]>]> = [
    ['star', { ...ADDRESSES, pictureService: ['*'] }],
    ['allow-all', { ...ADDRESSES, pictureService: ['allow-all'] }],
    ['deny-all', { ...ADDRESSES, pictureService: ['deny-all'] }],
    ['cidr', { ...ADDRESSES, pictureService: ['0.0.0.0/0'] }],
    ['ipv4', { ...ADDRESSES, pictureService: ['127.0.0.1'] }],
    ['localhost', { ...ADDRESSES, pictureService: ['localhost'] }],
    ['internal', { ...ADDRESSES, pictureService: ['db.internal'] }],
    ['empty-required', { ...ADDRESSES, convertAndFlow: [] }],
    ['empty-required-2', { ...ADDRESSES, supabase: [] }],
  ];
  for (const [name, addresses] of badLists) {
    assert.throws(() => buildNetworkPolicy({ addresses }), /allow|address|host|local|empty/i, `refused: ${name}`);
  }
  assert.throws(
    () => buildNetworkPolicy({ addresses: ADDRESSES, modelCredential: { host: 'other.example', headers: { 'x-api-key': 'x' } } }),
    /allowed-address list/,
  );
  assert.throws(
    () => buildNetworkPolicy({ addresses: ADDRESSES, modelCredential: { host: '*.models.example', headers: { 'x-api-key': 'x' } } }),
    /exact model host/,
  );
  assert.throws(() => buildNetworkPolicy({ addresses: { convertAndFlow: ['a.example'], supabase: [] } }), /supabase/);

  assert.equal(hostOfAddress('https://App.Convert-And-Flow.example/path'), 'app.convert-and-flow.example');
  assert.throws(() => hostOfAddress('https://user:pass@app.example/x'));
  assert.deepEqual(normalizeAddresses(ADDRESSES).model, ['models.example']);
  assert.throws(() => normalizeAddresses(null as never));

  await handle.destroy();
  await handle.destroy();
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'destroy stops the sandbox once');
});

test('F101-A1: the time limit destroys a sandbox that is left running', async () => {
  const cap = makeFactory();
  const handle = await startSandbox({
    purpose: 'sign_in',
    name: 'ufa-signin-watchdog',
    timeoutMs: 30,
    network: { addresses: ADDRESSES },
    factory: cap.factory,
  });
  assert.equal(handle.timedOut, false);
  await sleep(120);
  assert.equal(handle.timedOut, true, 'the watchdog marked the time limit');
  assert.equal(handle.state, 'expired');
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'the sandbox was destroyed at its time limit');
  await handle.destroy();
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'destroy is idempotent');
});

// ---------------------------------------------------------------------------
// F101-A5 — saved copies are off for every sandbox this runner starts, the
// sign-in window's included.
// ---------------------------------------------------------------------------

test('F101-A5: saved copies are off on every start call, the sign-in window included', async () => {
  const cap = makeFactory();
  const job = await startJobSandbox({
    jobId: 'job_f101_a5',
    companyId: A,
    runId: 'run_f101_a5',
    timeoutMs: 60000,
    network: { addresses: ADDRESSES, modelCredential: MODEL_CREDENTIAL },
    env: JOB_SECRETS,
    factory: cap.factory,
  });
  const signIn = await startSignInSandbox({
    network: { addresses: ADDRESSES },
    factory: cap.factory,
  });
  assert.equal(cap.creates.length, 2);
  for (const started of cap.creates) {
    assert.equal(started.persistent, false, 'saved copies are off on every start');
  }
  assert.equal(job.purpose, 'job');
  assert.equal(signIn.purpose, 'sign_in');
  assert.equal(signIn.timeoutMs, DEFAULT_SIGNIN_TIME_LIMIT_MS);
  assert.equal(cap.creates[1].timeout, DEFAULT_SIGNIN_TIME_LIMIT_MS);
  assert.equal(cap.creates[1].tags?.purpose, 'sign_in');
  assert.equal(cap.creates[0].tags?.job_id, 'job_f101_a5');

  // Every Sandbox.create call in the app lives in sandbox.ts and sets persistent: false.
  const callers: string[] = [];
  for (const file of sourceFiles(webSrcRoot)) {
    if (readFileSync(file, 'utf8').includes(CREATE_MARKER)) callers.push(file);
  }
  assert.deepEqual(callers, [join(webSrcRoot, 'lib/sandbox.ts')], 'only the one starter starts a sandbox');
  const createAt = sandboxSource.indexOf(CREATE_MARKER);
  const createBlock = sandboxSource.slice(createAt, sandboxSource.indexOf('});', createAt) + 3);
  assert.match(createBlock, /persistent:\s*false/, 'read on the Sandbox.create call itself');
  const startBlock = sandboxSource.slice(
    sandboxSource.indexOf('export async function startSandbox'),
    sandboxSource.indexOf('export type StartJobSandboxInput'),
  );
  assert.match(startBlock, /persistent:\s*false/, 'read on the one starter call');
  assert.doesNotMatch(sandboxSource, /persistent:\s*true/);
  await job.destroy();
  await signIn.destroy();
  assert.equal(cap.sandboxes[0].stopCalls, 1);
  assert.equal(cap.sandboxes[1].stopCalls, 1);
});

// ---------------------------------------------------------------------------
// F101-A2 — the model key is never inside the sandbox at all; no secret is
// written into a file that outlives the job.
// ---------------------------------------------------------------------------

test('F101-A2: the model key goes only into the edge firewall rule, never into env or files', async () => {
  const cap = makeFactory(async (_params, sandbox) => {
    sandbox.files.set('/vercel/sandbox/ufa/heartbeat.json', Buffer.from(JSON.stringify({ beats: 1 })));
    return { exitCode: 0 };
  });
  const secretJob = await createJob(
    createInMemoryJobStore(),
    {
      company_id: A,
      kind: 'heavy',
      request_key: 'req_f101_a2',
      run_id: 'run_f101_a2',
      payload: { command: ['python3', 'work.py'] },
    },
    at(0),
  );
  // Start through the starter with the same hand-over the runner uses.
  const handle = await startJobSandbox({
    jobId: 'job_f101_a2',
    companyId: A,
    runId: 'run_f101_a2',
    timeoutMs: 60000,
    network: { addresses: ADDRESSES, modelCredential: MODEL_CREDENTIAL },
    env: buildJobEnv(secretJob.job, JOB_SECRETS, MODEL_CREDENTIAL),
    factory: cap.factory,
  });
  const started = cap.creates[0];
  assert.equal(started.env?.GOHIGHLEVEL_API_KEY, JOB_SECRETS.GOHIGHLEVEL_API_KEY);
  assert.equal(started.env?.UFA_COMPANY_ID, A);
  assert.equal(started.env?.UFA_RUN_ID, 'run_f101_a2');
  assert.equal(JSON.stringify(started.env).includes(MODEL_KEY), false, 'the model key is not in the sandbox env');
  assert.equal(JSON.stringify(started.tags).includes(MODEL_KEY), false, 'the model key is not in the tags');
  const serialised = JSON.stringify(started);
  assert.equal(serialised.split(MODEL_KEY).length - 1, 1, 'the model key appears once, in the network rule');
  const policy = started.networkPolicy as unknown as {
    allow: Record<string, Array<{ transform?: Array<{ headers: Record<string, string> }> }>>;
  };
  assert.deepEqual(policy.allow['models.example'][0].transform?.[0].headers, { 'x-api-key': MODEL_KEY });
  assert.equal(JSON.stringify(started).includes('authorization'), false);

  // The model key is refused as a job secret by name and by value.
  assert.throws(() => sanitizeJobSecrets({ MODEL_API_KEY: 'x' }, MODEL_CREDENTIAL), /model key/);
  assert.throws(() => sanitizeJobSecrets({ ANTHROPIC_API_KEY: 'x' }, MODEL_CREDENTIAL), /model key/);
  assert.throws(() => sanitizeJobSecrets({ GOHIGHLEVEL_API_KEY: MODEL_KEY }, MODEL_CREDENTIAL), /model key/);
  assert.throws(() => sanitizeJobSecrets({ GOHIGHLEVEL_API_KEY: `Bearer ${MODEL_KEY}` }, MODEL_CREDENTIAL), /model key/);
  assert.throws(() => sanitizeJobSecrets({ SUPABASE_SERVICE_ROLE_KEY: 'x' }), /infrastructure key/);
  assert.throws(() => sanitizeJobSecrets({ 'not a name': 'x' }), /upper-case/);
  assert.throws(() => sanitizeJobSecrets({ GOHIGHLEVEL_API_KEY: 'line1\nline2' }), /one non-empty line/);
  assert.throws(() => buildJobEnv(jobRow({ company_id: '../company_b' }), JOB_SECRETS), /opaque id/);

  await handle.destroy();
});

test('F101-A2: the written job spec and every file started with carry no secret or model key', async () => {
  const job = jobRow({ job_id: 'job_f101_a2_runner', run_id: 'run_f101_a2_runner' });
  const seenAttempts: number[] = [];
  const cap = makeFactory(async (_params, sandbox) => {
    const written = sandbox.writes.map((file) => file.content.toString('utf8')).join('\n');
    for (const value of Object.values(JOB_SECRETS)) {
      assert.equal(written.includes(value), false, 'no job secret is written into a sandbox file');
    }
    assert.equal(written.includes(MODEL_KEY), false, 'the model key is never written into a sandbox file');
    const spec = JSON.parse(sandbox.files.get(RUNNER_SPEC_PATH)?.toString('utf8') ?? '{}') as Record<string, unknown>;
    assert.equal(spec.company_id, A);
    assert.equal(spec.run_id, 'run_f101_a2_runner');
    assert.equal(spec.attempt, 1);
    assert.deepEqual(spec.command, ['python3', 'work.py']);
    assert.deepEqual(spec.secret_env_names, Object.keys(JOB_SECRETS).sort());
    assert.equal(spec.heartbeat_path, RUNNER_HEARTBEAT_PATH);
    assert.equal(sandbox.dirs.includes('/vercel/sandbox/ufa'), true);
    assert.deepEqual(sandbox.commands[0].args, ['-c', RUN_ONCE, RUNNER_ONCE_PATH, 'python3', '-m', 'engine.host.runner', 'run', '--spec', RUNNER_SPEC_PATH]);
    assert.equal(sandbox.commands[0].env, undefined, 'secrets only ride on the sandbox env, never a command');
    return { exitCode: 0 };
  });
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: (row) => {
      seenAttempts.push(row.attempts);
      return JOB_SECRETS;
    },
    readModelCredential: () => MODEL_CREDENTIAL,
    createSandbox: cap.factory,
    ...cap.kept,
    timeLimitSeconds: 5,
  });
  const outcome = await runner(job, {
    now: () => at(0),
    heartbeat: async () => job,
    shouldStop: async () => false,
  });
  assert.deepEqual(outcome, { state: 'done' });
  assert.deepEqual(seenAttempts, [1]);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'the sandbox is destroyed when the job ends');
  assert.equal(cap.creates[0].persistent, false);
  assert.equal(cap.creates[0].env?.GOHIGHLEVEL_API_KEY, JOB_SECRETS.GOHIGHLEVEL_API_KEY);
  assert.equal(JSON.stringify(cap.creates[0]).split(MODEL_KEY).length - 1, 1);
});

// ---------------------------------------------------------------------------
// F101-A3 — a job's files come back to the company's own folder only.
// ---------------------------------------------------------------------------

test('F101-A3: the runner takes the company from the job row and never from the payload', async () => {
  const forged = jobRow({ payload: { command: ['python3', 'work.py'], company_id: B } });
  assert.throws(() => buildJobSpec(forged, ADDRESSES, []), /another company/);
  assert.throws(
    () => buildJobSpec(jobRow({ payload: { command: 'python3 work.py' } }), ADDRESSES, []),
    /no work to run/,
  );
  assert.throws(
    () => buildJobSpec(jobRow({ payload: { command: ['python3', ''] } }), ADDRESSES, []),
    /list of plain arguments/,
  );
  assert.throws(() => buildJobSpec(jobRow({ payload: { command: [] } }), ADDRESSES, []), /no work to run/);
  assert.throws(() => buildJobSpec(jobRow({ run_id: null }), ADDRESSES, []), /no run/);

  // One runner per job: company A's sandbox gets A's run folder and A's secrets; B gets B's.
  const specs: Array<{ company_id: string; run_id: string }> = [];
  const cap = makeFactory(async (_params, sandbox) => {
    const spec = JSON.parse(sandbox.files.get(RUNNER_SPEC_PATH)?.toString('utf8') ?? '{}') as {
      company_id: string;
      run_id: string;
    };
    specs.push({ company_id: spec.company_id, run_id: spec.run_id });
    return { exitCode: 0 };
  });
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: (row) => ({ GOHIGHLEVEL_API_KEY: `secret-for-${row.company_id}` }),
    createSandbox: cap.factory,
    ...cap.kept,
    timeLimitSeconds: 5,
  });
  const runFor = async (companyId: string, jobId: string, runId: string): Promise<void> => {
    const row = jobRow({ job_id: jobId, company_id: companyId, run_id: runId });
    const outcome = await runner(row, { now: () => at(0), heartbeat: async () => row, shouldStop: async () => false });
    assert.deepEqual(outcome, { state: 'done' });
  };
  await runFor(A, 'job_f101_a3_a', 'run_f101_a3_a');
  await runFor(B, 'job_f101_a3_b', 'run_f101_a3_b');
  assert.deepEqual(specs.map((spec) => [spec.company_id, spec.run_id]), [
    [A, 'run_f101_a3_a'],
    [B, 'run_f101_a3_b'],
  ]);
  assert.equal(cap.creates.length, 2);
  assert.equal(cap.creates[0].env?.GOHIGHLEVEL_API_KEY, 'secret-for-company_demo_a');
  assert.equal(cap.creates[1].env?.GOHIGHLEVEL_API_KEY, 'secret-for-company_demo_b');
  assert.equal(JSON.stringify(cap.creates[0].env).includes('secret-for-company_demo_b'), false);
  assert.equal(JSON.stringify(cap.creates[1].env).includes('secret-for-company_demo_a'), false);
  assert.equal(cap.sandboxes.every((sandbox) => sandbox.stopCalls === 1), true);
});

// ---------------------------------------------------------------------------
// F101-A4 — a sandbox that outlives its time limit is destroyed and its job is
// taken back by the keeper.
// ---------------------------------------------------------------------------

test('F101-A4: a sandbox over its time limit is destroyed and the keeper takes the job back', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_f101_a4', 'run_f101_a4');
  let nowSeconds = 0;
  const clock = (): Date => at(nowSeconds);
  const attemptsSeen: number[] = [];
  const reasonsSeen: Array<string | null> = [];
  const cap = makeFactory(worksOn, async () => ({ exitCode: 0 }));
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: (row) => {
      attemptsSeen.push(row.attempts);
      reasonsSeen.push(row.reason);
      return JOB_SECRETS;
    },
    readModelCredential: () => MODEL_CREDENTIAL,
    createSandbox: cap.factory,
    ...cap.kept,
    keepComputer: keptIn(store),
  });

  const first = await minute(store, runner, clock);
  assert.deepEqual(first.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'running']]);
  assert.equal(cap.creates[0].timeout, 30 * 60 * 1000, 'its limit is its own and does not depend on the keeper');

  // Every keeper before the limit leaves it at work, and nothing is started beside it.
  for (nowSeconds = 60; nowSeconds <= 30 * 60; nowSeconds += 60) {
    const run = await minute(store, runner, clock);
    assert.deepEqual([run.reclaimed, run.started, cap.creates.length, cap.sandboxes[0].stopCalls], [[], [], 1, 0]);
  }
  assert.equal((await store.getJob(job.job_id))?.attempts, 1);

  // Vercel ends it at its limit; one that is still there a minute later is destroyed here.
  nowSeconds = 31 * 60 + 1;
  const second = await minute(store, runner, clock);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'the sandbox was destroyed at its time limit');
  assert.deepEqual(second.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'done']], 'the keeper took the job back');
  assert.deepEqual(attemptsSeen, [1, 2]);
  assert.deepEqual(reasonsSeen, [null, REASON_PICKED_UP]);
  assert.equal(cap.creates.length, 2);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'destroyed once');
  assert.equal(cap.sandboxes[1].stopCalls, 1, 'the second sandbox was destroyed when the job ended');
  const finished = (await store.getJob(job.job_id)) as JobRow;
  assert.deepEqual([finished.state, finished.attempts, finished.lease_expires_at], ['done', 2, null]);
});

test('F101-A4: a job past its time limit never starts a second computer while its old one cannot be ended', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_f101_overdue_stop', 'run_f101_overdue_stop');
  let nowSeconds = 0;
  const cap = makeFactory(worksOn);
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept, keepComputer: keptIn(store),
  });
  await minute(store, runner, () => at(nowSeconds));
  assert.equal(cap.creates.length, 1);
  const stop = cap.sandboxes[0].stop.bind(cap.sandboxes[0]);
  cap.sandboxes[0].stop = async () => { throw new Error('no answer'); };

  // More than a minute past the limit the old computer still cannot be ended: the job stays running and nothing starts beside it.
  nowSeconds = 31 * 60 + 1;
  const overdue = await minute(store, runner, () => at(nowSeconds));
  const still = (await store.getJob(job.job_id)) as JobRow;
  assert.deepEqual(overdue.started, []);
  assert.deepEqual([still.state, still.attempts, cap.creates.length, cap.sandboxes[0].status], ['running', 1, 1, 'running']);

  // Once it can be ended, the next keeper takes the job back and starts one new computer.
  cap.sandboxes[0].stop = stop;
  nowSeconds += 60;
  const next = await minute(store, runner, () => at(nowSeconds));
  assert.deepEqual(next.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'running']]);
  assert.equal(cap.creates.length, 2);
  assert.equal(cap.sandboxes[0].status, 'stopped');
});

test('F101-A4: a job picked up after a restart past its limit ends its old computer or starts none', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_f101_restart_stop', 'run_f101_restart_stop');
  let nowSeconds = 0;
  const cap = makeFactory(worksOn);
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept, keepComputer: keptIn(store),
  });
  await minute(store, runner, () => at(nowSeconds));
  assert.equal(cap.creates.length, 1);
  const stop = cap.sandboxes[0].stop.bind(cap.sandboxes[0]);
  cap.sandboxes[0].stop = async () => { throw new Error('no answer'); };

  // After a restart the lease is long gone and the job is picked up again more than a minute past its limit.
  nowSeconds = 31 * 60 + 1;
  await store.transition(job.job_id, { state: 'running' }, { lease_expires_at: utcSeconds(at(nowSeconds - 1)) });
  await keeperRun(keeper(store, runner, () => at(nowSeconds)));
  const still = (await store.getJob(job.job_id)) as JobRow;
  assert.deepEqual([still.state, cap.creates.length, cap.sandboxes[0].status], ['running', 1, 'running']);

  // Once the old computer can be ended, the next keeper ends it before starting the new one.
  cap.sandboxes[0].stop = stop;
  nowSeconds += 60;
  await keeperRun(keeper(store, runner, () => at(nowSeconds)));
  assert.deepEqual([cap.creates.length, cap.sandboxes[0].status], [2, 'stopped']);
});

test('F101-A4: a job Vercel ended at its limit goes on in a new computer, one killed before it fails, and a stopped one stays stopped', async () => {
  for (const exitCode of [143, 137, 65]) {
    for (const [endsAt, stop, state, computers] of [[30 * 60, false, 'done', 2], [20 * 60, false, 'failed', 1], [30 * 60, true, 'stopped', 1]] as const) {
      const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
      const job = await seedHeavy(store, 'req_f101_limit', 'run_f101_limit');
      let nowSeconds = 0;
      let finish: (result: RunResult) => void = () => undefined;
      const cap = makeFactory(() => new Promise((ended) => (finish = ended)), async () => ({ exitCode: 0 }));
      const runner = createSandboxJobRunner({
        addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept, keepComputer: keptIn(store),
      });
      await minute(store, runner, () => at(nowSeconds));
      for (nowSeconds = 60; nowSeconds < endsAt; nowSeconds += 60) await minute(store, runner, () => at(nowSeconds));
      finish({ exitCode, stderr: 'Terminated' });
      if (stop) await requestJobStop(store, job.job_id, A, at(nowSeconds));
      await minute(store, runner, () => at(nowSeconds));
      const ended = (await store.getJob(job.job_id)) as JobRow;
      assert.deepEqual([ended.state, cap.creates.length, cap.sandboxes[0].stopCalls], [state, computers, 1], `${exitCode} at ${endsAt}`);
    }
  }
});

test('F101-A4: a running job renews its lease while the sandbox runs and a stop destroys the sandbox', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_f101_hb', 'run_f101_hb');
  let nowSeconds = 0;
  const clock = (): Date => at(nowSeconds);
  let finish: (result: RunResult) => void = () => undefined;
  const cap = makeFactory(worksOn, () => new Promise((ended) => (finish = ended)));
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept, keepComputer: keptIn(store),
  });
  await minute(store, runner, clock);
  await requestJobStop(store, job.job_id, A, at(1));
  nowSeconds = 60;
  // Vercel does not answer the first stop: the job is not called stopped while it may still work.
  const stop = cap.sandboxes[0].stop.bind(cap.sandboxes[0]);
  cap.sandboxes[0].stop = async () => { throw new Error('no answer'); };
  await minute(store, runner, clock);
  assert.equal((await store.getJob(job.job_id))?.state, 'running');
  cap.sandboxes[0].stop = stop;
  nowSeconds = 120;
  await minute(store, runner, clock);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'a stop request destroys the sandbox');
  const stopped = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.stop_requested, true);

  // Same runner path, normal end: the lease was renewed, so no take-back.
  const job2 = await seedHeavy(store, 'req_f101_hb2', 'run_f101_hb2');
  for (let looks = 0; looks < 20; looks += 1, nowSeconds += 60) {
    await minute(store, runner, clock);
    const lease = Date.parse(String((await store.getJob(job2.job_id))?.lease_expires_at));
    assert.ok(lease > clock().getTime() + 120_000, 'one missed keeper loses nothing');
  }
  finish({ exitCode: 0 });
  await sleep(0);
  await minute(store, runner, clock);
  const done = (await store.getJob(job2.job_id)) as JobRow;
  assert.deepEqual([done.state, done.attempts, cap.creates.length], ['done', 1, 2]);
  assert.ok(store.heartbeatsFor(job2.job_id).length >= 20, 'the running job renewed its lease');
  assert.equal(cap.sandboxes[1].stopCalls, 1);
});

test('one job never works in two sandboxes: a lost lease destroys its own, and a new attempt first ends the old one', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_two', 'run_two');
  const cap = makeFactory(worksOn);
  let answers = true;
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept, keepComputer: keptIn(store),
    findSandbox: async (name) => {
      if (!answers) throw new Error('no answer');
      return cap.kept.findSandbox(name);
    },
  });
  const working = () => cap.sandboxes.filter((sandbox) => sandbox.status === 'running').length;
  const nothing = { now: () => at(0), shouldStop: async () => false, heartbeat: async () => { throw new Error('The job lease was lost.'); } };
  await minute(store, runner, () => at(0));
  const looked = (await store.getJob(job.job_id)) as JobRow;

  // Vercel does not answer for so long that the lease runs out: nothing starts beside a computer that may still work.
  answers = false;
  await store.transition(job.job_id, { state: 'running' }, { lease_expires_at: utcSeconds(at(30)) });
  await keeperRun(keeper(store, runner, () => at(60)));
  assert.deepEqual([(await store.getJob(job.job_id))?.attempts, cap.creates.length, working()], [2, 1, 1]);
  answers = true;
  await keeperRun(keeper(store, runner, () => at(600)));
  assert.deepEqual([(await store.getJob(job.job_id))?.attempts, cap.creates.length, working()], [3, 2, 1], 'the old one ended before the new one was made');

  // A keeper that still held the first attempt's row finds the lease gone.
  cap.sandboxes[0].status = 'running';
  assert.deepEqual(await runner(looked, nothing), { state: 'running' });
  assert.deepEqual([cap.sandboxes[0].status, cap.sandboxes[1].status], ['stopped', 'running']);

  // The lease lost while the sandbox was being made: the job is never started in it.
  const row = jobRow({ job_id: 'job_late' });
  let beats = 0;
  const late = { ...nothing, heartbeat: async () => ((beats += 1) > 1 ? nothing.heartbeat() : row) };
  assert.deepEqual(await createSandboxJobRunner({
    addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept,
  })(row, late), { state: 'running' });
  assert.deepEqual([cap.sandboxes[2].commands.length, cap.sandboxes[2].status], [0, 'stopped']);
});

test('a start that arrives twice runs the job once, and both ends say the same', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'once-'));
  const start = () => new Promise<[number | null, string]>((ended) => {
    const child = spawn('sh', ['-c', RUN_ONCE, join(dir, 'job'), 'sh', '-c', `echo x >>"${dir}/runs"; sleep 1; echo why >&2; exit 77`]);
    let said = '';
    child.stderr.on('data', (part) => (said += part));
    child.on('close', (code) => ended([code, said.trim()]));
  });
  assert.deepEqual(await Promise.all([start(), start()]), [[77, 'why'], [77, 'why']]);
  assert.equal(readFileSync(join(dir, 'runs'), 'utf8'), 'x\n');
  rmSync(dir, { recursive: true });
});

test("a failure's words lose the job's own pass and its database address, and are not shown when they cannot be checked", async () => {
  const words = ['Broken at postgresql:', '//ufa_job_1.ref:planted-own-password', '@pooler.example:6543/postgres with eyJhbGci.eyJyb2xl.c2ln'].join('');
  for (const [readable, expected] of [[true, /^Broken at \[hidden\]pooler\.example:6543\/postgres with \[hidden\]$/], [false, /^The sandbox job exited with code 1\.$/]] as const) {
    const cap = makeFactory(async () => ({ exitCode: 1, stderr: words }));
    const row = jobRow();
    const outcome = await createSandboxJobRunner({
      addresses: ADDRESSES, readJobSecrets: () => JOB_SECRETS, createSandbox: cap.factory, ...cap.kept,
      readHandedSecrets: async () => (readable ? [] : Promise.reject(new Error('not now'))),
    })(row, { now: () => at(0), heartbeat: async () => row, shouldStop: async () => false });
    assert.equal(outcome.state, 'failed');
    assert.match('reason' in outcome ? String(outcome.reason) : '', expected);
  }
});

test('F101-A4: a failed job keeps its plain reason and never echoes a secret', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_f101_fail', 'run_f101_fail');
  const cap = makeFactory(async () => ({
    exitCode: 1,
    stderr: `failed with ${JOB_SECRETS.GOHIGHLEVEL_API_KEY} and ${MODEL_KEY}`,
  }));
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: () => JOB_SECRETS,
    readModelCredential: () => MODEL_CREDENTIAL,
    createSandbox: cap.factory,
    ...cap.kept,
    timeLimitSeconds: 5,
  });
  const run = await keeperRun(keeper(store, runner, () => at(0)));
  assert.deepEqual(run.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'failed']]);
  const failed = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(failed.state, 'failed');
  assert.ok(failed.reason);
  assert.equal(failed.reason.includes(JOB_SECRETS.GOHIGHLEVEL_API_KEY), false, 'the job secret is hidden');
  assert.equal(failed.reason.includes(MODEL_KEY), false, 'the model key is hidden');
  assert.match(failed.reason, /\[hidden\]/);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'a failed job destroys its sandbox');
});

// ---------------------------------------------------------------------------
// F101-A6 — no test starts a real sandbox; the proof run is Trevor's.
// ---------------------------------------------------------------------------

test('F101-A6: every test call uses a stand-in factory and never the real Sandbox', async () => {
  const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const packageName = ['@vercel', 'sandbox'].join('/');
  assert.equal(testSource.includes(`'${packageName}'`), false, 'the tests do not import the live client');
  assert.equal(testSource.includes(CREATE_MARKER), false, 'no test writes a literal live create call');
  // The production factory is the only place the live client is called, and it
  // is never reached when a stand-in factory is passed.
  const productionFactoryAt = sandboxSource.indexOf('export const vercelSandboxFactory');
  assert.ok(productionFactoryAt > 0);
  const cap = makeFactory();
  const handle = await startJobSandbox({
    jobId: 'job_f101_a6',
    companyId: A,
    runId: 'run_f101_a6',
    timeoutMs: 60000,
    network: { addresses: ADDRESSES },
    factory: cap.factory,
  });
  assert.equal(cap.creates.length, 1);
  assert.equal(cap.creates[0].persistent, false);
  await handle.destroy();
  assert.equal(DEFAULT_JOB_TIME_LIMIT_SECONDS, 1800);
});

test('F101 source stays portable and takes no absolute Mac path', () => {
  const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const text of [sandboxSource, testSource]) {
    assert.equal(text.includes(HOME_PREFIX), false);
    assert.equal(text.includes(VOLUME_PREFIX), false);
  }
  assert.equal(DEFAULT_SIGNIN_TIME_LIMIT_MS, 600000);
});
