import * as React from 'react';
import { redirect } from 'next/navigation';
import { AlertsScreen } from '../../components/more/AlertsScreen';
import { pageCaller } from '../../components/more/page-session';
import { loadAlertsForCaller } from '../../components/more/server';

// S11 — Alerts at /alerts (frame slot screen:alerts). Only this company's
// stored alerts are loaded, and only for a signed-in caller.
export const dynamic = 'force-dynamic';

export default async function AlertsPage() {
  const caller = await pageCaller();
  if (caller.state === 'refused') redirect('/sign-in');
  const alerts = await loadAlertsForCaller(caller);
  return <AlertsScreen alerts={alerts} />;
}
