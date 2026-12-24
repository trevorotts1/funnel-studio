'use client';

import * as React from 'react';
import { useState } from 'react';
import { approvalSchema, followUpWords } from '../../lib/contract/cloud';
import {
  APPROVAL_KIND_WORDS,
  approvalActionWords,
  approvalCanBeDecided,
  approvalDecisionWords,
  approvalTargetWords,
  decideApprovalRequest,
  isValidApprovalKind,
  lookWords,
  moneyWords,
  timeWords,
  type ApprovalDecider,
  type ApprovalDecision,
  type ApprovalRecord,
  type ApprovalViewer,
  type FileHref,
} from '../../lib/cards';
import { cx } from '../ui/primitives';
import { StoredPicture } from './StoredPicture';

// S4 — the approval card: exactly what goes live and where, decided only by
// the signed-in owner, through F107's host decision path. A request already
// decided (in chat or anywhere else) shows that decision and cannot be decided
// again. No approval kind beyond phase one's seven is ever created or shown
// as decidable.

export type ApprovalCardProps = {
  approval: ApprovalRecord;
  viewer?: ApprovalViewer | null;
  decide?: ApprovalDecider;
  fileHref?: FileHref;
};

function PictureRef({ mediaRef, label, fileHref }: { mediaRef: string | null; label: string; fileHref?: FileHref }) {
  if (!mediaRef) {
    return (
      <span className="text-[11px] text-[color:var(--fs-ink-muted)]">
        {label === 'phone' ? 'No phone picture stored.' : 'No desktop picture stored.'}
      </span>
    );
  }
  return (
    <StoredPicture
      pictureRef={mediaRef}
      fileHref={fileHref}
      openLarge
      alt={`${label} width look picture`}
      className="block h-[72px] w-[56px] rounded-[4px] border border-[color:var(--fs-line)] object-contain"
    />
  );
}

