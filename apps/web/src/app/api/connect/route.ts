import { getConnectDeps, makeConnectHandlers } from './route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeConnectHandlers(getConnectDeps);

export const GET = handlers.get;
export const POST = handlers.post;
