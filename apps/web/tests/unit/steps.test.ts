import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SessionVerifier } from '../../src/lib/auth/issuer';
import type { SessionClaims } from '../../src/lib/auth/session';
import { GET, makeEventsRoute } from '../../src/app/api/events/route';
import { StepsPanel, STEPS_CSS } from '../../src/components/steps';
import {
  InMemoryStepsStore,
  OUTSIDE_CHAT_LINE,
  STEP_POLL_MS,
  STEP_STATE_LABELS,
  StepFeed,
  StepsRefusal,
  StepsTransportError,
  buildEventsUrl,
  buildStepsSummary,
  createInMemoryStepsStore,
  createStepsTransport,
  doneLine,
  eventBelongsToTurn,
  isStepRunning,
  loadChatEvents,
  mergeEvents,
  parseEventRow,
  parseEventsResponse,
  selectStepsForChat,
  turnWindow,
  utcSeconds,
  waitingLine,
  workingLine,
  type EventView,
  type EventsResponse,
  type StepFeedState,
  type StepState,
  type StoredStepEvent,
  type StepsStore,
  type StepsTransport,
  type TurnRecord,
} from '../../src/lib/steps';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const stepsSource = readFileSync(join(repoRoot, 'apps/web/src/lib/steps.ts'), 'utf8');
const panelSource = readFileSync(join(repoRoot, 'apps/web/src/components/steps/StepsPanel.tsx'), 'utf8');

const APP = 'https://studio.example.test';
const TOKEN_A = 'standin-token-company-a';
const TOKEN_B = 'standin-token-company-b';
const COMPANY_A = 'company_demo_a';
const COMPANY_B = 'company_demo_b';
const CHAT_A = 'chat_demo_a1';
const CHAT_B = 'chat_demo_b1';
const ORIGIN_A = `studio:${CHAT_A}`;
const ORIGIN_OTHER = 'studio:chat_demo_other';
const T0 = '2026-12-22T14:00:00Z';

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>([
    [TOKEN_A, { company_id: COMPANY_A, owner_id: 'owner_demo_a', role: 'owner', expires_at: '2026-12-23T13:00:00Z' }],
    [TOKEN_B, { company_id: COMPANY_B, owner_id: 'owner_demo_b', role: 'owner', expires_at: '2026-12-23T13:00:00Z' }],
  ]);

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function storedStep(overrides: Partial<StoredStepEvent> & { event_id: string; seq: number }): StoredStepEvent {
  return {
    company_id: COMPANY_A,
    run_id: 'run_demo_1',
    kind: 'step',
    occurred_at: `2026-12-22T14:00:${String(10 + overrides.seq).padStart(2, '0')}Z`,
    step: 'page.assemble',
    state: 'done',
    line: 'Putting the page together: started.',
    origin: { door: 'app', ref: ORIGIN_A },
    turn_id: null,
    chat_id: CHAT_A,
    ...overrides,
  };
}

function originEvent(id: string, seq: number, state: StepState, line: string, extra: Partial<EventView> = {}): EventView {
  return {
    event_id: id,
    chat_id: CHAT_A,
    turn_id: null,
    run_id: 'run_demo_1',
    seq,
    kind: 'step',
    text: line,
    step: 'page.assemble',
    state,
    line,
    card_kind: null,
    card: null,
    origin_tag: ORIGIN_A,
    created_at: `2026-12-22T14:00:${String(10 + seq).padStart(2, '0')}Z`,
    outside: false,
    ...extra,
  };
}

function outsideEvent(id: string, seq: number, line: string, extra: Partial<EventView> = {}): EventView {
  return originEvent(id, seq, 'done', line, {
    run_id: 'run_demo_2',
    origin_tag: ORIGIN_OTHER,
    outside: true,
    ...extra,
  });
}

function engineStepRow(event: StoredStepEvent) {
  const body = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'ws_demo_1',
    location_id: 'loc_demo_1',
    run_id: event.run_id,
    event_id: event.event_id,
    occurred_at: event.occurred_at,
    event_type: 'step',
    step: event.step,
    state: event.state,
    line: event.line,
    ...(event.origin ? { origin: event.origin } : {}),
  };
  return {
    client_id: COMPANY_A,
    event_id: event.event_id,
    run_id: event.run_id,
    kind: 'step_event',
    seq: event.seq,
    given_text: '{}',
    text: JSON.stringify(body),
  };
}

function makeStore(): InMemoryStepsStore {
  const store = createInMemoryStepsStore();
  store.addChat({ id: CHAT_A, company_id: COMPANY_A });
  store.addChat({ id: CHAT_B, company_id: COMPANY_B });
  return store;
}

function makeRoute(store: StepsStore, verifier = new StandInVerifier()) {
  return makeEventsRoute(() => ({
    verifier,
    buildStore: () => store,
    now: () => new Date('2026-12-22T15:00:00Z'),
  }));
}

