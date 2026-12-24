import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../setup/safe-assert';
import { installFakeDom, type FakeElement } from '../setup/fake-dom';
import { act, createElement, Fragment, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';

import { makeCommandHandler } from '../../src/app/api/command/route-factory';
import PageEditorRoute from '../../src/app/p/[campaign]/[page]/page';
import { storedPage } from '../../src/lib/stored-page';
import { ThreadComposer } from '../../src/app/c/frame-slots';
import { EditorHost } from '../../src/app/p/[campaign]/[page]/editor-host';
import { connectFramedRouter } from '../../src/components/frame/open-app';
import { quizMapFromDraft, quizStepsFromDraft, storedQuizFromRows } from '../../src/app/q/[quiz]/quiz-data';
import { QuizStepViewHost } from '../../src/app/q/[quiz]/quiz-host';
import QuizPage from '../../src/app/q/[quiz]/page';
import * as openApp from '../../src/components/frame/open-app';
import { getDynamicParam } from 'next/dist/shared/lib/router/utils/get-dynamic-param';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SESSION_HEADER } from '../../src/lib/auth/session';
import type { BlockMap } from '../../src/lib/contract';
import { BLOCK_TEXT } from '../../src/lib/blocks';
import { previewHtml } from '../../src/lib/files';
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import ConversationPage from '../../src/app/c/[chatId]/page';
import { StoredPicture } from '../../src/components/cards/StoredPicture';
import { matchAppRoute } from '../../src/components/frame/access';
import { pictureHref } from '../../src/lib/changes';
import { setMemorySession } from '../../src/lib/auth/client';
import { MESSAGE_CHANGE_WORDS, MESSAGE_SELECT, MESSAGE_SELECT_CANCEL, SELECTION_SCRIPT_ID, selectionChannel } from '../../src/lib/select';

// Fable's job 20: the real /p and /q hosts, mounted, with only fetch standing in.

const COMPANY = '11111111-1111-4111-8111-111111111111';
const USER = 'a0000000-0000-4000-8000-000000000001';
const RUN = 'run_demo_1';
const PAGE = `${RUN}:solo:A`;
const QUIZ = 'quiz_demo_1'; // its id does not start with the run's

const FIRST = '<section><h1>First section</h1></section>';
const SECOND = '<section><p>Second section</p></section>';
const HEAD = '<!doctype html><html><head><title>Solo</title></head><body>';
const PAGE_HTML = `${HEAD}${FIRST}${SECOND}</body></html>`;

function pageMap(revision: number): BlockMap {
  const at = HEAD.length;
  return {
    page: PAGE,
    revision,
    blocks: [
      { block_id: 'block_section_1', kind: 'section', parent_id: null, start: at, end: at + FIRST.length },
      {
        block_id: 'block_heading_1',
        kind: 'heading',
        parent_id: 'block_section_1',
        start: at + '<section>'.length,
        end: at + FIRST.length - '</section>'.length,
      },
      {
        block_id: 'block_section_2',
        kind: 'section',
        parent_id: null,
        start: at + FIRST.length,
        end: at + FIRST.length + SECOND.length,
      },
    ],
  };
}

const SESSION = 'framed-session';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const done = (details: unknown) => json({ state: 'done', message: 'Done.', details });
const refused = () => json({ state: 'refused', message: 'Not here.' });

type Sent = { action: string; inputs: Record<string, any>; run_id?: string };
type Screen = {
  container: FakeElement;
  sent: Sent[];
  requests: string[];
  tokens: Array<string | null>; // the framed session each request carried, in the order of requests
  find: (test: (element: FakeElement) => boolean) => FakeElement | undefined;
  press: (label: string) => Promise<void>;
  message: (data: unknown) => Promise<void>;
};

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function withScreen(
  element: ReactElement,
  answer: (url: string, command: Sent | null) => Response | Promise<Response>,
  look: (screen: Screen) => Promise<void>,
): Promise<Sent[]> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = ['document', 'window', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = names.map((name) => [name, globals[name]] as const);
  const { document, window } = installFakeDom();
  const listeners = new Set<(event: unknown) => void>();
  const others = new Map<unknown, string>(); // every other kind of window event, by listener
  const previewFrame = { postMessage() {} };
  Object.assign(window, {
    frames: [previewFrame],
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') listeners.add(listener);
      else others.set(listener, type);
    },
    removeEventListener: (_type: string, listener: (event: unknown) => void) => {
      listeners.delete(listener);
      others.delete(listener);
    },
    dispatchEvent: (event: Event) => {
      for (const [listener, type] of [...others]) if (type === event.type) (listener as (event: Event) => void)(event);
      return !event.defaultPrevented;
    },
  });
  const sent: Sent[] = [];
  const requests: string[] = [];
  const tokens: Array<string | null> = [];
  Object.assign(globals, {
    document,
    window,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      requests.push(`${init.method ?? 'GET'} ${url}`);
      tokens.push(new Headers(init.headers).get(SESSION_HEADER));
      const command = init.body ? (JSON.parse(String(init.body)).command as Sent) : null;
      if (command) sent.push(command);
      return answer(url, command);
    },
  });

  const container = document.createElement('div');
  document.body.appendChild(container);
  const all = (node: FakeElement): FakeElement[] =>
    (node.children as FakeElement[]).flatMap((child) => [child, ...all(child)]);
  const find = (matches: (element: FakeElement) => boolean) => all(container).find(matches);
  const root = createRoot(container as unknown as Element);
  setMemorySession({ token: SESSION });
  try {
    await act(async () => root.render(element));
    await settle();
    await look({
      container,
      sent,
      requests,
      tokens,
      find,
      press: async (label) => {
        const button = find(
          (entry) => entry.localName === 'button' && (entry.getAttribute('aria-label') ?? entry.textContent) === label,
        );
        assert.ok(button, `${label} is on screen`);
        assert.equal(button.disabled, false, `${label} can be pressed`);
        const key = Object.keys(button).find((name) => name.startsWith('__reactProps$'));
        await act(async () => (button as unknown as Record<string, any>)[key ?? ''].onClick({ preventDefault() {} }));
        await settle();
      },
      message: async (data) => {
        await act(async () => {
          for (const listener of [...listeners]) listener({ source: previewFrame, data });
        });
        await settle();
      },
    });
    // Inside Command Center there is no cookie: a request without the session is refused.
    assert.deepEqual(requests.filter((_request, at) => tokens[at] !== SESSION), [], 'every request carries the framed session');
  } finally {
    await act(async () => root.unmount());
    setMemorySession(null);
    for (const [name, value] of saved) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
  return sent;
}

