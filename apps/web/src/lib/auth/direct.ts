import { idSchema } from '../contract/common';
import { normalizeEmail } from './keys';
import type { SessionIssuer } from './issuer';
import { buildSession, isoSeconds, type Session } from './session';
import { EMPTY_GUARD, type AuthStore, type MembershipRow, type SignInGuard } from './store';

// F96-A6 and Design 9: the direct sign-in is email, then a one-time code. It
// gives the same session shape as the pass. Three wrong codes lock that email
// for an hour; three codes an hour is the send limit.

export const MAX_CODES_PER_HOUR = 3;
export const WRONG_CODE_LIMIT = 3;
export const LOCK_MS = 60 * 60 * 1000;
export const CODE_WINDOW_MS = 60 * 60 * 1000;
export const GENERIC_CODE_SENT = 'If that email is on file, a sign-in code has been sent.';

export type DirectRefusalReason =
  | 'email_invalid'
  | 'code_malformed'
  | 'code_not_requested'
  | 'sign_in_rate_limited'
  | 'wrong_code'
  | 'sign_in_locked'
  | 'sign_in_unavailable'
  | 'not_member'
  | 'direct_session_refused'
  | 'second_step_required'
  | 'second_step_expired';

export type DirectRefusal = {
  ok: false;
  refusal: DirectRefusalReason;
  message: string;
  status: number;
  // Only with second_step_required: the named account's first-step session.
  firstStepToken?: string;
};

export type RequestCodeResult = { ok: true; message: string } | DirectRefusal;
export type VerifyDirectResult = { ok: true; session: Session } | DirectRefusal;

export function refusal(refusal: DirectRefusalReason, message: string, status: number): DirectRefusal {
  return { ok: false, refusal, message, status };
}

export function pruneGuard(guard: SignInGuard, nowMs: number): SignInGuard {
  const cutoff = nowMs - CODE_WINDOW_MS;
  const codes = guard.codes_sent.filter((at) => Date.parse(at) > cutoff);
  let wrong = guard.wrong_codes;
  let locked = guard.locked_until;
  if (locked && nowMs >= Date.parse(locked)) {
    // The hour is over: a fresh set of tries.
    locked = null;
    wrong = 0;
  }
  return { wrong_codes: wrong, locked_until: locked, codes_sent: codes };
}

export function isLocked(guard: SignInGuard, nowMs: number): boolean {
  return guard.locked_until !== null && nowMs < Date.parse(guard.locked_until);
}

export async function requestSignInCode(
  store: AuthStore,
  issuer: SessionIssuer,
  input: { email: unknown },
  nowMs: number,
): Promise<RequestCodeResult> {
  const email = typeof input.email === 'string' ? normalizeEmail(input.email) : null;
  if (!email) return refusal('email_invalid', 'Type the email address on file.', 400);
  const guard = pruneGuard(await store.readSignInGuard(email), nowMs);
  if (isLocked(guard, nowMs)) {
    return refusal('sign_in_locked', 'This email is locked for an hour after three wrong codes.', 423);
  }
  if (guard.codes_sent.length >= MAX_CODES_PER_HOUR) {
    return refusal('sign_in_rate_limited', 'Slow down: three sign-in codes an hour for one email.', 429);
  }
  let sent;
  try {
    sent = await issuer.sendSignInCode(email);
  } catch {
    return refusal('sign_in_unavailable', 'Sign-in codes cannot be sent right now.', 503);
  }
  if (!sent.ok) {
    return refusal('sign_in_unavailable', 'Sign-in codes cannot be sent right now.', 503);
  }
  guard.codes_sent.push(isoSeconds(nowMs));
  await store.writeSignInGuard(email, guard);
  return { ok: true, message: GENERIC_CODE_SENT };
}

export function pickMembership(memberships: MembershipRow[], companyId: string | null): MembershipRow | null {
  if (memberships.length === 0) return null;
  if (companyId) return memberships.find((row) => row.company_id === companyId) ?? null;
  if (memberships.length === 1) return memberships[0];
  return (
    [...memberships].sort((a, b) => {
      if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
      return a.company_id.localeCompare(b.company_id);
    })[0] ?? null
  );
}

