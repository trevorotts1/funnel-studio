import { test, expect, type Frame, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/lib/auth/session-constants';
import { NAV_ENTRIES, isEntryFolded } from '../../src/lib/nav';
import { PARTS, foldedSlots, isPartAvailable, type ScreenPart } from '../../src/lib/parts';

// The phase's one browser test, first version (F65; completed by F93).
// It reads apps/web/src/lib/parts.ts, so every screen folded in later is opened
// with no edit to this file. One worker, one page at a time, stand-in data
// only. It never runs on the build Mac: GitHub runs it at the marks and, on
// the second Mac, ufa_browser.sh runs it through its own hidden Chrome.

type SessionAnswer = {
  ok: true;
  session: { company_id: string; owner_id: string; role: 'owner' | 'member'; expires_at: string };
  company: {
    company_id: string;
    company_name: string;
    app_on: boolean;
    paired_command_center_url: string | null;
    owner_label?: string | null;
  };
  frame?: boolean;
};

// One sample answer for GET /api/session, also parsed through F96's schema by
// the unit test, so this test cannot invent a shape the server does not send.
const SESSION_ANSWER = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/session-answer.json'), 'utf8'),
) as SessionAnswer;

// Chrome asks before a public site loads from this computer; the stand-in
// Command Center counts as a public site.
test.use({ launchOptions: { args: ['--disable-features=LocalNetworkAccessChecks'] } });

const WIDTHS = [1280, 390] as const;
const LOOKS = ['dark', 'light'] as const;
const MODES = ['top', 'frame'] as const;

type Look = (typeof LOOKS)[number];
type Mode = (typeof MODES)[number];

// F93-A7: every screen S0 to S11 must be either a line in the integrator's
// parts list (opened by the loop below) or a part hosted inside a folded
// screen whose host files carry its slot. A screen missing from both fails
// the coverage check, so a screen cannot quietly drop out of the look.
type ScreenRequirement = {
  screen: string;
  slots?: string[];
  hostedBy?: { hostSlot: string; files: string[]; tokens: string[] };
};

const SCREEN_REQUIREMENTS: ScreenRequirement[] = [
  { screen: 'S0', slots: ['frame'] },
  { screen: 'S1', slots: ['menu'] },
  { screen: 'S2', slots: ['chat-list'] },
  { screen: 'S3', slots: ['screen:home'] },
  { screen: 'S4', slots: ['screen:conversation'] },
  {
    screen: 'S5',
    hostedBy: {
      hostSlot: 'screen:conversation',
      files: ['src/app/c/frame-slots.tsx'],
      tokens: ['ThreadSteps', 'QuestionCard', 'steps:', 'questionCard:'],
    },
  },
  { screen: 'S6', slots: ['screen:editor'] },
  { screen: 'S7', slots: ['screen:brain'] },
  { screen: 'S8', slots: ['screen:results'] },
  { screen: 'S9', slots: ['screen:quiz'] },
  {
    screen: 'S10',
    hostedBy: {
      hostSlot: 'screen:quiz',
      files: ['src/app/q/[quiz]/quiz-host.tsx'],
      tokens: ['MapView', 'map_view'],
    },
  },
  {
    screen: 'S11',
    slots: [
      'screen:pages',
      'screen:quizzes',
      'screen:tests',
      'screen:leads',
      'screen:ads',
      'screen:alerts',
      'screen:ideas',
      'screen:team',
      'screen:settings',
      'screen:help',
    ],
  },
];

function missingScreens(parts: readonly ScreenPart[]): string[] {
  const folded = foldedSlots(parts);
  const sources = new Map<string, string>();
  const readSource = (file: string): string => {
    if (!sources.has(file)) sources.set(file, readFileSync(join(process.cwd(), file), 'utf8'));
    return sources.get(file) as string;
  };
  const missing: string[] = [];
  for (const requirement of SCREEN_REQUIREMENTS) {
    if (requirement.slots) {
      const lacking = requirement.slots.filter((slot) => !folded.has(slot));
      if (lacking.length > 0) missing.push(`${requirement.screen} (${lacking.join(', ')})`);
      continue;
    }
    const hosted = requirement.hostedBy;
    if (!hosted) continue;
    if (!folded.has(hosted.hostSlot)) {
      missing.push(`${requirement.screen} (${hosted.hostSlot} host not folded)`);
      continue;
    }
    let ok = true;
    try {
      const text = hosted.files.map(readSource).join('\n');
      for (const token of hosted.tokens) {
        if (!text.includes(token)) {
          ok = false;
          missing.push(`${requirement.screen} (host lacks ${token})`);
          break;
        }
      }
    } catch {
      missing.push(`${requirement.screen} (host source missing)`);
      ok = false;
    }
    void ok;
  }
  return missing;
}

// Stand-in data for S5 (working steps and the question card), used only when
// F93 opens the conversation with stored events: no live service is called.
const DEMO_CHAT = 'chat_demo_1';
const DEMO_ORIGIN = 'studio:chat_demo_1';
const DEMO_RUN = 'run_demo_1';

