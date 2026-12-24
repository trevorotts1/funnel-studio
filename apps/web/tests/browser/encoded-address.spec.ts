import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { SESSION_COOKIE } from '../../src/lib/auth/session-constants';
import { BLOCK_TEXT } from '../../src/lib/blocks';

// F82-A6, F83-A1 and F84-A1 at the app's own addresses, whose ids carry a colon
// and so arrive as %3A. The app is the running one; only its data is stood in.

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '../fixtures', name), 'utf8'));
const WIDTH = 390;
const RUN = 'run_demo_1';
const HEAD = '<!doctype html><html><head><title>Solo</title></head><body>';
const FIRST = '<section><h1>First section</h1></section>';
const PICTURE = '<img alt="One" width="300" height="120" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">';
const SECOND = `<section>${PICTURE}${PICTURE}</section>`;
const PAGE_HTML = `${HEAD}${FIRST}${SECOND}</body></html>`;

function pageMap(page: string, revision: number) {
  const second = HEAD.length + FIRST.length;
  const picture = second + '<section>'.length;
  const block = (block_id: string, kind: string, parent_id: string | null, start: number, length: number) => ({
    block_id, kind, parent_id, start, end: start + length,
  });
  return {
    page,
    revision,
    blocks: [
      block('block_section_1', 'section', null, HEAD.length, FIRST.length),
      block('block_section_2', 'section', null, second, SECOND.length),
      block('block_picture_1', 'picture', 'block_section_2', picture, PICTURE.length),
      block('block_picture_2', 'picture', 'block_section_2', picture + PICTURE.length, PICTURE.length),
    ],
  };
}

type Command = { action: string; inputs: Record<string, any> };

async function signIn(page: Page, base: string, engine: (command: Command) => unknown) {
  await page.context().addCookies([{ name: SESSION_COOKIE, value: 'stand-in-session', url: `${base}/`, sameSite: 'Lax' }]);
  await page.route('**/api/session', (route) => route.fulfill({ json: fixture('session-answer.json') }));
  await page.route('**/api/command', (route) => {
    const details = engine(route.request().postDataJSON().command);
    return route.fulfill({ json: details ? { state: 'done', message: 'Done.', details } : { state: 'refused', message: 'Not here.' } });
  });
}

// Tabs from where the keyboard is into the bar and through it: every control
// that can be used is reached in reading order, and nothing leaves the screen.
async function tabThrough(page: Page, bar: Locator) {
  await expect(bar).toBeVisible();
  const usable = bar.locator('button:enabled, input:enabled, select:enabled');
  const names = await usable.evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
  expect(names.every(Boolean), 'every control has a name').toBe(true);
  const reached: Array<string | null> = [];
  for (let press = 0; press < 40 && reached.length < names.length; press += 1) {
    await page.keyboard.press('Tab');
    const name = await bar.evaluate((root) =>
      root.contains(document.activeElement) ? document.activeElement?.getAttribute('aria-label') : null,
    );
    if (name) reached.push(name);
  }
  expect(reached, 'Tab reaches the bar and goes through it in order').toEqual(names);
  await expectFits(page, bar);
  return names;
}

async function expectFits(page: Page, bar: Locator) {
  const boxes = await bar.evaluate((root) => {
    const stage = root.closest('.fs-editor-stage')!.getBoundingClientRect();
    const all = [root, ...root.querySelectorAll('button, input, select, label')].map((one) => {
      const { left, right, width, height } = one.getBoundingClientRect();
      return { name: one.getAttribute('aria-label') ?? one.textContent, left, right, width, height };
    });
    return { stage: { left: stage.left, right: stage.right }, all, scroll: document.documentElement.scrollWidth };
  });
  console.log(`F82-A6 at ${WIDTH}: ${JSON.stringify({ stage: boxes.stage, bar: boxes.all[0] })}`);
  expect(boxes.stage.left).toBeGreaterThanOrEqual(0);
  expect(boxes.stage.right).toBeLessThanOrEqual(WIDTH);
  for (const box of boxes.all) {
    expect(box.width * box.height, `${box.name} is drawn`).toBeGreaterThan(0);
    expect(box.left, `${box.name} starts inside the frame`).toBeGreaterThanOrEqual(boxes.stage.left - 0.5);
    expect(box.right, `${box.name} ends inside the frame`).toBeLessThanOrEqual(boxes.stage.right + 0.5);
  }
  expect(boxes.scroll, 'nothing scrolls sideways').toBeLessThanOrEqual(WIDTH);
}

