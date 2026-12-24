// Every call a screen makes to the app's own addresses goes through apiFetch (src/lib/auth/client.ts). Inside Command
// Center the page has no cookie, so any other call is refused with 401.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import '../setup/safe-assert';

import { defaultLoadQuestion, defaultSendAnswer } from '../../src/components/ask/questions';
import { makeCafSignInTransport } from '../../src/components/caf-signin/CafSignInWindow';
import { loadAds } from '../../src/components/more/model';
import { buildFetchTransport } from '../../src/components/thread/view';
import { fetchWhoLooked } from '../../src/components/who-looked/WhoLooked';
import { defaultLoadAds } from '../../src/lib/ads';
import { setMemorySession } from '../../src/lib/auth/client';
import { fetchBrainSnapshot } from '../../src/lib/brain';
import { fetchChanges } from '../../src/lib/changes';
import { fetchConnectionReport } from '../../src/lib/connect';
import { fetchLibrary } from '../../src/lib/library';
import { fetchSignedInCompanyId } from '../../src/lib/lists';
import { loadPreviewHtml } from '../../src/lib/preview';
import { fetchSetupAndPrefs, saveScreenPrefs } from '../../src/lib/setup';
import { fetchChatEvents } from '../../src/lib/steps';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

// The only files that may use another way, each with its reason.
const ALLOWED: Record<string, string> = {
  'lib/auth/client.ts': 'apiFetch itself',
  'app/embed/embed-frame.tsx': 'the framed sign-in: there is no session yet',
  'app/sign-in/sign-in-form.tsx': 'the top-page sign-in: there is no session yet',
};
const OTHER_WAYS = new Set(['fetch', 'EventSource', 'WebSocket', 'XMLHttpRequest', 'sendBeacon']);
const ADDRESS_ATTRIBUTES = new Set(['src', 'srcSet', 'href', 'action', 'formAction', 'poster', 'data']);
const OWN_CALL = /['"`]\/api\/|\b[A-Z_]+_ROUTE\b/;

// Browser code: every 'use client' file and every file those import as more than a type. The rest runs on the server.
function browserFiles(): string[] {
  const queue = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name) && /^\s*['"]use client['"]/.test(readFileSync(join(SRC, name), 'utf8')));
  const seen = new Set(queue);
  for (const name of queue) {
    for (const [, path] of readFileSync(join(SRC, name), 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?from\s+)?['"](\.[^'"]+)['"]/gm)) {
      const base = resolve(SRC, name, '..', path);
      const found = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(existsSync);
      assert.ok(found, `${name} imports ${path}`);
      const next = relative(SRC, found);
      if (!seen.has(next)) queue.push(next);
      seen.add(next);
    }
  }
  return queue;
}

function otherWays(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const report = (node: ts.Node) =>
    found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().slice(0, 80)}`);
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return; // `typeof fetch` as a type calls nothing
    if (ts.isIdentifier(node) && OTHER_WAYS.has(node.text)) report(node.parent);
    // The address of a private file is of use only to apiFetch: an <img> or a download link cannot send the session.
    if (ts.isIdentifier(node) && node.text === 'defaultFileHref' && !ts.isImportSpecifier(node.parent)
      && !ts.isFunctionDeclaration(node.parent) && !/^apiFetch\(/.test(node.parent.parent.getText())) report(node.parent);
    if (ts.isJsxAttribute(node) && ADDRESS_ATTRIBUTES.has(node.name.getText()) && OWN_CALL.test(node.initializer?.getText() ?? '')) report(node);
    // An address opened by the browser itself: window.open(...), location.assign(...), location.href = ...
    if (ts.isCallExpression(node) && /(^|\.)(open|assign|replace)$/.test(node.expression.getText()) && /window|location/.test(node.expression.getText())
      && node.arguments.some((argument) => OWN_CALL.test(argument.getText()))) report(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && /(^|\.)(location|href|src|action)$/.test(node.left.getText()) && OWN_CALL.test(node.right.getText())) report(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('no browser code calls the app any other way than apiFetch', () => {
  const files = browserFiles().filter((name) => !(name in ALLOWED));
  for (const known of ['components/thread/view.ts', 'lib/steps.ts', 'lib/setup.ts', 'components/more/model.ts', 'components/cards/PictureCard.tsx']) {
    assert.ok(files.includes(known), `${known} is browser code`);
  }
  assert.deepEqual(files.flatMap((name) => otherWays(name, readFileSync(join(SRC, name), 'utf8'))), []);
});

test('the check sees each other way', () => {
  for (const bad of [
    "fetch('/api/x')", 'const call = fetchImpl ?? fetch', 'function f(call: typeof fetch = fetch) {}', "window.fetch('/api/x')",
    "new EventSource('/api/x')", "navigator.sendBeacon('/api/x')", 'new XMLHttpRequest()', "window.open('/api/x')", 'location.href = `/api/x`',
    '<img src="/api/files/x" />', '<a download href={`/api/files/${x}`} />', '<form action={CHATS_ROUTE} />', '<img src={defaultFileHref(x)} />',
    'const href = defaultFileHref(x)', 'const hrefFor = fileHref ?? defaultFileHref',
  ]) {
    assert.equal(otherWays('bad.tsx', bad).length > 0, true, bad);
  }
  assert.deepEqual(otherWays('good.tsx', "function f(call: typeof fetch = apiFetch) { return call(CHATS_ROUTE); } <a href='/c/new' />"), []);
});

test('inside the frame every screen call carries the session header and no cookie', async () => {
  const calls: Record<string, () => Promise<unknown>> = {
    chat: () => buildFetchTransport().load('chat-1'),
    steps: () => fetchChatEvents({ chat_id: 'chat-1' }),
    changes: () => fetchChanges('chat-1'),
    ads: () => loadAds(),
    'ad picker': () => defaultLoadAds(),
    brain: () => fetchBrainSnapshot(),
    library: () => fetchLibrary(),
    connections: () => fetchConnectionReport(),
    'Convert & Flow window': () => makeCafSignInTransport().start(),
    settings: () => fetchSetupAndPrefs(),
    'settings saved': () => saveScreenPrefs({ look: 'dark' }),
    'who looked': () => fetchWhoLooked(),
    question: () => defaultLoadQuestion({ chat_id: 'chat-1', question_id: 'question-1' }),
    answer: () => defaultSendAnswer({ chat_id: 'chat-1', question_id: 'question-1', answer: { text: 'Yes' } as never }),
    lists: () => fetchSignedInCompanyId(),
    preview: () => loadPreviewHtml({ campaign: 'run-a', page: 'solo:A', revision: 1 }),
  };
  const real = globalThis.fetch;
  setMemorySession({ token: 'frame-token' });
  try {
    for (const [name, call] of Object.entries(calls)) {
      const sent: RequestInit[] = [];
      globalThis.fetch = (async (_input: unknown, init: RequestInit) => {
        sent.push(init);
        return new Response('{"ok":false}', { status: 401 });
      }) as typeof fetch;
      await call().catch(() => undefined);
      assert.equal(sent.length, 1, name);
      const headers = new Headers(sent[0].headers);
      assert.deepEqual(
        [headers.get('x-ufa-session'), headers.get('x-fs-frame'), sent[0].credentials], ['frame-token', '1', 'omit'], name,
      );
    }
  } finally {
    globalThis.fetch = real;
    setMemorySession(null);
  }
});
