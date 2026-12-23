// F73 — the chats route (S2, F73-A2 and F73-A4). Four handlers: list, new,
// read one, and rename/hide (one update). Every handler checks the session
// before anything else, then asks F94's store with the company taken from the
// verified session; a chat id of another company answers 404 and nothing is
// written. Hiding only sets the hidden flag: messages (turns) and campaign
// links stay in their tables, and hidden chats can be listed with
// GET /api/chats?hidden=true and shown again with PATCH { hidden: false }.

import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import {
  createSupabaseAdminClient,
  createSupabaseSessionClient,
  readSupabaseAdminEnv,
  readSupabaseSessionEnv,
  type SupabaseClientFactory,
} from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../../lib/contract/common';
import {
  chatRecordFromRow,
  normalizeChatTitle,
  sortChatsNewestFirst,
  titleFromFirstMessage,
  type ChatRecord,
} from '../../../lib/chats';
import { StoreRefusal, createStore, validateSession, type StoreSession } from '../../../lib/store';

export type ChatsStore = {
  list(): Promise<ChatRecord[]>;
  get(chatId: string): Promise<ChatRecord>;
  create(title: string): Promise<ChatRecord>;
  update(chatId: string, patch: { title?: string; hidden?: boolean }): Promise<ChatRecord>;
};

export type ChatsDeps = {
  verifier: SessionVerifier;
  storeFor: (session: StoreSession, accessToken: string) => ChatsStore;
};

export type ChatRouteContext = { params: Promise<{ chatId?: string | string[] }> };

export type ChatsHandlers = {
  list: (request: Request) => Promise<Response>;
  create: (request: Request) => Promise<Response>;
  get: (request: Request, context: ChatRouteContext) => Promise<Response>;
  patch: (request: Request, context: ChatRouteContext) => Promise<Response>;
};

// Production wiring for the chats route: the server-key client checks the
// session and nothing else; the chat store gets the caller's own token so the
// database row rules apply to every read and write. Missing settings answer 503.
export function getChatsDeps(makeClient?: SupabaseClientFactory): ChatsDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin || !readSupabaseSessionEnv()) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key, makeClient);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session, accessToken) => {
      const dataClient = createSupabaseSessionClient(accessToken, makeClient);
      if (!dataClient) throw new StoreRefusal('a database client is needed');
      return makeSupabaseChatsStore(dataClient, session);
    },
  };
}

type ChatsClient = ReturnType<typeof createSupabaseAdminClient>;

// The chats store: F94's company-scoped store for the chats table, plus the
// chat's linked run ids from chat_campaign_links (same company filter and the
// same own-row check).
export function makeSupabaseChatsStore(client: ChatsClient, session: StoreSession): ChatsStore {
  const bound = validateSession(session);
  const store = createStore(client, bound);

  async function linksFor(chatId?: string): Promise<Map<string, string[]>> {
    let query = client
      .from('chat_campaign_links')
      .select('company_id, chat_id, run_id, linked_at')
      .eq('company_id', bound.companyId);
    if (chatId !== undefined) query = query.eq('chat_id', chatId);
    const { data, error } = await query.order('linked_at', { ascending: true });
    if (error) throw new StoreRefusal('chat links could not be read', 'chat');
    const out = new Map<string, string[]>();
    for (const raw of Array.isArray(data) ? data : []) {
      if (!raw || typeof raw !== 'object') throw new StoreRefusal('chat link row is malformed', 'chat');
      const row = raw as Record<string, unknown>;
      if (row.company_id !== bound.companyId) {
        throw new StoreRefusal('chat link belongs to another company', 'chat');
      }
      if (typeof row.chat_id !== 'string' || typeof row.run_id !== 'string') {
        throw new StoreRefusal('chat link row is malformed', 'chat');
      }
      const list = out.get(row.chat_id) ?? [];
      if (!list.includes(row.run_id)) list.push(row.run_id);
      out.set(row.chat_id, list);
    }
    return out;
  }

  return {
    async list() {
      const rows = await store.listChats();
      const byChat = await linksFor();
      return rows.map((row) => chatRecordFromRow(row, byChat.get(row.id) ?? []));
    },
    async get(chatId) {
      const row = await store.getChat(chatId);
      const byChat = await linksFor(row.id);
      return chatRecordFromRow(row, byChat.get(row.id) ?? []);
    },
    async create(title) {
      const row = await store.createChat({ title });
      return chatRecordFromRow(row, []);
    },
    async update(chatId, patch) {
      const row = await store.updateChat(chatId, patch);
      const byChat = await linksFor(row.id);
      return chatRecordFromRow(row, byChat.get(row.id) ?? []);
    },
  };
}

// ---------------------------------------------------------------------------
// Handlers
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

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, refusal: 'bad_request', message }, 400);
}

function chatNotFound(): Response {
  return jsonResponse({ ok: false, refusal: 'chat_not_found', message: 'That chat is not in this company.' }, 404);
}

