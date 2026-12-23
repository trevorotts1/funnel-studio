// F88 — the dashboards routes (F88-A3 and F88-A4) and the one tile-data route
// the Results screen re-asks on every period or filter change (F88-A2).
//
// Every handler checks the session before anything else. The company always
// comes from the verified session, never from the request, and every read and
// write goes through F94's company-scoped store, so a dashboard of another
// company answers 404 and nothing is written. Save writes one dashboard record:
// POST for the starting Main, PATCH for a saved one.

import { z } from 'zod';
import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../lib/auth/supabase';
import { SupabaseSessionVerifier } from '../../../lib/auth/supabase-store';
import { ID_PATTERN } from '../../../lib/contract/common';
import { tileDataSchema } from '../../../lib/contract/tiles';
import { StoreRefusal, createStore, validateSession, type StoreSession } from '../../../lib/store';
import {
  MAX_TILES_PER_REQUEST,
  STARTING_TILES,
  connectTileDataSource,
  currentTileDataSource,
  dashboardLayoutSchema,
  dashboardNameSchema,
  dashboardSaveSchema,
  dashboardTileSchema,
  dashboardViewFromRow,
  layoutMatchesTiles,
  normalizeDashboardName,
  startingLayout,
  tileDataAnswerSchema,
  tileQueryItemSchema,
  type DashboardLayout,
  type DashboardTile,
  type DashboardView,
  type StoredDashboardRow,
  type TileDataSource,
} from '../../../lib/tiles';
import {
  buildTileEngineCommand,
  defaultTileDataSource,
  parseTileCommand,
  productionEngineTransport,
  type EngineCommandContext,
  type EngineCommandTransport,
} from './engine-command';

export type DashboardWrite = {
  dashboard_name?: string;
  layout?: DashboardLayout;
  tiles?: DashboardTile[];
};

export type DashboardsStore = {
  list(): Promise<DashboardView[]>;
  get(dashboardId: string): Promise<DashboardView>;
  create(input: { dashboard_name: string; layout: DashboardLayout; tiles: DashboardTile[] }): Promise<DashboardView>;
  update(dashboardId: string, patch: DashboardWrite): Promise<DashboardView>;
};

export type DashboardsDeps = {
  verifier: SessionVerifier;
  storeFor: (session: StoreSession) => DashboardsStore;
  tileSource?: TileDataSource | null;
  engineTransport?: EngineCommandTransport;
};

export type DashboardRouteContext = { params: Promise<{ dashboardId?: string | string[] }> };

export type DashboardsHandlers = {
  list: (request: Request) => Promise<Response>;
  create: (request: Request) => Promise<Response>;
  get: (request: Request, context: DashboardRouteContext) => Promise<Response>;
  patch: (request: Request, context: DashboardRouteContext) => Promise<Response>;
  tileData: (request: Request) => Promise<Response>;
  engineCommand: (request: Request) => Promise<Response>;
};

// F88/R3: the dashboards server starts with F71's tile-data source connected
// through F95's engine dispatcher, so every signed-in tile read asks the engine.
connectTileDataSource(defaultTileDataSource());

export function getDashboardsDeps(): DashboardsDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storeFor: (session) => makeSupabaseDashboardsStore(client, session),
    tileSource: currentTileDataSource() ?? defaultTileDataSource(),
  };
}

type DashClient = ReturnType<typeof createSupabaseAdminClient>;

function viewFromRow(row: StoredDashboardRow, rowId: string): DashboardView {
  try {
    return dashboardViewFromRow(row);
  } catch {
    throw new StoreRefusal('dashboard row is malformed', 'dashboard', rowId);
  }
}

