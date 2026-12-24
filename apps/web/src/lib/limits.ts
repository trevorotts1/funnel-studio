// F111 — daily limits and rate limits (Design 9, C18).
//
// Inside the app, per company per day, a cap on jobs, on builder (sandbox)
// minutes and on pictures. A company at its cap gets the plain line the owner
// reads and no new job starts; another company is not affected. F98's keeper
// takes the caps through KeeperDeps.dailyCaps; keeperRunWithDailyLimits fills
// that seam from this one policy. Rate limits carry Design 9's defaults.

import {
  DAILY_LIMIT_LINE,
  keeperRun,
  type DailyCaps,
  type DailyUsageRow,
  type JobStore,
  type KeeperDeps,
  type KeeperResult,
} from './jobs';

export { DAILY_LIMIT_LINE };

export const RESET_LINE = 'Resets at midnight Eastern.';

export type DailyLimits = {
  jobs: number | null;
  sandbox_minutes: number | null;
  pictures: number | null;
};

// DEFAULT caps until F109's admin console sets a company's own (companyDailyLimits). One place only.
export const DEFAULT_DAILY_LIMITS: DailyLimits = Object.freeze({
  jobs: 100,
  sandbox_minutes: 120,
  pictures: 50,
});

export type DailyLimitOptions = {
  defaults?: Partial<DailyLimits>;
  overrides?: Record<string, Partial<DailyLimits>>;
};

export type DailyLimitKind = 'job' | 'heavy' | 'picture';

export type DailyLimitKey = 'jobs' | 'sandbox_minutes' | 'pictures';

export type DailyLimitDecision = {
  allowed: boolean;
  reached: DailyLimitKey | null;
  line: string | null;
};

export type TodayLimitRow = {
  key: DailyLimitKey;
  label: string;
  used: number;
  cap: number | null;
  at_cap: boolean;
  line: string | null;
};

