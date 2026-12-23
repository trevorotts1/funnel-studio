// F107 — approvals: the records and one decision. node:test + node:assert only.
// Every store and pass is a stand-in; no test reaches a live service, database
// or browser, and no test reads a credential.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ApprovalCardView } from '../../src/components/cards/ApprovalCard';
import { SESSION_HEADER, type SessionClaims } from '../../src/lib/auth/session';
import { passSigningText } from '../../src/lib/auth/pass';
import { passSchema, type Pass } from '../../src/lib/auth/schema';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { approvalSchema, publishDetailSchema } from '../../src/lib/contract/cloud';
import {
  APPROVALS_ROUTE,
  ApprovalsError,
  MemoryApprovalsStore,
  MemoryPublishRecordSource,
  SupabaseApprovalsStore,
  approvalDecisionRoute,
  approvalDisplay,
  approvalRoute,
  askApproval,
  buildPublishDetail,
  decideApproval,
  makeApprovalsHandlers,
  type ApprovalRecord,
  type ApprovalRequest,
  type ApprovalsDeps,
  type StoredPublishPage,
} from '../../src/lib/approvals';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');

const APP = 'https://app.example.test';
const BOX_A = 'https://cc-a.example.test';
const BOX_B = 'https://cc-b.example.test';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const NOW = '2026-12-23T12:00:00Z';
const LATER = '2026-12-23T12:00:30Z';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const OWNER_A = 'a0000000-0000-4000-8000-000000000001';
const MEMBER_A = 'a0000000-0000-4000-8000-000000000002';
const OWNER_B = 'b0000000-0000-4000-8000-000000000001';
const SUPPORT_A = 'd0000000-0000-4000-8000-000000000001';
const LOCATION = 'location_demo';
const RUN = 'run_demo_1';

type KeyPair = { publicKeyPem: string; privateKey: KeyObject };

function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

let passCounter = 0;

function signPass(
  fields: Partial<{
    company_id: string;
    owner_id: string;
    box_id: string;
    pass_id: string;
    issued_at: number;
    audience: string;
  }>,
  privateKey: KeyObject,
): Pass {
  const issued = fields.issued_at ?? T0;
  const unsigned = {
    company_id: fields.company_id ?? COMPANY_A,
    owner_id: fields.owner_id ?? OWNER_A,
    pass_id: fields.pass_id ?? `pass_f107_${++passCounter}`,
    issued_at: iso(issued),
    expires_at: iso(issued + 60_000),
    audience: fields.audience ?? APP,
    box_id: fields.box_id ?? 'box_a',
  };
  const signature = cryptoSign(
    null,
    Buffer.from(passSigningText(unsigned as unknown as Pass), 'utf8'),
    privateKey,
  ).toString('base64url');
  return passSchema.parse({ ...unsigned, signature });
}

class StandInVerifier implements SessionVerifier {
  private readonly sessions = new Map<string, SessionClaims>();

