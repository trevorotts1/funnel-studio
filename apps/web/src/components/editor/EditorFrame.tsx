'use client';

import * as React from 'react';
import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  Cog,
  Eye,
  Monitor,
  Pencil,
  ShieldCheck,
  Smartphone,
  Tablet,
} from 'lucide-react';
import { apiFetch } from '../../lib/auth/client';
import {
  ASKING_LABEL,
  ASK_TO_PUBLISH_LABEL,
  BACK_LABEL,
  BACK_TEXT,
  DEVICES,
  DEVICE_LABELS,
  EDITOR_MODES,
  MODE_LABELS,
  OPEN_IN_CONVERT_AND_FLOW_LABEL,
  OPEN_WEB_ADDRESS_LABEL,
  OPENING_PAGE_LABEL,
  PAGE_LOAD_FAILED_TITLE,
  PREVIEW_SANDBOX,
  buildPreviewDocument,
  checksView,
  deviceWidth,
  editorBackHref,
  editorReducer,
  initialEditorState,
  loadPreviewHtml,
  previewMessageAction,
  publishBanner,
  queueAskToPublish,
  resolveEditorAddress,
  safeHttpsUrl,
  safePictureSrc,
  shouldLoadPreview,
  type Approval,
  type ApprovalRequest,
  type BlockMap,
  type EditorAddress,
  type EditorCommand,
  type EditorDevice,
  type EditorMode,
  type EditorPageInfo,
  type EditorState,
  type PreviewAddress,
  type StoredChecks,
} from '../../lib/preview';
import { blockMapSchema } from '../../lib/contract';
import { annotateHtml, hiddenBlockIds, selectionChannel, selectionScriptBody } from '../../lib/select';
import { timeWords } from '../../lib/cards';
import { StoredPicture } from '../cards/StoredPicture';
import { slotElementId } from '../frame/AppFrame';
import { OlderVersionMark } from '../history';
import { Button, LoadingCard, cx } from '../ui/primitives';
import { EDITOR_CSS } from './editor-css';

// S6 — the page editor's frame: top bar, the page in its locked safe frame at
// desktop, tablet (820) and phone (390 inside an outline), Edit and Preview.
// Selecting and changing things belong to F81 and F82; versions, history, undo
// and redo belong to F83. They mount through the editor slots below.

export type EditorFrameRunCommand = (command: unknown) => Promise<unknown> | unknown;

export type EditorSelectionSlotProps = {
  page_ref: string;
  revision: number;
  block_map: BlockMap;
  html?: string;
  brand_colours?: readonly string[];
  run_command?: EditorFrameRunCommand;
  on_revision?: (revision: number) => void;
  on_select_block?: (block_id: string | null) => void;
};

export type EditorBlocksSlotProps = EditorSelectionSlotProps & {
  selected_block_id: string | null;
  hidden_block_ids?: readonly string[];
};

export type EditorRevisionSlotProps = {
  page_ref: string;
  revision: number;
  run_command?: EditorFrameRunCommand;
  on_revision?: (revision: number) => void;
  // Shows an older revision in the frame; null goes back to the current one.
  on_view_revision?: (revision: number | null) => void;
};

export type EditorSavedMarkSlotProps = {
  page_ref: string;
  revision: number;
  outcome?: unknown;
};

export type EditorSlots = {
  'editor-selection'?: (props: EditorSelectionSlotProps) => ReactNode;
  'editor-blocks'?: (props: EditorBlocksSlotProps) => ReactNode;
  'editor-page-chooser'?: (props: EditorRevisionSlotProps) => ReactNode;
  'editor-saved-mark'?: (props: EditorSavedMarkSlotProps) => ReactNode;
  'editor-history'?: (props: EditorRevisionSlotProps) => ReactNode;
};

