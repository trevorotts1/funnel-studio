// F107 — approvals: the records and one decision. node:test + node:assert only.
// Every store and pass is a stand-in; no test reaches a live service, database
// or browser, and no test reads a credential.

import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ApprovalCardView } from '../../src/components/cards/ApprovalCard';
import { ThreadPanel } from '../../src/components/thread/ThreadPanel';
import { emptyThreadView, normalizeThreadEvent, type ThreadEvent, type ThreadView } from '../../src/components/thread/view';
import {
  approvalDecisionPath,
  decideApprovalThroughRoute,
  loadThreadApprovals,
  loadThreadViewer,
} from '../../src/components/approvals/ThreadApprovals';
import { SESSION_HEADER, type SessionClaims } from '../../src/lib/auth/session';
import { passSigningText } from '../../src/lib/auth/pass';
import { passSchema, type Pass } from '../../src/lib/auth/schema';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import { approvalSchema, publishDetailSchema } from '../../src/lib/contract/cloud';
import {
  APPROVALS_ROUTE,
  ApprovalsError,
  EngineApprovalEventWriter,
  MemoryApprovalsStore,
  MemoryPublishRecordSource,
  SupabaseApprovalsStore,
  SupabaseApprovalTurnStates,
  SupabasePublishRecordSource,
  approvalActionRequestKey,
  approvalDecisionRoute,
  approvalDisplay,
  approvalRoute,
  askApproval,
  buildPublishDetail,
  connectApprovalActionRunner,
  connectApprovalEventWriter,
  connectPublishRecordSource,
  createApprovalsDeps,
  decideApproval,
  decidedTurnState,
  makeApprovalActionRunner,
  makeApprovalsHandlers,
  publishPagesFromStoredRecords,
  type ApprovalEventWriter,
  type ApprovalRecord,
  type ApprovalRequest,
  type ApprovalsDeps,
  type StoredPublishPage,
} from '../../src/lib/approvals';
import { createInMemoryJobStore, createJob, keeperRun, SupabaseJobStore } from '../../src/lib/jobs';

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
      // Like the real runner: asked again for the same approval, it does nothing more.
      if (actionRuns.some((ran) => ran.approval_id === approval.approval_id)) return;
      if (approval.status === 'approved') actionRuns.push(approval);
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
  assert.equal(planDisplay.lines.some((line) => line.startsWith('Follow-up:')), false);
  const followUp = await askViaRoute(world, {
    approval_id: 'approval_follow_up',
    request: planRequest({ action: 'follow_up.draft', plan_answers: { publish: 'DRAFT', reentry: 'ONCE' } }),
  });
  assert.equal(followUp.res.status, 201);
  assert.ok(
    approvalDisplay(followUp.json.approval).lines.includes(
      'Follow-up: only drafted, not switched on; one person can go through it once only.',
    ),
  );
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

test('approvals store: a yes to a page waits until the company has a model that can write it', async () => {
  const kept: any = {
    ...approvalSchema.parse({
      approval_id: 'approval_page', company_id: COMPANY_A, location_id: LOCATION, run_id: RUN, request: { ...planRequest(), action: 'page.build' },
      status: 'pending', decided_by: null, decided_at: null, decided_in: null, publish_detail: null,
    }),
  };
  let chosen: { model: string | null } | null = null;
  const client = {
    from: (table: string) => {
      let patch: Record<string, unknown> | null = null;
      const query: any = { select: () => query, limit: () => query, update: (values: Record<string, unknown>) => ((patch = values), query) };
      query.eq = () => query;
      query.maybeSingle = async () => {
        if (table === 'model_connections') return { data: chosen, error: null };
        if (patch && kept.status !== 'pending') return { data: null, error: null };
        return { data: { ...Object.assign(kept, patch ?? {}) }, error: null };
      };
      return query;
    },
  } as unknown as SupabaseClient;
  const store = new SupabaseApprovalsStore(client);
  const decide = (status: 'approved' | 'changes_requested') => store.decide(COMPANY_A, 'approval_page', status, { kind: 'owner', id: OWNER_A }, NOW, 'app');
  for (const [model, line] of [[null, /^No AI model is chosen yet/], [{ model: null }, /names no model/]] as const) {
    chosen = model;
    await assert.rejects(decide('approved'), (error: unknown) => error instanceof ApprovalsError && error.code === 'no_model' && line.test(error.message));
    assert.equal(kept.status, 'pending', 'the request stays open');
  }
  chosen = { model: 'walk-model' };
  assert.equal((await decide('approved')).updated?.status, 'approved');
  chosen = null;
  assert.equal((await decide('approved')).existing?.status, 'approved', 'a yes already given is read back as it was');
});

// ---------------------------------------------------------------------------
// Joins — FA-1 in-app decide mount, FA-2 stored publish source, FA-3 durable
// action runner, FA-4 approval events (FS half)
// ---------------------------------------------------------------------------

function storedEnvelope(
  kind: string,
  recordId: string,
  revision: number,
  body: Record<string, unknown>,
  options: { clientId?: string; locationId?: string; runId?: string } = {},
): Record<string, unknown> {
  const clientId = options.clientId ?? COMPANY_A;
  const locationId = options.locationId ?? LOCATION;
  const runId = options.runId ?? RUN;
  return {
    client_id: clientId,
    kind,
    record_id: recordId,
    revision,
    seq: revision,
    run_id: runId,
    text: JSON.stringify({
      schema_version: '1.0',
      client_id: clientId,
      workspace_id: 'workspace_demo',
      location_id: locationId,
      run_id: runId,
      kind,
      record_id: recordId,
      revision,
      body,
    }),
  };
}

function publicationRows(): Array<Record<string, unknown>> {
  const campaign = {
    schema_version: '1.0',
    client_id: COMPANY_A,
    workspace_id: 'workspace_demo',
    location_id: LOCATION,
    run_id: RUN,
    revision: 1,
    offer_revision: 1,
    build_state: 'draft',
    provider_delivery_state: 'absent',
    experiment_state: 'none',
    working_mode: 'do_it_for_me',
  };
  return [
    {
      client_id: COMPANY_A,
      kind: 'campaign',
      record_id: RUN,
      revision: 1,
      seq: 1,
      run_id: RUN,
      text: JSON.stringify(campaign),
    },
    storedEnvelope('page_revision', `${RUN}:solo:A`, 3, {
      page_key: 'solo',
      version: 'A',
      pictures: [
        { view: 'phone', media_id: 'media_page_a_phone' },
        { view: 'desktop', file: 'media_page_a_desktop' },
      ],
      look_receipt: { status: 'passed', round: 1, failing_lines: [], automatic_fails: [] },
      measured_checks: [{ check_name: 'Page checks', passed: true, detail: null }],
      needs_look: false,
    }),
    storedEnvelope('page_revision', `${RUN}:solo:B`, 4, {
      page_key: 'solo',
      version: 'B',
      pictures: [
        { view: 'phone', file: 'media_page_b_phone' },
        { view: 'desktop', file: 'media_page_b_desktop' },
      ],
      look_receipt: {
        status: 'passed',
        round: 2,
        failing_lines: ['Second look passed after one repair.'],
        automatic_fails: [],
      },
      measured_checks: [{ check_name: 'Page checks', passed: true, detail: null }],
      needs_look: false,
    }),
    storedEnvelope('skill06_current', `${RUN}:solo:A`, 3, {
      page_key: 'solo',
      version: 'A',
      page_revision: 3,
      funnel_id: 'funnel_1',
      funnel_name: 'Solo owners page',
      page_id: 'page_a',
      preview_address: 'https://app.example.com/preview/page_a',
      pictures: [],
      look_passed: true,
      seo: { title: 'Solo page' },
    }),
    storedEnvelope('skill06_current', `${RUN}:solo:B`, 4, {
      page_key: 'solo',
      version: 'B',
      page_revision: 4,
      funnel_id: 'funnel_1',
      funnel_name: 'Solo owners page',
      page_id: 'page_b',
      preview_address: 'https://app.example.com/preview/page_b',
      pictures: [],
      look_passed: true,
      seo: { title: 'Solo page' },
    }),
    destinationRow('https://www.example.com/solo'),
  ];
}

