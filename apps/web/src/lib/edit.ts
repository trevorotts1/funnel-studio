// F81 — word changes and the text bar, sent as engine commands (no model).
//
// A word change on a run is one phase one page.change_text command (F39's
// frozen inputs), with the run's exact offset in the stored HTML and the raw
// old words that sit there. Each text bar control is one page.set_style
// command (F68) with a property and value from F64's fixed list. A refused
// change shows the reason and the current text and changes nothing on screen.

import { z } from 'zod';
import { ID_PATTERN, idSchema, revisionSchema } from './contract/common';
import { styleChangeSchema, stylePropertySchema } from './contract/commands';
import { blockMapSchema, type Block, type BlockMap } from './contract/blocks';
import { blockAttributes, charCount, decodeEntities } from './select';

export const WORD_CHANGE_ACTION = 'page.change_text';
export const SET_STYLE_ACTION = 'page.set_style';

export const TEXT_SIZE_VALUES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl'] as const;
export const ALIGNMENT_VALUES = ['left', 'centre', 'right'] as const;
export const BOOL_STYLE_PROPERTIES = ['bold', 'italic', 'underline', 'strike_through'] as const;
export const TEXT_BAR_PROPERTIES = [
  'text_size',
  'bold',
  'italic',
  'underline',
  'strike_through',
  'alignment',
  'colour',
  'link',
] as const;

export type TextSize = (typeof TEXT_SIZE_VALUES)[number];
export type Alignment = (typeof ALIGNMENT_VALUES)[number];
export type BoolStyleProperty = (typeof BOOL_STYLE_PROPERTIES)[number];
export type TextBarProperty = (typeof TEXT_BAR_PROPERTIES)[number];
export type StyleProperty = z.infer<typeof stylePropertySchema>;
export type StyleValue = string | number | boolean;

export type StyleControlSpec =
  | { property: 'text_size'; kind: 'choice'; label: string; values: readonly TextSize[] }
  | { property: BoolStyleProperty; kind: 'toggle'; label: string }
  | { property: 'alignment'; kind: 'choice'; label: string; values: readonly Alignment[] }
  | { property: 'colour'; kind: 'palette'; label: string }
  | { property: 'link'; kind: 'link'; label: string };

export const TEXT_BAR_CONTROLS: readonly StyleControlSpec[] = [
  { property: 'text_size', kind: 'choice', label: 'Text size', values: TEXT_SIZE_VALUES },
  { property: 'bold', kind: 'toggle', label: 'Bold' },
  { property: 'italic', kind: 'toggle', label: 'Italic' },
  { property: 'underline', kind: 'toggle', label: 'Underline' },
  { property: 'strike_through', kind: 'toggle', label: 'Strike-through' },
  { property: 'alignment', kind: 'choice', label: 'Alignment', values: ALIGNMENT_VALUES },
  { property: 'colour', kind: 'palette', label: 'Colour' },
  { property: 'link', kind: 'link', label: 'Link' },
];

export const TEXT_BAR_LABEL = 'Text formatting';
export const LINK_INPUT_LABEL = 'Link address';
export const SET_LINK_LABEL = 'Set link';
export const CURRENT_TEXT_LABEL = 'Current text';

// ---------------------------------------------------------------------------
// The engine command shapes. run_command is the one dispatch door F95 gives
// the editor; each change is exactly one command.
// ---------------------------------------------------------------------------

export type PageTarget = { kind: 'page'; id: string };

export type WordChangeInputs = {
  page_key: string;
  version: string;
  revision: number;
  offset: number;
  old_text: string;
  new_text: string;
};

export type StyleInputs = {
  page: string;
  revision: number;
  block_id: string;
  property: StyleProperty;
  value: StyleValue;
};

export type EditorCommand = {
  action: typeof WORD_CHANGE_ACTION | typeof SET_STYLE_ACTION;
  inputs: Record<string, unknown>;
  run_id: string;
  target: PageTarget;
  expected_revision: number;
};

export type RunCommand = (command: EditorCommand) => Promise<unknown> | unknown;

export const wordChangeInputsSchema = z.strictObject({
  page_key: idSchema,
  version: idSchema,
  revision: revisionSchema,
  offset: z.number().int().min(0),
  old_text: z.string().min(1).max(5000),
  new_text: z.string().min(1).max(5000),
});

