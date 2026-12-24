import { getBrainDeps, makeBrainHandlers } from '../../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeBrainHandlers(getBrainDeps);

export const PATCH = handlers.updateNote;
export const DELETE = handlers.deleteNote;
