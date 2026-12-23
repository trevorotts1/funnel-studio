import { getFilesDeps, makeFilesHandlers } from '../../../lib/files';

export const dynamic = 'force-dynamic';

const handlers = makeFilesHandlers(getFilesDeps);

export const POST = handlers.upload;
