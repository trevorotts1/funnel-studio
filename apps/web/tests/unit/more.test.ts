import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AppFrame } from '../../src/components/frame/AppFrame';
import { AdsScreen } from '../../src/components/more/AdsScreen';
import { AlertsScreen } from '../../src/components/more/AlertsScreen';
import { HelpScreen } from '../../src/components/more/HelpScreen';
import { IdeasScreen } from '../../src/components/more/IdeasScreen';
import { SettingsScreen } from '../../src/components/more/SettingsScreen';
import { TeamScreen } from '../../src/components/more/TeamScreen';
import {
  ADS_ROUTE,
  AD_STATE_LABELS,
  EMPTY_TEAM_VIEW,
  HELP_SECTIONS,
  TEAM_DOORS,
  adNumberLines,
  adReconciledAt,
  formatStoredTime,
  groupAdsByCampaign,
  loadAds,
  normalizeAlertRecords,
  normalizeIdeaRecords,
  normalizeTeamRecord,
  parseAdsAnswer,
  useIdea,
  type AdView,
} from '../../src/components/more/model';
import {
  connectMoreSource,
  loadAlertsForCaller,
  loadIdeasForCaller,
  loadTeamForCaller,
  type MoreSource,
  type PageCaller,
} from '../../src/components/more/server';
import { MORE_CSS } from '../../src/components/more/styles';
import { SETUP_STEP_COUNT } from '../../src/lib/setup';
import type { ScreenPart } from '../../src/lib/parts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const srcDir = join(webRoot, 'src');

const COMPANY_A = 'company_a';
const COMPANY_B = 'company_b';
const CALLER_A: PageCaller = { state: 'ok', company_id: COMPANY_A, user_id: 'user_a', role: 'owner' };
const CALLER_B: PageCaller = { state: 'ok', company_id: COMPANY_B, user_id: 'user_b', role: 'member' };
const UNVERIFIED: PageCaller = { state: 'unverified' };
const REFUSED: PageCaller = { state: 'refused' };

function ad(over: Partial<AdView> = {}): AdView {
  return {
    ad_id: 'ad_1',
    name: 'Free class ad',
    platform: 'Example Ads',
    state: 'on',
    kind: 'image',
    account_id: 'acct_1',
    account_name: 'Main account',
    campaign_id: 'camp_1',
    campaign_name: 'Evening class',
    media_ref: null,
    numbers: null,
    ...over,
  };
}

const AD_A1 = ad({
  ad_id: 'ad_a1',
  name: 'Evening class, short',
  campaign_id: 'camp_2',
  campaign_name: 'Evening class',
  state: 'on',
  numbers: {
    times_shown: 120,
    clicks: 0,
    click_rate: 'not counted',
    results: null,
    reconciled_at: '2026-12-23T09:30:00Z',
  },
});
const AD_A2 = ad({
  ad_id: 'ad_a2',
  name: 'Authors workshop, paused',
  campaign_id: 'camp_1',
  campaign_name: 'Authors workshop',
  state: 'paused',
  numbers: null,
});
const AD_A3 = ad({
  ad_id: 'ad_a3',
  name: 'No reconciliation time',
  campaign_id: 'camp_2',
  campaign_name: 'Evening class',
  numbers: {
    times_shown: 5,
    clicks: 2,
    click_rate: 40,
    results: 1,
    reconciled_at: null,
  },
});

const ALERT_NEW = {
  alert_id: 'alert_new',
  company_id: COMPANY_A,
  occurred_at: '2026-12-23T09:15:00Z',
  happened: 'The page checks failed on the draft.',
  to_do: 'Ask the agent to fix the failed check.',
};
const ALERT_OLD = {
  alert_id: 'alert_old',
  company_id: COMPANY_A,
  occurred_at: '2026-12-22T08:00:00Z',
  happened: 'Spend went over the daily plan.',
  to_do: 'Pause the ad set or raise the plan.',
};
const ALERT_B = {
  alert_id: 'alert_b',
  company_id: COMPANY_B,
  occurred_at: '2026-12-23T10:00:00Z',
  happened: 'Another company alert',
  to_do: 'Never shown for company A.',
};

