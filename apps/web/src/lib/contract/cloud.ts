import { z } from 'zod';
import {
  actionNameSchema,
  doorSchema,
  httpsUrlSchema,
  idSchema,
  lineSchema,
  moneySchema,
  objectRefSchema,
  planSchema,
  revisionSchema,
  sha256Schema,
  textSchema,
  timeSchema,
  workingModeSchema,
} from './common';
import { ORIGIN_TAG_PREFIX, originTagSchema } from './header';

// The cloud shapes (docs/CONTRACT.md section 6).

export const chatStateSchema = z.enum(['idle', 'working', 'waiting']);

export const chatSchema = z.strictObject({
  chat_id: idSchema,
  company_id: idSchema,
  title: lineSchema,
  state: chatStateSchema,
  last_activity_at: timeSchema,
  hidden: z.boolean(),
  campaign_run_ids: z.array(idSchema),
  created_at: timeSchema,
});

export const turnSchema = z
  .strictObject({
    turn_id: idSchema,
    company_id: idSchema,
    chat_id: idSchema,
    seq: z.number().int().min(1),
    role: z.enum(['owner', 'agent']),
    text: textSchema,
    page_ref: idSchema.nullable(),
    request_key: idSchema.nullable(),
    edited_from_id: idSchema.nullable(),
    origin_tag: originTagSchema,
    created_at: timeSchema,
  })
  .refine((turn) => turn.origin_tag === ORIGIN_TAG_PREFIX + turn.chat_id, {
    message: 'a turn carries its own chat origin tag studio:<chat id>',
  });

export const jobStateSchema = z
  .strictObject({
    job_id: idSchema,
    company_id: idSchema,
    kind: z.enum(['turn', 'light', 'heavy']),
    state: z.enum(['queued', 'running', 'waiting', 'done', 'failed', 'stopped']),
    waiting_on: z.enum(['owner', 'model', 'approval', 'sign-in']).nullable(),
    reason: lineSchema.nullable(),
    lease_expires_at: timeSchema.nullable(),
    heartbeat_at: timeSchema.nullable(),
    attempts: z.number().int().min(0),
    request_key: idSchema,
    chat_id: idSchema.nullable(),
    run_id: idSchema.nullable(),
    created_at: timeSchema,
    updated_at: timeSchema,
  })
  .refine((job) => (job.state === 'waiting') === (job.waiting_on !== null), {
    message: 'a waiting job names what it waits for; no other state does',
  });

export const modelConnectionReportSchema = z.strictObject({
  connection_id: idSchema,
  connection_name: lineSchema,
  kind: z.enum(['9router_style', 'provider_style']),
  healthy: z.boolean(),
  chosen: z.boolean(),
  last_passed_at: timeSchema.nullable(),
});

export const convertAndFlowReportSchema = z.strictObject({
  state: z.enum(['linked', 'not_linked', 'needs_attention']),
  last_worked_at: timeSchema.nullable(),
  note: lineSchema.nullable(),
});

export const browserReportSchema = z.strictObject({
  lane: z.literal('cloud_browser'),
});

export const connectionReportSchema = z.strictObject({
  checked_at: timeSchema,
  model_connections: z
    .array(modelConnectionReportSchema)
    .refine((connections) => connections.filter((c) => c.chosen).length <= 1, {
      message: 'at most one model connection is chosen',
    }),
  convert_and_flow: convertAndFlowReportSchema,
  browser: browserReportSchema,
});

export const approvalStatusSchema = z.enum([
  'pending',
  'approved',
  'changes_requested',
  'revoked',
  'superseded',
  'expired',
]);

export const approvalKindSchema = z.enum([
  'plan_build',
  'paid_asset_budget',
  'publish',
  'automation_write',
  'traffic_routing',
  'paid_launch',
  'report_delivery',
]);

export const approvalRequestSchema = z.strictObject({
  kind: approvalKindSchema,
  action: actionNameSchema,
  object: objectRefSchema,
  plan: planSchema,
  audience: lineSchema,
  amount: moneySchema.nullable(),
  expires_at: timeSchema,
  undo: lineSchema,
  // the owner's two answers for a follow-up; only a plan_build request carries them
  plan_answers: z
    .strictObject({ publish: z.literal('DRAFT'), reentry: z.enum(['ONCE', 'ALLOW-MULTIPLE']) })
    .optional(),
});

