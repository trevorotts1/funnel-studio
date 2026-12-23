// F77 — result cards (S4, slots `thread-cards`, `thread-page-chip` and
// `page-card`). Every card is built only from a stored card event or record:
// this file reads stored shapes with the frozen app contract (F64) and the
// engine's card event envelope, and never invents a status, a number or a
// look result. An unknown card kind is shown as plain text, never dropped
// and never guessed (F77-A1).
//
// The numbers card shows only the stored tile values with their source and
// time (F77-A6); the links card copies the stored link exactly (F77-A6). A
// page card shows the stored look result in words (F77-A7). Nothing here
// calls a provider, a browser or a live service.

import { z } from 'zod';
import { oneLine } from './chats';
import {
  APP_CARD_KINDS,
  APP_CARD_PAYLOAD_SCHEMAS,
  BLOCK_KIND_LABELS,
  approvalKindSchema,
  approvalSchema,
  idSchema,
  lineSchema,
  mediaRefSchema,
} from './contract';
import type { TileData } from './contract';

export type { TileData };
export type Approval = z.infer<typeof approvalSchema>;
export type PictureCardPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['picture']>;
export type StoppedCardPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['stopped']>;
export type BlockMapPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['block_map']>;
export type HistoryListPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['history_list']>;
export type VersionsListPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['versions_list']>;
export type MapPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['map']>;
export type LinksPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['links']>;
export type TileRequestPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['tile_request']>;
export type QuizStepsPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['quiz_steps']>;
export type DesignPayload = z.infer<(typeof APP_CARD_PAYLOAD_SCHEMAS)['design']>;

// ---------------------------------------------------------------------------
// Kinds and their words. Phase one's six kinds plus the app's eleven new
// kinds (docs/CONTRACT.md section 4) plus the approval record card (F107).
// ---------------------------------------------------------------------------

export const PHASE_ONE_CARD_KINDS = ['ad', 'audience_plan', 'page', 'quiz', 'report', 'question'] as const;
export type PhaseOneCardKind = (typeof PHASE_ONE_CARD_KINDS)[number];

export const DRAWN_CARD_KINDS = [...PHASE_ONE_CARD_KINDS, ...APP_CARD_KINDS, 'approval'] as const;
export type DrawnCardKind = (typeof DRAWN_CARD_KINDS)[number];

export const CARD_KIND_LABELS: Record<string, string> = {
  ad: 'Ad',
  audience_plan: 'Audiences',
  page: 'Page',
  quiz: 'Quiz',
  report: 'Report',
  question: 'Question',
  picture: 'Picture',
  stopped: 'Stopped',
  block_map: 'Page sections',
  history_list: 'History',
  versions_list: 'Versions',
  map: 'Map',
  links: 'Links',
  tile_data: 'Numbers',
  tile_request: 'Tile request',
  quiz_steps: 'Quiz steps',
  design: 'Design import',
  approval: 'Approval',
};

export function isDrawnCardKind(kind: string): kind is DrawnCardKind {
  return (DRAWN_CARD_KINDS as readonly string[]).includes(kind);
}

export function cardKindLabel(kind: string): string | null {
  return CARD_KIND_LABELS[kind] ?? null;
}

// ---------------------------------------------------------------------------
// Display states (F77-A2): loading, empty, stale, failed and finished, each
// shown in words. A thing still being made is a loading outline card with
// its name; stale is a stored event older than the caller's limit, still
// drawn, with the words saying so.
// ---------------------------------------------------------------------------

export const CARD_STATES = ['loading', 'empty', 'stale', 'failed', 'finished'] as const;
export type CardDisplayState = (typeof CARD_STATES)[number];

export const CARD_STATE_WORDS: Record<CardDisplayState, string> = {
  loading: 'Loading',
  empty: 'Nothing here yet',
  stale: 'May be out of date',
  failed: 'Failed',
  finished: 'Finished',
};

// The caller's choice of how old a stored card may be before it is marked
// stale. One day: the numbers behind a card are reconciled daily at most.
export const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BUILDING_WORD = 'Building';

export type CardPicture = { view: string; file: string };

