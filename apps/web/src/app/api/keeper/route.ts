import { createSupabaseJobStore, currentJobRunner, type JobStore } from '../../../lib/jobs';
import { createKeeperHandler, isVercelScheduler } from './route-factory';

// F98 — the keeper's only door: Vercel's own scheduler.
//
// Vercel calls this route once a minute (apps/web/vercel.json) with
// `Authorization: Bearer <CRON_SECRET>`. The cron secret is the only proof:
// no scheduler header is required (Vercel does not document one, and a header
// is forgeable). Any other caller is refused before a row is read or a job
// starts.

export const GET = POST;

export async function POST(request: Request): Promise<Response> {
  const token = process.env.CRON_SECRET ?? '';
  if (!isVercelScheduler(request, token)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const killSwitch = (): boolean => process.env.FUNNEL_STUDIO_PAUSED === '1';
  if (killSwitch()) {
    return Response.json(
      { status: 'paused', started: [], reclaimed: [], stopped: [], timed_queued: [], waiting: [] },
      { status: 200 },
    );
  }
  const runner = currentJobRunner();
  if (!runner) {
    return Response.json({ status: 'unavailable', reason: 'No job runner is connected.' }, { status: 503 });
  }
  let store: JobStore;
  try {
    store = createSupabaseJobStore();
  } catch {
    return Response.json({ error: 'keeper is not configured' }, { status: 503 });
  }
  // Daily caps stay with F111 (apps/web/src/lib/limits.ts), which must pass dailyCaps here.
  return createKeeperHandler({ store, runner, killSwitch }, { schedulerToken: token })(request);
}
