import { randomUUID } from 'node:crypto';
import { idSchema } from '../contract/common';
import { httpsOrigin, normalizedAddress } from './address';
import { newPairingCode, pairingCodeHash, parseEd25519PublicKey } from './keys';
import type { AuthStore, PairedBoxRow } from './store';

// F96-A5: a pairing code works once, for ten minutes, for one company.
// F96 entry: a one-time code plus a public key and an address make one
// paired_boxes row.

export const PAIRING_CODE_MINUTES = 10;

export type PairingRefusal =
  | 'pairing_code_unknown'
  | 'pairing_code_used'
  | 'pairing_code_expired'
  | 'pairing_public_key_invalid'
  | 'pairing_address_invalid';

export type PairResult =
  | { ok: true; box: Omit<PairedBoxRow, 'revoked_at' | 'owner_user_id'> }
  | { ok: false; refusal: PairingRefusal; message: string };

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Called by the admin (F109) to make a one-time code for one company. Only the
// hash is stored; the code itself is returned once to the admin. ownerUserId is
// the auth user the paired box will sign in.
export async function issuePairingCode(
  store: AuthStore,
  input: { companyId: string; createdBy: string; ownerUserId: string; nowMs: number },
): Promise<{ code: string; expiresAt: string }> {
  const companyId = idSchema.parse(input.companyId);
  const createdBy = idSchema.parse(input.createdBy);
  const ownerUserId = idSchema.parse(input.ownerUserId);
  const code = newPairingCode();
  const createdAt = isoSeconds(input.nowMs);
  const expiresAt = isoSeconds(input.nowMs + PAIRING_CODE_MINUTES * 60_000);
  await store.insertPairingCode({
    company_id: companyId,
    code_hash: pairingCodeHash(code),
    created_by: createdBy,
    created_at: createdAt,
    expires_at: expiresAt,
    used_at: null,
    used_by_box_id: null,
    owner_user_id: ownerUserId,
  });
  return { code, expiresAt };
}

export async function pairBox(
  store: AuthStore,
  input: { code: string; publicKey: string; boxAddress: string },
  nowMs: number,
): Promise<PairResult> {
  if (typeof input.code !== 'string' || input.code.length < 8 || input.code.length > 512) {
    return { ok: false, refusal: 'pairing_code_unknown', message: 'This pairing code is not known.' };
  }
  const publicKeyText = typeof input.publicKey === 'string' ? input.publicKey.trim() : '';
  if (!parseEd25519PublicKey(publicKeyText)) {
    return { ok: false, refusal: 'pairing_public_key_invalid', message: 'The public key is not an Ed25519 public key.' };
  }
  const addressText = typeof input.boxAddress === 'string' ? input.boxAddress.trim() : '';
  if (!httpsOrigin(addressText) || normalizedAddress(addressText) === null) {
    return { ok: false, refusal: 'pairing_address_invalid', message: 'The box address must be an https address.' };
  }
  if (addressText.length > 500 || /[\r\n\s]/.test(addressText)) {
    return { ok: false, refusal: 'pairing_address_invalid', message: 'The box address must be one https address.' };
  }

  const nowIso = isoSeconds(nowMs);
  const claimed = await store.consumePairingCode(pairingCodeHash(input.code), nowIso);
  if (!claimed.ok) {
    if (claimed.reason === 'used') {
      return { ok: false, refusal: 'pairing_code_used', message: 'This pairing code has already been used.' };
    }
    if (claimed.reason === 'expired') {
      return { ok: false, refusal: 'pairing_code_expired', message: 'This pairing code has expired; a code is good for ten minutes.' };
    }
    return { ok: false, refusal: 'pairing_code_unknown', message: 'This pairing code is not known.' };
  }

  // The company and the owner come from the code row, never from the request body.
  const box = await store.createPairedBox({
    id: randomUUID(),
    company_id: claimed.row.company_id,
    public_key: publicKeyText,
    box_address: addressText,
    paired_at: nowIso,
    owner_user_id: claimed.row.owner_user_id,
  });
  await store.attachPairingCode(claimed.row.code_hash, box.id);
  return {
    ok: true,
    box: {
      id: box.id,
      company_id: box.company_id,
      public_key: box.public_key,
      box_address: box.box_address,
      paired_at: box.paired_at,
    },
  };
}
