import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApprovalCardView } from '../../src/components/cards/ApprovalCard';
import { PageCard, PageCardRow, PageChip } from '../../src/components/cards/PageCard';
import { ResultCard } from '../../src/components/cards/ResultCard';
import { ThreadCards } from '../../src/components/cards/ThreadCards';
import {
  CARD_STATE_WORDS,
  PHASE_ONE_APPROVAL_KINDS,
  audienceRequestKey,
  buildAudienceConfirmation,
  canDecideApproval,
  classifyCard,
  copyTextExact,
  decideApprovalRequest,
  dedupeLinks,
  formatTileValue,
  lookWords,
  pageEditorHref,
  parsePageCardDetail,
  sendAudienceConfirmation,
  type CardEventLike,
  type PageCardDetail,
} from '../../src/lib/cards';
import { approvalKindSchema } from '../../src/lib/contract/cloud';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = resolve(here, '../fixtures');

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), 'utf8')) as Record<string, unknown>;
}

const NOW = Date.parse('2026-12-23T12:00:00Z');
const RECENT = '2026-12-23T11:00:00Z';
const OLD = '2026-12-20T11:00:00Z';

const TILE_FIXTURE = fixture('tile-data');
const APPROVAL_FIXTURE = fixture('approval');
const QUIZ_STEPS_FIXTURE = fixture('quiz-steps');
const DESIGN_FIXTURE = fixture('design');
const MAP_FIXTURE = fixture('map');

function finishedEvent(kind: string): CardEventLike {
  const base: CardEventLike = {
    event_id: `evt_${kind}`,
    card_kind: kind,
    occurred_at: RECENT,
    run_id: 'run-a',
  };
  switch (kind) {
    case 'picture':
      return { ...base, title: 'Picture', content: fixture('picture-card') };
    case 'stopped':
      return { ...base, title: 'Stopped', content: fixture('stopped-card') };
    case 'block_map':
      return { ...base, title: 'Page sections', content: fixture('block-map') };
    case 'history_list':
      return { ...base, title: 'History', content: fixture('history-list') };
    case 'versions_list':
      return { ...base, title: 'Versions', content: fixture('versions-list') };
    case 'map':
      return { ...base, title: 'Map', content: fixture('map') };
    case 'links':
      return { ...base, title: 'Links', content: fixture('links') };
    case 'tile_data':
      return { ...base, title: 'Numbers', content: fixture('tile-data') };
    case 'tile_request':
      return { ...base, title: 'Tile request', content: fixture('tile-request') };
    case 'quiz_steps':
      return { ...base, title: 'Quiz steps', content: fixture('quiz-steps') };
    case 'design':
      return { ...base, title: 'Design import', content: fixture('design') };
    case 'ad':
      return {
        ...base,
        title: 'Example ad',
        content: { lines: ['Ad line one'] },
        pictures: [{ view: 'creative', file: 'runs/run-a/ad.png' }],
      };
    case 'audience_plan':
      return {
        ...base,
        title: 'Audiences',
        content: {
          audiences: [
            { name: 'Solo owners', tag: 'solo', reason: 'Clicked the ad' },
            { name: 'Creators', tag: 'creators', reason: 'Followed the creator post' },
            { name: 'Everyone else', reason: 'No match yet' },
          ],
        },
      };
    case 'page':
      return {
        ...base,
        title: 'The page for solo owners',
        state: 'draft',
        record: { kind: 'page', id: 'run-a:solo:A', revision: 1 },
        pictures: [{ view: 'phone', file: 'runs/run-a/solo/phone.png' }],
        content: { lines: ['Ready for you to look at'] },
        next_actions: [{ action: 'approval.ask', label: 'Ask me to publish it' }],
      };
    case 'quiz':
      return {
        ...base,
        title: 'Which cake are you',
        state: 'ready',
        record: { kind: 'quiz', id: 'quiz_demo_1', revision: 2 },
        content: { lines: ['Quiz ready'] },
      };
    case 'report':
      return { ...base, title: 'Weekly report', content: { text: 'Report words here.' } };
    case 'question':
      return {
        ...base,
        title: 'Question',
        content: { text: 'Which audience first?', lines: ['Solo owners'] },
      };
    case 'approval':
      return { ...base, title: 'Approval', approval: APPROVAL_FIXTURE };
    default:
      throw new Error(`no finished sample for ${kind}`);
  }
}

const DRAWN = [
  'picture',
  'stopped',
  'block_map',
  'history_list',
  'versions_list',
  'map',
  'links',
  'tile_data',
  'tile_request',
  'quiz_steps',
  'design',
  'ad',
  'audience_plan',
  'page',
  'quiz',
  'report',
  'question',
  'approval',
] as const;

