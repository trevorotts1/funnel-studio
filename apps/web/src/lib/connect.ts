// F112 — Connections: your model, your Convert & Flow, the browser (S-CON).
//
// The rules, the service and the client calls behind the Connections window
// and its route (apps/web/src/app/api/connect/):
//
// - The report is F64's frozen connection-report shape (docs/CONTRACT.md
//   section 6): every model connection by name, kind, health, last pass and
//   chosen mark, the Convert & Flow state, and the fixed cloud browser lane.
// - A model connection record carries the NAME of its key in Vault, never the
//   key value (F99's connection record rule). A key pasted into the window is
//   sent once in the request body, handed straight to SecretVault, and never
//   stored on a record, returned in an answer, logged or put in a URL.
// - The company is always the one from the signed-in session (F94/F96), never
//   from a request body, and every record read back is checked against it.

import type { z } from 'zod';
import { apiFetch, getMemorySession } from './auth/client';
import { SESSION_HEADER } from './auth/session-constants';
import { ID_PATTERN } from './contract/common';
import {
  CONNECTION_TOOLS,
  connectionReportSchema,
  convertAndFlowReportSchema,
  modelConnectionReportSchema,
} from './contract/cloud';

export type ModelConnectionReport = z.infer<typeof modelConnectionReportSchema>;
export type ConvertAndFlowReport = z.infer<typeof convertAndFlowReportSchema>;
export type ConnectionReport = z.infer<typeof connectionReportSchema>;
export type ModelConnectionKind = ModelConnectionReport['kind'];

// ---------------------------------------------------------------------------
// Words and fixed values
// ---------------------------------------------------------------------------

export const CONNECT_ROUTE = '/api/connect';
export const MODEL_CONNECTION_KINDS: readonly ModelConnectionKind[] = ['9router_style', 'provider_style'];
export const CONNECTIONS_WINDOW_FOCUS = ['model', 'convert_and_flow', 'browser'] as const;
export type ConnectFocus = (typeof CONNECTIONS_WINDOW_FOCUS)[number];

export const CONNECTIONS_WINDOW_TITLE = 'Connections';
export const MODEL_KIND_LABELS: Record<ModelConnectionKind, string> = {
  '9router_style': '9Router style',
  provider_style: 'Provider style',
};
export const HEALTHY_LABEL = 'Healthy';
export const UNHEALTHY_LABEL = 'Not healthy';
export const CHOSEN_LABEL = 'In use';
export const CAF_STATE_LABELS: Record<ConvertAndFlowReport['state'], string> = {
  linked: 'Linked',
  not_linked: 'Not linked',
  needs_attention: 'Needs attention',
};
export const CLOUD_BROWSER_LABEL = 'Cloud browser';
// F104's own plain lines: the same words the jobs wait with.
export const CAF_NOT_LINKED_HINT = 'Convert & Flow is not linked yet. Link it in Connections.';
export const CAF_NEEDS_ATTENTION_HINT = 'needs you to sign in again';
// The plain question before a model connection and its key are deleted.
export function removeQuestion(connection: { connection_name: string; chosen: boolean }): string {
  return `Remove ${connection.connection_name}? Its key is deleted from this app and cannot be brought back; you can add it again.${
    connection.chosen ? ' It is the one in use: the agent and page building wait until you choose another.' : ''
  }`;
}

export const UNLINK_WARNING =
  'Unlinking removes the stored Convert & Flow sign-in from this app and stops browser jobs. To end access at Convert & Flow too, change the password there.';
export const KEY_VAULT_NOTE = 'The key is sent once, stored in Vault, and never shown again.';
export const EMPTY_MODEL_CONNECTIONS = 'No model connections yet.';
export const NEVER_LABEL = 'Never';
export const PASSED_TEST_LINE = 'Test passed.';
export const FAILED_TEST_FALLBACK = 'The connection test failed. Nothing was changed.';

