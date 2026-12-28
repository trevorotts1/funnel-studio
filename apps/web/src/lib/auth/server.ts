import { parseAdminAccounts } from '../support';
import { normalizedAddress } from './address';
import type { AuthDeps } from './deps';
import { createSupabaseGoogleOAuth } from './google-supabase';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from './supabase';
import { SupabaseAuthStore, SupabaseSessionIssuer, SupabaseSessionVerifier } from './supabase-store';

// The production wiring for the auth routes. Missing or malformed settings
// return null, and the route answers 503 without naming an environment value.

export function getAuthDeps(): AuthDeps | null {
  const appAddress = process.env.APP_ADDRESS ?? process.env.NEXT_PUBLIC_APP_URL;
  if (!appAddress || normalizedAddress(appAddress) === null) return null;
  const adminEnv = readSupabaseAdminEnv();
  if (!adminEnv) return null;
  const client = createSupabaseAdminClient(adminEnv.url, adminEnv.key);
  return {
    store: new SupabaseAuthStore(client),
    // A client of its own: checking a sign-in code leaves that client signed in as
    // the person, and the store must keep the server key.
    issuer: new SupabaseSessionIssuer(createSupabaseAdminClient(adminEnv.url, adminEnv.key)),
    verifier: new SupabaseSessionVerifier(client),
    appAddress,
    namedAccounts: parseAdminAccounts(process.env.BLACKCEO_SUPPORT_ACCOUNTS),
    google: createSupabaseGoogleOAuth() ?? undefined,
  };
}
