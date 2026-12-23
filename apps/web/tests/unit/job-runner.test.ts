// F98/F101 — the runner the keeper uses in production. The engine, the database
// and the sandbox are stand-ins; the runner, the keeper and the readers are real.
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import '../setup/safe-assert';
import type { SupabaseClient } from '@supabase/supabase-js';
import { POST } from '../../src/app/api/keeper/route';
import { createProductionJobRunner, ENGINE_TICK_ACTION } from '../../src/lib/job-runner';
import {
  connectJobRunner,
  createInMemoryJobStore,
  createJob,
  easternDay,
  keeperRun,
  requestJobStop,
  resumeWaitingJob,
  type InMemoryJobStore,
  type JobKind,
  type JobRow,
} from '../../src/lib/jobs';
import type { SandboxCreateParams, SandboxLike } from '../../src/lib/sandbox';
import { createSessionThreadDeps, sendOwnerMessage } from '../../src/lib/thread';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';
const OWNER = '44444444-4444-4444-8444-444444444444';
const TURN_1 = '55555555-5555-4555-8555-555555555551';
const TURN_2 = '55555555-5555-4555-8555-555555555552';
const RUN = 'run_a';
const MODEL_KEY = 'planted-model-key-A';
const OTHER_KEY = 'planted-model-key-B';
const ENGINE_SECRET = 'planted-engine-secret';
const T = '2026-12-23T18:00:00Z';
const NOW = new Date('2026-12-23T18:05:00Z');

type Row = Record<string, any>;

// Just enough of the database client: filters, order, one row, update, insert, rpc.
class StandInDatabase {
  tables: Record<string, Row[]> = {};
  rpcs: Array<{ fn: string; args: Row }> = [];
  secrets: Record<string, string> = {
    [`${A}|MODEL_A`]: MODEL_KEY,
    [`${B}|MODEL_B`]: OTHER_KEY,
    [`${A}|caf_location_id`]: 'planted-location',
    [`${A}|caf_private_token`]: 'planted-private-token',
    [`${A}|caf_signin_token`]: 'planted-signin-token',
  };

  schema(): this {
    return this;
  }

  async rpc(fn: string, args: Row) {
    this.rpcs.push({ fn, args });
    const name = args.p_name ?? args.p_secret_name;
    return { data: this.secrets[`${args.p_company_id}|${name}`] ?? null, error: null };
  }

  from(table: string) {
    const rows = (this.tables[table] ??= []);
    const tests: Array<(row: Row) => boolean> = [];
    let patch: Row | null = null;
    let sort: { column: string; ascending: boolean } | null = null;
    let most = Infinity;
    const run = (): Row[] => {
      const found = rows.filter((row) => tests.every((matches) => matches(row)));
      if (patch) found.forEach((row) => Object.assign(row, patch));
      if (sort) {
        const { column, ascending } = sort;
        found.sort((a, b) => (a[column] < b[column] ? -1 : a[column] > b[column] ? 1 : 0) * (ascending ? 1 : -1));
      }
      return found.slice(0, most).map((row) => ({ ...row }));
    };
    const query: any = {
      select: () => query,
      insert: (row: Row) => {
        const stored = { id: `00000000-0000-4000-8000-${String(rows.length + 1).padStart(12, '0')}`, ...row };
        rows.push(stored);
        tests.push((candidate) => candidate === stored);
        return query;
      },
      update: (values: Row) => ((patch = values), query),
      eq: (column: string, value: unknown) => (tests.push((row) => row[column] === value), query),
      is: (column: string, value: unknown) => (tests.push((row) => (row[column] ?? null) === value), query),
      in: (column: string, values: unknown[]) => (tests.push((row) => values.includes(row[column])), query),
      order: (column: string, how: { ascending?: boolean } = {}) => ((sort = { column, ascending: how.ascending !== false }), query),
      limit: (count: number) => ((most = count), query),
      range: () => query,
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      single: async () => ({ data: run()[0] ?? null, error: null }),
      then: (done: (answer: unknown) => unknown, failed?: (error: unknown) => unknown) =>
        Promise.resolve({ data: run(), error: null }).then(done, failed),
    };
    return query;
  }
}

