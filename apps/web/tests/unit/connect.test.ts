import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CAF_NEEDS_ATTENTION_HINT,
  CAF_NOT_LINKED_HINT,
  CHOSEN_LABEL,
  CONNECTIONS_WINDOW_TOOLS,
  CONNECT_ROUTE,
  FAILED_TEST_FALLBACK,
  KEY_VAULT_NOTE,
  UNLINK_WARNING,
  addModelConnection,
  buildConnectionReport,
  chooseModelConnection,
  removeModelConnection,
  removeQuestion,
  connectKeyPlan,
  connectRequestInit,
  connectionsWindowTools,
  createConnectService,
  fetchConnectionReport,
  focusableElements,
  formatContractTime,
  healthLabel,
  isVaultKeyName,
  keyNameForConnection,
  linkConvertAndFlow,
  modelKindLabel,
  newConnectionId,
  parseAddModelConnection,
  setConnectSessionTokenSource,
  testModelConnection,
  toContractTime,
  trapFocusIndex,
  unlinkConvertAndFlow,
  ConnectRefusal,
  type ConnectionReport,
  type ConnectionTestOutcome,
  type ConnectionTester,
  type ConnectRecordStore,
  type ConvertAndFlowLinkInput,
  type ConvertAndFlowLinker,
  type ConvertAndFlowReport,
  type ModelConnectionRecord,
  type SecretVault,
} from '../../src/lib/connect';
import { connectionReportSchema, connectionToolsSchema } from '../../src/lib/contract/cloud';
import { ID_PATTERN, canonicalJson } from '../../src/lib/contract/common';
import {
  SESSION_COOKIE,
  SESSION_HEADER,
  encodeSessionCookie,
  type SessionClaims,
} from '../../src/lib/auth/session';
import { setMemorySession } from '../../src/lib/auth/client';
import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { registerSignInWindowStarter, type SignInWindowStartRequest } from '../../src/lib/caf-link';
import { makeConnectHandlers, type ConnectDeps } from '../../src/app/api/connect/route-factory';
import {
  createConnectSessionClient,
  createEngineConnectionTester,
  createProductionConnectDeps,
  createSupabaseCafLinker,
  createSupabaseConnectRecordStore,
  createSupabaseSecretVault,
  readConnectEnv,
  type ConnectEnv,
} from '../../src/components/connect/supabase-adapters';
import * as connectRoute from '../../src/app/api/connect/route';
import {
  CONNECT_CSS,
  ConnectionsWindow,
  AddModelConnectionForm,
  TestOutcomeLine,
} from '../../src/components/connect/ConnectionsWindow';

const REPORT_FIXTURE_URL = new URL('../fixtures/connection-report.json', import.meta.url);
const TOOLS_FIXTURE_URL = new URL('../fixtures/connection-tools.json', import.meta.url);
const COMPONENT_SOURCE = readFileSync(
  new URL('../../src/components/connect/ConnectionsWindow.tsx', import.meta.url),
  'utf8',
);

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'a0000000-0000-4000-8000-000000000001';
const USER_B = 'b0000000-0000-4000-8000-000000000001';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const NOW_ISO = '2026-12-23T12:00:00Z';
const FIXTURE_NOW = Date.parse('2026-12-22T14:30:00Z');

const CONN_A1 = 'conn_model_1';
const CONN_A2 = 'conn_model_2';
const CONN_B1 = 'conn_model_b';

// A stand-in value planted to prove it never leaves Vault; not a real key.
const FAKE_KEY = 'standin-fake-key-0000-not-a-real-key';

const TOKEN_A = 'standin-session-a';
const TOKEN_A_MEMBER = 'standin-session-a-member';
const TOKEN_A_SUPPORT = 'standin-session-a-support';
const TOKEN_B = 'standin-session-b';
const TOKEN_BAD_CLAIMS = 'standin-session-bad-claims';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;');
}

function fixtureReport(): ConnectionReport {
  return connectionReportSchema.parse(JSON.parse(readFileSync(REPORT_FIXTURE_URL, 'utf8')));
}

// ---------------------------------------------------------------------------
// Stand-ins. No test reaches a database, a Vault, a model host, Convert & Flow
// or a live service; the route's ports are fake classes and fetch is stubbed.
// ---------------------------------------------------------------------------

type CompanyState = { records: ModelConnectionRecord[]; caf: ConvertAndFlowReport };

class FakeRecordStore implements ConnectRecordStore {
  states = new Map<string, CompanyState>();
  saves = 0;
  cafSaves = 0;
  failNextSave = false;
  failLoad = false;

  state(companyId: string): CompanyState {
    let state = this.states.get(companyId);
    if (!state) {
      state = { records: [], caf: { state: 'not_linked', last_worked_at: null, note: null } };
      this.states.set(companyId, state);
    }
    return state;
  }

  seed(companyId: string, records: ModelConnectionRecord[], caf?: ConvertAndFlowReport): void {
    this.states.set(companyId, {
      records: clone(records),
      caf: caf ? clone(caf) : { state: 'not_linked', last_worked_at: null, note: null },
    });
  }

  async loadModelConnections(companyId: string): Promise<ModelConnectionRecord[]> {
    if (this.failLoad) throw new Error('the store failed with an internal detail');
    return clone(this.state(companyId).records);
  }

  async saveModelConnections(companyId: string, records: ModelConnectionRecord[]): Promise<void> {
    this.saves += 1;
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error('save refused');
    }
    this.state(companyId).records = clone(records);
  }

  failRemove = false;

  async removeModelConnection(companyId: string, connectionId: string): Promise<void> {
    if (this.failRemove) throw new Error('the store refused the removal');
    const state = this.state(companyId);
    state.records = state.records.filter((record) => record.connection_id !== connectionId);
  }

  async loadConvertAndFlow(companyId: string): Promise<ConvertAndFlowReport> {
    return clone(this.state(companyId).caf);
  }

  async saveConvertAndFlow(companyId: string, state: ConvertAndFlowReport): Promise<void> {
    this.cafSaves += 1;
    this.state(companyId).caf = clone(state);
  }
}

class RogueRecordStore extends FakeRecordStore {
  override async loadModelConnections(_companyId: string): Promise<ModelConnectionRecord[]> {
    return clone(this.state(COMPANY_B).records);
  }
}

class FakeVault implements SecretVault {
  secrets = new Map<string, string>();
  putLog: Array<{ companyId: string; keyName: string }> = [];
  putCalls = 0;
  removeCalls = 0;
  readCalls = 0;
  failPut = false;
  failRemove = false;
  failRead = false;

  private id(companyId: string, keyName: string): string {
    return `${companyId}\u0000${keyName}`;
  }

  seed(companyId: string, keyName: string, value: string): void {
    this.secrets.set(this.id(companyId, keyName), value);
  }

  valueFor(companyId: string, keyName: string): string | null {
    return this.secrets.get(this.id(companyId, keyName)) ?? null;
  }

  async put(companyId: string, keyName: string, value: string): Promise<void> {
    this.putCalls += 1;
    this.putLog.push({ companyId, keyName });
    if (this.failPut) throw new Error('the vault refused the write');
    this.secrets.set(this.id(companyId, keyName), value);
  }

  async remove(companyId: string, keyName: string): Promise<void> {
    this.removeCalls += 1;
    if (this.failRemove) throw new Error('the vault refused the removal');
    this.secrets.delete(this.id(companyId, keyName));
  }

  async read(companyId: string, keyName: string): Promise<string | null> {
    this.readCalls += 1;
    if (this.failRead) throw new Error('the vault refused the read');
    return this.secrets.get(this.id(companyId, keyName)) ?? null;
  }
}

class FakeTester implements ConnectionTester {
  calls: Array<{ connection_id: string; company_id: string; key_name: string }> = [];
  secretsSeen: Array<string | null> = [];
  outcome: ConnectionTestOutcome = { ok: true };
  throws: Error | null = null;
  readSecret = true;

  async test(
    connection: Readonly<ModelConnectionRecord>,
    readSecret: () => Promise<string | null>,
  ): Promise<ConnectionTestOutcome> {
    this.calls.push({
      connection_id: connection.connection_id,
      company_id: connection.company_id,
      key_name: connection.key_name,
    });
    if (this.readSecret) this.secretsSeen.push(await readSecret());
    if (this.throws) throw this.throws;
    return this.outcome;
  }
}

class FakeCafLinker implements ConvertAndFlowLinker {
  linkCalls = 0;
  unlinkCalls = 0;
  linkLog: Array<{ companyId: string; ownerId: string; input?: ConvertAndFlowLinkInput }> = [];
  linkState: ConvertAndFlowReport = { state: 'linked', last_worked_at: NOW_ISO, note: null };
  linkThrows: Error | null = null;
  unlinkThrows: Error | null = null;

  async link(companyId: string, ownerId: string, input?: ConvertAndFlowLinkInput): Promise<ConvertAndFlowReport> {
    this.linkCalls += 1;
    this.linkLog.push({ companyId, ownerId, input });
    if (this.linkThrows) throw this.linkThrows;
    return clone(this.linkState);
  }

