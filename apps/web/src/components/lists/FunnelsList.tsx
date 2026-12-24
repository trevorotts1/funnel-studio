'use client';

import * as React from 'react';
import { useState } from 'react';
import { Search } from 'lucide-react';
import {
  LIST_EMPTY,
  LIST_LABELS,
  LIST_LOAD_ERRORS,
  LIST_NO_MATCH,
  LIST_HREFS,
  filterListRows,
  isLeadRow,
  isListKind,
  isPageRow,
  isQuizRow,
  isTestRow,
  listFilterOptions,
  type FunnelsListRow,
  type GenericListRow,
  type LeadListRow,
  type ListFilter,
  type ListKind,
  type PageCardRenderer,
  type PageListRow,
  type QuizListRow,
  type TestListRow,
} from '../../lib/lists';
import { PageCard } from '../cards/PageCard';
import { EmptyState, LoadingCard, Tag } from '../ui/primitives';

// S11 — F90's one shared list part for Pages, Quizzes, Tests and Leads, and
// the `funnels-list` slot F91 uses for its own plain lists. Rows are built from
// stored records of the signed-in company by lib/lists.ts before they reach
// here. Every control is a native input, select or link in reading order, so
// the list works by keyboard and at 390 pixels wide with no sideways scroll.

export const LISTS_CSS = `
.fs-lists { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; width: 100%; }
.fs-lists-head { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-lists-title { margin: 0; font-size: var(--fs-text-title); font-weight: 700; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-lists-sub { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-lists-controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; }
.fs-lists-search { position: relative; display: flex; align-items: center; flex: 1 1 180px; min-width: 0; max-width: 100%; }
.fs-lists-search-icon { position: absolute; left: 8px; color: var(--fs-ink-muted); pointer-events: none; }
.fs-lists-input { width: 100%; min-width: 0; min-height: var(--fs-row); padding: 0 var(--fs-space-sm) 0 28px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font: inherit; font-size: var(--fs-text-body); }
.fs-lists-input::placeholder { color: var(--fs-ink-muted); }
.fs-lists-select-wrap { display: flex; min-width: 0; max-width: 100%; }
.fs-lists-select { min-height: var(--fs-row); max-width: 100%; min-width: 0; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font: inherit; font-size: var(--fs-text-body); }
.fs-lists-error { margin: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-danger); border-radius: var(--fs-radius-small); color: var(--fs-danger); font-size: var(--fs-text-body); overflow-wrap: anywhere; }
.fs-lists-grid { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--fs-space-md); min-width: 0; align-items: start; }
.fs-lists-card-item { min-width: 0; display: flex; }
.fs-lists-card-slot { min-width: 0; width: 100%; }
.fs-lists-card-slot > article { width: 100%; min-width: 0; overflow-wrap: anywhere; }
.fs-list-card { display: flex; flex-direction: column; gap: var(--fs-space-xs); width: 100%; min-width: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); overflow-wrap: anywhere; }
.fs-list-card-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-list-card-meta { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-list-tags { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-lists-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-list-row { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--fs-space-sm); min-width: 0; min-height: var(--fs-row); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); }
.fs-list-row-main { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; flex: 1 1 220px; }
.fs-list-row-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-list-row-sub { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-list-decision { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-list-field-label { color: var(--fs-ink-muted); }
.fs-list-versions { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); min-width: 0; }
.fs-lead-fields { display: flex; flex-wrap: wrap; gap: var(--fs-space-md); margin: 0; min-width: 0; width: 100%; }
.fs-lead-field { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 120px; }
.fs-lead-field dt { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-lead-field dd { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-lists-empty { min-width: 0; }
@media (max-width: 767px) {
  .fs-lists-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--fs-space-sm); }
  .fs-lists-controls { align-items: stretch; }
  .fs-lists-select-wrap { flex: 1 1 140px; }
  .fs-lists-select { width: 100%; }
  .fs-list-row { flex-direction: column; align-items: stretch; }
  .fs-lead-fields { gap: var(--fs-space-sm); }
}
`;

