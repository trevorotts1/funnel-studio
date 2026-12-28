// F93-A1 — the sign-in wall across the whole app: every route under
// apps/web/src/app/api/ refuses a caller with no session and returns no
// company data, and the page shell holds none. node:test + node:assert only;
// stand-in data only, no network, no credential and no live service.

import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { AppFrame } from '../../src/components/frame/AppFrame';
import { APP_OFF_MESSAGE, resolveAppRoute } from '../../src/components/frame/access';
import { parseFrameSession, type FrameCompany } from '../../src/components/frame/session';
import {
  decideRequest,
  isPublicApiMethod,
  isPublicPagePath,
  requiresPageSession,
} from '../../src/lib/auth/route-policy';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const appDir = join(webRoot, 'src/app');
const srcDir = join(webRoot, 'src');
const fixturesDir = join(webRoot, 'tests/fixtures');

const APP = 'https://app.example.test';

// Any key that would carry company data out of a route answer.
const COMPANY_DATA_KEYS = [
  'company_id',
  'company_name',
  'companies',
  'chats',
  'turns',
  'dashboards',
  'notes',
  'session',
  'knowledge_files',
  'memberships',
  'tiles',
  'data',
  'approvals',
  'waiting_on_you',
  'events',
  'jobs',
  'pages',
  'rows',
  'links',
  'state',
  'approval',
];

// Values that appear in the saved contract/session samples. No refused answer
// and no signed-out shell may echo any of them.
const SAMPLE_VALUES = [
  'company_demo',
  'Sample Bakery Co.',
  'owner_demo',
  'chat_demo',
  'run_demo',
  'approval_demo',
  'standin-session',
  'standin-token',
];

function walkFiles(dir: string, skip: string[] = ['node_modules']): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    if (skip.includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walkFiles(full, skip));
    else found.push(full);
  }
  return found;
}

function routePathFromFile(file: string): string {
  const rel = relative(appDir, dirname(file)).split('\\').join('/');
  // Next dynamic segments are filled with a harmless opaque value.
  return '/' + rel.replace(/\[\[[^\]]+\]\]|\[[^\]]+\]/g, 'sample');
}

function collectKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      into.add(key);
      collectKeys(item, into);
    }
  }
  return into;
}

