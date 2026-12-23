import { z } from 'zod';
import {
  PAGE_BLOCK_ID,
  colourSchema,
  httpsUrlSchema,
  idSchema,
  revisionSchema,
} from './common';
import { tileQuerySchema, tileRequestSchema } from './tiles';

// The app command names and their inputs (docs/CONTRACT.md section 2).
// Every input that changes a page carries the page, the revision it was made
// against, and a block id. Undo, redo and restore name the whole page with
// block_id "page".

const pageBlockFields = {
  page: idSchema,
  revision: revisionSchema,
  block_id: idSchema,
};

const pageLevelFields = {
  page: idSchema,
  revision: revisionSchema,
  block_id: z.literal(PAGE_BLOCK_ID),
};

export const STYLE_PROPERTIES = [
  { property: 'corner', allowed: 'integer 0 to 48 (picture corner radius in pixels)' },
  { property: 'fit', allowed: '"fill the box" or "fit inside it"' },
  { property: 'opacity', allowed: 'integer 10 to 100' },
  { property: 'visible', allowed: 'true or false' },
  { property: 'text_size', allowed: 'xs, sm, md, lg, xl or 2xl (a step on the page\'s own scale)' },
  { property: 'bold', allowed: 'true or false' },
  { property: 'italic', allowed: 'true or false' },
  { property: 'underline', allowed: 'true or false' },
  { property: 'strike_through', allowed: 'true or false' },
  { property: 'alignment', allowed: 'left, centre or right' },
  { property: 'colour', allowed: 'a 6-digit hex colour from the page\'s palette or the brand\'s stored colours' },
  { property: 'link', allowed: 'a page of this campaign, a stored booking or checkout address, or an address that passes the engine\'s link check' },
] as const;

export const stylePropertySchema = z.enum([
  'corner', 'fit', 'opacity', 'visible', 'text_size', 'bold', 'italic', 'underline', 'strike_through',
  'alignment', 'colour', 'link',
]);

const styleCorner = z.strictObject({ ...pageBlockFields, property: z.literal('corner'), value: z.number().int().min(0).max(48) });
const styleFit = z.strictObject({
  ...pageBlockFields,
  property: z.literal('fit'),
  value: z.enum(['fill the box', 'fit inside it']),
});
const styleOpacity = z.strictObject({ ...pageBlockFields, property: z.literal('opacity'), value: z.number().int().min(10).max(100) });
const styleVisible = z.strictObject({ ...pageBlockFields, property: z.literal('visible'), value: z.boolean() });
const styleTextSize = z.strictObject({
  ...pageBlockFields,
  property: z.literal('text_size'),
  value: z.enum(['xs', 'sm', 'md', 'lg', 'xl', '2xl']),
});
const styleBold = z.strictObject({ ...pageBlockFields, property: z.literal('bold'), value: z.boolean() });
const styleItalic = z.strictObject({ ...pageBlockFields, property: z.literal('italic'), value: z.boolean() });
const styleUnderline = z.strictObject({ ...pageBlockFields, property: z.literal('underline'), value: z.boolean() });
const styleStrikeThrough = z.strictObject({ ...pageBlockFields, property: z.literal('strike_through'), value: z.boolean() });
const styleAlignment = z.strictObject({
  ...pageBlockFields,
  property: z.literal('alignment'),
  value: z.enum(['left', 'centre', 'right']),
});
const styleColour = z.strictObject({ ...pageBlockFields, property: z.literal('colour'), value: colourSchema });
const styleLink = z.strictObject({
  ...pageBlockFields,
  property: z.literal('link'),
  value: z.string().min(1).max(2048).regex(/^[^\s\r\n]+$/, 'a link target has no spaces or line breaks'),
});

export const styleChangeSchema = z.discriminatedUnion('property', [
  styleCorner, styleFit, styleOpacity, styleVisible, styleTextSize, styleBold, styleItalic, styleUnderline,
  styleStrikeThrough, styleAlignment, styleColour, styleLink,
]);

export const mapTargetSchema = z.strictObject({
  target_kind: z.enum(['quiz', 'page_set', 'campaign']),
  target_id: idSchema,
});

export type AppCommandSpec = {
  name: string;
  label: string;
  piece: string;
  changes_page: boolean;
  reads_only: boolean;
  needs_model: false;
  input: z.ZodTypeAny;
};