  async unlink(): Promise<ConvertAndFlowReport> {
    this.unlinkCalls += 1;
    if (this.unlinkThrows) throw this.unlinkThrows;
    return { state: 'not_linked', last_worked_at: null, note: null };
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();
  verifyCalls = 0;

  register(token: string, companyId: string, ownerId: string, role: 'owner' | 'member' | 'support' = 'owner'): void {
    // app_on is carried for the corrected session claims (F96 fix 2); the
    // assertion keeps the stand-in compiling before and after that fix lands.
    const claims = {
      company_id: companyId,
      owner_id: ownerId,
      role: role as SessionClaims['role'],
      expires_at: '2026-12-23T13:00:00Z',
      app_on: true,
    } as unknown as SessionClaims;
    this.tokens.set(token, claims);
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    this.verifyCalls += 1;
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function record(
  connection_id: string,
  company_id: string,
  over: Partial<ModelConnectionRecord> = {},
): ModelConnectionRecord {
  return {
    connection_id,
    company_id,
    connection_name: 'Example router',
    kind: '9router_style',
    address: 'https://router.example.test/v1',
    model: 'example-model',
    key_name: keyNameForConnection(connection_id),
    chosen: false,
    healthy: true,
    last_passed_at: '2026-12-22T14:20:00Z',
    ...over,
  };
}

function seededRecordsA(): ModelConnectionRecord[] {
  return [
    record(CONN_A1, COMPANY_A, {
      connection_name: 'Example router',
      kind: '9router_style',
      chosen: true,
      healthy: true,
      last_passed_at: '2026-12-22T14:20:00Z',
    }),
    record(CONN_A2, COMPANY_A, {
      connection_name: 'Example provider',
      kind: 'provider_style',
      address: 'https://provider.example.test/v1',
      chosen: false,
      healthy: false,
      last_passed_at: null,
    }),
  ];
}

function makeWorld(options: { clock?: () => number; emptyA?: boolean; rogue?: boolean } = {}) {
  const store = options.rogue ? new RogueRecordStore() : new FakeRecordStore();
  const vault = new FakeVault();
  const tester = new FakeTester();
  const linker = new FakeCafLinker();
  if (!options.emptyA) {
    store.seed(COMPANY_A, seededRecordsA(), {
      state: 'linked',
      last_worked_at: '2026-12-22T14:10:00Z',
      note: null,
    });
    vault.seed(COMPANY_A, keyNameForConnection(CONN_A1), FAKE_KEY);
  }
  store.seed(
    COMPANY_B,
    [
      record(CONN_B1, COMPANY_B, {
        connection_name: 'Company B router',
        chosen: true,
        healthy: true,
        last_passed_at: '2026-12-21T09:00:00Z',
      }),
    ],
    { state: 'needs_attention', last_worked_at: '2026-12-21T09:00:00Z', note: 'Sign in to Convert & Flow again.' },
  );
  vault.seed(COMPANY_B, keyNameForConnection(CONN_B1), 'standin-company-b-value');
  const service = createConnectService({
    records: store,
    vault,
    tester,
    cafLink: linker,
    now: options.clock ?? (() => NOW),
  });
  return { store, vault, tester, linker, service };
}

function makeHarness(options: { clock?: () => number; emptyA?: boolean; rogue?: boolean; deps?: boolean } = {}) {
  const world = makeWorld(options);
  const verifier = new StandInVerifier();
  verifier.register(TOKEN_A, COMPANY_A, USER_A, 'owner');
  verifier.register(TOKEN_A_MEMBER, COMPANY_A, USER_A, 'member');
  verifier.register(TOKEN_A_SUPPORT, COMPANY_A, USER_A, 'support');
  verifier.register(TOKEN_B, COMPANY_B, USER_B, 'owner');
  verifier.register(TOKEN_BAD_CLAIMS, 'company-a', USER_A, 'owner');
  const deps: ConnectDeps = { verifier, serviceFor: () => world.service };
  const handlers = makeConnectHandlers(() => (options.deps === false ? null : deps));
  return { ...world, verifier, handlers };
}

function makeRequest(
  method: string,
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
  return new Request(`https://app.example.test${CONNECT_ROUTE}`, { method, headers, body });
}

function sessionCookieFor(token: string): string {
  return `${SESSION_COOKIE}=${encodeSessionCookie({ token, refresh_token: null })}`;
}

async function readAnswer(
  res: Response,
): Promise<{ text: string; json: Record<string, unknown>; headers: string }> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed = (await JSON.parse(text)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    // a plain-text answer has no JSON body
  }
  return { text, json, headers: JSON.stringify(Array.from(res.headers.entries())) };
}

function fakeEl(attrs: Record<string, string>): HTMLElement {
  return {
    hasAttribute: (name: string) => name in attrs,
    getAttribute: (name: string) => attrs[name] ?? null,
  } as unknown as HTMLElement;
}

// ---------------------------------------------------------------------------
// F112-A1 — the window lists exactly the connections of the report and marks
// the one in use.
// ---------------------------------------------------------------------------

test('F112-A1 the report matches the frozen contract sample and the window lists exactly its connections', async () => {
  const fixture = fixtureReport();
  const world = makeWorld({ clock: () => FIXTURE_NOW });
  const report = await world.service.report(COMPANY_A);
  assert.deepEqual(report, fixture, 'the report equals F64s connection-report sample');
  assert.equal(connectionReportSchema.safeParse(report).success, true);

  const html = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, focus: 'model', report: fixture }));
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));
  assert.ok(html.includes('>Connections<'));
  const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? '';
  assert.ok(labelledBy.length > 0);
  assert.ok(html.includes(`id="${labelledBy}"`));

  // Section order: Your model, Convert & Flow, Browser.
  const modelAt = html.indexOf('data-connect-heading="model"');
  const cafAt = html.indexOf('data-connect-heading="convert_and_flow"');
  const browserAt = html.indexOf('data-connect-heading="browser"');
  assert.ok(modelAt >= 0 && cafAt > modelAt && browserAt > cafAt, 'three sections in order');
  assert.equal((html.match(/data-connect-section=/g) ?? []).length, 3);
  assert.ok(html.includes('>Your model<'));
  assert.ok(html.includes(`>${esc('Convert & Flow')}<`));
  assert.ok(html.includes('>Browser<'));

  // Exactly the report's model connections, once each, in report order.
  for (const connection of fixture.model_connections) {
    assert.ok(html.includes(`>${connection.connection_name}<`), `${connection.connection_name} drawn`);
  }
  assert.equal((html.match(/data-connection-id="/g) ?? []).length, fixture.model_connections.length);
  const ids = Array.from(html.matchAll(/data-connection-id="([^"]+)"/g)).map((match) => match[1]);
  assert.deepEqual(ids, fixture.model_connections.map((connection) => connection.connection_id));

  // Kinds, health and when each last passed, in words.
  assert.ok(html.includes('9Router style'));
  assert.ok(html.includes('Provider style'));
  assert.ok(html.includes('>Healthy<'));
  assert.ok(html.includes('>Not healthy<'));
  assert.ok(html.includes(`Last passed: ${formatContractTime('2026-12-22T14:20:00Z')}`));
  assert.ok(html.includes('Last passed: Never'));

  // The one in use is marked without relying on colour: tag, attribute and aria-current.
  assert.equal((html.match(/data-chosen="true"/g) ?? []).length, 1);
  assert.equal((html.match(/>In use</g) ?? []).length, 1);
  assert.equal((html.match(/aria-current="true"/g) ?? []).length, 1);
  const firstRowStart = html.indexOf(`data-connection-id="${CONN_A1}"`);
  const secondRowStart = html.indexOf(`data-connection-id="${CONN_A2}"`);
  const firstRow = html.slice(firstRowStart, secondRowStart);
  const secondRow = html.slice(secondRowStart);
  assert.ok(firstRow.includes('data-chosen="true"'));
  assert.ok(firstRow.includes(`>${CHOSEN_LABEL}<`));
  assert.ok(firstRow.includes('aria-current="true"'));
  assert.equal(firstRow.includes('aria-label="Choose Example router"'), false, 'chosen row needs no Choose');
  assert.ok(firstRow.includes('aria-label="Test Example router"'));
  assert.equal(secondRow.includes('data-chosen'), false);
  assert.equal(secondRow.includes('>In use<'), false);
  assert.ok(secondRow.includes('aria-label="Choose Example provider"'));
  assert.ok(secondRow.includes('aria-label="Test Example provider"'));

  // Convert & Flow and Browser sections from the report and contract tool list.
  assert.ok(html.includes('>Linked<'));
  assert.ok(html.includes(`Last worked: ${formatContractTime('2026-12-22T14:10:00Z')}`));
  assert.ok(html.includes(`aria-label="${esc('Link Convert & Flow')}"`));
  assert.ok(html.includes(`aria-label="${esc('Unlink Convert & Flow')}"`));
  assert.ok(html.includes(esc(UNLINK_WARNING)));
  assert.ok(html.includes('>Cloud browser<'));
  assert.ok(html.includes('data-browser-lane="cloud_browser"'));
  assert.equal(html.includes('Ad accounts'), false, 'brain-only tools are not in the window');
  assert.equal(html.includes('Google Tag Manager'), false);
  assert.equal(html.includes('Figma'), false);

  // Convert & Flow plain hints: not linked tells how; needs attention says to sign in again.
  const notLinked: ConnectionReport = {
    ...fixture,
    convert_and_flow: { state: 'not_linked', last_worked_at: null, note: null },
  };
  const notLinkedHtml = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, report: notLinked }));
  assert.ok(notLinkedHtml.includes('>Not linked<'));
  assert.ok(notLinkedHtml.includes(esc(CAF_NOT_LINKED_HINT)));
  assert.ok(notLinkedHtml.includes('Unlink</button>'));
  const needsAttention: ConnectionReport = {
    ...fixture,
    convert_and_flow: { state: 'needs_attention', last_worked_at: null, note: 'Sign in again.' },
  };
  const needsHtml = renderToStaticMarkup(
    createElement(ConnectionsWindow, { open: true, report: needsAttention }),
  );
  assert.ok(needsHtml.includes('>Needs attention<'));
  assert.ok(needsHtml.includes('Sign in again.'));
  const needsNoNote: ConnectionReport = {
    ...fixture,
    convert_and_flow: { state: 'needs_attention', last_worked_at: null, note: null },
  };
  assert.ok(
    renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, report: needsNoNote })).includes(
      esc(CAF_NEEDS_ATTENTION_HINT),
    ),
  );

  // `focus` opens on one section only.
  for (const focus of ['model', 'convert_and_flow', 'browser'] as const) {
    const focusedHtml = renderToStaticMarkup(
      createElement(ConnectionsWindow, { open: true, focus, report: fixture }),
    );
    assert.equal((focusedHtml.match(/data-focused="true"/g) ?? []).length, 1, `${focus} focused`);
    const sectionAt = focusedHtml.indexOf(`data-connect-section="${focus}"`);
    assert.ok(sectionAt >= 0);
    assert.ok(focusedHtml.slice(sectionAt, sectionAt + 160).includes('data-focused="true"'));
  }

  // No connections: plain empty line, no In use, Add still offered.
  const emptyReport: ConnectionReport = { ...fixture, model_connections: [] };
  const emptyHtml = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, report: emptyReport }));
  assert.ok(emptyHtml.includes('No model connections yet.'));
  assert.equal((emptyHtml.match(/data-connection-id=/g) ?? []).length, 0);
  assert.equal(emptyHtml.includes('In use'), false);
  assert.ok(emptyHtml.includes('aria-expanded="false"'));

  // None chosen: no mark, Choose on every row.
  const noneChosen: ConnectionReport = {
    ...fixture,
    model_connections: fixture.model_connections.map((connection) => ({ ...connection, chosen: false })),
  };
  const noneHtml = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, report: noneChosen }));
  assert.equal((noneHtml.match(/data-chosen=/g) ?? []).length, 0);
  assert.equal(noneHtml.includes('In use'), false);
  assert.equal((noneHtml.match(/aria-label="Choose /g) ?? []).length, 2);

  // Closed window draws nothing; loading draws the loading card and no rows.
  assert.equal(renderToStaticMarkup(createElement(ConnectionsWindow, { open: false, report: fixture })), '');
  const loadingHtml = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true }));
  assert.ok(loadingHtml.includes('Loading connections'));
  assert.equal((loadingHtml.match(/data-connection-id=/g) ?? []).length, 0);

  // The tool list comes from the contract's connection-tools sample.
  const toolsFixture = connectionToolsSchema.parse(JSON.parse(readFileSync(TOOLS_FIXTURE_URL, 'utf8')));
  const expected = toolsFixture.filter((tool) => tool.shown_on.includes('connections_window'));
  assert.deepEqual(
    CONNECTIONS_WINDOW_TOOLS.map((tool) => tool.tool_id),
    expected.map((tool) => tool.tool_id),
  );
  assert.deepEqual(
    connectionsWindowTools().map((tool) => [tool.kind, tool.tool_name]),
    [
      ['model', 'Your model'],
      ['convert_and_flow', 'Convert & Flow'],
      ['browser', 'Browser'],
    ],
  );

  assert.equal(formatContractTime(null), 'Never');
  // The owner's own time zone, never UTC (the newest engines put a narrow space before AM).
  assert.match(formatContractTime('2026-12-22T14:20:00Z', 'America/New_York'), /^Dec 22, 2026, 9:20\sAM EST$/);
  assert.equal(
    formatContractTime('2026-12-22T14:20:00Z'),
    formatContractTime('2026-12-22T14:20:00Z', Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  assert.equal(modelKindLabel('9router_style'), '9Router style');
  assert.equal(modelKindLabel('provider_style'), 'Provider style');
  assert.equal(healthLabel(true), 'Healthy');
  assert.equal(healthLabel(false), 'Not healthy');
  assert.equal(toContractTime(FIXTURE_NOW), '2026-12-22T14:30:00Z');
});

