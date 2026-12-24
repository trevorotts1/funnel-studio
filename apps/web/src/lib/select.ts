// F81 — click to select, change words and format text (S6).
//
// The selection half: which block of a revision's block map a pointer or a
// keyboard focus is on, our word for its kind, the preview copy with the
// selection script (never in the stored revision or anything published), the
// runs of visible words inside a text block, and "Point and tell" chips.
//
// Pure functions only: no React, no fetch, no file writes. The selection
// script is a string built here and added by the preview route to its throwaway
// copy of the stored HTML; the stored bytes are never changed.

import { BLOCK_KIND_LABELS, blockMapSchema, type Block, type BlockMap } from './contract/blocks';
import { COLOURS, type Look } from '../components/ui/tokens';

export const SELECTION_SCRIPT_ID = 'fs81-selection-script';
export const SELECTION_STYLE_ID = 'fs81-selection-style';
export const PREVIEW_ONLY_ATTR = 'data-fs-preview-only';

export const CHANNEL_PREFIX = 'fs81';
export const MESSAGE_HELLO = 'fs81-hello';
export const MESSAGE_READY = 'fs81-ready';
export const MESSAGE_ENABLE = 'fs81-enable';
export const MESSAGE_DISABLE = 'fs81-disable';
export const MESSAGE_HOVER = 'fs81-hover';
export const MESSAGE_SELECT = 'fs81-select';
export const MESSAGE_SELECT_CANCEL = 'fs81-select-cancel';
export const MESSAGE_EDIT_START = 'fs81-edit-start';
export const MESSAGE_CHANGE_WORDS = 'fs81-change-words';
export const MESSAGE_CANCEL_WORDS = 'fs81-cancel-words';
export const MESSAGE_APPLY_WORDS = 'fs81-apply-words';
export const MESSAGE_REFUSE_WORDS = 'fs81-refuse-words';
export const MESSAGE_PICK_MODE = 'fs81-pick-mode';
export const MESSAGE_PICKED = 'fs81-picked';
export const MESSAGE_PICK_CANCELLED = 'fs81-pick-cancelled';
export const MESSAGE_CANCEL_EDIT = 'fs81-cancel-edit';
export const MESSAGE_SECTION_LINE = 'fs81-section-line';

// The kinds whose words can be typed into (F68's text kinds) and the ones
// where Enter finishes the change instead of adding a line.
export const EDITABLE_TEXT_KINDS = ['heading', 'text', 'list_item', 'button'] as const;
export const SINGLE_LINE_KINDS = ['heading', 'button'] as const;
export const TEXT_KIND = 'text';

export function blockLabel(kind: Block['kind']): string {
  return BLOCK_KIND_LABELS[kind];
}

export function isEditableKind(kind: Block['kind']): boolean {
  return (EDITABLE_TEXT_KINDS as readonly string[]).includes(kind);
}

export function isSingleLineKind(kind: Block['kind']): boolean {
  return (SINGLE_LINE_KINDS as readonly string[]).includes(kind);
}

export function blockById(map: BlockMap, blockId: string): Block | null {
  return map.blocks.find((block) => block.block_id === blockId) ?? null;
}

// One channel per page revision: a message carrying another page's or another
// revision's channel is not about the block map this component holds.
export function selectionChannel(pageRef: string, revision: number): string {
  return `${CHANNEL_PREFIX}:${pageRef}:${revision}`;
}

// The engine counts offsets in characters; a JavaScript string counts an emoji as two.
export function charCount(text: string): number {
  let count = 0;
  for (const _char of text) count += 1;
  return count;
}

// The string index of every character of the text, and its length last.
export function charIndexes(text: string): number[] {
  const indexes: number[] = [];
  let at = 0;
  for (const char of text) {
    indexes.push(at);
    at += char.length;
  }
  indexes.push(at);
  return indexes;
}

