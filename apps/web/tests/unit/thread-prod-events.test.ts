// ICC-1 — the production message view receives stored events, revisions and
// campaign working mode through createSessionThreadDeps.

import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createSessionThreadDeps,
  loadThreadView,
  previewUndoAfter,
  type ThreadContext,
  type ThreadDeps,
} from '../../src/lib/thread';
import {
  agentParagraphsForTurn,
  mergeThreadViews,
  stoppedCardsForEvents,
  toStoredCardEvents,
} from '../../src/components/thread/view';
import { classifyCard, pageOpenHref, toPageCardView, type AudienceCardPayload, type QuizCardPayload } from '../../src/lib/cards';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const CHAT_A = 'c0000000-0000-4000-8000-000000000001';
const CHAT_B = 'c0000000-0000-4000-8000-000000000002';
const RUN_A = 'run_prod_1';
const RUN_B = 'run_prod_2';
const RUN_UNLINKED = 'run_unlinked_1';
const RUN_PAGE = 'run_page:solo:A';
const TURN_OWNER = 'turn_owner_1';
const TURN_AGENT = 'turn_agent_1';
const ORIGIN_A = `studio:${CHAT_A}`;
const ORIGIN_B = `studio:${CHAT_B}`;
const T0 = '2026-12-23T08:00:00Z';
const T1 = '2026-12-23T08:00:10Z';
const T2 = '2026-12-23T08:00:20Z';
const OWNER_A: ThreadContext = { companyId: COMPANY_A, userId: USER_A, role: 'owner' };

function origin(ref: string): { door: 'app'; ref: string } {
  return { door: 'app', ref };
}

type Row = Record<string, unknown>;
type Filter = { kind: 'eq' | 'in' | 'is'; col: string; val: unknown };
type QueryResult = { data: unknown; error: { message: string; code?: string } | null };
type RecordedCall = { table: string; op: string; filters: Filter[] };

class FakeDb {
  tables: Record<string, Row[]> = {};
  calls: RecordedCall[] = [];
  dropCompanyFilter = false;

  seed(table: string, ...rows: Row[]): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push(...rows.map((row) => ({ ...row })));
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
  constructor(private db: FakeDb, private table: string) {}

  select(_columns?: string): FakeQuery {
    return new FakeQuery(this.db, this.table, 'select');
  }
}

class FakeQuery implements PromiseLike<QueryResult> {
  private filters: Filter[] = [];
  private orders: Array<{ col: string; ascending: boolean }> = [];
  private limitCount: number | null = null;
  private rangeOf: [number, number] | null = null;

  constructor(private db: FakeDb, private table: string, private op: string) {}

  eq(col: string, val: unknown): this {
    this.filters.push({ kind: 'eq', col, val });
    return this;
  }

  in(col: string, vals: readonly unknown[]): this {
    this.filters.push({ kind: 'in', col, val: [...vals] });
    return this;
  }

