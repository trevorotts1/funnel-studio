import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { BrainScreen, type BrainScreenProps } from '../../src/components/brain/BrainScreen';
import {
  BRAIN_NOTES_ROUTE,
  BRAIN_ROUTE,
  BRAIN_SUGGESTIONS_ACCEPT_ROUTE,
  BRAIN_TABS,
  LINK_STATE_WORDS,
  MEMORY_BACKGROUND_MAX_CHARS,
  MEMORY_BLOCKS,
  NOTE_SCOPE_LABEL,
  NOTE_TEXT_MAX,
  READY_SENTENCES,
  acceptBrainNoteSuggestion,
  acceptNoteSuggestion,
  capabilityToolState,
  composeMessageWithMemory,
  createBrainNote,
  deleteBrainNote,
  deriveBrainTools,
  fetchBrainSnapshot,
  figmaToolState,
  filterBrainTools,
  integrationToolState,
  linkActionForTool,
  makeNoteSuggestion,
  memoryBackground,
  normalizeBrainTab,
  normalizeNoteScope,
  normalizeNoteText,
  noteSuggestionId,
  notesForBackground,
  noteViewFromRow,
  nothingLinked,
  parseBrainSnapshot,
  parseNoteView,
  readySentenceForTool,
  stepBrainTab,
  updateBrainNote,
  type BrainConnectionsInput,
  type BrainToolView,
  type CapabilityReport,
  type NoteView,
} from '../../src/lib/brain';
import { SESSION_COOKIE, SESSION_HEADER, encodeSessionCookie, type SessionClaims } from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { StoreRefusal, type StoreSession } from '../../src/lib/store';
import {
  makeBrainHandlers,
  type BrainHandlers,
  type BrainNoteRow,
  type BrainStore,
  type NoteRouteContext,
} from '../../src/app/api/brain/route-factory';
import * as brainRoute from '../../src/app/api/brain/route';
import * as notesRoute from '../../src/app/api/brain/notes/route';
import * as noteItemRoute from '../../src/app/api/brain/notes/[noteId]/route';
import * as suggestionsRoute from '../../src/app/api/brain/suggestions/route';
import * as acceptRoute from '../../src/app/api/brain/suggestions/accept/route';

const APP = 'https://app.example.test';
const NOW_ISO = '2026-12-23T12:00:00Z';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_A2 = 'a0000000-0000-4000-8000-000000000002';
const USER_MEMBER = 'a0000000-0000-4000-8000-000000000003';
const USER_SUPPORT = 'a0000000-0000-4000-8000-000000000004';
const USER_B = 'b0000000-0000-4000-8000-000000000001';

const TOKEN_OWNER_A = 'standin-session-owner-a';
const TOKEN_OWNER_A2 = 'standin-session-owner-a2';
const TOKEN_MEMBER_A = 'standin-session-member-a';
const TOKEN_SUPPORT_A = 'standin-session-support-a';
const TOKEN_OWNER_B = 'standin-session-owner-b';
const TOKEN_BAD_CLAIMS = 'standin-session-not-uuid';

// ---------------------------------------------------------------------------
// Stand-ins. No test reaches a database, a live service or a browser.
// ---------------------------------------------------------------------------

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, companyId: string, ownerId: string, role = 'owner'): void {
    this.tokens.set(token, {
      company_id: companyId,
      owner_id: ownerId,
      role: role as SessionClaims['role'],
      expires_at: '2026-12-23T13:00:00Z',
      app_on: true,
    });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

type FakeCall = { op: string; company: string; id?: string; payload?: unknown };

class FakeNotesDb {
  rows: BrainNoteRow[] = [];
  calls: FakeCall[] = [];
  private nextId = 1;

  seed(companyId: string, scope: 'me' | 'company', text: string, authorId: string, createdAt = NOW_ISO): BrainNoteRow {
    const row: BrainNoteRow = {
      id: `note_${String(this.nextId).padStart(4, '0')}`,
      company_id: companyId,
      scope,
      text,
      author_id: authorId,
      created_at: createdAt,
      updated_at: createdAt,
    };
    this.nextId += 1;
    this.rows.push(row);
    return { ...row };
  }

  private copy(row: BrainNoteRow): BrainNoteRow {
    return { ...row };
  }

  storeFor(session: StoreSession): BrainStore {
    const company = session.companyId;
    const user = session.userId;
    const db = this;
    return {
      async listNotes() {
        db.calls.push({ op: 'listNotes', company });
        return db.rows
          .filter((row) => row.company_id === company)
          .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1))
          .map((row) => db.copy(row));
      },
      async getNote(noteId) {
        db.calls.push({ op: 'getNote', company, id: noteId });
        const row = db.rows.find((item) => item.id === noteId && item.company_id === company);
        if (!row) throw new StoreRefusal(`note ${noteId} is not in this company`, 'note', noteId);
        return db.copy(row);
      },
      async createNote(input) {
        db.calls.push({ op: 'createNote', company, payload: { ...input } });
        if (input.scope !== 'me' && input.scope !== 'company') {
          throw new StoreRefusal('note scope must be me or company', 'note');
        }
        if (typeof input.text !== 'string' || input.text.length < 1 || input.text.length > NOTE_TEXT_MAX) {
          throw new StoreRefusal('note text must be 1 to 500 characters', 'note');
        }
        const row: BrainNoteRow = {
          id: `note_${String(db.nextId).padStart(4, '0')}`,
          company_id: company,
          scope: input.scope,
          text: input.text,
          author_id: user,
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        };
        db.nextId += 1;
        db.rows.push(row);
        return db.copy(row);
      },
      async updateNote(noteId, patch) {
        db.calls.push({ op: 'updateNote', company, id: noteId, payload: { ...patch } });
        const row = db.rows.find((item) => item.id === noteId && item.company_id === company);
        if (!row) throw new StoreRefusal(`note ${noteId} is not in this company`, 'note', noteId);
        if (patch.text !== undefined) {
          if (typeof patch.text !== 'string' || patch.text.length < 1 || patch.text.length > NOTE_TEXT_MAX) {
            throw new StoreRefusal('note text must be 1 to 500 characters', 'note');
          }
          row.text = patch.text;
        }
        row.updated_at = NOW_ISO;
        return db.copy(row);
      },
      async deleteNote(noteId) {
        db.calls.push({ op: 'deleteNote', company, id: noteId });
        const index = db.rows.findIndex((item) => item.id === noteId && item.company_id === company);
        if (index === -1) throw new StoreRefusal(`note ${noteId} is not in this company`, 'note', noteId);
        db.rows.splice(index, 1);
      },
    };
  }

  writes(): FakeCall[] {
    return this.calls.filter((call) => call.op === 'createNote' || call.op === 'updateNote' || call.op === 'deleteNote');
  }
}

type Harness = {
  db: FakeNotesDb;
  verifier: StandInVerifier;
  handlers: BrainHandlers;
  connections: { value: BrainConnectionsInput };
};

