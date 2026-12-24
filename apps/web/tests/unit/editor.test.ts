import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EditorFrame, type EditorSlots } from '../../src/components/editor/EditorFrame';
import { EDITOR_CSS } from '../../src/components/editor/editor-css';
import {
  NEEDS_YES_LINE,
  NO_CHECKS_LINE,
  PREVIEW_FORM_BLOCKED_TYPE,
  PREVIEW_FORM_GUARD_SCRIPT,
  PREVIEW_FORM_MESSAGE,
  PREVIEW_SANDBOX,
  PREVIEW_SANDBOX_FORBIDDEN,
} from '../../src/lib/preview';
import type { BlockMap } from '../../src/lib/contract';
import PageEditorRoute, { metadata } from '../../src/app/p/[campaign]/[page]/page';
import { EditorHost } from '../../src/app/p/[campaign]/[page]/editor-host';
import { makeEditorSlots } from '../../src/app/p/editor-slots';
import {
  EDITOR_COMMAND_ROUTE,
  blockMapCommand,
  blockMapFromAnswer,
  commandAnswerAccepted,
  commandChangesBlockMap,
  loadEditorBlockMap,
  makeEditorCommandRunner,
  toEngineCommand,
} from '../../src/components/editor/command-client';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => join(here, '../fixtures', name);
const BLOCK_MAP = JSON.parse(readFileSync(fixture('block-map.json'), 'utf8')) as BlockMap;
const APPROVAL_SAMPLE = JSON.parse(readFileSync(fixture('approval.json'), 'utf8')) as Record<string, any>;

const PAGE_REF = 'run_demo_1:solo:A';
const REVISION = 3;

const PAGE_HTML = [
  '<!doctype html><html><head><title>Solo page</title></head><body>',
  '<h1>Solo heading</h1>',
  '<form action="https://example.test/submit" method="post"><label>Email <input name="email"></label><button type="submit">Send</button></form>',
  '<a href="https://example.test/">A link</a>',
  '<button type="button">A button</button>',
  '</body></html>',
].join('');

const LOOK_LINES = [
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
];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

const CHECKS = deepFreeze({
  revision: REVISION,
  measured_checks: [
    { check_name: 'Page checks', passed: true, detail: null },
    { check_name: 'Contrast', passed: true, detail: 'Body copy measures 4.6 to 1.' },
    { check_name: 'Form has a way forward', passed: false, detail: 'No button or link leads to the thank-you step.' },
  ],
  look: 'round 2 of 3' as const,
  look_lines: LOOK_LINES,
});

function decidedApproval(status: string): Record<string, any> {
  const decided = status === 'approved' || status === 'changes_requested';
  return {
    ...APPROVAL_SAMPLE,
    status,
    decided_by: decided ? { kind: 'owner', id: 'owner_demo' } : null,
    decided_at: decided ? '2026-12-23T14:00:00Z' : null,
    decided_in: decided ? 'app' : null,
  };
}

function readyState(patch: Record<string, unknown> = {}) {
  return { status: 'ready', html: PAGE_HTML, frame_loaded: true, ...patch };
}

function renderEditor(props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(EditorFrame, {
      campaign: 'run_demo_1',
      page: 'solo:A',
      revision: REVISION,
      initial_state: readyState(),
      ...props,
    } as any),
  );
}

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function srcdocOf(html: string): string {
  const match = html.match(/srcDoc="([^"]*)"/i);
  assert.ok(match, 'expected an iframe srcdoc attribute');
  return decodeAttr(match[1]);
}

function iframeTag(html: string): string {
  const cleaned = html.replace(/ srcDoc="[^"]*"/i, '');
  const match = cleaned.match(/<iframe\b[^>]*>/i);
  assert.ok(match, 'expected a preview iframe');
  return match[0];
}

function withoutSrcDoc(html: string): string {
  return html.replace(/ srcDoc="[^"]*"/i, ' srcDoc=""');
}

// The component's own CSS travels inline in a <style> tag; structural checks
// look at the markup alone so a class or selector name in the CSS never counts
// as a drawn element.
function markupOnly(html: string): string {
  return html.replace(/<style>[\s\S]*?<\/style>/g, '');
}

function askButtonTag(html: string): string | null {
  const match = html.match(/<button[^>]*data-ask-to-publish="true"[^>]*>/);
  return match ? match[0] : null;
}

type SeenSlot = { slot: string; props: any };

function makeSlots(seen: SeenSlot[]): EditorSlots {
  const record = (slot: string, props: any) => {
    seen.push({ slot, props });
    return createElement('span', { 'data-standin': slot }, `${slot} stand-in`);
  };
  return {
    'editor-selection': (props) => record('editor-selection', props),
    'editor-blocks': (props) => record('editor-blocks', props),
    'editor-page-chooser': (props) => record('editor-page-chooser', props),
    'editor-saved-mark': (props) => record('editor-saved-mark', props),
    'editor-history': (props) => record('editor-history', props),
  };
}

// ---------------------------------------------------------------------------
// F80-A1 — the editor draws the page only in a locked, sandboxed frame
// ---------------------------------------------------------------------------