async function readBody(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function eventsOf(body: Record<string, unknown> | null): EventView[] {
  return (body?.events as EventView[]) ?? [];
}

function renderPanel(events: EventView[], overrides: Partial<Parameters<typeof StepsPanel>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(StepsPanel, {
      chat_id: CHAT_A,
      origin_tag: ORIGIN_A,
      turn_id: 'turn_demo_1',
      events,
      ...overrides,
    }),
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Event parsing: the engine's stored events are read, never invented.
// ---------------------------------------------------------------------------

test('F76-A1: a stored engine row is read through its event JSON, and malformed or other events are dropped', () => {
  const step = storedStep({ event_id: 'step_event:one', seq: 1, line: 'Starting the campaign: started.', step: 'campaign.start' });
  const parsed = parseEventRow(engineStepRow(step));
  assert.ok(parsed && parsed.kind === 'step');
  assert.equal(parsed.event_id, 'step_event:one');
  assert.equal(parsed.run_id, 'run_demo_1');
  assert.equal(parsed.seq, 1);
  assert.equal(parsed.step, 'campaign.start');
  assert.equal(parsed.state, 'done');
  assert.equal(parsed.line, 'Starting the campaign: started.');
  assert.deepEqual(parsed.origin, { door: 'app', ref: ORIGIN_A });
  assert.equal(parsed.company_id, COMPANY_A);

  const cardRow = {
    client_id: COMPANY_A,
    event_id: 'card_event:one',
    run_id: 'run_demo_1',
    kind: 'card_event',
    seq: 2,
    text: JSON.stringify({
      schema_version: '1.0',
      client_id: COMPANY_A,
      workspace_id: 'ws_demo_1',
      location_id: 'loc_demo_1',
      run_id: 'run_demo_1',
      event_id: 'card_event:one',
      occurred_at: T0,
      event_type: 'card',
      card_kind: 'page',
      record: { kind: 'page', id: 'page_demo_1' },
      title: 'Your page',
      state: 'draft',
      pictures: [],
      content: { text: 'A page was made.' },
      next_actions: [],
      origin: { door: 'app', ref: ORIGIN_A },
    }),
  };
  const card = parseEventRow(cardRow);
  assert.ok(card && card.kind === 'card');
  assert.equal(card.card_kind, 'page');
  assert.equal(card.event_id, 'card_event:one');
  assert.deepEqual((card.card as { text?: string }).text, 'A page was made.');

  // Named events and malformed events are never shown as steps.
  assert.equal(
    parseEventRow({ client_id: COMPANY_A, event_id: 'named:one', run_id: 'run_demo_1', kind: 'named_event', seq: 3, text: '{"event_type":"mode","event_id":"named:one","run_id":"run_demo_1","occurred_at":"2026-12-22T14:00:00Z","body":{"working_mode":"do_it_for_me"}}' }),
    null,
  );
  assert.equal(parseEventRow({ event_id: 'x', run_id: 'y' }), null);
  const badState = engineStepRow(storedStep({ event_id: 'step_event:bad', seq: 4 }));
  badState.text = badState.text.replace('"done"', '"running"');
  assert.equal(parseEventRow(badState), null);
  assert.equal(
    parseEventRow({ ...engineStepRow(storedStep({ event_id: 'step_event:nl', seq: 5 })), text: JSON.stringify({ event_type: 'step', event_id: 'step_event:nl', run_id: 'run_demo_1', occurred_at: T0, step: 'page.assemble', state: 'done', line: 'two\nlines' }) }),
    null,
  );
  assert.equal(parseEventRow('not an object'), null);
});

// ---------------------------------------------------------------------------
// F76-A1 — every step is a stored step event with this chat's origin, or an
// event of a linked campaign marked "Done outside this chat"; stored order.
// ---------------------------------------------------------------------------

test('F76-A1: the route returns this chat\'s stored events in order, links the campaign, and marks outside events', async () => {
  const store = makeStore();
  store.addLink(CHAT_A, COMPANY_A, 'run_demo_1', '2026-12-22T13:00:00Z');
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:1', seq: 1, run_id: 'run_demo_1', line: 'Starting the campaign: started.', step: 'campaign.start' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:2', seq: 2, run_id: 'run_demo_1', line: 'Writing the page: started.', step: 'page.words' }));
  store.addEvent(COMPANY_A, {
    event_id: 'card_event:3',
    company_id: COMPANY_A,
    run_id: 'run_demo_1',
    seq: 3,
    kind: 'card',
    occurred_at: '2026-12-22T14:00:13Z',
    card_kind: 'page',
    card: { text: 'A page was made.' },
    origin: { door: 'app', ref: ORIGIN_A },
    turn_id: null,
    chat_id: CHAT_A,
  });
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:4', seq: 4, run_id: 'run_demo_2', origin: { door: 'app', ref: ORIGIN_OTHER }, line: 'Built from another chat.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:5', seq: 5, run_id: 'run_demo_2', line: 'Making the pictures: started.', step: 'pictures.make' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:6', seq: 6, run_id: 'run_demo_2', origin: null, line: 'Installed from chat.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:7', seq: 7, run_id: 'run_demo_3', origin: null, line: 'Work on a campaign with no link.' }));
  // Another company's event, even with a look-alike origin, never appears.
  store.addEvent(COMPANY_B, storedStep({ event_id: 'step_event:8', seq: 8, company_id: COMPANY_B, chat_id: CHAT_B, origin: { door: 'app', ref: ORIGIN_A }, line: 'Other company work.' }));
  // A malformed stored row is dropped, never shown.
  store.addRow(COMPANY_A, {
    client_id: COMPANY_A,
    event_id: 'step_event:bad',
    run_id: 'run_demo_1',
    kind: 'step_event',
    seq: 9,
    text: JSON.stringify({ event_type: 'step', event_id: 'step_event:bad', run_id: 'run_demo_1', occurred_at: T0, step: 'page.assemble', state: 'running', line: 'Bad state.' }),
  });

  const route = makeRoute(store);
  const response = await route.GET(
    new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  const body = await readBody(response);
  assert.equal(body?.ok, true);
  assert.equal(body?.chat_id, CHAT_A);
  assert.equal(body?.origin_tag, ORIGIN_A);
  assert.equal(body?.turn_id, null);
  assert.equal(body?.running, false);

  const events = eventsOf(body);
  assert.deepEqual(
    events.map((event) => event.event_id),
    ['step_event:1', 'step_event:2', 'card_event:3', 'step_event:4', 'step_event:5', 'step_event:6'],
  );
  assert.deepEqual(
    events.map((event) => event.outside),
    [false, false, false, true, false, true],
  );
  assert.equal(events[2].kind, 'card');
  assert.equal(events[2].card_kind, 'page');
  assert.equal(events[1].chat_id, CHAT_A);
  assert.equal(events[1].text, 'Writing the page: started.');
  assert.equal(body?.last_event_id, 'step_event:6');
  assert.deepEqual(body?.linked_run_ids, ['run_demo_1', 'run_demo_2']);

  // run_demo_2 was linked by the first event that carried this chat's origin.
  assert.equal(store.linkWrites, 1);
  assert.ok(store.links.some((link) => link.run_id === 'run_demo_2' && link.chat_id === CHAT_A));
  assert.equal(JSON.stringify(body).includes('Other company work.'), false);
  assert.equal(JSON.stringify(body).includes('Work on a campaign with no link.'), false);
  assert.equal(JSON.stringify(body).includes('Bad state.'), false);

  // The screen draws only those events: origin steps in the count, outside
  // events under their own plain line, in stored order.
  const html = renderPanel(events, { turn_id: 'turn_demo_1' });
  assert.ok(html.includes('Done in 3 steps'));
  assert.equal(html.includes('Other company work.'), false);
  assert.equal(html.includes('Work on a campaign with no link.'), false);
  assert.equal(html.includes('Bad state.'), false);
  const first = html.indexOf('Starting the campaign: started.');
  const second = html.indexOf('Writing the page: started.');
  const third = html.indexOf('Making the pictures: started.');
  assert.ok(first > -1 && first < second && second < third, 'origin steps in stored order');
  assert.ok(html.includes(OUTSIDE_CHAT_LINE));
  const outsideAt = html.indexOf(OUTSIDE_CHAT_LINE);
  const outsideOne = html.indexOf('Built from another chat.');
  const outsideTwo = html.indexOf('Installed from chat.');
  assert.ok(outsideAt > third && outsideAt < outsideOne && outsideOne < outsideTwo, 'outside events after, in stored order');
  assert.ok(html.includes('<details'), 'each step opens to its detail');
  assert.ok(html.includes('Step: page.words'));
});

