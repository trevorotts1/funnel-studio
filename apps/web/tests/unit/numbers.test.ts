// NUMBERS: the ads of a company as the Ads page reads them, words handed to the
// message box from another screen, a report that was read, and the company's app
// switch on the routes that did not look at it. Only the engine's answer, the
// session check and the page itself are stand-ins.

import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { FakeElement, installFakeDom, type FakeDocument, type FakeNode } from '../setup/fake-dom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { makeAdsRoute } from '../../src/app/api/ads/route';
import { makeTodayLimitsHandler } from '../../src/app/health/today/handler';
import { ResultCard } from '../../src/components/cards';
import { ComposerBox } from '../../src/components/composer/ComposerBox';
import { HomeScreen } from '../../src/components/home/HomeScreen';
import { IdeasScreen } from '../../src/components/more/IdeasScreen';
import { SetupPill } from '../../src/components/more/SetupPill';
import { loadAds } from '../../src/components/more/model';
import { makeSetupRoute, resolvePageCaller } from '../../src/components/more/server';
import { ThreadPanel } from '../../src/components/thread/ThreadPanel';
import { emptyThreadView, normalizeThreadEvent, toStoredCardEvents } from '../../src/components/thread/view';
import { adsFromRecords, unlinkedPlatforms } from '../../src/lib/ads-engine';
import { setMemorySession } from '../../src/lib/auth/client';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { makeChangesHandlers } from '../../src/lib/changes';
import type { EngineRecord } from '../../src/lib/engine-records';
import { makeFilesHandlers, makePreviewHandler } from '../../src/lib/files';
import { EMPTY_SETUP_SNAPSHOT, setupProgress } from '../../src/lib/setup';
import { makeWhoLookedRoute } from '../../src/lib/support';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const APP = 'https://app.example.test';

const verifierWith = (app_on: boolean): SessionVerifier => ({
  async verify() {
    return {
      ok: true,
      claims: {
        company_id: COMPANY,
        owner_id: 'a0000000-0000-4000-8000-000000000001',
        role: 'owner',
        expires_at: '2027-01-01T00:00:00Z',
        app_on,
      },
    };
  },
});

const record = (kind: string, record_id: string, body: Record<string, unknown>) =>
  ({ client_id: COMPANY, run_id: 'run_1', kind, record_id, body }) as unknown as EngineRecord;
const binding = (channel: string | null, ad_account_id: string | null) =>
  ({ client_id: COMPANY, run_id: 'run_1', kind: 'binding', channel, ad_account_id }) as unknown as EngineRecord;
const DRAFT = record('plai_draft', 'draft_1', {
  saved_at: '2026-12-20T10:00:00Z',
  channel: 'meta',
  ad_account_id: 'account_1',
  creatives: [{ creative_id: 'cr_1', headline: 'Bloom', image: { media_id: 'media_1', address: 'https://media.example.test/a.png' } }],
});

test('NUMBERS: an ad approved after its launch is on, and one PLAi later paused is not', () => {
  const stateWith = (body: Record<string, unknown>) =>
    adsFromRecords([DRAFT, record('plai_launch', 'launch_1', { draft_ref: 'draft_1', ...body })], COMPANY)[0].state;
  assert.equal(stateWith({ platform_status: 'under_review' }), 'paused');
  assert.equal(stateWith({ platform_status: 'under_review', delivery_status: 'live' }), 'on');
  assert.equal(stateWith({ platform_status: 'live', delivery_status: 'paused' }), 'paused');
});

test('NUMBERS: a platform with no ad account in any binding is named as not linked', () => {
  assert.deepEqual(unlinkedPlatforms([]), ['Meta', 'Google Search', 'YouTube', 'TikTok']);
  assert.deepEqual(unlinkedPlatforms([binding('meta', 'account_1'), binding('tiktok', null)]), [
    'Google Search',
    'YouTube',
    'TikTok',
  ]);
  assert.deepEqual(unlinkedPlatforms([binding(null, 'account_1')]), [], 'an account with no channel serves every platform');
});

