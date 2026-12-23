import * as React from 'react';
import { QuizStepViewHost } from './quiz-host';

// S9 — the quiz step view at /q/:quiz (frame slot screen:quiz). F84 hosts
// F80's editor frame (slot editor-frame) and F85's map (slot map-view); the
// host that folds this screen in supplies the stored step pages and map.
export default async function QuizPage({
  params,
}: {
  params: Promise<{ quiz: string }>;
}) {
  const { quiz } = await params;
  return <QuizStepViewHost quiz_id={quiz} />;
}
