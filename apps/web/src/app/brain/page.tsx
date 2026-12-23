import * as React from 'react';
import { BrainScreen } from '../../components/brain/BrainScreen';
import { normalizeBrainTab } from '../../lib/brain';

// S7 — the Brain at /brain. AppFrame's switch and sign-in gate wrap it through
// layout.tsx. F87 fills the Skills and Knowledge tabs through the
// brain-skills-knowledge slot; F112 fills the Connections window through the
// connect-window slot. The ?tab= query opens a tab (for example the Link tools
// button on the home screen opens /brain?tab=connections).
export default async function BrainPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const raw = resolved.tab;
  const initialTab = normalizeBrainTab(Array.isArray(raw) ? raw[0] : raw);
  return <BrainScreen initial_tab={initialTab} />;
}
