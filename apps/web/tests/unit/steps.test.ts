import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SupabaseClient } from '@supabase/supabase-js';

import { FakeElement, installFakeDom } from '../setup/fake-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ThreadSteps } from '../../src/components/steps/ThreadSteps';
import {
  makeEventsHandlers,
  makeSupabaseEventsStore,
  type EventsDeps,
  type EventsStore,
  type StoredEventRow,
} from '../../src/components/steps/events-server';
import {
  DONE_OUTSIDE_LINE,
  EVENTS_ROUTE,
  STEPS_POLL_MS,
  belongsToChat,
  cardEventSchema,
  chatEventsPath,
  createStepsPoller,
  eventIsForChat,
  eventOriginRef,
  fetchChatEvents,
  isDoneOutside,
  mergeEvents,
  parseChatEvent,
  selectSteps,
  stepEventSchema,
  summarizeSteps,
  type CardEvent,
  type ChatEvent,
  type EventsAnswer,
  type PollTimers,
  type StepEvent,
  type StepState,
} from '../../src/lib/steps';
import { SESSION_COOKIE, SESSION_HEADER, encodeSessionCookie, type SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SupabaseDoorStore } from '../../src/lib/doors';
import { findQuestionCardInEvents } from '../../src/components/ask/questions';
import { StoreRefusal, validateSession } from '../../src/lib/store';
import * as eventsRoute from '../../src/app/api/events/route';

const APP = 'https://app.example.test';
const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';

const CHAT_A = 'chat_demo_1';
const CHAT_OTHER = 'chat_other_1';
const CHAT_B = 'chat_demo_2';
const RUN_LINKED = 'run_demo_1';
const RUN_NEW = 'run_new_1';
const RUN_UNLINKED = 'run_unlinked_1';
const RUN_NAMED = 'run_named_1';
const RUN_B = 'run_b_1';
const ORIGIN_A = 'studio:chat_demo_1';
const ORIGIN_OTHER = 'studio:chat_other_1';
const ORIGIN_B = 'studio:chat_demo_2';
const T0 = '2026-12-23T12:00:00Z';

const TOKEN_A = 'standin-session-a';
const TOKEN_B = 'standin-session-b';
const TOKEN_BAD_CLAIMS = 'standin-session-bad-claims';

function origin(ref: string) {
  return { door: 'app' as const, ref };
}

function stepEvent(
  over: Partial<StepEvent> & { event_id: string; run_id: string; step: string; state: StepState; line: string },
): StepEvent {
  const raw: Record<string, unknown> = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'ws_demo_1',
    location_id: 'loc_demo_1',
    occurred_at: T0,
    event_type: 'step',
    origin: origin(ORIGIN_A),
    ...over,
  };
  if (raw.origin === undefined) delete raw.origin;
  return stepEventSchema.parse(raw);
}

function cardEvent(over: Partial<CardEvent> & { event_id: string; run_id: string }): CardEvent {
  const raw: Record<string, unknown> = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'ws_demo_1',
    location_id: 'loc_demo_1',
    occurred_at: T0,
    event_type: 'card',
    card_kind: 'page',
    record: { kind: 'page', id: `${RUN_LINKED}:page_1:A`, revision: 1 },
    title: 'Your page',
    state: 'ready',
    origin: origin(ORIGIN_A),
    ...over,
  };
  if (raw.origin === undefined) delete raw.origin;
  return cardEventSchema.parse(raw);
}

function namedEvent(event_id: string, run_id: string, originRef = ORIGIN_A): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'ws_demo_1',
    location_id: 'loc_demo_1',
    run_id,
    event_id,
    occurred_at: T0,
    event_type: 'mode',
    body: { working_mode: 'do_it_for_me' },
    origin: origin(originRef),
  };
}

function row(seq: number, event: Record<string, unknown>, company_id = COMPANY_A): StoredEventRow {
  return { seq, company_id, event };
}

