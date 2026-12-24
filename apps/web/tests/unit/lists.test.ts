import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { matchAppRoute } from '../../src/components/frame/access';
import { FunnelsList, LISTS_CSS } from '../../src/components/lists/FunnelsList';
import {
  LeadsScreen,
  PagesScreen,
  QuizzesScreen,
  TestsScreen,
  type ListScreenProps,
} from '../../src/components/lists/ListScreens';
import {
  ENGINE_TEST_STATES,
  LIST_EMPTY,
  LIST_KINDS,
  LIST_LABELS,
  LIST_LOAD_ERRORS,
  LIST_NO_MATCH,
  ListRefusal,
  PAGE_LIST_STATES,
  TEST_STATE_WORDS,
  buildListRows,
  fetchSignedInCompanyId,
  filterListRows,
  isLeadRow,
  isListKind,
  isPageRow,
  isQuizRow,
  isTestRow,
  leadRowSchema,
  listFilterOptions,
  loadListRows,
  pageEditorHref,
  pageRefFor,
  quizEditorHref,
  type EngineTestState,
  type GenericListRow,
  type LeadListRow,
  type PageListRow,
  type QuizListRow,
  type TestListRow,
} from '../../src/lib/lists';
import { CORE_TABLES } from '../../src/lib/contract/tables';
import * as pagesPage from '../../src/app/pages/page';
import * as quizzesPage from '../../src/app/quizzes/page';
import * as testsPage from '../../src/app/tests/page';
import * as leadsPage from '../../src/app/leads/page';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const srcDir = join(webRoot, 'src');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';

// Stand-in personal details, built at run time so this file never writes a
// lead's name, email or phone as a literal in the repository.
const PLANTED_NAME = ['Stand', 'in', 'Lead', 'Name'].join(' ');
const PLANTED_EMAIL = ['standin', 'lead'].join('.') + '@' + ['example', 'test'].join('.');
const PLANTED_PHONE = ['+1', '555', '0100'].join('');

type Row = Record<string, unknown>;

function pageRecord(opts: {
  id: string;
  run: string;
  pageKey: string;
  version: 'A' | 'B';
  revision: number;
  look?: 'passed' | 'blocked' | null;
  needsLook?: boolean;
  client?: string;
}): Row {
  return {
    schema_version: '1.0',
    client_id: opts.client ?? COMPANY_A,
    workspace_id: 'ws-1',
    location_id: 'loc-1',
    run_id: opts.run,
    kind: 'page_revision',
    record_id: opts.id,
    revision: opts.revision,
    body: {
      page_key: opts.pageKey,
      version: opts.version,
      page_kind: 'opt_in',
      visitor_temperature: 'cold',
      html_file: `runs/${opts.run}/${opts.pageKey}/${opts.version}/r${opts.revision}.html`,
      look_receipt:
        opts.look === undefined || opts.look === null
          ? null
          : {
              status: opts.look,
              round: opts.look === 'blocked' ? 3 : 1,
              average: opts.look === 'passed' ? 8.8 : null,
              failing_lines: opts.look === 'blocked' ? ['section 1 hero: not ready'] : [],
              automatic_fails: [],
              file: `runs/${opts.run}/${opts.pageKey}/${opts.version}/r${opts.revision}-look.json`,
              sha256: '0'.repeat(64),
            },
      needs_look: opts.needsLook ?? opts.look !== 'passed',
    },
  };
}

function pageRecordsA(): Row[] {
  return [
    pageRecord({ id: 'run-a:solo:A', run: 'run-a', pageKey: 'solo', version: 'A', revision: 2, look: 'passed', needsLook: false }),
    pageRecord({ id: 'run-a:solo:A', run: 'run-a', pageKey: 'solo', version: 'A', revision: 1, look: null, needsLook: true }),
    pageRecord({ id: 'run-a:solo:B', run: 'run-a', pageKey: 'solo', version: 'B', revision: 1, look: 'blocked', needsLook: true }),
    pageRecord({ id: 'run-b:main:A', run: 'run-b', pageKey: 'main', version: 'A', revision: 1, look: null, needsLook: true }),
  ];
}

function pageRecordB(): Row {
  return pageRecord({
    id: 'run-b:solo:A',
    run: 'run-b',
    pageKey: 'solo',
    version: 'A',
    revision: 1,
    look: 'passed',
    needsLook: false,
    client: COMPANY_B,
  });
}

function quizRecord(opts: {
  id: string;
  run: string;
  revision: number;
  title: string;
  offered: boolean;
  look?: 'passed' | 'blocked' | null;
  builtAt?: string;
  client?: string;
}): Row {
  return {
    schema_version: '1.0',
    client_id: opts.client ?? COMPANY_A,
    workspace_id: 'ws-1',
    location_id: 'loc-1',
    run_id: opts.run,
    kind: 'quiz',
    record_id: opts.id,
    revision: opts.revision,
    body: {
      title: opts.title,
      intro: 'Find your class.',
      page_key: 'quiz-page',
      version: 'A',
      offered: opts.offered,
      look_receipt: opts.look ? { status: opts.look, round: 1, failing_lines: [] } : null,
      built_at: opts.builtAt ?? '2026-12-22T14:00:00Z',
      questions: [{ id: 'q1', question: 'What do you want to make?', required: true, options: [] }],
      page_revision: { record_id: `${opts.run}:quiz-page:A`, revision: opts.revision },
      request_digest: 'a'.repeat(64),
    },
  };
}

function quizRecordsA(): Row[] {
  return [
    quizRecord({ id: 'quiz-a-1', run: 'run-a', revision: 2, title: 'Which class fits you?', offered: true, look: 'passed', builtAt: '2026-12-22T14:00:00Z' }),
    quizRecord({ id: 'quiz-a-1', run: 'run-a', revision: 1, title: 'Which class fits you?', offered: false, look: null, builtAt: '2026-12-21T09:00:00Z' }),
    quizRecord({ id: 'quiz-b-2', run: 'run-b', revision: 1, title: 'Find your track', offered: false, look: null, builtAt: '2026-12-21T10:00:00Z' }),
    quizRecord({ id: 'quiz-c-3', run: 'run-b', revision: 1, title: 'Blocked quiz', offered: false, look: 'blocked', builtAt: '2026-12-21T11:00:00Z' }),
  ];
}

function quizRecordB(): Row {
  return quizRecord({
    id: 'quiz-b-9',
    run: 'run-b',
    revision: 1,
    title: 'Company B quiz',
    offered: true,
    look: 'passed',
    client: COMPANY_B,
  });
}

type DecisionVerdict = 'wait' | 'repair' | 'keep_a' | 'inconclusive' | 'recommend_b';

function decisionRecord(opts: {
  id: string;
  experimentId: string;
  verdict: DecisionVerdict;
  reason: string;
  decidedAt?: string;
  numbers?: unknown;
  client?: string;
}): Row {
  return {
    schema_version: '1.0',
    client_id: opts.client ?? COMPANY_A,
    workspace_id: 'ws-1',
    location_id: 'loc-1',
    run_id: 'run-a',
    decision_id: opts.id,
    experiment_id: opts.experimentId,
    page_key: 'solo',
    idea: 'B3',
    page_kind: 'opt_in',
    visitor_temperature: 'cold',
    metric: 'sign_ups',
    verdict: opts.verdict,
    number_verdict: opts.numbers ?? null,
    reason: opts.reason,
    cutoff: '2026-12-22T15:00:00Z',
    decided_at: opts.decidedAt ?? '2026-12-22T16:00:00Z',
    evidence: 'runs/run-a/evidence.json',
  };
}

