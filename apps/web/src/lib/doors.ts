import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { z } from 'zod';
import { agentWordsForTurn, normalizeThreadEvent, type ThreadEvent } from '../components/thread/view';
import { canonicalJson, idSchema } from './contract/common';
import { INTERFACE_CALLS, interfaceCallSchema, moveFileSchema, type MoveFile } from './contract/cloud';
import { moveFileDigest } from './contract/digest';
import { originTagForChat } from './contract/header';
import { jsonResponse } from './auth/http';
import { parseEd25519PublicKey, verifyEd25519Signature } from './auth/keys';
import { buildSession, serializeSessionCookie } from './auth/session';
import type { SessionIssuer } from './auth/issuer';
import type { AuthStore, PairedBoxRow } from './auth/store';
import { getAuthDeps } from './auth/server';
import { appBasePath } from './auth/session-route';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from './auth/supabase';
import { chatRecordFromRow, titleFromFirstMessage } from './chats';
import { createJob, SupabaseJobStore, utcSeconds, type JobRow, type JobStore } from './jobs';
import { callEngine } from './engine';
import { ENGINE_SCHEMA, liftChatEvent, readAllRows } from './engine-store';

// F97 — the secure interface (doors), Design 7, C05.
//
// One small API, version 1, six calls. Every call is signed by a paired box,
// carries the original request key so a repeat returns the first answer, is
// rate limited, and takes its company from the pairing, never from the body.
// No call decides an approval: the six call names are the frozen contract's and
// there is no route that decides one.
//
// The interface is signed at the transport: the box id, UTC time and Ed25519
// signature travel in three headers over the UTF-8 canonical JSON of
// { box_id, timestamp, call }. Tests use stand-in stores and clocks only; no
// test reaches a live service.

export const DOORS_ROUTE = '/api/v1/doors';
export const OPEN_LINK_ROUTE = '/api/v1/open';

export const DOOR_BOX_HEADER = 'x-ufa-door-box';
export const DOOR_TIME_HEADER = 'x-ufa-door-time';
export const DOOR_SIGNATURE_HEADER = 'x-ufa-door-signature';

export const DOOR_CALL_WINDOW_MS = 5 * 60_000;
export const DOOR_FUTURE_SKEW_MS = 60_000;
export const DOOR_RATE_LIMIT_PER_MINUTE = 20;
export const DOOR_RATE_WINDOW_MS = 60_000;
export const DOOR_OWNER_LINK_TTL_MS = 10 * 60_000;
export const KEEPER_STALE_MS = 2 * 60_000;

export const KEEPER_STOPPED_WORDS =
  'The keeper is stopped right now. Your work is queued and will start when the keeper runs again.';
export const SLOW_DOWN_WORDS =
  'Slow down: too many calls from this door this minute. Nothing was lost; try again shortly.';

export const RECORDS_NOT_READY_WORDS = 'The app is getting its records ready. Try again in a minute.';
export const ENGINE_NOT_ANSWERING_WORDS =
  "The app's engine is not answering, so its records are not ready. Support must check the engine first.";

export const CAMPAIGNS_CHANGED_WORDS = 'The campaigns changed since the move file was made. Nothing was changed; run the move again.';
export const STILL_WORKING_WORDS = 'The app is still working for this company. Wait for that work to end or stop it, then run the move again.';

// What `campaigns_move_digest` starts with once the company went back to its box.
const WENT_BACK = 'back:';
// The engine's own stamp for a whole company (ufa/campaign/move/move.py).
const COMPANY_MARK = 'company:all-campaigns';

export const DOOR_CALLS = INTERFACE_CALLS;
export type DoorCallName = (typeof INTERFACE_CALLS)[number];

export type DoorChatState = 'idle' | 'working' | 'waiting';

export type DoorChat = {
  chat_id: string;
  company_id: string;
  title: string;
  state: DoorChatState;
  last_activity_at: string;
  hidden: boolean;
  created_at: string;
};

