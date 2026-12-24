'use client';

import * as React from 'react';
import { useEffect, useReducer, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Eye,
  Map as MapIcon,
  Monitor,
  MoreHorizontal,
  Pencil,
  Plus,
  Smartphone,
  Tablet,
  Trash2,
} from 'lucide-react';
import { BLOCK_KIND_LABELS, type BlockMap } from '../../lib/contract/blocks';
import type { EditorCommand } from '../../lib/edit';
import {
  ASK_PUBLISH_LABEL,
  BACK_LABEL,
  BACK_TO_CONVERSATION_LABEL,
  CHANGE_LABEL,
  DEVICES,
  DEVICE_LABELS,
  DISCARD_LABEL,
  DISCARDED_NOTE,
  EDITOR_FRAME_SLOT,
  EDIT_LABEL,
  EMPTY_QUIZ_NOTE,
  HISTORY_BY_LABELS,
  HISTORY_HEADING,
  LAST_STEP_LABEL,
  MAP_LABEL,
  MAP_VIEW_SLOT,
  MORE_LABEL,
  NEW_STEP_LABEL,
  NO_HISTORY,
  NO_MAP_NOTE,
  NO_PICTURE_LABEL,
  NO_PREVIEW_WORDS,
  NO_WORDS,
  NOT_SAVED_LABEL,
  OPENING_QUIZ_LABEL,
  OPEN_CAMPAIGN_LABEL,
  OPEN_CONVERT_FLOW_LABEL,
  PLACEHOLDER_NOTE_PREFIX,
  PREVIEW_LABEL,
  PREVIEW_NEEDS_MAP,
  SAVED_DRAFT_LABEL,
  SAVING_LABEL,
  SAVE_WORDS_LABEL,
  START_OVER_LABEL,
  STEPS_HEADING,
  WAITING_FOR_YES_LABEL,
  WORDS_HEADING,
  askToPublish,
  frameName,
  initialQuizState,
  openBlockMap,
  openPageRef,
  previewConnections,
  previewMap,
  placeholderProblems,
  previewChoiceLabel,
  previewCurrentBox,
  previewEndName,
  previewIsEnd,
  previewTarget,
  quizCardItems,
  quizReducer,
  safeHttpsUrl,
  safeInternalHref,
  sendStepCommand,
  sendFrameCommand,
  sendWordChange,
  stepForBox,
  wordRowsForOpen,
  type QuizDeps,
  type QuizAnswers,
  type QuizDraftInfo,
  type QuizAction,
  type QuizHistoryEntry,
  type QuizMap,
  type PreviewConnection,
  type QuizOpenItem,
  type QuizRunCommand,
  type QuizState,
  type QuizStateInit,
  type QuizSteps,
  type StepCommandKind,
  type WordRow,
} from '../../lib/quiz';
import { cx, LoadingCard, Tag } from '../ui/primitives';

export type EditorFrameSlotProps = {
  page_ref: string;
  revision: number;
  quiz_id: string;
};

// What makes the open step's words editable in the frame; Preview mode gives none.
export type EditorFrameEdit = {
  block_map: BlockMap | null;
  run_command: (command: unknown) => Promise<unknown>;
};

export type MapViewSlotProps = {
  target: { target_kind: 'quiz' | 'page_set' | 'campaign'; target_id: string };
};

export type QuizStepViewProps = {
  quiz_id: string;
  initial_steps?: QuizSteps | null;
  initial_map?: QuizMap | null;
  initial_draft?: QuizDraftInfo;
  initial_history?: QuizHistoryEntry[];
  answers?: QuizAnswers | null;
  previews?: Record<string, string> | null;
  initial_state?: QuizStateInit;
  campaign_run_id?: string | null;
  campaign_href?: string | null;
  convert_and_flow_url?: string | null;
  quiz_installed?: boolean;
  phone?: boolean;
  now_ms?: number;
  run_command?: QuizRunCommand;
  editor_frame?: (props: EditorFrameSlotProps, edit?: EditorFrameEdit) => ReactNode;
  map_view?: (props: MapViewSlotProps, open_step: (step_id: string) => void) => ReactNode;
  on_changed?: () => void; // the engine took a change, so what the host read is old
  on_discard?: () => Promise<unknown> | unknown;
  navigate?: (href: string) => void;
};

const SLOT_MISSING_EDITOR = 'The page editor is not here yet.';
const NOTHING_TO_DISCARD = 'Nothing to discard.';

