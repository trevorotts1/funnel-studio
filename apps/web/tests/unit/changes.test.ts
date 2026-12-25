import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ChangesBar } from '../../src/components/changes/ChangesBar';
import { approvalSchema } from '../../src/lib/contract/cloud';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/lib/auth/session-constants';
import { encodeSessionCookie, type SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import {
  CHANGES_ROUTE,
  ChangesError,
  PART_HEADINGS,
  acceptChanges,
  approvalWords,
  barSummary,
  buildChangesOverview,
  buildPageUndoCommand,
  changeMarkerSchema,
  changeRecordSchema,
  changesAnnouncement,
  connectChangesFeed,
  currentChangesFeed,
  discardChanges,
  experimentHref,
  fetchChanges,
  goLiveSheet,
  makeChangesHandlers,
  makeSupabaseChangesStore,
  markerAfterAcceptOrDiscard,
  markerAfterUndoLine,
  pageChangeHref,
  pageUndoCommandSchema,
  pictureHref,
  planDiscard,
  planUndoLine,
  quizHref,
  selectCurrentChanges,
  splitPageId,
  undoChangeLine,
  utcSeconds,
  type ApprovalRecord,
  type ChangeMarker,
  type ChangeRecord,
  type ChangesFeed,
  type ChangesHandlers,
  type ChangesOverview,
  type PageUndoCommand,
} from '../../src/lib/changes';
import { SupabaseApprovalsStore } from '../../src/lib/approvals';
import { decideThroughApprovals } from '../../src/lib/changes-feed';
import type { StoreSession } from '../../src/lib/store';

const APP = 'https://app.example.test';
const NOW_ISO = '2026-12-23T12:00:00Z';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const USER_MEMBER = 'a0000000-0000-4000-8000-000000000002';
const USER_BAD = 'not-a-uuid';

const CHAT_A = '10000079-1111-4000-8000-000000000001';
const CHAT_B = '10000079-2222-4000-8000-000000000002';

const PAGE_A = 'run_demo_1:solo:A';
const PAGE_B = 'run_demo_1:offer:B';
const PAGE_C = 'run_demo_1:thanks:A';

const TOKEN_A = 'standin-session-a';
const TOKEN_B = 'standin-session-b';
const TOKEN_MEMBER = 'standin-session-member';
const TOKEN_BAD_CLAIMS = 'standin-session-bad-claims';

// ---------------------------------------------------------------------------
// Stand-ins: no test reaches a database, a live service or a browser.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Filter = { col: string; kind: 'eq' | 'in'; val: unknown };
type Call = {
  table: string;
  op: string;
  filters: Filter[];
  payload: Row | null;
  changed?: number;
};
type Result = { data: unknown; error: { message: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { chats: [], approvals: [] };
  calls: Call[] = [];
  dropCompanyFilter = false;
  failOn: string | null = null;

  seed(table: string, row: Row): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push({ ...row });
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  from(table: string) {
    return new FakeTable(this, table);
  }
}

class FakeTable {
  private db: FakeSupabase;
  private table: string;

  constructor(db: FakeSupabase, table: string) {
    this.db = db;
    this.table = table;
  }
  select(_columns?: string) {
    return new FakeQuery(this.db, this.table, 'select');
  }
  insert(values: Row) {
    return new FakeQuery(this.db, this.table, 'insert', { ...values });
  }
  update(values: Row) {
    return new FakeQuery(this.db, this.table, 'update', { ...values });
  }
  delete() {
    return new FakeQuery(this.db, this.table, 'delete');
  }
}

class FakeQuery {
  private filters: Filter[] = [];
  private db: FakeSupabase;
  private table: string;
  private op: string;
  private payload: Row | null;

  constructor(db: FakeSupabase, table: string, op: string, payload: Row | null = null) {
    this.db = db;
    this.table = table;
    this.op = op;
    this.payload = payload;
  }

  select(_columns = '*'): this {
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ col, kind: 'eq', val });
    return this;
  }

  in(col: string, vals: unknown[]): this {
    this.filters.push({ col, kind: 'in', val: [...vals] });
    return this;
  }

  order(_col: string, _opts?: { ascending?: boolean }): this {
    return this;
  }

  maybeSingle(): Promise<Result> {
    return Promise.resolve(this.run('maybeSingle'));
  }

  single(): Promise<Result> {
    return Promise.resolve(this.run('single'));
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.run('list')).then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (this.db.dropCompanyFilter && filter.col === 'company_id') return true;
      if (filter.kind === 'in') return (filter.val as unknown[]).includes(row[filter.col]);
      return row[filter.col] === filter.val;
    });
  }

  private run(mode: 'list' | 'single' | 'maybeSingle'): Result {
    const call: Call = {
      table: this.table,
      op: this.op,
      filters: this.filters.map((filter) => ({
        ...filter,
        val: Array.isArray(filter.val) ? [...filter.val] : filter.val,
      })),
      payload: this.payload ? { ...this.payload } : null,
    };
    this.db.calls.push(call);
    if (this.db.failOn === this.table) {
      return { data: null, error: { message: 'stand-in database refused' } };
    }
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    if (this.op === 'insert') {
      const row: Row = { id: String(rows.length + 1), ...this.payload };
      rows.push(row);
      call.changed = 1;
      return this.finish([{ ...row }], mode);
    }
    if (this.op === 'update') {
      const changed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          Object.assign(row, this.payload);
          changed.push({ ...row });
        }
      }
      call.changed = changed.length;
      return this.finish(changed, mode);
    }
    if (this.op === 'delete') {
      const removed: Row[] = [];
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (this.matches(rows[i])) removed.unshift(...rows.splice(i, 1));
      }
      call.changed = removed.length;
      return this.finish(removed, mode);
    }
    const selected = rows.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    return this.finish(selected, mode);
  }

  private finish(rows: Row[], mode: 'list' | 'single' | 'maybeSingle'): Result {
    if (mode === 'list') return { data: rows, error: null };
    if (rows.length === 0) return { data: null, error: mode === 'single' ? { message: 'no row' } : null };
    if (rows.length > 1) return { data: null, error: { message: 'more than one row' } };
    return { data: rows[0], error: null };
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, companyId: string, ownerId: string, role: 'owner' | 'member' = 'owner'): void {
    this.tokens.set(token, { company_id: companyId, owner_id: ownerId, role, expires_at: '2026-12-23T13:00:00Z', app_on: true });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

class FakeFeed implements ChangesFeed {
  changes: ChangeRecord[];
  markers = new Map<string, ChangeMarker>();
  commands: Array<{ session: StoreSession; command: PageUndoCommand }> = [];
  calls: string[] = [];
  failQueue = false;
  dropCompanyFilter = false;

  constructor(changes: ChangeRecord[] = []) {
    this.changes = changes;
  }

  async listChanges(session: StoreSession, chatId: string): Promise<ChangeRecord[]> {
    this.calls.push(`list:${session.companyId}:${chatId}`);
    return this.changes.filter(
      (change) => (this.dropCompanyFilter || change.company_id === session.companyId) && change.chat_id === chatId,
    );
  }

  async getMarker(session: StoreSession, chatId: string): Promise<ChangeMarker | null> {
    void session;
    this.calls.push(`marker:${chatId}`);
    const marker = this.markers.get(`${session.companyId}:${chatId}`) ?? this.markers.get(chatId);
    return marker ? { ...marker, cleared_change_ids: [...marker.cleared_change_ids] } : null;
  }

  async saveMarker(session: StoreSession, marker: ChangeMarker): Promise<ChangeMarker> {
    this.calls.push(`save:${marker.action}:${marker.through_seq}`);
    const stored = { ...marker, cleared_change_ids: [...marker.cleared_change_ids] };
    this.markers.set(`${session.companyId}:${marker.chat_id}`, stored);
    this.markers.set(marker.chat_id, stored);
    return stored;
  }

  async queueUndo(session: StoreSession, command: PageUndoCommand): Promise<void> {
    if (this.failQueue) throw new Error('queue down');
    this.commands.push({ session: { ...session }, command });
  }
}

// ---------------------------------------------------------------------------
// Sample records
// ---------------------------------------------------------------------------

function publishApproval(over: Partial<ApprovalRecord> = {}): ApprovalRecord {
  const base = {
    approval_id: 'approval_pub_1',
    company_id: COMPANY_A,
    location_id: 'location_demo',
    run_id: 'run_demo_1',
    request: {
      kind: 'publish',
      action: 'page.publish',
      object: { kind: 'page', id: PAGE_A, revision: 3 },
      plan: 'Publish the page for solo owners, both versions, with an even split.',
      audience: 'Solo owners who clicked the ad',
      amount: null,
      expires_at: '2026-12-23T14:30:00Z',
      undo: 'The page goes back to a draft and the live page is restored.',
    },
    status: 'pending',
    decided_by: null,
    decided_at: null,
    decided_in: null,
    publish_detail: {
      pages: [
        {
          page_id: 'run_demo_1:solo',
          page_name: 'Solo owners page',
          address: 'https://www.example.com/solo',
          split: 'Even split, 50 percent each',
          versions: [
            {
              version: 'A',
              version_name: 'Version A',
              look: 'passed',
              look_lines: [],
              narrow_picture_ref: 'media_page_a_phone',
              wide_picture_ref: 'media_page_a_desktop',
              measured_checks: [
                { check_name: 'Page checks', passed: true, detail: null },
                { check_name: 'Contrast', passed: true, detail: null },
              ],
            },
            {
              version: 'B',
              version_name: 'Version B',
              look: 'round 2 of 3',
              look_lines: ['Second look passed after one repair.'],
              narrow_picture_ref: 'media_page_b_phone',
              wide_picture_ref: 'media_page_b_desktop',
              measured_checks: [{ check_name: 'Page checks', passed: true, detail: null }],
            },
          ],
        },
      ],
    },
  };
  return approvalSchema.parse({
    ...base,
    ...over,
    request: (over.request as ApprovalRecord['request'] | undefined) ?? base.request,
    publish_detail: over.publish_detail !== undefined ? over.publish_detail : base.publish_detail,
  });
}

function planApproval(approvalId: string, over: Partial<ApprovalRecord> = {}): ApprovalRecord {
  const base = {
    approval_id: approvalId,
    company_id: COMPANY_A,
    location_id: 'location_demo',
    run_id: 'run_demo_1',
    request: {
      kind: 'plan_build',
      action: 'plan.build',
      object: { kind: 'experiment', id: 'experiment_demo_1' },
      plan: 'Set up one test for the new headline.',
      audience: 'Returning visitors',
      amount: null,
      expires_at: '2026-12-23T14:30:00Z',
      undo: 'The test is removed from the plan.',
    },
    status: 'pending',
    decided_by: null,
    decided_at: null,
    decided_in: null,
    publish_detail: null,
  };
  return approvalSchema.parse({
    ...base,
    ...over,
    request: (over.request as ApprovalRecord['request'] | undefined) ?? base.request,
    publish_detail: over.publish_detail !== undefined ? over.publish_detail : base.publish_detail,
  });
}

function approvedInChat(approvalId: string): ApprovalRecord {
  const base = publishApproval({ approval_id: approvalId });
  return approvalSchema.parse({
    ...base,
    status: 'approved',
    decided_by: { kind: 'owner', id: USER_A },
    decided_at: NOW_ISO,
    decided_in: 'chat',
  });
}

function changesRequested(approvalId: string): ApprovalRecord {
  const base = planApproval(approvalId);
  return approvalSchema.parse({
    ...base,
    status: 'changes_requested',
    decided_by: { kind: 'owner', id: USER_A },
    decided_at: NOW_ISO,
    decided_in: 'app',
  });
}

function seedApproval(db: FakeSupabase, record: ApprovalRecord): void {
  db.seed('approvals', {
    id: `row_${record.approval_id}`,
    company_id: record.company_id,
    approval_id: record.approval_id,
    location_id: record.location_id,
    run_id: record.run_id,
    request: record.request,
    status: record.status,
    decided_by: record.decided_by,
    decided_at: record.decided_at,
    decided_in: record.decided_in,
    publish_detail: record.publish_detail,
    created_at: NOW_ISO,
  });
}

function seedApprovals(db: FakeSupabase, records: ApprovalRecord[]): void {
  for (const record of records) seedApproval(db, record);
}

function seedChats(db: FakeSupabase): void {
  const chat = (id: string, company: string, title: string) => ({
    id,
    company_id: company,
    title,
    state: 'idle',
    last_activity_at: NOW_ISO,
    hidden: false,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
  });
  db.seed('chats', chat(CHAT_A, COMPANY_A, 'Spring cake page'));
  db.seed('chats', chat(CHAT_B, COMPANY_B, 'Company B page'));
}

type MakeChangeInput = Omit<Partial<ChangeRecord>, 'seq'> & {
  change_id: string;
  item_kind: ChangeRecord['item_kind'];
  item_id: string;
  what: string;
};

function makeChange(seq: number, input: MakeChangeInput): ChangeRecord {
  const chat_id = input.chat_id ?? CHAT_A;
  const isPage = input.item_kind === 'page';
  const page = isPage ? input.page ?? input.item_id : null;
  const revision = isPage ? input.revision ?? 1 : null;
  const undo_point = isPage
    ? input.undo_point !== undefined
      ? input.undo_point
      : revision !== null && revision > 1
        ? revision - 1
        : null
    : null;
  const href =
    input.href ??
    (input.item_kind === 'page'
      ? pageChangeHref(page as string, revision)
      : input.item_kind === 'quiz'
        ? quizHref(input.item_id)
        : input.item_kind === 'experiment'
          ? experimentHref(input.item_id)
          : pictureHref(chat_id, input.item_id));
  return changeRecordSchema.parse({
    company_id: COMPANY_A,
    chat_id,
    at: NOW_ISO,
    by: 'agent',
    item_name: input.item_id,
    approval_id: null,
    ...input,
    seq,
    page,
    revision,
    undo_point,
    href,
  });
}

function pageLine(
  seq: number,
  changeId: string,
  opts: Partial<MakeChangeInput> & { page?: string; revision?: number; undo_point?: number | null } = {},
): ChangeRecord {
  const page = opts.page ?? PAGE_A;
  return makeChange(seq, {
    change_id: changeId,
    item_kind: 'page',
    item_id: page,
    item_name: 'Solo owners page',
    what: `Changed the headline at revision ${opts.revision ?? 3}`,
    revision: opts.revision ?? 3,
    ...opts,
  });
}

function marker(over: Partial<ChangeMarker> = {}): ChangeMarker {
  return changeMarkerSchema.parse({
    chat_id: CHAT_A,
    through_seq: 0,
    cleared_change_ids: [],
    at: NOW_ISO,
    action: 'accept',
    request_key: null,
    ...over,
  });
}

// ---------------------------------------------------------------------------
// Harness and request helpers
// ---------------------------------------------------------------------------

// F107's own decision over the stand-in database; only the approved action and the event are left out.
const decideOver = (db: FakeSupabase) =>
  decideThroughApprovals(() => ({
    store: new SupabaseApprovalsStore(db as unknown as SupabaseClient),
    runApprovedAction: () => true,
    approvalEvents: null,
  }));

function harness(options: { db?: FakeSupabase; changes?: ChangeRecord[]; feed?: FakeFeed } = {}) {
  const db = options.db ?? new FakeSupabase();
  if (db.rows('chats').length === 0) seedChats(db);
  const feed = options.feed ?? new FakeFeed(options.changes ?? []);
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_B, COMPANY_B, USER_B, 'owner');
  verifier.register(TOKEN_MEMBER, COMPANY_A, USER_MEMBER, 'member');
  verifier.register(TOKEN_BAD_CLAIMS, 'company-a', USER_BAD, 'owner');
  const handlers: ChangesHandlers = makeChangesHandlers(() => ({
    verifier,
    storeFor: (session) => makeSupabaseChangesStore(db as unknown as SupabaseClient, session, feed, decideOver(db)),
    now: () => new Date(NOW_ISO),
  }));
  return { db, feed, verifier, handlers };
}

