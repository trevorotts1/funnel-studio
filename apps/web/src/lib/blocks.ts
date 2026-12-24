// F82 — sections and pictures: move, add, delete and restyle (S6).
//
// Every button here sends one no-model engine command through the dispatcher
// handed in by the host: F67 for the six section actions and F68 for picture
// style and swap (docs/CONTRACT.md section 2). Each command is made against the
// revision on screen and the named block; the page then shows the revision the
// engine returns. Nothing here writes page copy: asking the agent puts a
// position and a ready sentence into the conversation box, and sending is left
// to the owner. No command here makes anything live.

import {
  APP_COMMANDS,
  BLOCK_KIND_LABELS,
  appCommandSchema,
  idSchema,
  type AppCommand,
  type Block,
  type BlockMap,
} from './contract';

// ---------------------------------------------------------------------------
// Command names, labels and the words the bars use
// ---------------------------------------------------------------------------

export type SectionAction = 'up' | 'down' | 'copy' | 'hide' | 'show' | 'delete';
export type PictureDirection = 'previous' | 'next';
export type F82StyleProperty = 'corner' | 'fit' | 'opacity' | 'visible';
export const FIT_VALUES = ['fill the box', 'fit inside it'] as const;
export type FitValue = (typeof FIT_VALUES)[number];
export type FitState = FitValue | 'mixed';

export const SECTION_COMMANDS: Record<SectionAction, string> = {
  up: 'page.move_section_up',
  down: 'page.move_section_down',
  copy: 'page.copy_section',
  hide: 'page.hide_section',
  show: 'page.show_section',
  delete: 'page.delete_section',
};

export const STYLE_COMMAND = 'page.set_style';
export const SWAP_COMMAND = 'page.swap_picture';

// The only commands this piece ever sends. Every one changes a page, needs no
// model, and writes a new revision with its undo point in the engine (F67, F68).
export const F82_COMMAND_NAMES = [
  'page.move_section_up',
  'page.move_section_down',
  'page.copy_section',
  'page.hide_section',
  'page.show_section',
  'page.delete_section',
  STYLE_COMMAND,
  SWAP_COMMAND,
] as const;

export const F82_STYLE_PROPERTIES: readonly F82StyleProperty[] = ['corner', 'fit', 'opacity', 'visible'];
export const CORNER_RANGE = { min: 0, max: 48 } as const;
export const OPACITY_RANGE = { min: 10, max: 100 } as const;

export const CORNER_MESSAGE = 'Corner must be a whole number from 0 to 48.';
export const OPACITY_MESSAGE = 'Opacity must be a whole number from 10 to 100.';
export const FIT_MESSAGE = 'Fit must be "fill the box" or "fit inside it".';
export const VISIBLE_MESSAGE = 'Show or hide needs true or false.';
export const STYLE_MESSAGE = 'That picture setting is not offered here.';
export const SWAP_MESSAGE = 'Choose a picture from the media library.';
export const SECTION_MESSAGE = 'That section action is not valid.';
export const NO_EDIT_MESSAGE = 'Editing is not available here.';
export const ENGINE_DOWN_MESSAGE = 'The engine could not be reached.';
export const ENGINE_REFUSED_MESSAGE = 'The engine refused that change.';

export const ASK_SENTENCE_PREFIX = 'Write a new section here';

export const BLOCK_TEXT = {
  section_toolbar: 'Section actions',
  picture_toolbar: 'Picture actions',
  up: 'Move section up',
  down: 'Move section down',
  change: 'Change section with the agent',
  delete: 'Delete section',
  more: 'More section actions',
  copy_section: 'Copy section',
  hide_section: 'Hide section',
  show_section: 'Show section',
  delete_question: 'Delete this section?',
  delete_confirm: 'Delete section',
  cancel: 'Cancel',
  new_section: 'New section',
  ask_agent_write: 'Ask the agent to write one here',
  copy_section_above: 'Copy the section above',
  hide_picture: 'Hide picture',
  show_picture: 'Show picture',
  show_short: 'Show',
  hide_short: 'Hide',
  corner: 'Corner',
  corner_input: 'Corner radius',
  apply_corner: 'Apply corner',
  fit: 'Fit',
  fit_input: 'Picture fit',
  fit_mixed_label: 'Mixed',
  apply: 'Apply',
  opacity: 'Opacity',
  opacity_input: 'Opacity',
  apply_opacity: 'Apply opacity',
  swap_picture: 'Swap picture',
  previous_picture: 'Previous picture',
  next_picture: 'Next picture',
  close_bar: 'Close picture bar',
  swap_title: 'Swap picture',
  media_library: 'Media library',
  use_picture: 'Use this picture',
  swapping: 'Swapping...',
  no_media: 'No pictures in the media library yet.',
  no_media_note: 'Pictures the agent makes appear here.',
  loading_media: 'Loading pictures',
  working: 'Working...',
  put_in_box: 'Put in the agent box.',
  no_agent_box: 'The agent box is not connected here.',
  no_position: 'That section position is not in the page map.',
  no_section: 'That section is not in the page map.',
} as const;

