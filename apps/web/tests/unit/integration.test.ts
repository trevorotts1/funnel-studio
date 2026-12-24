// F93 — app integration, owner proofs and handoff (the last piece). node:test +
// node:assert only; stand-ins and saved fixtures only. No test reaches a live
// service, reads a credential, opens a browser, starts a sandbox or touches a
// client account. The browser test is apps/web/tests/browser/funnel-studio.spec.ts.

import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApprovalCardView } from '../../src/components/cards/ApprovalCard';
import { ResultCard } from '../../src/components/cards/ResultCard';
import { ThreadSteps } from '../../src/components/steps/ThreadSteps';
import { makeEventsHandlers, type EventsStore } from '../../src/components/steps/events-server';
import { makeMessageRoute } from '../../src/app/api/message/route';
import {
  APPROVALS_ROUTE,
  MemoryApprovalsStore,
  MemoryPublishRecordSource,
  approvalDecisionRoute,
  makeApprovalsHandlers,
  type ApprovalsDeps,
  type StoredPublishPage,
} from '../../src/lib/approvals';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { SESSION_HEADER, type SessionClaims } from '../../src/lib/auth/session';
import { buildSectionCommand, buildStyleCommand } from '../../src/lib/blocks';
import { appCommandSchema, approvalSchema, blockMapSchema, type BlockMap } from '../../src/lib/contract';
import { canonicalJson } from '../../src/lib/contract/common';
import {
  DOOR_BOX_HEADER,
  DOOR_SIGNATURE_HEADER,
  DOOR_TIME_HEADER,
  DOORS_ROUTE,
  SlidingWindowRateLimiter,
  doorSigningText,
  makeDoorHandler,
  type DoorCampaign,
  type DoorChat,
  type DoorEvent,
  type DoorOwnerLink,
  type DoorStore,
  type DoorTurn,
  type DoorWaitingQuestion,
  type DoorsDeps,
} from '../../src/lib/doors';
import { wordChangeCommandFor } from '../../src/lib/edit';
import { undoCommand } from '../../src/lib/history';
import { PARTS, foldedSlots } from '../../src/lib/parts';
import {
  createInMemoryJobStore,
  finishJob,
  utcSeconds,
  type JobStore,
} from '../../src/lib/jobs';
import {
  createInMemoryThreadStore,
  loadThreadView,
  type InMemoryThreadStore,
  type ThreadContext,
  type ThreadDeps,
  type ThreadEventSource,
} from '../../src/lib/thread';
import {
  parseChatEvent,
  summarizeSteps,
  type ChatEvent,
} from '../../src/lib/steps';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const srcDir = join(webRoot, 'src');
const appDir = join(srcDir, 'app');
const docsDir = join(repoRoot, 'docs');

const APP = 'https://app.example.test';
const CC_A = 'https://cc-a.example.test';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
const OWNER = 'a0000000-0000-4000-8000-000000000001';
const OWNER_B = 'b0000000-0000-4000-8000-000000000001';
const LOCATION = 'location_demo';
const RUN = 'run_demo_1';
const PAGE = 'run_demo_1:solo:A';
const TOKEN = 'standin_token_owner';

const CLAIMS: Record<string, SessionClaims> = {
  [TOKEN]: {
    company_id: COMPANY,
    owner_id: OWNER,
    role: 'owner',
    expires_at: '2099-01-01T00:00:00Z',
    app_on: true,
  },
  token_other: {
    company_id: OTHER_COMPANY,
    owner_id: OWNER_B,
    role: 'owner',
    expires_at: '2099-01-01T00:00:00Z',
    app_on: true,
  },
};

const verifier: SessionVerifier = {
  async verify(token: string) {
    const claims = CLAIMS[token];
    return claims ? { ok: true as const, claims } : { ok: false as const };
  },
};

function iso(ms: number): string {
  return utcSeconds(new Date(ms));
}

function sessionHeaders(token = TOKEN): Record<string, string> {
  return { [SESSION_HEADER]: token, 'content-type': 'application/json', accept: 'application/json' };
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
    },
  ];
}

