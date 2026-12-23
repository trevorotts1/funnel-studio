import { z } from 'zod';
import { idSchema, lineSchema, mediaRefSchema, timeSchema } from './contract/common';

// F78 — the ad picker's data. Ads come only from this company's stored
// records, read through a small source interface; the app never calls an ad
// platform. A number that was not reconciled is "no numbers yet", never a zero.

export const AD_STATES = ['on', 'paused'] as const;
export type AdState = (typeof AD_STATES)[number];

export const AD_KINDS = ['image', 'video'] as const;
export type AdKind = (typeof AD_KINDS)[number];

export const AD_STATE_LABELS: Record<AdState, string> = { on: 'On', paused: 'Paused' };
export const AD_KIND_LABELS: Record<AdKind, string> = { image: 'Image', video: 'Video' };

export const NO_NUMBERS_YET = 'no numbers yet';
export const NOT_COUNTED = 'not counted';
export const ADS_ROUTE = '/api/ads';
export const CONNECTIONS_HREF = '/brain?tab=connections';
export const AD_REFERENCE_PREFIX = 'ad:';
export const AD_PICKED_EVENT = 'fs:ad-picked';
export const AD_PICKER_CLOSE_EVENT = 'fs:ad-picker-close';

// One reconciled figure: a real number (including a real zero) or "not counted".
// null means the engine has no figure or no reconciliation time.
export const adMetricSchema = z.union([z.number().finite().min(0), z.literal('not counted')]).nullable();

export const adNumbersSchema = z.strictObject({
  times_shown: adMetricSchema,
  clicks: adMetricSchema,
  click_rate: adMetricSchema,
  results: adMetricSchema,
  reconciled_at: timeSchema.nullable(),
});
export type AdNumbers = z.infer<typeof adNumbersSchema>;

export const adRecordSchema = z.strictObject({
  ad_id: idSchema,
  company_id: idSchema,
  name: lineSchema,
  platform: lineSchema,
  state: z.enum(AD_STATES),
  kind: z.enum(AD_KINDS),
  account_id: idSchema,
  account_name: lineSchema,
  campaign_id: idSchema,
  campaign_name: lineSchema,
  media_ref: mediaRefSchema.nullable(),
  numbers: adNumbersSchema.nullable(),
});
export type AdRecord = z.infer<typeof adRecordSchema>;

// What a route or component sees: the same ad without its company field. The
// company is always the one checked on the server, never sent from the browser.
export const adViewSchema = adRecordSchema.omit({ company_id: true });
export type AdView = z.infer<typeof adViewSchema>;

export const storedAdsSchema = z.strictObject({
  ads: z.array(adRecordSchema),
  unlinked_platforms: z.array(lineSchema),
});
export type StoredAds = z.infer<typeof storedAdsSchema>;

export const adListResultSchema = z.strictObject({
  ads: z.array(adViewSchema),
  unlinked_platforms: z.array(lineSchema),
});
export type AdListResult = z.infer<typeof adListResultSchema>;

export const adsApiSuccessSchema = z.strictObject({
  ok: z.literal(true),
  ads: z.array(adViewSchema),
  unlinked_platforms: z.array(lineSchema),
});

export function parseAdsApiResponse(raw: unknown): AdListResult | null {
  const parsed = adsApiSuccessSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { ads: parsed.data.ads, unlinked_platforms: parsed.data.unlinked_platforms };
}

// The one way the app reads a company's stored ads (engine creative records
// F11 to F17 and F37's reconciled numbers, once the engine connection is wired).
export interface AdsSource {
  listCompanyAds(companyId: string): Promise<StoredAds>;
}

let connectedSource: AdsSource | null = null;

export function connectAdsSource(source: AdsSource | null): void {
  connectedSource = source;
}

export function currentAdsSource(): AdsSource | null {
  return connectedSource;
}

// The company is always filtered on the server, even if a source returns rows
// from another company. The company field is dropped before the answer is built.
export function adsForCompany(records: readonly AdRecord[], companyId: string): AdView[] {
  const views: AdView[] = [];
  for (const record of records) {
    if (record.company_id !== companyId) continue;
    const { company_id: _companyId, ...view } = record;
    void _companyId;
    views.push(adViewSchema.parse(view));
  }
  return views;
}

export type AdStateFilter = 'all' | AdState;
export type AdKindFilter = 'all' | AdKind;

export type AdFilters = {
  search?: string;
  state?: AdStateFilter;
  accountId?: string | null;
  campaignId?: string | null;
  kind?: AdKindFilter;
};

export const ALL_FILTER = 'all' as const;