// The tools the Connections window shows (docs/CONTRACT.md section 6): Your
// model, Convert & Flow and Browser, in that order.
export const CONNECTIONS_WINDOW_TOOLS = CONNECTION_TOOLS.filter((tool) =>
  (tool.shown_on as readonly string[]).includes('connections_window'),
);

export function connectionsWindowTools(): Array<{
  tool_id: string;
  tool_name: string;
  kind: ConnectFocus;
  description: string;
}> {
  const order: readonly ConnectFocus[] = ['model', 'convert_and_flow', 'browser'];
  const out: Array<{ tool_id: string; tool_name: string; kind: ConnectFocus; description: string }> = [];
  for (const kind of order) {
    const tool = CONNECTIONS_WINDOW_TOOLS.find((item) => item.kind === kind);
    if (tool) {
      out.push({ tool_id: tool.tool_id, tool_name: tool.tool_name, kind, description: tool.description });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export function toContractTime(value: number | string): string {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('a time could not be read');
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// A contract UTC time in the time zone of the owner's own browser: Dec 22, 2026, 9:20 AM EST.
export function formatContractTime(value: string | null, timeZone?: string): string {
  if (value === null) return NEVER_LABEL;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  return at.toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone,
  });
}

export function modelKindLabel(kind: ModelConnectionKind): string {
  return MODEL_KIND_LABELS[kind] ?? kind;
}

export function healthLabel(healthy: boolean): string {
  return healthy ? HEALTHY_LABEL : UNHEALTHY_LABEL;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function plainReason(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? oneLine(value) : '';
  if (text.length === 0) return fallback;
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

function redactSecret(value: string, secret: string | null): string {
  if (secret === null || secret.length === 0) return value;
  return value.split(secret).join('[hidden]');
}

function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(values);
  return Array.from(values, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function newConnectionId(): string {
  return `conn_${randomHex(6)}`;
}

// The Vault name of one connection's key (F99's key_name rule): a fixed prefix
// and the connection id, never the key value.
export function keyNameForConnection(connectionId: string): string {
  const upper = connectionId.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return `MODEL_KEY_${upper}`.slice(0, 80);
}

export function isVaultKeyName(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{1,79}$/.test(value);
}

const ADDRESS_PATTERN = /^https?:\/\/[^\s@]+$/;
const ADD_MODEL_FIELDS = ['connection_name', 'kind', 'address', 'model', 'key'] as const;

export type AddModelConnectionInput = {
  connection_name: string;
  kind: ModelConnectionKind;
  address: string;
  model: string;
  key: string;
};

export type ParsedAddModelConnection =
  | { ok: true; value: AddModelConnectionInput }
  | { ok: false; refusal: 'bad_request'; message: string };

function safeFieldName(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
  return cleaned.length > 0 ? cleaned : 'field';
}

// Checks everything the browser sends to add a model connection. A refusal
// never repeats the key value or any other value back.
export function parseAddModelConnection(raw: unknown): ParsedAddModelConnection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, refusal: 'bad_request', message: 'Send a JSON object.' };
  }
  const fields = raw as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key === 'company_id') {
      return { ok: false, refusal: 'bad_request', message: 'The company comes from the signed-in session.' };
    }
    if (!(ADD_MODEL_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, refusal: 'bad_request', message: `Unknown field ${safeFieldName(key)}.` };
    }
  }
  const connectionName = typeof fields.connection_name === 'string' ? fields.connection_name.trim() : '';
  if (connectionName.length < 1 || connectionName.length > 120 || /[\r\n]/.test(connectionName)) {
    return {
      ok: false,
      refusal: 'bad_request',
      message: 'The connection name needs 1 to 120 characters on one line.',
    };
  }
  const kind = fields.kind;
  if (kind !== '9router_style' && kind !== 'provider_style') {
    return { ok: false, refusal: 'bad_request', message: 'kind must be 9router_style or provider_style.' };
  }
  const address = typeof fields.address === 'string' ? fields.address.trim() : '';
  if (address.length < 1 || address.length > 500 || !ADDRESS_PATTERN.test(address)) {
    return {
      ok: false,
      refusal: 'bad_request',
      message: 'The address must be an http or https address with no spaces or sign-in.',
    };
  }
  const model = typeof fields.model === 'string' ? fields.model.trim() : '';
  if (model.length < 1 || model.length > 200 || /[\r\n]/.test(model)) {
    return { ok: false, refusal: 'bad_request', message: 'The model needs 1 to 200 characters on one line.' };
  }
  if (typeof fields.key !== 'string') {
    return { ok: false, refusal: 'bad_request', message: 'A key is needed.' };
  }
  const key = fields.key.trim();
  if (key.length < 1) return { ok: false, refusal: 'bad_request', message: 'A key is needed.' };
  if (key.length > 8192) return { ok: false, refusal: 'bad_request', message: 'The key is too long.' };
  if (/[\r\n]/.test(key)) {
    return { ok: false, refusal: 'bad_request', message: 'The key must be a single line.' };
  }
  return { ok: true, value: { connection_name: connectionName, kind, address, model, key } };
}

