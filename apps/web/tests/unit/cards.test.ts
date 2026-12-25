import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { approvalKindSchema, approvalSchema } from '../../src/lib/contract/cloud';
import {
  CARD_EMPTY_WORDS,
  CARD_KINDS,
  CARD_STATE_WORDS,
  PHASE_ONE_APPROVAL_KINDS,
  approvalActionWords,
  approvalDecisionWords,
  approvalTargetWords,
  moneyWords,
  buildAudienceConfirmation,
  cardKindWord,
  classifyCard,
  copyTextExact,
  decideApprovalRequest,
  dedupeLinks,
  formatTileValue,
  isKnownCardKind,
  isLookedAt,
  lookWords,
  pageStateWord,
  plainTextFor,
  sendAudienceConfirmation,
  timeWords,
  toPageCardView,
  type ApprovalDecision,
  type ApprovalRecord,
  type ApprovalViewer,
  type AudienceCardPayload,
  type AudienceDecisions,
  type CardKind,
  type DesignPayload,
  type HistoryListPayload,
  type LinksPayload,
  type MapPayload,
  type PageCardPayload,
  type PageCardView,
  type PicturePayload,
  type QuizCardPayload,
  type QuizStepsPayload,
  type ReportCardPayload,
  type StoppedPayload,
  type StoredCardEvent,
  type StoredCardState,
  type TableCardPayload,
  type TileRequestPayload,
  type VersionsListPayload,
} from '../../src/lib/cards';
import type { TileData } from '../../src/lib/contract/tiles';
import { ApprovalCardView } from '../../src/components/cards/ApprovalCard';
import { AudienceBody } from '../../src/components/cards/AudienceCard';
import { LinksBody } from '../../src/components/cards/LinksCard';
import { NumbersBody } from '../../src/components/cards/NumbersCard';
import { PageCard, PageCardRow, PageChip, type PageCardRowProps } from '../../src/components/cards/PageCard';
import { ResultCard } from '../../src/components/cards/ResultCard';
import { ThreadCards } from '../../src/components/cards/ThreadCards';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const fixturesDir = resolve(here, '../fixtures');
const cardsSrcDir = resolve(webRoot, 'src/components/cards');
const cardsLibFile = resolve(webRoot, 'src/lib/cards.ts');

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), 'utf8')) as T;
}

const FIX = {
  picture: readFixture<PicturePayload>('picture-card'),
  stopped: readFixture<StoppedPayload>('stopped-card'),
  links: readFixture<LinksPayload>('links'),
  design: readFixture<DesignPayload>('design'),
  block_map: readFixture('block-map'),
  history_list: readFixture<HistoryListPayload>('history-list'),
  versions_list: readFixture<VersionsListPayload>('versions-list'),
  map: readFixture<MapPayload>('map'),
  tile_data: readFixture<TileData>('tile-data'),
  tile_request: readFixture<TileRequestPayload>('tile-request'),
  quiz_steps: readFixture<QuizStepsPayload>('quiz-steps'),
  approval: approvalSchema.parse(readFixture('approval')) as ApprovalRecord,
};

const PAGE_PAYLOAD: PageCardPayload = {
  page_id: 'run-a:solo:A',
  page_name: 'Solo owners page',
  campaign_run_id: 'run-a',
  state: 'draft',
  layout_name: 'Split hero',
  art_direction: 'Warm and direct',
  picture_ref: 'media_page_small',
  narrow_picture_ref: 'media_page_phone',
  wide_picture_ref: 'media_page_desktop',
  look: { look: 'passed', look_lines: [] },
};

const QUIZ_PAYLOAD: QuizCardPayload = {
  quiz_id: 'quiz_demo_1',
  quiz_name: 'Which cake are you',
  state: 'waiting_for_yes',
  picture_ref: 'media_quiz_small',
  narrow_picture_ref: null,
  wide_picture_ref: null,
  look: { look: 'blocked', look_lines: ['Headline contrast failed.'] },
};

const TABLE_PAYLOAD: TableCardPayload = {
  caption: 'Pages by state',
  columns: ['Page', 'State'],
  rows: [
    ['Solo owners page', 'Draft'],
    ['Creators page', 'Live'],
  ],
};

const AUDIENCE_PAYLOAD: AudienceCardPayload = {
  rows: [
    { row_key: 'audience_solo', audience_name: 'Solo owners' },
    { row_key: 'audience_creators', audience_name: 'Creators' },
  ],
};

// The engine's own card contents (card_event.json, phase_one_content).
const AUDIENCE_PLAN_CONTENT = {
  audiences: [
    { name: 'Solo owners', tag: 'solo', reason: 'Half of the buyers.' },
    { name: 'Creators', tag: 'creators', reason: 'They ask for it most.' },
  ],
};
const AD_CONTENT = { text: 'Two ads are written.', lines: ['Learn in one evening', 'Book your seat'] };

const REPORT_PAYLOAD: ReportCardPayload = {
  title: 'Weekly report',
  summary: 'Stored summary.',
  lines: ['Sign-ups rose.', 'Spend was flat.'],
};

const PAYLOAD_FOR: Record<CardKind, unknown> = {
  picture: FIX.picture,
  page: PAGE_PAYLOAD,
  quiz: QUIZ_PAYLOAD,
  table: TABLE_PAYLOAD,
  audience: AUDIENCE_PAYLOAD,
  audience_plan: AUDIENCE_PLAN_CONTENT,
  ad: AD_CONTENT,
  report: REPORT_PAYLOAD,
  approval: FIX.approval,
  numbers: FIX.tile_data,
  tile_data: FIX.tile_data,
  links: FIX.links,
  design: FIX.design,
  stopped: FIX.stopped,
  block_map: FIX.block_map,
  history_list: FIX.history_list,
  versions_list: FIX.versions_list,
  map: FIX.map,
  tile_request: FIX.tile_request,
  quiz_steps: FIX.quiz_steps,
};