  register(token: string, claims: SessionClaims): void {
    this.sessions.set(token, claims);
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.sessions.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function claimsFor(ownerId: string, companyId: string, role: 'owner' | 'member'): SessionClaims {
  return { company_id: companyId, owner_id: ownerId, role, expires_at: LATER, app_on: true };
}

function publishRequest(patch: Record<string, unknown> = {}) {
  return {
    kind: 'publish',
    action: 'page.publish',
    object: { kind: 'page', id: 'run_demo_1:solo:A', revision: 3 },
    plan: 'Publish the page for solo owners, both versions, with an even split.',
    audience: 'Solo owners who clicked the ad',
    amount: null,
    expires_at: '2026-12-23T14:30:00Z',
    undo: 'The page goes back to a draft and the live page is restored.',
    ...patch,
  };
}

function planRequest(patch: Record<string, unknown> = {}) {
  return {
    kind: 'plan_build',
    action: 'campaign.build',
    object: { kind: 'campaign', id: RUN },
    plan: 'Build the campaign for solo owners.',
    audience: 'Solo owners',
    amount: null,
    expires_at: '2026-12-23T14:30:00Z',
    undo: 'No page has gone live; the draft stays as it is.',
    ...patch,
  };
}

function storedPages(): StoredPublishPage[] {
  return [
    {
      page_id: 'run_demo_1:solo',
      page_name: 'Solo owners page',
      address: 'https://www.example.com/solo',
      split: 'Even split, 50 percent each',
      versions: [
        {
          version: 'A',
          version_name: 'Version A',
          look: 'passed',
          look_lines: [],
          narrow_picture_ref: 'media_page_a_phone',
          wide_picture_ref: 'media_page_a_desktop',
          measured_checks: [
            { check_name: 'Page checks', passed: true, detail: null },
            { check_name: 'Contrast', passed: true, detail: null },
          ],
        },
        {
          version: 'B',
          version_name: 'Version B',
          look: 'round 2 of 3',
          look_lines: ['Second look passed after one repair.'],
          narrow_picture_ref: 'media_page_b_phone',
          wide_picture_ref: 'media_page_b_desktop',
          measured_checks: [{ check_name: 'Page checks', passed: true, detail: null }],
        },
      ],
    },
    {
      page_id: 'run_demo_1:main',
      page_name: 'Main page',
      address: 'https://www.example.com/class',
      split: null,
      versions: [
        {
          version: 'A',
          version_name: 'Version A',
          look: 'passed',
          look_lines: [],
          narrow_picture_ref: null,
          wide_picture_ref: null,
          measured_checks: [],
        },
      ],
    },
  ];
}

function makeWorld(options: { withStoredPages?: boolean } = {}) {
  const keyA = newKeyPair();
  const keyB = newKeyPair();
  const authStore = new MemoryAuthStore();
  authStore.addBox({ id: 'box_a', company_id: COMPANY_A, public_key: keyA.publicKeyPem, box_address: BOX_A, owner_user_id: OWNER_A });
  authStore.addBox({ id: 'box_b', company_id: COMPANY_B, public_key: keyB.publicKeyPem, box_address: BOX_B, owner_user_id: OWNER_B });
  authStore.addMembership(COMPANY_A, OWNER_A, 'owner');
  authStore.addMembership(COMPANY_A, MEMBER_A, 'member');
  authStore.addMembership(COMPANY_B, OWNER_B, 'owner');

  const verifier = new StandInVerifier();
  verifier.register('token_owner', claimsFor(OWNER_A, COMPANY_A, 'owner'));
  verifier.register('token_member', claimsFor(MEMBER_A, COMPANY_A, 'member'));
  verifier.register('token_owner_b', claimsFor(OWNER_B, COMPANY_B, 'owner'));
  verifier.register(
    'token_support',
    { company_id: COMPANY_A, owner_id: SUPPORT_A, role: 'support', expires_at: LATER, app_on: true } as unknown as SessionClaims,
  );

  const store = new MemoryApprovalsStore();
  const publishRecords = new MemoryPublishRecordSource();
  if (options.withStoredPages !== false) {
    publishRecords.seed(COMPANY_A, LOCATION, RUN, storedPages());
    publishRecords.seed(COMPANY_B, LOCATION, RUN, storedPages());
  }
  let nowMs = T0;
  const actionRuns: ApprovalRecord[] = [];
  const deps: ApprovalsDeps = {
    verifier,
    authStore,
    appAddress: APP,
    store,
    publishRecords,
    runApprovedAction: (approval) => {
      actionRuns.push(approval);
    },
    now: () => new Date(nowMs),
  };
  return {
    keyA,
    keyB,
    authStore,
    verifier,
    store,
    publishRecords,
    actionRuns,
    deps,
    handlers: makeApprovalsHandlers(() => deps),
    setNow(ms: number) {
      nowMs = ms;
    },
    nowMs: () => nowMs,
  };
}

function jsonRequest(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${APP}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function authHeaders(token: string): Record<string, string> {
  return { [SESSION_HEADER]: token };
}

async function readJson(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

async function askViaRoute(
  world: ReturnType<typeof makeWorld>,
  body: Record<string, unknown>,
  token = 'token_owner',
): Promise<{ res: Response; json: Record<string, any> }> {
  const res = await world.handlers.ask(
    jsonRequest(APPROVALS_ROUTE, { location_id: LOCATION, run_id: RUN, ...body }, authHeaders(token)),
  );
  return { res, json: await readJson(res) };
}

async function decideViaRoute(
  world: ReturnType<typeof makeWorld>,
  approvalId: string,
  body: Record<string, unknown>,
  token: string | null = 'token_owner',
): Promise<{ res: Response; json: Record<string, any> }> {
  const headers = token ? authHeaders(token) : {};
  const res = await world.handlers.decide(
    jsonRequest(approvalDecisionRoute(approvalId), { approval_id: approvalId, ...body }, headers),
    { params: Promise.resolve({ approvalId }) },
  );
  return { res, json: await readJson(res) };
}

// ---------------------------------------------------------------------------
// F107-A1 — one request makes one record and one row in "waiting on you".
// ---------------------------------------------------------------------------

test('F107-A1: one request makes one record and one waiting-on-you row; a repeat makes none', async () => {
  const world = makeWorld();
  const first = await askViaRoute(world, { approval_id: 'approval_demo_1', request: publishRequest() });
  assert.equal(first.res.status, 201);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.created, true);
  const record = approvalSchema.parse(first.json.approval);
  assert.equal(record.approval_id, 'approval_demo_1');
  assert.equal(record.status, 'pending');
  assert.equal(record.decided_by, null);
  assert.equal(record.decided_at, null);
  assert.equal(record.decided_in, null);
  assert.equal(record.company_id, COMPANY_A);
  assert.deepEqual(record.publish_detail, publishDetailSchema.parse({ pages: [storedPages()[0]] }));

  const listed = await world.handlers.list(new Request(`${APP}${APPROVALS_ROUTE}`, { headers: authHeaders('token_owner') }));
  assert.equal(listed.status, 200);
  const afterFirst = await readJson(listed);
  assert.equal(afterFirst.approvals.length, 1);
  assert.equal(afterFirst.waiting_on_you.length, 1);
  assert.equal(afterFirst.waiting_on_you[0].approval_id, 'approval_demo_1');
  assert.equal(afterFirst.waiting_on_you[0].status, 'pending');
  assert.deepEqual(afterFirst.waiting_on_you[0].request, publishRequest());

  // The same request again: same record, no second row in either list.
  const second = await askViaRoute(world, { approval_id: 'approval_demo_1', request: publishRequest() });
  assert.equal(second.res.status, 200);
  assert.equal(second.json.created, false);
  assert.deepEqual(second.json.approval, first.json.approval);
  let list = await readJson(
    await world.handlers.list(new Request(`${APP}${APPROVALS_ROUTE}`, { headers: authHeaders('token_owner') })),
  );
  assert.equal(list.approvals.length, 1);
  assert.equal(list.waiting_on_you.length, 1);

  // A request key names the same approval id: asking twice makes one record.
  const byKey1 = await askViaRoute(world, { request_key: 'plan-req-1', request: planRequest() });
  const byKey2 = await askViaRoute(world, { request_key: 'plan-req-1', request: planRequest() });
  assert.equal(byKey1.res.status, 201);
  assert.equal(byKey2.res.status, 200);
  assert.equal(byKey2.json.created, false);
  assert.equal(byKey2.json.approval.approval_id, byKey1.json.approval.approval_id);
  list = await readJson(
    await world.handlers.list(new Request(`${APP}${APPROVALS_ROUTE}`, { headers: authHeaders('token_owner') })),
  );
  assert.equal(list.approvals.length, 2);
  assert.equal(list.waiting_on_you.length, 2);

  // The same id with changed content is a conflict and writes nothing.
  const conflict = await askViaRoute(world, {
    approval_id: 'approval_demo_1',
    request: publishRequest({ plan: 'A different plan under the same approval id.' }),
  });
  assert.equal(conflict.res.status, 409);
  assert.equal(conflict.json.refusal, 'approval_conflict');
  list = await readJson(
    await world.handlers.list(new Request(`${APP}${APPROVALS_ROUTE}`, { headers: authHeaders('token_owner') })),
  );
  assert.equal(list.approvals.length, 2);
  assert.equal(list.waiting_on_you.length, 2);

  // A member may ask; support may not; the company never comes from the body.
  const memberAsk = await askViaRoute(world, { request_key: 'member-ask', request: planRequest() }, 'token_member');
  assert.equal(memberAsk.res.status, 201);
  const supportAsk = await askViaRoute(world, { request_key: 'support-ask', request: planRequest() }, 'token_support');
  assert.equal(supportAsk.res.status, 403);
  assert.equal(supportAsk.json.refusal, 'not_allowed');
  const bodyCompany = await askViaRoute(world, {
    approval_id: 'approval_other_company',
    company_id: COMPANY_B,
    request: planRequest(),
  });
  assert.equal(bodyCompany.res.status, 400);
  assert.equal(bodyCompany.json.refusal, 'bad_request');

  // A second company's list never sees company A's records.
  const listB = await readJson(
    await world.handlers.list(new Request(`${APP}${APPROVALS_ROUTE}`, { headers: authHeaders('token_owner_b') })),
  );
  assert.equal(listB.approvals.length, 0);
  assert.equal(listB.waiting_on_you.length, 0);
});

test('F107-A1: request rules refuse an expired or malformed ask and write nothing', async () => {
  const world = makeWorld();
  const expired = await askViaRoute(world, {
    approval_id: 'approval_expired_ask',
    request: publishRequest({ expires_at: '2026-12-23T11:59:59Z' }),
  });
  assert.equal(expired.res.status, 400);
  assert.equal(expired.json.refusal, 'approval_expired');
  const badAmount = await askViaRoute(world, {
    approval_id: 'approval_bad_amount',
    request: planRequest({ amount: { amount_minor: 500, currency: 'USD' } }),
  });
  assert.equal(badAmount.res.status, 400);
  assert.equal(badAmount.json.refusal, 'bad_request');
  assert.equal((await world.store.list(COMPANY_A)).length, 0);
  assert.equal((await world.store.listWaiting(COMPANY_A)).length, 0);
});

// ---------------------------------------------------------------------------
// F107-A2 — decided twice, from app and mirror, second gets first back and the
// approved action runs once.
// ---------------------------------------------------------------------------

test('F107-A2: app then mirror: second gets the first decision back and the action runs once', async () => {
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_demo_1', request: publishRequest() })).res.status, 201);

  // First decision: from the app, by the signed-in owner.
  const first = await decideViaRoute(world, 'approval_demo_1', { decision: 'approve', request_key: 'app-decision-1' });
  assert.equal(first.res.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.replayed, false);
  assert.equal(first.json.approval.status, 'approved');
  assert.deepEqual(first.json.approval.decided_by, { kind: 'owner', id: OWNER_A });
  assert.equal(first.json.approval.decided_at, NOW);
  assert.equal(first.json.approval.decided_in, 'app');
  assert.equal(world.actionRuns.length, 1);
  assert.equal(world.actionRuns[0].approval_id, 'approval_demo_1');
  assert.equal((await world.store.listWaiting(COMPANY_A)).length, 0, 'a decided approval leaves the waiting list');

  // Decided again from the app with another choice: first decision comes back.
  world.setNow(T0 + 20_000);
  const againApp = await decideViaRoute(world, 'approval_demo_1', { decision: 'decline', request_key: 'app-decision-2' });
  assert.equal(againApp.res.status, 200);
  assert.equal(againApp.json.replayed, true);
  assert.deepEqual(againApp.json.approval, first.json.approval);
  assert.equal(world.actionRuns.length, 1);

  // Decided from the mirror with a fresh pass for that owner: same first decision.
  world.setNow(T0 + 30_000);
  const pass = signPass({ owner_id: OWNER_A, pass_id: 'pass_mirror_1', issued_at: T0 + 30_000 }, world.keyA.privateKey);
  const mirror = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'decline', request_key: 'mirror-decision-1', pass },
    null,
  );
  assert.equal(mirror.res.status, 200);
  assert.equal(mirror.json.replayed, true);
  assert.deepEqual(mirror.json.approval, first.json.approval);
  assert.equal(mirror.json.approval.decided_in, 'app');
  assert.equal(world.actionRuns.length, 1, 'the approved action still ran once');
  assert.equal((await world.store.list(COMPANY_A))[0].status, 'approved');
  assert.equal(world.authStore.usedPasses.length, 1);

  // The same pass again is refused; a decision needs a fresh pass.
  const reused = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'approve', request_key: 'mirror-decision-1', pass },
    null,
  );
  assert.equal(reused.res.status, 409);
  assert.equal(reused.json.refusal, 'pass_used');
  assert.equal(world.actionRuns.length, 1);
});

