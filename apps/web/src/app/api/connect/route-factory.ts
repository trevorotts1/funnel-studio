// F112 — the Connections route (GET/POST /api/connect).
//
// GET returns the contract's connection-report for the signed-in company.
// POST changes connections: add_model, choose_model, test_model, link_caf and
// unlink_caf. Every action is owner-only (F112-A3); every read and write takes
// the company from the verified session, never from the body; and a pasted key
// is read from the request once, handed straight to the Vault and never put
// on a record, in an answer or in a log (F112-A2).
//
// The Vault, the model host (F99) and the Convert & Flow link flow (F104) sit
// behind the service ports in lib/connect.ts. Their Supabase adapters are the
// production seam; tests use stand-ins and never reach a live service.
//
// Session and wall rules follow Fable's fixes (F94F, F96F, F73F):
// - the session is checked first, from the framed header or, on a top page
//   only, the first-party cookie (x-fs-frame: 1 never reads a cookie);
// - the server key is used only where the design allows it (the session
//   verifier, Vault and the Convert & Flow write functions);
// - ordinary table reads and writes go through the signed-in person's own
//   client (publishable key plus their access token), so the database row
//   rules apply to every query, and every row read back is checked again.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../../lib/contract/common';
import { validateSession, type StoreSession } from '../../../lib/store';
import {
  ConnectRefusal,
  createConnectService,
  isVaultKeyName,
  parseAddModelConnection,
  toContractTime,
  type ConnectRecordStore,
  type ConnectService,
  type ConnectionReport,
  type ConnectionTester,
  type ConvertAndFlowLinker,
  type ConvertAndFlowReport,
  type ModelConnectionKind,
  type ModelConnectionRecord,
  type SecretVault,
} from '../../../lib/connect';

export type ConnectDeps = {
  verifier: SessionVerifier;
  // Built per request from the verified access token so table queries run as
  // the signed-in person and the row rules apply.
  serviceFor: (companyId: string, accessToken: string) => ConnectService;
};

export type ConnectHandlers = {
  get: (request: Request) => Promise<Response>;
  post: (request: Request) => Promise<Response>;
};

// ---------------------------------------------------------------------------
// Production adapters (F104 owns the Vault and Convert & Flow tables; F99 owns
// the model host; these read and write only their contracts).
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readTimeOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('a stored time is not valid');
  return toContractTime(value);
}

const STORED_ADDRESS_PATTERN = /^https?:\/\/[^\s@]+$/;

function mapModelConnectionRow(raw: unknown, companyId: string): ModelConnectionRecord {
  if (!isRecord(raw)) throw new Error('a stored connection is not an object');
  if (raw.company_id !== companyId) throw new Error('a stored connection belongs to another company');
  const connectionId = raw.connection_id;
  const connectionName = raw.connection_name;
  const kind = raw.kind;
  const address = raw.address;
  const keyName = raw.key_name;
  if (typeof connectionId !== 'string' || !ID_PATTERN.test(connectionId)) {
    throw new Error('a stored connection id is not valid');
  }
  if (
    typeof connectionName !== 'string' ||
    connectionName.length < 1 ||
    connectionName.length > 120 ||
    /[\r\n]/.test(connectionName)
  ) {
    throw new Error('a stored connection name is not valid');
  }
  if (kind !== '9router_style' && kind !== 'provider_style') {
    throw new Error('a stored connection kind is not valid');
  }
  if (typeof address !== 'string' || address.length > 500 || !STORED_ADDRESS_PATTERN.test(address)) {
    throw new Error('a stored connection address is not valid');
  }
  if (typeof keyName !== 'string' || !isVaultKeyName(keyName)) {
    throw new Error('a stored connection key name is not valid');
  }
  if (typeof raw.chosen !== 'boolean' || typeof raw.healthy !== 'boolean') {
    throw new Error('a stored connection mark is not valid');
  }
  return {
    connection_id: connectionId,
    company_id: companyId,
    connection_name: connectionName,
    kind: kind as ModelConnectionKind,
    address,
    key_name: keyName,
    chosen: raw.chosen,
    healthy: raw.healthy,
    last_passed_at: readTimeOrNull(raw.last_passed_at),
  };
}

const EMPTY_CAF_STATE: ConvertAndFlowReport = { state: 'not_linked', last_worked_at: null, note: null };