// The follow-up answers in the engine's own words, or null when the request has none.
export function followUpWords(request: z.infer<typeof approvalRequestSchema>): string | null {
  if (!request.plan_answers) return null;
  const times = request.plan_answers.reentry === 'ONCE' ? 'once only' : 'more than once';
  return `only drafted, not switched on; one person can go through it ${times}.`;
}

export const approvalVersionSchema = z.strictObject({
  version: z.enum(['A', 'B']),
  version_name: lineSchema,
  look: z.enum(['passed', 'round 2 of 3', 'blocked', 'not looked at']),
  look_lines: z.array(lineSchema),
  narrow_picture_ref: idSchema.nullable(), // the phone-width look picture
  wide_picture_ref: idSchema.nullable(), // the desktop-width look picture
  measured_checks: z.array(
    z.strictObject({
      check_name: lineSchema,
      passed: z.boolean(),
      detail: lineSchema.nullable(),
    }),
  ),
});

export const publishDetailSchema = z.strictObject({
  pages: z.array(
    z.strictObject({
      page_id: idSchema,
      page_name: lineSchema,
      address: httpsUrlSchema.nullable(), // the page's live address; null while it is not known yet
      split: lineSchema.nullable(),
      versions: z.array(approvalVersionSchema).min(1).max(2),
    }),
  ),
});

export const approvalSchema = z
  .strictObject({
    approval_id: idSchema,
    company_id: idSchema,
    location_id: idSchema,
    run_id: idSchema,
    request: approvalRequestSchema,
    status: approvalStatusSchema,
    decided_by: z.strictObject({ kind: z.literal('owner'), id: idSchema }).nullable(),
    decided_at: timeSchema.nullable(),
    decided_in: z.enum(['chat', 'command_center', 'terminal', 'app']).nullable(),
    publish_detail: publishDetailSchema.nullable(),
  })
  .superRefine((approval, ctx) => {
    const decided = approval.status === 'approved' || approval.status === 'changes_requested';
    if (decided && (!approval.decided_by || !approval.decided_at || !approval.decided_in)) {
      ctx.addIssue({ code: 'custom', message: 'a decided approval names the owner, the time and the place' });
    }
    if (approval.status === 'pending' && (approval.decided_by || approval.decided_at || approval.decided_in)) {
      ctx.addIssue({ code: 'custom', message: 'a pending approval carries no decision' });
    }
    if (approval.request.kind === 'publish' && approval.publish_detail === null) {
      ctx.addIssue({ code: 'custom', message: 'a publish approval shows exactly what goes live and where' });
    }
    if (approval.request.kind !== 'publish' && approval.publish_detail !== null) {
      ctx.addIssue({ code: 'custom', message: 'only a publish approval carries publish_detail' });
    }
    if (approval.request.kind !== 'plan_build' && approval.request.plan_answers) {
      ctx.addIssue({ code: 'custom', message: 'only a plan_build approval carries plan_answers' });
    }
  });

export const moveFileSchema = z
  .strictObject({
    version: z.literal(1),
    from: z.enum(['box', 'app']),
    to: z.enum(['box', 'app']),
    company_id: idSchema,
    exported_at: timeSchema,
    campaigns: z.array(z.record(idSchema, z.unknown())),
    digest: sha256Schema,
  })
  .refine((file) => file.from !== file.to, { message: 'from and to name the two different sides' });

export type MoveFile = z.infer<typeof moveFileSchema>;

const callBase = {
  version: z.literal(1),
  request_key: idSchema,
  door: doorSchema,
};

export const INTERFACE_CALLS = [
  'start_chat',
  'read_chat',
  'answer_question',
  'owner_link',
  'read_events',
  'transfer_campaign',
] as const;

export const interfaceCallSchema = z
  .discriminatedUnion('call', [
    z.strictObject({
      ...callBase,
      call: z.literal('start_chat'),
      chat_id: idSchema.nullable(), // null starts a new chat
      words: textSchema,
      page_ref: idSchema.nullable(),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('read_chat'),
      chat_id: idSchema,
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('answer_question'),
      chat_id: idSchema,
      question_id: idSchema,
      answer: textSchema,
      choice_index: z.number().int().min(0).nullable(),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('owner_link'),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('read_events'),
      after: idSchema.nullable(),
      run_id: idSchema.nullable(),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('transfer_campaign'),
      direction: z.enum(['import', 'export']),
      run_id: idSchema,
      move_file: moveFileSchema.nullable(),
    }),
  ])
  .superRefine((call, ctx) => {
    if (call.call === 'transfer_campaign') {
      if (call.direction === 'import' && call.move_file === null) {
        ctx.addIssue({ code: 'custom', message: 'an import carries a move file' });
      }
      if (call.direction === 'export' && call.move_file !== null) {
        ctx.addIssue({ code: 'custom', message: 'an export asks for a move file' });
      }
    }
  });

