'use client';

import * as React from 'react';
import { useEffect, useReducer, useRef, type ReactNode } from 'react';
import { ArrowLeft, Eye, Monitor, Pencil, ShieldCheck, Smartphone, Tablet } from 'lucide-react';
import {
  ASK_PUBLISH_LABEL,
  BACK_LABEL,
  CHECKS_LABEL,
  CHECK_FAILED,
  CHECK_PASSED,
  CONVERT_FLOW_ACTION,
  DEVICE_LABELS,
  EDIT_LABEL,
  FORM_NOTICE,
  OPENING_LABEL,
  PREVIEW_LABEL,
  buildPreviewUrl,
  deviceWidth,
  editorReducer,
  frameKey,
  initialEditorState,
  isFormBlockedMessage,
  needsYesText,
  normalizeChecks,
  requestAskPublish,
  safeHttpsUrl,
  safePictureUrl,
  sandboxFor,
  type DeviceKind,
  type EditorPage,
  type EditorState,
  type PhaseOneCommand,
} from '../../lib/preview';
import { LoadingCard, Tag } from '../ui/primitives';

export const EDITOR_CSS = `
.fs-editor { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; width: 100%; }
.fs-editor-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; padding: var(--fs-space-sm) var(--fs-space-md); }
.fs-editor-bar-left { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; flex: 1 1 auto; }
.fs-editor-bar-centre { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-editor-bar-right { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; }
.fs-editor-back { display: inline-flex; align-items: center; gap: var(--fs-space-xs); min-height: var(--fs-row); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-editor-back:hover { color: var(--fs-ink); }
.fs-editor-title { display: flex; flex-direction: column; min-width: 0; }
.fs-editor-name { font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-editor-address { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-editor-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--fs-space-xs); min-height: var(--fs-row); padding: 0 var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-editor-btn:hover { color: var(--fs-ink); border-color: var(--fs-accent); }
.fs-editor-btn[aria-pressed="true"] { color: var(--fs-accent-ink); background-color: var(--fs-accent); border-color: var(--fs-accent); }
.fs-editor-btn[disabled] { opacity: 0.55; }
.fs-editor-checks { margin: 0 var(--fs-space-md); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-editor-checks h2 { margin: 0 0 var(--fs-space-sm); font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-editor-check-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--fs-space-xs); }
.fs-editor-check-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); font-size: var(--fs-text-label); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-editor-check-detail { color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-editor-needs-yes { font-size: var(--fs-text-label); color: var(--fs-amber-ink); background-color: var(--fs-amber-soft); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); padding: var(--fs-space-xs) var(--fs-space-sm); overflow-wrap: anywhere; }
.fs-editor-error { font-size: var(--fs-text-label); color: var(--fs-danger); overflow-wrap: anywhere; }
.fs-editor-stage { margin: 0 auto; width: 100%; min-width: 0; position: relative; }
.fs-editor-stage-tablet { max-width: 820px; }
.fs-editor-stage-phone { max-width: 390px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); padding: var(--fs-space-sm); background-color: var(--fs-panel-raised); }
.fs-editor-stage-phone.fs-editor-stage-preview { border: 0; padding: 0; background-color: transparent; border-radius: 0; }
.fs-editor-frame { display: block; width: 100%; height: 560px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); }
.fs-editor-stage-preview .fs-editor-frame { border: 0; border-radius: 0; }
.fs-editor-slots { position: relative; min-width: 0; }
.fs-editor-notice { margin: 0 auto; max-width: 820px; padding: var(--fs-space-sm) var(--fs-space-md); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); color: var(--fs-amber-ink); font-size: var(--fs-text-label); text-align: center; overflow-wrap: anywhere; }
.fs-editor-external { display: flex; flex-direction: column; align-items: center; gap: var(--fs-space-md); padding: var(--fs-space-xl) var(--fs-space-md); min-width: 0; }
.fs-editor-external-picture { display: block; max-width: 100%; height: auto; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); }
.fs-editor-external-action { display: inline-flex; align-items: center; min-height: var(--fs-row); padding: 0 var(--fs-space-lg); border-radius: var(--fs-radius-small); background-color: var(--fs-accent); color: var(--fs-accent-ink); font-size: var(--fs-text-body); font-weight: 600; }
.fs-editor-loading { display: flex; justify-content: center; padding: var(--fs-space-xxl) var(--fs-space-md); }
.fs-editor-load-error { display: flex; flex-direction: column; align-items: center; gap: var(--fs-space-md); padding: var(--fs-space-xl) var(--fs-space-md); text-align: center; }
@media (max-width: 767px) {
  .fs-editor { gap: var(--fs-space-xs); }
  .fs-editor-bar { padding: var(--fs-space-sm); }
  .fs-editor-bar-left, .fs-editor-bar-right { flex-basis: 100%; }
  .fs-editor-frame { height: 480px; }
}
`;

