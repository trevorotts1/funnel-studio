// F77 — result cards (S4). Every card is drawn from one stored card event or
// stored record; an unknown kind is shown as plain text, never dropped and
// never guessed. The app draws: it never writes copy, never guesses a status
// and never shows a number without its source. Approval decisions go through
// F107's host path; an audience answer is one stored owner message.

import { z } from 'zod';
import { blockMapSchema } from './contract/blocks';
import {
  designSchema,
  historyListSchema,
  linksSchema,
  mapSchema,
  pictureCardSchema,
  quizStepsSchema,
  stoppedCardSchema,
  versionsListSchema,
} from './contract/cards';
import { tileDataSchema, tileRequestSchema } from './contract/tiles';
import { approvalKindSchema, approvalSchema } from './contract/cloud';
import { idSchema, lineSchema, mediaRefSchema, TIME_PATTERN } from './contract/common';
import { oneLine } from './chats';

// ---------------------------------------------------------------------------
// The stored card event. The engine's own event shapes arrive with the pinned
// pack (F95); a card event carries its kind, its stored state and its payload.
// ---------------------------------------------------------------------------

export const CARD_EVENT_STATES = ['loading', 'empty', 'stale', 'failed', 'finished'] as const;
export type CardEventState = (typeof CARD_EVENT_STATES)[number];
export const BUILDING_STATES = ['building', 'editing'] as const;
export type BuildingState = (typeof BUILDING_STATES)[number];
export type StoredCardState = CardEventState | BuildingState;

export type StoredCardEvent = {
  event_id: string;
  card_kind: string;
  state?: StoredCardState;
  name?: string;
  text?: string;
  payload?: unknown;
  updated_at?: string;
  reason?: string;
};

export const CARD_STATE_WORDS: Record<StoredCardState, string> = {
  loading: 'Loading',
  building: 'Building',
  editing: 'Editing',
  empty: 'Empty',
  stale: 'Out of date',
  failed: 'Failed',
  finished: 'Finished',
};

// ---------------------------------------------------------------------------
// Card kinds and their stored payload shapes.
// ---------------------------------------------------------------------------

export const CARD_KINDS = [
  'picture',
  'page',
  'quiz',
  'table',
  'audience',
  'audience_plan',
  'ad',
  'report',
  'approval',
  'numbers',
  'tile_data',
  'links',
  'design',
  'stopped',
  'block_map',
  'history_list',
  'versions_list',
  'map',
  'tile_request',
  'quiz_steps',
] as const;

export type CardKind = (typeof CARD_KINDS)[number];

export function isKnownCardKind(kind: string): kind is CardKind {
  return (CARD_KINDS as readonly string[]).includes(kind);
}

export const CARD_KIND_WORDS: Record<CardKind, string> = {
  picture: 'Picture',
  page: 'Page',
  quiz: 'Quiz',
  table: 'Table',
  audience: 'Audience set',
  audience_plan: 'Audience set',
  ad: 'Ads',
  report: 'Report',
  approval: 'Approval',
  numbers: 'Numbers',
  tile_data: 'Numbers',
  links: 'Links',
  design: 'Design',
  stopped: 'Stopped',
  block_map: 'Block map',
  history_list: 'History',
  versions_list: 'Versions',
  map: 'Map',
  tile_request: 'Tile request',
  quiz_steps: 'Quiz steps',
};

export const CARD_EMPTY_WORDS: Record<CardKind, string> = {
  picture: 'No picture yet.',
  page: 'No page yet.',
  quiz: 'No quiz yet.',
  table: 'No table rows yet.',
  audience: 'No audiences in this set.',
  audience_plan: 'No audiences in this set.',
  ad: 'No ads yet.',
  report: 'No report yet.',
  approval: 'No approval request.',
  numbers: 'No numbers yet.',
  tile_data: 'No numbers yet.',
  links: 'No links yet.',
  design: 'No design frame yet.',
  stopped: 'Nothing stopped.',
  block_map: 'No blocks yet.',
  history_list: 'No revisions yet.',
  versions_list: 'No versions yet.',
  map: 'No boxes in this map.',
  tile_request: 'No tile request.',
  quiz_steps: 'No quiz steps yet.',
};

export function cardKindWord(kind: string): string {
  return isKnownCardKind(kind) ? CARD_KIND_WORDS[kind] : kind || 'Card';
}

