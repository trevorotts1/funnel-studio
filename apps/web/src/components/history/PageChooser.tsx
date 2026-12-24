'use client';

import * as React from 'react';
import { useEffect, useReducer, useRef } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import {
  CURRENT_VERSION_LABEL,
  IDEA_LABEL,
  LIVE_LABEL,
  NEXT_IDEA_LABEL,
  NOT_SAVED_YET_LABEL,
  NO_VERSIONS_LABEL,
  REASON_LABEL,
  TAG_LABELS,
  TEST_RESULT_LABEL,
  VERSIONS_LOAD_ERROR,
  VERSIONS_LOADING_LABEL,
  normalizeVersionsList,
  openVersionFor,
  pageChooserReducer,
  initialPageChooserState,
  sendVersionsList,
  versionBSummaryFromRecords,
  versionPageRef,
  chooseVersion,
  type HistoryCommandRunner,
  type VersionChoice,
  type VersionEntry,
  type VersionsList,
} from '../../lib/history';
import { HISTORY_CSS } from './styles';

// S6 — the page chooser in the editor's top bar (fills the
// editor-page-chooser part slot of F80). It lists every version of the page
// from F69's page.versions, each with exactly one tag (Original, Test,
// Waiting for yes), and marks a version that is live. Choosing a version
// offers that version's current revision to the host through
// on_choose_version / on_load_revision.
//
// Version B's idea, reason and test result come only from stored records the
// host passes in (version_b_records or load_version_b_records): a version_b
// record, a decision record, or an experiment record carrying them. With no
// stored idea, Version B is drawn as its plain stored name and nothing else.

export type PageChooserProps = {
  page_ref: string;
  revision: number;
  // Stand-in stored versions for rendering and tests; when given, no
  // page.versions command is sent.
  versions?: VersionsList | null;
  run_command?: HistoryCommandRunner;
  initial_open?: boolean;
  version_b_records?: unknown;
  load_version_b_records?: (page_ref: string) => Promise<unknown> | unknown;
  on_choose_version?: (choice: VersionChoice) => void;
  on_load_revision?: (revision: number) => void;
};

function pageBase(pageRef: string): string {
  const parts = pageRef.split(':');
  return parts.length >= 3 ? parts.slice(0, -1).join(':') : pageRef;
}

function isVersionBVersion(version: VersionEntry): boolean {
  return version.version_id === 'version_b' || version.tag === 'test';
}