test('F107-A2: mirror then app: the app gets the mirror decision back and the action runs once', async () => {
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_mirror_first', request: planRequest() })).res.status, 201);

  // Command Center signs its own hashed owner id; the decision names the app's owner.
  const pass = signPass({ owner_id: `owner_${'ab'.repeat(16)}`, pass_id: 'pass_mirror_2', issued_at: T0 }, world.keyA.privateKey);
  const mirror = await decideViaRoute(
    world,
    'approval_mirror_first',
    { decision: 'approve', request_key: 'mirror-key-2', pass },
    null,
  );
  assert.equal(mirror.res.status, 200);
  assert.equal(mirror.json.replayed, false);
  assert.equal(mirror.json.approval.status, 'approved');
  assert.equal(mirror.json.approval.decided_in, 'command_center');
  assert.deepEqual(mirror.json.approval.decided_by, { kind: 'owner', id: OWNER_A });
  assert.equal(world.actionRuns.length, 1);

  const app = await decideViaRoute(world, 'approval_mirror_first', { decision: 'decline', request_key: 'app-key-2' });
  assert.equal(app.res.status, 200);
  assert.equal(app.json.replayed, true);
  assert.deepEqual(app.json.approval, mirror.json.approval);
  assert.equal(world.actionRuns.length, 1);

  // A decline decision never runs the approved action, and replay stays a decline.
  assert.equal((await askViaRoute(world, { approval_id: 'approval_declined', request: planRequest() })).res.status, 201);
  const declinePass = signPass({ owner_id: OWNER_A, pass_id: 'pass_mirror_3', issued_at: T0 }, world.keyA.privateKey);
  const declined = await decideViaRoute(
    world,
    'approval_declined',
    { decision: 'decline', request_key: 'mirror-key-3', pass: declinePass },
    null,
  );
  assert.equal(declined.res.status, 200);
  assert.equal(declined.json.approval.status, 'changes_requested');
  assert.equal(declined.json.approval.decided_in, 'command_center');
  assert.equal(world.actionRuns.length, 1, 'a decline runs no action');
  const appAfterDecline = await decideViaRoute(world, 'approval_declined', { decision: 'approve' });
  assert.equal(appAfterDecline.res.status, 200);
  assert.equal(appAfterDecline.json.replayed, true);
  assert.equal(appAfterDecline.json.approval.status, 'changes_requested');
  assert.equal(world.actionRuns.length, 1);
});

