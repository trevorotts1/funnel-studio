// F91 — setup progress and the app's own screen preferences (S1's setup pill
// and S11's Settings screen).
//
// Setup progress is computed from stored records only: each of the eight steps
// is true when the company's stored records say so, and every open step leads
// to a place or puts a ready sentence in the box. Nothing here sends a message,
// calls a model or touches a model connection, key, credential or bill:
// Settings changes look, menu width and dismissed tips (F64's screen_prefs
// row) and a per-device default way of working.

import { z } from 'zod';
import {
  LOOKS,
  MENU_WIDTHS,
  SETUP_STEP_COUNT,
  type Look,
  type MenuWidth,
} from '../components/ui/tokens';
import { apiFetch } from './auth/client';
import { ID_PATTERN } from './contract/common';
import {
  LINK_TOOLS_STRIP_KEY,
  normalizeMode,
  type SimpleStorage,
  type WorkingMode,
} from './starters';

export { SETUP_STEP_COUNT };
export const SETUP_ROUTE = '/api/setup';

// ---------------------------------------------------------------------------
// Setup progress: eight steps, computed from stored records (F91-A2)
// ---------------------------------------------------------------------------

export const SETUP_STEP_IDS = [
  'convert_and_flow',
  'ad_accounts',
  'offer_and_audiences',
  'first_page_drafted',
  'first_yes_given',
  'tracking_in_place',
  'first_numbers_reconciled',
  'first_report_read',
] as const;

export type SetupStepId = (typeof SETUP_STEP_IDS)[number];

// What the company's stored records say. A missing field is false; nothing is
// guessed from a browser value or a box flag.
export type SetupSnapshot = {
  company_id?: string;
  convert_and_flow: 'linked' | 'not_linked' | 'needs_attention';
  ad_accounts_linked: boolean;
  offer_on_file: boolean;
  audiences_on_file: boolean;
  pages_drafted: number;
  approvals_approved: number;
  tracking_records: number;
  reconciliations: number;
  reports_read: number;
};

export const EMPTY_SETUP_SNAPSHOT: SetupSnapshot = {
  convert_and_flow: 'not_linked',
  ad_accounts_linked: false,
  offer_on_file: false,
  audiences_on_file: false,
  pages_drafted: 0,
  approvals_approved: 0,
  tracking_records: 0,
  reconciliations: 0,
  reports_read: 0,
};

export type SetupStepAction =
  | { kind: 'link'; href: string; label: string }
  | { kind: 'sentence'; sentence: string; label: string };

export type SetupStepView = {
  id: SetupStepId;
  number: number;
  title: string;
  done: boolean;
  action: SetupStepAction | null;
};

export type SetupProgress = {
  done_count: number;
  total: number;
  complete: boolean;
  steps: SetupStepView[];
};

type SetupStepDefinition = {
  id: SetupStepId;
  number: number;
  title: string;
  isDone: (snapshot: SetupSnapshot) => boolean;
  action: SetupStepAction;
};

const PUT_IN_BOX = 'Put it in the box';

// Each open step has one action: a link to the place that completes it, or a
// ready sentence handed to the host's composer (F74/F75), never sent here.
export const SETUP_STEP_DEFINITIONS: readonly SetupStepDefinition[] = [
  {
    id: 'convert_and_flow',
    number: 1,
    title: 'Convert & Flow linked',
    isDone: (s) => s.convert_and_flow === 'linked',
    action: { kind: 'link', href: '/brain?tab=connections', label: 'Open Connections' },
  },
  {
    id: 'ad_accounts',
    number: 2,
    title: 'An ad account linked',
    isDone: (s) => s.ad_accounts_linked === true,
    action: { kind: 'link', href: '/brain?tab=connections', label: 'Open Connections' },
  },
  {
    id: 'offer_and_audiences',
    number: 3,
    title: 'Offer and audiences on file',
    isDone: (s) => s.offer_on_file === true && s.audiences_on_file === true,
    action: { kind: 'sentence', sentence: 'Read my offer and put it on file.', label: PUT_IN_BOX },
  },
  {
    id: 'first_page_drafted',
    number: 4,
    title: 'First page drafted',
    isDone: (s) => s.pages_drafted >= 1,
    action: { kind: 'sentence', sentence: 'Make me a page.', label: PUT_IN_BOX },
  },
  {
    id: 'first_yes_given',
    number: 5,
    title: 'First yes given',
    isDone: (s) => s.approvals_approved >= 1,
    action: { kind: 'sentence', sentence: 'Show me anything waiting for my yes.', label: PUT_IN_BOX },
  },
  {
    id: 'tracking_in_place',
    number: 6,
    title: 'Tracking in place',
    isDone: (s) => s.tracking_records >= 1,
    action: { kind: 'sentence', sentence: 'Check my tracking setup.', label: PUT_IN_BOX },
  },
  {
    id: 'first_numbers_reconciled',
    number: 7,
    title: 'First numbers reconciled',
    isDone: (s) => s.reconciliations >= 1,
    action: { kind: 'link', href: '/results', label: 'Open Results' },
  },
  {
    id: 'first_report_read',
    number: 8,
    title: 'First report read',
    isDone: (s) => s.reports_read >= 1,
    action: { kind: 'sentence', sentence: 'Send me a report on how my funnel is doing.', label: PUT_IN_BOX },
  },
];

