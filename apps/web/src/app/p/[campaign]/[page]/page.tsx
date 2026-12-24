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
  // Next hands the address over still encoded (run-a%3Asolo%3AA).
  const { campaign, page } = await params.then((raw) => ({
    campaign: decodeURIComponent(raw.campaign),
    page: decodeURIComponent(raw.page),
  }));
  const query = (await searchParams) ?? {};
  const rawRevision = Array.isArray(query.revision) ? query.revision[0] : query.revision;
  const revision = parseRevisionParam(rawRevision);
  return <EditorHost campaign={campaign} page={page} revision={revision} />;
}
