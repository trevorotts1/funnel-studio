import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';

import type { SupabaseClient } from '@supabase/supabase-js';

import { AppFrame } from '../../src/components/frame/AppFrame';
import { AppFrameRouter } from '../../src/components/frame/AppFrameRouter';
import type { FrameCompany } from '../../src/components/frame/session';
import { ChatList } from '../../src/components/chats/ChatList';
import { chatSchema } from '../../src/lib/contract/cloud';
import {
  CHATS_ROUTE,
  DEFAULT_CHAT_TITLE,
  NEW_CHAT_HREF,
  campaignHref,
  chatAgeGroup,
  chatHref,
  chatRecordFromRow,
  contractTime,
  createChat,
  fetchChats,
  filterChatsByTitle,
  groupChats,
  normalizeChatTitle,
  renameChat,
  searchChats,
  setChatHidden,
  sortChatsNewestFirst,
  titleFromFirstMessage,
  type ChatRecord,
} from '../../src/lib/chats';
import { SESSION_COOKIE, SESSION_HEADER, encodeSessionCookie, type SessionClaims } from '../../src/lib/auth/session';
import { setMemorySession } from '../../src/lib/auth/client';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import type { SupabaseClientFactory } from '../../src/lib/auth/supabase';
import {
  getChatsDeps,
  makeChatsHandlers,
  makeSupabaseChatsStore,
  type ChatRouteContext,
  type ChatsHandlers,
} from '../../src/app/api/chats/route-factory';
import * as chatsRoute from '../../src/app/api/chats/route';
import * as chatItemRoute from '../../src/app/api/chats/[chatId]/route';

const APP = 'https://app.example.test';
const NOW = Date.parse('2026-12-23T12:00:00Z');
const NOW_ISO = '2026-12-23T12:00:00Z';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';

const CHAT_TODAY_NEW = '10000009-1111-4000-8000-000000000001';
const CHAT_TODAY_OLD = '10000009-1111-4000-8000-000000000002';
const CHAT_30 = '10000009-1111-4000-8000-000000000003';
const CHAT_30_EDGE = '10000009-1111-4000-8000-000000000004';
const CHAT_OLDER = '10000009-1111-4000-8000-000000000005';
const CHAT_HIDDEN = '10000009-1111-4000-8000-000000000006';
const CHAT_B = '10000009-2222-4000-8000-000000000007';
const CHAT_B_HIDDEN = '10000009-2222-4000-8000-000000000008';

const TOKEN_A = 'standin-session-a';
const TOKEN_B = 'standin-session-b';
const TOKEN_BAD_CLAIMS = 'standin-session-not-uuid';

