'use client';

import * as React from 'react';
import { useRef } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  VERSION_TAG_WORDS,
  cardKindOf,
  cardPictures,
  lookWords,
  pageEditorHref,
  pageStateWord,
  quizHref,
  type CardEventLike,
  type PageCardDetail,
} from '../../lib/cards';
import { StoredPicture, type MediaSrcFor } from './StoredPicture';

// F90's lists draw this card through the `page-card` slot (props page_ref,
// show_open); the conversation draws it in its sideways row. The card shows
// only stored words: the name, the stored state, the stored pictures and
// the stored look result (F77-A7). A page that was not looked at says so
// and offers no publish request.

export type PageCardProps = {
  event: CardEventLike;
  detail?: PageCardDetail | null;
  open_now?: boolean;
  show_open?: boolean;
  media_src_for?: MediaSrcFor;
  on_ask_publish?: (pageRef: string) => void;
};

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function pageRefOf(event: CardEventLike, detail?: PageCardDetail | null): string | null {
  return detail?.page_ref ?? textOrNull(event.record?.id);
}

export function pageHrefOf(event: CardEventLike, detail?: PageCardDetail | null): string | null {
  const kind = cardKindOf(event);
  const ref = pageRefOf(event, detail);
  if (!ref) return null;
  if (kind === 'quiz') return quizHref(ref);
  const runId = textOrNull(event.run_id) ?? ref.split(':')[0] ?? null;
  if (!runId) return null;
  return pageEditorHref(runId, ref);
}

