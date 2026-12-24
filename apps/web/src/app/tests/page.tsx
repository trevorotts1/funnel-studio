import * as React from 'react';
import { StoredList } from '../../components/lists/StoredList';

// S11 — Tests (F90): one row per registered test, with the engine's own state
// words and decision line. F65's frame mounts this screen at /tests (slot
// screen:tests). The host supplies the stored records or F95's read together
// with the signed-in company.
export default async function TestsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = (await searchParams) ?? {};
  const campaign = typeof params.campaign === 'string' && params.campaign.length > 0 ? params.campaign : undefined;
  // A test line of the changes bar names its own test (experimentHref).
  const test = typeof params.experiment === 'string' && params.experiment.length > 0 ? params.experiment : undefined;
  return <StoredList kind="tests" initial_filter={campaign || test ? { campaign, test } : undefined} />;
}
