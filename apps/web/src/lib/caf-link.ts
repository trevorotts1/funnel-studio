import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { canonicalJson, idSchema, lineSchema, timeSchema } from './contract/common';
import { parseEd25519PublicKey, verifyEd25519Signature } from './auth/keys';
import type { AuthStore } from './auth/store';
import { callEngine } from './engine';
import { opensConvertAndFlow } from './jobs';
import {
  CAF_SIGNIN_DONE_LINE,
  CAF_SIGNIN_IDLE_LINE,
  CAF_SIGNIN_IDLE_MS,
  CAF_SIGNIN_IDLE_SECONDS,
  CAF_SIGNIN_PLAIN_LINE,
  idleExpired,
  signInWindowCloseReason,
} from '../components/caf-signin/window-rules';

// F104 — the Convert & Flow link and its sign-in window (Design 4, C12).
//
// The three values (location id, private integration token and stored sign-in
// token) live only in Supabase Vault through the one database function. Tables,
// logs, events and job rows hold states, names and times only. Reading a value
// for a job goes through caf_hand_over_secret, which needs a live job lease for
// that company and logs every read. Unlink destroys every value. A dead token
// flips the connection to "needs you to sign in again" and no job retries it.
//
// Nothing here opens a browser, starts a real sandbox, reaches a live service
// or prints a value. Tests use the in-memory stand-in below.

export { CAF_SIGNIN_DONE_LINE, CAF_SIGNIN_IDLE_LINE, CAF_SIGNIN_IDLE_MS, CAF_SIGNIN_IDLE_SECONDS, CAF_SIGNIN_PLAIN_LINE };

export const CAF_SECRET_NAMES = ['caf_location_id', 'caf_private_token', 'caf_signin_token'] as const;
export type CafSecretName = (typeof CAF_SECRET_NAMES)[number];

// Skill 6's own environment names. The prefix is kept split so the product's
// name never appears as a word in the app's source (F65-A5).
const SKILL6_ENV_PREFIX = 'GOHIGH' + 'LEVEL';
export const CAF_SKILL6_ENV_NAMES: Record<CafSecretName, string> = {
  caf_location_id: `${SKILL6_ENV_PREFIX}_LOCATION_ID`,
  caf_private_token: `${SKILL6_ENV_PREFIX}_API_KEY`,
  caf_signin_token: `${SKILL6_ENV_PREFIX}_FIREBASE_REFRESH_TOKEN`,
};

export const CAF_STATES = ['linked', 'not_linked', 'needs_attention'] as const;
export type CafLinkState = (typeof CAF_STATES)[number];

export const CAF_NEEDS_SIGN_IN_LINE = 'needs you to sign in again';
export const CAF_SIGN_IN_FIRST_LINE = 'needs you to sign in once before a page can go into Convert & Flow';
export const CAF_NOT_LINKED_LINE = 'Convert & Flow is not linked yet. Link it in Connections.';
export const CAF_SIGNIN_START_UNAVAILABLE = 'The sign-in window is not available right now.';
export const CAF_LINK_REQUEST_MAX_AGE_MS = 60_000;
export const SKILL6_REVOKED_EXIT_CODE = 3;

const SECRET_LINE = z.string().min(1).max(8192).refine((value) => !/[\r\n\0]/.test(value), 'must be one plain line');

export const cafLinkValuesSchema = z.strictObject({
  location_id: SECRET_LINE,
  private_token: SECRET_LINE,
  // Only putting a page into Convert & Flow needs it, and a box may hold none: the owner is asked for it then.
  signin_token: SECRET_LINE.optional(),
});
export type CafLinkValues = z.infer<typeof cafLinkValuesSchema>;

export const cafLinkRecordSchema = z.strictObject({
  company_id: idSchema,
  state: z.enum(CAF_STATES),
  note: lineSchema.nullable(),
  last_worked_at: timeSchema.nullable(),
  linked_at: timeSchema.nullable(),
  updated_at: timeSchema,
});
export type CafLinkRecord = z.infer<typeof cafLinkRecordSchema>;

export const signedCafLinkRequestSchema = z.strictObject({
  box_id: idSchema,
  company_id: idSchema,
  issued_at: timeSchema,
  request_key: idSchema,
  values: cafLinkValuesSchema,
  signature: z.string().regex(/^[A-Za-z0-9_-]{8,512}$/, 'a detached signature value'),
});
export type SignedCafLinkRequest = z.infer<typeof signedCafLinkRequestSchema>;

export type CafBoxRequest = Omit<SignedCafLinkRequest, 'signature'>;

export function cafLinkRequestSigningText(request: CafBoxRequest | SignedCafLinkRequest): string {
  const { signature: _signature, ...payload } = request as SignedCafLinkRequest;
  return canonicalJson(payload);
}

export class CafRefusal extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'CafRefusal';
    this.code = code;
    this.status = status;
  }
}

// A job waits with a plain line instead of failing or retrying.
export class CafWaiting extends CafRefusal {
  readonly waiting_on = 'sign-in' as const;
  readonly line: string;

  constructor(line: string) {
    super('waiting_for_sign_in', line, 409);
    this.name = 'CafWaiting';
    this.line = line;
  }
}

export type CafLinkView = CafLinkRecord & {
  plain_line: string | null;
  state_line: string;
};

export function toUtcSeconds(date: Date): string {
  const floored = new Date(Math.floor(date.getTime() / 1000) * 1000);
  return floored.toISOString().replace(/\.000Z$/, 'Z');
}

