'use client';

import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { BlockMap } from '../../lib/contract/blocks';
import type { Look } from '../ui/tokens';
import {
  MESSAGE_APPLY_WORDS,
  MESSAGE_CANCEL_EDIT,
  MESSAGE_CANCEL_WORDS,
  MESSAGE_CHANGE_WORDS,
  MESSAGE_DISABLE,
  MESSAGE_EDIT_START,
  MESSAGE_ENABLE,
  MESSAGE_HELLO,
  MESSAGE_HOVER,
  MESSAGE_PICKED,
  MESSAGE_PICK_CANCELLED,
  MESSAGE_PICK_MODE,
  MESSAGE_READY,
  MESSAGE_REFUSE_WORDS,
  MESSAGE_SELECT,
  MESSAGE_SELECT_CANCEL,
  POINT_AND_TELL_ARM_EVENT,
  POINT_AND_TELL_CANCEL_EVENT,
  POINT_AND_TELL_PICK_EVENT,
  blockLabel,
  chipFromPicked,
  isEditableKind,
  parseCancelWordsMessage,
  parseChangeWordsMessage,
  parseEditStartMessage,
  parseReadyMessage,
  parseSelectionMessage,
  selectionChannel,
  type PointAndTellChip,
  type SelectionReport,
} from '../../lib/select';
import {
  CURRENT_TEXT_LABEL,
  initialEditState,
  editReducer,
  requestWordChange,
  storedBlockStyle,
  runStylePress,
  type EditNotice,
  type EditState,
  type RunCommand,
  type StyleValue,
  type TextBarProperty,
} from '../../lib/edit';
import { TextBar } from './TextBar';
import { SELECT_CSS } from './styles';

export type EditorSelectionProps = {
  page_ref: string;
  revision: number;
  block_map: BlockMap;
  run_command?: RunCommand;
  look?: Look;
  palette?: readonly string[];
  html?: string;
  on_picked?: (chip: PointAndTellChip) => void;
  on_revision?: (revision: number) => void;
  on_select_block?: (block_id: string | null) => void;
};

type FrameMessage = Record<string, unknown>;

