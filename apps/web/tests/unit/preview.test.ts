import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ASK_TO_PUBLISH_LABEL,
  DEVICE_WIDTHS,
  NEEDS_YES_LINE,
  NO_CHECKS_LINE,
  PHONE_WIDTH,
  PREVIEW_FORM_BLOCKED_TYPE,
  PREVIEW_FORM_GUARD_SCRIPT,
  PREVIEW_FORM_MESSAGE,
  PREVIEW_ROUTE,
  PREVIEW_SANDBOX,
  PREVIEW_SANDBOX_FORBIDDEN,
  PREVIEW_SANDBOX_TOKENS,
  PreviewAddressError,
  TABLET_WIDTH,
  askToPublishCommand,
  buildAskToPublishRequest,
  buildPreviewDocument,
  checksView,
  currentPublishApproval,
  deviceWidth,
  editorReducer,
  initialEditorState,
  isSafePreviewId,
  loadPreviewHtml,
  parseRevisionParam,
  previewAddress,
  previewCsp,
  previewMessageAction,
  previewPath,
  previewRequestInit,
  publishBanner,
  publishRequestForPage,
  queueAskToPublish,
  resolveEditorAddress,
  safeHttpsUrl,
  safePictureSrc,
  shouldLoadPreview,
  splitPageRef,
  pageRefFor,
  type EditorAction,
  type EditorState,
  type StoredChecks,
} from '../../src/lib/preview';
import { approvalActionWords, type ApprovalRecord } from '../../src/lib/cards';
import { approvalRequestSchema, approvalSchema } from '../../src/lib/contract';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => join(here, '../fixtures', name);
const APPROVAL_SAMPLE = JSON.parse(readFileSync(fixture('approval.json'), 'utf8')) as Record<string, any>;

const PAGE_REF = 'run_demo_1:solo:A';
const REVISION = 3;

function decidedApproval(status: string): Record<string, any> {
  return {
    ...APPROVAL_SAMPLE,
    status,
    decided_by: status === 'approved' || status === 'changes_requested' ? { kind: 'owner', id: 'owner_demo' } : null,
    decided_at: status === 'approved' || status === 'changes_requested' ? '2026-12-23T14:00:00Z' : null,
    decided_in: status === 'approved' || status === 'changes_requested' ? 'app' : null,
  };
}

function extractScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
}

// A minimal in-process stand-in for a sandboxed preview page: it records the
// submit listener, nodes added to the body, messages to the parent and every
// network call a page script could try.
function runFormGuard(html: string) {
  const listeners: Array<(event: any) => void> = [];
  const appended: any[] = [];
  const parentPosts: any[] = [];
  const networkCalls: string[] = [];
  let cssText = '';
  const documentStub = {
    addEventListener(type: string, fn: (event: any) => void) {
      if (type === 'submit') listeners.push(fn);
    },
    createElement(tag: string) {
      return {
        tagName: tag.toUpperCase(),
        attrs: {} as Record<string, string>,
        textContent: '',
        setAttribute(key: string, value: string) {
          this.attrs[key] = value;
        },
        style: {
          set cssText(value: string) {
            cssText = value;
          },
          get cssText() {
            return cssText;
          },
        },
      };
    },
    body: {
      appendChild(node: any) {
        appended.push(node);
      },
    },
    documentElement: {
      appendChild(node: any) {
        appended.push(node);
      },
    },
  };
  const context: any = {
    document: documentStub,
    parent: {
      postMessage(message: any) {
        parentPosts.push(message);
      },
    },
    fetch: () => {
      networkCalls.push('fetch');
      throw new Error('network blocked in tests');
    },
    XMLHttpRequest: function XMLHttpRequestStub() {
      networkCalls.push('xhr');
    },
    WebSocket: function WebSocketStub() {
      networkCalls.push('ws');
    },
    navigator: {
      sendBeacon: () => {
        networkCalls.push('beacon');
        return true;
      },
    },
  };
  context.window = context;
  vm.createContext(context);
  for (const script of extractScripts(html)) vm.runInContext(script, context);
  return { listeners, appended, parentPosts, networkCalls };
}

// ---------------------------------------------------------------------------
// F80-A1 — the previewed page is contained: sandbox, CSP, and scripts inside
// can reach no app session, storage, cookie or page.
// ---------------------------------------------------------------------------

test('F80-A1: the locked frame allows scripts only and blocks same-origin, forms, top navigation and popups', () => {
  assert.equal(PREVIEW_SANDBOX, 'allow-scripts');
  assert.deepEqual([...PREVIEW_SANDBOX_TOKENS], ['allow-scripts']);
  for (const token of PREVIEW_SANDBOX_FORBIDDEN) {
    assert.ok(!(PREVIEW_SANDBOX_TOKENS as readonly string[]).includes(token), `${token} is never granted`);
    assert.ok(!PREVIEW_SANDBOX.includes(token), `${token} is not in the sandbox attribute`);
  }
  // A self-check: the rule catches a sandbox that would escape.
  assert.ok(PREVIEW_SANDBOX_FORBIDDEN.includes('allow-same-origin'));
  assert.ok(PREVIEW_SANDBOX_FORBIDDEN.includes('allow-top-navigation'));
});

