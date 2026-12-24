import type { SupabaseClient } from '@supabase/supabase-js';
import type { PageCaller } from '../more/server';
import { ENGINE_SCHEMA } from '../../lib/engine-store';

// S3 — whether the signed-in company has a campaign on file (F74-A6). The
// engine keeps stored campaigns as records rows with kind 'campaign'; the
// company always comes from the verified session, never from the address.

export type CampaignPresenceClient = Pick<SupabaseClient, 'schema'>;

export async function readCampaignPresence(
  client: CampaignPresenceClient,
  companyId: string,
): Promise<boolean> {
  const { data, error } = await client
    .schema(ENGINE_SCHEMA).from('records')
    .select('record_id')
    .eq('client_id', companyId)
    .eq('kind', 'campaign')
    .limit(1);
  if (error) throw new Error('campaigns could not be read');
  return Array.isArray(data) && data.length > 0;
}

export async function hasCampaignForCaller(
  caller: PageCaller,
  client: CampaignPresenceClient | null,
): Promise<boolean> {
  if (caller.state !== 'ok' || !client) return false;
  try {
    return await readCampaignPresence(client, caller.company_id);
  } catch {
    return false;
  }
}