export type SelectionReport = {
  action: 'hover' | 'select';
  block_id: string;
  kind: Block['kind'];
  label: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Hover and click reports: the block id must be one of this revision's block
// map, on this revision's channel, and the label is always our word for its kind.
export function parseSelectionMessage(data: unknown, map: BlockMap): SelectionReport | null {
  if (!isRecord(data)) return null;
  if (data.channel !== selectionChannel(map.page, map.revision)) return null;
  if (data.type !== MESSAGE_HOVER && data.type !== MESSAGE_SELECT) return null;
  if (typeof data.block_id !== 'string') return null;
  const block = blockById(map, data.block_id);
  if (!block) return null;
  if (data.kind !== undefined && data.kind !== block.kind) return null;
  return {
    action: data.type === MESSAGE_HOVER ? 'hover' : 'select',
    block_id: block.block_id,
    kind: block.kind,
    label: blockLabel(block.kind),
  };
}

export type SectionLineSide = 'center' | 'right' | 'left';
export type SectionLine = { after: string | null; before: string | null; top: number; side: SectionLineSide };

// The line between two sections the pointer is on: null when it left, undefined when the message is another one.
export function parseSectionLineMessage(data: unknown, channel: string): SectionLine | null | undefined {
  if (!isRecord(data) || data.channel !== channel || data.type !== MESSAGE_SECTION_LINE) return undefined;
  const { after, before, top, side } = data;
  if (typeof top !== 'number' || !Number.isFinite(top)) return null;
  return {
    after: typeof after === 'string' ? after : null,
    before: typeof before === 'string' ? before : null,
    top,
    side: side === 'right' || side === 'left' ? side : 'center',
  };
}

export function parseReadyMessage(data: unknown, map: BlockMap): boolean {
  return isRecord(data) && data.type === MESSAGE_READY && data.channel === selectionChannel(map.page, map.revision);
}

export type EditStartMessage = {
  block_id: string;
  kind: Block['kind'];
  run_start: number;
};

export function parseEditStartMessage(data: unknown, map: BlockMap): EditStartMessage | null {
  if (!isRecord(data)) return null;
  if (data.channel !== selectionChannel(map.page, map.revision)) return null;
  if (data.type !== MESSAGE_EDIT_START) return null;
  if (typeof data.block_id !== 'string') return null;
  const block = blockById(map, data.block_id);
  if (!block || !isEditableKind(block.kind)) return null;
  if (typeof data.run_start !== 'number' || !Number.isInteger(data.run_start)) return null;
  if (data.run_start < block.start || data.run_start >= block.end) return null;
  return { block_id: block.block_id, kind: block.kind, run_start: data.run_start };
}

export type ChangeWordsMessage = {
  block_id: string;
  block: Block;
  run_start: number;
  run_end: number;
  old_words: string;
  old_display: string;
  new_words: string;
};

export function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
  };
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (all, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return named[body.toLowerCase()] ?? all;
  });
}

export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;');
}

// One message from a run being typed in. The run must be inside an editable
// block of this revision, with a non-empty old words and a position that can
// be cut from the stored file.
export function parseChangeWordsMessage(data: unknown, map: BlockMap): ChangeWordsMessage | null {
  if (!isRecord(data)) return null;
  if (data.channel !== selectionChannel(map.page, map.revision)) return null;
  if (data.type !== MESSAGE_CHANGE_WORDS) return null;
  if (typeof data.block_id !== 'string') return null;
  const block = blockById(map, data.block_id);
  if (!block || !isEditableKind(block.kind)) return null;
  const { run_start: runStart, run_end: runEnd } = data;
  if (typeof runStart !== 'number' || !Number.isInteger(runStart)) return null;
  if (typeof runEnd !== 'number' || !Number.isInteger(runEnd)) return null;
  if (runStart < block.start || runEnd > block.end || runStart >= runEnd) return null;
  if (typeof data.old_words !== 'string' || data.old_words.length === 0) return null;
  if (charCount(data.old_words) !== runEnd - runStart) return null;
  if (typeof data.new_words !== 'string') return null;
  return {
    block_id: block.block_id,
    block,
    run_start: runStart,
    run_end: runEnd,
    old_words: data.old_words,
    old_display: decodeEntities(data.old_words),
    new_words: data.new_words,
  };
}

export function parseCancelWordsMessage(data: unknown, map: BlockMap): { block_id: string; run_start: number } | null {
  if (!isRecord(data)) return null;
  if (data.channel !== selectionChannel(map.page, map.revision)) return null;
  if (data.type !== MESSAGE_CANCEL_WORDS) return null;
  if (typeof data.block_id !== 'string' || typeof data.run_start !== 'number') return null;
  if (!blockById(map, data.block_id)) return null;
  return { block_id: data.block_id, run_start: data.run_start };
}

export type PickedMessage = {
  block: Block;
  words: string;
};

export function parsePickedMessage(data: unknown, map: BlockMap): PickedMessage | null {
  if (!isRecord(data)) return null;
  if (data.channel !== selectionChannel(map.page, map.revision)) return null;
  if (data.type !== MESSAGE_PICKED) return null;
  if (typeof data.block_id !== 'string') return null;
  const block = blockById(map, data.block_id);
  if (!block) return null;
  if (data.kind !== undefined && data.kind !== block.kind) return null;
  if (typeof data.words !== 'string') return null;
  return { block, words: data.words };
}

// ---------------------------------------------------------------------------
// Visible words of a block: one run is one text node a visitor can read, with
// its exact offsets in the stored HTML (the same runs F39's page.change_text
// cuts at).
// ---------------------------------------------------------------------------

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const RAWTEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);
const EXCLUDED_TAGS = new Set([
  'script', 'style', 'textarea', 'title', 'template', 'noscript', 'head', 'option', 'select', 'svg',
]);
const TAG_START = /^<([A-Za-z][A-Za-z0-9:-]*)/;
const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

export type TextRun = {
  block_id: string;
  kind: Block['kind'];
  source_start: number;
  source_end: number;
  raw: string;
  words: string;
};

function tagEnd(html: string, from: number): number {
  let quote = '';
  let index = from;
  while (index < html.length) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index + 1;
    }
    index += 1;
  }
  return html.length;
}

function tagAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(raw)) !== null) {
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[match[1].toLowerCase()] = value;
  }
  return attrs;
}

