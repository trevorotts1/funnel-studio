'use client';

import * as React from 'react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Image as ImageIcon, RefreshCw, Video, X } from 'lucide-react';
import { Button, EmptyState, LoadingCard } from '../ui/primitives';
import {
  AD_KIND_LABELS,
  AD_KINDS,
  AD_PICKED_EVENT,
  AD_PICKER_CLOSE_EVENT,
  AD_STATE_LABELS,
  AD_STATES,
  ALL_FILTER,
  CONNECTIONS_HREF,
  NO_NUMBERS_YET,
  adAccountOptions,
  adCampaignOptions,
  adNumberLines,
  adSelection,
  defaultLoadAds,
  filterAds,
  reconciledDate,
  toggleAdSelection,
  type AdKind,
  type AdKindFilter,
  type AdListResult,
  type AdState,
  type AdStateFilter,
  type AdView,
} from '../../lib/ads';
import {
  FOCUSABLE_SELECTOR,
  handleDialogKey,
  resolveOpener,
  restoreFocus,
  type FocusTarget,
  type ReturnFocusTarget,
} from './dialog';

export const AD_GRID_CLASS = 'fs-ad-grid';
export const AD_PICKER_CSS = `
.${AD_GRID_CLASS} { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--fs-space-sm); width: 100%; min-width: 0; }
@media (min-width: 768px) { .${AD_GRID_CLASS} { grid-template-columns: repeat(5, minmax(0, 1fr)); } }
.${AD_GRID_CLASS} [data-ad-numbers] { opacity: 0; }
.${AD_GRID_CLASS} [data-ad-id]:hover [data-ad-numbers], .${AD_GRID_CLASS} [data-ad-id]:focus-within [data-ad-numbers] { opacity: 1; }
@media (hover: none) { .${AD_GRID_CLASS} [data-ad-numbers] { opacity: 1; } }
`;

export type AdPickerCloseReason = 'cancel' | 'escape' | 'close' | 'use';

export type AdPickerProps = {
  open: boolean;
  onClose?: (reason: AdPickerCloseReason) => void;
  onUse?: (ads: AdView[]) => void;
  // A host or a test may supply the stored ads; otherwise they load from /api/ads.
  ads?: AdView[];
  unlinkedPlatforms?: string[];
  loadAds?: () => Promise<AdListResult>;
  allowMultiple?: boolean;
  returnFocusTo?: ReturnFocusTarget;
  mediaUrl?: (ad: AdView) => string | null;
};

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.hasAttribute('disabled') && element.getClientRects().length > 0,
  );
}

const STATE_OPTIONS: Array<{ value: AdStateFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'on', label: AD_STATE_LABELS.on },
  { value: 'paused', label: AD_STATE_LABELS.paused },
];