const FINISHED_MARKERS: Record<CardKind, string[]> = {
  picture: ['Evening class cover', 'Open larger', 'Download', '1200 by 800 pixels, 184320 bytes'],
  page: ['Solo owners page', 'Draft', 'Look: passed', 'Split hero', 'Warm and direct'],
  quiz: ['Which cake are you', 'Waiting for yes', 'Look: blocked', 'Headline contrast failed.'],
  table: ['Pages by state', 'Creators page'],
  audience: ['Solo owners', 'Creators', 'Keep', 'Change', 'Drop', 'Confirm the set'],
  audience_plan: ['Solo owners', 'Half of the buyers.', 'Creators', 'Keep', 'Change', 'Drop', 'Confirm the set'],
  ad: ['Two ads are written.', 'Learn in one evening', 'Book your seat'],
  report: ['Weekly report', 'Sign-ups rose.'],
  approval: ['Publish the page for solo owners', 'https://www.example.com/solo', 'Look: passed', 'Look: round 2 of 3'],
  numbers: ['Outcome ledger (F36)', 'not counted', 'Solo owners'],
  tile_data: ['Outcome ledger (F36)', 'not counted', 'Solo owners'],
  links: ['https://www.example.com/solo?aud=solo', 'solo', 'Copy'],
  design: ['Not brought in', 'A working layout', 'Font files', 'Colour'],
  stopped: ['Stopped', 'Already finished', 'Could not be stopped', 'Saved the draft page'],
  block_map: ['Section', 'block_heading_1', 'run-a:solo:A'],
  history_list: ['Revision 3', 'Moved the pictures section up', 'Owner in the app'],
  versions_list: ['Version B', 'Waiting for yes', 'Original', 'Test'],
  map: ['Audience page: solo owners', 'Answer: Yes', 'No picture stored'],
  tile_request: ['Sign-ups by audience, last 7 days', 'Sign-ups by Audience'],
  quiz_steps: ['Question one', 'Question two', 'No picture stored.'],
};

function renderResult(props: Parameters<typeof ResultCard>[0]): string {
  return renderToStaticMarkup(createElement(ResultCard, props));
}

function cardEvent(
  kind: string,
  state: StoredCardState,
  payload?: unknown,
  extra: Partial<StoredCardEvent> = {},
): StoredCardEvent {
  return {
    event_id: `evt_${kind}_${state}`,
    card_kind: kind,
    state,
    ...(payload === undefined ? {} : { payload }),
    ...extra,
  };
}

const OWNER: ApprovalViewer = { id: 'owner_demo', role: 'owner' };
const MEMBER: ApprovalViewer = { id: 'member_demo', role: 'member' };
const SUPPORT: ApprovalViewer = { id: 'support_demo', role: 'support' };

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// F77-A1 — every card comes from a stored event or record; an unknown kind is
// plain text, never dropped and never guessed.
// ---------------------------------------------------------------------------

