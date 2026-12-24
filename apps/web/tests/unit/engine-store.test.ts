// ENGINESTORE — the engine keeps events and records in schema ufa, so the app
// must name that schema on every read and write of an engine table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ENGINE_SCHEMA } from '../../src/lib/engine-store';
import { readLiveEventsAfter } from '../../src/lib/live';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '../../src');
const repoRoot = resolve(here, '../../../..');

// The engine's tables that the app's own schema does not also have by name.
const ENGINE_TABLE = /\.from\(\s*['"](?:events|records|commands|outbox|leases)['"]\s*\)/g;
const NAMED = /\.schema\(ENGINE_SCHEMA\)\s*$/;

function sourceFiles(): string[] {
  return readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((name) => /\.tsx?$/.test(name));
}

test('the app names the same schema the cloud connection writes to', () => {
  assert.equal(ENGINE_SCHEMA, 'ufa');
  const cloud = readFileSync(join(repoRoot, 'engine/host/store_conn/cloud.py'), 'utf8');
  assert.ok(cloud.includes(`DEFAULT_SCHEMA = "${ENGINE_SCHEMA}"`));
});

test('every read and write of an engine table names the engine schema', () => {
  const found = new Map<string, number>();
  for (const file of sourceFiles()) {
    const text = readFileSync(join(src, file), 'utf8');
    for (const match of text.matchAll(ENGINE_TABLE)) {
      assert.match(text.slice(0, match.index), NAMED, `${file}: ${match[0]} does not name the engine schema`);
      found.set(file, (found.get(file) ?? 0) + 1);
    }
  }
  assert.equal(found.get(join('components', 'steps', 'events-server.ts')), 1);
  assert.equal(found.get(join('lib', 'doors.ts')), 6);
});

test('the live event reader reads the engine schema unless a caller names another', async () => {
  const session = {
    companyId: '11111111-1111-4111-8111-111111111111',
    userId: 'a0000000-0000-4000-8000-000000000001',
    role: 'owner',
  };
  const schemas: string[] = [];
  const query = {
    select: () => query,
    eq: () => query,
    order: () => Promise.resolve({ data: [], error: null }),
  };
  const client = {
    schema(name: string) {
      schemas.push(name);
      return { from: () => query };
    },
    from() {
      throw new Error('the engine tables are not in the public schema');
    },
  } as unknown as SupabaseClient;
  assert.deepEqual(await readLiveEventsAfter(client, session, null), []);
  assert.deepEqual(await readLiveEventsAfter(client, session, null, {}, { schema: 'other' }), []);
  assert.deepEqual(schemas, [ENGINE_SCHEMA, 'other']);
});
