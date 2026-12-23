import * as React from 'react';
import { StoredList } from '../../components/lists/StoredList';

// S11 — Leads (F90): sign-ups counted once, newest first, showing only the
// campaign, version, source, time and the link to Convert & Flow. F65's frame
// mounts this screen at /leads (slot screen:leads). The host supplies the
// stored records or F95's read together with the signed-in company.
export default async function LeadsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = (await searchParams) ?? {};
  const campaign = typeof params.campaign === 'string' && params.campaign.length > 0 ? params.campaign : undefined;
  return <StoredList kind="leads" initial_filter={campaign ? { campaign } : undefined} />;
}
