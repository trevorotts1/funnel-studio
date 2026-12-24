import { getDoorsDeps, makeDoorHandler } from '../../../../lib/doors';

// F97 — the secure interface (doors), version 1. One signed call body per
// request; the six call names are in F64's contract (interfaceCallSchema).
// There is no call that decides an approval.
export const dynamic = 'force-dynamic';

export const POST = makeDoorHandler(getDoorsDeps);
