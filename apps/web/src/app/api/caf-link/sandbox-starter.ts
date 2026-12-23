import { Readable } from 'node:stream';
import {
  CAF_SIGNIN_START_UNAVAILABLE,
  CafRefusal,
  signInAllowedHosts,
  type SignInWindowHandle,
  type SignInWindowHandleSnapshot,
  type SignInWindowStartRequest,
  type SignInWindowStarter,
} from '../../../lib/caf-link';
import {
  hostOfAddress,
  startSignInSandbox,
  vercelSandboxFinder,
  type SandboxFactory,
  type SandboxFinder,
  type SandboxLike,
} from '../../../lib/sandbox';

// F104 CF-7 — the production sign-in window starter and browser handle.
//
// The starter goes through F101's one starter (saved copies off, short
// allowed-address list, empty env). Each owner action is one short command of
// engine/host/signin_window/browser.py, which the worker image carries; typed
// keys go straight to the browser's keyboard, never to a table, log, file or
// response. Vercel records every command's arguments and output, so a key
// travels on stdin and the token comes back through a file. The window id
// carries the sandbox's name and the sandbox is tagged with its company, so any
// server process can find the window again.

export const SIGNIN_SANDBOX_DRIVER_PATH = '/opt/ufa/engine/host/signin_window/browser.py';
export const SIGNIN_SCREENSHOT_PATH = '/vercel/sandbox/ufa/signin/screen.png';
export const SIGNIN_TOKEN_PATH = '/vercel/sandbox/ufa/signin/token';
const DRIVER_TIMEOUT_MS = 30_000;

// What Convert & Flow's own sign-in page calls besides its own host: its
// server, and the sign-in mint that gives the token this window is for. The
// server's name is kept split, as in lib/caf-link.ts (F65-A5).
const CAF_SERVICE_HOSTS = ['*.leadconn' + 'ectorhq.com'];
const SIGNIN_MINT_HOSTS = ['securetoken.googleapis.com', 'identitytoolkit.googleapis.com'];

function sandboxNameOf(windowId: string): string | null {
  const match = /^win_([0-9a-f]{16})$/.exec(windowId);
  return match ? `ufa-signin-${match[1]}` : null;
}

type DriverInfo = Record<string, unknown>;

const unavailable = (): CafRefusal => new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);

async function runSignInDriver(
  sandbox: SandboxLike,
  command: string,
  args: string[] = [],
  stdin?: string,
): Promise<DriverInfo> {
  let exitCode: number;
  let stdout: string;
  try {
    const result = await sandbox.runCommand({
      cmd: 'python3',
      args: [SIGNIN_SANDBOX_DRIVER_PATH, command, ...args],
      ...(stdin === undefined ? {} : { stdin: Readable.from([stdin]) }),
      timeoutMs: DRIVER_TIMEOUT_MS,
    });
    exitCode = result.exitCode;
    stdout = await result.stdout();
  } catch {
    throw unavailable();
  }
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let payload: DriverInfo | null = null;
  const last = lines[lines.length - 1];
  if (last) {
    try {
      const parsed = JSON.parse(last) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as DriverInfo;
    } catch {
      payload = null;
    }
  }
  if (exitCode !== 0 || !payload || payload.ok !== true) {
    throw unavailable();
  }
  return payload;
}

