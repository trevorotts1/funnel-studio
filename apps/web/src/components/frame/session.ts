// The frame's session shape and the request that asks F96's /api/session for
// it. The switch (app_on) is read from the company's record and from nothing
// else: never a box, a cookie or a browser value.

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

function parseCompany(raw: unknown): FrameCompany | null {
  if (!isRecord(raw)) return null;
  const companyId = raw.company_id;
  const companyName = raw.company_name;
  const paired = raw.paired_command_center_url;
  const owner = raw.owner_label;
  if (typeof companyId !== 'string' || !companyId) return null;
  if (typeof companyName !== 'string' || !companyName) return null;
  if (typeof raw.app_on !== 'boolean') return null;
  if (paired !== undefined && paired !== null && typeof paired !== 'string') return null;
  if (owner !== undefined && owner !== null && typeof owner !== 'string') return null;
  return {
    company_id: companyId,
    company_name: companyName,
    app_on: raw.app_on,
    paired_command_center_url: typeof paired === 'string' ? paired : null,
    owner_label: typeof owner === 'string' ? owner : null,
  };
}

// Reads the answer of /api/session. Anything malformed is a signed-out shell,
// never a half-trusted company.
export function parseFrameSession(raw: unknown): FrameSession | null {
  if (!isRecord(raw)) return null;
  if ('company' in raw && raw.company !== null) {
    const company = parseCompany(raw.company);
    if (!company) return null;
    const prefs = isRecord(raw.prefs) ? normalizePrefs(raw.prefs as Partial<AppearancePrefs>) : undefined;
    const setupDone =
      typeof raw.setup_done === 'number' && Number.isFinite(raw.setup_done)
        ? Math.max(0, Math.min(8, Math.floor(raw.setup_done)))
        : undefined;
    return {
      company,
      prefs,
      frame: typeof raw.frame === 'boolean' ? raw.frame : undefined,
      alerts_dot: raw.alerts_dot === true,
      setup_done: setupDone,
    };
  }
  return { company: null, frame: typeof raw.frame === 'boolean' ? raw.frame : undefined };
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
