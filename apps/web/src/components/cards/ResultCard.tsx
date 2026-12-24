'use client';

import * as React from 'react';
import {
  cardKindWord,
  classifyCard,
  emptyWords,
  pageOpenHref,
  toPageCardView,
  type AdCardPayload,
  type ApprovalDecider,
  type ApprovalRecord,
  type ApprovalViewer,
  type AudienceCardPayload,
  type BlockMapPayload,
  type CardClassification,
  type DesignPayload,
  type FileHref,
  type HistoryListPayload,
  type LinksPayload,
  type MapPayload,
  type MessageSender,
  type PageCardPayload,
  type PageCardView,
  type PicturePayload,
  type QuizCardPayload,
  type QuizStepsPayload,
  type ReportCardPayload,
  type StoppedPayload,
  type StoredCardEvent,
  type TableCardPayload,
  type TileRequestPayload,
  type VersionsListPayload,
} from '../../lib/cards';
import type { TileData } from '../../lib/contract/tiles';
import { ApprovalCardView } from './ApprovalCard';
import { AudienceBody } from './AudienceCard';
import { StateLine, StaleBanner } from './CardShell';
import {
  BlockMapBody,
  DesignBody,
  HistoryBody,
  MapBody,
  QuizStepsBody,
  ReportBody,
  StoppedBody,
  TableBody,
  TileRequestBody,
  VersionsBody,
} from './DetailCards';
import { LinksBody } from './LinksCard';
import { NumbersBody } from './NumbersCard';
import { PageCard } from './PageCard';
import { PictureBody } from './PictureCard';

// S4 — one stored card event drawn as a result card. The five states of every
// kind are shown in words: loading (an outline card with its name; Building or
// Editing while a thing is still being made), empty, stale (with its last
// updated time in words), failed (with the stored reason) and finished.
// An unknown kind is shown as plain text, never dropped and never guessed.

export type ResultCardProps = {
  event: StoredCardEvent;
  open_page_ref?: string | null;
  viewer?: ApprovalViewer | null;
  on_decide?: ApprovalDecider;
  on_ask_publish?: (view: PageCardView) => void | Promise<void>;
  on_send_message?: MessageSender;
  confirmed_audience?: boolean;
  fileHref?: FileHref;
  hrefForPage?: (view: PageCardView) => string;
  show_open?: boolean;
};

type BodyProps = {
  event: StoredCardEvent;
  info: CardClassification;
  props: ResultCardProps;
};

function PlainText({ text }: { text: string }) {
  return (
    <p
      className="m-0 whitespace-pre-wrap break-words text-[13px] text-[color:var(--fs-ink)]"
      data-plain-text="true"
    >
      {text}
    </p>
  );
}

function pageViewOf(info: CardClassification): PageCardView | null {
  if (info.cardKind !== 'page' && info.cardKind !== 'quiz') return null;
  if (info.payload === undefined || info.invalidPayload) return null;
  return toPageCardView(info.cardKind, info.payload as PageCardPayload | QuizCardPayload);
}

function Body({ event, info, props }: BodyProps) {
  if (!info.known || info.invalidPayload || info.payload === undefined) {
    return <PlainText text={info.plainText} />;
  }
  const payload = info.payload;
  switch (info.cardKind) {
    case 'picture':
      return <PictureBody payload={payload as PicturePayload} fileHref={props.fileHref} />;
    case 'numbers':
    case 'tile_data':
      return <NumbersBody payload={payload as TileData} />;
    case 'links':
      return <LinksBody payload={payload as LinksPayload} />;
    case 'design':
      return <DesignBody payload={payload as DesignPayload} fileHref={props.fileHref} />;
    case 'stopped':
      return <StoppedBody payload={payload as StoppedPayload} />;
    case 'block_map':
      return <BlockMapBody payload={payload as BlockMapPayload} />;
    case 'history_list':
      return <HistoryBody payload={payload as HistoryListPayload} />;
    case 'versions_list':
      return <VersionsBody payload={payload as VersionsListPayload} />;
    case 'map':
      return <MapBody payload={payload as MapPayload} fileHref={props.fileHref} />;
    case 'tile_request':
      return <TileRequestBody payload={payload as TileRequestPayload} />;
    case 'quiz_steps':
      return <QuizStepsBody payload={payload as QuizStepsPayload} fileHref={props.fileHref} />;
    case 'table':
      return <TableBody payload={payload as TableCardPayload} />;
    case 'report':
      return <ReportBody payload={payload as ReportCardPayload} />;
    case 'ad': {
      const { text, lines = [] } = payload as AdCardPayload;
      return <PlainText text={[...(text ? [text] : []), ...lines].join('\n') || info.plainText} />;
    }
    case 'audience':
    case 'audience_plan':
      return (
        <AudienceBody
          event_id={event.event_id}
          payload={payload as AudienceCardPayload}
          on_send_message={props.on_send_message}
          confirmed={props.confirmed_audience === true}
        />
      );
    case 'approval':
      return (
        <ApprovalCardView
          approval={payload as ApprovalRecord}
          viewer={props.viewer}
          decide={props.on_decide}
          fileHref={props.fileHref}
        />
      );
    default:
      return <PlainText text={info.plainText} />;
  }
}

