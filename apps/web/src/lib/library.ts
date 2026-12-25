// F87 — Brain: Skills and Knowledge (our design, S7).
//
// Our design: on the call the Skills and Knowledge tabs showed only a loading
// spinner, so their contents were never seen. Skills is a read-only list of
// what the agent can do for funnels for this company, one row per ability with
// its state from phase one's capability report (F02) and the pinned pack's own
// skill list (F103). Knowledge is what the agent may read about this company:
// the offer and audiences from phase one's intake (F06), the brand facts on
// file, and the files the owner added through F108's uploader. No control here
// installs, removes or switches a skill: skills arrive with the pinned pack.

import { z } from 'zod';
import { apiFetch } from './auth/client';
import { ID_PATTERN, lineSchema, timeSchema } from './contract/common';

export const OUR_DESIGN_WORDS = 'our design';
export const LIBRARY_DESIGN_LINE =
  'Skills and Knowledge are our design: what the agent can do for you, and what it may read about your company.';
export const LIBRARY_ROUTE = '/api/library';
export const LIBRARY_FILES_ROUTE = '/api/library/files';
export const ADD_FILE_LABEL = 'Add a file';
export const ADD_FILE_NOTE = 'Uses the existing uploader: the same allowed types and size limits.';
export const CHANGE_BY_ASKING_LINE = 'Change by asking: tell the agent what should change.';
export const REMOVE_CONFIRM_QUESTION = 'Remove this file?';

export function contractTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error('time is not a valid time');
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ---------------------------------------------------------------------------
// Skills: seven abilities in the owner's words, their state from F02's report
// ---------------------------------------------------------------------------

export type AbilityId =
  | 'make_a_page'
  | 'install_it'
  | 'make_ads'
  | 'make_pictures'
  | 'set_up_tracking'
  | 'run_a_test'
  | 'report';

export type AbilityState = 'ready' | 'not_set_up' | 'needs_attention';
export type AbilityStateLabel = 'Ready' | 'Not set up' | 'Needs attention';

export const ABILITY_STATE_LABELS: Record<AbilityState, AbilityStateLabel> = {
  ready: 'Ready',
  not_set_up: 'Not set up',
  needs_attention: 'Needs attention',
};

export type AbilityDefinition = {
  ability_id: AbilityId;
  name: string;
  purpose: string;
  ready_sentence: string;
  operations: readonly string[];
  skills: readonly string[];
  needs_domain?: boolean;
};

export const ABILITIES: readonly AbilityDefinition[] = [
  {
    ability_id: 'make_a_page',
    name: 'Make a page',
    purpose: 'Build a landing page or quiz page from your offer and ads.',
    ready_sentence: 'Make me a page for my offer.',
    operations: ['page.build', 'page.check'],
    skills: ['71-blackceo-signature-page'],
  },
  {
    ability_id: 'install_it',
    name: 'Install it',
    purpose: 'Put a page into Convert & Flow, then on your web address after your yes.',
    ready_sentence: 'Install my page in Convert & Flow without publishing it.',
    operations: ['page.install', 'page.publish'],
    skills: ['06-ghl-install-pages'],
    needs_domain: true,
  },
  {
    ability_id: 'make_ads',
    name: 'Make ads',
    purpose: 'Write ads and ad sets for the audiences you chose.',
    ready_sentence: 'Write me some ads for my offer.',
    operations: ['ads.propose', 'ads.write', 'ads.launch', 'ads.read_delivery'],
    skills: [],
  },
  {
    ability_id: 'make_pictures',
    name: 'Make pictures',
    purpose: 'Order and keep the pictures your pages and ads use.',
    ready_sentence: 'Make pictures for my ads.',
    operations: ['picture.make', 'picture.store'],
    skills: [],
  },
  {
    ability_id: 'set_up_tracking',
    name: 'Set up tracking',
    purpose: 'Put the tracking tags and form steps on your pages.',
    ready_sentence: 'Set up tracking for my pages.',
    operations: ['records.write', 'convert_flow.form_step'],
    skills: ['44-convert-and-flow-operator'],
  },
  {
    ability_id: 'run_a_test',
    name: 'Run a test',
    purpose: 'Run a test between two versions of a page and read the numbers.',
    ready_sentence: 'Set up a test between two versions of my page.',
    operations: ['test.register', 'split.start', 'split.read_numbers', 'convert_flow.split_step'],
    skills: ['06-ghl-install-pages', '71-blackceo-signature-page'],
  },
  {
    ability_id: 'report',
    name: 'Report',
    purpose: 'Send you a report on how your funnel is doing.',
    ready_sentence: 'Send me a report on how my funnel is doing.',
    operations: ['report.send'],
    skills: [],
  },
];