const FINISHED_MARKERS: Record<string, string> = {
  picture: 'Evening class cover',
  stopped: 'Working on the page: headline',
  block_map: 'Revision 3',
  history_list: 'Moved the pictures section up',
  versions_list: 'Version A',
  map: 'Question one',
  links: 'https://www.example.com/solo?aud=solo',
  tile_data: 'Outcome ledger (F36)',
  tile_request: 'Sign-ups by audience, last 7 days',
  quiz_steps: 'Question one',
  design: 'Outline your book in one evening.',
  ad: 'Ad line one',
  audience_plan: 'Solo owners',
  page: 'The page for solo owners',
  quiz: 'Which cake are you',
  report: 'Report words here.',
  question: 'Which audience first?',
  approval: 'Publish the page for solo owners, both versions, with an even split.',
};

function emptyEvent(kind: string): CardEventLike {
  const base: CardEventLike = { event_id: `evt_empty_${kind}`, card_kind: kind, occurred_at: RECENT };
  switch (kind) {
    case 'picture':
      return { ...base, content: { caption: '', width: 1, height: 1, bytes: 1 } };
    case 'stopped':
      return { ...base, content: { stopped: [], finished: [], could_not_stop: [] } };
    case 'block_map':
      return { ...base, content: { page: 'run-a:solo:A', revision: 1, blocks: [] } };
    case 'history_list':
      return { ...base, content: { page: 'run-a:solo:A', entries: [] } };
    case 'versions_list':
      return { ...base, content: { page: 'run-a:solo:A', versions: [] } };
    case 'map':
      return {
        ...base,
        content: { target: { target_kind: 'quiz', target_id: 'quiz_demo_1' }, boxes: [], connections: [] },
      };
    case 'links':
      return { ...base, content: { lines: [] } };
    case 'tile_data':
      return { ...base, content: { ...TILE_FIXTURE, rows: [], no_data_reason: 'Ledger is empty.' } };
    case 'tile_request':
      return { ...base, content: {} };
    case 'quiz_steps':
      return { ...base, content: { ...QUIZ_STEPS_FIXTURE, steps: [] } };
    case 'design':
      return {
        ...base,
        content: {
          campaign_run_id: 'run-a',
          width: 1,
          height: 1,
          text_layers: [],
          colours: [],
          font_families: [],
          picture_refs: [],
          file_key: 'file_1',
          frame_id: '1:2',
          file_version: '1',
          not_brought: [],
        },
      };
    case 'ad':
      return { ...base, content: { lines: [] } };
    case 'audience_plan':
      return { ...base, content: { audiences: [] } };
    case 'page':
      return { ...base, content: { lines: [] } };
    case 'quiz':
      return { ...base, content: { lines: [] } };
    case 'report':
      return { ...base, content: { lines: [] } };
    case 'question':
      return { ...base, content: { lines: [] } };
    case 'approval':
      return { ...base, approval: { ...APPROVAL_FIXTURE, publish_detail: { pages: [] } } };
    default:
      throw new Error(`no empty sample for ${kind}`);
  }
}

function failedEvent(kind: string): CardEventLike {
  const base: CardEventLike = { event_id: `evt_failed_${kind}`, card_kind: kind, occurred_at: RECENT };
  switch (kind) {
    case 'picture':
      return { ...base, content: { media_ref: 'media_1', caption: 'x', width: 'wide', height: 1, bytes: 1 } };
    case 'stopped':
      return { ...base, content: { stopped: [], finished: ['ok', 42], could_not_stop: [] } };
    case 'block_map':
      return { ...base, content: { ...fixture('block-map'), revision: 'three' } };
    case 'history_list':
      return {
        ...base,
        content: {
          page: 'run-a:solo:A',
          entries: [{ revision: 'three', at: '2026-12-22T14:30:00Z', by: 'agent', description: 'Changed' }],
        },
      };
    case 'versions_list':
      return {
        ...base,
        content: {
          page: 'run-a:solo:A',
          versions: [{ version_id: 'v1', version_name: 'V', tag: 'mystery', revision: 1, live: true }],
        },
      };
    case 'map':
      return {
        ...base,
        content: {
          ...MAP_FIXTURE,
          boxes: [{ ...(MAP_FIXTURE.boxes as Array<Record<string, unknown>>)[0], box_number: 0 }],
        },
      };
    case 'links':
      return {
        ...base,
        content: { lines: [{ ad_set_id: 'ad_set_1', audience_tag: 'solo', link: 'http://example.test/x' }] },
      };
    case 'tile_data':
      return {
        ...base,
        content: {
          ...TILE_FIXTURE,
          rows: [{ row_key: 'r1', row_label: 'Solo', value: { bad: true }, comparison: null }],
        },
      };
    case 'tile_request':
      return { ...base, content: { ...fixture('tile-request'), measure: 'profit' } };
    case 'quiz_steps':
      return {
        ...base,
        content: {
          ...QUIZ_STEPS_FIXTURE,
          steps: [{ ...(QUIZ_STEPS_FIXTURE.steps as Array<Record<string, unknown>>)[0], step_number: 9 }],
        },
      };
    case 'design':
      return { ...base, content: { ...DESIGN_FIXTURE, colours: ['blue'] } };
    case 'ad':
      return { ...base, content: { lines: [42] } };
    case 'audience_plan':
      return { ...base, content: { audiences: [{ name: 'Solo' }] } };
    case 'page':
      return { ...finishedEvent('page'), state: 'blocked' };
    case 'quiz':
      return { ...finishedEvent('quiz'), state: 'blocked' };
    case 'report':
      return { ...base, content: { lines: [42] } };
    case 'question':
      return { ...base, content: { lines: [42] } };
    case 'approval':
      return {
        ...base,
        approval: {
          ...(APPROVAL_FIXTURE as Record<string, unknown>),
          request: {
            ...(APPROVAL_FIXTURE.request as Record<string, unknown>),
            kind: 'launch_everything',
          },
        },
      };
    default:
      throw new Error(`no failed sample for ${kind}`);
  }
}

