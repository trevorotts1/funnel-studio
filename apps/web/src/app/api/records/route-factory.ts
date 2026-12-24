// GET /api/records?kind= : the stored records behind one list screen, for the
// signed-in company. The company comes from the session only; an address that
// names one changes nothing.

import {
  normalizeAlertRecords,
  normalizeIdeaRecords,
  normalizeTeamRecord,
} from '../../../components/more/model';
import type { MoreSource } from '../../../components/more/server';
import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { ApprovalsStore } from '../../../lib/approvals';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { readEngineRecords } from '../../../lib/engine-records';
import { isListKind, type ListKind } from '../../../lib/lists';
import { validateSession, type StoreSession } from '../../../lib/store';

// The engine's own record kinds behind each Funnels list.
const LIST_RECORDS: Record<ListKind, readonly string[]> = {
  pages: ['page_revision', 'skill06_publish', 'destination'],
  quizzes: ['quiz'],
  tests: ['experiment', 'decision'],
  leads: ['assignment_outcome'],
};

function refuse(refusal: string, message: string, status: number): Response {
  return jsonResponse({ ok: false, refusal, message }, status);
}

type WaitingApprovals = Pick<ApprovalsStore, 'listWaiting'>;

// The app keeps the approvals, not the engine; the list needs only what each open one asks for.
async function openAsks(approvals: WaitingApprovals | null, companyId: string) {
  if (!approvals) throw new Error('approvals are not connected');
  return (await approvals.listWaiting(companyId)).map(({ approval_id, run_id, status, request: { kind, object } }) => ({
    client_id: companyId,
    run_id,
    kind: 'approval',
    record_id: approval_id,
    revision: 1,
    body: { status, request: { kind, object } },
  }));
}

export function makeRecordsHandler(
  getVerifier: () => SessionVerifier | null,
  getMoreSource: () => MoreSource,
  getApprovals: () => WaitingApprovals | null,
) {
  return async function GET(request: Request): Promise<Response> {
    const frame = request.headers.get('x-fs-frame') === '1';
    if (!readSessionHeader(request) && (frame || !readSessionCookieToken(request))) {
      return refuse('no_session', 'A session is needed.', 401);
    }
    const verifier = getVerifier();
    if (!verifier) return refuse('records_unavailable', 'The records are not available right now.', 503);
    const verified = await requireSession(request, verifier, { allowCookie: !frame });
    if (!verified.ok) return verified.response;
    let session: StoreSession;
    try {
      session = validateSession({
        userId: verified.claims.owner_id,
        companyId: verified.claims.company_id,
        role: verified.claims.role,
      });
    } catch {
      return refuse('invalid_session', 'The session is not valid.', 401);
    }

    const kind = new URL(request.url).searchParams.get('kind');
    const { companyId } = session;
    try {
      if (isListKind(kind)) {
        const [records, asks] = await Promise.all([
          readEngineRecords(session, LIST_RECORDS[kind]),
          kind === 'pages' ? openAsks(getApprovals(), companyId) : [],
        ]);
        return jsonResponse({ ok: true, records: [...records, ...asks] });
      }
      if (kind === 'alerts') {
        const alerts = normalizeAlertRecords(await getMoreSource().listCompanyAlerts(companyId), companyId);
        return jsonResponse({ ok: true, alerts });
      }
      if (kind === 'ideas') {
        const ideas = normalizeIdeaRecords(await getMoreSource().listCompanyIdeas(companyId), companyId);
        return jsonResponse({ ok: true, ideas });
      }
      if (kind === 'team') {
        const team = normalizeTeamRecord(await getMoreSource().readCompanyTeam(companyId), companyId);
        return jsonResponse({ ok: true, team });
      }
    } catch {
      return refuse('records_unavailable', 'The records are not available right now.', 502);
    }
    return refuse('bad_request', 'There is no such list.', 400);
  };
}