test('F80-A1: the editor puts the page in a sandboxed iframe with a strict CSP and never in the app DOM', () => {
  const html = renderEditor();
  const tag = iframeTag(html);
  assert.ok(tag.includes(`sandbox="${PREVIEW_SANDBOX}"`), 'the sandbox attribute is exactly allow-scripts');
  assert.equal(PREVIEW_SANDBOX, 'allow-scripts');
  for (const token of PREVIEW_SANDBOX_FORBIDDEN) {
    assert.ok(!tag.includes(token), `${token} is never granted to the preview frame`);
  }
  assert.ok(tag.toLowerCase().includes('no-referrer'), 'no referrer is sent from the preview frame');
  assert.ok(!/\ssrc=/.test(tag), 'the frame has no src: the preview copy is drawn from srcdoc only');
  assert.ok(!/\sallow=/.test(tag));

  // The page's HTML and script never enter the app's own document outside srcdoc.
  const srcdoc = srcdocOf(html);
  assert.ok(srcdoc.includes('<h1>Solo heading</h1>'));
  assert.ok(srcdoc.includes('Content-Security-Policy'));
  assert.ok(srcdoc.includes("connect-src 'none'"));
  assert.ok(srcdoc.includes("form-action 'none'"));
  assert.ok(srcdoc.includes(PREVIEW_FORM_GUARD_SCRIPT));
  const outsideSrcdoc = withoutSrcDoc(html);
  assert.ok(!outsideSrcdoc.includes('Solo heading'), 'the page content is not drawn in the outer app markup');
  assert.ok(!outsideSrcdoc.includes('example.test/submit'), 'the page form is not in the outer app markup');
  assert.ok(!outsideSrcdoc.includes('data-preview-form-notice'));
});

// ---------------------------------------------------------------------------
// F80-A2 — desktop, tablet (820) and phone (390, in an outline), same revision
// ---------------------------------------------------------------------------

