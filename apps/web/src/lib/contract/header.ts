import { z } from 'zod';
import { idSchema, workingModeSchema } from './common';

// Origin tag: the text the app puts on a turn and the engine copies onto every
// step and card event of that work (as the event's origin.ref, door "app").
export const ORIGIN_TAG_PREFIX = 'studio:';

export const originTagSchema = z
  .string()
  .regex(/^studio:[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/, 'must be studio:<chat id>');

export function originTagForChat(chatId: string): string {
  const id = idSchema.parse(chatId);
  return originTagSchema.parse(ORIGIN_TAG_PREFIX + id);
}

export const NO_CAMPAIGN_WORDS = 'no campaign yet';
export const SKILL_86_WORDS = 'Use Skill 86 for this campaign.';

// The header line: one fixed first line the app puts in front of every turn
// handed to the agent and never shows the owner. F75 adds it; F92 teaches the
// agent to read it. It is never stored as part of the owner's words.
export const headerLineSchema = z.strictObject({
  origin_tag: originTagSchema,
  campaign_run_id: idSchema.nullable(), // null renders as the words "no campaign yet"
  working_mode: workingModeSchema,
  fixed_words: z.literal(SKILL_86_WORDS),
});

export type HeaderLine = z.infer<typeof headerLineSchema>;

// The one-line form:
//   origin=<origin tag> | campaign=<run id or no campaign yet> | mode=<working mode> | Use Skill 86 for this campaign.
export function renderHeaderLine(header: HeaderLine): string {
  const checked = headerLineSchema.parse(header);
  const campaign = checked.campaign_run_id ?? NO_CAMPAIGN_WORDS;
  const text = `origin=${checked.origin_tag} | campaign=${campaign} | mode=${checked.working_mode} | ${checked.fixed_words}`;
  if (/[\r\n]/.test(text)) {
    throw new Error('a header line never contains a line break');
  }
  return text;
}

export function parseHeaderLine(line: string): HeaderLine {
  const parts = line.split(' | ');
  if (parts.length !== 4 || parts[3] !== SKILL_86_WORDS) {
    throw new Error('not a header line');
  }
  if (!parts[0].startsWith('origin=') || !parts[1].startsWith('campaign=') || !parts[2].startsWith('mode=')) {
    throw new Error('not a header line');
  }
  const campaignText = parts[1].slice('campaign='.length);
  const header = headerLineSchema.parse({
    origin_tag: parts[0].slice('origin='.length),
    campaign_run_id: campaignText === NO_CAMPAIGN_WORDS ? null : campaignText,
    working_mode: parts[2].slice('mode='.length),
    fixed_words: parts[3],
  });
  if (renderHeaderLine(header) !== line) {
    throw new Error('header line is not in the one fixed form');
  }
  return header;
}