function experimentRecord(opts: {
  id: string;
  run: string;
  revision?: number;
  state: EngineTestState;
  pageKey: string;
  hypothesis?: string;
  idea?: string;
  baselineRev?: number;
  challengerRev?: number;
  decision?: unknown;
  client?: string;
}): Row {
  return {
    schema_version: '1.0',
    client_id: opts.client ?? COMPANY_A,
    workspace_id: 'ws-1',
    location_id: 'loc-1',
    run_id: opts.run,
    experiment_id: opts.id,
    revision: opts.revision ?? 1,
    state: opts.state,
    route: { destination_id: `dest-${opts.run}`, page_key: opts.pageKey },
    page_kind: 'opt_in',
    visitor_temperature: 'cold',
    owner: 'owner-1',
    hypothesis: opts.hypothesis ?? `${opts.idea ?? 'B0'} should move sign_ups: a clearer opening.`,
    unit: 'visitor',
    eligible: `Visitors of page ${opts.pageKey} only.`,
    baseline_rate: 0.1,
    spend_limit: null,
    undo: 'Version A stays stored.',
    baseline: { version: 'A', revision: opts.baselineRev ?? 1 },
    challenger: { version: 'B', revision: opts.challengerRev ?? 1 },
    version_b: {
      idea: opts.idea ?? 'B0',
      reason: 'a clearer opening',
      number_to_move: 'sign_ups',
      unchanged: ['the look', 'the form'],
      file: 'runs/version-b.json',
      sha256: '0'.repeat(64),
    },
    stopping_rule: { min_days: 1, max_enrollment_days: 14, target_total: 200 },
    outcome: { metric: 'sign_ups', window_days: 1, min_gain_points: 2 },
    quality: { metric: 'attendance', window_days: 1, max_loss_points: 2, min_mature_per_arm: 5 },
    decision: opts.decision ?? null,
    frozen_evidence: null,
    authority: 'ask_owner',
    old_route: null,
    new_route: null,
    recovery_status: 'ready',
  };
}

const OUTCOME_NUMBERS_ONE = {
  a: { visitors: 100, outcomes: 10, rate: 0.1 },
  b: { visitors: 100, outcomes: 14, rate: 0.14 },
  difference_points: 4,
  z: 1.1,
  interval_points: [-1, 9],
  winner: 'B',
  quality_ok: true,
};
const OUTCOME_NUMBERS_TWO = {
  a: { visitors: 4242, outcomes: 111, rate: 0.026178 },
  b: { visitors: 4242, outcomes: 222, rate: 0.052333 },
  difference_points: 987654321,
  z: 2.5,
  interval_points: [123456789, 876543210],
  winner: 'A',
  quality_ok: false,
};

function experimentRecordsA(): Row[] {
  return [
    experimentRecord({
      id: 'test-solo-1',
      run: 'run-a',
      revision: 1,
      state: 'planned',
      pageKey: 'solo',
      hypothesis: 'B0 should move sign_ups: a shorter headline.',
      idea: 'B0',
      baselineRev: 2,
      challengerRev: 1,
    }),
    experimentRecord({
      id: 'test-contracts-2',
      run: 'run-a',
      revision: 1,
      state: 'planned',
      pageKey: 'contracts',
      idea: 'B1',
    }),
    experimentRecord({
      id: 'test-contracts-2',
      run: 'run-a',
      revision: 2,
      state: 'collecting',
      pageKey: 'contracts',
      hypothesis: 'B3 should move sign_ups: a clearer proof.',
      idea: 'B3',
      baselineRev: 1,
      challengerRev: 1,
    }),
    decisionRecord({
      id: 'dec-2-old',
      experimentId: 'test-contracts-2',
      verdict: 'wait',
      reason: 'Wait for the remaining sign-ups.',
      decidedAt: '2026-12-22T17:00:00Z',
      numbers: OUTCOME_NUMBERS_ONE,
    }),
    decisionRecord({
      id: 'dec-2-new',
      experimentId: 'test-contracts-2',
      verdict: 'inconclusive',
      reason: 'The gap narrowed inside the interval.',
      decidedAt: '2026-12-23T08:00:00Z',
      numbers: OUTCOME_NUMBERS_ONE,
    }),
    experimentRecord({
      id: 'test-main-3',
      run: 'run-b',
      state: 'verified',
      pageKey: 'main',
      hypothesis: 'B1 should move sign_ups: a bigger promise.',
      idea: 'B1',
      baselineRev: 1,
      challengerRev: 2,
      decision: decisionRecord({
        id: 'dec-3',
        experimentId: 'test-main-3',
        verdict: 'recommend_b',
        reason: 'Version B won and became the new Version A.',
        decidedAt: '2026-12-22T18:00:00Z',
        numbers: OUTCOME_NUMBERS_TWO,
      }),
    }),
    experimentRecord({
      id: 'test-restored-4',
      run: 'run-b',
      state: 'restored',
      pageKey: 'restored-page',
      idea: 'B4',
      decision: decisionRecord({
        id: 'dec-4',
        experimentId: 'test-restored-4',
        verdict: 'keep_a',
        reason: 'Version A stayed; the gain was inside the noise.',
        decidedAt: '2026-12-20T09:00:00Z',
      }),
    }),
    experimentRecord({
      id: 'test-unresolved-5',
      run: 'run-b',
      state: 'unresolved',
      pageKey: 'unresolved-page',
      idea: 'B5',
      decision: decisionRecord({
        id: 'dec-5',
        experimentId: 'test-unresolved-5',
        verdict: 'keep_a',
        reason: 'The kept page did not read back; nothing was promoted.',
        decidedAt: '2026-12-19T09:00:00Z',
      }),
    }),
  ];
}

function registrationOutcome(opts: {
  recordId: string;
  run?: string;
  outcomeKey?: string | null;
  arm?: 'A' | 'B' | null;
  firstSource?: string | null;
  latestSource?: string | null;
  eventSource?: string;
  eventAt: string;
  arrivedAt?: string;
  contactId?: string;
  client?: string;
  personal?: boolean;
}): Row {
  const row: Row = {
    schema_version: '1.0',
    client_id: opts.client ?? COMPANY_A,
    workspace_id: 'ws-1',
    location_id: 'loc-1',
    run_id: opts.run ?? 'run-a',
    record_id: opts.recordId,
    record_type: 'outcome',
    outcome_key: opts.outcomeKey === undefined ? null : opts.outcomeKey,
    outcome_kind: 'registration',
    unit_id: opts.contactId ?? `unit-${opts.recordId}`,
    arm: opts.arm === undefined ? 'A' : opts.arm,
    page_key: 'solo',
    audience_tag: 'solo',
    event_source: opts.eventSource ?? 'convert_and_flow',
    first_source: opts.firstSource === undefined ? 'meta ad' : opts.firstSource,
    latest_source: opts.latestSource === undefined ? 'meta ad' : opts.latestSource,
    event_at: opts.eventAt,
    arrived_at: opts.arrivedAt ?? opts.eventAt,
    status: 'confirmed',
    value: null,
    environment: 'live',
  };
  if (opts.personal) {
    row.name = PLANTED_NAME;
    row.email = PLANTED_EMAIL;
    row.phone = PLANTED_PHONE;
    row.contact_name = PLANTED_NAME;
  }
  return row;
}

function leadRecordsA(): Row[] {
  return [
    registrationOutcome({
      recordId: 'rec-1',
      outcomeKey: 'signup-1',
      arm: 'A',
      firstSource: 'meta ad',
      latestSource: 'meta ad',
      eventAt: '2026-12-22T14:00:00Z',
      arrivedAt: '2026-12-22T14:01:00Z',
      contactId: 'contact-1',
      personal: true,
    }),
    registrationOutcome({
      recordId: 'rec-1b',
      outcomeKey: 'signup-1',
      arm: 'A',
      firstSource: 'meta ad',
      latestSource: 'meta ad',
      eventAt: '2026-12-22T14:00:00Z',
      arrivedAt: '2026-12-22T14:05:00Z',
      contactId: 'contact-1',
      personal: true,
    }),
    registrationOutcome({
      recordId: 'rec-2',
      outcomeKey: 'signup-2',
      arm: 'B',
      firstSource: null,
      latestSource: 'google search',
      eventAt: '2026-12-22T15:30:00Z',
      arrivedAt: '2026-12-22T15:31:00Z',
      contactId: 'contact-2',
    }),
    registrationOutcome({
      recordId: 'rec-3',
      outcomeKey: null,
      arm: 'A',
      firstSource: 'newsletter',
      latestSource: 'newsletter',
      eventAt: '2026-12-21T10:00:00Z',
      arrivedAt: '2026-12-21T10:01:00Z',
      eventSource: 'meta',
    }),
    {
      ...registrationOutcome({ recordId: 'rec-4', outcomeKey: 'booking-1', eventAt: '2026-12-22T16:00:00Z' }),
      outcome_kind: 'booking',
    },
    {
      ...registrationOutcome({ recordId: 'rec-5', outcomeKey: 'assign-1', eventAt: '2026-12-22T16:10:00Z' }),
      record_type: 'assignment',
      outcome_kind: null,
    },
  ];
}

