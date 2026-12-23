// F111 — usage, the Health page snapshot and support-only alerts (Design 9, C18).
//
// Reads the stored daily use (daily_usage) and job rows (jobs) and turns them
// into what the Health page shows: whether the keeper is beating, jobs waiting,
// running and stuck, sandboxes running, and today's use per company. A stopped
// keeper shows within two minutes: a queued job that the keeper left alone for
// two minutes, or a running job whose lease ran out two minutes ago and was not
// taken back. Alerts go to BlackCEO support only; no client is ever messaged.

import {
  easternDay,
  utcSeconds,
  type CompanyAppFlag,
  type DailyUsageRow,
  type JobRow,
  type JobStore,
} from './jobs';

export const KEEPER_STOPPED_SECONDS = 120;
const KEEPER_STOPPED_MS = KEEPER_STOPPED_SECONDS * 1000;
const HOUR_MS = 3600 * 1000;

export type KeeperHealthState = 'beating' | 'stopped' | 'idle';

export type KeeperHealth = {
  state: KeeperHealthState;
  line: string;
  last_seen_at: string | null;
  stopped_reason: 'queued_job_stale' | 'lease_expired' | null;
};

export type HealthJobCounts = {
  queued: number;
  running: number;
  waiting: number;
  stuck: number;
  failed_last_hour: number;
};

export type CompanyTodayUse = {
  company_id: string;
  app_on: boolean;
  jobs_started: number;
  sandbox_seconds: number;
  pictures: number;
};

export type HealthSnapshot = {
  checked_at: string;
  keeper: KeeperHealth;
  jobs: HealthJobCounts;
  sandboxes_running: number;
  companies: CompanyTodayUse[];
  total_today: { jobs_started: number; sandbox_seconds: number; pictures: number };
};

export type HealthAlert = {
  alert_id: string;
  kind: 'keeper_stopped';
  audience: typeof SUPPORT_ALERT_AUDIENCE;
  message: string;
  created_at: string;
};

export type HealthPageModel =
  | { state: 'signed_out' }
  | { state: 'forbidden' }
  | { state: 'unavailable'; message: string }
  | { state: 'ready'; snapshot: HealthSnapshot; alerts: HealthAlert[] };

function timeMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function durationWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

export function evaluateKeeperHealth(jobs: readonly JobRow[], now: Date): KeeperHealth {
  const nowMs = now.getTime();

  // A queued job with no waiting reason is the keeper's to start. If it has
  // waited two minutes, the keeper is not running.
  const staleQueued = jobs
    .filter((job) => job.state === 'queued' && job.reason === null && timeMs(job.updated_at) !== null)
    .sort((a, b) => (timeMs(a.updated_at) ?? 0) - (timeMs(b.updated_at) ?? 0))
    .find((job) => nowMs - (timeMs(job.updated_at) as number) >= KEEPER_STOPPED_MS);
  if (staleQueued) {
    const waited = nowMs - (timeMs(staleQueued.updated_at) as number);
    return {
      state: 'stopped',
      line: `Keeper stopped. A queued job has waited ${durationWords(waited)}.`,
      last_seen_at: staleQueued.updated_at,
      stopped_reason: 'queued_job_stale',
    };
  }

  // A running job whose lease ran out two minutes ago and is still running was
  // not taken back: the keeper stopped.
  const staleRunning = jobs
    .filter((job) => job.state === 'running')
    .map((job) => {
      const lease = timeMs(job.lease_expires_at) ?? timeMs(job.heartbeat_at) ?? timeMs(job.updated_at);
      return { job, lease };
    })
    .filter((entry): entry is { job: JobRow; lease: number } => entry.lease !== null)
    .sort((a, b) => a.lease - b.lease)
    .find((entry) => nowMs - entry.lease >= KEEPER_STOPPED_MS);
  if (staleRunning) {
    const overdue = nowMs - staleRunning.lease;
    return {
      state: 'stopped',
      line: `Keeper stopped. A running job's lease ran out ${durationWords(overdue)} ago.`,
      last_seen_at: utcSeconds(new Date(staleRunning.lease)),
      stopped_reason: 'lease_expired',
    };
  }

  let latest: number | null = null;
  for (const job of jobs) {
    for (const stamp of [timeMs(job.heartbeat_at), timeMs(job.updated_at)]) {
      if (stamp !== null && (latest === null || stamp > latest)) latest = stamp;
    }
  }
  if (latest !== null && nowMs - latest < KEEPER_STOPPED_MS) {
    return {
      state: 'beating',
      line: `Keeper is beating. Last activity ${durationWords(nowMs - latest)} ago.`,
      last_seen_at: utcSeconds(new Date(latest)),
      stopped_reason: null,
    };
  }
  if (latest === null) {
    return {
      state: 'idle',
      line: 'Keeper is idle. No jobs have been stored yet.',
      last_seen_at: null,
      stopped_reason: null,
    };
  }
  return {
    state: 'idle',
    line: `Keeper is idle. No job activity for ${durationWords(nowMs - latest)}.`,
    last_seen_at: utcSeconds(new Date(latest)),
    stopped_reason: null,
  };
}

