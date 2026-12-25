'use client';

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { LoadingCard } from '../ui/primitives';
import type { ApprovalDecider, ApprovalViewer, MessageSender } from '../../lib/cards';
import { ThreadPanel } from './ThreadPanel';
import {
  buildFetchTransport,
  emptyThreadView,
  lastEventId,
  mergeThreadViews,
  newRequestKey,
  type ThreadSlots,
  type ThreadTransport,
  type ThreadView,
} from './view';

// F75 — the conversation screen and the docked agent, both over the same
// stored conversation and the same message route. Full width on /c/:chatId
// and about a quarter of the frame when docked. A turn stored while the owner
// is on another screen is there when the docked agent (or the full screen)
// loads again, because both read the same stored turns.

// How often an open chat with nothing at work asks for messages written elsewhere.
const IDLE_POLL_MS = 30_000;

export type ConversationScreenProps = {
  chatId: string | null;
  pageRef?: string | null;
  slots?: ThreadSlots;
  variant?: 'full' | 'docked';
  transport?: ThreadTransport;
  initialView?: ThreadView;
  pollMs?: number;
  onNavigate?: (path: string) => void;
  viewer?: ApprovalViewer | null;
  on_decide?: ApprovalDecider;
  on_send_message?: MessageSender;
};

export function ConversationScreen({
  chatId,
  pageRef = null,
  slots = {},
  variant = 'full',
  transport,
  initialView,
  pollMs = 3000,
  onNavigate,
  viewer = null,
  on_decide,
  on_send_message,
}: ConversationScreenProps) {
  const [view, setView] = useState<ThreadView | null>(initialView ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(initialView === undefined);
  const viewRef = useRef<ThreadView | null>(initialView ?? null);
  viewRef.current = view;
  // Answers can arrive out of order: an older one never replaces a newer one, or another chat.
  const askedRef = useRef(0);
  const shownRef = useRef(0);
  const baseTransport = React.useMemo<ThreadTransport>(() => transport ?? buildFetchTransport(), [transport]);

  const load = useCallback(
    async (afterEventId: string | null, merge: boolean) => {
      const asked = (askedRef.current += 1);
      try {
        const next = await baseTransport.load(chatId, afterEventId);
        if (asked <= shownRef.current) return;
        shownRef.current = asked;
        setView((previous) => (merge && previous ? mergeThreadViews(previous, next) : next));
        setError(null);
        setLoading(false);
      } catch (caught) {
        if (asked <= shownRef.current) return;
        const message = caught instanceof Error ? caught.message : 'The conversation could not be loaded.';
        if (!viewRef.current) {
          setError(message);
          setLoading(false);
        }
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [chatId, baseTransport],
  );

  useEffect(() => {
    setLoading(viewRef.current === null);
    setError(null);
    viewRef.current = null;
    shownRef.current = askedRef.current;
    setView(null);
    if (chatId === null && initialView && initialView.chat === null) {
      setView(initialView);
      setLoading(false);
      return;
    }
    void load(null, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId]);

  const working = view?.working === true;
  useEffect(() => {
    if (!chatId) return;
    const timer = setInterval(() => {
      const last = viewRef.current ? lastEventId(viewRef.current.events) : null;
      void load(last, true);
    }, Math.max(working ? 250 : IDLE_POLL_MS, pollMs));
    return () => clearInterval(timer);
  }, [working, chatId, load, pollMs]);

  const refresh = useCallback(async () => {
    await load(null, true);
  }, [load]);

  const transportForPanel = React.useMemo<ThreadTransport>(() => {
    return {
      load: (id, after) => baseTransport.load(id, after),
      async send(input) {
        const result = await baseTransport.send(input);
        if (input.chat_id === null && onNavigate) onNavigate(`/c/${result.chat.chat_id}`);
        await refresh();
        return result;
      },
      async stop(id) {
        const result = await baseTransport.stop(id);
        await refresh();
        return result;
      },
      async tryAgain(id) {
        const result = await baseTransport.tryAgain(id);
        await refresh();
        return result;
      },
      previewUndo: (id, turnId) => baseTransport.previewUndo(id, turnId),
      async confirmUndo(id, turnId) {
        const result = await baseTransport.confirmUndo(id, turnId);
        await refresh();
        return result;
      },
      newChatFromHere: (id, turnId) => baseTransport.newChatFromHere(id, turnId),
      async mark(id, turnId, mark) {
        const result = await baseTransport.mark(id, turnId, mark);
        await refresh();
        return result;
      },
    };
  }, [baseTransport, refresh, onNavigate]);

  if (loading && !view) {
    return (
      <div className="fs-thread fs-thread-full" data-variant={variant}>
        <LoadingCard label="Loading the conversation" lines={3} />
      </div>
    );
  }

  const shown =
    view ??
    ({
      ...emptyThreadView([]),
      notice: error,
    } as ThreadView);

  return (
    <ThreadPanel
      view={shown}
      variant={variant}
      slots={slots}
      pageRef={pageRef}
      transport={transportForPanel}
      onNavigate={onNavigate}
      viewer={viewer}
      on_decide={on_decide}
      on_send_message={on_send_message}
      onSent={(id) => {
        if (id === chatId) void refresh();
      }}
      onEditSubmit={async (turn, text) => {
        if (!chatId) return;
        await transportForPanel.send({
          chat_id: chatId,
          text,
          request_key: newRequestKey(),
          page_ref: turn.page_ref,
          edited_from_id: turn.turn_id,
        });
      }}
    />
  );
}

export type DockedAgentProps = {
  chatId: string | null;
  pageRef: string | null;
  slots?: ThreadSlots;
  transport?: ThreadTransport;
  initialView?: ThreadView;
  onNavigate?: (path: string) => void;
  viewer?: ApprovalViewer | null;
  on_decide?: ApprovalDecider;
  on_send_message?: MessageSender;
};

// The docked column (S6 to S11): the same conversation at about a quarter of
// the width, with the three header buttons and the fold-away state.
export function DockedAgent(props: DockedAgentProps) {
  return <ConversationScreen {...props} variant="docked" />;
}

export default ConversationScreen;