const IDEA_1 = {
  idea_id: 'idea_first',
  company_id: COMPANY_A,
  words: 'Move the free class above the form.',
  reason: 'Sign-ups rose when the class came first.',
};
const IDEA_2 = {
  idea_id: 'idea_second',
  company_id: COMPANY_A,
  words: 'Test a shorter headline.',
  reason: 'The headline is long on phones.',
};
const IDEA_B = {
  idea_id: 'idea_b',
  company_id: COMPANY_B,
  words: 'Another company idea',
  reason: 'Never shown for company A.',
};

const TEAM_RAW = {
  company_id: COMPANY_A,
  agent: { name: 'Your agent', line: 'Runs in the cloud for this company.' },
  doors: [
    { door: 'telegram', linked: true, state_line: 'Telegram is linked on the box.' },
    { door: 'chat', state: 'linked' },
    { door: 'claude-nine', linked: false },
  ],
};

class FakeSource implements MoreSource {
  alerts: unknown = [];
  ideas: unknown = [];
  team: unknown = null;
  snapshot: unknown = null;
  calls: string[] = [];
  fail = false;

  async readSetupSnapshot(companyId: string): Promise<unknown> {
    this.calls.push(`setup:${companyId}`);
    return this.snapshot;
  }
  async listCompanyAlerts(companyId: string): Promise<unknown> {
    this.calls.push(`alerts:${companyId}`);
    if (this.fail) throw new Error('offline');
    return this.alerts;
  }
  async listCompanyIdeas(companyId: string): Promise<unknown> {
    this.calls.push(`ideas:${companyId}`);
    if (this.fail) throw new Error('offline');
    return this.ideas;
  }
  async readCompanyTeam(companyId: string): Promise<unknown> {
    this.calls.push(`team:${companyId}`);
    if (this.fail) throw new Error('offline');
    return this.team;
  }
}

// ---------------------------------------------------------------------------
// F91-A1 — each screen shows only stored records of the signed-in company, in
// the engine's own words where the engine wrote them, with loading and empty
// states.
// ---------------------------------------------------------------------------

test('F91-A1: Ads groups this company\'s stored ads by campaign with state and reconciled numbers', async () => {
  const payload = { ok: true, ads: [AD_A1, AD_A2, AD_A3], unlinked_platforms: ['Example Video'] };
  const parsed = parseAdsAnswer(payload);
  assert.ok(parsed);
  assert.equal(parsed?.ads.length, 3);
  assert.deepEqual(parsed?.unlinked_platforms, ['Example Video']);
  assert.equal(parseAdsAnswer({ ...payload, ok: false }), null);
  assert.equal(parseAdsAnswer({ ok: true, ads: [{ ...AD_A1, secret: 'x' }], unlinked_platforms: [] }), null);

  const groups = groupAdsByCampaign([AD_A1, AD_A2, AD_A3]);
  assert.deepEqual(
    groups.map((group) => group.campaign_name),
    ['Authors workshop', 'Evening class'],
  );
  assert.deepEqual(
    groups[1].ads.map((item) => item.ad_id),
    ['ad_a1', 'ad_a3'],
    'ads keep the engine order inside a campaign',
  );

  // Numbers: a real zero shows, "not counted" stays the engine's word, and a
  // missing reconciliation time is "no numbers yet", never a zero.
  assert.equal(AD_STATE_LABELS.on, 'On');
  assert.equal(AD_STATE_LABELS.paused, 'Paused');
  assert.deepEqual(adNumberLines(AD_A1), [
    { metric: 'times_shown', label: 'Times shown', value: '120' },
    { metric: 'clicks', label: 'Clicks', value: '0' },
    { metric: 'click_rate', label: 'Click rate', value: 'not counted' },
    { metric: 'results', label: 'Results', value: 'not counted' },
  ]);
  assert.equal(adNumberLines(AD_A2), null);
  assert.equal(adNumberLines(AD_A3), null);
  assert.equal(adReconciledAt(AD_A1), '2026-12-23T09:30:00Z');
  assert.equal(adReconciledAt(AD_A3), null);
  assert.equal(formatStoredTime('2026-12-23T09:30:00Z'), '2026-12-23 09:30 UTC');

  const html = renderToStaticMarkup(
    createElement(AdsScreen, { ads: [AD_A1, AD_A2, AD_A3], unlinked_platforms: ['Example Video'] }),
  );
  assert.ok(html.includes('data-screen="ads"'));
  assert.ok(html.includes('Authors workshop'));
  assert.ok(html.includes('Evening class'));
  assert.ok(html.indexOf('Authors workshop') < html.indexOf('Evening class'));
  assert.ok(html.includes('Evening class, short'));
  assert.ok(html.includes('Authors workshop, paused'));
  assert.ok(html.includes('On') && html.includes('Paused'));
  assert.ok(html.includes('120'));
  assert.ok(html.includes('not counted'));
  assert.ok(html.includes('no numbers yet'));
  assert.ok(html.includes('Last reconciled 2026-12-23 09:30 UTC'));
  assert.ok(html.includes('Not linked yet: Example Video.'));
  assert.ok(html.includes('href="/brain?tab=connections"'));

  const loading = renderToStaticMarkup(createElement(AdsScreen, { loading: true }));
  assert.ok(loading.includes('Loading ads'));
  const failed = renderToStaticMarkup(
    createElement(AdsScreen, { ads: [], load_error: 'The ads could not be loaded.' }),
  );
  assert.ok(failed.includes('role="alert"'));
  assert.ok(failed.includes('Try again'));
  const empty = renderToStaticMarkup(createElement(AdsScreen, { ads: [] }));
  assert.ok(empty.includes('No ads yet'));

  // The route is F78's company-scoped /api/ads; the screen never calls a platform.
  const seen: Array<{ url: string; method: string | null; credentials: string | null }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), method: init?.method ?? null, credentials: init?.credentials ?? null });
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch;
  const loaded = await loadAds(fakeFetch);
  assert.equal(loaded.ads.length, 3);
  assert.equal(seen[0].url, ADS_ROUTE);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].credentials, 'same-origin');
  const refused = (async () =>
    new Response(JSON.stringify({ ok: false, message: 'A session is needed.' }), { status: 401 })) as typeof fetch;
  await assert.rejects(() => loadAds(refused), /A session is needed\./);
  const broken = (async () => new Response(JSON.stringify({ ok: true, ads: 'nope' }), { status: 200 })) as typeof fetch;
  await assert.rejects(() => loadAds(broken), /could not be loaded/);
});

