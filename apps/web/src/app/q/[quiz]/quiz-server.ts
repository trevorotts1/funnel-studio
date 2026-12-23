// ICC-4 — the server side of the quiz host: the steps route and the page load.
//
// The route answers GET /q/:quiz/steps with the stored quiz steps, map and
// previews for the signed-in company, and accepts the engine commands the quiz
// host sends (map.read and quiz.step_pages are read from stored data here; a
// change that needs the engine is refused plainly until the engine dispatcher
// is folded in). The page load uses the same read for the first draw.

import { jsonResponse } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { SESSION_COOKIE, SESSION_HEADER, decodeSessionCookie, readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../../lib/contract/common';
import { readStoredQuiz, type QuizDbClient, type StoredQuizData } from './quiz-data';

export type QuizRouteDeps = {
  verifier: SessionVerifier;
  readQuiz: (companyId: string, quizId: string) => Promise<StoredQuizData | null>;
  now?: () => Date;
};

export type QuizRouteContext = { params: Promise<{ quiz?: string | string[] }> };

export function getQuizRouteDeps(): QuizRouteDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    readQuiz: (companyId, quizId) => readStoredQuiz(client as unknown as QuizDbClient, companyId, quizId),
  };
}

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function refuse(code: string, message: string, status: number): Response {
  return jsonResponse({ ok: false, refusal: code, message }, status);
}

type Authorised =
  | { ok: true; deps: QuizRouteDeps; companyId: string }
  | { ok: false; response: Response };

async function authorise(request: Request, getDeps: () => QuizRouteDeps | null): Promise<Authorised> {
  const frame = request.headers.get('x-fs-frame') === '1';
  const headerToken = readSessionHeader(request);
  const cookieToken = frame || headerToken ? null : readSessionCookieToken(request);
  if (!headerToken && !cookieToken) {
    return { ok: false, response: refuse('no_session', 'A session is needed.', 401) };
  }
  const deps = getDeps();
  if (!deps) {
    return { ok: false, response: refuse('quiz_unavailable', 'The quiz is not available right now.', 503) };
  }
  const token = headerToken ?? cookieToken;
  if (!token) return { ok: false, response: refuse('no_session', 'A session is needed.', 401) };
  try {
    const verified = await deps.verifier.verify(token);
    if (!verified.ok) return { ok: false, response: refuse('invalid_session', 'The session is not valid.', 401) };
    if (verified.claims.app_on !== true) {
      return { ok: false, response: jsonResponse({ ok: false, refusal: 'not_found', message: 'Not found.' }, 404) };
    }
    const companyId = verified.claims.company_id;
    if (typeof companyId !== 'string' || !ID_PATTERN.test(companyId)) {
      return { ok: false, response: refuse('invalid_session', 'The session is not valid.', 401) };
    }
    return { ok: true, deps, companyId };
  } catch {
    return { ok: false, response: refuse('invalid_session', 'The session is not valid.', 401) };
  }
}

