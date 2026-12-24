import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Frame } from '@playwright/test';

// JOINS1 — the framed app under a stand-in Command Center: the pass opens Home,
// and the menu and the app's plain links stay in the frame, signed in. The
// parent is a stand-in on https, because the app hears a pass only from there.

const CC = 'https://cc.example.test';
const ANSWER = JSON.parse(readFileSync(join(__dirname, '../fixtures/session-answer.json'), 'utf8'));

// Chrome asks before a public site loads from this computer; the stand-in counts as one.
test.use({ launchOptions: { args: ['--disable-features=LocalNetworkAccessChecks'] } });

test('JOINS1: screens open and stay signed in inside the Command Center frame', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  const APP = new URL(baseURL!).origin;
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  const pass = {
    company_id: 'company_demo',
    owner_id: 'owner_demo',
    pass_id: 'pass_demo',
    issued_at: iso(issued.getTime()),
    expires_at: iso(issued.getTime() + 60_000),
    audience: 'https://app.example.test',
    box_id: 'box_demo',
    signature: 'stand-in-signature',
  };

  await page.route(`${CC}/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><body style="margin:0"><iframe id="app" src="${APP}/embed" style="border:0;width:100vw;height:100vh"></iframe>
<script>addEventListener('message', (e) => { if (e.origin === '${APP}') e.source.postMessage({ type: 'ufa:pass', pass: ${JSON.stringify(pass)} }, '${APP}'); });</script>`,
    }),
  );
  let failNext = false;
  await page.route(`${APP}/api/session`, async (route) => {
    const request = route.request();
    if (request.method() === 'POST' && failNext) {
      failNext = false;
      await route.fulfill({ status: 503, json: { ok: false, message: 'Not available.' } });
    } else if (request.method() === 'POST') {
      const now = Math.floor(Date.now() / 1000) * 1000;
      await route.fulfill({
        json: { ok: true, session: { token: 'stand-in-frame', issued_at: iso(now), expires_at: iso(now + 3_600_000) } },
      });
    } else if (request.headers()['x-ufa-session'] === 'stand-in-frame') {
      await route.fulfill({ json: { ...ANSWER, frame: true } });
    } else {
      await route.fulfill({ status: 401, json: { ok: false } });
    }
  });
  // The local server has no database: this company simply has no records yet.
  await page.route(`${APP}/api/records?*`, (route) => route.fulfill({ json: { ok: true, alerts: [], ideas: [] } }));
  // No box is paired on the local server, so its frame rule names nobody.
  await page.route(`${APP}/embed`, async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers['content-security-policy'];
    await route.fulfill({ response, headers });
  });

  await page.goto(`${CC}/funnel-studio`);
  const frame = (await (await page.waitForSelector('#app')).contentFrame()) as Frame;
  await expect(frame.getByLabel('Starters', { exact: true })).toBeVisible({ timeout: 90_000 });

  // Every screen of the menu opens in place and the owner stays signed in.
  const menu = frame.locator('nav[aria-label="Main menu"]');
  for (const name of ['Alerts', 'Ads', 'Results', 'Pages', 'Quizzes', 'Tests', 'Leads', 'Brain', 'Ideas', 'Team', 'Settings', 'Help']) {
    await menu.locator(`a[href="/embed/${name.toLowerCase()}"]`).click();
    await expect(frame.getByRole('heading', { level: 1, name, exact: true })).toBeVisible({ timeout: 90_000 });
    await expect(frame.locator('[data-status="signed_in"]')).toBeVisible();
  }

  // One failed trade after a menu click leaves the screen open.
  failNext = true;
  const failed = page.waitForResponse((response) => response.url().endsWith('/api/session') && response.status() === 503);
  await menu.locator('a[href="/embed/brain"]').click();
  await failed;
  await page.waitForTimeout(1_000); // time for the frame to act on the answer
  await expect(frame.getByRole('heading', { level: 1, name: 'Brain', exact: true })).toBeVisible();
  await expect(frame.locator('[data-status="signed_in"]')).toBeVisible();

  // A plain app link, the way cards, lists and the chat list write them.
  await frame.evaluate(() => {
    const link = document.createElement('a');
    link.href = '/pages?campaign=run-7';
    link.id = 'plain-link';
    link.textContent = 'plain link';
    document.querySelector('.fs-screen')?.prepend(link);
  });
  await frame.locator('#plain-link').click();
  await expect(frame.getByRole('heading', { level: 1, name: 'Pages' })).toBeVisible({ timeout: 90_000 });
  expect(frame.url()).toBe(`${APP}/embed/pages?campaign=run-7`);
  await expect(frame.locator('[data-status="signed_in"]')).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
