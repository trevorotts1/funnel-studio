'use client';

import * as React from 'react';
import { useState } from 'react';
import { putInBox as putInScreenBox } from '../../lib/box';
import { Button, EmptyState, LoadingCard } from '../ui/primitives';
import { useIdea, type IdeaView } from './model';
import { MORE_CSS } from './styles';

// S11 — Ideas (our design): the engine's next-best-change recommendations, each
// with its reason. The button puts the idea's words into the host's box
// (F74/F75 through on_use_idea; left out, the box on the screen) and sends
// nothing by itself.

export type IdeasScreenProps = {
  ideas?: readonly IdeaView[];
  loading?: boolean;
  on_use_idea?: (words: string) => void;
};

export function IdeasScreen({ ideas = [], loading = false, on_use_idea = putInScreenBox }: IdeasScreenProps) {
  const [notice, setNotice] = useState('');

  function putInBox(idea: IdeaView) {
    const outcome = useIdea(idea, on_use_idea);
    setNotice(
      outcome.delivered
        ? 'Put in the box. Nothing is sent until you press send.'
        : 'The box is not connected on this screen.',
    );
  }

  return (
    <section className="fs-more" data-screen="ideas" aria-labelledby="fs-ideas-title">
      <style>{MORE_CSS}</style>
      <header className="fs-more-head">
        <h1 id="fs-ideas-title" className="fs-more-title">
          Ideas
        </h1>
        <p className="fs-more-sub">Next-best-change recommendations from the engine, each with its reason.</p>
      </header>

      {loading ? (
        <LoadingCard label="Loading ideas" lines={4} />
      ) : ideas.length === 0 ? (
        <EmptyState title="No ideas yet" description="Recommendations from the engine will show here." />
      ) : (
        <>
          <ul className="fs-more-list">
            {ideas.map((idea) => (
              <li key={idea.idea_id} className="fs-more-row" data-idea-id={idea.idea_id}>
                <div className="fs-more-row-head">
                  <h2 className="fs-more-name">{idea.words}</h2>
                </div>
                <p className="fs-more-line">Why: {idea.reason}</p>
                <div className="fs-more-actions">
                  <Button
                    type="button"
                    aria-label={`Use this idea: ${idea.words}`}
                    onClick={() => putInBox(idea)}
                  >
                    Use this idea
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {notice ? (
            <p role="status" className="fs-more-notice">
              {notice}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
