import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ChangesBar } from '../../src/components/changes/ChangesBar';
import { SESSION_HEADER, type SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { createInMemoryJobStore } from '../../src/lib/jobs';
import {
  ChangesRefusal,
  buildChangesView,
  changeHref,
  fetchChangesView,
  planUndoLine,
  type ApprovalSource,
  type ChangesDeps,
  type ChangesSource,
} from '../../src/lib/changes';
import { makeChangesRoute, type ChangesRoute } from '../../src/app/api/changes/route';
import * as productionRoute from '../../src/app/api/changes/route';

// ---------------------------------------------------------------------------
// Stand-ins. No test reaches a database, a live service or a browser: the
// change facts, approvals and jobs are in-memory stand-ins, the session
// verifier holds stand-in tokens, and fetch is stubbed where used.
// ---------------------------------------------------------------------------

const APP = 'https://app.example.test';
const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const USER_MEMBER_A = 'a0000000-0000-4000-8000-000000000002';

const CHAT_A = 'c1000009-1111-4000-8000-000000000001';
const CHAT_B = 'c1000009-2222-4000-8000-000000000001';
const CHAT_EMPTY_A = 'c1000009-1111-4000-8000-000000000002';

const SOLO = 'run_a:solo:A';
const QUIZ = 'run_a:quiz:A';

const TOKEN_OWNER_A = 'standin-owner-a';
const TOKEN_OWNER_B = 'standin-owner-b';
const TOKEN_MEMBER_A = 'standin-member-a';
const TOKEN_BAD_CLAIMS = 'standin-bad-claims';

const CLAIMS: Record<string, SessionClaims> = {
  [TOKEN_OWNER_A]: { company_id: COMPANY_A, owner_id: USER_A, role: 'owner', expires_at: '2099-01-01T00:00:00Z' },
  [TOKEN_OWNER_B]: { company_id: COMPANY_B, owner_id: USER_B, role: 'owner', expires_at: '2099-01-01T00:00:00Z' },
  [TOKEN_MEMBER_A]: { company_id: COMPANY_A, owner_id: USER_MEMBER_A, role: 'member', expires_at: '2099-01-01T00:00:00Z' },
  [TOKEN_BAD_CLAIMS]: { company_id: 'company-a', owner_id: 'owner-a', role: 'owner', expires_at: '2099-01-01T00:00:00Z' },
};

const verifier: SessionVerifier = {
  async verify(token: string) {
    const claims = CLAIMS[token];
    return claims ? { ok: true as const, claims } : { ok: false as const };
  },
};

type DecideCall = { companyId: string; ownerId: string; approvalId: string; decision: string };
type AnchorCall = { companyId: string; chatId: string; page: string; revision: number };

class MemoryChangesSource implements ChangesSource {
  private chats = new Map<string, { changes: unknown[]; anchors: Record<string, number> }>();
  anchorCalls: AnchorCall[] = [];

  constructor() {
    this.seed(COMPANY_A, CHAT_A, seededChangesA(), { [SOLO]: 1, [QUIZ]: 1 });
    this.seed(COMPANY_B, CHAT_B, [change(SOLO, 9, 'agent', 'Other company change', '2026-12-23T09:00:00Z')], {});
    this.seed(COMPANY_A, CHAT_EMPTY_A, [], {});
  }

  private key(companyId: string, chatId: string): string {
    return `${companyId}|${chatId}`;
  }

  seed(companyId: string, chatId: string, changes: unknown[], anchors: Record<string, number>): void {
    this.chats.set(this.key(companyId, chatId), {
      changes: JSON.parse(JSON.stringify(changes)) as unknown[],
      anchors: { ...anchors },
    });
  }

  private entry(companyId: string, chatId: string) {
    const found = this.chats.get(this.key(companyId, chatId));
    if (!found) throw new ChangesRefusal('chat_not_found', 'That chat is not in this company.', 404);
    return found;
  }

  async listChanges(companyId: string, chatId: string): Promise<unknown[]> {
    return JSON.parse(JSON.stringify(this.entry(companyId, chatId).changes)) as unknown[];
  }

  async anchors(companyId: string, chatId: string): Promise<Record<string, number>> {
    return { ...this.entry(companyId, chatId).anchors };
  }

  async setAnchor(companyId: string, chatId: string, page: string, revision: number): Promise<void> {
    this.entry(companyId, chatId).anchors[page] = revision;
    this.anchorCalls.push({ companyId, chatId, page, revision });
  }

  anchorOf(companyId: string, chatId: string, page: string): number {
    return this.chats.get(this.key(companyId, chatId))?.anchors[page] ?? 0;
  }
}

class MemoryApprovals implements ApprovalSource {
  private approvals = new Map<string, Record<string, unknown>[]>();
  decideCalls: DecideCall[] = [];

  constructor() {
    this.approvals.set(`${COMPANY_A}|${CHAT_A}`, seededApprovalsA().map((a) => ({ ...a })));
    this.approvals.set(`${COMPANY_B}|${CHAT_B}`, []);
    this.approvals.set(`${COMPANY_A}|${CHAT_EMPTY_A}`, []);
  }

  private list(companyId: string, chatId: string): Record<string, unknown>[] {
    return this.approvals.get(`${companyId}|${chatId}`) ?? [];
  }

  async listApprovals(companyId: string, chatId: string): Promise<unknown[]> {
    return JSON.parse(JSON.stringify(this.list(companyId, chatId))) as unknown[];
  }

  async decideApproval(
    companyId: string,
    ownerId: string,
    approvalId: string,
    decision: 'approved' | 'changes_requested',
  ): Promise<unknown> {
    this.decideCalls.push({ companyId, ownerId, approvalId, decision });
    for (const list of this.approvals.values()) {
      const found = list.find((a) => a.approval_id === approvalId);
      if (!found) continue;
      if (found.status !== 'pending') return JSON.parse(JSON.stringify(found)) as unknown;
      found.status = decision;
      found.decided_by = { kind: 'owner', id: ownerId };
      found.decided_at = '2026-12-23T12:00:00Z';
      found.decided_in = 'app';
      return JSON.parse(JSON.stringify(found)) as unknown;
    }
    throw new ChangesRefusal('approval_not_found', 'That approval is not in this company.', 404);
  }

  statusOf(approvalId: string): string | null {
    for (const list of this.approvals.values()) {
      const found = list.find((a) => a.approval_id === approvalId);
      if (found) return String(found.status);
    }
    return null;
  }

  setStatus(approvalId: string, status: string): void {
    for (const list of this.approvals.values()) {
      const found = list.find((a) => a.approval_id === approvalId);
      if (found) found.status = status;
    }
  }
}

function change(page: string, revision: number, by: string, description: string, at: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { page, revision, by, description, at, ...extra };
}

function seededChangesA(): unknown[] {
  return [
    change(SOLO, 1, 'agent', 'Started the page', '2026-12-23T08:00:00Z'),
    change(SOLO, 2, 'owner_chat', 'Asked for a new headline', '2026-12-23T08:10:00Z'),
    change(SOLO, 3, 'owner_app', 'Moved the pictures section up', '2026-12-23T08:20:00Z'),
    change(SOLO, 4, 'agent', 'Changed the headline words', '2026-12-23T08:30:00Z'),
    change(QUIZ, 1, 'agent', 'Made the quiz draft', '2026-12-23T08:05:00Z'),
    change(QUIZ, 2, 'owner_app', 'Changed a question', '2026-12-23T08:40:00Z'),
  ];
}

function approval(id: string, status: string, objectPage: string, objectRevision: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const decided = status !== 'pending';
  return {
    approval_id: id,
    company_id: COMPANY_A,
    location_id: 'location_demo',
    run_id: 'run_a',
    request: {
      kind: 'publish',
      action: 'page.publish',
      object: { kind: 'page', id: objectPage, revision: objectRevision },
      plan: `${id} plan words`,
      audience: 'Solo owners',
      amount: null,
      expires_at: '2099-01-01T00:00:00Z',
      undo: 'The page goes back to a draft and the live page is restored.',
    },
    status,
    decided_by: decided ? { kind: 'owner', id: USER_A } : null,
    decided_at: decided ? '2026-12-23T07:00:00Z' : null,
    decided_in: decided ? 'chat' : null,
    publish_detail: null,
    ...extra,
  };
}

function seededApprovalsA(): Record<string, unknown>[] {
  return [
    approval('approval_demo_1', 'pending', SOLO, 4, {
      request: {
        kind: 'publish',
        action: 'page.publish',
        object: { kind: 'page', id: SOLO, revision: 4 },
        plan: 'Publish both versions for solo owners, with an even split.',
        audience: 'Solo owners who clicked the ad',
        amount: null,
        expires_at: '2099-01-01T00:00:00Z',
        undo: 'The page goes back to a draft and the live page is restored.',
      },
      publish_detail: {
        pages: [
          {
            page_id: 'run_a:solo',
            page_name: 'Solo owners page',
            address: 'https://www.example.com/solo',
            split: 'Even split, 50 percent each',
            versions: [],
          },
        ],
      },
    }),
    approval('approval_demo_2', 'approved', QUIZ, 1),
    approval('approval_demo_3', 'pending', 'run_other:elsewhere:A', 1),
    approval('approval_demo_4', 'changes_requested', SOLO, 2),
  ];
}

type Harness = {
  source: MemoryChangesSource;
  approvals: MemoryApprovals;
  jobs: ReturnType<typeof createInMemoryJobStore>;
  deps: ChangesDeps;
  route: ChangesRoute;
};

function harness(): Harness {
  const source = new MemoryChangesSource();
  const approvals = new MemoryApprovals();
  const jobs = createInMemoryJobStore({
    companies: [
      { company_id: COMPANY_A, app_on: true },
      { company_id: COMPANY_B, app_on: true },
    ],
  });
  const deps: ChangesDeps = { source, approvals, jobs, now: () => new Date('2026-12-23T12:00:00Z') };
  const route = makeChangesRoute(() => ({ verifier, build: () => deps }));
  return { source, approvals, jobs, deps, route };
}

async function get(route: ChangesRoute, token: string | null, chatId: string): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token) headers[SESSION_HEADER] = token;
  const response = await route.GET(new Request(`${APP}/api/changes?chat_id=${encodeURIComponent(chatId)}`, { method: 'GET', headers }));
  return { status: response.status, json: await response.json() };
}

