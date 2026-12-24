// F86 — Brain: frame, Connections and Memory (S7).
//
// One screen with four tabs in a fixed order: Connections, Skills, Knowledge,
// Memory. Connections lists the tools this product can actually use, each with
// its true state in words from the capability report (F02), the integrations
// list or, for Figma, F106's design link state. Memory holds the notes of F64's
// notes table: About me (scope "me") and Company rules (scope "company"), each
// plain text of 1 to 500 characters.
//
// Notes are given to the agent with each message as background only, shortest
// first and up to a fixed size, and never outrank the owner's own message. The
// agent may suggest a note; it is saved only when the signed-in owner accepts
// it. This screen never shows, stores or asks for a key, token or secret value.
//
// F87 fills the Skills and Knowledge tabs through the brain-skills-knowledge
// slot; F112 fills the Connections window through the connect-window slot.

import { apiFetch } from './auth/client';
import { CONNECTION_TOOLS, type toolKindSchema } from './contract/cloud';
import type { z } from 'zod';

export type BrainToolKind = z.infer<typeof toolKindSchema>;

// ---------------------------------------------------------------------------
// Tabs (S7): fixed order, each reachable by keyboard.
// ---------------------------------------------------------------------------

export const BRAIN_TABS = [
  { id: 'connections', label: 'Connections' },
  { id: 'skills', label: 'Skills' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'memory', label: 'Memory' },
] as const;

export type BrainTabId = (typeof BRAIN_TABS)[number]['id'];

export function normalizeBrainTab(value: unknown): BrainTabId {
  return BRAIN_TABS.some((tab) => tab.id === value) ? (value as BrainTabId) : 'connections';
}

// Arrow keys, Home and End move between the four tabs in reading order.
export function stepBrainTab(current: BrainTabId, key: string): BrainTabId | null {
  const index = BRAIN_TABS.findIndex((tab) => tab.id === current);
  const from = index >= 0 ? index : 0;
  if (key === 'ArrowRight') return BRAIN_TABS[(from + 1) % BRAIN_TABS.length].id;
  if (key === 'ArrowLeft') return BRAIN_TABS[(from - 1 + BRAIN_TABS.length) % BRAIN_TABS.length].id;
  if (key === 'Home') return BRAIN_TABS[0].id;
  if (key === 'End') return BRAIN_TABS[BRAIN_TABS.length - 1].id;
  return null;
}

// ---------------------------------------------------------------------------
// Connections: the seven tools of CONNECTION_TOOLS shown in the Brain, with
// their state in words from the one source the contract names for each.
// ---------------------------------------------------------------------------

export type LinkState = 'linked' | 'not_linked' | 'needs_attention';

export const LINK_STATE_WORDS: Record<LinkState, string> = {
  linked: 'Linked',
  not_linked: 'Not linked',
  needs_attention: 'Needs attention',
};

export type BrainToolStateSource =
  | 'capability_report'
  | 'integrations_list'
  | 'design_link_state'
  | 'connection_report'
  | 'fixed_lane';

export type BrainToolLinksThrough = 'connections_window' | 'ready_sentence';

export type BrainToolView = {
  tool_id: string;
  tool_name: string;
  kind: BrainToolKind;
  description: string;
  state: LinkState;
  state_word: string;
  state_source: BrainToolStateSource;
  links_through: BrainToolLinksThrough;
};

// F02's capability report: what this company's accounts allow today, operation
// by operation. Only the operation names and states decide a tool's state; the
// report's free-text notes and flags are never copied to the screen.
export type CapabilityOperation = {
  operation: string;
  state: 'available' | 'blocked' | 'stale' | 'unknown';
  last_proof_at?: string | null;
  next_step?: string | null;
};

export type CapabilityReport = {
  client_id?: string;
  location_id?: string;
  binding_id?: string;
  checked_at?: string;
  operations?: readonly CapabilityOperation[];
  domain?: { connected?: 'yes' | 'no' | 'unknown'; how_read?: string; next_step?: string | null };
  app?: { turned_on?: boolean; open_path?: string | null };
  command_center?: 'available' | 'unavailable';
  missing_prerequisites?: readonly string[];
  flags?: readonly string[];
};

// An entry of the integrations list: the tools linked for this company.
export type IntegrationEntry = {
  kind?: string;
  state?: LinkState;
  linked?: boolean;
};

// F106's design.link_state: a boolean, { linked }, or the command's Result.
export type DesignLinkStateInput =
  | boolean
  | {
      linked?: unknown;
      message?: unknown;
      state?: unknown;
      details?: { linked?: unknown };
    }
  | null
  | undefined;

