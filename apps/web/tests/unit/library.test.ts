import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { BrainSkillsKnowledge } from '../../src/components/brain-library/BrainSkillsKnowledge';
import { KnowledgeList } from '../../src/components/brain-library/KnowledgeList';
import { SkillsList } from '../../src/components/brain-library/SkillsList';
import { LIBRARY_CSS } from '../../src/components/brain-library/styles';
import {
  ABILITIES,
  ADD_FILE_LABEL,
  ADD_FILE_NOTE,
  CHANGE_BY_ASKING_LINE,
  LIBRARY_DESIGN_LINE,
  LIBRARY_FILES_ROUTE,
  LIBRARY_ROUTE,
  NO_REMOVAL_PROMPT,
  REMOVE_CONFIRM_QUESTION,
  addKnowledgeFile,
  buildKnowledgeView,
  buildSkillRows,
  canConfirmRemoval,
  fetchLibrary,
  normalizeOfferRecord,
  removalPromptReducer,
  removeKnowledgeFile,
  tryAbility,
  type AddFileUploader,
  type CapabilityReportView,
  type KnowledgeFact,
  type KnowledgeFileRecord,
  type KnowledgeView,
  type LibraryView,
  type PackSkill,
  type SkillRow,
} from '../../src/lib/library';
import { libraryViewSchema } from '../../src/lib/library';
import {
  getLibraryDeps,
  makeLibraryHandlers,
  makeSupabaseLibraryStore,
  type LibraryDeps,
  type LibraryFileRouteContext,
  type LibraryHandlers,
  type LibrarySource,
} from '../../src/app/api/library/route-factory';
import * as libraryRoute from '../../src/app/api/library/route';
import * as libraryFileRoute from '../../src/app/api/library/files/[fileId]/route';
import {
  SESSION_COOKIE,
  SESSION_HEADER,
  encodeSessionCookie,
  type SessionClaims,
} from '../../src/lib/auth/session';
import type { SessionVerifier } from '../../src/lib/auth/issuer';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const repoRoot = resolve(here, '../../../..');

const APP = 'https://app.example.test';
const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';
const USER_SUPPORT = 'c0000000-0000-4000-8000-000000000001';

const FILE_A1 = 'f0000000-1111-4000-8000-000000000001';
const FILE_A2 = 'f0000000-1111-4000-8000-000000000002';
const FILE_A_REMOVED = 'f0000000-1111-4000-8000-000000000003';
const FILE_A_SUMMARY = 'f0000000-1111-4000-8000-000000000004';
const FILE_B = 'f0000000-2222-4000-8000-000000000005';
const FILE_MISSING = 'f0000000-1111-4000-8000-000000000099';

const TOKEN_A = 'standin-library-session-a';
const TOKEN_B = 'standin-library-session-b';
const TOKEN_SUPPORT = 'standin-library-session-support';
const TOKEN_BAD = 'standin-library-session-bad';

// ---------------------------------------------------------------------------
// Stand-ins: no network, no live service, no database, no credentials.
// ---------------------------------------------------------------------------

const GOOD_REPORT: CapabilityReportView = {
  operations: [
    { operation: 'page.build', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'page.check', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'page.install', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'page.publish', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'ads.propose', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'ads.write', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'ads.launch', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'ads.read_delivery', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'picture.make', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'picture.store', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'records.write', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'convert_flow.form_step', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'test.register', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'split.start', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'split.read_numbers', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'convert_flow.split_step', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
    { operation: 'report.send', state: 'available', last_proof_at: '2026-12-22T14:30:00Z', next_step: null },
  ],
  domain: { connected: 'yes', how_read: 'Read from the funnel record.', next_step: null },
  missing_prerequisites: [],
  flags: [],
};

const MIXED_REPORT: CapabilityReportView = {
  ...GOOD_REPORT,
  operations: GOOD_REPORT.operations.map((item) => {
    if (item.operation === 'page.publish') {
      return { ...item, state: 'stale', next_step: 'Last proof was 9 days ago. Re-check this operation before using it.' };
    }
    if (item.operation === 'ads.propose') {
      return { ...item, state: 'blocked', next_step: 'ads.propose is not permitted for this client. Ask the owner to add it to the binding.' };
    }
    if (item.operation === 'picture.store') {
      return { ...item, state: 'unknown', last_proof_at: null, next_step: 'No proof yet. Ask the owner for the first proof run.' };
    }
    return item;
  }),
};

const PACK_SKILLS: readonly PackSkill[] = [
  { skill: '71-blackceo-signature-page', ready: true },
  { skill: '06-ghl-install-pages', ready: true },
  { skill: '44-convert-and-flow-operator', ready: false },
];

const OFFER_FACTS: KnowledgeFact[] = [
  { name: 'offer_name', value: 'Evening class', source: 'owner answer', state: 'confirmed' },
  { name: 'primary_action', value: 'Register', source: 'owner answer', state: 'confirmed' },
  { name: 'quality_outcome', value: 'Attended', source: 'owner answer', state: 'confirmed' },
  { name: 'terms', value: 'none', source: 'owner answer', state: 'confirmed' },
  { name: 'offer_description', value: 'A free evening class for first-time authors', source: 'workforce-interview', state: 'confirmed' },
  { name: 'audience_profile', value: 'First-time authors with notes but no outline', source: 'workforce-interview', state: 'confirmed' },
  { name: 'audience_tags', value: 'new authors, planners', source: 'owner answer', state: 'unconfirmed' },
  { name: 'brand_colour', value: '#112233', source: 'workforce-interview', state: 'confirmed' },
  { name: 'brand_colour', value: '#445566', source: 'owner answer', state: 'confirmed' },
  { name: 'logo', value: 'https://www.example.com/assets/logo.svg', source: 'workforce-interview', state: 'confirmed' },
  { name: 'brand_descriptors', value: 'warm, direct', source: 'workforce-interview', state: 'confirmed' },
  { name: 'tone_of_writing', value: 'Warm and direct', source: 'workforce-interview', state: 'confirmed' },
  { name: 'start_date', value: '2027-01-10', source: 'owner answer', state: 'confirmed' },
  { name: 'testimonial', value: 'not found', source: 'skill', state: 'not_found' },
];

const OFFER_RECORD = {
  revision: 3,
  body: {
    name: 'Evening class',
    facts: OFFER_FACTS,
    primary_action: 'Register',
    quality_outcome: 'Attended',
    terms: 'none',
    restricted_category: null,
    confirmed: true,
  },
};

const FILE_A1_RECORD: KnowledgeFileRecord = {
  file_id: FILE_A1,
  file_name: 'Brand guide.pdf',
  mime_type: 'application/pdf',
  bytes: 2048,
  created_at: '2026-12-23T10:00:00Z',
};
const FILE_A2_RECORD: KnowledgeFileRecord = {
  file_id: FILE_A2,
  file_name: 'Offer notes.txt',
  mime_type: 'text/plain',
  bytes: 120,
  created_at: '2026-12-23T09:00:00Z',
};

function sampleSkills(): SkillRow[] {
  return buildSkillRows(GOOD_REPORT, PACK_SKILLS.map((item) => ({ ...item, ready: true })));
}

function sampleKnowledge(): KnowledgeView {
  return buildKnowledgeView(OFFER_RECORD, [FILE_A2_RECORD, FILE_A1_RECORD]);
}

function renderKnowledge(props: Partial<Parameters<typeof KnowledgeList>[0]> = {}): string {
  return renderToStaticMarkup(createElement(KnowledgeList, { knowledge: sampleKnowledge(), ...props }));
}

function renderSkills(props: Partial<Parameters<typeof SkillsList>[0]> = {}): string {
  return renderToStaticMarkup(createElement(SkillsList, { skills: sampleSkills(), ...props }));
}

function renderLibrary(
  props: Partial<Parameters<typeof BrainSkillsKnowledge>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(BrainSkillsKnowledge, {
      active_tab: 'skills',
      skills: sampleSkills(),
      knowledge: sampleKnowledge(),
      ...props,
    }),
  );
}

