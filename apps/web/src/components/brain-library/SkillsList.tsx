'use client';

import * as React from 'react';
import { tryAbility, type SkillRow } from '../../lib/library';
import { Button, Tag } from '../ui/primitives';

// F87 — the Skills tab body (S7): one read-only row per ability with its state
// from phase one's capability report. There is no switch, no install button and
// no remove button: skills come with the pinned pack, which BlackCEO updates
// for every company at once.

export type SkillsListProps = {
  skills: readonly SkillRow[];
  on_try_it?: (sentence: string) => void;
};

const STATE_TONE = {
  ready: 'green',
  needs_attention: 'amber',
  not_set_up: 'neutral',
} as const;

export function SkillsList({ skills, on_try_it }: SkillsListProps) {
  return (
    <section className="fs-library-section" aria-labelledby="fs-skills-title" data-library-list="skills">
      <div className="fs-library-head">
        <h2 id="fs-skills-title" className="fs-library-title">
          Skills
        </h2>
      </div>
      <p className="fs-library-sub">
        What the agent can do for funnels for this company. Skills come with the pinned pack and are read only here.
      </p>
      <ul className="fs-library-list" data-skill-count={skills.length}>
        {skills.map((skill) => (
          <li
            key={skill.ability_id}
            className="fs-library-row"
            data-ability-id={skill.ability_id}
            data-state={skill.state}
          >
            <div className="fs-library-row-main">
              <div className="fs-library-row-head">
                <h3 className="fs-library-row-name">{skill.name}</h3>
                <Tag tone={STATE_TONE[skill.state]}>{skill.state_label}</Tag>
              </div>
              <p className="fs-library-line">{skill.purpose}</p>
              {skill.detail ? <p className="fs-library-note">{skill.detail}</p> : null}
            </div>
            <Button
              type="button"
              onClick={() => {
                tryAbility(skill, on_try_it);
              }}
            >
              Try it
              <span className="sr-only"> for {skill.name}</span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
