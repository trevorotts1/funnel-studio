import type { Metadata } from 'next';
import * as React from 'react';
import { parseRevisionParam } from '../../../../lib/preview';
import { EditorHost } from './editor-host';

// S6 — the page editor at /p/:campaign/:page. F65's frame mounts it through
// the screen:editor slot; the page is addressed by campaign, page and the
// revision in the query. It is a private preview for the signed-in owner only
// and is never indexed.
export const metadata: Metadata = {
  title: 'Page editor',
  robots: { index: false, follow: false },
};

export default async function PageEditorRoute({
  params,
  searchParams,
}: {
  params: Promise<{ campaign: string; page: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { campaign, page } = await params;
  const query = (await searchParams) ?? {};
  const rawRevision = Array.isArray(query.revision) ? query.revision[0] : query.revision;
  const revision = parseRevisionParam(rawRevision);
  // Next hands the address over still encoded, so a page id's colons arrive as %3A.
  return <EditorHost campaign={decodeURIComponent(campaign)} page={decodeURIComponent(page)} revision={revision} />;
}
