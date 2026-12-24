import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  StoreRefusal,
  createStore,
  sessionFromClaims,
  validateSession,
  type ChatCreate,
  type ChatRow,
  type DashboardCreate,
  type NoteCreate,
  type StoreSession,
} from '../../src/lib/store';
import { SESSION_HEADER, type SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { makeBrainHandlers } from '../../src/app/api/brain/route-factory';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const USER_SUPPORT = 'd0000000-0000-4000-8000-000000000001';

const CHAT_A = '10000004-1111-4000-8000-000000000001';
const CHAT_B = '10000004-2222-4000-8000-000000000002';
const DASH_A = '10000007-1111-4000-8000-000000000001';
const DASH_B = '10000007-2222-4000-8000-000000000002';
const NOTE_A = '10000008-1111-4000-8000-000000000001';
const NOTE_B = '10000008-2222-4000-8000-000000000002';

const SESSION_A: StoreSession = validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'owner' });
const SESSION_B: StoreSession = validateSession({ userId: USER_B, companyId: COMPANY_B, role: 'owner' });

// ---------------------------------------------------------------------------
// A stand-in for the Supabase server client. It records every query and its
// filters, and can be told to misbehave: ignore the company filter or return a
// row from another company on insert, so the store's own checks are proven.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Filter = { col: string; val: unknown };
type Call = {
  table: string;
  op: string;
  filters: Filter[];
  order: { col: string; ascending: boolean } | null;
  payload: Row | null;
};
type Result = { data: unknown; error: { message: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { chats: [], dashboards: [], notes: [] };
  calls: Call[] = [];
  dropCompanyFilter = false;
  overrideInsertCompanyId: string | null = null;
  failOn: string | null = null;
  private nextId = 1;

  seed(table: string, row: Row): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push({ ...row });
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  newId(): string {
    const id = `00000000-0000-4000-8000-${String(this.nextId).padStart(12, '0')}`;
    this.nextId += 1;
    return id;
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
  private orderBy: { col: string; ascending: boolean } | null = null;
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
    this.filters.push({ col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orderBy = { col, ascending: opts?.ascending !== false };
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
      return row[filter.col] === filter.val;
    });
  }

  private run(mode: 'list' | 'single' | 'maybeSingle'): Result {
    this.db.calls.push({
      table: this.table,
      op: this.op,
      filters: this.filters.map((filter) => ({ ...filter })),
      order: this.orderBy ? { ...this.orderBy } : null,
      payload: this.payload ? { ...this.payload } : null,
    });
    if (this.db.failOn === this.table) {
      return { data: null, error: { message: 'stand-in database refused' } };
    }
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    if (this.op === 'insert') {
      const now = '2026-12-23T12:00:00Z';
      const row: Row = { id: this.db.newId(), created_at: now, updated_at: now, ...this.payload };
      if (this.db.overrideInsertCompanyId) row.company_id = this.db.overrideInsertCompanyId;
      rows.push(row);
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
      return this.finish(changed, mode);
    }
    if (this.op === 'delete') {
      const removed: Row[] = [];
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (this.matches(rows[i])) removed.unshift(...rows.splice(i, 1));
      }
      return this.finish(removed, mode);
    }
    const selected = rows.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    if (this.orderBy) {
      const { col, ascending } = this.orderBy;
      selected.sort((a, b) => {
        const left = String(a[col]);
        const right = String(b[col]);
        const cmp = left < right ? -1 : left > right ? 1 : 0;
        return ascending ? cmp : -cmp;
      });
    }
    return this.finish(selected, mode);
  }

  private finish(rows: Row[], mode: 'list' | 'single' | 'maybeSingle'): Result {
    if (mode === 'list') return { data: rows, error: null };
    if (rows.length === 0) return { data: null, error: mode === 'single' ? { message: 'no row' } : null };
    if (rows.length > 1) return { data: null, error: { message: 'more than one row' } };
    return { data: rows[0], error: null };
  }
}

function seeded(): FakeSupabase {
  const db = new FakeSupabase();
  db.seed('chats', {
    id: CHAT_A, company_id: COMPANY_A, title: 'Company A chat', state: 'idle',
    last_activity_at: '2026-12-22T15:00:00Z', hidden: false,
    created_at: '2026-12-22T14:00:00Z', updated_at: '2026-12-22T15:00:00Z',
  });
  db.seed('chats', {
    id: CHAT_B, company_id: COMPANY_B, title: 'Company B chat', state: 'idle',
    last_activity_at: '2026-12-22T14:00:00Z', hidden: false,
    created_at: '2026-12-22T13:00:00Z', updated_at: '2026-12-22T14:00:00Z',
  });
  db.seed('dashboards', {
    id: DASH_A, company_id: COMPANY_A, dashboard_name: 'Main', layout: {}, tiles: [],
    created_at: '2026-12-22T14:00:00Z', updated_at: '2026-12-22T14:00:00Z',
  });
  db.seed('dashboards', {
    id: DASH_B, company_id: COMPANY_B, dashboard_name: 'Main', layout: {}, tiles: [],
    created_at: '2026-12-22T13:00:00Z', updated_at: '2026-12-22T13:00:00Z',
  });
  db.seed('notes', {
    id: NOTE_A, company_id: COMPANY_A, scope: 'company', text: 'Company A rule', author_id: USER_A,
    created_at: '2026-12-22T14:00:00Z', updated_at: '2026-12-22T14:00:00Z',
  });
  db.seed('notes', {
    id: NOTE_B, company_id: COMPANY_B, scope: 'company', text: 'Company B rule', author_id: USER_B,
    created_at: '2026-12-22T13:00:00Z', updated_at: '2026-12-22T13:00:00Z',
  });
  return db;
}