  is(col: string, val: unknown): this {
    this.filters.push({ kind: 'is', col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orders.push({ col, ascending: opts?.ascending !== false });
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  range(from: number, to: number): this {
    this.rangeOf = [from, to];
    return this;
  }

  maybeSingle(): Promise<QueryResult> {
    return Promise.resolve(this.run('maybeSingle'));
  }

  single(): Promise<QueryResult> {
    return Promise.resolve(this.run('single'));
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
      if (filter.kind === 'eq') return row[filter.col] === filter.val;
      if (filter.kind === 'is') return (row[filter.col] ?? null) === filter.val;
      return Array.isArray(filter.val) && filter.val.includes(row[filter.col]);
    });
  }

  private run(mode: 'list' | 'maybeSingle' | 'single'): QueryResult {
    this.db.calls.push({ table: this.table, op: this.op, filters: this.filters.map((filter) => ({ ...filter })) });
    const rows = this.db.tables[this.table] ?? [];
    let selected = rows.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    for (let index = this.orders.length - 1; index >= 0; index -= 1) {
      const { col, ascending } = this.orders[index];
      selected.sort((left, right) => {
        const a = left[col];
        const b = right[col];
        if (typeof a === 'number' && typeof b === 'number') return ascending ? a - b : b - a;
        const cmp = String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
        return ascending ? cmp : -cmp;
      });
    }
    if (this.limitCount !== null) selected = selected.slice(0, this.limitCount);
    if (this.rangeOf !== null) selected = selected.slice(this.rangeOf[0], this.rangeOf[1] + 1);
    // Supabase answers at most 1,000 rows, however many match.
    if (mode === 'list') return { data: selected.slice(0, 1000), error: null };
    if (selected.length === 0) return { data: null, error: mode === 'single' ? { message: 'no row' } : null };
    if (mode === 'single' && selected.length !== 1) return { data: null, error: { message: 'not one row' } };
    if (mode === 'maybeSingle' && selected.length > 1) return { data: null, error: { message: 'more than one row' } };
    return { data: selected[0], error: null };
  }
}

function prodDeps(db: FakeDb): ThreadDeps {
  return createSessionThreadDeps({
    url: 'https://project.supabase.test',
    publicKey: 'publishable-test-key',
    token: 'session-test-token',
    client: db as unknown as SupabaseClient,
    engineClient: db as unknown as SupabaseClient,
  });
}

let eventRowCounter = 0;
function eventRow(seq: number, event: Record<string, unknown>, companyId = COMPANY_A, kind = 'event'): Row {
  eventRowCounter += 1;
  const line = typeof event.line === 'string' ? event.line : typeof event.text === 'string' ? event.text : '';
  return {
    id: `00000000-0000-4000-8000-${String(eventRowCounter).padStart(12, '0')}`,
    client_id: companyId,
    event_id: String(event.event_id),
    run_id: typeof event.run_id === 'string' ? event.run_id : null,
    kind,
    seq,
    given_text: line,
    text: JSON.stringify(event),
  };
}

// The engine's stored shapes: conductor message and question cards, F66 step
// and card events, and rows filtered out by chat origin, linked runs or company.
function seedStoredChat(db: FakeDb): void {
  db.seed(
    'chats',
    {
      id: CHAT_A,
      company_id: COMPANY_A,
      title: 'Evening class chat',
      state: 'waiting',
      last_activity_at: T1,
      hidden: false,
      created_at: T0,
      updated_at: T1,
    },
    {
      id: CHAT_B,
      company_id: COMPANY_A,
      title: 'Another chat',
      state: 'idle',
      last_activity_at: T0,
      hidden: false,
      created_at: T0,
      updated_at: T0,
    },
  );
  db.seed(
    'turns',
    {
      id: TURN_OWNER,
      company_id: COMPANY_A,
      chat_id: CHAT_A,
      seq: 1,
      role: 'owner',
      text: 'Make me a page for the evening class.',
      page_ref: null,
      request_key: 'req_owner_1',
      edited_from_id: null,
      origin_tag: ORIGIN_A,
      created_at: T0,
    },
    {
      id: TURN_AGENT,
      company_id: COMPANY_A,
      chat_id: CHAT_A,
      seq: 2,
      role: 'agent',
      text: 'Here is the first draft of the evening class page.',
      page_ref: null,
      request_key: null,
      edited_from_id: null,
      origin_tag: ORIGIN_A,
      created_at: T1,
    },
  );
  db.seed('chat_campaign_links', { company_id: COMPANY_A, chat_id: CHAT_A, run_id: RUN_A, linked_at: T0 });
  db.seed('jobs', {
    id: 'job_wait_1',
    company_id: COMPANY_A,
    kind: 'turn',
    state: 'waiting',
    waiting_on: 'owner',
    reason: 'Which class shall I build for?',
    lease_expires_at: null,
    heartbeat_at: null,
    attempts: 1,
    request_key: 'req_owner_1',
    chat_id: CHAT_A,
    run_id: RUN_A,
    sort_seq: 1,
    payload: {
      door_call: 'start_chat',
      turn_id: TURN_OWNER,
      page_ref: null,
      waiting_question: { question_id: 'q_evening', choices: ['Evening', 'Weekend'] },
    },
    stop_requested: false,
    created_at: T0,
    updated_at: T1,
  });
  db.seed('records', {
    client_id: COMPANY_A,
    kind: 'campaign',
    record_id: RUN_A,
    revision: 1,
    seq: 1,
    run_id: RUN_A,
    text: JSON.stringify({
      schema_version: '1.0',
      client_id: COMPANY_A,
      run_id: RUN_A,
      revision: 1,
      working_mode: 'drive_it_myself',
    }),
  });

  const messageEvent = {
    event_id: 'message:evt_1',
    event_type: 'message',
    client_id: COMPANY_A,
    run_id: RUN_A,
    origin: origin(ORIGIN_A),
    occurred_at: T0,
    body: {
      chat_id: CHAT_A,
      turn_id: TURN_OWNER,
      created_at: T0,
      role: 'agent',
      text: 'Here is the first draft of the evening class page.',
    },
  };
  const questionEvent = {
    event_id: 'card:question:evt_1',
    event_type: 'question',
    client_id: COMPANY_A,
    run_id: RUN_A,
    origin: origin(ORIGIN_A),
    occurred_at: T1,
    body: {
      kind: 'card',
      card_kind: 'question',
      chat_id: CHAT_A,
      turn_id: TURN_OWNER,
      created_at: T1,
      record: { kind: 'question', id: 'q_evening' },
      title: 'A question for you',
      state: 'waiting_on_owner',
      content: { text: 'Which class shall I build for?' },
      payload: {
        question_id: 'q_evening',
        questions: [
          {
            question_id: 'q_evening',
            prompt: 'Which class shall I build for?',
            why: 'To pick the pictures',
            choices: [
              { label: 'Evening', suggested: false },
              { label: 'Weekend', suggested: false },
            ],
            suggested_index: 0,
            allow_custom: false,
            custom_label: null,
          },
        ],
      },
      pictures: [],
      next_actions: [],
    },
  };
  const pageEvent = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    run_id: RUN_A,
    event_id: 'evt_page_card_1',
    occurred_at: T1,
    event_type: 'card',
    card_kind: 'page',
    record: { kind: 'page', id: RUN_PAGE, revision: 1 },
    title: 'Evening class page',
    state: 'ready',
    origin: origin(ORIGIN_A),
    turn_id: TURN_OWNER,
    chat_id: CHAT_A,
    payload: { page_id: RUN_PAGE, page_name: 'Evening class page', state: 'ready' },
  };
  const stoppedEvent = {
    event_id: 'evt_stop_card_1',
    chat_id: CHAT_A,
    turn_id: TURN_OWNER,
    run_id: RUN_A,
    origin: origin(ORIGIN_A),
    kind: 'card',
    card_kind: 'stopped',
    card: {
      stopped: ['Stopped: writing the headline'],
      finished: ['Finished: saved the draft page'],
      could_not_stop: [],
    },
    created_at: T2,
  };
  const outsideEvent = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    run_id: RUN_A,
    event_id: 'evt_outside_card_1',
    occurred_at: T2,
    event_type: 'card',
    card_kind: 'page',
    record: { kind: 'page', id: RUN_PAGE, revision: 2 },
    title: 'Built outside this chat',
    state: 'ready',
    turn_id: TURN_OWNER,
    payload: { page_id: RUN_PAGE, page_name: 'Built outside this chat', state: 'ready' },
  };
  const otherChatEvent = {
    event_id: 'evt_other_chat_1',
    kind: 'message',
    event_type: 'message',
    company_id: COMPANY_A,
    chat_id: CHAT_B,
    turn_id: 'turn_other_chat',
    run_id: RUN_B,
    origin: origin(ORIGIN_B),
    occurred_at: T2,
    created_at: T2,
    role: 'agent',
    text: 'Not this chat',
  };
  const unlinkedEvent = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    run_id: RUN_UNLINKED,
    event_id: 'evt_unlinked_1',
    occurred_at: T2,
    event_type: 'card',
    card_kind: 'page',
    record: { kind: 'page', id: 'run_unlinked:solo:A', revision: 1 },
    title: 'Unlinked page',
    state: 'ready',
    payload: { page_id: 'run_unlinked:solo:A', page_name: 'Unlinked page', state: 'ready' },
  };
  const otherOriginEvent = {
    event_id: 'evt_other_origin_1',
    kind: 'card',
    event_type: 'card',
    card_kind: 'page',
    company_id: COMPANY_A,
    chat_id: CHAT_B,
    turn_id: 'turn_other_chat',
    run_id: RUN_A,
    origin: origin(ORIGIN_B),
    occurred_at: T2,
    created_at: T2,
    record: { kind: 'page', id: RUN_PAGE, revision: 3 },
    title: 'Another chat on the same campaign',
    state: 'ready',
    payload: { page_id: RUN_PAGE, page_name: 'Another chat on the same campaign', state: 'ready' },
  };
  const foreignCompanyEvent = {
    event_id: 'evt_foreign_company_1',
    kind: 'message',
    event_type: 'message',
    company_id: COMPANY_B,
    chat_id: CHAT_B,
    turn_id: 'turn_foreign',
    run_id: RUN_B,
    origin: origin(ORIGIN_B),
    occurred_at: T2,
    created_at: T2,
    role: 'agent',
    text: 'Other company words',
  };

  const stored: Array<[number, Record<string, unknown>, string]> = [
    [1, messageEvent, 'named_event'],
    [2, questionEvent, 'named_event'],
    [3, pageEvent, 'card_event'],
    [4, stoppedEvent, 'card_event'],
    [5, outsideEvent, 'card_event'],
    [6, otherChatEvent, 'message'],
    [7, unlinkedEvent, 'card_event'],
    [8, otherOriginEvent, 'card_event'],
  ];
  for (const [seq, event, kind] of stored) db.seed('events', eventRow(seq, event, COMPANY_A, kind));
  db.seed('events', eventRow(9, foreignCompanyEvent, COMPANY_B, 'message'));
}

