'use client';

import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  POINT_AND_TELL_ARM_EVENT,
  POINT_AND_TELL_CANCEL_EVENT,
  POINT_AND_TELL_LABEL,
  POINT_AND_TELL_PICK_EVENT,
  initialPointAndTellState,
  pointAndTellReducer,
  type PointAndTellChip,
  type PointAndTellState,
} from '../../lib/select';
import { SELECT_CSS } from './styles';

export const POINT_AND_TELL_HINT = 'Click a block in the page to put it in the box. Escape leaves this.';
export const REMOVE_CHIP_LABEL = 'Remove point and tell chip';

export function PointAndTellChipView({ chip, onClear }: { chip: PointAndTellChip; onClear?: () => void }) {
  return (
    <span className="fs81-pt-chip" data-component="point-and-tell-chip" data-page-ref={chip.page_ref} data-block-id={chip.block_id}>
      <span className="fs81-pt-chip-text">{chip.text}</span>
      {onClear ? (
        <button type="button" className="fs81-pt-chip-x" aria-label={REMOVE_CHIP_LABEL} onClick={onClear}>
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

export type PointAndTellButtonProps = {
  page_ref?: string | null;
  chip?: PointAndTellChip | null;
  on_pick?: (chip: PointAndTellChip) => void;
  on_clear?: () => void;
  on_arm?: (armed: boolean) => void;
  disabled?: boolean;
};

function announceArm(active: boolean, pageRef: string | null | undefined) {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(POINT_AND_TELL_ARM_EVENT, { detail: { active, page_ref: pageRef ?? null } }));
  } catch {
    // Without a window the button still toggles; the editor frame is absent anyway.
  }
}

// "Point and tell": the button in the docked agent's box. Arming turns the
// next block click into one chip naming the page, the block and its first
// words. It sends nothing by itself; Escape leaves the picker and clears the
// pending chip. Nothing here holds or calls a command runner.
export function PointAndTellButton({
  page_ref = null,
  chip,
  on_pick,
  on_clear,
  on_arm,
  disabled = false,
}: PointAndTellButtonProps) {
  const [state, setState] = useState<PointAndTellState>(() => initialPointAndTellState(chip ?? null));
  const armedRef = useRef(state.armed);
  armedRef.current = state.armed;

  useEffect(() => {
    if (chip !== undefined) setState((current) => ({ ...current, chip: chip ?? null }));
  }, [chip]);

  useEffect(() => {
    function onPicked(event: Event) {
      const detail = (event as CustomEvent<PointAndTellChip | null>).detail;
      if (!detail) return;
      setState((current) => pointAndTellReducer(current, { type: 'pick', chip: detail }));
      on_pick?.(detail);
    }
    function onCancelled() {
      setState((current) => pointAndTellReducer(current, { type: 'cancel' }));
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !armedRef.current) return;
      setState((current) => pointAndTellReducer(current, { type: 'cancel' }));
      announceArm(false, page_ref);
      on_arm?.(false);
    }
    window.addEventListener(POINT_AND_TELL_PICK_EVENT, onPicked);
    window.addEventListener(POINT_AND_TELL_CANCEL_EVENT, onCancelled);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener(POINT_AND_TELL_PICK_EVENT, onPicked);
      window.removeEventListener(POINT_AND_TELL_CANCEL_EVENT, onCancelled);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [on_pick, on_arm, page_ref]);

  function toggle() {
    if (disabled) return;
    const next = !state.armed;
    setState((current) => pointAndTellReducer(current, next ? { type: 'arm' } : { type: 'cancel' }));
    announceArm(next, page_ref);
    on_arm?.(next);
  }

  function clearChip() {
    setState((current) => pointAndTellReducer(current, { type: 'clear' }));
    on_clear?.();
  }

  return (
    <div className="fs81-pt" data-component="point-and-tell">
      <style>{SELECT_CSS}</style>
      <button
        type="button"
        className="fs81-pt-btn"
        aria-pressed={state.armed}
        disabled={disabled}
        onClick={toggle}
      >
        {POINT_AND_TELL_LABEL}
      </button>
      {state.armed ? (
        <span className="fs81-pt-hint" role="status">
          {POINT_AND_TELL_HINT}
        </span>
      ) : null}
      {state.chip ? <PointAndTellChipView chip={state.chip} onClear={clearChip} /> : null}
    </div>
  );
}