function connection(companyId: string, id: string, chosen: boolean, extra: Row = {}): Row {
  return {
    connection_id: id,
    company_id: companyId,
    connection_name: `Model ${id}`,
    kind: '9router_style',
    address: 'https://models.example.test/v1',
    key_name: companyId === A ? 'MODEL_A' : 'MODEL_B',
    chosen,
    healthy: true,
    last_passed_at: null,
    ...extra,
  };
}

function event(seq: number, body: Row): Row {
  const stored = { chat_id: CHAT, turn_id: TURN_1, created_at: T, occurred_at: T, origin: { door: 'app', ref: `studio:${CHAT}` }, ...body };
  return { client_id: A, event_id: body.event_id, run_id: null, seq, kind: body.kind, text: JSON.stringify(stored) };
}

function turnRow(id: string, seq: number, text: string, page: string | null = null): Row {
  return {
    id, company_id: A, chat_id: CHAT, seq, role: 'owner', text, page_ref: page, request_key: `req_${seq}`,
    edited_from_id: null, origin_tag: `studio:${CHAT}`, created_at: T,
  };
}

type EngineCall = { url: string; authorization: string | null; body: Row };

function harness(answer: (body: Row) => unknown) {
  const db = new StandInDatabase();
  db.tables = {
    chats: [{ id: CHAT, company_id: A, title: 'Class', state: 'working', last_activity_at: T, hidden: false, created_at: T, updated_at: T }],
    turns: [turnRow(TURN_1, 1, 'Make me a page.'), turnRow(TURN_2, 2, 'The evening class.', 'page_1')],
    chat_campaign_links: [{ company_id: A, chat_id: CHAT, run_id: RUN, linked_at: T }],
    model_connections: [
      connection(B, 'conn_b', true),
      connection(A, 'conn_spare', false, { key_name: 'MODEL_SPARE' }),
      connection(A, 'conn_a', true),
    ],
    events: [
      event(1, { event_id: 'message:1', kind: 'message', role: 'agent', text: 'I can do that.' }),
      event(2, {
        event_id: 'card:question:1', kind: 'card', card_kind: 'question',
        payload: { question_id: 'q_1', questions: [{ question_id: 'q_1', prompt: 'Which class?' }] },
      }),
    ],
    records: [
      { client_id: A, kind: 'campaign', record_id: RUN, run_id: RUN, revision: 3, text: JSON.stringify({ client_id: A, run_id: RUN, working_mode: 'drive_it_myself' }) },
    ],
    caf_connections: [{ company_id: A, state: 'linked', note: null, last_worked_at: T, linked_at: T, created_at: T, updated_at: T }],
    approvals: [],
  };
  const jobs = createInMemoryJobStore({ companies: [{ company_id: A, app_on: true }] });
  const calls: EngineCall[] = [];
  const sandboxes: SandboxCreateParams[] = [];
  const files: string[] = [];
  let stopped = 0;
  let clock = NOW.getTime();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Row;
    calls.push({ url: String(url), authorization: new Headers(init.headers).get('authorization'), body });
    const given = answer(body);
    return given instanceof Response ? given : Response.json(given);
  }) as unknown as typeof fetch;
  const makeRunner = () =>
    createProductionJobRunner({
      client: db as unknown as SupabaseClient,
      jobs,
      fetchImpl,
      now: () => new Date(clock),
      createSandbox: async (params) => {
        sandboxes.push(params);
        return {
          name: params.name,
          mkDir: async () => undefined,
          writeFiles: async (written: Array<{ content: Buffer }>) => void files.push(...written.map((file) => file.content.toString('utf8'))),
          runCommand: async () => {
            clock += 30_000;
            return { exitCode: 0, stdout: async () => '', stderr: async () => '' };
          },
          readFileToBuffer: async () => null,
          stop: async () => void (stopped += 1),
        } as SandboxLike;
      },
    });
  const keep = async (timedEngine?: false) => {
    const runner = makeRunner();
    assert.ok(runner, 'the settings are there, so there is a runner');
    return keeperRun({ store: jobs, runner, timedEngine, now: () => new Date(clock) });
  };
  return {
    db, jobs, calls, sandboxes, files, makeRunner, keep,
    stopped: () => stopped,
    later: (ms: number) => void (clock += ms),
    now: () => new Date(clock),
  };
}

