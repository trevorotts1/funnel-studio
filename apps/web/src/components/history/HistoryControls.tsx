'use client';

import * as React from 'react';
import { useEffect, useReducer, useRef } from 'react';
import { History as HistoryIcon, Redo2, Undo2, X } from 'lucide-react';
import {
  BACK_TO_CURRENT_LABEL,
  CANCEL_LABEL,
  CLOSE_HISTORY_LABEL,
  HISTORY_HEADING,
  HISTORY_LABEL,
  HISTORY_LOAD_ERROR,
  HISTORY_LOADING_LABEL,
  MAKER_LABELS,
  NO_HISTORY_LABEL,
  OLDER_VERSION_LABEL,
  REDO_LABEL,
  RESTORE_CONFIRM_LABEL,
  RESTORE_THIS_LABEL,
  UNDO_LABEL,
  deriveUndoRedoAvailability,
  editorHistoryReducer,
  historyShortcutFor,
  initialEditorHistoryState,
  normalizeHistoryList,
  restoreQuestion,
  sendHistoryList,
  sendRedo,
  sendRestore,
  sendUndo,
  shortcutCommand,
  type HistoryCommandRunner,
  type HistoryList,
} from '../../lib/history';
import { HISTORY_CSS } from './styles';

// S6 — undo, redo and the history panel in the editor's top bar (fills the
// editor-history part slot of F80).
//
// Undo and redo each send one F69 command against the shown revision. They are
// greyed when F69's stored outcome last said there is nothing to undo or redo,
// or when the host says so; the usual keys (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z,
// Ctrl+Y) do the same through the same one-command path.
//
// The clock opens the history panel over the docked agent: every revision
// once, newest first, from F69's stored history list. Choosing a revision only
// marks it for viewing ("An older version") and changes nothing; Restore asks
// once and then sends one page.restore_revision command, which writes a new
// revision. Nothing here makes a page live.

export type HistoryControlsProps = {
  page_ref: string;
  revision: number;
  // Stand-in stored history for rendering and tests; when given, no
  // page.history command is sent and opening the panel never fetches.
  initial_history?: HistoryList | null;
  initial_panel_open?: boolean;
  initial_viewing_revision?: number | null;
  initial_confirm_restore?: number | null;
  run_command?: HistoryCommandRunner;
  can_undo?: boolean;
  can_redo?: boolean;
  // Stored F69 command outcomes, oldest to newest, for a button state F69
  // already decided (for example a stored "There is nothing to undo.").
  stored_outcomes?: readonly unknown[];
  on_revision_change?: (revision: number) => void;
  on_view_revision?: (revision: number | null) => void;
  on_restored?: (result: { revision: number | null; restored_from: number | null }) => void;
};

export function OlderVersionMark({
  viewing_revision,
  current_revision,
}: {
  viewing_revision: number | null;
  current_revision: number;
}) {
  if (viewing_revision === null || viewing_revision === current_revision) return null;
  return (
    <>
      <style>{HISTORY_CSS}</style>
      <span className="fs-older-version-mark" role="status" data-older-revision={viewing_revision}>
        {OLDER_VERSION_LABEL}
      </span>
    </>
  );
}

