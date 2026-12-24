import { getApprovalsDeps } from '../../../lib/approvals';
import { getAuthDeps } from '../../../lib/auth/server';
import { moreSource } from '../../../components/more/server';
import { makeRecordsHandler } from './route-factory';

export const dynamic = 'force-dynamic';

export const GET = makeRecordsHandler(
  () => getAuthDeps()?.verifier ?? null,
  moreSource,
  () => getApprovalsDeps()?.store ?? null,
);
