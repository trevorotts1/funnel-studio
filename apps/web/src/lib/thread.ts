// F75 — conversation and the docked agent (S4, and the docked column of S6 to
// S11). This is the server side of the message path: store one owner turn and
// queue one turn job, queue a message while the agent works and promote it in
// order when the running turn ends, stop once, list the revisions after a turn
// and queue phase one's undo only after the owner confirms, and start a new
// chat from a turn without changing the old one.
//
// Nothing here calls a model, names one, or reads a provider key: the turn is
// run by F100 through F99, and this piece only stores and shows what F98/F100/
// F105/F66 leave behind. No secret value, person's name or contact detail
// belongs in a chat, turn, queued message or job here.

import { createHash, randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  ID_PATTERN,
  appCommandSchema,
  chatSchema,
  headerLineSchema,
  idSchema,
  originTagForChat,
  renderHeaderLine,
  SKILL_86_WORDS,
  turnSchema,
  workingModeSchema,
  type HeaderLine,
} from './contract';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from './auth/supabase';
import { eventOriginRef } from './steps';
import {
  DAILY_LIMIT_LINE,
  createJob,
  createSupabaseJobStore,
  requestJobStop,
  resumeWaitingJob,
  toJobState,
  utcSeconds,
  type JobRow,
  type JobStore,
  type JobState,
  type JobStatus,
} from './jobs';
import {
  emptyThreadView,
  mergeThreadEvents,
  agentWordsForTurn,
  normalizeThreadEvent,
  type AnswerMarkView,
  type Chat,
  type ChatSummary,
  type QueuedMessageView,
  type ThreadEvent,
  type ThreadView,
  type Turn,
  type WorkingMode,
} from '../components/thread/view';
import { lookOf } from './cards';
import { pagePictureRef } from './engine-files';
import { ENGINE_SCHEMA, liftChatEvent, readAllRows } from './engine-store';

export type { WorkingMode };
export type JobStateContract = JobState;
export type TurnContract = Turn;
export type UndoCommand = {
  name: 'page.undo_revision';
  input: { page: string; revision: number; block_id: 'page' };
};

// ---------------------------------------------------------------------------
// Refusals and small checks
// ---------------------------------------------------------------------------

export class ThreadRefusal extends Error {
  readonly refusal: string;
  readonly status: number;

  constructor(refusal: string, message: string, status = 400) {
    super(message);
    this.name = 'ThreadRefusal';
    this.refusal = refusal;
    this.status = status;
  }
}

const ACTIVE_JOB_STATES: readonly JobStatus[] = ['queued', 'running', 'waiting'];
const MAX_TEXT = 20000;

export type ThreadContext = {
  companyId: string;
  userId: string;
  role: 'owner' | 'member' | 'support';
};

function requireId(value: unknown, field: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new ThreadRefusal(`invalid_${field}`, `${field} is not a plain id.`, 400);
  return parsed.data;
}

function requireText(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TEXT) {
    throw new ThreadRefusal('invalid_text', 'A message must be words of 1 to 20000 characters.', 400);
  }
  return value;
}

function requireWriter(ctx: ThreadContext): void {
  if (ctx.role === 'support') {
    throw new ThreadRefusal('read_only', 'Support sessions are read-only.', 403);
  }
}

export function utcTime(value: Date): string {
  return utcSeconds(value);
}

function contractTime(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ThreadRefusal('bad_record', 'A stored record carried no time.', 500);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new ThreadRefusal('bad_record', 'A stored record carried a time that is not a time.', 500);
  }
  return utcSeconds(new Date(ms));
}

function oneLine(value: string, max = 200): string {
  const text = value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, max);
}

// The first message names the chat, shortened by rule, never by a model.
export function titleFromMessage(text: string): string {
  const line = oneLine(text, 120);
  return line.length > 0 ? line : 'New chat';
}