export function emptyWords(kind: string): string {
  return isKnownCardKind(kind) ? CARD_EMPTY_WORDS[kind] : 'Nothing here yet.';
}

export const PAGE_STATES = ['building', 'editing', 'draft', 'waiting_for_yes', 'live'] as const;
export type PageState = (typeof PAGE_STATES)[number];

export const PAGE_STATE_WORDS: Record<PageState, string> = {
  building: 'Building',
  editing: 'Editing',
  draft: 'Draft',
  waiting_for_yes: 'Waiting for yes',
  live: 'Live',
};

export function pageStateWord(state: string): string {
  return (PAGE_STATE_WORDS as Record<string, string>)[state] ?? state;
}

// The stored look result of a page (F77-A7). The engine stores it; this piece
// only reads it in words and never works a result out itself.
export const lookReceiptSchema = z.object({
  look: z.string().min(1).max(120),
  look_lines: z.array(lineSchema).optional(),
});
export type LookReceipt = z.infer<typeof lookReceiptSchema>;

// The engine's stored look receipt, as the page card shows it.
export function lookOf(value: unknown): LookReceipt | null {
  if (value === null || typeof value !== 'object') return null;
  const { status, round, failing_lines, automatic_fails } = value as Record<string, unknown>;
  if (typeof status !== 'string') return null;
  const look_lines = [failing_lines, automatic_fails]
    .flatMap((list): unknown[] => (Array.isArray(list) ? list : []))
    .filter((line): line is string => typeof line === 'string')
    .map((line) => oneLine(line).slice(0, 300))
    .filter((line) => line.length > 0);
  if (status === 'failed' || status === 'third_look_needed') return { look: `round ${round ?? 1} of 3`, look_lines };
  if (status === 'blocked') return { look: 'blocked', look_lines };
  return { look: status === 'passed' ? 'passed' : 'not looked at' };
}

export function isLookedAt(receipt: LookReceipt | null | undefined): boolean {
  if (!receipt) return false;
  const look = receipt.look.trim().toLowerCase();
  return look === 'passed' || look === 'blocked' || /^round \d+ of \d+$/.test(look);
}

export function lookWords(receipt: LookReceipt | null | undefined): string {
  if (!receipt) return 'Look: not looked at';
  const stored = oneLine(receipt.look);
  const look = stored.toLowerCase();
  if (look === 'passed') return 'Look: passed';
  if (look === 'blocked') return 'Look: blocked';
  if (look === 'not looked at' || look === 'not_looked_at' || look === 'no_sight') return 'Look: not looked at';
  if (/^round \d+ of \d+$/.test(look)) return `Look: ${look}`;
  return `Look: ${stored || 'not looked at'}`;
}

export function lookLines(receipt: LookReceipt | null | undefined): string[] {
  return receipt?.look_lines ?? [];
}

const pageLookFields = {
  state: z.enum(PAGE_STATES),
  layout_name: lineSchema.nullable().optional(),
  art_direction: lineSchema.nullable().optional(),
  picture_ref: mediaRefSchema.nullable().optional(),
  narrow_picture_ref: mediaRefSchema.nullable().optional(),
  wide_picture_ref: mediaRefSchema.nullable().optional(),
  look: lookReceiptSchema.nullable().optional(),
};

export const pageCardPayloadSchema = z.object({
  page_id: idSchema,
  page_name: lineSchema,
  campaign_run_id: idSchema.optional(),
  ...pageLookFields,
});
export type PageCardPayload = z.infer<typeof pageCardPayloadSchema>;

export const quizCardPayloadSchema = z.object({
  quiz_id: idSchema,
  quiz_name: lineSchema,
  ...pageLookFields,
});
export type QuizCardPayload = z.infer<typeof quizCardPayloadSchema>;

export const audienceRowSchema = z.object({
  row_key: idSchema,
  audience_name: lineSchema,
  reason: lineSchema.optional(),
});
export const audienceCardPayloadSchema = z.object({
  rows: z.array(audienceRowSchema),
  confirmed: z.boolean().optional(),
});
export type AudienceCardPayload = z.infer<typeof audienceCardPayloadSchema>;