function asRecord(event: ChatEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Stand-ins. No test reaches a database, a live service or a browser.
// ---------------------------------------------------------------------------

class MemoryEventsStore implements EventsStore {
  readonly chats = new Map<string, { chat_id: string; company_id: string }>();
  readonly links = new Map<string, string[]>();
  readonly rows: StoredEventRow[] = [];
  readonly linkCalls: Array<{ chat_id: string; run_id: string }> = [];
  leak = false;
  listEventsCalls = 0;

  constructor(readonly company: string) {}

  addChat(chat_id: string, company_id = this.company): void {
    this.chats.set(chat_id, { chat_id, company_id });
  }

  addLink(chatId: string, runId: string): void {
    const list = this.links.get(chatId) ?? [];
    if (!list.includes(runId)) list.push(runId);
    this.links.set(chatId, list);
  }

  addEvent(seq: number, event: Record<string, unknown>, company_id = this.company): void {
    this.rows.push(row(seq, event, company_id));
  }

  async getChat(chatId: string): Promise<{ chat_id: string; company_id: string } | null> {
    const chat = this.chats.get(chatId) ?? null;
    if (!chat) return null;
    if (!this.leak && chat.company_id !== this.company) return null;
    return chat;
  }

  async listLinkedRunIds(chatId: string): Promise<string[]> {
    return [...(this.links.get(chatId) ?? [])];
  }

  async linkRun(chatId: string, runId: string): Promise<void> {
    this.linkCalls.push({ chat_id: chatId, run_id: runId });
    this.addLink(chatId, runId);
  }

  async listTurns() {
    return [];
  }

  async listEvents(): Promise<StoredEventRow[]> {
    this.listEventsCalls += 1;
    return this.rows
      .filter((item) => this.leak || item.company_id === this.company)
      .map((item) => ({ ...item, event: JSON.parse(JSON.stringify(item.event)) as Record<string, unknown> }));
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, companyId: string, ownerId: string, role: 'owner' | 'member' = 'owner'): void {
    this.tokens.set(token, {
      company_id: companyId,
      owner_id: ownerId,
      role,
      expires_at: '2026-12-23T13:00:00Z',
      app_on: true,
    });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function seedStoreA(): MemoryEventsStore {
  const store = new MemoryEventsStore(COMPANY_A);
  store.addChat(CHAT_A);
  store.addChat(CHAT_OTHER);
  store.addLink(CHAT_A, RUN_LINKED);
  // Seeded out of stored order on purpose: the route must return stored order (seq).
  store.addEvent(
    5,
    asRecord(
      stepEvent({
        event_id: 'ev_5',
        run_id: RUN_NEW,
        step: 'page.design',
        state: 'now',
        line: 'Designing the page',
        occurred_at: '2026-12-23T12:00:25Z',
      }),
    ),
  );
  store.addEvent(
    1,
    asRecord(
      stepEvent({
        event_id: 'ev_1',
        run_id: RUN_LINKED,
        step: 'campaign.start',
        state: 'now',
        line: 'Starting the campaign',
        occurred_at: '2026-12-23T12:00:10Z',
      }),
    ),
  );
  store.addEvent(
    2,
    asRecord(
      cardEvent({
        event_id: 'ev_2',
        run_id: RUN_LINKED,
        occurred_at: '2026-12-23T12:00:12Z',
        title: 'Your page',
      }),
    ),
  );
  // seq 3 has an earlier occurred_at than seq 2: stored order wins.
  store.addEvent(
    3,
    asRecord(
      stepEvent({
        event_id: 'ev_3',
        run_id: RUN_LINKED,
        step: 'page.words',
        state: 'done',
        line: 'Writing the page',
        occurred_at: '2026-12-23T12:00:11Z',
        origin: undefined,
      }),
    ),
  );
  store.addEvent(
    4,
    asRecord(
      stepEvent({
        event_id: 'ev_4',
        run_id: RUN_LINKED,
        step: 'page.check',
        state: 'done',
        line: 'Checking the page elsewhere',
        origin: origin(ORIGIN_OTHER),
      }),
    ),
  );
  store.addEvent(
    6,
    asRecord(
      stepEvent({
        event_id: 'ev_6',
        run_id: RUN_NEW,
        step: 'page.look',
        state: 'waiting',
        line: 'Looking at the page',
      }),
    ),
  );
  store.addEvent(
    7,
    asRecord(
      stepEvent({
        event_id: 'ev_7',
        run_id: RUN_UNLINKED,
        step: 'ads.write',
        state: 'done',
        line: 'Writing the ad words',
        origin: undefined,
      }),
    ),
  );
  store.addEvent(8, namedEvent('ev_8', RUN_LINKED));
  store.addEvent(
    9,
    asRecord(
      cardEvent({
        event_id: 'ev_9',
        run_id: RUN_NEW,
        card_kind: 'history_list',
        record: { kind: 'page', id: `${RUN_NEW}:page_1:A` },
        title: 'Page history',
        state: 'done',
      }),
    ),
  );
  return store;
}

function seedStoreB(): MemoryEventsStore {
  const store = new MemoryEventsStore(COMPANY_B);
  store.addChat(CHAT_B);
  store.addLink(CHAT_B, RUN_B);
  store.addEvent(
    1,
    asRecord(
      stepEvent({
        event_id: 'evb_1',
        client_id: COMPANY_B,
        run_id: RUN_B,
        step: 'campaign.start',
        state: 'done',
        line: 'Starting the other company campaign',
        origin: origin(ORIGIN_B),
      }),
    ),
    COMPANY_B,
  );
  store.addEvent(
    2,
    asRecord(
      stepEvent({
        event_id: 'evb_2',
        client_id: COMPANY_B,
        run_id: RUN_B,
        step: 'page.words',
        state: 'done',
        line: 'Writing the other company page',
        origin: undefined,
      }),
    ),
    COMPANY_B,
  );
  return store;
}

function makeHarness(options: { storeA?: MemoryEventsStore; storeB?: MemoryEventsStore; deps?: boolean; files?: EventsDeps['files'] } = {}) {
  const storeA = options.storeA ?? seedStoreA();
  const storeB = options.storeB ?? seedStoreB();
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A);
  verifier.register(TOKEN_B, COMPANY_B, USER_B);
  verifier.register(TOKEN_BAD_CLAIMS, 'company-a', 'owner-a');
  const handlers = makeEventsHandlers(() =>
    options.deps === false
      ? null
      : {
          verifier,
          storeFor: (session) => (session.companyId === COMPANY_A ? storeA : storeB),
          files: options.files,
        },
  );
  return { storeA, storeB, verifier, handlers };
}

function makeRequest(
  method: string,
  path: string,
  options: { token?: string; cookie?: string; frame?: boolean } = {},
): Request {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.frame) headers['x-fs-frame'] = '1';
  return new Request(`${APP}${path}`, { method, headers });
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function eventsPath(chatId: string, after?: string): string {
  const params = new URLSearchParams({ chat_id: chatId });
  if (after !== undefined) params.set('after', after);
  return `${EVENTS_ROUTE}?${params.toString()}`;
}

function renderSteps(props: Partial<Parameters<typeof ThreadSteps>[0]>): string {
  return renderToStaticMarkup(
    createElement(ThreadSteps, {
      chat_id: CHAT_A,
      origin_tag: ORIGIN_A,
      turn_id: 'turn_demo_1',
      ...props,
    }),
  );
}

// ---------------------------------------------------------------------------
// F76-A1 — every step shown is a stored step event with this chat's origin or
// an event of a linked campaign marked as done outside this chat; none is
// invented, and their order is the stored order.
// ---------------------------------------------------------------------------

test('F76-A1 route: linked campaign events in stored order; own and outside only; no invented steps', async () => {
  const h = makeHarness();
  let res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_A }));
  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.ok, true);
  assert.equal(body.chat_id, CHAT_A);
  assert.equal(body.origin_tag, ORIGIN_A);
  assert.equal(body.running, false, 'last own step is waiting, not running');
  assert.equal(body.next_after, 'ev_9');

  const events = body.events as ChatEvent[];
  assert.deepEqual(
    events.map((event) => event.event_id),
    ['ev_1', 'ev_2', 'ev_3', 'ev_5', 'ev_6', 'ev_9'],
    'stored order (seq), never time order, only linked campaigns and not another chat origin',
  );
  assert.deepEqual(
    events.map((event) => event.event_type),
    ['step', 'card', 'step', 'step', 'step', 'card'],
    'step and card events alike',
  );

  // None invented: every returned event is a stored event, field for field.
  const storedById = new Map(h.storeA.rows.map((item) => [String(item.event.event_id), item]));
  for (const event of events) {
    const stored = storedById.get(event.event_id);
    assert.ok(stored, `${event.event_id} is stored`);
    assert.equal(stored.company_id, COMPANY_A);
    assert.deepEqual(event, parseChatEvent(stored.event));
  }
  assert.equal(events.some((event) => event.event_id === 'ev_4'), false, 'another chat origin is excluded');
  assert.equal(events.some((event) => event.event_id === 'ev_7'), false, 'unlinked campaign is excluded');
  assert.equal(events.some((event) => event.event_id === 'ev_8'), false, 'named event is not a step or card');

  // Classification: origin tag or no origin (done outside this chat).
  for (const event of events) {
    assert.ok(eventIsForChat(event, ORIGIN_A), `${event.event_id} is own work or done outside`);
    if (event.event_id === 'ev_3') {
      assert.equal(eventOriginRef(event), null);
      assert.equal(isDoneOutside(event), true);
    } else {
      assert.equal(belongsToChat(event, ORIGIN_A), true);
    }
  }

  // Linking: RUN_NEW linked by its first event carrying this chat's origin.
  assert.deepEqual(h.storeA.links.get(CHAT_A), [RUN_LINKED, RUN_NEW]);
  assert.deepEqual(h.storeA.linkCalls, [{ chat_id: CHAT_A, run_id: RUN_NEW }]);
  assert.equal(h.storeA.links.get(CHAT_A)?.includes(RUN_UNLINKED), false);

  // Asking again is the same answer and writes no second link.
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_A }));
  assert.equal(res.status, 200);
  const again = (await readJson(res)).events as ChatEvent[];
  assert.deepEqual(again.map((event) => event.event_id), events.map((event) => event.event_id));
  assert.equal(h.storeA.linkCalls.length, 1, 'a repeated read links nothing twice');

  // Rendered part: own steps in stored order, outside event under its plain
  // line, excluded events never drawn, nothing added.
  const html = renderSteps({ chat_id: CHAT_A, origin_tag: ORIGIN_A, turn_id: 'turn_demo_1', events });
  assert.ok(html.includes('Starting the campaign'));
  assert.ok(html.includes('Designing the page'));
  assert.ok(html.includes('Looking at the page'));
  assert.ok(html.includes(DONE_OUTSIDE_LINE));
  assert.ok(html.includes('Writing the page'), 'the no-origin stored step is shown under the plain line');
  assert.ok(html.includes('data-outside-chat="true"'));
  assert.equal(html.includes('Checking the page elsewhere'), false, 'another chat origin is not shown');
  assert.equal(html.includes('Writing the ad words'), false, 'unlinked campaign work is not shown');
  const atStart = html.indexOf('Starting the campaign');
  const atDesign = html.indexOf('Designing the page');
  const atLook = html.indexOf('Looking at the page');
  assert.ok(atStart >= 0 && atDesign > atStart && atLook > atDesign, 'stored order is kept');
});

