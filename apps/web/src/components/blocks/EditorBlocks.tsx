'use client';

import * as React from 'react';
import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { BlockMap } from '../../lib/contract';
import {
  BLOCK_TEXT,
  CORNER_MESSAGE,
  CORNER_RANGE,
  FIT_VALUES,
  OPACITY_MESSAGE,
  OPACITY_RANGE,
  askAgentForGap,
  blocksReducer,
  checkStyleValue,
  confirmSectionDelete,
  deliverAgentEntry,
  loadMediaLibrary,
  makeInitialBlocksState,
  parseCornerInput,
  parseOpacityInput,
  pictureDefaultsFor,
  pointAndTellRequest,
  sectionBlocks,
  sectionGaps,
  selectedPicture,
  selectedSection,
  sendSectionAction,
  sendStyleChange,
  sendSwapPicture,
  stepPictureSelection,
  usableMediaItems,
  type AgentEntry,
  type BlockCommandRunner,
  type BlocksState,
  type F82StyleProperty,
  type FitValue,
  type MediaItem,
  type PictureDefaults,
  type PictureDirection,
  type PictureStyleInput,
  type SectionAction,
  type SectionGap,
} from '../../lib/blocks';
import { parseSectionLineMessage, selectionChannel, type SectionLine } from '../../lib/select';
import { Button, EmptyState, LoadingCard, Window } from '../ui/primitives';

// F82 — the section bar, the picture bar and the New section button (S6).
// F80 mounts this piece through the editor-blocks slot:
//   <EditorBlocks page_ref={page} revision={rev} block_map={map} selected_block_id={id} />
// Commands go through the run_command handed in (F95's dispatcher). Nothing on
// screen changes until the engine answers; the page then shows the revision
// the engine returns (announced through on_revision). The app writes no copy:
// asking the agent only puts a position and a ready sentence into the box.