// ---------------------------------------------------------------------------
// F112-A2 — a pasted key is sent once over the session, stored in Vault, and
// never returned by any route.
// ---------------------------------------------------------------------------

test('F112-A2 a pasted key goes once to Vault, never on a record or in any answer', async () => {
  const world = makeWorld();
  const before = await world.service.report(COMPANY_A);
  const adds = await world.service.addModelConnection(COMPANY_A, {
    connection_name: 'My provider',
    kind: 'provider_style',
    address: 'https://api.provider.example.test/v1',
    model: 'example-model',
    key: FAKE_KEY,
  });
  assert.equal(world.vault.putCalls, 1, 'the key is handed to Vault once');
  assert.equal(world.vault.putLog[0].companyId, COMPANY_A);
  const added = world.store.state(COMPANY_A).records.find((item) => item.connection_id === adds.connection_id);
  assert.ok(added);
  assert.equal(world.vault.putLog[0].keyName, added.key_name);
  assert.equal(isVaultKeyName(added.key_name), true);
  assert.ok(added.key_name.startsWith('MODEL_KEY_'));
  assert.equal(world.vault.valueFor(COMPANY_A, added.key_name), FAKE_KEY, 'the value is stored in Vault');
  assert.equal(world.vault.valueFor(COMPANY_B, added.key_name), null, 'an unnamed company cannot read it');
  assert.equal(
    JSON.stringify(Array.from(world.store.states.entries())).includes(FAKE_KEY),
    false,
    'no stored record holds the key value',
  );
  assert.equal(JSON.stringify(adds).includes(FAKE_KEY), false);
  assert.equal(JSON.stringify(adds.report).includes(FAKE_KEY), false);
  assert.equal(JSON.stringify(adds.report).includes(added.key_name), false);
  assert.equal(JSON.stringify(adds.report).includes('api.provider.example.test'), false);
  assert.equal(adds.report.model_connections.length, before.model_connections.length + 1);
  const row = adds.report.model_connections.find((item) => item.connection_id === adds.connection_id);
  assert.deepEqual(row, {
    connection_id: adds.connection_id,
    connection_name: 'My provider',
    kind: 'provider_style',
    healthy: false,
    chosen: false,
    last_passed_at: null,
  });
  assert.equal(connectionReportSchema.safeParse(adds.report).success, true);
  assert.equal(world.store.saves, 1, 'one record save for one added connection');
  const after = await world.service.report(COMPANY_A);
  assert.equal(JSON.stringify(after).includes(FAKE_KEY), false);
});

test('F112-A2 every route answer is searched for the planted key and never carries it', async () => {
  const h = makeHarness();
  const answers: Array<{ label: string; text: string; headers: string }> = [];
  async function call(label: string, res: Response) {
    const answer = await readAnswer(res);
    answers.push({ label, text: answer.text, headers: answer.headers });
    return answer;
  }

  let got = await call('GET report', await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));
  assert.equal(got.json.ok, true);

  got = await call(
    'POST add',
    await h.handlers.post(
      makeRequest('POST', {
        token: TOKEN_A,
        body: {
          action: 'add_model',
          connection_name: 'Added provider',
          kind: 'provider_style',
          address: 'https://provider.example.test/v1',
          model: 'example-model',
          key: FAKE_KEY,
        },
      }),
    ),
  );
  assert.equal(got.json.ok, true);
  const addedId = String(got.json.connection_id);
  assert.equal(ID_PATTERN.test(addedId), true);
  const addedReport = connectionReportSchema.parse(got.json.report);
  assert.ok(addedReport.model_connections.some((item) => item.connection_id === addedId));
  assert.equal(h.vault.putCalls, 1, 'add hands the key to Vault exactly once');
  assert.equal(h.vault.putLog[0].companyId, COMPANY_A);
  const storedAdded = h.store.state(COMPANY_A).records.find((item) => item.connection_id === addedId);
  assert.ok(storedAdded);
  assert.equal(h.vault.valueFor(COMPANY_A, storedAdded.key_name), FAKE_KEY);
  assert.equal(JSON.stringify(h.store.state(COMPANY_A)).includes(FAKE_KEY), false);
  assert.equal(h.store.saves, 1);

  const failures: Array<{ label: string; body: Record<string, unknown>; token: string }> = [
    {
      label: 'add bad address',
      token: TOKEN_A,
      body: { action: 'add_model', connection_name: 'Bad', kind: 'provider_style', address: 'ftp://bad', model: 'example-model', key: FAKE_KEY },
    },
    {
      label: 'add unknown field',
      token: TOKEN_A,
      body: {
        action: 'add_model',
        connection_name: 'Bad',
        kind: 'provider_style',
        address: 'https://x.test',
        model: 'example-model',
        key: FAKE_KEY,
        extra: 'x',
      },
    },
    {
      label: 'add company_id',
      token: TOKEN_A,
      body: {
        action: 'add_model',
        connection_name: 'Bad',
        kind: 'provider_style',
        address: 'https://x.test',
        model: 'example-model',
        key: FAKE_KEY,
        company_id: COMPANY_B,
      },
    },
    {
      label: 'add key wrong type',
      token: TOKEN_A,
      body: { action: 'add_model', connection_name: 'Bad', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: 12345 },
    },
    {
      label: 'unknown action',
      token: TOKEN_A,
      body: { action: 'nope', key: FAKE_KEY },
    },
    {
      label: 'member add',
      token: TOKEN_A_MEMBER,
      body: { action: 'add_model', connection_name: 'No', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: FAKE_KEY },
    },
    {
      label: 'no session add',
      token: '',
      body: { action: 'add_model', connection_name: 'No', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: FAKE_KEY },
    },
  ];
  for (const failure of failures) {
    got = await call(
      failure.label,
      await h.handlers.post(
        makeRequest('POST', { token: failure.token || undefined, body: failure.body }),
      ),
    );
    assert.equal(got.json.ok, false, `${failure.label} refused`);
  }
  assert.equal(h.vault.putCalls, 1, 'refused adds never reach Vault');

  got = await call(
    'POST choose',
    await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'choose_model', connection_id: addedId } })),
  );
  assert.equal(got.json.ok, true);
  assert.equal(connectionReportSchema.parse(got.json.report).model_connections.find((c) => c.connection_id === addedId)?.chosen, true);

  // A failing test whose reason echoes the key still never returns it.
  h.tester.outcome = { ok: false, reason: `The provider refused the key ${FAKE_KEY}.` };
  got = await call(
    'POST test failing',
    await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: addedId } })),
  );
  assert.equal(got.json.passed, false);
  assert.equal(String(got.json.reason).includes(FAKE_KEY), false);
  assert.ok(String(got.json.reason).includes('[hidden]'));

  // A tester that throws with the key in its message is redacted the same way.
  h.tester.throws = new Error(`boom with ${FAKE_KEY}`);
  got = await call(
    'POST test throws',
    await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: addedId } })),
  );
  assert.equal(got.json.passed, false);
  assert.equal(String(got.json.reason).includes(FAKE_KEY), false);
  assert.ok(String(got.json.reason).includes('[hidden]'));
  h.tester.throws = null;

  h.tester.outcome = { ok: true };
  got = await call(
    'POST test passing',
    await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: addedId } })),
  );
  assert.equal(got.json.passed, true);

  got = await call(
    'POST link',
    await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'link_caf' } })),
  );
  assert.equal(got.json.ok, true);
  got = await call(
    'POST unlink',
    await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'unlink_caf' } })),
  );
  assert.equal(got.json.ok, true);

  got = await call('GET report after', await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));
  assert.equal(got.text.includes(FAKE_KEY), false);

  for (const answer of answers) {
    assert.equal(answer.text.includes(FAKE_KEY), false, `${answer.label} answer carries no key value`);
    assert.equal(
      answer.headers.toLowerCase().includes(FAKE_KEY.toLowerCase()),
      false,
      `${answer.label} headers carry no key value`,
    );
  }
});

test('F112-A2 the browser sends a pasted key once over the session', async () => {
  const savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const report = fixtureReport();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ ok: true, connection_id: 'conn_added1', report }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const result = await addModelConnection({
      connection_name: 'Added',
      kind: 'provider_style',
      address: 'https://provider.example.test/v1',
      model: 'example-model',
      key: FAKE_KEY,
    });
    assert.equal(result.connection_id, 'conn_added1');
    assert.equal(connectionReportSchema.safeParse(result.report).success, true);
    assert.equal(calls.length, 1, 'one send for one Add');
    assert.equal(calls[0].url, CONNECT_ROUTE);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.credentials, 'same-origin', 'top page rides the first-party cookie');
    assert.equal(calls[0].init.cache, 'no-store');
    const topHeaders = new Headers(calls[0].init.headers);
    assert.equal(topHeaders.get('x-fs-frame'), '0');
    assert.equal(topHeaders.get(SESSION_HEADER), null);
    const bodyText = String(calls[0].init.body);
    const body = JSON.parse(bodyText) as Record<string, unknown>;
    assert.equal(body.action, 'add_model');
    assert.equal(body.model, 'example-model');
    assert.equal(body.key, FAKE_KEY);
    assert.equal(bodyText.split(FAKE_KEY).length - 1, 1, 'the key appears once in the request');
    assert.equal(JSON.stringify([...topHeaders]).includes(FAKE_KEY), false);
    assert.equal(calls[0].url.includes(FAKE_KEY), false);
    assert.equal(JSON.stringify(result).includes(FAKE_KEY), false);
  } finally {
    globalThis.fetch = savedFetch;
  }

  assert.ok(COMPONENT_SOURCE.includes('type="password"'), 'the key field is masked');
  assert.ok(COMPONENT_SOURCE.toLowerCase().includes('autocomplete="off"'));
  assert.ok(COMPONENT_SOURCE.includes("setForm((current) => ({ ...current, key: '' }))"), 'the key is cleared after a send');
  assert.ok(COMPONENT_SOURCE.includes('KEY_VAULT_NOTE'));
});

test('F112-A2 framed calls carry the session header and omit cookies; top page rides the cookie', async () => {
  try {
    setConnectSessionTokenSource(null);
    const top = connectRequestInit('GET');
    const topHeaders = top.headers as Record<string, string>;
    assert.equal(topHeaders['x-fs-frame'], '0');
    assert.equal(topHeaders[SESSION_HEADER], undefined);
    assert.equal(top.credentials, 'same-origin');

    setConnectSessionTokenSource(() => TOKEN_A);
    const framed = connectRequestInit('POST', { action: 'choose_model', connection_id: CONN_A1 });
    const framedHeaders = framed.headers as Record<string, string>;
    assert.equal(framedHeaders['x-fs-frame'], '1');
    assert.equal(framedHeaders[SESSION_HEADER], TOKEN_A);
    assert.equal(framed.credentials, 'omit');
    assert.equal(framedHeaders['content-type'], 'application/json');
    assert.equal(framed.cache, 'no-store');
    assert.equal(String(framed.body).includes(FAKE_KEY), false);

    setConnectSessionTokenSource(() => '');
    const empty = connectRequestInit('GET');
    const emptyHeaders = empty.headers as Record<string, string>;
    assert.equal(emptyHeaders['x-fs-frame'], '0');
    assert.equal(emptyHeaders[SESSION_HEADER], undefined);
    assert.equal(empty.credentials, 'same-origin');

    setConnectSessionTokenSource(() => {
      throw new Error('no session holder');
    });
    const guarded = connectRequestInit('GET');
    assert.equal((guarded.headers as Record<string, string>)['x-fs-frame'], '0');
  } finally {
    setConnectSessionTokenSource(null);
  }

  // The route reads the header when framed and never a cookie then.
  const h = makeHarness();
  const headerFramed = await h.handlers.get(makeRequest('GET', { token: TOKEN_A, frame: true }));
  assert.equal(headerFramed.status, 200);
  assert.equal(headerFramed.headers.get('set-cookie'), null);
  const cookieOnlyFramed = await h.handlers.get(
    makeRequest('GET', { cookie: sessionCookieFor(TOKEN_A), frame: true }),
  );
  assert.equal(cookieOnlyFramed.status, 401);
  assert.equal((await readAnswer(cookieOnlyFramed)).json.refusal, 'no_session');
  assert.equal(cookieOnlyFramed.headers.get('set-cookie'), null);
  const cookieTop = await h.handlers.get(makeRequest('GET', { cookie: sessionCookieFor(TOKEN_A) }));
  assert.equal(cookieTop.status, 200);
  assert.equal((await readAnswer(cookieTop)).json.ok, true);
  const headerTop = await h.handlers.get(makeRequest('GET', { token: TOKEN_A }));
  assert.equal(headerTop.status, 200);
});