export async function verifyDirectSignIn(
  store: AuthStore,
  issuer: SessionIssuer,
  input: { email: unknown; code: unknown; companyId?: unknown },
  nowMs: number,
  namedAccounts: readonly string[] = [],
): Promise<VerifyDirectResult> {
  const email = typeof input.email === 'string' ? normalizeEmail(input.email) : null;
  if (!email) return refusal('email_invalid', 'Type the email address on file.', 400);
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  if (code.length === 0 || code.length > 64) {
    return refusal('code_malformed', 'Type the code from the email.', 400);
  }
  let requestedCompany: string | null = null;
  if (input.companyId !== undefined && input.companyId !== null) {
    const parsed = idSchema.safeParse(input.companyId);
    if (!parsed.success) return refusal('not_member', 'That company is not one of yours.', 403);
    requestedCompany = parsed.data;
  }

  const guard = pruneGuard(await store.readSignInGuard(email), nowMs);
  if (isLocked(guard, nowMs)) {
    await store.writeSignInGuard(email, guard);
    return refusal('sign_in_locked', 'This email is locked for an hour after three wrong codes.', 423);
  }
  if (guard.codes_sent.length === 0) {
    await store.writeSignInGuard(email, guard);
    return refusal('code_not_requested', 'Request a sign-in code first.', 400);
  }

  // Find the person and pick the company before the code is checked, and store
  // that choice so the token the check mints carries the company.
  let foundUserId: string | null = null;
  let membership: MembershipRow | null = null;
  try {
    foundUserId = await store.findUserId(email);
    if (foundUserId) {
      membership = pickMembership(await store.getMembershipsForUser(foundUserId), requestedCompany);
      if (membership) await issuer.setChosenCompany?.(foundUserId, membership.company_id);
    }
  } catch {
    return refusal('sign_in_unavailable', 'Sign-in is not available right now.', 503);
  }

  let verified;
  try {
    verified = await issuer.verifySignInCode(email, code);
  } catch {
    return refusal('sign_in_unavailable', 'Sign-in is not available right now.', 503);
  }
  if (!verified.ok) {
    if (verified.reason === 'unavailable') {
      return refusal('sign_in_unavailable', 'Sign-in is not available right now.', 503);
    }
    let counted: { wrong_codes: number; locked_until: string | null };
    try {
      counted = await store.recordWrongSignInCode(email, isoSeconds(nowMs), isoSeconds(nowMs + LOCK_MS));
    } catch {
      return refusal('sign_in_unavailable', 'Sign-in is not available right now.', 503);
    }
    if (counted.wrong_codes >= WRONG_CODE_LIMIT) {
      return refusal('sign_in_locked', 'Three wrong codes lock this email for an hour.', 423);
    }
    return refusal('wrong_code', 'That sign-in code is not right.', 401);
  }

  const ownerId = verified.raw.user.id;
  if (namedAccounts.includes(ownerId)) {
    // The wrong-code count is not cleared here: it also guards the second step.
    return {
      ...refusal('second_step_required', 'The second sign-in step is needed.', 403),
      firstStepToken: verified.raw.access_token,
    };
  }
  if (!membership || foundUserId !== ownerId) {
    return refusal('not_member', 'This sign-in is not linked to that company.', 403);
  }

  const built = buildSession({
    raw: verified.raw,
    companyId: membership.company_id,
    ownerId,
    fallbackRole: membership.role,
    nowMs,
  });
  if (!built.ok) {
    return refusal('direct_session_refused', built.message, 403);
  }

  // A right code clears the wrong-code count; the hour's send count stays.
  await store.writeSignInGuard(email, { ...guard, wrong_codes: 0, locked_until: null });
  return { ok: true, session: built.session };
}

export function emptyGuard(): SignInGuard {
  return { ...EMPTY_GUARD, codes_sent: [] };
}
