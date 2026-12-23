import { getDashboardsDeps, makeDashboardsHandlers } from '../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeDashboardsHandlers(getDashboardsDeps);

export const GET = handlers.get;
export const PATCH = handlers.patch;
