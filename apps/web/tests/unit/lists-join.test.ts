import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { installFakeDom } from '../setup/fake-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import LeadsPage from '../../src/app/leads/page';
import PagesPage from '../../src/app/pages/page';
import QuizzesPage from '../../src/app/quizzes/page';
import TestsPage from '../../src/app/tests/page';
import { makeRecordsHandler } from '../../src/app/api/records/route-factory';
import { ChangesBar } from '../../src/components/changes/ChangesBar';
import { matchAppRoute } from '../../src/components/frame/access';
import { ListScreen } from '../../src/components/lists/ListScreens';
import { StoredList, readStoredList } from '../../src/components/lists/StoredList';
import { engineMoreSource, makeSetupRoute, makeSupabaseScreenPrefsStore } from '../../src/components/more/server';
import { setMemorySession } from '../../src/lib/auth/client';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SESSION_HEADER } from '../../src/lib/auth/session-constants';
import { SupabaseApprovalsStore } from '../../src/lib/approvals';
import {
  makeChangesHandlers,
  makeSupabaseChangesStore,
  undoFailedWords,
  type ChangesOverview,
  type PageUndoCommand,
} from '../../src/lib/changes';
import { decideThroughApprovals, engineChangesFeed } from '../../src/lib/changes-feed';
import { fetchSignedInCompanyId, loadListRows, type ListKind } from '../../src/lib/lists';
import { resolveEditorAddress } from '../../src/lib/preview';
import type { StoreSession } from '../../src/lib/store';
import { createSessionThreadDeps } from '../../src/lib/thread';

// LISTS: the list screens, Alerts, Ideas, Team, setup and the changes bar over
// the engine's stored records, through the real routes. Only the engine's
// answer, the database and the session check are stand-ins.

type Row = Record<string, any>;

const APP = 'https://app.example.com';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const SEAT_2 = 'a0000000-0000-4000-8000-000000000002';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const CHAT_A = '10000079-1111-4000-8000-000000000001';
const CHAT_2 = '10000079-1111-4000-8000-000000000002';
const T1 = '2026-12-22T14:30:00Z';
const T2 = '2026-12-22T14:40:00Z';
const PAGE = 'run-a:solo:A';

const scope = (company: string, run: string) => ({
  schema_version: '1.0',
  client_id: company,
  workspace_id: 'workspace-1',
  location_id: 'location-1',
  run_id: run,
});
const stored = (company: string, run: string, kind: string, record_id: string, revision: number, body: Row) => ({
  ...scope(company, run),
  kind,
  record_id,
  revision,
  body,
});
const pageRevision = (company: string, run: string, revision = 1) =>
  stored(company, run, 'page_revision', `${run}:solo:A`, revision, {
    page_key: 'solo',
    version: 'A',
    page_kind: 'opt_in',
    look_receipt: null,
    needs_look: true,
  });
const note = (revision: number, at: string, by: string, description: string, change_kind = 'change', page_key = 'solo') =>
  stored(A, 'run-a', 'page_history', `run-a:${page_key}:A:r${revision}`, 1, {
    page_key,
    version: 'A',
    revision,
    at,
    by,
    change_kind,
    description,
  });

function engineRecords(company: string, run: string): Record<string, Row[]> {
  return {
    page_revision: [pageRevision(company, run)],
    quiz: [stored(company, run, 'quiz', `${run}:quiz`, 1, { title: `Quiz of ${run}`, page_key: 'quiz', offered: true, built_at: T1 })],
    experiment: [
      {
        ...scope(company, run),
        experiment_id: `experiment-${run}`,
        revision: 1,
        state: 'collecting',
        route: { destination_id: 'destination-1', page_key: 'solo' },
        hypothesis: `Time beats money on ${run}.`,
        baseline: { version: 'A', revision: 1 },
        challenger: { version: 'B', revision: 1 },
        decision: null,
      },
    ],
    decision: [
      {
        ...scope(company, run),
        decision_id: `decision-${run}`,
        experiment_id: `experiment-${run}`,
        verdict: 'wait',
        reason: 'It is too early to say.',
        decided_at: T1,
      },
    ],
    assignment_outcome: [
      {
        ...scope(company, run),
        record_id: `line-${run}`,
        record_type: 'outcome',
        arm: 'B',
        outcome_key: `submission-${run}`,
        outcome_kind: 'registration',
        first_source: 'meta:ad-1',
        event_at: T1,
      },
    ],
    alert: [
      stored(company, run, 'alert', `${run}:slow_page:solo`, 1, {
        alert_kind: 'slow_page',
        page_key: 'solo',
        state: 'open',
        repeat_key: 'slow_page:solo',
        first_seen_at: T1,
        last_seen_at: T1,
        line: `The page of ${run} took more than 4 seconds.`,
      }),
    ],
    recommendation: [
      stored(company, run, 'recommendation', `${run}:next`, 1, {
        action: `Shorten the form of ${run}.`,
        reason: 'Half the people stop at the phone number.',
      }),
    ],
    binding: [{ ...scope(company, run), binding_id: `binding-${run}`, ad_account_id: 'act-1' }],
    offer: [stored(company, run, 'offer', run, 1, { name: 'Offer' })],
    audience_set: [],
    tracking_plan: [],
    page_history: [],
  };
}

// The stand-in engine: what api/engine.py answers, by company.
let engine: Record<string, Record<string, Row[]>>;
let commands: Row[];
let result: (command: Row) => Row;
let leak = false;
let engineDown = false;
let routes: Record<string, (request: Request) => Promise<Response>>;
const realFetch = globalThis.fetch;
const oldEnv = { address: process.env.APP_ADDRESS, secret: process.env.UFA_ENGINE_SECRET };

