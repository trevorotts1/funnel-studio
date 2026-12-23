// F107 — approvals: the records and one decision (C14).
//
// The engine asks for a yes through its own approval interface; this is the
// cloud side of that interface. One request makes one approval record and one
// row in "waiting on you" (approval_queue, 0002_walls.sql). Only the signed-in
// owner decides; member, support, the agent and the worker are refused. A
// second decision — from the app or from Command Center's mirror — returns the
// first decision back and the approved action runs once. A decision arriving
// from the mirror is accepted only with a fresh 60-second pass for that owner,
// checked by F96 and used once. A publish approval shows exactly what will go
// live and where, built from stored page records (never from the request) and
// kept on the approval record itself.

import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { verifyPass, type PassRefusal } from './auth/pass';
import { jsonResponse } from './auth/http';
import type { SessionVerifier } from './auth/issuer';
import type { Pass } from './auth/schema';
import { readSessionCookieToken, readSessionHeader, type SessionClaims } from './auth/session';
import type { AuthStore } from './auth/store';
import { getAuthDeps } from './auth/server';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from './auth/supabase';
import { SupabaseAuthStore } from './auth/supabase-store';
import { canonicalJson, httpsUrlSchema, idSchema, lineSchema, timeSchema } from './contract/common';
import {
  approvalRequestSchema,
  approvalSchema,
  approvalVersionSchema,
  publishDetailSchema,
} from './contract/cloud';
import { StoreRefusal, validateSession, type StoreSession } from './store';

export const APPROVALS_ROUTE = '/api/approvals';

export function approvalRoute(approvalId: string): string {
  return `${APPROVALS_ROUTE}/${encodeURIComponent(approvalId)}`;
}

// Command Center's mirror posts a decision here with a fresh pass for the owner.
export function approvalDecisionRoute(approvalId: string): string {
  return `${approvalRoute(approvalId)}/decision`;
}

export type ApprovalRecord = z.infer<typeof approvalSchema>;
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
export type ApprovalDecisionStatus = 'approved' | 'changes_requested';
export type ApprovalDecisionInput = 'approve' | 'decline' | 'approved' | 'changes_requested';
export type ApprovalActorKind = 'owner' | 'member' | 'support' | 'agent' | 'worker';

export const DECISION_STATUS: Record<ApprovalDecisionInput, ApprovalDecisionStatus> = {
  approve: 'approved',
  approved: 'approved',
  decline: 'changes_requested',
  changes_requested: 'changes_requested',
};

export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function contractTime(value: unknown): string {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error('a stored time is not a valid time');
  return isoSeconds(ms);
}

// ---------------------------------------------------------------------------
// Refusals and small helpers
// ---------------------------------------------------------------------------

export type ApprovalsRefusalCode =
  | 'no_session'
  | 'invalid_session'
  | 'bad_request'
  | 'not_found'
  | 'owner_only'
  | 'not_allowed'
  | 'approval_expired'
  | 'approval_conflict'
  | 'publish_records_missing'
  | 'action_failed'
  | 'approvals_unavailable';