test('ICC-1: createSessionThreadDeps supplies real event, revision and campaign sources', async () => {
  const db = new FakeDb();
  const deps = prodDeps(db);
  assert.equal(typeof deps.events?.listEvents, 'function');
  assert.equal(typeof deps.revisions?.listRevisions, 'function');
  assert.equal(typeof deps.campaigns?.workingModeForRun, 'function');
  assert.deepEqual(await deps.events!.listEvents(COMPANY_A, CHAT_A), []);
  assert.deepEqual(await deps.revisions!.listRevisions(COMPANY_A, CHAT_A), []);
  assert.equal(await deps.campaigns!.workingModeForRun(COMPANY_A, RUN_A), null);
});

test('ICC-1: a stored message and its stored events reach the production message view', async () => {
  const db = new FakeDb();
  seedStoredChat(db);
  const deps = prodDeps(db);

  const view = await loadThreadView(deps, OWNER_A, CHAT_A);
  assert.equal(view.turns.length, 2, 'stored turns are read');
  assert.equal(view.turns[0].text, 'Make me a page for the evening class.');
  assert.deepEqual(
    view.events.map((event) => event.event_id),
    ['message:evt_1', 'card:question:evt_1', 'evt_page_card_1', 'evt_stop_card_1', 'evt_outside_card_1'],
    'this chat origin and its linked campaign reach the view, in stored order',
  );

  const message = view.events.find((event) => event.event_id === 'message:evt_1');
  assert.equal(message?.kind, 'message');
  assert.equal(message?.text, 'Here is the first draft of the evening class page.');

  const question = view.events.find((event) => event.event_id === 'card:question:evt_1');
  assert.equal(question?.kind, 'card');
  assert.equal(question?.card_kind, 'question');
  assert.equal(view.question_id, 'q_evening', 'the waiting question mounts from the stored card');

  const page = view.events.find((event) => event.event_id === 'evt_page_card_1');
  assert.equal(page?.kind, 'card');
  assert.equal(page?.card_kind, 'page');
  assert.deepEqual(page?.card, { page_id: RUN_PAGE, page_name: 'Evening class page', state: 'ready' });

  const stopped = stoppedCardsForEvents(view.events);
  assert.equal(stopped.length, 1);
  assert.deepEqual(stopped[0].card.stopped, ['Stopped: writing the headline']);

  assert.equal(view.working_mode, 'drive_it_myself', 'the stored campaign working mode is read');
  assert.deepEqual(view.chat?.campaign_run_ids, [RUN_A]);
  assert.equal(view.notice, 'Which class shall I build for?');

  const dump = JSON.stringify(view);
  for (const foreign of [
    'Not this chat',
    'Unlinked page',
    'Another chat on the same campaign',
    'Other company words',
  ]) {
    assert.ok(!dump.includes(foreign), `message view must not show: ${foreign}`);
  }

  const later = await loadThreadView(deps, OWNER_A, CHAT_A, { afterEventId: 'evt_page_card_1' });
  assert.deepEqual(
    later.events.map((event) => event.event_id),
    ['evt_stop_card_1', 'evt_outside_card_1'],
    'after keeps only events stored after the given event',
  );

  const eventReads = db.calls.filter((call) => call.table === 'events' && call.op === 'select');
  assert.ok(eventReads.length >= 2);
  for (const call of eventReads) {
    assert.ok(
      call.filters.some((filter) => filter.kind === 'eq' && filter.col === 'client_id' && filter.val === COMPANY_A),
      'every events read is scoped to the signed-in company',
    );
  }
});

