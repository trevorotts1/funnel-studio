'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { originTagForChat } from '../../lib/contract';
import {
  OUTSIDE_CHAT_LINE,
  STEP_POLL_MS,
  STEP_STATE_LABELS,
  StepFeed,
  buildStepsSummary,
  createStepsTransport,
  selectStepsForChat,
  type EventView,
  type StepFeedState,
  type StepsSummary,
  type StepsTransport,
} from '../../lib/steps';

// F76 — the working steps of one turn (S5, slot `thread-steps`).
//
// While a step runs: "Working, step 6" with the finished step names under it,
// each openable to its detail, and our own small animated mark beside the
// current step. When done: one line "Done in 24 steps" that opens to the same
// list. A failed step says so in words with its reason. State is never shown
// by colour or motion alone: every row carries its state in words, and the
// mark stops for people who ask for reduced motion.

export const STEPS_CSS = `
.fs-steps-root { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-steps { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-steps-headline { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-steps-done { border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); padding: var(--fs-space-xs) var(--fs-space-sm); min-width: 0; }
.fs-steps-done > summary { cursor: pointer; min-width: 0; }
.fs-steps-body { display: flex; flex-direction: column; gap: var(--fs-space-xs); margin-top: var(--fs-space-xs); min-width: 0; }
.fs-steps-list, .fs-steps-outside-list, .fs-steps-failures { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-step-summary { display: flex; align-items: baseline; gap: var(--fs-space-xs); cursor: pointer; min-width: 0; }
.fs-step-state { flex: none; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-step-line { min-width: 0; overflow-wrap: anywhere; }
.fs-step-detail { margin: var(--fs-space-xs) 0 0 var(--fs-space-md); padding-left: var(--fs-space-sm); border-left: 1px solid var(--fs-line); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-step-detail p { margin: 0; }
.fs-step-mark { flex: none; display: inline-block; width: 8px; height: 8px; border-radius: var(--fs-radius-pill); background-color: var(--fs-accent); animation: fs-step-pulse 900ms ease-in-out infinite; }
@keyframes fs-step-pulse { 0%, 100% { transform: scale(0.6); opacity: 0.45; } 50% { transform: scale(1); opacity: 1; } }
.fs-steps-failures { border: 1px solid var(--fs-amber); background-color: var(--fs-amber-soft); border-radius: var(--fs-radius-small); padding: var(--fs-space-xs) var(--fs-space-sm); }
.fs-steps-outside { display: flex; flex-direction: column; gap: var(--fs-space-xs); border: 1px dashed var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-xs) var(--fs-space-sm); min-width: 0; }
.fs-steps-outside-line { margin: 0; color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-steps-error { margin: 0; color: var(--fs-danger); font-size: var(--fs-text-label); }
.fs-steps-loading { margin: 0; color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
@media (prefers-reduced-motion: reduce) {
  .fs-step-mark { animation: none; transform: none; opacity: 1; }
}
`;

export type StepsPanelProps = {
  chat_id: string;
  origin_tag: string;
  turn_id: string;
  events?: readonly EventView[];
  transport?: StepsTransport | null;
  poll_ms?: number;
};

function stateLabel(event: EventView): string {
  return STEP_STATE_LABELS[event.state ?? 'done'] ?? STEP_STATE_LABELS.done;
}

function StepDetail({ event }: { event: EventView }) {
  return (
    <div className="fs-step-detail">
      <p>Step: {event.step}</p>
      <p>State: {stateLabel(event)}</p>
      <p>Time: {event.created_at}</p>
      {event.state === 'failed' ? <p>Reason: {event.line}</p> : null}
    </div>
  );
}

function StepRow({ event, current }: { event: EventView; current: boolean }) {
  return (
    <li
      className="fs-step-row"
      data-step-state={event.state ?? 'done'}
      data-current={current ? 'true' : 'false'}
    >
      <details className="fs-step-details">
        <summary className="fs-step-summary">
          {current ? <span className="fs-step-mark" aria-hidden="true" /> : null}
          <span className="fs-step-state">{stateLabel(event)}</span>
          <span className="fs-step-line">{event.line}</span>
        </summary>
        <StepDetail event={event} />
      </details>
    </li>
  );
}

