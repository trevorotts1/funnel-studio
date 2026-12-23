import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MemoryAuthStore } from '../../src/lib/auth/store';
import type { SessionIssuer, IssueOwnerResult, VerifySignInResult } from '../../src/lib/auth/issuer';
import type { RawIssuedSession } from '../../src/lib/auth/session';
import { SESSION_COOKIE } from '../../src/lib/auth/session-constants';
import { INTERFACE_CALLS, interfaceCallSchema, moveFileSchema, type MoveFile } from '../../src/lib/contract/cloud';
import { moveFileDigest } from '../../src/lib/contract/digest';
import { originTagForChat } from '../../src/lib/contract/header';
import {
  DOOR_BOX_HEADER,
  DOOR_CALLS,
  DOOR_CALL_WINDOW_MS,
  DOOR_FUTURE_SKEW_MS,
  DOOR_OWNER_LINK_TTL_MS,
  DOOR_RATE_LIMIT_PER_MINUTE,
  DOOR_SIGNATURE_HEADER,
  DOOR_TIME_HEADER,
  DOORS_ROUTE,
  KEEPER_STOPPED_WORDS,
  MemoryDoorStore,
  OPEN_LINK_ROUTE,
  SLOW_DOWN_WORDS,
  SlidingWindowRateLimiter,
  defaultKeeperStatus,
  doorSigningText,
  makeDoorHandler,
  makeOpenLinkHandler,
  ownerLinkHash,
  type DoorsDeps,
} from '../../src/lib/doors';
import { createInMemoryJobStore, createJob, utcSeconds, type JobRow } from '../../src/lib/jobs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const appDir = join(webRoot, 'src/app');
const docsFile = join(repoRoot, 'docs/INTERFACE.md');
const v1Dir = join(appDir, 'api/v1');

const APP = 'https://app.example.test';
const CC_A = 'https://cc-a.example.test';
const CC_B = 'https://cc-b.example.test';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const COMPANY_A = 'company_demo_a';
const COMPANY_B = 'company_demo_b';

function iso(ms: number): string {
  return utcSeconds(new Date(ms));
}

type KeyPair = { publicKeyPem: string; privateKey: KeyObject };

function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

