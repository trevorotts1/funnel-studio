import * as React from 'react';
import { EmbedFrame } from '../embed-frame';

// The framed entry (F96). One page serves /embed and every /embed/... address
// so the framed app never does a full page load. The middleware's frame rule
// allows only paired Command Center addresses to frame it. The page itself
// carries no cookie and no box list; the session arrives as a browser message.
export const dynamic = 'force-dynamic';

export default function EmbedPage() {
  return <EmbedFrame />;
}
