import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  appCommandSchema,
  chatSchema,
  headerLineSchema,
  parseHeaderLine,
  turnSchema,
} from '../../src/lib/contract';
import {
  DAILY_LIMIT_LINE,
  createInMemoryJobStore,
  createJob,
  finishJob,
  requestJobStop,
  toJobState,
  type JobRow,
  type JobStore,
  type JobState,
} from '../../src/lib/jobs';
import {
  ThreadRefusal,
  createInMemoryThreadStore,
  forwardTurnToAgent,
  prepareTurnForAgent,
  promoteQueuedAfterTurn,
  type CampaignSource,
  type RevisionSource,
  type ThreadContext,
  type ThreadDeps,
  type ThreadEventSource,
} from '../../src/lib/thread';
import { makeMessageRoute, type MessageRoute } from '../../src/app/api/message/route';
import { ThreadPanel } from '../../src/components/thread/ThreadPanel';
import { ConversationScreen, DockedAgent } from '../../src/components/thread/ConversationScreen';
import {
  emptyThreadView,
  mergeThreadViews,
  type CardsSlotProps,
  type ChangesBarSlotProps,
  type ComposerSlotProps,
  type QuestionCardSlotProps,
  type StepsSlotProps,
  type ThreadEvent,
  type ThreadSlots,
  type ThreadView,
} from '../../src/components/thread/view';
import type { SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const USER_SUPPORT = 'd0000000-0000-4000-8000-000000000001';
const TOKEN_OWNER_A = 'token_owner_a';
const TOKEN_OWNER_B = 'token_owner_b';
const TOKEN_SUPPORT_A = 'token_support_a';

const CLAIMS: Record<string, SessionClaims> = {
  [TOKEN_OWNER_A]: { company_id: COMPANY_A, owner_id: USER_A, role: 'owner', expires_at: '2099-01-01T00:00:00Z', app_on: true },
  [TOKEN_OWNER_B]: { company_id: COMPANY_B, owner_id: USER_B, role: 'owner', expires_at: '2099-01-01T00:00:00Z', app_on: true },
  [TOKEN_SUPPORT_A]: {
    company_id: COMPANY_A,
    owner_id: USER_SUPPORT,
    role: 'support',
    expires_at: '2099-01-01T00:00:00Z',
    app_on: true,
  } as unknown as SessionClaims,
};

const verifier: SessionVerifier = {
  async verify(token: string) {
    const claims = CLAIMS[token];
    return claims ? { ok: true as const, claims } : { ok: false as const };
  },
};

type MemoryEvents = ThreadEventSource & {
  list: Record<string, unknown>[];
  add(event: Record<string, unknown>): void;
};

function memoryEvents(): MemoryEvents {
  const list: Record<string, unknown>[] = [];
  return {
    list,
    add(event: Record<string, unknown>) {
      list.push(JSON.parse(JSON.stringify(event)) as Record<string, unknown>);
    },
    async listEvents(_companyId: string, chatId: string, afterEventId?: string | null) {
      const mine = list.filter((event) => event.chat_id === chatId);
      const at = afterEventId ? mine.findIndex((event) => event.event_id === afterEventId) : -1;
      return (at >= 0 ? mine.slice(at + 1) : mine).map((event) => JSON.parse(JSON.stringify(event)) as unknown);
    },
  };
}

type Harness = {
  store: ReturnType<typeof createInMemoryThreadStore>;
  jobs: ReturnType<typeof createInMemoryJobStore>;
  events: MemoryEvents;
  revisions: { list: unknown[] } & RevisionSource;
  campaigns: { modes: Map<string, string> } & CampaignSource;
  deps: ThreadDeps;
  route: MessageRoute;
  now: () => Date;
  advance(seconds: number): void;
};

function makeHarness(options: { stopCounter?: { count: number } } = {}): Harness {
  const store = createInMemoryThreadStore();
  const jobs = createInMemoryJobStore({
    companies: [
      { company_id: COMPANY_A, app_on: true },
      { company_id: COMPANY_B, app_on: true },
    ],
  });
  if (options.stopCounter) {
    const counter = options.stopCounter;
    const original = jobs.transition.bind(jobs);
    jobs.transition = async (jobId, guard, patch) => {
      if (patch.stop_requested === true) counter.count += 1;
      return original(jobId, guard, patch);
    };
  }
  const events = memoryEvents();
  const revisionList: unknown[] = [];
  const revisions = {
    list: revisionList,
    async listRevisions() {
      return revisionList.map((item) => JSON.parse(JSON.stringify(item)) as unknown);
    },
  };
  const modes = new Map<string, string>();
  const campaigns = {
    modes,
    async workingModeForRun() {
      return modes.get('run_demo_1') ?? 'do_it_for_me';
    },
  };
  let current = new Date('2026-12-23T08:00:00Z');
  const deps: ThreadDeps = {
    store,
    jobs,
    events,
    revisions,
    campaigns,
    now: () => new Date(current.getTime()),
  };
  const route = makeMessageRoute(() => ({
    verifier,
    build: () => deps,
  }));
  return {
    store,
    jobs,
    events,
    revisions,
    campaigns,
    deps,
    route,
    now: () => new Date(current.getTime()),
    advance(seconds: number) {
      current = new Date(current.getTime() + seconds * 1000);
    },
  };
}

const OWNER_A: ThreadContext = { companyId: COMPANY_A, userId: USER_A, role: 'owner' };
const OWNER_B: ThreadContext = { companyId: COMPANY_B, userId: USER_B, role: 'owner' };

function authHeaders(token: string): Record<string, string> {
  return { 'x-ufa-session': token, 'content-type': 'application/json', accept: 'application/json' };
}

async function post(route: MessageRoute, token: string | null, body: unknown): Promise<{ status: number; json: any }> {
  const headers = token ? authHeaders(token) : { 'content-type': 'application/json' };
  const response = await route.POST(
    new Request('https://studio.example.test/api/message', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, json: await response.json() };
}

async function get(
  route: MessageRoute,
  token: string | null,
  params: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const query = new URLSearchParams(params).toString();
  const response = await route.GET(
    new Request(`https://studio.example.test/api/message${query ? `?${query}` : ''}`, {
      method: 'GET',
      headers: token ? { 'x-ufa-session': token, accept: 'application/json' } : { accept: 'application/json' },
    }),
  );
  return { status: response.status, json: await response.json() };
}

async function sendViaRoute(
  route: MessageRoute,
  token: string,
  input: { chat_id?: string | null; text: string; request_key: string; page_ref?: string | null; edited_from_id?: string | null },
): Promise<{ status: number; json: any }> {
  return post(route, token, {
    action: 'send',
    chat_id: input.chat_id ?? null,
    text: input.text,
    request_key: input.request_key,
    page_ref: input.page_ref ?? null,
    edited_from_id: input.edited_from_id ?? null,
  });
}

async function jobOrThrow(jobs: JobStore, jobId: string, companyId = COMPANY_A): Promise<JobRow> {
  const job = await jobs.getJob(jobId, companyId);
  assert.ok(job, `job ${jobId} exists`);
  return job;
}

function makeRunning(jobs: JobStore, job: JobRow, now: Date): Promise<JobRow | null> {
  return jobs.claimQueued(
    job.job_id,
    job.company_id,
    job.attempts,
    now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    new Date(now.getTime() + 90000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    null,
  );
}

async function finishRunning(jobs: JobStore, jobId: string, companyId: string, attempt: number, now: Date) {
  const outcome = await finishJob(jobs, jobId, companyId, attempt, { state: 'done' }, { now: () => now });
  assert.ok(outcome, 'job finished');
  return outcome;
}

function renderPanel(view: ThreadView, props: Partial<Parameters<typeof ThreadPanel>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(ThreadPanel, {
      view,
      slots: { composer: createElement('div', { 'data-slot': 'composer-stand-in' }, 'Composer stand-in') },
      ...props,
    }),
  );
}

function slotsWithStandIns(): ThreadSlots {
  return {
    composer: (p: ComposerSlotProps) =>
      createElement(
        'div',
        { 'data-slot': 'composer-stand-in', 'data-chat-id': p.chat_id ?? 'none', 'data-page-ref': p.page_ref ?? 'none', 'data-mode': p.working_mode },
        'Write a message',
      ),
    steps: (p: StepsSlotProps) => createElement('div', { 'data-slot': 'steps-stand-in', 'data-turn-id': p.turn_id }, `done in steps for ${p.chat_id}`),
    cards: (p: CardsSlotProps) => createElement('div', { 'data-slot': 'cards-stand-in', 'data-turn-id': p.turn_id }, `cards for ${p.chat_id}`),
    questionCard: (p: QuestionCardSlotProps) => createElement('div', { 'data-slot': 'question-card-stand-in' }, `question ${p.question_id}`),
    changesBar: (p: ChangesBarSlotProps) => createElement('div', { 'data-slot': 'changes-bar-stand-in' }, `changes for ${p.chat_id}`),
  };
}

function turnTexts(html: string): string[] {
  const out: string[] = [];
  const pattern = /data-turn-id="([^"]+)"[^>]*data-role="(owner|agent)"/g;
  for (const match of html.matchAll(pattern)) out.push(`${match[2]}:${match[1]}`);
  return out;
}

