"""The one way the engine reads a web page for the agent (F100-A7).

The agent reaches no address of its own choosing. A page is read only when its https address stands in
the owner's own words or on the company's own page domain, only from the public internet, and only from the
network address that was checked.
"""
from __future__ import annotations

import http.client
import ipaddress
import re
import socket
import ssl
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple
from urllib.parse import urljoin, urlsplit

TIME_LIMIT = 10  # seconds for one page, its name lookup and its redirects together
MAX_REDIRECTS = 3
OWN_PAGE_BYTES = 10_000_000  # the company's own page is compared with its whole stored code
FORM_HOST, FORM_PATH = "api.leadconnectorhq.com", re.compile(r"/widget/form/[A-Za-z0-9_-]+")  # Convert & Flow's public form pages
PAGE_TYPES = ("text/html", "application/xhtml+xml")
WRITTEN = re.compile(r'https://[^\s<>"]+', re.I)
NOT_TYPED = "I only read a web page whose address you typed yourself. Send me its full address, starting with https://."
NOT_PLAIN = "I only read a plain https web address, with no sign-in name and no port number in it."
NOT_OWN = "That address is not on this company's own page domain, so I did not read it."
NOT_PUBLIC = "That address is not on the public internet, so I did not read it."
OTHER_SITE = "That page sends its visitors to another site, so I did not read it. Send me the address of the page itself."


class BotCheck(Exception):
    """Cloudflare answered with its own "are you a person" page, and says so itself. Nobody goes round it, so the page stays unread."""


def request_of(address: str) -> Optional[Tuple[str, str]]:
    """The host and the path this address asks for, or None for anything but plain https."""
    try:
        parts = urlsplit(address)
        if parts.scheme != "https" or not parts.hostname or parts.netloc.lower() != parts.hostname:
            return None
    except ValueError:
        return None
    return parts.hostname, (parts.path or "/") + (f"?{parts.query}" if parts.query else "")


def written_in(texts: Iterable[str]) -> set:
    """What the https addresses in these words ask for, each also without the punctuation that ends a sentence."""
    found = [address for text in texts for address in WRITTEN.findall(text)]
    return {request_of(form) for address in found for form in (address, address.rstrip(".,;:!?)]}*_'`’”"))} - {None}


def is_public(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    if ip.version == 6 and (ip not in ipaddress.ip_network("2000::/3") or ip.sixtofour):
        return False  # outside 2000::/3 lie the mapped and translated forms; older Python releases call the 6to4 form public
    return ip.is_global and not ip.is_multicast


def public_addresses(host: str) -> List[str]:
    from ufa.core.contracts.interfaces import Refusal  # type: ignore

    found = list(dict.fromkeys(entry[4][0] for entry in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)))
    if not found or not all(is_public(address) for address in found):
        raise Refusal(NOT_PUBLIC)
    return found


class CheckedConnection(http.client.HTTPSConnection):
    """HTTPS to the network addresses that were checked; the name is not looked up again, only proven by its certificate."""

    def __init__(self, host: str, addresses: List[str], timeout: float) -> None:
        super().__init__(host, timeout=timeout)
        self.addresses = addresses

    def connect(self) -> None:
        for address in self.addresses:
            try:
                plain = socket.create_connection((address, 443), self.timeout)
                break
            except OSError as why:
                failed = why
        else:
            raise failed
        self.sock = ssl.create_default_context().wrap_socket(plain, server_hostname=self.host)