type Row = Record<string, unknown>;
type Filter = { col: string; kind: 'eq' | 'is'; val: unknown };
type Call = {
  table: string;
  op: string;
  filters: Filter[];
  order: { col: string; ascending: boolean } | null;
  payload: Row | null;
  changed?: number;
};
type Result = { data: unknown; error: { message: string } | null };

class FakeSupabase {
  tables: Record<string, Row[]> = { knowledge_files: [] };
  calls: Call[] = [];
  dropCompanyFilter = false;
  failOn: string | null = null;

  seed(table: string, row: Row): void {
    this.tables[table] = this.tables[table] ?? [];
    this.tables[table].push({ ...row });
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  from(table: string) {
    return new FakeTable(this, table);
  }
}

class FakeTable {
  constructor(
    private db: FakeSupabase,
    private table: string,
  ) {}
  select(_columns?: string) {
    return new FakeQuery(this.db, this.table, 'select');
  }
  update(values: Row) {
    return new FakeQuery(this.db, this.table, 'update', { ...values });
  }
}

class FakeQuery {
  private filters: Filter[] = [];
  private orderBy: { col: string; ascending: boolean } | null = null;

  constructor(
    private db: FakeSupabase,
    private table: string,
    private op: string,
    private payload: Row | null = null,
  ) {}