// The engine's own audience card (card_event.json, card_kind audience_plan), read as the same table.
export const audiencePlanPayloadSchema = z
  .object({
    audiences: z.array(z.object({ name: lineSchema, tag: idSchema.optional(), reason: lineSchema })),
    confirmed: z.boolean().optional(),
  })
  .transform(({ audiences, confirmed }): AudienceCardPayload => ({
    rows: audiences.map(({ name, tag, reason }, index) => ({
      row_key: tag ?? `audience_${index + 1}`,
      audience_name: name,
      reason,
    })),
    confirmed,
  }));

// The engine's ad card: the stored words of the ads.
export const adCardPayloadSchema = z.object({
  text: z.string().min(1).optional(),
  lines: z.array(lineSchema).optional(),
});
export type AdCardPayload = z.infer<typeof adCardPayloadSchema>;

export const tableCardPayloadSchema = z.object({
  caption: lineSchema.optional(),
  columns: z.array(z.string().max(300)).min(1),
  rows: z.array(z.array(z.string().max(2000))),
});
export type TableCardPayload = z.infer<typeof tableCardPayloadSchema>;

export const reportCardPayloadSchema = z.object({
  title: lineSchema,
  summary: lineSchema.nullable().optional(),
  lines: z.array(lineSchema).optional(),
});
export type ReportCardPayload = z.infer<typeof reportCardPayloadSchema>;

export type PicturePayload = z.infer<typeof pictureCardSchema>;
export type StoppedPayload = z.infer<typeof stoppedCardSchema>;
export type HistoryListPayload = z.infer<typeof historyListSchema>;
export type VersionsListPayload = z.infer<typeof versionsListSchema>;
export type MapPayload = z.infer<typeof mapSchema>;
export type LinksPayload = z.infer<typeof linksSchema>;
export type QuizStepsPayload = z.infer<typeof quizStepsSchema>;
export type DesignPayload = z.infer<typeof designSchema>;
export type BlockMapPayload = z.infer<typeof blockMapSchema>;
export type TileRequestPayload = z.infer<typeof tileRequestSchema>;
export type { TileData } from './contract/tiles';

export const CARD_PAYLOAD_SCHEMAS: Record<CardKind, z.ZodType> = {
  picture: pictureCardSchema,
  page: pageCardPayloadSchema,
  quiz: quizCardPayloadSchema,
  table: tableCardPayloadSchema,
  audience: audienceCardPayloadSchema,
  audience_plan: audiencePlanPayloadSchema,
  ad: adCardPayloadSchema,
  report: reportCardPayloadSchema,
  approval: approvalSchema,
  numbers: tileDataSchema,
  tile_data: tileDataSchema,
  links: linksSchema,
  design: designSchema,
  stopped: stoppedCardSchema,
  block_map: blockMapSchema,
  history_list: historyListSchema,
  versions_list: versionsListSchema,
  map: mapSchema,
  tile_request: tileRequestSchema,
  quiz_steps: quizStepsSchema,
};

// ---------------------------------------------------------------------------
// Classification. A card event's own stored state is used; nothing outside the
// event is consulted and an unknown kind is never guessed into another shape.
// ---------------------------------------------------------------------------

function storedStateOf(event: StoredCardEvent): StoredCardState {
  const state = event.state;
  if (typeof state !== 'string') return 'finished';
  if ((CARD_EVENT_STATES as readonly string[]).includes(state)) return state as CardEventState;
  if ((BUILDING_STATES as readonly string[]).includes(state)) return state as BuildingState;
  return 'finished';
}

function storedTextParts(value: unknown): string[] {
  if (typeof value === 'string') return value.trim().length > 0 ? [value] : [];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: string[] = [];
    for (const key of ['text', 'title', 'lines', 'words']) {
      const field = record[key];
      if (typeof field === 'string' && field.trim().length > 0) out.push(field);
      else if (Array.isArray(field)) {
        for (const item of field) {
          if (typeof item === 'string' && item.trim().length > 0) out.push(item);
        }
      }
    }
    return out;
  }
  return [];
}

// The plain words of a stored event, word for word. A structured payload with
// no text, lines or title is rendered as its stored JSON so nothing is dropped.
export function plainTextFor(event: StoredCardEvent): string {
  if (typeof event.text === 'string' && event.text.trim().length > 0) return event.text;
  if (event.payload !== undefined && event.payload !== null) {
    const parts = storedTextParts(event.payload);
    if (parts.length > 0) return parts.join('\n');
    try {
      const json = JSON.stringify(event.payload);
      if (typeof json === 'string' && json.length > 0) return json;
    } catch {
      return String(event.payload);
    }
  }
  if (typeof event.name === 'string' && event.name.trim().length > 0) return event.name;
  return `Card kind ${event.card_kind || 'unknown'}`;
}

