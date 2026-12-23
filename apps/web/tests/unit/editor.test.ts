import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ASK_PUBLISH_LABEL,
  CHANGED_NEEDS_YES,
  CONVERT_FLOW_ACTION,
  FORM_NOTICE,
  OPENING_LABEL,
  editorReducer,
  initialEditorState,
  type EditorPage,
} from '../../src/lib/preview';
import { EditorFrame, EDITOR_CSS, type EditorFrameProps } from '../../src/components/editor/EditorFrame';
import EditorRoutePage from '../../src/app/p/[campaign]/[page]/page';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const editorFile = join(webRoot, 'src/components/editor/EditorFrame.tsx');
const previewFile = join(webRoot, 'src/lib/preview.ts');

const STORED: EditorPage = {
  kind: 'stored',
  campaign_id: 'run_demo_1',
  page_id: 'page_demo_1',
  revision: 3,
};

function renderEditor(props: Partial<EditorFrameProps> = {}): string {
  return renderToStaticMarkup(
    createElement(EditorFrame, { page: STORED, title: 'Parents page', ...props }),
  );
}

function iframeSrc(html: string): string {
  const match = html.match(/<iframe[^>]*\ssrc="([^"]+)"/);
  assert.ok(match, 'the frame has a src');
  return match[1].replace(/&amp;/g, '&');
}

// ---------------------------------------------------------------------------
// F80-A1 — the frame is locked: sandboxed src, never the stored HTML inline.
// ---------------------------------------------------------------------------

test('F80-A1: the page loads by preview-route src in a locked frame, never inline', () => {
  const html = renderEditor();
  assert.ok(html.includes('sandbox="allow-scripts"'));
  assert.ok(!html.includes('allow-same-origin'), 'no same-origin token: session and storage stay unreadable');
  assert.ok(!html.includes('allow-top-navigation'));
  assert.ok(!html.includes('allow-popups'));
  assert.ok(!html.includes('srcdoc'), 'the stored HTML is never placed in this origin');
  assert.ok(html.includes('referrerpolicy="no-referrer"') || html.includes('referrerPolicy="no-referrer"'));

  const src = iframeSrc(html);
  assert.ok(src.startsWith('/api/preview?campaign=run_demo_1'), `src is the preview route: ${src}`);
  assert.ok(src.includes('page=page_demo_1') && src.includes('revision=3'));
  assert.ok(!/\.html?\b/.test(src), 'no file path in the src');

  // Self-checks on the sources: no inline page HTML path, no colour written
  // outside the token file (every colour here is a var(--fs-...) reference).
  const editorSource = readFileSync(editorFile, 'utf8');
  assert.ok(!editorSource.includes('srcDoc'), 'the component never uses srcDoc');
  assert.ok(!editorSource.includes('dangerouslySetInnerHTML'), 'stored HTML is never injected');
  for (const file of [editorFile, previewFile]) {
    const text = readFileSync(file, 'utf8');
    assert.deepEqual([...text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)], [], `${file} writes no colour of its own`);
  }
  assert.ok(EDITOR_CSS.includes('var(--fs-line)'));
});

// ---------------------------------------------------------------------------
// F80-A2 — desktop, tablet 820, phone 390 in its outline: same src, one rev.
// ---------------------------------------------------------------------------

test('F80-A2: each width shows the same revision src; phone wears its outline', () => {
  const desktop = renderEditor({ initial_device: 'desktop' });
  const tablet = renderEditor({ initial_device: 'tablet' });
  const phone = renderEditor({ initial_device: 'phone' });

  assert.equal(iframeSrc(desktop), iframeSrc(tablet), 'tablet loads the same src as desktop');
  assert.equal(iframeSrc(phone), iframeSrc(desktop), 'phone loads the same src as desktop');
  const stageClass = (html: string) =>
    html.match(/class="(fs-editor-stage[^"]*)"/)?.[1] ?? '';
  assert.ok(tablet.includes('data-width="820"') && stageClass(tablet).includes('fs-editor-stage-tablet'));
  assert.ok(phone.includes('data-width="390"') && stageClass(phone).includes('fs-editor-stage-phone'));
  assert.ok(desktop.includes('data-width="full"'));
  assert.ok(!stageClass(desktop).includes('fs-editor-stage-tablet'));

  // The reducer keeps the revision and the unsaved change across widths.
  let state = initialEditorState(
    { campaign_id: 'run_demo_1', page_id: 'page_demo_1', revision: 3 },
    { unsaved: true },
  );
  state = editorReducer(state, { type: 'set_device', device: 'phone' });
  assert.equal(state.address.revision, 3);
  assert.equal(state.unsaved, true);
});