async function post(route: ChangesRoute, token: string | null, body: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (token) headers[SESSION_HEADER] = token;
  const response = await route.POST(
    new Request(`${APP}/api/changes`, { method: 'POST', headers, body: JSON.stringify(body) }),
  );
  return { status: response.status, json: await response.json() };
}

async function queuedCommands(h: Harness): Promise<Array<{ command: any; request_key: string }>> {
  const jobs = await h.jobs.listJobs({ company_id: COMPANY_A });
  return jobs.map((job) => ({
    command: (job.payload as { command?: unknown }).command as { name: string; input: any },
    request_key: job.request_key,
  }));
}

// ---------------------------------------------------------------------------
// F79-A1 — count and list equal the stored changes since the last accept or
// discard, grouped by item, each line opening what it names.
// ---------------------------------------------------------------------------

test('F79-A1: the view counts stored changes since the anchor, grouped by item', async () => {
  const h = harness();
  const { status, json } = await get(h.route, TOKEN_OWNER_A, CHAT_A);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  const view = json.view;
  assert.equal(view.count, 3);
  assert.equal(view.item_count, 2);
  assert.deepEqual(
    view.lines.map((l: any) => `${l.page}|${l.revision}`),
    [`${SOLO}|3`, `${SOLO}|4`, `${QUIZ}|2`],
  );
  assert.deepEqual(view.groups.map((g: any) => g.page), [SOLO, QUIZ]);
  assert.equal(view.groups[0].anchor_revision, 1);
  assert.equal(view.groups[0].current_revision, 4);
  assert.equal(view.groups[1].current_revision, 2);
  assert.deepEqual(view.drafts.map((l: any) => `${l.page}|${l.revision}`), [`${QUIZ}|2`]);
  assert.deepEqual(view.go_live_lines.map((l: any) => `${l.page}|${l.revision}`), [`${SOLO}|3`, `${SOLO}|4`]);
  assert.deepEqual(view.go_live.map((item: any) => item.approval_id), ['approval_demo_1']);
  // Accepted earlier work (solo rev1 at the anchor, quiz rev1) is not listed.
  assert.ok(!view.lines.some((l: any) => l.revision === 1));
});