function demoStepEvents(): Record<string, unknown>[] {
  return [
    {
      event_id: 'evt_demo_step_1',
      run_id: DEMO_RUN,
      occurred_at: '2026-12-23T11:58:10Z',
      event_type: 'step',
      step: 'research',
      state: 'done',
      line: 'Researched the evening class offer',
      origin: { door: 'app', ref: DEMO_ORIGIN },
      command_id: 'cmd_demo_1',
      turn_id: 'turn_demo_1',
      chat_id: DEMO_CHAT,
      kind: 'step',
      text: 'Researched the evening class offer',
    },
    {
      event_id: 'evt_demo_step_2',
      run_id: DEMO_RUN,
      occurred_at: '2026-12-23T11:58:20Z',
      event_type: 'step',
      step: 'build',
      state: 'now',
      line: 'Building the page',
      origin: { door: 'app', ref: DEMO_ORIGIN },
      command_id: 'cmd_demo_2',
      turn_id: 'turn_demo_1',
      chat_id: DEMO_CHAT,
      kind: 'step',
      text: 'Building the page',
    },
  ];
}

function demoQuestionEvent(): Record<string, unknown> {
  return {
    event_id: 'evt_demo_question',
    run_id: DEMO_RUN,
    occurred_at: '2026-12-23T11:58:25Z',
    event_type: 'card',
    card_kind: 'question',
    record: { kind: 'question', id: 'q_demo_1' },
    title: 'Who is the page for?',
    state: 'waiting_on_owner',
    origin: { door: 'app', ref: DEMO_ORIGIN },
    turn_id: 'turn_demo_1',
    chat_id: DEMO_CHAT,
    kind: 'card',
    payload: {
      question_id: 'q_demo_1',
      chat_id: DEMO_CHAT,
      questions: [
        {
          question_id: 'q_demo_1',
          prompt: 'Who is the page for?',
          why: 'So the page speaks to the right people.',
          choices: [
            { label: 'Solo owners', suggested: true },
            { label: 'Teams', suggested: false },
          ],
          suggested_index: 0,
          allow_custom: true,
        },
      ],
    },
  };
}

function demoThreadView(): Record<string, unknown> {
  return {
    chat: {
      chat_id: DEMO_CHAT,
      company_id: 'company_demo',
      title: 'Plan my next move',
      state: 'working',
      last_activity_at: '2026-12-23T11:58:00Z',
      hidden: false,
      campaign_run_ids: [DEMO_RUN],
      created_at: '2026-12-23T11:57:00Z',
    },
    turns: [
      {
        turn_id: 'turn_demo_1',
        company_id: 'company_demo',
        chat_id: DEMO_CHAT,
        seq: 1,
        role: 'owner',
        text: 'Make me a page for the evening class.',
        page_ref: null,
        request_key: 'req_demo_1',
        edited_from_id: null,
        origin_tag: DEMO_ORIGIN,
        created_at: '2026-12-23T11:58:00Z',
      },
    ],
    queued: [],
    jobs: [],
    active_job: null,
    active_job_stop_requested: false,
    build: null,
    marks: [],
    events: [],
    chats: [
      {
        chat_id: DEMO_CHAT,
        title: 'Plan my next move',
        state: 'working',
        last_activity_at: '2026-12-23T11:58:00Z',
        hidden: false,
      },
    ],
    working_mode: 'do_it_for_me',
    working: true,
    notice: null,
    question_id: 'q_demo_1',
    now_ms: Date.parse('2026-12-23T12:00:00Z'),
  };
}

async function installConversationStandIn(page: Page) {
  await page.route('**/api/message**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, view: demoThreadView() }),
    });
  });
  await page.route('**/api/events**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        chat_id: DEMO_CHAT,
        origin_tag: DEMO_ORIGIN,
        events: [...demoStepEvents(), demoQuestionEvent()],
        next_after: 'evt_demo_question',
        running: true,
      }),
    });
  });
}

function standInAnswer(overrides: { app_on?: boolean; frame?: boolean } = {}): SessionAnswer {
  return {
    ...SESSION_ANSWER,
    frame: overrides.frame ?? SESSION_ANSWER.frame,
    company: {
      ...SESSION_ANSWER.company,
      app_on: overrides.app_on ?? SESSION_ANSWER.company.app_on,
    },
  };
}

// The top page needs one session token in the middleware (F65B); a framed page
// is public (/embed) and carries no session cookie at all. Lax, as the server
// sets it: Chromium drops a SameSite=None cookie on this plain http address.
async function seedTopSession(page: Page, base: string) {
  await page.context().addCookies([
    { name: SESSION_COOKIE, value: 'stand-in-session', url: `${base}/`, sameSite: 'Lax' },
  ]);
}

const COMMAND_CENTER = 'https://cc.example.test';

// Opens a framed address inside a stand-in Command Center, which hands over the
// sign-in pass the way the real one does (the app hears a pass only from https).
// The check has no paired box, so the middleware rightly answers
// frame-ancestors 'none'; that header is taken off here and proven in the unit
// tests.
async function openInCommandCenter(page: Page, base: string, url: string): Promise<Frame> {
  const issued = Math.floor(Date.now() / 1000) * 1000;
  const pass = {
    company_id: SESSION_ANSWER.session.company_id,
    owner_id: SESSION_ANSWER.session.owner_id,
    pass_id: 'pass_demo',
    issued_at: isoSeconds(issued),
    expires_at: isoSeconds(issued + 60_000),
    audience: 'https://app.example.test',
    box_id: 'box_demo',
    signature: 'stand-in-signature',
  };
  await page.route(`${COMMAND_CENTER}/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><body style="margin:0"><iframe id="outer" title="outer frame" src="${url}" style="display:block;border:0;width:100vw;height:100vh"></iframe>
<script>addEventListener('message', (e) => { if (e.origin === '${base}') e.source.postMessage({ type: 'ufa:pass', pass: ${JSON.stringify(pass)} }, '${base}'); });</script></body></html>`,
    }),
  );
  await page.route(`${base}/embed**`, async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers['content-security-policy'];
    await route.fulfill({ response, headers });
  });
  await page.goto(`${COMMAND_CENTER}/funnel-studio`, { waitUntil: 'domcontentloaded' });
  const handle = await page.waitForSelector('#outer');
  const frame = await handle.contentFrame();
  if (!frame) throw new Error('the stand-in outer frame did not load');
  return frame;
}