function fakeAccessToken(ownerId: string, companyId: string, nowSec: number): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: ownerId,
    exp: nowSec + 3600,
    app_metadata: { company_id: companyId, role: 'owner' },
  })}.standin`;
}

class StandInIssuer implements SessionIssuer {
  accounts = new Map<string, { company_id: string }>();
  issued: string[] = [];
  nowMs: () => number = () => T0;

  addOwner(ownerId: string, companyId: string): void {
    this.accounts.set(ownerId, { company_id: companyId });
  }

  async issueForOwner(ownerId: string): Promise<IssueOwnerResult> {
    const acct = this.accounts.get(ownerId);
    if (!acct) return { ok: false, reason: 'unknown_owner' };
    this.issued.push(ownerId);
    const nowSec = Math.floor(this.nowMs() / 1000);
    const raw: RawIssuedSession = {
      access_token: fakeAccessToken(ownerId, acct.company_id, nowSec),
      refresh_token: 'standin-refresh',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: nowSec + 3600,
      user: { id: ownerId, app_metadata: { company_id: acct.company_id, role: 'owner' } },
    };
    return { ok: true, raw };
  }

  async sendSignInCode(_email: string): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> {
    return { ok: true };
  }

  async verifySignInCode(_email: string, _code: string): Promise<VerifySignInResult> {
    return { ok: false, reason: 'wrong_code' };
  }
}

function makeHarness(over: Partial<DoorsDeps> = {}) {
  const boxes = new MemoryAuthStore();
  const store = new MemoryDoorStore();
  const jobs = createInMemoryJobStore({
    companies: [
      { company_id: COMPANY_A, app_on: true },
      { company_id: COMPANY_B, app_on: true },
    ],
  });
  const keyA = newKeyPair();
  const keyB = newKeyPair();
  boxes.addBox({ id: 'box_a', company_id: COMPANY_A, public_key: keyA.publicKeyPem, box_address: CC_A });
  boxes.addBox({ id: 'box_b', company_id: COMPANY_B, public_key: keyB.publicKeyPem, box_address: CC_B });
  store.seedOwner(COMPANY_A, 'owner_a');
  store.seedOwner(COMPANY_B, 'owner_b');
  const issuer = new StandInIssuer();
  issuer.addOwner('owner_a', COMPANY_A);
  issuer.addOwner('owner_b', COMPANY_B);
  const clock = { now: T0 };
  issuer.nowMs = () => clock.now;
  const deps: DoorsDeps = {
    boxes,
    store,
    jobs,
    appAddress: APP,
    issuer,
    now: () => clock.now,
    rateLimiter: new SlidingWindowRateLimiter(),
    keeperStatus: () => ({ running: true, last_seen_at: iso(T0 - 30_000) }),
    ...over,
  };
  return {
    deps,
    boxes,
    store,
    jobs,
    issuer,
    keyA,
    keyB,
    clock,
    handler: makeDoorHandler(() => deps),
    open: makeOpenLinkHandler(() => deps),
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

function signedHeaders(
  boxId: string,
  privateKey: KeyObject,
  body: Record<string, unknown>,
  timestamp: number,
): Record<string, string> {
  const stamp = iso(timestamp);
  const signature = cryptoSign(
    null,
    Buffer.from(doorSigningText({ box_id: boxId, timestamp: stamp, call: body }), 'utf8'),
    privateKey,
  ).toString('base64url');
  return {
    'content-type': 'application/json',
    [DOOR_BOX_HEADER]: boxId,
    [DOOR_TIME_HEADER]: stamp,
    [DOOR_SIGNATURE_HEADER]: signature,
  };
}

async function callDoor(
  handler: (request: Request) => Promise<Response>,
  boxId: string,
  privateKey: KeyObject,
  body: Record<string, unknown>,
  timestamp: number,
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  const res = await handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: signedHeaders(boxId, privateKey, body, timestamp),
      body: JSON.stringify(body),
    }),
  );
  return { res, json: await readJson(res) };
}

async function callA(
  h: ReturnType<typeof makeHarness>,
  body: Record<string, unknown>,
  timestamp = h.clock.now,
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  return callDoor(h.handler, 'box_a', h.keyA.privateKey, body, timestamp);
}

async function callB(
  h: ReturnType<typeof makeHarness>,
  body: Record<string, unknown>,
  timestamp = h.clock.now,
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  return callDoor(h.handler, 'box_b', h.keyB.privateKey, body, timestamp);
}

const CHAT_A = 'chat_demo_a1';
const CHAT_B = 'chat_demo_b1';

function seedChat(
  h: ReturnType<typeof makeHarness>,
  companyId: string,
  chatId: string,
  extra: { state?: 'idle' | 'working' | 'waiting'; title?: string } = {},
): void {
  h.store.seedChat({
    chat_id: chatId,
    company_id: companyId,
    title: extra.title ?? 'Plan my next move',
    state: extra.state ?? 'idle',
    last_activity_at: iso(T0 - 60_000),
    created_at: iso(T0 - 120_000),
  });
}

function buildMove(
  from: 'box' | 'app',
  to: 'box' | 'app',
  companyId: string,
  campaigns: Array<Record<string, unknown>>,
  exportedAt = iso(T0),
): MoveFile {
  const unsigned: Omit<MoveFile, 'digest'> = {
    version: 1,
    from,
    to,
    company_id: companyId,
    exported_at: exportedAt,
    campaigns,
  };
  return moveFileSchema.parse({ ...unsigned, digest: moveFileDigest(unsigned) });
}

function campaignRecord(companyId: string, runId: string, revision = 1): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: companyId,
    workspace_id: 'workspace_demo',
    location_id: 'location_demo',
    run_id: runId,
    revision,
    offer_revision: 1,
    build_state: 'draft',
    provider_delivery_state: 'absent',
    experiment_state: 'none',
    working_mode: 'do_it_for_me',
  };
}

function walkFiles(dir: string): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walkFiles(full));
    else found.push(full);
  }
  return found;
}

// ---------------------------------------------------------------------------
// F97-A2 — an unsigned call, a call signed by an unpaired key and a call older
// than its time window are refused.
// ---------------------------------------------------------------------------

test('F97-A2: unsigned calls, unpaired keys and calls older than the time window are refused', async () => {
  const h = makeHarness();
  const readEvents = { version: 1, call: 'read_events', request_key: 'req_sig_1', door: 'chat', after: null, run_id: null };

  // No signature headers at all.
  let res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(readEvents),
    }),
  );
  assert.equal(res.status, 401);
  let json = await readJson(res);
  assert.equal(json?.refusal, 'door_unsigned');
  assert.deepEqual(Object.keys(json ?? {}).sort(), ['message', 'ok', 'refusal'], 'a refusal carries no company data');
  assert.equal(res.headers.get('set-cookie'), null);

  // Only part of the signature headers.
  res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [DOOR_BOX_HEADER]: 'box_a', [DOOR_TIME_HEADER]: iso(T0) },
      body: JSON.stringify(readEvents),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal((await readJson(res))?.refusal, 'door_unsigned');

  // A good signed call works.
  let r = await callA(h, readEvents);
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.ok, true);

  // Box not paired at all.
  const stranger = newKeyPair();
  r = await callDoor(h.handler, 'box_missing', stranger.privateKey, readEvents, T0);
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_box_not_paired');

  // Signed by an unpaired key under a paired box's id.
  r = await callDoor(h.handler, 'box_a', stranger.privateKey, readEvents, T0);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_wrong_signature');

  // Signed by another paired box's key.
  r = await callDoor(h.handler, 'box_a', h.keyB.privateKey, readEvents, T0);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_wrong_signature');

  // Body changed after signing.
  const headers = signedHeaders('box_a', h.keyA.privateKey, readEvents, T0);
  res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...readEvents, after: 'evt_changed' }),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal((await readJson(res))?.refusal, 'door_wrong_signature');

  // Revoked box is treated as unpaired.
  h.boxes.addBox({
    id: 'box_old',
    company_id: COMPANY_A,
    public_key: newKeyPair().publicKeyPem,
    box_address: CC_A,
    revoked_at: iso(T0 - 1000),
  });
  r = await callDoor(h.handler, 'box_old', newKeyPair().privateKey, readEvents, T0);
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_box_not_paired');

  // Older than the five-minute window.
  r = await callA(h, { ...readEvents, request_key: 'req_old' }, T0 - DOOR_CALL_WINDOW_MS - 1);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_too_old');
  assert.match(String(r.json?.message), /older than its time window/i);

  // Exactly at the edge of the window still passes; one second beyond does not.
  r = await callA(h, { ...readEvents, request_key: 'req_edge' }, T0 - DOOR_CALL_WINDOW_MS);
  assert.equal(r.res.status, 200);
  r = await callA(h, { ...readEvents, request_key: 'req_late' }, T0 - DOOR_CALL_WINDOW_MS - 1000);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_too_old');

  // Too far in the future.
  r = await callA(h, { ...readEvents, request_key: 'req_future' }, T0 + DOOR_FUTURE_SKEW_MS + 1000);
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'door_not_yet_valid');
  r = await callA(h, { ...readEvents, request_key: 'req_skew' }, T0 + 30_000);
  assert.equal(r.res.status, 200, 'a small clock difference is allowed');

  // A time that is not a UTC time.
  res = await h.handler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [DOOR_BOX_HEADER]: 'box_a',
        [DOOR_TIME_HEADER]: 'yesterday',
        [DOOR_SIGNATURE_HEADER]: 'AAAA',
      },
      body: JSON.stringify(readEvents),
    }),
  );
  assert.equal(res.status, 400);
  assert.equal((await readJson(res))?.refusal, 'door_time_invalid');
});

// ---------------------------------------------------------------------------
// F97-A1 — the same words sent twice with one request key make one chat and
// one job.
// ---------------------------------------------------------------------------

test('F97-A1: the same words sent twice with one request key make one chat and one job', async () => {
  const h = makeHarness();
  const body = {
    version: 1,
    call: 'start_chat',
    request_key: 'req_a1_once',
    door: 'chat',
    chat_id: null,
    words: 'Make me a page for the evening class.',
    page_ref: null,
  };

  const first = await callA(h, body);
  assert.equal(first.res.status, 200);
  assert.equal(first.json?.ok, true);
  assert.equal(first.json?.call, 'start_chat');
  assert.equal(first.json?.company_id, COMPANY_A, 'company comes from the pairing');
  const chatId = String(first.json?.chat_id);
  const turnId = String(first.json?.turn_id);
  const jobId = String(first.json?.job_id);
  assert.ok(chatId.length > 0 && turnId.length > 0 && jobId.length > 0);
  assert.equal(first.json?.job_state, 'queued');

  assert.equal(h.store.allChats().length, 1);
  assert.equal(h.store.allTurns().length, 1);
  let jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1, 'one job queued');
  assert.equal(jobs[0].job_id, jobId);
  assert.equal(jobs[0].kind, 'turn');
  assert.equal(jobs[0].request_key, 'req_a1_once');
  assert.equal(jobs[0].chat_id, chatId);
  assert.equal(jobs[0].state, 'queued');
  const turn = h.store.allTurns()[0];
  assert.equal(turn.turn_id, turnId);
  assert.equal(turn.text, body.words);
  assert.equal(turn.role, 'owner');
  assert.equal(turn.origin_tag, originTagForChat(chatId));
  assert.equal(turn.request_key, 'req_a1_once');

  // The same words again with the same request key: one chat, one job, same answer.
  const second = await callA(h, body);
  assert.equal(second.res.status, 200);
  assert.equal(second.json?.chat_id, chatId);
  assert.equal(second.json?.turn_id, turnId);
  assert.equal(second.json?.job_id, jobId);
  assert.equal(h.store.allChats().length, 1, 'still one chat');
  assert.equal(h.store.allTurns().length, 1, 'still one turn');
  jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1, 'still one job');

  // The same key with different words is refused and writes nothing.
  const changed = await callA(h, { ...body, words: 'Something else entirely.' });
  assert.equal(changed.res.status, 409);
  assert.equal(changed.json?.refusal, 'door_request_key_reused');
  assert.equal(h.store.allChats().length, 1);
  assert.equal(h.store.allTurns().length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 1);

  // Two calls at the same moment with one key still make one chat and one job.
  const raceBody = { ...body, request_key: 'req_a1_race', words: 'Race me to one chat.' };
  const [r1, r2] = await Promise.all([callA(h, raceBody), callA(h, raceBody)]);
  assert.equal(r1.res.status, 200);
  assert.equal(r2.res.status, 200);
  assert.equal(r1.json?.chat_id, r2.json?.chat_id);
  assert.equal(r1.json?.turn_id, r2.json?.turn_id);
  assert.equal(r1.json?.job_id, r2.json?.job_id);
  assert.equal(h.store.allChats().length, 2);
  assert.equal(h.store.allTurns().length, 2);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 2);

  // The same request key from another company is that company's own call.
  const other = await callB(h, body);
  assert.equal(other.res.status, 200);
  assert.notEqual(other.json?.chat_id, chatId, 'the other company gets its own chat');
  assert.equal(other.json?.company_id, COMPANY_B);
  assert.equal(h.store.allChats().filter((chat) => chat.company_id === COMPANY_B).length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_B })).length, 1);

  // Continuing an existing chat adds one turn and one job.
  seedChat(h, COMPANY_A, CHAT_A);
  const cont1 = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_cont_1',
    door: 'chat',
    chat_id: CHAT_A,
    words: 'First in this chat.',
    page_ref: 'page_demo_1',
  });
  assert.equal(cont1.res.status, 200);
  assert.equal(cont1.json?.chat_id, CHAT_A);
  assert.equal(h.store.allTurns().filter((t) => t.chat_id === CHAT_A).length, 1);
  assert.equal(h.store.allTurns().find((t) => t.chat_id === CHAT_A)?.page_ref, 'page_demo_1');
  const cont2 = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_cont_2',
    door: 'chat',
    chat_id: CHAT_A,
    words: 'Second in this chat.',
    page_ref: null,
  });
  assert.equal(cont2.res.status, 200);
  assert.notEqual(cont2.json?.turn_id, cont1.json?.turn_id);
  assert.equal(h.store.allTurns().filter((t) => t.chat_id === CHAT_A).length, 2);
  assert.equal((await h.store.getChat(COMPANY_A, CHAT_A))?.state, 'working');

  // A chat id of another company is refused and nothing is written.
  seedChat(h, COMPANY_B, CHAT_B);
  const before = h.store.allTurns().length;
  const wrong = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_wrong_chat',
    door: 'chat',
    chat_id: CHAT_B,
    words: 'This chat is not mine.',
    page_ref: null,
  });
  assert.equal(wrong.res.status, 404);
  assert.equal(wrong.json?.refusal, 'door_chat_not_found');
  assert.equal(h.store.allTurns().length, before);
});

// ---------------------------------------------------------------------------
// F97-A3 — no call exists that decides an approval (a test lists the routes).
// ---------------------------------------------------------------------------

test('F97-A3: the v1 routes hold only the six signed calls, and no call or route decides an approval', async () => {
  const routeFiles = walkFiles(v1Dir)
    .filter((file) => file.endsWith('/route.ts'))
    .sort();
  assert.ok(routeFiles.length >= 2, 'the route walk finds the v1 routes');
  const routes = routeFiles.map((file) => '/' + relative(appDir, dirname(file)).split('\\').join('/'));
  assert.deepEqual(routes.sort(), ['/api/v1/doors', '/api/v1/open'], 'exactly the two v1 routes exist');

  const approvalWords = /approv|decid|decision|grant|permit|allow_|yes_|consent/i;
  for (const route of routes) {
    assert.equal(approvalWords.test(route), false, `${route} is not an approval route`);
  }

  // The doors route is POST only; the open-link route is GET only.
  const doorsMod = (await import(pathToFileURL(join(appDir, 'api/v1/doors/route.ts')).href)) as Record<string, unknown>;
  const openMod = (await import(pathToFileURL(join(appDir, 'api/v1/open/route.ts')).href)) as Record<string, unknown>;
  const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];
  assert.deepEqual(httpMethods.filter((m) => typeof doorsMod[m] === 'function'), ['POST']);
  assert.deepEqual(httpMethods.filter((m) => typeof openMod[m] === 'function'), ['GET']);

  // The six call names equal the frozen contract's list and none of them is an approval call.
  assert.deepEqual([...DOOR_CALLS], [...INTERFACE_CALLS]);
  assert.deepEqual([...INTERFACE_CALLS], [
    'start_chat',
    'read_chat',
    'answer_question',
    'owner_link',
    'read_events',
    'transfer_campaign',
  ]);
  assert.equal(DOOR_CALLS.length, 6);
  for (const name of DOOR_CALLS) assert.equal(approvalWords.test(name), false, `${name} is not an approval call`);

  // An approval-deciding call name is refused by the frozen contract and by the route.
  const h = makeHarness();
  const fakeCall = { version: 1, call: 'decide_approval', request_key: 'req_approve_1', door: 'chat' };
  assert.equal(interfaceCallSchema.safeParse(fakeCall).success, false);
  const signed = await callA(h, fakeCall);
  assert.equal(signed.res.status, 400);
  assert.equal(signed.json?.refusal, 'door_call_malformed');
  assert.equal(h.store.allTurns().length, 0);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 0);

  // The doors source names exactly the contract's six calls and no approval call.
  const doorsSource = readFileSync(join(webRoot, 'src/lib/doors.ts'), 'utf8');
  const quotedCalls = [...doorsSource.matchAll(/'([a-z_]+)'/g)]
    .map((match) => match[1])
    .filter((word) => INTERFACE_CALLS.includes(word as (typeof INTERFACE_CALLS)[number]));
  const uniqueQuoted = [...new Set(quotedCalls)].sort();
  assert.deepEqual(uniqueQuoted, [...INTERFACE_CALLS].sort());
  assert.equal(/call:\s*['"][^'"]*(approv|decid)[^'"]*['"]/i.test(doorsSource), false, 'no approval call literal');

  // The route walk F96-A7 and F93-A1 run: an anonymous caller gets 401, no company data, no cookie.
  const companyKeys = ['company_id', 'companies', 'chats', 'turns', 'jobs', 'events', 'session', 'data', 'move_file'];
  for (const [routePath, mod, method] of [
    ['/api/v1/doors', doorsMod, 'POST'],
    ['/api/v1/open', openMod, 'GET'],
  ] as const) {
    const handler = mod[method] as (request: Request) => Promise<Response>;
    const response = await handler(
      new Request(`${APP}${routePath}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      }),
    );
    assert.ok(response.status === 401 || response.status === 403, `${method} ${routePath} refuses anonymous callers`);
    const body = await response.text();
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const key of companyKeys) assert.equal(key in parsed, false, `${method} ${routePath} leaks no ${key}`);
    assert.equal(response.headers.get('set-cookie'), null);
  }
});