function storeFor(db: FakeSupabase, session: StoreSession) {
  return createStore(db as unknown as SupabaseClient, session);
}

function refusal(entity: string | null, pattern: RegExp) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof StoreRefusal, `expected StoreRefusal, got ${String(error)}`);
    if (entity !== null) assert.equal(error.entity, entity);
    assert.match(error.message, pattern);
    return true;
  };
}

function hasCompanyFilter(call: Call, companyId: string): boolean {
  return call.filters.some((filter) => filter.col === 'company_id' && filter.val === companyId);
}

// ---------------------------------------------------------------------------
// F94-A6 — the session and the company come from the server, never the browser
// ---------------------------------------------------------------------------

test('F94-A6 session: company and role come from verified server claims', () => {
  const owner = sessionFromClaims({
    sub: USER_A,
    app_metadata: { company_id: COMPANY_A, company_role: 'owner', provider: 'email' },
    user_metadata: { company_id: COMPANY_B, company_role: 'owner' },
  });
  assert.deepEqual(owner, { userId: USER_A, companyId: COMPANY_A, role: 'owner' });
  assert.equal(Object.isFrozen(owner), true, 'the session is bound once and cannot be changed');

  const member = sessionFromClaims({
    sub: USER_A,
    app_metadata: { company_id: COMPANY_B, role: 'member' },
  });
  assert.equal(member.role, 'member');
  assert.equal(member.companyId, COMPANY_B);

  const support = sessionFromClaims({
    sub: USER_SUPPORT,
    app_metadata: { company_id: COMPANY_A, company_role: 'support' },
  });
  assert.equal(support.role, 'support');

  assert.throws(() => sessionFromClaims({}), refusal(null, /signed-in person|session/));
  assert.throws(
    () => sessionFromClaims({ sub: USER_A, app_metadata: { company_role: 'owner' } }),
    refusal(null, /session has no company/),
  );
  assert.throws(
    () => sessionFromClaims({ sub: USER_A, user_metadata: { company_id: COMPANY_A, company_role: 'owner' } }),
    refusal(null, /session has no company/),
    'user_metadata is user-editable and is never read for the company',
  );
  assert.throws(
    () => sessionFromClaims({ sub: USER_A, app_metadata: { company_id: COMPANY_A } }),
    refusal(null, /session has no company role/),
  );
  assert.throws(
    () => sessionFromClaims({ sub: USER_A, app_metadata: { company_id: COMPANY_A, company_role: 'admin' } }),
    refusal(null, /session has no company role/),
  );
  assert.throws(
    () => sessionFromClaims({ sub: USER_A, app_metadata: { company_id: 'company-a', company_role: 'owner' } }),
    refusal(null, /session has no company/),
  );
  const withExtra = validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'owner', extra: true });
  assert.deepEqual(withExtra, { userId: USER_A, companyId: COMPANY_A, role: 'owner' }, 'only the three session fields are kept');
});

test('F94-A6 session: validateSession rejects missing person, company or role', () => {
  assert.throws(() => validateSession(null), refusal(null, /signed-in session is needed/));
  assert.throws(() => validateSession({ companyId: COMPANY_A, role: 'owner' }), refusal(null, /signed-in person/));
  assert.throws(() => validateSession({ userId: USER_A, role: 'owner' }), refusal(null, /session has no company/));
  assert.throws(() => validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'boss' }), refusal(null, /session has no company role/));
});

test('F94-A6 store constructor refuses a missing client or bad session', () => {
  assert.throws(() => createStore({} as unknown as SupabaseClient, SESSION_A), refusal(null, /database client is needed/));
  assert.throws(
    () => createStore(seeded() as unknown as SupabaseClient, { userId: USER_A, companyId: '', role: 'owner' } as StoreSession),
    refusal(null, /session has no company/),
  );
});

// ---------------------------------------------------------------------------
// F94-A6 — every read and write takes the company from the session
// ---------------------------------------------------------------------------