export const passSchema = z
  .strictObject({
    company_id: idSchema,
    owner_id: idSchema,
    pass_id: idSchema,
    issued_at: timeSchema,
    expires_at: timeSchema,
    audience: httpsUrlSchema, // the app's address only
    box_id: idSchema, // the paired box whose public key checks the signature
    signature: z.string().regex(/^[A-Za-z0-9_-]{8,512}$/, 'a detached signature value'),
  })
  .refine((pass) => Date.parse(pass.expires_at) - Date.parse(pass.issued_at) === 60000, {
    message: 'a pass is good for 60 seconds',
  });

// The list of tools the Connections screens show (F86 and F112).
export const CONNECTION_TOOLS = [
  {
    tool_id: 'tool_convert_and_flow',
    tool_name: 'Convert & Flow',
    kind: 'convert_and_flow',
    shown_on: ['brain_connections', 'connections_window'],
    state_source: 'capability_report',
    links_through: 'connections_window',
    description: 'The client\'s own Convert & Flow location, where every visitor page lives.',
  },
  {
    tool_id: 'tool_ad_accounts',
    tool_name: 'Ad accounts',
    kind: 'ad_accounts',
    shown_on: ['brain_connections'],
    state_source: 'integrations_list',
    links_through: 'ready_sentence',
    description: 'The ad accounts this company runs ads in, read by the engine.',
  },
  {
    tool_id: 'tool_google_tag_manager',
    tool_name: 'Google Tag Manager',
    kind: 'google_tag_manager',
    shown_on: ['brain_connections'],
    state_source: 'capability_report',
    links_through: 'ready_sentence',
    description: 'The container that carries this company\'s tracking tags.',
  },
  {
    tool_id: 'tool_media_tools',
    tool_name: 'Media tools',
    kind: 'media_tools',
    shown_on: ['brain_connections'],
    state_source: 'capability_report',
    links_through: 'ready_sentence',
    description: 'The picture and media tools the engine can use for this company.',
  },
  {
    tool_id: 'tool_calendar_links',
    tool_name: 'Calendar links',
    kind: 'calendar_links',
    shown_on: ['brain_connections'],
    state_source: 'integrations_list',
    links_through: 'ready_sentence',
    description: 'The booking addresses the engine knows for this company.',
  },
  {
    tool_id: 'tool_payment_links',
    tool_name: 'Payment links',
    kind: 'payment_links',
    shown_on: ['brain_connections'],
    state_source: 'integrations_list',
    links_through: 'ready_sentence',
    description: 'The checkout and payment addresses the engine knows for this company.',
  },
  {
    tool_id: 'tool_figma',
    tool_name: 'Figma',
    kind: 'figma',
    shown_on: ['brain_connections'],
    state_source: 'design_link_state',
    links_through: 'ready_sentence',
    description: 'Design import: brings one frame\'s picture, words, colours and pictures into the engine.',
  },
  {
    tool_id: 'tool_model',
    tool_name: 'Your model',
    kind: 'model',
    shown_on: ['connections_window'],
    state_source: 'connection_report',
    links_through: 'connections_window',
    description: 'The company\'s chosen model connection; a key is pasted only in the Connections window.',
  },
  {
    tool_id: 'tool_browser',
    tool_name: 'Browser',
    kind: 'browser',
    shown_on: ['connections_window'],
    state_source: 'fixed_lane',
    links_through: 'connections_window',
    description: 'The hidden browser that builds pages in the cloud; always the cloud browser lane.',
  },
] as const;

export const toolKindSchema = z.enum([
  'convert_and_flow',
  'ad_accounts',
  'google_tag_manager',
  'media_tools',
  'calendar_links',
  'payment_links',
  'figma',
  'model',
  'browser',
]);

export const connectionToolSchema = z.strictObject({
  tool_id: idSchema,
  tool_name: lineSchema,
  kind: toolKindSchema,
  shown_on: z.array(z.enum(['brain_connections', 'connections_window'])).min(1),
  state_source: z.enum(['capability_report', 'integrations_list', 'design_link_state', 'connection_report', 'fixed_lane']),
  links_through: z.enum(['connections_window', 'ready_sentence']),
  description: lineSchema,
});

export const connectionToolsSchema = z.array(connectionToolSchema);