// ---------------------------------------------------------------------------
// F97-A4 — events after a point come back in order, for the caller's company
// only, and asking again with the same point returns the same events.
// ---------------------------------------------------------------------------

test('F97-A4: events after a point come back in order, for the caller company only, and the same point returns the same events', async () => {
  const h = makeHarness();
  const ev = (eventId: string, runId: string, eventType: string, extra: Record<string, unknown> = {}) => ({
    schema_version: '1.0',
    event_id: eventId,
    run_id: runId,
    event_type: eventType,
    occurred_at: iso(T0 - 1000),
    ...extra,
  });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a1', 'run_demo_a', 'step', { step: 'step_1', state: 'done', line: 'First step' }) });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a2', 'run_demo_a', 'card', { card_kind: 'page', title: 'Draft page' }) });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a3', 'run_demo_a', 'step', { step: 'step_2', state: 'done', line: 'Second step' }) });
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_b', event: ev('evt_a4', 'run_demo_b', 'named', { event_type: 'mode', body: { working_mode: 'drive_it_myself' } }) });
  h.store.seedEvent({ company_id: COMPANY_B, run_id: 'run_demo_b', event: ev('evt_b1', 'run_demo_b', 'step', { step: 'step_1', state: 'done', line: 'B step' }) });

  const base = { version: 1, call: 'read_events', door: 'schedule' };

  // Everything, in stored order.
  let r = await callA(h, { ...base, request_key: 'req_ev_all', after: null, run_id: null });
  assert.equal(r.res.status, 200);
  let events = r.json?.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.event_id), ['evt_a1', 'evt_a2', 'evt_a3', 'evt_a4']);
  assert.equal(r.json?.next_after, 'evt_a4');

  // After a point returns only later events.
  r = await callA(h, { ...base, request_key: 'req_ev_after', after: 'evt_a2', run_id: null });
  assert.equal(r.res.status, 200);
  events = r.json?.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.event_id), ['evt_a3', 'evt_a4']);
  assert.equal(events[0].event_type, 'step');
  assert.equal(events[1].event_type, 'mode');

  // Asking again with the same point returns exactly the same events.
  const again = await callA(h, { ...base, request_key: 'req_ev_after_again', after: 'evt_a2', run_id: null });
  assert.deepEqual(again.json?.events, events);
  assert.equal(again.json?.next_after, 'evt_a4');

  // At the end: no events, point unchanged.
  r = await callA(h, { ...base, request_key: 'req_ev_end', after: 'evt_a4', run_id: null });
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json?.events, []);
  assert.equal(r.json?.next_after, 'evt_a4');

  // Filter by run.
  r = await callA(h, { ...base, request_key: 'req_ev_run_b', after: null, run_id: 'run_demo_b' });
  assert.deepEqual((r.json?.events as Array<Record<string, unknown>>).map((e) => e.event_id), ['evt_a4']);
  r = await callA(h, { ...base, request_key: 'req_ev_run_a', after: 'evt_a1', run_id: 'run_demo_a' });
  assert.deepEqual((r.json?.events as Array<Record<string, unknown>>).map((e) => e.event_id), ['evt_a2', 'evt_a3']);

  // The other company sees only its own events, never company A's.
  r = await callB(h, { ...base, request_key: 'req_ev_b', after: null, run_id: null });
  assert.equal(r.res.status, 200);
  events = r.json?.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((event) => event.event_id), ['evt_b1']);
  assert.equal(JSON.stringify(events).includes('evt_a'), false);

  // A point of another company, or an unknown point, is refused.
  r = await callA(h, { ...base, request_key: 'req_ev_other_point', after: 'evt_b1', run_id: null });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_after_not_found');
  r = await callA(h, { ...base, request_key: 'req_ev_missing_point', after: 'evt_nope', run_id: null });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_after_not_found');

  // New events join the end; the same point keeps the same order.
  h.store.seedEvent({ company_id: COMPANY_A, run_id: 'run_demo_a', event: ev('evt_a5', 'run_demo_a', 'step', { step: 'step_3', state: 'done', line: 'Third step' }) });
  r = await callA(h, { ...base, request_key: 'req_ev_new', after: 'evt_a4', run_id: null });
  assert.deepEqual((r.json?.events as Array<Record<string, unknown>>).map((e) => e.event_id), ['evt_a5']);
});