async function queue(jobs: InMemoryJobStore, kind: JobKind, key: string, payload: Row, more: Row = {}): Promise<JobRow> {
  const input = { company_id: A, kind, request_key: key, payload, ...more };
  return (await createJob(jobs, input, NOW)).job;
}

const queueTurn = (jobs: InMemoryJobStore, turnId = TURN_2, key = 'req_2') =>
  queue(jobs, 'turn', key, { turn_id: turnId, chat_id: CHAT }, { chat_id: CHAT, run_id: RUN });

const SETTINGS = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.example.test',
  SUPABASE_SERVICE_ROLE_KEY: 'planted-server-key',
  APP_ADDRESS: 'https://studio.example.test',
  UFA_ENGINE_SECRET: ENGINE_SECRET,
  UFA_SANDBOX_IMAGE: 'registry.example.test/ufa-worker:pin',
  CRON_SECRET: 'planted-cron-secret',
  FUNNEL_STUDIO_PAUSED: undefined,
} as const;
let before: Record<string, string | undefined> = {};

beforeEach(() => {
  before = {};
  for (const [name, value] of Object.entries(SETTINGS)) {
    before[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  connectJobRunner(null);
});

afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('a queued turn goes to the engine once with its chat, its model and its key, and becomes done', async () => {
  const h = harness(() => ({ state: 'done', waiting_on: null, reason: null }));
  const job = await queueTurn(h.jobs);
  await h.keep(false);

  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'done');
  assert.equal(h.calls.length, 1);
  const [{ url, authorization, body }] = h.calls;
  assert.equal(url, 'https://studio.example.test/api/engine');
  assert.equal(authorization, `Bearer ${ENGINE_SECRET}`);
  assert.equal(body.op, 'turn');
  assert.equal(body.company_id, A);
  assert.equal(body.chat_id, CHAT);
  assert.equal(body.turn_id, TURN_2);
  assert.equal(body.owner_message, 'The evening class.');
  assert.equal(body.run_id, RUN);
  assert.match(body.header_line, /mode=drive_it_myself/, 'the stored working mode');
  assert.deepEqual(body.notes, ['The page the owner has open: page_1']);
  assert.deepEqual(body.conversation, [
    { role: 'owner', text: 'Make me a page.' },
    { role: 'agent', text: 'I can do that.\n\nWhich class?' },
  ]);
  assert.deepEqual(body.model_connections.map((row: Row) => [row.connection_id, row.company_id, row.chosen]), [['conn_a', A, true]]);
  assert.deepEqual(body.secrets, { MODEL_A: MODEL_KEY }, 'the chosen connection of this company and no other key');
  assert.equal(h.db.tables.chats[0].state, 'idle');

  const stored = JSON.stringify(await h.jobs.listJobs());
  for (const secret of [MODEL_KEY, OTHER_KEY, ENGINE_SECRET]) assert.ok(!stored.includes(secret), 'no secret in a job row');
});

test('a turn that asks for an approval waits, and is over once the owner has decided', async () => {
  const waiting = { state: 'waiting', waiting_on: 'approval', reason: "Waiting for the owner's yes to page.publish.", approval_id: 'approval_1' };
  const h = harness(() => waiting);
  h.db.tables.approvals.push(
    { company_id: B, approval_id: 'approval_1', status: 'approved' },
    { company_id: A, approval_id: 'approval_1', status: 'pending' },
  );
  const job = await queueTurn(h.jobs);
  await h.keep(false);
  const waited = await h.jobs.getJob(job.job_id);
  assert.equal(waited?.state, 'waiting');
  assert.equal(waited?.waiting_on, 'approval');
  assert.equal(waited?.reason, waiting.reason);
  assert.equal(h.db.tables.chats[0].state, 'waiting');

  h.db.tables.approvals[1].status = 'approved';
  await resumeWaitingJob(h.jobs, job.job_id, A, h.now());
  await h.keep(false);
  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'done');
});

