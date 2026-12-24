import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { SESSION_COOKIE } from '../../src/lib/auth/session-constants';
import { previewHtml } from '../../src/lib/files';

// F80 and F81 in a real browser: the page editor on its real address, with only
// the app's own data routes stood in. Every request the page makes is watched.

const ANSWER = JSON.parse(readFileSync(join(__dirname, '../fixtures/session-answer.json'), 'utf8'));
const EXPIRES = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const PAGE_REF = 'run_demo:solo:A';
const ADDRESS = `/p/run_demo/${encodeURIComponent(PAGE_REF)}?revision=1`;
const HEADING = '<h1>Bake at home</h1>';
const SECTION = `<section>${HEADING}<p><a href="#order">See the order form</a></p></section>`;
const SECOND_HEADING = '<h2 style="margin:0">Fresh bread every single day</h2>';
const SECOND = `<section style="text-align:center">${SECOND_HEADING}</section>`;
const HTML = `<!doctype html><html><head><title>Bakery</title></head><body>${SECTION}${SECOND}<div style="height:3000px"></div><form id="order" action="https://collect.example.test/lead"><input name="email" type="email" required><button>Send it</button></form><button type="button" onclick="this.textContent='Pressed'">Press me</button><a href="/pages">Another page</a></body></html>`;

const at = HTML.indexOf(SECTION);
const headingAt = at + '<section>'.length;
const secondAt = HTML.indexOf(SECOND);
const secondHeadingAt = HTML.indexOf(SECOND_HEADING);
const BLOCKS = [
  { block_id: 'block_section_1', kind: 'section', parent_id: null, start: at, end: at + SECTION.length },
  { block_id: 'block_heading_1', kind: 'heading', parent_id: 'block_section_1', start: headingAt, end: headingAt + HEADING.length },
  { block_id: 'block_section_2', kind: 'section', parent_id: null, start: secondAt, end: secondAt + SECOND.length },
  { block_id: 'block_heading_2', kind: 'heading', parent_id: 'block_section_2', start: secondHeadingAt, end: secondHeadingAt + SECOND_HEADING.length },
];

test.use({ actionTimeout: 15_000 });

type Sent = { action: string; inputs: Record<string, unknown> };

async function openEditor(page: Page, base: string) {
  const commands: Sent[] = [];
  const messages: Record<string, unknown>[] = [];
  await page.context().addCookies([{ name: SESSION_COOKIE, value: 'stand-in-session', url: `${base}/`, sameSite: 'Lax' }]);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const body = request.method() === 'POST' ? request.postDataJSON() : null;
    if (pathname === '/api/session') return route.fulfill({ json: { ...ANSWER, session: { ...ANSWER.session, expires_at: EXPIRES } } });
    if (pathname === '/api/preview') return route.fulfill({ contentType: 'text/html', body: previewHtml(HTML) });
    if (pathname === '/api/command') {
      const command = body.command as Sent;
      if (command.action === 'page.block_map') {
        return route.fulfill({ json: { state: 'done', message: 'Done.', details: { page: PAGE_REF, revision: 1, blocks: BLOCKS } } });
      }
      // the agent box reads which tools are linked when it opens (F74); a read is not something sent
      const read = command.action === 'design.link_state' || command.action.startsWith('page.list') || command.action.includes('version');
      if (!read) commands.push(command);
      return route.fulfill({ json: { state: 'refused', message: 'Not in this check.' } });
    }
    if (pathname.startsWith('/api/chats') && body) {
      messages.push(body);
      return route.fulfill({ status: 503, json: { ok: false, message: 'Not in this check.' } });
    }
    return route.fulfill({ status: 404, json: { ok: false } });
  });
  await page.goto(ADDRESS, { waitUntil: 'domcontentloaded' });
  const frame = page.frameLocator('iframe[data-preview-frame]');
  await expect(frame.locator('h1')).toBeVisible({ timeout: 90_000 });
  return { frame, commands, messages };
}