function framePath(path: string): string {
  return path === '/' ? '/embed' : `/embed${path}`;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

// A framed page is signed in only once its pass is traded for a memory session.
async function answerSession(route: Route) {
  const request = route.request();
  if (request.method() === 'POST') {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const session = { token: 'stand-in-frame', issued_at: isoSeconds(now), expires_at: isoSeconds(now + 3_600_000) };
    await route.fulfill({ json: { ok: true, session } });
    return;
  }
  const headers = request.headers();
  const signedInFrame = headers[SESSION_HEADER] === 'stand-in-frame';
  if (headers['x-fs-frame'] === '1' && !signedInFrame) {
    await route.fulfill({ status: 401, json: { ok: false } });
    return;
  }
  await route.fulfill({ json: standInAnswer({ frame: signedInFrame }) });
}

async function installStandIn(page: Page) {
  await page.route('**/api/session', answerSession);
}

function withLook(base: string, path: string, look: Look): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${base}${path}${separator}look=${look}`;
}

async function openPart(
  page: Page,
  base: string,
  path: string,
  width: number,
  look: Look,
  mode: Mode,
): Promise<Frame> {
  await page.setViewportSize({ width, height: 800 });
  await installStandIn(page);
  const url = withLook(base, mode === 'frame' ? framePath(path) : path, look);
  if (mode === 'frame') return openInCommandCenter(page, base, url);
  await seedTopSession(page, base);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  return page.mainFrame();
}

async function waitReady(frame: Frame, width: number, look: Look, mode: Mode) {
  const phone = width < 768;
  await frame.waitForSelector('.fs-app', { state: 'attached', timeout: 45_000 });
  await frame.waitForFunction(
    (expected) => {
      const app = document.querySelector('.fs-app');
      return (
        !!app &&
        app.getAttribute('data-gate') === 'ok' &&
        app.getAttribute('data-phone') === expected.phone &&
        app.getAttribute('data-look') === expected.look &&
        app.getAttribute('data-frame') === expected.frame
      );
    },
    { phone: String(phone), look, frame: mode === 'frame' ? 'true' : 'false' },
    { timeout: 30_000 },
  );
  if (mode === 'frame') await frame.waitForSelector('[data-embed="funnel-studio"][data-status="signed_in"]');
  await frame.waitForSelector('nav[aria-label="Main menu"]', { state: 'attached' });
}

async function expectNoSidewaysScroll(frame: Frame, where: string) {
  const size = await frame.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    return {
      scrollWidth: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0),
      clientWidth: doc.clientWidth,
    };
  });
  expect(size.scrollWidth, `nothing scrolls sideways (${where})`).toBeLessThanOrEqual(size.clientWidth + 1);
}

type FocusedControl = {
  idx: number;
  tag: string;
  name: string;
  ring: boolean;
  focusVisible: boolean;
};

async function inspectFocus(frame: Frame): Promise<FocusedControl | null> {
  return frame.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !el.dataset.fsAuditIndex) return null;
    const style = window.getComputedStyle(el);
    const width = parseFloat(style.outlineWidth || '0');
    const colour = style.outlineColor;
    const ring =
      style.outlineStyle !== 'none' &&
      width > 0 &&
      Boolean(colour) &&
      colour !== 'transparent' &&
      !colour.endsWith(', 0)');
    return {
      idx: Number(el.dataset.fsAuditIndex),
      tag: el.tagName.toLowerCase(),
      name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
      ring,
      focusVisible: el.matches(':focus-visible'),
    };
  });
}

// Every visible control must be reachable by Tab, in reading order, with a
// visible focus ring.
async function auditKeyboard(
  page: Page,
  frame: Frame,
  options: { within?: string; fromCurrent?: boolean } = {},
) {
  const expected = await frame.evaluate((within) => {
    document.querySelectorAll('[data-fs-audit-index]').forEach((el) => {
      delete (el as HTMLElement).dataset.fsAuditIndex;
    });
    const root: ParentNode = within ? (document.querySelector(within) ?? document) : document;
    const selector =
      'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"]';
    const out: Array<{ idx: number; tag: string; name: string; tabIndex: number }> = [];
    let idx = 0;
    for (const node of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
      if ((node as HTMLButtonElement).disabled) continue;
      if (node.closest('[hidden]')) continue;
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (!node.checkVisibility()) continue; // an item of a closed menu still has a size
      // Tab stops once in a radio group, on the chosen or first one; arrow keys reach the rest.
      if (node instanceof HTMLInputElement && node.type === 'radio' && node.name) {
        const group = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]')).filter(
          (radio) => radio.name === node.name && !radio.disabled,
        );
        if ((group.find((radio) => radio.checked) ?? group[0]) !== node) continue;
      }
      node.dataset.fsAuditIndex = String(idx);
      out.push({
        idx,
        tag: node.tagName.toLowerCase(),
        name: (node.getAttribute('aria-label') || node.textContent || '').trim().slice(0, 40),
        tabIndex: node.tabIndex,
      });
      idx += 1;
    }
    return out;
  }, options.within ?? null);

  expect(expected.length, 'visible controls to audit').toBeGreaterThan(0);
  for (const item of expected) {
    expect(item.tabIndex, `control "${item.name}" is reachable by keyboard`).toBeGreaterThanOrEqual(0);
  }

  if (!options.fromCurrent) {
    await frame.locator('body').click({ position: { x: 2, y: 2 } });
    await frame.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body) active.blur();
    });
  }

  const order: number[] = [];
  const limit = expected.length * 2 + 8;
  for (let step = 0; step < limit && order.length < expected.length; step += 1) {
    const current = await inspectFocus(frame);
    if (current && !order.includes(current.idx)) {
      expect(current.ring, `focus ring on "${current.name}"`).toBe(true);
      expect(current.focusVisible, `:focus-visible on "${current.name}"`).toBe(true);
      order.push(current.idx);
    }
    if (order.length >= expected.length) break;
    await page.keyboard.press('Tab');
  }
  expect(order, 'controls reached by Tab in reading order').toEqual(expected.map((item) => item.idx));
}

for (const part of PARTS.filter(isPartAvailable)) {
  for (const width of WIDTHS) {
    for (const look of LOOKS) {
      for (const mode of MODES) {
        test(`${part.screen} ${part.label}: ${width}px ${look} ${mode}`, async ({ page, baseURL }) => {
          const base = baseURL ?? 'http://127.0.0.1:3100';
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(String(error)));
          const frame = await openPart(page, base, part.path, width, look, mode);
          await waitReady(frame, width, look, mode);
          const phone = width < 768;

          const gate = await frame.evaluate(() => {
            const app = document.querySelector('.fs-app');
            return {
              look: app?.getAttribute('data-look'),
              phone: app?.getAttribute('data-phone'),
              frame: app?.getAttribute('data-frame'),
              drawer: app?.getAttribute('data-drawer'),
            };
          });
          expect(gate.look).toBe(look);
          expect(gate.phone).toBe(String(phone));
          expect(gate.frame).toBe(mode === 'frame' ? 'true' : 'false');
          expect(gate.drawer).toBe('closed');

          if (mode === 'frame') {
            const cookies = await page.context().cookies();
            expect(cookies.some((cookie) => cookie.name === 'fs_prefs'), 'no cookie set inside a frame').toBe(false);
          }

          const menuVisible = await frame.locator('nav[aria-label="Main menu"]').isVisible();
          const drawerVisible = await frame.locator('.fs-drawer-button').isVisible();
          if (phone) {
            expect(menuVisible, 'the menu is a drawer at phone width').toBe(false);
            expect(drawerVisible, 'one button opens the drawer').toBe(true);
          } else {
            expect(menuVisible, 'the menu is visible on a wide screen').toBe(true);
            expect(drawerVisible, 'no drawer button on a wide screen').toBe(false);
          }

          await expectNoSidewaysScroll(frame, 'initial');
          await auditKeyboard(page, frame);

          // F93-A7: with no stored records (stand-in session only, no data
          // APIs) every screen still shows a plain loading or empty state and
          // never a Not found panel, and no script error escapes.
          const screenText = (await frame.locator('#fs-panel-screen').innerText()).trim();
          expect(screenText.length, `${part.screen} shows a plain no-data state`).toBeGreaterThan(0);
          await expect(frame.locator('.fs-notfound'), `${part.screen} has no Not found panel`).toHaveCount(0);
          expect(errors, `${part.screen} raises no script error`).toEqual([]);

          if (phone) {
            const agentTab = frame.locator('[role="tab"]', { hasText: 'Your agent' });
            if ((await agentTab.count()) > 0) {
              await agentTab.focus();
              await page.keyboard.press('Enter');
              await frame.waitForSelector('#fs-panel-agent:not([hidden])');
              expect(await frame.locator('#fs-panel-agent').isVisible(), 'the agent tab opens the agent column').toBe(true);
              await expectNoSidewaysScroll(frame, 'agent tab');
              const pageTab = frame.locator('[role="tab"]', { hasText: 'Page' });
              await pageTab.focus();
              await page.keyboard.press('Enter');
              await frame.waitForSelector('#fs-panel-screen:not([hidden])');
            }

            const drawerButton = frame.locator('.fs-drawer-button');
            await drawerButton.focus();
            await page.keyboard.press('Enter');
            await frame.waitForSelector('.fs-app[data-drawer="open"]');
            expect(await frame.locator('nav[aria-label="Main menu"]').isVisible(), 'the drawer opens').toBe(true);
            await expectNoSidewaysScroll(frame, 'drawer open');
            await auditKeyboard(page, frame, { within: '#fs-menu', fromCurrent: true });
            await page.keyboard.press('Escape');
            await frame.waitForSelector('.fs-app[data-drawer="closed"]');
            expect(await frame.locator('nav[aria-label="Main menu"]').isVisible(), 'Escape closes the drawer').toBe(false);
            const returned = await frame.evaluate(() =>
              Boolean((document.activeElement as HTMLElement | null)?.classList.contains('fs-drawer-button')),
            );
            expect(returned, 'focus returns to the drawer button').toBe(true);
          }
        });
      }
    }
  }
}

test('INTEG-D1: every folded menu entry is a live link and opens without Not found', async ({ page, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 1280, height: 800 });
  await installStandIn(page);
  await seedTopSession(page, base);

  const folded = foldedSlots(PARTS);
  const foldedEntries = NAV_ENTRIES.filter((entry) => isEntryFolded(entry, folded));
  const greyedEntries = NAV_ENTRIES.filter((entry) => !isEntryFolded(entry, folded));
  expect(foldedEntries.length, 'at least one folded menu entry').toBeGreaterThan(0);

  await page.goto(`${base}/?look=dark`, { waitUntil: 'domcontentloaded' });
  await waitReady(page.mainFrame(), 1280, 'dark', 'top');

  for (const entry of foldedEntries) {
    expect(
      await page.locator(`nav[aria-label="Main menu"] a[href="${entry.href}"]`).count(),
      `${entry.label} is a live link, not greyed`,
    ).toBeGreaterThan(0);
  }
  for (const entry of greyedEntries) {
    expect(
      await page.locator(`nav[aria-label="Main menu"] a[href="${entry.href}"]`).count(),
      `${entry.label} is greyed while its part is not folded`,
    ).toBe(0);
  }

  const badResponses: string[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && foldedEntries.some((entry) => url.pathname === entry.href)) {
      badResponses.push(`${url.pathname} ${response.status()}`);
    }
  });

  for (const entry of foldedEntries) {
    await page.locator(`nav[aria-label="Main menu"] a[href="${entry.href}"]`).first().click();
    await page.waitForURL((url) => url.pathname === entry.href, { timeout: 30_000 });
    await page.waitForSelector('.fs-app[data-gate="ok"]', { timeout: 30_000 });
    await expect(page.locator('.fs-notfound'), `${entry.label} is not a Not found panel`).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Not found' }), `${entry.label} has no Not found heading`).toHaveCount(0);
    expect(page.url().includes('/sign-in'), `${entry.label} stays signed in`).toBe(false);
  }
  expect(badResponses, 'every folded menu page answers without an error').toEqual([]);
});

test('F65-A2/A3: dark is the default, light can be chosen, and menu width survives a reload', async ({
  page,
  baseURL,
}) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 1280, height: 800 });
  await installStandIn(page);
  await seedTopSession(page, base);

  await page.goto(`${base}/?look=dark`, { waitUntil: 'domcontentloaded' });
  await waitReady(page.mainFrame(), 1280, 'dark', 'top');
  expect(await page.locator('.fs-app').getAttribute('data-menu-width')).toBe('rail');

  await page.getByRole('button', { name: 'Widen menu' }).click();
  await page.waitForFunction(() => document.querySelector('.fs-app')?.getAttribute('data-menu-width') === 'wide');
  expect(await page.locator('nav[aria-label="Main menu"]').getAttribute('class')).toContain('fs-menu-wide');

  const cookies = await page.context().cookies();
  expect(cookies.some((cookie) => cookie.name === 'fs_prefs'), 'one first-party cookie remembers the choice').toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () =>
      document.querySelector('.fs-app')?.getAttribute('data-gate') === 'ok' &&
      document.querySelector('.fs-app')?.getAttribute('data-menu-width') === 'wide',
  );
  expect(await page.locator('nav[aria-label="Main menu"]').getAttribute('class')).toContain('fs-menu-wide');

  await page.goto(`${base}/?look=light`, { waitUntil: 'domcontentloaded' });
  await waitReady(page.mainFrame(), 1280, 'light', 'top');
  expect(await page.locator('.fs-app').getAttribute('data-look')).toBe('light');
});

test('F65-A2: inside the frame the menu width survives a reload', async ({ page, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 1280, height: 800 });
  // The person's stored row: what the frame saves is what the next session answer holds.
  let prefs: Record<string, unknown> = { look: 'dark', menu_width: 'rail' };
  await page.route('**/api/setup', async (route) => {
    if (route.request().method() === 'PATCH') prefs = { ...prefs, ...route.request().postDataJSON() };
    await route.fulfill({ json: { ok: true, prefs, setup: null } });
  });
  await page.route('**/api/session', async (route) => {
    if (route.request().method() === 'GET' && route.request().headers()[SESSION_HEADER] === 'stand-in-frame') {
      await route.fulfill({ json: { ...standInAnswer({ frame: true }), prefs } });
      return;
    }
    await answerSession(route);
  });

  const frame = await openInCommandCenter(page, base, `${base}/embed`);
  await waitReady(frame, 1280, 'dark', 'frame');
  const saved = page.waitForResponse((response) => response.request().method() === 'PATCH');
  await frame.getByRole('button', { name: 'Widen menu' }).click();
  await saved;

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.frameLocator('#outer').locator('.fs-app[data-menu-width="wide"]')).toBeVisible({ timeout: 45_000 });
});

test('F65-A7: inside a frame the prefs cookie is neither read nor set', async ({ page, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.context().addCookies([
    {
      name: 'fs_prefs',
      value: encodeURIComponent(JSON.stringify({ look: 'light', menu_width: 'wide' })),
      url: base,
    },
  ]);
  let sessionHeaders: Record<string, string> = {};
  await page.route('**/api/session', async (route) => {
    const request = route.request();
    if (request.headers()['x-fs-frame'] === '1') sessionHeaders = request.headers();
    await answerSession(route);
  });

  // No session cookie at all: the framed entry is public and the session comes
  // from the pass into the page's memory.
  const cookiesBefore = await page.context().cookies();
  expect(cookiesBefore.filter((cookie) => cookie.name === SESSION_COOKIE).length, 'frame run needs no session cookie').toBe(0);

  const frame = await openInCommandCenter(page, base, `${base}/embed`);
  await waitReady(frame, 1280, 'dark', 'frame');

  expect(await frame.locator('.fs-app').getAttribute('data-menu-width'), 'the cookie is not read in a frame').toBe('rail');
  expect(sessionHeaders['x-fs-frame']).toBe('1');
  expect(sessionHeaders.cookie, 'the framed session request carries no cookie').toBeUndefined();
  const cookies = await page.context().cookies();
  expect(cookies.filter((cookie) => cookie.name === 'fs_prefs').length, 'no cookie is set in a frame').toBe(1);
});

test('F65-A1: a company whose app is off sees the one screen; other addresses answer not found', async ({
  page,
  baseURL,
}) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 1280, height: 800 });
  await seedTopSession(page, base);
  await page.route('**/api/session', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(standInAnswer({ app_on: false })),
    });
  });

  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fs-app[data-gate="off"]');
  await expect(page.locator('.fs-off-message')).toHaveText('Funnel Studio is not turned on for your company yet.');
  await expect(page.locator('nav[aria-label="Main menu"]')).toHaveCount(0);
  await expect(page.locator('.fs-account')).toHaveCount(0);

  await page.goto(`${base}/team`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fs-app[data-gate="not-found"]');
  await expect(page.getByRole('heading', { name: 'Not found' })).toBeVisible();
  await expect(page.locator('.fs-off-message')).toHaveCount(0);
  await expect(page.locator('nav[aria-label="Main menu"]')).toHaveCount(0);
});

test('F65-A3: light can be chosen from the address in a fresh browser', async ({ browser, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await installStandIn(page);
    // A fresh browser has no stored look choice; the session cookie only lets
    // middleware serve the top page (F65B).
    await seedTopSession(page, base);
    expect(
      (await context.cookies()).some((cookie) => cookie.name === 'fs_prefs'),
      'no stored look choice in the fresh browser',
    ).toBe(false);
    await page.goto(`${base}/?look=light`, { waitUntil: 'domcontentloaded' });
    await waitReady(page.mainFrame(), 1280, 'light', 'top');
    expect(await page.locator('html').getAttribute('data-look')).toBe('light');
    expect(
      (await context.cookies()).some((cookie) => cookie.name === 'fs_prefs'),
      'the address choice is written to the cookie after it is applied',
    ).toBe(true);
  } finally {
    await context.close();
  }
});

test('F65-A2: the wide menu fits a laptop', async ({ page, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 1280, height: 800 });
  await installStandIn(page);
  await seedTopSession(page, base);
  await page.goto(`${base}/?look=dark`, { waitUntil: 'domcontentloaded' });
  await waitReady(page.mainFrame(), 1280, 'dark', 'top');
  await page.getByRole('button', { name: 'Widen menu' }).click();
  await page.waitForFunction(() => document.querySelector('.fs-app')?.getAttribute('data-menu-width') === 'wide');
  const fit = await page.evaluate(() => {
    const menu = document.querySelector<HTMLElement>('nav[aria-label="Main menu"]');
    const chip = document.querySelector<HTMLElement>('.fs-account');
    if (!menu || !chip) return null;
    const menuRect = menu.getBoundingClientRect();
    const chipRect = chip.getBoundingClientRect();
    return {
      viewportHeight: window.innerHeight,
      chipBottom: chipRect.bottom,
      menuBottom: menuRect.bottom,
      menuScrollHeight: menu.scrollHeight,
      menuClientHeight: menu.clientHeight,
    };
  });
  expect(fit).not.toBeNull();
  expect(fit!.chipBottom, 'the account chip bottom edge is inside the viewport').toBeLessThanOrEqual(fit!.viewportHeight);
  expect(fit!.chipBottom, 'the account chip is inside the open menu').toBeLessThanOrEqual(fit!.menuBottom + 1);
  expect(fit!.menuScrollHeight, 'the wide menu needs no scrolling at 800 pixels').toBeLessThanOrEqual(fit!.menuClientHeight + 1);
});

test('F65-A4: the phone drawer shows the account chip whole', async ({ page, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';
  await page.setViewportSize({ width: 390, height: 844 });
  await installStandIn(page);
  await seedTopSession(page, base);
  await page.goto(`${base}/?look=dark`, { waitUntil: 'domcontentloaded' });
  const frame = page.mainFrame();
  await waitReady(frame, 390, 'dark', 'top');
  const drawerButton = frame.locator('.fs-drawer-button');
  await drawerButton.focus();
  await page.keyboard.press('Enter');
  await frame.waitForSelector('.fs-app[data-drawer="open"]');
  const fit = await frame.evaluate(() => {
    const menu = document.querySelector<HTMLElement>('nav[aria-label="Main menu"]');
    const chip = document.querySelector<HTMLElement>('.fs-account');
    if (!menu || !chip) return null;
    const menuRect = menu.getBoundingClientRect();
    const chipRect = chip.getBoundingClientRect();
    return {
      viewportHeight: window.innerHeight,
      chipTop: chipRect.top,
      chipBottom: chipRect.bottom,
      menuBottom: menuRect.bottom,
      menuScrollHeight: menu.scrollHeight,
      menuClientHeight: menu.clientHeight,
    };
  });
  expect(fit).not.toBeNull();
  expect(fit!.chipTop, 'the account chip is inside the phone drawer').toBeGreaterThanOrEqual(0);
  expect(fit!.chipBottom, 'the account chip bottom edge is inside the phone viewport').toBeLessThanOrEqual(
    fit!.viewportHeight,
  );
  expect(fit!.chipBottom, 'the account chip is not cut by the drawer edge').toBeLessThanOrEqual(fit!.menuBottom + 1);
  expect(fit!.menuScrollHeight, 'the phone drawer needs no scrolling to show the chip').toBeLessThanOrEqual(
    fit!.menuClientHeight + 1,
  );
});

// ---------------------------------------------------------------------------
// F93-A7 — screen coverage, the two hosted screens with stand-in data, and the
// states a screen has with no data. Every screen S0 to S11 must be in the
// parts list or hosted by a folded screen whose host carries its slot; a
// missing screen fails here. S5 (working steps and question card) is opened
// with stand-in stored events; S10 (the map) is opened from the quiz view, and
// S6 (the editor) with a stored page.
// ---------------------------------------------------------------------------

test('F93-A7: every screen S0 to S11 is in the parts list or hosted by a folded screen', async () => {
  // Self-check: the check catches a screen that drops out of the parts list.
  const withoutResults = PARTS.filter((part) => part.slot !== 'screen:results');
  expect(
    missingScreens(withoutResults),
    'the coverage check catches S8 when its parts line is missing',
  ).toContain('S8 (screen:results)');

  const missing = missingScreens(PARTS);
  expect(
    missing,
    `screen S0 to S11 missing from the parts list or its host: ${missing.join('; ')}`,
  ).toEqual([]);
  expect(SCREEN_REQUIREMENTS.map((requirement) => requirement.screen)).toEqual([
    'S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11',
  ]);

  // Every direct screen has an available part and a path the loop opens.
  const available = PARTS.filter(isPartAvailable);
  for (const requirement of SCREEN_REQUIREMENTS) {
    if (!requirement.slots) continue;
    for (const slot of requirement.slots) {
      const part = available.find((entry) => entry.slot === slot);
      expect(part, `${requirement.screen} slot ${slot} is an available part with a path`).toBeTruthy();
      expect(part!.path.startsWith('/'), `${requirement.screen} slot ${slot} has an app path`).toBe(true);
    }
  }
});

for (const width of WIDTHS) {
  for (const look of LOOKS) {
    test(`F93-A7: S5 working steps and question card with stand-in data: ${width}px ${look}`, async ({
      page,
      baseURL,
    }) => {
      const base = baseURL ?? 'http://127.0.0.1:3100';
      await page.setViewportSize({ width, height: 800 });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await installStandIn(page);
      await installConversationStandIn(page);
      await seedTopSession(page, base);

      await page.goto(`${base}/c/${DEMO_CHAT}?look=${look}`, { waitUntil: 'domcontentloaded' });
      const frame = page.mainFrame();
      await waitReady(frame, width, look, 'top');

      await frame.waitForSelector('.fs-steps-working', { timeout: 30_000 });
      await expect(frame.locator('.fs-steps-headline').first()).toHaveText('Working, step 2');
      await expect(frame.locator('.fs-steps-working').first()).toContainText('Researched the evening class offer');
      await frame.waitForSelector('[data-question-id="q_demo_1"]', { timeout: 30_000 });
      await expect(frame.locator('[data-question-id="q_demo_1"]')).toContainText('Who is the page for?');
      await expect(frame.locator('[data-question-id="q_demo_1"]')).toContainText('Solo owners');

      await expectNoSidewaysScroll(frame, 'S5 working');
      await auditKeyboard(page, frame);
      const choices = frame.locator('[data-question-id="q_demo_1"] input[type="radio"]');
      await choices.first().focus();
      await page.keyboard.press('ArrowDown');
      await expect(choices.nth(1), 'the arrow key reaches the next choice').toBeFocused();
      await expect(choices.nth(1)).toBeChecked();
      expect(errors, 'S5 raises no script error').toEqual([]);
    });
  }
}

// Stand-in page data for S6, S9 and S10, answered in the shapes the engine gives.
const fixture = (name: string) => JSON.parse(readFileSync(join(process.cwd(), `tests/fixtures/${name}.json`), 'utf8'));
const DEMO_QUIZ = fixture('quiz-steps');
const DEMO_MAP = fixture('map');
const DEMO_PAGE_REF = 'campaign:page';
const DEMO_HEADING = '<h1>Evening classes for solo owners</h1>';
const DEMO_BUTTON = '<a href="#join">Join the class</a>';
const DEMO_HTML = `<!doctype html><html><body>${DEMO_HEADING}${DEMO_BUTTON}</body></html>`;

function demoBlock(block_id: string, kind: string, part: string): Record<string, unknown> {
  const start = DEMO_HTML.indexOf(part);
  return { block_id, kind, parent_id: null, start, end: start + part.length };
}

async function installPageStandIn(page: Page) {
  const details: Record<string, unknown> = {
    'quiz.step_pages': DEMO_QUIZ,
    'map.read': DEMO_MAP,
    'page.block_map': {
      page: DEMO_PAGE_REF,
      revision: 1,
      blocks: [demoBlock('heading_1', 'heading', DEMO_HEADING), demoBlock('button_1', 'button', DEMO_BUTTON)],
    },
  };
  await page.route('**/api/command', async (route) => {
    const { command } = route.request().postDataJSON() as { command: { action: string } };
    const found = details[command.action];
    await route.fulfill({ json: found ? { ok: true, state: 'done', details: found } : { ok: false, state: 'failed', message: 'No stand-in answer.' } });
  });
  await page.route('**/api/preview**', (route) =>
    new URL(route.request().url()).searchParams.get('part') === 'checks'
      ? route.fulfill({ json: { ok: true, checks: null } })
      : route.fulfill({ contentType: 'text/html', body: DEMO_HTML }),
  );
  await page.route('**/q/*/steps', (route) =>
    route.fulfill({ json: { ok: true, data: { initial_steps: DEMO_QUIZ, initial_map: DEMO_MAP } } }),
  );
}

for (const width of WIDTHS) {
  for (const look of LOOKS) {
    test(`F93-A7: S10 the funnel map opens from the quiz with stand-in data: ${width}px ${look}`, async ({ page, baseURL }) => {
      const base = baseURL ?? 'http://127.0.0.1:3100';
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await installPageStandIn(page);
      const frame = await openPart(page, base, `/q/${DEMO_QUIZ.quiz_id}`, width, look, 'top');
      await waitReady(frame, width, look, 'top');

      const mapButton = frame.locator('[data-mode-button="map"]');
      // The stored quiz is on screen first: a map opened before it arrives would be closed by it.
      await expect(frame.getByText(DEMO_QUIZ.steps[0].step_name).first()).toBeVisible();
      await mapButton.click();
      await expect(mapButton).toHaveAttribute('aria-pressed', 'true');
      await expect(frame.locator('a.fs-map-box')).toHaveCount(DEMO_MAP.boxes.length);
      await expect(frame.locator('.fs-map-box-name')).toHaveText(DEMO_MAP.boxes.map((box: { box_name: string }) => box.box_name));
      await expect(frame.locator('[data-edge-label]')).toHaveCount(DEMO_MAP.connections.length);

      const world = frame.locator('.fs-map-world');
      await expect(world).not.toHaveAttribute('data-zoom', '1'); // the map fits itself to the screen first
      const zoom = Number(await world.getAttribute('data-zoom'));
      await frame.locator('.fs-map-canvas').focus();
      await page.keyboard.press('+');
      await expect.poll(async () => Number(await world.getAttribute('data-zoom')), { message: 'plus zooms the map' }).toBeGreaterThan(zoom);

      await expectNoSidewaysScroll(frame, 'S10 map');
      await auditKeyboard(page, frame);
      expect(errors, 'S10 raises no script error').toEqual([]);
    });

    test(`F93-A7: S6 the page editor with a stored page: ${width}px ${look}`, async ({ page, baseURL }) => {
      const base = baseURL ?? 'http://127.0.0.1:3100';
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await installPageStandIn(page);
      const frame = await openPart(page, base, '/p/campaign/page', width, look, 'top');
      await waitReady(frame, width, look, 'top');

      // The page is drawn in its locked frame with the engine's own block marks on it.
      const stored = frame.frameLocator('[data-preview-frame]');
      await expect(stored.locator('[data-fs-block-id="heading_1"]')).toContainText('Evening classes for solo owners');
      await expect(stored.locator('[data-fs-block-id="button_1"]')).toBeVisible();

      await expectNoSidewaysScroll(frame, 'S6 stored page');
      await auditKeyboard(page, frame);
      expect(errors, 'S6 raises no script error').toEqual([]);
    });
  }
}

for (const width of WIDTHS) {
  test(`F113: the board strip stands above the open campaign's page: ${width}px`, async ({ page, baseURL }) => {
    const base = baseURL ?? 'http://127.0.0.1:3100';
    await page.setViewportSize({ width, height: 800 });
    await installStandIn(page);
    const sample = JSON.parse(
      readFileSync(join(process.cwd(), 'src/components/board-strip/board-strip-events.sample.json'), 'utf8'),
    ) as unknown[];
    await page.route(/\/api\/events\?run_id=/, (route) => route.fulfill({ json: { ok: true, events: sample, open_results: ['runs/company_placeholder/run_demo_1/plan/page-plan.json'] } }));
    await seedTopSession(page, base);
    await page.goto(`${base}/p/${DEMO_RUN}/page`, { waitUntil: 'domcontentloaded' });
    await waitReady(page.mainFrame(), width, 'dark', 'top');
    const stages = page.locator('[data-slot="board-strip"] li');
    await expect(stages).toHaveText([
      'PlanDone',
      'AdsReview',
      'PicturesBlockedwe need something from you',
      'PagesBlockedour side',
      'Follow-up and trackingIn Progress',
    ]);
    const lefts = await stages.evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().left)));
    expect(new Set(lefts).size, 'one column on a phone, one row on a wide screen').toBe(width < 768 ? 1 : 5);
    await expectNoSidewaysScroll(page.mainFrame(), 'board strip');
  });
}

