import { normalizedAddress } from './address';

// Google sign-in goes through Supabase's Google provider. The app only admits
// an existing account: the callback checks the app's own membership before a
// session is minted, and the Supabase before-user-created hook refuses new
// Google accounts.

export type GoogleOAuthFailure = {
  ok: false;
  refusal: string;
  message: string;
  status: number;
  setCookies?: string[];
};

export type GoogleStartResult = { ok: true; url: string; setCookies: string[] } | GoogleOAuthFailure;

export type GoogleExchangeResult =
  | { ok: true; identity: { userId: string; email: string | null }; setCookies: string[] }
  | GoogleOAuthFailure;

export interface GoogleOAuth {
  start(input: { callbackUrl: string; request: Request }): Promise<GoogleStartResult>;
  exchange(input: { code: string; request: Request }): Promise<GoogleExchangeResult>;
}

export function googleCallbackUrl(appAddress: string): string | null {
  const base = normalizedAddress(appAddress);
  return base ? `${base}/api/auth/google/callback` : null;
}