function refusalResponse(error: unknown): Response {
  if (error instanceof StoreRefusal && error.entity === 'chat') {
    if (/company_id comes from the session/.test(error.message)) {
      return jsonResponse(
        { ok: false, refusal: 'company_from_session', message: 'The company comes from the signed-in session.' },
        400,
      );
    }
    if (/support sessions are read-only/.test(error.message)) {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    if (/is not in this company|id is not valid/.test(error.message)) {
      return chatNotFound();
    }
    if (/must be|unknown field/.test(error.message)) {
      return badRequest(error.message);
    }
  }
  return jsonResponse(
    { ok: false, refusal: 'chats_unavailable', message: 'The chats could not be saved right now.' },
    500,
  );
}

type Authorised =
  | { ok: true; deps: ChatsDeps; session: StoreSession; accessToken: string }
  | { ok: false; response: Response };

// The session is checked first. With no session at all this answers 401
// without touching settings or the database; a framed or top-page session is
// verified by F96's verifier and its claims become the store session.
async function authorise(request: Request, getDeps: () => ChatsDeps | null): Promise<Authorised> {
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
        { ok: false, refusal: 'chats_unavailable', message: 'Chats are not available right now.' },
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
    return { ok: true, deps, session, accessToken: verified.token };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401),
    };
  }
}

function assertOwn(session: StoreSession, chat: ChatRecord): ChatRecord {
  if (chat.company_id !== session.companyId) {
    throw new StoreRefusal('chat belongs to another company', 'chat');
  }
  return chat;
}

async function chatIdFrom(context: ChatRouteContext | undefined): Promise<string | null> {
  try {
    const params = await context?.params;
    const raw = params?.chatId;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function wantsHiddenList(url: string): boolean {
  try {
    const value = new URL(url).searchParams.get('hidden');
    return value === 'true' || value === '1';
  } catch {
    return false;
  }
}

export function makeChatsHandlers(getDeps: () => ChatsDeps | null): ChatsHandlers {
  async function list(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const store = auth.deps.storeFor(auth.session, auth.accessToken);
      const all = sortChatsNewestFirst((await store.list()).map((chat) => assertOwn(auth.session, chat)));
      const hiddenWanted = wantsHiddenList(request.url);
      const chats = all.filter((chat) => chat.hidden === hiddenWanted);
      return jsonResponse({ ok: true, chats });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function create(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    for (const key of Object.keys(body)) {
      if (key === 'first_message' || key === 'title') continue;
      if (key === 'company_id') return badRequest('The company comes from the signed-in session.');
      return badRequest(`Unknown field ${key}.`);
    }
    let title: string;
    if (body.first_message !== undefined) {
      if (typeof body.first_message !== 'string') return badRequest('first_message must be text.');
      if (body.first_message.length > 20000) return badRequest('first_message is too long.');
      title = titleFromFirstMessage(body.first_message);
    } else if (body.title !== undefined) {
      if (typeof body.title !== 'string') return badRequest('title must be text.');
      const clean = normalizeChatTitle(body.title);
      if (clean === null) return badRequest('A chat title needs 1 to 200 characters.');
      title = clean;
    } else {
      title = titleFromFirstMessage('');
    }
    try {
      const store = auth.deps.storeFor(auth.session, auth.accessToken);
      const chat = assertOwn(auth.session, await store.create(title));
      return jsonResponse({ ok: true, chat }, 201);
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function get(request: Request, context: ChatRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const chatId = await chatIdFrom(context);
    if (!chatId) return chatNotFound();
    try {
      const store = auth.deps.storeFor(auth.session, auth.accessToken);
      const chat = assertOwn(auth.session, await store.get(chatId));
      return jsonResponse({ ok: true, chat });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function patch(request: Request, context: ChatRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const chatId = await chatIdFrom(context);
    if (!chatId) return chatNotFound();
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    const changes: { title?: string; hidden?: boolean } = {};
    for (const key of Object.keys(body)) {
      if (key === 'title' || key === 'hidden') continue;
      if (key === 'company_id') return badRequest('The company comes from the signed-in session.');
      return badRequest(`Unknown field ${key}.`);
    }
    if ('title' in body) {
      if (typeof body.title !== 'string') return badRequest('title must be text.');
      const clean = normalizeChatTitle(body.title);
      if (clean === null) return badRequest('A chat title needs 1 to 200 characters.');
      changes.title = clean;
    }
    if ('hidden' in body) {
      if (typeof body.hidden !== 'boolean') return badRequest('hidden must be true or false.');
      changes.hidden = body.hidden;
    }
    if (changes.title === undefined && changes.hidden === undefined) {
      return badRequest('Send a title or hidden.');
    }
    try {
      const store = auth.deps.storeFor(auth.session, auth.accessToken);
      const chat = assertOwn(auth.session, await store.update(chatId, changes));
      return jsonResponse({ ok: true, chat });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return { list, create, get, patch };
}
