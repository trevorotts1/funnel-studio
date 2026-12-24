// F90 — the four Funnels lists (S11): Pages, Quizzes, Tests and Leads.
//
// One shared list part draws all four from stored records of the signed-in
// company. The records come from the cloud engine (F95) through the host's
// read function, or as stand-in stored records in tests. Every record is
// checked against the signed-in company on the way in: a record of another
// company is refused and never shown. Nothing here calls a service, reads a
// credential or computes a result.
//
// Records are the engine's own stored shapes:
// - Pages: stored records of kind page_revision (F22, F39); record_id is
//   '<run_id>:<page_key>:<version>', so the page reference is the stored id.
//   Live comes from the publish records (F25) and the Destination (F21), and
//   Waiting for yes from the open publish approvals the records route adds.
// - Quizzes: stored records of kind quiz (F63).
// - Tests: experiment records (F40-F45) and their stored decision records
//   (F44). The state word is a plain reading of experiment.state, and the
//   decision line is decision.reason word for word; the app computes nothing.
// - Leads: outcome ledger lines (F36) with record_type "outcome" and
//   outcome_kind "registration", counted once by outcome_key, newest first.
//   Only the campaign, version, source, time and the link to Convert & Flow
//   are kept: any name, email or phone field on a stored record is stripped
//   on the way in and is never kept, rendered or logged.

import type { ReactNode } from 'react';
import { z } from 'zod';
import { SESSION_ROUTE, sessionRequestInit } from '../components/frame/session';
import { apiFetch } from './auth/client';
import { lookOf, lookReceiptSchema as shownLookSchema } from './cards';
import { oneLine } from './chats';
import { httpsUrlSchema, idSchema, lineSchema, mediaRefSchema, timeSchema } from './contract/common';
import { pagePictureRef } from './engine-files';

// The `page-card` slot (docs/CONTRACT.md section 5): F90 hosts, F77 fills.
// Props exactly as the contract names them; a stand-in is passed in tests.
export type PageCardSlotProps = { page_ref: string; show_open: boolean };
export type PageCardRenderer = (props: PageCardSlotProps) => ReactNode;

// ---------------------------------------------------------------------------
// The four lists and their words
// ---------------------------------------------------------------------------

export const LIST_KINDS = ['pages', 'quizzes', 'tests', 'leads'] as const;
export type ListKind = (typeof LIST_KINDS)[number];

export const LIST_LABELS: Record<ListKind, string> = {
  pages: 'Pages',
  quizzes: 'Quizzes',
  tests: 'Tests',
  leads: 'Leads',
};

export const LIST_HREFS: Record<ListKind, string> = {
  pages: '/pages',
  quizzes: '/quizzes',
  tests: '/tests',
  leads: '/leads',
};

export const LIST_EMPTY: Record<ListKind, { title: string; description: string }> = {
  pages: { title: 'No pages yet', description: 'Pages built for your campaigns will show here.' },
  quizzes: { title: 'No quizzes yet', description: 'Quiz drafts will show here.' },
  tests: { title: 'No tests yet', description: 'Registered tests will show here.' },
  leads: { title: 'No sign-ups yet', description: 'Sign-ups counted once will show here.' },
};

export const LIST_LOAD_ERRORS: Record<ListKind, string> = {
  pages: 'The pages could not be loaded right now.',
  quizzes: 'The quizzes could not be loaded right now.',
  tests: 'The tests could not be loaded right now.',
  leads: 'The leads could not be loaded right now.',
};

export const LIST_NO_MATCH: Record<ListKind, string> = {
  pages: 'No pages match your search or filter.',
  quizzes: 'No quizzes match your search or filter.',
  tests: 'No tests match your search or filter.',
  leads: 'No leads match your search or filter.',
};

export function isListKind(value: unknown): value is ListKind {
  return typeof value === 'string' && (LIST_KINDS as readonly string[]).includes(value);
}

export class ListRefusal extends Error {
  readonly code: 'invalid_company' | 'unreadable' | 'invalid_record' | 'foreign_company' | 'needs_read';

