import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { prerenderToNodeStream } from 'react-dom/static';

import EmbedPage from '../../src/app/embed/[[...path]]/page';
import { EmbedFrame } from '../../src/app/embed/embed-frame';
import { AppFrame } from '../../src/components/frame/AppFrame';
import { connectFramedRouter, handleFramedClick, openAppHref } from '../../src/components/frame/open-app';
import { getMemorySession, setMemorySession } from '../../src/lib/auth/client';

// JOINS1 — every screen opens inside the Command Center frame, with the real
// EmbedPage and the real AppFrame and no stand-in child or slot.

const SESSION = {
  company: { company_id: 'company_demo', company_name: 'Sample Bakery Co.', app_on: true, paired_command_center_url: null },
};

async function drawFramed(address: string): Promise<string> {
  const url = new URL(address, 'https://app.example.test');
  const path = url.pathname.split('/').slice(2);
  const { prelude } = await prerenderToNodeStream(
    createElement(
      AppFrame,
      { session: SESSION, pathname: url.pathname, frame: true },
      createElement(EmbedPage, {
        params: Promise.resolve({ path }),
        searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
      }),
    ),
  );
  let html = '';
  for await (const chunk of prelude) html += String(chunk);
  return html;
}

const SCREENS: Array<[string, RegExp]> = [
  ['/embed', /aria-label="Starters"/],
  ['/embed/c/new', /class="[^"]*fs-thread/],
  ['/embed/c/chat_demo_1', /class="[^"]*fs-thread/],
  ['/embed/p/run_demo_1/parents', /fs-editor/],
  ['/embed/q/quiz_demo_1', /fs-quiz/],
  ['/embed/brain', />Brain<\/h1>/],
  ['/embed/results', />Results<\/h1>/],
  ['/embed/pages', />Pages<\/h1>/],
  ['/embed/quizzes', />Quizzes<\/h1>/],
  ['/embed/tests', />Tests<\/h1>/],
  ['/embed/leads', />Leads<\/h1>/],
  ['/embed/ads', /data-screen="ads"/],
  ['/embed/alerts', /data-screen="alerts"/],
  ['/embed/ideas', /data-screen="ideas"/],
  ['/embed/team', /data-screen="team"/],
  ['/embed/settings', /data-screen="settings"/],
  ['/embed/help', /data-screen="help"/],
];

test('JOINS1: every screen draws inside the frame once signed in, and none before', async () => {
  try {
    for (const [address, marker] of SCREENS) {
      setMemorySession(null);
      const waiting = await drawFramed(address);
      assert.match(waiting, /Waiting for Command Center/, `${address} waits for the pass`);
      assert.doesNotMatch(waiting, marker, `${address} draws nothing before the pass`);

      setMemorySession({ token: 'stand-in' });
      const html = await drawFramed(address);
      assert.match(html, marker, `${address} draws its own screen`);
      assert.doesNotMatch(html, /fs-notfound|data-slot-placeholder|Waiting for Command Center/, address);
    }
    assert.match(await drawFramed('/embed/not-here'), /fs-notfound/);
  } finally {
    setMemorySession(null);
  }
});

test('JOINS1: /embed?campaign=<id> opens the Pages list of that campaign, as /pages?campaign= does', async () => {
  setMemorySession({ token: 'stand-in' });
  try {
    const entry = await drawFramed('/embed?campaign=run-7');
    assert.match(entry, />Pages<\/h1>/);
    assert.match(entry, /run-7/, 'the campaign filter is applied');
    assert.doesNotMatch(entry, /aria-label="Starters"/);
    assert.match(await drawFramed('/embed/pages?campaign=run-7'), /run-7/);
  } finally {
    setMemorySession(null);
  }
});