test('F107-A2: two decisions at once have one winner, one replay and one action run', async () => {
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_race', request: planRequest() })).res.status, 201);
  const [a, b] = await Promise.all([
    decideApproval({
      store: world.store,
      companyId: COMPANY_A,
      approvalId: 'approval_race',
      decision: 'approved',
      actor: { kind: 'owner', id: OWNER_A },
      decidedIn: 'app',
      now: new Date(T0),
      runApprovedAction: world.deps.runApprovedAction,
    }),
    decideApproval({
      store: world.store,
      companyId: COMPANY_A,
      approvalId: 'approval_race',
      decision: 'approved',
      actor: { kind: 'owner', id: OWNER_A },
      decidedIn: 'command_center',
      now: new Date(T0),
      runApprovedAction: world.deps.runApprovedAction,
    }),
  ]);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  assert.equal(world.actionRuns.length, 1);
  const stored = await world.store.get(COMPANY_A, 'approval_race');
  assert.ok(stored);
  assert.equal(stored.status, 'approved');
});

// ---------------------------------------------------------------------------
// F107-A3 — member, support, the agent and the worker are each refused.
// ---------------------------------------------------------------------------

test('F107-A3: member, support, agent and worker are refused; only the owner decides', async () => {
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_demo_1', request: publishRequest() })).res.status, 201);

  const member = await decideViaRoute(world, 'approval_demo_1', { decision: 'approve' }, 'token_member');
  assert.equal(member.res.status, 403);
  assert.equal(member.json.refusal, 'owner_only');
  const support = await decideViaRoute(world, 'approval_demo_1', { decision: 'approve' }, 'token_support');
  assert.equal(support.res.status, 403);
  assert.equal(support.json.refusal, 'owner_only');
  const noSession = await decideViaRoute(world, 'approval_demo_1', { decision: 'approve' }, null);
  assert.equal(noSession.res.status, 401);
  assert.equal(noSession.json.refusal, 'no_session');

  for (const kind of ['member', 'support', 'agent', 'worker'] as const) {
    await assert.rejects(
      decideApproval({
        store: world.store,
        companyId: COMPANY_A,
        approvalId: 'approval_demo_1',
        decision: 'approved',
        actor: { kind, id: kind === 'member' ? MEMBER_A : `${kind}_demo` },
        decidedIn: 'app',
        now: new Date(T0),
        runApprovedAction: world.deps.runApprovedAction,
      }),
      (error: unknown) => error instanceof ApprovalsError && error.code === 'owner_only' && error.status === 403,
    );
  }
  assert.equal(world.actionRuns.length, 0);
  assert.equal((await world.store.get(COMPANY_A, 'approval_demo_1'))?.status, 'pending');
  assert.equal((await world.store.listWaiting(COMPANY_A)).length, 1);

  // A pass from a box paired to a member is not accepted for a decision.
  world.authStore.boxes[0].owner_user_id = MEMBER_A;
  const memberPass = signPass({ owner_id: MEMBER_A, pass_id: 'pass_member' }, world.keyA.privateKey);
  const memberMirror = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'approve', request_key: 'mirror-member', pass: memberPass },
    null,
  );
  assert.equal(memberMirror.res.status, 403);
  assert.equal(memberMirror.json.refusal, 'pass_owner_not_owner');
  assert.equal(world.authStore.usedPasses.length, 0, 'a refused member pass is not used');
  world.authStore.boxes[0].owner_user_id = OWNER_A;

  // Late, changed and wrong-box passes are refused; nothing is decided.
  const latePass = signPass({ owner_id: OWNER_A, pass_id: 'pass_late', issued_at: T0 - 61_000 }, world.keyA.privateKey);
  const late = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'approve', request_key: 'mirror-late', pass: latePass },
    null,
  );
  assert.equal(late.res.status, 401);
  assert.equal(late.json.refusal, 'pass_late');

  const goodPass = signPass({ owner_id: OWNER_A, pass_id: 'pass_changed', issued_at: T0 }, world.keyA.privateKey);
  const changedPass = { ...goodPass, owner_id: OWNER_B };
  const changed = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'approve', request_key: 'mirror-changed', pass: changedPass },
    null,
  );
  assert.equal(changed.res.status, 401);
  assert.equal(changed.json.refusal, 'pass_wrong_signature');

  const otherBoxPass = signPass(
    { owner_id: OWNER_A, pass_id: 'pass_other_box', box_id: 'box_a', issued_at: T0 },
    world.keyB.privateKey,
  );
  const otherBox = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'approve', request_key: 'mirror-other-box', pass: otherBoxPass },
    null,
  );
  assert.equal(otherBox.res.status, 401);
  assert.equal(otherBox.json.refusal, 'pass_signed_by_another_box');

  // A good pass for another company cannot decide company A's approval.
  const passB = signPass(
    { company_id: COMPANY_B, owner_id: OWNER_B, box_id: 'box_b', pass_id: 'pass_company_b', issued_at: T0 },
    world.keyB.privateKey,
  );
  const crossCompany = await decideViaRoute(
    world,
    'approval_demo_1',
    { decision: 'approve', request_key: 'mirror-b', pass: passB },
    null,
  );
  assert.equal(crossCompany.res.status, 404);
  assert.equal(crossCompany.json.refusal, 'not_found');

  assert.equal((await world.store.get(COMPANY_A, 'approval_demo_1'))?.status, 'pending');
  assert.equal(world.actionRuns.length, 0);
});