// ---------------------------------------------------------------------------
// F75-A1 — one turn, one job, idempotent by request key, nothing lost
// ---------------------------------------------------------------------------

test('F75-A1: a message stores one turn and queues one job before anything else; a double click with one request key makes one', async () => {
  const h = makeHarness();
  const [first, second] = await Promise.all([
    sendViaRoute(h.route, TOKEN_OWNER_A, {
      text: 'Make me a page for the evening class.',
      request_key: 'req_double_click_1',
      page_ref: 'page_demo_1',
    }),
    sendViaRoute(h.route, TOKEN_OWNER_A, {
      text: 'Make me a page for the evening class.',
      request_key: 'req_double_click_1',
      page_ref: 'page_demo_1',
    }),
  ]);
  assert.ok([200, 201].includes(first.status));
  assert.ok([200, 201].includes(second.status));
  assert.equal(first.json.ok, true);
  assert.equal(second.json.ok, true);
  assert.equal(first.json.chat.chat_id, second.json.chat.chat_id, 'double click opens one chat');
  assert.equal(first.json.turn.turn_id, second.json.turn.turn_id, 'double click makes one turn');
  assert.equal(first.json.job.job_id, second.json.job.job_id, 'double click queues one job');
  assert.equal([first.json.created, second.json.created].filter(Boolean).length, 1, 'only one call created it');

  assert.equal(h.store.chats.length, 1);
  assert.equal(h.store.turns.length, 1);
  const jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'turn');
  assert.equal(jobs[0].state, 'queued');
  assert.equal(jobs[0].chat_id, first.json.chat.chat_id);

  const chat = chatSchema.parse(first.json.chat);
  const turn = turnSchema.parse(first.json.turn);
  assert.equal(turn.role, 'owner');
  assert.equal(turn.seq, 1);
  assert.equal(turn.text, 'Make me a page for the evening class.');
  assert.equal(turn.page_ref, 'page_demo_1');
  assert.equal(turn.request_key, 'req_double_click_1');
  assert.equal(turn.origin_tag, `studio:${chat.chat_id}`);
  assert.equal(chat.title, 'Make me a page for the evening class.');

  // Sent again later with the same request key: still one turn and one job.
  const again = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    text: 'Make me a page for the evening class.',
    request_key: 'req_double_click_1',
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
  assert.equal(again.json.turn.turn_id, first.json.turn.turn_id);
  assert.equal(h.store.turns.length, 1);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, 1);

  // Held at the daily limit the job stays queued, and the chat says so.
  await h.jobs.transition(
    jobs[0].job_id,
    { company_id: COMPANY_A, state: 'queued' },
    { reason: DAILY_LIMIT_LINE, updated_at: '2026-12-23T08:00:02Z' },
  );
  const held = (await get(h.route, TOKEN_OWNER_A, { chat_id: chat.chat_id })).json.view as ThreadView;
  assert.equal(held.notice, DAILY_LIMIT_LINE);

  // With no model reachable the job waits, the owner's words remain, and the
  // screen says why in words.
  const running = await makeRunning(h.jobs, jobs[0], h.now());
  assert.ok(running);
  const reason = 'No model connection is chosen for this company.';
  await h.jobs.transition(
    jobs[0].job_id,
    { company_id: COMPANY_A, state: 'running', attempts: 1 },
    { state: 'waiting', waiting_on: 'model', reason, lease_expires_at: null, updated_at: '2026-12-23T08:00:05Z' },
  );
  const loaded = await get(h.route, TOKEN_OWNER_A, { chat_id: chat.chat_id });
  assert.equal(loaded.status, 200);
  const view = loaded.json.view as ThreadView;
  assert.ok(view.active_job);
  assert.equal(view.active_job.waiting_on, 'model');
  assert.equal(view.notice, reason);
  assert.equal(view.turns.length, 1);
  assert.equal(view.turns[0].text, 'Make me a page for the evening class.');
  const html = renderPanel(view);
  assert.ok(html.includes(reason), 'the screen says why the turn waits');
  assert.ok(html.includes('Make me a page for the evening class.'), 'the owner message is kept');
});

// ---------------------------------------------------------------------------
// F75-A2 — the company wall on every handler
// ---------------------------------------------------------------------------

test('F75-A2: a chat of another company is refused on every handler, and no session is refused too', async () => {
  const h = makeHarness();
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    text: 'Company A private words.',
    request_key: 'req_wall_1',
  });
  assert.equal(sent.status, 201);
  const chatId = sent.json.chat.chat_id as string;
  const jobId = sent.json.job.job_id as string;
  const turnId = sent.json.turn.turn_id as string;
  const before = JSON.stringify({ chats: h.store.chats, turns: h.store.turns, queued: h.store.queued });
  const jobsBefore = (await h.jobs.listJobs({ company_id: COMPANY_A })).length;

  assert.equal((await get(h.route, null, { chat_id: chatId })).status, 401);
  assert.equal((await get(h.route, 'bad_token', { chat_id: chatId })).status, 401);
  assert.equal((await post(h.route, null, { action: 'stop', chat_id: chatId })).status, 401);
  assert.equal((await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).status, 200);

  const cross = [
    await get(h.route, TOKEN_OWNER_B, { chat_id: chatId }),
    await sendViaRoute(h.route, TOKEN_OWNER_B, { chat_id: chatId, text: 'Cross-company write', request_key: 'req_wall_b_1' }),
    await post(h.route, TOKEN_OWNER_B, { action: 'stop', chat_id: chatId }),
    await post(h.route, TOKEN_OWNER_B, { action: 'try_again', chat_id: chatId }),
    await post(h.route, TOKEN_OWNER_B, { action: 'undo_after_preview', chat_id: chatId, turn_id: turnId }),
    await post(h.route, TOKEN_OWNER_B, { action: 'undo_after_confirm', chat_id: chatId, turn_id: turnId, confirmed: true }),
    await post(h.route, TOKEN_OWNER_B, { action: 'new_chat_from_here', chat_id: chatId, turn_id: turnId }),
    await post(h.route, TOKEN_OWNER_B, { action: 'mark', chat_id: chatId, turn_id: turnId, mark: 'up' }),
  ];
  for (const result of cross) {
    assert.equal(result.status, 404, `company B is refused: ${JSON.stringify(result.json)}`);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.refusal, 'chat_not_found');
  }

  // Every row of company A is as it was, and no job was made for company B.
  assert.equal(JSON.stringify({ chats: h.store.chats, turns: h.store.turns, queued: h.store.queued }), before);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_B })).length, 0);
  assert.equal((await h.jobs.getJob(jobId, COMPANY_B)), null);

  // A support session of company A may read its own company's chat but writes nothing.
  const supportRead = await get(h.route, TOKEN_SUPPORT_A, { chat_id: chatId });
  assert.equal(supportRead.status, 200);
  assert.equal(supportRead.json.view.turns.length, 1);
  const supportWrite = await sendViaRoute(h.route, TOKEN_SUPPORT_A, {
    chat_id: chatId,
    text: 'Support write',
    request_key: 'req_wall_support_1',
  });
  assert.equal(supportWrite.status, 403);
  assert.equal(supportWrite.json.refusal, 'read_only');
  const supportStop = await post(h.route, TOKEN_SUPPORT_A, { action: 'stop', chat_id: chatId });
  assert.equal(supportStop.status, 403);
  assert.equal((await post(h.route, TOKEN_SUPPORT_A, { action: 'try_again', chat_id: chatId })).status, 403);

  // Company B sees none of company A's chats in its own list.
  const listB = await get(h.route, TOKEN_OWNER_B);
  assert.equal(listB.status, 200);
  assert.deepEqual(listB.json.view.chats, []);
  assert.equal(listB.json.view.chat, null);

  // Storage not configured yet: the session check still comes first, so the
  // route refuses with 401 and never answers before checking the caller.
  const unconfigured = makeMessageRoute(() => null);
  assert.equal((await get(unconfigured, null, { chat_id: chatId })).status, 401);
  assert.equal((await post(unconfigured, null, { action: 'stop', chat_id: chatId })).status, 401);
  assert.equal((await get(unconfigured, TOKEN_OWNER_A, { chat_id: chatId })).status, 401);
});

