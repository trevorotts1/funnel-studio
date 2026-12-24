import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import { CAF_LINK_DEPS_SLOT, getCafLinkDeps } from '../../src/app/api/caf-link/route-factory';
import { SIGNIN_TOKEN_PATH, createSandboxSignInStarter } from '../../src/app/api/caf-link/sandbox-starter';
import {
  CafRefusal,
  createCafSignInManager,
  createMemoryCafLinkStore,
  currentSignInWindowStarter,
  registerSignInWindowStarter,
} from '../../src/lib/caf-link';
import type { FoundSandbox, SandboxCreateParams, SandboxRunCommandParams } from '../../src/lib/sandbox';

// CF-7 — on Vercel two requests of one sign-in window can land on two server
// processes. The window id carries the sandbox's name, so the second process
// finds the same window; the sandbox's company tag keeps other companies out.

const SIGNIN_URL = 'https://caf-signin.example.test/sign-in';
const SUPABASE_URL = 'https://project.supabase.example';
const PLANTED_TOKEN = 'planted-starter-token-0011';

class CloudSandbox implements FoundSandbox {
  status = 'running';
  signedIn = false;
  private lastActivityMs: number;
  private tokenFile: Buffer | null = null;
  readonly commands: string[][] = [];
  readonly keys: string[] = [];
  readonly name: string;
  readonly tags?: Record<string, string>;

  constructor(params: SandboxCreateParams, private readonly clock: { now: number }) {
    this.lastActivityMs = clock.now;
    this.name = params.name;
    this.tags = params.tags;
  }
  async mkDir(): Promise<void> {}
  async writeFiles(): Promise<void> {}
  async readFileToBuffer(file: { path: string }): Promise<Buffer | null> {
    return file.path === SIGNIN_TOKEN_PATH ? this.tokenFile : Buffer.from('screen');
  }
  async runCommand(params: SandboxRunCommandParams) {
    if (this.status !== 'running') throw new Error('sandbox stopped');
    const [, command, ...args] = params.args ?? [];
    this.commands.push([command, ...args]);
    if (params.stdin) this.keys.push(await text(params.stdin));
    if (command === 'key' || command === 'click') this.lastActivityMs = this.clock.now;
    if (command === 'token') this.tokenFile = Buffer.from(PLANTED_TOKEN);
    const extra =
      command === 'state'
        ? { signed_in: this.signedIn, idle_seconds: (this.clock.now - this.lastActivityMs) / 1000 }
        : {};
    return { exitCode: 0, stdout: async () => JSON.stringify({ ok: true, ...extra }), stderr: async () => '' };
  }
  async update(): Promise<void> {}

  async stop(): Promise<void> {
    this.status = 'stopped';
  }
}

function makeCloud() {
  const clock = { now: Date.UTC(2026, 11, 23, 17) };
  const sandboxes = new Map<string, CloudSandbox>();
  const starter = createSandboxSignInStarter({
    signInUrl: SIGNIN_URL,
    supabaseUrl: SUPABASE_URL,
    factory: async (params) => {
      const sandbox = new CloudSandbox(params, clock);
      sandboxes.set(params.name, sandbox);
      return sandbox;
    },
    finder: async (name) => sandboxes.get(name) ?? null,
  });
  const store = createMemoryCafLinkStore();
  // Each manager stands for one server process: nothing in memory is shared.
  const process = () => createCafSignInManager({ store, starter, signInUrl: SIGNIN_URL, now: () => clock.now });
  const only = () => [...sandboxes.values()][0];
  return { clock, sandboxes, starter, store, process, only };
}

const refused = (code: string) => (error: unknown) => error instanceof CafRefusal && error.code === code;

test('CF-7: poll still answers after the deps slot is cleared between start and poll', async () => {
  const host = globalThis as Record<PropertyKey, unknown>;
  host.WebSocket ??= class {}; // Node 20 has none and the Supabase client asks for one
  const previousDeps = host[CAF_LINK_DEPS_SLOT];
  const previousStarter = currentSignInWindowStarter();
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    CAF_SIGNIN_URL: SIGNIN_URL,
  };
  const previousEnv = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  const cloud = makeCloud();
  registerSignInWindowStarter(cloud.starter);
  delete host[CAF_LINK_DEPS_SLOT];
  const first = getCafLinkDeps();
  assert.ok(first);
  const { window_id } = await first.signIn.start('company_a', 'owner_a');
  try {

    delete host[CAF_LINK_DEPS_SLOT];
    const second = getCafLinkDeps();
    assert.ok(second);
    assert.notEqual(second, first);
    const view = await second.signIn.poll('company_a', window_id);
    assert.equal(view.state, 'open');
    assert.match(String(view.screenshot), /^data:image\/png;base64,/);
    await second.signIn.close('company_a', window_id);
    assert.equal(cloud.only().status, 'stopped');
  } finally {
    await first.signIn.close('company_a', window_id); // clears the first process's time limit
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    registerSignInWindowStarter(previousStarter);
    if (previousDeps === undefined) delete host[CAF_LINK_DEPS_SLOT];
    else host[CAF_LINK_DEPS_SLOT] = previousDeps;
  }
});

