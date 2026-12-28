import { makeGoogleCallbackRoute } from '../../../../../lib/auth/google-route';
import { getAuthDeps } from '../../../../../lib/auth/server';

export const dynamic = 'force-dynamic';

const route = makeGoogleCallbackRoute(getAuthDeps);

export const GET = route.GET;
