'use client';

import * as React from 'react';
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react';
import { usePathname } from 'next/navigation';
import { ChevronDown, Plus, Send, X } from 'lucide-react';
import {
  ATTACH_LABEL,
  CHOOSE_MODEL,
  CONNECTIONS_HREF,
  LINK_TOOLS_LABEL,
  MODE_OPTIONS,
  NO_MODEL_LINKED,
  REMOVE_STARTER_LABEL,
  SEND_LABEL,
  TOOL_LABELS,
  brainFolded,
  linkedToolKinds,
  makeHomeSendClient,
  modeLabel,
  modelChipLabel,
  modelChoices,
  newRequestKey,
  normalizeMode,
  refusalMessage,
  requestModeChange,
  sendHomeMessage,
  type HomeSendDeps,
  type LinkedTools,
  type ModelConnection,
  type PhaseOneCommand,
  type WorkingMode,
} from '../../lib/starters';
import { apiFetch } from '../../lib/auth/client';
import { PUT_IN_BOX_EVENT, screenBox } from '../../lib/box';
import { chooseModelConnection, fetchConnectionReport } from '../../lib/connect';
import { COMING_IN_BUILD } from '../../lib/nav';
import { openAppHref } from '../frame/open-app';
import { ToolIcon } from './ToolIcon';
import { PointAndTellButton } from '../select/PointAndTell';
import type { PointAndTellChip } from '../../lib/select';

export type ComposerTag = { label: string; onRemove: () => void };

