'use client';

// F109 — the admin console (Design 2, C16).
//
// Make a company, make a pairing code, switch a company's app on or off,
// freeze a company, set daily caps, open a support window (a reason, 60
// minutes, read only), look at a company inside an open window, and read the
// append-only access log. Every call goes to /admin/actions, which checks the
// named BlackCEO account and the second sign-in step on each request.

import * as React from 'react';
import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { apiFetch } from '../../lib/auth/client';
import { Button, Card, Tag } from '../../components/ui/primitives';

const API = '/admin/actions';

type Company = {
  company_id: string;
  company_name: string;
  app_on: boolean;
  frozen_at: string | null;
  campaigns_moved_at: string | null;
  daily_jobs_cap: number | null;
  daily_sandbox_seconds_cap: number | null;
  daily_pictures_cap: number | null;
  created_at: string;
};

type SupportWindow = {
  id: string;
  company_id: string;
  support_account: string;
  reason: string;
  started_at: string;
  expires_at: string;
};

type LogRow = {
  id: string;
  company_id: string;
  occurred_at: string;
  actor_kind: string;
  actor_id: string;
  action: string;
  window_id: string | null;
  screen: string | null;
  detail: Record<string, unknown>;
};

type CapsDraft = { jobs: string; sandbox_seconds: string; pictures: string };

async function api(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init?.body !== undefined) headers['content-type'] = 'application/json';
  const response = await apiFetch(`${API}/${path}`, {
    method: init?.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: init?.body,
  });
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = (await response.json()) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    data = null;
  }
  if (!response.ok || data?.ok !== true) {
    const message = typeof data?.message === 'string' ? data.message : `The console could not finish that (${response.status}).`;
    throw new Error(message);
  }
  return data;
}

function capText(value: number | null): string {
  return value === null ? 'the default' : String(value);
}

function draftFor(company: Company): CapsDraft {
  return {
    jobs: company.daily_jobs_cap === null ? '' : String(company.daily_jobs_cap),
    sandbox_seconds: company.daily_sandbox_seconds_cap === null ? '' : String(company.daily_sandbox_seconds_cap),
    pictures: company.daily_pictures_cap === null ? '' : String(company.daily_pictures_cap),
  };
}

function capValue(raw: string): number | null {
  const clean = raw.trim();
  if (clean === '') return null;
  return Number(clean);
}

const INPUT =
  'h-8 min-w-0 rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-2 text-[13px] text-[color:var(--fs-ink)] placeholder:text-[color:var(--fs-ink-muted)]';
const CELL = 'px-2 py-1 text-left text-[13px] text-[color:var(--fs-ink)]';