test('ICC-1: an event row of another company is refused, never shown', async () => {
  const db = new FakeDb();
  seedStoredChat(db);
  const deps = prodDeps(db);
  db.dropCompanyFilter = true;
  await assert.rejects(async () => deps.events!.listEvents(COMPANY_A, CHAT_A), /another company/);
  const view = await loadThreadView(deps, OWNER_A, CHAT_A);
  assert.deepEqual(view.events, [], 'no event reaches the view when the stored rows are not this company’s');
  db.dropCompanyFilter = false;
});

function seedRevisionChat(db: FakeDb): void {
  db.seed('chats', {
    id: CHAT_A,
    company_id: COMPANY_A,
    title: 'Revision chat',
    state: 'idle',
    last_activity_at: T2,
    hidden: false,
    created_at: T0,
    updated_at: T2,
  });
  db.seed(
    'turns',
    ...['turn_rev_1', 'turn_rev_2', 'turn_rev_3', 'turn_rev_4'].map((id, index) => ({
      id,
      company_id: COMPANY_A,
      chat_id: CHAT_A,
      seq: index + 1,
      role: index % 2 === 0 ? 'owner' : 'agent',
      text: `Turn ${index + 1}.`,
      page_ref: null,
      request_key: `req_rev_${index + 1}`,
      edited_from_id: null,
      origin_tag: ORIGIN_A,
      created_at: T0,
    })),
  );
  db.seed('chat_campaign_links', { company_id: COMPANY_A, chat_id: CHAT_A, run_id: RUN_A, linked_at: T0 });
  db.seed('records', {
    client_id: COMPANY_A,
    kind: 'page_revision',
    record_id: RUN_PAGE,
    revision: 2,
    seq: 1,
    run_id: RUN_A,
    text: JSON.stringify({
      schema_version: '1.0',
      client_id: COMPANY_A,
      run_id: RUN_A,
      kind: 'page_revision',
      record_id: RUN_PAGE,
      revision: 2,
      body: { page_key: 'solo', version: 'A' },
    }),
  });
  const stepEvent = (
    event_id: string,
    occurred_at: string,
    line: string,
    extra: Record<string, unknown>,
  ): Record<string, unknown> => ({
    schema_version: '1.0',
    client_id: COMPANY_A,
    run_id: RUN_A,
    event_id,
    occurred_at,
    event_type: 'step',
    step: 'page.change_text',
    state: 'done',
    line,
    origin: origin(ORIGIN_A),
    ...extra,
  });
  db.seed(
    'events',
    eventRow(
      1,
      stepEvent('evt_rev_1', T0, '1: First draft', {
        result_ref: 'revision_1',
        turn_id: 'turn_rev_1',
        page: RUN_PAGE,
      }),
      COMPANY_A,
      'step_event',
    ),
    eventRow(
      2,
      stepEvent('evt_rev_2', T1, '2: Words changed on the heading', {
        result_ref: 'revision_2',
        turn_id: 'turn_rev_3',
      }),
      COMPANY_A,
      'step_event',
    ),
    eventRow(
      3,
      stepEvent('evt_rev_3', T2, '3: Restyled the picture', {
        revision: 3,
        turn_id: 'turn_rev_4',
        page: RUN_PAGE,
      }),
      COMPANY_A,
      'step_event',
    ),
  );
}

