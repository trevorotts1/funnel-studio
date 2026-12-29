import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';

import type { AuthDeps } from '../../src/lib/auth/deps';
import { apiFetch, onMemorySession, setMemorySession } from '../../src/lib/auth/client';
import { requestSignInCode, verifyDirectSignIn } from '../../src/lib/auth/direct';
import { frameAncestorsHeader, msUntilFreshPass, pairedOrigins, parseFrameMessage, requestPassTarget } from '../../src/lib/auth/frame';
import { jsonResponse, requireSession } from '../../src/lib/auth/http';
import type { IssueOwnerResult, SessionIssuer, SessionVerifier, VerifySignInResult } from '../../src/lib/auth/issuer';
import { pairingCodeHash } from '../../src/lib/auth/keys';
import { issuePairingCode, pairBox } from '../../src/lib/auth/pairing';
import { makePairRoute } from '../../src/lib/auth/pair-route';
import { passSigningText, tradePass } from '../../src/lib/auth/pass';
import { passSchema, type Pass } from '../../src/lib/auth/schema';
import {
  SESSION_COOKIE,
  SESSION_HEADER,
  buildSession,
  encodeSessionCookie,
  sessionSchema,
  type RawIssuedSession,
  type Session,
  type SessionClaims,
} from '../../src/lib/auth/session';
import { appBasePath, makeSessionRoute } from '../../src/lib/auth/session-route';
import { makeGoogleCallbackRoute, makeGoogleRoute } from '../../src/lib/auth/google-route';
import { frameSessionAnswerSchema, sessionAnswerSchema } from '../../src/lib/auth/session-answer';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { decideRequest, hasSessionTokenFor, isPublicApiMethod, isPublicPagePath, requiresPageSession } from '../../src/lib/auth/route-policy';
import { parseFrameSession } from '../../src/components/frame/session';
import { makeChatsHandlers } from '../../src/app/api/chats/route-factory';
import { makeMessageRoute } from '../../src/app/api/message/route';
import EmbedPage from '../../src/app/embed/[[...path]]/page';
import { EmbedFrame } from '../../src/app/embed/embed-frame';
import { googleReasonLine, SignInForm, signInLandingPath } from '../../src/app/sign-in/sign-in-form';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const appDir = join(webRoot, 'src/app');

const APP = 'https://app.example.com';
const CC_A = 'https://cc-a.example.com';
const CC_B = 'https://cc-b.example.com';
const T0 = Date.parse('2026-12-23T12:00:00Z');

function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

type KeyPair = { publicKeyPem: string; privateKey: KeyObject };

function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

let passCounter = 0;

function passInput(over: Partial<{
  company_id: string;
  owner_id: string;
  box_id: string;
  pass_id: string;
  issued_at: number;
  audience: string;
}> = {}) {
  const issuedMs = over.issued_at ?? T0;
  return {
    company_id: over.company_id ?? 'company_a',
    owner_id: over.owner_id ?? 'owner_a',
    pass_id: over.pass_id ?? `pass_${++passCounter}`,
    issued_at: iso(issuedMs),
    expires_at: iso(issuedMs + 60_000),
    audience: over.audience ?? APP,
    box_id: over.box_id ?? 'box_a',
  };
}

function signPass(fields: Record<string, unknown>, privateKey: KeyObject): Pass {
  const payload = { ...fields };
  const signature = cryptoSign(null, Buffer.from(passSigningText(payload as unknown as Pass), 'utf8'), privateKey).toString('base64url');
  return passSchema.parse({ ...payload, signature });
}

function fakeAccessToken(ownerId: string, companyId: string | null, role: string, nowSec: number): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  // The real hook (0002_walls.sql) writes company_role, never role.
  const app_metadata = companyId === null ? { company_role: role } : { company_id: companyId, company_role: role };
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ownerId, exp: nowSec + 3600, app_metadata })}.standin`;
}

function rawSession(
  ownerId: string,
  companyId: string | null,
  role: 'owner' | 'member',
  nowSec: number,
): RawIssuedSession {
  const app_metadata = companyId === null ? { company_role: role } : { company_id: companyId, company_role: role };
  return {
    access_token: fakeAccessToken(ownerId, companyId, role, nowSec),
    refresh_token: 'standin-refresh',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: nowSec + 3600,
    user: { id: ownerId, app_metadata },
  };
}

class StandInIssuer implements SessionIssuer {
  accounts = new Map<string, { email: string; memberships: Map<string, 'owner' | 'member'> }>();
  chosen = new Map<string, string>();
  codes = new Map<string, string>();
  sent: string[] = [];
  verifyCalls = 0;
  forceCompany: string | null = null;
  nowSec: () => number = () => Math.floor(Date.now() / 1000);

  addAccount(ownerId: string, email: string, companyId: string, role: 'owner' | 'member' = 'owner'): void {
    const existing = this.accounts.get(ownerId);
    const memberships = existing?.memberships ?? new Map<string, 'owner' | 'member'>();
    memberships.set(companyId, role);
    this.accounts.set(ownerId, { email, memberships });
  }

  addMembership(ownerId: string, companyId: string, role: 'owner' | 'member'): void {
    const acct = this.accounts.get(ownerId);
    if (!acct) throw new Error(`stand-in account ${ownerId} was not added`);
    acct.memberships.set(companyId, role);
  }

  async setChosenCompany(ownerId: string, companyId: string): Promise<void> {
    this.chosen.set(ownerId, companyId);
  }

  private accountByEmail(email: string): [string, { email: string; memberships: Map<string, 'owner' | 'member'> }] | null {
    const wanted = email.toLowerCase();
    for (const entry of this.accounts.entries()) {
      if (entry[1].email.toLowerCase() === wanted) return entry;
    }
    return null;
  }

  // Mirrors the access token hook: only a stored choice that is a membership,
  // or a single membership, gets a company and its role.
  private stamped(ownerId: string): { companyId: string; role: 'owner' | 'member' } | null {
    const acct = this.accounts.get(ownerId);
    if (!acct) return null;
    if (this.forceCompany) {
      const firstRole = acct.memberships.values().next().value ?? 'owner';
      return { companyId: this.forceCompany, role: firstRole };
    }
    const chosen = this.chosen.get(ownerId);
    if (chosen) {
      const role = acct.memberships.get(chosen);
      if (role) return { companyId: chosen, role };
    }
    if (acct.memberships.size === 1) {
      const [[companyId, role]] = [...acct.memberships.entries()];
      return { companyId, role };
    }
    return null;
  }

  async issueForOwner(ownerId: string, companyId?: string): Promise<IssueOwnerResult> {
    if (!this.accounts.has(ownerId)) return { ok: false, reason: 'unknown_owner' };
    if (companyId) await this.setChosenCompany(ownerId, companyId);
    const stamp = this.stamped(ownerId);
    return { ok: true, raw: rawSession(ownerId, stamp?.companyId ?? null, stamp?.role ?? 'owner', this.nowSec()) };
  }

  async sendSignInCode(email: string): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> {
    const entry = this.accountByEmail(email);
    if (!entry) return { ok: true }; // generic: no account, nothing sent
    const key = entry[1].email.toLowerCase();
    this.sent.push(key);
    if (!this.codes.has(key)) this.codes.set(key, '246810');
    return { ok: true };
  }

  async verifySignInCode(email: string, code: string): Promise<VerifySignInResult> {
    this.verifyCalls += 1;
    const entry = this.accountByEmail(email);
    if (!entry) return { ok: false, reason: 'wrong_code' };
    const [ownerId, acct] = entry;
    const expected = this.codes.get(acct.email.toLowerCase());
    if (!expected || expected !== code) return { ok: false, reason: 'wrong_code' };
    const stamp = this.stamped(ownerId);
    return { ok: true, raw: rawSession(ownerId, stamp?.companyId ?? null, stamp?.role ?? 'owner', this.nowSec()) };
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(session: Session, appOn = true): void {
    this.tokens.set(session.token, {
      company_id: session.company_id,
      owner_id: session.owner_id,
      role: session.role,
      expires_at: session.expires_at,
      app_on: appOn,
    });
  }

  registerClaims(token: string, claims: SessionClaims): void {
    this.tokens.set(token, { ...claims });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function makeHarness() {
  const store = new MemoryAuthStore();
  const issuer = new StandInIssuer();
  const verifier = new StandInVerifier();
  const clock = { now: T0 };
  issuer.nowSec = () => Math.floor(clock.now / 1000);
  const deps: AuthDeps = { store, issuer, verifier, appAddress: APP, now: () => clock.now };
  return {
    store,
    issuer,
    verifier,
    clock,
    deps,
    sessionRoute: makeSessionRoute(() => deps),
    pairRoute: makePairRoute(() => deps),
    googleRoute: makeGoogleRoute(() => deps),
    googleCallback: makeGoogleCallbackRoute(() => deps),
  };
}

function seedBoxes(h: ReturnType<typeof makeHarness>) {
  const keyA = newKeyPair();
  const keyB = newKeyPair();
  h.store.addBox({ id: 'box_a', company_id: 'company_a', public_key: keyA.publicKeyPem, box_address: CC_A, owner_user_id: 'owner_a' });
  h.store.addBox({ id: 'box_b', company_id: 'company_b', public_key: keyB.publicKeyPem, box_address: CC_B, owner_user_id: 'owner_b' });
  h.store.addCompany({ company_id: 'company_a', company_name: 'Company A', app_on: true });
  h.store.addCompany({ company_id: 'company_b', company_name: 'Company B', app_on: true });
  h.store.addMembership('company_a', 'owner_a', 'owner');
  h.store.addMembership('company_b', 'owner_b', 'owner');
  h.issuer.addAccount('owner_a', 'owner_a@example.test', 'company_a', 'owner');
  h.issuer.addAccount('owner_b', 'owner_b@example.test', 'company_b', 'owner');
  h.store.addUser('owner_a@example.test', 'owner_a');
  h.store.addUser('owner_b@example.test', 'owner_b');
  return { keyA, keyB };
}

async function postJson(
  handler: (request: Request) => Promise<Response>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ res: Response; json: Record<string, unknown> | null }> {
  // A pass trade must name its sender origin; the stand-in box address matches box_id.
  let payload = body;
  if (body && typeof body === 'object' && !Array.isArray(body) && 'pass' in body) {
    const fields = body as Record<string, unknown>;
    const pass = fields.pass;
    const boxId =
      pass && typeof pass === 'object' && !Array.isArray(pass) ? (pass as Record<string, unknown>).box_id : undefined;
    const origin = fields.origin ?? (boxId === 'box_b' ? CC_B : CC_A);
    payload = { ...fields, origin };
  }
  const res = await handler(
    new Request(`${APP}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    }),
  );
  return { res, json: (await readJson(res)) };
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function assertNoSetCookie(res: Response, label: string): void {
  assert.equal(res.headers.get('set-cookie'), null, `${label}: no set-cookie header`);
  assert.deepEqual(res.headers.getSetCookie(), [], `${label}: no set-cookie values`);
}

