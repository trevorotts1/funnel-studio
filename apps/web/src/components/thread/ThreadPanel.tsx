'use client';

import * as React from 'react';
import { useEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import {
  agentParagraphsForTurn,
  eventsForTurns,
  lastEventId,
  formatAge,
  newRequestKey,
  splitUrls,
  stoppedCardsForEvents,
  toStoredCardEvents,
  type SlotRender,
  type ThreadEvent,
  type ThreadSlots,
  type ThreadTransport,
  type ThreadView,
  type Turn,
  type UndoRevisionView,
} from './view';
import { ThreadApprovals } from '../approvals/ThreadApprovals';
import { PUT_IN_BOX_EVENT, putInBox, screenBox } from '../../lib/box';
import { openAppHref } from '../frame/open-app';
import {
  confirmedAudienceEventIds,
  type ApprovalDecider,
  type ApprovalRecord,
  type ApprovalViewer,
  type MessageSender,
} from '../../lib/cards';

// F75 — the conversation, drawn once for both places: full width in the
// middle (S4) and as the docked column on S6 to S11. Every turn comes from the
// stored view; the header line handed to the agent is never part of that view
// and is never drawn here. Other pieces mount through the F75 slots.

const THREAD_CSS = `
.fs-thread { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; max-width: 100%; }
.fs-thread-full { width: 100%; max-width: var(--fs-conversation-max); margin: 0 auto; }
.fs-thread-docked { width: 100%; min-width: 0; }
.fs-thread-head { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; }
.fs-thread-title { margin: 0; font-size: var(--fs-text-title); }
.fs-thread-scroll { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; overflow-wrap: anywhere; }
.fs-thread-turn { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-thread-owner { align-items: flex-end; }
.fs-thread-bubble { background-color: var(--fs-accent-soft); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); padding: var(--fs-space-sm) var(--fs-space-md); max-width: 85%; overflow-wrap: anywhere; white-space: pre-wrap; }
.fs-thread-agent { background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); padding: var(--fs-space-md); display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-thread-answer p { margin: 0 0 var(--fs-space-sm); }
.fs-thread-answer ul, .fs-thread-answer ol { margin: 0 0 var(--fs-space-sm); padding-left: var(--fs-space-lg); }
.fs-thread-meta { display: flex; align-items: center; gap: var(--fs-space-sm); flex-wrap: wrap; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-thread-links { display: flex; gap: var(--fs-space-md); flex-wrap: wrap; font-size: var(--fs-text-label); }
.fs-thread-link-btn { color: var(--fs-accent); text-decoration: underline; }
.fs-thread-notice { border: 1px solid var(--fs-amber); background-color: var(--fs-amber-soft); color: var(--fs-ink); border-radius: var(--fs-radius-small); padding: var(--fs-space-sm); margin: 0; }
.fs-thread-stopped { border: 1px solid var(--fs-line); background-color: var(--fs-panel-raised); border-radius: var(--fs-radius-small); padding: var(--fs-space-sm); }
.fs-thread-stopped h4 { margin: 0 0 var(--fs-space-xs); font-size: var(--fs-text-label); color: var(--fs-ink-muted); text-transform: uppercase; letter-spacing: 0.06em; }
.fs-thread-stopped ul { margin: 0 0 var(--fs-space-sm); padding-left: var(--fs-space-lg); }
.fs-thread-queued { border: 1px dashed var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-xs) var(--fs-space-sm); color: var(--fs-ink-muted); }
.fs-thread-edit { display: flex; flex-direction: column; gap: var(--fs-space-xs); margin-top: var(--fs-space-xs); max-width: 100%; }
.fs-thread-edit textarea { width: 100%; min-height: 64px; background-color: var(--fs-panel-raised); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-xs); color: var(--fs-ink); }
.fs-thread-composer { display: flex; flex-direction: column; gap: var(--fs-space-xs); margin-top: auto; min-width: 0; }
.fs-thread-composer-missing { border: 1px dashed var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-sm); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-thread-url { text-decoration: underline; }
.fs-thread-undo-list { margin: var(--fs-space-xs) 0; padding-left: var(--fs-space-lg); }
.fs-thread-history { display: flex; flex-direction: column; gap: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-sm); background-color: var(--fs-panel-raised); }
.fs-thread-history a { display: block; padding: var(--fs-space-xs) 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fs-thread-chips { display: flex; gap: var(--fs-space-xs); flex-wrap: wrap; align-items: center; }
@media (max-width: 767px) {
  .fs-thread-bubble { max-width: 100%; }
  .fs-thread-head { row-gap: var(--fs-space-xs); }
}
`;

export type DisplayTurn = {
  key: string;
  turn: Turn;
  text: string;
  synthetic: boolean;
  // The stored turn whose events (steps, cards) belong to this answer: the
  // owner turn whose job ran, or the agent turn when no owner turn leads it.
  slot_turn_id: string;
  events: ThreadEvent[];
};

function renderSlot<T>(slot: SlotRender<T> | undefined, props: T): ReactNode {
  if (slot === undefined || slot === null) return null;
  if (typeof slot === 'function') return slot(props);
  return slot;
}

// Fold stored turns and stored answer events into what the screen draws. A
// stored agent turn wins over its paragraph events so a reload in the middle
// of an answer shows the whole answer once; before the final turn is stored,
// the paragraphs already stored are joined once, in order.
export function buildDisplayTurns(view: ThreadView): DisplayTurn[] {
  const turns = [...view.turns].sort((a, b) => a.seq - b.seq);
  const out: DisplayTurn[] = [];
  let lastOwnerId: string | null = null;
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn.role === 'agent') {
      const slotTurnId = lastOwnerId ?? turn.turn_id;
      out.push({
        key: turn.turn_id,
        turn,
        text: turn.text,
        synthetic: false,
        slot_turn_id: slotTurnId,
        events: eventsForTurns(view.events, [slotTurnId]),
      });
      continue;
    }
    lastOwnerId = turn.turn_id;
    out.push({
      key: turn.turn_id,
      turn,
      text: turn.text,
      synthetic: false,
      slot_turn_id: turn.turn_id,
      events: eventsForTurns(view.events, [turn.turn_id]),
    });
    const next = turns[index + 1];
    if (next && next.role === 'agent') continue;
    const paragraphs = agentParagraphsForTurn(view.events, [turn.turn_id]);
    const turnEvents = eventsForTurns(view.events, [turn.turn_id]);
    if (paragraphs.length === 0 && !turnEvents.some((event) => event.kind === 'card')) continue;
    const lastMessage = [...turnEvents].reverse().find((event) => event.kind === 'message');
    out.push({
      key: `answer_${turn.turn_id}`,
      turn: {
        ...turn,
        turn_id: turn.turn_id,
        role: 'agent',
        created_at: lastMessage?.created_at ?? turn.created_at,
      },
      text: paragraphs.join('\n\n'),
      synthetic: true,
      slot_turn_id: turn.turn_id,
      events: turnEvents,
    });
  }
  return out;
}

