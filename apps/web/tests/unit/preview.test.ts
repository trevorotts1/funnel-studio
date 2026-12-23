import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ASK_PUBLISH_COMMAND,
  CHANGED_NEEDS_YES,
  DEVICE_WIDTHS,
  FORM_BLOCKED_TYPE,
  FORM_NOTICE,
  PREVIEW_ROUTE,
  TABLET_WIDTH,
  PHONE_WIDTH,
  buildPreviewUrl,
  deviceWidth,
  editorReducer,
  formGuardScript,
  frameKey,
  initialEditorState,
  isFormBlockedMessage,
  isSafeId,
  needsYesText,
  normalizeChecks,
  parsePreviewAddress,
  requestAskPublish,
  safeHttpsUrl,
  safePictureUrl,
  sandboxFor,
  type EditorPage,
  type PhaseOneCommand,
  type PreviewAddress,
} from '../../src/lib/preview';

const ADDRESS: PreviewAddress = {
  campaign_id: 'run_demo_1',
  page_id: 'page_demo_1',
  revision: 3,
};

const PAGE: EditorPage = { kind: 'stored', ...ADDRESS };

// ---------------------------------------------------------------------------
// F80-A1 — the previewed page cannot read the app: opaque origin sandbox,
// and a script inside the page is contained by it.
// ---------------------------------------------------------------------------

test('F80-A1: the locked frame gives the page an opaque origin with scripts only', () => {
  for (const mode of ['edit', 'preview'] as const) {
    const sandbox = sandboxFor(mode);
    assert.equal(sandbox, 'allow-scripts');
    for (const forbidden of [
      'allow-same-origin',
      'allow-top-navigation',
      'allow-top-navigation-by-user-activation',
      'allow-popups',
      'allow-popups-to-escape-sandbox',
      'allow-downloads',
      'allow-forms',
      'allow-modals',
    ]) {
      assert.ok(!sandbox.includes(forbidden), `${mode}: no ${forbidden}`);
    }
  }

  // Containment for a script inside the page: the only way out is one
  // message type with no payload, and only from the frame itself.
  assert.equal(isFormBlockedMessage({ type: FORM_BLOCKED_TYPE }, true), true);
  assert.equal(isFormBlockedMessage({ type: FORM_BLOCKED_TYPE }, false), false);
  assert.equal(isFormBlockedMessage({ type: 'fs80-other' }, true), false);
  assert.equal(isFormBlockedMessage(null, true), false);
  assert.equal(isFormBlockedMessage('fs80-form-blocked', true), false);

  const guard = formGuardScript();
  assert.ok(guard.includes('preventDefault()'), 'a submit inside the page is stopped');
  assert.ok(guard.includes(`"${FORM_BLOCKED_TYPE}"`), 'the guard names the one message');
  assert.ok(!guard.includes('fetch('), 'the guard sends nothing anywhere');
  assert.ok(!guard.includes('location'), 'the guard navigates nowhere');
  assert.ok(FORM_NOTICE.includes('nothing was sent'));
});

// ---------------------------------------------------------------------------
// F80-A4 — addressed by campaign, page and revision only; never a file path.
// ---------------------------------------------------------------------------

