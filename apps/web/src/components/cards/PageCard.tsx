'use client';

import * as React from 'react';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  isLookedAt,
  lookLines,
  lookWords,
  pageOpenHref,
  pageStateWord,
  type FileHref,
  type PageCardView,
} from '../../lib/cards';
import { cx } from '../ui/primitives';
import { StaleBanner, StateLine } from './CardShell';
import { StoredPicture } from './StoredPicture';

// S4 — a page or quiz card: its stored picture, name, state word (Building,
// Editing, Draft, Waiting for yes, Live) and Open button. A page still being
// made is an outline card with its name, never a spinner alone. The page card
// also shows the stored look result in words and the stored phone and desktop
// pictures; a page that was not looked at offers no publish request.

export type PageCardProps = {
  view: PageCardView;
  state_word?: string; // the Pages list's own word, the one its filter uses
  show_open?: boolean;
  href?: string;
  open_now?: boolean;
  fileHref?: FileHref;
  on_ask_publish?: (view: PageCardView) => void | Promise<void>;
};

function LookPictures({ view, fileHref }: { view: PageCardView; fileHref?: FileHref }) {
  const pictures: Array<{ label: string; ref: string | null; alt: string; missing: string }> = [
    { label: 'Phone width', ref: view.narrow_picture_ref, alt: `${view.name} at phone width`, missing: 'No phone picture stored.' },
    { label: 'Desktop width', ref: view.wide_picture_ref, alt: `${view.name} at desktop width`, missing: 'No desktop picture stored.' },
  ];
  return (
    <div className="flex flex-wrap gap-1.5" data-look-pictures="true">
      {pictures.map((picture) => (
        <div key={picture.label} className="flex flex-col gap-0.5">
          <span className="text-[11px] text-[color:var(--fs-ink-muted)]">{picture.label}</span>
          {picture.ref ? (
            <StoredPicture
              pictureRef={picture.ref}
              fileHref={fileHref}
              openLarge
              alt={picture.alt}
              className="block h-[72px] w-[56px] rounded-[4px] border border-[color:var(--fs-line)] object-contain"
            />
          ) : (
            <span className="text-[11px] text-[color:var(--fs-ink-muted)]">{picture.missing}</span>
          )}
        </div>
      ))}
    </div>
  );
}

function LookBlock({ view, fileHref }: { view: PageCardView; fileHref?: FileHref }) {
  const lines = lookLines(view.look);
  return (
    <div className="flex flex-col gap-1" data-look="true">
      <p className="m-0 text-[11px] font-semibold text-[color:var(--fs-ink)]">{lookWords(view.look)}</p>
      {lines.length > 0 ? (
        <ul className="m-0 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]" aria-label="Stored look lines">
          {lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
      <LookPictures view={view} fileHref={fileHref} />
    </div>
  );
}

export function PageCard({
  view,
  state_word,
  show_open = true,
  href,
  open_now = false,
  fileHref,
  on_ask_publish,
}: PageCardProps) {
  const [askState, setAskState] = useState<'idle' | 'asking' | 'asked'>('idle');
  const [askError, setAskError] = useState('');
  const stateWord = state_word ?? pageStateWord(view.state);
  const building = view.state === 'building' || view.state === 'editing';
  const target = href ?? pageOpenHref(view);
  const kindWord = view.kind === 'quiz' ? 'Quiz' : 'Page';
  const lookedAt = isLookedAt(view.look);
  const showAsk = !building && lookedAt && view.state !== 'live' && typeof on_ask_publish === 'function';

  async function askToPublish() {
    if (!on_ask_publish || askState !== 'idle') return;
    setAskState('asking');
    setAskError('');
    try {
      await on_ask_publish(view);
      setAskState('asked');
    } catch (error) {
      setAskState('idle');
      setAskError(error instanceof Error && error.message ? error.message : 'The publish request could not be sent.');
    }
  }

  return (
    <article
      className={cx(
        'flex w-[220px] shrink-0 flex-col gap-1.5 rounded-[8px] p-2',
        building
          ? 'border border-dashed border-[color:var(--fs-line)] bg-transparent'
          : 'fs-card',
        open_now && 'outline outline-1 outline-[color:var(--fs-accent)]',
      )}
      data-card-kind={view.kind}
      data-page-id={view.id}
      data-page-state={view.state}
      data-outline={building ? 'true' : undefined}
      data-open-now={open_now ? 'true' : undefined}
      aria-label={`${kindWord} ${view.name}, ${stateWord}${open_now ? ', open now' : ''}`}
    >
      {building ? (
        <div className="flex min-h-[56px] items-center justify-center rounded-[4px] border border-dashed border-[color:var(--fs-line)] text-[11px] text-[color:var(--fs-ink-muted)]">
          {stateWord}
        </div>
      ) : view.picture_ref ? (
        <StoredPicture
          pictureRef={view.picture_ref}
          fileHref={fileHref}
          alt={`${view.name} preview`}
          className="block h-[112px] w-full rounded-[4px] border border-[color:var(--fs-line)] object-contain"
        />
      ) : (
        <span className="flex min-h-[56px] items-center justify-center rounded-[4px] border border-[color:var(--fs-line)] text-[11px] text-[color:var(--fs-ink-muted)]">
          No picture stored.
        </span>
      )}

      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{view.name}</p>

      <div className="flex flex-wrap items-center gap-1">
        <span className="fs-tag" data-page-state-word="true">
          {stateWord}
        </span>
        {open_now ? <span className="fs-tag fs-tag-accent">open now</span> : null}
      </div>

      {!building && view.layout_name ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Layout: {view.layout_name}</p>
      ) : null}
      {!building && view.art_direction ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Art direction: {view.art_direction}</p>
      ) : null}

      {!building ? <LookBlock view={view} fileHref={fileHref} /> : null}

      {showAsk ? (
        <button
          type="button"
          className="fs-btn"
          data-ask-publish="true"
          disabled={askState === 'asking'}
          onClick={() => void askToPublish()}
        >
          Ask to publish
        </button>
      ) : null}
      {askState === 'asked' ? (
        <p role="status" className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
          Publish request sent.
        </p>
      ) : null}
      {askError ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          {askError}
        </p>
      ) : null}

      {show_open ? (
        <a className="fs-btn fs-btn-primary" href={target} data-open-page={view.id}>
          Open
        </a>
      ) : null}
    </article>
  );
}

