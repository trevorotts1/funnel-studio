import { canonicalJson } from '../contract/common';
import { passSchema, type Pass } from './schema';
import { httpsOrigin, sameAppAddress } from './address';
import type { SessionIssuer } from './issuer';
import { parseEd25519PublicKey, verifyEd25519Signature } from './keys';
import { buildSession, type Session } from './session';
import type { AuthStore, MembershipRow, PairedBoxRow } from './store';

// F96-A1 and F96-A2: check the signature, the 60 seconds, the audience and the
// one use; give a session for that owner in that company. A pass from box A
// can only ever name box A's company, whatever it claims.

export type PassRefusalReason =
  | 'pass_malformed'
  | 'pass_box_not_paired'
  | 'pass_signed_by_another_box'
  | 'pass_wrong_signature'
  | 'pass_wrong_company'
  | 'pass_wrong_audience'
  | 'pass_not_yet_valid'
  | 'pass_late'
  | 'pass_used'
  | 'pass_sender_not_paired'
  | 'wrong_origin'
  | 'pass_owner_not_member'
  | 'pass_owner_not_owner'
  | 'pass_session_refused'
  | 'pass_unavailable';

export type PassRefusal = {
  ok: false;
  refusal: PassRefusalReason;
  message: string;
  status: number;
};

export type VerifiedPass = { ok: true; pass: Pass; box: PairedBoxRow };

// The UTF-8 canonical JSON of the pass without its signature, exactly as
// docs/CONTRACT.md section 6 fixes it.
export function passSigningText(pass: Omit<Pass, 'signature'> | Pass): string {
  const { signature: _signature, ...payload } = pass as Pass;
  return canonicalJson(payload);
}

function verifyWithBoxKey(box: PairedBoxRow, pass: Pass): boolean {
  const key = parseEd25519PublicKey(box.public_key);
  if (!key) return false;
  return verifyEd25519Signature(key, passSigningText(pass), pass.signature);
}

function refusal(refusal: PassRefusalReason, message: string, status: number): PassRefusal {
  return { ok: false, refusal, message, status };
}

export async function verifyPass(
  store: AuthStore,
  input: { pass: unknown; appAddress: string; origin?: unknown; formPost?: boolean },
  nowMs: number,
): Promise<VerifiedPass | PassRefusal> {
  const parsed = passSchema.safeParse(input.pass);
  if (!parsed.success) {
    return refusal('pass_malformed', 'The pass is not in the pass shape.', 400);
  }
  const pass = parsed.data;

  const box = await store.getPairedBox(pass.box_id);
  if (!box || box.revoked_at !== null) {
    return refusal('pass_box_not_paired', 'The pass names a box that is not paired with the app.', 403);
  }

  // The sender's origin must be the paired address of the box that signed the
  // pass. The server decides this, not the framed page. The top-page form post
  // is checked against its Referer in tradePass instead.
  if (input.formPost !== true) {
    const sender = typeof input.origin === 'string' ? httpsOrigin(input.origin) : null;
    if (!sender || sender !== httpsOrigin(box.box_address)) {
      return refusal('wrong_origin', 'The pass did not come from the box\'s paired address.', 403);
    }
  }

  // The signature must be this box's. Record which fault it is: another paired
  // box's key, or a changed pass.
  if (!verifyWithBoxKey(box, pass)) {
    const otherBoxes = await store.listPairedBoxes();
    const signedByAnother = otherBoxes.some((other) => other.id !== box.id && verifyWithBoxKey(other, pass));
    if (signedByAnother) {
      return refusal('pass_signed_by_another_box', 'The pass was signed by another box.', 401);
    }
    return refusal('pass_wrong_signature', 'The pass was changed or its signature is invalid.', 401);
  }

  // A pass from this box can only ever name this box's company.
  if (pass.company_id !== box.company_id) {
    return refusal('pass_wrong_company', 'The pass names a company other than the one this box is paired to.', 403);
  }

  if (!sameAppAddress(pass.audience, input.appAddress)) {
    return refusal('pass_wrong_audience', 'The pass was made for another address.', 401);
  }

  const issuedMs = Date.parse(pass.issued_at);
  const expiresMs = Date.parse(pass.expires_at);
  if (nowMs < issuedMs) {
    return refusal('pass_not_yet_valid', 'The pass is not valid yet.', 401);
  }
  if (nowMs >= expiresMs) {
    return refusal('pass_late', 'The pass is late: it is good for 60 seconds and has expired.', 401);
  }

  return { ok: true, pass, box };
}