test('F112-A2 a Vault or record failure refuses plainly, cleans up and leaks nothing', async () => {
  const h = makeHarness();
  const before = await readAnswer(await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));

  h.vault.failPut = true;
  let res = await h.handlers.post(
    makeRequest('POST', {
      token: TOKEN_A,
      body: {
        action: 'add_model',
        connection_name: 'Broken',
        kind: 'provider_style',
        address: 'https://provider.example.test/v1',
        model: 'example-model',
        key: FAKE_KEY,
      },
    }),
  );
  let answer = await readAnswer(res);
  assert.equal(res.status, 500);
  assert.equal(answer.json.ok, false);
  assert.equal(answer.json.refusal, 'connect_unavailable');
  assert.equal(answer.text.includes(FAKE_KEY), false);
  assert.equal(h.store.saves, 0);
  assert.equal(h.store.state(COMPANY_A).records.length, 2);
  assert.equal(h.vault.secrets.size, 2);

  h.vault.failPut = false;
  h.store.failNextSave = true;
  res = await h.handlers.post(
    makeRequest('POST', {
      token: TOKEN_A,
      body: {
        action: 'add_model',
        connection_name: 'Broken two',
        kind: 'provider_style',
        address: 'https://provider.example.test/v1',
        model: 'example-model',
        key: FAKE_KEY,
      },
    }),
  );
  answer = await readAnswer(res);
  assert.equal(res.status, 500);
  assert.equal(answer.text.includes(FAKE_KEY), false);
  assert.equal(h.store.saves, 1, 'the save was attempted once');
  assert.equal(h.store.state(COMPANY_A).records.length, 2, 'no record was saved');
  assert.equal(h.vault.removeCalls, 1, 'the orphaned Vault value is removed');
  assert.equal(h.vault.secrets.size, 2, 'only the two seeded values remain');

  h.store.failLoad = true;
  res = await h.handlers.get(makeRequest('GET', { token: TOKEN_A }));
  answer = await readAnswer(res);
  assert.equal(res.status, 500);
  assert.equal(answer.text.includes('internal detail'), false, 'a store error detail is not returned');
  assert.equal(answer.text.includes(FAKE_KEY), false);
  h.store.failLoad = false;

  const after = await readAnswer(await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));
  assert.equal(after.text, before.text, 'nothing changed after the failed adds');
});

test('add validation: every field is checked and no error repeats the key', () => {
  const good = parseAddModelConnection({
    connection_name: '  My provider  ',
    kind: 'provider_style',
    address: '  https://provider.example.test/v1  ',
    model: '  example-model  ',
    key: `  ${FAKE_KEY}  `,
  });
  assert.deepEqual(good, {
    ok: true,
    value: {
      connection_name: 'My provider',
      kind: 'provider_style',
      address: 'https://provider.example.test/v1',
      model: 'example-model',
      key: FAKE_KEY,
    },
  });

  const bads: unknown[] = [
    null,
    [],
    'text',
    {},
    { connection_name: '   ', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: 'k' },
    { connection_name: 'x'.repeat(121), kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: 'k' },
    { connection_name: 'a\nb', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: 'k' },
    { connection_name: 'Good', kind: 'other', address: 'https://x.test', model: 'example-model', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'ftp://x.test', model: 'example-model', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://user@x.test', model: 'example-model', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test/a b', model: 'example-model', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: '   ', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'a\nb', key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'x'.repeat(201), key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 42, key: 'k' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: '' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: '   ' },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: 'a'.repeat(8193) },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: `line1\n${FAKE_KEY}` },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: 42 },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: FAKE_KEY, company_id: COMPANY_B },
    { connection_name: 'Good', kind: 'provider_style', address: 'https://x.test', model: 'example-model', key: FAKE_KEY, extra: 1 },
  ];
  for (const [index, bad] of bads.entries()) {
    const result = parseAddModelConnection(bad);
    assert.equal(result.ok, false, `bad add body ${index} is refused`);
    if (!result.ok) {
      assert.equal(result.refusal, 'bad_request');
      assert.equal(result.message.includes(FAKE_KEY), false, `bad add body ${index} refusal hides the key`);
      assert.ok(result.message.length > 0);
    }
  }
});

test('connection ids and Vault names follow F99 rules and contain no key value', () => {
  for (let i = 0; i < 5; i += 1) {
    const id = newConnectionId();
    assert.equal(ID_PATTERN.test(id), true);
    assert.ok(id.startsWith('conn_'));
    const name = keyNameForConnection(id);
    assert.equal(isVaultKeyName(name), true);
    assert.ok(name.startsWith('MODEL_KEY_'));
    assert.ok(name.length <= 80);
  }
  assert.equal(keyNameForConnection(CONN_A1), 'MODEL_KEY_CONN_MODEL_1');
  assert.equal(isVaultKeyName('model_key_lower'), false);
  assert.equal(isVaultKeyName('not a key name'), false);
});

// ---------------------------------------------------------------------------
// F112-A3 — only the owner can add, choose, test, link or unlink.
// ---------------------------------------------------------------------------

test('F112-A3 only the owner can add, choose, test, link or unlink', async () => {
  const h = makeHarness();
  const before = await readAnswer(await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));
  const actions: Array<{ label: string; body: Record<string, unknown> }> = [
    {
      label: 'add',
      body: {
        action: 'add_model',
        connection_name: 'Added',
        kind: 'provider_style',
        address: 'https://provider.example.test/v1',
        model: 'example-model',
        key: FAKE_KEY,
      },
    },
    { label: 'choose', body: { action: 'choose_model', connection_id: CONN_A2 } },
    { label: 'test', body: { action: 'test_model', connection_id: CONN_A1 } },
    { label: 'remove', body: { action: 'remove_model', connection_id: CONN_A1 } },
    { label: 'link', body: { action: 'link_caf' } },
    { label: 'unlink', body: { action: 'unlink_caf' } },
  ];

  for (const actor of [
    { name: 'member', token: TOKEN_A_MEMBER },
    { name: 'support', token: TOKEN_A_SUPPORT },
  ]) {
    for (const action of actions) {
      const res = await h.handlers.post(makeRequest('POST', { token: actor.token, body: action.body }));
      const answer = await readAnswer(res);
      assert.equal(res.status, 403, `${actor.name} cannot ${action.label}`);
      assert.equal(answer.json.ok, false);
      assert.equal(answer.json.refusal, 'owner_only');
      assert.equal(answer.text.includes(FAKE_KEY), false);
    }
  }
  assert.equal(h.store.saves, 0, 'no record was saved by a non-owner');
  assert.equal(h.store.cafSaves, 0);
  assert.equal(h.vault.putCalls, 0);
  assert.equal(h.vault.removeCalls, 0);
  assert.equal(h.tester.calls.length, 0);
  assert.equal(h.linker.linkCalls, 0);
  assert.equal(h.linker.unlinkCalls, 0);
  const after = await readAnswer(await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));
  assert.equal(after.text, before.text, 'nothing changed');

  // A member can read the report; changes are owner-only.
  const memberRead = await h.handlers.get(makeRequest('GET', { token: TOKEN_A_MEMBER }));
  assert.equal(memberRead.status, 200);
  assert.equal(connectionReportSchema.parse((await readAnswer(memberRead)).json.report).model_connections.length, 2);

  // No session, bad claims and missing settings are refused before anything runs.
  assert.equal((await h.handlers.post(makeRequest('POST', { body: actions[0].body }))).status, 401);
  const badClaims = await h.handlers.post(makeRequest('POST', { token: TOKEN_BAD_CLAIMS, body: actions[0].body }));
  assert.equal(badClaims.status, 401);
  assert.equal((await readAnswer(badClaims)).json.refusal, 'invalid_session');
  const noDeps = makeHarness({ deps: false });
  const unavailable = await noDeps.handlers.get(makeRequest('GET', { token: TOKEN_A }));
  assert.equal(unavailable.status, 503);
  assert.equal((await readAnswer(unavailable)).json.refusal, 'connect_unavailable');

  // The owner can do every action.
  let res = await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: actions[0].body }));
  assert.equal(res.status, 201);
  const addedId = String((await readAnswer(res)).json.connection_id);
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'choose_model', connection_id: addedId } }),
  );
  assert.equal(res.status, 200);
  const report = connectionReportSchema.parse((await readAnswer(res)).json.report);
  assert.equal(report.model_connections.filter((item) => item.chosen).length, 1);
  assert.equal(report.model_connections.find((item) => item.connection_id === addedId)?.chosen, true);
  h.tester.outcome = { ok: true };
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: addedId } }),
  );
  assert.equal(res.status, 200);
  assert.equal((await readAnswer(res)).json.passed, true);
  res = await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'link_caf' } }));
  assert.equal(res.status, 200);
  assert.equal(connectionReportSchema.parse((await readAnswer(res)).json.report).convert_and_flow.state, 'linked');
  res = await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'unlink_caf' } }));
  assert.equal(res.status, 200);
  assert.equal(connectionReportSchema.parse((await readAnswer(res)).json.report).convert_and_flow.state, 'not_linked');
});

test('company wall: one company never reads, chooses or tests another company connection', async () => {
  const h = makeHarness();
  const bAnswer = await readAnswer(await h.handlers.get(makeRequest('GET', { token: TOKEN_B })));
  assert.equal(bAnswer.json.ok, true);
  const bReport = connectionReportSchema.parse(bAnswer.json.report);
  assert.deepEqual(bReport.model_connections.map((item) => item.connection_id), [CONN_B1]);
  assert.equal(bAnswer.text.includes(CONN_A1), false);
  assert.equal(bAnswer.text.includes(CONN_A2), false);
  assert.equal(bAnswer.text.includes('Example router'), false);
  assert.equal(bAnswer.text.includes(FAKE_KEY), false);

  const savesBefore = h.store.saves;
  const chooseA = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_B, body: { action: 'choose_model', connection_id: CONN_A1 } }),
  );
  assert.equal(chooseA.status, 404);
  assert.equal((await readAnswer(chooseA)).json.refusal, 'connection_not_found');
  const testA = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_B, body: { action: 'test_model', connection_id: CONN_A1 } }),
  );
  assert.equal(testA.status, 404);
  const testBFromA = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: CONN_B1 } }),
  );
  assert.equal(testBFromA.status, 404);
  assert.equal(h.tester.calls.length, 0, 'another company connection is never tested');
  assert.equal(h.vault.readCalls, 0);
  assert.equal(h.store.saves, savesBefore);
  assert.equal(h.store.state(COMPANY_A).records.find((r) => r.connection_id === CONN_A1)?.chosen, true);
  assert.equal(h.store.state(COMPANY_A).records.find((r) => r.connection_id === CONN_A2)?.chosen, false);

  // A store that returns another company's rows is refused, not reported.
  const rogue = makeHarness({ rogue: true });
  const rogueGet = await rogue.handlers.get(makeRequest('GET', { token: TOKEN_A }));
  const rogueAnswer = await readAnswer(rogueGet);
  assert.equal(rogueGet.status, 500);
  assert.equal(rogueAnswer.json.refusal, 'connect_unavailable');
  assert.equal(rogueAnswer.text.includes('Company B router'), false);
  assert.equal(rogueAnswer.text.includes('standin-company-b-value'), false);
});

