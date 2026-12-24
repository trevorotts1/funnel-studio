'use client';

import * as React from 'react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { DEFAULT_CHAT_TITLE, fetchChats, setChatHidden, type ChatRecord } from '../../lib/chats';
import {
  HOME_TIP_ID,
  MENU_WIDTH_OPTIONS,
  TIP_LABELS,
  WORKING_MODE_LABELS,
  WORKING_MODES,
  clearHomeTipStorage,
  dismissedTipsView,
  fetchSetupAndPrefs,
  homeTipDismissedInBrowser,
  normalizeScreenPrefs,
  readDefaultWorkingMode,
  safePrefStorage,
  saveScreenPrefs,
  writeDefaultWorkingMode,
  type PrefStorage,
  type PrefsPatch,
  type ScreenPrefs,
} from '../../lib/setup';
import type { WorkingMode } from '../../lib/starters';
import { splitEmbedPath } from '../frame/access';
import { writePrefs } from '../frame/prefs';
import { Button, LoadingCard, LookChoice } from '../ui/primitives';
import { MORE_CSS } from './styles';

// S11 — Settings (our design). It changes only the app's own preferences:
// look, menu width, dismissed tips (F64's screen_prefs row) and a per-device
// default way of working, plus bringing a hidden chat back to the chat list
// through F73's route. There is no field for a provider, a secret or a bill.
// "Who looked" (F109) and today's limits (F111) are hosted through their slots.

export type SettingsScreenProps = {
  initial_prefs?: Partial<ScreenPrefs>;
  initial_default_mode?: WorkingMode;
  hidden_chats?: readonly ChatRecord[];
  load_prefs?: () => Promise<ScreenPrefs>;
  save_prefs?: (patch: PrefsPatch) => Promise<ScreenPrefs>;
  load_hidden_chats?: () => Promise<ChatRecord[]>;
  show_chat?: (chatId: string) => Promise<unknown>;
  storage?: PrefStorage | null;
  who_looked?: ReactNode;
  today_limits?: ReactNode;
  on_prefs_change?: (prefs: ScreenPrefs) => void;
};

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function applyAppearance(next: ScreenPrefs): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const inFrame = window.self !== window.top || splitEmbedPath(window.location.pathname).embed;
  writePrefs(document, inFrame, { look: next.look, menu_width: next.menu_width });
  document.documentElement.dataset.look = next.look;
}