test('F79-A1: normalization maps makers, drops undo-record lines, dedupes revisions', () => {
  const view = buildChangesView({
    companyId: COMPANY_A,
    chatId: CHAT_A,
    changes: [
      change('run_a:new:A', 1, 'owner_chat', 'Asked for the page', '2026-12-23T08:00:00Z'),
      change('run_a:new:A', 1, 'owner_chat', 'Asked for the page', '2026-12-23T08:00:00Z'),
      change('run_a:new:A', 2, 'owner_app', 'Restored revision 1 as revision 2', '2026-12-23T08:10:00Z', { change_kind: 'restore' }),
      change('run_a:new:A', 3, 'agent', 'Changed the words', '2026-12-23T08:20:00Z'),
      { nope: true },
    ],
    approvals: [],
    anchors: {},
  });
  assert.equal(view.count, 2);
  assert.deepEqual(view.lines.map((l) => l.revision), [1, 3]);
  assert.equal(view.lines[0].maker, 'you');
  assert.equal(view.lines[0].maker_by, 'owner_chat');
  assert.equal(view.lines[1].maker, 'agent');
  assert.equal(view.groups[0].current_revision, 3);
  assert.equal(changeHref('run-a:solo:A'), '/p/run-a%3Asolo%3AA');
});

// ---------------------------------------------------------------------------
// F79-A5 and F79-A6 (drawn part) — keyboard reach, live count, maker marks,
// both list headings, and each line opening what it names.
// ---------------------------------------------------------------------------

