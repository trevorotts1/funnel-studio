'use client';

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { EditorFrame } from '../../../components/editor/EditorFrame';
import { useStoredPage } from '../../../components/editor/use-stored-page';
import { MapView } from '../../../components/map/MapView';
import { QuizStepView } from '../../../components/quiz/QuizStepView';
import { apiFetch } from '../../../lib/auth/client';
import { mapSchema, quizStepsSchema } from '../../../lib/contract/cards';
import { runAppCommand } from '../../../lib/engine-client';
import { extractQuizMap, extractQuizSteps, previewTarget } from '../../../lib/quiz';
import type { QuizDraftInfo, QuizHistoryEntry, QuizMap, QuizSteps } from '../../../lib/quiz';
import { makeEditorSlots } from '../../p/editor-slots';

// A quiz is published whole by its own "Ask to publish", so its pages offer none.
function QuizPageFrame(props: React.ComponentProps<typeof EditorFrame>) {
  const stored = useStoredPage(props.page_ref ?? null);
  return <EditorFrame {...props} page_info={stored?.page_info} brand_colours={stored?.brand_colours} is_draft={false} />;
}

// S9 — the quiz step view with its inner parts: F80's editor frame and F85's map.
// ICC-4: the host hands F84 the stored steps, map and previews, and asks the
// steps route when the server first draw had none. It then reads the engine's
// own step pages (with their block maps) and map, and sends every change
// through /api/command.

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
  const [engine, setEngine] = useState<{ steps: QuizSteps | null; map: QuizMap | null } | null>(null);
  const changedRef = useRef(false);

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

  const storedSteps = initial_steps ?? quizStepsFrom(fetched?.initial_steps);
  const steps = engine?.steps ?? storedSteps;
  const map = engine?.map ?? initial_map ?? quizMapFrom(fetched?.initial_map);
  const mergedPreviews = previews ?? fetched?.previews ?? null;
  const mergedDraft = initial_draft ?? fetched?.initial_draft;
  const mergedHistory = initial_history ?? fetched?.initial_history;
  const runId = campaign_run_id ?? fetched?.campaign_run_id ?? null;
  const campaignHref = campaign_href ?? fetched?.campaign_href ?? null;
  const convertFlowUrl = convert_and_flow_url ?? fetched?.convert_and_flow_url ?? null;
  const installed = quiz_installed || (fetched?.quiz_installed ?? false);

  // A quiz id need not start with its campaign's run id, so every command names the run.
  const run_command = useCallback(
    (command: unknown): Promise<unknown> => {
      const sent = command as { name?: unknown };
      if (typeof sent.name === 'string' && sent.name.startsWith('quiz.')) changedRef.current = true;
      return runAppCommand(runId ? { run_id: runId, ...sent } : sent);
    },
    [runId],
  );

  const storedRevision = storedSteps?.revision ?? null;
  useEffect(() => {
    if (storedRevision === null) return;
    let cancelled = false;
    const run = runId ? { run_id: runId } : {};
    void Promise.all([
      runAppCommand({ name: 'quiz.step_pages', input: { page: quiz_id, revision: storedRevision }, ...run }),
      runAppCommand({ name: 'map.read', input: { target: previewTarget(quiz_id) }, ...run }),
    ]).then(([stepsAnswer, mapAnswer]) => {
      // An answer from before the owner's own change would put the old steps back.
      if (cancelled || changedRef.current) return;
      setEngine({ steps: extractQuizSteps(stepsAnswer), map: extractQuizMap(mapAnswer) });
    });
    return () => {
      cancelled = true;
    };
  }, [quiz_id, storedRevision, runId]);

  // ICC-4: the reducer reads its initial props once, so steps or a map that
  // arrive later must remount the view; the same content never does.
  const viewKey = JSON.stringify([quiz_id, steps, map]);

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
        <QuizPageFrame
          page_ref={props.page_ref}
          revision={props.revision}
          quiz_id={props.quiz_id}
          run_command={run_command}
          slots={makeEditorSlots()}
        />
      )}
      map_view={(props) =>
        // After a change the map is read again, because its boxes follow the steps.
        React.cloneElement(<MapView target={props.target} />, {
          map: changedRef.current ? undefined : map ?? undefined,
          run_command,
        })
      }
    />
  );
}
