// R4 — browser suppliers for F89's Add tile window.
//
// run_command posts F64's `{ name, input }` tile commands to the dashboards
// engine route, which adds the signed-in company and runs them through F95.
// send_words uses F75's message path (POST /api/message, action "send") so the
// owner's words reach the agent as one turn, with the dashboard's name in them,
// then reads that conversation until the tile request card comes back.

import { apiFetch } from '../../lib/auth/client';
import type { SendWords, SendWordsInput, TileCommandRunner } from '../../lib/tile-request';
import type { ThreadView } from '../thread/view';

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

export const NO_TILE_FROM_AGENT =
  'Your agent finished without a tile request. Its answer is in your conversations.';
// The conversation screen reads at the same pace.
const REPLY_POLL_MS = 3000;
const MAX_FAILED_READS = 5;

// The chat's tile request card once the agent's turn stored one. Null when the
// turn waits on the owner, whose answer belongs in the conversation.
async function readTileCard(
  fetcher: FetchLike,
  route: string,
  chatId: string,
  pollMs: number,
): Promise<{ card_kind: string; content: unknown } | null> {
  let failed = 0;
  for (;;) {
    let view: ThreadView | null = null;
    try {
      const response = await fetcher(`${route}?chat_id=${encodeURIComponent(chatId)}`, {
        headers: { accept: 'application/json' },
      });
      const data: unknown = await response.json();
      if (response.ok && isRecord(data) && data.ok === true && isRecord(data.view)) view = data.view as ThreadView;
    } catch {
      view = null;
    }
    if (view) {
      failed = 0;
      const card = view.events.filter((event) => event.kind === 'card' && event.card_kind === 'tile_request').at(-1);
      if (card) return { card_kind: 'tile_request', content: card.card };
      if (!view.working) throw new Error(view.notice ?? NO_TILE_FROM_AGENT);
      if (view.active_job?.state === 'waiting') return null;
    } else {
      failed += 1;
      if (failed >= MAX_FAILED_READS) throw new Error("Your agent's answer could not be read right now.");
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export function makeTileWordsSender(
  options: { route?: string; fetchImpl?: FetchLike; pollMs?: number } = {},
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
    const chatId = isRecord(data.chat) ? data.chat.chat_id : null;
    if (typeof chatId !== 'string') return data;
    return (await readTileCard(fetcher, route, chatId, options.pollMs ?? REPLY_POLL_MS)) ?? data;
  };
}