function assertNoCompanyData(response: Response, body: string, label: string): void {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (parsed !== null) {
    const keys = collectKeys(parsed);
    for (const key of COMPANY_DATA_KEYS) {
      assert.equal(keys.has(key), false, `${label}: no company data key "${key}"`);
    }
    const text = JSON.stringify(parsed);
    for (const value of SAMPLE_VALUES) {
      assert.equal(text.includes(value), false, `${label}: no sample company value "${value}"`);
    }
  }
  for (const value of SAMPLE_VALUES) {
    assert.equal(body.includes(value), false, `${label}: refusal does not echo "${value}"`);
  }
  assert.equal(response.headers.get('set-cookie'), null, `${label}: no set-cookie header`);
  assert.deepEqual(response.headers.getSetCookie(), [], `${label}: no set-cookie values`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

test('F93-A1: every route under apps/web/src/app/api/ refuses a caller with no session and returns no company data', async () => {
  const apiDir = join(appDir, 'api');
  const routeFiles = walkFiles(apiDir)
    .filter((file) => file.endsWith('/route.ts'))
    .sort();
  assert.ok(routeFiles.length >= 20, `the walk finds the API routes (found ${routeFiles.length})`);

  const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];
  const seen = new Set<string>();
  const publicOnly = new Set<string>();

  for (const file of routeFiles) {
    const routePath = routePathFromFile(file);
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const methods = httpMethods.filter((method) => typeof mod[method] === 'function');
    assert.ok(methods.length > 0, `${routePath} exports at least one HTTP method`);

    for (const method of methods) {
      const label = `${method} ${routePath}`;
      seen.add(label);
      const handler = mod[method] as (request: Request, context: unknown) => Promise<Response>;
      const request = new Request(`${APP}${routePath}`, {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: method === 'GET' || method === 'HEAD' ? undefined : '{}',
      });

      let response: Response;
      try {
        response = await handler(request, {
          params: Promise.resolve({ approvalId: 'sample', chatId: 'sample', fileId: 'sample', dashboardId: 'sample' }),
        });
      } catch (error) {
        assert.fail(`${label} threw instead of refusing an anonymous caller: ${String(error)}`);
      }
      const body = await response.text();
      const publicMethod = isPublicApiMethod(routePath, method);

      if (publicMethod) {
        // Only the two public entry points may answer without a session, and
        // even they never hand out company data to an anonymous caller.
        publicOnly.add(label);
        assert.ok([400, 401, 403, 404, 409, 422, 503].includes(response.status), `${label}: public refusal status (got ${response.status})`);
        assertNoCompanyData(response, body, `${label} (public)`);
      } else {
        assert.ok(
          response.status === 401 || response.status === 403,
          `${label} refuses a caller with no session (got ${response.status}: ${body.slice(0, 140)})`,
        );
        assertNoCompanyData(response, body, label);
      }
    }
  }

  // The walk covers every route file on disk under app/api.
  const expected = routeFiles.map((file) => routePathFromFile(file));
  for (const routePath of expected) {
    const covered = [...seen].some((entry) => entry.endsWith(` ${routePath}`));
    assert.ok(covered, `${routePath} is walked`);
  }
  assert.ok(seen.has('GET /api/session'), 'walk covers GET /api/session');
  assert.ok(seen.has('POST /api/session'), 'walk covers POST /api/session');
  assert.ok(seen.has('POST /api/pair'), 'walk covers POST /api/pair');
  assert.ok(seen.has('GET /api/preview'), 'walk covers the private preview route');
  assert.ok(seen.has('GET /api/files/sample'), 'walk covers the file-link route');
  assert.ok(seen.has('POST /api/v1/doors'), 'walk covers the signed door route');

  // Public entry points: session POST, pair POST, and the two Google sign-in GETs.
  assert.deepEqual([...publicOnly].sort(), [
    'GET /api/auth/google',
    'GET /api/auth/google/callback',
    'POST /api/pair',
    'POST /api/session',
  ]);

  // Every API route is passed through by middleware, never redirected and
  // never given a cookie read there: the handler itself refuses first.
  for (const entry of seen) {
    const routePath = entry.split(' ')[1];
    assert.equal(decideRequest({ pathname: routePath, method: 'GET', hasSessionToken: false }).kind, 'next');
    assert.equal(requiresPageSession(routePath), false);
  }
});

test('F93-A1: every page needs a session unless it is public, and the page shell holds no company data', () => {
  const pageFiles = walkFiles(appDir)
    .filter((file) => file.endsWith('/page.tsx'))
    .sort();
  assert.ok(pageFiles.length >= 15, `the walk finds the pages (found ${pageFiles.length})`);
  const seenPages = new Set<string>();
  for (const file of pageFiles) {
    const pagePath = routePathFromFile(file);
    seenPages.add(pagePath);
    const decision = decideRequest({ pathname: pagePath, method: 'GET', hasSessionToken: false });
    if (isPublicPagePath(pagePath)) {
      assert.equal(decision.kind, 'next', `${pagePath} is public`);
      assert.equal(requiresPageSession(pagePath), false);
    } else {
      assert.equal(decision.kind, 'redirect', `${pagePath} needs a session`);
      if (decision.kind === 'redirect') assert.equal(decision.location, '/sign-in');
      assert.equal(requiresPageSession(pagePath), true);
      assert.equal(decideRequest({ pathname: pagePath, method: 'GET', hasSessionToken: true }).kind, 'next');
    }
  }
  assert.ok(seenPages.has('/sign-in'));
  assert.ok(seenPages.has('/embed/sample'));
  assert.ok(seenPages.has('/brain'));
  assert.ok(seenPages.has('/pages'));

  // Page files that read the session on the server send a refused caller to
  // sign-in; none renders without a session token.
  for (const rel of ['settings', 'ads', 'alerts', 'ideas', 'team', 'help']) {
    const text = readFileSync(join(appDir, rel, 'page.tsx'), 'utf8');
    assert.match(text, /pageCaller\(\)/, `/${rel} asks pageCaller`);
    assert.match(text, /redirect\('\/sign-in'\)/, `/${rel} redirects a refused caller`);
  }

  // The shell: root layout, not-found, global styles, the frame and the shared
  // primitives. None imports a fixture or names a sample record.
  const shellFiles = [
    join(appDir, 'layout.tsx'),
    join(appDir, 'not-found.tsx'),
    join(appDir, 'globals.css'),
    ...walkFiles(join(srcDir, 'components/frame')),
    ...walkFiles(join(srcDir, 'components/ui')),
  ].filter((file) => /\.(ts|tsx|css)$/.test(file));
  assert.ok(shellFiles.length >= 10, 'the shell files are found');
  for (const file of shellFiles) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('tests/fixtures'), false, `${relative(repoRoot, file)} imports no fixture`);
    assert.equal(/campaign_run_ids|chat_campaign_links|\bcompany_demo\b|\bchat_demo\b|\brun_demo\b/.test(text), false, `${relative(repoRoot, file)} holds no stored record`);
  }

  // The shell's only server call is the session answer; it never loads a
  // campaign, chat, page or approval on its own.
  const shellCalls = shellFiles.filter((file) => readFileSync(file, 'utf8').includes('fetch('));
  assert.deepEqual(shellCalls, [], 'the shell calls the server only through apiFetch');
  const routerText = readFileSync(join(srcDir, 'components/frame/AppFrameRouter.tsx'), 'utf8');
  assert.equal((routerText.match(/apiFetch\(/g) ?? []).length, 1, 'the shell has exactly one server call');
  assert.ok(routerText.includes('apiFetch(SESSION_ROUTE'));

  // Rendered shells: signed out, not turned on, not found and loading all
  // carry no company data.
  const fixture = JSON.parse(readFileSync(join(fixturesDir, 'session-answer.json'), 'utf8')) as unknown;
  const session = parseFrameSession(fixture);
  assert.ok(session?.company, 'the sample session parses');
  const company = session!.company as FrameCompany;
  const onCompany: FrameCompany = { ...company, app_on: true };
  const offCompany: FrameCompany = { ...company, app_on: false };

  const DATA_VALUES = ['chat_demo', 'run_demo', 'approval_demo', 'standin-session', 'standin-token'];
  const cases: Array<[string, Record<string, unknown>, readonly string[]]> = [
    ['signed out', { session: null, pathname: '/' }, SAMPLE_VALUES],
    ['signed out framed', { session: null, pathname: '/team', frame: true }, SAMPLE_VALUES],
    ['app off at /', { session: { company: offCompany }, pathname: '/' }, SAMPLE_VALUES],
    ['app off elsewhere', { session: { company: offCompany }, pathname: '/team' }, SAMPLE_VALUES],
    ['loading', { loading: true, session: null }, SAMPLE_VALUES],
    ['not found', { session: { company: onCompany }, pathname: '/not-a-screen' }, DATA_VALUES],
  ];
  for (const [label, props, hidden] of cases) {
    const frameProps = props as Partial<Parameters<typeof AppFrame>[0]>;
    const html = renderToStaticMarkup(
      createElement(AppFrame, {
        ...frameProps,
        session: frameProps.session ?? null,
        slots: { 'screen:home': createElement('p', null, 'Stand-in screen') },
        children: undefined,
      }),
    );
    assert.ok(html.length > 0, `${label}: shell draws`);
    for (const value of hidden) {
      assert.equal(html.includes(value), false, `${label}: shell holds no "${value}"`);
    }
    assert.equal(/campaign_run_ids|\bapproval_id\b|\bturn_id\b|\bnotes\b/.test(html), false, `${label}: shell holds no stored record key`);
    assert.equal(html.includes('Stand-in screen') && props.pathname !== '/', false, `${label}: no screen content without a usable route`);
  }

  // The off switch comes from the company's record only; default is off.
  assert.equal(resolveAppRoute(offCompany, '/').state, 'off');
  if (resolveAppRoute(offCompany, '/').state === 'off') {
    assert.equal(resolveAppRoute(offCompany, '/').state === 'off' && (resolveAppRoute(offCompany, '/') as { message?: string }).message, APP_OFF_MESSAGE);
  }
  const migration = readFileSync(join(repoRoot, 'supabase/migrations/0001_core.sql'), 'utf8');
  assert.match(migration, /app_on\s+boolean\s+not null\s+default false/i, 'the app is off for every company by default');
  assert.equal(/app_on\s+boolean\s+not null\s+default true/i.test(migration), false);
});