function mapConvertAndFlowRow(raw: unknown, companyId: string): ConvertAndFlowReport {
  if (!isRecord(raw)) throw new Error('a stored Convert & Flow state is not an object');
  if (raw.company_id !== companyId) throw new Error('a stored Convert & Flow state belongs to another company');
  const state = raw.state;
  if (state !== 'linked' && state !== 'not_linked' && state !== 'needs_attention') {
    throw new Error('a stored Convert & Flow state is not valid');
  }
  const note = raw.note;
  if (
    note !== null &&
    note !== undefined &&
    (typeof note !== 'string' || note.length > 300 || /[\r\n]/.test(note))
  ) {
    throw new Error('a stored Convert & Flow note is not valid');
  }
  return {
    state,
    last_worked_at: readTimeOrNull(raw.last_worked_at),
    note: typeof note === 'string' ? note : null,
  };
}

// Model connections are ordinary company data: read and written with the
// signed-in person's own client so the row rules hold.
// shortcut: the model_connections table is named by Design 10 but no folded
// migration creates it (F112 owns no migration); its columns are the record
// fields above. Add it with company_id, row rules and an owner-or-member write
// rule in the migration that folds F104/F95, or wire F99's host store to it.
export function createSupabaseConnectRecordStore(
  sessionClient: SupabaseClient,
  adminClient: SupabaseClient,
): ConnectRecordStore {
  return {
    async loadModelConnections(companyId) {
      const { data, error } = await sessionClient
        .from('model_connections')
        .select('connection_id, company_id, connection_name, kind, address, key_name, chosen, healthy, last_passed_at')
        .eq('company_id', companyId)
        .order('connection_id', { ascending: true });
      if (error) throw new Error('model connections could not be read');
      return (Array.isArray(data) ? data : []).map((row) => mapModelConnectionRow(row, companyId));
    },

    async saveModelConnections(companyId, records) {
      if (records.length === 0) return;
      for (const record of records) {
        if (record.company_id !== companyId) {
          throw new Error('a connection record belongs to another company');
        }
      }
      const rows = records.map((record) => ({
        connection_id: record.connection_id,
        company_id: companyId,
        connection_name: record.connection_name,
        kind: record.kind,
        address: record.address,
        key_name: record.key_name,
        chosen: record.chosen,
        healthy: record.healthy,
        last_passed_at: record.last_passed_at,
      }));
      const { error } = await sessionClient
        .from('model_connections')
        .upsert(rows, { onConflict: 'company_id,connection_id' });
      if (error) throw new Error('model connections could not be saved');
    },

    async loadConvertAndFlow(companyId) {
      // caf_connections is readable by the signed-in session (F104's row rule).
      const { data, error } = await sessionClient
        .from('caf_connections')
        .select('company_id, state, last_worked_at, note')
        .eq('company_id', companyId)
        .maybeSingle();
      if (error) throw new Error('Convert & Flow link could not be read');
      if (!data) return { ...EMPTY_CAF_STATE };
      return mapConvertAndFlowRow(data, companyId);
    },

    async saveConvertAndFlow(companyId, state) {
      // F104's table is written by the server key only ("only service_role may write").
      const { error } = await adminClient
        .from('caf_connections')
        .upsert(
          { company_id: companyId, state: state.state, last_worked_at: state.last_worked_at, note: state.note },
          { onConflict: 'company_id' },
        );
      if (error) throw new Error('Convert & Flow link could not be saved');
    },
  };
}

// F104 owns the Vault schema (0004_vault.sql). One company and one Vault name
// per call; a value is never put in an error message or a return of the record
// paths. The server key is the caller (F104's functions are service_role only).
// shortcut: model key put/remove/read need three Vault bridge functions
// (app_connection_secret_put(p_company_id, p_name, p_value),
// app_connection_secret_remove(p_company_id, p_name),
// app_connection_secret_read(p_company_id, p_name)) beside F104's Vault helpers;
// F104's 0004_vault.sql creates caf_* helpers only and F112 owns no migration.
export function createSupabaseSecretVault(client: SupabaseClient): SecretVault {
  return {
    async put(companyId, keyName, value) {
      const { error } = await client.rpc('app_connection_secret_put', {
        p_company_id: companyId,
        p_name: keyName,
        p_value: value,
      });
      if (error) throw new Error('the key could not be stored');
    },

    async remove(companyId, keyName) {
      const { error } = await client.rpc('app_connection_secret_remove', {
        p_company_id: companyId,
        p_name: keyName,
      });
      if (error) throw new Error('the stored key could not be removed');
    },

    async read(companyId, keyName) {
      const { data, error } = await client.rpc('app_connection_secret_read', {
        p_company_id: companyId,
        p_name: keyName,
      });
      if (error) throw new Error('the stored key could not be read');
      return typeof data === 'string' && data.length > 0 ? data : null;
    },
  };
}