test('F79-A5/A6: the bar announces its count, is reachable in order, marks makers', () => {
  const view = buildChangesView({
    companyId: COMPANY_A,
    chatId: CHAT_A,
    changes: seededChangesA(),
    approvals: seededApprovalsA(),
    anchors: { [SOLO]: 1, [QUIZ]: 1 },
  });
  const html = renderToStaticMarkup(createElement(ChangesBar, { chat_id: CHAT_A, changes: view, initial_open: true }));
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('3 changes across 2 items'));
  assert.ok(html.includes('Drafts, nothing live'));
  assert.ok(html.includes('Needs your yes, goes live'));
  assert.ok(html.includes('Moved the pictures section up'));
  assert.ok(html.includes('Changed the headline words'));
  assert.ok(html.includes('Changed a question'));
  assert.ok(html.includes('>agent<'));
  assert.ok(html.includes('>you<'));
  assert.ok(html.includes('href="/p/run_a%3Asolo%3AA"'));
  assert.ok(html.includes('aria-label="Undo: Changed the headline words"'));
  assert.ok(!/tabindex="[1-9]/.test(html), 'no positive tabindex breaks reading order');
  const toggleAt = html.indexOf('the changes list (');
  const discardAt = html.indexOf('>Discard<');
  const acceptAt = html.indexOf('>Accept<');
  assert.ok(toggleAt >= 0 && discardAt > toggleAt && acceptAt > discardAt, 'controls follow reading order');
  // The go-live approval's own words are in the list.
  assert.ok(html.includes('Publish both versions for solo owners, with an even split.'));
  assert.ok(html.includes('https://www.example.com/solo'));
});

test('F79-A5: an empty chat draws no bar but keeps the live count', () => {
  const view = buildChangesView({ companyId: COMPANY_A, chatId: CHAT_EMPTY_A, changes: [], approvals: [], anchors: {} });
  const html = renderToStaticMarkup(createElement(ChangesBar, { chat_id: CHAT_EMPTY_A, changes: view }));
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('0 changes across 0 items'));
  assert.ok(!html.includes('>Accept<'));
});

// ---------------------------------------------------------------------------
// F79-A2 — accept never goes live without the sheet's confirmation; each
// go-live item is decided once by the signed-in owner through the approvals
// path.
// ---------------------------------------------------------------------------

