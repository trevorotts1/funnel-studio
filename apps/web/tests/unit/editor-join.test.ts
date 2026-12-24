import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { installFakeDom, type FakeElement } from '../setup/fake-dom';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';

import { makeCommandHandler } from '../../src/app/api/command/route-factory';
import { EditorHost } from '../../src/app/p/[campaign]/[page]/editor-host';
import { quizMapFromDraft, quizStepsFromDraft, storedQuizFromRows } from '../../src/app/q/[quiz]/quiz-data';
import { QuizStepViewHost } from '../../src/app/q/[quiz]/quiz-host';
import QuizPage from '../../src/app/q/[quiz]/page';
import PageEditorRoute from '../../src/app/p/[campaign]/[page]/page';
import * as openApp from '../../src/components/frame/open-app';
import { getDynamicParam } from 'next/dist/shared/lib/router/utils/get-dynamic-param';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SESSION_HEADER } from '../../src/lib/auth/session';
import type { BlockMap } from '../../src/lib/contract';
import { BLOCK_TEXT } from '../../src/lib/blocks';
import { previewHtml } from '../../src/lib/files';
import { StoredPicture } from '../../src/components/cards/StoredPicture';
import { setMemorySession } from '../../src/lib/auth/client';
import { MESSAGE_CHANGE_WORDS, MESSAGE_SELECT, SELECTION_SCRIPT_ID, selectionChannel } from '../../src/lib/select';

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
