'use client';

import * as React from 'react';
import { AdPicker } from '../picker/AdPicker';
import { HomeScreen, type HomeScreenProps } from './HomeScreen';

// S3 — the Home screen with F78's ad picker in its slot.
export function HomeHost({ has_campaign = false, ...rest }: Omit<HomeScreenProps, 'ad_picker'>) {
  return (
    <HomeScreen
      {...rest}
      has_campaign={has_campaign}
      ad_picker={(p) => (
        <AdPicker
          open={p.open}
          onClose={() => p.onClose()}
          onUse={(ads) => p.onPick({ name: ads[0]?.name ?? '', ad_id: ads[0]?.ad_id })}
        />
      )}
    />
  );
}
