// F109 — support access, the log and the admin console (Design 2, C16).
//
// BlackCEO support may look at one company only inside an open window: a
// reason is typed first, the window ends by itself after 60 minutes, and it is
// read only. Every window and every screen looked at is written to the
// append-only access log (supabase/migrations/0007_oversight.sql) and shows in
// the owner's "Who looked" part. The admin console (apps/web/src/app/admin/)
// opens only for named BlackCEO accounts that passed the second sign-in step
// (Supabase's aal2 claim). Freezing a company destroys its stored secrets,
// stops its jobs and sign-ins and deletes no campaign record.
//
// No secret value, person's name or contact detail is stored or returned
// here. Tests use the in-memory stand-ins below and never reach a live service.

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { authenticateRequest, jsonResponse } from './auth/http';
import type { SessionVerifier } from './auth/issuer';
import { normalizeEmail } from './auth/keys';
import { issuePairingCode } from './auth/pairing';
import {
  decodeSessionCookie,
  readSessionCookieToken,
  readSessionHeader,
  SESSION_HEADER,
  type SessionClaims,
} from './auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from './auth/supabase';
import { SupabaseAuthStore, SupabaseSessionVerifier } from './auth/supabase-store';
import type { AuthStore } from './auth/store';
import { ID_PATTERN } from './contract/common';
import { createStore, validateSession, type StoreSession } from './store';

export const SUPPORT_WINDOW_MINUTES = 60;
export const SUPPORT_WINDOW_MS = SUPPORT_WINDOW_MINUTES * 60 * 1000;
export const SUPPORT_REASON_MAX = 500;
export const SCREEN_MAX = 200;
export const COMPANY_NAME_MAX = 200;
export const ADMIN_ACCOUNTS_ENV = 'BLACKCEO_SUPPORT_ACCOUNTS';
export const ADMIN_CONSOLE_PATH = '/admin';
export const WHO_LOOKED_ROUTE = '/admin/who-looked';
export const WINDOW_ENDED_MESSAGE = 'This support window has ended. Open a new window with a reason to look again.';
export const NO_WINDOW_MESSAGE = 'An open support window is needed to read any company rows.';

export type SupportRefusalCode =
  | 'no_session'
  | 'invalid_session'
  | 'not_named_account'
  | 'second_step_required'
  | 'owner_only'
  | 'bad_request'
  | 'reason_required'
  | 'screen_required'
  | 'company_not_found'
  | 'company_frozen'
  | 'campaigns_not_moved'
  | 'window_not_found'
  | 'window_ended'
  | 'not_found'
  | 'unavailable';

export class SupportRefusal extends Error {
  readonly refusal: SupportRefusalCode;
  readonly status: number;

  constructor(refusal: SupportRefusalCode, message: string, status = 400) {
    super(message);
    this.name = 'SupportRefusal';
    this.refusal = refusal;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function numericOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function booleanOrFalse(value: unknown): boolean {
  return value === true;
}

export function normalizeReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length < 1 || clean.length > SUPPORT_REASON_MAX) return null;
  return clean;
}

export function normalizeScreen(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (clean.length < 1 || clean.length > SCREEN_MAX) return null;
  if (!/^[A-Za-z0-9_/][A-Za-z0-9_./:-]*$/.test(clean)) return null;
  return clean;
}

export function normalizeCompanyName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length < 1 || clean.length > COMPANY_NAME_MAX) return null;
  return clean;
}

// ---------------------------------------------------------------------------
// The admin gate (F109-A5): named BlackCEO accounts with the second sign-in
// step. The list comes from the environment Trevor sets up; empty means
// nobody, never everybody.
// ---------------------------------------------------------------------------

export type AdminClaims = { account_id: string; aal: string | null };
export type AdminActor = { account_id: string; aal: 'aal2' };

export type AdminRefusalCode = 'invalid_session' | 'not_named_account' | 'second_step_required';

export type AdminVerifier = {
  verify(token: string): Promise<{ ok: true; claims: AdminClaims } | { ok: false }>;
};