// ---------------------------------------------------------------------------
// Records, report and refusals
// ---------------------------------------------------------------------------

// One company's model connection as stored: its key lives in Vault under
// key_name and never in this record (F99's connection record fields plus the
// report's health and chosen marks).
export type ModelConnectionRecord = {
  connection_id: string;
  company_id: string;
  connection_name: string;
  kind: ModelConnectionKind;
  address: string;
  // null only on a connection added before the model was asked for
  model: string | null;
  key_name: string;
  chosen: boolean;
  healthy: boolean;
  last_passed_at: string | null;
};

export type ConnectRefusalCode =
  | 'bad_request'
  | 'connection_not_found'
  | 'caf_link_unavailable'
  | 'connect_unavailable';

export class ConnectRefusal extends Error {
  readonly code: ConnectRefusalCode;
  readonly status: number;

  constructor(code: ConnectRefusalCode, message: string, status: number) {
    super(message);
    this.name = 'ConnectRefusal';
    this.code = code;
    this.status = status;
  }
}

// The contract's connection-report shape, strictly projected from stored
// records and the Convert & Flow state. No key, key name or address leaks in.
export function buildConnectionReport(
  records: readonly ModelConnectionRecord[],
  convertAndFlow: ConvertAndFlowReport,
  checkedAt: string,
): ConnectionReport {
  return connectionReportSchema.parse({
    checked_at: checkedAt,
    model_connections: records.map((record) => ({
      connection_id: record.connection_id,
      connection_name: record.connection_name,
      kind: record.kind,
      healthy: record.healthy,
      chosen: record.chosen,
      last_passed_at: record.last_passed_at,
    })),
    convert_and_flow: {
      state: convertAndFlow.state,
      last_worked_at: convertAndFlow.last_worked_at,
      note: convertAndFlow.note,
    },
    browser: { lane: 'cloud_browser' },
  });
}

// ---------------------------------------------------------------------------
// The service and its ports
// ---------------------------------------------------------------------------

export type SecretVault = {
  put(companyId: string, keyName: string, value: string): Promise<void>;
  remove(companyId: string, keyName: string): Promise<void>;
  read(companyId: string, keyName: string): Promise<string | null>;
};

export type ConnectRecordStore = {
  loadModelConnections(companyId: string): Promise<ModelConnectionRecord[]>;
  saveModelConnections(companyId: string, records: ModelConnectionRecord[]): Promise<void>;
  removeModelConnection(companyId: string, connectionId: string): Promise<void>;
  loadConvertAndFlow(companyId: string): Promise<ConvertAndFlowReport>;
  saveConvertAndFlow(companyId: string, state: ConvertAndFlowReport): Promise<void>;
};

