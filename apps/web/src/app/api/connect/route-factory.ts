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
// behind the service ports in lib/connect.ts. Their Supabase adapters live in
// components/connect/supabase-adapters.ts; tests use stand-ins and never reach
// a live service.
//
// Session and wall rules (Fable's fixes, F94F / F96F / F73F):
// - the session is checked first, from the framed header or, on a top page
//   only, the first-party cookie (x-fs-frame: 1 never reads a cookie);
// - ordinary table reads and writes go through the signed-in person's own
//   client (see supabase-adapters.ts), so the database row rules apply.

import { jsonResponse, requireSession } from '../../../lib/auth/http';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { ID_PATTERN } from '../../../lib/contract/common';
import { validateSession, type StoreSession } from '../../../lib/store';
import {
  ConnectRefusal,
  parseAddModelConnection,
  type ConnectService,
  type ConnectionReport,
  type ConvertAndFlowLinkInput,
} from '../../../lib/connect';
import { getConnectDeps, type ConnectDeps } from '../../../components/connect/supabase-adapters';

export { getConnectDeps, type ConnectDeps };

export type ConnectHandlers = {
  get: (request: Request) => Promise<Response>;
  post: (request: Request) => Promise<Response>;
};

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
    return body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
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

type LinkCafRead =
  | { ok: true; input?: ConvertAndFlowLinkInput }
  | { ok: false; response: Response };

// link_caf takes no fields (answer the state of the link; the sign-in window
// starts at its own route, /api/caf-link/window), or a signed box request
// with the owner's yes (bring the three values from the box).
function readLinkCafInput(body: Record<string, unknown>): LinkCafRead {
  let ownerApproved: boolean | undefined;
  let request: unknown;
  let hasRequest = false;
  for (const key of Object.keys(body)) {
    if (key === 'action') continue;
    if (key === 'company_id') {
      return { ok: false, response: badRequest('The company comes from the signed-in session.') };
    }
    if (key === 'owner_approved') {
      if (typeof body[key] !== 'boolean') {
        return { ok: false, response: badRequest('owner_approved must be true or false.') };
      }
      ownerApproved = body[key] as boolean;
      continue;
    }
    if (key === 'request') {
      request = body[key];
      hasRequest = true;
      continue;
    }
    return { ok: false, response: badRequest(`Unknown field ${safeFieldName(key)}.`) };
  }
  if (!hasRequest) return { ok: true };
  return { ok: true, input: { ownerApproved: ownerApproved === true, request } };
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

        case 'remove_model': {
          const checked = readConnectionId(body);
          if (!checked.ok) return checked.response;
          const report = await auth.service.removeModelConnection(auth.session.companyId, checked.id);
          return jsonResponse({ ok: true, report });
        }

        case 'link_caf': {
          const read = readLinkCafInput(body);
          if (!read.ok) return read.response;
          const report = await auth.service.linkConvertAndFlow(
            auth.session.companyId,
            auth.session.userId,
            read.input,
          );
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