function walkFiles(dir: string, skip: string[] = []): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    if (skip.includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walkFiles(full, skip));
    else found.push(full);
  }
  return found;
}

function routePathFromFile(file: string): string {
  const rel = relative(appDir, dirname(file)).split('\\').join('/');
  return '/' + rel.replace(/\[\[[^\]]+\]\]|\[[^\]]+\]/g, 'test');
}

function routeParamsFromFile(file: string): Record<string, string | string[]> {
  const names = [...file.matchAll(/\[(\.\.\.)?(\w+)\]/g)];
  return Object.fromEntries(names.map(([, rest, name]) => [name, rest ? ['test'] : 'test']));
}

// ---------------------------------------------------------------------------
// F96-A1 — a late, reused, other-box or other-address pass is refused, and
// each refusal says which.
// ---------------------------------------------------------------------------

test('F96-A1: a late pass, used pass, pass signed by another box and pass made for another address are each refused and say which', async () => {
  const h = makeHarness();
  const { keyA, keyB } = seedBoxes(h);

  // Late: two minutes old, good for 60 seconds.
  const late = signPass(passInput({ issued_at: h.clock.now - 120_000 }), keyA.privateKey);
  let r = await postJson(h.sessionRoute.POST, '/api/session', { pass: late });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.ok, false);
  assert.equal(r.json?.refusal, 'pass_late');
  assert.match(String(r.json?.message), /late/i);
  assert.equal(r.json?.session, undefined);

  // Used before: the first trade makes a session; the second is refused.
  const fresh = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: fresh });
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.ok, true);
  assert.ok(r.json?.session);
  assert.equal(h.store.usedPasses.length, 1);
  assert.equal(h.store.usedPasses[0].pass_id, fresh.pass_id);

  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: fresh });
  assert.equal(r.res.status, 409);
  assert.equal(r.json?.refusal, 'pass_used');
  assert.match(String(r.json?.message), /used before/i);
  assert.equal(r.json?.session, undefined);
  assert.equal(h.store.usedPasses.length, 1, 'a refused reuse records nothing new');

  // Signed by another paired box: box_id is A's, the signature is B's.
  const wrongSigner = signPass(passInput({ issued_at: h.clock.now }), keyB.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: wrongSigner });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'pass_signed_by_another_box');
  assert.match(String(r.json?.message), /another box/i);

  // Signed by a key that is not paired at all.
  const stranger = newKeyPair();
  const strangerSigned = signPass(passInput({ issued_at: h.clock.now }), stranger.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: strangerSigned });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'pass_wrong_signature');
  assert.match(String(r.json?.message), /signature|changed/i);

  // Changed after signing: owner_id edited under a valid signature.
  const base = passInput({ issued_at: h.clock.now });
  const signed = signPass(base, keyA.privateKey);
  const changed = { ...signed, owner_id: 'owner_b' };
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: changed });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'pass_wrong_signature');

  // Made for another address.
  const otherAddress = signPass(passInput({ issued_at: h.clock.now, audience: 'https://other.example.com' }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: otherAddress });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'pass_wrong_audience');
  assert.match(String(r.json?.message), /another address/i);

  // Not valid yet.
  const future = signPass(passInput({ issued_at: h.clock.now + 5_000 }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: future });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'pass_not_yet_valid');

  // Box not paired (or revoked).
  const unknownBox = signPass(passInput({ issued_at: h.clock.now, box_id: 'box_missing' }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: unknownBox });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_box_not_paired');

  // Malformed pass.
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: { company_id: 'company_a' } });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'pass_malformed');

  // Boundary: one millisecond before expiry is accepted; at expiry it is late.
  const edgeIn = signPass(passInput({ issued_at: T0 }), keyA.privateKey);
  h.clock.now = T0 + 59_999;
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: edgeIn });
  assert.equal(r.res.status, 200, 'a pass is good for the whole 60 seconds');
  const edgeOut = signPass(passInput({ issued_at: T0 }), keyA.privateKey);
  h.clock.now = T0 + 60_000;
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: edgeOut });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'pass_late');
});

// ---------------------------------------------------------------------------
// F96-A2 — a pass from box A can never produce a session for company B,
// whatever it claims.
// ---------------------------------------------------------------------------

test('F96-A2: a pass from box A never produces a session for company B, whatever it claims', async () => {
  const h = makeHarness();
  const { keyA, keyB } = seedBoxes(h);
  h.store.addMembership('company_a', 'owner_both', 'owner');
  h.store.addMembership('company_b', 'owner_both', 'owner');

  // Signed by box A, claims company B for B's owner.
  const claimsB = signPass(
    passInput({ issued_at: h.clock.now, box_id: 'box_a', company_id: 'company_b', owner_id: 'owner_b' }),
    keyA.privateKey,
  );
  let r = await postJson(h.sessionRoute.POST, '/api/session', { pass: claimsB });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_wrong_company');
  assert.match(String(r.json?.message), /company/i);
  assert.equal(r.json?.session, undefined);

  // Even an owner who belongs to both companies cannot make box A name B.
  const bothClaimsB = signPass(
    passInput({ issued_at: h.clock.now, box_id: 'box_a', company_id: 'company_b', owner_id: 'owner_both' }),
    keyA.privateKey,
  );
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: bothClaimsB });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_wrong_company');

  // Box B naming company A is refused the same way.
  const boxBClaimsA = signPass(
    passInput({ issued_at: h.clock.now, box_id: 'box_b', company_id: 'company_a', owner_id: 'owner_a' }),
    keyB.privateKey,
  );
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: boxBClaimsA });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_wrong_company');

  // Box A paired to a person who is not a member of its company.
  h.store.boxes[0].owner_user_id = 'owner_b';
  const foreignOwner = signPass(
    passInput({ issued_at: h.clock.now, box_id: 'box_a', company_id: 'company_a', owner_id: 'owner_b' }),
    keyA.privateKey,
  );
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: foreignOwner });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_owner_not_member');

  // A member seat cannot get a session from a pass: a pass is the owner's.
  h.store.addMembership('company_a', 'member_a', 'member');
  h.store.boxes[0].owner_user_id = 'member_a';
  const memberPass = signPass(
    passInput({ issued_at: h.clock.now, box_id: 'box_a', company_id: 'company_a', owner_id: 'member_a' }),
    keyA.privateKey,
  );
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: memberPass });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_owner_not_owner');

  // Even if the auth service stamps a session for company B, the trade refuses it.
  h.store.boxes[0].owner_user_id = 'owner_a';
  h.issuer.forceCompany = 'company_b';
  const goodPass = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: goodPass });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'pass_session_refused');
  assert.equal(r.json?.session, undefined);
  assert.equal(JSON.stringify(r.json).includes('standin-refresh'), false, 'no token from a wrongly stamped session is returned');
});

// ---------------------------------------------------------------------------
// F96-A3 — in the framed path no cookie is set or read.
// ---------------------------------------------------------------------------

