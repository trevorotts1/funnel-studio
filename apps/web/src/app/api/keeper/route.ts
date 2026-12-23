import {
  createKeeperHandler,
  createSupabaseJobStore,
  currentJobRunner,
  isVercelScheduler,
  type JobStore,
} from '../../../lib/jobs';

// F98 — the keeper's only door: Vercel's own scheduler.
//
// Vercel calls this route once a minute (apps/web/vercel.json) with
// `x-vercel-cron: 1` and `Authorization: Bearer <CRON_SECRET>`. Any other
// caller is refused before a row is read or a job starts.
// Next.js route files export only the request methods and fixed settings;
// the helpers live in lib/jobs.ts with the rest of the keeper.

export const GET = POST;

export async function POST(request: Request): Promise<Response> {
  const token = process.env.CRON_SECRET ?? '';
  if (!isVercelScheduler(request, token)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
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
  return createKeeperHandler({ store, runner }, { schedulerToken: token })(request);
}
