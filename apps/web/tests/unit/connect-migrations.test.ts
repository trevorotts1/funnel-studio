import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const migrationsDir = join(repoRoot, 'supabase/migrations');
const migrationSql = readFileSync(join(migrationsDir, '0009_connections.sql'), 'utf8');
const modelMigrationSql = readFileSync(join(migrationsDir, '0013_connection_model.sql'), 'utf8');
const ownerMigrationSql = readFileSync(join(migrationsDir, '0024_connection_owner_writes.sql'), 'utf8');
const adaptersSource = readFileSync(
  join(repoRoot, 'apps/web/src/components/connect/supabase-adapters.ts'),
  'utf8',
);

function functionBlock(name: string): string {
  const head = `create or replace function public.${name}(`;
  const start = migrationSql.indexOf(head);
  assert.notEqual(start, -1, `${name} is defined`);
  const rest = migrationSql.slice(start);
  const end = rest.indexOf('\n$$;');
  assert.notEqual(end, -1, `${name} has a body`);
  return rest.slice(0, end + 4);
}

function tableBlock(name: string): string {
  const head = `create table if not exists public.${name} (`;
  const start = migrationSql.indexOf(head);
  assert.notEqual(start, -1, `${name} table is defined`);
  const end = migrationSql.indexOf('\n);', start);
  assert.notEqual(end, -1, `${name} table ends`);
  return migrationSql.slice(start, end + 3);
}

function columnsOf(block: string): string[] {
  return [...block.matchAll(/^\s{2}([a-z_]+)\s+(?:uuid|text|timestamptz|boolean|integer|bigint)\b/gm)].map(
    (match) => match[1],
  );
}

function signatureParams(name: string): string[] {
  const match = new RegExp(`create or replace function public\\.${name}\\(([^)]*)\\)`).exec(migrationSql);
  assert.ok(match, `${name} has a signature`);
  return match[1]
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0])
    .sort();
}

function adapterRpcParams(name: string): string[] {
  const match = new RegExp(`client\\.rpc\\('${name}',\\s*\\{([\\s\\S]*?)\\}`).exec(adaptersSource);
  assert.ok(match, `the adapter calls ${name}`);
  return [...match[1].matchAll(/([a-z_]+)\s*:/g)].map((m) => m[1]).sort();
}

// ---------------------------------------------------------------------------
// CF-3 — model-key Vault RPCs must exist, be service_role only, and keep the
// value out of names, descriptions and errors.
// ---------------------------------------------------------------------------

test('CF-3: model-key Vault bridge RPCs exist, match the adapter and only service_role can call them', () => {
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
  const numbers = files.map((name) => name.slice(0, 4));
  assert.equal(new Set(numbers).size, numbers.length, 'migration numbers are unique');
  assert.ok(files.includes('0009_connections.sql'));
  assert.ok(files.indexOf('0009_connections.sql') > files.indexOf('0008_vault.sql'));

  const expected: Record<string, string[]> = {
    app_connection_secret_put: ['p_company_id', 'p_name', 'p_value'],
    app_connection_secret_remove: ['p_company_id', 'p_name'],
    app_connection_secret_read: ['p_company_id', 'p_name'],
  };
  for (const [name, params] of Object.entries(expected)) {
    assert.deepEqual(signatureParams(name), [...params].sort(), `${name} has the expected parameters`);
    assert.deepEqual(adapterRpcParams(name), [...params].sort(), `${name} matches the adapter arguments`);
    const body = functionBlock(name);
    assert.ok(body.includes('security definer'), `${name} is security definer`);
    assert.ok(body.includes('set search_path = public, pg_temp'), `${name} pins its search path`);
    assert.ok(body.includes('public.app_connection_secret_name(p_company_id'), `${name} uses the deterministic name`);
    assert.ok(!/raise\s+(notice|log|warning)/i.test(body), `${name} logs nothing`);
    assert.match(migrationSql, new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public;`));
    assert.match(
      migrationSql,
      new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from authenticated, worker;`),
    );
    assert.match(migrationSql, new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role;`));
    assert.equal(
      new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to (?:anon|authenticated|worker|public)`, 'i').test(
        migrationSql,
      ),
      false,
      `${name} is not executable by any other role`,
    );
  }

  const nameBody = functionBlock('app_connection_secret_name');
  assert.ok(nameBody.includes("'app_connection:' || p_company_id::text || ':' || p_name"));
  assert.equal(nameBody.includes('p_value'), false, 'the Vault name never carries a value');

  const putBody = functionBlock('app_connection_secret_put');
  assert.ok(putBody.includes('vault.create_secret(p_value, v_name'));
  assert.ok(putBody.includes('vault.update_secret(v_id, p_value, v_name'));
  assert.ok(putBody.includes("'Model connection key'"));
  assert.equal(/raise\s+exception[^;]*p_value/i.test(putBody), false, 'errors never repeat the value');
  assert.equal(/raise\s+exception[^;]*v_name/i.test(putBody), false, 'errors never repeat the Vault name');

  const removeBody = functionBlock('app_connection_secret_remove');
  assert.ok(removeBody.includes('delete from vault.secrets'));
  assert.ok(removeBody.includes('where s.name = v_name'));

  const readBody = functionBlock('app_connection_secret_read');
  assert.ok(readBody.includes('vault.decrypted_secrets'));
  assert.ok(readBody.includes('return v_secret;'), 'read returns the decrypted secret or null');

  // Only the server key keeps execute; anon is also revoked where Supabase has it.
  assert.ok(migrationSql.includes("if exists (select 1 from pg_roles where rolname = 'anon')"));
  assert.ok(migrationSql.includes("revoke all on function public.app_connection_secret_read(uuid, text) from anon"));
});

