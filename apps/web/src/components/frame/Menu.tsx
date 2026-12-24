'use client';

import * as React from 'react';
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  BarChart3,
  Bell,
  Brain,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  FileText,
  FlaskConical,
  Lightbulb,
  ListChecks,
  Megaphone,
  MessageSquare,
  Settings,
  UserPlus,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  COMING_IN_BUILD,
  NAV_GROUPS,
  NAV_TOP,
  isEntryFolded,
  type NavEntry,
  type NavIcon,
} from '../../lib/nav';
import { frameHref } from './access';
import { hasPairedCommandCenter, type FrameCompany } from './session';
import { BrandMark, LookChoice } from '../ui/primitives';
import { SETUP_STEP_COUNT, type Look } from '../ui/tokens';

const ICONS: Record<NavIcon, LucideIcon> = {
  agent: MessageSquare,
  team: Users,
  ideas: Lightbulb,
  alerts: Bell,
  ads: Megaphone,
  results: BarChart3,
  pages: FileText,
  quizzes: ListChecks,
  tests: FlaskConical,
  leads: UserPlus,
  brain: Brain,
  settings: Settings,
  help: CircleHelp,
};

function initialFor(company: FrameCompany | null): string {
  const source = company?.owner_label?.trim() || company?.company_name?.trim() || '';
  const first = source.match(/[A-Za-z0-9]/)?.[0];
  return first ? first.toUpperCase() : 'F';
}

export type MenuProps = {
  menuWidth: 'rail' | 'wide';
  onMenuWidthChange?: (width: 'rail' | 'wide') => void;
  folded: ReadonlySet<string>;
  activeEntryId?: string | null;
  company: FrameCompany | null;
  alertsDot?: boolean;
  setupDone?: number;
  setupSlot?: ReactNode;
  setupHref?: string;
  look?: Look;
  onLookChange?: (look: Look) => void;
  drawer?: boolean;
  drawerOpen?: boolean;
  onCloseDrawer?: () => void;
  onNavigate?: () => void;
  menuId?: string;
  embed?: boolean;
};

function Entry({
  entry,
  folded,
  active,
  alertsDot,
  embed,
}: {
  entry: NavEntry;
  folded: boolean;
  active: boolean;
  alertsDot: boolean;
  embed: boolean;
}) {
  const Icon = ICONS[entry.icon];
  if (!folded) {
    return (
      <span
        className="fs-nav-entry fs-nav-entry-disabled"
        aria-disabled="true"
        title={COMING_IN_BUILD}
        aria-description={COMING_IN_BUILD}
      >
        <Icon size={16} aria-hidden="true" className="fs-nav-icon" />
        <span className="fs-nav-entry-label">{entry.label}</span>
      </span>
    );
  }
  return (
    <Link
      href={frameHref(entry.href, embed)}
      className={active ? 'fs-nav-entry fs-nav-entry-active' : 'fs-nav-entry'}
      aria-current={active ? 'page' : undefined}
    >
      <Icon size={16} aria-hidden="true" className="fs-nav-icon" />
      <span className="fs-nav-entry-label">{entry.label}</span>
      {alertsDot && entry.dot === 'alerts' ? (
        <>
          <span className="fs-dot" aria-hidden="true" />
          <span className="sr-only">new alert</span>
        </>
      ) : null}
    </Link>
  );
}