// ---------------------------------------------------------------------------
// F97-A5 — over the rate limit the answer is a plain "slow down" and nothing
// is lost or half done.
// ---------------------------------------------------------------------------

test('F97-A5: over the rate limit the answer is a plain slow down and nothing is lost or half done', async () => {
  // The limiter itself: 60 calls a minute, then slow down, then open again.
  const limiter = new SlidingWindowRateLimiter();
  for (let i = 0; i < DOOR_RATE_LIMIT_PER_MINUTE; i += 1) {
    assert.equal(limiter.hit(`${COMPANY_A}|chat`, T0 + i, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true);
  }
  const blocked = limiter.hit(`${COMPANY_A}|chat`, T0 + 61, DOOR_RATE_LIMIT_PER_MINUTE, 60_000);
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.ok(blocked.retry_after_seconds >= 1);
  assert.equal(limiter.hit(`${COMPANY_A}|claude-nine`, T0 + 61, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true, 'per door');
  assert.equal(limiter.hit(`${COMPANY_B}|chat`, T0 + 61, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true, 'per company');
  assert.equal(limiter.hit(`${COMPANY_A}|chat`, T0 + 60_000 + 1, DOOR_RATE_LIMIT_PER_MINUTE, 60_000).allowed, true, 'after a minute');

  // Through the route: fill the minute with read calls, then the 61st is slow down.
  const h = makeHarness();
  seedChat(h, COMPANY_A, CHAT_A);
  for (let i = 0; i < DOOR_RATE_LIMIT_PER_MINUTE; i += 1) {
    const r = await callA(h, { version: 1, call: 'read_chat', request_key: `req_fill_${i}`, door: 'chat', chat_id: CHAT_A });
    assert.equal(r.res.status, 200, `call ${i + 1} is allowed`);
  }
  const over = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_over_read', door: 'chat', chat_id: CHAT_A });
  assert.equal(over.res.status, 429);
  assert.equal(over.json?.ok, false);
  assert.equal(over.json?.refusal, 'slow_down');
  assert.match(String(over.json?.message), /slow down/i);
  assert.equal(String(over.json?.message), SLOW_DOWN_WORDS);
  assert.ok(Number(over.res.headers.get('retry-after')) >= 1);

  // Over the limit a start_chat writes nothing at all: no chat, no turn, no job.
  const chatsBefore = h.store.allChats().length;
  const turnsBefore = h.store.allTurns().length;
  const jobsBefore = (await h.jobs.listJobs({ company_id: COMPANY_A })).length;
  const overStart = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_over_start',
    door: 'chat',
    chat_id: null,
    words: 'This call is over the limit.',
    page_ref: null,
  });
  assert.equal(overStart.res.status, 429);
  assert.equal(overStart.json?.refusal, 'slow_down');
  assert.equal(h.store.allChats().length, chatsBefore, 'no half-made chat');
  assert.equal(h.store.allTurns().length, turnsBefore, 'no half-made turn');
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore, 'no half-made job');

  // A minute later the same request key goes through once: nothing was lost.
  h.clock.now = T0 + 60_001;
  const later = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_over_start',
    door: 'chat',
    chat_id: null,
    words: 'This call is over the limit.',
    page_ref: null,
  });
  assert.equal(later.res.status, 200);
  assert.equal(later.json?.job_state, 'queued');
  assert.equal(h.store.allChats().length, chatsBefore + 1);
  assert.equal(h.store.allTurns().length, turnsBefore + 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore + 1);
});