function isHiddenAttrs(attrs: Record<string, string>): boolean {
  if ('hidden' in attrs || 'inert' in attrs) return true;
  if ((attrs['aria-hidden'] ?? '').trim().toLowerCase() === 'true') return true;
  const style = (attrs.style ?? '').replace(/\s+/g, '').toLowerCase();
  return style.includes('display:none') || style.includes('visibility:hidden');
}

// The runs of one editable block. Text inside a nested block (such as a p
// inside an li) belongs to that nested block and is skipped here. Offsets here,
// in and out, are string indexes of the HTML.
export function textRunsForBlock(html: string, block: Block, allBlocks: readonly Block[] = []): TextRun[] {
  if (!isEditableKind(block.kind)) return [];
  if (block.start < 0 || block.end > html.length || block.end <= block.start) return [];
  const nested = allBlocks.filter(
    (other) => other.block_id !== block.block_id && other.start >= block.start && other.end <= block.end,
  );
  const runs: TextRun[] = [];
  let pos = block.start;
  let excludedDepth = 0;
  const stack: Array<{ tag: string; excluded: boolean }> = [];
  while (pos < block.end) {
    if (html[pos] !== '<') {
      let next = html.indexOf('<', pos);
      if (next < 0 || next > block.end) next = block.end;
      const chunk = html.slice(pos, next);
      const insideNested = nested.some((other) => pos >= other.start && next <= other.end);
      if (excludedDepth === 0 && !insideNested && /\S/.test(chunk)) {
        runs.push({
          block_id: block.block_id,
          kind: block.kind,
          source_start: pos,
          source_end: next,
          raw: chunk,
          words: decodeEntities(chunk),
        });
      }
      pos = next;
      continue;
    }
    if (html.startsWith('<!--', pos)) {
      const close = html.indexOf('-->', pos + 4);
      pos = close < 0 ? block.end : Math.min(block.end, close + 3);
      continue;
    }
    if (html.startsWith('<![CDATA[', pos)) {
      const close = html.indexOf(']]>', pos + 9);
      pos = close < 0 ? block.end : Math.min(block.end, close + 3);
      continue;
    }
    if (html.startsWith('<!', pos) || html.startsWith('<?', pos)) {
      const close = html.indexOf('>', pos + 2);
      pos = close < 0 ? block.end : Math.min(block.end, close + 1);
      continue;
    }
    const closing = html[pos + 1] === '/';
    const match = closing ? /^<\/\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(pos)) : TAG_START.exec(html.slice(pos));
    if (!match) {
      const next = html.indexOf('<', pos + 1);
      pos = next < 0 ? block.end : Math.min(block.end, next);
      continue;
    }
    const tag = match[1].toLowerCase();
    const end = Math.min(block.end, tagEnd(html, pos + match[0].length));
    if (closing) {
      const index = stack.map((entry) => entry.tag).lastIndexOf(tag);
      if (index >= 0) {
        while (stack.length > index) {
          const popped = stack.pop();
          if (popped && popped.excluded) excludedDepth -= 1;
        }
      }
      pos = end;
      continue;
    }
    const rawTag = html.slice(pos + match[0].length, Math.max(pos + match[0].length, end - 1));
    const selfClosing = rawTag.trim().endsWith('/');
    const attrs = tagAttributes(rawTag.replace(/\/\s*$/, ''));
    const voidTag = VOID_TAGS.has(tag) || selfClosing;
    const excluded = EXCLUDED_TAGS.has(tag) || isHiddenAttrs(attrs);
    if (!voidTag) {
      stack.push({ tag, excluded });
      if (excluded) excludedDepth += 1;
    }
    pos = end;
    if (RAWTEXT_TAGS.has(tag) && !voidTag) {
      const close = html.toLowerCase().indexOf(`</${tag}`, pos);
      pos = close < 0 || close > block.end ? block.end : close;
    }
  }
  return runs;
}

export function textRunsForMap(html: string, map: BlockMap): Record<string, TextRun[]> {
  const out: Record<string, TextRun[]> = {};
  for (const block of map.blocks) {
    if (isEditableKind(block.kind)) out[block.block_id] = textRunsForBlock(html, block, map.blocks);
  }
  return out;
}

function openingTag(html: string, start: number, end: number): { nameEnd: number } | null {
  let at = start;
  while (at < end) {
    const found = html.indexOf('<', at);
    if (found < 0 || found >= end) return null;
    if (html.startsWith('<!--', found)) {
      const close = html.indexOf('-->', found + 4);
      if (close < 0 || close >= end) return null;
      at = close + 3;
      continue;
    }
    const match = TAG_START.exec(html.slice(found));
    if (match) return { nameEnd: found + match[0].length };
    at = found + 1;
  }
  return null;
}

// The attributes on a block's own opening tag, as stored.
export function blockAttributes(html: string, block: Block): Record<string, string> {
  const indexes = charIndexes(html);
  const open = openingTag(html, indexes[block.start] ?? 0, indexes[block.end] ?? 0);
  return open ? tagAttributes(html.slice(open.nameEnd, tagEnd(html, open.nameEnd) - 1)) : {};
}

