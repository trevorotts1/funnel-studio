import { getCafLinkDeps, makeCafLinkHandlers } from './route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeCafLinkHandlers(getCafLinkDeps);

export const GET = handlers.GET;
export const POST = handlers.POST;
export const DELETE = handlers.DELETE;
