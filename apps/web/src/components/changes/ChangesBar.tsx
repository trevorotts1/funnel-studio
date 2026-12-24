'use client';

import * as React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import {
  acceptChanges,
  approvalWords,
  barSummary,
  changesAnnouncement,
  discardChanges,
  fetchChanges,
  goLiveItems,
  planDiscard,
  planUndoLine,
  undoChangeLine,
  undoFailedWords,
  type AcceptDecisionInput,
  type ChangeLine,
  type ChangesActionResult,
  type ChangesClientResult,
  type ChangesOverview,
  type GoLiveItem,
  type UndoLinePreview,
} from '../../lib/changes';
import { approvalActionWords, approvalTargetWords, moneyWords, timeWords } from '../../lib/cards';
import { Tag, Window } from '../ui/primitives';

// S4 and the docked agent — the changes bar above the bottom box. F75 mounts it
// through the changes-bar part slot:
//   <ChangesBar chat_id={chatId} page_ref={pageRef} />
// The bar counts everything changed and not yet approved since the owner last
// accepted or discarded. It opens to a grouped list with two plain parts. Accept
// shows the confirmation sheet before anything goes live; Discard shows the list
// again and asks once; each page line has its own Undo, naming any later line of
// the same page that goes with it.

export type ChangesView = 'bar' | 'list' | 'accept_sheet' | 'discard_confirm' | 'undo_confirm';

export type ChangesClientLike = {
  load: (chatId: string) => Promise<ChangesOverview>;
  accept: (
    chatId: string,
    options?: { request_key?: string; decisions?: AcceptDecisionInput[] },
  ) => Promise<ChangesClientResult>;
  discard: (chatId: string, options?: { request_key?: string }) => Promise<ChangesClientResult>;
  undoLine: (
    chatId: string,
    changeId: string,
    confirmed: boolean,
    options?: { request_key?: string; later_change_ids?: string[] },
  ) => Promise<ChangesClientResult>;
};

export type ChangesBarProps = {
  chat_id: string;
  page_ref?: string | null;
  // A new value reads the list again: a turn that ended may have changed things.
  refresh_key?: string;
  // Stand-in overview for rendering and tests without a network call; when
  // omitted the bar loads GET /api/changes?chat_id=... for the signed-in company.
  overview?: ChangesOverview;
  initial_open?: boolean;
  initial_view?: ChangesView;
  initial_change_id?: string | null;
  // Render the working state (spinner in the button that is running).
  busy?: 'accept' | 'discard' | 'undo' | null;
  client?: Partial<ChangesClientLike>;
};

// How often the list is read again while a queued undo is worked on, so its end is seen.
const UNDO_REFRESH_MS = 20_000;

