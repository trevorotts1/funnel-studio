import { fetchPairedFrameBoxes } from '../../lib/auth/frame-boxes';
import { EmbedFrame } from './embed-frame';

// The framed entry (F96). The middleware's frame rule allows only paired
// Command Center addresses to frame this page. The page itself carries no
// cookie; the session arrives as a browser message from that paired address.
export const dynamic = 'force-dynamic';

export default async function EmbedPage() {
  const boxes = await fetchPairedFrameBoxes();
  return (
    <EmbedFrame
      boxes={boxes.map((box) => ({ id: box.id, company_id: box.company_id, box_address: box.box_address }))}
    />
  );
}