function makeRequest(
  method: string,
  path: string,
  options: { token?: string; cookie?: string; body?: unknown; rawBody?: string } = {},
): Request {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers['content-type'] = 'application/json';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return new Request(`${APP}${path}`, { method, headers, body });
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function approvalWrites(db: FakeSupabase): Call[] {
  return db.calls.filter(
    (call) => call.table === 'approvals' && call.op === 'update' && (call.changed ?? 0) > 0,
  );
}

function approvalUpdateCalls(db: FakeSupabase, approvalId: string): Call[] {
  return db.calls.filter(
    (call) =>
      call.table === 'approvals' &&
      call.op === 'update' &&
      call.filters.some((filter) => filter.kind === 'eq' && filter.col === 'approval_id' && filter.val === approvalId),
  );
}

function snapshotApproval(db: FakeSupabase, approvalId: string): string {
  return JSON.stringify(db.rows('approvals').find((row) => row.approval_id === approvalId));
}

function renderBar(props: Parameters<typeof ChangesBar>[0]): string {
  return renderToStaticMarkup(createElement(ChangesBar, props));
}

const EMPTY_OVERVIEW: ChangesOverview = {
  chat_id: CHAT_A,
  count: 0,
  item_count: 0,
  draft_count: 0,
  go_live_count: 0,
  parts: [
    { id: 'drafts', heading: PART_HEADINGS.drafts, groups: [] },
    { id: 'goes_live', heading: PART_HEADINGS.goes_live, groups: [] },
  ],
  lines: [],
};

// ---------------------------------------------------------------------------
// F79-A1 — count and list equal the stored changes since the last accept or
// discard, grouped by item, and each line opens what it names.
// ---------------------------------------------------------------------------

test('F79-A1 the count and list equal the stored changes since the last accept or discard, grouped by item', () => {
  const appPublish = publishApproval();
  const plan = planApproval('approval_exp_1');
  const chatApproved = approvedInChat('approval_chat_1');
  const changes: ChangeRecord[] = [
    pageLine(1, 'change_page_a_1', { by: 'agent', what: 'Changed the headline' }),
    pageLine(2, 'change_page_a_2', { by: 'owner_app', what: 'Moved the pictures section up', revision: 4 }),
    makeChange(3, { change_id: 'change_quiz_1', item_kind: 'quiz', item_id: 'quiz_demo_1', item_name: 'Which cake are you', what: 'Added a quiz step' }),
    makeChange(4, {
      change_id: 'change_exp_1',
      item_kind: 'experiment',
      item_id: 'experiment_demo_1',
      item_name: 'Headline test',
      what: 'Set up one test',
      approval_id: plan.approval_id,
    }),
    makeChange(5, { change_id: 'change_pic_1', item_kind: 'picture', item_id: 'media_pic_1', item_name: 'Hero picture', what: 'Made a hero picture' }),
    pageLine(6, 'change_page_b_1', {
      page: PAGE_B,
      item_id: PAGE_B,
      item_name: 'Offer page',
      revision: 3,
      what: 'Changed the offer section',
      approval_id: appPublish.approval_id,
    }),
    pageLine(7, 'change_page_chat_approved', {
      page: PAGE_C,
      item_id: PAGE_C,
      revision: 2,
      what: 'Changed the thank-you words',
      approval_id: chatApproved.approval_id,
    }),
  ];
  const approvals = [appPublish, plan, chatApproved];
  const overview = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes,
    marker: null,
    approvals,
  });

  // seq 7 was approved in chat, so it is not listed again (A4).
  assert.equal(overview.count, 6);
  assert.equal(overview.item_count, 5, 'page A twice, then quiz, experiment, picture, page B');
  assert.equal(overview.draft_count, 4);
  assert.equal(overview.go_live_count, 2);
  assert.deepEqual(overview.lines.map((line) => line.change_id), [
    'change_page_a_1',
    'change_page_a_2',
    'change_quiz_1',
    'change_exp_1',
    'change_pic_1',
    'change_page_b_1',
  ]);
  assert.deepEqual(overview.parts.map((part) => [part.id, part.heading]), [
    ['drafts', 'Drafts, not published'],
    ['goes_live', 'Needs your yes, goes live'],
  ]);
  const drafts = overview.parts[0];
  const live = overview.parts[1];
  assert.deepEqual(
    drafts.groups.map((group) => [group.item_kind, group.item_id, group.lines.map((line) => line.change_id)]),
    [
      ['page', PAGE_A, ['change_page_a_1', 'change_page_a_2']],
      ['quiz', 'quiz_demo_1', ['change_quiz_1']],
      ['picture', 'media_pic_1', ['change_pic_1']],
    ],
    'grouped by item within Drafts, not published',
  );
  assert.deepEqual(
    live.groups.map((group) => [group.item_kind, group.item_id, group.lines.map((line) => line.change_id)]),
    [
      ['experiment', 'experiment_demo_1', ['change_exp_1']],
      ['page', PAGE_B, ['change_page_b_1']],
    ],
    'go-live items carry their pending approval',
  );
  assert.equal(live.groups[0].lines[0].approval?.approval_id, plan.approval_id);
  assert.equal(drafts.groups[0].lines[0].approval, null);

  // Each line opens what it names, by an app-relative path.
  const pageLineA = overview.lines[0];
  assert.equal(pageLineA.href, pageChangeHref(PAGE_A, 3));
  assert.equal(pageLineA.href, '/p/run_demo_1/run_demo_1%3Asolo%3AA?revision=3');
  assert.equal(overview.lines[2].href, quizHref('quiz_demo_1'));
  assert.equal(overview.lines[3].href, experimentHref('experiment_demo_1'));
  assert.equal(overview.lines[4].href, pictureHref(CHAT_A, 'media_pic_1'));
  for (const line of overview.lines) {
    assert.match(line.href, /^\/(?!\/)/, `${line.change_id} opens an app path`);
    assert.equal(/[\r\n]/.test(line.href), false);
  }

  // The marker moves the boundary: everything up to seq 2 is gone.
  const afterMarker = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes,
    marker: marker({ through_seq: 2 }),
    approvals,
  });
  assert.equal(afterMarker.count, 4);
  assert.deepEqual(afterMarker.lines.map((line) => line.change_id), [
    'change_quiz_1',
    'change_exp_1',
    'change_pic_1',
    'change_page_b_1',
  ]);
  assert.equal(buildChangesOverview({ chat_id: CHAT_A, company_id: COMPANY_A, changes, marker: marker({ through_seq: 6 }), approvals }).count, 0);

  // A cleared line (Undo on one line) is left out too, and only that line.
  const cleared = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes,
    marker: marker({ cleared_change_ids: ['change_page_a_2'] }),
    approvals,
  });
  assert.equal(cleared.count, 5);
  assert.equal(cleared.lines.some((line) => line.change_id === 'change_page_a_2'), false);
  assert.equal(cleared.lines.some((line) => line.change_id === 'change_page_a_1'), true);

  // A change of another chat is never in this chat's list.
  const otherChat = makeChange(1, {
    change_id: 'change_other_chat',
    chat_id: CHAT_B,
    item_kind: 'quiz',
    item_id: 'quiz_b',
    what: 'Other chat change',
  });
  assert.equal(selectCurrentChanges([otherChat], null, CHAT_A).length, 0);
  assert.equal(buildChangesOverview({ chat_id: CHAT_A, company_id: COMPANY_A, changes: [otherChat], marker: null, approvals: [] }).count, 0);

  // A referenced approval that is missing refuses the list rather than hiding a go-live item.
  assert.throws(
    () =>
      buildChangesOverview({
        chat_id: CHAT_A,
        company_id: COMPANY_A,
        changes: [pageLine(1, 'change_missing_approval', { approval_id: 'approval_missing' })],
        marker: null,
        approvals: [],
      }),
    (error: unknown) => error instanceof ChangesError && error.code === 'approval_unavailable',
  );

  // History makers: agent, owner in the app and owner in chat all have our words.
  const makerOverview = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [
      pageLine(1, 'c1', { by: 'agent' }),
      pageLine(2, 'c2', { by: 'owner_app', revision: 4 }),
      pageLine(3, 'c3', { by: 'owner_chat', revision: 5 }),
    ],
    marker: null,
    approvals: [],
  });
  assert.deepEqual(makerOverview.lines.map((line) => [line.maker, line.by_label]), [
    ['agent', 'agent'],
    ['owner_app', 'you'],
    ['owner_chat', 'you'],
  ]);
});

