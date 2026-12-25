// F80 — the page editor frame's rules: the private preview address, its locked
// answer, the three widths and two modes, the stored checks and the ask to
// publish. The editor asks F108's preview route by campaign, page and revision
// and never by a file path; the company always comes from the session.

import { z } from 'zod';
import {
  ID_PATTERN,
  approvalRequestSchema,
  approvalSchema,
  httpsUrlSchema,
  idSchema,
  lineSchema,
  revisionSchema,
  type BlockMap,
} from './contract';
import { COLOURS } from '../components/ui/tokens';
import { apiFetch } from './auth/client';
import { SESSION_HEADER } from './auth/session-constants';
import { NEW_CHAT_HREF, chatHref } from './chats';

export type { BlockMap };

// ---------------------------------------------------------------------------
// Constants from S6 (F80 entry)
// ---------------------------------------------------------------------------

export const PREVIEW_ROUTE = '/api/preview';

export const DEVICES = ['desktop', 'tablet', 'phone'] as const;
export type EditorDevice = (typeof DEVICES)[number];
export const DEVICE_LABELS: Record<EditorDevice, string> = {
  desktop: 'Desktop',
  tablet: 'Tablet',
  phone: 'Phone',
};
export const DEFAULT_DEVICE: EditorDevice = 'desktop';
export const TABLET_WIDTH = 820;
export const PHONE_WIDTH = 390;
export const DEVICE_WIDTHS: Record<EditorDevice, number | null> = {
  desktop: null,
  tablet: TABLET_WIDTH,
  phone: PHONE_WIDTH,
};

export const EDITOR_MODES = ['edit', 'preview'] as const;
export type EditorMode = (typeof EDITOR_MODES)[number];
export const DEFAULT_MODE: EditorMode = 'edit';
export const MODE_LABELS: Record<EditorMode, string> = { edit: 'Edit', preview: 'Preview' };

export const OPENING_PAGE_LABEL = 'Opening your page';
export const BACK_LABEL = 'Back to the conversation';
export const BACK_TEXT = 'Back';
export const ASK_TO_PUBLISH_LABEL = 'Ask to publish';
export const ASKING_LABEL = 'Asking...';
export const NEEDS_YES_LINE = 'changed, needs your yes';
export const OPEN_IN_CONVERT_AND_FLOW_LABEL = 'Open in Convert & Flow';
export const OPEN_WEB_ADDRESS_LABEL = "Open the page's web address";
export const NO_CHECKS_LINE = 'No stored checks for this revision.';
export const PAGE_LOAD_FAILED_TITLE = 'This page could not be loaded';

// ---------------------------------------------------------------------------
// F80-A4 — the preview address, addressed by campaign, page and revision
// ---------------------------------------------------------------------------

export class PreviewAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreviewAddressError';
  }
}

// The same opaque id rule F108's preview route accepts: no slash, no dot-dot,
// no leading dot and no HTML file name. A path or file can never be addressed.
export function isSafePreviewId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ID_PATTERN.test(value) &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('..') &&
    !value.startsWith('.') &&
    !/\.html?$/i.test(value)
  );
}

export type PreviewAddress = {
  campaign: string;
  page: string;
  revision: number;
};

export function previewAddress(input: {
  campaign: unknown;
  page: unknown;
  revision: unknown;
}): PreviewAddress {
  if (!isSafePreviewId(input.campaign)) throw new PreviewAddressError('The campaign reference is not valid.');
  if (!isSafePreviewId(input.page)) throw new PreviewAddressError('The page reference is not valid.');
  const revision = revisionSchema.safeParse(input.revision);
  if (!revision.success) throw new PreviewAddressError('The page revision is not valid.');
  return { campaign: input.campaign, page: input.page, revision: revision.data };
}