export const QUIZ_CSS = `
.fs-quiz { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; width: 100%; }
.fs-quiz-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; padding: var(--fs-space-sm) var(--fs-space-md); background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); }
.fs-quiz-bar-left, .fs-quiz-bar-right { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; flex: 1 1 auto; }
.fs-quiz-bar-centre { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-quiz-bar-right { justify-content: flex-end; }
.fs-quiz-back { display: inline-flex; align-items: center; gap: var(--fs-space-xs); min-height: var(--fs-row); color: var(--fs-ink-muted); font-size: var(--fs-text-label); text-decoration: none; }
.fs-quiz-back:hover { color: var(--fs-ink); }
.fs-quiz-title { display: flex; flex-direction: column; min-width: 0; }
.fs-quiz-name { font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-quiz-sub { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-quiz-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--fs-space-xs); min-height: var(--fs-row); padding: 0 var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-quiz-btn:hover { color: var(--fs-ink); border-color: var(--fs-accent); }
.fs-quiz-btn[aria-pressed="true"] { color: var(--fs-accent-ink); background-color: var(--fs-accent); border-color: var(--fs-accent); }
.fs-quiz-btn[disabled] { opacity: 0.55; cursor: not-allowed; }
.fs-quiz-btn-primary { color: var(--fs-accent-ink); background-color: var(--fs-accent); border-color: var(--fs-accent); font-weight: 600; }
.fs-quiz-btn-danger:hover { color: var(--fs-danger); border-color: var(--fs-danger); }
.fs-quiz-saved { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-quiz-saved[data-save-state="saved"] { color: var(--fs-green); }
.fs-quiz-saved[data-save-state="refused"] { color: var(--fs-danger); }
.fs-quiz-error { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-danger); border-radius: var(--fs-radius-small); color: var(--fs-danger); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-quiz-blocked { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); color: var(--fs-amber-ink); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-quiz-notice { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-quiz-body { display: grid; grid-template-columns: 270px minmax(0, 1fr); gap: var(--fs-space-sm); align-items: start; min-width: 0; }
.fs-quiz-steps { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; padding: var(--fs-space-sm); background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); }
.fs-quiz-steps-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; }
.fs-quiz-steps-head h2 { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-quiz-new { min-height: var(--fs-row); padding: 0 var(--fs-space-sm); display: inline-flex; align-items: center; gap: var(--fs-space-xs); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-small); background-color: var(--fs-accent-soft); color: var(--fs-accent); font-size: var(--fs-text-label); font-weight: 600; }
.fs-quiz-cards { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-quiz-card { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-quiz-card-open { border-color: var(--fs-accent); outline: 1px solid var(--fs-accent); }
.fs-quiz-card-main { display: flex; align-items: center; gap: var(--fs-space-xs); flex: 1 1 110px; min-width: 0; min-height: var(--fs-row); padding: 0; border: 0; background-color: transparent; color: var(--fs-ink); text-align: left; }
.fs-quiz-num { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; border-radius: var(--fs-radius-pill); background-color: var(--fs-accent-soft); color: var(--fs-accent); font-size: var(--fs-text-label); font-weight: 700; flex: none; }
.fs-quiz-thumb { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink-muted); font-size: var(--fs-text-label); font-weight: 600; flex: none; }
.fs-quiz-thumb-none { border-style: dashed; }
.fs-quiz-card-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-quiz-step-name, .fs-quiz-frame-name { font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-quiz-change { display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 0 var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink-muted); font-size: var(--fs-text-label); flex: none; }
.fs-quiz-change:hover { color: var(--fs-ink); border-color: var(--fs-accent); }
.fs-quiz-card-menu { position: relative; flex: none; }
.fs-quiz-menu-btn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; list-style: none; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink-muted); cursor: pointer; }
.fs-quiz-menu-btn:hover { color: var(--fs-ink); border-color: var(--fs-accent); }
.fs-quiz-menu-btn::-webkit-details-marker { display: none; }
.fs-quiz-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 30; min-width: 160px; display: flex; flex-direction: column; gap: 2px; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); box-shadow: 0 8px 24px var(--fs-overlay); }
.fs-quiz-menu-item { display: flex; align-items: center; gap: var(--fs-space-xs); width: 100%; min-height: 30px; padding: 0 var(--fs-space-sm); border: 0; border-radius: 6px; background-color: transparent; color: var(--fs-ink); font-size: var(--fs-text-label); text-align: left; text-decoration: none; }
.fs-quiz-menu-item:hover { background-color: var(--fs-accent-soft); }
.fs-quiz-menu-item[disabled] { opacity: 0.55; cursor: not-allowed; }
.fs-quiz-menu-note { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-quiz-more { position: relative; }
.fs-quiz-more > summary { list-style: none; }
.fs-quiz-more > summary::-webkit-details-marker { display: none; }
.fs-quiz-history { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; border-top: 1px solid var(--fs-line); padding-top: var(--fs-space-sm); }
.fs-quiz-history h3 { margin: 0; font-size: var(--fs-text-label); font-weight: 600; color: var(--fs-ink-muted); }
.fs-quiz-history-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-quiz-history-item { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: var(--fs-text-label); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-quiz-history-meta { color: var(--fs-ink-muted); }
.fs-quiz-history-empty { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-quiz-middle { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-quiz-stage { margin: 0 auto; width: 100%; min-width: 0; display: flex; flex-direction: column; gap: var(--fs-space-sm); }
.fs-quiz-stage-tablet { max-width: 820px; }
.fs-quiz-stage-phone { max-width: 390px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); padding: var(--fs-space-sm); background-color: var(--fs-panel-raised); }
.fs-quiz-slot { min-width: 0; }
.fs-quiz-slot-empty { margin: 0; padding: var(--fs-space-lg); border: 1px dashed var(--fs-line); border-radius: var(--fs-radius-small); color: var(--fs-ink-muted); font-size: var(--fs-text-label); text-align: center; overflow-wrap: anywhere; }
.fs-quiz-words { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); }
.fs-quiz-words h3 { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-quiz-words-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-quiz-word { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-quiz-word-label { min-width: 78px; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-quiz-word-input { flex: 1 1 180px; min-width: 0; min-height: var(--fs-row); padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font: inherit; font-size: var(--fs-text-body); }
.fs-quiz-word-save { min-height: var(--fs-row); padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-quiz-word-save:hover { border-color: var(--fs-accent); }
.fs-quiz-preview { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-quiz-preview-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-quiz-preview-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-quiz-preview-choices { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-quiz-choice { min-height: var(--fs-row); padding: var(--fs-space-xs) var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-body); text-align: left; overflow-wrap: anywhere; }
.fs-quiz-choice:hover { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-quiz-preview-end { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; padding: var(--fs-space-lg); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); }
.fs-quiz-preview-end h2 { margin: 0; font-size: var(--fs-text-title); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-quiz-preview-end p { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-quiz-preview-actions { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); min-width: 0; }
.fs-quiz-loading { display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-xl) var(--fs-space-md); min-width: 0; }
.fs-quiz-loading-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); text-align: center; }
@media (max-width: 767px) {
  .fs-quiz-bar { padding: var(--fs-space-sm); }
  .fs-quiz-bar-left, .fs-quiz-bar-right { flex-basis: 100%; justify-content: flex-start; }
  .fs-quiz-body { grid-template-columns: minmax(0, 1fr); }
  .fs-quiz-cards { flex-direction: row; overflow-x: auto; padding-bottom: var(--fs-space-xs); }
  .fs-quiz-card { flex: 0 0 auto; width: 150px; align-content: flex-start; }
  .fs-quiz-stage-tablet, .fs-quiz-stage-phone { max-width: 100%; }
  .fs-quiz-word-label { min-width: 60px; }
}
`;