export const SETUP_STEPS = SETUP_STEP_DEFINITIONS.map((step) => ({
  id: step.id,
  number: step.number,
  title: step.title,
})) as ReadonlyArray<Pick<SetupStepView, 'id' | 'number' | 'title'>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

// Normalise what a stored-records source returns for one company. A snapshot
// that names another company is refused (null), never counted.
export function normalizeSetupSnapshot(raw: unknown, expectedCompanyId: string): SetupSnapshot | null {
  if (raw === null || raw === undefined) return { ...EMPTY_SETUP_SNAPSHOT };
  if (!isRecord(raw)) return null;
  if ('company_id' in raw && raw.company_id !== undefined && raw.company_id !== null) {
    if (typeof raw.company_id !== 'string' || raw.company_id !== expectedCompanyId) return null;
  }
  const cf = raw.convert_and_flow;
  const convert: SetupSnapshot['convert_and_flow'] =
    cf === 'linked' || cf === 'needs_attention' || cf === 'not_linked' ? cf : 'not_linked';
  return {
    company_id: expectedCompanyId,
    convert_and_flow: convert,
    ad_accounts_linked: raw.ad_accounts_linked === true,
    offer_on_file: raw.offer_on_file === true,
    audiences_on_file: raw.audiences_on_file === true,
    pages_drafted: nonNegativeCount(raw.pages_drafted),
    approvals_approved: nonNegativeCount(raw.approvals_approved),
    tracking_records: nonNegativeCount(raw.tracking_records),
    reconciliations: nonNegativeCount(raw.reconciliations),
    reports_read: nonNegativeCount(raw.reports_read),
  };
}

export function setupProgress(snapshot: SetupSnapshot): SetupProgress {
  const steps: SetupStepView[] = SETUP_STEP_DEFINITIONS.map((step) => {
    const done = step.isDone(snapshot);
    return {
      id: step.id,
      number: step.number,
      title: step.title,
      done,
      action: done ? null : step.action,
    };
  });
  const doneCount = steps.filter((step) => step.done).length;
  return {
    done_count: doneCount,
    total: steps.length,
    complete: doneCount === steps.length && steps.length === SETUP_STEP_COUNT,
    steps,
  };
}

const setupStepActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('link'), href: z.string().regex(/^\/(?!\/)/), label: z.string().min(1).max(120) }),
  z.strictObject({ kind: z.literal('sentence'), sentence: z.string().min(1).max(300), label: z.string().min(1).max(120) }),
]);

const setupStepViewSchema = z.strictObject({
  id: z.enum(SETUP_STEP_IDS),
  number: z.number().int().min(1).max(SETUP_STEP_COUNT),
  title: z.string().min(1).max(200),
  done: z.boolean(),
  action: setupStepActionSchema.nullable(),
});

export const setupProgressSchema = z
  .strictObject({
    done_count: z.number().int().min(0).max(SETUP_STEP_COUNT),
    total: z.literal(SETUP_STEP_COUNT),
    complete: z.boolean(),
    steps: z.array(setupStepViewSchema).length(SETUP_STEP_COUNT),
  })
  .refine((value) => value.done_count === value.steps.filter((step) => step.done).length, {
    message: 'the setup count equals the number of true steps',
  })
  .refine((value) => value.complete === (value.done_count === SETUP_STEP_COUNT), {
    message: 'all eight done is the only complete state',
  })
  .refine(
    (value) => value.steps.every((step) => (step.done ? step.action === null : step.action !== null)),
    { message: 'every open step has one action and no done step has one' },
  );