// The part of F02's access_report this screen reads (shapes.json: access_report).
export type OperationState = 'available' | 'blocked' | 'stale' | 'unknown';
export type CapabilityOperation = {
  operation: string;
  state: OperationState;
  last_proof_at?: string | null;
  next_step?: string | null;
};
export type CapabilityReportView = {
  operations: readonly CapabilityOperation[];
  domain?: { connected: 'yes' | 'no' | 'unknown'; how_read?: string; next_step?: string | null } | null;
  missing_prerequisites?: readonly string[];
  flags?: readonly string[];
};

// F103's own skill list: one entry per skill in the pinned pack, whether it is ready.
export type PackSkill = { skill: string; ready: boolean };

export const skillRowSchema = z.strictObject({
  ability_id: z.enum(['make_a_page', 'install_it', 'make_ads', 'make_pictures', 'set_up_tracking', 'run_a_test', 'report']),
  name: lineSchema,
  purpose: lineSchema,
  state: z.enum(['ready', 'not_set_up', 'needs_attention']),
  state_label: z.enum(['Ready', 'Not set up', 'Needs attention']),
  detail: lineSchema.nullable(),
  ready_sentence: lineSchema,
});

export type SkillRow = z.infer<typeof skillRowSchema>;

function operationFor(
  report: CapabilityReportView | null | undefined,
  operation: string,
): { state: OperationState | 'missing'; next_step: string | null } {
  const operations = report && Array.isArray(report.operations) ? report.operations : [];
  const found = operations.find((item) => item && typeof item === 'object' && item.operation === operation);
  if (!found) return { state: 'missing', next_step: null };
  const next = typeof found.next_step === 'string' && found.next_step.length > 0 ? found.next_step : null;
  if (found.state === 'available' || found.state === 'blocked' || found.state === 'stale' || found.state === 'unknown') {
    return { state: found.state, next_step: next };
  }
  return { state: 'unknown', next_step: next };
}

function skillReadyInPack(pack: readonly PackSkill[] | null | undefined, folder: string): boolean {
  if (pack === null || pack === undefined) return true; // no pack list supplied: capability report alone decides
  const number = folder.split('-')[0].replace(/^0+/, '');
  const entry = pack.find(
    (item) => item.skill === folder || item.skill === number || item.skill === folder.split('-')[0],
  );
  return entry?.ready === true;
}

function abilityState(
  ability: AbilityDefinition,
  report: CapabilityReportView | null | undefined,
  pack: readonly PackSkill[] | null | undefined,
): { state: AbilityState; detail: string | null } {
  if (!report) return { state: 'not_set_up', detail: 'No capability report yet.' };

  const checked = ability.operations.map((operation) => ({ operation, ...operationFor(report, operation) }));

  const blocked = checked.find((item) => item.state === 'blocked');
  if (blocked) {
    return {
      state: 'needs_attention',
      detail: blocked.next_step ?? 'Your account refused this step. Check Connections.',
    };
  }
  const stale = checked.find((item) => item.state === 'stale');
  if (stale) {
    return {
      state: 'needs_attention',
      detail: stale.next_step ?? 'This was checked a while ago. Check it again.',
    };
  }
  if (!ability.skills.every((folder) => skillReadyInPack(pack, folder))) {
    return { state: 'not_set_up', detail: 'A skill this needs is not ready in the pinned pack.' };
  }
  if (ability.needs_domain && report.domain && report.domain.connected === 'no') {
    return {
      state: 'needs_attention',
      detail: report.domain.next_step ?? "Connect a domain in Convert & Flow's settings.",
    };
  }
  if (checked.some((item) => item.state === 'missing')) {
    return { state: 'not_set_up', detail: 'This has not been checked yet.' };
  }
  const unknown = checked.find((item) => item.state === 'unknown');
  if (unknown) return { state: 'not_set_up', detail: unknown.next_step ?? 'No proof yet.' };

  return { state: 'ready', detail: null };
}