// The real command route must take exactly what the screens sent.
async function engineCommandsFor(sent: Sent[]): Promise<Record<string, any>[]> {
  const records: Record<string, unknown[]> = {
    campaign: [{ client_id: COMPANY, workspace_id: 'ws', location_id: 'loc', run_id: RUN, revision: 7 }],
    binding: [{ client_id: COMPANY, location_id: 'loc', binding_id: 'bind' }],
    page_revision: [],
  };
  const verifier = {
    verify: async () => ({ ok: true, claims: { owner_id: USER, company_id: COMPANY, role: 'owner', app_on: true } }),
  } as unknown as SessionVerifier;
  const post = makeCommandHandler(() => verifier);
  const saved = { fetch: globalThis.fetch, app: process.env.APP_ADDRESS, secret: process.env.UFA_ENGINE_SECRET };
  const engine: Record<string, any>[] = [];
  process.env.APP_ADDRESS = 'https://app.example.test';
  process.env.UFA_ENGINE_SECRET = 'standin-engine-secret';
  globalThis.fetch = (async (_url: unknown, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body));
    if (body.op === 'records') return json({ records: body.kinds.flatMap((kind: string) => records[kind] ?? []) });
    engine.push(body.command);
    return done({});
  }) as typeof fetch;
  try {
    for (const command of sent) {
      const answer = await post(
        new Request('https://app.example.test/api/command', {
          method: 'POST',
          headers: { [SESSION_HEADER]: 'session' },
          body: JSON.stringify({ command }),
        }),
      );
      assert.equal(answer.status, 200, `the route takes ${JSON.stringify(command)}`);
    }
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [name, value] of [['APP_ADDRESS', saved.app], ['UFA_ENGINE_SECRET', saved.secret]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  return engine;
}

test('the page editor draws its overlays, a section can be selected, and Move down sends one command', async () => {
  const sent = await withScreen(
    createElement(EditorHost, { campaign: RUN, page: 'solo:A', revision: 3 }),
    (url, command) => {
      if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
      if (command?.action === 'page.block_map') return done(pageMap(command.inputs.revision));
      if (command?.action === 'page.move_section_down') return done({ revision: 4 });
      return refused();
    },
    async ({ find, press, message, sent: commands }) => {
      const slot = (name: string) => find((entry) => entry.getAttribute('data-slot') === name && entry.children.length > 0);
      const sectionBar = () => find((entry) => entry.getAttribute('data-bar') === 'section');
      const srcdoc = () => {
        const frame = find((entry) => entry.localName === 'iframe');
        return [...(frame?.attributes ?? [])].find(([name]) => name.toLowerCase() === 'srcdoc')?.[1] ?? '';
      };
      assert.ok(slot('editor-selection'), 'the selection overlay is drawn');
      assert.ok(slot('editor-blocks'), 'the section overlay is drawn');
      assert.ok(srcdoc().includes('<section data-fs-block-id="block_section_1"'), 'the preview copy marks its blocks');
      assert.ok(srcdoc().includes(selectionChannel(PAGE, 3)), 'the preview copy carries the selection script');
      assert.ok(!srcdoc().includes(`id="${SELECTION_SCRIPT_ID}"`));
      assert.equal(sectionBar(), undefined, 'nothing is selected yet');

      await message({ type: MESSAGE_SELECT, channel: selectionChannel(PAGE, 3), block_id: 'block_section_1', kind: 'section' });
      assert.ok(sectionBar(), 'the selected section gets its bar');

      await press(BLOCK_TEXT.down);
      const moves = commands.filter((command) => command.action === 'page.move_section_down');
      assert.deepEqual(moves, [
        { action: 'page.move_section_down', inputs: { page: PAGE, revision: 3, block_id: 'block_section_1' } },
      ]);
      assert.equal(commands.filter((command) => command.action === 'page.block_map').at(-1)?.inputs.revision, 4);
      assert.ok(srcdoc().includes(selectionChannel(PAGE, 4)), 'the new revision is shown with its own block map');
      assert.equal(sectionBar(), undefined, 'block_section_1 is another section now, so nothing stays selected');
    },
  );
  const engine = await engineCommandsFor(sent);
  const move = engine.find((command) => command.action === 'page.move_section_down');
  assert.deepEqual(move?.target, { kind: 'page', id: PAGE });
  assert.equal(move?.run_id, RUN);
  assert.equal(move?.expected_revision, 3);
});

test('the quiz shows its stored steps, then the engine steps and map, and a change is sent once', async () => {
  const draft = { questions: [{ id: 'q1', question: 'Stored question' }, { id: 'q2', question: 'Second question' }] };
  const stored = quizStepsFromDraft(draft, QUIZ, 2);
  const map = quizMapFromDraft(draft, QUIZ);
  assert.ok(stored && map);
  const steps = { ...stored, steps: stored.steps.map((step) => ({ ...step, step_name: `Engine ${step.step_name}` })) };

  const sent = await withScreen(
    createElement(QuizStepViewHost, { quiz_id: QUIZ }),
    (url, command) => {
      if (url === `/q/${QUIZ}/steps`) {
        return json({ ok: true, data: { initial_steps: stored, initial_map: null, campaign_run_id: RUN } });
      }
      if (command?.action === 'quiz.step_pages') return done(steps);
      if (command?.action === 'map.read') return done(map);
      if (command?.action === 'quiz.add_step') return done({ revision: 3 });
      return refused();
    },
    async ({ container, find, press, sent: commands, requests }) => {
      assert.ok(container.textContent.includes('Engine Stored question'), 'the engine step pages are shown');
      const reads = commands.filter((command) => ['quiz.step_pages', 'map.read'].includes(command.action));
      assert.deepEqual(reads, [
        { action: 'quiz.step_pages', inputs: { page: QUIZ, revision: 2 }, run_id: RUN },
        { action: 'map.read', inputs: { target: { target_kind: 'quiz', target_id: QUIZ } }, run_id: RUN },
      ]);

      await press('New step');
      assert.deepEqual(
        commands.filter((command) => command.action === 'quiz.add_step'),
        [{ action: 'quiz.add_step', inputs: { page: QUIZ, revision: 2, block_id: 'q1' }, run_id: RUN }],
      );
      assert.ok(find((entry) => entry.getAttribute('data-revision') === '3'), 'the changed draft is shown');
      assert.ok(!requests.includes(`POST /q/${QUIZ}/steps`), 'commands go to the engine, not to the steps route');
    },
  );
  const engine = await engineCommandsFor(sent);
  const add = engine.find((command) => command.action === 'quiz.add_step');
  assert.deepEqual(add?.target, { kind: 'quiz', id: QUIZ });
  assert.equal(add?.run_id, RUN);
});

const attr = (element: FakeElement | undefined, name: string) => element?.getAttribute(name);

test('F80-A4: the page address opens with its colons still encoded, as Next hands them over', async () => {
  const route = await PageEditorRoute({
    params: Promise.resolve({ campaign: RUN, page: encodeURIComponent(PAGE) }),
    searchParams: Promise.resolve({ revision: '3' }),
  });
  await withScreen(route, () => refused(), async ({ requests }) => {
    assert.ok(requests.includes(`GET /api/preview?${new URLSearchParams({ campaign: RUN, page: PAGE, revision: '3' })}`));
  });
});

test('F80-A5: a page the engine placed but never made opens on Convert & Flow, with no edit control', async () => {
  const placed = {
    kind: 'destination',
    run_id: RUN,
    location_id: 'loc 1',
    pages: [{ page_key: 'solo', address: 'https://pages.example.test/solo', versions: [{ version: 'A', page_id: 'pg_1' }] }],
  };
  const made = { kind: 'page_revision', record_id: PAGE, run_id: RUN, body: { page_key: 'solo' } };
  const open = (records: Record<string, unknown>[], look: (screen: Screen) => Promise<void>) =>
    withScreen(
      createElement(EditorHost, { campaign: RUN, page: 'solo:A', revision: 3 }),
      (url) => {
        if (url === `/api/records?kind=page&page=${encodeURIComponent(PAGE)}`) return json({ ok: true, page: storedPage(records, PAGE) });
        if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
        return refused();
      },
      look,
    );
  await open([placed], async ({ find }) => {
    const action = find((entry) => attr(entry, 'data-convert-and-flow-action') === 'true');
    assert.equal(attr(action, 'href'), 'https://app.convertandflow.com/v2/location/loc%201/page-builder/pg_1');
    assert.equal(action?.textContent, 'Open in Convert & Flow');
    assert.equal(find((entry) => ['iframe', 'button'].includes(entry.localName)), undefined);
  });
  // Convert & Flow has given the page no id yet: the button opens its web address and says so.
  const noId = { ...placed, pages: [{ ...placed.pages[0], versions: [{ version: 'A', page_id: null }] }] };
  await open([noId], async ({ container, find }) => {
    const button = find((entry) => attr(entry, 'href') === 'https://pages.example.test/solo');
    assert.equal(button?.textContent, "Open the page's web address");
    assert.ok(!container.textContent.includes('Open in Convert & Flow'));
  });
  // The picture taken of that address is asked for with the session, and the screen says when it was taken.
  const picture = {
    kind: 'placed_picture',
    record_id: `${RUN}:solo`,
    revision: 2,
    run_id: RUN,
    body: {
      page_key: 'solo',
      address: 'https://pages.example.test/solo',
      taken_at: '2026-12-24T09:10:00Z',
      pictures: [{ view: 'desktop', file: `runs/${COMPANY}/${RUN}/placed/solo-r2-1440.png` }],
    },
  };
  await open([placed, picture], async ({ container, requests }) => {
    assert.ok(requests.includes(`GET /api/files/${encodeURIComponent(`${RUN}:solo:r2:placed_desktop`)}`), requests.join(' '));
    assert.ok(container.textContent.includes('Picture taken December 24, 2026 at 4:10 AM Eastern.'));
    assert.ok(!container.textContent.includes('No picture is stored'));
  });
  // The page has moved to another address since: that picture shows another page.
  const moved = { ...placed, pages: [{ ...placed.pages[0], address: 'https://pages.example.test/new' }] };
  await open([moved, picture], async ({ container }) => {
    assert.ok(container.textContent.includes('No picture is stored for this page.'));
  });
  await open([placed, made], async ({ find }) => {
    assert.ok(find((entry) => entry.localName === 'iframe'), 'a page made here opens in the editor');
    assert.equal(find((entry) => attr(entry, 'data-page-address') === 'true')?.textContent, 'https://pages.example.test/solo');
  });
});

test('F80-A6: Ask to publish sends one full request, waits, and the stored yes ends the line', async () => {
  const rows: Record<string, unknown>[] = [];
  const realInterval = globalThis.setInterval;
  let again: (() => void) | null = null;
  globalThis.setInterval = ((run: () => void) => ((again = run), 0)) as unknown as typeof setInterval;
  try {
    const sent = await withScreen(
      createElement(EditorHost, { campaign: RUN, page: 'solo:A', revision: 3 }),
      (url, command) => {
        if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
        if (url === '/api/approvals') return json({ ok: true, approvals: rows });
        if (command?.action === 'approval.ask') {
          rows.push({
            ...JSON.parse(readFileSync(new URL('../fixtures/approval.json', import.meta.url), 'utf8')),
            status: 'pending',
            request: command.inputs.request,
          });
          return done({ status: 'pending' });
        }
        return refused();
      },
      async ({ find, press }) => {
        const state = () => attr(find((entry) => entry.getAttribute('data-publish-state') !== null), 'data-publish-state');
        assert.equal(state(), 'needs_yes');
        await press('Ask to publish');
        assert.equal(state(), 'waiting');
        Object.assign(rows[0], { status: 'approved', decided_by: { kind: 'owner', id: 'owner_demo' }, decided_at: '2026-12-23T12:00:00Z', decided_in: 'chat' });
        assert.ok(again, 'a waiting ask is read again');
        await act(async () => again?.());
        await settle();
        assert.equal(state(), undefined, 'the yes ended the line');
      },
    );
    const asks = sent.filter((command) => command.action === 'approval.ask');
    assert.equal(asks.length, 1);
    const { request } = asks[0].inputs;
    assert.deepEqual(request.object, { kind: 'page', id: PAGE, revision: 3 });
    assert.ok(request.plan && request.audience && request.undo && Date.parse(request.expires_at) > Date.now());
  } finally {
    globalThis.setInterval = realInterval;
  }
});

test('F81-A4: the bar offers the colours of the page and brand, and a stored bold can be turned off', async () => {
  const html = PAGE_HTML.replace('<h1>', '<h1 style="font-weight:700;color:#C33">').replace('</head>', '<style>p{color:rgb(1, 2, 3)}</style></head>');
  const at = html.indexOf('<h1');
  const map: BlockMap = {
    page: PAGE,
    revision: 3,
    blocks: [{ block_id: 'block_heading_1', kind: 'heading', parent_id: null, start: at, end: html.indexOf('</h1>') + 5 }],
  };
  const sent = await withScreen(
    createElement(EditorHost, { campaign: RUN, page: 'solo:A', revision: 3 }),
    (url, command) => {
      if (url.includes('/api/preview')) return new Response(previewHtml(html));
      if (url.includes('/api/records')) return json({ ok: true, page: { page_info: null, brand_colours: ['#abcdef'] } });
      if (command?.action === 'page.block_map') return done(map);
      return refused();
    },
    async ({ find, press, message }) => {
      await message({ type: MESSAGE_SELECT, channel: selectionChannel(PAGE, 3), block_id: 'block_heading_1', kind: 'heading' });
      for (const colour of ['#010203', '#cc3333', '#abcdef']) {
        assert.ok(find((entry) => entry.localName === 'button' && (attr(entry, 'aria-label') ?? '').includes(colour)), colour);
      }
      assert.equal(attr(find((entry) => attr(entry, 'aria-label') === 'Bold'), 'aria-pressed'), 'true');
      await press('Bold');
    },
  );
  assert.deepEqual(sent.filter((command) => command.action === 'page.set_style').map((command) => command.inputs.value), [false]);
});

test('F81-A4: a block let go while the engine answers a style change is not chosen again', async () => {
  let answer: (response: Response) => void = () => assert.fail('no style command was sent');
  const at = PAGE_HTML.indexOf('<h1>');
  const map: BlockMap = {
    page: PAGE,
    revision: 3,
    blocks: [{ block_id: 'block_heading_1', kind: 'heading', parent_id: null, start: at, end: PAGE_HTML.indexOf('</h1>') + 5 }],
  };
  await withScreen(
    createElement(EditorHost, { campaign: RUN, page: 'solo:A', revision: 3 }),
    (url, command) => {
      if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
      if (command?.action === 'page.block_map') return done(map);
      if (command?.action === 'page.set_style') return new Promise((resolve) => (answer = resolve));
      return refused();
    },
    async ({ container, find, press, message }) => {
      const channel = selectionChannel(PAGE, 3);
      const bold = () => find((entry) => attr(entry, 'aria-label') === 'Bold');
      await message({ type: MESSAGE_SELECT, channel, block_id: 'block_heading_1', kind: 'heading' });
      await press('Bold');
      await message({ type: MESSAGE_SELECT_CANCEL, channel });
      assert.ok(!bold(), 'the block is let go');
      answer(refused());
      await settle();
      assert.ok(container.textContent.includes('Not here.'), 'the refusal is still told');
      assert.ok(!bold(), 'the text bar stays closed');
    },
  );
});

test('reopened after a change, the quiz shows the changed draft and asks the engine for its revision', async () => {
  const question = (id: string) => ({ id, question: `Question ${id}` });
  const before = quizStepsFromDraft({ questions: [question('q1'), question('q2')] }, QUIZ, 1);
  const draft = { questions: [question('q1'), question('q4'), question('q2')] };
  const reload = storedQuizFromRows({
    quizId: QUIZ,
    recordRows: [{ client_id: COMPANY, record_id: QUIZ, run_id: RUN, revision: 2, body: draft }],
    eventRows: [{ client_id: COMPANY, run_id: RUN, seq: 1, kind: 'card_event', event_type: 'card', content: before }],
    companyId: COMPANY,
  });
  assert.equal(reload?.initial_steps?.revision, 2);
  assert.deepEqual(reload?.initial_steps?.steps.map((step) => step.step_id), ['q1', 'q4', 'q2']);

  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: QUIZ }),
    (url, command) => {
      if (url === `/q/${QUIZ}/steps`) return json({ ok: true, data: reload });
      // Like the engine: only the stored draft's own revision is taken.
      if (command?.action.startsWith('quiz.') && command.inputs.revision !== 2) return refused();
      if (command?.action === 'quiz.step_pages') return done(quizStepsFromDraft(draft, QUIZ, 2));
      if (command?.action === 'quiz.add_step') return done({ revision: 3 });
      return refused();
    },
    async ({ find, press, sent }) => {
      assert.deepEqual(
        sent.filter((command) => command.action === 'quiz.step_pages').map((command) => command.inputs.revision),
        [2],
      );
      await press('New step');
      assert.ok(find((entry) => entry.getAttribute('data-revision') === '3'), 'the next change is accepted');
    },
  );
});

