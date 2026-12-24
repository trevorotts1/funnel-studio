'use client';

import * as React from 'react';
import { HELP_SECTIONS } from './model';
import { MORE_CSS } from './styles';

// S11 — Help (our design): a short page of how the app works and what it never
// does without a yes. No records and no controls.

export function HelpScreen() {
  return (
    <section className="fs-more" data-screen="help" aria-labelledby="fs-help-title">
      <style>{MORE_CSS}</style>
      <header className="fs-more-head">
        <h1 id="fs-help-title" className="fs-more-title">
          Help
        </h1>
        <p className="fs-more-sub">How Funnel Studio works, and what it never does without your yes.</p>
      </header>
      {HELP_SECTIONS.map((section, index) => (
        <section
          key={section.title}
          className="fs-more-section"
          aria-labelledby={`fs-help-section-${index}`}
        >
          <h2 id={`fs-help-section-${index}`} className="fs-more-h2">
            {section.title}
          </h2>
          <ul className="fs-more-list">
            {section.lines.map((line, lineIndex) => (
              <li key={lineIndex} className="fs-more-line">
                {line}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
