import * as React from 'react';
import { cookies, headers } from 'next/headers';
import { getAuthDeps } from '../../lib/auth/server';
import { SESSION_COOKIE, SESSION_HEADER } from '../../lib/auth/session-constants';
import type { SessionVerifier } from '../../lib/auth/issuer';
import { createSupabaseJobStore, type JobStore } from '../../lib/jobs';
import { adminToken, authoriseAdminToken, getSupportDeps, sessionTokenFromCookieValue } from '../../lib/support';
import { parseSupportIds } from '../../lib/usage';
import { HealthView } from '../../components/limits/HealthView';
import { loadHealthPageModel } from './loader';

// F111 — the Health page (Design 9): for BlackCEO support only. Re-read on
// every request so a stopped keeper shows within two minutes.
export const dynamic = 'force-dynamic';

async function healthRequest(): Promise<Request> {
  const [headerList, cookieList] = await Promise.all([headers(), cookies()]);
  const requestHeaders = new Headers();
  const cookie = cookieList
    .getAll()
    .map((item) => `${item.name}=${item.value}`)
    .join('; ');
  if (cookie) requestHeaders.set('cookie', cookie);
  const token = headerList.get(SESSION_HEADER);
  if (token) requestHeaders.set(SESSION_HEADER, token);
  return new Request('https://studio.example.test/health', { headers: requestHeaders });
}

// A support person has no company: the same check as /admin lets a named account in.
async function isNamedSupport(): Promise<boolean> {
  const token = adminToken(await headers(), sessionTokenFromCookieValue((await cookies()).get(SESSION_COOKIE)?.value));
  const deps = token ? getSupportDeps() : null;
  return deps !== null && (await authoriseAdminToken(token, deps)).ok;
}

export default async function HealthPage() {
  const request = await healthRequest();
  let verifier: SessionVerifier | null = null;
  let store: JobStore | null = null;
  try {
    const auth = getAuthDeps();
    verifier = auth?.verifier ?? null;
    if (auth) store = createSupabaseJobStore();
  } catch {
    verifier = null;
    store = null;
  }
  const supportIds = parseSupportIds(process.env.BLACKCEO_SUPPORT_IDS);
  const model = await loadHealthPageModel(request, {
    verifier,
    store,
    supportIds,
    namedSupport: await isNamedSupport(),
  });
  return <HealthView model={model} />;
}
