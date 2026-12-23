import { getCafLinkDeps, makeCafKeysHandlers } from '../../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeCafKeysHandlers(getCafLinkDeps);

export const POST = handlers.POST;