function harness(connections: BrainConnectionsInput = {}): Harness {
  const db = new FakeNotesDb();
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_OWNER_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_OWNER_A2, COMPANY_A, USER_A2, 'owner');
  verifier.register(TOKEN_MEMBER_A, COMPANY_A, USER_MEMBER, 'member');
  verifier.register(TOKEN_SUPPORT_A, COMPANY_A, USER_SUPPORT, 'support');
  verifier.register(TOKEN_OWNER_B, COMPANY_B, USER_B, 'owner');
  verifier.register(TOKEN_BAD_CLAIMS, 'company-a', 'owner-a', 'owner');
  const holder = { value: connections };
  const handlers = makeBrainHandlers(() => ({
    verifier,
    storeFor: (session) => db.storeFor(session),
    connectionsFor: () => holder.value,
  }));
  return { db, verifier, handlers, connections: holder };
}

function makeRequest(
  method: string,
  path: string,
  options: { token?: string; cookie?: string; frame?: boolean; body?: unknown; rawBody?: string } = {},
): Request {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.frame) headers['x-fs-frame'] = '1';
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers['content-type'] = 'application/json';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return new Request(`${APP}${path}`, { method, headers, body });
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function noteParams(noteId: string): NoteRouteContext {
  return { params: Promise.resolve({ noteId }) };
}

function renderBrain(props: BrainScreenProps = {}): string {
  return renderToStaticMarkup(createElement(BrainScreen, props));
}

function defaultTools(): BrainToolView[] {
  return deriveBrainTools();
}

function toolNamed(tools: readonly BrainToolView[], name: string): BrainToolView {
  const found = tools.find((tool) => tool.tool_name === name);
  assert.ok(found, `tool ${name} exists`);
  return found;
}

function capabilityReport(
  operations: Array<{
    operation: string;
    state: 'available' | 'blocked' | 'stale' | 'unknown';
    next_step?: string | null;
    last_proof_at?: string | null;
  }>,
  extra: Partial<CapabilityReport> = {},
): CapabilityReport {
  return {
    client_id: 'company_demo',
    location_id: 'location_demo',
    binding_id: 'binding_demo',
    checked_at: NOW_ISO,
    operations: operations.map((operation) => ({
      operation: operation.operation,
      state: operation.state,
      last_proof_at: operation.last_proof_at ?? null,
      next_step: operation.next_step ?? null,
    })),
    domain: { connected: 'yes', how_read: 'Read from the funnel record for this location.', next_step: null },
    app: { turned_on: true, open_path: '/' },
    command_center: 'available',
    missing_prerequisites: [],
    flags: [],
    ...extra,
  };
}

const EMPTY_SNAPSHOT = { tools: [], notes: [] as NoteView[] };

// ---------------------------------------------------------------------------
// F86-A1 — four tabs in order, reachable by keyboard; tabs not folded in say so.
// ---------------------------------------------------------------------------

test('F86-A1: four tabs in the order Connections, Skills, Knowledge, Memory, each reachable by keyboard', () => {
  assert.deepEqual(
    BRAIN_TABS.map((tab) => tab.id),
    ['connections', 'skills', 'knowledge', 'memory'],
  );
  assert.deepEqual(
    BRAIN_TABS.map((tab) => tab.label),
    ['Connections', 'Skills', 'Knowledge', 'Memory'],
  );

  assert.equal(normalizeBrainTab('connections'), 'connections');
  assert.equal(normalizeBrainTab('skills'), 'skills');
  assert.equal(normalizeBrainTab('knowledge'), 'knowledge');
  assert.equal(normalizeBrainTab('memory'), 'memory');
  assert.equal(normalizeBrainTab('connectors'), 'connections');
  assert.equal(normalizeBrainTab(null), 'connections');
  assert.equal(normalizeBrainTab(undefined), 'connections');

  assert.equal(stepBrainTab('connections', 'ArrowRight'), 'skills');
  assert.equal(stepBrainTab('skills', 'ArrowRight'), 'knowledge');
  assert.equal(stepBrainTab('knowledge', 'ArrowRight'), 'memory');
  assert.equal(stepBrainTab('memory', 'ArrowRight'), 'connections');
  assert.equal(stepBrainTab('connections', 'ArrowLeft'), 'memory');
  assert.equal(stepBrainTab('memory', 'ArrowLeft'), 'knowledge');
  assert.equal(stepBrainTab('knowledge', 'ArrowLeft'), 'skills');
  assert.equal(stepBrainTab('skills', 'ArrowLeft'), 'connections');
  assert.equal(stepBrainTab('memory', 'Home'), 'connections');
  assert.equal(stepBrainTab('connections', 'End'), 'memory');
  assert.equal(stepBrainTab('connections', 'Escape'), null);
  assert.equal(stepBrainTab('connections', 'Tab'), null);

  const html = renderBrain({ initial_snapshot: { tools: defaultTools(), notes: [] } });
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('aria-label="Brain"'));
  assert.equal((html.match(/role="tab"/g) ?? []).length, 4);
  assert.equal(html.includes('tabindex="-1"'), false, 'no tab is left out of the keyboard path');
  assert.equal((html.match(/tabindex="0"/g) ?? []).length >= 4, true);

  let last = -1;
  for (const tab of BRAIN_TABS) {
    const at = html.indexOf(`id="fs-brain-tab-${tab.id}"`);
    assert.ok(at > last, `${tab.label} tab in order`);
    last = at;
    assert.ok(html.includes(`aria-controls="fs-brain-panel-${tab.id}"`));
    assert.ok(html.includes(`>${tab.label}<`));
  }

  for (const tab of BRAIN_TABS) {
    const active = renderBrain({
      initial_tab: tab.id,
      initial_snapshot: { tools: defaultTools(), notes: [] },
    });
    assert.match(active, new RegExp(`id="fs-brain-tab-${tab.id}"[^>]*aria-selected="true"`));
    assert.ok(active.includes(`id="fs-brain-panel-${tab.id}"`));
    assert.ok(active.includes(`role="tabpanel"`));
    assert.ok(active.includes(`aria-labelledby="fs-brain-tab-${tab.id}"`));
  }

  // Skills and Knowledge show what they are until F87 is folded in.
  const skillsClosed = renderBrain({
    initial_tab: 'skills',
    initial_snapshot: { tools: defaultTools(), notes: [] },
  });
  assert.ok(skillsClosed.includes('Skills is not folded in yet.'));
  assert.equal(skillsClosed.includes('Knowledge is not folded in yet.'), false);

  const knowledgeClosed = renderBrain({
    initial_tab: 'knowledge',
    initial_snapshot: { tools: defaultTools(), notes: [] },
  });
  assert.ok(knowledgeClosed.includes('Knowledge is not folded in yet.'));

  // F87's part fills the brain-skills-knowledge slot when folded in.
  const skillsOpen = renderBrain({
    initial_tab: 'skills',
    initial_snapshot: { tools: defaultTools(), notes: [] },
    skills_knowledge: ({ active_tab }) => createElement('p', { 'data-standin': active_tab }, `Stand-in ${active_tab}`),
  });
  assert.ok(skillsOpen.includes('id="fs-slot-brain-skills-knowledge"'));
  assert.ok(skillsOpen.includes('data-slot="brain-skills-knowledge"'));
  assert.ok(skillsOpen.includes('Stand-in skills'));
  assert.equal(skillsOpen.includes('not folded in yet'), false);

  const knowledgeOpen = renderBrain({
    initial_tab: 'knowledge',
    initial_snapshot: { tools: defaultTools(), notes: [] },
    skills_knowledge: ({ active_tab }) => createElement('p', null, `Stand-in ${active_tab}`),
  });
  assert.ok(knowledgeOpen.includes('Stand-in knowledge'));

  // F112's Connections window slot is always present with its contract props.
  const withSlot = renderBrain({
    initial_snapshot: { tools: defaultTools(), notes: [] },
    connect_window: ({ open, focus }) => createElement('p', null, `Connections window ${String(open)} ${focus}`),
  });
  assert.ok(withSlot.includes('id="fs-slot-connect-window"'));
  assert.ok(withSlot.includes('data-slot="connect-window"'));
  assert.ok(withSlot.includes('Connections window false convert_and_flow'));
});