test('F80-A4: the preview address carries campaign, page and revision and no file path', () => {
  assert.equal(
    buildPreviewUrl(ADDRESS),
    `${PREVIEW_ROUTE}?campaign=run_demo_1&page=page_demo_1&revision=3`,
  );
  assert.deepEqual(
    parsePreviewAddress({ campaign: 'run_demo_1', page: 'page_demo_1', revision: '3' }),
    ADDRESS,
  );
  assert.deepEqual(
    parsePreviewAddress({ campaign: 'run_demo_1', page: 'page_demo_1', revision: 3 }),
    ADDRESS,
  );

  for (const bad of ['../secret', 'a/b', 'a\\b', '.hidden', 'page.html', 'page.htm', '', 'a b']) {
    assert.equal(isSafeId(bad), false, `id ${JSON.stringify(bad)} is refused`);
    assert.equal(
      buildPreviewUrl({ ...ADDRESS, page_id: bad }),
      null,
      `page ${JSON.stringify(bad)} makes no preview address`,
    );
    assert.equal(
      buildPreviewUrl({ ...ADDRESS, campaign_id: bad }),
      null,
      `campaign ${JSON.stringify(bad)} makes no preview address`,
    );
  }
  for (const badRevision of [0, -1, 1.5, 'abc', '1.5', '', null, undefined]) {
    assert.equal(parseRevisionOf(badRevision), null, `revision ${String(badRevision)} refused`);
  }
  function parseRevisionOf(value: unknown) {
    return parsePreviewAddress({ campaign: 'run_demo_1', page: 'page_demo_1', revision: value });
  }

  // The address has exactly three fields: no company, no path, nothing else.
  const url = buildPreviewUrl(ADDRESS);
  assert.ok(url);
  const parsed = new URL(url, 'https://example.com');
  assert.deepEqual([...parsed.searchParams.keys()].sort(), ['campaign', 'page', 'revision']);
  assert.ok(!url.includes('company'), 'the company is never sent by the browser');
  assert.ok(!/\.html?\b/.test(url), 'no file name in the address');
});

test('F80-A4: external page addresses must be https or a plain root path', () => {
  assert.equal(safeHttpsUrl('https://app.example.com/parents'), 'https://app.example.com/parents');
  assert.equal(safeHttpsUrl('http://app.example.com/parents'), null);
  assert.equal(safeHttpsUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpsUrl('/relative/path'), null);
  assert.equal(safePictureUrl('/api/files/pic_1'), '/api/files/pic_1');
  assert.equal(safePictureUrl('https://cdn.example.com/pic.png'), 'https://cdn.example.com/pic.png');
  assert.equal(safePictureUrl('/../secret'), null);
  assert.equal(safePictureUrl('data:text/html;base64,SGk='), null);
});

// ---------------------------------------------------------------------------
// F80-A2 — three widths, one revision; switching never reloads another
// revision or loses an unsaved change.
// ---------------------------------------------------------------------------

test('F80-A2: desktop, tablet 820 and phone 390 share one revision and one frame key', () => {
  assert.equal(TABLET_WIDTH, 820);
  assert.equal(PHONE_WIDTH, 390);
  assert.equal(deviceWidth('desktop'), null);
  assert.equal(deviceWidth('tablet'), 820);
  assert.equal(deviceWidth('phone'), 390);
  assert.deepEqual(DEVICE_WIDTHS, { desktop: null, tablet: 820, phone: 390 });

  let state = initialEditorState(ADDRESS, { unsaved: true });
  const key = frameKey(state.address);
  for (const device of ['tablet', 'phone', 'desktop'] as const) {
    state = editorReducer(state, { type: 'set_device', device });
    assert.equal(state.device, device);
    assert.equal(state.address.revision, 3, 'switching width keeps the revision');
    assert.equal(state.unsaved, true, 'switching width keeps the unsaved change');
    assert.equal(frameKey(state.address), key, 'the frame key never changes with width');
  }
  state = editorReducer(state, { type: 'set_mode', mode: 'preview' });
  assert.equal(frameKey(state.address), key, 'the frame key never changes with mode');
  assert.equal(state.unsaved, true);

  state = editorReducer(state, { type: 'mark_saved' });
  assert.equal(state.unsaved, false);
  assert.equal(
    editorReducer(state, { type: 'set_device', device: 'phone' }).address.revision,
    3,
  );
});

// ---------------------------------------------------------------------------
// F80-A6 — ask to publish queues approval.ask and nothing else; the page
// shows "changed, needs your yes" until the publish approval is decided.
// ---------------------------------------------------------------------------

