// F112 — the server-side Supabase adapters behind the Connections route.
//
// Server only: imported by apps/web/src/app/api/connect/route-factory.ts and
// never by ConnectionsWindow.tsx. Kept beside the window (this piece's owned
// folder) so the route folder holds no bare library import of its own (F65-A6),
// and lib/connect.ts stays browser-safe for the window.
//
// Session and wall rules follow Fable's fixes (F94F, F96F, F73F):
// - the server key is used only where the design allows it (the session
//   verifier, Vault and the Convert & Flow write functions);
// - ordinary table reads and writes go through the signed-in person's own
//   client (publishable key plus their access token), so the database row
//   rules apply to every query, and every row read back is checked again.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { SessionVerifier } from '../../lib/auth/issuer';
import { readSupabaseAdminEnv } from '../../lib/auth/supabase';
import { SupabaseAuthStore, SupabaseSessionVerifier } from '../../lib/auth/supabase-store';
import {
  CafLinkService,
  CafRefusal,
  CafSignInManager,
  SupabaseCafLinkStore,
  currentSignInWindowStarter,
  type CafLinkView,
  type SignInWindowStarter,
} from '../../lib/caf-link';
import { ID_PATTERN } from '../../lib/contract/common';
import {
  ConnectRefusal,
  createConnectService,
  isVaultKeyName,
  toContractTime,
  type ConnectRecordStore,
  type ConnectService,
  type ConnectionTester,
  type ConvertAndFlowLinkInput,
  type ConvertAndFlowLinker,
  type ConvertAndFlowReport,
  type ModelConnectionKind,
  type ModelConnectionRecord,
  type SecretVault,
} from '../../lib/connect';

export type ConnectDeps = {
  verifier: SessionVerifier;
  // Built per request from the verified access token so table queries run as
  // the signed-in person and the row rules apply.
  serviceFor: (companyId: string, accessToken: string) => ConnectService;
};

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

// F104 owns the Vault schema (0008_vault.sql). One company and one Vault name
// per call; a value is never put in an error message or a return of the record
// paths. The server key is the caller (F104's functions are service_role only).
// shortcut: model key put/remove/read need three Vault bridge functions
// (app_connection_secret_put(p_company_id, p_name, p_value),
// app_connection_secret_remove(p_company_id, p_name),
// app_connection_secret_read(p_company_id, p_name)) beside F104's Vault helpers;
// F104's 0008_vault.sql creates caf_* helpers only and F112 owns no migration.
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
export type SupabaseCafLinkerOptions = {
  starter?: SignInWindowStarter | null;
  signInUrl?: string | null;
  now?: () => number;
};

function reportFromCafView(view: CafLinkView): ConvertAndFlowReport {
  return { state: view.state, last_worked_at: view.last_worked_at, note: view.note };
}

function refusalFromCaf(error: CafRefusal): ConnectRefusal {
  if (error.status === 400) return new ConnectRefusal('bad_request', error.message, 400);
  return new ConnectRefusal('caf_link_unavailable', error.message, error.status);
}