def read(host: str, path: str, seconds: float, most: int) -> Any:
    from ufa.campaign.intake import website  # type: ignore
    from ufa.core.contracts.interfaces import Refusal  # type: ignore

    site, any_type = host.removeprefix("www."), path == "/robots.txt"
    for _ in range(MAX_REDIRECTS + 1):
        connection = CheckedConnection(host, public_addresses(host), seconds)
        try:
            connection.request("GET", path, headers={
                "User-Agent": f"{website.AGENT}/1.0 (plain HTTPS request; no browser)", "Accept": "text/html"})
            answer = connection.getresponse()
            kind, to = answer.headers.get_content_type(), answer.headers.get("Location")
            if answer.status in (301, 302, 303, 307, 308) and to:
                following = request_of(urljoin(f"https://{host}{path}", to))
                if following is None or following[0].removeprefix("www.") != site:
                    raise Refusal(OTHER_SITE)
                host, path = following
                continue
            if answer.headers.get("cf-mitigated") == "challenge":
                raise BotCheck(answer.status)
            if answer.status != 200 or not (any_type or kind in PAGE_TYPES):
                return website.Answer(answer.status, kind, "")
            body = answer.read(most)
            return website.Answer(200, kind, body.decode(answer.headers.get_content_charset() or "utf-8", "replace"))
        finally:
            connection.close()
    raise website.FetchFailed("the page sends its visitors on too many times")


def read_in_time(asked: Tuple[str, str], seconds: float, most: int) -> Any:
    from ufa.campaign.intake.website import FetchFailed  # type: ignore

    done: List[Any] = []

    def work() -> None:
        try:
            done.append(read(*asked, seconds, most))
        except Exception as why:
            done.append(why)

    # shortcut: a page still dripping at the limit keeps this thread until its site stops; close its socket if that ever costs memory
    reading = threading.Thread(target=work, daemon=True)
    reading.start()
    reading.join(TIME_LIMIT)
    if not done:
        raise FetchFailed("the page took too long")
    if isinstance(done[0], (OSError, http.client.HTTPException, ValueError, LookupError)):
        raise FetchFailed(str(done[0])) from None
    if isinstance(done[0], Exception):
        raise done[0]
    return done[0]


def page_reader(owner_words: Callable[[str], Iterable[str]]) -> Callable[..., Any]:
    """The engine's `page_fetch`. `owner_words(host)` gives the owner's own messages that name this host."""

    def fetch(url: str, *given: Any) -> Any:
        from ufa.campaign.intake import website  # type: ignore
        from ufa.core.contracts.interfaces import Refusal  # type: ignore

        asked = request_of(url)
        if asked is None:
            raise Refusal(NOT_PLAIN)
        typed = written_in(owner_words(asked[0]))
        # The engine asks a site's robots file before its page.
        if asked not in typed and asked not in {(host, "/robots.txt") for host, _ in typed}:
            raise Refusal(NOT_TYPED)
        try:
            return read_in_time(asked, website.REQUEST_TIMEOUT, website.MAX_BYTES)
        except BotCheck as why:
            return website.Answer(why.args[0], "text/html", "")

    return fetch


def own_page_reader(own_domains: Callable[[], Iterable[str]]) -> Callable[[str], Dict[str, Any]]:
    """The engine's `page_read`: a published page read back live. The agent writes a page's address itself, so only
    `own_domains()`, the page domain Convert & Flow named for this company, is asked, with or without www. The one other
    address is a form's own public page at Convert & Flow: a page is installed only when its form is there."""

    def read_back(url: str) -> Dict[str, Any]:
        from ufa.core.contracts.interfaces import Refusal  # type: ignore

        asked = request_of(url)
        if asked is None:
            raise Refusal(NOT_PLAIN)
        form = asked[0] == FORM_HOST and FORM_PATH.fullmatch(asked[1])
        if not form and asked[0].removeprefix("www.") not in {domain.removeprefix("www.") for domain in own_domains()}:
            raise Refusal(NOT_OWN)
        started = time.monotonic()
        try:
            answer = read_in_time(asked, TIME_LIMIT, OWN_PAGE_BYTES)
        except BotCheck as why:  # told apart from a missing page: only the owner can say what stands behind it
            return {"ok": False, "status": why.args[0], "seconds": time.monotonic() - started, "body": "",
                    "error": f"HTTP {why.args[0]}", "address": url, "bot_check": True}
        ok = 200 <= answer.status < 300
        return {"ok": ok, "status": answer.status, "seconds": time.monotonic() - started, "body": answer.text,
                "error": None if ok else f"HTTP {answer.status}", "address": url}

    return read_back
