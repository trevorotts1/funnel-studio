import { getSetupRouteDeps, makeSetupRoute } from '../../../components/more/server';

export const dynamic = 'force-dynamic';

const route = makeSetupRoute(getSetupRouteDeps);

export const GET = route.get;
export const PATCH = route.patch;