function click(href: string | null, over: Record<string, unknown> = {}, attrs: Record<string, string> = {}) {
  const all: Record<string, string> = { ...attrs, ...(href === null ? {} : { href }) };
  const link = {
    getAttribute: (name: string) => all[name] ?? null,
    hasAttribute: (name: string) => name in all,
  };
  let prevented = false;
  const event = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: () => {
      prevented = true;
    },
    target: { closest: () => (href === null ? null : link) },
    ...over,
  };
  handleFramedClick(event as unknown as Parameters<typeof handleFramedClick>[0], 'https://app.example.test/embed/brain?tab=x');
  return prevented;
}

test('JOINS1: app links and opens inside the frame stay under /embed; every other link is left alone', () => {
  const pushed: string[] = [];
  connectFramedRouter((href) => pushed.push(href));
  try {
    assert.equal(click('/c/chat_demo_1'), true);
    assert.equal(click('/p/run_demo_1/parents?revision=3'), true);
    assert.equal(click('/brain?tab=connections'), true);
    assert.equal(click('/'), true);
    openAppHref('/c/chat_new');
    assert.deepEqual(pushed, [
      '/embed/c/chat_demo_1',
      '/embed/p/run_demo_1/parents?revision=3',
      '/embed/brain?tab=connections',
      '/embed',
      '/embed/c/chat_new',
    ]);

    for (const href of ['/embed/pages', '#top', '/api/files/x', 'https://other.example.test/pages', 'mailto:a@example.test', null]) {
      assert.equal(click(href), false, String(href));
    }
    assert.equal(click('/pages', { metaKey: true }), false);
    assert.equal(click('/pages', { button: 1 }), false);
    assert.equal(click('/pages', { defaultPrevented: true }), false);
    assert.equal(click('/pages', {}, { target: '_blank' }), false);
    assert.equal(click('/pages', {}, { download: '' }), false);
    assert.equal(pushed.length, 5);
  } finally {
    connectFramedRouter(null);
  }
  assert.equal(click('/pages'), false, 'the top page keeps normal links');
});

// The few DOM calls react-dom needs to mount EmbedFrame and run its effects.
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  style: Record<string, unknown> = { setProperty() {} };
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  nodeValue = '';
  nodeName: string;
  tagName: string;
  constructor(
    public ownerDocument: unknown,
    public nodeType: number,
    name: string,
  ) {
    this.nodeName = name.toUpperCase();
    this.tagName = this.nodeName;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((node) => node.textContent).join('');
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) {
      const node = new MiniNode(this.ownerDocument, 3, '#text');
      node.nodeValue = text;
      this.appendChild(node);
    }
  }
  appendChild(node: MiniNode) {
    return this.insertBefore(node, null);
  }
  insertBefore(node: MiniNode, before: MiniNode | null) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: MiniNode) {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    node.parentNode = null;
    return node;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
}

