import * as React from 'react';
import { QuizzesScreen } from '../../components/lists/ListScreens';

// S11 — Quizzes (F90): quiz drafts across all campaigns. F65's frame mounts
// this screen at /quizzes (slot screen:quizzes). The host supplies the stored
// records or F95's read together with the signed-in company.
export default async function QuizzesPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = (await searchParams) ?? {};
  const campaign = typeof params.campaign === 'string' && params.campaign.length > 0 ? params.campaign : undefined;
  return <QuizzesScreen initial_filter={campaign ? { campaign } : undefined} />;
}