// F104 owns the Convert & Flow link flow (bring from the box, or sign in once
// in the window) and destroys the stored values on unlink (caf_unlink).
// shortcut: until F104's link flow is folded into the build branch, Link
// answers a plain refusal and changes nothing; wire F104's link service here.
export function createSupabaseCafLinker(client: SupabaseClient): ConvertAndFlowLinker {
  return {
    async link(_companyId) {
      throw new ConnectRefusal('caf_link_unavailable', 'Linking Convert & Flow is not available right now.', 503);
    },

    async unlink(companyId) {
      const { data, error } = await client.rpc('caf_unlink', { p_company_id: companyId });
      if (error) {
        throw new ConnectRefusal('connect_unavailable', 'Convert & Flow could not be unlinked right now.', 503);
      }
      const row = Array.isArray(data) ? data[0] : data;
      try {
        return row === null || row === undefined
          ? { state: 'not_linked', last_worked_at: null, note: null }
          : mapConvertAndFlowRow(row, companyId);
      } catch {
        throw new ConnectRefusal('connect_unavailable', 'Convert & Flow could not be unlinked right now.', 503);
      }
    },
  };
}

// shortcut: F99's engine host runs the one tool-call test question; until that
// bridge is wired at fold-in, the test fails honestly in words and changes
// nothing (F112-A4).
export const unavailableConnectionTester: ConnectionTester = {
  async test() {
    return {
      ok: false,
      reason: 'Testing a model connection is not connected yet. Nothing was changed.',
    };
  },
};

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

export type ConnectClientFactory = typeof createClient;

export type ConnectEnv = { url: string; adminKey: string; publicKey: string };

export function readConnectEnv(): ConnectEnv | null {
  const admin = readSupabaseAdminEnv();
  const publicKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!admin || !publicKey) return null;
  return { url: admin.url, adminKey: admin.key, publicKey };
}