// ---------------------------------------------------------------------------
// F80-A3 — preview mode: no outline, label or toolbar; a form sends nothing.
// ---------------------------------------------------------------------------

test('F80-A3: preview mode hides every editor slot and shows no outline or toolbar part', () => {
  const slots = {
    selection_slot: createElement('p', null, 'SELECTION-STAND-IN'),
    blocks_slot: createElement('p', null, 'BLOCKS-STAND-IN'),
    page_chooser_slot: createElement('p', null, 'CHOOSER-STAND-IN'),
    saved_mark_slot: createElement('p', null, 'SAVED-STAND-IN'),
    history_slot: createElement('p', null, 'HISTORY-STAND-IN'),
  };
  const editHtml = renderEditor({ initial_mode: 'edit', ...slots });
  assert.ok(editHtml.includes('SELECTION-STAND-IN') && editHtml.includes('BLOCKS-STAND-IN'));

  const previewHtml = renderEditor({ initial_mode: 'preview', initial_device: 'phone', ...slots });
  assert.ok(previewHtml.includes('data-mode="preview"'));
  assert.ok(!previewHtml.includes('SELECTION-STAND-IN'), 'no selection outline or label in preview');
  assert.ok(!previewHtml.includes('BLOCKS-STAND-IN'), 'no block toolbar in preview');
  assert.ok(
    previewHtml.includes('fs-editor-stage-phone fs-editor-stage-preview'),
    'the phone outline is removed in preview',
  );
  // Links and buttons still work inside the frame: the same src, scripts on.
  assert.equal(iframeSrc(previewHtml), iframeSrc(editHtml));
  assert.ok(previewHtml.includes('sandbox="allow-scripts"'));
});

