import * as React from 'react';
import { HomeScreen } from '../components/home/HomeScreen';

// S3 — the home screen at the root address. AppFrame's switch and sign-in gate
// wrap it through layout.tsx. HomeScreen takes has_campaign from its host; the
// root page shows the first-campaign line until a campaign list says otherwise.
export default function HomePage() {
  return <HomeScreen />;
}