function staleEvent(kind: string): CardEventLike {
  const finished = finishedEvent(kind);
  if (kind === 'tile_data') {
    return {
      ...finished,
      occurred_at: OLD,
      content: { ...TILE_FIXTURE, last_reconciled_at: '2026-12-20T14:30:00Z' },
    };
  }
  return { ...finished, occurred_at: OLD };
}

function loadingEvent(kind: string): CardEventLike {
  return { event_id: `evt_loading_${kind}`, card_kind: kind, loading_name: `Making ${kind}` };
}

function renderCard(props: Parameters<typeof ResultCard>[0]): string {
  return renderToStaticMarkup(createElement(ResultCard, props));
}

const renderOpts = { now_ms: NOW } as const;

// ---------------------------------------------------------------------------
// F77-A2 — every kind has loading, empty, stale, failed and finished states
// shown in words; a thing still being made is an outline card with its name.
// ---------------------------------------------------------------------------

test('F77-A2 every kind draws every state from a sample event, state in words', () => {
  for (const kind of DRAWN) {
    // Loading: an outline card with the thing's name and the Building word.
    const loading = loadingEvent(kind);
    assert.equal(classifyCard(loading, renderOpts).state, 'loading', `${kind} loading classified`);
    const loadingHtml = renderCard({ event: loading, ...renderOpts });
    assert.ok(loadingHtml.includes(`Making ${kind}`), `${kind} loading outline carries its name`);
    assert.ok(loadingHtml.includes('Building'), `${kind} loading shows the Building word`);
    assert.ok(loadingHtml.includes(CARD_STATE_WORDS.loading), `${kind} loading state word`);
    assert.ok(loadingHtml.includes('border-dashed'), `${kind} loading card is an outline`);

    // Empty.
    const empty = emptyEvent(kind);
    assert.equal(classifyCard(empty, renderOpts).state, 'empty', `${kind} empty classified`);
    const emptyHtml = renderCard({ event: empty, ...renderOpts });
    assert.ok(emptyHtml.includes(CARD_STATE_WORDS.empty), `${kind} empty state word`);

    // Stale: content still drawn, words say it may be out of date.
    const stale = staleEvent(kind);
    assert.equal(classifyCard(stale, renderOpts).state, 'stale', `${kind} stale classified`);
    const staleHtml = renderCard({ event: stale, viewer_role: 'owner', ...renderOpts });
    assert.ok(staleHtml.includes(FINISHED_MARKERS[kind]), `${kind} stale still draws its stored content`);
    if (kind !== 'approval') {
      assert.ok(staleHtml.includes(CARD_STATE_WORDS.stale), `${kind} stale state word`);
    }

    // Failed.
    const failed = failedEvent(kind);
    assert.equal(classifyCard(failed, renderOpts).state, 'failed', `${kind} failed classified`);
    const failedHtml = renderCard({ event: failed, ...renderOpts });
    assert.ok(failedHtml.includes(CARD_STATE_WORDS.failed), `${kind} failed state word`);
    assert.ok(failedHtml.includes('This card could not be read.'), `${kind} failed says so in words`);

    // Finished.
    const finished = finishedEvent(kind);
    assert.equal(classifyCard(finished, renderOpts).state, 'finished', `${kind} finished classified`);
    const finishedHtml = renderCard({ event: finished, viewer_role: 'owner', ...renderOpts });
    assert.ok(finishedHtml.includes(FINISHED_MARKERS[kind]), `${kind} finished draws its stored marker`);
    if (kind === 'page') {
      assert.ok(finishedHtml.includes('>Draft<'), 'page finished shows its stored state word');
    } else if (kind === 'quiz') {
      assert.ok(finishedHtml.includes('>Ready<'), 'quiz finished shows its stored state word');
    } else if (kind !== 'approval') {
      assert.ok(finishedHtml.includes(CARD_STATE_WORDS.finished), `${kind} finished state word`);
    }
  }

  // The empty words name the stored reason where the engine gives one.
  const tileEmpty = renderCard({ event: emptyEvent('tile_data'), ...renderOpts });
  assert.ok(tileEmpty.includes('Ledger is empty.'), 'tile empty shows the stored no-data reason');
  const pictureEmpty = renderCard({ event: emptyEvent('picture'), ...renderOpts });
  assert.ok(pictureEmpty.includes('No picture yet.'), 'picture empty words');
});