test('ICC-1: the production revision source lists the revisions made after a turn for undo', async () => {
  const db = new FakeDb();
  seedRevisionChat(db);
  const deps = prodDeps(db);

  const preview = await previewUndoAfter(deps, OWNER_A, CHAT_A, 'turn_rev_2');
  assert.deepEqual(
    preview.revisions.map((revision) => ({
      page: revision.page,
      revision: revision.revision,
      description: revision.description,
      turn_id: revision.turn_id,
      created_at: revision.created_at,
      command: revision.command,
    })),
    [
      {
        page: RUN_PAGE,
        revision: 2,
        description: 'Words changed on the heading',
        turn_id: 'turn_rev_3',
        created_at: T1,
        command: { name: 'page.undo_revision', input: { page: RUN_PAGE, revision: 2, block_id: 'page' } },
      },
      {
        page: RUN_PAGE,
        revision: 3,
        description: 'Restyled the picture',
        turn_id: 'turn_rev_4',
        created_at: T2,
        command: { name: 'page.undo_revision', input: { page: RUN_PAGE, revision: 3, block_id: 'page' } },
      },
    ],
  );
});

// ---------------------------------------------------------------------------
// The engine's own shapes: its card contract allows no chat_id, turn_id, payload
// or created_at, and its page cards may carry no origin either.
// ---------------------------------------------------------------------------

