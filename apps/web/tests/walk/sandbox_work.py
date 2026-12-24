"""What a finished build leaves behind: Vercel's sandbox is outside the walk, so this puts one built page and one
sign-up into the engine's real store for one company, through the pinned engine's own Store and the worker's login.

    python sandbox_work.py <company id> <run id>        settings: UFA_WORKER_DB_URL, UFA_PACK_ROOT
"""
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[4]))

from engine.fetch_pack import skill_folder  # noqa: E402
from engine.api.command import make_dispatcher  # noqa: E402

company, run = sys.argv[1:]
store = make_dispatcher(company_id=company).store
examples = json.loads((skill_folder(os.environ["UFA_PACK_ROOT"], 86) / "ufa/core/contracts/examples.json").read_text())
at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
scope = {"client_id": company, "workspace_id": "workspace-1", "location_id": "location-1", "run_id": run}
store.put("page_revision", {**examples["contracts"]["stored_record"], **scope, "kind": "page_revision",
                            "record_id": f"{run}:solo:A", "body": examples["shapes"]["page_revision"]})
store.put("assignment_outcome", {**examples["contracts"]["assignment_outcome"], **scope, "record_id": f"line-{run}",
                                 "outcome_key": f"submission-{run}", "assigned_at": at, "event_at": at, "arrived_at": at})