// note: what a model that answers is still not proven to do (engine/host/page_models.py).
export type ConnectionTestOutcome = { ok: true; note?: string | null } | { ok: false; reason: string };

// F99's test question (one tool call) goes behind this port. The key is read
// through readSecret at test time only, and is never kept by the service.
export type ConnectionTester = {
  test(
    connection: Readonly<ModelConnectionRecord>,
    readSecret: () => Promise<string | null>,
  ): Promise<ConnectionTestOutcome>;
};

// F104 owns the Convert & Flow link flow (bring from the box, or sign in once
// in the window), destroys its stored values on unlink and returns the new state.
export type ConvertAndFlowLinkInput = {
  ownerApproved?: boolean;
  request?: unknown;
};

export type ConvertAndFlowLinker = {
  link(companyId: string, ownerId: string, input?: ConvertAndFlowLinkInput): Promise<ConvertAndFlowReport>;
  unlink(companyId: string): Promise<ConvertAndFlowReport>;
};

export type ConnectServiceOptions = {
  records: ConnectRecordStore;
  vault: SecretVault;
  tester: ConnectionTester;
  cafLink: ConvertAndFlowLinker;
  now?: () => number;
  newId?: () => string;
};

export type AddModelConnectionResult = {
  connection_id: string;
  report: ConnectionReport;
};

export type ModelTestResult = {
  passed: boolean;
  reason: string | null;
  report: ConnectionReport;
};

export type ConnectService = {
  report(companyId: string): Promise<ConnectionReport>;
  addModelConnection(companyId: string, input: AddModelConnectionInput): Promise<AddModelConnectionResult>;
  chooseModelConnection(companyId: string, connectionId: string): Promise<ConnectionReport>;
  testModelConnection(companyId: string, connectionId: string): Promise<ModelTestResult>;
  removeModelConnection(companyId: string, connectionId: string): Promise<ConnectionReport>;
  linkConvertAndFlow(companyId: string, ownerId: string, input?: ConvertAndFlowLinkInput): Promise<ConnectionReport>;
  unlinkConvertAndFlow(companyId: string): Promise<ConnectionReport>;
};

function connectionIdOrRefuse(connectionId: unknown): string {
  if (typeof connectionId !== 'string' || !ID_PATTERN.test(connectionId)) {
    throw new ConnectRefusal('bad_request', 'connection_id is not valid.', 400);
  }
  return connectionId;
}

function convertAndFlowOrRefuse(state: ConvertAndFlowReport): ConvertAndFlowReport {
  const parsed = convertAndFlowReportSchema.safeParse({
    state: state?.state,
    last_worked_at: state?.last_worked_at,
    note: state?.note,
  });
  if (!parsed.success) {
    throw new ConnectRefusal('connect_unavailable', 'Convert & Flow state is not valid right now.', 500);
  }
  return parsed.data;
}

function uniqueConnectionId(loaded: readonly ModelConnectionRecord[], makeId: () => string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = makeId();
    if (ID_PATTERN.test(id) && !loaded.some((record) => record.connection_id === id)) return id;
  }
  throw new ConnectRefusal('connect_unavailable', 'A connection could not be added right now.', 500);
}

