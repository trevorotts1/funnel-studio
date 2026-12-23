import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';

import { SESSION_COOKIE, SESSION_HEADER, encodeSessionCookie } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { setMemorySession } from '../../src/lib/auth/client';
import { makeCommandHandler } from '../../src/app/api/command/route-factory';
import * as route from '../../src/app/api/command/route';
import { callEngine, EngineRefusal } from '../../src/lib/engine';
import { readEngineRecords } from '../../src/lib/engine-records';
import { runAppCommand } from '../../src/lib/engine-client';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const SECRET = 'standin-engine-secret';
const PAGE = 'run-a:solo:A';
const RESULT = { state: 'done', message: 'Saved.', details: { revision: 4 } };
const BLOCK_MAP = { name: 'page.block_map', input: { page: PAGE, revision: 3 } };

const RECORDS: Record<string, Record<string, unknown>[]> = {
  campaign: [
    { client_id: COMPANY_A, workspace_id: 'ws-a', location_id: 'loc-a', run_id: 'run-a', revision: 7 },
    { client_id: COMPANY_A, workspace_id: 'ws-a', location_id: 'loc-b', run_id: 'run-a:two', revision: 2 },
  ],
  binding: [{ client_id: COMPANY_A, location_id: 'loc-a', binding_id: 'bind-a' }],
  page_revision: [{ client_id: COMPANY_A, run_id: 'run-a', record_id: PAGE, revision: 5 }],
};

