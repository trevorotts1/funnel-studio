// F73 — the chat list's rules (S2): titles made from the first message by a
// plain rule, age groups by last activity, search over titles only, and the
// client calls to the chats route. The routes and their handlers live under
// app/api/chats/; F65's frame mounts the list through the chat-list slot.
//
// The server takes the company from the signed-in session and returns only
// that company's chats (F94's store), so search and grouping only ever see the
// signed-in company's rows.

import type { z } from 'zod';
import { chatSchema } from './contract/cloud';

export type ChatRecord = z.infer<typeof chatSchema>;
export type ChatGroupId = 'today' | 'last_30_days' | 'older';

export const CHATS_ROUTE = '/api/chats';
export const NEW_CHAT_HREF = '/c/new';
export const DEFAULT_CHAT_TITLE = 'New chat';
export const CHAT_TITLE_MAX = 60;
export const CHAT_TITLE_LIMIT = 200;
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export const CHAT_GROUPS: ReadonlyArray<{ id: ChatGroupId; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'last_30_days', label: 'Last 30 days' },
  { id: 'older', label: 'Older' },
];

export type ChatGroup = { id: ChatGroupId; label: string; chats: ChatRecord[] };

// One plain line: runs of whitespace (line breaks and tabs included) become
// one space and the ends are trimmed.
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

