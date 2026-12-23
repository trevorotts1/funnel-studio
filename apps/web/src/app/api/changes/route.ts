// F79 — the changes route: list the changes of one chat, accept, discard, or
// undo one line. Every handler checks the session first, then works with the
// company taken from the verified session; F94's store and approvals table
// keep every read and write inside that company.

import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import {
  currentChangesFeed,
  makeChangesHandlers,
  makeSupabaseChangesStore,
  type ChangesDeps,
} from '../../../lib/changes';
import type { StoreSession } from '../../../lib/store';

export const dynamic = 'force-dynamic';

function getChangesDeps(): ChangesDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session: StoreSession) => makeSupabaseChangesStore(client, session, currentChangesFeed()),
  };
}

const handlers = makeChangesHandlers(getChangesDeps);

export const GET = handlers.get;
export const POST = handlers.post;
