import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import '../setup/safe-assert';
import type { SupabaseClient } from '@supabase/supabase-js';
import { makeConnectHandlers } from '../../src/app/api/connect/route-factory';
import { TestOutcomeLine } from '../../src/components/connect/ConnectionsWindow';
import { createEngineConnectionTester, createSupabaseCafLinker } from '../../src/components/connect/supabase-adapters';
import { SESSION_HEADER } from '../../src/lib/auth/session-constants';
import { createConnectService, type ConvertAndFlowReport, type ModelConnectionRecord } from '../../src/lib/connect';

// The Connections route joined to the real tester, the real linker and the real
// engine caller; only fetch, the database and Vault are stand-ins.

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OWNER = 'a0000000-0000-4000-8000-000000000001';
const KEY = 'standin-fake-key-0000-not-a-real-key';
const NOW = Date.parse('2026-12-23T12:00:00Z');

function world() {
  const connection: ModelConnectionRecord = {
    connection_id: 'conn_model_1',
    company_id: COMPANY,
    connection_name: 'My model',
    kind: 'provider_style',
    address: 'https://models.example.test/v1',
    model: 'example-model',
    key_name: 'model_conn_model_1',
    chosen: true,
    healthy: false,
    last_passed_at: null,
  };
  const state = { models: [connection], modelSaves: 0, tables: [] as string[], rpcs: [] as string[] };
  const cafRow = {
    company_id: COMPANY,
    state: 'needs_attention',
    note: 'Sign in again.',
    last_worked_at: null,
    linked_at: '2026-12-20T12:00:00Z',
    updated_at: '2026-12-20T12:00:00Z',
  };
  const db = {
    from(table: string) {
      state.tables.push(table);
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: cafRow, error: null }) }) }) };
    },
    async rpc(name: string) {
      state.rpcs.push(name);
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient;
  const caf: ConvertAndFlowReport = { state: 'not_linked', last_worked_at: null, note: null };
  const service = createConnectService({
    records: {
      loadModelConnections: async () => state.models,
      saveModelConnections: async (_company, records) => {
        state.modelSaves += 1;
        state.models = records;
      },
      removeModelConnection: async () => {},
      loadConvertAndFlow: async () => caf,
      saveConvertAndFlow: async () => {},
    },
    vault: { put: async () => {}, remove: async () => {}, read: async () => KEY },
    tester: createEngineConnectionTester(),
    cafLink: createSupabaseCafLinker(db),
    now: () => NOW,
  });
  const handlers = makeConnectHandlers(() => ({
    verifier: {
      verify: async () => ({
        ok: true as const,
        claims: { owner_id: OWNER, company_id: COMPANY, role: 'owner' as const, expires_at: '2026-12-24T12:00:00Z', app_on: true },
      }),
    },
    serviceFor: () => service,
  }));
  const post = async (body: Record<string, unknown>) => {
    const response = await handlers.post(
      new Request('https://app.example.test/api/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fs-frame': '1', [SESSION_HEADER]: 'standin-session' },
        body: JSON.stringify(body),
      }),
    );
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };
  return { state, post };
}

// Like the engine's own test: a connection without a model never reaches the provider.
async function engineTest(request: Request): Promise<Response> {
  const body = (await request.json()) as { connection: { model?: string | null } };
  return body.connection.model
    ? Response.json({ passed: true, reason: null })
    : Response.json({ passed: false, reason: 'No model is set for this connection test.' });
}

async function withEngine(answer: (request: Request) => Response | Promise<Response>, run: () => Promise<void>) {
  const saved = { fetch: globalThis.fetch, address: process.env.APP_ADDRESS, secret: process.env.UFA_ENGINE_SECRET };
  process.env.APP_ADDRESS = 'https://app.example.test';
  process.env.UFA_ENGINE_SECRET = 'standin-engine-secret';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => answer(new Request(input, init))) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.address === undefined) delete process.env.APP_ADDRESS;
    else process.env.APP_ADDRESS = saved.address;
    if (saved.secret === undefined) delete process.env.UFA_ENGINE_SECRET;
    else process.env.UFA_ENGINE_SECRET = saved.secret;
  }
}

const TEST_MODEL = { action: 'test_model', connection_id: 'conn_model_1' };

test('CF-8 a passing engine marks the connection healthy', async () => {
  const w = world();
  await withEngine(engineTest, async () => {
    const answer = await w.post(TEST_MODEL);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.body.passed, true);
    assert.equal(w.state.models[0].healthy, true);
    assert.equal(w.state.models[0].last_passed_at, '2026-12-23T12:00:00Z');
    assert.equal(answer.text.includes(KEY), false);
  });
});

test('CF-8 a connection added with its model tests healthy; one stored without a model does not', async () => {
  const w = world();
  w.state.models[0].model = null;
  await withEngine(engineTest, async () => {
    const old = await w.post(TEST_MODEL);
    assert.equal(old.body.passed, false);
    assert.equal(old.body.reason, 'No model is set for this connection test.');

    const added = await w.post({
      action: 'add_model',
      connection_name: 'Added',
      kind: 'provider_style',
      address: 'https://models.example.test/v1',
      model: 'example-model',
      key: KEY,
    });
    assert.equal(added.status, 201, added.text);
    const tested = await w.post({ action: 'test_model', connection_id: added.body.connection_id });
    assert.equal(tested.body.passed, true, tested.text);
    const stored = w.state.models.find((item) => item.connection_id === added.body.connection_id);
    assert.equal(stored?.model, 'example-model');
    assert.equal(stored?.healthy, true);
    assert.equal(w.state.models[0].healthy, false);
  });
});

test('a test that passes still carries what the engine says of this model and pages', async () => {
  const w = world();
  const note = 'The connected AI model, example-model, is not proven for pages yet.';
  await withEngine(() => Response.json({ passed: true, reason: note }), async () => {
    const answer = await w.post(TEST_MODEL);
    assert.deepEqual([answer.body.passed, answer.body.reason], [true, note]);
  });
  assert.ok(renderToStaticMarkup(createElement(TestOutcomeLine, { result: { passed: true, reason: note } })).includes(`Test passed. ${note}`));
  assert.ok(renderToStaticMarkup(createElement(TestOutcomeLine, { result: { passed: true, reason: null } })).includes('>Test passed.<'));
});

test('CF-8 a failing or refusing engine shows a reason, hides the key and changes nothing', async () => {
  const w = world();
  const before = structuredClone(w.state.models);
  await withEngine(() => Response.json({ passed: false, reason: `The provider refused ${KEY}.` }), async () => {
    const answer = await w.post(TEST_MODEL);
    assert.equal(answer.body.passed, false);
    assert.equal(answer.body.reason, 'The provider refused [hidden].');
  });
  await withEngine(() => Response.json({}, { status: 503 }), async () => {
    const answer = await w.post(TEST_MODEL);
    assert.equal(answer.body.passed, false);
    assert.ok(String(answer.body.reason).length > 0);
    assert.equal(answer.text.includes(KEY), false);
  });
  assert.equal(w.state.modelSaves, 0);
  assert.deepEqual(w.state.models, before);
});

test('CF-5 link_caf answers the stored state of the link and starts nothing', async () => {
  const w = world();
  const answer = await w.post({ action: 'link_caf' });
  assert.equal(answer.status, 200, answer.text);
  const report = answer.body.report as { convert_and_flow: ConvertAndFlowReport };
  assert.deepEqual(report.convert_and_flow, { state: 'needs_attention', last_worked_at: null, note: 'Sign in again.' });
  assert.deepEqual(w.state.tables, ['caf_connections']);
  assert.deepEqual(w.state.rpcs, []);
});
