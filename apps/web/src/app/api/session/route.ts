import { makeSessionRoute } from '../../../lib/auth/session-route';
import { getAuthDeps } from '../../../lib/auth/server';

export const dynamic = 'force-dynamic';

const route = makeSessionRoute(getAuthDeps);

export const GET = route.GET;
export const POST = route.POST;
