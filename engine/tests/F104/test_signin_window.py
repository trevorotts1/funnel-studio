"""F104 sign-in window tests: plain line, typed-key path, done close, ten idle minutes."""
from __future__ import annotations

import contextlib
import io
import json
import os
import signal
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.signin_window import (  # noqa: E402
    CLOSED_DONE_LINE,
    CLOSED_IDLE_LINE,
    IDLE_LIMIT_SECONDS,
    PLAIN_LINE,
    InvalidWindowInput,
    PlaywrightSignInBrowser,
    SignInWindow,
    WindowClosed,
)
from engine.host.signin_window import browser as signin_browser  # noqa: E402

COMPANY_A = "11111111-1111-4111-8111-111111111111"
COMPANY_B = "22222222-2222-4222-8222-222222222222"


class Clock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class RecordingBrowser:
    """A stand-in for the sandbox Chrome.  It receives keys; it stores nothing else."""

    def __init__(self, *, signed_in: bool = False, token: str | None = None) -> None:
        self.received_keys: list[str] = []
        self.received_clicks: list[tuple[int, int]] = []
        self.closed = False
        self.close_calls = 0
        self._signed_in = signed_in
        self._token = token
        self.screen = b"\x89PNG-stand-in-screen"

    def send_key(self, key: str) -> None:
        self.received_keys.append(key)

    def send_click(self, x: int, y: int) -> None:
        self.received_clicks.append((x, y))

    def screenshot_png(self) -> bytes:
        return self.screen

    def signed_in(self) -> bool:
        return self._signed_in

    def sign_in_token(self) -> str | None:
        return self._token

    def close(self) -> None:
        self.closed = True
        self.close_calls += 1


def make_window(browser: RecordingBrowser, clock: Clock | None = None, **overrides):
    return SignInWindow(
        browser,
        company_id=overrides.get("company_id", COMPANY_A),
        window_id=overrides.get("window_id", "win_1"),
        now=clock or Clock(),
        idle_limit_seconds=overrides.get("idle_limit_seconds", IDLE_LIMIT_SECONDS),
    )


