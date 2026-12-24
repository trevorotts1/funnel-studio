// Shared plain words and timing for F104's sign-in window. Browser-safe: no
// Node imports, no colours of their own.

export const CAF_SIGNIN_PLAIN_LINE =
  "You are typing into Convert & Flow's own sign-in page. We do not keep your password.";
export const CAF_SIGNIN_IDLE_SECONDS = 600;
export const CAF_SIGNIN_IDLE_MS = CAF_SIGNIN_IDLE_SECONDS * 1000;
export const CAF_SIGNIN_POLL_MS = 1000;
export const CAF_SIGNIN_IDLE_LINE = 'The sign-in window closed after ten idle minutes.';
export const CAF_SIGNIN_DONE_LINE = 'The sign-in window closed when the sign-in was done.';

export type SignInWindowCloseReason = 'done' | 'idle' | null;

export function idleRemainingMs(
  lastActivityMs: number,
  nowMs: number,
  idleLimitMs: number = CAF_SIGNIN_IDLE_MS,
): number {
  return Math.max(0, lastActivityMs + idleLimitMs - nowMs);
}

export function idleExpired(
  lastActivityMs: number,
  nowMs: number,
  idleLimitMs: number = CAF_SIGNIN_IDLE_MS,
): boolean {
  return idleRemainingMs(lastActivityMs, nowMs, idleLimitMs) === 0;
}

// The sign-in window closes itself when the sign-in is done, or after ten
// idle minutes with no key or click.
export function signInWindowCloseReason(input: {
  done: boolean;
  lastActivityMs: number;
  nowMs: number;
  idleLimitMs?: number;
}): SignInWindowCloseReason {
  if (input.done) return 'done';
  if (idleExpired(input.lastActivityMs, input.nowMs, input.idleLimitMs)) return 'idle';
  return null;
}

export function cafSignInKeyRequest(
  windowId: string,
  key: string,
): { window_id: string; kind: 'key'; key: string } {
  return { window_id: windowId, kind: 'key', key };
}

export function cafSignInClickRequest(
  windowId: string,
  x: number,
  y: number,
): { window_id: string; kind: 'click'; x: number; y: number } {
  return { window_id: windowId, kind: 'click', x, y };
}
