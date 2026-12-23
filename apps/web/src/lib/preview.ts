// F80 — the page editor frame's preview address, devices, modes and checks (S6).
//
// The frame only: the top bar, the stored HTML of one revision inside a locked
// frame at three widths, and Edit/Preview modes. Selecting and changing things
// are F81/F82; versions and history are F83. The stored HTML is never placed
// in this app's own origin: the frame's src is F108's private preview route,
// addressed by campaign, page and revision only — never by a file path, and
// the company is never sent by the browser (F108 reads it from the session).

import { ID_PATTERN } from './contract/common';

export const PREVIEW_ROUTE = '/api/preview';
export const OPENING_LABEL = 'Opening your page';
export const BACK_LABEL = 'Back';
export const CHECKS_LABEL = 'Checks';
export const ASK_PUBLISH_LABEL = 'Ask to publish';
export const ASK_PUBLISH_COMMAND = 'approval.ask';
export const CHANGED_NEEDS_YES = 'Changed, needs your yes';
export const FORM_NOTICE = 'This would be sent — nothing was sent.';
export const FORM_BLOCKED_TYPE = 'fs80-form-blocked';
export const CONVERT_FLOW_ACTION = 'Open in Convert & Flow';
export const EDIT_LABEL = 'Edit';
export const PREVIEW_LABEL = 'Preview';

export type DeviceKind = 'desktop' | 'tablet' | 'phone';
export type EditorMode = 'edit' | 'preview';

export const DEVICES: readonly DeviceKind[] = ['desktop', 'tablet', 'phone'];
export const DEVICE_LABELS: Record<DeviceKind, string> = {
  desktop: 'Desktop',
  tablet: 'Tablet',
  phone: 'Phone',
};

// Tablet is 820 wide and phone 390 inside its drawn outline; desktop fills
// the middle panel (width null).
export const DEVICE_WIDTHS: Record<DeviceKind, number | null> = {
  desktop: null,
  tablet: 820,
  phone: 390,
};
export const TABLET_WIDTH = 820;
export const PHONE_WIDTH = 390;

export function deviceWidth(device: DeviceKind): number | null {
  return DEVICE_WIDTHS[device];
}

// ---------------------------------------------------------------------------
// The preview address (F80-A4)
// ---------------------------------------------------------------------------

export type PreviewAddress = {
  campaign_id: string;
  page_id: string;
  revision: number;
};

function isPathLike(value: string): boolean {
  return (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    value.startsWith('.') ||
    /\.html?$/.test(value.toLowerCase())
  );
}

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value) && !isPathLike(value);
}

export function parseRevision(value: unknown): number | null {
  const num = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof num === 'number' && Number.isInteger(num) && num >= 1 ? num : null;
}

export function parsePreviewAddress(input: {
  campaign?: unknown;
  page?: unknown;
  revision?: unknown;
}): PreviewAddress | null {
  const revision = parseRevision(input.revision);
  if (!isSafeId(input.campaign) || !isSafeId(input.page) || revision === null) return null;
  return { campaign_id: input.campaign, page_id: input.page, revision };
}

// The one address the editor asks F108 for: campaign, page and revision, and
// nothing else. No company, no file path, no secret.
export function buildPreviewUrl(address: PreviewAddress): string | null {
  if (!isSafeId(address.campaign_id) || !isSafeId(address.page_id)) return null;
  if (parseRevision(address.revision) === null) return null;
  const query = new URLSearchParams({
    campaign: address.campaign_id,
    page: address.page_id,
    revision: String(address.revision),
  });
  return `${PREVIEW_ROUTE}?${query.toString()}`;
}

// The frame element key: campaign, page and revision only. Switching the
// device or the mode never changes it, so the same revision stays loaded and
// an unsaved change is never thrown away by a reload (F80-A2).
export function frameKey(address: PreviewAddress): string {
  return `${address.campaign_id}:${address.page_id}:${address.revision}`;
}

// ---------------------------------------------------------------------------
// The locked frame (F80-A1, F80-A3)
// ---------------------------------------------------------------------------

