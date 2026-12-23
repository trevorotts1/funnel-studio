import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export type SupabaseClientFactory = typeof createClient;

// The server-key Supabase client for the auth server place only (trading a
// pass, pairing a box, the keeper and the session verifier). Created lazily
// from the environment; never logged, never sent to a browser, never used in tests.

export function readSupabaseAdminEnv(): { url: string; key: string } | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return null;
  return { url, key };
}

export function createSupabaseAdminClient(
  url: string,
  key: string,
  makeClient: SupabaseClientFactory = createClient,
): SupabaseClient {
  return makeClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

// The signed-in person's own client for ordinary data routes: the publishable
// key plus their access token, so the database row rules apply to every query.
export function readSupabaseSessionEnv(): { url: string; key: string } | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return null;
  return { url, key };
}

export function createSupabaseSessionClient(
  accessToken: string,
  makeClient: SupabaseClientFactory = createClient,
): SupabaseClient | null {
  const env = readSupabaseSessionEnv();
  if (!env) return null;
  return makeClient(env.url, env.key, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