export type TradeResult = { ok: true; session: Session } | PassRefusal;

// JOINCCMEM F5 OWNER-MEMBERSHIP: Command Center signs passes with its own
// registered owner id, which the app may not have a membership row for yet.
// The pass is already verified when this runs; seed the owner seat once in the
// same store the pass check reads.
type OwnerSeedStore = {
  insertMembership?(row: MembershipRow): Promise<unknown>;
  addMembership?(companyId: string, userId: string, role: 'owner' | 'member'): unknown;
  client?: {
    from(table: string): {
      insert(row: Record<string, unknown>): PromiseLike<{ error: { code?: string; message?: string } | null }>;
    };
  };
};

async function seedOwnerMembership(store: AuthStore, companyId: string, userId: string): Promise<MembershipRow | null> {
  const writer = store as unknown as OwnerSeedStore;
  if (typeof writer.insertMembership === 'function') {
    await writer.insertMembership({ company_id: companyId, user_id: userId, role: 'owner' });
  } else if (typeof writer.addMembership === 'function') {
    writer.addMembership(companyId, userId, 'owner');
  } else if (writer.client) {
    const { error } = await writer.client.from('memberships').insert({ company_id: companyId, user_id: userId, role: 'owner' });
    if (error && error.code !== '23505' && !/duplicate key/i.test(error.message ?? '')) {
      throw new Error('owner membership could not be stored');
    }
  } else {
    return null;
  }
  return store.getMembership(companyId, userId);
}

export async function tradePass(
  store: AuthStore,
  issuer: SessionIssuer,
  input: { pass: unknown; appAddress: string; origin?: unknown; senderOrigin?: string | null },
  nowMs: number,
): Promise<TradeResult> {
  const formPost = input.senderOrigin !== undefined;
  const verified = await verifyPass(
    store,
    { pass: input.pass, appAddress: input.appAddress, origin: input.origin, formPost },
    nowMs,
  );
  if (!verified.ok) return verified;
  const { pass, box } = verified;

  // A top-page pass arrives by form post. The browser's Referer must show the
  // paired box's own address as the sender (Design 1, proof 3).
  if (input.senderOrigin !== undefined) {
    const sender = input.senderOrigin ? httpsOrigin(input.senderOrigin) : null;
    if (!sender) {
      return refusal('pass_sender_not_paired', 'The form post did not say which paired address sent it.', 403);
    }
    if (sender !== httpsOrigin(box.box_address)) {
      return refusal('pass_sender_not_paired', 'The form post did not come from the pass box\'s paired address.', 403);
    }
  }

  // The owner must belong to the box's company. For a pass, that seat is the owner's.
  // A brand-new CC owner id gets that seat seeded; a person already seated in
  // another company is still refused rather than widened.
  let membership = await store.getMembership(box.company_id, pass.owner_id);
  if (!membership && (await store.getMembershipsForUser(pass.owner_id)).length === 0) {
    membership = await seedOwnerMembership(store, box.company_id, pass.owner_id);
  }
  if (!membership) {
    return refusal('pass_owner_not_member', 'The pass names a person who is not a member of that company.', 403);
  }
  if (membership.role !== 'owner') {
    return refusal('pass_owner_not_owner', 'The pass names a person who is not an owner of that company.', 403);
  }

  // One use: the unique pass_id row is claimed before a session is made.
  const nowIso = new Date(Math.floor(nowMs / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const used = await store.recordUsedPass({
    company_id: box.company_id,
    pass_id: pass.pass_id,
    box_id: box.id,
    owner_id: pass.owner_id,
    issued_at: pass.issued_at,
    expires_at: pass.expires_at,
    used_at: nowIso,
  });
  if (!used.ok) {
    return refusal('pass_used', 'This pass was used before.', 409);
  }

  let issued;
  try {
    issued = await issuer.issueForOwner(pass.owner_id, box.company_id);
  } catch {
    return refusal('pass_unavailable', 'The sign-in service is not available right now.', 503);
  }
  if (!issued.ok) {
    return refusal(
      'pass_unavailable',
      issued.reason === 'unknown_owner'
        ? 'The pass names a person who cannot be signed in.'
        : 'The sign-in service is not available right now.',
      issued.reason === 'unknown_owner' ? 403 : 503,
    );
  }

  const built = buildSession({
    raw: issued.raw,
    companyId: box.company_id,
    ownerId: pass.owner_id,
    fallbackRole: membership.role,
    nowMs,
  });
  if (!built.ok) {
    return refusal('pass_session_refused', built.message, 403);
  }
  return { ok: true, session: built.session };
}