export function createSupabaseCafLinker(
  client: SupabaseClient,
  options: SupabaseCafLinkerOptions = {},
): ConvertAndFlowLinker {
  const store = new SupabaseCafLinkStore(client);
  const service = new CafLinkService({ store, boxes: new SupabaseAuthStore(client), now: options.now });
  const signIn = new CafSignInManager({
    store,
    starter: options.starter === undefined ? currentSignInWindowStarter() : options.starter,
    signInUrl: options.signInUrl === undefined ? (process.env.CAF_SIGNIN_URL ?? null) : options.signInUrl,
    now: options.now,
  });
  return {
    async link(companyId, ownerId, input: ConvertAndFlowLinkInput = {}) {
      try {
        if (input.request !== undefined) {
          const view = await service.linkFromBox({
            companyId,
            actorId: ownerId,
            ownerApproved: input.ownerApproved === true,
            request: input.request,
          });
          return reportFromCafView(view);
        }
        await signIn.start(companyId, ownerId);
        return reportFromCafView(await service.status(companyId));
      } catch (error) {
        if (error instanceof ConnectRefusal) throw error;
        if (error instanceof CafRefusal) throw refusalFromCaf(error);
        throw new ConnectRefusal(
          'caf_link_unavailable',
          'Convert & Flow could not be linked right now. Nothing was changed.',
          503,
        );
      }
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

// F99's one tool-call test question runs in the engine host (F95's
// engine/api/command.py entry). The host command model.test_connection calls
// ModelConnections.test_connection(company_id, connection_id); the key is read
// from Vault through the test port and handed over for this one call only.
export const ENGINE_MODEL_TEST_ACTION = 'model.test_connection';
const ENGINE_COMMAND_PATH = '/api/command';

export type EngineHostCommand = {
  client_id: string;
  action: string;
  inputs?: Record<string, unknown>;
};

export type EngineHostCommandRunner = (command: EngineHostCommand) => Promise<unknown>;

// shortcut: the host command is expected at /api/command on the app's own
// address (or UFA_ENGINE_COMMAND_URL); use the dedicated setting when the Vercel
// Python function is mounted elsewhere.
function engineCommandEndpoint(): string | null {
  const explicit = (process.env.UFA_ENGINE_COMMAND_URL ?? '').trim();
  if (explicit.length > 0) return explicit;
  const configured = (
    process.env.APP_ADDRESS ??
    process.env.NEXT_PUBLIC_APP_URL ??
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '')
  ).trim();
  if (configured.length === 0) return null;
  try {
    const base = new URL(configured);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
    return `${base.origin}${base.pathname.replace(/\/+$/, '')}${ENGINE_COMMAND_PATH}`;
  } catch {
    return null;
  }
}

export function createEngineHostCommandRunner(
  options: { endpoint?: string | null; fetchImpl?: typeof fetch } = {},
): EngineHostCommandRunner {
  return async (command) => {
    const endpoint = options.endpoint ?? engineCommandEndpoint();
    if (!endpoint) throw new Error('The engine host command is not connected. Nothing was changed.');
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ company_id: command.client_id, command }),
    });
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (isRecord(data) && data.ok === false) {
      const error = data.error;
      throw new Error(
        typeof error === 'string' && error.length > 0
          ? error
          : 'The engine host command failed. Nothing was changed.',
      );
    }
    if (!response.ok) throw new Error('The engine host command failed. Nothing was changed.');
    if (data === null) throw new Error('The engine host command gave no answer. Nothing was changed.');
    return data;
  };
}

function proofFromEngineAnswer(answer: unknown): { passed: boolean; reason: string | null } | null {
  if (!isRecord(answer)) return null;
  if (answer.state === 'refused' || answer.state === 'failed') {
    const reason =
      typeof answer.message === 'string'
        ? answer.message
        : typeof answer.reason === 'string'
          ? answer.reason
          : null;
    return { passed: false, reason };
  }
  const candidates: unknown[] = [
    answer.proof,
    isRecord(answer.details) ? answer.details.proof : null,
    answer.details,
    answer,
  ];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate.passed === 'boolean') {
      return {
        passed: candidate.passed,
        reason: typeof candidate.reason === 'string' ? candidate.reason : null,
      };
    }
  }
  return null;
}

export function createEngineConnectionTester(
  runCommand: EngineHostCommandRunner = createEngineHostCommandRunner(),
): ConnectionTester {
  return {
    async test(connection, readSecret) {
      const secret = await readSecret();
      const answer = await runCommand({
        client_id: connection.company_id,
        action: ENGINE_MODEL_TEST_ACTION,
        inputs: {
          company_id: connection.company_id,
          connection_id: connection.connection_id,
          connection: {
            connection_id: connection.connection_id,
            company_id: connection.company_id,
            connection_name: connection.connection_name,
            kind: connection.kind,
            address: connection.address,
            key_name: connection.key_name,
          },
          secret,
        },
      });
      const proof = proofFromEngineAnswer(answer);
      if (!proof) {
        return { ok: false, reason: 'The engine gave no test result. Nothing was changed.' };
      }
      if (proof.passed) return { ok: true };
      return { ok: false, reason: proof.reason ?? '' };
    },
  };
}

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
  engineCommand?: EngineHostCommandRunner;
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
  const tester = factories.tester ?? createEngineConnectionTester(factories.engineCommand);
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
