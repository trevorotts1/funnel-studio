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
  type SandboxFactory,
  type StartedSandbox,
} from '../../../lib/sandbox';

// F104 CF-7 — the production sign-in window starter and browser handle.
//
// The starter goes through F101's one starter (saved copies off, short
// allowed-address list, empty env) and writes browser.py into the sandbox's
// Playwright Chromium image.  Each owner action is one short Playwright CDP
// command there; typed keys go straight to the browser's keyboard, never to a
// table, log, file or response.  The Python source is embedded below and kept
// identical to engine/host/signin_window/browser.py by a unit test.

export const SIGNIN_SANDBOX_WORK_DIR = '/vercel/sandbox/ufa/signin';
export const SIGNIN_SANDBOX_DRIVER_PATH = `${SIGNIN_SANDBOX_WORK_DIR}/browser.py`;
const SIGNIN_SCREENSHOT_PATH = `${SIGNIN_SANDBOX_WORK_DIR}/screen.png`;
const DRIVER_TIMEOUT_MS = 30_000;

export const SANDBOX_SIGNIN_BROWSER_SOURCE = String.raw`"""F104 sign-in window browser: the sandbox Chrome over Playwright.

This is the production SignInBrowser behind engine.host.signin_window's
SignInWindow.  It runs inside the sign-in sandbox (the F101 worker image has
Playwright and one headless Chromium) and is also a small CLI the TypeScript
starter calls through the sandbox, one command per call:

  python3 browser.py launch <https-url>   start Chromium with CDP on loopback
  python3 browser.py key <key>            send one key straight to the page
  python3 browser.py click <x> <y>        send one click to the page
  python3 browser.py state                screenshot + signed-in check
  python3 browser.py token                read the resulting refresh token
  python3 browser.py close                stop Chromium and remove the screen

The key value is never logged, stored or written to a file; it goes straight
to Playwright's keyboard and the answer carries no key.  Playwright is
imported only when a real browser command runs, so tests use a stand-in page
with no browser installed.
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Sequence

CDP_PORT = 9222
CDP_URL = "http://127.0.0.1:9222"
WORK_DIR = Path("/vercel/sandbox/ufa/signin")
SCREENSHOT_NAME = "screen.png"
PID_NAME = "chrome.pid"
CONFIG_NAME = "window.json"
MAX_KEY_LENGTH = 64
MAX_COORDINATE = 100000
LAUNCH_WAIT_SECONDS = 30.0
TOKEN_MIN_LENGTH = 1
TOKEN_MAX_LENGTH = 8192

# Finds the stored refresh token in either browser storage without reading
# the app's own code.  The browser's screen and token go only to the caller.
TOKEN_JS = """
() => {
  const isToken = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 8192 && !/[\\r\\n\\u0000]/.test(value);
  const find = (node, depth) => {
    if (depth > 8 || node === null || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = find(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const [key, value] of Object.entries(node)) {
      if (/refresh.?token/i.test(key) && isToken(value)) return value;
      const found = find(value, depth + 1);
      if (found) return found;
    }
    return null;
  };
  for (const store of [window.localStorage, window.sessionStorage]) {
    try {
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index) || '';
        const raw = store.getItem(key) || '';
        if (/refresh.?token/i.test(key) && isToken(raw)) return raw;
        try {
          const parsed = JSON.parse(raw);
          const found = find(parsed, 0);
          if (found) return found;
        } catch (error) {}
      }
    } catch (error) {}
  }
  return null;
}
"""


def _clean_url(value: str) -> str:
    text = (value or "").strip().split("#", 1)[0]
    return text.rstrip("/")


def _valid_token(value: object) -> Optional[str]:
    if not isinstance(value, str):
        return None
    if len(value) < TOKEN_MIN_LENGTH or len(value) > TOKEN_MAX_LENGTH:
        return None
    if any(mark in value for mark in ("\r", "\n", "\x00")):
        return None
    return value


class PlaywrightSignInBrowser:
    """SignInBrowser over one live Playwright page (the sandbox Chrome)."""

    def __init__(
        self,
        page: Any,
        *,
        initial_url: str = "",
        closer: Optional[Callable[[], None]] = None,
    ) -> None:
        self._page = page
        self._initial_url = _clean_url(initial_url)
        self._closer = closer
        self._closed = False

    def navigate(self, url: str) -> None:
        """Load the sign-in page when the window's Chrome first opens."""
        self._page.goto(url, wait_until="domcontentloaded", timeout=30000)

    def send_key(self, key: str) -> None:
        if not isinstance(key, str) or not key or len(key) > MAX_KEY_LENGTH or "\x00" in key:
            raise ValueError("a typed key is one short string")
        if len(key) == 1:
            self._page.keyboard.type(key)
        else:
            self._page.keyboard.press(key)

    def send_click(self, x: int, y: int) -> None:
        self._page.mouse.click(x, y)

    def screenshot_png(self) -> bytes:
        data = self._page.screenshot(type="png")
        if not isinstance(data, (bytes, bytearray)) or not data:
            raise RuntimeError("the browser gave no screen picture")
        return bytes(data)

    def signed_in(self) -> bool:
        if self._refresh_token() is not None:
            return True
        current = _clean_url(str(getattr(self._page, "url", "") or ""))
        if current and self._initial_url and current != self._initial_url and not self._has_password_field():
            return True
        return False

    def sign_in_token(self) -> Optional[str]:
        return self._refresh_token()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._closer is not None:
            self._closer()

    def _has_password_field(self) -> bool:
        try:
            return int(self._page.locator('input[type="password"]').count()) > 0
        except Exception:
            return False

    def _refresh_token(self) -> Optional[str]:
        try:
            value = self._page.evaluate(TOKEN_JS)
        except Exception:
            return None
        return _valid_token(value)


class _CdpSession:
    """One short-lived Playwright connection to the sandbox Chrome over CDP."""

    def __init__(self, initial_url: str, closer: Optional[Callable[[], None]] = None) -> None:
        self._initial_url = initial_url
        self._closer = closer
        self._playwright: Any = None
        self._browser: Any = None
        self._page: Any = None

    def __enter__(self) -> PlaywrightSignInBrowser:
        from playwright.sync_api import sync_playwright

        self._playwright = sync_playwright().start()
        self._browser = self._playwright.chromium.connect_over_cdp(CDP_URL)
        for context in self._browser.contexts:
            for page in context.pages:
                self._page = page
                break
            if self._page is not None:
                break
        if self._page is None:
            context = self._browser.contexts[0] if self._browser.contexts else self._browser.new_context()
            self._page = context.new_page()
        return PlaywrightSignInBrowser(self._page, initial_url=self._initial_url, closer=self._closer)

    def __exit__(self, *_exc: object) -> None:
        if self._playwright is not None:
            try:
                self._playwright.stop()
            except Exception:
                pass
        self._playwright = None
        self._browser = None
        self._page = None


def _read_url(base_dir: Path) -> str:
    try:
        data = json.loads((base_dir / CONFIG_NAME).read_text(encoding="utf-8"))
    except Exception:
        return ""
    value = data.get("url") if isinstance(data, dict) else None
    return value if isinstance(value, str) else ""


def launch_chromium(
    url: str,
    *,
    base_dir: Path = WORK_DIR,
    wait_seconds: float = LAUNCH_WAIT_SECONDS,
) -> Dict[str, Any]:
    """Start the sandbox Chrome with CDP on loopback and open the sign-in page."""
    if not isinstance(url, str) or not url.startswith("https://"):
        return {"ok": False, "error": "the sign-in url must be an https address"}
    try:
        from playwright.sync_api import sync_playwright

        playwright = sync_playwright().start()
        try:
            executable = playwright.chromium.executable_path
        finally:
            playwright.stop()
    except Exception:
        return {"ok": False, "error": "the sandbox browser is not installed"}
    base_dir.mkdir(parents=True, exist_ok=True)
    (base_dir / CONFIG_NAME).write_text(json.dumps({"url": url}), encoding="utf-8")
    args = [
        executable,
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-address=127.0.0.1",
        f"--remote-debugging-port={CDP_PORT}",
        "--remote-allow-origins=*",
        f"--user-data-dir={base_dir / 'profile'}",
        "--window-size=1024,768",
        "about:blank",
    ]
    try:
        process = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except Exception:
        return {"ok": False, "error": "the sandbox browser could not start"}
    (base_dir / PID_NAME).write_text(str(process.pid), encoding="utf-8")
    deadline = time.time() + wait_seconds
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{CDP_URL}/json/version", timeout=1) as response:
                response.read()
            break
        except Exception:
            if process.poll() is not None:
                return {"ok": False, "error": "the sandbox browser stopped"}
            time.sleep(0.2)
    else:
        return {"ok": False, "error": "the sandbox browser did not open its debugging port"}
    try:
        with _CdpSession(url) as browser:
            browser.navigate(url)
    except Exception:
        return {"ok": False, "error": "the sign-in page did not load"}
    return {"ok": True}


Opener = Callable[[str], Any]


def _default_opener(url: str) -> _CdpSession:
    return _CdpSession(url)


def _with_browser(
    base_dir: Path,
    opener: Opener,
    action: Callable[[PlaywrightSignInBrowser], Dict[str, Any]],
    failure: str,
) -> Dict[str, Any]:
    url = _read_url(base_dir)
    if not url:
        return {"ok": False, "error": "no sign-in window is open"}
    try:
        with opener(url) as browser:
            payload = action(browser)
        return {"ok": True, **payload}
    except Exception:
        return {"ok": False, "error": failure}


def _send_key(base_dir: Path, opener: Opener, key: str) -> Dict[str, Any]:
    if not isinstance(key, str) or not key or len(key) > MAX_KEY_LENGTH or "\x00" in key:
        return {"ok": False, "error": "a typed key is one short string"}
    return _with_browser(base_dir, opener, lambda browser: (browser.send_key(key), {})[1], "the sign-in window did not take the key")


def _send_click(base_dir: Path, opener: Opener, raw_x: str, raw_y: str) -> Dict[str, Any]:
    try:
        x = int(raw_x)
        y = int(raw_y)
    except ValueError:
        return {"ok": False, "error": "a click needs whole screen positions"}
    for value in (x, y):
        if value < 0 or value > MAX_COORDINATE:
            return {"ok": False, "error": "a click needs whole screen positions"}
    return _with_browser(base_dir, opener, lambda browser: (browser.send_click(x, y), {})[1], "the sign-in window did not take the click")


def _read_state(base_dir: Path, opener: Opener) -> Dict[str, Any]:
    def action(browser: PlaywrightSignInBrowser) -> Dict[str, Any]:
        signed_in = bool(browser.signed_in())
        if not signed_in:
            (base_dir / SCREENSHOT_NAME).write_bytes(browser.screenshot_png())
        return {"signed_in": signed_in}

    return _with_browser(base_dir, opener, action, "the sign-in window is not available")


def _read_token(base_dir: Path, opener: Opener) -> Dict[str, Any]:
    def action(browser: PlaywrightSignInBrowser) -> Dict[str, Any]:
        value = browser.sign_in_token()
        return {"token": value if isinstance(value, str) and value else None}

    return _with_browser(base_dir, opener, action, "the sign-in window did not give a token")


def _close_window(
    base_dir: Path,
    terminate: Callable[[int, int], None],
) -> Dict[str, Any]:
    try:
        pid = int((base_dir / PID_NAME).read_text(encoding="utf-8").strip())
    except Exception:
        pid = 0
    if pid > 0:
        try:
            terminate(pid, signal.SIGTERM)
        except OSError:
            pass
    for name in (PID_NAME, SCREENSHOT_NAME):
        try:
            (base_dir / name).unlink()
        except OSError:
            pass
    return {"ok": True}


def main(
    argv: Optional[Sequence[str]] = None,
    *,
    opener: Optional[Opener] = None,
    base_dir: Optional[Path] = None,
    terminate: Optional[Callable[[int, int], None]] = None,
) -> int:
    """Run one driver command and print one JSON answer; the key is never printed."""
    args = list(sys.argv[1:] if argv is None else argv)
    base = Path(base_dir) if base_dir is not None else WORK_DIR
    open_session = opener if opener is not None else _default_opener
    kill = terminate if terminate is not None else os.kill
    if not args:
        payload: Dict[str, Any] = {"ok": False, "error": "a command is needed"}
    elif args[0] == "launch":
        payload = (
            launch_chromium(args[1], base_dir=base)
            if len(args) == 2
            else {"ok": False, "error": "launch takes one url"}
        )
    elif args[0] == "key":
        payload = (
            _send_key(base, open_session, args[1])
            if len(args) == 2
            else {"ok": False, "error": "key takes one short string"}
        )
    elif args[0] == "click":
        payload = (
            _send_click(base, open_session, args[1], args[2])
            if len(args) == 3
            else {"ok": False, "error": "click takes x and y"}
        )
    elif args[0] == "state":
        payload = _read_state(base, open_session) if len(args) == 1 else {"ok": False, "error": "state takes nothing"}
    elif args[0] == "token":
        payload = _read_token(base, open_session) if len(args) == 1 else {"ok": False, "error": "token takes nothing"}
    elif args[0] == "close":
        payload = _close_window(base, kill) if len(args) == 1 else {"ok": False, "error": "close takes nothing"}
    else:
        payload = {"ok": False, "error": "an unknown command"}
    print(json.dumps(payload, separators=(",", ":")))
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
`;

