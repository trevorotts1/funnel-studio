'use client';

import * as React from 'react';
import { Check } from 'lucide-react';
import {
  savedMarkForState,
  savedMarkFromOutcome,
  savedMarkFromOutcomes,
  type SavedMarkInfo,
  type SavedMarkState,
} from '../../lib/history';
import { HISTORY_CSS } from './styles';

// S6 — the saved mark in the editor's top bar (fills the editor-saved-mark
// part slot of F80). Its words come only from a command's stored outcome:
//   queued/running -> "Saving"
//   done           -> a tick and "Saved as draft"
//   refused/failed -> "Not saved" with the reason
// There is no timer here: the mark never changes by itself.

export type SavedMarkProps = {
  page_ref?: string;
  revision?: number;
  outcome?: unknown;
  // Newest first, when the host keeps several stored outcomes for the page.
  outcomes?: readonly unknown[];
  status?: SavedMarkState;
  reason?: string | null;
};

export function savedMarkInfoFor(props: Pick<SavedMarkProps, 'outcome' | 'outcomes' | 'status' | 'reason'>): SavedMarkInfo {
  if (props.status !== undefined) return savedMarkForState(props.status, props.reason);
  if (props.outcome !== undefined) return savedMarkFromOutcome(props.outcome);
  if (props.outcomes !== undefined) return savedMarkFromOutcomes(props.outcomes);
  return savedMarkForState('idle');
}

export function SavedMark(props: SavedMarkProps) {
  const info = savedMarkInfoFor(props);
  if (info.state === 'idle') return null;
  return (
    <>
      <style>{HISTORY_CSS}</style>
      <span
        className="fs-saved-mark"
        role="status"
        aria-live="polite"
        data-save-state={info.state}
        data-page={props.page_ref}
        data-revision={props.revision}
      >
        {info.state === 'saved' ? <Check size={14} aria-hidden="true" /> : null}
        <span className="fs-saved-mark-label">{info.label}</span>
        {info.state === 'refused' && info.reason ? (
          <span className="fs-saved-mark-reason">{info.reason}</span>
        ) : null}
      </span>
    </>
  );
}
