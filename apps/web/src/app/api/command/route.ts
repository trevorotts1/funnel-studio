import { getAuthDeps } from '../../../lib/auth/server';
import { makeCommandHandler } from './route-factory';

export const dynamic = 'force-dynamic';

export const POST = makeCommandHandler(() => getAuthDeps()?.verifier ?? null);