// ---------------------------------------------------------------------------
// F77-A1 — built only from a stored event or record; unknown kinds are
// plain text, never dropped and never guessed.
// ---------------------------------------------------------------------------

test('F77-A1 cards come only from the stored event; unknown kinds are plain text', () => {
  const mystery: CardEventLike = {
    event_id: 'evt_mystery',
    card_kind: 'mystery_kind',
    title: 'Mystery',
    occurred_at: RECENT,
    content: { text: 'Stored words only' },
  };
  const classified = classifyCard(mystery, renderOpts);
  assert.equal(classified.state, 'finished');
  assert.equal(classified.label, null);
  const mysteryHtml = renderCard({ event: mystery, ...renderOpts });
  assert.ok(mysteryHtml.includes('Stored words only'), 'unknown kind shows its stored text');

  const linesHtml = renderCard({
    event: {
      event_id: 'evt_mystery_2',
      card_kind: 'mystery_kind',
      occurred_at: RECENT,
      content: { lines: ['Line A', 'Line B'] },
    },
    ...renderOpts,
  });
  assert.ok(linesHtml.includes('Line A'), 'unknown kind keeps its first stored line');
  assert.ok(linesHtml.includes('Line B'), 'unknown kind keeps its second stored line');

  // The same card shape with a different stored caption draws that caption:
  // nothing is baked into the card.
  const one = renderCard({
    event: { ...finishedEvent('picture'), content: { media_ref: 'media_1', caption: 'Caption one', width: 10, height: 10, bytes: 10 } },
    ...renderOpts,
  });
  const two = renderCard({
    event: { ...finishedEvent('picture'), content: { media_ref: 'media_1', caption: 'Caption two', width: 10, height: 10, bytes: 10 } },
    ...renderOpts,
  });
  assert.ok(one.includes('Caption one') && !one.includes('Caption two'));
  assert.ok(two.includes('Caption two') && !two.includes('Caption one'));

  // A kind this piece does not draw is still not dropped when it has words.
  assert.equal(
    classifyCard({ event_id: 'e1', card_kind: 'new_kind', occurred_at: RECENT, content: {} }, renderOpts).state,
    'empty',
  );
});

// ---------------------------------------------------------------------------
// F77-A3 — nothing is planned or built from the audience table until the
// owner confirms the set; the confirmation is one stored message.
// ---------------------------------------------------------------------------

test('F77-A3 audience table sends nothing until confirmed, then exactly one message', async () => {
  const rows = [
    { name: 'Solo owners', tag: 'solo', reason: 'Clicked the ad' },
    { name: 'Creators', tag: 'creators', reason: 'Followed the creator post' },
    { name: 'Everyone else', reason: 'No match yet' },
  ];
  assert.equal(audienceRequestKey('evt_audience_plan'), 'audience-confirm:evt_audience_plan');

  // Unconfirmed: building gives nothing and sending sends nothing.
  assert.equal(buildAudienceConfirmation('evt_audience_plan', rows, {}), null);
  assert.equal(buildAudienceConfirmation('evt_audience_plan', rows, { 0: { choice: 'keep' } }), null);
  assert.equal(
    buildAudienceConfirmation('evt_audience_plan', rows, {
      0: { choice: 'keep' },
      1: { choice: 'change' },
      2: { choice: 'drop' },
    }),
    null,
    'a changed row with no replacement name confirms nothing',
  );

  const calls: Array<{ chat_id: string; text: string; request_key: string }> = [];
  const send = async (input: { chat_id: string; text: string; request_key: string }) => {
    calls.push(input);
    return { stored: true };
  };
  const incomplete = await sendAudienceConfirmation(send, 'chat_1', 'evt_audience_plan', rows, {
    0: { choice: 'keep' },
  });
  assert.equal(incomplete, null);
  assert.equal(calls.length, 0, 'an unconfirmed set sends nothing');

  const selections = {
    0: { choice: 'keep' as const },
    1: { choice: 'change' as const, changed_name: 'Solo founders' },
    2: { choice: 'drop' as const },
  };
  const expectedText =
    'Audience set confirmed. Keep: Solo owners (solo). Change: Creators (creators) to Solo founders. Drop: Everyone else.';
  const built = buildAudienceConfirmation('evt_audience_plan', rows, selections);
  assert.ok(built);
  assert.equal(built.text, expectedText);
  assert.equal(built.request_key, 'audience-confirm:evt_audience_plan');

  const sent = await sendAudienceConfirmation(send, 'chat_1', 'evt_audience_plan', rows, selections);
  assert.ok(sent);
  assert.equal(calls.length, 1, 'confirming stores exactly one message');
  assert.deepEqual(calls[0], {
    chat_id: 'chat_1',
    text: expectedText,
    request_key: 'audience-confirm:evt_audience_plan',
  });

  // The card draws keep, change and drop per row and starts unconfirmed.
  const html = renderCard({
    event: finishedEvent('audience_plan'),
    chat_id: 'chat_1',
    on_send_message: send,
    ...renderOpts,
  });
  for (const words of ['Solo owners', 'Clicked the ad', 'Keep', 'Change', 'Drop', 'Confirm audience set']) {
    assert.ok(html.includes(words), `audience card shows ${words}`);
  }
  assert.ok(html.includes('Nothing is planned or built until you confirm.'), 'the hold is said in words');
  assert.ok(html.includes('disabled=""'), 'confirm starts disabled until every row has a choice');

  // A reload with the stored confirmation shows it and offers no confirm.
  const confirmedHtml = renderCard({
    event: finishedEvent('audience_plan'),
    chat_id: 'chat_1',
    on_send_message: send,
    confirmed_message: expectedText,
    ...renderOpts,
  });
  assert.ok(confirmedHtml.includes('Confirmed — sent as one message:'));
  assert.ok(confirmedHtml.includes(expectedText));
  assert.equal(confirmedHtml.includes('Confirm audience set'), false, 'a confirmed set cannot be confirmed again');
});

