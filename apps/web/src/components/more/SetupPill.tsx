'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { putInBox } from '../../lib/box';
import {
  SETUP_STEP_COUNT,
  fetchSetupAndPrefs,
  putSetupStepInBox,
  type SetupProgress,
  type SetupStepView,
} from '../../lib/setup';
import { Button, Tag, Window } from '../ui/primitives';
import { MORE_CSS } from './styles';

// S1 — the setup pill ("Setup 3 of 8") and the checklist behind it. F65's frame
// mounts it through the `setup-pill` slot. The count is the number of the eight
// steps that are true from stored records; each open step has one button that
// opens the place that completes it or puts a ready sentence in the host's box
// (F74/F75), sending nothing by itself. At eight of eight the pill is gone.

export type SetupPillProps = {
  progress?: SetupProgress;
  on_use_sentence?: (sentence: string) => void;
  load_progress?: () => Promise<SetupProgress | null>;
};

export function SetupPill({ progress, on_use_sentence = putInBox, load_progress }: SetupPillProps) {
  const [loaded, setLoaded] = useState<SetupProgress | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>(progress ? 'ready' : 'loading');
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (progress) return;
    let cancelled = false;
    const loader = load_progress ?? (() => fetchSetupAndPrefs().then((answer) => answer.setup));
    loader()
      .then((result) => {
        if (cancelled) return;
        if (result) {
          setLoaded(result);
          setState('ready');
        } else {
          setState('error');
        }
      })
      .catch(() => {
        if (!cancelled) setState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [progress, load_progress]);

  const shown = progress ?? loaded;
  const complete =
    state === 'ready' && shown !== null && (shown.complete || shown.done_count >= SETUP_STEP_COUNT);
  if (complete) return null;

  if (state === 'loading' || (state === 'ready' && !shown)) {
    return (
      <span className="fs-pill fs-setup-pill" aria-busy="true" aria-label="Loading setup progress">
        Setup … of {SETUP_STEP_COUNT}
      </span>
    );
  }
  if (state === 'error' || !shown) {
    return (
      <span
        className="fs-pill fs-setup-pill"
        role="status"
        title="Setup progress is not available right now."
      >
        Setup — of {SETUP_STEP_COUNT}
      </span>
    );
  }

  const done = Math.max(0, Math.min(SETUP_STEP_COUNT, shown.done_count));
  const label = `Setup ${done} of ${SETUP_STEP_COUNT}`;

  function act(step: SetupStepView) {
    const outcome = putSetupStepInBox(step, on_use_sentence);
    setNotice(
      outcome.delivered
        ? 'Put in the box. Nothing is sent until you press send.'
        : 'The box is not connected on this screen.',
    );
  }

  return (
    <>
      <style>{MORE_CSS}</style>
      <button
        type="button"
        className="fs-pill fs-setup-pill"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true);
          setNotice('');
        }}
      >
        <span className="fs-pill-compact" aria-hidden="true">
          {done}/{SETUP_STEP_COUNT}
        </span>
        <span className="fs-pill-text" aria-hidden="true">
          {label}
        </span>
      </button>
      <Window title={label} open={open} onClose={() => setOpen(false)}>
        <p className="fs-setup-summary">
          {done} of {SETUP_STEP_COUNT} steps done. Each step is counted from this company&apos;s stored records.
        </p>
        <ol className="fs-setup-steps">
          {shown.steps.map((step) => (
            <li
              key={step.id}
              className="fs-setup-step"
              data-step-id={step.id}
              data-done={step.done ? 'true' : 'false'}
            >
              <div className="fs-setup-step-head">
                <h3 className="fs-setup-step-title">
                  <span className="fs-setup-step-number">{step.number}. </span>
                  {step.title}
                </h3>
                <Tag>{step.done ? 'Done' : 'To do'}</Tag>
              </div>
              {!step.done && step.action ? (
                step.action.kind === 'link' ? (
                  <div className="fs-more-actions">
                    <a className="fs-btn" href={step.action.href}>
                      {step.action.label}
                    </a>
                  </div>
                ) : (
                  <div className="fs-more-actions">
                    <Button type="button" onClick={() => act(step)}>
                      {step.action.label}
                    </Button>
                  </div>
                )
              ) : null}
            </li>
          ))}
        </ol>
        {notice ? (
          <p role="status" className="fs-more-notice">
            {notice}
          </p>
        ) : null}
      </Window>
    </>
  );
}