test('F94-A6 every read and write is filtered by the session company, and no call takes a company argument', async () => {
  const db = seeded();
  const store = storeFor(db, SESSION_A);

  // No store method takes a company or session argument.
  assert.equal(store.listChats.length, 0);
  assert.equal(store.getChat.length, 1);
  assert.equal(store.createChat.length, 0);
  assert.equal(store.updateChat.length, 2);
  assert.equal(store.deleteChat.length, 1);
  assert.equal(store.listDashboards.length, 0);
  assert.equal(store.getDashboard.length, 1);
  assert.equal(store.createDashboard.length, 1);
  assert.equal(store.updateDashboard.length, 2);
  assert.equal(store.deleteDashboard.length, 1);
  assert.equal(store.listNotes.length, 0);
  assert.equal(store.getNote.length, 1);
  assert.equal(store.createNote.length, 1);
  assert.equal(store.updateNote.length, 2);
  assert.equal(store.deleteNote.length, 1);

  const chat = await store.createChat({ title: 'Own chat' });
  assert.equal(chat.company_id, COMPANY_A);
  await store.listChats();
  await store.getChat(CHAT_A);
  await store.updateChat(chat.id as string, { state: 'working' });
  await store.deleteChat(chat.id as string);

  const dash = await store.createDashboard({ dashboard_name: 'Own board' });
  assert.equal(dash.company_id, COMPANY_A);
  await store.listDashboards();
  await store.getDashboard(DASH_A);
  await store.updateDashboard(dash.id as string, { tiles: [{ tile: 1 }] });
  await store.deleteDashboard(dash.id as string);

  const note = await store.createNote({ scope: 'company', text: 'Own note' });
  assert.equal(note.company_id, COMPANY_A);
  await store.listNotes();
  await store.getNote(NOTE_A);
  await store.updateNote(note.id as string, { text: 'Own note edited' });
  await store.deleteNote(note.id as string);

  assert.equal(db.calls.length, 18, 'every call reached the database (listNotes and note update/delete make two each)');
  for (const call of db.calls) {
    if (call.op === 'insert') {
      assert.equal(call.payload?.company_id, COMPANY_A, 'insert writes the session company, never another');
    } else {
      assert.ok(hasCompanyFilter(call, COMPANY_A), `${call.op} on ${call.table} carries company_id from the session`);
    }
  }
  assert.equal(db.rows('chats').filter((row) => row.company_id === COMPANY_B).length, 1, 'company B rows are untouched');
});

test('F94-A6 refuses a chat, dashboard or note of another company', async () => {
  const db = seeded();
  const store = storeFor(db, SESSION_A);

  const chatB = db.rows('chats').find((row) => row.id === CHAT_B) as Row;
  const dashB = db.rows('dashboards').find((row) => row.id === DASH_B) as Row;
  const noteB = db.rows('notes').find((row) => row.id === NOTE_B) as Row;

  await assert.rejects(store.getChat(CHAT_B), refusal('chat', /not in this company/));
  await assert.rejects(store.updateChat(CHAT_B, { title: 'Taken over' }), refusal('chat', /not in this company/));
  await assert.rejects(store.deleteChat(CHAT_B), refusal('chat', /not in this company/));
  assert.equal(chatB.title, 'Company B chat', 'company B chat is unchanged');

  await assert.rejects(store.getDashboard(DASH_B), refusal('dashboard', /not in this company/));
  await assert.rejects(store.updateDashboard(DASH_B, { dashboard_name: 'Taken over' }), refusal('dashboard', /not in this company/));
  await assert.rejects(store.deleteDashboard(DASH_B), refusal('dashboard', /not in this company/));
  assert.equal(dashB.dashboard_name, 'Main', 'company B dashboard is unchanged');

  await assert.rejects(store.getNote(NOTE_B), refusal('note', /not in this company/));
  await assert.rejects(store.updateNote(NOTE_B, { text: 'Taken over' }), refusal('note', /not in this company/));
  await assert.rejects(store.deleteNote(NOTE_B), refusal('note', /not in this company/));
  assert.equal(noteB.text, 'Company B rule', 'company B note is unchanged');

  const chats = await store.listChats();
  assert.deepEqual(chats.map((row) => row.id), [CHAT_A], 'the list holds only this company rows');
  const dashboards = await store.listDashboards();
  assert.deepEqual(dashboards.map((row) => row.id), [DASH_A]);
  const notes = await store.listNotes();
  assert.deepEqual(notes.map((row) => row.id), [NOTE_A]);

  for (const call of db.calls) {
    assert.ok(hasCompanyFilter(call, COMPANY_A), `${call.op} on ${call.table} is scoped to company A`);
  }
  await assert.rejects(store.getChat('not-a-uuid'), refusal('chat', /id is not valid/));
  await assert.rejects(store.getNote('123'), refusal('note', /id is not valid/));
});

test('F94-A6 refuses another company row even if the client drops the company filter', async () => {
  const db = seeded();
  db.dropCompanyFilter = true;
  const store = storeFor(db, SESSION_A);

  await assert.rejects(store.getChat(CHAT_B), refusal('chat', /belongs to another company/));
  await assert.rejects(store.getDashboard(DASH_B), refusal('dashboard', /belongs to another company/));
  await assert.rejects(store.getNote(NOTE_B), refusal('note', /belongs to another company/));
  await assert.rejects(store.listChats(), refusal('chat', /belongs to another company/));
  await assert.rejects(store.listDashboards(), refusal('dashboard', /belongs to another company/));
  await assert.rejects(store.listNotes(), refusal('note', /belongs to another company/));
  for (const call of db.calls) {
    assert.ok(hasCompanyFilter(call, COMPANY_A), 'the store still sent the session company filter');
  }

  db.dropCompanyFilter = false;
  db.overrideInsertCompanyId = COMPANY_B;
  await assert.rejects(store.createChat({ title: 'Sneaky' }), refusal('chat', /belongs to another company/));
  db.overrideInsertCompanyId = COMPANY_A;
});

