// F79 — the changes bar: accept or discard (S4 and the docked agent).
//
// One bar counts everything changed and not yet approved since the owner last
// accepted or discarded: the agent's changes in this chat (new and changed page
// drafts, quiz drafts, experiments set up, pictures made) and the owner's own
// changes made in the editor on those pages. It lists them grouped by item in
// two parts: "Drafts, not published" and "Needs your yes, goes live".
//
// Accept keeps the drafts as the working versions. Anything that goes live is
// decided only on the confirmation sheet, with the approval's own words, one
// approval decision per request through the existing path (F107), by the
// signed-in owner alone. Discard queues phase one's undo command to the undo
// point before the changes for each changed page, answers each still-open
// request with the owner's own request_changes decision, and touches no decided
// one. Undo on one line returns that page to the undo point before that line
// through F69's revision chain and names every later line of the same page
// that goes with it.
//
// The stored feed (changes-feed.ts) is connected through connectChangesFeed;
// approvals are read on F94's approvals table and decided through F107's one
// decision, handed in by the route because this file also runs in the browser.

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { apiFetch } from './auth/client';
import { SESSION_COOKIE, SESSION_HEADER } from './auth/session-constants';
import type { SessionVerifier } from './auth/issuer';
import { ID_PATTERN, idSchema, lineSchema, timeSchema } from './contract/common';
import { approvalSchema, followUpWords } from './contract/cloud';
import { originTagForChat } from './contract/header';
import { StoreRefusal, createStore, validateSession, type StoreSession } from './store';

export type ApprovalRecord = z.infer<typeof approvalSchema>;

export const CHANGES_ROUTE = '/api/changes';

export const PART_HEADINGS = {
  drafts: 'Drafts, not published',
  goes_live: 'Needs your yes, goes live',
} as const;

export type ChangePartId = keyof typeof PART_HEADINGS;

// ---------------------------------------------------------------------------
// Stored records (checked on the way in and on the way out)
// ---------------------------------------------------------------------------

// Who made a change: the engine's history words (F69 history entries) — the
// agent, the owner in the app, or the owner in chat. The list shows "agent" or
// "you" for each line.
export const changeMakerSchema = z.enum(['agent', 'owner_app', 'owner_chat']);

export const changeItemKindSchema = z.enum(['page', 'quiz', 'experiment', 'picture']);

export const appHrefSchema = z
  .string()
  .regex(/^\/(?!\/)[^\s]{0,499}$/, 'must be a path inside the app');

export const changeRecordSchema = z
  .strictObject({
    change_id: idSchema,
    company_id: idSchema,
    chat_id: idSchema,
    seq: z.number().int().min(1),
    at: timeSchema,
    by: changeMakerSchema,
    item_kind: changeItemKindSchema,
    item_id: idSchema,
    item_name: lineSchema,
    what: lineSchema,
    href: appHrefSchema,
    page: idSchema.nullable(), // the page id <run>:<page_key>:<version> for a page change
    revision: z.number().int().min(1).nullable(), // the revision this change left on the page
    undo_point: z.number().int().min(1).nullable(), // the revision before this change
    approval_id: idSchema.nullable(), // the approval request that takes this change live
  })
  .superRefine((change, ctx) => {
    if (change.item_kind === 'page') {
      if (change.page !== change.item_id) {
        ctx.addIssue({ code: 'custom', message: 'a page change names its page id' });
      }
      if (change.revision === null) {
        ctx.addIssue({ code: 'custom', message: 'a page change names its revision' });
      }
      if (change.undo_point !== null && change.revision !== null && change.undo_point >= change.revision) {
        ctx.addIssue({ code: 'custom', message: 'the undo point is earlier than the revision' });
      }
    } else if (change.page !== null || change.revision !== null || change.undo_point !== null) {
      ctx.addIssue({ code: 'custom', message: 'only a page change carries a page revision' });
    }
  });

export type ChangeRecord = z.infer<typeof changeRecordSchema>;

export const changeMarkerSchema = z
  .strictObject({
    chat_id: idSchema,
    through_seq: z.number().int().min(0),
    cleared_change_ids: z.array(idSchema),
    put_back_change_ids: z.array(idSchema).optional(), // lines whose undo failed later: listed again
    item_seqs: z.record(idSchema, z.number().int().min(1)).optional(), // by item: the last change accepted or discarded here
    at: timeSchema,
    action: z.enum(['accept', 'discard', 'undo_line']),
    request_key: idSchema.nullable(),
  })
  .refine((marker) => new Set(marker.cleared_change_ids).size === marker.cleared_change_ids.length, {
    message: 'cleared change ids are unique',
  });

export type ChangeMarker = z.infer<typeof changeMarkerSchema>;

// One page undo, phase one's page.undo action to a named undo point (actions.json).
export const PAGE_UNDO_ACTION = 'page.undo';

export const pageUndoCommandSchema = z.strictObject({
  action: z.literal(PAGE_UNDO_ACTION),
  target: z.strictObject({ kind: z.literal('page'), id: idSchema }),
  inputs: z.strictObject({
    page_key: idSchema,
    version: z.enum(['A', 'B']),
    revision: z.number().int().min(1),
    undo_point: z.number().int().min(1),
  }),
  origin: z.strictObject({ door: z.literal('app'), ref: z.string().min(1).max(200) }),
});

export type PageUndoCommand = z.infer<typeof pageUndoCommandSchema>;

export function utcSeconds(date: Date): string {
  const floored = new Date(Math.floor(date.getTime() / 1000) * 1000);
  return floored.toISOString().replace(/\.000Z$/, 'Z');
}

function contractTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error('a stored time is not a valid time');
  return utcSeconds(new Date(ms));
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

export type ChangesRefusalCode =
  | 'no_session'
  | 'invalid_session'
  | 'bad_request'
  | 'owner_only'
  | 'chat_not_found'
  | 'change_not_found'
  | 'not_page_change'
  | 'confirmation_required'
  | 'decision_conflict'
  | 'approval_unavailable'
  | 'approval_expired'
  | 'action_failed'
  | 'changes_unavailable';

