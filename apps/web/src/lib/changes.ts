// F79 — the changes bar: accept or discard (S4, and the docked agent).
//
// The bar counts everything changed and not yet approved since the owner last
// accepted or discarded: the agent's changes in this chat and the owner's own
// changes made in the editor. A page's stored facts are F69's history entries
// (page, revision, time, maker, one-line description), read through the
// injected source below until F105/F95 wire the real one at fold-in. Each
// entry is marked "agent" or "you".
//
// Accept keeps the drafts as the working versions. For every go-live line it
// decides that line's pending approval "approved" through F107's path, one
// decision per request, and only on the confirmation sheet's press (the route
// refuses an unconfirmed accept). Discard queues one F69 restore per changed
// page back to the revision before these changes and answers each still-open
// approval for those changes "changes_requested" through the same path;
// decided approvals are never touched. Undo on one line restores that page to
// the revision before the line, naming every later line of the same page that
// goes with it, and touches no other page.
//
// The anchor (the last accepted or discarded revision of each page) lives on
// the source side; this piece reads it, settles it after accept, discard and
// undo-one-line, and never holds company data itself. The company always
// comes from the signed-in session, never from a request body.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  PAGE_BLOCK_ID,
  appCommandSchema,
  idSchema,
  lineSchema,
  timeSchema,
  type AppCommand,
} from './contract';
import { approvalStatusSchema } from './contract/cloud';
import { originTagForChat } from './contract/header';
import { createJob, toJobState, type JobRow, type JobState, type JobStore } from './jobs';

export const CHANGES_ROUTE = '/api/changes';
export const DRAFTS_HEADING = 'Drafts, nothing live';
export const GO_LIVE_HEADING = 'Needs your yes, goes live';
export const MAKER_AGENT = 'agent';
export const MAKER_YOU = 'you';

export class ChangesRefusal extends Error {
  readonly refusal: string;
  readonly status: number;

  constructor(refusal: string, message: string, status = 400) {
    super(message);
    this.name = 'ChangesRefusal';
    this.refusal = refusal;
    this.status = status;
  }
}

export type ChangesContext = {
  companyId: string;
  userId: string;
  role: 'owner' | 'member' | 'support';
};

// ---------------------------------------------------------------------------
// Stored facts, normalized. History entries are F69's (docs/CONTRACT.md
// section 4): revision, at, by (owner_app | owner_chat | agent), description,
// plus the page. F69 notes also carry change_kind; a plain edit is "change".
// ---------------------------------------------------------------------------

export const MAKERS = ['owner_app', 'owner_chat', 'agent'] as const;
export type StoredMaker = (typeof MAKERS)[number];
export type ChangeMaker = 'agent' | 'you';