function isChildFrame(source: MessageEventSource | null): source is Window {
  if (!source || typeof window === 'undefined') return false;
  try {
    const frames = window.frames;
    for (let index = 0; index < frames.length; index += 1) {
      if (frames[index] === source) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function postToFrame(frame: Window | null, message: FrameMessage): void {
  if (!frame) return;
  try {
    frame.postMessage(message, '*');
  } catch {
    // A frame that has gone away takes nothing with it.
  }
}

export function EditNoticeView({ notice, currentTextLabel = CURRENT_TEXT_LABEL }: { notice: EditNotice; currentTextLabel?: string }) {
  return (
    <div className="fs81-notice" role={notice.kind === 'refused' ? 'alert' : 'status'} data-notice={notice.kind}>
      <span className="fs81-notice-reason">{notice.reason}</span>
      {notice.current_text !== null ? (
        <span className="fs81-notice-current">
          {currentTextLabel}: {notice.current_text}
        </span>
      ) : null}
    </div>
  );
}

// F81's part mounted by the editor frame in the `editor-selection` slot: it
// speaks to the selection script inside the preview copy by window messages,
// draws the text bar for the selected text block, runs each change as one
// engine command and shows the engine's reason when it refuses one.
export function EditorSelection({
  page_ref,
  revision,
  block_map,
  run_command,
  look = 'dark',
  palette = [],
  html = '',
  on_picked,
  on_revision,
  on_select_block,
}: EditorSelectionProps) {
  const channel = selectionChannel(page_ref, revision);
  const [state, setState] = useState<EditState>(() => initialEditState(revision));
  const [hover, setHover] = useState<SelectionReport | null>(null);
  const frameRef = useRef<Window | null>(null);
  const armedRef = useRef(false);
  const stateRef = useRef(state);
  const mapRef = useRef(block_map);
  const pageRefRef = useRef(page_ref);
  const channelRef = useRef(channel);
  const runCommandRef = useRef(run_command);
  const paletteRef = useRef(palette);
  const onPickedRef = useRef(on_picked);
  const onRevisionRef = useRef(on_revision);
  const onSelectBlockRef = useRef(on_select_block);

  stateRef.current = state;
  mapRef.current = block_map;
  pageRefRef.current = page_ref;
  channelRef.current = channel;
  runCommandRef.current = run_command;
  paletteRef.current = palette;
  onPickedRef.current = on_picked;
  onRevisionRef.current = on_revision;
  onSelectBlockRef.current = on_select_block;

  useEffect(() => {
    setState(initialEditState(revision));
  }, [page_ref, revision]);

  useEffect(() => {
    let live = true;
    const myChannel = channel;
    frameRef.current = null;

    function tellFrames(message: FrameMessage) {
      if (typeof window === 'undefined') return;
      try {
        const frames = window.frames;
        for (let index = 0; index < frames.length; index += 1) {
          postToFrame(frames[index], message);
        }
      } catch {
        // No child frame yet; its own ready message will arrive on load.
      }
    }

    async function handleWordChange(data: FrameMessage) {
      const parsed = parseChangeWordsMessage(data, mapRef.current);
      if (!parsed) return;
      setState((current) => editReducer(current, { type: 'edit-commit' }));
      const outcome = await requestWordChange(
        {
          page_ref: pageRefRef.current,
          revision: stateRef.current.revision,
          block_map: mapRef.current,
          block_id: parsed.block_id,
          offset: parsed.run_start,
          old_text: parsed.old_words,
          old_display: parsed.old_display,
          new_text: parsed.new_words,
        },
        { run_command: runCommandRef.current },
      );
      if (!live) return;
      const frame = frameRef.current;
      if (outcome.ok) {
        setState((current) =>
          editReducer(current, {
            type: 'words-applied',
            block_id: parsed.block_id,
            run_start: parsed.run_start,
            new_words: parsed.new_words,
            revision: outcome.revision,
          }),
        );
        postToFrame(frame, {
          type: MESSAGE_APPLY_WORDS,
          channel: myChannel,
          block_id: parsed.block_id,
          run_start: parsed.run_start,
          new_words: parsed.new_words,
        });
        if (outcome.revision && outcome.revision !== stateRef.current.revision) {
          onRevisionRef.current?.(outcome.revision);
        }
      } else {
        const currentText = outcome.current_text ?? parsed.old_display;
        setState((current) =>
          editReducer(current, {
            type: 'words-refused',
            block_id: parsed.block_id,
            run_start: parsed.run_start,
            reason: outcome.reason ?? 'That change was refused. Nothing was changed.',
            current_text: currentText,
          }),
        );
        postToFrame(frame, {
          type: MESSAGE_REFUSE_WORDS,
          channel: myChannel,
          block_id: parsed.block_id,
          run_start: parsed.run_start,
          current_text: currentText,
        });
      }
    }

    function onMessage(event: MessageEvent) {
      if (!isChildFrame(event.source)) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      const message = data as FrameMessage;
      if (message.channel !== myChannel) return;
      if (message.type === MESSAGE_READY) {
        if (!parseReadyMessage(message, mapRef.current)) return;
        frameRef.current = event.source;
        postToFrame(event.source, { type: MESSAGE_ENABLE, channel: myChannel });
        if (armedRef.current) postToFrame(event.source, { type: MESSAGE_PICK_MODE, channel: myChannel, active: true });
        return;
      }
      if (message.type === MESSAGE_HOVER || message.type === MESSAGE_SELECT) {
        const report = parseSelectionMessage(message, mapRef.current);
        if (!report) return;
        setHover(report);
        if (report.action === 'select') {
          setState((current) => editReducer(current, { type: 'select', block_id: report.block_id, kind: report.kind }));
          onSelectBlockRef.current?.(report.block_id);
        }
        return;
      }
      if (message.type === MESSAGE_SELECT_CANCEL) {
        setHover(null);
        setState((current) => editReducer(current, { type: 'clear-selection' }));
        onSelectBlockRef.current?.(null);
        return;
      }
      if (message.type === MESSAGE_EDIT_START) {
        const started = parseEditStartMessage(message, mapRef.current);
        if (!started) return;
        setState((current) =>
          editReducer(current, {
            type: 'edit-start',
            editing: {
              block_id: started.block_id,
              kind: started.kind,
              run_start: started.run_start,
              run_end: started.run_start,
              old_display: '',
              current_words: '',
            },
          }),
        );
        return;
      }
      if (message.type === MESSAGE_CANCEL_WORDS) {
        if (!parseCancelWordsMessage(message, mapRef.current)) return;
        setState((current) => editReducer(current, { type: 'edit-cancel' }));
        return;
      }
      if (message.type === MESSAGE_CHANGE_WORDS) {
        void handleWordChange(message);
        return;
      }
      if (message.type === MESSAGE_PICKED) {
        const chip = chipFromPicked(pageRefRef.current, mapRef.current, message);
        if (!chip) return;
        armedRef.current = false;
        try {
          window.dispatchEvent(new CustomEvent(POINT_AND_TELL_PICK_EVENT, { detail: chip }));
        } catch {
          // The event bus is a convenience; the callback below is the contract.
        }
        onPickedRef.current?.(chip);
        return;
      }
      if (message.type === MESSAGE_PICK_CANCELLED) {
        armedRef.current = false;
        try {
          window.dispatchEvent(new CustomEvent(POINT_AND_TELL_CANCEL_EVENT));
        } catch {
          // Nothing to tell when there is no window.
        }
      }
    }

    function onArm(event: Event) {
      const detail = (event as CustomEvent<{ active?: boolean }>).detail;
      armedRef.current = Boolean(detail && detail.active === true);
      postToFrame(frameRef.current, { type: MESSAGE_PICK_MODE, channel: myChannel, active: armedRef.current });
    }

    window.addEventListener('message', onMessage);
    window.addEventListener(POINT_AND_TELL_ARM_EVENT, onArm);
    tellFrames({ type: MESSAGE_HELLO, channel: myChannel });

    return () => {
      live = false;
      window.removeEventListener('message', onMessage);
      window.removeEventListener(POINT_AND_TELL_ARM_EVENT, onArm);
      postToFrame(frameRef.current, { type: MESSAGE_DISABLE, channel: myChannel });
    };
  }, [channel]);

  async function handleStyle(property: TextBarProperty, value: StyleValue) {
    const current = stateRef.current;
    const blockId = current.selected_block_id;
    if (!blockId || current.pending) return;
    const { state: next, outcome } = await runStylePress(
      current,
      {
        page_ref: pageRefRef.current,
        revision: current.revision,
        block_id: blockId,
        property,
        value,
      },
      { run_command: runCommandRef.current, palette: paletteRef.current },
    );
    // Another block may have been chosen, or this one let go, while the engine answered.
    setState(({ selected_block_id, selected_kind, editing }) => ({ ...next, selected_block_id, selected_kind, editing }));
    if (outcome.ok && outcome.revision && outcome.revision !== current.revision) {
      onRevisionRef.current?.(outcome.revision);
    }
  }

  function handleEscape() {
    postToFrame(frameRef.current, { type: MESSAGE_CANCEL_EDIT, channel: channelRef.current });
    setState((current) => editReducer(current, { type: 'edit-cancel' }));
  }

  const selectedKind = state.selected_kind ?? state.editing?.kind ?? null;
  const showTextBar = Boolean(state.selected_block_id && selectedKind && isEditableKind(selectedKind));
  const selectedBlock = block_map.blocks.find((block) => block.block_id === state.selected_block_id);
  // The stored page holds what earlier presses did, so a control can be turned off again.
  const applied = selectedBlock
    ? { ...storedBlockStyle(html, selectedBlock), ...state.applied_style[selectedBlock.block_id] }
    : {};

  return (
    <div className="fs81-selection" data-component="editor-selection" data-channel={channel} data-look={look}>
      <style>{SELECT_CSS}</style>
      <div className="sr-only" role="status" aria-live="polite">
        {hover ? `${hover.label} ${hover.block_id}` : ''}
      </div>

      {showTextBar && state.selected_block_id && selectedKind ? (
        <TextBar
          block_id={state.selected_block_id}
          block_label={blockLabel(selectedKind)}
          style={applied}
          palette={palette}
          pending={state.pending !== null}
          on_style={(property, value) => void handleStyle(property, value)}
          on_escape={handleEscape}
        />
      ) : null}

      {state.pending ? (
        <span className="fs81-sending" role="status">
          Saving
        </span>
      ) : null}

      {state.notice ? <EditNoticeView notice={state.notice} /> : null}
    </div>
  );
}
