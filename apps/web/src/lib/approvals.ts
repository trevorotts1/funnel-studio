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
import { ownerSeatOfBox, verifyPass, type PassRefusal } from './auth/pass';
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
  followUpWords,
  approvalSchema,
  approvalVersionSchema,
  publishDetailSchema,
} from './contract/cloud';
import { StoreRefusal, validateSession, type StoreSession } from './store';
import { createJob, resumeWaitingJob, SupabaseJobStore, type JobStore } from './jobs';
import { callEngine } from './engine';
import { pagePictureRef } from './engine-files';
import { ENGINE_SCHEMA } from './engine-store';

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

export const NO_MODEL_LINE = 'No AI model is chosen yet. Choose one in Connections.';
export const NO_MODEL_NAME_LINE = 'Your chosen connection names no model. Choose a model in Connections.';

// What the owner is told when the company has no model to write a page with; null when it has one.
export function missingModelLine(chosen: { model: string | null } | null): string | null {
  if (!chosen) return NO_MODEL_LINE;
  return chosen.model ? null : NO_MODEL_NAME_LINE;
}

export type ApprovalsRefusalCode =
  | 'no_session'
  | 'invalid_session'
  | 'bad_request'
  | 'not_found'
  | 'owner_only'
  | 'not_allowed'
  | 'approval_expired'
  | 'approval_conflict'
  | 'no_model'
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
  address: httpsUrlSchema.nullable(),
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

// Stored engine records of a page that can go live: Skill 6's current install
// and publish records, and Skill 71's page revisions (look and pictures).
const PAGE_PUBLICATION_KINDS = new Set(['skill06_current', 'skill06_publish', 'page_revision', 'page_checks']);

// The page's test and its split, as the engine keeps them: ufa/experiments/native_split, and the finish of
// ufa/experiments/finish, which writes `test_finish` and never `split_finish`.
const SPLIT_KINDS = ['experiment', 'split_run', 'split_finish', 'test_finish'];

// A finish that was begun and never confirmed: sent with no answer yet, no answer at all, or handed to the owner to do by hand.
const FINISH_NOT_CONFIRMED = ['stopping', 'unknown', 'operator_required'];
// The other finisher, split.finish (ufa/experiments/native_split), stores no record unless the stop is confirmed, so
// its own stored command is read: the engine store's `commands` rows, whose texts are JSON with sorted keys and no spaces.
const SPLIT_FINISH_COMMANDS = '%"action":"split.finish"%';

function storedJsonObject(text: unknown): Record<string, unknown> {
  try {
    const parsed = typeof text === 'string' ? (JSON.parse(text) as unknown) : null;
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// A split.finish of this test that was begun and has no result, or whose result is neither done nor a refusal:
// Skill 6 was asked to stop the split and nobody stored how far it came. A refusal sent nothing; a done either
// stored the stop (`split_finish`) or only handed over the by-hand step.
function splitFinishNotSettled(commands: readonly unknown[], experimentId: unknown): boolean {
  return commands.some((row) => {
    if (!isObject(row)) return false;
    const command = storedJsonObject(row.command_text);
    if (command.action !== 'split.finish' || !isObject(command.inputs) || command.inputs.experiment_id !== experimentId) {
      return false;
    }
    return !['done', 'refused'].includes(String(storedJsonObject(row.result_text).state));
  });
}
const SPLIT_NOT_SETTLED =
  'Not settled: a finish of this test was begun and is not confirmed, so the split may be running or stopped; read the live page';

// Where each page of the campaign lives (ufa/core/contracts/schemas/destination.json): its pages hold their own address.
const DESTINATION_KIND = 'destination';

function storedLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  return clean.length > 0 ? clean.slice(0, 300) : null;
}

function storedIdOrNull(value: unknown): string | null {
  return typeof value === 'string' && idSchema.safeParse(value).success ? value : null;
}

function storedRecordBody(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isObject(parsed) && isObject(parsed.body) ? parsed.body : null;
  } catch {
    return null;
  }
}

function storedLookValue(receipt: Record<string, unknown> | null): 'passed' | 'round 2 of 3' | 'blocked' | 'not looked at' {
  if (!receipt) return 'not looked at';
  const status = typeof receipt.status === 'string' ? receipt.status : '';
  const round = typeof receipt.round === 'number' && Number.isFinite(receipt.round) ? receipt.round : 1;
  if (status === 'passed') return round >= 2 ? 'round 2 of 3' : 'passed';
  if (status === 'no_sight' || status === '') return 'not looked at';
  return 'blocked';
}

