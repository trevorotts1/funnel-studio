"""Which models have a record of making a whole page here, and what the owner is told before one starts.

A page is written AND looked at by the one chosen model. This is a record of what was measured, not a list of what is allowed:
a model without a record is used, and the owner is told that it is unproven. Skill 71's scripts/page_model.py says the same on a
box: change both together, and only after a measurement.
"""
from __future__ import annotations

import re
from typing import Optional, Tuple

PROVEN = "deepseek-flash"  # December 24, 2026: written, checked and passed by the look
_FAMILY = re.compile(r"^deepseek-v[\d.]+-(flash|pro)$")  # a provider version tag: deepseek-v4.1-flash -> deepseek-flash
CANNOT = {  # measured the same day
    "deepseek-chat": "in 12 tries its words never passed the page checks",
    "deepseek-pro": "it writes the words, but it cannot see pictures, and every page is looked at before you get it",
}


def _family(name: str) -> str:
    """The measured family of a model id: drop a :tag suffix and a v<digits>. version, keep flash or pro."""
    base = name.split(":", 1)[0]
    match = _FAMILY.match(base)
    return "deepseek-" + match.group(1) if match else base


def words_for(model: Optional[str]) -> Tuple[bool, Optional[str]]:
    """(may start, the plain words for the owner). No words for the proven model, or when no model is known here."""
    if not model:
        return True, None
    name = _family(model.strip().split("/")[-1].lower())  # a router writes the provider before it
    if name == PROVEN:
        return True, None
    if name in CANNOT:
        return False, (f"The connected AI model, {name}, cannot make a page: {CANNOT[name]}. Add {PROVEN} in Connections and choose it, "
                       "then ask again. With a DeepSeek key only the model name changes.")
    return True, (f"The connected AI model, {model.strip()}, is not proven for pages yet: it may work, or the page may be stopped at the checks "
                  f"after an hour or more. {PROVEN} is proven.")
