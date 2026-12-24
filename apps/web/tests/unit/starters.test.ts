import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { modelConnectionReportSchema } from '../../src/lib/contract/cloud';
import { workingModeSchema } from '../../src/lib/contract/common';
import {
  ALL_STARTERS,
  CHATS_ROUTE,
  CONNECTIONS_HREF,
  FIGMA_ATTACH_NOTE,
  FIRST_CAMPAIGN_LINE,
  HOME_HEADING,
  LINK_IT_FIRST,
  LINK_TOOLS_STRIP,
  MESSAGE_ROUTE,
  MODE_COMMAND,
  NO_MODEL_LINKED,
  PHASE_ONE_COMMANDS,
  STARTER_PAGES,
  brainFolded,
  chatHref,
  findStarter,
  findWay,
  homeReducer,
  initialHomeState,
  linkedToolKinds,
  makeHomeSendClient,
  modeCommand,
  modeLabel,
  modelChipLabel,
  modelChoices,
  newRequestKey,
  normalizeMode,
  readStripDismissed,
  requestModeChange,
  selectedStarter,
  sendHomeMessage,
  starterBlocked,
  startersOnPage,
  wayBlocked,
  writeStripDismissed,
  type FetchLike,
  type HomeSendDeps,
  type HomeState,
  type ModelConnection,
  type PhaseOneCommand,
} from '../../src/lib/starters';
import { HomeScreen, HOME_CSS, type AdPickerProps } from '../../src/components/home/HomeScreen';
import { ComposerBox, COMPOSER_CSS } from '../../src/components/composer/ComposerBox';
import { apiFetch, setMemorySession } from '../../src/lib/auth/client';
import { COMING_IN_BUILD } from '../../src/lib/nav';
import { PARTS } from '../../src/lib/parts';
import HomePage from '../../src/app/page';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const homeFile = join(webRoot, 'src/components/home/HomeScreen.tsx');
const composerFile = join(webRoot, 'src/components/composer/ComposerBox.tsx');
const startersFile = join(webRoot, 'src/lib/starters.ts');
const pageFile = join(webRoot, 'src/app/page.tsx');
const globalsFile = join(webRoot, 'src/app/globals.css');

function renderHome(props: Parameters<typeof HomeScreen>[0] = {}): string {
  return renderToStaticMarkup(createElement(HomeScreen, props));
}

function renderComposer(props: Parameters<typeof ComposerBox>[0]): string {
  return renderToStaticMarkup(createElement(ComposerBox, props));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type RecordedCall = { url: string; method: string; body: Record<string, unknown> | null };

function recordingFetch(options: { createStatus?: number; messageStatus?: number; delayMs?: number } = {}) {
  const events: string[] = [];
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url, method, body });
    events.push(`start:${url}`);
    if (url === CHATS_ROUTE) {
      events.push(`end:${url}`);
      if (options.createStatus && options.createStatus >= 400) {
        return jsonResponse({ ok: false, message: 'The chat was refused.' }, options.createStatus);
      }
      return jsonResponse({ ok: true, chat: { chat_id: 'chat_first' } }, 201);
    }
    if (url === MESSAGE_ROUTE) {
      if (options.delayMs) await new Promise((done) => setTimeout(done, options.delayMs));
      events.push(`end:${url}`);
      if (options.messageStatus && options.messageStatus >= 400) {
        return jsonResponse({ ok: false, message: 'The message was refused.' }, options.messageStatus);
      }
      return jsonResponse({ ok: true });
    }
    events.push(`unexpected:${url}`);
    return jsonResponse({ ok: false, message: 'Unexpected route.' }, 404);
  };
  return { events, calls, fetchImpl };
}

const CONNECTIONS: ModelConnection[] = [
  {
    connection_id: 'conn_a',
    connection_name: 'Studio Connection A',
    kind: 'provider_style',
    healthy: true,
    chosen: true,
    last_passed_at: '2026-12-23T07:00:00Z',
  },
  {
    connection_id: 'conn_b',
    connection_name: 'Studio Connection B',
    kind: '9router_style',
    healthy: false,
    chosen: false,
    last_passed_at: null,
  },
];

const ALL_LINKED = {
  convert_and_flow: true,
  ad_accounts: true,
  google_tag_manager: true,
  media_tools: true,
  figma: true,
};

// ---------------------------------------------------------------------------
// F74-A1 — sending creates one chat, stores the message before forwarding it,
// and opens that chat's conversation.
// ---------------------------------------------------------------------------