export function previewPath(address: PreviewAddress): string {
  const valid = previewAddress(address);
  const query = new URLSearchParams({
    campaign: valid.campaign,
    page: valid.page,
    revision: String(valid.revision),
  });
  return `${PREVIEW_ROUTE}?${query.toString()}`;
}

export type EditorAddressInput = {
  page_ref?: string | null;
  campaign?: string | null;
  page?: string | null;
  revision?: number | null;
};

export type EditorAddress = {
  page_ref: string;
  campaign: string;
  page: string;
  revision: number;
};

export function pageRefFor(campaign: string, page: string): string {
  return page.startsWith(`${campaign}:`) ? page : `${campaign}:${page}`;
}

export function splitPageRef(pageRef: string): { campaign: string; page: string } {
  const at = pageRef.indexOf(':');
  if (at <= 0 || at === pageRef.length - 1) return { campaign: pageRef, page: pageRef };
  return { campaign: pageRef.slice(0, at), page: pageRef.slice(at + 1) };
}

// The route gives campaign and page; the editor-frame slot gives page_ref and
// revision. Either way the shown page has one opaque id and one preview address.
export function resolveEditorAddress(input: EditorAddressInput): EditorAddress {
  const revision = input.revision ?? 1;
  const campaignIn = typeof input.campaign === 'string' ? input.campaign.trim() : '';
  const pageIn = typeof input.page === 'string' ? input.page.trim() : '';
  const refIn = typeof input.page_ref === 'string' ? input.page_ref.trim() : '';
  if (campaignIn && pageIn) {
    const valid = previewAddress({ campaign: campaignIn, page: pageIn, revision });
    const pageRef = refIn || pageRefFor(valid.campaign, valid.page);
    if (!isSafePreviewId(pageRef)) throw new PreviewAddressError('The page reference is not valid.');
    return { page_ref: pageRef, campaign: valid.campaign, page: valid.page, revision: valid.revision };
  }
  if (refIn) {
    if (!isSafePreviewId(refIn)) throw new PreviewAddressError('The page reference is not valid.');
    const parts = splitPageRef(refIn);
    const campaign = campaignIn || parts.campaign;
    const page = pageIn || parts.page;
    const valid = previewAddress({ campaign, page, revision });
    return { page_ref: refIn, campaign: valid.campaign, page: valid.page, revision: valid.revision };
  }
  throw new PreviewAddressError('No page was named.');
}

export function parseRevisionParam(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value;
  if (typeof value === 'string' && /^\d{1,9}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return 1;
}

export function editorBackHref(chatId?: string | null): string {
  return typeof chatId === 'string' && idSchema.safeParse(chatId).success ? chatHref(chatId) : NEW_CHAT_HREF;
}

// ---------------------------------------------------------------------------
// F80-A4 — the preview request and its answer
// ---------------------------------------------------------------------------

// Inside Command Center's frame the session rides in memory as the header F96
// uses and no cookie is sent; as a top page the first-party cookie is sent and
// no cookie is read or written here. The company is never sent: F108 takes it
// from the session.
export function previewRequestInit(sessionToken?: string | null): RequestInit {
  const token = typeof sessionToken === 'string' && sessionToken.trim().length > 0 ? sessionToken.trim() : null;
  const headers: Record<string, string> = { accept: 'text/html' };
  if (token) headers[SESSION_HEADER] = token;
  return {
    method: 'GET',
    cache: 'no-store',
    credentials: token ? 'omit' : 'same-origin',
    headers,
  };
}

export type PreviewLoadResult = { ok: true; html: string } | { ok: false; reason: string };

async function failureReason(response: Response): Promise<string> {
  let message = '';
  try {
    const data = (await response.json()) as unknown;
    if (data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string') {
      message = (data as { message: string }).message.trim();
    }
  } catch {
    // not a JSON refusal
  }
  if (message.length > 0 && message.length <= 300) return message;
  if (response.status === 401 || response.status === 403) return 'Sign in again to open this page.';
  if (response.status === 404) return 'This page could not be found.';
  if (response.status === 503) return 'The preview is not available right now.';
  return 'The page could not be loaded right now.';
}

export async function loadPreviewHtml(
  address: PreviewAddress,
  options: { fetchImpl?: typeof fetch; sessionToken?: string | null } = {},
): Promise<PreviewLoadResult> {
  let path: string;
  try {
    path = previewPath(address);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error && error.message ? error.message : 'The page reference is not valid.',
    };
  }
  const fetchImpl = options.fetchImpl ?? apiFetch;
  let response: Response;
  try {
    response = await fetchImpl(path, previewRequestInit(options.sessionToken));
  } catch {
    return { ok: false, reason: 'The preview could not be opened right now.' };
  }
  if (!response.ok) return { ok: false, reason: await failureReason(response) };
  let html = '';
  try {
    html = await response.text();
  } catch {
    return { ok: false, reason: 'The preview could not be opened right now.' };
  }
  if (html.trim().length === 0) return { ok: false, reason: 'This page has no stored source.' };
  return { ok: true, html };
}