test('JOINS1: a fresh pass never takes the open screen away, and an old timer never ends a newer session', async (t) => {
  const start = Date.parse('2026-12-23T15:00:00Z');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { window: globals.window, document: globals.document, fetch: globals.fetch, act: globals.IS_REACT_ACT_ENVIRONMENT };

  const document = new MiniNode(null, 9, '#document') as MiniNode & Record<string, unknown>;
  document.createElement = (tag: string) => new MiniNode(document, 1, tag);
  document.createElementNS = (_ns: string, tag: string) => new MiniNode(document, 1, tag);
  document.createTextNode = (text: string) => {
    const node = new MiniNode(document, 3, '#text');
    node.nodeValue = text;
    return node;
  };
  const sent: string[] = [];
  const parent = { postMessage: (data: { type: string }) => sent.push(data.type) };
  let receive: (event: unknown) => void = () => undefined;
  const window = {
    document,
    parent,
    self: {},
    top: parent,
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') receive = listener;
    },
    removeEventListener() {},
  };
  document.defaultView = window;

  let answer: (() => Promise<Response>) | null = null;
  globals.window = window;
  globals.document = document;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.fetch = async (_url: string, init: RequestInit) =>
    init.method === 'POST' && answer ? answer() : Response.json({ ok: true });

  const session = (token: string, minutes: number) => () =>
    Promise.resolve(
      Response.json({
        ok: true,
        session: {
          token,
          issued_at: new Date(Date.now()).toISOString(),
          expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
        },
      }),
    );
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const pass = {
    company_id: 'company_demo',
    owner_id: 'owner_demo',
    pass_id: 'pass_demo',
    issued_at: '2026-12-23T15:00:00Z',
    expires_at: '2026-12-23T15:01:00Z',
    audience: 'https://app.example.test',
    box_id: 'box_demo',
    signature: 'c3RhbmQtaW4tc2lnbmF0dXJlLXN0YW5kLWluLXNpZ25hdHVyZQ',
  };
  const container = new MiniNode(document, 1, 'div');
  const root = createRoot(container as unknown as Element);
  const deliver = () =>
    act(async () => {
      receive({ source: parent, origin: 'https://cc.example.test', data: { type: 'ufa:pass', pass } });
      await settle();
    });
  const pass_time = (ms: number) =>
    act(async () => {
      t.mock.timers.tick(ms);
      await settle();
    });

  try {
    setMemorySession(null);
    await act(async () => root.render(createElement(EmbedFrame, null, createElement('p', null, 'open screen'))));
    assert.match(container.textContent, /Waiting for Command Center/);
    assert.deepEqual(sent, ['ufa:ready']);

    answer = session('first', 10);
    await deliver();
    assert.equal(container.textContent, 'open screen');

    // A menu click mounts the frame again; one failed trade leaves the screen and asks again.
    const menuClick = (key: string) =>
      act(async () => root.render(createElement(EmbedFrame, { key }, createElement('p', null, 'open screen'))));
    const failures: Array<[string, () => Promise<Response>]> = [
      ['app failure', async () => Response.json({ ok: false, message: 'Not available.' }, { status: 503 })],
      ['network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ];
    for (const [name, failure] of failures) {
      await menuClick(name);
      answer = failure;
      await deliver();
      assert.equal(container.textContent, 'open screen', name);
      assert.equal(getMemorySession()?.token, 'first', name);
      assert.equal(sent.at(-1), 'ufa:ready', name);
      await pass_time(30_000);
      assert.equal(sent.at(-1), 'ufa:request-pass', `${name}: a fresh pass is asked for again`);
    }
    // Trades that keep failing do not hold the screen past the session's own end.
    await pass_time(9 * 60_000);
    await deliver();
    assert.equal(getMemorySession(), null);
    assert.match(container.textContent, /cannot be reached right now/);

    answer = session('second', 10);
    await deliver();
    assert.equal(container.textContent, 'open screen');

    await pass_time(9 * 60_000 + 100);
    assert.equal(sent.at(-1), 'ufa:request-pass', 'a fresh pass is asked for a minute before the end');

    let release: (response: Response) => void = () => undefined;
    answer = () => new Promise((resolve) => (release = resolve));
    await deliver();
    assert.equal(container.textContent, 'open screen', 'the screen stays while the fresh pass is traded');
    await act(async () => {
      release(Response.json({ ok: false, message: 'Refused.' }, { status: 401 }));
      await settle();
    });
    assert.equal(container.textContent, 'open screen', 'a refused refresh leaves the live session open');

    // Another mount of the frame traded a newer session: this timer is not its own.
    setMemorySession({ token: 'newer' });
    await pass_time(60_000);
    assert.equal(getMemorySession()?.token, 'newer');
    assert.equal(container.textContent, 'open screen');

    // Its own session does end.
    answer = session('last', 10);
    await deliver();
    await pass_time(10 * 60_000 + 100);
    assert.equal(getMemorySession(), null);
    assert.match(container.textContent, /Your session has ended/);
  } finally {
    await act(async () => root.unmount());
    setMemorySession(null);
    for (const [name, value] of [
      ['window', saved.window],
      ['document', saved.document],
      ['fetch', saved.fetch],
      ['IS_REACT_ACT_ENVIRONMENT', saved.act],
    ] as const) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
});