  constructor(code: ListRefusal['code'], message: string) {
    super(message);
    this.name = 'ListRefusal';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Addresses. A page is addressed by campaign and page reference (its stored
// record id); a quiz by its stored record id. Same routes as the editor (F80)
// and the quiz view (F84).
// ---------------------------------------------------------------------------

export function pageRefFor(runId: string, pageKey: string, version: 'A' | 'B'): string {
  return `${runId}:${pageKey}:${version}`;
}

export function pageEditorHref(runId: string, pageRef: string): string {
  return `/p/${encodeURIComponent(runId)}/${encodeURIComponent(pageRef)}`;
}

export function quizEditorHref(quizId: string): string {
  return `/q/${encodeURIComponent(quizId)}`;
}

// ---------------------------------------------------------------------------
// Engine stored shapes read here (the engine's frozen contracts; only the
// fields a list needs are kept, unknown fields are stripped).
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseOrRefuse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  // Never echo the parser's message: a stored record can carry a personal
  // detail and an error text must not copy it into a log, a screen or an event.
  if (!parsed.success) throw new ListRefusal('invalid_record', 'A stored record could not be read.');
  return parsed.data;
}

function refuseForeign<T extends { client_id: string }>(record: T, companyId: string): T {
  if (record.client_id !== companyId) {
    throw new ListRefusal('foreign_company', 'A stored record belongs to another company.');
  }
  return record;
}

const LOOK_STATUSES = ['passed', 'failed', 'blocked', 'no_sight', 'third_look_needed', 'refused'] as const;
const lookReceiptSchema = z.looseObject({ status: z.enum(LOOK_STATUSES) });

const storedEnvelopeSchema = z.object({
  schema_version: z.literal('1.0').optional(),
  client_id: idSchema,
  workspace_id: idSchema.optional(),
  location_id: idSchema.optional(),
  run_id: idSchema.nullable().optional(),
  kind: z.string().min(2).max(40),
  record_id: idSchema,
  revision: z.number().int().min(1),
  body: z.unknown(),
});

// ---- Pages -----------------------------------------------------------------

const pageRevisionBodySchema = z.object({
  page_key: idSchema,
  version: z.enum(['A', 'B']),
  look_receipt: lookReceiptSchema.nullable().optional(),
  needs_look: z.boolean().optional(),
  pictures: z.unknown().optional(),
  design_record: z
    .object({ layout: lineSchema.nullish().catch(null), direction: lineSchema.nullish().catch(null) })
    .nullish()
    .catch(null),
});

const LOOK_STATE_WORDS = { draft: 'Draft', ready: 'Ready', blocked: 'Blocked' } as const;
type LookListState = keyof typeof LOOK_STATE_WORDS;
const PAGE_LIST_STATE_WORDS = { ...LOOK_STATE_WORDS, live: 'Live', waiting_for_yes: 'Waiting for yes' } as const;
export type PageListState = keyof typeof PAGE_LIST_STATE_WORDS;
export const PAGE_LIST_STATES = Object.keys(PAGE_LIST_STATE_WORDS) as PageListState[];

function pageStateWord(state: PageListState): string {
  return PAGE_LIST_STATE_WORDS[state];
}

// Read from the stored look receipt alone: a blocked look is Blocked, a passed
// look on a revision that needs no further look is Ready, anything else is a
// draft (including no_sight, which is not a look result).
function pageListState(look: { status: string } | null | undefined, needsLook: boolean | undefined): LookListState {
  const status = look?.status;
  if (status === 'blocked' || status === 'failed' || status === 'third_look_needed' || status === 'refused') {
    return 'blocked';
  }
  if (status === 'passed' && needsLook === false) return 'ready';
  return 'draft';
}

export const pageRowSchema = z.strictObject({
  list_kind: z.literal('pages'),
  company_id: idSchema,
  row_id: idSchema,
  page_ref: idSchema,
  campaign: idSchema,
  page_key: idSchema,
  version: z.enum(['A', 'B']),
  version_name: lineSchema,
  revision: z.number().int().min(1),
  live_revision: z.number().int().min(1).nullable(),
  title: lineSchema,
  state: z.enum(['draft', 'ready', 'blocked', 'live', 'waiting_for_yes']),
  state_word: z.enum(['Draft', 'Ready', 'Blocked', 'Live', 'Waiting for yes']),
  layout_name: lineSchema.nullable(),
  art_direction: lineSchema.nullable(),
  narrow_picture_ref: mediaRefSchema.nullable(),
  wide_picture_ref: mediaRefSchema.nullable(),
  look: shownLookSchema.nullable(),
  href: z.string().min(1).max(400),
});
export type PageListRow = z.infer<typeof pageRowSchema>;

const publishBodySchema = z.object({
  page_key: idSchema,
  version: z.enum(['A', 'B']),
  revision: z.number().int().min(1),
  published: z.boolean(),
});
const destinationPagesSchema = z.object({
  client_id: idSchema,
  run_id: idSchema,
  destination_id: idSchema,
  pages: z.array(
    z.object({
      page_key: idSchema,
      state: z.string(),
      versions: z.array(z.object({ version: z.string(), revision: z.number().int().min(1), page_id: z.string().nullish() })),
    }),
  ),
});
const publishAskSchema = z.object({
  status: z.string(),
  request: z.object({ kind: z.string(), object: z.object({ kind: z.string(), id: z.string() }) }),
});

// What is live and what waits for a yes, by the engine's own rule (studio/history
// _live_revisions): the publish records and the Destination name the live revisions.
function takePublishRecord(item: unknown, companyId: string, live: Map<string, number>, asked: Set<string>): boolean {
  if (!isRecord(item)) return false;
  const keep = (page: string, revision: number) => live.set(page, Math.max(live.get(page) ?? 0, revision));
  if ('destination_id' in item) {
    const { run_id, pages } = refuseForeign(parseOrRefuse(destinationPagesSchema, item), companyId);
    for (const { page_key, state, versions } of pages) {
      if (state !== 'published') continue;
      for (const slot of versions) if (slot.page_id) keep(`${run_id}:${page_key}:${slot.version}`, slot.revision);
    }
    return true;
  }
  if (item.kind !== 'skill06_publish' && item.kind !== 'approval') return false;
  const envelope = refuseForeign(parseOrRefuse(storedEnvelopeSchema, item), companyId);
  if (envelope.kind === 'approval') {
    const { status, request } = parseOrRefuse(publishAskSchema, envelope.body);
    if (status === 'pending' && request.kind === 'publish' && request.object.kind === 'page') asked.add(request.object.id);
    return true;
  }
  const body = parseOrRefuse(publishBodySchema, envelope.body);
  if (body.published) keep(`${envelope.run_id}:${body.page_key}:${body.version}`, body.revision);
  return true;
}

function buildPageRows(items: unknown[], companyId: string): PageListRow[] {
  const live = new Map<string, number>();
  const asked = new Set<string>();
  const latest = new Map<string, { envelope: z.infer<typeof storedEnvelopeSchema>; body: z.infer<typeof pageRevisionBodySchema> }>();
  for (const item of items) {
    if (takePublishRecord(item, companyId, live, asked)) continue;
    const envelope = refuseForeign(parseOrRefuse(storedEnvelopeSchema, item), companyId);
    if (envelope.kind !== 'page_revision') throw new ListRefusal('invalid_record', 'A stored record could not be read.');
    if (envelope.run_id === null || envelope.run_id === undefined) {
      throw new ListRefusal('invalid_record', 'A stored record could not be read.');
    }
    const body = parseOrRefuse(pageRevisionBodySchema, envelope.body);
    const previous = latest.get(envelope.record_id);
    if (!previous || envelope.revision > previous.envelope.revision) {
      latest.set(envelope.record_id, { envelope, body });
    }
  }
  const rows: PageListRow[] = [];
  for (const { envelope, body } of latest.values()) {
    const runId = envelope.run_id as string;
    const liveRevision = live.get(envelope.record_id) ?? null;
    // A yes may be asked for one version or for the whole page.
    const waiting = asked.has(envelope.record_id) || asked.has(`${runId}:${body.page_key}`);
    const state = waiting
      ? 'waiting_for_yes'
      : liveRevision
        ? 'live'
        : pageListState(body.look_receipt ?? null, body.needs_look);
    rows.push(
      pageRowSchema.parse({
        list_kind: 'pages',
        company_id: companyId,
        row_id: envelope.record_id,
        page_ref: envelope.record_id,
        campaign: runId,
        page_key: body.page_key,
        version: body.version,
        version_name: `Version ${body.version}`,
        revision: envelope.revision,
        live_revision: liveRevision,
        title: body.page_key,
        state,
        state_word: pageStateWord(state),
        layout_name: body.design_record?.layout ?? null,
        art_direction: body.design_record?.direction ?? null,
        narrow_picture_ref: pagePictureRef(envelope.record_id, envelope.revision, body.pictures, 'phone'),
        wide_picture_ref: pagePictureRef(envelope.record_id, envelope.revision, body.pictures, 'desktop'),
        look: lookOf(body.look_receipt),
        href: pageEditorHref(runId, envelope.record_id),
      }),
    );
  }
  rows.sort(
    (a, b) =>
      a.campaign.localeCompare(b.campaign) ||
      a.page_key.localeCompare(b.page_key) ||
      a.version.localeCompare(b.version) ||
      a.row_id.localeCompare(b.row_id),
  );
  return rows;
}

// ---- Quizzes ---------------------------------------------------------------

const quizBodySchema = z.object({
  title: lineSchema.optional(),
  page_key: idSchema.optional(),
  offered: z.boolean().optional(),
  look_receipt: lookReceiptSchema.nullable().optional(),
  built_at: timeSchema.optional(),
});

export const quizRowSchema = z.strictObject({
  list_kind: z.literal('quizzes'),
  company_id: idSchema,
  row_id: idSchema,
  quiz_id: idSchema,
  page_ref: idSchema,
  campaign: idSchema,
  page_key: idSchema.nullable(),
  revision: z.number().int().min(1),
  title: lineSchema,
  state: z.enum(['draft', 'ready', 'blocked']),
  state_word: z.enum(['Draft', 'Ready', 'Blocked']),
  href: z.string().min(1).max(400),
  built_at: timeSchema.nullable(),
});
export type QuizListRow = z.infer<typeof quizRowSchema>;

function quizListState(body: z.infer<typeof quizBodySchema>): LookListState {
  const blocked = pageListState(body.look_receipt ?? null, undefined) === 'blocked';
  if (blocked) return 'blocked';
  return body.offered === true ? 'ready' : 'draft';
}

function buildQuizRows(items: unknown[], companyId: string): QuizListRow[] {
  const latest = new Map<string, { envelope: z.infer<typeof storedEnvelopeSchema>; body: z.infer<typeof quizBodySchema> }>();
  for (const item of items) {
    const envelope = refuseForeign(parseOrRefuse(storedEnvelopeSchema, item), companyId);
    if (envelope.kind !== 'quiz' || envelope.run_id === null || envelope.run_id === undefined) {
      throw new ListRefusal('invalid_record', 'A stored record could not be read.');
    }
    const body = parseOrRefuse(quizBodySchema, envelope.body);
    const previous = latest.get(envelope.record_id);
    if (!previous || envelope.revision > previous.envelope.revision) {
      latest.set(envelope.record_id, { envelope, body });
    }
  }
  const rows: QuizListRow[] = [];
  for (const { envelope, body } of latest.values()) {
    const runId = envelope.run_id as string;
    const state = quizListState(body);
    const storedTitle = body.title ? oneLine(body.title).slice(0, 300) : '';
    rows.push(
      quizRowSchema.parse({
        list_kind: 'quizzes',
        company_id: companyId,
        row_id: envelope.record_id,
        quiz_id: envelope.record_id,
        page_ref: envelope.record_id,
        campaign: runId,
        page_key: body.page_key ?? null,
        revision: envelope.revision,
        title: storedTitle || envelope.record_id,
        state,
        state_word: pageStateWord(state),
        href: quizEditorHref(envelope.record_id),
        built_at: body.built_at ?? null,
      }),
    );
  }
  rows.sort((a, b) => {
    const left = a.built_at ?? '';
    const right = b.built_at ?? '';
    if (left !== right) return left > right ? -1 : 1;
    return a.campaign.localeCompare(b.campaign) || a.quiz_id.localeCompare(b.quiz_id);
  });
  return rows;
}

// ---- Tests -----------------------------------------------------------------

export const ENGINE_TEST_STATES = [
  'none',
  'planned',
  'collecting',
  'holding',
  'closed_to_analysis',
  'awaiting_outcome_maturity',
  'awaiting_decision',
  'switching',
  'verified',
  'restored',
  'unresolved',
] as const;
export type EngineTestState = (typeof ENGINE_TEST_STATES)[number];

export type TestStateWord = 'Waiting for yes' | 'Running' | 'Decided' | 'Stopped';

// The engine's stored experiment_state read in the four words of F90. No
// outcome number is read or worked out here: "Decided" is the engine's own
// stored verified state, and the decision line is the stored decision's own.
export const TEST_STATE_WORDS: Record<EngineTestState, TestStateWord> = {
  none: 'Stopped',
  planned: 'Waiting for yes',
  collecting: 'Running',
  holding: 'Running',
  closed_to_analysis: 'Running',
  awaiting_outcome_maturity: 'Running',
  awaiting_decision: 'Running',
  switching: 'Running',
  verified: 'Decided',
  restored: 'Stopped',
  unresolved: 'Stopped',
};

const IDEA_CODES = ['B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8'] as const;
export const DECISION_VERDICTS = ['wait', 'repair', 'keep_a', 'inconclusive', 'recommend_b'] as const;

const decisionRecordSchema = z.object({
  client_id: idSchema,
  decision_id: idSchema,
  experiment_id: idSchema,
  verdict: z.enum(DECISION_VERDICTS),
  reason: lineSchema,
  decided_at: timeSchema,
});
type DecisionRecord = z.infer<typeof decisionRecordSchema>;

const experimentRecordSchema = z.object({
  client_id: idSchema,
  run_id: idSchema,
  experiment_id: idSchema,
  revision: z.number().int().min(1),
  state: z.enum(ENGINE_TEST_STATES),
  route: z.object({ destination_id: idSchema.optional(), page_key: idSchema }),
  hypothesis: lineSchema.optional(),
  baseline: z.object({ version: z.literal('A'), revision: z.number().int().min(1) }),
  challenger: z.object({ version: z.literal('B'), revision: z.number().int().min(1) }),
  version_b: z.object({ idea: z.enum(IDEA_CODES), reason: lineSchema.optional() }).nullable().optional(),
  decision: z.unknown().nullable().optional(),
});
type ExperimentRecord = z.infer<typeof experimentRecordSchema>;

const testVersionLinkSchema = z.strictObject({
  version: z.enum(['A', 'B']),
  version_name: lineSchema,
  revision: z.number().int().min(1),
  page_ref: idSchema,
  href: z.string().min(1).max(400),
});

const testVersionsSchema = z.tuple([
  testVersionLinkSchema.extend({ version: z.literal('A'), version_name: z.literal('Version A') }),
  testVersionLinkSchema.extend({ version: z.literal('B'), version_name: z.literal('Version B') }),
]);

export const testRowSchema = z.strictObject({
  list_kind: z.literal('tests'),
  company_id: idSchema,
  row_id: idSchema,
  test_id: idSchema,
  campaign: idSchema,
  page_key: idSchema,
  title: lineSchema,
  hypothesis: lineSchema.nullable(),
  idea: z.enum(IDEA_CODES).nullable(),
  state: z.enum(ENGINE_TEST_STATES),
  state_word: z.enum(['Waiting for yes', 'Running', 'Decided', 'Stopped']),
  decision_line: lineSchema.nullable(),
  decision_verdict: z.enum(DECISION_VERDICTS).nullable(),
  versions: testVersionsSchema,
  updated_at: timeSchema.nullable(),
});
export type TestListRow = z.infer<typeof testRowSchema>;

function buildTestRows(items: unknown[], companyId: string): TestListRow[] {
  const experiments = new Map<string, ExperimentRecord>();
  const decisions: DecisionRecord[] = [];
  for (const item of items) {
    if (isRecord(item) && 'decision_id' in item) {
      const decision = refuseForeign(parseOrRefuse(decisionRecordSchema, item), companyId);
      decisions.push(decision);
      continue;
    }
    const experiment = refuseForeign(parseOrRefuse(experimentRecordSchema, item), companyId);
    const previous = experiments.get(experiment.experiment_id);
    if (!previous || experiment.revision > previous.revision) {
      experiments.set(experiment.experiment_id, experiment);
    }
  }

  function embeddedDecision(experiment: ExperimentRecord): DecisionRecord | null {
    if (experiment.decision === null || experiment.decision === undefined) return null;
    const decision = refuseForeign(parseOrRefuse(decisionRecordSchema, experiment.decision), companyId);
    if (decision.experiment_id !== experiment.experiment_id) {
      throw new ListRefusal('invalid_record', 'A stored record could not be read.');
    }
    return decision;
  }

  function latestSeparateDecision(experimentId: string): DecisionRecord | null {
    const mine = decisions.filter((decision) => decision.experiment_id === experimentId);
    if (mine.length === 0) return null;
    mine.sort((a, b) => {
      if (a.decided_at !== b.decided_at) return a.decided_at > b.decided_at ? -1 : 1;
      return a.decision_id.localeCompare(b.decision_id);
    });
    return mine[0];
  }

  const rows: TestListRow[] = [];
  for (const experiment of experiments.values()) {
    const decision = embeddedDecision(experiment) ?? latestSeparateDecision(experiment.experiment_id);
    const runId = experiment.run_id;
    const pageKey = experiment.route.page_key;
    const aRef = pageRefFor(runId, pageKey, 'A');
    const bRef = pageRefFor(runId, pageKey, 'B');
    const storedHypothesis = experiment.hypothesis ? oneLine(experiment.hypothesis).slice(0, 300) : '';
    rows.push(
      testRowSchema.parse({
        list_kind: 'tests',
        company_id: companyId,
        row_id: experiment.experiment_id,
        test_id: experiment.experiment_id,
        campaign: runId,
        page_key: pageKey,
        title: storedHypothesis || pageKey,
        hypothesis: storedHypothesis || null,
        idea: experiment.version_b?.idea ?? null,
        state: experiment.state,
        state_word: TEST_STATE_WORDS[experiment.state],
        decision_line: decision ? decision.reason : null,
        decision_verdict: decision ? decision.verdict : null,
        versions: [
          {
            version: 'A',
            version_name: 'Version A',
            revision: experiment.baseline.revision,
            page_ref: aRef,
            href: pageEditorHref(runId, aRef),
          },
          {
            version: 'B',
            version_name: 'Version B',
            revision: experiment.challenger.revision,
            page_ref: bRef,
            href: pageEditorHref(runId, bRef),
          },
        ],
        updated_at: decision ? decision.decided_at : null,
      }),
    );
  }
  rows.sort(
    (a, b) =>
      a.campaign.localeCompare(b.campaign) ||
      a.page_key.localeCompare(b.page_key) ||
      a.test_id.localeCompare(b.test_id),
  );
  return rows;
}

// ---- Leads -----------------------------------------------------------------

export const LEAD_OUTCOME_KINDS = ['registration', 'contact', 'gift', 'booking', 'attendance', 'sale', 'refund'] as const;

// Deliberately not strict and with no name, email or phone field: zod strips
// every field not named here, so a personal detail can never reach a row.
// contact_link is the stored link to the contact in Convert & Flow (F104); it
// is a plain https link, never a name or a contact detail.
const leadOutcomeRecordSchema = z.object({
  schema_version: z.literal('1.0').optional(),
  client_id: idSchema,
  workspace_id: idSchema.optional(),
  location_id: idSchema.optional(),
  run_id: idSchema,
  record_id: idSchema,
  record_type: z.enum(['assignment', 'exposure', 'outcome', 'status_change']),
  outcome_key: idSchema.nullable().optional(),
  outcome_kind: z.enum(LEAD_OUTCOME_KINDS).nullable().optional(),
  arm: z.enum(['A', 'B']).nullable().optional(),
  first_source: z.string().min(1).nullable().optional(),
  latest_source: z.string().min(1).nullable().optional(),
  event_source: idSchema.optional(),
  event_at: timeSchema,
  arrived_at: timeSchema.optional(),
  contact_link: httpsUrlSchema.nullable().optional(),
});
type LeadOutcomeRecord = z.infer<typeof leadOutcomeRecordSchema>;

const LEAD_SOURCE_FALLBACK = 'Source not stored';

export const leadRowSchema = z.strictObject({
  list_kind: z.literal('leads'),
  company_id: idSchema,
  row_id: idSchema,
  campaign: idSchema,
  version: z.enum(['A', 'B']).nullable(),
  version_word: lineSchema,
  source: lineSchema,
  time: timeSchema,
  contact_link: httpsUrlSchema.nullable(),
});
export type LeadListRow = z.infer<typeof leadRowSchema>;

function leadSource(record: LeadOutcomeRecord): string {
  const raw = record.first_source ?? record.latest_source ?? record.event_source ?? '';
  const clean = oneLine(raw).slice(0, 300);
  return clean || LEAD_SOURCE_FALLBACK;
}

function buildLeadRows(items: unknown[], companyId: string): LeadListRow[] {
  const outcomes: LeadOutcomeRecord[] = [];
  for (const item of items) {
    const record = refuseForeign(parseOrRefuse(leadOutcomeRecordSchema, item), companyId);
    if (record.record_type === 'outcome' && record.outcome_kind === 'registration') outcomes.push(record);
  }
  outcomes.sort((a, b) => {
    if (a.event_at !== b.event_at) return a.event_at > b.event_at ? -1 : 1;
    const left = a.arrived_at ?? a.event_at;
    const right = b.arrived_at ?? b.event_at;
    if (left !== right) return left > right ? -1 : 1;
    return a.record_id.localeCompare(b.record_id);
  });
  const seen = new Set<string>();
  const rows: LeadListRow[] = [];
  for (const record of outcomes) {
    const key = record.outcome_key ?? record.record_id;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(
      leadRowSchema.parse({
        list_kind: 'leads',
        company_id: companyId,
        row_id: key,
        campaign: record.run_id,
        version: record.arm ?? null,
        version_word: record.arm ? `Version ${record.arm}` : 'Version not stored',
        source: leadSource(record),
        time: record.event_at,
        contact_link: record.contact_link ?? null,
      }),
    );
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Building the rows from stored records of the signed-in company
// ---------------------------------------------------------------------------

function rawItems(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw) && Array.isArray(raw.records)) return raw.records;
  if (isRecord(raw) && Array.isArray(raw.rows)) return raw.rows;
  throw new ListRefusal('unreadable', 'The list records could not be read.');
}

export function buildListRows(kind: ListKind, raw: unknown, companyId: string): ListRow[] {
  const company = idSchema.safeParse(companyId);
  if (!company.success) throw new ListRefusal('invalid_company', 'A signed-in company is needed.');
  const items = rawItems(raw);
  switch (kind) {
    case 'pages':
      return buildPageRows(items, company.data);
    case 'quizzes':
      return buildQuizRows(items, company.data);
    case 'tests':
      return buildTestRows(items, company.data);
    case 'leads':
      return buildLeadRows(items, company.data);
  }
}

export type ListReadRequest = { kind: ListKind; company_id: string };
export type ListReadFn = (request: ListReadRequest) => Promise<unknown> | unknown;

export type ListLoadInput = {
  company_id?: string | null;
  records?: unknown;
  read?: ListReadFn;
};

// The one way a screen gets its rows: handed stored records, or a read through
// the cloud engine (F95) for the signed-in company. Nothing is cached.
export async function loadListRows(kind: ListKind, input: ListLoadInput): Promise<ListRow[]> {
  if (input.records !== undefined) return buildListRows(kind, input.records, input.company_id ?? '');
  if (!input.read) throw new ListRefusal('needs_read', 'No list source is connected.');
  if (!input.company_id) throw new ListRefusal('invalid_company', 'A signed-in company is needed.');
  const raw = await input.read({ kind, company_id: input.company_id });
  return buildListRows(kind, raw, input.company_id);
}

// The signed-in company comes from F96's session route, never from the address
// or a request body. Same request shape as F65's frame (no cookie in a frame).
export async function fetchSignedInCompanyId(
  fetchImpl: typeof fetch = apiFetch,
  framed?: boolean,
): Promise<string> {
  const inFrame = framed ?? (typeof window !== 'undefined' && window.self !== window.top);
  const response = await fetchImpl(SESSION_ROUTE, sessionRequestInit(inFrame));
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const company = isRecord(body) && isRecord(body.company) ? body.company : null;
  const parsed = idSchema.safeParse(company ? company.company_id : null);
  if (!response.ok || !parsed.success) {
    throw new ListRefusal('invalid_company', 'A signed-in company is needed.');
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Filtering and search (plain, case-insensitive over the list's own fields)
// ---------------------------------------------------------------------------

export type ListFilter = { campaign?: string; state?: string; source?: string };

// A plain row for the shared list part when another screen (F91) supplies its
// own stored rows through the funnels-list slot.
export type GenericListRow = {
  list_kind?: string;
  row_id?: string;
  title: string;
  detail?: string;
  href?: string;
  campaign?: string;
  state_word?: string;
  source?: string;
};

export type FunnelsListRow = ListRow | GenericListRow;
export type ListRow = PageListRow | QuizListRow | TestListRow | LeadListRow;

export function isPageRow(row: FunnelsListRow): row is PageListRow {
  return row.list_kind === 'pages' && 'page_ref' in row && 'href' in row && 'company_id' in row;
}

export function isQuizRow(row: FunnelsListRow): row is QuizListRow {
  return row.list_kind === 'quizzes' && 'quiz_id' in row && 'href' in row && 'company_id' in row;
}

export function isTestRow(row: FunnelsListRow): row is TestListRow {
  return row.list_kind === 'tests' && 'test_id' in row && 'versions' in row && 'company_id' in row;
}

export function isLeadRow(row: FunnelsListRow): row is LeadListRow {
  return row.list_kind === 'leads' && 'version_word' in row && 'time' in row && 'company_id' in row;
}

function rowCampaign(row: FunnelsListRow): string {
  return typeof row.campaign === 'string' ? row.campaign : '';
}

function rowStateValue(row: FunnelsListRow): string {
  if (isPageRow(row) || isQuizRow(row)) return row.state;
  if (isTestRow(row)) return row.state_word;
  if (isLeadRow(row)) return '';
  return row.state_word ?? '';
}

function rowSourceValue(row: FunnelsListRow): string {
  if (isLeadRow(row)) return row.source;
  if (!isPageRow(row) && !isQuizRow(row) && !isTestRow(row)) return row.source ?? '';
  return '';
}

function searchText(row: FunnelsListRow): string {
  if (isPageRow(row)) {
    return [row.title, row.page_key, row.version_name, row.campaign, row.state_word, row.revision].join(' ');
  }
  if (isQuizRow(row)) {
    return [row.title, row.quiz_id, row.page_key ?? '', row.campaign, row.state_word, row.revision].join(' ');
  }
  if (isTestRow(row)) {
    return [row.title, row.test_id, row.page_key, row.campaign, row.state_word, row.decision_line ?? ''].join(' ');
  }
  if (isLeadRow(row)) {
    return [row.campaign, row.version_word, row.source, row.time].join(' ');
  }
  return [row.title, row.detail ?? '', row.campaign ?? '', row.state_word ?? '', row.source ?? ''].join(' ');
}

export function filterListRows<T extends FunnelsListRow>(
  rows: readonly T[],
  options: { query?: string; filter?: ListFilter } = {},
): T[] {
  const needle = (options.query ?? '').trim().toLowerCase();
  const campaign = options.filter?.campaign ?? '';
  const state = options.filter?.state ?? '';
  const source = options.filter?.source ?? '';
  return rows.filter((row) => {
    if (needle.length > 0 && !searchText(row).toLowerCase().includes(needle)) return false;
    if (campaign && rowCampaign(row) !== campaign) return false;
    if (state && rowStateValue(row) !== state) return false;
    if (source && rowSourceValue(row) !== source) return false;
    return true;
  });
}

const STATE_ORDER = ['Blocked', 'Draft', 'Ready', 'Waiting for yes', 'Live', 'Running', 'Decided', 'Stopped'];

export type ListFilterOptions = {
  campaigns: string[];
  states: Array<{ value: string; label: string }>;
  sources: string[];
};

export function listFilterOptions(rows: readonly FunnelsListRow[]): ListFilterOptions {
  const campaigns = new Set<string>();
  const states = new Map<string, string>();
  const sources = new Set<string>();
  for (const row of rows) {
    const campaign = rowCampaign(row);
    if (campaign) campaigns.add(campaign);
    const stateValue = rowStateValue(row);
    if (stateValue) {
      const label =
        isPageRow(row) || isQuizRow(row) || isTestRow(row)
          ? row.state_word
          : isLeadRow(row)
            ? stateValue
            : row.state_word ?? stateValue;
      if (!states.has(stateValue)) states.set(stateValue, label);
    }
    const source = rowSourceValue(row);
    if (source) sources.add(source);
  }
  const stateList = [...states.entries()].map(([value, label]) => ({ value, label }));
  stateList.sort((a, b) => {
    const ia = STATE_ORDER.indexOf(a.label);
    const ib = STATE_ORDER.indexOf(b.label);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.label.localeCompare(b.label);
  });
  return {
    campaigns: [...campaigns].sort((a, b) => a.localeCompare(b)),
    states: stateList,
    sources: [...sources].sort((a, b) => a.localeCompare(b)),
  };
}
