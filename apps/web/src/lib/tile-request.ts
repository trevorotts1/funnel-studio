// F89 — dashboard tile made by asking (S8, the Add tile window).
//
// A sentence becomes a tile only through a tile request the engine has checked:
// F71's `tile.request` accepts it against the fixed catalogue and `tile.data`
// returns the real numbers. Picking from the catalogue builds the same request
// with no model call. Nothing here computes, rounds or stores a number: the
// preview shows F71's values exactly, and adding returns the tile to the
// Results screen, which saves it only on its own Save.

import type { z } from 'zod';
import { canonicalJson, dateSchema, periodSchema } from './contract/common';
import {
  groupingSchema,
  measureSchema,
  tileDataSchema,
  tileFiltersSchema,
  tileQuerySchema,
  tileRequestSchema,
} from './contract/tiles';

export type Measure = z.infer<typeof measureSchema>;
export type Grouping = z.infer<typeof groupingSchema>;
export type TileFilters = z.infer<typeof tileFiltersSchema>;
export type TileQuery = z.infer<typeof tileQuerySchema>;
export type TileRequest = z.infer<typeof tileRequestSchema>;
export type TileData = z.infer<typeof tileDataSchema>;
export type TilePeriod = z.infer<typeof periodSchema>;
export type TileValue = TileData['rows'][number]['value'];

export const MEASURES: readonly Measure[] = measureSchema.options;
export const GROUPINGS: readonly Grouping[] = groupingSchema.options;
export const FILTER_KEYS = ['campaign_id', 'source', 'ad_network'] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
export const PERIOD_DAYS = [1, 7, 30] as const;

export const MEASURE_LABELS: Record<Measure, string> = {
  visitors: 'Visitors',
  sign_ups: 'Sign-ups',
  sign_up_rate: 'Sign-up rate',
  bookings: 'Bookings',
  attendance: 'Attendance',
  sales: 'Sales',
  cost_per_result: 'Cost per result',
};

export const GROUPING_LABELS: Record<Grouping, string> = {
  funnel: 'by funnel',
  audience: 'by audience',
  page_version: 'by page version',
  source: 'by source',
  ad_network: 'by ad network',
  ad: 'by ad',
  day: 'by day',
};

export const FILTER_LABELS: Record<FilterKey, string> = {
  campaign_id: 'campaign',
  source: 'source',
  ad_network: 'ad network',
};

export const PERIOD_WORDS = '1, 7 or 30 days, or two dates YYYY-MM-DD';

export type AvailableCatalogue = {
  measures: string[];
  groupings: string[];
  filters: string[];
  periods: string;
};

export function defaultFilters(): TileFilters {
  return { campaign_id: null, source: null, ad_network: null };
}

export function catalogueAvailable(): AvailableCatalogue {
  return {
    measures: [...MEASURES],
    groupings: [...GROUPINGS],
    filters: [...FILTER_KEYS],
    periods: PERIOD_WORDS,
  };
}

export const AVAILABLE_CATALOGUE: AvailableCatalogue = catalogueAvailable();

export const ADD_TILE_WINDOW_TITLE = 'Add tile';
export const CATALOGUE_TAB_LABEL = 'Pick from the catalogue';
export const WORDS_TAB_LABEL = 'Say it in words';
export const CHECK_AND_PREVIEW_LABEL = 'Check and preview';
export const ASK_AGENT_LABEL = 'Ask the agent';
export const ADD_TILE_LABEL = 'Add';
export const CANCEL_LABEL = 'Cancel';
export const NOTHING_ADDED_LINE = 'Nothing was added.';
export const AVAILABLE_HEADING = 'What you can ask for instead:';
export const WAITING_FOR_AGENT_LINE =
  'Sent to your agent. The checked tile request will show here when it comes back.';
export const NOT_CONNECTED_ENGINE =
  'The engine is not connected, so the tile request cannot be checked.';
export const NOT_CONNECTED_WORDS =
  'The docked conversation is not connected yet, so your words could not be sent.';

// The engine command seam: { name, input } is F64's app-command shape. The
// host (F88/F93) wires it to the pinned engine's dispatcher (F95); tests and
// stand-ins pass their own runner. F71's answers carry state "done" or
// "refused"; a refusal lists what is available.
export type TileEngineCommand = { name: string; input: unknown };
export type TileCommandRunner = (command: TileEngineCommand) => Promise<unknown> | unknown;