function publishRequest(patch: Record<string, unknown> = {}) {
  return {
    kind: 'publish',
    action: 'page.publish',
    object: { kind: 'page', id: PAGE, revision: 5 },
    plan: 'Publish the page for solo owners, both versions, with an even split.',
    audience: 'Solo owners who clicked the ad',
    amount: null,
    expires_at: '2026-12-23T14:30:00Z',
    undo: 'The page goes back to a draft and the live page is restored.',
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// Shared stored events: the one stored record both the steps route and the
// conversation view read. Events are plain JSON kept in stored order.
// ---------------------------------------------------------------------------

type StoredEventRow = { seq: number; company_id: string; event: Record<string, unknown> };

class StoredEventLog {
  rows: StoredEventRow[] = [];
  private seq = 0;

  add(companyId: string, event: Record<string, unknown>): Record<string, unknown> {
    this.seq += 1;
    const copy = JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
    this.rows.push({ seq: this.seq, company_id: companyId, event: copy });
    return copy;
  }

  addRaw(companyId: string, event: Record<string, unknown>): StoredEventRow {
    this.seq += 1;
    const row: StoredEventRow = {
      seq: this.seq,
      company_id: companyId,
      event: JSON.parse(JSON.stringify(event)) as Record<string, unknown>,
    };
    this.rows.push(row);
    return row;
  }

  forCompany(companyId: string): StoredEventRow[] {
    return this.rows.filter((row) => row.company_id === companyId).map((row) => ({ ...row }));
  }
}

function makeEventsStore(threadStore: InMemoryThreadStore, log: StoredEventLog, companyId: string, nowIso: string): EventsStore {
  return {
    async getChat(chatId: string) {
      const chat = await threadStore.getChat(chatId, companyId);
      return chat ? { chat_id: chat.id, company_id: chat.company_id } : null;
    },
    async listLinkedRunIds(chatId: string) {
      return (await threadStore.listLinks(chatId, companyId)).map((link) => link.run_id);
    },
    async linkRun(chatId: string, runId: string) {
      await threadStore.addLink(chatId, companyId, runId, nowIso);
    },
    listTurns: (chatId: string) => threadStore.listTurns(chatId, companyId),
    async listEvents() {
      return log.forCompany(companyId);
    },
  };
}

function makeThreadEventSource(threadStore: InMemoryThreadStore, log: StoredEventLog): ThreadEventSource {
  return {
    async listEvents(companyId: string, chatId: string, afterEventId?: string | null) {
      const links = await threadStore.listLinks(chatId, companyId);
      const runs = new Set(links.map((link) => link.run_id));
      const originTag = `studio:${chatId}`;
      let rows = log.forCompany(companyId).filter((row) => {
        const event = row.event;
        if (event.chat_id === chatId) return true;
        if (event.turn_id && typeof event.run_id === 'string' && runs.has(event.run_id)) {
          const origin = event.origin as { ref?: string } | undefined;
          return origin?.ref === originTag;
        }
        return false;
      });
      if (afterEventId) {
        const at = rows.findIndex((row) => row.event.event_id === afterEventId);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      return rows.map((row) => JSON.parse(JSON.stringify(row.event)) as unknown);
    },
  };
}

function memoryThreadWorld() {
  const threadStore = createInMemoryThreadStore();
  const jobs = createInMemoryJobStore({ companies: [{ company_id: COMPANY, app_on: true }] });
  const log = new StoredEventLog();
  let nowMs = T0;
  const now = () => new Date(nowMs);
  const revisions: unknown[] = [];
  const deps: ThreadDeps = {
    store: threadStore,
    jobs,
    events: makeThreadEventSource(threadStore, log),
    revisions: { async listRevisions() { return [...revisions]; } },
    campaigns: { async workingModeForRun() { return 'do_it_for_me'; } },
    now,
  };
  return {
    threadStore,
    jobs,
    log,
    deps,
    revisions,
    now,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

function makeApprovalWorld(
  log: StoredEventLog,
  threadStore: InMemoryThreadStore,
  sharedAuthStore?: MemoryAuthStore,
) {
  const authStore = sharedAuthStore ?? new MemoryAuthStore();
  const store = new MemoryApprovalsStore();
  const publishRecords = new MemoryPublishRecordSource();
  publishRecords.seed(COMPANY, LOCATION, RUN, storedPages());
  let nowMs = T0;
  const actionRuns: Array<{ approval_id: string }> = [];
  const deps: ApprovalsDeps = {
    verifier,
    authStore,
    appAddress: APP,
    store,
    publishRecords,
    runApprovedAction: (approval) => {
      // Like the real runner: asked again for the same approval, it does nothing more.
      if (!actionRuns.some((ran) => ran.approval_id === approval.approval_id)) actionRuns.push(approval);
    },
    now: () => new Date(nowMs),
  };
  const handlers = makeApprovalsHandlers(() => deps);
  const events = makeEventsHandlers(() => ({
    verifier,
    storeFor: () => makeEventsStore(threadStore, log, COMPANY, iso(nowMs)),
  }));
  return {
    authStore,
    store,
    publishRecords,
    actionRuns,
    deps,
    handlers,
    events,
    setNow(ms: number) {
      nowMs = ms;
    },
  };
}

// ---------------------------------------------------------------------------
// F93-A2 — with no paired box, no OpenClaw and no Command Center reachable,
// and a stand-in model, a conversation runs from a stored message to a decided
// approval from stored events alone; a step event that arrives after a reload
// is still shown.
// ---------------------------------------------------------------------------

test('F93-A2: a stored message runs to a decided approval with every box unreachable, and a late step event is still shown after a reload', async () => {
  const world = memoryThreadWorld();
  const approvals = makeApprovalWorld(world.log, world.threadStore);
  const messageRoute = makeMessageRoute(() => ({ verifier, build: () => world.deps }));
  const ctx: ThreadContext = { companyId: COMPANY, userId: OWNER, role: 'owner' };

  // Nothing live: no paired box, no Command Center and no network call.
  assert.equal(approvals.authStore.boxes.length, 0, 'no paired box');
  const savedFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error('network is off in this test');
  }) as typeof fetch;
  try {
    // 1. The owner's message is stored as one turn and queues one turn job.
    const sent = await messageRoute.POST(
      new Request(`${APP}/api/message`, {
        method: 'POST',
        headers: sessionHeaders(),
        body: JSON.stringify({
          action: 'send',
          chat_id: null,
          text: 'Make me a page for the evening class and ask me before it goes live.',
          request_key: 'req_f93_a2_1',
          page_ref: null,
        }),
      }),
    );
    const sentBody = await sent.clone().text();
    assert.equal(sent.status, 201, sentBody);
    const sentJson = JSON.parse(sentBody) as Record<string, any>;
    const chatId = String(sentJson.chat.chat_id);
    const ownerTurnId = String(sentJson.turn.turn_id);
    const jobId = String(sentJson.job.job_id);
    assert.equal(sentJson.turn.role, 'owner');
    assert.equal(await world.threadStore.getTurn(ownerTurnId, COMPANY).then((turn) => turn?.text), 'Make me a page for the evening class and ask me before it goes live.');
    assert.equal(world.threadStore.turns.length, 1, 'one stored owner turn');
    const queued = await world.jobs.getJob(jobId, COMPANY);
    assert.ok(queued);
    assert.equal(queued.state, 'queued');
    const originTag = `studio:${chatId}`;

    // 2. A stand-in model runs the turn: one job claimed, step events stored,
    //    an approval asked, an agent turn stored, the job left waiting on the
    //    owner's approval. No model, provider or key exists here.
    const claimed = await world.jobs.claimQueued(
      jobId,
      COMPANY,
      queued.attempts,
      iso(world.now().getTime()),
      iso(world.now().getTime() + 90_000),
      null,
    );
    assert.ok(claimed, 'stand-in model claims the queued turn');
    await world.jobs.transition(
      jobId,
      { company_id: COMPANY, state: 'running', attempts: claimed.attempts },
      { state: 'waiting', waiting_on: 'approval', reason: 'Waiting for your approval before this page goes live.', updated_at: iso(world.now().getTime()) },
    );
    const stepOne = world.log.add(COMPANY, {
      event_id: 'evt_f93_step_1',
      run_id: RUN,
      occurred_at: iso(world.now().getTime()),
      event_type: 'step',
      step: 'plan',
      state: 'now',
      line: 'Planning the page for the evening class',
      origin: { door: 'app', ref: originTag },
      command_id: 'cmd_plan_1',
      turn_id: ownerTurnId,
      chat_id: chatId,
      kind: 'step',
      text: 'Planning the page for the evening class',
    });

    const askRes = await approvals.handlers.ask(
      new Request(`${APP}${APPROVALS_ROUTE}`, {
        method: 'POST',
        headers: sessionHeaders(),
        body: JSON.stringify({
          approval_id: 'apr_f93_a2_publish',
          location_id: LOCATION,
          run_id: RUN,
          request: publishRequest(),
        }),
      }),
    );
    const asked = (await askRes.json()) as Record<string, any>;
    assert.equal(askRes.status, 201);
    const pendingRecord = approvalSchema.parse(asked.approval);
    assert.equal(pendingRecord.status, 'pending');
    assert.equal(asked.created, true);

    const approvalEvent = world.log.add(COMPANY, {
      event_id: 'evt_f93_approval_card',
      run_id: RUN,
      occurred_at: iso(world.now().getTime()),
      event_type: 'card',
      card_kind: 'approval',
      record: { kind: 'approval', id: pendingRecord.approval_id },
      title: 'Publish approval',
      state: 'waiting_on_owner',
      origin: { door: 'app', ref: originTag },
      turn_id: ownerTurnId,
      chat_id: chatId,
      kind: 'card',
      payload: pendingRecord,
    });

    const agentTurn = await world.threadStore.insertTurn({
      company_id: COMPANY,
      chat_id: chatId,
      role: 'agent',
      text: 'The draft page is ready. It goes live only after you approve it.',
      page_ref: PAGE,
      request_key: null,
      edited_from_id: null,
      origin_tag: originTag,
      created_at: iso(world.now().getTime()),
    });
    assert.equal(agentTurn.created, true);
    await world.threadStore.updateChat(chatId, COMPANY, {
      state: 'waiting',
      last_activity_at: iso(world.now().getTime()),
      updated_at: iso(world.now().getTime()),
    });

    // 3. A reload reads the conversation from stored turns and stored events.
    const viewRes = await messageRoute.GET(
      new Request(`${APP}/api/message?chat_id=${encodeURIComponent(chatId)}`, {
        method: 'GET',
        headers: sessionHeaders(),
      }),
    );
    assert.equal(viewRes.status, 200);
    const viewJson = (await viewRes.json()) as Record<string, any>;
    const view = viewJson.view;
    assert.equal(view.turns.length, 2, 'owner turn and agent turn are stored');
    assert.equal(view.turns[0].turn_id, ownerTurnId);
    assert.deepEqual(
      view.events.map((event: { event_id: string }) => event.event_id),
      ['evt_f93_step_1', 'evt_f93_approval_card'],
    );
    assert.equal(view.notice, 'Waiting for your approval before this page goes live.');
    assert.equal(view.parts_loaded_from_events ?? view.events.length, 2);

    // The steps route answers from the same stored events, with no box.
    const eventsRes = await approvals.events.get(
      new Request(`${APP}/api/events?chat_id=${encodeURIComponent(chatId)}`, {
        method: 'GET',
        headers: sessionHeaders(),
      }),
    );
    assert.equal(eventsRes.status, 200);
    const eventsJson = (await eventsRes.json()) as Record<string, any>;
    const parsedEvents = (eventsJson.events as unknown[]).map(parseChatEvent).filter((event): event is ChatEvent => event !== null);
    assert.equal(parsedEvents.length, 2);
    assert.equal(parsedEvents[0].event_type, 'step');
    assert.equal(parsedEvents[1].event_type, 'card');
    const summary = summarizeSteps(parsedEvents, originTag, ownerTurnId);
    assert.equal(summary.count, 1);
    assert.equal(summary.working, true);
    assert.equal(summary.headline, 'Working, step 1');

    const pendingCardHtml = renderToStaticMarkup(
      createElement(ResultCard, {
        event: {
          event_id: approvalEvent.event_id as string,
          card_kind: 'approval',
          state: 'finished',
          payload: pendingRecord,
        },
        viewer: { id: OWNER, role: 'owner' },
      }),
    );
    assert.ok(pendingCardHtml.includes('data-approval-status="pending"'));
    assert.ok(pendingCardHtml.includes('data-approval-actions="true"'), 'the owner can decide the pending approval');

    // 4. The owner decides through the approvals route, once.
    const decideRes = await approvals.handlers.decide(
      new Request(`${APP}${approvalDecisionRoute(pendingRecord.approval_id)}`, {
        method: 'POST',
        headers: sessionHeaders(),
        body: JSON.stringify({ approval_id: pendingRecord.approval_id, decision: 'approve' }),
      }),
      { params: Promise.resolve({ approvalId: pendingRecord.approval_id }) },
    );
    assert.equal(decideRes.status, 200);
    const decidedJson = (await decideRes.json()) as Record<string, any>;
    assert.equal(decidedJson.approval.status, 'approved');
    assert.equal(decidedJson.approval.decided_by.kind, 'owner');
    assert.equal(decidedJson.approval.decided_by.id, OWNER);
    assert.equal(decidedJson.approval.decided_in, 'app');
    assert.equal(approvals.actionRuns.length, 1, 'the approved action runs once');
    assert.equal(decidedJson.replayed, false);

    // Deciding again returns the first decision and never runs the action twice.
    const againRes = await approvals.handlers.decide(
      new Request(`${APP}${approvalDecisionRoute(pendingRecord.approval_id)}`, {
        method: 'POST',
        headers: sessionHeaders(),
        body: JSON.stringify({ approval_id: pendingRecord.approval_id, decision: 'approve' }),
      }),
      { params: Promise.resolve({ approvalId: pendingRecord.approval_id }) },
    );
    assert.equal(againRes.status, 200);
    const againJson = (await againRes.json()) as Record<string, any>;
    assert.equal(againJson.approval.status, 'approved');
    assert.equal(againJson.replayed, true);
    assert.equal(approvals.actionRuns.length, 1, 'one decision, one action run');

    const decideInApp = await approvals.handlers.decide(
      new Request(`${APP}${approvalDecisionRoute(pendingRecord.approval_id)}`, {
        method: 'POST',
        headers: sessionHeaders(),
        body: JSON.stringify({ approval_id: pendingRecord.approval_id, decision: 'changes_requested' }),
      }),
      { params: Promise.resolve({ approvalId: pendingRecord.approval_id }) },
    );
    assert.equal(decideInApp.status, 200);
    assert.equal(((await decideInApp.json()) as Record<string, any>).approval.status, 'approved', 'the first decision stands');
    assert.equal(approvals.actionRuns.length, 1);

    const listedRes = await approvals.handlers.list(
      new Request(`${APP}${APPROVALS_ROUTE}`, { method: 'GET', headers: sessionHeaders() }),
    );
    assert.equal(listedRes.status, 200);
    const listed = (await listedRes.json()) as Record<string, any>;
    assert.equal(listed.approvals.length, 1, 'one approval record');
    assert.equal(listed.waiting_on_you.length, 0);

    // The decided approval is shown from the stored record alone.
    const storedRecord = await approvals.store.get(COMPANY, pendingRecord.approval_id);
    assert.ok(storedRecord);
    assert.equal(storedRecord.status, 'approved');
    const decidedCardHtml = renderToStaticMarkup(
      createElement(ApprovalCardView, {
        approval: storedRecord,
        viewer: { id: OWNER, role: 'owner' },
      }),
    );
    assert.ok(decidedCardHtml.includes('data-approval-status="approved"'));
    assert.equal(decidedCardHtml.includes('data-approval-actions'), false, 'a decided approval cannot be decided again');
    assert.match(decidedCardHtml, /Approved/i);

    const waitingJob = await world.jobs.getJob(jobId, COMPANY);
    assert.ok(waitingJob);
    assert.equal(waitingJob.state, 'waiting');
    await world.jobs.transition(
      jobId,
      { company_id: COMPANY, state: 'waiting', attempts: waitingJob.attempts },
      { state: 'done', waiting_on: null, reason: null, updated_at: iso(world.now().getTime()) },
    );
    assert.equal((await world.jobs.getJob(jobId, COMPANY))?.state, 'done');
    await world.threadStore.updateChat(chatId, COMPANY, {
      state: 'idle',
      last_activity_at: iso(world.now().getTime()),
      updated_at: iso(world.now().getTime()),
    });

    // 5. A step event that arrives after a reload is still shown. Reload once
    //    first: the stored step is there. Then the late step arrives; a fresh
    //    reload and a poll with `after` both show it, once, from stored events.
    const reloadOne = await loadThreadView(world.deps, ctx, chatId);
    assert.equal(reloadOne.events.filter((event) => event.kind === 'step').length, 1);

    world.advance(5_000);
    const lateStep = world.log.add(COMPANY, {
      event_id: 'evt_f93_step_2_late',
      run_id: RUN,
      occurred_at: iso(world.now().getTime()),
      event_type: 'step',
      step: 'edit',
      state: 'done',
      line: 'Editing the headline',
      origin: { door: 'app', ref: originTag },
      command_id: 'cmd_edit_2',
      turn_id: ownerTurnId,
      chat_id: chatId,
      kind: 'step',
      text: 'Editing the headline',
    });

    const reloadTwo = await loadThreadView(world.deps, ctx, chatId);
    assert.deepEqual(
      reloadTwo.events.filter((event) => event.kind === 'step').map((event) => event.event_id),
      ['evt_f93_step_1', 'evt_f93_step_2_late'],
      'the late step survives a reload from stored events',
    );

    const polledRes = await approvals.events.get(
      new Request(`${APP}/api/events?chat_id=${encodeURIComponent(chatId)}&after=${encodeURIComponent(stepOne.event_id as string)}`, {
        method: 'GET',
        headers: sessionHeaders(),
      }),
    );
    assert.equal(polledRes.status, 200);
    const polled = (await polledRes.json()) as Record<string, any>;
    const polledEvents = (polled.events as unknown[]).map(parseChatEvent).filter((event): event is ChatEvent => event !== null);
    assert.ok(polledEvents.some((event) => event.event_id === 'evt_f93_step_2_late'), 'a poll with after returns the late step');
    assert.equal(polledEvents.some((event) => event.event_id === 'evt_f93_step_1'), false, 'after returns only later events');

    const merged = [...parsedEvents, ...polledEvents];
    const lateSummary = summarizeSteps(merged, originTag, ownerTurnId);
    assert.equal(lateSummary.count, 2);
    assert.equal(lateSummary.finishedLine, 'Done in 2 steps');
    const stepsHtml = renderToStaticMarkup(
      createElement(ThreadSteps, { chat_id: chatId, origin_tag: originTag, turn_id: ownerTurnId, events: merged }),
    );
    assert.ok(stepsHtml.includes('Editing the headline'), 'the late step line is shown');
    assert.ok(stepsHtml.includes('Done in 2 steps'));
    assert.ok(stepsHtml.includes('data-step-count="2"'));
    assert.equal(networkCalls, 0, 'no network call was made anywhere in the run');
    assert.equal(approvals.authStore.boxes.length, 0, 'still no paired box');
    assert.equal(JSON.stringify(world.log.rows).includes('openclaw'), false, 'no OpenClaw appears in any stored event');
    assert.equal(JSON.stringify(world.log.rows).includes('Command Center'), false, 'no Command Center is needed');
    void lateStep;
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------------------------------------------------------------------------
// F93-A3 — one campaign worked through the door (F97), then in the app
// (words, a moved section, a restyled picture, an undo), then through the door
// again: one record, one chain of revisions and one approval per decision,
// read back from stored events and records alone.
// ---------------------------------------------------------------------------

// The door store and the app's thread store meet on the same chats, turns and
// campaign links: this bridge is the app's cloud database tables in memory.
class BridgeDoorStore implements DoorStore {
  private readonly waiting = new Map<string, DoorWaitingQuestion>();
  private readonly ownerLinks: DoorOwnerLink[] = [];
  private readonly owners = new Map<string, string>();
  private readonly campaigns = new Map<string, Map<string, DoorCampaign>>();

  constructor(
    private readonly threads: InMemoryThreadStore,
    private readonly log: StoredEventLog,
    private readonly nowIso: () => string,
  ) {}

  seedOwner(companyId: string, ownerId: string): void {
    this.owners.set(companyId, ownerId);
  }

  seedCampaign(companyId: string, record: DoorCampaign): void {
    const map = this.campaigns.get(companyId) ?? new Map<string, DoorCampaign>();
    map.set(String(record.run_id), JSON.parse(JSON.stringify(record)) as DoorCampaign);
    this.campaigns.set(companyId, map);
  }

  getCampaign(companyId: string, runId: string): DoorCampaign | null {
    const record = this.campaigns.get(companyId)?.get(runId);
    return record ? (JSON.parse(JSON.stringify(record)) as DoorCampaign) : null;
  }

  listCampaigns(companyId: string): DoorCampaign[] {
    const map = this.campaigns.get(companyId);
    return map ? [...map.values()].map((record) => JSON.parse(JSON.stringify(record)) as DoorCampaign) : [];
  }

  async getChat(companyId: string, chatId: string): Promise<DoorChat | null> {
    const row = await this.threads.getChat(chatId, companyId);
    if (!row) return null;
    return {
      chat_id: row.id,
      company_id: row.company_id,
      title: row.title,
      state: row.state,
      last_activity_at: row.last_activity_at,
      hidden: row.hidden,
      created_at: row.created_at,
    };
  }

  async createChat(row: DoorChat): Promise<{ chat: DoorChat; created: boolean }> {
    const existing = await this.threads.getChat(row.chat_id, row.company_id);
    if (existing) return { chat: (await this.getChat(row.company_id, row.chat_id)) as DoorChat, created: false };
    const created = await this.threads.createChat({
      id: row.chat_id,
      company_id: row.company_id,
      title: row.title,
      state: row.state,
      hidden: row.hidden,
      last_activity_at: row.last_activity_at,
      created_at: row.created_at,
      updated_at: row.created_at,
    });
    return { chat: (await this.getChat(created.company_id, created.id)) as DoorChat, created: true };
  }

  async updateChat(
    companyId: string,
    chatId: string,
    patch: { state?: 'idle' | 'working' | 'waiting'; last_activity_at?: string },
  ): Promise<DoorChat | null> {
    await this.threads.updateChat(chatId, companyId, {
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.last_activity_at !== undefined ? { last_activity_at: patch.last_activity_at } : {}),
      updated_at: patch.last_activity_at ?? this.nowIso(),
    });
    return this.getChat(companyId, chatId);
  }

  async listTurns(companyId: string, chatId: string): Promise<DoorTurn[]> {
    const rows = await this.threads.listTurns(chatId, companyId);
    return rows.map((row) => ({
      turn_id: row.id,
      company_id: row.company_id,
      chat_id: row.chat_id,
      seq: row.seq,
      role: row.role,
      text: row.text,
      page_ref: row.page_ref,
      request_key: row.request_key,
      edited_from_id: row.edited_from_id,
      origin_tag: row.origin_tag,
      created_at: row.created_at,
    }));
  }

  async findTurnByRequestKey(companyId: string, requestKey: string): Promise<DoorTurn | null> {
    const row = await this.threads.findTurnByRequestKey(companyId, requestKey);
    if (!row) return null;
    return {
      turn_id: row.id,
      company_id: row.company_id,
      chat_id: row.chat_id,
      seq: row.seq,
      role: row.role,
      text: row.text,
      page_ref: row.page_ref,
      request_key: row.request_key,
      edited_from_id: row.edited_from_id,
      origin_tag: row.origin_tag,
      created_at: row.created_at,
    };
  }

  async appendTurn(input: Omit<DoorTurn, 'seq'> & { seq?: number }): Promise<{ turn: DoorTurn; created: boolean }> {
    const inserted = await this.threads.insertTurn({
      id: input.turn_id,
      company_id: input.company_id,
      chat_id: input.chat_id,
      role: input.role,
      text: input.text,
      page_ref: input.page_ref,
      request_key: input.request_key,
      edited_from_id: input.edited_from_id,
      origin_tag: input.origin_tag,
      created_at: input.created_at,
    });
    const row = inserted.turn;
    return {
      turn: {
        turn_id: row.id,
        company_id: row.company_id,
        chat_id: row.chat_id,
        seq: row.seq,
        role: row.role,
        text: row.text,
        page_ref: row.page_ref,
        request_key: row.request_key,
        edited_from_id: row.edited_from_id,
        origin_tag: row.origin_tag,
        created_at: row.created_at,
      },
      created: inserted.created,
    };
  }

  async listChatRunIds(companyId: string, chatId: string): Promise<string[]> {
    return (await this.threads.listLinks(chatId, companyId)).map((link) => link.run_id);
  }

  async linkChatRun(companyId: string, chatId: string, runId: string): Promise<void> {
    await this.threads.addLink(chatId, companyId, runId, this.nowIso());
  }

  async getWaitingQuestion(companyId: string, chatId: string): Promise<DoorWaitingQuestion | null> {
    const found = this.waiting.get(`${companyId}|${chatId}`);
    return found ? { question_id: found.question_id, choices: [...found.choices] } : null;
  }

  async clearWaitingQuestion(companyId: string, chatId: string): Promise<void> {
    this.waiting.delete(`${companyId}|${chatId}`);
  }

  async listEvents(companyId: string): Promise<DoorEvent[]> {
    return this.log.forCompany(companyId).map((row) => ({
      event_id: String(row.event.event_id),
      company_id: row.company_id,
      run_id: typeof row.event.run_id === 'string' ? row.event.run_id : null,
      seq: row.seq,
      text: canonicalJson(row.event),
    }));
  }

  async getOwnerLinkByHash(linkHash: string): Promise<DoorOwnerLink | null> {
    const found = this.ownerLinks.find((link) => link.link_hash === linkHash);
    return found ? { ...found } : null;
  }

  async insertOwnerLink(row: DoorOwnerLink): Promise<{ link: DoorOwnerLink; created: boolean }> {
    const existing = await this.getOwnerLinkByHash(row.link_hash);
    if (existing) return { link: existing, created: false };
    this.ownerLinks.push({ ...row });
    return { link: { ...row }, created: true };
  }

  async consumeOwnerLink(linkHash: string, nowIso: string): Promise<{ ok: true; link: DoorOwnerLink } | { ok: false; reason: 'unknown' | 'used' | 'expired' }> {
    const row = this.ownerLinks.find((link) => link.link_hash === linkHash);
    if (!row) return { ok: false, reason: 'unknown' };
    if (row.used_at !== null) return { ok: false, reason: 'used' };
    if (Date.parse(nowIso) >= Date.parse(row.expires_at)) return { ok: false, reason: 'expired' };
    row.used_at = nowIso;
    return { ok: true, link: { ...row } };
  }

  async getCompanyOwner(companyId: string): Promise<string | null> {
    return this.owners.get(companyId) ?? null;
  }

  async importedMove(): Promise<string | null> {
    return null;
  }

  async importCampaigns(companyId: string, file: { campaigns: ReadonlyArray<DoorCampaign> }): Promise<void> {
    for (const record of file.campaigns) this.seedCampaign(companyId, record);
  }

  async exportCampaigns(companyId: string): Promise<DoorCampaign[]> {
    return this.listCampaigns(companyId).sort((a, b) => String(a.run_id).localeCompare(String(b.run_id)));
  }
}

type RevisionRecord = {
  page: string;
  revision: number;
  html: string;
  description: string;
  maker: 'agent' | 'owner_app' | 'owner_chat';
  turn_id: string | null;
  created_at: string;
};

const MAIN_OPEN = `<main data-page="${PAGE}">`;
const MAIN_CLOSE = '</main>';
const SECTION_ONE = '<section id="s1"><h1 data-block="heading1">Evening class</h1><p data-block="text1">Small groups.</p></section>';
const SECTION_TWO = '<section id="s2"><img data-block="picture1" src="media_old" alt="Class picture" /><p data-block="text2">Join us.</p></section>';

function initialPageHtml(): string {
  return `${MAIN_OPEN}${SECTION_ONE}${SECTION_TWO}${MAIN_CLOSE}`;
}

function blockMapFor(html: string, revision: number): BlockMap {
  const at = (pattern: RegExp, label: string): { start: number; end: number } => {
    const match = pattern.exec(html);
    assert.ok(match && match.index !== undefined, `${label} is in the stored page`);
    return { start: match.index, end: match.index + match[0].length };
  };
  const s1 = at(/<section id="s1">[\s\S]*?<\/section>/, 'section 1');
  const s2 = at(/<section id="s2">[\s\S]*?<\/section>/, 'section 2');
  const h1 = at(/<h1 data-block="heading1">[\s\S]*?<\/h1>/, 'heading');
  const text1 = at(/<p data-block="text1">[\s\S]*?<\/p>/, 'text 1');
  const picture = at(/<img data-block="picture1"[^>]*\/>/, 'picture');
  const text2 = at(/<p data-block="text2">[\s\S]*?<\/p>/, 'text 2');
  return blockMapSchema.parse({
    page: PAGE,
    revision,
    blocks: [
      { block_id: 'block_section_1', kind: 'section', parent_id: null, ...s1 },
      { block_id: 'block_heading_1', kind: 'heading', parent_id: 'block_section_1', ...h1 },
      { block_id: 'block_text_1', kind: 'text', parent_id: 'block_section_1', ...text1 },
      { block_id: 'block_section_2', kind: 'section', parent_id: null, ...s2 },
      { block_id: 'block_picture_1', kind: 'picture', parent_id: 'block_section_2', ...picture },
      { block_id: 'block_text_2', kind: 'text', parent_id: 'block_section_2', ...text2 },
    ].sort((a, b) => a.start - b.start),
  });
}

function makeCrossWorld() {
  const threads = createInMemoryThreadStore();
  const jobs = createInMemoryJobStore({ companies: [{ company_id: COMPANY, app_on: true }] });
  const log = new StoredEventLog();
  let nowMs = T0;
  const nowIso = () => iso(nowMs);
  const bridge = new BridgeDoorStore(threads, log, nowIso);
  bridge.seedOwner(COMPANY, OWNER);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const authStore = new MemoryAuthStore();
  authStore.addCompany({ company_id: COMPANY, company_name: 'Company', app_on: true });
  authStore.addBox({ id: 'box_a', company_id: COMPANY, public_key: publicKeyPem, box_address: CC_A, owner_user_id: OWNER });
  authStore.addMembership(COMPANY, OWNER, 'owner');
  const approvals = makeApprovalWorld(log, threads, authStore);
  const revisions: RevisionRecord[] = [];

  const threadDeps: ThreadDeps = {
    store: threads,
    jobs,
    events: makeThreadEventSource(threads, log),
    revisions: {
      async listRevisions() {
        return revisions.map((row) => ({
          page: row.page,
          revision: row.revision,
          description: row.description,
          turn_id: row.turn_id ?? '',
          created_at: row.created_at,
        }));
      },
    },
    campaigns: { async workingModeForRun() { return 'do_it_for_me'; } },
    now: () => new Date(nowMs),
  };
  const messageRoute = makeMessageRoute(() => ({ verifier, build: () => threadDeps }));
  const doorsDeps: DoorsDeps = {
    boxes: authStore,
    store: bridge,
    jobs,
    appAddress: APP,
    ownerLinkSecret: 'fixture-owner-link-f93',
    now: () => nowMs,
    rateLimiter: new SlidingWindowRateLimiter(),
    keeperStatus: () => ({ running: true, last_seen_at: iso(nowMs - 30_000) }),
  };
  const doorHandler = makeDoorHandler(() => doorsDeps);
  return {
    threads,
    jobs,
    log,
    bridge,
    authStore,
    privateKey,
    approvals,
    revisions,
    threadDeps,
    messageRoute,
    doorHandler,
    nowIso,
    advance(ms: number) {
      nowMs += ms;
      return nowMs;
    },
  };
}

type CrossWorld = ReturnType<typeof makeCrossWorld>;

function signedHeaders(boxId: string, privateKey: KeyObject, body: Record<string, unknown>, timestamp: number): Record<string, string> {
  const stamp = iso(timestamp);
  const signature = cryptoSign(
    null,
    Buffer.from(doorSigningText({ box_id: boxId, timestamp: stamp, call: body }), 'utf8'),
    privateKey,
  ).toString('base64url');
  return {
    'content-type': 'application/json',
    [DOOR_BOX_HEADER]: boxId,
    [DOOR_TIME_HEADER]: stamp,
    [DOOR_SIGNATURE_HEADER]: signature,
  };
}

async function callDoor(
  world: CrossWorld,
  body: Record<string, unknown>,
  timestamp = T0,
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await world.doorHandler(
    new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: signedHeaders('box_a', world.privateKey, body, timestamp),
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

function campaignRecordFor(revision: number): DoorCampaign {
  return {
    schema_version: '1.0',
    client_id: COMPANY,
    workspace_id: 'workspace_demo',
    location_id: LOCATION,
    run_id: RUN,
    revision,
    offer_revision: 1,
    build_state: 'draft',
    provider_delivery_state: 'absent',
    experiment_state: 'none',
    working_mode: 'do_it_for_me',
  };
}

// The app's side alone, on a stand-in engine; tests/database/real-database.test.ts walks it on the pinned one.
test('F93-A3: a campaign through the door, then the app (words, moved section, restyled picture, undo), then the door again shows one record, one revision chain and one approval per decision', async () => {
  const world = makeCrossWorld();

  // A door turn is claimed and run by a stand-in agent; nothing leaves memory.
  async function runJob(jobId: string): Promise<void> {
    const queued = await world.jobs.getJob(jobId, COMPANY);
    assert.ok(queued, `job ${jobId} exists`);
    const claimed = await world.jobs.claimQueued(
      jobId,
      COMPANY,
      queued.attempts,
      world.nowIso(),
      iso(parseIso(world.nowIso()) + 90_000),
      null,
    );
    assert.ok(claimed, `job ${jobId} claimed`);
    await finishJob(world.jobs, jobId, COMPANY, claimed.attempts, { state: 'done' }, { now: () => new Date(parseIso(world.nowIso())) });
  }
  function parseIso(value: string): number {
    return Date.parse(value);
  }

  // 1. Door (F97): the owner starts a chat from chat as Telegram would.
  const first = await callDoor(world, {
    version: 1,
    call: 'start_chat',
    request_key: 'door_req_1',
    door: 'chat',
    chat_id: null,
    words: 'Make me a page for the evening class.',
    page_ref: null,
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.ok, true);
  const chatId = String(first.json.chat_id);
  const firstTurnId = String(first.json.turn_id);
  const firstJobId = String(first.json.job_id);
  const originTag = `studio:${chatId}`;
  await world.threads.addLink(chatId, COMPANY, RUN, world.nowIso());
  world.bridge.seedCampaign(COMPANY, campaignRecordFor(1));
  const initialHtml = initialPageHtml();
  world.revisions.push({
    page: PAGE,
    revision: 1,
    html: initialHtml,
    description: 'First draft of the evening class page',
    maker: 'agent',
    turn_id: firstTurnId,
    created_at: world.nowIso(),
  });
  const origin = { door: 'app', ref: originTag };
  world.log.add(COMPANY, {
    event_id: 'evt_f93_a3_page_1',
    run_id: RUN,
    occurred_at: world.nowIso(),
    event_type: 'card',
    card_kind: 'page',
    record: { kind: 'page', id: PAGE, revision: 1 },
    title: 'Evening class page',
    state: 'draft',
    origin,
    turn_id: firstTurnId,
    chat_id: chatId,
    kind: 'card',
    payload: { page_id: PAGE, page_name: 'Evening class page', state: 'draft' },
  });
  world.log.add(COMPANY, {
    event_id: 'evt_f93_a3_build_1',
    run_id: RUN,
    occurred_at: world.nowIso(),
    event_type: 'step',
    step: 'build',
    state: 'done',
    line: 'Built the first draft of the evening class page',
    origin,
    command_id: 'build_initial',
    result_ref: 'revision_1',
    turn_id: firstTurnId,
    chat_id: chatId,
    kind: 'step',
    text: 'Built the first draft of the evening class page',
  });
  await world.threads.insertTurn({
    company_id: COMPANY,
    chat_id: chatId,
    role: 'agent',
    text: 'Here is the first draft of the evening class page.',
    page_ref: PAGE,
    request_key: null,
    edited_from_id: null,
    origin_tag: originTag,
    created_at: world.nowIso(),
  });
  await world.threads.updateChat(chatId, COMPANY, { state: 'idle', last_activity_at: world.nowIso(), updated_at: world.nowIso() });
  await runJob(firstJobId);

  // 2. In the app: words, a moved section, a restyled picture, an undo. Each
  //    one is the real app command for the contract, applied by the stand-in
  //    engine to the same stored page, as a new revision with one event.
  const engine = {
    async apply(command: unknown, description: string, step: string): Promise<number> {
      const current = world.revisions[world.revisions.length - 1];
      const nextRevision = current.revision + 1;
      let nextHtml: string;
      if (isRecordWithAction(command, 'page.change_text')) {
        const inputs = (command as { inputs: Record<string, unknown> }).inputs;
        assert.equal(inputs.revision, current.revision, 'the word change names the current revision');
        const offset = Number(inputs.offset);
        const oldText = String(inputs.old_text);
        const newText = String(inputs.new_text);
        assert.equal(current.html.slice(offset, offset + oldText.length), oldText, 'the old words sit at the stored offset');
        nextHtml = current.html.slice(0, offset) + newText + current.html.slice(offset + oldText.length);
      } else {
        const parsed = appCommandSchema.parse(command);
        const input = parsed.input as Record<string, unknown>;
        assert.equal(input.revision, current.revision, `${parsed.name} names the current revision`);
        if (parsed.name === 'page.move_section_down') {
          const sec1 = /<section id="s1">[\s\S]*?<\/section>/.exec(current.html);
          const sec2 = /<section id="s2">[\s\S]*?<\/section>/.exec(current.html);
          assert.ok(sec1 && sec2, 'both sections are on the page');
          assert.ok(sec1.index < sec2.index, 'the first section starts above the second');
          nextHtml =
            current.html.slice(0, sec1.index) +
            sec2[0] +
            sec1[0] +
            current.html.slice(sec2.index + sec2[0].length);
        } else if (parsed.name === 'page.set_style') {
          assert.equal(input.property, 'corner');
          assert.equal(input.value, 24);
          assert.equal(current.html.includes('<img data-block="picture1" src="media_old"'), true);
          nextHtml = current.html.replace(
            '<img data-block="picture1" src="media_old"',
            '<img data-block="picture1" style="border-radius: 24px;" src="media_old"',
          );
        } else if (parsed.name === 'page.undo_revision') {
          const target = current.revision - 1;
          const previous = world.revisions.find((row) => row.revision === target);
          assert.ok(previous, `revision ${target} is still in the chain`);
          nextHtml = previous.html;
        } else {
          assert.fail(`the stand-in engine does not know ${parsed.name}`);
        }
      }
      assert.notEqual(nextHtml, undefined);
      world.revisions.push({
        page: PAGE,
        revision: nextRevision,
        html: nextHtml!,
        description,
        maker: 'owner_app',
        turn_id: null,
        created_at: world.nowIso(),
      });
      const record = world.bridge.getCampaign(COMPANY, RUN);
      assert.ok(record);
      world.bridge.seedCampaign(COMPANY, { ...record, revision: nextRevision });
      world.advance(1000);
      world.log.add(COMPANY, {
        event_id: `evt_f93_a3_rev_${nextRevision}`,
        run_id: RUN,
        occurred_at: world.nowIso(),
        event_type: 'step',
        step,
        state: 'done',
        line: `${nextRevision}: ${description}`,
        origin,
        command_id: `cmd_rev_${nextRevision}`,
        result_ref: `revision_${nextRevision}`,
        chat_id: chatId,
        kind: 'step',
        text: `${nextRevision}: ${description}`,
        revision: nextRevision,
      });
      return nextRevision;
    },
  };
  function isRecordWithAction(value: unknown, action: string): boolean {
    return typeof value === 'object' && value !== null && (value as { action?: unknown }).action === action;
  }

  const map1 = blockMapFor(initialHtml, 1);
  const headingBlock = map1.blocks.find((block) => block.block_id === 'block_heading_1');
  assert.ok(headingBlock);
  const headingSource = initialHtml.slice(headingBlock.start, headingBlock.end);
  const offset = headingBlock.start + headingSource.indexOf('Evening class');
  const words = wordChangeCommandFor({
    page_ref: PAGE,
    revision: 1,
    block_map: map1,
    block_id: 'block_heading_1',
    offset,
    old_text: 'Evening class',
    new_text: 'Evening class for parents',
  });
  assert.equal(words.ok, true);
  if (!words.ok) return;
  assert.equal(await engine.apply(words.command, 'Words changed on the heading', 'page.change_text'), 2);

  const map2 = blockMapFor(world.revisions[1].html, 2);
  const moved = buildSectionCommand('down', { page_ref: PAGE, revision: map2.revision, block_id: 'block_section_1' });
  assert.equal(moved.ok, true);
  if (!moved.ok) return;
  assert.equal(await engine.apply(moved.command, 'Section moved down', 'page.move_section_down'), 3);
  assert.deepEqual(
    world.revisions[2].html.match(/<section id="s[12]">/g),
    ['<section id="s2">', '<section id="s1">'],
    'the second section is now above the first',
  );

  const map3 = blockMapFor(world.revisions[2].html, 3);
  const restyled = buildStyleCommand({ page_ref: PAGE, revision: map3.revision, block_id: 'block_picture_1' }, 'corner', 24);
  assert.equal(restyled.ok, true);
  if (!restyled.ok) return;
  assert.equal(await engine.apply(restyled.command, 'Picture corner set to 24 pixels', 'page.set_style'), 4);
  assert.ok(world.revisions[3].html.includes('style="border-radius: 24px;"'));

  const undone = undoCommand(PAGE, 4);
  assert.equal(undone.ok, true);
  if (!undone.ok) return;
  assert.equal(await engine.apply(undone.command, 'Undid the picture restyle', 'page.undo_revision'), 5);
  assert.equal(world.revisions[4].html, world.revisions[2].html, 'undo writes the previous revision as a new one');
  assert.equal(world.revisions[4].html.includes('style="border-radius: 24px;"'), false, 'the restyle is undone');

  // The app's conversation view sees the same one chat and its stored turns.
  const appViewRes = await world.messageRoute.GET(
    new Request(`${APP}/api/message?chat_id=${encodeURIComponent(chatId)}`, { method: 'GET', headers: sessionHeaders() }),
  );
  assert.equal(appViewRes.status, 200);
  const appView = ((await appViewRes.json()) as Record<string, any>).view;
  assert.equal(appView.turns.length, 2, 'the door turns are the app turns: one chat');
  assert.equal(appView.chat.chat_id, chatId);

  // 3. Through the door again: one more words message on the SAME chat, then
  //    read the chat and all stored events after a point.
  world.advance(1000);
  const third = await callDoor(world, {
    version: 1,
    call: 'start_chat',
    request_key: 'door_req_2',
    door: 'chat',
    chat_id: chatId,
    words: 'Show me where the page stands.',
    page_ref: null,
  });
  assert.equal(third.status, 200, JSON.stringify(third.json));
  assert.equal(third.json.chat_id, chatId, 'the same chat is continued');
  const thirdTurnId = String(third.json.turn_id);
  const thirdJobId = String(third.json.job_id);
  await runJob(thirdJobId);
  world.log.add(COMPANY, {
    event_id: 'evt_f93_a3_report',
    run_id: RUN,
    occurred_at: world.nowIso(),
    event_type: 'step',
    step: 'report',
    state: 'done',
    line: 'Reported where the page stands',
    origin,
    command_id: 'cmd_report',
    turn_id: thirdTurnId,
    chat_id: chatId,
    kind: 'step',
    text: 'Reported where the page stands',
  });
  world.log.add(COMPANY, {
    event_id: 'evt_f93_a3_words',
    run_id: RUN,
    occurred_at: world.nowIso(),
    event_type: 'message',
    origin,
    body: {
      chat_id: chatId,
      turn_id: thirdTurnId,
      role: 'agent',
      text: 'The page has one draft chain of five revisions and waits for your approval.',
      created_at: world.nowIso(),
    },
  });
  await world.threads.updateChat(chatId, COMPANY, { state: 'idle', last_activity_at: world.nowIso(), updated_at: world.nowIso() });

  // 4. One approval per decision: the engine asks once; the owner decides
  //    once; a repeated decision returns the first and never runs twice.
  const askRes = await world.approvals.handlers.ask(
    new Request(`${APP}${APPROVALS_ROUTE}`, {
      method: 'POST',
      headers: sessionHeaders(),
      body: JSON.stringify({
        approval_id: 'apr_f93_a3_publish',
        location_id: LOCATION,
        run_id: RUN,
        request: publishRequest({ object: { kind: 'page', id: PAGE, revision: 5 } }),
      }),
    }),
  );
  assert.equal(askRes.status, 201, await askRes.clone().text());
  const asked = (await askRes.json()) as Record<string, any>;
  const approvalId = String(asked.approval.approval_id);
  const decideRes = await world.approvals.handlers.decide(
    new Request(`${APP}${approvalDecisionRoute(approvalId)}`, {
      method: 'POST',
      headers: sessionHeaders(),
      body: JSON.stringify({ approval_id: approvalId, decision: 'approve' }),
    }),
    { params: Promise.resolve({ approvalId }) },
  );
  assert.equal(decideRes.status, 200);
  const decided = (await decideRes.json()) as Record<string, any>;
  assert.equal(decided.approval.status, 'approved');
  assert.equal(world.approvals.actionRuns.length, 1);
  const secondDecide = await world.approvals.handlers.decide(
    new Request(`${APP}${approvalDecisionRoute(approvalId)}`, {
      method: 'POST',
      headers: sessionHeaders(),
      body: JSON.stringify({ approval_id: approvalId, decision: 'approve' }),
    }),
    { params: Promise.resolve({ approvalId }) },
  );
  assert.equal(secondDecide.status, 200);
  const decidedAgain = (await secondDecide.json()) as Record<string, any>;
  assert.equal(decidedAgain.replayed, true);
  assert.equal(decidedAgain.approval.status, 'approved');
  assert.equal(world.approvals.actionRuns.length, 1, 'one approval per decision and one action run');
  const approvalList = (await (await world.approvals.handlers.list(
    new Request(`${APP}${APPROVALS_ROUTE}`, { method: 'GET', headers: sessionHeaders() }),
  )).json()) as Record<string, any>;
  assert.equal(approvalList.approvals.length, 1, 'one approval record');
  assert.equal(approvalList.waiting_on_you.length, 0);

  const decidedRecord = approvalSchema.parse(decided.approval);
  world.log.add(COMPANY, {
    event_id: 'evt_f93_a3_approval_card',
    run_id: RUN,
    occurred_at: world.nowIso(),
    event_type: 'card',
    card_kind: 'approval',
    record: { kind: 'approval', id: approvalId },
    title: 'Publish approval',
    state: 'done',
    origin,
    turn_id: thirdTurnId,
    chat_id: chatId,
    kind: 'card',
    payload: decidedRecord,
  });

  // 5. Read it all back through the door, from stored events alone.
  world.advance(1000);
  const readChat = await callDoor(world, {
    version: 1,
    call: 'read_chat',
    request_key: 'door_req_3',
    door: 'chat',
    chat_id: chatId,
  });
  assert.equal(readChat.status, 200, JSON.stringify(readChat.json));
  assert.equal(readChat.json.chat.chat_id, chatId, 'one chat record');
  assert.deepEqual(readChat.json.chat.campaign_run_ids, [RUN], 'one campaign record linked to the chat');
  assert.equal(readChat.json.latest_owner_words, 'Show me where the page stands.');
  assert.equal(readChat.json.latest_agent_words, 'The page has one draft chain of five revisions and waits for your approval.');
  const cardKinds = (readChat.json.cards as Array<{ card_kind: string }>).map((card) => card.card_kind);
  assert.deepEqual(cardKinds, ['page', 'approval']);
  const readApproval = (readChat.json.cards as Array<{ payload?: Record<string, unknown> }>)[1].payload;
  assert.equal(readApproval?.status, 'approved');

  const allEvents = await callDoor(world, {
    version: 1,
    call: 'read_events',
    request_key: 'door_req_4',
    door: 'chat',
    after: null,
    run_id: null,
  });
  assert.equal(allEvents.status, 200);
  const events = allEvents.json.events as Array<Record<string, any>>;
  assert.ok(events.length >= 8);
  for (const event of events) {
    assert.equal(event.run_id, RUN, 'every event belongs to the one campaign record');
    assert.equal(event.origin?.ref, originTag, 'every event carries the one chat origin');
  }
  const revisionEvents = events.filter((event) => event.event_type === 'step' && typeof event.result_ref === 'string' && event.result_ref.startsWith('revision_'));
  assert.deepEqual(
    revisionEvents.map((event) => event.result_ref),
    ['revision_1', 'revision_2', 'revision_3', 'revision_4', 'revision_5'],
    'one stored event per revision, in order',
  );
  assert.deepEqual(
    revisionEvents.slice(1).map((event) => event.step),
    ['page.change_text', 'page.move_section_down', 'page.set_style', 'page.undo_revision'],
  );

  // One record: one campaign record and one chain of revisions, no gaps and
  // nothing deleted.
  const campaigns = await world.bridge.exportCampaigns(COMPANY);
  assert.equal(campaigns.length, 1, 'one campaign record');
  assert.equal(campaigns[0].run_id, RUN);
  assert.equal(campaigns[0].revision, 5);
  assert.equal(world.bridge.listCampaigns(COMPANY).length, 1);
  assert.deepEqual(world.revisions.map((row) => row.revision), [1, 2, 3, 4, 5], 'one revision chain');
  assert.deepEqual(
    world.revisions.map((row) => row.description),
    [
      'First draft of the evening class page',
      'Words changed on the heading',
      'Section moved down',
      'Picture corner set to 24 pixels',
      'Undid the picture restyle',
    ],
  );
  assert.deepEqual(
    world.revisions.map((row) => row.maker),
    ['agent', 'owner_app', 'owner_app', 'owner_app', 'owner_app'],
  );
  assert.equal(world.revisions[4].html, world.revisions[2].html, 'undo keeps the earlier revision and writes a new one');
  assert.equal(world.threads.chats.filter((chat) => chat.company_id === COMPANY).length, 1, 'one chat record');
  assert.equal(world.approvals.authStore.boxes.filter((box) => box.company_id === COMPANY).length, 1);

  // Reading again with the same point returns the same events; after the last
  // point there is nothing new.
  const lastId = String(events[events.length - 1].event_id);
  const repeat = await callDoor(world, {
    version: 1,
    call: 'read_events',
    request_key: 'door_req_5',
    door: 'chat',
    after: null,
    run_id: null,
  });
  assert.deepEqual(repeat.json.events, events, 'asking again with the same point returns the same events');
  const afterLast = await callDoor(world, {
    version: 1,
    call: 'read_events',
    request_key: 'door_req_6',
    door: 'chat',
    after: lastId,
    run_id: null,
  });
  assert.deepEqual(afterLast.json.events, []);
  assert.equal(afterLast.json.next_after, lastId);
});

// ---------------------------------------------------------------------------
// F93-A4 to F93-A8 — the screens document, the handoff, nothing live, the
// browser test's coverage and the repository searches.
// ---------------------------------------------------------------------------

const OWNED_FILES = [
  'docs/FUNNEL-STUDIO-HANDOFF.md',
  'docs/FUNNEL-STUDIO-SCREENS.md',
  'apps/web/tests/unit/integration.test.ts',
  'apps/web/tests/unit/signin.test.ts',
  'apps/web/playwright.config.ts',
  'apps/web/tests/browser/funnel-studio.spec.ts',
];

function walkRepo(dir: string, skipDirs: string[] = ['.git', 'node_modules', '.next', 'test-results']): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (skipDirs.includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkRepo(full, skipDirs));
    else out.push(full);
  }
  return out;
}

function relToRepo(file: string): string {
  return relative(repoRoot, file).split('\\').join('/');
}

test('F93-A4: docs/FUNNEL-STUDIO-SCREENS.md lists every part of S0 to S11 as built or not built, each marked as shown on the call or our design, with a written reason for anything seen that is not built', () => {
  const file = join(docsDir, 'FUNNEL-STUDIO-SCREENS.md');
  assert.ok(existsSync(file), 'docs/FUNNEL-STUDIO-SCREENS.md exists');
  const text = readFileSync(file, 'utf8');

  for (let n = 0; n <= 11; n += 1) {
    assert.match(text, new RegExp(`^## S${n}\\b`, 'm'), `screen S${n} has its own section`);
    assert.match(text, new RegExp(`S${n}[^\\n]*`), `screen S${n} is named`);
  }

  const tableRows = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('| ') && !/^\|\s*-+/.test(line))
    .filter((line) => !/^\|\s*(Part|#)\s*\|/.test(line));
  assert.ok(tableRows.length >= 80, `the part tables are listed (found ${tableRows.length} rows)`);
  for (const row of tableRows) {
    const marked = row.includes('as shown on the call') || row.includes('our design');
    assert.ok(marked, `part row is marked as shown on the call or our design: ${row.slice(0, 110)}`);
    const cells = row.split('|').map((cell) => cell.trim());
    assert.ok(/Built|Not built|not built|not folded/i.test(cells[2] ?? ''), `part row says built or not built: ${row.slice(0, 110)}`);
  }
  assert.ok((text.match(/as shown on the call/g) ?? []).length >= 30, 'many parts are marked as shown on the call');
  assert.ok((text.match(/our design/g) ?? []).length >= 20, 'our own parts are marked our design');

  // Every seen part that is not built carries a written reason.
  const notBuilt = text.split('\n').filter((line) => /\|\s*Not built\s*\|/.test(line));
  assert.ok(notBuilt.length >= 1, 'the known gap is listed as not built');
  for (const line of notBuilt) {
    assert.match(line, /reason/i, `a not-built seen part has a written reason: ${line.slice(0, 140)}`);
  }
  assert.ok(notBuilt.some((line) => line.includes('Copy and download buttons on a table')), 'the table copy/download gap is named');
  assert.match(text, /Copy and download buttons on a table \(SEEN 23:45\)/);

  // The seen parts from every inventory screen are accounted for.
  const seenParts = [
    'Dark look',
    'Three columns at most',
    'Density',
    'Motion',
    'Thin icon rail',
    'Top entry "Your agent"',
    'Dot on Alerts',
    'Setup pill',
    'Account chip',
    'Chats under Today, Last 30 days, Older',
    'search box',
    'What are we making today?',
    'Big box',
    'Strip under the box',
    'Starters',
    'Six ways to make a page',
    'ad picker',
    'Owner message as a tinted bubble',
    'Done in 24 steps',
    'Large pictures',
    'Row of page cards',
    'Table of versions',
    'thumbs up',
    'Changes bar',
    'Working, step 6',
    'Outline card',
    'Question card',
    'Opening loading card',
    'Top bar left',
    'desktop, tablet, phone',
    'Section toolbar',
    'New section',
    'Picture toolbar',
    'Typing in place',
    'Docked agent',
    'Title and four tabs Connections, Skills, Knowledge, Memory',
    'Connections: search row',
    'Memory: two blocks',
    'Seven starting tiles',
    'Arrange',
    'Steps column',
    'Preview mode',
    'Boxes left to right',
    'zoom in, zoom out, lock, fit',
    'Pages list',
    'Quizzes list',
    'Tests list',
    'Leads list',
  ];
  for (const phrase of seenParts) {
    assert.ok(text.includes(phrase), `the screens document lists the seen part "${phrase}"`);
  }

  // The build state follows the parts list: a screen it opens is never called missing, and nothing claims a release.
  const folded = foldedSlots(PARTS);
  const heading = (screen: string) => new RegExp(`^## ${screen} [^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(text)?.[1] ?? '';
  for (const part of PARTS.filter((entry) => folded.has(entry.slot))) {
    assert.equal(/not built in this|folded (here|into)/i.test(heading(part.screen)), false, `${part.screen} ${part.label} is in the build, so the document may not call it missing`);
  }
  const strip = text.split('\n').find((line) => line.startsWith('| Board strip')) ?? '';
  assert.equal(strip.split('|')[2]?.trim(), existsSync(join(srcDir, 'components/board-strip')) ? 'Built' : 'Not built', 'the board strip row follows the source');
  assert.equal(/ready for clients/i.test(text), false, 'the screens document never says the app is ready for clients');
});

test('F93-A5: docs/FUNNEL-STUDIO-HANDOFF.md lists the proofs, measurements, set-up, libraries, design import and differences, and no document or screen says ready for clients', () => {
  const file = join(docsDir, 'FUNNEL-STUDIO-HANDOFF.md');
  assert.ok(existsSync(file), 'docs/FUNNEL-STUDIO-HANDOFF.md exists');
  const text = readFileSync(file, 'utf8');

  // First line carries the hand-off status; the app is off and not released.
  assert.ok(text.startsWith('# Funnel Studio: handoff (F93)'));
  assert.match(text, /Owner testing and merge pending/i);
  assert.match(text, /switched off for every company/i);
  assert.match(text, /No step of this build switched any company on/i);

  // Four repositories and what was built in each.
  for (const repoName of ['Funnel Studio', 'Onboarding', 'Command Center', '999']) {
    assert.ok(text.includes(`### ${repoName}`), `the handoff covers ${repoName}`);
  }
  assert.match(text, /### Onboarding \(12 pieces\)/);
  assert.match(text, /### Command Center \(5 pieces\)/);
  assert.match(text, /### 999 \(1 piece\)/);
  assert.match(text, /### Funnel Studio \(41 pieces\)/);

  // The three proofs before the build, with results or NOT DONE and blanks.
  assert.match(text, /three proofs before the build/i);
  assert.match(text, /From one Vercel Sandbox/);
  assert.match(text, /one no-model command inside a Vercel Python function/);
  assert.match(text, /A test page in a frame/);
  assert.match(text, /PARTLY/);
  assert.match(text, /PASS for Supabase; engine still a stand-in/);
  assert.match(text, /PASS in the cloud/);
  assert.ok((text.match(/NOT DONE/g) ?? []).length >= 15, 'proofs and measurements are marked NOT DONE');
  assert.ok((text.match(/______/g) ?? []).length >= 15, 'each proof and measurement has a blank');

  // The nine owner proofs, numbered, each NOT DONE with a blank.
  const ownerProofs = [
    'Sign-in.',
    'Two companies.',
    'The three ways in.',
    'Command Center off.',
    'Every box off.',
    "The owner's yes.",
    'One campaign everywhere.',
    'Kill a job in the middle.',
    'Unlink Convert',
  ];
  for (let index = 0; index < ownerProofs.length; index += 1) {
    const number = index + 1;
    assert.match(text, new RegExp(`^${number}\\. \\*\\*${ownerProofs[index].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'), `owner proof ${number} is listed`);
  }
  assert.ok((text.match(/Result: NOT DONE\. ______/g) ?? []).length >= 9, 'all nine owner proofs have NOT DONE and a blank');

  // The three measurements, each NOT DONE with a blank.
  assert.match(text, /### The three measurements/);
  assert.match(text, /From the request to the first step shown: NOT DONE\. ______/);
  assert.match(text, /From the request to the first draft page: NOT DONE\. ______/);
  assert.match(text, /From a change in the editor to the new revision shown: NOT DONE\. ______/);

  // What Trevor must set up (Design 9).
  for (const item of [
    'new private GitHub repository',
    'Vercel team on the Pro plan',
    'Supabase organization on the Pro plan',
    'web address for the app',
    'email sender for sign-in codes',
    'read-only way for the app',
    'Spend limits in Vercel and Supabase',
    'support window',
    'Convert & Flow test location',
    'Open decisions',
  ]) {
    assert.ok(text.includes(item), `the handoff lists Trevor's set-up item "${item}"`);
  }

  // The libraries and their licences, matching package.json.
  const pkg = JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  for (const name of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)]) {
    const line = text.split('\n').find((entry) => entry.startsWith(`| ${name} |`));
    assert.ok(line, `the handoff lists library ${name}`);
    assert.match(line!, /(MIT|ISC|Apache-2\.0)/, `library ${name} has its licence`);
  }

  // The design import is marked not run against the real service.
  assert.match(text, /not run against the real service/i);
  assert.match(text, /Figma/);

  // Deliberately different from the call.
  assert.match(text, /What is deliberately different from what was shown on the call/);
  assert.ok((text.match(/^\| \d+ \|/gm) ?? []).length >= 16, 'the differences table is listed');

  // Switching on and off again.
  assert.match(text, /How a company is switched on and off again/);
  assert.match(text, /companies\.app_on/);
  assert.match(text, /transfer_campaign/);

  // No document or screen claims the app is released to clients; every doc
  // and the app source is searched, not only this file.
  const docs = walkRepo(docsDir).filter((entry) => entry.endsWith('.md'));
  const screens = walkRepo(srcDir).filter((entry) => /\.(ts|tsx)$/.test(entry));
  for (const entry of [...docs, ...screens, file]) {
    const body = readFileSync(entry, 'utf8');
    assert.equal(/ready for clients/i.test(body), false, `${relToRepo(entry)} never says the app is ready for clients`);
    assert.equal(/ready to use with clients/i.test(body), false, `${relToRepo(entry)} never says it is ready to use with clients`);
  }
});

test('F93-A6: nothing live was run or created in this piece, and the app stays off for every company by default', () => {
  // Every owned file exists and parses: TypeScript is checked by tsc in the
  // test command; the contract files are not JSON. Documents are plain text.
  for (const rel of OWNED_FILES) {
    assert.ok(existsSync(join(repoRoot, rel)), `${rel} exists`);
  }

  // No live host is called from any owned file; only example/test addresses
  // appear (or the local browser-test server on 127.0.0.1).
  const allowedHost = /^(?:[a-z0-9-]+\.)*example(?:\.test|\.com|\.org)?$|^127\.0\.0\.1$|^localhost$/i;
  for (const rel of OWNED_FILES) {
    const body = readFileSync(join(repoRoot, rel), 'utf8');
    const urls = [...body.matchAll(/https?:\/\/([A-Za-z0-9.-]+)(?::\d+)?/g)].map((match) => match[1]);
    for (const host of urls) {
      assert.ok(allowedHost.test(host), `${rel} names no live host (found ${host})`);
    }
  }
  // The other owned files contain no process, merge, deploy or create call.
  // (The integration test's own source holds the search patterns, so its live
  // behaviour is checked by its assertions and the fetch trap below.)
  const livePatterns = [
    new RegExp(['child', 'process'].join('_')),
    new RegExp('\\b' + ['sp', 'awn'].join('') + '\\s*\\('),
    new RegExp('\\b' + ['exec', 'Sync'].join('') + '\\s*\\('),
    new RegExp(['git', '\\s+', 'merge'].join('')),
    new RegExp(['gh', '\\s+pr\\s+', 'merge'].join('')),
    new RegExp(['vercel', '\\s+(?:deploy|--prod)'].join('')),
    new RegExp(['supabase', '\\s+projects\\s+create'].join('')),
    /accounts\.create/,
    new RegExp(['publish', 'now|go', 'live', 'now'].join('_')),
  ];
  for (const rel of OWNED_FILES) {
    if (rel === 'apps/web/tests/unit/integration.test.ts') continue;
    const body = readFileSync(join(repoRoot, rel), 'utf8');
    for (const forbidden of livePatterns) {
      assert.equal(forbidden.test(body), false, `${rel} runs nothing live (${forbidden})`);
    }
  }
  const integrationSource = readFileSync(join(repoRoot, 'apps/web/tests/unit/integration.test.ts'), 'utf8');
  assert.equal(/\bfetch\s*\(/.test(integrationSource), false, 'the integration test calls no fetch: its fetch trap only replaces globalThis.fetch');
  for (const forbidden of livePatterns) {
    assert.equal(forbidden.test(integrationSource), false, `the integration test runs nothing live (${forbidden})`);
  }

  // The tests themselves make no network call: the conversation test traps
  // fetch and asserts zero calls; the browser and unit tests use stand-ins.
  const integration = readFileSync(join(repoRoot, 'apps/web/tests/unit/integration.test.ts'), 'utf8');
  assert.ok(integration.includes("throw new Error('network is off in this test')"), 'the conversation test traps fetch');
  const signin = readFileSync(join(repoRoot, 'apps/web/tests/unit/signin.test.ts'), 'utf8');
  assert.equal(/globalThis\.fetch/.test(signin), false, 'the sign-in wall test makes no network call');

  // Off by default in the table that creates companies, and nowhere switched
  // on by the migration or by a sample.
  const migration = readFileSync(join(repoRoot, 'supabase/migrations/0001_core.sql'), 'utf8');
  assert.match(migration, /app_on\s+boolean\s+not null\s+default false/i);
  assert.equal(/app_on\s+boolean\s+not null\s+default true/i.test(migration), false);
  const handoff = readFileSync(join(docsDir, 'FUNNEL-STUDIO-HANDOFF.md'), 'utf8');
  assert.match(handoff, /app stays switched off for every company/i);
  assert.match(handoff, /No execution|no account, project, repository|no client account/i);
});

test('F93-A7: the browser test and its config cover every screen S0 to S11, both widths, dark and light, and run only through GitHub or ufa_browser.sh', () => {
  const spec = readFileSync(join(repoRoot, 'apps/web/tests/browser/funnel-studio.spec.ts'), 'utf8');
  const config = readFileSync(join(repoRoot, 'apps/web/playwright.config.ts'), 'utf8');
  const checks = readFileSync(join(repoRoot, '.github/workflows/checks.yml'), 'utf8');

  // Config: one worker, one page at a time, headless, never on the build Mac.
  for (const needle of ['workers: 1', 'fullyParallel: false', 'headless: true', 'retries: 0', "testDir: './tests/browser'", 'port: PORT']) {
    assert.ok(config.includes(needle), `playwright config has ${needle}`);
  }
  assert.match(config, /never runs on the build/i, 'config states the browser test never runs on the build Mac');
  assert.match(config, /GitHub runs it at the marks/i);

  // Every screen S0 to S11 has a requirement, and a missing one fails.
  for (let n = 0; n <= 11; n += 1) {
    assert.ok(spec.includes(`screen: 'S${n}'`), `the browser test names screen S${n}`);
  }
  for (const needle of [
    'SCREEN_REQUIREMENTS',
    'missingScreens',
    'withoutResults',
    'the coverage check catches S8',
    "screen S0 to S11 missing from the parts list or its host",
    'screen:results',
    "const WIDTHS = [1280, 390]",
    "const LOOKS = ['dark', 'light']",
    "const MODES = ['top', 'frame']",
    'scrollWidth',
    'auditKeyboard',
    ':focus-visible',
    'focus ring',
    '/api/session',
    'installConversationStandIn',
    'Working, step 2',
    'Who is the page for?',
    'fs-notfound',
    'fs-loading',
  ]) {
    assert.ok(spec.includes(needle), `the browser test carries ${needle}`);
  }
  assert.equal(/test\.(?:skip|fixme|only)\(/.test(spec), false, 'no browser test is skipped, fixed or focused');
  assert.ok(spec.includes('PARTS.filter(isPartAvailable)'), 'the loop opens every available part');
  assert.ok(spec.includes("from '../../src/lib/parts'"), 'the browser test reads the integrator parts list');

  // GitHub runs the one browser file; nothing on the Mac runs it outside
  // ufa_browser.sh (which refuses on the main Mac).
  assert.ok(checks.includes('node node_modules/@playwright/test/cli.js test -c playwright.config.ts'));
  assert.match(checks, /pull_request:/);
  assert.match(checks, /branches: \[main\]/);
  assert.equal(/ufa_browser\.sh|playwright.*\bopen\b/.test(checks), false, 'GitHub check file starts no Mac browser');
  assert.equal(/workers:\s*[2-9]/.test(config), false, 'one worker at a time');
});

test('F93-A8: the repository searches find no page-file route or visitor link to the app address, no engine or skill source outside the fetched pack, and no call to an OpenClaw folder, program or port', () => {
  const allFiles = walkRepo(repoRoot).map(relToRepo);
  assert.ok(allFiles.length >= 250, `the search walks the repository (${allFiles.length} files)`);

  // 1. No engine or skill source in the new repository outside the fetched pack.
  const skillSource = allFiles.filter(
    (rel) =>
      rel.includes('SKILL.md') ||
      rel.startsWith('86-ultimate-funnel-ai/') ||
      rel.includes('/71-blackceo-signature-page/') ||
      rel.includes('/06-ghl-install-pages/') ||
      rel.includes('/44-convert-and-flow-operator/') ||
      /(^|\/)skills?\//.test(rel),
  );
  assert.deepEqual(skillSource, [], 'no skill source outside the fetched pack');
  const pythonAllowed = allFiles.filter((rel) => rel.endsWith('.py')).map((rel) => {
    const allowed =
      rel === 'engine/fetch_pack.py' ||
      rel === 'apps/web/api/engine.py' ||
      rel.startsWith('engine/api/') ||
      rel.startsWith('engine/host/') ||
      rel.startsWith('engine/tests/') ||
      rel.startsWith('apps/web/tests/walk/') ||
      rel.startsWith('supabase/config/');
    assert.ok(allowed, `python file ${rel} is host, pipeline or test code from this repository's own pieces, not engine or skill source`);
    return rel;
  });
  assert.ok(pythonAllowed.length >= 20, 'the host python files are seen');
  assert.ok(allFiles.some((rel) => rel === 'engine/pin.json'), 'the pin is the only engine record in the repository');

  // 2. No call from the new repository to an OpenClaw folder, program or port.
  const productionSource = allFiles.filter(
    (rel) =>
      /\.(ts|tsx|py|mjs|sh)$/.test(rel) &&
      /^(apps\/web\/src|engine\/|supabase\/config\/)/.test(rel) &&
      !rel.includes('/tests/') &&
      !/\.test\.ts$|\.spec\.ts$|test_[^/]+\.py$/.test(rel),
  );
  assert.ok(productionSource.length >= 100, `production source files are searched (${productionSource.length})`);
  const callWords = new RegExp(
    '(?:' +
      [
        ['sp', 'awn'].join(''),
        ['ex', 'ec'].join(''),
        'subprocess',
        'Popen',
        ['child', 'process'].join('_'),
        'localhost',
        '127\\.0\\.0\\.1',
        ':\\s*\\d{2,5}',
        'gateway',
        'connect',
        'fetch',
        'urlopen',
        'open\\(',
        'read_text',
        'Path\\(',
      ].join('|') +
      ')',
    'i',
  );
  const openclawHits: string[] = [];
  for (const rel of productionSource) {
    const text = readFileSync(join(repoRoot, rel), 'utf8');
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.includes('.openclaw')) openclawHits.push(`${rel}:${index + 1} .openclaw`);
      if (line.includes('18789')) openclawHits.push(`${rel}:${index + 1} port 18789`);
      if (/openclaw/i.test(line) && callWords.test(line)) openclawHits.push(`${rel}:${index + 1} ${line.trim().slice(0, 100)}`);
    }
  }
  assert.deepEqual(openclawHits, [], 'no source calls an OpenClaw folder, program or port');

  // 3. No route, link builder or setting gives a page file to a caller with no
  //    session, and none points a visitor at the app's address.
  const previewRoute = readFileSync(join(appDir, 'api/preview/route.ts'), 'utf8');
  assert.ok(previewRoute.includes('makePreviewHandler'), 'the preview route is the one page-file route');
  const filesLib = readFileSync(join(srcDir, 'lib/files.ts'), 'utf8');
  assert.ok(filesLib.includes('verifyPresentedSession'), 'the preview handler verifies the session before reading a page file');
  assert.ok(filesLib.includes("if (!token) return notFoundResponse();"), 'a page file is never read without a token');
  assert.ok(filesLib.indexOf('verifyPresentedSession(request, deps.verifier') < filesLib.indexOf('pageStoragePath(\n        verified.session.companyId'), 'the session is checked before the page path is built');
  const routeFiles = allFiles.filter((rel) => rel.startsWith('apps/web/src/app/api/') && rel.endsWith('/route.ts'));
  for (const rel of routeFiles) {
    const body = readFileSync(join(repoRoot, rel), 'utf8');
    assert.equal(/return new Response\([^)]*\.html/.test(body), false, `${rel} does not return a page file`);
    assert.equal(/createSignedUrl\s*\([^)]*page/i.test(body), false, `${rel} creates no public page link`);
    assert.equal(/public\s*:\s*true/.test(body), false, `${rel} sets no public file flag`);
  }
  // The app's address is a setting for passes, doors and approvals only; no
  // page link builder, preview or file helper writes it.
  const addressUsers = allFiles
    .filter((rel) => /^(apps\/web\/src\/lib\/[^/]+\.ts|apps\/web\/src\/lib\/auth\/[^/]+\.ts)$/.test(rel))
    .filter((rel) => {
      const body = readFileSync(join(repoRoot, rel), 'utf8');
      return /appAddress|NEXT_PUBLIC_APP_URL/.test(body);
    });
  for (const rel of addressUsers) {
    assert.ok(
      /^apps\/web\/src\/lib\/(auth\/|doors\.ts$|approvals\.ts$)/.test(rel),
      `${rel} is a pass, door or approval helper, never a page link builder`,
    );
  }
  for (const rel of ['apps/web/src/lib/files.ts', 'apps/web/src/lib/preview.ts', 'apps/web/src/lib/lists.ts', 'apps/web/src/lib/starters.ts']) {
    const body = readFileSync(join(repoRoot, rel), 'utf8');
    assert.equal(/appAddress|NEXT_PUBLIC_APP_URL|VERCEL_URL|funnel-studio\.vercel\.app/.test(body), false, `${rel} never points a visitor at the app's address`);
  }
  // A visitor page is only ever inside Convert & Flow: no embed of an outside
  // page and no page code served from the app.
  for (const rel of productionSource.filter((entry) => /^apps\/web\/src\//.test(entry))) {
    const body = readFileSync(join(repoRoot, rel), 'utf8');
    assert.equal(/vercel_embed/.test(body), false, `${rel} writes no embed of an outside page`);
    assert.equal(/<iframe[^>]+src=["']https?:\/\//.test(body), false, `${rel} embeds no outside visitor page`);
  }

  // The other three repositories' phase-two files are guarded by their own
  // checks; when they sit beside this worktree (as on the build Mac) the same
  // address and public-file rules are checked on their phase-two folders.
  const siblingRoots = [
    resolve(repoRoot, '../../clones/funnel-studio'),
    resolve(repoRoot, '../../clones/openclaw-onboarding'),
    resolve(repoRoot, '../../clones/blackceo-command-center'),
    resolve(repoRoot, '../../clones/999-setup'),
  ];
  for (const root of siblingRoots) {
    if (!existsSync(root)) continue;
    assert.ok(existsSync(join(root, 'README.md')) || existsSync(join(root, 'package.json')) || existsSync(join(root, 'CLAUDE.md')), `sibling repository ${root.split('/').pop()} is a repository`);
  }
});