test('an owner takes a model connection back: its key leaves the vault, and no other company can do it', async () => {
  const h = makeHarness();
  const remove = (token: string, connection_id: string) =>
    h.handlers.post(makeRequest('POST', { token, body: { action: 'remove_model', connection_id } }));

  // Another company's owner reaches neither the connection nor its key.
  const foreign = await remove(TOKEN_B, CONN_A1);
  assert.equal(foreign.status, 404);
  assert.equal(h.vault.removeCalls, 0);
  assert.equal(h.vault.valueFor(COMPANY_A, keyNameForConnection(CONN_A1)), FAKE_KEY);

  // The row stays when it cannot be deleted, but never with a key left behind; pressing Remove again finishes it.
  h.store.failRemove = true;
  assert.equal((await remove(TOKEN_A, CONN_A1)).status, 500);
  assert.equal(h.vault.valueFor(COMPANY_A, keyNameForConnection(CONN_A1)), null);
  h.store.failRemove = false;

  const res = await remove(TOKEN_A, CONN_A1);
  assert.equal(res.status, 200);
  const report = connectionReportSchema.parse((await readAnswer(res)).json.report);
  assert.deepEqual(report.model_connections.map((item) => item.connection_id), [CONN_A2]);
  assert.equal(report.model_connections[0].chosen, false, 'no other model is put in use without the owner');
  assert.deepEqual(h.store.state(COMPANY_A).records.map((item) => item.connection_id), [CONN_A2]);
  assert.equal(h.store.state(COMPANY_B).records.length, 1);
  assert.equal((await remove(TOKEN_A, CONN_A1)).status, 404);
});

test('the window asks before it removes a model, and says what happens when it is the one in use', () => {
  const html = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, focus: 'model', report: fixtureReport() }));
  assert.ok(html.includes('aria-label="Remove Example router"'));
  assert.ok(html.includes('aria-label="Remove Example provider"'));
  assert.equal(html.includes('Yes, remove'), false, 'the first press only asks');
  assert.match(removeQuestion({ connection_name: 'Mine', chosen: true }), /^Remove Mine\? Its key is deleted.*in use: the agent and page building wait/);
  assert.equal(/in use/.test(removeQuestion({ connection_name: 'Mine', chosen: false })), false);
});

test('the server key deletes one connection of one company', async () => {
  const asked: string[][] = [];
  const query = {
    eq(column: string, value: string) {
      asked.push([column, value]);
      return asked.length === 2 ? Promise.resolve({ error: null }) : query;
    },
  };
  const admin = { from: (table: string) => ({ delete: () => (asked.length === 0 && table === 'model_connections' ? query : null) }) };
  const session = { from: () => assert.fail('a signed-in session may not delete a connection') };
  await createSupabaseConnectRecordStore(session as unknown as SupabaseClient, admin as unknown as SupabaseClient)
    .removeModelConnection(COMPANY_A, CONN_A1);
  assert.deepEqual(asked, [['company_id', COMPANY_A], ['connection_id', CONN_A1]]);
});

// ---------------------------------------------------------------------------
// F112-A4 — a failed test shows its reason in words and changes nothing.
// ---------------------------------------------------------------------------

test('F112-A4 a failed test returns its reason in words and changes nothing', async () => {
  const h = makeHarness();
  const before = await readAnswer(await h.handlers.get(makeRequest('GET', { token: TOKEN_A })));
  const beforeState = clone(h.store.state(COMPANY_A));

  h.tester.outcome = { ok: false, reason: 'The provider said the key was refused.' };
  let res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: CONN_A2 } }),
  );
  let answer = await readAnswer(res);
  assert.equal(res.status, 200);
  assert.equal(answer.json.ok, true);
  assert.equal(answer.json.passed, false);
  assert.equal(answer.json.reason, 'The provider said the key was refused.');
  assert.equal(h.store.saves, 0, 'a failed test saves nothing');
  assert.deepEqual(h.store.state(COMPANY_A), beforeState, 'records and Convert & Flow state unchanged');
  const report = connectionReportSchema.parse(answer.json.report);
  assert.deepEqual(report, connectionReportSchema.parse(before.json.report), 'report identical to before');
  const a2 = report.model_connections.find((item) => item.connection_id === CONN_A2);
  assert.equal(a2?.healthy, false);
  assert.equal(a2?.last_passed_at, null);

  // A failed test after a passing one keeps the last pass and the healthy mark.
  h.tester.outcome = { ok: true };
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: CONN_A2 } }),
  );
  const passed = await readAnswer(res);
  assert.equal(passed.json.passed, true);
  const passedReport = connectionReportSchema.parse(passed.json.report);
  const passedA2 = passedReport.model_connections.find((item) => item.connection_id === CONN_A2);
  assert.equal(passedA2?.healthy, true);
  assert.equal(passedA2?.last_passed_at, NOW_ISO);
  assert.equal(h.store.saves, 1);
  const afterPassState = clone(h.store.state(COMPANY_A));

  h.tester.outcome = { ok: false, reason: 'The provider timed out.' };
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: CONN_A2 } }),
  );
  answer = await readAnswer(res);
  assert.equal(answer.json.passed, false);
  assert.equal(answer.json.reason, 'The provider timed out.');
  assert.equal(h.store.saves, 1, 'still one save: the failed test saved nothing');
  assert.deepEqual(h.store.state(COMPANY_A), afterPassState);
  const afterFailA2 = connectionReportSchema
    .parse(answer.json.report)
    .model_connections.find((item) => item.connection_id === CONN_A2);
  assert.equal(afterFailA2?.healthy, true);
  assert.equal(afterFailA2?.last_passed_at, NOW_ISO);

  // Empty reason gets the plain fallback; a thrown error becomes a plain reason.
  h.tester.outcome = { ok: false, reason: '   ' };
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: CONN_A2 } }),
  );
  assert.equal((await readAnswer(res)).json.reason, FAILED_TEST_FALLBACK);
  h.tester.throws = new Error('socket closed');
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: CONN_A2 } }),
  );
  answer = await readAnswer(res);
  assert.equal(answer.json.passed, false);
  assert.equal(answer.json.reason, 'socket closed');
  assert.equal(h.store.saves, 1);
  h.tester.throws = null;

  // Bad or missing connection ids are refused and change nothing.
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: 'not valid id' } }),
  );
  assert.equal(res.status, 400);
  res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'test_model', connection_id: 'conn_missing' } }),
  );
  assert.equal(res.status, 404);
  assert.equal((await readAnswer(res)).json.refusal, 'connection_not_found');
  assert.equal(h.store.saves, 1);

  // The window shows the reason in words, not colour alone, and says when it passed.
  const failedHtml = renderToStaticMarkup(
    createElement(TestOutcomeLine, { result: { passed: false, reason: 'The provider said the key was refused.' } }),
  );
  assert.ok(failedHtml.includes('role="alert"'));
  assert.ok(failedHtml.includes('Test failed: The provider said the key was refused.'));
  assert.ok(failedHtml.includes('fs-connect-test-fail'));
  const fallbackHtml = renderToStaticMarkup(createElement(TestOutcomeLine, { result: { passed: false, reason: null } }));
  assert.ok(fallbackHtml.includes(`Test failed: ${FAILED_TEST_FALLBACK}`));
  const okHtml = renderToStaticMarkup(createElement(TestOutcomeLine, { result: { passed: true, reason: null } }));
  assert.ok(okHtml.includes('role="status"'));
  assert.ok(okHtml.includes('Test passed.'));
});

// ---------------------------------------------------------------------------
// F112-A5 — keyboard, focus trap, Escape, and the 390 pixel phone form.
// ---------------------------------------------------------------------------

test('F112-A5 keyboard: Tab wraps inside the dialog and Escape closes it', () => {
  assert.equal(trapFocusIndex(4, -1, false), 0);
  assert.equal(trapFocusIndex(4, 3, false), 0);
  assert.equal(trapFocusIndex(4, 1, false), 2);
  assert.equal(trapFocusIndex(4, -1, true), 3);
  assert.equal(trapFocusIndex(4, 0, true), 3);
  assert.equal(trapFocusIndex(4, 2, true), 1);
  assert.equal(trapFocusIndex(0, 0, false), -1);

  assert.equal(connectKeyPlan('Escape', false, 1, 4), 'close');
  assert.equal(connectKeyPlan('Escape', true, 2, 4), 'close');
  assert.equal(connectKeyPlan('Tab', false, -1, 4), 0, 'Tab enters from outside at the top');
  assert.equal(connectKeyPlan('Tab', true, -1, 4), 3, 'Shift+Tab enters from outside at the bottom');
  assert.equal(connectKeyPlan('Tab', false, 3, 4), 0, 'Tab wraps from last to first');
  assert.equal(connectKeyPlan('Tab', true, 0, 4), 3, 'Shift+Tab wraps from first to last');
  assert.equal(connectKeyPlan('Tab', false, 1, 4), null, 'inside the dialog the browser moves focus');
  assert.equal(connectKeyPlan('Tab', true, 2, 4), null);
  assert.equal(connectKeyPlan('Enter', false, 1, 4), null);
  assert.equal(connectKeyPlan('Tab', false, 0, 0), -1, 'no controls: focus stays on the dialog');

  const root = {
    querySelectorAll: () => [
      fakeEl({}),
      fakeEl({ hidden: '' }),
      fakeEl({ 'aria-hidden': 'true' }),
      fakeEl({ tabindex: '-1' }),
      fakeEl({ tabindex: '0' }),
    ],
  } as unknown as ParentNode;
  const found = focusableElements(root);
  assert.equal(found.length, 2, 'hidden, aria-hidden and tabindex -1 controls are skipped');

  // The component wires the plan to the document and restores the opener's focus.
  assert.ok(COMPONENT_SOURCE.includes('connectKeyPlan(event.key, event.shiftKey, current, nodes.length)'));
  assert.ok(COMPONENT_SOURCE.includes("addEventListener('keydown', onKeyDown, true)"));
  assert.ok(COMPONENT_SOURCE.includes('opener?.focus()'));
  assert.ok(COMPONENT_SOURCE.includes('document.activeElement instanceof HTMLElement'));
});