test('F80-A3: a blocked form shows the notice and the network watch stays at zero', () => {
  let calls = 0;
  const runCommand = () => {
    calls += 1;
    return { ok: true };
  };
  const noticeHtml = renderEditor({
    initial_mode: 'preview',
    initial_state: { form_notice: true },
    run_command: runCommand,
  });
  assert.ok(noticeHtml.includes(FORM_NOTICE));
  assert.equal(calls, 0, 'showing the notice sends nothing anywhere');

  const editNotice = renderEditor({
    initial_mode: 'edit',
    initial_state: { form_notice: true },
    run_command: runCommand,
  });
  assert.ok(!editNotice.includes(FORM_NOTICE), 'the notice belongs to preview mode');
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// F80-A4 — the route asks F108 only by campaign, page and revision.
// ---------------------------------------------------------------------------

test('F80-A4: the editor route resolves only campaign, page and revision', async () => {
  const page = await EditorRoutePage({
    params: Promise.resolve({ campaign: 'run_demo_1', page: 'page_demo_1' }),
    searchParams: Promise.resolve({ revision: '3' }),
  });
  const html = renderToStaticMarkup(page);
  assert.equal(
    iframeSrc(html),
    '/api/preview?campaign=run_demo_1&page=page_demo_1&revision=3',
  );
  assert.ok(!html.includes('company_id'), 'no company is sent from the browser');

  const bad = renderToStaticMarkup(
    await EditorRoutePage({
      params: Promise.resolve({ campaign: '../secret', page: 'page_demo_1' }),
      searchParams: Promise.resolve({}),
    }),
  );
  assert.ok(bad.includes('could not be opened'));
  assert.ok(!bad.includes('<iframe'), 'a path-like address loads no frame');
});

// ---------------------------------------------------------------------------
// F80-A5 — no stored source: picture + Convert & Flow action, no controls.
// ---------------------------------------------------------------------------

test('F80-A5: a page not made here shows its picture and the action, with no edit control', () => {
  const html = renderEditor({
    page: {
      kind: 'external',
      campaign_id: 'run_demo_1',
      page_id: 'page_demo_1',
      picture_url: 'https://cdn.example.com/parents.png',
      convert_and_flow_url: 'https://app.example.com/parents',
    },
  });
  assert.ok(html.includes('<img'), 'the stored picture is shown');
  assert.ok(html.includes('src="https://cdn.example.com/parents.png"'));
  assert.ok(html.includes(CONVERT_FLOW_ACTION.replace(/&/g, '&amp;')), 'the Convert & Flow action shows');
  assert.ok(html.includes('href="https://app.example.com/parents"'));
  assert.ok(!html.includes(ASK_PUBLISH_LABEL), 'no ask-to-publish control');
  assert.ok(!html.includes('>Desktop<'), 'no device buttons');
  assert.ok(!html.includes('>Tablet<') && !html.includes('>Phone<'));
  assert.ok(!html.includes('>Preview<'), 'no mode switch');
  assert.ok(!html.includes('<iframe'), 'no frame is loaded');
});

// ---------------------------------------------------------------------------
// F80-A6 — "changed, needs your yes" until a publish approval is decided.
// ---------------------------------------------------------------------------

test('F80-A6: the yes line shows while waiting and clears when decided', () => {
  const waiting = renderEditor({ initial_state: { publish: 'waiting' } });
  assert.ok(waiting.includes(CHANGED_NEEDS_YES));

  const pending = renderEditor({ publish_approval: { kind: 'publish', status: 'pending' } });
  assert.ok(pending.includes(CHANGED_NEEDS_YES));

  const decided = renderEditor({ publish_approval: { kind: 'publish', status: 'approved' } });
  assert.ok(!decided.includes(CHANGED_NEEDS_YES));

  const idle = renderEditor();
  assert.ok(idle.includes(ASK_PUBLISH_LABEL), 'the ask button is there before asking');
});

// ---------------------------------------------------------------------------
// F80-A7 — the checks button lists stored checks and look lines with reasons.
// ---------------------------------------------------------------------------

test('F80-A7: checks list the stored measured checks and look lines with reasons', () => {
  const html = renderEditor({
    initial_state: { checks_open: true },
    checks: {
      measured: [
        { check_name: 'Heading order', passed: true, detail: 'One heading' },
        { check_name: 'Picture sizes', passed: false, detail: 'Two pictures overflow' },
      ],
      look: [{ line: 'Phone width headline fits', reason: 'Headline wraps to two lines' }],
    },
  });
  assert.ok(html.includes('Heading order') && html.includes('One heading'));
  assert.ok(html.includes('Picture sizes') && html.includes('Two pictures overflow'));
  assert.ok(html.includes('Passed') && html.includes('Not passed'));
  assert.ok(html.includes('Phone width headline fits'));
  assert.ok(html.includes('Headline wraps to two lines'));
  assert.ok(html.includes('aria-expanded="true"'));
  assert.ok(html.includes('aria-controls="fs-editor-checks-panel"'));

  const closed = renderEditor({ checks: { measured: [{ check_name: 'Hidden check', passed: true, detail: null }], look: [] } });
  assert.ok(!closed.includes('Hidden check'), 'the panel starts closed');
  assert.ok(closed.includes('aria-expanded="false"'));
});

// ---------------------------------------------------------------------------
// Opening and failure states; phone hides the device buttons.
// ---------------------------------------------------------------------------

test('F80: opening shows its card, failure says why with Back, phone hides widths', () => {
  const loading = renderEditor({ load_state: 'loading' });
  assert.ok(loading.includes(OPENING_LABEL));
  assert.ok(!loading.includes('<iframe'));

  const failed = renderEditor({ load_state: 'error', error_message: 'This page could not be opened.' });
  assert.ok(failed.includes('could not be opened'));
  assert.ok(failed.includes('href="/c/new"'), 'Back goes to the conversation');

  const phoneHtml = renderEditor({ phone: true });
  assert.ok(!phoneHtml.includes('>Desktop<'), 'device buttons are hidden on a phone screen');
  assert.ok(phoneHtml.includes('data-device="desktop"'));
});
