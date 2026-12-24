// What the engine's stored records say about one page of the signed-in company:
// its name and address, whether its source is stored, and the brand's colours.

import { defaultFileHref } from './cards';
import { pagePictureRef } from './engine-files';
import type { EditorPageInfo } from './preview';
import type { EngineRecord } from './engine-records';

export const STORED_PAGE_KINDS = ['page_revision', 'skill06_current', 'skill06_publish', 'destination', 'offer', 'placed_picture'] as const;

export type StoredPage = { page_info: EditorPageInfo | null; brand_colours: string[] };

const isObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const word = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.filter(isObject) : []);

// A page's own place in Convert & Flow, as Skill 6 opens it (engine adapters/skill06/module.py, _builder_url).
export function pageBuilderUrl(locationId: unknown, pageId: unknown): string | null {
  const [location, page] = [word(locationId), word(pageId)];
  return location && page
    ? `https://app.convertandflow.com/v2/location/${encodeURIComponent(location)}/page-builder/${encodeURIComponent(page)}`
    : null;
}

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

  // The picture taken of the address this page has now; one of an earlier address shows another page.
  const pictureId = `${runId}:${pageKey}`;
  const taken = records.filter((record) => record.kind === 'placed_picture' && record.record_id === pictureId).at(-1);
  const picture = isObject(taken?.body) && word(placed?.address) && taken.body.address === placed?.address ? taken.body : null;
  const pictureRef = picture && pagePictureRef(pictureId, taken?.revision, picture.pictures, 'desktop', 'placed_');

  let pageInfo: EditorPageInfo | null = null;
  if (source || current || published || placedVersion) {
    pageInfo = {
      name: word(current?.seo?.title) || word(current?.funnel_name) || pageKey,
      address: word(published?.address) || word(placed?.address) || word(current?.preview_address),
      has_source: source !== null,
      ...(pictureRef ? { picture_src: defaultFileHref(pictureRef), picture_taken_at: word(picture?.taken_at) } : {}),
      convert_and_flow_url: pageBuilderUrl(place?.location_id, placedVersion?.page_id),
    };
  }
  return { page_info: pageInfo, brand_colours: [...new Set(colours)] };
}
