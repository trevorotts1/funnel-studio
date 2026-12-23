'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import {
  DRAFTS_HEADING,
  GO_LIVE_HEADING,
  changeHref,
  changesSummary,
  fetchChangesView,
  makerLabel,
  postAcceptChanges,
  postDiscardChanges,
  postUndoChangeLine,
  type ChangeGroup,
  type ChangeLine,
  type ChangesView,
} from '../../lib/changes';
import { Button, LoadingCard, Tag, Window, cx } from '../ui/primitives';

// The changes bar above the bottom box (S4, and the docked agent). F75 mounts
// it through the changes-bar part slot:
//   <ChangesBar chat_id={chatId} page_ref={openPageRef} />
// Accept keeps drafts at once; anything that goes live first waits for the
// confirmation sheet, which lists the approval's own words. Discard shows the
// list again and asks once more before queueing the undo. Every control is a
// real button or link in reading order, so the bar is reachable by keyboard;
// the count lives in a polite live region for screen readers.

export type ChangesBarProps = {
  chat_id: string;
  page_ref?: string | null;
  // Stand-in view for rendering without a network call; when omitted the bar
  // loads GET /api/changes for the signed-in company.
  changes?: ChangesView;
  initial_open?: boolean;
  on_accept?: (chatId: string, confirmed: true) => Promise<ChangesView>;
  on_discard?: (chatId: string, confirmed: true) => Promise<ChangesView>;
  on_undo_line?: (chatId: string, page: string, revision: number, confirmed: true) => Promise<ChangesView>;
};

type UndoTarget = { page: string; revision: number; later: ChangeLine[] };

const ROW_TEXT = 'text-[13px] text-[color:var(--fs-ink)]';
const MUTED_TEXT = 'text-[11px] text-[color:var(--fs-ink-muted)]';

function lineKey(line: ChangeLine): string {
  return `${line.page}|${line.revision}`;
}

function LineRow({
  line,
  onUndo,
}: {
  line: ChangeLine;
  onUndo: (line: ChangeLine) => void;
}) {
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-1.5 py-1" data-line={`${line.page}|${line.revision}`}>
      <span className={`${ROW_TEXT} min-w-0 flex-1 [overflow-wrap:anywhere]`}>{line.description}</span>
      <Tag tone={line.maker === 'agent' ? 'accent' : 'green'}>{makerLabel(line.maker)}</Tag>
      <span className={MUTED_TEXT}>Revision {line.revision}</span>
      <a href={changeHref(line.page)} className={`${ROW_TEXT} underline underline-offset-2`}>
        Open
      </a>
      <button
        type="button"
        className="fs-btn fs-btn-ghost"
        aria-label={`Undo: ${line.description}`}
        onClick={() => onUndo(line)}
      >
        Undo
      </button>
    </li>
  );
}

