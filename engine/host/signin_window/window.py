"""F104 sign-in window: drives Convert & Flow's own sign-in page inside the
job's sandbox Chrome and shows it to the owner.

The owner's typed keys and clicks go straight to the sandbox's browser.  This
module never stores, logs, echoes or sends them anywhere else, and it keeps no
recording.  When the browser shows the owner signed in, the resulting sign-in
token is held in memory until the app takes it once (to store it in Supabase
Vault) and the sandbox is closed; after ten idle minutes the window closes
itself.
"""
from __future__ import annotations

import time
from typing import Any, Callable, Dict, Optional, Protocol

PLAIN_LINE = "You are typing into Convert & Flow's own sign-in page. We do not keep your password."
IDLE_LIMIT_SECONDS = 600
CLOSED_DONE_LINE = "The sign-in window closed when the sign-in was done."
CLOSED_IDLE_LINE = "The sign-in window closed after ten idle minutes."
CLOSED_OWNER_LINE = "The sign-in window was closed."
MAX_KEY_LENGTH = 64
MAX_COORDINATE = 100000


class SignInWindowError(Exception):
    """Base error for the sign-in window."""


class WindowClosed(SignInWindowError):
    """The window has already closed."""


class InvalidWindowInput(SignInWindowError):
    """A key or click was not a valid window input."""


class SignInBrowser(Protocol):
    """The sandbox Chrome behind the window.  Stand-ins are used in tests."""

    def send_key(self, key: str) -> None:
        ...

    def send_click(self, x: int, y: int) -> None:
        ...

    def screenshot_png(self) -> bytes:
        ...

    def signed_in(self) -> bool:
        ...

    def sign_in_token(self) -> Optional[str]:
        ...

    def close(self) -> None:
        ...


def _check_id(value: Any, field: str) -> str:
    import re

    if not isinstance(value, str) or not re.match(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$", value):
        raise InvalidWindowInput(f"{field} is not a plain id")
    return value


class SignInWindow:
    """One owner's sign-in window for one company.

    Typed keys and clicks are forwarded to the sandbox's browser and nowhere
    else.  Only the count of keys and clicks is kept, never their values.
    """

    def __init__(
        self,
        browser: SignInBrowser,
        *,
        company_id: str,
        window_id: str,
        now: Optional[Callable[[], float]] = None,
        idle_limit_seconds: int = IDLE_LIMIT_SECONDS,
    ) -> None:
        self.company_id = _check_id(company_id, "company_id")
        self.window_id = _check_id(window_id, "window_id")
        if not callable(getattr(browser, "send_key", None)):
            raise InvalidWindowInput("a sign-in window needs a browser")
        if not isinstance(idle_limit_seconds, int) or isinstance(idle_limit_seconds, bool) or idle_limit_seconds < 1:
            raise InvalidWindowInput("idle_limit_seconds must be a positive whole number")
        self._browser = browser
        self._now = now if now is not None else time.monotonic
        self.idle_limit_seconds = idle_limit_seconds
        self._last_activity = float(self._now())
        self._closed = False
        self._closed_reason: Optional[str] = None
        self._token: Optional[str] = None
        self._keys_sent = 0
        self._clicks_sent = 0

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def closed_reason(self) -> Optional[str]:
        return self._closed_reason

    @property
    def plain_line(self) -> str:
        return PLAIN_LINE

    def _touch(self) -> None:
        self._last_activity = float(self._now())

    def _idle_expired(self) -> bool:
        return float(self._now()) - self._last_activity >= float(self.idle_limit_seconds)

    def _ensure_open(self) -> None:
        if self._closed:
            raise WindowClosed("The sign-in window is closed.")

    def send_key(self, key: str) -> None:
        """Forward one typed key straight to the sandbox's browser.

        The key value is not kept, logged or returned.
        """
        self._ensure_open()
        if not isinstance(key, str) or not key or len(key) > MAX_KEY_LENGTH or "\x00" in key:
            raise InvalidWindowInput("a typed key is one short string")
        self._touch()
        self._keys_sent += 1
        self._browser.send_key(key)

    def send_click(self, x: int, y: int) -> None:
        """Forward one click straight to the sandbox's browser."""
        self._ensure_open()
        for value in (x, y):
            if not isinstance(value, int) or isinstance(value, bool) or value < 0 or value > MAX_COORDINATE:
                raise InvalidWindowInput("a click needs whole screen positions")
        self._touch()
        self._clicks_sent += 1
        self._browser.send_click(x, y)

    def screenshot(self) -> bytes:
        """The browser's current screen picture (not stored or logged)."""
        self._ensure_open()
        return self._browser.screenshot_png()

    def _close(self, reason: str) -> None:
        if self._closed:
            return
        try:
            self._browser.close()
        finally:
            self._closed = True
            self._closed_reason = reason

    def close(self, reason: str = "owner") -> Dict[str, Any]:
        """Close the window and destroy the sandbox.  Safe to call twice."""
        if not self._closed:
            self._close(reason)
        return self.status()

    def poll(self) -> Dict[str, Any]:
        """Check the browser: done closes the window, ten idle minutes close it.

        The sign-in token is never part of this answer; the app takes it once
        through take_token() after a done answer.
        """
        if not self._closed:
            if self._browser.signed_in():
                token = self._browser.sign_in_token()
                self._close("done")
                if isinstance(token, str) and token:
                    self._token = token
            elif self._idle_expired():
                self._close("idle")
        return self.status()

    def take_token(self) -> Optional[str]:
        """The resulting sign-in token once, or None.  Never logged or stored here."""
        token = self._token
        self._token = None
        return token

    def status(self) -> Dict[str, Any]:
        """The window's state for the owner's screen.  No token and no key value."""
        if self._closed:
            state = "done" if self._closed_reason == "done" else "closed"
            message = {
                "done": CLOSED_DONE_LINE,
                "idle": CLOSED_IDLE_LINE,
                "owner": CLOSED_OWNER_LINE,
            }.get(self._closed_reason or "", CLOSED_OWNER_LINE)
            return {
                "window_id": self.window_id,
                "company_id": self.company_id,
                "state": state,
                "done": state == "done",
                "closed": True,
                "plain_line": PLAIN_LINE,
                "message": message,
                "idle_limit_seconds": self.idle_limit_seconds,
                "keys_sent": self._keys_sent,
                "clicks_sent": self._clicks_sent,
            }
        return {
            "window_id": self.window_id,
            "company_id": self.company_id,
            "state": "open",
            "done": False,
            "closed": False,
            "plain_line": PLAIN_LINE,
            "message": None,
            "idle_limit_seconds": self.idle_limit_seconds,
            "keys_sent": self._keys_sent,
            "clicks_sent": self._clicks_sent,
        }