test('F79-A1 shape checks: bad page changes, hrefs and page ids are refused', () => {
  const badUndo = { ...pageLine(1, 'c1', { revision: 3 }), undo_point: 3 };
  assert.equal(changeRecordSchema.safeParse(badUndo).success, false, 'undo point must be earlier');
  const nonPage = makeChange(1, { change_id: 'c2', item_kind: 'quiz', item_id: 'quiz_1', what: 'Added a step' });
  assert.equal(changeRecordSchema.safeParse({ ...nonPage, revision: 2 }).success, false, 'only pages carry revisions');
  assert.equal(changeRecordSchema.safeParse({ ...nonPage, href: 'https://example.com/x' }).success, false);
  assert.equal(changeRecordSchema.safeParse({ ...nonPage, href: '//example.com/x' }).success, false);
  assert.equal(changeRecordSchema.safeParse({ ...nonPage, href: '/p/run/solo' }).success, true);
  assert.deepEqual(splitPageId(PAGE_A), { run_id: 'run_demo_1', page_key: 'solo', version: 'A' });
  assert.equal(splitPageId('run_demo_1:solo:C'), null);
  assert.equal(pageChangeHref('not a page'), '/pages?page=not%20a%20page');
});

test('F79-A1 bar and live announcement: count, items and wording', () => {
  const allAgent = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [
      pageLine(1, 'c1', { by: 'agent' }),
      pageLine(2, 'c2', { by: 'agent', revision: 4 }),
      makeChange(3, { change_id: 'c3', item_kind: 'quiz', item_id: 'quiz_1', what: 'Added a step' }),
    ],
    marker: null,
    approvals: [],
  });
  assert.equal(barSummary(allAgent), 'The agent made 3 changes across 2 items');
  assert.equal(changesAnnouncement(allAgent), 'The agent made 3 changes across 2 items');
  assert.equal(changesAnnouncement(EMPTY_OVERVIEW), 'No changes left: 0 changes');
  const one = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [makeChange(1, { change_id: 'c1', item_kind: 'quiz', item_id: 'quiz_1', what: 'Added a step', by: 'owner_app' })],
    marker: null,
    approvals: [],
  });
  assert.equal(barSummary(one), 'You made 1 change across 1 item');
  const mixed = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [
      pageLine(1, 'c1', { by: 'agent' }),
      pageLine(2, 'c2', { by: 'owner_app', revision: 4 }),
    ],
    marker: null,
    approvals: [],
  });
  assert.equal(barSummary(mixed), 'The agent and you made 2 changes across 1 item');
});

// ---------------------------------------------------------------------------
// F79-A2 — Accept never makes anything live without the confirmation sheet,
// which lists every go-live item with the approval's own words; each is one
// owner approval decision through the existing path.
// ---------------------------------------------------------------------------

test('F79-A2 the confirmation sheet shows every go-live item with its approval own words', () => {
  const pub = publishApproval();
  const plan = planApproval('approval_exp_1');
  const chatApproved = approvedInChat('approval_chat_1');
  const changes = [
    pageLine(1, 'c_page', { revision: 3 }),
    pageLine(2, 'c_pub', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 4, what: 'Published offer page', approval_id: pub.approval_id }),
    makeChange(3, { change_id: 'c_exp', item_kind: 'experiment', item_id: 'experiment_demo_1', item_name: 'Headline test', what: 'Set up one test', approval_id: plan.approval_id }),
    pageLine(4, 'c_chat', { page: PAGE_C, item_id: PAGE_C, revision: 2, what: 'Approved already', approval_id: chatApproved.approval_id }),
  ];
  const overview = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes,
    marker: null,
    approvals: [pub, plan, chatApproved],
  });
  const sheet = goLiveSheet(overview);
  assert.equal(sheet.count, 2, 'the approval already decided in chat is not on the sheet');
  assert.deepEqual(sheet.items.map((item) => item.approval_id), ['approval_pub_1', 'approval_exp_1']);
  assert.equal(sheet.items[0].lines[0].change_id, 'c_pub');

  const words = approvalWords(pub);
  assert.equal(words.plan, pub.request.plan);
  assert.equal(words.audience, pub.request.audience);
  assert.equal(words.undo, pub.request.undo);
  assert.equal(words.action, 'page.publish');
  assert.equal(words.target, `page ${PAGE_A}, revision 3`);
  assert.equal(words.expires_at, '2026-12-23T14:30:00Z');
  assert.deepEqual(words.pages.map((page) => [page.page_name, page.address, page.split]), [
    ['Solo owners page', 'https://www.example.com/solo', 'Even split, 50 percent each'],
  ]);
  assert.deepEqual(words.pages[0].versions.map((version) => [version.version_name, version.look]), [
    ['Version A', 'passed'],
    ['Version B', 'round 2 of 3'],
  ]);
  assert.deepEqual(words.pages[0].versions[1].look_lines, ['Second look passed after one repair.']);

  const html = renderBar({ chat_id: CHAT_A, overview, initial_view: 'accept_sheet', initial_open: true });
  assert.ok(html.includes('data-accept-sheet="true"'), 'the confirmation sheet is drawn');
  assert.equal(html.includes('data-approval-id="approval_pub_1"'), true);
  assert.equal(html.includes('data-approval-id="approval_exp_1"'), true);
  assert.equal(html.includes('data-approval-id="approval_chat_1"'), false, 'a decided approval is not on the sheet');
  assert.ok(html.includes('What goes live'), 'the sheet names what goes live');
  assert.ok(html.includes(pub.request.plan), 'the approval own plan words are shown');
  assert.ok(html.includes(pub.request.audience));
  assert.ok(html.includes(pub.request.undo));
  assert.ok(html.includes('Make a page live') && html.includes('AM Eastern'), 'plain words and Eastern time');
  assert.ok(html.includes('https://www.example.com/solo'), 'the exact address it goes live on');
  assert.ok(html.includes('Solo owners page'));
  const unknown = JSON.parse(JSON.stringify(overview)) as typeof overview;
  for (const item of goLiveSheet(unknown).items) for (const page of item.approval.publish_detail?.pages ?? []) page.address = null;
  const unknownHtml = renderBar({ chat_id: CHAT_A, overview: unknown, initial_view: 'accept_sheet', initial_open: true });
  assert.ok(unknownHtml.includes('The live address is not known yet.'), 'an address nobody knows yet is said so');
  assert.ok(!unknownHtml.includes('Goes live at'));
  assert.ok(html.includes('Even split, 50 percent each'));
  assert.ok(html.includes('Version A: Look: passed'));
  assert.ok(html.includes('Version B: Look: round 2 of 3'));
  assert.ok(html.includes('Second look passed after one repair.'));
  assert.ok(html.includes('Page checks: passed'));
  assert.ok(html.includes('Contrast: passed'));
  assert.ok(html.includes(plan.request.plan));
  assert.ok(html.includes(plan.request.audience));
  assert.ok(html.includes('Accept and go live'), 'one press on the sheet');
  assert.ok(html.includes('Nothing below goes live until you say yes here.'));
  assert.ok(html.includes('Drafts, not published'));
  assert.ok(html.includes('Needs your yes, goes live'));

  const wordsAgain = approvalWords(approvalSchema.parse(pub));
  assert.deepEqual(wordsAgain.pages[0].versions[0].measured_checks[1], { check_name: 'Contrast', passed: true, detail: null });
});