test('F76-A1 linking: the first event carrying this chat origin links its campaign, even a named event', async () => {
  const store = new MemoryEventsStore(COMPANY_A);
  store.addChat(CHAT_A);
  store.addEvent(1, namedEvent('ev_named_1', RUN_NAMED));
  const h = makeHarness({ storeA: store });

  let res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_A }));
  assert.equal(res.status, 200);
  let body = await readJson(res);
  assert.deepEqual(body.events, [], 'a named event is not returned as a step or card');
  assert.deepEqual(store.linkCalls, [{ chat_id: CHAT_A, run_id: RUN_NAMED }]);
  assert.deepEqual(store.links.get(CHAT_A), [RUN_NAMED]);

  store.addEvent(
    2,
    asRecord(
      stepEvent({
        event_id: 'ev_step_1',
        run_id: RUN_NAMED,
        step: 'page.words',
        state: 'done',
        line: 'Writing the page after linking',
      }),
    ),
  );
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual((body.events as ChatEvent[]).map((event) => event.event_id), ['ev_step_1']);
});

test('F76-A1/A2 component: no events invents nothing; outside work is shown but never counted', () => {
  const empty = renderSteps({ events: [] });
  assert.ok(empty.includes('data-empty="true"'));
  assert.equal(empty.includes('Working'), false);
  assert.equal(empty.includes('Done in'), false);

  const events: ChatEvent[] = [
    ...Array.from({ length: 5 }, (_, index) =>
      stepEvent({
        event_id: `step_${index + 1}`,
        run_id: RUN_LINKED,
        step: 'page.words',
        state: 'done',
        line: `Finished step ${index + 1}`,
      }),
    ),
    stepEvent({
      event_id: 'step_6',
      run_id: RUN_LINKED,
      step: 'page.look',
      state: 'now',
      line: 'Looking at the page',
    }),
    stepEvent({
      event_id: 'outside_1',
      run_id: RUN_LINKED,
      step: 'page.install',
      state: 'done',
      line: 'Installed from chat',
      origin: undefined,
    }),
    stepEvent({
      event_id: 'other_1',
      run_id: RUN_LINKED,
      step: 'page.check',
      state: 'done',
      line: 'Other chat work',
      origin: origin(ORIGIN_OTHER),
    }),
  ];
  const summary = summarizeSteps(events, ORIGIN_A);
  assert.equal(summary.count, 6);
  assert.equal(summary.outside.length, 1);
  const html = renderSteps({ events });
  assert.ok(html.includes('Working, step 6'));
  assert.ok(html.includes(DONE_OUTSIDE_LINE));
  assert.ok(html.includes('Installed from chat'));
  assert.equal(html.includes('Other chat work'), false);
  assert.equal((html.match(/data-step-event-id=/g) ?? []).length, 7, '6 own steps plus 1 outside event, no invented step');
});

// ---------------------------------------------------------------------------
// F76-A2 — the count while working equals the number of step events of the
// turn, and the finished line equals the final count.
// ---------------------------------------------------------------------------

function stepsOfCount(count: number, lastState: StepState, extra: Partial<StepEvent> = {}): ChatEvent[] {
  return Array.from({ length: count }, (_, index) => {
    const last = index === count - 1;
    return stepEvent({
      event_id: `step_${index + 1}`,
      run_id: RUN_LINKED,
      step: 'page.words',
      state: last ? lastState : 'done',
      line: `Stored step number ${index + 1}`,
      occurred_at: `2026-12-23T12:00:${String(index % 60).padStart(2, '0')}Z`,
      ...(last ? extra : {}),
    });
  });
}

test('F76-A2 count: working line equals the number of step events of the turn; finished line equals the final count', () => {
  const working = stepsOfCount(24, 'now');
  const whileWorking = summarizeSteps(working, ORIGIN_A);
  assert.equal(whileWorking.count, 24);
  assert.equal(whileWorking.working, true);
  assert.equal(whileWorking.headline, 'Working, step 24');
  assert.equal(whileWorking.finishedLine, null);
  const workingHtml = renderSteps({ events: working });
  assert.ok(workingHtml.includes('Working, step 24'));
  assert.ok(workingHtml.includes('data-step-count="24"'));
  assert.ok(workingHtml.includes('Stored step number 24'));
  assert.equal(workingHtml.includes('Done in 24 steps'), false);

  const done = stepsOfCount(24, 'done');
  const finished = summarizeSteps(done, ORIGIN_A);
  assert.equal(finished.count, 24);
  assert.equal(finished.working, false);
  assert.equal(finished.finishedLine, 'Done in 24 steps');
  assert.equal(finished.headline, 'Done in 24 steps');
  const doneHtml = renderSteps({ events: done });
  assert.ok(doneHtml.includes('Done in 24 steps'));
  assert.ok(doneHtml.includes('data-step-count="24"'));
  assert.equal(doneHtml.includes('Working, step'), false);
  assert.equal((doneHtml.match(/data-step-event-id=/g) ?? []).length, 24, 'the finished line opens the same 24 stored steps');

  // The exact S5 wording for a running turn at step 6.
  const six = summarizeSteps(stepsOfCount(6, 'now'), ORIGIN_A);
  assert.equal(six.headline, 'Working, step 6');
  assert.equal(renderSteps({ events: stepsOfCount(6, 'now') }).includes('Working, step 6'), true);

  // Outside work never changes the count.
  const withOutside = [
    ...working,
    stepEvent({
      event_id: 'outside_count',
      run_id: RUN_LINKED,
      step: 'page.install',
      state: 'done',
      line: 'Done in chat',
      origin: undefined,
    }),
  ];
  const counted = summarizeSteps(withOutside, ORIGIN_A);
  assert.equal(counted.count, 24, 'outside step events are not steps of this turn');
  assert.equal(counted.outside.length, 1);

  // When events carry turn_id, the turn scope picks the right count.
  const turnOne = [
    stepEvent({ event_id: 't1', run_id: RUN_LINKED, step: 'page.words', state: 'now', line: 'Turn one step', turn_id: 'turn_1' }),
    stepEvent({ event_id: 't2', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Turn two step', turn_id: 'turn_2' }),
  ];
  const scoped = summarizeSteps(turnOne, ORIGIN_A, 'turn_2');
  assert.equal(scoped.count, 1);
  assert.equal(scoped.mine[0].event_id, 't2');
  assert.equal(summarizeSteps(turnOne, ORIGIN_A, 'turn_3').count, 0, 'a new turn starts at zero');
});

// ---------------------------------------------------------------------------
// F76-A3 — asking with after returns only later events; the screen stops
// asking when no step is running and starts again when the owner sends a message.
// ---------------------------------------------------------------------------

test('F76-A3 after: only later events are returned, in stored order, with running read from the whole turn', async () => {
  const h = makeHarness();
  let res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_2'), { token: TOKEN_A }));
  assert.equal(res.status, 200);
  let body = await readJson(res);
  assert.deepEqual((body.events as ChatEvent[]).map((event) => event.event_id), ['ev_3', 'ev_5', 'ev_6', 'ev_9']);
  assert.equal(body.next_after, 'ev_9');
  assert.equal(body.running, false);

  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_3'), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual((body.events as ChatEvent[]).map((event) => event.event_id), ['ev_5', 'ev_6', 'ev_9']);

  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_9'), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual(body.events, []);
  assert.equal(body.next_after, 'ev_9', 'no new events leaves the point where it was');
  assert.equal(body.running, false);

  // Unknown anchor: like phase one's read route, the whole stored list comes back.
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_unknown'), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual(
    (body.events as ChatEvent[]).map((event) => event.event_id),
    ['ev_1', 'ev_2', 'ev_3', 'ev_5', 'ev_6', 'ev_9'],
  );

  // A new stored step after the point: asking again returns only it, and
  // running is true even when the slice is empty (the screen keeps asking).
  h.storeA.addEvent(
    10,
    asRecord(
      stepEvent({
        event_id: 'ev_10',
        run_id: RUN_LINKED,
        step: 'page.install',
        state: 'now',
        line: 'Putting the page into Convert & Flow',
      }),
    ),
  );
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_9'), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual((body.events as ChatEvent[]).map((event) => event.event_id), ['ev_10']);
  assert.equal(body.running, true);
  assert.equal(body.next_after, 'ev_10');

  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_10'), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual(body.events, []);
  assert.equal(body.running, true, 'still running even though nothing new arrived yet');

  h.storeA.addEvent(
    11,
    asRecord(
      stepEvent({
        event_id: 'ev_11',
        run_id: RUN_LINKED,
        step: 'page.install',
        state: 'done',
        line: 'Put the page into Convert & Flow',
      }),
    ),
  );
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'ev_10'), { token: TOKEN_A }));
  body = await readJson(res);
  assert.deepEqual((body.events as ChatEvent[]).map((event) => event.event_id), ['ev_11']);
  assert.equal(body.running, false, 'no step is running now');
  assert.equal(body.next_after, 'ev_11');
});