function PictureThumb({ pictureRef, label }: { pictureRef: string | null; label: string }) {
  const hasPicture = Boolean(pictureRef);
  return (
    <span
      className={cx('fs-quiz-thumb', !hasPicture && 'fs-quiz-thumb-none')}
      role="img"
      aria-label={hasPicture ? `Picture of ${label}` : NO_PICTURE_LABEL}
      data-picture-ref={pictureRef ?? ''}
    >
      <span aria-hidden="true">{hasPicture ? label.slice(0, 1).toUpperCase() : '—'}</span>
    </span>
  );
}

function WordsEditor({
  rows,
  drafts,
  saving,
  onDraft,
  onSave,
}: {
  rows: WordRow[];
  drafts: Record<string, string>;
  saving: boolean;
  onDraft: (blockId: string, value: string) => void;
  onSave: (row: WordRow) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section className="fs-quiz-words" aria-label={WORDS_HEADING}>
      <h3>{WORDS_HEADING}</h3>
      {rows.map((row) => {
        const id = `fs-quiz-word-${row.block.block_id.replace(/[^A-Za-z0-9_-]/g, '-')}`;
        const value = drafts[row.block.block_id] ?? row.display;
        return (
          <form
            key={row.block.block_id}
            className="fs-quiz-word"
            data-block-id={row.block.block_id}
            data-block-kind={row.block.kind}
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              if (!saving) onSave(row);
            }}
          >
            <label className="fs-quiz-word-label" htmlFor={id}>
              {BLOCK_KIND_LABELS[row.block.kind]}
            </label>
            <input
              id={id}
              className="fs-quiz-word-input"
              type="text"
              value={value}
              maxLength={5000}
              aria-label={`${BLOCK_KIND_LABELS[row.block.kind]} words`}
              onChange={(event) => onDraft(row.block.block_id, event.target.value)}
            />
            <button type="submit" className="fs-quiz-word-save" disabled={saving || !drafts[row.block.block_id]}>
              {SAVE_WORDS_LABEL}
            </button>
          </form>
        );
      })}
    </section>
  );
}