// ---------------------------------------------------------------------------
// Answering a command: the engine's Result shapes (F67, F68, F95)
// ---------------------------------------------------------------------------

export type BlockCommandRunner = (command: AppCommand) => Promise<unknown> | unknown;

export type SenderResult = {
  ok: boolean;
  sent: boolean;
  revision: number | null;
  message: string;
  failure_code: string | null;
  observed_version: number | null;
  description: string | null;
};

export type CommandBuild = { ok: true; command: AppCommand } | { ok: false; message: string };

type CommandAnswer = Omit<SenderResult, 'sent'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

function refusal(message: string): SenderResult {
  return {
    ok: false,
    sent: false,
    revision: null,
    message,
    failure_code: null,
    observed_version: null,
    description: null,
  };
}

// The engine may answer directly or through F95's cloud wrapper. A refusal is
// `state: "refused" | "failed"` or `ok: false`; the engine's own message is
// shown as it is.
export function interpretCommandAnswer(answer: unknown): CommandAnswer {
  if (!isRecord(answer)) {
    return {
      ok: false,
      revision: null,
      message: 'The engine did not answer.',
      failure_code: null,
      observed_version: null,
      description: null,
    };
  }
  const inner = isRecord(answer.result) ? answer.result : null;
  const details = isRecord(answer.details) ? answer.details : inner && isRecord(inner.details) ? inner.details : null;
  const state = cleanString(answer.state) ?? cleanString(inner?.state);
  const refused =
    state === 'refused' || state === 'failed' || state === 'blocked' || answer.ok === false || inner?.ok === false;
  const message =
    cleanString(answer.message) ??
    cleanString(inner?.message) ??
    cleanString(details?.message) ??
    cleanString(answer.reason) ??
    cleanString(inner?.reason);
  if (refused) {
    return {
      ok: false,
      revision: null,
      message: message ?? ENGINE_REFUSED_MESSAGE,
      failure_code:
        cleanString(answer.failure_code) ??
        cleanString(inner?.failure_code) ??
        cleanString(details?.failure_code),
      observed_version:
        positiveInt(answer.observed_version) ??
        positiveInt(inner?.observed_version) ??
        positiveInt(details?.observed_version),
      description: cleanString(details?.description) ?? cleanString(answer.description),
    };
  }
  const revision =
    positiveInt(details?.revision) ??
    positiveInt(details?.observed_version) ??
    positiveInt(answer.revision) ??
    positiveInt(inner?.revision) ??
    positiveInt(answer.observed_version);
  return {
    ok: true,
    revision,
    message: message ?? (revision !== null ? `Revision ${revision}` : 'Saved'),
    failure_code: null,
    observed_version: null,
    description: cleanString(details?.description) ?? cleanString(answer.description),
  };
}

// ---------------------------------------------------------------------------
// Building and sending commands (F82-A1, F82-A2, F82-A5)
// ---------------------------------------------------------------------------

export type PageTarget = { page_ref: string; revision: number; block_id: string };

const ALLOWED_COMMAND_SET = new Set<string>(F82_COMMAND_NAMES);

export function validateBlockCommand(candidate: unknown): CommandBuild {
  if (!isRecord(candidate)) return { ok: false, message: SECTION_MESSAGE };
  const name = candidate.name;
  if (typeof name !== 'string' || !ALLOWED_COMMAND_SET.has(name)) {
    return { ok: false, message: 'Only section and picture changes are sent from here.' };
  }
  const parsed = appCommandSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, message: 'That change is not valid for this block.' };
  return { ok: true, command: parsed.data as AppCommand };
}