// The newest revision of every whole record of these kinds, by `kind|record_id`.
function latestRecords(
  rows: readonly unknown[],
  kinds: readonly string[],
  locationId: string,
  runId: string,
): Map<string, Record<string, unknown>> {
  const latest = new Map<string, Record<string, unknown>>();
  for (const raw of rows) {
    if (!isObject(raw) || typeof raw.text !== 'string' || !kinds.includes(String(raw.kind))) continue;
    let record: unknown = null;
    try {
      record = JSON.parse(raw.text);
    } catch {
      record = null;
    }
    if (!isObject(record)) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records could not be read.');
    }
    if (record.location_id !== locationId || record.run_id !== runId) continue;
    const key = `${raw.kind}|${raw.record_id}`;
    if (Number(record.revision) >= Number(latest.get(key)?.revision ?? 0)) latest.set(key, record);
  }
  return latest;
}

// The page's own Convert & Flow address, from the stored destinations. Null when none holds one, or when two disagree.
function storedLiveAddress(rows: readonly unknown[], locationId: string, runId: string, pageKey: string): string | null {
  const found = new Set<string>();
  for (const destination of latestRecords(rows, [DESTINATION_KIND], locationId, runId).values()) {
    for (const page of Array.isArray(destination.pages) ? destination.pages : []) {
      if (!isObject(page) || page.page_key !== pageKey) continue;
      const address = httpsUrlSchema.safeParse(page.address);
      if (address.success) found.add(address.data);
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

// The split of one page, from its one open test. A verified or restored test, or a stopped split, is over;
// a test closed to analysis still splits visitors until a finish stops it, and a finish Skill 6 refused leaves it running.
// An unresolved test, or a finish that is not confirmed, is neither: nobody knows until the live page is read.
function storedSplit(
  rows: readonly unknown[],
  commands: readonly unknown[],
  locationId: string,
  runId: string,
  pageKey: string,
): string | null {
  const latest = latestRecords(rows, SPLIT_KINDS, locationId, runId);
  const open = [...latest]
    .filter(([key]) => key.startsWith('experiment|'))
    .map(([, record]) => record)
    .filter((test) => isObject(test.route) && test.route.page_key === pageKey)
    .filter((test) => !['none', 'verified', 'restored'].includes(String(test.state)))
    .at(-1);
  if (!open) return null;
  const bodyOf = (kind: string): Record<string, unknown> => {
    const body = latest.get(`${kind}|${runId}:${open.experiment_id}`)?.body;
    return isObject(body) ? body : {};
  };
  if (bodyOf('split_finish').stopped === true) return null;
  const finish = bodyOf('test_finish');
  // Skill 6 answers failed only once its recipe ran and stopped part way; a refusal sent nothing.
  const failedAfterSending = finish.state === 'failed' && finish.child_state !== 'refused';
  if (
    open.state === 'unresolved' ||
    FINISH_NOT_CONFIRMED.includes(String(finish.state)) ||
    failedAfterSending ||
    splitFinishNotSettled(commands, open.experiment_id)
  ) {
    return SPLIT_NOT_SETTLED;
  }
  const { control_traffic: a, variant_traffic: b } = bodyOf('split_run');
  if (typeof a === 'number' && typeof b === 'number') {
    return `Running now: version A gets ${a} percent, version B gets ${b} percent`;
  }
  return open.state === 'planned'
    ? 'Test planned between version A and version B; it starts only with its own yes'
    : 'A test is open on this page, but its split is not stored';
}

// The look of a stored receipt, and the lines that failed, as the owner reads them.
export function storedLook(value: unknown): { look: ReturnType<typeof storedLookValue>; look_lines: string[] } {
  const receipt = isObject(value) ? value : null;
  const look_lines: string[] = [];
  for (const field of ['failing_lines', 'automatic_fails'] as const) {
    const list = receipt?.[field];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const line = storedLine(item);
      if (line) look_lines.push(line);
    }
  }
  return { look: storedLookValue(receipt), look_lines };
}

export function storedMeasuredChecks(value: unknown): Array<{ check_name: string; passed: boolean; detail: string | null }> {
  const checks: Array<{ check_name: string; passed: boolean; detail: string | null }> = [];
  for (const check of Array.isArray(value) ? value : []) {
    if (!isObject(check) || typeof check.passed !== 'boolean') continue;
    const name = storedLine(check.check_name);
    if (name) checks.push({ check_name: name, passed: check.passed, detail: storedLine(check.detail) });
  }
  return checks;
}

// Reads stored page publication records (the engine's `records` rows) and
// copies their fields into the publish detail unchanged. Records of another
// company are refused; records of another location are skipped. `commands` are
// the campaign's stored split.finish commands (the engine's `commands` rows).
export function publishPagesFromStoredRecords(
  rows: readonly unknown[],
  companyId: string,
  locationId: string,
  runId: string,
  commands: readonly unknown[] = [],
): StoredPublishPage[] {
  type Latest = { revision: number; body: Record<string, unknown> };
  const latest = new Map<string, Latest>();
  const revisions = new Map<string, Record<string, unknown>>();
  for (const raw of rows) {
    if (!isObject(raw)) continue;
    if (typeof raw.client_id === 'string' && raw.client_id !== companyId) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records belong to another company.');
    }
    const kind = typeof raw.kind === 'string' ? raw.kind : '';
    if (!PAGE_PUBLICATION_KINDS.has(kind)) continue;
    const recordId = typeof raw.record_id === 'string' ? raw.record_id : '';
    let envelope: Record<string, unknown> | null = null;
    if (typeof raw.text === 'string') {
      try {
        const parsed = JSON.parse(raw.text) as unknown;
        if (isObject(parsed)) envelope = parsed;
      } catch {
        envelope = null;
      }
    }
    const body = envelope ? storedRecordBody(raw.text) : null;
    if (!envelope || !body) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records could not be read.');
    }
    const envClient = typeof envelope.client_id === 'string' ? envelope.client_id : raw.client_id;
    if (envClient !== companyId) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records belong to another company.');
    }
    const envLocation = typeof envelope.location_id === 'string' ? envelope.location_id : '';
    if (envLocation !== locationId) continue;
    const envRun = typeof envelope.run_id === 'string' ? envelope.run_id : raw.run_id;
    if (typeof envRun !== 'string' || envRun !== runId) continue;
    const rawRevision = typeof raw.revision === 'number' ? raw.revision : Number(envelope.revision);
    const revision = Number.isFinite(rawRevision) ? rawRevision : 0;
    if (kind === 'page_revision') revisions.set(`${recordId}|${revision}`, body);
    const key = `${kind}|${recordId}`;
    const prior = latest.get(key);
    if (!prior || revision >= prior.revision) latest.set(key, { revision, body });
  }

  type VersionState = {
    recordId: string;
    current: Record<string, unknown> | null;
    revisionBody: Record<string, unknown> | null;
    published: Record<string, unknown> | null;
  };
  type PageState = { pageKey: string; versions: Map<'A' | 'B', VersionState> };
  const pages = new Map<string, PageState>();
  const versionOf = (body: Record<string, unknown>, recordId: string): 'A' | 'B' | null => {
    const fromBody = body.version;
    if (fromBody === 'A' || fromBody === 'B') return fromBody;
    const rest = recordId.startsWith(`${runId}:`) ? recordId.slice(runId.length + 1) : recordId;
    const parts = rest.split(':');
    const letter = parts.length >= 2 ? parts[1] : '';
    return letter === 'A' || letter === 'B' ? letter : null;
  };
  const pageKeyOf = (body: Record<string, unknown>, recordId: string, version: 'A' | 'B'): string | null => {
    const fromBody = storedIdOrNull(body.page_key);
    if (fromBody) return fromBody;
    const rest = recordId.startsWith(`${runId}:`) ? recordId.slice(runId.length + 1) : recordId;
    const parts = rest.split(':');
    return parts.length >= 2 && parts[1] === version ? storedIdOrNull(parts[0]) : null;
  };

  for (const [key, entry] of latest) {
    const kind = key.slice(0, key.indexOf('|'));
    if (kind === 'page_checks') continue;
    const recordId = key.slice(key.indexOf('|') + 1);
    const version = versionOf(entry.body, recordId);
    if (!version) continue;
    const pageKey = pageKeyOf(entry.body, recordId, version);
    if (!pageKey) continue;
    let page = pages.get(pageKey);
    if (!page) {
      page = { pageKey, versions: new Map() };
      pages.set(pageKey, page);
    }
    let state = page.versions.get(version);
    if (!state) {
      state = { recordId: `${runId}:${pageKey}:${version}`, current: null, revisionBody: null, published: null };
      page.versions.set(version, state);
    }
    if (kind === 'skill06_current') state.current = entry.body;
    else if (kind === 'skill06_publish') state.published = entry.body;
    else state.revisionBody = entry.body;
  }

  const out: StoredPublishPage[] = [];
  for (const page of [...pages.values()].sort((a, b) => a.pageKey.localeCompare(b.pageKey))) {
    const versions: StoredPublishPage['versions'] = [];
    for (const letter of ['A', 'B'] as const) {
      const state = page.versions.get(letter);
      if (!state?.current) continue;
      const current = state.current;
      // A publish puts the installed revision live, so its picture, look and checks are shown, not a later draft's.
      const installed = current.page_revision;
      const revision = revisions.get(`${state.recordId}|${installed}`) ?? state.revisionBody ?? {};
      const published = state.published ?? {};
      const checked = latest.get(`page_checks|${state.recordId}:r${installed}`)?.body ?? revision;
      const pictureRef = (view: 'phone' | 'desktop'): string | null => {
        for (const [entries, live] of [[current.pictures, true], [revision.pictures, false]] as const) {
          for (const entry of Array.isArray(entries) ? entries : []) {
            if (!isObject(entry) || entry.view !== view) continue;
            const ref =
              storedIdOrNull(entry.media_id) ??
              storedIdOrNull(entry.media_ref) ??
              storedIdOrNull(entry.ref) ??
              storedIdOrNull(entry.file);
            if (ref) return ref;
          }
          const kept = pagePictureRef(state.recordId, installed, entries, view, live ? 'live_' : '');
          if (kept) return kept;
        }
        return null;
      };
      const versionName =
        storedLine(current.version_name) ?? storedLine(revision.version_name) ?? `Version ${letter}`;
      versions.push({
        version: letter,
        version_name: versionName,
        ...storedLook(revision.look_receipt),
        narrow_picture_ref: pictureRef('phone'),
        wide_picture_ref: pictureRef('desktop'),
        measured_checks: storedMeasuredChecks(checked.measured_checks),
      });
    }
    if (versions.length === 0) continue;
    const fromCurrent = page.versions.get('A')?.current ?? page.versions.get('B')?.current ?? {};
    const fromPublished = page.versions.get('A')?.published ?? page.versions.get('B')?.published ?? {};
    const seo = isObject(fromCurrent.seo) ? fromCurrent.seo : null;
    const pageName =
      storedLine(fromCurrent.page_name) ??
      storedLine(fromCurrent.title) ??
      storedLine(fromCurrent.funnel_name) ??
      storedLine(seo?.title) ??
      page.pageKey;
    // The preview address is the draft's own link, never where the page goes live.
    const readBack = httpsUrlSchema.safeParse(fromPublished.address);
    const address = readBack.success ? readBack.data : storedLiveAddress(rows, locationId, runId, page.pageKey);
    const parsed = storedPublishPageSchema.safeParse({
      page_id: `${runId}:${page.pageKey}`,
      page_name: pageName,
      address,
      split: storedSplit(rows, commands, locationId, runId, page.pageKey),
      versions,
    });
    if (!parsed.success) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records could not be read.');
    }
    out.push(parsed.data);
  }
  return out;
}

