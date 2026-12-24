// F94 — the store (Design 2, F94-A6).
//
// The one way the app's server code reads and writes the app's own tables.
// Every call takes the signed-in company and role from the server session,
// never from a request body. Every query is scoped to that company and every
// row that comes back is checked against it, so a chat, dashboard or note of
// another company is refused even if a filter were ever dropped.

import type { SupabaseClient } from '@supabase/supabase-js';

export const COMPANY_ROLES = ['owner', 'member', 'support'] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

export type StoreSession = Readonly<{
  userId: string;
  companyId: string;
  role: CompanyRole;
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_STATES = ['idle', 'working', 'waiting'] as const;
const NOTE_SCOPES = ['me', 'company'] as const;

export type ChatState = (typeof CHAT_STATES)[number];
export type NoteScope = (typeof NOTE_SCOPES)[number];

export type ChatRow = {
  id: string;
  company_id: string;
  title: string;
  state: ChatState;
  last_activity_at: string;
  hidden: boolean;
  created_at: string;
  updated_at: string;
};

export type ChatCreate = { title?: string; state?: ChatState; hidden?: boolean };
export type ChatPatch = ChatCreate;

export type DashboardRow = {
  id: string;
  company_id: string;
  dashboard_name: string;
  layout: Record<string, unknown>;
  tiles: unknown[];
  created_at: string;
  updated_at: string;
};

export type DashboardCreate = {
  dashboard_name: string;
  layout?: Record<string, unknown>;
  tiles?: unknown[];
};
export type DashboardPatch = {
  dashboard_name?: string;
  layout?: Record<string, unknown>;
  tiles?: unknown[];
};

export type NoteRow = {
  id: string;
  company_id: string;
  scope: NoteScope;
  text: string;
  author_id: string;
  created_at: string;
  updated_at: string;
};

export type NoteCreate = { scope: NoteScope; text: string };
export type NotePatch = { scope?: NoteScope; text?: string };

export class StoreRefusal extends Error {
  readonly entity: string;
  readonly rowId: string | null;

  constructor(message: string, entity = 'store', rowId: string | null = null) {
    super(message);
    this.name = 'StoreRefusal';
    this.entity = entity;
    this.rowId = rowId;
  }
}

type Row = Record<string, unknown>;
type Entity = 'chat' | 'dashboard' | 'note';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateSession(input: unknown): StoreSession {
  if (!isRecord(input)) throw new StoreRefusal('a signed-in session is needed');
  const { userId, companyId, role } = input;
  if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
    throw new StoreRefusal('session has no signed-in person');
  }
  if (typeof companyId !== 'string' || !UUID_PATTERN.test(companyId)) {
    throw new StoreRefusal('session has no company');
  }
  if (typeof role !== 'string' || !(COMPANY_ROLES as readonly string[]).includes(role)) {
    throw new StoreRefusal('session has no company role');
  }
  return Object.freeze({ userId, companyId, role: role as CompanyRole });
}

// Build a store session from server-verified session claims (auth.jwt()).
// The company and role come from app_metadata, which a user cannot change.
export function sessionFromClaims(claims: unknown): StoreSession {
  const record = isRecord(claims) ? claims : {};
  const meta = isRecord(record.app_metadata) ? record.app_metadata : {};
  const role =
    typeof meta.company_role === 'string'
      ? meta.company_role
      : typeof meta.role === 'string'
        ? meta.role
        : undefined;
  return validateSession({ userId: record.sub, companyId: meta.company_id, role });
}

function inputRecord(input: unknown, entity: Entity): Record<string, unknown> {
  if (!isRecord(input)) throw new StoreRefusal(`${entity} input must be an object`, entity);
  return input;
}

function checkKeys(record: Record<string, unknown>, allowed: readonly string[], entity: Entity): void {
  if ('company_id' in record) {
    throw new StoreRefusal('company_id comes from the session, never from the request', entity);
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new StoreRefusal(`${entity} has an unknown field ${key}`, entity);
  }
}

function checkId(value: unknown, entity: Entity): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new StoreRefusal(`${entity} id is not valid`, entity);
  }
  return value;
}