// ---------------------------------------------------------------------------
// F77-A4 — the approval card is decided only by the signed-in owner, makes
// no kind phase one does not hold, and shows a chat decision as decided.
// ---------------------------------------------------------------------------

test('F77-A4 approval card: owner only, phase-one kinds only, decided stays decided', () => {
  assert.deepEqual([...PHASE_ONE_APPROVAL_KINDS], [
    'plan_build',
    'paid_asset_budget',
    'publish',
    'automation_write',
    'traffic_routing',
    'paid_launch',
    'report_delivery',
  ]);
  assert.deepEqual([...approvalKindSchema.options], [...PHASE_ONE_APPROVAL_KINDS]);

  const decided: Array<[string, string]> = [];
  const onDecide = async (approval: { approval_id: string }, decision: string) => {
    decided.push([approval.approval_id, decision]);
  };

  const ownerHtml = renderToStaticMarkup(
    createElement(ApprovalCardView, { approval: APPROVAL_FIXTURE, viewer_role: 'owner', on_decide: onDecide }),
  );
  assert.ok(ownerHtml.includes('>Approve<'), 'the owner sees Approve');
  assert.ok(ownerHtml.includes('>Request changes<'), 'the owner sees Request changes');
  assert.ok(ownerHtml.includes('Publish the page for solo owners, both versions, with an even split.'));
  assert.ok(ownerHtml.includes('Solo owners page'));
  assert.ok(ownerHtml.includes('https://www.example.com/solo'));
  assert.ok(ownerHtml.includes('Even split, 50 percent each'));
  assert.ok(ownerHtml.includes('Look: passed'));
  assert.ok(ownerHtml.includes('Look: round 2 of 3'));
  assert.ok(ownerHtml.includes('Page checks'));
  assert.ok(ownerHtml.includes('Passed'));

  const memberHtml = renderToStaticMarkup(
    createElement(ApprovalCardView, { approval: APPROVAL_FIXTURE, viewer_role: 'member', on_decide: onDecide }),
  );
  assert.equal(memberHtml.includes('>Approve<'), false, 'a member sees no Approve button');
  assert.equal(memberHtml.includes('>Request changes<'), false);
  assert.ok(memberHtml.includes('Only the signed-in owner can decide this.'));

  const supportHtml = renderToStaticMarkup(
    createElement(ApprovalCardView, { approval: APPROVAL_FIXTURE, viewer_role: 'support', on_decide: onDecide }),
  );
  assert.equal(supportHtml.includes('>Approve<'), false, 'support sees no Approve button');

  const decidedRecord = {
    ...APPROVAL_FIXTURE,
    status: 'approved',
    decided_by: { kind: 'owner', id: 'owner_1' },
    decided_at: '2026-12-23T11:00:00Z',
    decided_in: 'chat',
  };
  const decidedHtml = renderToStaticMarkup(
    createElement(ApprovalCardView, { approval: decidedRecord, viewer_role: 'owner', on_decide: onDecide }),
  );
  assert.ok(
    decidedHtml.includes('Approved by the owner in chat at 2026-12-23T11:00:00Z.'),
    'a decision made in chat shows that decision',
  );
  assert.equal(decidedHtml.includes('>Approve<'), false, 'a decided request cannot be decided again');

  const approval = APPROVAL_FIXTURE as unknown as Parameters<typeof canDecideApproval>[0];
  assert.equal(canDecideApproval(approval, 'owner'), true);
  assert.equal(canDecideApproval(approval, 'member'), false);
  assert.equal(canDecideApproval(approval, 'support'), false);
  assert.deepEqual(decideApprovalRequest(approval, 'approved', 'owner'), {
    approval_id: 'approval_demo_1',
    decision: 'approved',
  });
  assert.throws(() => decideApprovalRequest(approval, 'approved', 'member'), /Only the signed-in owner/);
  assert.throws(() => decideApprovalRequest(approval, 'approved', 'support'), /Only the signed-in owner/);
  const decidedApproval = decidedRecord as unknown as Parameters<typeof canDecideApproval>[0];
  assert.equal(canDecideApproval(decidedApproval, 'owner'), false);
  assert.throws(() => decideApprovalRequest(decidedApproval, 'changes_requested', 'owner'), /already decided/);

  const bogusKind = {
    ...APPROVAL_FIXTURE,
    request: { ...(APPROVAL_FIXTURE.request as Record<string, unknown>), kind: 'launch_everything' },
  };
  const bogusHtml = renderToStaticMarkup(
    createElement(ApprovalCardView, { approval: bogusKind, viewer_role: 'owner', on_decide: onDecide }),
  );
  assert.equal(bogusHtml.includes('>Approve<'), false, 'a kind phase one does not hold offers no decision');
  assert.equal(decided.length, 0, 'drawing cards called no decider');
});

