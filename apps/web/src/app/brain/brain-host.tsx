'use client';

import * as React from 'react';
import { BrainScreen } from '../../components/brain/BrainScreen';
import { BrainSkillsKnowledge } from '../../components/brain-library/BrainSkillsKnowledge';

// S7 — the Brain with F87's Skills and Knowledge tabs in its slot.
export function BrainHost({ initialTab }: { initialTab: string }) {
  return (
    <BrainScreen
      initial_tab={initialTab}
      skills_knowledge={({ active_tab }) => <BrainSkillsKnowledge active_tab={active_tab} />}
    />
  );
}