export function buildSectionCommand(action: SectionAction, target: PageTarget): CommandBuild {
  if (!(action in SECTION_COMMANDS)) return { ok: false, message: SECTION_MESSAGE };
  const candidate = {
    name: SECTION_COMMANDS[action],
    input: { page: target.page_ref, revision: target.revision, block_id: target.block_id },
  };
  const parsed = appCommandSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, message: SECTION_MESSAGE };
  return { ok: true, command: parsed.data as AppCommand };
}

export type StyleCheck = { ok: true; value: number | boolean | FitValue } | { ok: false; message: string };

export function checkStyleValue(property: F82StyleProperty, value: unknown): StyleCheck {
  switch (property) {
    case 'corner':
      return typeof value === 'number' && Number.isInteger(value) && value >= CORNER_RANGE.min && value <= CORNER_RANGE.max
        ? { ok: true, value }
        : { ok: false, message: CORNER_MESSAGE };
    case 'opacity':
      return typeof value === 'number' && Number.isInteger(value) && value >= OPACITY_RANGE.min && value <= OPACITY_RANGE.max
        ? { ok: true, value }
        : { ok: false, message: OPACITY_MESSAGE };
    case 'fit':
      return typeof value === 'string' && (FIT_VALUES as readonly string[]).includes(value)
        ? { ok: true, value: value as FitValue }
        : { ok: false, message: FIT_MESSAGE };
    case 'visible':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false, message: VISIBLE_MESSAGE };
    default:
      return { ok: false, message: STYLE_MESSAGE };
  }
}

export function buildStyleCommand(target: PageTarget, property: F82StyleProperty, value: unknown): CommandBuild {
  if (!F82_STYLE_PROPERTIES.includes(property)) return { ok: false, message: STYLE_MESSAGE };
  const checked = checkStyleValue(property, value);
  if (!checked.ok) return { ok: false, message: checked.message };
  const candidate = {
    name: STYLE_COMMAND,
    input: {
      page: target.page_ref,
      revision: target.revision,
      block_id: target.block_id,
      property,
      value: checked.value,
    },
  };
  const parsed = appCommandSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, message: STYLE_MESSAGE };
  return { ok: true, command: parsed.data as AppCommand };
}

export function buildSwapPictureCommand(target: PageTarget, media_ref: string): CommandBuild {
  const ref = idSchema.safeParse(media_ref);
  if (!ref.success) return { ok: false, message: SWAP_MESSAGE };
  const candidate = {
    name: SWAP_COMMAND,
    input: { page: target.page_ref, revision: target.revision, block_id: target.block_id, media_ref: ref.data },
  };
  const parsed = appCommandSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, message: SWAP_MESSAGE };
  return { ok: true, command: parsed.data as AppCommand };
}

export async function dispatchBlockCommand(
  run_command: BlockCommandRunner | undefined,
  candidate: unknown,
): Promise<SenderResult> {
  const checked = validateBlockCommand(candidate);
  if (!checked.ok) return refusal(checked.message);
  if (typeof run_command !== 'function') return refusal(NO_EDIT_MESSAGE);
  let answer: unknown;
  try {
    answer = await run_command(checked.command);
  } catch {
    return { ...refusal(ENGINE_DOWN_MESSAGE), sent: true };
  }
  return { ...interpretCommandAnswer(answer), sent: true };
}

export async function sendSectionAction(
  action: SectionAction,
  target: PageTarget,
  run_command?: BlockCommandRunner,
): Promise<SenderResult> {
  const built = buildSectionCommand(action, target);
  if (!built.ok) return refusal(built.message);
  return dispatchBlockCommand(run_command, built.command);
}

// Delete asks once: without confirmation nothing is built and nothing is sent.
export async function confirmSectionDelete(
  confirmed: boolean,
  target: PageTarget,
  run_command?: BlockCommandRunner,
): Promise<SenderResult> {
  if (!confirmed) return refusal('Delete was not confirmed.');
  return sendSectionAction('delete', target, run_command);
}