test('F79-A2 accept without the confirmation sheet decides nothing and changes nothing', async () => {
  const pub = publishApproval();
  const plan = planApproval('approval_exp_1');
  const db = new FakeSupabase();
  seedApprovals(db, [pub, plan]);
  const changes = [
    pageLine(1, 'c_page', { revision: 3 }),
    pageLine(2, 'c_pub', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 4, approval_id: pub.approval_id }),
    makeChange(3, { change_id: 'c_exp', item_kind: 'experiment', item_id: 'experiment_demo_1', item_name: 'Headline test', what: 'Set up one test', approval_id: plan.approval_id }),
  ];
  const h = harness({ db, changes });
  const pubBefore = snapshotApproval(db, pub.approval_id);
  const planBefore = snapshotApproval(db, plan.approval_id);

  // No confirm at all: 409, sheet returned, nothing decided, marker untouched.
  let res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body: { action: 'accept', chat_id: CHAT_A } }),
  );
  assert.equal(res.status, 409);
  let json = await readJson(res);
  assert.equal(json.ok, false);
  assert.equal(json.refusal, 'confirmation_required');
  const sheet = json.sheet as { items: Array<{ approval_id: string }>; count: number };
  assert.equal(sheet.count, 2);
  assert.deepEqual(sheet.items.map((item) => item.approval_id), [pub.approval_id, plan.approval_id]);
  assert.equal(approvalWrites(db).length, 0, 'nothing went live');
  assert.equal(snapshotApproval(db, pub.approval_id), pubBefore);
  assert.equal(snapshotApproval(db, plan.approval_id), planBefore);
  assert.equal(h.feed.markers.size, 0, 'no marker written; the changes are still listed');
  assert.equal(h.feed.commands.length, 0);

  // Partial confirm: still refused, still nothing decided.
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: {
        action: 'accept',
        chat_id: CHAT_A,
        confirm: { decisions: [{ approval_id: pub.approval_id, decision: 'approved' }] },
      },
    }),
  );
  assert.equal(res.status, 409);
  json = await readJson(res);
  assert.equal(json.refusal, 'confirmation_required');
  assert.equal((json.sheet as { count: number }).count, 2);
  assert.equal(approvalWrites(db).length, 0);
  assert.equal(h.feed.markers.size, 0);

  // A draft-only accept needs no sheet, writes no approval and only moves the marker.
  const draftOnly = harness({
    db: new FakeSupabase(),
    changes: [pageLine(1, 'c_draft', { revision: 3 })],
  });
  const draftRes = await draftOnly.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body: { action: 'accept', chat_id: CHAT_A } }),
  );
  assert.equal(draftRes.status, 200);
  const draftJson = await readJson(draftRes);
  assert.equal(draftJson.ok, true);
  assert.deepEqual((draftJson.result as { decided: string[] }).decided, []);
  assert.equal((draftJson.overview as ChangesOverview).count, 0);
  assert.equal(draftOnly.feed.commands.length, 0, 'accepting drafts undoes nothing');
  assert.equal(draftOnly.feed.markers.get(CHAT_A)?.action, 'accept');
  assert.equal(draftOnly.feed.markers.get(CHAT_A)?.through_seq, 1);
});

test('F79-A2 confirmed accept decides each go-live approval once, as the owner, through the existing path', async () => {
  const pub = publishApproval();
  const plan = planApproval('approval_exp_1');
  const db = new FakeSupabase();
  seedApprovals(db, [pub, plan]);
  const changes = [
    pageLine(1, 'c_page', { revision: 3 }),
    pageLine(2, 'c_pub', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 4, approval_id: pub.approval_id }),
    makeChange(3, { change_id: 'c_exp', item_kind: 'experiment', item_id: 'experiment_demo_1', item_name: 'Headline test', what: 'Set up one test', approval_id: plan.approval_id }),
  ];
  const h = harness({ db, changes });

  // A member cannot decide an approval, even with a confirm body.
  let res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_MEMBER,
      body: {
        action: 'accept',
        chat_id: CHAT_A,
        confirm: { decisions: [{ approval_id: pub.approval_id, decision: 'approved' }, { approval_id: plan.approval_id, decision: 'approved' }] },
      },
    }),
  );
  assert.equal(res.status, 403);
  assert.equal((await readJson(res)).refusal, 'owner_only');
  assert.equal(approvalWrites(db).length, 0);
  assert.equal(h.feed.markers.size, 0);

  // The owner confirms every item on the sheet: one decision per request.
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: {
        action: 'accept',
        chat_id: CHAT_A,
        request_key: 'req_accept_1',
        confirm: {
          decisions: [
            { approval_id: pub.approval_id, decision: 'approved' },
            { approval_id: plan.approval_id, decision: 'approved' },
          ],
        },
      },
    }),
  );
  assert.equal(res.status, 200);
  const json = await readJson(res);
  assert.equal(json.ok, true);
  assert.deepEqual((json.result as { decided: string[] }).decided, [pub.approval_id, plan.approval_id]);
  assert.equal((json.result as { accepted: number }).accepted, 3);
  assert.equal((json.overview as ChangesOverview).count, 0, 'accepted changes are not listed again');

  const updates = approvalWrites(db);
  assert.equal(updates.length, 2, 'one decision per request');
  for (const id of [pub.approval_id, plan.approval_id]) {
    const calls = approvalUpdateCalls(db, id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].payload?.status, 'approved');
    assert.deepEqual(calls[0].payload?.decided_by, { kind: 'owner', id: USER_A });
    assert.equal(calls[0].payload?.decided_in, 'app');
    assert.equal(calls[0].payload?.decided_at, NOW_ISO);
    assert.ok(calls[0].filters.some((f) => f.col === 'company_id' && f.kind === 'eq' && f.val === COMPANY_A));
    assert.ok(calls[0].filters.some((f) => f.col === 'status' && f.kind === 'eq' && f.val === 'pending'));
    const row = db.rows('approvals').find((item) => item.approval_id === id);
    assert.equal(row?.status, 'approved');
    assert.deepEqual(row?.decided_by, { kind: 'owner', id: USER_A });
    assert.equal(row?.decided_in, 'app');
  }
  assert.equal(h.feed.markers.get(CHAT_A)?.through_seq, 3);
  assert.equal(h.feed.markers.get(CHAT_A)?.action, 'accept');
  assert.equal(h.feed.markers.get(CHAT_A)?.request_key, 'req_accept_1');
  assert.equal(h.feed.commands.length, 0, 'accept never queues an undo');

  // GET sees the cleared bar.
  res = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(res.status, 200);
  assert.equal(((await readJson(res)).overview as ChangesOverview).count, 0);
});

// ---------------------------------------------------------------------------
// F79-A3 — Discard queues one undo per changed page to the undo point before
// the changes, answers each still-open request with request_changes and
// touches no decided one, and leaves earlier accepted work untouched.
// ---------------------------------------------------------------------------

test('F79-A3 discard: one undo per changed page, request_changes on open requests, decided work untouched', async () => {
  const pub = publishApproval();
  const plan = planApproval('approval_exp_1');
  const chatApproved = approvedInChat('approval_chat_1');
  const alreadyRequested = changesRequested('approval_old_1');
  const db = new FakeSupabase();
  seedApprovals(db, [pub, plan, chatApproved, alreadyRequested]);

  const changes: ChangeRecord[] = [
    // Earlier accepted work: through seq 2, never part of this discard.
    pageLine(1, 'c_accepted_1', { page: PAGE_C, item_id: PAGE_C, revision: 2, undo_point: 1, what: 'Earlier accepted change' }),
    pageLine(2, 'c_accepted_2', { page: PAGE_C, item_id: PAGE_C, revision: 3, undo_point: 2, what: 'Earlier accepted change two' }),
    // Current changes since the last accept or discard.
    pageLine(3, 'c_page_a_1', { revision: 3, undo_point: 2, what: 'Changed headline' }),
    pageLine(4, 'c_page_a_2', { revision: 4, undo_point: 3, by: 'owner_app', what: 'Moved section' }),
    pageLine(5, 'c_page_b_1', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 2, undo_point: 1, what: 'Changed offer words' }),
    makeChange(6, {
      change_id: 'c_exp_1',
      item_kind: 'experiment',
      item_id: 'experiment_demo_1',
      item_name: 'Headline test',
      what: 'Set up one test',
      approval_id: plan.approval_id,
    }),
    pageLine(7, 'c_page_a_publish', {
      revision: 5,
      undo_point: 4,
      what: 'Asked to publish page A',
      approval_id: pub.approval_id,
    }),
    // Decided ones sit outside the list and must not be touched.
    pageLine(8, 'c_approved_chat', {
      page: PAGE_A,
      revision: 6,
      undo_point: 5,
      what: 'Approved in chat',
      approval_id: chatApproved.approval_id,
    }),
    pageLine(9, 'c_already_requested', {
      page: PAGE_B,
      item_id: PAGE_B,
      revision: 3,
      undo_point: 2,
      what: 'Already changes requested',
      approval_id: alreadyRequested.approval_id,
    }),
  ];
  const feed = new FakeFeed(changes);
  feed.markers.set(CHAT_A, marker({ through_seq: 2 }));
  const h = harness({ db, changes, feed });
  const beforeChatApproved = snapshotApproval(db, chatApproved.approval_id);
  const beforeRequested = snapshotApproval(db, alreadyRequested.approval_id);

  // A member cannot answer the open requests; nothing is queued or decided.
  let res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_MEMBER, body: { action: 'discard', chat_id: CHAT_A } }),
  );
  assert.equal(res.status, 403);
  assert.equal((await readJson(res)).refusal, 'owner_only');
  assert.equal(feed.commands.length, 0);
  assert.equal(approvalWrites(db).length, 0);

  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: { action: 'discard', chat_id: CHAT_A, request_key: 'req_discard_1' },
    }),
  );
  assert.equal(res.status, 200);
  const json = await readJson(res);
  assert.equal(json.ok, true);
  const result = json.result as {
    action: string;
    discarded: number;
    undone_pages: string[];
    request_changes: string[];
    skipped_pages: string[];
  };
  assert.equal(result.action, 'discard');
  assert.equal(result.discarded, 5, 'listed changes seq 3 to 7');
  assert.deepEqual(result.undone_pages, [PAGE_A, PAGE_B], 'one undo per changed page, in list order');
  assert.deepEqual(result.request_changes, [plan.approval_id, pub.approval_id]);
  assert.deepEqual(result.skipped_pages, []);
  assert.equal((json.overview as ChangesOverview).count, 0);

  // One page.undo per changed page, aimed at the undo point before the changes.
  assert.equal(feed.commands.length, 2, 'one command per changed page');
  const commands = feed.commands.map((entry) => entry.command);
  assert.deepEqual(commands.map((command) => command.target.id), [PAGE_A, PAGE_B]);
  assert.equal(commands.some((command) => command.target.id === PAGE_C), false, 'earlier accepted page untouched');
  for (const command of commands) {
    assert.equal(pageUndoCommandSchema.safeParse(command).success, true);
    assert.equal(command.action, 'page.undo');
    assert.deepEqual(command.origin, { door: 'app', ref: `studio:${CHAT_A}` });
  }
  assert.deepEqual(commands[0].inputs, { page_key: 'solo', version: 'A', revision: 5, undo_point: 2 }, 'min undo point before changes, latest revision');
  assert.deepEqual(commands[1].inputs, { page_key: 'offer', version: 'B', revision: 2, undo_point: 1 });
  for (const entry of feed.commands) {
    assert.equal(entry.session.companyId, COMPANY_A);
    assert.equal(entry.session.userId, USER_A);
  }

  // Open requests answered with the owner's own request_changes decision.
  assert.deepEqual(approvalWrites(db).map((call) => call.filters.find((f) => f.col === 'approval_id')?.val).sort(), [
    plan.approval_id,
    pub.approval_id,
  ]);
  for (const id of [pub.approval_id, plan.approval_id]) {
    const calls = approvalUpdateCalls(db, id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].payload?.status, 'changes_requested');
    assert.deepEqual(calls[0].payload?.decided_by, { kind: 'owner', id: USER_A });
    assert.equal(calls[0].payload?.decided_in, 'app');
    assert.equal(calls[0].payload?.decided_at, NOW_ISO);
  }

  // Decided approvals are untouched: no call, byte-for-byte the same row.
  for (const id of [chatApproved.approval_id, alreadyRequested.approval_id]) {
    assert.equal(approvalUpdateCalls(db, id).length, 0, `${id} was not touched`);
  }
  assert.equal(snapshotApproval(db, chatApproved.approval_id), beforeChatApproved);
  assert.equal(snapshotApproval(db, alreadyRequested.approval_id), beforeRequested);

  // The marker moves only past the listed changes; earlier accepted work stays behind it.
  const saved = feed.markers.get(CHAT_A);
  assert.equal(saved?.through_seq, 7);
  assert.equal(saved?.action, 'discard');
  assert.equal(saved?.request_key, 'req_discard_1');
  assert.equal(db.calls.some((call) => call.op === 'delete'), false, 'discard deletes nothing');

  // A repeated discard finds nothing left and does nothing at all.
  const commandCount = feed.commands.length;
  const writeCount = approvalWrites(db).length;
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body: { action: 'discard', chat_id: CHAT_A } }),
  );
  assert.equal(res.status, 200);
  const repeat = (await readJson(res)).result as { discarded: number; undone_pages: string[]; request_changes: string[] };
  assert.equal(repeat.discarded, 0);
  assert.deepEqual(repeat.undone_pages, []);
  assert.deepEqual(repeat.request_changes, []);
  assert.equal(feed.commands.length, commandCount, 'a repeated discard queues nothing twice');
  assert.equal(approvalWrites(db).length, writeCount, 'a repeated discard decides nothing twice');
});