export type FunnelsListProps = {
  // 'pages' | 'quizzes' | 'tests' | 'leads', or any plain list kind from F91
  list_kind: string;
  rows: readonly FunnelsListRow[];
  loading?: boolean;
  load_error?: string;
  initial_query?: string;
  initial_filter?: ListFilter;
  // The page-card slot (F77): one card per page or quiz row.
  page_card?: PageCardRenderer;
};

function humanLabel(listKind: string): string {
  const clean = listKind.replace(/[_-]+/g, ' ').trim();
  if (!clean) return 'List';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function safeRowHref(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/^\/(?!\/)[^\s]*$/.test(value)) return value;
  if (/^https:\/\/[^\s]+$/.test(value)) return value;
  return null;
}

function StoredPageCard({ row }: { row: PageListRow }) {
  return (
    <>
      <PageCard
        view={{
          kind: 'page',
          id: row.page_ref,
          name: `${row.title}, ${row.version_name}`,
          state: 'draft',
          campaign_run_id: row.campaign,
          layout_name: row.layout_name,
          art_direction: row.art_direction,
          picture_ref: row.narrow_picture_ref,
          narrow_picture_ref: row.narrow_picture_ref,
          wide_picture_ref: row.wide_picture_ref,
          look: row.look,
        }}
        state_word={row.state_word}
        href={row.href}
      />
      <p className="fs-list-card-meta">
        Campaign {row.campaign} · revision {row.revision}
      </p>
    </>
  );
}

function FallbackCard({ row }: { row: QuizListRow }) {
  return (
    <article className="fs-list-card" data-card-kind={row.list_kind}>
      <h2 className="fs-list-card-title">{row.title}</h2>
      <div className="fs-list-tags">
        <Tag>{row.state_word}</Tag>
      </div>
      <p className="fs-list-card-meta">
        Campaign {row.campaign} · revision {row.revision}
      </p>
      <div>
        <a className="fs-btn fs-btn-primary" href={row.href}>
          Open
        </a>
      </div>
    </article>
  );
}