test('F91-A1: Alerts shows only this company\'s stored alerts, newest first, in the engine\'s own words', () => {
  const records = normalizeAlertRecords(
    {
      alerts: [
        ALERT_OLD,
        { ...ALERT_NEW },
        ALERT_B,
        { alert_id: 'alert_bad', company_id: COMPANY_A, occurred_at: '2026-12-23T09:00:00Z', happened: 'No to-do' },
        { alert_id: 'bad id!', company_id: COMPANY_A, occurred_at: '2026-12-23T09:00:00Z', happened: 'x', to_do: 'y' },
        null,
      ],
    },
    COMPANY_A,
  );
  assert.deepEqual(
    records.map((record) => record.alert_id),
    ['alert_new', 'alert_old'],
  );
  assert.equal(records[0].happened, 'The page checks failed on the draft.');
  assert.equal(records[0].to_do, 'Ask the agent to fix the failed check.');
  assert.equal(records[0].occurred_at, '2026-12-23T09:15:00Z');

  const html = renderToStaticMarkup(createElement(AlertsScreen, { alerts: records }));
  assert.ok(html.includes('data-screen="alerts"'));
  assert.ok(html.indexOf('The page checks failed on the draft.') < html.indexOf('Spend went over the daily plan.'));
  assert.ok(html.includes('Ask the agent to fix the failed check.'));
  assert.ok(html.includes('What to do: Pause the ad set or raise the plan.'));
  assert.ok(html.includes('2026-12-23 09:15 UTC'));
  assert.equal(html.includes('Another company alert'), false);
  assert.equal(html.includes('Never shown for company A.'), false);
  assert.ok(!/<button|<input|<a href/.test(html), 'Alerts is read only');

  assert.ok(renderToStaticMarkup(createElement(AlertsScreen, { loading: true })).includes('Loading alerts'));
  assert.ok(renderToStaticMarkup(createElement(AlertsScreen, { alerts: [] })).includes('No alerts yet'));
});

