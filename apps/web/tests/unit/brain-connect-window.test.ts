import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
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
  assert.ok(HOST_SOURCE.includes('connect_window={({ open, focus }) => ('));
  assert.ok(HOST_SOURCE.includes('<ConnectionsWindow open={open} focus={focus} actions={connectActions} />'));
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

  const slotCall = /connect_window=\{\(\{\s*open,\s*focus\s*\}\)\s*=>\s*\((.*?)\)\}/s.exec(HOST_SOURCE);
  assert.ok(slotCall, 'connect_window receives {open, focus}');
  assert.ok(slotCall[1].includes('<ConnectionsWindow open={open} focus={focus}'));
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