export async function sendStyleChange(
  target: PageTarget,
  property: F82StyleProperty,
  value: unknown,
  run_command?: BlockCommandRunner,
): Promise<SenderResult> {
  const built = buildStyleCommand(target, property, value);
  if (!built.ok) return refusal(built.message);
  return dispatchBlockCommand(run_command, built.command);
}

export async function sendSwapPicture(
  target: PageTarget,
  media_ref: string,
  run_command?: BlockCommandRunner,
): Promise<SenderResult> {
  const built = buildSwapPictureCommand(target, media_ref);
  if (!built.ok) return refusal(built.message);
  return dispatchBlockCommand(run_command, built.command);
}

// ---------------------------------------------------------------------------
// Typed input: a value outside the contract's range cannot be applied
// ---------------------------------------------------------------------------

export function parseCornerInput(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= CORNER_RANGE.min && value <= CORNER_RANGE.max ? value : null;
}

export function parseOpacityInput(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= OPACITY_RANGE.min && value <= OPACITY_RANGE.max ? value : null;
}

export function normalizeFit(input: unknown): FitState {
  if (typeof input === 'string' && (FIT_VALUES as readonly string[]).includes(input)) return input as FitValue;
  return 'mixed';
}

// ---------------------------------------------------------------------------
// The block map: sections, pictures and the gaps between sections
// ---------------------------------------------------------------------------

export function findBlock(block_map: BlockMap, block_id: string | null): Block | null {
  if (block_id === null) return null;
  return block_map.blocks.find((block) => block.block_id === block_id) ?? null;
}

export function sectionBlocks(block_map: BlockMap): Block[] {
  return block_map.blocks
    .filter((block) => block.kind === 'section' && block.parent_id === null)
    .sort((a, b) => a.start - b.start);
}

export function pictureBlocks(block_map: BlockMap): Block[] {
  return block_map.blocks.filter((block) => block.kind === 'picture').sort((a, b) => a.start - b.start);
}

export type SectionSelection = {
  block: Block;
  index: number;
  total: number;
  can_up: boolean;
  can_down: boolean;
};

export function selectedSection(block_map: BlockMap, block_id: string | null): SectionSelection | null {
  if (block_id === null) return null;
  const list = sectionBlocks(block_map);
  const index = list.findIndex((block) => block.block_id === block_id);
  if (index < 0) return null;
  return {
    block: list[index],
    index,
    total: list.length,
    can_up: index > 0,
    can_down: index < list.length - 1,
  };
}

export type PictureSelection = {
  block: Block;
  index: number;
  total: number;
  has_previous: boolean;
  has_next: boolean;
};

export function selectedPicture(block_map: BlockMap, block_id: string | null): PictureSelection | null {
  if (block_id === null) return null;
  const list = pictureBlocks(block_map);
  const index = list.findIndex((block) => block.block_id === block_id);
  if (index < 0) return null;
  return {
    block: list[index],
    index,
    total: list.length,
    has_previous: index > 0,
    has_next: index < list.length - 1,
  };
}

// The two arrows only move the selection; they never send a command.
export function stepPictureSelection(
  block_map: BlockMap,
  selected_block_id: string | null,
  direction: PictureDirection,
  on_select_block?: (block_id: string | null) => void,
): { block_id: string | null; moved: boolean } {
  const list = pictureBlocks(block_map);
  const index = list.findIndex((block) => block.block_id === selected_block_id);
  if (index < 0) return { block_id: selected_block_id, moved: false };
  const nextIndex = direction === 'previous' ? index - 1 : index + 1;
  if (nextIndex < 0 || nextIndex >= list.length) return { block_id: selected_block_id, moved: false };
  const next = list[nextIndex].block_id;
  on_select_block?.(next);
  return { block_id: next, moved: true };
}

export type SectionGap = {
  index: number;
  after_block_id: string | null;
  before_block_id: string | null;
  label: string;
  can_copy_above: boolean;
};

