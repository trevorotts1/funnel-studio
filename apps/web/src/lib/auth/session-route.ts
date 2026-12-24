import { normalizedAddress } from './address';
import { verifyDirectSignIn, requestSignInCode } from './direct';
import type { AuthDeps } from './deps';
import { authenticateRequest, jsonResponse } from './http';
import { tradePass } from './pass';
import { beginSecondStep, finishSecondStep } from './second-step';
import { readSessionCookieToken, readSessionHeader, serializeSessionCookie } from './session';

// POST /api/session:
//   JSON { pass, origin }       trade a pass (framed path; no cookie set or read)
//   JSON { email }              send a direct sign-in code
//   JSON { email, code }        check the code, give a session and one cookie;
//                               a named support account gets { second_step } and no cookie
//   JSON { second_step, code }  check the authenticator code, set the cookie for /admin
//   form post with pass field   top-page pass with a paired Referer, sets one cookie
// GET /api/session:
//   the top page reads its first-party cookie; a framed request (x-fs-frame: 1)
//   reads the x-ufa-session header only and never a cookie.

// The app's base path for a post-sign-in redirect: '/' at the root, '/base/'
// when a proxy serves the app under a subpath.
export function appBasePath(appAddress: string): string {
  const base = normalizedAddress(appAddress);
  const path = base ? new URL(base).pathname.replace(/\/+$/, '') : '';
  return `${path}/`;
}

export function makeSessionRoute(getDeps: () => AuthDeps | null) {
  async function GET(request: Request): Promise<Response> {
    const framed = request.headers.get('x-fs-frame') === '1';
    // No token at all is refused before settings are read; a token may be a
    // header on the framed path or the first-party cookie on the top page.
    const hasToken = Boolean(readSessionHeader(request) || (!framed && readSessionCookieToken(request)));
    if (!hasToken) {
      return jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401);
    }
    const deps = getDeps();
    if (!deps) {
      return jsonResponse({ ok: false, refusal: 'session_unavailable', message: 'Sign-in is not available right now.' }, 503);
    }
    const found = await authenticateRequest(request, deps.verifier, { allowCookie: !framed });
    if (!found.ok) {
      return jsonResponse({ ok: false, refusal: found.refusal, message: found.message }, 401);
    }
    const { company_id, owner_id, role } = found.claims;
    let company;
    try {
      const record = await deps.store.getCompanyRecord(found.claims.company_id);
      if (!record) {
        return jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401);
      }
      const liveBox = await deps.store.getLiveBoxAddress(found.claims.company_id);
      company = {
        company_id: record.company_id,
        company_name: record.company_name,
        app_on: record.app_on,
        paired_command_center_url: liveBox,
      };
    } catch {
      return jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401);
    }
    // Preferences that cannot be read never cost the person the session.
    const saved = await deps.prefsStore
      ?.readPrefs({ companyId: company_id, userId: owner_id, role })
      .catch(() => undefined);
    return jsonResponse({
      ok: true,
      session: {
        company_id,
        owner_id,
        role,
        expires_at: found.claims.expires_at,
      },
      company,
      prefs: saved && { look: saved.look, menu_width: saved.menu_width },
      frame: framed,
    });
  }

  async function POST(request: Request): Promise<Response> {
    const deps = getDeps();
    if (!deps) {
      return jsonResponse({ ok: false, refusal: 'session_unavailable', message: 'Sign-in is not available right now.' }, 503);
    }
    const nowMs = deps.now ? deps.now() : Date.now();
    try {
      const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.startsWith('application/x-www-form-urlencoded') || contentType.startsWith('multipart/form-data')) {
        return await handlePassForm(request, deps, nowMs);
      }

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Send JSON.' }, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Send a pass or an email address.' }, 400);
      }
      const fields = body as Record<string, unknown>;

      if (fields.pass !== undefined) {
        const result = await tradePass(
          deps.store,
          deps.issuer,
          { pass: fields.pass, appAddress: deps.appAddress, origin: fields.origin },
          nowMs,
        );
        if (!result.ok) {
          return jsonResponse({ ok: false, refusal: result.refusal, message: result.message }, result.status);
        }
        // No Set-Cookie on the framed trade: the session rides in the answer
        // and lives in the page's memory.
        return jsonResponse({ ok: true, session: result.session });
      }

      if (fields.second_step !== undefined) {
        const result = await finishSecondStep(deps, { token: fields.second_step, code: fields.code }, nowMs);
        if (!result.ok) {
          return jsonResponse({ ok: false, refusal: result.refusal, message: result.message }, result.status);
        }
        return jsonResponse({ ok: true }, 200, { 'set-cookie': serializeSessionCookie(result.session, nowMs) });
      }

      if (fields.email !== undefined) {
        if ('code' in fields && fields.code !== undefined) {
          const result = await verifyDirectSignIn(
            deps.store,
            deps.issuer,
            { email: fields.email, code: fields.code, companyId: fields.company_id },
            nowMs,
            deps.namedAccounts,
          );
          if (!result.ok && result.firstStepToken) {
            const begun = await beginSecondStep(result.firstStepToken);
            if (!begun.ok) {
              return jsonResponse({ ok: false, refusal: begun.refusal, message: begun.message }, begun.status);
            }
            return jsonResponse({ ok: true, second_step: begun.second_step });
          }
          if (!result.ok) {
            return jsonResponse({ ok: false, refusal: result.refusal, message: result.message }, result.status);
          }
          return jsonResponse(
            { ok: true, session: result.session },
            200,
            { 'set-cookie': serializeSessionCookie(result.session, nowMs) },
          );
        }
        const result = await requestSignInCode(deps.store, deps.issuer, { email: fields.email }, nowMs);
        if (!result.ok) {
          return jsonResponse({ ok: false, refusal: result.refusal, message: result.message }, result.status);
        }
        return jsonResponse({ ok: true, message: result.message });
      }

      return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Send a pass or an email address.' }, 400);
    } catch {
      return jsonResponse({ ok: false, refusal: 'session_unavailable', message: 'Sign-in is not available right now.' }, 503);
    }
  }

  return { GET, POST };
}

function passFromForm(form: FormData): unknown {
  const text = form.get('pass') ?? form.get('pass_json');
  if (typeof text === 'string' && text.trim().length > 0) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }
  const fields = ['company_id', 'owner_id', 'pass_id', 'issued_at', 'expires_at', 'audience', 'box_id', 'signature'];
  if (!fields.every((name) => typeof form.get(name) === 'string')) return null;
  const candidate: Record<string, string> = {};
  for (const name of fields) candidate[name] = String(form.get(name));
  return candidate;
}

async function handlePassForm(request: Request, deps: AuthDeps, nowMs: number): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse({ ok: false, refusal: 'bad_request', message: 'The form could not be read.' }, 400);
  }
  const pass = passFromForm(form);
  if (!pass) {
    return jsonResponse({ ok: false, refusal: 'pass_malformed', message: 'The pass is not in the pass shape.' }, 400);
  }
  // The browser's Referer names the sender. Command Center's page must send
  // it; a missing or foreign Referer is refused before the pass is consumed.
  const senderOrigin = request.headers.get('referer') ?? '';
  const result = await tradePass(
    deps.store,
    deps.issuer,
    { pass, appAddress: deps.appAddress, senderOrigin },
    nowMs,
  );
  if (!result.ok) {
    return jsonResponse({ ok: false, refusal: result.refusal, message: result.message }, result.status);
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: appBasePath(deps.appAddress),
      'cache-control': 'no-store',
      'set-cookie': serializeSessionCookie(result.session, nowMs),
    },
  });
}