function leadRecordB(): Row {
  return registrationOutcome({
    recordId: 'rec-b-1',
    run: 'run-b',
    outcomeKey: 'signup-b-1',
    arm: 'B',
    firstSource: 'company B source',
    latestSource: 'company B source',
    eventAt: '2026-12-22T16:30:00Z',
    contactId: 'contact-b-1',
    client: COMPANY_B,
    personal: true,
  });
}

function pageRowsA(): PageListRow[] {
  return buildListRows('pages', pageRecordsA(), COMPANY_A) as PageListRow[];
}

function quizRowsA(): QuizListRow[] {
  return buildListRows('quizzes', quizRecordsA(), COMPANY_A) as QuizListRow[];
}

function testRowsA(): TestListRow[] {
  return buildListRows('tests', experimentRecordsA(), COMPANY_A) as TestListRow[];
}

function leadRowsA(): LeadListRow[] {
  return buildListRows('leads', leadRecordsA(), COMPANY_A) as LeadListRow[];
}

function htmlOf(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

const SCREENS: Array<{
  kind: (typeof LIST_KINDS)[number];
  Component: (props: ListScreenProps) => ReactElement;
  label: string;
  search: string;
  secondLabel: string;
  empty: string;
  loading: string;
  records: Row[];
}> = [
  {
    kind: 'pages',
    Component: PagesScreen,
    label: 'Pages',
    search: 'Search pages',
    secondLabel: 'State',
    empty: LIST_EMPTY.pages.title,
    loading: 'Loading pages',
    records: pageRecordsA(),
  },
  {
    kind: 'quizzes',
    Component: QuizzesScreen,
    label: 'Quizzes',
    search: 'Search quizzes',
    secondLabel: 'State',
    empty: LIST_EMPTY.quizzes.title,
    loading: 'Loading quizzes',
    records: quizRecordsA(),
  },
  {
    kind: 'tests',
    Component: TestsScreen,
    label: 'Tests',
    search: 'Search tests',
    secondLabel: 'State',
    empty: LIST_EMPTY.tests.title,
    loading: 'Loading tests',
    records: experimentRecordsA(),
  },
  {
    kind: 'leads',
    Component: LeadsScreen,
    label: 'Leads',
    search: 'Search leads',
    secondLabel: 'Source',
    empty: LIST_EMPTY.leads.title,
    loading: 'Loading leads',
    records: leadRecordsA(),
  },
];

// ---------------------------------------------------------------------------
// F90-A1 — each list is built from stored records of the signed-in company,
// with search, a filter, a loading state and an empty state.
// ---------------------------------------------------------------------------

test('F90-A1: Pages and Quizzes are built from stored records, latest revision only, company A only', () => {
  const pages = pageRowsA();
  assert.deepEqual(
    pages.map((row) => [row.row_id, row.state, row.state_word, row.revision, row.campaign, row.version_name]),
    [
      ['run-a:solo:A', 'ready', 'Ready', 2, 'run-a', 'Version A'],
      ['run-a:solo:B', 'blocked', 'Blocked', 1, 'run-a', 'Version B'],
      ['run-b:main:A', 'draft', 'Draft', 1, 'run-b', 'Version A'],
    ],
    'latest revision per page reference, the ready, blocked and draft readings from the stored look records',
  );
  assert.ok(pages.every((row) => row.company_id === COMPANY_A));
  assert.ok(pages.every((row) => row.list_kind === 'pages'));
  assert.equal(pages[0].title, 'solo');
  assert.equal(pages[0].page_ref, 'run-a:solo:A');
  assert.equal(pages[0].href, pageEditorHref('run-a', 'run-a:solo:A'));

  const quizzes = quizRowsA();
  assert.deepEqual(
    quizzes.map((row) => [row.quiz_id, row.title, row.state_word, row.revision, row.campaign]),
    [
      ['quiz-a-1', 'Which class fits you?', 'Ready', 2, 'run-a'],
      ['quiz-c-3', 'Blocked quiz', 'Blocked', 1, 'run-b'],
      ['quiz-b-2', 'Find your track', 'Draft', 1, 'run-b'],
    ],
    'newest stored build first, latest revision only',
  );
  assert.ok(quizzes.every((row) => row.company_id === COMPANY_A));
  assert.equal(quizzes[0].href, quizEditorHref('quiz-a-1'));
  assert.equal(quizzes[0].page_key, 'quiz-page');

  // A record of another company is refused, never shown; the signed-in company is required.
  assert.throws(() => buildListRows('pages', [...pageRecordsA(), pageRecordB()], COMPANY_A), ListRefusal);
  assert.throws(() => buildListRows('pages', pageRecordsA(), COMPANY_B), ListRefusal);
  assert.throws(() => buildListRows('pages', pageRecordsA(), ''), ListRefusal);
  assert.throws(() => buildListRows('quizzes', [...quizRecordsA(), quizRecordB()], COMPANY_A), ListRefusal);
  assert.throws(() => buildListRows('quizzes', quizRecordsA(), COMPANY_B), ListRefusal);

  // The read result may wrap the records in { records } — the read seam of F95.
  assert.deepEqual(buildListRows('pages', { records: pageRecordsA() }, COMPANY_A), pages);
});

test('F90-A1: Tests and Leads are built from stored records, latest revision and one row per outcome', () => {
  const tests = testRowsA();
  assert.deepEqual(
    tests.map((row) => [row.test_id, row.campaign, row.page_key, row.state, row.state_word]),
    [
      ['test-contracts-2', 'run-a', 'contracts', 'collecting', 'Running'],
      ['test-solo-1', 'run-a', 'solo', 'planned', 'Waiting for yes'],
      ['test-main-3', 'run-b', 'main', 'verified', 'Decided'],
      ['test-restored-4', 'run-b', 'restored-page', 'restored', 'Stopped'],
      ['test-unresolved-5', 'run-b', 'unresolved-page', 'unresolved', 'Stopped'],
    ],
    'one row per experiment at its latest revision, state in F90 words',
  );
  assert.ok(tests.every((row) => row.company_id === COMPANY_A));
  assert.equal(tests[1].title, 'B0 should move sign_ups: a shorter headline.');
  assert.equal(tests[0].idea, 'B3');

  const leads = leadRowsA();
  assert.deepEqual(
    leads.map((row) => [row.row_id, row.campaign, row.version_word, row.source, row.time]),
    [
      ['signup-2', 'run-a', 'Version B', 'google search', '2026-12-22T15:30:00Z'],
      ['signup-1', 'run-a', 'Version A', 'meta ad', '2026-12-22T14:00:00Z'],
      ['rec-3', 'run-a', 'Version A', 'newsletter', '2026-12-21T10:00:00Z'],
    ],
    'sign-ups only, newest first, counted once by outcome key, source from the stored source',
  );
  assert.ok(leads.every((row) => row.company_id === COMPANY_A));
  assert.equal(leads[0].contact_link, 'https://app.convertandflow.com/v2/location/loc-1/contacts/detail/contact-2');
  assert.equal(leads[2].contact_link, null);

  assert.throws(() => buildListRows('tests', [...experimentRecordsA(), experimentRecord({ id: 'test-b', run: 'run-b', state: 'planned', pageKey: 'solo', client: COMPANY_B })], COMPANY_A), ListRefusal);
  assert.throws(() => buildListRows('tests', experimentRecordsA(), COMPANY_B), ListRefusal);
  assert.throws(() => buildListRows('leads', [...leadRecordsA(), leadRecordB()], COMPANY_A), ListRefusal);
  assert.throws(() => buildListRows('leads', leadRecordsA(), COMPANY_B), ListRefusal);
});

test('F90-A1: search and filter work on all four lists, and the options come from the rows', () => {
  const pages = pageRowsA();
  assert.deepEqual(filterListRows(pages, { query: 'SOLO' }).map((row) => row.row_id), ['run-a:solo:A', 'run-a:solo:B']);
  assert.deepEqual(filterListRows(pages, { filter: { campaign: 'run-b' } }).map((row) => row.row_id), ['run-b:main:A']);
  assert.deepEqual(filterListRows(pages, { filter: { state: 'blocked' } }).map((row) => row.row_id), ['run-a:solo:B']);
  assert.deepEqual(
    filterListRows(pages, { query: 'solo', filter: { campaign: 'run-a', state: 'ready' } }).map((row) => row.row_id),
    ['run-a:solo:A'],
  );
  assert.deepEqual(listFilterOptions(pages), {
    campaigns: ['run-a', 'run-b'],
    states: [
      { value: 'blocked', label: 'Blocked' },
      { value: 'draft', label: 'Draft' },
      { value: 'ready', label: 'Ready' },
    ],
    sources: [],
  });

  const quizzes = quizRowsA();
  assert.deepEqual(filterListRows(quizzes, { query: 'track' }).map((row) => row.quiz_id), ['quiz-b-2']);
  assert.deepEqual(filterListRows(quizzes, { filter: { state: 'ready' } }).map((row) => row.quiz_id), ['quiz-a-1']);
  assert.deepEqual(filterListRows(quizzes, { filter: { campaign: 'run-b' } }).map((row) => row.quiz_id), ['quiz-c-3', 'quiz-b-2']);

  const tests = testRowsA();
  assert.deepEqual(filterListRows(tests, { query: 'clearer proof' }).map((row) => row.test_id), ['test-contracts-2']);
  assert.deepEqual(filterListRows(tests, { filter: { state: 'Stopped' } }).map((row) => row.test_id), ['test-restored-4', 'test-unresolved-5']);
  assert.deepEqual(filterListRows(tests, { filter: { campaign: 'run-a' } }).map((row) => row.test_id), ['test-contracts-2', 'test-solo-1']);
  assert.deepEqual(
    listFilterOptions(tests).states.map((option) => option.label),
    ['Waiting for yes', 'Running', 'Decided', 'Stopped'],
  );
  assert.deepEqual(filterListRows(tests, { query: 'nothing matches this' }), []);

  const leads = leadRowsA();
  assert.deepEqual(filterListRows(leads, { query: 'GOOGLE' }).map((row) => row.row_id), ['signup-2']);
  assert.deepEqual(filterListRows(leads, { filter: { source: 'meta ad' } }).map((row) => row.row_id), ['signup-1']);
  assert.deepEqual(filterListRows(leads, { filter: { campaign: 'run-b' } }), []);
  assert.deepEqual(listFilterOptions(leads).sources, ['google search', 'meta ad', 'newsletter']);
  // Search over the leads fields never matches a field the row does not carry.
  assert.deepEqual(filterListRows(leads, { query: PLANTED_EMAIL }), []);
  assert.deepEqual(filterListRows(leads, { query: PLANTED_NAME }), []);
});

test('F90-A1: every screen shows its controls while loading, then its rows, and each has a loading state', async () => {
  for (const entry of SCREENS) {
    const loadingHtml = htmlOf(createElement(entry.Component, {}));
    assert.ok(loadingHtml.includes(`data-list-kind="${entry.kind}"`), `${entry.kind}: list part drawn`);
    assert.ok(loadingHtml.includes('data-list-phase="loading"'), `${entry.kind}: loading phase`);
    assert.ok(loadingHtml.includes(entry.loading), `${entry.kind}: loading card label`);
    assert.ok(loadingHtml.includes('role="status"'), `${entry.kind}: loading announced`);
    assert.ok(loadingHtml.includes(`aria-label="${entry.search}"`), `${entry.kind}: search present while loading`);
    assert.ok(loadingHtml.includes('aria-label="Campaign"'), `${entry.kind}: campaign filter present`);
    assert.ok(loadingHtml.includes(`aria-label="${entry.secondLabel}"`), `${entry.kind}: second filter present`);

    const readyHtml = htmlOf(createElement(entry.Component, { records: entry.records, company_id: COMPANY_A }));
    assert.ok(readyHtml.includes('data-list-phase="ready"'), `${entry.kind}: rows phase`);
    assert.ok(!readyHtml.includes('data-list-phase="loading"'));
    assert.ok(readyHtml.includes(`>${LIST_LABELS[entry.kind]}<`), `${entry.kind}: heading`);
  }

  // The read seam: the signed-in company and the list kind go to F95's read.
  const calls: Array<{ kind: string; company_id: string }> = [];
  for (const entry of SCREENS) {
    const rows = await loadListRows(entry.kind, {
      company_id: COMPANY_A,
      read: async (request) => {
        calls.push(request);
        return entry.records;
      },
    });
    assert.ok(rows.length > 0, `${entry.kind}: rows returned through the read`);
  }
  assert.deepEqual(
    calls,
    SCREENS.map((entry) => ({ kind: entry.kind, company_id: COMPANY_A })),
    'the read is asked once per list for the signed-in company',
  );
  await assert.rejects(loadListRows('pages', { company_id: COMPANY_A }), ListRefusal);
  await assert.rejects(
    loadListRows('pages', { company_id: COMPANY_A, read: () => pageRecordsA().concat(pageRecordB()) }),
    ListRefusal,
  );
  await assert.rejects(
    loadListRows('pages', { company_id: COMPANY_A, read: () => Promise.reject(new Error('engine refused')) }),
    /engine refused/,
  );

  // Without a company handed in, the screen asks F96's session route.
  const sessionCalls: Array<{ url: string; init: RequestInit }> = [];
  const sessionFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sessionCalls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ company: { company_id: COMPANY_A } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  assert.equal(await fetchSignedInCompanyId(sessionFetch, false), COMPANY_A);
  assert.equal(sessionCalls[0].url, '/api/session');
  assert.equal((sessionCalls[0].init.headers as Record<string, string>)['x-fs-frame'], '0');
  assert.equal(sessionCalls[0].init.credentials, 'same-origin');
  assert.equal(await fetchSignedInCompanyId(sessionFetch, true), COMPANY_A);
  assert.equal((sessionCalls[1].init.headers as Record<string, string>)['x-fs-frame'], '1');
  assert.equal(sessionCalls[1].init.credentials, 'omit');
  const signedOutFetch = (async () =>
    new Response(JSON.stringify({ company: null }), { status: 200 })) as typeof fetch;
  await assert.rejects(fetchSignedInCompanyId(signedOutFetch, false), ListRefusal);
});

test('F90-A1: empty, no-match and error states on all four screens; a foreign record is refused with no data', () => {
  for (const entry of SCREENS) {
    const emptyHtml = htmlOf(createElement(entry.Component, { records: [], company_id: COMPANY_A }));
    assert.ok(emptyHtml.includes(`data-list-phase="empty"`), `${entry.kind}: empty phase`);
    assert.ok(emptyHtml.includes(LIST_EMPTY[entry.kind].title), `${entry.kind}: empty title`);
    assert.ok(emptyHtml.includes(LIST_EMPTY[entry.kind].description), `${entry.kind}: empty description`);
    assert.ok(emptyHtml.includes(`aria-label="${entry.search}"`), `${entry.kind}: search shown on empty`);

    const noMatchHtml = htmlOf(
      createElement(entry.Component, {
        records: entry.records,
        company_id: COMPANY_A,
        initial_query: 'zzz-nothing-matches',
      }),
    );
    assert.ok(noMatchHtml.includes(`data-list-phase="no-match"`), `${entry.kind}: no-match phase`);
    assert.ok(noMatchHtml.includes(LIST_NO_MATCH[entry.kind]), `${entry.kind}: no-match words`);

    const errorHtml = htmlOf(createElement(entry.Component, { load_error: 'The engine is not answering right now.' }));
    assert.ok(errorHtml.includes('data-list-phase="error"'), `${entry.kind}: error phase`);
    assert.ok(errorHtml.includes('role="alert"'));
    assert.ok(errorHtml.includes('The engine is not answering right now.'));
  }

  // Stored records of another company handed to company A: refused, error shown, nothing of company B leaks.
  const foreignPages = htmlOf(createElement(PagesScreen, { records: [pageRecordB()], company_id: COMPANY_A }));
  assert.ok(foreignPages.includes('data-list-phase="error"'));
  assert.ok(foreignPages.includes(LIST_LOAD_ERRORS.pages));
  for (const secretish of ['run-b:solo:A', 'Company B', COMPANY_B]) {
    assert.equal(foreignPages.includes(secretish), false, `foreign page record not shown: ${secretish}`);
  }
  const foreignLeads = htmlOf(createElement(LeadsScreen, { records: [leadRecordB()], company_id: COMPANY_A }));
  assert.ok(foreignLeads.includes('data-list-phase="error"'));
  for (const secretish of ['signup-b-1', 'company B source', COMPANY_B, PLANTED_NAME, PLANTED_EMAIL]) {
    assert.equal(foreignLeads.includes(secretish), false, `foreign lead record not shown: ${secretish}`);
  }
  // Without a company, stored records are refused too, never shown unscoped.
  const noCompany = htmlOf(createElement(PagesScreen, { records: pageRecordsA() }));
  assert.ok(noCompany.includes('data-list-phase="error"'));
  assert.equal(noCompany.includes('run-a:solo:A'), false);
});

test('F90-A1: the four page files mount their screens and the filters from the address only narrow', async () => {
  assert.equal(typeof pagesPage.default, 'function');
  assert.equal(typeof quizzesPage.default, 'function');
  assert.equal(typeof testsPage.default, 'function');
  assert.equal(typeof leadsPage.default, 'function');
  for (const [path, slot] of [
    ['/pages', 'screen:pages'],
    ['/quizzes', 'screen:quizzes'],
    ['/tests', 'screen:tests'],
    ['/leads', 'screen:leads'],
  ] as const) {
    assert.equal(matchAppRoute(path)?.slot, slot);
  }

  const pagesEl = await pagesPage.default({ searchParams: Promise.resolve({ campaign: 'run-b' }) });
  const pagesHtml = htmlOf(pagesEl);
  assert.ok(pagesHtml.includes('data-list-kind="pages"'));
  assert.ok(pagesHtml.includes('data-list-phase="loading"'));
  assert.ok(pagesHtml.includes('value="run-b"') && pagesHtml.includes('>run-b</option>'), 'the address campaign only offers a filter');
  assert.ok(!pagesHtml.includes('company_id'), 'the address never sets a company');

  const leadsEl = await leadsPage.default({ searchParams: Promise.resolve({}) });
  const leadsHtml = htmlOf(leadsEl);
  assert.ok(leadsHtml.includes('data-list-kind="leads"'));
  assert.ok(leadsHtml.includes('data-list-phase="loading"'));
});

// ---------------------------------------------------------------------------
// F90-A2 — opening a page or quiz leads to its editor, and a test row links
// to both of its versions.
// ---------------------------------------------------------------------------

test('F90-A2: page and quiz cards open their editors; the page-card slot takes page_ref and show_open', () => {
  const pages = pageRowsA();
  const quizzes = quizRowsA();

  const fallbackPages = htmlOf(createElement(PagesScreen, { records: pageRecordsA(), company_id: COMPANY_A }));
  const pageHref = pageEditorHref('run-a', 'run-a:solo:A');
  assert.equal(pages[0].href, pageHref);
  assert.ok(fallbackPages.includes(`href="${pageHref}"`), 'the fallback card opens the page editor');
  assert.ok(fallbackPages.includes('>Open<'));
  const pageRoute = matchAppRoute(new URL(pageHref, 'https://app.example.test').pathname);
  assert.equal(pageRoute?.slot, 'screen:editor');
  assert.deepEqual(pageRoute?.params, { campaign: 'run-a', page: 'run-a:solo:A' });
  assert.ok(fallbackPages.includes('run-a:solo:B'), 'each page card carries its own page reference');

  const fallbackQuizzes = htmlOf(createElement(QuizzesScreen, { records: quizRecordsA(), company_id: COMPANY_A }));
  const quizHref = quizEditorHref('quiz-a-1');
  assert.equal(quizzes[0].href, quizHref);
  assert.ok(fallbackQuizzes.includes(`href="${quizHref}"`));
  const quizRoute = matchAppRoute(new URL(quizHref, 'https://app.example.test').pathname);
  assert.equal(quizRoute?.slot, 'screen:quiz');
  assert.deepEqual(quizRoute?.params, { quiz_id: 'quiz-a-1' });

  // The F77 page-card slot: one mount per card, props page_ref and show_open, tested against a stand-in.
  const seen: Array<{ page_ref: string; show_open: boolean }> = [];
  const standIn = (props: { page_ref: string; show_open: boolean; kind?: string }) => {
    seen.push(props);
    return createElement(
      'a',
      { href: `/stand-in/${encodeURIComponent(props.page_ref)}`, 'data-stand-in': props.kind ?? 'page' },
      'Card',
    );
  };
  const pagesWithSlot = htmlOf(
    createElement(PagesScreen, {
      records: pageRecordsA(),
      company_id: COMPANY_A,
      page_card: (props) => standIn({ ...props, kind: 'page' }),
    }),
  );
  assert.deepEqual(seen, [
    { page_ref: 'run-a:solo:A', show_open: true, kind: 'page' },
    { page_ref: 'run-a:solo:B', show_open: true, kind: 'page' },
    { page_ref: 'run-b:main:A', show_open: true, kind: 'page' },
  ]);
  assert.equal((pagesWithSlot.match(/data-slot="page-card"/g) ?? []).length, 3, 'one page-card mount per page');
  assert.ok(pagesWithSlot.includes('id="fs-slot-page-card"'));
  assert.ok(pagesWithSlot.includes('data-page-ref="run-a:solo:A"'));
  assert.ok(pagesWithSlot.includes('href="/stand-in/run-a%3Asolo%3AA"'));
  assert.equal(pagesWithSlot.includes('data-card-kind='), false, 'the stand-in replaces the fallback card');

  seen.length = 0;
  const quizzesWithSlot = htmlOf(
    createElement(QuizzesScreen, {
      records: quizRecordsA(),
      company_id: COMPANY_A,
      page_card: (props) => standIn({ ...props, kind: 'quiz' }),
    }),
  );
  assert.deepEqual(
    seen.map((props) => props.page_ref),
    ['quiz-a-1', 'quiz-c-3', 'quiz-b-2'],
    'a quiz card is named by its stored quiz id',
  );
  assert.ok(seen.every((props) => props.show_open === true));
  assert.ok(quizzesWithSlot.includes('href="/stand-in/quiz-a-1"'));
});

test('F90-A2: a test row links to both of its versions, and each link opens the editor on that version', () => {
  const tests = testRowsA();
  const contracts = tests.find((row) => row.test_id === 'test-contracts-2') as TestListRow;
  assert.deepEqual(contracts.versions, [
    {
      version: 'A',
      version_name: 'Version A',
      revision: 1,
      page_ref: 'run-a:contracts:A',
      href: pageEditorHref('run-a', 'run-a:contracts:A'),
    },
    {
      version: 'B',
      version_name: 'Version B',
      revision: 1,
      page_ref: 'run-a:contracts:B',
      href: pageEditorHref('run-a', 'run-a:contracts:B'),
    },
  ]);
  assert.equal(contracts.versions[0].page_ref, pageRefFor('run-a', 'contracts', 'A'));

  const solo = tests.find((row) => row.test_id === 'test-solo-1') as TestListRow;
  assert.equal(solo.versions[0].revision, 2);
  assert.equal(solo.versions[1].revision, 1);

  const html = htmlOf(createElement(TestsScreen, { records: experimentRecordsA(), company_id: COMPANY_A }));
  for (const version of contracts.versions) {
    assert.ok(html.includes(`href="${version.href}"`), `${version.version_name} is linked`);
    assert.ok(html.includes(`${version.version_name} · revision ${version.revision}`));
    const route = matchAppRoute(new URL(version.href, 'https://app.example.test').pathname);
    assert.equal(route?.slot, 'screen:editor');
    assert.equal(route?.params.campaign, 'run-a');
    assert.equal(route?.params.page, version.page_ref);
  }
  assert.equal((html.match(/data-version="A"/g) ?? []).length, tests.length);
  assert.equal((html.match(/data-version="B"/g) ?? []).length, tests.length);
});

// ---------------------------------------------------------------------------
// F90-A3 — the Leads list shows no name, email address or phone number: only
// the campaign, version, source, time and the link to Convert & Flow.
// ---------------------------------------------------------------------------

test('F90-A3: a lead row shows only campaign, version, source, time and the Convert & Flow link', () => {
  const rows = leadRowsA();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.deepEqual(
      Object.keys(row).sort(),
      ['campaign', 'company_id', 'contact_link', 'list_kind', 'row_id', 'source', 'time', 'version', 'version_word'],
      'a lead row keeps the five shown fields and opaque ids only',
    );
    assert.equal(leadRowSchema.safeParse({ ...row, name: PLANTED_NAME }).success, false, 'a row schema refuses a name field');
    assert.equal(leadRowSchema.safeParse({ ...row, email: PLANTED_EMAIL }).success, false, 'a row schema refuses an email field');
    assert.equal(leadRowSchema.safeParse({ ...row, phone: PLANTED_PHONE }).success, false, 'a row schema refuses a phone field');
  }

  const html = htmlOf(createElement(LeadsScreen, { records: leadRecordsA(), company_id: COMPANY_A }));
  const listStart = html.indexOf('data-list-kind="leads"');
  const rowStart = html.indexOf('data-lead-key="signup-2"');
  assert.ok(listStart >= 0 && rowStart > listStart);
  const rowEnd = html.indexOf('</li>', rowStart);
  const firstRow = html.slice(rowStart, rowEnd);
  assert.deepEqual(
    [...firstRow.matchAll(/data-field="([a-z]+)"/g)].map((match) => match[1]),
    ['campaign', 'version', 'source', 'time', 'link'],
    'the row draws exactly the five allowed fields',
  );
  assert.ok(firstRow.includes('>run-a<'));
  assert.ok(firstRow.includes('>Version B<'));
  assert.ok(firstRow.includes('>google search<'));
  assert.ok(firstRow.includes('dateTime="2026-12-22T15:30:00Z"'));
  assert.ok(firstRow.includes('href="https://app.convertandflow.com/v2/location/loc-1/contacts/detail/contact-2"'));
  assert.ok(firstRow.includes('Open in Convert &amp; Flow'));
  assert.ok(firstRow.includes('target="_blank"'));
  assert.ok(firstRow.includes('rel="noopener noreferrer"'));
  assert.equal(/<input|<select|<img|<textarea/.test(firstRow), false, 'no other control or field in a lead row');

  const noLinkRow = html.slice(html.indexOf('data-lead-key="rec-3"'), html.indexOf('data-lead-key="rec-3"') + 900);
  assert.ok(noLinkRow.includes('No link stored.'), 'a lead with no stored link says so, never invents one');

  // A lead row never carries a personal field, even when the raw record has one.
  const json = JSON.stringify(rows);
  for (const personal of [PLANTED_NAME, PLANTED_EMAIL, PLANTED_PHONE]) {
    assert.equal(json.includes(personal), false);
  }
  assert.equal(rows.some((row) => isLeadRow(row) && 'email' in row), false);
});