test('F79-A3 discard confirmation shows the list again; a failed queue leaves the mark and approvals alone', async () => {
  const pub = publishApproval();
  const changes = [
    pageLine(1, 'c1', { revision: 3, undo_point: 2 }),
    pageLine(2, 'c2', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 2, undo_point: 1, approval_id: pub.approval_id }),
  ];
  const overview = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes,
    marker: null,
    approvals: [pub],
  });
  const html = renderBar({ chat_id: CHAT_A, overview, initial_view: 'discard_confirm', initial_open: true });
  assert.ok(html.includes('data-changes-list="true"'), 'Discard shows the list again first');
  assert.ok(html.includes('Drafts, not published'));
  assert.ok(html.includes('Needs your yes, goes live'));
  assert.ok(html.includes('data-discard-confirm="true"'));
  assert.ok(html.includes('Discard these 2 changes?'));
  assert.ok(html.includes('This queues 2 page undos'));
  assert.ok(html.includes('1 open request'));
  assert.ok(html.includes('Discard changes'));
  assert.ok(html.includes('Cancel'));

  const busyHtml = renderBar({ chat_id: CHAT_A, overview, initial_view: 'discard_confirm', initial_open: true, busy: 'discard' });
  assert.ok(busyHtml.includes('fs-changes-spin'), 'the button shows a spinner while it works');

  // Failure path: a queue error stops before approvals and the mark are written.
  const db = new FakeSupabase();
  seedApprovals(db, [pub]);
  const feed = new FakeFeed(changes);
  feed.failQueue = true;
  const h = harness({ db, changes, feed });
  const res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body: { action: 'discard', chat_id: CHAT_A } }),
  );
  assert.equal(res.status, 500);
  assert.equal((await readJson(res)).refusal, 'changes_unavailable');
  assert.equal(approvalWrites(db).length, 0);
  assert.equal(feed.markers.size, 0);
  const listed = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(((await listed.json()) as { overview: ChangesOverview }).overview.count, 2, 'the changes are still listed');
});

// ---------------------------------------------------------------------------
// F79-A4 — a change already accepted or approved in chat or Telegram is not
// listed again and cannot be decided twice.
// ---------------------------------------------------------------------------

test('F79-A4 accepted and chat-approved changes are not listed again and are never decided twice', async () => {
  const pub = publishApproval();
  const plan = planApproval('approval_exp_1');
  const chatApproved = approvedInChat('approval_chat_1');
  const centerApproved = approvalSchema.parse({
    ...approvedInChat('approval_center_1'),
    decided_in: 'command_center',
  });
  const db = new FakeSupabase();
  seedApprovals(db, [pub, plan, chatApproved, centerApproved]);
  const changes = [
    pageLine(1, 'c_pub', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 2, what: 'Publish offer', approval_id: pub.approval_id }),
    makeChange(2, { change_id: 'c_exp', item_kind: 'experiment', item_id: 'experiment_demo_1', item_name: 'Headline test', what: 'Set up one test', approval_id: plan.approval_id }),
    pageLine(3, 'c_chat', { page: PAGE_C, item_id: PAGE_C, item_name: 'Thanks page', revision: 2, what: 'Approved in chat', approval_id: chatApproved.approval_id }),
    pageLine(4, 'c_center', { page: PAGE_C, item_id: PAGE_C, item_name: 'Thanks page', revision: 3, what: 'Approved in Command Center', approval_id: centerApproved.approval_id }),
  ];
  const h = harness({ db, changes });

  // Listed: only the two pending items.
  let res = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  let overview = (await readJson(res)).overview as ChangesOverview;
  assert.equal(overview.count, 2);
  assert.deepEqual(overview.lines.map((line) => line.change_id), ['c_pub', 'c_exp']);

  // Confirming the pending two, with stale decisions for already-approved ones included.
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: {
        action: 'accept',
        chat_id: CHAT_A,
        confirm: {
          decisions: [
            { approval_id: pub.approval_id, decision: 'approved' },
            { approval_id: plan.approval_id, decision: 'approved' },
            { approval_id: chatApproved.approval_id, decision: 'approved' },
            { approval_id: centerApproved.approval_id, decision: 'approved' },
          ],
        },
      },
    }),
  );
  assert.equal(res.status, 200);
  const accepted = (await readJson(res)).result as { decided: string[] };
  assert.deepEqual(accepted.decided, [pub.approval_id, plan.approval_id], 'already decided approvals are never decided again');
  assert.equal(approvalUpdateCalls(db, chatApproved.approval_id).length, 0);
  assert.equal(approvalUpdateCalls(db, centerApproved.approval_id).length, 0);
  assert.equal(approvalWrites(db).length, 2);

  // List is empty now; a second accept decides nothing and writes nothing.
  const writesBefore = db.calls.filter((call) => call.op === 'update').length;
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: {
        action: 'accept',
        chat_id: CHAT_A,
        confirm: { decisions: [{ approval_id: pub.approval_id, decision: 'approved' }] },
      },
    }),
  );
  assert.equal(res.status, 200);
  const second = await readJson(res);
  assert.equal((second.overview as ChangesOverview).count, 0);
  assert.deepEqual((second.result as { accepted: number; decided: string[] }).decided, []);
  assert.equal((second.result as { accepted: number }).accepted, 0);
  assert.equal(db.calls.filter((call) => call.op === 'update').length, writesBefore, 'no approval was decided twice');
});

// ---------------------------------------------------------------------------
// F79-A5 — the bar is reachable by keyboard, announces its count to screen
// readers when it changes, and the changes route refuses a caller not signed in.
// ---------------------------------------------------------------------------

test('F79-A5 the bar is keyboard reachable and announces its count to screen readers when it changes', () => {
  const changes = [
    pageLine(1, 'c1', { by: 'agent', what: 'Changed the headline' }),
    pageLine(2, 'c2', { by: 'owner_app', revision: 4, what: 'Moved the section up' }),
  ];
  const overview = buildChangesOverview({ chat_id: CHAT_A, company_id: COMPANY_A, changes, marker: null, approvals: [] });
  const closed = renderBar({ chat_id: CHAT_A, overview });
  const open = renderBar({ chat_id: CHAT_A, overview, initial_open: true });

  // The live region is present from the first render and carries the count.
  assert.match(closed, /role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*data-changes-count="2"/);
  assert.ok(closed.includes('The agent and you made 2 changes across 1 item'));
  assert.match(closed, /role="status"[^>]*>The agent and you made 2 changes across 1 item</);
  const empty = renderBar({ chat_id: CHAT_A, overview: EMPTY_OVERVIEW });
  assert.match(empty, /role="status"[^>]*aria-live="polite"[^>]*>No changes left: 0 changes</);
  assert.equal(empty.includes('data-changes-bar="true"'), false, 'no bar when nothing changed');
  assert.equal(empty.includes('Accept'), false);

  // Controls are native buttons in reading order, with no positive tabindex; the list toggle names the panel.
  assert.ok(closed.includes('aria-label="Changes"'));
  assert.ok(closed.includes('aria-expanded="false"'));
  assert.ok(open.includes('aria-expanded="true"'));
  assert.match(open, /aria-controls="([^"]+-changes-panel)"/);
  assert.match(open, /id="([^"]+-changes-panel)"[^>]*data-changes-list="true"/);
  assert.match(closed, /<button[^>]*type="button"[^>]*class="fs-changes-toggle"/);
  assert.match(closed, /<button[^>]*type="button"[^>]*class="fs-btn fs-btn-ghost fs-changes-discard"[^>]*>.*?Discard/s);
  assert.match(closed, /<button[^>]*type="button"[^>]*class="fs-btn fs-btn-success fs-changes-accept"[^>]*>.*?Accept/s);
  assert.equal(/tabindex="[1-9]/.test(closed), false, 'no positive tabindex');
  assert.ok(closed.indexOf('fs-changes-toggle') < closed.indexOf('fs-changes-discard'));
  assert.ok(closed.indexOf('fs-changes-discard') < closed.indexOf('fs-changes-accept'));

  // The list holds a link and its own Undo button per line; page lines can undo, others say so.
  const withOther = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [
      ...changes,
      makeChange(3, { change_id: 'c3', item_kind: 'quiz', item_id: 'quiz_1', what: 'Added a quiz step' }),
    ],
    marker: null,
    approvals: [],
  });
  const listHtml = renderBar({ chat_id: CHAT_A, overview: withOther, initial_open: true });
  assert.equal((listHtml.match(/class="fs-changes-undo"/g) ?? []).length, 3, 'each line has its own Undo');
  assert.ok(listHtml.includes('aria-label="Undo Changed the headline on'));
  assert.ok(listHtml.includes('title="Undo is for page changes"'));
  assert.ok(listHtml.includes('href="/p/run_demo_1/run_demo_1%3Asolo%3AA?revision=3"'), 'each line opens what it names');
  assert.ok(listHtml.includes('data-by="agent"'));
  assert.ok(listHtml.includes('data-maker="agent">agent</span>'));
  assert.ok(listHtml.includes('data-by="you"'));
  assert.ok(listHtml.includes('data-maker="you">you</span>'));

  // Spinner while a button works, and buttons disabled meanwhile.
  const busyAccept = renderBar({ chat_id: CHAT_A, overview, busy: 'accept' });
  assert.ok(busyAccept.includes('fs-changes-spin'));
  assert.match(busyAccept, /class="fs-btn fs-btn-success fs-changes-accept"[^>]*disabled=""/);
  const busyDiscard = renderBar({ chat_id: CHAT_A, overview, busy: 'discard' });
  assert.ok(busyDiscard.includes('fs-changes-spin'));
  assert.match(busyDiscard, /class="fs-btn fs-btn-ghost fs-changes-discard"[^>]*disabled=""/);
});