function TopBar({
  state,
  quizId,
  phone,
  placeholderReasons,
  campaignHref,
  convertFlowHref,
  onBack,
  onEdit,
  onPreview,
  onMap,
  onDevice,
  onDiscard,
  onAsk,
}: {
  state: QuizState;
  quizId: string;
  phone: boolean;
  placeholderReasons: string[];
  campaignHref: string | null;
  convertFlowHref: string | null;
  onBack: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  onEdit: () => void;
  onPreview: () => void;
  onMap: () => void;
  onDevice: (device: 'desktop' | 'tablet' | 'phone') => void;
  onDiscard: () => void;
  onAsk: () => void;
}) {
  const title = state.steps ? frameName(state.steps) : quizId;
  const saving = state.save_state === 'saving';
  const savedText =
    state.save_state === 'saving'
      ? SAVING_LABEL
      : state.save_state === 'saved'
        ? SAVED_DRAFT_LABEL
        : state.save_state === 'refused'
          ? NOT_SAVED_LABEL
          : null;
  const askDisabled = saving || placeholderReasons.length > 0 || state.publish === 'asking' || state.publish === 'waiting';
  const deviceIcons: Record<string, typeof Monitor> = { desktop: Monitor, tablet: Tablet, phone: Smartphone };
  return (
    <div className="fs-quiz-bar">
      <div className="fs-quiz-bar-left">
        <a className="fs-quiz-back" href="/c/new" aria-label={BACK_TO_CONVERSATION_LABEL} onClick={onBack}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>{BACK_LABEL}</span>
        </a>
        <div className="fs-quiz-title">
          <span className="fs-quiz-name">{title}</span>
          <span className="fs-quiz-sub">{quizId}</span>
        </div>
        {savedText ? (
          <span className="fs-quiz-saved" role="status" data-save-state={state.save_state}>
            {savedText}
          </span>
        ) : null}
      </div>

      <div className="fs-quiz-bar-centre" role="group" aria-label="Width and mode">
        {phone
          ? null
          : DEVICES.map((device) => {
              const Icon = deviceIcons[device];
              return (
                <button
                  key={device}
                  type="button"
                  className="fs-quiz-btn"
                  aria-pressed={state.device === device}
                  aria-label={DEVICE_LABELS[device]}
                  onClick={() => onDevice(device)}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{DEVICE_LABELS[device]}</span>
                </button>
              );
            })}
        <button
          type="button"
          className="fs-quiz-btn"
          aria-pressed={state.mode === 'edit'}
          data-mode-button="edit"
          onClick={onEdit}
        >
          <Pencil size={14} aria-hidden="true" />
          <span>{EDIT_LABEL}</span>
        </button>
        <button
          type="button"
          className="fs-quiz-btn"
          aria-pressed={state.mode === 'preview'}
          data-mode-button="preview"
          onClick={onPreview}
        >
          <Eye size={14} aria-hidden="true" />
          <span>{PREVIEW_LABEL}</span>
        </button>
        <button
          type="button"
          className="fs-quiz-btn"
          aria-pressed={state.mode === 'map'}
          data-mode-button="map"
          onClick={onMap}
        >
          <MapIcon size={14} aria-hidden="true" />
          <span>{MAP_LABEL}</span>
        </button>
      </div>

      <div className="fs-quiz-bar-right">
        <button
          type="button"
          className="fs-quiz-btn fs-quiz-btn-danger"
          data-command="discard"
          disabled={saving}
          onClick={onDiscard}
        >
          {DISCARD_LABEL}
        </button>
        <button
          type="button"
          className="fs-quiz-btn fs-quiz-btn-primary"
          data-command="approval.ask"
          disabled={askDisabled}
          title={placeholderReasons[0] ?? undefined}
          onClick={onAsk}
        >
          {ASK_PUBLISH_LABEL}
        </button>
        <details className="fs-quiz-more" data-menu="quiz-more">
          <summary className="fs-quiz-btn" aria-label={MORE_LABEL}>
            <MoreHorizontal size={14} aria-hidden="true" />
            <span className="sr-only">{MORE_LABEL}</span>
          </summary>
          <div className="fs-quiz-menu" role="menu" aria-label={MORE_LABEL}>
            {campaignHref ? (
              <a className="fs-quiz-menu-item" role="menuitem" href={campaignHref}>
                {OPEN_CAMPAIGN_LABEL}
              </a>
            ) : null}
            {convertFlowHref ? (
              <a className="fs-quiz-menu-item" role="menuitem" href={convertFlowHref} rel="noreferrer">
                {OPEN_CONVERT_FLOW_LABEL}
              </a>
            ) : null}
            {!campaignHref && !convertFlowHref ? <p className="fs-quiz-menu-note">No other actions yet.</p> : null}
          </div>
        </details>
      </div>
      {state.publish === 'waiting' && state.publish_message ? (
        <span className="fs-quiz-saved" role="status">
          {state.publish_message || WAITING_FOR_YES_LABEL}
        </span>
      ) : null}
      {state.publish === 'error' && state.publish_message ? (
        <p className="fs-quiz-error" role="alert">
          {state.publish_message}
        </p>
      ) : null}
      {placeholderReasons.length > 0 ? (
        <div className="fs-quiz-blocked" role="note" data-testid="quiz-blocked">
          <strong>{PLACEHOLDER_NOTE_PREFIX}</strong> <span>{placeholderReasons[0]}</span>
        </div>
      ) : null}
      {state.error ? (
        <p className="fs-quiz-error" role="alert" data-testid="quiz-error">
          {state.error}
        </p>
      ) : null}
      {state.notice ? (
        <p className="fs-quiz-notice" role="status" data-testid="quiz-notice">
          {state.notice}
        </p>
      ) : null}
    </div>
  );
}

