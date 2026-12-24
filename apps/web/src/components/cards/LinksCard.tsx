'use client';

import * as React from 'react';
import { useState } from 'react';
import { Copy } from 'lucide-react';
import { copyTextExact, dedupeLinks, type LinksPayload } from '../../lib/cards';

// S4 — the links card (F70): one line per ad set with its audience tag and the
// link to paste into it, each with a copy button that copies exactly the
// stored link. Nothing is shortened or rewritten.

export type LinksBodyProps = {
  payload: LinksPayload;
};

export function LinksBody({ payload }: LinksBodyProps) {
  const lines = dedupeLinks(payload.lines);
  const [status, setStatus] = useState<Record<string, 'copied' | 'failed' | 'copying'>>({});

  async function copyLine(adSetId: string, link: string) {
    setStatus((current) => ({ ...current, [adSetId]: 'copying' }));
    const ok = await copyTextExact(link);
    setStatus((current) => ({ ...current, [adSetId]: ok ? 'copied' : 'failed' }));
  }

  if (lines.length === 0) {
    return <p className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">No links yet.</p>;
  }

  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0" data-links-card="true">
      {lines.map((line) => {
        const state = status[line.ad_set_id];
        return (
          <li
            key={line.ad_set_id}
            className="flex flex-col gap-1 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2"
            data-ad-set-id={line.ad_set_id}
          >
            <div className="flex flex-wrap items-center gap-1">
              <span className="fs-chip">{line.audience_tag}</span>
              <span className="text-[11px] text-[color:var(--fs-ink-muted)]">{line.ad_set_id}</span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="break-all text-[13px] text-[color:var(--fs-ink)]" data-link-text="true">
                {line.link}
              </span>
              <button
                type="button"
                className="fs-btn"
                aria-label={`Copy link for ${line.audience_tag}`}
                disabled={state === 'copying'}
                onClick={() => void copyLine(line.ad_set_id, line.link)}
              >
                <Copy size={14} aria-hidden="true" />
                Copy
              </button>
            </div>
            {state === 'copied' ? (
              <span role="status" className="text-[11px] text-[color:var(--fs-ink-muted)]" data-copy-status="copied">
                Copied
              </span>
            ) : null}
            {state === 'failed' ? (
              <span role="alert" className="text-[11px] text-[color:var(--fs-danger)]" data-copy-status="failed">
                Copy failed
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
