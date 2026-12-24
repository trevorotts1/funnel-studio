import { getCafLinkDeps, makeCafWindowHandlers } from '../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeCafWindowHandlers(getCafLinkDeps);

export const POST = handlers.POST;
