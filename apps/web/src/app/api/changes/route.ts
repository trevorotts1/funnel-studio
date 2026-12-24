// F79 — the changes route: list the changes of one chat, accept, discard, or
// undo one line. Every handler checks the session first, then works with the
// company taken from the verified session; F94's store and approvals table
// keep every read and write inside that company.

import { getApprovalsDeps } from '../../../lib/approvals';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import {
  currentChangesFeed,
  makeChangesHandlers,
  makeSupabaseChangesStore,
  type ChangesDeps,
} from '../../../lib/changes';
import { decideThroughApprovals, engineChangesFeed } from '../../../lib/changes-feed';
import type { StoreSession } from '../../../lib/store';
import { createSessionThreadDeps } from '../../../lib/thread';

export const dynamic = 'force-dynamic';

function getChangesDeps(): ChangesDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  // The server key reads here, as in the store above; every read names the session's company.
  const thread = createSessionThreadDeps({ url: admin.url, publicKey: '', token: '', client, engineClient: client });
  const feed = currentChangesFeed() ?? engineChangesFeed(client, thread);
  const decide = decideThroughApprovals(getApprovalsDeps);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session: StoreSession) => makeSupabaseChangesStore(client, session, feed, decide),
  };
}

const handlers = makeChangesHandlers(getChangesDeps);

export const GET = handlers.get;
export const POST = handlers.post;