// Scripts may run (the page's own buttons and links work, and F81's selection
// script can report by message), but the page gets an opaque origin: no
// allow-same-origin, so it cannot read this app's session, storage or pages,
// cannot navigate the top page, open popups, download or submit to anywhere
// outside itself. The stored HTML is loaded by src, never srcDoc.
export const PREVIEW_SANDBOX = 'allow-scripts';

export function sandboxFor(_mode: EditorMode): string {
  return PREVIEW_SANDBOX;
}

// The guard F108's preview copy carries: a submitted form is stopped, shows
// nothing was sent, and tells the app by one message with no form data in it.
export function formGuardScript(): string {
  return [
    'document.addEventListener("submit",function(e){',
    'e.preventDefault();e.stopPropagation();',
    `parent.postMessage({type:"${FORM_BLOCKED_TYPE}"},"*");`,
    '},true);',
  ].join('');
}

export function isFormBlockedMessage(data: unknown, fromFrame: boolean): boolean {
  if (!fromFrame || !data || typeof data !== 'object') return false;
  return (data as Record<string, unknown>).type === FORM_BLOCKED_TYPE;
}

// ---------------------------------------------------------------------------
// Pages: stored source here, or a picture from elsewhere (F80-A5)
// ---------------------------------------------------------------------------

export type StoredPage = PreviewAddress & { kind: 'stored' };

export type ExternalPage = {
  kind: 'external';
  campaign_id: string;
  page_id: string;
  picture_url: string | null;
  convert_and_flow_url: string | null;
};

export type EditorPage = StoredPage | ExternalPage;

export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

// A picture address for an external page: an https address, or a plain
// root-relative path with no file-path segments and no scheme.
export function safePictureUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.startsWith('/')) {
    return value.includes('..') || value.includes('\\') || value.includes(':') ? null : value;
  }
  return safeHttpsUrl(value);
}

// ---------------------------------------------------------------------------
// The checks button (F80-A7): stored results, shown and never changed
// ---------------------------------------------------------------------------

export type MeasuredCheck = { name: string; passed: boolean; detail: string | null };
export type LookLine = { line: string; reason: string | null };
export type ChecksReport = { measured: MeasuredCheck[]; look: LookLine[] };

function oneLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\r\n]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed.slice(0, 300) : null;
}

// Keeps only the stored result's words: unknown fields (and anything shaped
// like a value that must never be shown) are dropped, never carried through.
export function normalizeChecks(input: unknown): ChecksReport {
  const empty: ChecksReport = { measured: [], look: [] };
  if (!input || typeof input !== 'object') return empty;
  const record = input as Record<string, unknown>;
  const measured: MeasuredCheck[] = [];
  if (Array.isArray(record.measured)) {
    for (const item of record.measured) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const name = oneLine(row.check_name ?? row.name);
      if (!name || typeof row.passed !== 'boolean') continue;
      measured.push({ name, passed: row.passed, detail: oneLine(row.detail) });
    }
  }
  const look: LookLine[] = [];
  if (Array.isArray(record.look)) {
    for (const item of record.look) {
      if (typeof item === 'string') {
        const line = oneLine(item);
        if (line) look.push({ line, reason: null });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const line = oneLine(row.line ?? row.text);
      if (!line) continue;
      look.push({ line, reason: oneLine(row.reason) });
    }
  }
  return { measured, look };
}

export const CHECK_PASSED = 'Passed';
export const CHECK_FAILED = 'Not passed';

// ---------------------------------------------------------------------------
// Ask to publish (F80-A6): queues phase one's ask-for-yes and nothing else
// ---------------------------------------------------------------------------

export type PhaseOneCommand = {
  action: string;
  inputs: Record<string, unknown>;
  run_id?: string;
};

export function askPublishCommand(page: StoredPage): PhaseOneCommand {
  return {
    action: ASK_PUBLISH_COMMAND,
    inputs: { page_ref: page.page_id, revision: page.revision },
    run_id: page.campaign_id,
  };
}

export type AskPublishDeps = {
  run_command?: (command: PhaseOneCommand) => Promise<unknown> | unknown;
};

export type AskPublishResult = {
  ok: boolean;
  message: string | null;
  command: PhaseOneCommand | null;
};