test('F80-A3: in Preview a link, a button and a form work inside the frame and nothing is sent', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const { frame } = await openEditor(page, new URL(baseURL!).origin);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('iframe[data-mode="preview"]')).toBeVisible();
  await expect(frame.locator('[data-fs-block-id]')).toHaveCount(0);
  const inner = await (await page.locator('iframe[data-preview-frame]').elementHandle())!.contentFrame();
  await frame.locator('h1').waitFor();

  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.frame() === inner) requests.push(request.url());
  });
  await frame.getByText('See the order form').click();
  await expect(frame.locator('#order')).toBeInViewport();
  await frame.getByText('Press me').click();
  await expect(frame.getByText('Pressed')).toBeVisible();
  await frame.getByText('Another page').click();

  const notice = page.locator('[data-form-notice]');
  await frame.getByRole('button', { name: 'Send it' }).click();
  await expect(frame.locator('input[name="email"]')).toBeFocused(); // an unfilled form is held back, as when published
  await expect(notice).toHaveCount(0);
  await frame.locator('input[name="email"]').fill('owner@example.test');
  await frame.getByRole('button', { name: 'Send it' }).click();
  await expect(notice).toHaveText('this would be sent');
  await page.waitForTimeout(500); // time for a request that must not come
  expect(requests).toEqual([]);
  await expect(frame.getByText('Pressed')).toBeVisible(); // still the same page in the frame
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('F81: hover, click, Escape, the keyboard and the 390 screen select and change words', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const { frame, commands } = await openEditor(page, new URL(baseURL!).origin);
  const heading = frame.locator('h1');
  const words = frame.locator('[data-fs-run-block="block_heading_1"]');
  const label = frame.locator('.fs81-label');
  const bar = page.locator('.fs81-textbar');
  const told = page.locator('[data-component="editor-selection"] [role="status"]').first();
  await expect(words).toHaveAttribute('tabindex', '0');

  // F81-A2
  await heading.hover();
  await expect(label).toHaveText('Heading');
  await expect(told).toHaveText('Heading block_heading_1');
  await expect(bar).toHaveCount(0);
  await heading.click();
  await expect(bar).toBeVisible();

  // F81-A3
  await page.keyboard.type(' today');
  await expect(heading).toHaveText('Bake at home today');
  await page.keyboard.press('Escape');
  await expect(heading).toHaveText('Bake at home');
  expect(commands).toEqual([]);

  // F81-A6: by keyboard alone, first wide and then at 390.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);
    commands.length = 0;
    await words.focus();
    await page.keyboard.press('Enter');
    await expect(bar).toBeVisible();
    await page.keyboard.type('!');
    await page.keyboard.press('Enter');
    await expect.poll(() => commands.map(({ action, inputs }) => [action, inputs.offset, inputs.old_text, inputs.new_text])).toEqual([
      ['page.change_text', headingAt + 4, 'Bake at home', 'Bake at home!'],
    ]);
    await expect(heading).toHaveText('Bake at home'); // refused, so the stored words stand
    await expect(page.locator('.fs81-notice')).toContainText('Not in this check.');
    const bold = bar.getByRole('button', { name: 'Bold' });
    await bold.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => commands.map(({ action }) => action)).toEqual(['page.change_text', 'page.set_style']);
    for (const part of [bar, bold]) {
      const box = (await part.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    await words.focus();
  }
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('F82: New section shows on hover on the line between two sections, covers no words, and lets every other press through', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const { frame, commands } = await openEditor(page, new URL(baseURL!).origin);
  const buttons = page.locator('.fs-blocks-gap-btn');
  const between = page.getByRole('button', { name: 'New section between section 1 and section 2 of 2' });
  const words = frame.locator('[data-fs-run-start]');
  await expect(words.first()).toHaveAttribute('tabindex', '0');
  const under = (x: number, y: number) => page.evaluate(([left, top]) => document.elementFromPoint(left, top)?.localName, [x, y]);
  const boxOf = async (target: ReturnType<Page['locator']>) => (await target.boundingBox())!;

  // Nothing is chosen and the pointer is on words: no button is seen and the words take the press.
  for (const heading of [frame.locator('h1'), frame.locator('h2')]) {
    await heading.locator('span').hover();
    const box = await boxOf(heading.locator('span'));
    expect(await under(box.x + box.width / 2, box.y + box.height / 2)).toBe('iframe');
    for (const button of await buttons.all()) await expect(button).toHaveCSS('opacity', '0');
  }

  const first = await boxOf(frame.locator('section').first());
  const second = await boxOf(frame.locator('section').last());
  const line = (first.y + first.height + second.y) / 2;
  await page.mouse.move(first.x + 300, line);
  await expect(between).toHaveCSS('opacity', '1');
  const shown = await boxOf(between);
  expect(Math.abs(shown.y + shown.height / 2 - line)).toBeLessThanOrEqual(2);
  for (const run of await words.all()) {
    const box = await boxOf(run);
    const apart = box.x + box.width <= shown.x || box.x >= shown.x + shown.width || box.y + box.height <= shown.y || box.y >= shown.y + shown.height;
    expect(apart, `the button covers no words: ${await run.textContent()}`).toBe(true);
  }

  // The pointer goes along the line onto the button, which stays and opens its menu.
  await page.mouse.move(shown.x + shown.width / 2, line, { steps: 10 });
  await page.waitForTimeout(500); // time for the page to say that the pointer left it
  await expect(between).toHaveCSS('opacity', '1');
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.getByRole('menuitem', { name: 'Ask the agent to write one here' })).toBeVisible();
  await page.keyboard.press('Escape');

  await frame.locator('h1 span').click();
  await expect(page.locator('.fs81-textbar')).toBeVisible();
  for (const button of await buttons.all()) await expect(button).toHaveCSS('opacity', '0');
  expect(commands).toEqual([]);

  // On a phone there is no hover: nothing lies over the words until a section is chosen.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 800 });
  for (const button of await buttons.all()) await expect(button).toHaveCSS('opacity', '0');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('F81-A5: Point and tell puts one chip in the agent box, sends nothing, and goes with the next message', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const { frame, commands, messages } = await openEditor(page, new URL(baseURL!).origin);
  const agent = page.locator('#fs-panel-agent');
  const point = agent.getByRole('button', { name: 'Point and tell' });
  await expect(frame.locator('[data-fs-run-block="block_heading_1"]')).toHaveAttribute('tabindex', '0');

  await point.click();
  await expect(point).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(point).toHaveAttribute('aria-pressed', 'false');

  await point.click();
  await frame.locator('h1').click();
  const chip = agent.locator('[data-component="point-and-tell-chip"]');
  await expect(chip).toHaveText(`${PAGE_REF} · Heading block_heading_1 · "Bake at home"`);
  await expect(chip).toHaveCount(1);
  await page.waitForTimeout(300); // time for a message that must not go
  expect([...commands, ...messages]).toEqual([]);

  await agent.getByLabel('Message', { exact: true }).fill('Make this shorter');
  await agent.getByRole('button', { name: 'Send' }).click();
  await expect.poll(() => JSON.stringify(messages)).toContain('Bake at home');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