function chatTitle(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200) {
    throw new StoreRefusal('chat title must be 0 to 200 characters', 'chat');
  }
  return value;
}

function chatState(value: unknown): ChatState {
  if (typeof value !== 'string' || !(CHAT_STATES as readonly string[]).includes(value)) {
    throw new StoreRefusal('chat state must be idle, working or waiting', 'chat');
  }
  return value as ChatState;
}

function chatHidden(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new StoreRefusal('chat hidden must be true or false', 'chat');
  return value;
}

function dashboardName(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 120) {
    throw new StoreRefusal('dashboard name must be 1 to 120 characters', 'dashboard');
  }
  return value;
}

function dashboardLayout(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new StoreRefusal('dashboard layout must be an object', 'dashboard');
  return value;
}

function dashboardTiles(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new StoreRefusal('dashboard tiles must be a list', 'dashboard');
  return value;
}

function noteScope(value: unknown): NoteScope {
  if (typeof value !== 'string' || !(NOTE_SCOPES as readonly string[]).includes(value)) {
    throw new StoreRefusal('note scope must be me or company', 'note');
  }
  return value as NoteScope;
}

function noteText(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 500) {
    throw new StoreRefusal('note text must be 1 to 500 characters', 'note');
  }
  return value;
}

function requireWriter(session: StoreSession, entity: Entity): void {
  if (session.role === 'support') {
    throw new StoreRefusal(`support sessions are read-only for ${entity}s`, entity);
  }
}

function clientFor(client: SupabaseClient): { from(table: string): any } {
  const candidate = client as unknown as { from?: unknown } | null;
  if (!candidate || typeof candidate.from !== 'function') {
    throw new StoreRefusal('a database client is needed');
  }
  return candidate as { from(table: string): any };
}

function assertRowCompany<T extends Row>(row: T, session: StoreSession, entity: Entity, rowId: string | null): T {
  if (row.company_id !== session.companyId) {
    const label = rowId ? `${entity} ${rowId}` : entity;
    throw new StoreRefusal(`${label} belongs to another company`, entity, rowId);
  }
  return row;
}

function assertNoteVisible(row: NoteRow, session: StoreSession, rowId: string | null): NoteRow {
  if (row.scope === 'me' && row.author_id !== session.userId) {
    const label = rowId ? `note ${rowId}` : 'note';
    throw new StoreRefusal(`${label} belongs to another person`, 'note', rowId);
  }
  return row;
}

function storeError(entity: Entity, rowId: string | null, error: { message?: unknown } | null): StoreRefusal {
  const message = error && typeof error.message === 'string' ? error.message : 'refused';
  return new StoreRefusal(`${entity} request was refused: ${message}`, entity, rowId);
}

async function selectList<T>(
  client: SupabaseClient,
  table: string,
  session: StoreSession,
  entity: Entity,
  orderColumn: string,
  ascending: boolean,
  filters: Record<string, unknown> = {},
): Promise<T[]> {
  let query = clientFor(client)
    .from(table)
    .select('*')
    .eq('company_id', session.companyId);
  for (const [column, value] of Object.entries(filters)) query = query.eq(column, value);
  const { data, error } = await query.order(orderColumn, { ascending });
  if (error) throw storeError(entity, null, error);
  const rows: Row[] = Array.isArray(data) ? (data as Row[]) : [];
  for (const row of rows) {
    if (!isRecord(row)) throw new StoreRefusal(`${entity} row is malformed`, entity);
    assertRowCompany(row, session, entity, null);
  }
  return rows as T[];
}

async function selectOne<T>(
  client: SupabaseClient,
  table: string,
  session: StoreSession,
  entity: Entity,
  rowId: string,
): Promise<T> {
  const { data, error } = await clientFor(client)
    .from(table)
    .select('*')
    .eq('company_id', session.companyId)
    .eq('id', rowId)
    .maybeSingle();
  if (error) throw storeError(entity, rowId, error);
  const row = isRecord(data) ? data : null;
  if (!row) throw new StoreRefusal(`${entity} ${rowId} is not in this company`, entity, rowId);
  return assertRowCompany(row, session, entity, rowId) as T;
}