export class SupabasePublishRecordSource implements PublishRecordSource {
  constructor(private readonly client: SupabaseClient) {}

  async loadPublishPages(companyId: string, locationId: string, runId: string): Promise<StoredPublishPage[]> {
    const { data, error } = await this.client
      .schema(ENGINE_SCHEMA).from('records')
      .select('client_id, kind, record_id, revision, seq, run_id, text')
      .eq('client_id', companyId)
      .eq('run_id', runId)
      .in('kind', [...PAGE_PUBLICATION_KINDS, ...SPLIT_KINDS, DESTINATION_KIND])
      .order('seq', { ascending: true });
    const finishes = await this.client
      .schema(ENGINE_SCHEMA).from('commands')
      .select('command_text, result_text')
      .eq('client_id', companyId)
      .eq('run_id', runId)
      .like('command_text', SPLIT_FINISH_COMMANDS)
      .order('seq', { ascending: true });
    // Without the commands nobody can say a split is running, so the detail is refused, not guessed.
    if (error || finishes.error) {
      throw new ApprovalsError('publish_records_missing', 409, 'The stored page records are not available.');
    }
    return publishPagesFromStoredRecords(
      Array.isArray(data) ? data : [], companyId, locationId, runId, Array.isArray(finishes.data) ? finishes.data : [],
    );
  }
}

