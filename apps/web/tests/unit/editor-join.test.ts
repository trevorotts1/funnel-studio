import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../setup/safe-assert';
import { installFakeDom, type FakeElement } from '../setup/fake-dom';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';

import { makeCommandHandler } from '../../src/app/api/command/route-factory';
import PageEditorRoute from '../../src/app/p/[campaign]/[page]/page';
import { storedPage } from '../../src/lib/stored-page';
import { EditorHost } from '../../src/app/p/[campaign]/[page]/editor-host';
import { quizMapFromDraft, quizStepsFromDraft, storedQuizFromRows } from '../../src/app/q/[quiz]/quiz-data';
import { QuizStepViewHost } from '../../src/app/q/[quiz]/quiz-host';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SESSION_HEADER } from '../../src/lib/auth/session';
import type { BlockMap } from '../../src/lib/contract';
import { BLOCK_TEXT } from '../../src/lib/blocks';
import { previewHtml } from '../../src/lib/files';
import { MESSAGE_SELECT, SELECTION_SCRIPT_ID, selectionChannel } from '../../src/lib/select';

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

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const done = (details: unknown) => json({ state: 'done', message: 'Done.', details });
const refused = () => json({ state: 'refused', message: 'Not here.' });

type Sent = { action: string; inputs: Record<string, any>; run_id?: string };
type Screen = {
  container: FakeElement;
  sent: Sent[];
  requests: string[];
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
  answer: (url: string, command: Sent | null) => Response,
  look: (screen: Screen) => Promise<void>,
): Promise<Sent[]> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = ['document', 'window', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = names.map((name) => [name, globals[name]] as const);
  const { document, window } = installFakeDom();
  const listeners = new Set<(event: unknown) => void>();
  const previewFrame = { postMessage() {} };
  Object.assign(window, {
    frames: [previewFrame],
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: unknown) => void) => listeners.delete(listener),
  });
  const sent: Sent[] = [];
  const requests: string[] = [];
  Object.assign(globals, {
    document,
    window,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      requests.push(`${init.method ?? 'GET'} ${url}`);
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
  try {
    await act(async () => root.render(element));
    await settle();
    await look({
      container,
      sent,
      requests,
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
  } finally {
    await act(async () => root.unmount());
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
    assert.equal(attr(action, 'href'), 'https://pages.example.test/solo');
    assert.equal(find((entry) => ['iframe', 'button'].includes(entry.localName)), undefined);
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