// ---------------------------------------------------------------------------
// F97-A6 — with the keeper stopped, each call says so in words and still
// queues the work.
// ---------------------------------------------------------------------------

test('F97-A6: with the keeper stopped each call says so in words and still queues the work', async () => {
  const h = makeHarness({ keeperStatus: () => ({ running: false, last_seen_at: iso(T0 - 180_000) }) });
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting' });
  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['yes', 'no'] });
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_keeper_1', run_id: 'run_demo_a', event_type: 'mode', occurred_at: iso(T0), body: { working_mode: 'do_it_for_me' } },
  });
  h.store.seedCampaign(COMPANY_A, campaignRecord(COMPANY_A, 'run_demo_a'));

  const assertStoppedInWords = (json: Record<string, unknown> | null, label: string) => {
    assert.equal(json?.ok, true, `${label}: the call still answers`);
    assert.equal(json?.keeper_running, false, `${label}: keeper running false`);
    assert.equal(json?.notice, KEEPER_STOPPED_WORDS);
    assert.match(String(json?.notice), /keeper is stopped/i);
    assert.match(String(json?.notice), /queued/i);
  };

  // start_chat: says so and still queues the turn job and stores the chat.
  let r = await callA(h, {
    version: 1,
    call: 'start_chat',
    request_key: 'req_keeper_start',
    door: 'schedule',
    chat_id: null,
    words: 'Queue this while the keeper is stopped.',
    page_ref: null,
  });
  assertStoppedInWords(r.json, 'start_chat');
  const queuedChatId = String(r.json?.chat_id);
  const jobsAfterStart = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobsAfterStart.length, 1);
  assert.equal(jobsAfterStart[0].state, 'queued');
  assert.equal(jobsAfterStart[0].request_key, 'req_keeper_start');
  assert.equal(jobsAfterStart[0].chat_id, queuedChatId);

  // read_chat says so too.
  r = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_keeper_read', door: 'schedule', chat_id: CHAT_A });
  assertStoppedInWords(r.json, 'read_chat');

  // answer_question says so and still queues one turn job.
  r = await callA(h, {
    version: 1,
    call: 'answer_question',
    request_key: 'req_keeper_answer',
    door: 'schedule',
    chat_id: CHAT_A,
    question_id: 'q_demo_1',
    answer: 'yes',
    choice_index: 0,
  });
  assertStoppedInWords(r.json, 'answer_question');
  const jobsAfterAnswer = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobsAfterAnswer.length, 2);
  const answerJob = jobsAfterAnswer.find((job) => job.request_key === 'req_keeper_answer');
  assert.ok(answerJob);
  assert.equal(answerJob?.state, 'queued');
  assert.equal(answerJob?.chat_id, CHAT_A);

  // owner_link says so and still issues its one-use link.
  r = await callA(h, { version: 1, call: 'owner_link', request_key: 'req_keeper_link', door: 'schedule' });
  assertStoppedInWords(r.json, 'owner_link');
  assert.match(String(r.json?.link), /\/api\/v1\/open\?link=/);

  // read_events says so.
  r = await callA(h, { version: 1, call: 'read_events', request_key: 'req_keeper_events', door: 'schedule', after: null, run_id: null });
  assertStoppedInWords(r.json, 'read_events');
  assert.equal((r.json?.events as unknown[]).length, 1);

  // transfer_campaign says so and still exports.
  r = await callA(h, {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req_keeper_export',
    door: 'schedule',
    direction: 'export',
    run_id: 'run_demo_a',
    move_file: null,
  });
  assertStoppedInWords(r.json, 'transfer_campaign');
  assert.equal(((r.json?.move_file as Record<string, unknown>)?.campaigns as unknown[]).length, 1);

  // With the keeper running, the same calls carry no notice.
  const running = makeHarness();
  seedChat(running, COMPANY_A, CHAT_A);
  const ok = await callA(running, { version: 1, call: 'read_chat', request_key: 'req_running_read', door: 'chat', chat_id: CHAT_A });
  assert.equal(ok.json?.keeper_running, true);
  assert.equal(ok.json?.notice, null);

  // The default detector: queued work untouched for over two minutes with no
  // fresh heartbeat is stopped; a fresh job or a beating running job is not.
  const staleJobs = createInMemoryJobStore({ companies: [{ company_id: COMPANY_A, app_on: true }] });
  const stale = await createJob(
    staleJobs,
    { company_id: COMPANY_A, kind: 'turn', request_key: 'req_stale', chat_id: CHAT_A, payload: {} },
    new Date(T0 - 5 * 60_000),
  );
  assert.equal(stale.job.state, 'queued');
  const stoppedStatus = await defaultKeeperStatus({ jobs: staleJobs }, COMPANY_A, T0);
  assert.equal(stoppedStatus.running, false);
  assert.equal(stoppedStatus.last_seen_at, iso(T0 - 5 * 60_000));
  // A fresh queued job means the keeper was just here (not stale yet).
  const fresh = createInMemoryJobStore({ companies: [{ company_id: COMPANY_A, app_on: true }] });
  await createJob(fresh, { company_id: COMPANY_A, kind: 'turn', request_key: 'req_fresh', chat_id: CHAT_A, payload: {} }, new Date(T0));
  assert.equal((await defaultKeeperStatus({ jobs: fresh }, COMPANY_A, T0 + 10_000)).running, true);
  // A running job with a fresh heartbeat means the keeper is working.
  const beating = createInMemoryJobStore({ companies: [{ company_id: COMPANY_A, app_on: true }] });
  const runningJob = await createJob(
    beating,
    { company_id: COMPANY_A, kind: 'turn', request_key: 'req_beat', chat_id: CHAT_A, payload: {} },
    new Date(T0 - 60_000),
  );
  await beating.claimQueued(runningJob.job.job_id, COMPANY_A, 0, iso(T0), iso(T0 + 90_000), null);
  assert.equal((await defaultKeeperStatus({ jobs: beating }, COMPANY_A, T0 + 10_000)).running, true);
  // No jobs at all: nothing is known to be waiting, so no false alarm.
  assert.equal((await defaultKeeperStatus({ jobs: createInMemoryJobStore() }, COMPANY_A, T0)).running, true);
});