function StoppedSummary({ events }: { events: readonly ThreadEvent[] }) {
  const cards = stoppedCardsForEvents(events);
  if (cards.length === 0) return null;
  return (
    <>
      {cards.map(({ event_id, card }) => (
        <section key={event_id} className="fs-thread-stopped" aria-label="What the stop did">
          <h4>Stopped</h4>
          <ul>
            {card.stopped.length > 0 ? card.stopped.map((line, index) => <li key={index}>{line}</li>) : <li>None</li>}
          </ul>
          <h4>Finished</h4>
          <ul>
            {card.finished.length > 0 ? card.finished.map((line, index) => <li key={index}>{line}</li>) : <li>None</li>}
          </ul>
          <h4>Could not be stopped</h4>
          <ul>
            {card.could_not_stop.length > 0 ? card.could_not_stop.map((line, index) => <li key={index}>{line}</li>) : <li>None</li>}
          </ul>
        </section>
      ))}
    </>
  );
}

function OwnerWords({ text, pageRef, slots }: { text: string; pageRef: string | null; slots: ThreadSlots }) {
  const segments = splitUrls(text);
  return (
    <>
      {pageRef ? (
        <div className="fs-thread-chips">
          {renderSlot(slots.pageChip, { page_ref: pageRef }) ?? <span className="fs-tag">Page {pageRef}</span>}
        </div>
      ) : null}
      {segments.map((segment, index) =>
        segment.kind === 'link' ? (
          <a
            key={index}
            className="fs-chip fs-thread-url"
            href={segment.value}
            target="_blank"
            rel="noopener noreferrer"
          >
            {segment.value}
          </a>
        ) : (
          <React.Fragment key={index}>{segment.value}</React.Fragment>
        ),
      )}
    </>
  );
}

