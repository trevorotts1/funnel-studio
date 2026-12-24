import type { User } from '@supabase/supabase-js';
import type { AuthDeps } from './deps';
import { isLocked, LOCK_MS, pruneGuard, refusal, WRONG_CODE_LIMIT, type DirectRefusal } from './direct';
import { normalizeEmail } from './keys';
import { isoSeconds, type Session } from './session';
import { createSupabaseSessionClient } from './supabase';

// F109-A5: the second sign-in step of a named BlackCEO support account, with
// Supabase's own authenticator-app (TOTP) factor. Every call runs as the person
// who typed the emailed code, never with the server key, so Supabase's own
// rules hold: once a factor is verified, nobody can add another without it.

export type SecondStep = { token: string; setup: { qr_code: string; secret: string } | null };

const unavailable = () => refusal('sign_in_unavailable', 'Sign-in is not available right now.', 503);

function appFactors(user: User) {
  const totp = (user.factors ?? []).filter((factor) => factor.factor_type === 'totp');
  return {
    verified: totp.filter((factor) => factor.status === 'verified'),
    unfinished: totp.filter((factor) => factor.status !== 'verified'),
  };
}

// After the emailed code: a first-time account gets a key to put in its
// authenticator app; everyone else is only asked for the code.
export async function beginSecondStep(token: string): Promise<{ ok: true; second_step: SecondStep } | DirectRefusal> {
  const client = createSupabaseSessionClient(token);
  const user = client ? (await client.auth.getUser()).data.user : null;
  if (!client || !user) return unavailable();
  const { verified, unfinished } = appFactors(user);
  if (verified.length > 0) return { ok: true, second_step: { token, setup: null } };
  // A set-up that was started and left would block a new one of the same name.
  for (const factor of unfinished) {
    const { error } = await client.auth.mfa.unenroll({ factorId: factor.id });
    if (error) return unavailable();
  }
  const { data, error } = await client.auth.mfa.enroll({ factorType: 'totp', issuer: 'Funnel Studio' });
  if (error || !data) return unavailable();
  return { ok: true, second_step: { token, setup: { qr_code: data.totp.qr_code, secret: data.totp.secret } } };
}

export async function finishSecondStep(
  deps: AuthDeps,
  input: { token: unknown; code: unknown },
  nowMs: number,
): Promise<{ ok: true; session: Pick<Session, 'token' | 'expires_at'> } | DirectRefusal> {
  const expired = refusal('second_step_expired', 'This sign-in has run out. Start again with your email address.', 401);
  if (typeof input.token !== 'string' || input.token.length === 0) return expired;
  const client = createSupabaseSessionClient(input.token);
  if (!client) return unavailable();
  const { data, error: userError } = await client.auth.getUser();
  if (!data.user) return userError?.status === 401 || userError?.status === 403 ? expired : unavailable();
  const email = normalizeEmail(data.user.email ?? '');
  if (!email || !deps.namedAccounts?.includes(data.user.id)) {
    return refusal('not_member', 'This sign-in is not linked to that company.', 403);
  }
  const code = typeof input.code === 'string' ? input.code.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(code)) {
    return refusal('code_malformed', 'Type the 6 numbers your authenticator app shows.', 400);
  }

  const locked = refusal('sign_in_locked', 'Three wrong codes lock this email for an hour.', 423);
  const guard = pruneGuard(await deps.store.readSignInGuard(email), nowMs);
  if (isLocked(guard, nowMs)) return locked;
  // Counted before the code is checked, so many tries at once cannot pass the limit.
  const { wrong_codes: tries } = await deps.store.recordWrongSignInCode(
    email,
    isoSeconds(nowMs),
    isoSeconds(nowMs + LOCK_MS),
  );
  if (tries > WRONG_CODE_LIMIT) return locked;

  const { verified, unfinished } = appFactors(data.user);
  const factor = verified[0] ?? unfinished[0];
  if (!factor) return expired;
  const checked = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
  if (checked.error || !checked.data) {
    if (checked.error?.code !== 'mfa_verification_failed') return unavailable();
    if (tries >= WRONG_CODE_LIMIT) return locked;
    return refusal('wrong_code', 'That code is not right. Type the newest one your authenticator app shows.', 401);
  }
  await deps.store.writeSignInGuard(email, { ...guard, wrong_codes: 0, locked_until: null });
  return {
    ok: true,
    session: {
      token: checked.data.access_token,
      expires_at: isoSeconds(nowMs + checked.data.expires_in * 1000),
    },
  };
}