// ---------------------------------------------------------------------------
// The remaining calls: read_chat, answer_question, owner_link, transfer_campaign
// ---------------------------------------------------------------------------

test('read_chat returns the chat state, latest words, its cards and waiting question, for its company only', async () => {
  const h = makeHarness();
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting', title: 'Evening class' });
  seedChat(h, COMPANY_B, CHAT_B, { state: 'idle', title: 'Other company chat' });
  h.store.seedTurn({
    turn_id: 'turn_demo_1', company_id: COMPANY_A, chat_id: CHAT_A, role: 'owner',
    text: 'Make me a page.', page_ref: null, request_key: 'req_old_1', created_at: iso(T0 - 30_000),
  });
  h.store.seedTurn({
    turn_id: 'turn_demo_2', company_id: COMPANY_A, chat_id: CHAT_A, role: 'agent',
    text: 'Which colour?', page_ref: null, request_key: null, created_at: iso(T0 - 20_000),
  });
  h.store.seedTurn({
    turn_id: 'turn_demo_3', company_id: COMPANY_B, chat_id: CHAT_B, role: 'owner',
    text: 'B secret words', page_ref: null, request_key: 'req_b_1', created_at: iso(T0 - 20_000),
  });
  await h.store.linkChatRun(COMPANY_A, CHAT_A, 'run_demo_a');
  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['gold', 'blue'] });

  const origin = originTagForChat(CHAT_A);
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_card_1', run_id: 'run_demo_a', event_type: 'card', card_kind: 'page', title: 'Draft page', origin: { door: 'app', ref: origin } },
  });
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_card_other_chat', run_id: 'run_demo_a', event_type: 'card', card_kind: 'page', title: 'Other chat card', origin: { door: 'app', ref: 'studio:another_chat' } },
  });
  h.store.seedEvent({
    company_id: COMPANY_A,
    run_id: 'run_not_linked',
    event: { schema_version: '1.0', event_id: 'evt_card_unlinked', run_id: 'run_not_linked', event_type: 'card', card_kind: 'page', title: 'Unlinked run card', origin: { door: 'app', ref: origin } },
  });
  h.store.seedEvent({
    company_id: COMPANY_B,
    run_id: 'run_demo_a',
    event: { schema_version: '1.0', event_id: 'evt_card_b', run_id: 'run_demo_a', event_type: 'card', card_kind: 'page', title: 'B card', origin: { door: 'app', ref: origin } },
  });

  let r = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_read_1', door: 'chat', chat_id: CHAT_A });
  assert.equal(r.res.status, 200);
  assert.equal((r.json?.chat as Record<string, unknown>).chat_id, CHAT_A);
  assert.equal((r.json?.chat as Record<string, unknown>).title, 'Evening class');
  assert.equal((r.json?.chat as Record<string, unknown>).state, 'waiting');
  assert.deepEqual((r.json?.chat as Record<string, unknown>).campaign_run_ids, ['run_demo_a']);
  assert.equal(r.json?.latest_owner_words, 'Make me a page.');
  assert.equal(r.json?.latest_agent_words, 'Which colour?');
  const cards = r.json?.cards as Array<Record<string, unknown>>;
  assert.deepEqual(cards.map((card) => card.event_id), ['evt_card_1']);
  assert.equal((r.json?.waiting_question as Record<string, unknown>).question_id, 'q_demo_1');
  assert.equal(JSON.stringify(r.json).includes('B secret words'), false, 'never another company\'s words');
  assert.equal(JSON.stringify(r.json).includes('B card'), false, 'never another company\'s card');

  // The same request key returns the same answer.
  const again = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_read_1', door: 'chat', chat_id: CHAT_A });
  assert.deepEqual(again.json, r.json);

  // Another company's chat is not found.
  r = await callA(h, { version: 1, call: 'read_chat', request_key: 'req_read_2', door: 'chat', chat_id: CHAT_B });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_chat_not_found');
  r = await callB(h, { version: 1, call: 'read_chat', request_key: 'req_read_3', door: 'chat', chat_id: CHAT_A });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_chat_not_found');
});

test('answer_question stores the owner answer, clears the waiting question, queues one turn job and replays its request key', async () => {
  const h = makeHarness();
  seedChat(h, COMPANY_A, CHAT_A, { state: 'waiting' });
  h.store.seedWaitingQuestion(COMPANY_A, CHAT_A, { question_id: 'q_demo_1', choices: ['gold', 'blue'] });
  seedChat(h, COMPANY_B, CHAT_B, { state: 'waiting' });
  h.store.seedWaitingQuestion(COMPANY_B, CHAT_B, { question_id: 'q_demo_b', choices: ['x', 'y'] });

  const answer = {
    version: 1,
    call: 'answer_question',
    request_key: 'req_answer_1',
    door: 'chat',
    chat_id: CHAT_A,
    question_id: 'q_demo_1',
    answer: 'blue',
    choice_index: 1,
  };

  // Wrong question, out-of-range choice and another company's chat write nothing.
  let r = await callA(h, { ...answer, request_key: 'req_wrong_q', question_id: 'q_other' });
  assert.equal(r.res.status, 409);
  assert.equal(r.json?.refusal, 'door_question_not_waiting');
  r = await callA(h, { ...answer, request_key: 'req_bad_choice', choice_index: 9 });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_choice_out_of_range');
  r = await callA(h, { ...answer, request_key: 'req_other_chat', chat_id: CHAT_B });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_chat_not_found');
  assert.equal(h.store.allTurns().length, 0);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 0);

  // A real answer.
  r = await callA(h, answer);
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.chat_id, CHAT_A);
  assert.equal(r.json?.question_id, 'q_demo_1');
  assert.equal(r.json?.job_state, 'queued');
  const turnId = String(r.json?.turn_id);
  const jobId = String(r.json?.job_id);
  const turns = h.store.allTurns();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn_id, turnId);
  assert.equal(turns[0].role, 'owner');
  assert.equal(turns[0].text, 'blue');
  assert.equal(turns[0].request_key, 'req_answer_1');
  assert.equal(turns[0].origin_tag, originTagForChat(CHAT_A));
  const jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].job_id, jobId);
  assert.equal(jobs[0].kind, 'turn');
  assert.equal(jobs[0].chat_id, CHAT_A);
  assert.equal(jobs[0].payload.question_id, 'q_demo_1');
  assert.equal(jobs[0].payload.choice_index, 1);
  assert.equal((await h.store.getChat(COMPANY_A, CHAT_A))?.state, 'working');
  assert.equal(await h.store.getWaitingQuestion(COMPANY_A, CHAT_A), null);

  // Replay with the same request key returns the first answer and writes nothing new.
  const replay = await callA(h, answer);
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json?.turn_id, turnId);
  assert.equal(replay.json?.job_id, jobId);
  assert.equal(h.store.allTurns().length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 1);

  // Same key, different answer is refused.
  const changed = await callA(h, { ...answer, answer: 'gold', choice_index: 0 });
  assert.equal(changed.res.status, 409);
  assert.equal(changed.json?.refusal, 'door_request_key_reused');

  // The question is no longer waiting for a different answer.
  const second = await callA(h, { ...answer, request_key: 'req_answer_2' });
  assert.equal(second.res.status, 409);
  assert.equal(second.json?.refusal, 'door_question_not_waiting');

  // Company B's question can only be answered through box B.
  const bAnswer = await callB(h, { ...answer, request_key: 'req_b_answer', chat_id: CHAT_B, question_id: 'q_demo_b' });
  assert.equal(bAnswer.res.status, 200);
  assert.equal(bAnswer.json?.company_id, COMPANY_B);
  assert.equal(h.store.allTurns().filter((turn) => turn.company_id === COMPANY_B).length, 1);
});