// A new chat is named after the first message by rule, never by a model: one
// plain line of at most 60 characters. A longer line is cut at the last whole
// word within 59 characters and ends with an ellipsis; with no whole word it
// is cut at 59 characters. An empty message gives the plain starter title.
export function titleFromFirstMessage(message: string): string {
  const clean = oneLine(message);
  if (clean.length === 0) return DEFAULT_CHAT_TITLE;
  if (clean.length <= CHAT_TITLE_MAX) return clean;
  let cut = clean.slice(0, CHAT_TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  cut = cut.replace(/[\s.,;:!?-]+$/, '');
  return `${cut || clean.slice(0, CHAT_TITLE_MAX - 1)}…`;
}

// A rename or a typed title: one plain line of 1 to 200 characters, or null
// to refuse it (the chats table's own limit).
export function normalizeChatTitle(value: string): string | null {
  const clean = oneLine(value);
  if (clean.length < 1 || clean.length > CHAT_TITLE_LIMIT) return null;
  return clean;
}

// Contract times are UTC to the second (docs/CONTRACT.md conventions).
export function contractTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error('chat time is not a valid time');
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function startOfUtcDay(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

// Today: same UTC day as now. Last 30 days: within thirty days of now and not
// today. Older: everything else.
export function chatAgeGroup(lastActivityAt: string, nowMs: number): ChatGroupId {
  const at = Date.parse(lastActivityAt);
  if (Number.isNaN(at)) return 'older';
  if (at >= startOfUtcDay(nowMs)) return 'today';
  if (at >= nowMs - THIRTY_DAYS_MS) return 'last_30_days';
  return 'older';
}

export function sortChatsNewestFirst(chats: readonly ChatRecord[]): ChatRecord[] {
  return [...chats].sort((a, b) => {
    const diff = Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at);
    if (diff !== 0) return diff;
    return a.chat_id < b.chat_id ? -1 : a.chat_id > b.chat_id ? 1 : 0;
  });
}

// Search filters titles as the owner types: plain case-insensitive substring,
// trimmed. Hidden chats are not part of the list.
export function filterChatsByTitle(chats: readonly ChatRecord[], query: string): ChatRecord[] {
  const needle = query.trim().toLowerCase();
  const visible = chats.filter((chat) => !chat.hidden);
  if (needle.length === 0) return visible;
  return visible.filter((chat) => chat.title.toLowerCase().includes(needle));
}

// Groups in the order Today, Last 30 days, Older; newest first inside each;
// a group with no chats is left out; hidden chats are left out.
export function groupChats(chats: readonly ChatRecord[], nowMs: number): ChatGroup[] {
  const buckets: Record<ChatGroupId, ChatRecord[]> = { today: [], last_30_days: [], older: [] };
  for (const chat of sortChatsNewestFirst(chats)) {
    if (chat.hidden) continue;
    buckets[chatAgeGroup(chat.last_activity_at, nowMs)].push(chat);
  }
  return CHAT_GROUPS.filter((group) => buckets[group.id].length > 0).map((group) => ({
    id: group.id,
    label: group.label,
    chats: buckets[group.id],
  }));
}

export function searchChats(chats: readonly ChatRecord[], query: string, nowMs: number): ChatGroup[] {
  return groupChats(filterChatsByTitle(chats, query), nowMs);
}

export type ChatRowLike = {
  id: string;
  company_id: string;
  title: string;
  state: string;
  last_activity_at: string;
  hidden: boolean;
  created_at: string;
};

// A stored chat row and its linked run ids, checked against the frozen chat
// shape of F64 (docs/CONTRACT.md section 6).
export function chatRecordFromRow(row: ChatRowLike, runIds: readonly string[]): ChatRecord {
  const title = oneLine(row.title);
  return chatSchema.parse({
    chat_id: row.id,
    company_id: row.company_id,
    title: title.length > 0 ? title : DEFAULT_CHAT_TITLE,
    state: row.state,
    last_activity_at: contractTime(row.last_activity_at),
    hidden: row.hidden,
    campaign_run_ids: [...runIds],
    created_at: contractTime(row.created_at),
  });
}

export function chatHref(chatId: string): string {
  return `/c/${encodeURIComponent(chatId)}`;
}

// shortcut: the app has no campaign board route yet; Open its campaign opens
// Pages filtered by the campaign until F113's board names its own address.
export function campaignHref(runId: string): string {
  return `/pages?campaign=${encodeURIComponent(runId)}`;
}

// ---------------------------------------------------------------------------
// Client calls to the chats route (browser side; never used by tests to reach
// a live service — the tests stand in for fetch).
// ---------------------------------------------------------------------------

export type ChatApiAnswer = {
  ok?: boolean;
  chat?: unknown;
  chats?: unknown;
  refusal?: string;
  message?: string;
};

export type NewChatInput = { first_message?: string; title?: string };

async function readAnswer(response: Response): Promise<ChatApiAnswer | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ChatApiAnswer) : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: ChatApiAnswer | null, fallback: string): Error {
  if (typeof data?.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function chatRequest(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// Visible chats for the list; hidden chats for Settings (where a hidden chat
// can be shown again with setChatHidden(chatId, false)).
export async function fetchChats(options: { hidden?: boolean } = {}): Promise<ChatRecord[]> {
  const path = options.hidden === true ? `${CHATS_ROUTE}?hidden=true` : CHATS_ROUTE;
  const response = await chatRequest('GET', path);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true || !Array.isArray(data.chats)) {
    throw answerError(response, data, 'The chats could not be loaded.');
  }
  return (data.chats as unknown[]).map((raw) => chatSchema.parse(raw));
}

export async function createChat(input: NewChatInput): Promise<ChatRecord> {
  const response = await chatRequest('POST', CHATS_ROUTE, input);
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The chat could not be started.');
  return chatSchema.parse(data.chat);
}

export async function renameChat(chatId: string, title: string): Promise<ChatRecord> {
  const response = await chatRequest('PATCH', `${CHATS_ROUTE}/${encodeURIComponent(chatId)}`, { title });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The chat could not be renamed.');
  return chatSchema.parse(data.chat);
}

export async function setChatHidden(chatId: string, hidden: boolean): Promise<ChatRecord> {
  const response = await chatRequest('PATCH', `${CHATS_ROUTE}/${encodeURIComponent(chatId)}`, { hidden });
  const data = await readAnswer(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'The chat could not be updated.');
  return chatSchema.parse(data.chat);
}
