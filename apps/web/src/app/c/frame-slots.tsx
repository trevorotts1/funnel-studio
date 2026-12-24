'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import { ChatList } from '../../components/chats/ChatList';
import { DockedAgent } from '../../components/thread/ConversationScreen';
import type { ComposerSlotProps, ThreadSlots } from '../../components/thread/view';
import { ThreadSteps } from '../../components/steps/ThreadSteps';
import { PageChip, ThreadCards } from '../../components/cards';
import { decideApprovalThroughRoute, loadThreadViewer } from '../../components/approvals/ThreadApprovals';
import { onMemorySession } from '../../lib/auth/client';
import type { ApprovalDecider, ApprovalViewer } from '../../lib/cards';
import { QuestionCard } from '../../components/ask/QuestionCard';
import { ChangesBar } from '../../components/changes/ChangesBar';
import { ComposerBox, useLinkedTools } from '../../components/composer/ComposerBox';
import { loadLinkedTools } from '../../components/composer/linked-tools';
import { fetchChats, sortChatsNewestFirst, type ChatRecord } from '../../lib/chats';
import { runAppCommand } from '../../lib/engine-client';
import { refusalMessage, type PhaseOneCommand, type WorkingMode } from '../../lib/starters';
import { AGENT_ENTRY_EVENT, type AgentEntry } from '../../lib/blocks';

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

// The conversation's message box. "Ask the agent" and "change this section" in the page
// editor put a chip and a sentence here; nothing is sent until the owner sends.
// The mode chip works on this chat's own campaign.
export function ThreadComposer({ campaign_run_id, working_mode, ...rest }: ComposerSlotProps) {
  const linked_tools = useLinkedTools(undefined, loadLinkedTools);
  // The mode the engine just took, until the conversation is read again.
  const [changed, setChanged] = React.useState<WorkingMode | null>(null);
  React.useEffect(() => setChanged(null), [rest.chat_id, working_mode]);
  async function runCommand(command: PhaseOneCommand) {
    const answer = await runAppCommand(command);
    if (refusalMessage(answer) === null) setChanged(command.inputs.working_mode as WorkingMode);
    return answer;
  }
  const [text, setText] = React.useState('');
  const [entry, setEntry] = React.useState<{ chip: string; words: string } | null>(null);
  React.useEffect(() => {
    const take = (event: Event) => {
      event.preventDefault(); // tells the editor the box took it
      const { chip, sentence } = (event as CustomEvent<AgentEntry>).detail;
      // The chip is not sent, so a change names its section in the words too.
      const words = sentence || `Change ${chip}: `;
      setText((typed) => (typed.trim() ? `${typed.trimEnd()}\n${words}` : words));
      setEntry({ chip, words });
    };
    window.addEventListener(AGENT_ENTRY_EVENT, take);
    return () => window.removeEventListener(AGENT_ENTRY_EVENT, take);
  }, []);
  return (
    <ComposerBox
      {...rest}
      working_mode={changed ?? working_mode}
      linked_tools={linked_tools}
      campaign_run_id={campaign_run_id}
      run_command={campaign_run_id ? runCommand : undefined}
      // The chat is open already: it shows the new message itself.
      navigate={rest.chat_id ? () => undefined : undefined}
      value={text}
      onValueChange={(next) => {
        setText(next);
        if (!next) setEntry(null);
      }}
      tag={
        entry && {
          label: entry.chip,
          onRemove: () => {
            setText((typed) => typed.replace(entry.words, '').trimEnd());
            setEntry(null);
          },
        }
      }
    />
  );
}

export function makeThreadSlots(): ThreadSlots {
  return {
    composer: (props) => <ThreadComposer {...props} />,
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
    changesBar: (props) => (
      <ChangesBar chat_id={props.chat_id} page_ref={props.page_ref} refresh_key={props.refresh_key} />
    ),
    pageChip: (props) => <PageChip page_ref={props.page_ref} />,
  };
}

export function ChatListSlot() {
  const pathname = usePathname();
  return <ChatList active_chat_id={chatIdFromPath(pathname)} />;
}

// The chat the owner had open last, kept while they move between screens.
let lastOpenChat: string | null = null;

export function rememberOpenChat(chatId: string | null): void {
  if (chatId !== null) lastOpenChat = chatId;
}

// After a reload no chat was open yet: the newest chat of the page's own campaign, else the newest of all.
function newestChat(chats: readonly ChatRecord[], pathname: string | null): string | null {
  const run = /^\/(?:embed\/)?p\/([^/]+)\//.exec(pathname ?? '')?.[1];
  const newest = sortChatsNewestFirst(chats);
  const own = run ? newest.find((chat) => chat.campaign_run_ids.includes(decodeURIComponent(run))) : undefined;
  return (own ?? newest[0])?.chat_id ?? null;
}

export function DockedAgentSlot() {
  const pathname = usePathname();
  const viewer = useSessionViewer();
  const [chats, setChats] = React.useState<readonly ChatRecord[]>([]);
  React.useEffect(() => {
    if (lastOpenChat) return;
    let active = true;
    fetchChats().then(
      (found) => {
        if (active) setChats(found);
      },
      () => undefined, // a failed read leaves the empty agent, where a message starts a new chat
    );
    return () => {
      active = false;
    };
  }, []);
  return (
    <DockedAgent
      chatId={chatIdFromPath(pathname) ?? lastOpenChat ?? newestChat(chats, pathname)}
      pageRef={pageRefFromPath(pathname)}
      slots={makeThreadSlots()}
      viewer={viewer}
      on_decide={decideInChat}
    />
  );
}