test('F76-A1: a step event without this chat\'s origin is never drawn as one of this chat\'s steps', () => {
  const wrong = originEvent('step_event:x', 1, 'done', 'Not this chat.', { origin_tag: ORIGIN_OTHER, outside: false });
  const html = renderPanel([wrong]);
  assert.equal(html.includes('Not this chat.'), false);
  assert.equal(html.includes('Done in 1 step'), false);
  assert.equal(html.includes(OUTSIDE_CHAT_LINE), false);

  // A mismatched origin_tag prop draws nothing rather than the wrong chat's steps.
  const good = originEvent('step_event:y', 1, 'done', 'This chat.')
  const mismatched = renderPanel([good], { origin_tag: ORIGIN_OTHER });
  assert.equal(mismatched.includes('This chat.'), false);

  // The selector keeps origin steps and marked outside events only.
  assert.deepEqual(
    selectStepsForChat([good, wrong, outsideEvent('step_event:o', 2, 'Outside work.')], ORIGIN_A).map((event) => event.event_id),
    ['step_event:y', 'step_event:o'],
  );
});

// ---------------------------------------------------------------------------
// F76-A2 — the count while working equals the number of step events of the
// turn; the finished line equals the final count.
// ---------------------------------------------------------------------------

test('F76-A2: the count and the finished line equal the number of step events of the turn', () => {
  const one = originEvent('step_event:1', 1, 'done', 'Starting the campaign: started.');
  const two = originEvent('step_event:2', 2, 'done', 'Writing the page: started.');
  const three = originEvent('step_event:3', 3, 'now', 'Putting the page together: started.');
  const four = originEvent('step_event:4', 4, 'done', 'Putting the page together: finished.');

  const working = buildStepsSummary([one, two, three]);
  assert.equal(working.status, 'working');
  assert.equal(working.running, true);
  assert.equal(working.count, 3);
  assert.equal(working.headline, 'Working, step 3');
  assert.equal(working.finished_line, null);
  assert.equal(working.current?.event_id, 'step_event:3');
  assert.equal(working.current_index, 2);

  const done = buildStepsSummary([one, two, three, four]);
  assert.equal(done.status, 'done');
  assert.equal(done.running, false);
  assert.equal(done.count, 4);
  assert.equal(done.headline, 'Done in 4 steps');
  assert.equal(done.finished_line, 'Done in 4 steps');
  assert.equal(done.finished_line, doneLine(done.count));
  assert.equal(done.current, null);

  // Every step event counts, even two events for the same step name; cards do not count.
  const card: EventView = {
    ...one,
    event_id: 'card_event:5',
    seq: 5,
    kind: 'card',
    text: null,
    step: null,
    state: null,
    line: null,
    card_kind: 'page',
    card: { text: 'a card' },
  };
  const withCard = buildStepsSummary([one, two, three, four, card]);
  assert.equal(withCard.count, 4);
  assert.equal(isStepRunning([one, two, three]), true);
  assert.equal(isStepRunning([one, two, three, four]), false);

  assert.equal(doneLine(1), 'Done in 1 step');
  assert.equal(doneLine(24), 'Done in 24 steps');
  assert.equal(workingLine(6), 'Working, step 6');
  assert.equal(waitingLine(2), 'Waiting, step 2');

  // The screen shows the same lines.
  const workingHtml = renderPanel([one, two, three]);
  assert.ok(workingHtml.includes('Working, step 3'));
  assert.equal(workingHtml.includes('Done in'), false);
  const doneHtml = renderPanel([one, two, three, four]);
  assert.ok(doneHtml.includes('<summary class="fs-steps-headline">Done in 4 steps</summary>'));
  assert.equal(doneHtml.includes('Working, step'), false);
});

test('F76-A2: "Done in 24 steps" opens to the same list of 24 stored steps', () => {
  const events: EventView[] = [];
  for (let index = 1; index <= 24; index += 1) {
    events.push(originEvent(`step_event:${index}`, index, 'done', `Stored step ${index}.`));
  }
  const summary = buildStepsSummary(events);
  assert.equal(summary.count, 24);
  assert.equal(summary.headline, 'Done in 24 steps');
  assert.equal(summary.finished_line, 'Done in 24 steps');
  assert.equal(summary.steps.length, 24);

  const html = renderPanel(events);
  assert.ok(html.includes('Done in 24 steps'));
  assert.equal((html.match(/Stored step /g) ?? []).length, 24, 'every shown step is one stored event');
  for (let index = 1; index <= 24; index += 1) {
    assert.ok(html.includes(`Stored step ${index}.`), `step ${index} is shown`);
  }
});