export type CardClassification = {
  kind: string;
  known: boolean;
  cardKind: CardKind | null;
  state: CardEventState;
  stateWord: string;
  building: boolean;
  name: string;
  payload: unknown;
  invalidPayload: boolean;
  plainText: string;
  updatedAt: string | null;
  reason: string | null;
};

function storedName(event: StoredCardEvent, payload: unknown): string {
  if (typeof event.name === 'string' && event.name.trim().length > 0) return event.name;
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of ['page_name', 'quiz_name', 'title', 'caption']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) return value;
    }
    for (const key of ['page_id', 'quiz_id', 'media_ref', 'frame_id']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return '';
}

export function classifyCard(event: StoredCardEvent): CardClassification {
  const kind = typeof event.card_kind === 'string' ? event.card_kind : '';
  const known = isKnownCardKind(kind);
  const cardKind = known ? kind : null;
  const rawState = storedStateOf(event);
  let state: CardEventState = (CARD_EVENT_STATES as readonly string[]).includes(rawState)
    ? (rawState as CardEventState)
    : 'loading';
  let building = rawState === 'loading' || rawState === 'building' || rawState === 'editing';
  let payload: unknown = undefined;
  let invalidPayload = false;

  if (cardKind) {
    const parsed = CARD_PAYLOAD_SCHEMAS[cardKind].safeParse(event.payload);
    if (parsed.success) payload = parsed.data;
    else if (event.payload !== undefined && event.payload !== null) invalidPayload = true;
  } else if (event.payload !== undefined) {
    payload = event.payload;
  }

  let stateWord = CARD_STATE_WORDS[rawState];
  if (cardKind === 'page' || cardKind === 'quiz') {
    const pageState = payload && typeof payload === 'object' ? (payload as { state?: string }).state : undefined;
    if (pageState === 'building' || pageState === 'editing') {
      if (state === 'finished' || state === 'loading' || building) {
        state = 'loading';
        building = true;
        stateWord = PAGE_STATE_WORDS[pageState];
      }
    }
  }

  let name = storedName(event, payload);
  if (!name) name = known && cardKind ? CARD_KIND_WORDS[cardKind] : `Card ${kind || 'unknown'}`;

  return {
    kind,
    known,
    cardKind,
    state,
    stateWord,
    building,
    name,
    payload,
    invalidPayload,
    plainText: plainTextFor(event),
    updatedAt: typeof event.updated_at === 'string' && event.updated_at.length > 0 ? event.updated_at : null,
    reason: typeof event.reason === 'string' && event.reason.trim().length > 0 ? event.reason : null,
  };
}

export function payloadOf(event: StoredCardEvent): unknown {
  const info = classifyCard(event);
  if (info.cardKind && info.payload !== undefined) return info.payload;
  return event.payload;
}

// Stored UTC times in words: US Eastern, 12-hour, whatever the machine's own zone.
const EASTERN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});

export function timeWords(value: string | null | undefined): string {
  if (!value) return 'time not stored';
  if (!TIME_PATTERN.test(value) || Number.isNaN(Date.parse(value))) return `stored time ${oneLine(value)}`;
  const at = Object.fromEntries(EASTERN.formatToParts(new Date(value)).map((part) => [part.type, part.value]));
  return `${at.month} ${at.day}, ${at.year} at ${at.hour}:${at.minute} ${at.dayPeriod} Eastern`;
}

export function staleWords(updatedAt: string | null | undefined): string {
  if (updatedAt) return `Out of date. Last updated ${timeWords(updatedAt)}.`;
  return 'Out of date. Last updated time was not stored.';
}

// ---------------------------------------------------------------------------
// Page and quiz cards: the stored record in words, the stored pictures and the
// stored look result. Open leads to the app's own signed-in routes only.
// ---------------------------------------------------------------------------

export type PageCardView = {
  kind: 'page' | 'quiz';
  id: string;
  name: string;
  state: PageState;
  campaign_run_id: string | null;
  layout_name: string | null;
  art_direction: string | null;
  picture_ref: string | null;
  narrow_picture_ref: string | null;
  wide_picture_ref: string | null;
  look: LookReceipt | null;
};