const ENGINE_SCOPE = { schema_version: '1.0', client_id: COMPANY_A, workspace_id: 'ws_1', location_id: 'loc_1', run_id: RUN_A };

function enginePageCard(revision: number, occurred_at: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...ENGINE_SCOPE,
    event_id: `card:page:${revision}`,
    occurred_at,
    event_type: 'card',
    card_kind: 'page',
    record: { kind: 'page', id: RUN_PAGE, revision },
    title: `Evening class page ${revision}`,
    state: 'draft',
    html_file: `runs/r${revision}.html`,
    pictures: [],
    content: { lines: [`Revision ${revision} is ready.`] },
    next_actions: [],
    ...extra,
  };
}

function engineRecord(kind: string, record_id: string, revision: number, body: Record<string, unknown>): Row {
  return {
    client_id: COMPANY_A,
    kind,
    record_id,
    revision,
    seq: revision,
    run_id: RUN_A,
    text: JSON.stringify({ ...ENGINE_SCOPE, kind, record_id, revision, body }),
  };
}

function seedEngineChat(db: FakeDb): void {
  db.seed('chats', {
    id: CHAT_A,
    company_id: COMPANY_A,
    title: 'Evening class chat',
    state: 'idle',
    last_activity_at: T2,
    hidden: false,
    created_at: T0,
    updated_at: T2,
  });
  // The first turn is stored within the second the engine stamps on its card.
  const turns: Array<[string, 'owner' | 'agent', string]> = [
    ['turn_one', 'owner', '2026-12-23T08:00:00.900Z'],
    ['turn_one_answer', 'agent', '2026-12-23T08:00:05Z'],
    ['turn_two', 'owner', T1],
  ];
  turns.forEach(([id, role, created_at], index) =>
    db.seed('turns', {
      id,
      company_id: COMPANY_A,
      chat_id: CHAT_A,
      seq: index + 1,
      role,
      text: `Words of ${id}.`,
      page_ref: null,
      request_key: `req_${id}`,
      edited_from_id: null,
      origin_tag: ORIGIN_A,
      created_at,
    }),
  );
  db.seed('chat_campaign_links', { company_id: COMPANY_A, chat_id: CHAT_A, run_id: RUN_A, linked_at: T0 });
  db.seed(
    'records',
    engineRecord('page_revision', RUN_PAGE, 1, {
      design_record: { layout: 'Split hero', direction: 'Warm evening' },
      look_receipt: { status: 'passed', round: 1, average: 9, failing_lines: [] },
      pictures: [
        { view: 'phone', file: 'runs/company/run/solo/A/r1-390.png' },
        { view: 'desktop', file: 'runs/company/run/solo/A/r1-1440.png' },
      ],
    }),
    engineRecord('page_revision', RUN_PAGE, 2, {
      design_record: null,
      look_receipt: { status: 'failed', round: 2, average: 7, failing_lines: ['The heading is too small.'] },
    }),
    engineRecord('page_revision', RUN_PAGE, 3, {}),
    engineRecord('page_history', `${RUN_PAGE}:r2`, 1, { revision: 2, at: T2, description: 'Changed the heading' }),
  );
  db.seed(
    'events',
    eventRow(1, enginePageCard(1, T0), COMPANY_A, 'card_event'),
    eventRow(2, enginePageCard(2, T2, { origin: origin(ORIGIN_A) }), COMPANY_A, 'card_event'),
    eventRow(3, enginePageCard(3, T2, { origin: origin(ORIGIN_B) }), COMPANY_A, 'card_event'),
  );
}

test('CHATJOIN: the engine\'s own page cards land in the turn they were made in, with name, layout and look', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  const view = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
  assert.deepEqual(
    view.events.map((event) => [event.event_id, event.turn_id, event.created_at]),
    [
      ['card:page:1', 'turn_one', T0],
      ['card:page:2', 'turn_two', T2],
    ],
    'another chat\'s card on the same campaign stays out',
  );
  const [first, second] = toStoredCardEvents(view.events).map((event) => classifyCard(event));
  assert.equal(first.invalidPayload, false);
  assert.deepEqual(first.payload, {
    page_id: RUN_PAGE,
    page_name: 'Evening class page 1',
    campaign_run_id: RUN_A,
    state: 'draft',
    layout_name: 'Split hero',
    art_direction: 'Warm evening',
    look: { look: 'passed' },
    picture_ref: `${RUN_PAGE}:r1:phone`,
    narrow_picture_ref: `${RUN_PAGE}:r1:phone`,
    wide_picture_ref: `${RUN_PAGE}:r1:desktop`,
  });
  assert.equal(second.invalidPayload, false);
  assert.deepEqual((second.payload as { look: unknown }).look, {
    look: 'round 2 of 3',
    look_lines: ['The heading is too small.'],
  });
});

