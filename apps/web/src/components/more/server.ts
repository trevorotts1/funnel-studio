// F91 — the server side of the setup route and the three stored-record screens.
//
// GET /api/setup returns the signed-in person's screen preferences and the
// setup progress computed from the company's stored records. PATCH /api/setup
// changes only look, menu width and dismissed tips in F64's screen_prefs row
// for the signed-in person in the signed-in company. Alerts, Ideas and Team
// read from a stored-records source; tests stand in for it, Supabase and the
// session verifier, and no test reaches a live service.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { SessionVerifier } from '../../lib/auth/issuer';
import { authenticateRequest, jsonResponse } from '../../lib/auth/http';
import { readSessionCookieToken, readSessionHeader, decodeSessionCookie, type SessionClaims } from '../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../lib/contract/common';
import {
  DEFAULT_SCREEN_PREFS,
  normalizeScreenPrefs,
  normalizeSetupSnapshot,
  parsePrefsPatch,
  setupProgress,
  type PrefsPatch,
  type ScreenPrefs,
  type SetupProgress,
} from '../../lib/setup';
import { StoreRefusal, validateSession, type StoreSession } from '../../lib/store';
import {
  EMPTY_TEAM_VIEW,
  normalizeAlertRecords,
  normalizeIdeaRecords,
  normalizeTeamRecord,
  type AlertView,
  type IdeaView,
  type TeamView,
} from './model';

// ---------------------------------------------------------------------------
// The stored-records source (engine records F46 alerts, F41/F47 ideas, F97
// doors and the setup facts). Wired once by the integrator; tests stand in.
// ---------------------------------------------------------------------------

export interface MoreSource {
  readSetupSnapshot(companyId: string): Promise<unknown>;
  listCompanyAlerts(companyId: string): Promise<unknown>;
  listCompanyIdeas(companyId: string): Promise<unknown>;
  readCompanyTeam(companyId: string): Promise<unknown>;
}

let connectedSource: MoreSource | null = null;

export function connectMoreSource(source: MoreSource | null): void {
  connectedSource = source;
}

export function currentMoreSource(): MoreSource | null {
  return connectedSource;
}

// ---------------------------------------------------------------------------
// Screen preferences store: F64's screen_prefs row for one person in one
// company. Every query filters by the company and the person of the server
// session, and every row read back is checked against both.
// ---------------------------------------------------------------------------

export type ScreenPrefsStore = {
  readPrefs(session: StoreSession): Promise<ScreenPrefs>;
  updatePrefs(session: StoreSession, patch: PrefsPatch): Promise<ScreenPrefs>;
};

function prefsFromRow(row: unknown, session: StoreSession): ScreenPrefs {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    throw new StoreRefusal('screen preferences row is malformed', 'prefs');
  }
  const record = row as Record<string, unknown>;
  if (record.company_id !== session.companyId || record.user_id !== session.userId) {
    throw new StoreRefusal('screen preferences belong to another company', 'prefs');
  }
  return normalizeScreenPrefs({
    look: record.look,
    menu_width: record.menu_width,
    dismissed_tips: record.dismissed_tips,
  });
}