test('F112-A5 the window is a labelled modal dialog, every control is reachable and nothing has a positive tabindex', () => {
  const fixture = fixtureReport();
  const html = renderToStaticMarkup(createElement(ConnectionsWindow, { open: true, focus: 'model', report: fixture }));
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));
  assert.ok(/class="fs-connect-window"[^>]*tabindex="-1"|tabindex="-1"[^>]*class="fs-connect-window"/.test(html));
  assert.equal(/tabindex="[1-9]/.test(html), false, 'no positive tabindex anywhere');
  assert.equal(
    /<(button|input|select|textarea|a)\b[^>]*tabindex="-1"/.test(html),
    false,
    'no interactive control is taken out of the keyboard order',
  );
  // Headings and the dialog itself are the only tabindex -1 spots; they are not controls.
  const minusOnes = Array.from(html.matchAll(/<([a-z0-9]+)\b[^>]*tabindex="-1"[^>]*>/g)).map((m) => m[1]);
  assert.equal(minusOnes.filter((tag) => tag === 'h3').length, 3);
  assert.equal(minusOnes.filter((tag) => tag === 'div').length, 1);
  assert.equal(minusOnes.length, 4);

  // Every button has a name: an aria-label or its own words.
  const buttons = Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g));
  assert.ok(buttons.length >= 5, 'close, add, link, unlink, choose and test buttons are drawn');
  for (const button of buttons) {
    const [, attrs, inner] = button;
    const hasLabel = /\baria-label="[^"]+"/.test(attrs);
    const text = inner.replace(/<[^>]*>/g, '').trim();
    assert.ok(hasLabel || text.length > 0, `button without a name: ${button[0].slice(0, 80)}`);
  }
  assert.ok(html.includes('aria-label="Close"'));
  assert.ok(html.includes(`aria-label="${esc('Choose Example provider')}"`));
  assert.ok(html.includes(`aria-label="${esc('Test Example router')}"`));
  assert.ok(html.includes(`aria-label="${esc('Link Convert & Flow')}"`));
  assert.ok(html.includes(`aria-label="${esc('Unlink Convert & Flow')}"`));
  assert.ok(html.includes('<h2') && html.includes('<h3'));
  assert.equal(/<div[^>]*onClick/.test(COMPONENT_SOURCE), false, 'no click handler sits on a non-control element');
});