export type SendWordsInput = {
  text: string;
  words: string;
  dashboard_name: string;
  chat_id: string | null;
};
export type SendWords = (input: SendWordsInput) => Promise<unknown> | unknown;

export type AddedTile = {
  title: string;
  request: TileRequest;
  data: TileData;
};

export type AddTileRefusal = {
  message: string;
  available: AvailableCatalogue;
};

export type CatalogueDraft = {
  title: string;
  measure: Measure;
  grouping: Grouping;
  period: TilePeriod;
  filters: TileFilters;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function firstIssue(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): string {
  const issue = error.issues[0];
  if (!issue) return 'the request is not one the catalogue offers';
  const where = issue.path.map(String).join('.');
  return where ? `${where}: ${issue.message}` : issue.message;
}

export function normalizeFilters(input?: Partial<TileFilters> | null): TileFilters {
  const record = isObject(input) ? input : {};
  return {
    campaign_id: typeof record.campaign_id === 'string' ? record.campaign_id : null,
    source: typeof record.source === 'string' ? record.source : null,
    ad_network: typeof record.ad_network === 'string' ? record.ad_network : null,
  };
}

export function normalizeAvailable(value: unknown): AvailableCatalogue | null {
  if (!isObject(value)) return null;
  const strings = (item: unknown): string[] | null =>
    Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === 'string') : null;
  const measures = strings(value.measures);
  const groupings = strings(value.groupings);
  const filters = strings(value.filters);
  const periods = typeof value.periods === 'string' && value.periods.length > 0 ? value.periods : null;
  if (!measures && !groupings && !filters && !periods) return null;
  const base = catalogueAvailable();
  return {
    measures: measures && measures.length > 0 ? measures : base.measures,
    groupings: groupings && groupings.length > 0 ? groupings : base.groupings,
    filters: filters && filters.length > 0 ? filters : base.filters,
    periods: periods ?? base.periods,
  };
}

export function availableLines(available: AvailableCatalogue = AVAILABLE_CATALOGUE): string[] {
  const measures = available.measures.map((key) => MEASURE_LABELS[key as Measure] ?? key);
  const groupings = available.groupings.map((key) => GROUPING_LABELS[key as Grouping] ?? key);
  const filters = available.filters.map((key) => FILTER_LABELS[key as FilterKey] ?? key);
  return [
    `Measures: ${measures.length > 0 ? measures.join(', ') : 'none'}`,
    `Groupings: ${groupings.length > 0 ? groupings.join(', ') : 'none'}`,
    `Filters: ${filters.length > 0 ? filters.join(', ') : 'none'}`,
    `Periods: ${available.periods}`,
  ];
}

export function makeRefusal(message: string, available?: AvailableCatalogue | null): AddTileRefusal {
  return { message, available: available ?? catalogueAvailable() };
}

// ---------------------------------------------------------------------------
// Plain words and the tile request from the catalogue.
// ---------------------------------------------------------------------------

export function defaultTitle(measure: Measure, grouping: Grouping): string {
  const measureText = MEASURE_LABELS[measure] ?? String(measure);
  const groupingText = GROUPING_LABELS[grouping] ?? String(grouping);
  return `${measureText} ${groupingText}`.trim();
}

export function periodLabel(period: TilePeriod): string {
  if (!period || typeof period !== 'object') return 'Period not set';
  if (period.kind === 'days') {
    return `Last ${period.days} ${period.days === 1 ? 'day' : 'days'}`;
  }
  if (period.start && period.end) return `${period.start} to ${period.end}`;
  return 'Two dates';
}

export function filtersLabel(filters: TileFilters): string {
  const parts = [
    filters.campaign_id ? `Campaign ${filters.campaign_id}` : 'All campaigns',
    filters.source ? `Source ${filters.source}` : 'all sources',
    filters.ad_network ? `Ad network ${filters.ad_network}` : 'all ad networks',
  ];
  return parts.join(', ');
}

// The measure and grouping in plain words, e.g. "Sign-ups by audience".
export function describeTileRequest(request: TileRequest): string {
  return defaultTitle(request.measure, request.grouping);
}

// The tile's value exactly as F71 returned it: a number is never rounded and
// "not counted" stays the engine's own words.
export function tileValueText(value: TileValue | null | undefined): string {
  if (value === null || value === undefined) return 'No comparison';
  if (value === 'not counted') return 'not counted';
  return String(value);
}

export type PeriodOption = { value: string; label: string };

