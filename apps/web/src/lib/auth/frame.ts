import { passSchema, type Pass } from './schema';
import { httpsOrigin } from './address';
import type { PairedBoxRow } from './store';

// F96-A4 and Design 1: the app may be framed only by paired Command Center
// addresses, and a browser message carrying a pass is accepted only from the
// paired address of the box that signed it.

export type FrameBox = Pick<PairedBoxRow, 'id' | 'company_id' | 'box_address'>;

export const FRAME_MESSAGE_PASS = 'ufa:pass';
export const FRAME_MESSAGE_REQUEST_PASS = 'ufa:request-pass';
export const FRAME_MESSAGE_READY = 'ufa:ready';

// One paired origin per box, normalised and deduplicated; anything that is not
// an https address is left out.
export function pairedOrigins(boxes: readonly FrameBox[]): string[] {
  const origins: string[] = [];
  for (const box of boxes) {
    const origin = httpsOrigin(box.box_address);
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

// The frame rule on every answer: frame-ancestors names paired addresses only,
// and nothing else (no wildcard, no self). With no paired box, nothing frames.
export function frameAncestorsHeader(boxes: readonly FrameBox[]): string {
  const origins = pairedOrigins(boxes);
  return `frame-ancestors ${origins.length > 0 ? origins.join(' ') : "'none'"}`;
}

export function isPairedFrameOrigin(boxes: readonly FrameBox[], origin: string): boolean {
  const originNorm = httpsOrigin(origin);
  return originNorm !== null && pairedOrigins(boxes).includes(originNorm);
}

export type ParsedFrameMessage =
  | { kind: 'pass'; pass: Pass; box: FrameBox; origin: string }
  | { kind: 'ignored' };

function passFromMessage(data: unknown): Pass | null {
  if (data === null || typeof data !== 'object') return null;
  // The pass may come bare or inside { type, pass }. Both are checked against
  // the frozen pass schema; the origin check below is the gate.
  const bare = passSchema.safeParse(data);
  if (bare.success) return bare.data;
  const wrapped = passSchema.safeParse((data as { pass?: unknown }).pass);
  if (wrapped.success) return wrapped.data;
  return null;
}

// A message from any origin that is not a paired address is ignored. A message
// from paired box B that carries a pass naming box A is ignored too: a pass is
// accepted only from the paired address of the box that signs it.
export function parseFrameMessage(origin: string, data: unknown, boxes: readonly FrameBox[]): ParsedFrameMessage {
  const originNorm = httpsOrigin(origin);
  if (!originNorm) return { kind: 'ignored' };
  const box = boxes.find((candidate) => httpsOrigin(candidate.box_address) === originNorm);
  if (!box) return { kind: 'ignored' };
  const pass = passFromMessage(data);
  if (!pass || pass.box_id !== box.id) return { kind: 'ignored' };
  return { kind: 'pass', pass, box, origin: originNorm };
}

// When the frame asks Command Center for a fresh pass, it targets the paired
// origin it accepted its last pass from; never a wildcard once known.
export function requestPassTarget(establishedOrigin: string | null, boxes: readonly FrameBox[]): string {
  if (establishedOrigin && isPairedFrameOrigin(boxes, establishedOrigin)) return establishedOrigin;
  const origins = pairedOrigins(boxes);
  return origins.length === 1 ? origins[0] : '*';
}

export function requestPassMessage(): { type: string } {
  return { type: FRAME_MESSAGE_REQUEST_PASS };
}

export function readyMessage(): { type: string } {
  return { type: FRAME_MESSAGE_READY };
}

// Ask for a fresh pass when the session is close to running out: 60 seconds
// before it ends, or half its life when it is shorter than two minutes.
export const FRESH_PASS_BEFORE_MS = 60_000;

export function msUntilFreshPass(
  session: { issued_at: string; expires_at: string },
  nowMs: number,
): number {
  const issuedMs = Date.parse(session.issued_at);
  const expiresMs = Date.parse(session.expires_at);
  const life = Math.max(0, expiresMs - issuedMs);
  const lead = Math.min(FRESH_PASS_BEFORE_MS, Math.floor(life / 2));
  return Math.max(0, expiresMs - lead - nowMs);
}

export function sessionIsCloseToRunningOut(session: { issued_at: string; expires_at: string }, nowMs: number): boolean {
  return msUntilFreshPass(session, nowMs) === 0;
}