// ---------------------------------------------------------------------------
// F75-A3 — queue while working, reload, order, stop once, stopped card
// ---------------------------------------------------------------------------

test('F75-A3: a message sent while the agent works sits in the queue across a reload and becomes one turn in order', async () => {
  const h = makeHarness();
  const first = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    text: 'First message.',
    request_key: 'req_queue_1',
  });
  assert.equal(first.status, 201);
  const chatId = first.json.chat.chat_id as string;
  const firstJob = first.json.job as JobState;
  const claimed = await makeRunning(h.jobs, await jobOrThrow(h.jobs, firstJob.job_id), h.now());
  assert.ok(claimed);
  h.advance(1);

  const second = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    chat_id: chatId,
    text: 'Second message while working.',
    request_key: 'req_queue_2',
  });
  assert.equal(second.status, 201);
  assert.equal(second.json.kind, 'queued');
  assert.equal(second.json.turn, null);
  assert.equal(second.json.job, null);
  h.advance(1);
  const third = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    chat_id: chatId,
    text: 'Third message while working.',
    request_key: 'req_queue_3',
  });
  assert.equal(third.json.kind, 'queued');
  const doubleClick = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    chat_id: chatId,
    text: 'Third message while working.',
    request_key: 'req_queue_3',
  });
  assert.equal(doubleClick.json.created, false);
  assert.equal(doubleClick.json.queued.queued_id, third.json.queued.queued_id);

  // A reload (a fresh route over the same stored rows) still has both queued
  // messages, in the order they were sent.
  const reloadRoute = makeMessageRoute(() => ({ verifier, build: () => h.deps }));
  const afterReload = await get(reloadRoute, TOKEN_OWNER_A, { chat_id: chatId });
  assert.equal(afterReload.status, 200);
  const queuedView = afterReload.json.view as ThreadView;
  assert.deepEqual(queuedView.queued.map((row) => row.text), [
    'Second message while working.',
    'Third message while working.',
  ]);
  assert.equal(queuedView.turns.length, 1, 'nothing became a turn while the first was running');
  const queuedHtml = renderPanel(queuedView);
  assert.ok(queuedHtml.includes('Second message while working.'));
  assert.ok(queuedHtml.includes('Third message while working.'));
  assert.ok(queuedHtml.includes('Queued messages'));

  // The running turn ends: the first queued message becomes one turn and one job.
  h.advance(2);
  await finishRunning(h.jobs, firstJob.job_id, COMPANY_A, 1, h.now());
  const promotedOnce = await promoteQueuedAfterTurn(h.deps, OWNER_A, chatId);
  assert.ok(promotedOnce);
  assert.equal(promotedOnce.turn.seq, 2);
  assert.equal(promotedOnce.turn.text, 'Second message while working.');
  assert.equal(promotedOnce.job.kind, 'turn');
  assert.equal(promotedOnce.job.state, 'queued');
  assert.equal(promotedOnce.queued.queued_id, second.json.queued.queued_id);
  const pendingAfterOne = (await h.store.listQueued(chatId, COMPANY_A)).filter((row) => row.consumed_at === null);
  assert.deepEqual(pendingAfterOne.map((row) => row.text), ['Third message while working.']);
  assert.equal((await h.store.listTurns(chatId, COMPANY_A)).length, 2);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'turn' })).length, 2);

  // Calling promotion while the new turn runs changes nothing.
  const claimedSecond = await makeRunning(h.jobs, await jobOrThrow(h.jobs, promotedOnce.job.job_id), h.now());
  assert.ok(claimedSecond);
  assert.equal(await promoteQueuedAfterTurn(h.deps, OWNER_A, chatId), null);
  assert.equal((await h.store.listTurns(chatId, COMPANY_A)).length, 2);

  // The second turn ends: the third becomes turn 3, and the queue is empty.
  h.advance(2);
  await finishRunning(h.jobs, promotedOnce.job.job_id, COMPANY_A, 1, h.now());
  const finalView = await get(h.route, TOKEN_OWNER_A, { chat_id: chatId });
  const view = finalView.json.view as ThreadView;
  assert.equal(view.turns.length, 3);
  assert.deepEqual(view.turns.map((turn) => turn.text), [
    'First message.',
    'Second message while working.',
    'Third message while working.',
  ]);
  assert.deepEqual(view.turns.map((turn) => turn.seq), [1, 2, 3]);
  assert.equal(view.queued.length, 0);
  assert.equal(view.working, true);
  assert.equal(view.active_job?.state, 'queued');
  const allJobs = await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'turn' });
  assert.equal(allJobs.length, 3, 'one job per turn, never two for one queued message');
  assert.equal(h.store.turns.length, 3);
  assert.equal(h.store.queued.filter((row) => row.consumed_at !== null && row.turn_id !== null).length, 2);
});

test('CHATREPAIR: a turn whose model did not answer has a Try again button that puts the same turn back in line', async () => {
  const h = makeHarness();
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Save my whole offer.', request_key: 'req_try_1' });
  const chatId = sent.json.chat.chat_id as string;
  const jobId = sent.json.job.job_id as string;
  const viewNow = async () => (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  const tryAgain = () => post(h.route, TOKEN_OWNER_A, { action: 'try_again', chat_id: chatId });
  const waitOn = async (on: 'model' | 'approval', attempt: number) => {
    await makeRunning(h.jobs, await jobOrThrow(h.jobs, jobId), h.now());
    await finishJob(h.jobs, jobId, COMPANY_A, attempt, { state: 'waiting', waiting_on: on, reason: 'The model answer was cut off after 3 tries.' }, { now: h.now });
  };

  assert.ok(!renderPanel(await viewNow()).includes('Try again'), 'a turn in line has nothing to try again');
  assert.equal((await tryAgain()).json.queued, false);

  await waitOn('model', 1);
  assert.match(renderPanel(await viewNow()), /cut off after 3 tries[\s\S]*Try again<\/button>/);
  assert.deepEqual((await tryAgain()).json, { ok: true, queued: true });
  const job = await jobOrThrow(h.jobs, jobId);
  assert.deepEqual([job.state, job.waiting_on, job.attempts], ['queued', null, 1], 'the same turn, not a new one');
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'turn' })).length, 1);

  await waitOn('approval', 2);
  assert.ok(!renderPanel(await viewNow()).includes('Try again'), "the owner's yes is not gone around");
  assert.equal((await tryAgain()).json.queued, false);
  assert.equal((await jobOrThrow(h.jobs, jobId)).state, 'waiting');
});

test('F75-A3: stop asks the job to stop once and the screen shows the stored stopped card in full', async () => {
  const stopCounter = { count: 0 };
  const h = makeHarness({ stopCounter });
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    text: 'Build the page.',
    request_key: 'req_stop_1',
  });
  const chatId = sent.json.chat.chat_id as string;
  const jobId = sent.json.job.job_id as string;
  await makeRunning(h.jobs, await jobOrThrow(h.jobs, jobId), h.now());

  const firstStop = await post(h.route, TOKEN_OWNER_A, { action: 'stop', chat_id: chatId });
  assert.equal(firstStop.status, 200);
  assert.equal(firstStop.json.stopped, true);
  assert.equal(firstStop.json.already, false);
  assert.equal(firstStop.json.job.stop_requested, true);
  assert.equal(stopCounter.count, 1, 'one stop request reached the job store');

  const secondStop = await post(h.route, TOKEN_OWNER_A, { action: 'stop', chat_id: chatId });
  assert.equal(secondStop.status, 200);
  assert.equal(secondStop.json.already, true);
  assert.equal(stopCounter.count, 1, 'asking stop again does not ask the job a second time');

  // The stop result is stored as F66's stopped card; the screen draws what it says.
  const stoppedCard = {
    stopped: ['Stopped: writing the headline'],
    finished: ['Finished: saved the draft page'],
    could_not_stop: ['Could not stop: your publish request'],
  };
  h.events.add({
    event_id: 'event_stop_card_1',
    chat_id: chatId,
    turn_id: sent.json.turn.turn_id,
    kind: 'card',
    card_kind: 'stopped',
    card: stoppedCard,
    created_at: '2026-12-23T08:00:10Z',
  });
  await h.jobs.transition(
    jobId,
    { company_id: COMPANY_A, state: 'running', attempts: 1 },
    { state: 'stopped', waiting_on: null, reason: null, lease_expires_at: null, updated_at: '2026-12-23T08:00:11Z' },
  );
  const loaded = await get(h.route, TOKEN_OWNER_A, { chat_id: chatId });
  const view = loaded.json.view as ThreadView;
  const html = renderPanel(view);
  assert.ok(html.includes('Stopped'));
  assert.ok(html.includes('Finished'));
  assert.ok(html.includes('Could not be stopped'));
  assert.ok(html.includes('Stopped: writing the headline'));
  assert.ok(html.includes('Finished: saved the draft page'));
  assert.ok(html.includes('Could not stop: your publish request'));

  // Drawn from the stored card, not from fixed words: another stored card draws its own lines.
  h.events.list.length = 0;
  h.events.add({
    event_id: 'event_stop_card_2',
    chat_id: chatId,
    turn_id: sent.json.turn.turn_id,
    kind: 'card',
    card_kind: 'stopped',
    card: { stopped: ['Another thing stopped'], finished: ['Another thing finished'], could_not_stop: ['Another thing stuck'] },
    created_at: '2026-12-23T08:00:12Z',
  });
  const secondView = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  const secondHtml = renderPanel(secondView);
  assert.ok(secondHtml.includes('Another thing stopped'));
  assert.ok(!secondHtml.includes('Stopped: writing the headline'));

  // A stop that worked says nothing of one that failed: a real card read "Could not be stopped" and "None".
  h.events.list.length = 0;
  h.events.add({
    event_id: 'event_stop_card_3',
    chat_id: chatId,
    turn_id: sent.json.turn.turn_id,
    kind: 'card',
    card_kind: 'stopped',
    card: { stopped: ['Told to stop: the page'], finished: [], could_not_stop: [] },
    created_at: '2026-12-23T08:00:14Z',
  });
  const worked = renderPanel((await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView);
  assert.ok(worked.includes('Told to stop: the page'));
  assert.doesNotMatch(worked, /could not be stopped|already finished|>None</i);
});