test('F74-A1: sending from the home box creates one chat, stores before forwarding, then opens the conversation', async () => {
  const rec = recordingFetch({ delayMs: 5 });
  const client = makeHomeSendClient(rec.fetchImpl);
  const deps: HomeSendDeps = {
    ...client,
    navigate: (href) => {
      rec.events.push(`navigate:${href}`);
    },
  };

  const outcome = await sendHomeMessage(
    { chat_id: null, text: 'Make me a page for the spring offer.', request_key: 'req_home_1' },
    deps,
  );

  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.chat_id, 'chat_first');
    assert.equal(outcome.href, chatHref('chat_first'));
  }
  assert.deepEqual(rec.calls.map((call) => call.url), [CHATS_ROUTE, MESSAGE_ROUTE]);
  assert.equal(rec.calls[0].method, 'POST');
  assert.deepEqual(rec.calls[0].body, { first_message: 'Make me a page for the spring offer.' });
  assert.equal(rec.calls[1].method, 'POST');
  assert.deepEqual(rec.calls[1].body, {
    chat_id: 'chat_first',
    text: 'Make me a page for the spring offer.',
    page_ref: null,
    request_key: 'req_home_1',
  });
  // One chat, then the message route (which stores the turn and queues its job
  // before forwarding), and only then the conversation address.
  assert.deepEqual(rec.events, [
    `start:${CHATS_ROUTE}`,
    `end:${CHATS_ROUTE}`,
    `start:${MESSAGE_ROUTE}`,
    `end:${MESSAGE_ROUTE}`,
    'navigate:/c/chat_first',
  ]);
});

test('F74-A1: an existing chat sends straight through the message route; failures keep the text and open nothing', async () => {
  const rec = recordingFetch();
  const client = makeHomeSendClient(rec.fetchImpl);
  const navigated: string[] = [];
  const deps: HomeSendDeps = { ...client, navigate: (href) => navigated.push(href) };

  const existing = await sendHomeMessage(
    { chat_id: 'chat_existing', text: 'Another question.', request_key: 'req_home_2' },
    deps,
  );
  assert.equal(existing.ok, true);
  assert.deepEqual(rec.calls.map((call) => call.url), [MESSAGE_ROUTE]);
  assert.deepEqual(rec.calls[0].body, {
    chat_id: 'chat_existing',
    text: 'Another question.',
    page_ref: null,
    request_key: 'req_home_2',
  });
  assert.deepEqual(navigated, ['/c/chat_existing']);

  const empty = recordingFetch();
  const emptyNav: string[] = [];
  const emptyOutcome = await sendHomeMessage(
    { chat_id: null, text: '   ', request_key: 'req_empty' },
    { ...makeHomeSendClient(empty.fetchImpl), navigate: (href) => emptyNav.push(href) },
  );
  assert.equal(emptyOutcome.ok, false);
  assert.equal(empty.calls.length, 0);
  assert.deepEqual(emptyNav, []);

  const createFailed = recordingFetch({ createStatus: 500 });
  const failedCreate = await sendHomeMessage(
    { chat_id: null, text: 'Hello there.', request_key: 'req_fail_1' },
    { ...makeHomeSendClient(createFailed.fetchImpl), navigate: () => assert.fail('must not open a chat') },
  );
  assert.equal(failedCreate.ok, false);
  if (!failedCreate.ok) assert.equal(failedCreate.message, 'The chat was refused.');
  assert.deepEqual(createFailed.calls.map((call) => call.url), [CHATS_ROUTE]);

  const messageFailed = recordingFetch({ messageStatus: 503 });
  const failedMessage = await sendHomeMessage(
    { chat_id: null, text: 'Hello again.', request_key: 'req_fail_2' },
    { ...makeHomeSendClient(messageFailed.fetchImpl), navigate: () => assert.fail('must not open after a refused message') },
  );
  assert.equal(failedMessage.ok, false);
  if (!failedMessage.ok) {
    assert.equal(failedMessage.message, 'The message was refused.');
    assert.equal(failedMessage.chat_id, 'chat_first', 'the created chat id is kept so a retry does not make a second chat');
  }
  assert.deepEqual(messageFailed.calls.map((call) => call.url), [CHATS_ROUTE, MESSAGE_ROUTE]);

  // A retry with the returned chat id reuses that chat and sends only the message.
  const retry = recordingFetch();
  const retried = await sendHomeMessage(
    { chat_id: 'chat_first', text: 'Hello again.', request_key: 'req_fail_2' },
    { ...makeHomeSendClient(retry.fetchImpl), navigate: () => undefined },
  );
  assert.equal(retried.ok, true);
  assert.deepEqual(retry.calls.map((call) => call.url), [MESSAGE_ROUTE]);

  assert.match(newRequestKey(), /^home_[A-Za-z0-9_-]+$/);
});

