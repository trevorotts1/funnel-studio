import * as React from 'react';
import { Suspense } from 'react';
import { HomeHost } from '../components/home/HomeHost';
import { hasCampaignForCaller } from '../components/home/campaign-presence';
import { pageCaller } from '../components/more/page-session';
import type { PageCaller } from '../components/more/server';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from '../lib/auth/supabase';

// S3 — the home screen at the root address. AppFrame's switch and sign-in gate
// wrap it through layout.tsx. The signed-in company's stored campaign presence
// sets has_campaign (F74-A6); a missing session or a read failure keeps the
// first-campaign default.
export const dynamic = 'force-dynamic';

async function loadHasCampaign(): Promise<boolean> {
  let caller: PageCaller;
  try {
    caller = await pageCaller();
  } catch {
    return false;
  }
  if (caller.state !== 'ok') return false;
  const admin = readSupabaseAdminEnv();
  if (!admin) return false;
  return hasCampaignForCaller(caller, createSupabaseAdminClient(admin.url, admin.key));
}

async function HomeWithCampaign({ load = loadHasCampaign }: { load?: () => Promise<boolean> } = {}) {
  return <HomeHost has_campaign={await load()} />;
}

export default function HomePage() {
  // The fallback keeps the original first-campaign default while the campaign
  // presence loads; HomeWithCampaign replaces it once ready.
  return (
    <Suspense fallback={<HomeHost has_campaign={false} />}>
      <HomeWithCampaign />
    </Suspense>
  );
}
