'use client';

import * as React from 'react';
import { EditorFrame } from '../../../../components/editor/EditorFrame';
import { makeEditorSlots } from '../../editor-slots';

// S6 — the page editor with its inner parts filled (F81, F82, F83).
export function EditorHost({
  campaign,
  page,
  revision,
}: {
  campaign: string;
  page: string;
  revision: number;
}) {
  return (
    <EditorFrame campaign={campaign} page={page} revision={revision} slots={makeEditorSlots()} />
  );
}