export const CHANGE_KINDS = ['change', 'undo', 'redo', 'restore'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export type StoredChange = {
  page: string;
  revision: number;
  at: string;
  by: StoredMaker;
  description: string;
  change_kind: ChangeKind;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(value: string, max = 300): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// The one plain line a line shows. Falls back to a revision wording rather
// than dropping a stored change the owner has not accepted yet.
function changeDescription(raw: Record<string, unknown>, revision: number): string {
  const text = typeof raw.description === 'string' ? oneLine(raw.description) : '';
  return text.length > 0 ? text : `Revision ${revision}`;
}

export function normalizeStoredChange(raw: unknown): StoredChange | null {
  if (!isRecord(raw)) return null;
  const page = idSchema.safeParse(raw.page);
  const revision = raw.revision;
  const at = timeSchema.safeParse(raw.at ?? raw.created_at);
  const by = MAKERS.includes(raw.by as StoredMaker) ? (raw.by as StoredMaker) : null;
  if (!page.success || typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 || !at.success || !by) {
    return null;
  }
  const changeKind = CHANGE_KINDS.includes(raw.change_kind as ChangeKind)
    ? (raw.change_kind as ChangeKind)
    : 'change';
  return {
    page: page.data,
    revision,
    at: at.data,
    by,
    description: changeDescription(raw, revision),
    change_kind: changeKind,
  };
}

// F69's maker words become the bar's two marks: agent work is "agent", the
// owner's own edits (in the app, or asked for in chat) are "you".
export function makerOf(by: StoredMaker): ChangeMaker {
  return by === 'agent' ? MAKER_AGENT : MAKER_YOU;
}

export function makerLabel(maker: ChangeMaker): string {
  return maker === MAKER_AGENT ? MAKER_AGENT : MAKER_YOU;
}

// ---------------------------------------------------------------------------
// Approvals, normalized to the part this piece reads. F64's approval shape
// (docs/CONTRACT.md section 6) with client_id accepted beside company_id.
// ---------------------------------------------------------------------------

export type ApprovalRef = {
  approval_id: string;
  company_id: string | null;
  status: z.infer<typeof approvalStatusSchema>;
  kind: string;
  object_kind: string;
  object_page: string | null;
  object_revision: number | null;
  plan: string;
  audience: string;
  undo: string;
  publish_pages: Array<{ page_name: string; address: string; split: string | null }>;
};

export function normalizeApproval(raw: unknown): ApprovalRef | null {
  if (!isRecord(raw)) return null;
  const approvalId = idSchema.safeParse(raw.approval_id);
  const status = approvalStatusSchema.safeParse(raw.status);
  const request = isRecord(raw.request) ? raw.request : null;
  const object = request && isRecord(request.object) ? request.object : null;
  if (!approvalId.success || !status.success || !request || !object) return null;
  const objectPage = idSchema.safeParse(object.id);
  const objectRevision =
    typeof object.revision === 'number' && Number.isInteger(object.revision) && object.revision >= 1
      ? object.revision
      : null;
  const publishPages: ApprovalRef['publish_pages'] = [];
  const detail = isRecord(raw.publish_detail) ? raw.publish_detail : null;
  if (detail && Array.isArray(detail.pages)) {
    for (const entry of detail.pages) {
      if (!isRecord(entry)) continue;
      const name = typeof entry.page_name === 'string' ? oneLine(entry.page_name) : '';
      const address = typeof entry.address === 'string' ? oneLine(entry.address) : '';
      if (!name || !address) continue;
      publishPages.push({
        page_name: name,
        address,
        split: typeof entry.split === 'string' && entry.split.trim().length > 0 ? oneLine(entry.split) : null,
      });
    }
  }
  const companyRaw = raw.company_id ?? raw.client_id;
  const companyParsed = typeof companyRaw === 'string' ? idSchema.safeParse(companyRaw) : null;
  return {
    approval_id: approvalId.data,
    company_id: companyParsed && companyParsed.success ? companyParsed.data : null,
    status: status.data,
    kind: typeof request.kind === 'string' ? oneLine(request.kind) : '',
    object_kind: typeof object.kind === 'string' ? object.kind : '',
    object_page: objectPage.success ? objectPage.data : null,
    object_revision: objectRevision,
    plan: typeof request.plan === 'string' ? oneLine(request.plan) : '',
    audience: typeof request.audience === 'string' ? oneLine(request.audience) : '',
    undo: typeof request.undo === 'string' ? oneLine(request.undo) : '',
    publish_pages: publishPages,
  };
}

// A decided approval covers its page's lines up to the revision it named.
function approvalCovers(approval: ApprovalRef, page: string, revision: number): boolean {
  if (approval.object_kind !== 'page' || approval.object_page !== page) return false;
  const covered = approval.object_revision ?? Number.MAX_SAFE_INTEGER;
  return revision <= covered;
}

// The confirmation sheet's own words for one go-live approval: the approval's
// plan, audience and undo, and where each page goes live.
export function goLiveWords(approval: ApprovalRef): string[] {
  const words: string[] = [];
  if (approval.plan) words.push(approval.plan);
  if (approval.audience) words.push(`Audience: ${approval.audience}`);
  for (const page of approval.publish_pages) {
    words.push(page.split ? `${page.page_name} goes live at ${page.address} (${page.split}).` : `${page.page_name} goes live at ${page.address}.`);
  }
  if (approval.undo) words.push(`Undo: ${approval.undo}`);
  return words;
}

// ---------------------------------------------------------------------------
// The view: every unaccepted change since the anchor, grouped by item, in
// two parts. A change already accepted or approved anywhere (its approval
// decided) is not listed again. Undo and restore revisions are the record of
// an undo already asked for, not new edits awaiting accept, so they are not
// listed either; the anchor still advances past them when the page settles.
// ---------------------------------------------------------------------------

export const changeLineSchema = z.strictObject({
  page: idSchema,
  revision: z.number().int().min(1),
  at: timeSchema,
  description: lineSchema,
  maker: z.enum([MAKER_AGENT, MAKER_YOU]),
  maker_by: z.enum(MAKERS),
});

export type ChangeLine = z.infer<typeof changeLineSchema>;

export const goLiveItemSchema = z.strictObject({
  approval_id: idSchema,
  page: idSchema,
  revision: z.number().int().min(1),
  kind: lineSchema,
  plan: lineSchema,
  audience: lineSchema,
  undo: lineSchema,
  words: z.array(lineSchema),
});

export type GoLiveItem = z.infer<typeof goLiveItemSchema>;

export const changeGroupSchema = z.strictObject({
  page: idSchema,
  page_key: lineSchema,
  version: lineSchema,
  anchor_revision: z.number().int().min(0),
  current_revision: z.number().int().min(1),
  lines: z.array(changeLineSchema),
});

export type ChangeGroup = z.infer<typeof changeGroupSchema>;

export const changesViewSchema = z.strictObject({
  chat_id: idSchema,
  count: z.number().int().min(0),
  item_count: z.number().int().min(0),
  lines: z.array(changeLineSchema),
  drafts: z.array(changeLineSchema),
  go_live_lines: z.array(changeLineSchema),
  groups: z.array(changeGroupSchema),
  go_live: z.array(goLiveItemSchema),
});

export type ChangesView = z.infer<typeof changesViewSchema>;

// "<run id>:<page key>:<version>" split the way F69 splits it.
export function splitPage(page: string): { run_id: string | null; page_key: string; version: string } {
  const parts = page.split(':');
  if (parts.length < 3) return { run_id: null, page_key: page, version: '' };
  const version = parts[parts.length - 1];
  const pageKey = parts[parts.length - 2];
  const runId = parts.slice(0, -2).join(':');
  return {
    run_id: idSchema.safeParse(runId).success ? runId : null,
    page_key: pageKey.length > 0 ? pageKey : page,
    version,
  };
}

export function buildChangesView(input: {
  companyId: string;
  chatId: string;
  changes: readonly unknown[];
  approvals: readonly unknown[];
  anchors: Readonly<Record<string, number>>;
}): ChangesView {
  const stored = input.changes
    .map(normalizeStoredChange)
    .filter((change): change is StoredChange => change !== null);
  const approvals = input.approvals
    .map(normalizeApproval)
    .filter((approval): approval is ApprovalRef => approval !== null)
    .filter((approval) => approval.company_id === null || approval.company_id === input.companyId);

  const currentByPage = new Map<string, number>();
  for (const change of stored) {
    currentByPage.set(change.page, Math.max(currentByPage.get(change.page) ?? 0, change.revision));
  }

  const decided = approvals.filter((a) => a.status === 'approved' || a.status === 'changes_requested');
  const pending = approvals.filter((a) => a.status === 'pending');

  const seen = new Set<string>();
  const candidates: StoredChange[] = [];
  const ordered = [...stored].sort((a, b) => {
    const time = Date.parse(a.at) - Date.parse(b.at);
    if (time !== 0) return time;
    if (a.page !== b.page) return a.page < b.page ? -1 : 1;
    return a.revision - b.revision;
  });
  for (const change of ordered) {
    if (change.change_kind !== 'change') continue;
    const anchor = input.anchors[change.page] ?? 0;
    if (change.revision <= anchor) continue;
    const key = `${change.page}|${change.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (decided.some((approval) => approvalCovers(approval, change.page, change.revision))) continue;
    candidates.push(change);
  }

  const lines: ChangeLine[] = candidates.map((change) => ({
    page: change.page,
    revision: change.revision,
    at: change.at,
    description: change.description.slice(0, 300) || `Revision ${change.revision}`,
    maker: makerOf(change.by),
    maker_by: change.by,
  }));

  const goLiveApprovals = pending.filter((approval) =>
    lines.some((line) => approvalCovers(approval, line.page, line.revision)),
  );
  const isGoLive = (line: ChangeLine): boolean =>
    goLiveApprovals.some((approval) => approvalCovers(approval, line.page, line.revision));
  const go_live_lines = lines.filter(isGoLive);
  const drafts = lines.filter((line) => !isGoLive(line));

  const groupMap = new Map<string, ChangeGroup>();
  for (const line of lines) {
    let group = groupMap.get(line.page);
    if (!group) {
      const { page_key, version } = splitPage(line.page);
      group = {
        page: line.page,
        page_key: page_key.slice(0, 300) || line.page,
        version: version.slice(0, 300),
        anchor_revision: input.anchors[line.page] ?? 0,
        current_revision: currentByPage.get(line.page) ?? line.revision,
        lines: [],
      };
      groupMap.set(line.page, group);
    }
    group.lines.push(line);
  }
  const groups = [...groupMap.values()].sort((a, b) => {
    const firstA = a.lines[0];
    const firstB = b.lines[0];
    const time = Date.parse(firstA?.at ?? '') - Date.parse(firstB?.at ?? '');
    if (time !== 0) return time;
    return a.page < b.page ? -1 : a.page > b.page ? 1 : 0;
  });

  const go_live: GoLiveItem[] = goLiveApprovals.map((approval) => ({
    approval_id: approval.approval_id,
    page: approval.object_page ?? '',
    revision: approval.object_revision ?? 1,
    kind: (approval.kind || 'publish').slice(0, 300),
    plan: approval.plan.slice(0, 300),
    audience: approval.audience.slice(0, 300),
    undo: approval.undo.slice(0, 300),
    words: goLiveWords(approval).map((word) => word.slice(0, 300)),
  }));

  return changesViewSchema.parse({
    chat_id: input.chatId,
    count: lines.length,
    item_count: groups.length,
    lines,
    drafts,
    go_live_lines,
    groups,
    go_live,
  });
}

// Each line opens what it names: the page in the editor.
export function changeHref(page: string): string {
  return `/p/${encodeURIComponent(page)}`;
}

export function changesSummary(view: ChangesView): string {
  const changes = view.count === 1 ? '1 change' : `${view.count} changes`;
  const items = view.item_count === 1 ? '1 item' : `${view.item_count} items`;
  return `${changes} across ${items}`;
}

// ---------------------------------------------------------------------------
// Plans: discard-all and undo-one-line, as F69 restore commands (one per
// page, never a deletion) plus the still-open approvals those changes carry.
// ---------------------------------------------------------------------------

export type RestorePlan = {
  page: string;
  anchor_revision: number;
  current_revision: number;
  command: AppCommand;
};

function restoreCommand(page: string, currentRevision: number, targetRevision: number): AppCommand {
  return appCommandSchema.parse({
    name: 'page.restore_revision',
    input: { page, revision: currentRevision, block_id: PAGE_BLOCK_ID, target_revision: targetRevision },
  }) as AppCommand;
}

export type DiscardPlan = {
  restores: RestorePlan[];
  cannot_undo: Array<{ page: string; reason: string }>;
  refuse_approval_ids: string[];
};

export function planDiscard(view: ChangesView): DiscardPlan {
  const restores: RestorePlan[] = [];
  const cannotUndo: DiscardPlan['cannot_undo'] = [];
  for (const group of view.groups) {
    if (group.anchor_revision >= 1) {
      restores.push({
        page: group.page,
        anchor_revision: group.anchor_revision,
        current_revision: group.current_revision,
        command: restoreCommand(group.page, group.current_revision, group.anchor_revision),
      });
    } else {
      cannotUndo.push({
        page: group.page,
        reason: 'This page was new in these changes, so there is no earlier revision to go back to.',
      });
    }
  }
  return {
    restores,
    cannot_undo: cannotUndo,
    refuse_approval_ids: view.go_live.map((item) => item.approval_id),
  };
}

export type UndoLinePlan = {
  page: string;
  revision: number;
  target_revision: number;
  current_revision: number;
  later_lines: ChangeLine[];
  command: AppCommand;
  refuse_approval_ids: string[];
};

export function planUndoLine(view: ChangesView, page: string, revision: number): UndoLinePlan {
  const group = view.groups.find((entry) => entry.page === page);
  const line = group?.lines.find((entry) => entry.revision === revision);
  if (!group || !line) {
    throw new ChangesRefusal('change_not_found', 'That change is not in this list.', 404);
  }
  const targetRevision = revision - 1;
  if (targetRevision < 1) {
    throw new ChangesRefusal(
      'cannot_undo',
      'This change made the page, so there is no earlier revision to go back to.',
      409,
    );
  }
  const laterLines = group.lines.filter((entry) => entry.revision > revision);
  const refuseApprovalIds = view.go_live
    .filter((item) => item.page === page && group.lines.some((entry) => entry.revision >= revision && item.revision >= entry.revision))
    .map((item) => item.approval_id);
  return {
    page,
    revision,
    target_revision: targetRevision,
    current_revision: group.current_revision,
    later_lines: laterLines,
    command: restoreCommand(page, group.current_revision, targetRevision),
    refuse_approval_ids: refuseApprovalIds,
  };
}

function digestKey(prefix: string, parts: readonly string[]): string {
  const digest = createHash('sha256').update(parts.join('|'), 'utf8').digest('hex').slice(0, 32);
  return idSchema.parse(`${prefix}${digest}`);
}

export function discardRequestKey(companyId: string, chatId: string, page: string, current: number, target: number): string {
  return digestKey('changes_discard_', [companyId, chatId, page, String(current), String(target)]);
}

export function undoLineRequestKey(companyId: string, chatId: string, page: string, current: number, target: number): string {
  return digestKey('changes_undo_', [companyId, chatId, page, String(current), String(target)]);
}

// ---------------------------------------------------------------------------
// Sources and orchestration. F105/F95 supply the change facts and F107 the
// approval path at fold-in; tests stand in for both. Queueing a restore is
// F98's light job, the same queue F75's undo uses.
// ---------------------------------------------------------------------------

export interface ChangesSource {
  // Throws ChangesRefusal('chat_not_found', 404) for a chat outside the
  // signed-in company; returns only this company's stored changes otherwise.
  listChanges(companyId: string, chatId: string): Promise<unknown[]>;
  anchors(companyId: string, chatId: string): Promise<Record<string, number>>;
  setAnchor(companyId: string, chatId: string, page: string, revision: number): Promise<void>;
}

export interface ApprovalSource {
  listApprovals(companyId: string, chatId: string): Promise<unknown[]>;
  // One decision per request through F107's existing path; a second decision
  // returns the first (F107's rule, never asked twice from here).
  decideApproval(
    companyId: string,
    ownerId: string,
    approvalId: string,
    decision: 'approved' | 'changes_requested',
  ): Promise<unknown>;
}

export type ChangesDeps = {
  source: ChangesSource;
  approvals: ApprovalSource;
  jobs: JobStore;
  now?: () => Date;
};

function clockOf(deps: ChangesDeps): () => Date {
  return deps.now ?? (() => new Date());
}

function requireOwner(ctx: ChangesContext): void {
  if (ctx.role !== 'owner') {
    throw new ChangesRefusal('owner_only', 'Only the signed-in owner can do that.', 403);
  }
}

function requireConfirmed(confirmed: boolean): void {
  if (confirmed !== true) {
    throw new ChangesRefusal('confirmation_required', 'Confirm before doing that.', 409);
  }
}

function requireChatId(chatId: unknown): string {
  const parsed = idSchema.safeParse(chatId);
  if (!parsed.success) throw new ChangesRefusal('invalid_chat_id', 'chat_id is not a plain id.', 400);
  return parsed.data;
}

export async function loadChangesView(deps: ChangesDeps, ctx: ChangesContext, chatId: string): Promise<ChangesView> {
  const id = requireChatId(chatId);
  const [changes, approvals, anchors] = await Promise.all([
    deps.source.listChanges(ctx.companyId, id),
    deps.approvals.listApprovals(ctx.companyId, id),
    deps.source.anchors(ctx.companyId, id),
  ]);
  return buildChangesView({ companyId: ctx.companyId, chatId: id, changes, approvals, anchors });
}

type QueuedRestore = {
  job_id: string;
  request_key: string;
  created: boolean;
  command: AppCommand;
  job: JobState;
};

async function queueRestore(
  deps: ChangesDeps,
  ctx: ChangesContext,
  chatId: string,
  command: AppCommand,
  requestKey: string,
): Promise<QueuedRestore> {
  const page =
    command.name === 'page.restore_revision' ? ((command.input as { page?: unknown }).page as string) : '';
  const { run_id } = splitPage(page);
  const { job, created } = await createJob(
    deps.jobs,
    {
      company_id: ctx.companyId,
      kind: 'light',
      request_key: requestKey,
      chat_id: chatId,
      run_id,
      payload: { command, origin_tag: originTagForChat(chatId) },
    },
    clockOf(deps)(),
  );
  return { job_id: job.job_id, request_key: requestKey, created, command, job: toJobState(job as JobRow) };
}

async function settleView(deps: ChangesDeps, ctx: ChangesContext, chatId: string, view: ChangesView): Promise<string[]> {
  const settled: string[] = [];
  for (const group of view.groups) {
    await deps.source.setAnchor(ctx.companyId, chatId, group.page, group.current_revision);
    settled.push(group.page);
  }
  return settled;
}

export type AcceptResult = {
  decided: string[];
  settled_pages: string[];
  view: ChangesView;
};

// Accept never makes anything live without the confirmation sheet: the caller
// (the sheet's press) must pass confirmed true, and each go-live approval is
// decided once, by the signed-in owner, through F107's path.
export async function acceptChanges(
  deps: ChangesDeps,
  ctx: ChangesContext,
  chatId: string,
  confirmed: boolean,
): Promise<AcceptResult> {
  requireOwner(ctx);
  requireConfirmed(confirmed);
  const id = requireChatId(chatId);
  const view = await loadChangesView(deps, ctx, id);
  const decided: string[] = [];
  for (const item of view.go_live) {
    await deps.approvals.decideApproval(ctx.companyId, ctx.userId, item.approval_id, 'approved');
    decided.push(item.approval_id);
  }
  const settledPages = await settleView(deps, ctx, id, view);
  return { decided, settled_pages: settledPages, view: await loadChangesView(deps, ctx, id) };
}

export type DiscardResult = {
  queued: QueuedRestore[];
  refused_approvals: string[];
  cannot_undo: Array<{ page: string; reason: string }>;
  settled_pages: string[];
  view: ChangesView;
};

// Discard queues one restore per changed page to the revision before these
// changes, answers each still-open approval for those changes with the
// owner's own request-changes decision, and touches no decided one. Earlier
// accepted revisions (at or below each page's anchor) get no command.
export async function discardChanges(
  deps: ChangesDeps,
  ctx: ChangesContext,
  chatId: string,
  confirmed: boolean,
): Promise<DiscardResult> {
  requireOwner(ctx);
  requireConfirmed(confirmed);
  const id = requireChatId(chatId);
  const view = await loadChangesView(deps, ctx, id);
  const plan = planDiscard(view);
  const queued: QueuedRestore[] = [];
  for (const restore of plan.restores) {
    const requestKey = discardRequestKey(ctx.companyId, id, restore.page, restore.current_revision, restore.anchor_revision);
    queued.push(await queueRestore(deps, ctx, id, restore.command, requestKey));
  }
  const refusedApprovals: string[] = [];
  for (const approvalId of plan.refuse_approval_ids) {
    await deps.approvals.decideApproval(ctx.companyId, ctx.userId, approvalId, 'changes_requested');
    refusedApprovals.push(approvalId);
  }
  // Only pages whose restore was queued settle. A page with no earlier
  // revision stays listed, unaccepted, rather than being quietly kept.
  const settledPages: string[] = [];
  for (const restore of plan.restores) {
    await deps.source.setAnchor(ctx.companyId, id, restore.page, restore.current_revision);
    settledPages.push(restore.page);
  }
  return {
    queued,
    refused_approvals: refusedApprovals,
    cannot_undo: plan.cannot_undo,
    settled_pages: settledPages,
    view: await loadChangesView(deps, ctx, id),
  };
}

export type UndoLineResult = {
  page: string;
  revision: number;
  target_revision: number;
  later_lines: ChangeLine[];
  queued: QueuedRestore;
  refused_approvals: string[];
  settled_pages: string[];
  view: ChangesView;
};

// Undo on one line returns that page to the revision before the line through
// F69's restore. The reply names every later line of the same page that went
// with it; no other page is touched.
export async function undoChangeLine(
  deps: ChangesDeps,
  ctx: ChangesContext,
  chatId: string,
  page: string,
  revision: number,
  confirmed: boolean,
): Promise<UndoLineResult> {
  requireOwner(ctx);
  requireConfirmed(confirmed);
  const id = requireChatId(chatId);
  const pageId = idSchema.safeParse(page);
  if (!pageId.success || typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    throw new ChangesRefusal('invalid_change', 'That change carrier is not in shape.', 400);
  }
  const view = await loadChangesView(deps, ctx, id);
  const plan = planUndoLine(view, pageId.data, revision);
  const requestKey = undoLineRequestKey(ctx.companyId, id, plan.page, plan.current_revision, plan.target_revision);
  const queued = await queueRestore(deps, ctx, id, plan.command, requestKey);
  const refusedApprovals: string[] = [];
  for (const approvalId of plan.refuse_approval_ids) {
    await deps.approvals.decideApproval(ctx.companyId, ctx.userId, approvalId, 'changes_requested');
    refusedApprovals.push(approvalId);
  }
  // Only this line's page settles; no other page is touched.
  await deps.source.setAnchor(ctx.companyId, id, plan.page, plan.current_revision);
  const settledPages = [plan.page];
  return {
    page: plan.page,
    revision: plan.revision,
    target_revision: plan.target_revision,
    later_lines: plan.later_lines,
    queued,
    refused_approvals: refusedApprovals,
    settled_pages: settledPages,
    view: await loadChangesView(deps, ctx, id),
  };
}

// ---------------------------------------------------------------------------
// Client calls to the changes route (browser side; tests stand in for fetch).
// ---------------------------------------------------------------------------

export type ChangesApiAnswer = {
  ok?: boolean;
  view?: unknown;
  refusal?: string;
  message?: string;
};

async function readAnswer(response: Response): Promise<ChangesApiAnswer | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ChangesApiAnswer) : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: ChangesApiAnswer | null, fallback: string): Error {
  if (typeof data?.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function changesRequest(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function viewFrom(data: ChangesApiAnswer | null): ChangesView {
  return changesViewSchema.parse(data?.view);
}

export async function fetchChangesView(chatId: string): Promise<ChangesView> {
  const response = await changesRequest('GET', `${CHANGES_ROUTE}?chat_id=${encodeURIComponent(chatId)}`);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The changes could not be loaded.');
  return viewFrom(data);
}

export async function postAcceptChanges(chatId: string): Promise<ChangesView> {
  const response = await changesRequest('POST', CHANGES_ROUTE, { action: 'accept', chat_id: chatId, confirmed: true });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The changes could not be accepted.');
  return viewFrom(data);
}

export async function postDiscardChanges(chatId: string): Promise<ChangesView> {
  const response = await changesRequest('POST', CHANGES_ROUTE, { action: 'discard', chat_id: chatId, confirmed: true });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The changes could not be discarded.');
  return viewFrom(data);
}

export async function postUndoChangeLine(chatId: string, page: string, revision: number): Promise<ChangesView> {
  const response = await changesRequest('POST', CHANGES_ROUTE, {
    action: 'undo_line',
    chat_id: chatId,
    page,
    revision,
    confirmed: true,
  });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'That change could not be undone.');
  return viewFrom(data);
}