export function ResultCard(props: ResultCardProps) {
  const { event } = props;
  const info = classifyCard(event);
  const kindLabel = cardKindWord(info.kind);
  const kindAttr = info.kind || 'unknown';
  const showOpen = props.show_open !== false;

  // Loading / Building / Editing: an outline card with its stored name and
  // state word in words, never a solid card and never a spinner alone.
  if (info.building) {
    const view = pageViewOf(info);
    const href = view ? (props.hrefForPage ? props.hrefForPage(view) : pageOpenHref(view)) : null;
    return (
      <article
        className="flex flex-col gap-1.5 rounded-[8px] border border-dashed border-[color:var(--fs-line)] bg-transparent p-2"
        data-result-card="true"
        data-card-kind={kindAttr}
        data-card-state="loading"
        data-outline="true"
        aria-label={`${kindLabel}: ${info.name}, ${info.stateWord}`}
      >
        <StateLine state="loading" word={info.stateWord} />
        <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{info.name}</p>
        {showOpen && href ? (
          <a className="fs-btn" href={href} data-open-page={view?.id}>
            Open
          </a>
        ) : null}
      </article>
    );
  }

  if (info.state === 'empty') {
    return (
      <article
        className="fs-card flex flex-col gap-1.5"
        data-result-card="true"
        data-card-kind={kindAttr}
        data-card-state="empty"
        aria-label={`${kindLabel}: ${emptyWords(info.kind)}`}
      >
        <StateLine state="empty" word="Empty" />
        <p className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">{emptyWords(info.kind)}</p>
      </article>
    );
  }

  if (info.state === 'failed') {
    return (
      <article
        className="fs-card flex flex-col gap-1.5"
        data-result-card="true"
        data-card-kind={kindAttr}
        data-card-state="failed"
        role="alert"
        aria-label={`${kindLabel}: Failed`}
      >
        <StateLine state="failed" word="Failed" />
        <p className="m-0 text-[13px] text-[color:var(--fs-ink)]">
          {info.reason ?? 'The card could not be loaded.'}
        </p>
      </article>
    );
  }

  const view = pageViewOf(info);
  const href = view ? (props.hrefForPage ? props.hrefForPage(view) : pageOpenHref(view)) : undefined;

  // Stale: the words Out of date and its stored last updated time, above the
  // stored content (or plain text when the payload cannot be read).
  if (info.state === 'stale') {
    if (info.cardKind === 'page' || info.cardKind === 'quiz') {
      if (view) {
        return (
          <div
            className="flex shrink-0 flex-col gap-1"
            data-result-card="true"
            data-card-kind={kindAttr}
            data-card-state="stale"
            aria-label={`${kindLabel}: ${view.name}, Out of date`}
          >
            <StaleBanner updatedAt={info.updatedAt} />
            <PageCard
              view={view}
              href={href}
              open_now={props.open_page_ref != null && props.open_page_ref === view.id}
              fileHref={props.fileHref}
              on_ask_publish={props.on_ask_publish}
              show_open={showOpen}
            />
          </div>
        );
      }
      return (
        <article
          className="fs-card flex flex-col gap-1.5"
          data-result-card="true"
          data-card-kind={kindAttr}
          data-card-state="stale"
          aria-label={`${kindLabel}: Out of date`}
        >
          <StaleBanner updatedAt={info.updatedAt} />
          <PlainText text={info.plainText} />
        </article>
      );
    }
    return (
      <article
        className="fs-card flex flex-col gap-1.5"
        data-result-card="true"
        data-card-kind={kindAttr}
        data-card-state="stale"
        aria-label={`${kindLabel}: ${info.name}, Out of date`}
      >
        <StaleBanner updatedAt={info.updatedAt} />
        <Body event={event} info={info} props={props} />
      </article>
    );
  }

  // Finished.
  if (info.cardKind === 'page' || info.cardKind === 'quiz') {
    if (view) {
      return (
        <div
          className="flex shrink-0 flex-col gap-1"
          data-result-card="true"
          data-card-kind={kindAttr}
          data-card-state="finished"
        >
          <StateLine state="finished" word="Finished" />
          <PageCard
            view={view}
            href={href}
            open_now={props.open_page_ref != null && props.open_page_ref === view.id}
            fileHref={props.fileHref}
            on_ask_publish={props.on_ask_publish}
            show_open={showOpen}
          />
        </div>
      );
    }
    return (
      <article
        className="fs-card flex flex-col gap-1.5"
        data-result-card="true"
        data-card-kind={kindAttr}
        data-card-state="finished"
      >
        <StateLine state="finished" word="Finished" />
        <PlainText text={info.plainText} />
      </article>
    );
  }

  return (
    <article
      className="fs-card flex flex-col gap-1.5"
      data-result-card="true"
      data-card-kind={kindAttr}
      data-card-state="finished"
      aria-label={`${kindLabel}: ${info.name}, Finished`}
    >
      <StateLine state="finished" word="Finished" />
      <Body event={event} info={info} props={props} />
    </article>
  );
}