class SignInWindowTests(unittest.TestCase):
    def test_A7_plain_line_and_ten_idle_minutes(self) -> None:
        self.assertEqual(
            PLAIN_LINE,
            "You are typing into Convert & Flow's own sign-in page. We do not keep your password.",
        )
        self.assertEqual(IDLE_LIMIT_SECONDS, 600)

        clock = Clock()
        browser = RecordingBrowser()
        window = make_window(browser, clock)
        status = window.status()
        self.assertEqual(status["plain_line"], PLAIN_LINE)
        self.assertEqual(status["idle_limit_seconds"], 600)
        self.assertTrue(status["state"] == "open")
        self.assertFalse(status["closed"])

        # Ten idle minutes close the window and destroy the browser.
        clock.advance(599.9)
        self.assertEqual(window.poll()["state"], "open")
        self.assertFalse(browser.closed)
        clock.advance(0.1)
        closed = window.poll()
        self.assertTrue(closed["closed"])
        self.assertEqual(closed["state"], "closed")
        self.assertEqual(closed["message"], CLOSED_IDLE_LINE)
        self.assertTrue(browser.closed)
        self.assertEqual(browser.close_calls, 1)
        self.assertIsNone(window.take_token())

        # Closing twice does nothing more.
        window.close()
        self.assertEqual(browser.close_calls, 1)

    def test_A7_activity_resets_the_idle_clock(self) -> None:
        clock = Clock()
        browser = RecordingBrowser()
        window = make_window(browser, clock)

        clock.advance(500)
        window.send_key("a")
        clock.advance(599)
        self.assertEqual(window.poll()["state"], "open")
        clock.advance(1)
        self.assertTrue(window.poll()["closed"])
        self.assertEqual(window.closed_reason, "idle")

    def test_A7_done_closes_the_window_and_keeps_the_token_once(self) -> None:
        clock = Clock()
        token = "stand-in-signin-" + "token-value-0123456789"
        browser = RecordingBrowser(signed_in=False, token=token)
        window = make_window(browser, clock)

        # Not signed in yet: open.
        self.assertEqual(window.poll()["state"], "open")
        browser._signed_in = True
        status = window.poll()
        self.assertTrue(status["closed"])
        self.assertEqual(status["state"], "done")
        self.assertTrue(status["done"])
        self.assertEqual(status["message"], CLOSED_DONE_LINE)
        self.assertTrue(browser.closed)
        self.assertEqual(json.dumps(status).find(token), -1)
        self.assertEqual(status["plain_line"], PLAIN_LINE)

        # The token is taken once, after the window closed, and never shown in status.
        self.assertEqual(window.take_token(), token)
        self.assertIsNone(window.take_token())
        with self.assertRaises(WindowClosed):
            window.send_key("a")

    def test_A3_typed_keys_only_go_to_the_sandbox_browser(self) -> None:
        planted = "planted-password-hunter2-0123456789"
        clock = Clock()
        browser = RecordingBrowser()
        window = make_window(browser, clock)

        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            for ch in planted:
                window.send_key(ch)
            window.send_key("Enter")
            window.send_click(120, 240)
            status = window.poll()
            screenshot = window.screenshot()

        # The path ends at the browser and nowhere else.
        self.assertEqual("".join(browser.received_keys), planted + "Enter")
        self.assertEqual(browser.received_clicks, [(120, 240)])
        self.assertEqual(screenshot, browser.screen)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(json.dumps(status).find(planted), -1)
        self.assertEqual(repr(window).find(planted), -1)
        self.assertEqual(str(window.__dict__.get("_token")).find(planted), -1)
        self.assertEqual(status["keys_sent"], len(planted) + 1)
        self.assertNotIn(planted, json.dumps(status))

        # The source reads: the key goes only to browser.send_key(key).
        source = (REPO_ROOT / "engine" / "host" / "signin_window" / "window.py").read_text(encoding="utf-8")
        self.assertEqual(source.count("self._browser.send_key(key)"), 1)
        self.assertEqual(source.count("send_key("), 3, "protocol, method and the one browser call")
        import re

        for forbidden in ("import logging", "print(", "json.dump", "write("):
            self.assertNotIn(forbidden, source)
        self.assertIsNone(re.search(r"(?<![A-Za-z0-9_])open\(", source), "the window opens no file")
        self.assertIsNone(re.search(r"(?<![A-Za-z0-9_])log(ging)?\.", source), "the window uses no logger")

    def test_A3_clicks_and_keys_reject_malformed_input(self) -> None:
        browser = RecordingBrowser()
        window = make_window(browser)
        for bad in ("", "x" * 65, "a\x00b"):
            with self.assertRaises(InvalidWindowInput):
                window.send_key(bad)
        for bad_click in ((-1, 0), (0, -1), (1.5, 2), (True, 2), (200000, 0)):
            with self.assertRaises(InvalidWindowInput):
                window.send_click(*bad_click)  # type: ignore[arg-type]
        self.assertEqual(browser.received_keys, [])
        self.assertEqual(browser.received_clicks, [])

    def test_A7_close_from_owner_and_bad_id(self) -> None:
        browser = RecordingBrowser()
        window = make_window(browser)
        closed = window.close("owner")
        self.assertTrue(closed["closed"])
        self.assertEqual(closed["state"], "closed")
        self.assertTrue(browser.closed)
        with self.assertRaises(InvalidWindowInput):
            make_window(browser, window_id="not a valid id")
        with self.assertRaises(InvalidWindowInput):
            make_window(browser, idle_limit_seconds=0)  # type: ignore[arg-type]


class FakeKeyboard:
    def __init__(self) -> None:
        self.typed: list[str] = []
        self.pressed: list[str] = []

    def type(self, text: str) -> None:
        self.typed.append(text)

    def press(self, key: str) -> None:
        self.pressed.append(key)


class FakeMouse:
    def __init__(self) -> None:
        self.clicks: list[tuple[int, int]] = []

    def click(self, x: int, y: int) -> None:
        self.clicks.append((x, y))


class FakePlaywrightPage:
    """A stand-in Playwright page with the few calls the driver makes."""

    def __init__(
        self,
        *,
        url: str,
        token: Any = None,
        screen: bytes = b"\x89PNG-production-browser-screen",
    ) -> None:
        self.url = url
        self.token = token
        self.screen = screen
        self.keyboard = FakeKeyboard()
        self.mouse = FakeMouse()
        self.navigated: list[str] = []
        self.screenshot_calls = 0

    def evaluate(self, _script: str) -> Any:
        return self.token

    def screenshot(self, *, type: str = "png") -> bytes:
        self.screenshot_calls += 1
        return self.screen

    def goto(self, url: str, **_kwargs: Any) -> None:
        self.navigated.append(url)


class FakeCdpOpener:
    def __init__(self, browser: PlaywrightSignInBrowser) -> None:
        self.browser = browser
        self.urls: list[str] = []

    def __call__(self, url: str) -> Any:
        self.urls.append(url)
        return contextlib.nullcontext(self.browser)


def typed(key: str) -> Any:
    """One key on the driver's stdin, the way the sandbox command gets it."""
    return mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(key.encode("utf-8"))))


