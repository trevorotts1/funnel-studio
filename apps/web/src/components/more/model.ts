// F91 — the stored-record shapes and plain rules behind the six remaining menu
// screens (Ads, Alerts, Ideas, Team, Settings, Help). Everything shown comes
// from records the signed-in company already keeps: the engine's own words are
// kept verbatim, nothing is reworded, invented or rounded, and another
// company's record is dropped even if a source hands one over.

import { z } from 'zod';
import { apiFetch } from '../../lib/auth/client';
import { ID_PATTERN, httpsUrlSchema, lineSchema, timeSchema } from '../../lib/contract/common';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown, max = 2000): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').trim();
  return text.length >= 1 && text.length <= max ? text : null;
}

function recordId(item: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'string' && ID_PATTERN.test(value)) return value;
  }
  return null;
}

function otherCompany(item: Record<string, unknown>, expectedCompanyId: string): boolean {
  if (!('company_id' in item) || item.company_id === undefined || item.company_id === null) return false;
  return item.company_id !== expectedCompanyId;
}

// A stored time is shown as the engine stored it; this renders the UTC moment
// in a short readable form without changing the recorded value.
export function formatStoredTime(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):\d{2}Z$/.exec(value);
  return match ? `${match[1]} ${match[2]} UTC` : value;
}

function listFrom(raw: unknown, key: string): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw) && Array.isArray(raw[key])) return raw[key] as unknown[];
  return [];
}

// ---------------------------------------------------------------------------
// Ads: this company's ads by campaign with state and reconciled numbers
// (the ad picker's data as a page; the same shape F78's /api/ads returns)
// ---------------------------------------------------------------------------

export const ADS_ROUTE = '/api/ads';
export const NO_NUMBERS_YET = 'no numbers yet';
export const NOT_COUNTED = 'not counted';

export const AD_STATES = ['on', 'paused'] as const;
export type AdState = (typeof AD_STATES)[number];
export const AD_STATE_LABELS: Record<AdState, string> = { on: 'On', paused: 'Paused' };

export const AD_KINDS = ['image', 'video'] as const;
export type AdKind = (typeof AD_KINDS)[number];

const adMetricSchema = z.union([z.number().finite().min(0), z.literal('not counted')]).nullable();

export const adNumbersSchema = z.strictObject({
  times_shown: adMetricSchema,
  clicks: adMetricSchema,
  click_rate: adMetricSchema,
  results: adMetricSchema,
  reconciled_at: timeSchema.nullable(),
});

export const adViewSchema = z.strictObject({
  ad_id: z.string().regex(ID_PATTERN),
  name: lineSchema,
  platform: lineSchema,
  state: z.enum(AD_STATES),
  kind: z.enum(AD_KINDS),
  account_id: z.string().regex(ID_PATTERN),
  account_name: lineSchema,
  campaign_id: z.string().regex(ID_PATTERN),
  campaign_name: lineSchema,
  media_ref: z.string().regex(ID_PATTERN).nullable(),
  media_url: httpsUrlSchema.nullish(),
  numbers: adNumbersSchema.nullable(),
});

export type AdView = z.infer<typeof adViewSchema>;
export type AdNumbers = z.infer<typeof adNumbersSchema>;

const adsAnswerSchema = z.strictObject({
  ok: z.literal(true),
  ads: z.array(adViewSchema),
  unlinked_platforms: z.array(lineSchema),
});

export type AdsPayload = { ads: AdView[]; unlinked_platforms: string[] };

export function parseAdsAnswer(raw: unknown): AdsPayload | null {
  const parsed = adsAnswerSchema.safeParse(raw);
  return parsed.success ? { ads: parsed.data.ads, unlinked_platforms: parsed.data.unlinked_platforms } : null;
}

export type AdsFetch = (input: string, init?: RequestInit) => Promise<Response>;