export type EditorFrameProps = {
  page: EditorPage;
  title?: string;
  address?: string;
  back_href?: string;
  back_label?: string;
  load_state?: 'loading' | 'ready' | 'error';
  error_message?: string;
  checks?: unknown;
  publish_approval?: { kind: string; status: string } | null;
  phone?: boolean;
  initial_device?: DeviceKind;
  initial_mode?: 'edit' | 'preview';
  initial_state?: Partial<EditorState>;
  run_command?: (command: PhaseOneCommand) => Promise<unknown> | unknown;
  selection_slot?: ReactNode;
  blocks_slot?: ReactNode;
  page_chooser_slot?: ReactNode;
  saved_mark_slot?: ReactNode;
  history_slot?: ReactNode;
};

const DEVICE_ICONS: Record<DeviceKind, typeof Monitor> = {
  desktop: Monitor,
  tablet: Tablet,
  phone: Smartphone,
};

export function EditorFrame(props: EditorFrameProps) {
  const { page } = props;
  const backHref = props.back_href ?? '/c/new';
  const backLabel = props.back_label ?? BACK_LABEL;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const stored = page.kind === 'stored' ? page : null;
  const [state, dispatch] = useReducer(
    editorReducer,
    stored ?? { campaign_id: page.campaign_id, page_id: page.page_id, revision: 1 },
    (address) =>
      initialEditorState(address, {
        device: props.initial_device,
        mode: props.initial_mode,
        ...props.initial_state,
      }),
  );

  // A blocked form inside the frame is the only message the frame may send
  // here, and only from the frame itself; it carries no form data.
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const fromFrame = iframeRef.current !== null && event.source === iframeRef.current.contentWindow;
      if (isFormBlockedMessage(event.data, fromFrame)) dispatch({ type: 'form_blocked' });
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Waiting ends when the publish approval is decided elsewhere.
  const approval = props.publish_approval ?? null;
  const decided =
    approval?.kind === 'publish' && approval.status !== 'pending' ? approval.status : null;
  useEffect(() => {
    if (decided) dispatch({ type: 'publish_decided' });
  }, [decided]);

  if (page.kind === 'external') {
    const pictureUrl = safePictureUrl(page.picture_url);
    const actionUrl = safeHttpsUrl(page.convert_and_flow_url);
    return (
      <div className="fs-editor" data-screen="editor" data-mode="external">
        <style>{EDITOR_CSS}</style>
        <div className="fs-editor-bar">
          <a className="fs-editor-back" href={backHref}>
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{backLabel}</span>
          </a>
          {props.title ? <span className="fs-editor-name">{props.title}</span> : null}
        </div>
        <div className="fs-editor-external">
          {pictureUrl ? (
            <img
              className="fs-editor-external-picture"
              src={pictureUrl}
              alt={props.title ?? 'Page picture'}
            />
          ) : (
            <Tag>Picture not available</Tag>
          )}
          {actionUrl ? (
            <a className="fs-editor-external-action" href={actionUrl}>
              {CONVERT_FLOW_ACTION}
            </a>
          ) : null}
        </div>
      </div>
    );
  }

  if (props.load_state === 'loading') {
    return (
      <div className="fs-editor" data-screen="editor" data-load="loading">
        <style>{EDITOR_CSS}</style>
        <div className="fs-editor-loading">
          <LoadingCard label={OPENING_LABEL} lines={4} />
        </div>
      </div>
    );
  }

  if (props.load_state === 'error') {
    return (
      <div className="fs-editor" data-screen="editor" data-load="error">
        <style>{EDITOR_CSS}</style>
        <div className="fs-editor-load-error" role="alert">
          <p>{props.error_message ?? 'This page could not be opened.'}</p>
          <a className="fs-editor-btn" href={backHref}>
            {backLabel}
          </a>
        </div>
      </div>
    );
  }

  const address = state.address;
  const src = buildPreviewUrl(address);
  const report = normalizeChecks(props.checks);
  const yesText = needsYesText(state, approval);
  const asking = state.publish === 'asking';
  const stageClass = [
    'fs-editor-stage',
    state.device === 'tablet' ? 'fs-editor-stage-tablet' : '',
    state.device === 'phone' ? 'fs-editor-stage-phone' : '',
    state.mode === 'preview' ? 'fs-editor-stage-preview' : '',
  ]
    .filter(Boolean)
    .join(' ');

  async function askPublish() {
    if (asking || state.publish === 'waiting' || !stored) return;
    dispatch({ type: 'ask_publish_start' });
    const result = await requestAskPublish(stored, { run_command: props.run_command });
    if (result.ok) dispatch({ type: 'ask_publish_done' });
    else dispatch({ type: 'ask_publish_failed', message: result.message ?? 'That did not work.' });
  }

  return (
    <div
      className="fs-editor"
      data-screen="editor"
      data-mode={state.mode}
      data-device={state.device}
      data-revision={address.revision}
    >
      <style>{EDITOR_CSS}</style>

      <div className="fs-editor-bar">
        <div className="fs-editor-bar-left">
          <a className="fs-editor-back" href={backHref} aria-label={backLabel}>
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{backLabel}</span>
          </a>
          <div className="fs-editor-title">
            {props.title ? <span className="fs-editor-name">{props.title}</span> : null}
            {props.address ? <span className="fs-editor-address">{props.address}</span> : null}
          </div>
          <button
            type="button"
            className="fs-editor-btn"
            aria-expanded={state.checks_open}
            aria-controls="fs-editor-checks-panel"
            onClick={() => dispatch({ type: 'toggle_checks' })}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{CHECKS_LABEL}</span>
          </button>
          <div id="fs-slot-editor-page-chooser" data-slot="editor-page-chooser">
            {props.page_chooser_slot ?? null}
          </div>
          <div id="fs-slot-editor-saved-mark" data-slot="editor-saved-mark">
            {props.saved_mark_slot ?? null}
          </div>
        </div>

        <div className="fs-editor-bar-centre" role="group" aria-label="Width and mode">
          {props.phone ? null : (
            <>
              {(Object.keys(DEVICE_LABELS) as DeviceKind[]).map((device) => {
                const Icon = DEVICE_ICONS[device];
                return (
                  <button
                    key={device}
                    type="button"
                    className="fs-editor-btn"
                    aria-pressed={state.device === device}
                    aria-label={DEVICE_LABELS[device]}
                    title={DEVICE_LABELS[device]}
                    onClick={() => dispatch({ type: 'set_device', device })}
                  >
                    <Icon size={14} aria-hidden="true" />
                    <span>{DEVICE_LABELS[device]}</span>
                  </button>
                );
              })}
            </>
          )}
          <button
            type="button"
            className="fs-editor-btn"
            aria-pressed={state.mode === 'edit'}
            onClick={() => dispatch({ type: 'set_mode', mode: 'edit' })}
          >
            <Pencil size={14} aria-hidden="true" />
            <span>{EDIT_LABEL}</span>
          </button>
          <button
            type="button"
            className="fs-editor-btn"
            aria-pressed={state.mode === 'preview'}
            onClick={() => dispatch({ type: 'set_mode', mode: 'preview' })}
          >
            <Eye size={14} aria-hidden="true" />
            <span>{PREVIEW_LABEL}</span>
          </button>
        </div>

        <div className="fs-editor-bar-right">
          <div id="fs-slot-editor-history" data-slot="editor-history">
            {props.history_slot ?? null}
          </div>
          {yesText ? (
            <span className="fs-editor-needs-yes" role="status">
              {yesText}
            </span>
          ) : (
            <button
              type="button"
              className="fs-editor-btn"
              disabled={asking}
              onClick={() => void askPublish()}
            >
              {ASK_PUBLISH_LABEL}
            </button>
          )}
          {state.publish === 'error' && state.publish_error ? (
            <span className="fs-editor-error" role="alert">
              {state.publish_error}
            </span>
          ) : null}
        </div>
      </div>

      {state.checks_open ? (
        <section className="fs-editor-checks" id="fs-editor-checks-panel" aria-label={CHECKS_LABEL}>
          <h2>{CHECKS_LABEL}</h2>
          {report.measured.length === 0 && report.look.length === 0 ? (
            <p className="fs-editor-check-detail">No checks were stored for this revision yet.</p>
          ) : (
            <ul className="fs-editor-check-list">
              {report.measured.map((check) => (
                <li key={check.name} className="fs-editor-check-line">
                  <Tag tone={check.passed ? 'green' : 'amber'}>
                    {check.passed ? CHECK_PASSED : CHECK_FAILED}
                  </Tag>
                  <span>{check.name}</span>
                  {check.detail ? <span className="fs-editor-check-detail">{check.detail}</span> : null}
                </li>
              ))}
              {report.look.map((look, index) => (
                <li key={`${look.line}-${index}`} className="fs-editor-check-line">
                  <span>{look.line}</span>
                  {look.reason ? <span className="fs-editor-check-detail">{look.reason}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {state.form_notice && state.mode === 'preview' ? (
        <p className="fs-editor-notice" role="status">
          {FORM_NOTICE}
        </p>
      ) : null}

      <div className={stageClass} data-width={deviceWidth(state.device) ?? 'full'}>
        {src ? (
          <iframe
            ref={iframeRef}
            key={frameKey(address)}
            className="fs-editor-frame"
            src={src}
            sandbox={sandboxFor(state.mode)}
            referrerPolicy="no-referrer"
            title={props.title ?? 'Page preview'}
          />
        ) : null}
        {state.mode === 'edit' ? (
          <div className="fs-editor-slots">
            <div id="fs-slot-editor-selection" data-slot="editor-selection">
              {props.selection_slot ?? null}
            </div>
            <div id="fs-slot-editor-blocks" data-slot="editor-blocks">
              {props.blocks_slot ?? null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
