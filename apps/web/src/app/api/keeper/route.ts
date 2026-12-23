import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createSupabaseJobStore,
  currentJobRunner,
  keeperRun,
  type JobStore,
  type KeeperDeps,
} from '../../../lib/jobs';

// F98 — the keeper's only door: Vercel's own scheduler.
//
// Vercel calls this route once a minute (apps/web/vercel.json) with
// `Authorization: Bearer <CRON_SECRET>`. The cron secret is the only proof:
// no scheduler header is required (Vercel does not document one, and a header
// is forgeable). Any other caller is refused before a row is read or a job
// starts.

export function isVercelScheduler(request: Request, expectedToken: string | null | undefined): boolean {
  const token = expectedToken ?? '';
  if (!token) return false;
  const authorization = request.headers.get('authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) return false;
  const given = authorization.slice('Bearer '.length);
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(token, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export type KeeperHandlerOptions = {
  schedulerToken?: string | null;
};

export function createKeeperHandler(
  deps: KeeperDeps,
  options: KeeperHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (!isVercelScheduler(request, options.schedulerToken ?? process.env.CRON_SECRET)) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    try {
      const result = await keeperRun(deps);
      return Response.json(result, { status: 200 });
    } catch {
      return Response.json({ error: 'keeper run failed' }, { status: 500 });
    }
  };
}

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
