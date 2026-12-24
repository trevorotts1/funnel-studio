'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/auth/client';
import { LoadingCard } from '../ui/primitives';

// F111 — the "Today's limits" part that F91's Settings screen hosts through
// its slot (docs/CONTRACT.md section 5). It shows today's use against the
// company's caps and the plain line when a cap is reached (F111-A1).

export type TodayLimitRowView = {
  key: string;
  label: string;
  used: number;
  cap: number | null;
  at_cap: boolean;
  line: string | null;
};

export type TodayLimitsData = {
  day: string;
  rows: TodayLimitRowView[];
  plain_line: string | null;
  reset_line: string;
};

export type TodayLimitsProps = {
  data?: TodayLimitsData | null;
  load?: () => Promise<TodayLimitsData>;
  route?: string;
};

const LIMITS_ROUTE = '/health/today';

const LIMITS_CSS = `
.fs-limits { display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); min-width: 0; overflow-wrap: anywhere; }
.fs-limits-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-limits-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-limits-day { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-limits-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-limits-row { display: flex; align-items: baseline; gap: var(--fs-space-sm); flex-wrap: wrap; min-height: var(--fs-row); min-width: 0; font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-limits-label { font-weight: 600; }
.fs-limits-value { color: var(--fs-ink-muted); }
.fs-limits-reached { font-size: var(--fs-text-label); color: var(--fs-danger); }
.fs-limits-plain { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-limits-reset { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-limits-message { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); }
`;

function isTodayLimitsData(value: unknown): value is TodayLimitsData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.day === 'string' &&
    Array.isArray(record.rows) &&
    typeof record.reset_line === 'string' &&
    (record.plain_line === null || typeof record.plain_line === 'string')
  );
}

type LimitsState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: TodayLimitsData }
  | { kind: 'error' };

export function TodayLimits({ data = null, load, route = LIMITS_ROUTE }: TodayLimitsProps) {
  const [state, setState] = useState<LimitsState>(() =>
    data ? { kind: 'ready', data } : { kind: 'loading' },
  );

  useEffect(() => {
    if (data) {
      setState({ kind: 'ready', data });
      return;
    }
    let cancelled = false;
    setState({ kind: 'loading' });
    const run =
      load ??
      (async () => {
        const response = await apiFetch(route, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        });
        if (!response.ok) throw new Error("Today's limits could not be loaded.");
        const body: unknown = await response.json();
        if (!isTodayLimitsData(body)) throw new Error("Today's limits could not be loaded.");
        return body;
      });
    run()
      .then((next) => {
        if (!cancelled) setState({ kind: 'ready', data: next });
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [data, load, route]);

  return (
    <section className="fs-limits" id="fs-slot-today-limits" data-slot="today-limits" aria-label="Today's limits">
      <style>{LIMITS_CSS}</style>
      <header className="fs-limits-head">
        <h2 className="fs-limits-title">Today's limits</h2>
        {state.kind === 'ready' ? <span className="fs-limits-day">{state.data.day}</span> : null}
      </header>
      {state.kind === 'loading' ? <LoadingCard label="Loading today's limits" lines={3} /> : null}
      {state.kind === 'error' ? (
        <p className="fs-limits-message" role="status">
          Today's limits could not be loaded.
        </p>
      ) : null}
      {state.kind === 'ready' ? (
        <>
          <ul className="fs-limits-rows">
            {state.data.rows.map((row) => (
              <li
                key={row.key}
                className="fs-limits-row"
                data-limit={row.key}
                data-at-cap={row.at_cap ? 'true' : 'false'}
              >
                <span className="fs-limits-label">{row.label}</span>
                <span className="fs-limits-value">
                  {row.used} of {row.cap === null ? 'no limit' : row.cap}
                </span>
                {row.at_cap ? <span className="fs-limits-reached">limit reached</span> : null}
              </li>
            ))}
          </ul>
          {state.data.plain_line ? (
            <p className="fs-limits-plain" role="status">
              {state.data.plain_line}
            </p>
          ) : null}
          <p className="fs-limits-reset">{state.data.reset_line}</p>
        </>
      ) : null}
    </section>
  );
}

export default TodayLimits;