test('F80-A6: ask to publish queues one approval.ask and the yes line clears on decision', async () => {
  const calls: PhaseOneCommand[] = [];
  const result = await requestAskPublish(PAGE, {
    run_command: (command) => {
      calls.push(command);
      return { ok: true };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1, 'exactly one command is queued');
  assert.deepEqual(calls[0], {
    action: ASK_PUBLISH_COMMAND,
    inputs: { page_ref: 'page_demo_1', revision: 3 },
    run_id: 'run_demo_1',
  });
  assert.equal(calls[0]?.action, 'approval.ask');

  const refusedCalls: PhaseOneCommand[] = [];
  const refused = await requestAskPublish(PAGE, {
    run_command: (command) => {
      refusedCalls.push(command);
      return { ok: false, message: 'The page was refused.' };
    },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, 'The page was refused.');
  assert.equal(refusedCalls.length, 1);

  const noCommand = await requestAskPublish(PAGE, {});
  assert.equal(noCommand.ok, false);
  assert.equal(noCommand.command, null);

  let state = initialEditorState(ADDRESS);
  assert.equal(needsYesText(state), null);
  state = editorReducer(state, { type: 'ask_publish_start' });
  assert.equal(state.publish, 'asking');
  state = editorReducer(state, { type: 'ask_publish_start' });
  assert.equal(state.publish, 'asking', 'a second ask while asking does nothing');
  state = editorReducer(state, { type: 'ask_publish_done' });
  assert.equal(needsYesText(state), CHANGED_NEEDS_YES);
  state = editorReducer(state, { type: 'ask_publish_start' });
  assert.equal(state.publish, 'waiting', 'a second ask while waiting does nothing');
  state = editorReducer(state, { type: 'publish_decided' });
  assert.equal(needsYesText(state), null, 'the line clears when decided');

  assert.equal(
    needsYesText(initialEditorState(ADDRESS), { kind: 'publish', status: 'pending' }),
    CHANGED_NEEDS_YES,
  );
  assert.equal(
    needsYesText(initialEditorState(ADDRESS), { kind: 'publish', status: 'approved' }),
    null,
  );
  assert.equal(
    needsYesText(initialEditorState(ADDRESS), { kind: 'plan_build', status: 'pending' }),
    null,
    'only a publish approval asks for the yes here',
  );
});

// ---------------------------------------------------------------------------
// F80-A7 — the checks button lists stored checks and look lines with their
// reasons, and changes nothing.
// ---------------------------------------------------------------------------

test('F80-A7: stored checks are listed with reasons and unknown fields are dropped', () => {
  const report = normalizeChecks({
    measured: [
      { check_name: 'Heading order', passed: true, detail: 'One heading', secret_value: 'x' },
      { check_name: 'Picture sizes', passed: false, detail: null },
      { check_name: 'Broken row', passed: 'yes' },
      'junk',
      { passed: true },
    ],
    look: [
      { line: 'Phone width headline fits', reason: 'Headline wraps to two lines' },
      'Desktop hero is clear',
      { line: '', reason: 'empty' },
      42,
    ],
    extra_field: 'never shown',
  });
  assert.deepEqual(report.measured, [
    { name: 'Heading order', passed: true, detail: 'One heading' },
    { name: 'Picture sizes', passed: false, detail: null },
  ]);
  assert.deepEqual(report.look, [
    { line: 'Phone width headline fits', reason: 'Headline wraps to two lines' },
    { line: 'Desktop hero is clear', reason: null },
  ]);
  assert.ok(!JSON.stringify(report).includes('secret_value'));
  assert.ok(!JSON.stringify(report).includes('never shown'));

  assert.deepEqual(normalizeChecks(null), { measured: [], look: [] });
  assert.deepEqual(normalizeChecks('nope'), { measured: [], look: [] });
  assert.deepEqual(normalizeChecks({}), { measured: [], look: [] });

  // Listing changes nothing: toggling the panel touches no other state.
  const before = initialEditorState(ADDRESS, { unsaved: true });
  const after = editorReducer(before, { type: 'toggle_checks' });
  assert.equal(after.checks_open, true);
  assert.equal(after.address.revision, 3);
  assert.equal(after.unsaved, true);
  assert.equal(after.publish, 'idle');
});