test('with the engine unreachable the quiz still shows its stored steps', async () => {
  const stored = quizStepsFromDraft({ questions: [{ id: 'q1', question: 'Stored question' }] }, QUIZ, 2);
  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: QUIZ, initial_steps: stored }),
    () => json({ ok: false, message: 'The engine is not connected right now.' }, 503),
    async ({ container }) => {
      assert.ok(container.textContent.includes('Stored question'));
    },
  );
});

test('the address opens its step, a map box opens its step, and Preview follows a change', async () => {
  const engine = JSON.parse(readFileSync(new URL('../fixtures/engine/quiz.json', import.meta.url), 'utf8'));
  const quiz = 'run-a:quiz';
  const page = await QuizPage({ params: Promise.resolve({ quiz }), searchParams: Promise.resolve({ step: 'q2' }) });
  assert.equal(page.props.open_step, 'q2');

  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: quiz, open_step: 'q2', initial_steps: engine.before.steps, initial_map: engine.after_add.map }),
    (url, command) => {
      if (url === `/q/${encodeURIComponent(quiz)}/steps`) {
        const recordRows = [engine.after_add.record];
        return json({ ok: true, data: storedQuizFromRows({ quizId: quiz, recordRows, eventRows: [], companyId: 'client-a' }) });
      }
      if (command?.action === 'quiz.step_pages') return done(command.inputs.revision === 2 ? engine.after_add.steps : engine.before.steps);
      if (command?.action === 'map.read') return done(engine.after_add.map);
      if (command?.action === 'quiz.add_step') return json(engine.add);
      return refused();
    },
    async ({ find, press }) => {
      const openStep = () =>
        find((entry) => entry.getAttribute('data-step-id') !== null && entry.getAttribute('aria-current') === 'true')?.getAttribute('data-step-id');
      assert.equal(openStep(), 'q2');

      await press('Map');
      const box = find((entry) => entry.getAttribute('data-box-id') === 'step:q1');
      const key = Object.keys(box ?? {}).find((name) => name.startsWith('__reactProps$')) ?? '';
      await act(async () => (box as unknown as Record<string, any>)[key].onClick({ button: 0, preventDefault() {} }));
      assert.equal(openStep(), 'q1');

      await press('New step');
      assert.equal(openStep(), 'q4');
      await press('Preview');
      await press('I work alone');
      await press('To be written: answer a');
    },
  );
});