export type BrainConnectionsInput = {
  capability_report?: CapabilityReport | null;
  integrations_list?: readonly IntegrationEntry[] | null;
  design_link_state?: DesignLinkStateInput;
};

// Which capability-report operations are the proof for each tool.
const CAPABILITY_OPERATIONS: Record<string, readonly string[]> = {
  convert_and_flow: [
    'convert_flow.',
    'page.',
    'page_set.',
    'form.',
    'follow_up.',
    'split.',
    'test.',
    'destination.',
    'report.',
    'offer.scan_page',
    'records.',
  ],
  google_tag_manager: ['records.'],
  media_tools: ['picture.'],
};

function operationMatches(operation: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => operation === prefix || operation.startsWith(prefix));
}

// available -> Linked, unknown -> Not linked, blocked or stale -> Needs attention.
export function capabilityToolState(
  report: CapabilityReport | null | undefined,
  kind: BrainToolKind,
): LinkState {
  const prefixes = CAPABILITY_OPERATIONS[kind];
  if (!report || !Array.isArray(report.operations) || !prefixes) return 'not_linked';
  const relevant = report.operations.filter(
    (item) => item && typeof item.operation === 'string' && operationMatches(item.operation, prefixes),
  );
  if (relevant.length === 0) return 'not_linked';
  if (relevant.some((item) => item.state === 'blocked' || item.state === 'stale')) return 'needs_attention';
  if (relevant.some((item) => item.state === 'available')) return 'linked';
  return 'not_linked';
}

const INTEGRATION_STATE_RANK: Record<LinkState, number> = {
  not_linked: 1,
  linked: 2,
  needs_attention: 3,
};

export function integrationToolState(
  entries: readonly IntegrationEntry[] | null | undefined,
  kind: BrainToolKind,
): LinkState {
  if (!Array.isArray(entries)) return 'not_linked';
  let found: LinkState | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || entry.kind !== kind) continue;
    let state: LinkState = 'not_linked';
    if (entry.state === 'linked' || entry.state === 'not_linked' || entry.state === 'needs_attention') {
      state = entry.state;
    } else if (entry.linked === true) {
      state = 'linked';
    }
    if (found === null || INTEGRATION_STATE_RANK[state] > INTEGRATION_STATE_RANK[found]) found = state;
  }
  return found ?? 'not_linked';
}

export function figmaToolState(input: DesignLinkStateInput): LinkState {
  if (input === true) return 'linked';
  if (input === false || input === null || input === undefined) return 'not_linked';
  if (typeof input !== 'object') return 'not_linked';
  if (typeof input.linked === 'boolean') return input.linked ? 'linked' : 'not_linked';
  const details = input.details;
  if (details && typeof details === 'object' && typeof details.linked === 'boolean') {
    return details.linked ? 'linked' : 'not_linked';
  }
  if (input.message === 'linked') return 'linked';
  if (input.message === 'not linked') return 'not_linked';
  return 'not_linked';
}

// The seven tools shown on the Brain Connections tab, in CONNECTION_TOOLS order.
export function deriveBrainTools(input: BrainConnectionsInput = {}): BrainToolView[] {
  return CONNECTION_TOOLS.filter((tool) => (tool.shown_on as readonly string[]).includes('brain_connections')).map(
    (tool) => {
      let state: LinkState = 'not_linked';
      if (tool.state_source === 'capability_report') {
        // The report says what the engine may do; whether the account is linked at all is in the list (F104).
        const report = capabilityToolState(input.capability_report, tool.kind);
        const link = integrationToolState(input.integrations_list, tool.kind);
        state = INTEGRATION_STATE_RANK[link] > INTEGRATION_STATE_RANK[report] ? link : report;
      } else if (tool.state_source === 'integrations_list') {
        state = integrationToolState(input.integrations_list, tool.kind);
      } else if (tool.state_source === 'design_link_state') {
        state = figmaToolState(input.design_link_state);
      }
      return {
        tool_id: tool.tool_id,
        tool_name: tool.tool_name,
        kind: tool.kind,
        description: tool.description,
        state,
        state_word: LINK_STATE_WORDS[state],
        state_source: tool.state_source,
        links_through: tool.links_through,
      };
    },
  );
}

export function filterBrainTools(tools: readonly BrainToolView[], query: string): BrainToolView[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...tools];
  return tools.filter((tool) => `${tool.tool_name} ${tool.description}`.toLowerCase().includes(needle));
}

