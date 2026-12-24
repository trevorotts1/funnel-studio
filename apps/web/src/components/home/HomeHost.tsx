'use client';

import * as React from 'react';
import { defaultLoadAds } from '../../lib/ads';
import { apiFetch } from '../../lib/auth/client';
import { fetchChats } from '../../lib/chats';
import { loadLinkedTools } from '../composer/linked-tools';
import { AdPicker } from '../picker/AdPicker';
import { HomeScreen, type HomeScreenProps } from './HomeScreen';

// Inside Command Center the session lives only in page memory, so the server
// page cannot see it: a chat linked to a campaign answers there.
export async function companyHasCampaign(): Promise<boolean> {
  return (await fetchChats()).some((chat) => chat.campaign_run_ids.length > 0);
}

// S3 — the Home screen with F78's ad picker in its slot.
export function HomeHost({ has_campaign = false, ...rest }: Omit<HomeScreenProps, 'ad_picker'>) {
  return (
    <HomeScreen
      {...rest}
      has_campaign={has_campaign}
      load_has_campaign={companyHasCampaign}
      load_linked_tools={loadLinkedTools}
      ad_picker={(p) => (
        <AdPicker
          open={p.open}
          allowMultiple={false}
          loadAds={() => defaultLoadAds(apiFetch)}
          mediaUrl={(ad) => ad.media_url ?? null}
          onClose={() => p.onClose()}
          onUse={(ads) => p.onPick({ name: ads[0]?.name ?? '', ad_id: ads[0]?.ad_id })}
        />
      )}
    />
  );
}