function PageCards({
  rows,
  label,
  page_card,
}: {
  rows: ReadonlyArray<PageListRow | QuizListRow>;
  label: string;
  page_card?: PageCardRenderer;
}) {
  return (
    <ul className="fs-lists-grid" aria-label={label}>
      {rows.map((row, index) => (
        <li key={`${row.list_kind}-${row.row_id}`} className="fs-lists-card-item" data-row-id={row.row_id}>
          <div
            id={index === 0 ? 'fs-slot-page-card' : `fs-slot-page-card-${index}`}
            data-slot="page-card"
            data-page-ref={row.page_ref}
            className="fs-slot fs-lists-card-slot"
          >
            {page_card ? (
              page_card({ page_ref: row.page_ref, show_open: true })
            ) : isPageRow(row) ? (
              <StoredPageCard row={row} />
            ) : (
              <FallbackCard row={row} />
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function TestRows({ rows }: { rows: readonly TestListRow[] }) {
  return (
    <ul className="fs-lists-rows" aria-label="Tests">
      {rows.map((row) => (
        <li key={row.test_id} className="fs-list-row" data-test-id={row.test_id} data-engine-state={row.state}>
          <div className="fs-list-row-main">
            <h2 className="fs-list-row-title">{row.title}</h2>
            <p className="fs-list-row-sub">
              Campaign {row.campaign} · Page {row.page_key}
            </p>
            <div className="fs-list-tags">
              <Tag
                tone={
                  row.state_word === 'Waiting for yes'
                    ? 'amber'
                    : row.state_word === 'Decided'
                      ? 'green'
                      : 'neutral'
                }
              >
                {row.state_word}
              </Tag>
              {row.idea ? <Tag>Idea {row.idea}</Tag> : null}
            </div>
            {row.decision_line ? (
              <p className="fs-list-decision">
                <span className="fs-list-field-label">Decision: </span>
                <span data-field="decision">{row.decision_line}</span>
              </p>
            ) : null}
            <div className="fs-list-versions" aria-label={`Versions of test ${row.test_id}`}>
              {row.versions.map((version) => (
                <a key={version.version} className="fs-btn" href={version.href} data-version={version.version}>
                  {version.version_name} · revision {version.revision}
                </a>
              ))}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function LeadRows({ rows }: { rows: readonly LeadListRow[] }) {
  return (
    <ul className="fs-lists-rows" aria-label="Leads">
      {rows.map((row) => (
        <li key={row.row_id} className="fs-list-row fs-lead-row" data-lead-key={row.row_id}>
          <dl className="fs-lead-fields">
            <div className="fs-lead-field">
              <dt>Campaign</dt>
              <dd data-field="campaign">{row.campaign}</dd>
            </div>
            <div className="fs-lead-field">
              <dt>Version</dt>
              <dd data-field="version">{row.version_word}</dd>
            </div>
            <div className="fs-lead-field">
              <dt>Source</dt>
              <dd data-field="source">{row.source}</dd>
            </div>
            <div className="fs-lead-field">
              <dt>Time</dt>
              <dd>
                <time data-field="time" dateTime={row.time}>
                  {row.time}
                </time>
              </dd>
            </div>
            <div className="fs-lead-field">
              <dt>Convert &amp; Flow</dt>
              <dd data-field="link">
                {row.contact_link ? (
                  <a className="fs-btn" href={row.contact_link} target="_blank" rel="noopener noreferrer">
                    Open in Convert &amp; Flow
                  </a>
                ) : (
                  'No link stored.'
                )}
              </dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function GenericRows({ rows, label }: { rows: readonly GenericListRow[]; label: string }) {
  return (
    <ul className="fs-lists-rows" aria-label={label}>
      {rows.map((row, index) => {
        const href = safeRowHref(row.href);
        return (
          <li key={row.row_id ?? `row-${index}`} className="fs-list-row">
            <div className="fs-list-row-main">
              <h2 className="fs-list-row-title">{row.title}</h2>
              {row.detail ? <p className="fs-list-row-sub">{row.detail}</p> : null}
              {row.state_word ? (
                <div className="fs-list-tags">
                  <Tag>{row.state_word}</Tag>
                </div>
              ) : null}
            </div>
            {href ? (
              <a className="fs-btn" href={href}>
                Open
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function FunnelsList({
  list_kind,
  rows,
  loading = false,
  load_error = '',
  initial_query = '',
  initial_filter,
  page_card,
}: FunnelsListProps) {
  const kind: ListKind | null = isListKind(list_kind) ? list_kind : null;
  const label = kind ? LIST_LABELS[kind] : humanLabel(list_kind);
  const lower = label.toLowerCase();
  const [query, setQuery] = useState(initial_query);
  const [campaign, setCampaign] = useState(initial_filter?.campaign ?? '');
  const [second, setSecond] = useState(initial_filter?.state ?? initial_filter?.source ?? '');

  const test = initial_filter?.test; // from the address, so it goes when the address does

  const options = listFilterOptions(rows);
  const genericUsesSource = kind === null && options.states.length === 0 && options.sources.length > 0;
  const usesSource = kind === 'leads' || genericUsesSource;
  const secondLabel = usesSource ? 'Source' : 'State';
  const secondAll = usesSource ? 'All sources' : 'All states';
  const rawSecond = usesSource
    ? options.sources.map((source) => ({ value: source, label: source }))
    : options.states;
  const secondChoices =
    second && !rawSecond.some((option) => option.value === second)
      ? [{ value: second, label: second }, ...rawSecond]
      : rawSecond;
  const campaignChoices =
    campaign && !options.campaigns.includes(campaign) ? [campaign, ...options.campaigns] : options.campaigns;
  const showCampaign = kind !== null || options.campaigns.length > 0 || campaign !== '';
  const showSecond = kind !== null || options.states.length > 0 || options.sources.length > 0 || second !== '';

  const effectiveFilter: ListFilter = usesSource
    ? { campaign, source: second }
    : { campaign, state: second, test };
  const shown = filterListRows(rows, { query, filter: effectiveFilter });

  const empty = kind ? LIST_EMPTY[kind] : { title: `No ${lower} yet`, description: 'Items will show here.' };
  const noMatch = kind ? LIST_NO_MATCH[kind] : `No ${lower} match your search or filter.`;
  const errorText = load_error || (kind ? LIST_LOAD_ERRORS[kind] : 'The list could not be loaded right now.');
  const phase = loading ? 'loading' : load_error ? 'error' : rows.length === 0 ? 'empty' : shown.length === 0 ? 'no-match' : 'ready';

  const cards = shown.filter((row): row is PageListRow | QuizListRow => isPageRow(row) || isQuizRow(row));
  const tests = shown.filter((row): row is TestListRow => isTestRow(row));
  const leads = shown.filter((row): row is LeadListRow => isLeadRow(row));
  const generic = shown.filter(
    (row): row is GenericListRow => !isPageRow(row) && !isQuizRow(row) && !isTestRow(row) && !isLeadRow(row),
  );

  return (
    <section className="fs-lists" data-list-kind={list_kind} data-list-phase={phase} aria-label={label}>
      <style>{LISTS_CSS}</style>
      <header className="fs-lists-head">
        <h1 className="fs-lists-title">{label}</h1>
        {kind === 'leads' ? (
          <p className="fs-lists-sub">Sign-ups counted once, newest first.</p>
        ) : null}
      </header>

      <div className="fs-lists-controls">
        <div className="fs-lists-search">
          <Search size={14} aria-hidden="true" className="fs-lists-search-icon" />
          <input
            type="search"
            className="fs-lists-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={`Search ${lower}`}
            placeholder={`Search ${lower}`}
          />
        </div>
        {showCampaign ? (
          <div className="fs-lists-select-wrap">
            <select
              className="fs-lists-select"
              aria-label="Campaign"
              value={campaign}
              onChange={(event) => setCampaign(event.target.value)}
            >
              <option value="">All campaigns</option>
              {campaignChoices.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {showSecond ? (
          <div className="fs-lists-select-wrap">
            <select
              className="fs-lists-select"
              aria-label={secondLabel}
              value={second}
              onChange={(event) => setSecond(event.target.value)}
            >
              <option value="">{secondAll}</option>
              {secondChoices.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {test ? (
          <a className="fs-btn" href={LIST_HREFS.tests}>
            Show all tests
          </a>
        ) : null}
      </div>

      {loading ? (
        <LoadingCard label={`Loading ${lower}`} lines={4} />
      ) : load_error ? (
        <p role="alert" className="fs-lists-error">
          {errorText}
        </p>
      ) : rows.length === 0 ? (
        <div className="fs-lists-empty">
          <EmptyState title={empty.title} description={empty.description} />
        </div>
      ) : shown.length === 0 ? (
        <div className="fs-lists-empty">
          <EmptyState title={noMatch} />
        </div>
      ) : kind === 'pages' || kind === 'quizzes' ? (
        <PageCards rows={cards} label={label} page_card={page_card} />
      ) : kind === 'tests' ? (
        <TestRows rows={tests} />
      ) : kind === 'leads' ? (
        <LeadRows rows={leads} />
      ) : (
        <GenericRows rows={generic} label={label} />
      )}
    </section>
  );
}

// Unused import guard for consumers that type rows through this module.
export type { GenericListRow, ListFilter };
