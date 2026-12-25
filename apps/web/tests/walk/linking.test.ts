// One client linked on the real screens: the support console, the whole Command Center and the app, pressed in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import '../setup/safe-assert';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { serializeSessionCookie, type Session } from '../../src/lib/auth/session';
import { startStack, until, type Box } from './stack';

const SHOTS = process.env.WALK_SHOTS ?? '';
const SEED = `
import sys
from ufa.campaign.composition import compose
from ufa.core.contracts import records
engine = compose()
engine.move.save_campaign(records.new("campaign", client_id="default", workspace_id="ws-box", location_id="loc-box",
    run_id="run-spring", offer_revision=1, revision=1, goal="Fill the spring bread class"))
engine.move.save_campaign(records.new("campaign", client_id="default", workspace_id="ws-box", location_id="loc-box",
    run_id="run-summer", offer_revision=1, revision=1, goal="Sell the summer cake box"))
engine.store.put("quiz", records.new("stored_record", client_id="default", workspace_id="ws-box", location_id="loc-box",
    run_id="run-spring", kind="quiz", record_id="quiz-1", revision=1, body={}))
engine.store.add_job(records.new("job", client_id="default", workspace_id="ws-box", location_id="loc-box", run_id="run-spring", job_id="job-1",
    request_key="run-spring:job-1", step="page.assemble", action="page.build", inputs={"page_key": "solo"}, doer="agent",
    department="web-development", state="queued", created_at="2026-12-22T14:30:00Z", runner=None, claimed_until=None, result_ref=None))
print("seeded")
`;
const STOP_THE_JOB = `
from ufa.campaign.composition import compose
print("stopped", compose().store.stop_jobs("default", "run-spring"))
`;