// Where the page lives, as the engine keeps it (ufa/core/contracts/schemas/destination.json): a record with no body.
function destinationRow(address: string | null, revision = 1, id = 'destination-1', locationId = LOCATION): Record<string, unknown> {
  const text = {
    schema_version: '1.0', client_id: COMPANY_A, workspace_id: 'workspace_demo', location_id: locationId, run_id: RUN,
    destination_id: id, revision, default_page_key: 'solo',
    pages: [
      { page_key: 'solo', address, rules: {}, state: 'draft', versions: [{ version: 'A', revision: 3, page_id: 'page_a' }] },
      { page_key: 'other', address: 'https://www.example.com/other', rules: {}, state: 'draft', versions: [] },
    ],
  };
  return { ...storedEnvelope('destination', id, revision, {}), text: JSON.stringify(text) };
}

// The split of one page, in the shapes the engine writes: ufa/core/contracts/schemas/experiment.json (a record
// with no body) and the split_run and split_finish bodies of ufa/experiments/native_split/split.py.
function experimentRow(state: string, revision: number, pageKey = 'solo'): Record<string, unknown> {
  const row = storedEnvelope('experiment', 'experiment-1', revision, {});
  const text = {
    schema_version: '1.0', client_id: COMPANY_A, workspace_id: 'workspace_demo', location_id: LOCATION, run_id: RUN,
    experiment_id: 'experiment-1', revision, state, route: { destination_id: 'destination-1', page_key: pageKey },
    baseline: { version: 'A', revision: 1 }, challenger: { version: 'B', revision: 1 },
  };
  return { ...row, text: JSON.stringify(text) };
}

const SPLIT_RUN_ROW = storedEnvelope('split_run', `${RUN}:experiment-1`, 1, {
  experiment_id: 'experiment-1', page_key: 'solo', page_ids: { A: 'page_a', B: 'page_b' },
  allocation: 'even', control_traffic: 50, variant_traffic: 50, started_at: NOW, source: 'convert_and_flow',
});
const SPLIT_FINISH_ROW = storedEnvelope('split_finish', `${RUN}:experiment-1`, 1, {
  experiment_id: 'experiment-1', kept: 'A', stopped: true, stopped_at: NOW, page_id: 'page_a',
});