// ---------------------------------------------------------------------------
// CF-4 — connection tables, their company walls and the adapter shapes.
// ---------------------------------------------------------------------------

test('CF-4: model_connections and caf_connections exist with company walls and narrow grants', () => {
  const model = tableBlock('model_connections');
  assert.deepEqual(columnsOf(model), [
    'connection_id',
    'company_id',
    'connection_name',
    'kind',
    'address',
    'key_name',
    'chosen',
    'healthy',
    'last_passed_at',
  ]);
  assert.ok(model.includes('company_id uuid not null references public.companies(company_id) on delete restrict'));
  assert.ok(model.includes('primary key (company_id, connection_id)'));
  assert.ok(model.includes("kind in ('9router_style', 'provider_style')"));
  assert.ok(model.includes("key_name ~ '^[A-Z][A-Z0-9_]{1,79}$'"));
  assert.ok(model.includes("address ~ '^https?://[^[:space:]@]+$'"));
  assert.equal(
    /^\s+(?:secret|value|secret_value|token|password|api_key)\s/m.test(model),
    false,
    'model_connections has no value column',
  );

  const caf = tableBlock('caf_connections');
  assert.deepEqual(columnsOf(caf), [
    'company_id',
    'state',
    'note',
    'last_worked_at',
    'linked_at',
    'created_at',
    'updated_at',
  ]);
  assert.ok(caf.includes('company_id uuid primary key references public.companies(company_id) on delete restrict'));
  assert.equal(
    /^\s+(?:secret|value|secret_value|token|password|location_id|private_token|signin_token)\s/m.test(caf),
    false,
    'caf_connections has no value column',
  );

  for (const table of ['model_connections', 'caf_connections']) {
    assert.ok(migrationSql.includes(`alter table public.${table} enable row level security;`));
    assert.ok(migrationSql.includes(`create policy ${table}_company_isolation on public.${table}`));
    assert.ok(migrationSql.includes(`create policy ${table}_worker_read on public.${table}`));
  }
  assert.ok(
    migrationSql.includes(
      'model_connections_company_isolation on public.model_connections for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())',
    ),
  );
  assert.ok(
    migrationSql.includes(
      'model_connections_worker_read on public.model_connections for select to worker using (company_id = public.worker_company_id())',
    ),
  );
  // 0024 narrows both write rules of 0009 to the owner (F112-A3).
  assert.ok(
    ownerMigrationSql.includes(
      "alter policy model_connections_write_roles_insert on public.model_connections\n  with check (public.app_role() = 'owner');",
    ),
  );
  assert.ok(
    ownerMigrationSql.includes(
      "alter policy model_connections_write_roles_update on public.model_connections\n  using (public.app_role() = 'owner') with check (public.app_role() = 'owner');",
    ),
  );
  assert.ok(
    migrationSql.includes(
      'caf_connections_company_isolation on public.caf_connections for select to authenticated using (company_id = public.app_company_id())',
    ),
  );
  assert.ok(
    migrationSql.includes(
      'caf_connections_worker_read on public.caf_connections for select to worker using (company_id = public.worker_company_id())',
    ),
  );

  assert.ok(migrationSql.includes('grant select, insert, update on public.model_connections to authenticated;'));
  assert.ok(migrationSql.includes('grant select on public.model_connections to worker;'));
  assert.equal(
    /grant[^;]*delete[^;]*on public\.model_connections to authenticated/i.test(migrationSql),
    false,
    'sessions cannot delete model connections',
  );
  assert.ok(migrationSql.includes('grant select on public.caf_connections to authenticated;'));
  assert.ok(migrationSql.includes('grant select on public.caf_connections to worker;'));
  assert.ok(migrationSql.includes('grant select, insert, update, delete on public.caf_connections to service_role;'));
  assert.equal(
    /grant[^;]*(?:insert|update|delete)[^;]*on public\.caf_connections to (?:authenticated|worker)/i.test(
      migrationSql,
    ),
    false,
    'only service_role writes caf_connections',
  );

  // The adapter's columns and conflict keys are the migration's columns and primary key.
  const modelSelect = /\.from\('model_connections'\)\s*\.select\('([^']+)'\)/.exec(adaptersSource);
  assert.ok(modelSelect, 'the adapter selects model_connections');
  for (const column of modelSelect[1].split(',').map((item) => item.trim())) {
    assert.ok(column === 'model' || columnsOf(model).includes(column), `model_connections has adapter column ${column}`);
  }
  assert.ok(modelSelect[1].split(', ').includes('model'));
  assert.ok(
    modelMigrationSql.includes(
      'alter table public.model_connections add column if not exists model text check (\n  char_length(model) between 1 and 200\n',
    ),
    'the model column is added once, and old rows may have none',
  );
  assert.equal(/not null/i.test(modelMigrationSql), false);
  assert.ok(adaptersSource.includes("onConflict: 'company_id,connection_id'"));
  assert.ok(model.includes('primary key (company_id, connection_id)'));

  const cafSelect = /\.from\('caf_connections'\)\s*\.select\('([^']+)'\)/.exec(adaptersSource);
  assert.ok(cafSelect, 'the adapter selects caf_connections');
  for (const column of cafSelect[1].split(',').map((item) => item.trim())) {
    assert.ok(columnsOf(caf).includes(column), `caf_connections has adapter column ${column}`);
  }
  assert.ok(adaptersSource.includes("onConflict: 'company_id'"));
  assert.ok(caf.includes('company_id uuid primary key'));
});