test('F77-A1: an unknown card kind is plain text, never dropped, never guessed, even with a structured payload', () => {
  const withText: StoredCardEvent = {
    event_id: 'evt_unknown_text',
    card_kind: 'mystery_card',
    state: 'finished',
    text: 'Stored words from a kind this build does not know.',
    payload: { ignored: true },
  };
  assert.equal(isKnownCardKind('mystery_card'), false);
  const classified = classifyCard(withText);
  assert.equal(classified.known, false);
  assert.equal(classified.kind, 'mystery_card');
  assert.equal(classified.plainText, 'Stored words from a kind this build does not know.');
  const textHtml = renderResult({ event: withText });
  assert.ok(textHtml.includes('Stored words from a kind this build does not know.'));
  assert.ok(textHtml.includes('data-card-kind="mystery_card"'));
  assert.ok(textHtml.includes('data-plain-text="true"'));
  assert.equal(textHtml.includes('data-approval-id'), false, 'an unknown kind is never guessed as an approval');
  assert.equal(textHtml.includes('data-page-id'), false, 'an unknown kind is never guessed as a page');

  // Defect F77-D2: a structured payload with no text, lines or title must be
  // shown as plain text (its stored JSON), never classified empty or dropped.
  const structuredPayload = { rows: [{ row_key: 'a', count: 3 }], nested: { ok: true } };
  const structured: StoredCardEvent = {
    event_id: 'evt_unknown_structured',
    card_kind: 'mystery_card',
    state: 'finished',
    payload: structuredPayload,
  };
  const structuredInfo = classifyCard(structured);
  assert.equal(structuredInfo.state, 'finished');
  assert.equal(structuredInfo.plainText, JSON.stringify(structuredPayload));
  assert.ok(structuredInfo.plainText.includes('"count":3'));
  const structuredHtml = renderResult({ event: structured });
  const escapedJson = JSON.stringify(structuredPayload).replace(/"/g, '&quot;');
  assert.ok(
    structuredHtml.includes(escapedJson) || structuredHtml.includes(JSON.stringify(structuredPayload)),
    'the stored payload is rendered as plain text',
  );
  assert.ok(structuredHtml.includes('count') && structuredHtml.includes('nested'));
  assert.equal(structuredHtml.includes('data-card-state="empty"'), false, 'a structured payload is never dropped as empty');

  // Stored text lines are drawn word for word.
  const linesEvent: StoredCardEvent = {
    event_id: 'evt_unknown_lines',
    card_kind: 'another_unknown',
    state: 'finished',
    payload: { title: 'A title from storage', lines: ['First stored line', 'Second stored line'] },
  };
  assert.equal(
    plainTextFor(linesEvent),
    'A title from storage\nFirst stored line\nSecond stored line',
  );
  assert.ok(renderResult({ event: linesEvent }).includes('Second stored line'));

  // States of an unknown kind still show in words and never guess a kind.
  const unknownStates = [
    { state: 'loading' as const, word: 'Loading', extra: { name: 'Mystery outline' } },
    { state: 'empty' as const, word: 'Empty', extra: {} },
    { state: 'failed' as const, word: 'Failed', extra: { reason: 'Stored failure.' } },
    { state: 'stale' as const, word: 'Out of date', extra: { updated_at: '2026-12-22T14:30:00Z', text: 'Old plain words' } },
  ];
  for (const one of unknownStates) {
    const event: StoredCardEvent = {
      event_id: `evt_unknown_${one.state}`,
      card_kind: 'mystery_card',
      state: one.state,
      ...one.extra,
    };
    const rendered = renderResult({ event });
    assert.ok(rendered.includes(one.word), `unknown ${one.state} shows ${one.word} in words`);
    assert.equal(rendered.includes('data-page-id'), false);
    assert.equal(rendered.includes('data-approval-id'), false);
  }
  const unknownOutline = renderResult({
    event: { event_id: 'e1', card_kind: 'mystery_card', state: 'loading', name: 'Mystery outline' },
  });
  assert.ok(unknownOutline.includes('Mystery outline'));
  assert.ok(unknownOutline.includes('data-outline="true"'));

  // Cards are built only from the stored event handed in: no network calls in
  // the card code or its rules.
  const sourceFiles = [cardsLibFile, ...walk(cardsSrcDir)].filter((file) => /\.(ts|tsx)$/.test(file));
  assert.ok(sourceFiles.length >= 8);
  for (const file of sourceFiles) {
    const source = readFileSync(file, 'utf8');
    assert.equal(source.includes('fetch('), false, `${file} makes no network call`);
    assert.equal(source.includes('tests/fixtures'), false, `${file} reads no test fixture`);
  }
});

// ---------------------------------------------------------------------------
// F77-A2 — every kind has loading, empty, stale, failed and finished states in
// words; a thing still being made is an outline card with its name.
// ---------------------------------------------------------------------------

test('a stopped card draws only what it holds, and a stop with nothing left to stop says so', () => {
  const drawn = (payload: StoppedPayload) => renderResult({ event: cardEvent('stopped', 'finished', payload) });
  const worked = drawn({ stopped: ['Told to stop: the page'], finished: [], could_not_stop: [] });
  assert.ok(worked.includes('Told to stop: the page'));
  assert.doesNotMatch(worked, /could not be stopped|already finished|>None</i);
  assert.ok(drawn({ stopped: [], finished: [], could_not_stop: [] }).includes('Nothing was at work any more.'));
});

test('F77-A2: every card kind and every state is drawn from a sample event, with state in words', () => {
  // The kinds of the engine's card_event.json; its question is drawn by the question card (F78).
  const engineKinds = [
    'ad', 'audience_plan', 'page', 'quiz', 'report', 'picture', 'stopped', 'block_map', 'history_list',
    'versions_list', 'map', 'links', 'tile_data', 'tile_request', 'quiz_steps', 'design',
  ];
  assert.deepEqual(engineKinds.filter((kind) => !isKnownCardKind(kind)), []);

  for (const kind of CARD_KINDS) {
    assert.equal(isKnownCardKind(kind), true);

    // Loading: an outline card with its stored name and word, never solid.
    const loading = renderResult({
      event: cardEvent(kind, 'loading', undefined, { name: `${cardKindWord(kind)} being made` }),
    });
    assert.ok(loading.includes('data-card-state="loading"'), `${kind} loading state attribute`);
    assert.ok(loading.includes('data-outline="true"'), `${kind} loading is an outline card`);
    assert.ok(loading.includes('border-dashed'), `${kind} loading has a dashed outline`);
    assert.ok(loading.includes(`${cardKindWord(kind)} being made`), `${kind} loading shows its stored name`);
    assert.ok(loading.includes('Loading'), `${kind} loading word in words`);

    // Empty.
    const empty = renderResult({ event: cardEvent(kind, 'empty') });
    assert.ok(empty.includes('data-card-state="empty"'), `${kind} empty state attribute`);
    assert.ok(empty.includes(`>${CARD_STATE_WORDS.empty}<`), `${kind} empty word`);
    assert.ok(empty.includes(CARD_EMPTY_WORDS[kind]), `${kind} empty words`);

    // Stale: Out of date plus its stored last updated time in words.
    const stale = renderResult({
      event: cardEvent(kind, 'stale', PAYLOAD_FOR[kind], { updated_at: '2026-12-22T14:30:00Z' }),
    });
    assert.ok(stale.includes('data-card-state="stale"'), `${kind} stale state attribute`);
    assert.ok(stale.includes('Out of date'), `${kind} stale word`);
    assert.ok(stale.includes('Last updated December 22, 2026 at 9:30 AM Eastern'), `${kind} stale last updated time in words`);

    // Failed: the stored reason in words.
    const failed = renderResult({
      event: cardEvent(kind, 'failed', undefined, { reason: 'The stored check failed.' }),
    });
    assert.ok(failed.includes('data-card-state="failed"'), `${kind} failed state attribute`);
    assert.ok(failed.includes(`>${CARD_STATE_WORDS.failed}<`), `${kind} failed word`);
    assert.ok(failed.includes('The stored check failed.'), `${kind} failed reason`);

    // Finished: the stored content and the finished word.
    const finished = renderResult({ event: cardEvent(kind, 'finished', PAYLOAD_FOR[kind]) });
    assert.ok(finished.includes('data-card-kind'), `${kind} finished kind attribute`);
    if (kind === 'page' || kind === 'quiz') {
      assert.ok(finished.includes('data-card-state="finished"'), `${kind} finished state attribute`);
    } else {
      assert.ok(finished.includes('data-card-state="finished"'), `${kind} finished state attribute`);
    }
    assert.ok(finished.includes(`>${CARD_STATE_WORDS.finished}<`), `${kind} finished word`);
    for (const marker of FINISHED_MARKERS[kind]) {
      assert.ok(finished.includes(marker), `${kind} finished draws stored content: ${marker}`);
    }
  }

  // Defect F77-D1: a stale approval card shows the stale words, the last
  // updated time in words and the approval's own content.
  const staleApproval = renderResult({
    event: cardEvent('approval', 'stale', FIX.approval, { updated_at: '2026-12-22T14:30:00Z' }),
    viewer: OWNER,
  });
  assert.ok(staleApproval.includes('Out of date'));
  assert.ok(staleApproval.includes('Last updated December 22, 2026 at 9:30 AM Eastern'));
  assert.ok(staleApproval.includes('Publish the page for solo owners'));
  assert.ok(staleApproval.includes('data-approval-id="approval_demo_1"'));

  // A thing still being made: Building, then Editing, is an outline card with
  // its name and an Open button, never a solid card and never a spinner alone.
  const buildingPage = renderResult({
    event: cardEvent('page', 'finished', { ...PAGE_PAYLOAD, state: 'building', picture_ref: null }),
  });
  assert.ok(buildingPage.includes('data-outline="true"'));
  assert.ok(buildingPage.includes('>Building<'));
  assert.ok(buildingPage.includes('Solo owners page'));
  assert.ok(buildingPage.includes('>Open<'));
  assert.equal(buildingPage.includes('No picture stored'), false);

  const editingPage = renderResult({
    event: cardEvent('page', 'finished', { ...PAGE_PAYLOAD, state: 'editing', picture_ref: null }),
  });
  assert.ok(editingPage.includes('data-outline="true"'));
  assert.ok(editingPage.includes('>Editing<'));
  assert.ok(editingPage.includes('>Open<'));

  const buildingQuiz = renderResult({
    event: cardEvent('quiz', 'building', undefined, { name: 'Which cake are you' }),
  });
  assert.ok(buildingQuiz.includes('data-outline="true"'));
  assert.ok(buildingQuiz.includes('Which cake are you'));
  assert.ok(buildingQuiz.includes('>Building<'));

  // Every kind's state words exist and are plain words.
  assert.deepEqual(Object.keys(CARD_STATE_WORDS).sort(), ['building', 'editing', 'empty', 'failed', 'finished', 'loading', 'stale']);
});

// ---------------------------------------------------------------------------
// F77-A3 — audience table: keep, change or drop every row; nothing until the
// owner confirms; the confirmation is one stored owner message.
// ---------------------------------------------------------------------------

test('F77-A3: the audience set confirms only when complete and sends one stored owner message', async () => {
  const event = { event_id: 'evt_aud_1' };
  const incomplete: AudienceDecisions[] = [
    {},
    { audience_solo: { choice: 'keep', replacement: '' } },
    {
      audience_solo: { choice: 'keep', replacement: '' },
      audience_creators: { choice: 'change', replacement: '   ' },
    },
    {
      audience_solo: { choice: null, replacement: '' },
      audience_creators: { choice: 'drop', replacement: '' },
    },
  ];
  for (const decisions of incomplete) {
    assert.equal(buildAudienceConfirmation(event, AUDIENCE_PAYLOAD, decisions), null);
    const sent: Array<{ text: string; request_key: string }> = [];
    const result = await sendAudienceConfirmation(event, AUDIENCE_PAYLOAD, decisions, async (message) => {
      sent.push(message);
    });
    assert.equal(result.sent, false);
    assert.deepEqual(sent, [], 'nothing is sent while the set is not confirmed');
  }

  const decisions: AudienceDecisions = {
    audience_solo: { choice: 'keep', replacement: '' },
    audience_creators: { choice: 'change', replacement: '  Course   creators ' },
  };
  const confirmation = buildAudienceConfirmation(event, AUDIENCE_PAYLOAD, decisions);
  assert.ok(confirmation);
  assert.equal(confirmation?.request_key, 'audience-confirm:evt_aud_1');
  assert.equal(confirmation?.text, 'Confirm the audience set: Keep Solo owners. Change Creators to Course creators.');
  assert.equal('rows' in (confirmation as object), false, 'the confirmation carries no planning data');

  const sent: Array<{ text: string; request_key: string }> = [];
  const result = await sendAudienceConfirmation(event, AUDIENCE_PAYLOAD, decisions, async (message) => {
    sent.push(message);
  });
  assert.equal(result.sent, true);
  assert.equal(sent.length, 1, 'exactly one stored owner message');
  assert.equal(sent[0].request_key, 'audience-confirm:evt_aud_1');
  assert.equal(sent[0].text, confirmation?.text);

  // A retry with the same event carries the same request key, so the store
  // keeps one message.
  const retry: Array<{ text: string; request_key: string }> = [];
  await sendAudienceConfirmation(event, AUDIENCE_PAYLOAD, decisions, async (message) => {
    retry.push(message);
  });
  assert.equal(retry[0].request_key, sent[0].request_key);

  const dropped = buildAudienceConfirmation(event, AUDIENCE_PAYLOAD, {
    audience_solo: { choice: 'drop', replacement: '' },
    audience_creators: { choice: 'drop', replacement: '' },
  });
  assert.equal(dropped?.text, 'Confirm the audience set: Drop Solo owners, Creators.');

  // A failed send leaves the set unconfirmed and the stable request key usable
  // for a retry.
  await assert.rejects(
    sendAudienceConfirmation(event, AUDIENCE_PAYLOAD, decisions, async () => {
      throw new Error('The message could not be stored.');
    }),
    /could not be stored/,
  );

  const rendered = renderToStaticMarkup(
    createElement(AudienceBody, { event_id: 'evt_aud_1', payload: AUDIENCE_PAYLOAD, on_send_message: async () => {} }),
  );
  assert.ok(rendered.includes('data-audience-table="true"'));
  assert.ok(rendered.includes('Solo owners') && rendered.includes('Creators'));
  for (const word of ['Keep', 'Change', 'Drop', 'Confirm the set']) {
    assert.ok(rendered.includes(word), `audience row shows ${word}`);
  }
  assert.ok(rendered.includes('aria-pressed="false"'));
  assert.ok(rendered.includes('data-audience-confirm="true"'));
  assert.ok(rendered.includes('disabled=""'), 'Confirm is disabled until every row is decided');

  const confirmed = renderToStaticMarkup(
    createElement(AudienceBody, { event_id: 'evt_aud_1', payload: AUDIENCE_PAYLOAD, confirmed: true }),
  );
  assert.ok(confirmed.includes('data-audience-confirmed="true"'));
  assert.ok(confirmed.includes('Set confirmed.'));
  assert.equal(confirmed.includes('Confirm the set'), false, 'a stored confirmation has no second confirm');
  assert.equal(confirmed.includes('data-audience-confirm="true"'), false);
});

// ---------------------------------------------------------------------------
// F77-A4 — approvals: only the signed-in owner decides, only phase one's seven
// kinds, and a request already decided in chat cannot be decided again.
// ---------------------------------------------------------------------------

test('F77-A4: only the seven phase one kinds exist and only the signed-in owner can decide', async () => {
  assert.deepEqual([...PHASE_ONE_APPROVAL_KINDS], [...approvalKindSchema.options]);
  assert.equal(PHASE_ONE_APPROVAL_KINDS.length, 7);
  assert.deepEqual(
    [...PHASE_ONE_APPROVAL_KINDS].sort(),
    ['automation_write', 'paid_asset_budget', 'paid_launch', 'plan_build', 'publish', 'report_delivery', 'traffic_routing'],
  );
  assert.equal(new Set(PHASE_ONE_APPROVAL_KINDS).size, 7);

  const approval = FIX.approval;
  const calls: Array<{ approval_id: string; decision: ApprovalDecision; owner_id: string }> = [];
  const decidedRecord = (status: 'approved' | 'changes_requested'): ApprovalRecord => ({
    ...approval,
    status,
    decided_by: { kind: 'owner', id: OWNER.id },
    decided_at: '2026-12-23T12:05:00Z',
    decided_in: 'app',
  });
  const decider = async (request: { approval_id: string; decision: ApprovalDecision; owner_id: string }) => {
    calls.push(request);
    return decidedRecord(request.decision);
  };

  for (const nonOwner of [MEMBER, SUPPORT, null, undefined]) {
    await assert.rejects(
      decideApprovalRequest(approval, nonOwner, 'approved', decider),
      /Only the signed-in owner can decide this request\./,
    );
  }
  assert.equal(calls.length, 0, 'a non-owner never reaches the decider');

  const approved = await decideApprovalRequest(approval, OWNER, 'approved', decider);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decided_by?.id, 'owner_demo');
  assert.deepEqual(calls[0], { approval_id: 'approval_demo_1', decision: 'approved', owner_id: 'owner_demo' });
  const requested = await decideApprovalRequest(approval, OWNER, 'changes_requested', decider);
  assert.equal(requested.status, 'changes_requested');
  assert.equal(calls[1].decision, 'changes_requested');

  // Already decided (in chat or anywhere) cannot be decided again.
  const inChat: ApprovalRecord = {
    ...approval,
    status: 'approved',
    decided_by: { kind: 'owner', id: 'owner_demo' },
    decided_at: '2026-12-22T15:00:00Z',
    decided_in: 'chat',
  };
  await assert.rejects(decideApprovalRequest(inChat, OWNER, 'changes_requested', decider), /already decided/);
  assert.equal(calls.length, 2, 'the decider is not called for an already decided request');
  assert.equal(
    approvalDecisionWords(inChat),
    'Approved by the owner in chat on December 22, 2026 at 10:00 AM Eastern',
  );

  // A kind outside phase one's seven is refused before any decision.
  const badKind = {
    ...approval,
    request: { ...approval.request, kind: 'made_up_kind' },
  } as unknown as ApprovalRecord;
  await assert.rejects(decideApprovalRequest(badKind, OWNER, 'approved', decider), /not one of the seven approval kinds/);
  assert.equal(calls.length, 2);

  // The decider's answer must confirm the decision; a mismatch is refused.
  await assert.rejects(
    decideApprovalRequest(approval, OWNER, 'approved', async () => decidedRecord('changes_requested')),
    /could not be confirmed/,
  );
  await assert.rejects(
    decideApprovalRequest(approval, OWNER, 'approved', undefined),
    /No approval decision path is connected/,
  );

  // Rendered states.
  const ownerHtml = renderToStaticMarkup(createElement(ApprovalCardView, { approval, viewer: OWNER, decide: decider }));
  assert.ok(ownerHtml.includes('data-approval-status="pending"'));
  assert.ok(ownerHtml.includes('>Approve<'));
  assert.ok(ownerHtml.includes('>Request changes<'));
  assert.ok(ownerHtml.includes('data-approval-actions="true"'));
  assert.ok(ownerHtml.includes('Publish the page for solo owners'));
  assert.ok(ownerHtml.includes('https://www.example.com/solo'));
  assert.ok(ownerHtml.includes('Even split, 50 percent each'));
  assert.ok(ownerHtml.includes('Look: passed'));
  assert.ok(ownerHtml.includes('Look: round 2 of 3'));
  assert.ok(ownerHtml.includes('Contrast: Passed'));
  assert.ok(ownerHtml.includes('Second look passed after one repair.'));
  // The owner reads plain words; what the yes covers is still there to the letter.
  const [read, exact] = ownerHtml.split('data-approval-record');
  assert.ok(read.includes('Make it live') && read.includes('Make a page live'));
  assert.ok(read.includes('AM Eastern') || read.includes('PM Eastern'));
  for (const inner of [approval.request.action, approval.run_id, 'UTC']) assert.equal(read.includes(`>${inner}<`), false, inner);
  const { kind, id } = approval.request.object;
  assert.ok(exact.includes(approval.request.kind) && exact.includes(approval.request.action) && exact.includes(id), kind);

  for (const viewer of [MEMBER, SUPPORT]) {
    const html = renderToStaticMarkup(createElement(ApprovalCardView, { approval, viewer, decide: decider }));
    assert.equal(html.includes('>Approve<'), false, `${viewer.role} sees no Approve button`);
    assert.equal(html.includes('>Request changes<'), false, `${viewer.role} sees no Request changes button`);
    assert.ok(html.includes('Only the signed-in owner can decide this request.'));
  }

  const noViewer = renderToStaticMarkup(createElement(ApprovalCardView, { approval, decide: decider }));
  assert.equal(noViewer.includes('>Approve<'), false);

  // Already decided in chat: shows the decision and offers no buttons.
  const chatHtml = renderToStaticMarkup(createElement(ApprovalCardView, { approval: inChat, viewer: OWNER, decide: decider }));
  assert.ok(chatHtml.includes('Approved by the owner in chat on December 22, 2026 at 10:00 AM Eastern'));
  assert.ok(chatHtml.includes('data-decision-line="true"'));
  assert.equal(chatHtml.includes('>Approve<'), false, 'a decided request cannot be decided again');
  assert.equal(chatHtml.includes('>Request changes<'), false);
  assert.equal(chatHtml.includes('data-approval-actions'), false);

  const changesInChat: ApprovalRecord = { ...inChat, status: 'changes_requested' };
  assert.equal(
    approvalDecisionWords(changesInChat),
    'Changes requested by the owner in chat on December 22, 2026 at 10:00 AM Eastern',
  );

  // A request of a kind outside the seven draws no decision buttons.
  const badHtml = renderToStaticMarkup(createElement(ApprovalCardView, { approval: badKind, viewer: OWNER, decide: decider }));
  assert.equal(badHtml.includes('>Approve<'), false);
  assert.equal(badHtml.includes('data-approval-actions'), false);
});