test('F90-A3: a sign-up line exactly as the engine stores it links to its contact in Convert & Flow', () => {
  // Every field of the engine's assignment_outcome.json and no other, as its Counting.sign_up writes them.
  const line = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'workspace-a',
    location_id: 'location-a',
    run_id: 'run-a',
    record_id: 'registration:reg-1:confirmed',
    record_type: 'outcome',
    unit_id: 'contact-1',
    experiment_id: null,
    arm: 'A',
    assigned_at: null,
    consent: 'granted',
    release_id: null,
    page_key: 'solo',
    audience_tag: 'solo',
    event_source: 'convert_and_flow',
    first_source: null,
    latest_source: null,
    provider_key: 'submission-1',
    outcome_key: 'reg-1',
    outcome_kind: 'registration',
    event_at: '2026-12-22T14:00:00Z',
    arrived_at: '2026-12-22T14:01:00Z',
    status: 'confirmed',
    value: null,
    environment: 'live',
  };
  const linkOf = (record: Row) => (buildListRows('leads', [record], COMPANY_A) as LeadListRow[])[0].contact_link;
  assert.equal(linkOf(line), 'https://app.convertandflow.com/v2/location/location-a/contacts/detail/contact-1');
  assert.equal(linkOf({ ...line, event_source: 'meta' }), null, 'a visitor another system reported is no contact');
});