test('CHATJOIN: undo after a turn lists the engine\'s own revisions of this chat only', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  const deps = prodDeps(db);
  const after = await previewUndoAfter(deps, OWNER_A, CHAT_A, 'turn_one');
  assert.deepEqual(
    after.revisions.map(({ revision, turn_id, description, created_at }) => ({ revision, turn_id, description, created_at })),
    [{ revision: 2, turn_id: 'turn_two', description: 'Changed the heading', created_at: T2 }],
  );
  assert.deepEqual((await previewUndoAfter(deps, OWNER_A, CHAT_A, 'turn_two')).revisions, []);
});

test('CHATJOIN: a company with more than 1,000 stored events still sees its newest one', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  for (let seq = 10; seq < 1015; seq += 1) {
    db.seed('events', eventRow(seq, { event_id: `mode_${seq}`, event_type: 'mode', run_id: RUN_B, body: {} }));
  }
  db.seed('events', eventRow(2000, enginePageCard(9, T2, { origin: origin(ORIGIN_A) }), COMPANY_A, 'card_event'));
  const view = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
  assert.equal(view.events.at(-1)?.event_id, 'card:page:9');
});

test('CHATJOIN: an agent message and question stored as the engine\'s named events are read from their body', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  const said = { company_id: COMPANY_A, chat_id: CHAT_A, turn_id: 'turn_two', origin: origin(ORIGIN_A), created_at: T2 };
  const named = (event_id: string, event_type: string, body: Record<string, unknown>) => ({
    ...ENGINE_SCOPE,
    event_id,
    occurred_at: T2,
    event_type,
    body: { ...said, ...body },
  });
  const message = named('message:1', 'message', { kind: 'message', text: 'Working on the heading.' });
  const question = named('question:1', 'question', {
    kind: 'card',
    event_type: 'card',
    card_kind: 'question',
    payload: { question_id: 'q_1', questions: [] },
  });
  const elsewhere = named('message:2', 'message', { kind: 'message', text: 'Not this chat', chat_id: CHAT_B });
  [message, question, elsewhere].forEach((event, index) =>
    db.seed('events', eventRow(20 + index, event, COMPANY_A, 'named_event')),
  );
  const { events } = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
  assert.deepEqual(agentParagraphsForTurn(events, ['turn_two']), ['Working on the heading.']);
  assert.equal(events.at(-1)?.event_id, 'question:1');
});

// What the pinned engine stores when a screen reads a page's block map.
function blockMapCard(occurred_at: string): Record<string, unknown> {
  return enginePageCard(1, occurred_at, {
    event_id: 'card:block_map:1',
    title: 'Block map of page solo, version A, revision 1',
    content: { lines: ['b1 section 0-120'] },
    origin: { door: 'app' },
  });
}

test('ANSWERS: the question card stays through a poll that brings no new events', async () => {
  const db = new FakeDb();
  seedStoredChat(db);
  const first = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
  const poll = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A, { afterEventId: first.events.at(-1)?.event_id });
  assert.deepEqual(poll.events, []);
  assert.equal(mergeThreadViews(first, poll).question_id, 'q_evening');
});

test('ANSWERS: a stop with no question of its own does not bring an old question back', async () => {
  const db = new FakeDb();
  seedStoredChat(db);
  const job = db.tables.jobs.find((row) => row.id === 'job_wait_1');
  assert.ok(job);
  job.payload = { ...(job.payload as Row), waiting_question: null };
  const view = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
  assert.ok(view.events.some((event) => event.card_kind === 'question'), 'the old question is still among the events');
  assert.equal(view.active_job?.waiting_on, 'owner');
  assert.equal(view.question_id, null);
});

test('CHATJOIN: viewing an older revision never puts it on the undo list', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  db.seed(
    'events',
    eventRow(30, blockMapCard(T2), COMPANY_A, 'card_event'),
    eventRow(31, enginePageCard(1, T2, { event_id: 'card:page:1:checked' }), COMPANY_A, 'card_event'),
  );
  const after = await previewUndoAfter(prodDeps(db), OWNER_A, CHAT_A, 'turn_one');
  assert.deepEqual(after.revisions.map((revision) => revision.revision), [2]);
});