export type ComposerBoxProps = {
  chat_id: string | null;
  page_ref?: string | null;
  working_mode?: WorkingMode;
  // Controlled text: F74's home uses it so back and the tag clear only an
  // untouched ready sentence. Left out, the box keeps its own words (F75).
  value?: string;
  onValueChange?: (text: string) => void;
  tag?: ComposerTag | null;
  ad_name?: string | null;
  ad_id?: string | null;
  onRemoveAd?: () => void;
  // Left out, the box asks for the company's own connections.
  model_connections?: readonly ModelConnection[];
  linked_tools?: LinkedTools;
  campaign_run_id?: string | null;
  run_command?: (command: PhaseOneCommand) => Promise<unknown> | unknown;
  on_choose_model?: (connection_id: string) => Promise<unknown> | unknown;
  on_attach_file?: (file: File) => Promise<unknown> | unknown;
  send_deps?: Partial<HomeSendDeps>;
  navigate?: (href: string) => void;
  request_key?: () => string;
  on_sent?: (chat_id: string) => void;
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function useLinkedTools(given?: LinkedTools, load?: () => Promise<LinkedTools>): LinkedTools {
  const [loaded, setLoaded] = useState<LinkedTools>({});
  useEffect(() => {
    if (given || !load) return;
    let mounted = true;
    load().then(
      (tools) => {
        if (mounted) setLoaded(tools);
      },
      () => {}, // a failed read keeps "link it first"
    );
    return () => {
      mounted = false;
    };
  }, [given, load]);
  return given ?? loaded;
}

export const COMPOSER_CSS = `
.fs-composer { width: 100%; max-width: var(--fs-home-box); margin: 0 auto; min-width: 0; position: relative; }
.fs-composer-form, .fs-composer { display: flex; flex-direction: column; gap: var(--fs-space-sm); }
.fs-composer { background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); padding: var(--fs-space-md); box-shadow: 0 8px 24px var(--fs-accent-soft); }
.fs-composer-input { width: 100%; min-width: 0; border: 0; background-color: transparent; color: var(--fs-ink); font: inherit; line-height: var(--fs-line-height); resize: none; padding: 0; min-height: calc(var(--fs-line-height) * 2em); max-height: calc(var(--fs-line-height) * 6em + 12px); overflow-y: auto; }
.fs-composer-input::placeholder { color: var(--fs-ink-muted); }
.fs-composer-row { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-composer-left, .fs-composer-right { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; }
.fs-composer-left { flex: 1 1 auto; }
.fs-composer-right { flex: 0 1 auto; justify-content: flex-end; }
.fs-composer-file { display: none; }
.fs-composer-icon { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); flex: none; }
.fs-composer-icon:hover { border-color: var(--fs-accent); color: var(--fs-ink); }
.fs-composer-link-tools { text-decoration: none; min-height: 30px; max-width: 100%; overflow: hidden; }
.fs-composer-link-tools:hover { border-color: var(--fs-accent); }
.fs-composer-link-tools[aria-disabled="true"] { color: var(--fs-ink-muted); opacity: 0.55; cursor: not-allowed; }
.fs-composer-link-tools .fs-coming { margin-left: 0; }
.fs-composer-tag { display: inline-flex; align-items: center; gap: var(--fs-space-xs); max-width: 100%; min-width: 0; padding: 2px var(--fs-space-xs) 2px var(--fs-space-sm); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-pill); background-color: var(--fs-accent-soft); color: var(--fs-accent); font-size: var(--fs-text-label); font-weight: 700; }
.fs-composer-tag-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.fs-composer-tag-x { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: var(--fs-radius-pill); color: inherit; flex: none; }
.fs-composer-tag-x:hover { background-color: var(--fs-accent-soft-strong); }
.fs-composer-attached { min-height: 26px; font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fs-composer-menu-wrap { position: relative; min-width: 0; max-width: 100%; }
.fs-composer-chip { display: inline-flex; align-items: center; gap: var(--fs-space-xs); max-width: 100%; min-width: 0; min-height: 30px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-pill); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-composer-chip:hover { border-color: var(--fs-accent); }
.fs-composer-chip-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px; min-width: 0; }
.fs-composer-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 30; min-width: 190px; max-width: min(260px, calc(100vw - 32px)); display: flex; flex-direction: column; gap: 2px; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); box-shadow: 0 8px 24px var(--fs-overlay); }
.fs-composer-menu-item { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%; min-width: 0; text-align: left; padding: var(--fs-space-xs) var(--fs-space-sm); border-radius: 6px; color: var(--fs-ink); }
.fs-composer-menu-item:hover { background-color: var(--fs-accent-soft); }
.fs-composer-menu-item[aria-checked="true"] { background-color: var(--fs-accent-soft); border: 1px solid var(--fs-accent); }
.fs-composer-menu-name { font-size: var(--fs-text-body); overflow-wrap: anywhere; max-width: 100%; }
.fs-composer-menu-meta, .fs-composer-menu-note { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-composer-menu-note { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); }
.fs-composer-menu-link { color: var(--fs-accent); text-decoration: underline; }
.fs-composer-menu-link[aria-disabled="true"] { color: var(--fs-ink-muted); text-decoration: none; cursor: not-allowed; }
.fs-composer-send { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: var(--fs-radius-pill); border: 1px solid var(--fs-accent); background-color: var(--fs-accent); color: var(--fs-accent-ink); flex: none; }
.fs-composer-send:disabled { border-color: var(--fs-line); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); cursor: not-allowed; }
.fs-composer-notice { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-tool-icons { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; color: var(--fs-ink-muted); min-width: 0; }
.fs-tool-icon { display: inline-flex; align-items: center; justify-content: center; }
@media (max-width: 767px) {
  .fs-composer { padding: var(--fs-space-sm); }
  .fs-composer-row { gap: var(--fs-space-xs); }
  .fs-composer-chip-label { max-width: 100px; }
  .fs-composer-right { flex: 1 1 auto; justify-content: flex-end; }
}
`;

export function ComposerBox({
  chat_id,
  page_ref = null,
  working_mode = 'do_it_for_me',
  value,
  onValueChange,
  tag = null,
  ad_name = null,
  ad_id = null,
  onRemoveAd,
  model_connections: given_connections,
  linked_tools = {},
  campaign_run_id = null,
  run_command,
  on_choose_model,
  on_attach_file,
  send_deps,
  navigate,
  request_key,
  on_sent,
}: ComposerBoxProps) {
  const baseId = useId();
  const [ownText, setOwnText] = useState('');
  const text = value === undefined ? ownText : value;
  const [openMenu, setOpenMenu] = useState<'model' | 'mode' | null>(null);
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [attachedName, setAttachedName] = useState<string | null>(null);
  const sendingRef = useRef(false);
  const createdChatRef = useRef<string | null>(null);
  const requestKeyRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const mode = normalizeMode(working_mode);
  const linked = linkedToolKinds(linked_tools);
  const pathname = usePathname();
  const [loadedConnections, setLoadedConnections] = useState<readonly ModelConnection[] | null>(null);
  const model_connections = given_connections ?? loadedConnections ?? undefined;
  const choices = modelChoices(model_connections);
  const modelLabel = model_connections ? modelChipLabel(model_connections) : 'Model';
  const connectionsReady = brainFolded();
  const linkToolsAria = linked.length === 0 ? undefined : `${LINK_TOOLS_LABEL}: ${linked.map((kind) => TOOL_LABELS[kind]).join(', ')}`;
  const linkToolsBody = linked.length === 0 ? LINK_TOOLS_LABEL : linked.map((kind) => <ToolIcon key={kind} kind={kind} />);

  useEffect(() => {
    createdChatRef.current = null;
    requestKeyRef.current = null;
  }, [chat_id]);

  // A block picked in the open page (F81). It goes with the next message only.
  const [picked, setPicked] = useState<PointAndTellChip | null>(null);
  useEffect(() => setPicked(null), [page_ref]);
  useEffect(() => {
    requestKeyRef.current = null;
  }, [picked]);

  // Asked again on another screen and when the menu opens: a model may have been chosen in Connections meanwhile.
  function loadConnections() {
    if (given_connections) return;
    fetchConnectionReport().then(
      (report) => setLoadedConnections(report.model_connections),
      () => undefined, // the chip keeps what it knew
    );
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(loadConnections, [given_connections, pathname]);

  // Another ad is another message, so a retry may not reuse the old key.
  useEffect(() => {
    requestKeyRef.current = null;
  }, [ad_id]);

  // The text area grows up to six lines and then scrolls.
  useEffect(() => {
    const el = textAreaRef.current;
    if (!el || typeof window === 'undefined') return;
    el.style.height = 'auto';
    const line = parseFloat(window.getComputedStyle(el).lineHeight || '') || 19;
    const limit = line * 6 + 12;
    el.style.height = `${Math.min(el.scrollHeight, limit)}px`;
    el.style.overflowY = el.scrollHeight > limit ? 'auto' : 'hidden';
  }, [text]);

  function changeText(next: string) {
    // A retry after a failed send keeps its request key while the words stay
    // the same; editing the words starts a fresh request.
    requestKeyRef.current = null;
    if (value === undefined) setOwnText(next);
    onValueChange?.(next);
  }

  // An idea or a setup sentence is added after words already typed, never over them.
  useEffect(() => {
    function take(event: Event) {
      if (event.defaultPrevented) return;
      // With the agent beside the screen, only the box the person sees takes the words.
      const otherPanel = screenBox() ? '#fs-panel-agent' : '#fs-panel-screen';
      if (textAreaRef.current?.closest(otherPanel) && document.querySelector('#fs-panel-agent')) return;
      event.preventDefault();
      const words = String((event as CustomEvent).detail);
      changeText(text.trim() ? `${text}\n${words}` : words);
    }
    window.addEventListener(PUT_IN_BOX_EVENT, take);
    return () => window.removeEventListener(PUT_IN_BOX_EVENT, take);
  });

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sendingRef.current) return;
    if (text.trim().length === 0) return;
    sendingRef.current = true;
    setSending(true);
    setNotice('');
    if (!requestKeyRef.current) {
      requestKeyRef.current = (request_key ?? newRequestKey)();
    }
    const client = makeHomeSendClient(apiFetch);
    const deps: HomeSendDeps = {
      createChat: send_deps?.createChat ?? client.createChat,
      sendMessage: send_deps?.sendMessage ?? client.sendMessage,
      navigate:
        send_deps?.navigate ??
        navigate ??
        openAppHref,
    };
    try {
      const outcome = await sendHomeMessage(
        {
          chat_id: chat_id ?? createdChatRef.current,
          text: picked ? `${picked.text}\n${text}` : text,
          page_ref,
          request_key: requestKeyRef.current,
          ad_id,
        },
        deps,
      );
      if (outcome.ok) {
        createdChatRef.current = null;
        requestKeyRef.current = null;
        if (value === undefined) setOwnText('');
        setPicked(null);
        onValueChange?.('');
        on_sent?.(outcome.chat_id);
      } else {
        createdChatRef.current = outcome.chat_id ?? createdChatRef.current;
        setNotice(outcome.message);
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  async function handleMode(next: WorkingMode) {
    setOpenMenu(null);
    setNotice('');
    const outcome = await requestModeChange(next, { working_mode: mode, campaign_run_id, run_command });
    if (outcome.message) setNotice(outcome.message);
  }

  async function handleModel(connectionId: string) {
    setOpenMenu(null);
    setNotice('');
    try {
      if (!on_choose_model) {
        setLoadedConnections((await chooseModelConnection(connectionId)).model_connections);
        return;
      }
      const answer = await on_choose_model(connectionId);
      const refused = refusalMessage(answer);
      if (refused) setNotice(refused);
    } catch (error) {
      setNotice(errorText(error, 'That model connection could not be chosen.'));
    }
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setAttachedName(file.name);
    setNotice('');
    try {
      await on_attach_file?.(file);
    } catch (error) {
      setNotice(errorText(error, 'That file could not be attached.'));
    }
    event.target.value = '';
  }

  function onRootKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && openMenu) {
      event.stopPropagation();
      setOpenMenu(null);
    }
  }

  return (
    <div className="fs-composer" data-component="composer" onKeyDown={onRootKeyDown}>
      <style>{COMPOSER_CSS}</style>
      <form className="fs-composer-form" onSubmit={handleSubmit} noValidate>
        <textarea
          ref={textAreaRef}
          id={`${baseId}-message`}
          className="fs-composer-input"
          aria-label="Message"
          rows={1}
          value={text}
          onChange={(event) => changeText(event.target.value)}
        />
        <div className="fs-composer-row">
          <div className="fs-composer-left">
            <button
              type="button"
              className="fs-composer-icon"
              aria-label={ATTACH_LABEL}
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              className="fs-composer-file"
              accept="image/*,application/pdf"
              aria-label="Attach file"
              tabIndex={-1}
              hidden
              onChange={handleFile}
            />
            {connectionsReady ? (
              <a className="fs-chip fs-composer-link-tools" href={CONNECTIONS_HREF} aria-label={linkToolsAria}>
                {linkToolsBody}
              </a>
            ) : (
              <span className="fs-chip fs-composer-link-tools" aria-disabled="true" aria-label={linkToolsAria}>
                {linkToolsBody}
                <span className="fs-coming">{COMING_IN_BUILD}</span>
              </span>
            )}
            {page_ref ? (
              <PointAndTellButton page_ref={page_ref} chip={picked} on_pick={setPicked} on_clear={() => setPicked(null)} />
            ) : null}
            {tag ? (
              <span className="fs-composer-tag">
                <span className="fs-composer-tag-label">{tag.label}</span>
                <button
                  type="button"
                  className="fs-composer-tag-x"
                  aria-label={`${REMOVE_STARTER_LABEL} ${tag.label}`}
                  onClick={tag.onRemove}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ) : null}
            {ad_name ? (
              <span className="fs-composer-tag">
                <span className="fs-composer-tag-label">{ad_name}</span>
                {onRemoveAd ? (
                  <button
                    type="button"
                    className="fs-composer-tag-x"
                    aria-label={`Remove ad ${ad_name}`}
                    onClick={onRemoveAd}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </span>
            ) : null}
            {attachedName ? <span className="fs-chip fs-composer-attached">{attachedName}</span> : null}
          </div>

          <div className="fs-composer-right">
            <div className="fs-composer-menu-wrap">
              <button
                type="button"
                className="fs-composer-chip"
                aria-haspopup="menu"
                aria-expanded={openMenu === 'model'}
                aria-controls={`${baseId}-model-menu`}
                onClick={() => {
                  if (openMenu !== 'model') loadConnections();
                  setOpenMenu(openMenu === 'model' ? null : 'model');
                }}
              >
                <span className="sr-only">Model: </span>
                <span className="fs-composer-chip-label">{modelLabel}</span>
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              {openMenu === 'model' ? (
                <div
                  id={`${baseId}-model-menu`}
                  className="fs-composer-menu"
                  role="menu"
                  aria-label="Model connections"
                >
                  {choices.length === 0 ? (
                    <p className="fs-composer-menu-note">
                      {model_connections ? NO_MODEL_LINKED : 'Your models could not be read yet'}.{' '}
                      {connectionsReady ? (
                        <a className="fs-composer-menu-link" href={CONNECTIONS_HREF}>
                          Open Connections
                        </a>
                      ) : (
                        <span className="fs-composer-menu-link" aria-disabled="true">
                          Open Connections ({COMING_IN_BUILD})
                        </span>
                      )}
                    </p>
                  ) : (
                    choices.map((choice) => (
                      <button
                        key={choice.connection_id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={choice.chosen}
                        className="fs-composer-menu-item"
                        onClick={() => handleModel(choice.connection_id)}
                      >
                        <span className="fs-composer-menu-name">{choice.connection_name}</span>
                        <span className="fs-composer-menu-meta">
                          {choice.kind_label}
                          {choice.chosen ? ' · in use' : ''}
                          {choice.healthy ? '' : ' · needs attention'}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              ) : null}
            </div>

            <div className="fs-composer-menu-wrap">
              <button
                type="button"
                className="fs-composer-chip"
                aria-haspopup="menu"
                aria-expanded={openMenu === 'mode'}
                aria-controls={`${baseId}-mode-menu`}
                onClick={() => setOpenMenu(openMenu === 'mode' ? null : 'mode')}
              >
                <span className="sr-only">Mode: </span>
                <span className="fs-composer-chip-label">{modeLabel(mode)}</span>
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              {openMenu === 'mode' ? (
                <div
                  id={`${baseId}-mode-menu`}
                  className="fs-composer-menu"
                  role="menu"
                  aria-label="Ways of working"
                >
                  {MODE_OPTIONS.map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="menuitemradio"
                      aria-checked={option === mode}
                      className="fs-composer-menu-item"
                      onClick={() => handleMode(option)}
                    >
                      <span className="fs-composer-menu-name">{modeLabel(option)}</span>
                      {option === mode ? <span className="fs-composer-menu-meta">in use</span> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <button
              type="submit"
              className="fs-composer-send"
              aria-label={SEND_LABEL}
              disabled={text.trim().length === 0 || sending}
            >
              <Send size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        {notice ? (
          <p className="fs-composer-notice" role="status">
            {notice}
          </p>
        ) : null}
      </form>
    </div>
  );
}