export function parseSetupProgress(raw: unknown): SetupProgress | null {
  const parsed = setupProgressSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export type StepDelivery = { delivered: boolean; sent: false };

// An open step whose action is a sentence hands the words to the host's
// composer. It sends nothing itself.
export function putSetupStepInBox(
  step: Pick<SetupStepView, 'action'>,
  on_use_sentence?: (sentence: string) => void,
): StepDelivery {
  const action = step.action;
  if (!action || action.kind !== 'sentence') return { delivered: false, sent: false };
  if (typeof on_use_sentence !== 'function') return { delivered: false, sent: false };
  try {
    on_use_sentence(action.sentence);
    return { delivered: true, sent: false };
  } catch {
    return { delivered: false, sent: false };
  }
}

// ---------------------------------------------------------------------------
// Screen preferences (F64's screen_prefs: look, menu width, dismissed tips)
// ---------------------------------------------------------------------------

export type ScreenPrefs = {
  look: Look;
  menu_width: MenuWidth;
  dismissed_tips: string[];
};

export const DEFAULT_SCREEN_PREFS: ScreenPrefs = {
  look: 'dark',
  menu_width: 'rail',
  dismissed_tips: [],
};

export const HOME_TIP_ID = 'home_link_tools';
export const TIP_LABELS: Record<string, string> = {
  [HOME_TIP_ID]: 'The linking-tools tip on the home screen',
};
export const TIP_MAX_LENGTH = 100;
export const TIPS_MAX = 100;

export const MENU_WIDTH_OPTIONS: ReadonlyArray<{ value: MenuWidth; label: string }> = [
  { value: 'rail', label: 'Thin rail' },
  { value: 'wide', label: 'Wide menu' },
];

function isLook(value: unknown): value is Look {
  return typeof value === 'string' && (LOOKS as readonly string[]).includes(value);
}

function isMenuWidth(value: unknown): value is MenuWidth {
  return typeof value === 'string' && (MENU_WIDTHS as readonly string[]).includes(value);
}

function cleanTips(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tips: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const tip = item.trim();
    if (tip.length < 1 || tip.length > TIP_MAX_LENGTH || /[\r\n]/.test(tip)) continue;
    if (!tips.includes(tip)) tips.push(tip);
    if (tips.length >= TIPS_MAX) break;
  }
  return tips;
}

export function normalizeScreenPrefs(raw: unknown): ScreenPrefs {
  const source = isRecord(raw) ? raw : {};
  return {
    look: isLook(source.look) ? source.look : DEFAULT_SCREEN_PREFS.look,
    menu_width: isMenuWidth(source.menu_width) ? source.menu_width : DEFAULT_SCREEN_PREFS.menu_width,
    dismissed_tips: cleanTips(source.dismissed_tips),
  };
}

export type PrefsPatch = {
  look?: Look;
  menu_width?: MenuWidth;
  dismissed_tips?: string[];
  report_read?: true;
};

export type PrefsPatchResult =
  | { ok: true; patch: PrefsPatch }
  | { ok: false; message: string };

// Settings changes only these three preferences; report_read is the setup step a
// report card marks when this person has it on the screen. Any other field — a provider,
// a secret or a bill among them — is refused before anything is written.
export function parsePrefsPatch(raw: unknown): PrefsPatchResult {
  if (!isRecord(raw)) return { ok: false, message: 'Send a JSON object.' };
  const allowed = ['look', 'menu_width', 'dismissed_tips', 'report_read'];
  for (const key of Object.keys(raw)) {
    if (allowed.includes(key)) continue;
    if (key === 'company_id' || key === 'user_id') {
      return { ok: false, message: 'The company and person come from the signed-in session.' };
    }
    return { ok: false, message: "Settings changes only the app's own preferences." };
  }
  const patch: PrefsPatch = {};
  if ('look' in raw) {
    if (!isLook(raw.look)) return { ok: false, message: 'look must be dark or light.' };
    patch.look = raw.look;
  }
  if ('menu_width' in raw) {
    if (!isMenuWidth(raw.menu_width)) return { ok: false, message: 'menu_width must be rail or wide.' };
    patch.menu_width = raw.menu_width;
  }
  if ('dismissed_tips' in raw) {
    if (!Array.isArray(raw.dismissed_tips) || raw.dismissed_tips.length > TIPS_MAX) {
      return { ok: false, message: 'dismissed_tips must be a list of short tip names.' };
    }
    const tips: string[] = [];
    for (const item of raw.dismissed_tips) {
      if (typeof item !== 'string') return { ok: false, message: 'dismissed_tips must be a list of short tip names.' };
      const tip = item.trim();
      if (tip.length < 1 || tip.length > TIP_MAX_LENGTH || /[\r\n]/.test(tip)) {
        return { ok: false, message: 'dismissed_tips must be a list of short tip names.' };
      }
      if (!tips.includes(tip)) tips.push(tip);
    }
    patch.dismissed_tips = tips;
  }
  if ('report_read' in raw) {
    if (raw.report_read !== true) return { ok: false, message: 'report_read can only be true.' };
    patch.report_read = true;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, message: 'Send a preference to change.' };
  }
  return { ok: true, patch };
}