function makeFakeTimers(): {
  timers: PollTimers;
  pending: Map<number, () => void>;
  runNext: () => void;
} {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const timers: PollTimers = {
    setTimeout: (callback) => {
      const id = nextId++;
      pending.set(id, callback);
      return id;
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    pending,
    runNext: () => {
      const first = pending.entries().next().value;
      if (!first) throw new Error('no timer scheduled');
      pending.delete(first[0]);
      first[1]();
    },
  };
}

async function flushTimers(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('F76-A3 poller: asks again while a step is running, stops when none is, restarts when the owner sends a message', async () => {
  const clock = makeFakeTimers();
  const calls: Array<{ chat_id: string; after?: string | null }> = [];
  const answers: EventsAnswer[] = [
    {
      ok: true,
      chat_id: CHAT_A,
      origin_tag: ORIGIN_A,
      events: [stepEvent({ event_id: 'ev_1', run_id: RUN_LINKED, step: 'campaign.start', state: 'now', line: 'Starting' })],
      next_after: 'ev_1',
      running: true,
    },
    {
      ok: true,
      chat_id: CHAT_A,
      origin_tag: ORIGIN_A,
      events: [stepEvent({ event_id: 'ev_2', run_id: RUN_LINKED, step: 'campaign.start', state: 'done', line: 'Started' })],
      next_after: 'ev_2',
      running: false,
    },
    {
      ok: true,
      chat_id: CHAT_A,
      origin_tag: ORIGIN_A,
      events: [stepEvent({ event_id: 'ev_3', run_id: RUN_LINKED, step: 'page.words', state: 'now', line: 'Writing' })],
      next_after: 'ev_3',
      running: true,
    },
  ];
  const seen: EventsAnswer[] = [];
  const poller = createStepsPoller({
    chat_id: CHAT_A,
    after: 'ev_0',
    poll_ms: 25,
    timers: clock.timers,
    fetchEvents: async (query) => {
      calls.push({ ...query });
      const next = answers.shift();
      if (!next) throw new Error('unexpected poll');
      return next;
    },
    onAnswer: (answer) => seen.push(answer),
  });

  assert.equal(STEPS_POLL_MS, 3000);
  const first = await poller.start();
  assert.equal(first?.next_after, 'ev_1');
  assert.deepEqual(calls, [{ chat_id: CHAT_A, after: 'ev_0' }]);
  assert.equal(poller.isPolling(), true);
  assert.equal(poller.after(), 'ev_1');
  assert.equal(clock.pending.size, 1, 'a timer is set while a step is running');

  clock.runNext();
  await flushTimers();
  assert.deepEqual(calls, [
    { chat_id: CHAT_A, after: 'ev_0' },
    { chat_id: CHAT_A, after: 'ev_1' },
  ]);
  assert.equal(poller.isPolling(), false);
  assert.equal(poller.after(), 'ev_2');
  assert.equal(clock.pending.size, 0, 'no timer is set when no step is running');
  assert.equal(seen.length, 2);

  // The owner sends a message: asking starts again at once, and the next
  // running answer sets the next timer.
  await poller.restart();
  assert.deepEqual(calls, [
    { chat_id: CHAT_A, after: 'ev_0' },
    { chat_id: CHAT_A, after: 'ev_1' },
    { chat_id: CHAT_A, after: 'ev_2' },
  ]);
  assert.equal(poller.isPolling(), true);
  assert.equal(clock.pending.size, 1);

  poller.stop();
  assert.equal(poller.isPolling(), false);
  assert.equal(clock.pending.size, 0, 'closing the part clears its timer');

  // An error stops asking and reports it, never looping.
  const errorClock = makeFakeTimers();
  const errors: unknown[] = [];
  const failing = createStepsPoller({
    chat_id: CHAT_A,
    timers: errorClock.timers,
    fetchEvents: async () => {
      throw new Error('offline');
    },
    onError: (error) => errors.push(error),
  });
  assert.equal(await failing.start(), null);
  assert.equal(failing.isPolling(), false);
  assert.equal(errorClock.pending.size, 0);
  assert.equal(errors.length, 1);

  // Timer that fires while an answer is still in flight is guarded; a stop
  // makes a late answer do nothing.
  let release!: (answer: EventsAnswer) => void;
  const lateOnAnswer: EventsAnswer[] = [];
  const late = createStepsPoller({
    chat_id: CHAT_A,
    timers: makeFakeTimers().timers,
    fetchEvents: () =>
      new Promise<EventsAnswer>((resolve) => {
        release = resolve;
      }),
    onAnswer: (answer) => lateOnAnswer.push(answer),
  });
  const pendingLate = late.start();
  late.stop();
  release({
    ok: true,
    chat_id: CHAT_A,
    origin_tag: ORIGIN_A,
    events: [stepEvent({ event_id: 'ev_late', run_id: RUN_LINKED, step: 'campaign.start', state: 'now', line: 'Late' })],
    next_after: 'ev_late',
    running: true,
  });
  assert.equal(await pendingLate, null);
  assert.equal(lateOnAnswer.length, 0);
});

test('F76-A3 client call: sends chat_id and after; reads events, point and running', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const sample = stepEvent({ event_id: 'ev_1', run_id: RUN_LINKED, step: 'campaign.start', state: 'now', line: 'Starting' });
  let status = 200;
  let answer: unknown = {
    ok: true,
    chat_id: CHAT_A,
    origin_tag: ORIGIN_A,
    events: [sample],
    next_after: 'ev_1',
    running: true,
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    assert.equal(chatEventsPath(CHAT_A, 'ev_0'), `${EVENTS_ROUTE}?chat_id=${CHAT_A}&after=ev_0`);
    const fetched = await fetchChatEvents({ chat_id: CHAT_A, after: 'ev_0' });
    assert.equal(calls[0].url, `${EVENTS_ROUTE}?chat_id=${CHAT_A}&after=ev_0`);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');
    assert.equal(fetched.events.length, 1);
    assert.equal(fetched.events[0].event_id, 'ev_1');
    assert.equal(fetched.next_after, 'ev_1');
    assert.equal(fetched.running, true);

    // mergeEvents never shows the same event twice.
    const merged = mergeEvents(fetched.events, fetched.events);
    assert.equal(merged.length, 1);

    status = 404;
    answer = { ok: false, refusal: 'chat_not_found', message: 'That chat is not in this company.' };
    await assert.rejects(fetchChatEvents({ chat_id: CHAT_B }), /That chat is not in this company\./);
    assert.equal(calls[1].url, `${EVENTS_ROUTE}?chat_id=${CHAT_B}`);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------------------------------------------------------------------------
// F76-A4 — a failed step shows its reason in words, state is never shown by
// colour or motion alone, and the animated mark stops for reduced motion.
// ---------------------------------------------------------------------------

test('F76-A4 failed step: reason in words; every state has words; reduced motion stops the animated mark', () => {
  const failedReason = 'The page check failed: the form has no way forward.';
  const events: ChatEvent[] = [
    stepEvent({ event_id: 's1', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Writing the page' }),
    stepEvent({ event_id: 's2', run_id: RUN_LINKED, step: 'page.check', state: 'done', line: 'Measuring the page' }),
    stepEvent({ event_id: 's3', run_id: RUN_LINKED, step: 'page.look', state: 'failed', line: failedReason }),
    stepEvent({ event_id: 's4', run_id: RUN_LINKED, step: 'page.install', state: 'done', line: 'Installed from chat', origin: undefined }),
  ];
  const summary = summarizeSteps(events, ORIGIN_A);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].line, failedReason);
  assert.equal(summary.count, 3, 'finished count includes the failed step, not the outside one');
  assert.equal(summary.finishedLine, 'Done in 3 steps');

  const html = renderSteps({ events });
  assert.ok(html.includes(`Failed: ${failedReason}`), 'the failed step says Failed and gives its reason in words');
  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes('>Failed<'), 'the word Failed is shown, not colour alone');
  assert.ok(html.includes(failedReason));
  assert.ok(html.includes('Done in 3 steps'));
  assert.ok(html.includes('class="fs-steps-done" open=""'), 'the list opens by itself when a step failed');

  // State words for every state and the current step marked in words, not by
  // colour or motion alone.
  const workingHtml = renderSteps({
    events: [
      stepEvent({ event_id: 'w1', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Writing the page' }),
      stepEvent({ event_id: 'w2', run_id: RUN_LINKED, step: 'page.look', state: 'now', line: 'Looking at the page' }),
    ],
  });
  assert.ok(workingHtml.includes('Working, step 2'));
  assert.ok(workingHtml.includes('aria-current="step"'));
  assert.ok(workingHtml.includes('>Now<'));
  assert.ok(workingHtml.includes('current step'));
  assert.ok(workingHtml.includes('>Done<'));
  assert.ok(workingHtml.includes('aria-live="polite"'));

  const waitingHtml = renderSteps({
    events: [stepEvent({ event_id: 'wait1', run_id: RUN_LINKED, step: 'page.approve', state: 'waiting', line: 'Asking for a yes on the page' })],
  });
  assert.ok(waitingHtml.includes('Waiting at step 1'));
  assert.ok(waitingHtml.includes('>Waiting<'));

  // Animated mark: our own small mark, hidden from screen readers, animated
  // only when motion is welcome; reduced motion removes the animation.
  assert.ok(workingHtml.includes('class="fs-steps-mark"'));
  assert.ok(workingHtml.includes('aria-hidden="true"'));
  assert.ok(workingHtml.includes('data-motion="animated"'));
  assert.ok(workingHtml.includes('@keyframes fs-steps-pulse'));
  assert.ok(workingHtml.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(workingHtml.includes('.fs-steps-mark { animation: none; }'));
});

// ---------------------------------------------------------------------------
// F76-A5 — the events route refuses a caller who is not signed in and a chat
// of another company.
// ---------------------------------------------------------------------------

test('F76-A5 route: refuses an unsigned caller, an invalid session, and a chat of another company; writes nothing there', async () => {
  const h = makeHarness();
  const storeABefore = JSON.stringify(h.storeA.rows);
  const storeBBefore = JSON.stringify(h.storeB.rows);

  let res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A)));
  assert.equal(res.status, 401);
  let body = await readJson(res);
  assert.equal(body.ok, false);
  assert.equal(body.refusal, 'no_session');
  assert.equal(res.headers.get('set-cookie'), null);
  for (const key of ['events', 'chat_id', 'origin_tag', 'company_id', 'chats']) {
    assert.equal(key in body, false, `unsigned answer carries no ${key}`);
  }

  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: 'not-a-real-token' }));
  assert.equal(res.status, 401);
  body = await readJson(res);
  assert.equal(body.refusal, 'invalid_session');
  assert.equal('events' in body, false);
  assert.equal(res.headers.get('set-cookie'), null);

  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_BAD_CLAIMS }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'invalid_session');

  // Missing settings: unsigned still 401 (before settings are read), signed-in 503.
  const noDeps = makeHarness({ deps: false });
  res = await noDeps.handlers.get(makeRequest('GET', eventsPath(CHAT_A)));
  assert.equal(res.status, 401);
  res = await noDeps.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_A }));
  assert.equal(res.status, 503);
  body = await readJson(res);
  assert.equal(body.refusal, 'events_unavailable');
  assert.equal('events' in body, false);

  // Another company's chat is not found: no events, no link, no data.
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_B), { token: TOKEN_A }));
  assert.equal(res.status, 404);
  body = await readJson(res);
  assert.equal(body.refusal, 'chat_not_found');
  assert.equal('events' in body, false);
  assert.equal('chat_id' in body, false);
  assert.equal(JSON.stringify(body).includes(COMPANY_B), false);
  assert.equal(JSON.stringify(body).includes('evb_1'), false);

  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_B }));
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).refusal, 'chat_not_found');
  assert.equal(h.storeA.linkCalls.length, 0, 'another company request linked no campaign');
  assert.equal(JSON.stringify(h.storeA.rows), storeABefore);
  assert.equal(JSON.stringify(h.storeB.rows), storeBBefore);

  // Company B reads its own chat and only its own events.
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_B), { token: TOKEN_B }));
  assert.equal(res.status, 200);
  body = await readJson(res);
  assert.deepEqual((body.events as ChatEvent[]).map((event) => event.event_id), ['evb_1', 'evb_2']);
  assert.equal(JSON.stringify(body).includes('ev_1'), false);
  assert.equal(JSON.stringify(body).includes(COMPANY_A), false);

  // Bad query parameters are refused before any store call.
  const store = new MemoryEventsStore(COMPANY_A);
  store.addChat(CHAT_A);
  const queryHarness = makeHarness({ storeA: store });
  res = await queryHarness.handlers.get(makeRequest('GET', EVENTS_ROUTE, { token: TOKEN_A }));
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).refusal, 'bad_request');
  res = await queryHarness.handlers.get(makeRequest('GET', eventsPath('..%2Fetc'), { token: TOKEN_A }));
  assert.equal(res.status, 400);
  res = await queryHarness.handlers.get(makeRequest('GET', eventsPath(CHAT_A, 'not a valid id'), { token: TOKEN_A }));
  assert.equal(res.status, 400);
  assert.equal(store.listEventsCalls, 0);
  assert.equal(store.linkCalls.length, 0);

  res = await queryHarness.handlers.get(makeRequest('GET', eventsPath('chat_missing'), { token: TOKEN_A }));
  assert.equal(res.status, 404);
  assert.equal(store.listEventsCalls, 0);

  // The top page signs in with one first-party cookie; framed reads use the
  // header. Both are accepted, and the route sets no cookie.
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { cookie }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { cookie: `${SESSION_COOKIE}=garbage` }));
  assert.equal(res.status, 401);
});