test('NUMBERS: the Ads page reads what the ads route answers, with the page-memory session', async () => {
  const route = makeAdsRoute(() => ({
    verifier: verifierWith(true),
    source: { listCompanyAds: async () => ({ ads: adsFromRecords([DRAFT], COMPANY), unlinked_platforms: ['TikTok'] }) },
  }));
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    route.GET(new Request(new URL(String(input), APP), init))) as typeof fetch;
  setMemorySession({ token: 'token-a' });
  try {
    const found = await loadAds();
    assert.equal(found.ads[0].media_url, 'https://media.example.test/a.png');
    assert.deepEqual(found.unlinked_platforms, ['TikTok']);
  } finally {
    globalThis.fetch = saved;
    setMemorySession(null);
  }
});

test('NUMBERS: with the company\'s app off every one of these routes answers not found and reads nothing', async () => {
  const untouched = (): any =>
    new Proxy({}, {
      get(_target, name) {
        throw new Error(`${String(name)} was read for a company whose app is off`);
      },
    });
  const verifier = verifierWith(false);
  const setup = makeSetupRoute(() => ({ verifier, prefsStore: untouched(), setupSource: untouched() }));
  const changes = makeChangesHandlers(() => ({ verifier, storeFor: () => untouched() }));
  const files = makeFilesHandlers(() => ({ verifier, storage: untouched(), files: untouched(), linkSecret: 'stand-in' }));
  const ask = (path: string, method = 'GET') =>
    new Request(`${APP}${path}`, {
      method,
      headers: { 'x-ufa-session': 'token-a', 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{"look":"dark"}' }),
    });
  const answers: Record<string, Response> = {
    'GET setup': await setup.get(ask('/api/setup')),
    'PATCH setup': await setup.patch(ask('/api/setup', 'PATCH')),
    'GET changes': await changes.get(ask('/api/changes?chat_id=chat_1')),
    'POST changes': await changes.post(ask('/api/changes', 'POST')),
    'GET ads': await makeAdsRoute(() => ({ verifier, source: untouched() })).GET(ask('/api/ads')),
    'GET limits': await makeTodayLimitsHandler({ verifier, store: untouched() })(ask('/health/today')),
    'GET who looked': await makeWhoLookedRoute(
      () => ({ companyVerifier: verifier, store: untouched() }) as never,
    ).GET(ask('/admin/who-looked')),
    'POST files': await files.upload(ask('/api/files', 'POST')),
    'GET preview': await makePreviewHandler(() => ({ verifier, storage: untouched() }) as never)(
      ask('/api/preview?campaign_id=run_1&page_id=solo&revision=1'),
    ),
  };
  for (const [name, answer] of Object.entries(answers)) {
    assert.equal(answer.status, 404, name);
    assert.equal(((await answer.json()) as { refusal: string }).refusal, 'not_found', name);
  }
  assert.deepEqual(await resolvePageCaller({ headerToken: 'token-a', cookieToken: null }, { verifier }), { state: 'unverified' }, 'its pages load no records');
});

// ---------------------------------------------------------------------------
// The box and the report card, on a mounted screen
// ---------------------------------------------------------------------------

async function onScreen(screen: ReactNode, run: (page: FakeElement, document: FakeDocument, show: (next: ReactNode) => Promise<void>) => Promise<void>): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = ['document', 'window', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = names.map((name) => [name, globals[name]] as const);
  const { document, window } = installFakeDom();
  const events = new EventTarget();
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    window[name] = (events[name] as (...args: unknown[]) => unknown).bind(events);
  }
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const page = document.createElement('div') as FakeElement;
  document.body.appendChild(page);
  const root = createRoot(page as unknown as Element);
  try {
    await act(async () => root.render(screen));
    await run(page, document, (next) => act(async () => root.render(next)));
    await act(async () => root.unmount());
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
}

function find(node: FakeNode, name: string, words: string): FakeNode | null {
  if (node.nodeName.toLowerCase() === name && (node.textContent.includes(words) || propsOf(node)['aria-label'] === words)) return node;
  for (const child of node.childNodes) {
    const found = find(child, name, words);
    if (found) return found;
  }
  return null;
}

function propsOf(node: FakeNode): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}

