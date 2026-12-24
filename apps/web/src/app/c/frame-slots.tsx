'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import { ChatList } from '../../components/chats/ChatList';
import { DockedAgent } from '../../components/thread/ConversationScreen';
import type { ThreadSlots } from '../../components/thread/view';
import { ThreadSteps } from '../../components/steps/ThreadSteps';
import { PageChip, ThreadCards } from '../../components/cards';
import { decideApprovalThroughRoute, loadThreadViewer } from '../../components/approvals/ThreadApprovals';
import { onMemorySession } from '../../lib/auth/client';
import type { ApprovalDecider, ApprovalViewer } from '../../lib/cards';
import { QuestionCard } from '../../components/ask/QuestionCard';
import { ChangesBar } from '../../components/changes/ChangesBar';
import { ComposerBox } from '../../components/composer/ComposerBox';

// The slots the frame (F65) and the conversation (F75) hand to their parts
// (docs/CONTRACT.md section 5). One place so the layout and /c/:chatId share it.

function chatIdFromPath(pathname: string | null): string | null {
  const match = /^\/(?:embed\/)?c\/([^/]+)\/?$/.exec(pathname ?? '');
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  return id === 'new' ? null : id;
}

function pageRefFromPath(pathname: string | null): string | null {
  const match = /^\/(?:embed\/)?p\/[^/]+\/([^/]+)\/?$/.exec(pathname ?? '');
  return match ? decodeURIComponent(match[1]) : null;
}

// Who is signed in, so an approval card offers its buttons to the owner only.
export function useSessionViewer(): ApprovalViewer | null {
  const [viewer, setViewer] = React.useState<ApprovalViewer | null>(null);
  React.useEffect(() => {
    let active = true;
    const load = () => {
      void loadThreadViewer()
        .then((found) => {
          if (active) setViewer(found);
        })
        .catch(() => undefined);
    };
    load();
    // Inside Command Center the sign-in can arrive after the first ask.
    const unsubscribe = onMemorySession(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return viewer;
}

export const decideInChat: ApprovalDecider = (request) => decideApprovalThroughRoute(request);

export function makeThreadSlots(): ThreadSlots {
  return {
    composer: (props) => (
      <ComposerBox
        chat_id={props.chat_id}
        page_ref={props.page_ref}
        working_mode={props.working_mode}
        on_sent={props.on_sent}
        // The chat is open already: it shows the new message itself.
        navigate={props.chat_id ? () => undefined : undefined}
      />
    ),
    steps: (props) => (
      <ThreadSteps
        chat_id={props.chat_id}
        origin_tag={props.origin_tag}
        turn_id={props.turn_id}
        newest_event_id={props.newest_event_id}
      />
    ),
    cards: (props) => <ThreadCards {...props} />,
    questionCard: (props) => <QuestionCard chat_id={props.chat_id} question_id={props.question_id} />,
    changesBar: (props) => <ChangesBar chat_id={props.chat_id} page_ref={props.page_ref} />,
    pageChip: (props) => <PageChip page_ref={props.page_ref} />,
  };
}

export function ChatListSlot() {
  const pathname = usePathname();
  return <ChatList active_chat_id={chatIdFromPath(pathname)} />;
}

export function DockedAgentSlot() {
  const pathname = usePathname();
  const viewer = useSessionViewer();
  return (
    <DockedAgent
      chatId={chatIdFromPath(pathname)}
      pageRef={pageRefFromPath(pathname)}
      slots={makeThreadSlots()}
      viewer={viewer}
      on_decide={decideInChat}
    />
  );
}