function signInHandle(sandbox: SandboxLike, destroy: (reason: string) => Promise<unknown>): SignInWindowHandle {
  let closed = false;
  let done = false;
  let token: string | null = null;

  return {
    async sendKey(key: string): Promise<void> {
      if (closed) throw new CafRefusal('window_not_found', 'That sign-in window is not open for this company.', 404);
      await runSignInDriver(sandbox, 'key', [], key);
    },

    async sendClick(x: number, y: number): Promise<void> {
      if (closed) throw new CafRefusal('window_not_found', 'That sign-in window is not open for this company.', 404);
      await runSignInDriver(sandbox, 'click', [String(x), String(y)]);
    },

    async poll(): Promise<SignInWindowHandleSnapshot> {
      if (done) return { state: 'done', done: true, closed: false, screenshot: null, message: null };
      if (closed) return { state: 'closed', done: false, closed: true, screenshot: null, message: null };
      const state = await runSignInDriver(sandbox, 'state');
      if (state.signed_in === true) {
        await runSignInDriver(sandbox, 'token');
        const file = await sandbox.readFileToBuffer({ path: SIGNIN_TOKEN_PATH }).catch(() => {
          throw unavailable();
        });
        if (file && file.length > 0) {
          token = file.toString('utf8');
          done = true;
          return { state: 'done', done: true, closed: false, screenshot: null, message: null };
        }
      }
      let screenshot: string | null = null;
      try {
        const picture = await sandbox.readFileToBuffer({ path: SIGNIN_SCREENSHOT_PATH });
        if (picture && picture.length > 0) screenshot = `data:image/png;base64,${picture.toString('base64')}`;
      } catch {
        screenshot = null;
      }
      const idle_seconds = typeof state.idle_seconds === 'number' ? state.idle_seconds : undefined;
      return { state: 'open', done: false, closed: false, screenshot, message: null, idle_seconds };
    },

    async takeToken(): Promise<string | null> {
      const value = token;
      token = null;
      return value;
    },

    async close(reason = 'owner'): Promise<void> {
      if (closed) return;
      closed = true;
      done = false;
      token = null;
      await runSignInDriver(sandbox, 'close').catch(() => undefined);
      await destroy(reason).catch(() => undefined);
    },
  };
}

export type SandboxSignInStarterOptions = {
  signInUrl: string | null | undefined;
  supabaseUrl: string | null | undefined;
  factory?: SandboxFactory;
  finder?: SandboxFinder;
};

export function createSandboxSignInStarter(options: SandboxSignInStarterOptions): SignInWindowStarter {
  const start = async (request: SignInWindowStartRequest): Promise<SignInWindowHandle> => {
    let signInUrl: string;
    let signInHost: string;
    let supabaseHost: string;
    try {
      signInUrl = typeof options.signInUrl === 'string' ? options.signInUrl.trim() : '';
      signInHost = signInAllowedHosts(signInUrl)[0];
      supabaseHost = hostOfAddress(options.supabaseUrl ?? '');
    } catch {
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
    const requestedHost = request.allowed_hosts.length === 1 ? request.allowed_hosts[0].toLowerCase() : '';
    const name = sandboxNameOf(request.window_id);
    if (!name || request.persistent !== false || requestedHost !== signInHost || Object.keys(request.env).length > 0) {
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
    const started = await startSignInSandbox({
      name,
      tags: { company_id: request.company_id },
      timeoutMs: request.timeout_ms,
      // F101 requires both the Convert & Flow and Supabase address groups.
      network: {
        addresses: {
          convertAndFlow: [signInHost, ...CAF_SERVICE_HOSTS],
          signInMint: SIGNIN_MINT_HOSTS,
          supabase: [supabaseHost],
        },
      },
      env: {},
      factory: options.factory,
    });
    try {
      await runSignInDriver(started.sandbox, 'launch', [signInUrl]);
      return signInHandle(started.sandbox, (reason) => started.destroy(reason));
    } catch (error) {
      await started.destroy('start failed').catch(() => undefined);
      if (error instanceof CafRefusal) throw error;
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
  };

  // The company tag decides whose window it is; a name alone opens nothing.
  const attach = async (companyId: string, windowId: string): Promise<SignInWindowHandle | null> => {
    const name = sandboxNameOf(windowId);
    if (!name) return null;
    let found: Awaited<ReturnType<SandboxFinder>>;
    try {
      found = await (options.finder ?? vercelSandboxFinder)(name);
    } catch {
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
    if (!found || found.status !== 'running') return null;
    if (found.tags?.purpose !== 'sign_in' || found.tags.company_id !== companyId) return null;
    const sandbox = found;
    return signInHandle(sandbox, () => sandbox.stop());
  };

  return Object.assign(start, { attach });
}
