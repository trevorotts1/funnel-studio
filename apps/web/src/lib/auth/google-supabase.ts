import { createServerClient, parseCookieHeader, serializeCookieHeader } from '@supabase/ssr';
import type { GoogleOAuth } from './google';
import { readSupabaseSessionEnv } from './supabase';

// Supabase's PKCE Google flow on the server. Only the PKCE verifier cookies
// leave this adapter: the app's session is its own first-party cookie.

function pkceCookies(cookies: { name: string; value: string; options: Record<string, unknown> }[]): string[] {
  return cookies
    .filter((cookie) => cookie.name.endsWith('-code-verifier'))
    .map((cookie) => serializeCookieHeader(cookie.name, cookie.value, cookie.options));
}

export function createSupabaseGoogleOAuth(
  env = readSupabaseSessionEnv(),
  makeClient: typeof createServerClient = createServerClient,
): GoogleOAuth | null {
  if (!env) return null;
  const clientFor = (request: Request, sink: string[]) =>
    makeClient(env.url, env.key, {
      cookies: {
        getAll: () => parseCookieHeader(request.headers.get('cookie') ?? ''),
        setAll: (cookies) => {
          sink.push(...pkceCookies(cookies));
        },
      },
    });

  return {
    async start({ callbackUrl, request }) {
      const sink: string[] = [];
      try {
        const client = clientFor(request, sink);
        const { data, error } = await client.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: callbackUrl, skipBrowserRedirect: true },
        });
        if (error || !data?.url) {
          return { ok: false, refusal: 'google_unavailable', message: 'Google sign-in is not available right now.', status: 503 };
        }
        return { ok: true, url: data.url, setCookies: sink };
      } catch {
        return { ok: false, refusal: 'google_unavailable', message: 'Google sign-in is not available right now.', status: 503 };
      }
    },

    async exchange({ code, request }) {
      const sink: string[] = [];
      try {
        const client = clientFor(request, sink);
        const { data, error } = await client.auth.exchangeCodeForSession(code);
        if (error || !data?.user) {
          return { ok: false, refusal: 'google_refused', message: 'Google sign-in could not be completed.', status: 401, setCookies: sink };
        }
        return {
          ok: true,
          identity: { userId: data.user.id, email: data.user.email ?? null },
          setCookies: sink,
        };
      } catch {
        return { ok: false, refusal: 'google_unavailable', message: 'Google sign-in is not available right now.', status: 503, setCookies: sink };
      }
    },
  };
}