// ---------------------------------------------------------------------------
// Idempotency: migrations apply twice in the wall workflow.
// ---------------------------------------------------------------------------

test('0009 migration uses only idempotent statement forms', () => {
  assert.equal((migrationSql.match(/create table public\./gi) ?? []).length, 0, 'no bare create table');
  assert.equal((migrationSql.match(/create index public\./gi) ?? []).length, 0, 'no bare create index');
  assert.equal((migrationSql.match(/create function public\./gi) ?? []).length, 0, 'no bare create function');
  assert.equal((migrationSql.match(/create or replace function public\./gi) ?? []).length, 5);

  const doBlocks = migrationSql.split(/do \$\$/i).slice(1);
  let policyBlocks = 0;
  for (const block of doBlocks) {
    if (block.includes('create policy')) {
      policyBlocks += 1;
      assert.ok(block.includes('if not exists'), 'every policy block is guarded by if not exists');
    }
    if (block.includes('create role')) {
      assert.ok(block.includes('if not exists'), 'every role block is guarded by if not exists');
    }
  }
  assert.equal(policyBlocks, 5, 'three model_connections rules, two caf_connections rules');
  assert.equal((migrationSql.match(/drop\s+(?:table|function|policy)/gi) ?? []).length, 0, 'nothing is dropped');
});

test('WALL-0008: app_apply_walls() leaves both connection tables to their own narrow rules', () => {
  const walls = readFileSync(join(migrationsDir, '0002_walls.sql'), 'utf8');
  const skipped = /if t\.relname::text in \(([^)]*)\) then\s+continue;/.exec(walls);
  assert.ok(skipped, '0002_walls.sql has its list of tables with their own rules');
  for (const table of ['caf_connections', 'model_connections']) assert.ok(skipped[1].includes(`'${table}'`), table);
});
