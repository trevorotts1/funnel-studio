'use client';

import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { EditorFrame } from '../../../../components/editor/EditorFrame';
import {
  commandAnswerAccepted,
  commandChangesBlockMap,
  loadEditorBlockMap,
  makeEditorCommandRunner,
  type EditorCommandRunner,
} from '../../../../components/editor/command-client';
import { apiFetch } from '../../../../lib/auth/client';
import { previewPath, resolveEditorAddress, type StoredChecks } from '../../../../lib/preview';
import type { BlockMap } from '../../../../lib/contract';
import { makeEditorSlots } from '../../editor-slots';
import { usePublishApproval, useStoredPage } from '../../../../components/editor/use-stored-page';
import { publishRequestForPage } from '../../../../lib/preview';

// S6 — the page editor with its inner parts filled (F81, F82, F83).
// ICC-3: the host supplies the one F95 command runner (edits, history, versions
// and Ask to publish), loads the F67 block map for the shown revision, and
// reloads it whenever an accepted page command returns a new revision.
export function EditorHost({
  campaign,
  page,
  revision,
}: {
  campaign: string;
  page: string;
  revision: number;
}) {
  const [shownRevision, setShownRevision] = useState(revision);
  const [blockMap, setBlockMap] = useState<BlockMap | null>(null);
  const [blockMapRefresh, setBlockMapRefresh] = useState(0);
  const [selectedBlock, setSelectedBlock] = useState<string | null>(null);
  const [checks, setChecks] = useState<StoredChecks | null>(null);

  useEffect(() => {
    setShownRevision(revision);
  }, [revision]);

  let pageRef: string | null = null;
  try {
    pageRef = resolveEditorAddress({ campaign, page, revision: shownRevision }).page_ref;
  } catch {
    pageRef = null;
  }

  const stored = useStoredPage(pageRef);
  const [approval, readApprovalAgain] = usePublishApproval(pageRef, shownRevision);

  const baseRunner = useMemo<EditorCommandRunner>(() => makeEditorCommandRunner(), []);
  const runCommand = useCallback<EditorCommandRunner>(
    async (command: unknown) => {
      const answer = await baseRunner(command);
      if (commandChangesBlockMap(command) && commandAnswerAccepted(answer)) {
        setBlockMapRefresh((count) => count + 1);
      }
      if ((command as { action?: unknown } | null)?.action === 'approval.ask') readApprovalAgain();
      return answer;
    },
    [baseRunner, readApprovalAgain],
  );

  useEffect(() => {
    if (!pageRef) {
      setBlockMap(null);
      return;
    }
    let cancelled = false;
    setBlockMap(null);
    setSelectedBlock(null); // block ids count places on one revision, so a selection never outlives its map
    void loadEditorBlockMap(runCommand, pageRef, shownRevision).then((map) => {
      if (!cancelled) setBlockMap(map);
    });
    return () => {
      cancelled = true;
    };
  }, [pageRef, shownRevision, blockMapRefresh, runCommand]);

  useEffect(() => {
    let cancelled = false;
    setChecks(null);
    void (async () => {
      try {
        const response = await apiFetch(`${previewPath({ campaign, page, revision: shownRevision })}&part=checks`);
        const answer = response.ok ? ((await response.json()) as { checks?: StoredChecks }) : null;
        if (!cancelled) setChecks(answer?.checks ?? null);
      } catch {
        // the checks panel says that none are stored
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [campaign, page, shownRevision, blockMapRefresh]);

  const handleRevision = useCallback((next: number) => {
    if (Number.isInteger(next) && next >= 1) setShownRevision(next);
  }, []);

  return (
    <EditorFrame
      campaign={campaign}
      page={page}
      revision={shownRevision}
      checks={checks}
      block_map={blockMap}
      selected_block_id={selectedBlock}
      on_select_block={setSelectedBlock}
      run_command={runCommand}
      on_revision={handleRevision}
      page_info={stored?.page_info}
      brand_colours={stored?.brand_colours}
      approval={approval}
      publish_request={
        pageRef ? publishRequestForPage({ page_ref: pageRef, revision: shownRevision, page_info: stored?.page_info }) : null
      }
      slots={makeEditorSlots()}
    />
  );
}