// "<run id>:<page key>:<version>", the page id F39 and F68 split the same way.
export function splitPageRef(pageRef: string): { run_id: string; page_key: string; version: string } | null {
  if (typeof pageRef !== 'string' || pageRef.length === 0) return null;
  const parts = pageRef.split(':');
  if (parts.length < 3) return null;
  const version = parts[parts.length - 1];
  const pageKey = parts[parts.length - 2];
  const runId = parts.slice(0, -2).join(':');
  if (!ID_PATTERN.test(runId) || !ID_PATTERN.test(pageKey) || !ID_PATTERN.test(version)) return null;
  return { run_id: runId, page_key: pageKey, version };
}

// Builds the one F39 command for one run of a text block. The offset is the
// run's position in the stored HTML, taken from the block map; old_text is the
// raw source words that sit there; new_text is the typed plain words.
export function wordChangeCommandFor(input: {
  page_ref: string;
  revision: number;
  block_map: BlockMap;
  block_id: string;
  offset: number;
  old_text: string;
  new_text: string;
}): { ok: true; command: EditorCommand } | { ok: false; reason: string } {
  const page = splitPageRef(input.page_ref);
  if (!page) return { ok: false, reason: 'This page address cannot be edited.' };
  const map = blockMapSchema.safeParse(input.block_map);
  if (!map.success) return { ok: false, reason: 'The block map of this page is not readable.' };
  const block = map.data.blocks.find((entry) => entry.block_id === input.block_id);
  if (!block) return { ok: false, reason: 'That block is not on this revision of the page.' };
  if (input.offset < block.start || input.offset >= block.end) {
    return { ok: false, reason: 'That word position is not inside the block.' };
  }
  if (input.old_text.length === 0 || input.offset + charCount(input.old_text) > block.end) {
    return { ok: false, reason: 'The old words do not sit inside the block.' };
  }
  if (input.new_text.length === 0) {
    return { ok: false, reason: 'Type some words before leaving the block.' };
  }
  const inputs: WordChangeInputs = {
    page_key: page.page_key,
    version: page.version,
    revision: input.revision,
    offset: input.offset,
    old_text: input.old_text,
    new_text: input.new_text,
  };
  const parsed = wordChangeInputsSchema.safeParse(inputs);
  if (!parsed.success) return { ok: false, reason: 'That word change is not in the shape the engine reads.' };
  return {
    ok: true,
    command: {
      action: WORD_CHANGE_ACTION,
      inputs: { ...parsed.data },
      run_id: page.run_id,
      target: { kind: 'page', id: input.page_ref },
      expected_revision: input.revision,
    },
  };
}

export function styleCommandFor(input: {
  page_ref: string;
  revision: number;
  block_id: string;
  property: string;
  value: unknown;
  palette?: readonly string[];
}): { ok: true; command: EditorCommand; inputs: StyleInputs } | { ok: false; reason: string } {
  const page = splitPageRef(input.page_ref);
  if (!page) return { ok: false, reason: 'This page address cannot be edited.' };
  if (!(TEXT_BAR_PROPERTIES as readonly string[]).includes(input.property)) {
    return { ok: false, reason: 'That style is not on the text bar.' };
  }
  if (input.property === 'colour') {
    if (typeof input.value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(input.value)) {
      return { ok: false, reason: 'A colour is a 6-digit hex colour.' };
    }
    if (input.palette !== undefined && !input.palette.some((entry) => entry.toLowerCase() === (input.value as string).toLowerCase())) {
      return { ok: false, reason: "That colour is not in this page's palette." };
    }
  }
  if (input.property === 'link') {
    const value = typeof input.value === 'string' ? input.value : '';
    if (value.trim().length === 0) return { ok: false, reason: 'Type a link address first.' };
    if (/\s/.test(value)) return { ok: false, reason: 'A link address has no spaces.' };
  }
  const candidate = {
    page: input.page_ref,
    revision: input.revision,
    block_id: input.block_id,
    property: input.property,
    value: input.value,
  };
  const parsed = styleChangeSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, reason: 'That style is not one the engine accepts.' };
  }
  const inputs = parsed.data as StyleInputs;
  return {
    ok: true,
    inputs,
    command: {
      action: SET_STYLE_ACTION,
      inputs: { ...inputs },
      run_id: page.run_id,
      target: { kind: 'page', id: input.page_ref },
      expected_revision: input.revision,
    },
  };
}