test('F76-A2: a running route reports running; a finished route reports not running', async () => {
  const store = makeStore();
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:1', seq: 1, state: 'done', line: 'One: done.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:2', seq: 2, state: 'now', line: 'Two: working.' }));
  const route = makeRoute(store);
  const running = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal((await readBody(running))?.running, true);

  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:3', seq: 3, state: 'done', line: 'Two: finished.' }));
  const finished = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal((await readBody(finished))?.running, false);
});

// ---------------------------------------------------------------------------
// F76-A3 — after returns only later events; the screen stops asking when no
// step is running and starts again when the owner sends a message.
// ---------------------------------------------------------------------------

test('F76-A3: asking with after returns only later events in stored order', async () => {
  const store = makeStore();
  for (let index = 1; index <= 5; index += 1) {
    store.addEvent(
      COMPANY_A,
      storedStep({
        event_id: `step_event:${index}`,
        seq: index,
        state: index === 5 ? 'now' : 'done',
        line: `Stored step ${index}.`,
      }),
    );
  }
  store.addEvent(COMPANY_B, storedStep({ event_id: 'step_event:b', seq: 9, company_id: COMPANY_B, chat_id: CHAT_B, line: 'Other company.' }));
  const route = makeRoute(store);

  const all = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }));
  const allBody = await readBody(all);
  assert.deepEqual(eventsOf(allBody).map((event) => event.event_id), ['step_event:1', 'step_event:2', 'step_event:3', 'step_event:4', 'step_event:5']);
  assert.equal(allBody?.running, true);

  const later = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&after=step_event:2`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(later.status, 200);
  const laterBody = await readBody(later);
  assert.deepEqual(eventsOf(laterBody).map((event) => event.event_id), ['step_event:3', 'step_event:4', 'step_event:5']);
  assert.equal(laterBody?.running, true, 'running describes the turn, not only the returned batch');
  assert.equal(laterBody?.last_event_id, 'step_event:5');

  const none = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&after=step_event:5`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(none.status, 200);
  const noneBody = await readBody(none);
  assert.deepEqual(eventsOf(noneBody), []);
  assert.equal(noneBody?.last_event_id, 'step_event:5');

  const unknown = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&after=step_event:missing`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(unknown.status, 404);
  assert.equal((await readBody(unknown))?.refusal, 'after_not_found');

  // An event of another company is not a point in this chat.
  const foreign = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&after=step_event:b`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(foreign.status, 404);
  const foreignBody = await readBody(foreign);
  assert.equal(foreignBody?.refusal, 'after_not_found');
  assert.equal(JSON.stringify(foreignBody).includes('Other company.'), false);

  const bad = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&after=not%20an%20id`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(bad.status, 400);
  assert.equal((await readBody(bad))?.refusal, 'bad_request');
});

test('F76-A3: turn filter uses stored turns and explicit turn ids', async () => {
  const store = makeStore();
  const turns: TurnRecord[] = [
    { turn_id: 'turn_demo_1', role: 'owner', seq: 1, created_at: '2026-12-22T14:00:00Z' },
    { turn_id: 'turn_demo_2', role: 'agent', seq: 2, created_at: '2026-12-22T14:01:00Z' },
    { turn_id: 'turn_demo_3', role: 'owner', seq: 3, created_at: '2026-12-22T14:01:20Z' },
  ];
  for (const turn of turns) store.addTurn(COMPANY_A, CHAT_A, turn);
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:a', seq: 1, occurred_at: '2026-12-22T14:00:10Z', line: 'First work.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:b', seq: 2, occurred_at: '2026-12-22T14:01:00Z', line: 'Last second of the first turn.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:c', seq: 3, occurred_at: '2026-12-22T14:01:30Z', line: 'Third turn work.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:d', seq: 4, occurred_at: '2026-12-22T14:02:10Z', line: 'Third turn later.' }));
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:early', seq: 5, occurred_at: '2026-12-22T14:00:05Z', turn_id: 'turn_demo_3', line: 'Explicit third turn.' }));
  const route = makeRoute(store);

  const first = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&turn_id=turn_demo_1`, { headers: { 'x-ufa-session': TOKEN_A } }));
  const firstBody = await readBody(first);
  assert.deepEqual(eventsOf(firstBody).map((event) => event.event_id), ['step_event:a', 'step_event:b']);
  assert.equal(firstBody?.turn_id, 'turn_demo_1');

  // An agent turn shows the steps of the owner turn that prompted it.
  const agent = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&turn_id=turn_demo_2`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.deepEqual(eventsOf(await readBody(agent)).map((event) => event.event_id), ['step_event:a', 'step_event:b']);

  const third = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&turn_id=turn_demo_3`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.deepEqual(eventsOf(await readBody(third)).map((event) => event.event_id), ['step_event:c', 'step_event:d', 'step_event:early']);

  // `after` slices in stored order inside the turn's window.
  const thirdAfter = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&turn_id=turn_demo_3&after=step_event:c`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.deepEqual(eventsOf(await readBody(thirdAfter)).map((event) => event.event_id), ['step_event:d', 'step_event:early']);

  const missing = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&turn_id=turn_demo_9`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(missing.status, 404);
  assert.equal((await readBody(missing))?.refusal, 'turn_not_found');

  // Turn helpers are pure and agree.
  assert.deepEqual(turnWindow(turns, 'turn_demo_1'), { turn_id: 'turn_demo_1', start: '2026-12-22T14:00:00Z', end: '2026-12-22T14:01:00Z', inclusive_end: true });
  assert.deepEqual(turnWindow(turns, 'turn_demo_3'), { turn_id: 'turn_demo_3', start: '2026-12-22T14:01:20Z', end: null, inclusive_end: false });
  const window = turnWindow(turns, 'turn_demo_3');
  assert.ok(window);
  assert.equal(eventBelongsToTurn(originEvent('x', 1, 'done', 'x', { created_at: '2026-12-22T14:01:19Z' }), 'turn_demo_3', window), false);
  assert.equal(eventBelongsToTurn(originEvent('y', 2, 'done', 'y', { created_at: '2026-12-22T14:01:20Z' }), 'turn_demo_3', window), true);
});