export function makeSupabaseScreenPrefsStore(client: SupabaseClient): ScreenPrefsStore {
  return {
    async readPrefs(session) {
      const bound = validateSession(session);
      const { data, error } = await client
        .from('screen_prefs')
        .select('*')
        .eq('company_id', bound.companyId)
        .eq('user_id', bound.userId)
        .maybeSingle();
      if (error) throw new StoreRefusal('screen preferences could not be read', 'prefs');
      if (data === null || data === undefined) return { ...DEFAULT_SCREEN_PREFS, dismissed_tips: [] };
      return prefsFromRow(data, bound);
    },

    async updatePrefs(session, patch) {
      const bound = validateSession(session);
      if (bound.role === 'support') {
        throw new StoreRefusal('support sessions are read-only for screen preferences', 'prefs');
      }
      const parsed = parsePrefsPatch(patch);
      if (!parsed.ok) throw new StoreRefusal(parsed.message, 'prefs');
      const clean = parsed.patch;
      const now = new Date().toISOString();

      const { data: existing, error: readError } = await client
        .from('screen_prefs')
        .select('*')
        .eq('company_id', bound.companyId)
        .eq('user_id', bound.userId)
        .maybeSingle();
      if (readError) throw new StoreRefusal('screen preferences could not be read', 'prefs');

      if (existing !== null && existing !== undefined) {
        const current = prefsFromRow(existing, bound);
        const next: ScreenPrefs = {
          look: clean.look ?? current.look,
          menu_width: clean.menu_width ?? current.menu_width,
          dismissed_tips: clean.dismissed_tips ?? current.dismissed_tips,
        };
        const { data: updated, error: updateError } = await client
          .from('screen_prefs')
          .update({
            look: next.look,
            menu_width: next.menu_width,
            dismissed_tips: next.dismissed_tips,
            updated_at: now,
          })
          .eq('company_id', bound.companyId)
          .eq('user_id', bound.userId)
          .select('*')
          .maybeSingle();
        if (updateError || updated === null || updated === undefined) {
          throw new StoreRefusal('screen preferences could not be saved', 'prefs');
        }
        return prefsFromRow(updated, bound);
      }

      const fresh: ScreenPrefs = {
        look: clean.look ?? DEFAULT_SCREEN_PREFS.look,
        menu_width: clean.menu_width ?? DEFAULT_SCREEN_PREFS.menu_width,
        dismissed_tips: clean.dismissed_tips ?? [],
      };
      const { data: inserted, error: insertError } = await client
        .from('screen_prefs')
        .insert({
          company_id: bound.companyId,
          user_id: bound.userId,
          look: fresh.look,
          menu_width: fresh.menu_width,
          dismissed_tips: fresh.dismissed_tips,
          updated_at: now,
        })
        .select('*')
        .single();
      if (insertError || inserted === null || inserted === undefined) {
        throw new StoreRefusal('screen preferences could not be saved', 'prefs');
      }
      return prefsFromRow(inserted, bound);
    },
  };
}

// ---------------------------------------------------------------------------
// GET and PATCH /api/setup
// ---------------------------------------------------------------------------

export type SetupRouteDeps = {
  verifier: SessionVerifier;
  prefsStore: ScreenPrefsStore;
  setupSource: Pick<MoreSource, 'readSetupSnapshot'> | null;
};

export type SetupHandlers = {
  get: (request: Request) => Promise<Response>;
  patch: (request: Request) => Promise<Response>;
};

type Authorised =
  | { ok: true; deps: SetupRouteDeps; session: StoreSession }
  | { ok: false; response: Response };

async function authorise(
  request: Request,
  getDeps: () => SetupRouteDeps | null,
): Promise<Authorised> {
  if (!readSessionHeader(request) && !readSessionCookieToken(request)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401),
    };
  }
  const deps = getDeps();
  if (!deps) {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, refusal: 'setup_unavailable', message: 'Setup is not available right now.' },
        503,
      ),
    };
  }
  const verified = await authenticateRequest(request, deps.verifier, { allowCookie: true });
  if (!verified.ok) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: verified.refusal, message: verified.message }, 401),
    };
  }
  try {
    const session = validateSession({
      userId: verified.claims.owner_id,
      companyId: verified.claims.company_id,
      role: verified.claims.role,
    });
    return { ok: true, deps, session };
  } catch {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, refusal: 'invalid_session', message: 'The session is not valid.' },
        401,
      ),
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function prefsFailure(error: unknown, action: 'load' | 'save'): Response {
  const fallback =
    action === 'load'
      ? 'Your preferences could not be loaded right now.'
      : 'Your preferences could not be saved right now.';
  if (error instanceof StoreRefusal) {
    if (/company_id comes from the session/.test(error.message)) {
      return jsonResponse(
        { ok: false, refusal: 'company_from_session', message: 'The company comes from the signed-in session.' },
        400,
      );
    }
    if (/support sessions are read-only/.test(error.message)) {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    if (/must be|unknown field/.test(error.message)) {
      return jsonResponse({ ok: false, refusal: 'prefs_refused', message: error.message }, 400);
    }
  }
  return jsonResponse({ ok: false, refusal: 'settings_unavailable', message: fallback }, 500);
}

export function makeSetupRoute(getDeps: () => SetupRouteDeps | null): SetupHandlers {
  async function get(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;

    let prefs: ScreenPrefs;
    try {
      prefs = await auth.deps.prefsStore.readPrefs(auth.session);
    } catch (error) {
      return prefsFailure(error, 'load');
    }

    let setup: SetupProgress | null = null;
    if (auth.deps.setupSource) {
      let raw: unknown;
      try {
        raw = await auth.deps.setupSource.readSetupSnapshot(auth.session.companyId);
      } catch {
        return jsonResponse(
          { ok: false, refusal: 'setup_unavailable', message: 'Setup progress is not available right now.' },
          503,
        );
      }
      const snapshot = normalizeSetupSnapshot(raw, auth.session.companyId);
      if (!snapshot) {
        return jsonResponse(
          { ok: false, refusal: 'setup_unreadable', message: 'The setup records could not be read.' },
          502,
        );
      }
      setup = setupProgress(snapshot);
    }

    return jsonResponse({ ok: true, prefs, setup }, 200);
  }

  async function patch(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const parsed = parsePrefsPatch(body);
    if (!parsed.ok) return jsonResponse({ ok: false, refusal: 'prefs_refused', message: parsed.message }, 400);
    try {
      const prefs = await auth.deps.prefsStore.updatePrefs(auth.session, parsed.patch);
      return jsonResponse({ ok: true, prefs }, 200);
    } catch (error) {
      return prefsFailure(error, 'save');
    }
  }

  return { get, patch };
}

export function getSetupRouteDeps(): SetupRouteDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    prefsStore: makeSupabaseScreenPrefsStore(client),
    setupSource: currentMoreSource(),
  };
}