test('F74-A1: the home send client uses apiFetch, carrying the memory session inside a frame and the cookie on a top page', async () => {
  const originalFetch = globalThis.fetch;
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return jsonResponse({ ok: true, chat: { chat_id: 'chat_first' } }, 201);
  }) as typeof fetch;
  try {
    setMemorySession({ token: 'mem_session_token' });
    const client = makeHomeSendClient(apiFetch);
    const created = await client.createChat({ first_message: 'Hello from the frame.' });
    assert.deepEqual(created, { chat_id: 'chat_first' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, CHATS_ROUTE);
    const framedHeaders = new Headers(seen[0].init?.headers);
    assert.equal(framedHeaders.get('x-ufa-session'), 'mem_session_token');
    assert.equal(framedHeaders.get('x-fs-frame'), '1');
    assert.equal(seen[0].init?.credentials, 'omit');
    assert.deepEqual(JSON.parse(String(seen[0].init?.body)), { first_message: 'Hello from the frame.' });

    setMemorySession(null);
    await client.createChat({ first_message: 'Hello from the top page.' });
    assert.equal(seen.length, 2);
    const topHeaders = new Headers(seen[1].init?.headers);
    assert.equal(topHeaders.get('x-ufa-session'), null);
    assert.equal(topHeaders.get('x-fs-frame'), '0');
    assert.equal(seen[1].init?.credentials, 'same-origin');
  } finally {
    setMemorySession(null);
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// F74-A2 — a starter shows its ways, a back arrow, a ready sentence and a
// removable tag; back or remove tag clears only the ready sentence.
// ---------------------------------------------------------------------------

test('F74-A2: six starters on page one, six more on page two, and Make a page has the six ways to start', () => {
  assert.equal(STARTER_PAGES.length, 2);
  assert.equal(startersOnPage(0).length, 6);
  assert.equal(startersOnPage(1).length, 6);
  assert.deepEqual(
    startersOnPage(0).map((starter) => starter.title),
    ['Plan my next move', 'Make a page', 'Make a quiz', 'Raise my sign-ups', 'See what worked', 'Match a page to an ad'],
  );
  for (const starter of ALL_STARTERS) {
    assert.equal(starter.lines.length, 2, `${starter.title} has two grey lines`);
    assert.ok(starter.ready_sentence.length > 0);
    assert.ok(starter.ways.length > 0, `${starter.title} has ways to start`);
  }
  const makePage = findStarter('make_page');
  assert.ok(makePage);
  assert.deepEqual(
    makePage!.ways.map((way) => way.title.toLowerCase()),
    [
      'from one of my ads',
      'from a campaign',
      'from a web page i like',
      'from a design in figma',
      'from a page i already have',
      'from a short brief',
    ],
  );
});

test('F74-A2: choosing a starter or way only fills the box; back and remove tag clear only the ready sentence', () => {
  const start = initialHomeState();
  assert.equal(start.text, '');
  assert.equal(start.selected_starter_id, null);

  const starter = findStarter('make_page');
  const way = findWay(starter, 'from_brief');
  assert.ok(starter && way);

  const picked = homeReducer(start, { type: 'select_starter', id: 'make_page' });
  assert.equal(picked.selected_starter_id, 'make_page');
  assert.equal(picked.selected_way_id, null);
  assert.equal(picked.text, starter!.ready_sentence);
  assert.equal(picked.ready_applied, true);

  const choseWay = homeReducer(picked, { type: 'select_way', id: 'from_brief' });
  assert.equal(choseWay.selected_way_id, 'from_brief');
  assert.equal(choseWay.text, way!.ready_sentence);
  assert.equal(choseWay.ready_applied, true);

  const back = homeReducer(choseWay, { type: 'back' });
  assert.equal(back.selected_starter_id, null);
  assert.equal(back.selected_way_id, null);
  assert.equal(back.text, '', 'an untouched ready sentence is cleared');
  assert.equal(back.ready_applied, false);

  // Owner-typed words survive both back and removing the tag.
  const typed = homeReducer(picked, { type: 'edit_text', text: 'my own words for this page' });
  assert.equal(typed.ready_applied, false);
  assert.equal(typed.text, 'my own words for this page');
  const removedTyped = homeReducer(typed, { type: 'remove_tag' });
  assert.equal(removedTyped.selected_starter_id, null);
  assert.equal(removedTyped.text, 'my own words for this page');

  const removedReady = homeReducer(picked, { type: 'remove_tag' });
  assert.equal(removedReady.text, '');

  const clearedByOwner = homeReducer(typed, { type: 'edit_text', text: '' });
  assert.equal(homeReducer(clearedByOwner, { type: 'back' }).text, '');

  // The second page stays the second page when a starter is left.
  const pageTwo = homeReducer(homeReducer(start, { type: 'next_page' }), { type: 'select_starter', id: 'write_my_ads' });
  assert.equal(pageTwo.page, 1);
  assert.equal(homeReducer(pageTwo, { type: 'back' }).page, 1);
  assert.equal(homeReducer(start, { type: 'prev_page' }).page, 0);
});

test('F74-A2: words the owner typed stay through a starter, a way, a picked ad and back', () => {
  const words = 'Use my grandmother story';
  let state = homeReducer(initialHomeState(), { type: 'edit_text', text: words });
  for (const action of [
    { type: 'select_starter', id: 'make_page' },
    { type: 'select_way', id: 'from_ad' },
    { type: 'pick_ad', name: 'Spring Offer Ad', ad_id: 'cr_1' },
  ] as const) {
    state = homeReducer(state, action);
    assert.equal(state.text, words, action.type);
  }
  assert.deepEqual([state.selected_starter_id, state.selected_way_id, state.ad_id], ['make_page', 'from_ad', 'cr_1']);
  assert.equal(homeReducer(state, { type: 'back' }).text, words);
});

test('F74-A2: the screen shows the starters, then the ways with a back arrow, ready sentence and removable tag', () => {
  const initial = renderHome();
  assert.ok(initial.includes(HOME_HEADING));
  assert.ok(initial.includes('>Starters<'));
  assert.ok(initial.includes('1 of 2'));
  for (const starter of startersOnPage(0)) {
    assert.ok(initial.includes(starter.title), `starter ${starter.title}`);
  }
  assert.ok(!initial.includes('From one of my ads'), 'ways are not shown before a starter is chosen');

  const selected = homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' });
  const waysHtml = renderHome({ initial_state: selected });
  assert.ok(waysHtml.includes('aria-label="Back to starters"'));
  assert.ok(!waysHtml.includes('<h2 class="fs-home-starters-title">'), 'the back arrow replaces the word Starters');
  assert.ok(waysHtml.includes('From one of my ads'));
  assert.ok(waysHtml.includes('From a short brief'));
  assert.ok(waysHtml.includes('Make me a page.'), 'the ready sentence fills the box');
  assert.ok(waysHtml.includes('Remove Make a page'), 'a removable tag with the starter name sits in the box');
  assert.ok(!waysHtml.includes('Make a quiz'), 'the six starter cards are replaced');

  const typed = homeReducer(selected, { type: 'edit_text', text: 'Words I typed' });
  const typedHtml = renderHome({ initial_state: typed, linked_tools: ALL_LINKED });
  assert.ok(typedHtml.includes('Words I typed'));
});

test('F74-A2: the ad picker slot opens from the ad way, a picked ad fills the sentence, and nothing sends', () => {
  const starter = findStarter('make_page');
  const adWay = findWay(starter, 'from_ad');
  assert.ok(adWay?.opens_ad_picker);
  const pickedWay = homeReducer(
    homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' }),
    { type: 'select_way', id: 'from_ad' },
  );
  assert.equal(pickedWay.ad_picker_open, true);

  const seen: AdPickerProps[] = [];
  const adPicker = (props: AdPickerProps) => {
    seen.push(props);
    return props.open ? createElement('div', { 'data-testid': 'ad-picker-open' }) : null;
  };
  const openHtml = renderHome({
    initial_state: pickedWay,
    linked_tools: ALL_LINKED,
    ad_picker: adPicker,
  });
  assert.ok(openHtml.includes('id="fs-slot-ad-picker"'));
  assert.ok(openHtml.includes('data-slot="ad-picker"'));
  assert.ok(openHtml.includes('data-testid="ad-picker-open"'));
  assert.equal(seen[0].open, true);

  const picked = homeReducer(pickedWay, { type: 'pick_ad', name: 'Spring Offer Ad' });
  assert.equal(picked.ad_picker_open, false);
  assert.equal(picked.ad_name, 'Spring Offer Ad');
  assert.ok(picked.text.includes('Spring Offer Ad'));
  assert.equal(picked.ready_applied, true);
  assert.equal(findWay(starter, 'from_ad')!.ready_sentence.startsWith('Make a page'), true);
});

// ---------------------------------------------------------------------------
// F74-A3 — every starter and way names a phase one command that exists; an
// unlinked tool says "link it first" and leads to Connections.
// ---------------------------------------------------------------------------

test('F74-A3: every starter and way names a phase one command that exists', () => {
  // shortcut: checked against a hand list; read the pinned pack once F95 lands.
  const known = new Set<string>(PHASE_ONE_COMMANDS);
  assert.equal(known.size, PHASE_ONE_COMMANDS.length, 'the phase one command list has no duplicates');
  for (const name of ['campaign.set_mode', 'page.build', 'page.change_by_asking', 'page.change_text', 'approval.ask']) {
    assert.ok(known.has(name), `phase one command ${name} exists`);
  }
  for (const starter of ALL_STARTERS) {
    assert.ok(starter.commands.length > 0, `${starter.title} names a command`);
    for (const command of starter.commands) {
      assert.ok(known.has(command), `${starter.title} command ${command} exists`);
    }
    for (const way of starter.ways) {
      assert.ok(way.commands.length > 0, `${starter.title} / ${way.title} names a command`);
      for (const command of way.commands) {
        assert.ok(known.has(command), `${starter.title} / ${way.title} command ${command} exists`);
      }
    }
  }
  assert.ok(PHASE_ONE_COMMANDS.includes('page.build'));
});

test('F74-A3: a tool that is not linked says so and is greyed until Brain is folded; Figma offers the plain way beside it', () => {
  const makePage = findStarter('make_page')!;
  const figmaWay = findWay(makePage, 'from_figma')!;
  const briefWay = findWay(makePage, 'from_brief')!;

  assert.equal(starterBlocked(findStarter('see_what_worked')!, {}), true);
  assert.equal(starterBlocked(makePage, {}), false);
  assert.equal(wayBlocked(figmaWay, {}), true);
  assert.equal(wayBlocked(briefWay, {}), false);
  assert.equal(wayBlocked(figmaWay, { figma: true }), false);

  const startersHtml = renderHome({ linked_tools: {} });
  assert.ok(startersHtml.includes(LINK_IT_FIRST));
  assert.equal(startersHtml.includes(COMING_IN_BUILD), false, 'Brain is folded, so the connection controls are no longer greyed');
  assert.ok(startersHtml.includes(`href="${CONNECTIONS_HREF}"`), 'the connection control links to Connections now that Brain is folded');
  assert.ok(startersHtml.includes('>See what worked<'));

  const selected = homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' });
  const waysHtml = renderHome({ initial_state: selected, linked_tools: {} });
  assert.ok(waysHtml.includes(LINK_IT_FIRST));
  assert.equal(waysHtml.includes(COMING_IN_BUILD), false, 'Brain is folded, so the link-it-first ways are no longer greyed');
  assert.ok(waysHtml.includes(`href="${CONNECTIONS_HREF}"`), 'the link-it-first ways point at Connections now that Brain is folded');
  assert.ok(waysHtml.includes(FIGMA_ATTACH_NOTE));
  assert.ok(waysHtml.includes('>From a short brief<'), 'an unlinked-tool way is not the only card');

  const linkedHtml = renderHome({ initial_state: selected, linked_tools: ALL_LINKED });
  assert.ok(!linkedHtml.includes(LINK_IT_FIRST), 'a linked tool opens the way instead of saying link it first');
  assert.ok(!linkedHtml.includes(FIGMA_ATTACH_NOTE));
  assert.ok(
    linkedHtml.includes('aria-label="Link tools: Convert &amp; Flow, Ad accounts, Google Tag Manager, Media tools, Figma"'),
    'the Link tools button shows the logos of what is linked with their names',
  );
  assert.deepEqual(linkedToolKinds(ALL_LINKED), ['convert_and_flow', 'ad_accounts', 'google_tag_manager', 'media_tools', 'figma']);
});

// ---------------------------------------------------------------------------
// F74-A4 — the mode chip shows the stored mode and changes only through
// campaign.set_mode; the model chip offers only this company's connections.
// ---------------------------------------------------------------------------

test('F74-A4: the mode chip shows the stored mode and changes only through campaign.set_mode', async () => {
  for (const sample of CONNECTIONS) modelConnectionReportSchema.parse(sample);
  assert.equal(workingModeSchema.parse('do_it_for_me'), 'do_it_for_me');
  assert.equal(workingModeSchema.parse('drive_it_myself'), 'drive_it_myself');

  assert.equal(modeLabel('do_it_for_me'), 'Do it for me');
  assert.equal(modeLabel('drive_it_myself'), 'Let me drive');
  assert.equal(normalizeMode('drive_it_myself'), 'drive_it_myself');
  assert.equal(normalizeMode('something-else'), 'do_it_for_me');
  assert.equal(MODE_COMMAND, 'campaign.set_mode');

  assert.deepEqual(modeCommand('drive_it_myself', 'run_demo'), {
    action: 'campaign.set_mode',
    inputs: { working_mode: 'drive_it_myself' },
    run_id: 'run_demo',
  });
  assert.deepEqual(modeCommand('do_it_for_me'), {
    action: 'campaign.set_mode',
    inputs: { working_mode: 'do_it_for_me' },
  });

  const sent: PhaseOneCommand[] = [];
  const changed = await requestModeChange('drive_it_myself', {
    working_mode: 'do_it_for_me',
    campaign_run_id: 'run_demo',
    run_command: (command) => {
      sent.push(command);
      return { state: 'done' };
    },
  });
  assert.equal(changed.ok, true);
  assert.deepEqual(sent, [{ action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, run_id: 'run_demo' }]);
  assert.deepEqual(changed.command, sent[0]);

  const refused = await requestModeChange('drive_it_myself', {
    working_mode: 'do_it_for_me',
    run_command: () => ({ state: 'refused', message: 'No campaign here.' }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, 'No campaign here.');

  const unconnected = await requestModeChange('drive_it_myself', { working_mode: 'do_it_for_me' });
  assert.equal(unconnected.ok, false);
  assert.equal(unconnected.command, null);

  const same = await requestModeChange('do_it_for_me', {
    working_mode: 'do_it_for_me',
    run_command: () => assert.fail('the same mode sends no command'),
  });
  assert.equal(same.ok, true);
  assert.equal(same.command, null);

  const driving = renderComposer({ chat_id: 'chat_1', working_mode: 'drive_it_myself' });
  assert.ok(driving.includes('Let me drive'));
  assert.ok(!driving.includes('Do it for me'));
  const doing = renderComposer({ chat_id: 'chat_1', working_mode: 'do_it_for_me' });
  assert.ok(doing.includes('Do it for me'));

  const homeDriving = renderHome({ working_mode: 'drive_it_myself', has_campaign: true });
  assert.ok(homeDriving.includes('Let me drive'));

  const composerSource = readFileSync(composerFile, 'utf8');
  assert.ok(composerSource.includes('requestModeChange('), 'the chip changes mode only through the command helper');
  assert.ok(composerSource.includes('modelChoices(model_connections)'), 'the menu lists only the passed connections');
  assert.ok(readFileSync(startersFile, 'utf8').includes("'campaign.set_mode'"));
});

test('F74-A4: the model chip offers only the model connections this company has and writes no model name', () => {
  assert.equal(modelChipLabel(CONNECTIONS), 'Studio Connection A');
  assert.equal(modelChipLabel([{ ...CONNECTIONS[1], chosen: false }]), 'Choose a model');
  assert.equal(modelChipLabel([]), NO_MODEL_LINKED);

  const choices = modelChoices(CONNECTIONS);
  assert.deepEqual(choices.map((choice) => choice.connection_id), ['conn_a', 'conn_b']);
  assert.deepEqual(choices.map((choice) => choice.connection_name), ['Studio Connection A', 'Studio Connection B']);
  assert.equal(choices[0].chosen, true);
  assert.equal(choices[1].healthy, false);

  const withChosen = renderComposer({ chat_id: 'chat_1', model_connections: CONNECTIONS });
  assert.ok(withChosen.includes('Studio Connection A'));
  const none = renderComposer({ chat_id: 'chat_1', model_connections: [] });
  assert.ok(none.includes(NO_MODEL_LINKED));

  const forbidden = ['claude', 'openai', 'gpt-', 'gpt4', 'anthropic', 'gemini', 'llama', 'mistral', 'deepseek', 'grok'];
  for (const file of [startersFile, homeFile, composerFile, pageFile]) {
    const lower = readFileSync(file, 'utf8').toLowerCase();
    for (const name of forbidden) {
      assert.ok(!lower.includes(name), `${file} writes no model name (${name})`);
    }
  }
});

// ---------------------------------------------------------------------------
// F74-A5 — at 390 pixels the heading, box and cards fit with no sideways
// scrolling, and the send button is reachable by keyboard.
// ---------------------------------------------------------------------------

test('F74-A5: phone rules give one column, fluid widths and wrap; the box grows to six lines', () => {
  assert.ok(HOME_CSS.includes('@media (max-width: 767px)'));
  assert.ok(HOME_CSS.includes('grid-template-columns: repeat(3, minmax(0, 1fr))'));
  assert.ok(HOME_CSS.includes('grid-template-columns: minmax(0, 1fr)'));
  assert.ok(!HOME_CSS.includes('repeat(2, minmax(0, 1fr))'));
  assert.ok(HOME_CSS.includes('max-width: var(--fs-home-box)'));
  assert.ok(HOME_CSS.includes('width: 100%'));
  assert.ok(HOME_CSS.includes('min-width: 0'));
  assert.ok(HOME_CSS.includes('overflow-wrap: anywhere'));
  assert.ok(!HOME_CSS.includes('width: 740px'), 'the home box is fluid, never a fixed 740 pixels');
  for (const match of HOME_CSS.matchAll(/min-width:\s*(\d+(?:\.\d+)?)px/g)) {
    assert.ok(Number(match[1]) <= 320, `no phone-busting fixed min-width ${match[0]}`);
  }
  assert.ok(COMPOSER_CSS.includes('flex-wrap: wrap'));
  assert.ok(COMPOSER_CSS.includes('max-height: calc(var(--fs-line-height) * 6em + 12px)'));
  assert.ok(readFileSync(composerFile, 'utf8').includes('line * 6'), 'the text area grows to six lines');
});

test('F74-A5: the send button is a real keyboard-reachable button after the text area, with a focus ring', () => {
  const emptyHtml = renderHome();
  assert.ok(emptyHtml.includes('<h1 class="fs-home-heading">What are we making today?</h1>'));
  assert.ok(emptyHtml.includes('<textarea'));
  assert.match(emptyHtml, /<button type="submit" class="fs-composer-send" aria-label="Send" disabled=""/);

  const ready = homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' });
  const html = renderHome({ initial_state: ready });
  const sendMatch = html.match(/<button type="submit" class="fs-composer-send"[^>]*>/);
  assert.ok(sendMatch, 'the send button is a submit button');
  assert.ok(!sendMatch![0].includes('disabled'), 'the send button is enabled once there are words');

  const textAreaAt = html.indexOf('<textarea');
  const attachAt = html.indexOf('aria-label="Attach a file or picture"');
  const linkToolsAt = html.indexOf('>Link tools<');
  const modelAt = html.indexOf('Model: ');
  const modeAt = html.indexOf('Mode: ');
  const sendAt = html.indexOf('aria-label="Send"');
  assert.ok(textAreaAt >= 0 && attachAt > textAreaAt && linkToolsAt > attachAt);
  assert.ok(modelAt > linkToolsAt && modeAt > modelAt && sendAt > modeAt, 'send is last in normal tab order');
  assert.ok(!/tabindex="[1-9]/.test(html), 'no positive tabindex breaks reading order');

  const globals = readFileSync(globalsFile, 'utf8');
  assert.ok(globals.includes(':focus-visible'));
  assert.ok(globals.includes('outline: 2px solid var(--fs-focus)'));
});

test('F74-A5: the linking-tools strip can be dismissed and stays dismissed', () => {
  const html = renderHome();
  assert.ok(html.includes(LINK_TOOLS_STRIP));
  assert.ok(html.includes('aria-label="Dismiss linking tip"'));
  const dismissed = renderHome({ strip_dismissed: true });
  assert.ok(!dismissed.includes(LINK_TOOLS_STRIP));
  assert.ok(!dismissed.includes('Dismiss linking tip'));

  const store = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  assert.equal(readStripDismissed(fakeStorage), false);
  writeStripDismissed(fakeStorage);
  assert.equal(readStripDismissed(fakeStorage), true);

  const blocked = {
    getItem: (): string | null => {
      throw new Error('storage blocked');
    },
    setItem: (): void => {
      throw new Error('storage blocked');
    },
  };
  assert.equal(readStripDismissed(blocked), false);
  writeStripDismissed(blocked);
});

// ---------------------------------------------------------------------------
// F74-A6 — no campaign yet: the first-campaign line opens the home screen; the
// first message is stored and forwarded like any other; no campaign is written.
// ---------------------------------------------------------------------------

test('F74-A6: a company with no campaign opens with the first-campaign line and writes no campaign record', async () => {
  const noCampaignHtml = renderHome({ has_campaign: false });
  assert.ok(noCampaignHtml.includes(FIRST_CAMPAIGN_LINE));
  const withCampaignHtml = renderHome({ has_campaign: true });
  assert.ok(!withCampaignHtml.includes(FIRST_CAMPAIGN_LINE));
  const pageHtml = renderToStaticMarkup(createElement(HomePage));
  assert.ok(pageHtml.includes(HOME_HEADING));
  assert.ok(pageHtml.includes(FIRST_CAMPAIGN_LINE));

  const rec = recordingFetch();
  const navigated: string[] = [];
  const outcome = await sendHomeMessage(
    { chat_id: null, text: 'Start my first campaign\nwith two pages.', request_key: 'req_first_1' },
    { ...makeHomeSendClient(rec.fetchImpl), navigate: (href) => navigated.push(href) },
  );
  assert.equal(outcome.ok, true);
  assert.deepEqual(rec.calls.map((call) => call.url), [CHATS_ROUTE, MESSAGE_ROUTE]);
  assert.deepEqual(rec.calls[0].body, { first_message: 'Start my first campaign\nwith two pages.' });
  assert.deepEqual(rec.calls[1].body, {
    chat_id: 'chat_first',
    text: 'Start my first campaign\nwith two pages.',
    page_ref: null,
    request_key: 'req_first_1',
  });
  assert.deepEqual(navigated, ['/c/chat_first']);
  assert.equal(rec.calls.some((call) => /campaign/i.test(call.url)), false, 'the app creates no campaign record');

  // The same message path is used with an existing chat: chat creation is the
  // only difference, the message body is identical in shape.
  const existing = recordingFetch();
  await sendHomeMessage(
    { chat_id: 'chat_old', text: 'Start my first campaign\nwith two pages.', request_key: 'req_first_1' },
    { ...makeHomeSendClient(existing.fetchImpl), navigate: () => undefined },
  );
  assert.deepEqual(existing.calls.map((call) => call.url), [MESSAGE_ROUTE]);
  assert.deepEqual(
    { ...existing.calls[0].body, chat_id: null },
    { ...rec.calls[1].body, chat_id: null },
  );
});

test('F74-A2/F74-A6: selecting a starter or a way never calls the send path', () => {
  const start = initialHomeState();
  const starter = homeReducer(start, { type: 'select_starter', id: 'make_page' });
  const way = homeReducer(starter, { type: 'select_way', id: 'from_brief' });
  const back = homeReducer(way, { type: 'back' });
  assert.deepEqual(
    [start.selected_starter_id, starter.selected_starter_id, way.selected_starter_id, back.selected_starter_id],
    [null, 'make_page', 'make_page', null],
  );
  // The reducer has no path to a network call: it only fills and clears text.
  assert.equal(typeof sendHomeMessage, 'function');
  const source = readFileSync(homeFile, 'utf8');
  assert.ok(!source.includes('fetch('), 'the home screen itself never fetches');
  assert.ok(!source.includes('sendHomeMessage'), 'only the send button path sends');
});

// ---------------------------------------------------------------------------
// F74G-D1 — F74 second look (7.5): phone one column, fading glow, Connections
// controls greyed until the Brain part is folded, and a fixed card header.
// ---------------------------------------------------------------------------

test('F74G-D1 (1): home cards and ways are one column on a phone', () => {
  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)');
  assert.ok(phoneStart >= 0);
  const phoneCss = HOME_CSS.slice(phoneStart);
  assert.match(phoneCss, /\.fs-home-cards,\s*\.fs-home-ways\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  assert.ok(!HOME_CSS.includes('repeat(2, minmax(0, 1fr))'), 'no two-column phone card rule is left');
});

test('F74G-D1 (2): the home glow fades to transparent before the block edge', () => {
  const rule = HOME_CSS.match(/\.fs-home\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.ok(!rule.includes('border-radius'), 'the glow is not clipped to a rounded box');
  assert.ok(
    rule.includes('radial-gradient(circle at 80% 90%, var(--fs-accent-soft), transparent 55%)'),
    'the gradient fades before the block edge',
  );
});

test('F74G-D1 (3): link tools and link-it-first controls are greyed while the Brain part is not folded', () => {
  const withoutBrain = PARTS.filter((part) => part.slot !== 'screen:brain');
  assert.equal(brainFolded(withoutBrain), false, 'without a Brain parts line the connection controls are greyed');
  assert.equal(brainFolded(), true, 'the parts list folds in the Brain now');
  assert.equal(
    brainFolded([
      ...PARTS,
      { piece: 'F86', screen: 'S7', slot: 'screen:brain', path: '/brain', label: 'Brain' },
    ]),
    true,
    'the controls can see the Brain once the integrator adds its parts line',
  );

  const startersHtml = renderHome({ linked_tools: {} });
  assert.ok(
    startersHtml.includes(`<a class="fs-chip fs-composer-link-tools" href="${CONNECTIONS_HREF}"`),
    'Link tools opens Connections now that Brain is folded',
  );
  assert.equal(startersHtml.includes(COMING_IN_BUILD), false, 'no control is greyed while Brain is folded');
  assert.ok(startersHtml.includes(`class="fs-starter-card fs-card-blocked" href="${CONNECTIONS_HREF}"`));
  assert.ok(startersHtml.includes('>See what worked<'));

  const ways = homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' });
  const waysHtml = renderHome({ initial_state: ways, linked_tools: {} });
  for (const title of ['From one of my ads', 'From a design in Figma', 'From a page I already have']) {
    assert.ok(waysHtml.includes(title), `way ${title} is shown`);
  }
  assert.equal((waysHtml.match(/class="fs-starter-card fs-card-blocked"/g) ?? []).length, 3, 'the three link-it-first ways are live links');
  assert.equal((waysHtml.match(/class="fs-starter-card fs-card-blocked fs-card-disabled"/g) ?? []).length, 0, 'no way is greyed while Brain is folded');
  assert.ok(waysHtml.includes(`href="${CONNECTIONS_HREF}"`));
  assert.ok(waysHtml.includes(FIGMA_ATTACH_NOTE));
});

test('F74G-D1 (4): the card header has a fixed minimum height so a badge does not push the title down', () => {
  const rule = HOME_CSS.match(/\.fs-starter-top\s*\{([^}]*)\}/)?.[1] ?? '';
  const minHeight = Number(rule.match(/min-height:\s*(\d+(?:\.\d+)?)px/)?.[1]);
  assert.ok(Number.isFinite(minHeight) && minHeight >= 20, 'the header reserves room for a badge');
  assert.ok(rule.includes('flex-wrap: nowrap'), 'a badge stays on the header row');
});