test('F85-A2: a page box on the quiz map opens that page in the editor, alone and inside Command Center', async () => {
  const engine = JSON.parse(readFileSync(new URL('../fixtures/engine/quiz.json', import.meta.url), 'utf8'));
  const address = '/p/run-a/run-a%3Asolo%3AA';
  const opened: string[] = [];
  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: 'run-a:quiz', initial_steps: engine.after_add.steps, initial_map: engine.after_add.map }),
    (_url, command) => {
      if (command?.action === 'quiz.step_pages') return done(engine.after_add.steps);
      if (command?.action === 'map.read') return done(engine.after_add.map);
      return refused();
    },
    async ({ find, press }) => {
      (globalThis as any).window.location = { assign: (href: string) => opened.push(href) };
      await press('Map');
      const pressBox = async () => {
        const box = find((entry) => entry.getAttribute('data-box-id') === 'audience:solo');
        const key = Object.keys(box ?? {}).find((name) => name.startsWith('__reactProps$')) ?? '';
        await act(async () => (box as unknown as Record<string, any>)[key].onClick({ button: 0, preventDefault() {} }));
      };
      await pressBox();
      openApp.connectFramedRouter((href) => opened.push(href));
      try {
        await pressBox();
      } finally {
        openApp.connectFramedRouter(null);
      }
    },
  );
  assert.deepEqual(opened, [address, `/embed${address}`]);

  // Next's own code makes the page's params from the address, and it encodes them again.
  const [campaign, page] = address.split('/').slice(2).map((part) => {
    return getDynamicParam({ part: decodeURIComponent(part) }, 'part', 'd', null, null).value as string;
  });
  assert.equal(page, 'run-a%3Asolo%3AA');
  await withScreen(
    await PageEditorRoute({ params: Promise.resolve({ campaign, page }) }),
    (url) => (url.includes('/api/preview') ? new Response(previewHtml(PAGE_HTML)) : refused()),
    async ({ find, requests }) => {
      const asked = 'GET /api/preview?campaign=run-a&page=run-a%3Asolo%3AA&revision=1';
      assert.ok(requests.includes(asked), `the editor asks for the page: ${requests}`);
      assert.ok(find((entry) => entry.localName === 'iframe'), 'the page is shown');
    },
  );
});