export const PERIOD_OPTIONS: readonly PeriodOption[] = [
  { value: 'days-1', label: '1 day' },
  { value: 'days-7', label: '7 days' },
  { value: 'days-30', label: '30 days' },
  { value: 'range', label: 'Two dates' },
];

export function periodSelectValue(period: TilePeriod): string {
  if (period && period.kind === 'days') return `days-${period.days}`;
  return 'range';
}

export function periodFromSelectValue(value: string): TilePeriod {
  if (value === 'range') return { kind: 'range', start: '', end: '' };
  if (value === 'days-1') return { kind: 'days', days: 1 };
  if (value === 'days-30') return { kind: 'days', days: 30 };
  return { kind: 'days', days: 7 };
}

export const MEASURE_OPTIONS: readonly { value: Measure; label: string }[] = MEASURES.map((value) => ({
  value,
  label: MEASURE_LABELS[value],
}));

export const GROUPING_OPTIONS: readonly { value: Grouping; label: string }[] = GROUPINGS.map((value) => ({
  value,
  label: GROUPING_LABELS[value],
}));

export function defaultCatalogueDraft(filters?: Partial<TileFilters> | null): CatalogueDraft {
  return {
    title: '',
    measure: 'visitors',
    grouping: 'funnel',
    period: { kind: 'days', days: 7 },
    filters: normalizeFilters(filters),
  };
}

export type BuildResult =
  | { ok: true; request: TileRequest }
  | { ok: false; refusal: AddTileRefusal };

export function buildCatalogueRequest(draft: CatalogueDraft): BuildResult {
  if (!draft || typeof draft !== 'object') {
    return { ok: false, refusal: makeRefusal('Choose a measure, a grouping and a period from the catalogue.') };
  }
  const period = draft.period;
  if (!period || typeof period !== 'object') {
    return { ok: false, refusal: makeRefusal('Choose a period from the catalogue.') };
  }
  if (period.kind === 'range') {
    const startOk = dateSchema.safeParse(period.start).success;
    const endOk = dateSchema.safeParse(period.end).success;
    if (!startOk || !endOk) {
      return { ok: false, refusal: makeRefusal('Choose a start date and an end date in YYYY-MM-DD form.') };
    }
    if (period.start > period.end) {
      return { ok: false, refusal: makeRefusal('The start date must be on or before the end date.') };
    }
  }
  const rawTitle = typeof draft.title === 'string' ? draft.title.replace(/[\r\n]+/g, ' ').trim() : '';
  const title = rawTitle || defaultTitle(draft.measure, draft.grouping);
  const candidate = {
    title,
    measure: draft.measure,
    grouping: draft.grouping,
    period,
    filters: normalizeFilters(draft.filters),
  };
  const parsed = tileRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      refusal: makeRefusal(`Not a tile request in the catalogue: ${firstIssue(parsed.error)}.`),
    };
  }
  return { ok: true, request: parsed.data };
}

// ---------------------------------------------------------------------------
// Engine answers: tile.request and tile.data.
// ---------------------------------------------------------------------------

type EngineOutcome =
  | { ok: true; payload: unknown }
  | { ok: false; message: string; available: AvailableCatalogue | null };

function availableOf(record: Record<string, unknown>): AvailableCatalogue | null {
  const details = isObject(record.details) ? record.details : null;
  return normalizeAvailable(details?.available) ?? normalizeAvailable(record.available);
}

