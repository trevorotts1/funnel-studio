'use client';

import * as React from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { apiFetch } from '../../lib/auth/client';
import { fetchChats } from '../../lib/chats';
import { matchAppRoute, splitEmbedPath } from '../frame/access';
import { watchFrameSession } from '../frame/AppFrameRouter';
import { BOARD_STRIP_POLL_MS, BoardStrip } from './BoardStrip';

// What the frame's board-strip slot holds: the strip of the campaign open on
// screen, from its stored step events, or nothing when no campaign is open.

export async function loadCampaignSteps(
  runId: string,
): Promise<{ events: readonly unknown[]; open_results: readonly unknown[] }> {
  const response = await apiFetch(`/api/events?run_id=${encodeURIComponent(runId)}`, {
    headers: { accept: 'application/json' },
  });
  const answer = (await response.json()) as { ok?: unknown; events?: unknown; open_results?: unknown };
  if (!response.ok || answer.ok !== true || !Array.isArray(answer.events)) {
    throw new Error('The board strip could not be loaded.');
  }
  return { events: answer.events, open_results: Array.isArray(answer.open_results) ? answer.open_results : [] };
}

// The open campaign: named by the page editor's address or by ?campaign=, else
// the one the open chat is linked to.
// shortcut: a quiz address does not name its campaign, so /q/:quiz has no strip; read it from the quiz record if wanted.
function useOpenCampaign(): string | null {
  const route = matchAppRoute(splitEmbedPath(usePathname() ?? '/').path);
  const query = useSearchParams();
  const named = route?.params.campaign ?? query?.get('campaign') ?? null;
  const chatId = !named && route?.params.chat_id !== 'new' ? (route?.params.chat_id ?? null) : null;
  const [linked, setLinked] = React.useState<{ chatId: string; runId: string } | null>(null);
  const linkedRun = linked && linked.chatId === chatId ? linked.runId : null;

  React.useEffect(() => {
    if (!chatId || linkedRun) return;
    let active = true;
    const ask = () => {
      void fetchChats()
        .then((chats) => {
          const runId = chats.find((chat) => chat.chat_id === chatId)?.campaign_run_ids[0];
          if (active && runId) setLinked({ chatId, runId });
        })
        .catch(() => undefined);
    };
    ask();
    const timer = setInterval(ask, BOARD_STRIP_POLL_MS); // a chat is linked when its first campaign starts
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [chatId, linkedRun]);

  return named ?? linkedRun;
}

export function BoardStripSlot() {
  const runId = useOpenCampaign();
  const [pairedUrl, setPairedUrl] = React.useState<string | null | undefined>(undefined);
  React.useEffect(
    () => watchFrameSession((session) => setPairedUrl(session?.company?.paired_command_center_url ?? null)),
    [],
  );
  const [openResults, setOpenResults] = React.useState<readonly unknown[]>([]);
  const load = React.useCallback(async () => {
    const answer = await loadCampaignSteps(runId ?? '');
    setOpenResults(answer.open_results);
    return answer.events;
  }, [runId]);
  if (!runId || pairedUrl === undefined) return null;
  return (
    <BoardStrip
      key={runId}
      campaign_run_id={runId}
      paired_board_url={pairedUrl}
      load={load}
      resultReachable={(ref) => openResults.includes(ref)}
    />
  );
}