export function Menu({
  menuWidth,
  onMenuWidthChange,
  folded,
  activeEntryId = null,
  company,
  alertsDot = false,
  setupDone = 0,
  setupSlot,
  setupHref,
  look = 'dark',
  onLookChange,
  drawer = false,
  drawerOpen = false,
  onCloseDrawer,
  onNavigate,
  menuId = 'fs-menu',
  embed = false,
}: MenuProps) {
  const wide = drawer || menuWidth === 'wide';
  const safeSetup = Math.max(0, Math.min(SETUP_STEP_COUNT, Math.round(setupDone)));
  const paired = hasPairedCommandCenter(company);
  const companyName = company?.company_name ?? '';
  const ownerLabel = company?.owner_label?.trim() || companyName;
  const [accountOpen, setAccountOpen] = useState(false);
  const accountPanelId = `${menuId}-account`;
  const accountTitleId = `${accountPanelId}-title`;

  return (
    <>
    <nav
      id={menuId}
      className={wide ? 'fs-menu fs-menu-wide' : 'fs-menu fs-menu-rail'}
      aria-label="Main menu"
    >
      <div className="fs-menu-head">
        <Link className="fs-brand" href={frameHref('/', embed)} aria-label="Funnel Studio home">
          <BrandMark />
          <span className="fs-brand-word">
            Funnel <span className="fs-brand-accent">Studio</span>
          </span>
        </Link>
        {drawer ? (
          <button type="button" className="fs-icon-btn fs-menu-toggle" aria-label="Close menu" onClick={onCloseDrawer}>
            <X size={16} aria-hidden="true" />
          </button>
        ) : wide ? (
          <button
            type="button"
            className="fs-icon-btn fs-menu-toggle"
            aria-label="Narrow menu"
            onClick={() => onMenuWidthChange?.('rail')}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="fs-icon-btn fs-menu-toggle"
            aria-label="Widen menu"
            onClick={() => onMenuWidthChange?.('wide')}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="fs-nav" onClick={onNavigate}>
        <Entry entry={NAV_TOP} folded={isEntryFolded(NAV_TOP, folded)} active={activeEntryId === NAV_TOP.id} alertsDot={alertsDot} embed={embed} />
        {NAV_GROUPS.map((group) => (
          <div className="fs-nav-group" key={group.id}>
            <div className="fs-nav-group-label">{group.label}</div>
            {group.entries.map((entry) => (
              <Entry
                key={entry.id}
                entry={entry}
                folded={isEntryFolded(entry, folded)}
                active={activeEntryId === entry.id}
                alertsDot={alertsDot}
                embed={embed}
              />
            ))}
          </div>
        ))}
      </div>

      <div className="fs-menu-footer">
        {setupSlot ?? (setupHref ? (
          <Link
            className="fs-pill"
            href={frameHref(setupHref, embed)}
            aria-label={`Setup ${safeSetup} of ${SETUP_STEP_COUNT}`}
          >
            <span className="fs-pill-compact" aria-hidden="true">
              {safeSetup}/{SETUP_STEP_COUNT}
            </span>
            <span className="fs-pill-text" aria-hidden="true">
              Setup {safeSetup} of {SETUP_STEP_COUNT}
            </span>
          </Link>
        ) : (
          <span
            className="fs-pill"
            style={{ cursor: 'default' }}
            aria-label={`Setup ${safeSetup} of ${SETUP_STEP_COUNT}`}
          >
            <span className="fs-pill-compact" aria-hidden="true">
              {safeSetup}/{SETUP_STEP_COUNT}
            </span>
            <span className="fs-pill-text" aria-hidden="true">
              Setup {safeSetup} of {SETUP_STEP_COUNT}
            </span>
          </span>
        ))}
        <div className="fs-account">
          <button
            type="button"
            className="fs-account-chip"
            aria-haspopup="dialog"
            aria-expanded={accountOpen}
            aria-controls={accountPanelId}
            onClick={() => setAccountOpen((open) => !open)}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: wide ? 'flex-start' : 'center',
              gap: 'var(--fs-space-sm)',
              flex: '1 1 auto',
              minWidth: 0,
              width: '100%',
              textAlign: 'left',
              color: 'inherit',
            }}
          >
            <span className="fs-avatar" aria-hidden="true">
              {initialFor(company)}
            </span>
            <span className="fs-account-text">
              <span className="fs-account-name">{ownerLabel}</span>
              <span className="fs-account-company">{companyName}</span>
            </span>
          </button>
          {paired && company?.paired_command_center_url ? (
            <a
              className="fs-back-cc"
              href={company.paired_command_center_url}
              target="_top"
              rel="noopener noreferrer"
              aria-label="Back to Command Center"
              title="Back to Command Center"
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span className="fs-back-text" aria-hidden="true">
                Back to Command Center
              </span>
            </a>
          ) : null}
        </div>
      </div>
      {drawer ? (
        <span className="fs-drawer-state" hidden>
          {drawerOpen ? 'open' : 'closed'}
        </span>
      ) : null}
    </nav>
    <div
      className="fs-window-overlay"
      hidden={!accountOpen}
      onClick={(event) => {
        if (event.target === event.currentTarget) setAccountOpen(false);
      }}
    >
      <section
        id={accountPanelId}
        className="fs-window fs-account-menu"
        role="dialog"
        aria-modal="true"
        aria-labelledby={accountTitleId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            setAccountOpen(false);
          }
        }}
      >
        <header className="fs-window-head">
          <h2 id={accountTitleId} className="fs-window-title">
            Account
          </h2>
          <button
            type="button"
            className="fs-icon-btn"
            aria-label="Close account menu"
            onClick={() => setAccountOpen(false)}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="fs-window-body">
          <LookChoice value={look} onChange={(next) => onLookChange?.(next)} />
        </div>
      </section>
    </div>
    </>
  );
}