test('F79-A5 the changes route refuses a caller who is not signed in', async () => {
  const h = harness({ changes: [pageLine(1, 'c1', { revision: 3 })] });
  const before = h.feed.calls.length;

  const cases: Array<{ name: string; method: string; path: string; body?: unknown; run: (req: Request) => Promise<Response> }> = [
    {
      name: 'list',
      method: 'GET',
      path: `${CHANGES_ROUTE}?chat_id=${CHAT_A}`,
      run: (req) => h.handlers.get(req),
    },
    {
      name: 'accept',
      method: 'POST',
      path: CHANGES_ROUTE,
      body: { action: 'accept', chat_id: CHAT_A },
      run: (req) => h.handlers.post(req),
    },
    {
      name: 'discard',
      method: 'POST',
      path: CHANGES_ROUTE,
      body: { action: 'discard', chat_id: CHAT_A },
      run: (req) => h.handlers.post(req),
    },
    {
      name: 'undo line',
      method: 'POST',
      path: CHANGES_ROUTE,
      body: { action: 'undo_line', chat_id: CHAT_A, change_id: 'c1', confirmed: true },
      run: (req) => h.handlers.post(req),
    },
  ];

  for (const one of cases) {
    let res = await one.run(makeRequest(one.method, one.path, { body: one.body }));
    assert.equal(res.status, 401, `${one.name}: no session is refused`);
    let json = await readJson(res);
    assert.equal(json.ok, false);
    assert.equal(json.refusal, 'no_session');
    for (const key of ['overview', 'result', 'sheet', 'preview', 'changes', 'approvals', 'company_id']) {
      assert.equal(key in json, false, `${one.name}: no company data key ${key}`);
    }
    assert.equal(res.headers.get('set-cookie'), null);

    res = await one.run(makeRequest(one.method, one.path, { body: one.body, token: 'not-a-real-token' }));
    assert.equal(res.status, 401, `${one.name}: an invalid session is refused`);
    json = await readJson(res);
    assert.equal(json.refusal, 'invalid_session');
    assert.equal('overview' in json || 'result' in json, false);
  }
  assert.equal(h.feed.calls.length, before, 'an unsigned caller never reaches the store');
  assert.equal(h.feed.markers.size, 0);
  assert.equal(h.feed.commands.length, 0);

  // A session claiming a company that is not a valid id is refused too.
  let res = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_BAD_CLAIMS }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'invalid_session');

  // Missing settings: unsigned is still 401 before settings are read; signed-in gets 503.
  // F109-A4: a session that was live when its company was frozen is refused.
  const claimsA = h.verifier.tokens.get(TOKEN_A)!;
  h.verifier.tokens.set(TOKEN_A, { ...claimsA, app_on: false });
  res = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(res.status, 404);
  h.verifier.tokens.set(TOKEN_A, claimsA);

  const noDeps = makeChangesHandlers(() => null);
  res = await noDeps.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`));
  assert.equal(res.status, 401);
  res = await noDeps.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(res.status, 503);
  assert.equal((await readJson(res)).refusal, 'changes_unavailable');

  // The top page's first-party cookie is accepted; a garbage cookie is refused.
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  res = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { cookie }));
  assert.equal(res.status, 200);
  res = await h.handlers.get(
    makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { cookie: `${SESSION_COOKIE}=not-json` }),
  );
  assert.equal(res.status, 401);
});

test('F79-A5 bad requests and another company are refused without leaking data', async () => {
  const db = new FakeSupabase();
  const foreignApproval = planApproval('approval_foreign', { company_id: COMPANY_B });
  seedApproval(db, foreignApproval);
  const foreignChange = makeChange(1, {
    change_id: 'c_foreign',
    company_id: COMPANY_B,
    chat_id: CHAT_B,
    item_kind: 'experiment',
    item_id: 'experiment_b',
    what: 'Company B experiment',
    approval_id: foreignApproval.approval_id,
  });
  const h = harness({ db, changes: [foreignChange] });

  // Another company's chat id is not found, and none of its data comes back.
  let res = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_B}`, { token: TOKEN_A }));
  assert.equal(res.status, 404);
  let json = await readJson(res);
  assert.equal(json.refusal, 'chat_not_found');
  assert.equal(JSON.stringify(json).includes('Company B'), false);
  assert.equal(JSON.stringify(json).includes(COMPANY_B), false);

  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body: { action: 'discard', chat_id: CHAT_B } }),
  );
  assert.equal(res.status, 404);
  assert.equal(approvalWrites(db).length, 0);
  assert.equal(h.feed.commands.length, 0);

  // Missing or bad input never touches the store.
  const badPosts: unknown[] = [
    { action: 'nope', chat_id: CHAT_A },
    { action: 'accept' },
    { action: 'accept', chat_id: CHAT_A, company_id: COMPANY_B },
    { action: 'accept', chat_id: CHAT_A, nope: true },
    { action: 'undo_line', chat_id: CHAT_A },
    { action: 'undo_line', chat_id: CHAT_A, change_id: 'c1', confirmed: 'yes' },
  ];
  for (const body of badPosts) {
    res = await h.handlers.post(makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body }));
    assert.equal(res.status, 400, `POST ${JSON.stringify(body)} is a bad request`);
    assert.equal((await readJson(res)).refusal, 'bad_request');
  }
  for (const path of [`${CHANGES_ROUTE}`, `${CHANGES_ROUTE}?chat_id=bad%20id`]) {
    res = await h.handlers.get(makeRequest('GET', path, { token: TOKEN_A }));
    assert.equal(res.status, 400, `GET ${path} is a bad request`);
    assert.equal((await readJson(res)).refusal, 'bad_request');
  }
  res = await h.handlers.post(makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, rawBody: '{oops' }));
  assert.equal(res.status, 400);

  // A store that drops the company filter is still caught by the row checks.
  const leaky = new FakeSupabase();
  seedChats(leaky);
  const foreignForA = pageLine(1, 'c_leak', { company_id: COMPANY_B, chat_id: CHAT_A, revision: 3 });
  const feed = new FakeFeed([foreignForA]);
  feed.dropCompanyFilter = true;
  const leakyHandlers = makeChangesHandlers(() => ({
    verifier: (() => {
      const verifier = new StandInVerifier();
      verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
      return verifier;
    })(),
    storeFor: (session) => makeSupabaseChangesStore(leaky as unknown as SupabaseClient, session, feed),
    now: () => new Date(NOW_ISO),
  }));
  res = await leakyHandlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(res.status, 500);
  json = await readJson(res);
  assert.equal(json.refusal, 'changes_unavailable');
  assert.equal(JSON.stringify(json).includes('c_leak'), false);
  assert.equal(JSON.stringify(json).includes(COMPANY_B), false);

  // Approvals of another company are refused even if a broken store returns them.
  const rogue = makeChangesHandlers(() => {
    const verifier = new StandInVerifier();
    verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
    return {
      verifier,
      now: () => new Date(NOW_ISO),
      storeFor: () => ({
        getChat: async (id: string) => ({ chat_id: id, company_id: COMPANY_A }),
        listChanges: async () => [pageLine(1, 'c_pub', { approval_id: 'approval_pub_1' })],
        getMarker: async () => null,
        saveMarker: async (m: ChangeMarker) => m,
        listApprovals: async () => [foreignApproval],
        decideApproval: async () => {
          throw new Error('must not decide');
        },
        queueUndo: async () => {
          throw new Error('must not queue');
        },
      }),
    };
  });
  res = await rogue.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(res.status, 503);
  json = await readJson(res);
  assert.equal(json.refusal, 'approval_unavailable');
  assert.equal(JSON.stringify(json).includes(COMPANY_B), false);
});

// ---------------------------------------------------------------------------
// F79-A6 — the list holds the agent's changes and the owner's own, each marked
// with who made it; Undo on one line returns that page to the undo point before
// that line through F69, names beforehand every later line of the same page
// that goes with it, and touches no other page.
// ---------------------------------------------------------------------------

test('F79-A6 the list marks each line agent or you, and plans Undo on one line with its later same-page lines', () => {
  const changes = [
    pageLine(1, 'a1', { by: 'agent', revision: 3, undo_point: 2, what: 'Changed the headline' }),
    pageLine(2, 'a2', { by: 'owner_app', revision: 4, undo_point: 3, what: 'Moved the section up' }),
    pageLine(3, 'a3', { by: 'owner_chat', revision: 5, undo_point: 4, what: 'Changed the button words' }),
    pageLine(4, 'b1', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', by: 'agent', revision: 2, undo_point: 1, what: 'Changed offer text' }),
  ];
  const overview = buildChangesOverview({ chat_id: CHAT_A, company_id: COMPANY_A, changes, marker: null, approvals: [] });
  assert.deepEqual(overview.lines.map((line) => [line.change_id, line.by_label]), [
    ['a1', 'agent'],
    ['a2', 'you'],
    ['a3', 'you'],
    ['b1', 'agent'],
  ]);

  // Middle line: later line a3 goes with it; page B is not named and not touched.
  const middle = planUndoLine(overview, 'a2');
  assert.equal(middle.line.change_id, 'a2');
  assert.deepEqual(middle.later_lines.map((line) => line.change_id), ['a3']);
  assert.equal(middle.command.action, 'page.undo');
  assert.equal(middle.command.target.id, PAGE_A);
  assert.deepEqual(middle.command.inputs, { page_key: 'solo', version: 'A', revision: 5, undo_point: 3 });
  assert.equal(pageUndoCommandSchema.safeParse(middle.command).success, true);

  // Earliest line: both later lines of the same page go with it.
  const earliest = planUndoLine(overview, 'a1');
  assert.deepEqual(earliest.later_lines.map((line) => line.change_id), ['a2', 'a3']);
  assert.deepEqual(earliest.command.inputs, { page_key: 'solo', version: 'A', revision: 5, undo_point: 2 });

  // Last line of page B: nothing later goes with it, only page B is touched.
  const lastB = planUndoLine(overview, 'b1');
  assert.deepEqual(lastB.later_lines, []);
  assert.equal(lastB.command.target.id, PAGE_B);
  assert.deepEqual(lastB.command.inputs, { page_key: 'offer', version: 'B', revision: 2, undo_point: 1 });

  // Non-page lines have no page undo; a missing change is not found.
  const withQuiz = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [...changes, makeChange(5, { change_id: 'q1', item_kind: 'quiz', item_id: 'quiz_1', what: 'Added a step' })],
    marker: null,
    approvals: [],
  });
  assert.throws(
    () => planUndoLine(withQuiz, 'q1'),
    (error: unknown) => error instanceof ChangesError && error.code === 'not_page_change',
  );
  assert.throws(
    () => planUndoLine(withQuiz, 'no_such_change'),
    (error: unknown) => error instanceof ChangesError && error.code === 'change_not_found',
  );
  assert.throws(
    () => buildPageUndoCommand({ page: 'bad', revision: 2, undo_point: 1, chat_id: CHAT_A }),
    (error: unknown) => error instanceof ChangesError && error.code === 'not_page_change',
  );
});

