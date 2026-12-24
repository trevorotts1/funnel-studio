'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { ApprovalCardView } from '../cards/ApprovalCard';
import type { ThreadEvent } from '../thread/view';
import { apiFetch } from '../../lib/auth/client';
import { frameSessionAnswerSchema } from '../../lib/auth/session-answer';
import { approvalSchema } from '../../lib/contract/cloud';
import type { ApprovalDecider, ApprovalRecord, ApprovalViewer } from '../../lib/cards';

// F107 in-app decide card for the thread UI: the approval record comes from
// the stored waiting list (GET /api/approvals) and from any stored approval
// event in the conversation; the viewer comes from the signed-in session and
// a decision posts once to the real decision route. Only an owner sees buttons.

export const THREAD_APPROVALS_ROUTE = '/api/approvals';

export function approvalDecisionPath(approvalId: string): string {
  return `${THREAD_APPROVALS_ROUTE}/${encodeURIComponent(approvalId)}/decision`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function approvalRecordsFromEvents(events: readonly ThreadEvent[]): ApprovalRecord[] {
  const out: ApprovalRecord[] = [];
  for (const event of events) {
    if (event.kind !== 'card') continue;
    if (event.card_kind !== 'approval' && event.card_kind !== null) continue;
    const parsed = approvalSchema.safeParse(event.card);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function mergeApprovalRecords(...groups: readonly (readonly ApprovalRecord[])[]): ApprovalRecord[] {
  const byId = new Map<string, ApprovalRecord>();
  for (const group of groups) {
    for (const record of group) {
      const prior = byId.get(record.approval_id);
      if (!prior || (prior.status === 'pending' && record.status !== 'pending')) {
        byId.set(record.approval_id, record);
      }
    }
  }
  return [...byId.values()];
}

export async function loadThreadViewer(fetchImpl?: typeof fetch): Promise<ApprovalViewer | null> {
  const call: typeof fetch = fetchImpl ?? ((input, init) => apiFetch(input, init));
  const response = await call('/api/session', {
    method: 'GET',
    headers: { accept: 'application/json' },
  });
  if (!response.ok) return null;
  const parsed = frameSessionAnswerSchema.safeParse(await response.json());
  if (!parsed.success || !parsed.data.session) return null;
  const { owner_id, role } = parsed.data.session;
  return { id: owner_id, role };
}

export async function loadThreadApprovals(fetchImpl?: typeof fetch): Promise<ApprovalRecord[]> {
  const call: typeof fetch = fetchImpl ?? ((input, init) => apiFetch(input, init));
  const response = await call(THREAD_APPROVALS_ROUTE, {
    method: 'GET',
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error('The approvals could not be loaded.');
  const body = (await response.json()) as unknown;
  if (!isRecord(body) || !Array.isArray(body.approvals)) throw new Error('The approvals could not be read.');
  const records: ApprovalRecord[] = [];
  for (const raw of body.approvals) {
    const parsed = approvalSchema.safeParse(raw);
    if (parsed.success && parsed.data.status === 'pending') records.push(parsed.data);
  }
  return records;
}

export async function decideApprovalThroughRoute(
  request: { approval_id: string; decision: 'approved' | 'changes_requested' },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<ApprovalRecord> {
  const call: typeof fetch = options.fetchImpl ?? ((input, init) => apiFetch(input, init));
  const response = await call(approvalDecisionPath(request.approval_id), {
    method: 'POST',
    cache: 'no-store',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ approval_id: request.approval_id, decision: request.decision }),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok || !isRecord(body) || body.ok !== true) {
    throw new Error(isRecord(body) && typeof body.message === 'string' ? body.message : 'The decision could not be saved.');
  }
  const parsed = approvalSchema.safeParse(body.approval);
  if (!parsed.success) throw new Error('The decision could not be confirmed.');
  return parsed.data;
}

export type ThreadApprovalsProps = {
  events?: readonly ThreadEvent[];
  // The campaigns of this chat: the waiting list holds the whole company's.
  runIds?: readonly string[];
  approvals?: readonly ApprovalRecord[];
  viewer?: ApprovalViewer | null;
  decide?: ApprovalDecider;
};

export function ThreadApprovals({ events = [], runIds, approvals, viewer, decide }: ThreadApprovalsProps) {
  const fromEvents = React.useMemo(() => approvalRecordsFromEvents(events), [events]);
  const [loaded, setLoaded] = useState<ApprovalRecord[] | null>(null);
  const [sessionViewer, setSessionViewer] = useState<ApprovalViewer | null>(null);
  const [decided, setDecided] = useState<Record<string, ApprovalRecord>>({});

  useEffect(() => {
    let active = true;
    if (viewer === undefined) {
      void loadThreadViewer()
        .then((found) => {
          if (active) setSessionViewer(found);
        })
        .catch(() => {
          if (active) setSessionViewer(null);
        });
    }
    if (approvals === undefined) {
      void loadThreadApprovals()
        .then((found) => {
          if (active) setLoaded(found);
        })
        .catch(() => {
          if (active) setLoaded([]);
        });
    }
    return () => {
      active = false;
    };
  }, [approvals, viewer]);

  const effectiveViewer = viewer !== undefined ? viewer : sessionViewer;
  const source = (approvals ?? loaded ?? []).filter((record) => !runIds || runIds.includes(record.run_id));
  const records = mergeApprovalRecords(source, fromEvents, Object.values(decided));
  const decider: ApprovalDecider = async (request) => {
    const updated = await (decide ?? decideApprovalThroughRoute)(request);
    setDecided((previous) => ({ ...previous, [updated.approval_id]: updated }));
    return updated;
  };

  if (records.length === 0) return null;
  return (
    <section
      className="flex flex-col gap-2"
      data-thread-approvals="true"
      aria-label="Waiting for your decision"
    >
      {records.map((record) => (
        <ApprovalCardView
          key={`${record.approval_id}:${record.status}`}
          approval={record}
          viewer={effectiveViewer}
          decide={decider}
        />
      ))}
    </section>
  );
}