test('F96-A3: the framed path sets and reads no cookie; every framed answer has no Set-Cookie and the frame keeps the session in memory', async () => {
  const h = makeHarness();
  const { keyA } = seedBoxes(h);

  // Trade a pass: no cookie in the answer.
  const p1 = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  let r = await postJson(h.sessionRoute.POST, '/api/session', { pass: p1 });
  assert.equal(r.res.status, 200);
  assertNoSetCookie(r.res, 'framed pass trade');
  const session = sessionSchema.parse(r.json?.session);
  h.verifier.register(session);

  // A planted cookie is ignored: a fresh trade works with no cookie and sets none.
  const p2 = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: p2 }, { cookie: `${SESSION_COOKIE}=planted-cookie-value` });
  assert.equal(r.res.status, 200);
  assertNoSetCookie(r.res, 'framed trade with planted cookie');

  // Every refusal is also cookie-free.
  const late = signPass(passInput({ issued_at: h.clock.now - 120_000 }), keyA.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: late });
  assert.equal(r.res.status, 401);
  assertNoSetCookie(r.res, 'framed refusal');

  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: { nope: true } });
  assert.equal(r.res.status, 400);
  assertNoSetCookie(r.res, 'framed malformed');

  // GET reads the header on the framed path; a planted cookie with no header is
  // not read there (the top page reads its cookie and is covered below).
  const getWithHeader = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, {
      method: 'GET',
      headers: { [SESSION_HEADER]: session.token, 'x-fs-frame': '1' },
    }),
  );
  assert.equal(getWithHeader.status, 200);
  assertNoSetCookie(getWithHeader, 'framed session read');
  const read = await readJson(getWithHeader);
  assert.equal(read?.ok, true);
  assert.equal(read?.frame, true);
  assert.equal((read?.session as Record<string, unknown>).company_id, 'company_a');

  const cookieHeader = `${SESSION_COOKIE}=${encodeSessionCookie(session)}`;
  const getCookieTop = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, { method: 'GET', headers: { cookie: cookieHeader } }),
  );
  assert.equal(getCookieTop.status, 200, 'top page reads its first-party cookie');
  assertNoSetCookie(getCookieTop, 'top-page session read');

  const getCookieOnly = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, {
      method: 'GET',
      headers: { cookie: cookieHeader, 'x-fs-frame': '1' },
    }),
  );
  assert.equal(getCookieOnly.status, 401, 'framed GET does not read a cookie');
  assertNoSetCookie(getCookieOnly, 'framed GET with planted cookie');

  const getBadHeader = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, { method: 'GET', headers: { [SESSION_HEADER]: 'not-a-session' } }),
  );
  assert.equal(getBadHeader.status, 401);
  assertNoSetCookie(getBadHeader, 'framed GET with bad header');

  // The frame page and its client component never touch cookies or page storage.
  const frameSource = readFileSync(join(appDir, 'embed/embed-frame.tsx'), 'utf8');
  assert.equal(/\bdocument\.cookie\b|localStorage|sessionStorage|indexedDB|cookieStore/.test(frameSource), false, 'frame keeps no cookie and no page storage');
  assert.match(frameSource, /credentials:\s*'omit'/, 'frame requests send no credentials');
  assert.match(frameSource, /frameRequestHeaders\(/, 'session rides on requests as a header');
  assert.match(frameSource, /passFromMessage\(/, 'frame takes the pass only from a parent message');
  assert.match(frameSource, /httpsOrigin\(event\.origin\)/, 'frame accepts only an https parent origin');
  assert.match(frameSource, /setMemorySession\(/, 'the traded session is shared with the app');
  assert.match(frameSource, /requestPassMessage\(/, 'frame asks for a fresh pass');
  assert.match(frameSource, /getMemorySession\(\)/, 'session lives in page memory');
  assert.match(frameSource, /window\.parent\.postMessage/, 'frame talks to Command Center');
  const embedPage = readFileSync(join(appDir, 'embed/[[...path]]/page.tsx'), 'utf8');
  assert.equal(/cookies\s*\(/.test(embedPage), false, 'embed page reads no cookie');
  assert.equal(/fetchPairedFrameBoxes/.test(embedPage), false, 'embed page reads no box list');
  assert.equal(/boxes/.test(embedPage), false, 'embed page passes no boxes to the browser');
});

// ---------------------------------------------------------------------------
// F96-A4 — only paired addresses may frame the app; a message from any other
// origin is ignored.
// ---------------------------------------------------------------------------

test('F96-A4: the frame rule names only paired addresses and a message from any other origin is ignored', async () => {
  const h = makeHarness();
  const { keyA } = seedBoxes(h);
  const boxes = await h.store.listPairedBoxes();
  const frameBoxes = boxes.map((box) => ({ id: box.id, company_id: box.company_id, box_address: box.box_address }));

  // The rule names paired addresses only.
  const csp = frameAncestorsHeader(frameBoxes);
  assert.equal(csp, `frame-ancestors ${CC_A} ${CC_B}`);
  assert.deepEqual(pairedOrigins(frameBoxes), [CC_A, CC_B]);
  assert.equal(csp.includes('*'), false);
  assert.equal(csp.includes("'self'"), false);
  assert.equal(csp.includes('evil.example'), false);
  for (const token of csp.replace('frame-ancestors ', '').split(' ')) {
    assert.ok(pairedOrigins(frameBoxes).includes(token), `${token} is a paired address`);
  }
  assert.equal(frameAncestorsHeader([]), "frame-ancestors 'none'", 'with no paired box, nothing frames the app');
  assert.equal(
    frameAncestorsHeader([{ id: 'x', company_id: 'c', box_address: 'https://cc-a.example.com/some/path' }]),
    `frame-ancestors ${CC_A}`,
    'an address is reduced to its https origin',
  );

  // Browser messages: only an https parent origin carrying a pass is accepted;
  // the server decides whether that origin is the signing box's address.
  const passA = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  const good = parseFrameMessage(CC_A, { type: 'ufa:pass', pass: passA });
  assert.equal(good.kind, 'pass');
  if (good.kind === 'pass') assert.equal(good.origin, CC_A);

  const bare = parseFrameMessage(CC_A, passA);
  assert.equal(bare.kind, 'pass', 'a bare pass object from an https parent is accepted');

  assert.equal(parseFrameMessage('http://cc-a.example.com', passA).kind, 'ignored', 'not https');
  assert.equal(parseFrameMessage('not-a-url', passA).kind, 'ignored');
  assert.equal(parseFrameMessage(CC_A, { type: 'ufa:pass', pass: { nonsense: true } }).kind, 'ignored');
  assert.equal(parseFrameMessage(CC_A, 'hello').kind, 'ignored');

  // Fresh pass target: never a wildcard once an origin is remembered.
  assert.equal(requestPassTarget(CC_A), CC_A);
  assert.equal(requestPassTarget(null), '*');
  assert.equal(requestPassTarget('http://cc-a.example.com'), '*');

  // The time the frame waits before asking for a fresh pass.
  const session = sessionSchema.parse({
    session_id: 'sess_1',
    company_id: 'company_a',
    owner_id: 'owner_a',
    role: 'owner',
    issued_at: iso(T0),
    expires_at: iso(T0 + 3_600_000),
    token: 'standin-token',
    refresh_token: null,
  });
  assert.equal(msUntilFreshPass(session, T0), 3_540_000, 'asks 60 seconds before the session runs out');
  assert.equal(msUntilFreshPass(session, T0 + 3_540_000), 0);
  const short = { issued_at: iso(T0), expires_at: iso(T0 + 60_000) };
  assert.equal(msUntilFreshPass(short, T0), 30_000, 'a short session asks at half its life');

  // Middleware reads a token only for pages that need a session; a framed
  // page or an API route never has its cookie read. Its source applies the
  // frame rule to every answer (next and redirect alike) and sets no cookie.
  assert.equal(hasSessionTokenFor({ pathname: '/embed', headerToken: null, cookieToken: 'planted' }), false);
  assert.equal(hasSessionTokenFor({ pathname: '/api/session', headerToken: null, cookieToken: 'planted' }), false);
  assert.equal(hasSessionTokenFor({ pathname: '/sign-in', headerToken: null, cookieToken: 'planted' }), false);
  assert.equal(hasSessionTokenFor({ pathname: '/brain', headerToken: null, cookieToken: 'planted' }), true);
  assert.equal(hasSessionTokenFor({ pathname: '/brain', headerToken: null, cookieToken: null }), false);
  assert.equal(hasSessionTokenFor({ pathname: '/brain', headerToken: 'token', cookieToken: null }), true);

  const middlewareSource = readFileSync(join(webRoot, 'src/middleware.ts'), 'utf8');
  assert.match(middlewareSource, /frameAncestorsHeader\(boxes\)/);
  assert.match(middlewareSource, /pairedBoxesForFrame\(/);
  assert.match(middlewareSource, /fetchPairedFrameBoxesResult\(/);
  assert.match(middlewareSource, /PAIRED_BOXES_CACHE_MS = 60_000/);
  assert.match(middlewareSource, /response\.headers\.set\('Content-Security-Policy', csp\)/);
  assert.match(middlewareSource, /NextResponse\.redirect\(url, 307\)/);
  assert.match(middlewareSource, /hasSessionTokenFor\(/);
  assert.match(middlewareSource, /requiresPageSession\(pathname\)/);
  assert.match(middlewareSource, /matcher:/);
  assert.match(middlewareSource, /url\.pathname = decision\.location/);
  assert.match(middlewareSource, /url\.search = ''/);
  assert.equal(/cookies\.set|set-cookie/i.test(middlewareSource), false, 'middleware sets no cookie');

  // The addresses loader middleware uses fails closed on any fault.
  const { fetchPairedFrameBoxes } = await import('../../src/lib/auth/frame-boxes');
  const savedUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const savedFetch = globalThis.fetch;
  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://standin.supabase.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'standin-key-for-test';
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([{ id: 'box_a', company_id: 'company_a', box_address: CC_A }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    assert.deepEqual(await fetchPairedFrameBoxes(), [{ id: 'box_a', company_id: 'company_a', box_address: CC_A }]);
    globalThis.fetch = (async () => new Response('no', { status: 500 })) as typeof fetch;
    assert.deepEqual(await fetchPairedFrameBoxes(), [], 'a failed read fails closed');
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    assert.deepEqual(await fetchPairedFrameBoxes(), [], 'an unreachable store fails closed');
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.deepEqual(await fetchPairedFrameBoxes(), [], 'missing settings fail closed');
  } finally {
    globalThis.fetch = savedFetch;
    if (savedUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = savedUrl;
    if (savedKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = savedKey;
  }
});

// ---------------------------------------------------------------------------
// F96-A5 — a pairing code works once, for ten minutes, for one company.
// ---------------------------------------------------------------------------

test('F96-A5: a pairing code works once, for ten minutes, for one company', async () => {
  const h = makeHarness();
  const boxKey = newKeyPair();

  const issued = await issuePairingCode(h.store, { companyId: 'company_a', createdBy: 'support_1', ownerUserId: 'owner_a', nowMs: T0 });
  assert.equal(h.store.codes.length, 1);
  assert.notEqual(h.store.codes[0].code_hash, issued.code, 'only the code hash is stored');
  assert.equal(h.store.codes[0].code_hash.length, 64);
  assert.equal(h.store.codes[0].expires_at, iso(T0 + 10 * 60_000));
  assert.equal(issued.expiresAt, iso(T0 + 10 * 60_000));

  // Pair: the company comes from the code row, not the body.
  const paired = await postJson(h.pairRoute.POST, '/api/pair', {
    code: issued.code,
    public_key: boxKey.publicKeyPem,
    box_address: CC_A,
    company_id: 'company_b',
  });
  assert.equal(paired.res.status, 201);
  const box = paired.json?.box as Record<string, unknown>;
  assert.equal(box.company_id, 'company_a');
  assert.equal(box.box_address, CC_A);
  assert.equal(h.store.boxes.length, 1);
  assert.equal(h.store.boxes[0].company_id, 'company_a');
  assert.equal(h.store.codes[0].used_by_box_id, h.store.boxes[0].id);
  assert.ok(h.store.codes[0].used_at);

  // The same code a second time is refused and makes no second box.
  const again = await postJson(h.pairRoute.POST, '/api/pair', {
    code: issued.code,
    public_key: boxKey.publicKeyPem,
    box_address: CC_A,
  });
  assert.equal(again.res.status, 409);
  assert.equal(again.json?.refusal, 'pairing_code_used');
  assert.match(String(again.json?.message), /used/i);
  assert.equal(h.store.boxes.length, 1);

  // Expired: ten minutes after issue.
  const forExpiry = await issuePairingCode(h.store, { companyId: 'company_a', createdBy: 'support_1', ownerUserId: 'owner_a', nowMs: T0 });
  h.clock.now = T0 + 10 * 60_000;
  const expired = await postJson(h.pairRoute.POST, '/api/pair', {
    code: forExpiry.code,
    public_key: boxKey.publicKeyPem,
    box_address: CC_B,
  });
  assert.equal(expired.res.status, 410);
  assert.equal(expired.json?.refusal, 'pairing_code_expired');
  assert.match(String(expired.json?.message), /ten minutes/i);
  assert.equal(h.store.boxes.length, 1);

  // Just inside ten minutes works, and a different company's code pairs to that company.
  const forB = await issuePairingCode(h.store, { companyId: 'company_b', createdBy: 'support_1', ownerUserId: 'owner_a', nowMs: T0 });
  h.clock.now = T0 + 10 * 60_000 - 1_000;
  const scopeB = await postJson(h.pairRoute.POST, '/api/pair', {
    code: forB.code,
    public_key: boxKey.publicKeyPem,
    box_address: CC_B,
  });
  assert.equal(scopeB.res.status, 201);
  assert.equal((scopeB.json?.box as Record<string, unknown>).company_id, 'company_b');
  assert.equal(h.store.boxes.length, 2);

  // A bad key or address is refused before the code is consumed.
  const forBad = await issuePairingCode(h.store, { companyId: 'company_a', createdBy: 'support_1', ownerUserId: 'owner_a', nowMs: h.clock.now });
  let r = await postJson(h.pairRoute.POST, '/api/pair', { code: forBad.code, public_key: 'not-a-key', box_address: CC_A });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'pairing_public_key_invalid');
  r = await postJson(h.pairRoute.POST, '/api/pair', { code: forBad.code, public_key: boxKey.publicKeyPem, box_address: 'http://cc-a.example.com' });
  assert.equal(r.res.status, 400);
  assert.equal(r.json?.refusal, 'pairing_address_invalid');
  const badRow = h.store.codes.find((row) => row.code_hash === pairingCodeHash(forBad.code));
  assert.ok(badRow);
  assert.equal(badRow.used_at, null, 'the bad tries consumed nothing');
  assert.equal(badRow.used_by_box_id, null);

  // A raw Ed25519 public key (32 bytes, base64url) is accepted as well.
  const rawPair = generateKeyPairSync('ed25519');
  const der = rawPair.publicKey.export({ type: 'spki', format: 'der' });
  const rawPublic = Buffer.from(der).subarray(der.length - 32).toString('base64url');
  const rawPairResult = await pairBox(
    h.store,
    { code: forBad.code, publicKey: rawPublic, boxAddress: CC_A },
    h.clock.now,
  );
  assert.equal(rawPairResult.ok, true, 'a raw base64url Ed25519 key pairs');
  if (rawPairResult.ok) {
    const rawPass = signPass(passInput({ issued_at: h.clock.now, box_id: rawPairResult.box.id, owner_id: 'owner_a' }), rawPair.privateKey);
    h.store.addMembership('company_a', 'owner_a', 'owner');
    h.issuer.addAccount('owner_a', 'owner_a@example.test', 'company_a', 'owner');
    const traded = await tradePass(
      h.store,
      h.issuer,
      { pass: rawPass, appAddress: APP, origin: CC_A },
      h.clock.now,
    );
    assert.equal(traded.ok, true, 'a pass signed with the paired raw key trades');
  }

  // Unknown code.
  r = await postJson(h.pairRoute.POST, '/api/pair', { code: 'no-such-code-value', public_key: boxKey.publicKeyPem, box_address: CC_A });
  assert.equal(r.res.status, 404);
  assert.equal(r.json?.refusal, 'pairing_code_unknown');

  // No company data in a refused pairing answer.
  assert.equal('company_id' in (r.json ?? {}), false);
});

// ---------------------------------------------------------------------------
// F96-A6 — direct sign-in has the same session shape as the pass; three wrong
// codes lock that email for an hour; the top page sets one first-party cookie.
// ---------------------------------------------------------------------------

test('F96-A6: the direct sign-in gives the same session shape as the pass, three wrong codes lock that email for an hour, and the top page sets one cookie', async () => {
  const h = makeHarness();
  const { keyA } = seedBoxes(h);
  h.issuer.addAccount('owner_a', 'owner@example.test', 'company_a', 'owner');
  h.issuer.addAccount('other_a', 'other@example.test', 'company_a', 'owner');
  h.store.addUser('owner@example.test', 'owner_a');
  h.store.addUser('other@example.test', 'other_a');

  // Direct: email, then a one-time code.
  let r = await postJson(h.sessionRoute.POST, '/api/session', { email: 'owner@example.test' });
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.ok, true);
  assert.match(String(r.json?.message), /sign-in code/i);
  assert.equal(h.issuer.sent.length, 1);
  assertNoSetCookie(r.res, 'request code');

  // The guard is keyed by the email hash, never the plain address.
  assert.equal([...h.store.guards.keys()].includes('owner@example.test'), false);

  // Not requested yet for this other email.
  const notRequested = await verifyDirectSignIn(h.store, h.issuer, { email: 'other@example.test', code: '246810' }, T0);
  assert.equal(notRequested.ok, false);
  if (!notRequested.ok) assert.equal(notRequested.refusal, 'code_not_requested');

  r = await postJson(h.sessionRoute.POST, '/api/session', { email: 'owner@example.test', code: '246810' });
  assert.equal(r.res.status, 200);
  assert.equal(r.json?.ok, true);
  const directSession = sessionSchema.parse(r.json?.session);
  assert.equal(directSession.refresh_token, null, 'direct sign-in sends no refresh token');

  // One first-party cookie: HttpOnly, Secure, SameSite=Lax, path only.
  const cookies = r.res.headers.getSetCookie();
  assert.equal(cookies.length, 1, 'exactly one cookie set');
  const cookie = cookies[0];
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.equal(/Domain=/i.test(cookie), false, 'first-party: no Domain attribute');
  assert.equal(/Max-Age=(\d+)/.exec(cookie) !== null && Number(/Max-Age=(\d+)/.exec(cookie)?.[1]) > 0, true);

  // Same session shape as the pass, for the same owner in the same company.
  const pass = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  const traded = await postJson(h.sessionRoute.POST, '/api/session', { pass });
  assert.equal(traded.res.status, 200);
  assertNoSetCookie(traded.res, 'pass trade has no cookie');
  const passSession = sessionSchema.parse(traded.json?.session);
  assert.deepEqual(Object.keys(directSession).sort(), Object.keys(passSession).sort(), 'same session shape');
  assert.equal(directSession.company_id, passSession.company_id);
  assert.equal(directSession.owner_id, passSession.owner_id);
  assert.equal(directSession.role, passSession.role);
  for (const key of Object.keys(directSession) as Array<keyof Session>) {
    assert.equal(typeof directSession[key], typeof passSession[key], `${key} has the same type`);
  }

  // A member sign-in gets the member role in the same shape.
  h.store.addMembership('company_a', 'member_a', 'member');
  h.issuer.addAccount('member_a', 'member@example.test', 'company_a', 'member');
  h.store.addUser('member@example.test', 'member_a');
  const sent = await requestSignInCode(h.store, h.issuer, { email: 'member@example.test' }, T0);
  assert.equal(sent.ok, true);
  const verified = await verifyDirectSignIn(h.store, h.issuer, { email: 'member@example.test', code: '246810' }, T0);
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.session.role, 'member');
    assert.deepEqual(Object.keys(verified.session).sort(), Object.keys(passSession).sort());
  }

  // Rate limit: three codes an hour for one email.
  const limited = makeHarness();
  limited.issuer.addAccount('owner_a', 'owner@example.test', 'company_a', 'owner');
  limited.issuer.addAccount('other_a', 'other@example.test', 'company_a', 'owner');
  limited.store.addUser('owner@example.test', 'owner_a');
  limited.store.addUser('other@example.test', 'other_a');
  for (let i = 0; i < 3; i += 1) {
    const sentOne = await requestSignInCode(limited.store, limited.issuer, { email: 'owner@example.test' }, T0 + i * 1000);
    assert.equal(sentOne.ok, true);
  }
  const fourth = await requestSignInCode(limited.store, limited.issuer, { email: 'owner@example.test' }, T0 + 4000);
  assert.equal(fourth.ok, false);
  if (!fourth.ok) {
    assert.equal(fourth.refusal, 'sign_in_rate_limited');
    assert.match(fourth.message, /three sign-in codes an hour/i);
  }
  const otherEmail = await requestSignInCode(limited.store, limited.issuer, { email: 'other@example.test' }, T0 + 4000);
  assert.equal(otherEmail.ok, true, 'another email is not limited');
  const afterHour = await requestSignInCode(limited.store, limited.issuer, { email: 'owner@example.test' }, T0 + 60 * 60_000 + 5000);
  assert.equal(afterHour.ok, true, 'the send limit is per hour');

  // Lockout: three wrong codes lock that email for an hour.
  const lock = makeHarness();
  lock.issuer.addAccount('owner_a', 'owner@example.test', 'company_a', 'owner');
  lock.issuer.addAccount('other_a', 'other@example.test', 'company_a', 'owner');
  lock.store.addUser('owner@example.test', 'owner_a');
  lock.store.addUser('other@example.test', 'other_a');
  lock.store.addCompany({ company_id: 'company_a', company_name: 'Company A', app_on: true });
  lock.store.addMembership('company_a', 'owner_a', 'owner');
  lock.store.addMembership('company_a', 'other_a', 'owner');
  let sentCode = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test' });
  assert.equal(sentCode.res.status, 200);

  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test', code: '000001' });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'wrong_code');
  assertNoSetCookie(r.res, 'wrong code');
  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test', code: '000002' });
  assert.equal(r.res.status, 401);
  assert.equal(r.json?.refusal, 'wrong_code');
  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test', code: '000003' });
  assert.equal(r.res.status, 423);
  assert.equal(r.json?.refusal, 'sign_in_locked');
  assert.equal(lock.issuer.verifyCalls, 3);

  // Locked: even the right code is refused and the issuer is not called.
  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test', code: '246810' });
  assert.equal(r.res.status, 423);
  assert.equal(r.json?.refusal, 'sign_in_locked');
  assert.equal(lock.issuer.verifyCalls, 3, 'no code is checked while locked');
  assertNoSetCookie(r.res, 'locked refusal');

  // Requesting another code while locked is refused too.
  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test' });
  assert.equal(r.res.status, 423);
  assert.equal(lock.issuer.sent.length, 1);

  // Another email still works while this one is locked.
  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'other@example.test' });
  assert.equal(r.res.status, 200);
  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'other@example.test', code: '246810' });
  assert.equal(r.res.status, 200);
  assert.equal(sessionSchema.safeParse(r.json?.session).success, true);

  // 59 minutes later still locked; after the hour it opens again.
  const stillLocked = await verifyDirectSignIn(lock.store, lock.issuer, { email: 'owner@example.test', code: '246810' }, T0 + 59 * 60_000);
  assert.equal(stillLocked.ok, false);
  if (!stillLocked.ok) assert.equal(stillLocked.refusal, 'sign_in_locked');

  r = await postJson(lock.sessionRoute.POST, '/api/session', { email: 'owner@example.test' });
  assert.equal(r.res.status, 423, 'the route clock is still inside the hour');
  // After the hour a new code can be requested and used.
  const later = T0 + 60 * 60_000 + 1_000;
  lock.clock.now = later;
  const requestAgain = await requestSignInCode(lock.store, lock.issuer, { email: 'owner@example.test' }, later);
  assert.equal(requestAgain.ok, true, 'after an hour a new code can be requested');
  const unlocked = await verifyDirectSignIn(lock.store, lock.issuer, { email: 'owner@example.test', code: '246810' }, later + 1000);
  assert.equal(unlocked.ok, true, 'after an hour the email is no longer locked');
  if (unlocked.ok) assert.equal(unlocked.session.company_id, 'company_a');

  // Top-page pass form: Referer must name the pass box's paired address; the
  // answer sets one first-party cookie and redirects to /.
  const formH = makeHarness();
  const formKeys = seedBoxes(formH);
  formH.issuer.addAccount('owner_a', 'owner@example.test', 'company_a', 'owner');
  const formPass = signPass(passInput({ issued_at: formH.clock.now }), formKeys.keyA.privateKey);
  const formBody = new URLSearchParams({ pass: JSON.stringify(formPass) }).toString();
  const formNoReferer = await formH.sessionRoute.POST(
    new Request(`${APP}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: formBody,
    }),
  );
  assert.equal(formNoReferer.status, 403);
  const noRefJson = await readJson(formNoReferer);
  assert.equal(noRefJson?.refusal, 'pass_sender_not_paired');
  assertNoSetCookie(formNoReferer, 'form post without Referer');
  assert.equal(formH.store.usedPasses.length, 0, 'a refused form post consumes nothing');

  const formWrongSender = await formH.sessionRoute.POST(
    new Request(`${APP}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', referer: 'https://evil.example/form' },
      body: formBody,
    }),
  );
  assert.equal(formWrongSender.status, 403);
  assert.equal((await readJson(formWrongSender))?.refusal, 'pass_sender_not_paired');
  assertNoSetCookie(formWrongSender, 'form post from unpaired address');

  const formOk = await formH.sessionRoute.POST(
    new Request(`${APP}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', referer: `${CC_A}/funnel-studio` },
      body: formBody,
    }),
  );
  assert.equal(formOk.status, 303);
  assert.equal(formOk.headers.get('location'), '/');
  const formCookies = formOk.headers.getSetCookie();
  assert.equal(formCookies.length, 1, 'top page sets one first-party cookie');
  assert.match(formCookies[0], new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(formCookies[0], /HttpOnly/);
  assert.match(formCookies[0], /Secure/);
  assert.match(formCookies[0], /SameSite=Lax/);
  assert.equal(/Domain=/i.test(formCookies[0]), false);

  // The same pass cannot be posted again.
  const formReplay = await formH.sessionRoute.POST(
    new Request(`${APP}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', referer: `${CC_A}/funnel-studio` },
      body: formBody,
    }),
  );
  assert.equal(formReplay.status, 409);
  assertNoSetCookie(formReplay, 'replayed form pass');
});