test('F75-A3: stop also stops the long jobs of this chat, with a turn at work and without one, and nobody else\'s', async () => {
  const h = makeHarness();
  const chatOf = async (token: string, key: string) =>
    (await sendViaRoute(h.route, token, { text: 'Build the page.', request_key: key })).json.chat.chat_id as string;
  const [mine, other, foreign] = [await chatOf(TOKEN_OWNER_A, 'req_a'), await chatOf(TOKEN_OWNER_A, 'req_b'), await chatOf(TOKEN_OWNER_B, 'req_c')];
  const build = async (company_id: string, chat_id: string, key: string) =>
    (await createJob(h.jobs, { company_id, kind: 'heavy', request_key: key, chat_id, run_id: 'run_demo_1', payload: {} }, h.now())).job;
  const running = await build(COMPANY_A, mine, 'heavy:running');
  await makeRunning(h.jobs, running, h.now());
  const queued = await build(COMPANY_A, mine, 'heavy:queued');
  const otherChat = await build(COMPANY_A, other, 'heavy:other');
  const otherCompany = await build(COMPANY_B, mine, 'heavy:foreign');
  const foreignChat = await build(COMPANY_B, foreign, 'heavy:foreign-chat');
  const now = async (job: JobRow) => {
    const { state, stop_requested } = await jobOrThrow(h.jobs, job.job_id, job.company_id);
    return [state, stop_requested];
  };
  const stop = () => post(h.route, TOKEN_OWNER_A, { action: 'stop', chat_id: mine });
  const stopsQueued = async () => (await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'light' })).length;

  assert.equal((await stop()).json.already, false);
  assert.deepEqual(await now(running), ['running', true], 'the keeper ends the one at work');
  assert.deepEqual(await now(queued), ['stopped', true]);
  for (const job of [otherChat, otherCompany, foreignChat]) assert.deepEqual(await now(job), ['queued', false]);

  // The turn that asked for a build is over, and the build goes on: Stop is still on the screen and stops it.
  assert.equal(((await get(h.route, TOKEN_OWNER_A, { chat_id: mine })).json.view as ThreadView).build, 'stopping');
  await finishRunning(h.jobs, running.job_id, COMPANY_A, 1, h.now());
  const later = await build(COMPANY_A, mine, 'heavy:later');
  const view = (await get(h.route, TOKEN_OWNER_A, { chat_id: mine })).json.view as ThreadView;
  assert.deepEqual([view.working, view.build], [false, 'working']);
  assert.match(renderPanel(view), /You can go on writing\..*<button[^>]*>Stop<\/button>/);
  const before = await stopsQueued();
  const answer = (await stop()).json;
  assert.deepEqual([answer.stopped, answer.already, answer.job], [true, false, null]);
  assert.deepEqual(await now(later), ['stopped', true]);
  assert.equal(await stopsQueued(), before + 1, 'the campaign itself stops too, and leaves its card');
  assert.equal((await stop()).json.stopped, false, 'nothing is left to stop');
});

test('a long job that ends or waits outside the engine says why in its own chat, the newest one only', async () => {
  const h = makeHarness();
  const chatOf = async (key: string) => {
    const sent = (await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Build the page.', request_key: key })).json;
    const [turn] = (await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'turn' })).filter((job) => job.chat_id === sent.chat.chat_id);
    await makeRunning(h.jobs, turn, h.now());
    await finishRunning(h.jobs, turn.job_id, COMPANY_A, 1, h.now());
    return sent.chat.chat_id as string;
  };
  const [mine, other] = [await chatOf('req_mine'), await chatOf('req_other')];
  const build = async (company_id: string, key: string, outcome: Parameters<typeof finishJob>[4] | null, payload = {}) => {
    const { job } = await createJob(h.jobs, { company_id, kind: 'heavy', request_key: key, chat_id: mine, run_id: 'run_demo_1', payload }, h.now());
    if (outcome) {
      await makeRunning(h.jobs, job, h.now());
      await finishJob(h.jobs, job.job_id, company_id, 1, outcome, { now: h.now });
    }
    return job;
  };
  const read = async (chat_id: string) => (await get(h.route, TOKEN_OWNER_A, { chat_id })).json.view as ThreadView;
  const setting = 'Pages cannot be built yet: the setting UFA_WORKER_DB_URL is missing or not right.';
  const model = 'No AI model is chosen yet. Choose one in Connections.';
  const goOn = 'What was finished is kept. Write "please try again" here to go on from there.';
  const page = { command: ['python3', '-m', 'engine.host.compose', '--action', 'page.build'] };
  const cases: Array<[Parameters<typeof finishJob>[4], string | null, string | null]> = [
    [{ state: 'failed', reason: setting }, `The longer job could not be started, so nothing was done. ${setting} When that is put right, write "please try again" here.`, null],
    ...[
      'The sandbox job exited with code 137.', 'company files request failed: TimeoutError',
      'The stored HTML file runs/0dab/run-1/main/A/r1.html is missing from the workspace.',
      'Traceback (most recent call last): KeyError', 'the desk refused: words/copy.json is not there', '/vercel/sandbox/ufa/job',
    ].map((reason): (typeof cases)[number] => [{ state: 'failed', reason }, `The longer job did not finish. Something went wrong on our side while it was at work. ${goOn}`, null]),
    [{ state: 'failed', reason: 'Your form showed an error: it has no fields yet. Add them by 12/25/2026, see https://help.example.com/a/b' },
      `The longer job did not finish. Your form showed an error: it has no fields yet. Add them by 12/25/2026, see https://help.example.com/a/b. ${goOn}`, null],
    [{ state: 'waiting', waiting_on: 'model', reason: model }, `The longer job is waiting. ${model}`, 'working'],
    [{ state: 'waiting', waiting_on: 'sign-in', reason: 'needs you to sign in again' }, 'The longer job is waiting. Convert & Flow needs you to sign in again', 'working'],
    [{ state: 'done' }, null, null],
  ];
  for (const [index, [outcome, line, state]] of cases.entries()) {
    const job = await build(COMPANY_A, `heavy:${index}`, outcome, line?.includes('did not finish') ? { ...page, computer: { command_id: 'cmd_1' } } : {});
    const view = await read(mine);
    assert.deepEqual([view.build_notice, view.build, view.notice], [line, state, null]);
    const html = renderPanel(view);
    if (line) assert.ok(html.includes(line.replaceAll('&', '&amp;').replaceAll('"', '&quot;')), 'the owner reads it in the chat');
    assert.ok(!line || !html.includes('is being worked on'), 'nothing says that it goes on');
    assert.equal((await read(other)).build_notice, null, 'another chat hears nothing of it');
    if (outcome.state === 'waiting') await requestJobStop(h.jobs, job.job_id, COMPANY_A, h.now());
  }

  await build(COMPANY_A, 'heavy:publish', { state: 'failed', reason: 'exit code 1' }, { command: ['--action', 'page.publish'], computer: { command_id: 'cmd_1' } });
  assert.match(String((await read(mine)).build_notice), /Ask here how far it came before you have it done again\.$/, 'work in the account is not just sent again');

  const held = await build(COMPANY_A, 'heavy:held', null);
  assert.equal((await read(mine)).build_notice, null, 'a job in its place in the line needs no word');
  await h.jobs.transition(held.job_id, { company_id: COMPANY_A, state: 'queued' }, { reason: DAILY_LIMIT_LINE, updated_at: '2026-12-23T08:00:02Z' });
  await build(COMPANY_B, 'heavy:foreign', { state: 'failed', reason: 'Another company.' });
  assert.equal((await read(mine)).build_notice, `The longer job is waiting. ${DAILY_LIMIT_LINE}`);
  await makeRunning(h.jobs, held, h.now());
  assert.equal((await read(mine)).build_notice, null, 'the older failure is not told again while a newer job works');
});