test('F94-A6 a request that tries to pass a company_id is refused; author comes from the session', async () => {
  const db = seeded();
  const store = storeFor(db, SESSION_A);

  const withCompany = (companyId: string) => ({ title: 'From browser', company_id: companyId });
  await assert.rejects(store.createChat(withCompany(COMPANY_B) as unknown as ChatCreate), refusal('chat', /company_id comes from the session/));
  await assert.rejects(store.createChat(withCompany(COMPANY_A) as unknown as ChatCreate), refusal('chat', /company_id comes from the session/));
  assert.equal(db.calls.length, 0, 'nothing was sent to the database');

  const chat = await store.createChat({ title: 'Own chat', state: 'working', hidden: true });
  assert.equal(chat.company_id, COMPANY_A);
  assert.equal(chat.title, 'Own chat');
  assert.equal(chat.state, 'working');
  assert.equal(chat.hidden, true);

  await assert.rejects(
    store.updateChat(CHAT_A, { hidden: true, company_id: COMPANY_B } as unknown as ChatCreate),
    refusal('chat', /company_id comes from the session/),
  );
  await assert.rejects(
    store.createDashboard({ dashboard_name: 'Board', company_id: COMPANY_B } as unknown as DashboardCreate),
    refusal('dashboard', /company_id comes from the session/),
  );
  await assert.rejects(
    store.updateDashboard(DASH_A, { tiles: [], company_id: COMPANY_B } as unknown as DashboardCreate),
    refusal('dashboard', /company_id comes from the session/),
  );
  await assert.rejects(
    store.createNote({ scope: 'company', text: 'Note', company_id: COMPANY_B } as unknown as NoteCreate),
    refusal('note', /company_id comes from the session/),
  );

  const dash = await store.createDashboard({ dashboard_name: 'Board' });
  assert.equal(dash.company_id, COMPANY_A);
  assert.deepEqual(dash.layout, {});
  assert.deepEqual(dash.tiles, []);

  await assert.rejects(
    store.createNote({ scope: 'company', text: 'Note', author_id: USER_B } as unknown as NoteCreate),
    refusal('note', /unknown field author_id/),
  );
  const note = await store.createNote({ scope: 'me', text: 'My note' });
  assert.equal(note.company_id, COMPANY_A);
  assert.equal(note.author_id, USER_A, 'the author is the signed-in person, never the request');
  await assert.rejects(
    store.updateNote(NOTE_A, { text: 'Edited', author_id: USER_B } as unknown as NoteCreate),
    refusal('note', /unknown field author_id/),
  );
  const edited = await store.updateNote(NOTE_A, { text: 'Edited' });
  assert.equal(edited.text, 'Edited');
  assert.equal(edited.author_id, USER_A, 'the author is never changed by an update');
  assert.equal(edited.company_id, COMPANY_A);
});

test('F94-A6 input checks refuse bad titles, states, names, scopes and texts', async () => {
  const db = seeded();
  const store = storeFor(db, SESSION_A);

  await assert.rejects(store.createChat({ title: 'x'.repeat(201) }), refusal('chat', /title must be 0 to 200/));
  await assert.rejects(store.createChat({ state: 'asleep' as ChatCreate['state'] }), refusal('chat', /state must be idle/));
  await assert.rejects(store.createChat({ hidden: 'yes' as unknown as boolean }), refusal('chat', /hidden must be true or false/));
  await assert.rejects(store.createChat({ nope: true } as unknown as ChatCreate), refusal('chat', /unknown field nope/));
  await assert.rejects(store.updateChat(CHAT_A, { title: 'x'.repeat(201) }), refusal('chat', /title must be 0 to 200/));
  await assert.rejects(store.updateChat('not-a-uuid', { title: 'ok' }), refusal('chat', /id is not valid/));

  await assert.rejects(store.createDashboard({ dashboard_name: '' }), refusal('dashboard', /name must be 1 to 120/));
  await assert.rejects(store.createDashboard({ dashboard_name: 'x'.repeat(121) }), refusal('dashboard', /name must be 1 to 120/));
  await assert.rejects(
    store.createDashboard({ dashboard_name: 'Board', layout: [] as unknown as Record<string, unknown> }),
    refusal('dashboard', /layout must be an object/),
  );
  await assert.rejects(
    store.createDashboard({ dashboard_name: 'Board', tiles: {} as unknown as unknown[] }),
    refusal('dashboard', /tiles must be a list/),
  );

  await assert.rejects(store.createNote({ scope: 'team' as NoteCreate['scope'], text: 'Hello' }), refusal('note', /scope must be me or company/));
  await assert.rejects(store.createNote({ scope: 'company', text: '' }), refusal('note', /text must be 1 to 500/));
  await assert.rejects(store.createNote({ scope: 'company', text: 'x'.repeat(501) }), refusal('note', /text must be 1 to 500/));
  await assert.rejects(store.updateNote(NOTE_A, { text: '' }), refusal('note', /text must be 1 to 500/));
});