async function press(page: FakeNode, words: string): Promise<void> {
  const button = find(page, 'button', words);
  assert.ok(button, `there is a button "${words}"`);
  await act(async () => propsOf(button).onClick({ preventDefault() {} }));
}

const boxWords = (page: FakeNode) => {
  const box = find(page, 'textarea', 'Message');
  return box ? propsOf(box).value : null;
};

const IDEA = { idea_id: 'idea_1', words: 'Shorten the form.', reason: 'Half stop at the phone number.' };
const IN_THE_BOX = 'Put in the box. Nothing is sent until you press send.';

test('F91-A4: "Use this idea" puts its words after the words already in the box and sends nothing', async () => {
  const saved = globalThis.fetch;
  const calls = new Set<string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.add(`${init?.method ?? 'GET'} ${String(input)}`);
    return Response.json({});
  }) as typeof fetch;
  try {
    await onScreen(
      [createElement(IdeasScreen, { key: 'ideas', ideas: [IDEA] }), createElement(ComposerBox, { key: 'box', chat_id: 'chat_1' })],
      async (page) => {
        const box = find(page, 'textarea', 'Message');
        assert.ok(box);
        await press(page, 'Use this idea');
        assert.equal(boxWords(page), IDEA.words);
        assert.ok(page.textContent.includes(IN_THE_BOX));
        await act(async () => propsOf(box).onChange({ target: { value: 'Before Friday, please.' } }));
        await press(page, 'Use this idea');
        assert.equal(boxWords(page), `Before Friday, please.\n${IDEA.words}`);
      },
    );
    assert.deepEqual([...calls], ['GET /api/connect'], 'nothing is sent: the box only reads the company\'s models');
  } finally {
    globalThis.fetch = saved;
  }
});

test('F91-A4: words for the box open an agent that is folded away, and a screen with no box says so', async () => {
  await onScreen(
    [
      createElement(IdeasScreen, { key: 'ideas', ideas: [IDEA] }),
      createElement(ThreadPanel, {
        key: 'agent',
        view: emptyThreadView(),
        variant: 'docked',
        slots: { composer: (props) => createElement(ComposerBox, { chat_id: props.chat_id }) },
      }),
    ],
    async (page) => {
      await press(page, 'Fold away');
      assert.equal(boxWords(page), null, 'the box is folded away');
      await press(page, 'Use this idea');
      assert.equal(boxWords(page), IDEA.words);
      assert.ok(page.textContent.includes(IN_THE_BOX));
    },
  );
  await onScreen(createElement(IdeasScreen, { ideas: [IDEA] }), async (page) => {
    await press(page, 'Use this idea');
    assert.ok(page.textContent.includes('The box is not connected on this screen.'));
  });
});