// ---------------------------------------------------------------------------
// F75-A4 — undo after a turn and new chat from here
// ---------------------------------------------------------------------------

test('F75-A4: undo after a turn lists exactly the later revisions and queues one undo command per revision only after confirmation', async () => {
  const h = makeHarness();
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Turn one.', request_key: 'req_undo_1' });
  const chatId = sent.json.chat.chat_id as string;
  const t1 = sent.json.turn.turn_id as string;
  const t2 = (await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'agent',
    text: 'Done with turn one.',
    page_ref: null,
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:01:00Z',
  })).turn.id;
  h.advance(1);
  const t3 = (await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'owner',
    text: 'Turn three.',
    page_ref: null,
    request_key: 'req_undo_3',
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:02:00Z',
  })).turn.id;
  const t4 = (await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'agent',
    text: 'Done with turn three.',
    page_ref: null,
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:03:00Z',
  })).turn.id;
  h.revisions.list.push(
    { page: 'page_one', revision: 1, description: 'Made in turn one', turn_id: t1, created_at: '2026-12-23T08:00:30Z' },
    { page: 'page_one', revision: 2, description: 'Made in the answer to turn one', turn_id: t2, created_at: '2026-12-23T08:01:30Z' },
    { page: 'page_one', revision: 3, description: 'Changed in turn three', turn_id: t3, created_at: '2026-12-23T08:02:30Z' },
    { page: 'page_two', revision: 1, description: 'Second page in turn three', turn_id: t3, created_at: '2026-12-23T08:02:40Z' },
    { page: 'page_one', revision: 4, description: 'Changed in the answer to turn three', turn_id: t4, created_at: '2026-12-23T08:03:30Z' },
    { page: 'page_three', revision: 1, description: 'Another chat revision', turn_id: t1, created_at: '2026-12-23T08:04:00Z' },
  );
  const jobsBefore = (await h.jobs.listJobs({ company_id: COMPANY_A })).length;

  const preview = await post(h.route, TOKEN_OWNER_A, { action: 'undo_after_preview', chat_id: chatId, turn_id: t2 });
  assert.equal(preview.status, 200);
  assert.deepEqual(
    preview.json.revisions.map((rev: any) => `${rev.page}:${rev.revision}`),
    ['page_one:3', 'page_two:1', 'page_one:4'],
  );
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore, 'listing queues nothing');

  const unconfirmed = await post(h.route, TOKEN_OWNER_A, {
    action: 'undo_after_confirm',
    chat_id: chatId,
    turn_id: t2,
    confirmed: false,
  });
  assert.equal(unconfirmed.status, 409);
  assert.equal(unconfirmed.json.refusal, 'confirmation_required');
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobsBefore, 'nothing queued before the owner confirms');

  const confirmed = await post(h.route, TOKEN_OWNER_A, {
    action: 'undo_after_confirm',
    chat_id: chatId,
    turn_id: t2,
    confirmed: true,
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.queued.length, 3);
  const jobsAfter = await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'light' });
  assert.equal(jobsAfter.length, 3);
  const commands = jobsAfter.map((job) => appCommandSchema.parse(job.payload.command));
  assert.deepEqual(
    commands.map((command: any) => `${command.name}:${command.input.page}:${command.input.revision}:${command.input.block_id}`),
    // Newest first; the first undo of page one saves revision 5, so the next one names 5.
    [
      'page.undo_revision:page_one:4:page',
      'page.undo_revision:page_two:1:page',
      'page.undo_revision:page_one:5:page',
    ],
  );
  for (const job of jobsAfter) {
    assert.equal(job.kind, 'light');
    assert.equal(job.chat_id, chatId);
    assert.equal((job.payload as Record<string, unknown>).origin_tag, `studio:${chatId}`);
  }

  const again = await post(h.route, TOKEN_OWNER_A, {
    action: 'undo_after_confirm',
    chat_id: chatId,
    turn_id: t2,
    confirmed: true,
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.queued.every((entry: any) => entry.created === false), true);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A, kind: 'light' })).length, 3, 'confirming twice queues nothing twice');

  // Nothing was made for a revision at or before the chosen turn.
  const previewT3 = await post(h.route, TOKEN_OWNER_A, { action: 'undo_after_preview', chat_id: chatId, turn_id: t3 });
  assert.deepEqual(previewT3.json.revisions.map((rev: any) => `${rev.page}:${rev.revision}`), ['page_one:4']);
  const previewLast = await post(h.route, TOKEN_OWNER_A, { action: 'undo_after_preview', chat_id: chatId, turn_id: t4 });
  assert.deepEqual(previewLast.json.revisions, []);
});