export function PageChooser({
  page_ref,
  revision,
  versions,
  run_command,
  initial_open = false,
  version_b_records,
  load_version_b_records,
  on_choose_version,
  on_load_revision,
}: PageChooserProps) {
  const [state, dispatch] = useReducer(
    pageChooserReducer,
    { versions, versions_given: versions !== undefined, open: initial_open, version_b_records },
    initialPageChooserState,
  );
  const runRef = useRef(run_command);
  runRef.current = run_command;
  const loaderRef = useRef(load_version_b_records);
  loaderRef.current = load_version_b_records;
  const versionsGiven = versions !== undefined;
  const recordsGiven = version_b_records !== undefined;

  useEffect(() => {
    if (versionsGiven) return;
    const runner = runRef.current;
    if (typeof runner !== 'function') return;
    let cancelled = false;
    dispatch({ type: 'versions_loading' });
    void sendVersionsList(page_ref, runner).then((result) => {
      if (cancelled) return;
      if (result.ok && result.list) dispatch({ type: 'versions_loaded', versions: result.list });
      else dispatch({ type: 'versions_error', message: result.reason ?? VERSIONS_LOAD_ERROR });
    });
    return () => {
      cancelled = true;
    };
  }, [page_ref, revision, versionsGiven]);

  useEffect(() => {
    if (recordsGiven) return;
    const loader = loaderRef.current;
    if (typeof loader !== 'function') return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => loader(page_ref))
      .then((records) => {
        if (!cancelled) dispatch({ type: 'version_b_loaded', records });
      })
      .catch(() => {
        if (!cancelled) dispatch({ type: 'version_b_loaded', records: null });
      });
    return () => {
      cancelled = true;
    };
  }, [page_ref, recordsGiven]);

  // When the host loads another revision (or returns to the current one), the
  // chooser follows the revision prop again instead of its own choice.
  useEffect(() => {
    dispatch({ type: 'clear_chosen' });
  }, [revision, page_ref]);

  const propList = versionsGiven ? (versions === null ? null : normalizeVersionsList(versions)) : undefined;
  const list: VersionsList | null = versionsGiven ? propList ?? null : state.versions;
  const status = versionsGiven
    ? versions !== null && propList === null
      ? 'error'
      : 'ready'
    : state.status;
  const loading = status === 'loading' || (status === 'idle' && versionsGiven === false && typeof run_command === 'function');
  const error = versionsGiven ? (propList === null && versions !== null ? VERSIONS_LOAD_ERROR : null) : state.error;

  const base = pageBase(page_ref);
  const chosen = state.chosen && pageBase(state.chosen.page_ref) === base ? state.chosen : null;
  const chosenVersion = chosen && list ? list.versions.find((v) => v.version_id === chosen.version_id) ?? null : null;
  const bRecords = recordsGiven ? version_b_records : state.version_b_records;
  const drafts = (bRecords as { drafts?: Record<string, string> } | null)?.drafts;
  const openVersion = chosenVersion ?? openVersionFor(list, revision, page_ref, drafts);
  const effectiveRevision = chosen ? chosen.revision : revision;
  const bSummary = versionBSummaryFromRecords(bRecords);

  const openTag = openVersion ? TAG_LABELS[openVersion.tag] : null;
  const openLive = openVersion?.live === true;
  const openName = loading
    ? VERSIONS_LOADING_LABEL
    : openVersion
      ? openVersion.version_name
      : NOT_SAVED_YET_LABEL;

  function choose(version: VersionEntry) {
    // Another version is another page: its revision number means nothing on this one.
    const elsewhere = on_choose_version !== undefined && versionPageRef(page_ref, version, drafts) !== page_ref;
    const choice = chooseVersion(page_ref, version, on_choose_version, elsewhere ? undefined : on_load_revision, drafts);
    dispatch(elsewhere ? { type: 'close' } : { type: 'choose', choice });
  }

  return (
    <div
      className="fs-page-chooser"
      data-page-chooser="true"
      data-page={page_ref}
      data-revision={revision}
      data-shown-revision={effectiveRevision}
      data-chosen-page={chosen ? chosen.page_ref : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && state.open) dispatch({ type: 'close' });
      }}
    >
      <style>{HISTORY_CSS}</style>
      <button
        type="button"
        className="fs-page-chooser-btn"
        aria-haspopup="listbox"
        aria-expanded={state.open}
        aria-label={
          openVersion && openTag
            ? `Page versions: ${openName}, ${openTag}${openLive ? `, ${LIVE_LABEL}` : ''}`
            : `Page versions: ${openName}`
        }
        disabled={loading}
        onClick={() => dispatch({ type: state.open ? 'close' : 'open' })}
      >
        <span className="fs-page-chooser-name">{openName}</span>
        {openTag && openVersion ? (
          <span className="fs-version-tag" data-tag={openVersion.tag}>
            {openTag}
          </span>
        ) : null}
        {openLive ? (
          <span className="fs-version-live" data-live="true">
            {LIVE_LABEL}
          </span>
        ) : null}
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      {error ? (
        <p role="alert" className="fs-page-chooser-error">
          {error}
        </p>
      ) : null}

      {state.open ? (
        <ul role="listbox" aria-label="Versions of this page" className="fs-page-chooser-menu">
          {list && list.versions.length > 0 ? (
            list.versions.map((version) => {
              const current = openVersion?.version_id === version.version_id;
              const summary = isVersionBVersion(version) ? bSummary : null;
              return (
                <li key={version.version_id} role="none">
                  <button
                    type="button"
                    role="option"
                    aria-selected={current}
                    className="fs-page-chooser-item"
                    data-version-id={version.version_id}
                    data-tag={version.tag}
                    data-live={version.live ? 'true' : 'false'}
                    onClick={() => choose(version)}
                  >
                    <span className="fs-version-top">
                      <span className="fs-version-name">{version.version_name}</span>
                      <span className="fs-version-tag" data-tag={version.tag}>
                        {TAG_LABELS[version.tag]}
                      </span>
                      {version.live ? (
                        <span className="fs-version-live" data-live="true">
                          {LIVE_LABEL}
                        </span>
                      ) : null}
                      {current ? (
                        <span className="fs-version-current">
                          <Check size={14} aria-hidden="true" />
                          <span className="sr-only">{CURRENT_VERSION_LABEL}</span>
                        </span>
                      ) : null}
                    </span>
                    {summary ? (
                      <span className="fs-version-details">
                        <span className="fs-version-detail-line">
                          <span className="fs-version-detail-label">{IDEA_LABEL}: </span>
                          {summary.idea}
                        </span>
                        {summary.reason ? (
                          <span className="fs-version-detail-line">
                            <span className="fs-version-detail-label">{REASON_LABEL}: </span>
                            {summary.reason}
                          </span>
                        ) : null}
                        {summary.test_result ? (
                          <span className="fs-version-detail-line">
                            <span className="fs-version-detail-label">{TEST_RESULT_LABEL}: </span>
                            {summary.test_result}
                          </span>
                        ) : null}
                        {summary.next_idea ? (
                          <span className="fs-version-detail-line">
                            <span className="fs-version-detail-label">{NEXT_IDEA_LABEL}: </span>
                            {summary.next_idea}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })
          ) : (
            <li role="none">
              <p className="fs-page-chooser-note">{NO_VERSIONS_LABEL}</p>
            </li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

export type PageChooserSlotProps = { page_ref: string; revision: number };