export const CHANGES_CSS = `
.fs-changes { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-changes-bar { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; padding: var(--fs-space-xs) var(--fs-space-sm); background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); }
.fs-changes-toggle { display: inline-flex; align-items: center; gap: var(--fs-space-xs); min-height: var(--fs-row); min-width: 0; flex: 1 1 160px; text-align: left; color: var(--fs-ink); font-size: var(--fs-text-body); font-weight: 600; overflow-wrap: anywhere; }
.fs-changes-toggle:hover { color: var(--fs-accent); }
.fs-changes-buttons { display: inline-flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; }
.fs-changes-spin { animation: fs-changes-spin 900ms linear infinite; }
@keyframes fs-changes-spin { to { transform: rotate(360deg); } }
.fs-changes-panel { display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-md); background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); min-width: 0; }
.fs-changes-part { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-changes-part-heading { margin: 0; font-size: var(--fs-text-label); text-transform: uppercase; letter-spacing: 0.08em; color: var(--fs-ink-muted); }
.fs-changes-group { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-item-name { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-lines { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-line { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-height: var(--fs-row); min-width: 0; }
.fs-changes-maker { flex: none; }
.fs-changes-link { flex: 1 1 120px; min-width: 0; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-link:hover { color: var(--fs-accent); text-decoration: underline; }
.fs-changes-undo { flex: none; min-height: 28px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-changes-undo:hover:not(:disabled) { border-color: var(--fs-accent); }
.fs-changes-undo:disabled { opacity: 0.5; cursor: not-allowed; }
.fs-changes-empty, .fs-changes-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-changes-error { margin: 0; font-size: var(--fs-text-label); color: var(--fs-danger); overflow-wrap: anywhere; }
.fs-changes-confirm { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-sm); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); min-width: 0; }
.fs-changes-confirm-text { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-confirm-buttons { display: flex; justify-content: flex-end; gap: var(--fs-space-xs); flex-wrap: wrap; }
.fs-changes-sheet-intro { margin: 0 0 var(--fs-space-sm); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-sheet-item { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); margin-bottom: var(--fs-space-sm); min-width: 0; }
.fs-changes-sheet-item-name { margin: 0; font-size: var(--fs-text-body); font-weight: 700; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-sheet-lines { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-sheet-line { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; }
.fs-changes-sheet-link { color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-sheet-link:hover { color: var(--fs-accent); text-decoration: underline; }
.fs-changes-approval-words { margin: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-changes-approval-row { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-approval-words dt { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-changes-approval-words dd { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-sheet-page { padding: var(--fs-space-xs) 0; border-top: 1px solid var(--fs-line); display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-sheet-page-name { margin: 0; font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-sheet-page-line { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-changes-sheet-page-versions { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-sheet-version { display: flex; flex-direction: column; gap: 2px; color: var(--fs-ink-muted); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-changes-undo-warning { margin: 0; font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-undo-later { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-changes-undo-later-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-changes-undo-later-line { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-undo-line { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; margin: 0; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-changes-undo-item { color: var(--fs-ink-muted); }
@media (max-width: 767px) {
  .fs-changes-bar { align-items: stretch; }
  .fs-changes-toggle { flex-basis: 100%; }
  .fs-changes-buttons { justify-content: flex-end; }
  .fs-changes-panel { padding: var(--fs-space-sm); }
}
`;

function MakerTag({ line }: { line: Pick<ChangeLine, 'by_label'> }) {
  return (
    <Tag tone={line.by_label === 'you' ? 'accent' : 'neutral'} className="fs-changes-maker" data-maker={line.by_label}>
      {line.by_label}
    </Tag>
  );
}

