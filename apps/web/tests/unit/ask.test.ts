import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { QuestionCard } from '../../src/components/ask/QuestionCard';
import {
  answerDraft,
  answerRequestKey,
  canSendCurrent,
  closeQuestion,
  defaultLoadQuestion,
  defaultSendAnswer,
  findQuestionCardInEvents,
  findSentAnswer,
  moveQuestion,
  newAnswerRequestKey,
  parseQuestionCard,
  primaryButtonLabel,
  progressLabel,
  questionIsOpen,
  selectChoice,
  sendCurrentAnswer,
  setCustomAnswer,
  startQuestionSession,
  type QuestionAnswer,
  type QuestionCardData,
} from '../../src/components/ask/questions';

const QUESTION_EVENT = {
  card_kind: 'question',
  chat_id: 'chat_demo_1',
  payload: {
    question_id: 'q_demo_1',
    questions: [
      {
        question_id: 'qu_demo_1',
        prompt: 'Which audience should the page speak to?',
        why: 'The first section changes with the audience.',
        choices: ['New leads', 'Returning buyers', 'Local walk-ins'],
        suggested_index: 1,
      },
      {
        question_id: 'qu_demo_2',
        prompt: 'How should the page sound?',
        why: 'The tone sets the headline and button words.',
        choices: ['Warm and plain', 'Short and direct', 'Playful'],
        suggested_index: 0,
      },
      {
        question_id: 'qu_demo_3',
        prompt: 'What should the page ask for?',
        why: 'This decides the form and the thank-you step.',
        choices: ['Book a call', 'Send a message'],
        allow_custom: true,
        custom_label: 'Type another result',
      },
    ],
  },
};

function card(): QuestionCardData {
  const parsed = parseQuestionCard(QUESTION_EVENT);
  assert.ok(parsed, 'the sample question event parses');
  return parsed;
}

