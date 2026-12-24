import { defaultLoadAds } from '../../lib/ads';
import { apiFetch } from '../../lib/auth/client';
import { figmaToolState, type DesignLinkStateInput } from '../../lib/brain';
import { fetchConnectionReport } from '../../lib/connect';
import { runAppCommand } from '../../lib/engine-client';
import type { LinkedTools } from '../../lib/starters';

// Which tools this company has linked. A source that cannot be read leaves only its own tool unlinked.
// shortcut: Tag Manager, media, calendar and payment tools have no stored link state yet, so they stay
// unlinked; read them here once the Brain route has a source for them.
export async function loadLinkedTools(): Promise<LinkedTools> {
  const [report, ads, figma] = await Promise.all([
    fetchConnectionReport().catch(() => null),
    defaultLoadAds(apiFetch).catch(() => null),
    runAppCommand({ name: 'design.link_state', input: {} }),
  ]);
  return {
    model: report?.model_connections.some((connection) => connection.chosen) === true,
    convert_and_flow: report?.convert_and_flow.state === 'linked',
    browser: report !== null,
    ad_accounts: ads !== null && ads.ads.length > 0,
    figma: figmaToolState(figma as DesignLinkStateInput) === 'linked',
  };
}
