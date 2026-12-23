import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  FIRST_CAMPAIGN_LINE,
  HOME_HEADING,
  findStarter,
  findWay,
  homeReducer,
  initialHomeState,
} from '../../src/lib/starters';
import type { AdView } from '../../src/lib/ads';
import type { PageCaller } from '../../src/components/more/server';
import {
  HomeScreen,
  type AdPickerChoice,
} from '../../src/components/home/HomeScreen';
import { HomeHost } from '../../src/components/home/HomeHost';
import { AdPicker } from '../../src/components/picker/AdPicker';
import {
  hasCampaignForCaller,
  type CampaignPresenceClient,
} from '../../src/components/home/campaign-presence';
import HomePage from '../../src/app/page';

type FakeRow = Record<string, string>;

type FakeQuery = {
  select(columns: string): FakeQuery;
  eq(column: string, value: string): FakeQuery;
  limit(count: number): Promise<{ data: FakeRow[] | null; error: unknown }>;
};

function fakeRecordsClient(rows: FakeRow[], error: unknown = null) {
  const calls: string[] = [];
  const filters: Record<string, string> = {};
  const query: FakeQuery = {
    select(columns) {
      calls.push(`select:${columns}`);
      return query;
    },
    eq(column, value) {
      filters[column] = value;
      calls.push(`eq:${column}=${value}`);
      return query;
    },
    limit(count) {
      calls.push(`limit:${count}`);
      const data = rows.filter((row) => Object.entries(filters).every(([column, value]) => row[column] === value));
      return Promise.resolve({ data: error ? null : data, error });
    },
  };
  const client = {
    schema(name: string) {
      calls.push(`schema:${name}`);
      return client;
    },
    from(table: string) {
      calls.push(`from:${table}`);
      return query;
    },
  } as unknown as CampaignPresenceClient;
  return { client, calls };
}

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';

function ownerOf(company: string): PageCaller {
  return {
    state: 'ok',
    company_id: company,
    user_id: '33333333-3333-4333-8333-333333333333',
    role: 'owner',
  };
}

type PageElement = React.ReactElement<{
  fallback: React.ReactElement<Record<string, unknown>>;
  children: React.ReactElement<{ load?: () => Promise<boolean> }>;
}>;

type HomeWithCampaignFn = (
  props?: { load?: () => Promise<boolean> },
) => Promise<React.ReactElement<{ has_campaign?: boolean }>>;

// ---------------------------------------------------------------------------
// ICC-5 — the root page mounts the ad picker so "From one of my ads" opens it.
// ---------------------------------------------------------------------------

test('ICC-5: the Home host mounts the real ad picker when the ad way opens it', () => {
  const adWay = findWay(findStarter('make_page'), 'from_ad');
  assert.ok(adWay?.opens_ad_picker);
  const openState = homeReducer(
    homeReducer(initialHomeState(), { type: 'select_starter', id: 'make_page' }),
    { type: 'select_way', id: 'from_ad' },
  );
  assert.equal(openState.ad_picker_open, true);

  const openHtml = renderToStaticMarkup(
    createElement(HomeHost, { initial_state: openState, linked_tools: { ad_accounts: true } }),
  );
  assert.ok(openHtml.includes('Pick ads'));
  assert.ok(openHtml.includes('data-ad-picker'));
  assert.ok(openHtml.includes('role="dialog"'));

  const closedHtml = renderToStaticMarkup(createElement(HomeHost, {}));
  assert.ok(!closedHtml.includes('Pick ads'));
  assert.ok(closedHtml.includes('data-slot="ad-picker"'));
});

test('ICC-5: the Home host maps the picker close and chosen-ad callbacks', () => {
  const host = HomeHost({});
  assert.equal(host.type, HomeScreen);
  const ad = { ad_id: 'ad_spring', name: 'Spring Offer Ad' } as unknown as AdView;
  const picked: AdPickerChoice[] = [];
  let closed = 0;
  const node = host.props.ad_picker!({
    open: true,
    onClose: () => {
      closed += 1;
    },
    onPick: (choice: AdPickerChoice) => picked.push(choice),
  }) as React.ReactElement<{
    open: boolean;
    onUse: (ads: AdView[]) => void;
    onClose: (reason: string) => void;
  }>;
  assert.equal(node.type, AdPicker);
  assert.equal(node.props.open, true);
  node.props.onUse([ad]);
  node.props.onUse([]);
  assert.deepEqual(picked, [
    { name: 'Spring Offer Ad', ad_id: 'ad_spring' },
    { name: '', ad_id: undefined },
  ]);
  node.props.onClose('escape');
  assert.equal(closed, 1);
});