// ---------------------------------------------------------------------------
// S3 — post-sign-in redirects keep the app base path when a proxy serves the
// app under a subpath.
// ---------------------------------------------------------------------------

test('S3: sign-in redirects keep the app base path under a proxy subpath', async () => {
  assert.equal(appBasePath('https://app.example.test'), '/');
  assert.equal(appBasePath('https://app.example.test/base'), '/base/');
  assert.equal(signInLandingPath('/sign-in'), '/');
  assert.equal(signInLandingPath('/base/sign-in'), '/base/');
  assert.equal(signInLandingPath('/a/b/sign-in/'), '/a/b/');

  const h = makeHarness();
  const { keyA } = seedBoxes(h);
  const base = 'https://app.example.test/base/';
  h.deps.appAddress = base;
  const pass = signPass(passInput({ issued_at: h.clock.now, audience: base }), keyA.privateKey);
  const body = new URLSearchParams({ pass: JSON.stringify(pass) }).toString();
  const res = await h.sessionRoute.POST(
    new Request(`${base}api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', referer: `${CC_A}/funnel-studio` },
      body,
    }),
  );
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/base/');
  assert.equal(res.headers.getSetCookie().length, 1, 'the subpath redirect still sets the one cookie');

  const source = readFileSync(join(appDir, 'sign-in/sign-in-form.tsx'), 'utf8');
  assert.match(source, /window\.location\.assign\(signInLandingPath\(window\.location\.pathname\)\)/);
});

// ---------------------------------------------------------------------------
// F96-A7 — no route in the app answers with company data to a caller with no
// session (a test walks every route).
// ---------------------------------------------------------------------------

const COMPANY_DATA_KEYS = ['company_id', 'companies', 'chats', 'turns', 'dashboards', 'notes', 'session', 'knowledge_files', 'memberships', 'tiles', 'data'];

function collectKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      into.add(key);
      collectKeys(item, into);
    }
  }
  return into;
}

function assertNoCompanyData(body: string, label: string): void {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (parsed !== null) {
    const keys = collectKeys(parsed);
    for (const key of COMPANY_DATA_KEYS) {
      assert.equal(keys.has(key), false, `${label}: no company data key ${key}`);
    }
  }
}

test('F96-A7: no route in the app answers with company data to a caller with no session, and every page needs a session unless it is public', async () => {
  const routeFiles = walkFiles(appDir, ['node_modules'])
    .filter((file) => file.endsWith('/route.ts'))
    .sort();
  assert.ok(routeFiles.length >= 2, 'the walk finds the API routes');
  const planted = `${SESSION_COOKIE}=${encodeSessionCookie({ token: 'planted-token' })}`;
  const seen = new Set<string>();
  const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

  for (const file of routeFiles) {
    const routePath = routePathFromFile(file);
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const methods = httpMethods.filter((method) => typeof mod[method] === 'function');
    assert.ok(methods.length > 0, `${routePath} exports at least one HTTP method`);
    for (const method of methods) {
      seen.add(`${method} ${routePath}`);
      const handler = mod[method] as (request: Request, context: unknown) => Promise<Response>;
      const ask = async (headers: Record<string, string>): Promise<Response> => {
        const request = new Request(`${APP}${routePath}`, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: method === 'GET' || method === 'HEAD' ? undefined : '{}',
        });
        try {
          return await handler(request, { params: Promise.resolve(routeParamsFromFile(file)) });
        } catch (error) {
          assert.fail(`${method} ${routePath} threw instead of refusing an anonymous caller: ${String(error)}`);
        }
      };
      const response = await ask({});
      const body = await response.text();
      // F96-A3: a framed request with a planted cookie gets the answer of a caller with no session, and no cookie back.
      const framed = await ask({ 'x-fs-frame': '1', cookie: planted });
      assertNoSetCookie(framed, `framed ${method} ${routePath}`);
      assert.equal(framed.status, response.status, `framed ${method} ${routePath} ignores a planted cookie`);
      assert.equal(await framed.text(), body, `framed ${method} ${routePath} ignores a planted cookie`);
      if (isPublicApiMethod(routePath, method)) {
        // Public entry points may refuse (no code, no pass, not configured) but
        // never hand out company data to an anonymous caller.
        assertNoCompanyData(body, `${method} ${routePath} (public)`);
      } else {
        assert.ok(
          response.status === 401 || response.status === 403,
          `${method} ${routePath} refuses a caller with no session (got ${response.status}: ${body.slice(0, 120)})`,
        );
        assertNoCompanyData(body, `${method} ${routePath}`);
        assertNoSetCookie(response, `${method} ${routePath}`);
      }
    }
  }

  assert.ok(seen.has('GET /api/session'), 'walk covers GET /api/session');
  assert.ok(seen.has('POST /api/session'), 'walk covers POST /api/session');
  assert.ok(seen.has('POST /api/pair'), 'walk covers POST /api/pair');
  assert.ok(seen.has('GET /admin/who-looked'), 'walk covers the routes outside /api');

  // Every page: public pages open without a session; every other page is sent
  // to /sign-in and is marked as needing a session.
  const pageFiles = walkFiles(appDir, ['node_modules']).filter((file) => file.endsWith('/page.tsx')).sort();
  assert.ok(pageFiles.length >= 2, 'the walk finds the pages');
  const seenPages = new Set<string>();
  for (const file of pageFiles) {
    const pagePath = routePathFromFile(file);
    seenPages.add(pagePath);
    const decision = decideRequest({ pathname: pagePath, method: 'GET', hasSessionToken: false });
    if (isPublicPagePath(pagePath)) {
      assert.equal(decision.kind, 'next', `${pagePath} is public`);
      assert.equal(requiresPageSession(pagePath), false);
    } else {
      assert.equal(decision.kind, 'redirect', `${pagePath} needs a session`);
      if (decision.kind === 'redirect') assert.equal(decision.location, '/sign-in');
      assert.equal(requiresPageSession(pagePath), true);
      assert.equal(decideRequest({ pathname: pagePath, method: 'GET', hasSessionToken: true }).kind, 'next');
    }
  }
  assert.ok(seenPages.has('/sign-in'));
  assert.ok(seenPages.has('/embed/test'), 'the catch-all framed entry is walked as a public page');
  assert.equal(isPublicPagePath('/embed'), true);
  assert.equal(isPublicPagePath('/embed/team'), true);
  assert.equal(requiresPageSession('/embed/team'), false);
  assert.equal(decideRequest({ pathname: '/embed/team', method: 'GET', hasSessionToken: false }).kind, 'next');

  // The route policy covers every API route: only the entry points named here are public.
  for (const entry of seen) {
    const [method, routePath] = entry.split(' ');
    const isPublic = isPublicApiMethod(routePath, method);
    if (routePath === '/api/session' && method === 'POST') assert.equal(isPublic, true);
    else if (routePath === '/api/pair' && method === 'POST') assert.equal(isPublic, true);
    else if (routePath === '/api/auth/google' && method === 'GET') assert.equal(isPublic, true);
    else if (routePath === '/api/auth/google/callback' && method === 'GET') assert.equal(isPublic, true);
    else assert.equal(isPublic, false, `${entry} is not public`);
  }

  // Middleware never sends an API route to /sign-in and never reads a cookie
  // on one; on pages only the non-public ones consult a session token. A route
  // outside /api is shut like a page before its own check runs.
  for (const routePath of new Set([...seen].map((entry) => entry.split(' ')[1]))) {
    if (!routePath.startsWith('/api/')) {
      assert.equal(decideRequest({ pathname: routePath, method: 'GET', hasSessionToken: false }).kind, 'redirect', routePath);
      continue;
    }
    assert.equal(
      hasSessionTokenFor({ pathname: routePath, headerToken: 'token', cookieToken: 'cookie' }),
      false,
      `${routePath} never reads a cookie in middleware`,
    );
    assert.equal(decideRequest({ pathname: routePath, method: 'GET', hasSessionToken: false }).kind, 'next');
  }
  for (const pagePath of seenPages) {
    assert.equal(
      hasSessionTokenFor({ pathname: pagePath, headerToken: null, cookieToken: 'any' }),
      !isPublicPagePath(pagePath),
      `${pagePath} token handling in middleware`,
    );
  }
});

// ---------------------------------------------------------------------------
// F96 repair — the join to the frame, the server switch, one client call,
// paired origins, the role claim, two companies, the private guard and the
// public framed entry.
// ---------------------------------------------------------------------------

test('F96-FIX-1a JOIN: GET /api/session reads the top-page cookie and returns the company record parseFrameSession accepts', async () => {
  const h = makeHarness();
  seedBoxes(h);
  const session = sessionSchema.parse({
    session_id: 'sess_cookie',
    company_id: 'company_a',
    owner_id: 'owner_a',
    role: 'owner',
    issued_at: iso(T0),
    expires_at: iso(T0 + 3_600_000),
    token: 'good-cookie-token',
    refresh_token: null,
  });
  h.verifier.register(session);
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie(session)}`;
  const get = () =>
    h.sessionRoute.GET(new Request(`${APP}/api/session`, { method: 'GET', headers: { cookie } }));

  let res = await get();
  assert.equal(res.status, 200);
  assertNoSetCookie(res, 'top-page session read');
  let body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.frame, false);
  assert.equal(sessionAnswerSchema.safeParse(body).success, true);
  assert.equal(frameSessionAnswerSchema.safeParse(body).success, true);
  let parsed = parseFrameSession(body);
  assert.ok(parsed?.company, 'F65 parser accepts the real answer');
  assert.equal(parsed?.company?.company_id, 'company_a');
  assert.equal(parsed?.company?.app_on, true);
  assert.equal(parsed?.company?.paired_command_center_url, CC_A);

  // app_on is read from the company row, not baked into the token.
  const record = h.store.companies.find((row) => row.company_id === 'company_a');
  assert.ok(record);
  record.app_on = false;
  res = await get();
  assert.equal(res.status, 200);
  body = (await res.json()) as Record<string, unknown>;
  parsed = parseFrameSession(body);
  assert.equal(parsed?.company?.app_on, false, 'app_on comes from the store');
  record.app_on = true;

  // A token naming a company with no row is refused.
  const missing = sessionSchema.parse({ ...session, session_id: 'sess_missing', company_id: 'company_missing', token: 'missing-company-token' });
  h.verifier.register(missing);
  res = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, {
      method: 'GET',
      headers: { cookie: `${SESSION_COOKIE}=${encodeSessionCookie(missing)}` },
    }),
  );
  assert.equal(res.status, 401);
  assert.equal((await readJson(res))?.refusal, 'invalid_session');
});