export function toggleStyleValue(property: BoolStyleProperty, current: boolean | undefined): boolean {
  return !(current === true);
}

// ---------------------------------------------------------------------------
// Engine answers: F39/F68 Results or a wrapped route answer.
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(text: unknown, fallback: string): string {
  if (typeof text !== 'string') return fallback;
  const line = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > 0 ? line.slice(0, 300) : fallback;
}

export type ParsedAnswer = {
  refused: boolean;
  reason: string | null;
  current_text: string | null;
  revision: number | null;
  message: string | null;
};

function textField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    if (typeof record[key] === 'string') return record[key] as string;
  }
  return null;
}

function revisionField(record: Record<string, unknown>): number | null {
  const raw = record.revision ?? record.observed_version;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) return raw;
  return null;
}

export function parseEngineAnswer(answer: unknown): ParsedAnswer {
  if (!isRecord(answer)) {
    return { refused: true, reason: 'The engine gave no answer.', current_text: null, revision: null, message: null };
  }
  let record = answer;
  if (!('state' in record) && isRecord(record.result)) record = record.result;
  const details = isRecord(record.details) ? record.details : {};
  const state = record.state;
  const refused =
    record.ok === false ||
    state === 'refused' ||
    state === 'failed' ||
    state === 'error' ||
    (record.refusal !== undefined && record.ok !== true);
  const reason = refused
    ? oneLine(
        record.message ?? details.message ?? record.reason ?? record.refusal,
        'That change was refused. Nothing was changed.',
      )
    : null;
  const currentText =
    textField(details, ['current_text', 'current_words', 'current']) ??
    textField(record, ['current_text', 'current_words']);
  const revision = revisionField(details) ?? revisionField(record);
  return {
    refused,
    reason,
    current_text: currentText,
    revision,
    message: typeof record.message === 'string' ? record.message : null,
  };
}

// ---------------------------------------------------------------------------
// Running one change; a failure is a real refusal, never a silent write.
// ---------------------------------------------------------------------------

export type WordChangeRequest = {
  page_ref: string;
  revision: number;
  block_map: BlockMap;
  block_id: string;
  offset: number;
  old_text: string;
  old_display: string;
  new_text: string;
};

export type WordChangeOutcome = {
  ok: boolean;
  sent: boolean;
  command: EditorCommand | null;
  reason: string | null;
  current_text: string | null;
  revision: number | null;
};

export async function requestWordChange(
  request: WordChangeRequest,
  deps: { run_command?: RunCommand } = {},
): Promise<WordChangeOutcome> {
  const currentFallback = request.old_display || decodeEntities(request.old_text);
  const built = wordChangeCommandFor(request);
  if (!built.ok) {
    return { ok: false, sent: false, command: null, reason: built.reason, current_text: currentFallback, revision: null };
  }
  if (!deps.run_command) {
    return {
      ok: false,
      sent: false,
      command: built.command,
      reason: 'Words can only be changed through the page engine.',
      current_text: currentFallback,
      revision: null,
    };
  }
  let answer: unknown;
  try {
    answer = await deps.run_command(built.command);
  } catch (error) {
    return {
      ok: false,
      sent: true,
      command: built.command,
      reason: oneLine(error instanceof Error ? error.message : '', 'That change could not be sent.'),
      current_text: currentFallback,
      revision: null,
    };
  }
  const parsed = parseEngineAnswer(answer);
  if (parsed.refused) {
    return {
      ok: false,
      sent: true,
      command: built.command,
      reason: parsed.reason ?? 'That change was refused. Nothing was changed.',
      current_text: parsed.current_text ?? currentFallback,
      revision: parsed.revision,
    };
  }
  return {
    ok: true,
    sent: true,
    command: built.command,
    reason: null,
    current_text: null,
    revision: parsed.revision,
  };
}

export type StyleChangeRequest = {
  page_ref: string;
  revision: number;
  block_id: string;
  property: string;
  value: unknown;
  palette?: readonly string[];
};