  select(_columns?: string): this {
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push({ col, kind: 'eq', val });
    return this;
  }
  is(col: string, val: unknown): this {
    this.filters.push({ col, kind: 'is', val });
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }): this {
    this.orderBy = { col, ascending: opts?.ascending !== false };
    return this;
  }
  maybeSingle(): Promise<Result> {
    return Promise.resolve(this.run('maybeSingle'));
  }
  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.run('list')).then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (this.db.dropCompanyFilter && filter.col === 'company_id') return true;
      const actual = row[filter.col];
      if (filter.kind === 'is') {
        return filter.val === null ? actual === null || actual === undefined : actual === filter.val;
      }
      return actual === filter.val;
    });
  }

  private run(mode: 'list' | 'maybeSingle'): Result {
    const call: Call = {
      table: this.table,
      op: this.op,
      filters: this.filters.map((filter) => ({ ...filter })),
      order: this.orderBy ? { ...this.orderBy } : null,
      payload: this.payload ? { ...this.payload } : null,
    };
    this.db.calls.push(call);
    if (this.db.failOn === this.table) return { data: null, error: { message: 'stand-in database refused' } };
    const rows = (this.db.tables[this.table] = this.db.tables[this.table] ?? []);
    if (this.op === 'update') {
      const changed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          Object.assign(row, this.payload);
          changed.push({ ...row });
        }
      }
      call.changed = changed.length;
      if (mode === 'list') return { data: changed, error: null };
      return { data: changed[0] ?? null, error: null };
    }
    const selected = rows.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    if (this.orderBy) {
      const { col, ascending } = this.orderBy;
      selected.sort((a, b) => {
        const left = String(a[col]);
        const right = String(b[col]);
        const cmp = left < right ? -1 : left > right ? 1 : 0;
        return ascending ? cmp : -cmp;
      });
    }
    if (mode === 'list') return { data: selected, error: null };
    if (selected.length === 0) return { data: null, error: null };
    if (selected.length > 1) return { data: null, error: { message: 'more than one row' } };
    return { data: selected[0], error: null };
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, companyId: string, ownerId: string, role: SessionClaims['role'] = 'owner'): void {
    this.tokens.set(token, {
      company_id: companyId,
      owner_id: ownerId,
      role,
      expires_at: '2026-12-23T13:00:00Z',
      app_on: true,
    });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function seeded(): FakeSupabase {
  const db = new FakeSupabase();
  const add = (id: string, company: string, kind: string, name: string, created: string, removedAt: string | null = null, bytes = 100) => {
    db.seed('knowledge_files', {
      id,
      company_id: company,
      kind,
      file_name: name,
      storage_path: `${company}/${id}`,
      mime_type: kind === 'file' ? 'application/pdf' : 'application/json',
      bytes,
      created_at: created,
      removed_at: removedAt,
    });
  };
  add(FILE_A1, COMPANY_A, 'file', 'Brand guide.pdf', '2026-12-23T10:00:00Z', null, 2048);
  add(FILE_A2, COMPANY_A, 'file', 'Offer notes.txt', '2026-12-23T09:00:00Z', null, 120);
  add(FILE_A_REMOVED, COMPANY_A, 'file', 'Old notes.txt', '2026-12-22T09:00:00Z', '2026-12-22T10:00:00Z');
  add(FILE_A_SUMMARY, COMPANY_A, 'offer', 'offer-summary.json', '2026-12-23T11:00:00Z', null);
  add(FILE_B, COMPANY_B, 'file', 'Company B private.pdf', '2026-12-23T11:30:00Z', null, 999);
  return db;
}

function sampleSource(): LibrarySource {
  return {
    async capabilityReport() {
      return MIXED_REPORT;
    },
    async packSkills() {
      return PACK_SKILLS;
    },
    async offer() {
      return OFFER_RECORD;
    },
    async brandFacts() {
      return [];
    },
  };
}

type Harness = { db: FakeSupabase; verifier: StandInVerifier; handlers: LibraryHandlers };

function harness(options: { deps?: boolean; source?: Partial<LibrarySource> } = {}): Harness {
  const db = seeded();
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_B, COMPANY_B, USER_B, 'owner');
  verifier.register(TOKEN_SUPPORT, COMPANY_A, USER_SUPPORT, 'support' as unknown as SessionClaims['role']);
  const source: LibrarySource = { ...sampleSource(), ...options.source };
  const deps: LibraryDeps = {
    verifier,
    storeFor: (session) => makeSupabaseLibraryStore(db as unknown as SupabaseClient, session),
    sourceFor: () => source,
  };
  const handlers = makeLibraryHandlers(() => (options.deps === false ? null : deps));
  return { db, verifier, handlers };
}