// ---------------------------------------------------------------------------
// F80-A1 and F80-A3 — the locked frame and the preview copy
// ---------------------------------------------------------------------------

// The iframe's sandbox: scripts run (so the page's own buttons and F81's
// selection script work) with an opaque origin. Same-origin, top navigation,
// forms, popups, modals and downloads stay blocked.
export const PREVIEW_SANDBOX_TOKENS = ['allow-scripts'] as const;
export const PREVIEW_SANDBOX = PREVIEW_SANDBOX_TOKENS.join(' ');
export const PREVIEW_SANDBOX_FORBIDDEN = [
  'allow-same-origin',
  'allow-forms',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-popups',
  'allow-modals',
  'allow-pointer-lock',
  'allow-downloads',
] as const;

export const PREVIEW_FORM_BLOCKED_TYPE = 'fs80-form-blocked';
export const PREVIEW_FORM_MESSAGE = 'this would be sent';

// The page's own style and inline script stay inline; nothing external loads
// and no connection or form submission can leave the frame.
export function previewCsp(): string {
  return [
    "default-src 'none'",
    "img-src data: https: blob:",
    "style-src 'unsafe-inline'",
    "script-src 'unsafe-inline'",
    "font-src data:",
    "media-src data: https:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
  ].join('; ');
}

export function previewCspMeta(): string {
  return `<meta http-equiv="Content-Security-Policy" content="${previewCsp()}"><meta name="robots" content="noindex, nofollow">`;
}

// A submitted form never leaves the preview: the default is stopped and the
// page says "this would be sent". The parent is told with a fixed message so
// the editor can show the same line; no network call exists in this script.
export const PREVIEW_FORM_GUARD_SCRIPT = [
  '(function(){',
  'var shown=false;',
  'function show(){if(shown)return;shown=true;var n=document.createElement("div");',
  'n.setAttribute("role","status");n.setAttribute("data-preview-form-notice","true");',
  `n.textContent=${JSON.stringify(PREVIEW_FORM_MESSAGE)};`,
  `n.style.cssText="position:fixed;left:0;right:0;bottom:0;padding:10px 14px;font:13px/1.4 system-ui,sans-serif;background-color:${COLOURS.dark.panel};color:${COLOURS.dark.ink};border-top:1px solid currentColor;z-index:2147483647;";`,
  '(document.body||document.documentElement).appendChild(n);}',
  'document.addEventListener("submit",function(e){e.preventDefault();e.stopPropagation();show();',
  `try{parent.postMessage({type:${JSON.stringify(PREVIEW_FORM_BLOCKED_TYPE)},message:${JSON.stringify(PREVIEW_FORM_MESSAGE)}},"*");}catch(err){}},true);`,
  '})();',
].join('');