// Search matches the words the picker shows: name, platform, account, campaign.
export function filterAds(ads: readonly AdView[], filters: AdFilters = {}): AdView[] {
  const needle = (filters.search ?? '').trim().toLowerCase();
  const state = filters.state ?? ALL_FILTER;
  const accountId = filters.accountId ?? null;
  const campaignId = filters.campaignId ?? null;
  const kind = filters.kind ?? ALL_FILTER;
  return ads.filter((ad) => {
    if (needle) {
      const haystack = `${ad.name} ${ad.platform} ${ad.account_name} ${ad.campaign_name}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    if (state !== ALL_FILTER && ad.state !== state) return false;
    if (accountId !== null && ad.account_id !== accountId) return false;
    if (campaignId !== null && ad.campaign_id !== campaignId) return false;
    if (kind !== ALL_FILTER && ad.kind !== kind) return false;
    return true;
  });
}

export type AdOption = { id: string; label: string };

function optionsFor(ads: readonly AdView[], idOf: (ad: AdView) => string, labelOf: (ad: AdView) => string): AdOption[] {
  const seen = new Map<string, string>();
  for (const ad of ads) {
    const id = idOf(ad);
    if (!seen.has(id)) seen.set(id, labelOf(ad));
  }
  return [...seen.entries()]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function adAccountOptions(ads: readonly AdView[]): AdOption[] {
  return optionsFor(ads, (ad) => ad.account_id, (ad) => ad.account_name);
}

export function adCampaignOptions(ads: readonly AdView[]): AdOption[] {
  return optionsFor(ads, (ad) => ad.campaign_id, (ad) => ad.campaign_name);
}

export function adKindOptions(ads: readonly AdView[]): Array<{ value: AdKind; label: string }> {
  const present = new Set(ads.map((ad) => ad.kind));
  return AD_KINDS.filter((kind) => present.has(kind)).map((kind) => ({ value: kind, label: AD_KIND_LABELS[kind] }));
}

// A zero is shown only when the engine reconciled it. With no reconciliation
// time, or no figures at all, the picker says "no numbers yet".
export function hasReconciledNumbers(ad: Pick<AdView, 'numbers'>): boolean {
  const numbers = ad.numbers;
  if (!numbers || numbers.reconciled_at === null) return false;
  return (
    numbers.times_shown !== null ||
    numbers.clicks !== null ||
    numbers.click_rate !== null ||
    numbers.results !== null
  );
}

export type AdNumberMetric = 'times_shown' | 'clicks' | 'click_rate' | 'results';
export type AdNumberLine = { metric: AdNumberMetric; label: string; value: string };

function formatCount(value: AdNumbers['times_shown']): string {
  if (value === null) return NOT_COUNTED;
  if (value === 'not counted') return NOT_COUNTED;
  return String(value);
}

function formatRate(value: AdNumbers['click_rate']): string {
  if (value === null) return NOT_COUNTED;
  if (value === 'not counted') return NOT_COUNTED;
  return `${value}%`;
}

export function adNumberLines(ad: Pick<AdView, 'numbers'>): AdNumberLine[] | null {
  if (!hasReconciledNumbers(ad) || !ad.numbers) return null;
  return [
    { metric: 'times_shown', label: 'Times shown', value: formatCount(ad.numbers.times_shown) },
    { metric: 'clicks', label: 'Clicks', value: formatCount(ad.numbers.clicks) },
    { metric: 'click_rate', label: 'Click rate', value: formatRate(ad.numbers.click_rate) },
    { metric: 'results', label: 'Results', value: formatCount(ad.numbers.results) },
  ];
}

export function reconciledDate(ad: Pick<AdView, 'numbers'>): string | null {
  if (!hasReconciledNumbers(ad) || !ad.numbers) return null;
  return ad.numbers.reconciled_at;
}

export function toggleAdSelection(selectedIds: readonly string[], adId: string, allowMultiple = true): string[] {
  if (selectedIds.includes(adId)) return selectedIds.filter((id) => id !== adId);
  return allowMultiple ? [...selectedIds, adId] : [adId];
}

export type AdChip = { ad_id: string; label: string; reference: string };
export type AdPickChoice = { name: string; ad_id: string; reference: string };
export type AdSelection = { ads: AdView[]; chips: AdChip[]; references: string[] };

export function adReferenceFor(ad: Pick<AdView, 'ad_id'>): string {
  return `${AD_REFERENCE_PREFIX}${ad.ad_id}`;
}

export function adChipFor(ad: Pick<AdView, 'ad_id' | 'name'>): AdChip {
  return { ad_id: ad.ad_id, label: ad.name, reference: adReferenceFor(ad) };
}

// The shape handed to the home box's onPick seam: the ad's name for the chip
// and its reference for the message.
export function adPickChoice(ad: Pick<AdView, 'ad_id' | 'name'>): AdPickChoice {
  return { name: ad.name, ad_id: ad.ad_id, reference: adReferenceFor(ad) };
}

export function adSelection(ads: readonly AdView[]): AdSelection {
  return {
    ads: [...ads],
    chips: ads.map(adChipFor),
    references: ads.map(adReferenceFor),
  };
}

// The chosen ad's name is the chip; this puts its reference (and any others)
// into the message. Nothing is sent here; the composer sends only on Send.
export function messageWithAdReferences(text: string, ads: readonly Pick<AdView, 'ad_id'>[]): string {
  const references = ads.map(adReferenceFor).filter((reference) => !text.includes(reference));
  if (references.length === 0) return text;
  const base = text.trimEnd();
  return base.length > 0 ? `${base} ${references.join(' ')}` : references.join(' ');
}

export async function defaultLoadAds(fetchImpl: typeof fetch = fetch): Promise<AdListResult> {
  const response = await fetchImpl(ADS_ROUTE, {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) {
    let message = 'The ads could not be loaded.';
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body?.message === 'string' && body.message.trim()) message = body.message;
    } catch {
      // keep the plain line
    }
    throw new Error(message);
  }
  const parsed = parseAdsApiResponse(await response.json());
  if (!parsed) throw new Error('The ads could not be loaded.');
  return parsed;
}