test('an answer to a question starts the next turn and ends the turn that asked', async () => {
  const h = harness((body) =>
    body.turn_id === TURN_1 ? { state: 'waiting', waiting_on: 'owner', reason: 'Which class?', question_id: 'q_1' } : { state: 'done' },
  );
  h.db.tables.turns.pop();
  const asked = await queueTurn(h.jobs, TURN_1, 'req_1');
  await h.keep(false);
  assert.equal((await h.jobs.getJob(asked.job_id))?.waiting_on, 'owner');

  const client = h.db as unknown as SupabaseClient;
  const deps = { ...createSessionThreadDeps({ url: 'x', publicKey: 'x', token: 'x', client, engineClient: client, now: h.now }), jobs: h.jobs };
  const sent = await sendOwnerMessage(deps, { companyId: A, userId: OWNER, role: 'owner' }, {
    chat_id: CHAT, text: 'The evening class.', request_key: 'answer_1',
  } as Parameters<typeof sendOwnerMessage>[2]);
  assert.equal(sent.kind, 'turn', 'the answer is a turn, not a message held in line');
  await h.keep(false);

  assert.equal((await h.jobs.getJob(asked.job_id))?.state, 'done');
  assert.deepEqual((await h.jobs.listJobs()).map((job) => job.state), ['done', 'done']);
  assert.equal(h.calls.at(-1)?.body.owner_message, 'The evening class.');
});

test('with no chosen model the turn waits in plain words and nothing is sent', async () => {
  const h = harness(() => ({ state: 'done' }));
  h.db.tables.model_connections = [connection(B, 'conn_b', true), connection(A, 'conn_a', false)];
  const job = await queueTurn(h.jobs);
  await h.keep(false);
  const waited = await h.jobs.getJob(job.job_id);
  assert.equal(waited?.waiting_on, 'model');
  assert.match(String(waited?.reason), /Connections/);
  assert.equal(h.calls.length, 0);
});

test('a turn never reads a message of another company', async () => {
  const h = harness(() => ({ state: 'done' }));
  h.db.tables.turns[1].company_id = B;
  const job = await queueTurn(h.jobs);
  await h.keep(false);
  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'failed');
  assert.equal(h.calls.length, 0);
});

test('an engine that does not answer is asked again by a later keeper, three times, then the job fails', async () => {
  const h = harness(() => new Response('secret internals', { status: 500 }));
  const job = await queueTurn(h.jobs);
  for (const attempt of [1, 2, 3]) {
    await h.keep(false);
    assert.equal(h.calls.length, attempt);
    h.later(100_000);
  }
  const failed = await h.jobs.getJob(job.job_id);
  assert.equal(failed?.state, 'failed');
  assert.ok(!String(failed?.reason).includes('secret internals'));
  assert.equal(h.db.tables.chats[0].state, 'idle');
});

test('a stop asked for during a turn ends the job as stopped', async () => {
  const h = harness(() => ({ state: 'done' }));
  const job = await queueTurn(h.jobs);
  const runner = h.makeRunner();
  assert.ok(runner);
  await keeperRun({
    store: h.jobs, timedEngine: false, now: h.now,
    runner: async (row, ctx) => {
      await requestJobStop(h.jobs, job.job_id, A, h.now());
      return runner(row, ctx);
    },
  });
  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'stopped');
});

test('due timed work goes to the engine as its own tick for that company', async () => {
  const h = harness(() => ({ ran: [], missed: [], next_due_at: null }));
  await h.keep();
  const [job] = await h.jobs.listJobs();
  assert.equal(job.state, 'done');
  assert.deepEqual(h.calls.map((call) => [call.body.op, call.body.company_id, call.body.command]), [
    ['command', A, { client_id: A, action: ENGINE_TICK_ACTION, inputs: { period_key: easternDay(NOW) } }],
  ]);
});

