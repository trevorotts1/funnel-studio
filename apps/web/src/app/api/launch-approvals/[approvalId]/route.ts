import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../../../../lib/auth/supabase';
import { answerWriteGate } from '../../../../lib/launch-approvals';

// The door Skill 44's write gate asks, from inside a running page job. It takes
// that job's own pass and no session, and it only reads.
export async function GET(request: Request, context: { params: Promise<{ approvalId: string }> }): Promise<Response> {
  const bearer = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!bearer) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const env = readSupabaseAdminEnv();
  const secret = process.env.SUPABASE_JWT_SECRET;
  if (!env || !secret) return Response.json({ error: 'not configured' }, { status: 503 });
  const { approvalId } = await context.params;
  try {
    const answer = await answerWriteGate({ client: createSupabaseAdminClient(env.url, env.key), secret }, bearer, approvalId);
    return Response.json(answer.body, { status: answer.status, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ error: 'unavailable' }, { status: 503 });
  }
}
