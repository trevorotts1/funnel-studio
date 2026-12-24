import { getSetupRouteDeps } from '../../../components/more/server';
import { makeSessionRoute } from '../../../lib/auth/session-route';
import { getAuthDeps } from '../../../lib/auth/server';

export const dynamic = 'force-dynamic';

const route = makeSessionRoute(() => {
  const deps = getAuthDeps();
  return deps && { ...deps, prefsStore: getSetupRouteDeps()?.prefsStore };
});

export const GET = route.GET;
export const POST = route.POST;
