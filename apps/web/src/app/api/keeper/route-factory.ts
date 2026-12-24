import { createHash, timingSafeEqual } from 'node:crypto';
import { keeperRun, type KeeperDeps } from '../../../lib/jobs';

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