// ---------------------------------------------------------------------------
// F86-A2 — each tool's state from the capability report, integrations list or
// Figma's design link state, in words; no key, token or secret on the screen.
// ---------------------------------------------------------------------------

test('F86-A2: the seven Brain tools keep CONNECTION_TOOLS order and state sources', () => {
  const tools = deriveBrainTools();
  assert.deepEqual(
    tools.map((tool) => tool.tool_name),
    ['Convert & Flow', 'Ad accounts', 'Google Tag Manager', 'Media tools', 'Calendar links', 'Payment links', 'Figma'],
  );
  assert.deepEqual(
    tools.map((tool) => tool.state_source),
    [
      'capability_report',
      'integrations_list',
      'capability_report',
      'capability_report',
      'integrations_list',
      'integrations_list',
      'design_link_state',
    ],
  );
  assert.equal(toolNamed(tools, 'Convert & Flow').links_through, 'connections_window');
  for (const tool of tools) {
    assert.equal(tool.state, 'not_linked');
    assert.equal(tool.state_word, 'Not linked');
  }
  for (const tool of tools.filter((entry) => entry.tool_name !== 'Convert & Flow')) {
    assert.equal(tool.links_through, 'ready_sentence');
  }
  assert.equal(nothingLinked(tools), true);
  assert.deepEqual(
    filterBrainTools(tools, 'flow').map((tool) => tool.tool_name),
    ['Convert & Flow'],
  );
  assert.deepEqual(
    filterBrainTools(tools, 'tracking').map((tool) => tool.tool_name),
    ['Google Tag Manager'],
  );
  assert.deepEqual(filterBrainTools(tools, 'nothing-like-this'), []);
  assert.equal(filterBrainTools(tools, '  ').length, 7);
});

test('F86-A2: capability report, integrations list and Figma link state decide the words', () => {
  const linkedPage = deriveBrainTools({
    capability_report: capabilityReport([{ operation: 'page.build', state: 'available' }]),
  });
  assert.equal(toolNamed(linkedPage, 'Convert & Flow').state_word, 'Linked');
  assert.equal(toolNamed(linkedPage, 'Google Tag Manager').state_word, 'Not linked');
  assert.equal(toolNamed(linkedPage, 'Media tools').state_word, 'Not linked');

  const linkedTracking = deriveBrainTools({
    capability_report: capabilityReport([{ operation: 'records.read', state: 'available' }]),
  });
  assert.equal(toolNamed(linkedTracking, 'Google Tag Manager').state_word, 'Linked');

  const unknownMedia = deriveBrainTools({
    capability_report: capabilityReport([
      { operation: 'picture.make', state: 'unknown' },
      { operation: 'picture.store', state: 'available' },
    ]),
  });
  assert.equal(toolNamed(unknownMedia, 'Media tools').state_word, 'Linked');

  const blockedMedia = deriveBrainTools({
    capability_report: capabilityReport([{ operation: 'picture.make', state: 'blocked' }]),
  });
  assert.equal(toolNamed(blockedMedia, 'Media tools').state_word, 'Needs attention');

  const staleTracking = deriveBrainTools({
    capability_report: capabilityReport([{ operation: 'records.write', state: 'stale' }]),
  });
  assert.equal(toolNamed(staleTracking, 'Google Tag Manager').state_word, 'Needs attention');

  const unknownPage = deriveBrainTools({
    capability_report: capabilityReport([{ operation: 'page.build', state: 'unknown' }]),
  });
  assert.equal(toolNamed(unknownPage, 'Convert & Flow').state_word, 'Not linked');
  assert.equal(capabilityToolState(capabilityReport([{ operation: 'page.build', state: 'blocked' }]), 'convert_and_flow'), 'needs_attention');
  assert.equal(capabilityToolState(null, 'convert_and_flow'), 'not_linked');
  assert.equal(capabilityToolState(capabilityReport([{ operation: 'ads.read_delivery', state: 'available' }]), 'media_tools'), 'not_linked');

  assert.equal(integrationToolState([{ kind: 'ad_accounts', state: 'linked' }], 'ad_accounts'), 'linked');
  assert.equal(integrationToolState([{ kind: 'calendar_links', linked: true }], 'calendar_links'), 'linked');
  assert.equal(integrationToolState([{ kind: 'payment_links', linked: false }], 'payment_links'), 'not_linked');
  assert.equal(integrationToolState([{ kind: 'payment_links', state: 'needs_attention' }], 'payment_links'), 'needs_attention');
  assert.equal(integrationToolState([{ kind: 'payment_links', state: 'linked' }, { kind: 'payment_links', state: 'needs_attention' }], 'payment_links'), 'needs_attention');
  assert.equal(integrationToolState([{ kind: 'ad_accounts', state: 'linked' }], 'calendar_links'), 'not_linked');
  assert.equal(integrationToolState(null, 'ad_accounts'), 'not_linked');

  const withIntegrations = deriveBrainTools({
    integrations_list: [
      { kind: 'ad_accounts', state: 'linked' },
      { kind: 'calendar_links', linked: true },
      { kind: 'payment_links', state: 'needs_attention' },
    ],
  });
  assert.equal(toolNamed(withIntegrations, 'Ad accounts').state_word, 'Linked');
  assert.equal(toolNamed(withIntegrations, 'Calendar links').state_word, 'Linked');
  assert.equal(toolNamed(withIntegrations, 'Payment links').state_word, 'Needs attention');
  assert.equal(toolNamed(withIntegrations, 'Convert & Flow').state_word, 'Not linked');

  assert.equal(figmaToolState(true), 'linked');
  assert.equal(figmaToolState(false), 'not_linked');
  assert.equal(figmaToolState(null), 'not_linked');
  assert.equal(figmaToolState({ linked: true }), 'linked');
  assert.equal(figmaToolState({ linked: false }), 'not_linked');
  assert.equal(figmaToolState({ state: 'done', message: 'linked', details: { linked: true } }), 'linked');
  assert.equal(figmaToolState({ state: 'done', message: 'not linked', details: { linked: false } }), 'not_linked');
  assert.equal(figmaToolState({ message: 'linked' }), 'linked');
  assert.equal(figmaToolState({}), 'not_linked');

  const withFigma = deriveBrainTools({ design_link_state: { message: 'linked', details: { linked: true } } });
  assert.equal(toolNamed(withFigma, 'Figma').state_word, 'Linked');

  for (const tool of [...linkedPage, ...withIntegrations, ...withFigma]) {
    assert.equal(tool.state_word, LINK_STATE_WORDS[tool.state]);
    assert.ok(['Linked', 'Not linked', 'Needs attention'].includes(tool.state_word));
  }

  // The button on a row opens F112's window or a ready sentence for the agent.
  const convertAction = linkActionForTool(toolNamed(toolsForActions(), 'Convert & Flow'));
  assert.deepEqual(convertAction, { kind: 'connections_window', focus: 'convert_and_flow' });
  assert.deepEqual(linkActionForTool({ kind: 'model', links_through: 'connections_window' }), {
    kind: 'connections_window',
    focus: 'model',
  });
  assert.deepEqual(linkActionForTool({ kind: 'browser', links_through: 'connections_window' }), {
    kind: 'connections_window',
    focus: 'browser',
  });
  for (const tool of toolsForActions().filter((entry) => entry.links_through === 'ready_sentence')) {
    const action = linkActionForTool(tool);
    assert.equal(action.kind, 'ready_sentence');
    if (action.kind === 'ready_sentence') {
      assert.ok(action.sentence.length > 10);
      assert.equal(/token|secret|password|api[_ -]?key/i.test(action.sentence), false);
      assert.equal(action.sentence, readySentenceForTool(tool.kind));
    }
  }
  assert.ok(READY_SENTENCES.figma);
});