// ---------------------------------------------------------------------------
// F90-A4 — a test's state and decision line are the engine's own words from
// stored records; the app computes no result.
// ---------------------------------------------------------------------------

test('F90-A4: every engine test state reads as one of the four words, from stored state alone', () => {
  assert.deepEqual([...ENGINE_TEST_STATES], [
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
  ]);
  const allowed = new Set(['Waiting for yes', 'Running', 'Decided', 'Stopped']);
  for (const state of ENGINE_TEST_STATES) {
    assert.ok(allowed.has(TEST_STATE_WORDS[state]), `${state} reads as one of F90's four words`);
    const rows = buildListRows(
      'tests',
      [experimentRecord({ id: `test-${state}`, run: 'run-a', state, pageKey: 'solo', idea: 'B3' })],
      COMPANY_A,
    ) as TestListRow[];
    assert.equal(rows[0].state, state, 'the stored engine state is kept verbatim');
    assert.equal(rows[0].state_word, TEST_STATE_WORDS[state]);
    assert.equal(rows[0].decision_line, null, 'no stored decision means no invented decision line');
  }
  assert.equal(TEST_STATE_WORDS.planned, 'Waiting for yes');
  assert.equal(TEST_STATE_WORDS.collecting, 'Running');
  assert.equal(TEST_STATE_WORDS.verified, 'Decided');
  assert.equal(TEST_STATE_WORDS.restored, 'Stopped');
  assert.equal(TEST_STATE_WORDS.unresolved, 'Stopped');

  const html = htmlOf(createElement(TestsScreen, { records: experimentRecordsA(), company_id: COMPANY_A }));
  for (const row of testRowsA()) {
    assert.ok(html.includes(`data-test-id="${row.test_id}"`), `${row.test_id} drawn`);
    assert.ok(html.includes(`data-engine-state="${row.state}"`), `${row.test_id} keeps the stored state`);
    assert.ok(html.includes(`>${row.state_word}<`), `${row.test_id} shows its state word`);
  }
});

