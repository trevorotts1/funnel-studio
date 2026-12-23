import { getAuthDeps } from '../../../lib/auth/server';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { createSupabaseJobStore, type JobStore } from '../../../lib/jobs';
import { makeTodayLimitsHandler } from './handler';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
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
  return makeTodayLimitsHandler({ verifier, store })(request);
}
