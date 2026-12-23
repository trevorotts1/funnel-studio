import { makePairRoute } from '../../../lib/auth/pair-route';
import { getAuthDeps } from '../../../lib/auth/server';

export const dynamic = 'force-dynamic';

const route = makePairRoute(getAuthDeps);

export const POST = route.POST;
