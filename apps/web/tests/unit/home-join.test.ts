import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { FakeElement, installFakeDom } from '../setup/fake-dom';
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import { getAdsRouteDeps, makeAdsRoute } from '../../src/app/api/ads/route';
import { ConversationScreen } from '../../src/components/thread/ConversationScreen';
import { emptyThreadView, type ThreadSlots, type ThreadTransport } from '../../src/components/thread/view';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { DockedAgentSlot, makeThreadSlots, rememberOpenChat } from '../../src/app/c/frame-slots';
import { loadLinkedTools } from '../../src/components/composer/linked-tools';
import { HomeHost } from '../../src/components/home/HomeHost';
import { runAppCommand } from '../../src/lib/engine-client';
import type { AdPicker } from '../../src/components/picker/AdPicker';
import type { AdView } from '../../src/lib/ads';
import { setMemorySession } from '../../src/lib/auth/client';
import { deriveBrainTools } from '../../src/lib/brain';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import {
  ALL_STARTERS,
  FIRST_CAMPAIGN_LINE,
  findStarter,
  findWay,
  homeReducer,
  initialHomeState,
  sendHomeMessage,
  type LinkedTools,
} from '../../src/lib/starters';

// Fable's job 21 (HOME): the ad picker gets this company's stored ads, the
// picked ad reaches the message, and the first-campaign line shows only with
// no campaign, also inside Command Center.

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const APP = 'https://app.example.test';
const ENV = {
  APP_ADDRESS: APP,
  UFA_ENGINE_SECRET: 'stand-in-engine-word',
  NEXT_PUBLIC_SUPABASE_URL: 'https://db.example.test',
  SUPABASE_SERVICE_ROLE_KEY: 'stand-in-service-word',
};

const verifier: SessionVerifier = {
  async verify(token) {
    if (token !== 'token-a') return { ok: false };
    return {
      ok: true,
      claims: {
        company_id: COMPANY,
        owner_id: '33333333-3333-4333-8333-333333333333',
        role: 'owner',
        expires_at: '2026-12-24T00:00:00Z',
        app_on: true,
      },
    };
  },
};

// Node 20 has no WebSocket and the Supabase client will not start without one.
(globalThis as unknown as Json).WebSocket ??= class {};

type Json = Record<string, unknown>;

function creative(id: string, headline: string, image = true): Json {
  return {
    creative_id: id,
    revision: 1,
    headline,
    image: image
      ? { media_id: `media_${id}`, file: 'a.png', sha256: '0'.repeat(64), address: `https://media.example.test/${id}.png` }
      : null,
  };
}

function stored(kind: string, record_id: string, body: Json, client_id = COMPANY): Json {
  return { schema_version: '1.0', client_id, workspace_id: 'ws', location_id: 'loc', run_id: 'run_spring', kind, record_id, revision: 1, body };
}

function draft(ref: string, saved_at: string, creatives: Json[], channel = 'meta', client_id = COMPANY): Json {
  return stored('plai_draft', ref, { saved_at, channel, ad_account_id: 'account_1', creatives }, client_id);
}

const RECORDS: Json[] = [
  { schema_version: '1.0', client_id: COMPANY, run_id: 'run_spring', offer_revision: 1, offer_name: 'Spring offer' },
  { schema_version: '1.0', client_id: COMPANY, run_id: 'run_spring', kind: 'binding', channel: 'meta', ad_account_id: 'account_1' },
  draft('draft_live', '2026-12-01T10:00:00Z', [creative('cr_1', 'Bloom\nthis spring')]),
  draft('draft_later', '2026-12-02T10:00:00Z', [creative('cr_1', 'Bloom again'), creative('cr_2', 'Second ad', false)], 'tiktok'),
  stored('plai_launch', 'launch_1', { draft_ref: 'draft_live', platform_status: 'live' }),
  stored('plai_launch', 'launch_2', { draft_ref: 'draft_later', platform_status: 'under_review' }),
];