function oneQuestionCard(): QuestionCardData {
  return {
    question_id: 'q_one',
    chat_id: 'chat_demo_1',
    questions: [
      {
        question_id: 'q_one',
        prompt: 'Pick one colour direction?',
        why: null,
        choices: [
          { label: 'Calm', suggested: false },
          { label: 'Bold', suggested: true },
        ],
        suggested_index: 1,
        allow_custom: true,
        custom_label: null,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// F78-A1 — an answer, a custom answer and each of several questions in turn
// are each one stored owner message; closing sends nothing and leaves it open.
// ---------------------------------------------------------------------------

test('F78-A1: a suggested choice, a chosen answer, a custom answer and each of three questions are one message each', () => {
  let session = startQuestionSession(card());
  assert.equal(session.status, 'open');
  assert.equal(session.index, 0);
  assert.equal(session.drafts[0].choice_index, 1, 'the suggested choice starts chosen');
  assert.equal(session.drafts[0].custom, '');
  assert.equal(primaryButtonLabel(session), 'Next');
  assert.equal(progressLabel(session), '1 of 3');
  assert.equal(canSendCurrent(session), true);

  // Question 1: press Next with the suggested choice.
  const first = sendCurrentAnswer(session);
  assert.ok(first.message);
  assert.deepEqual(first.message, {
    question_id: 'qu_demo_1',
    question_index: 0,
    text: 'Returning buyers',
    choice_index: 1,
  });
  assert.equal(first.alreadySent, false);
  session = first.session;
  assert.equal(session.index, 1);
  assert.equal(session.status, 'open');
  assert.equal(session.sent.length, 1);

  // Question 2: pick a different choice, then press Next.
  const suggestedSecond = answerDraft(session);
  assert.ok(suggestedSecond);
  assert.equal(suggestedSecond.text, 'Warm and plain', 'the second question also starts with its suggestion');
  session = selectChoice(session, 2);
  assert.equal(answerDraft(session)?.text, 'Playful');
  const second = sendCurrentAnswer(session);
  assert.ok(second.message);
  assert.deepEqual(second.message, {
    question_id: 'qu_demo_2',
    question_index: 1,
    text: 'Playful',
    choice_index: 2,
  });
  session = second.session;
  assert.equal(session.index, 2);
  assert.equal(primaryButtonLabel(session), 'Submit');

  // Question 3: the owner's own words, then Submit.
  session = setCustomAnswer(session, '  Ask them to reply by email  ');
  assert.equal(session.drafts[2].choice_index, null, 'a custom answer replaces the choice');
  const third = sendCurrentAnswer(session);
  assert.ok(third.message);
  assert.deepEqual(third.message, {
    question_id: 'qu_demo_3',
    question_index: 2,
    text: 'Ask them to reply by email',
    choice_index: null,
  });
  assert.equal(third.session.status, 'answered');
  assert.equal(third.session.sent.length, 3, 'one stored owner message per question');
  assert.equal(third.session.sent[0].text, 'Returning buyers');
  assert.equal(third.session.sent[1].text, 'Playful');
  assert.equal(third.session.sent[2].text, 'Ask them to reply by email');
  assert.equal(sendCurrentAnswer(third.session).message, null, 'an answered card sends nothing more');
});

test('F78-A1: a typed custom answer is used instead of a choice, and blank custom text falls back to the choice', () => {
  let session = startQuestionSession(card());
  session = setCustomAnswer(session, '   ');
  assert.equal(answerDraft(session)?.text, 'Returning buyers', 'blank custom text keeps the chosen suggestion');
  session = setCustomAnswer(session, 'People who asked for a price');
  assert.equal(session.drafts[0].choice_index, null);
  const sent = sendCurrentAnswer(session);
  assert.ok(sent.message);
  assert.equal(sent.message.text, 'People who asked for a price');
  assert.equal(sent.message.choice_index, null);
  assert.equal(sent.session.sent.length, 1);

  // Choosing after typing clears the typed words.
  let again = startQuestionSession(card());
  again = setCustomAnswer(again, 'Draft words');
  again = selectChoice(again, 0);
  assert.equal(again.drafts[0].custom, '');
  assert.equal(answerDraft(again)?.text, 'New leads');
});

test('F78-A1: closing the card sends nothing and leaves the question marked open', () => {
  const open = startQuestionSession(card());
  const closed = closeQuestion(open);
  assert.equal(closed.closed, true);
  assert.equal(closed.status, 'open', 'closing does not answer the question');
  assert.equal(questionIsOpen(closed), true);
  assert.equal(closed.sent.length, 0);
  const outcome = sendCurrentAnswer(closed);
  assert.equal(outcome.message, null, 'a closed card sends nothing');
  assert.equal(outcome.session, closed);

  // Closing half-way still leaves the card open and touches no sent message.
  let partial = startQuestionSession(card());
  partial = sendCurrentAnswer(partial).session;
  const closedHalf = closeQuestion(partial);
  assert.equal(closedHalf.closed, true);
  assert.equal(closedHalf.status, 'open');
  assert.equal(questionIsOpen(closedHalf), true);
  assert.equal(closedHalf.sent.length, 1);
  assert.equal(sendCurrentAnswer(closedHalf).message, null);
});

test('F78-A1: arrows move between questions, answers are not sent twice, and hidden answers stay hidden', () => {
  let session = startQuestionSession(card());
  session = moveQuestion(session, -1);
  assert.equal(session.index, 0, 'the first question has no previous');
  session = moveQuestion(session, 5);
  assert.equal(session.index, 2, 'the last question is the end');
  session = moveQuestion(session, -1);
  assert.equal(session.index, 1);

  let atStart = startQuestionSession(card());
  const sentFirst = sendCurrentAnswer(atStart);
  assert.ok(sentFirst.message);
  atStart = sentFirst.session;
  assert.equal(atStart.sent.length, 1);
  // Going back with the arrow and pressing Next again does not send a second message.
  const back = moveQuestion(atStart, -1);
  const repeat = sendCurrentAnswer(back);
  assert.equal(repeat.alreadySent, true);
  assert.equal(repeat.message, null);
  assert.equal(repeat.session.sent.length, 1);
  assert.equal(repeat.session.index, 1);
  assert.equal(findSentAnswer(repeat.session, 0)?.text, 'Returning buyers');
});

test('F78-A1: the question card draws choices, custom answer, counter, arrows, Next/Submit and close/collapse', () => {
  const html = renderToStaticMarkup(
    createElement(QuestionCard, {
      chat_id: 'chat_demo_1',
      question_id: 'q_demo_1',
      question: card(),
    }),
  );
  assert.match(html, /role="region"/);
  assert.ok(html.includes('Which audience should the page speak to?'));
  assert.ok(html.includes('The first section changes with the audience.'));
  assert.ok(html.includes('1.') && html.includes('Returning buyers'));
  assert.match(html, /value="1"[^>]*checked=""|checked=""[^>]*value="1"/, 'the suggested choice is chosen');
  assert.ok(html.includes('Enter custom answer'));
  assert.ok(html.includes('aria-label="Go to previous question"'));
  assert.ok(html.includes('aria-label="Go to next question"'));
  assert.ok(html.includes('1 of 3'));
  assert.ok(html.includes('aria-label="Collapse question"'));
  assert.ok(html.includes('aria-label="Close question"'));
  assert.match(html, /<button[^>]*>Next<\/button>/);
  assert.ok(html.includes('fs-btn-primary'));

  const single = renderToStaticMarkup(
    createElement(QuestionCard, {
      chat_id: 'chat_demo_1',
      question_id: 'q_one',
      question: oneQuestionCard(),
    }),
  );
  assert.match(single, /<button[^>]*>Submit<\/button>/, 'the only question has Submit');
  assert.ok(!single.includes('data-question-counter'), 'no counter when there is one question');
  assert.ok(!single.includes('aria-label="Go to previous question"'));
  assert.match(single, /value="1"[^>]*checked=""|checked=""[^>]*value="1"/);

  const loading = renderToStaticMarkup(
    createElement(QuestionCard, { chat_id: 'chat_demo_1', question_id: 'q_demo_1' }),
  );
  assert.ok(loading.includes('Loading the question.'));
});

test('F78-A1: the question event parser reads several questions or one, and refuses an unknown shape', () => {
  const parsed = card();
  assert.equal(parsed.question_id, 'q_demo_1');
  assert.equal(parsed.chat_id, 'chat_demo_1');
  assert.equal(parsed.questions.length, 3);
  assert.equal(parsed.questions[0].suggested_index, 1);
  assert.equal(parsed.questions[2].allow_custom, true);
  assert.equal(parsed.questions[2].custom_label, 'Type another result');

  const single = parseQuestionCard({
    question_id: 'q_single',
    question: 'Which page first?',
    why: 'It decides the starting point.',
    choices: ['The quiz', 'The booking page'],
    suggested_index: 1,
    allow_custom: false,
  });
  assert.ok(single);
  assert.equal(single.questions.length, 1);
  assert.equal(single.questions[0].choices[1].suggested, true);
  assert.equal(single.questions[0].allow_custom, false);

  assert.equal(parseQuestionCard({ card_kind: 'picture', payload: { question_id: 'q_x' } }), null);
  assert.equal(parseQuestionCard({ question_id: 'q_x', questions: [] }), null);
  assert.equal(parseQuestionCard({ questions: 'not a list' }), null);
  assert.equal(parseQuestionCard(null), null);
});

test('F78-A1: phase one\'s question card event is read by record id, content text/lines/choices and event view', () => {
  // Phase one F09: card_event.json with card_kind question, record {question,id},
  // content {text, lines, choices} and state waiting_on_owner.
  const phaseOneEvent = {
    schema_version: '1.0',
    client_id: 'client_demo_a',
    workspace_id: 'workspace_demo_a',
    location_id: 'location_demo_a',
    run_id: 'run_demo_a',
    event_id: 'card_event:abc123',
    occurred_at: '2026-12-22T14:30:00Z',
    event_type: 'card',
    card_kind: 'question',
    record: { kind: 'question', id: 'question-1' },
    title: 'A question for you',
    state: 'waiting_on_owner',
    pictures: [],
    content: {
      text: 'Which sounds most like you?',
      lines: ['It picks the words for the first section.'],
      choices: ['I work alone', 'I make videos'],
    },
    next_actions: [],
  };
  const parsed = parseQuestionCard(phaseOneEvent);
  assert.ok(parsed, 'phase one card event parses');
  assert.equal(parsed.question_id, 'question-1');
  assert.equal(parsed.event_id, 'card_event:abc123');
  assert.equal(parsed.chat_id, null);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].question_id, 'question-1');
  assert.equal(parsed.questions[0].prompt, 'Which sounds most like you?');
  assert.equal(parsed.questions[0].why, 'It picks the words for the first section.');
  assert.deepEqual(parsed.questions[0].choices.map((choice) => choice.label), ['I work alone', 'I make videos']);
  assert.equal(parsed.questions[0].suggested_index, null, 'phase one suggests no choice');
  assert.equal(parsed.questions[0].allow_custom, true);

  // Matched by its record id or by its stored event id.
  assert.ok(findQuestionCardInEvents([phaseOneEvent], 'question-1'));
  assert.ok(findQuestionCardInEvents({ events: [phaseOneEvent] }, 'card_event:abc123'));
  assert.equal(findQuestionCardInEvents([phaseOneEvent], 'question-other'), null);

  // F76's event view: the card payload is content and the event id is the only id.
  const eventView = {
    event_id: 'card_event:def456',
    chat_id: 'chat_demo_1',
    turn_id: null,
    run_id: 'run_demo_a',
    seq: 2,
    kind: 'card',
    text: null,
    step: null,
    state: null,
    line: null,
    card_kind: 'question',
    card: { text: 'Ready to go?', choices: ['Yes', 'No'] },
    origin_tag: 'studio:chat_demo_1',
    created_at: '2026-12-22T14:30:01Z',
    outside: false,
  };
  const fromView = parseQuestionCard(eventView);
  assert.ok(fromView);
  assert.equal(fromView.question_id, 'card_event:def456');
  assert.equal(fromView.event_id, 'card_event:def456');
  assert.equal(fromView.chat_id, 'chat_demo_1');
  assert.equal(fromView.questions[0].prompt, 'Ready to go?');
  assert.deepEqual(fromView.questions[0].choices.map((choice) => choice.label), ['Yes', 'No']);
  assert.ok(findQuestionCardInEvents({ ok: true, events: [eventView] }, 'card_event:def456'));

  // Content that carries its question and reason only in lines.
  const linesOnly = parseQuestionCard({
    card_kind: 'question',
    record: { kind: 'question', id: 'question-lines' },
    content: { lines: ['Which page comes first?', 'It decides where visitors land.'], choices: [] },
  });
  assert.ok(linesOnly);
  assert.equal(linesOnly.questions[0].prompt, 'Which page comes first?');
  assert.equal(linesOnly.questions[0].why, 'It decides where visitors land.');
  assert.deepEqual(linesOnly.questions[0].choices, []);

  // An explicit payload question_id wins over an outer envelope id.
  const wrapped = parseQuestionCard({
    id: 'event-wrapper-1',
    card_kind: 'question',
    payload: { question_id: 'q_inner', question: 'Wrapped?', choices: ['Yes'] },
  });
  assert.ok(wrapped);
  assert.equal(wrapped.question_id, 'q_inner');
  assert.equal(wrapped.questions[0].prompt, 'Wrapped?');

  // The drawn card shows the phase one question, its why line, choices and Submit.
  const html = renderToStaticMarkup(
    createElement(QuestionCard, {
      chat_id: 'chat_demo_1',
      question_id: 'question-1',
      question: parsed,
    }),
  );
  assert.ok(html.includes('Which sounds most like you?'));
  assert.ok(html.includes('It picks the words for the first section.'));
  assert.ok(html.includes('I work alone') && html.includes('I make videos'));
  assert.equal(/value="[01]"[^>]*checked=""|checked=""[^>]*value="[01]"/.test(html), false, 'no choice is pre-chosen');
  assert.ok(html.includes('Enter custom answer'));
  assert.match(html, /<button[^>]*>Submit<\/button>/);
});

test('F78-A1: the waiting card is found in an events answer by its question id', () => {
  const events = [
    { event_id: 'evt_1', card_kind: 'picture', payload: { media_ref: 'media_demo_1' } },
    { event_id: 'evt_2', ...QUESTION_EVENT },
    { event_id: 'evt_3', card_kind: 'question', payload: { question_id: 'q_other', questions: [{ prompt: 'Other?', choices: ['Yes'] }] } },
  ];
  const found = findQuestionCardInEvents({ events }, 'q_demo_1');
  assert.ok(found);
  assert.equal(found.questions.length, 3);
  assert.equal(findQuestionCardInEvents({ events }, 'q_missing'), null);
  assert.equal(findQuestionCardInEvents('nope', 'q_demo_1'), null);

  // A single question in the event envelope itself also parses.
  const direct = findQuestionCardInEvents(
    [{ event_type: 'question', question_id: 'q_direct', question: 'Ready?', choices: ['Yes', 'No'] }],
    'q_direct',
  );
  assert.ok(direct);
  assert.equal(direct.questions[0].prompt, 'Ready?');
});

test('F78-A1: the default sender stores one message through /api/message with a request key and never calls a provider', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const saved = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true, created: true }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const answer: QuestionAnswer = {
      question_id: 'qu_demo_1',
      question_index: 0,
      text: 'Returning buyers',
      choice_index: 1,
    };
    await defaultSendAnswer({ chat_id: 'chat_demo_1', question_id: 'qu_demo_1', answer });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/message');
    assert.equal(calls[0].init?.method, 'POST');
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    // F75's POST /api/message send shape: action, chat_id, text and request_key.
    assert.deepEqual(Object.keys(body).sort(), ['action', 'chat_id', 'request_key', 'text']);
    assert.equal(body.action, 'send');
    assert.equal(body.chat_id, 'chat_demo_1');
    assert.equal(body.text, 'Returning buyers');
    assert.match(String(body.request_key), /^answer_[a-z0-9]+$/);
    assert.equal(calls[0].init?.credentials, 'same-origin');
    assert.equal(calls[0].url.startsWith('http'), false, 'no outside address is called');

    // A retry keeps the same request key so F75 stores one owner message.
    await defaultSendAnswer({
      chat_id: 'chat_demo_1',
      question_id: 'qu_demo_1',
      answer,
      request_key: 'answer_keep_1',
    });
    assert.equal(calls.length, 2);
    assert.equal(
      (JSON.parse(String(calls[1].init?.body)) as Record<string, unknown>).request_key,
      'answer_keep_1',
    );
  } finally {
    globalThis.fetch = saved;
  }
});

