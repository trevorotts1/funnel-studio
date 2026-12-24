// F107 — one approval, with exactly what will go live and where, from stored records.

import { getApprovalsDeps, makeApprovalsHandlers } from '../../../../lib/approvals';

export const dynamic = 'force-dynamic';

const handlers = makeApprovalsHandlers(getApprovalsDeps);

export const GET = handlers.getOne;
