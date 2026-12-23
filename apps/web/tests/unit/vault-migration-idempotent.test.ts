import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const migrationSql = readFileSync(join(repoRoot, 'supabase/migrations/0008_vault.sql'), 'utf8');

function policyGuarded(sql: string, match: RegExpMatchArray): boolean {
  const name = match[1];
  const table = match[2];
  const at = match.index ?? 0;
  const before = sql.slice(0, at);
  const dropped = new RegExp(
    `drop\\s+policy\\s+if\\s+exists\\s+${name}\\s+on\\s+public\\.${table}\\s*;`,
    'i',
  ).test(before);
  const blockStart = before.lastIndexOf('do $$');
  const blockEnd = sql.indexOf('$$;', at);
  const block = blockStart === -1 || blockEnd === -1 ? '' : sql.slice(blockStart, blockEnd);
  const guarded = new RegExp(
    `tablename\\s*=\\s*'${table}'\\s+and\\s+policyname\\s*=\\s*'${name}'`,
    'i',
  ).test(block);
  return dropped || (guarded && /if\s+not\s+exists/i.test(block));
}

// WALL-0008: on the second pass every CREATE POLICY must be a no-op, either
// behind DROP POLICY IF EXISTS or behind a correctly keyed IF NOT EXISTS.
test('WALL-0008: every CREATE POLICY in 0008_vault.sql is guarded by its own table and name', () => {
  const policies = [...migrationSql.matchAll(/create\s+policy\s+([a-z_][a-z0-9_]*)\s+on\s+public\.([a-z_][a-z0-9_]*)/gi)];
  assert.deepEqual(policies.map((match) => match[1]).sort(), [
    'caf_connections_company_isolation',
    'caf_connections_worker_read',
    'secret_reads_company_read',
    'secret_reads_worker_read',
  ]);
  for (const policy of policies) {
    assert.equal(
      policyGuarded(migrationSql, policy),
      true,
      `${policy[1]} on public.${policy[2]} is guarded with its own table and policy name`,
    );
  }
});

// WALL-0008: 0002_walls.sql re-runs app_apply_walls() over every table with a
// company_id on the second migration pass. caf_connections is read-only to
// sessions and to the worker (only service_role writes it), so 0008 must
// remove the broad rules and grants that loop adds; otherwise schema2 differs
// from schema1.
test('WALL-0008: caf_connections strips the re-applied wall-loop rules and keeps worker read-only', () => {
  const start = migrationSql.indexOf('create table if not exists public.caf_connections');
  const end = migrationSql.indexOf('-- Oversight:', start);
  assert.notEqual(start, -1, 'caf_connections table is defined');
  assert.ok(end > start, 'caf_connections section ends before the oversight section');
  const section = migrationSql.slice(start, end);

  for (const policy of [
    'caf_connections_write_roles_insert',
    'caf_connections_write_roles_update',
    'caf_connections_write_roles_delete',
    'caf_connections_worker_isolation',
  ]) {
    assert.match(
      section,
      new RegExp(`drop\\s+policy\\s+if\\s+exists\\s+${policy}\\s+on\\s+public\\.caf_connections\\s*;`, 'i'),
      `${policy} added by a re-applied app_apply_walls() is removed`,
    );
  }
  assert.match(
    section,
    /revoke\s+insert,\s*update,\s*delete,\s*truncate\s+on\s+public\.caf_connections\s+from\s+authenticated,\s*worker\s*;/i,
    'worker and sessions lose any write grant the wall loop added',
  );
  assert.match(section, /grant\s+select\s+on\s+public\.caf_connections\s+to\s+authenticated\s*;/i);
  assert.match(section, /grant\s+select\s+on\s+public\.caf_connections\s+to\s+worker\s*;/i);
  assert.match(
    section,
    /grant\s+select,\s*insert,\s*update,\s*delete\s+on\s+public\.caf_connections\s+to\s+service_role\s*;/i,
  );
  assert.equal(
    /grant\s+[^;]*(?:insert|update|delete)[^;]*\s+on\s+public\.caf_connections\s+to\s+(?:authenticated|worker)\b/i.test(
      section,
    ),
    false,
    'sessions and worker are granted no write on caf_connections',
  );

  assert.ok(
    section.includes(
      'caf_connections_company_isolation on public.caf_connections for select to authenticated using (company_id = public.app_company_id())',
    ),
  );
  assert.ok(
    section.includes(
      'caf_connections_worker_read on public.caf_connections for select to worker using (company_id = public.worker_company_id())',
    ),
  );
  assert.equal(
    /select\s+public\.app_apply_walls\s*\(/i.test(migrationSql),
    false,
    '0008 keeps its narrow read-only rules instead of calling app_apply_walls()',
  );
});

// WALL-0008: every DDL statement in 0008 must be safe to run a second time.
test('WALL-0008: 0008_vault.sql uses only re-runnable DDL statement forms', () => {
  assert.equal((migrationSql.match(/\bcreate\s+table\s+(?!if\s+not\s+exists\b)/gi) ?? []).length, 0, 'no bare create table');
  assert.equal((migrationSql.match(/\bcreate\s+index\s+(?!if\s+not\s+exists\b)/gi) ?? []).length, 0, 'no bare create index');
  assert.equal((migrationSql.match(/\bcreate\s+function\b/gi) ?? []).length, 0, 'no bare create function');

  const functions = [...migrationSql.matchAll(/\bcreate\s+(?:or\s+replace\s+)?function\s+public\.([a-z_][a-z0-9_]*)/gi)];
  assert.equal(functions.length, 11, 'the eleven vault functions are created or replaced');
  for (const fn of functions) {
    assert.ok(fn[0].toLowerCase().includes('or replace'), `${fn[1]} is create or replace`);
  }

  const role = /\bcreate\s+role\s+service_role\b/i.exec(migrationSql);
  assert.ok(role, 'service_role is created when missing');
  const roleGuard = migrationSql.slice(0, role.index);
  assert.ok(
    roleGuard.includes("if not exists (select 1 from pg_roles where rolname = 'service_role')"),
    'service_role creation is guarded by if not exists',
  );
});
