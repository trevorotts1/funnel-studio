'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { CONNECTIONS_HREF } from '../../lib/starters';
import { Button, EmptyState, LoadingCard, Tag } from '../ui/primitives';
import {
  AD_STATE_LABELS,
  adNumberLines,
  adReconciledAt,
  formatStoredTime,
  groupAdsByCampaign,
  loadAds,
  type AdView,
  type AdsPayload,
} from './model';
import { MORE_CSS } from './styles';

// S11 — Ads (our design): this company's ads by campaign, with state and the
// reconciled numbers, from stored records only. The numbers can be up to a day
// old and say when they were last reconciled; nothing here calls an ad platform.

export type AdsScreenProps = {
  ads?: readonly AdView[];
  unlinked_platforms?: readonly string[];
  loading?: boolean;
  load_error?: string;
  load_ads?: () => Promise<AdsPayload>;
};

function UnlinkedLine({ platforms }: { platforms: readonly string[] }) {
  return (
    <p className="fs-more-note">
      Not linked yet: {platforms.join(', ')}.{' '}
      <a className="fs-more-link" href={CONNECTIONS_HREF}>
        Open Connections
      </a>
    </p>
  );
}

export function AdsScreen({
  ads,
  unlinked_platforms,
  loading,
  load_error,
  load_ads,
}: AdsScreenProps) {
  const controlled = ads !== undefined;
  const [state, setState] = useState<AdsPayload | null>(
    controlled ? { ads: [...(ads ?? [])], unlinked_platforms: [...(unlinked_platforms ?? [])] } : null,
  );
  const [busy, setBusy] = useState(!controlled);
  const [error, setError] = useState('');

  async function run() {
    setBusy(true);
    setError('');
    try {
      const payload = await (load_ads ?? loadAds)();
      setState(payload);
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : 'The ads could not be loaded.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (controlled) return;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlled]);

  const shown: AdsPayload | null = controlled
    ? { ads: [...(ads ?? [])], unlinked_platforms: [...(unlinked_platforms ?? [])] }
    : state;
  const shownLoading = loading ?? (controlled ? false : busy);
  const shownError = load_error ?? (controlled ? '' : error);
  const groups = shown ? groupAdsByCampaign(shown.ads) : [];
  const unlinked = shown?.unlinked_platforms ?? [];

  return (
    <section className="fs-more" data-screen="ads" aria-labelledby="fs-ads-title">
      <style>{MORE_CSS}</style>
      <header className="fs-more-head">
        <h1 id="fs-ads-title" className="fs-more-title">
          Ads
        </h1>
        <p className="fs-more-sub">
          This company&apos;s ads by campaign, from stored records. Numbers can be up to a day old.
        </p>
      </header>

      {shownLoading ? (
        <LoadingCard label="Loading ads" lines={4} />
      ) : shownError ? (
        <div className="fs-more-section">
          <p role="alert" className="fs-more-alert">
            {shownError || 'The ads could not be loaded.'}
          </p>
          <div className="fs-more-actions">
            <Button type="button" onClick={() => void run()}>
              Try again
            </Button>
          </div>
        </div>
      ) : !shown || shown.ads.length === 0 ? (
        <>
          <EmptyState title="No ads yet" description="Ads from this company's stored records will show here, by campaign." />
          {unlinked.length > 0 ? <UnlinkedLine platforms={unlinked} /> : null}
        </>
      ) : (
        <>
          {unlinked.length > 0 ? <UnlinkedLine platforms={unlinked} /> : null}
          {groups.map((group) => (
            <section key={group.campaign_id} className="fs-more-section" aria-label={`Campaign ${group.campaign_name}`}>
              <h2 className="fs-more-h2">{group.campaign_name}</h2>
              <ul className="fs-more-list">
                {group.ads.map((ad) => {
                  const numbers = adNumberLines(ad);
                  const reconciled = adReconciledAt(ad);
                  return (
                    <li
                      key={ad.ad_id}
                      className="fs-more-row"
                      data-ad-id={ad.ad_id}
                      data-state={ad.state}
                    >
                      <div className="fs-more-row-head">
                        <h3 className="fs-more-name">{ad.name}</h3>
                        <span className="fs-more-meta">
                          <span>{ad.platform}</span>
                          <Tag>{AD_STATE_LABELS[ad.state]}</Tag>
                        </span>
                      </div>
                      {numbers ? (
                        <>
                          <dl className="fs-more-numbers">
                            {numbers.map((line) => (
                              <div key={line.metric} className="fs-more-number">
                                <dt className="fs-more-number-label">{line.label}</dt>
                                <dd className="fs-more-number-value">{line.value}</dd>
                              </div>
                            ))}
                          </dl>
                          {reconciled ? (
                            <p className="fs-more-note">Last reconciled {formatStoredTime(reconciled)}</p>
                          ) : null}
                        </>
                      ) : (
                        <p className="fs-more-note">no numbers yet</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </>
      )}
    </section>
  );
}
