import { z } from 'zod';
import { idSchema, timeSchema } from '../contract/common';

// The one description of the GET /api/session answer (F96 fix 1). Browser-safe:
// no Node imports, so the frame's parser and the server route can share it.

export const frameCompanySchema = z.object({
  company_id: idSchema,
  company_name: z.string().min(1).max(200),
  app_on: z.boolean(),
  paired_command_center_url: z.string().nullable().optional(),
  owner_label: z.string().nullable().optional(),
});

export const frameSessionAnswerSchema = z.object({
  ok: z.literal(true).optional(),
  session: z
    .object({
      company_id: idSchema,
      owner_id: idSchema,
      role: z.enum(['owner', 'member']),
      expires_at: timeSchema,
    })
    .optional(),
  company: frameCompanySchema.nullable(),
  prefs: z.record(z.string(), z.unknown()).optional(),
  setup_done: z.number().optional(),
  alerts_dot: z.boolean().optional(),
  frame: z.boolean().optional(),
});

export const sessionAnswerSchema = frameSessionAnswerSchema;

export type FrameCompanyRecord = z.infer<typeof frameCompanySchema>;
export type FrameSessionAnswer = z.infer<typeof frameSessionAnswerSchema>;
