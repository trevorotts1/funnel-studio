// POST /api/command: one app command for the signed-in company.
//
// The body is { command }, either { name, input } or the { action, inputs }
// the editor sends. The company comes from the session only. The campaign's
// account and revision come from the engine's own records, because the engine
// refuses a command whose account or revision is not the stored one.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { jsonResponse, requireSession } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import {
  APP_COMMANDS,
  appCommandSchema,
  approvalRequestSchema,
  idSchema,
  originTagSchema,
  workingModeSchema,
} from '../../../lib/contract';
import { wordChangeInputsSchema } from '../../../lib/edit';
import { callEngine, EngineRefusal } from '../../../lib/engine';
import { readEngineRecords, type EngineRecord } from '../../../lib/engine-records';
import { validateSession, type StoreSession } from '../../../lib/store';

type Target = { kind: string; id: string };
type Checked = { action: string; inputs: Record<string, any>; run_id?: string; origin?: { door: 'app'; ref: string } };

// Phase one's own commands the screens send (docs/CONTRACT.md section 2).
// Every other phase one action is refused here.
const PHASE_ONE_INPUTS: Record<string, z.ZodTypeAny> = {
  'page.change_text': wordChangeInputsSchema,
  'campaign.set_mode': z.strictObject({ working_mode: workingModeSchema }),
  'approval.ask': z.strictObject({
    request: approvalRequestSchema.refine(
      (request) => request.kind === 'publish' && (request.object.kind === 'page' || request.object.kind === 'quiz'),
      'only a page or a quiz can be asked for here',
    ),
  }),
};

// These span the company, so they need no campaign.
const COMPANY_WIDE = new Set(['tile.data', 'tile.request', 'design.link_state']);

const originSchema = z.union([
  originTagSchema.transform((ref) => ({ door: 'app' as const, ref })),
  z.strictObject({ door: z.literal('app'), ref: originTagSchema }),
]);

const extras = { run_id: idSchema.optional(), origin: originSchema.optional() };
const bodySchema = z.strictObject({
  command: z.union([
    z.strictObject({ name: z.string(), input: z.unknown(), ...extras }),
    // target and expected_revision are accepted from the editor and worked out again below.
    z.strictObject({
      action: z.string(),
      inputs: z.unknown(),
      target: z.unknown().optional(),
      expected_revision: z.unknown().optional(),
      ...extras,
    }),
  ]),
});

function refuse(refusal: string, message: string, status: number): Response {
  return jsonResponse({ ok: false, refusal, message }, status);
}

export function readCommand(body: unknown): Checked | null {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return null;
  const sent = parsed.data.command;
  const action = 'name' in sent ? sent.name : sent.action;
  const inputs = 'name' in sent ? sent.input : sent.inputs;
  const checked = Object.hasOwn(PHASE_ONE_INPUTS, action)
    ? PHASE_ONE_INPUTS[action].safeParse(inputs)
    : appCommandSchema.safeParse({ name: action, input: inputs });
  if (!checked.success) return null;
  return { action, inputs: inputs as Record<string, unknown>, run_id: sent.run_id, origin: sent.origin };
}

// The record the command names, or null when it names none but its campaign.
function namedTarget({ action, inputs, run_id }: Checked): Target | null {
  if (action === 'approval.ask') return { kind: inputs.request.object.kind, id: inputs.request.object.id };
  if (action === 'page.change_text') {
    return run_id ? { kind: 'page', id: `${run_id}:${inputs.page_key}:${inputs.version}` } : null;
  }
  if (action === 'campaign.stop') return { kind: 'campaign', id: inputs.run_id };
  if (action === 'map.read') {
    const { target_kind, target_id } = inputs.target;
    return { kind: target_kind === 'page_set' ? 'funnel' : target_kind, id: target_id };
  }
  if (typeof inputs.page === 'string') return { kind: action.startsWith('quiz.') ? 'quiz' : 'page', id: inputs.page };
  return null;
}

