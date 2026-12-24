// F111 — the Health page's server side (Design 9, F111-A2 and A3).
//
// Checks the session, allows only BlackCEO support, then reads the stored jobs
// and today's use and hands the page its snapshot. A signed-out or non-support
// caller gets no company data at all.

import { authenticateRequest } from '../../lib/auth/http';
import type { SessionVerifier } from '../../lib/auth/issuer';
import type { JobStore } from '../../lib/jobs';
import {
  alertsForSnapshot,
  canOpenHealthPage,
  loadHealthSnapshot,
  type HealthPageModel,
} from '../../lib/usage';

export type HealthLoaderDeps = {
  verifier: SessionVerifier | null;
  store: JobStore | null;
  now?: () => Date;
  supportIds?: readonly string[];
  // The page has already checked a named support account with its second sign-in step.
  namedSupport?: boolean;
};

export async function loadHealthPageModel(
  request: Request,
  deps: HealthLoaderDeps,
): Promise<HealthPageModel> {
  if (!deps.verifier || !deps.store) {
    return { state: 'unavailable', message: 'Health is not available right now.' };
  }
  if (!deps.namedSupport) {
    const found = await authenticateRequest(request, deps.verifier, { allowCookie: true });
    if (!found.ok) return { state: 'signed_out' };
    const allowed = canOpenHealthPage(
      { owner_id: found.claims.owner_id, role: found.claims.role },
      { supportIds: deps.supportIds ?? [] },
    );
    if (!allowed) return { state: 'forbidden' };
  }
  try {
    const snapshot = await loadHealthSnapshot(deps.store, (deps.now ?? (() => new Date()))());
    return { state: 'ready', snapshot, alerts: alertsForSnapshot(snapshot) };
  } catch {
    return { state: 'unavailable', message: 'Health is not available right now.' };
  }
}
