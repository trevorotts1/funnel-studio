// F86 — the Brain routes (S7). The Brain screen loads its tabs, tools and notes
// through GET /api/brain. Notes are added, changed and removed by the signed-in
// owner only, with the company taken from the verified session and never from
// the request body. An agent may suggest a note; the suggestion route saves
// nothing, and only the signed-in owner's acceptance saves it.
//
// Every handler checks the session before anything else. No paper here shows,
// stores or asks for a key, token or secret value; unknown request fields are
// refused without echoing them.

import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import { createSupabaseCafLinkStore } from '../../../lib/caf-link';
import { ID_PATTERN } from '../../../lib/contract/common';
import { EngineRefusal } from '../../../lib/engine';
import { readEngineAbilities, readEngineRecords, type EngineRecord } from '../../../lib/engine-records';
import {
  BRAIN_TABS,
  NOTE_TEXT_MAX,
  acceptNoteSuggestion,
  deriveBrainTools,
  makeNoteSuggestion,
  normalizeNoteScope,
  normalizeNoteText,
  noteViewFromRow,
  type BrainConnectionsInput,
  type NoteScope,
  type NoteView,
} from '../../../lib/brain';
import { StoreRefusal, createStore, validateSession, type StoreSession } from '../../../lib/store';

export type BrainStore = {
  listNotes(): Promise<BrainNoteRow[]>;
  getNote(noteId: string): Promise<BrainNoteRow>;
  createNote(input: { scope: NoteScope; text: string }): Promise<BrainNoteRow>;
  updateNote(noteId: string, patch: { text?: string }): Promise<BrainNoteRow>;
  deleteNote(noteId: string): Promise<void>;
};

export type BrainNoteRow = {
  id: string;
  company_id: string;
  scope: NoteScope;
  text: string;
  author_id: string;
  created_at: string;
  updated_at: string;
};

export type BrainDeps = {
  verifier: SessionVerifier;
  storeFor: (session: StoreSession) => BrainStore;
  connectionsFor: (session: StoreSession) => BrainConnectionsInput | Promise<BrainConnectionsInput>;
};

export type NoteRouteContext = { params: Promise<{ noteId?: string | string[] }> };

export type BrainHandlers = {
  snapshot: (request: Request) => Promise<Response>;
  createNote: (request: Request) => Promise<Response>;
  updateNote: (request: Request, context: NoteRouteContext) => Promise<Response>;
  deleteNote: (request: Request, context: NoteRouteContext) => Promise<Response>;
  suggestNote: (request: Request) => Promise<Response>;
  acceptSuggestion: (request: Request) => Promise<Response>;
};

// Production wiring: the same server Supabase client and verified session as
// F96's auth routes. Missing settings answer 503.
export function getBrainDeps(): BrainDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session) => makeSupabaseBrainStore(client, session),
    connectionsFor: (session) => readConnections(client, session),
  };
}

// A booking or checkout address the engine has on file: a campaign's stored target, or a confirmed offer fact.
function knowsAddress(records: readonly EngineRecord[], words: readonly string[]): boolean {
  return records.some((record) => {
    const { target, approved_default, body } = record as {
      target?: { kind?: unknown };
      approved_default?: { target?: { kind?: unknown } };
      body?: { facts?: Array<{ name: string; value: string; state: string }> };
    };
    return (
      [target?.kind, approved_default?.target?.kind].some((kind) => words.includes(String(kind))) ||
      (record.kind === 'offer' &&
        (body?.facts ?? []).some(
          (fact) =>
            fact.state === 'confirmed' &&
            fact.value.startsWith('https://') &&
            words.some((word) => fact.name.toLowerCase().includes(word)),
        ))
    );
  });
}

async function readConnections(
  client: ReturnType<typeof createSupabaseAdminClient>,
  session: StoreSession,
): Promise<BrainConnectionsInput> {
  const [abilities, records, caf] = await Promise.all([
    readEngineAbilities(session),
    readEngineRecords(session, ['binding', 'destination', 'offer']),
    createSupabaseCafLinkStore(client).getRecord(session.companyId),
  ]);
  return {
    capability_report: abilities.capability_report,
    design_link_state: abilities.design_linked,
    integrations_list: [
      { kind: 'convert_and_flow', state: caf?.state },
      { kind: 'ad_accounts', linked: records.some((record) => typeof record.ad_account_id === 'string') },
      { kind: 'calendar_links', linked: knowsAddress(records, ['booking', 'calendar']) },
      { kind: 'payment_links', linked: knowsAddress(records, ['checkout', 'payment']) },
    ],
  };
}