test('F79-A2: unconfirmed accept decides nothing; confirmed accept decides each go-live approval once', async () => {
  const h = harness();
  const before = await get(h.route, TOKEN_OWNER_A, CHAT_A);
  const words = before.json.view.go_live[0].words as string[];
  assert.ok(words.some((w) => w.includes('Publish both versions')));
  assert.ok(words.some((w) => w.includes('https://www.example.com/solo')));
  assert.ok(words.some((w) => w.includes('Even split')));

  const refused = await post(h.route, TOKEN_OWNER_A, { action: 'accept', chat_id: CHAT_A, confirmed: false });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.refusal, 'confirmation_required');
  assert.equal(h.approvals.decideCalls.length, 0);
  assert.equal(h.source.anchorCalls.length, 0);
  assert.equal((await queuedCommands(h)).length, 0);
  assert.equal(h.approvals.statusOf('approval_demo_1'), 'pending');

  const accepted = await post(h.route, TOKEN_OWNER_A, { action: 'accept', chat_id: CHAT_A, confirmed: true });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json.decided, ['approval_demo_1']);
  assert.deepEqual(h.approvals.decideCalls, [
    { companyId: COMPANY_A, ownerId: USER_A, approvalId: 'approval_demo_1', decision: 'approved' },
  ]);
  assert.equal(h.approvals.statusOf('approval_demo_1'), 'approved');
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_A, SOLO), 4);
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_A, QUIZ), 2);
  assert.equal(accepted.json.view.count, 0);
  assert.equal((await queuedCommands(h)).length, 0, 'accept queues no undo');

  const again = await post(h.route, TOKEN_OWNER_A, { action: 'accept', chat_id: CHAT_A, confirmed: true });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json.decided, []);
  assert.equal(h.approvals.decideCalls.length, 1, 'a second accept decides nothing twice');
});

test('F79-A2: only the signed-in owner accepts; a member is refused with nothing decided', async () => {
  const h = harness();
  const member = await post(h.route, TOKEN_MEMBER_A, { action: 'accept', chat_id: CHAT_A, confirmed: true });
  assert.equal(member.status, 403);
  assert.equal(member.json.refusal, 'owner_only');
  assert.equal(h.approvals.decideCalls.length, 0);
  assert.equal(h.source.anchorCalls.length, 0);
});

// ---------------------------------------------------------------------------
// F79-A3 — discard queues one undo per page to before the changes, answers
// each still-open request with request_changes, touches no decided one, and
// leaves earlier accepted work untouched.
// ---------------------------------------------------------------------------

test('F79-A3: discard queues one restore per page and refuses only the still-open approval', async () => {
  const h = harness();
  const refused = await post(h.route, TOKEN_OWNER_A, { action: 'discard', chat_id: CHAT_A, confirmed: false });
  assert.equal(refused.status, 409);
  assert.equal((await queuedCommands(h)).length, 0);
  assert.equal(h.approvals.decideCalls.length, 0);

  const discarded = await post(h.route, TOKEN_OWNER_A, { action: 'discard', chat_id: CHAT_A, confirmed: true });
  assert.equal(discarded.status, 200);
  const queued = await queuedCommands(h);
  assert.equal(queued.length, 2, 'one undo per changed page, not per line');
  const byPage = new Map(queued.map((q) => [q.command.input.page, q.command]));
  assert.deepEqual(byPage.get(SOLO), {
    name: 'page.restore_revision',
    input: { page: SOLO, revision: 4, block_id: 'page', target_revision: 1 },
  });
  assert.deepEqual(byPage.get(QUIZ), {
    name: 'page.restore_revision',
    input: { page: QUIZ, revision: 2, block_id: 'page', target_revision: 1 },
  });
  assert.deepEqual(discarded.json.refused_approvals, ['approval_demo_1']);
  assert.deepEqual(h.approvals.decideCalls, [
    { companyId: COMPANY_A, ownerId: USER_A, approvalId: 'approval_demo_1', decision: 'changes_requested' },
  ]);
  assert.equal(h.approvals.statusOf('approval_demo_1'), 'changes_requested');
  assert.equal(h.approvals.statusOf('approval_demo_2'), 'approved', 'decided in chat, untouched');
  assert.equal(h.approvals.statusOf('approval_demo_4'), 'changes_requested', 'decided in chat, untouched');
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_A, SOLO), 4);
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_A, QUIZ), 2);
  assert.equal(discarded.json.view.count, 0);

  const again = await post(h.route, TOKEN_OWNER_A, { action: 'discard', chat_id: CHAT_A, confirmed: true });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json.queued, []);
  assert.equal((await queuedCommands(h)).length, 2, 'a repeat discard queues nothing new');
  assert.equal(h.approvals.decideCalls.length, 1);
});