function expectedPublicationPage(): StoredPublishPage {
  return {
    page_id: `${RUN}:solo`,
    page_name: 'Solo owners page',
    address: 'https://www.example.com/solo',
    split: null,
    versions: [
      {
        version: 'A',
        version_name: 'Version A',
        look: 'passed',
        look_lines: [],
        narrow_picture_ref: 'media_page_a_phone',
        wide_picture_ref: 'media_page_a_desktop',
        measured_checks: [{ check_name: 'Page checks', passed: true, detail: null }],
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
  };
}

type FakeRow = Record<string, any>;

function makeFakeSupabase(seed: Record<string, FakeRow[]>) {
  const tables = new Map<string, FakeRow[]>();
  for (const [name, rows] of Object.entries(seed)) tables.set(name, rows.map((row) => ({ ...row })));
  let idCounter = 0;

  function rowsFor(name: string): FakeRow[] {
    if (name === 'approval_queue') {
      return (tables.get('approvals') ?? [])
        .filter((row) => row.status === 'pending')
        .map((row) => ({
          id: `queue_${row.approval_id}`,
          company_id: row.company_id,
          approval_id: row.approval_id,
          location_id: row.location_id,
          run_id: row.run_id,
          request: row.request,
          status: row.status,
          created_at: row.created_at ?? '2026-12-23T12:00:00.000Z',
        }));
    }
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  }

  function builder(name: string) {
    const state = {
      op: 'select',
      filters: [] as Array<[string, unknown]>,
      orders: [] as Array<{ col: string; ascending: boolean }>,
      limit: null as number | null,
      payload: null as FakeRow | FakeRow[] | null,
    };
    const api: any = {
      select() {
        return api;
      },
      insert(payload: FakeRow | FakeRow[]) {
        state.op = 'insert';
        state.payload = payload;
        return api;
      },
      update(payload: FakeRow) {
        state.op = 'update';
        state.payload = payload;
        return api;
      },
      eq(col: string, value: unknown) {
        state.filters.push([col, value]);
        return api;
      },
      in(col: string, values: unknown[]) {
        state.filters.push([col, { $in: values }]);
        return api;
      },
      like(col: string, pattern: string) {
        state.filters.push([col, { $like: pattern }]);
        return api;
      },
      order(col: string, options?: { ascending?: boolean }) {
        state.orders.push({ col, ascending: options?.ascending ?? true });
        return api;
      },
      limit(count: number) {
        state.limit = count;
        return api;
      },
      async single() {
        return run('single');
      },
      async maybeSingle() {
        return run('maybeSingle');
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve(run('list')).then(resolve, reject);
      },
    };

    // Also answers PostgREST's JSON paths, such as state->outcome->>approval_id.
    function valueAt(row: FakeRow, col: string): unknown {
      return col.split(/->>?/).reduce<any>((value, key) => value?.[key], row);
    }

    function matches(row: FakeRow): boolean {
      return state.filters.every(([col, value]) => {
        if (value && typeof value === 'object' && '$in' in (value as Record<string, unknown>)) {
          return ((value as { $in: unknown[] }).$in).includes(valueAt(row, col));
        }
        if (value && typeof value === 'object' && '$like' in (value as Record<string, unknown>)) {
          // Only the form the reader sends: the text between two % signs must be in the column.
          return String(valueAt(row, col)).includes((value as { $like: string }).$like.replace(/^%|%$/g, ''));
        }
        return valueAt(row, col) === value;
      });
    }

    function run(mode: 'single' | 'maybeSingle' | 'list'): { data: any; error: any } {
      const current = rowsFor(name);
      if (state.op === 'insert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted: FakeRow[] = [];
        for (const item of items) {
          const row: FakeRow = { ...(item as FakeRow) };
          if (name === 'approvals') {
            row.created_at = row.created_at ?? '2026-12-23T12:00:00.000Z';
            if (current.some((r) => r.company_id === row.company_id && r.approval_id === row.approval_id)) {
              return { data: null, error: { code: '23505', message: 'duplicate key' } };
            }
          }
          if (name === 'jobs') {
            idCounter += 1;
            row.id = `job_fake_${idCounter}`;
            row.sort_seq = idCounter;
            if (current.some((r) => r.company_id === row.company_id && r.request_key === row.request_key)) {
              return { data: null, error: { code: '23505', message: 'duplicate key' } };
            }
          }
          if (name === 'events' && current.some((r) => r.client_id === row.client_id && r.event_id === row.event_id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          current.push(row);
          inserted.push({ ...row });
        }
        if (mode === 'single') {
          return inserted.length > 0
            ? { data: inserted[0], error: null }
            : { data: null, error: { message: 'no row' } };
        }
        if (mode === 'maybeSingle') return { data: inserted[0] ?? null, error: null };
        return { data: inserted, error: null };
      }
      if (state.op === 'update') {
        const found = current.filter(matches);
        for (const row of found) Object.assign(row, state.payload);
        if (mode === 'single' || mode === 'maybeSingle') {
          return { data: found[0] ? { ...found[0] } : null, error: null };
        }
        return { data: found.map((row) => ({ ...row })), error: null };
      }
      let found = current.filter(matches).map((row) => ({ ...row }));
      for (const order of [...state.orders].reverse()) {
        found.sort((left, right) => {
          const a = left[order.col];
          const b = right[order.col];
          if (a === b) return 0;
          const cmp = a > b ? 1 : -1;
          return order.ascending ? cmp : -cmp;
        });
      }
      if (state.limit !== null) found = found.slice(0, state.limit);
      if (mode === 'single') {
        return found.length > 0 ? { data: found[0], error: null } : { data: null, error: { message: 'no row' } };
      }
      if (mode === 'maybeSingle') return { data: found[0] ?? null, error: null };
      return { data: found, error: null };
    }

    return api;
  }

  // Engine tables (events, records, commands) are in schema ufa; the app's own tables stay in public.
  const from = (engine: boolean) => (name: string) => {
    assert.equal(engine, ['events', 'records', 'commands'].includes(name), `${name} is read in its own schema`);
    return builder(name);
  };
  const schema = (name: string) => {
    assert.equal(name, 'ufa');
    return { from: from(true) };
  };
  return { client: { from: from(false), schema }, tables };
}

test('FA-1: the approval card is mounted in the thread UI, and a decision goes through the real decision route', async () => {
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_fa1', request: publishRequest() })).res.status, 201);
  const pending = await world.store.get(COMPANY_A, 'approval_fa1');
  assert.ok(pending);

  // A stored approval event reaches the conversation as an approval card.
  const rawEvent = {
    event_id: 'approval:evt_fa1',
    occurred_at: NOW,
    event_type: 'approval',
    run_id: RUN,
    body: { approval: pending },
    origin: { door: 'app' },
    chat_id: 'chat_fa1',
    turn_id: 'turn_fa1',
  };
  const normalized = normalizeThreadEvent(rawEvent, 'chat_fa1');
  assert.ok(normalized);
  assert.equal(normalized.kind, 'card');
  assert.equal(normalized.card_kind, 'approval');
  assert.deepEqual(normalized.card, pending);

  const chat = {
    chat_id: 'chat_fa1',
    company_id: COMPANY_A,
    title: 'Checkout chat',
    state: 'waiting' as const,
    last_activity_at: NOW,
    hidden: false,
    campaign_run_ids: [RUN],
    created_at: NOW,
  };
  const view: ThreadView = { ...emptyThreadView(), chat, turns: [], events: [normalized as ThreadEvent] };
  const ownerHtml = renderToStaticMarkup(
    createElement(ThreadPanel, {
      view,
      approval_viewer: { id: OWNER_A, role: 'owner' },
      approvals: [],
    }),
  );
  assert.ok(ownerHtml.includes('data-thread-approvals="true"'));
  assert.ok(ownerHtml.includes('data-approval-id="approval_fa1"'));
  assert.ok(ownerHtml.includes('data-approval-status="pending"'));
  assert.ok(ownerHtml.includes('data-approval-actions="true"'), 'the real thread mount renders the owner decide buttons');
  assert.ok(ownerHtml.includes('>Approve<'));
  assert.ok(ownerHtml.includes('>Request changes<'));
  const memberHtml = renderToStaticMarkup(
    createElement(ThreadPanel, {
      view,
      approval_viewer: { id: MEMBER_A, role: 'member' },
      approvals: [],
    }),
  );
  assert.equal(memberHtml.includes('>Approve<'), false, 'a member sees no decide buttons');

  // The waiting list holds the whole company's asks: the chat shows only those of its own campaign.
  const waitingElsewhere = { ...pending, approval_id: 'approval_other', run_id: 'run_other' };
  const ownWaiting = { ...pending, approval_id: 'approval_own' };
  const mixedHtml = renderToStaticMarkup(
    createElement(ThreadPanel, {
      view: { ...view, events: [] },
      approval_viewer: { id: OWNER_A, role: 'owner' },
      approvals: [waitingElsewhere, ownWaiting],
    }),
  );
  assert.ok(mixedHtml.includes('data-approval-id="approval_own"'));
  assert.equal(mixedHtml.includes('approval_other'), false, "another campaign's card stays out of this chat");

  // The thread's waiting list comes from the real approvals list route.
  const listFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), APP);
    assert.equal(url.pathname, APPROVALS_ROUTE);
    const headers = new Headers(init?.headers);
    headers.set(SESSION_HEADER, 'token_owner');
    return world.handlers.list(new Request(`${APP}${url.pathname}`, { method: 'GET', headers }));
  };
  const waiting = await loadThreadApprovals(listFetch);
  assert.deepEqual(
    waiting.map((record) => record.approval_id),
    ['approval_fa1'],
  );

  // The component's default decider posts {approval_id, decision} to the real route.
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input), APP);
    calls.push(url.pathname);
    assert.equal(url.pathname, approvalDecisionPath('approval_fa1'));
    const headers = new Headers(init?.headers);
    headers.set(SESSION_HEADER, 'token_owner');
    headers.set('content-type', 'application/json');
    return world.handlers.decide(
      new Request(`${APP}${url.pathname}`, { method: init?.method, headers, body: init?.body }),
      { params: Promise.resolve({ approvalId: 'approval_fa1' }) },
    );
  };
  const decided = await decideApprovalThroughRoute(
    { approval_id: 'approval_fa1', decision: 'approved' },
    { fetchImpl },
  );
  assert.equal(decided.status, 'approved');
  assert.deepEqual(decided.decided_by, { kind: 'owner', id: OWNER_A });
  assert.equal(decided.decided_in, 'app');
  assert.equal(world.actionRuns.length, 1);
  const replayed = await decideApprovalThroughRoute(
    { approval_id: 'approval_fa1', decision: 'changes_requested' },
    { fetchImpl },
  );
  assert.equal(replayed.status, 'approved');
  assert.equal(world.actionRuns.length, 1);
  assert.equal(calls.length, 2);

  // The viewer comes from the signed-in session answer.
  const sessionFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        ok: true,
        session: { company_id: COMPANY_A, owner_id: OWNER_A, role: 'owner', expires_at: LATER },
        company: { company_id: COMPANY_A, company_name: 'Sample Bakery Co.', app_on: true },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  assert.deepEqual(await loadThreadViewer(sessionFetch), { id: OWNER_A, role: 'owner' });
});

