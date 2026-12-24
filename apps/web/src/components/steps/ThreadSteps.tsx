'use client';

import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  DONE_OUTSIDE_LINE,
  STATE_WORDS,
  STEPS_POLL_MS,
  createStepsPoller,
  mergeEvents,
  summarizeSteps,
  type ChatEvent,
  type EventsAnswer,
  type EventsQuery,
  type PollTimers,
  type StepEvent,
  type StepsPoller,
} from '../../lib/steps';
import { timeWords } from '../../lib/cards';

// S5 — the working steps part. F75's conversation hosts it through the
// thread-steps slot:
//   <ThreadSteps chat_id={chatId} origin_tag={originTag} turn_id={turnId} />
//
// While a step is running the part asks /api/events again every few seconds
// with the last event point (after) and stops when no step is running; a new
// turn (the owner sends a message) or a new event in the chat starts it again. It never invents a step:
// every line is a stored step event, and a step event with no origin is shown
// under the plain line "Done outside this chat".

export type ThreadStepsProps = {
  chat_id: string;
  origin_tag: string;
  turn_id: string;
  // The last event the open chat has: when it changes, the steps are asked for again.
  newest_event_id?: string | null;
  // Stand-in events for rendering without a network call; when given, no
  // request is made.
  events?: readonly ChatEvent[];
  // The stored point to resume after; default asks from the start.
  initial_after?: string | null;
  poll_ms?: number;
  fetcher?: (query: EventsQuery) => Promise<EventsAnswer>;
  timers?: PollTimers;
};

const STEPS_CSS = `
.fs-steps { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-steps-headline { margin: 0; font-weight: 600; color: var(--fs-ink); }
.fs-steps-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-steps-item { min-width: 0; }
.fs-steps-item > summary { cursor: pointer; overflow-wrap: anywhere; min-width: 0; }
.fs-steps-state { font-size: var(--fs-text-label); color: var(--fs-ink-muted); flex: none; }
.fs-steps-detail { margin: var(--fs-space-xs) 0 0; display: grid; grid-template-columns: auto 1fr; gap: 2px var(--fs-space-sm); font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-steps-detail dt { margin: 0; }
.fs-steps-detail dd { margin: 0; overflow-wrap: anywhere; }
.fs-steps-current { display: flex; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-steps-mark { display: inline-block; width: 8px; height: 8px; flex: none; border-radius: var(--fs-radius-pill); background-color: var(--fs-accent); animation: fs-steps-pulse 1s ease-in-out infinite; }
@keyframes fs-steps-pulse { 0%, 100% { opacity: 0.35; transform: scale(0.85); } 50% { opacity: 1; transform: scale(1); } }
.fs-steps-failed { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-steps-outside { margin: 0; padding: 0; border: 0; }
.fs-steps-outside-line { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-steps-outside-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-steps-done > summary { cursor: pointer; font-weight: 600; color: var(--fs-ink); }
@media (prefers-reduced-motion: reduce) { .fs-steps-mark { animation: none; } }
`;

function StepDetail({ step }: { step: StepEvent }) {
  return (
    <li className="fs-steps-item" data-step-event-id={step.event_id} data-step-state={step.state}>
      <details>
        <summary>
          <span className="fs-steps-state">{STATE_WORDS[step.state]}</span> <span>{step.line}</span>
        </summary>
        <dl className="fs-steps-detail">
          <dt>State</dt>
          <dd>{STATE_WORDS[step.state]}</dd>
          <dt>Step</dt>
          <dd>{step.step}</dd>
          <dt>Time</dt>
          <dd>{timeWords(step.occurred_at)}</dd>
          {step.command_id ? (
            <>
              <dt>Command</dt>
              <dd>{step.command_id}</dd>
            </>
          ) : null}
          {step.result_ref ? (
            <>
              <dt>Result</dt>
              <dd>{step.result_ref}</dd>
            </>
          ) : null}
        </dl>
      </details>
    </li>
  );
}

