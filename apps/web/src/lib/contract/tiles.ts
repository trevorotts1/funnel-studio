import { z } from 'zod';
import { idSchema, lineSchema, periodSchema, timeSchema } from './common';

// F71's fixed catalogue and the three shapes around it: the query the engine
// answers, the checked request a tile is made from, and the data card.

export const measureSchema = z.enum([
  'visitors',
  'sign_ups',
  'sign_up_rate',
  'bookings',
  'attendance',
  'sales',
  'cost_per_result',
]);

export const groupingSchema = z.enum(['funnel', 'audience', 'page_version', 'source', 'ad_network', 'ad', 'day']);

export const tileFiltersSchema = z.strictObject({
  campaign_id: idSchema.nullable(),
  source: lineSchema.nullable(),
  ad_network: lineSchema.nullable(),
});

export const tileQuerySchema = z.strictObject({
  measure: measureSchema,
  grouping: groupingSchema,
  period: periodSchema,
  filters: tileFiltersSchema,
});

export const tileRequestSchema = z.strictObject({
  title: lineSchema,
  measure: measureSchema,
  grouping: groupingSchema,
  period: periodSchema,
  filters: tileFiltersSchema,
});

// A value is a number or the literal "not counted"; never a zero that stands
// in for a count the engine could not take.
export const tileValueSchema = z.union([z.number(), z.literal('not counted')]);

export const tileRowSchema = z.strictObject({
  row_key: idSchema,
  row_label: lineSchema,
  value: tileValueSchema,
  comparison: tileValueSchema.nullable(),
});

export const tileDataSchema = z.strictObject({
  request: tileQuerySchema,
  comparison_period: periodSchema.nullable(),
  rows: z.array(tileRowSchema),
  source: lineSchema,
  last_reconciled_at: timeSchema.nullable(),
  partial: z.boolean(),
  no_data_reason: lineSchema.nullable(),
});

export type TileRequest = z.infer<typeof tileRequestSchema>;
export type TileData = z.infer<typeof tileDataSchema>;