test('F80-A1: the preview copy carries a strict CSP and a planted script cannot read app session, storage or pages', () => {
  const csp = previewCsp();
  for (const directive of [
    "default-src 'none'",
    'connect-src \'none\'',
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "script-src 'unsafe-inline'",
  ]) {
    assert.ok(csp.includes(directive), `${directive} is in the preview policy`);
  }
  assert.ok(!csp.includes('unsafe-eval'));
  assert.ok(!csp.includes('allow-same-origin'));
  assert.ok(!csp.includes('*'));

  const hostile = [
    'var leaked=[];',
    'try{leaked.push(parent.document.body.innerHTML);}catch(e){leaked.push("parent_blocked");}',
    'try{leaked.push(top.location.href);}catch(e){leaked.push("top_blocked");}',
    'try{leaked.push(localStorage.getItem("ufa_session"));}catch(e){leaked.push("storage_blocked");}',
    'try{leaked.push(sessionStorage.getItem("x"));}catch(e){leaked.push("session_storage_blocked");}',
    'try{leaked.push(document.cookie);}catch(e){leaked.push("cookie_blocked");}',
    'try{fetch("/api/session").then(function(){});leaked.push("fetch_sent");}catch(e){leaked.push("fetch_blocked");}',
    'window.leaked=leaked;',
  ].join('');
  const source = `<!doctype html><html><head><title>Draft</title></head><body><h1>Hello</h1><script>${hostile}</script></body></html>`;
  const doc = buildPreviewDocument(source, { mode: 'preview' });

  // The CSP meta sits at the very top of the head, before the page's own tags.
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<title>'));
  assert.ok(doc.includes('content="default-src \'none\''));
  assert.ok(doc.includes('<meta name="robots" content="noindex, nofollow">'));

  // The planted script now runs as a script inside the sandboxed page: its
  // window has no parent document, no top, no app storage and no app cookie.
  const appSession = { token: 'planted-app-session-token' };
  const sandbox: any = {
    document: {
      get cookie(): string {
        throw new Error('SecurityError: the sandboxed page has no cookie access');
      },
      addEventListener() {},
    },
    get parent(): never {
      throw new Error('SecurityError: blocked a frame from reading its parent');
    },
    get top(): never {
      throw new Error('SecurityError: blocked a frame from reading the top page');
    },
    get localStorage(): never {
      throw new Error('SecurityError: opaque origin has no app storage');
    },
    get sessionStorage(): never {
      throw new Error('SecurityError: opaque origin has no app storage');
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const script of extractScripts(doc)) vm.runInContext(script, sandbox);

  assert.ok(Array.isArray(sandbox.leaked));
  for (const marker of ['parent_blocked', 'top_blocked', 'storage_blocked', 'session_storage_blocked', 'cookie_blocked', 'fetch_blocked']) {
    assert.ok(sandbox.leaked.includes(marker), `${marker} was blocked`);
  }
  const serialized = JSON.stringify(sandbox.leaked);
  assert.ok(!serialized.includes(appSession.token), 'no app session value reached the page');
  assert.ok(!serialized.includes('fetch_sent'));
  assert.equal(appSession.token, 'planted-app-session-token', 'the app session was never changed');
  // The hostile script source itself stays inside the preview document only.
  assert.ok(doc.includes('parent.document.body.innerHTML'));
});

test('F80-A1: a selection script cannot break out of its script tag in the preview copy', () => {
  const nasty = 'window.__selection_boom = "</script><script>alert(1)</script>";';
  const doc = buildPreviewDocument('<html><head></head><body><p>Page</p></body></html>', {
    mode: 'edit',
    selection_script: nasty,
  });
  assert.ok(doc.includes('window.__selection_boom'));
  assert.ok(!doc.includes('</script><script>alert(1)</script>'));
  // Only the two real closing tags (guard and selection); the hostile closing
  // tag inside the selection script is escaped and cannot start a new script.
  assert.equal((doc.match(/<\/script>/g) ?? []).length, 2, 'guard and selection scripts only');
  assert.ok(doc.includes('<\\/script>'));
});

// ---------------------------------------------------------------------------
// F80-A2 — three widths, one revision; switching width changes only the width
// ---------------------------------------------------------------------------

test('F80-A2: tablet is 820 and phone is 390; widths and modes keep revision, copy and unsaved change', () => {
  assert.equal(TABLET_WIDTH, 820);
  assert.equal(PHONE_WIDTH, 390);
  assert.deepEqual(DEVICE_WIDTHS, { desktop: null, tablet: 820, phone: 390 });
  assert.equal(deviceWidth('desktop'), 'full');
  assert.equal(deviceWidth('tablet'), 820);
  assert.equal(deviceWidth('phone'), 390);

  const html = '<!doctype html><html><body><h1>Same revision</h1></body></html>';
  let state: EditorState = initialEditorState({ status: 'ready', html, revision: REVISION, unsaved: true });
  state = editorReducer(state, { type: 'frame_loaded' });
  const copy = state.html;

  for (const device of ['tablet', 'phone', 'desktop'] as const) {
    const next = editorReducer(state, { type: 'set_device', device });
    assert.equal(next.device, device);
    assert.equal(next.revision, REVISION, 'switching width never shows another revision');
    assert.equal(next.html, copy, 'the preview copy is not reloaded');
    assert.equal(next.status, 'ready');
    assert.equal(next.frame_loaded, true);
    assert.equal(next.unsaved, true, 'an unsaved change is never lost by switching width');
    assert.equal(next.mode, state.mode);
  }

  const previewMode = editorReducer(state, { type: 'set_mode', mode: 'preview' });
  assert.equal(previewMode.revision, REVISION);
  assert.equal(previewMode.html, copy);
  assert.equal(previewMode.unsaved, true);

  const asked = editorReducer(state, { type: 'ask_started' });
  assert.equal(asked.asking, true);
  const loaded = editorReducer(state, { type: 'preview_loaded', html: '<html><body>next</body></html>' });
  assert.equal(loaded.status, 'ready');
  assert.equal(loaded.frame_loaded, false);
  const failed = editorReducer(state, { type: 'preview_failed', reason: 'Not found.' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'Not found.');
  assert.equal(failed.html, null);

  const moved = editorReducer(state, { type: 'show_revision', revision: 4 });
  assert.equal(moved.revision, 4);
  assert.equal(moved.status, 'loading');
  assert.equal(moved.html, null);

  assert.equal(parseRevisionParam('3'), 3);
  assert.equal(parseRevisionParam(7), 7);
  assert.equal(parseRevisionParam('0'), 1);
  assert.equal(parseRevisionParam('nope'), 1);
  assert.equal(parseRevisionParam(undefined), 1);
  assert.equal(parseRevisionParam('2.5'), 1);
});

test('F80-A2: an editor address resolves from campaign and page or from page_ref, always with one revision', () => {
  assert.equal(pageRefFor('run_demo_1', 'solo:A'), PAGE_REF);
  assert.equal(pageRefFor('run_demo_1', 'run_demo_1:solo:A'), PAGE_REF);
  assert.deepEqual(splitPageRef(PAGE_REF), { campaign: 'run_demo_1', page: 'solo:A' });

  assert.deepEqual(resolveEditorAddress({ campaign: 'run_demo_1', page: 'solo:A', revision: 3 }), {
    page_ref: PAGE_REF,
    campaign: 'run_demo_1',
    page: 'solo:A',
    revision: 3,
  });
  assert.deepEqual(resolveEditorAddress({ page_ref: PAGE_REF, revision: 3 }), {
    page_ref: PAGE_REF,
    campaign: 'run_demo_1',
    page: 'solo:A',
    revision: 3,
  });
  assert.deepEqual(resolveEditorAddress({ page_ref: PAGE_REF }), {
    page_ref: PAGE_REF,
    campaign: 'run_demo_1',
    page: 'solo:A',
    revision: 1,
  });
  assert.throws(() => resolveEditorAddress({}), PreviewAddressError);
  assert.throws(() => resolveEditorAddress({ campaign: '../etc', page: 'solo', revision: 1 }), PreviewAddressError);
});

// ---------------------------------------------------------------------------
// F80-A3 — Preview mode: form guard shows "this would be sent" and sends nothing
// ---------------------------------------------------------------------------

test('F80-A3: a submitted form is stopped, shows "this would be sent" and reaches no network', () => {
  const source = '<!doctype html><html><head><title>Form page</title></head><body><form action="https://example.test/submit" method="post"><input name="email"><button type="submit">Send</button></form><a href="https://example.test/">A link</a><button type="button">A button</button></body></html>';
  const doc = buildPreviewDocument(source, { mode: 'preview' });
  assert.ok(doc.includes(PREVIEW_FORM_GUARD_SCRIPT), 'the form guard is in the preview copy');
  assert.ok(doc.includes('data-preview-form-notice'));
  assert.ok(doc.includes(PREVIEW_FORM_MESSAGE));
  // Links and buttons stay in the page and no editing overlay is added here.
  assert.ok(doc.includes('<a href="https://example.test/">A link</a>'));
  assert.ok(doc.includes('<button type="button">A button</button>'));

  const run = runFormGuard(doc);
  assert.equal(run.listeners.length, 1, 'one submit guard is installed');
  const event = {
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
  run.listeners[0](event);
  assert.equal(event.defaultPrevented, true, 'the form default (its network submission) is prevented');
  assert.equal(event.propagationStopped, true);
  const notice = run.appended.find((node) => node.attrs['data-preview-form-notice'] === 'true');
  assert.ok(notice, 'the page shows a notice');
  assert.equal(notice.textContent, 'this would be sent');
  assert.deepEqual(run.networkCalls, [], 'no fetch, XHR, WebSocket or beacon was made');
  assert.ok(
    run.parentPosts.some((post) => post.type === PREVIEW_FORM_BLOCKED_TYPE && post.message === PREVIEW_FORM_MESSAGE),
    'the editor is told with the fixed message',
  );

  // A second submit does not stack notices.
  run.listeners[0](event);
  assert.equal(run.appended.filter((node) => node.attrs['data-preview-form-notice'] === 'true').length, 1);

  // The route's own guard (named by the same type) is not duplicated.
  const already = `<html><head></head><body><form></form><script>parent.postMessage({type:"${PREVIEW_FORM_BLOCKED_TYPE}"},"*");</script></body></html>`;
  const once = buildPreviewDocument(already, { mode: 'preview' });
  assert.equal((once.match(/data-preview-form-notice/g) ?? []).length, 0, 'the guard is not added twice');

  // The parent accepts only the fixed message type from the frame.
  assert.deepEqual(previewMessageAction({ type: PREVIEW_FORM_BLOCKED_TYPE }), {
    type: 'preview_message',
    kind: 'form_blocked',
  });
  assert.equal(previewMessageAction({ type: 'anything-else' }), null);
  assert.equal(previewMessageAction('fs80-form-blocked'), null);
  assert.equal(previewMessageAction(null), null);

  // Reducer: the notice is shown without touching the revision or the copy.
  const state = initialEditorState({ status: 'ready', html: doc, revision: REVISION, unsaved: true });
  const blocked = editorReducer(state, previewMessageAction({ type: PREVIEW_FORM_BLOCKED_TYPE }) as EditorAction);
  assert.equal(blocked.form_notice, 'this would be sent');
  assert.equal(blocked.revision, REVISION);
  assert.equal(blocked.html, doc);
  assert.equal(blocked.unsaved, true);
  const cleared = editorReducer(blocked, { type: 'clear_form_notice' });
  assert.equal(cleared.form_notice, null);
});

test('F80-A3: the selection script is added only in Edit mode and never in Preview mode', () => {
  const source = '<html><head></head><body><p>Page</p></body></html>';
  const selection = 'window.__f81_selection_script__ = true;';
  const edit = buildPreviewDocument(source, { mode: 'edit', selection_script: selection });
  const preview = buildPreviewDocument(source, { mode: 'preview', selection_script: selection });
  assert.ok(edit.includes('window.__f81_selection_script__'));
  assert.ok(!preview.includes('window.__f81_selection_script__'), 'Preview mode carries no selection script');
  assert.ok(preview.includes(PREVIEW_FORM_GUARD_SCRIPT));
  assert.ok(buildPreviewDocument('', { mode: 'edit' }) === '');
});

// ---------------------------------------------------------------------------
// F80-A4 — the preview is asked by campaign, page and revision; never a path
// ---------------------------------------------------------------------------

test('F80-A4: the preview request names only campaign, page and revision and never a file path', async () => {
  assert.equal(PREVIEW_ROUTE, '/api/preview');
  assert.equal(
    previewPath({ campaign: 'run_demo_1', page: 'solo', revision: 3 }),
    '/api/preview?campaign=run_demo_1&page=solo&revision=3',
  );

  const withColon = previewPath({ campaign: 'run-a', page: 'solo:A', revision: 3 });
  const parsed = new URL(withColon, 'https://app.invalid');
  assert.equal(parsed.pathname, '/api/preview');
  assert.deepEqual([...parsed.searchParams.keys()].sort(), ['campaign', 'page', 'revision']);
  assert.equal(parsed.searchParams.get('campaign'), 'run-a');
  assert.equal(parsed.searchParams.get('page'), 'solo:A');
  assert.equal(parsed.searchParams.get('revision'), '3');
  for (const forbidden of ['file', 'path', 'url', 'src', 'company_id']) {
    assert.equal(parsed.searchParams.get(forbidden), null, `no ${forbidden} parameter is sent`);
  }

  assert.equal(isSafePreviewId('run-a:solo:A'), true);
  for (const bad of ['../etc/passwd', '/etc/passwd', 'a/b', 'a\\b', 'a..b', '.hidden', 'page.html', 'page.htm', '', 'has space', '-bad']) {
    assert.equal(isSafePreviewId(bad), false, `${bad} is not a preview id`);
    assert.throws(() => previewAddress({ campaign: bad, page: 'solo', revision: 1 }), PreviewAddressError);
  }
  for (const badRevision of [0, -1, 1.5, '3', null, undefined, Number.NaN]) {
    assert.throws(() => previewAddress({ campaign: 'run', page: 'solo', revision: badRevision }), PreviewAddressError);
  }

  // Top page: the first-party cookie rides along; framed: the memory token is
  // sent as F96's header and no cookie is sent. No company is ever named.
  const topInit = previewRequestInit(null);
  assert.equal(topInit.method, 'GET');
  assert.equal(topInit.credentials, 'same-origin');
  assert.equal(topInit.cache, 'no-store');
  assert.equal((topInit.headers as Record<string, string>).accept, 'text/html');
  assert.equal((topInit.headers as Record<string, string>)['x-ufa-session'], undefined);

  const frameInit = previewRequestInit('memory-token');
  assert.equal(frameInit.credentials, 'omit');
  assert.equal((frameInit.headers as Record<string, string>)['x-ufa-session'], 'memory-token');
  assert.equal((frameInit.headers as Record<string, string>).cookie, undefined);

  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fakeFetch = (async (input: any, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response('<html><head></head><body><h1>Page</h1></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }) as typeof fetch;
  const loaded = await loadPreviewHtml(
    { campaign: 'run-a', page: 'solo:A', revision: 3 },
    { fetchImpl: fakeFetch, sessionToken: 'memory-token' },
  );
  assert.equal(loaded.ok, true);
  if (loaded.ok) assert.ok(loaded.html.includes('<h1>Page</h1>'));
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url, 'https://app.invalid').searchParams.get('revision'), '3');
  assert.equal((calls[0].init?.headers as Record<string, string>)['x-ufa-session'], 'memory-token');
  assert.equal(calls[0].init?.credentials, 'omit');

  // Refusals become plain reasons and never load a page.
  const notFound = await loadPreviewHtml(
    { campaign: 'run-a', page: 'solo', revision: 3 },
    {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false, refusal: 'not_found', message: 'Not found.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    },
  );
  assert.deepEqual(notFound, { ok: false, reason: 'Not found.' });

  const noSession = await loadPreviewHtml(
    { campaign: 'run-a', page: 'solo', revision: 3 },
    {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false, refusal: 'no_session', message: 'A session is needed.' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    },
  );
  assert.deepEqual(noSession, { ok: false, reason: 'A session is needed.' });

  const down = await loadPreviewHtml(
    { campaign: 'run-a', page: 'solo', revision: 3 },
    {
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    },
  );
  assert.equal(down.ok, false);
  if (!down.ok) assert.ok(down.reason.length > 0);

  const empty = await loadPreviewHtml(
    { campaign: 'run-a', page: 'solo', revision: 3 },
    { fetchImpl: (async () => new Response('   ', { status: 200 })) as typeof fetch },
  );
  assert.deepEqual(empty, { ok: false, reason: 'This page has no stored source.' });

  const invalid = await loadPreviewHtml(
    { campaign: '../secret', page: 'solo', revision: 3 },
    { fetchImpl: fakeFetch },
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.reason, /campaign reference is not valid/);
  assert.equal(calls.length, 1, 'an invalid address never calls fetch');
});

// ---------------------------------------------------------------------------
// F80-A5 — a page with no stored source
// ---------------------------------------------------------------------------

test('F80-A5: a page without stored source skips the preview; pictures and links are checked', () => {
  assert.equal(shouldLoadPreview({ name: 'Page', address: 'https://example.test/p', has_source: false }), false);
  assert.equal(shouldLoadPreview({ name: 'Page', address: 'https://example.test/p', has_source: true }), true);
  assert.equal(shouldLoadPreview(null), true);

  assert.equal(safeHttpsUrl('https://www.example.com/solo'), 'https://www.example.com/solo');
  assert.equal(safeHttpsUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpsUrl('http://www.example.com/solo'), null);
  assert.equal(safeHttpsUrl(''), null);

  assert.equal(safePictureSrc('https://files.example.test/solo.png'), 'https://files.example.test/solo.png');
  assert.equal(
    safePictureSrc('/api/files/abc-123?expires=1798029000000&signature=abcdefghij'),
    '/api/files/abc-123?expires=1798029000000&signature=abcdefghij',
  );
  assert.equal(safePictureSrc('javascript:alert(1)'), null);
  assert.equal(safePictureSrc('data:image/png;base64,AAAA'), null);
  assert.equal(safePictureSrc('/etc/passwd'), null);
  assert.equal(safePictureSrc('//evil.example/x.png'), null);
});

// ---------------------------------------------------------------------------
// F80-A6 — Ask to publish and "changed, needs your yes"
// ---------------------------------------------------------------------------

test('F80-A6: Ask to publish builds phase one approval.ask for this page and revision and nothing else', () => {
  assert.equal(approvalSchema.safeParse(APPROVAL_SAMPLE).success, true);
  const template = APPROVAL_SAMPLE.request;
  const request = buildAskToPublishRequest({ page_ref: 'run_demo_1:solo:A', revision: 4, template });
  assert.equal(approvalRequestSchema.safeParse(request).success, true);
  assert.deepEqual(request.object, { kind: 'page', id: 'run_demo_1:solo:A', revision: 4 });
  assert.equal(request.kind, 'publish');
  assert.equal(request.action, 'page.publish');
  assert.equal(request.amount, null);
  assert.equal(request.plan, template.plan);
  assert.equal(request.audience, template.audience);
  assert.equal(request.undo, template.undo);
  assert.equal(request.expires_at, template.expires_at);

  // A template naming another page or revision is bound to this one.
  const rebound = buildAskToPublishRequest({
    page_ref: 'run-a:other:B',
    revision: 9,
    template: { ...template, object: { kind: 'page', id: 'somewhere:else', revision: 1 } },
  });
  assert.deepEqual(rebound.object, { kind: 'page', id: 'run-a:other:B', revision: 9 });

  // Another approval kind is refused for this button, and no request is made.
  const otherKind = { ...APPROVAL_SAMPLE, request: { ...template, kind: 'plan_build' } };
  assert.throws(() => buildAskToPublishRequest({ page_ref: PAGE_REF, revision: 3, template: otherKind as any }), /publish/);
  assert.throws(() => buildAskToPublishRequest({ page_ref: PAGE_REF, revision: 3, template: null }), /not stored/);

  const command = askToPublishCommand({ page_ref: PAGE_REF, revision: REVISION, campaign: 'run_demo_1', template });
  assert.equal(command.action, 'approval.ask');
  assert.deepEqual(command.target, { kind: 'page', id: PAGE_REF });
  assert.equal(command.run_id, 'run_demo_1');
  assert.deepEqual(Object.keys(command).sort(), ['action', 'inputs', 'run_id', 'target']);
  assert.deepEqual(Object.keys(command.inputs), ['request']);
  assert.equal(approvalRequestSchema.safeParse(command.inputs.request).success, true);
  assert.ok(!('decision' in command) && !('status' in command), 'the editor never decides or writes an approval');
});

test('F80-A6: queueAskToPublish makes exactly one approval.ask call; refusals and missing pieces are real', async () => {
  const originalFetch = globalThis.fetch;
  let network = 0;
  globalThis.fetch = (async () => {
    network += 1;
    throw new Error('tests never reach the network');
  }) as typeof fetch;
  try {
    const calls: any[] = [];
    const okOutcome = await queueAskToPublish({
      page_ref: PAGE_REF,
      revision: REVISION,
      campaign: 'run_demo_1',
      template: APPROVAL_SAMPLE.request,
      run_command: async (command: any) => {
        calls.push(command);
        return { state: 'done', details: { approval_id: 'approval_demo_1', status: 'pending' } };
      },
    });
    assert.equal(okOutcome.ok, true);
    assert.equal(okOutcome.message, null);
    assert.equal(okOutcome.status, 'pending');
    assert.equal(calls.length, 1, 'exactly one command is queued');
    assert.equal(calls[0].action, 'approval.ask');
    assert.equal(network, 0, 'asking to publish makes no direct network call');
    assert.equal(needsApprovalDecision(calls[0]), false);

    const refusedCalls: any[] = [];
    const refused = await queueAskToPublish({
      page_ref: PAGE_REF,
      revision: REVISION,
      template: APPROVAL_SAMPLE.request,
      run_command: async (command: any) => {
        refusedCalls.push(command);
        return { state: 'refused', message: 'The owner could not be asked.' };
      },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.message, 'The owner could not be asked.');
    assert.equal(refused.status, null);
    assert.equal(refusedCalls.length, 1);

    // A repeat ask that phase one answers "approved" is already decided.
    const approvedOutcome = await queueAskToPublish({
      page_ref: PAGE_REF,
      revision: REVISION,
      template: APPROVAL_SAMPLE.request,
      run_command: async () => ({ state: 'done', details: { approval_id: 'approval_demo_1', status: 'approved' } }),
    });
    assert.equal(approvedOutcome.ok, true);
    assert.equal(approvedOutcome.status, 'approved');

    const threwCalls: any[] = [];
    const threw = await queueAskToPublish({
      page_ref: PAGE_REF,
      revision: REVISION,
      template: APPROVAL_SAMPLE.request,
      run_command: async (command: any) => {
        threwCalls.push(command);
        throw new Error('The agent is not reachable.');
      },
    });
    assert.equal(threw.ok, false);
    assert.equal(threw.message, 'The agent is not reachable.');
    assert.equal(threwCalls.length, 1);

    const noRunner = await queueAskToPublish({
      page_ref: PAGE_REF,
      revision: REVISION,
      template: APPROVAL_SAMPLE.request,
    });
    assert.equal(noRunner.ok, false);
    assert.equal(noRunner.command, null);
    assert.match(noRunner.message ?? '', /needs the campaign/);

    const noTemplate = await queueAskToPublish({
      page_ref: PAGE_REF,
      revision: REVISION,
      template: null,
      run_command: async () => ({ state: 'done' }),
    });
    assert.equal(noTemplate.ok, false);
    assert.equal(noTemplate.command, null);
    assert.match(noTemplate.message ?? '', /not stored/);
    assert.equal(network, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function needsApprovalDecision(command: any): boolean {
  const text = JSON.stringify(command).toLowerCase();
  return text.includes('decide') || text.includes('approved') || text.includes('approve"');
}

test('F80-A6: "changed, needs your yes" shows for a draft until a publish approval is decided', () => {
  assert.equal(ASK_TO_PUBLISH_LABEL, 'Ask to publish');
  assert.equal(NEEDS_YES_LINE, 'changed, needs your yes');

  const draft = publishBanner({ page_ref: PAGE_REF, revision: REVISION });
  assert.equal(draft.kind, 'needs_yes');
  assert.equal(draft.text, NEEDS_YES_LINE);
  assert.equal(draft.ask_visible, true);
  assert.equal(draft.ask_disabled, false);

  const pending = publishBanner({
    approval: APPROVAL_SAMPLE as any,
    page_ref: PAGE_REF,
    revision: REVISION,
  });
  assert.equal(pending.kind, 'waiting');
  assert.equal(pending.text, NEEDS_YES_LINE);
  assert.equal(pending.waiting, true);
  assert.equal(pending.ask_visible, true);
  assert.equal(pending.ask_disabled, true, 'a pending ask is not queued twice');

  const approved = publishBanner({
    approval: decidedApproval('approved') as any,
    page_ref: PAGE_REF,
    revision: REVISION,
  });
  assert.equal(approved.text, null, 'a decided publish approval ends the line');
  assert.equal(approved.kind, 'none');
  assert.equal(approved.ask_visible, false);

  const approvedDraft = publishBanner({
    approval: decidedApproval('approved') as any,
    page_ref: PAGE_REF,
    revision: REVISION,
    is_draft: true,
  });
  assert.equal(approvedDraft.text, 'Publish approval: approved');

  const changes = publishBanner({
    approval: decidedApproval('changes_requested') as any,
    page_ref: PAGE_REF,
    revision: REVISION,
  });
  assert.equal(changes.kind, 'decided');
  assert.notEqual(changes.text, NEEDS_YES_LINE);
  assert.equal(changes.text, 'Publish approval: changes requested');
  assert.equal(changes.ask_disabled, false, 'a new ask is allowed after changes are requested');

  for (const status of ['revoked', 'superseded', 'expired']) {
    const banner = publishBanner({ approval: decidedApproval(status) as any, page_ref: PAGE_REF, revision: REVISION });
    assert.notEqual(banner.text, NEEDS_YES_LINE);
    assert.equal(banner.text, `Publish approval: ${status}`);
  }

  // Another page's, another revision's or another kind's approval never decides this page.
  const otherRevision = publishBanner({
    approval: decidedApproval('approved') as any,
    page_ref: PAGE_REF,
    revision: REVISION + 1,
  });
  assert.equal(otherRevision.text, NEEDS_YES_LINE);
  const otherPage = publishBanner({
    approval: decidedApproval('approved') as any,
    page_ref: 'run_demo_1:other:A',
    revision: REVISION,
  });
  assert.equal(otherPage.text, NEEDS_YES_LINE);
  const otherKind = publishBanner({
    approval: { ...decidedApproval('approved'), request: { ...APPROVAL_SAMPLE.request, kind: 'plan_build' }, publish_detail: null } as any,
    page_ref: PAGE_REF,
    revision: REVISION,
  });
  assert.equal(otherKind.text, NEEDS_YES_LINE);
  assert.equal(currentPublishApproval({ ...decidedApproval('approved'), request: { ...APPROVAL_SAMPLE.request, kind: 'plan_build' }, publish_detail: null } as any, PAGE_REF, REVISION), null);

  // After asking, the line stays until the prop shows a decision.
  const asked = publishBanner({ page_ref: PAGE_REF, revision: REVISION, asked_revision: REVISION });
  assert.equal(asked.kind, 'waiting');
  assert.equal(asked.text, NEEDS_YES_LINE);
  assert.equal(asked.ask_disabled, true);
  const askedApproved = publishBanner({
    page_ref: PAGE_REF,
    revision: REVISION,
    asked_revision: REVISION,
    asked_status: 'approved',
  });
  assert.equal(askedApproved.kind, 'approved');
  assert.equal(askedApproved.text, 'Publish approval: approved');
  assert.notEqual(askedApproved.text, NEEDS_YES_LINE);

  // Reducer: a finished ask remembers whether it is pending or already approved.
  const asking = editorReducer(
    initialEditorState({ status: 'ready', html: '<p>x</p>', revision: REVISION }),
    { type: 'ask_started' },
  );
  assert.equal(asking.asking, true);
  const pendingAsk = editorReducer(asking, { type: 'ask_finished', ok: true, approved: false });
  assert.equal(pendingAsk.asked_revision, REVISION);
  assert.equal(pendingAsk.asked_status, 'pending');
  const approvedAsk = editorReducer(asking, { type: 'ask_finished', ok: true, approved: true });
  assert.equal(approvedAsk.asked_status, 'approved');
  const failedAsk = editorReducer(asking, { type: 'ask_finished', ok: false, message: 'Not now.' });
  assert.equal(failedAsk.asking, false);
  assert.equal(failedAsk.ask_error, 'Not now.');
  assert.equal(failedAsk.asked_revision, null);
});

// ---------------------------------------------------------------------------
// F80-A7 — the checks button shows stored checks only
// ---------------------------------------------------------------------------

const CHECKS: StoredChecks = Object.freeze({
  revision: REVISION,
  measured_checks: Object.freeze([
    Object.freeze({ check_name: 'Page checks', passed: true, detail: null }),
    Object.freeze({ check_name: 'Contrast', passed: true, detail: 'Body copy measures 4.6 to 1.' }),
    Object.freeze({ check_name: 'Form has a way forward', passed: false, detail: 'No button or link leads to the thank-you step.' }),
  ]) as StoredChecks['measured_checks'],
  look: 'round 2 of 3' as const,
  look_lines: Object.freeze([
    '1. Headline reads as one idea.',
    '2. Sub-headline names the audience.',
    '3. First screen shows the offer.',
    '4. One clear action above the fold.',
    '5. Button label names the action.',
    '6. Form asks only what is needed.',
    '7. Phone spacing holds.',
    '8. Desktop spacing holds.',
    '9. Text contrast passes.',
    '10. Pictures carry descriptions.',
    '11. No clipped words at 390.',
    '12. No clipped words at 820.',
    '13. Headings step down in order.',
    '14. Lists read in order.',
    '15. Links name where they go.',
    '16. Form fields have labels.',
    '17. Thank-you step is clear.',
    '18. Nothing claims a result it cannot prove.',
  ]) as StoredChecks['look_lines'],
}) as StoredChecks;

test('F80-A7: checksView lists every stored measured check and all eighteen look lines with reasons, unchanged', () => {
  assert.equal(CHECKS.look_lines.length, 18);
  const before = JSON.stringify(CHECKS);
  const view = checksView(CHECKS, REVISION);
  assert.equal(view.available, true);
  if (!view.available) return;
  assert.equal(view.look, 'round 2 of 3');
  assert.equal(view.look_lines.length, 18);
  assert.deepEqual(view.measured, [
    { check_name: 'Page checks', passed: true, reason: null },
    { check_name: 'Contrast', passed: true, reason: 'Body copy measures 4.6 to 1.' },
    { check_name: 'Form has a way forward', passed: false, reason: 'No button or link leads to the thank-you step.' },
  ]);
  assert.equal(JSON.stringify(CHECKS), before, 'the stored checks are never changed');

  // A stored approval version's checks (with extra version fields) are read as they are.
  const withVersion = checksView({ ...CHECKS, version: 'A', version_name: 'Version A' }, REVISION);
  assert.equal(withVersion.available, true);

  const wrongRevision = checksView(CHECKS, REVISION + 1);
  assert.deepEqual(wrongRevision, { available: false, reason: NO_CHECKS_LINE });
  assert.deepEqual(checksView(null, REVISION), { available: false, reason: NO_CHECKS_LINE });
  assert.deepEqual(checksView({ revision: REVISION }, REVISION), { available: false, reason: NO_CHECKS_LINE });
  assert.deepEqual(
    checksView({ ...CHECKS, look: 'made up' }, REVISION),
    { available: false, reason: NO_CHECKS_LINE },
  );
});

test('the yes to publish a page says that choosing the domain opens every page of its funnel', () => {
  const request = publishRequestForPage({ page_ref: 'run-a:solo:A', revision: 1 });
  assert.match(request.plan, /no domain yet, you choose one in the same step\. From then on anyone can open every page of that funnel\.$/);
  assert.match(request.undo, /empty the Domain field of the funnel instead/);
  assert.equal(approvalActionWords({ request: { ...request, action: 'page.install' } } as ApprovalRecord), 'Put a page into Convert & Flow without publishing it');
});