test('owner_link issues a one-use ten-minute link and the open target trades it for one owner session', async () => {
  const h = makeHarness();
  const call = { version: 1, call: 'owner_link', request_key: 'req_link_1', door: 'chat' };

  const first = await callA(h, call);
  assert.equal(first.res.status, 200);
  assert.equal(first.json?.one_use, true);
  assert.equal(first.json?.expires_in_seconds, 600);
  assert.equal(first.json?.expires_at, iso(T0 + DOOR_OWNER_LINK_TTL_MS));
  const link = String(first.json?.link);
  assert.ok(link.startsWith(`${APP}${OPEN_LINK_ROUTE}?link=`));
  const token = new URL(link).searchParams.get('link') ?? '';
  assert.ok(token.length >= 16);

  // Only the hash is stored; the link itself is not in the row.
  const rows = h.store.allOwnerLinks();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].link_hash, ownerLinkHash(token));
  assert.equal(rows[0].company_id, COMPANY_A);
  assert.equal(rows[0].box_id, 'box_a');
  assert.equal(JSON.stringify(rows).includes(token), false, 'the raw link token is never stored');
  assert.equal(rows[0].expires_at, iso(T0 + DOOR_OWNER_LINK_TTL_MS));

  // A repeat with the same request key returns the first link and makes no second row.
  const replay = await callA(h, call);
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json?.link, link);
  assert.equal(h.store.allOwnerLinks().length, 1);

  // Opening the link trades it for one owner session and one first-party cookie.
  const opened = await h.open(new Request(link, { method: 'GET' }));
  assert.equal(opened.status, 303);
  assert.equal(opened.headers.get('location'), '/');
  const cookies = opened.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(cookies[0], /HttpOnly/);
  assert.match(cookies[0], /Secure/);
  assert.match(cookies[0], /SameSite=Lax/);
  assert.equal(/Domain=/i.test(cookies[0]), false);
  assert.deepEqual(h.issuer.issued, ['owner_a'], 'the company owner was signed in');

  // One use: the same link is refused and sets no cookie.
  const reused = await h.open(new Request(link, { method: 'GET' }));
  assert.equal(reused.status, 401);
  assert.equal((await readJson(reused))?.refusal, 'door_link_used');
  assert.equal(reused.headers.getSetCookie().length, 0);

  // Ten minutes: a fresh link works just before expiry and fails at the edge.
  h.clock.now = T0 + 1000;
  const secondCall = await callA(h, { ...call, request_key: 'req_link_2' });
  const secondLink = String(secondCall.json?.link);
  h.clock.now = T0 + 1000 + DOOR_OWNER_LINK_TTL_MS - 1;
  const edge = await h.open(new Request(secondLink, { method: 'GET' }));
  assert.equal(edge.status, 303);
  h.clock.now = T0 + 1000 + DOOR_OWNER_LINK_TTL_MS;
  const lateCall = await callA(h, { ...call, request_key: 'req_link_3' });
  h.clock.now = T0 + 1000 + DOOR_OWNER_LINK_TTL_MS + DOOR_OWNER_LINK_TTL_MS;
  const late = await h.open(new Request(String(lateCall.json?.link), { method: 'GET' }));
  assert.equal(late.status, 401);
  assert.equal((await readJson(late))?.refusal, 'door_link_expired');

  // A link from box B signs in company B's owner, never A's.
  const bCall = await callB(h, { ...call, request_key: 'req_link_b' });
  const bOpen = await h.open(new Request(String(bCall.json?.link), { method: 'GET' }));
  assert.equal(bOpen.status, 303);
  assert.deepEqual(h.issuer.issued, ['owner_a', 'owner_a', 'owner_b']);

  // Unknown links and missing links are refused.
  assert.equal((await h.open(new Request(`${APP}${OPEN_LINK_ROUTE}?link=${'x'.repeat(24)}`, { method: 'GET' }))).status, 401);
  assert.equal((await h.open(new Request(`${APP}${OPEN_LINK_ROUTE}`, { method: 'GET' }))).status, 401);

  // A company with no owner cannot trade a link.
  const orphan = makeHarness();
  orphan.store.seedOwner(COMPANY_A, '');
  const orphanCall = await callA(orphan, { ...call, request_key: 'req_link_orphan' });
  const orphanOpen = await orphan.open(new Request(String(orphanCall.json?.link), { method: 'GET' }));
  assert.equal(orphanOpen.status, 401);
});