// ---------------------------------------------------------------------------
// F77-A5 — a row of page cards scrolls sideways by button, keyboard and
// touch; state is in words for screen readers.
// ---------------------------------------------------------------------------

const PAGE_DETAIL: PageCardDetail = {
  page_ref: 'run-a:solo:A',
  name: 'The page for solo owners',
  state: 'draft',
  tag: 'original',
  layout: 'cover-story',
  direction: 'bold-stage',
  phone_picture_ref: 'media_phone',
  desktop_picture_ref: 'media_desktop',
  look: { status: 'passed', round: 1, failing_lines: [], automatic_fails: [] },
  needs_look: false,
};

const PAGE_DETAIL_2: PageCardDetail = {
  ...PAGE_DETAIL,
  page_ref: 'run-a:creators:A',
  name: 'The page for creators',
  state: 'live',
};

test('F77-A5 page row scrolls by button, keyboard and touch, with state in words', () => {
  const secondEvent: CardEventLike = {
    ...finishedEvent('page'),
    event_id: 'evt_page_2',
    title: 'The page for creators',
    record: { kind: 'page', id: 'run-a:creators:A', revision: 1 },
  };
  const html = renderToStaticMarkup(
    createElement(PageCardRow, {
      cards: [
        { event: finishedEvent('page'), detail: PAGE_DETAIL, open_now: true },
        { event: secondEvent, detail: PAGE_DETAIL_2 },
      ],
    }),
  );
  assert.ok(html.includes('role="region"'), 'the row is a labelled region');
  assert.ok(html.includes('aria-label="Pages and quizzes"'));
  assert.ok(html.includes('tabindex="0"'), 'the row takes keyboard focus for arrow-key scrolling');
  assert.ok(html.includes('overflow-x-auto'), 'the row scrolls sideways');
  assert.ok(html.includes('touch-pan-x'), 'touch pans the row sideways');
  assert.ok(html.includes('aria-label="Scroll pages back"'), 'back button is named for screen readers');
  assert.ok(html.includes('aria-label="Scroll pages forward"'), 'forward button is named for screen readers');
  assert.ok(html.includes('>Draft<'), 'the first card state is in words');
  assert.ok(html.includes('>Live<'), 'the second card state is in words');
  assert.equal((html.match(/Open now/g) ?? []).length, 1, 'only the open page is marked open now');
  assert.ok(html.includes(`href="${pageEditorHref('run-a', 'run-a:solo:A')}"`), 'Open leads to the editor route');

  const chipHtml = renderToStaticMarkup(
    createElement(PageChip, {
      page_ref: 'run-a:solo:A',
      run_id: 'run-a',
      detail: PAGE_DETAIL,
    }),
  );
  assert.ok(chipHtml.includes('The page for solo owners'), 'chip shows the stored name');
  assert.ok(chipHtml.includes('>Draft<'), 'chip hover panel shows the stored state in words');
  assert.ok(chipHtml.includes(`href="${pageEditorHref('run-a', 'run-a:solo:A')}"`));

  const plainChip = renderToStaticMarkup(createElement(PageChip, { page_ref: 'run-a:solo:A' }));
  assert.ok(plainChip.includes('run-a:solo:A'), 'a chip without detail shows the stored page ref');
  assert.equal(plainChip.includes('href='), false, 'a chip with no run shows no invented address');
});