test('F107-A3: the database wall keeps decisions owner-only and the worker cannot decide', () => {
  const sql = readFileSync(join(repoRoot, 'supabase/migrations/0002_walls.sql'), 'utf8');
  assert.match(sql, /create policy approvals_owner_decide on public\.approvals for update to authenticated using \(company_id = public\.app_company_id\(\) and public\.app_role\(\) = 'owner'\)/);
  assert.match(sql, /create policy approvals_worker_ask on public\.approvals for insert to worker with check \(company_id = public\.worker_company_id\(\) and status = 'pending' and decided_by is null and decided_at is null and decided_in is null\)/);
  assert.match(sql, /create policy approvals_worker_read on public\.approvals for select to worker/);
  assert.match(sql, /grant select, insert on public\.approvals to worker;/);
  assert.match(sql, /grant select, insert, update on public\.approvals to authenticated;/);
  const workerUpdatePolicy = /create policy approvals_worker_update/;
  assert.equal(workerUpdatePolicy.test(sql), false, 'the worker has no decision policy');
  const workerUpdateGrant = /grant [^;]*update[^;]* on public\.approvals to worker/;
  assert.equal(workerUpdateGrant.test(sql), false, 'the worker has no update grant');
  const ownerOnly = /approvals_owner_decide[^;]*public\.app_role\(\) = 'owner'/s;
  assert.ok(ownerOnly.test(sql), 'only the owner role writes a decision');
});