function refusalMessageOf(record: Record<string, unknown>, fallback: string): string {
  for (const key of ['message', 'recovery_action', 'error']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return fallback;
}

export function readEngineOutcome(answer: unknown): EngineOutcome {
  if (!isObject(answer)) {
    return { ok: false, message: 'The engine gave no answer.', available: null };
  }
  if (answer.ok === false) {
    return {
      ok: false,
      message: refusalMessageOf(answer, 'The engine refused this request.'),
      available: availableOf(answer),
    };
  }
  if (typeof answer.state === 'string') {
    if (answer.state === 'done') {
      const payload =
        'details' in answer
          ? answer.details
          : 'payload' in answer
            ? answer.payload
            : 'data' in answer
              ? answer.data
              : 'content' in answer
                ? answer.content
                : undefined;
      if (payload !== undefined) return { ok: true, payload };
      return { ok: true, payload: answer };
    }
    return {
      ok: false,
      message: refusalMessageOf(answer, 'The engine refused this request.'),
      available: availableOf(answer),
    };
  }
  if (answer.ok === true) {
    if (isObject(answer.result)) {
      const nested = readEngineOutcome(answer.result);
      if (nested.ok || typeof answer.result.state === 'string' || answer.result.ok === false) return nested;
    }
    for (const key of ['details', 'payload', 'data', 'result']) {
      if (key in answer) return { ok: true, payload: answer[key] };
    }
    return { ok: true, payload: answer };
  }
  return { ok: true, payload: answer };
}

export type CheckedRequestResult =
  | { ok: true; request: TileRequest }
  | { ok: false; refusal: AddTileRefusal };

export async function requestCheckedTile(
  runCommand: TileCommandRunner | undefined,
  candidate: unknown,
): Promise<CheckedRequestResult> {
  if (!runCommand) return { ok: false, refusal: makeRefusal(NOT_CONNECTED_ENGINE) };
  const parsed = tileRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      refusal: makeRefusal(`Not a tile request in the catalogue: ${firstIssue(parsed.error)}.`),
    };
  }
  let answer: unknown;
  try {
    answer = await runCommand({ name: 'tile.request', input: parsed.data });
  } catch (error) {
    return { ok: false, refusal: makeRefusal(errorMessage(error, 'The tile request could not be checked.')) };
  }
  const outcome = readEngineOutcome(answer);
  if (!outcome.ok) return { ok: false, refusal: makeRefusal(outcome.message, outcome.available) };
  const checked = tileRequestSchema.safeParse(outcome.payload);
  if (!checked.success) {
    return {
      ok: false,
      refusal: makeRefusal(`The engine did not return a checked tile request: ${firstIssue(checked.error)}.`),
    };
  }
  return { ok: true, request: checked.data };
}

export type TilePreviewResult =
  | { ok: true; data: TileData }
  | { ok: false; refusal: AddTileRefusal };

export function tileQueryFor(request: TileRequest): TileQuery {
  return {
    measure: request.measure,
    grouping: request.grouping,
    period: request.period,
    filters: request.filters,
  };
}

function sameQuery(first: TileQuery, second: TileQuery): boolean {
  return canonicalJson(first) === canonicalJson(second);
}

export async function loadTilePreview(
  runCommand: TileCommandRunner | undefined,
  request: TileRequest,
): Promise<TilePreviewResult> {
  if (!runCommand) return { ok: false, refusal: makeRefusal(NOT_CONNECTED_ENGINE) };
  const query = tileQueryFor(request);
  let answer: unknown;
  try {
    answer = await runCommand({ name: 'tile.data', input: query });
  } catch (error) {
    return { ok: false, refusal: makeRefusal(errorMessage(error, 'The tile numbers could not be loaded.')) };
  }
  const outcome = readEngineOutcome(answer);
  if (!outcome.ok) return { ok: false, refusal: makeRefusal(outcome.message, outcome.available) };
  const parsed = tileDataSchema.safeParse(outcome.payload);
  if (!parsed.success) {
    return {
      ok: false,
      refusal: makeRefusal(`The engine did not return tile numbers in the catalogue shape: ${firstIssue(parsed.error)}.`),
    };
  }
  if (!sameQuery(parsed.data.request, query)) {
    return { ok: false, refusal: makeRefusal('The numbers returned are for a different tile request, so they were not shown.') };
  }
  if (parsed.data.rows.length === 0 && !parsed.data.no_data_reason) {
    return { ok: false, refusal: makeRefusal('No numbers came back and the tile gave no reason.') };
  }
  return { ok: true, data: parsed.data };
}

export type PrepareResult =
  | { ok: true; request: TileRequest; data: TileData }
  | { ok: false; refusal: AddTileRefusal };

export async function prepareTile(
  runCommand: TileCommandRunner | undefined,
  candidate: unknown,
): Promise<PrepareResult> {
  const checked = await requestCheckedTile(runCommand, candidate);
  if (!checked.ok) return { ok: false, refusal: checked.refusal };
  const preview = await loadTilePreview(runCommand, checked.request);
  if (!preview.ok) return { ok: false, refusal: preview.refusal };
  return { ok: true, request: checked.request, data: preview.data };
}

export async function prepareCatalogueTile(
  draft: CatalogueDraft,
  runCommand: TileCommandRunner | undefined,
): Promise<PrepareResult> {
  const built = buildCatalogueRequest(draft);
  if (!built.ok) return { ok: false, refusal: built.refusal };
  return prepareTile(runCommand, built.request);
}

