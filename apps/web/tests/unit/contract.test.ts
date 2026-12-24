import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as contract from '../../src/lib/contract/index';
import { moveFileDigest } from '../../src/lib/contract/digest';
import { sessionAnswerSchema } from '../../src/lib/auth/session-answer';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const fixturesDir = join(webRoot, 'tests/fixtures');
const contractDir = join(webRoot, 'src/lib/contract');

const contractDoc = readFileSync(join(repoRoot, 'docs/CONTRACT.md'), 'utf8');
const sql = readFileSync(join(repoRoot, 'supabase/migrations/0001_core.sql'), 'utf8');
const pkg = JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
};
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), 'utf8'));
}

function parseOk(schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown): void {
  const result = schema.safeParse(value);
  assert.equal(result.success, true, `expected valid: ${JSON.stringify(value).slice(0, 200)}`);
}

function parseFails(schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown, why = ''): void {
  const result = schema.safeParse(value);
  assert.equal(result.success, false, `expected refusal ${why}: ${JSON.stringify(value).slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// F64-A1 — every shape in the contract document is a zod schema with one
// sample file, and every sample loads through its schema.
// ---------------------------------------------------------------------------

function shapeRowsFromContract(): Array<{ shape: string; sample: string }> {
  const rows: Array<{ shape: string; sample: string }> = [];
  const re = /^\|\s*`?([a-z][a-z0-9-]+)`?\s*\|\s*`?([a-z0-9-]+\.json)`?\s*\|/gm;
  for (const match of contractDoc.matchAll(re)) {
    rows.push({ shape: match[1], sample: match[2] });
  }
  return rows;
}

test('F64-A1: every shape in docs/CONTRACT.md is a zod schema with one sample file and every sample loads', () => {
  const rows = shapeRowsFromContract();
  const registryNames = [...contract.SHAPE_NAMES].sort();
  assert.deepEqual(rows.map((row) => row.shape).sort(), registryNames, 'contract shape table equals the schema registry');
  assert.equal(rows.length, registryNames.length, 'one row per shape');

  const seen = new Set<string>();
  for (const row of rows) {
    assert.equal(seen.has(row.shape), false, `shape ${row.shape} listed once`);
    seen.add(row.shape);
    assert.equal(row.sample, `${row.shape}.json`, `sample file name for ${row.shape}`);
    const schema = (contract.SHAPES as Record<string, { parse: (v: unknown) => unknown; safeParse: (v: unknown) => { success: boolean } }>)[row.shape];
    assert.equal(typeof schema?.parse, 'function', `${row.shape} has a zod schema`);
    const sample = readFixture(row.shape);
    schema.parse(sample);
  }

  // F65/F96's frame session answer fixture sits beside the contract samples; it
  // belongs to src/lib/auth/session-answer.ts, not to a contract shape.
  assert.equal(sessionAnswerSchema.safeParse(readFixture('session-answer')).success, true);
  const fixtureFiles = readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort();
  const expectedFiles = [...rows.map((row) => row.sample), 'session-answer.json'].sort();
  assert.deepEqual(fixtureFiles, expectedFiles, 'exactly one sample file per shape plus the frame session answer fixture');
});

// ---------------------------------------------------------------------------
// SQL helpers for F64-A2 and F64-A3
// ---------------------------------------------------------------------------

function splitSqlStatements(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '-' && text[i + 1] === '-') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === "'") {
      buf += ch;
      i++;
      while (i < text.length) {
        buf += text[i];
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            buf += text[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '$') {
      const open = /^\$[A-Za-z_]*\$/.exec(text.slice(i));
      if (open) {
        const tag = open[0];
        const end = text.indexOf(tag, i + tag.length);
        if (end === -1) throw new Error('unterminated dollar quote in SQL');
        buf += text.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
    }
    if (ch === ';') {
      const stmt = buf.trim();
      if (stmt) out.push(stmt);
      buf = '';
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function splitTopLevel(body: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let cur = '';
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") {
          cur += body[i + 1];
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      cur += ch;
      continue;
    }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function createTableBodies(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const head = /create\s+table\s+if\s+not\s+exists\s+public\.([a-z_][a-z0-9_]*)\s*\(/gi;
  for (const match of text.matchAll(head)) {
    const openAt = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = openAt; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === "'") {
          if (text[i + 1] === "'") i++;
          else inString = false;
        }
        continue;
      }
      if (ch === "'") {
        inString = true;
        continue;
      }
      if (ch === '(') depth++;
      if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) throw new Error(`unclosed create table ${match[1]}`);
    found.set(match[1], text.slice(openAt + 1, end));
  }
  return found;
}

function columnsOf(body: string): string[] {
  const cols: string[] = [];
  for (const item of splitTopLevel(body)) {
    if (/^(constraint|primary\s+key|unique|foreign\s+key|check)\b/i.test(item)) continue;
    const m = /^([a-z_][a-z0-9_]*)\b/i.exec(item);
    if (m) cols.push(m[1].toLowerCase());
  }
  return cols;
}

const FORBIDDEN_FIELD =
  /(^|_)(token|password|passwd|secret|credential|authorization|cookie|email|e_mail|phone|mobile|contact|first_name|last_name|full_name|person_name|owner_name|user_name|display_name|api_key|access_token|refresh_token|auth_token|bearer_token|private_key)(_|$)/i;

type SqlAudit = {
  tables: Map<string, string[]>;
  problems: string[];
};

function auditSql(text: string): SqlAudit {
  const problems: string[] = [];
  const tables = new Map<string, string[]>();
  for (const [name, body] of createTableBodies(text)) {
    const cols = columnsOf(body);
    tables.set(name, cols);
    if (!cols.includes('company_id')) problems.push(`table ${name} has no company_id`);
    for (const col of cols) {
      if (FORBIDDEN_FIELD.test(col)) problems.push(`table ${name} column ${col} looks like a secret, name or contact detail`);
    }
  }
  const rls = new Set(
    [...text.matchAll(/alter\s+table\s+public\.([a-z_][a-z0-9_]*)\s+enable\s+row\s+level\s+security;/gi)].map((m) => m[1]),
  );
  const grants = new Set(
    [...text.matchAll(/grant\s+select,\s*insert,\s*update,\s*delete\s+on\s+public\.([a-z_][a-z0-9_]*)\s+to\s+authenticated;/gi)].map((m) => m[1]),
  );
  const policies = new Map<string, string>();
  const doBlocks = [...text.matchAll(/do\s+\$\$([\s\S]*?)\$\$;/gi)].map((m) => m[1]);
  for (const block of doBlocks) {
    const guard = /tablename\s*=\s*'([a-z_][a-z0-9_]*)'\s+and\s+policyname\s*=\s*'([a-z_][a-z0-9_]*)'/i.exec(block);
    const policy =
      /create\s+policy\s+([a-z_][a-z0-9_]*)\s+on\s+public\.([a-z_][a-z0-9_]*)\s+for\s+all\s+to\s+authenticated\s+using\s*\(company_id\s*=\s*public\.app_company_id\(\)\)\s+with\s+check\s*\(company_id\s*=\s*public\.app_company_id\(\)\)/i.exec(
        block,
      );
    if (!guard || !policy) continue;
    const [, tableName, policyName] = guard;
    const [, createdPolicy, policyTable] = policy;
    if (policyName !== `${tableName}_company_isolation` || createdPolicy !== policyName || policyTable !== tableName) {
      problems.push(`policy for ${tableName} mixes names (${policyName}, ${createdPolicy}, ${policyTable})`);
    }
    if (!/if\s+not\s+exists/i.test(block)) problems.push(`policy for ${tableName} is not guarded by if not exists`);
    policies.set(tableName, policyName);
  }
  for (const table of tables.keys()) {
    if (!rls.has(table)) problems.push(`table ${table} has row level security off`);
    if (!policies.has(table)) problems.push(`table ${table} has no company isolation row rule`);
    if (!grants.has(table)) problems.push(`table ${table} is not granted to authenticated`);
  }
  return { tables, problems };
}

// ---------------------------------------------------------------------------
// F64-A2 — every table in the file has company_id and row rules on; a table
// added without either fails the test.
// ---------------------------------------------------------------------------

test('F64-A2: every table in 0001_core.sql has company_id and row rules on in the same file', () => {
  const audit = auditSql(sql);
  const expected = contract.CORE_TABLES.map((t) => t.table).sort();
  assert.deepEqual([...audit.tables.keys()].sort(), expected, 'the file creates exactly the F64 tables');
  assert.equal(audit.tables.size, 14);
  assert.deepEqual(audit.problems, [], 'every table carries company_id, row rules and a company policy');

  // The same audit must fail a table added without company_id and without row rules.
  const bad = auditSql('create table if not exists public.oops (\n  id uuid primary key\n);\n');
  assert.equal(bad.tables.size, 1);
  assert.ok(bad.problems.some((p) => p.includes('no company_id')), 'a table without company_id fails');
  assert.ok(bad.problems.some((p) => p.includes('row level security off')), 'a table without row rules fails');
  assert.ok(bad.problems.some((p) => p.includes('no company isolation row rule')), 'a table without a policy fails');

  // Positive checks on the shape of the policy and the paired box key.
  assert.ok(sql.includes('create or replace function public.app_company_id()'));
  assert.ok(sql.includes("auth.jwt() -> 'app_metadata' ->> 'company_id'"));
  assert.ok(audit.tables.get('paired_boxes')?.includes('public_key'));
  assert.equal(audit.tables.get('paired_boxes')?.includes('private_key'), false);
  assert.ok(audit.tables.get('companies')?.includes('app_on'));
  const companiesBody = createTableBodies(sql).get('companies') ?? '';
  assert.ok(/app_on boolean not null default false/.test(companiesBody), 'the app is off for every company by default');
});

// ---------------------------------------------------------------------------
// F64-A3 — the file can be applied twice with no error and no change the
// second time (idempotent statement forms, simulated against a schema state).
// ---------------------------------------------------------------------------

type SqlStatement =
  | { kind: 'table'; name: string }
  | { kind: 'index'; name: string; table: string }
  | { kind: 'function'; name: string }
  | { kind: 'rls'; name: string }
  | { kind: 'grant' }
  | { kind: 'role'; role: string }
  | { kind: 'policy'; name: string; table: string }
  | { kind: 'unsafe'; reason: string };

function classifyStatement(stmt: string): SqlStatement {
  const oneLine = stmt.replace(/\s+/g, ' ').trim();
  let m = /^create table if not exists public\.([a-z_][a-z0-9_]*)\s*\(/i.exec(oneLine);
  if (m) return { kind: 'table', name: m[1] };
  m = /^create (?:unique )?index if not exists ([a-z_][a-z0-9_]*) on public\.([a-z_][a-z0-9_]*)/i.exec(oneLine);
  if (m) return { kind: 'index', name: m[1], table: m[2] };
  m = /^create or replace function public\.([a-z_][a-z0-9_]*)\s*\(/i.exec(oneLine);
  if (m) return { kind: 'function', name: m[1] };
  m = /^alter table public\.([a-z_][a-z0-9_]*) enable row level security$/i.exec(oneLine);
  if (m) return { kind: 'rls', name: m[1] };
  if (/^grant /i.test(oneLine)) return { kind: 'grant' };
  if (/^do \$\$/.test(stmt)) {
    const inner = /^do \$\$([\s\S]*)\$\$$/i.exec(stmt)?.[1] ?? '';
    if (!/if not exists/i.test(inner)) return { kind: 'unsafe', reason: 'do block without if not exists' };
    const role = /create role ([a-z_][a-z0-9_]*)/i.exec(inner);
    if (role) return { kind: 'role', role: role[1] };
    const policy = /create policy ([a-z_][a-z0-9_]*) on public\.([a-z_][a-z0-9_]*)/i.exec(inner);
    if (policy) return { kind: 'policy', name: policy[1], table: policy[2] };
    return { kind: 'unsafe', reason: 'do block does nothing known' };
  }
  return { kind: 'unsafe', reason: `statement is not idempotent or not known: ${oneLine.slice(0, 80)}` };
}

type SqlState = {
  tables: Set<string>;
  indexes: Set<string>;
  functions: Set<string>;
  rls: Set<string>;
  policies: Map<string, string>;
  roles: Set<string>;
  grants: Set<string>;
};

function emptySqlState(): SqlState {
  return {
    tables: new Set(),
    indexes: new Set(),
    functions: new Set(),
    rls: new Set(),
    policies: new Map(),
    roles: new Set(),
    grants: new Set(),
  };
}

function applySqlOnce(state: SqlState, text: string): { created: string[]; errors: string[] } {
  const created: string[] = [];
  const errors: string[] = [];
  for (const stmt of splitSqlStatements(text)) {
    const info = classifyStatement(stmt);
    switch (info.kind) {
      case 'unsafe':
        errors.push(info.reason);
        break;
      case 'table':
        if (!state.tables.has(info.name)) {
          state.tables.add(info.name);
          created.push(`table:${info.name}`);
        }
        break;
      case 'index':
        if (!state.indexes.has(info.name)) {
          state.indexes.add(info.name);
          created.push(`index:${info.name}`);
        }
        break;
      case 'function':
        if (!state.functions.has(info.name)) {
          state.functions.add(info.name);
          created.push(`function:${info.name}`);
        }
        break;
      case 'rls':
        if (!state.rls.has(info.name)) {
          state.rls.add(info.name);
          created.push(`rls:${info.name}`);
        }
        break;
      case 'role':
        if (!state.roles.has(info.role)) {
          state.roles.add(info.role);
          created.push(`role:${info.role}`);
        }
        break;
      case 'policy':
        if (!state.policies.has(info.name)) {
          state.policies.set(info.name, info.table);
          created.push(`policy:${info.name}`);
        }
        break;
      case 'grant': {
        const key = stmt.replace(/\s+/g, ' ').trim();
        if (!state.grants.has(key)) {
          state.grants.add(key);
          created.push('grant');
        }
        break;
      }
    }
  }
  return { created, errors };
}

function snapshotSqlState(state: SqlState): string {
  return JSON.stringify({
    tables: [...state.tables].sort(),
    indexes: [...state.indexes].sort(),
    functions: [...state.functions].sort(),
    rls: [...state.rls].sort(),
    policies: [...state.policies.entries()].sort(),
    roles: [...state.roles].sort(),
    grants: [...state.grants].sort(),
  });
}

test('F64-A3: 0001_core.sql applies twice with no error and no change the second time', () => {
  const state = emptySqlState();
  const first = applySqlOnce(state, sql);
  assert.deepEqual(first.errors, [], 'every statement is one of the idempotent forms');
  assert.equal(state.tables.size, 14);
  assert.equal(state.rls.size, 14);
  assert.equal(state.policies.size, 14);
  assert.equal(state.functions.size, 1);
  assert.equal(state.roles.size, 1);
  assert.ok(first.created.length > 0);
  const afterFirst = snapshotSqlState(state);

  const second = applySqlOnce(state, sql);
  assert.deepEqual(second.errors, [], 'the second application has no error');
  assert.deepEqual(second.created, [], 'the second application creates or changes nothing');
  assert.equal(snapshotSqlState(state), afterFirst, 'schema state is identical after the second application');

  // A non-idempotent form would be refused by the same check.
  const badState = emptySqlState();
  const bad = applySqlOnce(badState, 'create table public.oops (id uuid);\ncreate index oops_idx on public.oops (id);\n');
  assert.equal(bad.errors.length, 2, 'bare create table and create index are refused as non-idempotent');
});

// ---------------------------------------------------------------------------
// F64-A4 — no shape, table or sample holds a field for a secret value, a
// person's name or a contact detail.
// ---------------------------------------------------------------------------

function schemaKeysFromSource(src: string): string[] {
  const keys = new Set<string>();
  const re = /\b([a-z][a-z0-9_]*)\s*:\s*(?:z\.|[a-zA-Z_][a-zA-Z0-9_]*Schema\b)/g;
  for (const match of src.matchAll(re)) keys.add(match[1]);
  return [...keys];
}

function collectFixtureKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectFixtureKeys(item, into);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      into.add(key);
      collectFixtureKeys(item, into);
    }
  }
  return into;
}

function collectStrings(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, into);
  }
  return into;
}

test('F64-A4: no shape, table or sample holds a field for a secret value, a person\'s name or a contact detail', () => {
  // The detector itself catches obvious forbidden fields.
  const sampleKeys = schemaKeysFromSource('const s = z.strictObject({ api_key: z.string(), email: z.string(), full_name: z.string() });');
  assert.ok(sampleKeys.includes('api_key') && sampleKeys.includes('email') && sampleKeys.includes('full_name'));
  for (const key of sampleKeys) assert.ok(FORBIDDEN_FIELD.test(key), `detector catches ${key}`);

  // Every field declared in the contract source.
  const sourceKeys = new Set<string>();
  for (const file of readdirSync(contractDir).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(join(contractDir, file), 'utf8');
    for (const key of schemaKeysFromSource(src)) sourceKeys.add(key);
  }
  assert.ok(sourceKeys.size > 80, 'fields were read from the contract source');
  for (const key of sourceKeys) {
    assert.equal(FORBIDDEN_FIELD.test(key), false, `contract field ${key} is not a secret, person name or contact detail`);
  }

  // Every column of every table.
  const audit = auditSql(sql);
  for (const [table, cols] of audit.tables) {
    for (const col of cols) {
      assert.equal(FORBIDDEN_FIELD.test(col), false, `${table}.${col} is not a secret, person name or contact detail`);
    }
  }

  // Every key and every text value of every sample file.
  const fixtureKeys = new Set<string>();
  const fixtureStrings: string[] = [];
  for (const file of readdirSync(fixturesDir).filter((f) => f.endsWith('.json'))) {
    const value = JSON.parse(readFileSync(join(fixturesDir, file), 'utf8')) as unknown;
    collectFixtureKeys(value, fixtureKeys);
    if (file !== 'app-command.json') {
      assert.equal(JSON.stringify(value).includes('"name"'), false, `${file} has no bare name field`);
    }
    collectStrings(value, fixtureStrings);
  }
  for (const key of fixtureKeys) {
    assert.equal(FORBIDDEN_FIELD.test(key), false, `sample field ${key} is not a secret, person name or contact detail`);
  }
  const emailPattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  for (const value of fixtureStrings) {
    assert.equal(emailPattern.test(value), false, `sample value ${value} holds no email address`);
  }
});

// ---------------------------------------------------------------------------
// F64-A5 — the header line has one shape and one sample; no screen, model
// call or engine call in this piece.
// ---------------------------------------------------------------------------

test('F64-A5: the header line has one shape and one sample, and this piece has no screen, model call or engine call', () => {
  const headerRows = shapeRowsFromContract().filter((row) => row.shape === 'header-line');
  assert.equal(headerRows.length, 1, 'one header-line shape in the contract');
  assert.equal(headerRows[0].sample, 'header-line.json');
  assert.equal(readdirSync(fixturesDir).filter((f) => f.startsWith('header-line')).length, 1, 'one header-line sample file');
  assert.equal(contract.SHAPES['header-line'], contract.headerLineSchema);

  const sample = contract.headerLineSchema.parse(readFixture('header-line')) as contract.HeaderLine;
  const line = contract.renderHeaderLine(sample);
  assert.equal(/[\r\n]/.test(line), false, 'the header line is one line');
  assert.ok(line.includes(sample.origin_tag), 'carries the origin tag');
  assert.ok(line.includes(sample.campaign_run_id as string), 'carries the campaign run id');
  assert.ok(line.includes(sample.working_mode), 'carries the working mode');
  assert.ok(line.includes('Use Skill 86 for this campaign.'), 'carries the fixed words');
  assert.deepEqual(contract.parseHeaderLine(line), sample, 'the line parses back to the same shape');

  const noCampaign = contract.headerLineSchema.parse({
    origin_tag: contract.originTagForChat('chat_demo_1'),
    campaign_run_id: null,
    working_mode: 'do_it_for_me',
    fixed_words: 'Use Skill 86 for this campaign.',
  }) as contract.HeaderLine;
  const noCampaignLine = contract.renderHeaderLine(noCampaign);
  assert.ok(noCampaignLine.includes('campaign=no campaign yet'), 'no campaign renders as the exact words');
  assert.deepEqual(contract.parseHeaderLine(noCampaignLine), noCampaign);

  assert.equal(contract.originTagForChat('chat_demo_1'), 'studio:chat_demo_1');
  parseOk(contract.originTagSchema, 'studio:chat_demo_1');
  parseFails(contract.originTagSchema, 'studio:', 'empty chat id');
  parseFails(contract.originTagSchema, 'studio:chat 1', 'space in chat id');
  parseFails(contract.headerLineSchema, { ...sample, fixed_words: 'Use Skill 85 for this campaign.' }, 'wrong fixed words');
  parseFails(contract.headerLineSchema, { ...sample, working_mode: 'let_me_drive' }, 'unknown working mode');
  parseFails(contract.headerLineSchema, { ...sample, campaign_run_id: 'run one' }, 'space in run id');
  parseFails(contract.headerLineSchema, { ...sample, extra: true }, 'unknown field');
  assert.throws(() => contract.parseHeaderLine(`${line}\nsecond line`));
  assert.throws(() => contract.parseHeaderLine('not a header line'));

  // No screen, no model call and no call to the engine in this piece: every
  // import in the contract folder is zod, node:crypto for the digest helper, or
  // a sibling file; there is no .tsx, no network call and no provider library.
  const files = readdirSync(contractDir);
  assert.ok(files.every((f) => f.endsWith('.ts')), 'the contract folder holds only .ts files, no screens');
  const allowedModules = new Set(['zod', 'node:crypto']);
  for (const file of files) {
    const src = readFileSync(join(contractDir, file), 'utf8');
    const modules = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    for (const mod of modules) {
      assert.ok(mod.startsWith('./') || allowedModules.has(mod), `${file} imports only zod or a sibling, not ${mod}`);
    }
    assert.equal(/\bfetch\s*\(/.test(src), false, `${file} makes no network call`);
    assert.equal(/node:https?|axios|openai|anthropic|@vercel\/sandbox|@supabase|openclaw/i.test(src), false, `${file} calls no model or engine`);
  }
  for (const dep of Object.keys(pkg.dependencies)) {
    assert.equal(/^(openai|@anthropic-ai\/sdk|@google\/generative-ai|@google\/genai|cohere-ai|mistralai)$/.test(dep), false, `${dep} is a model SDK`);
  }
  assert.ok(contractDoc.includes('makes no screen, no route, no model call and no call to the engine'));
});

// ---------------------------------------------------------------------------
// F64-A6 — the scaffold installs and its test run passes with exactly the
// libraries listed under "New software", each with its licence recorded.
// ---------------------------------------------------------------------------

test('F64-A6: the scaffold installs with exactly the listed libraries and every licence is recorded', () => {
  const expectedDependencies = [
    '@supabase/ssr', '@supabase/supabase-js', '@vercel/sandbox', '@xyflow/react', 'framer-motion', 'lucide-react',
    'next', 'react', 'react-dom', 'react-grid-layout', 'react-markdown', 'recharts', 'tailwindcss', 'zod', 'zustand',
  ].sort();
  const expectedDevDependencies = [
    '@playwright/test', '@types/node', '@types/react', '@types/react-dom', 'autoprefixer', 'postcss', 'tsx', 'typescript',
  ].sort();
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), expectedDependencies, 'runtime libraries are exactly New software');
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), expectedDevDependencies, 'dev tools are exactly the scaffold tools');

  const expectedMajor: Record<string, number> = {
    next: 16, react: 19, 'react-dom': 19, 'lucide-react': 0, 'framer-motion': 12, recharts: 3, 'react-markdown': 9,
    zod: 4, zustand: 5, tailwindcss: 3, '@xyflow/react': 13, 'react-grid-layout': 3, '@supabase/supabase-js': 2,
    '@supabase/ssr': 0, '@vercel/sandbox': 5, typescript: 5, tsx: 4, '@types/node': 20, '@types/react': 19,
    '@types/react-dom': 19, postcss: 8, autoprefixer: 10, '@playwright/test': 1,
  };
  assert.equal(pkg.dependencies['@xyflow/react'], '13.1.0');
  assert.equal(pkg.dependencies['react-grid-layout'], '3.1.0');
  for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const major = Number(range.replace(/^[^0-9]*/, '').split('.')[0]);
    assert.equal(major, expectedMajor[name], `${name} keeps major version ${expectedMajor[name]}`);
  }

  // The README licence table names every package, its exact version range and its licence.
  const licenceRows = new Map<string, { version: string; licence: string }>();
  const rowRe = /^\|\s*([@A-Za-z0-9/_.-]+)\s*\|\s*([^|]+?)\s*\|\s*([A-Za-z0-9.-]+)\s*\|\s*([^|]+?)\s*\|$/gm;
  for (const match of readme.matchAll(rowRe)) {
    if (!/^[\^~]?\d/.test(match[2])) continue; // skip the table's own header and rule rows
    licenceRows.set(match[1], { version: match[2], licence: match[3] });
  }
  const allLibs = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.deepEqual([...licenceRows.keys()].sort(), Object.keys(allLibs).sort(), 'README records a row for every library');
  for (const [name, version] of Object.entries(allLibs)) {
    const row = licenceRows.get(name);
    assert.ok(row, `${name} has a licence row`);
    assert.equal(row.version, version, `${name} version recorded matches package.json`);
    assert.ok(['MIT', 'ISC', 'Apache-2.0'].includes(row.licence), `${name} licence is a known licence`);
    const installedPkg = JSON.parse(readFileSync(join(webRoot, 'node_modules', name, 'package.json'), 'utf8')) as { license?: string };
    assert.equal(row.licence, installedPkg.license, `${name} recorded licence matches the installed package`);
  }
  assert.equal(licenceRows.get('lucide-react')?.licence, 'ISC');
  assert.equal(licenceRows.get('@vercel/sandbox')?.licence, 'Apache-2.0');
  assert.equal(licenceRows.get('typescript')?.licence, 'Apache-2.0');
  assert.equal(licenceRows.get('@playwright/test')?.licence, 'Apache-2.0');

  // Installed, locked and wired to node:test (no vitest).
  const lock = JSON.parse(readFileSync(join(webRoot, 'package-lock.json'), 'utf8')) as {
    lockfileVersion: number;
    packages: Record<string, { version?: string; dev?: boolean; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
  };
  assert.ok(lock.lockfileVersion >= 2);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
  for (const name of Object.keys(allLibs)) {
    assert.ok(lock.packages[`node_modules/${name}`], `${name} is in package-lock.json`);
    assert.equal(existsSync(join(webRoot, 'node_modules', name, 'package.json')), true, `${name} is installed`);
  }
  assert.equal(Object.keys(lock.packages).some((key) => key.includes('vitest')), false, 'no vitest anywhere');
  assert.equal(JSON.stringify(pkg).includes('vitest'), false, 'no vitest in package.json');
  assert.equal(pkg.scripts['test:unit'], 'node --import tsx --test --test-timeout=120000 tests/unit/*.test.ts');
  assert.ok(pkg.scripts.build, 'build script present');
});

// ---------------------------------------------------------------------------
// The rest of the contract: commands, block map, cards, slots and cloud shapes.
// ---------------------------------------------------------------------------

const commandSamples: Record<string, Record<string, unknown>> = {
  'campaign.stop': { run_id: 'run-a' },
  'page.block_map': { page: 'run-a:solo:A', revision: 3 },
  'page.move_section_up': { page: 'run-a:solo:A', revision: 3, block_id: 'block_section_2' },
  'page.move_section_down': { page: 'run-a:solo:A', revision: 3, block_id: 'block_section_1' },
  'page.copy_section': { page: 'run-a:solo:A', revision: 3, block_id: 'block_section_1' },
  'page.hide_section': { page: 'run-a:solo:A', revision: 3, block_id: 'block_section_1' },
  'page.show_section': { page: 'run-a:solo:A', revision: 3, block_id: 'block_section_1' },
  'page.delete_section': { page: 'run-a:solo:A', revision: 3, block_id: 'block_section_1' },
  'page.set_style': { page: 'run-a:solo:A', revision: 3, block_id: 'block_picture_1', property: 'corner', value: 12 },
  'page.swap_picture': { page: 'run-a:solo:A', revision: 3, block_id: 'block_picture_1', media_ref: 'media_demo_2' },
  'page.history': { page: 'run-a:solo:A' },
  'page.versions': { page: 'run-a:solo:A' },
  'page.undo_revision': { page: 'run-a:solo:A', revision: 3, block_id: 'page' },
  'page.redo_revision': { page: 'run-a:solo:A', revision: 3, block_id: 'page' },
  'page.restore_revision': { page: 'run-a:solo:A', revision: 3, block_id: 'page', target_revision: 1 },
  'map.read': { target: { target_kind: 'campaign', target_id: 'run-a' } },
  'tile.data': {
    measure: 'visitors', grouping: 'day', period: { kind: 'range', start: '2026-12-01', end: '2026-12-07' },
    filters: { campaign_id: null, source: null, ad_network: null },
  },
  'tile.request': {
    title: 'Visitors by day', measure: 'visitors', grouping: 'day', period: { kind: 'days', days: 30 },
    filters: { campaign_id: 'run-a', source: null, ad_network: null },
  },
  'quiz.step_pages': { page: 'quiz_demo_1', revision: 2 },
  'quiz.change_text': { page: 'quiz_demo_1:step_1', revision: 2, block_id: 'step_1_heading', offset: 0, old_words: 'Question one', new_words: 'Which goal?' },
  'quiz.add_step': { page: 'quiz_demo_1', revision: 2, block_id: 'step_1' },
  'quiz.remove_step': { page: 'quiz_demo_1', revision: 2, block_id: 'step_2' },
  'quiz.move_step_up': { page: 'quiz_demo_1', revision: 2, block_id: 'step_2' },
  'quiz.move_step_down': { page: 'quiz_demo_1', revision: 2, block_id: 'step_1' },
  'design.import': { link: 'https://www.figma.com/design/demoFileKey/Demo?node-id=1-2' },
  'design.link_state': {},
};

test('commands: every app command has an input schema; every page-changing input carries page, revision and block_id', () => {
  assert.equal(contract.APP_COMMANDS.length, 26);
  assert.equal(new Set(contract.APP_COMMANDS.map((c) => c.name)).size, 26);
  const counts: Record<string, number> = {};
  for (const spec of contract.APP_COMMANDS) {
    counts[spec.piece] = (counts[spec.piece] ?? 0) + 1;
    assert.equal(spec.needs_model, false);
    assert.ok(spec.label.length > 0);
    const sample = commandSamples[spec.name];
    assert.ok(sample, `a sample input exists for ${spec.name}`);
    parseOk(contract.appCommandSchema, { name: spec.name, input: sample });
    if (spec.changes_page) {
      for (const field of ['page', 'revision', 'block_id']) {
        assert.ok(field in sample, `${spec.name} carries ${field}`);
        const missing = { ...sample };
        delete missing[field];
        parseFails(spec.input, missing, `${spec.name} without ${field}`);
      }
    }
  }
  assert.deepEqual(counts, { F66: 1, F67: 7, F68: 2, F69: 5, F70: 1, F71: 2, F72: 6, F106: 2 });
  parseFails(contract.appCommandSchema, { name: 'page.explode', input: {} }, 'unknown command');
  parseFails(contract.appCommandSchema, { name: 'page.block_map', input: { page: 'run-a:solo:A', revision: 3, extra: 1 } }, 'extra input field');

  // F69 page-level commands name the whole page with block_id "page".
  for (const name of ['page.undo_revision', 'page.redo_revision', 'page.restore_revision']) {
    parseFails(contract.appCommandSchema, { name, input: { ...commandSamples[name], block_id: 'block_1' } }, 'wrong block id');
  }
  parseFails(contract.appCommandSchema, {
    name: 'page.restore_revision',
    input: { page: 'run-a:solo:A', revision: 3, block_id: 'page' },
  }, 'restore without target_revision');

  // F68's fixed style list and its ranges.
  assert.deepEqual(contract.STYLE_PROPERTIES.map((entry) => entry.property), [
    'corner', 'fit', 'opacity', 'visible', 'text_size', 'bold', 'italic', 'underline', 'strike_through', 'alignment', 'colour', 'link',
  ]);
  for (const entry of contract.STYLE_PROPERTIES) parseOk(contract.stylePropertySchema, entry.property);
  const style = (property: string, value: unknown) => ({ name: 'page.set_style', input: { page: 'run-a:solo:A', revision: 3, block_id: 'block_1', property, value } });
  parseOk(contract.appCommandSchema, style('corner', 0));
  parseOk(contract.appCommandSchema, style('corner', 48));
  parseFails(contract.appCommandSchema, style('corner', 49), 'corner too big');
  parseFails(contract.appCommandSchema, style('corner', -1), 'corner below zero');
  parseFails(contract.appCommandSchema, style('corner', 1.5), 'corner not whole');
  parseOk(contract.appCommandSchema, style('opacity', 10));
  parseOk(contract.appCommandSchema, style('opacity', 100));
  parseFails(contract.appCommandSchema, style('opacity', 9), 'opacity too low');
  parseFails(contract.appCommandSchema, style('opacity', 101), 'opacity too high');
  parseOk(contract.appCommandSchema, style('fit', 'fill the box'));
  parseOk(contract.appCommandSchema, style('fit', 'fit inside it'));
  parseFails(contract.appCommandSchema, style('fit', 'stretch'), 'unknown fit');
  parseOk(contract.appCommandSchema, style('visible', false));
  parseOk(contract.appCommandSchema, style('text_size', '2xl'));
  parseFails(contract.appCommandSchema, style('text_size', 'huge'), 'unknown text size');
  parseOk(contract.appCommandSchema, style('strike_through', true));
  parseOk(contract.appCommandSchema, style('alignment', 'centre'));
  parseFails(contract.appCommandSchema, style('alignment', 'center'), 'not our word');
  parseOk(contract.appCommandSchema, style('colour', '#112233'));
  parseFails(contract.appCommandSchema, style('colour', 'red'), 'colour not hex');
  parseOk(contract.appCommandSchema, style('link', 'https://www.example.com/class'));
  parseFails(contract.appCommandSchema, style('link', 'two words'), 'link with a space');
  parseFails(contract.appCommandSchema, style('font', 'Inter'), 'property not on the list');

  // F71 catalogue boundaries and F106 link.
  parseFails(contract.appCommandSchema, { name: 'tile.data', input: { ...commandSamples['tile.data'], period: { kind: 'days', days: 3 } } }, 'period not 1, 7 or 30');
  parseFails(contract.appCommandSchema, { name: 'tile.data', input: { ...commandSamples['tile.data'], measure: 'revenue' } }, 'measure not in catalogue');
  parseFails(contract.appCommandSchema, { name: 'design.import', input: { link: 'http://www.figma.com/design/x' } }, 'not https');
});

test('block map: all seven kinds in order, offsets, parents and the card label words', () => {
  const sample = contract.blockMapSchema.parse(readFixture('block-map')) as contract.BlockMap;
  assert.deepEqual(sample.blocks.map((b) => b.kind), ['section', 'heading', 'text', 'list_item', 'picture', 'button', 'form']);
  for (const [kind, label] of Object.entries(contract.BLOCK_KIND_LABELS)) {
    parseOk(contract.blockKindSchema, kind);
    assert.ok(label.length > 0);
  }
  assert.equal(contract.BLOCK_KIND_LABELS.list_item, 'List item');
  for (let i = 1; i < sample.blocks.length; i++) {
    assert.ok(sample.blocks[i].start >= sample.blocks[i - 1].start, 'ordered by start');
    assert.ok(sample.blocks[i].end >= sample.blocks[i].start, 'end is not before start');
  }
  parseFails(contract.blockMapSchema, { ...sample, blocks: [{ ...sample.blocks[0], start: 10, end: 20 }, { ...sample.blocks[1], start: 5, end: 8 }] }, 'unordered');
  parseFails(contract.blockMapSchema, { ...sample, blocks: [{ ...sample.blocks[0], block_id: 'dup' }, { ...sample.blocks[1], block_id: 'dup' }] }, 'duplicate block id');
  parseFails(contract.blockMapSchema, { page: 'p', revision: 1, blocks: [{ block_id: 'a', kind: 'text', parent_id: 'missing', start: 0, end: 1 }] }, 'missing parent');
  parseFails(contract.blockMapSchema, { page: 'p', revision: 1, blocks: [{ block_id: 'a', kind: 'heading', parent_id: null, start: 5, end: 4 }] }, 'end before start');
});

test('new card kinds: eleven kinds, each with a payload schema, and an unknown kind is not one of them', () => {
  assert.equal(contract.APP_CARD_KINDS.length, 11);
  for (const kind of contract.APP_CARD_KINDS) {
    assert.equal(contract.isAppCardKind(kind), true);
    const shapeName = contract.APP_CARD_KIND_SHAPES[kind];
    assert.ok(shapeName in contract.SHAPES, `${kind} payload shape ${shapeName} is in the registry`);
    assert.equal(contract.APP_CARD_PAYLOAD_SCHEMAS[kind], (contract.SHAPES as Record<string, unknown>)[shapeName]);
  }
  assert.equal(contract.isAppCardKind('unknown_kind'), false);
  assert.equal(contract.isAppCardKind('page'), false, 'phase one card kinds are not app card kinds');
  parseFails(contract.appCardKindSchema, 'picture-ish');

  // Payload checks that matter to F69, F70, F71 and F72.
  parseFails(contract.historyListSchema, {
    page: 'p',
    entries: [
      { revision: 1, at: '2026-12-22T14:10:00Z', by: 'agent', description: 'first' },
      { revision: 2, at: '2026-12-22T14:20:00Z', by: 'agent', description: 'second' },
    ],
  }, 'history not newest first');
  parseFails(contract.mapSchema, {
    target: { target_kind: 'quiz', target_id: 'q' },
    boxes: [{ box_id: 'a', box_number: 1, box_name: 'One', picture_ref: null, state: 'ready' }],
    connections: [{ from_box_id: 'a', to_box_id: 'missing', label: 'Always' }],
  }, 'connection to an unknown box');
  const tile = contract.tileDataSchema.parse(readFixture('tile-data')) as contract.TileData;
  assert.equal(tile.rows[1].value, 'not counted');
  parseFails(contract.tileDataSchema, { ...tile, rows: [{ ...tile.rows[0], value: null }] }, 'null is not a number or not counted');
  parseFails(contract.quizStepsSchema, { ...(readFixture('quiz-steps') as Record<string, unknown>), steps: [{ ...((readFixture('quiz-steps') as { steps: Record<string, unknown>[] }).steps[0]), step_number: 2 }] }, 'steps numbered wrongly');
});

test('part slots: every slot names a real host, piece and mount, and the main cross-piece parts are listed', () => {
  const slots = contract.partSlotsSchema.parse(readFixture('part-slots')) as contract.PartSlot[];
  assert.deepEqual(slots, contract.PART_SLOTS);
  assert.equal(new Set(slots.map((s) => s.slot)).size, slots.length);
  for (const slot of slots) {
    assert.notEqual(slot.host, slot.piece, `${slot.slot} is a part from another piece`);
    parseOk(contract.pieceIdSchema, slot.host);
    parseOk(contract.pieceIdSchema, slot.piece);
  }
  const bySlot = new Map(slots.map((s) => [s.slot, s]));
  const expect = (slot: string, host: string, piece: string) => {
    const found = bySlot.get(slot);
    assert.ok(found, `slot ${slot} exists`);
    assert.equal(found.host, host, `${slot} host`);
    assert.equal(found.piece, piece, `${slot} piece`);
  };
  expect('composer', 'F75', 'F74');
  expect('thread-steps', 'F75', 'F76');
  expect('thread-cards', 'F75', 'F77');
  expect('question-card', 'F75', 'F78');
  expect('changes-bar', 'F75', 'F79');
  expect('editor-frame', 'F84', 'F80');
  expect('page-card', 'F90', 'F77');
  expect('who-looked', 'F91', 'F109');
  expect('today-limits', 'F91', 'F111');
  expect('docked-agent', 'F65', 'F75');
  expect('setup-pill', 'F65', 'F91');
  for (const piece of ['F74', 'F75', 'F80', 'F84', 'F86', 'F88']) {
    assert.ok(slots.some((s) => s.host === 'F65' && s.piece === piece && s.slot.startsWith('screen:')), `frame mounts ${piece}`);
  }
});

test('cloud shapes: six interface calls, a pass good for 60 seconds, a verifiable move file digest', () => {
  assert.deepEqual([...contract.INTERFACE_CALLS], ['start_chat', 'read_chat', 'answer_question', 'owner_link', 'read_events', 'transfer_campaign']);
  const move = contract.moveFileSchema.parse(readFixture('move-file')) as contract.MoveFile;
  const { digest, ...payload } = move;
  assert.equal(moveFileDigest(payload), digest, 'the sample move file digest matches its payload');
  assert.notEqual(moveFileDigest({ ...payload, exported_at: '2026-12-22T14:31:00Z' }), digest, 'changing the payload changes the digest');
  parseFails(contract.moveFileSchema, { ...move, from: 'app', to: 'app' }, 'same side twice');
  parseFails(contract.moveFileSchema, { ...move, digest: 'not-a-digest' }, 'malformed digest');

  const base = { version: 1, request_key: 'request_1', door: 'chat' } as const;
  const calls: Array<Record<string, unknown>> = [
    { ...base, call: 'start_chat', chat_id: null, words: 'Hello there', page_ref: null },
    { ...base, call: 'read_chat', chat_id: 'chat_demo_1' },
    { ...base, call: 'answer_question', chat_id: 'chat_demo_1', question_id: 'q1', answer: 'Yes', choice_index: 0 },
    { ...base, call: 'owner_link' },
    { ...base, call: 'read_events', after: 'event_1', run_id: 'run-a' },
    { ...base, call: 'transfer_campaign', direction: 'import', run_id: 'run-a', move_file: move },
    { ...base, call: 'transfer_campaign', direction: 'export', run_id: 'run-a', move_file: null },
  ];
  for (const call of calls) parseOk(contract.interfaceCallSchema, call);
  parseFails(contract.interfaceCallSchema, { ...base, call: 'decide_approval' }, 'no call decides an approval');
  parseFails(contract.interfaceCallSchema, { ...base, call: 'transfer_campaign', direction: 'import', run_id: 'run-a', move_file: null }, 'import without a move file');
  parseFails(contract.interfaceCallSchema, { ...base, call: 'read_events', after: null, run_id: null, approval: 'yes' }, 'extra field');

  const pass = contract.passSchema.parse(readFixture('pass')) as { company_id: string; owner_id: string; pass_id: string; issued_at: string; expires_at: string; audience: string; box_id: string; signature: string };
  assert.equal(Date.parse(pass.expires_at) - Date.parse(pass.issued_at), 60000);
  parseFails(contract.passSchema, { ...pass, expires_at: '2026-12-22T14:31:01Z' }, '61 seconds');
  parseFails(contract.passSchema, { ...pass, expires_at: '2026-12-22T14:30:59Z' }, '59 seconds');
  parseFails(contract.passSchema, { ...pass, audience: 'http://app.example.com' }, 'not https audience');
  parseFails(contract.passSchema, { ...pass, private_key: 'x' }, 'unknown field');

  const approval = contract.approvalSchema.parse(readFixture('approval')) as Record<string, unknown>;
  parseFails(contract.approvalSchema, { ...approval, status: 'pending', decided_at: '2026-12-22T14:30:00Z' }, 'pending approval with a decision');
  parseFails(contract.approvalSchema, { ...approval, status: 'approved' }, 'approved without a decision');
  parseFails(contract.approvalSchema, { ...approval, status: 'approved', decided_by: { kind: 'member', id: 'user-1' }, decided_at: '2026-12-22T14:30:00Z', decided_in: 'app' }, 'member cannot decide');
  parseOk(contract.approvalSchema, { ...approval, status: 'approved', decided_by: { kind: 'owner', id: 'owner_demo' }, decided_at: '2026-12-22T14:30:00Z', decided_in: 'app' });
  parseFails(contract.approvalSchema, { ...approval, publish_detail: null }, 'publish without detail');
  const followUp = { ...(approval.request as Record<string, unknown>), kind: 'plan_build', plan_answers: { publish: 'DRAFT', reentry: 'ONCE' } };
  parseOk(contract.approvalSchema, { ...approval, publish_detail: null, request: followUp });
  parseFails(contract.approvalSchema, { ...approval, request: { ...followUp, kind: 'publish' } }, 'follow-up answers on another kind');
  parseFails(contract.approvalSchema, { ...approval, publish_detail: null, request: { ...followUp, plan_answers: { publish: 'LIVE', reentry: 'ONCE' } } }, 'a follow-up that is not a draft');
  parseFails(contract.approvalSchema, { ...approval, request: { ...(approval.request as Record<string, unknown>), kind: 'plan_build' } }, 'non-publish with publish detail');
  // The engine's plan holds 2500 whole characters; an emoji is one of them. The other lines stay at 300.
  const planOf = (plan: string, audience = 'Solo owners') => ({ ...approval, publish_detail: null, request: { ...followUp, plan, audience } });
  parseOk(contract.approvalSchema, planOf('🙂'.repeat(2500), '🙂'.repeat(300)));
  parseFails(contract.approvalSchema, planOf('x'.repeat(2501)), 'a plan of 2501 characters');
  parseFails(contract.approvalSchema, planOf('two\nlines'), 'a plan of two lines');
  parseFails(contract.approvalSchema, planOf('ok', 'x'.repeat(301)), 'an audience of 301 characters');

  parseFails(contract.turnSchema, { ...(readFixture('turn') as Record<string, unknown>), origin_tag: 'studio:another_chat' }, 'turn origin tag');
  const job = readFixture('job-state') as Record<string, unknown>;
  parseFails(contract.jobStateSchema, { ...job, waiting_on: null }, 'waiting job without waiting_on');
  parseFails(contract.jobStateSchema, { ...job, state: 'done' }, 'done job with waiting_on');
  const report = readFixture('connection-report') as { model_connections: Record<string, unknown>[] };
  parseFails(contract.connectionReportSchema, { ...report, model_connections: report.model_connections.map((c) => ({ ...c, chosen: true })) }, 'two chosen connections');

  const tools = contract.connectionToolsSchema.parse(readFixture('connection-tools')) as Array<{ tool_name: string; shown_on: string[] }>;
  assert.deepEqual(tools, contract.CONNECTION_TOOLS);
  assert.equal(tools.length, 9);
  for (const name of ['Convert & Flow', 'Ad accounts', 'Google Tag Manager', 'Media tools', 'Calendar links', 'Payment links', 'Figma', 'Your model', 'Browser']) {
    assert.ok(tools.some((t) => t.tool_name === name), `${name} is in the Connections list`);
  }
  const brain = tools.filter((t) => t.shown_on.includes('brain_connections'));
  const windowTools = tools.filter((t) => t.shown_on.includes('connections_window'));
  assert.equal(brain.length, 7);
  assert.deepEqual(windowTools.map((t) => t.tool_name).sort(), ['Browser', 'Convert & Flow', 'Your model']);
});
