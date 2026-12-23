// The frame's session shape and the request that asks F96's /api/session for
// it. The switch (app_on) is read from the company's record and from nothing
// else: never a box, a cookie or a browser value. The answer shape itself is
// F96's one schema so the route and the frame cannot drift.

import { frameSessionAnswerSchema } from '../../lib/auth/session-answer';
import { normalizePrefs, type AppearancePrefs } from './prefs';

export type FrameCompany = {
  company_id: string;
  company_name: string;
  app_on: boolean;
  // Set only when paired_boxes has a live row for this company (F96 passes its
  // box_address). Null or absent means no paired Command Center.
  paired_command_center_url?: string | null;
  // The signed-in owner's display label for the account chip; optional.
  owner_label?: string | null;
};

export type FrameSession = {
  company: FrameCompany | null;
  prefs?: Partial<AppearancePrefs>;
  frame?: boolean;
  alerts_dot?: boolean;
  setup_done?: number;
};

export const SESSION_ROUTE = '/api/session';

export function appIsOn(company: Pick<FrameCompany, 'app_on'> | null | undefined): boolean {
  return company?.app_on === true;
}

export function hasPairedCommandCenter(
  company: Pick<FrameCompany, 'paired_command_center_url'> | null | undefined,
): boolean {
  const url = company?.paired_command_center_url;
  return typeof url === 'string' && /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/.test(url);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Reads the answer of /api/session with F96's one schema. Anything malformed
// (including an app_on that is not a real boolean) is a signed-out shell,
// never a half-trusted company.
export function parseFrameSession(raw: unknown): FrameSession | null {
  const parsed = frameSessionAnswerSchema.safeParse(raw);
  if (!parsed.success) return null;
  const answer = parsed.data;
  const frame = typeof answer.frame === 'boolean' ? answer.frame : undefined;
  if (answer.company === null) return { company: null, frame };
  const prefs = isRecord(answer.prefs) ? normalizePrefs(answer.prefs as Partial<AppearancePrefs>) : undefined;
  const setupDone =
    typeof answer.setup_done === 'number' && Number.isFinite(answer.setup_done)
      ? Math.max(0, Math.min(8, Math.floor(answer.setup_done)))
      : undefined;
  return {
    company: {
      company_id: answer.company.company_id,
      company_name: answer.company.company_name,
      app_on: answer.company.app_on,
      paired_command_center_url: answer.company.paired_command_center_url ?? null,
      owner_label: answer.company.owner_label ?? null,
    },
    prefs,
    frame,
    alerts_dot: answer.alerts_dot === true,
    setup_done: setupDone,
  };
}

// Inside the outer frame the request carries no cookie at all (credentials
// "omit") and tells F96 it is a framed draw; as a top page it may carry the
// first-party session cookie.
export function sessionRequestInit(frame: boolean): RequestInit {
  return {
    method: 'GET',
    cache: 'no-store',
    credentials: frame ? 'omit' : 'same-origin',
    headers: {
      accept: 'application/json',
      'x-fs-frame': frame ? '1' : '0',
    },
  };
}
