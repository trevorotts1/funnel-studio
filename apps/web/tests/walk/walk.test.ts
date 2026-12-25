// WALK: one client from start to finish, through the real code, with no stand-in at a join inside the app
// (tests/walk/stack.ts says what runs and what is stood in for). Each step says which job it needs; a red step
// with a job in its name waits for that job, a red step without one is a fault.
//
//   node --import tsx --test tests/walk/walk.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import '../setup/safe-assert';
import { chromium, type Browser, type Frame, type Page } from '@playwright/test';

import { serializeSessionCookie, type Session } from '../../src/lib/auth/session';
import { NAV_ENTRIES } from '../../src/lib/nav';
import { startStack, until, type Box, type ModelCall, type ModelReply, type Stack } from './stack';

const HELLO = 'What can you do for my bakery?';
const HELLO_ANSWER = 'I can plan a page for your evening class.';
const PLAN_ASK = 'Make me a page for the evening bread class.';
const ASKED_BACK = 'Before I plan the page I need a few answers from you.';
const TELL = 'Here is what you asked for.';
const PLAN_LINE = 'One sales page for the evening bread class.';
const WENT_ON = 'You said yes, so I am building the page now.';
// The rest of the page's way. Each message starts one piece of real work; the model's line about it is never the proof.
const B_ASK = 'Build version B with the other closing line.';
const PUT_A_ASK = 'Put version A into my account as a draft.';
const B_PLAN = 'Version B changes only the angle of the offer, in the words of the opening, one statement and the form headline. The writer chooses the words.';
const PUT_B_ASK = 'Put version B in too.';
const PUBLISH_ASK = 'Please publish version A.';
const STARTED = 'I have started that.';
const PUBLISH_PLAN = 'Publish version A of the evening bread class page.';
const WAITS_LINE = /waits (as a draft )?in Convert & Flow [^.]*press (of )?Publish[^.]*\./; // the pinned engine's words, or the newer ones
const PAGE_WORDS = 'Bake a good loaf at home every week'; // the headline the page worker had from the model (page_author.py)
const B_WORDS = 'The smell of your own bread tonight';
// Joins no job owns yet, found by this walk (see reports/OPUS-WALK.md in the build's records).
const CALLS = 'a job nobody has: every call in the frame carries the session';
const ACCOUNT = 'ACCOUNT';
const TILES = 'a job nobody has: the same numbers can be asked for twice';
const RUN_A = 'run-walk-a';
const RUN_B = 'run-walk-b';

const inOneDay = () => new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

