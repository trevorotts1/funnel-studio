import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
// Next.js sets this up itself in a server; its cookies() and headers() need it.
import 'next/dist/server/node-environment-baseline';
import { FakeElement, installFakeDom } from '../setup/fake-dom';
import { randomUUID } from 'node:crypto';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { workAsyncStorage } from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { RequestCookies } from 'next/dist/server/web/spec-extension/cookies';

import * as adminRoute from '../../src/app/admin/actions/[...action]/route';
import AdminPage from '../../src/app/admin/page';
import HealthPage from '../../src/app/health/page';
import * as chatsRoute from '../../src/app/api/chats/route';
import * as sessionRoute from '../../src/app/api/session/route';
import { SecondStepForm, SignInForm } from '../../src/app/sign-in/sign-in-form';
import { AppFrame } from '../../src/components/frame/AppFrame';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/lib/auth/session-constants';
import { middleware } from '../../src/middleware';

// ADMINDOOR: a named support account from the emailed code to its first company,
// through the real routes, page and Supabase client. Only Supabase's web address
// is played, at fetch: it keeps the rules this door leans on (a verified factor
// cannot be added to without it, and only the server key opens the tables).

const APP = 'https://app.example.test';
const SUPABASE = 'https://standin.supabase.test';
const SERVER_KEY = 'standin-server';
const EMAIL_CODE = '246810';
const APP_CODE = '135791';
const SUPPORT = 'd0000000-0000-4000-8000-000000000001';
const SECOND_SUPPORT = 'd0000000-0000-4000-8000-000000000002';
const OUTSIDER = 'd0000000-0000-4000-8000-000000000003';
const OWNER = 'a0000000-0000-4000-8000-000000000001';
const COMPANY = '11111111-1111-4111-8111-111111111111';

type Row = Record<string, any>;
type Factor = { id: string; factor_type: 'totp'; status: 'verified' | 'unverified'; friendly_name: string };
type Person = { id: string; email: string; app_metadata: Row; factors: Factor[] };

let people: Person[];
let tables: Record<string, Row[]>;
let guards: Map<string, Row>;
let sessions: Map<string, { person: Person; aal: string }>;

const answer = (body: unknown, status = 200) => Response.json(body as object, { status });
const authError = (status: number, code: string) => answer({ code: status, error_code: code, msg: code }, status);