function toolsForActions(): BrainToolView[] {
  return deriveBrainTools();
}

test('F86-A2: the screen never shows or echoes a key, token or secret value', () => {
  const planted = 'not-a-real-value';
  const tools = deriveBrainTools({
    capability_report: capabilityReport(
      [{ operation: 'page.build', state: 'available', next_step: `use ${planted} here` }],
      { flags: [`Bearer ${planted}`] },
    ),
  });
  assert.equal(JSON.stringify(tools).includes(planted), false);
  const connectionsView = renderBrain({ initial_snapshot: { tools, notes: [] } });
  assert.equal(connectionsView.includes(planted), false);
  assert.equal(/type="password"/i.test(connectionsView), false);
  assert.equal(/\b(password|secret|token)\b|api[_ -]?key/i.test(connectionsView), false);
  const memoryView = renderBrain({
    initial_tab: 'memory',
    initial_snapshot: { tools, notes: [{ note_id: 'note_0001', scope: 'me', text: 'Keep it short.' }] },
  });
  assert.equal(memoryView.includes(planted), false);
  assert.equal(/type="password"/i.test(memoryView), false);
  assert.equal(/\b(password|secret|token)\b|api[_ -]?key/i.test(memoryView), false);
});

// ---------------------------------------------------------------------------
// F86-A5 (sign-in part) — the brain routes refuse a caller who is not signed in.
// ---------------------------------------------------------------------------

const COMPANY_DATA_KEYS = ['company_id', 'companies', 'chats', 'turns', 'dashboards', 'notes', 'tools', 'session', 'data'];

test('F86-A5: every brain route refuses an anonymous caller before any settings or data', async () => {
  const { handlers } = harness();
  const probes: Array<{ label: string; run: () => Promise<Response> }> = [
    { label: 'GET /api/brain', run: () => handlers.snapshot(makeRequest('GET', '/api/brain')) },
    { label: 'POST /api/brain/notes', run: () => handlers.createNote(makeRequest('POST', '/api/brain/notes', { body: { scope: 'me', text: 'x' } })) },
    {
      label: 'PATCH /api/brain/notes/[noteId]',
      run: () => handlers.updateNote(makeRequest('PATCH', '/api/brain/notes/note_0001', { body: { text: 'x' } }), noteParams('note_0001')),
    },
    {
      label: 'DELETE /api/brain/notes/[noteId]',
      run: () => handlers.deleteNote(makeRequest('DELETE', '/api/brain/notes/note_0001'), noteParams('note_0001')),
    },
    { label: 'POST /api/brain/suggestions', run: () => handlers.suggestNote(makeRequest('POST', '/api/brain/suggestions', { body: { scope: 'me', text: 'x' } })) },
    {
      label: 'POST /api/brain/suggestions/accept',
      run: () => handlers.acceptSuggestion(makeRequest('POST', '/api/brain/suggestions/accept', { body: {} })),
    },
  ];
  for (const probe of probes) {
    const res = await probe.run();
    assert.equal(res.status, 401, `${probe.label} refuses an anonymous caller`);
    assert.equal(res.headers.get('set-cookie'), null, `${probe.label} sets no cookie`);
    const json = await readJson(res);
    assert.equal(json.ok, false);
    assert.equal(json.refusal, 'no_session');
    for (const key of COMPANY_DATA_KEYS) assert.equal(key in json, false, `${probe.label}: no ${key}`);
  }

  // The route modules on disk are wired to the same refusals.
  const routeProbes: Array<{ label: string; run: () => Promise<Response> }> = [
    { label: 'GET /api/brain route', run: () => brainRoute.GET(makeRequest('GET', '/api/brain')) },
    { label: 'POST /api/brain/notes route', run: () => notesRoute.POST(makeRequest('POST', '/api/brain/notes', { rawBody: '{}' })) },
    {
      label: 'PATCH /api/brain/notes/[noteId] route',
      run: () => noteItemRoute.PATCH(makeRequest('PATCH', '/api/brain/notes/test', { rawBody: '{}' }), { params: Promise.resolve({}) }),
    },
    {
      label: 'DELETE /api/brain/notes/[noteId] route',
      run: () => noteItemRoute.DELETE(makeRequest('DELETE', '/api/brain/notes/test'), { params: Promise.resolve({}) }),
    },
    {
      label: 'POST /api/brain/suggestions route',
      run: () => suggestionsRoute.POST(makeRequest('POST', '/api/brain/suggestions', { rawBody: '{}' })),
    },
    {
      label: 'POST /api/brain/suggestions/accept route',
      run: () => acceptRoute.POST(makeRequest('POST', '/api/brain/suggestions/accept', { rawBody: '{}' })),
    },
  ];
  for (const probe of routeProbes) {
    const res = await probe.run();
    assert.equal(res.status, 401, `${probe.label} refuses an anonymous caller`);
    assert.equal(res.headers.get('set-cookie'), null, `${probe.label} sets no cookie`);
    const json = await readJson(res);
    for (const key of COMPANY_DATA_KEYS) assert.equal(key in json, false, `${probe.label}: no ${key}`);
  }

  // Valid-looking token with missing settings answers 503, never company data.
  const noDeps = makeBrainHandlers(() => null);
  const unavailable = await noDeps.snapshot(makeRequest('GET', '/api/brain', { token: 'some-token' }));
  assert.equal(unavailable.status, 503);
  assert.equal((await readJson(unavailable)).refusal, 'brain_unavailable');

  // A session whose claims do not carry a valid company or role is refused.
  const bad = await handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_BAD_CLAIMS }));
  assert.equal(bad.status, 401);
});

