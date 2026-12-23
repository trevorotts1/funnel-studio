'use client';

import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { EditorFrame } from '../../../components/editor/EditorFrame';
import { MapView } from '../../../components/map/MapView';
import { QuizStepView } from '../../../components/quiz/QuizStepView';
import { apiFetch } from '../../../lib/auth/client';
import { mapSchema, quizStepsSchema } from '../../../lib/contract/cards';
import type { QuizDraftInfo, QuizHistoryEntry, QuizMap, QuizSteps } from '../../../lib/quiz';
import { makeEditorSlots } from '../../p/editor-slots';

// S9 — the quiz step view with its inner parts: F80's editor frame and F85's map.
// ICC-4: the host hands F84 the stored steps, map, previews and the quiz route
// runner, and asks the real steps route when the server first draw had none.

export type QuizStepViewHostProps = {
  quiz_id: string;
  initial_steps?: QuizSteps | null;
  initial_map?: QuizMap | null;
  previews?: Record<string, string> | null;
  initial_draft?: QuizDraftInfo;
  initial_history?: QuizHistoryEntry[];
  campaign_run_id?: string | null;
  campaign_href?: string | null;
  convert_and_flow_url?: string | null;
  quiz_installed?: boolean;
};

type RouteQuizData = {
  initial_steps?: unknown;
  initial_map?: unknown;
  previews?: Record<string, string> | null;
  initial_draft?: QuizDraftInfo;
  initial_history?: QuizHistoryEntry[];
  campaign_run_id?: string | null;
  campaign_href?: string | null;
  convert_and_flow_url?: string | null;
  quiz_installed?: boolean;
};

function quizStepsFrom(value: unknown): QuizSteps | null {
  const parsed = quizStepsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function quizMapFrom(value: unknown): QuizMap | null {
  const parsed = mapSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function stepsPath(quizId: string): string {
  return `/q/${encodeURIComponent(quizId)}/steps`;
}

export function QuizStepViewHost({
  quiz_id,
  initial_steps = null,
  initial_map = null,
  previews = null,
  initial_draft,
  initial_history,
  campaign_run_id = null,
  campaign_href = null,
  convert_and_flow_url = null,
  quiz_installed = false,
}: QuizStepViewHostProps) {
  const [fetched, setFetched] = useState<RouteQuizData | null>(null);

  const run_command = useCallback(
    async (command: unknown): Promise<unknown> => {
      try {
        const response = await apiFetch(stepsPath(quiz_id), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ command }),
        });
        let answer: unknown = null;
        try {
          answer = await response.json();
        } catch {
          answer = null;
        }
        if (answer && typeof answer === 'object') return answer;
        return { state: 'failed', message: 'The quiz engine did not answer.' };
      } catch {
        return { state: 'failed', message: 'The quiz engine could not be reached.' };
      }
    },
    [quiz_id],
  );

  useEffect(() => {
    if (initial_steps && initial_map) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch(stepsPath(quiz_id), {
          method: 'GET',
          headers: { accept: 'application/json' },
        });
        if (!response.ok) return;
        const answer = (await response.json()) as unknown;
        if (!answer || typeof answer !== 'object') return;
        const record = answer as { ok?: unknown; data?: unknown };
        if (record.ok !== true || !record.data || typeof record.data !== 'object') return;
        if (!cancelled) setFetched(record.data as RouteQuizData);
      } catch {
        // keep the loading card; the next visit asks the route again
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [quiz_id, initial_steps, initial_map]);

  const steps = initial_steps ?? quizStepsFrom(fetched?.initial_steps);
  const map = initial_map ?? quizMapFrom(fetched?.initial_map);
  const mergedPreviews = previews ?? fetched?.previews ?? null;
  const mergedDraft = initial_draft ?? fetched?.initial_draft;
  const mergedHistory = initial_history ?? fetched?.initial_history;
  const runId = campaign_run_id ?? fetched?.campaign_run_id ?? null;
  const campaignHref = campaign_href ?? fetched?.campaign_href ?? null;
  const convertFlowUrl = convert_and_flow_url ?? fetched?.convert_and_flow_url ?? null;
  const installed = quiz_installed || (fetched?.quiz_installed ?? false);
  // ICC-4: the reducer reads its initial props once, so a fetched steps or map
  // arrival must remount the view instead of leaving it on the loading card.
  const viewKey = `${quiz_id}:${steps ? steps.revision : 'pending'}:${map ? 'map' : 'no-map'}`;

  return (
    <QuizStepView
      key={viewKey}
      quiz_id={quiz_id}
      initial_steps={steps}
      initial_map={map}
      previews={mergedPreviews}
      initial_draft={mergedDraft}
      initial_history={mergedHistory}
      campaign_run_id={runId}
      campaign_href={campaignHref}
      convert_and_flow_url={convertFlowUrl}
      quiz_installed={installed}
      run_command={run_command}
      editor_frame={(props) => (
        <EditorFrame
          page_ref={props.page_ref}
          revision={props.revision}
          quiz_id={props.quiz_id}
          run_command={run_command}
          slots={makeEditorSlots()}
        />
      )}
      map_view={(props) => {
        const view = <MapView target={props.target} />;
        return map
          ? React.cloneElement(view, { map, run_command })
          : React.cloneElement(view, { run_command });
      }}
    />
  );
}
