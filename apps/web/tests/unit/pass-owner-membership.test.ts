import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { IssueOwnerResult, SessionIssuer, VerifySignInResult } from '../../src/lib/auth/issuer';
import { passSigningText, tradePass } from '../../src/lib/auth/pass';
import { passSchema, type Pass } from '../../src/lib/auth/schema';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { SupabaseAuthStore } from '../../src/lib/auth/supabase-store';

// JOINCCMEM F5 OWNER-MEMBERSHIP: Command Center's pass names the owner id
// derived by ownerIdForIdentity (identity as-is when ID-shaped, else
// owner_<sha256(email)[:32]>). The first valid pass seeds that owner seat in
// the store the pass check reads; every other refusal stays intact.

const APP = 'https://app.example.com';
const CC_A = 'https://cc-a.example.com';
const CC_B = 'https://cc-b.example.com';
const T0 = Date.parse('2026-12-23T12:00:00Z');

const UUID_OWNER = '3f2b8c1a-5d4e-4f6a-9b7c-8d9e0f1a2b3c';
const HASHED_OWNER = 'owner_' + createHash('sha256').update('owner@example.test').digest('hex').slice(0, 32);
const FRESH_OWNER = '5a4b3c2d-1e0f-4a5b-8c9d-0e1f2a3b4c5d';

