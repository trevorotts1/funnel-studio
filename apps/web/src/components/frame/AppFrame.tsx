'use client';

import * as React from 'react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { Menu as MenuIcon } from 'lucide-react';
import { activeEntryForPath } from '../../lib/nav';
import { PARTS, foldedSlots, isPartAvailable, type ScreenPart } from '../../lib/parts';
import { APP_OFF_MESSAGE, frameHref, resolveAppRoute, splitEmbedPath } from './access';
import { Menu } from './Menu';
import { NotFoundContent } from './NotFoundContent';
import {
  cookiePrefs,
  mergePrefs,
  normalizePrefs,
  writePrefs,
  type AppearancePrefs,
} from './prefs';
import { appIsOn, type FrameSession } from './session';
import { BrandMark, EmptyState, LoadingCard } from '../ui/primitives';

export type FrameSlots = Partial<Record<string, ReactNode>>;

export type AppFrameProps = {
  session: FrameSession | null;
  pathname?: string;
  phone?: boolean;
  frame?: boolean;
  slots?: FrameSlots;
  children?: ReactNode;
  initialPrefs?: Partial<AppearancePrefs>;
  queryPrefs?: Partial<AppearancePrefs>;
  onPrefsChange?: (prefs: AppearancePrefs) => void;
  loading?: boolean;
  parts?: readonly ScreenPart[];
};