export type DoorTurn = {
  turn_id: string;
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

export type DoorTurnInput = Omit<DoorTurn, 'seq'> & { seq?: number };

export type DoorEvent = {
  event_id: string;
  company_id: string;
  run_id: string | null;
  seq: number;
  text: string;
};

export type DoorWaitingQuestion = { question_id: string; choices: string[] };

export type DoorOwnerLink = {
  link_id: string;
  company_id: string;
  box_id: string;
  link_hash: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
};

export type DoorCampaign = Record<string, unknown>;

export interface DoorStore {
  getChat(companyId: string, chatId: string): Promise<DoorChat | null>;
  createChat(row: DoorChat): Promise<{ chat: DoorChat; created: boolean }>;
  updateChat(
    companyId: string,
    chatId: string,
    patch: { state?: DoorChatState; last_activity_at?: string },
  ): Promise<DoorChat | null>;
  listTurns(companyId: string, chatId: string): Promise<DoorTurn[]>;
  findTurnByRequestKey(companyId: string, requestKey: string): Promise<DoorTurn | null>;
  appendTurn(input: DoorTurnInput): Promise<{ turn: DoorTurn; created: boolean }>;
  listChatRunIds(companyId: string, chatId: string): Promise<string[]>;
  linkChatRun(companyId: string, chatId: string, runId: string): Promise<void>;
  getWaitingQuestion(companyId: string, chatId: string): Promise<DoorWaitingQuestion | null>;
  clearWaitingQuestion(companyId: string, chatId: string): Promise<void>;
  // Every event of the company, in stored order (seq ascending). Never another company's.
  listEvents(companyId: string): Promise<DoorEvent[]>;
  getOwnerLinkByHash(linkHash: string): Promise<DoorOwnerLink | null>;
  insertOwnerLink(row: DoorOwnerLink): Promise<{ link: DoorOwnerLink; created: boolean }>;
  consumeOwnerLink(
    linkHash: string,
    nowIso: string,
  ): Promise<{ ok: true; link: DoorOwnerLink } | { ok: false; reason: 'unknown' | 'used' | 'expired' }>;
  getCompanyOwner(companyId: string): Promise<string | null>;
  // Stores the box's campaigns, stamps each one moved, and marks the company moved in.
  importCampaigns(companyId: string, file: MoveFile, nowIso: string): Promise<void>;
  // The digest of the move file this company was moved in with, `back:` before it once it went back, or null.
  importedMove(companyId: string): Promise<string | null>;
  exportCampaigns(companyId: string): Promise<DoorCampaign[]>;
  // What the app holds and a move file has no place for.
  staysInApp(companyId: string): Promise<{ pages: number; quizzes: number }>;
  // Gives the campaigns of a file the box holds back to the box and switches the app off; the reason when it may not.
  handBack(companyId: string, file: MoveFile): Promise<string | null>;
}

export type KeeperStatus = { running: boolean; last_seen_at: string | null };

export type RateLimitResult = { allowed: true } | { allowed: false; retry_after_seconds: number };

export interface RateLimiter {
  hit(key: string, nowMs: number, limit: number, windowMs: number): RateLimitResult;
}

export type DoorsDeps = {
  boxes: Pick<AuthStore, 'getPairedBox'>;
  store: DoorStore;
  jobs: JobStore;
  appAddress: string;
  ownerLinkSecret?: string;
  issuer?: SessionIssuer;
  now?: () => number;
  rateLimiter?: RateLimiter;
  keeperStatus?: (companyId: string) => KeeperStatus | Promise<KeeperStatus>;
};

// ---------------------------------------------------------------------------
// Signing text, headers and small helpers
// ---------------------------------------------------------------------------

// The text the box signs: the UTF-8 canonical JSON (sorted keys, no spaces) of
// { box_id, timestamp, call }. The same canonical rule as the pass and the
// engine's records.canonical.
export function doorSigningText(input: {
  box_id: string;
  timestamp: string;
  call: Record<string, unknown>;
}): string {
  return canonicalJson({ box_id: input.box_id, timestamp: input.timestamp, call: input.call });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function iso(ms: number): string {
  return utcSeconds(new Date(ms));
}

function refuse(refusal: string, message: string, status: number, headers: Record<string, string> = {}): Response {
  return jsonResponse({ ok: false, refusal, message }, status, headers);
}

function trimBase(address: string): string {
  return address.replace(/\/+$/, '');
}

// A chat started with no chat id gets an id derived from the company and the
// request key, so two calls at once with one key can never make two chats.
export function chatIdForRequest(companyId: string, requestKey: string): string {
  const hex = createHash('sha256').update(`ufa-door-chat:1:${companyId}:${requestKey}`, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function ownerLinkToken(companyId: string, boxId: string, requestKey: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`ufa-owner-link-token:1:${companyId}:${boxId}:${requestKey}`, 'utf8')
    .digest('base64url');
}

export function ownerLinkHash(token: string): string {
  return createHash('sha256').update(`ufa-owner-link-hash:1:${token}`, 'utf8').digest('hex');
}

function ownerLinkId(companyId: string, boxId: string, requestKey: string): string {
  const hex = createHash('sha256')
    .update(`ufa-owner-link-id:1:${companyId}:${boxId}:${requestKey}`, 'utf8')
    .digest('hex');
  return `ol_${hex.slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Rate limit: sliding window per company and door in one server copy
// ---------------------------------------------------------------------------

// shortcut: the count lives in one server copy's memory, so the total across
// copies is copies x 20 a minute; lowered from Design 9's 60 so up to three
// copies stay within 60. Replace with a database counter if the cross-copy
// total must be exact.

export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();

  hit(key: string, nowMs: number, limit: number, windowMs: number): RateLimitResult {
    const cutoff = nowMs - windowMs;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      const oldest = recent[0] ?? nowMs;
      const waitMs = Math.max(0, oldest + windowMs - nowMs);
      return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return { allowed: true };
  }
}

const sharedRateLimiter = new SlidingWindowRateLimiter();

// ---------------------------------------------------------------------------
// Keeper state: the doors say in words when the keeper is stopped and still
// queue the work.
// ---------------------------------------------------------------------------

// Until F111's health source is wired, liveness is read from the company's
// jobs: a running job with a fresh heartbeat, or any row touched in the last
// two minutes, means the keeper is working; work waiting with nothing touched
// for two minutes means it is stopped.
// shortcut: jobs-row freshness stands in for a keeper heartbeat; switch to
// F111's health source when it lands.
export async function defaultKeeperStatus(
  deps: Pick<DoorsDeps, 'jobs'>,
  companyId: string,
  nowMs: number,
): Promise<KeeperStatus> {
  const jobs: JobRow[] = await deps.jobs.listJobs({ company_id: companyId });
  if (jobs.length === 0) return { running: true, last_seen_at: null };
  let latest = 0;
  for (const job of jobs) {
    const at = Date.parse(job.updated_at);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  const freshBeat = jobs.some((job) => {
    if (job.state !== 'running' || !job.heartbeat_at) return false;
    const at = Date.parse(job.heartbeat_at);
    return Number.isFinite(at) && nowMs - at <= KEEPER_STALE_MS;
  });
  const waiting = jobs.some((job) => job.state === 'queued' || job.state === 'waiting' || job.state === 'running');
  const stale = latest === 0 || nowMs - latest > KEEPER_STALE_MS;
  const seen = latest === 0 ? null : iso(latest);
  if (freshBeat || !waiting || !stale) return { running: true, last_seen_at: seen };
  return { running: false, last_seen_at: seen };
}

async function resolveKeeper(deps: DoorsDeps, companyId: string, nowMs: number): Promise<KeeperStatus> {
  try {
    const status = deps.keeperStatus
      ? await deps.keeperStatus(companyId)
      : await defaultKeeperStatus(deps, companyId, nowMs);
    return { running: status.running !== false, last_seen_at: status.last_seen_at ?? null };
  } catch {
    return { running: true, last_seen_at: null };
  }
}

function keeperFields(keeper: KeeperStatus): { keeper_running: boolean; notice: string | null } {
  return keeper.running
    ? { keeper_running: true, notice: null }
    : { keeper_running: false, notice: KEEPER_STOPPED_WORDS };
}

// ---------------------------------------------------------------------------
// Memory stand-in for the doors store (tests and stand-ins only)
// ---------------------------------------------------------------------------

export class MemoryDoorStore implements DoorStore {
  private readonly chats = new Map<string, DoorChat>();
  private readonly turns: DoorTurn[] = [];
  private readonly links = new Map<string, string[]>();
  private readonly waiting = new Map<string, DoorWaitingQuestion>();
  private readonly events: DoorEvent[] = [];
  private readonly seqByCompany = new Map<string, number>();
  private readonly ownerLinks: DoorOwnerLink[] = [];
  private readonly owners = new Map<string, string>();
  private readonly campaigns = new Map<string, Map<string, DoorCampaign>>();
  private readonly moves = new Map<string, string>();

  private chatKey(companyId: string, chatId: string): string {
    return `${companyId}|${chatId}`;
  }

  seedChat(input: Partial<DoorChat> & { chat_id: string; company_id: string; title?: string }): DoorChat {
    const row: DoorChat = {
      chat_id: input.chat_id,
      company_id: input.company_id,
      title: input.title ?? 'New chat',
      state: input.state ?? 'idle',
      last_activity_at: input.last_activity_at ?? iso(Date.now()),
      hidden: input.hidden ?? false,
      created_at: input.created_at ?? iso(Date.now()),
    };
    this.chats.set(this.chatKey(row.company_id, row.chat_id), row);
    return { ...row };
  }

  seedTurn(input: Omit<DoorTurn, 'seq' | 'edited_from_id' | 'origin_tag'> & { seq?: number; edited_from_id?: string | null }): DoorTurn {
    const existing = this.turns.filter((row) => row.chat_id === input.chat_id && row.company_id === input.company_id);
    const seq = input.seq ?? existing.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
    const row: DoorTurn = {
      turn_id: input.turn_id,
      company_id: input.company_id,
      chat_id: input.chat_id,
      seq,
      role: input.role,
      text: input.text,
      page_ref: input.page_ref,
      request_key: input.request_key,
      edited_from_id: input.edited_from_id ?? null,
      origin_tag: originTagForChat(input.chat_id),
      created_at: input.created_at,
    };
    this.turns.push(row);
    return { ...row };
  }

  seedWaitingQuestion(companyId: string, chatId: string, question: DoorWaitingQuestion): void {
    this.waiting.set(this.chatKey(companyId, chatId), { question_id: question.question_id, choices: [...question.choices] });
  }

  seedOwner(companyId: string, ownerId: string): void {
    this.owners.set(companyId, ownerId);
  }

  // Events are stored as canonical JSON exactly as the engine's store keeps them.
  seedEvent(input: { company_id: string; run_id?: string | null; event_id?: string; event: Record<string, unknown> }): DoorEvent {
    const next = (this.seqByCompany.get(input.company_id) ?? 0) + 1;
    this.seqByCompany.set(input.company_id, next);
    const eventId = input.event_id ?? String(input.event.event_id ?? `evt_${next}`);
    const row: DoorEvent = {
      event_id: eventId,
      company_id: input.company_id,
      run_id: input.run_id === undefined ? (typeof input.event.run_id === 'string' ? input.event.run_id : null) : input.run_id,
      seq: next,
      text: canonicalJson(input.event),
    };
    this.events.push(row);
    return { ...row };
  }

  seedCampaign(companyId: string, record: DoorCampaign): void {
    const map = this.campaigns.get(companyId) ?? new Map<string, DoorCampaign>();
    const runId = String(record.run_id);
    map.set(runId, JSON.parse(JSON.stringify(record)) as DoorCampaign);
    this.campaigns.set(companyId, map);
  }

  allChats(): DoorChat[] {
    return [...this.chats.values()].map((row) => ({ ...row }));
  }

  allTurns(): DoorTurn[] {
    return this.turns.map((row) => ({ ...row }));
  }

  allEvents(): DoorEvent[] {
    return this.events.map((row) => ({ ...row }));
  }

  allOwnerLinks(): DoorOwnerLink[] {
    return this.ownerLinks.map((row) => ({ ...row }));
  }

  async getChat(companyId: string, chatId: string): Promise<DoorChat | null> {
    const row = this.chats.get(this.chatKey(companyId, chatId));
    return row ? { ...row } : null;
  }

  async createChat(row: DoorChat): Promise<{ chat: DoorChat; created: boolean }> {
    const key = this.chatKey(row.company_id, row.chat_id);
    const existing = this.chats.get(key);
    if (existing) return { chat: { ...existing }, created: false };
    const stored = { ...row };
    this.chats.set(key, stored);
    return { chat: { ...stored }, created: true };
  }

  async updateChat(
    companyId: string,
    chatId: string,
    patch: { state?: DoorChatState; last_activity_at?: string },
  ): Promise<DoorChat | null> {
    const row = this.chats.get(this.chatKey(companyId, chatId));
    if (!row) return null;
    if (patch.state !== undefined) row.state = patch.state;
    if (patch.last_activity_at !== undefined) row.last_activity_at = patch.last_activity_at;
    return { ...row };
  }

  async listTurns(companyId: string, chatId: string): Promise<DoorTurn[]> {
    return this.turns
      .filter((row) => row.company_id === companyId && row.chat_id === chatId)
      .sort((a, b) => a.seq - b.seq)
      .map((row) => ({ ...row }));
  }

  async findTurnByRequestKey(companyId: string, requestKey: string): Promise<DoorTurn | null> {
    const found = this.turns.find((row) => row.company_id === companyId && row.request_key === requestKey);
    return found ? { ...found } : null;
  }

  async appendTurn(input: DoorTurnInput): Promise<{ turn: DoorTurn; created: boolean }> {
    if (input.request_key !== null) {
      const existing = this.turns.find(
        (row) => row.company_id === input.company_id && row.request_key === input.request_key,
      );
      if (existing) return { turn: { ...existing }, created: false };
    }
    const maxSeq = this.turns
      .filter((row) => row.company_id === input.company_id && row.chat_id === input.chat_id)
      .reduce((max, row) => Math.max(max, row.seq), 0);
    const row: DoorTurn = {
      turn_id: input.turn_id,
      company_id: input.company_id,
      chat_id: input.chat_id,
      seq: input.seq ?? maxSeq + 1,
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

  async listChatRunIds(companyId: string, chatId: string): Promise<string[]> {
    return [...(this.links.get(this.chatKey(companyId, chatId)) ?? [])];
  }

  async linkChatRun(companyId: string, chatId: string, runId: string): Promise<void> {
    const key = this.chatKey(companyId, chatId);
    const list = this.links.get(key) ?? [];
    if (!list.includes(runId)) list.push(runId);
    this.links.set(key, list);
  }

  async getWaitingQuestion(companyId: string, chatId: string): Promise<DoorWaitingQuestion | null> {
    const found = this.waiting.get(this.chatKey(companyId, chatId));
    return found ? { question_id: found.question_id, choices: [...found.choices] } : null;
  }

  async clearWaitingQuestion(companyId: string, chatId: string): Promise<void> {
    this.waiting.delete(this.chatKey(companyId, chatId));
  }

  async listEvents(companyId: string): Promise<DoorEvent[]> {
    return this.events
      .filter((row) => row.company_id === companyId)
      .sort((a, b) => a.seq - b.seq)
      .map((row) => ({ ...row }));
  }

  async getOwnerLinkByHash(linkHash: string): Promise<DoorOwnerLink | null> {
    const found = this.ownerLinks.find((row) => row.link_hash === linkHash);
    return found ? { ...found } : null;
  }

  async insertOwnerLink(row: DoorOwnerLink): Promise<{ link: DoorOwnerLink; created: boolean }> {
    const existing = this.ownerLinks.find((candidate) => candidate.link_hash === row.link_hash);
    if (existing) return { link: { ...existing }, created: false };
    const stored = { ...row };
    this.ownerLinks.push(stored);
    return { link: { ...stored }, created: true };
  }

  async consumeOwnerLink(
    linkHash: string,
    nowIso: string,
  ): Promise<{ ok: true; link: DoorOwnerLink } | { ok: false; reason: 'unknown' | 'used' | 'expired' }> {
    const row = this.ownerLinks.find((candidate) => candidate.link_hash === linkHash);
    if (!row) return { ok: false, reason: 'unknown' };
    if (row.used_at !== null) return { ok: false, reason: 'used' };
    if (Date.parse(nowIso) >= Date.parse(row.expires_at)) return { ok: false, reason: 'expired' };
    row.used_at = nowIso;
    return { ok: true, link: { ...row } };
  }

  async getCompanyOwner(companyId: string): Promise<string | null> {
    return this.owners.get(companyId) ?? null;
  }

  async importedMove(companyId: string): Promise<string | null> {
    return this.moves.get(companyId) ?? null;
  }

  async importCampaigns(companyId: string, file: MoveFile): Promise<void> {
    const map = this.campaigns.get(companyId) ?? new Map<string, DoorCampaign>();
    for (const record of file.campaigns) {
      const runId = String(record.run_id);
      map.set(runId, JSON.parse(JSON.stringify(record)) as DoorCampaign);
    }
    this.campaigns.set(companyId, map);
    this.moves.set(companyId, file.digest);
  }

  async exportCampaigns(companyId: string): Promise<DoorCampaign[]> {
    const map = this.campaigns.get(companyId);
    if (!map) return [];
    return [...map.keys()]
      .sort()
      .map((runId) => JSON.parse(JSON.stringify(map.get(runId))) as DoorCampaign);
  }

  async staysInApp(): Promise<{ pages: number; quizzes: number }> {
    return { pages: 0, quizzes: 0 };
  }

  async handBack(companyId: string, file: MoveFile): Promise<string | null> {
    if (canonicalJson(await this.exportCampaigns(companyId)) !== canonicalJson(file.campaigns)) return CAMPAIGNS_CHANGED_WORDS;
    this.moves.set(companyId, WENT_BACK + file.digest);
    return null;
  }
}

// ---------------------------------------------------------------------------
// The production doors store: the server-key Supabase client, scoped by the
// company from the pairing on every read and write. No secret is logged.
// ---------------------------------------------------------------------------

function contractTime(value: unknown): string {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error('a stored time is not a time');
  return iso(ms);
}

function contractTimeOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : contractTime(value);
}

function dbChat(row: Record<string, unknown>): DoorChat {
  return {
    chat_id: String(row.id),
    company_id: String(row.company_id),
    title: String(row.title ?? ''),
    state: row.state as DoorChatState,
    last_activity_at: contractTime(row.last_activity_at),
    hidden: Boolean(row.hidden),
    created_at: contractTime(row.created_at),
  };
}

function dbTurn(row: Record<string, unknown>): DoorTurn {
  return {
    turn_id: String(row.id),
    company_id: String(row.company_id),
    chat_id: String(row.chat_id),
    seq: Number(row.seq),
    role: row.role as 'owner' | 'agent',
    text: String(row.text),
    page_ref: row.page_ref === null || row.page_ref === undefined ? null : String(row.page_ref),
    request_key: row.request_key === null || row.request_key === undefined ? null : String(row.request_key),
    edited_from_id:
      row.edited_from_id === null || row.edited_from_id === undefined ? null : String(row.edited_from_id),
    origin_tag: String(row.origin_tag),
    created_at: contractTime(row.created_at),
  };
}

type DbError = { code?: string; message?: string } | null;

function isUniqueViolation(error: DbError): boolean {
  return error?.code === '23505' || /duplicate key/i.test(error?.message ?? '');
}

// PGRST205: Supabase's data interface does not know the table. 42P01: PostgreSQL does not have it.
function isMissingTable(error: DbError): boolean {
  return error?.code === 'PGRST205' || error?.code === '42P01';
}

// The engine's tables are not there yet; the message is for the person who made the call.
class RecordsNotReady extends Error {}

export class SupabaseDoorStore implements DoorStore {
  constructor(
    private readonly client: SupabaseClient,
    private readonly openEngineStore: (companyId: string) => Promise<unknown> = (companyId) =>
      callEngine('records', { company_id: companyId, kinds: ['campaign'] }),
    private readonly engineHandOver: (companyId: string, file: MoveFile) => Promise<unknown> = (companyId, file) =>
      callEngine('command', {
        company_id: companyId,
        command: { client_id: companyId, action: 'engine.hand_over', inputs: { move_file: file } },
      }),
  ) {}

  // No migration makes the engine's tables: the engine does, the first time it opens its store. On a
  // new database a company is moved in before that, so a missing table opens the store and reads again.
  private async readEngineTable<T extends { error: DbError }>(companyId: string, read: () => PromiseLike<T>): Promise<T> {
    const first = await read();
    if (!isMissingTable(first.error)) return first;
    try {
      await this.openEngineStore(companyId);
    } catch {
      throw new RecordsNotReady(ENGINE_NOT_ANSWERING_WORDS);
    }
    const second = await read();
    if (isMissingTable(second.error)) throw new RecordsNotReady(RECORDS_NOT_READY_WORDS);
    return second;
  }

  async getChat(companyId: string, chatId: string): Promise<DoorChat | null> {
    const { data, error } = await this.client
      .from('chats')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', chatId)
      .maybeSingle();
    if (error) throw new Error('chat could not be read');
    if (!data) return null;
    const chat = dbChat(data as Record<string, unknown>);
    if (chat.company_id !== companyId) throw new Error('chat belongs to another company');
    return chat;
  }

  async createChat(row: DoorChat): Promise<{ chat: DoorChat; created: boolean }> {
    const insert = {
      id: row.chat_id,
      company_id: row.company_id,
      title: row.title,
      state: row.state,
      last_activity_at: row.last_activity_at,
      hidden: row.hidden,
      created_at: row.created_at,
      updated_at: row.created_at,
    };
    const { data, error } = await this.client.from('chats').insert(insert).select('*').single();
    if (!error && data) return { chat: dbChat(data as Record<string, unknown>), created: true };
    if (!isUniqueViolation(error as DbError)) throw new Error('chat could not be created');
    const existing = await this.getChat(row.company_id, row.chat_id);
    if (!existing) throw new Error('chat conflicted with a row that could not be read');
    return { chat: existing, created: false };
  }

  async updateChat(
    companyId: string,
    chatId: string,
    patch: { state?: DoorChatState; last_activity_at?: string },
  ): Promise<DoorChat | null> {
    const update: Record<string, unknown> = {};
    if (patch.state !== undefined) update.state = patch.state;
    if (patch.last_activity_at !== undefined) update.last_activity_at = patch.last_activity_at;
    if (Object.keys(update).length === 0) return this.getChat(companyId, chatId);
    update.updated_at = patch.last_activity_at ?? new Date().toISOString();
    const { data, error } = await this.client
      .from('chats')
      .update(update)
      .eq('company_id', companyId)
      .eq('id', chatId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error('chat could not be updated');
    if (!data) return null;
    const chat = dbChat(data as Record<string, unknown>);
    if (chat.company_id !== companyId) throw new Error('chat belongs to another company');
    return chat;
  }

  async listTurns(companyId: string, chatId: string): Promise<DoorTurn[]> {
    const { data, error } = await this.client
      .from('turns')
      .select('*')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('seq', { ascending: true });
    if (error) throw new Error('turns could not be read');
    return ((data ?? []) as Record<string, unknown>[]).map((row) => {
      const turn = dbTurn(row);
      if (turn.company_id !== companyId) throw new Error('turn belongs to another company');
      return turn;
    });
  }

  async findTurnByRequestKey(companyId: string, requestKey: string): Promise<DoorTurn | null> {
    const { data, error } = await this.client
      .from('turns')
      .select('*')
      .eq('company_id', companyId)
      .eq('request_key', requestKey)
      .maybeSingle();
    if (error) throw new Error('turn could not be read');
    if (!data) return null;
    const turn = dbTurn(data as Record<string, unknown>);
    if (turn.company_id !== companyId) throw new Error('turn belongs to another company');
    return turn;
  }

  async appendTurn(input: DoorTurnInput): Promise<{ turn: DoorTurn; created: boolean }> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const turns = await this.listTurns(input.company_id, input.chat_id);
      const seq = input.seq ?? turns.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
      const row = {
        id: input.turn_id,
        company_id: input.company_id,
        chat_id: input.chat_id,
        seq,
        role: input.role,
        text: input.text,
        page_ref: input.page_ref,
        request_key: input.request_key,
        edited_from_id: input.edited_from_id,
        origin_tag: input.origin_tag,
        created_at: input.created_at,
      };
      const { data, error } = await this.client.from('turns').insert(row).select('*').single();
      if (!error && data) return { turn: dbTurn(data as Record<string, unknown>), created: true };
      if (!isUniqueViolation(error as DbError)) throw new Error('turn could not be stored');
      if (input.request_key !== null) {
        const existing = await this.findTurnByRequestKey(input.company_id, input.request_key);
        if (existing) return { turn: existing, created: false };
      }
      const err = error as DbError;
      if (!/seq/i.test(err?.message ?? '') && attempt >= 2) throw new Error('turn could not be stored');
    }
    throw new Error('turn could not be stored');
  }

  async listChatRunIds(companyId: string, chatId: string): Promise<string[]> {
    const { data, error } = await this.client
      .from('chat_campaign_links')
      .select('company_id, chat_id, run_id')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .order('linked_at', { ascending: true });
    if (error) throw new Error('chat links could not be read');
    const runIds: string[] = [];
    for (const raw of (data ?? []) as Record<string, unknown>[]) {
      if (raw.company_id !== companyId) throw new Error('chat link belongs to another company');
      if (typeof raw.run_id === 'string' && !runIds.includes(raw.run_id)) runIds.push(raw.run_id);
    }
    return runIds;
  }

  async linkChatRun(companyId: string, chatId: string, runId: string): Promise<void> {
    const { error } = await this.client
      .from('chat_campaign_links')
      .insert({ company_id: companyId, chat_id: chatId, run_id: runId });
    if (error && !isUniqueViolation(error as DbError)) throw new Error('chat link could not be stored');
  }

  async getWaitingQuestion(companyId: string, chatId: string): Promise<DoorWaitingQuestion | null> {
    const { data, error } = await this.client
      .from('jobs')
      .select('payload')
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .eq('kind', 'turn')
      .eq('state', 'waiting')
      .eq('waiting_on', 'owner')
      .order('sort_seq', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error('waiting question could not be read');
    if (!data) return null;
    const payload = (data as { payload?: unknown }).payload;
    // Written by the job runner when a turn stops at a question (lib/job-runner.ts).
    const question = isObject(payload) ? payload.waiting_question : null;
    if (!isObject(question)) return null;
    const questionId = question.question_id;
    const choices = question.choices;
    if (typeof questionId !== 'string' || !Array.isArray(choices)) return null;
    const lines = choices.filter((choice): choice is string => typeof choice === 'string');
    return { question_id: questionId, choices: lines };
  }

  // The answer is its own turn, so the turn that asked is over. Should this write
  // fail, the job runner ends it when the answer's turn starts.
  async clearWaitingQuestion(companyId: string, chatId: string): Promise<void> {
    await this.client
      .from('jobs')
      .update({ state: 'done', waiting_on: null, reason: null, updated_at: new Date().toISOString() })
      .eq('company_id', companyId)
      .eq('chat_id', chatId)
      .eq('kind', 'turn')
      .eq('state', 'waiting')
      .eq('waiting_on', 'owner');
  }

  async listEvents(companyId: string): Promise<DoorEvent[]> {
    const { data, error } = await readAllRows((from, to) =>
      this.readEngineTable(companyId, () => this.client
        .schema(ENGINE_SCHEMA).from('events')
        .select('client_id, event_id, run_id, seq, text')
        .eq('client_id', companyId)
        .order('seq', { ascending: true })
        .range(from, to)),
    );
    if (error) throw new Error('events could not be read');
    return (data as Record<string, unknown>[]).map((row) => {
      if (String(row.client_id) !== companyId) throw new Error('event belongs to another company');
      return {
        event_id: String(row.event_id),
        company_id: String(row.client_id),
        run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
        seq: Number(row.seq),
        text: String(row.text),
      };
    });
  }

  private dbOwnerLink(row: Record<string, unknown>): DoorOwnerLink {
    return {
      link_id: String(row.id),
      company_id: String(row.company_id),
      box_id: String(row.created_by),
      link_hash: String(row.code_hash),
      created_at: contractTime(row.created_at),
      expires_at: contractTime(row.expires_at),
      used_at: contractTimeOrNull(row.used_at),
    };
  }

  async getOwnerLinkByHash(linkHash: string): Promise<DoorOwnerLink | null> {
    const { data, error } = await this.client
      .from('pairing_codes')
      .select('*')
      .eq('code_hash', linkHash)
      .maybeSingle();
    if (error) throw new Error('owner link could not be read');
    return data ? this.dbOwnerLink(data as Record<string, unknown>) : null;
  }

  async insertOwnerLink(row: DoorOwnerLink): Promise<{ link: DoorOwnerLink; created: boolean }> {
    // Owner links live in the existing one-time code table with their own hash
    // prefix, so a pairing code and an owner link can never be swapped.
    const insert = {
      company_id: row.company_id,
      code_hash: row.link_hash,
      created_by: row.box_id,
      created_at: row.created_at,
      expires_at: row.expires_at,
      used_at: null,
      used_by_box_id: null,
    };
    const { data, error } = await this.client.from('pairing_codes').insert(insert).select('*').single();
    if (!error && data) return { link: this.dbOwnerLink(data as Record<string, unknown>), created: true };
    if (!isUniqueViolation(error as DbError)) throw new Error('owner link could not be stored');
    const existing = await this.getOwnerLinkByHash(row.link_hash);
    if (!existing) throw new Error('owner link conflicted with a row that could not be read');
    return { link: existing, created: false };
  }

  async consumeOwnerLink(
    linkHash: string,
    nowIso: string,
  ): Promise<{ ok: true; link: DoorOwnerLink } | { ok: false; reason: 'unknown' | 'used' | 'expired' }> {
    const { data, error } = await this.client
      .from('pairing_codes')
      .update({ used_at: nowIso })
      .eq('code_hash', linkHash)
      .is('used_at', null)
      .gt('expires_at', nowIso)
      .select('*');
    if (error) throw new Error('owner link could not be claimed');
    const rows = (data ?? []) as Record<string, unknown>[];
    if (rows.length === 1) return { ok: true, link: this.dbOwnerLink(rows[0]) };
    if (rows.length > 1) throw new Error('owner link matched more than one row');
    const existing = await this.getOwnerLinkByHash(linkHash);
    if (!existing) return { ok: false, reason: 'unknown' };
    if (existing.used_at !== null) return { ok: false, reason: 'used' };
    return { ok: false, reason: 'expired' };
  }

  async getCompanyOwner(companyId: string): Promise<string | null> {
    const { data, error } = await this.client
      .from('memberships')
      .select('user_id')
      .eq('company_id', companyId)
      .eq('role', 'owner')
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error('company owner could not be read');
    return data ? String((data as { user_id: unknown }).user_id) : null;
  }

  async importedMove(companyId: string): Promise<string | null> {
    const { data, error } = await this.client
      .from('companies')
      .select('campaigns_move_digest')
      .eq('company_id', companyId)
      .maybeSingle();
    if (error || !data) throw new Error('the company could not be read');
    const digest = (data as { campaigns_move_digest?: unknown }).campaigns_move_digest;
    return typeof digest === 'string' ? digest : null;
  }

  async importCampaigns(companyId: string, file: MoveFile, nowIso: string): Promise<void> {
    await this.storeCampaigns(companyId, file, nowIso);
    const { error } = await this.client
      .from('companies')
      .update({ campaigns_moved_at: nowIso, campaigns_move_digest: file.digest })
      .eq('company_id', companyId);
    if (error) throw new Error('the company could not be marked as moved in');
  }

  private async storeCampaigns(companyId: string, file: MoveFile, nowIso: string): Promise<void> {
    const { data: top, error: topError } = await this.readEngineTable(companyId, () => this.client
      .schema(ENGINE_SCHEMA).from('records')
      .select('seq')
      .eq('client_id', companyId)
      .order('seq', { ascending: false })
      .limit(1)
      .maybeSingle());
    if (topError) throw new Error('campaigns could not be read');
    let seq = top ? Number((top as { seq: unknown }).seq) : 0;
    // A company that went back to its box and comes again has stamps already; the engine reads the newest.
    const { data: stamps, error: stampError } = await readAllRows((from, to) => this.client
      .schema(ENGINE_SCHEMA).from('records')
      .select('record_id, revision')
      .eq('client_id', companyId)
      .eq('kind', 'campaign_move')
      .order('revision', { ascending: true })
      .order('record_id', { ascending: true })
      .range(from, to));
    if (stampError) throw new Error('campaigns could not be read');
    const stamped = new Map((stamps as Record<string, unknown>[]).map((row) => [String(row.record_id), Number(row.revision)]));
    const rows: Record<string, unknown>[] = [];
    const row = (kind: string, recordId: string, runId: string | null, revision: number, body: unknown) =>
      rows.push({ client_id: companyId, kind, record_id: recordId, revision, seq, run_id: runId, text: canonicalJson(body) });
    const stamp = (recordId: string, runId: string | null, scope: DoorCampaign) => {
      const revision = (stamped.get(recordId) ?? 0) + 1;
      seq += 1;
      row('campaign_move', recordId, runId, revision, {
        schema_version: '1.0',
        client_id: companyId,
        workspace_id: scope.workspace_id ?? companyId,
        location_id: scope.location_id ?? 'not-connected',
        run_id: runId,
        kind: 'campaign_move',
        record_id: recordId,
        revision,
        body: { state: 'moved', from: 'box', to: 'app', digest: file.digest, exported_at: file.exported_at, at: nowIso },
      });
    };
    for (const record of file.campaigns) {
      const runId = String(record.run_id);
      // The engine refuses the next change of a record whose revisions do not run from 1 without a gap.
      seq += 1;
      for (let revision = 1; revision <= Number(record.revision); revision += 1) {
        row('campaign', runId, runId, revision, { ...record, revision });
      }
      stamp(runId, runId, record);
    }
    if (stamped.has(COMPANY_MARK)) stamp(COMPANY_MARK, null, {});
    if (rows.length === 0) return;
    // One statement, so a company is never moved in by half.
    const { error } = await this.client
      .schema(ENGINE_SCHEMA).from('records')
      .upsert(rows, { onConflict: 'client_id,kind,record_id,revision', ignoreDuplicates: true });
    if (error) throw new Error('campaigns could not be stored');
  }

  async exportCampaigns(companyId: string): Promise<DoorCampaign[]> {
    const { data, error } = await readAllRows((from, to) => this.readEngineTable(companyId, () => this.client
      .schema(ENGINE_SCHEMA).from('records')
      .select('record_id, revision, seq, text')
      .eq('client_id', companyId)
      .eq('kind', 'campaign')
      .order('record_id', { ascending: true })
      .order('revision', { ascending: false })
      .range(from, to)));
    if (error) throw new Error('campaigns could not be read');
    const seen = new Map<string, DoorCampaign>();
    for (const raw of (data ?? []) as Record<string, unknown>[]) {
      const recordId = String(raw.record_id);
      if (seen.has(recordId)) continue;
      const parsed = JSON.parse(String(raw.text)) as unknown;
      if (!isObject(parsed)) throw new Error('a stored campaign is not an object');
      seen.set(recordId, parsed);
    }
    return [...seen.keys()].sort().map((runId) => seen.get(runId) as DoorCampaign);
  }

  async staysInApp(companyId: string): Promise<{ pages: number; quizzes: number }> {
    const count = async (kind: string): Promise<number> => {
      const { data, error } = await readAllRows((from, to) => this.readEngineTable(companyId, () => this.client
        .schema(ENGINE_SCHEMA).from('records')
        .select('record_id')
        .eq('client_id', companyId)
        .eq('kind', kind)
        .order('record_id', { ascending: true })
        .order('revision', { ascending: true })
        .range(from, to)));
      if (error) throw new Error('records could not be read');
      return new Set((data as Record<string, unknown>[]).map((row) => row.record_id)).size;
    };
    return { pages: await count('page_revision'), quizzes: await count('quiz') };
  }

  // The engine gives up the campaigns in one transaction of its own store, where it alone knows its writers and jobs.
  // The company's row follows; a cut between the two is finished by the same call again.
  async handBack(companyId: string, file: MoveFile): Promise<string | null> {
    let answer: unknown;
    try {
      answer = await this.engineHandOver(companyId, file);
    } catch {
      throw new RecordsNotReady(ENGINE_NOT_ANSWERING_WORDS);
    }
    const said = isObject(answer) ? answer : {};
    if (said.state === 'refused') return String(said.message);
    if (said.state !== 'done') throw new RecordsNotReady(ENGINE_NOT_ANSWERING_WORDS);
    const { error } = await this.client
      .from('companies')
      .update({ app_on: false, campaigns_moved_at: null, campaigns_move_digest: WENT_BACK + file.digest })
      .eq('company_id', companyId);
    if (error) throw new Error('the company could not be marked as moved back');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

export function getDoorsDeps(): DoorsDeps | null {
  const auth = getAuthDeps();
  const admin = readSupabaseAdminEnv();
  if (!auth || !admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    boxes: auth.store,
    store: new SupabaseDoorStore(client),
    jobs: new SupabaseJobStore({ client }),
    appAddress: auth.appAddress,
    ownerLinkSecret: process.env.UFA_OWNER_LINK_SECRET,
    issuer: auth.issuer,
    now: auth.now,
  };
}

// ---------------------------------------------------------------------------
// The six calls
// ---------------------------------------------------------------------------

async function findJobByRequestKey(jobs: JobStore, companyId: string, requestKey: string): Promise<JobRow | null> {
  const jobsForCompany = await jobs.listJobs({ company_id: companyId });
  return jobsForCompany.find((job) => job.request_key === requestKey) ?? null;
}

type CallContext = {
  deps: DoorsDeps;
  companyId: string;
  box: PairedBoxRow;
  keeper: KeeperStatus;
  nowMs: number;
  nowIso: string;
};

function okBody(
  ctx: CallContext,
  call: { call: DoorCallName; request_key: string; door: string },
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: true,
    call: call.call,
    request_key: call.request_key,
    door: call.door,
    company_id: ctx.companyId,
    ...fields,
    ...keeperFields(ctx.keeper),
  };
}

function startChatPayload(call: { door: string }, turnId: string, pageRef: string | null): Record<string, unknown> {
  return { door_call: 'start_chat', door: call.door, turn_id: turnId, page_ref: pageRef };
}

function answerPayload(
  call: { door: string },
  turnId: string,
  questionId: string,
  choiceIndex: number | null,
): Record<string, unknown> {
  return {
    door_call: 'answer_question',
    door: call.door,
    turn_id: turnId,
    question_id: questionId,
    choice_index: choiceIndex,
  };
}

type StartChatCall = Extract<z.infer<typeof interfaceCallSchema>, { call: 'start_chat' }>;

async function handleStartChat(ctx: CallContext, call: StartChatCall): Promise<Response> {
  const { deps, companyId, nowMs, nowIso } = ctx;
  const nowDate = new Date(nowMs);
  const existingJob = await findJobByRequestKey(deps.jobs, companyId, call.request_key);
  if (existingJob && existingJob.payload.door_call !== 'start_chat') {
    return refuse('door_request_key_reused', 'That request key was already used for another call.', 409);
  }
  const existingTurn = await deps.store.findTurnByRequestKey(companyId, call.request_key);
  if (existingTurn) {
    if (
      existingTurn.role !== 'owner' ||
      existingTurn.text !== call.words ||
      (existingTurn.page_ref ?? null) !== call.page_ref ||
      (call.chat_id !== null && call.chat_id !== existingTurn.chat_id)
    ) {
      return refuse('door_request_key_reused', 'That request key was already used for different words.', 409);
    }
    const chat = await deps.store.getChat(companyId, existingTurn.chat_id);
    if (!chat) return refuse('door_chat_not_found', 'That chat is not in this company.', 404);
    let job = existingJob;
    if (!job) {
      const created = await createJob(
        deps.jobs,
        {
          company_id: companyId,
          kind: 'turn',
          request_key: call.request_key,
          chat_id: chat.chat_id,
          payload: startChatPayload(call, existingTurn.turn_id, existingTurn.page_ref),
        },
        nowDate,
      );
      job = created.job;
    }
    return jsonResponse(
      okBody(ctx, call, {
        chat_id: chat.chat_id,
        turn_id: existingTurn.turn_id,
        job_id: job.job_id,
        job_state: job.state,
      }),
    );
  }

  let chat: DoorChat;
  if (call.chat_id !== null) {
    const found = await deps.store.getChat(companyId, call.chat_id);
    if (!found) return refuse('door_chat_not_found', 'That chat is not in this company.', 404);
    chat = found;
  } else {
    const chatId = chatIdForRequest(companyId, call.request_key);
    const created = await deps.store.createChat({
      chat_id: chatId,
      company_id: companyId,
      title: titleFromFirstMessage(call.words),
      state: 'working',
      last_activity_at: nowIso,
      hidden: false,
      created_at: nowIso,
    });
    if (created.chat.company_id !== companyId) {
      throw new Error('chat belongs to another company');
    }
    chat = created.chat;
    // A command handed over from the box names its campaign, or a page of it, here; the agent works on the chat's campaign.
    if (call.page_ref !== null) {
      const ref = call.page_ref;
      const run = (await deps.store.exportCampaigns(companyId))
        .map((record) => String(record.run_id))
        .filter((runId) => ref === runId || ref.startsWith(`${runId}:`))
        .sort((a, b) => b.length - a.length)[0];
      if (run) await deps.store.linkChatRun(companyId, chat.chat_id, run);
    }
  }

  const appended = await deps.store.appendTurn({
    turn_id: randomUUID(),
    company_id: companyId,
    chat_id: chat.chat_id,
    role: 'owner',
    text: call.words,
    page_ref: call.page_ref,
    request_key: call.request_key,
    edited_from_id: null,
    origin_tag: originTagForChat(chat.chat_id),
    created_at: nowIso,
  });
  if (
    !appended.created &&
    (appended.turn.text !== call.words ||
      (appended.turn.page_ref ?? null) !== call.page_ref ||
      appended.turn.chat_id !== chat.chat_id)
  ) {
    return refuse('door_request_key_reused', 'That request key was already used for different words.', 409);
  }

  const { job } = await createJob(
    deps.jobs,
    {
      company_id: companyId,
      kind: 'turn',
      request_key: call.request_key,
      chat_id: chat.chat_id,
      payload: startChatPayload(call, appended.turn.turn_id, call.page_ref),
    },
    nowDate,
  );
  if (job.chat_id !== chat.chat_id || job.kind !== 'turn' || job.payload.door_call !== 'start_chat') {
    return refuse('door_request_key_reused', 'That request key was already used for another call.', 409);
  }
  if (appended.created) {
    await deps.store.updateChat(companyId, chat.chat_id, { state: 'working', last_activity_at: nowIso });
  }
  return jsonResponse(
    okBody(ctx, call, {
      chat_id: chat.chat_id,
      turn_id: appended.turn.turn_id,
      job_id: job.job_id,
      job_state: job.state,
    }),
  );
}

type ReadChatCall = Extract<z.infer<typeof interfaceCallSchema>, { call: 'read_chat' }>;

async function handleReadChat(ctx: CallContext, call: ReadChatCall): Promise<Response> {
  const { deps, companyId } = ctx;
  const chat = await deps.store.getChat(companyId, call.chat_id);
  if (!chat) return refuse('door_chat_not_found', 'That chat is not in this company.', 404);
  const turns = await deps.store.listTurns(companyId, call.chat_id);
  const runIds = await deps.store.listChatRunIds(companyId, call.chat_id);
  const origin = originTagForChat(chat.chat_id);
  const events = await deps.store.listEvents(companyId);
  const cards: unknown[] = [];
  const chatEvents: ThreadEvent[] = [];
  for (const event of events) {
    const parsed = JSON.parse(event.text) as unknown;
    if (!isObject(parsed) || !isObject(parsed.origin) || parsed.origin.ref !== origin) continue;
    // What the agent says is stored even before the chat has a campaign.
    const threadEvent = normalizeThreadEvent(liftChatEvent(parsed), chat.chat_id);
    if (threadEvent) chatEvents.push(threadEvent);
    if (parsed.event_type === 'card' && event.run_id !== null && runIds.includes(event.run_id)) cards.push(parsed);
  }
  const latestOwner = [...turns].reverse().find((turn) => turn.role === 'owner') ?? null;
  // The agent's words are the engine's events, never a stored turn.
  const agentTurnId =
    [...chatEvents].reverse().find((event) => event.turn_id !== null && agentWordsForTurn([event], event.turn_id))?.turn_id ?? null;
  const waiting = await deps.store.getWaitingQuestion(companyId, call.chat_id);
  const chatRecord = chatRecordFromRow(
    {
      id: chat.chat_id,
      company_id: chat.company_id,
      title: chat.title,
      state: chat.state,
      last_activity_at: chat.last_activity_at,
      hidden: chat.hidden,
      created_at: chat.created_at,
    },
    runIds,
  );
  return jsonResponse(
    okBody(ctx, call, {
      chat: chatRecord,
      latest_owner_words: latestOwner ? latestOwner.text : null,
      latest_agent_words: agentTurnId ? agentWordsForTurn(chatEvents, agentTurnId) : null,
      latest_turn_id: turns.at(-1)?.turn_id ?? null,
      waiting_question: waiting,
      cards,
    }),
  );
}

type AnswerQuestionCall = Extract<z.infer<typeof interfaceCallSchema>, { call: 'answer_question' }>;

async function handleAnswerQuestion(ctx: CallContext, call: AnswerQuestionCall): Promise<Response> {
  const { deps, companyId, nowMs, nowIso } = ctx;
  const nowDate = new Date(nowMs);
  const existingJob = await findJobByRequestKey(deps.jobs, companyId, call.request_key);
  if (existingJob && existingJob.payload.door_call !== 'answer_question') {
    return refuse('door_request_key_reused', 'That request key was already used for another call.', 409);
  }
  const existingTurn = await deps.store.findTurnByRequestKey(companyId, call.request_key);
  if (existingTurn) {
    if (
      existingTurn.role !== 'owner' ||
      existingTurn.text !== call.answer ||
      existingTurn.chat_id !== call.chat_id ||
      (existingJob !== null && existingJob.payload.question_id !== call.question_id)
    ) {
      return refuse('door_request_key_reused', 'That request key was already used for a different answer.', 409);
    }
    let job = existingJob;
    if (!job) {
      const created = await createJob(
        deps.jobs,
        {
          company_id: companyId,
          kind: 'turn',
          request_key: call.request_key,
          chat_id: call.chat_id,
          payload: answerPayload(call, existingTurn.turn_id, call.question_id, call.choice_index),
        },
        nowDate,
      );
      job = created.job;
    }
    return jsonResponse(
      okBody(ctx, call, {
        chat_id: call.chat_id,
        question_id: call.question_id,
        turn_id: existingTurn.turn_id,
        job_id: job.job_id,
        job_state: job.state,
      }),
    );
  }

  const chat = await deps.store.getChat(companyId, call.chat_id);
  if (!chat) return refuse('door_chat_not_found', 'That chat is not in this company.', 404);
  const waiting = await deps.store.getWaitingQuestion(companyId, call.chat_id);
  if (!waiting || waiting.question_id !== call.question_id) {
    return refuse('door_question_not_waiting', 'That question is not waiting for an answer in this chat.', 409);
  }
  if (call.choice_index !== null && call.choice_index >= waiting.choices.length) {
    return refuse('door_choice_out_of_range', 'That choice is not one of the choices offered.', 400);
  }

  const appended = await deps.store.appendTurn({
    turn_id: randomUUID(),
    company_id: companyId,
    chat_id: call.chat_id,
    role: 'owner',
    text: call.answer,
    page_ref: null,
    request_key: call.request_key,
    edited_from_id: null,
    origin_tag: originTagForChat(call.chat_id),
    created_at: nowIso,
  });
  if (
    !appended.created &&
    (appended.turn.text !== call.answer || appended.turn.chat_id !== call.chat_id || appended.turn.role !== 'owner')
  ) {
    return refuse('door_request_key_reused', 'That request key was already used for a different answer.', 409);
  }
  const { job } = await createJob(
    deps.jobs,
    {
      company_id: companyId,
      kind: 'turn',
      request_key: call.request_key,
      chat_id: call.chat_id,
      payload: answerPayload(call, appended.turn.turn_id, call.question_id, call.choice_index),
    },
    nowDate,
  );
  if (job.chat_id !== call.chat_id || job.payload.door_call !== 'answer_question') {
    return refuse('door_request_key_reused', 'That request key was already used for another call.', 409);
  }
  if (appended.created) {
    await deps.store.updateChat(companyId, call.chat_id, { state: 'working', last_activity_at: nowIso });
    await deps.store.clearWaitingQuestion(companyId, call.chat_id);
  }
  return jsonResponse(
    okBody(ctx, call, {
      chat_id: call.chat_id,
      question_id: call.question_id,
      turn_id: appended.turn.turn_id,
      job_id: job.job_id,
      job_state: job.state,
    }),
  );
}

type OwnerLinkCall = Extract<z.infer<typeof interfaceCallSchema>, { call: 'owner_link' }>;

async function handleOwnerLink(ctx: CallContext, call: OwnerLinkCall): Promise<Response> {
  const { deps, companyId, box, nowMs, nowIso } = ctx;
  const secret = deps.ownerLinkSecret;
  if (!secret) return refuse('door_unavailable', 'Owner links are not available right now.', 503);
  const token = ownerLinkToken(companyId, box.id, call.request_key, secret);
  const linkHash = ownerLinkHash(token);
  let row = await deps.store.getOwnerLinkByHash(linkHash);
  if (!row) {
    const expiresAt = iso(nowMs + DOOR_OWNER_LINK_TTL_MS);
    const inserted = await deps.store.insertOwnerLink({
      link_id: ownerLinkId(companyId, box.id, call.request_key),
      company_id: companyId,
      box_id: box.id,
      link_hash: linkHash,
      created_at: nowIso,
      expires_at: expiresAt,
      used_at: null,
    });
    if (inserted.link.company_id !== companyId) throw new Error('owner link belongs to another company');
    row = inserted.link;
  }
  const link = `${trimBase(deps.appAddress)}${OPEN_LINK_ROUTE}?link=${encodeURIComponent(token)}`;
  return jsonResponse(
    okBody(ctx, call, {
      link,
      link_id: row.link_id,
      expires_at: row.expires_at,
      one_use: true,
      expires_in_seconds: Math.floor(DOOR_OWNER_LINK_TTL_MS / 1000),
    }),
  );
}

type ReadEventsCall = Extract<z.infer<typeof interfaceCallSchema>, { call: 'read_events' }>;

async function handleReadEvents(ctx: CallContext, call: ReadEventsCall): Promise<Response> {
  const { deps, companyId } = ctx;
  const events = await deps.store.listEvents(companyId);
  let afterIndex = -1;
  if (call.after !== null) {
    afterIndex = events.findIndex((event) => event.event_id === call.after);
    if (afterIndex === -1) {
      return refuse('door_after_not_found', 'That point is not an event of this company.', 400);
    }
  }
  const later = events
    .slice(afterIndex + 1)
    .filter((event) => call.run_id === null || event.run_id === call.run_id);
  const parsed = later.map((event) => JSON.parse(event.text) as unknown);
  const nextAfter = later.length > 0 ? later[later.length - 1].event_id : call.after;
  return jsonResponse(
    okBody(ctx, call, {
      events: parsed,
      next_after: nextAfter,
    }),
  );
}

// shortcut: every earlier revision is stored as a full row; raise it when a real campaign has more.
const MAX_MOVED_REVISION = 5000;

type TransferCampaignCall = Extract<z.infer<typeof interfaceCallSchema>, { call: 'transfer_campaign' }>;

async function handleTransferCampaign(ctx: CallContext, call: TransferCampaignCall): Promise<Response> {
  const { deps, companyId, nowIso } = ctx;
  if (call.direction === 'export') {
    const campaigns = await deps.store.exportCampaigns(companyId);
    // The box cannot name a campaign it never had, so it asks for 'none': the file always holds every campaign.
    if (call.run_id !== 'none' && !campaigns.some((record) => record.run_id === call.run_id)) {
      return refuse('door_campaign_not_found', 'That campaign is not in this company.', 404);
    }
    const unsigned: Omit<MoveFile, 'digest'> = {
      version: 1,
      from: 'app',
      to: 'box',
      company_id: companyId,
      exported_at: nowIso,
      campaigns,
    };
    const file = moveFileSchema.parse({ ...unsigned, digest: moveFileDigest(unsigned) });
    const stays = await deps.store.staysInApp(companyId);
    return jsonResponse(okBody(ctx, call, { direction: 'export', run_id: call.run_id, move_file: file, stays }));
  }

  const file = call.move_file;
  if (file === null) {
    return refuse('door_move_file_missing', 'An import carries a move file.', 400);
  }
  if (file.company_id !== companyId) {
    return refuse('door_move_file_company', 'The move file names another company.', 403);
  }
  const { digest: givenDigest, ...unsigned } = file;
  if (moveFileDigest(unsigned) !== givenDigest) {
    return refuse('door_move_file_digest', 'The move file digest does not match its contents.', 400);
  }
  for (const record of file.campaigns) {
    const runId = record.run_id;
    if (typeof runId !== 'string' || !idSchema.safeParse(runId).success) {
      return refuse('door_move_file_malformed', 'A campaign in the move file has no valid run_id.', 400);
    }
    if (record.client_id !== undefined && record.client_id !== companyId) {
      return refuse('door_move_file_company', 'A campaign in the move file names another company.', 403);
    }
    const revision = record.revision;
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 || revision > MAX_MOVED_REVISION) {
      return refuse('door_move_file_malformed', 'A campaign in the move file has no usable revision.', 400);
    }
  }
  // A box with no campaign sends an empty file: the company is moved in with nothing to carry.
  if (file.campaigns.length > 0 && !file.campaigns.some((record) => record.run_id === call.run_id)) {
    return refuse('door_campaign_not_found', 'The move file does not hold that campaign.', 400);
  }
  const answer = () =>
    jsonResponse(
      okBody(ctx, call, {
        direction: 'import',
        run_id: call.run_id,
        imported_run_ids: file.campaigns.map((record) => String(record.run_id)),
        campaign_count: file.campaigns.length,
      }),
    );
  // The box sends the app's own file back: it holds these campaigns now, and asks the app to give them up.
  if (file.from === 'app') {
    const jobs = await deps.jobs.listJobs({ company_id: companyId, states: ['queued', 'running'] });
    const no = jobs.length > 0 ? STILL_WORKING_WORDS : await deps.store.handBack(companyId, file);
    return no === null ? answer() : refuse('door_move_back_refused', no, 409);
  }
  // The same file again is already here, and the app may have changed those campaigns since.
  const before = await deps.store.importedMove(companyId);
  if (before !== file.digest) {
    const here = new Map((await deps.store.exportCampaigns(companyId)).map((record) => [record.run_id, record]));
    const other = file.campaigns.find((record) => {
      const kept = here.get(record.run_id);
      if (kept === undefined || canonicalJson(kept) === canonicalJson(record)) return false;
      // While the company was back on its box, only the box could change it.
      return !(before?.startsWith(WENT_BACK) && Number(kept.revision) < Number(record.revision));
    });
    if (other) {
      return refuse(
        'door_campaign_differs',
        `The app already has campaign ${String(other.run_id)} with other content. Nothing was overwritten.`,
        409,
      );
    }
    await deps.store.importCampaigns(companyId, file, nowIso);
  }
  return answer();
}

// ---------------------------------------------------------------------------
// The handler: verify transport signature and time, parse the frozen contract
// call, rate limit per company and door, then dispatch. The company is always
// the paired box's company and never comes from the body.
// ---------------------------------------------------------------------------

type AuthorisedCall =
  | { ok: true; box: PairedBoxRow; call: z.infer<typeof interfaceCallSchema>; nowMs: number }
  | { ok: false; response: Response };

async function authoriseDoorRequest(
  request: Request,
  getDeps: () => DoorsDeps | null,
): Promise<AuthorisedCall | { ok: false; response: Response }> {
  const boxId = (request.headers.get(DOOR_BOX_HEADER) ?? '').trim();
  const timestamp = (request.headers.get(DOOR_TIME_HEADER) ?? '').trim();
  const signature = (request.headers.get(DOOR_SIGNATURE_HEADER) ?? '').trim();
  if (!boxId || !timestamp || !signature) {
    return {
      ok: false,
      response: refuse('door_unsigned', 'The call is not signed. A paired box signs every call.', 401),
    };
  }
  const deps = getDeps();
  if (!deps) {
    return {
      ok: false,
      response: refuse('door_unavailable', 'The doors are not available right now.', 503),
    };
  }
  const nowMs = deps.now ? deps.now() : Date.now();
  if (!idSchema.safeParse(boxId).success) {
    return { ok: false, response: refuse('door_box_not_paired', 'That box is not paired with the app.', 403) };
  }
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(timestamp)) {
    return { ok: false, response: refuse('door_time_invalid', 'The call time is not a UTC time.', 400) };
  }
  const ageMs = nowMs - timestampMs;
  if (ageMs > DOOR_CALL_WINDOW_MS) {
    return {
      ok: false,
      response: refuse('door_too_old', 'The call is older than its time window.', 401),
    };
  }
  if (ageMs < -DOOR_FUTURE_SKEW_MS) {
    return { ok: false, response: refuse('door_not_yet_valid', 'The call time is in the future.', 401) };
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return { ok: false, response: refuse('door_call_malformed', 'Send one JSON call body.', 400) };
  }
  if (!isObject(rawBody)) {
    return { ok: false, response: refuse('door_call_malformed', 'Send one JSON call body.', 400) };
  }

  const box = await deps.boxes.getPairedBox(boxId);
  if (!box || box.revoked_at !== null) {
    return { ok: false, response: refuse('door_box_not_paired', 'That box is not paired with the app.', 403) };
  }
  const key = parseEd25519PublicKey(box.public_key);
  if (!key) {
    return { ok: false, response: refuse('door_box_not_paired', 'The paired box holds no usable public key.', 403) };
  }
  const signingText = doorSigningText({ box_id: box.id, timestamp, call: rawBody });
  if (!verifyEd25519Signature(key, signingText, signature)) {
    return {
      ok: false,
      response: refuse('door_wrong_signature', 'The signature is not valid for this call and box.', 401),
    };
  }

  if ('company_id' in rawBody) {
    return {
      ok: false,
      response: refuse('door_company_from_pairing', 'The company comes from the pairing, never from the body.', 400),
    };
  }
  const parsed = interfaceCallSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      response: refuse('door_call_malformed', 'The call is not one of the six version 1 calls.', 400),
    };
  }
  if (!(DOOR_CALLS as readonly string[]).includes(parsed.data.call)) {
    return {
      ok: false,
      response: refuse('door_call_malformed', 'The call is not one of the six version 1 calls.', 400),
    };
  }
  return { ok: true, box, call: parsed.data, nowMs };
}

export type DoorHandler = (request: Request) => Promise<Response>;

export function makeDoorHandler(getDeps: () => DoorsDeps | null): DoorHandler {
  return async function handleDoor(request: Request): Promise<Response> {
    try {
      const authorised = await authoriseDoorRequest(request, getDeps);
      if (!authorised.ok) return authorised.response;
      const { box, call, nowMs } = authorised;
      const deps = getDeps();
      if (!deps) {
        return refuse('door_unavailable', 'The doors are not available right now.', 503);
      }
      const limiter = deps.rateLimiter ?? sharedRateLimiter;
      const limit = limiter.hit(
        `${box.company_id}|${call.door}`,
        nowMs,
        DOOR_RATE_LIMIT_PER_MINUTE,
        DOOR_RATE_WINDOW_MS,
      );
      if (!limit.allowed) {
        return refuse('slow_down', SLOW_DOWN_WORDS, 429, {
          'retry-after': String(limit.retry_after_seconds),
        });
      }
      const keeper = await resolveKeeper(deps, box.company_id, nowMs);
      const ctx: CallContext = {
        deps,
        companyId: box.company_id,
        box,
        keeper,
        nowMs,
        nowIso: iso(nowMs),
      };
      switch (call.call) {
        case 'start_chat':
          return await handleStartChat(ctx, call);
        case 'read_chat':
          return await handleReadChat(ctx, call);
        case 'answer_question':
          return await handleAnswerQuestion(ctx, call);
        case 'owner_link':
          return await handleOwnerLink(ctx, call);
        case 'read_events':
          return await handleReadEvents(ctx, call);
        case 'transfer_campaign':
          return await handleTransferCampaign(ctx, call);
        default: {
          const never: never = call;
          void never;
          return refuse('door_call_malformed', 'The call is not one of the six version 1 calls.', 400);
        }
      }
    } catch (error) {
      if (error instanceof RecordsNotReady) return refuse('door_unavailable', error.message, 503);
      return refuse('door_unavailable', 'The app could not answer this call right now.', 500);
    }
  };
}

// ---------------------------------------------------------------------------
// The open-link target: a one-use, ten-minute link trades for one session of
// the company's owner, as a top page with one first-party cookie (Design 1).
// ---------------------------------------------------------------------------

export type OpenLinkHandler = (request: Request) => Promise<Response>;

export function makeOpenLinkHandler(getDeps: () => DoorsDeps | null): OpenLinkHandler {
  return async function openLink(request: Request): Promise<Response> {
    try {
      let token = '';
      try {
        token = new URL(request.url).searchParams.get('link') ?? '';
      } catch {
        token = '';
      }
      if (token.length < 16 || token.length > 200 || !/^[A-Za-z0-9_-]+$/.test(token)) {
        return refuse('door_link_unknown', 'The link is not valid.', 401);
      }
      const deps = getDeps();
      if (!deps) return refuse('door_unavailable', 'The doors are not available right now.', 503);
      const nowMs = deps.now ? deps.now() : Date.now();
      const nowIso = iso(nowMs);
      const consumed = await deps.store.consumeOwnerLink(ownerLinkHash(token), nowIso);
      if (!consumed.ok) {
        if (consumed.reason === 'used') {
          return refuse('door_link_used', 'This link was used before.', 401);
        }
        if (consumed.reason === 'expired') {
          return refuse('door_link_expired', 'This link is older than ten minutes.', 401);
        }
        return refuse('door_link_unknown', 'This link is not known.', 401);
      }
      if (!deps.issuer) return refuse('door_unavailable', 'Sign-in is not available right now.', 503);
      const ownerId = await deps.store.getCompanyOwner(consumed.link.company_id);
      if (!ownerId) return refuse('door_link_unknown', 'This link is not known.', 401);
      let issued;
      try {
        issued = await deps.issuer.issueForOwner(ownerId, consumed.link.company_id);
      } catch {
        return refuse('door_unavailable', 'Sign-in is not available right now.', 503);
      }
      if (!issued.ok) {
        return refuse(
          'door_unavailable',
          issued.reason === 'unknown_owner'
            ? 'The owner of this company cannot be signed in.'
            : 'Sign-in is not available right now.',
          issued.reason === 'unknown_owner' ? 403 : 503,
        );
      }
      const built = buildSession({
        raw: issued.raw,
        companyId: consumed.link.company_id,
        ownerId,
        fallbackRole: 'owner',
        nowMs,
      });
      if (!built.ok) return refuse('door_link_refused', built.message, 403);
      return new Response(null, {
        status: 303,
        headers: {
          location: appBasePath(deps.appAddress),
          'cache-control': 'no-store',
          'set-cookie': serializeSessionCookie(built.session, nowMs),
        },
      });
    } catch {
      return refuse('door_unavailable', 'The app could not open this link right now.', 500);
    }
  };
}