test('A1: the events route never reads a cookie on a framed request', async () => {
  const h = makeHarness();
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  const res = await h.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { cookie, frame: true }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'no_session');
  assert.equal(h.storeA.listEventsCalls, 0);
});

test('F76-A5 route: a store handing back another company chat or event is refused and leaks nothing', async () => {
  // A store that leaks a chat of another company even after the company filter:
  // the handler's own company check refuses it before reading any event.
  const rogueChat = new MemoryEventsStore(COMPANY_A);
  rogueChat.addChat(CHAT_B, COMPANY_B);
  rogueChat.addEvent(1, namedEvent('ev_b_leak', RUN_B, ORIGIN_A));
  rogueChat.leak = true;
  const chatHarness = makeHarness({ storeA: rogueChat });
  let res = await chatHarness.handlers.get(makeRequest('GET', eventsPath(CHAT_B), { token: TOKEN_A }));
  assert.equal(res.status, 404);
  let body = await readJson(res);
  assert.equal(body.refusal, 'chat_not_found');
  assert.equal('events' in body, false);
  assert.equal(rogueChat.listEventsCalls, 0, 'no event is read for another company chat');
  assert.equal(rogueChat.linkCalls.length, 0, 'nothing is linked for another company chat');

  // A store that hands back an event row of another company: the handler
  // refuses the whole answer instead of returning any of it.
  const rogueEvents = new MemoryEventsStore(COMPANY_A);
  rogueEvents.addChat(CHAT_A);
  rogueEvents.addEvent(1, namedEvent('ev_a_ok', RUN_LINKED));
  rogueEvents.addEvent(2, namedEvent('ev_b_rogue', RUN_B), COMPANY_B);
  rogueEvents.leak = true;
  const eventHarness = makeHarness({ storeA: rogueEvents });
  res = await eventHarness.handlers.get(makeRequest('GET', eventsPath(CHAT_A), { token: TOKEN_A }));
  assert.equal(res.status, 500);
  body = await readJson(res);
  assert.equal(body.refusal, 'events_unavailable');
  assert.equal('events' in body, false);
  assert.equal(JSON.stringify(body).includes('ev_b_rogue'), false);
  assert.equal(JSON.stringify(body).includes(COMPANY_B), false);
});