test('F107-A4: a publish approval shows the split the engine stored for that page', async () => {
  const planned = 'Test planned between version A and version B; it starts only with its own yes';
  const running = 'Running now: version A gets 50 percent, version B gets 50 percent';
  const cases: Array<[string, Array<Record<string, unknown>>, string | null]> = [
    ['no test', [], null],
    ['planned', [experimentRow('planned', 1)], planned],
    ['running', [experimentRow('planned', 1), experimentRow('collecting', 2), SPLIT_RUN_ROW], running],
    ['analysis closed, split still on', [experimentRow('closed_to_analysis', 3), SPLIT_RUN_ROW], running],
    ['stopped', [experimentRow('closed_to_analysis', 3), SPLIT_RUN_ROW, SPLIT_FINISH_ROW], null],
    ['promoted', [experimentRow('verified', 4), SPLIT_RUN_ROW], null],
    ['another page', [experimentRow('collecting', 2, 'other'), SPLIT_RUN_ROW], null],
  ];
  for (const [name, rows, split] of cases) {
    const fake = makeFakeSupabase({ records: [...publicationRows(), ...rows] });
    const source = new SupabasePublishRecordSource(fake.client as unknown as SupabaseClient);
    assert.deepEqual(await source.loadPublishPages(COMPANY_A, LOCATION, RUN), [{ ...expectedPublicationPage(), split }], name);
  }
});

// engine/tests/F107/finish_records.json holds what the engine's own split and finish code leave in its store after
// each ending; engine/tests/F107/finish_records.py runs that code to write it. Nothing in it is typed by hand.
test('F107-A4: after every ending of the real finish code the split reads as running, stopped or not settled', async () => {
  const kept = JSON.parse(readFileSync(join(repoRoot, 'engine/tests/F107/finish_records.json'), 'utf8')) as {
    company_id: string; location_id: string; run_id: string;
    cases: Array<{
      name: string; reads: string; records: Array<{ kind: string; record: Record<string, any> }>;
      commands?: Array<{ request_key: string; run_id: string; command_text: string; result_state: string | null; result_text: string | null }>;
    }>;
  };
  const reads: Record<string, string | null> = {
    running: 'Running now: version A gets 50 percent, version B gets 50 percent',
    stopped: null,
    'not settled':
      'Not settled: a finish of this test was begun and is not confirmed, so the split may be running or stopped; read the live page',
  };
  assert.deepEqual(new Set(kept.cases.map((entry) => entry.reads)), new Set(Object.keys(reads)));
  // The page itself is this file's own stored page, put in the company, location and campaign of the engine's records.
  const page = JSON.parse(
    JSON.stringify(publicationRows())
      .replaceAll(COMPANY_A, kept.company_id).replaceAll(LOCATION, kept.location_id).replaceAll(RUN, kept.run_id),
  ) as Array<Record<string, unknown>>;
  for (const entry of kept.cases) {
    const rows = entry.records.map(({ kind, record }, index) => ({
      client_id: record.client_id, kind, record_id: record.record_id ?? record.experiment_id,
      revision: record.revision, seq: 100 + index, run_id: record.run_id, text: JSON.stringify(record),
    }));
    // A begun command with no result of another action, another campaign and another test sits beside each and must change nothing.
    const others = (entry.commands ?? []).map((row) => ({ ...row, result_state: null, result_text: null })).flatMap((row) => [
      // An ask for the owner's yes to a split.finish names that action inside its request; it is not a split.finish.
      { ...row, request_key: `${row.request_key}:ask`, command_text: JSON.stringify({ action: 'approval.ask', inputs: { experiment_id: 'experiment-1', request: { action: 'split.finish' } } }) },
      { ...row, request_key: `${row.request_key}:run`, run_id: 'run-other' },
      { ...row, request_key: `${row.request_key}:test`, command_text: row.command_text.replace('"experiment_id":"experiment-1"', '"experiment_id":"experiment-9"') },
    ]);
    const fake = makeFakeSupabase({ records: [...page, ...rows], commands: [...(entry.commands ?? []), ...others] });
    const source = new SupabasePublishRecordSource(fake.client as unknown as SupabaseClient);
    const pages = await source.loadPublishPages(kept.company_id, kept.location_id, kept.run_id);
    assert.deepEqual(pages.map((shown) => [shown.page_id, shown.split]), [[`${kept.run_id}:solo`, reads[entry.reads]]], entry.name);
  }
});

test('F107-A4: a publish approval shows the live address or says it is not known, never the draft preview link', async () => {
  const live = 'https://www.example.com/solo';
  const drafts = publicationRows().filter((row) => row.kind !== 'destination');
  const published = storedEnvelope('skill06_publish', `${RUN}:solo:A:r3`, 1, { page_key: 'solo', version: 'A', address: 'https://live.example.com/solo' });
  const cases: Array<[string, Array<Record<string, unknown>>, string | null]> = [
    ['stored on the destination', [destinationRow(live)], live],
    ['the newest revision of the destination', [destinationRow('https://www.example.com/old'), destinationRow(live, 2)], live],
    ['read back from an earlier publish', [destinationRow(live), published], 'https://live.example.com/solo'],
    ['no destination', [], null],
    ['a destination with no address yet', [destinationRow(null)], null],
    ['another location', [destinationRow(live, 1, 'destination-1', 'location_other')], null],
    ['two destinations that disagree', [destinationRow(live), destinationRow('https://www.example.com/two', 1, 'destination-2')], null],
  ];
  for (const [name, rows, address] of cases) {
    const fake = makeFakeSupabase({ records: [...drafts, ...rows] });
    const source = new SupabasePublishRecordSource(fake.client as unknown as SupabaseClient);
    assert.deepEqual(await source.loadPublishPages(COMPANY_A, LOCATION, RUN), [{ ...expectedPublicationPage(), address }], name);
  }

  // The first publish can still be asked, and every place that shows it says the address is not known.
  const world = makeWorld({ withStoredPages: false });
  world.deps.publishRecords = new SupabasePublishRecordSource(makeFakeSupabase({ records: drafts }).client as unknown as SupabaseClient);
  const asked = await askViaRoute(world, { approval_id: 'approval_no_address', request: publishRequest() });
  assert.equal(asked.res.status, 201);
  const record = approvalSchema.parse(asked.json.approval);
  const card = renderToStaticMarkup(createElement(ApprovalCardView, { approval: record, viewer: { id: OWNER_A, role: 'owner' } }));
  assert.match(card, /The live address is not known yet\./);
  const lines = approvalDisplay(record).goes_live.join(' ');
  assert.match(lines, /at a live address that is not known yet\./);
  assert.doesNotMatch(card + lines, /preview\/page_/);
});