export function StepsList({ summary }: { summary: StepsSummary }) {
  if (summary.count === 0 && summary.outside.length === 0) return null;

  const rows =
    summary.count > 0 ? (
      <ol className="fs-steps-list">
        {summary.steps.map((step) => (
          <StepRow
            key={step.event_id}
            event={step}
            current={summary.current?.event_id === step.event_id}
          />
        ))}
      </ol>
    ) : null;

  const failures =
    summary.failed.length > 0 ? (
      <ul className="fs-steps-failures" aria-label="Failed steps">
        {summary.failed.map((step) => (
          <li key={step.event_id}>Failed: {step.line}</li>
        ))}
      </ul>
    ) : null;

  const outside =
    summary.outside.length > 0 ? (
      <section className="fs-steps-outside" aria-label={OUTSIDE_CHAT_LINE}>
        <p className="fs-steps-outside-line">{OUTSIDE_CHAT_LINE}</p>
        <ul className="fs-steps-outside-list">
          {summary.outside.map((step) => (
            <li
              key={step.event_id}
              className="fs-step-row"
              data-step-state={step.state ?? 'done'}
              data-outside="true"
            >
              <details className="fs-step-details">
                <summary className="fs-step-summary">
                  <span className="fs-step-state">{stateLabel(step)}</span>
                  <span className="fs-step-line">{step.line}</span>
                </summary>
                <StepDetail event={step} />
              </details>
            </li>
          ))}
        </ul>
      </section>
    ) : null;

  if (summary.status === 'done' || summary.status === 'failed') {
    return (
      <section className="fs-steps" data-status={summary.status} aria-label="Steps of this turn">
        {failures}
        <details className="fs-steps-done" data-status={summary.status}>
          <summary className="fs-steps-headline">{summary.finished_line ?? summary.headline}</summary>
          <div className="fs-steps-body">
            {rows}
            {outside}
          </div>
        </details>
      </section>
    );
  }

  return (
    <section className="fs-steps" data-status={summary.status} aria-label="Steps of this turn">
      {summary.headline ? (
        <p className="fs-steps-headline" role="status">
          {summary.headline}
        </p>
      ) : null}
      {failures}
      {rows}
      {outside}
    </section>
  );
}

function originFor(chatId: string): string | null {
  try {
    return originTagForChat(chatId);
  } catch {
    return null;
  }
}

export function StepsPanel({ chat_id, origin_tag, turn_id, events, transport, poll_ms }: StepsPanelProps) {
  const expectedOrigin = originFor(chat_id);
  const preloaded = events !== undefined;
  const [state, setState] = useState<StepFeedState>(() => ({
    turn_id,
    events: events ? [...events] : [],
    asking: !preloaded,
    running: false,
    error: null,
  }));

  // A new turn id means the owner sent a message: the old feed stops and a
  // fresh one starts asking again from the first event.
  useEffect(() => {
    if (preloaded || expectedOrigin === null) return;
    setState({ turn_id, events: [], asking: true, running: false, error: null });
    const chosen = transport === undefined ? createStepsTransport() : transport;
    if (!chosen) {
      setState({ turn_id, events: [], asking: false, running: false, error: null });
      return;
    }
    const feed = new StepFeed({
      chatId: chat_id,
      turnId: turn_id,
      transport: chosen,
      pollMs: poll_ms ?? STEP_POLL_MS,
      onState: setState,
    });
    feed.start();
    return () => feed.stop();
  }, [chat_id, turn_id, preloaded, expectedOrigin, transport, poll_ms]);

  const source = preloaded ? (events ?? []) : state.events;
  const selected =
    expectedOrigin !== null && origin_tag === expectedOrigin
      ? selectStepsForChat(source, expectedOrigin, turn_id)
      : [];
  const summary = buildStepsSummary(selected);
  const waitingForFirst = !preloaded && state.asking && summary.count === 0 && summary.outside.length === 0;

  return (
    <div className="fs-steps-root">
      <style>{STEPS_CSS}</style>
      {waitingForFirst ? (
        <p className="fs-steps-loading" role="status">
          Reading the steps…
        </p>
      ) : null}
      {state.error ? (
        <p className="fs-steps-error" role="alert">
          {state.error}
        </p>
      ) : null}
      <StepsList summary={summary} />
    </div>
  );
}