export class ApprovalsError extends Error {
  readonly code: ApprovalsRefusalCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: ApprovalsRefusalCode, status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApprovalsError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneRecord<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseApprovalRecord(value: unknown): ApprovalRecord {
  const parsed = approvalSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApprovalsError('bad_request', 400, 'The approval record is not in the contract shape.');
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Stored page records behind a publish approval (F107-A4)
// ---------------------------------------------------------------------------

// One stored page's publication record. Every field is copied into the
// approval's publish_detail unchanged; nothing is worked out or invented here.
export const storedPublishPageSchema = z.strictObject({
  page_id: idSchema,
  page_name: lineSchema,
  address: httpsUrlSchema,
  split: lineSchema.nullable(),
  versions: z.array(approvalVersionSchema).min(1).max(2),
});

export type StoredPublishPage = z.infer<typeof storedPublishPageSchema>;

export type PublishRecordSource = {
  loadPublishPages(companyId: string, locationId: string, runId: string): Promise<StoredPublishPage[]> | StoredPublishPage[];
};

export class MemoryPublishRecordSource implements PublishRecordSource {
  private readonly pages = new Map<string, StoredPublishPage[]>();

  private key(companyId: string, locationId: string, runId: string): string {
    return `${companyId}|${locationId}|${runId}`;
  }

  seed(companyId: string, locationId: string, runId: string, pages: readonly StoredPublishPage[]): void {
    this.pages.set(this.key(companyId, locationId, runId), cloneRecord(Array.from(pages)));
  }

  loadPublishPages(companyId: string, locationId: string, runId: string): StoredPublishPage[] {
    return cloneRecord(this.pages.get(this.key(companyId, locationId, runId)) ?? []);
  }
}

// The stored-records reader is connected at fold-in (F95's cloud connection
// supplies stored page publication records); tests pass one directly.
const PUBLISH_RECORDS_SLOT = Symbol.for('funnel-studio.approvals.publish-records');

export function connectPublishRecordSource(source: PublishRecordSource | null): void {
  (globalThis as Record<PropertyKey, unknown>)[PUBLISH_RECORDS_SLOT] = source;
}

export function currentPublishRecordSource(): PublishRecordSource | null {
  const source = (globalThis as Record<PropertyKey, unknown>)[PUBLISH_RECORDS_SLOT];
  return source && typeof source === 'object' ? (source as PublishRecordSource) : null;
}

// The approved action runs once through this runner (the engine's action path
// or a job, connected at fold-in). A replayed decision never reaches it.
export type ApprovedActionRunner = (approval: ApprovalRecord) => Promise<void> | void;

const APPROVED_ACTION_SLOT = Symbol.for('funnel-studio.approvals.action-runner');

export function connectApprovalActionRunner(runner: ApprovedActionRunner | null): void {
  (globalThis as Record<PropertyKey, unknown>)[APPROVED_ACTION_SLOT] = runner;
}

export function currentApprovalActionRunner(): ApprovedActionRunner | null {
  const runner = (globalThis as Record<PropertyKey, unknown>)[APPROVED_ACTION_SLOT];
  return typeof runner === 'function' ? (runner as ApprovedActionRunner) : null;
}

export function buildPublishDetail(
  pages: readonly unknown[],
  objectRef: ApprovalRequest['object'],
): z.infer<typeof publishDetailSchema> {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new ApprovalsError('publish_records_missing', 409, 'The stored page records for this publish are not available.');
  }
  const stored: StoredPublishPage[] = [];
  for (const raw of pages) {
    const parsed = storedPublishPageSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records could not be read.');
    }
    stored.push(parsed.data);
  }
  const selected =
    objectRef.kind === 'page'
      ? stored.filter((page) => objectRef.id === page.page_id || objectRef.id.startsWith(`${page.page_id}:`))
      : stored;
  if (selected.length === 0) {
    throw new ApprovalsError('publish_records_missing', 409, 'The stored page records do not name the page to publish.');
  }
  const parsedDetail = publishDetailSchema.safeParse({ pages: selected });
  if (!parsedDetail.success) {
    throw new ApprovalsError('publish_records_missing', 409, 'The stored page records do not make a publish approval.');
  }
  return parsedDetail.data;
}

// Every word shown for an approval comes from the stored approval record.
export type ApprovalDisplay = {
  approval_id: string;
  kind: string;
  plan: string;
  audience: string;
  action: string;
  target: string;
  undo: string;
  expires_at: string;
  amount: string | null;
  pages: z.infer<typeof publishDetailSchema>['pages'];
  goes_live: string[];
  lines: string[];
};

