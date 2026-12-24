import { z } from 'zod';
import { blockMapSchema } from './blocks';
import {
  colourSchema,
  httpsUrlSchema,
  idSchema,
  lineSchema,
  mediaRefSchema,
  revisionSchema,
  timeSchema,
} from './common';
import { tileDataSchema, tileRequestSchema } from './tiles';

// The new card kinds (docs/CONTRACT.md section 4). The engine's own event and
// card shapes come with the pinned pack (F95) and are not repeated here. These
// are the payloads a card event carries for each new kind. An unknown kind is
// still shown as plain text.

export const pictureCardSchema = z.strictObject({
  media_ref: mediaRefSchema,
  caption: z.string().max(300),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  bytes: z.number().int().positive(),
});

export const stoppedCardSchema = z.strictObject({
  stopped: z.array(lineSchema),
  finished: z.array(lineSchema),
  could_not_stop: z.array(lineSchema),
});

export const historyEntrySchema = z.strictObject({
  revision: revisionSchema,
  at: timeSchema,
  by: z.enum(['owner_app', 'owner_chat', 'agent']),
  description: lineSchema,
});

export const historyListSchema = z
  .strictObject({
    page: idSchema,
    entries: z.array(historyEntrySchema),
  })
  .refine(
    (list) => list.entries.every((entry, index) => index === 0 || list.entries[index - 1].revision > entry.revision),
    { message: 'history entries are newest first' },
  );

export const versionEntrySchema = z.strictObject({
  version_id: idSchema,
  version_name: lineSchema,
  tag: z.enum(['original', 'test', 'waiting_for_yes']),
  revision: revisionSchema,
  live: z.boolean(),
});

export const versionsListSchema = z.strictObject({
  page: idSchema,
  versions: z.array(versionEntrySchema),
});

export const mapBoxSchema = z.strictObject({
  box_id: idSchema,
  box_number: z.number().int().min(1),
  box_name: lineSchema,
  picture_ref: mediaRefSchema.nullable(), // null: no stored picture; the box is still listed
  state: lineSchema,
});

export const mapConnectionSchema = z.strictObject({
  from_box_id: idSchema,
  to_box_id: idSchema,
  label: lineSchema, // "Always" or the answer that leads there
});

export const mapSchema = z
  .strictObject({
    target: z.strictObject({
      target_kind: z.enum(['quiz', 'page_set', 'campaign']),
      target_id: idSchema,
    }),
    boxes: z.array(mapBoxSchema),
    connections: z.array(mapConnectionSchema),
  })
  .superRefine((map, ctx) => {
    const ids = new Set(map.boxes.map((box) => box.box_id));
    if (ids.size !== map.boxes.length) {
      ctx.addIssue({ code: 'custom', message: 'box ids are unique' });
    }
    for (const connection of map.connections) {
      if (!ids.has(connection.from_box_id) || !ids.has(connection.to_box_id)) {
        ctx.addIssue({ code: 'custom', message: 'every connection joins two boxes of this map' });
      }
    }
  });

export const linksSchema = z.strictObject({
  lines: z.array(
    z.strictObject({
      ad_set_id: idSchema,
      audience_tag: lineSchema,
      link: httpsUrlSchema,
    }),
  ),
});

export const quizFrameSchema = z.strictObject({
  frame_page: idSchema,
  frame_name: lineSchema,
  preview_picture_ref: mediaRefSchema.nullable(),
  block_map: blockMapSchema,
});

export const quizStepSchema = z.strictObject({
  step_id: idSchema,
  step_number: z.number().int().min(1),
  step_name: lineSchema,
  preview_page: idSchema,
  preview_picture_ref: mediaRefSchema.nullable(),
  block_map: blockMapSchema,
});

export const quizStepsSchema = z
  .strictObject({
    quiz_id: idSchema,
    revision: revisionSchema,
    frame: quizFrameSchema,
    steps: z.array(quizStepSchema).min(1),
  })
  .superRefine((quiz, ctx) => {
    const ids = new Set(quiz.steps.map((step) => step.step_id));
    if (ids.size !== quiz.steps.length) {
      ctx.addIssue({ code: 'custom', message: 'step ids are unique' });
    }
    quiz.steps.forEach((step, index) => {
      if (step.step_number !== index + 1) {
        ctx.addIssue({ code: 'custom', message: 'steps are numbered 1 to n in order' });
      }
    });
  });

export const NOT_BROUGHT_ITEMS = [
  'working_layout',
  'font_files',
  'components',
  'prototype_links',
  'effects',
  'hidden_layers',
] as const;

export const designTextLayerSchema = z.strictObject({
  text: z.string().min(1).max(2000),
  font_size: z.number().positive(),
  font_weight: z.number().int().min(100).max(900),
});

export const designSchema = z.strictObject({
  campaign_run_id: idSchema,
  picture_ref: mediaRefSchema,
  width: z.number().positive(),
  height: z.number().positive(),
  text_layers: z.array(designTextLayerSchema), // reading order
  colours: z.array(colourSchema), // fill colours, most used first
  font_families: z.array(lineSchema), // names only
  picture_refs: z.array(mediaRefSchema),
  file_key: idSchema,
  frame_id: idSchema,
  file_version: idSchema,
  not_brought: z.array(z.enum(NOT_BROUGHT_ITEMS)),
});

export const APP_CARD_KINDS = [
  'picture',
  'stopped',
  'block_map',
  'history_list',
  'versions_list',
  'map',
  'links',
  'tile_data',
  'tile_request',
  'quiz_steps',
  'design',
] as const;

export const appCardKindSchema = z.enum(APP_CARD_KINDS);

// Card kind -> payload shape name in the shape registry.
export const APP_CARD_KIND_SHAPES = {
  picture: 'picture-card',
  stopped: 'stopped-card',
  block_map: 'block-map',
  history_list: 'history-list',
  versions_list: 'versions-list',
  map: 'map',
  links: 'links',
  tile_data: 'tile-data',
  tile_request: 'tile-request',
  quiz_steps: 'quiz-steps',
  design: 'design',
} as const;

export const APP_CARD_PAYLOAD_SCHEMAS = {
  picture: pictureCardSchema,
  stopped: stoppedCardSchema,
  block_map: blockMapSchema,
  history_list: historyListSchema,
  versions_list: versionsListSchema,
  map: mapSchema,
  links: linksSchema,
  tile_data: tileDataSchema,
  tile_request: tileRequestSchema,
  quiz_steps: quizStepsSchema,
  design: designSchema,
} as const;

export function isAppCardKind(kind: string): kind is (typeof APP_CARD_KINDS)[number] {
  return (APP_CARD_KINDS as readonly string[]).includes(kind);
}
