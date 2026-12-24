'use client';

import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorFrame } from '../../../components/editor/EditorFrame';
import { useStoredPage } from '../../../components/editor/use-stored-page';
import { openAppHref } from '../../../components/frame/open-app';
import { MapView } from '../../../components/map/MapView';
import { QuizStepView } from '../../../components/quiz/QuizStepView';
import { apiFetch } from '../../../lib/auth/client';
import { mapSchema, quizStepsSchema } from '../../../lib/contract/cards';
import { runAppCommand } from '../../../lib/engine-client';
import { loadPreviewHtml, resolveEditorAddress } from '../../../lib/preview';
import {
  commandRefusal,
  extractQuizMap,
  extractQuizSteps,
  previewTarget,
  revisionAfterChange,
} from '../../../lib/quiz';
import type { QuizAnswers, QuizDraftInfo, QuizHistoryEntry, QuizMap, QuizSteps } from '../../../lib/quiz';
import { quizStepOfBox, type MapBox } from '../../../lib/map';
import { makeEditorSlots } from '../../p/editor-slots';

// A quiz is published whole by its own "Ask to publish", so its pages offer none.
function QuizPageFrame(props: React.ComponentProps<typeof EditorFrame>) {
  const stored = useStoredPage(props.page_ref ?? null);
  return <EditorFrame {...props} page_info={stored?.page_info} brand_colours={stored?.brand_colours} is_draft={false} />;
}

// S9 — the quiz step view with its inner parts: F80's editor frame and F85's map.
// ICC-4: the host hands F84 the stored steps, map and previews, and asks the
// steps route when the server first draw had none. It then reads the engine's
// own step pages (with their block maps), their stored HTML and the map, sends
// every change through /api/command, and reads them again after each change.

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

// The stored HTML of the frame and every step, by page: the words editor reads it.
async function stepPreviews(steps: QuizSteps): Promise<Record<string, string>> {
  const pages = [steps.frame.frame_page, ...steps.steps.map((step) => step.preview_page)];
  const loaded = await Promise.all(
    pages.map(async (page) => {
      const address = resolveEditorAddress({ page_ref: page, revision: steps.revision });
      return [page, await loadPreviewHtml(address, { fetchImpl: apiFetch })] as const;
    }),
  );
  return Object.fromEntries(loaded.flatMap(([page, result]) => (result.ok ? [[page, result.html]] : [])));
}

type EngineQuiz = { steps: QuizSteps | null; map: QuizMap | null; previews: Record<string, string> | null; reads: number };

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
  const [engine, setEngine] = useState<EngineQuiz | null>(null);
  const changedRef = useRef(false); // a change the engine's map has not been read after
  const turnRef = useRef(0); // the newest read or change: an answer from before it is dropped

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

  const storedSteps = useMemo(() => initial_steps ?? quizStepsFrom(fetched?.initial_steps), [initial_steps, fetched]);
  const storedMap = useMemo(() => initial_map ?? quizMapFrom(fetched?.initial_map), [initial_map, fetched]);
  const steps = engine?.steps ?? storedSteps;
  const map = engine?.map ?? storedMap;
  const mergedPreviews = engine?.previews ?? previews ?? fetched?.previews ?? null;
  const mergedDraft = initial_draft ?? fetched?.initial_draft;
  const mergedHistory = initial_history ?? fetched?.initial_history;
  const runId = campaign_run_id ?? fetched?.campaign_run_id ?? null;
  const campaignHref = campaign_href ?? fetched?.campaign_href ?? null;
  const convertFlowUrl = convert_and_flow_url ?? fetched?.convert_and_flow_url ?? null;
  const installed = quiz_installed || (fetched?.quiz_installed ?? false);

  const readEngine = useCallback(
    async (revision: number): Promise<void> => {
      const turn = ++turnRef.current;
      const run = runId ? { run_id: runId } : {};
      const [stepsAnswer, mapAnswer] = await Promise.all([
        runAppCommand({ name: 'quiz.step_pages', input: { page: quiz_id, revision }, ...run }),
        runAppCommand({ name: 'map.read', input: { target: previewTarget(quiz_id) }, ...run }),
      ]);
      const read = extractQuizSteps(stepsAnswer);
      const newSteps = read && read.revision >= revision ? read : null;
      const newMap = extractQuizMap(mapAnswer);
      const newPreviews = newSteps ? await stepPreviews(newSteps) : null;
      // An answer from before the owner's own change would put the old steps back.
      if (turn !== turnRef.current) return;
      if (newMap) changedRef.current = false;
      setEngine((old) => ({
        steps: newSteps ?? old?.steps ?? null,
        map: newMap ?? old?.map ?? null,
        previews: newPreviews ?? old?.previews ?? null,
        reads: (old?.reads ?? 0) + (newPreviews ? 1 : 0),
      }));
    },
    [quiz_id, runId],
  );

  // A quiz id need not start with its campaign's run id, so every command names the run.
  const run_command = useCallback(
    async (command: unknown): Promise<unknown> => {
      const sent = command as { name?: unknown; input?: { revision?: unknown } };
      const before = sent.input?.revision;
      const change = typeof sent.name === 'string' && sent.name.startsWith('quiz.') && typeof before === 'number';
      if (change) {
        turnRef.current += 1;
        changedRef.current = true;
      }
      const answer = await runAppCommand(runId ? { run_id: runId, ...sent } : sent);
      if (change) void readEngine(commandRefusal(answer) === null ? revisionAfterChange(answer, before) : before);
      return answer;
    },
    [runId, readEngine],
  );

  const storedRevision = storedSteps?.revision ?? null;
  useEffect(() => {
    if (storedRevision === null) return;
    void readEngine(storedRevision);
    return () => {
      turnRef.current += 1;
    };
  }, [storedRevision, readEngine]);

  // ICC-4: the reducer reads the stored draft, words and history once, so a
  // stored quiz that arrives later remounts the view; the engine's reads do not.
  const viewKey = JSON.stringify([quiz_id, storedSteps, storedMap]);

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
        <QuizPageFrame
          page_ref={props.page_ref}
          revision={props.revision}
          reload={engine?.reads ?? 0} // the engine writes a step's file only when its steps are read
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