function Section({
  heading,
  groups,
  lines,
  emptyText,
  onUndo,
  children,
}: {
  heading: string;
  groups: ChangeGroup[];
  lines: ChangeLine[];
  emptyText: string;
  onUndo: (line: ChangeLine) => void;
  children?: React.ReactNode;
}) {
  const keys = new Set(lines.map(lineKey));
  const visibleGroups = groups
    .map((group) => ({ group, lines: group.lines.filter((line) => keys.has(lineKey(line))) }))
    .filter((entry) => entry.lines.length > 0);
  return (
    <section aria-label={heading} className="flex min-w-0 flex-col gap-1">
      <h3 className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{heading}</h3>
      {children}
      {visibleGroups.length === 0 ? (
        <p className={`${MUTED_TEXT} m-0`}>{emptyText}</p>
      ) : (
        visibleGroups.map(({ group, lines: groupLines }) => (
          <div key={group.page} className="min-w-0">
            <h4 className={`${MUTED_TEXT} m-0 font-semibold uppercase tracking-[0.08em]`}>
              {group.page_key}
              {group.version ? `, version ${group.version}` : ''}
            </h4>
            <ul className="m-0 flex list-none flex-col p-0">
              {groupLines.map((line) => (
                <LineRow key={lineKey(line)} line={line} onUndo={onUndo} />
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}

export function ChangesBar({ chat_id, changes, initial_open = false, on_accept, on_discard, on_undo_line }: ChangesBarProps) {
  const [view, setView] = useState<ChangesView | null>(changes ?? null);
  const [loading, setLoading] = useState(changes === undefined);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(initial_open);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const [undoTarget, setUndoTarget] = useState<UndoTarget | null>(null);
  const [busy, setBusy] = useState<'accept' | 'discard' | 'undo' | null>(null);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    if (changes !== undefined) return;
    let cancelled = false;
    fetchChangesView(chat_id)
      .then((loaded) => {
        if (cancelled) return;
        setView(loaded);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setView(null);
        setLoading(false);
        setLoadError('The changes could not be loaded right now.');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const accept = on_accept ?? ((id: string) => postAcceptChanges(id));
  const discard = on_discard ?? ((id: string) => postDiscardChanges(id));
  const undoLine = on_undo_line ?? ((id: string, page: string, revision: number) => postUndoChangeLine(id, page, revision));

  async function runBusy(kind: 'accept' | 'discard' | 'undo', work: () => Promise<ChangesView>, done: string): Promise<void> {
    setBusy(kind);
    setActionError('');
    try {
      const next = await work();
      setView(next);
      setNotice(done);
      setDiscardConfirm(false);
      setUndoTarget(null);
      setSheetOpen(false);
      if (next.count === 0) setOpen(false);
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : 'That could not be done right now.');
    } finally {
      setBusy(null);
    }
  }

  function startAccept() {
    if (!view) return;
    // One extra press, only when something goes live.
    if (view.go_live.length > 0) {
      setSheetOpen(true);
      return;
    }
    void runBusy('accept', () => accept(chat_id, true), 'Changes accepted.');
  }

  function startUndo(line: ChangeLine) {
    const group = view?.groups.find((entry) => entry.page === line.page);
    const later = group ? group.lines.filter((entry) => entry.revision > line.revision) : [];
    setUndoTarget({ page: line.page, revision: line.revision, later });
    setDiscardConfirm(false);
  }

  const summary = view ? changesSummary(view) : '';
  const busyAny = busy !== null;

  return (
    <section aria-label="Changes" data-changes-bar="true" className="flex min-w-0 flex-col gap-1">
      {/* The count is announced to screen readers whenever it changes. */}
      <span className="sr-only" role="status" aria-live="polite">
        {summary}
      </span>

      {loading ? (
        <LoadingCard label="Loading changes" lines={2} />
      ) : loadError ? (
        <p role="alert" className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">
          {loadError}
        </p>
      ) : !view || view.count === 0 ? null : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="fs-btn fs-btn-ghost"
              aria-expanded={open}
              aria-label={open ? `Hide the changes list (${summary})` : `Show the changes list (${summary})`}
              onClick={() => setOpen((value) => !value)}
            >
              <ChevronDown size={16} aria-hidden="true" className={cx(open && 'rotate-180')} />
              <span>{summary}</span>
            </button>
            <button
              type="button"
              className="fs-btn"
              disabled={busyAny}
              onClick={() => {
                setDiscardConfirm(true);
                setUndoTarget(null);
                setOpen(true);
              }}
            >
              Discard
            </button>
            <button
              type="button"
              className="fs-btn fs-btn-success"
              disabled={busyAny}
              aria-busy={busy === 'accept'}
              onClick={startAccept}
            >
              {busy === 'accept' ? (
                <>
                  <Loader2 size={16} aria-hidden="true" className="animate-spin" />
                  <span>Working</span>
                </>
              ) : (
                'Accept'
              )}
            </button>
          </div>

          {actionError ? (
            <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
              {actionError}
            </p>
          ) : notice ? (
            <p role="status" className={`${MUTED_TEXT} m-0`}>
              {notice}
            </p>
          ) : null}

          {open ? (
            <div className="flex min-w-0 flex-col gap-3 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel)] p-2">
              <Section
                heading={DRAFTS_HEADING}
                groups={view.groups}
                lines={view.drafts}
                emptyText="Nothing is only a draft."
                onUndo={startUndo}
              />
              <Section
                heading={GO_LIVE_HEADING}
                groups={view.groups}
                lines={view.go_live_lines}
                emptyText="Nothing needs your yes."
                onUndo={startUndo}
              >
                {view.go_live.length > 0 ? (
                  <div className="flex min-w-0 flex-col gap-1">
                    {view.go_live.map((item) => (
                      <div key={item.approval_id} className="min-w-0">
                        {item.words.map((word, index) => (
                          <p key={index} className={`${MUTED_TEXT} m-0`}>
                            {word}
                          </p>
                        ))}
                      </div>
                    ))}
                  </div>
                ) : null}
              </Section>

              {undoTarget ? (
                <div role="alertdialog" aria-label="Undo this change" className="flex min-w-0 flex-col gap-1.5 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2">
                  <p className={`${ROW_TEXT} m-0`}>
                    {undoTarget.later.length > 0
                      ? `Undoing this change also undoes: ${undoTarget.later.map((line) => line.description).join('; ')}.`
                      : `This returns the page to revision ${undoTarget.revision - 1}.`}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      className="fs-btn fs-btn-primary"
                      disabled={busyAny}
                      aria-busy={busy === 'undo'}
                      onClick={() =>
                        void runBusy(
                          'undo',
                          () => undoLine(chat_id, undoTarget.page, undoTarget.revision, true),
                          'Change undone.',
                        )
                      }
                    >
                      {busy === 'undo' ? (
                        <>
                          <Loader2 size={16} aria-hidden="true" className="animate-spin" />
                          <span>Working</span>
                        </>
                      ) : (
                        'Undo this change'
                      )}
                    </button>
                    <button type="button" className="fs-btn fs-btn-ghost" disabled={busyAny} onClick={() => setUndoTarget(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {discardConfirm ? (
                <div role="alertdialog" aria-label="Discard these changes" className="flex min-w-0 flex-col gap-1.5 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2">
                  <p className={`${ROW_TEXT} m-0`}>
                    Discard these changes? Each page goes back to before these changes, and anything waiting for your yes
                    is answered with changes requested.
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      className="fs-btn fs-btn-primary"
                      disabled={busyAny}
                      aria-busy={busy === 'discard'}
                      onClick={() => void runBusy('discard', () => discard(chat_id, true), 'Changes discarded.')}
                    >
                      {busy === 'discard' ? (
                        <>
                          <Loader2 size={16} aria-hidden="true" className="animate-spin" />
                          <span>Working</span>
                        </>
                      ) : (
                        'Discard these changes'
                      )}
                    </button>
                    <button type="button" className="fs-btn fs-btn-ghost" disabled={busyAny} onClick={() => setDiscardConfirm(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      <Window
        title="Accept changes"
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        footer={
          <>
            <Button variant="ghost" disabled={busyAny} onClick={() => setSheetOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="success"
              disabled={!view || view.go_live.length === 0 || busyAny}
              aria-busy={busy === 'accept'}
              onClick={() => void runBusy('accept', () => accept(chat_id, true), 'Changes accepted.')}
            >
              {busy === 'accept' ? (
                <>
                  <Loader2 size={16} aria-hidden="true" className="animate-spin" />
                  <span>Working</span>
                </>
              ) : (
                'Accept'
              )}
            </Button>
          </>
        }
      >
        <div className="flex min-w-0 flex-col gap-2">
          <p className={`${ROW_TEXT} m-0`}>These changes go live:</p>
          {view?.go_live.map((item) => (
            <div key={item.approval_id} className="min-w-0">
              {item.words.map((word, index) => (
                <p key={index} className={`${ROW_TEXT} m-0`}>
                  {word}
                </p>
              ))}
            </div>
          ))}
          <p className={`${MUTED_TEXT} m-0`}>Everything else stays as a draft.</p>
        </div>
      </Window>
    </section>
  );
}