// ---------------------------------------------------------------------------
// F77-A5 — a row of page cards scrolls sideways by button, keyboard and touch;
// cards are readable by screen reader with state in words.
// ---------------------------------------------------------------------------

test('F77-A5: the page row scrolls by button, keyboard and touch and each card names its state', () => {
  const draft = toPageCardView('page', PAGE_PAYLOAD);
  const quiz = toPageCardView('quiz', QUIZ_PAYLOAD);
  const live = toPageCardView('page', {
    ...PAGE_PAYLOAD,
    page_id: 'run-a:creators:A',
    page_name: 'Creators page',
    state: 'live',
    picture_ref: 'media_creators_small',
  });
  const items: PageCardRowProps['items'] = [{ view: draft }, { view: quiz }, { view: live }];
  const html = renderToStaticMarkup(
    createElement(PageCardRow, { items, open_page_ref: draft.id, fileHref: (ref: string) => `/files/${ref}` }),
  );

  assert.ok(html.includes('role="region"'));
  assert.ok(html.includes('aria-label="Page cards"'));
  assert.ok(html.includes('tabindex="0"'), 'the row takes focus for keyboard scrolling');
  assert.ok(html.includes('overflow-x-auto'));
  assert.ok(html.includes('touch-pan-x'));
  assert.ok(html.includes('data-page-row="true"'));
  assert.ok(html.includes('aria-label="Scroll pages back"'));
  assert.ok(html.includes('aria-label="Scroll pages forward"'));
  assert.ok(html.includes('class="fs-icon-btn rounded-full"'), 'the arrow buttons are round');
  assert.equal((html.match(/aria-controls="/g) ?? []).length, 2, 'both buttons point at the row');

  assert.ok(html.includes('aria-label="Page Solo owners page, Draft, open now"'));
  assert.ok(html.includes('aria-label="Quiz Which cake are you, Waiting for yes"'));
  assert.ok(html.includes('aria-label="Page Creators page, Live"'));
  assert.ok(html.includes('>Draft<'));
  assert.ok(html.includes('>Waiting for yes<'));
  assert.ok(html.includes('>Live<'));
  assert.equal((html.match(/>open now</g) ?? []).length, 1, 'only the page open on screen is marked open now');
  assert.equal((html.match(/data-open-now="true"/g) ?? []).length, 1);
  assert.ok(html.includes('src="/files/media_page_small"'));
  assert.ok(html.includes('src="/files/media_page_phone"'));
  assert.ok(html.includes('src="/files/media_page_desktop"'));

  // The row's own source carries the keyboard and touch hooks proved above.
  const source = readFileSync(resolve(cardsSrcDir, 'PageCard.tsx'), 'utf8');
  assert.ok(source.includes('ArrowLeft') && source.includes('ArrowRight'));
  assert.ok(source.includes('scrollBy('));
  assert.ok(source.includes('touch-pan-x'));
  assert.ok(source.includes('tabIndex={0}'));

  // A page chip shows the small picture, name and state on hover or focus.
  const chip = renderToStaticMarkup(
    createElement(PageChip, { page_ref: draft.id, page: draft, fileHref: (ref: string) => `/files/${ref}` }),
  );
  assert.ok(chip.includes('data-page-chip="run-a:solo:A"'));
  assert.ok(chip.includes('src="/files/media_page_small"'));
  assert.ok(chip.includes('Solo owners page'));
  assert.ok(chip.includes('Draft'));
  assert.ok(chip.includes('role="tooltip"'));
  assert.ok(chip.includes('aria-label="Solo owners page, Draft"'));
  const bareChip = renderToStaticMarkup(createElement(PageChip, { page_ref: 'run-a:solo:A' }));
  assert.ok(bareChip.includes('run-a:solo:A'));
  assert.equal(bareChip.includes('Draft'), false, 'a chip with no stored record guesses no state');
});

// ---------------------------------------------------------------------------
// F77-A6 — numbers show only F71's stored values with source and time, and
// "not counted" where stored; links list each ad set once and copy exactly.
// ---------------------------------------------------------------------------

test('F77-A6: numbers show stored values only, never computed, rounded or shortened', () => {
  assert.equal(formatTileValue('not counted'), 'not counted');
  assert.equal(formatTileValue(42), '42');
  assert.equal(formatTileValue(0), '0');
  assert.equal(formatTileValue(1234567.89), '1234567.89');
  assert.equal(formatTileValue(0.000125), '0.000125');
  assert.equal(formatTileValue(-12.5), '-12.5');

  const html = renderToStaticMarkup(createElement(NumbersBody, { payload: FIX.tile_data }));
  assert.ok(html.includes('data-numbers-card="true"'));
  assert.ok(html.includes('Outcome ledger (F36)'), 'the stored source is shown');
  assert.ok(html.includes('Last reconciled: December 22, 2026 at 9:30 AM Eastern'), 'the stored time is shown in words');
  assert.ok(html.includes('Solo owners'));
  assert.ok(html.includes('>42<'), 'the stored value is shown exact');
  assert.ok(html.includes('>30<'), 'the stored comparison is shown exact');
  assert.ok(html.includes('>not counted<'), 'not counted is shown as stored, never as zero');
  assert.equal(html.includes('42.0'), false);
  assert.equal(html.includes('>72<'), false, 'no total is computed');
  assert.equal(html.includes('%'), false, 'no rate is computed');
  assert.equal(html.includes('1,234'), false);

  // ResultCard draws the same stored values with its state word.
  const viaResult = renderResult({ event: cardEvent('numbers', 'finished', FIX.tile_data) });
  assert.ok(viaResult.includes('Outcome ledger (F36)'));
  assert.ok(viaResult.includes('>not counted<'));
  assert.ok(viaResult.includes('>Finished<'));

  // No data: the reason in words, never a zero that looks real.
  const emptyTile: TileData = {
    ...FIX.tile_data,
    rows: [],
    source: 'Outcome ledger (F36)',
    last_reconciled_at: null,
    partial: true,
    no_data_reason: 'The ledger has no rows for this period.',
  };
  const emptyHtml = renderToStaticMarkup(createElement(NumbersBody, { payload: emptyTile }));
  assert.ok(emptyHtml.includes('No data: The ledger has no rows for this period.'));
  assert.ok(emptyHtml.includes('Partly counted for this period.'));
  assert.ok(emptyHtml.includes('Last reconciled: not reconciled yet'));
  assert.equal(emptyHtml.includes('>0<'), false, 'no zero stands in for no data');
});

test('F77-A6: links list each ad set once and copy the stored link byte for byte', async () => {
  const duplicates: LinksPayload = {
    lines: [
      { ad_set_id: 'ad_set_1', audience_tag: 'solo', link: 'https://www.example.com/solo?aud=solo&version=1' },
      { ad_set_id: 'ad_set_1', audience_tag: 'solo again', link: 'https://www.example.com/other' },
      { ad_set_id: 'ad_set_2', audience_tag: 'creators', link: 'https://www.example.com/creators?aud=creators' },
    ],
  };
  const deduped = dedupeLinks(duplicates.lines);
  assert.deepEqual(deduped.map((line) => line.ad_set_id), ['ad_set_1', 'ad_set_2']);
  assert.equal(deduped[0].link, 'https://www.example.com/solo?aud=solo&version=1', 'the first stored line is kept');
  assert.equal(dedupeLinks([]).length, 0);

  const copied: string[] = [];
  const ok = await copyTextExact('https://www.example.com/solo?aud=solo&version=1', async (text) => {
    copied.push(text);
  });
  assert.equal(ok, true);
  assert.deepEqual(copied, ['https://www.example.com/solo?aud=solo&version=1'], 'the clipboard gets the exact stored link');

  const spaced = ' https://www.example.com/a?x=1 ';
  let captured = '';
  assert.equal(
    await copyTextExact(spaced, async (text) => {
      captured = text;
    }),
    true,
  );
  assert.equal(captured, spaced, 'nothing is trimmed or shortened');

  assert.equal(
    await copyTextExact('https://www.example.com/x', async () => {
      throw new Error('clipboard refused');
    }),
    false,
    'a refused copy reports false',
  );

  const html = renderToStaticMarkup(createElement(LinksBody, { payload: duplicates }));
  assert.ok(html.includes('data-links-card="true"'));
  assert.ok(html.includes('https://www.example.com/solo?aud=solo&amp;version=1') || html.includes('https://www.example.com/solo?aud=solo&version=1'));
  assert.ok(html.includes('https://www.example.com/creators?aud=creators'));
  assert.equal(html.includes('https://www.example.com/other'), false, 'a repeated ad set is listed once');
  assert.equal((html.match(/data-ad-set-id=/g) ?? []).length, 2);
  assert.ok(html.includes('aria-label="Copy link for solo"'));
  assert.ok(html.includes('aria-label="Copy link for creators"'));
  assert.ok(html.includes('break-all'), 'the link is wrapped, not shortened');
  assert.equal(html.includes('truncate'), false);

  // The links fixture draws its stored link through ResultCard.
  const fixtureHtml = renderResult({ event: cardEvent('links', 'finished', FIX.links) });
  assert.ok(fixtureHtml.includes('https://www.example.com/solo?aud=solo'));
  assert.ok(fixtureHtml.includes('Copy link for solo'));
});

// ---------------------------------------------------------------------------
// F77-A7 — the page card shows the stored look result and the stored pictures,
// never a result it worked out itself; a page not looked at offers no publish.
// ---------------------------------------------------------------------------

test('F77-A7: the page card reads the stored look receipt and pictures and never invents a look result', () => {
  assert.equal(lookWords(null), 'Look: not looked at');
  assert.equal(lookWords(undefined), 'Look: not looked at');
  assert.equal(lookWords({ look: 'passed' }), 'Look: passed');
  assert.equal(lookWords({ look: 'round 2 of 3' }), 'Look: round 2 of 3');
  assert.equal(lookWords({ look: 'blocked', look_lines: ['Contrast failed.'] }), 'Look: blocked');
  assert.equal(lookWords({ look: 'not looked at' }), 'Look: not looked at');
  assert.equal(lookWords({ look: 'no_sight' }), 'Look: not looked at');
  assert.equal(lookWords({ look: 'stored odd value' }), 'Look: stored odd value', 'a stored value is shown word for word, never guessed passed');

  assert.equal(isLookedAt(null), false);
  assert.equal(isLookedAt({ look: 'no_sight' }), false);
  assert.equal(isLookedAt({ look: 'not looked at' }), false);
  assert.equal(isLookedAt({ look: 'passed' }), true);
  assert.equal(isLookedAt({ look: 'round 2 of 3' }), true);
  assert.equal(isLookedAt({ look: 'blocked' }), true);
  assert.equal(isLookedAt({ look: 'stored odd value' }), false);

  const blockedView = toPageCardView('page', {
    ...PAGE_PAYLOAD,
    look: { look: 'blocked', look_lines: ['Headline contrast failed.', 'Button is too small.'] },
  });
  const asked: PageCardView[] = [];
  const blockedHtml = renderToStaticMarkup(
    createElement(PageCard, {
      view: blockedView,
      fileHref: (ref: string) => `/files/${ref}`,
      on_ask_publish: async (view: PageCardView) => {
        asked.push(view);
      },
    }),
  );
  assert.ok(blockedHtml.includes('Look: blocked'));
  assert.ok(blockedHtml.includes('Headline contrast failed.'));
  assert.ok(blockedHtml.includes('Button is too small.'));
  assert.ok(blockedHtml.includes('src="/files/media_page_phone"'));
  assert.ok(blockedHtml.includes('src="/files/media_page_desktop"'));
  assert.ok(blockedHtml.includes('alt="Solo owners page at phone width"'));
  assert.ok(blockedHtml.includes('alt="Solo owners page at desktop width"'));
  assert.ok(blockedHtml.includes('Layout: Split hero'));
  assert.ok(blockedHtml.includes('Art direction: Warm and direct'));
  assert.ok(blockedHtml.includes('Ask to publish'), 'a looked-at page can ask to publish when a handler is supplied');
  assert.equal(asked.length, 0, 'the card sends nothing by itself');

  // Not looked at: says so and offers no publish request, even with a handler.
  const notLooked = toPageCardView('page', {
    ...PAGE_PAYLOAD,
    state: 'draft',
    narrow_picture_ref: null,
    wide_picture_ref: null,
    look: null,
  });
  const notLookedHtml = renderToStaticMarkup(
    createElement(PageCard, {
      view: notLooked,
      fileHref: (ref: string) => `/files/${ref}`,
      on_ask_publish: async () => {
        throw new Error('should never be offered');
      },
    }),
  );
  assert.ok(notLookedHtml.includes('Look: not looked at'));
  assert.ok(notLookedHtml.includes('No phone picture stored.'));
  assert.ok(notLookedHtml.includes('No desktop picture stored.'));
  assert.equal(notLookedHtml.includes('Ask to publish'), false, 'a page not looked at offers no publish request');
  assert.equal(notLookedHtml.includes('data-ask-publish'), false);
  assert.equal(notLookedHtml.includes('Look: passed'), false);

  const noSight = toPageCardView('page', { ...PAGE_PAYLOAD, look: { look: 'no_sight' } });
  const noSightHtml = renderToStaticMarkup(
    createElement(PageCard, { view: noSight, on_ask_publish: async () => {} }),
  );
  assert.ok(noSightHtml.includes('Look: not looked at'));
  assert.equal(noSightHtml.includes('Ask to publish'), false);

  // No handler: no publish request even on a looked-at page.
  const noHandlerHtml = renderToStaticMarkup(createElement(PageCard, { view: toPageCardView('page', PAGE_PAYLOAD) }));
  assert.ok(noHandlerHtml.includes('Look: passed'));
  assert.equal(noHandlerHtml.includes('Ask to publish'), false);
});

// ---------------------------------------------------------------------------
// F77-A2/F77-A7 through ThreadCards (defect F77-D3): page and quiz events are
// classified too, so loading, empty, failed and stale states keep their words.
// ---------------------------------------------------------------------------

test('F77-D3: ThreadCards classifies page and quiz events; only finished and stale sit in the row', () => {
  const listedPage = { ...PAGE_PAYLOAD };
  const events: StoredCardEvent[] = [
    cardEvent('page', 'finished', listedPage, { event_id: 'evt_page_finished' }),
    cardEvent('quiz', 'finished', QUIZ_PAYLOAD, { event_id: 'evt_quiz_finished' }),
    cardEvent('page', 'stale', listedPage, { event_id: 'evt_page_stale', updated_at: '2026-12-22T14:30:00Z' }),
    cardEvent('page', 'loading', undefined, { event_id: 'evt_page_loading', name: 'Campaign page being made' }),
    cardEvent('page', 'finished', { ...PAGE_PAYLOAD, page_id: 'run-a:outline:A', page_name: 'Outline page', state: 'building', picture_ref: null, look: null }, { event_id: 'evt_page_building' }),
    cardEvent('page', 'empty', undefined, { event_id: 'evt_page_empty' }),
    cardEvent('page', 'failed', undefined, { event_id: 'evt_page_failed', reason: 'The page checks failed.' }),
    cardEvent('approval', 'stale', FIX.approval, { event_id: 'evt_approval_stale', updated_at: '2026-12-22T14:30:00Z' }),
    {
      event_id: 'evt_unknown_structured',
      card_kind: 'mystery_card',
      state: 'finished',
      payload: { rows: [{ row_key: 'a', count: 7 }] },
    },
  ];

  const html = renderToStaticMarkup(
    createElement(ThreadCards, {
      chat_id: 'chat_demo_1',
      turn_id: 'turn_demo_1',
      open_page_ref: listedPage.page_id,
      events,
      viewer: OWNER,
      fileHref: (ref: string) => `/files/${ref}`,
    }),
  );

  assert.ok(html.includes('data-thread-cards="true"'));
  assert.ok(html.includes('data-chat-id="chat_demo_1"'));
  assert.ok(html.includes('data-turn-id="turn_demo_1"'));

  // The row holds the two finished cards and the stale page card, and nothing
  // else: the slice ends at the row section's own close, before the next card.
  const rowStart = html.indexOf('data-page-card-row="true"');
  const rowRegionStart = html.indexOf('data-page-row="true"');
  assert.ok(rowStart >= 0 && rowRegionStart > rowStart);
  const rowEnd = html.indexOf('</section>', rowStart);
  assert.ok(rowEnd > rowRegionStart, 'the row section closes after its scroll region');
  const rowHtml = html.slice(rowStart, rowEnd);
  assert.ok(rowHtml.includes('Solo owners page'));
  assert.ok(rowHtml.includes('Which cake are you'));
  assert.ok(rowHtml.includes('Out of date. Last updated December 22, 2026 at 9:30 AM Eastern.'));
  assert.ok(rowHtml.includes('open now'));
  // Loading, building, empty and failed shells stay on the ResultCard path.
  assert.equal(rowHtml.includes('data-card-state="loading"'), false, 'loading outline stays out of the row');
  assert.equal(rowHtml.includes('Outline page'), false, 'building outline stays out of the row');
  assert.equal(rowHtml.includes('No page yet.'), false, 'empty shell stays out of the row');
  assert.equal(rowHtml.includes('The page checks failed.'), false, 'failed shell stays out of the row');

  // Loading page event: outline card with its name and Loading word, never a
  // solid card saying No picture stored yet.
  assert.ok(html.includes('data-card-state="loading"'));
  assert.ok(html.includes('Campaign page being made'));
  assert.ok(html.includes('>Loading<'));
  const loadingSlice = html.slice(html.indexOf('Campaign page being made') - 700, html.indexOf('Campaign page being made') + 800);
  assert.ok(loadingSlice.includes('data-outline="true"'));
  assert.equal(loadingSlice.includes('No picture stored'), false);

  // Building page with a finished event state: outline with its name and the
  // Building word, Open button, never a solid page card with no picture.
  const buildingSlice = html.slice(html.indexOf('Outline page') - 700, html.indexOf('Outline page') + 1000);
  assert.ok(buildingSlice.includes('data-outline="true"'));
  assert.ok(buildingSlice.includes('>Building<'));
  assert.ok(buildingSlice.includes('>Open<'));
  assert.equal(buildingSlice.includes('No picture stored'), false);

  // Empty and failed page events keep their shells in words.
  assert.ok(html.includes('data-card-state="empty"'));
  assert.ok(html.includes('No page yet.'));
  assert.ok(html.includes('data-card-state="failed"'));
  assert.ok(html.includes('The page checks failed.'));

  // Stale approval (F77-D1) and the unknown structured kind (F77-D2).
  const approvalStart = html.indexOf('Publish the page for solo owners');
  assert.ok(approvalStart > 0);
  const approvalSlice = html.slice(html.indexOf('data-card-state="stale"', html.indexOf('The page checks failed.')), html.indexOf('mystery_card'));
  assert.ok(approvalSlice.includes('Out of date. Last updated December 22, 2026 at 9:30 AM Eastern.'));
  assert.ok(approvalSlice.includes('Publish the page for solo owners'));
  assert.ok(
    html.includes('&quot;count&quot;:7') || html.includes(JSON.stringify({ rows: [{ row_key: 'a', count: 7 }] })),
  );

  // A run of page and quiz cards that are all finished keeps stored order.
  const rowHtml2 = renderToStaticMarkup(
    createElement(ThreadCards, {
      chat_id: 'chat_demo_1',
      turn_id: 'turn_demo_2',
      open_page_ref: null,
      events: [cardEvent('page', 'finished', listedPage), cardEvent('quiz', 'finished', QUIZ_PAYLOAD)],
    }),
  );
  assert.equal((rowHtml2.match(/data-page-card-row="true"/g) ?? []).length, 1);
  assert.ok(rowHtml2.indexOf('Solo owners page') < rowHtml2.indexOf('Which cake are you'));

  const none = renderToStaticMarkup(
    createElement(ThreadCards, { chat_id: 'chat_demo_1', turn_id: 'turn_demo_3', open_page_ref: null }),
  );
  assert.ok(none.includes('No cards in this turn yet.'));
});

// ---------------------------------------------------------------------------
// Our words for stored values (page states, times) used across the cards.
// ---------------------------------------------------------------------------

test('page states and stored times are shown in words', () => {
  assert.deepEqual(
    ['building', 'editing', 'draft', 'waiting_for_yes', 'live'].map((state) => pageStateWord(state)),
    ['Building', 'Editing', 'Draft', 'Waiting for yes', 'Live'],
  );
  assert.equal(pageStateWord('stored_other'), 'stored_other');
  assert.equal(timeWords('2026-12-22T14:30:00Z'), 'December 22, 2026 at 9:30 AM Eastern');
  assert.equal(timeWords('2026-01-05T00:05:00Z'), 'January 4, 2026 at 7:05 PM Eastern');
  assert.equal(timeWords('not a time'), 'stored time not a time');
  assert.equal(timeWords(null), 'time not stored');
  assert.equal(timeWords('2026-07-01T16:00:00Z'), 'July 1, 2026 at 12:00 PM Eastern', 'summer time');

  // Only our known kind words are used; every kind has a word and empty words.
  for (const kind of CARD_KINDS) {
    assert.ok(cardKindWord(kind).length > 0);
    assert.ok(CARD_EMPTY_WORDS[kind].length > 0);
  }
  assert.equal(cardKindWord('mystery'), 'mystery');
});

test('CHATLIVE: an approval says what it covers in plain words, and the amount as money', () => {
  const ask = (object: ApprovalRecord['request']['object'], action = 'page.build') =>
    ({ run_id: 'run-1', request: { action, object } }) as unknown as ApprovalRecord;
  assert.equal(approvalTargetWords(ask({ kind: 'campaign', id: 'run-1' })), 'This campaign');
  assert.equal(approvalTargetWords(ask({ kind: 'campaign', id: 'run-2' })), 'Campaign run-2', 'another campaign is named');
  assert.equal(approvalTargetWords(ask({ kind: 'page', id: 'run-1:solo:B', revision: 3 })), 'Page solo, version B, revision 3');
  assert.equal(approvalActionWords(ask({ kind: 'campaign', id: 'run-1' })), 'Build one landing page');
  assert.equal(approvalActionWords(ask({ kind: 'campaign', id: 'run-1' }, 'pages.plan')), 'Build one main page, and a page in two versions for every group of people');
  assert.equal(approvalActionWords(ask({ kind: 'campaign', id: 'run-1' }, 'ad_words.set_up')), 'Ad words set up');
  assert.equal(moneyWords({ amount_minor: 5000, currency: 'USD' }), '$50.00 USD');
  assert.equal(moneyWords({ amount_minor: 5000, currency: 'JPY' }), '¥5,000 JPY', 'yen has no cents');
});
