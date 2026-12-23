import * as React from 'react';
import { EditorFrame } from '../../../../components/editor/EditorFrame';
import { parsePreviewAddress } from '../../../../lib/preview';

// S6 — the page editor frame at /p/:campaign/:page (frame slot screen:editor).
// The address is campaign, page and revision only; the revision rides in the
// query (?revision=) from the host that opened the page, defaulting to the
// first revision until F75's host passes the shown one. The company is read
// from the session by F108's preview route, never sent from here.
export default async function EditorPage({
  params,
  searchParams,
}: {
  params: Promise<{ campaign: string; page: string }>;
  searchParams?: Promise<{ revision?: string | string[] }>;
}) {
  const { campaign, page } = await params;
  const query = (await searchParams?.catch(() => undefined)) ?? {};
  const revisionParam = Array.isArray(query.revision) ? query.revision[0] : query.revision;
  const address = parsePreviewAddress({
    campaign,
    page,
    revision: revisionParam ?? '1',
  });

  if (!address) {
    return (
      <EditorFrame
        page={{ kind: 'stored', campaign_id: 'invalid', page_id: 'invalid', revision: 1 }}
        load_state="error"
        error_message="This page could not be opened."
      />
    );
  }

  return <EditorFrame page={{ kind: 'stored', ...address }} />;
}
