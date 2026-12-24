import type { SessionIssuer, SessionVerifier } from './issuer';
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
  now?: () => number;
};