test('FA-2: the publish detail source reads stored page records and a publish ask never silently gets []', async () => {
  const rows = publicationRows();
  const pages = publishPagesFromStoredRecords(rows, COMPANY_A, LOCATION, RUN);
  assert.deepEqual(pages, [expectedPublicationPage()]);

  // A stored record of another location is not used; one of another company is refused.
  const otherLocation = storedEnvelope(
    'skill06_current',
    `${RUN}:other:A`,
    1,
    { page_key: 'other', version: 'A', funnel_name: 'Other page', preview_address: 'https://www.example.com/other' },
    { locationId: 'location_other' },
  );
  assert.deepEqual(publishPagesFromStoredRecords([...rows, otherLocation], COMPANY_A, LOCATION, RUN), [
    expectedPublicationPage(),
  ]);
  assert.throws(
    () => publishPagesFromStoredRecords([...rows, { ...rows[2], client_id: COMPANY_B }], COMPANY_A, LOCATION, RUN),
    (error: unknown) => error instanceof ApprovalsError && error.code === 'publish_records_missing',
  );
  assert.deepEqual(publishPagesFromStoredRecords([], COMPANY_A, LOCATION, RUN), []);

  // The Supabase reader filters by company and run and builds the same detail.
  const fake = makeFakeSupabase({ records: rows });
  const source = new SupabasePublishRecordSource(fake.client as unknown as SupabaseClient);
  assert.deepEqual(await source.loadPublishPages(COMPANY_A, LOCATION, RUN), [expectedPublicationPage()]);

  // Without stored records a publish ask refuses and writes nothing.
  const empty = makeFakeSupabase({ records: [] });
  const askWorld = makeWorld({ withStoredPages: false });
  askWorld.deps.publishRecords = new SupabasePublishRecordSource(empty.client as unknown as SupabaseClient);
  const missing = await askViaRoute(askWorld, { approval_id: 'approval_fa2_missing', request: publishRequest() });
  assert.equal(missing.res.status, 409);
  assert.equal(missing.json.refusal, 'publish_records_missing');
  assert.equal((await askWorld.store.list(COMPANY_A)).length, 0);
});

test('SEEIT: a publish ask shows the installed revision, with the engine\'s own kept pictures and page checks', () => {
  const page = `${RUN}:solo:A`;
  const files = (name: string) => ['phone', 'desktop'].map((view) => ({ view, file: `runs/${COMPANY_A}/${RUN}/solo/${name}-${view}.png` }));
  const looked = (average: number, status = 'passed') => ({ status, round: 1, average, failing_lines: [], automatic_fails: [] });
  const checks = [
    { check_name: 'Page check', passed: true, detail: null },
    { check_name: 'Measured design check', passed: false, detail: 'the button is 40 pixels high' },
  ];
  const engineRows = (live: unknown[]) => [
    ...publicationRows().slice(0, 1),
    storedEnvelope('page_revision', page, 3, { page_key: 'solo', version: 'A', pictures: files('r3'), look_receipt: looked(9) }),
    // A later draft that nobody installed is not what this yes puts live.
    storedEnvelope('page_revision', page, 4, { page_key: 'solo', version: 'A', pictures: files('r4'), look_receipt: looked(5, 'failed') }),
    storedEnvelope('page_checks', `${page}:r3`, 1, { page_key: 'solo', version: 'A', revision: 3, measured_checks: checks }),
    storedEnvelope('page_checks', `${page}:r4`, 1, { page_key: 'solo', version: 'A', revision: 4, measured_checks: [] }),
    storedEnvelope('skill06_current', page, 1, {
      page_key: 'solo',
      version: 'A',
      page_revision: 3,
      funnel_name: 'Solo owners page',
      preview_address: 'https://www.example.com/solo',
      pictures: live,
    }),
  ];
  const shown = (live: unknown[]) => publishPagesFromStoredRecords(engineRows(live), COMPANY_A, LOCATION, RUN)[0].versions;
  const [version] = shown(files('live-A-r3'));
  assert.equal(version.look, 'passed');
  assert.equal(version.narrow_picture_ref, `${page}:r3:live_phone`);
  assert.equal(version.wide_picture_ref, `${page}:r3:live_desktop`);
  assert.deepEqual(version.measured_checks, checks);
  assert.equal(shown([])[0].wide_picture_ref, `${page}:r3:desktop`, 'without a live picture, the built one is shown');
});

function stoppedTurn(turnId: string, approvalId: string, companyId = COMPANY_A): FakeRow {
  const details = { approval_id: approvalId, status: 'pending' };
  return {
    company_id: companyId,
    state_key: `${companyId}:turn:${turnId}`,
    state: {
      turn_id: turnId,
      steps: [
        { call_id: 'call_1', name: 'page.block_map', arguments: {}, result: { state: 'done', details: {} } },
        { call_id: 'call_2', name: 'approval.ask', arguments: {}, result: { state: 'done', message: 'Asked.', details } },
      ],
      done: true,
      outcome: { state: 'waiting', waiting_on: 'approval', turn_id: turnId, approval_id: approvalId },
    },
  };
}

test('a yes that leaves inputs open is work for the agent that asked, and it is told so', () => {
  const { state } = stoppedTurn('turn_left', 'approval_left');
  state.steps[1].result.details.left = ['page_key', 'promise_id'];
  const approval = (status: string) =>
    ({ approval_id: 'approval_left', status, request: { ...planRequest(), action: 'page.build' } }) as unknown as ApprovalRecord;
  const told = (decided: Record<string, unknown>) => (decided as typeof state).steps[1].result.message;
  assert.match(told(decidedTurnState(state, approval('approved'))), /^The owner said yes to page\.build\. Nothing is started yet.*page_key, promise_id/);
  assert.equal(told(decidedTurnState(state, approval('changes_requested'))), 'The owner asked for changes to page.build. It is not approved.');
});

