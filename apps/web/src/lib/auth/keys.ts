import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';

// Hashing and key helpers. No secret value is generated, logged or returned
// except the one-time code a caller has just typed and the session it earns.

export function hashText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 320) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  if (/[\r\n]/.test(email)) return null;
  return email;
}

export function emailHash(normalizedEmail: string): string {
  return hashText(`email:${normalizedEmail}`);
}

export function newPairingCode(): string {
  return randomBytes(24).toString('base64url');
}

export function pairingCodeHash(code: string): string {
  return hashText(`pair:${code}`);
}

// The public half a Command Center box sends when it pairs: an Ed25519 key as
// an SPKI PEM, a raw 32-byte key in base64url/base64, or a JWK. Anything else
// is refused before it reaches the database.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function parseEd25519PublicKey(text: string): KeyObject | null {
  const value = text.trim();
  let key: KeyObject;
  try {
    if (value.startsWith('-----BEGIN')) {
      key = createPublicKey(value);
    } else if (value.startsWith('{')) {
      const jwk = JSON.parse(value) as { kty?: string; crv?: string };
      if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519') return null;
      key = createPublicKey({ key: jwk, format: 'jwk' });
    } else {
      if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
      const raw = Buffer.from(value, 'base64url');
      if (raw.length !== 32) return null;
      key = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
        format: 'der',
        type: 'spki',
      });
    }
  } catch {
    return null;
  }
  return key.asymmetricKeyType === 'ed25519' ? key : null;
}

export function verifyEd25519Signature(publicKey: KeyObject, data: string, signature: string): boolean {
  if (!/^[A-Za-z0-9_-]{8,512}$/.test(signature)) return false;
  let sig: Buffer;
  try {
    sig = Buffer.from(signature, 'base64url');
  } catch {
    return false;
  }
  if (sig.length !== 64) return false;
  if (sig.toString('base64url') !== signature) return false;
  try {
    return verify(null, Buffer.from(data, 'utf8'), publicKey, sig);
  } catch {
    return false;
  }
}