export async function loadAds(fetchImpl: AdsFetch = apiFetch): Promise<AdsPayload> {
  const response = await fetchImpl(ADS_ROUTE, {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = (await response.json()) as unknown;
    data = isRecord(parsed) ? parsed : null;
  } catch {
    data = null;
  }
  if (!response.ok || !data || data.ok !== true) {
    const message = typeof data?.message === 'string' && data.message.trim() ? data.message : 'The ads could not be loaded.';
    throw new Error(message);
  }
  const payload = parseAdsAnswer(data);
  if (!payload) throw new Error('The ads could not be loaded.');
  return payload;
}

export type AdCampaignGroup = {
  campaign_id: string;
  campaign_name: string;
  ads: AdView[];
};

// Ads grouped by campaign; campaigns in name order (ties by id), ads kept in
// the engine's own order inside each campaign.
export function groupAdsByCampaign(ads: readonly AdView[]): AdCampaignGroup[] {
  const byCampaign = new Map<string, AdCampaignGroup>();
  for (const ad of ads) {
    const group = byCampaign.get(ad.campaign_id);
    if (group) group.ads.push(ad);
    else byCampaign.set(ad.campaign_id, { campaign_id: ad.campaign_id, campaign_name: ad.campaign_name, ads: [ad] });
  }
  return [...byCampaign.values()].sort(
    (a, b) => a.campaign_name.localeCompare(b.campaign_name) || a.campaign_id.localeCompare(b.campaign_id),
  );
}

// A zero is shown only when the engine reconciled it. With no reconciliation
// time, or no figures at all, the screen says "no numbers yet".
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
  if (value === null || value === 'not counted') return NOT_COUNTED;
  return String(value);
}

