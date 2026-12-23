import { getLibraryDeps, makeLibraryHandlers } from '../../route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeLibraryHandlers(getLibraryDeps);

export const DELETE = handlers.removeFile;