// One add button before the first section, on every line between two sections,
// and after the last. Each carries a position the agent can act on.
export function sectionGaps(block_map: BlockMap): SectionGap[] {
  const list = sectionBlocks(block_map);
  const total = list.length;
  const gaps: SectionGap[] = [];
  for (let index = 0; index <= total; index += 1) {
    const after = index > 0 ? list[index - 1].block_id : null;
    const before = index < total ? list[index].block_id : null;
    let label: string;
    if (total === 0) label = 'at the start of the page';
    else if (index === 0) label = `before section 1 of ${total}`;
    else if (index === total) label = `after section ${total} of ${total}`;
    else label = `between section ${index} and section ${index + 1} of ${total}`;
    gaps.push({
      index,
      after_block_id: after,
      before_block_id: before,
      label,
      can_copy_above: after !== null,
    });
  }
  return gaps;
}

// ---------------------------------------------------------------------------
// Asking the agent: a position and a ready sentence, never page copy
// ---------------------------------------------------------------------------

export type AgentPosition = {
  page_ref: string;
  revision: number;
  index: number;
  total_sections: number;
  after_block_id: string | null;
  before_block_id: string | null;
};

export type AgentEntry = {
  kind: 'write_section' | 'change_section';
  page_ref: string;
  revision: number;
  chip: string;
  sentence: string;
  position?: AgentPosition;
  point_and_tell?: {
    page_ref: string;
    revision: number;
    block_id: string;
    block_kind: string;
  };
};

// The agent's box sits outside the editor, so an entry reaches it as a window
// event. The box takes it by calling preventDefault; with no box on screen this
// throws and the bar says the box is not connected.
export const AGENT_ENTRY_EVENT = 'fs82-agent-entry';

export function announceAgentEntry(entry: AgentEntry): void {
  const untaken = window.dispatchEvent(new CustomEvent(AGENT_ENTRY_EVENT, { detail: entry, cancelable: true }));
  if (untaken) throw new Error('No agent box is on screen.');
}

export type AgentDelivery = { entry: AgentEntry | null; delivered: boolean; sent: false };

export function deliverAgentEntry(entry: AgentEntry, on_agent_entry?: (entry: AgentEntry) => void): AgentDelivery {
  if (typeof on_agent_entry !== 'function') return { entry, delivered: false, sent: false };
  try {
    on_agent_entry(entry);
    return { entry, delivered: true, sent: false };
  } catch {
    return { entry, delivered: false, sent: false };
  }
}

export function askAgentForGap(
  block_map: BlockMap,
  gap_index: number,
  page_ref: string,
  revision: number,
  on_agent_entry?: (entry: AgentEntry) => void,
): AgentDelivery {
  const gap = sectionGaps(block_map).find((item) => item.index === gap_index) ?? null;
  if (!gap) return { entry: null, delivered: false, sent: false };
  const sentence =
    gap.after_block_id === null && gap.before_block_id === null
      ? `Write the first section of this page (page ${page_ref}, revision ${revision}).`
      : `${ASK_SENTENCE_PREFIX}, ${gap.label} (page ${page_ref}, revision ${revision}).`;
  const entry: AgentEntry = {
    kind: 'write_section',
    page_ref,
    revision,
    chip: `${page_ref} · New section ${gap.label}`,
    sentence,
    position: {
      page_ref,
      revision,
      index: gap.index,
      total_sections: sectionBlocks(block_map).length,
      after_block_id: gap.after_block_id,
      before_block_id: gap.before_block_id,
    },
  };
  return deliverAgentEntry(entry, on_agent_entry);
}

export function pointAndTellRequest(
  block_map: BlockMap,
  block_id: string,
  page_ref: string,
  revision: number,
): AgentEntry | null {
  const block = findBlock(block_map, block_id);
  if (!block) return null;
  const kindLabel = BLOCK_KIND_LABELS[block.kind];
  let order: string | null = null;
  if (block.kind === 'section') {
    const selection = selectedSection(block_map, block_id);
    if (selection) order = `Section ${selection.index + 1} of ${selection.total}`;
  } else if (block.kind === 'picture') {
    const selection = selectedPicture(block_map, block_id);
    if (selection) order = `Picture ${selection.index + 1} of ${selection.total}`;
  }
  const parts = [page_ref, order ?? kindLabel, block_id].filter(Boolean);
  return {
    kind: 'change_section',
    page_ref,
    revision,
    chip: parts.join(' · '),
    sentence: '',
    point_and_tell: { page_ref, revision, block_id, block_kind: block.kind },
  };
}

// ---------------------------------------------------------------------------
// The media library window (F14 through an injected loader)
// ---------------------------------------------------------------------------

