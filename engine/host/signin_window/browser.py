"""F104 sign-in window browser: the sandbox Chrome over Playwright.

This is the production SignInBrowser behind engine.host.signin_window's
SignInWindow.  It runs inside the sign-in sandbox (the F101 worker image has
Playwright and one headless Chromium) and is also a small CLI the TypeScript
starter calls through the sandbox, one command per call:

  python3 browser.py launch <https-url>   start Chromium with CDP on loopback
  python3 browser.py key                  send the one key on stdin to the page
  python3 browser.py click <x> <y>        send one click to the page
  python3 browser.py state                screenshot + signed-in check + idle seconds
  python3 browser.py token                put the refresh token in a private file
  python3 browser.py close                stop Chromium and remove the screen

The key value is never logged, stored or written to a file; it goes straight
to Playwright's keyboard and the answer carries no key.  Vercel records every
command's arguments and output, so no key and no token may be in either: the
key comes on stdin and the token leaves through a file.  Playwright is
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
TOKEN_NAME = "token"
ACTIVITY_NAME = "activity"
MAX_KEY_LENGTH = 64
MAX_COORDINATE = 100000
LAUNCH_WAIT_SECONDS = 30.0
TOKEN_MIN_LENGTH = 1
TOKEN_MAX_LENGTH = 8192

# Convert & Flow keeps its sign-in in the browser's Firebase database, the same
# record Skills 6 and 44 use; the refresh token is there only once the owner is
# signed in, emailed code included. The database is never created here.
TOKEN_JS = """
() => new Promise((resolve) => {
  const request = indexedDB.open('firebaseLocalStorageDb');
  request.onupgradeneeded = () => request.transaction.abort();
  request.onerror = () => resolve(null);
  request.onsuccess = () => {
    const db = request.result;
    const finish = (value) => { db.close(); resolve(value); };
    if (!db.objectStoreNames.contains('firebaseLocalStorage')) return finish(null);
    const rows = db.transaction('firebaseLocalStorage', 'readonly').objectStore('firebaseLocalStorage').getAll();
    rows.onerror = () => finish(null);
    rows.onsuccess = () => {
      const tokens = rows.result.map((row) => row?.value?.stsTokenManager?.refreshToken);
      finish(tokens.find((token) => typeof token === 'string' && token) ?? null);
    };
  };
})
"""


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
        closer: Optional[Callable[[], None]] = None,
    ) -> None:
        self._page = page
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
        return self._refresh_token() is not None

    def sign_in_token(self) -> Optional[str]:
        return self._refresh_token()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._closer is not None:
            self._closer()

    def _refresh_token(self) -> Optional[str]:
        try:
            value = self._page.evaluate(TOKEN_JS)
        except Exception:
            return None
        return _valid_token(value)


class _CdpSession:
    """One short-lived Playwright connection to the sandbox Chrome over CDP."""

    def __init__(self) -> None:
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
        return PlaywrightSignInBrowser(self._page)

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


def _mark_activity(base_dir: Path) -> None:
    """The file's time is the owner's last key or click, for every server process to see."""
    (base_dir / ACTIVITY_NAME).touch()


def _idle_seconds(base_dir: Path) -> float:
    return max(0.0, time.time() - (base_dir / ACTIVITY_NAME).stat().st_mtime)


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
        with _CdpSession() as browser:
            browser.navigate(url)
    except Exception:
        return {"ok": False, "error": "the sign-in page did not load"}
    _mark_activity(base_dir)
    return {"ok": True}


Opener = Callable[[str], Any]


def _default_opener(_url: str) -> _CdpSession:
    return _CdpSession()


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

    def action(browser: PlaywrightSignInBrowser) -> Dict[str, Any]:
        _mark_activity(base_dir)
        browser.send_key(key)
        return {}

    return _with_browser(base_dir, opener, action, "the sign-in window did not take the key")


def _send_click(base_dir: Path, opener: Opener, raw_x: str, raw_y: str) -> Dict[str, Any]:
    try:
        x = int(raw_x)
        y = int(raw_y)
    except ValueError:
        return {"ok": False, "error": "a click needs whole screen positions"}
    for value in (x, y):
        if value < 0 or value > MAX_COORDINATE:
            return {"ok": False, "error": "a click needs whole screen positions"}

    def action(browser: PlaywrightSignInBrowser) -> Dict[str, Any]:
        _mark_activity(base_dir)
        browser.send_click(x, y)
        return {}

    return _with_browser(base_dir, opener, action, "the sign-in window did not take the click")


def _read_state(base_dir: Path, opener: Opener) -> Dict[str, Any]:
    def action(browser: PlaywrightSignInBrowser) -> Dict[str, Any]:
        signed_in = bool(browser.signed_in())
        if not signed_in:
            (base_dir / SCREENSHOT_NAME).write_bytes(browser.screenshot_png())
        return {"signed_in": signed_in, "idle_seconds": _idle_seconds(base_dir)}

    return _with_browser(base_dir, opener, action, "the sign-in window is not available")


def _read_token(base_dir: Path, opener: Opener) -> Dict[str, Any]:
    def action(browser: PlaywrightSignInBrowser) -> Dict[str, Any]:
        path = base_dir / TOKEN_NAME
        path.unlink(missing_ok=True)
        value = browser.sign_in_token()
        if value:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
                file.write(value)
        return {}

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
    for name in (PID_NAME, SCREENSHOT_NAME, TOKEN_NAME, ACTIVITY_NAME):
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
    """Run one driver command and print one JSON answer; no key or token is ever printed."""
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
            _send_key(base, open_session, sys.stdin.buffer.read().decode("utf-8", "replace"))
            if len(args) == 1
            else {"ok": False, "error": "key takes its key on stdin"}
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