test('F79-A3: a page new in these changes has nothing to go back to and stays listed', async () => {
  const h = harness();
  h.source.seed(COMPANY_A, CHAT_EMPTY_A, [change('run_a:starter:A', 1, 'agent', 'Made a starter page', '2026-12-23T09:00:00Z')], {});
  const discarded = await post(h.route, TOKEN_OWNER_A, { action: 'discard', chat_id: CHAT_EMPTY_A, confirmed: true });
  assert.equal(discarded.status, 200);
  assert.deepEqual(discarded.json.queued, []);
  assert.equal(discarded.json.cannot_undo.length, 1);
  assert.equal(discarded.json.cannot_undo[0].page, 'run_a:starter:A');
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_EMPTY_A, 'run_a:starter:A'), 0, 'not quietly accepted');
  assert.equal(discarded.json.view.count, 1);
});

// ---------------------------------------------------------------------------
// F79-A4 — a change already accepted or approved in chat or Telegram is not
// listed again and cannot be decided twice.
// ---------------------------------------------------------------------------

test('F79-A4: decided-in-chat lines are absent and never decided again', async () => {
  const h = harness();
  const { json } = await get(h.route, TOKEN_OWNER_A, CHAT_A);
  // quiz rev1 was approved in chat (approval_demo_2); solo rev2 was answered
  // with changes requested in chat (approval_demo_4).
  assert.ok(!json.view.lines.some((l: any) => l.page === QUIZ && l.revision === 1));
  assert.ok(!json.view.lines.some((l: any) => l.page === SOLO && l.revision === 2));

  await post(h.route, TOKEN_OWNER_A, { action: 'discard', chat_id: CHAT_A, confirmed: true });
  const decidedIds = h.approvals.decideCalls.map((c) => c.approvalId);
  assert.deepEqual(decidedIds, ['approval_demo_1']);
});

test('F79-A4: a go-live approval already approved means no go-live section and no decision', async () => {
  const h = harness();
  h.approvals.setStatus('approval_demo_1', 'approved');
  const { json } = await get(h.route, TOKEN_OWNER_A, CHAT_A);
  assert.equal(json.view.count, 1, 'only the quiz draft line remains undecided');
  assert.deepEqual(json.view.go_live, []);
  const accepted = await post(h.route, TOKEN_OWNER_A, { action: 'accept', chat_id: CHAT_A, confirmed: true });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json.decided, []);
  assert.equal(h.approvals.decideCalls.length, 0);
});

// ---------------------------------------------------------------------------
// F79-A6 — undo one line through F69, naming later lines of the same page
// beforehand, touching no other page.
// ---------------------------------------------------------------------------

test('F79-A6: undo one line restores its page to before the line and names what goes with it', async () => {
  const h = harness();
  const refused = await post(h.route, TOKEN_OWNER_A, {
    action: 'undo_line', chat_id: CHAT_A, page: SOLO, revision: 3, confirmed: false,
  });
  assert.equal(refused.status, 409);
  assert.equal((await queuedCommands(h)).length, 0);

  const undone = await post(h.route, TOKEN_OWNER_A, {
    action: 'undo_line', chat_id: CHAT_A, page: SOLO, revision: 3, confirmed: true,
  });
  assert.equal(undone.status, 200);
  assert.equal(undone.json.target_revision, 2);
  assert.deepEqual(undone.json.later_lines.map((l: any) => l.description), ['Changed the headline words']);
  const queued = await queuedCommands(h);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].command, {
    name: 'page.restore_revision',
    input: { page: SOLO, revision: 4, block_id: 'page', target_revision: 2 },
  });
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_A, QUIZ), 1, 'no other page is touched');
  assert.equal(h.source.anchorOf(COMPANY_A, CHAT_A, SOLO), 4);
  assert.equal(undone.json.view.count, 1, 'the quiz draft line is all that remains');
  assert.equal(undone.json.view.lines[0].page, QUIZ);
  // The still-open publish approval covered the lines that went with it.
  assert.deepEqual(undone.json.refused_approvals, ['approval_demo_1']);
});

