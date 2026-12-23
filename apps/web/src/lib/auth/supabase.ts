import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// The server-key Supabase client for the auth server place (trading a pass,
// pairing a box, and the frame rule's paired addresses). Created lazily from
// the environment; never logged, never sent to a browser, never used in tests.

export function readSupabaseAdminEnv(): { url: string; key: string } | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return null;
  return { url, key };
}

export function createSupabaseAdminClient(url: string, key: string): SupabaseClient {
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