export function createConnectService(options: ConnectServiceOptions): ConnectService {
  const { records, vault, tester, cafLink } = options;
  const clock = options.now ?? (() => Date.now());
  const makeId = options.newId ?? newConnectionId;

  async function loadRecords(companyId: string): Promise<ModelConnectionRecord[]> {
    const loaded = await records.loadModelConnections(companyId);
    if (!Array.isArray(loaded)) {
      throw new ConnectRefusal('connect_unavailable', 'Connections are not available right now.', 500);
    }
    for (const record of loaded) {
      if (!record || record.company_id !== companyId) {
        throw new ConnectRefusal('connect_unavailable', 'Connections are not available right now.', 500);
      }
    }
    return loaded;
  }

  async function loadCaf(companyId: string): Promise<ConvertAndFlowReport> {
    return convertAndFlowOrRefuse(await records.loadConvertAndFlow(companyId));
  }

  function reportAt(loaded: readonly ModelConnectionRecord[], caf: ConvertAndFlowReport): ConnectionReport {
    return buildConnectionReport(loaded, caf, toContractTime(clock()));
  }

  return {
    async report(companyId) {
      const loaded = await loadRecords(companyId);
      const caf = await loadCaf(companyId);
      return reportAt(loaded, caf);
    },

    async addModelConnection(companyId, input) {
      const parsed = parseAddModelConnection(input);
      if (!parsed.ok) throw new ConnectRefusal('bad_request', parsed.message, 400);
      const value = parsed.value;
      const loaded = await loadRecords(companyId);
      const connectionId = uniqueConnectionId(loaded, makeId);
      const keyName = keyNameForConnection(connectionId);
      const record: ModelConnectionRecord = {
        connection_id: connectionId,
        company_id: companyId,
        connection_name: value.connection_name,
        kind: value.kind,
        address: value.address,
        model: value.model,
        key_name: keyName,
        chosen: false,
        healthy: false,
        last_passed_at: null,
      };
      await vault.put(companyId, keyName, value.key);
      const next = [...loaded, record];
      try {
        await records.saveModelConnections(companyId, next);
      } catch (error) {
        // The record was not saved, so its key must not stay behind in Vault.
        try {
          await vault.remove(companyId, keyName);
        } catch {
          // The save failure is the one reported; the key is never returned.
        }
        throw error;
      }
      const caf = await loadCaf(companyId);
      return { connection_id: connectionId, report: reportAt(next, caf) };
    },

    async chooseModelConnection(companyId, connectionId) {
      const id = connectionIdOrRefuse(connectionId);
      const loaded = await loadRecords(companyId);
      if (!loaded.some((record) => record.connection_id === id)) {
        throw new ConnectRefusal('connection_not_found', 'That connection is not in this company.', 404);
      }
      // At most one chosen connection: the chosen one moves, nothing else.
      const next = loaded.map((record) => ({ ...record, chosen: record.connection_id === id }));
      await records.saveModelConnections(companyId, next);
      const caf = await loadCaf(companyId);
      return reportAt(next, caf);
    },

    async testModelConnection(companyId, connectionId) {
      const id = connectionIdOrRefuse(connectionId);
      const loaded = await loadRecords(companyId);
      const target = loaded.find((record) => record.connection_id === id);
      if (!target) {
        throw new ConnectRefusal('connection_not_found', 'That connection is not in this company.', 404);
      }

      let secretRequested = false;
      let secretValue: string | null = null;
      const readSecret = async (): Promise<string | null> => {
        if (!secretRequested) {
          secretRequested = true;
          secretValue = await vault.read(companyId, target.key_name);
        }
        return secretValue;
      };

      let outcome: ConnectionTestOutcome;
      try {
        outcome = await tester.test(Object.freeze({ ...target }), readSecret);
      } catch (error) {
        const raw = error instanceof Error ? error.message : '';
        const reason = plainReason(raw, 'The connection test could not run. Nothing was changed.');
        outcome = { ok: false, reason: redactSecret(reason, secretValue) };
      }

      const caf = await loadCaf(companyId);
      if (!outcome || outcome.ok !== true) {
        const rawReason = outcome && typeof outcome === 'object' ? outcome.reason : '';
        const reason = redactSecret(
          plainReason(rawReason, FAILED_TEST_FALLBACK),
          secretValue,
        );
        // A failed test changes nothing: no record is saved and the report is
        // exactly as it was before the test.
        return { passed: false, reason, report: reportAt(loaded, caf) };
      }

      const passedAt = toContractTime(clock());
      const next = loaded.map((record) =>
        record.connection_id === id ? { ...record, healthy: true, last_passed_at: passedAt } : record,
      );
      await records.saveModelConnections(companyId, next);
      return { passed: true, reason: plainReason(outcome.note, '') || null, report: reportAt(next, caf) };
    },

    async removeModelConnection(companyId, connectionId) {
      const id = connectionIdOrRefuse(connectionId);
      const loaded = await loadRecords(companyId);
      const target = loaded.find((record) => record.connection_id === id);
      if (!target) {
        throw new ConnectRefusal('connection_not_found', 'That connection is not in this company.', 404);
      }
      // The key goes first: when the second step fails, no key stays behind and Remove can be pressed again.
      await vault.remove(companyId, target.key_name);
      await records.removeModelConnection(companyId, id);
      const caf = await loadCaf(companyId);
      return reportAt(loaded.filter((record) => record !== target), caf);
    },

    async linkConvertAndFlow(companyId, ownerId, input) {
      let state: ConvertAndFlowReport;
      try {
        state = await cafLink.link(companyId, ownerId, input);
      } catch (error) {
        if (error instanceof ConnectRefusal) throw error;
        throw new ConnectRefusal('caf_link_unavailable', 'Convert & Flow could not be linked right now. Nothing was changed.', 503);
      }
      const checked = convertAndFlowOrRefuse(state);
      await records.saveConvertAndFlow(companyId, checked);
      const loaded = await loadRecords(companyId);
      return reportAt(loaded, checked);
    },

    async unlinkConvertAndFlow(companyId) {
      let state: ConvertAndFlowReport;
      try {
        state = await cafLink.unlink(companyId);
      } catch (error) {
        if (error instanceof ConnectRefusal) throw error;
        throw new ConnectRefusal('connect_unavailable', 'Convert & Flow could not be unlinked right now. Nothing was changed.', 503);
      }
      const checked = convertAndFlowOrRefuse(state);
      await records.saveConvertAndFlow(companyId, checked);
      const loaded = await loadRecords(companyId);
      return reportAt(loaded, checked);
    },
  };
}

