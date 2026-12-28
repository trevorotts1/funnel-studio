import type { SessionIssuer, SessionVerifier } from './issuer';
import type { ScreenPrefs } from '../setup';
import type { StoreSession } from '../store';
import type { GoogleOAuth } from './google';
import type { AuthStore } from './store';

// Everything the auth routes need, handed in from the production runtime or a
// stand-in in tests.
export type AuthDeps = {
  store: AuthStore;
  issuer: SessionIssuer;
  verifier: SessionVerifier;
  appAddress: string;
  // Who must pass the second sign-in step and reaches /admin; missing means nobody.
  namedAccounts?: readonly string[];
  // Google sign-in through Supabase, when its environment is configured.
  google?: GoogleOAuth;
  // The person's saved look and menu width, handed to the frame with the session.
  prefsStore?: { readPrefs(session: StoreSession): Promise<ScreenPrefs> };
  now?: () => number;
};
