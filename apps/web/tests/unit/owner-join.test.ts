import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AuthDeps } from '../../src/lib/auth/deps';
import type { SessionIssuer } from '../../src/lib/auth/issuer';
import { makePairRoute } from '../../src/lib/auth/pair-route';
import { passSigningText } from '../../src/lib/auth/pass';
import type { Pass } from '../../src/lib/auth/schema';
import { SESSION_COOKIE, encodeSessionCookie } from '../../src/lib/auth/session';
import { makeSessionRoute } from '../../src/lib/auth/session-route';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { SupabaseAuthStore } from '../../src/lib/auth/supabase-store';
import { createMemoryOversightStore, makeAdminRoute, type SupportDeps } from '../../src/lib/support';

// OWNERID: the whole join, through the real routes. The admin names the owner
// by email when making the code; Command Center pairs with the code and then
// signs passes with its own owner_<hash> id; the app signs in the named owner.

const APP = 'https://app.example.com';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const ADMIN = 'd0000000-0000-4000-8000-000000000001';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CC_OWNER = `owner_${'0a'.repeat(16)}`;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function makeWorld() {
  const store = new MemoryAuthStore();
  const oversight = createMemoryOversightStore();
  const issued: Array<{ ownerId: string; companyId?: string }> = [];
  // Like the token hook: the company is stamped only for a person seated in it.
  const issuer: SessionIssuer = {
    async issueForOwner(ownerId, companyId) {
      issued.push({ ownerId, companyId });
      const seat = companyId ? await store.getMembership(companyId, ownerId) : null;
      if (!UUID.test(ownerId) || !seat) return { ok: false, reason: 'unknown_owner' };
      const app_metadata = { company_id: seat.company_id, company_role: seat.role };
      const exp = T0 / 1000 + 3600;
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      return {
        ok: true,
        raw: {
          access_token: `${part({ alg: 'HS256' })}.${part({ sub: ownerId, exp, app_metadata })}.standin`,
          refresh_token: 'standin-refresh',
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: exp,
          user: { id: ownerId, app_metadata },
        },
      };
    },
    sendSignInCode: async () => ({ ok: true }),
    verifySignInCode: async () => ({ ok: false, reason: 'unavailable' }),
  };
  const auth: AuthDeps = { store, issuer, verifier: { verify: async () => ({ ok: false }) }, appAddress: APP, now: () => T0 };
  const support: SupportDeps = {
    store: oversight,
    authStore: store,
    adminVerifier: { verify: async () => ({ ok: true, claims: { account_id: ADMIN, aal: 'aal2' } }) },
    companyVerifier: auth.verifier,
    reader: async () => ({ chats: [], dashboards: [], notes: [] }),
    namedAccounts: [ADMIN],
    now: () => T0,
  };
  const admin = makeAdminRoute(() => support);
  const pair = makePairRoute(() => auth);
  const session = makeSessionRoute(() => auth);

  async function post(handler: (request: Request) => Promise<Response>, body: unknown) {
    const res = await handler(
      new Request(`${APP}/x`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${encodeSessionCookie({ token: 'admin-token' })}` },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }
  const adminPost = (action: string, body: unknown) =>
    post((request) => admin.POST(request, { params: Promise.resolve({ action: [action] }) }), body);

  async function pairCompany(name: string, ownerEmail: string, boxAddress: string) {
    const company = (await adminPost('companies', { company_name: name })).json.company.company_id as string;
    const code = await adminPost('pairing-codes', { company_id: company, owner_email: ownerEmail });
    assert.equal(code.status, 201);
    const keys = generateKeyPairSync('ed25519');
    const paired = await post(pair.POST, {
      code: code.json.code,
      public_key: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      box_address: boxAddress,
    });
    assert.equal(paired.status, 201);
    assert.equal('owner_user_id' in paired.json.box, false, 'the box is not told the user id');
    return { company, boxId: paired.json.box.box_id as string, boxAddress, key: keys.privateKey };
  }

  let passes = 0;
  type Box = { company: string; boxId: string; boxAddress: string; key: KeyObject };
  function trade(box: Box, over: Partial<Pass> = {}) {
    const fields = {
      company_id: box.company,
      owner_id: CC_OWNER,
      pass_id: `pass_${++passes}`,
      issued_at: iso(T0),
      expires_at: iso(T0 + 60_000),
      audience: APP,
      box_id: box.boxId,
      ...over,
    };
    const signature = cryptoSign(null, Buffer.from(passSigningText(fields as Pass), 'utf8'), box.key).toString('base64url');
    return post(session.POST, { pass: { ...fields, signature }, origin: box.boxAddress });
  }
  return { store, oversight, issued, adminPost, pairCompany, trade };
}

test('OWNERID: a pass whose owner id is owner_<32 hex> trades for a session of the owner named with the pairing code', async () => {
  const w = makeWorld();
  const box = await w.pairCompany('Sample Bakery Co.', ' Owner@Example.test ', 'https://cc-a.example.com');
  const ownerId = await w.store.findUserId('owner@example.test');
  assert.ok(ownerId && UUID.test(ownerId), 'the owner is a real auth user');
  assert.deepEqual(await w.store.getMembershipsForUser(ownerId), [
    { company_id: box.company, user_id: ownerId, role: 'owner' },
  ]);

  const traded = await w.trade(box);
  assert.equal(traded.status, 200);
  assert.equal(traded.json.session.owner_id, ownerId);
  assert.equal(traded.json.session.company_id, box.company);
  assert.equal(traded.json.session.role, 'owner');
  assert.equal(w.store.usedPasses[0].owner_id, ownerId, 'used_passes.owner_id holds the auth user id');
  assert.deepEqual(w.issued, [{ ownerId, companyId: box.company }]);
  assert.equal(JSON.stringify([w.store.memberships, w.store.usedPasses]).includes(CC_OWNER), false);
});

test('OWNERID: a code needs a valid owner email, and the same email is one person', async () => {
  const w = makeWorld();
  const company = (await w.adminPost('companies', { company_name: 'Sample Bakery Co.' })).json.company.company_id;
  for (const owner_email of [undefined, '', 'not-an-email', 7]) {
    const refused = await w.adminPost('pairing-codes', { company_id: company, owner_email });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.refusal, 'bad_request');
  }
  assert.equal(w.store.codes.length, 0);
  assert.equal(w.store.memberships.length, 0);

  for (const owner_email of ['owner@example.test', 'OWNER@example.test']) {
    assert.equal((await w.adminPost('pairing-codes', { company_id: company, owner_email })).status, 201);
  }
  assert.equal(w.store.users.size, 1);
  assert.equal(w.store.memberships.length, 1);
});

test('OWNERID: a box paired with no owner is refused and uses up nothing', async () => {
  const w = makeWorld();
  const box = await w.pairCompany('Sample Bakery Co.', 'owner@example.test', 'https://cc-a.example.com');
  const ownerId = w.store.boxes[0].owner_user_id as string;
  w.store.boxes[0].owner_user_id = null;
  // Not even a pass that claims the real owner's id gets in.
  for (const owner_id of [CC_OWNER, ownerId]) {
    const refused = await w.trade(box, { owner_id });
    assert.equal(refused.status, 403);
    assert.equal(refused.json.refusal, 'pass_owner_not_member');
  }
  assert.equal(w.store.usedPasses.length, 0);
  assert.equal(w.issued.length, 0);
});

test("OWNERID: a second company's box cannot produce the first company's session", async () => {
  const w = makeWorld();
  const a = await w.pairCompany('Sample Bakery Co.', 'owner_a@example.test', 'https://cc-a.example.com');
  const b = await w.pairCompany('Sample Roofing Co.', 'owner_b@example.test', 'https://cc-b.example.com');
  const ownerA = (await w.store.findUserId('owner_a@example.test')) as string;
  const ownerB = (await w.store.findUserId('owner_b@example.test')) as string;

  const wrongCompany = await w.trade(b, { company_id: a.company, owner_id: ownerA });
  assert.equal(wrongCompany.status, 403);
  assert.equal(wrongCompany.json.refusal, 'pass_wrong_company');
  const wrongBox = await w.trade(b, { company_id: a.company, box_id: a.boxId, owner_id: ownerA });
  assert.equal(wrongBox.status, 403);
  assert.equal(wrongBox.json.refusal, 'wrong_origin');
  const claimsOwnerA = await w.trade(b, { owner_id: ownerA });
  assert.equal(claimsOwnerA.status, 200);
  assert.equal(claimsOwnerA.json.session.owner_id, ownerB, "box B signs in only its own owner");
  assert.equal(claimsOwnerA.json.session.company_id, b.company);
});

test('OWNERID: the database rows carry the owner from the code to the box', async () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const sql = readFileSync(join(repoRoot, 'supabase/migrations/0010_owner.sql'), 'utf8');
  for (const table of ['pairing_codes', 'paired_boxes']) {
    assert.ok(sql.includes(`alter table public.${table} add column if not exists owner_user_id uuid;`));
  }

  const ownerId = 'a0000000-0000-4000-8000-000000000001';
  const row = { id: 'box_a', company_id: 'company_a', public_key: 'key', box_address: 'https://cc-a.example.com', paired_at: iso(T0) };
  let columns = '';
  const chain: Record<string, any> = {
    insert: () => chain,
    update: () => chain,
    eq: () => chain,
    is: () => chain,
    gt: async () => ({}),
    select: (wanted: string) => ((columns = wanted), chain),
    single: async () => ({ data: { ...row, owner_user_id: ownerId }, error: null }),
    maybeSingle: async () => ({ data: { ...row, owner_user_id: null }, error: null }),
  };
  const store = new SupabaseAuthStore({ from: () => chain } as never);
  assert.equal((await store.createPairedBox({ ...row, owner_user_id: ownerId })).owner_user_id, ownerId);
  assert.match(columns, /\bowner_user_id\b/);
  assert.equal((await store.getPairedBox('box_a'))?.owner_user_id, null);
});