test('F91-A1: Ideas keeps the engine\'s order and words, and its button fills the box without sending', () => {
  const records = normalizeIdeaRecords(
    [IDEA_1, IDEA_2, IDEA_B, { idea_id: 'idea_bad', company_id: COMPANY_A, words: 'No reason' }, null],
    COMPANY_A,
  );
  assert.deepEqual(
    records.map((record) => record.idea_id),
    ['idea_first', 'idea_second'],
    'the engine ranking order is kept',
  );
  assert.equal(records[0].words, IDEA_1.words);
  assert.equal(records[0].reason, IDEA_1.reason);

  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('no network');
  }) as typeof fetch;
  try {
    const box: string[] = [];
    const outcome = useIdea(records[0], (words) => box.push(words));
    assert.equal(outcome.delivered, true);
    assert.equal(outcome.sent, false);
    assert.equal(outcome.words, IDEA_1.words);
    assert.deepEqual(box, [IDEA_1.words], 'the idea words go into the box exactly');
    assert.equal(useIdea(records[0]).delivered, false, 'no box handler means nothing delivered');
    const throwing = useIdea(records[0], () => {
      throw new Error('box refused');
    });
    assert.equal(throwing.delivered, false);
    assert.equal(throwing.sent, false);
    assert.equal(fetchCalls, 0, 'the button sends nothing by itself');
  } finally {
    globalThis.fetch = savedFetch;
  }

  const html = renderToStaticMarkup(createElement(IdeasScreen, { ideas: records }));
  assert.ok(html.includes('data-screen="ideas"'));
  assert.ok(html.indexOf('Move the free class above the form.') < html.indexOf('Test a shorter headline.'));
  assert.ok(html.includes('Why: Sign-ups rose when the class came first.'));
  assert.equal((html.match(/>Use this idea</g) ?? []).length, 2);
  assert.ok(html.includes(`aria-label="Use this idea: ${IDEA_1.words}"`));
  assert.equal(html.includes('Another company idea'), false);

  const source = readFileSync(join(srcDir, 'components/more/IdeasScreen.tsx'), 'utf8');
  assert.equal(source.includes('fetch('), false, 'IdeasScreen never fetches');
  assert.equal(source.includes('/api/message'), false, 'IdeasScreen never sends a message');

  assert.ok(renderToStaticMarkup(createElement(IdeasScreen, { loading: true })).includes('Loading ideas'));
  assert.ok(renderToStaticMarkup(createElement(IdeasScreen, { ideas: [] })).includes('No ideas yet'));
});

test('F91-A1: Team shows the app\'s own agent and the three doors read only, in the engine\'s words', () => {
  const team = normalizeTeamRecord(TEAM_RAW, COMPANY_A);
  assert.equal(team.has_records, true);
  assert.equal(team.agent?.name, 'Your agent');
  assert.equal(team.agent?.line, 'Runs in the cloud for this company.');
  assert.deepEqual(
    team.doors.map((door) => door.door_id),
    ['chat_on_box', 'telegram', 'claude_nine'],
  );
  assert.deepEqual(
    team.doors.map((door) => door.label),
    ['Chat on the box', 'Telegram', 'claude-nine'],
  );
  assert.equal(team.doors[0].linked, true);
  assert.equal(team.doors[0].state_word, 'Linked');
  assert.equal(team.doors[1].linked, true);
  assert.equal(team.doors[1].state_word, 'Telegram is linked on the box.', 'the engine\'s own words are kept');
  assert.equal(team.doors[2].linked, false);
  assert.equal(team.doors[2].state_word, 'Not linked');
  assert.deepEqual(normalizeTeamRecord({ ...TEAM_RAW, company_id: COMPANY_B }, COMPANY_A), EMPTY_TEAM_VIEW);
  assert.deepEqual(normalizeTeamRecord(null, COMPANY_A), EMPTY_TEAM_VIEW);
  assert.deepEqual(TEAM_DOORS.map((door) => door.label), ['Chat on the box', 'Telegram', 'claude-nine']);

  const html = renderToStaticMarkup(createElement(TeamScreen, { team }));
  assert.ok(html.includes('data-screen="team"'));
  assert.ok(html.includes('Read only'));
  assert.ok(html.includes('Your agent'));
  assert.ok(html.includes('Runs in the cloud for this company.'));
  assert.ok(html.indexOf('Chat on the box') < html.indexOf('Telegram'));
  assert.ok(html.indexOf('Telegram') < html.indexOf('claude-nine'));
  assert.ok(html.includes('Telegram is linked on the box.'));
  assert.ok(html.includes('data-door-id="chat_on_box"'));
  assert.ok(html.includes('data-linked="true"'));
  assert.ok(html.includes('data-linked="false"'));
  assert.ok(!/<button|<input|<select/.test(html), 'Team is read only');

  assert.ok(renderToStaticMarkup(createElement(TeamScreen, { loading: true })).includes('Loading team'));
  assert.ok(
    renderToStaticMarkup(createElement(TeamScreen, { team: EMPTY_TEAM_VIEW })).includes('No team details yet'),
  );
});

