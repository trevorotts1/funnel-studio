import type { Metadata } from 'next';
import * as React from 'react';
import { EditorFrame } from '../../../../components/editor/EditorFrame';
import { parseRevisionParam } from '../../../../lib/preview';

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
  return <EditorFrame campaign={campaign} page={page} revision={revision} />;
}
