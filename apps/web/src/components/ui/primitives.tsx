'use client';

import * as React from 'react';
import { useId, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { LOOKS, type Look } from './tokens';

// The small shared parts every screen piece uses (F65): button, chip, tag,
// card, tabs, window, empty state, loading card and tooltip. They draw with the
// token classes in globals.css and never write a colour of their own.

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function BrandMark({ size = 20 }: { size?: number }) {
  // Our own mark: a plain funnel in the accent colour. Not drawn after any other product.
  return (
    <svg
      className="fs-brand-mark"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.5 4.5h17l-6.2 7.4v6.6L9.7 20v-8.1L3.5 4.5Z" fill="currentColor" />
    </svg>
  );
}

type ButtonVariant = 'default' | 'primary' | 'success' | 'ghost';

export function Button({
  variant = 'default',
  className,
  type = 'button',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      type={type}
      className={cx('fs-btn', variant !== 'default' && `fs-btn-${variant}`, className)}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Chip({ className, children, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span className={cx('fs-chip', className)} {...rest}>
      {children}
    </span>
  );
}

type TagTone = 'neutral' | 'accent' | 'green' | 'amber';

export function Tag({
  tone = 'neutral',
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLSpanElement> & { tone?: TagTone }) {
  return (
    <span className={cx('fs-tag', tone !== 'neutral' && `fs-tag-${tone}`, className)} {...rest}>
      {children}
    </span>
  );
}

export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cx('fs-card', className)} {...rest}>
      {children}
    </div>
  );
}

export type TabItem = {
  id: string;
  label: string;
  disabled?: boolean;
  note?: string;
};

export function Tabs({
  label,
  tabs,
  active,
  onChange,
  className,
}: {
  label: string;
  tabs: TabItem[];
  active: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  return (
    <div className={cx('fs-tabs', className)} role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          className={cx('fs-tab', active === tab.id && 'fs-tab-active')}
          aria-selected={active === tab.id}
          disabled={tab.disabled}
          onClick={() => {
            if (!tab.disabled) onChange(tab.id);
          }}
        >
          {tab.label}
          {tab.disabled && tab.note ? <span className="fs-tab-note">{tab.note}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Window({
  title,
  open = true,
  onClose,
  children,
  footer,
  className,
}: {
  title: string;
  open?: boolean;
  onClose?: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const titleId = useId();
  if (!open) return null;
  // shortcut: focus trap is the owner's job (F78, F112); move a trap in here when a second window needs one.
  return (
    <div className="fs-window-overlay">
      <section
        className={cx('fs-window', className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && onClose) onClose();
        }}
      >
        <header className="fs-window-head">
          <h2 id={titleId} className="fs-window-title">
            {title}
          </h2>
          {onClose ? (
            <button type="button" className="fs-icon-btn" aria-label="Close" onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </button>
          ) : null}
        </header>
        <div className="fs-window-body">{children}</div>
        {footer ? <footer className="fs-window-foot">{footer}</footer> : null}
      </section>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
  icon,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="fs-empty">
      {icon ? <div className="fs-empty-icon">{icon}</div> : null}
      <p className="fs-empty-title">{title}</p>
      {description ? <p className="fs-empty-text">{description}</p> : null}
      {action ? <div className="fs-empty-action">{action}</div> : null}
    </div>
  );
}

export function LoadingCard({
  label = 'Loading',
  lines = 3,
}: {
  label?: string;
  lines?: number;
}) {
  const count = Math.max(1, Math.min(6, lines));
  return (
    <div className="fs-loading-card" role="status" aria-live="polite">
      <span className="fs-loading-label">{label}</span>
      <div className="fs-skeleton-rows" aria-hidden="true">
        {Array.from({ length: count }, (_, index) => (
          <span key={index} className={cx('fs-skeleton-line', index === 0 && 'fs-skeleton-line-short')} />
        ))}
      </div>
    </div>
  );
}

export function Tooltip({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <span className="fs-tip-wrap">
      <span aria-describedby={id}>{children}</span>
      <span id={id} role="tooltip" className="fs-tip">
        {label}
      </span>
    </span>
  );
}

export function LookChoice({
  value,
  onChange,
  legend = 'Look',
}: {
  value: Look;
  onChange: (look: Look) => void;
  legend?: string;
}) {
  const name = useId();
  return (
    <fieldset className="fs-look-choice">
      <legend className="fs-label">{legend}</legend>
      <div className="fs-look-options">
        {LOOKS.map((look) => (
          <label key={look} className={cx('fs-look-option', value === look && 'fs-look-option-on')}>
            <input
              type="radio"
              name={name}
              value={look}
              checked={value === look}
              onChange={() => onChange(look)}
            />
            <span>{look === 'dark' ? 'Dark' : 'Light'}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