export function QuizStepView({
  quiz_id,
  initial_steps = null,
  initial_map = null,
  initial_draft,
  initial_history,
  answers = null,
  previews = null,
  initial_state,
  campaign_run_id = null,
  campaign_href = null,
  convert_and_flow_url = null,
  quiz_installed = false,
  phone = false,
  now_ms,
  run_command,
  editor_frame,
  map_view,
  on_changed,
  on_discard,
  navigate,
}: QuizStepViewProps) {
  const [state, dispatch] = useReducer(
    quizReducer,
    {
      steps: initial_steps,
      map: initial_map,
      answers,
      draft: initial_draft,
      history: initial_history,
      ...initial_state,
    },
    initialQuizState,
  );
  // What the host reads from the engine later is taken in without losing the open step or the mode.
  const given = useRef({ steps: initial_steps, map: initial_map });
  useEffect(() => {
    const steps = initial_steps === given.current.steps ? null : initial_steps;
    const map = initial_map === given.current.map ? null : initial_map;
    given.current = { steps: initial_steps, map: initial_map };
    if (steps || map) dispatch({ type: 'refresh', steps, map });
  }, [initial_steps, initial_map]);
  const [wordDrafts, setWordDrafts] = useState<Record<string, string>>({});
  const deps: QuizDeps = { run_command, now_ms };
  const steps = state.steps;
  const openPage = steps ? openPageRef(steps, state.open) : null;
  const openBlockMapNow = steps ? openBlockMap(steps, state.open) : null;
  const wrows = wordRowsForOpen(steps, state.open, previews);
  const openHtml = openPage && previews ? previews[openPage] : undefined;
  const placeholderReasons = placeholderProblems({ steps, draft: state.draft, previews });
  const campaignHref = safeInternalHref(campaign_href) ?? safeHttpsUrl(campaign_href);
  const convertFlowHref = quiz_installed ? safeHttpsUrl(convert_and_flow_url) : null;
  React.useEffect(() => {
    if (answers !== state.answers) dispatch({ type: 'set_answers', answers });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only newly given answers are taken in
  }, [answers]);

  if (!steps) {
    return (
      <div className="fs-quiz" data-screen="quiz" data-mode={state.mode}>
        <style>{QUIZ_CSS}</style>
        <div className="fs-quiz-loading">
          <LoadingCard label={OPENING_QUIZ_LABEL} lines={4} />
          <p className="fs-quiz-loading-note">{EMPTY_QUIZ_NOTE}</p>
        </div>
      </div>
    );
  }

  const quizSteps = steps;

  function changeOpen(item: QuizOpenItem) {
    dispatch({ type: 'select', item });
    dispatch({ type: 'set_mode', mode: 'edit' });
  }

  async function runStep(kind: StepCommandKind, target?: QuizOpenItem) {
    if (state.save_state === 'saving') return;
    dispatch({ type: 'command_start' });
    const outcome = await sendStepCommand(kind, quizSteps, state.open, state.draft, deps, target);
    if (outcome.ok) {
      dispatch({
        type: 'command_done',
        steps: outcome.steps,
        open: outcome.open,
        draft: outcome.draft,
        history_entry: outcome.history_entry,
      });
      on_changed?.();
    } else {
      dispatch({ type: 'command_failed', message: outcome.message });
    }
  }

  async function saveWords(row: WordRow) {
    if (state.save_state === 'saving' || !openHtml) return;
    const typed = wordDrafts[row.block.block_id] ?? row.display;
    dispatch({ type: 'command_start' });
    const outcome = await sendWordChange(quizSteps, state.open, row.block, typed, openHtml, state.draft, deps);
    if (outcome.ok) {
      setWordDrafts((current) => ({ ...current, [row.block.block_id]: typed }));
      dispatch({
        type: 'command_done',
        steps: outcome.steps,
        open: outcome.open,
        draft: outcome.draft,
        history_entry: outcome.history_entry,
      });
      on_changed?.();
    } else {
      setWordDrafts((current) => ({ ...current, [row.block.block_id]: row.display }));
      dispatch({ type: 'command_failed', message: outcome.message });
    }
  }

  async function runFrameCommand(command: unknown) {
    if (state.save_state === 'saving') return { state: 'refused', message: 'The last change is still being saved.' };
    dispatch({ type: 'command_start' });
    const outcome = await sendFrameCommand(quizSteps, state.open, command as EditorCommand, state.draft, deps);
    if (!outcome.ok) {
      dispatch({ type: 'command_failed', message: outcome.message });
      return { state: 'refused', message: outcome.message };
    }
    dispatch({
      type: 'command_done',
      steps: outcome.steps,
      open: outcome.open,
      draft: outcome.draft,
      history_entry: outcome.history_entry,
    });
    on_changed?.();
    return { state: 'done', details: { revision: outcome.steps.revision } };
  }

  async function discardChanges() {
    let message: string | null = null;
    if (on_discard) {
      try {
        const result = await on_discard();
        message = typeof result === 'string' && result ? result : DISCARDED_NOTE;
      } catch (error) {
        dispatch({ type: 'command_failed', message: error instanceof Error && error.message ? error.message : 'That did not work.' });
        return;
      }
    } else {
      message = NOTHING_TO_DISCARD;
    }
    setWordDrafts({});
    dispatch({ type: 'discard', message });
  }

  async function requestPublish() {
    if (state.publish === 'asking' || state.publish === 'waiting') return;
    if (placeholderReasons.length > 0) {
      dispatch({ type: 'publish_failed', message: `${PLACEHOLDER_NOTE_PREFIX} ${placeholderReasons[0]}` });
      return;
    }
    dispatch({ type: 'publish_start' });
    const outcome = await askToPublish(
      {
        steps: quizSteps,
        draft: state.draft,
        previews,
        now_ms,
        revision: quizSteps.revision,
        run_id: campaign_run_id,
      },
      { run_command },
    );
    if (outcome.ok) dispatch({ type: 'publish_done', message: WAITING_FOR_YES_LABEL });
    else dispatch({ type: 'publish_failed', message: outcome.message ?? 'That did not work.' });
  }

  const openIsFrame = state.open.kind === 'frame';
  const items = quizCardItems(quizSteps);
  const walkMap = previewMap(state);
  const currentBox = previewCurrentBox(state.preview, walkMap);
  const previewStep = stepForBox(quizSteps, walkMap, currentBox?.box_id ?? null);
  const atEnd = previewIsEnd(quizSteps, walkMap, currentBox?.box_id ?? null);
  const endName = atEnd ? previewEndName(quizSteps, walkMap, currentBox?.box_id ?? null) : '';
  const previewOutgoing = previewConnections(state);
  const canGoBack = state.preview.path.length > 1;
  const previewPageRef = previewStep?.preview_page ?? currentBox?.box_id ?? '';

  return (
    <div
      className="fs-quiz"
      data-screen="quiz"
      data-mode={state.mode}
      data-device={state.device}
      data-quiz-id={quiz_id}
      data-revision={quizSteps.revision}
    >
      <style>{QUIZ_CSS}</style>

      <TopBar
        state={state}
        quizId={quiz_id}
        phone={phone}
        placeholderReasons={placeholderReasons}
        campaignHref={campaignHref}
        convertFlowHref={convertFlowHref}
        onBack={(event) => {
          if (navigate) {
            event.preventDefault();
            navigate('/c/new');
          }
        }}
        onEdit={() => dispatch({ type: 'set_mode', mode: 'edit' })}
        onPreview={() => dispatch({ type: 'set_mode', mode: 'preview' })}
        onMap={() => dispatch({ type: 'set_mode', mode: 'map' })}
        onDevice={(device) => dispatch({ type: 'set_device', device })}
        onDiscard={() => void discardChanges()}
        onAsk={() => void requestPublish()}
      />

      <div className="fs-quiz-body">
        <aside className="fs-quiz-steps" aria-label={STEPS_HEADING}>
          <header className="fs-quiz-steps-head">
            <h2>{STEPS_HEADING}</h2>
            <button
              type="button"
              className="fs-quiz-new"
              data-command="quiz.add_step"
              disabled={state.save_state === 'saving'}
              onClick={() => void runStep('add')}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{NEW_STEP_LABEL}</span>
            </button>
          </header>

          <div className="fs-quiz-cards" role="list" aria-label={STEPS_HEADING}>
            {items.map((item) => {
              if (item.kind === 'frame') {
                const isOpen = openIsFrame;
                return (
                  <div
                    key="frame"
                    role="listitem"
                    className={cx('fs-quiz-card', 'fs-quiz-frame-card', isOpen && 'fs-quiz-card-open')}
                    data-item="frame"
                    data-page-ref={quizSteps.frame.frame_page}
                    aria-current={isOpen ? 'true' : undefined}
                  >
                    <button
                      type="button"
                      className="fs-quiz-card-main"
                      aria-pressed={isOpen}
                      onClick={() => dispatch({ type: 'select', item: { kind: 'frame' } })}
                    >
                      <PictureThumb pictureRef={item.picture_ref} label={item.name} />
                      <span className="fs-quiz-card-text">
                        <span className="fs-quiz-frame-name">{item.name}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="fs-quiz-change"
                      aria-label={`${CHANGE_LABEL} ${item.name}`}
                      onClick={() => changeOpen({ kind: 'frame' })}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      <span>{CHANGE_LABEL}</span>
                    </button>
                  </div>
                );
              }
              const step = item.step;
              const isOpen = state.open.kind === 'step' && state.open.step_id === step.step_id;
              const stepItem: QuizOpenItem = { kind: 'step', step_id: step.step_id };
              return (
                <div
                  key={step.step_id}
                  role="listitem"
                  className={cx('fs-quiz-card', isOpen && 'fs-quiz-card-open')}
                  data-item="step"
                  data-step-id={step.step_id}
                  data-step-number={step.step_number}
                  data-page-ref={step.preview_page}
                  aria-current={isOpen ? 'true' : undefined}
                >
                  <button
                    type="button"
                    className="fs-quiz-card-main"
                    aria-pressed={isOpen}
                    onClick={() => dispatch({ type: 'select', item: stepItem })}
                  >
                    <span className="fs-quiz-num">{step.step_number}</span>
                    <PictureThumb pictureRef={step.preview_picture_ref} label={step.step_name} />
                    <span className="fs-quiz-card-text">
                      <span className="fs-quiz-step-name">{step.step_name}</span>
                      {item.is_last ? <Tag tone="accent">{LAST_STEP_LABEL}</Tag> : null}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="fs-quiz-change"
                    aria-label={`${CHANGE_LABEL} ${step.step_name}`}
                    onClick={() => changeOpen(stepItem)}
                  >
                    <Pencil size={13} aria-hidden="true" />
                    <span>{CHANGE_LABEL}</span>
                  </button>
                  <details className="fs-quiz-card-menu">
                    <summary className="fs-quiz-menu-btn" aria-label={`Actions for ${step.step_name}`}>
                      <MoreHorizontal size={14} aria-hidden="true" />
                    </summary>
                    <div className="fs-quiz-menu" role="menu" aria-label={`Actions for ${step.step_name}`}>
                      <button
                        type="button"
                        role="menuitem"
                        className="fs-quiz-menu-item"
                        data-command="quiz.move_step_up"
                        disabled={state.save_state === 'saving'}
                        onClick={() => void runStep('move_up', stepItem)}
                      >
                        <ChevronUp size={13} aria-hidden="true" />
                        <span>Move up</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="fs-quiz-menu-item"
                        data-command="quiz.move_step_down"
                        disabled={state.save_state === 'saving'}
                        onClick={() => void runStep('move_down', stepItem)}
                      >
                        <ChevronDown size={13} aria-hidden="true" />
                        <span>Move down</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="fs-quiz-menu-item"
                        data-command="quiz.remove_step"
                        disabled={state.save_state === 'saving'}
                        onClick={() => void runStep('remove', stepItem)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    </div>
                  </details>
                </div>
              );
            })}
          </div>

          <section className="fs-quiz-history" aria-label={HISTORY_HEADING}>
            <h3>{HISTORY_HEADING}</h3>
            {state.history.length === 0 ? (
              <p className="fs-quiz-history-empty">{NO_HISTORY}</p>
            ) : (
              <ol className="fs-quiz-history-list">
                {state.history.map((entry) => (
                  <li key={`${entry.revision}-${entry.at}`} className="fs-quiz-history-item" data-history-revision={entry.revision}>
                    <span className="fs-quiz-history-meta">
                      {entry.at} · {HISTORY_BY_LABELS[entry.by] ?? entry.by}
                    </span>
                    <span>{entry.description}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </aside>

        <section className="fs-quiz-middle" aria-label="Quiz step">
          {state.mode === 'map' ? (
            <div id={`fs-slot-${MAP_VIEW_SLOT}`} data-slot={MAP_VIEW_SLOT} className="fs-quiz-slot">
              {map_view ? (
                map_view({ target: previewTarget(quiz_id) }, (step_id) => changeOpen({ kind: 'step', step_id }))
              ) : (
                <p className="fs-quiz-slot-empty" data-slot-placeholder={MAP_VIEW_SLOT}>
                  {NO_MAP_NOTE}
                </p>
              )}
            </div>
          ) : state.mode === 'preview' ? (
            <div className="fs-quiz-preview" data-preview="true">
              {!currentBox ? (
                <p className="fs-quiz-slot-empty" data-preview-unavailable="true">
                  {PREVIEW_NEEDS_MAP}
                </p>
              ) : atEnd ? (
                <div className="fs-quiz-preview-end" data-end-box={currentBox.box_id}>
                  <h2>{endName || 'The end of this path'}</h2>
                  <p>This path leads to {endName || 'the end of this path'}.</p>
                  <div className="fs-quiz-preview-actions">
                    <button
                      type="button"
                      className="fs-quiz-btn"
                      data-preview-action="back"
                      disabled={!canGoBack}
                      onClick={() => dispatch({ type: 'preview_back' })}
                    >
                      {BACK_LABEL}
                    </button>
                    <button
                      type="button"
                      className="fs-quiz-btn"
                      data-preview-action="restart"
                      onClick={() => dispatch({ type: 'preview_restart' })}
                    >
                      {START_OVER_LABEL}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="fs-quiz-preview-head">
                    <h2 className="fs-quiz-preview-title">
                      {previewStep
                        ? `Step ${previewStep.step_number} of ${quizSteps.steps.length}: ${previewStep.step_name}`
                        : currentBox.box_name}
                    </h2>
                    <button
                      type="button"
                      className="fs-quiz-btn"
                      data-preview-action="back"
                      disabled={!canGoBack}
                      onClick={() => dispatch({ type: 'preview_back' })}
                    >
                      {BACK_LABEL}
                    </button>
                  </div>
                  <div id={`fs-slot-${EDITOR_FRAME_SLOT}`} data-slot={EDITOR_FRAME_SLOT} className="fs-quiz-slot">
                    {editor_frame ? (
                      editor_frame({
                        page_ref: previewPageRef,
                        revision: quizSteps.revision,
                        quiz_id,
                      })
                    ) : (
                      <p className="fs-quiz-slot-empty" data-slot-placeholder={EDITOR_FRAME_SLOT}>
                        {currentBox.box_name}
                      </p>
                    )}
                  </div>
                  <div className="fs-quiz-preview-choices" role="group" aria-label="Answers">
                    {previewOutgoing.length === 0 ? (
                      <p className="fs-quiz-words-note">This step has no way forward.</p>
                    ) : (
                      previewOutgoing.map((connection: PreviewConnection, index: number) => (
                        <button
                          key={`${connection.from_box_id}-${connection.to_box_id}-${index}`}
                          type="button"
                          className="fs-quiz-choice"
                          data-choice-label={connection.label}
                          data-to-box={connection.to_box_id}
                          onClick={() => dispatch({ type: 'preview_choose', connection })}
                        >
                          {previewChoiceLabel(connection.label)}
                        </button>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div
              className={cx(
                'fs-quiz-stage',
                state.device === 'tablet' && 'fs-quiz-stage-tablet',
                state.device === 'phone' && 'fs-quiz-stage-phone',
              )}
              data-width={state.device === 'desktop' ? 'full' : state.device === 'tablet' ? '820' : '390'}
            >
              <div id={`fs-slot-${EDITOR_FRAME_SLOT}`} data-slot={EDITOR_FRAME_SLOT} className="fs-quiz-slot">
                {editor_frame && openPage ? (
                  editor_frame(
                    { page_ref: openPage, revision: quizSteps.revision, quiz_id },
                    { block_map: openBlockMapNow, run_command: runFrameCommand },
                  )
                ) : (
                  <p className="fs-quiz-slot-empty" data-slot-placeholder={EDITOR_FRAME_SLOT}>
                    {SLOT_MISSING_EDITOR}
                  </p>
                )}
              </div>
              {previews && openHtml && wrows.length > 0 ? (
                <WordsEditor
                  rows={wrows}
                  drafts={wordDrafts}
                  saving={state.save_state === 'saving'}
                  onDraft={(blockId, value) => setWordDrafts((current) => ({ ...current, [blockId]: value }))}
                  onSave={(row) => void saveWords(row)}
                />
              ) : (
                <p className="fs-quiz-words-note" data-words-note="true">
                  {previews && openHtml && openBlockMapNow ? NO_WORDS : NO_PREVIEW_WORDS}
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