// The blocks whose own opening tag hides them (what F67 and F68 write for hide).
export function hiddenBlockIds(storedHtml: string, map: BlockMap): string[] {
  const indexes = charIndexes(storedHtml);
  return map.blocks
    .filter((block) => {
      if (block.end >= indexes.length) return false;
      const open = openingTag(storedHtml, indexes[block.start], indexes[block.end]);
      if (!open) return false;
      return isHiddenAttrs(tagAttributes(storedHtml.slice(open.nameEnd, tagEnd(storedHtml, open.nameEnd) - 1)));
    })
    .map((block) => block.block_id);
}

// A throwaway copy of the stored HTML with block ids, run offsets and kind
// labels marked on the elements; the stored bytes themselves never change.
export function annotateHtml(storedHtml: string, map: BlockMap): string {
  const parsed = blockMapSchema.parse(map);
  type Insertion = { at: number; order: number; text: string };
  const insertions: Insertion[] = [];
  const indexes = charIndexes(storedHtml);
  const counted = parsed.blocks.filter((block) => block.end < indexes.length);
  const blocks = counted.map((block) => ({ ...block, start: indexes[block.start], end: indexes[block.end] }));
  for (const [position, block] of blocks.entries()) {
    const open = openingTag(storedHtml, block.start, block.end);
    if (open) {
      insertions.push({
        at: open.nameEnd,
        order: 0,
        text: ` data-fs-block-id="${escapeHtmlAttribute(block.block_id)}" data-fs-block-kind="${block.kind}"`,
      });
    }
    for (const run of textRunsForBlock(storedHtml, block, blocks)) {
      const runStart = counted[position].start + charCount(storedHtml.slice(block.start, run.source_start));
      insertions.push({
        at: run.source_start,
        order: 1,
        text:
          `<span data-fs-run-start="${runStart}" data-fs-run-end="${runStart + charCount(run.raw)}"` +
          ` data-fs-run-block="${escapeHtmlAttribute(block.block_id)}"` +
          ` data-fs-run-words="${escapeHtmlAttribute(run.raw)}">`,
      });
      insertions.push({ at: run.source_end, order: 2, text: '</span>' });
    }
  }
  insertions.sort((a, b) => a.at - b.at || a.order - b.order);
  let out = '';
  let pos = 0;
  for (const insertion of insertions) {
    if (insertion.at < pos || insertion.at > storedHtml.length) continue;
    out += storedHtml.slice(pos, insertion.at) + insertion.text;
    pos = insertion.at;
  }
  return out + storedHtml.slice(pos);
}

// ---------------------------------------------------------------------------
// The selection script, added to the preview copy only.
// ---------------------------------------------------------------------------

export function selectionCss(look: Look = 'dark'): string {
  const colours = COLOURS[look];
  return [
    `.fs81-outline{position:fixed;pointer-events:none;z-index:2147483000;box-sizing:border-box;border:2px solid ${colours.accent};border-radius:4px;}`,
    `.fs81-label{position:fixed;pointer-events:none;z-index:2147483001;box-sizing:border-box;max-width:calc(100vw - 16px);padding:1px 6px;border-radius:4px;background-color:${colours.accent};color:${colours.accentInk};font:600 11px/1.4 system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}`,
    `[data-fs-run-start]{cursor:text;}`,
    `[data-fs-run-start]:focus-visible,[data-fs-block-id]:focus-visible{outline:2px solid ${colours.focus};outline-offset:2px;}`,
    `[data-fs-run-start][contenteditable="true"]{outline:2px dashed ${colours.accent};outline-offset:2px;background-color:${colours.accentSoft};}`,
    `body.fs81-pick-mode,body.fs81-pick-mode *{cursor:crosshair !important;}`,
  ].join('');
}

export type SelectionScriptOptions = {
  channel: string;
  look?: Look;
};