export const BLOCKS_CSS = `
.fs-blocks { position: relative; width: 100%; max-width: 100%; min-width: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); color: var(--fs-ink); }
.fs-blocks * { box-sizing: border-box; }
.fs-blocks-bar { position: absolute; top: var(--fs-space-sm); right: var(--fs-space-sm); z-index: 20; display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); max-width: calc(100% - var(--fs-space-sm) - var(--fs-space-sm)); min-width: 0; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); box-shadow: 0 8px 24px var(--fs-overlay); }
.fs-blocks-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; }
.fs-blocks-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; min-height: 28px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); flex: none; }
.fs-blocks-icon-btn:hover { border-color: var(--fs-accent); }
.fs-blocks-icon-btn[disabled] { opacity: 0.45; cursor: not-allowed; }
.fs-blocks-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--fs-space-xs); min-height: 28px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); font-weight: 600; white-space: normal; text-align: center; }
.fs-blocks-btn:hover { border-color: var(--fs-accent); }
.fs-blocks-btn[disabled] { opacity: 0.5; cursor: not-allowed; }
.fs-blocks-btn-pressed { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); color: var(--fs-ink); }
.fs-blocks-field { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; }
.fs-blocks-label { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-blocks-input, .fs-blocks-select { min-height: 28px; max-width: 100%; padding: 0 var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-blocks-input { width: 64px; }
.fs-blocks-select { min-width: 0; }
.fs-blocks-menu-wrap { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; flex: 1 1 auto; }
.fs-blocks-menu { display: flex; flex-direction: column; gap: 2px; width: 100%; min-width: 180px; max-width: 100%; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); }
.fs-blocks-menu-item { display: flex; align-items: center; gap: var(--fs-space-xs); width: 100%; min-width: 0; min-height: var(--fs-row); padding: 0 var(--fs-space-sm); border-radius: var(--fs-radius-small); color: var(--fs-ink); font-size: var(--fs-text-body); text-align: left; overflow-wrap: anywhere; }
.fs-blocks-menu-item:hover { background-color: var(--fs-accent-soft); }
.fs-blocks-menu-item[disabled] { opacity: 0.5; cursor: not-allowed; }
.fs-blocks-confirm { flex: 1 1 100%; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-blocks-confirm-text { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-blocks-confirm-row { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); }
.fs-blocks-gaps { display: flex; flex-direction: column; gap: var(--fs-space-xs); width: 100%; max-width: 100%; min-width: 0; }
/* The gaps lie over the page, so every press goes through except on the one button the pointer or the keyboard has shown. */
.fs-blocks .fs-blocks-gaps { pointer-events: none; }
.fs-blocks-gap .fs-blocks-menu-wrap { pointer-events: auto; }
.fs-blocks-gap { position: relative; display: flex; flex-direction: column; align-items: center; gap: var(--fs-space-xs); width: 100%; max-width: 100%; min-width: 0; }
.fs-blocks-gap[data-line] { position: absolute; left: 0; z-index: 10; }
.fs-blocks-gap[data-side="right"] { align-items: flex-end; }
.fs-blocks-gap[data-side="left"] { align-items: flex-start; }
.fs-blocks-gap-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--fs-space-xs); max-width: 100%; min-height: 24px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-pill); background-color: var(--fs-accent); color: var(--fs-accent-ink); font-size: var(--fs-text-label); font-weight: 700; opacity: 0; white-space: normal; text-align: center; transition: opacity var(--fs-motion-fast); }
.fs-blocks-gap[data-line="on"] .fs-blocks-gap-btn, .fs-blocks-gap:hover .fs-blocks-gap-btn, .fs-blocks-gap:focus-within .fs-blocks-gap-btn, .fs-blocks-gap-btn:focus-visible { opacity: 1; pointer-events: auto; }
.fs-blocks-gap-btn[disabled] { opacity: 0.5; cursor: not-allowed; }
.fs-blocks-gap .fs-blocks-menu { width: auto; max-width: 100%; }
.fs-blocks-alert { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-danger); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-blocks-notice { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-blocks-media-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-blocks-media-item { display: flex; align-items: center; gap: var(--fs-space-sm); width: 100%; min-width: 0; min-height: var(--fs-row); padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); text-align: left; overflow-wrap: anywhere; }
.fs-blocks-media-item:hover { border-color: var(--fs-accent); }
.fs-blocks-media-item-on { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-blocks-media-img { width: 56px; height: 56px; object-fit: cover; border-radius: var(--fs-radius-small); border: 1px solid var(--fs-line); flex: none; }
.fs-blocks-media-meta { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-blocks-error { margin: 0; color: var(--fs-ink); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
@media (max-width: 767px) {
  .fs-blocks { gap: var(--fs-space-sm); }
  .fs-blocks-bar { position: static; right: auto; top: auto; width: 100%; max-width: 100%; margin: 0; justify-content: flex-start; }
  .fs-blocks:has(.fs-blocks-section-bar) .fs-blocks-gap-btn { opacity: 1; pointer-events: auto; }
  .fs-blocks-menu { min-width: 0; width: 100%; max-width: 100%; }
  .fs-blocks-gap .fs-blocks-menu { width: 100%; }
  .fs-blocks-input { width: 100%; max-width: 100%; }
  .fs-blocks-field { flex: 1 1 100%; }
}
`;

export type EditorBlocksProps = {
  page_ref: string;
  revision: number;
  block_map: BlockMap;
  selected_block_id?: string | null;
  run_command?: BlockCommandRunner;
  on_revision?: (revision: number) => void;
  on_select_block?: (block_id: string | null) => void;
  on_agent_entry?: (entry: AgentEntry) => void;
  media_items?: readonly unknown[];
  load_media?: () => Promise<readonly unknown[]> | readonly unknown[];
  picture_style?: PictureStyleInput;
  hidden_block_ids?: readonly string[];
  initial_state?: Partial<BlocksState>;
};

