import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_JOB_TIME_LIMIT_SECONDS,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SIGNIN_TIME_LIMIT_MS,
  RUNNER_HEARTBEAT_PATH,
  RUNNER_SPEC_PATH,
  buildJobEnv,
  buildJobSpec,
  buildNetworkPolicy,
  createSandboxJobRunner,
  hostOfAddress,
  normalizeAddresses,
  sanitizeJobSecrets,
  startJobSandbox,
  startSandbox,
  startSignInSandbox,
  type ModelCredential,
  type SandboxAddresses,
  type SandboxCreateParams,
  type SandboxFactory,
  type SandboxLike,
  type SandboxRunCommandParams,
} from '../../src/lib/sandbox';
import {
  REASON_PICKED_UP,
  createInMemoryJobStore,
  createJob,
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

class StandInSandbox implements SandboxLike {
  readonly name: string;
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

  async runCommand(params: SandboxRunCommandParams): Promise<{ exitCode: number; stdout(): Promise<string>; stderr(): Promise<string> }> {
    this.commands.push(params);
    const result = await this.behaviour(params, this);
    return {
      exitCode: result.exitCode,
      stdout: async () => result.stdout ?? '',
      stderr: async () => result.stderr ?? '',
    };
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

function makeFactory(...behaviours: RunBehaviour[]): {
  creates: SandboxCreateParams[];
  sandboxes: StandInSandbox[];
  factory: SandboxFactory;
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
  return { creates, sandboxes, factory };
}

function waitForAbort(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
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
    assert.deepEqual(sandbox.commands[0].args, ['-m', 'engine.host.runner', 'run', '--spec', RUNNER_SPEC_PATH]);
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
    timeLimitSeconds: 5,
    heartbeatEveryMs: 20,
    pollMs: 10,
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
    timeLimitSeconds: 5,
    heartbeatEveryMs: 1000,
    pollMs: 10,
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
  const hang: RunBehaviour = (params) => waitForAbort(params.signal);
  const finish: RunBehaviour = async () => ({ exitCode: 0 });
  const cap = makeFactory(hang, finish);
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: (row) => {
      attemptsSeen.push(row.attempts);
      reasonsSeen.push(row.reason);
      return JOB_SECRETS;
    },
    readModelCredential: () => MODEL_CREDENTIAL,
    createSandbox: cap.factory,
    timeLimitSeconds: 0.08,
    heartbeatEveryMs: 500,
    pollMs: 10,
  });

  const first = await keeperRun(keeper(store, runner, clock));
  assert.deepEqual(first.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'running']]);
  assert.equal(cap.creates.length, 1);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'the sandbox was destroyed at its time limit');
  const stillRunning = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stillRunning.state, 'running');
  assert.equal(stillRunning.attempts, 1);
  assert.equal(stillRunning.lease_expires_at, utcSeconds(at(5)), 'the lease was set at claim and not renewed');
  assert.equal(cap.creates[0].timeout, 80);

  // A keeper run before the lease runs out leaves the job be.
  nowSeconds = 3;
  const early = await keeperRun(keeper(store, runner, clock));
  assert.deepEqual(early.reclaimed, []);
  assert.equal(cap.creates.length, 1);

  // Once the lease runs out the keeper takes the job back and runs it again.
  nowSeconds = 10;
  const second = await keeperRun(keeper(store, runner, clock));
  assert.deepEqual(second.reclaimed, [job.job_id], 'the keeper took the job back');
  assert.deepEqual(second.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'done']]);
  assert.deepEqual(attemptsSeen, [1, 2]);
  assert.deepEqual(reasonsSeen, [null, REASON_PICKED_UP]);
  assert.equal(cap.creates.length, 2);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'destroyed once');
  assert.equal(cap.sandboxes[1].stopCalls, 1, 'the second sandbox was destroyed when the job ended');
  const finished = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(finished.state, 'done');
  assert.equal(finished.attempts, 2);
  assert.equal(finished.lease_expires_at, null);
});

test('F101-A4: a running job renews its lease while the sandbox runs and a stop destroys the sandbox', async () => {
  const store = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job = await seedHeavy(store, 'req_f101_hb', 'run_f101_hb');
  let nowSeconds = 0;
  const clock = (): Date => at(nowSeconds);
  const cap = makeFactory(async (params) => {
    await sleep(30);
    await requestJobStop(store, job.job_id, A, at(1));
    return waitForAbort(params.signal);
  });
  const runner = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: () => JOB_SECRETS,
    createSandbox: cap.factory,
    timeLimitSeconds: 5,
    heartbeatEveryMs: 10,
    pollMs: 10,
  });
  const run = await keeperRun(keeper(store, runner, clock));
  assert.deepEqual(run.started.map((entry) => [entry.job_id, entry.state]), [[job.job_id, 'stopped']]);
  assert.equal(cap.sandboxes[0].stopCalls, 1, 'a stop request destroys the sandbox');
  const stopped = (await store.getJob(job.job_id)) as JobRow;
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.stop_requested, true);
  assert.ok(store.heartbeatsFor(job.job_id).length >= 1, 'the running job wrote a heartbeat');
  nowSeconds = 1;

  // Same runner path, normal end: the lease was renewed, so no take-back.
  const store2 = createInMemoryJobStore({ companies: [{ company_id: A, app_on: false }] });
  const job2 = await seedHeavy(store2, 'req_f101_hb2', 'run_f101_hb2');
  const cap2 = makeFactory(async () => {
    await sleep(60);
    return { exitCode: 0 };
  });
  const runner2 = createSandboxJobRunner({
    addresses: ADDRESSES,
    readJobSecrets: () => JOB_SECRETS,
    createSandbox: cap2.factory,
    timeLimitSeconds: 5,
    heartbeatEveryMs: 15,
    pollMs: 10,
  });
  const run2 = await keeperRun(keeper(store2, runner2, () => at(0)));
  assert.deepEqual(run2.started.map((entry) => [entry.job_id, entry.state]), [[job2.job_id, 'done']]);
  assert.ok(store2.heartbeatsFor(job2.job_id).length >= 1, 'the running job renewed its lease');
  const beatRow = store2.heartbeatsFor(job2.job_id)[0];
  assert.ok(Date.parse(beatRow.lease_expires_at) > Date.parse(beatRow.beat_at));
  assert.equal(cap2.sandboxes[0].stopCalls, 1);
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
    timeLimitSeconds: 5,
    heartbeatEveryMs: 1000,
    pollMs: 10,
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