export function approvalDisplay(input: unknown): ApprovalDisplay {
  const record = parseApprovalRecord(input);
  const request = record.request;
  const obj = request.object;
  const target = `${obj.kind} ${obj.id}${obj.revision !== undefined ? `, revision ${obj.revision}` : ''}`;
  const amount = request.amount ? `${request.amount.amount_minor} ${request.amount.currency} (minor units)` : null;
  const pages: z.infer<typeof publishDetailSchema>['pages'] = (record.publish_detail?.pages ?? []).map((page) => ({
    page_id: page.page_id,
    page_name: page.page_name,
    address: page.address,
    split: page.split,
    versions: page.versions.map((version) => ({
      version: version.version,
      version_name: version.version_name,
      look: version.look,
      look_lines: [...version.look_lines],
      narrow_picture_ref: version.narrow_picture_ref,
      wide_picture_ref: version.wide_picture_ref,
      measured_checks: version.measured_checks.map((check) => ({
        check_name: check.check_name,
        passed: check.passed,
        detail: check.detail,
      })),
    })),
  }));

  const goesLive: string[] = [];
  for (const page of pages) {
    goesLive.push(
      `Goes live: ${page.page_name} (${page.page_id}) at ${page.address}. Split: ${page.split ?? 'none'}.`,
    );
    for (const version of page.versions) {
      const lookLine = version.look_lines.length > 0 ? `${version.look} - ${version.look_lines.join(' ')}` : version.look;
      const lookText = lookLine.endsWith('.') ? lookLine : `${lookLine}.`;
      goesLive.push(`Version ${version.version} (${version.version_name}): Look: ${lookText}`);
      goesLive.push(
        `Pictures: phone ${version.narrow_picture_ref ?? 'none'}, desktop ${version.wide_picture_ref ?? 'none'}.`,
      );
      for (const check of version.measured_checks) {
        goesLive.push(
          `Check ${check.check_name}: ${check.passed ? 'Passed' : 'Failed'}${check.detail ? ` (${check.detail})` : ''}.`,
        );
      }
    }
  }

  const lines = [
    `Plan: ${request.plan}`,
    `Audience: ${request.audience}`,
    `Action: ${request.action}`,
    `Object: ${target}`,
    ...(amount !== null ? [`Amount: ${amount}`] : []),
    `Expires: ${request.expires_at}`,
    `Undo: ${request.undo}`,
    ...goesLive,
  ];
  return {
    approval_id: record.approval_id,
    kind: request.kind,
    plan: request.plan,
    audience: request.audience,
    action: request.action,
    target,
    undo: request.undo,
    expires_at: request.expires_at,
    amount,
    pages,
    goes_live: goesLive,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Ask: one request makes one record and one "waiting on you" row
// ---------------------------------------------------------------------------

export const approvalAskSchema = z.strictObject({
  approval_id: idSchema.optional(),
  request_key: idSchema.optional(),
  location_id: idSchema,
  run_id: idSchema,
  request: approvalRequestSchema,
});

export type AskApprovalInput = z.infer<typeof approvalAskSchema>;

export function deriveApprovalId(companyId: string, requestKey: string): string {
  const hex = createHash('sha256').update(`ufa-approval:1:${companyId}:${requestKey}`, 'utf8').digest('hex');
  return `apr_${hex.slice(0, 24)}`;
}

function checkRequestRules(request: ApprovalRequest, nowMs: number): void {
  if (Date.parse(request.expires_at) <= nowMs) {
    throw new ApprovalsError('approval_expired', 400, 'This approval request has already run out.');
  }
  const spendKind = request.kind === 'paid_asset_budget' || request.kind === 'paid_launch';
  if (request.amount !== null && !spendKind) {
    throw new ApprovalsError('bad_request', 400, `A ${request.kind} approval never carries an amount.`);
  }
  if (request.kind === 'paid_asset_budget' && (request.amount === null || request.amount.amount_minor <= 0)) {
    throw new ApprovalsError('bad_request', 400, 'A paid_asset_budget approval needs a positive amount.');
  }
}

export type ApprovalQueueRow = {
  id?: string;
  company_id: string;
  approval_id: string;
  location_id: string;
  run_id: string;
  request: ApprovalRequest;
  status: 'pending';
  created_at: string;
};

export const approvalQueueRowSchema = z.strictObject({
  id: idSchema.optional(),
  company_id: idSchema,
  approval_id: idSchema,
  location_id: idSchema,
  run_id: idSchema,
  request: approvalRequestSchema,
  status: z.literal('pending'),
  created_at: timeSchema,
});

// ---------------------------------------------------------------------------
// Storage seam: F94's approvals table and approval_queue view
// ---------------------------------------------------------------------------

export type ApprovalDecisionWrite = {
  updated: ApprovalRecord | null;
  existing: ApprovalRecord | null;
};

export interface ApprovalsStore {
  insert(record: ApprovalRecord): Promise<{ record: ApprovalRecord; created: boolean }>;
  get(companyId: string, approvalId: string): Promise<ApprovalRecord | null>;
  list(companyId: string): Promise<ApprovalRecord[]>;
  listWaiting(companyId: string): Promise<ApprovalQueueRow[]>;
  decide(
    companyId: string,
    approvalId: string,
    status: ApprovalDecisionStatus,
    decidedBy: { kind: 'owner'; id: string },
    decidedAt: string,
    decidedIn: 'chat' | 'command_center' | 'terminal' | 'app',
  ): Promise<ApprovalDecisionWrite>;
}

function sameApprovalRequest(left: ApprovalRecord, right: ApprovalRecord): boolean {
  return (
    canonicalJson({
      company_id: left.company_id,
      approval_id: left.approval_id,
      location_id: left.location_id,
      run_id: left.run_id,
      request: left.request,
      publish_detail: left.publish_detail,
    }) ===
    canonicalJson({
      company_id: right.company_id,
      approval_id: right.approval_id,
      location_id: right.location_id,
      run_id: right.run_id,
      request: right.request,
      publish_detail: right.publish_detail,
    })
  );
}

type MemoryRow = { record: ApprovalRecord; created_at: string };

export class MemoryApprovalsStore implements ApprovalsStore {
  private readonly rows: MemoryRow[] = [];

  private find(companyId: string, approvalId: string): MemoryRow | null {
    return this.rows.find((row) => row.record.company_id === companyId && row.record.approval_id === approvalId) ?? null;
  }

  async insert(record: ApprovalRecord): Promise<{ record: ApprovalRecord; created: boolean }> {
    const parsed = parseApprovalRecord(record);
    const existing = this.find(parsed.company_id, parsed.approval_id);
    if (existing) {
      if (sameApprovalRequest(existing.record, parsed)) {
        return { record: cloneRecord(existing.record), created: false };
      }
      throw new ApprovalsError('approval_conflict', 409, 'This approval id already belongs to another request.');
    }
    const parsedAgain = parseApprovalRecord(record);
    this.rows.push({ record: cloneRecord(parsedAgain), created_at: isoSeconds(Date.now()) });
    return { record: cloneRecord(parsedAgain), created: true };
  }

  async get(companyId: string, approvalId: string): Promise<ApprovalRecord | null> {
    const found = this.find(companyId, approvalId);
    return found ? cloneRecord(found.record) : null;
  }

  async list(companyId: string): Promise<ApprovalRecord[]> {
    return this.rows
      .filter((row) => row.record.company_id === companyId)
      .map((row) => cloneRecord(row.record));
  }

  async listWaiting(companyId: string): Promise<ApprovalQueueRow[]> {
    return this.rows
      .filter((row) => row.record.company_id === companyId && row.record.status === 'pending')
      .map((row) => ({
        company_id: row.record.company_id,
        approval_id: row.record.approval_id,
        location_id: row.record.location_id,
        run_id: row.record.run_id,
        request: cloneRecord(row.record.request),
        status: 'pending' as const,
        created_at: row.created_at,
      }));
  }

  async decide(
    companyId: string,
    approvalId: string,
    status: ApprovalDecisionStatus,
    decidedBy: { kind: 'owner'; id: string },
    decidedAt: string,
    decidedIn: 'chat' | 'command_center' | 'terminal' | 'app',
  ): Promise<ApprovalDecisionWrite> {
    const found = this.find(companyId, approvalId);
    if (!found) return { updated: null, existing: null };
    if (found.record.status !== 'pending') {
      return { updated: null, existing: cloneRecord(found.record) };
    }
    found.record = parseApprovalRecord({
      ...found.record,
      status,
      decided_by: decidedBy,
      decided_at: decidedAt,
      decided_in: decidedIn,
    });
    return { updated: cloneRecord(found.record), existing: null };
  }
}

type ApprovalDbRow = {
  company_id?: unknown;
  approval_id?: unknown;
  location_id?: unknown;
  run_id?: unknown;
  request?: unknown;
  status?: unknown;
  decided_by?: unknown;
  decided_at?: unknown;
  decided_in?: unknown;
  publish_detail?: unknown;
};

function approvalFromRow(row: ApprovalDbRow, companyId: string): ApprovalRecord {
  if (row.company_id !== companyId) {
    throw new Error('an approval row belongs to another company');
  }
  const parsed = approvalSchema.safeParse({
    approval_id: row.approval_id,
    company_id: row.company_id,
    location_id: row.location_id,
    run_id: row.run_id,
    request: row.request,
    status: row.status,
    decided_by: row.decided_by ?? null,
    decided_at: typeof row.decided_at === 'string' ? contractTime(row.decided_at) : null,
    decided_in: row.decided_in ?? null,
    publish_detail: row.publish_detail ?? null,
  });
  if (!parsed.success) throw new Error('a stored approval row is not in the contract shape');
  return parsed.data;
}

function isUniqueViolation(error: { code?: unknown; message?: unknown } | null): boolean {
  return error?.code === '23505' || /duplicate key/i.test(String(error?.message ?? ''));
}

export class SupabaseApprovalsStore implements ApprovalsStore {
  constructor(private readonly client: SupabaseClient) {}

  async insert(record: ApprovalRecord): Promise<{ record: ApprovalRecord; created: boolean }> {
    const parsed = parseApprovalRecord(record);
    const insert = {
      company_id: parsed.company_id,
      approval_id: parsed.approval_id,
      location_id: parsed.location_id,
      run_id: parsed.run_id,
      request: parsed.request,
      status: parsed.status,
      decided_by: parsed.decided_by,
      decided_at: parsed.decided_at,
      decided_in: parsed.decided_in,
      publish_detail: parsed.publish_detail,
    };
    const { data, error } = await this.client.from('approvals').insert(insert).select('*').single();
    if (!error && data) {
      const stored = approvalFromRow(data as ApprovalDbRow, parsed.company_id);
      if (!sameApprovalRequest(stored, parsed)) {
        throw new ApprovalsError('approval_conflict', 409, 'This approval id already belongs to another request.');
      }
      return { record: stored, created: true };
    }
    if (!isUniqueViolation(error as { code?: unknown; message?: unknown } | null)) {
      throw new Error('an approval could not be stored');
    }
    const { data: existing, error: readError } = await this.client
      .from('approvals')
      .select('*')
      .eq('company_id', parsed.company_id)
      .eq('approval_id', parsed.approval_id)
      .maybeSingle();
    if (readError) throw new Error('an approval could not be read');
    if (!existing) throw new Error('an approval conflicted with a row that could not be read');
    const stored = approvalFromRow(existing as ApprovalDbRow, parsed.company_id);
    if (!sameApprovalRequest(stored, parsed)) {
      throw new ApprovalsError('approval_conflict', 409, 'This approval id already belongs to another request.');
    }
    return { record: stored, created: false };
  }

  async get(companyId: string, approvalId: string): Promise<ApprovalRecord | null> {
    const { data, error } = await this.client
      .from('approvals')
      .select('*')
      .eq('company_id', companyId)
      .eq('approval_id', approvalId)
      .maybeSingle();
    if (error) throw new Error('an approval could not be read');
    return data ? approvalFromRow(data as ApprovalDbRow, companyId) : null;
  }

  async list(companyId: string): Promise<ApprovalRecord[]> {
    const { data, error } = await this.client
      .from('approvals')
      .select('*')
      .eq('company_id', companyId)
      .order('created_at', { ascending: true });
    if (error) throw new Error('approvals could not be read');
    const rows = Array.isArray(data) ? (data as ApprovalDbRow[]) : [];
    return rows.map((row) => approvalFromRow(row, companyId));
  }

  async listWaiting(companyId: string): Promise<ApprovalQueueRow[]> {
    const { data, error } = await this.client
      .from('approval_queue')
      .select('*')
      .eq('company_id', companyId)
      .order('created_at', { ascending: true });
    if (error) throw new Error('the waiting list could not be read');
    const rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
    return rows.map((row) => {
      if (row.company_id !== companyId) throw new Error('a waiting approval belongs to another company');
      const parsed = approvalQueueRowSchema.safeParse({
        id: typeof row.id === 'string' ? row.id : undefined,
        company_id: row.company_id,
        approval_id: row.approval_id,
        location_id: row.location_id,
        run_id: row.run_id,
        request: row.request,
        status: row.status,
        created_at: contractTime(row.created_at),
      });
      if (!parsed.success) throw new Error('a waiting approval row is not in the contract shape');
      return parsed.data;
    });
  }

  async decide(
    companyId: string,
    approvalId: string,
    status: ApprovalDecisionStatus,
    decidedBy: { kind: 'owner'; id: string },
    decidedAt: string,
    decidedIn: 'chat' | 'command_center' | 'terminal' | 'app',
  ): Promise<ApprovalDecisionWrite> {
    const { data, error } = await this.client
      .from('approvals')
      .update({ status, decided_by: decidedBy, decided_at: decidedAt, decided_in: decidedIn })
      .eq('company_id', companyId)
      .eq('approval_id', approvalId)
      .eq('status', 'pending')
      .select('*')
      .maybeSingle();
    if (error) throw new Error('the approval decision could not be saved');
    if (data) {
      return { updated: approvalFromRow(data as ApprovalDbRow, companyId), existing: null };
    }
    // Another decision won the pending row first: hand the first decision back.
    const existing = await this.get(companyId, approvalId);
    return { updated: null, existing };
  }
}

// ---------------------------------------------------------------------------
// The one decision
// ---------------------------------------------------------------------------

export type DecisionResult = {
  approval: ApprovalRecord;
  replayed: boolean;
  action_ran: boolean;
};

export async function askApproval(
  input: AskApprovalInput,
  options: {
    companyId: string;
    store: ApprovalsStore;
    publishRecords?: PublishRecordSource | null;
    now: Date;
  },
): Promise<{ approval: ApprovalRecord; created: boolean }> {
  const parsed = approvalAskSchema.parse(input);
  checkRequestRules(parsed.request, options.now.getTime());
  const approvalId =
    parsed.approval_id ??
    (parsed.request_key
      ? deriveApprovalId(options.companyId, parsed.request_key)
      : `apr_${randomUUID().replace(/-/g, '')}`);
  idSchema.parse(approvalId);

  let publishDetail: z.infer<typeof publishDetailSchema> | null = null;
  if (parsed.request.kind === 'publish') {
    const source = options.publishRecords ?? currentPublishRecordSource();
    if (!source) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records for this publish are not available.');
    }
    const storedPages = await source.loadPublishPages(options.companyId, parsed.location_id, parsed.run_id);
    publishDetail = buildPublishDetail(storedPages, parsed.request.object);
  }

  const record = parseApprovalRecord({
    approval_id: approvalId,
    company_id: options.companyId,
    location_id: parsed.location_id,
    run_id: parsed.run_id,
    request: parsed.request,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    decided_in: null,
    publish_detail: publishDetail,
  });
  const stored = await options.store.insert(record);
  return { approval: stored.record, created: stored.created };
}

export async function decideApproval(input: {
  store: ApprovalsStore;
  companyId: string;
  approvalId: string;
  decision: ApprovalDecisionStatus;
  actor: { kind: ApprovalActorKind; id: string };
  decidedIn: 'chat' | 'command_center' | 'terminal' | 'app';
  now: Date;
  runApprovedAction?: ApprovedActionRunner | null;
}): Promise<DecisionResult> {
  if (input.actor.kind !== 'owner') {
    throw new ApprovalsError('owner_only', 403, 'Only the signed-in owner can decide an approval.');
  }
  if (!idSchema.safeParse(input.actor.id).success) {
    throw new ApprovalsError('owner_only', 403, 'Only the signed-in owner can decide an approval.');
  }
  if (input.decision !== 'approved' && input.decision !== 'changes_requested') {
    throw new ApprovalsError('bad_request', 400, 'A decision is approved or changes_requested.');
  }

  const existing = await input.store.get(input.companyId, input.approvalId);
  if (!existing) throw new ApprovalsError('not_found', 404, 'That approval is not in this company.');
  const record = parseApprovalRecord(existing);
  if (record.status !== 'pending') {
    return { approval: record, replayed: true, action_ran: false };
  }
  const nowMs = input.now.getTime();
  if (Date.parse(record.request.expires_at) <= nowMs) {
    throw new ApprovalsError('approval_expired', 409, 'This approval has run out.');
  }

  const decidedAt = isoSeconds(nowMs);
  const outcome = await input.store.decide(
    input.companyId,
    input.approvalId,
    input.decision,
    { kind: 'owner', id: input.actor.id },
    decidedAt,
    input.decidedIn,
  );
  if (outcome.updated === null) {
    if (!outcome.existing) throw new ApprovalsError('not_found', 404, 'That approval is not in this company.');
    return { approval: parseApprovalRecord(outcome.existing), replayed: true, action_ran: false };
  }
  const updated = parseApprovalRecord(outcome.updated);
  const runner = input.runApprovedAction ?? currentApprovalActionRunner();
  let actionRan = false;
  // shortcut: the winning decision calls the runner once in this request; a
  // crash between the saved decision and the runner needs the engine's durable
  // job to claim it by approval_id. Upgrade when F95/F98's action job lands.
  if (input.decision === 'approved' && runner) {
    try {
      await runner(updated);
    } catch {
      // The decision is stored and only the winning caller reaches the runner;
      // a retry returns the first decision and never runs the action twice.
      throw new ApprovalsError('action_failed', 500, 'The decision was saved, but the action could not run.');
    }
    actionRan = true;
  }
  return { approval: updated, replayed: false, action_ran: actionRan };
}

// ---------------------------------------------------------------------------
// Mirror decision: a fresh pass for that owner, used once
// ---------------------------------------------------------------------------

export async function verifyMirrorPass(
  authStore: AuthStore,
  input: { pass: unknown; appAddress: string; nowMs: number },
): Promise<{ ok: true; pass: Pass; box: { id: string; company_id: string } } | PassRefusal> {
  const rawBoxId =
    isObject(input.pass) && typeof (input.pass as { box_id?: unknown }).box_id === 'string'
      ? ((input.pass as { box_id: string }).box_id)
      : null;
  const box = rawBoxId ? await authStore.getPairedBox(rawBoxId) : null;
  // The mirror calls server to server; the pass is checked exactly as F96
  // checks it, with the paired box's own address as the sender.
  const verified = await verifyPass(
    authStore,
    { pass: input.pass, appAddress: input.appAddress, origin: box?.box_address },
    input.nowMs,
  );
  if (!verified.ok) return verified;

  const membership = await authStore.getMembership(verified.pass.company_id, verified.pass.owner_id);
  if (!membership) {
    return {
      ok: false,
      refusal: 'pass_owner_not_member',
      message: 'The pass names a person who is not a member of that company.',
      status: 403,
    };
  }
  if (membership.role !== 'owner') {
    return {
      ok: false,
      refusal: 'pass_owner_not_owner',
      message: 'The pass names a person who is not an owner of that company.',
      status: 403,
    };
  }
  const used = await authStore.recordUsedPass({
    company_id: verified.pass.company_id,
    pass_id: verified.pass.pass_id,
    box_id: verified.box.id,
    owner_id: verified.pass.owner_id,
    issued_at: verified.pass.issued_at,
    expires_at: verified.pass.expires_at,
    used_at: isoSeconds(input.nowMs),
  });
  if (!used.ok) {
    return { ok: false, refusal: 'pass_used', message: 'This pass was used before.', status: 409 };
  }
  return verified;
}

// ---------------------------------------------------------------------------
// Routes: session first, company from the session or the verified pass
// ---------------------------------------------------------------------------

export type ApprovalsDeps = {
  verifier: SessionVerifier;
  authStore: AuthStore;
  appAddress: string;
  store: ApprovalsStore;
  publishRecords?: PublishRecordSource | null;
  runApprovedAction?: ApprovedActionRunner | null;
  now?: () => Date;
};

export type ApprovalRouteContext = { params: Promise<{ approvalId?: string | string[] }> };

export const approvalDecisionBodySchema = z.strictObject({
  approval_id: idSchema,
  decision: z.enum(['approve', 'decline', 'approved', 'changes_requested']),
  request_key: idSchema.optional(),
  pass: z.unknown().optional(),
});

export type ApprovalsHandlers = {
  list: (request: Request) => Promise<Response>;
  ask: (request: Request) => Promise<Response>;
  getOne: (request: Request, context: ApprovalRouteContext) => Promise<Response>;
  decide: (request: Request, context: ApprovalRouteContext) => Promise<Response>;
};

function refuse(code: string, message: string, status: number, details: Record<string, unknown> = {}): Response {
  return jsonResponse({ ok: false, refusal: code, message, ...details }, status);
}

async function routeApprovalId(context: ApprovalRouteContext): Promise<string | null> {
  let params: { approvalId?: string | string[] };
  try {
    params = await context.params;
  } catch {
    return null;
  }
  const raw = params?.approvalId;
  return typeof raw === 'string' && idSchema.safeParse(raw).success ? raw : null;
}

async function authoriseSession(
  request: Request,
  getDeps: () => ApprovalsDeps | null,
): Promise<{ ok: true; deps: ApprovalsDeps; session: StoreSession } | { ok: false; response: Response }> {
  const token = readSessionHeader(request) ?? readSessionCookieToken(request);
  if (!token) return { ok: false, response: refuse('no_session', 'A session is needed.', 401) };
  const deps = getDeps();
  if (!deps) return { ok: false, response: refuse('approvals_unavailable', 'Approvals are not available right now.', 503) };
  let claims: SessionClaims;
  try {
    const verified = await deps.verifier.verify(token);
    if (!verified.ok) throw new Error('invalid');
    claims = verified.claims;
  } catch {
    return { ok: false, response: refuse('invalid_session', 'The session is not valid.', 401) };
  }
  if (claims.app_on !== true) {
    return { ok: false, response: jsonResponse({ ok: false, refusal: 'not_found', message: 'Not found.' }, 404) };
  }
  try {
    const session = validateSession({ userId: claims.owner_id, companyId: claims.company_id, role: claims.role });
    return { ok: true, deps, session };
  } catch {
    return { ok: false, response: refuse('invalid_session', 'The session is not valid.', 401) };
  }
}

function approvalsErrorResponse(error: unknown): Response {
  if (error instanceof ApprovalsError) {
    return refuse(error.code, error.message, error.status, error.details);
  }
  if (error instanceof StoreRefusal) {
    if (/support sessions are read-only/.test(error.message)) {
      return refuse('owner_only', 'A support session can only read.', 403);
    }
    return refuse('bad_request', error.message, 400);
  }
  return refuse('approvals_unavailable', 'Approvals are not available right now.', 500);
}

export function getApprovalsDeps(): ApprovalsDeps | null {
  const auth = getAuthDeps();
  const admin = readSupabaseAdminEnv();
  if (!auth || !admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  const nowMs = auth.now;
  return {
    verifier: auth.verifier,
    authStore: new SupabaseAuthStore(client),
    appAddress: auth.appAddress,
    store: new SupabaseApprovalsStore(client),
    // shortcut: stored page publication records and the approved-action runner
    // are connected at fold-in (F95's stored records and the engine's action
    // path); until then a publish ask refuses and an approval still records.
    publishRecords: {
      loadPublishPages: (companyId: string, locationId: string, runId: string) =>
        currentPublishRecordSource()?.loadPublishPages(companyId, locationId, runId) ?? [],
    },
    runApprovedAction: currentApprovalActionRunner(),
    now: nowMs ? () => new Date(nowMs()) : undefined,
  };
}

export function makeApprovalsHandlers(getDeps: () => ApprovalsDeps | null): ApprovalsHandlers {
  async function list(request: Request): Promise<Response> {
    const auth = await authoriseSession(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const [approvals, waiting] = await Promise.all([
        auth.deps.store.list(auth.session.companyId),
        auth.deps.store.listWaiting(auth.session.companyId),
      ]);
      return jsonResponse({ ok: true, approvals, waiting_on_you: waiting });
    } catch (error) {
      return approvalsErrorResponse(error);
    }
  }

  async function ask(request: Request): Promise<Response> {
    const auth = await authoriseSession(request, getDeps);
    if (!auth.ok) return auth.response;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return refuse('bad_request', 'Send a JSON object.', 400);
    }
    if (!isObject(body)) return refuse('bad_request', 'Send a JSON object.', 400);
    if ('company_id' in body) return refuse('bad_request', 'The company comes from the signed-in session.', 400);
    if (auth.session.role === 'support') {
      return refuse('not_allowed', 'A support session can only read.', 403);
    }
    const parsed = approvalAskSchema.safeParse(body);
    if (!parsed.success) return refuse('bad_request', 'Send a valid approval request.', 400);
    try {
      const now = (auth.deps.now ?? (() => new Date()))();
      const result = await askApproval(parsed.data, {
        companyId: auth.session.companyId,
        store: auth.deps.store,
        publishRecords: auth.deps.publishRecords ?? null,
        now,
      });
      return jsonResponse({ ok: true, approval: result.approval, created: result.created }, result.created ? 201 : 200);
    } catch (error) {
      return approvalsErrorResponse(error);
    }
  }

  async function getOne(request: Request, context: ApprovalRouteContext): Promise<Response> {
    const auth = await authoriseSession(request, getDeps);
    if (!auth.ok) return auth.response;
    const approvalId = await routeApprovalId(context);
    if (!approvalId) return refuse('bad_request', 'A valid approval id is needed.', 400);
    try {
      const approval = await auth.deps.store.get(auth.session.companyId, approvalId);
      if (!approval) return refuse('not_found', 'That approval is not in this company.', 404);
      return jsonResponse({ ok: true, approval, display: approvalDisplay(approval) });
    } catch (error) {
      return approvalsErrorResponse(error);
    }
  }

  async function decide(request: Request, context: ApprovalRouteContext): Promise<Response> {
    let body: unknown = null;
    try {
      body = await request.json();
    } catch {
      body = null;
    }
    const bodyObject = isObject(body) ? body : null;
    const hasPass = bodyObject !== null && Object.prototype.hasOwnProperty.call(bodyObject, 'pass') && bodyObject.pass !== undefined;

    if (hasPass) {
      if (!bodyObject) return refuse('bad_request', 'Send a JSON object.', 400);
      const approvalId = await routeApprovalId(context);
      if (!approvalId) return refuse('bad_request', 'A valid approval id is needed.', 400);
      if (bodyObject.approval_id !== approvalId) {
        return refuse('bad_request', 'approval_id in the body must match the address.', 400);
      }
      const parsed = approvalDecisionBodySchema.safeParse(bodyObject);
      if (!parsed.success) return refuse('bad_request', 'Send a valid approval decision.', 400);
      const deps = getDeps();
      if (!deps) return refuse('approvals_unavailable', 'Approvals are not available right now.', 503);
      const now = (deps.now ?? (() => new Date()))();
      const verified = await verifyMirrorPass(deps.authStore, {
        pass: parsed.data.pass,
        appAddress: deps.appAddress,
        nowMs: now.getTime(),
      });
      if (!verified.ok) return refuse(verified.refusal, verified.message, verified.status);
      try {
        const result = await decideApproval({
          store: deps.store,
          companyId: verified.pass.company_id,
          approvalId,
          decision: DECISION_STATUS[parsed.data.decision],
          actor: { kind: 'owner', id: verified.pass.owner_id },
          decidedIn: 'command_center',
          now,
          runApprovedAction: deps.runApprovedAction ?? null,
        });
        return jsonResponse({
          ok: true,
          approval: result.approval,
          status: result.approval.status,
          replayed: result.replayed,
          request_key: parsed.data.request_key ?? null,
        });
      } catch (error) {
        return approvalsErrorResponse(error);
      }
    }

    const auth = await authoriseSession(request, getDeps);
    if (!auth.ok) return auth.response;
    if (!bodyObject) return refuse('bad_request', 'Send a JSON object.', 400);
    if ('company_id' in bodyObject) {
      return refuse('bad_request', 'The company comes from the signed-in session.', 400);
    }
    const approvalId = await routeApprovalId(context);
    if (!approvalId) return refuse('bad_request', 'A valid approval id is needed.', 400);
    if (bodyObject.approval_id !== approvalId) {
      return refuse('bad_request', 'approval_id in the body must match the address.', 400);
    }
    const parsed = approvalDecisionBodySchema.safeParse(bodyObject);
    if (!parsed.success) return refuse('bad_request', 'Send a valid approval decision.', 400);
    try {
      const now = (auth.deps.now ?? (() => new Date()))();
      const result = await decideApproval({
        store: auth.deps.store,
        companyId: auth.session.companyId,
        approvalId,
        decision: DECISION_STATUS[parsed.data.decision],
        actor: { kind: auth.session.role, id: auth.session.userId },
        decidedIn: 'app',
        now,
        runApprovedAction: auth.deps.runApprovedAction ?? null,
      });
      return jsonResponse({ ok: true, approval: result.approval, replayed: result.replayed });
    } catch (error) {
      return approvalsErrorResponse(error);
    }
  }

  return { list, ask, getOne, decide };
}
