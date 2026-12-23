'use client';

import * as React from 'react';
import { useState } from 'react';
import { approvalSchema } from '../../lib/contract';
import {
  approvalDecisionWords,
  approvalKindWords,
  canDecideApproval,
  decideApprovalRequest,
  plainTextFor,
  type Approval,
  type ApprovalDecision,
} from '../../lib/cards';
import { StoredPicture, type MediaSrcFor } from './StoredPicture';

// F77-A4 — the approval card. It shows exactly what goes live and where,
// from the stored approval record (F107's record, F64's shape). Only the
// signed-in owner can decide it; a request already decided in chat shows
// that decision and cannot be decided again. The card creates no approval
// kind and decides nothing by itself: the guard in lib/cards.ts shapes the
// one decision request, and the host's decider (F107's path) carries it.

export type DecideApprovalFn = (approval: Approval, decision: ApprovalDecision) => void | Promise<void>;

export type ApprovalCardProps = {
  approval: unknown;
  viewer_role?: string;
  on_decide?: DecideApprovalFn;
  media_src_for?: MediaSrcFor;
};

const STATUS_WORDS: Record<string, string> = {
  pending: 'Waiting for your decision',
  approved: 'Approved',
  changes_requested: 'Changes requested',
  revoked: 'Revoked',
  superseded: 'Superseded',
  expired: 'Expired',
};

export function ApprovalCardView({ approval: raw, viewer_role = 'signed_out', on_decide, media_src_for }: ApprovalCardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const parsed = approvalSchema.safeParse(raw);

  if (!parsed.success) {
    const plain = plainTextFor(raw);
    return (
      <article data-card-kind="approval" className="fs-card" aria-label="Approval">
        <p className="m-0">Approval</p>
        {plain ? <p className="m-0 mt-1 whitespace-pre-wrap">{plain}</p> : null}
      </article>
    );
  }

  const approval = parsed.data;
  const canDecide = canDecideApproval(approval, viewer_role);
  const decidedWords = approvalDecisionWords(approval);
  const statusWord = STATUS_WORDS[approval.status] ?? approval.status;

  async function decide(decision: ApprovalDecision) {
    if (!on_decide) return;
    setError('');
    try {
      decideApprovalRequest(approval, decision, viewer_role);
    } catch (guardError) {
      setError(guardError instanceof Error ? guardError.message : 'This request cannot be decided.');
      return;
    }
    setBusy(true);
    try {
      await on_decide(approval, decision);
    } catch (decideError) {
      setError(decideError instanceof Error && decideError.message ? decideError.message : 'The decision could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <article data-card-kind="approval" data-approval-id={approval.approval_id} className="fs-card flex flex-col gap-2" aria-label="Approval">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[13px] font-semibold">{approvalKindWords(approval.request.kind)}</h3>
        <span className="fs-tag">{statusWord}</span>
      </div>

      <p className="m-0 whitespace-pre-wrap">{approval.request.plan}</p>

      <dl className="m-0 flex flex-col gap-1 text-[11px] text-[color:var(--fs-ink-muted)]">
        <div className="flex gap-2">
          <dt className="shrink-0">Audience:</dt>
          <dd className="m-0 text-[color:var(--fs-ink)]">{approval.request.audience}</dd>
        </div>
        {approval.request.amount ? (
          <div className="flex gap-2">
            <dt className="shrink-0">Amount:</dt>
            <dd className="m-0 text-[color:var(--fs-ink)]">
              {approval.request.amount.amount_minor} {approval.request.amount.currency}
            </dd>
          </div>
        ) : null}
        <div className="flex gap-2">
          <dt className="shrink-0">Expires:</dt>
          <dd className="m-0 text-[color:var(--fs-ink)]">{approval.request.expires_at}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="shrink-0">Undo:</dt>
          <dd className="m-0 text-[color:var(--fs-ink)]">{approval.request.undo}</dd>
        </div>
      </dl>

      {approval.publish_detail ? (
        <div className="flex flex-col gap-3">
          {approval.publish_detail.pages.map((page) => (
            <section key={page.page_id} aria-label={page.page_name} className="flex flex-col gap-1">
              <p className="m-0 text-[13px] font-semibold">{page.page_name}</p>
              <p className="m-0 break-all text-[11px] text-[color:var(--fs-ink-muted)]">
                Goes live at{' '}
                <a href={page.address} className="underline">
                  {page.address}
                </a>
              </p>
              {page.split ? <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Split: {page.split}</p> : null}
              {page.versions.map((version) => (
                <div
                  key={`${page.page_id}:${version.version}`}
                  className="flex flex-col gap-1 rounded-[8px] border border-[color:var(--fs-line)] p-2"
                >
                  <p className="m-0 text-[13px] font-semibold">{version.version_name}</p>
                  <p className="m-0 text-[11px]">Look: {version.look}</p>
                  {version.look_lines.length > 0 ? (
                    <ul className="m-0 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]">
                      {version.look_lines.map((line, index) => (
                        <li key={index}>{line}</li>
                      ))}
                    </ul>
                  ) : null}
                  {version.narrow_picture_ref ? (
                    <StoredPicture label="Phone picture" picture_ref={version.narrow_picture_ref} media_src_for={media_src_for} img_className="w-full rounded-[8px]" />
                  ) : null}
                  {version.wide_picture_ref ? (
                    <StoredPicture label="Desktop picture" picture_ref={version.wide_picture_ref} media_src_for={media_src_for} img_className="w-full rounded-[8px]" />
                  ) : null}
                  {version.measured_checks.length > 0 ? (
                    <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[11px]">
                      {version.measured_checks.map((check, index) => (
                        <li key={index} className="flex flex-wrap gap-1">
                          <span>{check.check_name}:</span>
                          <span>{check.passed ? 'Passed' : 'Failed'}</span>
                          {check.detail ? <span className="text-[color:var(--fs-ink-muted)]">{check.detail}</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ))}
            </section>
          ))}
        </div>
      ) : null}

      {decidedWords ? (
        <p role="status" className="m-0 text-[11px] font-semibold">
          {decidedWords}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          {error}
        </p>
      ) : null}

      {approval.status === 'pending' ? (
        canDecide ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" className="fs-btn fs-btn-success" disabled={busy || !on_decide} onClick={() => void decide('approved')}>
              Approve
            </button>
            <button type="button" className="fs-btn" disabled={busy || !on_decide} onClick={() => void decide('changes_requested')}>
              Request changes
            </button>
          </div>
        ) : (
          <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Only the signed-in owner can decide this.</p>
        )
      ) : null}
    </article>
  );
}