// The stored-records reader is connected in getApprovalsDeps; tests pass one directly.
const PUBLISH_RECORDS_SLOT = Symbol.for('funnel-studio.approvals.publish-records');

export function connectPublishRecordSource(source: PublishRecordSource | null): void {
  (globalThis as Record<PropertyKey, unknown>)[PUBLISH_RECORDS_SLOT] = source;
}

export function currentPublishRecordSource(): PublishRecordSource | null {
  const source = (globalThis as Record<PropertyKey, unknown>)[PUBLISH_RECORDS_SLOT];
  return source && typeof source === 'object' ? (source as PublishRecordSource) : null;
}

// Called on the first decision, a no included, and again when the same approval is
// decided again, because the first call may have failed: it must do its work once per
// approval, however often it is called. Answers false when it set nothing going.
export type ApprovedActionRunner = (approval: ApprovalRecord) => Promise<boolean | void> | boolean | void;

const APPROVED_ACTION_SLOT = Symbol.for('funnel-studio.approvals.action-runner');

export function connectApprovalActionRunner(runner: ApprovedActionRunner | null): void {
  (globalThis as Record<PropertyKey, unknown>)[APPROVED_ACTION_SLOT] = runner;
}

export function currentApprovalActionRunner(): ApprovedActionRunner | null {
  const runner = (globalThis as Record<PropertyKey, unknown>)[APPROVED_ACTION_SLOT];
  return typeof runner === 'function' ? (runner as ApprovedActionRunner) : null;
}