test('F76-A5 route file: the exported GET refuses an anonymous caller and only GET is exposed', async () => {
  assert.equal(typeof eventsRoute.GET, 'function');
  assert.equal('POST' in eventsRoute, false);
  assert.equal('PATCH' in eventsRoute, false);
  assert.equal('DELETE' in eventsRoute, false);

  const res = await eventsRoute.GET(new Request(`${APP}${eventsPath(CHAT_A)}`, { method: 'GET' }));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  const body = await readJson(res);
  assert.equal(body.refusal, 'no_session');
  assert.equal('events' in body, false);
  assert.equal('chat_id' in body, false);
});

// ---------------------------------------------------------------------------
// The database store: the company comes from the verified session, every
// query carries it, and rows of another company are refused.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Call = { table: string; op: string; filters: Array<{ col: string; val: unknown }>; payload: Row | null };
type QueryResult = { data: unknown; error: { message: string; code?: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { chats: [], chat_campaign_links: [], events: [] };
  calls: Call[] = [];
  dropCompanyFilter = false;
  insertError: { message: string; code?: string } | null = null;
  readError: { message: string; code?: string } | null = null;

  seed(table: string, row: Row): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push({ ...row });
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  schema(name: string) {
    assert.equal(name, 'ufa', "engine tables are read in the engine's schema");
    return this;
  }

  from(table: string) {
    return new FakeTable(this, table);
  }
}

class FakeTable {
  constructor(private db: FakeSupabase, private table: string) {}

  select(): FakeQuery {
    return new FakeQuery(this.db, this.table, 'select');
  }

  insert(values: Row): Promise<QueryResult> {
    this.db.calls.push({
      table: this.table,
      op: 'insert',
      filters: [],
      payload: { ...values },
    });
    if (this.db.insertError) return Promise.resolve({ data: null, error: this.db.insertError });
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    rows.push({ ...values });
    return Promise.resolve({ data: null, error: null });
  }
}

class FakeQuery implements PromiseLike<QueryResult> {
  private filters: Array<{ col: string; val: unknown }> = [];
  private orderBy: { col: string; ascending: boolean } | null = null;
  private window: [number, number] = [0, 1000]; // Supabase answers at most 1,000 rows a read

  constructor(private db: FakeSupabase, private table: string, private op: string) {}

  eq(col: string, val: unknown): this {
    this.filters.push({ col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orderBy = { col, ascending: opts?.ascending !== false };
    return this;
  }

  range(from: number, to: number): this {
    this.window = [from, Math.min(to + 1, from + 1000)];
    return this;
  }

  maybeSingle(): Promise<QueryResult> {
    return Promise.resolve(this.run('maybeSingle'));
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.run('list')).then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (this.db.dropCompanyFilter && (filter.col === 'company_id' || filter.col === 'client_id')) return true;
      return row[filter.col] === filter.val;
    });
  }

  private run(mode: 'list' | 'maybeSingle'): QueryResult {
    this.db.calls.push({
      table: this.table,
      op: this.op,
      filters: this.filters.map((filter) => ({ ...filter })),
      payload: null,
    });
    if (this.db.readError) return { data: null, error: this.db.readError };
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    const selected = rows.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    if (this.orderBy) {
      const { col, ascending } = this.orderBy;
      selected.sort((a, b) => {
        const left = a[col] as string | number;
        const right = b[col] as string | number;
        const cmp = left < right ? -1 : left > right ? 1 : 0;
        return ascending ? cmp : -cmp;
      });
    }
    if (mode === 'list') return { data: selected.slice(...this.window), error: null };
    if (selected.length === 0) return { data: null, error: null };
    if (selected.length > 1) return { data: null, error: { message: 'more than one row' } };
    return { data: selected[0], error: null };
  }
}

const CHAT_ROW_A = '10000009-1111-4000-8000-000000000001';
const CHAT_ROW_B = '10000009-2222-4000-8000-000000000002';

test('F76 store and the door read every event of a company with more than 1,000', async () => {
  for (const count of [1000, 2001]) {
    const db = new FakeSupabase();
    for (let seq = 1; seq <= count; seq += 1) {
      db.seed('events', { client_id: COMPANY_A, event_id: `ev_${seq}`, run_id: RUN_LINKED, seq, text: JSON.stringify(namedEvent(`ev_${seq}`, RUN_LINKED)) });
      if (seq % 500 === 0) db.seed('events', { client_id: COMPANY_B, event_id: `ev_b_${seq}`, run_id: RUN_B, seq, text: '{}' });
    }
    const client = db as unknown as SupabaseClient;
    const session = validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'owner' });
    const steps = await makeSupabaseEventsStore(client, session).listEvents();
    const door = await new SupabaseDoorStore(client).listEvents(COMPANY_A);
    const wanted = Array.from({ length: count }, (_, index) => index + 1);
    assert.deepEqual(steps.map((event) => event.seq), wanted);
    assert.deepEqual(door.map((event) => event.seq), wanted);
  }
});

