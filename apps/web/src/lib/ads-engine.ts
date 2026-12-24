// The ad picker's ads, from the engine's stored records of the signed-in
// company. Server only (it reads through the engine's door).

import { z } from 'zod';
import type { AdRecord, AdsSource } from './ads';
import { readEngineRecords, type EngineRecord } from './engine-records';

// The engine keeps an ad saved in PLAi as a plai_draft (its approved creatives
// inside) and its launch as a plai_launch that names the draft.
export const AD_RECORD_KINDS = ['plai_draft', 'plai_launch', 'campaign', 'binding'] as const;

const PLATFORM_NAMES: Record<string, string> = {
  meta: 'Meta',
  google_search: 'Google Search',
  youtube: 'YouTube',
  tiktok: 'TikTok',
};

const draftSchema = z.object({
  record_id: z.string(),
  run_id: z.string(),
  body: z.object({
    saved_at: z.string(),
    channel: z.string(),
    ad_account_id: z.string(),
    creatives: z.array(
      z.object({
        creative_id: z.string(),
        headline: z.string(),
        image: z.object({ media_id: z.string(), address: z.string() }).nullable(),
      }),
    ),
  }),
});

export function adsFromRecords(records: readonly EngineRecord[], companyId: string): AdRecord[] {
  const live = new Set<string>();
  const campaignNames = new Map<string, string>();
  for (const record of records) {
    const body = record.body as { draft_ref?: unknown; platform_status?: unknown; delivery_status?: unknown } | undefined;
    // delivery_status is the engine's later read of the ad; the launch's own answer never changes.
    if (record.kind === 'plai_launch' && (body?.delivery_status ?? body?.platform_status) === 'live') live.add(String(body?.draft_ref));
    if (typeof record.offer_name === 'string') campaignNames.set(String(record.run_id), record.offer_name);
  }
  const drafts = records
    .filter((record) => record.kind === 'plai_draft')
    .map((record) => draftSchema.parse(record))
    .sort((a, b) => a.body.saved_at.localeCompare(b.body.saved_at));
  // One creative may sit in several drafts: the live one wins, then the newest.
  const ads = new Map<string, AdRecord>();
  for (const { record_id, run_id, body } of drafts) {
    const state = live.has(record_id) ? 'on' : 'paused';
    for (const creative of body.creatives) {
      if (state === 'paused' && ads.get(creative.creative_id)?.state === 'on') continue;
      ads.set(creative.creative_id, {
        ad_id: creative.creative_id,
        company_id: companyId,
        name: creative.headline.replace(/\s+/g, ' ').trim().slice(0, 300),
        platform: PLATFORM_NAMES[body.channel] ?? body.channel,
        state,
        kind: body.channel === 'youtube' || body.channel === 'tiktok' ? 'video' : 'image',
        account_id: body.ad_account_id,
        account_name: body.ad_account_id, // the engine stores no name for the account
        campaign_id: run_id,
        campaign_name: campaignNames.get(run_id) ?? run_id,
        media_ref: creative.image?.media_id ?? null,
        media_url: creative.image?.address ?? null,
        numbers: null, // the engine reconciles per campaign and channel, never per ad
      });
    }
  }
  return [...ads.values()];
}

// The platforms with no ad account in any of the company's bindings. An account
// bound with no channel serves every platform, as the engine's PLAi part reads it.
export function unlinkedPlatforms(records: readonly EngineRecord[]): string[] {
  const linked = records.filter((record) => record.kind === 'binding' && typeof record.ad_account_id === 'string');
  return Object.keys(PLATFORM_NAMES)
    .filter((channel) => !linked.some((record) => record.channel === null || record.channel === channel))
    .map((channel) => PLATFORM_NAMES[channel]);
}

export const engineAdsSource: AdsSource = {
  async listCompanyAds(companyId, session) {
    const records = await readEngineRecords(session, AD_RECORD_KINDS);
    return { ads: adsFromRecords(records, companyId), unlinked_platforms: unlinkedPlatforms(records) };
  },
};
