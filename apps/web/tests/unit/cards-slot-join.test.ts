import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { approvalSchema } from '../../src/lib/contract/cloud';
import {
  decideApprovalRequest,
  type ApprovalDecider,
  type ApprovalRecord,
  type ApprovalViewer,
  type MessageSender,
} from '../../src/lib/cards';
import { ThreadCards } from '../../src/components/cards/ThreadCards';
import { ConversationScreen, DockedAgent } from '../../src/components/thread/ConversationScreen';
import { ThreadPanel } from '../../src/components/thread/ThreadPanel';
import {
  emptyThreadView,
  normalizeThreadEvent,
  toStoredCardEvents,
  type CardsSlotProps,
  type SendInput,
  type ThreadEvent,
  type ThreadSlots,
  type ThreadTransport,
  type ThreadView,
} from '../../src/components/thread/view';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const approvalFixture = approvalSchema.parse(
  JSON.parse(readFileSync(resolve(webRoot, 'tests/fixtures/approval.json'), 'utf8')),
) as ApprovalRecord;

const CHAT_ID = 'chat_join_1';
const COMPANY_ID = 'company_join';
const TURN_ID = 'turn_join_1';
const OWNER: ApprovalViewer = { id: 'a0000000-0000-4000-8000-000000000001', role: 'owner' };

const PAGE_PAYLOAD = {
  page_id: 'run_join:solo:A',
  page_name: 'Evening class page',
  campaign_run_id: 'run_join',
  state: 'draft',
};

const PAGE_EVENT: ThreadEvent = {
  event_id: 'evt_page_1',
  chat_id: CHAT_ID,
  turn_id: TURN_ID,
  kind: 'card',
  text: null,
  card_kind: 'page',
  card: PAGE_PAYLOAD,
  state: 'finished',
  updated_at: '2026-12-23T11:59:00Z',
  created_at: '2026-12-23T12:00:05Z',
};

const STALE_PAGE_EVENT: ThreadEvent = {
  event_id: 'evt_page_stale',
  chat_id: CHAT_ID,
  turn_id: TURN_ID,
  kind: 'card',
  text: null,
  card_kind: 'page',
  card: { ...PAGE_PAYLOAD, page_id: 'run_join:creators:A', page_name: 'Creators page' },
  state: 'stale',
  updated_at: '2026-12-22T14:30:00Z',
  created_at: '2026-12-23T12:00:06Z',
};

const APPROVAL_EVENT: ThreadEvent = {
  event_id: 'evt_approval_1',
  chat_id: CHAT_ID,
  turn_id: TURN_ID,
  kind: 'card',
  text: null,
  card_kind: 'approval',
  card: approvalFixture,
  state: 'finished',
  created_at: '2026-12-23T12:00:07Z',
};

const AUDIENCE_EVENT: ThreadEvent = {
  event_id: 'evt_audience_1',
  chat_id: CHAT_ID,
  turn_id: TURN_ID,
  kind: 'card',
  text: null,
  card_kind: 'audience',
  card: { rows: [{ row_key: 'audience_solo', audience_name: 'Solo owners' }] },
  state: 'finished',
  created_at: '2026-12-23T12:00:08Z',
};

const MESSAGE_EVENT: ThreadEvent = {
  event_id: 'evt_message_1',
  chat_id: CHAT_ID,
  turn_id: TURN_ID,
  kind: 'message',
  text: 'A plain answer, not a card.',
  card_kind: null,
  card: null,
  created_at: '2026-12-23T12:00:04Z',
};

const STEP_EVENT: ThreadEvent = {
  event_id: 'evt_step_1',
  chat_id: CHAT_ID,
  turn_id: TURN_ID,
  kind: 'step',
  text: 'Building the page',
  card_kind: null,
  card: null,
  created_at: '2026-12-23T12:00:03Z',
};

const OTHER_TURN_EVENT: ThreadEvent = {
  event_id: 'evt_page_other_turn',
  chat_id: CHAT_ID,
  turn_id: 'turn_other',
  kind: 'card',
  text: null,
  card_kind: 'page',
  card: { ...PAGE_PAYLOAD, page_id: 'run_join:other:A', page_name: 'Other turn page' },
  state: 'finished',
  created_at: '2026-12-23T12:00:02Z',
};