test('SEEIT: a new quiz shows its open step once the engine has written the step files', async () => {
  const steps = quizStepsFromDraft({ questions: [{ id: 'q1', question: 'Stored question' }] }, QUIZ, 1);
  assert.ok(steps);
  let written = false;
  let release = () => {};
  const engineDone = new Promise<void>((resolve) => (release = resolve));
  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: QUIZ, initial_steps: steps, campaign_run_id: RUN }),
    async (url, command) => {
      if (url.startsWith('/api/preview')) return written ? new Response(previewHtml(PAGE_HTML)) : json({ ok: false }, 404);
      if (command?.action === 'quiz.step_pages') {
        await engineDone;
        written = true;
        return done(steps);
      }
      return refused();
    },
    async ({ container, find }) => {
      const failure = 'This page could not be loaded';
      assert.ok(container.textContent.includes(failure), 'nothing is written yet');
      release();
      await settle();
      assert.ok(!container.textContent.includes(failure), 'the failure is gone');
      assert.ok(find((entry) => entry.localName === 'iframe'), 'the step is shown');
    },
  );
});

test('SEEIT: the words editor shows each step\'s stored words, and Preview walks the map of the changed quiz', async () => {
  const stepHtml = (words: string) => `<html><body><h2>${words}</h2></body></html>`;
  const quiz = (names: string[], revision: number) => {
    const draft = { questions: names.map((id) => ({ id, question: `Question ${id}` })) };
    const steps = quizStepsFromDraft(draft, QUIZ, revision);
    assert.ok(steps);
    return {
      map: quizMapFromDraft(draft, QUIZ),
      steps: {
        ...steps,
        steps: steps.steps.map((step) => {
          const html = stepHtml(`Words of ${step.step_id} at ${revision}`);
          const block = { block_id: `${step.step_id}_heading`, kind: 'heading', parent_id: null, start: 12, end: html.indexOf('</body>') };
          return { ...step, block_map: { ...step.block_map, blocks: [block] } };
        }),
      },
    };
  };
  let stored = quiz(['q1', 'q2'], 2);
  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: QUIZ }),
    (url, command) => {
      if (url === `/q/${QUIZ}/steps`) {
        return json({ ok: true, data: { initial_steps: stored.steps, initial_map: stored.map, campaign_run_id: RUN } });
      }
      if (url.startsWith('/api/preview')) {
        const query = new URL(url, 'https://app.example.test').searchParams;
        if (query.get('campaign') !== QUIZ || query.get('revision') !== String(stored.steps.revision)) return refused();
        return new Response(previewHtml(stepHtml(`Words of ${query.get('page')} at ${query.get('revision')}`)));
      }
      if (command?.action === 'quiz.step_pages') return done(stored.steps);
      if (command?.action === 'map.read') return done(stored.map);
      if (command?.action === 'quiz.add_step') {
        stored = quiz(['q1', 'made_by_engine', 'q2'], 3);
        return done({ revision: 3 });
      }
      return refused();
    },
    async ({ find, press, sent, requests }) => {
      const words = () => {
        const field = find((entry) => ['input', 'textarea'].includes(entry.localName)) as unknown as { value?: string } | undefined;
        return field?.value ?? '';
      };
      assert.ok(words().includes('Words of q1 at 2'), 'the stored words can be changed');
      const loads = requests.filter((request) => request.includes('/api/preview') && request.includes('page=q1'));
      assert.equal(loads.length, 2, 'once for the frame, once for the words: a step on screen is not loaded again');

      await press('New step');
      const reads = sent.filter((command) => command.action === 'quiz.step_pages').map((command) => command.inputs.revision);
      assert.deepEqual(reads, [2, 3]);
      const open = find((entry) => entry.getAttribute('aria-current') === 'true');
      assert.equal(open?.getAttribute('data-step-id'), 'made_by_engine', 'the new step stays open under its real id');
      assert.ok(words().includes('Words of made_by_engine at 3'));

      await press('Preview');
      const title = () => find((entry) => entry.className === 'fs-quiz-preview-title')?.textContent;
      const titles = [title()];
      for (let step = 0; step < 2; step += 1) {
        const choice = find((entry) => entry.className === 'fs-quiz-choice');
        assert.ok(choice, 'the step leads on');
        await press(choice.textContent);
        titles.push(title());
      }
      assert.deepEqual(titles, [
        'Step 1 of 3: Question q1',
        'Step 2 of 3: Question made_by_engine',
        'Step 3 of 3: Question q2',
      ]);
    },
  );
});