test('after the owner has decided, nothing the agent reads still says to wait for the yes or to ask for it', () => {
  const { state } = stoppedTurn('turn_words', 'approval_words');
  Object.assign(state.steps[1].result, {
    state: 'waiting_on_owner',
    message: 'I need your yes.',
    recovery_action: "Show the owner the words in details.plan. After the owner's yes, send the same inputs again with this approval_id.",
  });
  for (const status of ['approved', 'changes_requested', 'expired']) {
    const approval = { approval_id: 'approval_words', status, request: { ...planRequest(), action: 'offer.answer' } } as unknown as ApprovalRecord;
    const { result } = (decidedTurnState(state, approval) as { steps: Array<{ result: Record<string, unknown> }> }).steps[1];
    assert.equal(result.state, status === 'approved' ? 'ready' : status);
    const asked = decidedTurnState(stoppedTurn('turn_words', 'approval_words').state, approval) as typeof state;
    assert.equal(asked.steps[1].result.state, 'done', 'an ask that is over is not made again');
    assert.doesNotMatch(JSON.stringify(result), /waiting_on_owner|Show the owner|I need your yes/);
    assert.equal(/do not ask for this yes again/.test(String(result.recovery_action)), status === 'approved');
  }
});

test('FA-3: the first decision queues the approved action once and wakes the turn that asked, with the answer', async () => {
  const world = makeWorld();
  const jobs = createInMemoryJobStore({ companies: [{ company_id: COMPANY_A, app_on: true }] });
  const waitingJob = async (key: string, patch: Record<string, unknown> = {}) =>
    (
      await createJob(
        jobs,
        {
          company_id: COMPANY_A,
          kind: 'turn',
          request_key: key,
          waiting_on: 'approval',
          reason: 'Waiting for the yes.',
          payload: { turn_id: key },
          ...patch,
        },
        new Date(T0),
      )
    ).job.job_id;
  const asked = await waitingJob('turn_asked', { run_id: RUN });
  const declinedTurn = await waitingJob('turn_declined');
  const untouched = [
    await waitingJob('turn_other', { run_id: RUN }), // the same run, another approval
    await waitingJob('turn_owner', { waiting_on: 'owner' }),
    await waitingJob('turn_asked_b', { company_id: COMPANY_B, payload: { turn_id: 'turn_asked' } }),
  ];
  const fake = makeFakeSupabase({
    turn_states: [
      stoppedTurn('turn_asked', 'approval_fa3'),
      stoppedTurn('turn_declined', 'approval_fa3_no'),
      stoppedTurn('turn_other', 'approval_fa3_other'),
      stoppedTurn('turn_owner', 'approval_fa3'),
      stoppedTurn('turn_asked', 'approval_fa3', COMPANY_B),
    ],
  });
  const states = fake.tables.get('turn_states')!;
  const otherCompany = structuredClone(states[4]);
  const run = makeApprovalActionRunner(
    jobs,
    new SupabaseApprovalTurnStates(fake.client as unknown as SupabaseClient),
    () => new Date(T0),
  );
  world.deps.runApprovedAction = run;
  const stateOf = async (id: string) => (await jobs.getJob(id))?.state;

  assert.equal((await askViaRoute(world, { approval_id: 'approval_fa3', request: planRequest() })).res.status, 201);
  const first = await decideViaRoute(world, 'approval_fa3', { decision: 'approve' });
  assert.equal(first.res.status, 200);
  assert.equal(await stateOf(asked), 'queued');
  // The turn no longer answers its old "waiting" outcome, and its ask now reads as approved.
  assert.equal(states[0].state.done, false);
  assert.equal(states[0].state.outcome, null);
  assert.deepEqual(states[0].state.steps[1].result, {
    state: 'done',
    message: 'The owner said yes to campaign.build. The engine is carrying it out now.',
    details: { approval_id: 'approval_fa3', status: 'approved' },
  });
  assert.deepEqual(states[0].state.steps[0], stoppedTurn('turn_asked', 'approval_fa3').state.steps[0]);
  assert.deepEqual(states[4], otherCompany, 'another company keeps its state');
  const actionJobs = async () => jobs.listJobs({ company_id: COMPANY_A, kind: 'light' });
  const [action, ...more] = await actionJobs();
  assert.equal(more.length, 0);
  assert.equal(action.request_key, approvalActionRequestKey('approval_fa3'));
  assert.equal(action.state, 'queued');
  assert.equal(action.run_id, RUN);
  assert.equal(action.payload.action, 'approval.run');
  assert.equal(action.payload.approval_id, 'approval_fa3');
  assert.equal(action.payload.decided_by, OWNER_A);

  // Deciding again gives the first decision back and sets nothing going.
  const second = await decideViaRoute(world, 'approval_fa3', { decision: 'decline' });
  assert.equal(second.json.replayed, true);
  assert.equal(second.json.approval.status, 'approved');
  assert.equal((await actionJobs()).length, 1);
  assert.equal((await jobs.listJobs({ company_id: COMPANY_A, states: ['queued'] })).length, 2, 'the turn and the action, once each');

  // A no wakes its turn too, so the chat is not left waiting for ever.
  assert.equal((await askViaRoute(world, { approval_id: 'approval_fa3_no', request: planRequest() })).res.status, 201);
  assert.equal((await decideViaRoute(world, 'approval_fa3_no', { decision: 'decline' })).res.status, 200);
  assert.equal(await stateOf(declinedTurn), 'queued');
  assert.equal(states[1].state.steps[1].result.details.status, 'changes_requested');
  assert.equal((await actionJobs()).length, 1, 'a no carries nothing out');

  // action_ran tells whether the decision set anything going.
  const decideDirect = async (approvalId: string, decision: 'approved' | 'changes_requested') => {
    await askApproval(
      { approval_id: approvalId, location_id: LOCATION, run_id: RUN, request: planRequest() as ApprovalRequest },
      { companyId: COMPANY_A, store: world.store, events: null, now: new Date(T0) },
    );
    return decideApproval({
      store: world.store,
      companyId: COMPANY_A,
      approvalId,
      decision,
      actor: { kind: 'owner', id: OWNER_A },
      decidedIn: 'app',
      now: new Date(T0),
      runApprovedAction: run,
      events: null,
    });
  };
  assert.equal((await decideDirect('approval_fa3_no_turn', 'approved')).action_ran, true);
  assert.equal((await decideDirect('approval_fa3_no_turn_no', 'changes_requested')).action_ran, false);
  for (const id of untouched) assert.equal(await stateOf(id), 'waiting');

  // The keeper starts each queued job once.
  const claimed: string[] = [];
  const keeperDeps = {
    store: jobs,
    runner: async (job: { job_id: string }) => {
      claimed.push(job.job_id);
      return { state: 'done' as const };
    },
    killSwitch: () => false,
    timedEngine: false as const,
    now: () => new Date(T0),
  };
  await keeperRun(keeperDeps);
  await keeperRun(keeperDeps);
  const expected = [asked, declinedTurn, ...(await actionJobs()).map((job) => job.job_id)];
  assert.equal(expected.length, 4);
  assert.deepEqual([...claimed].sort(), expected.sort());
});

