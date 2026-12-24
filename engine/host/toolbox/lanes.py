"""F103: the browser lane report for the cloud app.

The browser always runs inside the job's own cloud sandbox, so the one lane offered is the cloud
browser (`cloud_browser`, shown as "cloud browser"). The two box lanes (the browser extension and
agent-browser) need a client machine and are always reported "not available"; no function here
ever offers or chooses one of them.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

CLOUD_LANE = "cloud_browser"
CLOUD_LANE_LABEL = "cloud browser"
BOX_LANES = (
    {"lane": "openclaw_extension", "label": "OpenClaw Chrome extension"},
    {"lane": "agent_browser", "label": "agent-browser"},
)
NOT_AVAILABLE = "not available"
_ALIASES = {CLOUD_LANE, CLOUD_LANE_LABEL, "playwright"}


class LaneError(Exception):
    """A box lane or an unknown lane was asked for in the cloud app."""


def browser_lane() -> Dict[str, str]:
    """The browser half of the connection report (F64 `connection-report`)."""
    return {"lane": CLOUD_LANE}


def cloud_probes() -> Dict[str, Any]:
    """Skill 6's probe shape for a cloud sandbox: the direct lane is the cloud browser; every
    lane that needs a box is unavailable."""
    return {
        "api_capabilities": {},
        "recorded_profiles": [],
        "selectedLane": "playwright_direct",
        "operationCapabilities": {
            "schema": "skill6-operation-capabilities/1",
            "transports": {"browser": {"routes": ["playwright_direct"]}},
        },
        "lanes": {
            "playwright": {"available": True},
            "playwright_direct": {"available": True},
            "openclaw_extension": {"available": False, "current": False},
            "openclaw_managed_browser": {"available": False, "pluginEnabled": False, "cliWorks": False,
                                         "playwrightAvailable": False, "extension": {"installed": False}},
            "agent_browser": {"available": False},
            "computer_use": {"available": False, "enabled": False},
            "cua": {"driverPresent": False},
        },
    }


def lane_report() -> Dict[str, Any]:
    """The lane report: one offered lane (the cloud browser) and the two box lanes marked
    "not available"."""
    return {
        "browser": {"lane": CLOUD_LANE, "label": CLOUD_LANE_LABEL},
        "offered": [CLOUD_LANE],
        "cloud_lane": CLOUD_LANE,
        "box_lanes": [dict(entry, available=False, state=NOT_AVAILABLE) for entry in BOX_LANES],
        "not_available": {entry["lane"]: NOT_AVAILABLE for entry in BOX_LANES},
        "probes": cloud_probes(),
    }


def offered_lanes() -> List[str]:
    return [CLOUD_LANE]


def choose_lane(requested: Optional[str] = None) -> str:
    """Return the cloud browser lane; refuse every box lane and every unknown name."""
    if requested is None or requested == CLOUD_LANE:
        return CLOUD_LANE
    if requested in _ALIASES:
        return CLOUD_LANE
    for entry in BOX_LANES:
        if requested in (entry["lane"], entry["label"]):
            raise LaneError(f"The {entry['label']} lane needs a client machine and is {NOT_AVAILABLE} "
                            f"in the cloud app; use the cloud browser lane.")
    raise LaneError(f"{requested!r} is not a lane in the cloud app; the cloud browser is the only lane.")
