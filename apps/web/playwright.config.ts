import { defineConfig } from '@playwright/test';

// The phase's one browser test (F65 first version; F93 completes it). One
// worker, one page at a time, stand-in data only. It never runs on the build
// Mac: GitHub runs it at the marks and, on the second Mac, ufa_browser.sh runs
// it through its own hidden Chrome.

const PORT = Number(process.env.FS_BROWSER_PORT ?? 3100);
const HOST = '127.0.0.1';
const baseURL = process.env.FS_BASE_URL ?? `http://${HOST}:${PORT}`;

export default defineConfig({
  testDir: './tests/browser',
  testMatch: /.*\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // A shared cause breaks every test: stop early so GitHub prints the errors
  // instead of cancelling the job at its time limit.
  maxFailures: process.env.CI ? 10 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    baseURL,
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  webServer: {
    command: `npm run dev -- -p ${PORT} --hostname ${HOST}`,
    // Wait for the port, not a page: before F74's page lands there is no 200 address.
    port: PORT,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