export function ThreadSteps({
  chat_id,
  origin_tag,
  turn_id,
  newest_event_id = null,
  events,
  initial_after,
  poll_ms,
  fetcher,
  timers,
}: ThreadStepsProps) {
  const standIn = events !== undefined;
  const [items, setItems] = useState<ChatEvent[]>(() => (events ? [...events] : []));
  const [loading, setLoading] = useState(events === undefined);
  const [error, setError] = useState('');
  const cursorRef = useRef<string | null>(initial_after ?? null);
  const itemsRef = useRef<ChatEvent[]>(events ? [...events] : []);
  const pollerRef = useRef<StepsPoller | null>(null);
  const newestRef = useRef(newest_event_id);

  useEffect(() => {
    if (standIn) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setItems([]);
    itemsRef.current = [];
    const startAfter = initial_after !== undefined ? initial_after : cursorRef.current;
    cursorRef.current = startAfter;
    const poller = createStepsPoller({
      chat_id,
      after: startAfter,
      poll_ms: poll_ms ?? STEPS_POLL_MS,
      fetchEvents: fetcher,
      timers,
      onAnswer(answer) {
        if (cancelled) return;
        if (typeof answer.next_after === 'string') cursorRef.current = answer.next_after;
        else if (answer.events.length > 0) cursorRef.current = answer.events[answer.events.length - 1].event_id;
        const next = mergeEvents(itemsRef.current, answer.events);
        itemsRef.current = next;
        setItems(next);
        setError('');
        setLoading(false);
      },
      onError() {
        if (cancelled) return;
        setLoading(false);
        setError('The steps could not be loaded right now.');
      },
    });
    pollerRef.current = poller;
    void poller.start(startAfter);
    return () => {
      cancelled = true;
      poller.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [standIn, chat_id, origin_tag, turn_id, initial_after, poll_ms, fetcher, timers]);

  useEffect(() => {
    if (newestRef.current === newest_event_id) return;
    newestRef.current = newest_event_id;
    void pollerRef.current?.restart();
  }, [newest_event_id]);

  const sourceEvents = events ?? items;
  const summary = summarizeSteps(sourceEvents, origin_tag, turn_id);

  if (loading && sourceEvents.length === 0) {
    return (
      <div className="fs-steps" data-component="steps" data-steps-loading="true" role="status">
        <style>{STEPS_CSS}</style>
        <span className="sr-only">Loading steps</span>
      </div>
    );
  }

  if (error && sourceEvents.length === 0) {
    return (
      <div className="fs-steps" data-component="steps">
        <style>{STEPS_CSS}</style>
        <p className="fs-steps-failed" role="alert">
          {error}
        </p>
      </div>
    );
  }

  if (summary.count === 0 && summary.outside.length === 0) {
    return <div className="fs-steps" data-component="steps" data-empty="true" />;
  }

  const finished = summary.current
    ? summary.mine.filter((step) => step.event_id !== summary.current?.event_id)
    : summary.mine;

  return (
    <div
      className="fs-steps"
      data-component="steps"
      data-step-count={summary.count}
      data-working={summary.working ? 'true' : 'false'}
    >
      <style>{STEPS_CSS}</style>

      {summary.working ? (
        <div className="fs-steps-working" role="status" aria-live="polite">
          <p className="fs-steps-headline">{summary.headline}</p>
          {finished.length > 0 ? (
            <ol className="fs-steps-list" aria-label="Finished steps">
              {finished.map((step) => (
                <StepDetail key={step.event_id} step={step} />
              ))}
            </ol>
          ) : null}
          {summary.current ? (
            <div
              className="fs-steps-current"
              aria-current="step"
              data-step-event-id={summary.current.event_id}
              data-step-state={summary.current.state}
            >
              <span className="fs-steps-mark" aria-hidden="true" data-motion="animated" />
              <span className="fs-steps-state">{STATE_WORDS[summary.current.state]}</span>
              <span>{summary.current.line}</span>
              <span className="sr-only">current step</span>
            </div>
          ) : null}
        </div>
      ) : summary.count > 0 ? (
        <details className="fs-steps-done" open={summary.failed.length > 0}>
          <summary className="fs-steps-headline">{summary.finishedLine ?? summary.headline}</summary>
          <ol className="fs-steps-list" aria-label="Steps">
            {summary.mine.map((step) => (
              <StepDetail key={step.event_id} step={step} />
            ))}
          </ol>
        </details>
      ) : null}

      {summary.failed.length > 0 ? (
        <div className="fs-steps-failed" role="alert">
          {summary.failed.map((step) => (
            <p key={step.event_id} className="fs-steps-failed">
              {STATE_WORDS.failed}: {step.line}
            </p>
          ))}
        </div>
      ) : null}

      {summary.outside.length > 0 ? (
        <section className="fs-steps-outside" data-outside-chat="true" aria-label={DONE_OUTSIDE_LINE}>
          <p className="fs-steps-outside-line">{DONE_OUTSIDE_LINE}</p>
          <ul className="fs-steps-outside-list">
            {summary.outside.map((step) => (
              <li
                key={step.event_id}
                data-step-event-id={step.event_id}
                data-step-state={step.state}
                data-outside-chat="true"
              >
                <span className="sr-only">Done outside this chat: </span>
                <span className="fs-steps-state">{STATE_WORDS[step.state]}</span> <span>{step.line}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

export default ThreadSteps;