test('F82-A6 and F83-A1: at 390 pixels the page of a version opens, and Tab reaches both bars, which fit', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: WIDTH, height: 800 });
  await signIn(page, baseURL!, ({ action, inputs }) =>
    action === 'page.block_map' ? pageMap(inputs.page, inputs.revision) : null,
  );
  const previews: string[] = [];
  await page.route('**/api/preview?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has('part')) return route.fulfill({ json: { ok: true, checks: null } });
    previews.push(`${query.get('campaign')} ${query.get('page')} ${query.get('revision')}`);
    return route.fulfill({ contentType: 'text/html', body: PAGE_HTML });
  });

  await page.goto(`${baseURL}/p/${RUN}/solo%3AB?revision=3`, { waitUntil: 'domcontentloaded' });
  const shown = page.frameLocator('iframe[data-preview-frame]');
  const section = shown.locator('[data-fs-block-id="block_section_2"][tabindex="0"]');
  await expect(section).toBeVisible({ timeout: 90_000 });
  expect(new Set(previews)).toEqual(new Set([`${RUN} solo:B 3`]));

  await section.press('Enter');
  const sectionBar = page.getByRole('toolbar', { name: BLOCK_TEXT.section_toolbar });
  const names = await tabThrough(page, sectionBar);
  expect(names).toEqual([BLOCK_TEXT.up, BLOCK_TEXT.change, BLOCK_TEXT.delete, BLOCK_TEXT.more]); // the last section cannot move down
  await page.keyboard.press('Enter');
  await expect(sectionBar.getByRole('menuitem', { name: BLOCK_TEXT.hide_section })).toBeVisible();
  await expectFits(page, sectionBar);

  await shown.locator('[data-fs-block-id="block_picture_1"]').press('Enter');
  const pictureBar = page.getByRole('toolbar', { name: BLOCK_TEXT.picture_toolbar });
  await tabThrough(page, pictureBar);
});

test('F84-A1: /q/<quiz> opens, lists the frame and every step, and shows the preview of the one chosen', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const { steps, map } = fixture('engine/quiz.json').after_add; // real F72 and F70 answers
  await signIn(page, baseURL!, ({ action }) => (action === 'quiz.step_pages' ? steps : action === 'map.read' ? map : null));
  await page.route('**/q/run-a%3Aquiz/steps', (route) =>
    route.fulfill({ json: { ok: true, data: { initial_steps: steps, initial_map: map, campaign_run_id: 'run-a' } } }),
  );
  await page.route('**/api/preview?*', (route) => {
    const shown = new URL(route.request().url()).searchParams.get('page');
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><h1>Stored ${shown}</h1></body></html>` });
  });

  await page.goto(`${baseURL}/q/run-a%3Aquiz`, { waitUntil: 'domcontentloaded' });
  const column = page.getByRole('list', { name: 'Steps' }).locator('[data-page-ref]');
  await expect(column).toHaveCount(steps.steps.length + 1, { timeout: 90_000 });
  const pages = [steps.frame.frame_page, ...steps.steps.map((step: { preview_page: string }) => step.preview_page)];
  expect(await column.evaluateAll((all) => all.map((one) => one.getAttribute('data-page-ref')))).toEqual(pages);
  for (const [index, ref] of pages.entries()) {
    await column.nth(index).getByRole('button').first().click();
    await expect(page.frameLocator('iframe[data-preview-frame]').getByRole('heading')).toHaveText(`Stored ${ref.replace('run-a:', '')}`);
  }
});
