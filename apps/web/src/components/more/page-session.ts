// Server-only glue for the six F91 screen pages: reads the session token the
// middleware and F96 use (header inside a frame, first-party cookie as a top
// page) and hands it to resolvePageCaller. No cookie is set or read here beyond
// the token check; no company data is read without a verified session.

import { cookies, headers } from 'next/headers';
import { getAuthDeps } from '../../lib/auth/server';
import { SESSION_COOKIE, SESSION_HEADER } from '../../lib/auth/session-constants';
import { resolvePageCaller, type PageCaller } from './server';

export async function pageCaller(): Promise<PageCaller> {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  const headerToken = headerStore.get(SESSION_HEADER);
  const cookieToken = cookieStore.get(SESSION_COOKIE)?.value ?? null;
  return resolvePageCaller({ headerToken, cookieToken }, getAuthDeps());
}