export function AdminConsole({
  account_id,
  console_path,
}: {
  account_id: string;
  console_path?: string;
}) {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [windows, setWindows] = useState<SupportWindow[]>([]);
  const [log, setLog] = useState<LogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [newName, setNewName] = useState('');
  const [pairing, setPairing] = useState<{ company: string; code: string; expires_at: string } | null>(null);
  const [ownerEmails, setOwnerEmails] = useState<Record<string, string>>({});
  const [capsDraft, setCapsDraft] = useState<Record<string, CapsDraft>>({});
  const [windowCompany, setWindowCompany] = useState('');
  const [windowReason, setWindowReason] = useState('');
  const [windowScreen, setWindowScreen] = useState('/overview');
  const [openWindowId, setOpenWindowId] = useState('');
  const [lookedAt, setLookedAt] = useState('');
  const [busy, setBusy] = useState('');

  async function refresh() {
    setBusy('refresh');
    setError('');
    try {
      const [c, w, l] = await Promise.all([api('companies'), api('windows'), api('log')]);
      const nextCompanies = (c.companies as Company[]) ?? [];
      setCompanies(nextCompanies);
      setWindows((w.windows as SupportWindow[]) ?? []);
      setLog((l.log as LogRow[]) ?? []);
      setWindowCompany((current) => current || nextCompanies[0]?.company_id || '');
      setCapsDraft((current) => {
        const next: Record<string, CapsDraft> = {};
        for (const company of nextCompanies) next[company.company_id] = current[company.company_id] ?? draftFor(company);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The console could not load.');
    } finally {
      setBusy('');
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function companyName(companyId: string): string {
    return companies.find((company) => company.company_id === companyId)?.company_name ?? companyId;
  }

  async function run(label: string, task: () => Promise<void>) {
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await task();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That could not be done.');
      setBusy('');
    }
  }

  async function makeCompany(event: React.FormEvent) {
    event.preventDefault();
    await run('create', async () => {
      const made = await api('companies', { method: 'POST', body: JSON.stringify({ company_name: newName }) });
      const company = made.company as Company;
      setNewName('');
      setNotice(`Company ${company.company_name} was made.`);
    });
  }

  async function makePairingCode(companyId: string) {
    await run(`pair-${companyId}`, async () => {
      const made = await api('pairing-codes', { method: 'POST', body: JSON.stringify({ company_id: companyId, owner_email: ownerEmails[companyId] ?? '' }) });
      setPairing({
        company: companyName(companyId),
        code: String(made.code),
        expires_at: String(made.expires_at),
      });
    });
  }

  async function switchApp(company: Company, appOn: boolean) {
    await run(`app-${company.company_id}`, async () => {
      await api(`companies/${encodeURIComponent(company.company_id)}/app`, {
        method: 'POST',
        body: JSON.stringify({ app_on: appOn }),
      });
      setNotice(`${company.company_name} is ${appOn ? 'on' : 'off'}.`);
    });
  }

  async function freeze(company: Company) {
    const ok = window.confirm(
      'Freeze this company? Its stored secrets are destroyed, its jobs and sign-ins stop, and no campaign record is deleted.',
    );
    if (!ok) return;
    await run(`freeze-${company.company_id}`, async () => {
      const frozen = await api(`companies/${encodeURIComponent(company.company_id)}/freeze`, { method: 'POST', body: '{}' });
      const result = frozen.result as Record<string, unknown>;
      setNotice(
        `Frozen. Secrets destroyed: ${String(result.secrets_destroyed)}; jobs stopped: ${String(result.jobs_stopped)}; campaign records deleted: 0.`,
      );
    });
  }

  async function saveCaps(company: Company) {
    const draft = capsDraft[company.company_id] ?? draftFor(company);
    await run(`caps-${company.company_id}`, async () => {
      await api(`companies/${encodeURIComponent(company.company_id)}/caps`, {
        method: 'POST',
        body: JSON.stringify({
          jobs: capValue(draft.jobs),
          sandbox_seconds: capValue(draft.sandbox_seconds),
          pictures: capValue(draft.pictures),
        }),
      });
      setNotice(`Caps saved for ${company.company_name}.`);
    });
  }

  async function openWindow(event: React.FormEvent) {
    event.preventDefault();
    await run('window', async () => {
      const opened = await api('windows', {
        method: 'POST',
        body: JSON.stringify({ company_id: windowCompany, reason: windowReason }),
      });
      const win = opened.window as SupportWindow;
      setOpenWindowId(win.id);
      setWindowReason('');
      setNotice(`Support window open for 60 minutes on ${companyName(win.company_id)}.`);
    });
  }

  async function look(windowId: string) {
    await run(`look-${windowId}`, async () => {
      const read = await api(`windows/${encodeURIComponent(windowId)}/read`, {
        method: 'POST',
        body: JSON.stringify({ screen: windowScreen }),
      });
      const rows = read.rows as { chats?: unknown[]; dashboards?: unknown[]; notes?: unknown[] };
      setOpenWindowId(windowId);
      setLookedAt(
        `${String(read.screen)}: ${rows.chats?.length ?? 0} chats, ${rows.dashboards?.length ?? 0} dashboards, ${rows.notes?.length ?? 0} notes.`,
      );
    });
  }

  return (
    <main className="fs-screen" data-admin-console={console_path ?? '/admin'}>
      <div className="flex flex-col gap-3">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="m-0 text-[18px] font-semibold text-[color:var(--fs-ink)]">Admin console</h1>
            <p className="fs-muted m-0 text-[11px]">
              Signed in as {account_id} with the second sign-in step.
            </p>
          </div>
          <Button onClick={() => void refresh()} disabled={busy !== ''}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </Button>
        </header>

        {error ? (
          <p role="alert" className="m-0 text-[13px] text-[color:var(--fs-danger)]">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="m-0 text-[13px] text-[color:var(--fs-ink)]">
            {notice}
          </p>
        ) : null}

        {pairing ? (
          <Card>
            <p className="m-0 text-[13px] text-[color:var(--fs-ink)]">
              Pairing code for {pairing.company}, good once for ten minutes: <code>{pairing.code}</code>
            </p>
            <p className="fs-muted m-0 text-[11px]">
              It is shown once and only its hash is kept. Expires {pairing.expires_at}.
            </p>
          </Card>
        ) : null}

        <Card>
          <h2 className="m-0 mb-2 text-[13px] font-semibold text-[color:var(--fs-ink)]">Companies</h2>
          <form className="mb-3 flex flex-wrap items-end gap-2" onSubmit={makeCompany}>
            <label className="flex min-w-[220px] flex-1 flex-col gap-1">
              <span className="fs-label">New company name</span>
              <input
                className={INPUT}
                value={newName}
                maxLength={200}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Sample Bakery Co."
                aria-label="New company name"
              />
            </label>
            <Button type="submit" variant="primary" disabled={busy !== '' || newName.trim().length === 0}>
              Make company
            </Button>
          </form>

          {loading ? (
            <p className="fs-muted m-0 text-[13px]">Loading companies…</p>
          ) : companies.length === 0 ? (
            <p className="fs-muted m-0 text-[13px]">No companies yet.</p>
          ) : (
            <div className="flex flex-col gap-2">
              {companies.map((company) => {
                const draft = capsDraft[company.company_id] ?? draftFor(company);
                return (
                  <section
                    key={company.company_id}
                    className="rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2"
                    aria-label={`Company ${company.company_name}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="text-[13px] text-[color:var(--fs-ink)]">{company.company_name}</strong>
                      <Tag tone={company.app_on ? 'green' : 'neutral'}>{company.app_on ? 'App on' : 'App off'}</Tag>
                      {company.frozen_at ? <Tag tone="amber">Frozen</Tag> : null}
                      {company.campaigns_moved_at ? null : <Tag tone="amber">Campaigns not moved yet</Tag>}
                      <span className="fs-muted text-[11px]">{company.company_id}</span>
                    </div>
                    <p className="fs-muted m-0 my-1 text-[11px]">
                      Caps: jobs {capText(company.daily_jobs_cap)}, sandbox seconds{' '}
                      {capText(company.daily_sandbox_seconds_cap)}, pictures {capText(company.daily_pictures_cap)}.
                    </p>
                    <div className="flex flex-wrap items-end gap-2">
                      <Button
                        disabled={busy !== '' || company.frozen_at !== null}
                        onClick={() => void switchApp(company, !company.app_on)}
                      >
                        {company.app_on ? 'Turn app off' : 'Turn app on'}
                      </Button>
                      <label className="flex flex-col gap-0.5">
                        <span className="fs-label">Owner email</span>
                        <input
                          className={`${INPUT} w-[200px]`}
                          type="email"
                          value={ownerEmails[company.company_id] ?? ''}
                          onChange={(event) =>
                            setOwnerEmails((current) => ({ ...current, [company.company_id]: event.target.value }))
                          }
                          aria-label={`Owner email for ${company.company_name}`}
                        />
                      </label>
                      <Button
                        disabled={busy !== '' || company.frozen_at !== null || !(ownerEmails[company.company_id] ?? '').trim()}
                        onClick={() => void makePairingCode(company.company_id)}
                      >
                        Make pairing code
                      </Button>
                      <Button disabled={busy !== '' || company.frozen_at !== null} onClick={() => void freeze(company)}>
                        Freeze company
                      </Button>
                      <label className="flex flex-col gap-0.5">
                        <span className="fs-label">Jobs / day</span>
                        <input
                          className={`${INPUT} w-[92px]`}
                          inputMode="numeric"
                          value={draft.jobs}
                          onChange={(event) =>
                            setCapsDraft((current) => ({
                              ...current,
                              [company.company_id]: { ...draft, jobs: event.target.value },
                            }))
                          }
                          aria-label={`Daily jobs cap for ${company.company_name}`}
                        />
                      </label>
                      <label className="flex flex-col gap-0.5">
                        <span className="fs-label">Sandbox seconds / day</span>
                        <input
                          className={`${INPUT} w-[120px]`}
                          inputMode="numeric"
                          value={draft.sandbox_seconds}
                          onChange={(event) =>
                            setCapsDraft((current) => ({
                              ...current,
                              [company.company_id]: { ...draft, sandbox_seconds: event.target.value },
                            }))
                          }
                          aria-label={`Daily sandbox seconds cap for ${company.company_name}`}
                        />
                      </label>
                      <label className="flex flex-col gap-0.5">
                        <span className="fs-label">Pictures / day</span>
                        <input
                          className={`${INPUT} w-[92px]`}
                          inputMode="numeric"
                          value={draft.pictures}
                          onChange={(event) =>
                            setCapsDraft((current) => ({
                              ...current,
                              [company.company_id]: { ...draft, pictures: event.target.value },
                            }))
                          }
                          aria-label={`Daily pictures cap for ${company.company_name}`}
                        />
                      </label>
                      <Button disabled={busy !== ''} onClick={() => void saveCaps(company)}>
                        Save caps
                      </Button>
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </Card>

        <Card>
          <h2 className="m-0 mb-2 text-[13px] font-semibold text-[color:var(--fs-ink)]">Support windows</h2>
          <form className="mb-3 flex flex-wrap items-end gap-2" onSubmit={openWindow}>
            <label className="flex flex-col gap-1">
              <span className="fs-label">Company</span>
              <select
                className={INPUT}
                value={windowCompany}
                onChange={(event) => setWindowCompany(event.target.value)}
                aria-label="Company to look at"
              >
                {companies.map((company) => (
                  <option key={company.company_id} value={company.company_id}>
                    {company.company_name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-[220px] flex-1 flex-col gap-1">
              <span className="fs-label">Reason (typed before looking)</span>
              <input
                className={INPUT}
                value={windowReason}
                maxLength={500}
                onChange={(event) => setWindowReason(event.target.value)}
                placeholder="Why this company needs a look"
                aria-label="Reason for the support window"
              />
            </label>
            <Button type="submit" variant="primary" disabled={busy !== '' || !windowCompany || windowReason.trim().length === 0}>
              Open 60-minute window
            </Button>
          </form>
          <div className="mb-2 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="fs-label">Screen to look at</span>
              <input
                className={`${INPUT} w-[160px]`}
                value={windowScreen}
                maxLength={200}
                onChange={(event) => setWindowScreen(event.target.value)}
                aria-label="Screen to look at"
              />
            </label>
            <Button disabled={busy !== '' || !openWindowId} onClick={() => void look(openWindowId)}>
              Look inside the open window
            </Button>
            {lookedAt ? <span className="text-[13px] text-[color:var(--fs-ink)]">{lookedAt}</span> : null}
          </div>
          {windows.length === 0 ? (
            <p className="fs-muted m-0 text-[13px]">No support windows yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr className="text-[color:var(--fs-ink-muted)]">
                    <th className={CELL}>Company</th>
                    <th className={CELL}>Who</th>
                    <th className={CELL}>Why</th>
                    <th className={CELL}>Started</th>
                    <th className={CELL}>Ends</th>
                    <th className={CELL}>Look</th>
                  </tr>
                </thead>
                <tbody>
                  {windows.map((win) => (
                    <tr key={win.id} className="border-t border-[color:var(--fs-line)]">
                      <td className={CELL}>{companyName(win.company_id)}</td>
                      <td className={CELL}>{win.support_account}</td>
                      <td className={CELL}>{win.reason}</td>
                      <td className={CELL}>{win.started_at}</td>
                      <td className={CELL}>{win.expires_at}</td>
                      <td className={CELL}>
                        <Button onClick={() => { setOpenWindowId(win.id); void look(win.id); }} disabled={busy !== ''}>
                          Look
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <h2 className="m-0 mb-2 text-[13px] font-semibold text-[color:var(--fs-ink)]">Access log (append only)</h2>
          {log.length === 0 ? (
            <p className="fs-muted m-0 text-[13px]">The log is empty.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr className="text-[color:var(--fs-ink-muted)]">
                    <th className={CELL}>When</th>
                    <th className={CELL}>Action</th>
                    <th className={CELL}>Company</th>
                    <th className={CELL}>Who</th>
                    <th className={CELL}>Screen</th>
                  </tr>
                </thead>
                <tbody>
                  {log.map((row) => (
                    <tr key={row.id} className="border-t border-[color:var(--fs-line)]">
                      <td className={CELL}>{row.occurred_at}</td>
                      <td className={CELL}>{row.action}</td>
                      <td className={CELL}>{companyName(row.company_id)}</td>
                      <td className={CELL}>
                        {row.actor_kind}: {row.actor_id}
                      </td>
                      <td className={CELL}>{row.screen ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </main>
  );
}