test('F94-A6 support sessions read only; member sessions write their own company; a database refusal is a StoreRefusal', async () => {
  const db = seeded();
  const support = storeFor(db, validateSession({ userId: USER_SUPPORT, companyId: COMPANY_A, role: 'support' }));
  const chats = await support.listChats();
  assert.deepEqual(chats.map((row) => row.id), [CHAT_A]);
  const note = await support.getNote(NOTE_A);
  assert.equal(note.id, NOTE_A);
  await assert.rejects(support.createChat({ title: 'Support write' }), refusal('chat', /support sessions are read-only/));
  await assert.rejects(support.updateNote(NOTE_A, { text: 'Support write' }), refusal('note', /support sessions are read-only/));
  await assert.rejects(support.deleteDashboard(DASH_A), refusal('dashboard', /support sessions are read-only/));

  const member = storeFor(db, validateSession({ userId: USER_A, companyId: COMPANY_A, role: 'member' }));
  const created = await member.createNote({ scope: 'company', text: 'Member draft' });
  assert.equal(created.company_id, COMPANY_A);
  const updated = await member.updateNote(created.id as string, { text: 'Member draft edited' });
  assert.equal(updated.text, 'Member draft edited');
  await member.deleteNote(created.id as string);
  await assert.rejects(member.getNote(created.id as string), refusal('note', /not in this company/));
  await assert.rejects(member.getChat(CHAT_B), refusal('chat', /not in this company/));

  const failing = seeded();
  failing.failOn = 'chats';
  const failingStore = storeFor(failing, SESSION_A);
  await assert.rejects(failingStore.listChats(), refusal('chat', /request was refused: stand-in database refused/));

  const otherDb = seeded();
  const otherStore = storeFor(otherDb, SESSION_B);
  const otherChat = await otherStore.getChat(CHAT_B);
  assert.equal(otherChat.id, CHAT_B, 'company B reads its own chat from its own session');
  await assert.rejects(otherStore.getChat(CHAT_A), refusal('chat', /not in this company/), 'company B cannot read company A');
});

test("F94 notes: a 'me' note of another author is not listed and is refused", async () => {
  const db = seeded();
  const OTHER_ME_NOTE = '10000008-1111-4000-8000-00000000000b';
  const OWN_ME_NOTE = '10000008-1111-4000-8000-00000000000c';
  db.seed('notes', {
    id: OTHER_ME_NOTE, company_id: COMPANY_A, scope: 'me', text: 'Private note of another author', author_id: USER_B,
    created_at: '2026-12-22T15:00:00Z', updated_at: '2026-12-22T15:00:00Z',
  });
  db.seed('notes', {
    id: OWN_ME_NOTE, company_id: COMPANY_A, scope: 'me', text: 'My own private note', author_id: USER_A,
    created_at: '2026-12-22T16:00:00Z', updated_at: '2026-12-22T16:00:00Z',
  });
  const store = storeFor(db, SESSION_A);

  const notes = await store.listNotes();
  assert.deepEqual(
    notes.map((row) => row.id),
    [OWN_ME_NOTE, NOTE_A],
    'the list holds company notes plus only this person own me notes, newest first',
  );
  assert.equal(notes.some((row) => row.id === OTHER_ME_NOTE), false, 'another author me note is not listed');

  const own = await store.getNote(OWN_ME_NOTE);
  assert.equal(own.text, 'My own private note', 'a person reads their own me note');
  await assert.rejects(store.getNote(OTHER_ME_NOTE), refusal('note', /belongs to another person/));
  await assert.rejects(store.updateNote(OTHER_ME_NOTE, { text: 'Taken over' }), refusal('note', /belongs to another person/));
  await assert.rejects(store.deleteNote(OTHER_ME_NOTE), refusal('note', /belongs to another person/));
  const otherRow = db.rows('notes').find((row) => row.id === OTHER_ME_NOTE) as Row;
  assert.equal(otherRow.text, 'Private note of another author', 'another author me note is unchanged');
  assert.equal(otherRow.author_id, USER_B);

  const listCalls = db.calls.filter((call) => call.table === 'notes' && call.op === 'select' && call.order !== null);
  assert.equal(listCalls.length, 2, 'listNotes asks for company notes and own me notes');
  assert.ok(
    listCalls.some((call) => call.filters.some((filter) => filter.col === 'scope' && filter.val === 'company')),
    'one query asks for company notes',
  );
  assert.ok(
    listCalls.some(
      (call) =>
        call.filters.some((filter) => filter.col === 'scope' && filter.val === 'me') &&
        call.filters.some((filter) => filter.col === 'author_id' && filter.val === USER_A),
    ),
    'one query asks for this person me notes only',
  );
});