export function parseAdminAccounts(value: string | undefined | null): string[] {
  if (typeof value !== 'string') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value.split(',')) {
    const id = raw.trim();
    if (!ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function isNamedAdminAccount(
  accountId: string | null | undefined,
  namedAccounts: readonly string[],
): boolean {
  return typeof accountId === 'string' && accountId.length > 0 && namedAccounts.includes(accountId);
}

// Supabase puts the sign-in assurance level in the session claim `aal`; the
// second sign-in step is `aal2`.
export function hasSecondSignInStep(claims: { aal?: unknown } | null | undefined): boolean {
  return claims?.aal === 'aal2';
}

export function adminRefusalMessage(refusal: AdminRefusalCode): string {
  if (refusal === 'not_named_account') return 'The admin console is only for named BlackCEO accounts.';
  if (refusal === 'second_step_required') return 'The second sign-in step is needed before the admin console opens.';
  return 'The session is not valid.';
}

export function adminRefusal(
  claims: AdminClaims | null | undefined,
  namedAccounts: readonly string[],
): AdminRefusalCode | null {
  if (!claims || typeof claims.account_id !== 'string' || claims.account_id.length === 0) return 'invalid_session';
  if (!isNamedAdminAccount(claims.account_id, namedAccounts)) return 'not_named_account';
  if (!hasSecondSignInStep(claims)) return 'second_step_required';
  return null;
}

export function authoriseAdminClaims(
  claims: AdminClaims | null | undefined,
  namedAccounts: readonly string[],
): { ok: true; actor: AdminActor } | { ok: false; refusal: AdminRefusalCode; message: string } {
  const refusal = adminRefusal(claims, namedAccounts);
  if (refusal) return { ok: false, refusal, message: adminRefusalMessage(refusal) };
  return { ok: true, actor: { account_id: (claims as AdminClaims).account_id, aal: 'aal2' } };
}

function assertAdminActor(actor: AdminActor | null | undefined, namedAccounts: readonly string[]): AdminActor {
  const checked = authoriseAdminClaims(
    actor ? { account_id: actor.account_id, aal: actor.aal } : null,
    namedAccounts,
  );
  if (!checked.ok) throw new SupportRefusal(checked.refusal, checked.message, 403);
  return checked.actor;
}

export function createSupabaseAdminVerifier(client: SupabaseClient): AdminVerifier {
  return {
    async verify(token: string) {
      try {
        const { data, error } = await client.auth.getClaims(token);
        if (error || !data?.claims) return { ok: false };
        const claims = data.claims as Record<string, unknown>;
        const accountId = typeof claims.sub === 'string' ? claims.sub : null;
        if (!accountId) return { ok: false };
        const exp = typeof claims.exp === 'number' ? claims.exp : null;
        if (exp !== null && exp * 1000 <= Date.now()) return { ok: false };
        return {
          ok: true,
          claims: { account_id: accountId, aal: typeof claims.aal === 'string' ? claims.aal : null },
        };
      } catch {
        return { ok: false };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Rows, the store and the stand-ins
// ---------------------------------------------------------------------------

export type CompanyRow = {
  company_id: string;
  company_name: string;
  app_on: boolean;
  frozen_at: string | null;
  // When the box's campaigns were moved into the app; null until that is done (0016).
  campaigns_moved_at: string | null;
  daily_jobs_cap: number | null;
  daily_sandbox_seconds_cap: number | null;
  daily_pictures_cap: number | null;
  created_at: string;
};

export type CompanyCaps = {
  jobs: number | null;
  sandbox_seconds: number | null;
  pictures: number | null;
};

export type SupportWindowRow = {
  id: string;
  company_id: string;
  support_account: string;
  reason: string;
  started_at: string;
  expires_at: string;
};

export type AccessLogAction =
  | 'window_opened'
  | 'screen_viewed'
  | 'company_created'
  | 'pairing_code_made'
  | 'app_switched'
  | 'caps_set'
  | 'freeze';

export type AccessLogRow = {
  id: string;
  company_id: string;
  occurred_at: string;
  actor_kind: 'support' | 'admin' | 'system';
  actor_id: string;
  action: AccessLogAction;
  window_id: string | null;
  screen: string | null;
  detail: Record<string, unknown>;
};

export type FreezeResult = {
  company_id: string;
  frozen_at: string;
  secrets_destroyed: number;
  jobs_stopped: number;
  boxes_revoked: number;
  pairing_codes_closed: number;
  campaigns_deleted: 0;
  already_frozen: boolean;
};

export type CompanyPatch = { app_on?: boolean; caps?: Partial<CompanyCaps> };

export interface OversightStore {
  listCompanies(): Promise<CompanyRow[]>;
  getCompany(companyId: string): Promise<CompanyRow | null>;
  createCompany(input: { company_id: string; company_name: string; created_at: string }): Promise<CompanyRow>;
  updateCompany(companyId: string, patch: CompanyPatch): Promise<CompanyRow | null>;
  listWindows(query?: { companyId?: string; supportAccount?: string }): Promise<SupportWindowRow[]>;
  getWindow(windowId: string): Promise<SupportWindowRow | null>;
  // Inserts the window and its window_opened log line together.
  openWindow(window: SupportWindowRow): Promise<SupportWindowRow>;
  appendLog(row: Omit<AccessLogRow, 'id'> & { id?: string }): Promise<AccessLogRow>;
  listLog(query?: { companyId?: string; limit?: number }): Promise<AccessLogRow[]>;
  freezeCompany(companyId: string, actorId: string, nowMs: number): Promise<FreezeResult>;
}

function toCompanyRow(raw: Record<string, unknown>): CompanyRow {
  return {
    company_id: String(raw.company_id),
    company_name: String(raw.company_name),
    app_on: booleanOrFalse(raw.app_on),
    frozen_at: raw.frozen_at === null || raw.frozen_at === undefined ? null : String(raw.frozen_at),
    campaigns_moved_at: raw.campaigns_moved_at ? String(raw.campaigns_moved_at) : null,
    daily_jobs_cap: numericOrNull(raw.daily_jobs_cap),
    daily_sandbox_seconds_cap: numericOrNull(raw.daily_sandbox_seconds_cap),
    daily_pictures_cap: numericOrNull(raw.daily_pictures_cap),
    created_at: String(raw.created_at),
  };
}

function toWindowRow(raw: Record<string, unknown>): SupportWindowRow {
  return {
    id: String(raw.id),
    company_id: String(raw.company_id),
    support_account: String(raw.support_account),
    reason: String(raw.reason),
    started_at: String(raw.started_at),
    expires_at: String(raw.expires_at),
  };
}

function toLogRow(raw: Record<string, unknown>): AccessLogRow {
  const detail = isRecord(raw.detail) ? (raw.detail as Record<string, unknown>) : {};
  return {
    id: String(raw.id),
    company_id: String(raw.company_id),
    occurred_at: String(raw.occurred_at),
    actor_kind: raw.actor_kind === 'support' || raw.actor_kind === 'system' ? raw.actor_kind : 'admin',
    actor_id: String(raw.actor_id),
    action: raw.action as AccessLogAction,
    window_id: raw.window_id === null || raw.window_id === undefined ? null : String(raw.window_id),
    screen: raw.screen === null || raw.screen === undefined ? null : String(raw.screen),
    detail,
  };
}

export class SupabaseOversightStore implements OversightStore {
  constructor(private readonly client: SupabaseClient) {}

  async listCompanies(): Promise<CompanyRow[]> {
    const { data, error } = await this.client.from('companies').select('*').order('created_at', { ascending: true });
    if (error) throw new Error('companies could not be read');
    return ((data ?? []) as Record<string, unknown>[]).map(toCompanyRow);
  }

  async getCompany(companyId: string): Promise<CompanyRow | null> {
    const { data, error } = await this.client.from('companies').select('*').eq('company_id', companyId).maybeSingle();
    if (error) throw new Error('company could not be read');
    return isRecord(data) ? toCompanyRow(data) : null;
  }

  async createCompany(input: { company_id: string; company_name: string; created_at: string }): Promise<CompanyRow> {
    const { data, error } = await this.client
      .from('companies')
      .insert({ company_id: input.company_id, company_name: input.company_name, created_at: input.created_at })
      .select('*')
      .single();
    if (error || !isRecord(data)) throw new Error('company could not be created');
    return toCompanyRow(data);
  }

  async updateCompany(companyId: string, patch: CompanyPatch): Promise<CompanyRow | null> {
    const values: Record<string, unknown> = {};
    if (patch.app_on !== undefined) values.app_on = patch.app_on;
    if (patch.caps?.jobs !== undefined) values.daily_jobs_cap = patch.caps.jobs;
    if (patch.caps?.sandbox_seconds !== undefined) values.daily_sandbox_seconds_cap = patch.caps.sandbox_seconds;
    if (patch.caps?.pictures !== undefined) values.daily_pictures_cap = patch.caps.pictures;
    if (Object.keys(values).length === 0) throw new SupportRefusal('bad_request', 'Send something to change.', 400);
    const { data, error } = await this.client
      .from('companies')
      .update(values)
      .eq('company_id', companyId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error('company could not be updated');
    return isRecord(data) ? toCompanyRow(data) : null;
  }

  async listWindows(query: { companyId?: string; supportAccount?: string } = {}): Promise<SupportWindowRow[]> {
    let request = this.client.from('support_windows').select('*');
    if (query.companyId !== undefined) request = request.eq('company_id', query.companyId);
    if (query.supportAccount !== undefined) request = request.eq('support_account', query.supportAccount);
    const { data, error } = await request.order('started_at', { ascending: false });
    if (error) throw new Error('support windows could not be read');
    return ((data ?? []) as Record<string, unknown>[]).map(toWindowRow);
  }

  async getWindow(windowId: string): Promise<SupportWindowRow | null> {
    const { data, error } = await this.client.from('support_windows').select('*').eq('id', windowId).maybeSingle();
    if (error) throw new Error('support window could not be read');
    return isRecord(data) ? toWindowRow(data) : null;
  }

  async openWindow(window: SupportWindowRow): Promise<SupportWindowRow> {
    const { error } = await this.client.rpc('app_open_support_window', {
      p_window_id: window.id,
      p_company_id: window.company_id,
      p_support_account: window.support_account,
      p_reason: window.reason,
      p_started_at: window.started_at,
      p_expires_at: window.expires_at,
    });
    if (error) throw new Error('support window could not be opened');
    return { ...window };
  }

  async appendLog(row: Omit<AccessLogRow, 'id'> & { id?: string }): Promise<AccessLogRow> {
    const { data, error } = await this.client
      .from('access_log')
      .insert({
        id: row.id ?? randomUUID(),
        company_id: row.company_id,
        occurred_at: row.occurred_at,
        actor_kind: row.actor_kind,
        actor_id: row.actor_id,
        action: row.action,
        window_id: row.window_id,
        screen: row.screen,
        detail: row.detail,
      })
      .select('*')
      .single();
    if (error || !isRecord(data)) throw new Error('the access log could not be written');
    return toLogRow(data);
  }

  async listLog(query: { companyId?: string; limit?: number } = {}): Promise<AccessLogRow[]> {
    let request = this.client.from('access_log').select('*');
    if (query.companyId !== undefined) request = request.eq('company_id', query.companyId);
    const limit = Math.max(1, Math.min(1000, Math.floor(query.limit ?? 200)));
    const { data, error } = await request.order('occurred_at', { ascending: false }).limit(limit);
    if (error) throw new Error('the access log could not be read');
    return ((data ?? []) as Record<string, unknown>[]).map(toLogRow);
  }

  async freezeCompany(companyId: string, actorId: string, _nowMs: number): Promise<FreezeResult> {
    const { data, error } = await this.client.rpc('app_freeze_company', {
      p_company_id: companyId,
      p_actor: actorId,
    });
    if (error || !isRecord(data)) throw new Error('company could not be frozen');
    return {
      company_id: String(data.company_id ?? companyId),
      frozen_at: String(data.frozen_at ?? ''),
      secrets_destroyed: Number(data.secrets_destroyed ?? 0),
      jobs_stopped: Number(data.jobs_stopped ?? 0),
      boxes_revoked: Number(data.boxes_revoked ?? 0),
      pairing_codes_closed: Number(data.pairing_codes_closed ?? 0),
      campaigns_deleted: 0,
      already_frozen: data.already_frozen === true,
    };
  }
}

export type MemoryJobRow = {
  job_id: string;
  company_id: string;
  state: 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
  waiting_on: string | null;
  lease_expires_at: string | null;
  stop_requested: boolean;
  reason: string | null;
  updated_at: string;
};
export type MemoryBoxRow = { id: string; company_id: string; revoked_at: string | null };
export type MemoryPairingCodeRow = { code_hash: string; company_id: string; used_at: string | null };
export type MemorySecretRow = { company_id: string; name: string };
export type MemoryCampaignRow = { company_id: string; run_id: string };

// An in-memory stand-in with the shape of the database store and of
// app_freeze_company. It is used by unit tests only and never touches a
// network or holds a secret value.
export class MemoryOversightStore implements OversightStore {
  companies: CompanyRow[] = [];
  windows: SupportWindowRow[] = [];
  logs: AccessLogRow[] = [];
  jobs: MemoryJobRow[] = [];
  boxes: MemoryBoxRow[] = [];
  codes: MemoryPairingCodeRow[] = [];
  secrets: MemorySecretRow[] = [];
  campaigns: MemoryCampaignRow[] = [];

  seedCompany(input: { company_id: string; company_name: string; app_on?: boolean; created_at?: string }): CompanyRow {
    const row: CompanyRow = {
      company_id: input.company_id,
      company_name: input.company_name,
      app_on: input.app_on === true,
      frozen_at: null,
      campaigns_moved_at: null,
      daily_jobs_cap: null,
      daily_sandbox_seconds_cap: null,
      daily_pictures_cap: null,
      created_at: input.created_at ?? '2026-12-23T12:00:00Z',
    };
    this.companies.push(row);
    return row;
  }

  async listCompanies(): Promise<CompanyRow[]> {
    return this.companies.map((row) => ({ ...row }));
  }

  async getCompany(companyId: string): Promise<CompanyRow | null> {
    const row = this.companies.find((candidate) => candidate.company_id === companyId);
    return row ? { ...row } : null;
  }

  async createCompany(input: { company_id: string; company_name: string; created_at: string }): Promise<CompanyRow> {
    const row: CompanyRow = {
      company_id: input.company_id,
      company_name: input.company_name,
      app_on: false,
      frozen_at: null,
      campaigns_moved_at: null,
      daily_jobs_cap: null,
      daily_sandbox_seconds_cap: null,
      daily_pictures_cap: null,
      created_at: input.created_at,
    };
    this.companies.push(row);
    return { ...row };
  }

  async updateCompany(companyId: string, patch: CompanyPatch): Promise<CompanyRow | null> {
    const row = this.companies.find((candidate) => candidate.company_id === companyId);
    if (!row) return null;
    if (patch.app_on !== undefined) row.app_on = patch.app_on;
    if (patch.caps?.jobs !== undefined) row.daily_jobs_cap = patch.caps.jobs;
    if (patch.caps?.sandbox_seconds !== undefined) row.daily_sandbox_seconds_cap = patch.caps.sandbox_seconds;
    if (patch.caps?.pictures !== undefined) row.daily_pictures_cap = patch.caps.pictures;
    return { ...row };
  }

  async listWindows(query: { companyId?: string; supportAccount?: string } = {}): Promise<SupportWindowRow[]> {
    return this.windows
      .filter(
        (row) =>
          (query.companyId === undefined || row.company_id === query.companyId) &&
          (query.supportAccount === undefined || row.support_account === query.supportAccount),
      )
      .map((row) => ({ ...row }))
      .sort((a, b) => {
        const diff = Date.parse(b.started_at) - Date.parse(a.started_at);
        return diff !== 0 ? diff : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
  }

  async getWindow(windowId: string): Promise<SupportWindowRow | null> {
    const row = this.windows.find((candidate) => candidate.id === windowId);
    return row ? { ...row } : null;
  }

  async openWindow(window: SupportWindowRow): Promise<SupportWindowRow> {
    this.windows.push({ ...window });
    this.logs.push({
      id: randomUUID(),
      company_id: window.company_id,
      occurred_at: window.started_at,
      actor_kind: 'support',
      actor_id: window.support_account,
      action: 'window_opened',
      window_id: window.id,
      screen: null,
      detail: { reason: window.reason },
    });
    return { ...window };
  }

  async appendLog(row: Omit<AccessLogRow, 'id'> & { id?: string }): Promise<AccessLogRow> {
    const stored: AccessLogRow = {
      ...row,
      id: row.id ?? randomUUID(),
      detail: { ...row.detail },
    };
    this.logs.push(stored);
    return { ...stored, detail: { ...stored.detail } };
  }

  async listLog(query: { companyId?: string; limit?: number } = {}): Promise<AccessLogRow[]> {
    const limit = Math.max(1, Math.min(1000, Math.floor(query.limit ?? 200)));
    return this.logs
      .filter((row) => query.companyId === undefined || row.company_id === query.companyId)
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        const diff = Date.parse(b.row.occurred_at) - Date.parse(a.row.occurred_at);
        return diff !== 0 ? diff : b.index - a.index;
      })
      .slice(0, limit)
      .map(({ row }) => ({ ...row, detail: { ...row.detail } }));
  }

  async freezeCompany(companyId: string, actorId: string, nowMs: number): Promise<FreezeResult> {
    const company = this.companies.find((candidate) => candidate.company_id === companyId);
    if (!company) throw new Error('company not found');
    const at = isoSeconds(nowMs);
    const wasFrozen = company.frozen_at !== null;
    company.app_on = false;
    company.frozen_at = company.frozen_at ?? at;

    let jobsStopped = 0;
    for (const job of this.jobs) {
      if (job.company_id !== companyId) continue;
      if (job.state !== 'queued' && job.state !== 'running' && job.state !== 'waiting') continue;
      job.state = 'stopped';
      job.waiting_on = null;
      job.lease_expires_at = null;
      job.stop_requested = true;
      job.reason = 'company frozen';
      job.updated_at = at;
      jobsStopped += 1;
    }

    let boxesRevoked = 0;
    for (const box of this.boxes) {
      if (box.company_id !== companyId || box.revoked_at !== null) continue;
      box.revoked_at = at;
      boxesRevoked += 1;
    }

    let codesClosed = 0;
    for (const code of this.codes) {
      if (code.company_id !== companyId || code.used_at !== null) continue;
      code.used_at = at;
      codesClosed += 1;
    }

    const before = this.secrets.length;
    this.secrets = this.secrets.filter((secret) => secret.company_id !== companyId);
    const secretsDestroyed = before - this.secrets.length;

    if (!wasFrozen) {
      await this.appendLog({
        company_id: companyId,
        occurred_at: at,
        actor_kind: 'admin',
        actor_id: actorId,
        action: 'freeze',
        window_id: null,
        screen: null,
        detail: {
          secrets_destroyed: secretsDestroyed,
          jobs_stopped: jobsStopped,
          boxes_revoked: boxesRevoked,
          pairing_codes_closed: codesClosed,
          campaigns_deleted: 0,
        },
      });
    }

    return {
      company_id: companyId,
      frozen_at: company.frozen_at,
      secrets_destroyed: secretsDestroyed,
      jobs_stopped: jobsStopped,
      boxes_revoked: boxesRevoked,
      pairing_codes_closed: codesClosed,
      campaigns_deleted: 0,
      already_frozen: wasFrozen,
    };
  }
}

export function createMemoryOversightStore(): MemoryOversightStore {
  return new MemoryOversightStore();
}

// ---------------------------------------------------------------------------
// Dependencies and production wiring
// ---------------------------------------------------------------------------

export type SupportCompanyRows = { chats: unknown[]; dashboards: unknown[]; notes: unknown[] };
export type SupportReader = (session: StoreSession) => Promise<SupportCompanyRows>;

export type SupportDeps = {
  store: OversightStore;
  authStore: AuthStore;
  adminVerifier: AdminVerifier;
  companyVerifier: SessionVerifier;
  reader: SupportReader;
  namedAccounts: readonly string[];
  now?: () => number;
};

// The support reader reads the company's own chats, dashboards and notes
// through F94's store as the read-only support session: the store refuses
// every write for that role and checks every row's company.
export function makeSupabaseSupportReader(client: SupabaseClient): SupportReader {
  return async (session) => {
    const store = createStore(client, session);
    const [chats, dashboards, notes] = await Promise.all([
      store.listChats(),
      store.listDashboards(),
      store.listNotes(),
    ]);
    return { chats, dashboards, notes };
  };
}

export function getSupportDeps(): SupportDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    store: new SupabaseOversightStore(client),
    authStore: new SupabaseAuthStore(client),
    adminVerifier: createSupabaseAdminVerifier(client),
    companyVerifier: new SupabaseSessionVerifier(client),
    reader: makeSupabaseSupportReader(client),
    namedAccounts: parseAdminAccounts(process.env[ADMIN_ACCOUNTS_ENV]),
    now: () => Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Support windows and reads (F109-A1, A2, A3)
// ---------------------------------------------------------------------------

export function windowIsOpen(window: Pick<SupportWindowRow, 'started_at' | 'expires_at'>, nowMs: number): boolean {
  const start = Date.parse(window.started_at);
  const end = Date.parse(window.expires_at);
  return Number.isFinite(start) && Number.isFinite(end) && nowMs >= start && nowMs < end;
}

export function windowStatus(window: Pick<SupportWindowRow, 'started_at' | 'expires_at'>, nowMs: number): 'open' | 'ended' {
  return windowIsOpen(window, nowMs) ? 'open' : 'ended';
}

// Without an open window there is no support session, so no company row can be
// read (F109-A1). The support session is read only (F109-A2).
export function supportSessionForWindow(
  window: Pick<SupportWindowRow, 'company_id' | 'support_account' | 'started_at' | 'expires_at'> | null | undefined,
  actor: Pick<AdminActor, 'account_id'>,
  nowMs: number,
): StoreSession | null {
  if (!window || window.support_account !== actor.account_id) return null;
  if (!windowIsOpen(window, nowMs)) return null;
  try {
    return validateSession({ userId: actor.account_id, companyId: window.company_id, role: 'support' });
  } catch {
    return null;
  }
}

function assertAdminActorFor(actor: AdminActor | null | undefined, deps: Pick<SupportDeps, 'namedAccounts'>): AdminActor {
  return assertAdminActor(actor, deps.namedAccounts);
}

async function requireCompany(store: OversightStore, companyId: string): Promise<CompanyRow> {
  if (!ID_PATTERN.test(companyId)) throw new SupportRefusal('company_not_found', 'That company was not found.', 404);
  const company = await store.getCompany(companyId);
  if (!company) throw new SupportRefusal('company_not_found', 'That company was not found.', 404);
  return company;
}

export async function openSupportWindow(
  deps: Pick<SupportDeps, 'store' | 'namedAccounts'>,
  input: { actor: AdminActor; company_id: unknown; reason: unknown },
  nowMs: number,
): Promise<{ window: SupportWindowRow; reused: boolean }> {
  const actor = assertAdminActorFor(input.actor, deps);
  const companyId = typeof input.company_id === 'string' ? input.company_id : '';
  const company = await requireCompany(deps.store, companyId);
  if (company.frozen_at !== null) {
    throw new SupportRefusal('company_frozen', 'This company is frozen. A support window cannot be opened on it.', 409);
  }
  const reason = normalizeReason(input.reason);
  if (!reason) {
    throw new SupportRefusal('reason_required', 'A support window needs a reason of 1 to 500 characters.', 400);
  }
  const existing = (await deps.store.listWindows({ companyId, supportAccount: actor.account_id })).find((row) =>
    windowIsOpen(row, nowMs),
  );
  if (existing) return { window: existing, reused: true };
  const startedAt = isoSeconds(nowMs);
  const window: SupportWindowRow = {
    id: randomUUID(),
    company_id: companyId,
    support_account: actor.account_id,
    reason,
    started_at: startedAt,
    expires_at: isoSeconds(nowMs + SUPPORT_WINDOW_MS),
  };
  const stored = await deps.store.openWindow(window);
  return { window: stored, reused: false };
}

export async function readCompanyRowsAsSupport(
  deps: Pick<SupportDeps, 'store' | 'namedAccounts' | 'reader'>,
  input: { actor: AdminActor; window_id: unknown; screen: unknown },
  nowMs: number,
): Promise<{ window: SupportWindowRow; screen: string; session: StoreSession; rows: SupportCompanyRows }> {
  const actor = assertAdminActorFor(input.actor, deps);
  const screen = normalizeScreen(input.screen);
  if (!screen) {
    throw new SupportRefusal('screen_required', 'Name the screen you are looking at.', 400);
  }
  const windowId = typeof input.window_id === 'string' ? input.window_id : '';
  const window = windowId ? await deps.store.getWindow(windowId) : null;
  if (!window || window.support_account !== actor.account_id) {
    throw new SupportRefusal('window_not_found', 'That support window is not open.', 404);
  }
  if (!windowIsOpen(window, nowMs)) {
    throw new SupportRefusal('window_ended', WINDOW_ENDED_MESSAGE, 410);
  }
  const session = supportSessionForWindow(window, actor, nowMs);
  if (!session) throw new SupportRefusal('window_ended', NO_WINDOW_MESSAGE, 410);

  // Which screen was looked at is written before the rows are read, so an
  // attempt is on the log even if the read itself fails.
  await deps.store.appendLog({
    company_id: window.company_id,
    occurred_at: isoSeconds(nowMs),
    actor_kind: 'support',
    actor_id: actor.account_id,
    action: 'screen_viewed',
    window_id: window.id,
    screen,
    detail: {},
  });

  const rows = await deps.reader(session);
  return { window, screen, session, rows };
}

export type WhoLookedEntry = {
  window_id: string;
  who: string;
  why: string;
  started_at: string;
  expires_at: string;
  status: 'open' | 'ended';
  screens: string[];
};

// The owner's "Who looked": every support window on this company with who,
// why, when and which screens were looked at. Only this company's rows.
export async function whoLookedForCompany(
  store: OversightStore,
  companyId: string,
  nowMs: number,
): Promise<WhoLookedEntry[]> {
  const windows = (await store.listWindows({ companyId })).filter((row) => row.company_id === companyId);
  const log = await store.listLog({ companyId, limit: 1000 });
  const screens = new Map<string, string[]>();
  for (const row of [...log].reverse()) {
    if (row.action !== 'screen_viewed' || !row.window_id || !row.screen) continue;
    if (row.company_id !== companyId) continue;
    const list = screens.get(row.window_id) ?? [];
    if (!list.includes(row.screen)) list.push(row.screen);
    screens.set(row.window_id, list);
  }
  return windows
    .sort((a, b) => {
      const diff = Date.parse(b.started_at) - Date.parse(a.started_at);
      return diff !== 0 ? diff : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .map((row) => ({
      window_id: row.id,
      who: row.support_account,
      why: row.reason,
      started_at: row.started_at,
      expires_at: row.expires_at,
      status: windowStatus(row, nowMs),
      screens: screens.get(row.id) ?? [],
    }));
}

// ---------------------------------------------------------------------------
// Admin console operations
// ---------------------------------------------------------------------------

export async function createCompany(
  deps: Pick<SupportDeps, 'store' | 'namedAccounts'>,
  input: { actor: AdminActor; company_name: unknown },
  nowMs: number,
): Promise<CompanyRow> {
  const actor = assertAdminActorFor(input.actor, deps);
  const companyName = normalizeCompanyName(input.company_name);
  if (!companyName) {
    throw new SupportRefusal('bad_request', `A company name needs 1 to ${COMPANY_NAME_MAX} characters.`, 400);
  }
  const at = isoSeconds(nowMs);
  const company = await deps.store.createCompany({
    company_id: randomUUID(),
    company_name: companyName,
    created_at: at,
  });
  await deps.store.appendLog({
    company_id: company.company_id,
    occurred_at: at,
    actor_kind: 'admin',
    actor_id: actor.account_id,
    action: 'company_created',
    window_id: null,
    screen: null,
    detail: { company_name: companyName },
  });
  return company;
}

const CAMPAIGNS_NOT_MOVED =
  "This company's campaigns are not moved into the app yet, so it was not switched on. On the company's own box run: " +
  'python3 -m ufa.campaign.commands.run move --client <the company id Command Center uses>. A box with no campaign needs it too.';

export async function switchCompanyApp(
  deps: Pick<SupportDeps, 'store' | 'namedAccounts'>,
  input: { actor: AdminActor; company_id: unknown; app_on: unknown },
  nowMs: number,
): Promise<CompanyRow> {
  const actor = assertAdminActorFor(input.actor, deps);
  if (typeof input.app_on !== 'boolean') {
    throw new SupportRefusal('bad_request', 'app_on must be true or false.', 400);
  }
  const companyId = typeof input.company_id === 'string' ? input.company_id : '';
  const company = await requireCompany(deps.store, companyId);
  if (company.frozen_at !== null && input.app_on) {
    throw new SupportRefusal('company_frozen', 'This company is frozen. A frozen company cannot be switched on.', 409);
  }
  if (company.campaigns_moved_at === null && input.app_on) {
    throw new SupportRefusal('campaigns_not_moved', CAMPAIGNS_NOT_MOVED, 409);
  }
  const updated = await deps.store.updateCompany(companyId, { app_on: input.app_on });
  if (!updated) throw new SupportRefusal('company_not_found', 'That company was not found.', 404);
  await deps.store.appendLog({
    company_id: companyId,
    occurred_at: isoSeconds(nowMs),
    actor_kind: 'admin',
    actor_id: actor.account_id,
    action: 'app_switched',
    window_id: null,
    screen: null,
    detail: { app_on: input.app_on },
  });
  return updated;
}

function parseCapValue(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new SupportRefusal('bad_request', `${label} must be zero or a whole number, or null for the default.`, 400);
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    throw new SupportRefusal('bad_request', `${label} is too large.`, 400);
  }
  return value;
}

export async function setCompanyCaps(
  deps: Pick<SupportDeps, 'store' | 'namedAccounts'>,
  input: { actor: AdminActor; company_id: unknown; caps: unknown },
  nowMs: number,
): Promise<CompanyRow> {
  const actor = assertAdminActorFor(input.actor, deps);
  if (!isRecord(input.caps)) throw new SupportRefusal('bad_request', 'Send the caps to set.', 400);
  const raw = input.caps;
  for (const key of Object.keys(raw)) {
    if (key === 'jobs' || key === 'sandbox_seconds' || key === 'pictures') continue;
    if (key === 'company_id') throw new SupportRefusal('bad_request', 'The company comes from the path.', 400);
    throw new SupportRefusal('bad_request', `Unknown cap ${key}.`, 400);
  }
  const caps: Partial<CompanyCaps> = {};
  if ('jobs' in raw) caps.jobs = parseCapValue(raw.jobs, 'jobs');
  if ('sandbox_seconds' in raw) caps.sandbox_seconds = parseCapValue(raw.sandbox_seconds, 'sandbox_seconds');
  if ('pictures' in raw) caps.pictures = parseCapValue(raw.pictures, 'pictures');
  if (Object.keys(caps).length === 0) throw new SupportRefusal('bad_request', 'Send at least one cap.', 400);
  const companyId = typeof input.company_id === 'string' ? input.company_id : '';
  await requireCompany(deps.store, companyId);
  const updated = await deps.store.updateCompany(companyId, { caps });
  if (!updated) throw new SupportRefusal('company_not_found', 'That company was not found.', 404);
  await deps.store.appendLog({
    company_id: companyId,
    occurred_at: isoSeconds(nowMs),
    actor_kind: 'admin',
    actor_id: actor.account_id,
    action: 'caps_set',
    window_id: null,
    screen: null,
    detail: { ...caps },
  });
  return updated;
}

export async function createPairingCode(
  deps: Pick<SupportDeps, 'store' | 'authStore' | 'namedAccounts'>,
  input: { actor: AdminActor; company_id: unknown; owner_email: unknown },
  nowMs: number,
): Promise<{ code: string; expires_at: string }> {
  const actor = assertAdminActorFor(input.actor, deps);
  const companyId = typeof input.company_id === 'string' ? input.company_id : '';
  const company = await requireCompany(deps.store, companyId);
  if (company.frozen_at !== null) {
    throw new SupportRefusal('company_frozen', 'This company is frozen. A frozen company cannot be paired.', 409);
  }
  const ownerEmail = typeof input.owner_email === 'string' ? normalizeEmail(input.owner_email) : null;
  if (!ownerEmail) throw new SupportRefusal('bad_request', "Type the owner's email address.", 400);
  const ownerUserId = await deps.authStore.ensureCompanyOwner(companyId, ownerEmail);
  const issued = await issuePairingCode(deps.authStore, {
    companyId,
    createdBy: actor.account_id,
    ownerUserId,
    nowMs,
  });
  await deps.store.appendLog({
    company_id: companyId,
    occurred_at: isoSeconds(nowMs),
    actor_kind: 'admin',
    actor_id: actor.account_id,
    action: 'pairing_code_made',
    window_id: null,
    screen: null,
    detail: { expires_at: issued.expiresAt, owner_user_id: ownerUserId },
  });
  return { code: issued.code, expires_at: issued.expiresAt };
}

export async function freezeCompany(
  deps: Pick<SupportDeps, 'store' | 'namedAccounts'>,
  input: { actor: AdminActor; company_id: unknown },
  nowMs: number,
): Promise<FreezeResult> {
  const actor = assertAdminActorFor(input.actor, deps);
  const companyId = typeof input.company_id === 'string' ? input.company_id : '';
  await requireCompany(deps.store, companyId);
  return deps.store.freezeCompany(companyId, actor.account_id, nowMs);
}

// ---------------------------------------------------------------------------
// HTTP handlers: the admin console's API and the owner's "Who looked" read
// ---------------------------------------------------------------------------

export type AdminRouteContext = { params?: Promise<{ action?: string | string[] }> } | undefined;

async function actionSegments(context: AdminRouteContext): Promise<string[]> {
  try {
    const params = await context?.params;
    const raw = params?.action;
    if (Array.isArray(raw)) return raw.filter((part): part is string => typeof part === 'string');
    if (typeof raw === 'string' && raw.length > 0) return [raw];
    return [];
  } catch {
    return [];
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function tokenFromRequest(request: Request): string | null {
  return readSessionHeader(request) ?? readSessionCookieToken(request);
}

export function sessionTokenFromCookieValue(value: string | undefined | null): string | null {
  if (!value) return null;
  const decoded = decodeSessionCookie(value);
  return decoded?.access_token ?? null;
}

// The admin console is a top page only. A framed session travels in the session
// header, so here the header is never a way in: any sign of a frame is refused.
export function adminToken(headers: Pick<Headers, 'get'>, cookieToken: string | null): string | null {
  const framed =
    headers.get(SESSION_HEADER) !== null ||
    headers.get('x-fs-frame') === '1' ||
    headers.get('sec-fetch-dest') === 'iframe';
  return framed ? null : cookieToken;
}

type AuthorisedAdmin =
  | { ok: true; deps: SupportDeps; actor: AdminActor }
  | { ok: false; response: Response };

async function authoriseAdminRequest(
  request: Request,
  getDeps: () => SupportDeps | null,
): Promise<AuthorisedAdmin> {
  const token = adminToken(request.headers, readSessionCookieToken(request));
  if (!token) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401),
    };
  }
  const deps = getDeps();
  if (!deps) {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, refusal: 'unavailable', message: 'The admin console is not available right now.' },
        503,
      ),
    };
  }
  let verified: { ok: true; claims: AdminClaims } | { ok: false };
  try {
    verified = await deps.adminVerifier.verify(token);
  } catch {
    verified = { ok: false };
  }
  if (!verified.ok) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
  const refusal = adminRefusal(verified.claims, deps.namedAccounts);
  if (refusal) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal, message: adminRefusalMessage(refusal) }, 403),
    };
  }
  return { ok: true, deps, actor: { account_id: verified.claims.account_id, aal: 'aal2' } };
}