async function quizIdFromContext(context: QuizRouteContext | undefined): Promise<string | null> {
  try {
    const params = await context?.params;
    const raw = params?.quiz;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string') return null;
    if (ID_PATTERN.test(value)) return value;
    const decoded = decodeURIComponent(value);
    return ID_PATTERN.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function observedAt(deps: QuizRouteDeps): string {
  const now = deps.now ? deps.now() : new Date();
  return isoSeconds(Number.isNaN(now.getTime()) ? Date.now() : now.getTime());
}

function refused(deps: QuizRouteDeps, message: string, failureCode = 'unavailable'): Response {
  return jsonResponse(
    {
      state: 'refused',
      failure_code: failureCode,
      message,
      observed_at: observedAt(deps),
    },
    200,
  );
}

function done(deps: QuizRouteDeps, details: unknown, observedVersion?: number): Response {
  const body: Record<string, unknown> = {
    state: 'done',
    details,
    observed_at: observedAt(deps),
  };
  if (typeof observedVersion === 'number') body.observed_version = observedVersion;
  return jsonResponse(body, 200);
}

export function makeQuizHandlers(getDeps: () => QuizRouteDeps | null) {
  async function get(request: Request, context?: QuizRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const quizId = await quizIdFromContext(context);
    if (!quizId) return refuse('quiz_id_invalid', 'The quiz reference is not valid.', 400);
    try {
      const data = await auth.deps.readQuiz(auth.companyId, quizId);
      if (!data) return refuse('quiz_not_found', 'That quiz could not be found.', 404);
      return jsonResponse({ ok: true, data }, 200);
    } catch {
      return refuse('quiz_unavailable', 'The quiz could not be loaded right now.', 503);
    }
  }

  async function post(request: Request, context?: QuizRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const quizId = await quizIdFromContext(context);
    if (!quizId) return refuse('quiz_id_invalid', 'The quiz reference is not valid.', 400);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return refuse('bad_request', 'Send a JSON object.', 400);
    }
    if (!isRecord(body)) return refuse('bad_request', 'Send a JSON object.', 400);
    if ('company_id' in body) return refuse('bad_request', 'The company comes from the signed-in session.', 400);
    const command = isRecord(body.command) ? body.command : body;
    const appCommand = typeof command.name === 'string' && isRecord(command.input);
    const actionCommand = typeof command.action === 'string' && isRecord(command.inputs);
    if (!appCommand && !actionCommand) {
      return refuse('bad_request', 'Send a valid quiz command.', 400);
    }

    if (command.action === 'map.read') {
      const inputs = command.inputs as Record<string, unknown>;
      const target = inputs.target;
      if (!isRecord(target) || target.target_kind !== 'quiz' || target.target_id !== quizId) {
        return refused(auth.deps, 'That map is not for this quiz.', 'invalid_input');
      }
      try {
        const data = await auth.deps.readQuiz(auth.companyId, quizId);
        if (!data?.initial_map) return refused(auth.deps, 'The map for this quiz is not stored yet.');
        return done(auth.deps, data.initial_map, data.initial_steps?.revision);
      } catch {
        return refused(auth.deps, 'The map could not be read right now.');
      }
    }

    if (command.name === 'quiz.step_pages' || command.action === 'quiz.step_pages') {
      const inputs = (appCommand ? command.input : command.inputs) as Record<string, unknown>;
      if (typeof inputs.page === 'string' && inputs.page !== quizId) {
        return refused(auth.deps, 'Those steps are not for this quiz.', 'invalid_input');
      }
      try {
        const data = await auth.deps.readQuiz(auth.companyId, quizId);
        if (!data?.initial_steps) return refused(auth.deps, 'The steps for this quiz are not stored yet.');
        return done(auth.deps, data.initial_steps, data.initial_steps.revision);
      } catch {
        return refused(auth.deps, 'The steps could not be read right now.');
      }
    }

    // shortcut: quiz changes need the F95 engine dispatcher, which is not folded into the app yet; they refuse plainly instead of writing a partial draft.
    return refused(
      auth.deps,
      'This change needs the quiz engine. The engine is not connected here yet.',
      'unavailable',
    );
  }

  return { get, post };
}

// First draw for /q/:quiz: reads the signed-in company's stored quiz from the
// request's session token. With no session or no stored quiz the host draws the
// loading state and asks the steps route from the browser.
export async function loadStoredQuizForPage(quizId: string): Promise<StoredQuizData | null> {
  if (!ID_PATTERN.test(quizId)) return null;
  let headerToken: string | null = null;
  let cookieToken: string | null = null;
  try {
    const nextHeaders = await import('next/headers');
    const [headerStore, cookieStore] = await Promise.all([nextHeaders.headers(), nextHeaders.cookies()]);
    const rawHeader = headerStore.get(SESSION_HEADER);
    headerToken = rawHeader && rawHeader.trim().length > 0 ? rawHeader.trim() : null;
    if (!headerToken) {
      const rawCookie = cookieStore.get(SESSION_COOKIE)?.value ?? null;
      if (rawCookie) cookieToken = decodeSessionCookie(rawCookie)?.access_token ?? null;
    }
  } catch {
    return null;
  }
  const token = headerToken ?? cookieToken;
  if (!token) return null;
  const deps = getQuizRouteDeps();
  if (!deps) return null;
  try {
    const verified = await deps.verifier.verify(token);
    if (!verified.ok || verified.claims.app_on !== true) return null;
    const companyId = verified.claims.company_id;
    if (typeof companyId !== 'string' || !ID_PATTERN.test(companyId)) return null;
    return await deps.readQuiz(companyId, quizId);
  } catch {
    return null;
  }
}