export function PageCard({
  event,
  detail = null,
  open_now = false,
  show_open = true,
  media_src_for,
  on_ask_publish,
}: PageCardProps) {
  const kind = cardKindOf(event);
  const ref = pageRefOf(event, detail);
  const name = detail?.name ?? textOrNull(event.title) ?? ref ?? (kind === 'quiz' ? 'Quiz' : 'Page');
  const stateWord = pageStateWord(detail?.state) ?? pageStateWord(event.state);
  const tagWord = detail?.tag ? VERSION_TAG_WORDS[detail.tag] : null;
  const href = pageHrefOf(event, detail);
  const look = detail ? lookWords(detail) : null;

  const envelope = cardPictures(event);
  const phoneRef =
    detail?.phone_picture_ref ?? envelope.find((picture) => picture.view === 'phone')?.file ?? null;
  const desktopRef =
    detail?.desktop_picture_ref ?? envelope.find((picture) => picture.view === 'desktop')?.file ?? null;

  return (
    <article
      data-card-kind={kind}
      data-page-ref={ref ?? ''}
      data-open-now={open_now ? 'true' : undefined}
      className="flex w-[220px] shrink-0 flex-col gap-2 rounded-[12px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel)] p-2"
    >
      {phoneRef || desktopRef ? (
        <div className="flex flex-col gap-1">
          {phoneRef ? (
            <StoredPicture
              label="Phone picture"
              picture_ref={phoneRef}
              media_src_for={media_src_for}
              img_className="w-full rounded-[8px]"
            />
          ) : null}
          {desktopRef ? (
            <StoredPicture
              label="Desktop picture"
              picture_ref={desktopRef}
              media_src_for={media_src_for}
              img_className="w-full rounded-[8px]"
            />
          ) : null}
        </div>
      ) : (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">No picture stored yet.</p>
      )}

      <h3 className="m-0 truncate text-[13px] font-semibold text-[color:var(--fs-ink)]" title={name}>
        {name}
      </h3>

      <div className="flex flex-wrap items-center gap-1">
        {stateWord ? <span className="fs-tag">{stateWord}</span> : null}
        {tagWord ? <span className="fs-tag fs-tag-amber">{tagWord}</span> : null}
        {open_now ? <span className="fs-tag fs-tag-accent">Open now</span> : null}
      </div>

      {detail?.layout ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Layout: {detail.layout}</p>
      ) : null}
      {detail?.direction ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Art direction: {detail.direction}</p>
      ) : null}

      {look ? (
        <div>
          <p className="m-0 text-[11px] font-semibold text-[color:var(--fs-ink)]">{look.headline}</p>
          {look.lines.length > 0 ? (
            <ul className="m-0 mt-1 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]">
              {look.lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="mt-auto flex flex-wrap items-center gap-1">
        {show_open && href ? (
          <a href={href} className="fs-btn">
            Open
          </a>
        ) : null}
        {on_ask_publish && detail && look && !look.not_looked_at && ref ? (
          <button type="button" className="fs-btn" onClick={() => on_ask_publish(ref)}>
            Ask to publish
          </button>
        ) : null}
      </div>
    </article>
  );
}

export type PageCardRowItem = PageCardProps;

export type PageCardRowProps = {
  cards: readonly PageCardRowItem[];
  media_src_for?: MediaSrcFor;
  on_ask_publish?: (pageRef: string) => void;
};

// A row of page cards that scrolls sideways by button, by keyboard and by
// touch (F77-A5): the region itself takes keyboard focus and arrow keys
// scroll it, the two round buttons scroll by most of a page, and touch
// pans the row natively. Card state is in words on every card.
export function PageCardRow({ cards, media_src_for, on_ask_publish }: PageCardRowProps) {
  const regionRef = useRef<HTMLDivElement | null>(null);

  function scrollByPage(direction: 1 | -1) {
    const region = regionRef.current;
    if (!region) return;
    region.scrollBy({ left: direction * Math.max(200, Math.floor(region.clientWidth * 0.8)), behavior: 'smooth' });
  }

  return (
    <div className="flex min-w-0 items-start gap-1" data-card-row="pages">
      <button
        type="button"
        className="fs-icon-btn mt-1 shrink-0 rounded-full"
        aria-label="Scroll pages back"
        onClick={() => scrollByPage(-1)}
      >
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <div
        ref={regionRef}
        role="region"
        aria-label="Pages and quizzes"
        tabIndex={0}
        className="flex min-w-0 flex-1 gap-2 overflow-x-auto scroll-smooth px-0.5 py-0.5 touch-pan-x"
      >
        {cards.map((card, index) => (
          <PageCard
            key={`${pageRefOf(card.event, card.detail) ?? 'page'}-${index}`}
            {...card}
            media_src_for={card.media_src_for ?? media_src_for}
            on_ask_publish={card.on_ask_publish ?? on_ask_publish}
          />
        ))}
      </div>
      <button
        type="button"
        className="fs-icon-btn mt-1 shrink-0 rounded-full"
        aria-label="Scroll pages forward"
        onClick={() => scrollByPage(1)}
      >
        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

export type PageChipProps = {
  page_ref: string;
  detail?: PageCardDetail | null;
  run_id?: string | null;
  media_src_for?: MediaSrcFor;
};

// The `thread-page-chip` slot: a named page inside agent words or a table
// cell shows its small picture, name and state on hover or focus (F77).
export function PageChip({ page_ref, detail = null, run_id = null, media_src_for }: PageChipProps) {
  const name = detail?.name ?? page_ref;
  const stateWord = detail ? pageStateWord(detail.state) : null;
  const phoneRef = detail?.phone_picture_ref ?? null;
  const href = run_id ? pageEditorHref(run_id, page_ref) : null;
  const body = (
    <>
      <span className="truncate">{name}</span>
      <span className="pointer-events-none absolute left-0 top-full z-30 mt-1 flex w-[200px] flex-col gap-1 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2 opacity-0 shadow-lg group-hover:opacity-100 group-focus-within:opacity-100">
        {phoneRef ? (
          <StoredPicture label="Phone picture" picture_ref={phoneRef} media_src_for={media_src_for} img_className="w-full rounded-[8px]" />
        ) : null}
        <span className="text-[13px] font-semibold text-[color:var(--fs-ink)]">{name}</span>
        {stateWord ? <span className="fs-tag self-start">{stateWord}</span> : null}
      </span>
    </>
  );
  const chipClass =
    'fs-chip group relative inline-flex max-w-full items-center gap-1 align-middle';
  return href ? (
    <a href={href} className={chipClass} data-page-chip={page_ref}>
      {body}
    </a>
  ) : (
    <span className={chipClass} data-page-chip={page_ref}>
      {body}
    </span>
  );
}
