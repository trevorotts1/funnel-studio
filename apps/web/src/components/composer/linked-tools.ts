import { defaultLoadAds } from '../../lib/ads';
import { apiFetch } from '../../lib/auth/client';
import { fetchBrainSnapshot, figmaToolState, type DesignLinkStateInput } from '../../lib/brain';
import { fetchConnectionReport } from '../../lib/connect';
import { runAppCommand } from '../../lib/engine-client';
import type { LinkedTools } from '../../lib/starters';

// Which tools this company has linked. A source that cannot be read leaves only its own tool unlinked.
export async function loadLinkedTools(): Promise<LinkedTools> {
  const [report, ads, figma, brain] = await Promise.all([
    fetchConnectionReport().catch(() => null),
    defaultLoadAds(apiFetch).catch(() => null),
    runAppCommand({ name: 'design.link_state', input: {} }),
    fetchBrainSnapshot().catch(() => null),
  ]);
  const onBrain: LinkedTools = Object.fromEntries((brain?.tools ?? []).map((tool) => [tool.kind, tool.state === 'linked']));
  return {
    ...onBrain, // Tag Manager, media, booking and payment links: the same answer as the Brain's Connections tab
    model: report?.model_connections.some((connection) => connection.chosen) === true,
    convert_and_flow: report?.convert_and_flow.state === 'linked',
    browser: report !== null,
    ad_accounts: onBrain.ad_accounts === true || (ads !== null && ads.ads.length > 0),
    figma: figmaToolState(figma as DesignLinkStateInput) === 'linked',
  };
}
