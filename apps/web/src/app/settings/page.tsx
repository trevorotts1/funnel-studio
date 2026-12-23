import * as React from 'react';
import { redirect } from 'next/navigation';
import { SettingsScreen } from '../../components/more/SettingsScreen';
import { pageCaller } from '../../components/more/page-session';

// S11 — Settings at /settings (frame slot screen:settings). AppFrame's switch
// and sign-in gate wrap it; a caller with no session is sent to sign-in.
export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const caller = await pageCaller();
  if (caller.state === 'refused') redirect('/sign-in');
  return <SettingsScreen />;
}
