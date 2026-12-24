import * as React from 'react';
import { redirect } from 'next/navigation';
import { IdeasScreen } from '../../components/more/IdeasScreen';
import { pageCaller } from '../../components/more/page-session';
import { loadIdeasForCaller } from '../../components/more/server';

// S11 — Ideas at /ideas (frame slot screen:ideas). Only this company's stored
// recommendations are loaded, for a signed-in caller only.
export const dynamic = 'force-dynamic';

export default async function IdeasPage() {
  const caller = await pageCaller();
  if (caller.state === 'refused') redirect('/sign-in');
  const ideas = await loadIdeasForCaller(caller);
  return <IdeasScreen ideas={ideas} />;
}