export function toPageCardView(
  kind: 'page' | 'quiz',
  payload: PageCardPayload | QuizCardPayload,
): PageCardView {
  const common = {
    state: payload.state,
    layout_name: payload.layout_name ?? null,
    art_direction: payload.art_direction ?? null,
    picture_ref: payload.picture_ref ?? null,
    narrow_picture_ref: payload.narrow_picture_ref ?? null,
    wide_picture_ref: payload.wide_picture_ref ?? null,
    look: payload.look ?? null,
  };
  if (kind === 'quiz') {
    const quiz = payload as QuizCardPayload;
    return { kind, id: quiz.quiz_id, name: quiz.quiz_name, campaign_run_id: null, ...common };
  }
  const page = payload as PageCardPayload;
  return {
    kind,
    id: page.page_id,
    name: page.page_name,
    campaign_run_id: page.campaign_run_id ?? null,
    ...common,
  };
}

export function pageOpenHref(view: PageCardView): string {
  if (view.kind === 'quiz') return `/q/${encodeURIComponent(view.id)}`;
  // shortcut: the campaign segment comes from the stored campaign_run_id or the
  // page id's stored prefix until F80/F90 hand their page record in; upgrade
  // when their stored page record names the campaign itself.
  const colon = view.id.indexOf(':');
  const campaign = view.campaign_run_id ?? (colon > 0 ? view.id.slice(0, colon) : view.id);
  return `/p/${encodeURIComponent(campaign)}/${encodeURIComponent(view.id)}`;
}

export type FileHref = (mediaRef: string) => string;

// shortcut: private files are served by F108's session-guarded route; this
// default matches its address and callers may pass their own fileHref.
export function defaultFileHref(mediaRef: string): string {
  return `/api/files/${encodeURIComponent(mediaRef)}`;
}

// ---------------------------------------------------------------------------
// Numbers (F71's tile data) and links (F70's links card): stored values only.
// ---------------------------------------------------------------------------

export function formatTileValue(value: number | string): string {
  if (value === 'not counted') return 'not counted';
  return String(value);
}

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
  funnel: 'Funnel',
  audience: 'Audience',
  page_version: 'Page version',
  source: 'Source',
  ad_network: 'Ad network',
  ad: 'Ad',
  day: 'Day',
};

export type PeriodLike = { kind: 'days'; days: number } | { kind: 'range'; start: string; end: string };

export function periodWords(period: PeriodLike): string {
  if (period.kind === 'days') return period.days === 1 ? 'Last 1 day' : `Last ${period.days} days`;
  return `${period.start} to ${period.end}`;
}

export function dedupeLinks<T extends { ad_set_id: string }>(lines: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const line of lines) {
    if (seen.has(line.ad_set_id)) continue;
    seen.add(line.ad_set_id);
    out.push(line);
  }
  return out;
}

export type ClipboardWriter = (text: string) => Promise<void>;

async function defaultClipboardWriter(text: string): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    throw new Error('clipboard unavailable');
  }
  await navigator.clipboard.writeText(text);
}