export type EditorFrameProps = {
  page_ref?: string;
  campaign?: string;
  page?: string;
  revision?: number;
  // The host raises it when stored files may have appeared: a page not shown yet is asked for again.
  reload?: number;
  quiz_id?: string;
  chat_id?: string | null;
  page_info?: EditorPageInfo | null;
  checks?: StoredChecks | null;
  block_map?: BlockMap | null;
  selected_block_id?: string | null;
  on_select_block?: (block_id: string | null) => void;
  approval?: Approval | null;
  publish_request?: ApprovalRequest | null;
  is_draft?: boolean;
  brand_colours?: readonly string[];
  run_command?: EditorFrameRunCommand;
  on_revision?: (revision: number) => void;
  // The last change's answer from the engine, for the saved mark.
  saved_outcome?: unknown;
  session_token?: string | null;
  fetchImpl?: typeof fetch;
  selection_script?: string | null;
  slots?: EditorSlots;
  initial_state?: Partial<EditorState>;
};

function EditorSlot({
  name,
  className,
  children,
}: {
  name: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cx('fs-editor-slot', className)} id={slotElementId(name)} data-slot={name}>
      {children}
    </div>
  );
}

function BackLink({ chatId }: { chatId?: string | null }) {
  return (
    <a className="fs-icon-btn" href={editorBackHref(chatId)} aria-label={BACK_LABEL} title={BACK_LABEL}>
      <ArrowLeft size={16} aria-hidden="true" />
    </a>
  );
}

function PageSettings({ pageInfo }: { pageInfo?: EditorPageInfo | null }) {
  return (
    <details className="fs-editor-disclosure" data-editor="page-settings">
      <summary>
        <Cog size={14} aria-hidden="true" />
        <span>Page settings</span>
      </summary>
      <div className="fs-editor-panel">
        <h2 className="fs-editor-panel-title">Page settings</h2>
        {pageInfo ? (
          <>
            <p className="fs-editor-panel-row">
              <span className="fs-editor-panel-label">Name</span>
              <span data-page-name="true">{pageInfo.name || 'Not stored yet.'}</span>
            </p>
            <p className="fs-editor-panel-row">
              <span className="fs-editor-panel-label">Web address</span>
              <span data-page-address="true">{pageInfo.address || 'Not stored yet.'}</span>
            </p>
          </>
        ) : (
          <p className="fs-editor-panel-row">Page name and web address are not stored yet.</p>
        )}
      </div>
    </details>
  );
}