function makeView(events: ThreadEvent[]): ThreadView {
  return {
    ...emptyThreadView(),
    chat: {
      chat_id: CHAT_ID,
      company_id: COMPANY_ID,
      title: 'Join chat',
      state: 'idle',
      last_activity_at: '2026-12-23T12:01:00Z',
      hidden: false,
      campaign_run_ids: ['run_join'],
      created_at: '2026-12-23T12:00:00Z',
    },
    turns: [
      {
        turn_id: TURN_ID,
        company_id: COMPANY_ID,
        chat_id: CHAT_ID,
        seq: 1,
        role: 'owner',
        text: 'Make a page for the evening class.',
        page_ref: null,
        request_key: 'req_join_1',
        edited_from_id: null,
        origin_tag: `studio:${CHAT_ID}`,
        created_at: '2026-12-23T12:00:00Z',
      },
      {
        turn_id: 'turn_join_2',
        company_id: COMPANY_ID,
        chat_id: CHAT_ID,
        seq: 2,
        role: 'agent',
        text: 'Here is the draft.',
        page_ref: 'run_join:solo:A',
        request_key: null,
        edited_from_id: null,
        origin_tag: `studio:${CHAT_ID}`,
        created_at: '2026-12-23T12:01:00Z',
      },
    ],
    events,
  };
}

function stubTransport(sent: SendInput[]): ThreadTransport {
  const view = makeView([]);
  return {
    load: async () => view,
    send: async (input) => {
      sent.push(input);
      return { kind: 'turn', chat: view.chat!, turn: view.turns[0], queued: null, job: null, created: true };
    },
    stop: async () => ({ stopped: false, already: false, job: null }),
    tryAgain: async () => ({ queued: false }),
    previewUndo: async () => ({ revisions: [] }),
    confirmUndo: async () => ({ revisions: [], queued: [] }),
    newChatFromHere: async () => ({ chat: view.chat!, copied_turns: 0, created: false }),
    mark: async (_chatId, turnId, mark) => ({ turn_id: turnId, mark }),
  };
}

// ---------------------------------------------------------------------------
// ICC-2 — cards reach the real conversation through the cards slot
// ---------------------------------------------------------------------------

test('ICC-2: ThreadPanel hands each answer turn its card events and the real ThreadCards draws them', () => {
  const seen: CardsSlotProps[] = [];
  const ownerDecider: ApprovalDecider = async () => approvalFixture;
  const slots: ThreadSlots = {
    cards: (props: CardsSlotProps) => {
      seen.push(props);
      return createElement(ThreadCards, {
        chat_id: props.chat_id,
        turn_id: props.turn_id,
        open_page_ref: props.open_page_ref,
        events: props.events,
        viewer: props.viewer,
        on_decide: props.on_decide,
        on_send_message: props.on_send_message,
      });
    },
  };
  const html = renderToStaticMarkup(
    createElement(ThreadPanel, {
      view: makeView([
        PAGE_EVENT,
        STALE_PAGE_EVENT,
        APPROVAL_EVENT,
        AUDIENCE_EVENT,
        MESSAGE_EVENT,
        STEP_EVENT,
        OTHER_TURN_EVENT,
      ]),
      slots,
      viewer: OWNER,
      on_decide: ownerDecider,
      pageRef: 'run_join:solo:A',
    }),
  );

  assert.equal(seen.length, 1, 'one cards slot for the answer turn');
  const props = seen[0];
  assert.equal(props.chat_id, CHAT_ID);
  assert.equal(props.turn_id, TURN_ID);
  assert.equal(props.open_page_ref, 'run_join:solo:A');
  assert.deepEqual(props.events, [
    {
      event_id: 'evt_page_1',
      card_kind: 'page',
      state: 'finished',
      payload: PAGE_PAYLOAD,
      updated_at: '2026-12-23T11:59:00Z',
    },
    {
      event_id: 'evt_page_stale',
      card_kind: 'page',
      state: 'stale',
      payload: STALE_PAGE_EVENT.card,
      updated_at: '2026-12-22T14:30:00Z',
    },
    {
      event_id: 'evt_approval_1',
      card_kind: 'approval',
      state: 'finished',
      payload: approvalFixture,
      updated_at: undefined,
    },
    {
      event_id: 'evt_audience_1',
      card_kind: 'audience',
      state: 'finished',
      payload: AUDIENCE_EVENT.card,
      updated_at: undefined,
    },
  ]);
  assert.equal(props.viewer, OWNER);
  assert.equal(props.on_decide, ownerDecider);
  assert.equal(typeof props.on_send_message, 'function');

  // The real cards piece drew the stored page, stale words, approval and audience cards.
  assert.ok(html.includes('Evening class page'));
  assert.ok(html.includes('Creators page'));
  assert.ok(html.includes('Out of date. Last updated December 22, 2026 at 9:30 AM Eastern.'));
  assert.ok(html.includes('Publish the page for solo owners'));
  assert.ok(html.includes('>Approve<'));
  assert.ok(html.includes('Request changes'));
  assert.ok(html.includes('Solo owners'));
  assert.ok(html.includes('Confirm the set'));
  assert.equal(html.includes('No cards in this turn yet.'), false);
  assert.equal(html.includes('Other turn page'), false, 'another turn keeps its own cards');
  assert.equal(html.includes('plain answer'), false);
});

