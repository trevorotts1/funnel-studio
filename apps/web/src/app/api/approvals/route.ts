// F107 — the approvals collection: list this company's approvals and the
// "waiting on you" rows, or ask for a yes. Every handler checks the session
// first; the company comes from the verified session, never the body.

import { getApprovalsDeps, makeApprovalsHandlers } from '../../../lib/approvals';

export const dynamic = 'force-dynamic';

const handlers = makeApprovalsHandlers(getApprovalsDeps);

export const GET = handlers.list;
export const POST = handlers.ask;
