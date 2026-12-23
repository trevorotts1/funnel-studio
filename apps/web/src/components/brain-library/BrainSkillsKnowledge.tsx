'use client';

import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import {
  LIBRARY_DESIGN_LINE,
  fetchLibrary,
  type AddFileUploader,
  type KnowledgeView,
  type LibraryView,
  type SkillRow,
} from '../../lib/library';
import { Button, LoadingCard } from '../ui/primitives';
import { KnowledgeList } from './KnowledgeList';
import { SkillsList } from './SkillsList';
import { LIBRARY_CSS } from './styles';

// F87 — the Skills and Knowledge part, mounted by F86's Brain through the
// `brain-skills-knowledge` slot with `active_tab: "skills" | "knowledge"`
// (docs/CONTRACT.md section 5). F86 owns the Brain title and the four tabs;
// this piece draws only the open tab's body. It is our design: the two tabs
// showed only a loading spinner on the call.

export type BrainSkillsKnowledgeProps = {
  active_tab: 'skills' | 'knowledge';
  // Stand-in data for rendering and tests; when omitted the part loads GET /api/library.
  skills?: readonly SkillRow[];
  knowledge?: KnowledgeView;
  headers?: Record<string, string>;
  on_try_it?: (sentence: string) => void;
  on_add_file?: AddFileUploader;
  on_remove_file?: (fileId: string) => Promise<void>;
};

export function BrainSkillsKnowledge({
  active_tab,
  skills,
  knowledge,
  headers,
  on_try_it,
  on_add_file,
  on_remove_file,
}: BrainSkillsKnowledgeProps) {
  const needsFetch = active_tab === 'skills' ? skills === undefined : knowledge === undefined;
  const [view, setView] = useState<LibraryView | null>(null);
  const [loading, setLoading] = useState(needsFetch);
  const [loadError, setLoadError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const loaded = await fetchLibrary(headers);
      setView(loaded);
    } catch (error) {
      setView(null);
      setLoadError(
        error instanceof Error && error.message ? error.message : 'Skills and Knowledge could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(headers ?? {})]);

  useEffect(() => {
    if (!needsFetch) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsFetch]);

  const shownSkills = skills ?? view?.skills;
  const shownKnowledge = knowledge ?? view?.knowledge;
  const designNote = view?.design_note ?? LIBRARY_DESIGN_LINE;

  async function reloadAfterUpload() {
    if (needsFetch) {
      await load();
    }
  }

  return (
    <div className="fs-library" data-component="brain-library" data-tab={active_tab}>
      <style>{LIBRARY_CSS}</style>
      <p className="fs-library-design-note">{designNote}</p>

      {loading ? (
        <LoadingCard label="Loading Skills and Knowledge" lines={4} />
      ) : loadError && (shownSkills === undefined || shownKnowledge === undefined) ? (
        <div className="fs-library-section">
          <p role="alert" className="fs-library-alert">
            {loadError}
          </p>
          <div className="fs-library-actions">
            <Button type="button" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        </div>
      ) : active_tab === 'skills' ? (
        <SkillsList skills={shownSkills ?? []} on_try_it={on_try_it} />
      ) : (
        <KnowledgeList
          knowledge={shownKnowledge ?? emptyKnowledge()}
          headers={headers}
          on_add_file={on_add_file}
          on_remove_file={on_remove_file}
          on_reload={needsFetch ? reloadAfterUpload : undefined}
        />
      )}
    </div>
  );
}

function emptyKnowledge(): KnowledgeView {
  return {
    offer: {
      on_file: false,
      name: null,
      primary_action: null,
      quality_outcome: null,
      terms: null,
      confirmed: false,
      details: [],
    },
    audiences: [],
    brand: { colours: [], logo: null, voice: null, descriptors: [] },
    files: [],
  };
}