// F94's company-scoped store for the dashboards table; the company and role
// come from the verified session on the server.
export function makeSupabaseDashboardsStore(client: DashClient, session: StoreSession): DashboardsStore {
  const bound = validateSession(session);
  const store = createStore(client, bound);
  return {
    async list() {
      const rows = await store.listDashboards();
      return rows.map((row) => viewFromRow(row as StoredDashboardRow, row.id));
    },
    async get(dashboardId) {
      const row = await store.getDashboard(dashboardId);
      return viewFromRow(row as StoredDashboardRow, row.id);
    },
    async create(input) {
      const row = await store.createDashboard({
        dashboard_name: input.dashboard_name,
        layout: input.layout as unknown as Record<string, unknown>,
        tiles: input.tiles,
      });
      return viewFromRow(row as StoredDashboardRow, row.id);
    },
    async update(dashboardId, patch) {
      const row = await store.updateDashboard(dashboardId, {
        ...(patch.dashboard_name !== undefined ? { dashboard_name: patch.dashboard_name } : {}),
        ...(patch.layout !== undefined ? { layout: patch.layout as unknown as Record<string, unknown> } : {}),
        ...(patch.tiles !== undefined ? { tiles: patch.tiles } : {}),
      });
      return viewFromRow(row as StoredDashboardRow, row.id);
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

function companyFromSession(): Response {
  return jsonResponse(
    { ok: false, refusal: 'company_from_session', message: 'The company comes from the signed-in session.' },
    400,
  );
}

function dashboardNotFound(): Response {
  return jsonResponse(
    { ok: false, refusal: 'dashboard_not_found', message: 'That dashboard is not in this company.' },
    404,
  );
}

function refusalResponse(error: unknown): Response {
  if (error instanceof StoreRefusal && error.entity === 'dashboard') {
    if (/company_id comes from the session/.test(error.message)) {
      return jsonResponse(
        { ok: false, refusal: 'company_from_session', message: 'The company comes from the signed-in session.' },
        400,
      );
    }
    if (/support sessions are read-only/.test(error.message)) {
      return jsonResponse({ ok: false, refusal: 'support_read_only', message: 'A support session can only read.' }, 403);
    }
    if (/duplicate key|unique/i.test(error.message)) {
      return jsonResponse(
        { ok: false, refusal: 'dashboard_name_taken', message: 'A dashboard with that name already exists.' },
        409,
      );
    }
    if (/belongs to another company|is not in this company|id is not valid/.test(error.message)) {
      return dashboardNotFound();
    }
    if (/must be|unknown field|malformed/.test(error.message)) return badRequest(error.message);
  }
  return jsonResponse(
    { ok: false, refusal: 'dashboards_unavailable', message: 'The dashboards could not be saved right now.' },
    500,
  );
}

type Authorised =
  | { ok: true; deps: DashboardsDeps; session: StoreSession }
  | { ok: false; response: Response };

async function authorise(request: Request, getDeps: () => DashboardsDeps | null): Promise<Authorised> {
  if (!readSessionHeader(request) && !readSessionCookieToken(request)) {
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
        { ok: false, refusal: 'dashboards_unavailable', message: 'The dashboards are not available right now.' },
        503,
      ),
    };
  }
  const verified = await requireSession(request, deps.verifier, { allowCookie: true });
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

async function dashboardIdFrom(context: DashboardRouteContext | undefined): Promise<string | null> {
  try {
    const params = await context?.params;
    const raw = params?.dashboardId;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) return null;
    return value;
  } catch {
    return null;
  }
}

type ParsedTiles =
  | { ok: true; layout?: DashboardLayout; tiles?: DashboardTile[] }
  | { ok: false; message: string };

function parseTilesAndLayout(body: Record<string, unknown>, required: boolean): ParsedTiles {
  const hasLayout = 'layout' in body;
  const hasTiles = 'tiles' in body;
  if (hasLayout !== hasTiles) return { ok: false, message: 'Send layout and tiles together.' };
  if (!hasLayout && !hasTiles) {
    if (!required) return { ok: true };
    return {
      ok: true,
      layout: { columns: 12, items: startingLayout(STARTING_TILES) },
      tiles: STARTING_TILES.map((tile) => ({ ...tile })),
    };
  }
  const layout = dashboardLayoutSchema.safeParse(body.layout);
  if (!layout.success) return { ok: false, message: 'The layout is not a 12-column grid layout.' };
  const tiles = z.array(dashboardTileSchema).safeParse(body.tiles);
  if (!tiles.success) return { ok: false, message: 'Every tile must be a checked tile request.' };
  if (!layoutMatchesTiles(layout.data, tiles.data)) {
    return { ok: false, message: 'Every tile needs exactly one layout item.' };
  }
  return { ok: true, layout: layout.data, tiles: tiles.data };
}

export function makeDashboardsHandlers(getDeps: () => DashboardsDeps | null): DashboardsHandlers {
  async function list(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    try {
      const dashboards = await auth.deps.storeFor(auth.session).list();
      return jsonResponse({ ok: true, dashboards });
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
      if (key === 'dashboard_name' || key === 'layout' || key === 'tiles') continue;
      if (key === 'company_id') return companyFromSession();
      return badRequest(`Unknown field ${key}.`);
    }
    if (typeof body.dashboard_name !== 'string') return badRequest('A dashboard name is needed.');
    const name = normalizeDashboardName(body.dashboard_name);
    if (name === null) return badRequest('A dashboard name needs 1 to 120 characters.');
    const parsed = parseTilesAndLayout(body, true);
    if (!parsed.ok) return badRequest(parsed.message);
    if (!parsed.layout || !parsed.tiles) return badRequest('The dashboard is not valid.');
    const candidate = dashboardSaveSchema.safeParse({ dashboard_name: name, layout: parsed.layout, tiles: parsed.tiles });
    if (!candidate.success) return badRequest('The dashboard is not valid.');
    try {
      const dashboard = await auth.deps
        .storeFor(auth.session)
        .create({ dashboard_name: name, layout: parsed.layout, tiles: parsed.tiles });
      return jsonResponse({ ok: true, dashboard }, 201);
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function get(request: Request, context: DashboardRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const dashboardId = await dashboardIdFrom(context);
    if (!dashboardId) return dashboardNotFound();
    try {
      const dashboard = await auth.deps.storeFor(auth.session).get(dashboardId);
      return jsonResponse({ ok: true, dashboard });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  async function patch(request: Request, context: DashboardRouteContext): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const dashboardId = await dashboardIdFrom(context);
    if (!dashboardId) return dashboardNotFound();
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    for (const key of Object.keys(body)) {
      if (key === 'dashboard_name' || key === 'layout' || key === 'tiles') continue;
      if (key === 'company_id') return companyFromSession();
      return badRequest(`Unknown field ${key}.`);
    }
    if (Object.keys(body).length === 0) return badRequest('Send a dashboard name, layout or tiles.');
    const write: DashboardWrite = {};
    if ('dashboard_name' in body) {
      if (typeof body.dashboard_name !== 'string') return badRequest('A dashboard name is needed.');
      const name = normalizeDashboardName(body.dashboard_name);
      if (name === null) return badRequest('A dashboard name needs 1 to 120 characters.');
      const checked = dashboardNameSchema.safeParse(name);
      if (!checked.success) return badRequest('A dashboard name needs 1 to 120 characters.');
      write.dashboard_name = checked.data;
    }
    const parsed = parseTilesAndLayout(body, false);
    if (!parsed.ok) return badRequest(parsed.message);
    if (parsed.layout) write.layout = parsed.layout;
    if (parsed.tiles) write.tiles = parsed.tiles;
    const candidate = dashboardSaveSchema.safeParse(write);
    if (!candidate.success) return badRequest('The dashboard is not valid.');
    try {
      const dashboard = await auth.deps.storeFor(auth.session).update(dashboardId, write);
      return jsonResponse({ ok: true, dashboard });
    } catch (error) {
      return refusalResponse(error);
    }
  }

  // POST /api/dashboards/tile-data: re-ask F71 for every tile with one period
  // and one filter, and return F71's answers unchanged.
  async function tileData(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const source = auth.deps.tileSource ?? null;
    if (!source) {
      return jsonResponse(
        { ok: false, refusal: 'tile_data_unavailable', message: 'The numbers are not available right now.' },
        503,
      );
    }
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    for (const key of Object.keys(body)) {
      if (key === 'queries') continue;
      if (key === 'company_id') return companyFromSession();
      return badRequest(`Unknown field ${key}.`);
    }
    const parsed = z
      .strictObject({ queries: z.array(tileQueryItemSchema).max(MAX_TILES_PER_REQUEST) })
      .safeParse(body);
    if (!parsed.success) return badRequest('Send the tile queries to ask for.');
    try {
      const scope = {
        company_id: auth.session.companyId,
        owner_id: auth.session.userId,
        origin: new URL(request.url).origin,
      };
      const tiles: Array<{ tile_id: string; data: unknown }> = [];
      for (const item of parsed.data.queries) {
        const raw = await source.tileData(item.query, scope);
        tiles.push(tileDataAnswerSchema.parse({ tile_id: item.tile_id, data: tileDataSchema.parse(raw) }));
      }
      return jsonResponse({ ok: true, tiles }, 200);
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'tile_data_unavailable', message: 'The numbers could not be loaded right now.' },
        502,
      );
    }
  }

  // POST /api/dashboards/engine: the browser's tile.request / tile.data door.
  // The signed-in company is added here and the command runs through F95.
  async function engineCommand(request: Request): Promise<Response> {
    const auth = await authorise(request, getDeps);
    if (!auth.ok) return auth.response;
    const body = await readJsonObject(request);
    if (!body) return badRequest('Send a JSON object.');
    for (const key of Object.keys(body)) {
      if (key === 'command') continue;
      if (key === 'company_id') return companyFromSession();
      return badRequest(`Unknown field ${key}.`);
    }
    const parsed = parseTileCommand(body.command);
    if (!parsed) return badRequest('Send a checked tile command.');
    const command = buildTileEngineCommand(parsed, {
      company_id: auth.session.companyId,
      owner_id: auth.session.userId,
    });
    const context: EngineCommandContext = { origin: new URL(request.url).origin };
    try {
      const transport = auth.deps.engineTransport ?? productionEngineTransport;
      const result = await transport(command, context);
      return jsonResponse(result, 200);
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'tile_data_unavailable', message: 'The numbers could not be loaded right now.' },
        502,
      );
    }
  }

  return { list, create, get, patch, tileData, engineCommand };
}