// A stable UUID for a first message's chat, so a double click with one request
// key can never make two chats (the database and the memory store both agree).
function chatIdForRequest(companyId: string, requestKey: string): string {
  const hex = createHash('sha256').update(`${companyId}|${requestKey}`, 'utf8').digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// ---------------------------------------------------------------------------
// Store records and interface
// ---------------------------------------------------------------------------

export type ChatState = 'idle' | 'working' | 'waiting';

export type ChatRecord = {
  id: string;
  company_id: string;
  title: string;
  state: ChatState;
  last_activity_at: string;
  hidden: boolean;
  created_at: string;
  updated_at: string;
};

export type TurnRecord = {
  id: string;
  company_id: string;
  chat_id: string;
  seq: number;
  role: 'owner' | 'agent';
  text: string;
  page_ref: string | null;
  request_key: string | null;
  edited_from_id: string | null;
  origin_tag: string;
  created_at: string;
};

export type QueuedMessageRecord = {
  id: string;
  company_id: string;
  chat_id: string;
  text: string;
  page_ref: string | null;
  request_key: string | null;
  created_at: string;
  consumed_at: string | null;
  turn_id: string | null;
};

export type AnswerMarkRecord = {
  id: string;
  company_id: string;
  turn_id: string;
  user_id: string;
  mark: 'up' | 'down';
  created_at: string;
};

export type ChatLinkRecord = {
  company_id: string;
  chat_id: string;
  run_id: string;
  linked_at: string;
};

export type ChatCreateInput = {
  id?: string;
  company_id: string;
  title: string;
  state?: ChatState;
  hidden?: boolean;
  last_activity_at?: string;
  created_at?: string;
  updated_at?: string;
};

export type ChatUpdate = {
  title?: string;
  state?: ChatState;
  hidden?: boolean;
  last_activity_at?: string;
  updated_at?: string;
};

export type TurnInsert = {
  id?: string;
  company_id: string;
  chat_id: string;
  role: 'owner' | 'agent';
  text: string;
  page_ref: string | null;
  request_key: string | null;
  edited_from_id: string | null;
  origin_tag: string;
  created_at: string;
};

export type QueuedInsert = {
  id?: string;
  company_id: string;
  chat_id: string;
  text: string;
  page_ref: string | null;
  request_key: string | null;
  created_at: string;
};

export type MarkInput = {
  company_id: string;
  turn_id: string;
  user_id: string;
  mark: 'up' | 'down';
  created_at: string;
};

export interface ThreadStore {
  getChat(chatId: string, companyId: string): Promise<ChatRecord | null>;
  listChats(companyId: string): Promise<ChatRecord[]>;
  createChat(input: ChatCreateInput): Promise<ChatRecord>;
  updateChat(chatId: string, companyId: string, patch: ChatUpdate): Promise<ChatRecord | null>;
  deleteChat(chatId: string, companyId: string): Promise<void>;
  listTurns(chatId: string, companyId: string): Promise<TurnRecord[]>;
  getTurn(turnId: string, companyId: string): Promise<TurnRecord | null>;
  findTurnByRequestKey(companyId: string, requestKey: string): Promise<TurnRecord | null>;
  insertTurn(input: TurnInsert): Promise<{ turn: TurnRecord; created: boolean }>;
  listLinks(chatId: string, companyId: string): Promise<ChatLinkRecord[]>;
  addLink(chatId: string, companyId: string, runId: string, at: string): Promise<void>;
  listQueued(chatId: string, companyId: string): Promise<QueuedMessageRecord[]>;
  findQueuedByRequestKey(companyId: string, requestKey: string): Promise<QueuedMessageRecord | null>;
  insertQueued(input: QueuedInsert): Promise<{ queued: QueuedMessageRecord; created: boolean }>;
  markQueuedConsumed(queuedId: string, companyId: string, turnId: string, at: string): Promise<QueuedMessageRecord | null>;
  listMarks(chatId: string, companyId: string, userId?: string): Promise<AnswerMarkRecord[]>;
  upsertMark(input: MarkInput): Promise<AnswerMarkRecord>;
}

// A stored event source (F105/F76 in the folded app, a stand-in in tests).
export interface ThreadEventSource {
  listEvents(companyId: string, chatId: string, afterEventId?: string | null): Promise<unknown[]>;
}

// Phase one's revisions for a chat, read through F95/F100's adapter or a
// stand-in. One record per page revision made by a turn of this chat.
export type TurnRevisionRecord = {
  page: string;
  revision: number;
  description: string;
  turn_id: string;
  created_at: string;
  change_kind?: string; // the engine's own word: an undo or a redo is a step along the page's line, not new work
};

export interface RevisionSource {
  listRevisions(companyId: string, chatId: string): Promise<unknown[]>;
}

// The campaign's stored working mode (phase one's campaign record, via F95).
export interface CampaignSource {
  workingModeForRun(companyId: string, runId: string): Promise<unknown>;
}

export type ThreadDeps = {
  store: ThreadStore;
  jobs: JobStore;
  now?: () => Date;
  events?: ThreadEventSource;
  revisions?: RevisionSource;
  campaigns?: CampaignSource;
};

function clockOf(deps: ThreadDeps): () => Date {
  return deps.now ?? (() => new Date());
}

// ---------------------------------------------------------------------------
// In-memory store (stand-in for tests; same shape as the database store)
// ---------------------------------------------------------------------------

export class InMemoryThreadStore implements ThreadStore {
  chats: ChatRecord[] = [];
  turns: TurnRecord[] = [];
  links: ChatLinkRecord[] = [];
  queued: QueuedMessageRecord[] = [];
  marks: AnswerMarkRecord[] = [];
  private counter = 0;

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${String(this.counter).padStart(4, '0')}`;
  }

  async getChat(chatId: string, companyId: string): Promise<ChatRecord | null> {
    const row = this.chats.find((chat) => chat.id === chatId && chat.company_id === companyId);
    return row ? { ...row } : null;
  }

  async listChats(companyId: string): Promise<ChatRecord[]> {
    return this.chats
      .filter((chat) => chat.company_id === companyId)
      .sort((a, b) => Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at))
      .map((chat) => ({ ...chat }));
  }

  async createChat(input: ChatCreateInput): Promise<ChatRecord> {
    if (input.id) {
      const existing = this.chats.find((chat) => chat.id === input.id && chat.company_id === input.company_id);
      if (existing) return { ...existing };
      const other = this.chats.find((chat) => chat.id === input.id);
      if (other) throw new ThreadRefusal('chat_conflict', 'That chat id belongs to another company.', 409);
    }
    const id = input.id ?? this.nextId('chat');
    const at = input.created_at ?? utcSeconds(new Date());
    const row: ChatRecord = {
      id,
      company_id: input.company_id,
      title: input.title,
      state: input.state ?? 'idle',
      last_activity_at: input.last_activity_at ?? at,
      hidden: input.hidden ?? false,
      created_at: at,
      updated_at: input.updated_at ?? at,
    };
    this.chats.push(row);
    return { ...row };
  }

  async updateChat(chatId: string, companyId: string, patch: ChatUpdate): Promise<ChatRecord | null> {
    const row = this.chats.find((chat) => chat.id === chatId && chat.company_id === companyId);
    if (!row) return null;
    Object.assign(row, patch);
    return { ...row };
  }

  async deleteChat(chatId: string, companyId: string): Promise<void> {
    const turnIds = new Set(
      this.turns.filter((turn) => turn.chat_id === chatId && turn.company_id === companyId).map((turn) => turn.id),
    );
    this.chats = this.chats.filter((chat) => !(chat.id === chatId && chat.company_id === companyId));
    this.turns = this.turns.filter((turn) => !(turn.chat_id === chatId && turn.company_id === companyId));
    this.links = this.links.filter((link) => !(link.chat_id === chatId && link.company_id === companyId));
    this.queued = this.queued.filter((row) => !(row.chat_id === chatId && row.company_id === companyId));
    this.marks = this.marks.filter((mark) => !(mark.company_id === companyId && turnIds.has(mark.turn_id)));
  }

  async listTurns(chatId: string, companyId: string): Promise<TurnRecord[]> {
    return this.turns
      .filter((turn) => turn.chat_id === chatId && turn.company_id === companyId)
      .sort((a, b) => a.seq - b.seq)
      .map((turn) => ({ ...turn }));
  }

  async getTurn(turnId: string, companyId: string): Promise<TurnRecord | null> {
    const row = this.turns.find((turn) => turn.id === turnId && turn.company_id === companyId);
    return row ? { ...row } : null;
  }

  async findTurnByRequestKey(companyId: string, requestKey: string): Promise<TurnRecord | null> {
    const row = this.turns.find((turn) => turn.company_id === companyId && turn.request_key === requestKey);
    return row ? { ...row } : null;
  }

  async insertTurn(input: TurnInsert): Promise<{ turn: TurnRecord; created: boolean }> {
    if (input.request_key !== null) {
      const existing = this.turns.find(
        (turn) => turn.company_id === input.company_id && turn.request_key === input.request_key,
      );
      if (existing) return { turn: { ...existing }, created: false };
    }
    if (input.id) {
      const sameId = this.turns.find((turn) => turn.id === input.id);
      if (sameId) {
        if (sameId.company_id !== input.company_id) {
          throw new ThreadRefusal('turn_conflict', 'That turn id belongs to another company.', 409);
        }
        return { turn: { ...sameId }, created: false };
      }
    }
    const siblings = this.turns.filter((turn) => turn.chat_id === input.chat_id && turn.company_id === input.company_id);
    const nextSeq = siblings.reduce((max, turn) => Math.max(max, turn.seq), 0) + 1;
    const row: TurnRecord = {
      id: input.id ?? this.nextId('turn'),
      company_id: input.company_id,
      chat_id: input.chat_id,
      seq: nextSeq,
      role: input.role,
      text: input.text,
      page_ref: input.page_ref,
      request_key: input.request_key,
      edited_from_id: input.edited_from_id,
      origin_tag: input.origin_tag,
      created_at: input.created_at,
    };
    this.turns.push(row);
    return { turn: { ...row }, created: true };
  }

  async listLinks(chatId: string, companyId: string): Promise<ChatLinkRecord[]> {
    return this.links
      .filter((link) => link.chat_id === chatId && link.company_id === companyId)
      .sort((a, b) => Date.parse(a.linked_at) - Date.parse(b.linked_at))
      .map((link) => ({ ...link }));
  }

  async addLink(chatId: string, companyId: string, runId: string, at: string): Promise<void> {
    if (this.links.some((link) => link.chat_id === chatId && link.company_id === companyId && link.run_id === runId)) return;
    this.links.push({ company_id: companyId, chat_id: chatId, run_id: runId, linked_at: at });
  }

  async listQueued(chatId: string, companyId: string): Promise<QueuedMessageRecord[]> {
    return this.queued
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.chat_id === chatId && row.company_id === companyId)
      .sort((a, b) => {
        const left = Date.parse(a.row.created_at);
        const right = Date.parse(b.row.created_at);
        if (left !== right) return left - right;
        return a.index - b.index;
      })
      .map(({ row }) => ({ ...row }));
  }

  async findQueuedByRequestKey(companyId: string, requestKey: string): Promise<QueuedMessageRecord | null> {
    const row = this.queued.find((queued) => queued.company_id === companyId && queued.request_key === requestKey);
    return row ? { ...row } : null;
  }

  async insertQueued(input: QueuedInsert): Promise<{ queued: QueuedMessageRecord; created: boolean }> {
    if (input.request_key !== null) {
      const existing = this.queued.find(
        (queued) => queued.company_id === input.company_id && queued.request_key === input.request_key,
      );
      if (existing) return { queued: { ...existing }, created: false };
    }
    const row: QueuedMessageRecord = {
      id: input.id ?? this.nextId('queued'),
      company_id: input.company_id,
      chat_id: input.chat_id,
      text: input.text,
      page_ref: input.page_ref,
      request_key: input.request_key,
      created_at: input.created_at,
      consumed_at: null,
      turn_id: null,
    };
    this.queued.push(row);
    return { queued: { ...row }, created: true };
  }

  async markQueuedConsumed(
    queuedId: string,
    companyId: string,
    turnId: string,
    at: string,
  ): Promise<QueuedMessageRecord | null> {
    const row = this.queued.find((queued) => queued.id === queuedId && queued.company_id === companyId);
    if (!row) return null;
    if (row.consumed_at === null) {
      row.consumed_at = at;
      row.turn_id = turnId;
    }
    return { ...row };
  }

  async listMarks(chatId: string, companyId: string, userId?: string): Promise<AnswerMarkRecord[]> {
    const turnIds = new Set(
      this.turns.filter((turn) => turn.chat_id === chatId && turn.company_id === companyId).map((turn) => turn.id),
    );
    return this.marks
      .filter(
        (mark) =>
          mark.company_id === companyId &&
          turnIds.has(mark.turn_id) &&
          (userId === undefined || mark.user_id === userId),
      )
      .map((mark) => ({ ...mark }));
  }

  async upsertMark(input: MarkInput): Promise<AnswerMarkRecord> {
    const existing = this.marks.find(
      (mark) =>
        mark.company_id === input.company_id &&
        mark.turn_id === input.turn_id &&
        mark.user_id === input.user_id,
    );
    if (existing) {
      existing.mark = input.mark;
      return { ...existing };
    }
    const row: AnswerMarkRecord = {
      id: this.nextId('mark'),
      company_id: input.company_id,
      turn_id: input.turn_id,
      user_id: input.user_id,
      mark: input.mark,
      created_at: input.created_at,
    };
    this.marks.push(row);
    return { ...row };
  }
}

export function createInMemoryThreadStore(): InMemoryThreadStore {
  return new InMemoryThreadStore();
}

// ---------------------------------------------------------------------------
// Database store (session-bound client, row rules in force)
// ---------------------------------------------------------------------------

type DbRow = Record<string, unknown>;

function mapChatRow(row: DbRow): ChatRecord {
  return {
    id: String(row.id),
    company_id: String(row.company_id),
    title: typeof row.title === 'string' ? row.title : '',
    state: row.state === 'working' || row.state === 'waiting' ? row.state : 'idle',
    last_activity_at: typeof row.last_activity_at === 'string' ? row.last_activity_at : utcSeconds(new Date()),
    hidden: Boolean(row.hidden),
    created_at: typeof row.created_at === 'string' ? row.created_at : utcSeconds(new Date()),
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : utcSeconds(new Date()),
  };
}

function mapTurnRow(row: DbRow): TurnRecord {
  return {
    id: String(row.id),
    company_id: String(row.company_id),
    chat_id: String(row.chat_id),
    seq: Number(row.seq),
    role: row.role === 'agent' ? 'agent' : 'owner',
    text: typeof row.text === 'string' ? row.text : '',
    page_ref: typeof row.page_ref === 'string' ? row.page_ref : null,
    request_key: typeof row.request_key === 'string' ? row.request_key : null,
    edited_from_id: typeof row.edited_from_id === 'string' ? row.edited_from_id : null,
    origin_tag: typeof row.origin_tag === 'string' ? row.origin_tag : '',
    created_at: typeof row.created_at === 'string' ? row.created_at : utcSeconds(new Date()),
  };
}

function mapQueuedRow(row: DbRow): QueuedMessageRecord {
  return {
    id: String(row.id),
    company_id: String(row.company_id),
    chat_id: String(row.chat_id),
    text: typeof row.text === 'string' ? row.text : '',
    page_ref: typeof row.page_ref === 'string' ? row.page_ref : null,
    request_key: typeof row.request_key === 'string' ? row.request_key : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : utcSeconds(new Date()),
    consumed_at: typeof row.consumed_at === 'string' ? row.consumed_at : null,
    turn_id: typeof row.turn_id === 'string' ? row.turn_id : null,
  };
}

function mapMarkRow(row: DbRow): AnswerMarkRecord {
  return {
    id: String(row.id),
    company_id: String(row.company_id),
    turn_id: String(row.turn_id),
    user_id: String(row.user_id),
    mark: row.mark === 'down' ? 'down' : 'up',
    created_at: typeof row.created_at === 'string' ? row.created_at : utcSeconds(new Date()),
  };
}

function mapLinkRow(row: DbRow): ChatLinkRecord {
  return {
    company_id: String(row.company_id),
    chat_id: String(row.chat_id),
    run_id: String(row.run_id),
    linked_at: typeof row.linked_at === 'string' ? row.linked_at : utcSeconds(new Date()),
  };
}

function clientOf(client: SupabaseClient): { from(table: string): any } {
  const candidate = client as unknown as { from?: unknown } | null;
  if (!candidate || typeof candidate.from !== 'function') {
    throw new ThreadRefusal('database_unavailable', 'Chat storage is not available right now.', 503);
  }
  return candidate as { from(table: string): any };
}

function dbError(message: string): ThreadRefusal {
  return new ThreadRefusal('database_error', `Chat request was refused: ${message}`, 500);
}

function errorCode(error: unknown): string | null {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return null;
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return 'refused';
}

export class SupabaseThreadStore implements ThreadStore {
  private readonly client: { from(table: string): any };

  constructor(client: SupabaseClient) {
    this.client = clientOf(client);
  }

  async getChat(chatId: string, companyId: string): Promise<ChatRecord | null> {
    const { data, error } = await this.client
      .from('chats')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', chatId)
      .maybeSingle();
    if (error) throw dbError(errorMessage(error));
    if (!data || data.company_id !== companyId) return null;
    return mapChatRow(data as DbRow);
  }

  async listChats(companyId: string): Promise<ChatRecord[]> {
    const { data, error } = await this.client
      .from('chats')
      .select('*')
      .eq('company_id', companyId)
      .order('last_activity_at', { ascending: false });
    if (error) throw dbError(errorMessage(error));
    return ((data ?? []) as DbRow[]).filter((row) => row.company_id === companyId).map(mapChatRow);
  }

  async createChat(input: ChatCreateInput): Promise<ChatRecord> {
    const at = utcSeconds(new Date());
    const row: DbRow = {
      company_id: input.company_id,
      title: input.title,
      state: input.state ?? 'idle',
      last_activity_at: input.last_activity_at ?? input.created_at ?? at,
      hidden: input.hidden ?? false,
      created_at: input.created_at ?? at,
      updated_at: input.updated_at ?? input.created_at ?? at,
    };
    if (input.id) row.id = input.id;
    const { data, error } = await this.client.from('chats').insert(row).select('*').single();
    if (!error) {
      if (data.company_id !== input.company_id) throw dbError('chat belongs to another company');
      return mapChatRow(data as DbRow);
    }
    if (errorCode(error) === '23505' && input.id) {
      const existing = await this.getChat(input.id, input.company_id);
      if (existing) return existing;
    }
    throw dbError(errorMessage(error));
  }

  async updateChat(chatId: string, companyId: string, patch: ChatUpdate): Promise<ChatRecord | null> {
    const values: DbRow = { updated_at: patch.updated_at ?? utcSeconds(new Date()) };
    for (const key of ['title', 'state', 'hidden', 'last_activity_at'] as const) {
      if (patch[key] !== undefined) values[key] = patch[key];
    }
    const { data, error } = await this.client
      .from('chats')
      .update(values)
      .eq('company_id', companyId)
      .eq('id', chatId)
      .select('*')
      .maybeSingle();
    if (error) throw dbError(errorMessage(error));
    if (!data) return null;
    if (data.company_id !== companyId) throw dbError('chat belongs to another company');
    return mapChatRow(data as DbRow);
  }

  async deleteChat(chatId: string, companyId: string): Promise<void> {
    const { error } = await this.client.from('chats').delete().eq('company_id', companyId).eq('id', chatId);
    if (error) throw dbError(errorMessage(error));
  }

  async listTurns(chatId: string, companyId: string): Promise<TurnRecord[]> {
    const { data, error } = await this.client
      .from('turns')
      .select('*')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('seq', { ascending: true });
    if (error) throw dbError(errorMessage(error));
    return ((data ?? []) as DbRow[]).filter((row) => row.company_id === companyId).map(mapTurnRow);
  }

  async getTurn(turnId: string, companyId: string): Promise<TurnRecord | null> {
    const { data, error } = await this.client
      .from('turns')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', turnId)
      .maybeSingle();
    if (error) throw dbError(errorMessage(error));
    if (!data || data.company_id !== companyId) return null;
    return mapTurnRow(data as DbRow);
  }

  async findTurnByRequestKey(companyId: string, requestKey: string): Promise<TurnRecord | null> {
    const { data, error } = await this.client
      .from('turns')
      .select('*')
      .eq('company_id', companyId)
      .eq('request_key', requestKey)
      .maybeSingle();
    if (error) throw dbError(errorMessage(error));
    if (!data || data.company_id !== companyId) return null;
    return mapTurnRow(data as DbRow);
  }

  async insertTurn(input: TurnInsert): Promise<{ turn: TurnRecord; created: boolean }> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (input.request_key !== null) {
        const existing = await this.findTurnByRequestKey(input.company_id, input.request_key);
        if (existing) return { turn: existing, created: false };
      }
      const last = await this.client
        .from('turns')
        .select('seq')
        .eq('company_id', input.company_id)
        .eq('chat_id', input.chat_id)
        .order('seq', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (last.error) throw dbError(errorMessage(last.error));
      const nextSeq = (last.data ? Number(last.data.seq) : 0) + 1;
      const row: DbRow = {
        company_id: input.company_id,
        chat_id: input.chat_id,
        seq: nextSeq,
        role: input.role,
        text: input.text,
        page_ref: input.page_ref,
        request_key: input.request_key,
        edited_from_id: input.edited_from_id,
        origin_tag: input.origin_tag,
        created_at: input.created_at,
      };
      if (input.id) row.id = input.id;
      const { data, error } = await this.client.from('turns').insert(row).select('*').single();
      if (!error) {
        if (data.company_id !== input.company_id) throw dbError('turn belongs to another company');
        return { turn: mapTurnRow(data as DbRow), created: true };
      }
      if (errorCode(error) === '23505') {
        if (input.request_key !== null) {
          const existing = await this.findTurnByRequestKey(input.company_id, input.request_key);
          if (existing) return { turn: existing, created: false };
        }
        continue;
      }
      throw dbError(errorMessage(error));
    }
    throw new ThreadRefusal('sequence_conflict', 'The turn could not be saved in order.', 409);
  }

  async listLinks(chatId: string, companyId: string): Promise<ChatLinkRecord[]> {
    const { data, error } = await this.client
      .from('chat_campaign_links')
      .select('*')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('linked_at', { ascending: true });
    if (error) throw dbError(errorMessage(error));
    return ((data ?? []) as DbRow[]).filter((row) => row.company_id === companyId).map(mapLinkRow);
  }

  async addLink(chatId: string, companyId: string, runId: string, at: string): Promise<void> {
    const { error } = await this.client.from('chat_campaign_links').insert({
      company_id: companyId,
      chat_id: chatId,
      run_id: runId,
      linked_at: at,
    });
    if (error && errorCode(error) !== '23505') throw dbError(errorMessage(error));
  }

  async listQueued(chatId: string, companyId: string): Promise<QueuedMessageRecord[]> {
    const { data, error } = await this.client
      .from('queued_messages')
      .select('*')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });
    if (error) throw dbError(errorMessage(error));
    return ((data ?? []) as DbRow[]).filter((row) => row.company_id === companyId).map(mapQueuedRow);
  }

  async findQueuedByRequestKey(companyId: string, requestKey: string): Promise<QueuedMessageRecord | null> {
    const { data, error } = await this.client
      .from('queued_messages')
      .select('*')
      .eq('company_id', companyId)
      .eq('request_key', requestKey)
      .maybeSingle();
    if (error) throw dbError(errorMessage(error));
    if (!data || data.company_id !== companyId) return null;
    return mapQueuedRow(data as DbRow);
  }

  async insertQueued(input: QueuedInsert): Promise<{ queued: QueuedMessageRecord; created: boolean }> {
    if (input.request_key !== null) {
      const existing = await this.findQueuedByRequestKey(input.company_id, input.request_key);
      if (existing) return { queued: existing, created: false };
    }
    const row: DbRow = {
      company_id: input.company_id,
      chat_id: input.chat_id,
      text: input.text,
      page_ref: input.page_ref,
      request_key: input.request_key,
      created_at: input.created_at,
    };
    if (input.id) row.id = input.id;
    const { data, error } = await this.client.from('queued_messages').insert(row).select('*').single();
    if (!error) {
      if (data.company_id !== input.company_id) throw dbError('queued message belongs to another company');
      return { queued: mapQueuedRow(data as DbRow), created: true };
    }
    if (errorCode(error) === '23505' && input.request_key !== null) {
      const existing = await this.findQueuedByRequestKey(input.company_id, input.request_key);
      if (existing) return { queued: existing, created: false };
    }
    throw dbError(errorMessage(error));
  }

  async markQueuedConsumed(
    queuedId: string,
    companyId: string,
    turnId: string,
    at: string,
  ): Promise<QueuedMessageRecord | null> {
    const { data, error } = await this.client
      .from('queued_messages')
      .update({ consumed_at: at, turn_id: turnId })
      .eq('company_id', companyId)
      .eq('id', queuedId)
      .is('consumed_at', null)
      .select('*')
      .maybeSingle();
    if (error) throw dbError(errorMessage(error));
    if (data) return mapQueuedRow(data as DbRow);
    const again = await this.client
      .from('queued_messages')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', queuedId)
      .maybeSingle();
    if (again.error) throw dbError(errorMessage(again.error));
    return again.data ? mapQueuedRow(again.data as DbRow) : null;
  }

  async listMarks(chatId: string, companyId: string, userId?: string): Promise<AnswerMarkRecord[]> {
    const turns = await this.client
      .from('turns')
      .select('id')
      .eq('company_id', companyId)
      .eq('chat_id', chatId);
    if (turns.error) throw dbError(errorMessage(turns.error));
    const ids = ((turns.data ?? []) as DbRow[]).map((row) => String(row.id));
    if (ids.length === 0) return [];
    let request = this.client
      .from('answer_marks')
      .select('*')
      .eq('company_id', companyId)
      .in('turn_id', ids);
    if (userId !== undefined) request = request.eq('user_id', userId);
    const { data, error } = await request;
    if (error) throw dbError(errorMessage(error));
    return ((data ?? []) as DbRow[]).filter((row) => row.company_id === companyId).map(mapMarkRow);
  }

  async upsertMark(input: MarkInput): Promise<AnswerMarkRecord> {
    const existing = await this.client
      .from('answer_marks')
      .select('*')
      .eq('company_id', input.company_id)
      .eq('turn_id', input.turn_id)
      .eq('user_id', input.user_id)
      .maybeSingle();
    if (existing.error) throw dbError(errorMessage(existing.error));
    if (existing.data) {
      const { data, error } = await this.client
        .from('answer_marks')
        .update({ mark: input.mark })
        .eq('company_id', input.company_id)
        .eq('id', existing.data.id)
        .select('*')
        .single();
      if (error) throw dbError(errorMessage(error));
      return mapMarkRow(data as DbRow);
    }
    const { data, error } = await this.client
      .from('answer_marks')
      .insert({
        company_id: input.company_id,
        turn_id: input.turn_id,
        user_id: input.user_id,
        mark: input.mark,
        created_at: input.created_at,
      })
      .select('*')
      .single();
    if (!error) return mapMarkRow(data as DbRow);
    if (errorCode(error) === '23505') {
      const raced = await this.client
        .from('answer_marks')
        .select('*')
        .eq('company_id', input.company_id)
        .eq('turn_id', input.turn_id)
        .eq('user_id', input.user_id)
        .maybeSingle();
      if (raced.error) throw dbError(errorMessage(raced.error));
      if (raced.data) {
        const updated = await this.client
          .from('answer_marks')
          .update({ mark: input.mark })
          .eq('company_id', input.company_id)
          .eq('id', raced.data.id)
          .select('*')
          .single();
        if (updated.error) throw dbError(errorMessage(updated.error));
        return mapMarkRow(updated.data as DbRow);
      }
    }
    throw dbError(errorMessage(error));
  }
}

export function createSupabaseThreadStore(client: SupabaseClient): SupabaseThreadStore {
  return new SupabaseThreadStore(client);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type StoredEngineEvent = { seq: number; event: Record<string, unknown> };

// The same stored events read as the events route (components/steps/events-server.ts):
// one company's rows from the engine's events table, in stored order.
async function readEngineEvents(client: SupabaseClient, companyId: string): Promise<StoredEngineEvent[]> {
  const { data: stored, error } = await readAllRows((from, to) =>
    client
      .schema(ENGINE_SCHEMA).from('events')
      .select('*')
      .eq('client_id', companyId)
      .order('seq', { ascending: true })
      .range(from, to),
  );
  if (error) throw new Error('events could not be read');
  const rows: StoredEngineEvent[] = [];
  for (const raw of stored) {
    if (!isRecord(raw)) throw new Error('event row is malformed');
    const rowCompany = typeof raw.client_id === 'string' ? raw.client_id : raw.company_id;
    if (rowCompany !== companyId) throw new Error('event belongs to another company');
    const seq = Number(raw.seq);
    if (!Number.isFinite(seq)) throw new Error('event row has no stored order');
    let event: Record<string, unknown>;
    const bodyText =
      typeof raw.text === 'string' ? raw.text : typeof raw.payload_json === 'string' ? raw.payload_json : null;
    if (bodyText !== null) {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isRecord(parsed)) throw new Error('event row is malformed');
      event = { ...parsed };
    } else if (isRecord(raw.payload)) {
      event = { ...raw.payload };
    } else {
      throw new Error('event row has no event body');
    }
    if (typeof event.event_id !== 'string' && typeof raw.event_id === 'string') event.event_id = raw.event_id;
    if (typeof event.run_id !== 'string' && typeof raw.run_id === 'string') event.run_id = raw.run_id;
    if (typeof event.event_type !== 'string') {
      if (raw.kind === 'step_event') event.event_type = 'step';
      else if (raw.kind === 'card_event') event.event_type = 'card';
    }
    rows.push({ seq, event: liftChatEvent(event) });
  }
  return rows.sort((a, b) => a.seq - b.seq);
}

function eventRunId(event: Record<string, unknown>): string | null {
  return typeof event.run_id === 'string' && ID_PATTERN.test(event.run_id) ? event.run_id : null;
}

// The campaigns a chat is linked to: its stored links plus any campaign whose
// event carries this chat's origin tag (the events route links those too).
function linkedRunsFor(rows: readonly StoredEngineEvent[], chatId: string, linked: readonly string[]): Set<string> {
  const originTag = originTagForChat(chatId);
  const runs = new Set<string>();
  for (const runId of linked) if (ID_PATTERN.test(runId)) runs.add(runId);
  for (const { event } of rows) {
    if (eventOriginRef(event) !== originTag) continue;
    const runId = eventRunId(event);
    if (runId !== null) runs.add(runId);
  }
  return runs;
}

// The engine's own events and records never name a chat turn (its contract allows
// no extra field), so what it made belongs to the owner turn it was made during.
// Engine times are whole seconds, so a turn counts from the start of its second.
export function turnIdAt(turns: readonly TurnRecord[], at: unknown): string | null {
  const ms = typeof at === 'string' ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  let found: TurnRecord | null = null;
  for (const turn of turns) {
    if (turn.role !== 'owner' || Math.floor(Date.parse(turn.created_at) / 1000) * 1000 > ms) continue;
    if (found === null || turn.seq > found.seq) found = turn;
  }
  return found?.id ?? null;
}

function isEngineCard(event: Record<string, unknown>): boolean {
  return event.event_type === 'card' && typeof event.turn_id !== 'string';
}

function enginePageOf(event: Record<string, unknown>): { page: string; revision: number } | null {
  const record = event.event_type === 'card' && isRecord(event.record) ? event.record : null;
  if (record?.kind !== 'page' || typeof record.id !== 'string' || typeof record.revision !== 'number') return null;
  return { page: record.id, revision: record.revision };
}

// Reading a page's block map makes the engine store a page card for the viewed revision, though nothing was made.
function isBlockMapRead(event: Record<string, unknown>): boolean {
  return (
    event.event_type === 'card' &&
    event.card_kind === 'page' &&
    typeof event.title === 'string' &&
    event.title.startsWith('Block map of page ')
  );
}

const SCREEN_READ_KINDS: unknown[] = [
  'block_map', 'history_list', 'versions_list', 'map', 'tile_data', 'tile_request', 'quiz_steps',
];

// A card the engine stored because a screen outside any chat read something.
function isScreenRead(event: Record<string, unknown>): boolean {
  if (isBlockMapRead(event)) return true;
  return (
    event.event_type === 'card' &&
    SCREEN_READ_KINDS.includes(event.card_kind) &&
    isRecord(event.origin) &&
    event.origin.door === 'app' &&
    eventOriginRef(event) === null
  );
}

// The look of a stored revision in the words lib/cards.ts reads.
const PAGE_CARD_STATES: Record<string, string> = { live: 'live', waiting_on_owner: 'waiting_for_yes' };

// The engine's page and quiz cards name their stored record; the card on screen
// needs that record's name, layout and look. Its audience card also needs to know
// whether the owner has confirmed the set since.
async function withRecordPayloads(
  client: SupabaseClient,
  companyId: string,
  events: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const recordOf = (event: Record<string, unknown>): { kind: string; id: string; revision: unknown } | null => {
    if (event.payload !== undefined) return null;
    const page = event.card_kind === 'page' ? enginePageOf(event) : null;
    if (page) return { kind: 'page_revision', id: page.page, revision: page.revision };
    if (event.card_kind === 'audience_plan' && isRecord(event.record) && typeof event.record.id === 'string') {
      return { kind: 'audience_set', id: event.record.id, revision: event.record.revision };
    }
    const record = event.card_kind === 'quiz' && isRecord(event.record) ? event.record : null;
    if (record?.kind !== 'quiz' || typeof record.id !== 'string') return null;
    return { kind: 'quiz', id: record.id, revision: record.revision ?? 'newest' };
  };
  const ids = new Set<string>();
  for (const event of events) {
    const record = recordOf(event);
    if (record) ids.add(record.id);
  }
  if (ids.size === 0) return events;
  const { data, error } = await client
    .schema(ENGINE_SCHEMA).from('records')
    .select('client_id, kind, record_id, revision, text')
    .eq('client_id', companyId)
    .in('kind', ['page_revision', 'quiz', 'audience_set'])
    .in('record_id', [...ids])
    .order('revision', { ascending: true });
  if (error) throw new Error('page, quiz and audience records could not be read');
  const bodies = new Map<string, Record<string, unknown>>();
  const confirmedAt = new Map<string, number>();
  for (const row of Array.isArray(data) ? data : []) {
    if (row.client_id !== companyId) throw new Error('page, quiz or audience record belongs to another company');
    const envelope: unknown = JSON.parse(row.text);
    if (!isRecord(envelope) || !isRecord(envelope.body)) continue;
    bodies.set(`${row.kind}|${row.record_id}|${row.revision}`, envelope.body);
    bodies.set(`${row.kind}|${row.record_id}|newest`, envelope.body);
    if (row.kind === 'audience_set' && envelope.body.status === 'confirmed') confirmedAt.set(row.record_id, Number(row.revision));
  }
  return events.map((event) => {
    const record = recordOf(event);
    if (!record) return event;
    if (record.kind === 'audience_set') {
      if (!isRecord(event.content)) return event;
      return { ...event, payload: { ...event.content, confirmed: (confirmedAt.get(record.id) ?? 0) >= Number(record.revision ?? 1) } };
    }
    const body = bodies.get(`${record.kind}|${record.id}|${record.revision}`) ?? {};
    const isQuiz = record.kind === 'quiz';
    const holder = isQuiz && isRecord(body.design) ? body.design : body;
    const design = isRecord(holder.design_record) ? holder.design_record : {};
    return {
      ...event,
      payload: {
        ...(isQuiz
          ? { quiz_id: record.id, quiz_name: body.title ?? event.title }
          : {
              page_id: record.id,
              page_name: event.title,
              campaign_run_id: event.run_id,
              picture_ref: pagePictureRef(record.id, record.revision, body.pictures, 'phone'),
              narrow_picture_ref: pagePictureRef(record.id, record.revision, body.pictures, 'phone'),
              wide_picture_ref: pagePictureRef(record.id, record.revision, body.pictures, 'desktop'),
            }),
        state: PAGE_CARD_STATES[String(event.state)] ?? 'draft',
        layout_name: design.layout ?? null,
        art_direction: design.direction ?? null,
        look: lookOf(body.look_receipt),
      },
    };
  });
}

function makeSupabaseThreadEventSource(client: SupabaseClient, store: ThreadStore): ThreadEventSource {
  return {
    async listEvents(companyId: string, chatId: string, afterEventId?: string | null): Promise<unknown[]> {
      const rows = await readEngineEvents(client, companyId);
      const links = await store.listLinks(chatId, companyId);
      const linkedRuns = linkedRunsFor(
        rows,
        chatId,
        links.map((link) => link.run_id),
      );
      const originTag = originTagForChat(chatId);
      const seqById = new Map<string, number>();
      for (const { seq, event } of rows) {
        if (typeof event.event_id === 'string' && !seqById.has(event.event_id)) seqById.set(event.event_id, seq);
      }
      const anchorSeq = afterEventId ? seqById.get(afterEventId) : undefined;
      const events: Record<string, unknown>[] = [];
      for (const { seq, event } of rows) {
        if (anchorSeq !== undefined && seq <= anchorSeq) continue;
        if (isScreenRead(event)) continue;
        const originRef = eventOriginRef(event);
        if (originRef !== null && originRef !== originTag) continue;
        const eventChat = typeof event.chat_id === 'string' && event.chat_id.length > 0 ? event.chat_id : null;
        if (eventChat !== null) {
          // A message or question the agent stored for this chat, even before a campaign is linked.
          if (eventChat === chatId) events.push(event);
          continue;
        }
        const runId = eventRunId(event);
        if ((runId !== null && linkedRuns.has(runId)) || originRef === originTag) events.push(event);
      }
      if (events.some(isEngineCard)) {
        const turns = await store.listTurns(chatId, companyId);
        events.forEach((event, index) => {
          if (isEngineCard(event)) events[index] = { ...event, turn_id: turnIdAt(turns, event.occurred_at) };
        });
      }
      return withRecordPayloads(client, companyId, events);
    },
  };
}

type RevisionEvent = {
  runId: string;
  revision: number;
  page: string | null;
  turnId: string;
  createdAt: string | null;
  description: string | null;
};

// Step events the engine stored for page revisions: result_ref "revision_<n>"
// (or a numeric revision) with the turn that made them.
function revisionEventsFromRows(rows: readonly StoredEngineEvent[]): RevisionEvent[] {
  const out: RevisionEvent[] = [];
  for (const { event } of rows) {
    const eventType =
      typeof event.event_type === 'string' ? event.event_type : typeof event.kind === 'string' ? event.kind : '';
    if (eventType !== 'step') continue;
    const runId = eventRunId(event);
    const turn = idSchema.safeParse(event.turn_id);
    if (runId === null || !turn.success) continue;
    let revision: number | null = null;
    if (typeof event.revision === 'number' && Number.isInteger(event.revision) && event.revision >= 1) {
      revision = event.revision;
    } else if (typeof event.result_ref === 'string') {
      const matched = /^revision_(\d+)$/.exec(event.result_ref);
      if (matched) revision = Number(matched[1]);
    }
    if (revision === null) continue;
    let page: string | null = null;
    for (const raw of [event.page, event.page_id, event.record_id, isRecord(event.record) ? event.record.id : null]) {
      if (typeof raw === 'string' && idSchema.safeParse(raw).success) {
        page = raw;
        break;
      }
    }
    const createdAt =
      typeof event.occurred_at === 'string'
        ? event.occurred_at
        : typeof event.created_at === 'string'
          ? event.created_at
          : null;
    const rawDescription =
      typeof event.description === 'string'
        ? event.description
        : typeof event.line === 'string'
          ? event.line
          : typeof event.text === 'string'
            ? event.text
            : null;
    const description = rawDescription !== null ? rawDescription.replace(/^\d+:\s*/, '') : null;
    out.push({
      runId,
      revision,
      page,
      turnId: turn.data,
      createdAt,
      description: description && description.trim().length > 0 ? description : null,
    });
  }
  return out;
}

function makeSupabaseRevisionSource(client: SupabaseClient, store: ThreadStore): RevisionSource {
  return {
    async listRevisions(companyId: string, chatId: string): Promise<unknown[]> {
      const rows = await readEngineEvents(client, companyId);
      const links = await store.listLinks(chatId, companyId);
      const linkedRuns = linkedRunsFor(
        rows,
        chatId,
        links.map((link) => link.run_id),
      );
      if (linkedRuns.size === 0) return [];
      const { data, error } = await client
        .schema(ENGINE_SCHEMA).from('records')
        .select('*')
        .eq('client_id', companyId)
        .in('kind', ['page_revision', 'page_history'])
        .in('run_id', [...linkedRuns])
        .order('seq', { ascending: true });
      if (error) throw new Error('page revisions could not be read');
      // When and why a revision was made: the engine's page_history note, else its page card.
      const madeBy = new Map<string, { at: unknown; description: unknown; change_kind?: unknown }>();
      const otherChats = new Set<string>();
      const originTag = originTagForChat(chatId);
      for (const { event } of rows) {
        const made = enginePageOf(event);
        if (!made || isBlockMapRead(event)) continue;
        const key = `${made.page}|${made.revision}`;
        const originRef = eventOriginRef(event);
        if (originRef !== null && originRef !== originTag) otherChats.add(key);
        const lines = isRecord(event.content) && Array.isArray(event.content.lines) ? event.content.lines : [];
        // Later cards of a revision (a check, a publish) are not when it was made.
        if (!madeBy.has(key)) madeBy.set(key, { at: event.occurred_at, description: lines[0] ?? event.title });
      }
      const turns = await store.listTurns(chatId, companyId);
      const revisions = revisionEventsFromRows(rows);
      const eventsByRunRevision = new Map<string, RevisionEvent[]>();
      for (const revision of revisions) {
        const key = `${revision.runId}|${revision.revision}`;
        const list = eventsByRunRevision.get(key) ?? [];
        list.push(revision);
        eventsByRunRevision.set(key, list);
      }
      const byKey = new Map<string, TurnRevisionRecord>();
      const add = (record: TurnRevisionRecord): void => {
        const key = `${record.page}|${record.revision}`;
        if (!byKey.has(key)) byKey.set(key, record);
      };
      const recordRows: unknown[] = Array.isArray(data) ? data : [];
      for (const raw of recordRows) {
        if (!isRecord(raw) || raw.client_id !== companyId || raw.kind !== 'page_history') continue;
        const note: unknown = JSON.parse(String(raw.text));
        if (!isRecord(note) || !isRecord(note.body)) throw new Error('page history row is malformed');
        const page = String(raw.record_id).replace(/:r\d+$/, '');
        madeBy.set(`${page}|${note.body.revision}`, note.body as { at: unknown; description: unknown; change_kind?: unknown });
      }
      for (const raw of recordRows) {
        if (!isRecord(raw)) throw new Error('page revision row is malformed');
        if (raw.client_id !== companyId) throw new Error('page revision belongs to another company');
        if (raw.kind === 'page_history') continue;
        let envelope: Record<string, unknown> = {};
        if (typeof raw.text === 'string') {
          const parsed: unknown = JSON.parse(raw.text);
          if (!isRecord(parsed)) throw new Error('page revision row is malformed');
          envelope = parsed;
        }
        const recordId =
          typeof envelope.record_id === 'string'
            ? envelope.record_id
            : typeof raw.record_id === 'string'
              ? raw.record_id
              : null;
        const page = recordId !== null && idSchema.safeParse(recordId).success ? recordId : null;
        const revision = typeof envelope.revision === 'number' ? envelope.revision : Number(raw.revision);
        const runId = typeof raw.run_id === 'string' ? raw.run_id : typeof envelope.run_id === 'string' ? envelope.run_id : null;
        if (page === null || !Number.isInteger(revision) || revision < 1 || runId === null || !linkedRuns.has(runId)) {
          continue;
        }
        if (otherChats.has(`${page}|${revision}`)) continue;
        const made = madeBy.get(`${page}|${revision}`);
        const body = isRecord(envelope.body) ? envelope.body : envelope;
        const candidates = eventsByRunRevision.get(`${runId}|${revision}`) ?? [];
        const matched =
          candidates.find((candidate) => candidate.page === page) ??
          (candidates.length === 1 ? candidates[0] : null);
        const turn = idSchema.safeParse(
          body.turn_id ?? envelope.turn_id ?? matched?.turnId ?? turnIdAt(turns, made?.at),
        );
        if (!turn.success) continue;
        const rawDescription =
          typeof body.description === 'string'
            ? body.description
            : typeof envelope.description === 'string'
              ? envelope.description
              : (matched?.description ?? (typeof made?.description === 'string' ? made.description : null));
        const rawTime = [body.created_at, body.at, envelope.created_at, envelope.at, matched?.createdAt, made?.at].find(
          (value) => typeof value === 'string',
        );
        add({
          page,
          revision,
          description:
            rawDescription !== null && rawDescription.trim().length > 0 ? rawDescription : `Revision ${revision}`,
          turn_id: turn.data,
          created_at: typeof rawTime === 'string' ? rawTime : '',
          ...(typeof made?.change_kind === 'string' ? { change_kind: made.change_kind } : {}),
        });
      }
      for (const revision of revisions) {
        if (revision.page === null || !linkedRuns.has(revision.runId)) continue;
        add({
          page: revision.page,
          revision: revision.revision,
          description: revision.description ?? `Revision ${revision.revision}`,
          turn_id: revision.turnId,
          created_at: revision.createdAt ?? '',
        });
      }
      return [...byKey.values()];
    },
  };
}

function makeSupabaseCampaignSource(client: SupabaseClient): CampaignSource {
  return {
    async workingModeForRun(companyId: string, runId: string): Promise<unknown> {
      const { data, error } = await client
        .schema(ENGINE_SCHEMA).from('records')
        .select('client_id, text')
        .eq('client_id', companyId)
        .eq('kind', 'campaign')
        .eq('record_id', runId)
        .order('revision', { ascending: false })
        .limit(1);
      if (error) throw new Error('campaign could not be read');
      const row = Array.isArray(data) ? data[0] : data;
      if (!isRecord(row) || typeof row.text !== 'string') return null;
      if (row.client_id !== companyId) throw new Error('campaign belongs to another company');
      const parsed: unknown = JSON.parse(row.text);
      if (!isRecord(parsed)) return null;
      if (typeof parsed.client_id === 'string' && parsed.client_id !== companyId) {
        throw new Error('campaign belongs to another company');
      }
      return parsed.working_mode ?? null;
    },
  };
}

// Production wiring for the message route: one client bound to the signed-in
// session, so the company's row rules stay in force for turns and jobs alike.
// Engine events and records are read like the events and doors routes: with the
// server key when configured, otherwise with the session-bound client.
export function createSessionThreadDeps(input: {
  url: string;
  publicKey: string;
  token: string;
  now?: () => Date;
  client?: SupabaseClient;
  engineClient?: SupabaseClient;
}): ThreadDeps {
  const client =
    input.client ??
    createClient(input.url, input.publicKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${input.token}` } },
    });
  const admin = input.engineClient ? null : readSupabaseAdminEnv();
  const engineClient: SupabaseClient =
    input.engineClient ??
    (admin && admin.url === input.url ? createSupabaseAdminClient(admin.url, admin.key) : client);
  const store = createSupabaseThreadStore(client);
  return {
    store,
    jobs: createSupabaseJobStore({ client }),
    now: input.now ?? (() => new Date()),
    events: makeSupabaseThreadEventSource(engineClient, store),
    revisions: makeSupabaseRevisionSource(engineClient, store),
    campaigns: makeSupabaseCampaignSource(engineClient),
  };
}

