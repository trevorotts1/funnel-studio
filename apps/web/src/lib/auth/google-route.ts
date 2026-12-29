import { normalizedAddress } from './address';
import type { AuthDeps } from './deps';
import { pickMembership } from './direct';
import { googleCallbackUrl } from './google';
import { jsonResponse } from './http';
import { normalizeEmail } from './keys';
import { buildSession, serializeSessionCookie } from './session';
import { appBasePath } from './session-route';
import type { MembershipRow } from './store';

// GET /api/auth/google starts Supabase's Google OAuth flow.
// GET /api/auth/google/callback verifies the Google identity, then admits
// only an existing app account; no session cookie is set otherwise. A browser
// opens both by a page visit, so its refusal goes back to the sign-in page, which says it.

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status: 303, headers });
}

function signInRedirect(appAddress: string, reason: string, cookies: string[] = []): Response {
  const base = normalizedAddress(appAddress);
  const location = base ? new URL(`${base}/sign-in`).pathname : '/sign-in';
  return redirect(`${location}?google=${encodeURIComponent(reason)}`, cookies);
}

function refused(request: Request, appAddress: string, refusal: string, message: string, status: number, cookies: string[] = []): Response {
  const page = (request.headers.get('accept') ?? '').includes('text/html'); // the owner's browser, visiting the page
  return page ? signInRedirect(appAddress, refusal, cookies) : jsonResponse({ ok: false, refusal, message }, status);
}

export function makeGoogleRoute(getDeps: () => AuthDeps | null) {
  async function GET(request: Request): Promise<Response> {
    const deps = getDeps();
    const callbackUrl = googleCallbackUrl(deps?.appAddress ?? '');
    if (!deps?.google || !callbackUrl) {
      return refused(request, deps?.appAddress ?? '', 'google_unavailable', 'Google sign-in is not available right now.', 503);
    }
    const started = await deps.google.start({ callbackUrl, request });
    if (!started.ok) {
      return refused(request, deps.appAddress, started.refusal, started.message, started.status, started.setCookies ?? []);
    }
    return redirect(started.url, started.setCookies);
  }

  return { GET };
}

export function makeGoogleCallbackRoute(getDeps: () => AuthDeps | null) {
  async function GET(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const code = url.searchParams.get('code');
    const deps = getDeps();
    if (!deps?.google) {
      return refused(request, deps?.appAddress ?? '', 'google_unavailable', 'Google sign-in is not available right now.', 503);
    }
    if (!code) {
      return refused(request, deps.appAddress, 'google_missing_code', 'Google sign-in did not send a code.', 400);
    }
    const exchanged = await deps.google.exchange({ code, request });
    if (!exchanged.ok) {
      return signInRedirect(deps.appAddress, exchanged.refusal, exchanged.setCookies ?? []);
    }
    const email = normalizeEmail(exchanged.identity.email ?? '');
    if (!email) {
      return signInRedirect(deps.appAddress, 'not_member', exchanged.setCookies);
    }

    let foundUserId: string | null = null;
    let membership: MembershipRow | null = null;
    try {
      foundUserId = await deps.store.findUserId(email);
      if (foundUserId) {
        membership = pickMembership(await deps.store.getMembershipsForUser(foundUserId), null);
      }
    } catch {
      return signInRedirect(deps.appAddress, 'sign_in_unavailable', exchanged.setCookies);
    }
    if (!foundUserId || foundUserId !== exchanged.identity.userId || !membership) {
      return signInRedirect(deps.appAddress, 'not_member', exchanged.setCookies);
    }
    if (deps.namedAccounts?.includes(foundUserId)) {
      return signInRedirect(deps.appAddress, 'second_step_required', exchanged.setCookies);
    }

    let issued;
    try {
      issued = await deps.issuer.issueForOwner(foundUserId, membership.company_id);
    } catch {
      return signInRedirect(deps.appAddress, 'sign_in_unavailable', exchanged.setCookies);
    }
    if (!issued.ok) {
      return signInRedirect(
        deps.appAddress,
        issued.reason === 'unknown_owner' ? 'not_member' : 'sign_in_unavailable',
        exchanged.setCookies,
      );
    }
    const nowMs = deps.now ? deps.now() : Date.now();
    const built = buildSession({
      raw: issued.raw,
      companyId: membership.company_id,
      ownerId: foundUserId,
      fallbackRole: membership.role,
      nowMs,
    });
    if (!built.ok) {
      return signInRedirect(deps.appAddress, 'direct_session_refused', exchanged.setCookies);
    }
    return redirect(`${appBasePath(deps.appAddress)}`, [
      ...exchanged.setCookies,
      serializeSessionCookie(built.session, nowMs),
    ]);
  }

  return { GET };
}