export async function authoriseAdminToken(
  token: string | null | undefined,
  deps: Pick<SupportDeps, 'adminVerifier' | 'namedAccounts'>,
): Promise<{ ok: true; actor: AdminActor } | { ok: false; refusal: AdminRefusalCode; message: string }> {
  if (!token) {
    return { ok: false, refusal: 'invalid_session', message: adminRefusalMessage('invalid_session') };
  }
  let verified: { ok: true; claims: AdminClaims } | { ok: false };
  try {
    verified = await deps.adminVerifier.verify(token);
  } catch {
    verified = { ok: false };
  }
  if (!verified.ok) {
    return { ok: false, refusal: 'invalid_session', message: adminRefusalMessage('invalid_session') };
  }
  return authoriseAdminClaims(verified.claims, deps.namedAccounts);
}

function refusalResponse(error: unknown): Response {
  if (error instanceof SupportRefusal) {
    return jsonResponse({ ok: false, refusal: error.refusal, message: error.message }, error.status);
  }
  return jsonResponse(
    { ok: false, refusal: 'unavailable', message: 'The admin console could not finish that.' },
    503,
  );
}

function notFound(): Response {
  return jsonResponse({ ok: false, refusal: 'not_found', message: 'Not found.' }, 404);
}

export type AdminHandlers = {
  GET: (request: Request, context?: AdminRouteContext) => Promise<Response>;
  POST: (request: Request, context?: AdminRouteContext) => Promise<Response>;
};