test('F107-A3: no route under /api/v1 decides an approval', () => {
  const v1Files = [
    join(repoRoot, 'apps/web/src/app/api/v1/doors/route.ts'),
    join(repoRoot, 'apps/web/src/app/api/v1/open/route.ts'),
  ];
  for (const file of v1Files) {
    const source = readFileSync(file, 'utf8');
    assert.equal(source.includes('approvals/'), false, `${file} has no approval decision call`);
  }
});

// ---------------------------------------------------------------------------
// F107-A4 — an approval shows exactly what goes live and where, from stored
// records.
// ---------------------------------------------------------------------------

test('F107-A4: publish detail and the shown words come from stored records, never the request', async () => {
  const world = makeWorld();
  const stored = storedPages();
  const created = await askViaRoute(world, { approval_id: 'approval_publish', request: publishRequest() });
  assert.equal(created.res.status, 201);
  const record = approvalSchema.parse(created.json.approval);
  assert.deepEqual(record.publish_detail, {
    pages: [stored[0]],
  });

  // The record itself is stored; the one view reads only that record.
  const one = await world.handlers.getOne(
    new Request(`${APP}${approvalRoute('approval_publish')}`, { headers: authHeaders('token_owner') }),
    { params: Promise.resolve({ approvalId: 'approval_publish' }) },
  );
  assert.equal(one.status, 200);
  const answer = await readJson(one);
  assert.deepEqual(answer.approval, record);
  assert.deepEqual(answer.display.pages, [stored[0]]);
  assert.equal(answer.display.target, 'page run_demo_1:solo:A, revision 3');
  assert.ok(
    answer.display.goes_live.includes(
      'Goes live: Solo owners page (run_demo_1:solo) at https://www.example.com/solo. Split: Even split, 50 percent each.',
    ),
  );
  assert.ok(answer.display.goes_live.includes('Version B (Version B): Look: round 2 of 3 - Second look passed after one repair.'));
  assert.ok(answer.display.goes_live.includes('Pictures: phone media_page_b_phone, desktop media_page_b_desktop.'));
  assert.ok(answer.display.goes_live.includes('Check Contrast: Passed.'));
  assert.equal(answer.display.lines.some((line: string) => line.includes('Goes live: Solo owners page')), true);

  // The approval card shows the stored values, not values from the request.
  const html = renderToStaticMarkup(
    createElement(ApprovalCardView, {
      approval: record,
      viewer: { id: OWNER_A, role: 'owner' },
    }),
  );
  assert.match(html, /Solo owners page/);
  assert.match(html, /https:\/\/www\.example\.com\/solo/);
  assert.match(html, /Even split, 50 percent each/);
  assert.match(html, /Version B: Version B/);
  assert.match(html, /round 2 of 3/);
  assert.match(html, /Second look passed after one repair\./);
  assert.match(html, /data-picture-ref="media_page_b_phone"/);
  assert.match(html, /data-picture-ref="media_page_b_desktop"/);
  assert.match(html, /Check Contrast: Passed|Contrast/);

  // A caller cannot supply publish_detail; only stored records make it.
  const supplied = await askViaRoute(world, {
    approval_id: 'approval_claimed_detail',
    request: publishRequest(),
    publish_detail: { pages: stored },
  });
  assert.equal(supplied.res.status, 400);
  assert.equal(supplied.json.refusal, 'bad_request');

  // Missing or malformed stored records refuse the publish ask and write nothing.
  const world2 = makeWorld({ withStoredPages: false });
  const missing = await askViaRoute(world2, { approval_id: 'approval_missing_records', request: publishRequest() });
  assert.equal(missing.res.status, 409);
  assert.equal(missing.json.refusal, 'publish_records_missing');
  world2.publishRecords.seed(COMPANY_A, LOCATION, RUN, [
    { ...stored[0], address: 'not-an-address' } as unknown as StoredPublishPage,
  ]);
  const bad = await askViaRoute(world2, { approval_id: 'approval_bad_records', request: publishRequest() });
  assert.equal(bad.res.status, 409);
  assert.equal(bad.json.refusal, 'publish_records_missing');
  assert.equal((await world2.store.list(COMPANY_A)).length, 0);
  assert.equal((await world2.store.listWaiting(COMPANY_A)).length, 0);

  // A non-publish approval carries no publish detail and shows none.
  const plan = await askViaRoute(world, { approval_id: 'approval_plan', request: planRequest() });
  assert.equal(plan.res.status, 201);
  assert.equal(plan.json.approval.publish_detail, null);
  const planDisplay = approvalDisplay(plan.json.approval);
  assert.deepEqual(planDisplay.pages, []);
  assert.deepEqual(planDisplay.goes_live, []);
});