export function selectionScriptBody(options: SelectionScriptOptions): string {
  const config = JSON.stringify({
    channel: options.channel,
    labels: BLOCK_KIND_LABELS,
    css: selectionCss(options.look ?? 'dark'),
    editableKinds: EDITABLE_TEXT_KINDS,
    singleLineKinds: SINGLE_LINE_KINDS,
  });
  return String.raw`(function () {
  var cfg = ${config};
  if (window.__fs81SelectionInstalled) return;
  window.__fs81SelectionInstalled = true;
  var channel = cfg.channel;
  var labels = cfg.labels;
  var editable = {};
  var singleLine = {};
  cfg.editableKinds.forEach(function (kind) { editable[kind] = true; });
  cfg.singleLineKinds.forEach(function (kind) { singleLine[kind] = true; });
  var active = false;
  var pickMode = false;
  var selectedEl = null;
  var hoverEl = null;
  var editing = null;
  var pending = {};
  var lastHoverId = null;
  var lastLine = '';
  var outlineEl = null;
  var labelEl = null;

  function post(message) {
    message.channel = channel;
    try { window.parent.postMessage(message, '*'); } catch (error) {}
  }

  function ensureStyle() {
    if (document.getElementById(${JSON.stringify(SELECTION_STYLE_ID)})) return;
    var style = document.createElement('style');
    style.id = ${JSON.stringify(SELECTION_STYLE_ID)};
    style.textContent = cfg.css;
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureUi() {
    if (outlineEl && labelEl) return;
    outlineEl = document.createElement('div');
    outlineEl.className = 'fs81-outline';
    outlineEl.setAttribute('aria-hidden', 'true');
    outlineEl.style.display = 'none';
    labelEl = document.createElement('div');
    labelEl.className = 'fs81-label';
    labelEl.setAttribute('aria-hidden', 'true');
    labelEl.style.display = 'none';
    (document.body || document.documentElement).appendChild(outlineEl);
    (document.body || document.documentElement).appendChild(labelEl);
  }

  function hideUi() {
    if (outlineEl) outlineEl.style.display = 'none';
    if (labelEl) labelEl.style.display = 'none';
  }

  function asElement(node) {
    if (!node) return null;
    if (node.nodeType === 1) return node;
    return node.parentElement || null;
  }

  function blockEl(node) {
    var el = asElement(node);
    while (el) {
      if (el.getAttribute && el.getAttribute('data-fs-block-id')) return el;
      el = el.parentElement;
    }
    return null;
  }

  function runEl(node) {
    var el = asElement(node);
    while (el) {
      if (el.getAttribute && el.getAttribute('data-fs-run-start')) return el;
      el = el.parentElement;
    }
    return null;
  }

  function blockId(el) { return el.getAttribute('data-fs-block-id') || ''; }
  function blockKind(el) { return el.getAttribute('data-fs-block-kind') || ''; }
  function labelOf(kind) { return labels[kind] || kind; }
  function wordsOf(el) { return String((el && el.textContent) || '').replace(/\s+/g, ' ').trim(); }

  function decode(value) {
    return String(value || '').replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, function (all, body) {
      if (body.charAt(0) === '#') {
        var code = body.charAt(1) === 'x' || body.charAt(1) === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return isFinite(code) && code >= 0 ? String.fromCharCode(code) : all;
      }
      var named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: String.fromCharCode(160) };
      return named[body.toLowerCase()] || all;
    });
  }

  function position(el) {
    ensureUi();
    var rect = el.getBoundingClientRect();
    var viewWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    outlineEl.style.left = rect.left + 'px';
    outlineEl.style.top = rect.top + 'px';
    outlineEl.style.width = Math.max(0, rect.width) + 'px';
    outlineEl.style.height = Math.max(0, rect.height) + 'px';
    outlineEl.style.display = 'block';
    labelEl.textContent = labelOf(blockKind(el));
    labelEl.style.display = 'block';
    var labelWidth = Math.min(Math.max(labelEl.offsetWidth || 0, 0), Math.max(0, viewWidth - 16));
    var left = Math.max(0, Math.min(rect.left, Math.max(0, viewWidth - labelWidth - 8)));
    var top = rect.top - (labelEl.offsetHeight || 18) - 4;
    labelEl.style.left = left + 'px';
    labelEl.style.top = Math.max(0, top) + 'px';
  }

  function currentEl() {
    if (!active) return null;
    if (editing) return blockEl(editing.span);
    if (hoverEl) return hoverEl;
    if (selectedEl) return selectedEl;
    return null;
  }

  function refresh() {
    if (!active) { hideUi(); return; }
    var el = currentEl();
    if (el) position(el); else hideUi();
  }

  function report(type, el) {
    if (!el) return;
    var id = blockId(el);
    var kind = blockKind(el);
    post({ type: type, block_id: id, kind: kind, label: labelOf(kind) });
  }

  function selectBlock(el, tell) {
    selectedEl = el;
    lastHoverId = blockId(el);
    refresh();
    if (tell !== false) report('fs81-select', el);
  }

  // The line between two sections under the pointer, and a place on it where New section covers no words.
  function sectionLine(y) {
    var near = 10, half = 14, wide = 140;
    var found = document.querySelectorAll('[data-fs-block-kind="section"]');
    var sections = [];
    for (var i = 0; i < found.length; i += 1) {
      var box = found[i].getBoundingClientRect();
      if (box.height > 0 && !found[i].parentElement.closest('[data-fs-block-kind="section"]')) sections.push({ id: blockId(found[i]), box: box });
    }
    for (var at = 0; sections.length > 0 && at <= sections.length; at += 1) {
      var above = sections[at - 1], below = sections[at];
      var top = above && below ? (above.box.bottom + below.box.top) / 2 : above ? above.box.bottom : below.box.top;
      if (Math.abs(y - top) > near) continue;
      top = Math.max(half, Math.min(top, window.innerHeight - half));
      var width = document.documentElement.clientWidth;
      var places = { center: (width - wide) / 2, right: width - wide, left: 0 };
      var words = document.querySelectorAll('[data-fs-run-start]');
      for (var side in places) {
        var free = true;
        for (var w = 0; free && w < words.length; w += 1) {
          var run = words[w].getBoundingClientRect();
          free = run.bottom <= top - half || run.top >= top + half || run.right <= places[side] || run.left >= places[side] + wide;
        }
        if (free) return { type: ${JSON.stringify(MESSAGE_SECTION_LINE)}, after: above ? above.id : null, before: below ? below.id : null, top: top, side: side };
      }
    }
    return null;
  }

  function tellLine(line) {
    var key = line ? JSON.stringify([line.after, line.before, line.top, line.side]) : '';
    if (key === lastLine) return;
    lastLine = key;
    post(line || { type: ${JSON.stringify(MESSAGE_SECTION_LINE)} });
  }

  function onPointer(event) {
    if (!active) return;
    tellLine(pickMode || editing ? null : sectionLine(event.clientY));
    if (pickMode || editing) return;
    var el = blockEl(event.target);
    if (el) {
      if (el !== hoverEl) { hoverEl = el; refresh(); }
      if (blockId(el) !== lastHoverId) {
        lastHoverId = blockId(el);
        report('fs81-hover', el);
      }
    } else if (hoverEl) {
      hoverEl = null;
      lastHoverId = null;
      refresh();
    }
  }

  function onLeave(event) {
    if (active && !event.relatedTarget) tellLine(null); // out of the page, perhaps onto the button itself
    if (!active || editing) return;
    hoverEl = null;
    lastHoverId = null;
    refresh();
  }

  function onFocusIn(event) {
    if (!active || pickMode) return;
    var el = blockEl(event.target);
    if (!el) return;
    hoverEl = el;
    refresh();
    if (blockId(el) !== lastHoverId) {
      lastHoverId = blockId(el);
      report('fs81-hover', el);
    }
  }

  function startEdit(run, el) {
    if (editing) finishEdit(false);
    var oldRaw = run.getAttribute('data-fs-run-words') || '';
    var oldWords = decode(oldRaw);
    var start = parseInt(run.getAttribute('data-fs-run-start') || '0', 10);
    var end = parseInt(run.getAttribute('data-fs-run-end') || '0', 10);
    var blur = function () { if (editing && editing.span === run) finishEdit(false); };
    editing = { span: run, block_id: blockId(el), kind: blockKind(el), run_start: start, run_end: end, old_raw: oldRaw, old_words: oldWords, blur: blur };
    run.setAttribute('contenteditable', 'true');
    run.addEventListener('blur', blur);
    try { run.focus(); } catch (error) {}
    try {
      var range = document.createRange();
      range.selectNodeContents(run);
      range.collapse(false);
      var selection = window.getSelection();
      if (selection) { selection.removeAllRanges(); selection.addRange(range); }
    } catch (error) {}
    hoverEl = el;
    selectedEl = el;
    refresh();
    post({ type: ${JSON.stringify(MESSAGE_EDIT_START)}, block_id: editing.block_id, kind: editing.kind, run_start: start });
  }

  function finishEdit(cancelled) {
    if (!editing) return;
    var ed = editing;
    editing = null;
    ed.span.removeEventListener('blur', ed.blur);
    ed.span.removeAttribute('contenteditable');
    var current = ed.span.textContent || '';
    if (cancelled) {
      ed.span.textContent = ed.old_words;
      post({ type: ${JSON.stringify(MESSAGE_CANCEL_WORDS)}, block_id: ed.block_id, run_start: ed.run_start });
      refresh();
      return;
    }
    if (current === ed.old_words) { refresh(); return; }
    pending[ed.block_id + ':' + ed.run_start] = ed;
    post({
      type: ${JSON.stringify(MESSAGE_CHANGE_WORDS)},
      block_id: ed.block_id,
      run_start: ed.run_start,
      run_end: ed.run_end,
      old_words: ed.old_raw,
      new_words: current
    });
    refresh();
  }

  function applyReply(message, ok) {
    var key = String(message.block_id) + ':' + String(message.run_start);
    var ed = pending[key];
    if (!ed) return;
    delete pending[key];
    var text = ok
      ? (message.new_words != null ? String(message.new_words) : (ed.span.textContent || ''))
      : (message.current_text != null ? decode(String(message.current_text)) : ed.old_words);
    try {
      ed.span.textContent = text;
      ed.span.setAttribute('data-fs-run-words', text);
    } catch (error) {}
    refresh();
  }

  function setPickMode(on) {
    pickMode = Boolean(on) && active;
    if (pickMode) {
      document.body.classList.add('fs81-pick-mode');
    } else {
      document.body.classList.remove('fs81-pick-mode');
    }
    hoverEl = null;
    lastHoverId = null;
    refresh();
  }

  function onClick(event) {
    if (!active) return;
    var el = blockEl(event.target);
    if (!el) return;
    if (pickMode) {
      event.preventDefault();
      event.stopPropagation();
      pickMode = false;
      document.body.classList.remove('fs81-pick-mode');
      hideUi();
      post({ type: ${JSON.stringify(MESSAGE_PICKED)}, block_id: blockId(el), kind: blockKind(el), words: wordsOf(el) });
      return;
    }
    var run = runEl(event.target);
    if (!run && editable[blockKind(el)]) {
      var candidates = el.querySelectorAll('[data-fs-run-start]');
      if (candidates.length > 0) run = candidates[0];
    }
    if (editing && editing.span === run) return;
    if (editing) finishEdit(false);
    selectedEl = el;
    if (run && editable[blockKind(el)]) {
      event.preventDefault();
      event.stopPropagation();
      selectBlock(el, true);
      startEdit(run, el);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    selectBlock(el, true);
  }

  function onKeyDown(event) {
    if (!active) return;
    if (event.key === 'Escape') {
      if (editing) {
        event.preventDefault();
        event.stopPropagation();
        finishEdit(true);
        return;
      }
      if (pickMode) {
        event.preventDefault();
        event.stopPropagation();
        setPickMode(false);
        post({ type: ${JSON.stringify(MESSAGE_PICK_CANCELLED)} });
        return;
      }
      if (selectedEl) {
        event.preventDefault();
        event.stopPropagation();
        selectedEl = null;
        hoverEl = null;
        lastHoverId = null;
        hideUi();
        post({ type: ${JSON.stringify(MESSAGE_SELECT_CANCEL)} });
      }
      return;
    }
    if (editing) {
      if (event.key === 'Enter' && singleLine[editing.kind]) {
        event.preventDefault();
        finishEdit(false);
      }
      return;
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    var el = blockEl(event.target);
    if (!el) return;
    var run = runEl(event.target);
    if (event.key === 'Enter' && run && editable[blockKind(el)]) {
      event.preventDefault();
      selectBlock(el, true);
      startEdit(run, el);
      return;
    }
    event.preventDefault();
    selectBlock(el, true);
  }

  function markFocusable(el, label) {
    if (!el.hasAttribute('tabindex')) {
      el.setAttribute('tabindex', '0');
      el.setAttribute('data-fs-added-tabindex', '1');
    }
    if (!el.hasAttribute('aria-label')) {
      el.setAttribute('aria-label', label);
      el.setAttribute('data-fs-added-aria', '1');
    }
  }

  function clearFocusable() {
    var marked = document.querySelectorAll('[data-fs-added-tabindex],[data-fs-added-aria]');
    for (var i = 0; i < marked.length; i += 1) {
      var el = marked[i];
      if (el.hasAttribute('data-fs-added-tabindex')) {
        el.removeAttribute('tabindex');
        el.removeAttribute('data-fs-added-tabindex');
      }
      if (el.hasAttribute('data-fs-added-aria')) {
        el.removeAttribute('aria-label');
        el.removeAttribute('data-fs-added-aria');
      }
    }
  }

  function enable() {
    if (active) return;
    active = true;
    ensureStyle();
    ensureUi();
    var blocks = document.querySelectorAll('[data-fs-block-id]');
    for (var i = 0; i < blocks.length; i += 1) {
      var el = blocks[i];
      var kind = blockKind(el);
      var runs = el.querySelectorAll('[data-fs-run-start]');
      if (editable[kind] && runs.length > 0) {
        for (var j = 0; j < runs.length; j += 1) markFocusable(runs[j], labelOf(kind) + ': edit words');
      } else {
        markFocusable(el, 'Select ' + labelOf(kind));
      }
    }
    document.addEventListener('pointermove', onPointer, true);
    document.addEventListener('mouseleave', onLeave, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', refresh, true);
    window.addEventListener('resize', refresh, true);
  }

  function disable() {
    if (!active) return;
    if (editing) finishEdit(true);
    setPickMode(false);
    active = false;
    selectedEl = null;
    hoverEl = null;
    lastHoverId = null;
    hideUi();
    clearFocusable();
    document.removeEventListener('pointermove', onPointer, true);
    document.removeEventListener('mouseleave', onLeave, true);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', refresh, true);
    window.removeEventListener('resize', refresh, true);
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.channel !== channel) return;
    switch (data.type) {
      case ${JSON.stringify(MESSAGE_HELLO)}:
        post({ type: ${JSON.stringify(MESSAGE_READY)} });
        break;
      case ${JSON.stringify(MESSAGE_ENABLE)}:
        enable();
        break;
      case ${JSON.stringify(MESSAGE_DISABLE)}:
        disable();
        break;
      case ${JSON.stringify(MESSAGE_PICK_MODE)}:
        setPickMode(data.active === true);
        break;
      case ${JSON.stringify(MESSAGE_CANCEL_EDIT)}:
        finishEdit(true);
        break;
      case ${JSON.stringify(MESSAGE_APPLY_WORDS)}:
        applyReply(data, true);
        break;
      case ${JSON.stringify(MESSAGE_REFUSE_WORDS)}:
        applyReply(data, false);
        break;
    }
  });

  post({ type: ${JSON.stringify(MESSAGE_READY)} });
})();`;
}

