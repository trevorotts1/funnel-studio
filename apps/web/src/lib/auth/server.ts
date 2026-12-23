import { normalizedAddress } from './address';
import type { AuthDeps } from './deps';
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
    issuer: new SupabaseSessionIssuer(client),
    verifier: new SupabaseSessionVerifier(client),
    appAddress,
  };
}