test('ICC-5: the root page renders the Home host, not a bare HomeScreen', () => {
  const page = HomePage() as PageElement;
  assert.equal(page.type, React.Suspense);
  assert.equal(page.props.fallback.type, HomeHost);
  const html = renderToStaticMarkup(page.props.fallback);
  assert.ok(html.includes(HOME_HEADING));
  assert.ok(html.includes('data-slot="ad-picker"'));
});

// ---------------------------------------------------------------------------
// ICC-8 — the root page server-loads the company's campaign presence.
// ---------------------------------------------------------------------------

test("ICC-8: campaign presence reads only the signed-in company's campaign records", async () => {
  const rows: FakeRow[] = [
    { client_id: COMPANY_A, kind: 'campaign', record_id: 'run_a' },
    { client_id: COMPANY_B, kind: 'campaign', record_id: 'run_b' },
    { client_id: COMPANY_A, kind: 'page_revision', record_id: 'page_a' },
  ];

  const a = fakeRecordsClient(rows);
  assert.equal(await hasCampaignForCaller(ownerOf(COMPANY_A), a.client), true);
  assert.deepEqual(a.calls, [
    'schema:ufa',
    'from:records',
    'select:record_id',
    `eq:client_id=${COMPANY_A}`,
    'eq:kind=campaign',
    'limit:1',
  ]);

  const b = fakeRecordsClient(rows.filter((row) => row.kind === 'campaign'));
  assert.equal(await hasCampaignForCaller(ownerOf(COMPANY_B), b.client), true);

  const other = fakeRecordsClient(rows);
  assert.equal(
    await hasCampaignForCaller(ownerOf('44444444-4444-4444-8444-444444444444'), other.client),
    false,
    "another company's campaigns are not counted",
  );

  const onlyPages = fakeRecordsClient(rows.filter((row) => row.kind !== 'campaign'));
  assert.equal(await hasCampaignForCaller(ownerOf(COMPANY_A), onlyPages.client), false);

  for (const caller of [{ state: 'refused' as const }, { state: 'unverified' as const }]) {
    const skipped = fakeRecordsClient(rows);
    assert.equal(await hasCampaignForCaller(caller, skipped.client), false);
    assert.deepEqual(skipped.calls, [], 'no records are read without a verified session');
  }
  assert.equal(await hasCampaignForCaller(ownerOf(COMPANY_A), null), false);

  const failed = fakeRecordsClient(rows, { message: 'records table missing' });
  assert.equal(await hasCampaignForCaller(ownerOf(COMPANY_A), failed.client), false);
});

test('ICC-8: the root page passes the loaded has_campaign to HomeScreen', async () => {
  const page = HomePage() as PageElement;
  assert.equal(page.type, React.Suspense);
  const fallbackHtml = renderToStaticMarkup(page.props.fallback);
  assert.ok(fallbackHtml.includes(FIRST_CAMPAIGN_LINE), 'safe default while campaign presence loads');

  const loadHome = page.props.children.type as unknown as HomeWithCampaignFn;

  const withCampaign = await loadHome({ load: async () => true });
  assert.equal(withCampaign.type, HomeHost);
  assert.equal(withCampaign.props.has_campaign, true);
  const withHtml = renderToStaticMarkup(withCampaign);
  assert.ok(withHtml.includes(HOME_HEADING));
  assert.ok(!withHtml.includes(FIRST_CAMPAIGN_LINE), 'no first-campaign line when the company has a campaign');

  const withoutCampaign = await loadHome({ load: async () => false });
  assert.equal(withoutCampaign.props.has_campaign, false);
  const withoutHtml = renderToStaticMarkup(withoutCampaign);
  assert.ok(withoutHtml.includes(FIRST_CAMPAIGN_LINE));

  const unloaded = await loadHome({});
  assert.equal(unloaded.props.has_campaign, false, 'no session or a read failure keeps the safe default');
});
