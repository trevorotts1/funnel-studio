// R4 — browser suppliers for F89's Add tile window.
//
// run_command posts F64's `{ name, input }` tile commands to the dashboards
// engine route, which adds the signed-in company and runs them through F95.
// send_words uses F75's message path (POST /api/message, action "send") so the
// owner's words reach the agent as one turn, with the dashboard's name in them.

import { apiFetch } from '../../lib/auth/client';
import type { SendWords, SendWordsInput, TileCommandRunner } from '../../lib/tile-request';

export const TILE_ENGINE_ROUTE = '/api/dashboards/engine';
export const MESSAGE_ROUTE = '/api/message';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function messageOf(data: unknown, fallback: string): string {
  if (isRecord(data) && typeof data.message === 'string' && data.message.trim().length > 0) {
    return data.message;
  }
  return fallback;
}

export function makeTileCommandRunner(
  options: { route?: string; fetchImpl?: FetchLike } = {},
): TileCommandRunner {
  const route = options.route ?? TILE_ENGINE_ROUTE;
  const fetcher: FetchLike = options.fetchImpl ?? apiFetch;
  return async (command) => {
    if (!isRecord(command) || typeof command.name !== 'string' || command.name.length === 0) {
      return { ok: false, error: 'That tile command cannot be sent to the engine.' };
    }
    let response: Response;
    try {
      response = await fetcher(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ command: { name: command.name, input: command.input ?? {} } }),
      });
    } catch {
      throw new Error('The engine could not be reached right now.');
    }
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      if (isRecord(data) && (data.ok === false || typeof data.error === 'string')) return data;
      throw new Error(messageOf(data, 'The engine could not be reached right now.'));
    }
    if (!isRecord(data)) throw new Error('The engine did not answer.');
    return data;
  };
}

function newTileRequestKey(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const id =
    cryptoLike && typeof cryptoLike.randomUUID === 'function'
      ? cryptoLike.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `tile_${id.replace(/-/g, '')}`;
}

export function makeTileWordsSender(
  options: { route?: string; fetchImpl?: FetchLike } = {},
): SendWords {
  const route = options.route ?? MESSAGE_ROUTE;
  const fetcher: FetchLike = options.fetchImpl ?? apiFetch;
  return async (input: SendWordsInput) => {
    let response: Response;
    try {
      response = await fetcher(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          action: 'send',
          chat_id: input.chat_id,
          text: input.text,
          request_key: newTileRequestKey(),
          page_ref: null,
        }),
      });
    } catch {
      throw new Error('The words could not be sent to your agent.');
    }
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !isRecord(data) || data.ok !== true) {
      throw new Error(messageOf(data, 'The words could not be sent to your agent.'));
    }
    return data;
  };
}