export type MediaItem = {
  media_ref: string;
  caption: string | null;
  picture_url: string | null;
  width: number | null;
  height: number | null;
};

function safeMediaUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  if (value.startsWith('/')) {
    if (value.startsWith('//') || value.includes('..') || value.includes('\\') || value.includes(':')) return null;
    return value;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function positiveSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

export function usableMediaItems(raw: unknown): MediaItem[] {
  if (!Array.isArray(raw)) return [];
  const out: MediaItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const ref = idSchema.safeParse(item.media_ref ?? item.media_id ?? item.id);
    if (!ref.success || seen.has(ref.data)) continue;
    const caption = cleanString(item.caption) ?? cleanString(item.name);
    const url = safeMediaUrl(item.picture_url ?? item.url ?? item.src);
    seen.add(ref.data);
    out.push({
      media_ref: ref.data,
      caption: caption ? caption.slice(0, 300) : null,
      picture_url: url,
      width: positiveSize(item.width),
      height: positiveSize(item.height),
    });
  }
  return out;
}

export type MediaLoadResult = { ok: true; items: MediaItem[] } | { ok: false; message: string };

export async function loadMediaLibrary(
  load_media?: () => Promise<readonly unknown[]> | readonly unknown[],
): Promise<MediaLoadResult> {
  if (typeof load_media !== 'function') return { ok: true, items: [] };
  try {
    return { ok: true, items: usableMediaItems(await load_media()) };
  } catch {
    return { ok: false, message: 'The media library could not be loaded.' };
  }
}

// ---------------------------------------------------------------------------
// Picture style state and the bar's state machine
// ---------------------------------------------------------------------------

export type PictureStyleInput = {
  fit?: FitState;
  corner?: number | null;
  opacity?: number | null;
  hidden?: boolean;
};

export type PictureDefaults = {
  fit: FitState;
  corner_text: string;
  opacity_text: string;
  applied_corner: number | null;
  applied_opacity: number | null;
  hidden: boolean;
};

export function pictureDefaultsFor(
  style?: PictureStyleInput,
  hidden_block_ids?: readonly string[],
  block_id?: string | null,
): PictureDefaults {
  const fit = normalizeFit(style?.fit);
  const corner =
    typeof style?.corner === 'number' && Number.isInteger(style.corner) && style.corner >= CORNER_RANGE.min && style.corner <= CORNER_RANGE.max
      ? style.corner
      : null;
  const opacity =
    typeof style?.opacity === 'number' && Number.isInteger(style.opacity) && style.opacity >= OPACITY_RANGE.min && style.opacity <= OPACITY_RANGE.max
      ? style.opacity
      : null;
  const hidden = Boolean(style?.hidden) || Boolean(block_id && hidden_block_ids?.includes(block_id));
  return {
    fit,
    corner_text: corner === null ? '' : String(corner),
    opacity_text: opacity === null ? '' : String(opacity),
    applied_corner: corner,
    applied_opacity: opacity,
    hidden,
  };
}

export type BlocksState = {
  shown_revision: number;
  selected_block_id: string | null;
  more_open: boolean;
  gap_menu: number | null;
  delete_confirm: boolean;
  swap_open: boolean;
  swap_choice: string | null;
  busy: string | null;
  error: string | null;
  notice: string | null;
  fit: FitState;
  corner_text: string;
  opacity_text: string;
  applied_corner: number | null;
  applied_opacity: number | null;
  hidden_pictures: readonly string[];
};

export type BlocksAction =
  | { type: 'set_revision'; revision: number }
  | { type: 'select'; block_id: string | null; defaults: PictureDefaults }
  | { type: 'escape' }
  | { type: 'open_more' }
  | { type: 'open_gap_menu'; index: number }
  | { type: 'close_gap_menu' }
  | { type: 'request_delete' }
  | { type: 'cancel_delete' }
  | { type: 'open_swap' }
  | { type: 'close_swap' }
  | { type: 'choose_swap'; media_ref: string }
  | { type: 'set_corner_text'; text: string }
  | { type: 'set_opacity_text'; text: string }
  | { type: 'local_error'; message: string }
  | { type: 'feedback'; kind: 'notice' | 'error'; message: string }
  | { type: 'start'; action: string }
  | { type: 'section_done'; action: SectionAction; block_id: string; revision: number | null; message: string }
  | {
      type: 'style_done';
      property: F82StyleProperty;
      block_id: string;
      value: unknown;
      revision: number | null;
      message: string;
    }
  | { type: 'swap_done'; revision: number | null; message: string }
  | { type: 'refused'; message: string };