// Preview mode only. The locked frame has no allow-forms, so the browser itself
// never fires "submit": a pressed submit button hands the guard above its event.
// A "#" link would load the app's own address into the frame, so it scrolls here.
export const PREVIEW_CLICK_SCRIPT = [
  'document.addEventListener("click",function(e){',
  'if(e.defaultPrevented||!e.target||!e.target.closest)return;',
  'var b=e.target.closest("button,input");',
  'if(b&&b.form&&(b.type==="submit"||b.type==="image")){e.preventDefault();var f=b.form;',
  'if(f.noValidate||b.formNoValidate||f.reportValidity())f.dispatchEvent(new SubmitEvent("submit",{bubbles:true,cancelable:true,submitter:b}));return;}',
  'var a=e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href").trim();',
  'if(/^([a-z][a-z0-9+.-]*:|\\/\\/)/i.test(h))return;e.preventDefault();if(h.charAt(0)!=="#")return;',
  'var id=h.slice(1);try{id=decodeURIComponent(id);}catch(err){}var t=id?document.getElementById(id)||document.getElementsByName(id)[0]:null;',
  'if(t)t.scrollIntoView();else if(!id||id.toLowerCase()==="top")window.scrollTo(0,0);});',
].join('');

function scriptTag(script: string): string {
  return `<script>${script.replace(/<\/script/gi, '<\\/script')}</script>`;
}

function insertHeadMeta(html: string, meta: string): string {
  const lower = html.toLowerCase();
  const headAt = lower.indexOf('<head');
  if (headAt !== -1) {
    const end = html.indexOf('>', headAt);
    if (end !== -1) return `${html.slice(0, end + 1)}${meta}${html.slice(end + 1)}`;
  }
  const htmlAt = lower.indexOf('<html');
  if (htmlAt !== -1) {
    const end = html.indexOf('>', htmlAt);
    if (end !== -1) return `${html.slice(0, end + 1)}<head>${meta}</head>${html.slice(end + 1)}`;
  }
  return `${meta}${html}`;
}

function insertBeforeBodyClose(html: string, tags: string): string {
  const lower = html.toLowerCase();
  const bodyClose = lower.lastIndexOf('</body>');
  if (bodyClose !== -1) return `${html.slice(0, bodyClose)}${tags}${html.slice(bodyClose)}`;
  const htmlClose = lower.lastIndexOf('</html>');
  if (htmlClose !== -1) return `${html.slice(0, htmlClose)}${tags}${html.slice(htmlClose)}`;
  return `${html}${tags}`;
}

// The preview copy: the stored HTML plus the containment policy, the form
// guard when the route has not added one, and (in Edit mode only) the
// selection script F81 supplies. The stored file is never changed.
export function buildPreviewDocument(
  sourceHtml: string,
  options: { mode: EditorMode; selection_script?: string | null },
): string {
  if (typeof sourceHtml !== 'string' || sourceHtml.trim().length === 0) return '';
  const scripts: string[] = [];
  if (!sourceHtml.includes(PREVIEW_FORM_BLOCKED_TYPE)) scripts.push(PREVIEW_FORM_GUARD_SCRIPT);
  if (options.mode === 'preview') scripts.push(PREVIEW_CLICK_SCRIPT);
  if (
    options.mode === 'edit' &&
    typeof options.selection_script === 'string' &&
    options.selection_script.trim().length > 0
  ) {
    scripts.push(options.selection_script);
  }
  const withMeta = insertHeadMeta(sourceHtml, previewCspMeta());
  return scripts.length > 0 ? insertBeforeBodyClose(withMeta, scripts.map(scriptTag).join('')) : withMeta;
}

export type PreviewMessageAction = { type: 'preview_message'; kind: 'form_blocked' };

export function previewMessageAction(data: unknown): PreviewMessageAction | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if ((data as { type?: unknown }).type !== PREVIEW_FORM_BLOCKED_TYPE) return null;
  return { type: 'preview_message', kind: 'form_blocked' };
}

