'use client';

import * as React from 'react';
import {
  cardKindOf,
  classifyCard,
  parsePageCardDetail,
  type CardEventLike,
  type PageCardDetail,
} from '../../lib/cards';
import type { DecideApprovalFn } from './ApprovalCard';
import { PageCardRow } from './PageCard';
import { ResultCard } from './ResultCard';
import type { MediaSrcFor } from './StoredPicture';

// The `thread-cards` slot (F75's conversation, inside an agent turn): the
// turn's stored card events in stored order, with page and quiz cards
// gathered into their sideways row. Props begin with the slot's own three
// (chat_id, turn_id, open_page_ref); the rest is the stored data and the
// host's own send and decide paths, supplied at fold-in.

export type ThreadCardsProps = {
  chat_id: string;
  turn_id: string;
  open_page_ref: string | null;
  events?: readonly unknown[];
  page_details?: readonly unknown[] | Readonly<Record<string, unknown>>;
  approvals?: Readonly<Record<string, unknown>>;
  viewer_role?: string;
  media_src_for?: MediaSrcFor;
  on_send_message?: (input: { chat_id: string; text: string; request_key: string }) => Promise<unknown> | unknown;
  on_decide_approval?: DecideApprovalFn;
  on_card_action?: (action: string, label: string, event: CardEventLike) => void;
  on_ask_publish?: (pageRef: string) => void;
  confirmed_messages?: Readonly<Record<string, string>>;
  now_ms?: number;
  stale_after_ms?: number;
};

function asCardEvent(raw: unknown): CardEventLike | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const kind = typeof record.kind === 'string' ? record.kind : null;
  const cardKind = typeof record.card_kind === 'string' ? record.card_kind : null;
  if (cardKind === null && kind !== 'card') return null;
  return record as CardEventLike;
}

function eventSeq(event: CardEventLike): number {
  const seq = (event as { seq?: unknown }).seq;
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : Number.POSITIVE_INFINITY;
}

function detailFor(
  event: CardEventLike,
  details: ThreadCardsProps['page_details'],
): PageCardDetail | null {
  if (!details) return null;
  const ref = (event.record?.id as string | undefined) ?? null;
  if (Array.isArray(details)) {
    for (const candidate of details) {
      const parsed = parsePageCardDetail(candidate);
      if (parsed && ref && parsed.page_ref === ref) return parsed;
    }
    return null;
  }
  const byRef = details as Readonly<Record<string, unknown>>;
  if (ref && Object.prototype.hasOwnProperty.call(byRef, ref)) {
    return parsePageCardDetail(byRef[ref]);
  }
  return null;
}

function approvalFor(
  event: CardEventLike,
  approvals: ThreadCardsProps['approvals'],
  payload: unknown,
): unknown {
  if (event.approval !== undefined) return event.approval;
  if (!approvals) return payload;
  const wanted: string[] = [];
  if (event.record?.id) wanted.push(event.record.id);
  if (payload !== null && typeof payload === 'object' && 'approval_id' in payload) {
    const id = (payload as { approval_id?: unknown }).approval_id;
    if (typeof id === 'string') wanted.push(id);
  }
  if (typeof event.event_id === 'string') wanted.push(event.event_id);
  for (const id of wanted) {
    if (Object.prototype.hasOwnProperty.call(approvals, id)) return approvals[id];
  }
  return payload;
}

export function ThreadCards({
  chat_id,
  turn_id,
  open_page_ref,
  events = [],
  page_details,
  approvals,
  viewer_role = 'signed_out',
  media_src_for,
  on_send_message,
  on_decide_approval,
  on_card_action,
  on_ask_publish,
  confirmed_messages,
  now_ms,
  stale_after_ms,
}: ThreadCardsProps) {
  const cardEvents = events
    .map((raw, index) => ({ event: asCardEvent(raw), index }))
    .filter((item): item is { event: CardEventLike; index: number } => item.event !== null)
    .sort((a, b) => {
      const diff = eventSeq(a.event) - eventSeq(b.event);
      return diff !== 0 && Number.isFinite(diff) ? diff : a.index - b.index;
    })
    .map((item) => item.event);

  if (cardEvents.length === 0) return null;

  const isPageCard = (event: CardEventLike) => {
    const kind = cardKindOf(event);
    return kind === 'page' || kind === 'quiz';
  };
  const pageCards = cardEvents.filter(isPageCard);
  let rowEmitted = false;

  const shared = {
    chat_id,
    viewer_role,
    media_src_for,
    on_send_message,
    on_decide_approval,
    on_card_action,
    on_ask_publish,
    now_ms,
    stale_after_ms,
  };

  return (
    <div className="flex flex-col gap-2" data-chat-id={chat_id} data-turn-id={turn_id}>
      {cardEvents.map((event, index) => {
        if (isPageCard(event)) {
          if (rowEmitted) return null;
          rowEmitted = true;
          return (
            <PageCardRow
              key={`pages:${event.event_id ?? index}`}
              media_src_for={media_src_for}
              on_ask_publish={on_ask_publish}
              cards={pageCards.map((pageEvent) => {
                const detail = detailFor(pageEvent, page_details);
                const ref = detail?.page_ref ?? pageEvent.record?.id ?? null;
                return {
                  event: pageEvent,
                  detail,
                  open_now: ref !== null && ref === open_page_ref,
                };
              })}
            />
          );
        }

        const kind = cardKindOf(event);
        const classified = classifyCard(event, { now_ms, stale_after_ms });
        const approval = kind === 'approval' ? approvalFor(event, approvals, classified.payload) : undefined;
        const eventWithApproval =
          approval !== undefined ? { ...event, approval } : event;
        const eventId = event.event_id ?? '';
        return (
          <ResultCard
            key={`${event.event_id ?? kind}:${index}`}
            {...shared}
            event={eventWithApproval}
            confirmed_message={confirmed_messages?.[eventId] ?? null}
          />
        );
      })}
    </div>
  );
}
