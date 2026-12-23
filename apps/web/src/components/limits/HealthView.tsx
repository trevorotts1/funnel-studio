import * as React from 'react';
import type { HealthPageModel } from '../../lib/usage';

// F111 — the Health page body (Design 9, F111-A2 and A3). Drawn for BlackCEO
// support only: keeper state (a stopped keeper shows within two minutes), jobs
// waiting, running and stuck, sandboxes running, and today's use and spend
// drivers. Alerts are shown to support only; no client is ever messaged.

const HEALTH_CSS = `
.fs-health { display: flex; flex-direction: column; gap: var(--fs-space-lg); padding: var(--fs-space-lg); min-width: 0; overflow-wrap: anywhere; }
.fs-health-title { margin: 0; font-size: var(--fs-text-title); color: var(--fs-ink); }
.fs-health-section { display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); min-width: 0; }
.fs-health-h2 { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-health-line { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-health-muted { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-health-keeper { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-health-keeper[data-state="stopped"] { color: var(--fs-danger); }
.fs-health-keeper[data-state="beating"] { color: var(--fs-green); }
.fs-health-list { margin: 0; padding-left: var(--fs-space-lg); display: flex; flex-direction: column; gap: var(--fs-space-xs); font-size: var(--fs-text-body); color: var(--fs-ink); min-width: 0; }
.fs-health-alert-to { display: block; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
@media (max-width: 767px) { .fs-health { padding: var(--fs-space-sm); } }
`;

function sandboxMinutes(seconds: number): string {
  const minutes = Math.round((seconds / 60) * 10) / 10;
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

export function HealthView({ model }: { model: HealthPageModel }) {
  if (model.state === 'signed_out') {
    return (
      <main className="fs-health" data-screen="health" data-health-state="signed_out">
        <style>{HEALTH_CSS}</style>
        <h1 className="fs-health-title">Health</h1>
        <p className="fs-health-line">Sign in with a BlackCEO support account to open the Health page.</p>
      </main>
    );
  }
  if (model.state === 'forbidden') {
    return (
      <main className="fs-health" data-screen="health" data-health-state="forbidden">
        <style>{HEALTH_CSS}</style>
        <h1 className="fs-health-title">Health</h1>
        <p className="fs-health-line">This page is for BlackCEO support only.</p>
      </main>
    );
  }
  if (model.state === 'unavailable') {
    return (
      <main className="fs-health" data-screen="health" data-health-state="unavailable">
        <style>{HEALTH_CSS}</style>
        <h1 className="fs-health-title">Health</h1>
        <p className="fs-health-line">{model.message}</p>
      </main>
    );
  }

  const { snapshot, alerts } = model;
  return (
    <main className="fs-health" data-screen="health" data-health-state="ready" data-keeper-state={snapshot.keeper.state}>
      <style>{HEALTH_CSS}</style>
      <header>
        <h1 className="fs-health-title">Health</h1>
        <p className="fs-health-muted">Checked at {snapshot.checked_at}</p>
      </header>

      <section className="fs-health-section" aria-label="Keeper">
        <h2 className="fs-health-h2">Keeper</h2>
        <p className="fs-health-keeper" data-state={snapshot.keeper.state} role="status">
          {snapshot.keeper.line}
        </p>
      </section>

      <section className="fs-health-section" aria-label="Jobs">
        <h2 className="fs-health-h2">Jobs</h2>
        <ul className="fs-health-list">
          <li>Queued: {snapshot.jobs.queued}</li>
          <li>Running: {snapshot.jobs.running}</li>
          <li>Waiting: {snapshot.jobs.waiting}</li>
          <li>Stuck: {snapshot.jobs.stuck}</li>
          <li>Failed in the last hour: {snapshot.jobs.failed_last_hour}</li>
        </ul>
        <p className="fs-health-line">Sandboxes running: {snapshot.sandboxes_running}</p>
      </section>

      <section className="fs-health-section" aria-label="Today's spend">
        <h2 className="fs-health-h2">Today's spend</h2>
        <p className="fs-health-muted">
          Today's use is the spend this app drives: jobs, builder minutes and pictures. Dollar amounts stay on the
          Vercel and Supabase bills.
        </p>
        <ul className="fs-health-list">
          {snapshot.companies.map((company) => (
            <li key={company.company_id}>
              {company.company_id}: {company.jobs_started} jobs, {sandboxMinutes(company.sandbox_seconds)} builder
              time, {company.pictures} pictures
            </li>
          ))}
        </ul>
        <p className="fs-health-line">
          All companies today: {snapshot.total_today.jobs_started} jobs, {sandboxMinutes(snapshot.total_today.sandbox_seconds)}{' '}
          builder time, {snapshot.total_today.pictures} pictures
        </p>
      </section>

      <section className="fs-health-section" aria-label="Alerts">
        <h2 className="fs-health-h2">Alerts</h2>
        {alerts.length === 0 ? (
          <p className="fs-health-line">No alerts.</p>
        ) : (
          <ul className="fs-health-list">
            {alerts.map((alert) => (
              <li key={alert.alert_id}>
                {alert.message}
                <span className="fs-health-alert-to">Sent to BlackCEO support only.</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