export function makeInitialBlocksState(input: {
  revision: number;
  selected_block_id?: string | null;
  defaults?: Partial<PictureDefaults>;
  initial_state?: Partial<BlocksState>;
}): BlocksState {
  const selected = input.selected_block_id ?? null;
  const given = input.defaults;
  const fallback = pictureDefaultsFor();
  const corner =
    typeof given?.applied_corner === 'number' &&
    Number.isInteger(given.applied_corner) &&
    given.applied_corner >= CORNER_RANGE.min &&
    given.applied_corner <= CORNER_RANGE.max
      ? given.applied_corner
      : fallback.applied_corner;
  const opacity =
    typeof given?.applied_opacity === 'number' &&
    Number.isInteger(given.applied_opacity) &&
    given.applied_opacity >= OPACITY_RANGE.min &&
    given.applied_opacity <= OPACITY_RANGE.max
      ? given.applied_opacity
      : fallback.applied_opacity;
  const defaults: PictureDefaults = {
    fit: normalizeFit(given?.fit),
    corner_text: given?.corner_text ?? (corner === null ? '' : String(corner)),
    opacity_text: given?.opacity_text ?? (opacity === null ? '' : String(opacity)),
    applied_corner: corner,
    applied_opacity: opacity,
    hidden: Boolean(given?.hidden),
  };
  const base: BlocksState = {
    shown_revision: input.revision,
    selected_block_id: selected,
    more_open: false,
    gap_menu: null,
    delete_confirm: false,
    swap_open: false,
    swap_choice: null,
    busy: null,
    error: null,
    notice: null,
    fit: defaults.fit,
    corner_text: defaults.corner_text,
    opacity_text: defaults.opacity_text,
    applied_corner: defaults.applied_corner,
    applied_opacity: defaults.applied_opacity,
    hidden_pictures: defaults.hidden && selected !== null ? [selected] : [],
  };
  if (!input.initial_state) return base;
  const overrides = Object.fromEntries(
    Object.entries(input.initial_state).filter(([, value]) => value !== undefined),
  ) as Partial<BlocksState>;
  return {
    ...base,
    ...overrides,
    fit: overrides.fit !== undefined ? normalizeFit(overrides.fit) : base.fit,
    hidden_pictures: overrides.hidden_pictures !== undefined ? [...overrides.hidden_pictures] : base.hidden_pictures,
  };
}

function noticeFor(revision: number | null, message: string): string {
  return message.trim().length > 0 ? message : revision !== null ? `Revision ${revision}` : 'Saved';
}

function withHidden(list: readonly string[], block_id: string, hidden: boolean): readonly string[] {
  const rest = list.filter((id) => id !== block_id);
  return hidden ? [...rest, block_id] : rest;
}