test('F91-A1: Help is a short page of how the app works and what it never does without a yes', () => {
  assert.ok(HELP_SECTIONS.length >= 2);
  assert.deepEqual(
    HELP_SECTIONS.map((section) => section.title),
    ['How the app works', 'What it never does without a yes', 'Pages and records'],
  );
  for (const section of HELP_SECTIONS) {
    assert.ok(section.lines.length > 0);
    for (const line of section.lines) assert.ok(line.trim().length > 0);
  }
  const html = renderToStaticMarkup(createElement(HelpScreen));
  assert.ok(html.includes('data-screen="help"'));
  assert.ok(html.includes('How the app works'));
  assert.ok(html.includes('What it never does without a yes'));
  assert.ok(html.includes('Nothing goes live until the signed-in owner says yes on the approval.'));
  assert.ok(!/<button|<input|<select/.test(html), 'Help has no controls');
});

test('F91-A1: the three server screens load only the signed-in company\'s stored records', async () => {
  const source = new FakeSource();
  source.alerts = [ALERT_B, ALERT_OLD];
  source.ideas = [IDEA_B, IDEA_2];
  source.team = { ...TEAM_RAW, company_id: COMPANY_B, agent: { name: 'B agent' } };
  connectMoreSource(source);
  try {
    const alerts = await loadAlertsForCaller(CALLER_A);
    assert.deepEqual(alerts.map((alert) => alert.alert_id), ['alert_old']);
    const ideas = await loadIdeasForCaller(CALLER_A);
    assert.deepEqual(ideas.map((idea) => idea.idea_id), ['idea_second']);
    assert.equal((await loadTeamForCaller(CALLER_A)).has_records, false, 'another company\'s team is dropped');
    assert.deepEqual(source.calls, ['alerts:company_a', 'ideas:company_a', 'team:company_a']);

    // The same source gives company B only B's records.
    source.alerts = [ALERT_B];
    source.team = TEAM_RAW;
    assert.deepEqual((await loadAlertsForCaller(CALLER_B)).map((alert) => alert.alert_id), ['alert_b']);
    assert.equal((await loadTeamForCaller(CALLER_B)).has_records, false, 'company A team is dropped for B');

    // No records are loaded for an unverified, refused or absent caller/source.
    source.calls = [];
    assert.deepEqual(await loadAlertsForCaller(UNVERIFIED), []);
    assert.deepEqual(await loadIdeasForCaller(REFUSED), []);
    assert.deepEqual(await loadTeamForCaller(UNVERIFIED), EMPTY_TEAM_VIEW);
    assert.equal(source.calls.length, 0);
    connectMoreSource(null);
    assert.deepEqual((await loadAlertsForCaller(CALLER_A)).length, 0);
    connectMoreSource(source);
    source.fail = true;
    assert.deepEqual(await loadAlertsForCaller(CALLER_A), []);
    assert.deepEqual(await loadIdeasForCaller(CALLER_A), []);
    assert.deepEqual(await loadTeamForCaller(CALLER_A), EMPTY_TEAM_VIEW);
  } finally {
    connectMoreSource(null);
  }
});

// ---------------------------------------------------------------------------
// F91-A5 — every screen works at 390 pixels wide and by keyboard (the layout
// itself is proven by the phase's browser test; here: the parts it needs).
// ---------------------------------------------------------------------------