// The tips the owner has dismissed: the stored screen_prefs list plus F74's
// linking-tools tip, whose dismissal F74 still records in this browser.
export function dismissedTipsView(stored: readonly string[], browserHomeTip: boolean): string[] {
  const tips = [...stored];
  if (browserHomeTip && !tips.includes(HOME_TIP_ID)) tips.push(HOME_TIP_ID);
  return tips;
}

export type PrefStorage = SimpleStorage & { removeItem?(key: string): void };

export function safePrefStorage(): PrefStorage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage as unknown as PrefStorage;
  } catch {
    return null;
  }
  return null;
}

export function homeTipDismissedInBrowser(storage?: SimpleStorage | null): boolean {
  try {
    return storage?.getItem(LINK_TOOLS_STRIP_KEY) === '1';
  } catch {
    return false;
  }
}

export function clearHomeTipStorage(storage?: PrefStorage | null): void {
  try {
    if (!storage) return;
    if (typeof storage.removeItem === 'function') storage.removeItem(LINK_TOOLS_STRIP_KEY);
    else storage.setItem(LINK_TOOLS_STRIP_KEY, '');
  } catch {
    // A blocked browser storage keeps the tip dismissed until the next visit.
  }
}

// The per-device default way of working. shortcut: screen_prefs (F64's frozen
// table) has no column for it, so it is kept in this browser until a later
// migration adds one; a campaign always keeps its own stored working mode.
export const DEFAULT_MODE_KEY = 'fs_default_working_mode_v1';
export const WORKING_MODES: readonly WorkingMode[] = ['do_it_for_me', 'drive_it_myself'];
export const WORKING_MODE_LABELS: Record<WorkingMode, string> = {
  do_it_for_me: 'Do it for me',
  drive_it_myself: 'Let me drive',
};

export function readDefaultWorkingMode(storage?: SimpleStorage | null): WorkingMode {
  try {
    return normalizeMode(storage?.getItem(DEFAULT_MODE_KEY));
  } catch {
    return 'do_it_for_me';
  }
}

export function writeDefaultWorkingMode(storage: SimpleStorage | null | undefined, mode: WorkingMode): void {
  try {
    storage?.setItem(DEFAULT_MODE_KEY, normalizeMode(mode));
  } catch {
    // Blocked storage keeps the choice for this visit only.
  }
}

// ---------------------------------------------------------------------------
// Client calls to /api/setup (browser side; tests stand in for fetch)
// ---------------------------------------------------------------------------

export type SetupFetch = (input: string, init?: RequestInit) => Promise<Response>;

async function readAnswer(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: Record<string, unknown> | null, fallback: string): Error {
  if (data && typeof data.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function setupRequest(method: string, body?: unknown): RequestInit {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export type SetupAnswer = { setup: SetupProgress | null; prefs: ScreenPrefs };

export async function fetchSetupAndPrefs(fetchImpl: SetupFetch = apiFetch): Promise<SetupAnswer> {
  const response = await fetchImpl(SETUP_ROUTE, setupRequest('GET'));
  const data = await readAnswer(response);
  if (!response.ok || !data || data.ok !== true) throw answerError(response, data, 'Setup progress could not be loaded.');
  if (!isRecord(data.prefs)) throw new Error('Setup progress could not be loaded.');
  const prefs = normalizeScreenPrefs(data.prefs);
  let setup: SetupProgress | null = null;
  if (data.setup !== null && data.setup !== undefined) {
    setup = parseSetupProgress(data.setup);
    if (!setup) throw new Error('Setup progress could not be loaded.');
  }
  return { setup, prefs };
}

export async function saveScreenPrefs(patch: PrefsPatch, fetchImpl: SetupFetch = apiFetch): Promise<ScreenPrefs> {
  const parsed = parsePrefsPatch(patch);
  if (!parsed.ok) throw new Error(parsed.message);
  const response = await fetchImpl(SETUP_ROUTE, setupRequest('PATCH', parsed.patch));
  const data = await readAnswer(response);
  if (!response.ok || !data || data.ok !== true) throw answerError(response, data, 'Your preferences could not be saved.');
  if (!isRecord(data.prefs)) throw new Error('Your preferences could not be saved.');
  return normalizeScreenPrefs(data.prefs);
}

let reportRead: Promise<unknown> | null = null;

// A report card is on this person's screen: setup step 8. Saved once a page
// load; a failed save is tried again by the next report card.
export function markReportRead(): void {
  reportRead ??= saveScreenPrefs({ report_read: true }).catch(() => {
    reportRead = null;
  });
}

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}