// ---------------------------------------------------------------------------
// Contract views and small helpers
// ---------------------------------------------------------------------------

export function toChatContract(chat: ChatRecord, links: readonly ChatLinkRecord[]): Chat {
  const title = oneLine(chat.title, 200) || 'New chat';
  const runIds: string[] = [];
  for (const link of links) {
    const parsed = idSchema.safeParse(link.run_id);
    if (parsed.success && !runIds.includes(parsed.data)) runIds.push(parsed.data);
  }
  return chatSchema.parse({
    chat_id: chat.id,
    company_id: chat.company_id,
    title,
    state: chat.state,
    last_activity_at: contractTime(chat.last_activity_at),
    hidden: chat.hidden,
    campaign_run_ids: runIds,
    created_at: contractTime(chat.created_at),
  });
}

export function toTurnContract(turn: TurnRecord): Turn {
  return turnSchema.parse({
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
    created_at: contractTime(turn.created_at),
  });
}

function queuedView(row: QueuedMessageRecord): QueuedMessageView {
  return {
    queued_id: row.id,
    chat_id: row.chat_id,
    text: row.text,
    page_ref: row.page_ref,
    request_key: row.request_key,
    created_at: contractTime(row.created_at),
  };
}

async function requireChat(deps: ThreadDeps, companyId: string, chatId: string): Promise<ChatRecord> {
  const chat = await deps.store.getChat(chatId, companyId);
  if (!chat) throw new ThreadRefusal('chat_not_found', 'That chat is not in this company.', 404);
  return chat;
}