test("F94G notes: a 'me' note is shown only to its author, including through the F86 Brain snapshot", async () => {
  const USER_A2 = 'a0000000-0000-4000-8000-000000000002';
  const OWN_ME_NOTE = '10000008-1111-4000-8000-00000000000d';
  const OTHER_ME_NOTE = '10000008-1111-4000-8000-00000000000e';
  const OTHER_COMPANY_NOTE = '10000008-1111-4000-8000-00000000000f';
  const db = seeded();
  db.seed('notes', {
    id: OWN_ME_NOTE, company_id: COMPANY_A, scope: 'me', text: 'My own private note', author_id: USER_A,
    created_at: '2026-12-22T16:00:00Z', updated_at: '2026-12-22T16:00:00Z',
  });
  db.seed('notes', {
    id: OTHER_ME_NOTE, company_id: COMPANY_A, scope: 'me', text: 'Another person private note', author_id: USER_A2,
    created_at: '2026-12-22T15:00:00Z', updated_at: '2026-12-22T15:00:00Z',
  });
  db.seed('notes', {
    id: OTHER_COMPANY_NOTE, company_id: COMPANY_A, scope: 'company', text: 'Their company rule', author_id: USER_A2,
    created_at: '2026-12-22T14:30:00Z', updated_at: '2026-12-22T14:30:00Z',
  });
  const SESSION_A2 = validateSession({ userId: USER_A2, companyId: COMPANY_A, role: 'member' });

  // The author reads their own me note; another person in the same company does not.
  assert.deepEqual(
    (await storeFor(db, SESSION_A).listNotes()).map((row) => row.id),
    [OWN_ME_NOTE, OTHER_COMPANY_NOTE, NOTE_A],
    'company notes of any author stay visible; only this person me note is listed',
  );
  assert.deepEqual(
    (await storeFor(db, SESSION_A2).listNotes()).map((row) => row.id),
    [OTHER_ME_NOTE, OTHER_COMPANY_NOTE, NOTE_A],
    'the other person sees their own me note, never this person me note',
  );

  // F86's Brain snapshot reads notes through the same store: no other person's me note leaks.
  const tokens = new Map<string, SessionClaims>([
    ['token-a', {
      company_id: COMPANY_A, owner_id: USER_A, role: 'owner',
      expires_at: '2026-12-23T13:00:00Z', app_on: true,
    }],
    ['token-a2', {
      company_id: COMPANY_A, owner_id: USER_A2, role: 'member',
      expires_at: '2026-12-23T13:00:00Z', app_on: true,
    }],
  ]);
  const verifier: SessionVerifier = {
    async verify(token) {
      const claims = tokens.get(token);
      return claims ? { ok: true, claims } : { ok: false };
    },
  };
  const handlers = makeBrainHandlers(() => ({
    verifier,
    storeFor: (session) => storeFor(db, session),
    connectionsFor: () => ({}),
  }));
  const snapshotIds = async (token: string): Promise<string[]> => {
    const response = await handlers.snapshot(
      new Request('https://app.example.test/api/brain', { headers: { [SESSION_HEADER]: token } }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; notes: Array<{ note_id: string }> };
    assert.equal(body.ok, true);
    return body.notes.map((note) => note.note_id);
  };
  assert.deepEqual(
    await snapshotIds('token-a'),
    [OWN_ME_NOTE, OTHER_COMPANY_NOTE, NOTE_A],
    'the snapshot shows the asker own me note and every company note',
  );
  assert.deepEqual(
    await snapshotIds('token-a2'),
    [OTHER_ME_NOTE, OTHER_COMPANY_NOTE, NOTE_A],
    'the snapshot hides the other person me note from a different person in the same company',
  );
});

// ---------------------------------------------------------------------------
// Schema, wall test and workflow: what can be proven about the SQL without a
// PostgreSQL server on this Mac (the throwaway database runs it on GitHub).
// ---------------------------------------------------------------------------

const migration = readFileSync(join(repoRoot, 'supabase/migrations/0002_walls.sql'), 'utf8');
const coreMigration = readFileSync(join(repoRoot, 'supabase/migrations/0001_core.sql'), 'utf8');
const wallTest = readFileSync(join(repoRoot, 'supabase/tests/walls.test.sql'), 'utf8');
const workflow = readFileSync(join(repoRoot, '.github/workflows/walls.yml'), 'utf8');
const storeSource = readFileSync(join(repoRoot, 'apps/web/src/lib/store.ts'), 'utf8');

function tablesIn(sql: string): string[] {
  return [...sql.matchAll(/create table if not exists public\.([a-z_][a-z0-9_]*)/gi)].map((match) => match[1]);
}

test('F94-A3/A5 migration: session hook, worker user, approvals owner-only rule and security_invoker views', () => {
  // The session-claims hook reads memberships and writes company + role into app_metadata.
  assert.ok(migration.includes('create or replace function public.custom_access_token_hook(event jsonb)'));
  assert.ok(migration.includes('security definer'));
  assert.ok(migration.includes('from public.memberships m'));
  assert.ok(migration.includes("'{app_metadata,company_id}'"));
  assert.ok(migration.includes("'{app_metadata,company_role}'"));
  assert.ok(migration.includes('revoke all on function public.custom_access_token_hook(jsonb) from public;'));
  assert.ok(migration.includes('grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;'));

  // The worker is a plain database user that names one company per transaction.
  assert.ok(migration.includes('create role worker login nosuperuser nocreatedb nocreaterole nobypassrls;'));
  assert.ok(migration.includes('alter role worker login nosuperuser nocreatedb nocreaterole nobypassrls;'));
  assert.ok(migration.includes('create or replace function public.worker_company_id()'));
  assert.ok(migration.includes('create or replace function public.worker_set_company(p_company_id uuid)'));
  assert.ok(migration.includes("current_setting('app.worker_company_id', true)"));
  assert.ok(migration.includes("current_setting('app.company_id', true)"));
  assert.ok(migration.includes('revoke execute on function public.worker_set_company(uuid) from public;'));
  assert.ok(migration.includes('grant execute on function public.worker_set_company(uuid) to worker;'));
  assert.ok(!/grant[^;]*bypassrls/i.test(migration), 'no statement grants bypassrls');

  // Approvals: the owner's session alone can write a decision.
  assert.ok(migration.includes('create table if not exists public.approvals'));
  assert.ok(migration.includes('alter table public.approvals enable row level security;'));
  assert.ok(migration.includes("approvals_owner_decide on public.approvals for update to authenticated using (company_id = public.app_company_id() and public.app_role() = 'owner')"));
  assert.ok(migration.includes("approvals_company_ask on public.approvals for insert to authenticated with check (company_id = public.app_company_id() and public.app_role() in ('owner', 'member') and status = 'pending'"));
  assert.ok(migration.includes('grant select, insert, update on public.approvals to authenticated;'));
  assert.ok(migration.includes('grant select, insert on public.approvals to worker;'));
  assert.ok(!/grant[^;]*delete[^;]*on public\.approvals/i.test(migration), 'nobody deletes an approval');
  assert.ok(!/grant[^;]*update[^;]*on public\.approvals[^;]*to worker/i.test(migration), 'the worker cannot update an approval');

  // The table loop is a function later migrations call; the five ownership
  // and sign-in tables are read-only to every signed-in session.
  assert.ok(migration.includes('create or replace function public.app_apply_walls()'));
  assert.ok(migration.includes('select public.app_apply_walls();'));
  assert.ok(migration.includes('revoke execute on function public.app_apply_walls() from public;'));
  assert.ok(migration.includes('revoke insert, update, delete, truncate on public.%I from authenticated'));
  assert.ok(migration.includes("'_server_only_insert'"));
  assert.ok(migration.includes("'_server_only_update'"));
  assert.ok(migration.includes("'_server_only_delete'"));

  // Signed-in writes are owners and members only; support is read-only.
  assert.ok(migration.includes("as restrictive for insert to authenticated with check (public.app_role() in (''owner'', ''member''))"));
  assert.ok(migration.includes("as restrictive for update to authenticated using (public.app_role() in (''owner'', ''member''))"));
  assert.ok(migration.includes("as restrictive for delete to authenticated using (public.app_role() in (''owner'', ''member''))"));

  // Views are made with security_invoker; every view in the file is.
  const viewHeads = [...migration.matchAll(/create or replace view public\.([a-z_][a-z0-9_]*)\s+with \(security_invoker = true\)/gi)].map((match) => match[1]);
  assert.deepEqual(viewHeads, ['approval_queue', 'chat_overview']);
  assert.equal((migration.match(/create or replace view/gi) ?? []).length, 2, 'every view uses security_invoker');

  // Every table has company_id, row rules on in its file, and a company policy.
  const allTables = [...tablesIn(coreMigration), ...tablesIn(migration)];
  assert.equal(allTables.length, 15);
  assert.deepEqual(new Set(allTables), new Set([
    'companies', 'memberships', 'paired_boxes', 'pairing_codes', 'used_passes', 'chats', 'turns',
    'chat_campaign_links', 'dashboards', 'notes', 'screen_prefs', 'answer_marks', 'knowledge_files',
    'queued_messages', 'approvals',
  ]));
  for (const table of allTables) {
    assert.ok(
      coreMigration.includes(`alter table public.${table} enable row level security;`) ||
        migration.includes(`alter table public.${table} enable row level security;`),
      `table ${table} has row rules on`,
    );
  }

  // Statements are safe to apply twice: guarded creates, replaceable functions
  // and views, and every policy inside an if-not-exists block.
  assert.equal((migration.match(/create table public\./gi) ?? []).length, 0, 'no bare create table');
  assert.equal((migration.match(/create index public\./gi) ?? []).length, 0, 'no bare create index');
  const doBlocks = migration.split(/do \$\$/i).slice(1);
  let policyBlocks = 0;
  for (const block of doBlocks) {
    if (block.includes('create policy')) {
      policyBlocks += 1;
      assert.ok(block.includes('if not exists'), 'a policy block is guarded by if not exists');
    }
  }
  assert.ok(policyBlocks >= 6, 'approvals rules and the table loop are guarded');
});

test('F94-A1/A2/A3 wall test: both companies, every table, every side, audit probes that name themselves', () => {
  assert.ok(wallTest.startsWith('-- F94 — the company-wall test'));
  for (const row of ['F94-A1', 'F94-A2', 'F94-A3', 'F94-A4', 'F94-A5']) {
    assert.ok(wallTest.includes(row), `wall test covers ${row}`);
  }
  assert.ok(wallTest.includes("set local role authenticated"), 'signed-in sessions are tested as authenticated');
  assert.ok(wallTest.includes("set local role worker"), 'worker is tested as the worker role');
  assert.ok(wallTest.includes('select public.worker_set_company('), 'worker names its company');
  assert.ok(wallTest.includes('row_security = off'), 'worker cannot skip row rules');
  assert.ok(wallTest.includes("security_invoker"), 'views are audited for security_invoker');
  assert.ok(wallTest.includes('wall_test.expect_audit_names'), 'probes prove the audit fails and names the object');
  assert.ok(wallTest.includes('public.custom_access_token_hook'), 'the token hook is called');
  assert.ok(wallTest.includes('public.approvals'), 'approval decisions are tested');
  assert.ok(wallTest.trimEnd().endsWith("\\echo 'WALL TEST PASS'"));
  assert.ok(wallTest.includes('\nrollback;'), 'the wall test leaves nothing behind');

  // Fix 1: SET ROLE is checked against the session user, so the worker's
  // inability to become another role is proven by membership facts.
  assert.ok(wallTest.includes("from pg_auth_members where member = 'worker'::regrole) = 0"));
  assert.ok(wallTest.includes("not pg_has_role('worker', 'authenticated', 'MEMBER')"));
  // Fixes 5, 7 and 8: the audit checks write and worker rules; the probes and
  // server-only checks are present.
  for (const needle of [
    'has no owner-or-member write rule for',
    'has no worker rule',
    'has no wall fixture',
    'wall_probe_no_write_rule',
    'wall_probe_no_worker_rule',
    'savepoint default_grants',
    'owner switches its own company app on',
    'member promotes itself to owner',
    'support inserts a job',
  ]) {
    assert.ok(wallTest.includes(needle), `wall test covers ${needle}`);
  }

  const fixturesBlock = /insert into wall_test\.fixtures[\s\S]*?;/i.exec(wallTest)?.[0] ?? '';
  const fixtureNames = [...fixturesBlock.matchAll(/^\s*\('([a-z_]+)'/gm)].map((match) => match[1]);
  // 22 tables since WALLR added the F108 files table and the F109 oversight
  // tables (support_windows, access_log, secret_reads) to the wall fixtures;
  // 25 since ENGINESTORE added the two connection tables and turn_states.
  assert.equal(fixtureNames.length, 25, 'one fixture row per app table');
  assert.deepEqual(new Set(fixtureNames), new Set([
    'companies', 'memberships', 'paired_boxes', 'pairing_codes', 'used_passes', 'chats', 'turns',
    'chat_campaign_links', 'dashboards', 'notes', 'screen_prefs', 'answer_marks', 'knowledge_files',
    'queued_messages', 'approvals', 'jobs', 'job_heartbeats', 'daily_usage',
    'support_windows', 'access_log', 'secret_reads', 'files',
    'caf_connections', 'model_connections', 'turn_states',
  ]));
  assert.ok(wallTest.includes('F94-A1 %s session: 25 tables and 2 views'));
});

test('F94 workflow: runs on pull requests, applies every migration to a throwaway database, no Docker, no failing allowed', () => {
  assert.ok(workflow.includes('pull_request:'));
  assert.ok(workflow.includes('push:'));
  assert.ok(/branches: \[main\]/.test(workflow), 'checks run for main only; pushing a feature branch starts nothing');
  assert.ok(workflow.includes('initdb'), 'a throwaway PostgreSQL is made in the runner');
  assert.ok(workflow.includes('supabase/migrations/*.sql'));
  assert.ok(workflow.includes('supabase/tests/walls.test.sql'));
  assert.ok(workflow.includes('tests/unit/store.test.ts'));
  assert.ok(workflow.includes('ON_ERROR_STOP=1'));
  assert.ok(workflow.includes('-U worker'), 'a real worker login is tried');
  assert.ok(workflow.includes('ok - a worker login can become no other role'));
  assert.ok(!workflow.includes('continue-on-error'), 'no check may fail without failing the run');
  assert.ok(!/services:|container:/i.test(workflow), 'no container is used');
  assert.ok(!/\bdocker\b/i.test(workflow), 'no Docker is used');
  assert.ok(!workflow.includes('gh pr merge'));
  assert.ok(!/secrets\./i.test(workflow), 'the check reads no secret');
  assert.ok(workflow.includes('permissions:\n  contents: read'));
});

test('F94 store source is server-side only and has no hidden path to another company', () => {
  assert.ok(storeSource.includes('sessionFromClaims'));
  assert.ok(storeSource.includes("eq('company_id', session.companyId)"));
  assert.ok(storeSource.includes('company_id: session.companyId'));
  assert.ok(storeSource.includes('belongs to another company'));
  assert.ok(storeSource.includes('is not in this company'));
  assert.ok(!storeSource.includes('process.env'), 'no credential or environment value is read');
  assert.ok(!/\bfetch\s*\(/.test(storeSource), 'no network call');
  assert.ok(!storeSource.includes('createClient'), 'the store does not make its own client');
  assert.ok(!/companyId\s*:\s*string\s*[,}]/.test(storeSource.replace('companyId: string;', '')), 'no call takes a company id parameter');
});