// The light job lib/job-runner.ts turns into the engine's own approval.act.
export const APPROVAL_ACTION_JOB_ACTION = 'approval.run';

export function approvalActionRequestKey(approvalId: string): string {
  const direct = `approval_action:${approvalId}`;
  if (idSchema.safeParse(direct).success) return direct;
  const digest = createHash('sha256').update(`ufa-approval-action:1:${approvalId}`, 'utf8').digest('hex');
  return `approval_action:${digest.slice(0, 24)}`;
}

// The stored state of a turn that stopped on this approval, with the owner's
// answer in place of "pending" and its ending taken off, so the resumed turn
// goes on from here (engine/host/conductor/conductor.py). `left` is what the yes
// itself does not say (engine/host/compose.py): then the agent does the work.
export function decidedTurnState(state: Record<string, unknown>, approval: ApprovalRecord): Record<string, unknown> {
  const action = approval.request.action;
  const answer = (left: unknown) => {
    if (approval.status === 'expired') {
      return `The owner did not answer in time, so the request for ${action} ran out. It is not approved and nothing was done. It needs a new request if the owner still wants it.`;
    }
    if (approval.status !== 'approved') return `The owner asked for changes to ${action}. It is not approved.`;
    return Array.isArray(left) && left.length > 0
      ? `The owner said yes to ${action}. Nothing is started yet: this is your work. Send ${action} now with all its inputs (the yes does not say ${left.join(', ')}). Your command carries this yes, and the yes works once.`
      : `The owner said yes to ${action}. The engine is carrying it out now.`;
  };
  // A command that stopped for the yes: the engine's own next step still says to get it.
  const decided = {
    state: approval.status === 'approved' ? 'ready' : approval.status, // conductor.py _match_stored: a ready one is sent again
    recovery_action:
      approval.status === 'approved'
        ? 'The owner has decided: do not ask for this yes again. Only other words need a new yes.'
        : 'Tell the owner nothing was done. Ask for a new yes only when the owner says what should change or still wants it.',
  };
  const steps = (Array.isArray(state.steps) ? state.steps : []).map((step: unknown) => {
    const result = isObject(step) && isObject(step.result) ? step.result : null;
    const details = result && isObject(result.details) ? result.details : null;
    if (!isObject(step) || details?.approval_id !== approval.approval_id) return step;
    return {
      ...step,
      result: {
        ...result,
        ...(result?.state === 'waiting_on_owner' ? decided : {}),
        message: answer(details.left),
        details: { ...details, status: approval.status },
      },
    };
  });
  return { ...state, steps, done: false, outcome: null };
}

export interface ApprovalTurnStates {
  // Gives the decision to every turn that stopped on this approval; answers their turn ids.
  decided(approval: ApprovalRecord, now: Date): Promise<string[]>;
  // The same company's chat that asked for this approval, from its stored ask event; null when none did.
  chatOf?(approval: ApprovalRecord): Promise<string | null>;
}

export class SupabaseApprovalTurnStates implements ApprovalTurnStates {
  constructor(private readonly client: SupabaseClient) {}