test('F93-A7: the frame shows its loading state, and signed out holds no data', async ({ browser, baseURL }) => {
  const base = baseURL ?? 'http://127.0.0.1:3100';

  // Loading: the frame with grey outline panels while the session is checked.
  const loadingContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const loadingPage = await loadingContext.newPage();
  try {
    await seedTopSession(loadingPage, base);
    await loadingPage.route('**/api/session', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(standInAnswer({ frame: false })),
      });
    });
    const navigation = loadingPage.goto(`${base}/?look=dark`, { waitUntil: 'domcontentloaded' });
    await loadingPage.waitForSelector('.fs-app.fs-loading', { timeout: 30_000 });
    await navigation;
    await waitReady(loadingPage.mainFrame(), 1280, 'dark', 'top');
  } finally {
    await loadingContext.close();
  }

  // Signed out: the first-party session cookie is absent, so the middleware
  // sends the bare shell to sign-in and no menu or company data is drawn.
  const signedOutContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const signedOutPage = await signedOutContext.newPage();
  try {
    await installStandIn(signedOutPage);
    await signedOutPage.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
    await signedOutPage.waitForURL((url) => url.pathname === '/sign-in', { timeout: 30_000 });
    await expect(signedOutPage.locator('nav[aria-label="Main menu"]')).toHaveCount(0);
    await expect(signedOutPage.locator('.fs-account')).toHaveCount(0);
    const text = await signedOutPage.locator('body').innerText();
    expect(text.length).toBeGreaterThan(0);
    for (const value of ['chat_demo', 'run_demo', 'approval_demo', 'Sample Bakery Co.']) {
      expect(text.includes(value), `signed out holds no "${value}"`).toBe(false);
    }
  } finally {
    await signedOutContext.close();
  }
});
