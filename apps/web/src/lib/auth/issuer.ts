import type { RawIssuedSession, SessionClaims } from './session';

// The auth service (Supabase in production, a stand-in in tests) is reached
// only through these two small interfaces. No test reaches a live service.

export type IssueOwnerResult =
  | { ok: true; raw: RawIssuedSession }
  | { ok: false; reason: 'unknown_owner' | 'unavailable' };

export type VerifySignInResult =
  | { ok: true; raw: RawIssuedSession }
  | { ok: false; reason: 'wrong_code' | 'unavailable' };

export interface SessionIssuer {
  // Turns a checked owner id into a fresh session for one company (F96,
  // Design 12 lesson 6: the server makes a one-time code and checks it to get
  // a Supabase session; the company choice leads the hook).
  // companyId is optional only so older callers (F97 open link) still compile;
  // every new caller passes it so the access token hook stamps the right company.
  issueForOwner(ownerId: string, companyId?: string): Promise<IssueOwnerResult>;
  // Stores the chosen company on the auth user so the access token hook stamps it.
  setChosenCompany?(ownerId: string, companyId: string): Promise<void>;
  sendSignInCode(email: string): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }>;
  verifySignInCode(email: string, code: string): Promise<VerifySignInResult>;
}

export interface SessionVerifier {
  verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }>;
}
