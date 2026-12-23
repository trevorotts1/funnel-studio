import { getDoorsDeps, makeOpenLinkHandler } from '../../../../lib/doors';

// F97 — the open-link target: a one-use, ten-minute link issued by the
// owner_link call trades for one session of the company's owner.
export const dynamic = 'force-dynamic';

export const GET = makeOpenLinkHandler(getDoorsDeps);