async function requireTurn(
  deps: ThreadDeps,
  companyId: string,
  chatId: string,
  turnId: string,
): Promise<TurnRecord> {
  const turn = await deps.store.getTurn(turnId, companyId);
  if (!turn) throw new ThreadRefusal('turn_not_found', 'That turn is not in this company.', 404);
  if (turn.chat_id !== chatId) throw new ThreadRefusal('turn_not_found', 'That turn is not in this chat.', 404);
  return turn;
}

async function chatJobs(deps: ThreadDeps, companyId: string, chatId: string): Promise<JobRow[]> {
  const rows = await deps.jobs.listJobs({ company_id: companyId, kind: 'turn' });
  return rows
    .filter((job) => job.chat_id === chatId)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

// The chat's heavy jobs (a page build, a picture, an install), over or not, oldest first.
async function chatLongJobs(jobs: JobStore, companyId: string, chatId: string): Promise<JobRow[]> {
  const rows = await jobs.listJobs({ company_id: companyId, kind: 'heavy' });
  return rows.filter((job) => job.chat_id === chatId);
}

const notOver = (job: JobRow) => ACTIVE_JOB_STATES.includes(job.state);

export async function stopChatBuilds(jobs: JobStore, companyId: string, chatId: string, now: Date): Promise<JobRow[]> {
  const builds = (await chatLongJobs(jobs, companyId, chatId)).filter(notOver);
  await Promise.all(builds.filter((job) => !job.stop_requested).map((job) => requestJobStop(jobs, job.job_id, companyId, now)));
  return builds;
}

// What the owner reads of the chat's newest long job: most ends and waits outside the engine leave no other word in the chat.
function buildNotice(job: JobRow | undefined): string | null {
  const reason = (job?.reason ?? '').replace(/^needs you /, 'Convert & Flow needs you ');
  if (job?.state === 'failed') {
    const computer = job.payload.computer; // lib/sandbox.ts writes the command on it once the work has begun
    const began = isRecord(computer) && Boolean(computer.command_id);
    return `${began ? 'The longer job did not finish.' : 'The longer job could not be started, so nothing was done.'} ${reason}`.trim();
  }
  if (job?.state === 'waiting' || (job?.state === 'queued' && reason === DAILY_LIMIT_LINE)) return `The longer job is waiting. ${reason}`.trim();
  return null;
}

function activeTurnJob(rows: readonly JobRow[]): JobRow | null {
  const active = rows.filter(notOver);
  if (active.length === 0) return null;
  return active.find((job) => job.state === 'running' || job.state === 'waiting') ?? active[0];
}

// A turn that asked the owner a question holds nothing back: the next message is the answer.
function notAsking(rows: readonly JobRow[]): JobRow[] {
  return rows.filter((job) => job.waiting_on !== 'owner');
}

async function jobByRequestKey(deps: ThreadDeps, companyId: string, requestKey: string): Promise<JobRow | null> {
  const rows = await deps.jobs.listJobs({ company_id: companyId });
  return rows.find((job) => job.request_key === requestKey) ?? null;
}

async function contractChat(deps: ThreadDeps, chat: ChatRecord): Promise<Chat> {
  const links = await deps.store.listLinks(chat.id, chat.company_id);
  return toChatContract({ ...chat }, links);
}

async function workingModeFor(
  deps: ThreadDeps,
  companyId: string,
  runId: string | null,
): Promise<WorkingMode> {
  if (!runId || !deps.campaigns) return 'do_it_for_me';
  try {
    const parsed = workingModeSchema.safeParse(await deps.campaigns.workingModeForRun(companyId, runId));
    return parsed.success ? parsed.data : 'do_it_for_me';
  } catch {
    return 'do_it_for_me';
  }
}

// ---------------------------------------------------------------------------
// F75-A1 / A3: send, queue, promote
// ---------------------------------------------------------------------------

export type SendMessageInput = {
  chat_id?: string | null;
  text: string;
  request_key: string;
  page_ref?: string | null;
  edited_from_id?: string | null;
};

export type SendMessageResult = {
  kind: 'turn' | 'queued';
  chat: Chat;
  turn: Turn | null;
  queued: QueuedMessageView | null;
  job: JobStateContract | null;
  created: boolean;
};

async function existingTurnResult(
  deps: ThreadDeps,
  companyId: string,
  turn: TurnRecord,
  requestedChatId: string | null,
): Promise<SendMessageResult> {
  if (requestedChatId !== null && turn.chat_id !== requestedChatId) {
    throw new ThreadRefusal('request_key_used', 'That request key was already used for another chat.', 409);
  }
  const chat = await requireChat(deps, companyId, turn.chat_id);
  let job = turn.request_key ? await jobByRequestKey(deps, companyId, turn.request_key) : null;
  if (!job && turn.request_key && turn.role === 'owner') {
    // A concurrent double click may read the turn just before its job is
    // written; the unique request key makes this the same one job.
    const links = await deps.store.listLinks(chat.id, companyId);
    const firstRun = links.find((link) => idSchema.safeParse(link.run_id).success)?.run_id ?? null;
    const created = await createJob(
      deps.jobs,
      {
        company_id: companyId,
        kind: 'turn',
        request_key: turn.request_key,
        chat_id: chat.id,
        run_id: firstRun,
        payload: { turn_id: turn.id, chat_id: chat.id, origin_tag: turn.origin_tag },
      },
      clockOf(deps)(),
    );
    job = created.job;
  }
  return {
    kind: 'turn',
    chat: await contractChat(deps, chat),
    turn: toTurnContract(turn),
    queued: null,
    job: job ? toJobState(job) : null,
    created: false,
  };
}

async function existingQueuedResult(
  deps: ThreadDeps,
  companyId: string,
  queued: QueuedMessageRecord,
  requestedChatId: string | null,
): Promise<SendMessageResult> {
  if (requestedChatId !== null && queued.chat_id !== requestedChatId) {
    throw new ThreadRefusal('request_key_used', 'That request key was already used for another chat.', 409);
  }
  const chat = await requireChat(deps, companyId, queued.chat_id);
  return {
    kind: 'queued',
    chat: await contractChat(deps, chat),
    turn: null,
    queued: queuedView(queued),
    job: null,
    created: false,
  };
}

// Read the idempotent answer for a repeated request key.
export async function findExistingSend(
  deps: ThreadDeps,
  ctx: ThreadContext,
  requestKey: string,
  requestedChatId: string | null,
): Promise<SendMessageResult | null> {
  const companyId = requireId(ctx.companyId, 'company_id');
  const key = requireId(requestKey, 'request_key');
  const turn = await deps.store.findTurnByRequestKey(companyId, key);
  if (turn) return existingTurnResult(deps, companyId, turn, requestedChatId);
  const queued = await deps.store.findQueuedByRequestKey(companyId, key);
  if (queued) return existingQueuedResult(deps, companyId, queued, requestedChatId);
  return null;
}

export async function sendOwnerMessage(
  deps: ThreadDeps,
  ctx: ThreadContext,
  input: SendMessageInput,
): Promise<SendMessageResult> {
  requireWriter(ctx);
  const companyId = requireId(ctx.companyId, 'company_id');
  requireId(ctx.userId, 'user_id');
  const text = requireText(input.text);
  const requestKey = requireId(input.request_key, 'request_key');
  const pageRef = input.page_ref == null ? null : requireId(input.page_ref, 'page_ref');
  const editedFrom = input.edited_from_id == null ? null : requireId(input.edited_from_id, 'edited_from_id');
  const requestedChatId = input.chat_id == null ? null : requireId(input.chat_id, 'chat_id');
  const nowDate = clockOf(deps)();
  const at = utcSeconds(nowDate);

  // A repeated request key never makes a second chat, turn, queued message or job.
  const repeated = await findExistingSend(deps, ctx, requestKey, requestedChatId);
  if (repeated) return repeated;

  let chat: ChatRecord;
  if (requestedChatId !== null) {
    chat = await requireChat(deps, companyId, requestedChatId);
    if (editedFrom !== null) {
      const source = await deps.store.getTurn(editedFrom, companyId);
      if (!source || source.chat_id !== chat.id) {
        throw new ThreadRefusal('turn_not_found', 'That edited turn is not in this chat.', 404);
      }
    }
  } else {
    if (editedFrom !== null) {
      throw new ThreadRefusal('turn_not_found', 'An edited message belongs to a chat.', 400);
    }
    const deterministicId = chatIdForRequest(companyId, requestKey);
    const existingChat = await deps.store.getChat(deterministicId, companyId);
    if (existingChat) {
      chat = existingChat;
    } else {
      chat = await deps.store.createChat({
        id: deterministicId,
        company_id: companyId,
        title: titleFromMessage(text),
        state: 'idle',
        hidden: false,
        last_activity_at: at,
        created_at: at,
        updated_at: at,
      });
    }
  }

  const jobsBefore = await chatJobs(deps, companyId, chat.id);
  const running = activeTurnJob(notAsking(jobsBefore));
  if (running) {
    const { queued, created } = await deps.store.insertQueued({
      company_id: companyId,
      chat_id: chat.id,
      text,
      page_ref: pageRef,
      request_key: requestKey,
      created_at: at,
    });
    if (!created) return existingQueuedResult(deps, companyId, queued, requestedChatId);
    await deps.store.updateChat(chat.id, companyId, { last_activity_at: at, updated_at: at });
    const fresh = (await deps.store.getChat(chat.id, companyId)) ?? chat;
    return {
      kind: 'queued',
      chat: await contractChat(deps, fresh),
      turn: null,
      queued: queuedView(queued),
      job: null,
      created: true,
    };
  }

  const originTag = originTagForChat(chat.id);
  const { turn, created } = await deps.store.insertTurn({
    company_id: companyId,
    chat_id: chat.id,
    role: 'owner',
    text,
    page_ref: pageRef,
    request_key: requestKey,
    edited_from_id: editedFrom,
    origin_tag: originTag,
    created_at: at,
  });
  if (!created) return existingTurnResult(deps, companyId, turn, requestedChatId);

  const links = await deps.store.listLinks(chat.id, companyId);
  const firstRun = links.find((link) => idSchema.safeParse(link.run_id).success)?.run_id ?? null;
  const { job } = await createJob(
    deps.jobs,
    {
      company_id: companyId,
      kind: 'turn',
      request_key: requestKey,
      chat_id: chat.id,
      run_id: firstRun,
      payload: { turn_id: turn.id, chat_id: chat.id, origin_tag: originTag, asked_by: ctx.userId },
    },
    nowDate,
  );
  await deps.store.updateChat(chat.id, companyId, { state: 'working', last_activity_at: at, updated_at: at });
  const fresh = (await deps.store.getChat(chat.id, companyId)) ?? chat;
  return {
    kind: 'turn',
    chat: await contractChat(deps, fresh),
    turn: toTurnContract(turn),
    queued: null,
    job: toJobState(job),
    created: true,
  };
}

export type PromotedMessage = {
  chat: Chat;
  turn: Turn;
  queued: QueuedMessageView;
  job: JobStateContract;
  created: boolean;
};

// F75-A3: when the running turn ends, the oldest queued message becomes one
// turn and one job, in order. Calling it with a job still active changes nothing.
// The turn is dated now, not when it was typed: work is filed by time, and until now it was the running turn's.
export async function promoteQueuedAfterTurn(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
): Promise<PromotedMessage | null> {
  const companyId = requireId(ctx.companyId, 'company_id');
  const id = requireId(chatId, 'chat_id');
  const chat = await requireChat(deps, companyId, id);
  const existingJobs = await chatJobs(deps, companyId, chat.id);
  if (activeTurnJob(notAsking(existingJobs))) return null;

  const pending = (await deps.store.listQueued(chat.id, companyId)).filter((row) => row.consumed_at === null);
  if (pending.length === 0) return null;
  const next = pending[0];
  const now = clockOf(deps)();
  const atRaw = utcSeconds(now);
  const originTag = originTagForChat(chat.id);

  let turn: TurnRecord;
  let insertedCreated = true;
  if (next.request_key !== null) {
    const already = await deps.store.findTurnByRequestKey(companyId, next.request_key);
    if (already && already.chat_id === chat.id) {
      turn = already;
      insertedCreated = false;
    } else {
      const inserted = await deps.store.insertTurn({
        company_id: companyId,
        chat_id: chat.id,
        role: 'owner',
        text: next.text,
        page_ref: next.page_ref,
        request_key: next.request_key,
        edited_from_id: null,
        origin_tag: originTag,
        created_at: atRaw,
      });
      turn = inserted.turn;
      insertedCreated = inserted.created;
    }
  } else {
    const inserted = await deps.store.insertTurn({
      company_id: companyId,
      chat_id: chat.id,
      role: 'owner',
      text: next.text,
      page_ref: next.page_ref,
      request_key: null,
      edited_from_id: null,
      origin_tag: originTag,
      created_at: atRaw,
    });
    turn = inserted.turn;
    insertedCreated = inserted.created;
  }
  const consumed = await deps.store.markQueuedConsumed(next.id, companyId, turn.id, atRaw);
  const links = await deps.store.listLinks(chat.id, companyId);
  const firstRun = links.find((link) => idSchema.safeParse(link.run_id).success)?.run_id ?? null;
  const jobKey = turn.request_key ?? `queued_${next.id}`;
  const { job } = await createJob(
    deps.jobs,
    {
      company_id: companyId,
      kind: 'turn',
      request_key: jobKey,
      chat_id: chat.id,
      run_id: firstRun,
      payload: { turn_id: turn.id, chat_id: chat.id, origin_tag: originTag, promoted_from_queue: next.id },
    },
    now,
  );
  await deps.store.updateChat(chat.id, companyId, { state: 'working', last_activity_at: atRaw, updated_at: atRaw });
  const fresh = (await deps.store.getChat(chat.id, companyId)) ?? chat;
  return {
    chat: await contractChat(deps, fresh),
    turn: toTurnContract(turn),
    queued: queuedView(consumed ?? { ...next, consumed_at: atRaw, turn_id: turn.id }),
    job: toJobState(job),
    created: insertedCreated,
  };
}

// ---------------------------------------------------------------------------
// F75-A3: stop once
// ---------------------------------------------------------------------------

export type StopTurnResult = {
  stopped: boolean;
  already: boolean;
  job: (JobStateContract & { stop_requested: boolean }) | null;
};

export async function stopTurn(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
): Promise<StopTurnResult> {
  requireWriter(ctx);
  const companyId = requireId(ctx.companyId, 'company_id');
  requireId(ctx.userId, 'user_id');
  const id = requireId(chatId, 'chat_id');
  const chat = await requireChat(deps, companyId, id);
  const jobs = await chatJobs(deps, companyId, id);
  const active = activeTurnJob(jobs);
  const now = clockOf(deps)();
  const updated = active && !active.stop_requested ? await requestJobStop(deps.jobs, active.job_id, companyId, now) : active;
  if (active && !updated) throw new ThreadRefusal('job_not_found', 'That job could not be stopped.', 404);
  // A build goes on after the turn that asked for it is over, so it is stopped with the turn and without one.
  const builds = await stopChatBuilds(deps.jobs, companyId, id, now);
  const first = active ?? builds[0];
  if (!first) return { stopped: false, already: false, job: null };
  const already = [...(active ? [active] : []), ...builds].every((job) => job.stop_requested);
  // The engine stops the campaign's own work and stores the one stopped card; pressing Stop twice queues it once.
  const runId = first.run_id ?? toChatContract(chat, await deps.store.listLinks(id, companyId)).campaign_run_ids[0];
  if (runId) {
    await createJob(
      deps.jobs,
      {
        company_id: companyId,
        kind: 'light',
        request_key: `stop_${first.job_id}`,
        chat_id: id,
        run_id: runId,
        payload: {
          command: { name: 'campaign.stop', input: { run_id: runId } },
          asked_by: ctx.userId,
          origin_tag: originTagForChat(id),
        },
      },
      now,
    );
  }
  return { stopped: true, already, job: updated && { ...toJobState(updated), stop_requested: updated.stop_requested } };
}

// The model did not answer: the owner's "Try again" puts the same turn back in line now, and it goes on from its kept steps.
export async function tryTurnAgain(deps: ThreadDeps, ctx: ThreadContext, chatId: string): Promise<{ queued: boolean }> {
  requireWriter(ctx);
  const companyId = requireId(ctx.companyId, 'company_id');
  requireId(ctx.userId, 'user_id');
  const id = requireId(chatId, 'chat_id');
  await requireChat(deps, companyId, id);
  const active = activeTurnJob(await chatJobs(deps, companyId, id));
  if (active?.waiting_on !== 'model') return { queued: false };
  const job = await resumeWaitingJob(deps.jobs, active.job_id, companyId, clockOf(deps)());
  return { queued: job?.state === 'queued' };
}

// ---------------------------------------------------------------------------
// F75-A7: the header line, added once in the forward call only
// ---------------------------------------------------------------------------

export type ForwardedTurn = {
  header: HeaderLine;
  header_line: string;
  text: string;
  messages: Array<{ role: 'user'; content: string }>;
};

export function forwardTurnToAgent(input: {
  chat: Chat;
  turn: Turn;
  working_mode?: WorkingMode;
}): ForwardedTurn {
  const { chat, turn } = input;
  if (turn.role !== 'owner') throw new ThreadRefusal('not_owner_turn', 'Only an owner turn is handed to the agent.', 400);
  if (turn.chat_id !== chat.chat_id) throw new ThreadRefusal('wrong_chat', 'The turn does not belong to this chat.', 400);
  const expectedOrigin = originTagForChat(chat.chat_id);
  if (turn.origin_tag !== expectedOrigin) {
    throw new ThreadRefusal('wrong_origin', 'The turn carries another chat origin tag.', 400);
  }
  const workingMode = workingModeSchema.parse(input.working_mode ?? 'do_it_for_me');
  const header = headerLineSchema.parse({
    origin_tag: expectedOrigin,
    campaign_run_id: chat.campaign_run_ids[0] ?? null,
    working_mode: workingMode,
    fixed_words: SKILL_86_WORDS,
  });
  const headerLine = renderHeaderLine(header);
  const forwarded = `${headerLine}\n${turn.text}`;
  if (forwarded.split(headerLine).length - 1 !== 1) {
    throw new ThreadRefusal('header_not_once', 'The header line was added more than once.', 500);
  }
  return {
    header,
    header_line: headerLine,
    text: forwarded,
    messages: [{ role: 'user', content: forwarded }],
  };
}

// The forward call for one stored turn: reads the chat's linked campaign and
// its stored working mode, then adds the header line exactly once.
export async function prepareTurnForAgent(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
  turnId: string,
): Promise<ForwardedTurn> {
  const companyId = requireId(ctx.companyId, 'company_id');
  const chatIdParsed = requireId(chatId, 'chat_id');
  const turnIdParsed = requireId(turnId, 'turn_id');
  const chat = await requireChat(deps, companyId, chatIdParsed);
  const turn = await requireTurn(deps, companyId, chatIdParsed, turnIdParsed);
  const links = await deps.store.listLinks(chat.id, companyId);
  const contract = toChatContract(chat, links);
  const mode = await workingModeFor(deps, companyId, contract.campaign_run_ids[0] ?? null);
  return forwardTurnToAgent({ chat: contract, turn: toTurnContract(turn), working_mode: mode });
}

// ---------------------------------------------------------------------------
// F75-A5 / A8: read the conversation and fold the stored events once
// ---------------------------------------------------------------------------

export type LoadThreadOptions = {
  afterEventId?: string | null;
  skipPromote?: boolean;
  nowMs?: number;
};

export async function loadThreadView(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string | null,
  options: LoadThreadOptions = {},
): Promise<ThreadView> {
  const companyId = requireId(ctx.companyId, 'company_id');
  const nowMs = options.nowMs ?? clockOf(deps)().getTime();
  const chatList = await deps.store.listChats(companyId);
  const chats: ChatSummary[] = chatList.map((chat) => ({
    chat_id: chat.id,
    title: oneLine(chat.title, 120) || 'New chat',
    state: chat.state,
    last_activity_at: contractTime(chat.last_activity_at),
    hidden: chat.hidden,
  }));

  if (chatId === null) {
    return { ...emptyThreadView(chats), now_ms: nowMs };
  }
  const id = requireId(chatId, 'chat_id');
  const existing = await requireChat(deps, companyId, id);

  if (!options.skipPromote && ctx.role !== 'support') {
    await promoteQueuedAfterTurn(deps, { ...ctx, companyId }, id);
  }

  const chat = (await deps.store.getChat(id, companyId)) ?? existing;
  const links = await deps.store.listLinks(id, companyId);
  const turns = (await deps.store.listTurns(id, companyId)).map(toTurnContract);
  const jobs = await chatJobs(deps, companyId, id);
  const active = activeTurnJob(jobs);
  const longJobs = await chatLongJobs(deps.jobs, companyId, id);
  const builds = longJobs.filter(notOver);
  const latest = jobs.length > 0 ? jobs[jobs.length - 1] : null;
  const queued = (await deps.store.listQueued(id, companyId))
    .filter((row) => row.consumed_at === null)
    .map(queuedView);
  const marks: AnswerMarkView[] = (await deps.store.listMarks(id, companyId, ctx.userId)).map((mark) => ({
    turn_id: mark.turn_id,
    mark: mark.mark,
  }));

  let rawEvents: unknown[] = [];
  if (deps.events) {
    try {
      rawEvents = await deps.events.listEvents(companyId, id, options.afterEventId ?? null);
    } catch {
      rawEvents = [];
    }
  }
  let events: ThreadEvent[] = mergeThreadEvents(
    [],
    rawEvents
      .map((raw) => normalizeThreadEvent(raw, id))
      .filter((event): event is ThreadEvent => event !== null),
  );
  if (options.afterEventId) {
    const at = events.findIndex((event) => event.event_id === options.afterEventId);
    if (at >= 0) events = events.slice(at + 1);
  }

  const firstRun = links.find((link) => idSchema.safeParse(link.run_id).success)?.run_id ?? null;
  const workingMode = await workingModeFor(deps, companyId, firstRun);
  const derivedState: ChatState = active ? (active.state === 'waiting' ? 'waiting' : 'working') : 'idle';
  const chatForView: ChatRecord = { ...chat, state: derivedState };

  let notice: string | null = null;
  if (active) {
    if (active.state === 'waiting') {
      notice = active.reason ?? 'Waiting before this turn can go on.';
    } else if (active.state === 'running' && active.stop_requested) {
      notice = 'Stopping after the current step.';
    } else if (active.state === 'queued' && active.reason === DAILY_LIMIT_LINE) {
      notice = DAILY_LIMIT_LINE;
    }
  } else if (latest && latest.state === 'failed') {
    notice = latest.reason ?? 'The turn failed.';
  } else if (latest && latest.state === 'stopped') {
    notice = 'The agent was stopped.';
  }

  // From the waiting job, not the events: a poll reads only new events, and an old question stays among them.
  const asked = active?.waiting_on === 'owner' ? active.payload.waiting_question : null;
  const questionId = isRecord(asked) && typeof asked.question_id === 'string' ? asked.question_id : null;

  return {
    chat: toChatContract(chatForView, links),
    turns,
    queued,
    jobs: jobs.map(toJobState),
    active_job: active ? toJobState(active) : null,
    active_job_stop_requested: active ? active.stop_requested : false,
    build: builds.length === 0 ? null : builds.every((job) => job.stop_requested) ? 'stopping' : 'working',
    marks,
    events,
    chats,
    working_mode: workingMode,
    working: Boolean(active),
    notice,
    build_notice: buildNotice(longJobs.at(-1)),
    question_id: questionId,
    now_ms: nowMs,
  };
}

// ---------------------------------------------------------------------------
// F75-A4: undo the work after a turn, and new chat from here
// ---------------------------------------------------------------------------

function parseRevision(raw: unknown): TurnRevisionRecord | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const page = idSchema.safeParse(record.page);
  const turnId = idSchema.safeParse(record.turn_id);
  if (!page.success || !turnId.success) return null;
  if (typeof record.revision !== 'number' || !Number.isInteger(record.revision) || record.revision < 1) return null;
  const description =
    typeof record.description === 'string' && record.description.trim().length > 0
      ? oneLine(record.description, 300)
      : `Revision ${record.revision}`;
  let createdAt: string;
  try {
    createdAt = contractTime(record.created_at);
  } catch {
    createdAt = utcSeconds(new Date());
  }
  return {
    page: page.data,
    revision: record.revision,
    description,
    turn_id: turnId.data,
    created_at: createdAt,
    ...(typeof record.change_kind === 'string' ? { change_kind: record.change_kind } : {}),
  };
}