// The model's words. It asks for the owner's yes once, and sends the build itself when the engine tells it to after the yes.
let campaign = { run: '' }; // what the agent knows of its campaign from the work so far
let ownersAnswers: Array<Record<string, string>> = []; // what the owner tells it for the page: the words, then the pictures
const install = (version: 'A' | 'B') => ({
  name: 'page.install',
  arguments: {
    page_key: 'solo', version, revision: 1, funnel_id: null, funnel_name: `Bread class ${version}`, page_id: null,
    page_name: `Bread class ${version}`, path: `/bread-class-${version.toLowerCase()}`, chooser_file: null,
    seo: {
      title: 'The evening bread class', description: 'Bake your own bread in one evening.', keywords: ['evening bread class', 'starter jar', 'recipe card'],
      author: 'Walk Bakery', canonical: `https://www.example.com/bread-class-${version.toLowerCase()}`,
    },
  },
});
const WORK: Record<string, () => { name: string; arguments: Record<string, unknown> }> = {
  [B_ASK]: () => ({
    name: 'approval.ask',
    arguments: {
      request: {
        kind: 'plan_build', action: 'page.build_version_b', object: { kind: 'page', id: `${campaign.run}:solo:B` }, plan: B_PLAN,
        audience: 'People near the bakery', amount: null, expires_at: inOneDay(), undo: 'Version A stays as it is.',
      },
    },
  }),
  [PUT_A_ASK]: () => install('A'),
  [PUT_B_ASK]: () => install('B'),
  [PUBLISH_ASK]: () => ({
    name: 'approval.ask',
    arguments: {
      request: {
        kind: 'publish', action: 'page.publish', object: { kind: 'page', id: `${campaign.run}:solo:A`, revision: 1 }, plan: PUBLISH_PLAN,
        audience: 'People near the bakery', amount: null, expires_at: inOneDay(), undo: 'Empty the Domain field of the funnel, and the page has no public address.',
      },
    },
  }),
};
const BUILD_B = {
  name: 'page.build_version_b',
  arguments: {
    page_key: 'solo', from_revision: 1, idea: 'B0', reason: 'The other line speaks to time, not money.', number_to_move: 'registration',
    picture_approval_id: null,
  },
};
function replyAsModel({ messages, tools }: ModelCall): ModelReply {
  const lastOwner = messages.map((message) => message.role).lastIndexOf('user');
  const asked = JSON.stringify(messages[lastOwner]?.content ?? '');
  if (tools.includes('check_connection')) return { tool: { name: 'check_connection', arguments: { status: 'ok' } } };
  const work = Object.keys(WORK).find((words) => asked.includes(words));
  if (!work && !asked.includes(PLAN_ASK) && !asked.includes(TELL)) return { text: HELLO_ANSWER };
  const tool = (name: string) => tools.find((known) => known.replace(/[^a-z]+/g, '.') === name) ?? name;
  const results = messages.slice(lastOwner + 1).filter((message) => message.role === 'tool');
  if (work) {
    if (String(results.at(-1)?.content).includes(`Send ${BUILD_B.name} now`)) return { tool: { ...BUILD_B, name: tool(BUILD_B.name) } };
    const one = WORK[work]();
    return results.length === 0 ? { tool: { ...one, name: tool(one.name) } } : { text: STARTED };
  }
  const askForTheYes = {
    tool: {
      name: tool('approval.ask'),
      arguments: {
        request: {
          kind: 'plan_build', action: 'page.build', object: { kind: 'page', id: '' }, plan: PLAN_LINE,
          audience: 'People near the bakery', amount: null, expires_at: inOneDay(), undo: 'Nothing is live yet.',
        },
      },
    },
  };
  const last = String(results.at(-1)?.content);
  if (asked.includes(PLAN_ASK)) {
    if (results.length === 0) return { tool: { name: tool('campaign.start'), arguments: { goal: PLAN_ASK } } };
    if (results.length > 1) return { text: last.includes('"questions"') ? ASKED_BACK : 'There is nothing to ask.' };
    askForTheYes.tool.arguments.request.object.id = `${/"run_id":"([^"]+)"/.exec(last)?.[1] ?? 'run'}:solo:A`;
    return askForTheYes;
  }
  // The owner's answers, each part kept after a yes to its exact words; then the yes to the plan; then the page.
  if (last.includes('Send page.build now')) {
    return {
      text: WENT_ON,
      tool: {
        name: tool('page.build'),
        arguments: {
          page_key: 'solo', page_kind: 'sales', promise_id: 'promise-1', offer_revision: 1, design_system: 2, visitor_temperature: 'cold',
          ad_match_brief: null, form_id: null, picture_limit: 0, picture_approval_id: null,
        },
      },
    };
  }
  const saved = results.filter((message) => !String(message.content).includes('Send offer.answer now')).length;
  if (saved < ownersAnswers.length) {
    const answers = Object.entries(ownersAnswers[saved]).map(([name, value]) => ({ name, value }));
    return { tool: { name: tool('offer.answer'), arguments: { answers } } };
  }
  if (saved === ownersAnswers.length) {
    askForTheYes.tool.arguments.request.object.id = `${campaign.run}:solo:A`;
    return askForTheYes;
  }
  return { text: 'There is nothing to build.' };
}