// ---------------------------------------------------------------------------
// Keyboard focus: the window is a modal dialog (F112-A5).
// ---------------------------------------------------------------------------

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function focusableElements(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute('hidden') &&
      element.getAttribute('aria-hidden') !== 'true' &&
      element.getAttribute('tabindex') !== '-1',
  );
}

// Where Tab (or Shift+Tab) goes from index `current` among `count` focusable
// controls: wraps at both ends, and enters from outside (current = -1).
export function trapFocusIndex(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (backwards) return current <= 0 ? count - 1 : current - 1;
  return current < 0 || current >= count - 1 ? 0 : current + 1;
}

// One key press inside the dialog: Escape closes it; Tab wraps only at the
// edges (let the browser move focus inside); any other key is untouched.
export type ConnectKeyPlan = 'close' | number | null;

export function connectKeyPlan(key: string, shiftKey: boolean, current: number, count: number): ConnectKeyPlan {
  if (key === 'Escape') return 'close';
  if (key !== 'Tab') return null;
  if (count <= 0) return -1;
  const outside = current < 0 || current >= count;
  const atEdge = shiftKey ? current === 0 : current === count - 1;
  if (outside || atEdge) return trapFocusIndex(count, current, shiftKey);
  return null;
}

// ---------------------------------------------------------------------------
// Client calls to /api/connect (browser side; tests stand in for fetch and
// never reach a live service).
// ---------------------------------------------------------------------------

// Session rules follow F96 fix 3: inside Command Center's frame there is no
// cookie, so every call carries the person's own session token in the session
// header and omits cookies; as a top page the first-party cookie rides. The
// token comes from the shared memory session (lib/auth/client.ts), or from an
// explicitly injected source when one is set.
export type ConnectSessionTokenSource = () => string | null;