beforeEach(() => {
  engine = { [A]: engineRecords(A, 'run-a'), [B]: engineRecords(B, 'run-b') };
  commands = [];
  result = () => ({ state: 'failed', message: 'No stand-in answer.' });
  leak = false;
  engineDown = false;
  process.env.APP_ADDRESS = APP;
  process.env.UFA_ENGINE_SECRET = 'standin';
  routes = { '/api/records': records };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), APP);
    if (url.pathname !== '/api/engine') return routes[url.pathname](new Request(url, init));
    if (engineDown) return new Response('{}', { status: 503 });
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer standin');
    const body = JSON.parse(String(init?.body));
    if (body.op === 'command') {
      commands.push(body);
      return Response.json(result(body.command));
    }
    assert.equal(body.op, 'records');
    const companies = leak ? [A, B] : [body.company_id];
    return Response.json({ records: companies.flatMap((id) => body.kinds.flatMap((kind: string) => engine[id][kind] ?? [])) });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setMemorySession(null);
  for (const [name, value] of [['APP_ADDRESS', oldEnv.address], ['UFA_ENGINE_SECRET', oldEnv.secret]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const verifier: SessionVerifier = {
  async verify(token) {
    const seat = ({ 'token-a': [A, USER_A], 'token-a2': [A, SEAT_2], 'token-b': [B, USER_B] } as Record<string, string[]>)[token];
    if (!seat) return { ok: false };
    return { ok: true, claims: { company_id: seat[0], owner_id: seat[1], role: 'owner', expires_at: '2026-12-23T13:00:00Z', app_on: true } };
  },
};

// A stand-in for the few database calls these joins make.
class FakeDb {
  tables: Record<string, Row[]> = {
    chats: [{ id: CHAT_A, company_id: A, title: 'Chat', state: 'idle', hidden: false, created_at: T1, updated_at: T1 }],
    chat_campaign_links: [{ company_id: A, chat_id: CHAT_A, run_id: 'run-a', linked_at: T1 }],
    screen_prefs: [],
    approvals: [],
    events: [],
    records: [],
    turns: [],
    chat_turns: [],
    jobs: [],
    caf_connections: [{ company_id: A, state: 'linked' }],
    paired_boxes: [{ company_id: A, revoked_at: null }],
  };
  schema() {
    return this;
  }
  from(table: string) {
    const tests: Array<(row: Row) => boolean> = [];
    let window: [number, number] = [0, Infinity];
    const rows = () => this.tables[table].filter((row) => tests.every((check) => check(row))).slice(...window);
    const query: Row = {
      select: () => query,
      order: () => query,
      range: (from: number, to: number) => ((window = [from, to + 1]), query),
      eq: (column: string, value: unknown) => (tests.push((row) => row[column] === value), query),
      in: (column: string, values: unknown[]) => (tests.push((row) => values.includes(row[column])), query),
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      upsert: async (value: Row) => {
        const found = this.tables[table].find((row) => row.company_id === value.company_id && row.user_id === value.user_id);
        if (found) Object.assign(found, value);
        else this.tables[table].push({ ...value });
        return { error: null };
      },
      update: (value: Row) => {
        const found = rows;
        query.maybeSingle = async () => {
          const row = found()[0];
          return { data: row ? Object.assign(row, value) : null, error: null };
        };
        return query;
      },
      then: (done: (answer: Row) => unknown) => done({ data: rows(), error: null }),
    };
    return query;
  }
  client() {
    return this as unknown as SupabaseClient;
  }
}

const records = makeRecordsHandler(
  () => verifier,
  () => engineMoreSource(new FakeDb().client()),
);
const get = (kind: string, headers: Record<string, string> = { [SESSION_HEADER]: 'token-a' }) =>
  records(new Request(`${APP}/api/records?kind=${kind}`, { headers }));

const LISTS: Array<[ListKind, string, string]> = [
  ['pages', 'run-a:solo:A', 'run-b'],
  ['quizzes', 'Quiz of run-a', 'run-b'],
  ['tests', 'Time beats money on run-a.', 'run-b'],
  ['leads', 'run-a', 'run-b'],
];

test('each list renders one stored row of its own company and none of another', async () => {
  for (const [kind, own, foreign] of LISTS) {
    const response = await get(kind);
    assert.equal(response.status, 200, kind);
    const body = await response.json();
    const rows = await loadListRows(kind, { company_id: A, records: body });
    assert.equal(rows.length, 1, `${kind} has its one row`);
    const html = renderToStaticMarkup(createElement(ListScreen, { kind, company_id: A, records: body }));
    assert.ok(html.includes(own), `${kind} shows its own row`);
    assert.ok(!html.includes(foreign), `${kind} shows nothing of the other company`);
  }
});

test('SEEIT: a stored page shows its phone and desktop picture and its look, and none of another company', async () => {
  for (const [company, run] of [[A, 'run-a'], [B, 'run-b']]) {
    const folder = `runs/${company}/${run}/solo/A`;
    Object.assign(engine[company].page_revision[0].body, {
      pictures: [{ view: 'phone', file: `${folder}/r1-phone.png` }, { view: 'desktop', file: `${folder}/r1-desktop.png` }],
      look_receipt: { status: 'failed', round: 2, failing_lines: [`The button of ${run} is hard to see.`] },
      design_record: { layout: 'Split hero', direction: 'Warm paper' },
    });
  }
  const body = await (await get('pages')).json();
  const html = renderToStaticMarkup(createElement(ListScreen, { kind: 'pages', company_id: A, records: body }));
  assert.ok(html.includes(`data-picture-ref="${PAGE}:r1:phone"`));
  assert.ok(html.includes(`data-picture-ref="${PAGE}:r1:desktop"`));
  for (const words of ['Look: round 2 of 3', 'The button of run-a is hard to see.', 'Split hero', 'Warm paper', '>Blocked<']) {
    assert.ok(html.includes(words), words);
  }
  assert.ok(!html.includes('run-b'));

  const foreign = renderToStaticMarkup(
    createElement(ListScreen, { kind: 'pages', company_id: A, records: { records: engine[B].page_revision } }),
  );
  assert.ok(!foreign.includes('data-picture-ref') && !foreign.includes('run-b'));

  delete engine[A].page_revision[0].body.pictures;
  const bare = renderToStaticMarkup(
    createElement(ListScreen, { kind: 'pages', company_id: A, records: { records: engine[A].page_revision } }),
  );
  assert.ok(bare.includes('No phone picture stored.') && !bare.includes('data-picture-ref'));
});

test('SEEIT: a look blocked by an automatic fail alone shows its reason on the Pages screen', async () => {
  engine[A].page_revision[0].body.look_receipt = {
    status: 'blocked',
    round: 3,
    failing_lines: [],
    automatic_fails: ['look 1: a face is distorted'],
  };
  const body = await (await get('pages')).json();
  const html = renderToStaticMarkup(createElement(ListScreen, { kind: 'pages', company_id: A, records: body }));
  assert.ok(html.includes('Look: blocked'));
  assert.ok(html.includes('look 1: a face is distorted'));
});

test('the four pages mount the screen that reads the stored records', async () => {
  for (const [Page, kind] of [[PagesPage, 'pages'], [QuizzesPage, 'quizzes'], [TestsPage, 'tests'], [LeadsPage, 'leads']] as const) {
    const screen = await Page({});
    assert.equal(screen.type, StoredList, kind);
    assert.equal(screen.props.kind, kind);
  }
});

test('an engine that hands over another company\'s record shows nothing at all', async () => {
  leak = true;
  for (const [kind] of LISTS) {
    const response = await get(kind);
    assert.equal(response.status, 502, kind);
    assert.ok(!(await response.text()).includes('run-'), kind);
  }
});

test('the records route needs a session, takes the company from it only, and knows its lists', async () => {
  assert.equal((await get('pages', {})).status, 401);
  assert.equal((await get('pages', { [SESSION_HEADER]: 'unknown' })).status, 401);
  assert.equal((await get('pages', { 'x-fs-frame': '1', cookie: 'ufa_session=token-a' })).status, 401, 'no cookie in a frame');
  assert.equal((await get('secrets')).status, 400);
  const named = await (await get(`pages&company_id=${B}`)).json();
  assert.deepEqual(named.records.map((record: Row) => record.client_id), [A]);
});

test('in the frame a page reads its list with the session this page holds in memory', async () => {
  const seen: string[] = [];
  routes['/api/session'] = async (request) => {
    seen.push(request.headers.get(SESSION_HEADER) ?? '');
    return Response.json({ company: { company_id: A } });
  };
  setMemorySession({ token: 'token-a' } as Parameters<typeof setMemorySession>[0]);
  const { apiFetch } = await import('../../src/lib/auth/client');
  assert.equal(await fetchSignedInCompanyId(apiFetch, true), A);
  assert.deepEqual(seen, ['token-a']);
  const rows = await loadListRows('pages', { company_id: A, read: readStoredList });
  assert.deepEqual(rows.map((row) => row.row_id), [PAGE]);
  engineDown = true;
  await assert.rejects(async () => loadListRows('pages', { company_id: A, read: readStoredList }));
});

test('Alerts, Ideas and Team show the stored records of the signed-in company', async () => {
  const { alerts } = await (await get('alerts')).json();
  assert.deepEqual(alerts, [
    {
      alert_id: 'run-a:slow_page:solo',
      occurred_at: T1,
      happened: 'The page of run-a took more than 4 seconds.',
      to_do: 'Winner decisions on page solo are frozen. The campaign agent is fixing it.',
    },
  ]);
  const { ideas } = await (await get('ideas')).json();
  assert.deepEqual(ideas.map((idea: Row) => idea.words), ['Shorten the form of run-a.']);
  const { team } = await (await get('team')).json();
  assert.deepEqual(team.doors.map((door: Row) => [door.door_id, door.linked]), [
    ['chat_on_box', true],
    ['telegram', false],
    ['claude_nine', false],
  ]);
  const other = await (await get('team', { [SESSION_HEADER]: 'token-b' })).json();
  assert.equal(other.team.has_records, false, 'company B has no paired box');
  engineDown = true;
  assert.equal((await get('alerts')).status, 502, 'an engine that is down is never "no alerts"');
});

test('setup progress counts stored records, and a silent engine leaves the look and menu alone', async () => {
  const db = new FakeDb();
  db.tables.approvals.push({ company_id: A, status: 'approved' }, { company_id: B, status: 'approved' });
  const route = makeSetupRoute(() => ({
    verifier,
    prefsStore: makeSupabaseScreenPrefsStore(db.client()),
    setupSource: engineMoreSource(db.client()),
  }));
  const ask = () => route.get(new Request(`${APP}/api/setup`, { headers: { [SESSION_HEADER]: 'token-a' } }));
  const { setup } = await (await ask()).json();
  assert.deepEqual(
    setup.steps.filter((step: Row) => step.done).map((step: Row) => step.id),
    ['convert_and_flow', 'ad_accounts', 'first_page_drafted', 'first_yes_given'],
  );
  // A day whose sources were all missing reconciled nothing; a day with one real reading did.
  const day = (record_id: string, total: number | null) =>
    stored(A, 'run-a', 'daily_reconciliation', record_id, 1, {
      sources: [
        { name: 'convert_and_flow', state: 'missing', read_at: null, total: null },
        { name: 'meta', state: total === null ? 'missing' : 'fresh', read_at: total === null ? null : T1, total },
      ],
    });
  const lastSteps = async () => (await (await ask()).json()).setup.steps.slice(6).map((step: Row) => step.done);
  engine[A].daily_reconciliation = [day('day-1', null)];
  db.tables.screen_prefs.push({ company_id: B, user_id: USER_B, setup_progress_seen: ['first_report_read'] });
  assert.deepEqual(await lastSteps(), [false, false], 'nothing read yet, and the other company\'s report does not count');
  engine[A].daily_reconciliation.push(day('day-2', 0));
  db.tables.screen_prefs.push({ company_id: A, user_id: USER_A, look: 'dark', menu_width: 'rail', dismissed_tips: [] });
  const read = await route.patch(
    new Request(`${APP}/api/setup`, {
      method: 'PATCH',
      headers: { [SESSION_HEADER]: 'token-a' },
      body: JSON.stringify({ report_read: true }),
    }),
  );
  assert.equal(read.status, 200);
  assert.deepEqual(await lastSteps(), [true, true]);
  engineDown = true;
  const silent = await ask();
  assert.equal(silent.status, 200);
  const body = await silent.json();
  assert.equal(body.setup, null);
  assert.equal(body.prefs.look, 'dark');
});

// ---------------------------------------------------------------------------
// The changes bar
// ---------------------------------------------------------------------------

function changesWorld() {
  const db = new FakeDb();
  const client = db.client();
  const thread = createSessionThreadDeps({ url: APP, publicKey: '', token: '', client, engineClient: client });
  const feed = engineChangesFeed(client, thread);
  // What F107's decision set going and told the engine.
  const decisions: { ran: string[]; events: string[]; failing: boolean } = { ran: [], events: [], failing: false };
  const decide = decideThroughApprovals(() => ({
    store: new SupabaseApprovalsStore(client),
    runApprovedAction: (approval) => {
      if (decisions.failing) throw new Error('stand-in failure');
      decisions.ran.push(`${approval.approval_id} ${approval.status}`);
    },
    approvalEvents: { emit: (approval) => void decisions.events.push(`${approval.approval_id} ${approval.status}`) },
  }));
  const handlers = makeChangesHandlers(() => ({
    verifier,
    storeFor: (session: StoreSession) => makeSupabaseChangesStore(client, session, feed, decide),
    now: () => new Date('2026-12-23T12:00:00Z'),
  }));
  // Revision 1 was built by the agent (a card, no note); 2 and 3 have notes.
  db.tables.events.push({
    client_id: A,
    seq: 1,
    run_id: 'run-a',
    kind: 'card_event',
    text: JSON.stringify({
      ...scope(A, 'run-a'),
      event_id: 'card-1',
      event_type: 'card',
      card_kind: 'page',
      occurred_at: T1,
      title: 'Page solo is drafted',
      record: { kind: 'page', id: PAGE, revision: 1 },
    }),
  });
  engine[A].quiz = [];
  engine[A].page_revision = [pageRevision(A, 'run-a', 3)];
  engine[A].page_history = [note(2, T2, 'owner_app', 'Changed the headline'), note(3, T2, 'agent', 'Moved the form up')];
  // The engine's page.undo: the next revision, with a note of its own.
  result = (command) => {
    const revision = command.inputs.revision + 1;
    engine[A].page_revision = [pageRevision(A, 'run-a', revision)];
    engine[A].page_history.push(note(revision, '2026-12-23T12:00:00Z', 'owner_app', `Revision ${command.inputs.undo_point} was put back`, 'restore'));
    return { state: 'done', message: 'Put back.', details: { revision } };
  };
  const call = async (body?: Row, token = 'token-a', chat = CHAT_A) => {
    const headers = { [SESSION_HEADER]: token, 'content-type': 'application/json' };
    const response = body
      ? await handlers.post(new Request(`${APP}/api/changes`, { method: 'POST', headers, body: JSON.stringify(body) }))
      : await handlers.get(new Request(`${APP}/api/changes?chat_id=${chat}`, { headers }));
    return { status: response.status, body: await response.json() };
  };
  // As the bar does it: the later lines are named first and go with the yes.
  const undo = async (revision: number) => {
    const ask = { action: 'undo_line', chat_id: CHAT_A, change_id: `${PAGE}:r${revision}` };
    const { body } = await call(ask);
    const later_change_ids = (body.preview?.later_lines ?? []).map((line: Row) => line.change_id);
    return call({ ...ask, confirmed: true, later_change_ids });
  };
  return { db, feed, call, undo, decisions };
}

const publishAsk = (over: Row = {}): Row => ({
  company_id: A,
  approval_id: 'approval-1',
  location_id: 'location-1',
  run_id: 'run-a',
  status: 'pending',
  request: {
    kind: 'publish',
    action: 'page.publish',
    object: { kind: 'page', id: PAGE, revision: 3 },
    plan: 'Publish page solo',
    audience: 'Solo owners',
    amount: null,
    expires_at: '2026-12-30T12:00:00Z',
    undo: 'The earlier page goes back in.',
    ...over,
  },
  publish_detail: { pages: [] },
});

const SESSION_A: StoreSession = { companyId: A, userId: USER_A, role: 'owner' };
const words = (answer: { body: Row }) => answer.body.overview.lines.map((line: Row) => [line.revision, line.by_label, line.what]);

test('the changes bar lists page revisions of its chat, and accept is remembered', async () => {
  const { db, call } = changesWorld();
  const listed = await call();
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(words(listed), [
    [1, 'agent', 'Page solo is drafted'],
    [2, 'you', 'Changed the headline'],
    [3, 'agent', 'Moved the form up'],
  ]);
  assert.equal((await call(undefined, 'token-b')).status, 404, 'another company has no such chat');

  const accepted = await call({ action: 'accept', chat_id: CHAT_A });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(words(await call()), []);
  assert.equal(db.tables.chats[0].change_mark.marker.action, 'accept');
  assert.equal(commands.length, 0, 'accept sends the engine nothing');
});

test('a pending publish approval puts the page\'s changes under "goes live", a decided one takes them off', async () => {
  const { db, call } = changesWorld();
  const approval: Row = {
    company_id: A,
    approval_id: 'approval-1',
    location_id: 'location-1',
    run_id: 'run-a',
    status: 'pending',
    request: {
      kind: 'publish',
      action: 'page.publish',
      object: { kind: 'page', id: PAGE, revision: 2 },
      plan: 'Publish page solo',
      audience: 'Solo owners',
      amount: null,
      expires_at: '2026-12-30T12:00:00Z',
      undo: 'The earlier page goes back in.',
    },
    publish_detail: { pages: [] },
  };
  db.tables.approvals.push(approval);
  const pending = await call();
  assert.equal(pending.body.overview.go_live_count, 2, JSON.stringify(pending.body));
  assert.equal(pending.body.overview.draft_count, 1, 'revision 3 came after the approval');
  Object.assign(approval, { status: 'approved', decided_by: { kind: 'owner', id: USER_A }, decided_at: T2, decided_in: 'app' });
  assert.deepEqual(words(await call()).map((line: unknown[]) => line[0]), [3]);
});

test('F79: work approved in chat stays off the bar when a later publish request is open, and Discard leaves it', async () => {
  const { db, call } = changesWorld();
  const page = (revision: number) => ({ object: { kind: 'page', id: PAGE, revision } });
  db.tables.approvals.push(
    { ...publishAsk(page(3)), approval_id: 'approval-2' },
    { ...publishAsk(page(2)), status: 'approved', decided_by: { kind: 'owner', id: USER_A }, decided_at: T2, decided_in: 'app' },
  );
  assert.deepEqual(words(await call()).map((line: unknown[]) => line[0]), [3]);
  const done = await call({ action: 'discard', chat_id: CHAT_A });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(commands.map(({ command }) => command.inputs.undo_point), [2], 'the approved revision 2 is put back, not undone');
  assert.deepEqual(db.tables.approvals.map((row: Row) => row.status), ['changes_requested', 'approved']);
});

test('undo sends one page.undo, its own revision is not a new change, and a second undo still works', async () => {
  const { call, undo } = changesWorld();

  const first = await undo(3);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(commands[0].company_id, A);
  const sent = commands[0].command;
  assert.equal(sent.client_id, A);
  assert.equal(sent.binding_id, 'binding-run-a');
  assert.deepEqual(sent.target, { kind: 'page', id: PAGE });
  assert.equal(sent.expected_revision, 3);
  assert.deepEqual(sent.inputs, { page_key: 'solo', version: 'A', revision: 3, undo_point: 2 });
  assert.deepEqual(words(await call()).map((line: unknown[]) => line[0]), [1, 2]);

  assert.equal((await undo(2)).status, 200);
  assert.deepEqual(commands[1].command.inputs, { page_key: 'solo', version: 'A', revision: 4, undo_point: 1 });
  assert.deepEqual(words(await call()).map((line: unknown[]) => line[0]), [1]);
});

test('discard puts the page back and leaves an empty bar; refusals change nothing', async () => {
  const { db, feed, call } = changesWorld();
  engine[A].page_revision = [pageRevision(A, 'run-a', 9)];
  const stale = await call({ action: 'discard', chat_id: CHAT_A });
  assert.equal(stale.status, 409, 'a newer revision nobody listed is never undone');
  assert.equal(commands.length, 0);

  engine[A].page_revision = [pageRevision(A, 'run-a', 3)];
  const works = result;
  result = () => ({ state: 'refused', message: 'That undo point is not stored.' });
  const refused = await call({ action: 'discard', chat_id: CHAT_A });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.message, 'That undo point is not stored.');
  assert.equal(db.tables.chats[0].change_mark, undefined, 'no mark is kept for an undo that did not happen');

  // Only the notes: revision 1 has no undo point of its own.
  db.tables.events.length = 0;
  result = works;
  const done = await call({ action: 'discard', chat_id: CHAT_A });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(words(await call()), []);

  const support = { ...SESSION_A, role: 'support' } as StoreSession;
  const { marker } = db.tables.chats.at(0)!.change_mark; // the check above told TypeScript that chats[0] has none
  await assert.rejects(feed.saveMarker(support, marker), /read-only/);
});

// In the cloud Skill 71 is not there, so every page.undo answers 'running' and a heavy job does it later.
function queuedUndoWorld() {
  const world = changesWorld();
  const { jobs, events } = world.db.tables;
  result = () => {
    const id = `30000000-0000-4000-8000-00000000000${jobs.length + 1}`;
    jobs.push({ id, company_id: A, state: 'queued' });
    return { state: 'running', message: 'This takes a while, so it is being worked on now.', details: { job_id: id } };
  };
  const card = (revision: number) =>
    events.push({
      ...events[0],
      seq: events.length + 1,
      text: JSON.stringify({ ...JSON.parse(events[0].text), event_id: `card-r${revision}`, record: { kind: 'page', id: PAGE, revision } }),
    });
  const revisions = async () => words(await world.call()).map((line: unknown[]) => line[0]);
  return { ...world, jobs, card, revisions };
}

test('a queued undo is accepted, holds the page until its job is over, and its restore is not a new change', async () => {
  const { db, jobs, card, undo, revisions } = queuedUndoWorld();
  const first = await undo(3);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(commands.length, 1);
  assert.deepEqual(db.tables.chats[0].change_mark.undone, [`${PAGE}:r4`]);
  assert.deepEqual(await revisions(), [1, 2]);

  for (const state of ['queued', 'running', 'waiting']) {
    jobs[0].state = state;
    const early = await undo(2);
    assert.equal(early.status, 409, state);
    assert.match(early.body.message, /earlier undo of this page is still being done/);
  }
  assert.equal(commands.length, 1, 'nothing is sent while the first undo is open');

  // The job writes the revision, its restore note and its page card.
  engine[A].page_revision = [pageRevision(A, 'run-a', 4)];
  engine[A].page_history.push(note(4, '2026-12-23T12:05:00Z', 'owner_app', 'Revision 2 was put back', 'restore'));
  card(4);
  jobs[0].state = 'done';
  assert.deepEqual(await revisions(), [1, 2]);
  assert.equal((await undo(2)).status, 200);
  assert.deepEqual(commands[1].command.inputs, { page_key: 'solo', version: 'A', revision: 4, undo_point: 1 });
});

test('a queued undo that fails later puts its lines back and says so; the next decision takes both away', async () => {
  for (const state of ['failed', 'stopped', 'done', 'gone']) {
    const { db, jobs, undo, revisions, call } = queuedUndoWorld();
    const first = await undo(2);
    assert.equal(first.body.overview.undo_open, true);
    assert.equal(undoFailedWords(first.body.overview), null);
    assert.deepEqual(await revisions(), [1]);

    // 'done' with no restore note: the engine refused the undo inside the job.
    if (state === 'gone') jobs.length = 0;
    else jobs[0].state = state;
    const { overview } = (await call()).body;
    assert.deepEqual(overview.lines.map((line: Row) => [line.revision, line.undo_failed]), [[1, false], [2, true], [3, true]], state);
    assert.equal(overview.undo_open, false);
    const line = 'The undo did not work on solo, version A. The page is unchanged, and its changes are back in this list.';
    assert.equal(undoFailedWords(overview), line);
    const bar = renderToStaticMarkup(createElement(ChangesBar, { chat_id: CHAT_A, overview }));
    assert.match(bar, new RegExp(`role="alert"[^>]*>${line}`));
    assert.equal(undoFailedWords((await call()).body.overview), line, 'it is still said when the page is opened again');
    assert.deepEqual(db.tables.chats[0].change_mark.jobs, {}, 'a finished job is not read again');

    assert.equal((await call({ action: 'accept', chat_id: CHAT_A })).status, 200);
    assert.deepEqual((await call()).body.overview.lines, []);
  }
});

test('a line put back can be undone again, alone, and the restore that works leaves no notice', async () => {
  const { jobs, undo, revisions, call } = queuedUndoWorld();
  await undo(2);
  jobs[0].state = 'failed';
  assert.deepEqual(await revisions(), [1, 2, 3]);
  assert.equal((await undo(3)).status, 200);
  const between = (await call()).body.overview;
  assert.deepEqual(between.lines.map((line: Row) => [line.revision, line.undo_failed]), [[1, false], [2, true]]);
  engine[A].page_revision = [pageRevision(A, 'run-a', 4)];
  engine[A].page_history.push(note(4, '2026-12-23T12:05:00Z', 'owner_app', 'Revision 2 was put back', 'restore'));
  jobs[1].state = 'done';
  assert.deepEqual(await revisions(), [1, 2]);
  assert.equal((await undo(2)).status, 200);
  assert.equal(undoFailedWords((await call()).body.overview), null);
});

test('a second undo sent before the first failure was seen brings back the lines of both when it fails too', async () => {
  const { feed, jobs, undo, revisions } = queuedUndoWorld();
  await undo(3);
  jobs[0].state = 'failed';
  const command = { ...commands[0].command, inputs: { page_key: 'solo', version: 'A', revision: 3, undo_point: 1 } };
  await feed.queueUndo(SESSION_A, command as PageUndoCommand, [`${PAGE}:r2`]);
  assert.deepEqual(await revisions(), [1, 2], 'the newer undo is still open');
  jobs[1].state = 'failed';
  assert.deepEqual(await revisions(), [1, 2, 3]);
});

test('a failed undo job does not block its page', async () => {
  const { jobs, undo } = queuedUndoWorld();
  assert.equal((await undo(3)).status, 200);
  jobs[0].state = 'failed';
  const again = await undo(2);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(commands[1].command.expected_revision, 3);
  assert.deepEqual(commands[1].command.inputs, { page_key: 'solo', version: 'A', revision: 3, undo_point: 1 });
  assert.equal((await undo(1)).status, 400, 'the first revision has nothing before it');
});

test('another change that took the number of a refused undo is listed and is not taken for the undo', async () => {
  const { jobs, undo, revisions } = queuedUndoWorld();
  assert.equal((await undo(3)).status, 200);
  const before = await revisions();
  engine[A].page_revision = [pageRevision(A, 'run-a', 4)];
  jobs[0].state = 'failed';
  assert.equal((await undo(2)).status, 409, 'a revision that is not the undo is a newer change');
  assert.deepEqual(await revisions(), [...before, 3], 'the line of the refused undo is back');
  engine[A].page_history.push(note(4, '2026-12-23T12:05:00Z', 'agent', 'Changed the button'));
  assert.deepEqual(await revisions(), [...before, 3, 4]);
});

test('a discard over two pages queues one undo per page, keeps the mark and answers the open approval', async () => {
  const { db, call, revisions } = queuedUndoWorld();
  const second = pageRevision(A, 'run-a', 2);
  engine[A].page_revision.push({ ...second, record_id: 'run-a:thanks:A', body: { ...second.body, page_key: 'thanks' } });
  engine[A].page_history.push(note(2, T2, 'agent', 'Shortened the thanks', 'change', 'thanks'));
  db.tables.approvals.push(publishAsk());

  const done = await call({ action: 'discard', chat_id: CHAT_A });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(commands.map(({ command }) => command.target.id).sort(), [PAGE, 'run-a:thanks:A']);
  assert.deepEqual(done.body.result.request_changes, ['approval-1']);
  assert.equal(db.tables.approvals[0].status, 'changes_requested');
  const mark = db.tables.chats[0].change_mark;
  assert.equal(mark.marker.action, 'discard');
  assert.deepEqual([...mark.undone].sort(), [`${PAGE}:r4`, 'run-a:thanks:A:r3']);
  assert.deepEqual(await revisions(), []);

  // One page is put back and the other is not: only the other's lines return, as drafts.
  engine[A].page_history.push(note(3, '2026-12-23T12:05:00Z', 'owner_app', 'Revision 1 was put back', 'restore', 'thanks'));
  for (const job of db.tables.jobs) {
    job.state = commands[db.tables.jobs.indexOf(job)].command.target.id === PAGE ? 'failed' : 'done';
  }
  const { overview } = (await call()).body;
  assert.deepEqual(overview.lines.map((line: Row) => [line.item_id, line.revision]), [1, 2, 3].map((revision) => [PAGE, revision]));
  assert.equal(overview.go_live_count, 0, 'the answered request is not open again');
});

test('F82 and F83: the editor reads the media library and one page\'s Version B, with nothing of another company', async () => {
  const upload = (company: string, run: string, id: string, state = 'complete') =>
    stored(company, run, 'media_upload', `media-upload-${id}`, 1, {
      state,
      location_id: 'location-1',
      picture: { media_id: id, file: `runs/${run}/${id}.png`, sha256: '0'.repeat(64), address: `https://media.example.com/${id}.png` },
      media: { file_id: id, name: `${id}.png` },
    });
  engine[A].media_upload = [upload(A, 'run-a', 'media-1'), upload(A, 'run-a', 'media-2', 'submitted')];
  engine[B].media_upload = [upload(B, 'run-b', 'media-9')];
  assert.deepEqual(await (await get('media')).json(), {
    ok: true,
    pictures: [{ media_ref: 'media-1', caption: 'media-1.png', picture_url: 'https://media.example.com/media-1.png' }],
  });

  const versions = async (page = PAGE) => (await get(`versions&page=${encodeURIComponent(page)}`)).json();
  engine[A].approval = [
    stored(A, 'run-a', 'approval', 'approval-1', 1, {
      approval_id: 'approval-1',
      request: { kind: 'publish', object: { kind: 'page', id: 'run-a:solo:B', revision: 2 } },
    }),
  ];
  assert.deepEqual(await versions(), { ok: true, records: [], drafts: { 'approval-1': 'run-a:solo:B' } }, 'no stored idea, none invented');

  const idea = (code: string, sha256: string) => ({ idea: code, reason: `Reason of ${code}.`, sha256, file: 'version-b.json' });
  engine[A].page_revision.push(stored(A, 'run-a', 'page_revision', 'run-a:solo:B', 2, { version_b: idea('B1', 'new') }));
  engine[A].experiment[0].version_b = idea('B0', 'old');
  assert.deepEqual((await versions()).records, [{ idea: 'B1', reason: 'Reason of B1.' }], 'the last test\'s result is not this idea\'s');
  engine[A].experiment[0].version_b = idea('B1', 'new');
  assert.deepEqual((await versions()).records, [
    { idea: 'B1', reason: 'Reason of B1.' },
    { verdict: 'wait', reason: 'It is too early to say.' },
  ]);
  assert.deepEqual(await versions('run-a:other:A'), { ok: true, records: [], drafts: {} });
  assert.equal((await get('versions&page=quiz_1')).status, 400);
});

test('work accepted by one seat or in one chat is not listed for another seat or in another chat', async () => {
  const { db, call } = changesWorld();
  db.tables.chats.push({ ...db.tables.chats[0], id: CHAT_2 });
  db.tables.chat_campaign_links.push({ company_id: A, chat_id: CHAT_2, run_id: 'run-a', linked_at: T1 });
  const everywhere = async () => [
    words(await call()).length,
    words(await call(undefined, 'token-a2')).length,
    words(await call(undefined, 'token-a', CHAT_2)).length,
  ];
  // The first card carries no chat, so both chats of the campaign list all three.
  assert.deepEqual(await everywhere(), [3, 3, 3]);
  assert.equal((await call({ action: 'accept', chat_id: CHAT_A })).status, 200);
  assert.deepEqual(await everywhere(), [0, 0, 0]);

  // A new change is new everywhere, and a discard by the other seat in the other chat stops at the accepted work.
  engine[A].page_revision = [pageRevision(A, 'run-a', 4)];
  engine[A].page_history.push(note(4, '2026-12-22T15:00:00Z', 'agent', 'Changed the button'));
  assert.deepEqual(await everywhere(), [1, 1, 1]);
  const done = await call({ action: 'discard', chat_id: CHAT_2 }, 'token-a2');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(commands[0].command.inputs.undo_point, 3);
  assert.deepEqual(await everywhere(), [0, 0, 0], 'the restore is nobody\'s new change');
});

test('an undo that is still being done or fails counts for every chat of the campaign', async () => {
  const { db, jobs, undo, call } = queuedUndoWorld();
  db.tables.chats.push({ ...db.tables.chats[0], id: CHAT_2 });
  db.tables.chat_campaign_links.push({ company_id: A, chat_id: CHAT_2, run_id: 'run-a', linked_at: T1 });
  const inOther = async () => words(await call(undefined, 'token-a', CHAT_2)).map((line: unknown[]) => line[0]);
  assert.equal((await undo(3)).status, 200);
  assert.deepEqual(await inOther(), [1, 2]);
  const second = { action: 'undo_line', chat_id: CHAT_2, change_id: `${PAGE}:r2`, confirmed: true };
  assert.equal((await call(second)).body.refusal, 'decision_conflict', 'one undo of a page at a time');
  jobs[0].state = 'failed';
  assert.deepEqual(await inOther(), [1, 2, 3]);
});

test('a quiz drafted, a test set up and a picture made are listed and counted, each with its own link', async () => {
  const { call } = changesWorld();
  engine[A].quiz = [
    stored(A, 'run-a', 'quiz', 'run-a:quiz', 2, {
      title: 'Which bread are you',
      built_at: T1,
      page_revision: { record_id: 'run-a:quiz:A', revision: 4 },
    }),
    stored(A, 'run-other', 'quiz', 'run-other:quiz', 1, {
      title: 'Not this chat',
      built_at: T1,
      page_revision: { record_id: 'run-other:quiz:A', revision: 1 },
    }),
  ];
  engine[A].experiment_plan = [
    stored(A, 'run-a', 'experiment_plan', 'run-a:exp-1:plan', 1, { experiment_id: 'exp-1', page_key: 'solo', frozen_at: T2 }),
  ];
  const picture = (id: string, made: Row | null) =>
    stored(A, 'run-a', 'media_upload', `media-upload-${id}`, 1, { picture: made, media: { name: 'Loaf on a table' }, stored_at: T2 });
  engine[A].media_upload = [picture('1', { media_id: 'media-1', file: 'a.png' }), picture('2', null)];
  const { overview } = (await call()).body;
  assert.equal(overview.count, 6);
  assert.deepEqual(
    overview.lines.filter((line: Row) => line.item_kind !== 'page').map((line: Row) => [line.item_kind, line.item_name, line.href, line.can_undo]),
    [
      ['quiz', 'Which bread are you', '/q/run-a%3Aquiz', false],
      ['picture', 'Loaf on a table', `/c/${CHAT_A}?picture=media-1`, false],
      ['experiment', 'Test on solo', '/tests?experiment=exp-1', false],
    ],
  );
  assert.equal((await call({ action: 'accept', chat_id: CHAT_A })).status, 200);
  assert.equal((await call()).body.overview.count, 0);
});

test('F79: a test line opens the Tests screen on the test it names, and on no other', async () => {
  const { call } = changesWorld();
  const [first] = engine[A].experiment;
  engine[A].experiment = ['exp-1', 'exp-10'].map((experiment_id) => ({ ...first, experiment_id }));
  engine[A].experiment_plan = [
    stored(A, 'run-a', 'experiment_plan', 'run-a:exp-1:plan', 1, { experiment_id: 'exp-1', page_key: 'solo', frozen_at: T2 }),
  ];
  const line = (await call()).body.overview.lines.find((one: Row) => one.item_kind === 'experiment');
  const address = new URL(line.href, APP);
  assert.equal(matchAppRoute(address.pathname)?.slot, 'screen:tests');
  const records = await (await get('tests')).json();
  const drawn = async (query: Record<string, string>) => {
    const { props } = await TestsPage({ searchParams: Promise.resolve(query) });
    const html = renderToStaticMarkup(createElement(ListScreen, { ...props, company_id: A, records }));
    return { shown: [...html.matchAll(/data-test-id="([^"]+)"/g)].map((found) => found[1]), html };
  };
  const named = await drawn(Object.fromEntries(address.searchParams));
  assert.deepEqual(named.shown, ['exp-1']);
  assert.match(named.html, /href="\/tests"[^>]*>Show all tests</);
  assert.deepEqual((await drawn({})).shown, ['exp-1', 'exp-10']);
});

test('a line of version B opens version B of the page in the editor', async () => {
  const { call } = changesWorld();
  const change = note(4, T2, 'agent', 'Changed B');
  engine[A].page_history = [{ ...change, body: { ...change.body, version: 'B' } }];
  const line = (await call()).body.overview.lines.find((one: Row) => one.what === 'Changed B');
  const address = new URL(line.href, APP);
  const route = matchAppRoute(address.pathname);
  assert.equal(route?.slot, 'screen:editor');
  const { campaign, page } = route!.params;
  const opened = resolveEditorAddress({ campaign, page, revision: Number(address.searchParams.get('revision')) });
  assert.deepEqual([opened.page_ref, opened.revision], ['run-a:solo:B', 4]);
});

test('a yes on the sheet goes through the one decision: the action is set going, the event stored, once more if it failed', async () => {
  const { db, call, decisions } = changesWorld();
  db.tables.approvals.push(publishAsk());
  const yes = { action: 'accept', chat_id: CHAT_A, confirm: { decisions: [{ approval_id: 'approval-1', decision: 'approved' }] } };
  decisions.failing = true;
  const failed = await call(yes);
  assert.deepEqual([failed.status, failed.body.refusal], [500, 'action_failed']);
  decisions.failing = false;
  const again = await call(yes);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(decisions.ran, ['approval-1 approved']);
  assert.deepEqual(decisions.events, ['approval-1 approved']);
  assert.equal(db.tables.approvals[0].decided_in, 'app');
});

test('a request that ran out is not approved: the yes is refused, and its changes are drafts again', async () => {
  const { db, call, decisions } = changesWorld();
  db.tables.approvals.push(publishAsk({ expires_at: '2026-12-01T12:00:00Z' }));
  const yes = { action: 'accept', chat_id: CHAT_A, confirm: { decisions: [{ approval_id: 'approval-1', decision: 'approved' }] } };
  const late = await call(yes);
  assert.deepEqual([late.status, late.body.refusal], [409, 'approval_expired']);
  assert.equal(db.tables.approvals[0].status, 'pending');
  const { overview } = (await call()).body;
  assert.deepEqual([overview.draft_count, overview.go_live_count], [3, 0]);
  db.tables.approvals[0].status = 'expired'; // the keeper closed it
  assert.deepEqual([(await call()).body.overview.draft_count, (await call(yes)).body.refusal], [3, 'approval_expired']);
  assert.equal((await call({ action: 'discard', chat_id: CHAT_A })).status, 200, 'nothing keeps the bar stuck');
  assert.deepEqual([db.tables.approvals[0].status, decisions.ran, decisions.events], ['expired', [], []]);
});

test('a discard answers the open request through the one decision too', async () => {
  const { db, call, decisions } = changesWorld();
  db.tables.approvals.push(publishAsk());
  assert.equal((await call({ action: 'discard', chat_id: CHAT_A })).status, 200);
  assert.deepEqual(decisions.ran, ['approval-1 changes_requested'], 'the turn that asked hears the no');
  assert.deepEqual(decisions.events, ['approval-1 changes_requested']);
});

test('an undo is refused when a later line was made after the owner looked, and names it', async () => {
  const { call } = changesWorld();
  const ask = { action: 'undo_line', chat_id: CHAT_A, change_id: `${PAGE}:r3` };
  assert.deepEqual((await call(ask)).body.preview.later_lines, []);
  engine[A].page_revision = [pageRevision(A, 'run-a', 4)];
  engine[A].page_history.push(note(4, '2026-12-22T15:00:00Z', 'agent', 'Changed the button'));
  const refused = await call({ ...ask, confirmed: true, later_change_ids: [] });
  assert.deepEqual([refused.status, refused.body.refusal], [409, 'confirmation_required']);
  assert.deepEqual(refused.body.preview.later_lines.map((line: Row) => line.what), ['Changed the button']);
  assert.equal(refused.body.overview.count, 4, 'the bar gets the list it must show');
  assert.equal(commands.length, 0);
  const yes = await call({ ...ask, confirmed: true, later_change_ids: [`${PAGE}:r4`] });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.equal(commands[0].command.inputs.undo_point, 2);
});

test('the bar reads its list again when a turn starts or ends, and only then', async () => {
  const { call } = changesWorld();
  let reads = 0;
  const before: ChangesOverview = (await call()).body.overview;
  engine[A].page_history.push(note(4, '2026-12-22T15:00:00Z', 'agent', 'Changed the button'));
  const after: ChangesOverview = (await call()).body.overview;
  let listed = before;
  const client = {
    load: async () => {
      reads += 1;
      return listed;
    },
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const { document, window } = installFakeDom();
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const draw = async (refresh_key: string) => {
    await act(async () => root.render(createElement(ChangesBar, { chat_id: CHAT_A, refresh_key, client })));
    await act(async () => undefined); // the read that the drawing started
  };
  try {
    await draw('true:1');
    assert.match(host.textContent, /made 3 changes/);
    listed = after;
    await draw('true:1');
    assert.equal(reads, 1);
    await draw('false:2');
    assert.equal(reads, 2);
    assert.match(host.textContent, /made 4 changes/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globals, { document: saved.document, window: saved.window, IS_REACT_ACT_ENVIRONMENT: saved.act });
  }
});