test('F90-A4: the decision line is the stored decision reason word for word; no result is worked out', () => {
  const rows = testRowsA();
  const contracts = rows.find((row) => row.test_id === 'test-contracts-2') as TestListRow;
  assert.equal(contracts.decision_line, 'The gap narrowed inside the interval.', 'the latest stored decision wins');
  assert.equal(contracts.decision_verdict, 'inconclusive');
  assert.equal(contracts.updated_at, '2026-12-23T08:00:00Z');

  const main = rows.find((row) => row.test_id === 'test-main-3') as TestListRow;
  assert.equal(main.decision_line, 'Version B won and became the new Version A.');
  assert.equal(main.decision_verdict, 'recommend_b');
  const restored = rows.find((row) => row.test_id === 'test-restored-4') as TestListRow;
  assert.equal(restored.decision_line, 'Version A stayed; the gain was inside the noise.');
  assert.equal(restored.state_word, 'Stopped');

  // The same stored decision with different outcome numbers gives the very same row:
  // the app reads no calculated result and computes none of its own.
  const base = experimentRecord({
    id: 'test-same',
    run: 'run-a',
    state: 'verified',
    pageKey: 'solo',
    idea: 'B3',
    decision: decisionRecord({
      id: 'dec-same',
      experimentId: 'test-same',
      verdict: 'recommend_b',
      reason: 'Version B won on sign-ups with quality holding.',
      decidedAt: '2026-12-22T16:00:00Z',
      numbers: OUTCOME_NUMBERS_ONE,
    }),
  });
  const sameOtherNumbers = {
    ...base,
    decision: {
      ...(base.decision as Row),
      number_verdict: OUTCOME_NUMBERS_TWO,
    },
  };
  const withOne = buildListRows('tests', [base], COMPANY_A);
  const withTwo = buildListRows('tests', [sameOtherNumbers], COMPANY_A);
  assert.deepEqual(withOne, withTwo, 'different outcome numbers never change a row');
  assert.equal((withOne[0] as TestListRow).decision_line, 'Version B won on sign-ups with quality holding.');

  const html = htmlOf(createElement(TestsScreen, { records: experimentRecordsA(), company_id: COMPANY_A }));
  assert.ok(html.includes('>The gap narrowed inside the interval.<'), 'decision reason drawn word for word');
  assert.ok(html.includes('>Version B won and became the new Version A.<'));
  // The numbers in the stored number_verdict never reach the screen or a row.
  for (const number of ['987654321', '123456789', '876543210', '0.026178', '0.052333', '4242']) {
    assert.equal(html.includes(number), false, `calculated number ${number} is not shown`);
    assert.equal(JSON.stringify(rows).includes(number), false, `calculated number ${number} is not kept`);
  }
  const source = readFileSync(join(srcDir, 'lib/lists.ts'), 'utf8');
  for (const computed of ['number_verdict', 'difference_points', 'interval_points', 'sign_up_rate']) {
    assert.equal(source.includes(computed), false, `lists.ts does not read ${computed}`);
  }
  const listSource = readFileSync(join(srcDir, 'components/lists/FunnelsList.tsx'), 'utf8');
  for (const computed of ['number_verdict', 'difference_points', 'interval_points', 'Math.']) {
    assert.equal(listSource.includes(computed), false, `FunnelsList.tsx does not compute ${computed}`);
  }
});