export type CardEventLike = {
  event_id?: string | null;
  card_kind?: string | null;
  kind?: string | null;
  title?: string | null;
  state?: string | null;
  content?: unknown;
  card?: unknown;
  payload?: unknown;
  text?: string | null;
  pictures?: readonly CardPicture[] | null;
  record?: { kind?: string; id?: string; revision?: number } | null;
  next_actions?: readonly { action: string; label: string }[] | null;
  occurred_at?: string | null;
  created_at?: string | null;
  run_id?: string | null;
  approval?: unknown;
  loading_name?: string | null;
  building_word?: string | null;
};

export type ClassifyCardOptions = {
  expected_kind?: string | null;
  now_ms?: number;
  stale_after_ms?: number;
};

export type ClassifiedCard = {
  state: CardDisplayState;
  kind: string;
  label: string | null;
  title: string | null;
  payload: unknown;
  plain_text: string | null;
  name: string;
  building_word: string;
  fresh_at: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// The stored payload a card draws from: the card event's `content` (the
// phase-one words for phase-one kinds, the payload for the app's kinds, per
// the engine's card_event contract), with the shapes the conversation and
// the events route already hand over accepted too.
export function payloadOf(event: unknown): unknown {
  if (!isRecord(event)) return null;
  if (event.approval !== undefined) return event.approval;
  if (event.content !== undefined) return event.content;
  if (isRecord(event.card)) {
    if (event.card.content !== undefined) return event.card.content;
    if (event.card.payload !== undefined) return event.card.payload;
    if (typeof event.card.card_kind === 'string') {
      const rest: Record<string, unknown> = { ...event.card };
      delete rest.card_kind;
      delete rest.event_type;
      return rest;
    }
    return event.card;
  }
  if (event.card !== undefined) return event.card;
  if (event.payload !== undefined) return event.payload;
  return null;
}

export function cardKindOf(event: CardEventLike | null | undefined): string {
  if (!event) return 'unknown';
  const kind = asText(event.card_kind) ?? (event.kind && event.kind !== 'card' ? event.kind : null);
  return kind ? kind.slice(0, 64) : 'unknown';
}

// The stored words of a card, for the plain-text answer (unknown kinds and
// unreadable payloads): the stored text or lines, word for word. Anything
// else is the stored JSON, never a guess at what it meant.
export function plainTextFor(payload: unknown, event?: CardEventLike | null): string | null {
  const fromRecord = (value: unknown): string | null => {
    if (typeof value === 'string') return asText(value);
    if (!isRecord(value)) return null;
    const text = asText(value.text);
    if (text) return text;
    const lines = asArray(value.lines)
      .map((line) => (typeof line === 'string' ? line : null))
      .filter((line): line is string => line !== null && line.trim().length > 0);
    if (lines.length > 0) return lines.join('\n');
    return null;
  };
  return fromRecord(payload) ?? fromRecord(event?.card) ?? asText(event?.text) ?? asText(event?.title);
}

export function cardPictures(event: CardEventLike | null | undefined): CardPicture[] {
  if (!event || !Array.isArray(event.pictures)) return [];
  const out: CardPicture[] = [];
  for (const picture of event.pictures) {
    if (!isRecord(picture)) continue;
    const view = asText(picture.view);
    const file = asText(picture.file);
    if (view && file) out.push({ view, file });
  }
  return out;
}

export function cardNextActions(
  event: CardEventLike | null | undefined,
): Array<{ action: string; label: string }> {
  if (!event || !Array.isArray(event.next_actions)) return [];
  const out: Array<{ action: string; label: string }> = [];
  for (const item of event.next_actions) {
    if (!isRecord(item)) continue;
    const action = asText(item.action);
    const label = asText(item.label);
    if (action && label) out.push({ action, label });
  }
  return out;
}

// Phase one's card content words (the engine's `phase_one_content`).
export const phaseOneContentSchema = z.strictObject({
  text: z.string().min(1).optional(),
  lines: z.array(lineSchema).optional(),
  audiences: z
    .array(
      z.strictObject({
        name: lineSchema,
        tag: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional(),
        reason: lineSchema,
      }),
    )
    .optional(),
  choices: z.array(lineSchema).optional(),
});
export type PhaseOneContent = z.infer<typeof phaseOneContentSchema>;

export type AudienceRow = { name: string; tag?: string; reason: string };

export function audienceRowsFromPayload(payload: unknown): AudienceRow[] | null {
  const parsed = phaseOneContentSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.audiences) return null;
  return parsed.data.audiences.map((row) => ({ name: row.name, tag: row.tag, reason: row.reason }));
}

function isEmptyCollection(value: unknown): boolean {
  return !Array.isArray(value) || value.length === 0;
}