export function AdPicker({
  open,
  onClose,
  onUse,
  ads,
  unlinkedPlatforms,
  loadAds,
  allowMultiple = true,
  returnFocusTo,
  mediaUrl,
}: AdPickerProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const openerRef = useRef<FocusTarget | null>(null);
  const refreshingRef = useRef(false);
  const loadRef = useRef<() => Promise<AdListResult>>(loadAds ?? defaultLoadAds);
  loadRef.current = loadAds ?? defaultLoadAds;

  const [dismissed, setDismissed] = useState(false);
  const [data, setData] = useState<AdListResult | null>(
    ads ? { ads, unlinked_platforms: unlinkedPlatforms ?? [] } : null,
  );
  const [loading, setLoading] = useState(ads === undefined);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState<AdStateFilter>('all');
  const [accountFilter, setAccountFilter] = useState('');
  const [campaignFilter, setCampaignFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<AdKindFilter>('all');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const visible = open && !dismissed;

  useEffect(() => {
    if (!open) setDismissed(false);
  }, [open]);

  async function refresh() {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const result = await loadRef.current();
      setData(result);
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : 'The ads could not be loaded.');
    } finally {
      setLoading(false);
      refreshingRef.current = false;
    }
  }

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const closeRef = useRef<(reason: AdPickerCloseReason) => void>(() => {});
  closeRef.current = (reason) => {
    setDismissed(true);
    onClose?.(reason);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(AD_PICKER_CLOSE_EVENT, { detail: { reason } }));
    }
  };

  const wasVisible = useRef(false);
  useEffect(() => {
    if (visible && !wasVisible.current) {
      setSearch('');
      setStateFilter('all');
      setAccountFilter('');
      setCampaignFilter('');
      setKindFilter('all');
      setSelectedIds([]);
    }
    wasVisible.current = visible;
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    if (ads !== undefined) {
      setData({ ads, unlinked_platforms: unlinkedPlatforms ?? [] });
      setLoading(false);
      setError(null);
      return;
    }
    void refreshRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const dialog = dialogRef.current;
    const active =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    openerRef.current = resolveOpener(returnFocusTo, active);
    const first = searchRef.current ?? (dialog ? focusableIn(dialog)[0] : null);
    first?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!dialog) return;
      const items = focusableIn(dialog);
      const current =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? items.indexOf(document.activeElement)
          : -1;
      handleDialogKey(event, {
        activeIndex: current,
        itemCount: items.length,
        focusItem: (index) => items[index]?.focus(),
        close: () => closeRef.current('escape'),
      });
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('keydown', onKeyDown, true);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', onKeyDown, true);
      }
      const target = openerRef.current;
      openerRef.current = null;
      restoreFocus(target);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const allAds = data?.ads ?? [];
  const filtered = useMemo(
    () =>
      filterAds(allAds, {
        search,
        state: stateFilter,
        accountId: accountFilter || null,
        campaignId: campaignFilter || null,
        kind: kindFilter,
      }),
    [allAds, search, stateFilter, accountFilter, campaignFilter, kindFilter],
  );
  const accounts = useMemo(() => adAccountOptions(allAds), [allAds]);
  const campaigns = useMemo(() => adCampaignOptions(allAds), [allAds]);
  const kinds = useMemo(() => {
    const present = new Set(allAds.map((ad) => ad.kind));
    return AD_KINDS.filter((kind) => present.has(kind));
  }, [allAds]);
  const selectedAds = useMemo(
    () => allAds.filter((ad) => selectedIds.includes(ad.ad_id)),
    [allAds, selectedIds],
  );

  if (!visible) return null;

  function toggle(adId: string) {
    setSelectedIds((current) => toggleAdSelection(current, adId, allowMultiple));
  }

  function handleUse() {
    if (!data) return;
    const chosen = data.ads.filter((ad) => selectedIds.includes(ad.ad_id));
    if (chosen.length === 0) return;
    const selection = adSelection(chosen);
    onUse?.(chosen);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(AD_PICKED_EVENT, { detail: selection }));
    }
    closeRef.current('use');
  }

  const unlinked = data?.unlinked_platforms ?? [];
  const unlinkedLine =
    unlinked.length > 0
      ? `${unlinked.join(', ')} ${unlinked.length === 1 ? 'is' : 'are'} not linked yet.`
      : '';
  const windowMaxWidth = 'min(1140px, calc(100vw - 2 * var(--fs-space-lg)))';

  return (
    <div className="fs-window-overlay">
      <style>{AD_PICKER_CSS}</style>
      <section
        ref={dialogRef}
        className="fs-window"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-ad-picker
        style={{ maxWidth: windowMaxWidth, width: '100%', minWidth: 0 }}
      >
        <header className="fs-window-head">
          <h2 id={titleId} className="fs-window-title">
            Pick ads
          </h2>
          <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
            <button
              type="button"
              className="fs-icon-btn"
              aria-label="Refresh ads"
              disabled={loading}
              onClick={() => void refresh()}
            >
              <RefreshCw size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fs-icon-btn"
              aria-label="Close ad picker"
              onClick={() => closeRef.current('close')}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div
          className="fs-window-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--fs-space-sm)', minWidth: 0 }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 'var(--fs-space-sm)',
              minWidth: 0,
            }}
          >
            <input
              ref={searchRef}
              type="search"
              value={search}
              placeholder="Search ads"
              aria-label="Search ads"
              onChange={(event) => setSearch(event.target.value)}
              style={{
                flex: '1 1 180px',
                minWidth: 0,
                padding: '8px 12px',
                border: '1px solid var(--fs-line)',
                borderRadius: 'var(--fs-radius-small)',
                background: 'var(--fs-panel-raised)',
              }}
            />
            <div role="group" aria-label="Ad state" style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4 }}>
              {STATE_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  variant={stateFilter === option.value ? 'primary' : 'default'}
                  aria-pressed={stateFilter === option.value}
                  onClick={() => setStateFilter(option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
            <select
              aria-label="Account"
              value={accountFilter}
              onChange={(event) => setAccountFilter(event.target.value)}
              style={{
                minWidth: 0,
                maxWidth: '100%',
                padding: '8px 12px',
                border: '1px solid var(--fs-line)',
                borderRadius: 'var(--fs-radius-small)',
                background: 'var(--fs-panel-raised)',
              }}
            >
              <option value="">All accounts</option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Campaign"
              value={campaignFilter}
              onChange={(event) => setCampaignFilter(event.target.value)}
              style={{
                minWidth: 0,
                maxWidth: '100%',
                padding: '8px 12px',
                border: '1px solid var(--fs-line)',
                borderRadius: 'var(--fs-radius-small)',
                background: 'var(--fs-panel-raised)',
              }}
            >
              <option value="">All campaigns</option>
              {campaigns.map((campaign) => (
                <option key={campaign.id} value={campaign.id}>
                  {campaign.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Kind"
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value as AdKindFilter)}
              style={{
                minWidth: 0,
                maxWidth: '100%',
                padding: '8px 12px',
                border: '1px solid var(--fs-line)',
                borderRadius: 'var(--fs-radius-small)',
                background: 'var(--fs-panel-raised)',
              }}
            >
              <option value={ALL_FILTER}>All kinds</option>
              {kinds.map((kind) => (
                <option key={kind} value={kind}>
                  {AD_KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </div>

          {unlinked.length > 0 ? (
            <p
              className="fs-muted"
              role="note"
              data-unlinked-platforms={unlinked.join(', ')}
              style={{ margin: 0, overflowWrap: 'anywhere' }}
            >
              {unlinkedLine}{' '}
              <a href={CONNECTIONS_HREF} style={{ textDecoration: 'underline' }}>
                Connections
              </a>
            </p>
          ) : null}

          {error ? (
            <div role="alert" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
              <Button onClick={() => void refresh()}>Try again</Button>
            </div>
          ) : null}

          {loading && !data ? <LoadingCard label="Loading ads" lines={3} /> : null}
          {loading && data ? (
            <p role="status" className="fs-muted" style={{ margin: 0 }}>
              Refreshing ads.
            </p>
          ) : null}

          {data && filtered.length === 0 ? (
            <EmptyState
              title={data.ads.length === 0 ? 'No ads yet.' : 'No ads match these filters.'}
              description={
                data.ads.length === 0
                  ? 'Ads show here after the engine reads the stored ad records for this company.'
                  : 'Clear a filter or search for another ad.'
              }
            />
          ) : null}

          {data && filtered.length > 0 ? (
            <div className={AD_GRID_CLASS} data-ad-grid>
              {filtered.map((ad) => {
                const isSelected = selectedIds.includes(ad.ad_id);
                const lines = adNumberLines(ad);
                const date = reconciledDate(ad);
                const previewUrl = mediaUrl?.(ad) ?? null;
                return (
                  <article
                    key={ad.ad_id}
                    className="fs-card"
                    data-ad-id={ad.ad_id}
                    style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}
                  >
                    <div style={{ position: 'relative', minWidth: 0 }}>
                      <div
                        role="img"
                        aria-label={`${ad.name} ${ad.kind === 'video' ? 'video still' : 'picture'}`}
                        data-media-ref={ad.media_ref ?? undefined}
                        style={{
                          width: '100%',
                          aspectRatio: ad.kind === 'video' ? '16 / 10' : '4 / 3',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          overflow: 'hidden',
                          borderRadius: 'var(--fs-radius-small)',
                          border: '1px solid var(--fs-line)',
                          background: 'var(--fs-panel-raised)',
                        }}
                      >
                        {previewUrl ? (
                          <img
                            src={previewUrl}
                            alt=""
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        ) : ad.kind === 'video' ? (
                          <Video size={24} aria-hidden="true" className="fs-muted" />
                        ) : (
                          <ImageIcon size={24} aria-hidden="true" className="fs-muted" />
                        )}
                      </div>
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        aria-label={isSelected ? `Deselect ${ad.name}` : `Select ${ad.name}`}
                        onClick={() => toggle(ad.ad_id)}
                        style={{
                          position: 'absolute',
                          top: 6,
                          right: 6,
                          width: 28,
                          height: 28,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: 'var(--fs-radius-pill)',
                          border: '1px solid var(--fs-line)',
                          background: isSelected ? 'var(--fs-accent)' : 'var(--fs-panel)',
                          color: isSelected ? 'var(--fs-accent-ink)' : 'var(--fs-ink)',
                        }}
                      >
                        {isSelected ? <Check size={14} aria-hidden="true" /> : null}
                      </button>
                    </div>
                    <p style={{ margin: 0, fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' }}>{ad.name}</p>
                    <div
                      className="fs-muted"
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 6,
                        minWidth: 0,
                        fontSize: 'var(--fs-text-label)',
                      }}
                    >
                      <span>{ad.platform}</span>
                      <span aria-hidden="true">·</span>
                      <span>{AD_STATE_LABELS[ad.state as AdState]}</span>
                      <span aria-hidden="true">·</span>
                      <span>{AD_KIND_LABELS[ad.kind as AdKind]}</span>
                    </div>
                    <div
                      data-ad-numbers
                      data-number-state={lines ? 'reconciled' : 'none'}
                      style={{ fontSize: 'var(--fs-text-label)', minWidth: 0 }}
                    >
                      {lines ? (
                        <>
                          <dl
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                              gap: '2px 8px',
                              margin: 0,
                              minWidth: 0,
                            }}
                          >
                            {lines.map((line) => (
                              <div key={line.metric} style={{ minWidth: 0 }}>
                                <dt className="fs-muted" style={{ display: 'inline' }}>
                                  {line.label}:{' '}
                                </dt>
                                <dd style={{ display: 'inline', margin: 0 }}>{line.value}</dd>
                              </div>
                            ))}
                          </dl>
                          {date ? (
                            <p className="fs-muted" style={{ margin: '4px 0 0', overflowWrap: 'anywhere' }}>
                              Last reconciled {date}
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <p style={{ margin: 0 }}>{NO_NUMBERS_YET}</p>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : null}
        </div>

        <footer className="fs-window-foot">
          <Button onClick={() => closeRef.current('cancel')}>Cancel</Button>
          <Button
            variant="primary"
            disabled={selectedAds.length === 0}
            aria-label={
              selectedAds.length > 0
                ? `Use ${selectedAds.length} selected ${selectedAds.length === 1 ? 'ad' : 'ads'}`
                : 'Use'
            }
            onClick={handleUse}
          >
            Use
          </Button>
        </footer>
      </section>
    </div>
  );
}

export default AdPicker;