// ---------------------------------------------------------------------------
// F80-A2 — device and mode state; switching width changes only the width
// ---------------------------------------------------------------------------

export type PreviewStatus = 'loading' | 'ready' | 'failed';

export type EditorState = {
  device: EditorDevice;
  mode: EditorMode;
  revision: number;
  status: PreviewStatus;
  html: string | null;
  reason: string | null;
  frame_loaded: boolean;
  unsaved: boolean;
  form_notice: string | null;
  asking: boolean;
  asked_revision: number | null;
  asked_status: 'pending' | 'approved' | null;
  ask_error: string | null;
};

export type EditorAction =
  | { type: 'set_device'; device: EditorDevice }
  | { type: 'set_mode'; mode: EditorMode }
  | { type: 'mark_unsaved'; unsaved?: boolean }
  | { type: 'preview_loading'; revision?: number }
  | { type: 'preview_loaded'; html: string }
  | { type: 'preview_failed'; reason: string }
  | { type: 'frame_loaded' }
  | { type: 'preview_message'; kind: 'form_blocked' }
  | { type: 'clear_form_notice' }
  | { type: 'ask_started' }
  | { type: 'ask_finished'; ok: boolean; message?: string | null; approved?: boolean }
  | { type: 'show_revision'; revision: number };

export function initialEditorState(partial: Partial<EditorState> = {}): EditorState {
  const html = partial.html ?? null;
  const status = partial.status ?? (html ? 'ready' : 'loading');
  return {
    device: partial.device ?? DEFAULT_DEVICE,
    mode: partial.mode ?? DEFAULT_MODE,
    revision: partial.revision ?? 1,
    status,
    html,
    reason: partial.reason ?? null,
    frame_loaded: partial.frame_loaded ?? (status === 'ready' && html !== null),
    unsaved: partial.unsaved ?? false,
    form_notice: partial.form_notice ?? null,
    asking: partial.asking ?? false,
    asked_revision: partial.asked_revision ?? null,
    asked_status: partial.asked_status ?? null,
    ask_error: partial.ask_error ?? null,
  };
}

export const INITIAL_EDITOR_STATE: EditorState = initialEditorState();

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'set_device':
      // Only the width changes: revision, preview copy, mode and an unsaved
      // change all stay exactly as they were.
      if (action.device === state.device) return state;
      return { ...state, device: action.device };
    case 'set_mode':
      if (action.mode === state.mode) return state;
      return { ...state, mode: action.mode, form_notice: null };
    case 'mark_unsaved':
      return { ...state, unsaved: action.unsaved ?? true };
    case 'preview_loading':
      return {
        ...state,
        revision: action.revision ?? state.revision,
        status: 'loading',
        html: null,
        reason: null,
        frame_loaded: false,
        form_notice: null,
        asked_status: null,
        ask_error: null,
      };
    case 'preview_loaded':
      return {
        ...state,
        status: 'ready',
        html: action.html,
        reason: null,
        frame_loaded: false,
        form_notice: null,
      };
    case 'preview_failed':
      return { ...state, status: 'failed', html: null, reason: action.reason, frame_loaded: false };
    case 'frame_loaded':
      return state.frame_loaded ? state : { ...state, frame_loaded: true };
    case 'preview_message':
      return action.kind === 'form_blocked' ? { ...state, form_notice: PREVIEW_FORM_MESSAGE } : state;
    case 'clear_form_notice':
      return state.form_notice === null ? state : { ...state, form_notice: null };
    case 'ask_started':
      return { ...state, asking: true, ask_error: null };
    case 'ask_finished':
      if (!action.ok) {
        return {
          ...state,
          asking: false,
          ask_error: action.message && action.message.length > 0 ? action.message : 'That did not work.',
        };
      }
      return {
        ...state,
        asking: false,
        ask_error: null,
        asked_revision: state.revision,
        asked_status: action.approved ? 'approved' : 'pending',
      };
    case 'show_revision':
      if (action.revision === state.revision) return state;
      return {
        ...state,
        revision: action.revision,
        status: 'loading',
        html: null,
        reason: null,
        frame_loaded: false,
        form_notice: null,
        asked_status: null,
        ask_error: null,
      };
    default:
      return state;
  }
}