test('F75-A4: new chat from here copies up to that turn with the same campaign links and changes nothing in the old chat', async () => {
  const h = makeHarness();
  const first = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Start the campaign.', request_key: 'req_ncf_1' });
  const oldChatId = first.json.chat.chat_id as string;
  const t1 = first.json.turn.turn_id as string;
  await h.store.addLink(oldChatId, COMPANY_A, 'run_demo_1', '2026-12-23T08:00:01Z');
  await h.store.addLink(oldChatId, COMPANY_A, 'run_demo_2', '2026-12-23T08:00:02Z');
  const t2 = (await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: oldChatId,
    role: 'agent',
    text: 'Campaign started.',
    page_ref: 'page_demo_1',
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${oldChatId}`,
    created_at: '2026-12-23T08:01:00Z',
  })).turn.id;
  await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: oldChatId,
    role: 'owner',
    text: 'A later turn not copied.',
    page_ref: null,
    request_key: 'req_ncf_later',
    edited_from_id: null,
    origin_tag: `studio:${oldChatId}`,
    created_at: '2026-12-23T08:02:00Z',
  });
  await h.store.updateChat(oldChatId, COMPANY_A, { title: 'Campaign chat', state: 'idle', last_activity_at: '2026-12-23T08:02:00Z' });
  const snapshot = JSON.stringify({
    chat: await h.store.getChat(oldChatId, COMPANY_A),
    turns: await h.store.listTurns(oldChatId, COMPANY_A),
    links: await h.store.listLinks(oldChatId, COMPANY_A),
    queued: await h.store.listQueued(oldChatId, COMPANY_A),
  });
  const jobCount = (await h.jobs.listJobs({ company_id: COMPANY_A })).length;

  const copied = await post(h.route, TOKEN_OWNER_A, { action: 'new_chat_from_here', chat_id: oldChatId, turn_id: t2 });
  assert.equal(copied.status, 200);
  assert.equal(copied.json.created, true);
  assert.equal(copied.json.copied_turns, 2);
  const newChatId = copied.json.chat.chat_id as string;
  assert.notEqual(newChatId, oldChatId);
  const newChat = chatSchema.parse(copied.json.chat);
  assert.equal(newChat.company_id, COMPANY_A);
  assert.equal(newChat.title, 'Campaign chat');
  assert.equal(newChat.state, 'idle');
  assert.deepEqual(newChat.campaign_run_ids, ['run_demo_1', 'run_demo_2']);
  assert.equal(newChat.chat_id, newChatId);

  const newTurns = await h.store.listTurns(newChatId, COMPANY_A);
  assert.equal(newTurns.length, 2);
  assert.deepEqual(newTurns.map((turn) => turn.seq), [1, 2]);
  assert.deepEqual(newTurns.map((turn) => turn.role), ['owner', 'agent']);
  assert.deepEqual(newTurns.map((turn) => turn.text), ['Start the campaign.', 'Campaign started.']);
  assert.equal(newTurns[1].page_ref, 'page_demo_1');
  for (const turn of newTurns) {
    assert.equal(turn.origin_tag, `studio:${newChatId}`);
    assert.equal(
      turnSchema.parse({
        turn_id: turn.id,
        company_id: turn.company_id,
        chat_id: turn.chat_id,
        seq: turn.seq,
        role: turn.role,
        text: turn.text,
        page_ref: turn.page_ref,
        request_key: turn.request_key,
        edited_from_id: turn.edited_from_id,
        origin_tag: turn.origin_tag,
        created_at: turn.created_at,
      }).origin_tag,
      `studio:${newChatId}`,
    );
  }
  assert.deepEqual((await h.store.listLinks(newChatId, COMPANY_A)).map((link) => link.run_id), ['run_demo_1', 'run_demo_2']);

  // The old chat is byte-for-byte as it was, and no job was queued.
  const after = JSON.stringify({
    chat: await h.store.getChat(oldChatId, COMPANY_A),
    turns: await h.store.listTurns(oldChatId, COMPANY_A),
    links: await h.store.listLinks(oldChatId, COMPANY_A),
    queued: await h.store.listQueued(oldChatId, COMPANY_A),
  });
  assert.equal(after, snapshot);
  assert.equal((await h.jobs.listJobs({ company_id: COMPANY_A })).length, jobCount);

  // Asking the same thing again returns the same new chat and copies nothing twice.
  const again = await post(h.route, TOKEN_OWNER_A, { action: 'new_chat_from_here', chat_id: oldChatId, turn_id: t2 });
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
  assert.equal(again.json.chat.chat_id, newChatId);
  assert.equal((await h.store.listChats(COMPANY_A)).length, 2);
  assert.equal(t1.length > 0, true);
});

test('F75-A4: new chat from here copies the answers the agent gave as stored events, each after its question', async () => {
  const h = makeHarness();
  const first = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Which offer sells best?', request_key: 'req_ncfa_1' });
  const oldChatId = first.json.chat.chat_id as string;
  const second = (await h.store.insertTurn({
    company_id: COMPANY_A, chat_id: oldChatId, role: 'owner', text: 'And the next one?', page_ref: null, request_key: 'req_ncfa_2',
    edited_from_id: null, origin_tag: `studio:${oldChatId}`, created_at: '2026-12-23T08:02:00Z',
  })).turn.id;
  const said = (event_id: string, turn_id: string, text: string) =>
    h.events.add({ event_id, chat_id: oldChatId, turn_id, kind: 'message', role: 'agent', text, created_at: '2026-12-23T08:01:00Z' });
  said('message:1', first.json.turn.turn_id, 'The spring class.');
  said('message:2', first.json.turn.turn_id, 'It sold out twice.');
  said('message:3', second, 'The evening class.');

  const copied = await post(h.route, TOKEN_OWNER_A, { action: 'new_chat_from_here', chat_id: oldChatId, turn_id: second });
  const turns = await h.store.listTurns(copied.json.chat.chat_id, COMPANY_A);
  assert.deepEqual(turns.map((turn) => [turn.role, turn.text]), [
    ['owner', 'Which offer sells best?'],
    ['agent', 'The spring class.\n\nIt sold out twice.'],
    ['owner', 'And the next one?'],
    ['agent', 'The evening class.'],
  ]);
  assert.equal((await h.store.listTurns(oldChatId, COMPANY_A)).length, 2, 'the old chat is unchanged');
});

// ---------------------------------------------------------------------------
// F75-A5 — the same conversation full width and docked, turns arriving while away
// ---------------------------------------------------------------------------

test('F75-A5: full and docked draw the same turns and a turn stored while docked is there when the owner returns', async () => {
  const h = makeHarness();
  const first = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    text: 'Owner message one.',
    request_key: 'req_dock_1',
    page_ref: 'page_demo_1',
  });
  const chatId = first.json.chat.chat_id as string;
  await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'agent',
    text: 'Agent answer one.',
    page_ref: null,
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:00:05Z',
  });
  const viewBefore = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  const slots = slotsWithStandIns();
  const fullHtml = renderToStaticMarkup(
    createElement(ThreadPanel, { view: viewBefore, variant: 'full', slots, pageRef: 'page_demo_1' }),
  );
  const dockedHtml = renderToStaticMarkup(
    createElement(DockedAgent, { chatId, pageRef: 'page_demo_1', slots, initialView: viewBefore }),
  );
  assert.deepEqual(turnTexts(fullHtml), turnTexts(dockedHtml), 'same turns in the same order');
  assert.ok(fullHtml.includes('Owner message one.'));
  assert.ok(fullHtml.includes('Agent answer one.'));
  assert.ok(dockedHtml.includes('Owner message one.'));
  assert.ok(dockedHtml.includes('Agent answer one.'));
  assert.ok(dockedHtml.includes('Your agent'));
  assert.ok(dockedHtml.includes('This chat&#x27;s history') || dockedHtml.includes("This chat's history"));
  assert.ok(dockedHtml.includes('New chat'));
  assert.ok(dockedHtml.includes('Fold away'));
  assert.ok(dockedHtml.includes('data-slot="composer-stand-in"'));
  assert.ok(fullHtml.includes('data-slot="steps-stand-in"'));
  assert.ok(fullHtml.includes('data-slot="cards-stand-in"'));
  assert.ok(fullHtml.includes('data-slot="page-chip"') || fullHtml.includes('Page page_demo_1'));

  // The agent answers turn one while the owner is on another screen where the
  // docked agent is mounted. The new turn is stored; the owner returns to the
  // full conversation and sees it, and the docked screen loaded again sees it too.
  const claimed = await makeRunning(h.jobs, await jobOrThrow(h.jobs, first.json.job.job_id), h.now());
  assert.ok(claimed);
  h.advance(1);
  await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'owner',
    text: 'Owner message sent while away.',
    page_ref: null,
    request_key: 'req_dock_2',
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:01:00Z',
  });
  await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'agent',
    text: 'Agent answer while docked.',
    page_ref: null,
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:01:05Z',
  });
  await finishRunning(h.jobs, first.json.job.job_id, COMPANY_A, 1, h.now());

  const reloadRoute = makeMessageRoute(() => ({ verifier, build: () => h.deps }));
  const viewAfter = (await get(reloadRoute, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  const returnedHtml = renderToStaticMarkup(createElement(ThreadPanel, { view: viewAfter, variant: 'full', slots }));
  assert.ok(returnedHtml.includes('Owner message sent while away.'));
  assert.ok(returnedHtml.includes('Agent answer while docked.'));
  assert.ok(!fullHtml.includes('Agent answer while docked.'));
  const dockedAgain = renderToStaticMarkup(createElement(DockedAgent, { chatId, pageRef: null, slots, initialView: viewAfter }));
  assert.deepEqual(turnTexts(returnedHtml), turnTexts(dockedAgain));
  assert.equal(turnTexts(returnedHtml).length, 4);

  // Rendering the full screen component with stored data still draws the same turns.
  const screenHtml = renderToStaticMarkup(
    createElement(ConversationScreen, { chatId, slots, initialView: viewAfter }),
  );
  assert.ok(screenHtml.includes('Owner message sent while away.'));
  assert.ok(screenHtml.includes('Agent answer while docked.'));
});

// ---------------------------------------------------------------------------
// F75-A6 — no model name, key or provider call in this piece
// ---------------------------------------------------------------------------

const SOURCE_FILES = [
  resolve(webRoot, 'src/lib/thread.ts'),
  resolve(webRoot, 'src/app/api/message/route.ts'),
  resolve(webRoot, 'src/components/thread/view.ts'),
  resolve(webRoot, 'src/components/thread/ThreadPanel.tsx'),
  resolve(webRoot, 'src/components/thread/ConversationScreen.tsx'),
  resolve(webRoot, 'src/app/c/[chatId]/page.tsx'),
];

test('F75-A6: no model name, model key or provider call appears in this piece', () => {
  const banned = [
    'ianepo',
    'ciprohtna',
    'edualc',
    'inimeg',
    'amallo',
    'kaepsdeed',
    'lartsim',
    'qorg',
    'eruza',
    'krodeb',
    'xetrev',
    'erehoc',
    'retuornepo',
    'retuor9',
    'tolipoc',
    'ytixulperp',
  ].map((word) => word.split('').reverse().join(''));
  const hasBanned = (text: string) => {
    const lower = text.toLowerCase();
    return banned.filter((word) => lower.includes(word));
  };
  assert.deepEqual(hasBanned(`This calls ${banned[0]} here`), [banned[0]]);
  assert.deepEqual(hasBanned('nothing here'), []);

  const sources = SOURCE_FILES.map((file) => ({ file, text: readFileSync(file, 'utf8') }));
  assert.equal(sources.length, 6);
  for (const { file, text } of sources) {
    assert.deepEqual(hasBanned(text), [], `${file} names a model or provider`);
    assert.ok(!/fetch\s*\(\s*['"`]https?:/i.test(text), `${file} calls an outside address`);
    assert.ok(!text.includes('complete_turn'), `${file} calls F99 directly`);
    assert.ok(!text.includes('engine/host'), `${file} imports the engine host`);
    assert.ok(!/(OPENAI|ANTHROPIC|MODEL_API_KEY|MODEL_KEY|PROVIDER_KEY|API_KEY)/.test(text), `${file} names a model key`);
  }
  const libText = sources.find((entry) => entry.file.endsWith('thread.ts'))?.text ?? '';
  assert.ok(libText.includes("from './jobs'"), 'the queue uses F98 job rows, not a model');
  assert.ok(libText.includes("from './contract'"), 'the shapes come from F64');
  assert.ok(libText.includes('.eq(\'company_id\', companyId)'), 'the database store scopes every query by company');
  assert.ok(libText.includes('data.company_id !== companyId'), 'the database store checks every row against the company');
  const wiringAt = libText.indexOf('export function createSessionThreadDeps');
  assert.ok(wiringAt > 0 && libText.indexOf('createClient(') > wiringAt, 'only the production wiring helper builds the session-bound client');
  assert.equal((libText.match(/createClient\(/g) ?? []).length, 1, 'one client factory, nothing else');
  const routeSource = sources.find((entry) => entry.file.endsWith('api/message/route.ts'))?.text ?? '';
  assert.ok(!routeSource.includes('@supabase/'), 'the route imports no library outside the scaffold');

  // F100 through F99 stays the only runner: the forward call hands back the
  // message for the agent, and nothing in this piece answers it.
  const { route } = makeHarness();
  assert.equal(typeof route.GET, 'function');
  const viewSource = sources.find((entry) => entry.file.endsWith('view.ts'))?.text ?? '';
  assert.ok(viewSource.includes("'/api/message'"), 'the only address the browser calls is this app’s own message route');
});