function capValue(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a whole number of 0 or more, or null`);
  }
  return value;
}

export function normalizeDailyLimits(
  input: Partial<DailyLimits> | undefined,
  base: DailyLimits = DEFAULT_DAILY_LIMITS,
): DailyLimits {
  if (input === undefined) return { ...base };
  return {
    jobs: 'jobs' in input ? capValue(input.jobs, 'jobs') : base.jobs,
    sandbox_minutes: 'sandbox_minutes' in input ? capValue(input.sandbox_minutes, 'sandbox_minutes') : base.sandbox_minutes,
    pictures: 'pictures' in input ? capValue(input.pictures, 'pictures') : base.pictures,
  };
}

export function resolveDailyLimits(companyId: string, options: DailyLimitOptions = {}): DailyLimits {
  const base = options.defaults ? normalizeDailyLimits(options.defaults) : DEFAULT_DAILY_LIMITS;
  const override = options.overrides?.[companyId];
  return override ? normalizeDailyLimits(override, base) : { ...base };
}

export function toDailyCaps(limits: DailyLimits): DailyCaps {
  return {
    jobs: limits.jobs,
    sandbox_seconds: limits.sandbox_minutes === null ? null : Math.round(limits.sandbox_minutes * 60),
    pictures: limits.pictures,
  };
}

// The company's own caps from the admin console, which counts builder time in seconds.
export async function companyDailyLimits(
  store: Pick<JobStore, 'getDailyCaps'>,
  companyId: string,
): Promise<DailyLimits> {
  const own = await store.getDailyCaps(companyId);
  return {
    jobs: own.jobs ?? DEFAULT_DAILY_LIMITS.jobs,
    sandbox_minutes: own.sandbox_seconds == null ? DEFAULT_DAILY_LIMITS.sandbox_minutes : own.sandbox_seconds / 60,
    pictures: own.pictures ?? DEFAULT_DAILY_LIMITS.pictures,
  };
}

// The resolver F98's keeper calls through KeeperDeps.dailyCaps.
export function createDailyCapsResolver(options: DailyLimitOptions = {}): (companyId: string) => DailyCaps {
  const base = options.defaults ? normalizeDailyLimits(options.defaults) : DEFAULT_DAILY_LIMITS;
  const resolved = new Map<string, DailyLimits>();
  for (const [companyId, entry] of Object.entries(options.overrides ?? {})) {
    resolved.set(companyId, normalizeDailyLimits(entry, base));
  }
  return (companyId: string) => toDailyCaps(resolved.get(companyId) ?? base);
}

export function keeperRunWithDailyLimits(deps: KeeperDeps, options: DailyLimitOptions = {}): Promise<KeeperResult> {
  return keeperRun({ ...deps, dailyCaps: deps.dailyCaps ?? createDailyCapsResolver(options) });
}

export function evaluateDailyLimit(
  limits: DailyLimits,
  usage: DailyUsageRow,
  kind: DailyLimitKind = 'job',
): DailyLimitDecision {
  if ((kind === 'job' || kind === 'heavy') && limits.jobs !== null && usage.jobs_started >= limits.jobs) {
    return { allowed: false, reached: 'jobs', line: DAILY_LIMIT_LINE };
  }
  if (
    kind === 'heavy' &&
    limits.sandbox_minutes !== null &&
    usage.sandbox_seconds >= limits.sandbox_minutes * 60
  ) {
    return { allowed: false, reached: 'sandbox_minutes', line: DAILY_LIMIT_LINE };
  }
  if (kind === 'picture' && limits.pictures !== null && usage.pictures >= limits.pictures) {
    return { allowed: false, reached: 'pictures', line: DAILY_LIMIT_LINE };
  }
  return { allowed: true, reached: null, line: null };
}

export function todayLimitsLines(limits: DailyLimits, usage: DailyUsageRow): TodayLimitRow[] {
  const jobsAtCap = limits.jobs !== null && usage.jobs_started >= limits.jobs;
  const sandboxSeconds = toDailyCaps(limits).sandbox_seconds ?? null;
  const sandboxAtCap = sandboxSeconds !== null && usage.sandbox_seconds >= sandboxSeconds;
  const picturesAtCap = limits.pictures !== null && usage.pictures >= limits.pictures;
  return [
    {
      key: 'jobs',
      label: 'Jobs',
      used: usage.jobs_started,
      cap: limits.jobs,
      at_cap: jobsAtCap,
      line: jobsAtCap ? DAILY_LIMIT_LINE : null,
    },
    {
      key: 'sandbox_minutes',
      label: 'Builder minutes',
      used: Math.floor(usage.sandbox_seconds / 60),
      cap: limits.sandbox_minutes === null ? null : Math.round(limits.sandbox_minutes * 10) / 10,
      at_cap: sandboxAtCap,
      line: sandboxAtCap ? DAILY_LIMIT_LINE : null,
    },
    {
      key: 'pictures',
      label: 'Pictures',
      used: usage.pictures,
      cap: limits.pictures,
      at_cap: picturesAtCap,
      line: picturesAtCap ? DAILY_LIMIT_LINE : null,
    },
  ];
}

export function dailyLimitPlainLine(rows: readonly TodayLimitRow[]): string | null {
  return rows.some((row) => row.at_cap) ? DAILY_LIMIT_LINE : null;
}

// ---------------------------------------------------------------------------
// Rate limits (Design 9): per company and per door, 60 interface calls a
// minute; 5 pass trades a minute; 3 sign-in codes an hour for one email.
// Over the limit gets a plain "slow down" answer and nothing is lost.
// ---------------------------------------------------------------------------

export const SLOW_DOWN_LINE = 'Slow down. Try again in a minute.';

export type RateLimitRule = { limit: number; window_seconds: number };

export const RATE_LIMIT_RULES = {
  interface_per_minute: { limit: 60, window_seconds: 60 },
  pass_trades_per_minute: { limit: 5, window_seconds: 60 },
  sign_in_codes_per_email_per_hour: { limit: 3, window_seconds: 3600 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitScope = keyof typeof RATE_LIMIT_RULES;

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
  line: string | null;
};

export function rateLimitKey(scope: RateLimitScope, id: string): string {
  return `${scope}:${id}`;
}

// A fixed-window counter in memory. A shared store can replace it behind the
// same take() call when doors run on more than one server instance.
export class InMemoryRateLimiter {
  private readonly buckets = new Map<string, { start_ms: number; count: number }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  take(scope: RateLimitScope, id: string, nowMs: number = this.now()): RateLimitDecision {
    const rule: RateLimitRule = RATE_LIMIT_RULES[scope];
    const key = rateLimitKey(scope, id);
    const windowMs = rule.window_seconds * 1000;
    const bucket = this.buckets.get(key);
    if (!bucket || nowMs - bucket.start_ms >= windowMs) {
      this.buckets.set(key, { start_ms: nowMs, count: 1 });
      return { allowed: true, remaining: Math.max(0, rule.limit - 1), retry_after_seconds: 0, line: null };
    }
    if (bucket.count >= rule.limit) {
      const retry = Math.max(1, Math.ceil((windowMs - (nowMs - bucket.start_ms)) / 1000));
      return { allowed: false, remaining: 0, retry_after_seconds: retry, line: SLOW_DOWN_LINE };
    }
    bucket.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, rule.limit - bucket.count),
      retry_after_seconds: 0,
      line: null,
    };
  }
}