test('F79-A6 Undo on one line names later lines first, queues one F69 undo for that page only, and clears only its lines', async () => {
  const changes = [
    pageLine(1, 'a1', { revision: 3, undo_point: 2, what: 'Changed the headline' }),
    pageLine(2, 'a2', { revision: 4, undo_point: 3, by: 'owner_app', what: 'Moved the section up' }),
    pageLine(3, 'a3', { revision: 5, undo_point: 4, what: 'Changed the button words' }),
    pageLine(4, 'b1', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 2, undo_point: 1, what: 'Changed offer text' }),
  ];
  const h = harness({ changes });

  // Without confirmation: 409 naming the later line a3, and nothing queued or cleared.
  let res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: { action: 'undo_line', chat_id: CHAT_A, change_id: 'a2' },
    }),
  );
  assert.equal(res.status, 409);
  let json = await readJson(res);
  assert.equal(json.refusal, 'confirmation_required');
  const preview = json.preview as {
    line: { change_id: string };
    later_lines: Array<{ change_id: string }>;
    command: PageUndoCommand;
  };
  assert.equal(preview.line.change_id, 'a2');
  assert.deepEqual(preview.later_lines.map((line) => line.change_id), ['a3']);
  assert.equal(preview.later_lines.some((line) => line.change_id === 'b1'), false);
  assert.equal(h.feed.commands.length, 0);
  assert.equal(h.feed.markers.size, 0);

  // Confirmed: one command for page A at the undo point before a2; page B untouched.
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: { action: 'undo_line', chat_id: CHAT_A, change_id: 'a2', confirmed: true, later_change_ids: ['a3'], request_key: 'req_undo_1' },
    }),
  );
  assert.equal(res.status, 200);
  json = await readJson(res);
  const result = json.result as {
    action: string;
    undone_change_ids: string[];
    later_change_ids: string[];
    command: PageUndoCommand;
  };
  assert.equal(result.action, 'undo_line');
  assert.deepEqual(result.undone_change_ids, ['a2', 'a3']);
  assert.deepEqual(result.later_change_ids, ['a3']);
  assert.equal(h.feed.commands.length, 1, 'one command, for one page');
  const queued = h.feed.commands[0];
  assert.equal(queued.command.target.id, PAGE_A);
  assert.deepEqual(queued.command.inputs, { page_key: 'solo', version: 'A', revision: 5, undo_point: 3 });
  assert.equal(pageUndoCommandSchema.safeParse(queued.command).success, true);
  assert.deepEqual(queued.command.origin, { door: 'app', ref: `studio:${CHAT_A}` });

  const overview = json.overview as ChangesOverview;
  assert.deepEqual(overview.lines.map((line) => line.change_id), ['a1', 'b1'], 'a2 and a3 cleared; page B untouched');
  const saved = h.feed.markers.get(CHAT_A);
  assert.equal(saved?.action, 'undo_line');
  assert.equal(saved?.through_seq, 0, 'the mark boundary stays; only the undone lines are cleared');
  assert.deepEqual(saved?.cleared_change_ids, ['a2', 'a3']);
  assert.equal(saved?.request_key, 'req_undo_1');

  // Repeating the same Undo finds the line already gone and queues nothing again.
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: { action: 'undo_line', chat_id: CHAT_A, change_id: 'a2', confirmed: true },
    }),
  );
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).refusal, 'change_not_found');
  assert.equal(h.feed.commands.length, 1);

  // Undo on the last page B line: nothing later goes with it, and page A stays as it is.
  res = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_A,
      body: { action: 'undo_line', chat_id: CHAT_A, change_id: 'b1', confirmed: true },
    }),
  );
  assert.equal(res.status, 200);
  json = await readJson(res);
  assert.deepEqual((json.result as { undone_change_ids: string[] }).undone_change_ids, ['b1']);
  assert.equal(h.feed.commands.length, 2);
  assert.equal(h.feed.commands[1].command.target.id, PAGE_B);
  assert.deepEqual(h.feed.commands[1].command.inputs, { page_key: 'offer', version: 'B', revision: 2, undo_point: 1 });
  assert.deepEqual((json.overview as ChangesOverview).lines.map((line) => line.change_id), ['a1']);
  assert.deepEqual(h.feed.markers.get(CHAT_A)?.cleared_change_ids, ['a2', 'a3', 'b1']);

  // A non-page line is refused as not a page change.
  const withQuiz = harness({
    changes: [...changes, makeChange(5, { change_id: 'q1', item_kind: 'quiz', item_id: 'quiz_1', what: 'Added a step' })],
  });
  res = await withQuiz.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, {
      token: TOKEN_MEMBER,
      body: { action: 'undo_line', chat_id: CHAT_A, change_id: 'q1', confirmed: true },
    }),
  );
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).refusal, 'not_page_change');
});

test('F79-A6 the Undo confirmation names every later line of the same page before confirming', () => {
  const changes = [
    pageLine(1, 'a1', { revision: 3, undo_point: 2, what: 'Changed the headline' }),
    pageLine(2, 'a2', { revision: 4, undo_point: 3, by: 'owner_app', what: 'Moved the section up' }),
    pageLine(3, 'a3', { revision: 5, undo_point: 4, what: 'Changed the button words' }),
    pageLine(4, 'b1', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 2, undo_point: 1, what: 'Changed offer text' }),
  ];
  const overview = buildChangesOverview({ chat_id: CHAT_A, company_id: COMPANY_A, changes, marker: null, approvals: [] });

  const middle = renderBar({
    chat_id: CHAT_A,
    overview,
    initial_view: 'undo_confirm',
    initial_change_id: 'a2',
    initial_open: true,
  });
  assert.ok(middle.includes('data-undo-confirm="true"'));
  assert.ok(middle.includes('data-undo-later="true"'), 'the later lines are named first');
  assert.ok(middle.includes('This also undoes these later changes on the same page:'));
  assert.ok(middle.includes('data-later-change-id="a3"'));
  assert.ok(middle.includes('Changed the button words'));
  assert.equal(middle.includes('data-later-change-id="b1"'), false, 'a later line of another page is never named');
  assert.ok(middle.includes('The page goes back to revision 3. No other page is touched.'));
  assert.ok(middle.includes('Undo this change'));
  assert.ok(middle.includes('Cancel'));

  const last = renderBar({
    chat_id: CHAT_A,
    overview,
    initial_view: 'undo_confirm',
    initial_change_id: 'b1',
    initial_open: true,
  });
  assert.ok(last.includes('No later changes on this page go with it.'));
  assert.equal(last.includes('data-undo-later="true"'), false);
  assert.ok(last.includes('The page goes back to revision 1. No other page is touched.'));

  // Earlier lines of another page and earlier lines of this page are not named.
  const earliest = planUndoLine(overview, 'a1');
  assert.deepEqual(earliest.later_lines.map((line) => line.change_id), ['a2', 'a3']);
  assert.equal(earliest.later_lines.some((line) => line.change_id === 'b1'), false);
});

// ---------------------------------------------------------------------------
// The mark, the store adapter and the client calls
// ---------------------------------------------------------------------------

test('the accept/discard mark only moves forward and keeps cleared lines as needed', () => {
  const changes = [
    pageLine(1, 'c1', { revision: 2 }),
    pageLine(2, 'c2', { revision: 3 }),
    pageLine(3, 'c3', { revision: 4 }),
  ];
  const first = markerAfterAcceptOrDiscard({
    marker: marker({ cleared_change_ids: ['c1'] }),
    changes,
    chat_id: CHAT_A,
    through_seq: 2,
    at: NOW_ISO,
    action: 'discard',
    request_key: 'req_1',
  });
  assert.equal(first.through_seq, 2);
  assert.equal(first.action, 'discard');
  assert.deepEqual(first.cleared_change_ids, [], 'cleared ids at or before the new mark are dropped');
  assert.equal(changeMarkerSchema.safeParse(first).success, true);

  const late = markerAfterAcceptOrDiscard({
    marker: first,
    changes,
    chat_id: CHAT_A,
    through_seq: 1,
    at: NOW_ISO,
    action: 'accept',
    request_key: null,
  });
  assert.equal(late.through_seq, 2, 'a late request never moves the mark backwards');

  const undo = markerAfterUndoLine({
    marker: marker({ through_seq: 2, cleared_change_ids: ['c3'] }),
    chat_id: CHAT_A,
    cleared_change_ids: ['c3', 'c4'],
    at: NOW_ISO,
    request_key: null,
  });
  assert.equal(undo.through_seq, 2);
  assert.deepEqual(undo.cleared_change_ids, ['c3', 'c4']);
  assert.equal(undo.action, 'undo_line');
  assert.equal(changeMarkerSchema.safeParse({ ...undo, cleared_change_ids: ['c3', 'c3'] }).success, false);
});

test('Supabase changes store: a yes to an approval that ran out is refused and saves nothing', async () => {
  const pub = publishApproval();
  const db = new FakeSupabase();
  seedApproval(db, pub);
  const store = makeSupabaseChangesStore(
    db as unknown as SupabaseClient,
    { userId: USER_A, companyId: COMPANY_A, role: 'owner' },
    new FakeFeed(),
    decideOver(db),
  );
  await assert.rejects(
    () => store.decideApproval({ approval_id: pub.approval_id, decision: 'approved', decided_by: USER_A, decided_at: pub.request.expires_at }),
    (error: unknown) => error instanceof ChangesError && error.status === 409 && error.message === 'This approval has run out.',
  );
  assert.equal(approvalWrites(db).length, 0);
});

test('Supabase changes store: approvals stay inside the company and only the owner decides', async () => {
  const pub = publishApproval();
  const db = new FakeSupabase();
  seedChats(db);
  seedApproval(db, pub);
  const feed = new FakeFeed();
  const storeA = makeSupabaseChangesStore(
    db as unknown as SupabaseClient,
    { userId: USER_A, companyId: COMPANY_A, role: 'owner' },
    feed,
    decideOver(db),
  );

  const listed = await storeA.listApprovals([pub.approval_id, 'approval_missing']);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].approval_id, pub.approval_id);
  const listCall = db.calls[db.calls.length - 1];
  assert.ok(listCall.filters.some((f) => f.col === 'company_id' && f.kind === 'eq' && f.val === COMPANY_A));
  assert.ok(listCall.filters.some((f) => f.col === 'approval_id' && f.kind === 'in'));

  // A member cannot decide, even through the store directly.
  const storeMember = makeSupabaseChangesStore(
    db as unknown as SupabaseClient,
    { userId: USER_MEMBER, companyId: COMPANY_A, role: 'member' },
    feed,
  );
  await assert.rejects(
    () =>
      storeMember.decideApproval({
        approval_id: pub.approval_id,
        decision: 'approved',
        decided_by: USER_MEMBER,
        decided_at: NOW_ISO,
      }),
    (error: unknown) => error instanceof ChangesError && error.code === 'owner_only',
  );
  assert.equal(approvalWrites(db).length, 0);

  // The owner decides once; a second call returns the first decision and touches nothing.
  const first = await storeA.decideApproval({
    approval_id: pub.approval_id,
    decision: 'approved',
    decided_by: USER_A,
    decided_at: NOW_ISO,
  });
  assert.equal(first.status, 'approved');
  assert.deepEqual(first.decided_by, { kind: 'owner', id: USER_A });
  assert.equal(first.decided_in, 'app');
  assert.equal(first.decided_at, NOW_ISO);
  const updatesAfterFirst = approvalWrites(db).length;
  const second = await storeA.decideApproval({
    approval_id: pub.approval_id,
    decision: 'changes_requested',
    decided_by: USER_A,
    decided_at: NOW_ISO,
  });
  assert.equal(second.status, 'approved', 'a second decision gets the first decision back');
  assert.equal(approvalWrites(db).length, updatesAfterFirst, 'the second decision wrote nothing');

  // Another company's approval is not found.
  await assert.rejects(
    () =>
      storeA.decideApproval({
        approval_id: 'approval_missing',
        decision: 'approved',
        decided_by: USER_A,
        decided_at: NOW_ISO,
      }),
    (error: unknown) => error instanceof ChangesError && error.code === 'approval_unavailable',
  );

  // The stored change feed is passed the signed-in company.
  await storeA.listChanges(CHAT_A);
  assert.ok(feed.calls.some((call) => call === `list:${COMPANY_A}:${CHAT_A}`));

  // Chats are checked through F94's store: a chat of another company is not found.
  await assert.rejects(
    () => storeA.getChat(CHAT_B),
    (error: unknown) => error instanceof ChangesError && error.code === 'chat_not_found',
  );
  const chat = await storeA.getChat(CHAT_A);
  assert.deepEqual(chat, { chat_id: CHAT_A, company_id: COMPANY_A });

  // No stored feed connected: list refuses honestly instead of inventing changes.
  const noFeed = makeSupabaseChangesStore(
    db as unknown as SupabaseClient,
    { userId: USER_A, companyId: COMPANY_A, role: 'owner' },
    null,
  );
  await assert.rejects(
    () => noFeed.listChanges(CHAT_A),
    (error: unknown) => error instanceof ChangesError && error.code === 'changes_unavailable',
  );
});

