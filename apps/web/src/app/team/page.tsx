import * as React from 'react';
import { redirect } from 'next/navigation';
import { TeamScreen } from '../../components/more/TeamScreen';
import { pageCaller } from '../../components/more/page-session';
import { loadTeamForCaller } from '../../components/more/server';

// S11 — Team at /team (frame slot screen:team). The app's own agent and the
// linked doors, read only, for a signed-in caller only.
export const dynamic = 'force-dynamic';

export default async function TeamPage() {
  const caller = await pageCaller();
  if (caller.state === 'refused') redirect('/sign-in');
  const team = await loadTeamForCaller(caller);
  return <TeamScreen team={team} />;
}