  async chatOf(approval: ApprovalRecord): Promise<string | null> {
    // The engine's approval event keeps the origin of the ask: only the chat it names, when it is one of this company's
    // chats, counts. A yes asked outside a chat has no chat to carry.
    const eventId = `approval:${createHash('sha256').update(approval.approval_id, 'utf8').digest('hex').slice(0, 32)}`;
    const { data, error } = await this.client
      .schema(ENGINE_SCHEMA).from('events')
      .select('text')
      .eq('client_id', approval.company_id)
      .eq('event_id', eventId)
      .maybeSingle();
    if (error || !isObject(data)) return null;
    let event: unknown;
    try {
      event = JSON.parse(String(data.text));
    } catch {
      return null;
    }
    const ref = isObject(event) && isObject(event.origin) && typeof event.origin.ref === 'string' ? event.origin.ref : '';
    const found = /^studio:([0-9a-fA-F-]{36})$/.exec(ref);
    if (!found) return null;
    const chat = await this.client
      .from('chats')
      .select('id')
      .eq('id', found[1])
      .eq('company_id', approval.company_id)
      .maybeSingle();
    return chat.error || !isObject(chat.data) ? null : found[1];
  }

  async decided(approval: ApprovalRecord, now: Date): Promise<string[]> {
    const { data, error } = await this.client
      .from('turn_states')
      .select('state_key, state')
      .eq('company_id', approval.company_id)
      .eq('state->outcome->>approval_id', approval.approval_id);
    if (error) throw new Error('the waiting turn could not be read');
    const turnIds: string[] = [];
    for (const row of (data ?? []) as Array<{ state_key: string; state: unknown }>) {
      if (!isObject(row.state) || typeof row.state.turn_id !== 'string') continue;
      const saved = await this.client
        .from('turn_states')
        .update({ state: decidedTurnState(row.state, approval), updated_at: isoSeconds(now.getTime()) })
        .eq('company_id', approval.company_id)
        .eq('state_key', row.state_key)
        .eq('state->outcome->>approval_id', approval.approval_id); // never over a turn that has gone on since
      if (saved.error) throw new Error('the waiting turn could not be updated');
      turnIds.push(row.state.turn_id);
    }
    return turnIds;
  }
}

// A yes queues one durable job per approval id that carries the action out.
// Both answers, and a request that ran out, put the turn that asked back in the
// keeper's queue, so the agent hears it and the chat is not left waiting.
export function makeApprovalActionRunner(
  jobs: JobStore,
  turns: ApprovalTurnStates,
  now: () => Date = () => new Date(),
): ApprovedActionRunner {
  return async (input) => {
    const approval = parseApprovalRecord(input);
    const approved = approval.status === 'approved';
    const turnIds = await turns.decided(approval, now());
    if (approved) {
      let chatId: string | null = null;
      try {
        chatId = turns.chatOf ? await turns.chatOf(approval) : null;
      } catch {
        chatId = null; // the yes still runs: only the chat's own Stop and lines need the chat
      }
      await createJob(
        jobs,
        {
          company_id: approval.company_id,
          kind: 'light',
          request_key: approvalActionRequestKey(approval.approval_id),
          chat_id: chatId,
          run_id: approval.run_id,
          payload: {
            action: APPROVAL_ACTION_JOB_ACTION,
            approval_id: approval.approval_id,
            approval_kind: approval.request.kind,
            approval_action: approval.request.action,
            location_id: approval.location_id,
            run_id: approval.run_id,
            object_kind: approval.request.object.kind,
            object_id: approval.request.object.id,
            decided_by: approval.decided_by?.id ?? null,
            decided_at: approval.decided_at,
            decided_in: approval.decided_in,
          },
        },
        now(),
      );
    }
    let resumed = false;
    const waiting = await jobs.listJobs({ company_id: approval.company_id, kind: 'turn', states: ['waiting'] });
    for (const job of waiting) {
      const asked =
        job.payload.waiting_approval_id === approval.approval_id || turnIds.includes(String(job.payload.turn_id));
      if (job.waiting_on !== 'approval' || !asked) continue;
      const row = await resumeWaitingJob(jobs, job.job_id, approval.company_id, now());
      if (row?.state === 'queued') resumed = true;
    }
    return approved || resumed;
  };
}

// One approval event on ask and on decide, stored by the engine itself (the
// same event sent again is kept once) so it takes its place in the engine's order and in Command Center's sync. Both use
// event_type "approval"; the record inside says whether it is decided.
export interface ApprovalEventWriter {
  emit(approval: ApprovalRecord): Promise<void> | void;
}