test('F78-A1: one request key per answer, kept on retry of the same answer and fresh for a new one', () => {
  let seq = 0;
  const makeKey = () => `answer_test_${++seq}`;
  const first: QuestionAnswer = { question_id: 'qu_demo_1', question_index: 0, text: 'Returning buyers', choice_index: 1 };

  const one = answerRequestKey(null, first, makeKey);
  assert.equal(one.request_key, 'answer_test_1');
  assert.deepEqual(one.state, { question_index: 0, text: 'Returning buyers', request_key: 'answer_test_1' });

  const retry = answerRequestKey(one.state, { ...first }, makeKey);
  assert.equal(retry.request_key, 'answer_test_1', 'the same answer reuses its key');
  assert.equal(seq, 1);

  const changed = answerRequestKey(one.state, { ...first, text: 'New leads' }, makeKey);
  assert.equal(changed.request_key, 'answer_test_2');
  const nextQuestion = answerRequestKey(one.state, { ...first, question_index: 1 }, makeKey);
  assert.equal(nextQuestion.request_key, 'answer_test_3');

  const generated = newAnswerRequestKey();
  assert.match(generated, /^answer_[a-z0-9]+$/);
  assert.notEqual(generated, newAnswerRequestKey());
});

test('F78-A1: the default sender and loader fail with a plain line and use only app routes', async () => {
  const calls: string[] = [];
  const saved = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ ok: false, message: 'The answer could not be stored.' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await assert.rejects(
      defaultSendAnswer({
        chat_id: 'chat_demo_1',
        question_id: 'q_demo_1',
        answer: { question_id: 'q_demo_1', question_index: 0, text: 'Yes', choice_index: 0 },
      }),
      /The answer could not be stored\./,
    );
    assert.deepEqual(calls, ['/api/message']);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ events: [{ card_kind: 'question', payload: QUESTION_EVENT.payload }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const loaded = await defaultLoadQuestion({ chat_id: 'chat_demo_1', question_id: 'q_demo_1' });
    assert.ok(loaded);
    assert.equal(loaded.questions.length, 3);
    assert.equal(calls[1], '/api/events?chat_id=chat_demo_1');
    assert.equal(calls[1].startsWith('http'), false);
  } finally {
    globalThis.fetch = saved;
  }
});