function issue(person: Person, aal: 'aal1' | 'aal2') {
  const seat = tables.memberships.find((row) => row.user_id === person.id);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    sub: person.id,
    aal,
    exp: Math.floor(Date.now() / 1000) + 3600,
    jti: randomUUID(),
    app_metadata: seat ? { company_id: seat.company_id, company_role: seat.role } : {},
  };
  const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.${part({ played: true })}`;
  sessions.set(token, { person, aal });
  return { access_token: token, token_type: 'bearer', expires_in: 3600, refresh_token: 'standin-refresh', user: person };
}

function playedAuth(path: string, method: string, bearer: string, body: Row): Response {
  if (path === '/otp') return answer({});
  if (path === '/verify') {
    const person = people.find((row) => row.email === body.email);
    return person && body.token === EMAIL_CODE ? answer(issue(person, 'aal1')) : authError(403, 'otp_expired');
  }
  if (path.startsWith('/admin/users')) {
    if (bearer !== SERVER_KEY) return authError(403, 'not_admin');
    if (method === 'GET') return answer({ users: people });
    const id = path.split('/')[3];
    if (id) return answer(people.find((row) => row.id === id));
    const made: Person = { id: randomUUID(), email: body.email, app_metadata: {}, factors: [] };
    people.push(made);
    return answer(made);
  }
  const session = sessions.get(bearer);
  if (!session) return authError(403, 'bad_jwt');
  const { person, aal } = session;
  if (path === '/user') return answer(person);
  const [, , factorId, action] = path.split('/');
  if (!factorId) {
    if (aal !== 'aal2' && person.factors.some((row) => row.status === 'verified')) return authError(403, 'insufficient_aal');
    const friendly_name = body.friendly_name ?? '';
    if (person.factors.some((row) => row.friendly_name === friendly_name)) return authError(422, 'mfa_factor_name_conflict');
    const factor: Factor = { id: randomUUID(), factor_type: 'totp', status: 'unverified', friendly_name };
    person.factors.push(factor);
    return answer({ id: factor.id, type: 'totp', totp: { qr_code: '<svg></svg>', secret: 'PLAYEDKEY', uri: 'otpauth://played' } });
  }
  const factor = person.factors.find((row) => row.id === factorId);
  if (!factor) return authError(404, 'mfa_factor_not_found');
  if (method === 'DELETE') {
    if (factor.status === 'verified' && aal !== 'aal2') return authError(403, 'insufficient_aal');
    person.factors = person.factors.filter((row) => row !== factor);
    return answer({ id: factor.id });
  }
  if (action === 'challenge') return answer({ id: 'challenge', type: 'totp', expires_at: 0 });
  if (body.code !== APP_CODE) return authError(422, 'mfa_verification_failed');
  factor.status = 'verified';
  return answer(issue(person, 'aal2'));
}

function playedRows(url: URL, method: string, bearer: string, accept: string, body: Row): Response {
  if (bearer !== SERVER_KEY) return answer({ code: '42501', message: 'permission denied' }, 403);
  const name = url.pathname.replace('/rest/v1/', '');
  if (name === 'rpc/app_last_keeper_beat') return answer(new Date().toISOString());
  if (name === 'rpc/app_read_sign_in_guard') {
    const row = guards.get(body.p_email_hash);
    return answer(row ? [row] : []);
  }
  if (name === 'rpc/app_write_sign_in_guard') {
    guards.set(body.p_email_hash, { wrong_codes: body.p_wrong_codes, locked_until: body.p_locked_until, codes_sent: body.p_codes_sent });
    return answer(null);
  }
  if (name === 'rpc/app_record_wrong_sign_in_code') {
    const old = guards.get(body.p_email_hash) ?? { wrong_codes: 0, locked_until: null, codes_sent: [] };
    const wrong_codes = old.wrong_codes + 1;
    const locked_until = wrong_codes >= 3 ? new Date(Date.now() + 3_600_000).toISOString() : old.locked_until;
    guards.set(body.p_email_hash, { ...old, wrong_codes, locked_until });
    return answer([{ wrong_codes, locked_until }]);
  }
  if (name === 'rpc/app_open_support_window') {
    tables.support_windows.push({ id: body.p_window_id, company_id: body.p_company_id, support_account: body.p_support_account, reason: body.p_reason, started_at: body.p_started_at, expires_at: body.p_expires_at });
    return answer(null);
  }
  const table = (tables[name] ??= []);
  let rows = table;
  if (method === 'POST') {
    rows = Array.isArray(body) ? body : [body];
    table.push(...rows);
  } else {
    for (const [column, wanted] of url.searchParams) {
      if (wanted.startsWith('eq.')) rows = rows.filter((row) => String(row[column]) === wanted.slice(3));
    }
  }
  if (accept.includes('vnd.pgrst.object')) {
    return rows.length === 1 ? answer(rows[0]) : answer({ code: 'PGRST116', details: 'The result contains 0 rows' }, 406);
  }
  return answer(rows);
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  // The sign-in page's own calls go to the real route.
  if (typeof input === 'string' && input.startsWith('/')) {
    assert.equal(input, '/api/session');
    return sessionRoute.POST(new Request(`${APP}${input}`, { method: init?.method, headers: init?.headers, body: init?.body }));
  }
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  assert.equal(url.origin, SUPABASE, 'nothing but the played Supabase is called');
  const bearer = (request.headers.get('authorization') ?? '').replace('Bearer ', '');
  const text = await request.text();
  const body = text ? JSON.parse(text) : {};
  if (url.pathname.startsWith('/auth/v1')) return playedAuth(url.pathname.slice('/auth/v1'.length), request.method, bearer, body);
  return playedRows(url, request.method, bearer, request.headers.get('accept') ?? '', body);
}) as typeof fetch;

beforeEach(() => {
  Object.assign(process.env, {
    APP_ADDRESS: APP,
    NEXT_PUBLIC_SUPABASE_URL: SUPABASE,
    SUPABASE_SERVICE_ROLE_KEY: SERVER_KEY,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'standin-public',
    BLACKCEO_SUPPORT_ACCOUNTS: `${SUPPORT},${SECOND_SUPPORT}`,
  });
  const person = (id: string, email: string): Person => ({ id, email, app_metadata: {}, factors: [] });
  people = [
    person(SUPPORT, 'support@example.test'),
    person(SECOND_SUPPORT, 'second@example.test'),
    person(OUTSIDER, 'outsider@example.test'),
    person(OWNER, 'owner@example.test'),
  ];
  tables = {
    companies: [{ company_id: COMPANY, company_name: 'Sample Roofing Co.', app_on: true, frozen_at: null, created_at: '2026-12-23T12:00:00Z' }],
    memberships: [{ company_id: COMPANY, user_id: OWNER, role: 'owner' }],
    paired_boxes: [{ id: 'box_a', company_id: COMPANY, box_address: 'https://cc-a.example.com' }],
    pairing_codes: [],
    access_log: [],
    support_windows: [],
  };
  guards = new Map();
  sessions = new Map();
});

async function post(body: object) {
  const res = await sessionRoute.POST(
    new Request(`${APP}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  );
  return { status: res.status, json: (await res.json()) as Row, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? null };
}