function undoCommandFor(page: string, revision: number): UndoCommand {
  return appCommandSchema.parse({
    name: 'page.undo_revision',
    input: { page, revision, block_id: 'page' },
  }) as unknown as UndoCommand;
}

function undoRequestKey(companyId: string, chatId: string, targetTurnId: string, page: string, revision: number): string {
  const digest = createHash('sha256')
    .update(`${companyId}|${chatId}|${targetTurnId}|${page}|${revision}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `undo_after_${digest}`;
}

async function revisionsAfter(
  deps: ThreadDeps,
  companyId: string,
  chatId: string,
  turnId: string,
): Promise<{ revisions: TurnRevisionRecord[]; newest: Map<string, number> }> {
  const target = await requireTurn(deps, companyId, chatId, turnId);
  const turns = await deps.store.listTurns(chatId, companyId);
  const seqOf = new Map(turns.map((turn) => [turn.id, turn.seq]));
  const raw = deps.revisions ? await deps.revisions.listRevisions(companyId, chatId) : [];
  const found: TurnRevisionRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseRevision(item);
    if (!parsed) continue;
    const key = `${parsed.page}|${parsed.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(parsed);
  }
  // As the engine's own undo reads a page: an undo takes the last change off the line and a redo puts it back,
  // so work that is undone already is never listed, or undone, a second time.
  const newest = new Map<string, number>();
  const lines = new Map<string, { kept: TurnRevisionRecord[]; undone: TurnRevisionRecord[] }>();
  for (const revision of found.sort((a, b) => a.revision - b.revision)) {
    newest.set(revision.page, revision.revision);
    const line = lines.get(revision.page) ?? { kept: [], undone: [] };
    lines.set(revision.page, line);
    if (revision.change_kind === 'undo') line.undone.push(...line.kept.splice(-1));
    else if (revision.change_kind === 'redo') line.kept.push(...line.undone.splice(-1));
    else {
      line.kept.push(revision);
      line.undone = [];
    }
  }
  const revisions = [...lines.values()]
    .flatMap((line) => line.kept)
    .filter((revision) => (seqOf.get(revision.turn_id) ?? 0) > target.seq);
  revisions.sort((a, b) => {
    const time = Date.parse(a.created_at) - Date.parse(b.created_at);
    if (time !== 0) return time;
    if (a.page !== b.page) return a.page.localeCompare(b.page);
    return a.revision - b.revision;
  });
  return { revisions, newest };
}

export type UndoPreview = {
  revisions: Array<{
    page: string;
    revision: number;
    description: string;
    turn_id: string;
    created_at: string;
    command: UndoCommand;
  }>;
};

export async function previewUndoAfter(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
  turnId: string,
): Promise<UndoPreview> {
  const companyId = requireId(ctx.companyId, 'company_id');
  const chat = requireId(chatId, 'chat_id');
  const turn = requireId(turnId, 'turn_id');
  await requireChat(deps, companyId, chat);
  const { revisions } = await revisionsAfter(deps, companyId, chat, turn);
  return {
    revisions: revisions.map((revision) => ({
      ...revision,
      command: undoCommandFor(revision.page, revision.revision),
    })),
  };
}

export type UndoConfirm = {
  revisions: UndoPreview['revisions'];
  queued: Array<{
    job_id: string;
    request_key: string;
    created: boolean;
    command: UndoCommand;
    job: JobStateContract;
  }>;
};

export async function confirmUndoAfter(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
  turnId: string,
  confirmed: boolean,
): Promise<UndoConfirm> {
  requireWriter(ctx);
  const companyId = requireId(ctx.companyId, 'company_id');
  requireId(ctx.userId, 'user_id');
  const chat = requireId(chatId, 'chat_id');
  const turn = requireId(turnId, 'turn_id');
  const chatRow = await requireChat(deps, companyId, chat);
  await requireTurn(deps, companyId, chat, turn);
  if (confirmed !== true) {
    throw new ThreadRefusal('confirmation_required', 'Confirm before undoing the work after this turn.', 409);
  }
  const { revisions, newest } = await revisionsAfter(deps, companyId, chat, turn);
  const now = clockOf(deps)();
  const queued: UndoConfirm['queued'] = [];
  const originTag = originTagForChat(chatRow.id);
  // The engine undoes only a page's newest revision, and each undo saves one more: newest first, one number up each.
  // shortcut: a page changed elsewhere before the keeper gets to it is refused as changed, not undone;
  // work the numbers out in the runner if that happens often.
  for (const revision of [...revisions].reverse()) {
    const present = newest.get(revision.page) ?? revision.revision;
    const command = undoCommandFor(revision.page, present);
    const requestKey = undoRequestKey(companyId, chat, turn, revision.page, revision.revision);
    const { job, created } = await createJob(
      deps.jobs,
      {
        company_id: companyId,
        kind: 'light',
        request_key: requestKey,
        chat_id: chat,
        run_id: null,
        payload: { command, asked_by: ctx.userId, origin_tag: originTag, turn_id: turn },
      },
      now,
    );
    if (created || ACTIVE_JOB_STATES.includes(job.state)) newest.set(revision.page, present + 1);
    queued.push({ job_id: job.job_id, request_key: requestKey, created, command, job: toJobState(job) });
  }
  return {
    revisions: revisions.map((revision) => ({
      ...revision,
      command: undoCommandFor(revision.page, revision.revision),
    })),
    queued,
  };
}

export type NewChatResult = {
  chat: Chat;
  copied_turns: number;
  created: boolean;
};

export async function newChatFromHere(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
  turnId: string,
): Promise<NewChatResult> {
  requireWriter(ctx);
  const companyId = requireId(ctx.companyId, 'company_id');
  requireId(ctx.userId, 'user_id');
  const oldId = requireId(chatId, 'chat_id');
  const targetId = requireId(turnId, 'turn_id');
  const oldChat = await requireChat(deps, companyId, oldId);
  const target = await requireTurn(deps, companyId, oldId, targetId);
  const allTurns = await deps.store.listTurns(oldId, companyId);
  const sourceTurns = allTurns.filter((turn) => turn.seq <= target.seq).sort((a, b) => a.seq - b.seq);
  if (sourceTurns.length === 0) {
    throw new ThreadRefusal('turn_not_found', 'There is nothing to copy up to that turn.', 404);
  }
  const copyKeyFor = (sourceTurnId: string): string => `ncf:${target.id}:${sourceTurnId}`;
  const firstCopyKey = copyKeyFor(sourceTurns[0].id);
  const alreadyTurn = await deps.store.findTurnByRequestKey(companyId, firstCopyKey);
  if (alreadyTurn) {
    const alreadyChat = await requireChat(deps, companyId, alreadyTurn.chat_id);
    const copied = await deps.store.listTurns(alreadyChat.id, companyId);
    return {
      chat: await contractChat(deps, alreadyChat),
      copied_turns: copied.length,
      created: false,
    };
  }

  const now = clockOf(deps)();
  const at = utcSeconds(now);
  const newChat = await deps.store.createChat({
    id: randomUUID(),
    company_id: companyId,
    title: oneLine(oldChat.title, 120) || titleFromMessage(sourceTurns[0].text),
    state: 'idle',
    hidden: false,
    last_activity_at: at,
    created_at: at,
    updated_at: at,
  });
  const oldLinks = await deps.store.listLinks(oldId, companyId);
  for (const link of oldLinks) {
    await deps.store.addLink(newChat.id, companyId, link.run_id, at);
  }
  const originTag = originTagForChat(newChat.id);
  // The agent's answers are stored events, not turns: each one is copied in as the turn that answers its question.
  const events = ((await deps.events?.listEvents(companyId, oldId)) ?? [])
    .map((raw) => normalizeThreadEvent(raw, oldId))
    .filter((event): event is ThreadEvent => event !== null);
  const copies = sourceTurns.flatMap((source) => {
    const own = { ...source, copy_key: copyKeyFor(source.id) };
    const answered = allTurns.find((turn) => turn.seq > source.seq)?.role === 'agent';
    const answer = source.role === 'owner' && !answered ? agentWordsForTurn(events, source.id) : '';
    if (!answer) return [own];
    const reply = { ...source, role: 'agent' as const, text: answer.slice(0, MAX_TEXT), page_ref: null };
    return [own, { ...reply, copy_key: `${copyKeyFor(source.id)}:answer` }];
  });
  for (const source of copies) {
    const inserted = await deps.store.insertTurn({
      company_id: companyId,
      chat_id: newChat.id,
      role: source.role,
      text: source.text,
      page_ref: source.page_ref,
      request_key: source.copy_key,
      edited_from_id: null,
      origin_tag: originTag,
      created_at: source.created_at,
    });
    if (!inserted.created && inserted.turn.chat_id !== newChat.id) {
      // A concurrent call made the copy first: drop this chat and return that one.
      await deps.store.deleteChat(newChat.id, companyId);
      const winner = await requireChat(deps, companyId, inserted.turn.chat_id);
      const winnerTurns = await deps.store.listTurns(winner.id, companyId);
      return {
        chat: await contractChat(deps, winner),
        copied_turns: winnerTurns.length,
        created: false,
      };
    }
  }
  const copied = await deps.store.listTurns(newChat.id, companyId);
  return {
    chat: await contractChat(deps, newChat),
    copied_turns: copied.length,
    created: true,
  };
}

// ---------------------------------------------------------------------------
// Answer marks (thumbs up / down, S4)
// ---------------------------------------------------------------------------

export async function setAnswerMark(
  deps: ThreadDeps,
  ctx: ThreadContext,
  chatId: string,
  turnId: string,
  mark: 'up' | 'down',
): Promise<{ turn_id: string; mark: 'up' | 'down' }> {
  requireWriter(ctx);
  const companyId = requireId(ctx.companyId, 'company_id');
  const userId = requireId(ctx.userId, 'user_id');
  const chat = requireId(chatId, 'chat_id');
  const turn = requireId(turnId, 'turn_id');
  if (mark !== 'up' && mark !== 'down') {
    throw new ThreadRefusal('invalid_mark', 'A mark is up or down.', 400);
  }
  await requireChat(deps, companyId, chat);
  await requireTurn(deps, companyId, chat, turn);
  const saved = await deps.store.upsertMark({
    company_id: companyId,
    turn_id: turn,
    user_id: userId,
    mark,
    created_at: utcSeconds(clockOf(deps)()),
  });
  return { turn_id: saved.turn_id, mark: saved.mark };
}

export type { HeaderLine };