export type StyleChangeOutcome = {
  ok: boolean;
  sent: boolean;
  command: EditorCommand | null;
  inputs: StyleInputs | null;
  reason: string | null;
  revision: number | null;
};

export async function requestStyleChange(
  request: StyleChangeRequest,
  deps: { run_command?: RunCommand } = {},
): Promise<StyleChangeOutcome> {
  const built = styleCommandFor(request);
  if (!built.ok) {
    return { ok: false, sent: false, command: null, inputs: null, reason: built.reason, revision: null };
  }
  if (!deps.run_command) {
    return {
      ok: false,
      sent: false,
      command: built.command,
      inputs: built.inputs,
      reason: 'Styles can only be changed through the page engine.',
      revision: null,
    };
  }
  let answer: unknown;
  try {
    answer = await deps.run_command(built.command);
  } catch (error) {
    return {
      ok: false,
      sent: true,
      command: built.command,
      inputs: built.inputs,
      reason: oneLine(error instanceof Error ? error.message : '', 'That style could not be sent.'),
      revision: null,
    };
  }
  const parsed = parseEngineAnswer(answer);
  if (parsed.refused) {
    return {
      ok: false,
      sent: true,
      command: built.command,
      inputs: built.inputs,
      reason: parsed.reason ?? 'That style was refused. Nothing was changed.',
      revision: parsed.revision,
    };
  }
  return { ok: true, sent: true, command: built.command, inputs: built.inputs, reason: null, revision: parsed.revision };
}

// ---------------------------------------------------------------------------
// The editor state on the app side: selection, the run being typed in, the
// styles the engine has accepted, and the last refused change.
// ---------------------------------------------------------------------------

export type AppliedStyle = Partial<{
  text_size: TextSize;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike_through: boolean;
  alignment: Alignment;
  colour: string;
  link: string;
}>;

// The engine's own rule for a page's colours (F68), so a colour offered here is
// one it takes: every colour in the page's CSS, and the brand's.
export function pagePalette(html: string, brandColours: readonly string[] = []): string[] {
  const css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>|\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .join('\n');
  const found = new Set<string>();
  for (const [, long, short, ...rgb] of css.matchAll(
    /#(?:([0-9a-f]{6})|([0-9a-f]{3}))(?![0-9a-f])|rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\b/gi,
  )) {
    if (long) found.add(`#${long.toLowerCase()}`);
    else if (short) found.add(`#${short.toLowerCase().replace(/./g, '$&$&')}`);
    else if (rgb.every((part) => Number(part) <= 255)) {
      found.add(`#${rgb.map((part) => Number(part).toString(16).padStart(2, '0')).join('')}`);
    }
  }
  return [...new Set([...found, ...brandColours.map((colour) => colour.toLowerCase())])];
}

// How the engine writes each text size (F68's TEXT_SCALE_VARS and TEXT_SCALE_REM).
const STORED_TEXT_SIZES: Record<string, TextSize> = {
  'var(--sl-text-small)': 'xs', '0.75rem': 'xs',
  'var(--sl-text-body)': 'sm', '0.875rem': 'sm',
  'var(--sl-text-lead)': 'md', '1rem': 'md',
  'var(--sl-text-subheading)': 'lg', '1.25rem': 'lg',
  'var(--sl-text-heading)': 'xl', '1.5rem': 'xl',
  'var(--sl-text-opening)': '2xl', '2rem': '2xl',
};