function ChecksPanel({ checks, revision }: { checks?: StoredChecks | null; revision: number }) {
  const view = checksView(checks ?? null, revision);
  return (
    <details className="fs-editor-disclosure" data-editor="checks">
      <summary>
        <ShieldCheck size={14} aria-hidden="true" />
        <span>Checks</span>
      </summary>
      <div className="fs-editor-panel" data-checks-panel="true">
        <h2 className="fs-editor-panel-title">Page checks</h2>
        {!view.available ? (
          <p className="fs-editor-panel-row">{view.reason}</p>
        ) : (
          <>
            <p className="fs-editor-panel-row">
              <span className="fs-editor-panel-label">Look</span>
              <span data-look-result={view.look}>{view.look}</span>
            </p>
            <section aria-label="Look lines">
              <h3 className="fs-editor-panel-title">Look lines</h3>
              {view.look_lines.length === 0 ? (
                // The stored look keeps a line only when it failed, so an empty list is said as what it means.
                <p className="fs-editor-panel-row" data-no-look-lines="true">
                  {view.look === 'not looked at'
                    ? 'Nobody has looked at this page yet.'
                    : view.look === 'blocked'
                      ? 'The look did not pass, and it stored no failing line.'
                      : 'The look passed. No look line failed.'}
                </p>
              ) : (
                <ul className="fs-editor-panel-list">
                  {view.look_lines.map((line, index) => (
                    <li key={index} data-look-line="true">
                      <span className="fs-editor-check-reason">{line}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section aria-label="Measured checks">
              <h3 className="fs-editor-panel-title">Measured checks</h3>
              {view.measured.length === 0 ? (
                <p className="fs-editor-panel-row">No measured checks were stored.</p>
              ) : (
                <ul className="fs-editor-panel-list">
                  {view.measured.map((check, index) => (
                    <li
                      key={`${check.check_name}-${index}`}
                      data-check-name={check.check_name}
                      data-passed={check.passed ? 'true' : 'false'}
                    >
                      <span className="fs-editor-check-name">{check.check_name}</span>
                      <span className="fs-editor-check-state" data-passed={check.passed ? 'true' : 'false'}>
                        {check.passed ? 'passed' : 'failed'}
                      </span>
                      {check.reason ? <span className="fs-editor-check-reason">{check.reason}</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </details>
  );
}

function NotProductPage({
  pageInfo,
  chatId,
}: {
  pageInfo: EditorPageInfo;
  chatId?: string | null;
}) {
  const picture = safePictureSrc(pageInfo.picture_src);
  const stored = /^\/api\/files\/([^?]+)$/.exec(picture ?? '')?.[1]; // asked for with the session, as inside Command Center there is no cookie
  const shown = { className: 'fs-editor-not-product-picture', alt: `Picture of ${pageInfo.name || 'this page'}` };
  const convertAndFlow = safeHttpsUrl(pageInfo.convert_and_flow_url);
  const target = convertAndFlow ?? safeHttpsUrl(pageInfo.address);
  return (
    <div className="fs-editor" data-screen="editor" data-source="none">
      <style>{EDITOR_CSS}</style>
      <div className="fs-editor-topbar">
        <div className="fs-editor-topbar-group">
          <BackLink chatId={chatId} />
        </div>
      </div>
      <div className="fs-editor-not-product" data-not-product-page="true">
        <h1 className="fs-editor-not-product-title">{pageInfo.name || 'This page'}</h1>
        {picture ? (
          <>
            {stored ? <StoredPicture pictureRef={decodeURIComponent(stored)} {...shown} /> : <img src={picture} {...shown} />}
            {pageInfo.picture_taken_at ? (
              <p className="fs-editor-not-product-line">Picture taken {timeWords(pageInfo.picture_taken_at)}.</p>
            ) : null}
          </>
        ) : (
          <p className="fs-editor-not-product-line">No picture is stored for this page.</p>
        )}
        <p className="fs-editor-not-product-line">
          This page was not made here, so it has no stored source to edit.
        </p>
        {target ? (
          <a
            className="fs-btn fs-btn-primary"
            href={target}
            target="_blank"
            rel="noopener noreferrer"
            data-convert-and-flow-action={convertAndFlow ? 'true' : undefined}
          >
            {convertAndFlow ? OPEN_IN_CONVERT_AND_FLOW_LABEL : OPEN_WEB_ADDRESS_LABEL}
          </a>
        ) : null}
      </div>
    </div>
  );
}

function DeviceIcon({ device }: { device: EditorDevice }) {
  if (device === 'tablet') return <Tablet size={14} aria-hidden="true" />;
  if (device === 'phone') return <Smartphone size={14} aria-hidden="true" />;
  return <Monitor size={14} aria-hidden="true" />;
}

export function EditorFrame({
  page_ref,
  campaign,
  page,
  revision,
  reload = 0,
  quiz_id,
  chat_id,
  page_info,
  checks,
  block_map,
  selected_block_id,
  on_select_block,
  approval,
  publish_request,
  is_draft,
  brand_colours,
  run_command,
  on_revision,
  saved_outcome,
  session_token,
  fetchImpl,
  selection_script,
  slots,
  initial_state,
}: EditorFrameProps) {
  const propRevision = typeof revision === 'number' ? revision : undefined;

  let address: EditorAddress | null = null;
  let addressError: string | null = null;
  try {
    address = resolveEditorAddress({
      page_ref,
      campaign,
      page,
      revision: propRevision ?? initial_state?.revision ?? 1,
    });
  } catch (error) {
    addressError = error instanceof Error && error.message ? error.message : 'No page was named.';
  }

  // The older revision history is showing. The current one stays loaded beneath it.
  const [older, setOlder] = useState<{ revision: number; html?: string; reason?: string } | null>(null);
  const [state, dispatch] = useReducer(
    editorReducer,
    { ...initial_state, revision: initial_state?.revision ?? propRevision ?? address?.revision ?? 1 },
    initialEditorState,
  );
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const fetchRef = useRef<typeof fetch | undefined>(fetchImpl);
  fetchRef.current = fetchImpl;
  const tokenRef = useRef<string | null | undefined>(session_token);
  tokenRef.current = session_token;

  const hasSource = shouldLoadPreview(page_info);
  const addressCampaign = address?.campaign ?? null;
  const addressPage = address?.page ?? null;
  // A revision given by the host (the route's query or F84's open step) is the
  // one shown; the reducer holds the same revision once its preview arrives.
  const shownRevision = propRevision ?? state.revision;
  const revisionPending = shownRevision !== state.revision;
  const currentStatus = revisionPending ? 'loading' : state.status;
  const currentHtml = revisionPending ? null : state.html;
  const displayStatus = !older ? currentStatus : older.html !== undefined ? 'ready' : older.reason ? 'failed' : 'loading';
  const loadedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!hasSource || !addressCampaign || !addressPage) return;
    let cancelled = false;
    const shown: PreviewAddress = {
      campaign: addressCampaign,
      page: addressPage,
      revision: shownRevision,
    };
    const key = JSON.stringify(shown);
    if (loadedRef.current === key) return; // a reload leaves a page already on screen alone
    loadedRef.current = null;
    dispatch({ type: 'preview_loading', revision: shownRevision });
    void loadPreviewHtml(shown, {
      fetchImpl: fetchRef.current ?? (tokenRef.current ? undefined : apiFetch), // the framed session rides as a header
      sessionToken: tokenRef.current,
    }).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        loadedRef.current = key;
        dispatch({ type: 'preview_loaded', html: result.html });
      } else dispatch({ type: 'preview_failed', reason: result.reason });
    });
    return () => {
      cancelled = true;
    };
  }, [hasSource, addressCampaign, addressPage, shownRevision, reload]);

  useEffect(() => setOlder(null), [addressCampaign, addressPage, shownRevision]);

  const olderRevision = older?.revision ?? null;
  useEffect(() => {
    if (olderRevision === null || !addressCampaign || !addressPage) return;
    void loadPreviewHtml(
      { campaign: addressCampaign, page: addressPage, revision: olderRevision },
      { fetchImpl: fetchRef.current ?? (tokenRef.current ? undefined : apiFetch), sessionToken: tokenRef.current },
    ).then((result) =>
      setOlder((now) =>
        now?.revision !== olderRevision
          ? now
          : { revision: olderRevision, ...(result.ok ? { html: result.html } : { reason: result.reason }) },
      ),
    );
  }, [addressCampaign, addressPage, olderRevision]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onMessage = (event: MessageEvent) => {
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return;
      const action = previewMessageAction(event.data);
      if (action) dispatch(action);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const blockMap = useMemo<BlockMap | null>(() => {
    if (!block_map) return null;
    const parsed = blockMapSchema.safeParse(block_map);
    return parsed.success ? parsed.data : null;
  }, [block_map]);

  const previewDoc = useMemo(() => {
    if (older) return older.html === undefined ? '' : buildPreviewDocument(older.html, { mode: 'preview' });
    if (currentStatus !== 'ready' || typeof currentHtml !== 'string') return '';
    if (state.mode !== 'edit') return buildPreviewDocument(currentHtml, { mode: state.mode });
    // F81's marks are placed by the block map's offsets into the stored HTML, so they go in first.
    return buildPreviewDocument(blockMap ? annotateHtml(currentHtml, blockMap) : currentHtml, {
      mode: state.mode,
      selection_script:
        selection_script ??
        (blockMap ? selectionScriptBody({ channel: selectionChannel(blockMap.page, blockMap.revision) }) : null),
    });
  }, [older, currentStatus, currentHtml, state.mode, selection_script, blockMap]);

  const hiddenBlocks = useMemo(
    () => (blockMap && typeof currentHtml === 'string' ? hiddenBlockIds(currentHtml, blockMap) : []),
    [blockMap, currentHtml],
  );

  if (addressError || !address) {
    return (
      <div className="fs-editor" data-screen="editor" data-status="failed">
        <style>{EDITOR_CSS}</style>
        <div className="fs-editor-failed" role="alert">
          <h1 className="fs-editor-failed-title">{PAGE_LOAD_FAILED_TITLE}</h1>
          <p className="fs-editor-failed-reason">{addressError ?? 'No page was named.'}</p>
          <a className="fs-btn" href={editorBackHref(chat_id)}>
            {BACK_TEXT}
          </a>
        </div>
      </div>
    );
  }

  if (page_info && !hasSource) {
    return <NotProductPage pageInfo={page_info} chatId={chat_id} />;
  }

  const currentAddress = address;
  const pageRef = currentAddress.page_ref;
  const banner = publishBanner({
    approval: approval ?? null,
    page_ref: pageRef,
    revision: shownRevision,
    is_draft,
    asked_revision: state.asked_revision,
    asked_status: state.asked_status,
  });
  const savedMarkProps: EditorSavedMarkSlotProps = {
    page_ref: pageRef,
    revision: shownRevision,
    ...(saved_outcome !== undefined ? { outcome: saved_outcome } : {}),
  };
  const slotExtras = run_command !== undefined || on_revision !== undefined;
  function showSlotRevision(revision: number) {
    if (!Number.isInteger(revision) || revision < 1) return;
    dispatch({ type: 'show_revision', revision });
    on_revision?.(revision);
  }
  function viewRevision(viewed: number | null) {
    setOlder((now) => {
      if (viewed === null || viewed === shownRevision) return null;
      return now?.revision === viewed ? now : { revision: viewed };
    });
  }
  const revisionSlotProps: EditorRevisionSlotProps = {
    page_ref: pageRef,
    revision: shownRevision,
    ...(slotExtras
      ? {
          ...(run_command !== undefined ? { run_command } : {}),
          on_revision: showSlotRevision,
        }
      : {}),
  };

  async function askToPublish() {
    if (state.asking || banner.ask_disabled || older) return;
    dispatch({ type: 'ask_started' });
    const outcome = await queueAskToPublish({
      page_ref: pageRef,
      revision: shownRevision,
      campaign: currentAddress.campaign,
      template: publish_request ?? approval ?? null,
      run_command,
    });
    dispatch({
      type: 'ask_finished',
      ok: outcome.ok,
      message: outcome.message,
      approved: outcome.status === 'approved',
    });
  }

  const frame = (
    <iframe
      ref={iframeRef}
      className="fs-editor-frame"
      title={`Page preview: ${page_info?.name || pageRef}`}
      sandbox={PREVIEW_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={previewDoc}
      data-preview-frame="true"
      data-revision={older?.revision ?? shownRevision}
      data-mode={state.mode}
      data-device={state.device}
      onLoad={() => dispatch({ type: 'frame_loaded' })}
    />
  );

  const overlays =
    !older && displayStatus === 'ready' && state.mode === 'edit' ? (
      <>
        <EditorSlot name="editor-selection" className="fs-editor-overlay">
          {blockMap && slots?.['editor-selection']
            ? slots['editor-selection']({
                page_ref: pageRef,
                revision: shownRevision,
                block_map: blockMap,
                html: currentHtml ?? '',
                brand_colours,
                ...(slotExtras
                  ? {
                      ...(run_command !== undefined ? { run_command } : {}),
                      on_revision: showSlotRevision,
                    }
                  : {}),
                ...(on_select_block !== undefined ? { on_select_block } : {}),
              })
            : null}
        </EditorSlot>
        <EditorSlot name="editor-blocks" className="fs-editor-overlay">
          {blockMap && slots?.['editor-blocks']
            ? slots['editor-blocks']({
                page_ref: pageRef,
                revision: shownRevision,
                block_map: blockMap,
                selected_block_id: selected_block_id ?? null,
                hidden_block_ids: hiddenBlocks,
                ...(slotExtras
                  ? {
                      ...(run_command !== undefined ? { run_command } : {}),
                      on_revision: showSlotRevision,
                    }
                  : {}),
                ...(on_select_block !== undefined ? { on_select_block } : {}),
              })
            : null}
        </EditorSlot>
      </>
    ) : null;

  return (
    <div
      className="fs-editor"
      data-screen="editor"
      data-device={state.device}
      data-mode={state.mode}
      data-revision={shownRevision}
      data-status={displayStatus}
      data-quiz-id={quiz_id}
    >
      <style>{EDITOR_CSS}</style>

      <header className="fs-editor-topbar" aria-label="Page editor">
        <div className="fs-editor-topbar-group">
          <BackLink chatId={chat_id} />
          <PageSettings pageInfo={page_info} />
          <ChecksPanel checks={checks} revision={shownRevision} />
          <EditorSlot name="editor-page-chooser">
            {slots?.['editor-page-chooser']?.(revisionSlotProps) ?? null}
          </EditorSlot>
          <EditorSlot name="editor-saved-mark">
            {slots?.['editor-saved-mark']?.(savedMarkProps) ?? null}
          </EditorSlot>
        </div>

        <div className="fs-editor-topbar-group">
          <div className="fs-editor-devices fs-editor-seg" role="group" aria-label="Page width">
            {(DEVICES as readonly EditorDevice[]).map((device) => (
              <button
                key={device}
                type="button"
                className={cx('fs-editor-seg-btn', state.device === device && 'fs-editor-seg-btn-on')}
                aria-pressed={state.device === device}
                title={DEVICE_LABELS[device]}
                onClick={() => dispatch({ type: 'set_device', device })}
              >
                <DeviceIcon device={device} />
                <span>{DEVICE_LABELS[device]}</span>
              </button>
            ))}
          </div>
          <div className="fs-editor-modes fs-editor-seg" role="group" aria-label="Editor mode">
            {(EDITOR_MODES as readonly EditorMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={cx('fs-editor-seg-btn', state.mode === mode && 'fs-editor-seg-btn-on')}
                aria-pressed={state.mode === mode}
                onClick={() => dispatch({ type: 'set_mode', mode })}
              >
                {mode === 'preview' ? <Eye size={14} aria-hidden="true" /> : <Pencil size={14} aria-hidden="true" />}
                <span>{MODE_LABELS[mode]}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="fs-editor-topbar-group">
          <EditorSlot name="editor-history">
            {slots?.['editor-history']?.({ ...revisionSlotProps, on_view_revision: viewRevision }) ?? null}
          </EditorSlot>
          {banner.ask_visible ? (
            <Button
              variant="primary"
              className="fs-editor-ask"
              data-ask-to-publish="true"
              disabled={state.asking || banner.ask_disabled || older !== null}
              onClick={() => void askToPublish()}
            >
              {state.asking ? ASKING_LABEL : ASK_TO_PUBLISH_LABEL}
            </Button>
          ) : null}
          {banner.text ? (
            <p className="fs-editor-publish-state" role="status" data-publish-state={banner.kind}>
              {banner.text}
            </p>
          ) : null}
          {state.ask_error ? (
            <p className="fs-editor-ask-error" role="alert">
              {state.ask_error}
            </p>
          ) : null}
        </div>
      </header>

      {state.form_notice ? (
        <p className="fs-editor-notice" role="status" data-form-notice="true">
          {state.form_notice}
        </p>
      ) : null}

      <OlderVersionMark viewing_revision={olderRevision} current_revision={shownRevision} />

      {displayStatus === 'loading' ? (
        <div className="fs-editor-loading" data-editor-loading="true">
          <LoadingCard label={OPENING_PAGE_LABEL} lines={3} />
        </div>
      ) : displayStatus === 'failed' ? (
        <div className="fs-editor-failed" role="alert" data-editor-failed="true">
          <h2 className="fs-editor-failed-title">{PAGE_LOAD_FAILED_TITLE}</h2>
          <p className="fs-editor-failed-reason">
            {(older ? older.reason : state.reason) ?? 'The page could not be loaded right now.'}
          </p>
          <a className="fs-btn" href={editorBackHref(chat_id)}>
            {BACK_TEXT}
          </a>
        </div>
      ) : (
        <div className="fs-editor-workspace">
          <div
            className={cx('fs-editor-device', `fs-editor-device-${state.device}`)}
            data-device={state.device}
            data-width={deviceWidth(state.device)}
            data-revision={shownRevision}
          >
            {/*
              One stable wrapper chain for all three widths: switching width
              only changes classes and CSS widths, so the iframe is never
              remounted and a change in progress inside it is never lost.
            */}
            <div
              className={cx('fs-editor-outline', state.device === 'phone' && 'fs-editor-phone-outline')}
              data-phone-outline={state.device === 'phone' ? 'true' : undefined}
            >
              <div className="fs-editor-stage">
                {frame}
                {overlays}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default EditorFrame;