async function insertRow<T>(
  client: SupabaseClient,
  table: string,
  session: StoreSession,
  entity: Entity,
  values: Row,
): Promise<T> {
  const { data, error } = await clientFor(client)
    .from(table)
    .insert({ ...values, company_id: session.companyId })
    .select('*')
    .single();
  if (error) throw storeError(entity, null, error);
  const row = isRecord(data) ? data : null;
  if (!row) throw new StoreRefusal(`${entity} was not created`, entity);
  return assertRowCompany(row, session, entity, null) as T;
}

async function updateRow<T>(
  client: SupabaseClient,
  table: string,
  session: StoreSession,
  entity: Entity,
  rowId: string,
  patch: Row,
): Promise<T> {
  const payload = { ...patch, updated_at: new Date().toISOString() };
  const { data, error } = await clientFor(client)
    .from(table)
    .update(payload)
    .eq('company_id', session.companyId)
    .eq('id', rowId)
    .select('*')
    .maybeSingle();
  if (error) throw storeError(entity, rowId, error);
  const row = isRecord(data) ? data : null;
  if (!row) throw new StoreRefusal(`${entity} ${rowId} is not in this company`, entity, rowId);
  return assertRowCompany(row, session, entity, rowId) as T;
}

async function deleteRow(
  client: SupabaseClient,
  table: string,
  session: StoreSession,
  entity: Entity,
  rowId: string,
): Promise<void> {
  const { data, error } = await clientFor(client)
    .from(table)
    .delete()
    .eq('company_id', session.companyId)
    .eq('id', rowId)
    .select('id')
    .maybeSingle();
  if (error) throw storeError(entity, rowId, error);
  if (!isRecord(data)) throw new StoreRefusal(`${entity} ${rowId} is not in this company`, entity, rowId);
}

export type Store = ReturnType<typeof createStore>;