test('client calls: list, accept with or without the sheet, discard and undo send the right requests', async () => {
  const pub = publishApproval();
  const overview = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes: [pageLine(1, 'c_pub', { page: PAGE_B, item_id: PAGE_B, item_name: 'Offer page', revision: 3, approval_id: pub.approval_id })],
    marker: null,
    approvals: [pub],
  });
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let nextAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true, overview } };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(nextAnswer.body), {
      status: nextAnswer.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const loaded = await fetchChanges(CHAT_A);
    assert.equal(loaded.count, 1);
    assert.equal(calls[0].url, `${CHANGES_ROUTE}?chat_id=${CHAT_A}`);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');

    // A 409 from the route carries the sheet back for the confirmation window.
    nextAnswer = {
      status: 409,
      body: {
        ok: false,
        refusal: 'confirmation_required',
        message: 'Say yes on the confirmation sheet before anything goes live.',
        sheet: goLiveSheet(overview),
      },
    };
    const asked = await acceptChanges(CHAT_A, { request_key: 'req_1' });
    assert.equal(asked.ok, false);
    assert.equal(asked.refusal, 'confirmation_required');
    assert.equal(asked.sheet?.count, 1);
    assert.equal(calls[1].url, CHANGES_ROUTE);
    assert.equal(calls[1].init.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[1].init.body)), {
      action: 'accept',
      chat_id: CHAT_A,
      request_key: 'req_1',
    });

    nextAnswer = {
      status: 200,
      body: {
        ok: true,
        result: { action: 'accept', accepted: 1, decided: [pub.approval_id], go_live: 1 },
        overview: EMPTY_OVERVIEW,
      },
    };
    const confirmed = await acceptChanges(CHAT_A, {
      request_key: 'req_2',
      decisions: [{ approval_id: pub.approval_id, decision: 'approved' }],
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.overview?.count, 0);
    assert.deepEqual(JSON.parse(String(calls[2].init.body)), {
      action: 'accept',
      chat_id: CHAT_A,
      request_key: 'req_2',
      confirm: { decisions: [{ approval_id: pub.approval_id, decision: 'approved' }] },
    });

    nextAnswer = {
      status: 200,
      body: {
        ok: true,
        result: { action: 'discard', discarded: 1, undone_pages: [PAGE_A], request_changes: [], skipped_pages: [] },
        overview: EMPTY_OVERVIEW,
      },
    };
    const discarded = await discardChanges(CHAT_A, { request_key: 'req_3' });
    assert.equal(discarded.ok, true);
    assert.deepEqual(JSON.parse(String(calls[3].init.body)), {
      action: 'discard',
      chat_id: CHAT_A,
      request_key: 'req_3',
    });

    // Confirming an undo line alone (no confirmed flag) returns the preview for the confirmation.
    nextAnswer = {
      status: 409,
      body: {
        ok: false,
        refusal: 'confirmation_required',
        message: 'Confirm the undo before it is queued.',
        preview: planUndoLine(overview, 'c_pub'),
      },
    };
    const previewed = await undoChangeLine(CHAT_A, 'c_pub', false, { request_key: 'req_4' });
    assert.equal(previewed.ok, false);
    assert.equal(previewed.refusal, 'confirmation_required');
    assert.equal(previewed.preview?.line.change_id, 'c_pub');
    assert.deepEqual(JSON.parse(String(calls[4].init.body)), {
      action: 'undo_line',
      chat_id: CHAT_A,
      change_id: 'c_pub',
      confirmed: false,
      request_key: 'req_4',
    });

    nextAnswer = {
      status: 404,
      body: { ok: false, refusal: 'change_not_found', message: 'That change is not in the list any more.' },
    };
    const missing = await undoChangeLine(CHAT_A, 'c_pub', true);
    assert.equal(missing.ok, false);
    assert.equal(missing.refusal, 'change_not_found');
    assert.match(calls[5].url, /\/api\/changes$/);
    const autoKey = JSON.parse(String(calls[5].init.body)).request_key as string;
    assert.match(autoKey, /^changes_/);

    nextAnswer = {
      status: 500,
      body: { ok: false, refusal: 'changes_unavailable', message: 'Changes are not available right now.' },
    };
    await assert.rejects(fetchChanges(CHAT_A), /Changes are not available right now\./);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('the exported changes route module refuses anonymous callers and exposes only GET and POST', async () => {
  const route = await import('../../src/app/api/changes/route');
  assert.equal(typeof route.GET, 'function');
  assert.equal(typeof route.POST, 'function');
  assert.equal('PATCH' in route, false);
  assert.equal('DELETE' in route, false);

  const probes: Array<{ label: string; run: () => Promise<Response> }> = [
    {
      label: 'GET /api/changes',
      run: () => Promise.resolve(route.GET(new Request(`${APP}/api/changes?chat_id=${CHAT_A}`, { method: 'GET' }))),
    },
    {
      label: 'POST /api/changes',
      run: () =>
        Promise.resolve(
          route.POST(
            new Request(`${APP}/api/changes`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'accept', chat_id: CHAT_A }),
            }),
          ),
        ),
    },
  ];
  for (const probe of probes) {
    const res = await probe.run();
    assert.equal(res.status, 401, `${probe.label} refuses an anonymous caller`);
    assert.equal(res.headers.get('set-cookie'), null);
    const json = await readJson(res);
    assert.equal(json.refusal, 'no_session');
    for (const key of ['overview', 'result', 'sheet', 'preview', 'changes', 'approvals']) {
      assert.equal(key in json, false, `${probe.label}: no company data key ${key}`);
    }
  }
});

test('helpers: UTC seconds, page.undo command shape and approval words', () => {
  assert.equal(utcSeconds(new Date('2026-12-23T12:00:00.987Z')), '2026-12-23T12:00:00Z');
  const command = buildPageUndoCommand({ page: PAGE_A, revision: 4, undo_point: 2, chat_id: CHAT_A });
  assert.deepEqual(command, {
    action: 'page.undo',
    target: { kind: 'page', id: PAGE_A },
    inputs: { page_key: 'solo', version: 'A', revision: 4, undo_point: 2 },
    origin: { door: 'app', ref: `studio:${CHAT_A}` },
  });
  assert.equal(pageUndoCommandSchema.safeParse(command).success, true);
  assert.equal(pageUndoCommandSchema.safeParse({ ...command, extra: true }).success, false);
  assert.throws(() => buildPageUndoCommand({ page: PAGE_A, revision: 2, undo_point: 2, chat_id: CHAT_A }));

  const words = approvalWords(planApproval('approval_plan_1'));
  assert.equal(words.kind, 'plan_build');
  assert.equal(words.target, 'experiment experiment_demo_1');
  assert.equal(words.amount, null);
  assert.deepEqual(words.pages, []);
});

test('the stored feed seam: connectChangesFeed lets the production store pick it up', async () => {
  const feed = new FakeFeed([pageLine(1, 'c1', { revision: 4, undo_point: 3 })]);
  connectChangesFeed(feed);
  try {
    assert.equal(currentChangesFeed(), feed);
    const db = new FakeSupabase();
    seedChats(db);
    const store = makeSupabaseChangesStore(db as unknown as SupabaseClient, {
      userId: USER_A,
      companyId: COMPANY_A,
      role: 'owner',
    });
    const changes = await store.listChanges(CHAT_A);
    assert.equal(changes.length, 1);
    const command = buildPageUndoCommand({ page: PAGE_A, revision: 4, undo_point: 3, chat_id: CHAT_A });
    await store.queueUndo(command, ['c1']);
    assert.equal(feed.commands.length, 1);
    assert.deepEqual(feed.commands[0].command, command);
    assert.equal(feed.commands[0].session.companyId, COMPANY_A);
  } finally {
    connectChangesFeed(null);
  }
  assert.equal(currentChangesFeed(), null);
});

test('earlier accepted work on the same page stays: discard goes back to the undo point after it', () => {
  const changes = [
    pageLine(1, 'accepted', { revision: 2, undo_point: 1, what: 'Accepted change' }),
    pageLine(2, 'new_1', { revision: 3, undo_point: 2, what: 'New change one' }),
    pageLine(3, 'new_2', { revision: 4, undo_point: 3, what: 'New change two' }),
  ];
  const overview = buildChangesOverview({
    chat_id: CHAT_A,
    company_id: COMPANY_A,
    changes,
    marker: marker({ through_seq: 1 }),
    approvals: [],
  });
  assert.deepEqual(overview.lines.map((line) => line.change_id), ['new_1', 'new_2']);
  const plans = planDiscard(overview);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].command.inputs, { page_key: 'solo', version: 'A', revision: 4, undo_point: 2 });
  assert.equal(plans[0].command.inputs.undo_point === 2, true, 'the accepted revision 2 is the undo point, not revision 1');
});

test('F65-A1: the changes route answers not found for a company whose app is off', async () => {
  const h = harness();
  h.verifier.tokens.get(TOKEN_A)!.app_on = false;
  const read = await h.handlers.get(makeRequest('GET', `${CHANGES_ROUTE}?chat_id=${CHAT_A}`, { token: TOKEN_A }));
  assert.equal(read.status, 404);
  assert.equal((await readJson(read)).refusal, 'not_found');
  const write = await h.handlers.post(
    makeRequest('POST', CHANGES_ROUTE, { token: TOKEN_A, body: { action: 'accept', chat_id: CHAT_A } }),
  );
  assert.equal(write.status, 404);
  assert.deepEqual(h.feed.calls, [], 'no change record is read or written');
});