function makeTimerHarness() {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    pending,
    setTimer(fn: () => void, ms: number): number {
      const id = next;
      next += 1;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimer(handle: unknown): void {
      pending.delete(handle as number);
    },
    fireAll(): void {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, entry] of entries) entry.fn();
    },
    nextMs(): number | null {
      const values = [...pending.values()];
      return values.length > 0 ? values[0].ms : null;
    },
  };
}

function stubTransport(answers: Array<EventsResponse | Error>) {
  const calls: Array<{ chatId: string; turnId?: string | null; after?: string | null }> = [];
  let index = 0;
  const transport: StepsTransport = {
    async load(input) {
      calls.push({ ...input });
      const answer = answers[Math.min(index, answers.length - 1)];
      index += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { calls, transport };
}

function feedResponse(events: EventView[]): EventsResponse {
  return { ok: true, events, running: false, last_event_id: events.length > 0 ? events[events.length - 1].event_id : null };
}

test('F76-A3: the feed asks while a step runs, stops when none is running, and starts again on a new message', async () => {
  const e1 = originEvent('step_event:1', 1, 'now', 'Putting the page together: started.');
  const e2 = originEvent('step_event:2', 2, 'done', 'Putting the page together: finished.');
  const e3 = originEvent('step_event:3', 3, 'now', 'Measuring the page: started.');
  const timers = makeTimerHarness();
  const states: StepFeedState[] = [];
  const { calls, transport } = stubTransport([
    feedResponse([e1]),
    feedResponse([e2]),
    feedResponse([e3]),
    feedResponse([e3]),
    feedResponse([e3]),
  ]);
  const feed = new StepFeed({
    chatId: CHAT_A,
    turnId: 'turn_demo_1',
    transport,
    pollMs: 1000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onState: (state) => states.push(state),
  });

  feed.start();
  await settle();
  assert.deepEqual(calls, [{ chatId: CHAT_A, turnId: 'turn_demo_1', after: null }]);
  assert.equal(feed.getState().running, true);
  assert.deepEqual(feed.getState().events.map((event) => event.event_id), ['step_event:1']);
  assert.equal(timers.pending.size, 1, 'asks again while a step is running');
  assert.equal(timers.nextMs(), 1000);
  assert.equal(states.length > 0, true);

  timers.fireAll();
  await settle();
  assert.deepEqual(calls[1], { chatId: CHAT_A, turnId: 'turn_demo_1', after: 'step_event:1' });
  assert.equal(feed.getState().running, false);
  assert.deepEqual(feed.getState().events.map((event) => event.event_id), ['step_event:1', 'step_event:2']);
  assert.equal(timers.pending.size, 0, 'stops asking when no step is running');
  assert.match(renderPanel(feed.getState().events), /Done in 2 steps/);

  // The owner sends a message: the host hands a new turn and asking starts
  // again from the first event, with the old turn's steps dropped.
  feed.startTurn('turn_demo_2');
  await settle();
  assert.deepEqual(calls[2], { chatId: CHAT_A, turnId: 'turn_demo_2', after: null });
  assert.deepEqual(feed.getState().events.map((event) => event.event_id), ['step_event:3']);
  assert.equal(feed.getState().turn_id, 'turn_demo_2');
  assert.equal(feed.getState().running, true);
  assert.equal(timers.pending.size, 1, 'asking again for the new turn');

  // A repeated event from a reload or live line is shown once.
  timers.fireAll();
  await settle();
  assert.deepEqual(calls[3], { chatId: CHAT_A, turnId: 'turn_demo_2', after: 'step_event:3' });
  assert.deepEqual(feed.getState().events.map((event) => event.event_id), ['step_event:3']);
  assert.equal(timers.pending.size, 1);

  feed.stop();
  assert.equal(timers.pending.size, 0, 'stopping cancels the next ask');
  await settle();
  assert.deepEqual(states[states.length - 1].events.map((event) => event.event_id), ['step_event:3']);
});

test('F76-A3: a failed ask keeps trying only while a step runs, and a late answer after stop is ignored', async () => {
  const running = originEvent('step_event:1', 1, 'now', 'Working.');
  const done = originEvent('step_event:2', 2, 'done', 'Finished.');
  const timers = makeTimerHarness();
  const { transport } = stubTransport([
    feedResponse([running]),
    new StepsTransportError('Steps could not be reached right now.', 'events_unreachable', 503),
    new StepsTransportError('Not a step.', 'events_unreachable', 503),
  ]);
  const feed = new StepFeed({
    chatId: CHAT_A,
    turnId: 'turn_demo_1',
    transport,
    pollMs: 500,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  feed.start();
  await settle();
  assert.equal(feed.getState().running, true);
  timers.fireAll();
  await settle();
  assert.equal(feed.getState().error, 'Steps could not be reached right now.');
  assert.equal(timers.pending.size, 1, 'keeps trying while the step is still running');

  // A late answer after stop changes nothing.
  const holder: { release: ((value: EventsResponse) => void) | null } = { release: null };
  const slow: StepsTransport = {
    load: () =>
      new Promise<EventsResponse>((resolve) => {
        holder.release = resolve;
      }),
  };
  const second = new StepFeed({
    chatId: CHAT_A,
    turnId: 'turn_demo_1',
    transport: slow,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  second.start();
  second.stop();
  const release = holder.release;
  assert.ok(release);
  release(feedResponse([done]));
  await settle();
  assert.deepEqual(second.getState().events, []);
  assert.equal(second.getState().running, false);

  // A failing ask for a turn with no running step does not schedule another.
  const idleTimers = makeTimerHarness();
  const failing = new StepFeed({
    chatId: CHAT_A,
    turnId: 'turn_demo_1',
    transport: { async load() { throw new StepsTransportError('Down.', 'events_unreachable', 503); } },
    pollMs: 500,
    setTimer: idleTimers.setTimer,
    clearTimer: idleTimers.clearTimer,
  });
  failing.start();
  await settle();
  assert.equal(failing.getState().error, 'Down.');
  assert.equal(idleTimers.pending.size, 0);
});

test('F76-A3: the default poll interval is three seconds, and the transport asks only the app route', () => {
  assert.equal(STEP_POLL_MS, 3000);
  assert.equal(buildEventsUrl({ chatId: CHAT_A, turnId: 'turn_demo_1', after: 'step_event:2' }), '/api/events?chat_id=chat_demo_a1&turn_id=turn_demo_1&after=step_event%3A2');
  assert.equal(buildEventsUrl({ chatId: CHAT_A }), '/api/events?chat_id=chat_demo_a1');
});

test('F76-A3: the transport reads the app route and parses its answer, and refuses an unreadable answer', async () => {
  const good: EventsResponse = {
    ok: true,
    events: [originEvent('step_event:1', 1, 'done', 'One.')],
    running: false,
    last_event_id: 'step_event:1',
  };
  const parsed = parseEventsResponse(good);
  assert.deepEqual(parsed.events.map((event) => event.event_id), ['step_event:1']);
  assert.equal(parsed.ok, true);

  assert.throws(() => parseEventsResponse({ ok: false }), StepsTransportError);
  assert.throws(() => parseEventsResponse({ ok: true, events: [{ event_id: 'nope' }] }), StepsTransportError);
  assert.throws(() => parseEventsResponse('bad'), StepsTransportError);

  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(good), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const transport = createStepsTransport({ fetchImpl });
  const result = await transport.load({ chatId: CHAT_A, turnId: 'turn_demo_1', after: null });
  assert.deepEqual(result.events.map((event) => event.event_id), ['step_event:1']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `/api/events?chat_id=${CHAT_A}&turn_id=turn_demo_1`);
  assert.equal(String(calls[0].url).startsWith('/api/events?'), true);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.cache, 'no-store');

  const frameTransport = createStepsTransport({
    frame: true,
    headers: { 'x-ufa-session': TOKEN_A },
    fetchImpl,
  });
  await frameTransport.load({ chatId: CHAT_A });
  assert.equal(calls[1].init.credentials, 'omit');
  assert.equal((calls[1].init.headers as Record<string, string>)['x-fs-frame'], '1');
  assert.equal((calls[1].init.headers as Record<string, string>)['x-ufa-session'], TOKEN_A);

  const refusing = createStepsTransport({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: false, refusal: 'no_session', message: 'A session is needed.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
  });
  await assert.rejects(refusing.load({ chatId: CHAT_A }), (error: unknown) => {
    assert.ok(error instanceof StepsTransportError);
    assert.equal(error.status, 401);
    assert.equal(error.refusal, 'no_session');
    assert.equal(error.message, 'A session is needed.');
    return true;
  });

  const unreachable = createStepsTransport({
    fetchImpl: (async () => {
      throw new Error('network down');
    }) as typeof fetch,
  });
  await assert.rejects(unreachable.load({ chatId: CHAT_A }), /could not be reached/);
});

test('F76-A3: mergeEvents keeps each event once in stored order', () => {
  const e1 = originEvent('step_event:1', 1, 'done', 'One.');
  const e2 = originEvent('step_event:2', 2, 'done', 'Two.');
  const e3 = originEvent('step_event:3', 3, 'done', 'Three.');
  const merged = mergeEvents([e1, e2], [e2, e3, e1]);
  assert.deepEqual(merged.map((event) => event.event_id), ['step_event:1', 'step_event:2', 'step_event:3']);
  assert.deepEqual(mergeEvents([], []), []);
});

// ---------------------------------------------------------------------------
// F76-A4 — a failed step shows its reason in words; state is never shown by
// colour or motion alone; the animated mark stops for reduced motion.
// ---------------------------------------------------------------------------

test('F76-A4: a failed step shows Failed and its reason in words, without opening anything', () => {
  const reason = 'The only form on the page cannot be deleted.';
  const done = originEvent('step_event:1', 1, 'done', 'Writing the page: started.');
  const failed = originEvent('step_event:2', 2, 'failed', reason, { step: 'page.check' });
  const summary = buildStepsSummary([done, failed]);
  assert.equal(summary.status, 'failed');
  assert.equal(summary.running, false);
  assert.equal(summary.count, 2);
  assert.equal(summary.finished_line, 'Done in 2 steps');
  assert.deepEqual(summary.failed.map((event) => event.event_id), ['step_event:2']);

  const html = renderPanel([done, failed]);
  assert.ok(html.includes('Done in 2 steps'));
  assert.ok(html.includes(`Failed: ${reason}`), 'the reason is visible in words');
  assert.ok(html.includes('data-step-state="failed"'));
  assert.ok(html.includes('Reason: ' + reason));
  // The reason sits outside the closed details element, so it shows at once.
  const failuresAt = html.indexOf('fs-steps-failures');
  const detailsAt = html.indexOf('class="fs-steps-done"');
  assert.ok(failuresAt > -1 && failuresAt < detailsAt);

  // A failed earlier step is still named in words even when a later step finished.
  const laterDone = originEvent('step_event:3', 3, 'done', 'Repairing the page: started.');
  const recovered = renderPanel([done, failed, laterDone]);
  assert.ok(recovered.includes(`Failed: ${reason}`));
  assert.ok(recovered.includes('Done in 3 steps'));
});

test('F76-A4: every state is written in words and the mark is decorative; reduced motion stops it', () => {
  const done = originEvent('step_event:1', 1, 'done', 'Writing the page: started.');
  const now = originEvent('step_event:2', 2, 'now', 'Putting the page together: started.');
  const waiting = originEvent('step_event:3', 3, 'waiting', 'Waiting for your yes on the page.');
  const failed = originEvent('step_event:4', 4, 'failed', 'The page failed its checks.');

  const working = renderPanel([done, now]);
  assert.ok(working.includes('Working, step 2'));
  assert.ok(working.includes(`>${STEP_STATE_LABELS.now}<`));
  assert.ok(working.includes(`>${STEP_STATE_LABELS.done}<`));
  assert.equal((working.match(/class="fs-step-mark"/g) ?? []).length, 1, 'one mark beside the current step');
  assert.match(working, /class="fs-step-mark" aria-hidden="true"/);
  assert.ok(working.includes('data-current="true"'));
  // Without the mark or its animation the state still reads in words.
  const withoutMark = working.replace(/<span class="fs-step-mark"[^>]*><\/span>/g, '');
  assert.ok(withoutMark.includes('Working, step 2'));
  assert.ok(withoutMark.includes('Working now'));

  const waitingHtml = renderPanel([done, waiting]);
  assert.ok(waitingHtml.includes('Waiting, step 2'));
  assert.ok(waitingHtml.includes(`>${STEP_STATE_LABELS.waiting}<`));
  assert.equal(waitingHtml.includes('class="fs-step-mark"'), false, 'no animated mark while waiting');
  assert.equal(waitingHtml.includes('Done in'), false);

  const failedHtml = renderPanel([failed]);
  assert.ok(failedHtml.includes(`>${STEP_STATE_LABELS.failed}<`));
  assert.ok(failedHtml.includes('The page failed its checks.'));

  // The animation is ours, on the accent token, and it stops for reduced motion.
  assert.ok(STEPS_CSS.includes('animation: fs-step-pulse'));
  assert.ok(STEPS_CSS.includes('@media (prefers-reduced-motion: reduce)'));
  const mediaAt = STEPS_CSS.indexOf('@media (prefers-reduced-motion: reduce)');
  const reducedBlock = STEPS_CSS.slice(mediaAt);
  assert.ok(reducedBlock.includes('.fs-step-mark'));
  assert.ok(reducedBlock.includes('animation: none'));
  assert.ok(panelSource.includes('prefers-reduced-motion') || STEPS_CSS.includes('prefers-reduced-motion'));

  // No colour is written in this piece; every colour is a token variable.
  for (const source of [STEPS_CSS, panelSource, stepsSource]) {
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(source), false, 'no raw hex colour');
    assert.equal(/\b(?:rgba?|hsla?)\s*\(/.test(source), false, 'no raw colour function');
  }
  assert.ok(STEPS_CSS.includes('var(--fs-accent)'));
  assert.ok(STEPS_CSS.includes('var(--fs-line)'));
});

test('F76-A4: the component draws no colours or animation of its own inline', () => {
  const html = renderPanel([originEvent('step_event:1', 1, 'now', 'Working.')]);
  assert.equal(/style="[^"]*(?:color|background|animation|#[0-9a-fA-F]{3})/i.test(html), false);
  assert.ok(html.includes('<style>'));
  assert.ok(html.includes('data-step-state="now"'));
  assert.ok(html.includes('data-status="working"'));
});

// ---------------------------------------------------------------------------
// F76-A5 — the events route refuses a caller who is not signed in and a chat
// of another company.
// ---------------------------------------------------------------------------

test('F76-A5: the events route refuses an anonymous, invalid or cookie-only frame caller before reading events', async () => {
  const store = makeStore();
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:1', seq: 1, line: 'Private step.' }));
  const noDeps = makeEventsRoute(() => null);

  const anonymous = await noDeps.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`));
  assert.equal(anonymous.status, 401);
  assert.equal((await readBody(anonymous))?.refusal, 'no_session');
  assert.equal(anonymous.headers.get('set-cookie'), null);

  const tokenNoDeps = await noDeps.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(tokenNoDeps.status, 503);
  assert.equal((await readBody(tokenNoDeps))?.refusal, 'events_unavailable');

  const route = makeRoute(store);
  const badToken = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': 'not-a-token' } }));
  assert.equal(badToken.status, 401);
  const badTokenBody = await readBody(badToken);
  assert.equal(badTokenBody?.refusal, 'invalid_session');
  assert.equal(JSON.stringify(badTokenBody).includes('Private step.'), false);

  const badCookie = await route.GET(
    new Request(`${APP}/api/events?chat_id=${CHAT_A}`, {
      headers: { cookie: `ufa_session=${Buffer.from(JSON.stringify({ access_token: 'bad-cookie-token' })).toString('base64url')}` },
    }),
  );
  assert.equal(badCookie.status, 401);
  assert.equal(JSON.stringify(await readBody(badCookie)).includes('Private step.'), false);

  // Inside a frame no cookie is read: a cookie alone is not a session there.
  const frameCookie = await route.GET(
    new Request(`${APP}/api/events?chat_id=${CHAT_A}`, {
      headers: {
        'x-fs-frame': '1',
        cookie: `ufa_session=${Buffer.from(JSON.stringify({ access_token: TOKEN_A })).toString('base64url')}`,
      },
    }),
  );
  assert.equal(frameCookie.status, 401);
  assert.equal((await readBody(frameCookie))?.refusal, 'no_session');

  // The production route export refuses an anonymous caller with no env.
  const exported = await GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`));
  assert.equal(exported.status, 401);
  assert.equal((await readBody(exported))?.refusal, 'no_session');

  // A top-page cookie session works.
  const cookieOk = await route.GET(
    new Request(`${APP}/api/events?chat_id=${CHAT_A}`, {
      headers: { cookie: `ufa_session=${Buffer.from(JSON.stringify({ access_token: TOKEN_A })).toString('base64url')}` },
    }),
  );
  assert.equal(cookieOk.status, 200);
  assert.deepEqual(eventsOf(await readBody(cookieOk)).map((event) => event.event_id), ['step_event:1']);
});

test('F76-A5: the events route refuses a chat of another company and never returns its events', async () => {
  const store = makeStore();
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:a', seq: 1, line: 'Company A step.' }));
  store.addEvent(COMPANY_B, storedStep({ event_id: 'step_event:b', seq: 2, company_id: COMPANY_B, chat_id: CHAT_B, origin: { door: 'app', ref: `studio:${CHAT_B}` }, line: 'Company B secret step.' }));
  const route = makeRoute(store);

  const crossA = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_B}`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(crossA.status, 404);
  const crossABody = await readBody(crossA);
  assert.equal(crossABody?.refusal, 'chat_not_found');
  assert.equal(JSON.stringify(crossABody).includes('Company B secret step.'), false);
  assert.equal('events' in (crossABody ?? {}), false);
  assert.equal(store.linkWrites, 0);

  const crossB = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_B } }));
  assert.equal(crossB.status, 404);
  assert.equal(JSON.stringify(await readBody(crossB)).includes('Company A step.'), false);

  // Company B's own caller reads only its own chat.
  const ownB = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_B}`, { headers: { 'x-ufa-session': TOKEN_B } }));
  assert.equal(ownB.status, 200);
  assert.deepEqual(eventsOf(await readBody(ownB)).map((event) => event.event_id), ['step_event:b']);

  // A store that fails returns a plain refusal and no company data.
  const failingStore: StepsStore = {
    async getChat() { throw new StepsRefusal('events_unavailable', 'The chat could not be read.', 503); },
    async listChatLinks() { return []; },
    async linkCampaign() {},
    async listCompanyEvents() { return []; },
    async listTurns() { return []; },
  };
  const failing = await makeRoute(failingStore).GET(
    new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }),
  );
  assert.equal(failing.status, 503);
  const failedBody = await readBody(failing);
  assert.equal(failedBody?.ok, false);
  assert.equal('events' in (failedBody ?? {}), false);

  const throwingStore: StepsStore = {
    async getChat() { return { id: CHAT_A, company_id: COMPANY_A }; },
    async listChatLinks() { return []; },
    async linkCampaign() {},
    async listCompanyEvents() { throw new Error('boom'); },
    async listTurns() { return []; },
  };
  const thrown = await makeRoute(throwingStore).GET(
    new Request(`${APP}/api/events?chat_id=${CHAT_A}`, { headers: { 'x-ufa-session': TOKEN_A } }),
  );
  assert.equal(thrown.status, 503);
  const thrownBody = await readBody(thrown);
  assert.equal(thrownBody?.refusal, 'events_unavailable');
  assert.equal(JSON.stringify(thrownBody).includes('boom'), false);
});