test('LINKING: one client on the real screens', async (t) => {
  const stack = await startStack(() => ({ text: 'Hello.' }));
  let browser = null as Browser | null;
  const shots: string[] = [];
  const seen: string[] = [];
  const shot = async (page: Page, name: string) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: `${SHOTS}/${String(shots.push(name)).padStart(2, '0')}-${name}.png`, fullPage: true });
  };
  // Every step runs, also after a red one: the walk is there to find all faults at once.
  const step = (name: string, run: () => Promise<void>) => t.test(name, { timeout: 180_000 }, async () => {
    try {
      await run();
    } catch (error) {
      console.log(`\nRED ${name}\nnot answered well: ${seen.splice(0).join('\n  ')}`);
      throw error;
    }
  });
  const watch = (page: Page, who: string) => {
    page.on('response', async (response) => {
      const url = new URL(response.url());
      if (response.status() >= 400) seen.push(`${who} ${response.request().method()} ${url.pathname} ${response.status()} ${(await response.text().catch(() => '')).slice(0, 200)}`);
    });
    page.on('pageerror', (error) => seen.push(`${who} page error: ${error.message.slice(0, 200)}`));
  };
  const open = async (width: number, height = 900) => {
    browser ??= await chromium.launch({ args: ['--host-resolver-rules=MAP *.example.test 127.0.0.1'] });
    return browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height } });
  };
  const [a, b] = stack.boxes;
  try {
    const supportContext = await open(1280);
    const cookie = serializeSessionCookie(
      { token: stack.supportToken, expires_at: new Date(Date.now() + 3_600_000).toISOString() } as Session, Date.now()).split(';')[0];
    await supportContext.addCookies([{ name: cookie.slice(0, cookie.indexOf('=')), value: cookie.slice(cookie.indexOf('=') + 1), url: stack.app, secure: true, httpOnly: true }]);
    const admin = await supportContext.newPage();
    watch(admin, 'admin');
    const codes: string[] = [];
    const card = (name: string) => admin.locator(`section[aria-label="Company ${name}"]`);

    await step('support makes two companies and a pairing code each, in the console', async () => {
      await admin.goto(`${stack.app}/admin`);
      for (const [name, box] of [['Linking Bakery', a], ['Linking Florist', b]] as Array<[string, Box]>) {
        await admin.getByLabel('New company name').fill(name);
        await admin.getByRole('button', { name: 'Make company' }).click();
        await card(name).waitFor({ timeout: 20_000 });
        await admin.getByRole('button', { name: 'Refresh' }).and(admin.locator(':enabled')).waitFor();
        await card(name).getByLabel(`Owner email for ${name}`).fill(box.owner);
        await card(name).getByRole('button', { name: 'Make pairing code' }).click();
        const line = admin.getByText(`Pairing code for ${name}`);
        await line.waitFor({ timeout: 20_000 });
        codes.push((await line.locator('code').innerText()).trim());
      }
      stack.secrets.push(...codes);
      await shot(admin, 'support-console');
    });

    const [ownerA, ownerB] = [await open(1280), await open(1280)] as BrowserContext[];
    const settings = await ownerA.newPage();
    watch(settings, 'cc');
    const connectCard = (page: Page) => page.locator('section', { hasText: 'Connect Funnel Studio' }).last();

    await step('Settings of the real Command Center shows Connect Funnel Studio', async () => {
      await settings.goto(`${a.address}/settings`);
      await connectCard(settings).getByLabel('One-time code').waitFor({ timeout: 60_000 });
      await shot(settings, 'settings-before');
    });
    await step('a wrong code is refused in plain words', async () => {
      await connectCard(settings).getByLabel('One-time code').fill('not-a-real-code-1234');
      await connectCard(settings).getByRole('button', { name: 'Connect' }).click();
      const said = connectCard(settings).getByRole('alert');
      await said.waitFor({ timeout: 20_000 });
      console.log('SAID wrong code:', await said.innerText());
      await shot(settings, 'wrong-code');
    });
    await step('the pairing code connects', async () => {
      await connectCard(settings).getByLabel('One-time code').fill(codes[0]);
      await connectCard(settings).getByRole('button', { name: 'Connect' }).click();
      await settings.getByText('Connected to Funnel Studio').waitFor({ timeout: 20_000 });
      await shot(settings, 'connected');
    });

    const bring = async (page: Page, name: string) => {
      await connectCard(page).getByRole('button', { name: 'Bring my Convert & Flow sign-in from this box' }).click();
      await connectCard(page).getByRole('listitem').first().waitFor({ timeout: 20_000 });
      const text = await connectCard(page).innerText();
      console.log(`SAID ${name}:`, text.replace(/\s*\n\s*/g, ' | '));
      await shot(page, name);
      return text;
    };
    const sendThem = async (page: Page, name: string) => {
      await connectCard(page).getByRole('button', { name: 'Yes, send them' }).click();
      const end = connectCard(page).getByText('Convert & Flow is linked in Funnel Studio.').or(connectCard(page).getByRole('alert'));
      await end.waitFor({ timeout: 40_000 });
      const text = await end.innerText();
      console.log(`SAID ${name}:`, text);
      await shot(page, name);
      return text;
    };
    await step('a box with nothing stored says so and offers nothing to send', async () => {
      assert.match(await bring(settings, 'nothing-on-the-box'), /does not hold/);
      assert.equal(await settings.getByRole('button', { name: 'Yes, send them' }).count(), 0);
      await settings.getByRole('button', { name: 'Cancel' }).click();
    });
    await step('the box of the first client holds two campaigns, a quiz and a running job', async () => {
      assert.match(await stack.onBox(a, '-c', SEED), /seeded/);
    });
    await step('right after pairing, a box without a stored sign-in token sends its account', async () => {
      stack.keepOnBox(a, ['GOHIGHLEVEL_LOCATION_ID', 'GOHIGHLEVEL_API_KEY']);
      assert.match(await bring(settings, 'two-of-three'), /Sign-in token \(not on this box\)/);
      assert.match(await sendThem(settings, 'sent-before-the-move'), /is linked.*Next, move your campaigns below/);
      assert.deepEqual(stack.rows("select state from public.caf_connections where state = 'linked'"), [{ state: 'linked' }]);
    });

    await step('support cannot switch the app on before the move, and is told why', async () => {
      await admin.getByRole('button', { name: 'Refresh' }).click();
      await card('Linking Bakery').getByRole('button', { name: 'Turn app on' }).click();
      const said = admin.getByText('not moved into the app yet');
      await said.waitFor({ timeout: 20_000 });
      console.log('SAID early switch:', await said.innerText());
      assert.doesNotMatch(await said.innerText(), /python3/);
      await shot(admin, 'early-switch');
    });
    await step('before it is on, the app says so inside Command Center', async () => {
      const page = await ownerA.newPage();
      watch(page, 'frame-off');
      await page.goto(`${a.address}/funnel-studio`);
      const frame = page.frameLocator('iframe[title="Funnel Studio"]');
      await frame.getByText('not turned on').waitFor({ timeout: 60_000 });
      await shot(page, 'app-off');
      await page.close();
    });
    const look = async (page: Page, name: string) => {
      await connectCard(page).getByRole('button', { name: 'Move my campaigns from this box' }).click();
      await connectCard(page).getByText('This box holds').or(connectCard(page).getByText('Your campaigns are in')).or(connectCard(page).getByRole('alert')).first().waitFor({ timeout: 40_000 });
      const text = (await connectCard(page).innerText()).replace(/\s*\n\s*/g, ' | ');
      console.log(`SAID ${name}:`, text);
      await shot(page, name);
      return text;
    };
    const moveThem = async (page: Page, name: string) => {
      await connectCard(page).getByRole('button', { name: 'Yes, move them' }).click();
      const end = connectCard(page).getByText('Your campaigns are in Funnel Studio').or(connectCard(page).getByRole('alert'));
      await end.waitFor({ timeout: 100_000 });
      console.log(`SAID ${name}:`, await end.innerText());
      await shot(page, name);
      return end.innerText();
    };
    const inTheApp = () => stack.rows("select kind, record_id, revision, seq from ufa.records where kind in ('campaign', 'campaign_move') order by seq, kind, revision");
    const second = await ownerA.newPage();
    watch(second, 'cc-second-tab');
    await step('the card says how many campaigns the box holds, in two open pages', async () => {
      await second.goto(`${a.address}/settings`);
      for (const page of [settings, second]) assert.match(await look(page, 'count'), /This box holds 2 campaigns\..*0 pages and 1 quiz\./);
    });
    await step('a move that cannot start says why', async () => {
      assert.match(await moveThem(settings, 'move-refused'), /work running on this box, so nothing was moved/);
      assert.match(await stack.onBox(a, '-c', STOP_THE_JOB), /job-1/);
    });
    await step('the same button again moves both campaigns; a second press elsewhere moves nothing again', async () => {
      assert.match(await moveThem(settings, 'moved'), /Your campaigns are in Funnel Studio/);
      const before = JSON.stringify(await inTheApp());
      assert.match(before, /run-spring.*run-summer|run-summer.*run-spring/);
      assert.match(await moveThem(second, 'moved-second-press'), /Your campaigns are in Funnel Studio/);
      assert.equal(JSON.stringify(await inTheApp()), before);
      await second.reload();
      await second.getByText('Connected to Funnel Studio').waitFor({ timeout: 30_000 });
      assert.match(await look(second, 'look-after-the-move'), /Your campaigns are in Funnel Studio/);
      await second.close();
    });
    await step('support switches the app on', async () => {
      await admin.getByRole('button', { name: 'Refresh' }).click();
      await card('Linking Bakery').getByText('Campaigns not moved yet').waitFor({ state: 'detached', timeout: 20_000 });
      await card('Linking Bakery').getByRole('button', { name: 'Turn app on' }).click();
      await card('Linking Bakery').getByText('App on').waitFor({ timeout: 20_000 });
      await shot(admin, 'app-on');
    });
    await step('with the sign-in token stored later, the card sends all three', async () => {
      stack.keepOnBox(a, ['GOHIGHLEVEL_LOCATION_ID', 'GOHIGHLEVEL_API_KEY', 'GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN']);
      await settings.reload();
      await settings.getByText('Connected to Funnel Studio').waitFor({ timeout: 30_000 });
      assert.doesNotMatch(await bring(settings, 'all-three'), /not on this box/);
      assert.match(await sendThem(settings, 'sent-all-three'), /is linked.*Nothing on this box is left to move/);
    });
    await step('the menu of Command Center opens the app with the moved campaign and the link', async () => {
      const page = await ownerA.newPage();
      watch(page, 'frame');
      await page.goto(`${a.address}/tasks/all`);
      const entry = page.getByRole('link', { name: 'Funnel Studio' }).and(page.locator(':visible')).first();
      if (!(await entry.waitFor({ timeout: 30_000 }).then(() => true, () => false))) {
        await shot(page, 'home-without-entry');
        console.log('NO ENTRY on the first page:', page.url(), await page.evaluate(async () => (await fetch('/api/funnel-studio/pair')).text()), (await page.locator('body').innerText()).slice(0, 600));
        throw new Error('no Funnel Studio entry');
      }
      await shot(page, 'menu-entry');
      await entry.click();
      const frame = page.frameLocator('iframe[title="Funnel Studio"]');
      await frame.locator('.fs-app[data-gate="ok"]').waitFor({ timeout: 90_000 });
      await shot(page, 'app-home');
      await page.waitForTimeout(3000);
      console.log('SAID home:', (await frame.locator('body').innerText()).slice(0, 1500).replace(/\s*\n\s*/g, ' | '));
      assert.equal(await frame.getByText('Start your first campaign here.').count(), 0, 'the moved campaign counts');
      const places = ['/embed/c', '/embed/overview', '/embed/pages', '/embed/results', '/embed/settings'];
      const links = await frame.locator('nav[aria-label="Main menu"] a').evaluateAll((all) => all.map((one) => one.getAttribute('href')));
      console.log('MENU', links.join(' '), places.length);
      for (const href of links.filter((one) => one?.startsWith('/embed'))) {
        await frame.locator(`nav[aria-label="Main menu"] a[href="${href}"]`).first().click();
        await page.waitForTimeout(2500);
        const words = (await frame.locator('body').innerText()).replace(/\s*\n\s*/g, ' | ');
        const at = words.search(/spring|run-spring/i);
        console.log('SAID place', href, at < 0 ? 'no campaign named' : words.slice(Math.max(0, at - 80), at + 80), '::', words.slice(260, 760));
        await shot(page, `place-${href?.replace(/\W+/g, '-')}`);
      }
      await frame.locator('nav[aria-label="Main menu"] a[href="/embed/c/new"]').first().click();
      await frame.getByText('Fill the spring bread class').first().click();
      await page.waitForTimeout(3000);
      console.log('SAID moved campaign:', (await frame.locator('body').innerText()).replace(/\s*\n\s*/g, ' | ').slice(200, 900));
      await shot(page, 'moved-campaign');
      const board = await stack.rows("select kind, record_id, client_id, text::jsonb->'body'->>'goal' as goal, text::jsonb->>'goal' as goal2 from ufa.records where kind in ('campaign','binding')");
      console.log('ROWS', JSON.stringify(board));
    });
    await step('on a phone the owner lands in the app as a top page', async () => {
      const phone = await open(390, 844);
      const page = await phone.newPage();
      watch(page, 'phone');
      await page.goto(`${a.address}/funnel-studio`);
      await page.waitForURL(`${stack.app}/**`, { timeout: 60_000 });
      await page.locator('.fs-app[data-gate="ok"]').waitFor({ timeout: 60_000 });
      await shot(page, 'phone');
      await phone.close();
    });
    await step('a used code and another company\'s account are refused in plain words', async () => {
      const page = await ownerB.newPage();
      watch(page, 'cc-b');
      await page.goto(`${b.address}/settings`);
      await connectCard(page).getByLabel('One-time code').fill(codes[0]);
      await connectCard(page).getByRole('button', { name: 'Connect' }).click();
      await connectCard(page).getByRole('alert').waitFor({ timeout: 20_000 });
      console.log('SAID used code:', await connectCard(page).getByRole('alert').innerText());
      await connectCard(page).getByLabel('One-time code').fill(codes[1]);
      await connectCard(page).getByRole('button', { name: 'Connect' }).click();
      await page.getByText('Connected to Funnel Studio').waitFor({ timeout: 20_000 });
      stack.keepOnBox(b, ['GOHIGHLEVEL_LOCATION_ID', 'GOHIGHLEVEL_API_KEY']);
      await bring(page, 'b-two-of-three');
      assert.match(await sendThem(page, 'b-taken'), /linked to another company/);
    });
    await step('a new client with no campaign: the link alone is enough, and support switches the app on', async () => {
      const page = await ownerB.newPage();
      watch(page, 'cc-new-client');
      stack.keepOnBox(b, ['GOHIGHLEVEL_LOCATION_ID', 'GOHIGHLEVEL_API_KEY'], 'B');
      await page.goto(`${b.address}/settings`);
      await page.getByText('Connected to Funnel Studio').waitFor({ timeout: 30_000 });
      assert.match(await bring(page, 'new-client-asks'), /If this box holds no campaign/);
      assert.match(await sendThem(page, 'new-client-linked'), /is linked.*Nothing on this box is left to move/);
      await admin.getByRole('button', { name: 'Refresh' }).click();
      await card('Linking Florist').getByText('Campaigns not moved yet').waitFor({ state: 'detached', timeout: 20_000 });
      await card('Linking Florist').getByRole('button', { name: 'Turn app on' }).click();
      await card('Linking Florist').getByText('App on').waitFor({ timeout: 20_000 });
      await shot(admin, 'new-client-on');
      await page.goto(`${b.address}/funnel-studio`);
      const frame = page.frameLocator('iframe[title="Funnel Studio"]');
      await frame.locator('.fs-app[data-gate="ok"]').waitFor({ timeout: 90_000 });
      await frame.getByText('Start your first campaign here.').first().waitFor({ timeout: 30_000 });
      await shot(page, 'new-client-home');
    });
    await step('nothing on the way printed a secret', async () => {
      const logs = stack.logs(1 << 24);
      assert.deepEqual(stack.secrets.filter((value) => logs.includes(value)).length, 0);
    });
    console.log('ANSWERS OF 400 AND MORE:\n' + seen.join('\n'));
  } finally {
    if (process.env.WALK_LOGS) console.log(stack.logs(3000));
    await (browser as Browser | null)?.close();
    await stack.stop();
  }
});
