"""F104 sign-in window tests: plain line, typed-key path, done close, ten idle minutes."""
from __future__ import annotations

import contextlib
import io
import json
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.signin_window import (  # noqa: E402
    CLOSED_DONE_LINE,
    CLOSED_IDLE_LINE,
    IDLE_LIMIT_SECONDS,
    PLAIN_LINE,
    InvalidWindowInput,
    SignInWindow,
    WindowClosed,
)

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
        token = "stand-in-signin-token-value-0123456789"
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


if __name__ == "__main__":
    unittest.main()