export function makeSupabaseBrainStore(
  client: ReturnType<typeof createSupabaseAdminClient>,
  session: StoreSession,
): BrainStore {
  return createStore(client, session);
}

// ---------------------------------------------------------------------------
// Session and request helpers
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return isObject(body) ? body : null;
  } catch {
    return null;
  }
}

function badRequest(message: string, refusal = 'bad_request'): Response {
  return jsonResponse({ ok: false, refusal, message }, 400);
}

function noteNotFound(): Response {
  return jsonResponse({ ok: false, refusal: 'note_not_found', message: 'That note is not in this company.' }, 404);
}

function refusalResponse(error: unknown): Response {
  if (error instanceof StoreRefusal && error.entity === 'note') {
    if (/company_id comes from the session/.test(error.message)) {
      return jsonResponse(
        { ok: false, refusal: 'company_from_session', message: 'The company comes from the signed-in session.' },
        400,
      );
    }
    if (/support sessions are read-only/.test(error.message)) {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    if (/is not in this company|belongs to another company|id is not valid/.test(error.message)) {
      return noteNotFound();
    }
    if (/must be|unknown field/.test(error.message)) {
      return badRequest(error.message);
    }
  }
  return jsonResponse(
    { ok: false, refusal: 'notes_unavailable', message: 'The notes could not be saved right now.' },
    500,
  );
}

function checkBodyFields(body: Record<string, unknown>, allowed: readonly string[]): Response | null {
  if ('company_id' in body) return badRequest('The company comes from the signed-in session.', 'company_from_session');
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) return badRequest('That field is not accepted here.', 'unknown_field');
  }
  return null;
}

type Authorised =
  | { ok: true; deps: BrainDeps; session: StoreSession }
  | { ok: false; response: Response };