test('F93-A1: route factory modules expose no extra unguarded handlers', async () => {
  const apiDir = join(appDir, 'api');
  const modules = walkFiles(apiDir)
    .filter((file) => file.endsWith('route-factory.ts'))
    .sort();
  assert.ok(modules.length >= 3, 'the route factories are found');
  for (const file of modules) {
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const exported = Object.keys(mod).filter((key) => /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(key));
    assert.deepEqual(exported, [], `${relative(appDir, file)} exports no Next HTTP handler of its own`);
  }
});

test('F93-A1: no route file reads a company from the request body or query', () => {
  const apiDir = join(appDir, 'api');
  const routeFiles = walkFiles(apiDir).filter((file) => file.endsWith('/route.ts') || file.endsWith('route-factory.ts'));
  assert.ok(routeFiles.length >= 15);
  for (const file of routeFiles) {
    const text = readFileSync(file, 'utf8');
    assert.equal(/from\s+['"][^'"]*(\.\.\/)+tests\/fixtures/.test(text), false, `${relative(appDir, file)} imports no fixture`);
    assert.equal(/\bfetch\s*\(\s*['"`]https?:\/\/(?!127\.0\.0\.1|localhost)/.test(text), false, `${relative(appDir, file)} makes no outside call`);
  }
  // Any handler that reads a company must take it from the verified session;
  // a literal request-supplied company_id is refused wherever it appears.
  const text = routeFiles.map((file) => readFileSync(file, 'utf8')).join('\n');
  assert.equal(/company_id\s*[:=]\s*(body|query|params|searchParams)\./i.test(text), false, 'no route takes company_id from the request');
});