test('ICC-2: stored engine card events keep card_kind, state, updated_at and payload through normalizeThreadEvent', () => {
  const rawPage = {
    event_id: 'evt_raw_page',
    chat_id: CHAT_ID,
    turn_id: TURN_ID,
    event_type: 'card',
    card_kind: 'page',
    state: 'stale',
    updated_at: '2026-12-22T14:30:00Z',
    title: 'Evening class page',
    record: { kind: 'page', id: 'run_join:solo:A' },
    content: PAGE_PAYLOAD,
    created_at: '2026-12-23T12:00:00Z',
  };
  const normalized = normalizeThreadEvent(rawPage, CHAT_ID);
  assert.ok(normalized);
  assert.equal(normalized.kind, 'card');
  assert.equal(normalized.card_kind, 'page');
  assert.equal(normalized.state, 'stale');
  assert.equal(normalized.updated_at, '2026-12-22T14:30:00Z');
  assert.deepEqual(normalized.card, PAGE_PAYLOAD);
  assert.deepEqual(toStoredCardEvents([normalized]), [
    {
      event_id: 'evt_raw_page',
      card_kind: 'page',
      state: 'stale',
      payload: PAGE_PAYLOAD,
      updated_at: '2026-12-22T14:30:00Z',
    },
  ]);

  // A payload delivered straight on the engine card event is kept too.
  const rawPayload = {
    event_id: 'evt_raw_payload',
    chat_id: CHAT_ID,
    turn_id: TURN_ID,
    event_type: 'card',
    card_kind: 'page',
    state: 'finished',
    payload: PAGE_PAYLOAD,
    created_at: '2026-12-23T12:00:00Z',
  };
  assert.deepEqual(normalizeThreadEvent(rawPayload, CHAT_ID)?.card, PAGE_PAYLOAD);

  // A card event that carries only a record falls back to that record.
  const rawRecord = {
    event_id: 'evt_raw_record',
    chat_id: CHAT_ID,
    turn_id: TURN_ID,
    kind: 'card',
    card_kind: 'block_map',
    state: 'done',
    record: { kind: 'block_map', id: 'run_join:solo:A' },
    created_at: '2026-12-23T12:00:00Z',
  };
  const fromRecord = normalizeThreadEvent(rawRecord, CHAT_ID);
  assert.ok(fromRecord);
  assert.deepEqual(fromRecord.card, rawRecord.record);
  assert.equal(fromRecord.state, 'done');

  // An approval event (kind or event_type) becomes an approval card event.
  const rawApproval = {
    event_id: 'evt_raw_approval',
    chat_id: CHAT_ID,
    turn_id: TURN_ID,
    event_type: 'approval',
    content: approvalFixture,
    created_at: '2026-12-23T12:00:00Z',
  };
  const fromApproval = normalizeThreadEvent(rawApproval, CHAT_ID);
  assert.ok(fromApproval);
  assert.equal(fromApproval.kind, 'card');
  assert.equal(fromApproval.card_kind, 'approval');
  assert.deepEqual(fromApproval.card, approvalFixture);

  // The FA-4 named approval event keeps its stored record in body.approval.
  const rawNamedApproval = {
    event_id: 'evt_raw_named_approval',
    chat_id: CHAT_ID,
    turn_id: TURN_ID,
    event_type: 'approval',
    body: { approval: approvalFixture },
    created_at: '2026-12-23T12:00:00Z',
  };
  const fromNamed = normalizeThreadEvent(rawNamedApproval, CHAT_ID);
  assert.ok(fromNamed);
  assert.equal(fromNamed.card_kind, 'approval');
  assert.deepEqual(fromNamed.card, approvalFixture);

  assert.equal(normalizeThreadEvent(rawPage, 'chat_other'), null);
});