type Call = { url: string; init: RequestInit; body: any };
let calls: Call[] = [];
let answer: (body: any) => Response;
const realFetch = globalThis.fetch;
const saved = { app: process.env.APP_ADDRESS, secret: process.env.UFA_ENGINE_SECRET };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  calls = [];
  answer = (body) =>
    body.op === 'records' ? json({ records: body.kinds.flatMap((kind: string) => RECORDS[kind] ?? []) }) : json(RESULT);
  process.env.APP_ADDRESS = 'https://app.example.test/studio/';
  process.env.UFA_ENGINE_SECRET = SECRET;
  globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url: String(url), init, body });
    return answer(body);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setMemorySession(null);
  for (const [name, value] of [['APP_ADDRESS', saved.app], ['UFA_ENGINE_SECRET', saved.secret]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const verifier = {
  async verify(token: string) {
    if (token !== 'session-a' && token !== 'session-support') return { ok: false };
    return {
      ok: true,
      claims: {
        owner_id: USER_A,
        company_id: COMPANY_A,
        role: token === 'session-support' ? 'support' : 'owner',
        app_on: true,
      },
    };
  },
} as unknown as SessionVerifier;

const post = makeCommandHandler(() => verifier);
const send = (body: unknown, headers: Record<string, string> = { [SESSION_HEADER]: 'session-a' }) =>
  post(new Request('https://app.example.test/api/command', { method: 'POST', headers, body: JSON.stringify(body) }));
const engineCall = () => calls.find((call) => call.body.op === 'command')?.body;

test('an unsigned command is 401 and reaches nothing', async () => {
  assert.equal((await send({ command: BLOCK_MAP }, {})).status, 401);
  assert.equal((await send({ command: BLOCK_MAP }, { [SESSION_HEADER]: 'forged' })).status, 401);
  const unsigned = new Request('https://app.example.test/api/command', { method: 'POST', body: '{}' });
  assert.equal((await route.POST(unsigned)).status, 401);
  assert.equal(calls.length, 0);
});

test('a framed command never uses the cookie; a top page may', async () => {
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: 'session-a' })}`;
  assert.equal((await send({ command: BLOCK_MAP }, { cookie, 'x-fs-frame': '1' })).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await send({ command: BLOCK_MAP }, { cookie })).status, 200);
});

test('a body naming a company is refused before the engine is asked', async () => {
  for (const body of [
    { company_id: COMPANY_B, command: BLOCK_MAP },
    { command: { ...BLOCK_MAP, company_id: COMPANY_B } },
    { command: { action: 'page.block_map', inputs: BLOCK_MAP.input, client_id: COMPANY_B } },
    { command: { name: 'page.block_map', input: { ...BLOCK_MAP.input, client_id: COMPANY_B } } },
  ]) {
    assert.equal((await send(body)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test('one app command becomes one engine Command of the session company and its Result comes back', async () => {
  const response = await send({ command: BLOCK_MAP });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), RESULT);
  assert.equal(calls.filter((call) => call.body.op === 'command').length, 1);
  assert.ok(calls.every((call) => call.body.company_id === COMPANY_A));
  const { command_id, request_key, ...command } = engineCall().command;
  assert.match(command_id, /^cmd_/);
  assert.match(request_key, /^cmd_/);
  assert.deepEqual(command, {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'ws-a',
    location_id: 'loc-a',
    run_id: 'run-a',
    source_channel: 'command_line',
    principal: { kind: 'owner', id: USER_A },
    binding_id: 'bind-a',
    action: 'page.block_map',
    target: { kind: 'page', id: PAGE },
    expected_revision: 3,
    inputs: BLOCK_MAP.input,
    approval_refs: [],
    origin: { door: 'app' },
  });
});

test('each kind of command names its own target and the revision the engine holds', async () => {
  const request = {
    kind: 'publish',
    action: 'quiz.publish',
    object: { kind: 'quiz', id: 'run-a:quiz', revision: 2 },
    plan: 'Publish.',
    audience: 'Everyone.',
    amount: null,
    expires_at: '2027-01-01T00:00:00Z',
    undo: 'Back to a draft.',
  };
  const words = { page_key: 'solo', version: 'A', revision: 3, offset: 1, old_text: 'a', new_text: 'b' };
  const cases: Array<[unknown, string, unknown, number]> = [
    [{ name: 'page.history', input: { page: PAGE } }, 'run-a', { kind: 'page', id: PAGE }, 5],
    [{ name: 'page.block_map', input: { page: 'run-a:two:solo:A', revision: 1 } }, 'run-a:two', { kind: 'page', id: 'run-a:two:solo:A' }, 1],
    [{ name: 'quiz.step_pages', input: { page: 'run-a:quiz', revision: 2 } }, 'run-a', { kind: 'quiz', id: 'run-a:quiz' }, 2],
    [{ name: 'map.read', input: { target: { target_kind: 'campaign', target_id: 'run-a' } } }, 'run-a', { kind: 'campaign', id: 'run-a' }, 7],
    [{ name: 'campaign.stop', input: { run_id: 'run-a' } }, 'run-a', { kind: 'campaign', id: 'run-a' }, 7],
    [{ name: 'design.link_state', input: {} }, COMPANY_A, { kind: 'campaign', id: COMPANY_A }, 0],
    [{ action: 'page.change_text', inputs: words, run_id: 'run-a', target: { kind: 'page', id: PAGE }, expected_revision: 3 }, 'run-a', { kind: 'page', id: PAGE }, 3],
    [{ action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, run_id: 'run-a' }, 'run-a', { kind: 'campaign', id: 'run-a' }, 7],
    [{ action: 'approval.ask', inputs: { request } }, 'run-a', { kind: 'quiz', id: 'run-a:quiz' }, 2],
  ];
  for (const [command, run_id, target, revision] of cases) {
    calls = [];
    assert.equal((await send({ command })).status, 200, JSON.stringify(command));
    const sent = engineCall().command;
    assert.equal(sent.run_id, run_id);
    assert.deepEqual(sent.target, target);
    assert.equal(sent.expected_revision, revision, JSON.stringify(command));
  }
});

test('the chat origin travels to the engine', async () => {
  await send({ command: { ...BLOCK_MAP, origin: 'studio:chat-1' } });
  assert.deepEqual(engineCall().command.origin, { door: 'app', ref: 'studio:chat-1' });
});

test('only the listed commands run; other phase one actions and other campaigns are refused', async () => {
  for (const command of [
    { action: 'approval.act', inputs: { approval_id: 'x' }, run_id: 'run-a' },
    { action: 'page.publish', inputs: {}, run_id: 'run-a' },
    { action: 'constructor', inputs: {}, run_id: 'run-a' },
    { name: 'page.block_map', input: { page: PAGE } },
    null,
  ]) {
    assert.equal((await send({ command })).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await send({ command: { name: 'page.history', input: { page: 'run-b:solo:A' } } })).status, 404);
  assert.equal(engineCall(), undefined);
});

test('a support session reads and changes nothing', async () => {
  const headers = { [SESSION_HEADER]: 'session-support' };
  assert.equal((await send({ command: BLOCK_MAP }, headers)).status, 200);
  calls = [];
  const move = { name: 'page.move_section_up', input: { page: PAGE, revision: 3, block_id: 'block_1' } };
  assert.equal((await send({ command: move }, headers)).status, 403);
  assert.equal(calls.length, 0);
});

test('a refused Result comes back as it is; any non-200 is one plain refusal', async () => {
  const refused = { state: 'refused', message: 'It has changed since you last saw it.', failure_code: 'stale_revision' };
  const records = answer;
  answer = (body) => (body.op === 'command' ? json(refused) : records(body));
  assert.deepEqual(await (await send({ command: BLOCK_MAP })).json(), refused);

  answer = (body) => (body.op === 'command' ? json({ ok: false, error: `internal ${SECRET}` }, 400) : records(body));
  const broken = await send({ command: BLOCK_MAP });
  assert.equal(broken.status, 502);
  assert.deepEqual(await broken.json(), {
    ok: false,
    refusal: 'engine_unavailable',
    message: 'The engine could not do that right now.',
  });
});

test('callEngine posts the op with the bearer and refuses without its settings', async () => {
  assert.deepEqual(await callEngine('emit', { company_id: COMPANY_A, event_type: 'approval', body: {} }), RESULT);
  assert.equal(calls[0].url, 'https://app.example.test/studio/api/engine');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), `Bearer ${SECRET}`);
  assert.deepEqual(calls[0].body, { op: 'emit', company_id: COMPANY_A, event_type: 'approval', body: {} });

  for (const response of [json({}, 401), json({}, 302), new Response('not json')]) {
    answer = () => response;
    await assert.rejects(callEngine('turn', { company_id: COMPANY_A }), (error) => error instanceof EngineRefusal && error.status === 502);
  }
  calls = [];
  delete process.env.UFA_ENGINE_SECRET;
  await assert.rejects(callEngine('turn', { company_id: COMPANY_A }), (error) => error instanceof EngineRefusal && error.status === 503);
  assert.equal(calls.length, 0);
});

test('readEngineRecords asks for the session company and refuses a record of another', async () => {
  const session = { userId: USER_A, companyId: COMPANY_A, role: 'owner' } as const;
  assert.deepEqual(await readEngineRecords(session, ['binding']), RECORDS.binding);
  assert.deepEqual(calls[0].body, { op: 'records', company_id: COMPANY_A, kinds: ['binding'] });
  answer = () => json({ records: [...RECORDS.binding, { client_id: COMPANY_B }] });
  await assert.rejects(readEngineRecords(session, ['binding']), EngineRefusal);
  answer = () => json({});
  await assert.rejects(readEngineRecords(session, ['binding']), EngineRefusal);
});

test('runAppCommand reaches the route through apiFetch and answers the Result', async () => {
  setMemorySession({ token: 'session-a' });
  const engine = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: RequestInit = {}) =>
    String(url) === '/api/command'
      ? post(new Request('https://app.example.test/api/command', { method: 'POST', headers: init.headers, body: init.body }))
      : engine(url, init)) as typeof fetch;
  assert.deepEqual(await runAppCommand(BLOCK_MAP), RESULT);
  setMemorySession({ token: 'forged' });
  assert.equal(((await runAppCommand(BLOCK_MAP)) as { ok: boolean }).ok, false);
});