test('F79-A6: undoing a missing line or a creation line is refused with nothing queued', async () => {
  const h = harness();
  const missing = await post(h.route, TOKEN_OWNER_A, {
    action: 'undo_line', chat_id: CHAT_A, page: SOLO, revision: 9, confirmed: true,
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.refusal, 'change_not_found');
  assert.equal((await queuedCommands(h)).length, 0);

  const view = buildChangesView({
    companyId: COMPANY_A,
    chatId: CHAT_A,
    changes: [change('run_a:starter:A', 1, 'agent', 'Made a starter page', '2026-12-23T09:00:00Z')],
    approvals: [],
    anchors: {},
  });
  assert.throws(
    () => planUndoLine(view, 'run_a:starter:A', 1),
    (error: unknown) => error instanceof ChangesRefusal && error.refusal === 'cannot_undo' && error.status === 409,
  );
});

// ---------------------------------------------------------------------------
// F79-A5 — the route refuses a caller who is not signed in, and never shows
// another company's changes.
// ---------------------------------------------------------------------------

test('F79-A5: every handler refuses an unsigned or badly claimed caller before touching data', async () => {
  const h = harness();
  for (const token of [null, 'standin-unknown', TOKEN_BAD_CLAIMS]) {
    const got = await get(h.route, token, CHAT_A);
    assert.equal(got.status, 401, `GET token ${String(token)}`);
    assert.equal(got.json.view, undefined);
    const posted = await post(h.route, token, { action: 'accept', chat_id: CHAT_A, confirmed: true });
    assert.equal(posted.status, 401, `POST token ${String(token)}`);
    assert.equal(posted.json.view, undefined);
  }
  assert.equal(h.approvals.decideCalls.length, 0);
  assert.equal(h.source.anchorCalls.length, 0);
  assert.equal((await queuedCommands(h)).length, 0);

  // The exported production route files refuse anonymous callers too.
  const prodGet = await productionRoute.GET(new Request(`${APP}/api/changes?chat_id=${CHAT_A}`));
  assert.equal(prodGet.status, 401);
  const prodPost = await productionRoute.POST(
    new Request(`${APP}/api/changes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'accept', chat_id: CHAT_A, confirmed: true }),
    }),
  );
  assert.equal(prodPost.status, 401);
});

test('F79-A5: another company\'s chat is not found and its changes never appear', async () => {
  const h = harness();
  const cross = await get(h.route, TOKEN_OWNER_B, CHAT_A);
  assert.equal(cross.status, 404);
  assert.equal(cross.json.refusal, 'chat_not_found');
  assert.equal(cross.json.view, undefined);

  const own = await get(h.route, TOKEN_OWNER_B, CHAT_B);
  assert.equal(own.status, 200);
  assert.equal(own.json.view.count, 1);
  assert.equal(own.json.view.lines[0].description, 'Other company change');

  const crossPost = await post(h.route, TOKEN_OWNER_B, { action: 'discard', chat_id: CHAT_A, confirmed: true });
  assert.equal(crossPost.status, 404);
  assert.equal(h.approvals.decideCalls.length, 0);
});

test('F79-A5: malformed requests are refused with nothing decided or queued', async () => {
  const h = harness();
  const noChat = await h.route.GET(new Request(`${APP}/api/changes`, { headers: { [SESSION_HEADER]: TOKEN_OWNER_A } }));
  assert.equal(noChat.status, 400);
  const unknownField = await post(h.route, TOKEN_OWNER_A, { action: 'accept', chat_id: CHAT_A, confirmed: true, company_id: COMPANY_B });
  assert.equal(unknownField.status, 400);
  const unknownAction = await post(h.route, TOKEN_OWNER_A, { action: 'approve_all', chat_id: CHAT_A, confirmed: true });
  assert.equal(unknownAction.status, 400);
  assert.equal(h.approvals.decideCalls.length, 0);
  assert.equal((await queuedCommands(h)).length, 0);
});

test('F79 client: fetchChangesView reads the route answer through the view shape', async () => {
  const view = buildChangesView({ companyId: COMPANY_A, chatId: CHAT_EMPTY_A, changes: [], approvals: [], anchors: {} });
  const original = globalThis.fetch;
  let seenPath = '';
  globalThis.fetch = async (input: unknown) => {
    seenPath = String(input);
    return new Response(JSON.stringify({ ok: true, view }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const loaded = await fetchChangesView(CHAT_EMPTY_A);
    assert.equal(loaded.count, 0);
    assert.ok(seenPath.startsWith('/api/changes?chat_id='));
  } finally {
    globalThis.fetch = original;
  }
});