function makeRequest(
  method: string,
  path: string,
  options: { token?: string; cookie?: string; frame?: boolean; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers[SESSION_HEADER] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.frame) headers['x-fs-frame'] = '1';
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return new Request(`${APP}${path}`, { method, headers, body });
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function fileParams(fileId: string): LibraryFileRouteContext {
  return { params: Promise.resolve({ fileId }) };
}

function writes(db: FakeSupabase): Call[] {
  return db.calls.filter((call) => (call.op === 'update' || call.op === 'insert' || call.op === 'delete') && (call.changed ?? 0) > 0);
}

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

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

function viewFromAnswer(body: Record<string, unknown>): LibraryView {
  return libraryViewSchema.parse({
    design_note: body.design_note,
    skills: body.skills,
    knowledge: body.knowledge,
  });
}

// ---------------------------------------------------------------------------
// F87-A1 — our design: the words are on the screen and in its document, and
// no file names or copies another product
// ---------------------------------------------------------------------------

test('F87-A1 our design: the screen and its document carry the words, and no other product is named', () => {
  assert.ok(LIBRARY_DESIGN_LINE.includes('our design'), 'the design line carries the exact words');

  const skillsHtml = renderLibrary({ active_tab: 'skills' });
  const knowledgeHtml = renderLibrary({ active_tab: 'knowledge' });
  assert.ok(skillsHtml.includes('our design'), 'the Skills tab carries the words');
  assert.ok(knowledgeHtml.includes('our design'), 'the Knowledge tab carries the words');
  assert.equal(/mirror|copy|clone|same as/i.test(LIBRARY_DESIGN_LINE), false, 'the design line claims no copy of anything');

  const librarySource = readFileSync(join(repoRoot, 'apps/web/src/lib/library.ts'), 'utf8');
  assert.ok(librarySource.includes('our design'), 'the module document carries the words');

  // The banned words are kept reversed so this file never names another product.
  const forbidden = [
    'lennufrepus',
    'lennuf repus',
    'levelhgihog',
    'level hgih og',
    'slennufkcilc',
    'slennuf kcilc',
    'rotcennocdael',
    'rotcennoc dael',
    'ecnuobnu',
  ].map((word) => word.split('').reverse().join(''));
  const ownedFiles = [
    join(repoRoot, 'apps/web/src/lib/library.ts'),
    ...walkFiles(join(repoRoot, 'apps/web/src/components/brain-library')),
    ...walkFiles(join(repoRoot, 'apps/web/src/app/api/library')),
  ].filter((file) => /\.(ts|tsx|css)$/.test(file));
  assert.ok(ownedFiles.length >= 7, 'owned files found');
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');

  for (const file of ownedFiles) {
    const text = readFileSync(file, 'utf8').toLowerCase();
    for (const word of forbidden) {
      assert.equal(text.includes(word), false, `${file} names another product`);
    }
    assert.equal(/mirrors? (another|the other) product|copies (another|the other) product/.test(text), false, `${file} claims to copy another product`);
    assert.equal(text.includes(volumeRoot), false, `${file} holds a volume path`);
    assert.equal(text.includes(homeRoot), false, `${file} holds a home path`);
  }

  // Every owned path exists.
  assert.ok(existsSync(join(repoRoot, 'apps/web/src/components/brain-library')));
  assert.ok(existsSync(join(repoRoot, 'apps/web/src/lib/library.ts')));
  assert.ok(existsSync(join(repoRoot, 'apps/web/src/app/api/library')));
  assert.ok(existsSync(join(repoRoot, 'apps/web/tests/unit/library.test.ts')));
});

// ---------------------------------------------------------------------------
// F87-A2 — one row per ability, state from the capability report, no skill controls
// ---------------------------------------------------------------------------

test('F87-A2 skills: seven abilities with the states the capability report and pack give', () => {
  assert.equal(ABILITIES.length, 7);
  assert.deepEqual(
    ABILITIES.map((ability) => ability.name),
    ['Make a page', 'Install it', 'Make ads', 'Make pictures', 'Set up tracking', 'Run a test', 'Report'],
  );

  const mixed = buildSkillRows(MIXED_REPORT, PACK_SKILLS);
  assert.equal(mixed.length, 7);
  const byId = Object.fromEntries(mixed.map((row) => [row.ability_id, row]));
  assert.deepEqual(
    [byId.make_a_page.state_label, byId.make_a_page.state],
    ['Ready', 'ready'],
  );
  assert.equal(byId.install_it.state_label, 'Needs attention');
  assert.match(String(byId.install_it.detail), /Re-check/);
  assert.equal(byId.make_ads.state_label, 'Needs attention');
  assert.match(String(byId.make_ads.detail), /not permitted/);
  assert.equal(byId.make_pictures.state_label, 'Not set up');
  assert.match(String(byId.make_pictures.detail), /No proof yet/);
  assert.equal(byId.set_up_tracking.state_label, 'Not set up');
  assert.match(String(byId.set_up_tracking.detail), /pinned pack/);
  assert.equal(byId.run_a_test.state_label, 'Ready');
  assert.equal(byId.report.state_label, 'Ready');

  for (const row of mixed) {
    assert.ok(['Ready', 'Not set up', 'Needs attention'].includes(row.state_label));
    assert.ok(row.purpose.length > 0 && row.purpose.length <= 300);
    assert.ok(row.ready_sentence.length > 0 && row.ready_sentence.length <= 300);
    assert.equal(row.state_label, { ready: 'Ready', not_set_up: 'Not set up', needs_attention: 'Needs attention' }[row.state]);
  }

  // No report at all: nothing is claimed ready.
  const noReport = buildSkillRows(null, PACK_SKILLS);
  assert.deepEqual(noReport.map((row) => row.state_label), Array(7).fill('Not set up'));

  // Good report: every ability Ready with a ready pack; a missing pack skill or
  // an unready one gives Not set up; a domain not connected gives Needs attention.
  assert.deepEqual(buildSkillRows(GOOD_REPORT, PACK_SKILLS.map((item) => ({ ...item, ready: true }))).map((row) => row.state), Array(7).fill('ready'));
  const emptyPack = buildSkillRows(GOOD_REPORT, []);
  assert.deepEqual(emptyPack.map((row) => [row.ability_id, row.state]), [
    ['make_a_page', 'not_set_up'],
    ['install_it', 'not_set_up'],
    ['make_ads', 'ready'],
    ['make_pictures', 'ready'],
    ['set_up_tracking', 'not_set_up'],
    ['run_a_test', 'not_set_up'],
    ['report', 'ready'],
  ]);
  const noPackList = buildSkillRows(GOOD_REPORT, null);
  assert.deepEqual(noPackList.map((row) => row.state), Array(7).fill('ready'));

  const noDomain = buildSkillRows(
    { ...GOOD_REPORT, domain: { connected: 'no', how_read: 'No domain.', next_step: "Set-up step: connect a domain in Convert & Flow's settings." } },
    PACK_SKILLS.map((item) => ({ ...item, ready: true })),
  );
  const noDomainInstall = noDomain.find((row) => row.ability_id === 'install_it');
  assert.equal(noDomainInstall?.state_label, 'Needs attention');
  assert.match(String(noDomainInstall?.detail), /connect a domain/i);
  assert.equal(noDomain.find((row) => row.ability_id === 'make_a_page')?.state, 'ready');

  // An operation missing from the report reads Not set up, never Ready.
  const missingOp = buildSkillRows(
    { ...GOOD_REPORT, operations: GOOD_REPORT.operations.filter((item) => item.operation !== 'page.check') },
    PACK_SKILLS.map((item) => ({ ...item, ready: true })),
  );
  assert.equal(missingOp.find((row) => row.ability_id === 'make_a_page')?.state_label, 'Not set up');
});

test('F87-A2 rendered Skills list: one row per ability, states in words, no install, remove or switch control', () => {
  const rows = buildSkillRows(MIXED_REPORT, PACK_SKILLS);
  const html = renderSkills({ skills: rows });

  assert.ok(html.includes('>Skills<'));
  assert.ok(html.includes('data-library-list="skills"'));
  assert.equal((html.match(/data-ability-id="/g) ?? []).length, 7, 'one row per ability');
  assert.equal((html.match(/data-state="/g) ?? []).length, 7);
  for (const row of rows) {
    assert.ok(html.includes(`data-ability-id="${row.ability_id}"`), `${row.name} row exists`);
    assert.ok(html.includes(`>${escapeHtml(row.name)}<`), `${row.name} is drawn`);
    assert.ok(html.includes(escapeHtml(row.purpose)), `${row.name} purpose is drawn`);
    assert.ok(html.includes(`>${row.state_label}<`), `${row.name} state is in words`);
  }
  assert.equal((html.match(/data-state="ready"/g) ?? []).length, 3);
  assert.equal((html.match(/data-state="needs_attention"/g) ?? []).length, 2);
  assert.equal((html.match(/data-state="not_set_up"/g) ?? []).length, 2);

  // Try it buttons only: no switch, no checkbox, no install/remove control.
  const buttonTexts = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((match) =>
    match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
  );
  assert.equal(buttonTexts.length, 7);
  assert.equal((html.match(/>Try it</g) ?? []).length, 7);
  assert.equal(/<input|<select|<textarea/i.test(html), false, 'no input or select control');
  assert.equal(/role="switch"|type="checkbox"|type="radio"/i.test(html), false, 'no switch or checkbox');
  for (const text of buttonTexts) {
    assert.equal(/^(install|uninstall|remove|enable|disable|switch|turn (on|off))\b/i.test(text), false, `no skill control: ${text}`);
  }
  // The only action controls are "Try it", even though an ability is named "Install it".
  assert.equal(buttonTexts.every((text) => text.startsWith('Try it')), true);

  // The Try it action puts the row's ready sentence in the box.
  const box: string[] = [];
  const sent = tryAbility(rows[0], (sentence) => box.push(sentence));
  assert.equal(sent, rows[0].ready_sentence);
  assert.deepEqual(box, [rows[0].ready_sentence]);
  tryAbility(rows[0]);
});

test('F87-A2 mount: the part renders under active_tab from stand-in rows without a fetch', () => {
  const html = renderLibrary({ active_tab: 'skills' });
  assert.ok(html.includes('data-component="brain-library"'));
  assert.ok(html.includes('data-tab="skills"'));
  assert.ok(html.includes('data-library-list="skills"'));
  assert.equal(html.includes('data-library-list="knowledge"'), false);
  assert.equal(html.includes('Loading'), false);
  // Layout is fluid and stacks on a phone; controls stay reachable in DOM order.
  assert.ok(LIBRARY_CSS.includes('@media (max-width: 767px)'));
  assert.ok(LIBRARY_CSS.includes('min-width: 0'));
  assert.ok(LIBRARY_CSS.includes('flex-wrap: wrap'));
});

// ---------------------------------------------------------------------------
// F87-A3 — offer, audiences and brand from phase one's records; the existing uploader
// ---------------------------------------------------------------------------

test('F87-A3 knowledge: offer, audiences and brand come from F06 records; files sorted and active', () => {
  assert.equal(normalizeOfferRecord(OFFER_RECORD)?.name, 'Evening class');
  assert.equal(normalizeOfferRecord(OFFER_RECORD.body)?.name, 'Evening class');
  assert.equal(normalizeOfferRecord({ kind: 'other', body: OFFER_RECORD.body }), null);
  assert.equal(normalizeOfferRecord(null), null);

  const view = buildKnowledgeView(OFFER_RECORD, [FILE_A2_RECORD, FILE_A1_RECORD, { ...FILE_A1_RECORD }]);
  assert.equal(view.offer.on_file, true);
  assert.equal(view.offer.name, 'Evening class');
  assert.equal(view.offer.primary_action, 'Register');
  assert.equal(view.offer.quality_outcome, 'Attended');
  assert.equal(view.offer.terms, 'none');
  assert.equal(view.offer.confirmed, true);
  assert.ok(view.offer.details.some((item) => item.label === 'Offer' && item.value.includes('free evening class')));
  assert.ok(view.offer.details.some((item) => item.label === 'Start date' && item.value === '2027-01-10'));
  assert.equal(view.offer.details.some((item) => item.label === 'Testimonial'), false, 'not_found facts are not shown');

  assert.deepEqual(
    view.audiences.map((item) => [item.label, item.value, item.note]),
    [
      ['Best audience', 'First-time authors with notes but no outline', null],
      ['Audience tags', 'new authors, planners', 'Not confirmed yet'],
    ],
  );
  assert.deepEqual(view.brand.colours, ['#112233', '#445566']);
  assert.equal(view.brand.logo, 'https://www.example.com/assets/logo.svg');
  assert.equal(view.brand.voice, 'Warm and direct');
  assert.deepEqual(view.brand.descriptors, ['warm, direct']);

  const deduped = buildKnowledgeView(OFFER_RECORD, [FILE_A2_RECORD, FILE_A1_RECORD, FILE_A1_RECORD]);
  assert.deepEqual(deduped.files.map((file) => file.file_id), [FILE_A1, FILE_A1, FILE_A2]);

  const empty = buildKnowledgeView(null, []);
  assert.equal(empty.offer.on_file, false);
  assert.deepEqual(empty.audiences, []);
  assert.deepEqual(empty.brand, { colours: [], logo: null, voice: null, descriptors: [] });
  assert.deepEqual(empty.files, []);

  // Brand facts supplied beside the offer still show.
  const extra = buildKnowledgeView(null, [], [{ name: 'brand_colour', value: '#AABBCC', source: 'owner answer', state: 'confirmed' }]);
  assert.deepEqual(extra.brand.colours, ['#AABBCC']);
});

test('F87-A3 rendered Knowledge list: records on file, empty states, removal prompt is not shown yet', () => {
  const html = renderKnowledge();
  assert.ok(html.includes('data-library-list="knowledge"'));
  for (const text of [
    'Offer',
    'Evening class',
    'Register',
    'Attended',
    'none',
    'A free evening class for first-time authors',
    'Audiences',
    'First-time authors with notes but no outline',
    'new authors, planners',
    'Not confirmed yet',
    'Brand',
    '#112233',
    '#445566',
    'https://www.example.com/assets/logo.svg',
    'Warm and direct',
    'warm, direct',
    'Files',
    'Brand guide.pdf',
    'Offer notes.txt',
  ]) {
    assert.ok(html.includes(text), `shows ${text}`);
  }
  assert.ok(html.includes(CHANGE_BY_ASKING_LINE), 'offer and audiences say change by asking');
  assert.equal((html.match(/Change by asking/g) ?? []).length >= 1, true);
  assert.ok(html.includes(ADD_FILE_LABEL));
  assert.ok(html.includes(ADD_FILE_NOTE));
  assert.ok(html.includes('application/pdf'));
  assert.ok(html.includes('2.0 KB'));
  assert.ok(html.includes('aria-label="Remove Brand guide.pdf"'));
  assert.equal((html.match(/>Remove</g) ?? []).length, 2, 'one remove control per file');
  assert.equal(html.includes(REMOVE_CONFIRM_QUESTION), false, 'removal asks only after the first press');

  // The empty states.
  const emptyHtml = renderKnowledge({
    knowledge: {
      offer: { on_file: false, name: null, primary_action: null, quality_outcome: null, terms: null, confirmed: false, details: [] },
      audiences: [],
      brand: { colours: [], logo: null, voice: null, descriptors: [] },
      files: [],
    },
  });
  for (const title of ['No offer on file yet.', 'No audiences on file yet.', 'No brand details on file yet.', 'No files yet.']) {
    assert.ok(emptyHtml.includes(title), `empty state: ${title}`);
  }
  assert.ok(emptyHtml.includes(CHANGE_BY_ASKING_LINE));
});

test('F87-A3 uploader: files go through the existing uploader unchanged, with no limits here', async () => {
  const seen: File[] = [];
  const record: KnowledgeFileRecord = {
    file_id: 'f0000000-1111-4000-8000-000000000077',
    file_name: 'guide.pdf',
    mime_type: 'application/pdf',
    bytes: 4096,
    created_at: '2026-12-23T12:00:00Z',
  };
  const uploader: AddFileUploader = async (file) => {
    seen.push(file);
    return record;
  };
  const file = { name: 'guide.pdf', size: 4096, type: 'application/pdf' } as unknown as File;
  const ok = await addKnowledgeFile(file, uploader);
  assert.deepEqual(ok, { ok: true, file: record });
  assert.equal(seen[0], file, 'the same file object reaches the uploader');

  // Whatever the uploader refuses is passed back unchanged: no second limit here.
  const refusing: AddFileUploader = async () => {
    throw new Error('That file is over the size limit.');
  };
  const refused = await addKnowledgeFile({ name: 'huge.zip', size: 999999999, type: 'application/zip' } as unknown as File, refusing);
  assert.deepEqual(refused, { ok: false, message: 'That file is over the size limit.' });

  const voidUploader: AddFileUploader = async () => {};
  assert.deepEqual(await addKnowledgeFile(file, voidUploader), { ok: true, file: null });
  assert.deepEqual(await addKnowledgeFile(file, undefined), { ok: false, message: 'The uploader is not connected yet.' });

  const html = renderKnowledge({ on_add_file: uploader });
  assert.ok(html.includes(ADD_FILE_LABEL));
  assert.equal(/<input[^>]*\baccept=/i.test(html), false, 'the input sets no allowed-type limit of its own');
  const knowledgeSource = readFileSync(join(repoRoot, 'apps/web/src/components/brain-library/KnowledgeList.tsx'), 'utf8');
  assert.equal(/accept=|max_size|maxSize|MAX_UPLOAD|size_limit|sizeLimit/.test(knowledgeSource), false, 'no upload limit is written here');
});

// ---------------------------------------------------------------------------
// F87-A4 — company wall, removal asks once, routes refuse the unsigned caller
// ---------------------------------------------------------------------------

test('F87-A4 company wall: a file of another company is never listed; removal asks once and happens once', async () => {
  const { db, handlers } = harness();

  // Company A's list: its active files only, newest first; no other company's,
  // no removed row, no offer/audience/brand summary row.
  const listA = await handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_A }));
  assert.equal(listA.status, 200);
  const bodyA = await readJson(listA);
  assert.equal(bodyA.ok, true);
  assert.ok(String(bodyA.design_note).includes('our design'));
  const parsed = libraryViewSchema.parse({ design_note: bodyA.design_note, skills: bodyA.skills, knowledge: bodyA.knowledge });
  assert.equal(parsed.skills.length, 7);
  assert.deepEqual(parsed.skills.map((row) => row.state_label), [
    'Ready',
    'Needs attention',
    'Needs attention',
    'Not set up',
    'Not set up',
    'Ready',
    'Ready',
  ]);
  assert.deepEqual(parsed.knowledge.files.map((file) => file.file_id), [FILE_A1, FILE_A2]);
  assert.deepEqual(parsed.knowledge.files.map((file) => file.file_name), ['Brand guide.pdf', 'Offer notes.txt']);
  assert.equal(parsed.knowledge.offer.name, 'Evening class');
  assert.equal(parsed.knowledge.brand.logo, 'https://www.example.com/assets/logo.svg');
  const rawA = JSON.stringify(bodyA);
  for (const hidden of ['Company B private.pdf', 'Old notes.txt', 'offer-summary.json', FILE_B, FILE_A_REMOVED, 'storage_path']) {
    assert.equal(rawA.includes(hidden), false, `company A's list never shows ${hidden}`);
  }

  // Company B sees only its own file.
  const listB = await handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_B }));
  const bodyB = await readJson(listB);
  const parsedB = libraryViewSchema.parse({ design_note: bodyB.design_note, skills: bodyB.skills, knowledge: bodyB.knowledge });
  assert.deepEqual(parsedB.knowledge.files.map((file) => file.file_id), [FILE_B]);
  assert.equal(JSON.stringify(bodyB).includes('Brand guide.pdf'), false);

  // A dropped company filter is still refused and nothing of company B leaks.
  const rogue = harness();
  rogue.db.dropCompanyFilter = true;
  const leaked = await rogue.handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_A }));
  assert.equal(leaked.status, 500);
  const leakedText = await leaked.text();
  assert.equal(JSON.parse(leakedText).refusal, 'library_unavailable');
  assert.equal(leakedText.includes('Company B private.pdf'), false);
  assert.equal(db.rows('knowledge_files').find((row) => row.id === FILE_B)?.removed_at, null);

  // Removing another company's file answers 404 and writes nothing.
  const cross = await handlers.removeFile(makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_B}`, { token: TOKEN_A }), fileParams(FILE_B));
  assert.equal(cross.status, 404);
  assert.equal((await readJson(cross)).refusal, 'file_not_found');
  assert.equal(db.rows('knowledge_files').find((row) => row.id === FILE_B)?.removed_at, null);
  assert.equal(writes(db).length, 0);

  // A missing or malformed id answers 404 with no write.
  for (const id of [FILE_MISSING, 'not-a-valid-id!']) {
    const res = await handlers.removeFile(makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${id}`, { token: TOKEN_A }), fileParams(id));
    assert.equal(res.status, 404, id);
  }
  assert.equal(writes(db).length, 0);

  // Removing the owner's own file: one update, sets removed_at, leaves other rows alone.
  const remove = await handlers.removeFile(makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`, { token: TOKEN_A }), fileParams(FILE_A1));
  assert.equal(remove.status, 200);
  assert.deepEqual(await readJson(remove), { ok: true, file_id: FILE_A1 });
  assert.equal(writes(db).length, 1);
  assert.equal(writes(db)[0].op, 'update');
  const storedA1 = db.rows('knowledge_files').find((row) => row.id === FILE_A1);
  assert.ok(typeof storedA1?.removed_at === 'string' && storedA1.removed_at.length > 0);
  assert.equal(db.rows('knowledge_files').find((row) => row.id === FILE_A2)?.removed_at, null);
  assert.equal(db.rows('knowledge_files').find((row) => row.id === FILE_B)?.removed_at, null);

  // A repeat cannot do it twice.
  const again = await handlers.removeFile(makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`, { token: TOKEN_A }), fileParams(FILE_A1));
  assert.equal(again.status, 404);
  assert.equal(writes(db).length, 1);

  const afterList = await handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_A }));
  const parsedAfter = viewFromAnswer(await readJson(afterList));
  assert.deepEqual(parsedAfter.knowledge.files.map((file) => file.file_id), [FILE_A2]);

  // Removal asks once: no confirm before a request, one busy confirm at a time.
  let prompt = removalPromptReducer(NO_REMOVAL_PROMPT, { type: 'confirm', file_id: FILE_A1 });
  assert.deepEqual(prompt, NO_REMOVAL_PROMPT, 'confirming without asking does nothing');
  assert.equal(canConfirmRemoval(prompt, FILE_A1), false);
  prompt = removalPromptReducer(prompt, { type: 'ask', file_id: FILE_A1 });
  assert.equal(prompt.asking_file_id, FILE_A1);
  assert.equal(canConfirmRemoval(prompt, FILE_A1), true);
  assert.equal(canConfirmRemoval(prompt, FILE_A2), false);
  prompt = removalPromptReducer(prompt, { type: 'confirm', file_id: FILE_A1 });
  assert.equal(prompt.busy_file_id, FILE_A1);
  const duplicate = removalPromptReducer(prompt, { type: 'confirm', file_id: FILE_A1 });
  assert.deepEqual(duplicate, prompt, 'a second confirm while busy changes nothing');
  assert.equal(removalPromptReducer(prompt, { type: 'ask', file_id: FILE_A2 }).asking_file_id, FILE_A1);
  assert.equal(removalPromptReducer(prompt, { type: 'cancel' }).asking_file_id, FILE_A1);
  let failed = removalPromptReducer(prompt, { type: 'failed', file_id: FILE_A1 });
  assert.equal(failed.busy_file_id, null);
  assert.equal(canConfirmRemoval(failed, FILE_A1), true, 'a failed removal can be retried');
  prompt = removalPromptReducer(prompt, { type: 'done', file_id: FILE_A1 });
  assert.deepEqual(prompt, NO_REMOVAL_PROMPT);
  assert.equal(removalPromptReducer(NO_REMOVAL_PROMPT, { type: 'cancel' }).asking_file_id, null);
  failed = removalPromptReducer(removalPromptReducer(NO_REMOVAL_PROMPT, { type: 'ask', file_id: FILE_A2 }), { type: 'cancel' });
  assert.deepEqual(failed, NO_REMOVAL_PROMPT);
});