test('words clicked in the frame of a quiz step are sent once, as the quiz\'s own word change', async () => {
  const engine = JSON.parse(readFileSync(new URL('../fixtures/engine/quiz.json', import.meta.url), 'utf8'));
  const quiz = 'run-a:quiz';
  const steps = engine.after_add.steps;
  const block = steps.steps[0].block_map.blocks.find((item: { block_id: string }) => item.block_id === 'q1_heading_2');
  await withScreen(
    createElement(QuizStepViewHost, { quiz_id: quiz, open_step: 'q1', initial_steps: steps, initial_map: engine.after_add.map }),
    (_url, command) => {
      if (command?.action === 'quiz.step_pages') return done(steps);
      if (command?.action === 'quiz.change_text') return json(engine.word);
      return refused();
    },
    async ({ message, sent }) => {
      const words = 'Which sounds most like you?';
      await message({
        type: MESSAGE_CHANGE_WORDS,
        channel: selectionChannel(`${quiz}:q1`, 2),
        block_id: block.block_id,
        run_start: block.start + 30,
        run_end: block.start + 30 + words.length,
        old_words: words,
        new_words: 'Who are you?',
      });
      const inputs = { page: quiz, revision: 2, block_id: 'q1_heading_2', offset: block.start + 30, old_words: words, new_words: 'Who are you?' };
      assert.deepEqual(sent.filter((command) => command.action.endsWith('change_text')), [{ action: 'quiz.change_text', inputs }]);
    },
  );
});

test('SEEIT: an old engine answer that comes late does not put back the steps from before a change', async () => {
  const question = (id: string) => ({ id, question: `Question ${id}` });
  const before = { questions: [question('q1'), question('q2')] };
  const after = { questions: [question('q1'), question('made_by_engine'), question('q2')] };
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await withScreen(
    createElement(QuizStepViewHost, {
      quiz_id: QUIZ,
      initial_steps: quizStepsFromDraft(before, QUIZ, 2),
      initial_map: quizMapFromDraft(before, QUIZ),
      campaign_run_id: RUN,
    }),
    async (url, command) => {
      if (url.startsWith('/api/preview')) return new Response(previewHtml(PAGE_HTML));
      if (command?.action === 'quiz.step_pages') {
        if (command.inputs.revision === 3) return done(quizStepsFromDraft(after, QUIZ, 3));
        await held;
        return done(quizStepsFromDraft(before, QUIZ, 2));
      }
      if (command?.action === 'quiz.add_step') return done({ revision: 3 });
      return refused();
    },
    async ({ find, press, requests }) => {
      const shown = () => [
        find((entry) => entry.hasAttribute('data-revision'))?.getAttribute('data-revision'),
        Boolean(find((entry) => entry.getAttribute('data-step-id') === 'made_by_engine')),
      ];
      await press('New step');
      assert.deepEqual(shown(), ['3', true], 'the changed quiz is shown');
      const old = () => requests.filter((request) => request.includes('/api/preview') && request.includes('revision=2')).length;
      const asked = old();
      release();
      await settle();
      assert.ok(old() > asked, 'the late answer did arrive');
      assert.deepEqual(shown(), ['3', true], 'and changed nothing');
    },
  );
});

test('SEEIT: the Checks panel of the page editor shows the stored checks of the shown revision', async () => {
  const checks = {
    revision: 3,
    measured_checks: [{ check_name: 'Page check', passed: false, detail: 'the button is 40 pixels high' }],
    look: 'passed',
    look_lines: [],
  };
  await withScreen(
    createElement(EditorHost, { campaign: RUN, page: 'solo:A', revision: 3 }),
    (url, command) => {
      if (url.includes('part=checks')) return json({ ok: true, checks });
      if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
      if (command?.action === 'page.block_map') return done(pageMap(command.inputs.revision));
      return refused();
    },
    async ({ find }) => {
      const panel = find((entry) => entry.localName === 'details' && entry.getAttribute('data-editor') === 'checks');
      assert.ok(panel?.textContent.includes('Page check'));
      assert.ok(panel?.textContent.includes('the button is 40 pixels high'));
    },
  );
});

test('SEEIT: a stored picture is asked for with the framed session and shown', async () => {
  await withScreen(
    createElement(StoredPicture, { pictureRef: `${PAGE}:r3:live_phone`, alt: 'phone width look picture', openLarge: true }),
    () => new Response('picture', { headers: { 'content-type': 'image/png' } }),
    async ({ find, requests, tokens }) => {
      assert.deepEqual(requests, [`GET /api/files/${encodeURIComponent(`${PAGE}:r3:live_phone`)}`]);
      assert.deepEqual(tokens, [SESSION]);
      assert.match(find((entry) => entry.localName === 'img')?.getAttribute('src') ?? '', /^blob:/);
    },
  );
  await withScreen(
    createElement(StoredPicture, { pictureRef: `${PAGE}:r3:live_phone`, alt: 'phone width look picture' }),
    () => json({ ok: false }, 404),
    async ({ find }) => assert.equal(find((entry) => entry.localName === 'img')?.getAttribute('src') ?? null, null),
  );
});

// Trevor's check of phase two: F82 and F83 through the real host.

const PICTURE = '<img src="https://media.example.com/old.png" alt="Old">';
const SHOWN_PAGE = `${HEAD}<section>${PICTURE}</section>${SECOND}</body></html>`;
const HIDDEN_PAGE = SHOWN_PAGE.replace('alt="Old"', 'alt="Old" hidden="" style="display:none"');