export class ChangesError extends Error {
  readonly code: ChangesRefusalCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: ChangesRefusalCode, status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ChangesError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Page ids, links and the page.undo command
// ---------------------------------------------------------------------------

export function splitPageId(pageId: string): { run_id: string; page_key: string; version: 'A' | 'B' } | null {
  if (!ID_PATTERN.test(pageId)) return null;
  const last = pageId.lastIndexOf(':');
  if (last <= 0) return null;
  const middle = pageId.lastIndexOf(':', last - 1);
  if (middle <= 0) return null;
  const runId = pageId.slice(0, middle);
  const pageKey = pageId.slice(middle + 1, last);
  const version = pageId.slice(last + 1);
  if (!ID_PATTERN.test(pageKey) || (version !== 'A' && version !== 'B')) return null;
  return { run_id: runId, page_key: pageKey, version };
}

// The editor is addressed by the whole page id, version included, as every list does (pageEditorHref).
export function pageChangeHref(pageId: string, revision?: number | null): string {
  const parsed = splitPageId(pageId);
  if (!parsed) return `/pages?page=${encodeURIComponent(pageId)}`;
  const query = revision != null ? `?revision=${revision}` : '';
  return `/p/${encodeURIComponent(parsed.run_id)}/${encodeURIComponent(pageId)}${query}`;
}

export function quizHref(quizId: string): string {
  return `/q/${encodeURIComponent(quizId)}`;
}

export function experimentHref(experimentId: string): string {
  return `/tests?experiment=${encodeURIComponent(experimentId)}`;
}

export function pictureHref(chatId: string, mediaRef: string): string {
  return `/c/${encodeURIComponent(chatId)}?picture=${encodeURIComponent(mediaRef)}`;
}

// The engine's page.undo action: go back to a named earlier undo point. F69
// keeps the revision chain and the undo points it is called with; one command
// per changed page returns that page to the undo point, never touching another.
export function buildPageUndoCommand(input: {
  page: string;
  revision: number;
  undo_point: number;
  chat_id: string;
}): PageUndoCommand {
  const parsed = splitPageId(input.page);
  if (!parsed) throw new ChangesError('not_page_change', 400, 'That page id cannot be undone.');
  if (
    !Number.isInteger(input.revision) ||
    !Number.isInteger(input.undo_point) ||
    input.undo_point < 1 ||
    input.undo_point >= input.revision
  ) {
    throw new ChangesError('not_page_change', 400, 'There is no earlier undo point for that page change.');
  }
  return pageUndoCommandSchema.parse({
    action: PAGE_UNDO_ACTION,
    target: { kind: 'page', id: input.page },
    inputs: {
      page_key: parsed.page_key,
      version: parsed.version,
      revision: input.revision,
      undo_point: input.undo_point,
    },
    origin: { door: 'app', ref: originTagForChat(input.chat_id) },
  });
}

// ---------------------------------------------------------------------------
// What the list holds
// ---------------------------------------------------------------------------

export type ChangeLine = {
  change_id: string;
  seq: number;
  at: string;
  maker: ChangeRecord['by'];
  by_label: 'agent' | 'you';
  item_kind: ChangeRecord['item_kind'];
  item_id: string;
  item_name: string;
  what: string;
  href: string;
  page: string | null;
  revision: number | null;
  undo_point: number | null;
  can_undo: boolean;
  approval_id: string | null;
  approval: ApprovalRecord | null;
  undo_failed: boolean; // an undo of this line was queued and did not work
};

export type ChangeGroup = {
  item_kind: ChangeRecord['item_kind'];
  item_id: string;
  item_name: string;
  lines: ChangeLine[];
};

export type ChangePart = {
  id: ChangePartId;
  heading: string;
  groups: ChangeGroup[];
};

export type ChangesOverview = {
  chat_id: string;
  count: number;
  item_count: number;
  draft_count: number;
  go_live_count: number;
  parts: ChangePart[];
  lines: ChangeLine[];
  undo_open?: boolean; // a queued undo of this chat has not finished yet
};

export type GoLiveItem = {
  approval_id: string;
  approval: ApprovalRecord;
  lines: ChangeLine[];
};

export type GoLiveSheet = {
  heading: string;
  items: GoLiveItem[];
  count: number;
};

export function makerLabel(maker: ChangeRecord['by']): 'agent' | 'you' {
  return maker === 'agent' ? 'agent' : 'you';
}

// Changes since the last accept or discard: later seq than the marker, and not
// cleared one by one by Undo on a line, unless that undo failed later.
export function selectCurrentChanges(
  changes: readonly ChangeRecord[],
  marker: ChangeMarker | null,
  chatId: string,
): ChangeRecord[] {
  const through = marker?.through_seq ?? 0;
  const cleared = new Set(marker?.cleared_change_ids ?? []);
  const putBack = new Set(marker?.put_back_change_ids ?? []);
  return changes
    .filter((change) => change.chat_id === chatId)
    .filter((change) => putBack.has(change.change_id) || (change.seq > through && !cleared.has(change.change_id)))
    .sort((a, b) => {
      if (a.seq !== b.seq) return a.seq - b.seq;
      return a.change_id < b.change_id ? -1 : a.change_id > b.change_id ? 1 : 0;
    });
}

function lineFromRecord(record: ChangeRecord, approval: ApprovalRecord | null, undoFailed: boolean): ChangeLine {
  return {
    change_id: record.change_id,
    seq: record.seq,
    at: record.at,
    maker: record.by,
    by_label: makerLabel(record.by),
    item_kind: record.item_kind,
    item_id: record.item_id,
    item_name: record.item_name,
    what: record.what,
    href: record.href,
    page: record.page,
    revision: record.revision,
    undo_point: record.undo_point,
    can_undo:
      record.item_kind === 'page' &&
      record.page !== null &&
      record.revision !== null &&
      record.undo_point !== null,
    approval_id: record.approval_id,
    approval,
    undo_failed: undoFailed,
  };
}

// Builds the count and the list. A change linked to an approval that is no
// longer pending (approved, approved in chat or Telegram, changes requested,
// revoked, superseded, expired) is never listed again (F79-A4). A change that
// needs a yes is listed under "Needs your yes, goes live" with its approval's
// own record; every other listed change is a draft, one whose request ran out
// unanswered included: that request can take nothing live any more.
export function buildChangesOverview(input: {
  chat_id: string;
  company_id: string;
  changes: readonly ChangeRecord[];
  marker: ChangeMarker | null;
  approvals: readonly ApprovalRecord[];
  undo_open?: boolean;
  now?: string;
}): ChangesOverview {
  const { chat_id, company_id } = input;
  if (input.marker !== null && input.marker.chat_id !== chat_id) {
    throw new ChangesError('changes_unavailable', 500, 'The stored change mark is not for this chat.');
  }
  const approvalsById = new Map<string, ApprovalRecord>();
  for (const approval of input.approvals) {
    if (approval.company_id !== company_id) {
      throw new ChangesError('changes_unavailable', 500, 'An approval is not for this company.');
    }
    if (approvalsById.has(approval.approval_id)) {
      throw new ChangesError('changes_unavailable', 500, 'An approval appears twice.');
    }
    approvalsById.set(approval.approval_id, approval);
  }

  const drafts = new Map<string, ChangeGroup>();
  const live = new Map<string, ChangeGroup>();
  const lines: ChangeLine[] = [];
  const itemKeys = new Set<string>();
  let draftCount = 0;
  let goLiveCount = 0;

  const current = selectCurrentChanges(input.changes, input.marker, chat_id);
  const putBack = new Set(input.marker?.put_back_change_ids ?? []);
  for (const change of current) {
    const undoFailed = putBack.has(change.change_id);
    if (change.company_id !== company_id) {
      throw new ChangesError('changes_unavailable', 500, 'A stored change is not for this company.');
    }
    let approval: ApprovalRecord | null = null;
    if (change.approval_id !== null) {
      const found = approvalsById.get(change.approval_id);
      if (!found) {
        throw new ChangesError(
          'approval_unavailable',
          503,
          'An approval for these changes could not be read right now.',
        );
      }
      // A request that ran out takes nothing live: its change is a draft again.
      const ranOut = input.now !== undefined && Date.parse(found.request.expires_at) <= Date.parse(input.now);
      if (found.status === 'pending' || found.status === 'expired') {
        approval = ranOut || found.status === 'expired' ? null : found;
      }
      // Already accepted or approved in chat or Telegram: not listed again. A discard answers
      // the request with changes_requested; when its undo failed, the change is a draft again.
      else if (!(undoFailed && found.status === 'changes_requested')) continue;
    }
    const line = lineFromRecord(change, approval, undoFailed);
    lines.push(line);
    itemKeys.add(`${line.item_kind}:${line.item_id}`);
    const bucket = approval ? live : drafts;
    if (approval) goLiveCount += 1;
    else draftCount += 1;
    const key = `${line.item_kind}:${line.item_id}`;
    let group = bucket.get(key);
    if (!group) {
      group = { item_kind: line.item_kind, item_id: line.item_id, item_name: line.item_name, lines: [] };
      bucket.set(key, group);
    }
    group.lines.push(line);
  }

  const parts: ChangePart[] = [
    { id: 'drafts', heading: PART_HEADINGS.drafts, groups: [...drafts.values()] },
    { id: 'goes_live', heading: PART_HEADINGS.goes_live, groups: [...live.values()] },
  ];

  return {
    chat_id,
    count: lines.length,
    item_count: itemKeys.size,
    draft_count: draftCount,
    go_live_count: goLiveCount,
    parts,
    lines,
    undo_open: input.undo_open ?? false,
  };
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

// The bar's sentence, matching the screen's own words when the agent made them all.
export function barSummary(overview: ChangesOverview): string {
  if (overview.count === 0) return 'No changes';
  const lines = overview.lines;
  const allAgent = lines.every((line) => line.by_label === 'agent');
  const allYou = lines.every((line) => line.by_label === 'you');
  const who = allAgent ? 'The agent' : allYou ? 'You' : 'The agent and you';
  return `${who} made ${overview.count} ${plural(overview.count, 'change', 'changes')} across ${overview.item_count} ${plural(overview.item_count, 'item', 'items')}`;
}

export function undoFailedWords(overview: ChangesOverview): string | null {
  const names = [...new Set(overview.lines.filter((line) => line.undo_failed).map((line) => line.item_name))];
  if (names.length === 0) return null;
  return names.length === 1
    ? `The undo did not work on ${names[0]}. The page is unchanged, and its changes are back in this list.`
    : `The undo did not work on ${names.join('; ')}. These pages are unchanged, and their changes are back in this list.`;
}

export function changesAnnouncement(overview: ChangesOverview | null): string {
  if (!overview) return 'Loading changes';
  if (overview.count === 0) return 'No changes left: 0 changes';
  return barSummary(overview);
}

// One go-live item per pending approval request, in the order it first appears.
export function goLiveItems(overview: ChangesOverview): GoLiveItem[] {
  const byApproval = new Map<string, GoLiveItem>();
  for (const line of overview.lines) {
    if (!line.approval || line.approval_id === null) continue;
    let item = byApproval.get(line.approval_id);
    if (!item) {
      item = { approval_id: line.approval_id, approval: line.approval, lines: [] };
      byApproval.set(line.approval_id, item);
    } else if (item.approval.status !== 'pending') {
      continue;
    }
    item.lines.push(line);
  }
  return [...byApproval.values()].filter((item) => item.approval.status === 'pending');
}

export function goLiveSheet(overview: ChangesOverview): GoLiveSheet {
  const items = goLiveItems(overview);
  return { heading: 'Before anything goes live', items, count: items.length };
}

// The approval's own words, taken straight from the stored approval record:
// what goes live, where, and what undoes it. Nothing is worked out or reworded.
export type ApprovalWords = {
  kind: string;
  plan: string;
  audience: string;
  action: string;
  target: string;
  undo: string;
  expires_at: string;
  amount: string | null;
  follow_up: string | null;
  pages: Array<{
    page_name: string;
    address: string | null;
    split: string | null;
    versions: Array<{
      version: string;
      version_name: string;
      look: string;
      look_lines: string[];
      measured_checks: Array<{ check_name: string; passed: boolean; detail: string | null }>;
    }>;
  }>;
};

export function approvalWords(approval: ApprovalRecord): ApprovalWords {
  const request = approval.request;
  const revision = request.object.revision;
  const pages = (approval.publish_detail?.pages ?? []).map((page) => ({
    page_name: page.page_name,
    address: page.address,
    split: page.split,
    versions: page.versions.map((version) => ({
      version: version.version,
      version_name: version.version_name,
      look: version.look,
      look_lines: [...version.look_lines],
      measured_checks: version.measured_checks.map((check) => ({
        check_name: check.check_name,
        passed: check.passed,
        detail: check.detail,
      })),
    })),
  }));
  return {
    kind: request.kind,
    plan: request.plan,
    audience: request.audience,
    action: request.action,
    target: `${request.object.kind} ${request.object.id}${revision !== undefined ? `, revision ${revision}` : ''}`,
    undo: request.undo,
    expires_at: request.expires_at,
    amount: request.amount
      ? `${request.amount.amount_minor} ${request.amount.currency} (minor units)`
      : null,
    follow_up: followUpWords(request),
    pages,
  };
}

// ---------------------------------------------------------------------------
// Discard and Undo on one line
// ---------------------------------------------------------------------------

export type DiscardPageUndo = {
  page: string;
  undo_point: number;
  current_revision: number;
  change_ids: string[];
  command: PageUndoCommand;
};

// One undo per changed page, to the undo point before the earliest listed
// change on that page and made against the page's latest listed revision.
export function planDiscard(overview: ChangesOverview): DiscardPageUndo[] {
  const byPage = new Map<string, ChangeLine[]>();
  for (const line of overview.lines) {
    if (line.item_kind !== 'page' || line.page === null || line.revision === null) continue;
    const list = byPage.get(line.page) ?? [];
    list.push(line);
    byPage.set(line.page, list);
  }
  const plans: DiscardPageUndo[] = [];
  for (const [page, pageLines] of byPage) {
    const undoable = pageLines.filter((line) => line.undo_point !== null);
    if (undoable.length === 0) continue;
    const undo_point = Math.min(...undoable.map((line) => line.undo_point as number));
    const current_revision = Math.max(...pageLines.map((line) => line.revision as number));
    const command = buildPageUndoCommand({
      page,
      revision: current_revision,
      undo_point,
      chat_id: overview.chat_id,
    });
    plans.push({
      page,
      undo_point,
      current_revision,
      change_ids: pageLines.map((line) => line.change_id),
      command,
    });
  }
  return plans;
}

export type UndoLinePreview = {
  line: ChangeLine;
  later_lines: ChangeLine[];
  command: PageUndoCommand;
};

// Undo on one line: the page goes back to the undo point before that line.
// Every later listed line of the same page goes with it and is named first; no
// other page is touched.
export function planUndoLine(overview: ChangesOverview, changeId: string): UndoLinePreview {
  const line = overview.lines.find((item) => item.change_id === changeId);
  if (!line) throw new ChangesError('change_not_found', 404, 'That change is not in the list any more.');
  if (!line.can_undo || line.page === null || line.revision === null || line.undo_point === null) {
    throw new ChangesError('not_page_change', 400, 'Only a page change can be undone from its line.');
  }
  const samePage = overview.lines.filter(
    (item) => item.page === line.page && item.revision !== null && item.undo_point !== null,
  );
  const later_lines = samePage.filter((item) => item.seq > line.seq);
  const current_revision = Math.max(...samePage.map((item) => item.revision as number));
  const command = buildPageUndoCommand({
    page: line.page,
    revision: current_revision,
    undo_point: line.undo_point,
    chat_id: overview.chat_id,
  });
  return { line, later_lines, command };
}

// ---------------------------------------------------------------------------
// The last accept or discard mark
// ---------------------------------------------------------------------------

function seqById(changes: readonly ChangeRecord[]): Map<string, number> {
  return new Map(changes.map((change) => [change.change_id, change.seq]));
}

export function markerAfterAcceptOrDiscard(input: {
  marker: ChangeMarker | null;
  changes: readonly ChangeRecord[];
  chat_id: string;
  through_seq: number;
  at: string;
  action: 'accept' | 'discard';
  request_key: string | null;
}): ChangeMarker {
  const through = Math.max(input.marker?.through_seq ?? 0, input.through_seq);
  const seqs = seqById(input.changes);
  const cleared = (input.marker?.cleared_change_ids ?? []).filter((id) => {
    const seq = seqs.get(id);
    return seq !== undefined && seq > through;
  });
  const itemSeqs = { ...input.marker?.item_seqs };
  for (const { item_id, seq } of input.changes) {
    if (seq <= through) itemSeqs[item_id] = Math.max(itemSeqs[item_id] ?? 0, seq);
  }
  return changeMarkerSchema.parse({
    chat_id: input.chat_id,
    through_seq: through,
    cleared_change_ids: cleared,
    item_seqs: itemSeqs,
    at: input.at,
    action: input.action,
    request_key: input.request_key,
  });
}

export function markerAfterUndoLine(input: {
  marker: ChangeMarker | null;
  chat_id: string;
  cleared_change_ids: readonly string[];
  at: string;
  request_key: string | null;
}): ChangeMarker {
  const existing = input.marker?.cleared_change_ids ?? [];
  const cleared = [...new Set([...existing, ...input.cleared_change_ids])];
  const putBack = input.marker?.put_back_change_ids?.filter((id) => !input.cleared_change_ids.includes(id));
  return changeMarkerSchema.parse({
    chat_id: input.chat_id,
    through_seq: input.marker?.through_seq ?? 0,
    cleared_change_ids: cleared,
    put_back_change_ids: putBack,
    item_seqs: input.marker?.item_seqs,
    at: input.at,
    action: 'undo_line',
    request_key: input.request_key,
  });
}

// ---------------------------------------------------------------------------
// The store seam (F94's store for chats and approvals; the changes feed at fold-in)
// ---------------------------------------------------------------------------

export type ChangesFeed = {
  listChanges(session: StoreSession, chatId: string): Promise<ChangeRecord[]>;
  getMarker(session: StoreSession, chatId: string): Promise<ChangeMarker | null>;
  saveMarker(session: StoreSession, marker: ChangeMarker): Promise<ChangeMarker>;
  // changeIds: the listed lines that go with this undo. They come back if it fails later.
  queueUndo(session: StoreSession, command: PageUndoCommand, changeIds: readonly string[]): Promise<void>;
  // Read after listChanges. A feed whose undos are all done at once has none open.
  undoIsOpen?(session: StoreSession, chatId: string): Promise<boolean>;
};

const CHANGES_FEED_SLOT = Symbol.for('funnel-studio.changes.feed');

export function connectChangesFeed(feed: ChangesFeed | null): void {
  (globalThis as Record<PropertyKey, unknown>)[CHANGES_FEED_SLOT] = feed;
}

export function currentChangesFeed(): ChangesFeed | null {
  const feed = (globalThis as Record<PropertyKey, unknown>)[CHANGES_FEED_SLOT];
  return feed && typeof feed === 'object' ? (feed as ChangesFeed) : null;
}

export type ApprovalDecisionInput = {
  approval_id: string;
  decision: 'approved' | 'changes_requested';
  decided_by: string;
  decided_at: string;
};

// F107's one decision (lib/approvals.ts decideApproval), connected on the server.
export type ApprovalDecider = (session: StoreSession, input: ApprovalDecisionInput) => Promise<ApprovalRecord>;

export type ChangesStore = {
  getChat(chatId: string): Promise<{ chat_id: string; company_id: string }>;
  listChanges(chatId: string): Promise<ChangeRecord[]>;
  getMarker(chatId: string): Promise<ChangeMarker | null>;
  saveMarker(marker: ChangeMarker): Promise<ChangeMarker>;
  listApprovals(approvalIds: readonly string[]): Promise<ApprovalRecord[]>;
  decideApproval(input: ApprovalDecisionInput): Promise<ApprovalRecord>;
  queueUndo(command: PageUndoCommand, changeIds: readonly string[]): Promise<void>;
  undoIsOpen?(chatId: string): Promise<boolean>;
};

export type ChangesDeps = {
  verifier: SessionVerifier;
  storeFor: (session: StoreSession) => ChangesStore;
  now?: () => Date;
};

type SupabaseApprovalRow = {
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

function approvalFromRow(row: SupabaseApprovalRow, companyId: string): ApprovalRecord {
  if (row.company_id !== companyId) {
    throw new Error('an approval row belongs to another company');
  }
  const parsed = approvalSchema.parse({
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
  return parsed;
}

// The production adapter: chats and approvals read on F94's tables, a decision
// made by F107's own path, and the stored change feed.
export function makeSupabaseChangesStore(
  client: SupabaseClient,
  session: StoreSession,
  feed: ChangesFeed | null = currentChangesFeed(),
  decide: ApprovalDecider | null = null,
): ChangesStore {
  const bound = validateSession(session);
  const store = createStore(client, bound);

  function requireFeed(): ChangesFeed {
    if (!feed) {
      // shortcut: F79 owns no migration; the stored change list and mark are connected at fold-in through connectChangesFeed.
      throw new ChangesError('changes_unavailable', 503, 'Changes are not available right now.');
    }
    return feed;
  }

  return {
    async getChat(chatId) {
      try {
        const row = await store.getChat(chatId);
        return { chat_id: row.id, company_id: row.company_id };
      } catch (error) {
        if (error instanceof StoreRefusal) {
          throw new ChangesError('chat_not_found', 404, 'That chat is not in this company.');
        }
        throw error;
      }
    },

    async listChanges(chatId) {
      return requireFeed().listChanges(bound, chatId);
    },

    async getMarker(chatId) {
      return requireFeed().getMarker(bound, chatId);
    },

    async saveMarker(marker) {
      return requireFeed().saveMarker(bound, marker);
    },

    async listApprovals(approvalIds) {
      if (approvalIds.length === 0) return [];
      const { data, error } = await client
        .from('approvals')
        .select('*')
        .eq('company_id', bound.companyId)
        .in('approval_id', [...approvalIds]);
      if (error) throw new Error('approvals could not be read');
      const rows = Array.isArray(data) ? (data as SupabaseApprovalRow[]) : [];
      return rows.map((row) => approvalFromRow(row, bound.companyId));
    },

    async decideApproval(input) {
      if (bound.role !== 'owner') {
        throw new ChangesError('owner_only', 403, 'Only the signed-in owner can decide an approval.');
      }
      if (input.decided_by !== bound.userId) {
        throw new ChangesError('owner_only', 403, 'Only the signed-in owner can decide an approval.');
      }
      if (!decide) {
        throw new ChangesError('approval_unavailable', 503, 'Approvals are not available right now.');
      }
      return decide(bound, input);
    },

    async queueUndo(command, changeIds) {
      await requireFeed().queueUndo(bound, pageUndoCommandSchema.parse(command), changeIds);
    },

    async undoIsOpen(chatId) {
      return (await requireFeed().undoIsOpen?.(bound, chatId)) ?? false;
    },
  };
}

// ---------------------------------------------------------------------------
// Loading and applying one action
// ---------------------------------------------------------------------------

async function loadChanges(
  store: ChangesStore,
  session: StoreSession,
  chatId: string,
  nowIso: string,
): Promise<{ overview: ChangesOverview; changes: ChangeRecord[]; marker: ChangeMarker | null }> {
  const chat = await store.getChat(chatId);
  if (!chat || chat.chat_id !== chatId || chat.company_id !== session.companyId) {
    throw new ChangesError('chat_not_found', 404, 'That chat is not in this company.');
  }
  const rawChanges = await store.listChanges(chatId);
  const changes: ChangeRecord[] = [];
  for (const raw of rawChanges) {
    let change: ChangeRecord;
    try {
      change = changeRecordSchema.parse(raw);
    } catch {
      throw new ChangesError('changes_unavailable', 500, 'A stored change is malformed.');
    }
    if (change.company_id !== session.companyId || change.chat_id !== chatId) {
      throw new ChangesError('changes_unavailable', 500, 'A stored change is not for this company or chat.');
    }
    changes.push(change);
  }
  const rawMarker = await store.getMarker(chatId);
  let marker: ChangeMarker | null = null;
  if (rawMarker !== null) {
    try {
      marker = changeMarkerSchema.parse(rawMarker);
    } catch {
      throw new ChangesError('changes_unavailable', 500, 'The stored change mark is malformed.');
    }
    if (marker.chat_id !== chatId) {
      throw new ChangesError('changes_unavailable', 500, 'The stored change mark is not for this chat.');
    }
  }
  const current = selectCurrentChanges(changes, marker, chatId);
  const approvalIds = [...new Set(current.map((c) => c.approval_id).filter((id): id is string => id !== null))];
  const rawApprovals = approvalIds.length > 0 ? await store.listApprovals(approvalIds) : [];
  const approvals: ApprovalRecord[] = [];
  for (const raw of rawApprovals) {
    let approval: ApprovalRecord;
    try {
      approval = approvalSchema.parse(raw);
    } catch {
      throw new ChangesError('approval_unavailable', 503, 'An approval could not be read right now.');
    }
    if (approval.company_id !== session.companyId) {
      throw new ChangesError('approval_unavailable', 503, 'An approval is not for this company.');
    }
    approvals.push(approval);
  }
  const overview = buildChangesOverview({
    chat_id: chatId,
    company_id: session.companyId,
    changes,
    marker,
    approvals,
    undo_open: await store.undoIsOpen?.(chatId),
    now: nowIso,
  });
  return { overview, changes, marker };
}

export type AcceptDecisionInput = { approval_id: string; decision: 'approved' };

export type ChangesActionResult =
  | {
      action: 'accept';
      accepted: number;
      decided: string[];
      go_live: number;
    }
  | {
      action: 'discard';
      discarded: number;
      undone_pages: string[];
      request_changes: string[];
      skipped_pages: string[];
    }
  | {
      action: 'undo_line';
      undone_change_ids: string[];
      later_change_ids: string[];
      command: PageUndoCommand;
    };

async function runAccept(
  store: ChangesStore,
  session: StoreSession,
  chatId: string,
  decisions: readonly AcceptDecisionInput[] | null,
  nowIso: string,
  requestKey: string | null,
): Promise<{ result: ChangesActionResult; overview: ChangesOverview }> {
  const loaded = await loadChanges(store, session, chatId, nowIso);
  const before = loaded.overview;
  const sheet = goLiveSheet(before);

  if (decisions !== null && decisions.length > 0 && session.role !== 'owner') {
    throw new ChangesError('owner_only', 403, 'Only the signed-in owner can decide an approval.');
  }
  const decisionMap = new Map<string, 'approved'>();
  for (const decision of decisions ?? []) {
    const prior = decisionMap.get(decision.approval_id);
    if (prior !== undefined && prior !== decision.decision) {
      throw new ChangesError('bad_request', 400, 'One approval has two different decisions.');
    }
    decisionMap.set(decision.approval_id, decision.decision);
  }

  const decided: string[] = [];
  if (sheet.count > 0) {
    if (session.role !== 'owner') {
      throw new ChangesError('owner_only', 403, 'Only the signed-in owner can decide an approval.');
    }
    const missing = sheet.items.filter((item) => decisionMap.get(item.approval_id) !== 'approved');
    if (missing.length > 0) {
      throw new ChangesError(
        'confirmation_required',
        409,
        'Say yes on the confirmation sheet before anything goes live.',
        { sheet, overview: before },
      );
    }
  }
  // Every yes that was given is carried to F107, one that is no longer on the sheet too: a request that ran out
  // is refused, and one already answered keeps that answer; its action is set going if it could not run before.
  const linked = new Set(loaded.changes.map((change) => change.approval_id));
  for (const approvalId of decisionMap.keys()) {
    if (!linked.has(approvalId)) continue;
    const approval = await store.decideApproval({
      approval_id: approvalId,
      decision: 'approved',
      decided_by: session.userId,
      decided_at: nowIso,
    });
    if (approval.status !== 'approved') {
      throw new ChangesError(
        'decision_conflict',
        409,
        'One approval was already answered and was left as it is.',
        { sheet: goLiveSheet(before), approval },
      );
    }
    if (sheet.items.some((item) => item.approval_id === approvalId)) decided.push(approvalId);
  }

  const accepted = before.count;
  if (accepted === 0) {
    return { result: { action: 'accept', accepted: 0, decided: [], go_live: sheet.count }, overview: before };
  }
  const through = Math.max(...before.lines.map((line) => line.seq));
  const marker = markerAfterAcceptOrDiscard({
    marker: loaded.marker,
    changes: loaded.changes,
    chat_id: chatId,
    through_seq: through,
    at: nowIso,
    action: 'accept',
    request_key: requestKey,
  });
  await store.saveMarker(marker);
  const fresh = await loadChanges(store, session, chatId, nowIso);
  return {
    result: { action: 'accept', accepted, decided, go_live: sheet.count },
    overview: fresh.overview,
  };
}

async function runDiscard(
  store: ChangesStore,
  session: StoreSession,
  chatId: string,
  nowIso: string,
  requestKey: string | null,
): Promise<{ result: ChangesActionResult; overview: ChangesOverview }> {
  const loaded = await loadChanges(store, session, chatId, nowIso);
  const before = loaded.overview;
  if (before.count === 0) {
    return {
      result: { action: 'discard', discarded: 0, undone_pages: [], request_changes: [], skipped_pages: [] },
      overview: before,
    };
  }
  const sheet = goLiveSheet(before);
  if (sheet.count > 0 && session.role !== 'owner') {
    throw new ChangesError('owner_only', 403, 'Only the signed-in owner can answer an approval.');
  }

  const plans = planDiscard(before);
  const changedPages = new Set(
    before.lines.filter((line) => line.item_kind === 'page' && line.page !== null).map((line) => line.page as string),
  );
  const skipped = [...changedPages].filter((page) => !plans.some((plan) => plan.page === page));
  const undonePages: string[] = [];
  for (const plan of plans) {
    await store.queueUndo(plan.command, plan.change_ids);
    undonePages.push(plan.page);
  }

  const requestChanges: string[] = [];
  for (const item of sheet.items) {
    const approval = await store.decideApproval({
      approval_id: item.approval_id,
      decision: 'changes_requested',
      decided_by: session.userId,
      decided_at: nowIso,
    });
    if (approval.status === 'changes_requested' && approval.decided_by?.id === session.userId) {
      requestChanges.push(item.approval_id);
    }
  }

  const through = Math.max(...before.lines.map((line) => line.seq));
  const marker = markerAfterAcceptOrDiscard({
    marker: loaded.marker,
    changes: loaded.changes,
    chat_id: chatId,
    through_seq: through,
    at: nowIso,
    action: 'discard',
    request_key: requestKey,
  });
  await store.saveMarker(marker);
  const fresh = await loadChanges(store, session, chatId, nowIso);
  return {
    result: {
      action: 'discard',
      discarded: before.count,
      undone_pages: undonePages,
      request_changes: requestChanges,
      skipped_pages: skipped,
    },
    overview: fresh.overview,
  };
}

async function runUndoLine(
  store: ChangesStore,
  session: StoreSession,
  chatId: string,
  changeId: string,
  confirmed: boolean,
  shownLaterIds: readonly string[],
  nowIso: string,
  requestKey: string | null,
): Promise<
  | { ok: true; result: ChangesActionResult; overview: ChangesOverview }
  | { ok: false; message: string; preview: UndoLinePreview; overview: ChangesOverview }
> {
  const loaded = await loadChanges(store, session, chatId, nowIso);
  const preview = planUndoLine(loaded.overview, changeId);
  const laterIds = preview.later_lines.map((line) => line.change_id);
  if (!confirmed) {
    return { ok: false, message: 'Confirm the undo before it is queued.', preview, overview: loaded.overview };
  }
  // The owner says yes to the lines that were named, so a line made since then asks again.
  if ([...laterIds].sort().join(' ') !== [...new Set(shownLaterIds)].sort().join(' ')) {
    const message = 'The later changes on this page are not the ones you were shown. Look at them and confirm again.';
    return { ok: false, message, preview, overview: loaded.overview };
  }
  const cleared = [preview.line.change_id, ...laterIds];
  await store.queueUndo(preview.command, cleared);
  const marker = markerAfterUndoLine({
    marker: loaded.marker,
    chat_id: chatId,
    cleared_change_ids: cleared,
    at: nowIso,
    request_key: requestKey,
  });
  await store.saveMarker(marker);
  const fresh = await loadChanges(store, session, chatId, nowIso);
  return {
    ok: true,
    result: {
      action: 'undo_line',
      undone_change_ids: cleared,
      later_change_ids: laterIds,
      command: preview.command,
    },
    overview: fresh.overview,
  };
}

// ---------------------------------------------------------------------------
// The changes route handlers (session first, company from the session)
// ---------------------------------------------------------------------------

function localResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function readCookieSessionToken(request: Request): string | null {
  if (request.headers.get('x-fs-frame') === '1') return null; // a framed request's cookie is never read
  const cookie = request.headers.get('cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) !== SESSION_COOKIE) continue;
    try {
      const value = trimmed.slice(eq + 1);
      const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      if (typeof atob !== 'function') return null;
      const parsed = JSON.parse(atob(padded)) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof (parsed as { access_token?: unknown }).access_token === 'string' &&
        (parsed as { access_token: string }).access_token.length > 0
      ) {
        return (parsed as { access_token: string }).access_token;
      }
    } catch {
      return null;
    }
    return null;
  }
  return null;
}

type Authorised =
  | { ok: true; deps: ChangesDeps; session: StoreSession }
  | { ok: false; response: Response };

async function authorise(request: Request, getDeps: () => ChangesDeps | null): Promise<Authorised> {
  const headerToken = request.headers.get(SESSION_HEADER);
  const token = headerToken && headerToken.trim().length > 0 ? headerToken.trim() : readCookieSessionToken(request);
  if (!token) {
    return {
      ok: false,
      response: localResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401),
    };
  }
  const deps = getDeps();
  if (!deps) {
    return {
      ok: false,
      response: localResponse(
        { ok: false, refusal: 'changes_unavailable', message: 'Changes are not available right now.' },
        503,
      ),
    };
  }
  let claims: { company_id: string; owner_id: string; role: 'owner' | 'member'; app_on?: boolean };
  try {
    const verified = await deps.verifier.verify(token);
    if (!verified.ok) throw new Error('invalid');
    claims = verified.claims;
  } catch {
    return {
      ok: false,
      response: localResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
  // The company's switch, as requireSession (lib/auth/http) checks it on the other data routes.
  if (claims.app_on !== true) {
    return { ok: false, response: localResponse({ ok: false, refusal: 'not_found', message: 'Not found.' }, 404) };
  }
  try {
    const session = validateSession({
      userId: claims.owner_id,
      companyId: claims.company_id,
      role: claims.role,
    });
    return { ok: true, deps, session };
  } catch {
    return {
      ok: false,
      response: localResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

function changesErrorResponse(error: unknown): Response {
  if (error instanceof ChangesError) {
    return localResponse(
      { ok: false, refusal: error.code, message: error.message, ...error.details },
      error.status,
    );
  }
  if (error instanceof StoreRefusal) {
    if (/is not in this company|id is not valid/.test(error.message)) {
      return localResponse({ ok: false, refusal: 'chat_not_found', message: 'That chat is not in this company.' }, 404);
    }
    if (/support sessions are read-only/.test(error.message)) {
      return localResponse({ ok: false, refusal: 'owner_only', message: 'A support session can only read.' }, 403);
    }
  }
  return localResponse(
    { ok: false, refusal: 'changes_unavailable', message: 'Changes are not available right now.' },
    500,
  );
}

function badRequest(message: string): Response {
  return localResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

const acceptDecisionSchema = z.strictObject({
  approval_id: idSchema,
  decision: z.literal('approved'),
});

const changesActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('accept'),
    chat_id: idSchema,
    request_key: idSchema.optional(),
    confirm: z.strictObject({ decisions: z.array(acceptDecisionSchema) }).optional(),
  }),
  z.strictObject({
    action: z.literal('discard'),
    chat_id: idSchema,
    request_key: idSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('undo_line'),
    chat_id: idSchema,
    change_id: idSchema,
    confirmed: z.boolean().optional(),
    later_change_ids: z.array(idSchema).optional(), // the later lines the owner was shown
    request_key: idSchema.optional(),
  }),
]);

export type ChangesHandlers = {
  get: (request: Request) => Promise<Response>;
  post: (request: Request) => Promise<Response>;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function makeChangesHandlers(getDeps: () => ChangesDeps | null): ChangesHandlers {
  async function get(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    let chatId: string | null = null;
    try {
      chatId = new URL(request.url).searchParams.get('chat_id');
    } catch {
      chatId = null;
    }
    if (!chatId || !ID_PATTERN.test(chatId)) return badRequest('A chat_id is needed.');
    try {
      const store = auth.deps.storeFor(auth.session);
      const now = auth.deps.now ?? (() => new Date());
      const loaded = await loadChanges(store, auth.session, chatId, utcSeconds(now()));
      return localResponse({ ok: true, overview: loaded.overview });
    } catch (error) {
      return changesErrorResponse(error);
    }
  }

  async function post(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return badRequest('Send a JSON object.');
    }
    if (!isObject(body)) return badRequest('Send a JSON object.');
    if ('company_id' in body) return badRequest('The company comes from the signed-in session.');
    const parsed = changesActionSchema.safeParse(body);
    if (!parsed.success) return badRequest('Send a valid changes action.');
    const input = parsed.data;
    const now = auth.deps.now ?? (() => new Date());
    const nowIso = utcSeconds(now());
    try {
      const store = auth.deps.storeFor(auth.session);
      if (input.action === 'accept') {
        const decisions = input.confirm?.decisions ?? null;
        const answer = await runAccept(store, auth.session, input.chat_id, decisions, nowIso, input.request_key ?? null);
        return localResponse({ ok: true, ...answer });
      }
      if (input.action === 'discard') {
        const answer = await runDiscard(store, auth.session, input.chat_id, nowIso, input.request_key ?? null);
        return localResponse({ ok: true, ...answer });
      }
      const outcome = await runUndoLine(
        store,
        auth.session,
        input.chat_id,
        input.change_id,
        input.confirmed === true,
        input.later_change_ids ?? [],
        nowIso,
        input.request_key ?? null,
      );
      if (!outcome.ok) {
        return localResponse(
          {
            ok: false,
            refusal: 'confirmation_required',
            message: outcome.message,
            preview: outcome.preview,
            overview: outcome.overview,
          },
          409,
        );
      }
      return localResponse({ ok: true, result: outcome.result, overview: outcome.overview });
    } catch (error) {
      return changesErrorResponse(error);
    }
  }

  return { get, post };
}

// ---------------------------------------------------------------------------
// Client calls to the changes route (browser side; tests stand in for fetch)
// ---------------------------------------------------------------------------

export type ChangesAnswer = {
  ok?: boolean;
  overview?: unknown;
  result?: unknown;
  sheet?: unknown;
  preview?: unknown;
  refusal?: string;
  message?: string;
};

export type ChangesClientResult = {
  ok: boolean;
  overview: ChangesOverview | null;
  result: ChangesActionResult | null;
  refusal: string | null;
  message: string | null;
  sheet: GoLiveSheet | null;
  preview: UndoLinePreview | null;
};

function newChangeRequestKey(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoLike && typeof cryptoLike.randomUUID === 'function') {
    return `changes_${cryptoLike.randomUUID()}`;
  }
  return `changes_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

async function changesRequest(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return apiFetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function parseChangesAnswer(response: Response): Promise<ChangesClientResult> {
  let data: ChangesAnswer | null = null;
  try {
    const parsed = (await response.json()) as unknown;
    data = isObject(parsed) ? (parsed as ChangesAnswer) : null;
  } catch {
    data = null;
  }
  const overview =
    data && data.overview && typeof data.overview === 'object'
      ? (data.overview as ChangesOverview)
      : null;
  const refusal = data && typeof data.refusal === 'string' ? data.refusal : null;
  const message =
    data && typeof data.message === 'string' && data.message.length > 0
      ? data.message
      : refusal === 'confirmation_required'
        ? 'Say yes on the confirmation sheet before anything goes live.'
        : response.ok
          ? null
          : 'Changes are not available right now.';
  return {
    ok: response.ok && data?.ok === true,
    overview,
    result: data && data.result && typeof data.result === 'object' ? (data.result as ChangesActionResult) : null,
    refusal,
    message,
    sheet: data && data.sheet && typeof data.sheet === 'object' ? (data.sheet as GoLiveSheet) : null,
    preview: data && data.preview && typeof data.preview === 'object' ? (data.preview as UndoLinePreview) : null,
  };
}

export async function fetchChanges(chatId: string): Promise<ChangesOverview> {
  const response = await changesRequest('GET', `${CHANGES_ROUTE}?chat_id=${encodeURIComponent(chatId)}`);
  const answer = await parseChangesAnswer(response);
  if (!answer.ok || !answer.overview) throw new Error(answer.message ?? 'The changes could not be loaded.');
  return answer.overview;
}

export async function acceptChanges(
  chatId: string,
  options: { request_key?: string; decisions?: AcceptDecisionInput[] } = {},
): Promise<ChangesClientResult> {
  const body: Record<string, unknown> = {
    action: 'accept',
    chat_id: chatId,
    request_key: options.request_key ?? newChangeRequestKey(),
  };
  if (options.decisions !== undefined) body.confirm = { decisions: options.decisions };
  return parseChangesAnswer(await changesRequest('POST', CHANGES_ROUTE, body));
}

export async function discardChanges(
  chatId: string,
  options: { request_key?: string } = {},
): Promise<ChangesClientResult> {
  return parseChangesAnswer(
    await changesRequest('POST', CHANGES_ROUTE, {
      action: 'discard',
      chat_id: chatId,
      request_key: options.request_key ?? newChangeRequestKey(),
    }),
  );
}

export async function undoChangeLine(
  chatId: string,
  changeId: string,
  confirmed: boolean,
  options: { request_key?: string; later_change_ids?: string[] } = {},
): Promise<ChangesClientResult> {
  return parseChangesAnswer(
    await changesRequest('POST', CHANGES_ROUTE, {
      action: 'undo_line',
      chat_id: chatId,
      change_id: changeId,
      confirmed,
      later_change_ids: options.later_change_ids,
      request_key: options.request_key ?? newChangeRequestKey(),
    }),
  );
}