test('F107-A4: buildPublishDetail refuses records for another page and copies stored fields unchanged', () => {
  const stored = storedPages();
  const detail = buildPublishDetail(stored, { kind: 'campaign', id: RUN });
  assert.deepEqual(detail, { pages: stored });
  const onePage = buildPublishDetail(stored, { kind: 'page', id: 'run_demo_1:solo:B' });
  assert.deepEqual(onePage, { pages: [stored[0]] });
  assert.throws(
    () => buildPublishDetail(stored, { kind: 'page', id: 'run_demo_1:missing:A' }),
    (error: unknown) => error instanceof ApprovalsError && error.code === 'publish_records_missing',
  );
  assert.throws(
    () => buildPublishDetail([], { kind: 'campaign', id: RUN }),
    (error: unknown) => error instanceof ApprovalsError && error.code === 'publish_records_missing',
  );
});

// ---------------------------------------------------------------------------
// The production store adapter: approvals table and approval_queue view
// ---------------------------------------------------------------------------

test('approvals store: Supabase adapter is scoped to the company, waits on approval_queue and decides only pending rows', async () => {
  const rows: Record<string, any>[] = [];
  const calls: Array<{ table: string; op: string; filters: Array<[string, unknown]>; payload: any }> = [];
  const client = {
    from(table: string) {
      const state = { table, op: 'select', filters: [] as Array<[string, unknown]>, payload: null as any };
      const api: any = {
        select() {
          return api;
        },
        insert(payload: any) {
          state.op = 'insert';
          state.payload = payload;
          return api;
        },
        update(payload: any) {
          state.op = 'update';
          state.payload = payload;
          return api;
        },
        eq(col: string, val: unknown) {
          state.filters.push([col, val]);
          return api;
        },
        order() {
          return api;
        },
        async maybeSingle() {
          return run('maybeSingle');
        },
        async single() {
          return run('single');
        },
        then(resolve: (value: any) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(run('list')).then(resolve, reject);
        },
      };
      function matches(row: Record<string, any>): boolean {
        return state.filters.every(([col, val]) => row[col] === val);
      }
      function run(mode: string) {
        calls.push({ table: state.table, op: state.op, filters: [...state.filters], payload: state.payload });
        if (state.table === 'approval_queue') {
          const waiting = rows
            .filter((row) => row.status === 'pending' && matches({ ...row, created_at: '2026-12-23T12:00:00.123Z' }))
            .map((row) => ({
              id: `row_${row.approval_id}`,
              company_id: row.company_id,
              approval_id: row.approval_id,
              location_id: row.location_id,
              run_id: row.run_id,
              request: row.request,
              status: row.status,
              created_at: '2026-12-23T12:00:00.123+00:00',
            }));
          return { data: waiting, error: null };
        }
        if (state.op === 'insert') {
          if (rows.some((row) => row.company_id === state.payload.company_id && row.approval_id === state.payload.approval_id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          const stored = { ...state.payload, created_at: '2026-12-23T12:00:00.123+00:00' };
          rows.push(stored);
          return mode === 'single' ? { data: { ...stored }, error: null } : { data: [stored], error: null };
        }
        if (state.op === 'update') {
          const found = rows.find((row) => matches(row));
          if (!found) return { data: null, error: null };
          Object.assign(found, state.payload);
          return { data: { ...found }, error: null };
        }
        const found = rows.filter((row) => matches(row)).map((row) => ({ ...row, created_at: row.created_at ?? '2026-12-23T12:00:00.123+00:00' }));
        if (mode === 'maybeSingle') return { data: found[0] ?? null, error: null };
        return { data: found, error: null };
      }
      return api;
    },
  } as unknown as SupabaseClient;

  const store = new SupabaseApprovalsStore(client);
  const record: ApprovalRecord = approvalSchema.parse({
    approval_id: 'approval_db_1',
    company_id: COMPANY_A,
    location_id: LOCATION,
    run_id: RUN,
    request: planRequest(),
    status: 'pending',
    decided_by: null,
    decided_at: null,
    decided_in: null,
    publish_detail: null,
  });
  const first = await store.insert(record);
  assert.equal(first.created, true);
  const replay = await store.insert(record);
  assert.equal(replay.created, false);
  assert.deepEqual(replay.record, record);

  const waiting = await store.listWaiting(COMPANY_A);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].approval_id, 'approval_db_1');
  assert.equal(waiting[0].created_at, '2026-12-23T12:00:00Z', 'stored times are normalized to contract seconds');
  assert.equal((await store.listWaiting(COMPANY_B)).length, 0);
  assert.equal((await store.get(COMPANY_B, 'approval_db_1')), null);

  // The update is filtered to pending and the company; a second decision reads the first.
  const decided = await store.decide(COMPANY_A, 'approval_db_1', 'approved', { kind: 'owner', id: OWNER_A }, NOW, 'app');
  assert.equal(decided.updated?.status, 'approved');
  const updateCall = calls.filter((call) => call.op === 'update').at(-1);
  assert.deepEqual(updateCall?.filters, [
    ['company_id', COMPANY_A],
    ['approval_id', 'approval_db_1'],
    ['status', 'pending'],
  ]);
  const second = await store.decide(COMPANY_A, 'approval_db_1', 'changes_requested', { kind: 'owner', id: OWNER_A }, LATER, 'app');
  assert.equal(second.updated, null);
  assert.equal(second.existing?.status, 'approved');
  assert.equal(second.existing?.decided_at, NOW);
  assert.equal((await store.listWaiting(COMPANY_A)).length, 0);
});