function pictureMap(html: string, revision: number): BlockMap {
  const image = html.indexOf('<img');
  const second = html.indexOf(SECOND);
  return {
    page: PAGE,
    revision,
    blocks: [
      { block_id: 'block_section_1', kind: 'section', parent_id: null, start: HEAD.length, end: second },
      { block_id: 'block_picture_1', kind: 'picture', parent_id: 'block_section_1', start: image, end: html.indexOf('>', image) + 1 },
      { block_id: 'block_section_2', kind: 'section', parent_id: null, start: second, end: second + SECOND.length },
    ],
  };
}

const editor = (revision: number, page = 'solo:A') => createElement(EditorHost, { campaign: RUN, page, revision });
const select = (revision: number, block_id: string, kind: string) => ({
  type: MESSAGE_SELECT,
  channel: selectionChannel(PAGE, revision),
  block_id,
  kind,
});
const labelled = (label: string) => (entry: FakeElement) => entry.getAttribute('aria-label') === label;

test('F82-A4: asking for a new section and changing one put words in the agent box and send nothing', async () => {
  const answer = (url: string, command: Sent | null) => {
    if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
    if (command?.action === 'page.block_map') return done(pageMap(command.inputs.revision));
    return refused();
  };
  const place = `${BLOCK_TEXT.new_section} between section 1 and section 2 of 2`;
  const box = createElement(ThreadComposer, { chat_id: null, page_ref: 'solo:A', working_mode: 'do_it_for_me', campaign_run_id: null });
  await withScreen(createElement(Fragment, null, editor(3), box), answer, async ({ container, find, press, message, sent, requests }) => {
    const words = () => find((entry) => entry.localName === 'textarea')?.value;
    const before = [sent.length, requests.length];
    await press(place);
    await press(BLOCK_TEXT.ask_agent_write);
    const sentence = `Write a new section here, between section 1 and section 2 of 2 (page ${PAGE}, revision 3).`;
    assert.equal(words(), sentence);
    assert.ok(container.textContent.includes(BLOCK_TEXT.put_in_box));
    assert.ok(find((entry) => entry.className === 'fs-composer-tag'), 'the place is a chip on the box');

    await message(select(3, 'block_section_2', 'section'));
    await press(BLOCK_TEXT.change);
    assert.equal(words(), `${sentence}\nChange ${PAGE} · Section 2 of 2 · block_section_2: `, 'words already there stay');
    assert.deepEqual([sent.length, requests.length], before, 'nothing is sent');
  });

  await withScreen(editor(3), answer, async ({ container, press }) => {
    await press(place);
    await press(BLOCK_TEXT.ask_agent_write);
    assert.ok(container.textContent.includes(BLOCK_TEXT.no_agent_box), 'with no box on screen it says so');
  });
});

test('F82-A2: a picture is hidden, shown again and swapped for one of the media library', async () => {
  const answer = (url: string, command: Sent | null) => {
    if (url.startsWith('/api/records?kind=media')) {
      return json({ ok: true, pictures: [{ media_ref: 'media-2', caption: 'new.png', picture_url: 'https://media.example.com/new.png' }] });
    }
    const html = (revision: number) => (revision === 4 ? HIDDEN_PAGE : SHOWN_PAGE);
    if (url.includes('/api/preview')) return new Response(previewHtml(html(Number(new URLSearchParams(url.split('?')[1]).get('revision')))));
    if (command?.action === 'page.block_map') return done(pictureMap(html(command.inputs.revision), command.inputs.revision));
    if (command?.action.startsWith('page.s')) return done({ revision: command.inputs.revision + 1 });
    return refused();
  };
  const changes = (sent: Sent[]) => sent.filter((command) => /set_style|swap_picture/.test(command.action));
  const sent = await withScreen(editor(3), answer, async ({ find, press, message }) => {
    await message(select(3, 'block_picture_1', 'picture'));
    await press(BLOCK_TEXT.hide_picture);
    await press(BLOCK_TEXT.show_picture);
    assert.ok(find(labelled(BLOCK_TEXT.hide_picture)), 'it is shown, so it can be hidden again');
    await press(BLOCK_TEXT.swap_picture);
    const item = find((entry) => entry.getAttribute('data-media-ref') === 'media-2');
    assert.ok(item, 'the media library picture is offered');
    const key = Object.keys(item).find((name) => name.startsWith('__reactProps$')) ?? '';
    await act(async () => (item as unknown as Record<string, any>)[key].onClick());
    await press(BLOCK_TEXT.use_picture);
  });
  const at = (revision: number) => ({ page: PAGE, revision, block_id: 'block_picture_1' });
  assert.deepEqual(changes(sent), [
    { action: 'page.set_style', inputs: { ...at(3), property: 'visible', value: false } },
    { action: 'page.set_style', inputs: { ...at(4), property: 'visible', value: true } },
    { action: 'page.swap_picture', inputs: { ...at(5), media_ref: 'media-2' } },
  ]);

  // Opened fresh, the stored page itself says that the picture is hidden.
  await withScreen(editor(4), answer, async ({ find, message }) => {
    await message(select(4, 'block_picture_1', 'picture'));
    assert.ok(find(labelled(BLOCK_TEXT.show_picture)));
  });
});

const VERSIONS = [
  { version_id: 'version_a', version_name: 'Version A', tag: 'original', revision: 3, live: true },
  { version_id: 'version_b', version_name: 'Version B', tag: 'test', revision: 3, live: false },
  { version_id: 'approval-1', version_name: 'Draft for solo owners', tag: 'waiting_for_yes', revision: 4, live: false },
];