export function selectionScriptTag(options: SelectionScriptOptions): string {
  const body = selectionScriptBody(options);
  return `<script id="${SELECTION_SCRIPT_ID}" ${PREVIEW_ONLY_ATTR}="true">${body}</script>`;
}

// The preview copy: the stored HTML annotated for selection plus the script.
// The input string is never changed; the stored revision and anything
// published keep their exact bytes.
export function buildPreviewCopy(storedHtml: string, map: BlockMap, options: { look?: Look; channel?: string } = {}): string {
  if (typeof storedHtml !== 'string' || storedHtml.length === 0) throw new Error('stored HTML is empty');
  const parsed = blockMapSchema.parse(map);
  if (hasSelectionScript(storedHtml)) throw new Error('stored HTML already carries the selection script');
  const annotated = annotateHtml(storedHtml, parsed);
  const channel = options.channel ?? selectionChannel(parsed.page, parsed.revision);
  return annotated + selectionScriptTag({ channel, look: options.look ?? 'dark' });
}

export function hasSelectionScript(html: string): boolean {
  return html.includes(`id="${SELECTION_SCRIPT_ID}"`);
}

// Removes the selection script tag, returning the annotated preview copy (or
// the stored bytes unchanged when there was no script).
export function stripSelectionScript(html: string): string {
  const open = `<script id="${SELECTION_SCRIPT_ID}"`;
  const start = html.indexOf(open);
  if (start < 0) return html;
  const bodyStart = html.indexOf('>', start);
  const close = bodyStart < 0 ? -1 : html.indexOf('</script>', bodyStart + 1);
  if (bodyStart < 0 || close < 0) return html;
  return html.slice(0, start) + html.slice(close + '</script>'.length);
}