class ProductionBrowserTests(unittest.TestCase):
    def test_browser_production_forwards_keys_clicks_and_reads_done(self) -> None:
        for name in ("send_key", "send_click", "screenshot_png", "signed_in", "sign_in_token", "close"):
            self.assertTrue(callable(getattr(PlaywrightSignInBrowser, name, None)), f"production SignInBrowser has {name}")
        initial = "https://caf-signin.example.test/sign-in"
        page = FakePlaywrightPage(url=initial + "#step", token=None)
        closed: list[str] = []
        browser = PlaywrightSignInBrowser(page, closer=lambda: closed.append("closed"))

        browser.send_key("a")
        browser.send_key("B")
        browser.send_key("Enter")
        self.assertEqual(page.keyboard.typed, ["a", "B"])
        self.assertEqual(page.keyboard.pressed, ["Enter"])
        browser.send_click(120, 240)
        self.assertEqual(page.mouse.clicks, [(120, 240)])
        self.assertEqual(browser.screenshot_png(), page.screen)
        for bad in ("", "x" * 65, "a\x00b"):
            with self.assertRaises(ValueError):
                browser.send_key(bad)

        # Same page with the sign-in form: not done yet.
        self.assertFalse(browser.signed_in())
        self.assertIsNone(browser.sign_in_token())

        # A stored refresh token means the owner is signed in and the token is ready.
        planted = "planted-browser-token-0123456789"
        page.token = planted
        self.assertTrue(browser.signed_in())
        self.assertEqual(browser.sign_in_token(), planted)
        page.token = "bad\ntoken"
        self.assertIsNone(browser.sign_in_token())

        # The emailed-code page is another address with no password field: still not signed in.
        page.token = None
        page.url = "https://caf-signin.example.test/verify-code"
        self.assertFalse(browser.signed_in())

        browser.navigate(initial)
        self.assertEqual(page.navigated, [initial])
        browser.close()
        browser.close()
        self.assertEqual(closed, ["closed"])

    def test_browser_driver_commands_keep_the_key_off_output_and_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            initial = "https://caf-signin.example.test/sign-in"
            (base / "window.json").write_text(json.dumps({"url": initial}), encoding="utf-8")
            page = FakePlaywrightPage(url=initial, token=None)
            browser = PlaywrightSignInBrowser(page)
            opener = FakeCdpOpener(browser)
            planted = "planted password-hunter2-\u00e9 "

            outputs: list[str] = []
            for ch in planted:
                out = io.StringIO()
                with contextlib.redirect_stdout(out), typed(ch):
                    self.assertEqual(signin_browser.main(["key"], opener=opener, base_dir=base), 0)
                outputs.append(out.getvalue())
            self.assertEqual("".join(page.keyboard.typed), planted)
            self.assertEqual("".join(outputs), '{"ok":true}\n' * len(planted))
            self.assertNotIn(planted, "".join(outputs))
            out = io.StringIO()
            with contextlib.redirect_stdout(out), typed("Enter"):
                self.assertEqual(signin_browser.main(["key"], opener=opener, base_dir=base), 0)
            self.assertEqual(page.keyboard.pressed, ["Enter"])
            self.assertNotIn("Enter", out.getvalue())
            self.assertEqual(opener.urls, [initial] * (len(planted) + 1))

            for bad in ("", "x" * 65, "a\x00b"):
                out = io.StringIO()
                with contextlib.redirect_stdout(out), typed(bad):
                    self.assertEqual(signin_browser.main(["key"], opener=opener, base_dir=base), 1)
                self.assertEqual(json.loads(out.getvalue()), {"ok": False, "error": "a typed key is one short string"})

            # A key given as an argument would sit in Vercel's command record: refused.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(signin_browser.main(["key", "a"], opener=opener, base_dir=base), 1)
            self.assertEqual(json.loads(out.getvalue()), {"ok": False, "error": "key takes its key on stdin"})
            self.assertEqual("".join(page.keyboard.typed), planted)
            for path in base.iterdir():
                self.assertIn(path.name, ("window.json", "activity"))
            self.assertEqual((base / "activity").read_bytes(), b"", "the activity file holds a time, never a key")

    def test_browser_driver_counts_idle_time_from_the_last_key_or_click(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            initial = "https://caf-signin.example.test/sign-in"
            (base / "window.json").write_text(json.dumps({"url": initial}), encoding="utf-8")
            opener = FakeCdpOpener(PlaywrightSignInBrowser(FakePlaywrightPage(url=initial)))

            def run(argv: list[str]) -> dict[str, Any]:
                out = io.StringIO()
                with contextlib.redirect_stdout(out), typed("a"):
                    self.assertEqual(signin_browser.main(argv, opener=opener, base_dir=base), 0)
                return json.loads(out.getvalue())

            for argv in (["key"], ["click", "1", "2"]):
                (base / "activity").touch()
                long_ago = time.time() - 700
                os.utime(base / "activity", (long_ago, long_ago))
                self.assertGreaterEqual(run(["state"])["idle_seconds"], 700)
                self.assertGreaterEqual(run(["state"])["idle_seconds"], 700, "looking is not activity")
                run(argv)
                self.assertLess(run(["state"])["idle_seconds"], 60)

    def test_browser_driver_launch_starts_the_idle_clock(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            initial = "https://caf-signin.example.test/sign-in"
            page = FakePlaywrightPage(url=initial)
            fake = mock.MagicMock()
            with (
                mock.patch.dict(sys.modules, {"playwright": fake, "playwright.sync_api": fake.sync_api}),
                mock.patch.object(signin_browser.subprocess, "Popen", return_value=mock.Mock(pid=4242)),
                mock.patch.object(signin_browser.urllib.request, "urlopen"),
                mock.patch.object(signin_browser, "_CdpSession", lambda: contextlib.nullcontext(PlaywrightSignInBrowser(page))),
            ):
                self.assertEqual(signin_browser.launch_chromium(initial, base_dir=base), {"ok": True})
            self.assertEqual(page.navigated, [initial])
            self.assertTrue((base / "activity").exists())

    def test_browser_driver_state_token_click_close_and_launch_checks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            initial = "https://caf-signin.example.test/sign-in"
            (base / "window.json").write_text(json.dumps({"url": initial}), encoding="utf-8")
            page = FakePlaywrightPage(url=initial, token=None)
            browser = PlaywrightSignInBrowser(page)
            opener = FakeCdpOpener(browser)

            def run(argv: list[str], **kwargs: Any) -> tuple[int, dict[str, Any]]:
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    code = signin_browser.main(argv, opener=opener, base_dir=base, **kwargs)
                return code, json.loads(out.getvalue())

            (base / "activity").touch()  # launch leaves it
            code, payload = run(["state"])
            self.assertLess(payload.pop("idle_seconds"), 60)
            self.assertEqual((code, payload), (0, {"ok": True, "signed_in": False}))
            self.assertEqual((base / "screen.png").read_bytes(), page.screen)

            planted = "planted-window-sign-in-token-0007"
            page.token = planted
            (base / "screen.png").unlink()
            code, payload = run(["state"])
            payload.pop("idle_seconds")
            self.assertEqual((code, payload), (0, {"ok": True, "signed_in": True}))
            self.assertFalse((base / "screen.png").exists(), "no screen picture is kept once signed in")

            code, payload = run(["click", "120", "240"])
            self.assertEqual((code, payload), (0, {"ok": True}))
            self.assertEqual(page.mouse.clicks, [(120, 240)])
            code, payload = run(["click", "-1", "2"])
            self.assertEqual(code, 1)
            self.assertFalse(payload["ok"])

            code, payload = run(["token"])
            self.assertEqual((code, payload), (0, {"ok": True}), "the token is never printed")
            self.assertEqual((base / "token").read_text(encoding="utf-8"), planted)
            self.assertEqual((base / "token").stat().st_mode & 0o777, 0o600)
            page.token = None
            code, payload = run(["token"])
            self.assertEqual((code, payload), (0, {"ok": True}))
            self.assertFalse((base / "token").exists(), "no old token is left to read")
            page.token = planted
            run(["token"])

            (base / "screen.png").write_bytes(b"x")
            (base / "chrome.pid").write_text("4242", encoding="utf-8")
            killed: list[tuple[int, int]] = []
            code, payload = run(["close"], terminate=lambda pid, sig: killed.append((pid, sig)))
            self.assertEqual((code, payload), (0, {"ok": True}))
            self.assertEqual(killed, [(4242, signal.SIGTERM)])
            self.assertFalse((base / "chrome.pid").exists())
            self.assertFalse((base / "screen.png").exists())
            self.assertFalse((base / "token").exists())
            self.assertFalse((base / "activity").exists())

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = signin_browser.main(["launch", "http://not-https.example/sign-in"], base_dir=base)
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(out.getvalue()), {"ok": False, "error": "the sign-in url must be an https address"})
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = signin_browser.main(["unknown"], base_dir=base)
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(out.getvalue()), {"ok": False, "error": "an unknown command"})

        with tempfile.TemporaryDirectory() as tmp:
            empty = Path(tmp)
            out = io.StringIO()
            with contextlib.redirect_stdout(out), typed("a"):
                self.assertEqual(signin_browser.main(["key"], base_dir=empty), 1)
            self.assertEqual(json.loads(out.getvalue()), {"ok": False, "error": "no sign-in window is open"})

    def test_browser_driver_has_no_logger_and_writes_no_key_file(self) -> None:
        source = (REPO_ROOT / "engine" / "host" / "signin_window" / "browser.py").read_text(encoding="utf-8")
        for forbidden in ("import logging", "logging.", "logger"):
            self.assertNotIn(forbidden, source)
        self.assertEqual(source.count("self._page.keyboard.type(key)"), 1)
        self.assertEqual(source.count("self._page.keyboard.press(key)"), 1)


if __name__ == "__main__":
    unittest.main()