export type PageRowItem = {
  view: PageCardView;
  stale?: boolean;
  stale_updated_at?: string | null;
};

export type PageCardRowProps = {
  items: PageRowItem[];
  open_page_ref?: string | null;
  fileHref?: FileHref;
  hrefForPage?: (view: PageCardView) => string;
  on_ask_publish?: (view: PageCardView) => void | Promise<void>;
  show_open?: boolean;
  label?: string;
};

const ROW_STEP = 240;

// A row of page cards scrolls sideways by button, by keyboard and by touch
// (F77-A5). The row itself takes focus; the arrow keys scroll it too.
export function PageCardRow({
  items,
  open_page_ref,
  fileHref,
  hrefForPage,
  on_ask_publish,
  show_open = true,
  label = 'Page cards',
}: PageCardRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const rowId = useId();

  function scrollByCard(direction: -1 | 1) {
    const el = rowRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * ROW_STEP, behavior: 'smooth' });
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      scrollByCard(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      scrollByCard(1);
    }
  }

  if (items.length === 0) return null;

  return (
    <section className="flex min-w-0 flex-col gap-1" data-page-card-row="true" aria-label={label}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--fs-ink-muted)]">
          {label}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="fs-icon-btn rounded-full"
            aria-label="Scroll pages back"
            aria-controls={rowId}
            onClick={() => scrollByCard(-1)}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="fs-icon-btn rounded-full"
            aria-label="Scroll pages forward"
            aria-controls={rowId}
            onClick={() => scrollByCard(1)}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        id={rowId}
        ref={rowRef}
        role="region"
        aria-label={label}
        tabIndex={0}
        onKeyDown={onKeyDown}
        data-page-row="true"
        className="flex min-w-0 gap-2 overflow-x-auto touch-pan-x pb-1"
      >
        {items.map((item) => {
          const openNow = open_page_ref != null && open_page_ref === item.view.id;
          const href = hrefForPage ? hrefForPage(item.view) : pageOpenHref(item.view);
          if (item.stale) {
            return (
              <div key={`${item.view.kind}:${item.view.id}`} className="flex shrink-0 flex-col gap-1" data-card-state="stale">
                <StaleBanner updatedAt={item.stale_updated_at ?? null} />
                <PageCard
                  view={item.view}
                  href={href}
                  open_now={openNow}
                  fileHref={fileHref}
                  on_ask_publish={on_ask_publish}
                  show_open={show_open}
                />
              </div>
            );
          }
          return (
            <div key={`${item.view.kind}:${item.view.id}`} className="flex shrink-0 flex-col gap-1" data-card-state="finished">
              <StateLine state="finished" word="Finished" />
              <PageCard
                view={item.view}
                href={href}
                open_now={openNow}
                fileHref={fileHref}
                on_ask_publish={on_ask_publish}
                show_open={show_open}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}

// S4 — the page chip used in a cell or a sentence (slot thread-page-chip): the
// page's small picture, name and state, shown on hover or focus.
export type PageChipProps = {
  page_ref: string;
  page?: PageCardView | null;
  fileHref?: FileHref;
  href?: string;
};

export function PageChip({ page_ref, page, fileHref, href }: PageChipProps) {
  const view = page ?? null;
  const label = view ? `${view.name}, ${pageStateWord(view.state)}` : page_ref;
  const target = href ?? (view ? pageOpenHref(view) : undefined);
  const inner = (
    <>
      {view?.picture_ref ? (
        <StoredPicture
          pictureRef={view.picture_ref}
          fileHref={fileHref}
          alt=""
          aria-hidden="true"
          className="h-4 w-4 shrink-0 rounded-[4px] object-cover"
        />
      ) : null}
      <span className="truncate">{view ? view.name : page_ref}</span>
      {view ? <span className="sr-only">{pageStateWord(view.state)}</span> : null}
    </>
  );

  return (
    <span className="fs-tip-wrap" data-page-chip={page_ref}>
      {target ? (
        <a href={target} className="fs-chip" aria-label={label}>
          {inner}
        </a>
      ) : (
        <span className="fs-chip" tabIndex={0} aria-label={label}>
          {inner}
        </span>
      )}
      <span role="tooltip" className="fs-tip">
        {label}
      </span>
    </span>
  );
}