export function SettingsScreen({
  initial_prefs,
  initial_default_mode,
  hidden_chats,
  load_prefs,
  save_prefs,
  load_hidden_chats,
  show_chat,
  storage: storageProp,
  who_looked,
  today_limits,
  on_prefs_change,
}: SettingsScreenProps) {
  const menuGroupName = useId();
  const modeGroupName = useId();
  const storage = React.useMemo(
    () => (storageProp === undefined ? safePrefStorage() : storageProp),
    [storageProp],
  );

  const [prefs, setPrefs] = useState<ScreenPrefs | null>(
    initial_prefs ? normalizeScreenPrefs(initial_prefs) : null,
  );
  const [prefsLoading, setPrefsLoading] = useState(!initial_prefs);
  const [prefsError, setPrefsError] = useState('');
  const [defaultMode, setDefaultMode] = useState<WorkingMode>(initial_default_mode ?? 'do_it_for_me');
  const [hidden, setHidden] = useState<ChatRecord[] | null>(
    hidden_chats !== undefined ? [...hidden_chats] : null,
  );
  const [hiddenLoading, setHiddenLoading] = useState(hidden_chats === undefined);
  const [hiddenError, setHiddenError] = useState('');
  const [homeTipInStorage, setHomeTipInStorage] = useState(false);
  const [busyChatId, setBusyChatId] = useState<string | null>(null);
  const [busyTipId, setBusyTipId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function loadPrefs() {
    setPrefsLoading(true);
    setPrefsError('');
    try {
      const loader = load_prefs ?? (() => fetchSetupAndPrefs().then((answer) => answer.prefs));
      setPrefs(normalizeScreenPrefs(await loader()));
    } catch (caught) {
      setPrefsError(messageOf(caught, 'Your preferences could not be loaded right now.'));
    } finally {
      setPrefsLoading(false);
    }
  }

  async function loadHidden() {
    setHiddenLoading(true);
    setHiddenError('');
    try {
      const loader = load_hidden_chats ?? (() => fetchChats({ hidden: true }));
      setHidden(await loader());
    } catch (caught) {
      setHiddenError(messageOf(caught, 'The hidden chats could not be loaded right now.'));
    } finally {
      setHiddenLoading(false);
    }
  }

  useEffect(() => {
    if (initial_prefs) return;
    void loadPrefs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (hidden_chats !== undefined) return;
    void loadHidden();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setHomeTipInStorage(homeTipDismissedInBrowser(storage));
    if (initial_default_mode === undefined) setDefaultMode(readDefaultWorkingMode(storage));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function savePatch(patch: PrefsPatch): Promise<boolean> {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saver = save_prefs ?? ((next: PrefsPatch) => saveScreenPrefs(next));
      const updated = normalizeScreenPrefs(await saver(patch));
      setPrefs(updated);
      applyAppearance(updated);
      on_prefs_change?.(updated);
      setNotice('Saved.');
      return true;
    } catch (caught) {
      setError(messageOf(caught, 'Your preferences could not be saved.'));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function changeDefaultMode(mode: WorkingMode) {
    setDefaultMode(mode);
    writeDefaultWorkingMode(storage, mode);
    setError('');
    setNotice('Saved on this device.');
  }

  async function showAgain(chat: ChatRecord) {
    setBusyChatId(chat.chat_id);
    setError('');
    setNotice('');
    try {
      const show = show_chat ?? ((chatId: string) => setChatHidden(chatId, false));
      await show(chat.chat_id);
      setHidden((current) => (current ?? []).filter((item) => item.chat_id !== chat.chat_id));
      setNotice('The chat is back in your chat list.');
    } catch (caught) {
      setError(messageOf(caught, 'That chat could not be shown again.'));
    } finally {
      setBusyChatId(null);
    }
  }

  async function restoreTip(tipId: string) {
    if (!prefs || busyTipId !== null) return;
    setBusyTipId(tipId);
    setError('');
    setNotice('');
    const remaining = prefs.dismissed_tips.filter((tip) => tip !== tipId);
    const inStorage = tipId === HOME_TIP_ID && homeTipInStorage;
    let saved = true;
    if (remaining.length !== prefs.dismissed_tips.length) saved = await savePatch({ dismissed_tips: remaining });
    if (saved) {
      if (inStorage) {
        clearHomeTipStorage(storage);
        setHomeTipInStorage(false);
      }
      setNotice('The tip is back.');
    }
    setBusyTipId(null);
  }

  const dismissedTips = prefs ? dismissedTipsView(prefs.dismissed_tips, homeTipInStorage) : [];

  return (
    <section className="fs-more" data-screen="settings" aria-labelledby="fs-settings-title">
      <style>{MORE_CSS}</style>
      <header className="fs-more-head">
        <h1 id="fs-settings-title" className="fs-more-title">
          Settings
        </h1>
        <p className="fs-more-sub">The app&apos;s own preferences for your account in this company.</p>
      </header>

      {error ? (
        <p role="alert" className="fs-more-alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="fs-more-notice">
          {notice}
        </p>
      ) : null}

      {prefsLoading ? (
        <LoadingCard label="Loading settings" lines={3} />
      ) : prefsError ? (
        <div className="fs-more-section">
          <p role="alert" className="fs-more-alert">
            {prefsError}
          </p>
          <div className="fs-more-actions">
            <Button type="button" onClick={() => void loadPrefs()}>
              Try again
            </Button>
          </div>
        </div>
      ) : prefs ? (
        <>
          <section className="fs-settings-section" aria-labelledby="fs-settings-look">
            <h2 id="fs-settings-look" className="fs-more-h2">
              Look
            </h2>
            <LookChoice
              value={prefs.look}
              onChange={(look) => {
                if (look !== prefs.look && !saving) void savePatch({ look });
              }}
            />
          </section>

          <section className="fs-settings-section" aria-labelledby="fs-settings-menu">
            <h2 id="fs-settings-menu" className="fs-more-h2">
              Menu width
            </h2>
            <fieldset className="fs-settings-choice">
              <legend className="sr-only">Menu width</legend>
              {MENU_WIDTH_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className={
                    prefs.menu_width === option.value
                      ? 'fs-settings-radio fs-settings-radio-on'
                      : 'fs-settings-radio'
                  }
                >
                  <input
                    type="radio"
                    name={menuGroupName}
                    value={option.value}
                    checked={prefs.menu_width === option.value}
                    onChange={() => {
                      if (prefs.menu_width !== option.value && !saving) void savePatch({ menu_width: option.value });
                    }}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </fieldset>
          </section>

          <section className="fs-settings-section" aria-labelledby="fs-settings-mode">
            <h2 id="fs-settings-mode" className="fs-more-h2">
              Default way of working
            </h2>
            <fieldset className="fs-settings-choice">
              <legend className="sr-only">Default way of working</legend>
              {WORKING_MODES.map((mode) => (
                <label
                  key={mode}
                  className={
                    defaultMode === mode ? 'fs-settings-radio fs-settings-radio-on' : 'fs-settings-radio'
                  }
                >
                  <input
                    type="radio"
                    name={modeGroupName}
                    value={mode}
                    checked={defaultMode === mode}
                    onChange={() => changeDefaultMode(mode)}
                  />
                  <span>{WORKING_MODE_LABELS[mode]}</span>
                </label>
              ))}
            </fieldset>
            <p className="fs-more-note">
              Used as the first way of working on this device. A campaign keeps its own stored way of working.
            </p>
          </section>

          <section className="fs-settings-section" aria-labelledby="fs-settings-hidden">
            <h2 id="fs-settings-hidden" className="fs-more-h2">
              Hidden chats
            </h2>
            {hiddenLoading ? (
              <LoadingCard label="Loading hidden chats" lines={2} />
            ) : hiddenError ? (
              <div className="fs-more-section">
                <p role="alert" className="fs-more-alert">
                  {hiddenError}
                </p>
                <div className="fs-more-actions">
                  <Button type="button" onClick={() => void loadHidden()}>
                    Try again
                  </Button>
                </div>
              </div>
            ) : !hidden || hidden.length === 0 ? (
              <p className="fs-more-note">No hidden chats.</p>
            ) : (
              <ul className="fs-settings-list">
                {hidden.map((chat) => (
                  <li key={chat.chat_id} className="fs-settings-item" data-hidden-chat-id={chat.chat_id}>
                    <span className="fs-settings-item-text">{chat.title || DEFAULT_CHAT_TITLE}</span>
                    <Button
                      type="button"
                      aria-label={`Show ${chat.title || DEFAULT_CHAT_TITLE} again in the chat list`}
                      disabled={busyChatId === chat.chat_id}
                      onClick={() => void showAgain(chat)}
                    >
                      Show again
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="fs-settings-section" aria-labelledby="fs-settings-tips">
            <h2 id="fs-settings-tips" className="fs-more-h2">
              Dismissed tips
            </h2>
            {dismissedTips.length === 0 ? (
              <p className="fs-more-note">No tips are dismissed.</p>
            ) : (
              <ul className="fs-settings-list">
                {dismissedTips.map((tip) => {
                  const label = TIP_LABELS[tip] ?? tip;
                  return (
                    <li key={tip} className="fs-settings-item" data-dismissed-tip={tip}>
                      <span className="fs-settings-item-text">{label}</span>
                      <Button
                        type="button"
                        aria-label={`Show ${label} again`}
                        disabled={busyTipId !== null || saving}
                        onClick={() => void restoreTip(tip)}
                      >
                        Show again
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      ) : null}

      <section className="fs-settings-section" aria-labelledby="fs-settings-who">
        <h2 id="fs-settings-who" className="fs-more-h2">
          Who looked
        </h2>
        <div className="fs-slot" id="fs-slot-who-looked" data-slot="who-looked">
          {who_looked ?? <p className="fs-more-note">This part is not folded in yet.</p>}
        </div>
      </section>

      <section className="fs-settings-section" aria-labelledby="fs-settings-limits">
        <h2 id="fs-settings-limits" className="fs-more-h2">
          Today&apos;s limits
        </h2>
        <div className="fs-slot" id="fs-slot-today-limits" data-slot="today-limits">
          {today_limits ?? <p className="fs-more-note">This part is not folded in yet.</p>}
        </div>
      </section>
    </section>
  );
}
