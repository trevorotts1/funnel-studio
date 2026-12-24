'use client';

import * as React from 'react';
import { EmptyState, LoadingCard, Tag } from '../ui/primitives';
import { EMPTY_TEAM_VIEW, type TeamView } from './model';
import { MORE_CSS } from './styles';

// S11 — Team (our design): the app's own agent and the doors linked for this
// company, read only. No switch and no button changes anything here.

export type TeamScreenProps = {
  team?: TeamView;
  loading?: boolean;
};

export function TeamScreen({ team = EMPTY_TEAM_VIEW, loading = false }: TeamScreenProps) {
  return (
    <section className="fs-more" data-screen="team" aria-labelledby="fs-team-title">
      <style>{MORE_CSS}</style>
      <header className="fs-more-head">
        <div className="fs-more-row-head">
          <h1 id="fs-team-title" className="fs-more-title">
            Team
          </h1>
          <Tag>Read only</Tag>
        </div>
        <p className="fs-more-sub">The app&apos;s own agent and the doors linked for this company.</p>
      </header>

      {loading ? (
        <LoadingCard label="Loading team" lines={3} />
      ) : !team.has_records ? (
        <EmptyState
          title="No team details yet"
          description="The app's own agent and the linked doors will show here."
        />
      ) : (
        <>
          <section className="fs-more-section" aria-labelledby="fs-team-agent-title">
            <h2 id="fs-team-agent-title" className="fs-more-h2">
              The app&apos;s own agent
            </h2>
            {team.agent ? (
              <div className="fs-more-row" data-team-agent="true">
                <h3 className="fs-more-name">{team.agent.name}</h3>
                {team.agent.line ? <p className="fs-more-line">{team.agent.line}</p> : null}
              </div>
            ) : (
              <p className="fs-more-note">No agent details yet.</p>
            )}
          </section>

          <section className="fs-more-section" aria-labelledby="fs-team-doors-title">
            <h2 id="fs-team-doors-title" className="fs-more-h2">
              Doors
            </h2>
            <ul className="fs-more-list">
              {team.doors.map((door) => (
                <li
                  key={door.door_id}
                  className="fs-more-row"
                  data-door-id={door.door_id}
                  data-linked={door.linked ? 'true' : 'false'}
                >
                  <div className="fs-more-row-head">
                    <span className="fs-more-name">{door.label}</span>
                    <Tag>{door.state_word}</Tag>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </section>
  );
}