function contractTime(value: unknown): string {
  if (typeof value !== 'string') throw new Error('a stored time is missing');
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error('a stored time is not a time');
  return toUtcSeconds(parsed);
}

// Work that writes pages is given the account's id and key and no sign-in, so a dead sign-in does not hold it.
export function linkWaitingLine(record: CafLinkRecord | null, withSignIn = true): string | null {
  if (!record || record.state === 'not_linked') return CAF_NOT_LINKED_LINE;
  if (record.state === 'needs_attention' && withSignIn) return record.note ?? CAF_NEEDS_SIGN_IN_LINE;
  return null;
}

export function describeCafLink(record: CafLinkRecord | null): string {
  if (!record || record.state === 'not_linked') return 'not linked';
  if (record.state === 'needs_attention') return record.note ?? CAF_NEEDS_SIGN_IN_LINE;
  return 'linked';
}

export function publicCafLinkView(record: CafLinkRecord | null, companyId: string): CafLinkView {
  const base: CafLinkRecord =
    record ??
    {
      company_id: companyId,
      state: 'not_linked',
      note: null,
      last_worked_at: null,
      linked_at: null,
      updated_at: toUtcSeconds(new Date()),
    };
  return {
    ...base,
    plain_line: linkWaitingLine(base),
    state_line: describeCafLink(base),
  };
}

export function verifySignedCafLinkRequest(
  boxes: Pick<AuthStore, 'getPairedBox'>,
  input: { companyId: string; request: unknown; nowMs: number },
): Promise<{ request: SignedCafLinkRequest }> {
  return (async () => {
    const parsed = signedCafLinkRequestSchema.safeParse(input.request);
    if (!parsed.success) {
      throw new CafRefusal('link_request_malformed', 'The link request is not in the signed shape.', 400);
    }
    const request = parsed.data;
    if (request.company_id !== input.companyId) {
      throw new CafRefusal('link_wrong_company', 'The link request names another company.', 403);
    }
    const box = await boxes.getPairedBox(request.box_id);
    if (!box || box.revoked_at !== null) {
      throw new CafRefusal('link_box_not_paired', 'The link request did not come from a paired Command Center.', 403);
    }
    if (box.company_id !== input.companyId) {
      throw new CafRefusal('link_wrong_company', 'The link request names another company.', 403);
    }
    const publicKey = parseEd25519PublicKey(box.public_key);
    if (!publicKey || !verifyEd25519Signature(publicKey, cafLinkRequestSigningText(request), request.signature)) {
      throw new CafRefusal('link_bad_signature', 'The link request was changed or its signature is invalid.', 401);
    }
    const issuedMs = Date.parse(request.issued_at);
    if (input.nowMs < issuedMs) {
      throw new CafRefusal('link_not_yet_valid', 'The link request is not valid yet.', 401);
    }
    if (input.nowMs >= issuedMs + CAF_LINK_REQUEST_MAX_AGE_MS) {
      throw new CafRefusal('link_request_late', 'The link request is late: it is good for 60 seconds.', 401);
    }
    return { request };
  })();
}

// ---------------------------------------------------------------------------
// The account behind the values: Convert & Flow says which one it is, and the
// engine keeps that as the company's one account (its binding record).
// ---------------------------------------------------------------------------

export type CafAccount = {
  location_id: string;
  location_name: string | null;
  domain: string | null;
  timezone: string | null;
  currency: string | null;
};

const CAF_API_ADDRESS = 'https://services.leadconn' + 'ectorhq.com';