export function buildSkillRows(
  report: CapabilityReportView | null | undefined,
  packSkills?: readonly PackSkill[] | null,
): SkillRow[] {
  return ABILITIES.map((ability) => {
    const { state, detail } = abilityState(ability, report, packSkills);
    return {
      ability_id: ability.ability_id,
      name: ability.name,
      purpose: ability.purpose,
      state,
      state_label: ABILITY_STATE_LABELS[state],
      detail,
      ready_sentence: ability.ready_sentence,
    };
  });
}

// The "Try it" button puts the row's ready sentence in the box; the host's
// composer owns the box (F75/F74), so the host passes on_try_it.
export function tryAbility(
  skill: Pick<SkillRow, 'ready_sentence'>,
  onTryIt?: (sentence: string) => void,
): string {
  onTryIt?.(skill.ready_sentence);
  return skill.ready_sentence;
}

// ---------------------------------------------------------------------------
// Knowledge: phase one's offer/audience/brand facts and the company's files
// ---------------------------------------------------------------------------

export const offerFactSchema = z.strictObject({
  name: z.string().regex(ID_PATTERN),
  value: z.string().min(1),
  source: z.string().min(1),
  state: z.enum(['confirmed', 'unconfirmed', 'old', 'not_found']),
});

export const offerRecordSchema = z.strictObject({
  name: lineSchema,
  facts: z.array(offerFactSchema),
  primary_action: lineSchema.nullable(),
  quality_outcome: lineSchema.nullable(),
  terms: z.string().min(1).nullable(),
  restricted_category: z.enum(['housing', 'employment', 'financial', 'other']).nullable(),
  confirmed: z.boolean(),
});

export type KnowledgeFact = z.infer<typeof offerFactSchema>;
export type OfferRecord = z.infer<typeof offerRecordSchema>;

export const knowledgeItemSchema = z.strictObject({
  label: lineSchema,
  value: z.string().min(1),
  note: lineSchema.nullable(),
});
export type KnowledgeItem = z.infer<typeof knowledgeItemSchema>;

export const libraryFileSchema = z.strictObject({
  file_id: z.string().regex(ID_PATTERN),
  file_name: z.string().min(1).max(240),
  mime_type: z.string().max(200).nullable(),
  bytes: z.number().int().min(0).nullable(),
  created_at: timeSchema,
});
export type KnowledgeFileRecord = z.infer<typeof libraryFileSchema>;

export const offerSummarySchema = z.strictObject({
  on_file: z.boolean(),
  name: z.string().nullable(),
  primary_action: z.string().nullable(),
  quality_outcome: z.string().nullable(),
  terms: z.string().nullable(),
  confirmed: z.boolean(),
  details: z.array(knowledgeItemSchema),
});
export type OfferSummary = z.infer<typeof offerSummarySchema>;

export const brandSummarySchema = z.strictObject({
  colours: z.array(z.string()),
  logo: z.string().nullable(),
  voice: z.string().nullable(),
  descriptors: z.array(z.string()),
});
export type BrandSummary = z.infer<typeof brandSummarySchema>;

export const knowledgeViewSchema = z.strictObject({
  offer: offerSummarySchema,
  audiences: z.array(knowledgeItemSchema),
  brand: brandSummarySchema,
  files: z.array(libraryFileSchema),
});
export type KnowledgeView = z.infer<typeof knowledgeViewSchema>;

export const libraryViewSchema = z.strictObject({
  design_note: z.string().min(1),
  skills: z.array(skillRowSchema),
  knowledge: knowledgeViewSchema,
});
export type LibraryView = z.infer<typeof libraryViewSchema>;

const FACT_LABELS: Record<string, string> = {
  offer_name: 'Offer name',
  primary_action: 'Next step',
  quality_outcome: 'What shows it worked',
  terms: 'Terms',
  start_date: 'Start date',
  offer_description: 'Offer',
  business_name: 'Company',
  differentiator: 'What sets it apart',
  customer_feeling: 'How customers feel',
  product_or_offer: 'Product or offer',
  audience_profile: 'Best audience',
  ideal_customer: 'Best audience',
  brand_colour: 'Brand colour',
  brand_color: 'Brand colour',
  brand_colors: 'Brand colour',
  brand_logo: 'Logo',
  logo: 'Logo',
  brand_descriptors: 'Brand words',
  brand_evokes: 'What the brand brings to mind',
  brand_voice: 'How the brand sounds',
  tone_of_writing: 'How the brand sounds',
};