// An empty state is read from the stored payload itself (an empty list, a
// missing picture reference), before schema checking, so every kind can
// show its empty words. Present-but-wrong values fall through to the schema
// and land in the failed state instead.
export function isEmptyPayload(kind: string, payload: unknown, event?: CardEventLike | null): boolean {
  if (typeof payload === 'string') return payload.trim().length === 0;
  if (!isRecord(payload)) return false;
  switch (kind) {
    case 'picture':
    case 'design':
      return asText(payload.media_ref) === null && asText(payload.picture_ref) === null;
    case 'stopped':
      return (
        isEmptyCollection(payload.stopped) &&
        isEmptyCollection(payload.finished) &&
        isEmptyCollection(payload.could_not_stop)
      );
    case 'block_map':
      return isEmptyCollection(payload.blocks);
    case 'history_list':
      return isEmptyCollection(payload.entries);
    case 'versions_list':
      return isEmptyCollection(payload.versions);
    case 'map':
      return isEmptyCollection(payload.boxes);
    case 'links':
      return isEmptyCollection(payload.lines);
    case 'tile_data':
      return isEmptyCollection(payload.rows);
    case 'tile_request':
      return asText(payload.title) === null;
    case 'quiz_steps':
      return isEmptyCollection(payload.steps);
    case 'ad':
    case 'report':
    case 'question':
      return asText(payload.text) === null && isEmptyCollection(payload.lines);
    case 'audience_plan':
      return isEmptyCollection(payload.audiences);
    case 'page':
    case 'quiz':
      return (
        asText(event?.title) === null &&
        asText(payload.text) === null &&
        isEmptyCollection(payload.lines) &&
        cardPictures(event).length === 0
      );
    case 'approval':
      return isRecord(payload.publish_detail) && isEmptyCollection(payload.publish_detail.pages);
    default:
      return false;
  }
}

// When a card was last counted or made, for the stale words: a numbers
// card's own reconciliation time wins; otherwise the stored event time.
export function freshnessTimeOf(event: CardEventLike | null | undefined, payload: unknown): string | null {
  if (isRecord(payload)) {
    const reconciled = asText(payload.last_reconciled_at);
    if (reconciled && !Number.isNaN(Date.parse(reconciled))) return reconciled;
  }
  const occurred = asText(event?.occurred_at) ?? asText(event?.created_at);
  return occurred && !Number.isNaN(Date.parse(occurred)) ? occurred : null;
}

function schemaForKind(kind: string): z.ZodType<unknown> | null {
  if (kind === 'approval') return approvalSchema as unknown as z.ZodType<unknown>;
  if ((PHASE_ONE_CARD_KINDS as readonly string[]).includes(kind)) {
    return phaseOneContentSchema as unknown as z.ZodType<unknown>;
  }
  if (kind in APP_CARD_PAYLOAD_SCHEMAS) {
    return APP_CARD_PAYLOAD_SCHEMAS[kind as keyof typeof APP_CARD_PAYLOAD_SCHEMAS] as unknown as z.ZodType<unknown>;
  }
  return null;
}

export function classifyCard(
  event: CardEventLike | null | undefined,
  options: ClassifyCardOptions = {},
): ClassifiedCard {
  const kind = event ? cardKindOf(event) : (options.expected_kind ?? 'unknown');
  const label = cardKindLabel(kind);
  const title = asText(event?.title);
  const buildingWord = asText(event?.building_word) ?? DEFAULT_BUILDING_WORD;
  const name = asText(event?.loading_name) ?? title ?? label ?? 'Card';
  const base = { kind, label, title, name, building_word: buildingWord, fresh_at: null as string | null };

  if (!event) {
    return { ...base, state: 'loading', payload: null, plain_text: null };
  }
  const payload = payloadOf(event);
  const freshAt = freshnessTimeOf(event, payload);
  if (payload === null || payload === undefined) {
    return { ...base, state: 'loading', payload: null, plain_text: plainTextFor(null, event), fresh_at: freshAt };
  }

  if (label === null) {
    const plain = plainTextFor(payload, event);
    return {
      ...base,
      state: plain === null ? 'empty' : 'finished',
      payload,
      plain_text: plain,
      fresh_at: freshAt,
    };
  }

  if (isEmptyPayload(kind, payload, event)) {
    return { ...base, state: 'empty', payload, plain_text: plainTextFor(payload, event), fresh_at: freshAt };
  }
  if (event.state === 'blocked') {
    return { ...base, state: 'failed', payload, plain_text: plainTextFor(payload, event), fresh_at: freshAt };
  }

  const schema = schemaForKind(kind);
  const parsed = schema ? schema.safeParse(payload) : null;
  if (!parsed || !parsed.success) {
    return { ...base, state: 'failed', payload, plain_text: plainTextFor(payload, event), fresh_at: freshAt };
  }

  const nowMs = options.now_ms ?? Date.now();
  const staleAfterMs = options.stale_after_ms ?? DEFAULT_STALE_AFTER_MS;
  const freshMs = freshAt ? Date.parse(freshAt) : Number.NaN;
  const stale = Number.isFinite(freshMs) && nowMs - freshMs > staleAfterMs;
  return {
    ...base,
    state: stale ? 'stale' : 'finished',
    payload: parsed.data,
    plain_text: plainTextFor(parsed.data, event),
    fresh_at: freshAt,
  };
}