test('ICC-2: the cards slot sender posts through the message transport and the owner decider decides', async () => {
  const sent: SendInput[] = [];
  const transport = stubTransport(sent);
  const seen: CardsSlotProps[] = [];
  const slots: ThreadSlots = {
    cards: (props) => {
      seen.push(props);
      return createElement('div', { 'data-cards': 'yes' }, String(props.events.length));
    },
  };
  renderToStaticMarkup(
    createElement(ThreadPanel, {
      view: makeView([PAGE_EVENT]),
      slots,
      transport,
      pageRef: 'run_join:solo:A',
    }),
  );
  assert.equal(seen.length, 1);
  const props = seen[0];
  await assert.rejects(
    props.on_decide({ approval_id: approvalFixture.approval_id, decision: 'approved', owner_id: OWNER.id }),
    /No approval decision path is connected\./,
  );
  assert.equal(sent.length, 0);
  await props.on_send_message({
    text: 'Confirm the audience set: Keep Solo owners.',
    request_key: 'audience-confirm:evt_audience_1',
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    chat_id: CHAT_ID,
    text: 'Confirm the audience set: Keep Solo owners.',
    request_key: 'audience-confirm:evt_audience_1',
    page_ref: 'run_join:solo:A',
  });

  // A viewer, decider and sender supplied by the host land unchanged in the slot.
  const decisions: Parameters<ApprovalDecider>[0][] = [];
  const decider: ApprovalDecider = async (request) => {
    decisions.push(request);
    return {
      ...approvalFixture,
      status: request.decision,
      decided_by: { kind: 'owner', id: request.owner_id },
      decided_at: '2026-12-23T12:05:00Z',
      decided_in: 'app',
    };
  };
  const sender: MessageSender = async () => {};
  const html = renderToStaticMarkup(
    createElement(ThreadPanel, {
      view: makeView([APPROVAL_EVENT]),
      slots: {
        cards: (p: CardsSlotProps) => {
          seen.push(p);
          return createElement(ThreadCards, {
            chat_id: p.chat_id,
            turn_id: p.turn_id,
            open_page_ref: p.open_page_ref,
            events: p.events,
            viewer: p.viewer,
            on_decide: p.on_decide,
            on_send_message: p.on_send_message,
          });
        },
      },
      viewer: OWNER,
      on_decide: decider,
      on_send_message: sender,
    }),
  );
  const second = seen[1];
  assert.equal(second.viewer, OWNER);
  assert.equal(second.on_decide, decider);
  assert.equal(second.on_send_message, sender);
  assert.ok(html.includes('>Approve<'));
  const decided = await decideApprovalRequest(approvalFixture, second.viewer, 'approved', second.on_decide);
  assert.equal(decided.status, 'approved');
  assert.deepEqual(decisions, [
    { approval_id: approvalFixture.approval_id, decision: 'approved', owner_id: OWNER.id },
  ]);
});

test('ICC-2: ConversationScreen and DockedAgent carry viewer, decider and sender to the cards slot', () => {
  const viewer: ApprovalViewer = { id: 'member_join', role: 'member' };
  const decider: ApprovalDecider = async () => ({ ...approvalFixture, status: 'approved' });
  const sender: MessageSender = async () => {};
  const seen: CardsSlotProps[] = [];
  const slots: ThreadSlots = {
    cards: (props) => {
      seen.push(props);
      return createElement('span', { 'data-card-count': String(props.events.length) });
    },
  };
  const view = makeView([PAGE_EVENT, APPROVAL_EVENT]);
  const screenHtml = renderToStaticMarkup(
    createElement(ConversationScreen, {
      chatId: CHAT_ID,
      slots,
      initialView: view,
      viewer,
      on_decide: decider,
      on_send_message: sender,
    }),
  );
  const dockedHtml = renderToStaticMarkup(
    createElement(DockedAgent, {
      chatId: CHAT_ID,
      pageRef: null,
      slots,
      initialView: view,
      viewer,
      on_decide: decider,
      on_send_message: sender,
    }),
  );
  assert.ok(screenHtml.includes('data-card-count="2"'));
  assert.ok(dockedHtml.includes('data-card-count="2"'));
  assert.equal(seen.length, 2);
  for (const props of seen) {
    assert.equal(props.viewer, viewer);
    assert.equal(props.on_decide, decider);
    assert.equal(props.on_send_message, sender);
    assert.deepEqual(
      props.events.map((event) => event.event_id),
      ['evt_page_1', 'evt_approval_1'],
    );
  }
});
