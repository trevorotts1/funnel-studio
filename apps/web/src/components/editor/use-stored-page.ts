'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../lib/auth/client';
import { currentPublishApproval, type Approval } from '../../lib/preview';
import type { StoredPage } from '../../lib/stored-page';

const APPROVAL_CHECK_MS = 5_000;

async function readJson(path: string): Promise<Record<string, any> | null> {
  try {
    const response = await apiFetch(path);
    return response.ok ? await response.json() : null;
  } catch {
    return null; // the editor still opens; it only shows less
  }
}

// The page's stored name, address and brand colours.
export function useStoredPage(pageRef: string | null): StoredPage | null {
  const [page, setPage] = useState<StoredPage | null>(null);
  useEffect(() => {
    let live = true;
    setPage(null);
    if (pageRef) {
      void readJson(`/api/records?kind=page&page=${encodeURIComponent(pageRef)}`).then((answer) => {
        if (live) setPage(answer?.page ?? null);
      });
    }
    return () => {
      live = false;
    };
  }, [pageRef]);
  return page;
}

// The newest stored publish approval of this page and revision. While it waits
// it is read again, because the yes is given somewhere else.
export function usePublishApproval(pageRef: string | null, revision: number): [Approval | null, () => void] {
  const [approval, setApproval] = useState<Approval | null>(null);
  const [turn, setTurn] = useState(0);
  const waiting = approval?.status === 'pending';
  useEffect(() => {
    if (!pageRef) return;
    let live = true;
    const read = async () => {
      const answer = await readJson('/api/approvals');
      if (!live || !Array.isArray(answer?.approvals)) return;
      const found = answer.approvals
        .map((row: unknown) => currentPublishApproval(row as Approval, pageRef, revision))
        // An ask nobody answered in time no longer stops a new one.
        .filter(
          (row: Approval | null): row is Approval =>
            row !== null && (row.status !== 'pending' || Date.parse(row.request.expires_at) > Date.now()),
        );
      setApproval(found.at(-1) ?? null);
    };
    void read();
    const timer = waiting ? setInterval(() => void read(), APPROVAL_CHECK_MS) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [pageRef, revision, waiting, turn]);
  return [approval, useCallback(() => setTurn((count) => count + 1), [])];
}