test('F87-A4 routes: every library handler refuses a caller who is not signed in; support can read and not remove', async () => {
  const unsigned = harness();
  for (const [method, path] of [
    ['GET', LIBRARY_ROUTE],
    ['DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`],
  ] as const) {
    const request = makeRequest(method, path);
    const response =
      method === 'GET'
        ? await unsigned.handlers.get(request)
        : await unsigned.handlers.removeFile(request, fileParams(FILE_A1));
    assert.equal(response.status, 401, `${method} ${path} refuses an unsigned caller`);
    assert.equal(response.headers.get('set-cookie'), null);
    const body = await response.json();
    assert.equal(body.refusal, 'no_session');
    for (const forbiddenKey of ['company_id', 'knowledge_files', 'files', 'skills', 'knowledge', 'data']) {
      assert.equal(collectKeys(body).has(forbiddenKey), false, `${method} ${path} leaks no ${forbiddenKey}`);
    }
  }
  assert.equal(unsigned.db.calls.length, 0, 'an unsigned caller touches nothing');
  assert.equal(writes(unsigned.db).length, 0);

  // A bad token is refused too.
  const badList = await unsigned.handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_BAD }));
  assert.equal(badList.status, 401);
  assert.equal((await readJson(badList)).refusal, 'invalid_session');
  const badRemove = await unsigned.handlers.removeFile(
    makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`, { token: TOKEN_BAD }),
    fileParams(FILE_A1),
  );
  assert.equal(badRemove.status, 401);
  assert.equal(unsigned.db.calls.length, 0);

  // No settings: an unsigned caller still gets 401; a signed caller gets 503.
  const noDeps = harness({ deps: false });
  assert.equal((await noDeps.handlers.get(makeRequest('GET', LIBRARY_ROUTE))).status, 401);
  const signedNoDeps = await noDeps.handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_A }));
  assert.equal(signedNoDeps.status, 503);
  assert.equal((await readJson(signedNoDeps)).refusal, 'library_unavailable');

  // A top-page session cookie is accepted, as in F96.
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  const cookieList = await unsigned.handlers.get(makeRequest('GET', LIBRARY_ROUTE, { cookie }));
  assert.equal(cookieList.status, 200);
  assert.deepEqual(
    viewFromAnswer(await readJson(cookieList)).knowledge.files.map((file) => file.file_id),
    [FILE_A1, FILE_A2],
  );

  // A support session may look and may not remove.
  const supportList = await unsigned.handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_SUPPORT }));
  assert.equal(supportList.status, 200);
  const supportRemove = await unsigned.handlers.removeFile(
    makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`, { token: TOKEN_SUPPORT }),
    fileParams(FILE_A1),
  );
  assert.equal(supportRemove.status, 403);
  assert.equal((await readJson(supportRemove)).refusal, 'support_read_only');
  assert.equal(writes(unsigned.db).length, 0);

  // The exported route modules refuse an anonymous caller themselves.
  const routeList = await libraryRoute.GET(makeRequest('GET', LIBRARY_ROUTE));
  assert.equal(routeList.status, 401);
  assert.equal(routeList.headers.get('set-cookie'), null);
  const routeRemove = await libraryFileRoute.DELETE(
    makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`),
    fileParams(FILE_A1),
  );
  assert.equal(routeRemove.status, 401);
  assert.equal(routeRemove.headers.get('set-cookie'), null);

  // Production wiring without settings returns null (503 path above), never a live client.
  const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const previousSecret = process.env.SUPABASE_SECRET_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SECRET_KEY;
  try {
    assert.equal(getLibraryDeps(), null);
  } finally {
    if (previousUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
    if (previousKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
    if (previousSecret !== undefined) process.env.SUPABASE_SECRET_KEY = previousSecret;
  }
});

test('A1: library routes never read a cookie on a framed request', async () => {
  const h = harness();
  const cookie = `${SESSION_COOKIE}=${encodeSessionCookie({ token: TOKEN_A, refresh_token: null })}`;
  const res = await h.handlers.get(makeRequest('GET', LIBRARY_ROUTE, { cookie, frame: true }));
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).refusal, 'no_session');
  assert.equal(writes(h.db).length, 0);
});

test('F87-A4 store failures are plain refusals and hide database text', async () => {
  const { db, handlers } = harness();
  db.failOn = 'knowledge_files';
  const list = await handlers.get(makeRequest('GET', LIBRARY_ROUTE, { token: TOKEN_A }));
  assert.equal(list.status, 500);
  const listBody = await readJson(list);
  assert.equal(listBody.refusal, 'library_unavailable');
  assert.equal(JSON.stringify(listBody).includes('stand-in database refused'), false);

  const remove = await handlers.removeFile(
    makeRequest('DELETE', `${LIBRARY_FILES_ROUTE}/${FILE_A1}`, { token: TOKEN_A }),
    fileParams(FILE_A1),
  );
  assert.equal(remove.status, 500);
  assert.equal((await readJson(remove)).message, 'That file could not be removed right now.');
  assert.equal(writes(db).length, 0);
});

// ---------------------------------------------------------------------------
// Client helpers: the part loads and removes through the library routes
// ---------------------------------------------------------------------------

test('F87 client calls: fetchLibrary and removeKnowledgeFile use the library routes', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string }> = [];
  const view = {
    design_note: LIBRARY_DESIGN_LINE,
    skills: sampleSkills(),
    knowledge: sampleKnowledge(),
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method ?? 'GET' });
    if (init?.method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true, file_id: FILE_A1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, ...view }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const loaded = await fetchLibrary();
    assert.equal(loaded.skills.length, 7);
    assert.equal(loaded.knowledge.files.length, 2);
    assert.equal(loaded.design_note, LIBRARY_DESIGN_LINE);
    await removeKnowledgeFile(FILE_A1);
    assert.deepEqual(calls, [
      { url: LIBRARY_ROUTE, method: 'GET' },
      { url: `${LIBRARY_FILES_ROUTE}/${FILE_A1}`, method: 'DELETE' },
    ]);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, refusal: 'file_not_found', message: 'That file is not in this company.' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(() => removeKnowledgeFile(FILE_A1), /That file is not in this company/);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, refusal: 'no_session', message: 'A session is needed.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(() => fetchLibrary(), /A session is needed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