function UndoAfterControls({
  chatId,
  turnId,
  seq,
  transport,
  onNavigate,
}: {
  chatId: string;
  turnId: string;
  seq: number;
  transport?: ThreadTransport | null;
  onNavigate?: (path: string) => void;
}) {
  const [revisions, setRevisions] = useState<UndoRevisionView[] | null>(null);
  const [queuedCount, setQueuedCount] = useState<number | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function preview() {
    setMessage('');
    setQueuedCount(null);
    if (!transport) return;
    setBusy(true);
    try {
      const result = await transport.previewUndo(chatId, turnId);
      setRevisions(result.revisions);
      if (result.revisions.length === 0) setMessage('No page changes were made after this turn.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The revisions could not be read.');
      setRevisions(null);
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!transport) return;
    setBusy(true);
    try {
      const result = await transport.confirmUndo(chatId, turnId);
      setQueuedCount(result.queued.length);
      setRevisions(result.revisions);
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The undo could not be queued.');
    } finally {
      setBusy(false);
    }
  }

  async function newChat() {
    if (!transport) return;
    setBusy(true);
    try {
      const result = await transport.newChatFromHere(chatId, turnId);
      (onNavigate ?? openAppHref)(`/c/${result.chat.chat_id}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The new chat could not be started.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="fs-thread-links">
        <button type="button" className="fs-thread-link-btn" onClick={() => void newChat()} disabled={busy}>
          New chat from here
          <span className="sr-only"> (after turn {seq})</span>
        </button>
        <button
          type="button"
          className="fs-thread-link-btn"
          aria-expanded={revisions !== null}
          onClick={() => void preview()}
          disabled={busy}
        >
          Undo the work after this
          <span className="sr-only"> (after turn {seq})</span>
        </button>
      </div>
      {revisions !== null ? (
        <div className="fs-thread-stopped" role="group" aria-label="Revisions after this turn">
          {revisions.length > 0 ? (
            <>
              <ul className="fs-thread-undo-list">
                {revisions.map((revision) => (
                  <li key={`${revision.page}:${revision.revision}`}>
                    {revision.page} revision {revision.revision}: {revision.description}
                  </li>
                ))}
              </ul>
              {queuedCount === null ? (
                <button type="button" className="fs-btn" onClick={() => void confirm()} disabled={busy}>
                  Confirm undo
                </button>
              ) : (
                <p role="status">Queued {queuedCount} undo commands.</p>
              )}
            </>
          ) : (
            <p className="fs-muted">No page changes were made after this turn.</p>
          )}
        </div>
      ) : null}
      {message ? (
        <p role="status" className="fs-muted">
          {message}
        </p>
      ) : null}
    </>
  );
}

export type ThreadPanelProps = {
  view: ThreadView;
  variant?: 'full' | 'docked';
  slots?: ThreadSlots;
  pageRef?: string | null;
  nowMs?: number;
  transport?: ThreadTransport | null;
  onNavigate?: (path: string) => void;
  onEditSubmit?: (turn: Turn, text: string) => Promise<void> | void;
  onSent?: (chatId: string) => void;
  viewer?: ApprovalViewer | null;
  on_decide?: ApprovalDecider;
  on_send_message?: MessageSender;
  approvals?: readonly ApprovalRecord[];
  approval_viewer?: ApprovalViewer | null;
  on_decide_approval?: ApprovalDecider;
};

const noApprovalDecider: ApprovalDecider = async () => {
  throw new Error('No approval decision path is connected.');
};

export function ThreadPanel({
  view,
  variant = 'full',
  slots = {},
  pageRef = null,
  nowMs,
  transport = null,
  onNavigate,
  onEditSubmit,
  onSent,
  viewer = null,
  on_decide,
  on_send_message,
  approvals,
  approval_viewer,
  on_decide_approval,
}: ThreadPanelProps) {
  const [folded, setFolded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [markMessage, setMarkMessage] = useState('');
  const [stopMessage, setStopMessage] = useState('');

  const clock = nowMs ?? view.now_ms ?? Date.now();
  const chatId = view.chat?.chat_id ?? null;
  const openPageRef = pageRef ?? null;
  const displayTurns = buildDisplayTurns(view);
  // A stopped card already drawn inside its answer is not drawn a second time below.
  const turnsWithCards = new Set<string | null>(
    slots.cards ? displayTurns.filter((entry) => entry.turn.role === 'agent').map((entry) => entry.slot_turn_id) : [],
  );
  const lastOwner = [...view.turns].reverse().find((turn) => turn.role === 'owner') ?? null;
  const marksByTurn = new Map(view.marks.map((mark) => [mark.turn_id, mark.mark]));
  const sendMessage: MessageSender =
    on_send_message ??
    (async (message) => {
      if (!transport || !chatId) throw new Error('The message could not be sent.');
      await transport.send({
        chat_id: chatId,
        text: message.text,
        request_key: message.request_key,
        page_ref: openPageRef,
      });
    });

  async function submitEdit(turn: Turn) {
    const text = editText.trim().length > 0 ? editText : turn.text;
    if (onEditSubmit) {
      await onEditSubmit(turn, text);
    } else if (transport && chatId) {
      await transport.send({
        chat_id: chatId,
        text,
        request_key: newRequestKey(),
        page_ref: turn.page_ref,
        edited_from_id: turn.turn_id,
      });
    }
    setEditingTurnId(null);
    setEditText('');
  }

  async function copyAnswer(turn: Turn, text: string) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedTurnId(turn.turn_id);
    } catch {
      setCopiedTurnId(null);
    }
  }

  async function markAnswer(turn: Turn, mark: 'up' | 'down') {
    if (!transport || !chatId) return;
    try {
      await transport.mark(chatId, turn.turn_id, mark);
      setMarkMessage('');
    } catch (error) {
      setMarkMessage(error instanceof Error ? error.message : 'The mark could not be saved.');
    }
  }

  async function stopAgent() {
    if (!transport || !chatId) return;
    try {
      const result = await transport.stop(chatId);
      setStopMessage(result.stopped ? (result.already ? 'Stop was already asked once.' : 'Stop asked once.') : 'Nothing is running.');
    } catch (error) {
      setStopMessage(error instanceof Error ? error.message : 'Stop could not be asked.');
    }
  }

  async function tryAgain() {
    if (!transport || !chatId) return;
    try {
      const result = await transport.tryAgain(chatId);
      setStopMessage(result.queued ? 'The agent tries again. It starts within a minute.' : 'The agent is not waiting on the model any more.');
    } catch (error) {
      setStopMessage(error instanceof Error ? error.message : 'Try again could not be asked.');
    }
  }

  // Folded away, the box is not on the screen: words for it open the agent first.
  const hidesBox = variant === 'docked' && folded;
  useEffect(() => {
    if (!hidesBox) return;
    function open(event: Event) {
      if (event.defaultPrevented || screenBox()) return;
      flushSync(() => setFolded(false));
      putInBox((event as CustomEvent).detail);
      event.preventDefault();
    }
    window.addEventListener(PUT_IN_BOX_EVENT, open);
    return () => window.removeEventListener(PUT_IN_BOX_EVENT, open);
  }, [hidesBox]);

  if (hidesBox) {
    return (
      <div className="fs-thread fs-thread-docked" data-variant="docked">
        <style>{THREAD_CSS}</style>
        <div className="fs-thread-head">
          <button type="button" className="fs-btn" onClick={() => setFolded(false)}>
            Open the agent
          </button>
        </div>
      </div>
    );
  }

  const header =
    variant === 'docked' ? (
      <header className="fs-thread-head">
        <h2 className="fs-thread-title">Your agent</h2>
        <button
          type="button"
          className="fs-icon-btn"
          aria-label="This chat's history"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((open) => !open)}
        >
          <span aria-hidden="true">≡</span>
        </button>
        <button type="button" className="fs-icon-btn" aria-label="New chat" onClick={() => onNavigate ? onNavigate('/c/new') : undefined}>
          <span aria-hidden="true">+</span>
        </button>
        <button type="button" className="fs-icon-btn" aria-label="Fold away" onClick={() => setFolded(true)}>
          <span aria-hidden="true">›</span>
        </button>
        {historyOpen ? (
          <nav className="fs-thread-history" aria-label="Chat history">
            {view.chats.length === 0 ? (
              <span className="fs-muted">No chats yet.</span>
            ) : (
              view.chats.map((chat) => (
                <a key={chat.chat_id} href={`/c/${chat.chat_id}`} onClick={() => setHistoryOpen(false)}>
                  {chat.title}
                </a>
              ))
            )}
          </nav>
        ) : null}
      </header>
    ) : null;

  return (
    <section
      className={variant === 'docked' ? 'fs-thread fs-thread-docked' : 'fs-thread fs-thread-full'}
      data-variant={variant}
      data-chat-id={chatId ?? ''}
      aria-label={variant === 'docked' ? 'Your agent conversation' : 'Conversation'}
    >
      <style>{THREAD_CSS}</style>
      {header}
      <div className="fs-thread-scroll">
        <ThreadApprovals
          events={view.events}
          runIds={view.chat?.campaign_run_ids ?? []}
          approvals={approvals}
          viewer={approval_viewer}
          decide={on_decide_approval}
        />
        {displayTurns.length === 0 ? (
          <p className="fs-muted">Send a message to start the conversation.</p>
        ) : null}
        {displayTurns.map((entry) => {
          const turn = entry.turn;
          if (turn.role === 'owner') {
            const editing = editingTurnId === turn.turn_id;
            return (
              <article key={entry.key} className="fs-thread-turn fs-thread-owner" data-turn-id={turn.turn_id} data-role="owner">
                <div className="fs-thread-bubble">
                  <OwnerWords text={entry.text} pageRef={turn.page_ref} slots={slots} />
                </div>
                <div className="fs-thread-meta">
                  <span>{formatAge(turn.created_at, clock)}</span>
                  <button
                    type="button"
                    className="fs-icon-btn"
                    aria-label={`Edit message ${turn.seq}`}
                    aria-expanded={editing}
                    onClick={() => {
                      setEditingTurnId(editing ? null : turn.turn_id);
                      setEditText(turn.text);
                    }}
                  >
                    <span aria-hidden="true">✎</span>
                  </button>
                </div>
                {editing ? (
                  <form
                    className="fs-thread-edit"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void submitEdit(turn);
                    }}
                  >
                    <label className="fs-label" htmlFor={`fs-edit-${turn.turn_id}`}>
                      Edit message
                    </label>
                    <textarea
                      id={`fs-edit-${turn.turn_id}`}
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                    />
                    <div className="fs-thread-links">
                      <button type="submit" className="fs-btn fs-btn-primary">
                        Send edited message
                      </button>
                      <button
                        type="button"
                        className="fs-btn"
                        onClick={() => {
                          setEditingTurnId(null);
                          setEditText('');
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : null}
                {chatId ? (
                  <UndoAfterControls
                    chatId={chatId}
                    turnId={turn.turn_id}
                    seq={turn.seq}
                    transport={transport}
                    onNavigate={onNavigate}
                  />
                ) : null}
              </article>
            );
          }

          const mark = marksByTurn.get(turn.turn_id) ?? null;
          return (
            <article
              key={entry.key}
              className="fs-thread-turn"
              data-turn-id={turn.turn_id}
              data-role="agent"
              data-synthetic={entry.synthetic ? 'true' : 'false'}
            >
              <div className="fs-thread-agent">
                {entry.synthetic ? (
                  <p className="fs-tag">Working answer</p>
                ) : null}
                <div className="fs-thread-answer">
                  <ReactMarkdown>{entry.text}</ReactMarkdown>
                </div>
                {slots.steps ? renderSlot(slots.steps, { chat_id: chatId ?? '', origin_tag: `studio:${chatId ?? ''}`, turn_id: entry.slot_turn_id, newest_event_id: lastEventId(view.events) }) : null}
                {slots.cards
                  ? renderSlot(slots.cards, {
                      chat_id: chatId ?? '',
                      turn_id: entry.slot_turn_id,
                      open_page_ref: openPageRef,
                      events: toStoredCardEvents(entry.events),
                      viewer,
                      on_decide: on_decide ?? noApprovalDecider,
                      on_send_message: sendMessage,
                      confirmed_audience_event_ids: confirmedAudienceEventIds([...view.turns, ...view.queued]),
                    })
                  : null}
                <div className="fs-thread-meta">
                  <button
                    type="button"
                    className="fs-icon-btn"
                    aria-label="Copy answer"
                    onClick={() => void copyAnswer(turn, entry.text)}
                  >
                    <span aria-hidden="true">{copiedTurnId === turn.turn_id ? '✓' : '⧉'}</span>
                  </button>
                  <button
                    type="button"
                    className="fs-icon-btn"
                    aria-label="Thumbs up"
                    aria-pressed={mark === 'up'}
                    onClick={() => void markAnswer(turn, 'up')}
                  >
                    <span aria-hidden="true">↑</span>
                  </button>
                  <button
                    type="button"
                    className="fs-icon-btn"
                    aria-label="Thumbs down"
                    aria-pressed={mark === 'down'}
                    onClick={() => void markAnswer(turn, 'down')}
                  >
                    <span aria-hidden="true">↓</span>
                  </button>
                  <span>{formatAge(turn.created_at, clock)}</span>
                </div>
                {markMessage ? (
                  <p role="status" className="fs-muted">
                    {markMessage}
                  </p>
                ) : null}
              </div>
              {chatId ? (
                <UndoAfterControls
                  chatId={chatId}
                  turnId={turn.turn_id}
                  seq={turn.seq}
                  transport={transport}
                  onNavigate={onNavigate}
                />
              ) : null}
            </article>
          );
        })}
        {view.queued.length > 0 ? (
          <section aria-label="Queued messages">
            <h3 className="fs-label">Queued messages</h3>
            <ul className="fs-thread-undo-list">
              {view.queued.map((queued) => (
                <li key={queued.queued_id} className="fs-thread-queued">
                  {queued.text} ({formatAge(queued.created_at, clock)})
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <StoppedSummary events={view.events.filter((event) => !turnsWithCards.has(event.turn_id))} />
        {view.notice ? (
          <p className="fs-thread-notice" role="status">
            {view.notice}
          </p>
        ) : null}
        {view.build_notice ? (
          <p className="fs-thread-notice" role="status">
            {view.build_notice}
          </p>
        ) : null}
      </div>

      <div className="fs-thread-composer">
        {(view.working || view.build) && chatId ? (
          <div className="fs-thread-meta">
            <span>
              {view.working
                ? 'The agent is working. Messages you send are added to the queue.'
                : view.build_notice
                  ? 'You can go on writing.'
                  : 'A longer job is being worked on. You can go on writing.'}
            </span>
            {view.active_job?.waiting_on === 'model' ? (
              <button type="button" className="fs-btn" onClick={() => void tryAgain()}>
                Try again
              </button>
            ) : null}
            {(view.active_job && !view.active_job_stop_requested) || view.build === 'working' ? (
              <button type="button" className="fs-btn" onClick={() => void stopAgent()}>
                Stop
              </button>
            ) : view.active_job_stop_requested || view.build === 'stopping' ? (
              <span>Stop asked once.</span>
            ) : null}
          </div>
        ) : null}
        {stopMessage ? (
          <p role="status" className="fs-muted">
            {stopMessage}
          </p>
        ) : null}
        {chatId && slots.steps && view.working && lastOwner ? (
          renderSlot(slots.steps, {
            chat_id: chatId,
            origin_tag: `studio:${chatId}`,
            turn_id: lastOwner.turn_id,
            newest_event_id: lastEventId(view.events),
          })
        ) : null}
        {chatId && view.question_id && slots.questionCard ? (
          renderSlot(slots.questionCard, { chat_id: chatId, question_id: view.question_id })
        ) : null}
        {chatId && slots.changesBar ? (
          renderSlot(slots.changesBar, {
            chat_id: chatId,
            page_ref: openPageRef,
            refresh_key: `${view.working}:${view.turns.length}`,
          })
        ) : null}
        {slots.composer ? (
          renderSlot(slots.composer, {
            chat_id: chatId,
            page_ref: openPageRef,
            working_mode: view.working_mode,
            on_sent: onSent,
            campaign_run_id: view.chat?.campaign_run_ids[0] ?? null,
          })
        ) : (
          <div className="fs-thread-composer-missing" data-slot="composer">
            The message box comes from F74 when folded in.
          </div>
        )}
      </div>
    </section>
  );
}