// ---------------------------------------------------------------------------
// Stand-ins. No test reaches a database, a live service or a browser: the
// Supabase server client is a recording fake and the session verifier holds
// stand-in tokens. Network calls are replaced with a stub.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Filter = { col: string; val: unknown };
type Call = {
  table: string;
  op: string;
  filters: Filter[];
  order: { col: string; ascending: boolean } | null;
  payload: Row | null;
  changed?: number;
};
type Result = { data: unknown; error: { message: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { chats: [], chat_campaign_links: [], turns: [] };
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
    const call: Call = {
      table: this.table,
      op: this.op,
      filters: this.filters.map((filter) => ({ ...filter })),
      order: this.orderBy ? { ...this.orderBy } : null,
      payload: this.payload ? { ...this.payload } : null,
    };
    this.db.calls.push(call);
    if (this.db.failOn === this.table) {
      return { data: null, error: { message: 'stand-in database refused' } };
    }
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    if (this.op === 'insert') {
      const defaults: Row =
        this.table === 'chats' ? { title: '', state: 'idle', last_activity_at: NOW_ISO, hidden: false } : {};
      const row: Row = {
        id: this.db.newId(),
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
        ...defaults,
        ...this.payload,
      };
      if (this.db.overrideInsertCompanyId) row.company_id = this.db.overrideInsertCompanyId;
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

function seeded(): FakeSupabase {
  const db = new FakeSupabase();
  const addChat = (
    id: string,
    company: string,
    title: string,
    state: string,
    last: string,
    created: string,
    hidden = false,
  ) => {
    db.seed('chats', {
      id,
      company_id: company,
      title,
      state,
      last_activity_at: last,
      hidden,
      created_at: created,
      updated_at: last,
    });
  };
  addChat(CHAT_TODAY_NEW, COMPANY_A, 'Spring cake page', 'working', '2026-12-23T11:30:00Z', '2026-12-23T11:00:00Z');
  addChat(CHAT_TODAY_OLD, COMPANY_A, 'Quiz: which cake are you', 'idle', '2026-12-23T09:00:00Z', '2026-12-23T08:00:00Z');
  addChat(CHAT_30, COMPANY_A, 'Match page to the wedding ad', 'idle', '2026-12-10T15:00:00Z', '2026-12-10T14:00:00Z');
  addChat(CHAT_30_EDGE, COMPANY_A, 'What worked in March', 'waiting', '2026-11-23T12:00:00Z', '2026-11-23T11:00:00Z');
  addChat(CHAT_OLDER, COMPANY_A, 'First sign-up page', 'idle', '2026-10-01T08:00:00Z', '2026-10-01T07:00:00Z');
  addChat(
    CHAT_HIDDEN,
    COMPANY_A,
    'Hidden spring notes',
    'idle',
    '2026-12-23T08:30:00Z',
    '2026-12-23T08:00:00Z',
    true,
  );
  addChat(CHAT_B, COMPANY_B, 'Spring cake page for company B', 'idle', '2026-12-23T11:45:00Z', '2026-12-23T11:00:00Z');
  addChat(
    CHAT_B_HIDDEN,
    COMPANY_B,
    'Hidden company B notes',
    'idle',
    '2026-12-22T10:00:00Z',
    '2026-12-22T09:00:00Z',
    true,
  );

  // Seeded out of order on purpose: the list must follow linked_at.
  db.seed('chat_campaign_links', {
    id: '20000009-1111-4000-8000-000000000001',
    company_id: COMPANY_A,
    chat_id: CHAT_TODAY_NEW,
    run_id: 'run_a2',
    linked_at: '2026-12-23T11:35:00Z',
  });
  db.seed('chat_campaign_links', {
    id: '20000009-1111-4000-8000-000000000002',
    company_id: COMPANY_A,
    chat_id: CHAT_TODAY_NEW,
    run_id: 'run_a1',
    linked_at: '2026-12-23T11:30:00Z',
  });
  db.seed('chat_campaign_links', {
    id: '20000009-1111-4000-8000-000000000003',
    company_id: COMPANY_A,
    chat_id: CHAT_30,
    run_id: 'run_a1',
    linked_at: '2026-12-10T15:00:00Z',
  });
  db.seed('chat_campaign_links', {
    id: '20000009-1111-4000-8000-000000000004',
    company_id: COMPANY_A,
    chat_id: CHAT_HIDDEN,
    run_id: 'run_hidden',
    linked_at: '2026-12-23T08:30:00Z',
  });
  db.seed('chat_campaign_links', {
    id: '20000009-2222-4000-8000-000000000005',
    company_id: COMPANY_B,
    chat_id: CHAT_B,
    run_id: 'run_b1',
    linked_at: '2026-12-23T11:45:00Z',
  });

  db.seed('turns', {
    id: '30000009-1111-4000-8000-000000000001',
    company_id: COMPANY_A,
    chat_id: CHAT_30,
    seq: 1,
    role: 'owner',
    text: 'Match my page to the wedding ad.',
    created_at: '2026-12-10T14:30:00Z',
  });
  db.seed('turns', {
    id: '30000009-1111-4000-8000-000000000002',
    company_id: COMPANY_A,
    chat_id: CHAT_30,
    seq: 2,
    role: 'agent',
    text: 'Done in 3 steps.',
    created_at: '2026-12-10T15:00:00Z',
  });
  db.seed('turns', {
    id: '30000009-2222-4000-8000-000000000003',
    company_id: COMPANY_B,
    chat_id: CHAT_B,
    seq: 1,
    role: 'owner',
    text: 'Company B words.',
    created_at: '2026-12-23T11:00:00Z',
  });
  return db;
}

type Harness = { db: FakeSupabase; verifier: StandInVerifier; handlers: ChatsHandlers };

function harness(options: { deps?: boolean } = {}): Harness {
  const db = seeded();
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A);
  verifier.register(TOKEN_B, COMPANY_B, USER_B);
  verifier.register(TOKEN_BAD_CLAIMS, 'company-a', 'owner-a');
  const handlers = makeChatsHandlers(() =>
    options.deps === false
      ? null
      : { verifier, storeFor: (session) => makeSupabaseChatsStore(db as unknown as SupabaseClient, session) },
  );
  return { db, verifier, handlers };
}

function makeRequest(
  method: string,
  path: string,
  options: { token?: string; cookie?: string; frame?: boolean; body?: unknown; rawBody?: string } = {},
): Request {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.frame) headers['x-fs-frame'] = '1';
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

function chatParams(chatId: string): ChatRouteContext {
  return { params: Promise.resolve({ chatId }) };
}

function writes(db: FakeSupabase): Call[] {
  return db.calls.filter(
    (call) => (call.op === 'insert' || call.op === 'update' || call.op === 'delete') && (call.changed ?? 0) > 0,
  );
}

function snapshot(db: FakeSupabase, table: string): string {
  return JSON.stringify(db.rows(table));
}

function record(chat_id: string, title: string, last_activity_at: string, over: Partial<ChatRecord> = {}): ChatRecord {
  return {
    chat_id,
    company_id: COMPANY_A,
    title,
    state: 'idle',
    last_activity_at,
    hidden: false,
    campaign_run_ids: [],
    created_at: last_activity_at,
    ...over,
  };
}

function companyAChats(): ChatRecord[] {
  return [
    record(CHAT_TODAY_NEW, 'Spring cake page', '2026-12-23T11:30:00Z', {
      state: 'working',
      created_at: '2026-12-23T11:00:00Z',
      campaign_run_ids: ['run_a1', 'run_a2'],
    }),
    record(CHAT_TODAY_OLD, 'Quiz: which cake are you', '2026-12-23T09:00:00Z', {
      created_at: '2026-12-23T08:00:00Z',
    }),
    record(CHAT_30, 'Match page to the wedding ad', '2026-12-10T15:00:00Z', {
      created_at: '2026-12-10T14:00:00Z',
      campaign_run_ids: ['run_a1'],
    }),
    record(CHAT_30_EDGE, 'What worked in March', '2026-11-23T12:00:00Z', {
      state: 'waiting',
      created_at: '2026-11-23T11:00:00Z',
    }),
    record(CHAT_OLDER, 'First sign-up page', '2026-10-01T08:00:00Z', {
      created_at: '2026-10-01T07:00:00Z',
    }),
  ];
}

const ON_COMPANY: FrameCompany = {
  company_id: 'company_demo',
  company_name: 'Sample Bakery Co.',
  app_on: true,
  paired_command_center_url: null,
  owner_label: 'Owner Demo',
};

function renderChatList(props: Parameters<typeof ChatList>[0]): string {
  return renderToStaticMarkup(createElement(ChatList, props));
}

// ---------------------------------------------------------------------------
// F73-A1 — title by rule; groups by last activity; open and working marked
// without relying on colour.
// ---------------------------------------------------------------------------

test('F73-A1 title rule: a new chat is named after the first message, shortened by rule not by a model', () => {
  assert.equal(DEFAULT_CHAT_TITLE, 'New chat');
  assert.equal(titleFromFirstMessage('Make a page for my spring offer'), 'Make a page for my spring offer');
  assert.equal(titleFromFirstMessage('  Make a page\n\nfor   spring \t offer  '), 'Make a page for spring offer');
  assert.equal(titleFromFirstMessage('   \n\t '), 'New chat');
  assert.equal(titleFromFirstMessage(''), 'New chat');

  const sixty = 'a'.repeat(60);
  assert.equal(titleFromFirstMessage(sixty), sixty, 'exactly 60 characters is kept whole');

  const sentence =
    'Make a landing page for my spring cake offer that says the same thing the wedding ad says and more words after';
  const cut = titleFromFirstMessage(sentence);
  assert.ok(cut.endsWith('…'), 'a cut title ends with an ellipsis');
  assert.ok(cut.length <= 60, `cut title is at most 60 characters (got ${cut.length})`);
  assert.ok(sentence.startsWith(cut.slice(0, -1)), 'the words are the first message words, in order');
  assert.equal(cut.includes('\n'), false);

  const longWord = titleFromFirstMessage('x'.repeat(75));
  assert.equal(longWord.length, 60, 'a single long word is cut at 59 characters plus the ellipsis');
  assert.ok(longWord.endsWith('…'));

  assert.equal(normalizeChatTitle('  Spring   launch  '), 'Spring launch');
  assert.equal(normalizeChatTitle(' '), null);
  assert.equal(normalizeChatTitle('x'.repeat(200)), 'x'.repeat(200));
  assert.equal(normalizeChatTitle('x'.repeat(201)), null);
});

test("F73-A1 Today is the viewer's own day, not the UTC day", () => {
  const before = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    // Winter: 8:00 PM Eastern on Dec 23 is already Dec 24 in UTC.
    const evening = Date.parse('2026-12-24T01:00:00Z');
    assert.equal(chatAgeGroup('2026-12-23T18:00:00Z', evening), 'today', '1:00 PM the same day');
    assert.equal(chatAgeGroup('2026-12-23T05:00:00Z', evening), 'today', 'local midnight');
    assert.equal(chatAgeGroup('2026-12-23T04:59:59Z', evening), 'last_30_days', 'one second before local midnight');
    // The next morning, last evening's chat is no longer Today.
    assert.equal(chatAgeGroup('2026-12-24T01:00:00Z', Date.parse('2026-12-24T14:00:00Z')), 'last_30_days');
    // Summer time moves local midnight to 04:00 UTC.
    assert.equal(chatAgeGroup('2026-07-01T04:00:00Z', Date.parse('2026-07-02T00:30:00Z')), 'today');
    assert.equal(chatAgeGroup('2026-07-01T03:59:59Z', Date.parse('2026-07-02T00:30:00Z')), 'last_30_days');
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test('F73-A1 grouping: Today, Last 30 days and Older by last activity, newest first, hidden left out', () => {
  const chats = [
    ...companyAChats(),
    record(CHAT_HIDDEN, 'Hidden spring notes', '2026-12-23T08:30:00Z', { hidden: true }),
    record(CHAT_30, 'Tie older', '2026-10-01T08:00:00Z'),
  ];
  const groups = groupChats(chats, NOW);
  assert.deepEqual(
    groups.map((group) => [group.id, group.label]),
    [
      ['today', 'Today'],
      ['last_30_days', 'Last 30 days'],
      ['older', 'Older'],
    ],
  );
  assert.deepEqual(
    groups.map((group) => group.chats.map((chat) => chat.title)),
    [
      ['Spring cake page', 'Quiz: which cake are you'],
      ['Match page to the wedding ad', 'What worked in March'],
      ['Tie older', 'First sign-up page'],
    ],
    'newest first inside each group, ties by id, hidden chat left out',
  );
  assert.equal(JSON.stringify(groups).includes('Hidden spring notes'), false);

  // Boundaries: exactly thirty days back is Last 30 days; one second earlier is Older.
  assert.equal(chatAgeGroup('2026-11-23T12:00:00Z', NOW), 'last_30_days');
  assert.equal(chatAgeGroup('2026-11-23T11:59:59Z', NOW), 'older');

  assert.deepEqual(groupChats([], NOW), [], 'no chats means no group headings');
  const onlyToday = groupChats([companyAChats()[0]], NOW);
  assert.deepEqual(onlyToday.map((group) => group.id), ['today'], 'empty groups are left out');
  assert.deepEqual(
    sortChatsNewestFirst(companyAChats().reverse()).map((chat) => chat.chat_id),
    [CHAT_TODAY_NEW, CHAT_TODAY_OLD, CHAT_30, CHAT_30_EDGE, CHAT_OLDER],
  );
});

test('F73-A1 rendered list: groups in order, open chat and working chat marked without relying on colour', () => {
  const chats = companyAChats();
  const html = renderChatList({ active_chat_id: CHAT_TODAY_NEW, chats, now_ms: NOW });

  assert.ok(html.includes('>Chats<'));
  assert.ok(html.includes(`href="${NEW_CHAT_HREF}"`));
  assert.ok(html.includes('aria-label="New chat"'), 'the plus is a new-chat button');
  assert.ok(html.includes('aria-label="Search chats"'));
  assert.ok(html.includes('placeholder="Search chats"'));

  const labels = ['>Today<', '>Last 30 days<', '>Older<'].map((label) => html.indexOf(label));
  assert.ok(labels[0] >= 0 && labels[1] > labels[0] && labels[2] > labels[1], 'groups in Today, Last 30 days, Older order');

  const titles = [
    'Spring cake page',
    'Quiz: which cake are you',
    'Match page to the wedding ad',
    'What worked in March',
    'First sign-up page',
  ];
  const positions = titles.map((title) => html.indexOf(`>${title}<`));
  for (let i = 0; i < positions.length; i += 1) {
    assert.ok(positions[i] >= 0, `${titles[i]} is drawn`);
    if (i > 0) assert.ok(positions[i] > positions[i - 1], `${titles[i]} is in order`);
  }
  assert.equal(html.includes('Hidden spring notes'), false, 'a hidden chat is not in the list');

  // Open chat: aria-current plus a hidden "open chat" note and data-open; only one row has it.
  assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
  assert.equal((html.match(/data-open="true"/g) ?? []).length, 1);
  assert.equal((html.match(/class="sr-only">open chat</g) ?? []).length, 1);
  const openRow = html.slice(html.indexOf(`data-chat-id="${CHAT_TODAY_NEW}"`), html.indexOf(`data-chat-id="${CHAT_TODAY_OLD}"`));
  assert.ok(openRow.includes('aria-current="page"'), 'the open chat row carries aria-current');
  assert.ok(openRow.includes('data-open="true"'));
  assert.ok(openRow.includes('bg-[color:var(--fs-accent-soft)]'), 'the open chat row is tinted');
  const idleRow = html.slice(html.indexOf(`data-chat-id="${CHAT_TODAY_OLD}"`), html.indexOf(`data-chat-id="${CHAT_30}"`));
  assert.equal(idleRow.includes('aria-current'), false);

  // Working chat: a dot plus the word "working" for screen readers; only one row.
  assert.equal((html.match(/data-working="true"/g) ?? []).length, 1);
  assert.equal((html.match(/class="sr-only">working</g) ?? []).length, 1);
  assert.ok(openRow.includes('class="sr-only">working<'));
  assert.equal(idleRow.includes('sr-only">working'), false);
  assert.equal(idleRow.includes('data-working'), false);

  // Row menu offers Rename, Hide and Open its campaign (shown on hover/focus by its wrapper).
  assert.equal((html.match(/role="menu"/g) ?? []).length, 5, 'one row menu per chat');
  assert.ok(html.includes('>Rename<'));
  assert.ok(html.includes('>Hide<'));
  assert.ok(html.includes('>Open its campaign<'));
  assert.ok(html.includes(`href="${campaignHref('run_a1')}"`), 'a linked campaign opens from the menu');
  assert.ok(html.includes('title="No campaign yet"'), 'a chat with no campaign shows the item disabled');
  assert.ok(html.includes('md:group-hover:opacity-100'), 'the row menu is revealed on hover and focus');
  assert.ok(html.includes(`aria-label="Actions for Spring cake page"`));
});

test('F73-A1 frame slot: the list mounts in the chat-list column and is its own phone tab', () => {
  const list = createElement(ChatList, { active_chat_id: CHAT_TODAY_NEW, chats: companyAChats(), now_ms: NOW });
  const frameHtml = renderToStaticMarkup(
    createElement(AppFrame, {
      session: { company: ON_COMPANY, setup_done: 3 },
      pathname: '/c/chat_demo_1',
      slots: {
        'screen:conversation': createElement('p', null, 'Conversation stand-in'),
        'chat-list': list,
      },
    }),
  );
  assert.ok(frameHtml.includes('id="fs-panel-chats"'), 'the frame draws the chat-list column');
  assert.ok(frameHtml.includes('fs-panel fs-chat-list'));
  assert.ok(frameHtml.includes('id="fs-slot-chat-list"'));
  assert.ok(frameHtml.includes('data-slot="chat-list"'));
  assert.ok(frameHtml.includes('Conversation stand-in'));
  assert.ok(frameHtml.includes('Spring cake page'));
  assert.ok(frameHtml.includes('>Today<'));
  assert.equal(frameHtml.includes('id="fs-panel-agent"'), false, 'the conversation screen has the chat list instead of the docked agent');

  const homeHtml = renderToStaticMarkup(
    createElement(AppFrame, {
      session: { company: ON_COMPANY, setup_done: 3 },
      pathname: '/',
      slots: { 'screen:home': createElement('p', null, 'Home stand-in'), 'chat-list': list },
    }),
  );
  assert.equal(homeHtml.includes('id="fs-panel-chats"'), false, 'the chat list is only on chat screens');

  const phoneHtml = renderToStaticMarkup(
    createElement(AppFrame, {
      session: { company: ON_COMPANY, setup_done: 3 },
      pathname: '/c/chat_demo_1',
      phone: true,
      slots: {
        'screen:conversation': createElement('p', null, 'Conversation stand-in'),
        'chat-list': list,
      },
    }),
  );
  assert.ok(phoneHtml.includes('data-phone="true"'));
  assert.ok(phoneHtml.includes('role="tablist"'));
  assert.ok(phoneHtml.includes('aria-controls="fs-panel-chats"'));
  assert.ok(phoneHtml.includes('>Chats<'), 'phone: the chat list is its own tab');
  assert.ok(phoneHtml.includes('>Conversation<'));
});

// ---------------------------------------------------------------------------
// F73-A3 — search filters titles as typed; plain empty states; never another
// company's chats.
// ---------------------------------------------------------------------------

test('F73-A3 search: filters by title as typed, plain empty states, never another company', () => {
  const chats = companyAChats();
  assert.deepEqual(filterChatsByTitle(chats, 'spring').map((chat) => chat.title), ['Spring cake page']);
  assert.deepEqual(filterChatsByTitle(chats, ' CAKE ').map((chat) => chat.title), [
    'Spring cake page',
    'Quiz: which cake are you',
  ]);
  assert.deepEqual(filterChatsByTitle(chats, 'wed').map((chat) => chat.title), ['Match page to the wedding ad']);
  assert.deepEqual(filterChatsByTitle(chats, 'no such title'), []);
  assert.equal(filterChatsByTitle(chats, '').length, 5);
  assert.equal(filterChatsByTitle(chats, '   ').length, 5);

  const hidden = [...chats, record(CHAT_HIDDEN, 'Spring hidden note', '2026-12-23T08:30:00Z', { hidden: true })];
  assert.equal(
    filterChatsByTitle(hidden, 'spring').some((chat) => chat.chat_id === CHAT_HIDDEN),
    false,
    'hidden chats are not searched',
  );

  const cakeGroups = searchChats(chats, 'cake', NOW);
  assert.deepEqual(cakeGroups.map((group) => [group.id, group.chats.map((chat) => chat.title)]), [
    ['today', ['Spring cake page', 'Quiz: which cake are you']],
  ]);
  const pageGroups = searchChats(chats, 'page', NOW);
  assert.deepEqual(pageGroups.map((group) => group.id), ['today', 'last_30_days', 'older']);

  const loading = renderChatList({ active_chat_id: null });
  assert.ok(loading.includes('Loading chats'));
  assert.ok(loading.includes('role="status"'));

  const empty = renderChatList({ active_chat_id: null, chats: [], now_ms: NOW });
  assert.ok(empty.includes('No chats yet'));
  assert.ok(empty.includes('Start one with the plus.'));
  assert.ok(empty.includes(`href="${NEW_CHAT_HREF}"`));

  const noMatch = renderChatList({
    active_chat_id: CHAT_TODAY_NEW,
    chats,
    initial_query: 'nothing matches this',
    now_ms: NOW,
  });
  assert.ok(noMatch.includes('No chats match your search.'), 'a plain empty state when nothing matches');
  assert.equal(noMatch.includes('>Today<'), false);
  assert.equal(noMatch.includes('Spring cake page'), false);

  const matched = renderChatList({ active_chat_id: null, chats, initial_query: 'wedding', now_ms: NOW });
  assert.ok(matched.includes('Match page to the wedding ad'));
  assert.ok(matched.includes('>Last 30 days<'));
  assert.equal(matched.includes('>Today<'), false);
});

// ---------------------------------------------------------------------------
// F73-A2 — new, rename and hide each write one record; hidden keeps messages
// and campaign links and can be shown again.
// ---------------------------------------------------------------------------

test('F73-A2 new: one chats row, title from the first message, company from the session', async () => {
  const h = harness();
  const chatsBefore = h.db.rows('chats').length;
  const turnsBefore = snapshot(h.db, 'turns');
  const linksBefore = snapshot(h.db, 'chat_campaign_links');

  const message = '  Make a\npage for my spring cake offer that says the same thing the ad says and a little more  ';
  let res = await h.handlers.create(makeRequest('POST', '/api/chats', { token: TOKEN_A, body: { first_message: message } }));
  assert.equal(res.status, 201);
  let json = await readJson(res);
  assert.equal(json.ok, true);
  let chat = json.chat as ChatRecord;
  assert.equal(chat.title, titleFromFirstMessage(message));
  assert.ok(chat.title.length <= 60);
  assert.ok(chat.title.endsWith('…'));
  assert.equal(chat.title.includes('\n'), false);
  assert.equal(chat.company_id, COMPANY_A, 'the company comes from the signed-in session');
  assert.equal(chat.hidden, false);
  assert.equal(chat.state, 'idle');
  assert.deepEqual(chat.campaign_run_ids, []);
  assert.equal(chatSchema.safeParse(chat).success, true, 'the answer is the frozen chat shape');

  let w = writes(h.db);
  assert.equal(w.length, 1, 'new writes exactly one record');
  assert.equal(w[0].table, 'chats');
  assert.equal(w[0].op, 'insert');
  assert.equal(w[0].payload?.company_id, COMPANY_A);
  assert.equal(h.db.rows('chats').length, chatsBefore + 1);
  assert.equal(snapshot(h.db, 'turns'), turnsBefore, 'no message row is written here');
  assert.equal(snapshot(h.db, 'chat_campaign_links'), linksBefore);

  // A title from the first message is one record in the company's list.
  res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  const listed = ((await readJson(res)).chats as ChatRecord[]).map((item) => item.chat_id);
  assert.ok(listed.includes(chat.chat_id), 'the new chat is listed');

  // A body that names a company is refused before any write.
  res = await h.handlers.create(
    makeRequest('POST', '/api/chats', { token: TOKEN_A, body: { first_message: 'Hi', company_id: COMPANY_B } }),
  );
  assert.equal(res.status, 400);
  assert.match(String((await readJson(res)).message), /company comes from the signed-in session/);
  assert.equal(writes(h.db).length, 1);

  // Bad bodies write nothing.
  for (const bad of [{ title: 'x'.repeat(201) }, { title: '   ' }, { nope: true }, { first_message: 42 }]) {
    res = await h.handlers.create(makeRequest('POST', '/api/chats', { token: TOKEN_A, body: bad }));
    assert.equal(res.status, 400, `bad body ${JSON.stringify(bad)} refused`);
  }
  res = await h.handlers.create(makeRequest('POST', '/api/chats', { token: TOKEN_A, rawBody: '{not json' }));
  assert.equal(res.status, 400);
  assert.equal(writes(h.db).length, 1, 'refused new requests wrote nothing');

  // A plain new chat with no words yet still writes one valid record.
  res = await h.handlers.create(makeRequest('POST', '/api/chats', { token: TOKEN_A, body: {} }));
  assert.equal(res.status, 201);
  chat = (await readJson(res)).chat as ChatRecord;
  assert.equal(chat.title, DEFAULT_CHAT_TITLE);
  assert.equal(chatSchema.safeParse(chat).success, true);
  assert.equal(writes(h.db).length, 2);
  assert.equal(writes(h.db)[1].table, 'chats');
  assert.equal(writes(h.db)[1].op, 'insert');

  // An explicit title is trimmed to one plain line.
  res = await h.handlers.create(
    makeRequest('POST', '/api/chats', { token: TOKEN_A, body: { title: '  Spring   launch  ' } }),
  );
  assert.equal(res.status, 201);
  assert.equal(((await readJson(res)).chat as ChatRecord).title, 'Spring launch');
  assert.equal(writes(h.db).length, 3);
});

test('F73-A2 rename: one update, plain line, other chats untouched', async () => {
  const h = harness();
  const before = snapshot(h.db, 'chats');
  const turnsBefore = snapshot(h.db, 'turns');
  const linksBefore = snapshot(h.db, 'chat_campaign_links');

  let res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_TODAY_OLD}`, { token: TOKEN_A, body: { title: '  Spring launch:\n pages  ' } }),
    chatParams(CHAT_TODAY_OLD),
  );
  assert.equal(res.status, 200);
  let json = await readJson(res);
  let chat = json.chat as ChatRecord;
  assert.equal(chat.chat_id, CHAT_TODAY_OLD);
  assert.equal(chat.title, 'Spring launch: pages');
  assert.equal(chat.company_id, COMPANY_A);
  assert.equal(chat.created_at, '2026-12-23T08:00:00Z');
  assert.equal(chat.last_activity_at, '2026-12-23T09:00:00Z', 'a rename is not new activity');

  const w = writes(h.db);
  assert.equal(w.length, 1, 'rename writes exactly one record');
  assert.equal(w[0].table, 'chats');
  assert.equal(w[0].op, 'update');
  assert.ok(w[0].filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A));
  assert.equal(h.db.rows('chats').length, 8, 'no row is added or removed');
  assert.equal(snapshot(h.db, 'turns'), turnsBefore);
  assert.equal(snapshot(h.db, 'chat_campaign_links'), linksBefore);
  const after = h.db.rows('chats');
  const changed = after.find((row) => row.id === CHAT_TODAY_OLD) as Row;
  const was = (JSON.parse(before) as Row[]).find((row) => row.id === CHAT_TODAY_OLD) as Row;
  assert.equal(changed.title, 'Spring launch: pages');
  assert.equal(changed.state, was.state);
  assert.equal(changed.hidden, was.hidden);
  const othersChanged = after.filter((row) => row.id !== CHAT_TODAY_OLD).some((row) => {
    const original = (JSON.parse(before) as Row[]).find((old) => old.id === row.id);
    return JSON.stringify(row) !== JSON.stringify(original);
  });
  assert.equal(othersChanged, false, 'no other chat row changes');

  res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  const titles = ((await readJson(res)).chats as ChatRecord[]).map((item) => item.title);
  assert.ok(titles.includes('Spring launch: pages'));
  assert.equal(titles.includes('Quiz: which cake are you'), false);
  assert.equal(writes(h.db).length, 1);

  for (const bad of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(201) }, { title: 12 }, {}, { nope: 1 }, { company_id: COMPANY_B, title: 'x' }]) {
    res = await h.handlers.patch(
      makeRequest('PATCH', `/api/chats/${CHAT_TODAY_OLD}`, { token: TOKEN_A, body: bad }),
      chatParams(CHAT_TODAY_OLD),
    );
    assert.equal(res.status, 400, `bad rename ${JSON.stringify(bad)} refused`);
  }
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_TODAY_OLD}`, { token: TOKEN_A, rawBody: '{oops' }),
    chatParams(CHAT_TODAY_OLD),
  );
  assert.equal(res.status, 400);
  assert.equal(writes(h.db).length, 1, 'refused renames wrote nothing');
  assert.equal(snapshot(h.db, 'chats'), JSON.stringify(after));
});

test('F73-A2 hide and show: one update, messages and campaign links kept, Settings can show it again', async () => {
  const h = harness();
  const turnsBefore = snapshot(h.db, 'turns');
  const linksBefore = snapshot(h.db, 'chat_campaign_links');
  const chatCount = h.db.rows('chats').length;

  let res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_30}`, { token: TOKEN_A, body: { hidden: true } }),
    chatParams(CHAT_30),
  );
  assert.equal(res.status, 200);
  let chat = (await readJson(res)).chat as ChatRecord;
  assert.equal(chat.hidden, true);
  assert.deepEqual(chat.campaign_run_ids, ['run_a1'], 'the links come back on the hidden chat');
  assert.equal(chat.title, 'Match page to the wedding ad');

  const w = writes(h.db);
  assert.equal(w.length, 1, 'hide writes exactly one record');
  assert.equal(w[0].table, 'chats');
  assert.equal(w[0].op, 'update');
  assert.equal(w[0].payload?.hidden, true);
  assert.equal(h.db.calls.some((call) => call.op === 'delete'), false, 'hide never deletes anything');
  assert.equal(h.db.rows('chats').length, chatCount);
  assert.equal(snapshot(h.db, 'turns'), turnsBefore, 'the chat messages are kept');
  assert.equal(h.db.rows('turns').filter((row) => row.chat_id === CHAT_30).length, 2);
  assert.equal(snapshot(h.db, 'chat_campaign_links'), linksBefore, 'the campaign links are kept');
  assert.ok(h.db.rows('chat_campaign_links').some((row) => row.chat_id === CHAT_30 && row.run_id === 'run_a1'));

  // The list leaves it out; the hidden list (used by Settings) shows it.
  res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  let chats = (await readJson(res)).chats as ChatRecord[];
  assert.equal(chats.some((item) => item.chat_id === CHAT_30), false, 'a hidden chat is not in the list');
  assert.equal(chats.some((item) => item.chat_id === CHAT_HIDDEN), false);

  res = await h.handlers.list(makeRequest('GET', '/api/chats?hidden=true', { token: TOKEN_A }));
  chats = (await readJson(res)).chats as ChatRecord[];
  assert.deepEqual(chats.map((item) => item.chat_id), [CHAT_HIDDEN, CHAT_30], 'hidden chats newest first, this company only');
  const hiddenOne = chats.find((item) => item.chat_id === CHAT_30) as ChatRecord;
  assert.deepEqual(hiddenOne.campaign_run_ids, ['run_a1']);

  // Settings shows it again: hidden false puts it back in the list, links intact.
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_30}`, { token: TOKEN_A, body: { hidden: false } }),
    chatParams(CHAT_30),
  );
  assert.equal(res.status, 200);
  chat = (await readJson(res)).chat as ChatRecord;
  assert.equal(chat.hidden, false);
  assert.deepEqual(chat.campaign_run_ids, ['run_a1']);
  assert.equal(writes(h.db).length, 2, 'showing again writes one more record');
  assert.equal(writes(h.db)[1].payload?.hidden, false);
  assert.equal(snapshot(h.db, 'turns'), turnsBefore);
  assert.equal(snapshot(h.db, 'chat_campaign_links'), linksBefore);

  res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  chats = (await readJson(res)).chats as ChatRecord[];
  const back = chats.find((item) => item.chat_id === CHAT_30) as ChatRecord;
  assert.ok(back, 'the chat is back in the list');
  assert.equal(back.state, 'idle');
  assert.deepEqual(back.campaign_run_ids, ['run_a1']);

  // One update can carry both a new title and the hidden flag.
  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_TODAY_OLD}`, { token: TOKEN_A, body: { title: 'Renamed and hidden', hidden: true } }),
    chatParams(CHAT_TODAY_OLD),
  );
  assert.equal(res.status, 200);
  chat = (await readJson(res)).chat as ChatRecord;
  assert.equal(chat.title, 'Renamed and hidden');
  assert.equal(chat.hidden, true);
  assert.equal(writes(h.db).length, 3);
  assert.equal(writes(h.db)[2].op, 'update');

  for (const bad of [{ hidden: 'yes' }, { hidden: true, company_id: COMPANY_B }, {}]) {
    res = await h.handlers.patch(
      makeRequest('PATCH', `/api/chats/${CHAT_30}`, { token: TOKEN_A, body: bad }),
      chatParams(CHAT_30),
    );
    assert.equal(res.status, 400, `bad hide ${JSON.stringify(bad)} refused`);
  }
  assert.equal(writes(h.db).length, 3, 'refused requests wrote nothing');
});

// ---------------------------------------------------------------------------
// F73-A3 — the list and search never see another company's chats.
// ---------------------------------------------------------------------------

test('F73-A3 isolation: the list is this company only, newest first; search never sees another company', async () => {
  const h = harness();
  let res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  assert.equal(res.status, 200);
  let chats = (await readJson(res)).chats as ChatRecord[];
  assert.deepEqual(chats.map((chat) => chat.chat_id), [
    CHAT_TODAY_NEW,
    CHAT_TODAY_OLD,
    CHAT_30,
    CHAT_30_EDGE,
    CHAT_OLDER,
  ]);
  assert.ok(chats.every((chat) => chat.company_id === COMPANY_A));
  assert.equal(chats.some((chat) => chat.chat_id === CHAT_B || chat.chat_id === CHAT_B_HIDDEN), false);
  assert.equal(JSON.stringify(chats).includes('company B'), false);
  assert.deepEqual(
    chats.find((chat) => chat.chat_id === CHAT_TODAY_NEW)?.campaign_run_ids,
    ['run_a1', 'run_a2'],
    'run ids follow linked_at order',
  );

  for (const call of h.db.calls) {
    if (call.op === 'select' && call.table === 'chats') {
      assert.ok(call.filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A));
    }
  }

  // Company B sees only its own chat, even when a title matches company A's.
  res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_B }));
  const chatsB = (await readJson(res)).chats as ChatRecord[];
  assert.deepEqual(chatsB.map((chat) => chat.chat_id), [CHAT_B]);
  assert.equal(chatsB.every((chat) => chat.company_id === COMPANY_B), true);
  res = await h.handlers.list(makeRequest('GET', '/api/chats?hidden=true', { token: TOKEN_B }));
  assert.deepEqual(((await readJson(res)).chats as ChatRecord[]).map((chat) => chat.chat_id), [CHAT_B_HIDDEN]);

  // Search runs over the signed-in company's list only: matching words in
  // company B's title find nothing here.
  const searched = filterChatsByTitle(chats, 'spring');
  assert.deepEqual(searched.map((chat) => chat.chat_id), [CHAT_TODAY_NEW]);
  assert.equal(searched.some((chat) => chat.title.includes('company B')), false);
  assert.deepEqual(searchChats(chats, 'company b', NOW), []);

  // A store that drops the company filter is caught by F94's own row check
  // and by the handler's own check; nothing of company B is returned.
  const broken = harness();
  broken.db.dropCompanyFilter = true;
  res = await broken.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  assert.equal(res.status, 500);
  let body = await readJson(res);
  assert.equal(JSON.stringify(body).includes('company B'), false);
  assert.equal(JSON.stringify(body).includes(COMPANY_B), false);

  const foreign = record(CHAT_B, 'Spring cake page for company B', '2026-12-23T11:45:00Z', { company_id: COMPANY_B });
  const rogueVerifier = new StandInVerifier();
  rogueVerifier.register(TOKEN_A, COMPANY_A, USER_A);
  const rogueHandlers = makeChatsHandlers(() => ({
    verifier: rogueVerifier,
    storeFor: () => ({
      list: async () => [foreign],
      get: async () => foreign,
      create: async () => foreign,
      update: async () => foreign,
    }),
  }));
  res = await rogueHandlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  assert.equal(res.status, 500, 'a store handing back another company row is refused');
  body = await readJson(res);
  assert.equal(JSON.stringify(body).includes('company B'), false);
  assert.equal(JSON.stringify(body).includes(COMPANY_B), false);
});

// ---------------------------------------------------------------------------
// F73-A4 — every chats handler refuses an unsigned caller and another
// company's chat id.
// ---------------------------------------------------------------------------

test('F73-A4 every handler refuses a caller who is not signed in', async () => {
  const h = harness();
  const chatsBefore = snapshot(h.db, 'chats');
  const turnsBefore = snapshot(h.db, 'turns');
  const linksBefore = snapshot(h.db, 'chat_campaign_links');

  const cases: Array<{ name: string; run: (req: Request) => Promise<Response>; method: string; path: string; body?: unknown }> = [
    { name: 'list', method: 'GET', path: '/api/chats', run: (req) => h.handlers.list(req) },
    {
      name: 'create',
      method: 'POST',
      path: '/api/chats',
      body: { first_message: 'Hello there' },
      run: (req) => h.handlers.create(req),
    },
    {
      name: 'get one',
      method: 'GET',
      path: `/api/chats/${CHAT_TODAY_NEW}`,
      run: (req) => h.handlers.get(req, chatParams(CHAT_TODAY_NEW)),
    },
    {
      name: 'patch one',
      method: 'PATCH',
      path: `/api/chats/${CHAT_TODAY_NEW}`,
      body: { title: 'Taken over', hidden: true },
      run: (req) => h.handlers.patch(req, chatParams(CHAT_TODAY_NEW)),
    },
  ];

  for (const one of cases) {
    let res = await one.run(makeRequest(one.method, one.path, { body: one.body }));
    assert.equal(res.status, 401, `${one.name}: no session is refused`);
    let json = await readJson(res);
    assert.equal(json.ok, false);
    assert.equal(json.refusal, 'no_session');
    for (const key of ['chats', 'chat', 'company_id', 'companies', 'turns']) {
      assert.equal(key in json, false, `${one.name}: no company data key ${key} in an unsigned answer`);
    }
    assert.equal(res.headers.get('set-cookie'), null, `${one.name}: no cookie set`);

    res = await one.run(makeRequest(one.method, one.path, { body: one.body, token: 'not-a-real-token' }));
    assert.equal(res.status, 401, `${one.name}: an invalid session is refused`);
    json = await readJson(res);
    assert.equal(json.refusal, 'invalid_session');
    assert.equal('chat' in json || 'chats' in json, false);
    assert.equal(res.headers.get('set-cookie'), null);
  }

  assert.equal(writes(h.db).length, 0, 'unsigned callers wrote nothing');
  assert.equal(snapshot(h.db, 'chats'), chatsBefore);
  assert.equal(snapshot(h.db, 'turns'), turnsBefore);
  assert.equal(snapshot(h.db, 'chat_campaign_links'), linksBefore);

  // A session claiming a company that is not a valid id is refused too.
  let res = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_BAD_CLAIMS }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'invalid_session');

  // Missing settings: an unsigned caller still gets 401; a signed-in caller 503.
  const noDeps = harness({ deps: false });
  res = await noDeps.handlers.list(makeRequest('GET', '/api/chats'));
  assert.equal(res.status, 401, 'no session is refused before settings are read');
  res = await noDeps.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A }));
  assert.equal(res.status, 503);
  assert.equal((await readJson(res)).refusal, 'chats_unavailable');
  assert.equal(writes(noDeps.db).length, 0);
});

test('A1: chats routes never read a cookie on a framed request', async () => {
  const h = harness();
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  const framedCookie = await h.handlers.list(makeRequest('GET', '/api/chats', { cookie, frame: true }));
  assert.equal(framedCookie.status, 401);
  assert.equal((await readJson(framedCookie)).refusal, 'no_session');
  assert.equal(writes(h.db).length, 0);

  const framedHeader = await h.handlers.list(makeRequest('GET', '/api/chats', { token: TOKEN_A, frame: true }));
  assert.equal(framedHeader.status, 200, 'a framed request still signs in with the header');
});

test('F73-A4 every chats handler refuses a chat id of another company and writes nothing', async () => {
  const h = harness();
  const rowBefore = JSON.stringify(h.db.rows('chats').find((row) => row.id === CHAT_B));
  const turnsBefore = snapshot(h.db, 'turns');
  const linksBefore = snapshot(h.db, 'chat_campaign_links');

  let res = await h.handlers.get(makeRequest('GET', `/api/chats/${CHAT_B}`, { token: TOKEN_A }), chatParams(CHAT_B));
  assert.equal(res.status, 404);
  let json = await readJson(res);
  assert.equal(json.refusal, 'chat_not_found');
  assert.equal(JSON.stringify(json).includes('company B'), false);
  assert.equal(JSON.stringify(json).includes(COMPANY_B), false);
  assert.equal(JSON.stringify(json).includes('run_b1'), false);
  assert.equal('chat' in json, false);

  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_B}`, { token: TOKEN_A, body: { title: 'Taken over' } }),
    chatParams(CHAT_B),
  );
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).refusal, 'chat_not_found');

  res = await h.handlers.patch(
    makeRequest('PATCH', `/api/chats/${CHAT_B}`, { token: TOKEN_A, body: { hidden: true } }),
    chatParams(CHAT_B),
  );
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).refusal, 'chat_not_found');

  assert.equal(writes(h.db).length, 0, 'another company chat was never written');
  for (const call of h.db.calls.filter((item) => item.op === 'update' || item.op === 'delete' || item.op === 'insert')) {
    assert.equal(call.changed, 0, 'every write attempt matched no row');
    assert.ok(
      call.filters.some((filter) => filter.col === 'company_id' && filter.val === COMPANY_A),
      'every write attempt is scoped to the signed-in company',
    );
  }
  assert.equal(JSON.stringify(h.db.rows('chats').find((row) => row.id === CHAT_B)), rowBefore);
  assert.equal(snapshot(h.db, 'turns'), turnsBefore);
  assert.equal(snapshot(h.db, 'chat_campaign_links'), linksBefore);

  // Malformed or missing chat ids are not found, never a store call.
  res = await h.handlers.get(makeRequest('GET', '/api/chats/not-a-uuid', { token: TOKEN_A }), chatParams('not-a-uuid'));
  assert.equal(res.status, 404);
  res = await h.handlers.get(makeRequest('GET', '/api/chats/..%2Fetc', { token: TOKEN_A }), chatParams('..%2Fetc'));
  assert.equal(res.status, 404);
  res = await h.handlers.patch(
    makeRequest('PATCH', '/api/chats', { token: TOKEN_A, body: { hidden: true } }),
    { params: Promise.resolve({}) },
  );
  assert.equal(res.status, 404);
  assert.equal(writes(h.db).length, 0);

  // The owner's own chat is readable through the same handler.
  res = await h.handlers.get(
    makeRequest('GET', `/api/chats/${CHAT_TODAY_NEW}`, { token: TOKEN_A }),
    chatParams(CHAT_TODAY_NEW),
  );
  assert.equal(res.status, 200);
  const chat = (await readJson(res)).chat as ChatRecord;
  assert.equal(chat.chat_id, CHAT_TODAY_NEW);
  assert.deepEqual(chat.campaign_run_ids, ['run_a1', 'run_a2']);
  assert.equal(chatSchema.safeParse(chat).success, true);

  // The top page signs in with one first-party cookie; the framed path uses
  // the session header. Both are accepted, and the cookie is never set here.
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  res = await h.handlers.list(makeRequest('GET', '/api/chats', { cookie }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(((await readJson(res)).chats as ChatRecord[]).length, 5);
  res = await h.handlers.list(makeRequest('GET', '/api/chats', { cookie: `${SESSION_COOKIE}=garbage` }));
  assert.equal(res.status, 401);
});