test('F96-FIX-1b framed GET with only a cookie answers 401 and sets no cookie', async () => {
  const h = makeHarness();
  seedBoxes(h);
  const session = sessionSchema.parse({
    session_id: 'sess_framed_cookie',
    company_id: 'company_a',
    owner_id: 'owner_a',
    role: 'owner',
    issued_at: iso(T0),
    expires_at: iso(T0 + 3_600_000),
    token: 'framed-cookie-token',
    refresh_token: null,
  });
  h.verifier.register(session);
  const res = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, {
      method: 'GET',
      headers: { cookie: `${SESSION_COOKIE}=${encodeSessionCookie(session)}`, 'x-fs-frame': '1' },
    }),
  );
  assert.equal(res.status, 401);
  assertNoSetCookie(res, 'framed GET ignores cookie');
  assert.equal((await readJson(res))?.refusal, 'no_session');
});

test('A1: the message route never reads a cookie on a framed request', async () => {
  const verifier = new StandInVerifier();
  const session = sessionSchema.parse({
    session_id: 'sess_msg_frame',
    company_id: 'company_a',
    owner_id: 'owner_a',
    role: 'owner',
    issued_at: iso(T0),
    expires_at: iso(T0 + 3_600_000),
    token: 'msg-frame-token',
    refresh_token: null,
  });
  verifier.register(session);
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie(session)}`;
  const route = makeMessageRoute(() => ({ verifier, build: () => null }));

  const framed = await route.GET(
    new Request(`${APP}/api/message`, { method: 'GET', headers: { cookie, 'x-fs-frame': '1' } }),
  );
  assert.equal(framed.status, 401);
  assert.equal((await readJson(framed))?.refusal, 'no_session');

  const top = await route.GET(new Request(`${APP}/api/message`, { method: 'GET', headers: { cookie } }));
  assert.equal(top.status, 503, 'the top page still sends its cookie to the handler');
  const header = await route.GET(
    new Request(`${APP}/api/message`, {
      method: 'GET',
      headers: { [SESSION_HEADER]: session.token, 'x-fs-frame': '1' },
    }),
  );
  assert.equal(header.status, 503, 'a framed request still signs in with the header');
});

test('F96-FIX-2 requireSession answers 404 for an app-off company and the handler never runs', async () => {
  const session = sessionSchema.parse({
    session_id: 'sess_off',
    company_id: 'company_a',
    owner_id: 'owner_a',
    role: 'owner',
    issued_at: iso(T0),
    expires_at: iso(T0 + 3_600_000),
    token: 'app-off-token',
    refresh_token: null,
  });
  const verifier = new StandInVerifier();
  verifier.register(session, false);
  const request = new Request(`${APP}/api/chats`, { method: 'GET', headers: { [SESSION_HEADER]: session.token } });

  const checked = await requireSession(request, verifier);
  assert.equal(checked.ok, false);
  if (!checked.ok) {
    assert.equal(checked.response.status, 404);
    const body = (await checked.response.json()) as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.equal(body.refusal, 'not_found');
    assert.equal(body.message, 'Not found.');
  }

  let storeCalls = 0;
  const handlers = makeChatsHandlers(() => ({
    verifier,
    storeFor: () => {
      storeCalls += 1;
      throw new Error('store must not be reached while the app is off');
    },
  }));
  const response = await handlers.list(request);
  assert.equal(response.status, 404);
  assert.equal((await readJson(response))?.refusal, 'not_found');
  assert.equal(storeCalls, 0, 'handler never reached the store');
});

test('F96-FIX-4/5/6 two memberships: company_role claim, pass A/B and direct sign-in with company_id', async () => {
  const h = makeHarness();
  const { keyA, keyB } = seedBoxes(h);
  h.store.addMembership('company_a', 'owner_both', 'owner');
  h.store.addMembership('company_b', 'owner_both', 'owner');
  h.issuer.addAccount('owner_both', 'both@example.test', 'company_a', 'owner');
  h.issuer.addMembership('owner_both', 'company_b', 'owner');
  h.store.addUser('both@example.test', 'owner_both');

  // The stand-in token writes company_role, exactly as 0002_walls.sql does and
  // buildSession reads it before any fallback role.
  const raw = rawSession('owner_both', 'company_a', 'owner', Math.floor(T0 / 1000));
  const tokenPayload = JSON.parse(Buffer.from(raw.access_token.split('.')[1], 'base64url').toString('utf8')) as {
    app_metadata: Record<string, unknown>;
  };
  assert.equal(tokenPayload.app_metadata.company_role, 'owner');
  assert.equal('role' in tokenPayload.app_metadata, false, 'the hook writes company_role, not role');
  const built = buildSession({ raw, companyId: 'company_a', ownerId: 'owner_both', fallbackRole: 'member', nowMs: T0 });
  assert.equal(built.ok, true);
  if (built.ok) assert.equal(built.session.role, 'owner', 'company_role claim is used');

  // Pass from box A makes a session for company A; pass from box B for company B.
  for (const box of h.store.boxes) box.owner_user_id = 'owner_both';
  const passA = signPass(passInput({ issued_at: h.clock.now, box_id: 'box_a', company_id: 'company_a', owner_id: 'owner_both' }), keyA.privateKey);
  let r = await postJson(h.sessionRoute.POST, '/api/session', { pass: passA });
  assert.equal(r.res.status, 200);
  assert.equal(sessionSchema.parse(r.json?.session).company_id, 'company_a');

  const passB = signPass(passInput({ issued_at: h.clock.now, box_id: 'box_b', company_id: 'company_b', owner_id: 'owner_both' }), keyB.privateKey);
  r = await postJson(h.sessionRoute.POST, '/api/session', { pass: passB });
  assert.equal(r.res.status, 200);
  const sessionB = sessionSchema.parse(r.json?.session);
  assert.equal(sessionB.company_id, 'company_b');
  assert.equal(sessionB.owner_id, 'owner_both');

  // Direct sign-in naming company B mints a session in company B.
  r = await postJson(h.sessionRoute.POST, '/api/session', { email: 'both@example.test' });
  assert.equal(r.res.status, 200);
  r = await postJson(h.sessionRoute.POST, '/api/session', {
    email: 'both@example.test',
    code: '246810',
    company_id: 'company_b',
  });
  assert.equal(r.res.status, 200);
  const direct = sessionSchema.parse(r.json?.session);
  assert.equal(direct.company_id, 'company_b');
  assert.equal(direct.owner_id, 'owner_both');
  assert.equal(h.issuer.chosen.get('owner_both'), 'company_b');
});

test('F96-FIX-3 apiFetch sends the memory session and omits credentials when framed; top page uses same-origin and no session header', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ input: RequestInfo | URL; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init: init ?? {} });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  setMemorySession(null);
  const events: Array<string | null> = [];
  const off = onMemorySession((session) => events.push(session?.token ?? null));
  try {
    await apiFetch('/api/chats', { method: 'GET', headers: { accept: 'application/json' } });
    assert.equal(calls.length, 1);
    let headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get('x-fs-frame'), '0');
    assert.equal(headers.get('x-ufa-session'), null);
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');

    setMemorySession({ token: 'mem-token-1' });
    await apiFetch('/api/chats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"title":"x"}',
    });
    headers = new Headers(calls[1].init.headers);
    assert.equal(headers.get('x-fs-frame'), '1');
    assert.equal(headers.get('x-ufa-session'), 'mem-token-1');
    assert.equal(headers.get('content-type'), 'application/json');
    assert.equal(calls[1].init.credentials, 'omit', 'framed path sends no cookie');
    assert.equal(calls[1].init.cache, 'no-store');
    assert.equal(calls[1].init.body, '{"title":"x"}');

    setMemorySession(null);
    assert.deepEqual(events, ['mem-token-1', null]);
    off();
    setMemorySession({ token: 'after-off' });
    assert.deepEqual(events, ['mem-token-1', null], 'unsubscribe stops further events');
  } finally {
    off();
    setMemorySession(null);
    globalThis.fetch = savedFetch;
  }
});

test('F96-FIX-4 route policy: /embed and every /embed/... path are public and never redirect', () => {
  for (const path of ['/embed', '/embed/', '/embed/team', '/embed/c/chat_1', '/sign-in']) {
    assert.equal(isPublicPagePath(path), true, `${path} is public`);
    assert.equal(requiresPageSession(path), false, `${path} needs no page session`);
    assert.equal(decideRequest({ pathname: path, method: 'GET', hasSessionToken: false }).kind, 'next', `${path} never redirects`);
    assert.equal(hasSessionTokenFor({ pathname: path, headerToken: null, cookieToken: 'planted' }), false);
  }
  assert.equal(decideRequest({ pathname: '/embed/team', method: 'GET', hasSessionToken: false }).kind, 'next');
  assert.equal(isPublicPagePath('/team'), false);
  assert.equal(requiresPageSession('/team'), true);
  assert.equal(decideRequest({ pathname: '/team', method: 'GET', hasSessionToken: false }).kind, 'redirect');
});

test('F96-FIX-8 refresh token: a session carries none and the cookie holds only the access token', async () => {
  const h = makeHarness();
  const { keyA } = seedBoxes(h);
  const pass = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);
  const r = await postJson(h.sessionRoute.POST, '/api/session', { pass });
  assert.equal(r.res.status, 200);
  const session = sessionSchema.parse(r.json?.session);
  assert.equal(session.refresh_token, null, 'session never carries the refresh token');
  assert.equal(JSON.stringify(r.json).includes('standin-refresh'), false);
  const encoded = encodeSessionCookie(session);
  const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(payload, { access_token: session.token }, 'cookie carries only the access token');
});

test('F96-FIX-9 two wrong codes started at once count to 2, not 1 (atomic guard)', async () => {
  const g = makeHarness();
  g.issuer.addAccount('owner_a', 'owner@example.test', 'company_a', 'owner');
  g.store.addUser('owner@example.test', 'owner_a');
  g.store.addMembership('company_a', 'owner_a', 'owner');
  const sent = await requestSignInCode(g.store, g.issuer, { email: 'owner@example.test' }, T0);
  assert.equal(sent.ok, true);
  const [first, second] = await Promise.all([
    verifyDirectSignIn(g.store, g.issuer, { email: 'owner@example.test', code: '000001' }, T0),
    verifyDirectSignIn(g.store, g.issuer, { email: 'owner@example.test', code: '000002' }, T0),
  ]);
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  if (!first.ok) assert.equal(first.refusal, 'wrong_code');
  if (!second.ok) assert.equal(second.refusal, 'wrong_code');
  const guard = await g.store.readSignInGuard('owner@example.test');
  assert.equal(guard.wrong_codes, 2, 'both wrong codes were counted');
  assert.equal(guard.locked_until, null);
});

test('F96-FIX-2/5 SupabaseSessionVerifier reads companies.app_on and company_role, failing closed on a missing company', async () => {
  const { SupabaseSessionVerifier } = await import('../../src/lib/auth/supabase-store');
  const nowSec = Math.floor(Date.now() / 1000);
  const token = fakeAccessToken('owner_a', 'company_a', 'owner', nowSec);
  const claims = {
    sub: 'owner_a',
    exp: nowSec + 3600,
    app_metadata: { company_id: 'company_a', company_role: 'owner' },
  };
  let companyRow: { app_on: boolean } | null = { app_on: true };
  let companyError: { message: string } | null = null;
  let membershipCalls = 0;
  const client = {
    auth: {
      async getClaims() {
        return { data: { claims }, error: null };
      },
    },
    from(table: string) {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        async maybeSingle() {
          if (table === 'companies') return { data: companyRow, error: companyError };
          if (table === 'memberships') {
            membershipCalls += 1;
            return { data: { role: 'owner' }, error: null };
          }
          return { data: null, error: null };
        },
      };
    },
  };
  const verifier = new SupabaseSessionVerifier(client as never);
  const on = await verifier.verify(token);
  assert.equal(on.ok, true);
  if (on.ok) {
    assert.equal(on.claims.app_on, true);
    assert.equal(on.claims.role, 'owner');
  }
  assert.equal(membershipCalls, 0, 'company_role claim avoids the memberships fallback read');

  companyRow = { app_on: false };
  const off = await verifier.verify(token);
  assert.equal(off.ok, true);
  if (off.ok) assert.equal(off.claims.app_on, false, 'app_on is returned for the gate');

  companyRow = null;
  const missing = await verifier.verify(token);
  assert.equal(missing.ok, false, 'a missing company row fails closed');
  companyRow = { app_on: true };
  companyError = { message: 'store down' };
  const failed = await verifier.verify(token);
  assert.equal(failed.ok, false, 'a company read error fails closed');
});

test('F96-FIX-4b public embed page leaks no box or company and draws children only after sign-in', () => {
  const h = makeHarness();
  seedBoxes(h);
  assert.equal(existsSync(join(appDir, 'embed/page.tsx')), false, 'the old embed page is gone');
  const html = renderToStaticMarkup(createElement(EmbedPage));
  for (const secret of [CC_A, CC_B, 'box_a', 'box_b', 'company_a', 'company_b', 'Company A', 'Company B']) {
    assert.equal(html.includes(secret), false, `embed HTML does not contain ${secret}`);
  }
  assert.match(html, /Waiting for Command Center/);
  const shell = renderToStaticMarkup(createElement(EmbedFrame, null, createElement('p', null, 'Home stand-in')));
  assert.equal(shell.includes('Home stand-in'), false, 'children are drawn only once signed in');
  const pageSource = readFileSync(join(appDir, 'embed/[[...path]]/page.tsx'), 'utf8');
  assert.equal(pageSource.includes('fetchPairedFrameBoxes'), false);
  assert.equal(pageSource.includes('boxes'), false);
});

test('F96H-D1 sign-in page draws in the shared Card with BrandMark, a title heading, token fields and shared Buttons', () => {
  const html = renderToStaticMarkup(createElement(SignInForm));
  assert.match(html, /class="fs-card fs-signin-card"/, 'the form sits inside the shared Card');
  assert.match(html, /class="fs-brand-mark"/, 'BrandMark is drawn');
  assert.ok(html.indexOf('fs-brand-mark') < html.indexOf('<h1'), 'BrandMark is above the heading');
  assert.match(html, /<h1 style="[^"]*font-size:var\(--fs-text-title\)/, 'the heading has the title size');
  assert.match(html, /<form[^>]*style="[^"]*display:flex;[^"]*flex-direction:column;[^"]*gap:var\(--fs-space-sm\)/, 'label, field and button stack with the small gap');
  assert.match(html, /background-color:var\(--fs-panel-raised\)/);
  assert.match(html, /color:var\(--fs-ink\)/);
  assert.match(html, /border:1px solid var\(--fs-line\)/);
  assert.match(html, /border-radius:var\(--fs-radius-small\)/);
  assert.match(html, /padding:var\(--fs-space-sm\)/);
  assert.match(html, /<button[^>]*class="fs-btn fs-btn-primary"[^>]*>Send my code<\/button>/, 'Send my code uses the shared Button');
  assert.match(html, /<label[^>]*class="fs-label"[^>]*>Email address<\/label>/);

  const source = readFileSync(join(appDir, 'sign-in/sign-in-form.tsx'), 'utf8');
  assert.equal((source.match(/<Button\b/g) ?? []).length, 4, 'Send my code, Sign in with Google, Sign in and Continue all use the shared Button');
  assert.equal(/<button\b/.test(source), false, 'no raw button markup');
  assert.match(source, />\s*Sign in\s*</);
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/.test(source), false, 'no colour is written in the page');
});

test('F96H-D1 embed page draws its top-page status in the shared Card with BrandMark and a title-size heading', () => {
  const html = renderToStaticMarkup(createElement(EmbedFrame));
  assert.match(html, /class="fs-card fs-signin-card"/, 'the status sits inside the shared Card');
  assert.match(html, /class="fs-brand-mark"/, 'BrandMark is drawn');
  assert.ok(html.indexOf('fs-brand-mark') < html.indexOf('<h1'), 'BrandMark is above the heading');
  assert.match(html, /<h1 style="[^"]*font-size:var\(--fs-text-title\)/, 'the heading has the title size');
  assert.match(html, /Waiting for Command Center to send the sign-in pass\./);
  const source = readFileSync(join(appDir, 'embed/embed-frame.tsx'), 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/.test(source), false, 'no colour is written in the frame');
});

test('F96H-D1 after the email code step the top page cookie opens GET /api/session with the company record', async () => {
  const h = makeHarness();
  seedBoxes(h);
  h.issuer.addAccount('owner_a', 'owner@example.test', 'company_a', 'owner');
  h.store.addUser('owner@example.test', 'owner_a');
  let r = await postJson(h.sessionRoute.POST, '/api/session', { email: 'owner@example.test' });
  assert.equal(r.res.status, 200);
  r = await postJson(h.sessionRoute.POST, '/api/session', { email: 'owner@example.test', code: '246810' });
  assert.equal(r.res.status, 200);
  const session = sessionSchema.parse(r.json?.session);
  h.verifier.register(session);
  const g = await h.sessionRoute.GET(
    new Request(`${APP}/api/session`, {
      method: 'GET',
      headers: { cookie: `${SESSION_COOKIE}=${encodeSessionCookie(session)}` },
    }),
  );
  assert.equal(g.status, 200, 'top page reads its first-party cookie after sign-in');
  assertNoSetCookie(g, 'top-page session read');
  const parsed = parseFrameSession(await g.json());
  assert.equal(parsed?.company?.company_id, 'company_a');
  assert.equal(parsed?.company?.app_on, true);
});

test('Google sign-in adapter starts Supabase OAuth and keeps PKCE verifier cookies server-side', async () => {
  const { createSupabaseGoogleOAuth } = await import('../../src/lib/auth/google-supabase');
  const calls: Record<string, unknown>[] = [];
  const client = {
    auth: {
      async signInWithOAuth(input: Record<string, unknown>) {
        calls.push(input);
        return { data: { provider: 'google', url: 'https://project.supabase.test/auth/v1/authorize?provider=google' }, error: null };
      },
    },
  };
  const adapter = createSupabaseGoogleOAuth(
    { url: 'https://project.supabase.test', key: 'publishable-test' },
    ((_url: string, _key: string, options: Record<string, unknown>) => {
      const cookies = (options.cookies as { setAll: (items: { name: string; value: string; options: Record<string, unknown> }[]) => void }).setAll;
      cookies([
        { name: 'sb-project-auth-token-code-verifier', value: 'verifier-value', options: { path: '/' } },
        { name: 'sb-project-auth-token', value: 'session-value', options: { path: '/' } },
      ]);
      return client as never;
    }) as never,
  );
  assert.ok(adapter);
  const started = await adapter.start({
    callbackUrl: 'https://app.example.com/api/auth/google/callback',
    request: new Request('https://app.example.com/api/auth/google'),
  });
  assert.equal(started.ok, true);
  if (started.ok) {
    assert.equal(calls[0].provider, 'google');
    assert.equal((calls[0].options as { redirectTo: string }).redirectTo, 'https://app.example.com/api/auth/google/callback');
    assert.equal((calls[0].options as { skipBrowserRedirect: boolean }).skipBrowserRedirect, true);
    assert.equal(started.setCookies.length, 1);
    assert.match(started.setCookies[0], /code-verifier=verifier-value/);
    assert.equal(started.setCookies.some((cookie) => cookie.includes('session-value')), false, 'a Supabase session never becomes a browser cookie');
  }
});

test('Google sign-in admits only an existing account and never creates one', async () => {
  const h = makeHarness();
  seedBoxes(h);
  const identities: Record<string, { userId: string; email: string }> = {
    good: { userId: 'owner_a', email: 'owner_a@example.test' },
    stranger: { userId: 'stranger_1', email: 'new@example.test' },
    support: { userId: 'support_a', email: 'support@example.test' },
  };
  let codeFor: keyof typeof identities = 'good';
  h.deps.google = {
    async start({ callbackUrl }) {
      return { ok: true, url: `https://provider.test/auth?redirect_to=${encodeURIComponent(callbackUrl)}`, setCookies: [] };
    },
    async exchange() {
      return { ok: true, identity: identities[codeFor], setCookies: [] };
    },
  };

  const started = await h.googleRoute.GET(new Request(`${APP}/api/auth/google`));
  assert.equal(started.status, 303);
  assert.match(String(started.headers.get('location')), /provider\.test\/auth/);
  assert.ok(String(started.headers.get('location')).includes(encodeURIComponent(`${APP}/api/auth/google/callback`)));

  const done = await h.googleCallback.GET(new Request(`${APP}/api/auth/google/callback?code=one`));
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('location'), '/');
  assert.match(String(done.headers.get('set-cookie')), new RegExp(`^${SESSION_COOKIE}=`));
  assert.ok(h.issuer.chosen.get('owner_a') === 'company_a', 'Google sign-in uses the existing account company');

  codeFor = 'stranger';
  const refused = await h.googleCallback.GET(new Request(`${APP}/api/auth/google/callback?code=two`));
  assert.equal(refused.status, 303);
  assert.equal(refused.headers.get('location'), '/sign-in?google=not_member');
  assertNoSetCookie(refused, 'Google account with no app user');

  codeFor = 'support';
  h.issuer.addAccount('support_a', 'support@example.test', 'company_a', 'owner');
  h.store.addUser('support@example.test', 'support_a');
  h.store.addMembership('company_a', 'support_a', 'owner');
  h.deps.namedAccounts = ['support_a'];
  const second = await h.googleCallback.GET(new Request(`${APP}/api/auth/google/callback?code=three`));
  assert.equal(second.headers.get('location'), '/sign-in?google=second_step_required');
  assertNoSetCookie(second, 'named support account needs the second step');
  assert.equal(h.issuer.verifyCalls, 0, 'Google sign-in never mints through email codes');
});