test('F91-A2: on Home a setup sentence goes to the box the person sees, never to the other one', async () => {
  const SENTENCE = 'Read my offer and put it on file.';
  // The two columns of AppFrame, with the setup pill of the menu beside them.
  const frame = (screen: ReactNode, shown: 'both' | 'screen' | 'agent' = 'both') =>
    createElement(
      'div',
      null,
      createElement(SetupPill, { progress: setupProgress({ ...EMPTY_SETUP_SNAPSHOT }) }),
      createElement('main', { id: 'fs-panel-screen', hidden: shown === 'agent' }, screen),
      createElement(
        'aside',
        { id: 'fs-panel-agent', hidden: shown === 'screen' },
        createElement(ThreadPanel, {
          view: emptyThreadView(),
          variant: 'docked',
          slots: { composer: (props) => createElement(ComposerBox, { chat_id: props.chat_id }) },
        }),
      ),
    );
  const home = createElement(HomeScreen, { key: 'home', storage: null });
  const panel = (page: FakeNode, id: string) => page.querySelector(`#${id}`)!;
  const boxes = (page: FakeNode) => [boxWords(panel(page, 'fs-panel-screen')), boxWords(panel(page, 'fs-panel-agent'))];
  const type = (page: FakeNode, id: string, value: string) =>
    act(async () => propsOf(find(panel(page, id), 'textarea', 'Message')!).onChange({ target: { value } }));
  const useSetup = async (page: FakeNode, document: FakeDocument) => {
    await press(page, 'Setup 0 of 8');
    await press(document.body, 'Put it in the box');
  };

  await onScreen(frame(home), async (page, document) => {
    await type(page, 'fs-panel-screen', 'My words');
    await useSetup(page, document);
    assert.deepEqual(boxes(page), [`My words\n${SENTENCE}`, ''], 'after words already typed in Home');
  });
  await onScreen(frame(null), async (page, document, show) => {
    await show(frame(home));
    await useSetup(page, document);
    assert.deepEqual(boxes(page), [SENTENCE, ''], 'Home opened after the agent');
  });
  await onScreen(frame(null), async (page, document, show) => {
    await press(page, 'Fold away');
    await show(frame(home));
    await useSetup(page, document);
    assert.deepEqual(boxes(page), [SENTENCE, null], 'a folded agent stays folded on Home');
  });
  await onScreen(frame(home, 'screen'), async (page, document) => {
    await useSetup(page, document);
    assert.deepEqual(boxes(page), [SENTENCE, ''], 'a phone on the Page tab');
  });
  await onScreen(frame(home, 'agent'), async (page, document) => {
    await type(page, 'fs-panel-agent', 'To my agent');
    await useSetup(page, document);
    assert.deepEqual(boxes(page), ['', `To my agent\n${SENTENCE}`], 'a phone on the agent tab');
  });
  await onScreen(frame(home, 'agent'), async (page, document) => {
    await press(page, 'Fold away');
    await useSetup(page, document);
    assert.deepEqual(boxes(page), ['', SENTENCE], 'a phone on the agent tab, folded');
  });
  await onScreen(frame(null), async (page, document) => {
    await useSetup(page, document);
    assert.deepEqual(boxes(page), [null, SENTENCE], 'a screen with no box of its own');
  });
});

test('F91-A2: a setup step puts its sentence in the box, and a report on the screen is kept as read', async () => {
  await onScreen(
    [
      createElement(SetupPill, { key: 'pill', progress: setupProgress({ ...EMPTY_SETUP_SNAPSHOT }) }),
      createElement(ComposerBox, { key: 'box', chat_id: 'chat_1' }),
    ],
    async (page, document) => {
      await press(page, `Setup 0 of 8`);
      await press(document.body, 'Put it in the box');
      assert.equal(boxWords(page), 'Read my offer and put it on file.');
    },
  );

  // The event as the engine stores it: the title beside the content.
  const event = normalizeThreadEvent(
    {
      event_id: 'evt_report',
      event_type: 'card',
      card_kind: 'report',
      title: 'Weekly report',
      state: 'done',
      content: { lines: ['sign ups: 12'] },
      occurred_at: '2026-12-22T14:30:00Z',
    },
    'chat_1',
  );
  assert.ok(event);
  const [card] = toStoredCardEvents([event]);
  const saved = globalThis.fetch;
  const calls: Array<[string, string, string]> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push([String(input), String(init?.method), String(init?.body)]);
    return Response.json({ ok: true, prefs: {} });
  }) as typeof fetch;
  try {
    await onScreen([createElement(ResultCard, { key: 1, event: card }), createElement(ResultCard, { key: 2, event: card })], async (page) => {
      assert.ok(page.textContent.includes('Weekly report') && page.textContent.includes('sign ups: 12'));
    });
    assert.deepEqual(calls, [['/api/setup', 'PATCH', '{"report_read":true}']], 'kept once, not once a card');
  } finally {
    globalThis.fetch = saved;
  }
});