// ---------------------------------------------------------------------------
// The words path: send the sentence to the agent, then check its request card.
// ---------------------------------------------------------------------------

export function wordsPrompt(dashboardName: string, sentence: string): string {
  const name = (dashboardName.trim() || 'Main').replace(/[\r\n]+/g, ' ');
  const words = sentence.replace(/[\r\n]+/g, ' ').trim();
  return `Add a tile to the "${name}" dashboard: ${words}`;
}

export type ExtractedTile =
  | { kind: 'request'; request: TileRequest }
  | { kind: 'refusal'; message: string; available: AvailableCatalogue | null }
  | { kind: 'none' };

function hasRequestKey(record: Record<string, unknown>): boolean {
  return ['title', 'measure', 'grouping', 'period', 'filters'].some((key) => key in record);
}

// Reads a tile_request card event ({ card_kind: "tile_request", content: ... }),
// a card payload, an engine tile.request answer, or a plain request object.
export function extractTileRequest(value: unknown): ExtractedTile {
  if (!isObject(value)) return { kind: 'none' };
  if (value.ok === false || value.state === 'refused' || value.state === 'failed' || value.state === 'unknown') {
    return {
      kind: 'refusal',
      message: refusalMessageOf(value, 'The request was refused.'),
      available: availableOf(value),
    };
  }
  let candidate: unknown;
  if (value.card_kind === 'tile_request') {
    candidate = value.content;
  } else if (value.card_kind !== undefined) {
    return { kind: 'none' };
  } else if (isObject(value.tile_request)) {
    candidate = value.tile_request;
  } else if (isObject(value.content) && hasRequestKey(value.content)) {
    candidate = value.content;
  } else if (isObject(value.details) && hasRequestKey(value.details)) {
    candidate = value.details;
  } else if (hasRequestKey(value)) {
    candidate = value;
  } else if (value.ok === true && isObject(value.result)) {
    return extractTileRequest(value.result);
  } else {
    return { kind: 'none' };
  }
  const parsed = tileRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      kind: 'refusal',
      message: `Not a tile request in the catalogue: ${firstIssue(parsed.error)}.`,
      available: catalogueAvailable(),
    };
  }
  return { kind: 'request', request: parsed.data };
}

export const tileRequestFromCard = extractTileRequest;

export function tileRequestSignature(request: TileRequest): string {
  return `req:${canonicalJson(request)}`;
}

// One stable key for a reply, so a card that arrives both as the send answer
// and as incoming_request is checked once.
export function agentAnswerSignature(raw: unknown): string {
  const extracted = extractTileRequest(raw);
  if (extracted.kind === 'request') return tileRequestSignature(extracted.request);
  if (extracted.kind === 'refusal') return `refused:${extracted.message}`;
  return `none:${canonicalJson(raw ?? null)}`;
}

export async function prepareAgentAnswer(
  runCommand: TileCommandRunner | undefined,
  raw: unknown,
): Promise<PrepareResult> {
  const extracted = extractTileRequest(raw);
  if (extracted.kind === 'request') return prepareTile(runCommand, extracted.request);
  if (extracted.kind === 'refusal') {
    return { ok: false, refusal: makeRefusal(extracted.message, extracted.available) };
  }
  return { ok: false, refusal: makeRefusal("The agent's reply did not contain a tile request.") };
}

export type WordsOutcome =
  | { ok: true; waiting: true; prompt: string }
  | { ok: true; waiting: false; prompt: string; request: TileRequest; data: TileData }
  | { ok: false; prompt: string | null; refusal: AddTileRefusal };

export async function askAgentForTile(
  deps: { sendWords?: SendWords; runCommand?: TileCommandRunner; chat_id?: string | null },
  input: { dashboard_name: string; sentence: string },
): Promise<WordsOutcome> {
  const sentence = typeof input.sentence === 'string' ? input.sentence.trim() : '';
  if (sentence.length === 0) {
    return { ok: false, prompt: null, refusal: makeRefusal('Type a few words first.') };
  }
  if (!deps.sendWords) return { ok: false, prompt: null, refusal: makeRefusal(NOT_CONNECTED_WORDS) };
  const prompt = wordsPrompt(input.dashboard_name, sentence);
  let answer: unknown;
  try {
    answer = await deps.sendWords({
      text: prompt,
      words: sentence,
      dashboard_name: input.dashboard_name,
      chat_id: deps.chat_id ?? null,
    });
  } catch (error) {
    return {
      ok: false,
      prompt,
      refusal: makeRefusal(errorMessage(error, 'The words could not be sent to your agent.')),
    };
  }
  const extracted = extractTileRequest(answer);
  if (extracted.kind === 'none') return { ok: true, waiting: true, prompt };
  if (extracted.kind === 'refusal') {
    return { ok: false, prompt, refusal: makeRefusal(extracted.message, extracted.available) };
  }
  const prepared = await prepareTile(deps.runCommand, extracted.request);
  if (!prepared.ok) return { ok: false, prompt, refusal: prepared.refusal };
  return { ok: true, waiting: false, prompt, request: prepared.request, data: prepared.data };
}

