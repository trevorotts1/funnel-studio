// The write gate's own question, answered by the app. Server only.
//
// Skill 44's gate fetches the owner's yes itself, before every write, from
// <address>/api/launch-approvals/<id> with a bearer. In the cloud that address
// is this app, and the bearer is a pass of the one running job: it reads the
// approvals of that job's company and campaign, only while the job runs. The
// gate compares every field itself; nothing here says whether a write may go.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ENGINE_SCHEMA } from './engine-store';
import type { JobRow } from './jobs';

export const JOB_APPROVALS_ROLE = 'job_approvals';

type Row = Record<string, any>;

// A short-lived HS256 pass for one job. `role` says what it opens, so a pass for
// the company files never opens an approval, and the other way round.
export function signJobPass(secret: string, claims: { role: string } & Row, now: Date, seconds: number): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const at = Math.floor(now.getTime() / 1000);
  const signed = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ ...claims, iat: at, exp: at + Math.ceil(seconds) })}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}

export function approvalsPass(secret: string, job: JobRow, now: Date, seconds: number): string {
  const claims = { role: JOB_APPROVALS_ROLE, sub: job.job_id, company_id: job.company_id, attempt: job.attempts };
  return signJobPass(secret, claims, now, seconds);
}

function readPass(secret: string, bearer: string, now: Date): Row | null {
  const [head, body, signature, ...more] = bearer.split('.');
  if (!signature || more.length > 0) return null;
  const right = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Row;
  return claims.role === JOB_APPROVALS_ROLE && claims.exp > now.getTime() / 1000 ? claims : null;
}

// The engine's own text for one value (records.canonical): sorted keys, no spaces.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const row = value as Row;
  return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`).join(',')}}`;
}

export function planSha256(approval: Row): string {
  const { company_id: client_id, location_id, run_id, request } = approval;
  return createHash('sha256').update(canonical({ client_id, location_id, run_id, request })).digest('hex');
}

async function one(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<Row | null> {
  const { data, error } = await query;
  if (error) throw new Error('an approval could not be read');
  return data as Row | null;
}

// The yes is used up once the action it names is done with it.
async function isUsed(client: SupabaseClient, approval: Row): Promise<boolean> {
  const { data, error } = await client
    .schema(ENGINE_SCHEMA)
    .from('commands')
    .select('command_text')
    .eq('client_id', approval.company_id)
    .eq('run_id', approval.run_id)
    .eq('result_state', 'done')
    .like('command_text', `%"${approval.approval_id}"%`);
  if (error) throw new Error('an approval could not be read');
  return ((data ?? []) as Row[]).some((row) => {
    const command = JSON.parse(row.command_text) as Row;
    return command.action === approval.request.action && (command.approval_refs ?? []).includes(approval.approval_id);
  });
}

export async function answerWriteGate(
  deps: { client: SupabaseClient; secret: string; now?: Date },
  bearer: string,
  approvalId: string,
): Promise<{ status: 200 | 401 | 404; body: Row }> {
  let pass: Row | null = null;
  try {
    pass = readPass(deps.secret, bearer, deps.now ?? new Date());
  } catch {
    // Not a pass.
  }
  const { client } = deps;
  const job =
    pass &&
    (await one(
      client.from('jobs').select('run_id, kind, state, attempts, stop_requested').eq('id', pass.sub).eq('company_id', pass.company_id).maybeSingle(),
    ));
  if (!pass || job?.kind !== 'heavy' || job.state !== 'running' || job.attempts !== pass.attempt || job.stop_requested) {
    return { status: 401, body: { error: 'unauthorized' } };
  }
  const approval = await one(
    client
      .from('approvals')
      .select('approval_id, company_id, location_id, run_id, request, status, decided_by, decided_in')
      .eq('company_id', pass.company_id)
      .eq('approval_id', approvalId)
      .maybeSingle(),
  );
  if (!approval || approval.run_id !== job.run_id) return { status: 404, body: { error: 'not_found' } };

  const { request, decided_by: owner } = approval;
  const plan = planSha256(approval);
  const answers = request.plan_answers;
  return {
    status: 200,
    body: {
      approval: {
        approval_id: approval.approval_id,
        kind: request.kind,
        location_id: approval.location_id,
        action: request.action,
        object_key: request.object.id,
        plan_sha256: plan,
        plan_hash: plan,
        approver: owner?.id ?? '',
        client_identity_ref: owner?.id ?? '',
        tenant_id: approval.company_id,
        scope: answers ? [`publish:${answers.publish}`, `reentry:${answers.reentry}`] : [request.action],
        expires_at: request.expires_at,
        revoked: approval.status !== 'approved' || (await isUsed(client, approval)),
        verification_class: 'authenticated_platform_record',
        source_message_ref: owner ? `studio:${approval.decided_in}:${approval.approval_id}` : '',
      },
    },
  };
}
