import * as React from 'react';
import { redirect } from 'next/navigation';
import { AdsScreen } from '../../components/more/AdsScreen';
import { pageCaller } from '../../components/more/page-session';

// S11 — Ads at /ads (frame slot screen:ads). AppFrame's switch and sign-in gate
// wrap it through layout.tsx; a caller with no session is sent to sign-in.
export const dynamic = 'force-dynamic';

export default async function AdsPage() {
  const caller = await pageCaller();
  if (caller.state === 'refused') redirect('/sign-in');
  return <AdsScreen />;
}