async function withEngine<T>(answer: () => Response, run: (calls: Array<{ url: string; init: RequestInit }>) => Promise<T>): Promise<T> {
  const savedFetch = globalThis.fetch;
  const savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  const calls: Array<{ url: string; init: RequestInit }> = [];
  Object.assign(process.env, ENV);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function askAds() {
  // The production wiring; only the sign-in check is a stand-in.
  const route = makeAdsRoute(() => {
    const deps = getAdsRouteDeps();
    return deps ? { ...deps, verifier } : null;
  });
  return route.GET(new Request(`${APP}/api/ads?company_id=${OTHER}`, { headers: { 'x-ufa-session': 'token-a' } }));
}

test('HOME: the production ads route answers this company\'s ads from the engine\'s stored records', async () => {
  await withEngine(() => Response.json({ records: RECORDS }), async (calls) => {
    const response = await askAds();
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${APP}/api/engine`);
    const asked = JSON.parse(String(calls[0].init.body)) as Json;
    assert.equal(asked.op, 'records');
    assert.equal(asked.company_id, COMPANY, 'the company comes from the session, never the address');
    assert.ok((asked.kinds as string[]).includes('binding'), 'the linked ad accounts are read too');

    const { ads, unlinked_platforms } = (await response.json()) as { ads: AdView[]; unlinked_platforms: string[] };
    assert.deepEqual(unlinked_platforms, ['Google Search', 'YouTube', 'TikTok']);
    assert.deepEqual(ads, [
      {
        ad_id: 'cr_1',
        name: 'Bloom this spring',
        platform: 'Meta',
        state: 'on',
        kind: 'image',
        account_id: 'account_1',
        account_name: 'account_1',
        campaign_id: 'run_spring',
        campaign_name: 'Spring offer',
        media_ref: 'media_cr_1',
        media_url: 'https://media.example.test/cr_1.png',
        numbers: null,
      },
      {
        ad_id: 'cr_2',
        name: 'Second ad',
        platform: 'TikTok',
        state: 'paused',
        kind: 'video',
        account_id: 'account_1',
        account_name: 'account_1',
        campaign_id: 'run_spring',
        campaign_name: 'Spring offer',
        media_ref: null,
        media_url: null,
        numbers: null,
      },
    ]);
  });
});

test('HOME: another company\'s record or a refusing engine shows no ads, only the plain refusal', async () => {
  const foreign = [...RECORDS, draft('draft_b', '2026-12-03T10:00:00Z', [creative('cr_b', 'Not yours')], 'meta', OTHER)];
  for (const answer of [() => Response.json({ records: foreign }), () => new Response('down', { status: 500 })]) {
    await withEngine(answer, async () => {
      const response = await askAds();
      assert.equal(response.status, 503);
      const body = (await response.json()) as Json;
      assert.equal(body.refusal, 'ads_unavailable');
      assert.equal('ads' in body, false);
    });
  }
});

test('HOME: "From one of my ads" shows "Pick ads", loads with the page-memory session and takes one ad', async () => {
  const open = homeReducer(
    homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' }),
    { type: 'select_way', id: 'from_ad' },
  );
  assert.ok(renderToStaticMarkup(createElement(HomeHost, { initial_state: open })).includes('Pick ads'));

  const picker = HomeHost({}).props.ad_picker!({ open: true, onClose() {}, onPick() {} }) as React.ReactElement<
    React.ComponentProps<typeof AdPicker>
  >;
  assert.equal(picker.props.allowMultiple, false, 'Home keeps one ad, so only one can be ticked');
  assert.equal(picker.props.mediaUrl!({ media_url: 'https://media.example.test/a.png' } as AdView), 'https://media.example.test/a.png');

  setMemorySession({ token: 'token-a' });
  try {
    await withEngine(() => Response.json({ ok: true, ads: [], unlinked_platforms: [] }), async (calls) => {
      await picker.props.loadAds!();
      assert.equal(calls[0].url, '/api/ads');
      assert.equal(new Headers(calls[0].init.headers).get('x-ufa-session'), 'token-a');
    });
  } finally {
    setMemorySession(null);
  }
});

test('HOME: the picked ad\'s reference goes into the message, not into the chat name, and leaves with the ad', async () => {
  const way = homeReducer(
    homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' }),
    { type: 'select_way', id: 'from_ad' },
  );
  assert.ok(findWay(findStarter('make_page'), 'from_ad')?.opens_ad_picker);
  const picked = homeReducer(way, { type: 'pick_ad', name: 'Bloom', ad_id: 'cr_1' });
  assert.equal(picked.ad_id, 'cr_1');
  for (const type of ['remove_ad', 'back', 'remove_tag'] as const) {
    assert.equal(homeReducer(picked, { type }).ad_id, null, type);
  }

  const named: string[] = [];
  const sent: string[] = [];
  const outcome = await sendHomeMessage(
    { chat_id: null, text: picked.text, request_key: 'key_1', ad_id: picked.ad_id },
    {
      createChat: async ({ first_message }) => {
        named.push(first_message);
        return { chat_id: 'chat_1' };
      },
      sendMessage: async ({ text }) => void sent.push(text),
      navigate() {},
    },
  );
  assert.equal(outcome.ok, true);
  assert.deepEqual(named, [picked.text]);
  assert.deepEqual(sent, [`${picked.text} ad:cr_1`]);
});

test('HOME: the first-campaign line shows only with no campaign, read from the chat links in the browser', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const { document, window } = installFakeDom();
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });

  const chat = (campaign_run_ids: string[]) => ({
    chat_id: 'chat_1',
    company_id: COMPANY,
    title: 'Spring',
    state: 'idle',
    last_activity_at: '2026-12-23T10:00:00Z',
    hidden: false,
    campaign_run_ids,
    created_at: '2026-12-23T10:00:00Z',
  });
  async function homeWith(answer: () => Response): Promise<string> {
    return withEngine(answer, async (calls) => {
      const container = document.createElement('div') as FakeElement;
      document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(HomeHost, {}));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.deepEqual(calls.map((call) => call.url).sort(), ['/api/ads', '/api/brain', '/api/chats', '/api/command', '/api/connect', '/api/connect']);
      const words = container.textContent ?? '';
      await act(async () => root.unmount());
      return words;
    });
  }

  try {
    const linked = await homeWith(() => Response.json({ ok: true, chats: [chat([]), chat(['run_spring'])] }));
    assert.ok(!linked.includes(FIRST_CAMPAIGN_LINE), 'a company with a campaign is not asked to start its first');
    const none = await homeWith(() => Response.json({ ok: true, chats: [chat([])] }));
    assert.ok(none.includes(FIRST_CAMPAIGN_LINE));
    const failed = await homeWith(() => new Response('no', { status: 503 }));
    assert.ok(failed.includes(FIRST_CAMPAIGN_LINE), 'a failed read keeps the safe line');
  } finally {
    for (const [key, value] of [['document', saved.document], ['window', saved.window], ['IS_REACT_ACT_ENVIRONMENT', saved.act]] as const) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});

test('CHATLIVE: an open chat shows the message just sent, and an answer that comes late never replaces a newer one', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const { document, window } = installFakeDom();
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const view = (notice: string) => ({ ...emptyThreadView([]), notice });
  const waiting: Array<(notice: string) => void> = [];
  const transport = {
    load: () => new Promise((resolve) => waiting.push((notice) => resolve(view(notice)))),
  } as unknown as ThreadTransport;
  let sent: (chatId: string) => void = () => undefined;
  const slots: ThreadSlots = {
    composer: (props) => {
      sent = props.on_sent ?? sent;
      return null;
    },
  };
  const container = document.createElement('div') as FakeElement;
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const answer = (index: number, notice: string) => act(async () => waiting[index](notice));
  try {
    await act(async () => root.render(createElement(ConversationScreen, { chatId: 'chat_1', transport, slots })));
    await answer(0, 'as opened');
    assert.match(container.textContent ?? '', /as opened/);
    await act(async () => sent('chat_2'));
    assert.equal(waiting.length, 1, 'a message to another chat asks for nothing here');
    await act(async () => sent('chat_1'));
    await act(async () => sent('chat_1'));
    await answer(2, 'with the message');
    await answer(1, 'late and old');
    assert.match(container.textContent ?? '', /with the message/);
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of [['document', saved.document], ['window', saved.window], ['IS_REACT_ACT_ENVIRONMENT', saved.act]] as const) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});

// The app's own routes as the browser sees them; each named address gets its answer.
async function onScreen(
  element: React.ReactElement,
  answers: Record<string, unknown>,
  look: (screen: { container: FakeElement; calls: Array<{ url: string; init: RequestInit }>; settle: () => Promise<void> }) => Promise<void>,
): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT, fetch: globals.fetch };
  const { document, window } = installFakeDom();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const events = new EventTarget(); // window events reach their listeners, as in a browser
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    (window as Json)[name] = events[name].bind(events);
  }
  Object.assign(globals, {
    document, window, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      const found = answers[String(input).split('?')[0]];
      return found ? Response.json(found) : new Response('no', { status: 503 });
    },
  });
  const container = document.createElement('div') as FakeElement;
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
  try {
    await act(async () => root.render(element));
    await settle();
    await look({ container, calls, settle });
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
}

const CONNECTED = {
  ok: true,
  report: {
    model_connections: [],
    convert_and_flow: { state: 'linked', last_worked_at: null, note: null },
    browser: { lane: 'cloud_browser' },
    checked_at: '2026-12-23T10:00:00Z',
  },
};

test('F74-A3: Home reads what is linked, so only a starter whose tool is not linked says "link it first"', async () => {
  const state = homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' });
  const element = createElement(HomeHost, { initial_state: state, has_campaign: true });
  const blocked = async (answers: Record<string, unknown>) => {
    let count = -1;
    await onScreen(element, answers, async ({ container }) => {
      count = (container.textContent ?? '').split('link it first').length - 1;
    });
    return count;
  };
  const figma = { ok: true, state: 'done', message: 'linked', details: { linked: true } };
  assert.equal(await blocked({}), 3, 'ads, Figma and Convert & Flow');
  assert.equal(await blocked({ '/api/connect': CONNECTED }), 2);
  assert.equal(await blocked({ '/api/connect': CONNECTED, '/api/command': figma }), 1);
});

test('F74-A3: a tool the Brain tab shows as Linked is linked on Home too, for every tool a starter can ask for', async () => {
  const asks = ALL_STARTERS.flatMap((starter) =>
    [starter, ...starter.ways].flatMap((item) => (item.requires_tool ? [item.requires_tool] : [])),
  );
  assert.ok(asks.includes('google_tag_manager') && asks.includes('media_tools'));
  const linked = async (tools: unknown[]) => {
    let found: LinkedTools = {};
    const answers = {
      '/api/connect': CONNECTED,
      '/api/command': { ok: true, state: 'done', message: 'linked', details: { linked: true } },
      '/api/brain': { ok: true, tools, notes: [] },
    };
    await onScreen(createElement('div'), answers, async () => void (found = await loadLinkedTools()));
    return [...new Set(asks)].filter((kind) => found[kind] !== true);
  };
  const brain = (state: 'available' | 'unknown', isLinked: boolean) =>
    deriveBrainTools({
      capability_report: { operations: ['picture.make', 'records.read'].map((operation) => ({ operation, state })) },
      integrations_list: [{ kind: 'ad_accounts', linked: isLinked }],
    });
  assert.deepEqual(await linked(brain('available', true)), []);
  assert.deepEqual((await linked(brain('unknown', false))).sort(), ['ad_accounts', 'google_tag_manager', 'media_tools']);
});

type Handlers = { onClick?: () => void };
function handlersOf(node: unknown): Handlers {
  const key = Object.keys(node as object).find((name) => name.startsWith('__reactProps'));
  return key ? (node as Record<string, Handlers>)[key] : {};
}
function everyNode(node: { childNodes?: unknown }): unknown[] {
  return [node, ...Array.from((node.childNodes ?? []) as Iterable<{ childNodes?: unknown }>).flatMap(everyNode)];
}

test('F74-A4: the mode chip of a conversation changes the stored mode of its own campaign through the mode command', async () => {
  const props = { chat_id: 'chat_1', page_ref: null, working_mode: 'do_it_for_me' as const, campaign_run_id: 'run_spring' };
  const element = createElement(React.Fragment, null, (makeThreadSlots().composer as (p: typeof props) => React.ReactNode)(props));
  await onScreen(element, { '/api/connect': CONNECTED, '/api/command': { state: 'done', message: 'Changed.' } }, async ({ container, calls, settle }) => {
    const press = async (words: string) => {
      const found = everyNode(container).filter((node) => handlersOf(node).onClick && ((node as FakeElement).textContent ?? '').includes(words)).at(-1);
      assert.ok(found, words);
      await act(async () => handlersOf(found).onClick!());
      await settle();
    };
    await press('Do it for me');
    await press('Let me drive');
    const sent = calls.filter((call) => call.url === '/api/command').map((call) => JSON.parse(String(call.init.body)).command);
    assert.deepEqual(sent.find((command) => command.action === 'campaign.set_mode'), {
      action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, run_id: 'run_spring',
    });
    assert.ok((container.textContent ?? '').includes('Let me drive'), 'the chip shows the mode the engine took');
  });
});

test('F75-A5: the docked agent keeps the chat that was open, and after a reload takes the newest chat of the open campaign', async () => {
  const chat = (chat_id: string, last_activity_at: string, campaign_run_ids: string[]) => ({
    chat_id, company_id: COMPANY, title: chat_id, state: 'idle', last_activity_at, hidden: false, campaign_run_ids, created_at: '2026-12-01T10:00:00Z',
  });
  const answers = {
    '/api/chats': { ok: true, chats: [chat('chat_new', '2026-12-23T10:00:00Z', []), chat('chat_spring', '2026-12-22T10:00:00Z', ['run_spring'])] },
  };
  const docked = (path: string) => createElement(PathnameContext.Provider, { value: path }, createElement(DockedAgentSlot));
  const asked = async (path: string) => {
    let found: string | null = null;
    await onScreen(docked(path), answers, async ({ calls }) => {
      const last = calls.filter((call) => call.url.startsWith('/api/message')).at(-1);
      found = last ? new URL(last.url, APP).searchParams.get('chat_id') : null;
    });
    return found;
  };
  assert.equal(await asked('/pages'), 'chat_new');
  assert.equal(await asked('/p/run_spring/run_spring:home:A'), 'chat_spring');
  rememberOpenChat('chat_open');
  assert.equal(await asked('/pages'), 'chat_open');
});

test('F107: the owner can always say yes: only an ask that another chat shows is left out', async () => {
  const chat = (chat_id: string, campaign_run_ids: string[]) => ({
    chat_id, company_id: COMPANY, title: chat_id, state: 'idle', last_activity_at: '2026-12-22T10:00:00Z', hidden: false, campaign_run_ids, created_at: '2026-12-01T10:00:00Z',
  });
  const ask = (approval_id: string, run_id: string, object: Json = { kind: 'page', id: `${run_id}:home:A`, revision: 1 }) => ({
    approval_id, company_id: COMPANY, location_id: 'loc', run_id, status: 'pending', decided_by: null, decided_at: null, decided_in: null,
    request: {
      kind: 'publish', action: `${object.kind}.publish`, object, plan: 'Publish it.', audience: 'Everyone', amount: null,
      expires_at: '2026-12-31T10:00:00Z', undo: 'It goes back to a draft.',
    },
    publish_detail: {
      pages: [{
        page_id: 'home', page_name: 'Home', address: null, split: null,
        versions: [{ version: 'A', version_name: 'A', look: 'passed', look_lines: [], narrow_picture_ref: null, wide_picture_ref: null, measured_checks: [] }],
      }],
    },
  });
  const chats = [chat('chat_a', ['run_a']), chat('chat_b', ['run_b'])];
  const approvals = [
    ask('ask_a', 'run_a'),
    ask('ask_b', 'run_b'),
    ask('ask_quiz_b', 'run_b', { kind: 'quiz', id: 'quiz_b', revision: 1 }),
    ask('ask_no_chat', 'run_terminal'), // a campaign started from the terminal or Command Center
  ];
  const answers = (open: Json | null): Record<string, unknown> => ({
    '/api/session': {
      ok: true, company: null,
      session: { company_id: COMPANY, owner_id: '33333333-3333-4333-8333-333333333333', role: 'owner', expires_at: '2026-12-31T10:00:00Z' },
    },
    '/api/chats': { ok: true, chats },
    '/api/approvals': { ok: true, approvals },
    '/api/message': { ok: true, view: { ...emptyThreadView([]), chat: open } },
    '/api/command': { ok: true, state: 'done', message: 'Asked.' },
  });
  const cards = (container: FakeElement) => {
    const found = everyNode(container).filter((node) => (node as FakeElement).attributes?.has('data-approval-id')) as FakeElement[];
    for (const card of found) assert.ok((card.textContent ?? '').includes('Approve'), 'every card has its yes');
    return found.map((card) => card.getAttribute('data-approval-id')).sort();
  };
  const docked = (path: string) => createElement(PathnameContext.Provider, { value: path }, createElement(DockedAgentSlot));
  const shown = async (path: string, given = answers(chats[0])) => {
    let found: Array<string | null> = [];
    await onScreen(docked(path), given, async ({ container, settle }) => {
      await settle();
      found = cards(container);
    });
    return found;
  };

  rememberOpenChat('chat_a');
  assert.deepEqual(await shown('/pages'), ['ask_a', 'ask_no_chat'], "another chat's asks stay out");
  assert.deepEqual(await shown('/p/run_b/run_b:home:A'), ['ask_a', 'ask_b', 'ask_no_chat', 'ask_quiz_b'], 'the open page');
  assert.deepEqual(await shown('/embed/q/quiz_b'), ['ask_a', 'ask_no_chat', 'ask_quiz_b'], 'the open quiz');
  const all = ['ask_a', 'ask_b', 'ask_no_chat', 'ask_quiz_b'];
  assert.deepEqual(await shown('/pages', { ...answers(chats[0]), '/api/chats': undefined }), all, 'chats that cannot be read hide nothing');
  // A new chat, or no chat at all.
  const newChat = createElement(PathnameContext.Provider, { value: '/c/new' }, createElement(ConversationScreen, { chatId: null }));
  await onScreen(newChat, answers(null), async ({ container, settle }) => {
    await settle();
    assert.ok(cards(container).includes('ask_no_chat'));
  });

  // "Ask to publish" pressed while the agent is already open: the card comes without a reload.
  const later = answers(chats[0]);
  later['/api/approvals'] = { ok: true, approvals: [] };
  await onScreen(docked('/p/run_b/run_b:home:A'), later, async ({ container, settle }) => {
    await settle();
    assert.deepEqual(cards(container), []);
    later['/api/approvals'] = { ok: true, approvals: [approvals[1]] };
    await act(async () => void (await runAppCommand({ action: 'approval.ask', inputs: {}, run_id: 'run_b' })));
    await settle();
    assert.deepEqual(cards(container), ['ask_b']);
  });
});