test('Google sign-in that cannot start or returns without a code sends the browser back to the sign-in page, which says so', async () => {
  // What a browser sends when the owner clicks the button or Google returns to the callback.
  const browser = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  const start = () => new Request(`${APP}/api/auth/google`, { headers: browser });
  const back = (query = '') => new Request(`${APP}/api/auth/google/callback${query}`, { headers: browser });
  const backAt = (response: Response, reason: string) => {
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `/sign-in?google=${reason}`);
    assertNoSetCookie(response, reason);
  };

  const h = makeHarness(); // no Google settings
  backAt(await h.googleRoute.GET(start()), 'google_unavailable');
  backAt(await h.googleCallback.GET(back('?code=one')), 'google_unavailable');
  backAt(await makeGoogleRoute(() => null).GET(start()), 'google_unavailable');
  backAt(await makeGoogleCallbackRoute(() => null).GET(back()), 'google_unavailable');
  // A program call, which asks for no page, keeps its JSON answer.
  const json = await makeGoogleRoute(() => null).GET(new Request(`${APP}/api/auth/google`, { headers: { accept: 'application/json' } }));
  assert.equal(json.status, 503);
  assert.equal((await readJson(json))?.refusal, 'google_unavailable');

  h.deps.google = {
    async start() {
      return { ok: false, refusal: 'google_unavailable', message: 'Google sign-in is not available right now.', status: 503 };
    },
    async exchange() {
      throw new Error('there is no code to exchange');
    },
  };
  backAt(await h.googleRoute.GET(start()), 'google_unavailable');
  backAt(await h.googleCallback.GET(back('?error=access_denied')), 'google_missing_code');
  assert.match(googleReasonLine('google_unavailable'), /not available right now\. Use the email code/);
  assert.match(googleReasonLine('google_missing_code'), /could not be completed\. Try again or use the email code/);
});