test('transfer_campaign exports and imports a company move file with its digest, and never crosses the company wall', async () => {
  const h = makeHarness();
  h.store.seedCampaign(COMPANY_A, campaignRecord(COMPANY_A, 'run_demo_a'));
  h.store.seedCampaign(COMPANY_B, campaignRecord(COMPANY_B, 'run_demo_b'));

  // Export one campaign of this company as an app-to-box move file.
  let r = await callA(h, {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req_export_1',
    door: 'app',
    direction: 'export',
    run_id: 'run_demo_a',
    move_file: null,
  });
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.direction, 'export');
  const exported = moveFileSchema.parse(r.json?.move_file);
  assert.equal(exported.from, 'app');
  assert.equal(exported.to, 'box');
  assert.equal(exported.company_id, COMPANY_A);
  assert.equal(exported.campaigns.length, 1, 'only the caller company campaigns');
  assert.equal(exported.campaigns[0].run_id, 'run_demo_a');
  assert.equal(JSON.stringify(exported).includes('run_demo_b'), false);
  assert.equal(moveFileDigest(exported), exported.digest);

  // Export of a campaign that is not here is refused.
  r = await callA(h, {
    version: 1, call: 'transfer_campaign', request_key: 'req_export_missing', door: 'app',
    direction: 'export', run_id: 'run_demo_b', move_file: null,
  });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'door_campaign_not_found');

  // Import a box-to-app move file carrying two campaigns.
  const incoming = buildMove('box', 'app', COMPANY_A, [
    campaignRecord(COMPANY_A, 'run_move_1'),
    campaignRecord(COMPANY_A, 'run_move_2'),
  ]);
  const importCall = {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req_import_1',
    door: 'chat' as const,
    direction: 'import' as const,
    run_id: 'run_move_1',
    move_file: incoming,
  };
  r = await callA(h, importCall);
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.direction, 'import');
  assert.deepEqual(r.json?.imported_run_ids, ['run_move_1', 'run_move_2']);
  assert.equal(r.json?.campaign_count, 2);
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_A)).map((c) => c.run_id), ['run_demo_a', 'run_move_1', 'run_move_2']);
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_B)).map((c) => c.run_id), ['run_demo_b']);

  // Replay with the same request key returns the first answer; repeating with a new key
  // stores the same two campaigns once (no duplicate run ids).
  const replay = await callA(h, importCall);
  assert.equal(replay.res.status, 200);
  assert.deepEqual(replay.json?.imported_run_ids, ['run_move_1', 'run_move_2']);
  r = await callA(h, { ...importCall, request_key: 'req_import_2' });
  assert.equal(r.res.status, 200);
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_A)).map((c) => c.run_id), ['run_demo_a', 'run_move_1', 'run_move_2']);

  // A move file naming another company, a changed digest, a wrong direction and a
  // campaign record of another client are each refused and import nothing.
  const otherCompany = buildMove('box', 'app', COMPANY_B, [campaignRecord(COMPANY_B, 'run_other_1')]);
  r = await callA(h, { ...importCall, request_key: 'req_import_other', move_file: otherCompany });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_move_file_company');
  assert.deepEqual((await h.store.exportCampaigns(COMPANY_B)).map((c) => c.run_id), ['run_demo_b']);

  const tampered = { ...buildMove('box', 'app', COMPANY_A, [campaignRecord(COMPANY_A, 'run_tamper_1')]), digest: '0'.repeat(64) };
  r = await callA(h, { ...importCall, request_key: 'req_import_tamper', run_id: 'run_tamper_1', move_file: tampered });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_move_file_digest');

  const wrongDirection = buildMove('app', 'box', COMPANY_A, [campaignRecord(COMPANY_A, 'run_wrong_dir_1')]);
  r = await callA(h, { ...importCall, request_key: 'req_import_dir', run_id: 'run_wrong_dir_1', move_file: wrongDirection });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_move_file_direction');

  const mixedClient = buildMove('box', 'app', COMPANY_A, [
    { ...campaignRecord(COMPANY_A, 'run_mixed_1'), client_id: COMPANY_B },
  ]);
  r = await callA(h, { ...importCall, request_key: 'req_import_mixed', run_id: 'run_mixed_1', move_file: mixedClient });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'door_move_file_company');

  r = await callA(h, { ...importCall, request_key: 'req_import_run_mismatch', run_id: 'run_not_in_file', move_file: incoming });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_campaign_not_found');

  const noRunIdRecord = campaignRecord(COMPANY_A, 'run_no_id_1');
  delete noRunIdRecord.run_id;
  const noRunId = buildMove('box', 'app', COMPANY_A, [noRunIdRecord]);
  r = await callA(h, { ...importCall, request_key: 'req_import_no_run', run_id: 'run_no_id_1', move_file: noRunId });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'door_move_file_malformed');

  // None of the refused imports added a campaign.
  assert.deepEqual(
    (await h.store.exportCampaigns(COMPANY_A)).map((c) => c.run_id),
    ['run_demo_a', 'run_move_1', 'run_move_2'],
  );

  // The frozen sample move file parses and its digest is the one its contents give.
  const sample = JSON.parse(readFileSync(join(webRoot, 'tests/fixtures/move-file.json'), 'utf8')) as MoveFile;
  moveFileSchema.parse(sample);
  const { digest: sampleDigest, ...sampleUnsigned } = sample;
  assert.equal(moveFileDigest(sampleUnsigned), sampleDigest);
});

// ---------------------------------------------------------------------------
// Builder checks: owned paths exist, no operator path, contract and docs agree.
// ---------------------------------------------------------------------------

test('builder checks: owned paths exist, hold no operator path, and docs/INTERFACE.md states the whole interface', () => {
  const owned = [
    join(webRoot, 'src/lib/doors.ts'),
    join(appDir, 'api/v1/doors/route.ts'),
    join(appDir, 'api/v1/open/route.ts'),
    join(webRoot, 'tests/unit/doors.test.ts'),
    docsFile,
  ];
  for (const file of owned) assert.equal(existsSync(file), true, `${relative(repoRoot, file)} exists`);

  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  for (const file of owned) {
    const text = readFileSync(file, 'utf8');
    assert.equal(operatorPath.test(text), false, `${relative(repoRoot, file)} holds no operator path`);
  }

  const doc = readFileSync(docsFile, 'utf8');
  assert.ok(doc.includes(DOORS_ROUTE), 'the endpoint is documented');
  assert.ok(doc.includes(OPEN_LINK_ROUTE), 'the open-link target is documented');
  for (const header of [DOOR_BOX_HEADER, DOOR_TIME_HEADER, DOOR_SIGNATURE_HEADER]) {
    assert.ok(doc.includes(header), `header ${header} is documented`);
  }
  for (const name of INTERFACE_CALLS) assert.ok(doc.includes(`\`${name}\``), `call ${name} is documented`);
  assert.match(doc, /no call[^.]*decid[^.]*approval/i);
  assert.ok(doc.includes('60 calls a minute'));
  assert.ok(doc.includes('five minutes') || doc.includes('5 minutes'));
  assert.ok(doc.includes('one-use') && doc.includes('ten minutes') || doc.includes('10 minutes'));
  assert.ok(doc.includes(KEEPER_STOPPED_WORDS) || doc.includes('keeper is stopped'));
  assert.ok(doc.includes(SLOW_DOWN_WORDS) || doc.includes('Slow down'));
  assert.ok(doc.includes('request_key'));
  assert.ok(doc.includes('company_id') && /never from the body|from the pairing/i.test(doc));
  assert.equal(/openclaw/i.test(readFileSync(join(webRoot, 'src/lib/doors.ts'), 'utf8')), false, 'doors code needs no OpenClaw');
});