// ---------------------------------------------------------------------------
// Point and tell: one chip naming the page, the block and its first words.
// ---------------------------------------------------------------------------

export const POINT_AND_TELL_LABEL = 'Point and tell';
export const POINT_AND_TELL_ARM_EVENT = 'fs81:point-and-tell-arm';
export const POINT_AND_TELL_PICK_EVENT = 'fs81:point-and-tell-pick';
export const POINT_AND_TELL_CANCEL_EVENT = 'fs81:point-and-tell-cancel';
export const FIRST_WORDS_COUNT = 8;
export const FIRST_WORDS_MAX_CHARS = 60;

export function firstWords(text: string, count = FIRST_WORDS_COUNT, maxChars = FIRST_WORDS_MAX_CHARS): string {
  const words = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const out: string[] = [];
  for (const word of words.slice(0, Math.max(0, count))) {
    const next = out.length === 0 ? word : `${out.join(' ')} ${word}`;
    if (next.length > maxChars) {
      if (out.length === 0) out.push(word.slice(0, Math.max(0, maxChars)));
      break;
    }
    out.push(word);
  }
  return out.join(' ');
}

export type PointAndTellChip = {
  kind: 'point_and_tell';
  page_ref: string;
  block_id: string;
  block_kind: Block['kind'];
  block_label: string;
  first_words: string;
  text: string;
};