function factLabel(name: string): string {
  if (FACT_LABELS[name]) return FACT_LABELS[name];
  const words = name.replace(/_/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function factNote(state: KnowledgeFact['state']): string | null {
  if (state === 'confirmed') return null;
  if (state === 'unconfirmed') return 'Not confirmed yet';
  if (state === 'old') return 'May be out of date';
  return 'Not found yet';
}

function isAudienceFact(name: string): boolean {
  return name === 'audience_profile' || name === 'ideal_customer' || name.startsWith('audience_');
}

function isBrandFact(name: string): boolean {
  return name.startsWith('brand_') || name === 'logo' || name === 'tone_of_writing';
}

const CORE_FACT_NAMES = new Set(['offer_name', 'primary_action', 'quality_outcome', 'terms']);

// Accepts the offer body of F06 (shapes.json: offer) or F06's stored_record with
// that body. Anything else gives null, so nothing is guessed.
export function normalizeOfferRecord(raw: unknown): OfferRecord | null {
  let candidate = raw;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && 'body' in candidate) {
    const record = candidate as { body?: unknown; kind?: unknown };
    if (record.kind === undefined || record.kind === 'offer') candidate = record.body;
  }
  const parsed = offerRecordSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function sortKnowledgeFiles(files: readonly KnowledgeFileRecord[]): KnowledgeFileRecord[] {
  return [...files].sort((a, b) => {
    const diff = Date.parse(b.created_at) - Date.parse(a.created_at);
    if (diff !== 0) return diff;
    return a.file_id < b.file_id ? -1 : a.file_id > b.file_id ? 1 : 0;
  });
}

function itemsFor(facts: readonly KnowledgeFact[], pick: (name: string) => boolean): KnowledgeItem[] {
  return facts
    .filter((fact) => fact.state !== 'not_found' && pick(fact.name))
    .map((fact) => ({ label: factLabel(fact.name), value: fact.value, note: factNote(fact.state) }));
}

function uniqueValues(facts: readonly KnowledgeFact[], names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const fact of facts) {
    if (fact.state === 'not_found' || !names.includes(fact.name)) continue;
    const value = fact.value.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function firstValue(facts: readonly KnowledgeFact[], names: readonly string[]): string | null {
  const found = facts.find((fact) => fact.state !== 'not_found' && names.includes(fact.name));
  return found ? found.value : null;
}

// Builds the Knowledge tab from phase one's records (F06's offer body, whose
// facts carry the audience and brand on file, plus any brand facts supplied
// beside it) and the company's active knowledge_files rows.
export function buildKnowledgeView(
  offerRaw: unknown,
  files: readonly KnowledgeFileRecord[],
  extraBrandFacts: readonly KnowledgeFact[] = [],
): KnowledgeView {
  const offer = normalizeOfferRecord(offerRaw);
  const facts: readonly KnowledgeFact[] = offer ? [...offer.facts, ...extraBrandFacts] : [...extraBrandFacts];

  const offerSummary: OfferSummary = offer
    ? {
        on_file: true,
        name: offer.name,
        primary_action: offer.primary_action,
        quality_outcome: offer.quality_outcome,
        terms: offer.terms,
        confirmed: offer.confirmed,
        details: itemsFor(
          offer.facts,
          (name) => !CORE_FACT_NAMES.has(name) && !isAudienceFact(name) && !isBrandFact(name),
        ),
      }
    : {
        on_file: false,
        name: null,
        primary_action: null,
        quality_outcome: null,
        terms: null,
        confirmed: false,
        details: [],
      };

  const audiences = itemsFor(facts, isAudienceFact);
  const brand: BrandSummary = {
    colours: uniqueValues(facts, ['brand_colour', 'brand_color', 'brand_colors']),
    logo: firstValue(facts, ['logo', 'brand_logo']),
    voice: firstValue(facts, ['tone_of_writing', 'brand_voice', 'brand_tone']),
    descriptors: uniqueValues(facts, ['brand_descriptors', 'brand_evokes', 'brand_words']),
  };

  return { offer: offerSummary, audiences, brand, files: sortKnowledgeFiles(files) };
}

// ---------------------------------------------------------------------------
// Removing a file asks once: a small reducer for the prompt state
// ---------------------------------------------------------------------------

export type RemovalPromptState = { asking_file_id: string | null; busy_file_id: string | null };
export const NO_REMOVAL_PROMPT: RemovalPromptState = { asking_file_id: null, busy_file_id: null };
export type RemovalPromptAction =
  | { type: 'ask'; file_id: string }
  | { type: 'cancel' }
  | { type: 'confirm'; file_id: string }
  | { type: 'done'; file_id: string }
  | { type: 'failed'; file_id: string };

export function removalPromptReducer(state: RemovalPromptState, action: RemovalPromptAction): RemovalPromptState {
  switch (action.type) {
    case 'ask':
      return state.busy_file_id ? state : { asking_file_id: action.file_id, busy_file_id: null };
    case 'cancel':
      return state.busy_file_id ? state : { ...state, asking_file_id: null };
    case 'confirm':
      if (state.asking_file_id !== action.file_id || state.busy_file_id !== null) return state;
      return { asking_file_id: action.file_id, busy_file_id: action.file_id };
    case 'done':
      return state.busy_file_id === action.file_id ? { asking_file_id: null, busy_file_id: null } : state;
    case 'failed':
      return state.busy_file_id === action.file_id ? { ...state, busy_file_id: null } : state;
    default:
      return state;
  }
}

export function canConfirmRemoval(state: RemovalPromptState, fileId: string): boolean {
  return state.asking_file_id === fileId && state.busy_file_id === null;
}

// ---------------------------------------------------------------------------
// Adding a file: the existing uploader (F108) does the work and keeps its own
// allowed types and size limits; this piece never repeats them.
// ---------------------------------------------------------------------------

export type AddFileUploader = (file: File) => Promise<KnowledgeFileRecord | null | void>;

export type AddFileOutcome =
  | { ok: true; file: KnowledgeFileRecord | null }
  | { ok: false; message: string };

export async function addKnowledgeFile(file: File, upload?: AddFileUploader): Promise<AddFileOutcome> {
  if (!upload) return { ok: false, message: 'The uploader is not connected yet.' };
  try {
    const result = await upload(file);
    if (result && typeof result === 'object' && 'file_id' in result) {
      const parsed = libraryFileSchema.safeParse(result);
      if (parsed.success) return { ok: true, file: parsed.data };
    }
    return { ok: true, file: null };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error && error.message ? error.message : 'That file could not be added.',
    };
  }
}

// ---------------------------------------------------------------------------
// Client calls to /api/library (the browser side; tests stand in for fetch)
// ---------------------------------------------------------------------------

export type LibraryAnswer = {
  ok?: boolean;
  design_note?: unknown;
  skills?: unknown;
  knowledge?: unknown;
  file_id?: unknown;
  file?: unknown;
  refusal?: string;
  message?: string;
};

async function readAnswer(response: Response): Promise<LibraryAnswer | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as LibraryAnswer) : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: LibraryAnswer | null, fallback: string): Error {
  if (typeof data?.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function libraryRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return apiFetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json', ...headers },
  });
}