test('F83-A1 and A6: the chooser names the open version, shows B\'s stored idea and opens the version chosen', async () => {
  const opened: string[] = [];
  connectFramedRouter((href) => opened.push(href));
  const answer = (url: string, command: Sent | null) => {
    if (url.includes('/api/preview')) return new Response(previewHtml(PAGE_HTML));
    if (url.startsWith('/api/records?kind=versions')) {
      return json({
        ok: true,
        records: [{ idea: 'B0', reason: 'It speaks to time.' }, { verdict: 'recommend_b', reason: 'B brought 42 more.' }],
        drafts: { 'approval-1': `${RUN}:solo:B` },
      });
    }
    if (command?.action === 'page.versions') return done({ page: command.inputs.page, versions: VERSIONS });
    return refused();
  };
  try {
    await withScreen(editor(3, 'solo:B'), answer, async ({ find }) => {
      assert.ok(find(labelled('Page versions: Version B, Test')), 'A and B share revision 3, and B is the open one');
    });
    const sent = await withScreen(editor(3), answer, async ({ container, find, press, requests }) => {
      assert.ok(requests.includes(`GET /api/records?kind=versions&page=${encodeURIComponent(PAGE)}`));
      const open = 'Page versions: Version A, Original, Live';
      const choose = async (id: string) => {
        await press(open);
        const item = find((entry) => entry.getAttribute('data-version-id') === id);
        const key = Object.keys(item ?? {}).find((name) => name.startsWith('__reactProps$')) ?? '';
        const text = item?.textContent ?? '';
        await act(async () => (item as unknown as Record<string, any>)[key].onClick());
        return text;
      };
      const words = await choose('version_b');
      for (const part of ['B0', 'It speaks to time.', 'Version B won', 'B brought 42 more.']) assert.ok(words.includes(part), part);
      await choose('approval-1');
      assert.ok(container.textContent.includes('Version A'));
      assert.equal(find((entry) => entry.localName === 'iframe')?.getAttribute('data-revision'), '3', 'A stays as it was');
    });
    assert.deepEqual(opened, [`/embed/p/${RUN}/solo%3AB?revision=3`, `/embed/p/${RUN}/solo%3AB?revision=4`]);
    assert.ok(!sent.some((command) => command.inputs.page === PAGE && command.inputs.revision === 4));
  } finally {
    connectFramedRouter(null);
  }
});

test('F82, F83 and F84: the page editor and the quiz open an address part Next hands over encoded', async () => {
  const query = Promise.resolve({ revision: '3' });
  const editorPage = await PageEditorRoute({ params: Promise.resolve({ campaign: 'run%3Ademo', page: 'solo%3AB' }), searchParams: query });
  await withScreen(editorPage, () => new Response(previewHtml(PAGE_HTML)), async ({ find, requests }) => {
    assert.ok(requests.includes('GET /api/preview?campaign=run%3Ademo&page=solo%3AB&revision=3'), requests.join('\n'));
    assert.ok(find((entry) => entry.localName === 'iframe'), 'the version is on screen');
  });
  const quizPage = await QuizPage({ params: Promise.resolve({ quiz: 'run-a%3Aquiz' }) });
  await withScreen(quizPage, refused, async ({ requests }) => {
    assert.ok(requests.includes('GET /q/run-a%3Aquiz/steps'), requests.join('\n'));
  });
});

test('F83-A2, A3 and A4: undo comes back after a change, an old revision is only looked at, and the mark says what was saved', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const entry = (revision: number) => ({ revision, at: '2026-12-22T14:30:00Z', by: 'owner_app', description: `Change ${revision}` });
  const answer = async (url: string, command: Sent | null) => {
    if (url.includes('/api/preview')) {
      const revision = new URLSearchParams(url.split('?')[1]).get('revision');
      return new Response(previewHtml(PAGE_HTML.replace('First section', `First section r${revision}`)));
    }
    if (command?.action === 'page.block_map') return done(pageMap(command.inputs.revision));
    if (command?.action === 'page.history') return done({ page: PAGE, entries: [3, 2, 1].map(entry) });
    if (command?.action === 'page.undo_revision') return json({ state: 'refused', message: 'There is nothing to undo.' });
    if (command?.action === 'page.move_section_down') {
      await held;
      return done({ revision: 4 });
    }
    return refused();
  };
  await withScreen(editor(3), answer, async ({ container, find, press, message, sent }) => {
    const frame = () => find((node) => node.localName === 'iframe');
    const page = () => [...(frame()?.attributes ?? [])].find(([name]) => name.toLowerCase() === 'srcdoc')?.[1] ?? '';
    const mark = () => find((node) => node.className === 'fs-saved-mark')?.textContent;
    assert.equal(mark(), undefined, 'nothing was changed yet');

    await press('History');
    const before = sent.length;
    const view = find((node) => node.className === 'fs-history-view' && node.textContent.includes('Revision 1'));
    const key = Object.keys(view ?? {}).find((name) => name.startsWith('__reactProps$')) ?? '';
    await act(async () => (view as unknown as Record<string, any>)[key].onClick());
    await settle();
    assert.ok(page().includes('First section r1'), 'the old revision is in the frame');
    assert.equal(find((node) => node.className === 'fs-older-version-mark')?.textContent, 'an older version');
    assert.equal(find((node) => node.getAttribute('data-slot') === 'editor-blocks'), undefined, 'it cannot be changed');
    assert.equal(sent.length, before, 'looking sends nothing');
    await press('Back to current');
    assert.ok(page().includes('First section r3'));

    await press('Undo');
    assert.equal(find(labelled('Undo'))?.disabled, true);
    assert.equal(mark(), 'Not savedThere is nothing to undo.');

    await message(select(3, 'block_section_1', 'section'));
    await press(BLOCK_TEXT.down);
    assert.equal(mark(), 'Saving');
    release();
    await settle();
    assert.equal(mark(), 'Saved as draft');
    assert.equal(find(labelled('Undo'))?.disabled, false, 'there is a change to undo now');
    assert.ok(container.textContent.includes('Saved as draft'));
  });
});

test('F79: a picture line opens the picture it names over its conversation, and closing takes it off the address', async () => {
  const address = new URL(pictureHref('chat_demo_1', 'media_1'), 'https://app.example.test');
  const replaced: string[] = [];
  const router = { replace: (href: string) => void replaced.push(href) } as unknown as AppRouterInstance;
  const screen = await ConversationPage({
    params: Promise.resolve({ chatId: matchAppRoute(address.pathname)!.params.chat_id }),
    searchParams: Promise.resolve(Object.fromEntries(address.searchParams)),
  });
  await withScreen(
    createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(PathnameContext.Provider, { value: address.pathname }, screen),
    ),
    (url) =>
      url === '/api/files/media_1' ? new Response('picture', { headers: { 'content-type': 'image/png' } }) : json({ ok: false }, 404),
    async ({ find, press }) => {
      const picture = find((entry) => entry.localName === 'img' && entry.getAttribute('data-picture-ref') === 'media_1');
      assert.match(picture?.getAttribute('src') ?? '', /^blob:/);
      await press('Close');
      assert.deepEqual(replaced, ['/c/chat_demo_1']);
    },
  );
});