// ---------------------------------------------------------------------------
// Window state: preview is the only state from which Add is possible.
// ---------------------------------------------------------------------------

export type AddTileMode = 'catalogue' | 'words';
export type AddTileStatus = 'idle' | 'checking' | 'waiting' | 'preview' | 'refused';

export type AddTileState = {
  mode: AddTileMode;
  draft: CatalogueDraft;
  words: string;
  status: AddTileStatus;
  request: TileRequest | null;
  data: TileData | null;
  refusal: AddTileRefusal | null;
  notice: string | null;
  added: boolean;
};

export type AddTileAction =
  | { type: 'set_mode'; mode: AddTileMode }
  | { type: 'set_draft'; draft: Partial<CatalogueDraft> }
  | { type: 'set_words'; words: string }
  | { type: 'checking' }
  | { type: 'preview_ready'; request: TileRequest; data: TileData }
  | { type: 'refused'; refusal: AddTileRefusal }
  | { type: 'waiting'; notice: string }
  | { type: 'added' };

export function initialAddTileState(
  initial: Partial<AddTileState> = {},
  hostFilters?: Partial<TileFilters> | null,
): AddTileState {
  const baseDraft = defaultCatalogueDraft(hostFilters);
  const mergedDraft: CatalogueDraft = {
    ...baseDraft,
    ...(initial.draft ?? {}),
    filters: normalizeFilters(hostFilters ?? initial.draft?.filters ?? baseDraft.filters),
  };
  return {
    mode: 'catalogue',
    words: '',
    status: 'idle',
    request: null,
    data: null,
    refusal: null,
    notice: null,
    added: false,
    ...initial,
    draft: mergedDraft,
  };
}

export function addTileReducer(state: AddTileState, action: AddTileAction): AddTileState {
  switch (action.type) {
    case 'set_mode':
      return {
        ...state,
        mode: action.mode,
        status: 'idle',
        request: null,
        data: null,
        refusal: null,
        notice: null,
        added: false,
      };
    case 'set_draft':
      return {
        ...state,
        draft: { ...state.draft, ...action.draft },
        status: 'idle',
        request: null,
        data: null,
        refusal: null,
        notice: null,
        added: false,
      };
    case 'set_words':
      return {
        ...state,
        words: action.words,
        status: 'idle',
        request: null,
        data: null,
        refusal: null,
        notice: null,
        added: false,
      };
    case 'checking':
      return {
        ...state,
        status: 'checking',
        request: null,
        data: null,
        refusal: null,
        notice: null,
        added: false,
      };
    case 'preview_ready':
      return {
        ...state,
        status: 'preview',
        request: action.request,
        data: action.data,
        refusal: null,
        notice: null,
        added: false,
      };
    case 'refused':
      return {
        ...state,
        status: 'refused',
        request: null,
        data: null,
        refusal: action.refusal,
        notice: null,
        added: false,
      };
    case 'waiting':
      return {
        ...state,
        status: 'waiting',
        request: null,
        data: null,
        refusal: null,
        notice: action.notice,
        added: false,
      };
    case 'added':
      if (!canAddTile(state)) return state;
      return { ...state, added: true };
    default:
      return state;
  }
}

export function canAddTile(state: AddTileState): boolean {
  return state.status === 'preview' && state.request !== null && state.data !== null && !state.added;
}

// What "Add" hands to the Results screen. It carries F71's checked request and
// F71's own preview data; nothing is saved here and no number is made up.
export function tileToAdd(state: AddTileState): AddedTile | null {
  if (!canAddTile(state)) return null;
  return {
    title: state.request!.title,
    request: state.request!,
    data: state.data!,
  };
}