// The signed-in person's own client for ordinary data: the publishable key
// plus their access token (F96 fix 3 / F73 fix 1). Same construction as
// lib/auth/supabase.ts's session client; kept here until that helper is folded in.
export function createConnectSessionClient(
  env: ConnectEnv,
  accessToken: string,
  makeClient: ConnectClientFactory = createClient,
): SupabaseClient {
  return makeClient(env.url, env.publicKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export type ConnectDepsFactories = {
  makeClient?: ConnectClientFactory;
  tester?: ConnectionTester;
  cafLinkFactory?: (admin: SupabaseClient) => ConvertAndFlowLinker;
  now?: () => number;
};

export function createProductionConnectDeps(
  env: ConnectEnv,
  factories: ConnectDepsFactories = {},
): ConnectDeps {
  const makeClient = factories.makeClient ?? createClient;
  const admin = makeClient(env.url, env.adminKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const cafLinkFactory = factories.cafLinkFactory ?? createSupabaseCafLinker;
  const tester = factories.tester ?? unavailableConnectionTester;
  return {
    verifier: new SupabaseSessionVerifier(admin),
    serviceFor: (_companyId, accessToken) => {
      const sessionClient = createConnectSessionClient(env, accessToken, makeClient);
      return createConnectService({
        records: createSupabaseConnectRecordStore(sessionClient, admin),
        vault: createSupabaseSecretVault(admin),
        tester,
        cafLink: cafLinkFactory(admin),
        now: factories.now,
      });
    },
  };
}

export function getConnectDeps(): ConnectDeps | null {
  const env = readConnectEnv();
  if (!env) return null;
  return createProductionConnectDeps(env);
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function safeFieldName(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
  return cleaned.length > 0 ? cleaned : 'field';
}

function refusalResponse(error: unknown): Response {
  if (error instanceof ConnectRefusal) {
    return jsonResponse({ ok: false, refusal: error.code, message: error.message }, error.status);
  }
  return jsonResponse(
    { ok: false, refusal: 'connect_unavailable', message: 'Connections are not available right now.' },
    500,
  );
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

type Authorised =
  | { ok: true; session: StoreSession; service: ConnectService }
  | { ok: false; response: Response };

async function authorise(request: Request, getDeps: () => ConnectDeps | null): Promise<Authorised> {
  const frame = request.headers.get('x-fs-frame') === '1';
  const headerToken = readSessionHeader(request);
  const cookieToken = frame || headerToken ? null : readSessionCookieToken(request);
  if (!headerToken && !cookieToken) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401),
    };
  }
  const deps = getDeps();
  if (!deps) {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, refusal: 'connect_unavailable', message: 'Connections are not available right now.' },
        503,
      ),
    };
  }
  const verified = await requireSession(request, deps.verifier, { allowCookie: !frame });
  if (!verified.ok) return { ok: false, response: verified.response };
  try {
    const session = validateSession({
      userId: verified.claims.owner_id,
      companyId: verified.claims.company_id,
      role: verified.claims.role,
    });
    return { ok: true, session, service: deps.serviceFor(session.companyId, verified.token) };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

type ReadId =
  | { ok: true; id: string }
  | { ok: false; response: Response };

function readConnectionId(body: Record<string, unknown>): ReadId {
  let value: unknown;
  for (const key of Object.keys(body)) {
    if (key === 'action') continue;
    if (key === 'company_id') {
      return { ok: false, response: badRequest('The company comes from the signed-in session.') };
    }
    if (key !== 'connection_id') {
      return { ok: false, response: badRequest(`Unknown field ${safeFieldName(key)}.`) };
    }
    value = body[key];
  }
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    return { ok: false, response: badRequest('connection_id is not valid.') };
  }
  return { ok: true, id: value };
}

function onlyActionKey(body: Record<string, unknown>): Response | null {
  for (const key of Object.keys(body)) {
    if (key === 'action') continue;
    if (key === 'company_id') return badRequest('The company comes from the signed-in session.');
    return badRequest(`Unknown field ${safeFieldName(key)}.`);
  }
  return null;
}

export function makeConnectHandlers(getDeps: () => ConnectDeps | null): ConnectHandlers {
  async function get(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const report: ConnectionReport = await auth.service.report(auth.session.companyId);
      return jsonResponse({ ok: true, report });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function post(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    if (auth.session.role !== 'owner') {
      return jsonResponse(
        { ok: false, refusal: 'owner_only', message: 'Only the owner can change connections.' },
        403,
      );
    }
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const action = body.action;
    if (typeof action !== 'string' || action.length === 0) return badRequest('Send an action.');

    try {
      switch (action) {
        case 'add_model': {
          const fields: Record<string, unknown> = {};
          for (const key of Object.keys(body)) {
            if (key !== 'action') fields[key] = body[key];
          }
          const parsed = parseAddModelConnection(fields);
          if (!parsed.ok) return badRequest(parsed.message);
          const result = await auth.service.addModelConnection(auth.session.companyId, parsed.value);
          return jsonResponse({ ok: true, connection_id: result.connection_id, report: result.report }, 201);
        }

        case 'choose_model': {
          const checked = readConnectionId(body);
          if (!checked.ok) return checked.response;
          const report = await auth.service.chooseModelConnection(auth.session.companyId, checked.id);
          return jsonResponse({ ok: true, report });
        }

        case 'test_model': {
          const checked = readConnectionId(body);
          if (!checked.ok) return checked.response;
          const result = await auth.service.testModelConnection(auth.session.companyId, checked.id);
          return jsonResponse({ ok: true, passed: result.passed, reason: result.reason, report: result.report });
        }

        case 'link_caf': {
          const extra = onlyActionKey(body);
          if (extra) return extra;
          const report = await auth.service.linkConvertAndFlow(auth.session.companyId);
          return jsonResponse({ ok: true, report });
        }

        case 'unlink_caf': {
          const extra = onlyActionKey(body);
          if (extra) return extra;
          const report = await auth.service.unlinkConvertAndFlow(auth.session.companyId);
          return jsonResponse({ ok: true, report });
        }

        default:
          return badRequest('Unknown action.');
      }
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return { get, post };
}
