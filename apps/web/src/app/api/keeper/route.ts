import { createSupabaseJobStore, currentJobRunner, utcSeconds, type JobStore } from '../../../lib/jobs';
import { closeJobLogins, createProductionJobRunner, wakeWaitingJobs } from '../../../lib/job-runner';
import { companyDailyLimits, toDailyCaps } from '../../../lib/limits';
import { createKeeperHandler, isVercelScheduler } from './route-factory';

// F98 — the keeper's only door: Vercel's own scheduler, and on Test the Test
// database (supabase/config/test-clock.sql), because Vercel wakes only Live.
//
// Vercel calls this route once a minute (apps/web/vercel.json) with
// `Authorization: Bearer <CRON_SECRET>`. The cron secret is the only proof:
// no scheduler header is required (Vercel does not document one, and a header
// is forgeable). Any other caller is refused before a row is read or a job
// starts.

// A turn or a sandbox job runs inside this call (lib/job-runner.ts keeps to it).
export const maxDuration = 800;

export const GET = POST;

export async function POST(request: Request): Promise<Response> {
  const token = process.env.CRON_SECRET ?? '';
  if (!isVercelScheduler(request, token)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  let store: JobStore | null = null;
  try {
    store = createSupabaseJobStore();
  } catch {
    // answered below
  }
  // Every run that could do its work says so, a paused one too: the Health page calls a silent keeper stopped.
  const beat = async (): Promise<void> => {
    await store?.recordKeeperBeat(utcSeconds(new Date())).catch(() => undefined);
  };
  const killSwitch = (): boolean => process.env.FUNNEL_STUDIO_PAUSED === '1';
  if (killSwitch()) {
    await beat();
    return Response.json(
      { status: 'paused', started: [], reclaimed: [], stopped: [], timed_queued: [], waiting: [] },
      { status: 200 },
    );
  }
  const runner = currentJobRunner() ?? createProductionJobRunner();
  if (!runner) {
    return Response.json({ status: 'unavailable', reason: 'No job runner is connected.' }, { status: 503 });
  }
  if (!store) return Response.json({ error: 'keeper is not configured' }, { status: 503 });
  await beat();
  await closeJobLogins().catch(() => undefined); // logins a keeper that was cut off left behind
  await wakeWaitingJobs({ jobs: store }).catch(() => undefined); // queued work starts even when this read fails
  const jobs = store;
  const dailyCaps = async (companyId: string) => toDailyCaps(await companyDailyLimits(jobs, companyId));
  return createKeeperHandler({ store, runner, killSwitch, dailyCaps }, { schedulerToken: token })(request);
}
