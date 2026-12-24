'use client';

import * as React from 'react';
import { useState } from 'react';
import {
  AUDIENCE_CHOICE_WORDS,
  buildAudienceConfirmation,
  sendAudienceConfirmation,
  type AudienceCardPayload,
  type AudienceChoice,
  type AudienceDecisions,
  type MessageSender,
} from '../../lib/cards';

// S4 — the audience table (F61): every row is kept, changed or dropped, and
// nothing is planned or built from the set until the owner confirms it. The
// confirmation is one stored owner message with a stable request key.

export type AudienceBodyProps = {
  event_id: string;
  payload: AudienceCardPayload;
  on_send_message?: MessageSender;
  confirmed?: boolean;
};

const CHOICES: AudienceChoice[] = ['keep', 'change', 'drop'];

export function AudienceBody({ event_id, payload, on_send_message, confirmed = false }: AudienceBodyProps) {
  const initial: AudienceDecisions = {};
  for (const row of payload.rows) initial[row.row_key] = { choice: null, replacement: '' };
  const [decisions, setDecisions] = useState<AudienceDecisions>(initial);
  const [sentHere, setSentHere] = useState(false);
  const sent = sentHere || confirmed || payload.confirmed === true;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const confirmation = buildAudienceConfirmation({ event_id }, payload, decisions);

  function choose(rowKey: string, choice: AudienceChoice) {
    setDecisions((current) => {
      const previous = current[rowKey] ?? { choice: null, replacement: '' };
      return {
        ...current,
        [rowKey]: {
          choice: previous.choice === choice ? null : choice,
          replacement: previous.replacement,
        },
      };
    });
  }

  function setReplacement(rowKey: string, replacement: string) {
    setDecisions((current) => ({
      ...current,
      [rowKey]: { choice: current[rowKey]?.choice ?? 'change', replacement },
    }));
  }

  async function confirmSet() {
    if (!confirmation || busy || sent) return;
    if (!on_send_message) {
      setError('No message path is connected.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await sendAudienceConfirmation({ event_id }, payload, decisions, on_send_message);
      if (result.sent) setSentHere(true);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : 'The set could not be confirmed.');
    } finally {
      setBusy(false);
    }
  }

  if (payload.rows.length === 0) {
    return (
      <p className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">No audiences in this set.</p>
    );
  }

  return (
    <div className="flex flex-col gap-2" data-audience-table="true" data-audience-event={event_id}>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {payload.rows.map((row) => {
          const decision = decisions[row.row_key] ?? { choice: null, replacement: '' };
          return (
            <li
              key={row.row_key}
              className="flex flex-col gap-1 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2"
              data-audience-row={row.row_key}
            >
              <span className="text-[13px] font-semibold text-[color:var(--fs-ink)]">{row.audience_name}</span>
              {row.reason ? <span className="text-[13px] text-[color:var(--fs-ink-muted)]">{row.reason}</span> : null}
              <div className="flex flex-wrap gap-1" role="group" aria-label={`Answer for ${row.audience_name}`}>
                {CHOICES.map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    className={decision.choice === choice ? 'fs-btn fs-btn-primary' : 'fs-btn'}
                    aria-pressed={decision.choice === choice}
                    disabled={sent || busy}
                    onClick={() => choose(row.row_key, choice)}
                  >
                    {AUDIENCE_CHOICE_WORDS[choice]}
                  </button>
                ))}
              </div>
              {decision.choice === 'change' ? (
                <input
                  type="text"
                  value={decision.replacement}
                  disabled={sent || busy}
                  maxLength={200}
                  onChange={(event) => setReplacement(row.row_key, event.target.value)}
                  aria-label={`Replacement name for ${row.audience_name}`}
                  placeholder="Replacement audience name"
                  className="h-8 w-full rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel)] px-2 text-[13px] text-[color:var(--fs-ink)] placeholder:text-[color:var(--fs-ink-muted)]"
                />
              ) : null}
            </li>
          );
        })}
      </ul>

      {sent ? (
        <p role="status" className="m-0 text-[13px] text-[color:var(--fs-ink)]" data-audience-confirmed="true">
          Set confirmed. The agent plans from your confirmed set.
        </p>
      ) : (
        <button
          type="button"
          className="fs-btn fs-btn-primary"
          data-audience-confirm="true"
          disabled={!confirmation || busy}
          onClick={() => void confirmSet()}
        >
          Confirm the set
        </button>
      )}

      {error ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
