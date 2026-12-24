import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SessionVerifier } from '../../src/lib/auth/issuer';
import type { SessionClaims } from '../../src/lib/auth/session';
import {
  AD_GRID_CLASS,
  AD_PICKER_CSS,
  AdPicker,
  type AdPickerProps,
} from '../../src/components/picker';
import {
  FOCUSABLE_SELECTOR,
  handleDialogKey,
  nextTrapIndex,
  resolveOpener,
  restoreFocus,
} from '../../src/components/picker/dialog';
import {
  AD_KIND_LABELS,
  AD_STATE_LABELS,
  ALL_FILTER,
  CONNECTIONS_HREF,
  NO_NUMBERS_YET,
  adAccountOptions,
  adCampaignOptions,
  adChipFor,
  adKindOptions,
  adNumberLines,
  adReferenceFor,
  adSelection,
  adsForCompany,
  currentAdsSource,
  defaultLoadAds,
  filterAds,
  hasReconciledNumbers,
  messageWithAdReferences,
  parseAdsApiResponse,
  reconciledDate,
  toggleAdSelection,
  type AdRecord,
  type AdView,
} from '../../src/lib/ads';
import { GET, makeAdsRoute } from '../../src/app/api/ads/route';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');

const APP = 'https://studio.example.test';
const TOKEN_A = 'standin-token-company-a';
const TOKEN_B = 'standin-token-company-b';
const RECONCILED_AT = '2026-12-22T06:00:00Z';

function record(overrides: Partial<AdRecord> = {}): AdRecord {
  return {
    ad_id: 'ad_demo_1',
    company_id: 'company_demo_a',
    name: 'Spring offer',
    platform: 'Ad network one',
    state: 'on',
    kind: 'image',
    account_id: 'account_demo_1',
    account_name: 'Main account',
    campaign_id: 'campaign_demo_1',
    campaign_name: 'Spring campaign',
    media_ref: 'media_demo_1',
    numbers: {
      times_shown: 1200,
      clicks: 48,
      click_rate: 4,
      results: 3,
      reconciled_at: RECONCILED_AT,
    },
    ...overrides,
  };
}

const SPRING = record({ ad_id: 'ad_a_1', name: 'Spring offer' });
const WINTER = record({
  ad_id: 'ad_a_2',
  name: 'Winter offer',
  state: 'paused',
  kind: 'video',
  campaign_id: 'campaign_demo_2',
  campaign_name: 'Winter campaign',
  media_ref: 'media_demo_2',
  numbers: {
    times_shown: 0,
    clicks: 0,
    click_rate: 0,
    results: 0,
    reconciled_at: null,
  },
});
const VIDEO = record({
  ad_id: 'ad_a_3',
  name: 'Video test',
  platform: 'Ad network two',
  account_id: 'account_demo_2',
  account_name: 'Second account',
  kind: 'video',
  media_ref: null,
  numbers: null,
});
const OTHER_COMPANY = record({
  ad_id: 'ad_b_1',
  company_id: 'company_demo_b',
  name: 'Other company ad',
});

