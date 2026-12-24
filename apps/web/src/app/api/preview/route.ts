import { getPreviewDeps, makePreviewHandler } from '../../../lib/files';

export const dynamic = 'force-dynamic';

export const GET = makePreviewHandler(getPreviewDeps);