export function HistoryControls({
  page_ref,
  revision,
  initial_history,
  initial_panel_open = false,
  initial_viewing_revision = null,
  initial_confirm_restore = null,
  run_command,
  can_undo,
  can_redo,
  stored_outcomes,
  on_revision_change,
  on_view_revision,
  on_restored,
}: HistoryControlsProps) {
  const historyGiven = initial_history !== undefined;
  const initialNormalized = historyGiven
    ? initial_history === null
      ? null
      : normalizeHistoryList(initial_history)
    : null;
  const availability = deriveUndoRedoAvailability(stored_outcomes);
  const [state, dispatch] = useReducer(
    editorHistoryReducer,
    {
      revision,
      history: initialNormalized,
      history_given: historyGiven,
      panel_open: initial_panel_open,
      viewing_revision: initial_viewing_revision,
      confirm_restore: initial_confirm_restore,
      undo_available: can_undo ?? availability.undo_available,
      redo_available: can_redo ?? availability.redo_available,
    },
    initialEditorHistoryState,
  );
  const runRef = useRef(run_command);
  runRef.current = run_command;
  const busyRef = useRef(false);

  useEffect(() => {
    dispatch({ type: 'set_revision', revision });
  }, [revision]);

  async function loadHistory() {
    if (historyGiven) return;
    const runner = runRef.current;
    if (typeof runner !== 'function') {
      dispatch({ type: 'history_error', message: HISTORY_LOAD_ERROR });
      return;
    }
    dispatch({ type: 'history_loading' });
    const result = await sendHistoryList(page_ref, runner);
    if (result.ok && result.list) dispatch({ type: 'history_loaded', history: result.list });
    else dispatch({ type: 'history_error', message: result.reason ?? HISTORY_LOAD_ERROR });
  }

  useEffect(() => {
    if (historyGiven || !state.panel_open || state.history_status !== 'idle') return;
    void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.panel_open, state.history_status, historyGiven, page_ref]);

  async function runUndo() {
    if (busyRef.current || state.busy !== null || !state.undo_available) return;
    busyRef.current = true;
    dispatch({ type: 'write_start', action: 'undo' });
    try {
      const result = await sendUndo(page_ref, state.revision, runRef.current);
      if (result.ok) {
        dispatch({ type: 'write_done', action: 'undo', result });
        if (result.revision !== null) on_revision_change?.(result.revision);
        if (state.panel_open && !historyGiven && typeof runRef.current === 'function') void loadHistory();
      } else {
        dispatch({ type: 'write_refused', action: 'undo', result });
      }
    } finally {
      busyRef.current = false;
    }
  }

  async function runRedo() {
    if (busyRef.current || state.busy !== null || !state.redo_available) return;
    busyRef.current = true;
    dispatch({ type: 'write_start', action: 'redo' });
    try {
      const result = await sendRedo(page_ref, state.revision, runRef.current);
      if (result.ok) {
        dispatch({ type: 'write_done', action: 'redo', result });
        if (result.revision !== null) on_revision_change?.(result.revision);
        if (state.panel_open && !historyGiven && typeof runRef.current === 'function') void loadHistory();
      } else {
        dispatch({ type: 'write_refused', action: 'redo', result });
      }
    } finally {
      busyRef.current = false;
    }
  }

  async function runRestore(targetRevision: number) {
    if (busyRef.current || state.busy !== null) return;
    if (state.confirm_restore !== targetRevision) return;
    busyRef.current = true;
    dispatch({ type: 'write_start', action: 'restore' });
    try {
      const result = await sendRestore(page_ref, state.revision, targetRevision, runRef.current);
      if (result.ok) {
        dispatch({ type: 'write_done', action: 'restore', result });
        if (result.revision !== null) on_revision_change?.(result.revision);
        on_restored?.({ revision: result.revision, restored_from: result.restored_from });
        if (state.panel_open && !historyGiven && typeof runRef.current === 'function') void loadHistory();
      } else {
        dispatch({ type: 'write_refused', action: 'restore', result });
      }
    } finally {
      busyRef.current = false;
    }
  }

  function viewEntry(entryRevision: number) {
    // Viewing changes what is shown only: no command and no write.
    dispatch({ type: 'view_revision', revision: entryRevision });
    on_view_revision?.(entryRevision);
  }

  function backToCurrent() {
    dispatch({ type: 'return_current' });
    on_view_revision?.(null);
  }

  function togglePanel() {
    if (state.panel_open) {
      dispatch({ type: 'close_panel' });
      return;
    }
    dispatch({ type: 'open_panel' });
    if (!historyGiven && typeof runRef.current === 'function') void loadHistory();
  }

  // The usual keys work while this part is mounted, except while typing in a
  // field. Each shortcut sends the same one command as its button.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    function onKeyDown(event: KeyboardEvent) {
      const shortcut = historyShortcutFor(event);
      if (!shortcut) return;
      if (busyRef.current) return;
      const built = shortcutCommand(shortcut, state, page_ref, state.revision);
      if (!built || !built.ok) return;
      event.preventDefault();
      if (shortcut === 'undo') void runUndo();
      else void runRedo();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const entries = (historyGiven ? initialNormalized : state.history)?.entries ?? [];
  const loadStatus = historyGiven
    ? initial_history === null || initialNormalized !== null
      ? 'ready'
      : 'error'
    : state.history_status;
  const historyError = historyGiven
    ? initial_history !== null && initialNormalized === null
      ? HISTORY_LOAD_ERROR
      : null
    : state.history_error;
  const viewingOlder =
    state.viewing_revision !== null && state.viewing_revision !== state.revision;

  return (
    <div
      className="fs-history-controls"
      data-history-controls="true"
      data-page={page_ref}
      data-revision={state.revision}
      data-panel-open={state.panel_open ? 'true' : 'false'}
      data-viewing-revision={state.viewing_revision ?? undefined}
      data-undo-available={state.undo_available ? 'true' : 'false'}
      data-redo-available={state.redo_available ? 'true' : 'false'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        if (state.confirm_restore !== null) dispatch({ type: 'restore_cancel' });
        else if (state.panel_open) dispatch({ type: 'close_panel' });
      }}
    >
      <style>{HISTORY_CSS}</style>
      <button
        type="button"
        className="fs-history-btn"
        aria-label={UNDO_LABEL}
        title={UNDO_LABEL}
        aria-keyshortcuts="Control+Z Meta+Z"
        disabled={!state.undo_available || state.busy !== null}
        onClick={() => void runUndo()}
      >
        <Undo2 size={14} aria-hidden="true" />
        <span>{UNDO_LABEL}</span>
      </button>
      <button
        type="button"
        className="fs-history-btn"
        aria-label={REDO_LABEL}
        title={REDO_LABEL}
        aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
        disabled={!state.redo_available || state.busy !== null}
        onClick={() => void runRedo()}
      >
        <Redo2 size={14} aria-hidden="true" />
        <span>{REDO_LABEL}</span>
      </button>
      <button
        type="button"
        className="fs-history-btn"
        aria-label={HISTORY_LABEL}
        title={HISTORY_LABEL}
        aria-expanded={state.panel_open}
        aria-controls="fs-history-panel"
        aria-pressed={state.panel_open}
        onClick={togglePanel}
      >
        <HistoryIcon size={14} aria-hidden="true" />
        <span>{HISTORY_LABEL}</span>
      </button>

      {state.error || state.notice ? (
        <span className="fs-history-feedback">
          {state.error ? (
            <span role="alert" className="fs-history-error">
              {state.error}
            </span>
          ) : null}
          {state.notice ? (
            <span role="status" className="fs-history-notice">
              {state.notice}
            </span>
          ) : null}
        </span>
      ) : null}

      {state.panel_open ? (
        <section id="fs-history-panel" className="fs-history-panel" aria-label={HISTORY_HEADING}>
          <header className="fs-history-panel-head">
            <h2 className="fs-history-panel-title">{HISTORY_HEADING}</h2>
            <button
              type="button"
              className="fs-history-close"
              aria-label={CLOSE_HISTORY_LABEL}
              title={CLOSE_HISTORY_LABEL}
              onClick={() => dispatch({ type: 'close_panel' })}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </header>

          {viewingOlder ? (
            <div className="fs-history-older" role="status">
              <span>
                {OLDER_VERSION_LABEL}: revision {state.viewing_revision}
              </span>
              <button type="button" className="fs-history-restore" onClick={backToCurrent}>
                {BACK_TO_CURRENT_LABEL}
              </button>
            </div>
          ) : null}

          {loadStatus === 'loading' ? (
            <p className="fs-history-empty" role="status">
              {HISTORY_LOADING_LABEL}
            </p>
          ) : loadStatus === 'error' ? (
            <p role="alert" className="fs-history-error">
              {historyError ?? HISTORY_LOAD_ERROR}
            </p>
          ) : entries.length === 0 ? (
            <p className="fs-history-empty">{NO_HISTORY_LABEL}</p>
          ) : (
            <ol className="fs-history-list">
              {entries.map((entry) => {
                const viewing = state.viewing_revision === entry.revision;
                const confirming = state.confirm_restore === entry.revision;
                return (
                  <li key={entry.revision} className="fs-history-item" data-revision={entry.revision}>
                    <button
                      type="button"
                      className="fs-history-view"
                      aria-pressed={viewing}
                      onClick={() => viewEntry(entry.revision)}
                    >
                      <span className="fs-history-rev">Revision {entry.revision}</span>
                      <span className="fs-history-desc">{entry.description}</span>
                      <span className="fs-history-meta">
                        <span>{MAKER_LABELS[entry.by]}</span>
                        <time dateTime={entry.at}>{entry.at}</time>
                      </span>
                    </button>
                    <div className="fs-history-actions">
                      <button
                        type="button"
                        className="fs-history-restore"
                        disabled={state.busy !== null}
                        onClick={() => dispatch({ type: 'restore_confirm_request', revision: entry.revision })}
                      >
                        {RESTORE_THIS_LABEL}
                      </button>
                    </div>
                    {confirming ? (
                      <div
                        className="fs-history-confirm"
                        role="group"
                        aria-label={`Confirm restore revision ${entry.revision}`}
                      >
                        <p>{restoreQuestion(entry.revision)}</p>
                        <div className="fs-history-actions">
                          <button
                            type="button"
                            className="fs-history-confirm-btn"
                            disabled={state.busy !== null}
                            onClick={() => void runRestore(entry.revision)}
                          >
                            {RESTORE_CONFIRM_LABEL}
                          </button>
                          <button
                            type="button"
                            className="fs-history-confirm-cancel"
                            disabled={state.busy !== null}
                            onClick={() => dispatch({ type: 'restore_cancel' })}
                          >
                            {CANCEL_LABEL}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      ) : null}
    </div>
  );
}