test('F91-A5: all six screens mount in the frame and carry fluid styles with no positive tabindex', () => {
  assert.equal(SETUP_STEP_COUNT, 8);
  assert.ok(MORE_CSS.includes('@media (max-width: 767px)'));
  assert.ok(MORE_CSS.includes('min-width: 0'));
  assert.ok(MORE_CSS.includes('overflow-wrap: anywhere'));
  assert.ok(MORE_CSS.includes('repeat(2, minmax(0, 1fr))'));
  assert.equal(MORE_CSS.includes('width: 390px'), false);
  assert.equal(MORE_CSS.includes('min-width: 320px'), false);

  const company = {
    company_id: 'company_demo',
    company_name: 'Sample Bakery Co.',
    app_on: true,
    paired_command_center_url: null,
    owner_label: 'Owner Demo',
  };
  const parts: ScreenPart[] = [
    { piece: 'F65', screen: 'S0', slot: 'frame', path: '/', label: 'The frame' },
    { piece: 'F65', screen: 'S1', slot: 'menu', path: '/', label: 'The menu' },
    { piece: 'F91', screen: 'S11', slot: 'screen:ads', path: '/ads', label: 'Ads' },
    { piece: 'F91', screen: 'S11', slot: 'screen:alerts', path: '/alerts', label: 'Alerts' },
    { piece: 'F91', screen: 'S11', slot: 'screen:ideas', path: '/ideas', label: 'Ideas' },
    { piece: 'F91', screen: 'S11', slot: 'screen:team', path: '/team', label: 'Team' },
    { piece: 'F91', screen: 'S11', slot: 'screen:settings', path: '/settings', label: 'Settings' },
    { piece: 'F91', screen: 'S11', slot: 'screen:help', path: '/help', label: 'Help' },
  ];
  const team = normalizeTeamRecord(TEAM_RAW, COMPANY_A);
  const screens: Array<[string, string, string, ReturnType<typeof createElement>]> = [
    ['/ads', 'screen:ads', 'ads', createElement(AdsScreen, { ads: [AD_A1, AD_A2] })],
    ['/alerts', 'screen:alerts', 'alerts', createElement(AlertsScreen, { alerts: normalizeAlertRecords([ALERT_NEW], COMPANY_A) })],
    ['/ideas', 'screen:ideas', 'ideas', createElement(IdeasScreen, { ideas: normalizeIdeaRecords([IDEA_1], COMPANY_A) })],
    ['/team', 'screen:team', 'team', createElement(TeamScreen, { team })],
    [
      '/settings',
      'screen:settings',
      'settings',
      createElement(SettingsScreen, {
        initial_prefs: { look: 'dark', menu_width: 'rail', dismissed_tips: [] },
        hidden_chats: [],
        storage: null,
      }),
    ],
    ['/help', 'screen:help', 'help', createElement(HelpScreen)],
  ];
  for (const [path, slot, marker, element] of screens) {
    const html = renderToStaticMarkup(
      createElement(AppFrame, {
        session: { company },
        pathname: path,
        phone: true,
        parts,
        slots: { [slot]: element },
      }),
    );
    assert.ok(html.includes(`data-screen="${marker}"`), `${path} draws its screen`);
    assert.ok(html.includes('data-phone="true"'), `${path} draws the phone form`);
    assert.ok(html.includes('href="/ads"') || html.includes('aria-label="Open menu"'), `${path} keeps the menu`);
    assert.equal(/tabindex="[1-9]/.test(html), false, `${path} has no positive tabindex`);
    assert.equal(html.includes('aria-label="Main menu"'), true);
  }
});

test('F91 builder checks: changed files hold no operator path and the three read-only screens never fetch', () => {
  const files = [
    'src/lib/setup.ts',
    'src/components/more/model.ts',
    'src/components/more/server.ts',
    'src/components/more/page-session.ts',
    'src/components/more/index.ts',
    'src/components/more/styles.ts',
    'src/components/more/AdsScreen.tsx',
    'src/components/more/AlertsScreen.tsx',
    'src/components/more/IdeasScreen.tsx',
    'src/components/more/TeamScreen.tsx',
    'src/components/more/SettingsScreen.tsx',
    'src/components/more/HelpScreen.tsx',
    'src/components/more/SetupPill.tsx',
    'src/app/api/setup/route.ts',
    'src/app/ads/page.tsx',
    'src/app/alerts/page.tsx',
    'src/app/alerts/loading.tsx',
    'src/app/ideas/page.tsx',
    'src/app/ideas/loading.tsx',
    'src/app/team/page.tsx',
    'src/app/team/loading.tsx',
    'src/app/settings/page.tsx',
    'src/app/help/page.tsx',
  ];
  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  for (const file of files) {
    const text = readFileSync(join(webRoot, file), 'utf8');
    assert.equal(operatorPath.test(text), false, `${file} holds no operator path`);
  }
  for (const readOnly of ['AlertsScreen.tsx', 'TeamScreen.tsx', 'HelpScreen.tsx']) {
    const text = readFileSync(join(srcDir, 'components/more', readOnly), 'utf8');
    assert.equal(text.includes('fetch('), false, `${readOnly} fetches nothing`);
  }
});