export function deviceWidth(device: EditorDevice): number | 'full' {
  const width = DEVICE_WIDTHS[device];
  return width === null ? 'full' : width;
}

// ---------------------------------------------------------------------------
// F80-A5 — a page with no stored source
// ---------------------------------------------------------------------------

export type EditorPageInfo = {
  name: string;
  address: string;
  has_source: boolean;
  picture_src?: string | null;
  picture_taken_at?: string | null;
  convert_and_flow_url?: string | null;
};

export function shouldLoadPreview(pageInfo?: EditorPageInfo | null): boolean {
  return pageInfo?.has_source !== false;
}

export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  return httpsUrlSchema.safeParse(trimmed).success ? trimmed : null;
}

// A stored picture is either an https address or F108's signed same-origin
// file link. Anything else (javascript:, data:, a path) is not a picture here.
export function safePictureSrc(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const src = value.trim();
  if (src.length === 0 || src.length > 2048 || /\s/.test(src)) return null;
  if (httpsUrlSchema.safeParse(src).success) return src;
  if (/^\/api\/files\/(?:[A-Za-z0-9._-]|%3A){1,200}(?:\?[A-Za-z0-9_.~%&=-]{1,1000})?$/.test(src)) return src;
  return null;
}

// ---------------------------------------------------------------------------
// F80-A6 — Ask to publish and "changed, needs your yes"
// ---------------------------------------------------------------------------

export type Approval = z.infer<typeof approvalSchema>;
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

export type EditorCommand = {
  action: 'approval.ask';
  inputs: { request: ApprovalRequest };
  target: { kind: 'page'; id: string };
  run_id?: string;
};

export class PublishRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublishRequestError';
  }
}

type PublishTemplate = ApprovalRequest | Approval | null | undefined;

function templateRequest(template: PublishTemplate): ApprovalRequest | null {
  if (!template || typeof template !== 'object') return null;
  if ('request' in template && template.request && typeof template.request === 'object') {
    return template.request as ApprovalRequest;
  }
  return template as ApprovalRequest;
}

// The editor binds the stored publish plan to the page and revision shown. The
// object, kind, action and null amount are never taken from the browser input.
export function buildAskToPublishRequest(input: {
  page_ref: string;
  revision: number;
  template?: PublishTemplate;
}): ApprovalRequest {
  const source = templateRequest(input.template);
  if (!source) throw new PublishRequestError('The publish details are not stored yet.');
  if ('kind' in source && source.kind !== 'publish') {
    throw new PublishRequestError('Only a publish approval can be asked for here.');
  }
  const candidate = {
    kind: 'publish',
    action: 'page.publish',
    object: { kind: 'page', id: input.page_ref, revision: input.revision },
    plan: source.plan,
    audience: source.audience,
    amount: null,
    expires_at: source.expires_at,
    undo: source.undo,
  };
  const parsed = approvalRequestSchema.safeParse(candidate);
  if (!parsed.success) throw new PublishRequestError('The publish request is not ready.');
  return parsed.data;
}

// Convert & Flow shows a page to everyone as soon as its funnel has a domain, so that choice is part of this yes.
export const DOMAIN_WORDS =
  'If its funnel in Convert & Flow has no domain yet, you choose one in the same step. From then on anyone can open every page of that funnel.';
export const FIRST_UNDO = 'The first time, empty the Domain field of the funnel instead, and it has no public address.';

const PUBLISH_ASK_DAYS = 7; // as long as the engine lets a yes stand

