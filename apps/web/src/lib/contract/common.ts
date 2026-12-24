import { z } from 'zod';

// Shared pieces of the app contract. Field names and value formats follow the
// engine's frozen contracts (ufa/core/contracts): opaque ids, UTC times to the
// second, one-line text, snake_case JSON fields.

export const ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
export const idSchema = z.string().regex(ID_PATTERN, 'must be an opaque id');

export const TIME_PATTERN =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ$/;
export const timeSchema = z.string().regex(TIME_PATTERN, 'must be UTC time YYYY-MM-DDTHH:MM:SSZ');

export const dateSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'must be YYYY-MM-DD');

// The engine counts whole characters, so these do too (the `u` flag): an emoji is one, not two.
export const lineSchema = z.string().regex(/^[^\r\n]{1,300}$/u, 'must be one plain line of 1 to 300 characters');
// The whole words of what is approved (the engine's approval_request plan).
export const planSchema = z.string().regex(/^[^\r\n]{1,2500}$/u, 'must be one plain line of 1 to 2500 characters');

export const textSchema = z.string().min(1).max(20000);

export const httpsUrlSchema = z.string().regex(/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/, 'must be an https address');

export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase SHA-256 hex digest');

export const colourSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a 6-digit hex colour');

export const actionNameSchema = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'must be a dotted action name');

// F64 to F122.
export const pieceIdSchema = z.string().regex(/^F(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-2])$/, 'must be a phase two piece id');

// An opaque reference into the media library (F14's media_id or the app's own
// stored-file reference). Never a file path and never a secret.
export const mediaRefSchema = idSchema;

export const revisionSchema = z.number().int().min(1);

// Phase one's stored working mode values (common.json working_mode).
export const workingModeSchema = z.enum(['do_it_for_me', 'drive_it_myself']);

// Phase one's door values (common.json door).
export const doorSchema = z.enum(['chat', 'app', 'claude-nine', 'schedule']);

// Block id that names the whole page for page-level commands (undo, redo, restore).
export const PAGE_BLOCK_ID = 'page';

export const objectKindSchema = z.enum([
  'campaign', 'offer', 'audience_plan', 'destination', 'page', 'code_block', 'form', 'field', 'tag', 'workflow',
  'ad_set', 'creative', 'picture', 'quiz', 'question', 'report', 'experiment', 'decision', 'approval', 'release',
  'binding', 'budget', 'funnel', 'contact_record', 'job',
]);

export const objectRefSchema = z.strictObject({
  kind: objectKindSchema,
  id: idSchema,
  revision: revisionSchema.optional(),
});

export const moneySchema = z.strictObject({
  amount_minor: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

export const periodSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('days'), days: z.union([z.literal(1), z.literal(7), z.literal(30)]) }),
  z.strictObject({ kind: z.literal('range'), start: dateSchema, end: dateSchema }),
]);

// Canonical JSON: sorted keys, no spaces, UTF-8, no NaN. Same rule as the
// engine's records.canonical (json.dumps sort_keys=True, separators=(",", ":")).
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}