test('ANSWERS: the question the engine stores as a named event reaches the question card, in its own chat only', async () => {
  const db = new FakeSupabase();
  const choices = [{ label: 'Morning', suggested: false }, { label: 'Evening', suggested: true }];
  const question = (eventId: string, chatId: string, questionId: string) => ({
    client_id: COMPANY_A, event_id: eventId, run_id: RUN_LINKED, occurred_at: T0, event_type: 'question', origin: origin(`studio:${chatId}`),
    body: {
      chat_id: chatId, turn_id: 'turn_1', created_at: T0, kind: 'card', card_kind: 'question', title: 'A question for you',
      record: { kind: 'question', id: questionId }, state: 'waiting_on_owner', content: { text: 'Which class?', choices: ['Morning', 'Evening'] },
      payload: { question_id: questionId, questions: [{ question_id: questionId, prompt: 'Which class?', why: null, choices, suggested_index: 1, allow_custom: true, custom_label: null }] },
      pictures: [], next_actions: [],
    },
  });
  db.seed('chats', { id: CHAT_ROW_A, company_id: COMPANY_A, title: 'Own chat' });
  for (const [index, event] of [question('card:question:1', CHAT_ROW_A, 'q_1'), question('card:question:2', CHAT_ROW_B, 'q_2')].entries()) {
    db.seed('events', { client_id: COMPANY_A, event_id: event.event_id, run_id: RUN_LINKED, kind: 'named_event', seq: index + 1, text: JSON.stringify(event) });
  }
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A);
  const { get } = makeEventsHandlers(() => ({ verifier, storeFor: (session) => makeSupabaseEventsStore(db as unknown as SupabaseClient, session) }));
  const answer = await get(new Request(`${APP}${EVENTS_ROUTE}?chat_id=${CHAT_ROW_A}`, { headers: { [SESSION_HEADER]: TOKEN_A } }));
  assert.equal(answer.status, 200);
  const events: unknown = await answer.json();
  const card = findQuestionCardInEvents(events, 'q_1');
  assert.equal(card?.questions[0].prompt, 'Which class?');
  assert.deepEqual(card?.questions[0].choices.map((choice) => choice.label), ['Morning', 'Evening']);
  assert.equal(findQuestionCardInEvents(events, 'q_2'), null, "another chat's question stays out");
});

test("F76-A2: the engine's own steps, which name no turn, count only in the owner turn they were made during", async () => {
  const db = new FakeSupabase();
  db.seed('chats', { id: CHAT_ROW_A, company_id: COMPANY_A, title: 'Own chat' });
  // The first turn is stored within the second the engine stamps on its step.
  const turns = [
    ['turn_1', 'owner', '2026-12-23T12:00:00.900Z'],
    ['turn_1_answer', 'agent', '2026-12-23T12:00:20Z'],
    ['turn_2', 'owner', '2026-12-23T12:05:00Z'],
  ];
  turns.forEach(([id, role, created_at], index) =>
    db.seed('turns', { id, company_id: COMPANY_A, chat_id: CHAT_ROW_A, seq: index + 1, role, text: 'Words', created_at }));
  const made: Array<[string, string, StepState]> = [
    ['s1', '2026-12-23T12:00:00Z', 'now'],
    ['s2', '2026-12-23T12:00:30Z', 'done'],
    ['s3', '2026-12-23T12:05:01Z', 'now'],
  ];
  made.forEach(([event_id, occurred_at, state], index) => {
    const step = stepEvent({ event_id, run_id: RUN_LINKED, occurred_at, state, step: 'page.words', line: `Line ${event_id}`, origin: origin(`studio:${CHAT_ROW_A}`) });
    assert.equal('turn_id' in step, false, "the engine's step contract has no turn");
    db.seed('events', { client_id: COMPANY_A, event_id, run_id: RUN_LINKED, kind: 'step_event', seq: index + 1, text: JSON.stringify(step) });
  });
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A);
  const { get } = makeEventsHandlers(() => ({ verifier, storeFor: (session) => makeSupabaseEventsStore(db as unknown as SupabaseClient, session) }));
  const fetchRoute = ((path: string) => get(new Request(`${APP}${path}`, { headers: { [SESSION_HEADER]: TOKEN_A } }))) as typeof fetch;
  const { events } = await fetchChatEvents({ chat_id: CHAT_ROW_A }, fetchRoute);
  const first = summarizeSteps(events, `studio:${CHAT_ROW_A}`, 'turn_1');
  const second = summarizeSteps(events, `studio:${CHAT_ROW_A}`, 'turn_2');
  assert.deepEqual([first.headline, first.mine.map((step) => step.event_id)], ['Done in 2 steps', ['s1', 's2']]);
  assert.deepEqual([second.headline, second.mine.map((step) => step.event_id)], ['Working, step 1', ['s3']]);
});

test('F76 store: company from the verified session, filters on every query, rogue rows refused', async () => {
  const db = new FakeSupabase();
  const stored = asRecord(
    stepEvent({
      event_id: 'ev_store_1',
      client_id: COMPANY_A,
      run_id: RUN_LINKED,
      step: 'campaign.start',
      state: 'done',
      line: 'Starting the campaign',
    }),
  );
  db.seed('chats', { id: CHAT_ROW_A, company_id: COMPANY_A, title: 'Own chat' });
  db.seed('chats', { id: CHAT_ROW_B, company_id: COMPANY_B, title: 'Foreign chat' });
  db.seed('chat_campaign_links', {
    id: '20000009-1111-4000-8000-000000000001',
    company_id: COMPANY_A,
    chat_id: CHAT_ROW_A,
    run_id: RUN_LINKED,
    linked_at: '2026-12-23T11:35:00Z',
  });
  db.seed('chat_campaign_links', {
    id: '20000009-2222-4000-8000-000000000002',
    company_id: COMPANY_B,
    chat_id: CHAT_ROW_B,
    run_id: RUN_B,
    linked_at: '2026-12-23T11:36:00Z',
  });
  db.seed('events', {
    id: '30000009-1111-4000-8000-000000000001',
    client_id: COMPANY_A,
    event_id: 'ev_store_1',
    run_id: RUN_LINKED,
    kind: 'step_event',
    seq: 1,
    text: JSON.stringify(stored),
  });
  db.seed('events', {
    id: '30000009-2222-4000-8000-000000000002',
    client_id: COMPANY_B,
    event_id: 'ev_store_b',
    run_id: RUN_B,
    kind: 'step_event',
    seq: 1,
    text: JSON.stringify(namedEvent('ev_store_b', RUN_B, ORIGIN_B)),
  });

  const session = validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'owner' });
  const store = makeSupabaseEventsStore(db as unknown as SupabaseClient, session);

  assert.deepEqual(await store.getChat(CHAT_ROW_A), { chat_id: CHAT_ROW_A, company_id: COMPANY_A });
  assert.equal(await store.getChat(CHAT_ROW_B), null, 'another company chat is not found');
  assert.equal(await store.getChat('not-a-uuid'), null);
  assert.deepEqual(await store.listLinkedRunIds(CHAT_ROW_A), [RUN_LINKED]);
  const listed = await store.listEvents();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].seq, 1);
  assert.equal(listed[0].company_id, COMPANY_A);
  assert.equal(listed[0].event.event_id, 'ev_store_1');
  assert.equal(listed[0].event.run_id, RUN_LINKED);

  await store.linkRun(CHAT_ROW_A, RUN_NEW);
  const inserts = db.calls.filter((call) => call.op === 'insert');
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].table, 'chat_campaign_links');
  assert.equal(inserts[0].payload?.company_id, COMPANY_A, 'link writes the session company');
  assert.equal(inserts[0].payload?.chat_id, CHAT_ROW_A);
  assert.equal(inserts[0].payload?.run_id, RUN_NEW);

  // A duplicate link race is ignored; any other write error is refused.
  db.insertError = { message: 'duplicate key value', code: '23505' };
  await store.linkRun(CHAT_ROW_A, RUN_NEW);
  db.insertError = { message: 'database down' };
  await assert.rejects(store.linkRun(CHAT_ROW_A, RUN_NEW), (error: unknown) =>
    error instanceof StoreRefusal && /could not be saved/.test(error.message),
  );
  db.insertError = null;

  // Before the engine's first use its events table is not there: nobody has an event yet. Any other fault is one.
  for (const code of ['PGRST205', '42P01']) {
    db.readError = { message: 'no such table', code };
    assert.deepEqual(await store.listEvents(), []);
  }
  db.readError = { message: 'database down', code: '08006' };
  await assert.rejects(store.listEvents(), /could not be read/);
  db.readError = null;

  // Every read carried the company from the session.
  for (const call of db.calls.filter((item) => item.op === 'select')) {
    if (call.table === 'chats') {
      assert.ok(call.filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A));
    } else if (call.table === 'chat_campaign_links') {
      assert.ok(call.filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A));
    } else if (call.table === 'events') {
      assert.ok(call.filters.some((filter) => filter.col === 'client_id' && filter.val === COMPANY_A));
    }
  }

  // If a filter were ever dropped, the store's own row checks still refuse
  // another company's chat, link and event.
  db.dropCompanyFilter = true;
  await assert.rejects(store.getChat(CHAT_ROW_B), (error: unknown) =>
    error instanceof StoreRefusal && /belongs to another company/.test(error.message),
  );
  await assert.rejects(store.listEvents(), (error: unknown) =>
    error instanceof StoreRefusal && /belongs to another company/.test(error.message),
  );
  db.dropCompanyFilter = false;

  // Bad session input is refused at construction, never queried.
  assert.throws(
    () => makeSupabaseEventsStore(db as unknown as SupabaseClient, { userId: USER_A, companyId: '', role: 'owner' }),
    StoreRefusal,
  );
});