// ---------------------------------------------------------------------------
// F75-A7 — the header line: once, campaign/mode/Skill 86, never stored, never drawn
// ---------------------------------------------------------------------------

test('F75-A7: the header line is added once in the forward call, names campaign or no campaign yet and the stored mode, is not stored and is never drawn', async () => {
  const h = makeHarness();
  const ownerWords = 'Make me a page for the evening class.';
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: ownerWords, request_key: 'req_header_1' });
  assert.equal(sent.status, 201);
  const chatId = sent.json.chat.chat_id as string;
  const turnId = sent.json.turn.turn_id as string;

  // 1. The stored owner's words are the owner's words alone.
  const storedTurn = await h.store.getTurn(turnId, COMPANY_A);
  assert.ok(storedTurn);
  assert.equal(storedTurn.text, ownerWords);
  assert.ok(!storedTurn.text.includes('origin='));
  assert.ok(!storedTurn.text.includes('Use Skill 86'));
  const storedDump = JSON.stringify({
    chats: h.store.chats,
    turns: h.store.turns,
    queued: h.store.queued,
    jobs: await h.jobs.listJobs({ company_id: COMPANY_A }),
  });
  assert.ok(!storedDump.includes('Use Skill 86 for this campaign.'), 'the header is in no stored row');
  assert.ok(!storedDump.includes('origin=studio:'), 'the header is in no stored row');

  // 2. With no campaign yet: the header says no campaign yet, do_it_for_me and Skill 86, once.
  const noCampaign = await prepareTurnForAgent(h.deps, OWNER_A, chatId, turnId);
  assert.equal(noCampaign.header.origin_tag, `studio:${chatId}`);
  assert.equal(noCampaign.header.campaign_run_id, null);
  assert.equal(noCampaign.header.working_mode, 'do_it_for_me');
  assert.equal(noCampaign.header.fixed_words, 'Use Skill 86 for this campaign.');
  assert.ok(noCampaign.header_line.startsWith(`origin=studio:${chatId} | campaign=no campaign yet | mode=do_it_for_me | Use Skill 86 for this campaign.`));
  assert.equal(noCampaign.text, `${noCampaign.header_line}\n${ownerWords}`);
  assert.equal(noCampaign.text.split(noCampaign.header_line).length - 1, 1, 'header appears exactly once');
  assert.equal((noCampaign.text.match(/Use Skill 86/g) ?? []).length, 1);
  assert.deepEqual(parseHeaderLine(noCampaign.text.split('\n')[0]), noCampaign.header);
  assert.deepEqual(noCampaign.messages, [{ role: 'user', content: noCampaign.text }]);
  assert.deepEqual(headerLineSchema.parse(noCampaign.header), noCampaign.header);

  // 3. With a campaign: the header names the chat's campaign and the stored working mode.
  await h.store.addLink(chatId, COMPANY_A, 'run_demo_1', '2026-12-23T08:00:01Z');
  h.campaigns.modes.set('run_demo_1', 'drive_it_myself');
  const withCampaign = await prepareTurnForAgent(h.deps, OWNER_A, chatId, turnId);
  assert.equal(withCampaign.header.campaign_run_id, 'run_demo_1');
  assert.equal(withCampaign.header.working_mode, 'drive_it_myself');
  assert.equal(withCampaign.header.origin_tag, `studio:${chatId}`);
  assert.ok(withCampaign.header_line.includes('campaign=run_demo_1'));
  assert.ok(withCampaign.header_line.includes('mode=drive_it_myself'));
  assert.ok(withCampaign.header_line.endsWith('Use Skill 86 for this campaign.'));
  assert.equal(withCampaign.text, `${withCampaign.header_line}\n${ownerWords}`);
  assert.equal(withCampaign.text.split(withCampaign.header_line).length - 1, 1);
  assert.equal((withCampaign.text.match(/Use Skill 86/g) ?? []).length, 1);
  assert.equal((await h.store.getTurn(turnId, COMPANY_A))?.text, ownerWords, 'stored words stay the owner words alone');

  // Direct forward call agrees and refuses an agent turn or a wrong origin tag.
  const chatContract = chatSchema.parse(sent.json.chat);
  const turnContract = turnSchema.parse(sent.json.turn);
  const direct = forwardTurnToAgent({ chat: { ...chatContract, campaign_run_ids: ['run_demo_1'] }, turn: turnContract, working_mode: 'drive_it_myself' });
  assert.equal(direct.header.campaign_run_id, 'run_demo_1');
  assert.throws(() => forwardTurnToAgent({ chat: chatContract, turn: { ...turnContract, role: 'agent' } }), ThreadRefusal);
  assert.throws(() => forwardTurnToAgent({ chat: chatContract, turn: { ...turnContract, origin_tag: 'studio:other_chat' } }), ThreadRefusal);

  // 4. Never drawn on any screen: neither the header line nor its fixed words appear.
  const view = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  const fullHtml = renderPanel(view, { variant: 'full' });
  const dockedHtml = renderPanel(view, { variant: 'docked' });
  for (const html of [fullHtml, dockedHtml]) {
    assert.ok(html.includes(ownerWords));
    assert.ok(!html.includes('origin='), 'no header origin drawn');
    assert.ok(!html.includes('Use Skill 86'), 'no Skill 86 words drawn');
    assert.ok(!html.includes('no campaign yet'), 'no header campaign words drawn');
    assert.ok(!html.includes('mode=drive_it_myself'), 'no header mode drawn');
  }
  const uiSource = ['ThreadPanel.tsx', 'ConversationScreen.tsx']
    .map((name) => readFileSync(resolve(webRoot, 'src/components/thread', name), 'utf8'))
    .join('\n');
  assert.ok(!uiSource.includes('renderHeaderLine'));
  assert.ok(!uiSource.includes('SKILL_86_WORDS'));
  assert.ok(!uiSource.includes('header_line'));
});

// ---------------------------------------------------------------------------
// F75-A8 — reload in the middle of an answer; offline message to answer
// ---------------------------------------------------------------------------