// ---------------------------------------------------------------------------
// Builder and contract checks
// ---------------------------------------------------------------------------

test('builder checks: owned files exist, are scoped to the company, and hold no operator path', async () => {
  const paths = [
    join(repoRoot, 'apps/web/src/lib/approvals.ts'),
    join(repoRoot, 'apps/web/src/app/api/approvals/route.ts'),
    join(repoRoot, 'apps/web/src/app/api/approvals/[approvalId]/route.ts'),
    join(repoRoot, 'apps/web/src/app/api/approvals/[approvalId]/decision/route.ts'),
  ];
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  for (const file of paths) {
    const source = readFileSync(file, 'utf8');
    assert.equal(source.includes(volumeRoot), false, `${file} has no volume path`);
    assert.equal(source.includes(homeRoot), false, `${file} has no home path`);
  }
  assert.equal(approvalRoute('approval_demo_1'), '/api/approvals/approval_demo_1');
  assert.equal(approvalDecisionRoute('approval_demo_1'), '/api/approvals/approval_demo_1/decision');
  assert.equal(
    approvalDecisionRoute('approval_demo_1'),
    '/api/approvals/approval_demo_1/decision',
    'the mirror decision path Command Center calls is unchanged',
  );

  // Asking directly through the library also matches the route rules.
  const world = makeWorld();
  const direct = await askApproval(
    { approval_id: 'approval_lib_1', location_id: LOCATION, run_id: RUN, request: planRequest() as ApprovalRequest },
    { companyId: COMPANY_A, store: world.store, publishRecords: world.publishRecords, now: new Date(T0) },
  );
  assert.equal(direct.created, true);
  assert.equal(direct.approval.company_id, COMPANY_A);
});