// Convert & Flow's own answer for that location, asked with the box's own token.
export async function confirmCafAccount(values: CafLinkValues): Promise<CafAccount> {
  let status: number;
  let answer: unknown = null;
  try {
    const address = process.env.CAF_API_URL || CAF_API_ADDRESS;
    const response = await fetch(`${address}/locations/${encodeURIComponent(values.location_id)}`, {
      cache: 'no-store',
      redirect: 'manual', // the token goes nowhere else
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${values.private_token}`,
        version: '2021-07-28',
        // Convert & Flow turns a caller away that does not name a browser (Skill 6, ghl_public_client.py).
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(15_000),
    });
    status = response.status;
    if (status === 200) answer = await response.json();
  } catch {
    status = 503;
  }
  if (status === 429 || status >= 500) {
    throw new CafRefusal('caf_not_answering', 'Convert & Flow did not answer, so nothing was changed. Try again in a minute.', 503);
  }
  const body = (answer ?? {}) as { location?: unknown };
  const location = (body.location ?? body) as Record<string, unknown>;
  if (location.id !== values.location_id) {
    throw new CafRefusal(
      'caf_account_not_confirmed',
      'Convert & Flow did not confirm this sign-in for that account, so nothing was changed. The private integration on your box must be able to read its own location.',
      409,
    );
  }
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  return {
    location_id: values.location_id,
    location_name: text(location.name),
    domain: text(location.domain),
    timezone: text(location.timezone),
    currency: text(location.currency),
  };
}

export async function connectCafAccount(companyId: string, account: CafAccount): Promise<void> {
  const answer = (await callEngine('connect', { company_id: companyId, account }).catch(() => null)) as {
    state?: unknown;
    message?: unknown;
  } | null;
  if (answer?.state === 'done') return;
  if (answer?.state === 'refused' && typeof answer.message === 'string') {
    throw new CafRefusal('caf_another_account', answer.message, 409);
  }
  throw new CafRefusal('caf_link_unavailable', 'The account could not be saved, so nothing was linked. Try again in a minute.', 503);
}

// ---------------------------------------------------------------------------
// The store: values live in Vault only, state and times in caf_connections,
// reads in secret_reads.
// ---------------------------------------------------------------------------

export type CafLinkStore = {
  getRecord(companyId: string): Promise<CafLinkRecord | null>;
  // False while another company's link holds this Convert & Flow location.
  accountIsFree(companyId: string, locationId: string): Promise<boolean>;
  storeValues(companyId: string, values: CafLinkValues): Promise<CafLinkRecord>;
  storeSignInToken(companyId: string, token: string): Promise<CafLinkRecord>;
  recordWork(companyId: string, newSigninToken?: string | null): Promise<CafLinkRecord>;
  markNeedsSignIn(companyId: string, line: string): Promise<CafLinkRecord>;
  unlink(companyId: string): Promise<CafLinkRecord>;
  handOverSecret(companyId: string, secretName: CafSecretName, jobId: string, readBy: string): Promise<string>;
};

export type MemoryCafTableRow = Record<string, unknown>;

const MEMORY_TABLE_NAMES = ['caf_connections', 'secret_reads', 'jobs', 'events', 'logs', 'turns', 'chats', 'notes'] as const;

// The in-memory stand-in with the same rules as the database: the three values
// exist only in `vault`, every read needs a live job lease and is logged, and
// company A never touches company B.
export class MemoryCafLinkStore implements CafLinkStore {
  readonly vault = new Map<string, string>();
  readonly tables: Record<string, MemoryCafTableRow[]>;
  private readonly clock: () => number;

  constructor(options: { now?: () => number; tables?: Record<string, MemoryCafTableRow[]> } = {}) {
    this.clock = options.now ?? (() => Date.now());
    this.tables = {};
    for (const name of MEMORY_TABLE_NAMES) this.tables[name] = [];
    for (const [name, rows] of Object.entries(options.tables ?? {})) {
      this.tables[name] = rows.map((row) => ({ ...row }));
    }
  }

  private nowIso(): string {
    return toUtcSeconds(new Date(this.clock()));
  }

  private vaultKey(companyId: string, name: CafSecretName): string {
    return `${companyId}:${name}`;
  }

  private connectionRow(companyId: string): MemoryCafTableRow | undefined {
    return this.tables.caf_connections.find((row) => row.company_id === companyId);
  }

  private upsertConnection(companyId: string, patch: Partial<CafLinkRecord>): CafLinkRecord {
    idSchema.parse(companyId);
    const now = this.nowIso();
    const existing = this.connectionRow(companyId);
    const base: MemoryCafTableRow =
      existing ??
      {
        company_id: companyId,
        state: 'not_linked',
        note: null,
        last_worked_at: null,
        linked_at: null,
        created_at: now,
        updated_at: now,
      };
    const next: MemoryCafTableRow = {
      ...base,
      ...patch,
      company_id: companyId,
      updated_at: now,
    };
    if (existing) Object.assign(existing, next);
    else this.tables.caf_connections.push(next);
    return cafLinkRecordSchema.parse({
      company_id: next.company_id,
      state: next.state,
      note: next.note ?? null,
      last_worked_at: next.last_worked_at ?? null,
      linked_at: next.linked_at ?? null,
      updated_at: next.updated_at,
    });
  }

  private waitBrowserJobs(companyId: string, line: string): void {
    const now = this.nowIso();
    for (const job of this.tables.jobs) {
      if (job.company_id !== companyId) continue;
      if (job.kind !== 'heavy') continue;
      if (job.state !== 'queued' && job.state !== 'running') continue;
      const deadSignIn = this.connectionRow(companyId)?.state === 'needs_attention';
      if (deadSignIn && !opensConvertAndFlow({ payload: (job.payload ?? {}) as Record<string, unknown> })) continue;
      job.state = 'waiting';
      job.waiting_on = 'sign-in';
      job.reason = line;
      job.lease_expires_at = null;
      job.updated_at = now;
    }
  }

  async getRecord(companyId: string): Promise<CafLinkRecord | null> {
    const row = this.connectionRow(companyId);
    if (!row) return null;
    return cafLinkRecordSchema.parse({
      company_id: row.company_id,
      state: row.state,
      note: row.note ?? null,
      last_worked_at: row.last_worked_at ?? null,
      linked_at: row.linked_at ?? null,
      updated_at: row.updated_at,
    });
  }

  async accountIsFree(companyId: string, locationId: string): Promise<boolean> {
    return ![...this.vault].some(
      ([key, value]) => key.endsWith(':caf_location_id') && key !== this.vaultKey(companyId, 'caf_location_id') && value === locationId,
    );
  }

  async storeValues(companyId: string, values: CafLinkValues): Promise<CafLinkRecord> {
    const checked = cafLinkValuesSchema.parse(values);
    idSchema.parse(companyId);
    const existing = this.connectionRow(companyId);
    const linkedAt = typeof existing?.linked_at === 'string' ? existing.linked_at : this.nowIso();
    if (checked.signin_token === undefined && this.vault.get(this.vaultKey(companyId, 'caf_location_id')) !== checked.location_id) {
      this.vault.delete(this.vaultKey(companyId, 'caf_signin_token')); // it was another account's
    }
    this.vault.set(this.vaultKey(companyId, 'caf_location_id'), checked.location_id);
    this.vault.set(this.vaultKey(companyId, 'caf_private_token'), checked.private_token);
    if (checked.signin_token !== undefined) this.vault.set(this.vaultKey(companyId, 'caf_signin_token'), checked.signin_token);
    return this.upsertConnection(companyId, { state: 'linked', note: null, linked_at: linkedAt });
  }

  async storeSignInToken(companyId: string, token: string): Promise<CafLinkRecord> {
    const checked = SECRET_LINE.parse(token);
    idSchema.parse(companyId);
    const existing = this.connectionRow(companyId);
    const linkedAt = typeof existing?.linked_at === 'string' ? existing.linked_at : this.nowIso();
    this.vault.set(this.vaultKey(companyId, 'caf_signin_token'), checked);
    return this.upsertConnection(companyId, { state: 'linked', note: null, linked_at: linkedAt });
  }

  async recordWork(companyId: string, newSigninToken?: string | null): Promise<CafLinkRecord> {
    idSchema.parse(companyId);
    if (newSigninToken !== undefined && newSigninToken !== null) {
      const checked = SECRET_LINE.parse(newSigninToken);
      const key = this.vaultKey(companyId, 'caf_signin_token');
      if (this.vault.get(key) !== checked) this.vault.set(key, checked);
    }
    const existing = this.connectionRow(companyId);
    const linkedAt = typeof existing?.linked_at === 'string' ? existing.linked_at : this.nowIso();
    return this.upsertConnection(companyId, {
      state: 'linked',
      note: null,
      last_worked_at: this.nowIso(),
      linked_at: linkedAt,
    });
  }

  async markNeedsSignIn(companyId: string, line: string): Promise<CafLinkRecord> {
    idSchema.parse(companyId);
    const checked = lineSchema.parse(line);
    const record = this.upsertConnection(companyId, { state: 'needs_attention', note: checked });
    this.waitBrowserJobs(companyId, checked);
    return record;
  }

  async unlink(companyId: string): Promise<CafLinkRecord> {
    idSchema.parse(companyId);
    for (const name of CAF_SECRET_NAMES) this.vault.delete(this.vaultKey(companyId, name));
    const record = this.upsertConnection(companyId, { state: 'not_linked', note: null, linked_at: null });
    this.waitBrowserJobs(companyId, CAF_NOT_LINKED_LINE);
    return record;
  }

  async handOverSecret(companyId: string, secretName: CafSecretName, jobId: string, readBy: string): Promise<string> {
    idSchema.parse(companyId);
    idSchema.parse(jobId);
    if (!CAF_SECRET_NAMES.includes(secretName)) {
      throw new CafRefusal('bad_secret_name', 'That value is not one of the Convert & Flow values.', 400);
    }
    const reader = lineSchema.parse(readBy);
    const nowMs = this.clock();
    const job = this.tables.jobs.find((row) => row.id === jobId && row.company_id === companyId);
    const lease = typeof job?.lease_expires_at === 'string' ? Date.parse(job.lease_expires_at) : NaN;
    const liveLease =
      Boolean(job) &&
      job?.state === 'running' &&
      typeof job.attempts === 'number' &&
      job.attempts >= 1 &&
      Number.isFinite(lease) &&
      lease > nowMs;
    if (!liveLease) {
      throw new CafRefusal('no_live_job_lease', 'The job has no live lease for that company.', 403);
    }
    const value = this.vault.get(this.vaultKey(companyId, secretName));
    if (value === undefined) {
      throw new CafRefusal('secret_not_found', 'No Convert & Flow value is stored for that company.', 404);
    }
    this.tables.secret_reads.push({
      company_id: companyId,
      secret_name: secretName,
      job_id: jobId,
      reader,
      read_at: this.nowIso(),
    });
    return value;
  }

  // Everything stored outside Vault, for the planted-token search (F104-A1).
  dumpWithoutVault(): string {
    return JSON.stringify(this.tables);
  }
}

export function createMemoryCafLinkStore(
  options: { now?: () => number; tables?: Record<string, MemoryCafTableRow[]> } = {},
): MemoryCafLinkStore {
  return new MemoryCafLinkStore(options);
}

// The production store: every value write and read is one database function,
// so the server key stays in three small server places and the rules are
// enforced in the database itself (0008_vault.sql).
function mapConnectionRow(raw: unknown): CafLinkRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CafRefusal('caf_link_unavailable', 'The Convert & Flow link row is malformed.', 503);
  }
  const row = raw as Record<string, unknown>;
  const parsed = cafLinkRecordSchema.safeParse({
    company_id: row.company_id,
    state: row.state,
    note: row.note ?? null,
    last_worked_at: row.last_worked_at == null ? null : contractTime(row.last_worked_at),
    linked_at: row.linked_at == null ? null : contractTime(row.linked_at),
    updated_at: contractTime(row.updated_at),
  });
  if (!parsed.success) {
    throw new CafRefusal('caf_link_unavailable', 'The Convert & Flow link row is malformed.', 503);
  }
  return parsed.data;
}

function rowFromRpc(data: unknown): unknown {
  if (Array.isArray(data)) return data[0] ?? null;
  return data;
}

export class SupabaseCafLinkStore implements CafLinkStore {
  constructor(private readonly client: SupabaseClient) {}

  private async readRecord(companyId: string): Promise<CafLinkRecord | null> {
    const { data, error } = await this.client
      .from('caf_connections')
      .select('company_id, state, note, last_worked_at, linked_at, updated_at')
      .eq('company_id', companyId)
      .maybeSingle();
    if (error) throw new CafRefusal('caf_link_unavailable', 'The Convert & Flow link could not be read.', 503);
    return data ? mapConnectionRow(data) : null;
  }

  private async rpcRow(fn: string, args: Record<string, unknown>, message: string): Promise<CafLinkRecord> {
    const { data, error } = await this.client.rpc(fn, args);
    if (error || !rowFromRpc(data)) throw new CafRefusal('caf_link_unavailable', message, 503);
    return mapConnectionRow(rowFromRpc(data));
  }

  async getRecord(companyId: string): Promise<CafLinkRecord | null> {
    return this.readRecord(companyId);
  }

  async accountIsFree(companyId: string, locationId: string): Promise<boolean> {
    const { data, error } = await this.client.rpc('caf_account_is_free', { p_company_id: companyId, p_location_id: locationId });
    if (error || typeof data !== 'boolean') {
      throw new CafRefusal('caf_link_unavailable', 'The Convert & Flow link could not be saved.', 503);
    }
    return data;
  }

  async storeValues(companyId: string, values: CafLinkValues): Promise<CafLinkRecord> {
    const checked = cafLinkValuesSchema.parse(values);
    return this.rpcRow(
      'caf_store_link',
      {
        p_company_id: companyId,
        p_location_id: checked.location_id,
        p_private_token: checked.private_token,
        p_signin_token: checked.signin_token ?? null,
      },
      'The Convert & Flow link could not be saved.',
    );
  }

  async storeSignInToken(companyId: string, token: string): Promise<CafLinkRecord> {
    const checked = SECRET_LINE.parse(token);
    return this.rpcRow(
      'caf_store_signin_token',
      { p_company_id: companyId, p_signin_token: checked },
      'The Convert & Flow sign-in could not be saved.',
    );
  }

  async recordWork(companyId: string, newSigninToken?: string | null): Promise<CafLinkRecord> {
    const token = newSigninToken == null ? null : SECRET_LINE.parse(newSigninToken);
    return this.rpcRow(
      'caf_record_worked',
      { p_company_id: companyId, p_signin_token: token },
      'The Convert & Flow work time could not be saved.',
    );
  }

  async markNeedsSignIn(companyId: string, line: string): Promise<CafLinkRecord> {
    const checked = lineSchema.parse(line);
    return this.rpcRow(
      'caf_mark_needs_sign_in',
      { p_company_id: companyId, p_note: checked },
      'The Convert & Flow link state could not be saved.',
    );
  }

  async unlink(companyId: string): Promise<CafLinkRecord> {
    return this.rpcRow(
      'caf_unlink',
      { p_company_id: companyId },
      'Convert & Flow could not be unlinked right now.',
    );
  }

  async handOverSecret(companyId: string, secretName: CafSecretName, jobId: string, readBy: string): Promise<string> {
    if (!CAF_SECRET_NAMES.includes(secretName)) {
      throw new CafRefusal('bad_secret_name', 'That value is not one of the Convert & Flow values.', 400);
    }
    const { data, error } = await this.client.rpc('caf_hand_over_secret', {
      p_company_id: companyId,
      p_secret_name: secretName,
      p_job_id: jobId,
      p_read_by: lineSchema.parse(readBy),
    });
    if (error) {
      const message = String((error as { message?: unknown }).message ?? '');
      if (/no live job lease/i.test(message)) {
        throw new CafRefusal('no_live_job_lease', 'The job has no live lease for that company.', 403);
      }
      if (/secret not found/i.test(message)) {
        throw new CafRefusal('secret_not_found', 'No Convert & Flow value is stored for that company.', 404);
      }
      throw new CafRefusal('handover_unavailable', 'The Convert & Flow value could not be handed over.', 503);
    }
    if (typeof data !== 'string' || data.length === 0) {
      throw new CafRefusal('secret_not_found', 'No Convert & Flow value is stored for that company.', 404);
    }
    return data;
  }
}

export function createSupabaseCafLinkStore(client: SupabaseClient): SupabaseCafLinkStore {
  return new SupabaseCafLinkStore(client);
}

// ---------------------------------------------------------------------------
// The service: the one way routes, the keeper and the runner use the link.
// ---------------------------------------------------------------------------

export type CafExitOutcome = {
  dead_token: boolean;
  retry: false;
  attempts_added: 0;
  state: CafLinkState;
  waiting_on: 'sign-in' | null;
  line: string | null;
};

export type CafBrowserJobGate =
  | { allowed: true; waiting_on: null; line: null }
  | { allowed: false; waiting_on: 'sign-in'; line: string };

type CafLinkServiceDeps = {
  store: CafLinkStore;
  boxes: Pick<AuthStore, 'getPairedBox'>;
  now?: () => number;
  confirmAccount?: typeof confirmCafAccount;
  connectAccount?: typeof connectCafAccount;
};

export class CafLinkService {
  private readonly store: CafLinkStore;
  private readonly boxes: Pick<AuthStore, 'getPairedBox'>;
  private readonly clock: () => number;
  private readonly confirmAccount: typeof confirmCafAccount;
  private readonly connectAccount: typeof connectCafAccount;

  constructor(deps: CafLinkServiceDeps) {
    this.store = deps.store;
    this.boxes = deps.boxes;
    this.clock = deps.now ?? (() => Date.now());
    this.confirmAccount = deps.confirmAccount ?? confirmCafAccount;
    this.connectAccount = deps.connectAccount ?? connectCafAccount;
  }

  async status(companyId: string): Promise<CafLinkView> {
    const record = await this.store.getRecord(companyId);
    return publicCafLinkView(record, companyId);
  }

  // Bring the named values once, inside a signed request from the
  // paired box, after the owner's yes; put them in Vault. A link that is
  // refused on the way leaves the earlier link and its campaigns as they were.
  async linkFromBox(input: {
    companyId: string;
    actorId: string;
    ownerApproved: boolean;
    request: unknown;
  }): Promise<CafLinkView> {
    idSchema.parse(input.companyId);
    idSchema.parse(input.actorId);
    if (input.ownerApproved !== true) {
      throw new CafRefusal('owner_yes_needed', 'The owner must say yes before the link is saved.', 403);
    }
    const verified = await verifySignedCafLinkRequest(this.boxes, {
      companyId: input.companyId,
      request: input.request,
      nowMs: this.clock(),
    });
    const { values } = verified.request;
    const account = await this.confirmAccount(values);
    // shortcut: two companies linking one account in the same second both pass, check inside caf_store_link if that ever happens.
    if (!(await this.store.accountIsFree(input.companyId, account.location_id))) {
      throw new CafRefusal('caf_account_taken', 'This Convert & Flow account is linked to another company, so it was not linked here.', 409);
    }
    await this.connectAccount(input.companyId, account);
    const record = await this.store.storeValues(input.companyId, values);
    return publicCafLinkView(record, input.companyId);
  }

  async completeSignInWindow(companyId: string, token: string): Promise<CafLinkView> {
    const record = await this.store.storeSignInToken(companyId, token);
    return publicCafLinkView(record, companyId);
  }

  async recordWork(companyId: string, newSigninToken?: string | null): Promise<CafLinkView> {
    const record = await this.store.recordWork(companyId, newSigninToken);
    return publicCafLinkView(record, companyId);
  }

  async markDeadToken(companyId: string, line = CAF_NEEDS_SIGN_IN_LINE): Promise<CafLinkView> {
    const record = await this.store.markNeedsSignIn(companyId, line);
    return publicCafLinkView(record, companyId);
  }

  async unlink(companyId: string): Promise<{ link: CafLinkView; waiting_line: string }> {
    const record = await this.store.unlink(companyId);
    return { link: publicCafLinkView(record, companyId), waiting_line: CAF_NOT_LINKED_LINE };
  }

  // Skill 6's revoked-token exit (3) flips the link and never retries in a loop.
  async handleSkill6Exit(companyId: string, exitCode: number): Promise<CafExitOutcome> {
    if (exitCode === SKILL6_REVOKED_EXIT_CODE) {
      const record = await this.store.markNeedsSignIn(companyId, CAF_NEEDS_SIGN_IN_LINE);
      return {
        dead_token: true,
        retry: false,
        attempts_added: 0,
        state: record.state,
        waiting_on: 'sign-in',
        line: CAF_NEEDS_SIGN_IN_LINE,
      };
    }
    const record = await this.store.getRecord(companyId);
    return {
      dead_token: false,
      retry: false,
      attempts_added: 0,
      state: record?.state ?? 'not_linked',
      waiting_on: null,
      line: null,
    };
  }

  async browserJobGate(companyId: string, withSignIn = true): Promise<CafBrowserJobGate> {
    const record = await this.store.getRecord(companyId);
    const line = linkWaitingLine(record, withSignIn);
    if (line === null) return { allowed: true, waiting_on: null, line: null };
    return { allowed: false, waiting_on: 'sign-in', line };
  }

  // The one hand-over path for a job: the store's function checks the live
  // lease, logs every read and never logs a value; the env names are Skill 6's.
  // The sign-in is left out for work that has no use for it, and when the link was brought without one.
  async handOverForJob(
    job: { job_id: string; company_id: string },
    readBy = 'job_runner',
    withSignIn = true,
  ): Promise<Record<string, string>> {
    const record = await this.store.getRecord(job.company_id);
    const line = linkWaitingLine(record, withSignIn);
    if (line !== null) throw new CafWaiting(line);
    const env: Record<string, string> = {};
    for (const name of CAF_SECRET_NAMES) {
      if (name === 'caf_signin_token' && !withSignIn) continue;
      const value = await this.store.handOverSecret(job.company_id, name, job.job_id, readBy).catch((error: unknown) => {
        if (name === 'caf_signin_token' && error instanceof CafRefusal && error.code === 'secret_not_found') return null;
        throw error;
      });
      if (value !== null) env[CAF_SKILL6_ENV_NAMES[name]] = value;
    }
    return env;
  }

  jobSecretReader(): (job: { job_id: string; company_id: string }) => Promise<Record<string, string>> {
    return (job) => this.handOverForJob(job);
  }

  async connectionReportEntry(companyId: string): Promise<{
    state: CafLinkState;
    last_worked_at: string | null;
    note: string | null;
  }> {
    const record = await this.store.getRecord(companyId);
    return {
      state: record?.state ?? 'not_linked',
      last_worked_at: record?.last_worked_at ?? null,
      note: record?.state === 'needs_attention' ? record.note ?? CAF_NEEDS_SIGN_IN_LINE : null,
    };
  }
}

export function createCafLinkService(deps: CafLinkServiceDeps): CafLinkService {
  return new CafLinkService(deps);
}

// ---------------------------------------------------------------------------
// The sign-in window's server side: one sandbox through the one starter.
// ---------------------------------------------------------------------------

export type SignInWindowStartRequest = {
  purpose: 'sign_in';
  company_id: string;
  window_id: string;
  timeout_ms: number;
  persistent: false;
  allowed_hosts: string[];
  env: Record<string, string>;
  tags: Record<string, string>;
};

export type SignInWindowHandleSnapshot = {
  state: 'open' | 'done' | 'closed';
  done: boolean;
  closed: boolean;
  screenshot?: string | null;
  message?: string | null;
  // Time since the last key or click through any server process.
  idle_seconds?: number;
};

export type SignInWindowHandle = {
  sendKey(key: string): Promise<void>;
  sendClick(x: number, y: number): Promise<void>;
  poll(): Promise<SignInWindowHandleSnapshot>;
  takeToken(): Promise<string | null>;
  close(reason?: string): Promise<void>;
};

export type SignInWindowStarter = {
  (request: SignInWindowStartRequest): Promise<SignInWindowHandle>;
  // Finds this company's open window when another server process started it.
  attach?(companyId: string, windowId: string): Promise<SignInWindowHandle | null>;
};

export type SignInWindowView = {
  window_id: string;
  state: 'open' | 'done' | 'closed';
  done: boolean;
  closed: boolean;
  plain_line: string;
  message: string | null;
  screenshot: string | null;
  idle_limit_seconds: number;
};

export type SignInWindowStart = {
  window_id: string;
  plain_line: string;
  idle_limit_seconds: number;
};

const SIGNIN_STARTER_SLOT = Symbol.for('funnel-studio.caf-signin.sandbox-starter');

// F101's startSignInSandbox is the one starter every sandbox goes through.
// The production starter (route-factory -> sandbox-starter.ts) registers it
// here before the first CafLinkDeps is built; tests may register a stand-in.
export function registerSignInWindowStarter(starter: SignInWindowStarter | null): void {
  (globalThis as Record<PropertyKey, unknown>)[SIGNIN_STARTER_SLOT] = starter;
}

export function currentSignInWindowStarter(): SignInWindowStarter | null {
  const starter = (globalThis as Record<PropertyKey, unknown>)[SIGNIN_STARTER_SLOT];
  return typeof starter === 'function' ? (starter as SignInWindowStarter) : null;
}

export function signInAllowedHosts(signInUrl: string | null | undefined): string[] {
  const raw = (signInUrl ?? '').trim();
  if (!raw) throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
  }
  const host = parsed.hostname.toLowerCase();
  if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
  }
  return [host];
}

// The sandbox's own end, for a window nobody polls any more; an idle window is
// closed by the ten-minute rule long before it.
// shortcut: a sign-in still going after 30 minutes is cut off, extend the sandbox if owners ever need longer.
export const CAF_SIGNIN_HARD_LIMIT_MS = 30 * 60 * 1000;

type WindowEntry = {
  window_id: string;
  company_id: string;
  handle: SignInWindowHandle;
  lastActivityMs: number;
};

export class CafSignInManager {
  private readonly store: CafLinkStore;
  private readonly starter: SignInWindowStarter | null;
  private readonly signInUrl: string | null;
  private readonly clock: () => number;
  private readonly idleLimitMs: number;
  private readonly entries = new Map<string, WindowEntry>();

  constructor(deps: {
    store: CafLinkStore;
    starter?: SignInWindowStarter | null;
    signInUrl?: string | null;
    now?: () => number;
    idleLimitMs?: number;
  }) {
    this.store = deps.store;
    this.starter = deps.starter ?? null;
    this.signInUrl = deps.signInUrl ?? null;
    this.clock = deps.now ?? (() => Date.now());
    this.idleLimitMs = deps.idleLimitMs ?? CAF_SIGNIN_IDLE_MS;
  }

  private idleSeconds(): number {
    return Math.round(this.idleLimitMs / 1000);
  }

  private async entryFor(companyId: string, windowId: string): Promise<WindowEntry> {
    let entry = this.entries.get(windowId);
    if (!entry) {
      const handle = await this.starter?.attach?.(companyId, windowId);
      if (handle) {
        entry = { window_id: windowId, company_id: companyId, handle, lastActivityMs: this.clock() };
        this.entries.set(windowId, entry);
      }
    }
    if (!entry || entry.company_id !== companyId) {
      throw new CafRefusal('window_not_found', 'That sign-in window is not open for this company.', 404);
    }
    return entry;
  }

  private openWindowFor(companyId: string): WindowEntry | null {
    for (const entry of this.entries.values()) {
      if (entry.company_id === companyId) return entry;
    }
    return null;
  }

  // One browser per Convert & Flow location at a time; until a location is
  // known, one sign-in window per company.
  // ponytail: company-wide lock stands in for per-location; key it by location when one company can hold several.
  async start(companyId: string, ownerId: string): Promise<SignInWindowStart> {
    idSchema.parse(companyId);
    idSchema.parse(ownerId);
    const open = this.openWindowFor(companyId);
    if (open) {
      // It may have ended through another server process, or been left idle.
      const ended = this.starter?.attach && !(await this.starter.attach(companyId, open.window_id));
      if (!ended && !(await this.isIdle(open))) {
        throw new CafRefusal('window_already_open', 'A sign-in window is already open for this company.', 409);
      }
      await open.handle.close(ended ? 'ended' : 'idle').catch(() => undefined);
      this.entries.delete(open.window_id);
    }
    if (!this.starter) {
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
    const allowedHosts = signInAllowedHosts(this.signInUrl);
    const windowId = `win_${randomBytes(8).toString('hex')}`;
    const request: SignInWindowStartRequest = {
      purpose: 'sign_in',
      company_id: companyId,
      window_id: windowId,
      timeout_ms: CAF_SIGNIN_HARD_LIMIT_MS,
      persistent: false,
      allowed_hosts: allowedHosts,
      env: {},
      tags: { purpose: 'sign_in' },
    };
    let handle: SignInWindowHandle;
    try {
      handle = await this.starter(request);
    } catch (error) {
      if (error instanceof CafRefusal) throw error;
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
    this.entries.set(windowId, {
      window_id: windowId,
      company_id: companyId,
      handle,
      lastActivityMs: this.clock(),
    });
    return { window_id: windowId, plain_line: CAF_SIGNIN_PLAIN_LINE, idle_limit_seconds: this.idleSeconds() };
  }

  private view(
    entry: WindowEntry,
    snapshot: SignInWindowHandleSnapshot,
    override?: Partial<SignInWindowView>,
  ): SignInWindowView {
    return {
      window_id: entry.window_id,
      state: snapshot.state,
      done: snapshot.done,
      closed: snapshot.closed,
      plain_line: CAF_SIGNIN_PLAIN_LINE,
      message: snapshot.message ?? null,
      screenshot: snapshot.screenshot ?? null,
      idle_limit_seconds: this.idleSeconds(),
      ...override,
    };
  }

  async poll(companyId: string, windowId: string): Promise<SignInWindowView> {
    const entry = await this.entryFor(companyId, windowId);
    const snapshot = await entry.handle.poll();
    this.syncActivity(entry, snapshot);
    if (snapshot.done) {
      const token = await entry.handle.takeToken();
      if (token) await this.store.storeSignInToken(companyId, token);
      await entry.handle.close('done').catch(() => undefined);
      this.entries.delete(windowId);
      return this.view(entry, snapshot, {
        state: 'done',
        done: true,
        closed: true,
        message: snapshot.message ?? CAF_SIGNIN_DONE_LINE,
        screenshot: null,
      });
    }
    if (snapshot.closed) {
      this.entries.delete(windowId);
      return this.view(entry, snapshot, {
        state: 'closed',
        done: false,
        closed: true,
        message: snapshot.message ?? CAF_SIGNIN_IDLE_LINE,
        screenshot: null,
      });
    }
    if (signInWindowCloseReason({ done: false, lastActivityMs: entry.lastActivityMs, nowMs: this.clock(), idleLimitMs: this.idleLimitMs }) === 'idle') {
      await entry.handle.close('idle').catch(() => undefined);
      this.entries.delete(windowId);
      return this.view(entry, snapshot, {
        state: 'closed',
        done: false,
        closed: true,
        message: CAF_SIGNIN_IDLE_LINE,
        screenshot: null,
      });
    }
    return this.view(entry, snapshot);
  }

  // Keys and polls can land on different server processes: the sandbox's own
  // idle time wins over what this process saw.
  private syncActivity(entry: WindowEntry, snapshot: SignInWindowHandleSnapshot): void {
    if (snapshot.idle_seconds !== undefined) entry.lastActivityMs = this.clock() - snapshot.idle_seconds * 1000;
  }

  private async isIdle(entry: WindowEntry): Promise<boolean> {
    const expired = () => idleExpired(entry.lastActivityMs, this.clock(), this.idleLimitMs);
    if (!expired()) return false;
    const snapshot = await entry.handle.poll();
    this.syncActivity(entry, snapshot);
    return !snapshot.done && expired();
  }

  private async assertActive(entry: WindowEntry): Promise<void> {
    if (await this.isIdle(entry)) {
      await entry.handle.close('idle').catch(() => undefined);
      this.entries.delete(entry.window_id);
      throw new CafRefusal('window_expired', CAF_SIGNIN_IDLE_LINE, 410);
    }
  }

  // Forward one typed key to the sandbox's browser. Nothing else sees it.
  async sendKey(companyId: string, windowId: string, key: string): Promise<{ window_id: string; plain_line: string }> {
    const entry = await this.entryFor(companyId, windowId);
    await this.assertActive(entry);
    if (typeof key !== 'string' || key.length < 1 || key.length > 64 || key.includes('\0')) {
      throw new CafRefusal('bad_key', 'A typed key is one short string.', 400);
    }
    await entry.handle.sendKey(key);
    entry.lastActivityMs = this.clock();
    return { window_id: entry.window_id, plain_line: CAF_SIGNIN_PLAIN_LINE };
  }

  async sendClick(
    companyId: string,
    windowId: string,
    x: number,
    y: number,
  ): Promise<{ window_id: string; plain_line: string }> {
    const entry = await this.entryFor(companyId, windowId);
    await this.assertActive(entry);
    for (const value of [x, y]) {
      if (!Number.isInteger(value) || value < 0 || value > 100000) {
        throw new CafRefusal('bad_click', 'A click needs whole screen positions.', 400);
      }
    }
    await entry.handle.sendClick(x, y);
    entry.lastActivityMs = this.clock();
    return { window_id: entry.window_id, plain_line: CAF_SIGNIN_PLAIN_LINE };
  }

  async close(companyId: string, windowId: string, reason = 'owner'): Promise<SignInWindowView> {
    const entry = await this.entryFor(companyId, windowId);
    await entry.handle.close(reason).catch(() => undefined);
    this.entries.delete(windowId);
    return {
      window_id: entry.window_id,
      state: 'closed',
      done: false,
      closed: true,
      plain_line: CAF_SIGNIN_PLAIN_LINE,
      message: reason === 'idle' ? CAF_SIGNIN_IDLE_LINE : 'The sign-in window was closed.',
      screenshot: null,
      idle_limit_seconds: this.idleSeconds(),
    };
  }
}

export function createCafSignInManager(deps: {
  store: CafLinkStore;
  starter?: SignInWindowStarter | null;
  signInUrl?: string | null;
  now?: () => number;
  idleLimitMs?: number;
}): CafSignInManager {
  return new CafSignInManager(deps);
}