test('a light job runs its one command, and a command of another company is refused unsent', async () => {
  const h = harness(() => ({ state: 'refused', message: 'That page has changed.' }));
  const own = await queue(h.jobs, 'light', 'light_1', { command: { client_id: A, action: 'page.history' } });
  const foreign = await queue(h.jobs, 'light', 'light_2', { command: { client_id: B, action: 'page.history' } });
  await h.keep(false);
  assert.equal((await h.jobs.getJob(own.job_id))?.state, 'failed');
  assert.equal((await h.jobs.getJob(own.job_id))?.reason, 'That page has changed.');
  assert.equal((await h.jobs.getJob(foreign.job_id))?.state, 'failed');
  assert.equal(h.calls.length, 1);
});

test('an approved action is carried out on the stored campaign and account', async () => {
  const h = harness((body) => {
    if (body.op !== 'records') return { state: 'done', message: 'Published.' };
    const campaign = { client_id: A, run_id: RUN, revision: 7, workspace_id: 'ws_1', location_id: 'loc_1' };
    return { records: body.kinds[0] === 'campaign' ? [campaign] : [{ client_id: A, binding_id: 'binding_1', location_id: 'loc_1' }] };
  });
  const payload = { action: 'approval.run', approval_id: 'approval_1', decided_by: OWNER };
  const job = await queue(h.jobs, 'light', 'approval_action:approval_1', payload, { run_id: RUN });
  await h.keep(false);
  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'done');
  const { command } = h.calls.at(-1)!.body;
  assert.deepEqual(
    [command.action, command.inputs, command.client_id, command.run_id, command.workspace_id, command.location_id, command.binding_id, command.expected_revision],
    ['approval.act', { approval_id: 'approval_1' }, A, RUN, 'ws_1', 'loc_1', 'binding_1', 7],
  );
  assert.deepEqual(command.principal, { kind: 'owner', id: OWNER });
});

test('a heavy job starts one sandbox, saved copies off, with only its own secrets and a short address list', async () => {
  const h = harness(() => ({}));
  const job = await queue(h.jobs, 'heavy', 'heavy_1', { command: ['python3', '-m', 'ufa.campaign.commands.run'] }, { run_id: RUN });
  await h.keep(false);

  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'done');
  assert.equal(h.sandboxes.length, 1);
  assert.equal(h.stopped(), 1, 'and it is destroyed');
  const [params] = h.sandboxes;
  assert.equal(params.persistent, false);
  assert.equal(params.image, 'registry.example.test/ufa-worker:pin');
  assert.ok(params.timeout <= 760_000, 'it ends before the keeper call does');
  const allow = (params.networkPolicy as { allow: Record<string, unknown[]> }).allow;
  assert.ok(!('*' in allow));
  assert.ok('project.supabase.example.test' in allow);
  assert.deepEqual(allow['models.example.test'], [{ transform: [{ headers: { authorization: `Bearer ${MODEL_KEY}` } }] }]);
  const env = JSON.stringify(params.env);
  for (const value of ['planted-location', 'planted-private-token', 'planted-signin-token']) assert.ok(env.includes(value));
  for (const value of [MODEL_KEY, ENGINE_SECRET, 'planted-server-key']) assert.ok(!env.includes(value));

  const handed = h.db.rpcs.filter((call) => call.fn === 'caf_hand_over_secret');
  assert.equal(handed.length, 3);
  assert.ok(handed.every(({ args }) => args.p_company_id === A && args.p_job_id === job.job_id), 'under this job only');
  const stored = JSON.stringify([await h.jobs.listJobs(), h.files]);
  for (const value of [MODEL_KEY, 'planted-private-token', 'planted-signin-token']) assert.ok(!stored.includes(value));
  assert.equal((await h.jobs.getDailyUsage(A, easternDay(NOW))).sandbox_seconds, 30, 'its time counts to the daily limit');
});

test('a heavy job with no Convert & Flow link waits for the sign-in and starts nothing', async () => {
  const h = harness(() => ({}));
  h.db.tables.caf_connections = [];
  const job = await queue(h.jobs, 'heavy', 'heavy_1', { command: ['python3'] }, { run_id: RUN });
  await h.keep(false);
  assert.equal((await h.jobs.getJob(job.job_id))?.waiting_on, 'sign-in');
  assert.equal(h.sandboxes.length, 0);
});