export function buildPointAndTellChip(pageRef: string, block: Block, words: string): PointAndTellChip {
  const label = blockLabel(block.kind);
  const opening = firstWords(words);
  const head = `${pageRef} · ${label} ${block.block_id}`;
  return {
    kind: 'point_and_tell',
    page_ref: pageRef,
    block_id: block.block_id,
    block_kind: block.kind,
    block_label: label,
    first_words: opening,
    text: opening ? `${head} · "${opening}"` : head,
  };
}

export function chipFromPicked(pageRef: string, map: BlockMap, data: unknown): PointAndTellChip | null {
  const picked = parsePickedMessage(data, map);
  if (!picked) return null;
  return buildPointAndTellChip(pageRef, picked.block, picked.words);
}

export type PointAndTellState = { armed: boolean; chip: PointAndTellChip | null };
export type PointAndTellAction =
  | { type: 'arm' }
  | { type: 'cancel' }
  | { type: 'pick'; chip: PointAndTellChip }
  | { type: 'clear' };

export function initialPointAndTellState(chip: PointAndTellChip | null = null): PointAndTellState {
  return { armed: false, chip };
}

// At most one chip. Arming starts the picker; a pick places one chip; Escape
// (cancel) leaves the picker and keeps a chip already placed; clear removes it.
export function pointAndTellReducer(state: PointAndTellState, action: PointAndTellAction): PointAndTellState {
  switch (action.type) {
    case 'arm':
      return { ...state, armed: true };
    case 'cancel':
      return state.armed ? { ...state, armed: false } : state;
    case 'pick':
      return state.armed ? { armed: false, chip: action.chip } : state;
    case 'clear':
      return { ...state, chip: null };
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Keyboard: which intent a key has in the preview (used by the script's
// keydown handler and proven without a browser).
// ---------------------------------------------------------------------------

export type KeyboardContext = {
  editing: boolean;
  pick_mode: boolean;
  selected: boolean;
  target: 'run' | 'block' | 'none';
  kind?: Block['kind'];
};

export type KeyboardIntent =
  | 'cancel-edit'
  | 'cancel-pick'
  | 'clear-selection'
  | 'commit-edit'
  | 'start-edit'
  | 'select-block'
  | 'none';

export function keyboardIntent(key: string, context: KeyboardContext): KeyboardIntent {
  if (key === 'Escape') {
    if (context.editing) return 'cancel-edit';
    if (context.pick_mode) return 'cancel-pick';
    if (context.selected) return 'clear-selection';
    return 'none';
  }
  if (context.editing) {
    if (key === 'Enter' && context.kind !== undefined && isSingleLineKind(context.kind)) return 'commit-edit';
    return 'none';
  }
  if (key === 'Enter' || key === ' ') {
    if (context.target === 'run' && key === 'Enter') return 'start-edit';
    if (context.target === 'run' || context.target === 'block') return 'select-block';
  }
  return 'none';
}
