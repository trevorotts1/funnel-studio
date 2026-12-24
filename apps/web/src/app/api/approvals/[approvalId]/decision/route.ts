// F107 — the approval decision. The app sends a signed-in owner session; Command
// Center's mirror sends a fresh 60-second pass for that owner. Both decide the
// same record; a second decision returns the first and the action runs once.

import { getApprovalsDeps, makeApprovalsHandlers } from '../../../../../lib/approvals';

export const dynamic = 'force-dynamic';

const handlers = makeApprovalsHandlers(getApprovalsDeps);

export const POST = handlers.decide;
