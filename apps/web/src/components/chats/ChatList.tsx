'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { MoreHorizontal, Plus, Search } from 'lucide-react';
import {
  DEFAULT_CHAT_TITLE,
  NEW_CHAT_HREF,
  campaignHref,
  chatHref,
  fetchChats,
  filterChatsByTitle,
  groupChats,
  normalizeChatTitle,
  renameChat,
  setChatHidden,
  type ChatRecord,
} from '../../lib/chats';
import { cx, EmptyState, LoadingCard } from '../ui/primitives';

// S2 — the chat list column. F65's frame mounts it through the chat-list part
// slot:
//   <AppFrame slots={{ 'chat-list': <ChatList active_chat_id={openChatId} /> }} ... />
// A chat id of another company is never in the list: the chats route answers
// with the signed-in company's chats only.

// The open chat from the address: the part after /c/ or /embed/c/.
function chatIdFromPath(pathname: string | null): string | null {
  if (!pathname) return null;
  const match = /^(?:\/embed)?\/c\/([^/?#]+)/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export type ChatListProps = {
  active_chat_id?: string | null;
  // Stand-in records for rendering without a network call; when omitted the
  // list loads GET /api/chats for the signed-in company.
  chats?: ChatRecord[];
  initial_query?: string;
  now_ms?: number;
  on_rename?: (chatId: string, title: string) => Promise<ChatRecord>;
  on_hide?: (chatId: string) => Promise<ChatRecord>;
  on_open_campaign?: (chatId: string, runId: string) => void;
};

// While a chat is at work the list asks again, so its mark goes when the work ends.
const WORKING_POLL_MS = 5000;

const ROW_BASE =
  'flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 rounded-[8px] px-2 text-[13px] text-[color:var(--fs-ink)]';
// The open chat is tinted and outlined, and marked for screen readers with
// aria-current and a hidden "open chat" note, so the mark never rests on colour.
const ROW_OPEN = `${ROW_BASE} bg-[color:var(--fs-accent-soft)] outline outline-1 outline-[color:var(--fs-accent)]`;
const ROW_IDLE = `${ROW_BASE} hover:bg-[color:var(--fs-panel-raised)]`;

const MENU_ITEM =
  'block w-full rounded-[6px] px-2 py-1 text-left text-[13px] text-[color:var(--fs-ink)] hover:bg-[color:var(--fs-panel)] disabled:cursor-not-allowed disabled:opacity-50';

export function ChatList({
  active_chat_id,
  chats,
  initial_query = '',
  now_ms,
  on_rename,
  on_hide,
  on_open_campaign,
}: ChatListProps) {
  const pathname = usePathname();
  const [items, setItems] = useState<ChatRecord[] | null>(chats ?? null);
  const [loading, setLoading] = useState(chats === undefined);
  const [loadError, setLoadError] = useState('');
  const [query, setQuery] = useState(initial_query);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');

  const openChatId = active_chat_id === undefined ? chatIdFromPath(pathname) : active_chat_id;
  const working = items?.some((chat) => chat.state === 'working') === true;

  // Asked again when another chat opens: a first message opens the chat it made.
  useEffect(() => {
    if (chats !== undefined) return;
    let cancelled = false;
    const load = () =>
      fetchChats()
        .then((list) => {
          if (cancelled) return;
          setItems(list);
          setLoading(false);
          setLoadError('');
        })
        .catch(() => {
          if (cancelled) return;
          setLoading(false);
          // A list already on the screen stays there.
          if (items === null) setLoadError('The chats could not be loaded right now.');
        });
    void load();
    const timer = working ? setInterval(load, WORKING_POLL_MS) : undefined;
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openChatId, working]);

  const nowMs = now_ms ?? Date.now();
  const all = items ?? [];
  const searched = filterChatsByTitle(all, query);
  const groups = groupChats(searched, nowMs);
  const rename = on_rename ?? renameChat;
  const hide = on_hide ?? ((chatId: string) => setChatHidden(chatId, true));

  function startRename(chat: ChatRecord) {
    setActionError('');
    setRenamingId(chat.chat_id);
    setRenameValue(chat.title);
  }

  function cancelRename() {
    setRenamingId(null);
    setRenameValue('');
  }

  async function submitRename(chatId: string) {
    const title = normalizeChatTitle(renameValue);
    if (title === null) {
      setActionError('A chat title needs 1 to 200 characters.');
      return;
    }
    setBusyId(chatId);
    setActionError('');
    try {
      const updated = await rename(chatId, title);
      setItems((current) => (current ?? []).map((chat) => (chat.chat_id === chatId ? updated : chat)));
      cancelRename();
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : 'The chat could not be renamed.');
    } finally {
      setBusyId(null);
    }
  }

  async function hideChat(chatId: string) {
    setBusyId(chatId);
    setActionError('');
    try {
      const updated = await hide(chatId);
      // Hiding keeps the chat's messages and campaign links on the server;
      // its hidden flag takes it out of this list (and Settings can show it again).
      setItems((current) => (current ?? []).map((chat) => (chat.chat_id === chatId ? updated : chat)));
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : 'The chat could not be hidden.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="flex flex-col gap-2" data-chat-list="true">
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-[18px] font-semibold text-[color:var(--fs-ink)]">Chats</h2>
        <a href={NEW_CHAT_HREF} className="fs-icon-btn" aria-label="New chat" title="New chat">
          <Plus size={16} aria-hidden="true" />
        </a>
      </div>

      <div className="relative">
        <Search
          size={14}
          aria-hidden="true"
          className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[color:var(--fs-ink-muted)]"
        />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search chats"
          placeholder="Search chats"
          className="h-8 w-full rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] pl-7 pr-2 text-[13px] text-[color:var(--fs-ink)] placeholder:text-[color:var(--fs-ink-muted)]"
        />
      </div>

      {actionError ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          {actionError}
        </p>
      ) : null}

      {loading ? (
        <LoadingCard label="Loading chats" lines={4} />
      ) : loadError ? (
        <p role="alert" className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">
          {loadError}
        </p>
      ) : all.length === 0 ? (
        <EmptyState title="No chats yet" description="Start one with the plus." />
      ) : searched.length === 0 ? (
        <EmptyState title="No chats match your search." />
      ) : (
        <div className="flex flex-col gap-0.5">
          {groups.map((group) => (
            <section key={group.id} aria-labelledby={`fs-chat-group-${group.id}`} className="flex flex-col gap-0.5">
              <h3
                id={`fs-chat-group-${group.id}`}
                className="m-0 px-1 pt-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[color:var(--fs-ink-muted)]"
              >
                {group.label}
              </h3>
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {group.chats.map((chat) => {
                  const open = chat.chat_id === openChatId;
                  const working = chat.state === 'working';
                  const renaming = renamingId === chat.chat_id;
                  const title = chat.title || DEFAULT_CHAT_TITLE;
                  const runId = chat.campaign_run_ids[0];
                  return (
                    <li
                      key={chat.chat_id}
                      data-chat-id={chat.chat_id}
                      data-state={chat.state}
                      data-open={open ? 'true' : undefined}
                      className="group relative flex min-w-0 items-center gap-1 rounded-[8px]"
                    >
                      {renaming ? (
                        <form
                          className="flex min-h-[32px] min-w-0 flex-1 items-center gap-1"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void submitRename(chat.chat_id);
                          }}
                        >
                          <input
                            autoFocus
                            value={renameValue}
                            maxLength={200}
                            onChange={(event) => setRenameValue(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Escape') cancelRename();
                            }}
                            aria-label={`Chat title for ${title}`}
                            className="h-8 min-w-0 flex-1 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-2 text-[13px] text-[color:var(--fs-ink)]"
                          />
                          <button type="submit" className="fs-btn fs-btn-primary" disabled={busyId === chat.chat_id}>
                            Save
                          </button>
                          <button type="button" className="fs-btn fs-btn-ghost" onClick={cancelRename}>
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <a
                          href={chatHref(chat.chat_id)}
                          className={open ? ROW_OPEN : ROW_IDLE}
                          aria-current={open ? 'page' : undefined}
                          title={title}
                        >
                          {working ? (
                            <>
                              <span
                                data-working="true"
                                className="inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-[color:var(--fs-accent)]"
                                aria-hidden="true"
                              />
                              <span className="sr-only">working</span>
                            </>
                          ) : null}
                          <span className="truncate">{title}</span>
                          {open ? <span className="sr-only">open chat</span> : null}
                        </a>
                      )}

                      {!renaming ? (
                        <details className="relative shrink-0 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
                          <summary
                            className="fs-icon-btn block cursor-pointer list-none [&::-webkit-details-marker]:hidden"
                            aria-label={`Actions for ${title}`}
                            title="Actions"
                          >
                            <MoreHorizontal size={16} aria-hidden="true" />
                          </summary>
                          <div
                            role="menu"
                            aria-label={`Actions for ${title}`}
                            className="absolute right-0 top-full z-20 mt-1 flex min-w-[150px] flex-col gap-0.5 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-1 shadow-lg"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              className={MENU_ITEM}
                              disabled={busyId === chat.chat_id}
                              onClick={() => startRename(chat)}
                            >
                              Rename
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className={MENU_ITEM}
                              disabled={busyId === chat.chat_id}
                              onClick={() => void hideChat(chat.chat_id)}
                            >
                              Hide
                            </button>
                            {runId !== undefined ? (
                              <a
                                role="menuitem"
                                className={MENU_ITEM}
                                href={campaignHref(runId)}
                                onClick={(event) => {
                                  if (on_open_campaign) {
                                    event.preventDefault();
                                    on_open_campaign(chat.chat_id, runId);
                                  }
                                }}
                              >
                                Open its campaign
                              </a>
                            ) : (
                              <button
                                type="button"
                                role="menuitem"
                                className={MENU_ITEM}
                                disabled
                                title="No campaign yet"
                              >
                                Open its campaign
                              </button>
                            )}
                          </div>
                        </details>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