test('F73-A4 the exported route files refuse an anonymous caller and return no company data', async () => {
  assert.equal(typeof chatsRoute.GET, 'function');
  assert.equal(typeof chatsRoute.POST, 'function');
  assert.equal('PATCH' in chatsRoute, false, 'no other verb is exposed on the collection');
  assert.equal(typeof chatItemRoute.GET, 'function');
  assert.equal(typeof chatItemRoute.PATCH, 'function');
  assert.equal('DELETE' in chatItemRoute, false, 'a chat is hidden, never deleted');

  const probes: Array<{ label: string; run: () => Promise<Response> }> = [
    {
      label: 'GET /api/chats',
      run: () => Promise.resolve(chatsRoute.GET(new Request(`${APP}/api/chats`, { method: 'GET' }))),
    },
    {
      label: 'POST /api/chats',
      run: () =>
        Promise.resolve(
          chatsRoute.POST(
            new Request(`${APP}/api/chats`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            }),
          ),
        ),
    },
    {
      label: 'GET /api/chats/test',
      run: () =>
        Promise.resolve(
          chatItemRoute.GET(new Request(`${APP}/api/chats/test`, { method: 'GET' }), {
            params: Promise.resolve({}),
          }),
        ),
    },
    {
      label: 'PATCH /api/chats/test',
      run: () =>
        Promise.resolve(
          chatItemRoute.PATCH(
            new Request(`${APP}/api/chats/test`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            }),
            { params: Promise.resolve({}) },
          ),
        ),
    },
  ];

  for (const probe of probes) {
    const res = await probe.run();
    assert.equal(res.status, 401, `${probe.label} refuses an anonymous caller`);
    assert.equal(res.headers.get('set-cookie'), null, `${probe.label} sets no cookie`);
    const json = await readJson(res);
    for (const key of ['chats', 'chat', 'company_id', 'companies', 'turns', 'session']) {
      assert.equal(key in json, false, `${probe.label}: no company data key ${key}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Client calls and the frozen chat shape.
// ---------------------------------------------------------------------------

test('F73 client calls: list, new, rename and hide send the right request and read answers', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const sampleChat = record(CHAT_TODAY_OLD, 'Quiz: which cake are you', '2026-12-23T09:00:00Z');
  const sample = record(CHAT_30, 'Match page to the wedding ad', '2026-12-10T15:00:00Z', { campaign_run_ids: ['run_a1'] });
  let nextAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true } };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(nextAnswer.body), {
      status: nextAnswer.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    nextAnswer = { status: 200, body: { ok: true, chats: [sampleChat] } };
    const listed = await fetchChats();
    assert.deepEqual(listed.map((chat) => chat.chat_id), [CHAT_TODAY_OLD]);
    assert.equal(calls[0].url, CHATS_ROUTE);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');

    nextAnswer = { status: 200, body: { ok: true, chats: [] } };
    await fetchChats({ hidden: true });
    assert.equal(calls[1].url, `${CHATS_ROUTE}?hidden=true`);

    nextAnswer = { status: 201, body: { ok: true, chat: sampleChat } };
    const created = await createChat({ first_message: 'Quiz: which cake are you' });
    assert.equal(created.chat_id, CHAT_TODAY_OLD);
    assert.equal(calls[2].url, CHATS_ROUTE);
    assert.equal(calls[2].init.method, 'POST');
    assert.equal(new Headers(calls[2].init.headers).get('content-type'), 'application/json');
    assert.equal(new Headers(calls[2].init.headers).get('x-fs-frame'), '0');
    assert.equal(calls[2].init.body, JSON.stringify({ first_message: 'Quiz: which cake are you' }));

    nextAnswer = { status: 200, body: { ok: true, chat: sample } };
    const renamed = await renameChat(CHAT_30, 'New name');
    assert.equal(renamed.chat_id, CHAT_30);
    assert.equal(calls[3].url, `${CHATS_ROUTE}/${CHAT_30}`);
    assert.equal(calls[3].init.method, 'PATCH');
    assert.equal(calls[3].init.body, JSON.stringify({ title: 'New name' }));

    nextAnswer = { status: 200, body: { ok: true, chat: { ...sample, hidden: false } } };
    const shown = await setChatHidden(CHAT_30, false);
    assert.equal(shown.hidden, false);
    assert.equal(calls[4].url, `${CHATS_ROUTE}/${CHAT_30}`);
    assert.equal(calls[4].init.method, 'PATCH');
    assert.equal(calls[4].init.body, JSON.stringify({ hidden: false }));

    nextAnswer = { status: 404, body: { ok: false, refusal: 'chat_not_found', message: 'That chat is not in this company.' } };
    await assert.rejects(renameChat(CHAT_B, 'Taken'), /That chat is not in this company\./);

    nextAnswer = { status: 500, body: { ok: false, message: 'The chats could not be loaded.' } };
    await assert.rejects(fetchChats(), /The chats could not be loaded\./);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('F73 session client: the chat store gets a publishable-key client with the caller token; the server key is only for the verifier', async () => {
  const URL = 'https://standin.supabase.test';
  const SERVICE_KEY = 'standin-service-role-key';
  const ANON_KEY = 'standin-anon-key';
  const PUBLISHABLE_KEY = 'standin-publishable-key';
  const saved = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    service: process.env.SUPABASE_SERVICE_ROLE_KEY,
    secret: process.env.SUPABASE_SECRET_KEY,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    publishable: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  };
  const created: Array<{ url: string; key: string; options: Record<string, unknown> | undefined }> = [];
  const claimedTokens: string[] = [];
  const makeClient = ((url: string, key: string, options?: Record<string, unknown>) => {
    created.push({ url, key, options });
    return {
      from: (table: string) => {
        if (table !== 'companies') throw new Error('stand-in: no table access in this test');
        const maybeSingle = async () => ({ data: { app_on: true }, error: null });
        return { select: () => ({ eq: () => ({ maybeSingle }) }) };
      },
      auth: {
        getClaims: async (token: string) => {
          claimedTokens.push(token);
          return {
            data: {
              claims: {
                sub: USER_A,
                exp: Math.floor(Date.now() / 1000) + 3600,
                app_metadata: { company_id: COMPANY_A, company_role: 'owner', role: 'owner' },
              },
            },
            error: null,
          };
        },
      },
    };
  }) as unknown as SupabaseClientFactory;

  try {
    delete process.env.SUPABASE_SECRET_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;

    const deps = getChatsDeps(makeClient);
    assert.ok(deps, 'production deps build from stand-in settings');
    assert.equal(created.length, 1, 'only the verifier client exists before a caller is known');
    assert.equal(created[0].url, URL);
    assert.equal(created[0].key, SERVICE_KEY, 'the verifier uses the server key');
    assert.equal(
      (created[0].options as { global?: { headers?: Record<string, string> } } | undefined)?.global?.headers?.Authorization,
      undefined,
      'the server-key client carries no caller header',
    );

    const verified = await deps.verifier.verify(TOKEN_A);
    assert.equal(verified.ok, true);
    assert.deepEqual(claimedTokens, [TOKEN_A], 'the verifier checked the token on the server-key client');

    const session = { userId: USER_A, companyId: COMPANY_A, role: 'owner' as const };
    const store = deps.storeFor(session, TOKEN_A);
    assert.equal(typeof store.list, 'function');
    assert.equal(created.length, 2, 'the chat store got its own client, not the server-key one');
    assert.equal(created[1].url, URL);
    assert.equal(created[1].key, ANON_KEY, 'the chat store client uses the publishable key');
    const options = created[1].options as {
      global: { headers: Record<string, string> };
      auth: { persistSession: boolean; autoRefreshToken: boolean; detectSessionInUrl: boolean };
    };
    assert.equal(options.global.headers.Authorization, `Bearer ${TOKEN_A}`);
    assert.equal(options.auth.persistSession, false);
    assert.equal(options.auth.autoRefreshToken, false);
    assert.equal(options.auth.detectSessionInUrl, false);
    assert.equal(created.filter((one) => one.key === SERVICE_KEY).length, 1, 'the server key was used for the verifier only');
    assert.deepEqual(claimedTokens, [TOKEN_A], 'the chat store client was not used to verify');

    // The publishable name is accepted when that is the name set.
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = PUBLISHABLE_KEY;
    const fallbackDeps = getChatsDeps(makeClient);
    assert.ok(fallbackDeps);
    fallbackDeps.storeFor(session, TOKEN_B);
    assert.equal(created[3].key, PUBLISHABLE_KEY);
    assert.equal(
      (created[3].options as { global: { headers: Record<string, string> } }).global.headers.Authorization,
      `Bearer ${TOKEN_B}`,
    );

    // Missing either setting answers 503 by returning null.
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    assert.equal(getChatsDeps(makeClient), null, 'missing publishable key disables the data route');
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal(getChatsDeps(makeClient), null, 'missing server key disables the verifier');
  } finally {
    if (saved.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url;
    if (saved.service === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved.service;
    if (saved.secret === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = saved.secret;
    if (saved.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = saved.anon;
    if (saved.publishable === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = saved.publishable;
  }
});

test('F73 client calls: a memory session sends x-ufa-session and omits credentials', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ ok: true, chats: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    setMemorySession({ token: TOKEN_A });
    await fetchChats();
    assert.equal(calls.length, 1);
    const framedHeaders = new Headers(calls[0].init.headers);
    assert.equal(framedHeaders.get(SESSION_HEADER), TOKEN_A);
    assert.equal(framedHeaders.get('x-fs-frame'), '1');
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.cache, 'no-store');

    setMemorySession(null);
    await fetchChats();
    assert.equal(calls.length, 2);
    const topHeaders = new Headers(calls[1].init.headers);
    assert.equal(topHeaders.get(SESSION_HEADER), null);
    assert.equal(topHeaders.get('x-fs-frame'), '0');
    assert.equal(calls[1].init.credentials, 'same-origin');
    assert.equal(calls[1].init.cache, 'no-store');
  } finally {
    setMemorySession(null);
    globalThis.fetch = savedFetch;
  }
});

test('F73G-D1 ChatList is exported for the chat-list slot and marks the chat named in the address open', () => {
  assert.equal(typeof ChatList, 'function', 'the frame chat-list slot can mount the exported ChatList');

  const chats = companyAChats();
  const paths = [
    [`/c/${CHAT_TODAY_NEW}`, CHAT_TODAY_NEW],
    [`/embed/c/${CHAT_30}`, CHAT_30],
  ];
  for (const [path, openId] of paths) {
    const html = renderToStaticMarkup(
      createElement(PathnameContext.Provider, { value: path }, createElement(ChatList, { chats, now_ms: NOW })),
    );
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1, `${path}: exactly one open chat`);
    assert.equal((html.match(/data-open="true"/g) ?? []).length, 1, `${path}: exactly one data-open row`);
    assert.ok(html.includes('>Chats<'));
    for (const title of [
      'Spring cake page',
      'Quiz: which cake are you',
      'Match page to the wedding ad',
      'What worked in March',
      'First sign-up page',
    ]) {
      assert.ok(html.includes(`>${title}<`), `${path}: lists thread ${title}`);
    }
    const rowStart = html.indexOf(`data-chat-id="${openId}"`);
    assert.ok(rowStart >= 0, `${path}: the chat named in the address is listed`);
    const rowEnd = html.indexOf('</li>', rowStart);
    const openRow = html.slice(rowStart, rowEnd);
    assert.ok(openRow.includes('aria-current="page"'), `${path}: the chat named in the address is marked open`);
    assert.ok(openRow.includes('data-open="true"'));
  }

  const newChat = renderToStaticMarkup(
    createElement(PathnameContext.Provider, { value: '/c/new' }, createElement(ChatList, { chats, now_ms: NOW })),
  );
  assert.equal((newChat.match(/aria-current="page"/g) ?? []).length, 0, '/c/new opens no listed chat');

  const explicitNone = renderToStaticMarkup(
    createElement(
      PathnameContext.Provider,
      { value: `/c/${CHAT_TODAY_NEW}` },
      createElement(ChatList, { active_chat_id: null, chats, now_ms: NOW }),
    ),
  );
  assert.equal((explicitNone.match(/aria-current="page"/g) ?? []).length, 0, 'explicit null means no open chat');

  const explicitOpen = renderToStaticMarkup(
    createElement(
      PathnameContext.Provider,
      { value: `/c/${CHAT_TODAY_NEW}` },
      createElement(ChatList, { active_chat_id: CHAT_30, chats, now_ms: NOW }),
    ),
  );
  const explicitRow = explicitOpen.slice(
    explicitOpen.indexOf(`data-chat-id="${CHAT_30}"`),
    explicitOpen.indexOf('</li>', explicitOpen.indexOf(`data-chat-id="${CHAT_30}"`)),
  );
  assert.ok(explicitRow.includes('aria-current="page"'), 'an explicit active_chat_id is still honoured');
});

test('F73G-D1 chat calls use apiFetch so a memory session rides inside the frame', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ ok: true, chats: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    setMemorySession({ token: TOKEN_A });
    await fetchChats();
    assert.equal(calls.length, 1);
    const framedHeaders = new Headers(calls[0].init.headers);
    assert.equal(framedHeaders.get(SESSION_HEADER), TOKEN_A);
    assert.equal(framedHeaders.get('x-fs-frame'), '1');
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.cache, 'no-store');

    setMemorySession(null);
    await fetchChats();
    assert.equal(calls.length, 2);
    const topHeaders = new Headers(calls[1].init.headers);
    assert.equal(topHeaders.get(SESSION_HEADER), null);
    assert.equal(topHeaders.get('x-fs-frame'), '0');
    assert.equal(calls[1].init.credentials, 'same-origin');
    assert.equal(calls[1].init.cache, 'no-store');
  } finally {
    setMemorySession(null);
    globalThis.fetch = savedFetch;
  }
});

test('F73 fold-in: the layout passes a chat-list part and ChatList opens the chat named in the path', async () => {
  // Node cannot load the layout's stylesheet; a no-op CSS hook lets the element tree be inspected.
  const requireFromHere = createRequire(import.meta.url);
  const extensions = (requireFromHere as unknown as { extensions: Record<string, (module: unknown, filename: string) => void> })
    .extensions;
  if (!extensions['.css']) extensions['.css'] = () => {};
  const layout = (await import('../../src/app/layout')) as {
    default: (props: { children?: ReactNode }) => ReactElement;
  };

  function findElement(node: ReactNode, type: unknown): ReactElement | null {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findElement(child, type);
        if (found) return found;
      }
      return null;
    }
    if (!node || typeof node !== 'object' || !('props' in node)) return null;
    const element = node as ReactElement<{ children?: ReactNode }>;
    if (element.type === type) return element;
    return element.props?.children === undefined ? null : findElement(element.props.children, type);
  }

  const tree = layout.default({ children: createElement('p', null, 'Screen stand-in') });
  const router = findElement(tree, AppFrameRouter);
  assert.ok(router, 'the root layout renders AppFrameRouter');
  const slots = (router.props as { slots?: Record<string, ReactNode> }).slots;
  assert.ok(slots, 'the root layout passes slots to the frame');
  const part = slots['chat-list'] as ReactElement | undefined;
  assert.ok(part, 'the root layout passes a chat-list part');
  assert.ok(
    part.type === ChatList || (typeof part.type === 'function' && part.type.name === 'ChatListSlot'),
    'the chat-list part is the real ChatList or the ChatListSlot that renders it',
  );

  for (const path of [`/c/${CHAT_TODAY_NEW}`, `/embed/c/${CHAT_TODAY_NEW}`]) {
    const html = renderToStaticMarkup(
      createElement(PathnameContext.Provider, { value: path }, createElement(ChatList, { chats: companyAChats(), now_ms: NOW })),
    );
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1, `${path}: exactly one open chat`);
    assert.equal((html.match(/data-open="true"/g) ?? []).length, 1, `${path}: one data-open row`);
    const openRow = html.slice(html.indexOf(`data-chat-id="${CHAT_TODAY_NEW}"`), html.indexOf(`data-chat-id="${CHAT_TODAY_OLD}"`));
    assert.ok(openRow.includes('aria-current="page"'), `${path}: the chat in the path is marked open`);
    assert.ok(openRow.includes('data-open="true"'), `${path}: the chat in the path is the open row`);
  }

  const explicit = renderToStaticMarkup(
    createElement(PathnameContext.Provider, { value: `/c/${CHAT_TODAY_NEW}` }, createElement(ChatList, { active_chat_id: null, chats: companyAChats(), now_ms: NOW })),
  );
  assert.equal((explicit.match(/aria-current="page"/g) ?? []).length, 0, 'an explicit null means no chat is open');
});

test('F73 contract mapping: stored rows become the frozen chat shape', () => {
  const mapped = chatRecordFromRow(
    {
      id: CHAT_TODAY_NEW,
      company_id: COMPANY_A,
      title: '  Spring cake\npage  ',
      state: 'working',
      last_activity_at: '2026-12-23T11:30:00.987Z',
      hidden: false,
      created_at: '2026-12-23T11:00:00+00:00',
    },
    ['run_a1', 'run_a2'],
  );
  assert.equal(mapped.chat_id, CHAT_TODAY_NEW);
  assert.equal(mapped.title, 'Spring cake page');
  assert.equal(mapped.state, 'working');
  assert.equal(mapped.last_activity_at, '2026-12-23T11:30:00Z');
  assert.equal(mapped.created_at, '2026-12-23T11:00:00Z');
  assert.deepEqual(mapped.campaign_run_ids, ['run_a1', 'run_a2']);
  assert.equal(chatSchema.safeParse(mapped).success, true);

  const untitled = chatRecordFromRow(
    {
      id: CHAT_OLDER,
      company_id: COMPANY_A,
      title: '   ',
      state: 'idle',
      last_activity_at: NOW_ISO,
      hidden: true,
      created_at: NOW_ISO,
    },
    [],
  );
  assert.equal(untitled.title, DEFAULT_CHAT_TITLE);
  assert.equal(untitled.hidden, true);

  assert.throws(() =>
    chatRecordFromRow(
      {
        id: CHAT_OLDER,
        company_id: COMPANY_A,
        title: 'Bad state',
        state: 'asleep',
        last_activity_at: NOW_ISO,
        hidden: false,
        created_at: NOW_ISO,
      },
      [],
    ),
  );
  assert.equal(contractTime('2026-12-23T12:00:00Z'), NOW_ISO);
  assert.throws(() => contractTime('not a time'));
  assert.equal(chatHref('chat_demo_1'), '/c/chat_demo_1');
  assert.equal(campaignHref('run_a1'), '/pages?campaign=run_a1');
});