// Hands the clipboard the stored text byte for byte; true when the browser
// took it, false when it refused or is missing.
export async function copyTextExact(text: string, write?: ClipboardWriter): Promise<boolean> {
  try {
    await (write ?? defaultClipboardWriter)(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The audience set (F61): keep, change or drop every row, then one stored
// owner message with a stable request key.
// ---------------------------------------------------------------------------

export type AudienceChoice = 'keep' | 'change' | 'drop';
export type AudienceDecision = { choice: AudienceChoice | null; replacement: string };
export type AudienceDecisions = Record<string, AudienceDecision>;
export type AudienceConfirmation = { request_key: string; text: string };
export type MessageSender = (message: { text: string; request_key: string }) => Promise<void>;

export const AUDIENCE_CHOICE_WORDS: Record<AudienceChoice, string> = {
  keep: 'Keep',
  change: 'Change',
  drop: 'Drop',
};

const AUDIENCE_CONFIRM_PREFIX = 'audience-confirm:';

export function audienceConfirmationKey(eventId: string): string {
  return `${AUDIENCE_CONFIRM_PREFIX}${eventId}`;
}

// The audience cards the owner's stored messages have already confirmed.
export function confirmedAudienceEventIds(messages: readonly { request_key: string | null }[]): string[] {
  return messages.flatMap(({ request_key }) =>
    request_key?.startsWith(AUDIENCE_CONFIRM_PREFIX) ? [request_key.slice(AUDIENCE_CONFIRM_PREFIX.length)] : [],
  );
}

export function buildAudienceConfirmation(
  event: Pick<StoredCardEvent, 'event_id'>,
  payload: AudienceCardPayload,
  decisions: AudienceDecisions,
): AudienceConfirmation | null {
  if (payload.rows.length === 0) return null;
  const keep: string[] = [];
  const change: string[] = [];
  const drop: string[] = [];
  for (const row of payload.rows) {
    const decision = decisions[row.row_key];
    if (!decision || decision.choice === null) return null;
    if (decision.choice === 'keep') keep.push(row.audience_name);
    else if (decision.choice === 'drop') drop.push(row.audience_name);
    else {
      const replacement = oneLine(decision.replacement ?? '');
      if (replacement.length === 0) return null;
      change.push(`${row.audience_name} to ${replacement}`);
    }
  }
  const parts: string[] = [];
  if (keep.length > 0) parts.push(`Keep ${keep.join(', ')}`);
  if (change.length > 0) parts.push(`Change ${change.join(', ')}`);
  if (drop.length > 0) parts.push(`Drop ${drop.join(', ')}`);
  return {
    request_key: audienceConfirmationKey(event.event_id),
    text: `Confirm the audience set: ${parts.join('. ')}.`,
  };
}

export type AudienceSendResult = { sent: boolean; confirmation: AudienceConfirmation | null };

// Sends nothing while the set is incomplete; once complete it sends exactly one
// owner message carrying the stable request key for retries.
export async function sendAudienceConfirmation(
  event: Pick<StoredCardEvent, 'event_id'>,
  payload: AudienceCardPayload,
  decisions: AudienceDecisions,
  send: MessageSender,
): Promise<AudienceSendResult> {
  const confirmation = buildAudienceConfirmation(event, payload, decisions);
  if (!confirmation) return { sent: false, confirmation: null };
  await send({ text: confirmation.text, request_key: confirmation.request_key });
  return { sent: true, confirmation };
}

// ---------------------------------------------------------------------------
// Approvals (F107): only the signed-in owner decides, only the seven kinds
// phase one holds, and a decided request is shown as decided and never again.
// ---------------------------------------------------------------------------

export type ApprovalKind = z.infer<typeof approvalKindSchema>;
export type ApprovalRecord = z.infer<typeof approvalSchema>;
export type ApprovalDecision = 'approved' | 'changes_requested';
export type ApprovalViewer = { id: string; role: 'owner' | 'member' | 'support' };
export type ApprovalDecider = (request: {
  approval_id: string;
  decision: ApprovalDecision;
  owner_id: string;
}) => Promise<ApprovalRecord>;

export const PHASE_ONE_APPROVAL_KINDS: readonly ApprovalKind[] = approvalKindSchema.options;

export function isValidApprovalKind(kind: string): kind is ApprovalKind {
  return (PHASE_ONE_APPROVAL_KINDS as readonly string[]).includes(kind);
}

export const APPROVAL_KIND_WORDS: Record<ApprovalKind, string> = {
  plan_build: 'Go ahead with this plan',
  paid_asset_budget: 'Spend money on pictures or other material',
  publish: 'Make it live',
  automation_write: 'Write in your Convert & Flow account',
  traffic_routing: 'Change which visitors see which page',
  paid_launch: 'Spend money on ads',
  report_delivery: 'Send a report',
};

// The engine's own words for the work a yes can cover (its contracts/actions.json), and pages.plan, for which it has none.
const APPROVAL_ACTION_WORDS: Record<string, string> = {
  'page.build': 'Build one landing page',
  'page.build_version_b': 'Build version B of a page as one named idea',
  'page.install': 'Put a page into Convert & Flow without publishing it',
  'page.publish': 'Make a page live',
  'page.put_back': "Put an earlier version's code back on the page, block by block",
  'page.restore': 'Put the last good page back live, and prove it',
  'pages.plan': 'Build one main page, and a page in two versions for every group of people',
  'page_set.build': 'Build a funnel of several steps',
  'full_funnel.start': 'Start a whole funnel as one order of work',
  'convert_flow.split_step': "Start or finish Convert & Flow's own split",
  'split.start': "Start the split between a page's two versions",
  'split.finish': 'Stop the split and keep one version',
  'records.write': 'Write one record in Convert & Flow',
  'form.prerequisites': 'Settle the fields and tags a form needs',
  'follow_up.draft': 'Build the follow-up as a draft that is switched off',
  'follow_up.turn_on': 'Switch the follow-up on',
  'follow_up.restore': 'Put an earlier follow-up back',
  'picture.make': 'Order one picture; the cost is held once',
  'ads.launch': 'Launch the approved ads',
  'report.send': 'Send a report to the approved recipient',
};

function plainName(name: string): string {
  const words = name.replace(/[._]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function approvalActionWords(approval: ApprovalRecord): string {
  return APPROVAL_ACTION_WORDS[approval.request.action] ?? plainName(approval.request.action);
}

// What the yes covers. The campaign's own id is left off a page's name; the card keeps the exact record too.
export function approvalTargetWords(approval: ApprovalRecord): string {
  const { kind, id, revision } = approval.request.object;
  const name = id.startsWith(`${approval.run_id}:`) ? id.slice(approval.run_id.length + 1) : id;
  const what =
    kind === 'campaign' && id === approval.run_id
      ? 'This campaign'
      : `${plainName(kind)} ${name.replace(/:([AB])$/, ', version $1')}`;
  return revision === undefined ? what : `${what}, revision ${revision}`;
}

export function moneyWords(amount: { amount_minor: number; currency: string }): string {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: amount.currency });
  return `${format.format(amount.amount_minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2))} ${amount.currency}`;
}

export const APPROVAL_STATUS_WORDS: Record<string, string> = {
  pending: 'Waiting for your decision',
  approved: 'Approved',
  changes_requested: 'Changes requested',
  revoked: 'Revoked',
  superseded: 'Superseded',
  expired: 'Expired',
};

export const DECIDED_IN_WORDS: Record<string, string> = {
  chat: 'in chat',
  command_center: 'in Command Center',
  terminal: 'in the terminal',
  app: 'in the app',
};

export function approvalDecisionWords(approval: ApprovalRecord): string {
  const status = APPROVAL_STATUS_WORDS[approval.status] ?? approval.status;
  if (!approval.decided_by || !approval.decided_at || !approval.decided_in) {
    return approval.status === 'pending' && isValidApprovalKind(approval.request.kind)
      ? 'Waiting for your decision'
      : status;
  }
  const place = DECIDED_IN_WORDS[approval.decided_in] ?? `in ${approval.decided_in}`;
  return `${status} by the owner ${place} on ${timeWords(approval.decided_at)}`;
}

export function approvalCanBeDecided(
  approval: ApprovalRecord,
  viewer: ApprovalViewer | null | undefined,
): boolean {
  return approval.status === 'pending' && isValidApprovalKind(approval.request.kind) && viewer?.role === 'owner';
}

export async function decideApprovalRequest(
  approval: ApprovalRecord,
  viewer: ApprovalViewer | null | undefined,
  decision: ApprovalDecision,
  decide?: ApprovalDecider,
): Promise<ApprovalRecord> {
  const kind = approval && typeof approval === 'object' && approval.request ? approval.request.kind : undefined;
  if (typeof kind !== 'string' || !isValidApprovalKind(kind)) {
    throw new Error('This request is not one of the seven approval kinds phase one holds.');
  }
  const record = approvalSchema.parse(approval);
  if (!viewer || viewer.role !== 'owner' || typeof viewer.id !== 'string' || viewer.id.length === 0) {
    throw new Error('Only the signed-in owner can decide this request.');
  }
  if (record.status !== 'pending') {
    throw new Error('This request was already decided and cannot be decided again.');
  }
  if (!decide) throw new Error('No approval decision path is connected.');
  const updated = await decide({ approval_id: record.approval_id, decision, owner_id: viewer.id });
  const checked = approvalSchema.parse(updated);
  if (checked.approval_id !== record.approval_id || checked.status !== decision) {
    throw new Error('The decision could not be confirmed.');
  }
  return checked;
}

// ---------------------------------------------------------------------------
// Our words for stored values of the other cards.
// ---------------------------------------------------------------------------

export const HISTORY_BY_WORDS: Record<string, string> = {
  owner_app: 'Owner in the app',
  owner_chat: 'Owner in chat',
  agent: 'Agent',
};

export const VERSION_TAG_WORDS: Record<string, string> = {
  original: 'Original',
  test: 'Test',
  waiting_for_yes: 'Waiting for yes',
};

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
