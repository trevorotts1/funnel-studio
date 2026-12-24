// F109 — the owner's "Who looked" read (F109-A3).
//
// GET /admin/who-looked answers every support window on the signed-in
// owner's company, with who, why, when and which screens. The company comes
// from the verified session, never from the request.

import { getSupportDeps, makeWhoLookedRoute } from '../../../lib/support';

export const dynamic = 'force-dynamic';

const route = makeWhoLookedRoute(getSupportDeps);

export const GET = route.GET;
