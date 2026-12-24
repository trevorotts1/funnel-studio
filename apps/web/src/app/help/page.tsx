import * as React from 'react';
import { redirect } from 'next/navigation';
import { HelpScreen } from '../../components/more/HelpScreen';
import { pageCaller } from '../../components/more/page-session';

// S11 — Help at /help (frame slot screen:help). AppFrame's switch and sign-in
// gate wrap it; a caller with no session is sent to sign-in.
export const dynamic = 'force-dynamic';

export default async function HelpPage() {
  const caller = await pageCaller();
  if (caller.state === 'refused') redirect('/sign-in');
  return <HelpScreen />;
}