export function makeAdminRoute(getDeps: () => SupportDeps | null): AdminHandlers {
  async function handle(request: Request, context: AdminRouteContext, method: 'GET' | 'POST'): Promise<Response> {
    const auth = await authoriseAdminRequest(request, getDeps);
    if (!auth.ok) return auth.response;
    const { deps, actor } = auth;
    const nowMs = deps.now ? deps.now() : Date.now();
    const action = await actionSegments(context);
    try {
      if (method === 'GET') {
        if (action.length === 1 && action[0] === 'me') {
          return jsonResponse({ ok: true, account_id: actor.account_id, second_step: true });
        }
        if (action.length === 1 && action[0] === 'companies') {
          const companies = await deps.store.listCompanies();
          return jsonResponse({ ok: true, companies });
        }
        if (action.length === 1 && action[0] === 'windows') {
          const query = new URL(request.url).searchParams;
          const companyId = query.get('company_id');
          if (companyId !== null && !ID_PATTERN.test(companyId)) {
            throw new SupportRefusal('bad_request', 'company_id is not valid.', 400);
          }
          const windows = await deps.store.listWindows(companyId ? { companyId } : {});
          return jsonResponse({ ok: true, windows });
        }
        if (action.length === 1 && action[0] === 'log') {
          const query = new URL(request.url).searchParams;
          const companyId = query.get('company_id');
          if (companyId !== null && !ID_PATTERN.test(companyId)) {
            throw new SupportRefusal('bad_request', 'company_id is not valid.', 400);
          }
          const rawLimit = query.get('limit');
          const limit = rawLimit === null ? 200 : Number(rawLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
            throw new SupportRefusal('bad_request', 'limit must be a whole number of 1 to 1000.', 400);
          }
          const log = await deps.store.listLog(companyId ? { companyId, limit } : { limit });
          return jsonResponse({ ok: true, log });
        }
        return notFound();
      }

      const body = await readJsonObject(request);
      if (!body) throw new SupportRefusal('bad_request', 'Send a JSON object.', 400);

      if (action.length === 1 && action[0] === 'companies') {
        const company = await createCompany(deps, { actor, company_name: body.company_name }, nowMs);
        return jsonResponse({ ok: true, company }, 201);
      }
      if (action.length === 1 && action[0] === 'pairing-codes') {
        const made = await createPairingCode(
          deps,
          { actor, company_id: body.company_id, owner_email: body.owner_email },
          nowMs,
        );
        return jsonResponse({ ok: true, code: made.code, expires_at: made.expires_at }, 201);
      }
      if (action.length === 1 && action[0] === 'windows') {
        const opened = await openSupportWindow(
          deps,
          { actor, company_id: body.company_id, reason: body.reason },
          nowMs,
        );
        return jsonResponse({ ok: true, window: opened.window, reused: opened.reused }, 201);
      }
      if (action.length === 3 && action[0] === 'windows' && action[2] === 'read') {
        const read = await readCompanyRowsAsSupport(
          deps,
          { actor, window_id: action[1], screen: body.screen },
          nowMs,
        );
        return jsonResponse({
          ok: true,
          window_id: read.window.id,
          company_id: read.window.company_id,
          screen: read.screen,
          rows: read.rows,
        });
      }
      if (action.length === 3 && action[0] === 'companies' && action[2] === 'app') {
        const company = await switchCompanyApp(
          deps,
          { actor, company_id: action[1], app_on: body.app_on },
          nowMs,
        );
        return jsonResponse({ ok: true, company });
      }
      if (action.length === 3 && action[0] === 'companies' && action[2] === 'freeze') {
        const result = await freezeCompany(deps, { actor, company_id: action[1] }, nowMs);
        return jsonResponse({ ok: true, result });
      }
      if (action.length === 3 && action[0] === 'companies' && action[2] === 'caps') {
        const caps: Record<string, unknown> = {};
        for (const key of ['jobs', 'sandbox_seconds', 'pictures'] as const) {
          if (key in body) caps[key] = body[key];
        }
        for (const key of Object.keys(body)) {
          if (key !== 'jobs' && key !== 'sandbox_seconds' && key !== 'pictures') {
            if (key === 'company_id') throw new SupportRefusal('bad_request', 'The company comes from the path.', 400);
            throw new SupportRefusal('bad_request', `Unknown cap ${key}.`, 400);
          }
        }
        const company = await setCompanyCaps(deps, { actor, company_id: action[1], caps }, nowMs);
        return jsonResponse({ ok: true, company });
      }
      return notFound();
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return {
    GET: (request, context) => handle(request, context, 'GET'),
    POST: (request, context) => handle(request, context, 'POST'),
  };
}

export type WhoLookedHandlers = { GET: (request: Request) => Promise<Response> };

export function makeWhoLookedRoute(getDeps: () => SupportDeps | null): WhoLookedHandlers {
  async function GET(request: Request): Promise<Response> {
    const token = tokenFromRequest(request);
    if (!token) {
      return jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401);
    }
    const deps = getDeps();
    if (!deps) {
      return jsonResponse(
        { ok: false, refusal: 'unavailable', message: 'Support access records are not available right now.' },
        503,
      );
    }
    const found = await authenticateRequest(request, deps.companyVerifier, { allowCookie: true });
    if (!found.ok) {
      return jsonResponse({ ok: false, refusal: found.refusal, message: found.message }, 401);
    }
    const claims: SessionClaims = found.claims;
    if (claims.role !== 'owner') {
      return jsonResponse(
        { ok: false, refusal: 'owner_only', message: 'Only the company owner sees who looked.' },
        403,
      );
    }
    const nowMs = deps.now ? deps.now() : Date.now();
    try {
      const windows = await whoLookedForCompany(deps.store, claims.company_id, nowMs);
      return jsonResponse({ ok: true, windows });
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'unavailable', message: 'Support access records could not be read right now.' },
        503,
      );
    }
  }

  return { GET };
}
