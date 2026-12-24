import { z } from 'zod';
import { idSchema, revisionSchema } from './common';

// The seven block kinds of a page revision, and our words for each (F81-A2).
export const BLOCK_KIND_LABELS = {
  section: 'Section',
  heading: 'Heading',
  text: 'Text',
  list_item: 'List item',
  picture: 'Picture',
  button: 'Button',
  form: 'Form',
} as const;

export const blockKindSchema = z.enum(['section', 'heading', 'text', 'list_item', 'picture', 'button', 'form']);

export const blockSchema = z
  .strictObject({
    block_id: idSchema,
    kind: blockKindSchema,
    parent_id: idSchema.nullable(),
    start: z.number().int().min(0),
    end: z.number().int().min(0),
  })
  .refine((block) => block.end >= block.start, { message: 'end offset is before the start offset' });

export type Block = z.infer<typeof blockSchema>;

export function checkBlockList(blocks: Block[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  let previousStart = -1;
  for (const block of blocks) {
    if (seen.has(block.block_id)) {
      ctx.addIssue({ code: 'custom', message: `block id ${block.block_id} appears twice` });
    }
    seen.add(block.block_id);
    if (block.start < previousStart) {
      ctx.addIssue({ code: 'custom', message: 'blocks must be ordered by start offset' });
    }
    previousStart = block.start;
  }
  for (const block of blocks) {
    if (block.parent_id !== null && !seen.has(block.parent_id)) {
      ctx.addIssue({ code: 'custom', message: `parent ${block.parent_id} is not a block of this map` });
    }
  }
}

// For one page revision: the ordered list of blocks with the character offsets
// (start inclusive, end exclusive) of each block in the stored HTML file.
export const blockMapSchema = z
  .strictObject({
    page: idSchema,
    revision: revisionSchema,
    blocks: z.array(blockSchema),
  })
  .superRefine((map, ctx) => checkBlockList(map.blocks, ctx));

export type BlockMap = z.infer<typeof blockMapSchema>;
