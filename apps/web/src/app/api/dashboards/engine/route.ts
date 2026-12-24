import { getDashboardsDeps, makeDashboardsHandlers } from '../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeDashboardsHandlers(getDashboardsDeps);

export const POST = handlers.engineCommand;