export function blocksReducer(state: BlocksState, action: BlocksAction): BlocksState {
  switch (action.type) {
    case 'set_revision':
      if (!positiveInt(action.revision) || action.revision === state.shown_revision) return state;
      return { ...state, shown_revision: action.revision };
    case 'select': {
      const preserve = action.block_id !== null && state.hidden_pictures.includes(action.block_id);
      const hidden = withHidden(state.hidden_pictures, action.block_id ?? '', action.defaults.hidden || preserve);
      return {
        ...state,
        selected_block_id: action.block_id,
        more_open: false,
        gap_menu: null,
        delete_confirm: false,
        swap_open: false,
        swap_choice: null,
        error: null,
        fit: action.defaults.fit,
        corner_text: action.defaults.corner_text,
        opacity_text: action.defaults.opacity_text,
        applied_corner: action.defaults.applied_corner,
        applied_opacity: action.defaults.applied_opacity,
        hidden_pictures: action.block_id === null ? state.hidden_pictures : hidden,
      };
    }
    case 'escape':
      if (state.busy !== null) return state;
      if (state.more_open) return { ...state, more_open: false };
      if (state.gap_menu !== null) return { ...state, gap_menu: null };
      if (state.delete_confirm) return { ...state, delete_confirm: false };
      if (state.swap_open) return { ...state, swap_open: false, swap_choice: null };
      if (state.selected_block_id !== null) return { ...state, selected_block_id: null };
      return state;
    case 'open_more':
      if (state.busy !== null) return state;
      return { ...state, more_open: !state.more_open, gap_menu: null, delete_confirm: false };
    case 'open_gap_menu':
      if (state.busy !== null) return state;
      return {
        ...state,
        gap_menu: state.gap_menu === action.index ? null : action.index,
        more_open: false,
        delete_confirm: false,
      };
    case 'close_gap_menu':
      return state.gap_menu === null ? state : { ...state, gap_menu: null };
    case 'request_delete':
      if (state.busy !== null) return state;
      return { ...state, delete_confirm: true, more_open: false, gap_menu: null };
    case 'cancel_delete':
      return state.delete_confirm ? { ...state, delete_confirm: false } : state;
    case 'open_swap':
      if (state.busy !== null) return state;
      return { ...state, swap_open: true, swap_choice: null, more_open: false, gap_menu: null, error: null };
    case 'close_swap':
      if (state.busy !== null) return state;
      return state.swap_open ? { ...state, swap_open: false, swap_choice: null } : state;
    case 'choose_swap':
      if (state.busy !== null || !state.swap_open) return state;
      return { ...state, swap_choice: action.media_ref };
    case 'set_corner_text':
      return { ...state, corner_text: action.text, error: null };
    case 'set_opacity_text':
      return { ...state, opacity_text: action.text, error: null };
    case 'local_error':
      return { ...state, error: action.message, notice: null };
    case 'feedback':
      return {
        ...state,
        error: action.kind === 'error' ? action.message : null,
        notice: action.kind === 'notice' ? action.message : null,
      };
    case 'start':
      if (state.busy !== null) return state;
      return { ...state, busy: action.action, error: null, notice: null };
    case 'section_done': {
      const selected =
        action.action === 'delete' && state.selected_block_id === action.block_id ? null : state.selected_block_id;
      return {
        ...state,
        shown_revision: action.revision ?? state.shown_revision,
        selected_block_id: selected,
        busy: null,
        error: null,
        notice: noticeFor(action.revision, action.message),
        more_open: false,
        gap_menu: null,
        delete_confirm: false,
      };
    }
    case 'style_done': {
      const revision = action.revision ?? state.shown_revision;
      let next: BlocksState = {
        ...state,
        shown_revision: revision,
        busy: null,
        error: null,
        notice: noticeFor(action.revision, action.message),
        more_open: false,
      };
      if (action.property === 'visible' && typeof action.value === 'boolean') {
        // The style value is `visible`, so hidden is its opposite.
        next = { ...next, hidden_pictures: withHidden(next.hidden_pictures, action.block_id, action.value === false) };
      }
      if (action.block_id !== next.selected_block_id) return next;
      if (action.property === 'fit') return { ...next, fit: normalizeFit(action.value) };
      if (action.property === 'corner') {
        const value = typeof action.value === 'number' ? action.value : null;
        return { ...next, applied_corner: value, corner_text: value === null ? '' : String(value) };
      }
      if (action.property === 'opacity') {
        const value = typeof action.value === 'number' ? action.value : null;
        return { ...next, applied_opacity: value, opacity_text: value === null ? '' : String(value) };
      }
      return next;
    }
    case 'swap_done':
      return {
        ...state,
        shown_revision: action.revision ?? state.shown_revision,
        busy: null,
        error: null,
        notice: noticeFor(action.revision, action.message),
        swap_open: false,
        swap_choice: null,
        more_open: false,
      };
    case 'refused':
      return {
        ...state,
        busy: null,
        error: action.message,
        notice: null,
        more_open: false,
        gap_menu: null,
        delete_confirm: false,
        swap_open: false,
        swap_choice: null,
      };
    default:
      return state;
  }
}

// The command specs behind F82's buttons, for the contract check in the tests.
export function f82CommandSpecs() {
  return F82_COMMAND_NAMES.map((name) => APP_COMMANDS.find((spec) => spec.name === name) ?? null);
}