test('F80-A2: all three widths draw the same revision; phone sits inside an outline; device buttons stay', () => {
  const rendered: Record<string, string> = {};
  for (const device of ['desktop', 'tablet', 'phone'] as const) {
    const html = renderEditor({ initial_state: readyState({ device, unsaved: true }) });
    rendered[device] = html;
    assert.ok(html.includes(`data-device="${device}"`));
    assert.ok(html.includes('data-revision="3"'));
    const expectedWidth = device === 'desktop' ? 'full' : device === 'tablet' ? '820' : '390';
    assert.ok(html.includes(`data-width="${expectedWidth}"`), `${device} is ${expectedWidth} wide`);
    assert.ok(html.includes(`fs-editor-device-${device}`));
    // The width buttons show which one is pressed, in words for screen readers.
    const pressed = [...html.matchAll(/<button[^>]*aria-pressed="true"[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
      m[1].replace(/<[^>]+>/g, ''),
    );
    assert.ok(pressed.includes(device[0].toUpperCase() + device.slice(1)), `${device} button is pressed`);
    assert.ok(pressed.includes('Edit'), 'Edit is the default mode');
  }

  assert.ok(rendered.phone.includes('data-phone-outline="true"'));
  assert.ok(rendered.phone.includes('fs-editor-phone-outline'));
  assert.ok(!rendered.desktop.includes('data-phone-outline="true"'));
  assert.ok(!rendered.tablet.includes('data-phone-outline="true"'));
  // The same wrapper chain (outline > stage > frame) in every width, so React
  // keeps the frame mounted and switching width never reloads the page.
  for (const device of ['desktop', 'tablet', 'phone'] as const) {
    const markup = markupOnly(rendered[device]);
    assert.equal((markup.match(/class="fs-editor-outline\b/g) ?? []).length, 1, `${device} has one stable outline wrapper`);
    assert.equal((markup.match(/class="fs-editor-stage"/g) ?? []).length, 1, `${device} has one stable stage`);
    assert.equal((markup.match(/<iframe\b/g) ?? []).length, 1, `${device} has one frame`);
    assert.ok(!markup.includes('key='));
  }

  // The same preview copy and revision in all three widths.
  assert.equal(srcdocOf(rendered.desktop), srcdocOf(rendered.tablet));
  assert.equal(srcdocOf(rendered.tablet), srcdocOf(rendered.phone));
  assert.ok(srcdocOf(rendered.phone).includes('<h1>Solo heading</h1>'));

  // Widths and the phone form's hidden device buttons are set by the CSS.
  assert.ok(EDITOR_CSS.includes('.fs-editor-device-tablet { width: 820px'));
  // 390px page inside the outline: 2px border + 10px padding each side.
  assert.ok(EDITOR_CSS.includes('.fs-editor-device-phone { width: 414px'));
  assert.ok(EDITOR_CSS.includes('.fs-editor-phone-outline { width: 100%; padding: 10px; border: 2px solid'));
  assert.ok(EDITOR_CSS.includes('border-radius: 36px'));
  assert.ok(EDITOR_CSS.includes('@media (max-width: 767px)'));
  assert.ok(EDITOR_CSS.includes('.fs-editor-devices { display: none; }'));
  assert.ok(EDITOR_CSS.includes('.fs-editor-topbar { align-items: flex-start; }'));
});

// ---------------------------------------------------------------------------
// F80-A3 — Preview mode: no outline, label or toolbar; links, buttons and forms
// ---------------------------------------------------------------------------

test('F80-A3: Edit mode mounts the selection and blocks slots; Preview mode mounts no overlay or toolbar', () => {
  const seen: SeenSlot[] = [];
  const slots = makeSlots(seen);
  const selectionScript = 'window.__f81_selection_script__ = true;';
  const common = {
    initial_state: readyState(),
    block_map: BLOCK_MAP,
    selected_block_id: 'block_heading_1',
    selection_script: selectionScript,
    slots,
  };

  const editHtml = renderEditor(common);
  assert.ok(editHtml.includes('data-mode="edit"'));
  assert.ok(editHtml.includes('id="fs-slot-editor-selection"'));
  assert.ok(editHtml.includes('id="fs-slot-editor-blocks"'));
  assert.ok(editHtml.includes('editor-selection stand-in'));
  assert.ok(editHtml.includes('editor-blocks stand-in'));
  assert.ok(editHtml.includes('fs-editor-overlay'));
  assert.ok(srcdocOf(editHtml).includes(selectionScript));
  const selectionCall = seen.find((entry) => entry.slot === 'editor-selection');
  assert.ok(selectionCall);
  assert.equal(selectionCall?.props.page_ref, PAGE_REF);
  assert.equal(selectionCall?.props.revision, REVISION);
  assert.equal(selectionCall?.props.block_map.page, 'run-a:solo:A');
  const blocksCall = seen.find((entry) => entry.slot === 'editor-blocks');
  assert.ok(blocksCall);
  assert.equal(blocksCall?.props.selected_block_id, 'block_heading_1');
  assert.equal(blocksCall?.props.block_map.blocks.length, 7);

  seen.length = 0;
  const previewHtml = renderEditor({
    ...common,
    initial_state: readyState({ mode: 'preview', form_notice: PREVIEW_FORM_MESSAGE }),
  });
  const previewMarkup = markupOnly(previewHtml);
  assert.ok(previewMarkup.includes('data-mode="preview"'));
  assert.ok(!previewMarkup.includes('fs-slot-editor-selection'), 'no selection overlay in Preview mode');
  assert.ok(!previewMarkup.includes('fs-slot-editor-blocks'), 'no section or picture bar in Preview mode');
  assert.ok(!previewMarkup.includes('editor-selection stand-in'));
  assert.ok(!previewMarkup.includes('editor-blocks stand-in'));
  assert.ok(!previewMarkup.includes('fs-editor-overlay'));
  assert.ok(!previewMarkup.includes('role="toolbar"'), 'no overlay toolbar is drawn in Preview mode');
  assert.deepEqual(seen.map((entry) => entry.slot).sort(), ['editor-history', 'editor-page-chooser', 'editor-saved-mark']);
  assert.ok(!previewMarkup.includes('data-phone-outline="true"'));

  // Preview copy: no selection script, links/buttons/forms kept, guard present,
  // and the editor shows the form notice the guard sent.
  const previewDoc = srcdocOf(previewHtml);
  assert.ok(!previewDoc.includes('window.__f81_selection_script__'));
  assert.ok(previewDoc.includes('<a href="https://example.test/">A link</a>'));
  assert.ok(previewDoc.includes('<button type="button">A button</button>'));
  assert.ok(previewDoc.includes('<form action="https://example.test/submit"'));
  assert.ok(previewDoc.includes(PREVIEW_FORM_GUARD_SCRIPT));
  assert.ok(previewDoc.includes('this would be sent'));
  assert.ok(previewMarkup.includes('data-form-notice="true"'));
  assert.ok(previewMarkup.includes(PREVIEW_FORM_MESSAGE));
  const frameTag = iframeTag(previewHtml);
  assert.ok(frameTag.includes('allow-scripts'), 'buttons and scripts inside the page still work');
  assert.ok(!frameTag.includes('allow-forms'), 'the browser also refuses a form submission');
  const pressed = [...previewMarkup.matchAll(/<button[^>]*aria-pressed="true"[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, ''),
  );
  assert.ok(pressed.includes('Preview'));
  assert.ok(pressed.includes('Desktop'));
  assert.equal(PREVIEW_FORM_BLOCKED_TYPE, 'fs80-form-blocked');
});

// ---------------------------------------------------------------------------
// F80-A4 — the route and its read-only page settings
// ---------------------------------------------------------------------------

test('F80-A4: the /p/:campaign/:page route addresses the page by campaign, page and revision; page settings are read-only', async () => {
  const element = await PageEditorRoute({
    params: Promise.resolve({ campaign: 'run_demo_1', page: 'solo:A' }),
    searchParams: Promise.resolve({ revision: '3' }),
  });
  const routeHtml = renderToStaticMarkup(element as any);
  assert.ok(routeHtml.includes('Opening your page'), 'the editor opens on its loading card');
  assert.ok(routeHtml.includes('data-editor-loading="true"'));
  assert.ok(routeHtml.includes('data-revision="3"'));
  assert.ok(!routeHtml.includes('<iframe'), 'no page is drawn before its preview arrives');
  assert.equal((metadata.robots as { index?: boolean; follow?: boolean }).index, false);
  assert.equal((metadata.robots as { index?: boolean; follow?: boolean }).follow, false);

  const defaultRevision = await PageEditorRoute({
    params: Promise.resolve({ campaign: 'run_demo_1', page: 'solo:A' }),
  });
  const defaultHtml = renderToStaticMarkup(defaultRevision as any);
  assert.ok(defaultHtml.includes('data-revision="1"'));

  const withInfo = renderEditor({
    page_info: {
      name: 'Solo owners page',
      address: 'https://www.example.com/solo',
      has_source: true,
    },
  });
  assert.ok(withInfo.includes('Solo owners page'));
  assert.ok(withInfo.includes('https://www.example.com/solo'));
  assert.ok(withInfo.includes('data-editor="page-settings"'));
  assert.ok(!/<(input|textarea|select|form)\b/i.test(withInfo), 'page settings are read only');
  assert.ok(!/contenteditable/i.test(withInfo));

  // A route or page reference that looks like a path is refused before any request.
  const bad = renderEditor({ campaign: '../etc', page: 'passwd' });
  assert.ok(bad.includes('data-status="failed"'));
  assert.ok(bad.includes('This page could not be loaded'));
  assert.ok(bad.includes('The campaign reference is not valid.'));
  assert.ok(!bad.includes('<iframe'));
  assert.ok(bad.includes('href="/c/new"'));
});

// ---------------------------------------------------------------------------
// F80-A5 — a page with no stored source
// ---------------------------------------------------------------------------

test('F80-A5: a page with no stored source shows its picture and the Convert & Flow action, with no edit control', () => {
  const html = renderEditor({
    page_info: {
      name: 'Solo owners page',
      address: 'https://www.example.com/solo',
      has_source: false,
      picture_src: 'https://files.example.test/pictures/solo.png',
      convert_and_flow_url: 'https://app.example.test/funnels/solo',
    },
  });
  assert.ok(html.includes('data-source="none"'));
  assert.ok(html.includes('data-not-product-page="true"'));
  assert.ok(html.includes('<img'));
  assert.ok(html.includes('src="https://files.example.test/pictures/solo.png"'));
  assert.ok(html.includes('alt="Picture of Solo owners page"'));
  assert.ok(html.includes('Open in Convert &amp; Flow'));
  assert.ok(html.includes('href="https://app.example.test/funnels/solo"'));
  assert.ok(html.includes('data-convert-and-flow-action="true"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
  // No iframe, no edit control, no slot for selection or blocks, no Ask to publish, no checks/settings.
  const markup = markupOnly(html);
  assert.ok(!markup.includes('<iframe'));
  assert.ok(!markup.includes('<button'), 'no edit or mode control is offered');
  assert.ok(!markup.includes('data-ask-to-publish'));
  assert.ok(!markup.includes('Ask to publish'));
  assert.ok(!markup.includes('fs-editor-seg-btn'));
  assert.ok(!markup.includes('fs-slot-editor-selection'));
  assert.ok(!markup.includes('fs-slot-editor-blocks'));
  assert.ok(!markup.includes('data-editor="checks"'));
  assert.ok(!markup.includes('data-editor="page-settings"'));
  assert.ok(!/contenteditable/i.test(markup));

  // The same with only a plain address: the button opens it and does not say Convert & Flow.
  const fallback = renderEditor({
    page_info: { name: 'Old page', address: 'https://www.example.com/old', has_source: false },
  });
  assert.ok(fallback.includes('href="https://www.example.com/old"'));
  assert.ok(fallback.includes('Open the page&#x27;s web address'));
  assert.ok(!fallback.includes('Open in Convert &amp; Flow'));
  assert.ok(!fallback.includes('data-convert-and-flow-action'));
  assert.ok(fallback.includes('No picture is stored for this page.'));

  // Unsafe picture or action addresses are never drawn.
  const unsafe = renderEditor({
    page_info: {
      name: 'Old page',
      address: 'javascript:alert(1)',
      has_source: false,
      picture_src: 'javascript:alert(1)',
      convert_and_flow_url: 'javascript:alert(1)',
    },
  });
  assert.ok(!unsafe.includes('<img'));
  assert.ok(!unsafe.includes('javascript:alert'));
  assert.ok(!unsafe.includes('Open in Convert &amp; Flow'));
  assert.ok(!unsafe.includes('<button'));
});

// ---------------------------------------------------------------------------
// F80-A6 — Ask to publish and the page's "changed, needs your yes" line
// ---------------------------------------------------------------------------

test('F80-A6: a draft shows "changed, needs your yes" and the Ask to publish button; a pending ask disables it', () => {
  const draft = renderEditor({ page_info: { name: 'Solo owners page', address: 'https://www.example.com/solo', has_source: true } });
  assert.equal(askButtonTag(draft)?.includes('disabled'), false, 'a draft can ask to publish');
  assert.ok(draft.includes('data-ask-to-publish="true"'));
  assert.ok(draft.includes('Ask to publish'));
  assert.ok(draft.includes('data-publish-state="needs_yes"'));
  assert.ok(draft.includes(NEEDS_YES_LINE));

  const pending = renderEditor({ approval: APPROVAL_SAMPLE });
  assert.ok(pending.includes('data-publish-state="waiting"'));
  assert.ok(pending.includes(NEEDS_YES_LINE));
  assert.ok(askButtonTag(pending)?.includes('disabled'), 'a pending ask is not queued a second time');

  const approved = renderEditor({ approval: decidedApproval('approved') });
  assert.ok(!approved.includes(NEEDS_YES_LINE), 'a decided publish approval ends the line');
  assert.equal(askButtonTag(approved), null, 'a live page with no draft changes offers no ask');

  const approvedDraft = renderEditor({ approval: decidedApproval('approved'), is_draft: true });
  assert.ok(!approvedDraft.includes(NEEDS_YES_LINE));
  assert.ok(approvedDraft.includes('Publish approval: approved'));
  assert.ok(approvedDraft.includes('data-ask-to-publish="true"'));

  const changes = renderEditor({ approval: decidedApproval('changes_requested') });
  assert.ok(!changes.includes(NEEDS_YES_LINE));
  assert.ok(changes.includes('Publish approval: changes requested'));
  assert.equal(askButtonTag(changes)?.includes('disabled'), false);

  // A publish approval for another revision or page never decides this draft.
  const otherRevision = renderEditor({
    approval: { ...decidedApproval('approved'), request: { ...APPROVAL_SAMPLE.request, object: { kind: 'page', id: PAGE_REF, revision: 2 } } },
  });
  assert.ok(otherRevision.includes(NEEDS_YES_LINE));
  // Another approval kind is ignored too.
  const otherKind = renderEditor({
    approval: {
      ...APPROVAL_SAMPLE,
      request: { ...APPROVAL_SAMPLE.request, kind: 'plan_build' },
      publish_detail: null,
    },
  });
  assert.ok(otherKind.includes(NEEDS_YES_LINE));
  assert.equal(askButtonTag(otherKind)?.includes('disabled'), false, 'a non-publish approval is not a publish ask');
});

// ---------------------------------------------------------------------------
// F80-A7 — the checks button lists stored checks and changes nothing
// ---------------------------------------------------------------------------

test('F80-A7: the checks button lists stored measured checks and all eighteen look lines with their reasons', () => {
  const calls: string[] = [];
  const checksSnapshot = JSON.stringify(CHECKS);
  const html = renderEditor({
    checks: CHECKS as any,
    run_command: (command: any) => {
      calls.push(JSON.stringify(command));
      return { state: 'done' };
    },
    fetchImpl: (async () => {
      calls.push('fetch');
      throw new Error('no network');
    }) as typeof fetch,
  });
  assert.ok(html.includes('data-editor="checks"'));
  assert.ok(html.includes('Page checks'));
  assert.ok(html.includes('data-look-result="round 2 of 3"'));
  assert.ok(html.includes('round 2 of 3'));
  for (const line of LOOK_LINES) {
    assert.ok(html.includes(line), `look line shown: ${line}`);
  }
  assert.ok(html.includes('data-check-name="Page checks"'));
  assert.ok(html.includes('data-check-name="Contrast"'));
  assert.ok(html.includes('Body copy measures 4.6 to 1.'));
  assert.ok(html.includes('data-check-name="Form has a way forward"'));
  assert.ok(html.includes('data-passed="false"'));
  assert.ok(html.includes('failed'));
  assert.ok(html.includes('No button or link leads to the thank-you step.'));
  assert.ok(html.includes('passed'));
  assert.ok(!/<(input|textarea|select|form)\b/i.test(html), 'checks offer no control that edits anything');
  assert.deepEqual(calls, [], 'drawing the checks calls no command and fetches nothing');
  assert.equal(JSON.stringify(CHECKS), checksSnapshot, 'stored checks are unchanged');

  // Wrong revision and no checks show a plain stored-nothing line.
  const wrongRevision = renderEditor({ checks: { ...CHECKS, revision: REVISION + 1 } as any });
  assert.ok(wrongRevision.includes(NO_CHECKS_LINE));
  assert.ok(!wrongRevision.includes('data-check-name'));
  assert.ok(!wrongRevision.includes('data-look-result'));

  const none = renderEditor({ checks: null });
  assert.ok(none.includes(NO_CHECKS_LINE));
  assert.ok(!none.includes('data-check-name'));

  const notLooked = renderEditor({
    checks: { revision: REVISION, measured_checks: [], look: 'not looked at', look_lines: [] } as any,
  });
  assert.ok(notLooked.includes('data-look-result="not looked at"'));
  assert.ok(notLooked.includes('Nobody has looked at this page yet.'));
  // A passed look stores no failing line: the owner is told it passed, never that nothing was stored.
  const passedLook = renderEditor({
    checks: { revision: REVISION, measured_checks: [], look: 'passed', look_lines: [] } as any,
  });
  assert.ok(passedLook.includes('The look passed. No look line failed.'));
  assert.ok(!passedLook.includes('No look lines were stored.'));
  assert.ok(notLooked.includes('No measured checks were stored.'));
});

// ---------------------------------------------------------------------------
// Top bar order, slots, loading, failure and phone form
// ---------------------------------------------------------------------------

test('F80 top bar: back, settings, checks, chooser, saved mark, devices, modes, history, Ask to publish', () => {
  const seen: SeenSlot[] = [];
  const html = renderEditor({
    page_info: { name: 'Solo owners page', address: 'https://www.example.com/solo', has_source: true },
    checks: CHECKS as any,
    approval: APPROVAL_SAMPLE,
    block_map: BLOCK_MAP,
    selected_block_id: 'block_heading_1',
    slots: makeSlots(seen),
  });

  const order = [
    'aria-label="Back to the conversation"',
    'data-editor="page-settings"',
    'data-editor="checks"',
    'id="fs-slot-editor-page-chooser"',
    'id="fs-slot-editor-saved-mark"',
    'aria-label="Page width"',
    'aria-label="Editor mode"',
    'id="fs-slot-editor-history"',
    'data-ask-to-publish="true"',
    'data-publish-state="waiting"',
  ];
  const markup = markupOnly(html);
  const positions = order.map((marker) => [marker, markup.indexOf(marker)] as const);
  let last = -1;
  for (const [marker, at] of positions) {
    assert.ok(at > last, `top bar order: ${marker} at ${at} after ${last}; ${JSON.stringify(positions)}`);
    last = at;
  }
  assert.ok(markup.indexOf('>Edit<') < markup.indexOf('>Preview<'));
  assert.ok(markup.indexOf('>Desktop<') < markup.indexOf('>Tablet<'));
  assert.ok(markup.indexOf('>Tablet<') < markup.indexOf('>Phone<'));

  for (const slot of ['editor-page-chooser', 'editor-saved-mark', 'editor-history']) {
    const call = seen.find((entry) => entry.slot === slot);
    assert.ok(call, `${slot} mounted`);
    const { on_view_revision, ...props } = call?.props ?? {};
    assert.deepEqual(props, { page_ref: PAGE_REF, revision: REVISION });
    assert.equal(typeof on_view_revision, slot === 'editor-history' ? 'function' : 'undefined', 'only the history can show an older revision');
  }
  const selection = seen.find((entry) => entry.slot === 'editor-selection');
  assert.ok(selection);
  assert.equal(selection?.props.block_map.page, 'run-a:solo:A');
  assert.equal(selection?.props.revision, REVISION);
  assert.equal(selection?.props.page_ref, PAGE_REF);
  const blocks = seen.find((entry) => entry.slot === 'editor-blocks');
  assert.equal(blocks?.props.selected_block_id, 'block_heading_1');

  // Keyboard: every control is a real button or link, in reading order, with
  // no positive tabindex; the checks and settings disclosures are native details.
  assert.ok(!/tabindex="[1-9]/.test(html));
  assert.match(html, /<details class="fs-editor-disclosure" data-editor="page-settings"/);
  assert.match(html, /<details class="fs-editor-disclosure" data-editor="checks"/);
});

test('F80 opening and failure: loading card with Back; a page that cannot be loaded says why and offers Back', () => {
  const loading = renderToStaticMarkup(
    createElement(EditorFrame, { campaign: 'run_demo_1', page: 'solo:A', revision: REVISION, chat_id: 'chat_demo_1' } as any),
  );
  assert.ok(loading.includes('Opening your page'));
  assert.ok(loading.includes('data-status="loading"'));
  assert.ok(loading.includes('data-editor-loading="true"'));
  assert.ok(!loading.includes('<iframe'));
  assert.ok(loading.includes('href="/c/chat_demo_1"'));
  assert.ok(loading.includes('aria-label="Back to the conversation"'));

  const failed = renderEditor({
    initial_state: { status: 'failed', reason: 'Not found.', revision: REVISION },
  });
  assert.ok(failed.includes('data-status="failed"'));
  assert.ok(failed.includes('data-editor-failed="true"'));
  assert.ok(failed.includes('This page could not be loaded'));
  assert.ok(failed.includes('Not found.'));
  assert.ok(failed.includes('>Back<'));
  assert.ok(failed.includes('href="/c/new"'));
  assert.ok(!failed.includes('<iframe'));
  assert.ok(!failed.includes('Opening your page'));
});

// ---------------------------------------------------------------------------
// ICC-3 — the /p host supplies the F95 command runner and loads the block map
// ---------------------------------------------------------------------------

test('ICC-3: the editor command runner posts app and editor commands to the F95 dispatcher route', async () => {
  assert.equal(EDITOR_COMMAND_ROUTE, '/api/command');
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = (async (input: any, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ state: 'done', message: 'Saved.', details: { revision: 4 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const runner = makeEditorCommandRunner({ fetchImpl: fakeFetch });

  // F82/F83 app command: {name, input} leaves as the engine Command shape.
  const appAnswer = await runner({
    name: 'page.move_section_down',
    input: { page: PAGE_REF, revision: REVISION, block_id: 'block_section_1' },
  });
  assert.deepEqual(appAnswer, { state: 'done', message: 'Saved.', details: { revision: 4 } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/command');
  assert.equal(requests[0].init?.method, 'POST');
  const appSent = JSON.parse(String(requests[0].init?.body));
  assert.deepEqual(appSent, {
    command: {
      action: 'page.move_section_down',
      inputs: { page: PAGE_REF, revision: REVISION, block_id: 'block_section_1' },
    },
  });
  assert.equal('client_id' in appSent.command, false, 'the company comes from the session, never the browser');
  assert.equal('company_id' in appSent.command, false);

  // F81 command: the action, inputs, target, run id and expected revision are kept.
  const editCommand = {
    action: 'page.change_text',
    inputs: { page_key: 'solo', version: 'A', revision: REVISION, offset: 14, old_text: 'Solo', new_text: 'New' },
    run_id: 'run_demo_1',
    target: { kind: 'page', id: PAGE_REF },
    expected_revision: REVISION,
  };
  await runner(editCommand);
  assert.equal(requests.length, 2);
  const editSent = JSON.parse(String(requests[1].init?.body));
  assert.deepEqual(editSent.command, editCommand);

  // A browser-supplied company is stripped, invalid commands send nothing, and
  // an unreachable engine or a JSON refusal becomes a plain refusal answer.
  assert.deepEqual(toEngineCommand({ action: 'page.set_style', inputs: {}, client_id: 'other', company_id: 'other' }), {
    action: 'page.set_style',
    inputs: {},
  });
  assert.equal(toEngineCommand(null), null);
  const invalid = await runner('not a command');
  assert.equal((invalid as any).ok, false);
  assert.equal(requests.length, 2);

  const down = await makeEditorCommandRunner({
    fetchImpl: (async () => {
      throw new Error('offline');
    }) as typeof fetch,
  })({ name: 'page.history', input: { page: PAGE_REF } });
  assert.equal((down as any).ok, false);
  assert.match((down as any).message, /could not be reached/);

  const refused = await makeEditorCommandRunner({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: false, message: 'A session is needed.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
  })({ name: 'page.history', input: { page: PAGE_REF } });
  assert.deepEqual(refused, { ok: false, message: 'A session is needed.' });

  const unauthorized = await makeEditorCommandRunner({
    fetchImpl: (async () => new Response('not json', { status: 401 })) as typeof fetch,
  })({ name: 'page.history', input: { page: PAGE_REF } });
  assert.equal((unauthorized as any).ok, false);
  assert.match((unauthorized as any).message, /Sign in again/);
});

test('ICC-3: the host loads the block map via page.block_map for the shown revision and tracks page writes', async () => {
  const map = BLOCK_MAP;
  const calls: unknown[] = [];
  const answer = { ok: true, result: { state: 'done', details: { block_map: map } } };
  const loaded = await loadEditorBlockMap(
    async (command: unknown) => {
      calls.push(command);
      return answer;
    },
    map.page,
    map.revision,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], blockMapCommand(map.page, map.revision));
  assert.equal((calls[0] as any).name, 'page.block_map');
  assert.deepEqual((calls[0] as any).input, { page: map.page, revision: map.revision });
  assert.equal(loaded?.page, map.page);
  assert.equal(loaded?.revision, map.revision);
  assert.equal(loaded?.blocks.length, 7);

  // The same load through the real client posts one page.block_map command.
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const viaClient = await loadEditorBlockMap(
    makeEditorCommandRunner({
      fetchImpl: (async (input: any, init?: RequestInit) => {
        requests.push({ url: String(input), init });
        return new Response(JSON.stringify(answer), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    }),
    map.page,
    map.revision,
  );
  assert.equal(viaClient?.blocks.length, 7);
  assert.equal(requests[0].url, '/api/command');
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
    command: { action: 'page.block_map', inputs: { page: map.page, revision: map.revision } },
  });

  // Only the map of the asked page and revision is accepted.
  assert.equal(blockMapFromAnswer({ state: 'done', details: map }, { page: map.page, revision: map.revision })?.page, map.page);
  assert.equal(blockMapFromAnswer({ result: { payload: { block_map: map } } }, { page: map.page, revision: map.revision })?.revision, map.revision);
  assert.equal(blockMapFromAnswer({ state: 'done', details: map }, { page: map.page, revision: map.revision + 1 }), null);
  assert.equal(blockMapFromAnswer({ state: 'done', details: { blocks: [] } }), null);
  assert.equal(blockMapFromAnswer(null), null);
  assert.equal(await loadEditorBlockMap(undefined, map.page, map.revision), null);

  // Page writes refresh the map; reads and approvals do not.
  assert.equal(commandChangesBlockMap({ name: 'page.move_section_down', input: {} }), true);
  assert.equal(commandChangesBlockMap({ action: 'page.change_text', inputs: {} }), true);
  assert.equal(commandChangesBlockMap({ action: 'page.undo_revision', inputs: {} }), true);
  assert.equal(commandChangesBlockMap({ name: 'page.block_map', input: {} }), false);
  assert.equal(commandChangesBlockMap({ name: 'page.history', input: {} }), false);
  assert.equal(commandChangesBlockMap({ name: 'page.versions', input: {} }), false);
  assert.equal(commandChangesBlockMap({ action: 'approval.ask', inputs: {} }), false);
  assert.equal(commandAnswerAccepted({ state: 'done', details: { revision: 4 } }), true);
  assert.equal(commandAnswerAccepted({ ok: true, result: { state: 'done' } }), true);
  assert.equal(commandAnswerAccepted({ state: 'refused', message: 'No.' }), false);
  assert.equal(commandAnswerAccepted({ ok: false, message: 'No.' }), false);
  assert.equal(commandAnswerAccepted({ ok: true, result: { ok: false, message: 'No.' } }), false);
});

test('ICC-3: makeEditorSlots forwards run_command and the revision callback to the editor parts', () => {
  const runner = async () => ({ state: 'done' });
  const onRevision = (_revision: number) => {};
  const slots = makeEditorSlots();
  const selection = slots['editor-selection']!({
    page_ref: PAGE_REF,
    revision: REVISION,
    block_map: BLOCK_MAP,
    run_command: runner,
    on_revision: onRevision,
  }) as ReactElement<any>;
  assert.equal(selection.props.run_command, runner);
  assert.equal(selection.props.on_revision, onRevision);
  assert.equal(selection.props.block_map, BLOCK_MAP);

  const blocks = slots['editor-blocks']!({
    page_ref: PAGE_REF,
    revision: REVISION,
    block_map: BLOCK_MAP,
    selected_block_id: 'block_heading_1',
    run_command: runner,
    on_revision: onRevision,
  }) as ReactElement<any>;
  assert.equal(blocks.props.run_command, runner);
  assert.equal(blocks.props.on_revision, onRevision);
  assert.equal(blocks.props.selected_block_id, 'block_heading_1');

  const chooser = slots['editor-page-chooser']!({
    page_ref: PAGE_REF,
    revision: REVISION,
    run_command: runner,
    on_revision: onRevision,
  }) as ReactElement<any>;
  assert.equal(chooser.props.run_command, runner);
  assert.equal(chooser.props.on_load_revision, onRevision);

  const history = slots['editor-history']!({
    page_ref: PAGE_REF,
    revision: REVISION,
    run_command: runner,
    on_revision: onRevision,
  }) as ReactElement<any>;
  assert.equal(history.props.run_command, runner);
  assert.equal(history.props.on_revision_change, onRevision);

  const saved = slots['editor-saved-mark']!({ page_ref: PAGE_REF, revision: REVISION }) as React.ReactElement<any>;
  assert.deepEqual(saved.props, { page_ref: PAGE_REF, revision: REVISION });
});

test('ICC-3: EditorFrame passes the host runner and revision callback into its slot parts', () => {
  const seen: SeenSlot[] = [];
  const runner = async () => ({ state: 'done' });
  const revisions: number[] = [];
  const onRevision = (revision: number) => revisions.push(revision);
  renderEditor({
    block_map: BLOCK_MAP,
    selected_block_id: 'block_heading_1',
    run_command: runner,
    on_revision: onRevision,
    slots: makeSlots(seen),
  });
  for (const slot of ['editor-selection', 'editor-blocks', 'editor-page-chooser', 'editor-history']) {
    const call = seen.find((entry) => entry.slot === slot);
    assert.ok(call, `${slot} mounted`);
    assert.equal(call?.props.run_command, runner, `${slot} gets the host run_command`);
    assert.equal(typeof call?.props.on_revision, 'function', `${slot} follows the shown revision`);
    call?.props.on_revision(REVISION + 1);
  }
  assert.deepEqual(revisions, [REVISION + 1, REVISION + 1, REVISION + 1, REVISION + 1]);
  const savedMark = seen.find((entry) => entry.slot === 'editor-saved-mark');
  assert.deepEqual(savedMark?.props, { page_ref: PAGE_REF, revision: REVISION });

  // With the real slots, the overlays and top-bar parts are non-empty once the
  // block map is loaded.
  const realHtml = renderEditor({
    block_map: BLOCK_MAP,
    run_command: runner,
    on_revision: onRevision,
    slots: makeEditorSlots(),
  });
  assert.ok(realHtml.includes('data-component="editor-selection"'));
  assert.ok(realHtml.includes('data-slot="editor-blocks"'));
  assert.ok(realHtml.includes('data-page-chooser="true"'));
  assert.ok(realHtml.includes('data-history-controls="true"'));
});

test('ICC-3: EditorHost wires the command runner, block map load and revision refresh for /p', () => {
  const source = readFileSync(join(here, '../../src/app/p/[campaign]/[page]/editor-host.tsx'), 'utf8');
  assert.ok(source.includes('makeEditorCommandRunner'));
  assert.ok(source.includes('loadEditorBlockMap'));
  assert.ok(source.includes('block_map={blockMap}'));
  assert.ok(source.includes('run_command={runCommand}'));
  assert.ok(source.includes('on_revision={handleRevision}'));
  assert.ok(source.includes('blockMapRefresh'));
  assert.ok(source.includes('commandChangesBlockMap'));
  assert.ok(source.includes('slots={makeEditorSlots()}'));

  const html = renderToStaticMarkup(
    createElement(EditorHost, { campaign: 'run_demo_1', page: 'solo:A', revision: REVISION }),
  );
  assert.ok(html.includes('Opening your page'));
  assert.ok(html.includes('data-editor-loading="true"'));
  assert.ok(html.includes('data-revision="3"'));
});