// ---------------------------------------------------------------------------
// F90-A5 — all four lists work at 390 pixels wide and by keyboard.
// ---------------------------------------------------------------------------

test('F90-A5: controls are native, labelled and in reading order, with a focus ring and a 390px layout', () => {
  for (const entry of SCREENS) {
    const html = htmlOf(createElement(entry.Component, { records: entry.records, company_id: COMPANY_A }));
    const searchAt = html.indexOf(`aria-label="${entry.search}"`);
    const campaignAt = html.indexOf('aria-label="Campaign"');
    const secondAt = html.indexOf(`aria-label="${entry.secondLabel}"`);
    const firstRowAt = html.indexOf('data-list-kind="' + entry.kind + '"') >= 0
      ? Math.min(
          ...['data-row-id=', 'data-test-id=', 'data-lead-key=']
            .map((marker) => html.indexOf(marker))
            .filter((at) => at >= 0),
        )
      : -1;
    assert.ok(searchAt >= 0, `${entry.kind}: search control`);
    assert.ok(campaignAt > searchAt, `${entry.kind}: campaign filter after search`);
    assert.ok(secondAt > campaignAt, `${entry.kind}: ${entry.secondLabel} filter after campaign`);
    assert.ok(firstRowAt > secondAt, `${entry.kind}: rows after the controls`);
    assert.ok(html.includes('<input type="search"'), `${entry.kind}: native search input`);
    assert.equal((html.match(/<select /g) ?? []).length, 2, `${entry.kind}: two native selects`);
    assert.equal(/tabindex="[0-9]+"/i.test(html), false, `${entry.kind}: no positive tabindex`);
    assert.equal(/<a\s(?![^>]*\bhref=)/.test(html), false, `${entry.kind}: every link has an href`);
    assert.equal(/outline\s*:\s*none/i.test(html), false, `${entry.kind}: focus outline never removed inline`);
  }

  assert.ok(LISTS_CSS.includes('@media (max-width: 767px)'), 'phone layout');
  assert.ok(LISTS_CSS.includes('repeat(2, minmax(0, 1fr))'), 'cards go two across at phone width');
  assert.ok(LISTS_CSS.includes('overflow-wrap: anywhere'), 'long words wrap');
  assert.ok(LISTS_CSS.includes('flex-wrap: wrap'), 'controls and rows wrap');
  assert.ok(LISTS_CSS.includes('min-width: 0'), 'nothing forces a sideways scroll');
  assert.equal(/outline\s*:\s*none/i.test(LISTS_CSS), false, 'no rule removes the focus ring');
  assert.equal(LISTS_CSS.includes('white-space: nowrap'), false, 'no nowrap on list text');
  for (const match of LISTS_CSS.matchAll(/(?:^|[{;\s])(width|min-width)\s*:\s*(\d+)px/g)) {
    assert.ok(Number(match[2]) <= 320, `fixed ${match[1]} ${match[2]}px fits a 390-pixel screen`);
  }
  const globals = readFileSync(join(srcDir, 'app/globals.css'), 'utf8');
  assert.ok(globals.includes(':focus-visible'), 'the shared focus rule exists');
  assert.ok(globals.includes('outline: 2px solid var(--fs-focus)'), 'the shared focus ring is visible');
});

// ---------------------------------------------------------------------------
// F90-A6 — after the Leads list is opened with stand-in data, no table, file,
// log or event of the app holds a lead's name or email (a test searches).
// ---------------------------------------------------------------------------

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

test('F90-A6: opening the Leads list with stand-in data leaves no name or email in a table, file, log or event', () => {
  const raw = leadRecordsA();
  assert.equal(JSON.stringify(raw).includes(PLANTED_NAME), true, 'the stand-in records really carry a name');
  assert.equal(JSON.stringify(raw).includes(PLANTED_EMAIL), true, 'the stand-in records really carry an email');

  // Capture everything the app could log while reading and drawing the list.
  const logged: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const saved = methods.map((name) => console[name]);
  for (const name of methods) {
    console[name] = (...args: unknown[]) => {
      logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    };
  }
  let rows: LeadListRow[];
  let html: string;
  try {
    rows = buildListRows('leads', raw, COMPANY_A) as LeadListRow[];
    html = htmlOf(createElement(LeadsScreen, { records: raw, company_id: COMPANY_A }));
  } finally {
    methods.forEach((name, index) => {
      console[name] = saved[index];
    });
  }

  assert.ok(html.includes('data-lead-key="signup-1"'), 'the leads list was opened with the stand-in data');
  assert.ok(rows.length >= 2);

  // 1. The rows and the rendered list hold none of the personal details or their field names.
  const rowJson = JSON.stringify(rows);
  for (const personal of [PLANTED_NAME, PLANTED_EMAIL, PLANTED_PHONE]) {
    assert.equal(rowJson.includes(personal), false, 'no row holds the personal value');
    assert.equal(html.includes(personal), false, 'the rendered list shows no personal value');
  }
  for (const field of ['"name"', '"email"', '"phone"', '"contact_name"']) {
    assert.equal(rowJson.includes(field), false, `no row keeps the field ${field}`);
  }
  const rowKeys = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) rowKeys.add(key);
  assert.deepEqual([...rowKeys].sort(), [
    'campaign',
    'company_id',
    'contact_link',
    'list_kind',
    'row_id',
    'source',
    'time',
    'version',
    'version_word',
  ]);

  // 2. No log line holds a personal detail.
  const allLogged = logged.join('\n');
  for (const personal of [PLANTED_NAME, PLANTED_EMAIL, PLANTED_PHONE]) {
    assert.equal(allLogged.includes(personal), false, 'nothing was logged');
  }

  // 3. No table of the app has a place for a lead's name or email.
  assert.equal(CORE_TABLES.some((entry) => /lead|contact/i.test(entry.table)), false);
  const migration = readFileSync(join(repoRoot, 'supabase/migrations/0001_core.sql'), 'utf8');
  assert.equal(/create table[^;]*(lead|contact)/i.test(migration), false, 'no leads or contacts table');

  // 4. Search every app source, database, engine and doc file for the planted values.
  const appFiles = [
    ...walkFiles(srcDir),
    ...walkFiles(join(repoRoot, 'supabase')),
    ...walkFiles(join(repoRoot, 'engine')),
    ...walkFiles(join(repoRoot, 'docs')),
  ].filter((file) => /\.(ts|tsx|js|mjs|cjs|css|sql|py|md|json|yml|yaml|html)$/.test(file));
  assert.ok(appFiles.length >= 20, 'searched the app files');
  const hits: string[] = [];
  for (const file of appFiles) {
    const text = readFileSync(file, 'utf8');
    for (const personal of [PLANTED_NAME, PLANTED_EMAIL, PLANTED_PHONE]) {
      if (text.includes(personal)) hits.push(`${relative(repoRoot, file)}: ${personal}`);
    }
  }
  assert.deepEqual(hits, [], 'no file of the app holds the lead name, email or phone');
});

