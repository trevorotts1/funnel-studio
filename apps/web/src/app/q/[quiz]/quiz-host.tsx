'use client';

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { EditorFrame } from '../../../components/editor/EditorFrame';
import { openAppHref } from '../../../components/frame/open-app';
import { MapView } from '../../../components/map/MapView';
import { QuizStepView } from '../../../components/quiz/QuizStepView';
import { apiFetch } from '../../../lib/auth/client';
import { mapSchema, quizStepsSchema } from '../../../lib/contract/cards';
import { runAppCommand } from '../../../lib/engine-client';
import { extractQuizMap, extractQuizSteps, previewTarget } from '../../../lib/quiz';
import type { QuizAnswers, QuizDraftInfo, QuizHistoryEntry, QuizMap, QuizSteps } from '../../../lib/quiz';
import { quizStepOfBox, type MapBox } from '../../../lib/map';
import { makeEditorSlots } from '../../p/editor-slots';

// S9 — the quiz step view with its inner parts: F80's editor frame and F85's map.
// ICC-4: the host hands F84 the stored steps, map and previews, and asks the
// steps route when the server first draw had none. It then reads the engine's
// own step pages (with their block maps) and map, and sends every change
// through /api/command.

export type QuizStepViewHostProps = {
  quiz_id: string;
  open_step?: string | null;
  initial_steps?: QuizSteps | null;
  initial_map?: QuizMap | null;
  initial_answers?: QuizAnswers | null;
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
  initial_answers?: QuizAnswers | null;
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
  open_step = null,
  initial_steps = null,
  initial_map = null,
  initial_answers = null,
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

  // Preview walks the stored answers, which a change moves on; an old answer never replaces a newer one.
  const [changedAnswers, setChangedAnswers] = useState<QuizAnswers | null>(null);
  const answers = changedAnswers ?? initial_answers ?? fetched?.initial_answers ?? null;
  async function readAnswers() {
    try {
      const response = await apiFetch(stepsPath(quiz_id), { method: 'GET', headers: { accept: 'application/json' } });
      const { data } = (await response.json()) as { data?: RouteQuizData };
      const read = data?.initial_answers;
      if (read) setChangedAnswers((old) => (old && old.revision > read.revision ? old : read));
    } catch {
      // Preview says it needs the map until the next change or visit reads it
    }
  }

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

  const slots = makeEditorSlots();
  return (
    <QuizStepView
      key={viewKey}
      quiz_id={quiz_id}
      initial_steps={steps}
      initial_map={map}
      previews={mergedPreviews}
      initial_draft={mergedDraft}
      initial_history={mergedHistory}
      answers={answers}
      initial_state={open_step ? { open: { kind: 'step', step_id: open_step } } : undefined}
      on_changed={() => void readAnswers()}
      campaign_run_id={runId}
      campaign_href={campaignHref}
      convert_and_flow_url={convertFlowUrl}
      quiz_installed={installed}
      run_command={run_command}
      editor_frame={(props, edit) => (
        <EditorFrame
          page_ref={props.page_ref}
          revision={props.revision}
          quiz_id={props.quiz_id}
          block_map={edit?.block_map}
          run_command={run_command}
          slots={{
            ...slots,
            'editor-selection': edit && ((slot) => slots['editor-selection']?.({ ...slot, run_command: edit.run_command })),
            'editor-blocks': undefined, // a quiz step has no page sections to move
          }}
        />
      )}
      map_view={(props, openStep) =>
        // After a change the map is read again, because its boxes follow the steps.
        React.cloneElement(<MapView target={props.target} />, {
          map: changedRef.current ? undefined : map ?? undefined,
          campaign_id: runId,
          on_open: (box: MapBox, href: string) => {
            const step = quizStepOfBox(box);
            if (step) openStep(step);
            else openAppHref(href);
          },
          run_command,
        })
      }
    />
  );
}