export function createStore(client: SupabaseClient, session: StoreSession) {
  const bound = validateSession(session);
  clientFor(client);

  return {
    session: bound,

    async listChats(): Promise<ChatRow[]> {
      return selectList<ChatRow>(client, 'chats', bound, 'chat', 'last_activity_at', false);
    },

    async getChat(chatId: string): Promise<ChatRow> {
      return selectOne<ChatRow>(client, 'chats', bound, 'chat', checkId(chatId, 'chat'));
    },

    async createChat(input: ChatCreate = {}): Promise<ChatRow> {
      requireWriter(bound, 'chat');
      const raw = inputRecord(input, 'chat');
      checkKeys(raw, ['title', 'state', 'hidden'], 'chat');
      const values: Row = {
        title: raw.title === undefined ? '' : chatTitle(raw.title),
        state: raw.state === undefined ? 'idle' : chatState(raw.state),
        hidden: raw.hidden === undefined ? false : chatHidden(raw.hidden),
      };
      return insertRow<ChatRow>(client, 'chats', bound, 'chat', values);
    },

    async updateChat(chatId: string, patch: ChatPatch): Promise<ChatRow> {
      requireWriter(bound, 'chat');
      const id = checkId(chatId, 'chat');
      const raw = inputRecord(patch, 'chat');
      checkKeys(raw, ['title', 'state', 'hidden'], 'chat');
      const values: Row = {};
      if (raw.title !== undefined) values.title = chatTitle(raw.title);
      if (raw.state !== undefined) values.state = chatState(raw.state);
      if (raw.hidden !== undefined) values.hidden = chatHidden(raw.hidden);
      return updateRow<ChatRow>(client, 'chats', bound, 'chat', id, values);
    },

    async deleteChat(chatId: string): Promise<void> {
      requireWriter(bound, 'chat');
      return deleteRow(client, 'chats', bound, 'chat', checkId(chatId, 'chat'));
    },

    async listDashboards(): Promise<DashboardRow[]> {
      return selectList<DashboardRow>(client, 'dashboards', bound, 'dashboard', 'dashboard_name', true);
    },

    async getDashboard(dashboardId: string): Promise<DashboardRow> {
      return selectOne<DashboardRow>(client, 'dashboards', bound, 'dashboard', checkId(dashboardId, 'dashboard'));
    },

    async createDashboard(input: DashboardCreate): Promise<DashboardRow> {
      requireWriter(bound, 'dashboard');
      const raw = inputRecord(input, 'dashboard');
      checkKeys(raw, ['dashboard_name', 'layout', 'tiles'], 'dashboard');
      const values: Row = {
        dashboard_name: dashboardName(raw.dashboard_name),
        layout: raw.layout === undefined ? {} : dashboardLayout(raw.layout),
        tiles: raw.tiles === undefined ? [] : dashboardTiles(raw.tiles),
      };
      return insertRow<DashboardRow>(client, 'dashboards', bound, 'dashboard', values);
    },

    async updateDashboard(dashboardId: string, patch: DashboardPatch): Promise<DashboardRow> {
      requireWriter(bound, 'dashboard');
      const id = checkId(dashboardId, 'dashboard');
      const raw = inputRecord(patch, 'dashboard');
      checkKeys(raw, ['dashboard_name', 'layout', 'tiles'], 'dashboard');
      const values: Row = {};
      if (raw.dashboard_name !== undefined) values.dashboard_name = dashboardName(raw.dashboard_name);
      if (raw.layout !== undefined) values.layout = dashboardLayout(raw.layout);
      if (raw.tiles !== undefined) values.tiles = dashboardTiles(raw.tiles);
      return updateRow<DashboardRow>(client, 'dashboards', bound, 'dashboard', id, values);
    },

    async deleteDashboard(dashboardId: string): Promise<void> {
      requireWriter(bound, 'dashboard');
      return deleteRow(client, 'dashboards', bound, 'dashboard', checkId(dashboardId, 'dashboard'));
    },

    async listNotes(): Promise<NoteRow[]> {
      const [companyNotes, myNotes] = await Promise.all([
        selectList<NoteRow>(client, 'notes', bound, 'note', 'created_at', false, { scope: 'company' }),
        selectList<NoteRow>(client, 'notes', bound, 'note', 'created_at', false, { scope: 'me', author_id: bound.userId }),
      ]);
      const byId = new Map<string, NoteRow>();
      for (const row of [...companyNotes, ...myNotes]) byId.set(row.id, assertNoteVisible(row, bound, row.id));
      return [...byId.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    },

    async getNote(noteId: string): Promise<NoteRow> {
      const id = checkId(noteId, 'note');
      return assertNoteVisible(await selectOne<NoteRow>(client, 'notes', bound, 'note', id), bound, id);
    },

    async createNote(input: NoteCreate): Promise<NoteRow> {
      requireWriter(bound, 'note');
      const raw = inputRecord(input, 'note');
      checkKeys(raw, ['scope', 'text'], 'note');
      const values: Row = {
        scope: noteScope(raw.scope),
        text: noteText(raw.text),
        author_id: bound.userId,
      };
      return insertRow<NoteRow>(client, 'notes', bound, 'note', values);
    },

    async updateNote(noteId: string, patch: NotePatch): Promise<NoteRow> {
      requireWriter(bound, 'note');
      const id = checkId(noteId, 'note');
      const raw = inputRecord(patch, 'note');
      checkKeys(raw, ['scope', 'text'], 'note');
      const values: Row = {};
      if (raw.scope !== undefined) values.scope = noteScope(raw.scope);
      if (raw.text !== undefined) values.text = noteText(raw.text);
      const existing = assertNoteVisible(await selectOne<NoteRow>(client, 'notes', bound, 'note', id), bound, id);
      if (values.scope === 'me' && existing.author_id !== bound.userId) {
        throw new StoreRefusal(`note ${id} belongs to another person`, 'note', id);
      }
      return updateRow<NoteRow>(client, 'notes', bound, 'note', id, values);
    },

    async deleteNote(noteId: string): Promise<void> {
      requireWriter(bound, 'note');
      const id = checkId(noteId, 'note');
      assertNoteVisible(await selectOne<NoteRow>(client, 'notes', bound, 'note', id), bound, id);
      return deleteRow(client, 'notes', bound, 'note', id);
    },
  };
}