test('CF-7: keys, the finished sign-in and a new start work across server processes', async (t) => {
  const cloud = makeCloud();
  const [a, b] = [cloud.process(), cloud.process()];
  const { window_id } = await a.start('company_a', 'owner_a');
  t.after(() => a.close('company_a', window_id).catch(() => undefined)); // a failed run must not wait for the time limit
  const sandbox = cloud.only();
  await b.sendKey('company_a', window_id, 'x');
  await b.sendClick('company_a', window_id, 3, 4);
  assert.deepEqual(sandbox.commands, [['launch', SIGNIN_URL], ['key'], ['click', '3', '4']]);
  assert.deepEqual(sandbox.keys, ['x'], 'the key arrives on stdin');
  await assert.rejects(() => a.start('company_a', 'owner_a'), refused('window_already_open'));

  sandbox.signedIn = true;
  const done = await b.poll('company_a', window_id);
  assert.equal(done.done, true);
  assert.equal(JSON.stringify(done).includes(PLANTED_TOKEN), false);
  assert.equal(cloud.store.vault.get('company_a:caf_signin_token'), PLANTED_TOKEN);
  assert.equal(sandbox.status, 'stopped');

  // The first process still remembers the ended window; it must not block a new one.
  const again = await a.start('company_a', 'owner_a');
  assert.notEqual(again.window_id, window_id);
  await a.close('company_a', again.window_id);
  await assert.rejects(() => b.poll('company_a', again.window_id), refused('window_not_found'));
});

const MINUTE = 60_000;

test('F104-A7: activity through one server process keeps the window open for the other', async () => {
  const cloud = makeCloud();
  const [a, b] = [cloud.process(), cloud.process()];
  const t0 = cloud.clock.now;
  const { window_id } = await a.start('company_a', 'owner_a');
  try {
    assert.equal((await b.poll('company_a', window_id)).state, 'open');
    cloud.clock.now = t0 + 9 * MINUTE;
    await a.sendKey('company_a', window_id, 'x');
    cloud.clock.now = t0 + 11 * MINUTE;
    assert.equal((await b.poll('company_a', window_id)).state, 'open', 'the poll sees the key the other process took');

    await b.sendKey('company_a', window_id, 'y');
    cloud.clock.now = t0 + 20 * MINUTE;
    await a.sendKey('company_a', window_id, 'z'); // eleven minutes after this process's own last key
    assert.deepEqual(cloud.only().keys, ['x', 'y', 'z']);

    cloud.clock.now = t0 + 30 * MINUTE;
    const closed = await b.poll('company_a', window_id);
    assert.equal(closed.state, 'closed');
    assert.equal(closed.message, 'The sign-in window closed after ten idle minutes.');
    assert.equal(cloud.only().status, 'stopped');
  } finally {
    await a.close('company_a', window_id); // clears the first process's time limit
  }
});

test('F104-A7: a window left idle takes no key and does not block a new one', async (t) => {
  const cloud = makeCloud();
  const a = cloud.process();
  const first = await a.start('company_a', 'owner_a');
  t.after(() => a.close('company_a', first.window_id).catch(() => undefined));
  cloud.clock.now += 10 * MINUTE;
  const second = await a.start('company_a', 'owner_a');
  t.after(() => a.close('company_a', second.window_id).catch(() => undefined));
  assert.equal(cloud.only().status, 'stopped');
  cloud.clock.now += 10 * MINUTE;
  await assert.rejects(() => a.sendKey('company_a', second.window_id, 'x'), refused('window_expired'));
  assert.notEqual(second.window_id, first.window_id);
  assert.deepEqual([...cloud.sandboxes.values()].map((sandbox) => sandbox.status), ['stopped', 'stopped']);
});

test('CF-7: another company cannot reach a window through a second process', async () => {
  const cloud = makeCloud();
  const first = cloud.process();
  const { window_id } = await first.start('company_a', 'owner_a');
  const other = cloud.process();
  try {
    await assert.rejects(() => other.poll('company_b', window_id), refused('window_not_found'));
    await assert.rejects(() => other.sendKey('company_b', window_id, 'x'), refused('window_not_found'));
    await assert.rejects(() => other.close('company_b', window_id), refused('window_not_found'));
    await assert.rejects(() => other.poll('company_a', 'win_missing'), refused('window_not_found'));
    assert.equal(cloud.only().status, 'running');
    assert.deepEqual(cloud.only().commands, [['launch', SIGNIN_URL]]);
  } finally {
    await first.close('company_a', window_id);
  }
});

// The page script itself, run against a stand-in of the browser database.
function readTokenWith(rows: unknown[] | null): Promise<unknown> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const source = readFileSync(resolve(root, 'engine/host/signin_window/browser.py'), 'utf8');
  const script = /TOKEN_JS = """\n([\s\S]*?)"""/.exec(source)?.[1];
  assert.ok(script);
  const fire = (request: Record<string, any>, name: string) => queueMicrotask(() => request[name]?.());
  const indexedDB = {
    open(name: string) {
      assert.equal(name, 'firebaseLocalStorageDb');
      const request: Record<string, any> = { transaction: { abort: () => fire(request, 'onerror') } };
      request.result = {
        close: () => undefined,
        objectStoreNames: { contains: (store: string) => store === 'firebaseLocalStorage' },
        transaction: () => ({
          objectStore: () => ({
            getAll: () => {
              const all: Record<string, any> = { result: rows };
              fire(all, 'onsuccess');
              return all;
            },
          }),
        }),
      };
      fire(request, rows === null ? 'onupgradeneeded' : 'onsuccess');
      return request;
    },
  };
  return new Function('indexedDB', `return (${script})()`)(indexedDB) as Promise<unknown>;
}

test("CF-7: the sign-in token is read from Convert & Flow's own browser record", async () => {
  const user = { fbase_key: 'firebase:authUser:x:[DEFAULT]', value: { stsTokenManager: { refreshToken: PLANTED_TOKEN } } };
  assert.equal(await readTokenWith([{ fbase_key: 'other', value: 'x' }, user]), PLANTED_TOKEN);
  assert.equal(await readTokenWith([]), null, 'not signed in yet');
  assert.equal(await readTokenWith(null), null, 'no database yet, and none is made');
});