// ---------------------------------------------------------------------------
// Words for stored values. Numbers are shown exactly as stored: no
// computing, rounding or shortening (F77-A6).
// ---------------------------------------------------------------------------

export const MEASURE_WORDS: Record<string, string> = {
  visitors: 'Visitors',
  sign_ups: 'Sign-ups',
  sign_up_rate: 'Sign-up rate',
  bookings: 'Bookings',
  attendance: 'Attendance',
  sales: 'Sales',
  cost_per_result: 'Cost per result',
};

export const GROUPING_WORDS: Record<string, string> = {
  funnel: 'By funnel',
  audience: 'By audience',
  page_version: 'By page version',
  source: 'By source',
  ad_network: 'By ad network',
  ad: 'By ad',
  day: 'By day',
};

export function periodWords(period: TileData['request']['period']): string {
  if (period.kind === 'days') return period.days === 1 ? 'Last 1 day' : `Last ${period.days} days`;
  return `${period.start} to ${period.end}`;
}

export function formatTileValue(value: number | 'not counted'): string {
  if (value === 'not counted') return 'not counted';
  return Number.isFinite(value) ? String(value) : 'not counted';
}

// Each ad set once, first stored line kept, its link word for word (F77-A6).
export function dedupeLinks(lines: LinksPayload['lines']): LinksPayload['lines'] {
  const seen = new Set<string>();
  const out: LinksPayload['lines'] = [];
  for (const line of lines) {
    if (seen.has(line.ad_set_id)) continue;
    seen.add(line.ad_set_id);
    out.push(line);
  }
  return out;
}

type ClipboardLike = { writeText: (text: string) => Promise<void> } | null | undefined;