test('FA-3: when waking the turn fails after the decision is saved, a second click does it, once', async () => {
  for (const broken of ['insertJob', 'listJobs'] as const) {
    const world = makeWorld();
    const jobs = createInMemoryJobStore({ companies: [{ company_id: COMPANY_A, app_on: true }] });
    const { job: asked } = await createJob(
      jobs,
      {
        company_id: COMPANY_A,
        kind: 'turn',
        request_key: 'turn_asked',
        waiting_on: 'approval',
        reason: 'Waiting for the yes.',
        payload: { turn_id: 'turn_asked', waiting_approval_id: 'approval_again' },
      },
      new Date(T0),
    );
    const fake = makeFakeSupabase({ turn_states: [stoppedTurn('turn_asked', 'approval_again')] });
    const working = (jobs[broken] as (input: unknown) => Promise<unknown>).bind(jobs);
    let down = true;
    (jobs as unknown as Record<string, unknown>)[broken] = async (input: unknown) => {
      if (down) throw new Error('the database did not answer');
      return working(input);
    };
    world.deps.runApprovedAction = makeApprovalActionRunner(
      jobs,
      new SupabaseApprovalTurnStates(fake.client as unknown as SupabaseClient),
      () => new Date(T0),
    );
    assert.equal((await askViaRoute(world, { approval_id: 'approval_again', request: planRequest() })).res.status, 201);

    const first = await decideViaRoute(world, 'approval_again', { decision: 'approve' });
    assert.equal(first.res.status, 500);
    assert.equal(first.json.refusal, 'action_failed');
    assert.equal((await jobs.getJob(asked.job_id))?.state, 'waiting');
    assert.equal((await decideViaRoute(world, 'approval_again', { decision: 'approve' })).res.status, 500, 'still down');

    down = false;
    for (let click = 0; click < 2; click += 1) {
      const again = await decideViaRoute(world, 'approval_again', { decision: 'approve' });
      assert.equal(again.res.status, 200);
      assert.equal(again.json.replayed, true);
    }
    assert.equal((await jobs.getJob(asked.job_id))?.state, 'queued', broken);
    assert.equal(fake.tables.get('turn_states')![0].state.outcome, null);
    assert.equal((await jobs.listJobs({ company_id: COMPANY_A, kind: 'light' })).length, 1);
  }
});

test('FA-3: a decision heard twice never writes over a turn that has gone on since', async () => {
  const fake = makeFakeSupabase({ turn_states: [stoppedTurn('turn_asked', 'approval_twice')] });
  const row = fake.tables.get('turn_states')![0];
  const goneOn = { turn_id: 'turn_asked', steps: ['one', 'two', 'three'], done: false, outcome: null };
  let reads = 0;
  const client = {
    from: (table: string) => {
      const query = fake.client.from(table);
      const answer = query.then;
      // Between this reader's read and its write, the other hearer woke the turn and the engine worked on.
      query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        answer((value: { data: FakeRow[] }) => {
          const seen = structuredClone(value);
          if ((reads += 1) === 1) row.state = structuredClone(goneOn);
          return resolve(seen);
        }, reject);
      return query;
    },
  };
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_twice', request: planRequest() })).res.status, 201);
  assert.equal((await decideViaRoute(world, 'approval_twice', { decision: 'approve' })).res.status, 200);
  const approval = await world.store.get(COMPANY_A, 'approval_twice');
  assert.ok(approval);
  await new SupabaseApprovalTurnStates(client as unknown as SupabaseClient).decided(approval, new Date(T0));
  assert.equal(reads, 2);
  assert.deepEqual(row.state, goneOn);
});

test('a run-out approval takes no decision, before and after the keeper closes it', async () => {
  const world = makeWorld();
  assert.equal((await askViaRoute(world, { approval_id: 'approval_late', request: planRequest() })).res.status, 201);
  const stored = await world.store.get(COMPANY_A, 'approval_late');
  assert.ok(stored);
  for (const [status, now] of [['pending', Date.parse(stored.request.expires_at)], ['expired', T0]] as const) {
    const store = { ...world.store, get: async () => ({ ...stored, status }), decide: () => assert.fail('nothing is saved') };
    await assert.rejects(
      decideApproval({
        store: store as unknown as typeof world.store,
        companyId: COMPANY_A,
        approvalId: 'approval_late',
        decision: 'approved',
        actor: { kind: 'owner', id: OWNER_A },
        decidedIn: 'app',
        now: new Date(now),
        runApprovedAction: () => assert.fail('nothing is carried out'),
        events: null,
      }),
      (error: unknown) => error instanceof ApprovalsError && error.code === 'approval_expired' && error.status === 409,
    );
  }
});

test('FA-3: an approve with no runner fails loudly and leaves the record pending', async () => {
  // With no runner an approve fails loudly and leaves the record pending.
  connectApprovalActionRunner(null);
  const bare = makeWorld();
  bare.deps.runApprovedAction = null;
  assert.equal((await askViaRoute(bare, { approval_id: 'approval_fa3_bare', request: planRequest() })).res.status, 201);
  const refused = await decideViaRoute(bare, 'approval_fa3_bare', { decision: 'approve' });
  assert.equal(refused.res.status, 500);
  assert.equal(refused.json.refusal, 'action_failed');
  assert.equal((await bare.store.get(COMPANY_A, 'approval_fa3_bare'))?.status, 'pending');
  assert.equal((await bare.store.listWaiting(COMPANY_A)).length, 1);
  await assert.rejects(
    decideApproval({
      store: bare.store,
      companyId: COMPANY_A,
      approvalId: 'approval_fa3_bare',
      decision: 'approved',
      actor: { kind: 'owner', id: OWNER_A },
      decidedIn: 'app',
      now: new Date(T0),
      runApprovedAction: null,
    }),
    (error: unknown) => error instanceof ApprovalsError && error.code === 'action_failed' && error.status === 500,
  );
  assert.equal((await bare.store.get(COMPANY_A, 'approval_fa3_bare'))?.status, 'pending');
});

test('FA-4: ask and decide emit one approval event each, with the stored record for the mirror', async () => {
  const world = makeWorld();
  const emitted = new Map<string, ApprovalRecord>();
  const writer: ApprovalEventWriter = {
    emit(approval) {
      emitted.set(`${approval.approval_id}:${approval.status}`, approval);
    },
  };
  world.deps.approvalEvents = writer;

  const asked = await askViaRoute(world, { approval_id: 'approval_fa4', request: planRequest() });
  assert.equal(asked.res.status, 201);
  assert.deepEqual([...emitted.values()], [approvalSchema.parse(asked.json.approval)]);

  const decidedAsk = await decideViaRoute(world, 'approval_fa4', { decision: 'approve' });
  assert.equal(decidedAsk.res.status, 200);
  const decided = approvalSchema.parse(decidedAsk.json.approval);
  assert.equal(emitted.size, 2);
  assert.deepEqual(emitted.get('approval_fa4:approved'), decided);
  assert.equal(decided.status, 'approved');

  // Deciding again replays the same decided event; nothing new is queued.
  world.setNow(T0 + 30_000);
  const replay = await decideViaRoute(world, 'approval_fa4', { decision: 'decline' });
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(emitted.size, 2);
});