test('F75-A8: a reload in the middle of an answer shows the whole answer once', async () => {
  const h = makeHarness();
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Explain the plan.', request_key: 'req_answer_1' });
  const chatId = sent.json.chat.chat_id as string;
  const turnId = sent.json.turn.turn_id as string;
  const addParagraph = (id: string, text: string) =>
    h.events.add({
      event_id: id,
      chat_id: chatId,
      turn_id: turnId,
      kind: 'message',
      text,
      created_at: '2026-12-23T08:00:05Z',
    });
  addParagraph('evt_answer_1', 'First paragraph.');
  addParagraph('evt_answer_2', 'Second paragraph.');

  const firstLoad = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  assert.equal(firstLoad.events.length, 2);
  const firstHtml = renderPanel(firstLoad);
  assert.equal((firstHtml.match(/First paragraph\./g) ?? []).length, 1);
  assert.equal((firstHtml.match(/Second paragraph\./g) ?? []).length, 1);

  // The answer continues while the screen was away; a reload asks after the last
  // event it had and merges, so nothing is shown twice.
  addParagraph('evt_answer_3', 'Third paragraph.');
  const later = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId, after: 'evt_answer_2' })).json.view as ThreadView;
  assert.deepEqual(later.events.map((event) => event.event_id), ['evt_answer_3']);
  const merged = mergeThreadViews(firstLoad, later);
  const mergedHtml = renderPanel(merged);
  assert.equal((mergedHtml.match(/First paragraph\./g) ?? []).length, 1);
  assert.equal((mergedHtml.match(/Second paragraph\./g) ?? []).length, 1);
  assert.equal((mergedHtml.match(/Third paragraph\./g) ?? []).length, 1);
  assert.equal((mergedHtml.match(/data-role="agent"/g) ?? []).length, 1, 'one answer, not one per event');

  // A fresh screen (a reload) loads all stored events and shows the same answer once.
  const reloadRoute = makeMessageRoute(() => ({ verifier, build: () => h.deps }));
  const reloaded = (await get(reloadRoute, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  const reloadedHtml = renderPanel(reloaded);
  assert.equal((reloadedHtml.match(/First paragraph\./g) ?? []).length, 1);
  assert.equal((reloadedHtml.match(/Second paragraph\./g) ?? []).length, 1);
  assert.equal((reloadedHtml.match(/Third paragraph\./g) ?? []).length, 1);
  assert.equal((reloadedHtml.match(/data-role="agent"/g) ?? []).length, 1);

  // Once the final agent turn is stored, it is drawn once; its paragraph events do not double it.
  await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'agent',
    text: 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.',
    page_ref: null,
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:00:10Z',
  });
  const finalView = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  assert.equal(finalView.turns.length, 2);
  const finalHtml = renderPanel(finalView);
  assert.equal((finalHtml.match(/data-role="agent"/g) ?? []).length, 1);
  assert.equal((finalHtml.match(/First paragraph\./g) ?? []).length, 1);
  assert.equal((finalHtml.match(/Second paragraph\./g) ?? []).length, 1);
  assert.equal((finalHtml.match(/Third paragraph\./g) ?? []).length, 1);
});

test('F75-A8: with every box, OpenClaw and Command Center unreachable, a message runs to an answer with a stand-in model', async () => {
  const h = makeHarness();
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error('network is off');
  }) as typeof fetch;
  try {
    const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, {
      text: 'Write the first plan for my evening class.',
      request_key: 'req_e2e_1',
    });
    assert.equal(sent.status, 201);
    const chatId = sent.json.chat.chat_id as string;
    const turnId = sent.json.turn.turn_id as string;
    const jobId = sent.json.job.job_id as string;

    // A stand-in F100 turn runner: take the queued job, read the forwarded turn
    // (one header line), ask the stand-in model locally, store the paragraph
    // events and the final answer, and finish the job.
    const job = await h.jobs.getJob(jobId, COMPANY_A);
    assert.ok(job);
    const claimed = await makeRunning(h.jobs, job, h.now());
    assert.ok(claimed);
    const forwarded = await prepareTurnForAgent(h.deps, OWNER_A, chatId, turnId);
    assert.ok(forwarded.text.startsWith(forwarded.header_line));
    const standInModel = (text: string): string[] => {
      assert.ok(text.includes('Write the first plan for my evening class.'));
      return ['Here is the plan from the stand-in model.', 'Step one: write the page.'];
    };
    const paragraphs = standInModel(forwarded.text);
    paragraphs.forEach((paragraph, index) => {
      h.events.add({
        event_id: `evt_e2e_${index + 1}`,
        chat_id: chatId,
        turn_id: turnId,
        kind: 'message',
        text: paragraph,
        created_at: '2026-12-23T08:00:05Z',
      });
    });
    const answer = paragraphs.join('\n\n');
    await h.store.insertTurn({
      company_id: COMPANY_A,
      chat_id: chatId,
      role: 'agent',
      text: answer,
      page_ref: null,
      request_key: null,
      edited_from_id: null,
      origin_tag: `studio:${chatId}`,
      created_at: '2026-12-23T08:00:06Z',
    });
    await finishRunning(h.jobs, jobId, COMPANY_A, 1, h.now());

    const loaded = await get(h.route, TOKEN_OWNER_A, { chat_id: chatId });
    assert.equal(loaded.status, 200);
    const view = loaded.json.view as ThreadView;
    assert.equal(view.working, false);
    assert.equal(view.notice, null);
    assert.equal(view.turns.length, 2);
    assert.equal(view.turns[0].role, 'owner');
    assert.equal(view.turns[1].role, 'agent');
    assert.equal(view.turns[1].text, answer);
    assert.equal(view.jobs[0].state, 'done');
    const html = renderPanel(view, { slots: slotsWithStandIns() });
    assert.ok(html.includes('Write the first plan for my evening class.'));
    assert.ok(html.includes('Here is the plan from the stand-in model.'));
    assert.ok(html.includes('Step one: write the page.'));
    assert.ok(!html.includes('origin='), 'the header is never drawn');
    assert.ok(!html.includes('Use Skill 86'));
    assert.equal(networkCalls, 0, 'no network call was made');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Answer marks and small shared helpers
// ---------------------------------------------------------------------------

test('thumbs store one mark per turn and person; editing keeps the old turn', async () => {
  const h = makeHarness();
  const sent = await sendViaRoute(h.route, TOKEN_OWNER_A, { text: 'Original words.', request_key: 'req_mark_1' });
  const chatId = sent.json.chat.chat_id as string;
  const ownerTurnId = sent.json.turn.turn_id as string;
  const answerId = (await h.store.insertTurn({
    company_id: COMPANY_A,
    chat_id: chatId,
    role: 'agent',
    text: 'Here is the answer.',
    page_ref: null,
    request_key: null,
    edited_from_id: null,
    origin_tag: `studio:${chatId}`,
    created_at: '2026-12-23T08:00:04Z',
  })).turn.id;
  const up = await post(h.route, TOKEN_OWNER_A, { action: 'mark', chat_id: chatId, turn_id: answerId, mark: 'up' });
  assert.equal(up.status, 200);
  assert.equal(up.json.mark, 'up');
  const down = await post(h.route, TOKEN_OWNER_A, { action: 'mark', chat_id: chatId, turn_id: answerId, mark: 'down' });
  assert.equal(down.status, 200);
  assert.equal(h.store.marks.length, 1, 'one mark per turn and person');
  assert.equal(h.store.marks[0].mark, 'down');
  const view = (await get(h.route, TOKEN_OWNER_A, { chat_id: chatId })).json.view as ThreadView;
  assert.deepEqual(view.marks, [{ turn_id: answerId, mark: 'down' }]);
  const html = renderPanel(view);
  assert.match(html, /aria-label="Thumbs down"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*aria-label="Thumbs down"/);

  // Edit sends a new owner turn that points at the old one; the old one stays.
  const firstJob = await jobOrThrow(h.jobs, sent.json.job.job_id);
  await makeRunning(h.jobs, firstJob, h.now());
  await finishRunning(h.jobs, firstJob.job_id, COMPANY_A, 1, h.now());
  const edited = await sendViaRoute(h.route, TOKEN_OWNER_A, {
    chat_id: chatId,
    text: 'Edited words.',
    request_key: 'req_mark_2',
    edited_from_id: ownerTurnId,
  });
  assert.equal(edited.status, 201);
  assert.equal(edited.json.turn.edited_from_id, ownerTurnId);
  const turns = await h.store.listTurns(chatId, COMPANY_A);
  assert.deepEqual(turns.map((turn) => turn.text), ['Original words.', 'Here is the answer.', 'Edited words.']);
});

test('source and contract checks: thread pieces use F64 shapes and leave integrator files alone', () => {
  const viewFile = readFileSync(resolve(webRoot, 'src/components/thread/view.ts'), 'utf8');
  assert.ok(viewFile.includes("from '../../lib/contract'"));
  const pageFile = readFileSync(resolve(webRoot, 'src/app/c/[chatId]/page.tsx'), 'utf8');
  assert.ok(pageFile.includes('ConversationScreen'));
  assert.ok(pageFile.includes("decoded === 'new' ? null : decoded"));
  const routeFile = readFileSync(resolve(webRoot, 'src/app/api/message/route.ts'), 'utf8');
  assert.ok(routeFile.includes('makeMessageRoute'));
  assert.ok(routeFile.includes('requireSession'));
  assert.equal((routeFile.match(/export const (GET|POST)/g) ?? []).length, 2);
  // The same request key is the one deduplication key on turns, queued messages and jobs.
  const libFile = readFileSync(resolve(webRoot, 'src/lib/thread.ts'), 'utf8');
  assert.ok(libFile.includes('findTurnByRequestKey'));
  assert.ok(libFile.includes('findQueuedByRequestKey'));
  assert.ok(libFile.includes('createJob('));
  // No absolute operator path and no client name in the changed files.
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  for (const file of [...SOURCE_FILES, resolve(here, 'thread.test.ts')]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(volumeRoot), `${file} has no volume path`);
    assert.ok(!text.includes(homeRoot), `${file} has no home path`);
  }
});


