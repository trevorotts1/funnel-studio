// F87 — the library routes (S7, Skills and Knowledge). Two handlers:
//   GET    /api/library                 the Skills rows and the Knowledge view
//   DELETE /api/library/files/<fileId>  remove one knowledge file (asks once in the UI)
//
// Every handler checks the session before anything else. The company comes from
// the verified session, never from the request. A file of another company is
// never listed and cannot be removed: every query filters by the session
// company, every returned row is re-checked against it, and an unknown or
// foreign id answers 404. Support sessions can read the list and cannot remove.

import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../../lib/contract/common';
import {
  LIBRARY_DESIGN_LINE,
  buildKnowledgeView,
  buildSkillRows,
  contractTime,
  libraryFileSchema,
  libraryViewSchema,
  type CapabilityReportView,
  type KnowledgeFact,
  type KnowledgeFileRecord,
  type PackSkill,
} from '../../../lib/library';
import { StoreRefusal, validateSession, type StoreSession } from '../../../lib/store';

export type LibraryStore = {
  listFiles(): Promise<KnowledgeFileRecord[]>;
  removeFile(fileId: string): Promise<KnowledgeFileRecord>;
};

// Where phase one's records come from: F02's capability report, F103's pack
// skill list and F06's offer (whose facts carry the audiences and brand on
// file). Wired to the pinned engine through F95 when it is folded in; a
// stand-in is injected in tests.
export type LibrarySource = {
  capabilityReport(): Promise<CapabilityReportView | null>;
  packSkills(): Promise<readonly PackSkill[] | null>;
  offer(): Promise<unknown>;
  brandFacts?(): Promise<readonly KnowledgeFact[]>;
};

export type LibraryDeps = {
  verifier: SessionVerifier;
  storeFor: (session: StoreSession) => LibraryStore;
  sourceFor: (session: StoreSession) => LibrarySource;
};

export type LibraryFileRouteContext = { params: Promise<{ fileId?: string | string[] }> };

export type LibraryHandlers = {
  get: (request: Request) => Promise<Response>;
  removeFile: (request: Request, context: LibraryFileRouteContext) => Promise<Response>;
};

// shortcut: F95's cloud engine bridge for F02/F06/F103 is not folded in at this
// base; until it is, the source answers nothing on file and every ability reads
// "Not set up" from the absent report. Replace this with the engine source when
// F95 lands; the handlers already read every field through LibrarySource.
export const EMPTY_LIBRARY_SOURCE: LibrarySource = {
  async capabilityReport() {
    return null;
  },
  async packSkills() {
    return null;
  },
  async offer() {
    return null;
  },
  async brandFacts() {
    return [];
  },
};

// Production wiring: the same server Supabase client and verified session as
// F96's auth routes. Missing settings answer 503.
export function getLibraryDeps(): LibraryDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session) => makeSupabaseLibraryStore(client, session),
    sourceFor: () => EMPTY_LIBRARY_SOURCE,
  };
}

type LibraryClient = ReturnType<typeof createSupabaseAdminClient>;
type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowBytes(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  throw new StoreRefusal('knowledge file row is malformed', 'knowledge_file');
}

function knowledgeFileFromRow(row: Row, session: StoreSession): KnowledgeFileRecord {
  if (!isRecord(row)) throw new StoreRefusal('knowledge file row is malformed', 'knowledge_file');
  if (row.company_id !== session.companyId) {
    throw new StoreRefusal('knowledge file belongs to another company', 'knowledge_file');
  }
  if (typeof row.id !== 'string' || typeof row.file_name !== 'string' || typeof row.created_at !== 'string') {
    throw new StoreRefusal('knowledge file row is malformed', 'knowledge_file');
  }
  if (row.removed_at !== null && row.removed_at !== undefined) {
    throw new StoreRefusal('knowledge file row is already removed', 'knowledge_file');
  }
  const mime = row.mime_type === null || row.mime_type === undefined ? null : row.mime_type;
  if (mime !== null && typeof mime !== 'string') {
    throw new StoreRefusal('knowledge file row is malformed', 'knowledge_file');
  }
  const parsed = libraryFileSchema.safeParse({
    file_id: row.id,
    file_name: row.file_name,
    mime_type: mime,
    bytes: rowBytes(row.bytes),
    created_at: contractTime(row.created_at),
  });
  if (!parsed.success) throw new StoreRefusal('knowledge file row is malformed', 'knowledge_file');
  return parsed.data;
}

const FILE_COLUMNS = 'id, company_id, kind, file_name, mime_type, bytes, created_at, removed_at';

