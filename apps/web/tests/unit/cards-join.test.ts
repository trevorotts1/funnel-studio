// CARDS (ICC-2, FA-1) — the real conversation panel with the app's real slots
// draws the stored cards of an answer; only an owner is offered the decision.

import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { decideInChat, makeThreadSlots } from '../../src/app/c/frame-slots';
import { ThreadPanel } from '../../src/components/thread/ThreadPanel';
import { emptyThreadView, normalizeThreadEvent, type ThreadEvent, type ThreadView } from '../../src/components/thread/view';
import type { ApprovalViewer } from '../../src/lib/cards';

const approval = JSON.parse(readFileSync(new URL('../fixtures/approval.json', import.meta.url), 'utf8'));
const CHAT_ID = 'chat_cards_1';
const TURN_ID = 'turn_cards_1';

function card(event_id: string, card_kind: string, rest: Record<string, unknown>): ThreadEvent {
  const event = normalizeThreadEvent({ event_id, turn_id: TURN_ID, event_type: 'card', card_kind, ...rest }, CHAT_ID);
  assert.ok(event);
  return event;
}

const PAGE = card('evt_page', 'page', {
  payload: { page_id: 'run_1:solo:A', page_name: 'Evening class page', campaign_run_id: 'run_1', state: 'draft' },
});
const APPROVAL = card('evt_approval', 'approval', { payload: approval });
const QUESTION = card('evt_question', 'question', {
  content: { text: 'Which class shall I build for?' },
  payload: { question_id: 'q_1', questions: [] },
});
const STOPPED = card('evt_stopped', 'stopped', {
  content: { stopped: ['Writing the headline'], finished: [], could_not_stop: [] },
});

function draw(events: ThreadEvent[], viewer: ApprovalViewer | null, request_key = 'req_1'): string {
  const view: ThreadView = {
    ...emptyThreadView(),
    chat: {
      chat_id: CHAT_ID,
      company_id: 'company_cards',
      title: 'Cards chat',
      state: 'idle',
      last_activity_at: '2026-12-23T12:00:00Z',
      hidden: false,
      campaign_run_ids: ['run_1'],
      created_at: '2026-12-23T12:00:00Z',
    },
    turns: [
      {
        turn_id: TURN_ID,
        company_id: 'company_cards',
        chat_id: CHAT_ID,
        seq: 1,
        role: 'owner',
        text: 'Make a page.',
        page_ref: null,
        request_key,
        edited_from_id: null,
        origin_tag: `studio:${CHAT_ID}`,
        created_at: '2026-12-23T12:00:00Z',
      },
    ],
    events,
  };
  return renderToStaticMarkup(
    createElement(ThreadPanel, { view, slots: makeThreadSlots(), viewer, on_decide: decideInChat }),
  );
}

const cardsOf = (html: string) => html.slice(html.indexOf('data-thread-cards="true"'));

test('CARDS: a stored page card shows the page name before the answer has any words', () => {
  const html = draw([PAGE], null);
  assert.ok(cardsOf(html).includes('Evening class page'));
  assert.ok(!html.includes('No cards in this turn yet.'));
});

test('CARDS: an owner sees Approve in the answer and a member does not', () => {
  const id = 'a0000000-0000-4000-8000-000000000001';
  assert.ok(cardsOf(draw([APPROVAL], { id, role: 'owner' })).includes('>Approve<'));
  assert.ok(!draw([APPROVAL], { id, role: 'member' }).includes('>Approve<'));
  assert.ok(!draw([APPROVAL], null).includes('>Approve<'));
});

test('CARDS: a question card reads as its words, never as stored JSON, and a stopped card is drawn once', () => {
  const html = draw([QUESTION, STOPPED], null);
  assert.ok(cardsOf(html).includes('Which class shall I build for?'));
  assert.ok(!html.includes('question_id'));
  assert.equal(html.split('Writing the headline').length - 1, 1);
});

test("F77-A3: the engine's audience card asks for keep, change or drop until the owner's stored message confirms it", () => {
  const plan = card('card:1', 'audience_plan', {
    record: { kind: 'audience_plan', id: 'set:run_1', revision: 1 },
    title: 'Your audiences',
    state: 'draft',
    content: { audiences: [{ name: 'Solo owners', tag: 'solo', reason: 'Half of the buyers.' }] },
  });
  const asking = cardsOf(draw([plan], null));
  assert.match(asking, /Solo owners.*Half of the buyers\..*Keep.*Change.*Drop.*Confirm the set/);
  assert.equal(asking.includes('{&quot;'), false, 'no stored JSON on the card');
  const reloaded = cardsOf(draw([plan], null, 'audience-confirm:card:1'));
  assert.match(reloaded, /Set confirmed/);
  assert.equal(reloaded.includes('Confirm the set'), false);
});
