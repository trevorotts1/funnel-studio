import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { FakeElement, installFakeDom } from '../setup/fake-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import { BrainHost, frameSessionHeaders } from '../../src/app/brain/brain-host';
import { ConnectionsWindow } from '../../src/components/connect/ConnectionsWindow';
import { CafSignInWindow } from '../../src/components/caf-signin/CafSignInWindow';
import { CAF_SIGNIN_PLAIN_LINE } from '../../src/components/caf-signin/window-rules';
import { CONNECTIONS_WINDOW_TITLE } from '../../src/lib/connect';
import { setMemorySession } from '../../src/lib/auth/client';
import { SESSION_HEADER } from '../../src/lib/auth/session-constants';

const HOST_SOURCE = readFileSync(
  new URL('../../src/app/brain/brain-host.tsx', import.meta.url),
  'utf8',
);

function decode(text: string): string {
  return text.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// CF-2 — the Connections window in Brain is the real F112 window, passed
// through F86's connect-window slot.
test('CF-2: BrainHost passes connect_window and mounts the real ConnectionsWindow', () => {
  assert.ok(HOST_SOURCE.includes("from '../../components/connect/ConnectionsWindow'"));
  assert.ok(HOST_SOURCE.includes('connect_window={({ open, focus, on_close }) => ('));
  assert.ok(HOST_SOURCE.includes('skills_knowledge'));
  assert.ok(HOST_SOURCE.includes('BrainSkillsKnowledge'));

  const html = renderToStaticMarkup(createElement(BrainHost, { initialTab: 'connections' }));
  assert.ok(html.includes('data-screen="brain"'));
  assert.ok(html.includes('id="fs-slot-connect-window"'));
  assert.ok(html.includes('data-slot="connect-window"'));
  assert.equal(html.includes('The Connections window is not folded in yet.'), false);
  assert.equal(html.includes('Sign in to Convert & Flow'), false, 'the sign-in window waits for the Link flow');

  const opened = renderToStaticMarkup(
    createElement(ConnectionsWindow, { open: true, focus: 'convert_and_flow' }),
  );
  assert.ok(opened.includes('data-connect-window="true"'));
  assert.ok(decode(opened).includes(CONNECTIONS_WINDOW_TITLE));
  assert.equal(opened.includes('The Connections window is not folded in yet.'), false);
});

// ICC-6 — the connect-window slot no longer falls back to the "not folded in
// yet" window; the host passes a real renderer as connect_window.
test('ICC-6: BrainHost connect-window slot renders the Connections window, not the not-folded fallback', () => {
  assert.equal(HOST_SOURCE.includes('The Connections window is not folded in yet.'), false);
  assert.equal(HOST_SOURCE.includes('not folded in yet'), false);

  const slotCall = /connect_window=\{\(\{\s*open,\s*focus,\s*on_close\s*\}\)\s*=>\s*\((.*?)\)\}/s.exec(HOST_SOURCE);
  assert.ok(slotCall, 'connect_window receives {open, focus}');
  assert.match(slotCall[1], /<ConnectionsWindow\s+open=\{open\}\s+focus=\{focus\}\s+onClose=\{on_close\}\s+suspended=\{signInOpen\}\s+actions=\{connectActions\}/);
});

// CF-2 — the same host mounts F104's sign-in window for Convert & Flow's Link
// flow, with the frame memory session in its transport headers.
test('CF-2: BrainHost mounts CafSignInWindow for the Link flow with frame-session transport headers', () => {
  assert.ok(HOST_SOURCE.includes("from '../../components/caf-signin/CafSignInWindow'"));
  assert.ok(HOST_SOURCE.includes('<CafSignInWindow'));
  assert.ok(HOST_SOURCE.includes('headers={frameSessionHeaders()}'));
  assert.ok(HOST_SOURCE.includes('onDone={signInDone}'));
  assert.ok(HOST_SOURCE.includes('onClose={signInClose}'));
  assert.ok(HOST_SOURCE.includes('setSignInOpen(true)'));
  assert.ok(HOST_SOURCE.includes('actions={connectActions}'));
  assert.ok(HOST_SOURCE.includes('setConnectSessionTokenSource'));
  assert.ok(HOST_SOURCE.includes('getMemorySession'));

  try {
    setMemorySession({ token: 'standin-frame-token' });
    assert.deepEqual(frameSessionHeaders(), {
      'x-fs-frame': '1',
      [SESSION_HEADER]: 'standin-frame-token',
    });
    setMemorySession(null);
    assert.deepEqual(frameSessionHeaders(), {}, 'a top page rides the first-party cookie');
  } finally {
    setMemorySession(null);
  }

  const html = renderToStaticMarkup(
    createElement(CafSignInWindow, {
      open: true,
      headers: { 'x-fs-frame': '1', [SESSION_HEADER]: 'standin-frame-token' },
    }),
  );
  const decoded = decode(html);
  assert.match(html, /role="dialog"/);
  assert.ok(decoded.includes('Sign in to Convert & Flow'));
  assert.ok(decoded.includes(CAF_SIGNIN_PLAIN_LINE));
});

// F112-A5 — the real host, mounted, with only fetch standing in.
test('F112-A5: the Connections window opens again after closing, and leaves the keys to the sign-in window on top', async () => {
  const readFixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
  const { document, window } = installFakeDom();
  const listeners = new Set<(event: unknown) => void>();
  Object.assign(document, {
    addEventListener: (type: string, listener: (event: unknown) => void) => type === 'keydown' && listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: unknown) => void) => listeners.delete(listener),
  });
  const all = (node: FakeElement): FakeElement[] =>
    (node.children as FakeElement[]).flatMap((child) => [child, ...all(child)]);
  Object.assign(FakeElement.prototype, {
    focus(this: FakeElement) {
      document.activeElement = this;
    },
    querySelector: () => null,
    querySelectorAll(this: FakeElement) {
      return all(this).filter((element) => element.localName === 'button' && !element.disabled);
    },
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const standIns: Record<string, unknown> = {
    document,
    window,
    HTMLElement: FakeElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      if (url === '/api/connect') return Response.json({ ok: true, report: readFixture('connection-report') });
      if (url === '/api/caf-link/window') {
        const { action } = JSON.parse(String(init.body));
        const view = { window_id: 'win_1', plain_line: CAF_SIGNIN_PLAIN_LINE, idle_limit_seconds: 600 };
        return Response.json({
          ok: true,
          window: action === 'start' ? view : { ...view, state: 'open', done: false, closed: false, message: null },
        });
      }
      const tools = (readFixture('connection-tools') as Record<string, unknown>[]).map((tool) => ({
        ...tool,
        state: 'not_linked',
        state_word: 'Not linked',
      }));
      return Response.json({ ok: true, tools, notes: [], can_edit_notes: true });
    },
  };
  const saved = Object.keys(standIns).map((name) => [name, globals[name]] as const);
  Object.assign(globals, standIns);

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = () => act(async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const press = async (label: string) => {
    const button = all(container).find((element) => element.getAttribute('aria-label') === label);
    assert.ok(button, `${label} is on screen`);
    const key = Object.keys(button).find((name) => name.startsWith('__reactProps$')) ?? '';
    await act(async () => (button as unknown as Record<string, any>)[key].onClick({ preventDefault() {} }));
    await settle();
  };
  const connections = () => all(container).find((element) => element.getAttribute('data-connect-window') === 'true');
  const typeKey = async (key: string) => {
    const seen = { key, shiftKey: false, prevented: 0, preventDefault: () => void (seen.prevented += 1), stopPropagation() {} };
    await act(async () => {
      for (const listener of [...listeners]) listener(seen);
    });
    return seen.prevented;
  };
  try {
    await act(async () => root.render(createElement(BrainHost, { initialTab: 'connections' })));
    await settle();
    await press('Link Convert & Flow');
    assert.ok(connections(), 'the button opens the window');
    assert.ok(connections()?.textContent?.includes('Example router'), 'the report loads');
    await typeKey('Escape');
    assert.equal(connections(), undefined, 'Escape closes it');
    await press('Link Convert & Flow');
    assert.ok(connections(), 'the same button opens it again');
    const linkInWindow = all(connections() as FakeElement).find(
      (element) => element.getAttribute('aria-label') === 'Link Convert & Flow',
    );
    const props = Object.keys(linkInWindow ?? {}).find((name) => name.startsWith('__reactProps$')) ?? '';
    await act(async () => void (linkInWindow as unknown as Record<string, any>)[props].onClick());
    await settle();
    assert.ok(container.textContent?.includes(CAF_SIGNIN_PLAIN_LINE), 'the sign-in window is open on top');
    assert.ok(connections()?.hasAttribute('inert'), 'the window behind takes no focus');
    assert.equal(await typeKey('Tab'), 0, 'Tab stays with the sign-in window');
    assert.equal(await typeKey('Escape'), 0, 'Escape stays with the sign-in window');
    assert.ok(connections(), 'Escape did not close the window behind');
    await act(async () => {
      const close = all(container).filter((element) => element.textContent === 'Close window').pop();
      const key = Object.keys(close ?? {}).find((name) => name.startsWith('__reactProps$')) ?? '';
      (close as unknown as Record<string, any>)[key].onClick();
    });
    await settle();
    assert.equal(connections()?.hasAttribute('inert'), false);
    await typeKey('Escape');
    assert.equal(connections(), undefined, 'with the sign-in window gone, Escape closes the window again');
  } finally {
    await act(async () => root.unmount());
    for (const [name, value] of saved) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
});