export function ApprovalCardView({ approval, viewer, decide, fileHref }: ApprovalCardProps) {
  const parsed = approvalSchema.safeParse(approval);
  const [current, setCurrent] = useState<ApprovalRecord | null>(parsed.success ? parsed.data : null);
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState('');

  if (!parsed.success || !current) {
    return (
      <p role="alert" className="m-0 text-[13px] text-[color:var(--fs-danger)]">
        This approval record could not be read.
      </p>
    );
  }

  const record = current;
  const validKind = isValidApprovalKind(record.request.kind);
  const canDecide = validKind && approvalCanBeDecided(record, viewer);
  const detail = record.publish_detail;
  const followUp = followUpWords(record.request);

  async function onDecide(decision: ApprovalDecision) {
    if (busy) return;
    setBusy(decision);
    setError('');
    try {
      const updated = await decideApprovalRequest(record, viewer, decision, decide);
      setCurrent(updated);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : 'The decision could not be saved.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className="flex flex-col gap-2"
      data-approval-id={record.approval_id}
      data-approval-kind={record.request.kind}
      data-approval-status={record.status}
    >
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{record.request.plan}</p>

      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]">
        <dt className="m-0 text-[color:var(--fs-ink-muted)]">Your yes means</dt>
        <dd className="m-0 text-[color:var(--fs-ink)]">{APPROVAL_KIND_WORDS[record.request.kind]}</dd>
        <dt className="m-0 text-[color:var(--fs-ink-muted)]">What happens</dt>
        <dd className="m-0 text-[color:var(--fs-ink)]">{approvalActionWords(record)}</dd>
        <dt className="m-0 text-[color:var(--fs-ink-muted)]">For</dt>
        <dd className="m-0 text-[color:var(--fs-ink)]">{approvalTargetWords(record)}</dd>
        <dt className="m-0 text-[color:var(--fs-ink-muted)]">Who it is for</dt>
        <dd className="m-0 text-[color:var(--fs-ink)]">{record.request.audience}</dd>
        {record.request.amount ? (
          <>
            <dt className="m-0 text-[color:var(--fs-ink-muted)]">Amount</dt>
            <dd className="m-0 text-[color:var(--fs-ink)]">{moneyWords(record.request.amount)}</dd>
          </>
        ) : null}
        {followUp ? (
          <>
            <dt className="m-0 text-[color:var(--fs-ink-muted)]">Follow-up</dt>
            <dd className="m-0 text-[color:var(--fs-ink)]">{followUp}</dd>
          </>
        ) : null}
        <dt className="m-0 text-[color:var(--fs-ink-muted)]">Answer by</dt>
        <dd className="m-0 text-[color:var(--fs-ink)]">{timeWords(record.request.expires_at)}</dd>
        <dt className="m-0 text-[color:var(--fs-ink-muted)]">If you change your mind</dt>
        <dd className="m-0 text-[color:var(--fs-ink)]">{record.request.undo}</dd>
      </dl>

      <details className="text-[11px] text-[color:var(--fs-ink-muted)]" data-approval-record="true">
        <summary className="cursor-pointer">Exact record, for support</summary>
        <p className="m-0 break-all">
          {record.request.kind}, {record.request.action}, {record.request.object.kind} {record.request.object.id}
          {record.request.object.revision !== undefined ? `, revision ${record.request.object.revision}` : ''}
        </p>
      </details>

      {detail ? (
        <div className="flex flex-col gap-2" data-publish-detail="true">
          {detail.pages.map((page) => (
            <div
              key={page.page_id}
              className="flex flex-col gap-1 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2"
            >
              <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{page.page_name}</p>
              <p className="m-0 break-all text-[11px] text-[color:var(--fs-ink-muted)]">{page.address ?? 'The live address is not known yet.'}</p>
              <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
                Split: {page.split ?? 'No split stored.'}
              </p>
              {page.versions.map((version) => (
                <div key={version.version} className="flex flex-col gap-1" data-version={version.version}>
                  <p className="m-0 text-[13px] text-[color:var(--fs-ink)]">
                    Version {version.version}: {version.version_name}
                  </p>
                  <p className="m-0 text-[11px] font-semibold text-[color:var(--fs-ink)]">
                    {lookWords({ look: version.look, look_lines: version.look_lines })}
                  </p>
                  {version.look_lines.length > 0 ? (
                    <ul className="m-0 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]">
                      {version.look_lines.map((line, index) => (
                        <li key={index}>{line}</li>
                      ))}
                    </ul>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <PictureRef mediaRef={version.narrow_picture_ref} label="phone" fileHref={fileHref} />
                    <PictureRef mediaRef={version.wide_picture_ref} label="desktop" fileHref={fileHref} />
                  </div>
                  <ul className="m-0 list-none p-0 text-[11px] text-[color:var(--fs-ink-muted)]">
                    {version.measured_checks.map((check, index) => (
                      <li key={index}>
                        {check.check_name}: {check.passed ? 'Passed' : 'Failed'}
                        {check.detail ? ` (${check.detail})` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}

      <p className="m-0 text-[13px] text-[color:var(--fs-ink)]" data-decision-line="true">
        {approvalDecisionWords(record)}
      </p>

      {!validKind ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          The app does not know this kind of request, so it cannot be decided here.
        </p>
      ) : null}

      {record.status === 'pending' && validKind && viewer?.role !== 'owner' ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
          Only the signed-in owner can decide this request.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          {error}
        </p>
      ) : null}

      {canDecide ? (
        <div className="flex flex-wrap gap-2" data-approval-actions="true">
          <button
            type="button"
            className={cx('fs-btn', 'fs-btn-primary')}
            disabled={busy !== null}
            onClick={() => void onDecide('approved')}
          >
            Approve
          </button>
          <button
            type="button"
            className="fs-btn"
            disabled={busy !== null}
            onClick={() => void onDecide('changes_requested')}
          >
            Request changes
          </button>
        </div>
      ) : null}
    </div>
  );
}

export const ApprovalCard = ApprovalCardView;