// ---------------------------------------------------------------------------
// F77-A6 — numbers show only stored values with source and time, "not
// counted" where the engine says so; links list each ad set once and copy
// the stored link exactly. Neither computes, rounds or shortens.
// ---------------------------------------------------------------------------

test('F77-A6 numbers and links copy stored values exactly', async () => {
  const html = renderCard({ event: finishedEvent('tile_data'), ...renderOpts });
  assert.ok(html.includes('>42<'), 'the stored value is shown exactly');
  assert.ok(html.includes('not counted'), 'the engine "not counted" is shown, never a zero');
  assert.ok(html.includes('Outcome ledger (F36)'), 'the stored source is shown');
  assert.ok(html.includes('2026-12-22T14:30:00Z'), 'the stored reconciliation time is shown');

  assert.equal(formatTileValue(42), '42');
  assert.equal(formatTileValue(0), '0');
  assert.equal(formatTileValue(1234567), '1234567', 'no thousands separators, no shortening');
  assert.equal(formatTileValue(1000.5), '1000.5', 'no rounding');
  assert.equal(formatTileValue('not counted'), 'not counted');

  const bigHtml = renderCard({
    event: {
      ...finishedEvent('tile_data'),
      content: {
        ...TILE_FIXTURE,
        rows: [{ row_key: 'r1', row_label: 'Solo owners', value: 1234567, comparison: 1000.5 }],
      },
    },
    ...renderOpts,
  });
  assert.ok(bigHtml.includes('1234567'), 'a big stored value is shown whole');
  assert.equal(bigHtml.includes('1,234,567'), false, 'nothing inserts separators');
  assert.ok(bigHtml.includes('1000.5'), 'the comparison is shown exactly as stored');

  const deduped = dedupeLinks([
    { ad_set_id: 'ad_set_1', audience_tag: 'solo', link: 'https://www.example.com/solo?aud=solo' },
    { ad_set_id: 'ad_set_1', audience_tag: 'solo', link: 'https://www.example.com/other?aud=solo' },
    { ad_set_id: 'ad_set_2', audience_tag: 'creators', link: 'https://www.example.com/creators?aud=creators' },
  ]);
  assert.equal(deduped.length, 2, 'each ad set is listed once');
  assert.equal(deduped[0].link, 'https://www.example.com/solo?aud=solo', 'the first stored line wins, unshortened');

  const copied: string[] = [];
  const ok = await copyTextExact('https://www.example.com/solo?aud=solo', {
    writeText: async (text: string) => {
      copied.push(text);
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(copied, ['https://www.example.com/solo?aud=solo'], 'the copied text is exactly the stored link');

  const refused = await copyTextExact('https://www.example.com/solo?aud=solo', {
    writeText: async () => {
      throw new Error('clipboard refused');
    },
  });
  assert.equal(refused, false, 'a refused copy reports false and changes nothing');
  assert.equal(await copyTextExact('https://www.example.com/solo?aud=solo', null), false);

  const linksHtml = renderCard({ event: finishedEvent('links'), ...renderOpts });
  assert.ok(linksHtml.includes('https://www.example.com/solo?aud=solo'), 'the full stored link is on the card');
  assert.ok(linksHtml.includes('aria-label="Copy link for solo"'), 'the copy button is named for its ad set');
});

// ---------------------------------------------------------------------------
// F77-A7 — a page card shows the stored look result in words and the stored
// pictures, never a result this piece worked out; not looked at offers no
// publish request.
// ---------------------------------------------------------------------------

test('F77-A7 page card shows the stored look words and pictures only', () => {
  const asks: string[] = [];
  const mediaSrcFor = (ref: string) => `https://files.example.test/${ref}`;
  const baseProps = {
    media_src_for: mediaSrcFor,
    on_ask_publish: (pageRef: string) => {
      asks.push(pageRef);
    },
  };

  const passedHtml = renderToStaticMarkup(
    createElement(PageCard, { event: finishedEvent('page'), detail: PAGE_DETAIL, ...baseProps }),
  );
  assert.ok(passedHtml.includes('Look: passed'), 'stored passed look in words');
  assert.ok(passedHtml.includes('Layout: cover-story'), 'stored layout name');
  assert.ok(passedHtml.includes('Art direction: bold-stage'), 'stored art direction');
  assert.ok(passedHtml.includes('https://files.example.test/media_phone'), 'stored phone picture drawn');
  assert.ok(passedHtml.includes('https://files.example.test/media_desktop'), 'stored desktop picture drawn');
  assert.ok(passedHtml.includes('>Ask to publish<'), 'a looked-at page may offer the publish request');

  const blockedDetail: PageCardDetail = {
    ...PAGE_DETAIL,
    look: {
      status: 'blocked',
      round: 3,
      failing_lines: ['Headline sits too low'],
      automatic_fails: ['Contrast under the line'],
    },
  };
  const blockedHtml = renderToStaticMarkup(
    createElement(PageCard, { event: finishedEvent('page'), detail: blockedDetail, ...baseProps }),
  );
  assert.ok(blockedHtml.includes('Look: blocked'));
  assert.ok(blockedHtml.includes('Headline sits too low'), 'the stored failing line is shown');
  assert.ok(blockedHtml.includes('Contrast under the line'), 'the stored automatic fail is shown');

  assert.deepEqual(lookWords({ ...PAGE_DETAIL, look: { status: 'failed', round: 2, failing_lines: [], automatic_fails: [] } }), {
    headline: 'Look: round 2 of 3',
    lines: [],
    not_looked_at: false,
  });
  assert.equal(
    lookWords({ ...PAGE_DETAIL, look: { status: 'third_look_needed', round: 2, failing_lines: [], automatic_fails: [] } }).headline,
    'Look: round 2 of 3',
  );
  assert.equal(
    lookWords({ ...PAGE_DETAIL, look: { status: 'refused', round: 1, failing_lines: [], automatic_fails: [] } }).headline,
    'Look: blocked',
  );

  for (const detail of [
    { ...PAGE_DETAIL, look: null },
    { ...PAGE_DETAIL, look: { status: 'no_sight' as const, round: 1, failing_lines: [], automatic_fails: [] } },
  ]) {
    const notLooked = renderToStaticMarkup(
      createElement(PageCard, { event: finishedEvent('page'), detail, ...baseProps }),
    );
    assert.ok(notLooked.includes('Look: not looked at'), 'not looked at says so');
    assert.equal(notLooked.includes('Ask to publish'), false, 'not looked at offers no publish request');
  }

  // With no stored detail the card claims no look result at all.
  const noDetail = renderToStaticMarkup(
    createElement(PageCard, { event: finishedEvent('page'), ...baseProps }),
  );
  assert.equal(noDetail.includes('Look:'), false, 'no detail, no look claim');
  assert.equal(noDetail.includes('Ask to publish'), false);
  assert.equal(asks.length, 0, 'rendering asked to publish nothing');

  assert.equal(parsePageCardDetail({ page_ref: 'run-a:solo:A', name: 'Page', look: { status: 'shiny' } }), null);
  assert.deepEqual(parsePageCardDetail(PAGE_DETAIL), PAGE_DETAIL);
});

// ---------------------------------------------------------------------------
// The thread-cards slot: stored order, page row grouping, open-now mark.
// ---------------------------------------------------------------------------

test('thread-cards draws the turn cards in stored order with one page row', () => {
  const events: unknown[] = [
    { event_id: 'step_1', chat_id: 'chat_1', turn_id: 'turn_1', kind: 'step', text: 'Working', seq: 1 },
    {
      event_id: 'evt_picture',
      chat_id: 'chat_1',
      turn_id: 'turn_1',
      kind: 'card',
      card_kind: 'picture',
      card: fixture('picture-card'),
      created_at: RECENT,
      seq: 2,
    },
    {
      event_id: 'evt_page',
      chat_id: 'chat_1',
      turn_id: 'turn_1',
      kind: 'card',
      card_kind: 'page',
      card: { lines: ['Ready'] },
      title: 'The page for solo owners',
      record: { kind: 'page', id: 'run-a:solo:A', revision: 1 },
      run_id: 'run-a',
      occurred_at: RECENT,
      seq: 3,
    },
    {
      event_id: 'evt_stopped',
      chat_id: 'chat_1',
      turn_id: 'turn_1',
      kind: 'card',
      card_kind: 'stopped',
      card: fixture('stopped-card'),
      created_at: RECENT,
      seq: 4,
    },
  ];
  const html = renderToStaticMarkup(
    createElement(ThreadCards, {
      chat_id: 'chat_1',
      turn_id: 'turn_1',
      open_page_ref: 'run-a:solo:A',
      events,
      page_details: [PAGE_DETAIL],
      now_ms: NOW,
    }),
  );
  assert.ok(html.includes('Evening class cover'), 'picture card drawn');
  assert.ok(html.includes('The page for solo owners'), 'page card drawn in the row');
  assert.ok(html.includes('Open now'), 'the open page is marked open now');
  assert.ok(html.includes('Working on the page: headline'), 'stopped card drawn');
  assert.equal(html.includes('Working<'), false, 'step events are not cards and are not drawn here');
  const pictureAt = html.indexOf('Evening class cover');
  const rowAt = html.indexOf('data-card-row="pages"');
  const stoppedAt = html.indexOf('Working on the page: headline');
  assert.ok(pictureAt >= 0 && rowAt > pictureAt && stoppedAt > rowAt, 'cards keep stored order with the row in place');

  const empty = renderToStaticMarkup(
    createElement(ThreadCards, { chat_id: 'chat_1', turn_id: 'turn_1', open_page_ref: null, events: [] }),
  );
  assert.equal(empty, '', 'a turn with no card events draws nothing');
});
