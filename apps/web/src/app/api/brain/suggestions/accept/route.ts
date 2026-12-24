import { getBrainDeps, makeBrainHandlers } from '../../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeBrainHandlers(getBrainDeps);

export const POST = handlers.acceptSuggestion;