let sessionTokenSource: ConnectSessionTokenSource | null = null;

export function setConnectSessionTokenSource(source: ConnectSessionTokenSource | null): void {
  sessionTokenSource = source;
}

function currentSessionToken(): string | null {
  if (sessionTokenSource) {
    try {
      const token = sessionTokenSource();
      if (typeof token === 'string' && token.length > 0) return token;
    } catch {
      // fall through to the shared memory session
    }
  }
  const token = getMemorySession()?.token;
  return typeof token === 'string' && token.length > 0 ? token : null;
}

function framedNow(): boolean {
  return typeof window !== 'undefined' && window.self !== window.top;
}

export function connectRequestInit(method: 'GET' | 'POST', body?: unknown): RequestInit {
  const token = currentSessionToken();
  const framed = token !== null || framedNow();
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-fs-frame': framed ? '1' : '0',
  };
  if (token !== null) headers[SESSION_HEADER] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return {
    method,
    credentials: framed ? 'omit' : 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export type ConnectApiAnswer = {
  ok?: boolean;
  refusal?: string;
  message?: string;
  report?: unknown;
  connection_id?: string;
  passed?: boolean;
  reason?: string | null;
};

async function readAnswer(response: Response): Promise<ConnectApiAnswer | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ConnectApiAnswer)
      : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: ConnectApiAnswer | null, fallback: string): Error {
  if (typeof data?.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function connectRequest(method: 'GET' | 'POST', body?: unknown): Promise<Response> {
  return apiFetch(CONNECT_ROUTE, connectRequestInit(method, body));
}

export async function fetchConnectionReport(): Promise<ConnectionReport> {
  const response = await connectRequest('GET');
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'The connections could not be loaded.');
  }
  return connectionReportSchema.parse(data.report);
}

export async function addModelConnection(
  input: AddModelConnectionInput,
): Promise<AddModelConnectionResult> {
  const response = await connectRequest('POST', {
    action: 'add_model',
    connection_name: input.connection_name,
    kind: input.kind,
    address: input.address,
    model: input.model,
    key: input.key,
  });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'The connection could not be added.');
  }
  if (typeof data.connection_id !== 'string' || !ID_PATTERN.test(data.connection_id)) {
    throw new Error('The connection could not be added.');
  }
  return { connection_id: data.connection_id, report: connectionReportSchema.parse(data.report) };
}

export async function chooseModelConnection(connectionId: string): Promise<ConnectionReport> {
  const response = await connectRequest('POST', { action: 'choose_model', connection_id: connectionId });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'The connection could not be chosen.');
  }
  return connectionReportSchema.parse(data.report);
}

export async function testModelConnection(connectionId: string): Promise<ModelTestResult> {
  const response = await connectRequest('POST', { action: 'test_model', connection_id: connectionId });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'The connection test could not run.');
  }
  const report = connectionReportSchema.parse(data.report);
  const passed = data.passed === true;
  const said = typeof data.reason === 'string' && data.reason.length > 0 ? data.reason : null;
  const reason = said ?? (passed ? null : FAILED_TEST_FALLBACK);
  return { passed, reason, report };
}

export async function removeModelConnection(connectionId: string): Promise<ConnectionReport> {
  const response = await connectRequest('POST', { action: 'remove_model', connection_id: connectionId });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'The connection could not be removed.');
  }
  return connectionReportSchema.parse(data.report);
}

export async function linkConvertAndFlow(): Promise<ConnectionReport> {
  const response = await connectRequest('POST', { action: 'link_caf' });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'Convert & Flow could not be linked.');
  }
  return connectionReportSchema.parse(data.report);
}

export async function unlinkConvertAndFlow(): Promise<ConnectionReport> {
  const response = await connectRequest('POST', { action: 'unlink_caf' });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) {
    throw answerError(response, data, 'Convert & Flow could not be unlinked.');
  }
  return connectionReportSchema.parse(data.report);
}