// ---------------------------------------------------------------------------
// Screen callers and stored-record loaders for the six screen pages
// ---------------------------------------------------------------------------

export type PageCaller =
  | { state: 'ok'; company_id: string; user_id: string; role: 'owner' | 'member' }
  | { state: 'unverified' }
  | { state: 'refused' };

// A page needs a session token. With the auth settings present, the token is
// verified and an invalid one is refused; with no auth settings (a stand-in
// draw) the page draws its empty state and loads no records.
export async function resolvePageCaller(
  tokens: { headerToken: string | null; cookieToken: string | null },
  deps: { verifier: SessionVerifier } | null,
): Promise<PageCaller> {
  const headerToken = tokens.headerToken && tokens.headerToken.trim() ? tokens.headerToken.trim() : null;
  const cookieToken = tokens.cookieToken && tokens.cookieToken.trim() ? tokens.cookieToken.trim() : null;
  if (!headerToken && !cookieToken) return { state: 'refused' };
  if (!deps) return { state: 'unverified' };

  let token: string | null = headerToken;
  if (!token && cookieToken) {
    const decoded = decodeSessionCookie(cookieToken);
    token = decoded?.access_token ?? cookieToken;
  }
  if (!token) return { state: 'refused' };
  try {
    const verified = await deps.verifier.verify(token);
    if (!verified.ok) return { state: 'refused' };
    const claims: SessionClaims = verified.claims;
    if (typeof claims.company_id !== 'string' || !ID_PATTERN.test(claims.company_id)) return { state: 'refused' };
    if (typeof claims.owner_id !== 'string' || !ID_PATTERN.test(claims.owner_id)) return { state: 'refused' };
    const role = claims.role === 'owner' ? 'owner' : claims.role === 'member' ? 'member' : null;
    if (!role) return { state: 'refused' };
    return { state: 'ok', company_id: claims.company_id, user_id: claims.owner_id, role };
  } catch {
    return { state: 'refused' };
  }
}

function callerCompany(caller: PageCaller): string | null {
  return caller.state === 'ok' ? caller.company_id : null;
}

export async function loadAlertsForCaller(caller: PageCaller): Promise<AlertView[]> {
  const companyId = callerCompany(caller);
  const source = currentMoreSource();
  if (!companyId || !source) return [];
  try {
    return normalizeAlertRecords(await source.listCompanyAlerts(companyId), companyId);
  } catch {
    return [];
  }
}

export async function loadIdeasForCaller(caller: PageCaller): Promise<IdeaView[]> {
  const companyId = callerCompany(caller);
  const source = currentMoreSource();
  if (!companyId || !source) return [];
  try {
    return normalizeIdeaRecords(await source.listCompanyIdeas(companyId), companyId);
  } catch {
    return [];
  }
}

export async function loadTeamForCaller(caller: PageCaller): Promise<TeamView> {
  const companyId = callerCompany(caller);
  const source = currentMoreSource();
  if (!companyId || !source) return EMPTY_TEAM_VIEW;
  try {
    return normalizeTeamRecord(await source.readCompanyTeam(companyId), companyId);
  } catch {
    return EMPTY_TEAM_VIEW;
  }
}
