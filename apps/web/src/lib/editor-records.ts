// What the page editor shows from the engine's stored records: the pictures of
// F14's media library, and one page's Version B with its waiting drafts.
// Only the fields the editor draws leave the server.

import type { EngineRecord } from './engine-records';

export const VERSION_RECORD_KINDS = ['page_revision', 'experiment', 'decision', 'approval'] as const;

type Fields = Record<string, any>;

export type EditorPicture = { media_ref: string; caption: string | null; picture_url: string };

export type PageVersionRecords = {
  // The stored version_b record, then its test's decision, for versionBSummaryFromRecords.
  records: Fields[];
  // approval id -> the page a waiting draft is for; page.versions does not name it.
  drafts: Record<string, string>;
};

// '<run>:<page>:<A or B>', the engine's page id.
export function pageVersionParts(page: string): { base: string; run_id: string; page_key: string } | null {
  const match = /^((.+):([^:]+)):[AB]$/.exec(page);
  return match ? { base: match[1], run_id: match[2], page_key: match[3] } : null;
}

export function editorPictures(records: readonly EngineRecord[]): EditorPicture[] {
  return records.flatMap((record) => {
    const body = record.body as Fields | undefined;
    // F68 refuses an unfinished upload, so it is not offered.
    if (body?.state !== 'complete' || !body.picture?.media_id || !body.picture.address) return [];
    return [{ media_ref: body.picture.media_id, caption: body.media?.name ?? null, picture_url: body.picture.address }];
  });
}

export function pageVersionRecords(all: readonly EngineRecord[], page: string): PageVersionRecords {
  const parts = pageVersionParts(page);
  if (!parts) return { records: [], drafts: {} };
  const records = all as readonly Fields[];
  const versionB = `${parts.base}:B`;
  const stored = records.find((record) => record.kind === 'page_revision' && record.record_id === versionB)?.body?.version_b;
  const tests = records
    .filter((record) => record.run_id === parts.run_id && record.route?.page_key === parts.page_key && record.version_b)
    .sort((a, b) => b.challenger.revision - a.challenger.revision);
  // A result is shown only beside the idea it tested.
  const test = stored ? tests.find((record) => record.version_b.sha256 === stored.sha256) : tests[0];
  const idea = stored ?? test?.version_b;
  const decision =
    test?.decision ??
    records
      .filter((record) => record.decision_id && test && record.experiment_id === test.experiment_id)
      .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at)))[0];
  const drafts: Record<string, string> = {};
  for (const record of records) {
    const target = record.kind === 'approval' ? record.body?.request?.object : null;
    if (target?.kind !== 'page' || !String(target.id).startsWith(`${parts.base}:`)) continue;
    drafts[record.body.approval_id ?? record.record_id] = target.id;
  }
  return {
    records: idea
      ? [
          { idea: idea.idea, reason: idea.reason },
          ...(decision ? [{ verdict: decision.verdict, reason: decision.reason }] : []),
        ]
      : [],
    drafts,
  };
}