export type SwapPictureWindowProps = {
  open: boolean;
  items: readonly MediaItem[];
  choice: string | null;
  busy?: boolean;
  loading?: boolean;
  error?: string | null;
  onChoose: (media_ref: string) => void;
  onCancel: () => void;
  onUse: () => void;
};

export function SwapPictureWindow({
  open,
  items,
  choice,
  busy = false,
  loading = false,
  error = null,
  onChoose,
  onCancel,
  onUse,
}: SwapPictureWindowProps) {
  return (
    <Window
      title={BLOCK_TEXT.swap_title}
      open={open}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            {BLOCK_TEXT.cancel}
          </Button>
          <Button variant="primary" disabled={!choice || busy} aria-busy={busy} onClick={onUse}>
            {busy ? BLOCK_TEXT.swapping : BLOCK_TEXT.use_picture}
          </Button>
        </>
      }
    >
      {loading ? (
        <LoadingCard label={BLOCK_TEXT.loading_media} lines={2} />
      ) : error ? (
        <p role="alert" className="fs-blocks-error">
          {error}
        </p>
      ) : items.length === 0 ? (
        <EmptyState title={BLOCK_TEXT.no_media} description={BLOCK_TEXT.no_media_note} />
      ) : (
        <ul className="fs-blocks-media-list" aria-label={BLOCK_TEXT.media_library}>
          {items.map((item) => {
            const selected = choice === item.media_ref;
            return (
              <li key={item.media_ref}>
                <button
                  type="button"
                  className={selected ? 'fs-blocks-media-item fs-blocks-media-item-on' : 'fs-blocks-media-item'}
                  aria-pressed={selected}
                  data-media-ref={item.media_ref}
                  disabled={busy}
                  onClick={() => onChoose(item.media_ref)}
                >
                  {item.picture_url ? (
                    <img className="fs-blocks-media-img" src={item.picture_url} alt="" />
                  ) : null}
                  <span>{item.caption ?? item.media_ref}</span>
                  {item.width && item.height ? (
                    <span className="fs-blocks-media-meta">
                      {item.width} x {item.height}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Window>
  );
}

export function EditorBlocks({
  page_ref,
  revision,
  block_map,
  selected_block_id = null,
  run_command,
  on_revision,
  on_select_block,
  on_agent_entry,
  media_items,
  load_media,
  picture_style,
  hidden_block_ids,
  initial_state,
}: EditorBlocksProps) {
  const baseId = useId();
  const cornerId = useId();
  const fitId = useId();
  const opacityId = useId();
  const busyRef = useRef(false);

  function defaultsFor(block_id: string | null): PictureDefaults {
    const style = block_id !== null && block_id === selected_block_id ? picture_style : undefined;
    return pictureDefaultsFor(style, hidden_block_ids, block_id);
  }

  const [state, dispatch] = useReducer(
    blocksReducer,
    undefined,
    () =>
      makeInitialBlocksState({
        revision,
        selected_block_id,
        defaults: defaultsFor(selected_block_id),
        initial_state,
      }),
  );

  const [media, setMedia] = useState<{ items: MediaItem[]; loading: boolean; error: string | null }>({
    items: usableMediaItems(media_items),
    loading: false,
    error: null,
  });

  useEffect(() => {
    dispatch({ type: 'set_revision', revision });
  }, [revision]);

  useEffect(() => {
    if ((selected_block_id ?? null) !== state.selected_block_id) {
      dispatch({ type: 'select', block_id: selected_block_id ?? null, defaults: defaultsFor(selected_block_id ?? null) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected_block_id]);

  useEffect(() => {
    setMedia((prev) =>
      prev.loading ? prev : { items: usableMediaItems(media_items), loading: false, error: null },
    );
  }, [media_items]);

  // The section line under the pointer, told by the page itself. Its place is kept when the pointer goes on to the button.
  const [line, setLine] = useState<(SectionLine & { channel: string; on: boolean }) | null>(null);
  const channel = selectionChannel(page_ref, revision);
  const menuOpen = state.gap_menu !== null;
  useEffect(() => {
    if (menuOpen) return; // an open menu stays where it is
    const onMessage = (event: MessageEvent) => {
      const told = parseSectionLineMessage(event.data, channel);
      if (told === undefined) return;
      setLine((prev) => (told ? { ...told, channel, on: true } : prev && { ...prev, on: false }));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [channel, menuOpen]);

  const selectedId = state.selected_block_id;
  const busy = state.busy !== null;
  const sectionInfo = selectedSection(block_map, selectedId);
  const pictureInfo = selectedPicture(block_map, selectedId);
  const gaps = sectionGaps(block_map);
  const lineGap =
    line?.channel === channel
      ? gaps.find((gap) => (line.after ? gap.after_block_id === line.after : gap.before_block_id === line.before))
      : undefined;
  const sectionCount = sectionBlocks(block_map).length;
  const hiddenPicture = selectedId !== null && state.hidden_pictures.includes(selectedId);

  async function runSection(action: SectionAction, block_id: string): Promise<void> {
    if (busyRef.current || state.busy !== null) return;
    busyRef.current = true;
    dispatch({ type: 'start', action });
    try {
      const result = await sendSectionAction(
        action,
        { page_ref, revision: state.shown_revision, block_id },
        run_command,
      );
      if (result.ok) {
        dispatch({
          type: 'section_done',
          action,
          block_id,
          revision: result.revision,
          message: result.message,
        });
        if (result.revision !== null) on_revision?.(result.revision);
      } else {
        dispatch({ type: 'refused', message: result.message });
      }
    } finally {
      busyRef.current = false;
    }
  }

  async function runStyle(property: F82StyleProperty, value: unknown, block_id: string): Promise<void> {
    if (busyRef.current || state.busy !== null) return;
    busyRef.current = true;
    dispatch({ type: 'start', action: `style:${property}` });
    try {
      const result = await sendStyleChange(
        { page_ref, revision: state.shown_revision, block_id },
        property,
        value,
        run_command,
      );
      if (result.ok) {
        dispatch({
          type: 'style_done',
          property,
          block_id,
          value,
          revision: result.revision,
          message: result.message,
        });
        if (result.revision !== null) on_revision?.(result.revision);
      } else {
        dispatch({ type: 'refused', message: result.message });
      }
    } finally {
      busyRef.current = false;
    }
  }

  async function runSwap(): Promise<void> {
    if (busyRef.current || state.busy !== null || selectedId === null || state.swap_choice === null) return;
    busyRef.current = true;
    dispatch({ type: 'start', action: 'swap' });
    try {
      const result = await sendSwapPicture(
        { page_ref, revision: state.shown_revision, block_id: selectedId },
        state.swap_choice,
        run_command,
      );
      if (result.ok) {
        dispatch({ type: 'swap_done', revision: result.revision, message: result.message });
        if (result.revision !== null) on_revision?.(result.revision);
      } else {
        dispatch({ type: 'refused', message: result.message });
      }
    } finally {
      busyRef.current = false;
    }
  }

  async function askDelete(): Promise<void> {
    if (busyRef.current || state.busy !== null || selectedId === null) return;
    const confirmed = state.delete_confirm;
    if (!confirmed) return;
    busyRef.current = true;
    dispatch({ type: 'start', action: 'delete' });
    try {
      const result = await confirmSectionDelete(
        confirmed,
        { page_ref, revision: state.shown_revision, block_id: selectedId },
        run_command,
      );
      if (result.ok) {
        dispatch({
          type: 'section_done',
          action: 'delete',
          block_id: selectedId,
          revision: result.revision,
          message: result.message,
        });
        if (result.revision !== null) on_revision?.(result.revision);
      } else {
        dispatch({ type: 'refused', message: result.message });
      }
    } finally {
      busyRef.current = false;
    }
  }

  function requestDelete(): void {
    if (busyRef.current || state.busy !== null) return;
    dispatch({ type: 'request_delete' });
  }

  function handleChangeSection(): void {
    if (busyRef.current || state.busy !== null || selectedId === null) return;
    const entry = pointAndTellRequest(block_map, selectedId, page_ref, state.shown_revision);
    if (!entry) {
      dispatch({ type: 'feedback', kind: 'error', message: BLOCK_TEXT.no_section });
      return;
    }
    const delivery = deliverAgentEntry(entry, on_agent_entry);
    dispatch({
      type: 'feedback',
      kind: delivery.delivered ? 'notice' : 'error',
      message: delivery.delivered ? BLOCK_TEXT.put_in_box : BLOCK_TEXT.no_agent_box,
    });
  }

  function openGapMenu(index: number): void {
    if (busyRef.current || state.busy !== null) return;
    dispatch({ type: 'open_gap_menu', index });
  }

  function askAgentHere(gap: SectionGap): void {
    if (busyRef.current || state.busy !== null) return;
    const delivery = askAgentForGap(block_map, gap.index, page_ref, state.shown_revision, on_agent_entry);
    dispatch({ type: 'close_gap_menu' });
    if (!delivery.entry) dispatch({ type: 'feedback', kind: 'error', message: BLOCK_TEXT.no_position });
    else if (delivery.delivered) dispatch({ type: 'feedback', kind: 'notice', message: BLOCK_TEXT.put_in_box });
    else dispatch({ type: 'feedback', kind: 'error', message: BLOCK_TEXT.no_agent_box });
  }

  function onCornerInput(raw: string): void {
    if (raw === '') {
      dispatch({ type: 'set_corner_text', text: '' });
      return;
    }
    if (!/^\d+$/.test(raw) || Number(raw) > CORNER_RANGE.max) {
      dispatch({ type: 'local_error', message: CORNER_MESSAGE });
      return;
    }
    dispatch({ type: 'set_corner_text', text: raw });
  }

  function onOpacityInput(raw: string): void {
    if (raw === '') {
      dispatch({ type: 'set_opacity_text', text: '' });
      return;
    }
    if (!/^\d+$/.test(raw) || Number(raw) > OPACITY_RANGE.max) {
      dispatch({ type: 'local_error', message: OPACITY_MESSAGE });
      return;
    }
    dispatch({ type: 'set_opacity_text', text: raw });
  }

  async function submitCorner(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyRef.current || state.busy !== null || selectedId === null) return;
    const value = parseCornerInput(state.corner_text);
    if (value === null) {
      dispatch({ type: 'local_error', message: CORNER_MESSAGE });
      return;
    }
    await runStyle('corner', value, selectedId);
  }

  async function submitOpacity(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyRef.current || state.busy !== null || selectedId === null) return;
    const value = parseOpacityInput(state.opacity_text);
    if (value === null) {
      dispatch({ type: 'local_error', message: OPACITY_MESSAGE });
      return;
    }
    await runStyle('opacity', value, selectedId);
  }

  async function onFitChange(raw: string): Promise<void> {
    if (busyRef.current || state.busy !== null || selectedId === null || raw === 'mixed') return;
    const checked = checkStyleValue('fit', raw);
    if (!checked.ok) {
      dispatch({ type: 'local_error', message: checked.message });
      return;
    }
    await runStyle('fit', checked.value as FitValue, selectedId);
  }

  async function toggleVisible(): Promise<void> {
    if (busyRef.current || state.busy !== null || selectedId === null) return;
    await runStyle('visible', hiddenPicture, selectedId); // hidden now, so visible next
  }

  function openSwap(): void {
    if (busyRef.current || state.busy !== null || selectedId === null) return;
    dispatch({ type: 'open_swap' });
    if (load_media && media.items.length === 0) {
      setMedia((prev) => ({ ...prev, loading: true, error: null }));
      void loadMediaLibrary(load_media).then((loaded) => {
        if (loaded.ok) setMedia({ items: loaded.items, loading: false, error: null });
        else setMedia((prev) => ({ ...prev, loading: false, error: loaded.message }));
      });
    }
  }

  function stepPicture(direction: PictureDirection): void {
    if (busyRef.current || state.busy !== null) return;
    const moved = stepPictureSelection(block_map, selectedId, direction);
    if (!moved.moved || moved.block_id === null) return;
    dispatch({ type: 'select', block_id: moved.block_id, defaults: defaultsFor(moved.block_id) });
    on_select_block?.(moved.block_id);
  }

  function closeBar(): void {
    if (busyRef.current || state.busy !== null) return;
    dispatch({ type: 'select', block_id: null, defaults: defaultsFor(null) });
    on_select_block?.(null);
  }

  function onRootKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'Escape' || busyRef.current || state.busy !== null) return;
    // A window inside the bar handles its own Escape.
    const target = event.target as unknown as { closest?: (selector: string) => unknown } | null;
    if (target && typeof target.closest === 'function' && target.closest('[role="dialog"]')) return;
    const transient = state.more_open || state.gap_menu !== null || state.delete_confirm || state.swap_open;
    if (transient) {
      event.stopPropagation();
      dispatch({ type: 'escape' });
      return;
    }
    if (state.selected_block_id !== null) {
      event.stopPropagation();
      dispatch({ type: 'escape' });
      on_select_block?.(null);
    }
  }

  const moreMenuId = `${baseId}-section-more`;
  const deleteTitleId = `${baseId}-delete-title`;
  const busyStatus = state.busy !== null ? BLOCK_TEXT.working : null;

  return (
    <div
      className="fs-blocks"
      data-slot="editor-blocks"
      data-revision={state.shown_revision}
      data-selected-block={selectedId ?? ''}
      data-busy={busy ? 'true' : 'false'}
      onKeyDown={onRootKeyDown}
    >
      <style>{BLOCKS_CSS}</style>
      <span className="sr-only" role="status" aria-live="polite">
        {busyStatus ?? ''}
      </span>

      {sectionInfo ? (
        <div
          className="fs-blocks-bar fs-blocks-section-bar"
          role="toolbar"
          aria-label={BLOCK_TEXT.section_toolbar}
          aria-busy={busy}
          data-bar="section"
        >
          <div className="fs-blocks-row">
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.up}
              title={BLOCK_TEXT.up}
              disabled={busy || !sectionInfo.can_up}
              onClick={() => void runSection('up', sectionInfo.block.block_id)}
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.down}
              title={BLOCK_TEXT.down}
              disabled={busy || !sectionInfo.can_down}
              onClick={() => void runSection('down', sectionInfo.block.block_id)}
            >
              <ArrowDown size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.change}
              title={BLOCK_TEXT.change}
              disabled={busy}
              onClick={handleChangeSection}
            >
              <Pencil size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.delete}
              title={BLOCK_TEXT.delete}
              aria-haspopup="dialog"
              aria-expanded={state.delete_confirm}
              disabled={busy}
              onClick={requestDelete}
            >
              <Trash2 size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.more}
              title={BLOCK_TEXT.more}
              aria-haspopup="menu"
              aria-expanded={state.more_open}
              aria-controls={state.more_open ? moreMenuId : undefined}
              disabled={busy}
              onClick={() => dispatch({ type: 'open_more' })}
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
          </div>

          {state.more_open ? (
            <div className="fs-blocks-menu" id={moreMenuId} role="menu" aria-label={BLOCK_TEXT.more}>
              <button
                type="button"
                role="menuitem"
                className="fs-blocks-menu-item"
                disabled={busy}
                onClick={() => void runSection('copy', sectionInfo.block.block_id)}
              >
                <Copy size={14} aria-hidden="true" />
                <span>{BLOCK_TEXT.copy_section}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="fs-blocks-menu-item"
                disabled={busy}
                onClick={() => void runSection('hide', sectionInfo.block.block_id)}
              >
                <EyeOff size={14} aria-hidden="true" />
                <span>{BLOCK_TEXT.hide_section}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="fs-blocks-menu-item"
                disabled={busy}
                onClick={() => void runSection('show', sectionInfo.block.block_id)}
              >
                <Eye size={14} aria-hidden="true" />
                <span>{BLOCK_TEXT.show_section}</span>
              </button>
            </div>
          ) : null}

          {state.delete_confirm ? (
            <div
              className="fs-blocks-confirm"
              role="alertdialog"
              aria-labelledby={deleteTitleId}
              aria-busy={busy}
            >
              <p id={deleteTitleId} className="fs-blocks-confirm-text">
                {BLOCK_TEXT.delete_question}
              </p>
              <div className="fs-blocks-confirm-row">
                <button
                  type="button"
                  className="fs-blocks-btn"
                  disabled={busy}
                  onClick={() => void askDelete()}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>{BLOCK_TEXT.delete_confirm}</span>
                </button>
                <button
                  type="button"
                  className="fs-blocks-btn"
                  disabled={busy}
                  onClick={() => dispatch({ type: 'cancel_delete' })}
                >
                  {BLOCK_TEXT.cancel}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {pictureInfo ? (
        <div
          className="fs-blocks-bar fs-blocks-picture-bar"
          role="toolbar"
          aria-label={BLOCK_TEXT.picture_toolbar}
          aria-busy={busy}
          data-bar="picture"
        >
          <div className="fs-blocks-row">
            <button
              type="button"
              className={hiddenPicture ? 'fs-blocks-btn fs-blocks-btn-pressed' : 'fs-blocks-btn'}
              aria-label={hiddenPicture ? BLOCK_TEXT.show_picture : BLOCK_TEXT.hide_picture}
              title={hiddenPicture ? BLOCK_TEXT.show_picture : BLOCK_TEXT.hide_picture}
              aria-pressed={hiddenPicture}
              disabled={busy}
              onClick={() => void toggleVisible()}
            >
              {hiddenPicture ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
              <span>{hiddenPicture ? BLOCK_TEXT.show_short : BLOCK_TEXT.hide_short}</span>
            </button>

            <form className="fs-blocks-field" onSubmit={(event) => void submitCorner(event)} noValidate>
              <label className="fs-blocks-label" htmlFor={cornerId}>
                {BLOCK_TEXT.corner}
              </label>
              <input
                id={cornerId}
                className="fs-blocks-input"
                type="number"
                inputMode="numeric"
                min={CORNER_RANGE.min}
                max={CORNER_RANGE.max}
                step={1}
                aria-label={BLOCK_TEXT.corner_input}
                placeholder="0-48"
                value={state.corner_text}
                disabled={busy}
                onChange={(event) => onCornerInput(event.target.value)}
              />
              <button
                type="submit"
                className="fs-blocks-btn"
                aria-label={BLOCK_TEXT.apply_corner}
                disabled={busy}
              >
                {BLOCK_TEXT.apply}
              </button>
            </form>

            <div className="fs-blocks-field">
              <label className="fs-blocks-label" htmlFor={fitId}>
                {BLOCK_TEXT.fit}
              </label>
              <select
                id={fitId}
                className="fs-blocks-select"
                aria-label={BLOCK_TEXT.fit_input}
                value={state.fit}
                disabled={busy}
                onChange={(event) => void onFitChange(event.target.value)}
              >
                {state.fit === 'mixed' ? (
                  <option value="mixed" disabled>
                    {BLOCK_TEXT.fit_mixed_label}
                  </option>
                ) : null}
                {FIT_VALUES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </div>

            <form className="fs-blocks-field" onSubmit={(event) => void submitOpacity(event)} noValidate>
              <label className="fs-blocks-label" htmlFor={opacityId}>
                {BLOCK_TEXT.opacity}
              </label>
              <input
                id={opacityId}
                className="fs-blocks-input"
                type="number"
                inputMode="numeric"
                min={OPACITY_RANGE.min}
                max={OPACITY_RANGE.max}
                step={1}
                aria-label={BLOCK_TEXT.opacity_input}
                placeholder="10-100"
                value={state.opacity_text}
                disabled={busy}
                onChange={(event) => onOpacityInput(event.target.value)}
              />
              <button
                type="submit"
                className="fs-blocks-btn"
                aria-label={BLOCK_TEXT.apply_opacity}
                disabled={busy}
              >
                {BLOCK_TEXT.apply}
              </button>
            </form>

            <button
              type="button"
              className="fs-blocks-btn"
              aria-label={BLOCK_TEXT.swap_picture}
              title={BLOCK_TEXT.swap_picture}
              disabled={busy}
              onClick={openSwap}
            >
              {BLOCK_TEXT.swap_picture}
            </button>

            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.previous_picture}
              title={BLOCK_TEXT.previous_picture}
              disabled={busy || !pictureInfo.has_previous}
              onClick={() => stepPicture('previous')}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.next_picture}
              title={BLOCK_TEXT.next_picture}
              disabled={busy || !pictureInfo.has_next}
              onClick={() => stepPicture('next')}
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-blocks-icon-btn"
              aria-label={BLOCK_TEXT.close_bar}
              title={BLOCK_TEXT.close_bar}
              disabled={busy}
              onClick={closeBar}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      <div className="fs-blocks-gaps" role="group" aria-label={BLOCK_TEXT.new_section} data-section-count={sectionCount}>
        {gaps.map((gap) => {
          const menuId = `${baseId}-gap-${gap.index}`;
          const open = state.gap_menu === gap.index;
          return (
            <div
              key={gap.index}
              className="fs-blocks-gap"
              data-gap-index={gap.index}
              data-after-block-id={gap.after_block_id ?? ''}
              data-before-block-id={gap.before_block_id ?? ''}
              {...(line && gap === lineGap
                ? { 'data-line': line.on ? 'on' : 'off', 'data-side': line.side, style: { top: line.top - 12 } }
                : {})}
            >
              <button
                type="button"
                className="fs-blocks-gap-btn"
                aria-label={`${BLOCK_TEXT.new_section} ${gap.label}`}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                disabled={busy}
                onClick={() => openGapMenu(gap.index)}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{BLOCK_TEXT.new_section}</span>
              </button>
              {open ? (
                <div className="fs-blocks-menu-wrap">
                  <div id={menuId} className="fs-blocks-menu" role="menu" aria-label={`${BLOCK_TEXT.new_section} ${gap.label}`}>
                    <button
                      type="button"
                      role="menuitem"
                      className="fs-blocks-menu-item"
                      disabled={busy}
                      onClick={() => askAgentHere(gap)}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      <span>{BLOCK_TEXT.ask_agent_write}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="fs-blocks-menu-item"
                      disabled={busy || !gap.can_copy_above}
                      onClick={() => {
                        if (gap.after_block_id !== null) void runSection('copy', gap.after_block_id);
                      }}
                    >
                      <Copy size={14} aria-hidden="true" />
                      <span>{BLOCK_TEXT.copy_section_above}</span>
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {state.error ? (
        <p role="alert" className="fs-blocks-alert">
          {state.error}
        </p>
      ) : null}
      {state.notice ? (
        <p role="status" className="fs-blocks-notice">
          {state.notice}
        </p>
      ) : null}

      <SwapPictureWindow
        open={state.swap_open}
        items={media.items}
        choice={state.swap_choice}
        busy={busy}
        loading={media.loading}
        error={media.error}
        onChoose={(media_ref) => dispatch({ type: 'choose_swap', media_ref })}
        onCancel={() => dispatch({ type: 'close_swap' })}
        onUse={() => void runSwap()}
      />
    </div>
  );
}