test('joins: the production approvals deps read stored pages, queue the action job, resume the waiting turn and emit through the engine', async (t) => {
  const fake = makeFakeSupabase({
    records: publicationRows(),
    approvals: [],
    jobs: [],
    turn_states: [stoppedTurn('turn_join', 'approval_join')],
  });
  await createJob(
    new SupabaseJobStore({ client: fake.client as unknown as SupabaseClient }),
    {
      company_id: COMPANY_A,
      kind: 'turn',
      request_key: 'turn_join',
      waiting_on: 'approval',
      reason: 'Waiting for the yes.',
      payload: { turn_id: 'turn_join' },
    },
    new Date(T0),
  );
  const emits: Array<Record<string, any>> = [];
  const before = { fetch: globalThis.fetch, address: process.env.APP_ADDRESS, secret: process.env.UFA_ENGINE_SECRET };
  t.after(() => {
    globalThis.fetch = before.fetch;
    if (before.address === undefined) delete process.env.APP_ADDRESS;
    else process.env.APP_ADDRESS = before.address;
    if (before.secret === undefined) delete process.env.UFA_ENGINE_SECRET;
    else process.env.UFA_ENGINE_SECRET = before.secret;
    connectPublishRecordSource(null);
    connectApprovalActionRunner(null);
    connectApprovalEventWriter(null);
  });
  process.env.APP_ADDRESS = APP;
  process.env.UFA_ENGINE_SECRET = 'stand-in';
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    assert.equal(String(input), `${APP}/api/engine`);
    emits.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const verifier = new StandInVerifier();
  verifier.register('token_owner', claimsFor(OWNER_A, COMPANY_A, 'owner'));
  const authStore = new MemoryAuthStore();
  authStore.addMembership(COMPANY_A, OWNER_A, 'owner');
  const deps = createApprovalsDeps({
    verifier,
    authStore,
    appAddress: APP,
    client: fake.client as unknown as SupabaseClient,
    now: () => T0,
  });
  assert.ok(deps.publishRecords instanceof SupabasePublishRecordSource);
  assert.ok(deps.approvalEvents instanceof EngineApprovalEventWriter);
  assert.equal(typeof deps.runApprovedAction, 'function');
  const handlers = makeApprovalsHandlers(() => deps);

  // Ask: stored page records make the publish detail and one approval event is emitted.
  const askedRes = await handlers.ask(
    jsonRequest(APPROVALS_ROUTE, {
      approval_id: 'approval_join',
      location_id: LOCATION,
      run_id: RUN,
      request: publishRequest(),
    }, authHeaders('token_owner')),
  );
  assert.equal(askedRes.status, 201);
  const asked = await readJson(askedRes);
  assert.deepEqual(asked.approval.publish_detail, { pages: [expectedPublicationPage()] });
  assert.deepEqual(emits, [
    {
      op: 'emit',
      company_id: COMPANY_A,
      run_id: RUN,
      event_type: 'approval',
      body: { approval: asked.approval },
    },
  ]);

  // Decide: the waiting turn is queued again, one job carries the yes out, and a decided approval event is emitted.
  const decidedRes = await handlers.decide(
    jsonRequest(
      approvalDecisionRoute('approval_join'),
      { approval_id: 'approval_join', decision: 'approve' },
      authHeaders('token_owner'),
    ),
    { params: Promise.resolve({ approvalId: 'approval_join' }) },
  );
  assert.equal(decidedRes.status, 200);
  const decided = await readJson(decidedRes);
  assert.equal(decided.approval.status, 'approved');
  const jobs = fake.tables.get('jobs') ?? [];
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].request_key, 'turn_join');
  assert.equal(jobs[0].state, 'queued');
  assert.equal(jobs[0].waiting_on, null);
  assert.equal(jobs[1].request_key, approvalActionRequestKey('approval_join'));
  assert.equal(jobs[1].kind, 'light');
  assert.equal(jobs[1].state, 'queued');
  assert.equal(jobs[1].payload.approval_id, 'approval_join');
  assert.equal(jobs[1].payload.action, 'approval.run');
  assert.equal(emits.length, 2);
  assert.deepEqual(emits[1].body.approval, decided.approval);

  // A replay queues nothing and only sends the same event again, which the engine keeps once; and a publish ask with no stored records refuses.
  const replayRes = await handlers.decide(
    jsonRequest(
      approvalDecisionRoute('approval_join'),
      { approval_id: 'approval_join', decision: 'decline' },
      authHeaders('token_owner'),
    ),
    { params: Promise.resolve({ approvalId: 'approval_join' }) },
  );
  assert.equal(replayRes.status, 200);
  assert.equal((await readJson(replayRes)).replayed, true);
  assert.equal((fake.tables.get('jobs') ?? []).length, 2);
  assert.equal(emits.length, 3);
  assert.deepEqual(emits[2], emits[1]);

  const missingRes = await handlers.ask(
    jsonRequest(APPROVALS_ROUTE, {
      approval_id: 'approval_join_missing',
      location_id: LOCATION,
      run_id: 'run_missing',
      request: publishRequest(),
    }, authHeaders('token_owner')),
  );
  assert.equal(missingRes.status, 409);
  assert.equal((await readJson(missingRes)).refusal, 'publish_records_missing');
  assert.equal(fake.tables.get('approvals')?.length, 1);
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

  // The production wiring connects the real publish source, the waiting-job
  // runner and the approval event writer (no global-slot shortcut to []).
  const approvalsSource = readFileSync(join(repoRoot, 'apps/web/src/lib/approvals.ts'), 'utf8');
  assert.equal(
    approvalsSource.includes('currentPublishRecordSource()?.loadPublishPages(companyId: string, locationId: string, runId: string) ?? []'),
    false,
    'the publish source is no longer a global-slot shortcut that falls back to []',
  );
  for (const needle of [
    'new SupabasePublishRecordSource(',
    'new EngineApprovalEventWriter(',
    'makeApprovalActionRunner(',
    'connectPublishRecordSource(',
    'connectApprovalActionRunner(',
    'connectApprovalEventWriter(',
  ]) {
    assert.ok(approvalsSource.includes(needle), `approvals.ts wires ${needle}`);
  }
  const threadPanelSource = readFileSync(join(repoRoot, 'apps/web/src/components/thread/ThreadPanel.tsx'), 'utf8');
  assert.ok(threadPanelSource.includes('<ThreadApprovals'));
  assert.ok(threadPanelSource.includes('approval_viewer'));
  assert.ok(threadPanelSource.includes('on_decide_approval'));
  const conversationScreenSource = readFileSync(
    join(repoRoot, 'apps/web/src/components/thread/ConversationScreen.tsx'),
    'utf8',
  );
  assert.ok(conversationScreenSource.includes('<ThreadPanel'), 'the real /c/:chatId and docked agent mount ThreadPanel');
  assert.ok(!conversationScreenSource.includes('approvals={'), 'the prod mount loads the waiting list and viewer itself');
});