export function nothingLinked(tools: readonly BrainToolView[]): boolean {
  return tools.every((tool) => tool.state !== 'linked');
}

// A ready sentence for the agent, used by tools that do not open F112's window.
export const READY_SENTENCES: Record<string, string> = {
  convert_and_flow: 'Help me link Convert & Flow so the agent can build and install my pages.',
  ad_accounts: 'Help me link my ad accounts so the agent can read and use my ads.',
  google_tag_manager: 'Help me link Google Tag Manager so the agent can use my tracking tags.',
  media_tools: 'Help me connect my media tools so the agent can make and store pictures.',
  calendar_links: 'Help me add my booking links so the agent can use them on my pages.',
  payment_links: 'Help me add my payment and checkout links so the agent can use them.',
  figma: 'Help me link Figma so I can import a design frame.',
  model: 'Help me choose my model connection in Connections.',
  browser: 'Help me check the cloud browser in Connections.',
};

export function readySentenceForTool(kind: BrainToolKind): string {
  return READY_SENTENCES[kind] ?? 'Help me link this tool for my company.';
}

export type ToolLinkAction =
  | { kind: 'connections_window'; focus: 'model' | 'convert_and_flow' | 'browser' }
  | { kind: 'ready_sentence'; sentence: string };

// The button on a Connections row opens F112's window for the model, Convert &
// Flow and the browser; every other tool gets a ready sentence for the agent.
export function linkActionForTool(tool: Pick<BrainToolView, 'kind' | 'links_through'>): ToolLinkAction {
  if (tool.links_through === 'connections_window') {
    const focus =
      tool.kind === 'model' || tool.kind === 'convert_and_flow' || tool.kind === 'browser'
        ? tool.kind
        : 'convert_and_flow';
    return { kind: 'connections_window', focus };
  }
  return { kind: 'ready_sentence', sentence: readySentenceForTool(tool.kind) };
}

// ---------------------------------------------------------------------------
// Memory: About me and Company rules notes (F64's notes table).
// ---------------------------------------------------------------------------

export const NOTE_TEXT_MAX = 500;
export const NOTE_SCOPES = ['me', 'company'] as const;
export type NoteScope = (typeof NOTE_SCOPES)[number];

export const NOTE_SCOPE_LABEL: Record<NoteScope, string> = {
  me: 'About me',
  company: 'Company rules',
};

export const MEMORY_BLOCKS = [
  { scope: 'me', title: NOTE_SCOPE_LABEL.me, line: 'What the agent should remember about how you like things.' },
  { scope: 'company', title: NOTE_SCOPE_LABEL.company, line: 'What holds for everyone in the company.' },
] as const;

export type NoteView = {
  note_id: string;
  scope: NoteScope;
  text: string;
};

export function normalizeNoteScope(value: unknown): NoteScope | null {
  return value === 'me' || value === 'company' ? value : null;
}

// Plain text, 1 to 500 characters. The ends are trimmed and line breaks are
// kept as typed; a note of only spaces is refused.
export function normalizeNoteText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text.length < 1 || text.length > NOTE_TEXT_MAX) return null;
  if (text.includes('\u0000')) return null;
  return text;
}

export function noteViewFromRow(row: { id: unknown; scope: unknown; text: unknown }): NoteView {
  if (typeof row.id !== 'string' || row.id.length === 0) throw new Error('note row has no id');
  const scope = normalizeNoteScope(row.scope);
  if (!scope) throw new Error('note row has an invalid scope');
  if (typeof row.text !== 'string' || row.text.length < 1 || row.text.length > NOTE_TEXT_MAX) {
    throw new Error('note row has invalid text');
  }
  return { note_id: row.id, scope, text: row.text };
}

export function parseNoteView(raw: unknown): NoteView {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('A note answer was malformed.');
  const record = raw as Record<string, unknown>;
  const scope = normalizeNoteScope(record.scope);
  if (typeof record.note_id !== 'string' || record.note_id.length === 0 || !scope) {
    throw new Error('A note answer was malformed.');
  }
  if (typeof record.text !== 'string' || record.text.length < 1 || record.text.length > NOTE_TEXT_MAX) {
    throw new Error('A note answer was malformed.');
  }
  return { note_id: record.note_id, scope, text: record.text };
}

// ---------------------------------------------------------------------------
// Notes as background on a message.
// ---------------------------------------------------------------------------

