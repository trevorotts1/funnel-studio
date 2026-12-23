'use client';

import * as React from 'react';
import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ALIGNMENT_VALUES,
  BOOL_STYLE_PROPERTIES,
  LINK_INPUT_LABEL,
  SET_LINK_LABEL,
  TEXT_BAR_LABEL,
  TEXT_SIZE_VALUES,
  toggleStyleValue,
  type AppliedStyle,
  type StyleValue,
  type TextBarProperty,
} from '../../lib/edit';
import { SELECT_CSS } from './styles';

export type TextBarProps = {
  block_id: string;
  block_label: string;
  style: AppliedStyle;
  palette?: readonly string[];
  pending?: boolean;
  on_style: (property: TextBarProperty, value: StyleValue) => void;
  on_escape?: () => void;
};

const BOOL_LABELS: Record<(typeof BOOL_STYLE_PROPERTIES)[number], { label: string; text: string }> = {
  bold: { label: 'Bold', text: 'B' },
  italic: { label: 'Italic', text: 'I' },
  underline: { label: 'Underline', text: 'U' },
  strike_through: { label: 'Strike-through', text: 'S' },
};

// The small text bar under clicked words (S6): size, bold, italic, underline,
// strike-through, alignment, colour and link. Every press is one set-style
// command; a control never writes a style itself.
export function TextBar({
  block_id,
  block_label,
  style,
  palette = [],
  pending = false,
  on_style,
  on_escape,
}: TextBarProps) {
  const linkId = useId();
  const [link, setLink] = useState('');

  function onRootKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      on_escape?.();
    }
  }

  function submitLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    on_style('link', link);
  }

  return (
    <div
      className="fs81-textbar"
      data-component="text-bar"
      data-block-id={block_id}
      role="toolbar"
      aria-label={TEXT_BAR_LABEL}
      aria-busy={pending || undefined}
      onKeyDown={onRootKeyDown}
    >
      <style>{SELECT_CSS}</style>
      <span className="fs81-textbar-label">{block_label}</span>

      <span className="fs81-group" role="group" aria-label="Text size">
        {TEXT_SIZE_VALUES.map((size) => (
          <button
            key={size}
            type="button"
            className="fs81-btn"
            aria-label={`Text size ${size}`}
            aria-pressed={style.text_size === size}
            disabled={pending}
            onClick={() => on_style('text_size', size)}
          >
            {size.toUpperCase()}
          </button>
        ))}
      </span>

      <span className="fs81-group" role="group" aria-label="Text weight and decoration">
        {BOOL_STYLE_PROPERTIES.map((property) => (
          <button
            key={property}
            type="button"
            className="fs81-btn"
            aria-label={BOOL_LABELS[property].label}
            aria-pressed={style[property] === true}
            disabled={pending}
            onClick={() => on_style(property, toggleStyleValue(property, style[property] === true))}
          >
            {BOOL_LABELS[property].text}
          </button>
        ))}
      </span>

      <span className="fs81-group" role="group" aria-label="Alignment">
        {ALIGNMENT_VALUES.map((alignment) => (
          <button
            key={alignment}
            type="button"
            className="fs81-btn"
            aria-label={`Align ${alignment}`}
            aria-pressed={style.alignment === alignment}
            disabled={pending}
            onClick={() => on_style('alignment', alignment)}
          >
            {alignment === 'centre' ? 'Centre' : alignment === 'left' ? 'Left' : 'Right'}
          </button>
        ))}
      </span>

      <span className="fs81-group" role="group" aria-label="Colour">
        {palette.length === 0 ? (
          <span className="fs81-note">No page colours are stored yet.</span>
        ) : (
          palette.map((colour, index) => (
            <button
              key={`${colour}-${index}`}
              type="button"
              className="fs81-swatch"
              aria-label={`Colour ${colour}`}
              aria-pressed={(style.colour ?? '').toLowerCase() === colour.toLowerCase()}
              title={colour}
              disabled={pending}
              onClick={() => on_style('colour', colour)}
            >
              <span className="fs81-swatch-dot" aria-hidden="true" style={{ backgroundColor: colour }} />
            </button>
          ))
        )}
      </span>

      <form className="fs81-link" onSubmit={submitLink} noValidate>
        <label className="sr-only" htmlFor={linkId}>
          {LINK_INPUT_LABEL}
        </label>
        <input
          id={linkId}
          className="fs81-link-input"
          type="text"
          inputMode="url"
          autoComplete="off"
          placeholder="Link address"
          value={link}
          aria-label={LINK_INPUT_LABEL}
          disabled={pending}
          onChange={(event) => setLink(event.target.value)}
        />
        <button type="submit" className="fs81-btn" disabled={pending}>
          {SET_LINK_LABEL}
        </button>
      </form>
    </div>
  );
}