export function makeSupabaseLibraryStore(client: LibraryClient, session: StoreSession): LibraryStore {
  const bound = validateSession(session);

  return {
    async listFiles() {
      const { data, error } = await client
        .from('knowledge_files')
        .select(FILE_COLUMNS)
        .eq('company_id', bound.companyId)
        .eq('kind', 'file')
        .is('removed_at', null)
        .order('created_at', { ascending: false });
      if (error) throw new StoreRefusal('knowledge files could not be read', 'knowledge_file');
      const rows = Array.isArray(data) ? data : [];
      const files: KnowledgeFileRecord[] = [];
      for (const raw of rows) {
        if (!isRecord(raw)) throw new StoreRefusal('knowledge file row is malformed', 'knowledge_file');
        if (raw.kind !== 'file') continue;
        files.push(knowledgeFileFromRow(raw, bound));
      }
      return files;
    },

    async removeFile(fileId) {
      if (typeof fileId !== 'string' || !ID_PATTERN.test(fileId)) {
        throw new StoreRefusal('knowledge file id is not valid', 'knowledge_file', fileId ?? null);
      }
      if (bound.role === 'support') {
        throw new StoreRefusal('support sessions are read-only for knowledge files', 'knowledge_file', fileId);
      }
      const now = new Date().toISOString();
      const { data, error } = await client
        .from('knowledge_files')
        .update({ removed_at: now })
        .eq('company_id', bound.companyId)
        .eq('id', fileId)
        .eq('kind', 'file')
        .is('removed_at', null)
        .select(FILE_COLUMNS)
        .maybeSingle();
      if (error) throw new StoreRefusal('knowledge file could not be removed', 'knowledge_file', fileId);
      if (!isRecord(data)) {
        throw new StoreRefusal(`knowledge file ${fileId} is not in this company`, 'knowledge_file', fileId);
      }
      if (data.company_id !== bound.companyId) {
        throw new StoreRefusal('knowledge file belongs to another company', 'knowledge_file', fileId);
      }
      // The removed row carries removed_at; read it as the removed record.
      return knowledgeFileFromRow({ ...data, removed_at: null }, bound);
    },
  };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function fileNotFound(): Response {
  return jsonResponse({ ok: false, refusal: 'file_not_found', message: 'That file is not in this company.' }, 404);
}

function libraryFailure(error: unknown, action: 'list' | 'remove'): Response {
  if (error instanceof StoreRefusal && error.entity === 'knowledge_file') {
    if (/company_id comes from the session/.test(error.message)) {
      return badRequest('The company comes from the signed-in session.');
    }
    if (/support sessions are read-only/.test(error.message)) {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    if (/is not in this company|id is not valid/.test(error.message)) return fileNotFound();
    if (/must be|unknown field/.test(error.message)) return badRequest(error.message);
  }
  return jsonResponse(
    {
      ok: false,
      refusal: 'library_unavailable',
      message:
        action === 'remove'
          ? 'That file could not be removed right now.'
          : 'Skills and Knowledge could not be loaded right now.',
    },
    500,
  );
}

type Authorised =
  | { ok: true; deps: LibraryDeps; session: StoreSession }
  | { ok: false; response: Response };

async function authorise(request: Request, getDeps: () => LibraryDeps | null): Promise<Authorised> {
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
        { ok: false, refusal: 'library_unavailable', message: 'Skills and Knowledge are not available right now.' },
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

async function fileIdFrom(context: LibraryFileRouteContext | undefined): Promise<string | null> {
  try {
    const params = await context?.params;
    const raw = params?.fileId;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) return null;
    return value;
  } catch {
    return null;
  }
}

export function makeLibraryHandlers(getDeps: () => LibraryDeps | null): LibraryHandlers {
  async function get(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const store = auth.deps.storeFor(auth.session);
      const source = auth.deps.sourceFor(auth.session);
      const [report, packSkills, offer, brandFacts, files] = await Promise.all([
        source.capabilityReport(),
        source.packSkills(),
        source.offer(),
        source.brandFacts ? source.brandFacts() : Promise.resolve([]),
        store.listFiles(),
      ]);
      const skills = buildSkillRows(report, packSkills);
      const knowledge = buildKnowledgeView(offer, files, brandFacts);
      const view = libraryViewSchema.parse({ design_note: LIBRARY_DESIGN_LINE, skills, knowledge });
      return jsonResponse({ ok: true, ...view });
    } catch (error) {
      return libraryFailure(error, 'list');
    }
  }

  async function removeFile(request: Request, context: LibraryFileRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    if (auth.session.role === 'support') {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    const fileId = await fileIdFrom(context);
    if (!fileId) return fileNotFound();
    try {
      const store = auth.deps.storeFor(auth.session);
      const removed = await store.removeFile(fileId);
      return jsonResponse({ ok: true, file_id: removed.file_id });
    } catch (error) {
      return libraryFailure(error, 'remove');
    }
  }

  return { get, removeFile };
}