function formatRate(value: AdNumbers['click_rate']): string {
  if (value === null || value === 'not counted') return NOT_COUNTED;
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

export function adReconciledAt(ad: Pick<AdView, 'numbers'>): string | null {
  if (!hasReconciledNumbers(ad) || !ad.numbers) return null;
  return ad.numbers.reconciled_at;
}

// ---------------------------------------------------------------------------
// Alerts: phase one's named alerts, newest first, in the engine's own words
// ---------------------------------------------------------------------------

export type AlertView = {
  alert_id: string;
  occurred_at: string;
  happened: string;
  to_do: string;
};

function storedTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

// Keeps only this company's stored alerts. An alert of another company, or a
// row without its words, is dropped, never shown or guessed.
export function normalizeAlertRecords(raw: unknown, expectedCompanyId: string): AlertView[] {
  const out: AlertView[] = [];
  const seen = new Set<string>();
  for (const item of listFrom(raw, 'alerts')) {
    if (!isRecord(item)) continue;
    if (otherCompany(item, expectedCompanyId)) continue;
    const id = recordId(item, ['alert_id', 'id']);
    if (!id || seen.has(id)) continue;
    const happened = cleanText(item.happened ?? item.what_happened ?? item.message);
    const toDo = cleanText(item.to_do ?? item.what_to_do ?? item.next_step ?? item.action);
    const at = storedTime(item.occurred_at ?? item.created_at ?? item.at);
    if (!happened || !toDo || !at) continue;
    seen.add(id);
    out.push({ alert_id: id, occurred_at: at, happened, to_do: toDo });
  }
  return out.sort((a, b) => {
    const diff = Date.parse(b.occurred_at) - Date.parse(a.occurred_at);
    if (diff !== 0) return diff;
    return a.alert_id < b.alert_id ? -1 : a.alert_id > b.alert_id ? 1 : 0;
  });
}

// ---------------------------------------------------------------------------
// Ideas: the engine's next-best-change recommendations, in the engine's order
// ---------------------------------------------------------------------------

export type IdeaView = {
  idea_id: string;
  words: string;
  reason: string;
};

export function normalizeIdeaRecords(raw: unknown, expectedCompanyId: string): IdeaView[] {
  const out: IdeaView[] = [];
  const seen = new Set<string>();
  for (const item of listFrom(raw, 'ideas')) {
    if (!isRecord(item)) continue;
    if (otherCompany(item, expectedCompanyId)) continue;
    const id = recordId(item, ['idea_id', 'id']);
    if (!id || seen.has(id)) continue;
    const words = cleanText(
      item.words ?? item.suggestion ?? item.recommendation ?? item.sentence ?? item.title,
    );
    const reason = cleanText(item.reason ?? item.why);
    if (!words || !reason) continue;
    seen.add(id);
    out.push({ idea_id: id, words, reason });
  }
  return out;
}

export type IdeaDelivery = { words: string; delivered: boolean; sent: false };

// An Idea's button puts its words into the host's box (F74/F75) and sends
// nothing by itself. The host owns the box, so it passes on_use_idea.
export function useIdea(
  idea: Pick<IdeaView, 'words'>,
  on_use_idea?: (words: string) => void,
): IdeaDelivery {
  const words = idea.words;
  if (typeof on_use_idea !== 'function') return { words, delivered: false, sent: false };
  try {
    on_use_idea(words);
    return { words, delivered: true, sent: false };
  } catch {
    return { words, delivered: false, sent: false };
  }
}

// ---------------------------------------------------------------------------
// Team: the app's own agent and the doors linked for this company, read only
// ---------------------------------------------------------------------------

export type TeamDoorId = 'chat_on_box' | 'telegram' | 'claude_nine';

export const TEAM_DOORS: ReadonlyArray<{
  id: TeamDoorId;
  label: string;
  aliases: readonly string[];
}> = [
  { id: 'chat_on_box', label: 'Chat on the box', aliases: ['chat_on_box', 'chat', 'box'] },
  { id: 'telegram', label: 'Telegram', aliases: ['telegram'] },
  { id: 'claude_nine', label: 'claude-nine', aliases: ['claude-nine', 'claude_nine', 'claudenine'] },
];

export type TeamDoorView = {
  door_id: TeamDoorId;
  label: string;
  linked: boolean;
  state_word: string;
};

export type TeamAgentView = { name: string; line: string | null };

export type TeamView = {
  has_records: boolean;
  agent: TeamAgentView | null;
  doors: TeamDoorView[];
};

export const EMPTY_TEAM_VIEW: TeamView = { has_records: false, agent: null, doors: [] };

export function normalizeTeamRecord(raw: unknown, expectedCompanyId: string): TeamView {
  if (!isRecord(raw)) return { has_records: false, agent: null, doors: [] };
  if (otherCompany(raw, expectedCompanyId)) return { has_records: false, agent: null, doors: [] };

  let agent: TeamAgentView | null = null;
  const rawAgent = raw.agent;
  if (typeof rawAgent === 'string') {
    const name = cleanText(rawAgent, 200);
    if (name) agent = { name, line: null };
  } else if (isRecord(rawAgent)) {
    const name = cleanText(rawAgent.name ?? rawAgent.agent_name, 200);
    if (name) agent = { name, line: cleanText(rawAgent.line ?? rawAgent.state_line ?? rawAgent.note, 500) };
  }

  const rawDoors = Array.isArray(raw.doors) ? raw.doors : [];
  const entries = new Map<string, { linked: boolean; state_word: string | null }>();
  for (const door of rawDoors) {
    if (!isRecord(door)) continue;
    const key = cleanText(door.door ?? door.door_id ?? door.kind, 80);
    if (!key || entries.has(key)) continue;
    const linked = door.linked === true || door.state === 'linked';
    const stateLine = cleanText(door.state_line ?? door.line ?? door.note, 300);
    entries.set(key, { linked, state_word: stateLine });
  }

  const doors: TeamDoorView[] = TEAM_DOORS.map((spec) => {
    let found: { linked: boolean; state_word: string | null } | undefined;
    for (const alias of spec.aliases) {
      const entry = entries.get(alias);
      if (entry) {
        found = entry;
        break;
      }
    }
    const linked = found?.linked === true;
    return {
      door_id: spec.id,
      label: spec.label,
      linked,
      state_word: found?.state_word ?? (linked ? 'Linked' : 'Not linked'),
    };
  });

  const hasRecords = agent !== null || rawDoors.length > 0;
  return { has_records: hasRecords, agent, doors: hasRecords ? doors : [] };
}

// ---------------------------------------------------------------------------
// Help: a short page of how the app works and what it never does without a yes
// ---------------------------------------------------------------------------

export const HELP_SECTIONS: ReadonlyArray<{ title: string; lines: readonly string[] }> = [
  {
    title: 'How the app works',
    lines: [
      'Your agent runs in the cloud for your company. Nothing needs installing on your computer.',
      'Every chat, page, note and number belongs to your company alone. Another company can never read them.',
      'Work is saved as it runs, so a reload or a restart picks it up where it left off.',
      'The menu has four groups: Know (Team, Ideas, Alerts), Traffic (Ads), Funnels (Results, Pages, Quizzes, Tests, Leads) and Workspace (Brain, Settings, Help).',
      'Setup in the menu counts the steps that are done from stored records. It goes away when all eight are done.',
    ],
  },
  {
    title: 'What it never does without a yes',
    lines: [
      'Nothing goes live until the signed-in owner says yes on the approval. The app can ask for a yes; it cannot say yes for you.',
      'No advertising spend and no paid picture order without your yes.',
      'No message is sent in your name without your yes.',
      'No connection, sign-in or stored value is changed without your yes.',
    ],
  },
  {
    title: 'Pages and records',
    lines: [
      'Pages are built first and go on your web address only after your yes. Before that, whoever has a preview link can open the page. A page that goes live lives only in your own Convert & Flow account, never on the app.',
      'The app keeps no copy of a lead\'s name or email address. When you open Leads, it reads them from Convert & Flow.',
      'On a phone, the menu opens from one button at the top left and the columns become tabs.',
    ],
  },
];