test('A1: brain routes never read a cookie on a framed request', async () => {
  const { handlers, db } = harness();
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_OWNER_A, refresh_token: null })}`;
  const res = await handlers.snapshot(makeRequest('GET', '/api/brain', { cookie, frame: true }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'no_session');
  assert.equal(db.calls.length, 0, 'no cookie-authenticated read reached the store');
});

test('F86-A2/A3/A4: brain routes refuse unknown fields and never echo them', async () => {
  const { db, handlers } = harness({ capability_report: capabilityReport([{ operation: 'page.build', state: 'available' }]) });
  const unknown = await handlers.createNote(
    makeRequest('POST', '/api/brain/notes', {
      token: TOKEN_OWNER_A,
      body: { scope: 'me', text: 'A short note.', extra_field: 'not-echoed-123', spare_field: 'not-echoed-456' },
    }),
  );
  assert.equal(unknown.status, 400);
  const unknownJson = await readJson(unknown);
  assert.equal(unknownJson.refusal, 'unknown_field');
  assert.equal(JSON.stringify(unknownJson).includes('not-echoed-123'), false);
  assert.equal(JSON.stringify(unknownJson).includes('not-echoed-456'), false);
  assert.equal(db.writes().length, 0);

  const companyFromBody = await handlers.createNote(
    makeRequest('POST', '/api/brain/notes', {
      token: TOKEN_OWNER_A,
      body: { scope: 'me', text: 'A short note.', company_id: COMPANY_B },
    }),
  );
  assert.equal(companyFromBody.status, 400);
  assert.equal((await readJson(companyFromBody)).refusal, 'company_from_session');
  assert.equal(db.writes().length, 0);

  const snapshot = await handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_OWNER_A }));
  assert.equal(snapshot.status, 200);
  const snapshotJson = await readJson(snapshot);
  assert.equal(JSON.stringify(snapshotJson).includes('not-echoed-123'), false);
  const tools = snapshotJson.tools as Array<{ tool_name: string; state_word: string }>;
  assert.equal(tools.find((tool) => tool.tool_name === 'Convert & Flow')?.state_word, 'Linked');

  // A capability report's free text is never copied into the answer.
  const planted = 'planted-note-text';
  const withReportText = harness({
    capability_report: capabilityReport(
      [{ operation: 'page.build', state: 'available', next_step: planted }],
      { flags: [planted], missing_prerequisites: [planted] },
    ),
  });
  const res = await withReportText.handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_OWNER_A }));
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(await readJson(res)).includes(planted), false);
});

// ---------------------------------------------------------------------------
// F86-A3 — owner adds, changes and removes notes; 1 to 500 characters; this company.
// ---------------------------------------------------------------------------

test('F86-A3: note text is plain, 1 to 500 characters, with scope me or company', () => {
  assert.equal(NOTE_TEXT_MAX, 500);
  assert.equal(NOTE_SCOPE_LABEL.me, 'About me');
  assert.equal(NOTE_SCOPE_LABEL.company, 'Company rules');
  assert.deepEqual(
    MEMORY_BLOCKS.map((block) => [block.scope, block.title]),
    [
      ['me', 'About me'],
      ['company', 'Company rules'],
    ],
  );

  assert.equal(normalizeNoteText('  hello  '), 'hello');
  assert.equal(normalizeNoteText('line one\r\nline two'), 'line one\nline two');
  assert.equal(normalizeNoteText('x'.repeat(500)), 'x'.repeat(500));
  assert.equal(normalizeNoteText('x'.repeat(501)), null);
  assert.equal(normalizeNoteText(''), null);
  assert.equal(normalizeNoteText('   \n\t '), null);
  assert.equal(normalizeNoteText(42), null);
  assert.equal(normalizeNoteText('a\u0000b'), null);

  assert.equal(normalizeNoteScope('me'), 'me');
  assert.equal(normalizeNoteScope('company'), 'company');
  assert.equal(normalizeNoteScope('team'), null);
  assert.equal(normalizeNoteScope(null), null);

  const view = noteViewFromRow({ id: 'note_0001', scope: 'me', text: 'Keep it short.' });
  assert.deepEqual(view, { note_id: 'note_0001', scope: 'me', text: 'Keep it short.' });
  assert.throws(() => noteViewFromRow({ id: '', scope: 'me', text: 'x' }));
  assert.throws(() => noteViewFromRow({ id: 'note_0001', scope: 'team', text: 'x' }));
  assert.throws(() => noteViewFromRow({ id: 'note_0001', scope: 'me', text: 'x'.repeat(501) }));
});

test('F86-A3: only the signed-in owner adds, changes and removes a note, and only in this company', async () => {
  const { db, handlers } = harness();
  const longText = 'a'.repeat(500);

  const created = await handlers.createNote(
    makeRequest('POST', '/api/brain/notes', { token: TOKEN_OWNER_A, body: { scope: 'me', text: longText } }),
  );
  assert.equal(created.status, 201);
  const createdJson = await readJson(created);
  const note = createdJson.note as NoteView;
  assert.deepEqual(Object.keys(note).sort(), ['note_id', 'scope', 'text']);
  assert.equal(note.scope, 'me');
  assert.equal(note.text, longText);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].company_id, COMPANY_A);
  assert.equal(db.rows[0].author_id, USER_A);

  const tooLong = await handlers.createNote(
    makeRequest('POST', '/api/brain/notes', { token: TOKEN_OWNER_A, body: { scope: 'me', text: 'a'.repeat(501) } }),
  );
  assert.equal(tooLong.status, 400);
  assert.equal(db.rows.length, 1);

  for (const body of [
    { scope: 'me', text: '   ' },
    { scope: 'me' },
    { scope: 'team', text: 'A note.' },
    { text: 'No scope.' },
  ]) {
    const refused = await handlers.createNote(makeRequest('POST', '/api/brain/notes', { token: TOKEN_OWNER_A, body }));
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
  assert.equal(db.rows.length, 1);

  // The ends are trimmed and line breaks are kept.
  const multiline = await handlers.createNote(
    makeRequest('POST', '/api/brain/notes', { token: TOKEN_OWNER_A, body: { scope: 'company', text: '  Line one\r\nLine two  ' } }),
  );
  assert.equal(multiline.status, 201);
  const multilineNote = (await readJson(multiline)).note as NoteView;
  assert.equal(multilineNote.text, 'Line one\nLine two');
  const companyNoteId = multilineNote.note_id;

  // Change by the owner.
  const updated = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_A, body: { text: '  Shorter words.  ' } }),
    noteParams(note.note_id),
  );
  assert.equal(updated.status, 200);
  assert.equal(((await readJson(updated)).note as NoteView).text, 'Shorter words.');
  assert.equal(db.rows.find((row) => row.id === note.note_id)?.text, 'Shorter words.');

  // A member, support and another company's owner cannot change it.
  const memberPatch = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, { token: TOKEN_MEMBER_A, body: { text: 'Not allowed.' } }),
    noteParams(note.note_id),
  );
  assert.equal(memberPatch.status, 403);
  assert.equal((await readJson(memberPatch)).refusal, 'owner_only');
  const supportPatch = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, { token: TOKEN_SUPPORT_A, body: { text: 'Not allowed.' } }),
    noteParams(note.note_id),
  );
  assert.equal(supportPatch.status, 403);
  const otherCompanyPatch = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_B, body: { text: 'Not allowed.' } }),
    noteParams(note.note_id),
  );
  assert.equal(otherCompanyPatch.status, 404);
  assert.equal((await readJson(otherCompanyPatch)).refusal, 'note_not_found');
  assert.equal(db.rows.find((row) => row.id === note.note_id)?.text, 'Shorter words.');

  // "About me" belongs to its author; another owner may change a Company rule.
  const ownerTwoMine = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_A2, body: { text: 'Not yours.' } }),
    noteParams(note.note_id),
  );
  assert.equal(ownerTwoMine.status, 403);
  assert.equal((await readJson(ownerTwoMine)).refusal, 'not_your_note');
  const ownerTwoRule = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${companyNoteId}`, { token: TOKEN_OWNER_A2, body: { text: 'Everyone says this.' } }),
    noteParams(companyNoteId),
  );
  assert.equal(ownerTwoRule.status, 200);
  assert.equal(db.rows.find((row) => row.id === companyNoteId)?.text, 'Everyone says this.');

  const badPatch = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_A, body: { text: 'x'.repeat(501) } }),
    noteParams(note.note_id),
  );
  assert.equal(badPatch.status, 400);
  const companyInPatch = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${note.note_id}`, {
      token: TOKEN_OWNER_A,
      body: { text: 'Words.', company_id: COMPANY_B },
    }),
    noteParams(note.note_id),
  );
  assert.equal(companyInPatch.status, 400);
  assert.equal((await readJson(companyInPatch)).refusal, 'company_from_session');

  // Remove: member refused, owner of another company 404, author owner removes once.
  const memberDelete = await handlers.deleteNote(
    makeRequest('DELETE', `/api/brain/notes/${note.note_id}`, { token: TOKEN_MEMBER_A }),
    noteParams(note.note_id),
  );
  assert.equal(memberDelete.status, 403);
  const otherDelete = await handlers.deleteNote(
    makeRequest('DELETE', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_B }),
    noteParams(note.note_id),
  );
  assert.equal(otherDelete.status, 404);
  assert.equal(db.rows.some((row) => row.id === note.note_id), true);

  const removed = await handlers.deleteNote(
    makeRequest('DELETE', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_A }),
    noteParams(note.note_id),
  );
  assert.equal(removed.status, 200);
  assert.equal((await readJson(removed)).removed, note.note_id);
  assert.equal(db.rows.some((row) => row.id === note.note_id), false);

  const removedAgain = await handlers.deleteNote(
    makeRequest('DELETE', `/api/brain/notes/${note.note_id}`, { token: TOKEN_OWNER_A }),
    noteParams(note.note_id),
  );
  assert.equal(removedAgain.status, 404);

  const ownerTwoMineDelete = await handlers.deleteNote(
    makeRequest('DELETE', `/api/brain/notes/${companyNoteId}`, { token: TOKEN_OWNER_A2 }),
    noteParams(companyNoteId),
  );
  assert.equal(ownerTwoMineDelete.status, 200);
});

test('F86-A3/A5: notes of one company are never read or changed from another company', async () => {
  const { db, handlers } = harness();
  const aNote = db.seed(COMPANY_A, 'me', 'Company A private note.', USER_A, '2026-12-23T10:00:00Z');
  const bNote = db.seed(COMPANY_B, 'company', 'Company B private note.', USER_B, '2026-12-23T11:00:00Z');

  const listA = await handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_OWNER_A }));
  assert.equal(listA.status, 200);
  const jsonA = await readJson(listA);
  assert.deepEqual(jsonA.notes, [{ note_id: aNote.id, scope: 'me', text: 'Company A private note.' }]);
  assert.equal(JSON.stringify(jsonA).includes('Company B private note.'), false);

  const listB = await handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_OWNER_B }));
  const jsonB = await readJson(listB);
  assert.deepEqual(jsonB.notes, [{ note_id: bNote.id, scope: 'company', text: 'Company B private note.' }]);
  assert.equal(JSON.stringify(jsonB).includes('Company A private note.'), false);

  const crossPatch = await handlers.updateNote(
    makeRequest('PATCH', `/api/brain/notes/${bNote.id}`, { token: TOKEN_OWNER_A, body: { text: 'Taken over.' } }),
    noteParams(bNote.id),
  );
  assert.equal(crossPatch.status, 404);
  const crossDelete = await handlers.deleteNote(
    makeRequest('DELETE', `/api/brain/notes/${aNote.id}`, { token: TOKEN_OWNER_B }),
    noteParams(aNote.id),
  );
  assert.equal(crossDelete.status, 404);
  assert.equal(db.rows.find((row) => row.id === aNote.id)?.text, 'Company A private note.');
  assert.equal(db.rows.find((row) => row.id === bNote.id)?.text, 'Company B private note.');

  // The Brain tool states read the same signed-in session's company.
  const snapshot = await handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_OWNER_A }));
  const snapshotJson = await readJson(snapshot);
  assert.equal(snapshotJson.can_edit_notes, true);
  const memberView = await handlers.snapshot(makeRequest('GET', '/api/brain', { token: TOKEN_MEMBER_A }));
  assert.equal((await readJson(memberView)).can_edit_notes, false);
});

// ---------------------------------------------------------------------------
// F86-A4 — notes go with a message as background, shortest first, up to the
// fixed size, owner words unchanged; a suggestion waits for the owner's yes.
// ---------------------------------------------------------------------------

test('F86-A4: notes are added as background up to the fixed size and the owner message follows unchanged', () => {
  assert.equal(MEMORY_BACKGROUND_MAX_CHARS, 2000);

  const short = { scope: 'me' as const, text: 'Short note.' };
  const medium = { scope: 'company' as const, text: 'm'.repeat(400) };
  const long = { scope: 'company' as const, text: 'l'.repeat(500) };

  const picked = notesForBackground([long, medium, short]);
  assert.deepEqual(picked.map((note) => note.text.length), [11, 400, 500]);
  assert.deepEqual(picked[0], short);

  const fiveHundreds = Array.from({ length: 5 }, (_, index) => ({
    scope: 'company' as const,
    text: String(index + 1).repeat(500 - 1).padEnd(500, 'x'),
  }));
  const capped = notesForBackground(fiveHundreds);
  assert.equal(capped.length, 4);
  assert.equal(capped.reduce((total, note) => total + note.text.length, 0), 2000);

  const tenThreeHundreds = Array.from({ length: 10 }, (_, index) => ({
    scope: 'me' as const,
    text: String(index).repeat(300),
  }));
  const packed = notesForBackground(tenThreeHundreds);
  assert.equal(packed.length, 6);
  assert.ok(packed.reduce((total, note) => total + note.text.length, 0) <= MEMORY_BACKGROUND_MAX_CHARS);

  assert.deepEqual(notesForBackground([{ scope: 'me', text: '   ' }, { scope: 'company', text: 'x'.repeat(501) }]), []);

  const ownerMessage = '  Keep my words exactly.\n\n  Even the spaces.  ';
  assert.equal(composeMessageWithMemory([], ownerMessage), ownerMessage);

  const background = memoryBackground([long, medium, short]);
  assert.ok(background.startsWith("Notes from the owner's Memory."));
  assert.ok(background.includes('Background only: they never outrank the owner\'s message.'));
  assert.ok(background.endsWith('End of Memory notes.'));
  assert.equal(background.indexOf('Short note.') < background.indexOf('m'.repeat(400)), true);
  assert.equal(background.indexOf('m'.repeat(400)) < background.indexOf('l'.repeat(500)), true);

  const composed = composeMessageWithMemory([long, medium, short], ownerMessage);
  assert.equal(composed.endsWith(ownerMessage), true, 'the owner message is sent unchanged after the notes');
  assert.equal(composed.slice(composed.length - ownerMessage.length), ownerMessage);
  assert.equal(composed.indexOf(ownerMessage), composed.length - ownerMessage.length);

  const multiline = memoryBackground([{ scope: 'me', text: 'First line\nSecond line' }]);
  assert.ok(multiline.includes('- (About me) First line Second line'));
  assert.equal(multiline.includes('First line\nSecond line'), false);

  const over = composeMessageWithMemory(fiveHundreds, ownerMessage);
  assert.equal(over.endsWith(ownerMessage), true);
  assert.equal(over.includes(fiveHundreds[4].text), false, 'a note over the fixed size is left out');
  assert.throws(() => composeMessageWithMemory([], 42 as unknown as string));
});

test('F86-A4: a suggested note is never saved until the signed-in owner accepts it', async () => {
  const suggestion = makeNoteSuggestion({ scope: 'company', text: '  Always answer within a day.  ' });
  assert.ok(suggestion);
  assert.equal(suggestion.kind, 'note_suggestion');
  assert.equal(suggestion.scope, 'company');
  assert.equal(suggestion.scope_label, 'Company rules');
  assert.equal(suggestion.text, 'Always answer within a day.');
  assert.equal(suggestion.status, 'pending_owner_acceptance');
  assert.equal(suggestion.saved, false);
  assert.equal(suggestion.suggestion_id, noteSuggestionId('company', 'Always answer within a day.'));
  assert.equal(makeNoteSuggestion({ scope: 'team', text: 'x' }), null);
  assert.equal(makeNoteSuggestion({ scope: 'me', text: '  ' }), null);

  assert.deepEqual(acceptNoteSuggestion(suggestion, true), {
    scope: 'company',
    text: 'Always answer within a day.',
  });
  assert.equal(acceptNoteSuggestion(suggestion, false), null);
  assert.equal(acceptNoteSuggestion(suggestion, 'yes'), null);
  assert.equal(acceptNoteSuggestion({ ...suggestion, suggestion_id: 'sugg_wrong0000' }, true), null);
  assert.equal(acceptNoteSuggestion({ ...suggestion, text: 'Changed words.' }, true), null);
  assert.equal(acceptNoteSuggestion({ ...suggestion, kind: 'note' }, true), null);
  assert.equal(acceptNoteSuggestion({ ...suggestion, saved: true }, true), null);
  assert.equal(acceptNoteSuggestion({ ...suggestion, status: 'saved' }, true), null);

  const { db, handlers } = harness();
  const agentSuggestion = await handlers.suggestNote(
    makeRequest('POST', '/api/brain/suggestions', {
      token: TOKEN_MEMBER_A,
      body: { scope: 'company', text: 'Always answer within a day.' },
    }),
  );
  assert.equal(agentSuggestion.status, 200);
  const agentJson = await readJson(agentSuggestion);
  assert.equal(agentJson.ok, true);
  assert.equal(agentJson.saved, false);
  const made = agentJson.suggestion as NonNullable<ReturnType<typeof makeNoteSuggestion>>;
  assert.equal(made.status, 'pending_owner_acceptance');
  assert.equal(made.saved, false);
  assert.equal(db.rows.length, 0, 'suggesting saves nothing');
  assert.equal(db.writes().length, 0, 'suggesting writes nothing');

  const supportSuggest = await handlers.suggestNote(
    makeRequest('POST', '/api/brain/suggestions', { token: TOKEN_SUPPORT_A, body: { scope: 'me', text: 'No.' } }),
  );
  assert.equal(supportSuggest.status, 403);

  const memberAccept = await handlers.acceptSuggestion(
    makeRequest('POST', '/api/brain/suggestions/accept', {
      token: TOKEN_MEMBER_A,
      body: { accept: true, suggestion: made },
    }),
  );
  assert.equal(memberAccept.status, 403);
  assert.equal((await readJson(memberAccept)).refusal, 'owner_only');
  assert.equal(db.rows.length, 0);

  const notAccepted = await handlers.acceptSuggestion(
    makeRequest('POST', '/api/brain/suggestions/accept', {
      token: TOKEN_OWNER_A,
      body: { accept: false, suggestion: made },
    }),
  );
  assert.equal(notAccepted.status, 400);
  assert.equal((await readJson(notAccepted)).refusal, 'owner_acceptance_required');
  assert.equal(db.rows.length, 0);

  const tampered = await handlers.acceptSuggestion(
    makeRequest('POST', '/api/brain/suggestions/accept', {
      token: TOKEN_OWNER_A,
      body: { accept: true, suggestion: { ...made, suggestion_id: 'sugg_tampered00' } },
    }),
  );
  assert.equal(tampered.status, 400);
  assert.equal(db.rows.length, 0);

  const accepted = await handlers.acceptSuggestion(
    makeRequest('POST', '/api/brain/suggestions/accept', {
      token: TOKEN_OWNER_A,
      body: { accept: true, suggestion: made },
    }),
  );
  assert.equal(accepted.status, 201);
  const acceptedJson = await readJson(accepted);
  assert.equal(acceptedJson.already_saved, false);
  const savedNote = acceptedJson.note as NoteView;
  assert.equal(savedNote.scope, 'company');
  assert.equal(savedNote.text, 'Always answer within a day.');
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].author_id, USER_A);
  assert.equal(db.rows[0].company_id, COMPANY_A);

  const repeated = await handlers.acceptSuggestion(
    makeRequest('POST', '/api/brain/suggestions/accept', {
      token: TOKEN_OWNER_A,
      body: { accept: true, suggestion: made },
    }),
  );
  assert.equal(repeated.status, 200);
  const repeatedJson = await readJson(repeated);
  assert.equal(repeatedJson.already_saved, true);
  assert.equal((repeatedJson.note as NoteView).note_id, savedNote.note_id);
  assert.equal(db.rows.length, 1, 'a repeated acceptance saves the note once');
  assert.equal(db.writes().filter((call) => call.op === 'createNote').length, 1);
});

// ---------------------------------------------------------------------------
// F86-A5 — empty states when nothing is linked and when there are no notes.
// ---------------------------------------------------------------------------

test('F86-A5: the Brain shows empty states for nothing linked and no notes', () => {
  const nothing = renderBrain({ initial_snapshot: { tools: defaultTools(), notes: [] } });
  assert.ok(nothing.includes('Nothing is linked yet.'));
  assert.ok(nothing.includes('Link a tool'));
  assert.equal(nothing.includes('class="fs-brain-detail"'), false);
  assert.ok(nothing.includes('Convert &amp; Flow'));
  assert.ok(nothing.includes('Not linked'));

  const oneLinked = deriveBrainTools({ integrations_list: [{ kind: 'ad_accounts', state: 'linked' }] });
  const linked = renderBrain({ initial_snapshot: { tools: oneLinked, notes: [] } });
  assert.equal(linked.includes('Nothing is linked yet.'), false);
  assert.ok(linked.includes('class="fs-brain-detail"'));
  assert.ok(linked.includes('Ad accounts'));
  assert.ok(linked.includes('Linked'));

  const memoryEmpty = renderBrain({
    initial_tab: 'memory',
    initial_snapshot: { tools: defaultTools(), notes: [] },
  });
  assert.equal((memoryEmpty.match(/>No notes yet</g) ?? []).length, 2);
  assert.equal((memoryEmpty.match(/>Add a note</g) ?? []).length, 2);
  assert.ok(memoryEmpty.includes('About me'));
  assert.ok(memoryEmpty.includes('Company rules'));

  const notes: NoteView[] = [
    { note_id: 'note_0001', scope: 'me', text: 'Keep offers short.' },
    { note_id: 'note_0002', scope: 'company', text: '<img src=x onerror=alert(1)>' },
  ];
  const withNotes = renderBrain({ initial_tab: 'memory', initial_snapshot: { tools: defaultTools(), notes } });
  assert.equal((withNotes.match(/>No notes yet</g) ?? []).length, 0);
  assert.ok(withNotes.includes('Keep offers short.'));
  assert.equal(withNotes.includes('<img'), false, 'note text is escaped');
  assert.ok(withNotes.includes('&lt;img'));
  assert.equal((withNotes.match(/>Change</g) ?? []).length, 2);
  assert.equal((withNotes.match(/>Remove</g) ?? []).length, 2);

  const readOnly = renderBrain({
    initial_tab: 'memory',
    initial_snapshot: { tools: defaultTools(), notes, can_edit_notes: false },
  });
  assert.equal(readOnly.includes('>Add a note<'), false);
  assert.equal(readOnly.includes('>Change<'), false);
  assert.equal(readOnly.includes('>Remove<'), false);
  assert.ok(readOnly.includes('Only the signed-in owner can change notes.'));
  assert.ok(readOnly.includes('Keep offers short.'));

  const oneBlockEmpty = renderBrain({
    initial_tab: 'memory',
    initial_snapshot: { tools: defaultTools(), notes: [notes[0]] },
  });
  assert.equal((oneBlockEmpty.match(/>No notes yet</g) ?? []).length, 1);
});

// ---------------------------------------------------------------------------
// Client calls and snapshot parsing.
// ---------------------------------------------------------------------------

test('F86 client calls: load, add, change, remove and accept send the right requests', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let next: { status: number; body: unknown } = { status: 200, body: { ok: true } };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const tools = defaultTools();
    const note: NoteView = { note_id: 'note_0001', scope: 'me', text: 'Keep it short.' };

    next = { status: 200, body: { ok: true, tabs: BRAIN_TABS, tools, notes: [note], can_edit_notes: true } };
    const snapshot = await fetchBrainSnapshot();
    assert.equal(calls[0].url, BRAIN_ROUTE);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.cache, 'no-store');
    assert.equal(snapshot.tools.length, 7);
    assert.deepEqual(snapshot.notes, [note]);
    assert.equal(snapshot.can_edit_notes, true);
    assert.deepEqual(snapshot.tabs, BRAIN_TABS);

    next = { status: 201, body: { ok: true, note } };
    const created = await createBrainNote({ scope: 'me', text: 'Keep it short.' });
    assert.equal(created.note_id, 'note_0001');
    assert.equal(calls[1].url, BRAIN_NOTES_ROUTE);
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.body, JSON.stringify({ scope: 'me', text: 'Keep it short.' }));

    next = { status: 200, body: { ok: true, note: { ...note, text: 'Shorter words.' } } };
    const updated = await updateBrainNote('note_0001', 'Shorter words.');
    assert.equal(updated.text, 'Shorter words.');
    assert.equal(calls[2].url, `${BRAIN_NOTES_ROUTE}/note_0001`);
    assert.equal(calls[2].init.method, 'PATCH');
    assert.equal(calls[2].init.body, JSON.stringify({ text: 'Shorter words.' }));

    next = { status: 200, body: { ok: true, removed: 'note_0001' } };
    await deleteBrainNote('note_0001');
    assert.equal(calls[3].url, `${BRAIN_NOTES_ROUTE}/note_0001`);
    assert.equal(calls[3].init.method, 'DELETE');

    const suggestion = makeNoteSuggestion({ scope: 'me', text: 'Keep it short.' });
    assert.ok(suggestion);
    next = { status: 201, body: { ok: true, note, already_saved: false } };
    const accepted = await acceptBrainNoteSuggestion(suggestion);
    assert.equal(accepted.text, 'Keep it short.');
    assert.equal(calls[4].url, BRAIN_SUGGESTIONS_ACCEPT_ROUTE);
    assert.equal(calls[4].init.method, 'POST');
    assert.equal(
      calls[4].init.body,
      JSON.stringify({
        accept: true,
        suggestion: { suggestion_id: suggestion.suggestion_id, scope: 'me', text: 'Keep it short.' },
      }),
    );

    next = { status: 400, body: { ok: false, refusal: 'bad_request', message: 'A note must be 1 to 500 characters.' } };
    await assert.rejects(createBrainNote({ scope: 'me', text: 'x' }), /A note must be 1 to 500 characters\./);

    next = { status: 500, body: { ok: false, message: 'Brain is not available right now.' } };
    await assert.rejects(fetchBrainSnapshot(), /Brain is not available right now\./);

    assert.throws(() => parseBrainSnapshot({ ok: true, tools: 'no', notes: [] }));
    assert.throws(() => parseBrainSnapshot({ ok: true, tools: [], notes: [{ note_id: 'n', scope: 'team', text: 'x' }] }));
    assert.throws(() => parseNoteView({ note_id: 'n', scope: 'me', text: '' }));
  } finally {
    globalThis.fetch = savedFetch;
  }
});