// ---------------------------------------------------------------------------
// The company wall, count-once and the shared part for F91.
// ---------------------------------------------------------------------------

test('F90 U2/U14: every list refuses another company’s records and renders no data from them', () => {
  for (const kind of LIST_KINDS) {
    assert.throws(() => buildListRows(kind, [pageRecordB()], COMPANY_A), ListRefusal, `${kind}: foreign record refused`);
  }
  assert.throws(() => buildListRows('pages', pageRecordsA(), 'not a company!'), ListRefusal);
  assert.throws(() => buildListRows('pages', 'not records', COMPANY_A), ListRefusal);

  // A rogue source handing back company B's records is refused by the loader.
  const rogue = async () => ({ records: [pageRecordB()] });
  assert.throws(() => buildListRows('pages', { records: [pageRecordB()] }, COMPANY_A), ListRefusal);
  return assert.rejects(loadListRows('pages', { company_id: COMPANY_A, read: rogue }), (error: unknown) => {
    assert.ok(error instanceof ListRefusal);
    assert.equal(error.message.includes('Company B'), false);
    assert.equal(error.message.includes('run-b:solo:A'), false);
    return true;
  });
});

test('F90 U4: sign-ups are counted once by outcome key and listed newest first', () => {
  const rows = leadRowsA();
  assert.equal(rows.filter((row) => row.row_id === 'signup-1').length, 1, 'the repeated outcome is counted once');
  assert.equal(rows.length, 3, 'bookings and assignments are not leads');
  const times = rows.map((row) => row.time);
  assert.deepEqual([...times].sort().reverse(), times, 'newest first');
  assert.ok(rows.every((row) => row.list_kind === 'leads'));

  // Two reports of the same business result, different record ids, one row; the newest arrival wins.
  const first = registrationOutcome({
    recordId: 'dup-a',
    outcomeKey: 'signup-dup',
    eventAt: '2026-12-22T12:00:00Z',
    arrivedAt: '2026-12-22T12:01:00Z',
    firstSource: 'first report source',
  });
  const second = registrationOutcome({
    recordId: 'dup-b',
    outcomeKey: 'signup-dup',
    eventAt: '2026-12-22T12:00:00Z',
    arrivedAt: '2026-12-22T12:09:00Z',
    firstSource: 'newer report source',
  });
  const one = buildListRows('leads', [first, second], COMPANY_A) as LeadListRow[];
  assert.equal(one.length, 1);
  assert.equal(one[0].source, 'newer report source');
  assert.deepEqual(buildListRows('leads', [second, first], COMPANY_A), one, 'input order never changes the row');
});

test('F90: the shared list part serves F91’s funnels-list slot with plain rows, search and safe links', () => {
  const genericRows: GenericListRow[] = [
    {
      row_id: 'ad-1',
      title: 'Spring ad',
      detail: 'Campaign run-a',
      href: '/ads?campaign=run-a',
      campaign: 'run-a',
      state_word: 'On',
    },
    {
      row_id: 'ad-2',
      title: 'Unsafe link row',
      detail: 'Campaign run-b',
      href: 'javascript:alert(1)',
      campaign: 'run-b',
      state_word: 'Paused',
    },
  ];
  const html = htmlOf(
    createElement(FunnelsList, {
      list_kind: 'ads',
      rows: genericRows,
      initial_query: 'spring',
      initial_filter: { campaign: 'run-a', state: 'On' },
    }),
  );
  assert.ok(html.includes('data-list-kind="ads"'));
  assert.ok(html.includes('>Ads<'));
  assert.ok(html.includes('>Spring ad<'));
  assert.ok(html.includes('href="/ads?campaign=run-a"'));
  assert.equal(html.includes('Unsafe link row'), false, 'search and filter narrow plain rows too');
  assert.ok(html.includes('aria-label="Search ads"'));
  assert.ok(html.includes('aria-label="Campaign"'));
  assert.ok(html.includes('aria-label="State"'));

  const unsafe = htmlOf(createElement(FunnelsList, { list_kind: 'ads', rows: genericRows }));
  assert.ok(unsafe.includes('Unsafe link row'));
  assert.equal(unsafe.includes('javascript:'), false, 'a row link outside the app or https is never drawn');

  const empty = htmlOf(createElement(FunnelsList, { list_kind: 'ads', rows: [] }));
  assert.ok(empty.includes('No ads yet'));
});

test('F90 U8: no F90 file writes an operator or user-home path, and the owned paths hold the work', () => {
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  const owned = [
    ...walkFiles(join(srcDir, 'app/pages')),
    ...walkFiles(join(srcDir, 'app/quizzes')),
    ...walkFiles(join(srcDir, 'app/tests')),
    ...walkFiles(join(srcDir, 'app/leads')),
    ...walkFiles(join(srcDir, 'components/lists')),
    join(srcDir, 'lib/lists.ts'),
  ].filter((file) => /\.(ts|tsx)$/.test(file));
  assert.ok(owned.length >= 8, 'the F90 source files are present');
  for (const file of owned) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(volumeRoot), false, `${relative(repoRoot, file)} has no volume path`);
    assert.equal(text.includes(homeRoot), false, `${relative(repoRoot, file)} has no home path`);
  }
  // Pages, Quizzes, Tests and Leads each have a route file; the label words are the spec's.
  assert.ok(existsSync(join(srcDir, 'app/pages/page.tsx')));
  assert.ok(existsSync(join(srcDir, 'app/quizzes/page.tsx')));
  assert.ok(existsSync(join(srcDir, 'app/tests/page.tsx')));
  assert.ok(existsSync(join(srcDir, 'app/leads/page.tsx')));
  assert.deepEqual(
    LIST_KINDS.map((kind) => LIST_LABELS[kind]),
    ['Pages', 'Quizzes', 'Tests', 'Leads'],
  );
  assert.ok(isListKind('tests'));
  assert.equal(isListKind('ads'), false);
  assert.deepEqual(PAGE_LIST_STATES, ['draft', 'ready', 'blocked']);
  assert.equal(isPageRow(pageRowsA()[0]), true);
  assert.equal(isQuizRow(quizRowsA()[0]), true);
  assert.equal(isTestRow(testRowsA()[0]), true);
  assert.equal(isLeadRow(leadRowsA()[0]), true);
});