test('F96-FIX-4b a pass from an unpaired origin is refused wrong_origin and makes no session', async () => {
  const h = makeHarness();
  const { keyA } = seedBoxes(h);
  const good = signPass(passInput({ issued_at: h.clock.now }), keyA.privateKey);

  const wrong = await tradePass(h.store, h.issuer, { pass: good, appAddress: APP, origin: CC_B }, h.clock.now);
  assert.equal(wrong.ok, false);
  if (!wrong.ok) {
    assert.equal(wrong.refusal, 'wrong_origin');
    assert.equal(wrong.status, 403);
  }
  assert.equal(h.store.usedPasses.length, 0, 'wrong origin consumes nothing');
  assert.equal(h.store.guards.size, 0, 'wrong origin makes no session');

  // Through the route: wrong origin and a missing origin are both refused.
  let r = await postJson(h.sessionRoute.POST, '/api/session', { pass: good, origin: CC_B });
  assert.equal(r.res.status, 403);
  assert.equal(r.json?.refusal, 'wrong_origin');
  assert.equal(r.json?.session, undefined);
  const missingOrigin = await h.sessionRoute.POST(
    new Request(`${APP}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pass: good }),
    }),
  );
  assert.equal(missingOrigin.status, 403);
  assert.equal((await readJson(missingOrigin))?.refusal, 'wrong_origin');

  // The box's own paired address signs in.
  const right = await tradePass(
    h.store,
    h.issuer,
    { pass: good, appAddress: APP, origin: `${CC_A}/funnel-studio` },
    h.clock.now,
  );
  assert.equal(right.ok, true);
  if (right.ok) {
    assert.equal(right.session.company_id, 'company_a');
    assert.equal(right.session.refresh_token, null);
  }
  assert.equal(h.store.usedPasses.length, 1);
});

test('F96-FIX-7 middleware caches paired boxes for 60 seconds and keeps the last good list on a failed read', async () => {
  const { pairedBoxesForFrame, PAIRED_BOXES_CACHE_MS } = await import('../../src/middleware');
  const savedUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  let mode: 'ok' | 'fail' = 'ok';
  let paired = [{ id: 'box_a', company_id: 'company_a', box_address: CC_A }];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://standin.supabase.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'standin-key-for-test';
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    if (mode === 'fail') return new Response('no', { status: 500 });
    return new Response(JSON.stringify(paired), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const base = 10_000_000;
  try {
    const first = await pairedBoxesForFrame(base);
    assert.deepEqual(first, [{ id: 'box_a', company_id: 'company_a', box_address: CC_A }]);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(await pairedBoxesForFrame(base + PAIRED_BOXES_CACHE_MS - 1), first);
    assert.equal(fetchCalls, 1, 'the list is kept for a minute');
    paired = [];
    assert.deepEqual(await pairedBoxesForFrame(base + 1, true), [], 'a page asks afresh: a removed box shuts at once');
    paired = [{ id: 'box_a', company_id: 'company_a', box_address: CC_A }];
    assert.deepEqual(await pairedBoxesForFrame(base + 2, true), first, 'and a box just paired opens at once');
    fetchCalls = 1;
    mode = 'fail';
    assert.deepEqual(await pairedBoxesForFrame(base + 2 + PAIRED_BOXES_CACHE_MS), first, 'a failed read keeps the last good list');
    assert.equal(fetchCalls, 2);
    assert.deepEqual(await pairedBoxesForFrame(base + 2 + 2 * PAIRED_BOXES_CACHE_MS), first);
    assert.equal(fetchCalls, 3, 'one retry per minute while the store is down');
  } finally {
    globalThis.fetch = savedFetch;
    if (savedUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = savedUrl;
    if (savedKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = savedKey;
  }
});

// F96-A3 in the middleware. After F96-FIX-7, which starts from an empty cache of paired boxes.
test('F96-A3: every page under /embed is drawn from a request without cookies, and answers without one', async () => {
  const { middleware } = await import('../../src/middleware');
  const cookie = `${SESSION_COOKIE}=planted-cookie-value`;
  const pass = async (path: string) =>
    middleware(new NextRequest(`${APP}${path}`, { headers: { cookie, [SESSION_HEADER]: 'frame-token' } }));
  for (const path of ['/embed', '/embed/', '/embed/q/quiz_1', '/embed/c/chat_1', '/embed/p/run_1/page_1', '/embed/results']) {
    const answer = await pass(path);
    assert.equal(answer.headers.get('x-middleware-next'), '1', path);
    const kept = (answer.headers.get('x-middleware-override-headers') ?? '').split(',');
    assert.ok(kept.includes(SESSION_HEADER), `${path}: the session header reaches the page`);
    assert.equal(kept.includes('cookie'), false, `${path}: the cookie does not`);
    assertNoSetCookie(answer, path);
  }
  assert.equal((await pass('/')).headers.get('x-middleware-override-headers'), null, 'a top page keeps its cookie');
});

// ---------------------------------------------------------------------------
// Builder checks: owned paths parse, hold no operator path, and the sign-in
// page and pair page carry no cookie logic of their own.
// ---------------------------------------------------------------------------

test('builder checks: owned files hold no operator path and the pages use the shared session code', () => {
  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  const ownedDirs = [
    join(webRoot, 'src/lib/auth'),
    join(appDir, 'api/session'),
    join(appDir, 'api/pair'),
    join(appDir, 'embed'),
    join(appDir, 'sign-in'),
  ];
  const ownedFiles = ownedDirs.flatMap((dir) => walkFiles(dir));
  ownedFiles.push(join(webRoot, 'src/middleware.ts'), join(webRoot, 'tests/unit/auth.test.ts'));
  assert.ok(ownedFiles.length >= 10, 'owned files were found');
  for (const file of ownedFiles) {
    const source = readFileSync(file, 'utf8');
    assert.equal(operatorPath.test(source), false, `${relative(repoRoot, file)} holds no absolute operator path`);
  }
  const signInPage = readFileSync(join(appDir, 'sign-in/sign-in-form.tsx'), 'utf8');
  assert.equal(/\bdocument\.cookie\b|localStorage|sessionStorage/.test(signInPage), false, 'the sign-in page leaves the cookie to the server');
  assert.match(signInPage, /\/api\/session/);
  assert.equal(jsonResponse({ ok: true }).headers.get('cache-control'), 'no-store');
});
