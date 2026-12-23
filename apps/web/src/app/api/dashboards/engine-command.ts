// R3/R4 — the Results tile commands' one door to F95's engine dispatcher.
//
// F89's tile commands keep F64's `{ name, input }` shape. On the server they
// become one full engine Command for the signed-in company and run through
// F95's Python command entry (engine/api/command.py, mounted as /api/command
// or named by UFA_ENGINE_COMMAND_URL). The company always comes from the
// verified session, never from a request body or the browser.

import { randomUUID } from 'node:crypto';
import { tileQuerySchema, tileRequestSchema } from '../../../lib/contract/tiles';
import {
  makeEngineTileDataSource,
  type TileDataSource,
  type TileSourceScope,
} from '../../../lib/tiles';
import type { TileEngineCommand } from '../../../lib/tile-request';

export const ENGINE_COMMAND_ROUTE = '/api/command';
export const ENGINE_COMMAND_ENV = 'UFA_ENGINE_COMMAND_URL';

export const TILE_ENGINE_ACTIONS = ['tile.data', 'tile.request'] as const;
export type TileEngineAction = (typeof TILE_ENGINE_ACTIONS)[number];

export type EngineCommand = {
  schema_version: '1.0';
  client_id: string;
  workspace_id: string;
  location_id: string;
  run_id: string;
  command_id: string;
  request_key: string;
  source_channel: 'command_line';
  principal: { kind: 'owner'; id: string };
  binding_id: string;
  action: TileEngineAction;
  target: { kind: 'campaign'; id: string };
  expected_revision: 0;
  inputs: Record<string, unknown>;
  approval_refs: [];
  origin: { door: 'app' };
};

export type EngineCommandContext = { origin?: string };
export type EngineCommandTransport = (command: EngineCommand, context?: EngineCommandContext) => Promise<unknown>;

export type ParsedTileCommand = { name: TileEngineAction; input: Record<string, unknown> };

export function isTileEngineAction(value: unknown): value is TileEngineAction {
  return value === 'tile.data' || value === 'tile.request';
}

// A tile command in F64's `{ name, input }` shape, checked against F71's
// catalogue before it is sent anywhere.
export function parseTileCommand(value: unknown): ParsedTileCommand | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'name' && key !== 'input')) return null;
  if (!isTileEngineAction(record.name)) return null;
  const parsed =
    record.name === 'tile.data' ? tileQuerySchema.safeParse(record.input) : tileRequestSchema.safeParse(record.input);
  if (!parsed.success) return null;
  return { name: record.name, input: parsed.data as Record<string, unknown> };
}

export function engineCommandEndpoint(origin?: string): string | null {
  const configured = process.env[ENGINE_COMMAND_ENV]?.trim();
  if (configured) return configured;
  const base = (
    process.env.APP_ADDRESS ??
    process.env.NEXT_PUBLIC_APP_URL ??
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : origin ?? '')
  ).trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}${ENGINE_COMMAND_ROUTE}`;
  } catch {
    return null;
  }
}

// The production transport: one POST of `{ command }` to F95's command entry,
// answer returned as F95 gave it (done Result or refusal).
export function makeEngineCommandTransport(
  options: { endpoint?: () => string | null; fetchImpl?: typeof fetch } = {},
): EngineCommandTransport {
  return async (command, context = {}) => {
    const endpoint = options.endpoint ? options.endpoint() : engineCommandEndpoint(context.origin);
    if (!endpoint) throw new Error('The engine command address is not set.');
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ company_id: command.client_id, command }),
    });
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) return data;
    throw new Error(response.ok ? 'The engine did not answer.' : 'The engine could not be reached right now.');
  };
}

export const productionEngineTransport: EngineCommandTransport = makeEngineCommandTransport();

// One engine Command for the signed-in company. F95's dispatcher checks the
// full Command shape; workspace, location and binding are the app's own
// company scope (F71 resolves a campaign's own location from its record), and
// tile reads span the company, so the company id is the run unless a run is
// named.
export function buildTileEngineCommand(
  command: ParsedTileCommand,
  scope: { company_id: string; owner_id?: string | null; run_id?: string | null },
): EngineCommand {
  const runId = scope.run_id ?? scope.company_id;
  const ownerId = scope.owner_id ?? scope.company_id;
  return {
    schema_version: '1.0',
    client_id: scope.company_id,
    workspace_id: scope.company_id,
    location_id: scope.company_id,
    run_id: runId,
    command_id: `cmd_${randomUUID()}`,
    request_key: `cmd_${randomUUID()}`,
    source_channel: 'command_line',
    principal: { kind: 'owner', id: ownerId },
    binding_id: scope.company_id,
    action: command.name,
    target: { kind: 'campaign', id: runId },
    expected_revision: 0,
    inputs: command.input,
    approval_refs: [],
    origin: { door: 'app' },
  };
}

// The real TileDataSource: every tile read runs F71's tile.data through F95
// for the signed-in company.
export function makeF95TileDataSource(transport: EngineCommandTransport = productionEngineTransport): TileDataSource {
  return makeEngineTileDataSource(async (command: TileEngineCommand, scope?: TileSourceScope) => {
    if (!scope?.company_id) throw new Error('A signed-in company is needed for the tile numbers.');
    const parsed = parseTileCommand(command);
    if (!parsed) throw new Error('That is not a tile command.');
    const engineCommand = buildTileEngineCommand(parsed, {
      company_id: scope.company_id,
      owner_id: scope.owner_id,
      run_id: scope.run_id,
    });
    return transport(engineCommand, { origin: scope.origin });
  });
}

let defaultSource: TileDataSource | null = null;

export function defaultTileDataSource(): TileDataSource {
  defaultSource ??= makeF95TileDataSource();
  return defaultSource;
}