function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function newKeyPair(): { publicKeyPem: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

let passCounter = 0;

function passInput(over: Partial<{
  company_id: string;
  owner_id: string;
  box_id: string;
  issued_at: number;
  audience: string;
}> = {}) {
  const issuedMs = over.issued_at ?? T0;
  return {
    company_id: over.company_id ?? 'company_a',
    owner_id: over.owner_id ?? UUID_OWNER,
    pass_id: `pass_${++passCounter}`,
    issued_at: iso(issuedMs),
    expires_at: iso(issuedMs + 60_000),
    audience: over.audience ?? APP,
    box_id: over.box_id ?? 'box_a',
  };
}

function signPass(fields: Record<string, unknown>, privateKey: KeyObject): Pass {
  const signature = cryptoSign(
    null,
    Buffer.from(passSigningText(fields as unknown as Pass), 'utf8'),
    privateKey,
  ).toString('base64url');
  return passSchema.parse({ ...fields, signature });
}

class OwnerIssuer implements SessionIssuer {
  constructor(private readonly companies: Map<string, string>) {}

  async issueForOwner(ownerId: string, companyId?: string): Promise<IssueOwnerResult> {
    const company = this.companies.get(ownerId);
    if (!company || (companyId !== undefined && companyId !== company)) {
      return { ok: false, reason: 'unknown_owner' };
    }
    const nowSec = Math.floor(T0 / 1000);
    const b64 = (value: object) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    const app_metadata = { company_id: company, company_role: 'owner' };
    const access_token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ownerId, exp: nowSec + 3600, app_metadata })}.standin`;
    return {
      ok: true,
      raw: {
        access_token,
        refresh_token: 'standin-refresh',
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: nowSec + 3600,
        user: { id: ownerId, app_metadata },
      },
    };
  }

  async sendSignInCode(): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> {
    return { ok: true };
  }

  async verifySignInCode(): Promise<VerifySignInResult> {
    return { ok: false, reason: 'unavailable' };
  }
}

type FakeRow = Record<string, unknown>;

// Minimal Supabase client for SupabaseAuthStore: paired_boxes read, memberships
// read/insert, used_passes insert.
function fakeSupabaseStore(input: {
  boxPublicKey: string;
  insertRace?: boolean;
  insertError?: { code?: string; message?: string };
}) {
  const boxes: FakeRow[] = [
    {
      id: 'box_a',
      company_id: 'company_a',
      public_key: input.boxPublicKey,
      box_address: CC_A,
      paired_at: iso(T0),
      revoked_at: null,
    },
  ];
  let memberships: FakeRow[] = [];
  const inserted: FakeRow[] = [];
  const rowsFor = (table: string) => (table === 'paired_boxes' ? boxes : table === 'memberships' ? memberships : []);

  const client = {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const matches = (row: FakeRow) => filters.every(([col, value]) => row[col] === value);
      const chain = {
        select: () => chain,
        eq(col: string, value: unknown) {
          filters.push([col, value]);
          return chain;
        },
        is(col: string, value: unknown) {
          filters.push([col, value]);
          return chain;
        },
        maybeSingle: async () => ({ data: rowsFor(table).find(matches) ?? null, error: null }),
        insert: async (row: FakeRow) => {
          if (table === 'memberships') {
            if (input.insertRace) {
              memberships = [...memberships, { ...row }];
              return { error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
            if (input.insertError) return { error: input.insertError };
            inserted.push({ ...row });
            memberships = [...memberships, { ...row }];
          }
          return { error: null };
        },
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: rowsFor(table).filter(matches), error: null }).then(resolve, reject),
      };
      return chain;
    },
  };
  return { client, inserted, memberships: () => memberships };
}

test('JOINCCMEM F5 OWNER-MEMBERSHIP: first valid CC pass seeds the owner seat for its company', async () => {
  const keyA = newKeyPair();
  const store = new MemoryAuthStore();
  store.addCompany({ company_id: 'company_a', company_name: 'Company A', app_on: true });
  store.addBox({ id: 'box_a', company_id: 'company_a', public_key: keyA.publicKeyPem, box_address: CC_A });
  const issuer = new OwnerIssuer(new Map([[UUID_OWNER, 'company_a'], [HASHED_OWNER, 'company_a']]));
  assert.equal(store.memberships.length, 0);

  // Framed trade: CC sends a UUID-shaped registered identity as-is.
  const framedPass = signPass(passInput({ owner_id: UUID_OWNER, issued_at: T0 }), keyA.privateKey);
  const framed = await tradePass(
    store,
    issuer,
    { pass: framedPass, appAddress: APP, origin: `${CC_A}/funnel-studio` },
    T0,
  );
  assert.equal(framed.ok, true, 'a valid pass for a brand-new CC owner trades');
  if (framed.ok) {
    assert.equal(framed.session.company_id, 'company_a');
    assert.equal(framed.session.owner_id, UUID_OWNER);
    assert.equal(framed.session.role, 'owner');
  }
  assert.deepEqual(await store.getMembership('company_a', UUID_OWNER), {
    company_id: 'company_a',
    user_id: UUID_OWNER,
    role: 'owner',
  });

  // Top-page form post: hashed CC owner id is seeded as-is too.
  const formPass = signPass(passInput({ owner_id: HASHED_OWNER, issued_at: T0 }), keyA.privateKey);
  const form = await tradePass(
    store,
    issuer,
    { pass: formPass, appAddress: APP, senderOrigin: CC_A },
    T0,
  );
  assert.equal(form.ok, true, 'form-post pass for a fresh hashed owner trades');
  assert.deepEqual(await store.getMembership('company_a', HASHED_OWNER), {
    company_id: 'company_a',
    user_id: HASHED_OWNER,
    role: 'owner',
  });
  assert.equal(store.memberships.length, 2);
  assert.equal(store.usedPasses.length, 2);

  // Later passes for the same owner reuse the seat and add no duplicate row.
  const again = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: UUID_OWNER, issued_at: T0 }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(again.ok, true);
  assert.equal(store.memberships.length, 2);

  // Reuse of a pass is still refused.
  const replay = await tradePass(store, issuer, { pass: framedPass, appAddress: APP, origin: CC_A }, T0);
  assert.equal(replay.ok, false);
  if (!replay.ok) {
    assert.equal(replay.refusal, 'pass_used');
    assert.equal(replay.status, 409);
  }
  assert.equal(store.memberships.length, 2);
});

test('JOINCCMEM F5 OWNER-MEMBERSHIP: every existing pass refusal stays intact and never seeds a seat', async () => {
  const keyA = newKeyPair();
  const store = new MemoryAuthStore();
  store.addCompany({ company_id: 'company_a', company_name: 'Company A', app_on: true });
  store.addCompany({ company_id: 'company_b', company_name: 'Company B', app_on: true });
  store.addBox({ id: 'box_a', company_id: 'company_a', public_key: keyA.publicKeyPem, box_address: CC_A });
  store.addMembership('company_b', 'known_elsewhere', 'owner');
  store.addMembership('company_a', 'member_a', 'member');
  const issuer = new OwnerIssuer(new Map([['known_elsewhere', 'company_b'], ['member_a', 'company_a']]));
  const before = store.memberships.length;

  // Malformed pass.
  let r = await tradePass(store, issuer, { pass: { company_id: 'company_a' }, appAddress: APP, origin: CC_A }, T0);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.refusal, 'pass_malformed');

  // Changed after signing: owner id edited under a valid signature.
  const signed = signPass(passInput({ owner_id: FRESH_OWNER, issued_at: T0 }), keyA.privateKey);
  r = await tradePass(store, issuer, { pass: { ...signed, owner_id: 'other_fresh_owner' }, appAddress: APP, origin: CC_A }, T0);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.refusal, 'pass_wrong_signature');

  // Wrong company.
  r = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ company_id: 'company_b', owner_id: FRESH_OWNER }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.refusal, 'pass_wrong_company');

  // Wrong audience.
  r = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: FRESH_OWNER, audience: 'https://other.example.com' }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.refusal, 'pass_wrong_audience');

  // Wrong sender origin.
  r = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: FRESH_OWNER }), keyA.privateKey), appAddress: APP, origin: CC_B },
    T0,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.refusal, 'wrong_origin');

  // Late pass.
  r = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: FRESH_OWNER, issued_at: T0 - 120_000 }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.refusal, 'pass_late');

  // None of the refused passes created a seat.
  assert.equal(store.memberships.length, before);
  assert.equal(await store.getMembership('company_a', FRESH_OWNER), null);
  assert.equal(await store.getMembership('company_a', 'other_fresh_owner'), null);
  assert.equal(store.usedPasses.length, 0);

  // A person seated in another company is not widened into this company.
  r = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: 'known_elsewhere' }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.refusal, 'pass_owner_not_member');
    assert.equal(r.status, 403);
  }
  assert.equal(await store.getMembership('company_a', 'known_elsewhere'), null);
  assert.deepEqual(await store.getMembershipsForUser('known_elsewhere'), [
    { company_id: 'company_b', user_id: 'known_elsewhere', role: 'owner' },
  ]);

  // A member seat stays a member: no pass upgrade to owner.
  r = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: 'member_a' }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.refusal, 'pass_owner_not_owner');
    assert.equal(r.status, 403);
  }
  assert.deepEqual(await store.getMembership('company_a', 'member_a'), {
    company_id: 'company_a',
    user_id: 'member_a',
    role: 'member',
  });
  assert.equal(store.memberships.length, before);
});

test('JOINCCMEM F5 OWNER-MEMBERSHIP: seeding writes through the SupabaseAuthStore the pass check reads', async () => {
  const keyA = newKeyPair();
  const fake = fakeSupabaseStore({ boxPublicKey: keyA.publicKeyPem });
  const store = new SupabaseAuthStore(fake.client as never);
  const issuer = new OwnerIssuer(new Map([[UUID_OWNER, 'company_a']]));

  const result = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: UUID_OWNER, issued_at: T0 }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(fake.inserted, [{ company_id: 'company_a', user_id: UUID_OWNER, role: 'owner' }]);
  assert.deepEqual(fake.memberships(), [{ company_id: 'company_a', user_id: UUID_OWNER, role: 'owner' }]);
});

test('JOINCCMEM F5 OWNER-MEMBERSHIP: a concurrent seed hitting the unique seat still trades', async () => {
  const keyA = newKeyPair();
  const fake = fakeSupabaseStore({ boxPublicKey: keyA.publicKeyPem, insertRace: true });
  const store = new SupabaseAuthStore(fake.client as never);
  const issuer = new OwnerIssuer(new Map([[UUID_OWNER, 'company_a']]));

  const result = await tradePass(
    store,
    issuer,
    { pass: signPass(passInput({ owner_id: UUID_OWNER, issued_at: T0 }), keyA.privateKey), appAddress: APP, origin: CC_A },
    T0,
  );
  assert.equal(result.ok, true);
  assert.equal(fake.inserted.length, 0);
  assert.equal(fake.memberships().length, 1);
});

test('JOINCCMEM F5 OWNER-MEMBERSHIP: a failed membership write is not reported as success', async () => {
  const keyA = newKeyPair();
  const fake = fakeSupabaseStore({
    boxPublicKey: keyA.publicKeyPem,
    insertError: { code: '57P01', message: 'database is shutting down' },
  });
  const store = new SupabaseAuthStore(fake.client as never);
  const issuer = new OwnerIssuer(new Map([[UUID_OWNER, 'company_a']]));

  await assert.rejects(
    tradePass(
      store,
      issuer,
      { pass: signPass(passInput({ owner_id: UUID_OWNER, issued_at: T0 }), keyA.privateKey), appAddress: APP, origin: CC_A },
      T0,
    ),
    /owner membership could not be stored/,
  );
  assert.equal(fake.memberships().length, 0);
});