// The styles the engine has written on a block's own tag in this revision.
export function storedBlockStyle(html: string, block: Block): AppliedStyle {
  const css: Record<string, string> = {};
  for (const part of decodeEntities(blockAttributes(html, block).style ?? '').split(';')) {
    const at = part.indexOf(':');
    if (at > 0) css[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim().toLowerCase();
  }
  const style: AppliedStyle = {};
  if (css['font-weight']) style.bold = css['font-weight'] === '700' || css['font-weight'] === 'bold';
  if (css['font-style']) style.italic = css['font-style'] === 'italic';
  const lines = css['text-decoration-line'] ?? css['text-decoration'] ?? '';
  if (lines) {
    style.underline = lines.includes('underline');
    style.strike_through = lines.includes('line-through');
  }
  const alignment = css['text-align'] === 'center' ? 'centre' : css['text-align'];
  if (alignment === 'left' || alignment === 'centre' || alignment === 'right') style.alignment = alignment;
  const size = STORED_TEXT_SIZES[css['font-size'] ?? ''];
  if (size) style.text_size = size;
  const token = /^var\((--[a-z0-9-]+)\)$/.exec(css.color ?? '')?.[1];
  const colour = token ? new RegExp(`${token}\\s*:\\s*(#[0-9a-f]{6})(?![0-9a-f])`, 'i').exec(html)?.[1] : css.color;
  if (colour?.startsWith('#')) style.colour = colour.toLowerCase();
  return style;
}

export type EditingRun = {
  block_id: string;
  kind: Block['kind'];
  run_start: number;
  run_end: number;
  old_display: string;
  current_words: string;
};

export type EditNotice = {
  kind: 'refused' | 'info';
  reason: string;
  current_text: string | null;
};

export type EditState = {
  selected_block_id: string | null;
  selected_kind: Block['kind'] | null;
  editing: EditingRun | null;
  applied_style: Record<string, AppliedStyle>;
  notice: EditNotice | null;
  pending: 'words' | 'style' | null;
  pending_style: { block_id: string; property: TextBarProperty; value: StyleValue } | null;
  revision: number;
  last_revision: number | null;
};

export type EditAction =
  | { type: 'select'; block_id: string; kind: Block['kind'] }
  | { type: 'clear-selection' }
  | { type: 'edit-start'; editing: EditingRun }
  | { type: 'edit-typed'; words: string }
  | { type: 'edit-cancel' }
  | { type: 'edit-commit' }
  | { type: 'words-applied'; block_id: string; run_start: number; new_words: string; revision: number | null }
  | { type: 'words-refused'; block_id: string; run_start: number; reason: string; current_text: string }
  | { type: 'style-start'; block_id: string; property: TextBarProperty; value: StyleValue }
  | { type: 'style-applied'; block_id: string; property: TextBarProperty; value: StyleValue; revision: number | null }
  | { type: 'style-refused'; block_id: string; property: TextBarProperty; reason: string }
  | { type: 'style-local-refused'; reason: string }
  | { type: 'clear-notice' }
  | { type: 'set-revision'; revision: number };

export function initialEditState(revision: number): EditState {
  return {
    selected_block_id: null,
    selected_kind: null,
    editing: null,
    applied_style: {},
    notice: null,
    pending: null,
    pending_style: null,
    revision,
    last_revision: null,
  };
}

function styleKey(property: TextBarProperty): keyof AppliedStyle {
  return property as keyof AppliedStyle;
}

export function editReducer(state: EditState, action: EditAction): EditState {
  switch (action.type) {
    case 'select':
      return {
        ...state,
        selected_block_id: action.block_id,
        selected_kind: action.kind,
        editing: null,
        notice: null,
      };
    case 'clear-selection':
      return { ...state, selected_block_id: null, selected_kind: null, editing: null };
    case 'edit-start':
      return { ...state, editing: action.editing, selected_block_id: action.editing.block_id, notice: null };
    case 'edit-typed':
      return state.editing ? { ...state, editing: { ...state.editing, current_words: action.words } } : state;
    case 'edit-cancel':
      // Escape restores the old words and sends nothing.
      return state.editing
        ? {
            ...state,
            editing: { ...state.editing, current_words: state.editing.old_display },
            notice: null,
            pending: null,
          }
        : state;
    case 'edit-commit':
      return state.editing ? { ...state, pending: 'words', notice: null } : state;
    case 'words-applied':
      return {
        ...state,
        editing: null,
        pending: null,
        notice: null,
        last_revision: action.revision ?? state.last_revision,
        revision: action.revision ?? state.revision,
      };
    case 'words-refused':
      // A refused change shows the reason and the current text and changes nothing on screen.
      return {
        ...state,
        editing: null,
        pending: null,
        notice: { kind: 'refused', reason: action.reason, current_text: action.current_text },
        last_revision: null,
      };
    case 'style-start':
      return {
        ...state,
        pending: 'style',
        pending_style: { block_id: action.block_id, property: action.property, value: action.value },
        notice: null,
      };
    case 'style-applied': {
      const previous = state.applied_style[action.block_id] ?? {};
      return {
        ...state,
        pending: null,
        pending_style: null,
        notice: null,
        last_revision: action.revision ?? state.last_revision,
        revision: action.revision ?? state.revision,
        applied_style: {
          ...state.applied_style,
          [action.block_id]: { ...previous, [styleKey(action.property)]: action.value } as AppliedStyle,
        },
      };
    }
    case 'style-refused':
      // A refused style leaves the accepted styles exactly as they were.
      return {
        ...state,
        pending: null,
        pending_style: null,
        notice: { kind: 'refused', reason: action.reason, current_text: null },
      };
    case 'style-local-refused':
      return {
        ...state,
        pending: null,
        pending_style: null,
        notice: { kind: 'refused', reason: action.reason, current_text: null },
      };
    case 'clear-notice':
      return { ...state, notice: null };
    case 'set-revision':
      return { ...state, revision: action.revision };
    default:
      return state;
  }
}

export function appliedStyleFor(state: EditState, blockId: string | null): AppliedStyle {
  return blockId ? state.applied_style[blockId] ?? {} : {};
}

export function isPressed(state: EditState, blockId: string | null, property: TextBarProperty, value: StyleValue): boolean {
  const style: Record<string, unknown> = { ...appliedStyleFor(state, blockId) };
  return style[property] === value;
}

// The one value a toggle sends next: true first, then false, from the style
// the engine has accepted (never from an unaccepted press).
export function nextToggleValue(state: EditState, blockId: string | null, property: BoolStyleProperty): boolean {
  const style: Record<string, unknown> = { ...appliedStyleFor(state, blockId) };
  return toggleStyleValue(property, style[property] === true);
}

// Calls the engine for one style press and updates the edit state with the
// answer: accepted styles merge only when the engine accepts; a refusal keeps
// the screen exactly as it was and shows the reason.
export async function runStylePress(
  state: EditState,
  request: { page_ref: string; revision: number; block_id: string; property: TextBarProperty; value: unknown },
  deps: { run_command?: RunCommand; palette?: readonly string[] } = {},
): Promise<{ state: EditState; outcome: StyleChangeOutcome }> {
  const started = editReducer(state, {
    type: 'style-start',
    block_id: request.block_id,
    property: request.property,
    value: request.value as StyleValue,
  });
  const outcome = await requestStyleChange(
    {
      page_ref: request.page_ref,
      revision: request.revision,
      block_id: request.block_id,
      property: request.property,
      value: request.value,
      palette: deps.palette,
    },
    { run_command: deps.run_command },
  );
  if (outcome.ok) {
    const next = editReducer(started, {
      type: 'style-applied',
      block_id: request.block_id,
      property: request.property,
      value: outcome.inputs?.value as StyleValue,
      revision: outcome.revision,
    });
    return { state: next, outcome };
  }
  if (outcome.sent) {
    return {
      state: editReducer(started, {
        type: 'style-refused',
        block_id: request.block_id,
        property: request.property,
        reason: outcome.reason ?? 'That style was refused. Nothing was changed.',
      }),
      outcome,
    };
  }
  return {
    state: editReducer(started, { type: 'style-local-refused', reason: outcome.reason ?? 'That style was refused.' }),
    outcome,
  };
}

// Calls the engine for one run's word change. On acceptance the run's new
// words stand; on refusal the reason and the current text are kept and the
// old words stay on screen.
export async function runWordCommit(
  state: EditState,
  request: WordChangeRequest,
  deps: { run_command?: RunCommand } = {},
): Promise<{ state: EditState; outcome: WordChangeOutcome }> {
  const started = editReducer(state, { type: 'edit-commit' });
  const outcome = await requestWordChange(request, deps);
  if (outcome.ok) {
    return {
      state: editReducer(started, {
        type: 'words-applied',
        block_id: request.block_id,
        run_start: request.offset,
        new_words: request.new_text,
        revision: outcome.revision,
      }),
      outcome,
    };
  }
  return {
    state: editReducer(started, {
      type: 'words-refused',
      block_id: request.block_id,
      run_start: request.offset,
      reason: outcome.reason ?? 'That change was refused. Nothing was changed.',
      current_text: outcome.current_text ?? request.old_display,
    }),
    outcome,
  };
}