// No publish plan is stored for a page, so the app writes its words, as F84 does for a quiz.
export function publishRequestForPage(input: {
  page_ref: string;
  revision: number;
  page_info?: EditorPageInfo | null;
  now_ms?: number;
}): ApprovalRequest {
  const name = (input.page_info?.name || input.page_ref).slice(0, 200);
  const expires = (input.now_ms ?? Date.now()) + PUBLISH_ASK_DAYS * 86_400_000;
  return {
    kind: 'publish',
    action: 'page.publish',
    object: { kind: 'page', id: input.page_ref, revision: input.revision },
    plan: `Publish the page ${name} at revision ${input.revision}. ${DOMAIN_WORDS}`,
    audience: `Everyone who visits the page ${name}.`,
    amount: null,
    expires_at: new Date(expires).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    undo: `The version that was live before can be put back. ${FIRST_UNDO}`,
  };
}

export function askToPublishCommand(input: {
  page_ref: string;
  revision: number;
  campaign?: string | null;
  template?: PublishTemplate;
}): EditorCommand {
  const request = buildAskToPublishRequest(input);
  const command: EditorCommand = {
    action: 'approval.ask',
    inputs: { request },
    target: { kind: 'page', id: request.object.id },
  };
  if (typeof input.campaign === 'string' && input.campaign.length > 0) command.run_id = input.campaign;
  return command;
}

export function commandRefusal(answer: unknown): string | null {
  if (!answer || typeof answer !== 'object') return null;
  const record = answer as Record<string, unknown>;
  if (record.ok === false) {
    return typeof record.message === 'string' && record.message.length > 0 ? record.message : 'That did not work.';
  }
  if (typeof record.state === 'string' && record.state !== 'done') {
    return typeof record.message === 'string' && record.message.length > 0 ? record.message : 'That did not work.';
  }
  return null;
}

export type AskOutcome = {
  ok: boolean;
  command: EditorCommand | null;
  message: string | null;
  status: 'pending' | 'approved' | null;
};

function approvalAskStatus(answer: unknown): 'pending' | 'approved' {
  if (!answer || typeof answer !== 'object') return 'pending';
  const record = answer as { details?: unknown; status?: unknown };
  const details =
    record.details && typeof record.details === 'object'
      ? (record.details as { status?: unknown })
      : null;
  if (details?.status === 'approved' || record.status === 'approved') return 'approved';
  return 'pending';
}

// One call to the host's command runner and nothing else: no approval record
// is written here, no publishing command is sent and the yes is never decided.
export async function queueAskToPublish(deps: {
  page_ref: string;
  revision: number;
  campaign?: string | null;
  template?: PublishTemplate;
  run_command?: (command: EditorCommand) => Promise<unknown> | unknown;
}): Promise<AskOutcome> {
  let command: EditorCommand;
  try {
    command = askToPublishCommand(deps);
  } catch (error) {
    return {
      ok: false,
      command: null,
      message: error instanceof Error && error.message ? error.message : 'The publish request is not ready.',
      status: null,
    };
  }
  if (!deps.run_command) {
    return { ok: false, command: null, message: 'Asking to publish needs the campaign.', status: null };
  }
  try {
    const answer = await deps.run_command(command);
    const refused = commandRefusal(answer);
    return refused === null
      ? { ok: true, command, message: null, status: approvalAskStatus(answer) }
      : { ok: false, command, message: refused, status: null };
  } catch (error) {
    return {
      ok: false,
      command,
      message: error instanceof Error && error.message ? error.message : 'That did not work.',
      status: null,
    };
  }
}

export const PUBLISH_STATUS_WORDS: Record<string, string> = {
  approved: 'approved',
  changes_requested: 'changes requested',
  revoked: 'revoked',
  superseded: 'superseded',
  expired: 'expired',
};