// Page and quiz ids start with their campaign's run id; the longest match wins.
function campaignOf(campaigns: EngineRecord[], runId: string | undefined, target: Target | null): EngineRecord | null {
  if (runId) return campaigns.find((campaign) => campaign.run_id === runId) ?? null;
  if (!target) return null;
  return (
    campaigns
      .filter(({ run_id }) => target.id === run_id || target.id.startsWith(`${run_id}:`))
      .sort((a, b) => String(b.run_id).length - String(a.run_id).length)[0] ?? null
  );
}

export async function engineCommand(
  session: StoreSession,
  command: Checked,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<Record<string, unknown> | null> {
  const { action, inputs } = command;
  const named = namedTarget(command);
  const common = {
    schema_version: '1.0',
    client_id: session.companyId,
    command_id: `cmd_${randomUUID()}`,
    request_key: `cmd_${randomUUID()}`,
    source_channel: 'command_line',
    principal: { kind: 'owner', id: session.userId },
    action,
    inputs,
    approval_refs: [],
    origin: command.origin ?? { door: 'app' },
  };
  if (COMPANY_WIDE.has(action) && !command.run_id) {
    const id = session.companyId;
    return {
      ...common,
      workspace_id: id,
      location_id: id,
      run_id: id,
      binding_id: id,
      target: { kind: 'campaign', id },
      expected_revision: 0,
    };
  }

  const seen: unknown = inputs.revision ?? inputs.request?.object.revision;
  const needsPage = named?.kind === 'page' && seen === undefined;
  const [campaigns, bindings, pages] = await Promise.all([
    readEngineRecords(session, ['campaign'], options),
    readEngineRecords(session, ['binding'], options),
    needsPage ? readEngineRecords(session, ['page_revision'], options) : [],
  ]);
  const campaign = campaignOf(campaigns, command.run_id, named);
  if (!campaign) return null;
  const target = named ?? { kind: 'campaign', id: campaign.run_id as string };
  const accounts = bindings.filter((binding) => binding.location_id === campaign.location_id);
  return {
    ...common,
    workspace_id: campaign.workspace_id,
    location_id: campaign.location_id,
    run_id: campaign.run_id,
    binding_id: accounts.length === 1 ? accounts[0].binding_id : 'not-found', // the engine's own word for it
    target,
    expected_revision:
      target.kind === 'campaign'
        ? campaign.revision
        : (seen ?? pages.find((page) => page.record_id === target.id)?.revision ?? 0),
  };
}

export function makeCommandHandler(getVerifier: () => SessionVerifier | null) {
  return async function POST(request: Request): Promise<Response> {
    const frame = request.headers.get('x-fs-frame') === '1';
    if (!readSessionHeader(request) && (frame || !readSessionCookieToken(request))) {
      return refuse('no_session', 'A session is needed.', 401);
    }
    const verifier = getVerifier();
    if (!verifier) return refuse('command_unavailable', 'Commands are not available right now.', 503);
    const verified = await requireSession(request, verifier, { allowCookie: !frame });
    if (!verified.ok) return verified.response;

    let session: StoreSession;
    try {
      session = validateSession({
        userId: verified.claims.owner_id,
        companyId: verified.claims.company_id,
        role: verified.claims.role,
      });
    } catch {
      return refuse('invalid_session', 'The session is not valid.', 401);
    }

    // The body shape is strict, so one that names a company is refused here.
    const command = readCommand(await request.json().catch(() => null));
    if (!command) return refuse('bad_request', 'That is not a command this app can run.', 400);
    const readsOnly = APP_COMMANDS.some((spec) => spec.name === command.action && spec.reads_only);
    if (session.role === 'support' && !readsOnly) {
      return refuse('support_read_only', 'A support session can only read.', 403);
    }

    try {
      const engine = await engineCommand(session, command);
      if (!engine) return refuse('not_found', 'There is no such campaign.', 404);
      return jsonResponse(await callEngine('command', { company_id: session.companyId, command: engine }));
    } catch (error) {
      if (error instanceof EngineRefusal) return refuse('engine_unavailable', error.message, error.status);
      return refuse('engine_unavailable', 'The engine could not do that right now.', 502);
    }
  };
}