// The session is checked first. With no session at all this answers 401
// without touching settings or the database.
async function authorise(request: Request, getDeps: () => BrainDeps | null): Promise<Authorised> {
  const framed = request.headers.get('x-fs-frame') === '1';
  if (!readSessionHeader(request) && (framed || !readSessionCookieToken(request))) {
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
        { ok: false, refusal: 'brain_unavailable', message: 'Brain is not available right now.' },
        503,
      ),
    };
  }
  const verified = await requireSession(request, deps.verifier, { allowCookie: !framed });
  if (!verified.ok) return { ok: false, response: verified.response };
  try {
    const session = validateSession({
      userId: verified.claims.owner_id,
      companyId: verified.claims.company_id,
      role: verified.claims.role,
    });
    return { ok: true, deps, session };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

// Notes are added, changed and removed by the signed-in owner only.
function ownerOnly(session: StoreSession): Response | null {
  if (session.role !== 'owner') {
    return jsonResponse(
      { ok: false, refusal: 'owner_only', message: 'Only the signed-in owner can change notes.' },
      403,
    );
  }
  return null;
}

async function noteIdFrom(context: NoteRouteContext | undefined): Promise<string | null> {
  try {
    const params = await context?.params;
    const raw = params?.noteId;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function safeView(row: BrainNoteRow): NoteView {
  return noteViewFromRow({ id: row.id, scope: row.scope, text: row.text });
}

function ownsMeNote(session: StoreSession, row: BrainNoteRow): boolean {
  return row.scope !== 'me' || row.author_id === session.userId;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function makeBrainHandlers(getDeps: () => BrainDeps | null): BrainHandlers {
  async function snapshot(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const store = auth.deps.storeFor(auth.session);
      const rows = await store.listNotes();
      for (const row of rows) {
        if (!row || row.company_id !== auth.session.companyId) {
          throw new StoreRefusal('note belongs to another company', 'note');
        }
      }
      // An engine that does not answer must not take the Memory notes with it, and says nothing about a link.
      const connections = await Promise.resolve(auth.deps.connectionsFor(auth.session)).catch((error: unknown) => {
        if (error instanceof EngineRefusal) return null;
        throw error;
      });
      const tools = connections ? deriveBrainTools(connections) : [];
      const notes = rows.map(safeView);
      return jsonResponse({
        ok: true,
        tabs: BRAIN_TABS,
        tools,
        notes,
        can_edit_notes: auth.session.role === 'owner',
        ...(connections ? {} : { tools_message: 'The engine did not answer, so the state of your tools is not known right now.' }),
      });
    } catch (error) {
      if (error instanceof StoreRefusal && /company_id comes from the session/.test(error.message)) {
        return refusalResponse(error);
      }
      return jsonResponse(
        { ok: false, refusal: 'brain_unavailable', message: 'Brain is not available right now.' },
        500,
      );
    }
  }

  async function createNote(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const ownerError = ownerOnly(auth.session);
    if (ownerError) return ownerError;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const fieldError = checkBodyFields(body, ['scope', 'text']);
    if (fieldError) return fieldError;
    const scope = normalizeNoteScope(body.scope);
    if (!scope) return badRequest('A note needs a scope of me or company.');
    const text = normalizeNoteText(body.text);
    if (!text) return badRequest(`A note must be 1 to ${NOTE_TEXT_MAX} characters.`);
    try {
      const row = await auth.deps.storeFor(auth.session).createNote({ scope, text });
      return jsonResponse({ ok: true, note: safeView(row) }, 201);
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function updateNote(request: Request, context: NoteRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const ownerError = ownerOnly(auth.session);
    if (ownerError) return ownerError;
    const noteId = await noteIdFrom(context);
    if (!noteId) return noteNotFound();
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const fieldError = checkBodyFields(body, ['text']);
    if (fieldError) return fieldError;
    const text = normalizeNoteText(body.text);
    if (!text) return badRequest(`A note must be 1 to ${NOTE_TEXT_MAX} characters.`);
    try {
      const store = auth.deps.storeFor(auth.session);
      const existing = await store.getNote(noteId);
      if (!ownsMeNote(auth.session, existing)) {
        return jsonResponse(
          { ok: false, refusal: 'not_your_note', message: 'A note about you can only be changed by the person who wrote it.' },
          403,
        );
      }
      const row = await store.updateNote(noteId, { text });
      return jsonResponse({ ok: true, note: safeView(row) });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function deleteNote(request: Request, context: NoteRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const ownerError = ownerOnly(auth.session);
    if (ownerError) return ownerError;
    const noteId = await noteIdFrom(context);
    if (!noteId) return noteNotFound();
    try {
      const store = auth.deps.storeFor(auth.session);
      const existing = await store.getNote(noteId);
      if (!ownsMeNote(auth.session, existing)) {
        return jsonResponse(
          { ok: false, refusal: 'not_your_note', message: 'A note about you can only be removed by the person who wrote it.' },
          403,
        );
      }
      await store.deleteNote(noteId);
      return jsonResponse({ ok: true, removed: noteId });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  // The agent may suggest a note. Nothing is stored here; the suggestion waits
  // for the signed-in owner's acceptance.
  async function suggestNote(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    if (auth.session.role === 'support') {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const fieldError = checkBodyFields(body, ['scope', 'text']);
    if (fieldError) return fieldError;
    const suggestion = makeNoteSuggestion({ scope: body.scope, text: body.text });
    if (!suggestion) return badRequest(`A note must be 1 to ${NOTE_TEXT_MAX} characters and have a scope of me or company.`);
    return jsonResponse({ ok: true, suggestion, saved: false });
  }

  async function acceptSuggestion(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const ownerError = ownerOnly(auth.session);
    if (ownerError) return ownerError;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const fieldError = checkBodyFields(body, ['suggestion', 'accept']);
    if (fieldError) return fieldError;
    const accepted = acceptNoteSuggestion(body.suggestion, body.accept);
    if (!accepted) {
      return badRequest("A suggested note is saved only when the signed-in owner accepts it.", 'owner_acceptance_required');
    }
    try {
      const store = auth.deps.storeFor(auth.session);
      const existingRows = await store.listNotes();
      for (const row of existingRows) {
        if (
          row.company_id === auth.session.companyId &&
          row.author_id === auth.session.userId &&
          row.scope === accepted.scope &&
          row.text === accepted.text
        ) {
          return jsonResponse({ ok: true, note: safeView(row), already_saved: true });
        }
      }
      const row = await store.createNote(accepted);
      return jsonResponse({ ok: true, note: safeView(row), already_saved: false }, 201);
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return { snapshot, createNote, updateNote, deleteNote, suggestNote, acceptSuggestion };
}
