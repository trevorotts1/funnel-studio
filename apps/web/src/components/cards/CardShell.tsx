import * as React from 'react';
import { staleWords } from '../../lib/cards';
import { cx } from '../ui/primitives';

// Small shared pieces of F77's card shells. State is always shown in words
// (docs/Ultimate-Funnel.spec.md, F76-A4 and F77-A2), never by colour alone.

export function StateLine({
  state,
  word,
  className,
}: {
  state: string;
  word: string;
  className?: string;
}) {
  return (
    <p
      data-card-state-word={state}
      className={cx(
        'm-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--fs-ink-muted)]',
        className,
      )}
    >
      {word}
    </p>
  );
}

export function StaleBanner({ updatedAt }: { updatedAt: string | null | undefined }) {
  return (
    <div
      role="note"
      data-stale="true"
      className="rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-2 py-1"
    >
      <p className="m-0 text-[11px] font-semibold text-[color:var(--fs-ink)]">{staleWords(updatedAt)}</p>
    </div>
  );
}