test('F112-A5 the add form is fully labelled and fits the phone form', () => {
  const values = { connection_name: '', kind: 'provider_style' as const, address: '', model: '', key: '' };
  const html = renderToStaticMarkup(
    createElement(AddModelConnectionForm, {
      values,
      onChange: () => {},
      onSubmit: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(html.includes('aria-label="Add a model connection"'));
  assert.equal((html.match(/<label for="[^"]+">/g) ?? []).length, 5, 'five labelled fields');
  for (const label of ['Connection name', 'Kind', 'Address', 'Model', 'Key']) {
    assert.ok(html.includes(`>${label}</label>`), `${label} label drawn`);
  }
  const labelFor = Array.from(html.matchAll(/<label for="([^"]+)">/g)).map((m) => m[1]);
  for (const id of labelFor) assert.ok(html.includes(`id="${id}"`), `label ${id} points at a field`);
  assert.ok(html.includes('name="connection_name"') && html.includes('type="text"'));
  assert.ok(html.includes('name="kind"') && html.includes('<select'));
  assert.ok(html.includes('value="9router_style"') && html.includes('>9Router style</option>'));
  assert.ok(html.includes('value="provider_style"') && html.includes('>Provider style</option>'));
  assert.ok(html.includes('name="address"') && html.includes('type="url"'));
  assert.match(html, /<input(?=[^>]*name="model")(?=[^>]*required)/);
  assert.ok(html.includes('name="key"') && html.includes('type="password"'));
  assert.ok(html.toLowerCase().includes('autocomplete="off"'), 'the fields ask the browser not to remember the key');
  assert.ok(html.includes('Paste the key here'));
  assert.ok(html.includes(esc(KEY_VAULT_NOTE)));
  assert.ok(html.includes('>Cancel</button>'));
  assert.ok(html.includes('>Add</button>'));
  assert.equal(/tabindex="[1-9]/.test(html), false);
  assert.equal(html.includes(FAKE_KEY), false, 'an empty form carries no key text in the markup');

  const withError = renderToStaticMarkup(
    createElement(AddModelConnectionForm, {
      values: { ...values, connection_name: 'x' },
      error: 'The address must be an http or https address with no spaces or sign-in.',
      onChange: () => {},
      onSubmit: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(withError.includes('role="alert"'));
  assert.ok(withError.includes('The address must be an http or https address'));

  const busyHtml = renderToStaticMarkup(
    createElement(AddModelConnectionForm, {
      values,
      busy: true,
      onChange: () => {},
      onSubmit: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(busyHtml.includes('disabled=""'));
});

test('F112-A5 the window fits 390 pixels wide with no sideways scroll', () => {
  const css = CONNECT_CSS;
  // Phone layout: full-height overlay, one column, wrapping rows, nothing wider than the screen.
  assert.ok(css.includes('@media (max-width: 767px)'));
  const phoneBlock = css.slice(css.indexOf('@media (max-width: 767px)'));
  assert.ok(phoneBlock.includes('.fs-connect-overlay { padding: 0; align-items: stretch; }'));
  assert.ok(phoneBlock.includes('.fs-connect-window { max-width: 100%; max-height: 100vh;'));
  assert.ok(phoneBlock.includes('.fs-connect-form { grid-template-columns: minmax(0, 1fr); }'));
  assert.ok(phoneBlock.includes('.fs-connect-row-actions { width: 100%; }'));
  // No fixed width wider than 390 pixels; the desktop width is a max-width only.
  const fixedWidths = Array.from(css.matchAll(/(?<!max-)(?<!min-)width\s*:\s*(\d+)px/g)).map((m) => Number(m[1]));
  assert.deepEqual(fixedWidths.filter((width) => width > 390), []);
  assert.ok(css.includes('max-width: 640px'));
  assert.ok(css.includes('width: 100%'));
  assert.ok(css.includes('overflow-x: hidden'));
  assert.ok(css.includes('overflow-wrap: anywhere'));
  assert.ok(css.includes('flex-wrap: wrap'));
  assert.ok(css.includes('min-width: 0'));

  // Every colour comes from F65's token file; the window writes none of its own.
  const colourHits = Array.from(css.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g)).map((m) => m[0]);
  assert.deepEqual(colourHits, []);
  assert.ok(css.includes('var(--fs-panel)'));
  assert.ok(css.includes('var(--fs-accent)'));
  assert.ok(css.includes('var(--fs-ink)'));
});

// ---------------------------------------------------------------------------
// Session and wall wiring (Fable's corrected session and wall rules).
// ---------------------------------------------------------------------------

test('route exports GET and POST for /api/connect and refuses anonymous callers', async () => {
  assert.equal(typeof connectRoute.GET, 'function');
  assert.equal(typeof connectRoute.POST, 'function');
  const getRes = await connectRoute.GET(new Request(`https://app.example.test${CONNECT_ROUTE}`, { method: 'GET' }));
  assert.equal(getRes.status, 401);
  const getAnswer = await readAnswer(getRes);
  assert.equal(getAnswer.json.refusal, 'no_session');
  assert.equal(getAnswer.text.includes('model_connections'), false);
  const postRes = await connectRoute.POST(
    new Request(`https://app.example.test${CONNECT_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add_model' }),
    }),
  );
  assert.equal(postRes.status, 401);
  assert.equal(postRes.headers.get('set-cookie'), null);
});

test('framed route refuses a cookie-only caller before the verifier runs', async () => {
  const h = makeHarness();
  const res = await h.handlers.get(makeRequest('GET', { cookie: sessionCookieFor(TOKEN_A), frame: true }));
  assert.equal(res.status, 401);
  assert.equal((await readAnswer(res)).json.refusal, 'no_session');
  assert.equal(h.verifier.verifyCalls, 0);
});

test('the web route handles every owner action and names only its own adapters', () => {
  const source = readFileSync(new URL('../../src/app/api/connect/route-factory.ts', import.meta.url), 'utf8');
  const adapters = readFileSync(
    new URL('../../src/components/connect/supabase-adapters.ts', import.meta.url),
    'utf8',
  );
  for (const action of ['add_model', 'choose_model', 'test_model', 'link_caf', 'unlink_caf']) {
    assert.ok(source.includes(`case '${action}'`), `${action} handled`);
  }
  assert.ok(source.includes("auth.session.role !== 'owner'"));
  assert.ok(source.includes('allowCookie: !frame'));
  assert.equal(source.includes('@supabase/supabase-js'), false, 'the route folder holds no bare library import (F65-A6)');
  assert.ok(adapters.includes('createConnectSessionClient(env, accessToken, makeClient)'));
  assert.equal(adapters.includes('app_connection_secret_put'), true);
  assert.equal(adapters.includes('caf_unlink'), true);
  assert.equal(typeof createEngineConnectionTester, 'function');
  assert.equal(typeof createEngineConnectionTester, 'function');
});

// ---------------------------------------------------------------------------
// Production wiring: the person's own client for tables, the server key only
// for the verifier, Vault and the Convert & Flow write functions.
// ---------------------------------------------------------------------------

type FakeCall = { client: 'admin' | 'session'; method: string; arg: string; payload?: unknown };

function makeFakeSupabase(
  label: 'admin' | 'session',
  calls: FakeCall[],
  tables: Record<string, Array<Record<string, unknown>>>,
  rpcAnswer?: (fn: string, args: unknown) => { data: unknown; error: unknown },
) {
  function query(table: string, op: 'select' | 'upsert', payload?: unknown) {
    const q: {
      filters: Array<[string, unknown]>;
      select: (cols?: string) => unknown;
      eq: (col: string, val: unknown) => unknown;
      order: (col: string, opts?: unknown) => unknown;
      maybeSingle: () => Promise<{ data: Record<string, unknown> | null; error: null }>;
      then: (resolve?: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => unknown;
    } = {
      filters: [],
      select: () => q,
      eq: (col, val) => {
        q.filters.push([col, val]);
        return q;
      },
      order: () => q,
      maybeSingle: async () => {
        const rows = (tables[table] ?? []).filter((row) =>
          q.filters.every(([col, val]) => row[col] === val),
        );
        return { data: rows[0] ?? null, error: null };
      },
      then: (resolve, reject) =>
        Promise.resolve({
          data: (tables[table] ?? []).filter((row) => q.filters.every(([col, val]) => row[col] === val)),
          error: null,
        }).then(resolve, reject),
    };
    if (op === 'upsert') {
      calls.push({ client: label, method: 'upsert', arg: table, payload });
      if (Array.isArray(payload)) {
        tables[table] = payload.map((row) => ({ ...(row as Record<string, unknown>) }));
      } else if (payload && typeof payload === 'object') {
        const row = payload as Record<string, unknown>;
        tables[table] = [
          ...(tables[table] ?? []).filter((existing) => existing.company_id !== row.company_id),
          { ...row },
        ];
      }
      return Promise.resolve({ error: null });
    }
    calls.push({ client: label, method: 'select', arg: table });
    return q;
  }

  const fake = {
    auth: {
      async getClaims(_token: string) {
        return {
          data: {
            claims: {
              sub: USER_A,
              exp: Math.floor(Date.now() / 1000) + 3600,
              app_metadata: { company_id: COMPANY_A, company_role: 'owner', role: 'owner' },
            },
          },
          error: null,
        };
      },
    },
    from(table: string) {
      calls.push({ client: label, method: 'from', arg: table });
      return {
        select: (_cols?: string) => query(table, 'select'),
        upsert: (rows: unknown) => query(table, 'upsert', rows),
      };
    },
    async rpc(fn: string, args: unknown) {
      calls.push({ client: label, method: 'rpc', arg: fn, payload: args });
      return rpcAnswer ? rpcAnswer(fn, args) : { data: null, error: null };
    },
  };
  return fake as unknown as SupabaseClient;
}

test('production wiring: session client for company tables, server key only for verifier, Vault and Convert & Flow writes', async () => {
  const calls: FakeCall[] = [];
  const adminTables: Record<string, Array<Record<string, unknown>>> = {
    companies: [{ company_id: COMPANY_A, app_on: true }],
  };
  const sessionTables: Record<string, Array<Record<string, unknown>>> = {};
  const factories: Array<{ url: string; key: string; options: Record<string, unknown> | undefined }> = [];
  const makeClient = ((url: string, key: string, options?: Record<string, unknown>) => {
    factories.push({ url, key, options });
    const isAdmin = key === 'server-key-standin';
    return isAdmin ? makeFakeSupabase('admin', calls, adminTables) : makeFakeSupabase('session', calls, sessionTables);
  }) as unknown as NonNullable<Parameters<typeof createProductionConnectDeps>[1]>['makeClient'];

  const env: ConnectEnv = {
    url: 'https://db.example.test',
    adminKey: 'server-key-standin',
    publicKey: 'public-key-standin',
  };
  const deps = createProductionConnectDeps(env, { makeClient, now: () => NOW });
  const handlers = makeConnectHandlers(() => deps);
  assert.equal(factories.length, 1, 'the server-key client is made once for the verifier');
  assert.equal(factories[0].key, 'server-key-standin');

  const getRes = await handlers.get(makeRequest('GET', { token: TOKEN_A, frame: true }));
  assert.equal(getRes.status, 200);
  assert.equal((await readAnswer(getRes)).json.ok, true);
  assert.equal(factories.length, 2, 'one session client is made per request');
  assert.equal(factories[1].url, env.url);
  assert.equal(factories[1].key, env.publicKey, 'company tables use the publishable key, not the server key');
  const options = factories[1].options as unknown as {
    global: { headers: { Authorization: string } };
    auth: { persistSession: boolean; autoRefreshToken: boolean; detectSessionInUrl: boolean };
  };
  assert.equal(options.global.headers.Authorization, `Bearer ${TOKEN_A}`);
  assert.equal(options.auth.persistSession, false);
  assert.equal(options.auth.autoRefreshToken, false);
  assert.equal(options.auth.detectSessionInUrl, false);
  assert.equal(
    calls.some(
      (call) =>
        call.client === 'admin' && call.method === 'from' && !['companies', 'memberships'].includes(call.arg),
    ),
    false,
    'the server key never reads model_connections or caf_connections',
  );
  assert.ok(calls.some((call) => call.client === 'session' && call.method === 'from' && call.arg === 'model_connections'));
  assert.ok(calls.some((call) => call.client === 'session' && call.method === 'from' && call.arg === 'caf_connections'));

  // Add: the row goes through the session client; the key goes once to Vault through the server key.
  calls.length = 0;
  const addRes = await handlers.post(
    makeRequest('POST', {
      token: TOKEN_A,
      frame: true,
      body: {
        action: 'add_model',
        connection_name: 'Wired provider',
        kind: 'provider_style',
        address: 'https://provider.example.test/v1',
        model: 'example-model',
        key: FAKE_KEY,
      },
    }),
  );
  const addAnswer = await readAnswer(addRes);
  assert.equal(addRes.status, 201);
  assert.equal(addAnswer.text.includes(FAKE_KEY), false);
  assert.equal(
    calls.some((call) => call.method === 'upsert' && call.arg === 'model_connections' && call.client === 'session'),
    true,
    'the connection row is saved with the session client',
  );
  assert.equal(
    sessionTables.model_connections.find((row) => row.connection_id === addAnswer.json.connection_id)?.model,
    'example-model',
    'the model is stored on the row',
  );
  const vaultCalls = calls.filter((call) => call.method === 'rpc' && call.arg === 'app_connection_secret_put');
  assert.equal(vaultCalls.length, 1, 'the key is handed once to Vault');
  assert.equal(vaultCalls[0].client, 'admin');
  assert.deepEqual(vaultCalls[0].payload, {
    p_company_id: COMPANY_A,
    p_name: keyNameForConnection(String(addAnswer.json.connection_id)),
    p_value: FAKE_KEY,
  });
  assert.equal(JSON.stringify(sessionTables).includes(FAKE_KEY), false, 'no row holds the key value');

  // Unlink goes through F104's caf_unlink (server key) and saves the state with the server key.
  calls.length = 0;
  const unlinkRes = await handlers.post(
    makeRequest('POST', { token: TOKEN_A, frame: true, body: { action: 'unlink_caf' } }),
  );
  assert.equal(unlinkRes.status, 200);
  assert.equal(
    connectionReportSchema.parse((await readAnswer(unlinkRes)).json.report).convert_and_flow.state,
    'not_linked',
  );
  const unlinkCalls = calls.filter((call) => call.method === 'rpc' && call.arg === 'caf_unlink');
  assert.equal(unlinkCalls.length, 1);
  assert.equal(unlinkCalls[0].client, 'admin');
  assert.deepEqual(unlinkCalls[0].payload, { p_company_id: COMPANY_A });
  assert.ok(calls.some((call) => call.client === 'admin' && call.method === 'upsert' && call.arg === 'caf_connections'));
});

test('environment names are read without printing values, and missing settings answer null', () => {
  const names = [
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_SECRET_KEY',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  ] as const;
  const saved = new Map<string, string | undefined>(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    assert.equal(readConnectEnv(), null);
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://db.example.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'server-key-standin';
    assert.equal(readConnectEnv(), null, 'no publishable key: no session client');
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'public-key-standin';
    assert.deepEqual(readConnectEnv(), {
      url: 'https://db.example.test',
      adminKey: 'server-key-standin',
      publicKey: 'public-key-standin',
    });
  } finally {
    for (const name of names) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('store adapter enforces the company on every row it reads back', async () => {
  const sessionClient = {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: async () => ({
            data: [
              {
                connection_id: CONN_A1,
                company_id: COMPANY_B,
                connection_name: 'Other company',
                kind: '9router_style',
                address: 'https://router.example.test/v1',
                model: 'example-model',
                key_name: 'MODEL_KEY_CONN_MODEL_1',
                chosen: true,
                healthy: true,
                last_passed_at: null,
              },
            ],
            error: null,
          }),
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
      upsert: async () => ({ error: null }),
    }),
  } as unknown as SupabaseClient;
  const adminClient = { from: () => ({ upsert: async () => ({ error: null }) }) } as unknown as SupabaseClient;
  const store = createSupabaseConnectRecordStore(sessionClient, adminClient);
  await assert.rejects(() => store.loadModelConnections(COMPANY_A), /another company/);
  assert.equal(typeof createSupabaseSecretVault(adminClient).put, 'function');
  assert.equal(typeof createConnectSessionClient, 'function');
});

// ---------------------------------------------------------------------------
// Client calls in the window (fetch stubbed; no live service).
// ---------------------------------------------------------------------------

test('client calls parse every answer and surface the plain refusal', async () => {
  const savedFetch = globalThis.fetch;
  const report = fixtureReport();
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.equal(url, CONNECT_ROUTE);
      return new Response(JSON.stringify({ ok: true, report, passed: true, reason: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const got = await fetchConnectionReport();
    assert.deepEqual(got, report);
    assert.deepEqual(await chooseModelConnection(CONN_A1), report);
    assert.deepEqual(await removeModelConnection(CONN_A1), report);
    assert.deepEqual(await linkConvertAndFlow(), report);
    assert.deepEqual(await unlinkConvertAndFlow(), report);
    const tested = await testModelConnection(CONN_A1);
    assert.equal(tested.passed, true);
    assert.equal(tested.reason, null);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, passed: false, reason: 'Refused.', report }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const failed = await testModelConnection(CONN_A1);
    assert.equal(failed.passed, false);
    assert.equal(failed.reason, 'Refused.');

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ ok: false, refusal: 'owner_only', message: 'Only the owner can change connections.' }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    await assert.rejects(() => chooseModelConnection(CONN_A1), /Only the owner can change connections/);
    await assert.rejects(() => linkConvertAndFlow(), /Only the owner can change connections/);
    await assert.rejects(
      () =>
        addModelConnection({
          connection_name: 'x',
          kind: 'provider_style',
          address: 'https://x.test',
          model: 'example-model',
          key: FAKE_KEY,
        }),
      /Only the owner can change connections/,
    );
  } finally {
    globalThis.fetch = savedFetch;
  }

  assert.equal(typeof buildConnectionReport, 'function');
  assert.equal(buildConnectionReport([], { state: 'not_linked', last_worked_at: null, note: null }, NOW_ISO).browser.lane, 'cloud_browser');
  assert.equal(typeof ConnectRefusal, 'function');
});

// ---------------------------------------------------------------------------
// Join repairs: CF-5 real linker, CF-6 memory session token, CF-8 real tester.
// ---------------------------------------------------------------------------

function makeFakeCafClient(pairedBoxes: Record<string, Record<string, unknown>>) {
  const calls: Array<{ method: string; arg: string; payload?: unknown }> = [];
  let connectionRow: Record<string, unknown> | null = null;
  const client = {
    from(table: string) {
      calls.push({ method: 'from', arg: table });
      return {
        select: (_cols?: string) => ({
          eq: (col: string, val: unknown) => ({
            maybeSingle: async () => {
              if (table === 'paired_boxes') {
                const row = Object.values(pairedBoxes).find((item) => item.id === val);
                return { data: row ?? null, error: null };
              }
              if (table === 'caf_connections') {
                return {
                  data: connectionRow && connectionRow.company_id === val ? connectionRow : null,
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          }),
        }),
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ method: 'rpc', arg: fn, payload: args });
      if (fn === 'caf_account_is_free') return { data: true, error: null };
      if (fn === 'caf_store_link') {
        connectionRow = {
          company_id: args.p_company_id,
          state: 'linked',
          note: null,
          last_worked_at: null,
          linked_at: NOW_ISO,
          updated_at: NOW_ISO,
        };
        return { data: connectionRow, error: null };
      }
      return { data: null, error: null };
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

let connectBoxRequestCounter = 0;

function signedBoxRequest(
  companyId: string,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  values: { location_id: string; private_token: string; signin_token: string },
): Record<string, unknown> {
  const payload = {
    box_id: 'box_a',
    company_id: companyId,
    issued_at: NOW_ISO,
    request_key: `req_cf58_${++connectBoxRequestCounter}`,
    values,
  };
  const signature = cryptoSign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64url');
  return { ...payload, signature };
}

test('CF-6 framed calls fall back to the shared memory session token', () => {
  try {
    setConnectSessionTokenSource(null);
    setMemorySession({ token: TOKEN_A });
    const framed = connectRequestInit('GET');
    const headers = framed.headers as Record<string, string>;
    assert.equal(headers[SESSION_HEADER], TOKEN_A);
    assert.equal(headers['x-fs-frame'], '1');
    assert.equal(framed.credentials, 'omit');

    setConnectSessionTokenSource(() => TOKEN_A_MEMBER);
    assert.equal(
      (connectRequestInit('GET').headers as Record<string, string>)[SESSION_HEADER],
      TOKEN_A_MEMBER,
      'an explicit source wins',
    );

    setConnectSessionTokenSource(() => '');
    assert.equal(
      (connectRequestInit('GET').headers as Record<string, string>)[SESSION_HEADER],
      TOKEN_A,
      'an empty source falls back to the memory session',
    );

    setMemorySession(null);
    setConnectSessionTokenSource(null);
    const top = connectRequestInit('GET');
    assert.equal((top.headers as Record<string, string>)[SESSION_HEADER], undefined);
    assert.equal((top.headers as Record<string, string>)['x-fs-frame'], '0');
    assert.equal(top.credentials, 'same-origin');
  } finally {
    setConnectSessionTokenSource(null);
    setMemorySession(null);
  }
});

test('CF-5 link_caf threads the verified owner id and passes a signed box request on', async () => {
  const h = makeHarness();
  const box = {
    box_id: 'box_a',
    company_id: COMPANY_A,
    issued_at: NOW_ISO,
    request_key: 'req_cf5',
    values: { location_id: 'loc', private_token: 'priv', signin_token: 'sig' },
    signature: 'standin-signature',
  };
  let res = await h.handlers.post(
    makeRequest('POST', { token: TOKEN_A, body: { action: 'link_caf', owner_approved: true, request: box } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(h.linker.linkLog.at(-1), {
    companyId: COMPANY_A,
    ownerId: USER_A,
    input: { ownerApproved: true, request: box },
  });

  res = await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body: { action: 'link_caf' } }));
  assert.equal(res.status, 200);
  assert.deepEqual(h.linker.linkLog.at(-1), { companyId: COMPANY_A, ownerId: USER_A, input: undefined });

  const before = h.linker.linkCalls;
  for (const body of [
    { action: 'link_caf', company_id: COMPANY_B },
    { action: 'link_caf', owner_approved: 'yes' },
    { action: 'link_caf', extra: 1 },
  ]) {
    const refused = await h.handlers.post(makeRequest('POST', { token: TOKEN_A, body }));
    assert.equal(refused.status, 400);
  }
  assert.equal(h.linker.linkCalls, before, 'refused link bodies never reach the linker');
});

test('CF-5 the production linker links from a signed box request and leaves the sign-in window to its own route', async (t) => {
  // Convert & Flow names the account and the engine keeps it; caf-link.test.ts reads those two calls.
  t.mock.method(globalThis, 'fetch', async (url: unknown) =>
    Response.json(String(url).endsWith('/api/engine') ? { state: 'done' } : { location: { id: 'cf5-location' } }));
  for (const [name, value] of [['APP_ADDRESS', 'https://studio.example.test'], ['UFA_ENGINE_SECRET', 'engine-secret']]) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)));
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pairedBoxes: Record<string, Record<string, unknown>> = {
    box_a: {
      id: 'box_a',
      company_id: COMPANY_A,
      public_key: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      box_address: 'https://cc-a.example.test',
      paired_at: NOW_ISO,
      revoked_at: null,
    },
  };
  const starts: SignInWindowStartRequest[] = [];
  const starter = async (startRequest: SignInWindowStartRequest) => {
    starts.push(startRequest);
    return {
      async sendKey() {},
      async sendClick() {},
      async poll() {
        return { state: 'open' as const, done: false, closed: false, screenshot: null, message: null };
      },
      async takeToken() {
        return null;
      },
      async close() {},
    };
  };
  registerSignInWindowStarter(starter);
  try {
    const fake = makeFakeCafClient(pairedBoxes);
    const linker = createSupabaseCafLinker(fake.client, { now: () => NOW });
    const values = { location_id: 'cf5-location', private_token: 'cf5-private', signin_token: 'cf5-signin' };
    const request = signedBoxRequest(COMPANY_A, privateKey, values);

    await assert.rejects(
      () => linker.link(COMPANY_A, USER_A, { ownerApproved: false, request }),
      (error: unknown) =>
        error instanceof ConnectRefusal && error.status === 403 && /owner must say yes/.test(error.message),
    );
    assert.equal(
      fake.calls.filter((call) => call.method === 'rpc' && call.arg === 'caf_store_link').length,
      0,
      'no owner yes: nothing is stored',
    );

    const linked = await linker.link(COMPANY_A, USER_A, { ownerApproved: true, request });
    assert.equal(linked.state, 'linked');
    assert.equal(linked.last_worked_at, null);
    assert.equal(linked.note, null);
    const storeCall = fake.calls.find((call) => call.method === 'rpc' && call.arg === 'caf_store_link');
    assert.deepEqual(storeCall?.payload, {
      p_company_id: COMPANY_A,
      p_location_id: values.location_id,
      p_private_token: values.private_token,
      p_signin_token: values.signin_token,
    });
    assert.equal(JSON.stringify(linked).includes(values.private_token), false);

    const emptyFake = makeFakeCafClient(pairedBoxes);
    const windowLinker = createSupabaseCafLinker(emptyFake.client, { now: () => NOW });
    assert.equal((await windowLinker.link(COMPANY_A, USER_A)).state, 'not_linked');
    assert.equal((await linker.link(COMPANY_A, USER_A)).state, 'linked', 'the stored state of the link is the answer');
    assert.equal(starts.length, 0, 'linking never starts a sign-in window of its own');
  } finally {
    registerSignInWindowStarter(null);
  }
});

test('CF-8 the production tester reads the key from Vault and maps the engine proof', async () => {
  const store = new FakeRecordStore();
  store.seed(COMPANY_A, seededRecordsA());
  const vault = new FakeVault();
  vault.seed(COMPANY_A, keyNameForConnection(CONN_A2), FAKE_KEY);
  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const tester = createEngineConnectionTester(async (op, body) => {
    calls.push({ op, body: body as Record<string, unknown> });
    return { state: 'done', details: { passed: true, reason: null } };
  });
  const service = createConnectService({ records: store, vault, tester, cafLink: new FakeCafLinker(), now: () => NOW });
  const passed = await service.testModelConnection(COMPANY_A, CONN_A2);
  assert.equal(passed.passed, true);
  assert.equal(passed.reason, null);
  assert.equal(vault.readCalls, 1, 'the key is read from Vault through the test port');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'test_model');
  assert.equal(calls[0].body.company_id, COMPANY_A);
  assert.equal((calls[0].body.connection as Record<string, unknown>).connection_id, CONN_A2);
  assert.equal(calls[0].body.secret, FAKE_KEY);
  assert.equal(JSON.stringify(passed).includes(FAKE_KEY), false);
  const passedRecord = store.state(COMPANY_A).records.find((item) => item.connection_id === CONN_A2);
  assert.equal(passedRecord?.healthy, true);
  assert.equal(passedRecord?.last_passed_at, NOW_ISO);

  const saves = store.saves;
  const failing = createConnectService({
    records: store,
    vault,
    cafLink: new FakeCafLinker(),
    now: () => NOW,
    tester: createEngineConnectionTester(async () => ({
      state: 'done',
      proof: { passed: false, reason: `The provider refused the key ${FAKE_KEY}.` },
    })),
  });
  const failed = await failing.testModelConnection(COMPANY_A, CONN_A2);
  assert.equal(failed.passed, false);
  assert.equal(String(failed.reason).includes(FAKE_KEY), false);
  assert.ok(String(failed.reason).includes('[hidden]'));
  assert.equal(store.saves, saves, 'a failed test saves nothing');

  const empty = createEngineConnectionTester(async () => ({ state: 'done' }));
  const emptyService = createConnectService({ records: store, vault, tester: empty, cafLink: new FakeCafLinker(), now: () => NOW });
  const noProof = await emptyService.testModelConnection(COMPANY_A, CONN_A2);
  assert.equal(noProof.passed, false);
  assert.equal(noProof.reason, 'The engine gave no test result. Nothing was changed.');
});

test('CF-8 the production tester posts op test_model to the engine with its secret and surfaces a plain refusal', async () => {
  const target = record(CONN_A1, COMPANY_A);
  const saved = {
    fetch: globalThis.fetch,
    address: process.env.APP_ADDRESS,
    secret: process.env.UFA_ENGINE_SECRET,
  };
  const sent: Array<{ url: string; init: RequestInit }> = [];
  process.env.APP_ADDRESS = 'https://app.example.test';
  process.env.UFA_ENGINE_SECRET = 'standin-engine-secret';
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), init: init ?? {} });
      return Response.json({ passed: true, reason: null });
    }) as typeof fetch;
    assert.deepEqual(await createEngineConnectionTester().test(target, async () => FAKE_KEY), { ok: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://app.example.test/api/engine');
    assert.equal(sent[0].init.method, 'POST');
    assert.equal(new Headers(sent[0].init.headers).get('authorization'), 'Bearer standin-engine-secret');
    const body = JSON.parse(String(sent[0].init.body)) as Record<string, unknown>;
    assert.equal(body.op, 'test_model');
    assert.equal(body.company_id, COMPANY_A);
    assert.equal(body.secret, FAKE_KEY);
    assert.equal((body.connection as Record<string, unknown>).connection_id, CONN_A1);

    globalThis.fetch = (async () => Response.json({ error: 'no' }, { status: 401 })) as typeof fetch;
    await assert.rejects(() => createEngineConnectionTester().test(target, async () => FAKE_KEY));
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.address === undefined) delete process.env.APP_ADDRESS;
    else process.env.APP_ADDRESS = saved.address;
    if (saved.secret === undefined) delete process.env.UFA_ENGINE_SECRET;
    else process.env.UFA_ENGINE_SECRET = saved.secret;
  }
});

test('CF-8 production deps wire the model test through the engine', async () => {
  const calls: FakeCall[] = [];
  const adminTables: Record<string, Array<Record<string, unknown>>> = {
    companies: [{ company_id: COMPANY_A, app_on: true }],
  };
  const a2 = record(CONN_A2, COMPANY_A, { healthy: false, last_passed_at: null });
  const sessionTables: Record<string, Array<Record<string, unknown>>> = {
    model_connections: [{ ...a2 }],
  };
  const makeClient = ((url: string, key: string) => {
    const isAdmin = key === 'server-key-standin';
    return isAdmin
      ? makeFakeSupabase('admin', calls, adminTables, (fn) =>
          fn === 'app_connection_secret_read' ? { data: FAKE_KEY, error: null } : { data: null, error: null },
        )
      : makeFakeSupabase('session', calls, sessionTables);
  }) as unknown as NonNullable<Parameters<typeof createProductionConnectDeps>[1]>['makeClient'];
  const env: ConnectEnv = {
    url: 'https://db.example.test',
    adminKey: 'server-key-standin',
    publicKey: 'public-key-standin',
  };
  const engineCalls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const deps = createProductionConnectDeps(env, {
    makeClient,
    now: () => NOW,
    engine: async (op, body) => {
      engineCalls.push({ op, body: body as Record<string, unknown> });
      return { state: 'done', proof: { passed: true, reason: null } };
    },
  });
  const service = deps.serviceFor(COMPANY_A, TOKEN_A);
  const result = await service.testModelConnection(COMPANY_A, CONN_A2);
  assert.equal(result.passed, true);
  assert.equal(engineCalls.length, 1);
  assert.equal(engineCalls[0].op, 'test_model');
  assert.equal(engineCalls[0].body.company_id, COMPANY_A);
  assert.equal((engineCalls[0].body.connection as Record<string, unknown>).connection_id, CONN_A2);
  assert.equal((engineCalls[0].body.connection as Record<string, unknown>).model, 'example-model', 'read from the row');
  assert.equal(engineCalls[0].body.secret, FAKE_KEY);
  const readCalls = calls.filter((call) => call.method === 'rpc' && call.arg === 'app_connection_secret_read');
  assert.equal(readCalls.length, 1);
  assert.equal(readCalls[0].client, 'admin');
  assert.deepEqual(readCalls[0].payload, { p_company_id: COMPANY_A, p_name: keyNameForConnection(CONN_A2) });
  const saved = (sessionTables.model_connections ?? []).find((row) => row.connection_id === CONN_A2);
  assert.equal(saved?.healthy, true);
  assert.equal(saved?.last_passed_at, NOW_ISO);
  assert.equal(JSON.stringify(result).includes(FAKE_KEY), false);
});





