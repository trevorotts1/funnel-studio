import type { SessionVerifier } from './issuer';
import { readSessionCookieToken, readSessionHeader, type SessionClaims } from './session';

// Shared answers and the session check every route uses. Authentication checks
// the session first, before any body is read or any company data is touched.

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

export function plainTextResponse(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

export type AuthLookup =
  | { ok: true; claims: SessionClaims; token: string; via: 'header' | 'cookie' }
  | { ok: false; refusal: 'no_session' | 'invalid_session'; message: string };

// The framed path passes allowCookie: false, so a cookie is never read there.
export async function authenticateRequest(
  request: Request,
  verifier: SessionVerifier,
  options: { allowCookie: boolean },
): Promise<AuthLookup> {
  const headerToken = readSessionHeader(request);
  if (headerToken) {
    try {
      const verified = await verifier.verify(headerToken);
      if (verified.ok) return { ok: true, claims: verified.claims, token: headerToken, via: 'header' };
      return { ok: false, refusal: 'invalid_session', message: 'The session is not valid.' };
    } catch {
      return { ok: false, refusal: 'invalid_session', message: 'The session could not be checked.' };
    }
  }
  if (!options.allowCookie) {
    return { ok: false, refusal: 'no_session', message: 'A session is needed.' };
  }
  const cookieToken = readSessionCookieToken(request);
  if (!cookieToken) {
    return { ok: false, refusal: 'no_session', message: 'A session is needed.' };
  }
  try {
    const verified = await verifier.verify(cookieToken);
    if (verified.ok) return { ok: true, claims: verified.claims, token: cookieToken, via: 'cookie' };
    return { ok: false, refusal: 'invalid_session', message: 'The session is not valid.' };
  } catch {
    return { ok: false, refusal: 'invalid_session', message: 'The session could not be checked.' };
  }
}

export async function requireSession(
  request: Request,
  verifier: SessionVerifier,
  options: { allowCookie?: boolean; whileOff?: boolean } = {},
): Promise<{ ok: true; claims: SessionClaims; token: string } | { ok: false; response: Response }> {
  const found = await authenticateRequest(request, verifier, { allowCookie: options.allowCookie ?? true });
  if (!found.ok) {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, refusal: found.refusal, message: found.message },
        found.refusal === 'no_session' ? 401 : 401,
      ),
    };
  }
  // The company's switch is checked on the server before every data route runs.
  if (!options.whileOff && found.claims.app_on !== true) {
    return { ok: false, response: jsonResponse({ ok: false, refusal: 'not_found', message: 'Not found.' }, 404) };
  }
  return { ok: true, claims: found.claims, token: found.token };
}
