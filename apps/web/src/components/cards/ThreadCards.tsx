'use client';

import * as React from 'react';
import {
  classifyCard,
  toPageCardView,
  type ApprovalDecider,
  type ApprovalViewer,
  type FileHref,
  type MessageSender,
  type PageCardPayload,
  type PageCardView,
  type QuizCardPayload,
  type StoredCardEvent,
} from '../../lib/cards';
import { PageCardRow, type PageRowItem } from './PageCard';
import { ResultCard } from './ResultCard';

// S4 — the cards inside one agent turn (slot thread-cards). Page and quiz
// events are classified here too: finished ones sit in a sideways row, stale
// ones keep their stale words and last updated time in the row, and loading,
// empty and failed ones go through the ResultCard shells so a page still being
// made is an outline card with its name and Building word.

export type ThreadCardsProps = {
  chat_id: string;
  turn_id: string;
  open_page_ref: string | null;
  events?: StoredCardEvent[];
  viewer?: ApprovalViewer | null;
  on_decide?: ApprovalDecider;
  on_ask_publish?: (view: PageCardView) => void | Promise<void>;
  on_send_message?: MessageSender;
  confirmed_audience_event_ids?: string[];
  fileHref?: FileHref;
  hrefForPage?: (view: PageCardView) => string;
  show_open?: boolean;
};

export function ThreadCards({
  chat_id,
  turn_id,
  open_page_ref,
  events = [],
  viewer,
  on_decide,
  on_ask_publish,
  on_send_message,
  confirmed_audience_event_ids = [],
  fileHref,
  hrefForPage,
  show_open,
}: ThreadCardsProps) {
  const nodes: React.ReactNode[] = [];
  let rowItems: Array<{ key: string; item: PageRowItem }> = [];

  const flushRow = () => {
    if (rowItems.length === 0) return;
    nodes.push(
      <PageCardRow
        key={`row-${rowItems[0].key}`}
        items={rowItems.map((entry) => entry.item)}
        open_page_ref={open_page_ref}
        fileHref={fileHref}
        hrefForPage={hrefForPage}
        on_ask_publish={on_ask_publish}
        show_open={show_open}
      />,
    );
    rowItems = [];
  };

  const renderOne = (event: StoredCardEvent, key: string) => (
    <ResultCard
      key={key}
      event={event}
      open_page_ref={open_page_ref}
      viewer={viewer}
      on_decide={on_decide}
      on_ask_publish={on_ask_publish}
      on_send_message={on_send_message}
      confirmed_audience={confirmed_audience_event_ids.includes(event.event_id)}
      fileHref={fileHref}
      hrefForPage={hrefForPage}
      show_open={show_open}
    />
  );

  events.forEach((event, index) => {
    const key = `${event.event_id || 'event'}-${index}`;
    const info = classifyCard(event);
    if ((info.cardKind === 'page' || info.cardKind === 'quiz') && !info.invalidPayload && info.payload !== undefined) {
      const finishedOrStale = info.state === 'finished' || info.state === 'stale';
      if (finishedOrStale) {
        const view = toPageCardView(
          info.cardKind,
          info.payload as PageCardPayload | QuizCardPayload,
        );
        rowItems.push({
          key,
          item: {
            view,
            stale: info.state === 'stale',
            stale_updated_at: info.updatedAt,
          },
        });
        return;
      }
    }
    flushRow();
    nodes.push(renderOne(event, key));
  });
  flushRow();

  return (
    <div
      className="flex flex-col gap-2"
      data-thread-cards="true"
      data-chat-id={chat_id}
      data-turn-id={turn_id}
    >
      {events.length === 0 ? (
        <p className="fs-muted m-0 text-[13px]">No cards in this turn yet.</p>
      ) : (
        nodes
      )}
    </div>
  );
}
