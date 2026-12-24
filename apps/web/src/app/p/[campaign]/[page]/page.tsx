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
  const parts = await params;
  const campaign = decodeURIComponent(parts.campaign);
  const page = decodeURIComponent(parts.page);
  const query = (await searchParams) ?? {};
  const rawRevision = Array.isArray(query.revision) ? query.revision[0] : query.revision;
  const revision = parseRevisionParam(rawRevision);
  // Another page or version starts with nothing of the last one's history or saved mark.
  return <EditorHost key={`${campaign}:${page}`} campaign={campaign} page={page} revision={revision} />;
}