test('CHATJOIN: cards stored by screen reads outside a chat stay out of the conversation', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  const deps = prodDeps(db);
  const before = (await loadThreadView(deps, OWNER_A, CHAT_A)).events;
  const readCard = (event_id: string, card_kind: string, from: Record<string, unknown>) =>
    enginePageCard(1, T2, { event_id, card_kind, record: { kind: 'page', id: RUN_PAGE }, title: 'Read', origin: from });
  db.seed(
    'events',
    eventRow(30, blockMapCard(T2), COMPANY_A, 'card_event'),
    eventRow(31, readCard('card:history', 'history_list', { door: 'app' }), COMPANY_A, 'card_event'),
  );
  assert.deepEqual((await loadThreadView(deps, OWNER_A, CHAT_A)).events, before);
  db.seed('events', eventRow(32, readCard('card:tile', 'tile_data', origin(ORIGIN_A)), COMPANY_A, 'card_event'));
  const { events } = await loadThreadView(deps, OWNER_A, CHAT_A);
  assert.deepEqual(events.slice(before.length).map((event) => event.event_id), ['card:tile']);
});

test('CHATJOIN: the engine\'s own quiz card is drawn as a quiz, with its stored name, look and address', async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  const quiz = (revision: number, title: string) =>
    engineRecord('quiz', 'quiz:evening', revision, {
      title,
      design: { design_record: { layout: 'One question', direction: 'Calm' } },
      look_receipt: { status: 'passed', round: 1, average: 9, failing_lines: [] },
    });
  db.seed('records', quiz(2, 'Which class now?'), quiz(1, 'Which class fits you?'));
  const card = (event_id: string, record: Record<string, unknown>) =>
    enginePageCard(1, T2, {
      event_id,
      card_kind: 'quiz',
      record: { kind: 'quiz', id: 'quiz:evening', ...record },
      title: 'Quiz ready: Which class fits you?',
      content: { lines: ['3 question(s), 4 answer path(s)'], choices: [] },
    });
  db.seed(
    'events',
    eventRow(30, card('card:quiz:1', { revision: 1 }), COMPANY_A, 'card_event'),
    eventRow(31, card('card:quiz:2', {}), COMPANY_A, 'card_event'),
  );
  const { events } = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
  const [named, newest] = toStoredCardEvents(events).slice(-2).map((event) => classifyCard(event));
  assert.equal(named.invalidPayload, false);
  assert.deepEqual(named.payload, {
    quiz_id: 'quiz:evening',
    quiz_name: 'Which class fits you?',
    state: 'draft',
    layout_name: 'One question',
    art_direction: 'Calm',
    look: { look: 'passed' },
  });
  assert.equal(pageOpenHref(toPageCardView('quiz', named.payload as QuizCardPayload)), '/q/quiz%3Aevening');
  assert.equal((newest.payload as { quiz_name: string }).quiz_name, 'Which class now?');
});

test("F77-A3: an audience card asks only while no later revision of the engine's stored set is confirmed", async () => {
  const db = new FakeDb();
  seedEngineChat(db);
  const content = { audiences: [{ name: 'Solo owners', tag: 'solo', reason: 'Half of the buyers.' }] };
  const set = (revision: number, status: string) => engineRecord('audience_set', 'set:run_prod_1', revision, { status });
  const card = (revision: number) =>
    eventRow(29 + revision, enginePageCard(1, T2, {
      event_id: `card:audience:${revision}`,
      card_kind: 'audience_plan',
      record: { kind: 'audience_plan', id: 'set:run_prod_1', revision },
      content,
    }), COMPANY_A, 'card_event');
  const answers = async () => {
    const { events } = await loadThreadView(prodDeps(db), OWNER_A, CHAT_A);
    return toStoredCardEvents(events)
      .filter((event) => event.card_kind === 'audience_plan')
      .map((event) => (classifyCard(event).payload as AudienceCardPayload).confirmed);
  };
  db.seed('records', set(1, 'proposed'));
  db.seed('events', card(1));
  assert.deepEqual(await answers(), [false]);
  db.seed('records', set(2, 'confirmed'));
  db.seed('events', card(2));
  assert.deepEqual(await answers(), [true, true]);
});