test('a job that would start too late in a keeper call is left for the next one', async () => {
  const h = harness(() => ({ state: 'done' }));
  const job = await queueTurn(h.jobs);
  const runner = h.makeRunner();
  assert.ok(runner);
  h.later(500_000);
  await keeperRun({ store: h.jobs, runner, timedEngine: false, now: h.now });
  assert.equal((await h.jobs.getJob(job.job_id))?.state, 'running');
  assert.equal(h.calls.length, 0);
});

test('without its settings there is no runner and the keeper answers 503', async () => {
  for (const name of ['UFA_ENGINE_SECRET', 'APP_ADDRESS', 'SUPABASE_SERVICE_ROLE_KEY'] as const) {
    const value = process.env[name];
    delete process.env[name];
    assert.equal(createProductionJobRunner(), null, `${name} is needed`);
    const answer = await POST(
      new Request('https://studio.example.test/api/keeper', { method: 'POST', headers: { authorization: 'Bearer planted-cron-secret' } }),
    );
    assert.equal(answer.status, 503);
    process.env[name] = value;
  }
});

// The real route with no connected runner: the production runner and the daily
// limits are both in it. The engine is a real local server, so its answer comes
// through the runner's own request and not through fetch, which stops at 300 seconds.
test('the keeper route starts work with the production runner and keeps the daily limits', async (t) => {
  const realFetch = globalThis.fetch;
  const row = {
    id: 'job_1', company_id: A, kind: 'light', state: 'queued', waiting_on: null, reason: null, lease_expires_at: null,
    heartbeat_at: null, attempts: 0, request_key: 'light_1', chat_id: null, run_id: null, stop_requested: false,
    payload: { command: { client_id: A, action: 'page.history' } }, created_at: T, updated_at: T,
  };
  let used = 0;
  let engineCalls = 0;
  const engine = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => (body += part));
    request.on('end', () => {
      assert.equal(request.headers.authorization, `Bearer ${ENGINE_SECRET}`);
      assert.equal(JSON.parse(body).command.action, 'page.history');
      engineCalls += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ state: 'done' }));
    });
  });
  await new Promise<void>((ready) => engine.listen(0, '127.0.0.1', ready));
  const local = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
  t.mock.method(https, 'request', ((url: string, options: http.RequestOptions, answered: (answer: http.IncomingMessage) => void) =>
    http.request(url.replace(SETTINGS.APP_ADDRESS, local), options, answered)) as typeof https.request);
  const runRoute = async () => {
    const answer = await POST(
      new Request('https://studio.example.test/api/keeper', { method: 'POST', headers: { authorization: 'Bearer planted-cron-secret' } }),
    );
    assert.equal(answer.status, 200);
    return (await answer.json()) as { started: unknown[]; waiting: unknown[] };
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.notEqual(url.pathname, '/api/engine');
    if (url.pathname.endsWith('/daily_usage')) return Response.json([{ company_id: A, jobs_started: used, sandbox_seconds: 0, pictures: 0 }]);
    if (url.pathname.includes('/rpc/')) return Response.json(null);
    if (!url.pathname.endsWith('/jobs')) return Response.json([]);
    if (init?.method === 'PATCH') Object.assign(row, JSON.parse(String(init.body)));
    else if (url.searchParams.get('state') && !url.searchParams.get('state')!.includes(row.state)) return Response.json([]);
    else if (url.searchParams.get('kind') === 'eq.heavy') return Response.json([]);
    return Response.json([row]);
  }) as typeof fetch;
  try {
    used = 100;
    const full = await runRoute();
    assert.equal(full.started.length, 0);
    assert.equal(full.waiting.length, 1, 'the company is at its daily limit');
    assert.equal(engineCalls, 0);
    used = 0;
    assert.equal((await runRoute()).started.length, 1);
    assert.equal(engineCalls, 1);
    assert.equal(row.state, 'done');
  } finally {
    globalThis.fetch = realFetch;
    engine.close();
  }
});
