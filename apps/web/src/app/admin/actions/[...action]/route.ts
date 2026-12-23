// F109 — the admin console's action route (Design 2, F109-A5).
//
// Every request is checked for a named BlackCEO account with the second
// sign-in step before any body is read or any company is touched. Only GET and
// POST exist: the access log is append only and there is no method here that
// changes or deletes a log line. The address is under /admin/actions so the
// app's own route walk (F96-A7) sees it only as a gated admin path.

import { getSupportDeps, makeAdminRoute } from '../../../../lib/support';

export const dynamic = 'force-dynamic';

const route = makeAdminRoute(getSupportDeps);

export const GET = route.GET;
export const POST = route.POST;