// What the support person's authenticator app shows for this key (RFC 6238).
function authenticatorCode(key: string): string {
  const bits = [...key.replace(/=+$/, '')].map((letter) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const raw = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mark = createHmac('sha1', raw).update(step).digest();
  return String((mark.readUInt32BE(mark[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

type Client = { box: Box; company: string; name: string; code: string; page: Page; frame: Frame; token: string; refused: string[] };

test('WALK: one client from start to finish', async (t) => {
  const stack: Stack = await startStack(replyAsModel);
  let browser = null as Browser | null;
  const clients: Client[] = stack.boxes.map((box, index) => ({ box, name: `Walk Bakery ${index + 1}`, refused: [] }) as unknown as Client);
  const [a, b] = clients;

  const step = (name: string, needs: string | null, run: () => Promise<void>) =>
    t.test(needs ? `${name} [needs ${needs}]` : name, { timeout: 600_000 }, run);
  let supportCookie = serializeSessionCookie(
    { token: stack.supportToken, expires_at: new Date(Date.now() + 3_600_000).toISOString() } as Session, Date.now(),
  ).split(';')[0];
  const support = (path: string, body: unknown) =>
    stack.call(`${stack.app}/admin/actions/${path}`, { headers: { cookie: supportCookie }, body });
  // The app's own route, as the signed-in frame of that client calls it.
  const appCall = (client: Client, path: string, body?: unknown) =>
    stack.call(`${stack.app}${path}`, { headers: { 'x-ufa-session': client.token, 'x-fs-frame': '1' }, body });
  const visibleText = (client: Client) => client.frame.locator('body').innerText();
  const shows = (client: Client, words: string, ms = 30_000) =>
    client.frame.getByText(words, { exact: false }).last().waitFor({ state: 'visible', timeout: ms }).catch(async () => {
      assert.fail(`"${words}" is not on the screen.\nRefused: ${client.refused.slice(-6).join(' | ')}\nScreen: ${(await visibleText(client)).slice(-900)}`);
    });
  const openMenu = async (client: Client, label: string) => {
    const entry = NAV_ENTRIES.find((known) => known.label === label);
    await client.frame.locator(`nav[aria-label="Main menu"] a[href="/embed${entry?.href}"]`).click({ timeout: 10_000 });
    await client.frame.waitForURL(`${stack.app}/embed${entry?.href}**`, { timeout: 10_000 });
    await client.frame.locator('.fs-app[data-gate="ok"]').waitFor({ timeout: 10_000 });
  };
  const say = async (client: Client, words: string) => {
    await client.frame.getByRole('textbox', { name: 'Message' }).fill(words);
    await client.frame.getByRole('button', { name: 'Send', exact: false }).first().click();
    await until('the message in the database', 30_000, async () =>
      stack.rows(`select 1 from public.turns where company_id = '${client.company}' and text = '${words}'`).length === 1);
  };
  // Vercel's clock, faster, until the newest turn of that client has ended or waits. The keeper answers before its jobs end.
  const runTurns = async (client: Client) =>
    until('the end of the turn', 90_000, async () => {
      const kept = await stack.runKeeper();
      assert.equal(kept.status, 200, `the keeper answered ${kept.status}: ${kept.text}`);
      await new Promise((done) => setTimeout(done, 2_000));
      const [job] = stack.rows(`select state, waiting_on, reason from public.jobs where company_id = '${client.company}'
        and kind = 'turn' order by created_at desc limit 1`) as Array<{ state: string; waiting_on: string | null; reason: string | null }>;
      return !['queued', 'running'].includes(job.state) && job;
    });
  const heavyJobs = (client: Client) =>
    stack.rows(`select payload, state, waiting_on, reason from public.jobs where company_id = '${client.company}' and kind = 'heavy' order by created_at`) as
      Array<{ payload: { command: string[] }; state: string; waiting_on: string | null; reason: string | null }>;
  // The clock again, until the newest page job is over: a page is built and looked at, or put into Convert & Flow, for real.
  const runPageWork = async (client: Client) =>
    until('the end of the page work', 540_000, async () => {
      await stack.runKeeper();
      await new Promise((done) => setTimeout(done, 5_000));
      const job = heavyJobs(client).at(-1);
      return job && !['queued', 'running'].includes(job.state) && job;
    });
  const kept = (client: Client, kind: string, id: string) =>
    stack.rows(`select text::jsonb as kept from ufa.records where client_id = '${client.company}' and kind = '${kind}' and record_id = '${id}'
      order by revision desc limit 1`)[0]?.kept?.body;
  // The owner's chat with the agent, opened from the menu.
  const openChat = async (client: Client) => {
    await openMenu(client, 'Your agent');
    await client.frame.locator('[data-chat-list] li', { hasText: HELLO }).first().click({ timeout: 10_000 });
    await shows(client, WENT_ON);
  };
  // One message of the owner and the agent's turn, which starts one page job.
  const work = async (client: Client, words: string) => {
    await openChat(client);
    const before = heavyJobs(client).length;
    await say(client, words);
    const turn = await runTurns(client);
    assert.equal(turn.state, 'done', JSON.stringify(turn));
    assert.equal(heavyJobs(client).length, before + 1, `"${words}" started no page job: ${JSON.stringify(stack.modelCalls.at(-1)?.messages.at(-1))}`);
  };
  const openFromCommandCenter = async (client: Client) => {
    browser ??= await chromium.launch();
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
    client.page = await context.newPage();
    client.page.on('response', async (response) => {
      const url = new URL(response.url());
      const token = response.request().headers()['x-ufa-session'];
      if (url.pathname === '/api/funnel-studio/pass' && response.ok()) stack.secrets.push((await response.json()).signature);
      if (url.origin !== stack.app) return;
      if (token) client.token = token;
      if (url.pathname.startsWith('/api/') && response.status() >= 400) {
        client.refused.push(`${response.request().method()} ${url.pathname} ${response.status()} ${(await response.text().catch(() => '')).slice(0, 160)}`);
      }
    });
    client.page.on('pageerror', (error) => client.refused.push(`page error: ${error.message}`));
    await client.page.goto(`${client.box.address}/walk/sign-in`);
    await client.page.goto(`${client.box.address}/funnel-studio`); // once: a box just paired opens at once
    client.frame = await until('the app inside Command Center', 30_000, async () =>
      client.page.frames().find((frame) => frame.url().startsWith(`${stack.app}/embed`)));
    await client.frame.locator('main[data-embed][data-status="signed_in"]').waitFor({ timeout: 120_000 });
    await client.frame.locator('.fs-app[data-gate="ok"]').waitFor({ timeout: 60_000 });
  };

  // An installed page carries this owner's own answers, and its price stays on the checkout page (Skill 71's rule).
  // The last two words of a line may be held together by a space that does not break.
  const holdsTheOwnersAnswers = (stored: string, headline: string) => {
    const html = stored.replace(/&nbsp;|\u00a0/g, ' ');
    const { business_name, offer_name, checkout_url, page_pictures, price } = stack.ownersAnswers;
    const library = page_pictures.slice(0, page_pictures.indexOf('/media/')).replace('https://', '');
    for (const words of [headline, business_name, offer_name, checkout_url, library]) assert.ok(html.includes(words), `the page does not hold: ${words}`);
    assert.ok(!html.includes(price), 'the page shows the price');
  };

  // The rule a browser follows: which Command Centers may show the app.
  const mayFrame = async (client: Client) =>
    String((await stack.call(`${stack.app}/embed`)).headers['content-security-policy']).includes(client.box.address);

  try {
    await step('support signs in on the app and passes the second step', 'ADMINDOOR', async () => {
      const sent = await stack.call(`${stack.app}/api/session`, { body: { email: 'support@example.test' } });
      assert.equal(sent.status, 200, sent.text);
      const [mail] = stack.rows("select code from auth.sent_mail where email = 'support@example.test' order by sent_at desc limit 1");
      assert.ok(mail, 'no code was emailed to the named support person');
      const signedIn = await stack.call(`${stack.app}/api/session`, { body: { email: 'support@example.test', code: mail.code } });
      assert.equal(signedIn.status, 200, signedIn.text);
      const { token, setup } = signedIn.json.second_step;
      stack.secrets.push(setup.secret);
      const second = await stack.call(`${stack.app}/api/session`, { body: { second_step: token, code: authenticatorCode(setup.secret) } });
      assert.equal(second.status, 200, second.text);
      supportCookie = String(second.headers['set-cookie']).split(';')[0];
      const door = await stack.call(`${stack.app}/admin`, { headers: { cookie: supportCookie } });
      assert.equal(door.status, 200, 'the support console opens');
    });

    await step('support makes two companies and their pairing codes', null, async () => {
      const stranger = await stack.call(`${stack.app}/admin/actions/companies`, { body: { company_name: 'Nobody' } });
      assert.ok([307, 401].includes(stranger.status), `no session makes no company: ${stranger.status} ${stranger.text}`);
      assert.deepEqual(stack.rows("select 1 from public.companies where company_name = 'Nobody'"), []);
      for (const client of clients) {
        const made = await support('companies', { company_name: client.name });
        assert.equal(made.status, 201, made.text);
        client.company = made.json.company.company_id;
        const code = await support('pairing-codes', { company_id: client.company, owner_email: client.box.owner });
        assert.equal(code.status, 201, code.text);
        client.code = code.json.code;
        stack.secrets.push(client.code);
      }
    });

    await step('each box pairs through Command Center with its own key', null, async () => {
      for (const client of clients) {
        const signIn = await stack.call(`${client.box.address}/walk/sign-in`);
        const cookie = String(signIn.headers['set-cookie']).split(';')[0];
        const pair = (code: string) =>
          stack.call(`${client.box.address}/api/funnel-studio/pair`, { headers: { cookie }, body: { code } });
        assert.equal((await stack.call(`${client.box.address}/api/funnel-studio/pair`, { body: { code: client.code } })).status, 403);
        if (client === b) assert.equal((await pair(a.code)).status, 409, 'a used code pairs no second box');
        assert.equal(await mayFrame(client), false, 'a box not paired may not show the app');
        const paired = await pair(client.code);
        assert.equal(paired.status, 201, paired.text);
        assert.equal(paired.json.company_id, client.company);
        assert.equal(await mayFrame(client), true, 'a box just paired shows it at once');
      }
    });

    // The order of the go-live steps: a company is switched on once its box has moved its campaigns in, even when it has none.
    await step('each box moves its campaigns in and support switches the app on', null, async () => {
      for (const client of clients) {
        const switchOn = () => support(`companies/${client.company}/app`, { app_on: true });
        const early = await switchOn();
        assert.deepEqual([early.status, early.json?.refusal], [409, 'campaigns_not_moved'], early.text);
        const moved = await stack.moveIn(client.box);
        assert.match(moved, /"state": ?"done"/, moved);
        const on = await switchOn();
        assert.equal(on.status, 200, on.text);
      }
    });

    await step('the owner opens the app from Command Center and is signed in', null, async () => {
      await openFromCommandCenter(a);
      const session = await appCall(a, '/api/session');
      assert.equal(session.json?.session?.company_id, a.company, session.text);
      assert.equal(session.json.session.role, 'owner');
    });

    await step('the steps of a new chat are an empty list', null, async () => {
      const made = await appCall(a, '/api/chats', { first_message: 'An early chat' });
      const early = await appCall(a, `/api/events?chat_id=${made.json?.chat?.chat_id ?? made.json?.chat_id}`);
      assert.equal(early.status, 200, `${made.text} ${early.text}`);
      assert.deepEqual(early.json.events, []);
    });

    await step('every screen opens inside the frame with nothing refused', `JOINS1, ${CALLS}, ${TILES}`, async () => {
      const wrong: string[] = [];
      for (const entry of NAV_ENTRIES) {
        a.refused.length = 0;
        try {
          await openMenu(a, entry.label);
          await a.page.waitForTimeout(4_000);
          const text = await visibleText(a);
          if (/This page is not here|coming in this build|not available right now|could not be (read|loaded)|is connected\./i.test(text)) {
            wrong.push(`${entry.label}: ${text.match(/[^\n]*(not here|coming in this build|not available|could not be (?:read|loaded)|is connected\.)[^\n]*/i)?.[0]}`);
          }
        } catch (error) {
          wrong.push(`${entry.label}: ${String(error).split('\n')[0]}`);
        }
        wrong.push(...a.refused.map((line) => `${entry.label}: ${line}`));
      }
      assert.deepEqual(wrong, []);
    });

    await step('the owner adds, tests and chooses a model', null, async () => {
      const added = await appCall(a, '/api/connect', {
        action: 'add_model', connection_name: 'Walk model', kind: '9router_style', address: stack.modelAddress, model: 'walk-model',
        key: stack.modelKey,
      });
      assert.equal(added.status, 201, added.text);
      const connection_id = added.json.connection_id as string;
      const chosen = await appCall(a, '/api/connect', { action: 'choose_model', connection_id });
      assert.equal(chosen.status, 200, chosen.text);
      const tested = await appCall(a, '/api/connect', { action: 'test_model', connection_id });
      assert.equal(tested.json?.passed, true, tested.text);
    });

    const sendSignIn = async (client: Client) => {
      const cookie = String((await stack.call(`${client.box.address}/walk/sign-in`)).headers['set-cookie']).split(';')[0];
      return stack.call(`${client.box.address}/api/funnel-studio/link`, { headers: { cookie }, body: { owner_approved: true } });
    };
    const accountsOf = (client: Client) =>
      stack.rows(`select distinct on (record_id) text::jsonb as kept from ufa.records where client_id = '${client.company}' and kind = 'binding'
        order by record_id, revision desc`).map((row) => row.kept);

    await step("the box sends the owner's Convert & Flow sign-in", null, async () => {
      const sent = await sendSignIn(a);
      assert.equal(sent.status, 201, sent.text);
      const report = (await appCall(a, '/api/connect')).json?.report;
      assert.equal(report?.convert_and_flow?.state, 'linked', JSON.stringify(report));
    });

    await step("the engine knows the owner's Convert & Flow account", null, async () => {
      await appCall(a, '/api/ads'); // the engine opens its store at the first question
      const accounts = accountsOf(a);
      assert.equal(accounts.length, 1, 'the sign-in is linked, but no code writes the engine\'s account record (binding), so campaign.start is refused');
      assert.equal(accounts[0].location_name, 'Walk Bakery', 'the account is what Convert & Flow said');
      assert.notEqual((await sendSignIn(b)).status, 201, 'the second company cannot link the first one\'s account');
      assert.deepEqual(accountsOf(b), []);
      assert.deepEqual(stack.rows(`select 1 from public.caf_connections where company_id = '${b.company}' and state = 'linked'`), []);
    });

    await step('the owner writes in the chat', `JOINS1, ${CALLS}`, async () => {
      await openMenu(a, 'Your agent');
      await a.frame.locator('.fs-composer-chip-label', { hasText: 'Walk model' }).first().waitFor({ timeout: 10_000 });
      await say(a, HELLO);
      await shows(a, HELLO);
      await a.frame.locator('[data-chat-list] li', { hasText: HELLO }).waitFor({ timeout: 10_000 });
      await until('the queued turn', 10_000, async () =>
        stack.rows(`select 1 from public.jobs where company_id = '${a.company}' and kind = 'turn'`).length === 1);
    });

    await step('the keeper runs the turn through the engine', null, async () => {
      const job = await runTurns(a);
      assert.equal(job.state, 'done', JSON.stringify(job));
      assert.ok(stack.modelCalls.some((call) => JSON.stringify(call.messages).includes(HELLO)), 'the model got the owner\'s words');
    });

    await step('the answer appears in the chat', `JOINS1, ${CALLS}`, () => shows(a, HELLO_ANSWER));

    await step('a page is planned and the owner is asked for a yes in the chat', `JOINS1, ${ACCOUNT}, ${CALLS}`, async () => {
      a.refused.length = 0;
      await say(a, PLAN_ASK);
      const first = await runTurns(a);
      assert.equal(first.state, 'done', JSON.stringify(first));
      await shows(a, ASKED_BACK);
      await a.frame.locator('summary', { hasText: 'Done in' }).last().click({ timeout: 10_000 });
      await shows(a, 'Your campaign has started.');
      assert.deepEqual(stack.rows(`select 1 from public.approvals where company_id = '${a.company}'`), [], 'no yes is asked while the page has open questions');
      campaign.run = stack.rows(`select run_id from ufa.records where client_id = '${a.company}' and kind = 'campaign' limit 1`)[0].run_id;
      const { page_pictures, ...theRest } = stack.ownersAnswers;
      ownersAnswers = [theRest, { page_pictures }];
      await say(a, TELL);
      for (const said of [theRest.offer_name, page_pictures.split('\n')[0]]) {
        const asks = await runTurns(a);
        assert.equal(`${asks.state} ${asks.waiting_on}`, 'waiting approval', JSON.stringify(asks));
        const answer = a.frame.locator('[data-approval-status="pending"]', { hasText: said }).first();
        await answer.waitFor({ timeout: 30_000 });
        await answer.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 10_000 });
        await until('the stored yes', 30_000, async () =>
          stack.rows(`select 1 from public.approvals where company_id = '${a.company}' and status = 'pending'`).length === 0);
      }
      const job = await runTurns(a);
      assert.equal(`${job.state} ${job.waiting_on}`, 'waiting approval', JSON.stringify(job));
      await shows(a, TELL);
      await a.frame.locator('summary', { hasText: 'Waiting at step' }).last().click({ timeout: 10_000 });
      await shows(a, PLAN_LINE);
      const card = a.frame.locator('[data-approval-status="pending"]').first();
      const words = await card.innerText();
      for (const line of ['Go ahead with this plan', 'Build one landing page', 'Page solo, version A', 'Eastern']) assert.ok(words.includes(line), `${line}: ${words}`);
      assert.doesNotMatch(words, /plan_build|page\.build|UTC|\brun[-_]/, words);
      assert.match((await card.locator('[data-approval-record]').textContent()) ?? '', /plan_build, page\.build, page \S+:solo:A/);
      assert.doesNotMatch(await visibleText(a), /yes to \w+\.\w+/);
      assert.deepEqual(heavyJobs(a), [], 'nothing is built before the yes');
    });

    await step('the owner says yes in the app and the agent goes on', `JOINS1, ${ACCOUNT}, ${CALLS}`, async () => {
      await shows(a, 'Approve', 10_000);
      await a.frame.getByRole('button', { name: 'Approve', exact: true }).first().click({ timeout: 10_000 });
      const [decided] = await until('the stored yes', 30_000, async () => {
        const rows = stack.rows(`select status, decided_in from public.approvals where company_id = '${a.company}' and status <> 'pending'
          and request->>'action' = 'page.build'`);
        return rows.length > 0 && rows;
      });
      assert.deepEqual(decided, { status: 'approved', decided_in: 'app' });
      const job = await runTurns(a);
      assert.equal(job.state, 'done', JSON.stringify(job));
      await shows(a, WENT_ON);
    });

    await step('the yes starts the page build', `JOINS1, ${ACCOUNT}, ${CALLS}`, async () => {
      const [yes, ...others] = stack.rows(`select approval_id from public.approvals where company_id = '${a.company}' and status = 'approved'
        and request->>'action' = 'page.build'`);
      assert.ok(yes && others.length === 0, 'there is no one yes to act on yet');
      await stack.runKeeper();
      const [build, ...more] = heavyJobs(a);
      assert.ok(build, 'the yes built nothing');
      assert.equal(more.length, 0, 'one yes, one build');
      const { command } = build.payload;
      assert.deepEqual([command[command.indexOf('--action') + 1], command[command.indexOf('--approval') + 1]], ['page.build', yes.approval_id]);
      const failed = stack.rows(`select reason from public.jobs where company_id = '${a.company}' and kind = 'light' and state = 'failed'`);
      assert.deepEqual(failed, []);
    });

    if (stack.buildMinutes > 0) {
      await step(`a build of ${stack.buildMinutes} minutes ends in the one computer it was started in, each piece written once`, null, async () => {
        const row = () => stack.rows(`select id, state, reason, attempts, payload->'computer' as computer from public.jobs
          where company_id = '${a.company}' and kind = 'heavy'`);
        const [first] = row();
        const began = Date.now();
        let jumps = 0;
        while (['queued', 'running'].includes(row()[0].state)) {
          assert.ok(Date.now() - began < 400_000, 'it never ends');
          const { computers, thinking } = await stack.wrote();
          assert.ok(computers.filter((state) => state === 'running').length <= 1, 'never two at once');
          // Only the model is slow: the work of this machine counts in its own time, not twelve times over.
          if (thinking) {
            stack.aMinuteLater();
            jumps += 1;
          }
          assert.equal((await stack.runKeeper()).status, 200);
          await new Promise((done) => setTimeout(done, 5_000));
        }
        const minutes = jumps + (Date.now() - began) / 60_000;
        const [last, ...others] = row();
        const { wrote, computers } = await stack.wrote();
        console.log(JSON.stringify({ minutes, wrote, computers, last }));
        assert.deepEqual([last.state, last.reason, last.attempts, others], ['done', null, 1, []]);
        assert.ok(minutes >= stack.buildMinutes, `it took ${minutes} minutes`);
        assert.deepEqual([last.id, last.computer.name, computers], [first.id, first.computer.name, ['stopped']]);
        assert.deepEqual(wrote.flat().sort(), [
          'copy/copy-manifest.json', 'copy/internal-manuscript.md', 'copy/public-copy.md', 'font-action-plan/action-plan.md',
          'font-action-plan/font-map.json', 'review',
        ]);
        const pages = stack.rows(`select record_id, revision from ufa.records where client_id = '${a.company}' and kind = 'page_revision'`);
        assert.deepEqual(pages, [{ record_id: `${campaign.run}:solo:A`, revision: 1 }], 'one page set');
        assert.equal(kept(a, 'page_revision', `${campaign.run}:solo:A`)?.look_receipt?.status, 'passed');
      });
      return;
    }

    await step('the page job has version A written and reviewed, builds it, checks it and looks at it', null, async () => {
      const job = await runPageWork(a);
      assert.deepEqual([job.state, job.reason], ['done', null]);
      const page = kept(a, 'page_revision', `${campaign.run}:solo:A`);
      assert.equal(page?.look_receipt?.status, 'passed', JSON.stringify(page?.look_receipt));
    });

    await step('version B is built', null, async () => {
      await openChat(a);
      await say(a, B_ASK);
      const asks = await runTurns(a);
      assert.equal(`${asks.state} ${asks.waiting_on}`, 'waiting approval', JSON.stringify(asks));
      assert.equal(heavyJobs(a).length, 1, 'no version B is built before the yes');
      const card = a.frame.locator('[data-approval-status="pending"]', { hasText: B_PLAN }).first();
      await card.waitFor({ timeout: 30_000 });
      await card.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 10_000 });
      await until('the stored yes', 30_000, async () =>
        stack.rows(`select 1 from public.approvals where company_id = '${a.company}' and status = 'pending'`).length === 0);
      const turn = await runTurns(a);
      assert.equal(turn.state, 'done', JSON.stringify(turn));
      assert.equal(heavyJobs(a).length, 2, 'the yes started version B');
      const job = await runPageWork(a);
      assert.deepEqual([job.state, job.reason], ['done', null]);
      assert.equal(kept(a, 'page_revision', `${campaign.run}:solo:B`)?.look_receipt?.status, 'passed');
    });

    await step('the owner sees the finished page in the app', null, async () => {
      for (const [version, words] of [['A', PAGE_WORDS], ['B', B_WORDS]]) {
        await openMenu(a, 'Pages');
        // Once a picture of the card is there it is a link too: to itself, in a new tab. The page opens with Open.
        const card = a.frame.locator(`[data-row-id*="${campaign.run}:solo:${version}"]`);
        await card.locator('[data-look-pictures] a').nth(1).waitFor({ timeout: 30_000 });
        await card.getByRole('link', { name: 'Open', exact: true }).click({ timeout: 10_000 });
        await a.frame.frameLocator('iframe[data-preview-frame]').getByText(words, { exact: false }).first().waitFor({ timeout: 30_000 }).catch(async () => {
          assert.fail(`version ${version} is not shown at ${a.frame.url()}\nRefused: ${a.refused.join(' | ')}\nScreen: ${(await visibleText(a)).slice(-600)}`);
        });
      }
    });

    await step('version A is put into Convert & Flow, not published', null, async () => {
      await work(a, PUT_A_ASK);
      const job = await runPageWork(a);
      assert.deepEqual([job.state, job.reason], ['done', null]);
      const [page, ...others] = await stack.cafPages();
      assert.deepEqual([page?.name, others.length], ['Bread class A', 0]);
      holdsTheOwnersAnswers(page.html, PAGE_WORDS);
    });

    await step("the lists and results show the company's own rows", `JOINS1, ${TILES}`, async () => {
      stack.signUp(a.company, RUN_A);
      stack.signUp(b.company, RUN_B);
      a.refused.length = 0;
      await openMenu(a, 'Pages');
      for (const version of ['A', 'B']) await a.frame.locator(`[data-row-id*="${campaign.run}:solo:${version}"]`).first().waitFor({ timeout: 30_000 });
      await openMenu(a, 'Leads');
      await shows(a, RUN_A);
      await openMenu(a, 'Results');
      await openMenu(a, 'Leads');
      await openMenu(a, 'Results'); // the same numbers asked for a second time
      await a.page.waitForTimeout(4_000);
      assert.deepEqual(a.refused, []);
    });

    await step('unlinked, the campaigns keep their account and the work waits; linking again carries on', null, async () => {
      await work(a, PUT_B_ASK);
      const campaigns = () => stack.rows(`select record_id, text from ufa.records where client_id = '${a.company}' and kind = 'campaign' order by record_id, revision`);
      const before = campaigns();
      const off = await appCall(a, '/api/connect', { action: 'unlink_caf' });
      assert.equal(off.status, 200, off.text);
      assert.deepEqual(stack.rows(`select state from public.caf_connections where company_id = '${a.company}'`), [{ state: 'not_linked' }]);
      const held = heavyJobs(a).at(-1);
      assert.deepEqual([held?.state, held?.waiting_on], ['waiting', 'sign-in'], 'version B waits for the account');
      assert.equal(accountsOf(a).length, 1);
      assert.equal((await sendSignIn(a)).status, 201);
      assert.deepEqual(accountsOf(a).map((kept) => kept.revision), [2]);
      assert.deepEqual(campaigns(), before);
      const job = await runPageWork(a);
      assert.deepEqual([job.state, job.reason], ['done', null], 'the waiting work went on');
      const pages = await stack.cafPages();
      assert.deepEqual(pages.map((page) => page.name), ['Bread class A', 'Bread class B']);
      holdsTheOwnersAnswers(pages[1].html, B_WORDS);
    });

    await step('the owner says yes to publish, the yes reaches the publish step, and the app says the page waits for the owner', null, async () => {
      await openChat(a);
      await say(a, PUBLISH_ASK);
      const asked = await runTurns(a);
      assert.equal(`${asked.state} ${asked.waiting_on}`, 'waiting approval', JSON.stringify(asked));
      // The card itself: the folded list of steps holds the same words, out of sight.
      const card = a.frame.locator('[data-approval-status="pending"]', { hasText: PUBLISH_PLAN });
      await card.waitFor({ timeout: 30_000 });
      const jobs = heavyJobs(a).length;
      await card.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 10_000 });
      await until('the publish job', 60_000, async () => (await stack.runKeeper(), heavyJobs(a).length > jobs));
      const job = await runPageWork(a);
      assert.ok(WAITS_LINE.test(job.reason ?? ''), `the publish step ended otherwise: ${JSON.stringify(job)}`);
      await shows(a, WAITS_LINE.exec(job.reason ?? '')![0]);
      assert.doesNotMatch(await visibleText(a), /Failed: Your yes/);
      assert.equal(kept(a, 'skill06_publish', `${campaign.run}:solo:A:r1`)?.published ?? false, false, 'nothing says the page is live');
    });

    await step('a second company opens the app and sees none of it', null, async () => {
      await openFromCommandCenter(b);
      const theirs = [HELLO, HELLO_ANSWER, PLAN_ASK, ASKED_BACK, TELL, PLAN_LINE, WENT_ON, PUBLISH_PLAN, PAGE_WORDS, RUN_A, campaign.run, a.company, a.name];
      for (const entry of NAV_ENTRIES) {
        await openMenu(b, entry.label);
        await b.page.waitForTimeout(4_000);
        const html = await b.frame.content();
        assert.deepEqual(theirs.filter((words) => html.includes(words)), [], entry.label);
      }
      const chats = stack.rows(`select id from public.chats where company_id = '${a.company}'`);
      assert.ok(chats.length > 0, 'the first company has a chat to look for');
      for (const { id } of chats) {
        for (const path of [`/api/message?chat_id=${id}`, `/api/chats/${id}`, `/api/events?chat_id=${id}`]) {
          const mine = await appCall(a, path);
          const answer = await appCall(b, path);
          assert.notEqual(answer.status, 200, `${path} answered the second company`);
          assert.deepEqual(theirs.filter((words) => answer.text.includes(words)), [], path);
          if (path.startsWith('/api/message')) assert.equal(mine.status, 200, `the control: the first company reads ${path}: ${mine.text}`);
        }
      }
    });

    await step("a second company's lists show its own rows only", null, async () => {
      await openMenu(b, 'Leads');
      await shows(b, RUN_B);
      assert.equal((await visibleText(b)).includes(RUN_A), false);
      await openMenu(b, 'Pages'); // it made no page, and the first company's two are not there
      await b.page.waitForTimeout(4_000);
      assert.equal(await b.frame.locator('[data-row-id]').count(), 0, await visibleText(b));
      assert.equal((await visibleText(b)).includes(RUN_A), false);
    });

    await step('a removed company\'s box shuts at once', null, async () => {
      assert.equal(await mayFrame(b), true);
      const frozen = await support(`companies/${b.company}/freeze`, {});
      assert.equal(frozen.status, 200, frozen.text);
      assert.equal(await mayFrame(b), false, 'the box may still show the app');
      assert.equal(await mayFrame(a), true, 'the other box is untouched');
    });

    await step('no key, code or pass is left in a log', null, async () => {
      assert.ok(stack.secrets.every((held) => typeof held === 'string' && held.length > 5));
      const logs = stack.logs(Infinity);
      for (const held of stack.secrets) assert.equal(logs.includes(held), false, 'a secret value is in a log');
    });
  } finally {
    if (process.env.WALK_LOGS) console.log(stack.logs(3_000));
    await browser?.close();
    await stack.stop();
  }
});