const APPROVAL_EVENT_SLOT = Symbol.for('funnel-studio.approvals.event-writer');

export function connectApprovalEventWriter(writer: ApprovalEventWriter | null): void {
  (globalThis as Record<PropertyKey, unknown>)[APPROVAL_EVENT_SLOT] = writer;
}

export function currentApprovalEventWriter(): ApprovalEventWriter | null {
  const writer = (globalThis as Record<PropertyKey, unknown>)[APPROVAL_EVENT_SLOT];
  return writer && typeof writer === 'object' && typeof (writer as ApprovalEventWriter).emit === 'function'
    ? (writer as ApprovalEventWriter)
    : null;
}

export class EngineApprovalEventWriter implements ApprovalEventWriter {
  async emit(approval: ApprovalRecord): Promise<void> {
    const parsed = parseApprovalRecord(approval);
    await callEngine('emit', {
      company_id: parsed.company_id,
      run_id: parsed.run_id,
      event_type: 'approval',
      body: { approval: parsed },
    });
  }
}

async function recordApprovalEvent(
  writer: ApprovalEventWriter | null,
  approval: ApprovalRecord,
): Promise<void> {
  if (!writer) return;
  try {
    await writer.emit(approval);
  } catch {
    throw new ApprovalsError('approvals_unavailable', 500, 'The event for this approval could not be recorded.');
  }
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

  const followUp = followUpWords(request);
  const goesLive: string[] = [];
  for (const page of pages) {
    goesLive.push(
      `Goes live: ${page.page_name} (${page.page_id}) at ${page.address ?? 'a live address that is not known yet'}. Split: ${page.split ?? 'none'}.`,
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
    ...(followUp !== null ? [`Follow-up: ${followUp}`] : []),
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

// One company's row that cannot be read holds up no other company.
function readableApprovals(data: unknown): ApprovalRecord[] {
  return (Array.isArray(data) ? (data as ApprovalDbRow[]) : []).flatMap((row) => {
    try {
      return [approvalFromRow(row, String(row.company_id))];
    } catch {
      return [];
    }
  });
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
    // Told before the yes counts, and the request stays open: a page is written by the company's own model.
    const asked = status === 'approved' ? await this.get(companyId, approvalId) : null;
    if (asked?.status === 'pending' && asked.request.action === 'page.build') {
      const { data: chosen, error: unread } = await this.client
        .from('model_connections')
        .select('model')
        .eq('company_id', companyId)
        .eq('chosen', true)
        .limit(1)
        .maybeSingle();
      if (unread) throw new Error('the chosen AI model could not be read');
      const noModel = missingModelLine(chosen);
      if (noModel) throw new ApprovalsError('no_model', 409, noModel);
    }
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

  // For the keeper, over all companies. A stored time is always YYYY-MM-DDTHH:MM:SSZ, so the text sorts as the time.
  async listRunOut(at: Date): Promise<ApprovalRecord[]> {
    const { data, error } = await this.client
      .from('approvals')
      .select('*')
      .eq('status', 'pending')
      .lte('request->>expires_at', isoSeconds(at.getTime()));
    if (error) throw new Error('the approvals that ran out could not be read');
    return readableApprovals(data);
  }

  // The yeses that may still be acted on, newest first.
  // shortcut: one answer of the database (1,000 rows); read every page if that many yeses are ever open at once.
  async listOpenYeses(at: Date): Promise<ApprovalRecord[]> {
    const { data, error } = await this.client
      .from('approvals')
      .select('*')
      .eq('status', 'approved')
      .gt('request->>expires_at', isoSeconds(at.getTime()))
      .order('decided_at', { ascending: false });
    if (error) throw new Error('the open yeses could not be read');
    return readableApprovals(data);
  }

  async expire(companyId: string, approvalId: string): Promise<void> {
    const { error } = await this.client
      .from('approvals')
      .update({ status: 'expired' })
      .eq('company_id', companyId)
      .eq('approval_id', approvalId)
      .eq('status', 'pending');
    if (error) throw new Error('an approval that ran out could not be closed');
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
    events?: ApprovalEventWriter | null;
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
  await recordApprovalEvent(
    options.events === undefined ? currentApprovalEventWriter() : options.events,
    stored.record,
  );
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
  events?: ApprovalEventWriter | null;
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
  const nowMs = input.now.getTime();
  const eventWriter = input.events === undefined ? currentApprovalEventWriter() : input.events;
  const runner = input.runApprovedAction === undefined ? currentApprovalActionRunner() : input.runApprovedAction;
  const setGoing = async (decided: ApprovalRecord): Promise<boolean> => {
    if (!runner) return false;
    try {
      return (await runner(decided)) !== false;
    } catch {
      // The decision is stored; deciding again calls the runner again.
      throw new ApprovalsError('action_failed', 500, 'The decision was saved, but the action could not run.');
    }
  };
  const replay = async (first: ApprovalRecord): Promise<DecisionResult> => {
    await setGoing(first);
    await recordApprovalEvent(eventWriter, first);
    return { approval: first, replayed: true, action_ran: false };
  };
  if (record.status !== 'pending' && record.status !== 'expired') return replay(record);
  if (record.status === 'expired' || Date.parse(record.request.expires_at) <= nowMs) {
    throw new ApprovalsError('approval_expired', 409, 'This approval has run out.');
  }
  if (input.decision === 'approved' && !runner) {
    throw new ApprovalsError(
      'action_failed',
      500,
      'No approved-action runner is connected, so the approval was not saved.',
    );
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
    return replay(parseApprovalRecord(outcome.existing));
  }
  const updated = parseApprovalRecord(outcome.updated);
  const actionRan = await setGoing(updated);
  await recordApprovalEvent(eventWriter, updated);
  return { approval: updated, replayed: false, action_ran: actionRan };
}

// ---------------------------------------------------------------------------
// Mirror decision: a fresh pass for that owner, used once
// ---------------------------------------------------------------------------

export async function verifyMirrorPass(
  authStore: AuthStore,
  input: { pass: unknown; appAddress: string; nowMs: number },
): Promise<{ ok: true; pass: Pass; ownerId: string } | PassRefusal> {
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

  const owner = await ownerSeatOfBox(authStore, verified.box);
  if (!owner.ok) return owner;
  const used = await authStore.recordUsedPass({
    company_id: verified.pass.company_id,
    pass_id: verified.pass.pass_id,
    box_id: verified.box.id,
    owner_id: owner.seat.user_id,
    issued_at: verified.pass.issued_at,
    expires_at: verified.pass.expires_at,
    used_at: isoSeconds(input.nowMs),
  });
  if (!used.ok) {
    return { ok: false, refusal: 'pass_used', message: 'This pass was used before.', status: 409 };
  }
  return { ...verified, ownerId: owner.seat.user_id };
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
  approvalEvents?: ApprovalEventWriter | null;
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

export function createApprovalsDeps(input: {
  verifier: SessionVerifier;
  authStore: AuthStore;
  appAddress: string;
  client: SupabaseClient;
  now?: () => number;
}): ApprovalsDeps {
  const nowMs = input.now;
  const now = nowMs ? () => new Date(nowMs()) : undefined;
  const jobs = new SupabaseJobStore({ client: input.client });
  return {
    verifier: input.verifier,
    authStore: input.authStore,
    appAddress: input.appAddress,
    store: new SupabaseApprovalsStore(input.client),
    publishRecords: new SupabasePublishRecordSource(input.client),
    runApprovedAction: makeApprovalActionRunner(jobs, new SupabaseApprovalTurnStates(input.client), now),
    approvalEvents: new EngineApprovalEventWriter(),
    now,
  };
}

export function getApprovalsDeps(): ApprovalsDeps | null {
  const auth = getAuthDeps();
  const admin = readSupabaseAdminEnv();
  if (!auth || !admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  const deps = createApprovalsDeps({
    verifier: auth.verifier,
    authStore: new SupabaseAuthStore(client),
    appAddress: auth.appAddress,
    client,
    now: auth.now,
  });
  connectPublishRecordSource(deps.publishRecords ?? null);
  connectApprovalActionRunner(deps.runApprovedAction ?? null);
  connectApprovalEventWriter(deps.approvalEvents ?? null);
  return deps;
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
        events: auth.deps.approvalEvents,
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
          actor: { kind: 'owner', id: verified.ownerId },
          decidedIn: 'command_center',
          now,
          runApprovedAction: deps.runApprovedAction,
          events: deps.approvalEvents,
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
        runApprovedAction: auth.deps.runApprovedAction,
        events: auth.deps.approvalEvents,
      });
      return jsonResponse({ ok: true, approval: result.approval, replayed: result.replayed });
    } catch (error) {
      return approvalsErrorResponse(error);
    }
  }

  return { list, ask, getOne, decide };
}
