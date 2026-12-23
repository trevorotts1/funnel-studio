import * as React from 'react';
import { StoredList } from '../../components/lists/StoredList';

// S11 — Pages (F90): page cards across all campaigns. F65's frame mounts this
// screen at /pages (slot screen:pages). The host supplies the stored records
// or F95's read together with the signed-in company; the address only narrows
// the campaign filter.
export default async function PagesPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = (await searchParams) ?? {};
  const campaign = typeof params.campaign === 'string' && params.campaign.length > 0 ? params.campaign : undefined;
  return <StoredList kind="pages" initial_filter={campaign ? { campaign } : undefined} />;
}