async function emailStep(email: string) {
  assert.equal((await post({ email })).status, 200);
  return post({ email, code: EMAIL_CODE });
}

async function signIn(email: string): Promise<string> {
  const first = await emailStep(email);
  const done = await post({ second_step: first.json.second_step.token, code: APP_CODE });
  assert.equal(done.status, 200);
  assert.ok(done.cookie);
  return done.cookie;
}

// The cookie the top page would hold for one access token.
const cookieFor = (token: string) =>
  `${SESSION_COOKIE}=${Buffer.from(JSON.stringify({ access_token: token })).toString('base64url')}`;

async function action(headers: Record<string, string>, method: 'GET' | 'POST', path: string, body: object = {}) {
  const res = await adminRoute[method](
    new Request(`${APP}/admin/actions/${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    }),
    { params: Promise.resolve({ action: path.split('/') }) },
  );
  return { status: res.status, json: (await res.json()) as Row };
}

// The real page, with the request Next.js would hand it.
async function drawPage(route: string, Page: () => Promise<unknown>, headers: Record<string, string>): Promise<string> {
  const list = new Headers(headers);
  const store = { type: 'request', phase: 'render', headers: list, cookies: new RequestCookies(list) };
  const page = await workAsyncStorage.run({ route } as never, () =>
    workUnitAsyncStorage.run(store as never, () => Page()),
  );
  return renderToStaticMarkup(page as ReactElement);
}

const adminPage = (headers: Record<string, string>) => drawPage('/admin', AdminPage, headers);
const healthPage = (headers: Record<string, string>) => drawPage('/health', HealthPage, headers);

const WINDOW = '22222222-2222-4222-8222-222222222222';
const EVERY_ACTION: Array<['GET' | 'POST', string, object?]> = [
  ['GET', 'me'],
  ['GET', 'companies'],
  ['GET', 'windows'],
  ['GET', 'log'],
  ['POST', 'companies', { company_name: 'Not Allowed Co.' }],
  ['POST', 'pairing-codes', { company_id: COMPANY, owner_email: 'owner@example.test' }],
  ['POST', 'windows', { company_id: COMPANY, reason: 'Probe' }],
  ['POST', `windows/${WINDOW}/read`, { screen: '/overview' }],
  ['POST', `companies/${COMPANY}/app`, { app_on: false }],
  ['POST', `companies/${COMPANY}/caps`, { jobs: 1 }],
  ['POST', `companies/${COMPANY}/freeze`],
];

async function assertShut(headers: Record<string, string>, status: number, refusal: string, who: string) {
  const before = JSON.stringify(tables);
  for (const [method, path, body] of EVERY_ACTION) {
    const refused = await action(headers, method, path, body);
    assert.equal(refused.status, status, `${who}: ${method} ${path}`);
    assert.deepEqual(Object.keys(refused.json).sort(), ['message', 'ok', 'refusal'], `${who}: ${path} answers no data`);
    assert.equal(refused.json.refusal, refusal, `${who}: ${method} ${path}`);
  }
  assert.equal(JSON.stringify(tables), before, `${who}: nothing was written`);
  const page = await adminPage(headers);
  assert.match(page, /data-admin="locked"/, `${who}: the page is shut`);
  assert.equal(page.includes('data-admin-console'), false, `${who}: no console`);
}

test('ADMINDOOR: a named account sets up its second step, makes the first company and its pairing code', async () => {
  tables.companies = [];
  tables.memberships = [];
  const first = await emailStep('support@example.test');
  assert.equal(first.status, 200);
  assert.equal(first.cookie, null, 'the emailed code alone sets no cookie');
  assert.equal(first.json.session, undefined);
  const { token, setup } = first.json.second_step;
  assert.match(setup.qr_code, /^data:image\/svg\+xml/);
  assert.equal(setup.secret, 'PLAYEDKEY');
  await assertShut({ cookie: cookieFor(token) }, 403, 'second_step_required', 'before the second step');

  // Leaving half way and starting again gives a new key, not a dead end.
  const again = await emailStep('support@example.test');
  assert.ok(again.json.second_step.setup);
  assert.equal(people[0].factors.length, 1);

  const wrong = await post({ second_step: again.json.second_step.token, code: '000000' });
  assert.deepEqual([wrong.status, wrong.json.refusal, wrong.cookie], [401, 'wrong_code', null]);
  const right = await post({ second_step: again.json.second_step.token, code: '135 791' });
  assert.deepEqual([right.status, right.json], [200, { ok: true }]);
  const cookie = right.cookie as string;
  assert.equal([...guards.values()][0].wrong_codes, 0, 'getting in clears the wrong-code count');

  assert.match(await adminPage({ cookie }), /data-admin-console/);
  const made = await action({ cookie }, 'POST', 'companies', { company_name: 'Sample Bakery Co.' });
  assert.equal(made.status, 201);
  const code = await action({ cookie }, 'POST', 'pairing-codes', {
    company_id: made.json.company.company_id,
    owner_email: 'first.owner@example.test',
  });
  assert.equal(code.status, 201);
  assert.ok(code.json.code);
  const owner = people.find((row) => row.email === 'first.owner@example.test');
  assert.deepEqual(tables.memberships, [{ company_id: made.json.company.company_id, user_id: owner?.id, role: 'owner' }]);
  assert.equal(tables.pairing_codes[0].created_by, SUPPORT);

  // No client screen and no company data for a person with no company.
  const asClient = { method: 'GET', headers: { cookie } };
  assert.equal((await sessionRoute.GET(new Request(`${APP}/api/session`, asClient))).status, 401);
  assert.equal((await chatsRoute.GET(new Request(`${APP}/api/chats`, asClient))).status, 401);
  // Looking at a company still needs a reason, and the look is logged.
  const company_id = made.json.company.company_id;
  assert.equal((await action({ cookie }, 'POST', 'windows', { company_id, reason: ' ' })).json.refusal, 'reason_required');
  const opened = await action({ cookie }, 'POST', 'windows', { company_id, reason: 'The owner asked for help' });
  assert.equal(opened.status, 201);
  assert.equal(Date.parse(opened.json.window.expires_at) - Date.parse(opened.json.window.started_at), 3_600_000);
  assert.equal((await action({ cookie }, 'POST', `windows/${opened.json.window.id}/read`, { screen: '/overview' })).status, 200);
  assert.equal(tables.access_log.at(-1)?.action, 'screen_viewed');
});

test('ADMINDOOR: every new sign-in asks for the second step again, and three wrong codes lock the email', async () => {
  await signIn('support@example.test');
  const next = await emailStep('support@example.test');
  assert.equal(next.json.second_step.setup, null, 'the set-up is shown only the first time');
  assert.equal(next.cookie, null);
  const token = next.json.second_step.token;
  await assertShut({ cookie: cookieFor(token) }, 403, 'second_step_required', 'the new sign-in before its second step');

  assert.equal((await post({ second_step: token, code: 'abc' })).status, 400);
  const codes = ['000001', '000002', '000003', '000004', APP_CODE];
  const tries = await Promise.all(codes.map((code) => post({ second_step: token, code })));
  assert.deepEqual(tries.map((row) => row.status), [401, 401, 423, 423, 423], 'a right guess after three wrong ones is refused, even all at once');
  const late = await post({ second_step: token, code: APP_CODE });
  assert.deepEqual([late.status, late.json.refusal, late.cookie], [423, 'sign_in_locked', null]);
  assert.equal((await post({ email: 'support@example.test' })).status, 423);
  assert.equal((await post({ second_step: 'not-a-session', code: APP_CODE })).json.refusal, 'second_step_expired');
});

test('ADMINDOOR: an unnamed account and a client owner are answered as before and stay out, even with a second step', async () => {
  const outsider = await emailStep('outsider@example.test');
  assert.deepEqual(outsider.json, { ok: false, refusal: 'not_member', message: 'This sign-in is not linked to that company.' });
  assert.equal(outsider.status, 403);
  assert.equal(people[2].factors.length, 0);

  const owner = await emailStep('owner@example.test');
  assert.equal(owner.status, 200);
  assert.equal(owner.json.session.company_id, COMPANY);
  assert.equal(owner.json.second_step, undefined);
  await assertShut({ cookie: owner.cookie as string }, 403, 'not_named_account', 'a client owner');

  for (const person of [people[2], people[3]]) {
    const strong = issue(person, 'aal2').access_token;
    await assertShut({ cookie: cookieFor(strong) }, 403, 'not_named_account', person.email);
    const sneaked = await post({ second_step: issue(person, 'aal1').access_token, code: APP_CODE });
    assert.deepEqual([sneaked.status, sneaked.json.refusal, sneaked.cookie], [403, 'not_member', null]);
  }
  await assertShut({}, 401, 'no_session', 'nobody');
});

test('ADMINDOOR: a framed session is refused on the page and on every action, and no box may frame the console', async () => {
  const cookie = await signIn('support@example.test');
  const token = [...sessions].find(([, row]) => row.aal === 'aal2')?.[0] as string;
  await assertShut({ [SESSION_HEADER]: token }, 401, 'no_session', 'the header of a framed session');
  await assertShut({ cookie, [SESSION_HEADER]: token, 'x-fs-frame': '1' }, 401, 'no_session', 'a framed session with a cookie');
  await assertShut({ cookie, [SESSION_HEADER]: token }, 401, 'no_session', 'a framed header beside a good cookie');
  await assertShut({ cookie, 'x-fs-frame': '1' }, 401, 'no_session', 'the frame mark');
  await assertShut({ cookie, 'sec-fetch-dest': 'iframe' }, 401, 'no_session', 'a browser frame');

  const rule = async (path: string) =>
    (await middleware(new NextRequest(`${APP}${path}`, { headers: { cookie } }))).headers.get('content-security-policy');
  assert.equal(await rule('/embed'), 'frame-ancestors https://cc-a.example.com');
  assert.equal(await rule('/admin'), "frame-ancestors 'none'");
  assert.equal(await rule('/health'), "frame-ancestors 'none'");
});

test('MOVEIN: a support person without a company opens /health, and nobody else does', async () => {
  const shut = async (headers: Record<string, string>, who: string) => {
    const html = await healthPage(headers);
    assert.match(html, /data-health-state="(signed_out|forbidden)"/, who);
    assert.equal(html.includes('data-keeper-state'), false, who);
  };
  const waiting = (await emailStep('support@example.test')).json.second_step.token;
  await shut({ cookie: cookieFor(waiting) }, 'before the second step');
  const cookie = await signIn('support@example.test');
  assert.match(await healthPage({ cookie }), /data-health-state="ready"[^>]*data-keeper-state=/);

  await shut({}, 'nobody');
  await shut({ cookie: (await emailStep('owner@example.test')).cookie as string }, 'a client owner');
  await shut({ cookie: cookieFor(issue(people[2], 'aal2').access_token) }, 'an unnamed account');
  await shut({ cookie, 'x-fs-frame': '1' }, 'a frame');
  await shut({ cookie, 'sec-fetch-dest': 'iframe' }, 'a browser frame');
  process.env.BLACKCEO_SUPPORT_ACCOUNTS = SECOND_SUPPORT;
  await shut({ cookie }, 'a name taken off the list');
});

test('ADMINDOOR: a name taken off the list is refused at the next request', async () => {
  const cookie = await signIn('support@example.test');
  const waiting = await emailStep('second@example.test');
  assert.equal((await action({ cookie }, 'GET', 'companies')).status, 200);
  process.env.BLACKCEO_SUPPORT_ACCOUNTS = '';
  await assertShut({ cookie }, 403, 'not_named_account', 'the removed name');
  const half = await post({ second_step: waiting.json.second_step.token, code: APP_CODE });
  assert.deepEqual([half.status, half.json.refusal, half.cookie], [403, 'not_member', null]);
  assert.equal((await emailStep('support@example.test')).json.refusal, 'not_member');
});

test('ADMINDOOR: the frame draws /admin for a person with no company, and never inside a frame', () => {
  const draw = (over: object) =>
    renderToStaticMarkup(createElement(AppFrame, { session: null, pathname: '/admin', ...over }, createElement('p', null, 'Console stand-in')));
  const html = draw({});
  assert.ok(html.includes('Console stand-in'));
  assert.equal(/<nav|Your agent|Sign in to continue/.test(html), false, 'no client menu or agent');
  assert.equal(draw({ frame: true }).includes('Console stand-in'), false);
  assert.equal(draw({ pathname: '/team' }).includes('Console stand-in'), false);
  assert.ok(draw({ pathname: '/health' }).includes('Console stand-in'));
  assert.equal(draw({ pathname: '/health', frame: true }).includes('Console stand-in'), false);
});

test('ADMINDOOR: the second step has a labelled field, a described picture, a key to type, and fits a phone', () => {
  const setup = { qr_code: 'data:image/svg+xml;utf-8,<svg></svg>', secret: 'PLAYEDKEY' };
  const props = { code: '', busy: false, onCode: () => {}, onSubmit: () => {} };
  const html = renderToStaticMarkup(createElement(SecondStepForm, { ...props, setup }));
  assert.match(html, /<label for="second-step-code" class="fs-label">Code from your authenticator app<\/label>/);
  assert.match(html, /<input[^>]*id="second-step-code"[^>]*style="[^"]*width:100%/);
  assert.match(html, /<img[^>]*alt="Picture to scan[^"]+"[^>]*style="[^"]*width:100%;max-width:220px/);
  assert.match(html, /<code style="overflow-wrap:anywhere">PLAYEDKEY<\/code>/);
  assert.match(html, /<button[^>]*class="fs-btn fs-btn-primary"[^>]*>Continue<\/button>/);
  const later = renderToStaticMarkup(createElement(SecondStepForm, { ...props, setup: null }));
  assert.equal(/<img|<code/.test(later), false);
  assert.match(later, /for="second-step-code"/);
});

test('ADMINDOOR: the sign-in page itself leads from the email to the set-up and then to /admin', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT };
  const { document, window } = installFakeDom();
  const visited: string[] = [];
  window.location = { pathname: '/sign-in', assign: (to: string) => visited.push(to) };
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div') as FakeElement;
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  const find = (tag: string, node: any = container): any =>
    node.localName === tag ? node : node.childNodes.reduce((hit: any, child: any) => hit ?? find(tag, child), null);
  const props = (tag: string) => {
    const node = find(tag);
    return node[Object.keys(node).find((key) => key.startsWith('__reactProps')) as string];
  };
  async function type(value: string) {
    await act(async () => props('input').onChange({ target: { value } }));
    await act(async () => props('form').onSubmit({ preventDefault() {} }));
  }
  try {
    await act(async () => root.render(createElement(SignInForm)));
    await type('support@example.test');
    await type(EMAIL_CODE);
    assert.equal(props('input').id, 'second-step-code');
    assert.ok(find('img'));
    await type('000000');
    assert.match(container.textContent ?? '', /That code is not right/);
    assert.ok(find('img'), 'a wrong code keeps the same key on the screen');
    assert.deepEqual(visited, []);
    await type(APP_CODE);
    assert.deepEqual(visited, ['/admin']);
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});