test('F76-A5: query shape is checked and bad input is a plain refusal', async () => {
  const store = makeStore();
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:1', seq: 1, line: 'One.' }));
  const route = makeRoute(store);
  const headers = { 'x-ufa-session': TOKEN_A };

  const missing = await route.GET(new Request(`${APP}/api/events`, { headers }));
  assert.equal(missing.status, 400);
  assert.equal((await readBody(missing))?.refusal, 'bad_request');

  const badChat = await route.GET(new Request(`${APP}/api/events?chat_id=not%20valid`, { headers }));
  assert.equal(badChat.status, 400);

  const extra = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&company_id=${COMPANY_B}`, { headers }));
  assert.equal(extra.status, 400);
  assert.equal((await readBody(extra))?.refusal, 'bad_request');

  const badTurn = await route.GET(new Request(`${APP}/api/events?chat_id=${CHAT_A}&turn_id=bad%20turn`, { headers }));
  assert.equal(badTurn.status, 400);

  const missingChat = await route.GET(new Request(`${APP}/api/events?chat_id=chat_demo_missing`, { headers }));
  assert.equal(missingChat.status, 404);
  assert.equal((await readBody(missingChat))?.refusal, 'chat_not_found');
});

// ---------------------------------------------------------------------------
// Directly calling the loader keeps the same rules (the route is a thin shell).
// ---------------------------------------------------------------------------

test('F76-A1: loadChatEvents links a campaign once and is safe to call twice', async () => {
  const store = makeStore();
  store.addEvent(COMPANY_A, storedStep({ event_id: 'step_event:1', seq: 1, run_id: 'run_demo_7', line: 'One.' }));
  const first = await loadChatEvents(store, { companyId: COMPANY_A, chatId: CHAT_A, now: new Date('2026-12-22T15:00:00Z') });
  assert.deepEqual(first.linked_run_ids, ['run_demo_7']);
  assert.equal(store.linkWrites, 1);
  const second = await loadChatEvents(store, { companyId: COMPANY_A, chatId: CHAT_A, now: new Date('2026-12-22T15:01:00Z') });
  assert.deepEqual(second.linked_run_ids, ['run_demo_7']);
  assert.equal(store.linkWrites, 1, 'a second read writes no second link');

  await assert.rejects(
    loadChatEvents(store, { companyId: COMPANY_B, chatId: CHAT_A }),
    (error: unknown) => error instanceof StepsRefusal && error.status === 404,
  );
  assert.equal(utcSeconds(new Date('2026-12-22T15:00:00.987Z')), '2026-12-22T15:00:00Z');
});

test('F76: the steps files hold no absolute operator path and no secret value', () => {
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  for (const source of [stepsSource, panelSource]) {
    assert.equal(source.includes(volumeRoot), false);
    assert.equal(source.includes(homeRoot), false);
    assert.equal(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{20,}/.test(source), false);
  }
});