function ApprovalWordsView({ item }: { item: GoLiveItem }) {
  const words = approvalWords(item.approval);
  return (
    <>
      <dl className="fs-changes-approval-words">
        <div className="fs-changes-approval-row">
          <dt>What goes live</dt>
          <dd>{words.plan}</dd>
        </div>
        <div className="fs-changes-approval-row">
          <dt>Who it reaches</dt>
          <dd>{words.audience}</dd>
        </div>
        <div className="fs-changes-approval-row">
          <dt>Action</dt>
          <dd>
            {approvalActionWords(item.approval)}: {approvalTargetWords(item.approval)}
          </dd>
        </div>
        <div className="fs-changes-approval-row">
          <dt>Undo</dt>
          <dd>{words.undo}</dd>
        </div>
        <div className="fs-changes-approval-row">
          <dt>Answer by</dt>
          <dd>{timeWords(words.expires_at)}</dd>
        </div>
        {item.approval.request.amount ? (
          <div className="fs-changes-approval-row">
            <dt>Amount</dt>
            <dd>{moneyWords(item.approval.request.amount)}</dd>
          </div>
        ) : null}
        {words.follow_up ? (
          <div className="fs-changes-approval-row">
            <dt>Follow-up</dt>
            <dd>{words.follow_up}</dd>
          </div>
        ) : null}
      </dl>
      {words.pages.length > 0 ? (
        <div data-sheet-pages="true">
          {words.pages.map((page, index) => (
            <div key={`${page.page_name}-${index}`} className="fs-changes-sheet-page">
              <p className="fs-changes-sheet-page-name">{page.page_name}</p>
              <p className="fs-changes-sheet-page-line">{page.address ? `Goes live at ${page.address}` : 'The live address is not known yet.'}</p>
              {page.split ? <p className="fs-changes-sheet-page-line">{page.split}</p> : null}
              <ul className="fs-changes-sheet-page-versions">
                {page.versions.map((version, versionIndex) => (
                  <li key={`${version.version_name}-${versionIndex}`} className="fs-changes-sheet-version">
                    <span>
                      {version.version_name}: Look: {version.look}
                    </span>
                    {version.look_lines.map((lookLine, lineIndex) => (
                      <span key={lineIndex}>{lookLine}</span>
                    ))}
                    {version.measured_checks.map((check, checkIndex) => (
                      <span key={checkIndex}>
                        {check.check_name}: {check.passed ? 'passed' : 'failed'}
                        {check.detail ? ` (${check.detail})` : ''}
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function ChangesBar({
  chat_id,
  page_ref = null,
  refresh_key,
  overview,
  initial_open,
  initial_view = 'bar',
  initial_change_id = null,
  busy = null,
  client,
}: ChangesBarProps) {
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const panelId = `${baseId}-changes-panel`;
  const [data, setData] = useState<ChangesOverview | null>(overview ?? null);
  const [loading, setLoading] = useState(overview === undefined);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(initial_open ?? initial_view !== 'bar');
  const [view, setView] = useState<ChangesView>(initial_view);
  const [selectedId, setSelectedId] = useState<string | null>(initial_change_id);
  const [working, setWorking] = useState<'accept' | 'discard' | 'undo' | null>(null);
  const [message, setMessage] = useState('');
  const [actionError, setActionError] = useState('');

  // Reads the list again under what is shown; a failed read leaves it as it is.
  function refresh(): () => void {
    let cancelled = false;
    (client?.load ?? fetchChanges)(chat_id)
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setLoadError('');
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }

  useEffect(() => {
    if (overview !== undefined) return;
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    const load = client?.load ?? fetchChanges;
    load(chat_id)
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setData(null);
        setLoading(false);
        setLoadError('The changes could not be loaded right now.');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat_id, overview]);

  const readKey = useRef(refresh_key);
  useEffect(() => {
    if (overview !== undefined || readKey.current === refresh_key) return;
    readKey.current = refresh_key;
    return refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh_key]);

  const undoOpen = data?.undo_open === true;
  useEffect(() => {
    if (overview !== undefined || !undoOpen || working !== null) return;
    let cancelled = false;
    const load = client?.load ?? fetchChanges;
    const timer = setInterval(() => {
      load(chat_id)
        .then((next) => {
          if (!cancelled) setData(next);
        })
        .catch(() => undefined); // the next round reads again
    }, UNDO_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat_id, overview, undoOpen, working]);

  const busyNow = busy ?? working;
  const isBusy = busyNow !== null;
  const accept = client?.accept ?? acceptChanges;
  const discard = client?.discard ?? discardChanges;
  const undoLine = client?.undoLine ?? undoChangeLine;

  const announcement = loadError
    ? 'Changes could not be loaded'
    : loading && !data
      ? 'Loading changes'
      : changesAnnouncement(data);

  function applyAnswer(answer: ChangesClientResult, kind: 'accept' | 'discard' | 'undo'): void {
    if (answer.ok && answer.overview) {
      setData(answer.overview);
      setLoadError('');
      setActionError('');
      setView('bar');
      setSelectedId(null);
      setOpen(kind === 'undo' && answer.overview.count > 0);
      if (kind === 'accept') setMessage('Accepted.');
      else if (!answer.overview.undo_open) setMessage(kind === 'discard' ? 'Discarded.' : 'Undone.');
      return;
    }
    // A refusal that names what is stored now is shown over that, not over the list from before.
    if (answer.overview) setData(answer.overview);
    if (answer.refusal === 'confirmation_required' && answer.sheet) {
      setView('accept_sheet');
      setOpen(true);
      setActionError(answer.message ?? 'Say yes on the confirmation sheet before anything goes live.');
      return;
    }
    if (answer.refusal === 'confirmation_required' && answer.preview) {
      setView('undo_confirm');
      setSelectedId(answer.preview.line.change_id);
      setOpen(true);
      setActionError(answer.message ?? 'Confirm the undo before it is queued.');
      return;
    }
    if (answer.refusal === 'decision_conflict' || answer.refusal === 'approval_expired') refresh();
    setActionError(answer.message ?? 'That did not work.');
  }

  async function perform(kind: 'accept' | 'discard' | 'undo', call: () => Promise<ChangesClientResult>): Promise<void> {
    if (isBusy) return;
    setWorking(kind);
    setActionError('');
    setMessage('');
    try {
      const answer = await call();
      applyAnswer(answer, kind);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message ? error.message : 'Changes are not available right now.',
      );
    } finally {
      setWorking(null);
    }
  }

  function toggleOpen(): void {
    if (isBusy) return;
    setOpen((value) => !value);
    setView('bar');
    setSelectedId(null);
    setActionError('');
  }

  function startAccept(): void {
    if (isBusy || !data || data.count === 0) return;
    setActionError('');
    setMessage('');
    if (goLiveItems(data).length > 0) {
      setOpen(true);
      setView('accept_sheet');
      return;
    }
    void perform('accept', () => accept(chat_id, {}));
  }

  function confirmAccept(): void {
    if (isBusy || !data) return;
    const decisions: AcceptDecisionInput[] = goLiveItems(data).map((item) => ({
      approval_id: item.approval_id,
      decision: 'approved',
    }));
    void perform('accept', () => accept(chat_id, { decisions }));
  }

  function startDiscard(): void {
    if (isBusy || !data || data.count === 0) return;
    setOpen(true);
    setView('discard_confirm');
    setSelectedId(null);
    setActionError('');
    setMessage('');
  }

  function confirmDiscard(): void {
    if (isBusy) return;
    void perform('discard', () => discard(chat_id, {}));
  }

  function startUndo(line: ChangeLine): void {
    if (isBusy || !line.can_undo) return;
    setOpen(true);
    setSelectedId(line.change_id);
    setView('undo_confirm');
    setActionError('');
    setMessage('');
  }

  function confirmUndo(): void {
    if (isBusy || !undoPreview) return;
    const changeId = undoPreview.line.change_id;
    const later_change_ids = undoPreview.later_lines.map((line) => line.change_id);
    void perform('undo', () => undoLine(chat_id, changeId, true, { later_change_ids }));
  }

  function cancelDialog(): void {
    if (isBusy) return;
    setView('bar');
    setSelectedId(null);
    setActionError('');
  }

  let undoPreview: UndoLinePreview | null = null;
  let undoPreviewError = '';
  if (data && selectedId) {
    try {
      undoPreview = planUndoLine(data, selectedId);
    } catch (error) {
      undoPreviewError = error instanceof Error && error.message ? error.message : 'That change is not in the list any more.';
    }
  }
  const sheetItems = data ? goLiveItems(data) : [];
  const discards = data ? planDiscard(data) : [];
  const undoFailed = data ? undoFailedWords(data) : null;
  const notes = (
    <>
      {undoOpen ? (
        <p role="status" className="fs-changes-note" data-undo-open="true">
          The undo is being worked on. This can take a few minutes.
        </p>
      ) : null}
      {undoFailed ? (
        <p role="alert" className="fs-changes-error" data-undo-failed="true">
          {undoFailed}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="fs-changes-note">
          {message}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="fs-changes-error">
          {actionError}
        </p>
      ) : null}
    </>
  );

  return (
    <div
      className="fs-changes"
      data-changes-bar={data && data.count > 0 ? 'true' : 'false'}
      data-view={view}
      data-open-page={page_ref ?? undefined}
    >
      <style>{CHANGES_CSS}</style>
      <p
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-changes-count={data ? String(data.count) : ''}
      >
        {announcement}
      </p>

      {loading && !data ? (
        <div className="fs-changes-bar" aria-hidden="true">
          <span className="fs-changes-note">Loading changes</span>
        </div>
      ) : null}

      {loadError ? (
        <p role="alert" className="fs-changes-error">
          {loadError}
        </p>
      ) : null}

      {!loading && !loadError && data && data.count > 0 ? (
        <>
          <section className="fs-changes-bar" aria-label="Changes">
            <button
              type="button"
              className="fs-changes-toggle"
              aria-expanded={open}
              aria-controls={panelId}
              onClick={toggleOpen}
            >
              {open ? (
                <ChevronUp size={15} aria-hidden="true" />
              ) : (
                <ChevronDown size={15} aria-hidden="true" />
              )}
              <span>{barSummary(data)}</span>
            </button>
            <div className="fs-changes-buttons">
              <button
                type="button"
                className="fs-btn fs-btn-ghost fs-changes-discard"
                disabled={isBusy}
                onClick={startDiscard}
              >
                {busyNow === 'discard' ? (
                  <Loader2 className="fs-changes-spin" size={14} aria-hidden="true" />
                ) : null}
                Discard
              </button>
              <button
                type="button"
                className="fs-btn fs-btn-success fs-changes-accept"
                disabled={isBusy}
                onClick={startAccept}
              >
                {busyNow === 'accept' ? (
                  <Loader2 className="fs-changes-spin" size={14} aria-hidden="true" />
                ) : null}
                Accept
              </button>
            </div>
          </section>

          {notes}

          {open ? (
            <div id={panelId} className="fs-changes-panel" data-changes-list="true">
              {data.parts.map((part) => (
                <section
                  key={part.id}
                  className="fs-changes-part"
                  aria-labelledby={`${baseId}-part-${part.id}`}
                  data-part={part.id}
                >
                  <h3 id={`${baseId}-part-${part.id}`} className="fs-changes-part-heading">
                    {part.heading}
                  </h3>
                  {part.groups.length === 0 ? (
                    <p className="fs-changes-empty">
                      {part.id === 'goes_live' ? 'Nothing here needs your yes.' : 'Nothing here is a draft.'}
                    </p>
                  ) : (
                    part.groups.map((group) => (
                      <div
                        key={`${group.item_kind}:${group.item_id}`}
                        className="fs-changes-group"
                        data-item-kind={group.item_kind}
                        data-item-id={group.item_id}
                        data-open={page_ref === group.item_id ? 'true' : undefined}
                      >
                        <h4 className="fs-changes-item-name">{group.item_name}</h4>
                        <ul className="fs-changes-lines">
                          {group.lines.map((line) => (
                            <li
                              key={line.change_id}
                              className="fs-changes-line"
                              data-change-id={line.change_id}
                              data-by={line.by_label}
                            >
                              <MakerTag line={line} />
                              <a className="fs-changes-link" href={line.href}>
                                {line.what}
                              </a>
                              <button
                                type="button"
                                className="fs-changes-undo"
                                disabled={!line.can_undo || isBusy}
                                title={line.can_undo ? undefined : 'Undo is for page changes'}
                                aria-label={`Undo ${line.what} on ${line.item_name}`}
                                onClick={() => startUndo(line)}
                              >
                                {busyNow === 'undo' && selectedId === line.change_id ? (
                                  <Loader2 className="fs-changes-spin" size={12} aria-hidden="true" />
                                ) : null}
                                Undo
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))
                  )}
                </section>
              ))}

              {view === 'discard_confirm' ? (
                <div className="fs-changes-confirm" role="group" aria-label="Confirm discard" data-discard-confirm="true">
                  <p className="fs-changes-confirm-text">
                    Discard these {data.count} {data.count === 1 ? 'change' : 'changes'}? This queues{' '}
                    {discards.length} page {discards.length === 1 ? 'undo' : 'undos'} to the undo point before them and
                    answers {sheetItems.length} open {sheetItems.length === 1 ? 'request' : 'requests'} with request
                    changes. Earlier accepted work is left as it is.
                  </p>
                  <div className="fs-changes-confirm-buttons">
                    <button type="button" className="fs-btn fs-btn-ghost" disabled={isBusy} onClick={cancelDialog}>
                      Cancel
                    </button>
                    <button type="button" className="fs-btn fs-btn-default" disabled={isBusy} onClick={confirmDiscard}>
                      {busyNow === 'discard' ? (
                        <Loader2 className="fs-changes-spin" size={14} aria-hidden="true" />
                      ) : null}
                      Discard changes
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          <Window
            title="Accept changes"
            open={view === 'accept_sheet'}
            onClose={cancelDialog}
            footer={
              <>
                <button type="button" className="fs-btn fs-btn-ghost" disabled={isBusy} onClick={cancelDialog}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="fs-btn fs-btn-success"
                  disabled={isBusy || sheetItems.length === 0}
                  onClick={confirmAccept}
                >
                  {busyNow === 'accept' ? (
                    <Loader2 className="fs-changes-spin" size={14} aria-hidden="true" />
                  ) : null}
                  Accept and go live
                </button>
              </>
            }
          >
            <div data-accept-sheet="true">
              <p className="fs-changes-sheet-intro">
                Nothing below goes live until you say yes here. Each item is one approval decision by you, and the
                drafts are kept as the working versions.
              </p>
              {sheetItems.length === 0 ? (
                <p className="fs-changes-empty">Nothing here needs your yes.</p>
              ) : (
                sheetItems.map((item) => (
                  <article key={item.approval_id} className="fs-changes-sheet-item" data-approval-id={item.approval_id}>
                    <h3 className="fs-changes-sheet-item-name">{item.lines[0]?.item_name ?? item.approval_id}</h3>
                    <ul className="fs-changes-sheet-lines">
                      {item.lines.map((line) => (
                        <li key={line.change_id} className="fs-changes-sheet-line">
                          <MakerTag line={line} />
                          <a className="fs-changes-sheet-link" href={line.href}>
                            {line.what}
                          </a>
                        </li>
                      ))}
                    </ul>
                    <ApprovalWordsView item={item} />
                  </article>
                ))
              )}
            </div>
          </Window>

          <Window
            title="Undo this change"
            open={view === 'undo_confirm'}
            onClose={cancelDialog}
            footer={
              <>
                <button type="button" className="fs-btn fs-btn-ghost" disabled={isBusy} onClick={cancelDialog}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="fs-btn fs-btn-default"
                  disabled={isBusy || undoPreview === null}
                  onClick={confirmUndo}
                >
                  {busyNow === 'undo' ? (
                    <Loader2 className="fs-changes-spin" size={14} aria-hidden="true" />
                  ) : null}
                  Undo this change
                </button>
              </>
            }
          >
            <div data-undo-confirm="true">
              {undoPreview ? (
                <>
                  <p className="fs-changes-undo-line">
                    <MakerTag line={undoPreview.line} />
                    <span>{undoPreview.line.what}</span>
                    <span className="fs-changes-undo-item">on {undoPreview.line.item_name}</span>
                  </p>
                  {undoPreview.later_lines.length > 0 ? (
                    <div className="fs-changes-undo-later" data-undo-later="true">
                      <p className="fs-changes-undo-warning">
                        This also undoes these later changes on the same page:
                      </p>
                      <ul className="fs-changes-undo-later-list">
                        {undoPreview.later_lines.map((line) => (
                          <li key={line.change_id} className="fs-changes-undo-later-line" data-later-change-id={line.change_id}>
                            <MakerTag line={line} />
                            <span>{line.what}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <p className="fs-changes-undo-warning">No later changes on this page go with it.</p>
                  )}
                  <p className="fs-changes-empty">
                    The page goes back to revision {undoPreview.command.inputs.undo_point}. No other page is touched.
                  </p>
                </>
              ) : (
                <p role="alert" className="fs-changes-error">
                  {undoPreviewError || 'That change is not in the list any more.'}
                </p>
              )}
            </div>
          </Window>
        </>
      ) : null}

      {!loading && !loadError && (!data || data.count === 0) ? (
        notes
      ) : null}
    </div>
  );
}
