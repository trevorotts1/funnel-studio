import * as React from 'react';
import { QuizStepViewHost } from './quiz-host';
import { loadStoredQuizForPage } from './quiz-server';

// S9 — the quiz step view at /q/:quiz (frame slot screen:quiz). F84 hosts
// F80's editor frame (slot editor-frame) and F85's map (slot map-view); ICC-4
// server-loads the stored F72 quiz steps and F70 map for the signed-in company
// and hands them to the host. The browser host asks /q/:quiz/steps for them
// whenever the first draw could not read them.
export const dynamic = 'force-dynamic';

export default async function QuizPage({
  params,
  searchParams,
}: {
  params: Promise<{ quiz: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const quiz = decodeURIComponent((await params).quiz);
  const { step } = (await searchParams) ?? {};
  const stored = await loadStoredQuizForPage(quiz);
  return (
    <QuizStepViewHost
      quiz_id={quiz}
      open_step={typeof step === 'string' ? step : null}
      initial_steps={stored?.initial_steps ?? null}
      initial_map={stored?.initial_map ?? null}
      initial_answers={stored?.initial_answers ?? null}
      previews={stored?.previews ?? null}
      initial_draft={stored?.initial_draft}
      initial_history={stored?.initial_history}
      campaign_run_id={stored?.campaign_run_id ?? null}
      campaign_href={stored?.campaign_href ?? null}
      convert_and_flow_url={stored?.convert_and_flow_url ?? null}
      quiz_installed={stored?.quiz_installed ?? false}
    />
  );
}