export function currentPublishApproval(
  approval: Approval | null | undefined,
  page_ref: string,
  revision: number,
): Approval | null {
  if (!approval) return null;
  const parsed = approvalSchema.safeParse(approval);
  if (!parsed.success) return null;
  const value = parsed.data;
  if (value.request.kind !== 'publish') return null;
  if (value.request.object.kind !== 'page' || value.request.object.id !== page_ref) return null;
  if (value.request.object.revision !== revision) return null;
  return value;
}

export type PublishBanner = {
  kind: 'needs_yes' | 'waiting' | 'approved' | 'decided' | 'none';
  text: string | null;
  waiting: boolean;
  ask_visible: boolean;
  ask_disabled: boolean;
};

// The page shows "changed, needs your yes" while it is a draft whose publish
// approval is not yet decided. A pending ask stays waiting; a decided approval
// replaces the line with the stored decision, and the phrase is gone.
export function publishBanner(input: {
  approval?: Approval | null;
  page_ref: string;
  revision: number;
  is_draft?: boolean;
  asked_revision?: number | null;
  asked_status?: 'pending' | 'approved' | null;
}): PublishBanner {
  const current = currentPublishApproval(input.approval, input.page_ref, input.revision);
  const alreadyLive = current !== null && current.status === 'approved';
  const draft = input.is_draft ?? !alreadyLive;
  if (!draft) {
    return { kind: 'none', text: null, waiting: false, ask_visible: false, ask_disabled: true };
  }
  if (current) {
    if (current.status === 'pending') {
      return { kind: 'waiting', text: NEEDS_YES_LINE, waiting: true, ask_visible: true, ask_disabled: true };
    }
    const words = PUBLISH_STATUS_WORDS[current.status] ?? current.status;
    return {
      kind: current.status === 'approved' ? 'approved' : 'decided',
      text: `Publish approval: ${words}`,
      waiting: false,
      ask_visible: true,
      ask_disabled: false,
    };
  }
  if (input.asked_revision === input.revision) {
    if (input.asked_status === 'approved') {
      return {
        kind: 'approved',
        text: 'Publish approval: approved',
        waiting: false,
        ask_visible: false,
        ask_disabled: true,
      };
    }
    return { kind: 'waiting', text: NEEDS_YES_LINE, waiting: true, ask_visible: true, ask_disabled: true };
  }
  return { kind: 'needs_yes', text: NEEDS_YES_LINE, waiting: false, ask_visible: true, ask_disabled: false };
}

// ---------------------------------------------------------------------------
// F80-A7 — the stored checks shown by the checks button
// ---------------------------------------------------------------------------

export const STORED_LOOK_RESULTS = ['passed', 'round 2 of 3', 'blocked', 'not looked at'] as const;
export const storedMeasuredCheckSchema = z.strictObject({
  check_name: lineSchema,
  passed: z.boolean(),
  detail: lineSchema.nullable(),
});
export const storedChecksSchema = z.object({
  revision: revisionSchema,
  measured_checks: z.array(storedMeasuredCheckSchema),
  look: z.enum(STORED_LOOK_RESULTS),
  look_lines: z.array(lineSchema),
});
export type StoredChecks = z.infer<typeof storedChecksSchema>;

export type ChecksView =
  | {
      available: true;
      revision: number;
      measured: Array<{ check_name: string; passed: boolean; reason: string | null }>;
      look: string;
      look_lines: string[];
    }
  | { available: false; reason: string };

export function checksView(value: unknown, revision: number): ChecksView {
  const parsed = storedChecksSchema.safeParse(value);
  if (!parsed.success || parsed.data.revision !== revision) {
    return { available: false, reason: NO_CHECKS_LINE };
  }
  return {
    available: true,
    revision,
    measured: parsed.data.measured_checks.map((check) => ({
      check_name: check.check_name,
      passed: check.passed,
      reason: check.detail,
    })),
    look: parsed.data.look,
    look_lines: [...parsed.data.look_lines],
  };
}