export function buildHealthSnapshot(input: {
  companies: readonly CompanyAppFlag[];
  jobs: readonly JobRow[];
  usages: readonly DailyUsageRow[];
  now: Date;
}): HealthSnapshot {
  const { companies, jobs, usages, now } = input;
  const nowMs = now.getTime();
  const keeper = evaluateKeeperHealth(jobs, now);

  const counts: HealthJobCounts = { queued: 0, running: 0, waiting: 0, stuck: 0, failed_last_hour: 0 };
  let sandboxesRunning = 0;
  for (const job of jobs) {
    if (job.state === 'queued') {
      counts.queued += 1;
      const updated = timeMs(job.updated_at);
      if (job.reason === null && updated !== null && nowMs - updated >= KEEPER_STOPPED_MS) counts.stuck += 1;
    } else if (job.state === 'running') {
      counts.running += 1;
      if (job.kind === 'heavy') sandboxesRunning += 1;
      const lease = timeMs(job.lease_expires_at);
      if (lease !== null && lease <= nowMs) counts.stuck += 1;
    } else if (job.state === 'waiting') {
      counts.waiting += 1;
    } else if (job.state === 'failed') {
      const updated = timeMs(job.updated_at);
      if (updated !== null && nowMs - updated <= HOUR_MS) counts.failed_last_hour += 1;
    }
  }

  const usageByCompany = new Map(usages.map((usage) => [usage.company_id, usage]));
  const today: CompanyTodayUse[] = companies.map((company) => {
    const usage = usageByCompany.get(company.company_id);
    return {
      company_id: company.company_id,
      app_on: company.app_on,
      jobs_started: usage?.jobs_started ?? 0,
      sandbox_seconds: usage?.sandbox_seconds ?? 0,
      pictures: usage?.pictures ?? 0,
    };
  });
  const total = today.reduce(
    (sum, company) => ({
      jobs_started: sum.jobs_started + company.jobs_started,
      sandbox_seconds: sum.sandbox_seconds + company.sandbox_seconds,
      pictures: sum.pictures + company.pictures,
    }),
    { jobs_started: 0, sandbox_seconds: 0, pictures: 0 },
  );

  return {
    checked_at: utcSeconds(now),
    keeper,
    jobs: counts,
    sandboxes_running: sandboxesRunning,
    companies: today,
    total_today: total,
  };
}

export async function loadHealthSnapshot(store: JobStore, now: Date): Promise<HealthSnapshot> {
  const companies = await store.listCompanies();
  const jobs = await store.listJobs({});
  const day = easternDay(now);
  const usages: DailyUsageRow[] = [];
  for (const company of companies) {
    usages.push(await store.getDailyUsage(company.company_id, day));
  }
  return buildHealthSnapshot({ companies, jobs, usages, now });
}

// ---------------------------------------------------------------------------
// Support-only alerts (F111-A3). An alert goes to BlackCEO support only.
// No client is ever messaged; a directory that names anything else is refused
// whole, so an alert is dropped rather than sent to the wrong place.
// ---------------------------------------------------------------------------

export const SUPPORT_ALERT_AUDIENCE = 'blackceo_support' as const;

export type SupportRecipient = { recipient_id: string; kind: typeof SUPPORT_ALERT_AUDIENCE };

export type AlertDirectoryEntry = { recipient_id: string; kind: string };

export type SupportAlertSink = {
  send(alert: HealthAlert, recipients: readonly SupportRecipient[]): Promise<void> | void;
};

export function alertsForSnapshot(snapshot: HealthSnapshot): HealthAlert[] {
  if (snapshot.keeper.state !== 'stopped') return [];
  return [
    {
      alert_id: 'health_keeper_stopped',
      kind: 'keeper_stopped',
      audience: SUPPORT_ALERT_AUDIENCE,
      message: snapshot.keeper.line,
      created_at: snapshot.checked_at,
    },
  ];
}

export function validateSupportDirectory(entries: readonly AlertDirectoryEntry[]): SupportRecipient[] {
  const out: SupportRecipient[] = [];
  for (const entry of entries) {
    if (
      !entry ||
      entry.kind !== SUPPORT_ALERT_AUDIENCE ||
      typeof entry.recipient_id !== 'string' ||
      entry.recipient_id.trim().length === 0
    ) {
      throw new Error('health alerts go to BlackCEO support accounts only');
    }
    if (!out.some((recipient) => recipient.recipient_id === entry.recipient_id)) {
      out.push({ recipient_id: entry.recipient_id, kind: SUPPORT_ALERT_AUDIENCE });
    }
  }
  return out;
}

export function supportDirectory(ids: readonly string[]): SupportRecipient[] {
  return validateSupportDirectory(ids.map((recipient_id) => ({ recipient_id, kind: SUPPORT_ALERT_AUDIENCE })));
}

export async function sendSupportAlert(
  sink: SupportAlertSink,
  directory: readonly AlertDirectoryEntry[],
  alert: HealthAlert,
): Promise<{ sent: number; recipients: string[] }> {
  if (alert.audience !== SUPPORT_ALERT_AUDIENCE) {
    throw new Error('health alerts go to BlackCEO support accounts only');
  }
  const recipients = validateSupportDirectory(directory);
  if (recipients.length === 0) return { sent: 0, recipients: [] };
  await sink.send(alert, recipients);
  return { sent: recipients.length, recipients: recipients.map((recipient) => recipient.recipient_id) };
}

// ---------------------------------------------------------------------------
// Who may open the Health page (Design 9: for BlackCEO support). A support-role
// session, or an account named in the support list F109 supplies.
// ---------------------------------------------------------------------------

export type HealthViewer = { owner_id: string; role: string };

export function parseSupportIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((value) => value.trim()).filter(Boolean))];
}

export function canOpenHealthPage(
  viewer: HealthViewer | null | undefined,
  options: { supportIds?: readonly string[] } = {},
): boolean {
  if (!viewer || typeof viewer.owner_id !== 'string' || viewer.owner_id.length === 0) return false;
  if (viewer.role === 'support') return true;
  return (options.supportIds ?? []).includes(viewer.owner_id);
}