export const APP_COMMANDS: AppCommandSpec[] = [
  // F66 — stop one run after its current step.
  { name: 'campaign.stop', label: 'stop', piece: 'F66', changes_page: false, reads_only: false, needs_model: false,
    input: z.strictObject({ run_id: idSchema }) },

  // F67 — section commands and the block map.
  { name: 'page.block_map', label: 'block map', piece: 'F67', changes_page: false, reads_only: true, needs_model: false,
    input: z.strictObject({ page: idSchema, revision: revisionSchema }) },
  { name: 'page.move_section_up', label: 'move section up', piece: 'F67', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'page.move_section_down', label: 'move section down', piece: 'F67', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'page.copy_section', label: 'copy section', piece: 'F67', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'page.hide_section', label: 'hide section', piece: 'F67', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'page.show_section', label: 'show section', piece: 'F67', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'page.delete_section', label: 'delete section', piece: 'F67', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },

  // F68 — style commands.
  { name: 'page.set_style', label: 'set style', piece: 'F68', changes_page: true, reads_only: false, needs_model: false,
    input: styleChangeSchema },
  { name: 'page.swap_picture', label: 'swap picture', piece: 'F68', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields, media_ref: idSchema }) },

  // F69 — history commands.
  { name: 'page.history', label: 'history list', piece: 'F69', changes_page: false, reads_only: true, needs_model: false,
    input: z.strictObject({ page: idSchema }) },
  { name: 'page.versions', label: 'versions list', piece: 'F69', changes_page: false, reads_only: true, needs_model: false,
    input: z.strictObject({ page: idSchema }) },
  { name: 'page.undo_revision', label: 'undo', piece: 'F69', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageLevelFields }) },
  { name: 'page.redo_revision', label: 'redo', piece: 'F69', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageLevelFields }) },
  { name: 'page.restore_revision', label: 'restore', piece: 'F69', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageLevelFields, target_revision: revisionSchema }) },

  // F70 — map data.
  { name: 'map.read', label: 'map', piece: 'F70', changes_page: false, reads_only: true, needs_model: false,
    input: z.strictObject({ target: mapTargetSchema }) },

  // F71 — dashboard numbers.
  { name: 'tile.data', label: 'tile data', piece: 'F71', changes_page: false, reads_only: true, needs_model: false,
    input: tileQuerySchema },
  { name: 'tile.request', label: 'tile request', piece: 'F71', changes_page: false, reads_only: true, needs_model: false,
    input: tileRequestSchema },

  // F72 — quiz step commands.
  { name: 'quiz.step_pages', label: 'quiz steps', piece: 'F72', changes_page: false, reads_only: true, needs_model: false,
    input: z.strictObject({ page: idSchema, revision: revisionSchema }) },
  { name: 'quiz.change_text', label: 'change quiz words', piece: 'F72', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({
      ...pageBlockFields,
      offset: z.number().int().min(0),
      old_words: z.string().min(1).max(5000),
      new_words: z.string().max(5000),
    }) },
  { name: 'quiz.add_step', label: 'add quiz step', piece: 'F72', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'quiz.remove_step', label: 'remove quiz step', piece: 'F72', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'quiz.move_step_up', label: 'move quiz step up', piece: 'F72', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },
  { name: 'quiz.move_step_down', label: 'move quiz step down', piece: 'F72', changes_page: true, reads_only: false, needs_model: false,
    input: z.strictObject({ ...pageBlockFields }) },

  // F106 — design import.
  { name: 'design.import', label: 'import design', piece: 'F106', changes_page: false, reads_only: false, needs_model: false,
    input: z.strictObject({ link: httpsUrlSchema }) },
  { name: 'design.link_state', label: 'design link state', piece: 'F106', changes_page: false, reads_only: true, needs_model: false,
    input: z.strictObject({}) },
];

export const APP_COMMAND_NAMES = APP_COMMANDS.map((spec) => spec.name) as [string, ...string[]];

const commandVariants = APP_COMMANDS.map((spec) =>
  z.strictObject({ name: z.literal(spec.name), input: spec.input }),
);

export const appCommandSchema = z.discriminatedUnion(
  'name',
  commandVariants as [(typeof commandVariants)[number], ...(typeof commandVariants)[number][]],
);

export type AppCommand = z.infer<typeof appCommandSchema>;