export function slotElementId(name: string): string {
  return `fs-slot-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
}

// A place where a piece mounts its part (setup pill, chat list, docked agent,
// board strip, screen). A stand-in can be passed in tests; the element id is
// there for a real piece to fill through a portal if it does not pass one.
export function FrameSlot({
  name,
  slots,
  fallback,
}: {
  name: string;
  slots?: FrameSlots;
  fallback?: ReactNode;
}) {
  return (
    <div className="fs-slot" id={slotElementId(name)} data-slot={name}>
      {slots?.[name] ?? fallback ?? null}
    </div>
  );
}

function ScreenPlaceholder({ slot }: { slot: string }) {
  return (
    <div className="fs-screen-placeholder" data-slot-placeholder={slot}>
      <EmptyState
        title="This screen is not folded in yet."
        description="Its piece adds one line to the parts list when it is folded in."
      />
    </div>
  );
}

function DefaultAgent() {
  return (
    <div className="fs-agent-inner">
      <div className="fs-agent-head">
        <h2 className="fs-agent-title">Your agent</h2>
      </div>
      <p className="fs-muted">Your agent sits here on this screen.</p>
    </div>
  );
}

function LoadingFrame() {
  return (
    <div
      className="fs-app fs-loading"
      data-look="dark"
      data-menu-width="rail"
      data-gate="loading"
      aria-busy="true"
      aria-label="Loading Funnel Studio"
    >
      <div className="fs-columns">
        <aside className="fs-menu-wrap">
          <div className="fs-panel fs-menu fs-menu-rail fs-skeleton-menu">
            <BrandMark />
            <span className="fs-skeleton-line fs-skeleton-line-short" />
            <span className="fs-skeleton-line" />
            <span className="fs-skeleton-line" />
          </div>
        </aside>
        <main className="fs-screen-column">
          <div className="fs-panel fs-screen fs-skeleton-screen">
            <LoadingCard label="Loading your screen" lines={4} />
          </div>
        </main>
        <aside className="fs-panel fs-agent fs-skeleton-agent" />
      </div>
    </div>
  );
}

export function AppFrame({
  session,
  pathname = '/',
  phone = false,
  frame = false,
  slots,
  children,
  initialPrefs,
  queryPrefs,
  onPrefsChange,
  loading = false,
  parts = PARTS,
}: AppFrameProps) {
  const embed = splitEmbedPath(pathname).embed;
  const frameMode = frame || embed || session?.frame === true;
  const basePrefs = normalizePrefs(session?.prefs ?? initialPrefs);
  const [prefs, setPrefs] = useState<AppearancePrefs>(() => mergePrefs(basePrefs, queryPrefs));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [phoneTab, setPhoneTab] = useState('screen');
  const menuWrapRef = useRef<HTMLDivElement | null>(null);
  const drawerButtonRef = useRef<HTMLButtonElement | null>(null);

  // The first-party prefs cookie is read only as a top page; inside a frame
  // frameMode is true and this effect returns before touching document.cookie.
  useEffect(() => {
    if (frameMode || typeof document === 'undefined') return;
    const fromCookie = cookiePrefs(document.cookie);
    const hasAddressChoice = queryPrefs?.look !== undefined || queryPrefs?.menu_width !== undefined;
    if (!fromCookie && !hasAddressChoice) return;
    const next = mergePrefs(fromCookie ?? prefs, queryPrefs);
    setPrefs((current) => mergePrefs(fromCookie ?? current, queryPrefs));
    // The address choice applies even in a fresh browser with no cookie, and is saved after it.
    writePrefs(document, false, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameMode, queryPrefs?.look, queryPrefs?.menu_width]);

  // Inside a frame the saved look arrives with the session, after the first draw.
  useEffect(() => {
    if (!frameMode) return;
    setPrefs((current) => mergePrefs(mergePrefs(current, session?.prefs), queryPrefs));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameMode, session?.prefs?.look, session?.prefs?.menu_width, queryPrefs?.look, queryPrefs?.menu_width]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.look = prefs.look;
    }
  }, [prefs.look]);

  useEffect(() => {
    setDrawerOpen(false);
    setPhoneTab('screen');
  }, [pathname]);

  useEffect(() => {
    if (!drawerOpen || !phone) return;
    const first = menuWrapRef.current?.querySelector<HTMLElement>('a[href], button:not([disabled])');
    first?.focus();
  }, [drawerOpen, phone]);

  const company = session?.company ?? null;
  const gate = resolveAppRoute(company, pathname);

  function changePrefs(patch: Partial<AppearancePrefs>) {
    const next = mergePrefs(prefs, patch);
    if (next.look === prefs.look && next.menu_width === prefs.menu_width) return;
    setPrefs(next);
    if (!frameMode && typeof document !== 'undefined') writePrefs(document, false, next);
    onPrefsChange?.(next);
  }

  function closeDrawer(returnFocus: boolean) {
    setDrawerOpen(false);
    if (returnFocus) drawerButtonRef.current?.focus();
  }

  function onRootKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && drawerOpen) {
      event.stopPropagation();
      closeDrawer(true);
    }
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!phone || !drawerOpen || event.key !== 'Tab' || !menuWrapRef.current) return;
    const items = Array.from(
      menuWrapRef.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'),
    ).filter((el) => el.getClientRects().length > 0);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  if (loading) return <LoadingFrame />;

  // F109: a support person has no company, so the company gate says nothing about
  // /admin and /health; the server has already decided what these pages hold.
  if ((gate.path === '/admin' || (gate.path === '/health' && !company)) && !frameMode) {
    return (
      <div className="fs-app fs-bare" data-gate="support" data-look={prefs.look}>
        {children}
      </div>
    );
  }

  if (gate.state === 'signed-out') {
    const publicPage = gate.path === '/sign-in' || gate.embed;
    return (
      <div className="fs-app fs-bare" data-gate="signed-out" data-look={prefs.look} data-frame={frameMode ? 'true' : 'false'}>
        <main id="fs-panel-screen" className="fs-bare-main">
          {publicPage && children ? (
            children
          ) : (
            <div className="fs-panel fs-signin-card">
              <BrandMark size={28} />
              {frameMode ? (
                <p>Open Funnel Studio from Command Center.</p>
              ) : (
                <>
                  <p>Sign in to continue.</p>
                  <Link href="/sign-in">Sign in</Link>
                </>
              )}
            </div>
          )}
        </main>
      </div>
    );
  }

  if (gate.state === 'off') {
    return (
      <div className="fs-app fs-off" data-gate="off" data-look={prefs.look} data-frame={frameMode ? 'true' : 'false'}>
        <main id="fs-panel-screen" className="fs-off-main">
          <div className="fs-panel fs-off-card">
            <BrandMark size={28} />
            <p className="fs-off-message">{APP_OFF_MESSAGE}</p>
          </div>
        </main>
      </div>
    );
  }

  if (gate.state === 'not-found' && !appIsOn(company)) {
    return (
      <div className="fs-app fs-off" data-gate="not-found" data-look={prefs.look} data-frame={frameMode ? 'true' : 'false'}>
        <main id="fs-panel-screen" className="fs-off-main">
          <NotFoundContent />
        </main>
      </div>
    );
  }

  const routeSlot = gate.state === 'ok' ? gate.route.slot : null;
  const isConversation = routeSlot === 'screen:conversation';
  const hasChatSlot = Boolean(slots?.['chat-list']);
  const showDockedAgent = !isConversation;
  const phoneTabs: Array<{ id: string; label: string }> = isConversation
    ? [...(hasChatSlot ? [{ id: 'chats', label: 'Chats' }] : []), { id: 'screen', label: 'Conversation' }]
    : [{ id: 'screen', label: 'Page' }, ...(showDockedAgent ? [{ id: 'agent', label: 'Your agent' }] : [])];
  const hideScreen = phone && phoneTab !== 'screen';
  const hideChats = phone && phoneTab !== 'chats';
  const hideAgent = phone && phoneTab !== 'agent';

  let screenContent: ReactNode;
  if (gate.state === 'ok') {
    screenContent = children ?? slots?.[gate.route.slot] ?? <ScreenPlaceholder slot={gate.route.slot} />;
  } else {
    screenContent = children ?? <NotFoundContent />;
  }

  const folded = foldedSlots(parts);
  const setupPart = parts.find((part) => part.slot === 'setup-pill' && isPartAvailable(part));
  const activeEntryId = activeEntryForPath(pathname);

  return (
    <div
      className="fs-app"
      data-look={prefs.look}
      data-menu-width={prefs.menu_width}
      data-frame={frameMode ? 'true' : 'false'}
      data-phone={phone ? 'true' : 'false'}
      data-gate={gate.state}
      data-drawer={drawerOpen ? 'open' : 'closed'}
      onKeyDown={onRootKeyDown}
    >
      <div className="fs-phone-bar">
        <button
          ref={drawerButtonRef}
          type="button"
          className="fs-drawer-button"
          aria-label="Open menu"
          aria-controls="fs-menu"
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen(true)}
        >
          <MenuIcon size={18} aria-hidden="true" />
        </button>
        <Link className="fs-phone-brand" href={frameHref('/', embed)} aria-label="Funnel Studio home">
          <BrandMark size={18} />
          <span>Funnel Studio</span>
        </Link>
      </div>

      {drawerOpen ? (
        <div className="fs-drawer-backdrop" aria-hidden="true" onClick={() => closeDrawer(true)} />
      ) : null}

      <div className="fs-columns">
        <aside
          ref={menuWrapRef}
          className={drawerOpen ? 'fs-menu-wrap is-open' : 'fs-menu-wrap'}
          aria-hidden={phone && !drawerOpen ? true : undefined}
          onKeyDown={onMenuKeyDown}
        >
          <Menu
            menuWidth={prefs.menu_width}
            onMenuWidthChange={(width) => changePrefs({ menu_width: width })}
            folded={folded}
            activeEntryId={activeEntryId}
            company={company}
            alertsDot={session?.alerts_dot === true}
            setupDone={session?.setup_done ?? 0}
            setupSlot={slots?.['setup-pill']}
            setupHref={setupPart?.path}
            look={prefs.look}
            onLookChange={(look) => changePrefs({ look })}
            drawer={phone}
            drawerOpen={drawerOpen}
            onCloseDrawer={() => closeDrawer(true)}
            onNavigate={() => closeDrawer(false)}
            embed={embed}
          />
        </aside>

        {isConversation && hasChatSlot ? (
          <aside
            id="fs-panel-chats"
            className="fs-panel fs-chat-list"
            aria-label="Chats"
            hidden={hideChats}
          >
            <FrameSlot name="chat-list" slots={slots} />
          </aside>
        ) : null}

        {phone && phoneTabs.length > 1 ? (
          <div className="fs-phone-tabs" role="tablist" aria-label="Columns">
            {phoneTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`fs-phone-tab-${tab.id}`}
                className={phoneTab === tab.id ? 'fs-phone-tab fs-phone-tab-active' : 'fs-phone-tab'}
                aria-selected={phoneTab === tab.id}
                aria-controls={`fs-panel-${tab.id}`}
                onClick={() => setPhoneTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : null}

        <main id="fs-panel-screen" className="fs-screen-column" hidden={hideScreen}>
          {slots?.['board-strip'] ? (
            <div className="fs-board-strip" data-slot="board-strip">
              {slots['board-strip']}
            </div>
          ) : null}
          <div
            className={isConversation ? 'fs-panel fs-screen fs-screen-conversation' : 'fs-panel fs-screen'}
            data-screen={routeSlot ?? 'not-found'}
          >
            {screenContent}
          </div>
        </main>

        {showDockedAgent ? (
          <aside
            id="fs-panel-agent"
            className="fs-panel fs-agent"
            aria-label="Your agent"
            hidden={hideAgent}
          >
            {slots?.['docked-agent'] ?? <DefaultAgent />}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