function refusalOf(answer: unknown): string | null {
  if (!answer || typeof answer !== 'object') return null;
  const record = answer as Record<string, unknown>;
  if (record.ok === false || record.state === 'refused' || record.state === 'failed') {
    return typeof record.message === 'string' && record.message.length > 0
      ? record.message
      : 'That did not work.';
  }
  return null;
}

export async function requestAskPublish(
  page: StoredPage,
  deps: AskPublishDeps,
): Promise<AskPublishResult> {
  if (!deps.run_command) {
    return { ok: false, message: 'Ask to publish is not available here.', command: null };
  }
  const command = askPublishCommand(page);
  try {
    const refused = refusalOf(await deps.run_command(command));
    return { ok: refused === null, message: refused, command };
  } catch {
    return { ok: false, message: 'That did not work.', command };
  }
}

// ---------------------------------------------------------------------------
// Editor state: device, mode, checks, notice, publish (F80-A2, A3, A6, A7)
// ---------------------------------------------------------------------------

export type PublishState = 'idle' | 'asking' | 'waiting' | 'error';

export type EditorState = {
  address: PreviewAddress;
  device: DeviceKind;
  mode: EditorMode;
  checks_open: boolean;
  form_notice: boolean;
  publish: PublishState;
  publish_error: string | null;
  unsaved: boolean;
};

export type EditorAction =
  | { type: 'set_device'; device: DeviceKind }
  | { type: 'set_mode'; mode: EditorMode }
  | { type: 'toggle_checks' }
  | { type: 'form_blocked' }
  | { type: 'clear_form_notice' }
  | { type: 'mark_unsaved' }
  | { type: 'mark_saved' }
  | { type: 'set_address'; address: PreviewAddress }
  | { type: 'ask_publish_start' }
  | { type: 'ask_publish_done' }
  | { type: 'ask_publish_failed'; message: string }
  | { type: 'publish_decided' };

export function initialEditorState(
  address: PreviewAddress,
  initial: Partial<EditorState> = {},
): EditorState {
  const defined = Object.fromEntries(
    Object.entries(initial).filter(([, value]) => value !== undefined),
  ) as Partial<EditorState>;
  return {
    address,
    device: 'desktop',
    mode: 'edit',
    checks_open: false,
    form_notice: false,
    publish: 'idle',
    publish_error: null,
    unsaved: false,
    ...defined,
  };
}

// Switching device or mode touches only that choice: the address, the loaded
// revision and any unsaved change stay exactly as they were.
export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'set_device':
      return DEVICES.includes(action.device) ? { ...state, device: action.device } : state;
    case 'set_mode':
      return action.mode === 'edit' || action.mode === 'preview'
        ? { ...state, mode: action.mode, form_notice: false }
        : state;
    case 'toggle_checks':
      return { ...state, checks_open: !state.checks_open };
    case 'form_blocked':
      return state.form_notice ? state : { ...state, form_notice: true };
    case 'clear_form_notice':
      return { ...state, form_notice: false };
    case 'mark_unsaved':
      return { ...state, unsaved: true };
    case 'mark_saved':
      return { ...state, unsaved: false };
    case 'set_address':
      return { ...state, address: action.address };
    case 'ask_publish_start':
      return state.publish === 'waiting' || state.publish === 'asking'
        ? state
        : { ...state, publish: 'asking', publish_error: null };
    case 'ask_publish_done':
      return { ...state, publish: 'waiting', publish_error: null };
    case 'ask_publish_failed':
      return { ...state, publish: 'error', publish_error: action.message };
    case 'publish_decided':
      return { ...state, publish: 'idle', publish_error: null };
    default:
      return state;
  }
}

// "Changed, needs your yes" from the asking state or from a pending publish
// approval; it clears the moment that approval is decided.
export function needsYesText(
  state: EditorState,
  publishApproval?: { kind: string; status: string } | null,
): string | null {
  const pendingPublish = publishApproval?.kind === 'publish' && publishApproval.status === 'pending';
  return state.publish === 'waiting' || pendingPublish ? CHANGED_NEEDS_YES : null;
}
