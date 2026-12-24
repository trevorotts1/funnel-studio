'use client';

// F109 — "Who looked" (Design 2, F109-A3).
//
// The part F91's Settings screen hosts through the who-looked slot (no props).
// It lists every support window on the signed-in owner's company: who looked,
// why, when the window opened and ended, and which screens were looked at. The
// server route reads the company from the session and returns only that
// company's windows.

import * as React from 'react';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/auth/client';
import { Card, EmptyState, LoadingCard } from '../ui/primitives';

export const WHO_LOOKED_PATH = '/admin/who-looked';

export type WhoLookedEntry = {
  window_id: string;
  who: string;
  why: string;
  started_at: string;
  expires_at: string;
  status: 'open' | 'ended';
  screens: string[];
};

export type WhoLookedProps = {
  // Stand-in rows for rendering without a network call; when omitted the part
  // loads the signed-in owner's rows from the route.
  windows?: WhoLookedEntry[];
  load?: () => Promise<WhoLookedEntry[]>;
  now_ms?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEntry(raw: unknown): WhoLookedEntry | null {
  if (!isRecord(raw)) return null;
  const { window_id, who, why, started_at, expires_at, status, screens } = raw;
  if (typeof window_id !== 'string' || typeof who !== 'string' || typeof why !== 'string') return null;
  if (typeof started_at !== 'string' || typeof expires_at !== 'string') return null;
  if (status !== 'open' && status !== 'ended') return null;
  if (!Array.isArray(screens) || !screens.every((item) => typeof item === 'string')) return null;
  return { window_id, who, why, started_at, expires_at, status, screens: [...screens] };
}

export function parseWhoLookedAnswer(raw: unknown): WhoLookedEntry[] {
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.windows)) {
    throw new Error('Who looked could not be read.');
  }
  const entries: WhoLookedEntry[] = [];
  for (const item of raw.windows) {
    const entry = parseEntry(item);
    if (!entry) throw new Error('Who looked could not be read.');
    entries.push(entry);
  }
  return entries;
}

export async function fetchWhoLooked(): Promise<WhoLookedEntry[]> {
  const response = await apiFetch(WHO_LOOKED_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message =
      isRecord(data) && typeof data.message === 'string' ? data.message : 'Who looked could not be loaded.';
    throw new Error(message);
  }
  return parseWhoLookedAnswer(data);
}

function statusFor(entry: WhoLookedEntry, nowMs?: number): 'open' | 'ended' {
  if (nowMs === undefined) return entry.status;
  const end = Date.parse(entry.expires_at);
  const start = Date.parse(entry.started_at);
  return Number.isFinite(end) && Number.isFinite(start) && nowMs >= start && nowMs < end ? 'open' : 'ended';
}

export function WhoLooked({ windows, load, now_ms }: WhoLookedProps) {
  const [items, setItems] = useState<WhoLookedEntry[] | null>(windows ?? null);
  const [loading, setLoading] = useState(windows === undefined);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (windows !== undefined) return;
    let cancelled = false;
    const read = load ?? fetchWhoLooked;
    read()
      .then((rows) => {
        if (cancelled) return;
        setItems(rows);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setItems([]);
        setLoading(false);
        setLoadError(error instanceof Error && error.message ? error.message : 'Who looked could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = items ?? [];

  return (
    <section className="flex flex-col gap-2" aria-labelledby="fs-who-looked-title" data-who-looked="true">
      <header className="flex flex-col gap-0.5">
        <h2
          id="fs-who-looked-title"
          className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]"
        >
          Who looked
        </h2>
        <p className="fs-muted m-0 text-[11px]">
          BlackCEO support can look at your company only in a window with a reason, for 60 minutes, read only.
        </p>
      </header>

      {loading ? (
        <LoadingCard label="Loading who looked" lines={3} />
      ) : loadError ? (
        <p role="alert" className="m-0 text-[13px] text-[color:var(--fs-danger)]">
          {loadError}
        </p>
      ) : rows.length === 0 ? (
        <EmptyState
          title="No one from BlackCEO has looked at your company."
          description="When a support window opens, it shows here with who, why and when."
        />
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {rows.map((entry) => {
            const status = statusFor(entry, now_ms);
            return (
              <li key={entry.window_id} data-window-id={entry.window_id} data-status={status}>
                <Card className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <strong className="text-[13px] text-[color:var(--fs-ink)]">Support account {entry.who}</strong>
                    <span
                      className={
                        status === 'open'
                          ? 'fs-tag fs-tag-accent'
                          : 'fs-tag'
                      }
                    >
                      {status === 'open' ? 'Open now' : 'Ended'}
                    </span>
                  </div>
                  <p className="m-0 text-[13px] text-[color:var(--fs-ink)]">
                    <span className="fs-muted">Why: </span>
                    {entry.why}
                  </p>
                  <p className="fs-muted m-0 text-[11px]">
                    {entry.started_at} to {entry.expires_at} (UTC)
                  </p>
                  <p className="fs-muted m-0 text-[11px]">
                    Screens:{' '}
                    {entry.screens.length === 0 ? 'no screens opened yet.' : entry.screens.join(', ')}
                  </p>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default WhoLooked;