// ---------------------------------------------------------------------------
// Event parsing: stored shapes only; unknown shapes are never guessed.
// ---------------------------------------------------------------------------

test('F76 parsing: step and card events are checked against the pack shapes; others are not invented', () => {
  const valid = asRecord(
    stepEvent({ event_id: 'ev_parse_1', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Writing the page' }),
  );
  assert.equal(parseChatEvent(valid)?.event_type, 'step');
  assert.equal(parseChatEvent({ ...valid, state: 'invented' }), null);
  assert.equal(parseChatEvent({ ...valid, event_type: 'mode', body: {} }), null);
  assert.equal(parseChatEvent(null), null);
  assert.equal(parseChatEvent('nope'), null);

  const card = asRecord(cardEvent({ event_id: 'ev_card_parse', run_id: RUN_LINKED }));
  assert.equal(parseChatEvent(card)?.event_type, 'card');
  assert.equal(parseChatEvent({ ...card, state: 'not-a-state' }), null);

  const selected = selectSteps(
    [
      stepEvent({ event_id: 'a', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Mine' }),
      stepEvent({ event_id: 'b', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Outside', origin: undefined }),
      stepEvent({ event_id: 'c', run_id: RUN_LINKED, step: 'page.words', state: 'done', line: 'Other', origin: origin(ORIGIN_OTHER) }),
    ],
    ORIGIN_A,
  );
  assert.deepEqual(selected.mine.map((step) => step.event_id), ['a']);
  assert.deepEqual(selected.outside.map((step) => step.event_id), ['b']);
  assert.equal(eventOriginRef(selected.mine[0]), ORIGIN_A);
});

test('CHATLIVE: steps that stopped asking show the waiting step once the open chat has a new event', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const { document, window } = installFakeDom();
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const asked: Array<string | null | undefined> = [];
  const answers = [
    [stepEvent({ event_id: 'ev_1', run_id: RUN_LINKED, turn_id: 'turn_1', origin: origin(ORIGIN_A), step: 'campaign.start', state: 'done', line: 'Started' })],
    [stepEvent({ event_id: 'ev_2', run_id: RUN_LINKED, turn_id: 'turn_1', origin: origin(ORIGIN_A), step: 'page.build', state: 'waiting', line: 'Asked' })],
  ];
  const fetcher = async (query: { after?: string | null }): Promise<EventsAnswer> => {
    asked.push(query.after);
    const events = answers.shift() ?? [];
    return { ok: true, chat_id: CHAT_A, origin_tag: ORIGIN_A, events, next_after: events.at(-1)?.event_id ?? null, running: false };
  };
  const container = document.createElement('div') as FakeElement;
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const show = (newest_event_id: string) =>
    act(async () =>
      root.render(createElement(ThreadSteps, { chat_id: CHAT_A, origin_tag: ORIGIN_A, turn_id: 'turn_1', newest_event_id, fetcher })));
  try {
    await show('ev_1');
    assert.match(container.textContent ?? '', /Done in 1 steps/);
    await show('ev_1');
    assert.deepEqual(asked, [null], 'no new event asks nothing');
    await show('ev_2');
    assert.deepEqual(asked, [null, 'ev_1']);
    assert.match(container.textContent ?? '', /Waiting at step 2/);
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of [['document', saved.document], ['window', saved.window], ['IS_REACT_ACT_ENVIRONMENT', saved.act]] as const) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});

test('F113: ?run_id= answers every step event of one campaign, any chat, only for its own company', async () => {
  const h = makeHarness();
  const ask = async (runId: string, token: string) =>
    readJson(await h.handlers.get(makeRequest('GET', `${EVENTS_ROUTE}?run_id=${encodeURIComponent(runId)}`, { token })));
  const mine = (await ask(RUN_LINKED, TOKEN_A)).events as ChatEvent[];
  // ev_3 has no origin and ev_4 is another chat's: the board shows both. ev_2 is a card.
  assert.deepEqual(mine.map((event) => event.event_id), ['ev_1', 'ev_3', 'ev_4']);
  assert.deepEqual((await ask(RUN_LINKED, TOKEN_B)).events, [], 'another company gets nothing');
  assert.equal((await ask('not a run', TOKEN_A)).refusal, 'bad_request');
});

test('F113-A1: ?run_id= names the run files that open, only from the company\'s own run folder', async () => {
  const good = `runs/${COMPANY_A}/${RUN_LINKED}/plan/page-plan.json`;
  const empty = `runs/${COMPANY_A}/${RUN_LINKED}/ads/empty.json`;
  const missing = `runs/${COMPANY_A}/${RUN_LINKED}/pictures/missing.json`;
  const foreign = `runs/${COMPANY_B}/${RUN_LINKED}/plan/page-plan.json`;
  const storeA = seedStoreA();
  [good, empty, missing, foreign, 'https://example.com/live'].forEach((result_ref, index) =>
    storeA.addEvent(20 + index, asRecord(stepEvent({
      event_id: `ev_result_${index}`, run_id: RUN_LINKED, step: 'pages.plan', state: 'done', line: 'Done.',
      stage: 'plan', stage_state: 'done', result_ref,
    }))),
  );
  const kept = new Map([
    [`companies/${COMPANY_A}/runs/${RUN_LINKED}/plan/page-plan.json`, new Uint8Array([1])],
    [`companies/${COMPANY_A}/runs/${RUN_LINKED}/ads/empty.json`, new Uint8Array()],
    [`companies/${COMPANY_B}/runs/${RUN_LINKED}/plan/page-plan.json`, new Uint8Array([1])],
  ]);
  const ask = async (files?: EventsDeps['files']) =>
    (await readJson(await makeHarness({ storeA, files }).handlers.get(
      makeRequest('GET', `${EVENTS_ROUTE}?run_id=${RUN_LINKED}`, { token: TOKEN_A }),
    ))).open_results;
  assert.deepEqual(await ask({ get: async (path) => kept.get(path) ?? null }), [good]);
  assert.deepEqual(await ask(), [], 'with no file store no run file counts as open');
});
