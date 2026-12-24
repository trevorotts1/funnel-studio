import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { idSchema, timeSchema } from '../contract/common';
import { SESSION_COOKIE, SESSION_HEADER } from './session-constants';

// The session shape (F96-A6): a pass trade and the direct sign-in both return
// this exact object. The frame keeps it in page memory and sends the token on
// every request in SESSION_HEADER; the top page also keeps it in one
// first-party cookie.

export { SESSION_COOKIE, SESSION_HEADER };

export const sessionSchema = z.strictObject({
  session_id: idSchema,
  company_id: idSchema,
  owner_id: idSchema,
  role: z.enum(['owner', 'member']),
  issued_at: timeSchema,
  expires_at: timeSchema,
  token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192).nullable(),
});

export type Session = z.infer<typeof sessionSchema>;

export type SessionClaims = {
  company_id: string;
  owner_id: string;
  role: 'owner' | 'member';
  expires_at: string;
  // Optional only for older stand-ins; requireSession fails closed unless true.
  app_on?: boolean;
};

export type SessionBuildRefusal = 'session_wrong_owner' | 'session_wrong_company' | 'session_unavailable';

export type RawIssuedSession = {
  access_token: string;
  refresh_token: string | null;
  token_type: string;
  expires_in: number;
  expires_at?: number;
  user: { id: string; app_metadata?: Record<string, unknown> };
};

export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not a JWT; callers fall back to the user object
  }
  return null;
}

// Supabase's custom access token hook (F94) puts company_id and role into the
// access token's app_metadata claim. Read them from the token itself, never
// from the request body.
export function claimsFromAccessToken(token: string): Record<string, unknown> | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const meta = payload.app_metadata;
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return payload;
}

export function jwtExpSeconds(token: string): number | null {
  const payload = decodeJwtPayload(token);
  return payload && typeof payload.exp === 'number' ? payload.exp : null;
}

export function buildSession(input: {
  raw: RawIssuedSession;
  companyId: string;
  ownerId: string;
  fallbackRole: 'owner' | 'member';
  nowMs: number;
}):
  | { ok: true; session: Session }
  | { ok: false; refusal: SessionBuildRefusal; message: string } {
  const { raw, companyId, ownerId, fallbackRole, nowMs } = input;
  if (typeof raw?.access_token !== 'string' || raw.access_token.length === 0 || raw.user?.id !== ownerId) {
    return { ok: false, refusal: 'session_wrong_owner', message: 'The session names another person.' };
  }
  const meta = claimsFromAccessToken(raw.access_token) ?? raw.user.app_metadata ?? {};
  if (meta.company_id !== companyId) {
    return { ok: false, refusal: 'session_wrong_company', message: 'The session was stamped for another company.' };
  }
  const claimedRole =
    meta.company_role === 'owner' || meta.company_role === 'member'
      ? meta.company_role
      : meta.role === 'owner' || meta.role === 'member'
        ? meta.role
        : null;
  const role = claimedRole ?? fallbackRole;
  if (role !== 'owner' && role !== 'member') {
    return { ok: false, refusal: 'session_unavailable', message: 'The session carries no role.' };
  }
  const nowSec = Math.floor(nowMs / 1000);
  const expiresAtSec =
    typeof raw.expires_at === 'number' && raw.expires_at > nowSec
      ? Math.floor(raw.expires_at)
      : nowSec + (Number.isFinite(raw.expires_in) && raw.expires_in > 0 ? Math.floor(raw.expires_in) : 3600);
  const parsed = sessionSchema.safeParse({
    session_id: `sess_${randomBytes(12).toString('hex')}`,
    company_id: companyId,
    owner_id: ownerId,
    role,
    issued_at: isoSeconds(nowMs),
    expires_at: isoSeconds(expiresAtSec * 1000),
    token: raw.access_token,
    // The frame asks Command Center for a fresh pass; no refresh token is sent
    // to the browser.
    refresh_token: null,
  });
  if (!parsed.success) {
    return { ok: false, refusal: 'session_unavailable', message: 'The session could not be issued.' };
  }
  return { ok: true, session: parsed.data };
}

export function encodeSessionCookie(session: { token: string; refresh_token?: string | null }): string {
  const payload = JSON.stringify({ access_token: session.token });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

export function decodeSessionCookie(value: string): { access_token: string; refresh_token: null } | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      access_token?: unknown;
    };
    if (typeof parsed?.access_token !== 'string' || parsed.access_token.length === 0) return null;
    return { access_token: parsed.access_token, refresh_token: null };
  } catch {
    return null;
  }
}

// One first-party cookie for the top page: path only, never a Domain, never
// readable by scripts, never sent cross-site.
export function serializeSessionCookie(session: Pick<Session, 'token' | 'expires_at'>, nowMs: number): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(session.expires_at) - nowMs) / 1000));
  return `${SESSION_COOKIE}=${encodeSessionCookie(session)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export function readSessionHeader(request: Request): string | null {
  const value = request.headers.get(SESSION_HEADER);
  return value && value.trim().length > 0 ? value.trim() : null;
}

// A request marked as framed never has its cookie read, whichever route asks (F96-A3).
export function readSessionCookieToken(request: Request): string | null {
  if (request.headers.get('x-fs-frame') === '1') return null;
  const cookie = request.headers.get('cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const pieces = part.trim().split('=');
    if (pieces.length >= 2 && pieces[0] === SESSION_COOKIE) {
      const decoded = decodeSessionCookie(pieces.slice(1).join('='));
      return decoded?.access_token ?? null;
    }
  }
  return null;
}

// The header a framed request carries. Header only; a frame never reads a cookie.
export function sessionHeaders(session: Pick<Session, 'token'>): Record<string, string> {
  return { [SESSION_HEADER]: session.token };
}
