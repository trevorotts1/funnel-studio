// What the engine's stored records say about one page of the signed-in company:
// its name and address, whether its source is stored, and the brand's colours.

import type { EditorPageInfo } from './preview';
import type { EngineRecord } from './engine-records';

export const STORED_PAGE_KINDS = ['page_revision', 'skill06_current', 'skill06_publish', 'destination', 'offer'] as const;

export type StoredPage = { page_info: EditorPageInfo | null; brand_colours: string[] };

const isObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const word = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.filter(isObject) : []);

// Records of one kind arrive oldest first, one per record id.
export function storedPage(records: readonly EngineRecord[], pageRef: string): StoredPage {
  const parts = pageRef.split(':');
  const version = parts.pop() ?? '';
  const pageKey = parts.pop() ?? '';
  const runId = parts.join(':');
  const bodyOf = (kind: string, matches: (record: EngineRecord) => boolean): Record<string, any> | null => {
    const body = records.filter((record) => record.kind === kind && matches(record)).at(-1)?.body;
    return isObject(body) ? body : null;
  };
  const source = bodyOf('page_revision', (record) => record.record_id === pageRef);
  const current = bodyOf('skill06_current', (record) => record.record_id === pageRef);
  const published = bodyOf('skill06_publish', (record) => word(record.record_id).startsWith(`${pageRef}:r`));
  const place = records.filter((record) => record.run_id === runId && Array.isArray(record.pages)).at(-1);
  const placed = list(place?.pages).find((page) => page.page_key === pageKey);
  const placedVersion = list(placed?.versions).find((entry) => entry.version === version);

  const colours = list(bodyOf('offer', (record) => record.run_id === runId)?.facts)
    .filter((fact) => fact.state === 'confirmed')
    // shortcut: a brand colour stored as a word ("gold") is left out, add the engine's word list when one is
    .map((fact) => /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(word(fact.value))?.[1].toLowerCase())
    .filter((hex): hex is string => Boolean(hex))
    .map((hex) => `#${hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex}`);

  let pageInfo: EditorPageInfo | null = null;
  if (source || current || published || placedVersion) {
    pageInfo = {
      name: word(current?.seo?.title) || word(current?.funnel_name) || pageKey,
      address: word(published?.address) || word(placed?.address) || word(current?.preview_address),
      has_source: source !== null,
    };
  }
  return { page_info: pageInfo, brand_colours: [...new Set(colours)] };
}