type DriverInfo = Record<string, unknown>;

async function runSignInDriver(
  sandbox: StartedSandbox['sandbox'],
  command: string,
  args: string[] = [],
): Promise<DriverInfo> {
  const unavailable = (): CafRefusal =>
    new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
  let exitCode: number;
  let stdout: string;
  try {
    const result = await sandbox.runCommand({
      cmd: 'python3',
      args: [SIGNIN_SANDBOX_DRIVER_PATH, command, ...args],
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

export async function createSandboxSignInHandle(
  started: StartedSandbox,
  signInUrl: string,
): Promise<SignInWindowHandle> {
  const sandbox = started.sandbox;
  let closed = false;
  let done = false;
  let token: string | null = null;

  await sandbox.mkDir(SIGNIN_SANDBOX_WORK_DIR);
  await sandbox.writeFiles([
    { path: SIGNIN_SANDBOX_DRIVER_PATH, content: Buffer.from(SANDBOX_SIGNIN_BROWSER_SOURCE, 'utf8') },
  ]);
  await runSignInDriver(sandbox, 'launch', [signInUrl]);

  return {
    async sendKey(key: string): Promise<void> {
      if (closed) throw new CafRefusal('window_not_found', 'That sign-in window is not open for this company.', 404);
      await runSignInDriver(sandbox, 'key', [key]);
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
        const got = await runSignInDriver(sandbox, 'token');
        token = typeof got.token === 'string' && got.token.length > 0 ? got.token : null;
        done = true;
        return { state: 'done', done: true, closed: false, screenshot: null, message: null };
      }
      let screenshot: string | null = null;
      try {
        const picture = await sandbox.readFileToBuffer({ path: SIGNIN_SCREENSHOT_PATH });
        if (picture && picture.length > 0) screenshot = `data:image/png;base64,${picture.toString('base64')}`;
      } catch {
        screenshot = null;
      }
      return { state: 'open', done: false, closed: false, screenshot, message: null };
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
      await started.destroy(reason).catch(() => undefined);
    },
  };
}

export type SandboxSignInStarterOptions = {
  signInUrl: string | null | undefined;
  supabaseUrl: string | null | undefined;
  factory?: SandboxFactory;
};

export function createSandboxSignInStarter(options: SandboxSignInStarterOptions): SignInWindowStarter {
  return async (request: SignInWindowStartRequest): Promise<SignInWindowHandle> => {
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
    if (request.persistent !== false || requestedHost !== signInHost || Object.keys(request.env).length > 0) {
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
    const started = await startSignInSandbox({
      timeoutMs: request.timeout_ms,
      // F101 requires both the Convert & Flow and Supabase address groups.
      network: { addresses: { convertAndFlow: [signInHost], supabase: [supabaseHost] } },
      env: {},
      factory: options.factory,
    });
    try {
      return await createSandboxSignInHandle(started, signInUrl);
    } catch (error) {
      await started.destroy('start failed').catch(() => undefined);
      if (error instanceof CafRefusal) throw error;
      throw new CafRefusal('signin_unavailable', CAF_SIGNIN_START_UNAVAILABLE, 503);
    }
  };
}