// Copies exactly the stored text. Returns false when the clipboard refused,
// so the card can say so and leave the full stored link on screen.
export async function copyTextExact(text: string, clipboard?: ClipboardLike): Promise<boolean> {
  const clip =
    clipboard !== undefined
      ? clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : null;
  if (!clip || typeof clip.writeText !== 'function') return false;
  try {
    await clip.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Page cards and the stored look result (F77-A7). The look words come only
// from the stored look receipt the host supplies; this file never works a
// result out itself. A page that was not looked at says so and offers no
// publish request.
// ---------------------------------------------------------------------------

export const PAGE_STATE_WORDS: Record<string, string> = {
  draft: 'Draft',
  waiting_on_owner: 'Waiting for yes',
  blocked: 'Blocked',
  ready: 'Ready',
  live: 'Live',
  done: 'Done',
};

export const VERSION_TAG_WORDS: Record<string, string> = {
  original: 'Original',
  test: 'Test',
  waiting_for_yes: 'Waiting for yes',
};

export function pageStateWord(state: string | null | undefined): string | null {
  if (!state) return null;
  return PAGE_STATE_WORDS[state] ?? null;
}

export const pageLookSchema = z.strictObject({
  status: z.enum(['passed', 'failed', 'blocked', 'no_sight', 'third_look_needed', 'refused']),
  round: z.number().int().min(1).max(3),
  failing_lines: z.array(lineSchema),
  automatic_fails: z.array(lineSchema),
});
export type PageLook = z.infer<typeof pageLookSchema>;

export const pageCardDetailSchema = z.strictObject({
  page_ref: idSchema,
  name: lineSchema,
  state: z.enum(['draft', 'waiting_on_owner', 'blocked', 'ready', 'live', 'done']).optional(),
  tag: z.enum(['original', 'test', 'waiting_for_yes']).optional(),
  layout: lineSchema.optional(),
  direction: lineSchema.optional(),
  phone_picture_ref: mediaRefSchema.nullable().optional(),
  desktop_picture_ref: mediaRefSchema.nullable().optional(),
  look: pageLookSchema.nullable().optional(),
  needs_look: z.boolean().optional(),
});
export type PageCardDetail = z.infer<typeof pageCardDetailSchema>;

export function parsePageCardDetail(value: unknown): PageCardDetail | null {
  const parsed = pageCardDetailSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type LookWords = { headline: string; lines: string[]; not_looked_at: boolean };

// The look in the owner's words, from the stored receipt alone: "Look:
// passed", "Look: round 2 of 3", "Look: blocked" with the lines that
// failed, or "not looked at" when there is no receipt or no model could
// see pictures (`no_sight`).
export function lookWords(detail: PageCardDetail | null | undefined): LookWords {
  const look = detail?.look ?? null;
  if (!look || look.status === 'no_sight') {
    return { headline: 'Look: not looked at', lines: [], not_looked_at: true };
  }
  const lines = [...look.failing_lines, ...look.automatic_fails];
  if (look.status === 'passed') return { headline: 'Look: passed', lines, not_looked_at: false };
  if (look.status === 'failed' || look.status === 'third_look_needed') {
    return { headline: `Look: round ${look.round} of 3`, lines, not_looked_at: false };
  }
  return { headline: 'Look: blocked', lines, not_looked_at: false };
}

export function pageEditorHref(runId: string, pageRef: string): string {
  return `/p/${encodeURIComponent(runId)}/${encodeURIComponent(pageRef)}`;
}

export function quizHref(quizId: string): string {
  return `/q/${encodeURIComponent(quizId)}`;
}

// ---------------------------------------------------------------------------
// The audience table (F77-A3): nothing is planned or built from it until
// the owner confirms the set, and the confirmation is one stored message.
// Choosing keep, change or drop sends nothing; confirming sends one message
// through the conversation's own send path, with a stable request key so a
// retry stores the same one message.
// ---------------------------------------------------------------------------

export const AUDIENCE_CHOICES = ['keep', 'change', 'drop'] as const;
export type AudienceChoice = (typeof AUDIENCE_CHOICES)[number];

export type AudienceSelection = { choice: AudienceChoice; changed_name?: string };
export type AudienceSelections = Readonly<Record<number, AudienceSelection>>;

export type AudienceConfirmation = { text: string; request_key: string };

export function audienceRequestKey(eventId: string): string {
  return `audience-confirm:${idSchema.parse(eventId)}`;
}

function audienceName(row: AudienceRow): string {
  return row.tag ? `${row.name} (${row.tag})` : row.name;
}

// Builds the one confirmation message, or null while any row has no choice
// (or a changed row has no replacement name). Nothing is sent by building.
export function buildAudienceConfirmation(
  eventId: string,
  rows: readonly AudienceRow[],
  selections: AudienceSelections,
): AudienceConfirmation | null {
  if (rows.length === 0) return null;
  const requestKey = audienceRequestKey(eventId);
  const keep: string[] = [];
  const change: string[] = [];
  const drop: string[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const selection = selections[index];
    if (!selection) return null;
    const row = rows[index];
    if (selection.choice === 'keep') {
      keep.push(audienceName(row));
    } else if (selection.choice === 'drop') {
      drop.push(audienceName(row));
    } else {
      const changed = selection.changed_name ? oneLine(selection.changed_name) : '';
      if (changed.length < 1 || changed.length > 300) return null;
      change.push(`${audienceName(row)} to ${changed}`);
    }
  }
  const parts = ['Audience set confirmed'];
  if (keep.length > 0) parts.push(`Keep: ${keep.join(', ')}`);
  if (change.length > 0) parts.push(`Change: ${change.join(', ')}`);
  if (drop.length > 0) parts.push(`Drop: ${drop.join(', ')}`);
  return { text: `${parts.join('. ')}.`, request_key: requestKey };
}

export type SendMessageInput = { chat_id: string; text: string; request_key: string };
export type SendMessageFn = (input: SendMessageInput) => Promise<unknown> | unknown;

// Sends the confirmation as one stored message, or sends nothing and
// returns null while the set is unconfirmed.
export async function sendAudienceConfirmation(
  send: SendMessageFn,
  chatId: string,
  eventId: string,
  rows: readonly AudienceRow[],
  selections: AudienceSelections,
): Promise<AudienceConfirmation | null> {
  const confirmation = buildAudienceConfirmation(eventId, rows, selections);
  if (!confirmation) return null;
  await send({ chat_id: chatId, text: confirmation.text, request_key: confirmation.request_key });
  return confirmation;
}

// ---------------------------------------------------------------------------
// The approval card (F77-A4): decided only by the signed-in owner, never
// creating an approval kind phase one does not hold, and a request already
// decided (for example in chat) shows that decision and cannot be decided
// again. The decision itself goes through F107's own path at fold-in; this
// file holds the guard the card draws and calls.
// ---------------------------------------------------------------------------

export const PHASE_ONE_APPROVAL_KINDS = approvalKindSchema.options;

const APPROVAL_KIND_WORDS: Record<string, string> = {
  plan_build: 'Plan',
  paid_asset_budget: 'Paid pictures',
  publish: 'Publish',
  automation_write: 'Automation',
  traffic_routing: 'Traffic routing',
  paid_launch: 'Paid launch',
  report_delivery: 'Report',
};

export function approvalKindWords(kind: string): string {
  return APPROVAL_KIND_WORDS[kind] ?? kind;
}

export type ViewerRole = 'owner' | 'member' | 'support' | 'signed_out';
export type ApprovalDecision = 'approved' | 'changes_requested';

export function canDecideApproval(approval: Approval, viewerRole: string): boolean {
  return viewerRole === 'owner' && approval.status === 'pending';
}

export type ApprovalDecisionRequest = { approval_id: string; decision: ApprovalDecision };

// The guard at the moment of deciding: refuses a non-owner, a request
// already decided, and any kind outside phase one's seven. Returns the one
// decision request the card hands to the decider.
export function decideApprovalRequest(
  approval: Approval,
  decision: ApprovalDecision,
  viewerRole: string,
): ApprovalDecisionRequest {
  if (!(PHASE_ONE_APPROVAL_KINDS as readonly string[]).includes(approval.request.kind)) {
    throw new Error('This approval kind is not one the engine holds.');
  }
  if (viewerRole !== 'owner') {
    throw new Error('Only the signed-in owner can decide this.');
  }
  if (approval.status !== 'pending') {
    throw new Error('This request was already decided. It cannot be decided again.');
  }
  return { approval_id: approval.approval_id, decision };
}

const DECIDED_IN_WORDS: Record<string, string> = {
  chat: 'in chat',
  command_center: 'in Command Center',
  terminal: 'in the terminal',
  app: 'in the app',
};

// The stored decision in words, or null while the request is pending.
export function approvalDecisionWords(approval: Approval): string | null {
  const where = approval.decided_in ? DECIDED_IN_WORDS[approval.decided_in] : null;
  const when = approval.decided_at ? ` at ${approval.decided_at}` : '';
  switch (approval.status) {
    case 'approved':
      return where ? `Approved by the owner ${where}${when}.` : 'Approved by the owner.';
    case 'changes_requested':
      return where ? `Changes requested by the owner ${where}${when}.` : 'Changes requested by the owner.';
    case 'revoked':
      return 'Revoked.';
    case 'superseded':
      return 'Superseded by a newer request.';
    case 'expired':
      return 'Expired.';
    default:
      return null;
  }
}

// Words for the stored design-import "not brought" list (docs/CONTRACT.md
// section 4). The stored `detail` payload already passed the contract
// schema, so every item is one of these six.
export const NOT_BROUGHT_WORDS: Record<string, string> = {
  working_layout: 'A working layout',
  font_files: 'Font files',
  components: 'Components',
  prototype_links: 'Prototype links',
  effects: 'Effects',
  hidden_layers: 'Hidden layers',
};

export function notBroughtWords(items: readonly string[]): string[] {
  return items.map((item) => NOT_BROUGHT_WORDS[item] ?? item);
}

export const HISTORY_BY_WORDS: Record<string, string> = {
  owner_app: 'You in the app',
  owner_chat: 'You in chat',
  agent: 'The agent',
};

export function blockKindWords(kind: string): string {
  return BLOCK_KIND_LABELS[kind as keyof typeof BLOCK_KIND_LABELS] ?? kind;
}
