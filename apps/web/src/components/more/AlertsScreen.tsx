'use client';

import * as React from 'react';
import { EmptyState, LoadingCard } from '../ui/primitives';
import { formatStoredTime, type AlertView } from './model';
import { MORE_CSS } from './styles';

// S11 — Alerts (our design): phase one's named alerts, newest first, each with
// what happened and what to do in the engine's own words. Read only.

export type AlertsScreenProps = {
  alerts?: readonly AlertView[];
  loading?: boolean;
};

export function AlertsScreen({ alerts = [], loading = false }: AlertsScreenProps) {
  return (
    <section className="fs-more" data-screen="alerts" aria-labelledby="fs-alerts-title">
      <style>{MORE_CSS}</style>
      <header className="fs-more-head">
        <h1 id="fs-alerts-title" className="fs-more-title">
          Alerts
        </h1>
        <p className="fs-more-sub">Named alerts from the engine, newest first.</p>
      </header>

      {loading ? (
        <LoadingCard label="Loading alerts" lines={4} />
      ) : alerts.length === 0 ? (
        <EmptyState title="No alerts yet" description="Alerts from the engine will show here, newest first." />
      ) : (
        <ul className="fs-more-list">
          {alerts.map((alert) => (
            <li key={alert.alert_id} className="fs-more-row" data-alert-id={alert.alert_id}>
              <div className="fs-more-row-head">
                <h2 className="fs-more-name">{formatStoredTime(alert.occurred_at)}</h2>
              </div>
              <p className="fs-more-line">{alert.happened}</p>
              <p className="fs-more-note">What to do: {alert.to_do}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