export async function fetchLibrary(headers: Record<string, string> = {}): Promise<LibraryView> {
  const response = await libraryRequest('GET', LIBRARY_ROUTE, headers);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'Skills and Knowledge could not be loaded.');
  }
  return libraryViewSchema.parse({
    design_note: data.design_note,
    skills: data.skills,
    knowledge: data.knowledge,
  });
}

// F108's uploader stores the file under its own limits; the library then lists it.
export async function uploadKnowledgeFile(file: File): Promise<KnowledgeFileRecord> {
  const form = new FormData();
  form.set('file', file);
  const send = async (path: string, init: RequestInit): Promise<LibraryAnswer> => {
    const response = await apiFetch(path, { method: 'POST', ...init });
    const data = await readAnswer(response);
    if (!response.ok || data?.ok !== true) throw answerError(response, data, 'That file could not be added.');
    return data;
  };
  const stored = (await send('/api/files', { body: form })).file as { file_id: string };
  const listed = await send(LIBRARY_FILES_ROUTE, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_id: stored.file_id }),
  });
  return libraryFileSchema.parse(listed.file);
}

export async function removeKnowledgeFile(fileId: string, headers: Record<string, string> = {}): Promise<void> {
  const response = await libraryRequest(
    'DELETE',
    `${LIBRARY_FILES_ROUTE}/${encodeURIComponent(fileId)}`,
    headers,
  );
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'That file could not be removed.');
  }
}
