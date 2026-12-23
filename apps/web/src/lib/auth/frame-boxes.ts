import type { FrameBox } from './frame';

// Reads the paired Command Center addresses for the frame rule. Kept to plain
// fetch so Next middleware can run it; there is no import of a Node-only
// module here. No env value is ever logged or returned. Any failure fails
// closed: no paired addresses means frame-ancestors 'none'.

export async function fetchPairedFrameBoxes(): Promise<FrameBox[]> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return [];
  try {
    const response = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/paired_boxes?select=id,company_id,box_address&revoked_at=is.null`, {
      headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/json' },
      cache: 'no-store',
    });
    if (!response.ok) return [];
    const rows = (await response.json()) as unknown;
    if (!Array.isArray(rows)) return [];
    const boxes: FrameBox[] = [];
    for (const row of rows) {
      if (row && typeof row === 'object') {
        const { id, company_id, box_address } = row as Record<string, unknown>;
        if (typeof id === 'string' && typeof company_id === 'string' && typeof box_address === 'string') {
          boxes.push({ id, company_id, box_address });
        }
      }
    }
    return boxes;
  } catch {
    return [];
  }
}