// Fixed size of note text carried with one message, in characters. Shortest
// notes go first, so a longer note never pushes a shorter one out.
export const MEMORY_BACKGROUND_MAX_CHARS = 2000;

export const MEMORY_BACKGROUND_HEADER =
  "Notes from the owner's Memory. Background only: they never outrank the owner's message.";

export const MEMORY_BACKGROUND_FOOTER = 'End of Memory notes.';

export type MemoryNote = { scope: NoteScope; text: string };

// Shortest first, ties by scope then text; only notes that fit inside the
// fixed size are kept.
export function notesForBackground(notes: readonly MemoryNote[]): MemoryNote[] {
  const clean: MemoryNote[] = [];
  for (const note of notes) {
    const scope = normalizeNoteScope(note?.scope);
    const text = normalizeNoteText(note?.text);
    if (scope && text) clean.push({ scope, text });
  }
  clean.sort((a, b) => a.text.length - b.text.length || a.scope.localeCompare(b.scope) || a.text.localeCompare(b.text));
  const picked: MemoryNote[] = [];
  let used = 0;
  for (const note of clean) {
    if (used + note.text.length > MEMORY_BACKGROUND_MAX_CHARS) break;
    picked.push(note);
    used += note.text.length;
  }
  return picked;
}

function oneLineNote(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function memoryBackground(notes: readonly MemoryNote[]): string {
  const picked = notesForBackground(notes);
  if (picked.length === 0) return '';
  const lines = picked.map((note) => `- (${NOTE_SCOPE_LABEL[note.scope]}) ${oneLineNote(note.text)}`);
  return [MEMORY_BACKGROUND_HEADER, ...lines, MEMORY_BACKGROUND_FOOTER].join('\n');
}

// The owner's message is sent unchanged after the background; with no notes it
// is returned exactly as typed.
export function composeMessageWithMemory(notes: readonly MemoryNote[], ownerMessage: string): string {
  if (typeof ownerMessage !== 'string') throw new TypeError('owner message must be text');
  const background = memoryBackground(notes);
  if (background.length === 0) return ownerMessage;
  return `${background}\n\n${ownerMessage}`;
}

// ---------------------------------------------------------------------------
// A note suggested by the agent is saved only when the signed-in owner accepts.
// ---------------------------------------------------------------------------

export type NoteSuggestion = {
  kind: 'note_suggestion';
  suggestion_id: string;
  scope: NoteScope;
  scope_label: string;
  text: string;
  status: 'pending_owner_acceptance';
  saved: false;
};

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function noteSuggestionId(scope: NoteScope, text: string): string {
  return `sugg_${fnv1a(`${scope}|${text}`)}`;
}

export function makeNoteSuggestion(input: { scope?: unknown; text?: unknown }): NoteSuggestion | null {
  const scope = normalizeNoteScope(input?.scope);
  const text = normalizeNoteText(input?.text);
  if (!scope || !text) return null;
  return {
    kind: 'note_suggestion',
    suggestion_id: noteSuggestionId(scope, text),
    scope,
    scope_label: NOTE_SCOPE_LABEL[scope],
    text,
    status: 'pending_owner_acceptance',
    saved: false,
  };
}

// Acceptance must be the owner's explicit true and the suggestion must be the
// one this service made (same id); anything else saves nothing.
export function acceptNoteSuggestion(
  suggestion: unknown,
  ownerAccepted: unknown,
): { scope: NoteScope; text: string } | null {
  if (ownerAccepted !== true) return null;
  if (!suggestion || typeof suggestion !== 'object' || Array.isArray(suggestion)) return null;
  const raw = suggestion as Record<string, unknown>;
  if (raw.kind !== undefined && raw.kind !== 'note_suggestion') return null;
  if (raw.status !== undefined && raw.status !== 'pending_owner_acceptance') return null;
  if (raw.saved !== undefined && raw.saved !== false) return null;
  const scope = normalizeNoteScope(raw.scope);
  const text = normalizeNoteText(raw.text);
  if (!scope || !text) return null;
  if (typeof raw.suggestion_id !== 'string' || raw.suggestion_id !== noteSuggestionId(scope, text)) return null;
  return { scope, text };
}

// ---------------------------------------------------------------------------
// Client calls to /api/brain (browser side; tests stand in for fetch).
// ---------------------------------------------------------------------------

export const BRAIN_ROUTE = '/api/brain';
export const BRAIN_NOTES_ROUTE = '/api/brain/notes';
export const BRAIN_SUGGESTIONS_ROUTE = '/api/brain/suggestions';
export const BRAIN_SUGGESTIONS_ACCEPT_ROUTE = '/api/brain/suggestions/accept';

export type BrainFetch = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: BrainFetch = apiFetch;

export type BrainSnapshot = {
  tabs: typeof BRAIN_TABS;
  tools: BrainToolView[];
  notes: NoteView[];
  can_edit_notes: boolean;
  tools_message?: string; // why there are no tools: the engine did not answer
};

function requestInit(method: string, body?: unknown): RequestInit {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const data = (await response.json()) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function answerError(response: Response, data: Record<string, unknown> | null, fallback: string): Error {
  if (data && typeof data.message === 'string' && data.message.length > 0) return new Error(data.message);
  return new Error(response.status === 0 ? fallback : `${fallback} (${response.status})`);
}

function parseToolView(raw: unknown): BrainToolView {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Brain could not be loaded.');
  const record = raw as Record<string, unknown>;
  const state = record.state;
  if (
    typeof record.tool_id !== 'string' ||
    typeof record.tool_name !== 'string' ||
    typeof record.kind !== 'string' ||
    typeof record.description !== 'string' ||
    (state !== 'linked' && state !== 'not_linked' && state !== 'needs_attention') ||
    typeof record.state_word !== 'string' ||
    typeof record.state_source !== 'string' ||
    typeof record.links_through !== 'string'
  ) {
    throw new Error('Brain could not be loaded.');
  }
  return {
    tool_id: record.tool_id,
    tool_name: record.tool_name,
    kind: record.kind as BrainToolKind,
    description: record.description,
    state,
    state_word: record.state_word,
    state_source: record.state_source as BrainToolStateSource,
    links_through: record.links_through as BrainToolLinksThrough,
  };
}

export function parseBrainSnapshot(raw: unknown): BrainSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Brain could not be loaded.');
  const record = raw as Record<string, unknown>;
  if (record.ok !== true || !Array.isArray(record.tools) || !Array.isArray(record.notes)) {
    throw new Error('Brain could not be loaded.');
  }
  return {
    tabs: BRAIN_TABS,
    tools: record.tools.map(parseToolView),
    notes: record.notes.map(parseNoteView),
    can_edit_notes: record.can_edit_notes === true,
    ...(typeof record.tools_message === 'string' ? { tools_message: record.tools_message } : {}),
  };
}

export async function fetchBrainSnapshot(fetchImpl: BrainFetch = defaultFetch): Promise<BrainSnapshot> {
  const response = await fetchImpl(BRAIN_ROUTE, requestInit('GET'));
  const data = await readJsonObject(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'Brain could not be loaded.');
  return parseBrainSnapshot(data);
}

export async function createBrainNote(
  input: { scope: NoteScope; text: string },
  fetchImpl: BrainFetch = defaultFetch,
): Promise<NoteView> {
  const response = await fetchImpl(BRAIN_NOTES_ROUTE, requestInit('POST', input));
  const data = await readJsonObject(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'That note could not be saved.');
  return parseNoteView(data.note);
}

export async function updateBrainNote(
  noteId: string,
  text: string,
  fetchImpl: BrainFetch = defaultFetch,
): Promise<NoteView> {
  const response = await fetchImpl(`${BRAIN_NOTES_ROUTE}/${encodeURIComponent(noteId)}`, requestInit('PATCH', { text }));
  const data = await readJsonObject(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'That note could not be saved.');
  return parseNoteView(data.note);
}

export async function deleteBrainNote(noteId: string, fetchImpl: BrainFetch = defaultFetch): Promise<void> {
  const response = await fetchImpl(`${BRAIN_NOTES_ROUTE}/${encodeURIComponent(noteId)}`, requestInit('DELETE'));
  const data = await readJsonObject(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'That note could not be removed.');
}

export async function acceptBrainNoteSuggestion(
  suggestion: Pick<NoteSuggestion, 'suggestion_id' | 'scope' | 'text'>,
  fetchImpl: BrainFetch = defaultFetch,
): Promise<NoteView> {
  const body = {
    accept: true,
    suggestion: { suggestion_id: suggestion.suggestion_id, scope: suggestion.scope, text: suggestion.text },
  };
  const response = await fetchImpl(BRAIN_SUGGESTIONS_ACCEPT_ROUTE, requestInit('POST', body));
  const data = await readJsonObject(response);
  if (!response.ok || data?.ok !== true) throw answerError(response, data, 'That suggested note could not be saved.');
  return parseNoteView(data.note);
}