const VIEWS: AdView[] = adsForCompany([SPRING, WINTER, VIDEO, OTHER_COMPANY], 'company_demo_a');

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>([
    [TOKEN_A, { company_id: 'company_demo_a', owner_id: 'owner_demo_a', role: 'owner', expires_at: '2026-12-23T13:00:00Z', app_on: true }],
    [TOKEN_B, { company_id: 'company_demo_b', owner_id: 'owner_demo_b', role: 'owner', expires_at: '2026-12-23T13:00:00Z', app_on: true }],
  ]);

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function makeSource(records: AdRecord[] = [SPRING, WINTER, VIDEO, OTHER_COMPANY], unlinked: string[] = ['Ad network two']) {
  const calls: string[] = [];
  return {
    calls,
    source: {
      async listCompanyAds(companyId: string) {
        calls.push(companyId);
        return { ads: records, unlinked_platforms: unlinked };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// F78-A2 — only this company's stored ads; filters; no numbers yet.
// ---------------------------------------------------------------------------

test('F78-A2: a source with two companies yields only the signed-in company\'s ads, without its company field', () => {
  const views = adsForCompany([SPRING, OTHER_COMPANY, WINTER, VIDEO], 'company_demo_a');
  assert.deepEqual(views.map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_2', 'ad_a_3']);
  assert.equal(views.some((ad) => ad.ad_id === 'ad_b_1'), false);
  for (const view of views) {
    assert.equal('company_id' in view, false);
  }
  assert.deepEqual(adsForCompany([SPRING, OTHER_COMPANY], 'company_demo_b').map((ad) => ad.ad_id), ['ad_b_1']);
  assert.deepEqual(adsForCompany([SPRING], 'company_demo_c'), []);
});

test('F78-A2: search, state, account, campaign and kind each filter the company\'s ads', () => {
  assert.deepEqual(filterAds(VIEWS).map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_2', 'ad_a_3']);
  assert.deepEqual(filterAds(VIEWS, { search: 'winter' }).map((ad) => ad.ad_id), ['ad_a_2']);
  assert.deepEqual(filterAds(VIEWS, { search: 'AD NETWORK TWO' }).map((ad) => ad.ad_id), ['ad_a_3']);
  assert.deepEqual(filterAds(VIEWS, { search: 'main account' }).map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_2']);
  assert.deepEqual(filterAds(VIEWS, { state: 'paused' }).map((ad) => ad.ad_id), ['ad_a_2']);
  assert.deepEqual(filterAds(VIEWS, { state: 'on' }).map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_3']);
  assert.deepEqual(filterAds(VIEWS, { state: ALL_FILTER }).map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_2', 'ad_a_3']);
  assert.deepEqual(filterAds(VIEWS, { accountId: 'account_demo_1' }).map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_2']);
  assert.deepEqual(filterAds(VIEWS, { campaignId: 'campaign_demo_1' }).map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_3']);
  assert.deepEqual(filterAds(VIEWS, { kind: 'video' }).map((ad) => ad.ad_id), ['ad_a_2', 'ad_a_3']);
  assert.deepEqual(filterAds(VIEWS, { kind: 'image' }).map((ad) => ad.ad_id), ['ad_a_1']);
  assert.deepEqual(
    filterAds(VIEWS, {
      search: 'spring',
      state: 'on',
      accountId: 'account_demo_1',
      campaignId: 'campaign_demo_1',
      kind: 'image',
    }).map((ad) => ad.ad_id),
    ['ad_a_1'],
  );
  assert.deepEqual(filterAds(VIEWS, { search: 'nothing matches this' }), []);

  assert.deepEqual(adAccountOptions(VIEWS), [
    { id: 'account_demo_1', label: 'Main account' },
    { id: 'account_demo_2', label: 'Second account' },
  ]);
  assert.deepEqual(adCampaignOptions(VIEWS), [
    { id: 'campaign_demo_1', label: 'Spring campaign' },
    { id: 'campaign_demo_2', label: 'Winter campaign' },
  ]);
  assert.deepEqual(adKindOptions(VIEWS), [
    { value: 'image', label: AD_KIND_LABELS.image },
    { value: 'video', label: AD_KIND_LABELS.video },
  ]);
  assert.deepEqual(adKindOptions([SPRING]), [{ value: 'image', label: 'Image' }]);
});

test('F78-A2: unreconciled zeros say "no numbers yet"; a reconciled zero is a real zero; missing figures say "not counted"', () => {
  assert.equal(hasReconciledNumbers(SPRING), true);
  assert.equal(hasReconciledNumbers(WINTER), false, 'zeros without a reconciliation time are not real numbers');
  assert.equal(hasReconciledNumbers(VIDEO), false);
  assert.equal(hasReconciledNumbers({ numbers: null }), false);
  assert.equal(NO_NUMBERS_YET, 'no numbers yet');

  const springLines = adNumberLines(SPRING);
  assert.ok(springLines);
  assert.deepEqual(
    springLines.map((line) => [line.label, line.value]),
    [
      ['Times shown', '1200'],
      ['Clicks', '48'],
      ['Click rate', '4%'],
      ['Results', '3'],
    ],
  );
  assert.equal(reconciledDate(SPRING), RECONCILED_AT);
  assert.equal(adNumberLines(WINTER), null);
  assert.equal(adNumberLines(VIDEO), null);
  assert.equal(reconciledDate(WINTER), null);

  const zerosReconciled = record({
    ad_id: 'ad_zero',
    numbers: { times_shown: 0, clicks: 0, click_rate: 0, results: 0, reconciled_at: RECONCILED_AT },
  });
  assert.equal(hasReconciledNumbers(zerosReconciled), true);
  assert.deepEqual(
    adNumberLines(zerosReconciled)?.map((line) => line.value),
    ['0', '0', '0%', '0'],
  );

  const partial = record({
    ad_id: 'ad_partial',
    numbers: { times_shown: 10, clicks: null, click_rate: 'not counted', results: 1, reconciled_at: RECONCILED_AT },
  });
  assert.equal(hasReconciledNumbers(partial), true);
  assert.deepEqual(
    adNumberLines(partial)?.map((line) => [line.metric, line.value]),
    [
      ['times_shown', '10'],
      ['clicks', 'not counted'],
      ['click_rate', 'not counted'],
      ['results', '1'],
    ],
  );
});

test('F78-A2: the picker draws stored ads with filters, numbers, unlinked line and no sideways layout at 390', () => {
  const html = renderToStaticMarkup(
    createElement(AdPicker, { open: true, ads: VIEWS, unlinkedPlatforms: ['Ad network two'] }),
  );
  assert.ok(html.includes('Pick ads'));
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.ok(html.includes('aria-label="Search ads"'));
  assert.ok(html.includes('placeholder="Search ads"'));
  assert.ok(html.includes('>All</button>'));
  assert.ok(html.includes('>On</button>'));
  assert.ok(html.includes('>Paused</button>'));
  assert.ok(html.includes('aria-label="Account"'));
  assert.ok(html.includes('aria-label="Campaign"'));
  assert.ok(html.includes('aria-label="Kind"'));
  assert.ok(html.includes('All accounts') && html.includes('All campaigns') && html.includes('All kinds'));
  assert.ok(html.includes('aria-label="Refresh ads"'));
  assert.ok(html.includes('aria-label="Close ad picker"'));
  assert.ok(html.includes('>Cancel</button>'));
  assert.ok(html.includes('>Use</button>'));

  assert.ok(html.includes('Spring offer'));
  assert.ok(html.includes('Winter offer'));
  assert.ok(html.includes('Video test'));
  assert.equal(html.includes('Other company ad'), false, 'another company\'s ad is not drawn');
  assert.ok(html.includes('Ad network one'));
  assert.ok(html.includes('Ad network two'));
  assert.ok(html.includes(`>${AD_STATE_LABELS.on}<`));
  assert.ok(html.includes(`>${AD_STATE_LABELS.paused}<`));
  assert.ok(html.includes('aria-label="Select Spring offer"'));
  assert.ok(html.includes('aria-label="Select Winter offer"'));
  assert.ok(html.includes('data-ad-id="ad_a_1"'));
  assert.ok(html.includes('data-ad-id="ad_a_2"'));
  assert.ok(html.includes('data-ad-id="ad_a_3"'));
  assert.ok(html.includes('aria-label="Spring offer picture"'));
  assert.ok(html.includes('aria-label="Winter offer video still"'));

  // Spring has reconciled numbers; Winter's stored zeros without a reconciliation are not shown as zeros.
  const springStart = html.indexOf('data-ad-id="ad_a_1"');
  const winterStart = html.indexOf('data-ad-id="ad_a_2"');
  const videoStart = html.indexOf('data-ad-id="ad_a_3"');
  const springPart = html.slice(springStart, winterStart);
  const winterPart = html.slice(winterStart, videoStart);
  assert.ok(springPart.includes('data-number-state="reconciled"'));
  assert.ok(springPart.includes('Times shown') && springPart.includes('1200'));
  assert.ok(springPart.includes('Click rate') && springPart.includes('4%'));
  assert.ok(springPart.includes(`Last reconciled ${RECONCILED_AT}`));
  assert.ok(winterPart.includes('data-number-state="none"'));
  assert.ok(winterPart.includes(NO_NUMBERS_YET));
  assert.ok(!winterPart.includes('Times shown'), 'no fake zero figures for an unreconciled ad');
  assert.ok(winterPart.includes(`>${AD_STATE_LABELS.paused}<`));

  assert.ok(html.includes('Ad network two is not linked yet.'));
  assert.ok(html.includes(`href="${CONNECTIONS_HREF}"`));
  assert.ok(html.includes('>Connections</a>'));

  // Two columns at phone width, five on a wide screen, no fixed starting width
  // that could push the window sideways.
  assert.equal(AD_GRID_CLASS, 'fs-ad-grid');
  assert.ok(html.includes(`class="${AD_GRID_CLASS}"`));
  assert.ok(html.includes('data-ad-grid'));
  assert.ok(AD_PICKER_CSS.includes('repeat(2, minmax(0, 1fr))'));
  assert.ok(AD_PICKER_CSS.includes('@media (min-width: 768px)'));
  assert.ok(AD_PICKER_CSS.includes('repeat(5, minmax(0, 1fr))'));
  assert.ok(AD_PICKER_CSS.includes('min-width: 0'));
  assert.equal(AD_PICKER_CSS.includes('overflow-x'), false);
  // The four numbers show on hover or focus; touch screens always show them.
  assert.ok(AD_PICKER_CSS.includes(`${AD_GRID_CLASS} [data-ad-id]:hover [data-ad-numbers]`));
  assert.ok(AD_PICKER_CSS.includes(`${AD_GRID_CLASS} [data-ad-id]:focus-within [data-ad-numbers]`));
  assert.ok(AD_PICKER_CSS.includes('@media (hover: none)'));
  assert.equal(CONNECTIONS_HREF, '/brain?tab=connections');
  assert.ok(html.includes('max-width:min(1140px, calc(100vw - 2 * var(--fs-space-lg)))'));

  const closed = renderToStaticMarkup(createElement(AdPicker, { open: false, ads: VIEWS }));
  assert.equal(closed, '');
});

test('F78-A2: no ads and no matches show a plain empty state', () => {
  const none = renderToStaticMarkup(
    createElement(AdPicker, { open: true, ads: [], unlinkedPlatforms: [] }),
  );
  assert.ok(none.includes('No ads yet.'));
  assert.ok(none.includes('Ads show here after the engine reads the stored ad records for this company.'));
});

// ---------------------------------------------------------------------------
// F78-A3 — choosing makes a chip and a message reference; nothing is sent.
// ---------------------------------------------------------------------------

test('F78-A3: the chosen ad gives its name as a chip and its reference in the message, with no send', () => {
  const springView = VIEWS[0];
  assert.deepEqual(adChipFor(springView), {
    ad_id: 'ad_a_1',
    label: 'Spring offer',
    reference: 'ad:ad_a_1',
  });
  assert.equal(adReferenceFor(springView), 'ad:ad_a_1');

  const selection = adSelection([springView, VIEWS[1]]);
  assert.deepEqual(selection.chips.map((chip) => chip.label), ['Spring offer', 'Winter offer']);
  assert.deepEqual(selection.references, ['ad:ad_a_1', 'ad:ad_a_2']);
  assert.equal(selection.ads.length, 2);

  const message = messageWithAdReferences('Make a page from this ad', [springView]);
  assert.ok(message.startsWith('Make a page from this ad'));
  assert.ok(message.endsWith('ad:ad_a_1'));
  assert.equal(messageWithAdReferences(message, [springView]), message, 'a reference is never added twice');
  assert.equal(messageWithAdReferences('Two ads', [springView, VIEWS[1]]), 'Two ads ad:ad_a_1 ad:ad_a_2');
  assert.equal(messageWithAdReferences('', [springView]), 'ad:ad_a_1');

  // Ticking supports one ad or several, as the host allows.
  assert.deepEqual(toggleAdSelection([], 'ad_a_1'), ['ad_a_1']);
  assert.deepEqual(toggleAdSelection(['ad_a_1'], 'ad_a_1'), []);
  assert.deepEqual(toggleAdSelection(['ad_a_1'], 'ad_a_2'), ['ad_a_1', 'ad_a_2']);
  assert.deepEqual(toggleAdSelection(['ad_a_1'], 'ad_a_2', false), ['ad_a_2']);
  assert.deepEqual(toggleAdSelection(['ad_a_2'], 'ad_a_2', false), []);
});

test('F78-A3: the picker calls no API on its own; it only loads ads from /api/ads', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const saved = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ ok: true, ads: VIEWS, unlinked_platforms: ['Ad network two'] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const loaded = await defaultLoadAds();
    assert.deepEqual(loaded.ads.map((ad) => ad.ad_id), ['ad_a_1', 'ad_a_2', 'ad_a_3']);
    assert.deepEqual(loaded.unlinked_platforms, ['Ad network two']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/ads');
    assert.equal(calls[0].init?.method, 'GET');
    assert.equal(calls[0].init?.credentials, 'same-origin');
    assert.equal(calls[0].url.startsWith('http'), false, 'no ad platform or outside address is called');
    assert.deepEqual(parseAdsApiResponse({ ok: true, ads: VIEWS, unlinked_platforms: [] })?.ads.length, 3);
    assert.equal(parseAdsApiResponse({ ok: true, ads: [{ nope: true }], unlinked_platforms: [] }), null);
  } finally {
    globalThis.fetch = saved;
  }
});

test('F78-A3: the picker source and ads library name no outside address', () => {
  const pickerSource = readFileSync(join(webRoot, 'src/components/picker/AdPicker.tsx'), 'utf8');
  const adsSource = readFileSync(join(webRoot, 'src/lib/ads.ts'), 'utf8');
  const routeSource = readFileSync(join(webRoot, 'src/app/api/ads/route.ts'), 'utf8');
  assert.equal(/\bfetch\s*\(/.test(pickerSource), false, 'the picker delegates loading to the ads module');
  assert.equal(/https?:\/\//.test(pickerSource), false);
  assert.equal(/https?:\/\//.test(adsSource), false);
  assert.equal(/\bfetch\s*\(/.test(routeSource), false, 'the ads route makes no ad platform call');
  assert.equal(/https?:\/\//.test(routeSource), false);
  assert.ok(adsSource.includes("'/api/ads'"));
  assert.ok(routeSource.includes('listCompanyAds'));
});

// ---------------------------------------------------------------------------
// F78-A4 — focus trap, Escape, focus return, two columns at 390.
// ---------------------------------------------------------------------------

test('F78-A4: Tab stays inside the window, Escape closes, and closing returns focus to its opener', () => {
  assert.equal(nextTrapIndex(0, 3, false), 1);
  assert.equal(nextTrapIndex(1, 3, false), 2);
  assert.equal(nextTrapIndex(2, 3, false), 0, 'Tab on the last wraps to the first');
  assert.equal(nextTrapIndex(0, 3, true), 2, 'Shift+Tab on the first wraps to the last');
  assert.equal(nextTrapIndex(2, 3, true), 1);
  assert.equal(nextTrapIndex(-1, 3, false), 0, 'focus outside enters at the first');
  assert.equal(nextTrapIndex(-1, 3, true), 2, 'Shift+Tab from outside enters at the last');
  assert.equal(nextTrapIndex(0, 0, false), -1);

  const focused: number[] = [];
  let closed = 0;
  let prevented = 0;
  const context = {
    activeIndex: 3,
    itemCount: 4,
    focusItem: (index: number) => focused.push(index),
    close: () => {
      closed += 1;
    },
  };
  const event = (key: string, shiftKey = false) => ({
    key,
    shiftKey,
    preventDefault: () => {
      prevented += 1;
    },
  });

  assert.equal(handleDialogKey(event('Tab'), context), 'trapped');
  assert.deepEqual(focused, [0], 'Tab on the last control moves to the first');
  assert.equal(prevented, 1);

  assert.equal(handleDialogKey(event('Tab', true), { ...context, activeIndex: 0 }), 'trapped');
  assert.deepEqual(focused, [0, 3], 'Shift+Tab on the first moves to the last');

  assert.equal(handleDialogKey(event('Tab'), { ...context, activeIndex: 1 }), 'trapped');
  assert.deepEqual(focused, [0, 3, 2]);

  assert.equal(handleDialogKey(event('Escape'), context), 'closed');
  assert.equal(closed, 1);
  assert.equal(prevented, 4);

  assert.equal(handleDialogKey(event('a'), context), 'none');
  assert.equal(closed, 1);
  assert.equal(prevented, 4);

  let openerFocused = 0;
  let activeFocused = 0;
  const opener = { focus: () => { openerFocused += 1; } };
  const active = { focus: () => { activeFocused += 1; } };
  assert.equal(resolveOpener({ current: opener }, active), opener);
  assert.equal(resolveOpener(opener, active), opener);
  assert.equal(resolveOpener(null, active), active);
  assert.equal(resolveOpener(undefined, null), null);
  restoreFocus(opener);
  restoreFocus(null);
  restoreFocus(undefined);
  assert.equal(openerFocused, 1);
  assert.equal(activeFocused, 0);
  assert.ok(FOCUSABLE_SELECTOR.includes('button:not([disabled])'));
  assert.ok(FOCUSABLE_SELECTOR.includes('input:not([disabled])'));
  assert.ok(FOCUSABLE_SELECTOR.includes('select:not([disabled])'));
});

test('F78-A4: the dialog is labelled, modal, and its grid is two columns on a phone without sideways overflow', () => {
  const props: AdPickerProps = { open: true, ads: VIEWS };
  const html = renderToStaticMarkup(createElement(AdPicker, props));
  assert.ok(html.includes('aria-labelledby='));
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.ok(html.includes('fs-window-overlay'));
  assert.ok(html.includes('max-width:min(1140px, calc(100vw - 2 * var(--fs-space-lg)))'));
  assert.ok(html.includes('fs-ad-grid'));
  // The search box is inside the dialog and the focus trap keeps keyboard use
  // inside it; closing resolves the control that was focused when it opened.
  assert.ok(html.includes('aria-label="Search ads"'));
  assert.ok(html.indexOf('role="dialog"') < html.indexOf('aria-label="Search ads"'));
  assert.ok(AD_PICKER_CSS.includes('repeat(2, minmax(0, 1fr))'));
  assert.ok(AD_PICKER_CSS.includes('minmax(0, 1fr)'));
  assert.equal(AD_PICKER_CSS.includes('vw'), false, 'the columns never depend on a fixed width');
});

// ---------------------------------------------------------------------------
// F78-A5 — the ads route refuses a caller who is not signed in; no ad platform
// call is made from the app.
// ---------------------------------------------------------------------------

async function readBody(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

test('F78-A5: the ads route refuses an anonymous or invalid caller before reading any ad record', async () => {
  const verifier = new StandInVerifier();
  const { calls, source } = makeSource();
  const noDeps = makeAdsRoute(() => null);
  const anonymous = await noDeps.GET(new Request(`${APP}/api/ads`));
  assert.equal(anonymous.status, 401);
  const anonBody = await readBody(anonymous);
  assert.equal(anonBody?.refusal, 'no_session');
  assert.equal(anonBody?.company_id, undefined);
  assert.equal(anonymous.headers.get('set-cookie'), null);
  assert.deepEqual(calls, []);

  // The production route export also refuses an anonymous caller with no env.
  const exported = await GET(new Request(`${APP}/api/ads`));
  assert.equal(exported.status, 401);
  assert.equal((await readBody(exported))?.refusal, 'no_session');

  const route = makeAdsRoute(() => ({ verifier, source }));
  const badToken = await route.GET(new Request(`${APP}/api/ads`, { headers: { 'x-ufa-session': 'not-a-token' } }));
  assert.equal(badToken.status, 401);
  assert.equal((await readBody(badToken))?.refusal, 'invalid_session');
  assert.deepEqual(calls, []);

  const badCookie = await route.GET(
    new Request(`${APP}/api/ads`, {
      headers: {
        cookie: `ufa_session=${Buffer.from(JSON.stringify({ access_token: 'bad-cookie-token' })).toString('base64url')}`,
      },
    }),
  );
  assert.equal(badCookie.status, 401);
  assert.deepEqual(calls, [], 'no stored record is read for a refused caller');

  // Inside a frame no cookie is read: a framed caller needs the session header.
  const framedCookie = await route.GET(
    new Request(`${APP}/api/ads`, {
      headers: {
        'x-fs-frame': '1',
        cookie: `ufa_session=${Buffer.from(JSON.stringify({ access_token: TOKEN_A })).toString('base64url')}`,
      },
    }),
  );
  assert.equal(framedCookie.status, 401);
  assert.equal((await readBody(framedCookie))?.refusal, 'no_session');
  assert.deepEqual(calls, [], 'a framed cookie is never used and reads no record');

  // F109-A4: a session that was live when its company was frozen reads no ad.
  verifier.tokens.set(TOKEN_B, { ...verifier.tokens.get(TOKEN_B)!, app_on: false });
  const frozen = await route.GET(new Request(`${APP}/api/ads`, { headers: { 'x-ufa-session': TOKEN_B } }));
  assert.equal(frozen.status, 404);
  assert.deepEqual(calls, [], 'a frozen company reads no record');

  const noAuth = makeAdsRoute(() => null);
  const tokenNoDeps = await noAuth.GET(
    new Request(`${APP}/api/ads`, { headers: { 'x-ufa-session': TOKEN_A } }),
  );
  assert.equal(tokenNoDeps.status, 503);
});

test('F65-A1: the ads route answers not found for a company whose app is off', async () => {
  const verifier = new StandInVerifier();
  verifier.tokens.get(TOKEN_A)!.app_on = false;
  const { calls, source } = makeSource();
  const response = await makeAdsRoute(() => ({ verifier, source })).GET(
    new Request(`${APP}/api/ads`, { headers: { 'x-ufa-session': TOKEN_A } }),
  );
  assert.equal(response.status, 404);
  assert.deepEqual(calls, [], 'no stored record is read');
});

test('F78-A5: a signed-in caller gets only their company\'s ads, from stored records, and no ad platform is called', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('the ads route must not call an ad platform');
  }) as typeof fetch;
  try {
    const verifier = new StandInVerifier();
    const { calls, source } = makeSource();
    const route = makeAdsRoute(() => ({ verifier, source }));

    const response = await route.GET(
      new Request(`${APP}/api/ads?company_id=company_demo_b`, {
        headers: { 'x-ufa-session': TOKEN_A },
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(calls, ['company_demo_a'], 'the company comes from the verified session, never the query');
    assert.equal(fetchCalls, 0, 'the route makes no outside call');

    const json = await readBody(response);
    assert.equal(json?.ok, true);
    assert.deepEqual(
      ((json?.ads as AdView[]) ?? []).map((ad) => ad.ad_id),
      ['ad_a_1', 'ad_a_2', 'ad_a_3'],
    );
    assert.equal(JSON.stringify(json).includes('ad_b_1'), false, 'another company\'s ad never appears');
    assert.equal(JSON.stringify(json).includes('company_id'), false, 'the company field is dropped');
    assert.deepEqual(json?.unlinked_platforms, ['Ad network two']);

    // Cookie sessions from the top page work as well, and use only their own company.
    const cookieResponse = await route.GET(
      new Request(`${APP}/api/ads`, {
        headers: {
          cookie: `ufa_session=${Buffer.from(JSON.stringify({ access_token: TOKEN_B })).toString('base64url')}`,
        },
      }),
    );
    assert.equal(cookieResponse.status, 200);
    assert.deepEqual(calls, ['company_demo_a', 'company_demo_b']);
    const cookieJson = await readBody(cookieResponse);
    assert.deepEqual(
      ((cookieJson?.ads as AdView[]) ?? []).map((ad) => ad.ad_id),
      ['ad_b_1'],
    );
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('F78-A5: a failing or malformed stored-records source returns a plain refusal and no company data', async () => {
  const verifier = new StandInVerifier();
  const failing = makeAdsRoute(() => ({
    verifier,
    source: {
      async listCompanyAds() {
        throw new Error('database unavailable');
      },
    },
  }));
  const failed = await failing.GET(new Request(`${APP}/api/ads`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(failed.status, 503);
  const failedBody = await readBody(failed);
  assert.equal(failedBody?.ok, false);
  assert.equal(failedBody?.refusal, 'ads_unavailable');
  assert.equal('ads' in (failedBody ?? {}), false);

  const malformed = makeAdsRoute(() => ({
    verifier,
    source: {
      async listCompanyAds() {
        return { ads: [{ ad_id: 'broken' }], unlinked_platforms: [] } as never;
      },
    },
  }));
  const bad = await malformed.GET(new Request(`${APP}/api/ads`, { headers: { 'x-ufa-session': TOKEN_A } }));
  assert.equal(bad.status, 502);
  const badBody = await readBody(bad);
  assert.equal(badBody?.refusal, 'ads_unreadable');
  assert.equal('company_id' in (badBody ?? {}), false);
});

test('F78-A5: default loaders never leave the app\'s own address, and failures say so in words', async () => {
  const saved = globalThis.fetch;
  const calls: string[] = [];
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ ok: false, message: 'Ads are not available right now.' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await assert.rejects(defaultLoadAds(), /Ads are not available right now\./);
    assert.deepEqual(calls, ['/api/ads']);
    assert.equal(currentAdsSource(), null, 'no ad platform source is connected by default');
  } finally {
    globalThis.fetch = saved;
  }
});
