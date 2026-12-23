"""F103: the toolbox the cloud app uses to run Skills 6, 44 and 71 from the packed copy.

- `SkillPack` checks every pack file, skill version and entry point before a run; a changed,
  missing or unexpected file stops the run and names the file.
- `ToolboxHost` tells the engine's adapters where each skill is inside the pack.
- `lane_report` offers only the cloud browser; the two box lanes are always "not available".
- `signin_state` reports the Convert & Flow sign-in state without a value, and gives Skill 6's
  own plain instruction for a missing or dead sign-in without opening a browser.
- `publish`, `second_version` and `start_split` hand commands to the engine's own modules
  unchanged, so the publish gate and the approval gate are reached exactly as they are today.
- `install_page` refuses the method picker's outside-embed answer, checks the code block plan
  (shared style first, blocks in section order, no id twice, 256 KB a block) and calls the
  engine's Skill 6 adapter, which installs the blocks; otherwise the job stops with a plain
  reason. No embed of an outside page is written and no hosting service is called.
"""
from __future__ import annotations

import copy
import hashlib
import os
from pathlib import Path
from typing import Any, Callable, Dict, Mapping, Optional

from .lanes import cloud_probes, lane_report
from .pack import DEFAULT_PACK_ROOT, PackError, SkillPack, ToolboxHost
from .pages import (PageError, classify_with_pack, clip_plain, normalise_decision, plan_with_pack,
                    plain_embed_reason, validate_block_plan, validate_installed_blocks)
from .signin import signin_report, skill6_plain_instruction


class ToolboxError(Exception):
    """The toolbox was called in a way it cannot carry out."""


class Toolbox:
    """One toolbox for one unpacked pack and one job workspace."""

    def __init__(self, pack_root: Any = None, workspace: Any = None, *, engine: Any = None, splitter: Any = None,
                 method_picker: Optional[Callable[[str, Optional[Mapping[str, Any]]], Any]] = None,
                 blocks_planner: Optional[Callable[[str, str, int], Any]] = None,
                 settings: Optional[Mapping[str, str]] = None, environ: Optional[Mapping[str, str]] = None):
        root = pack_root if pack_root is not None else (os.environ.get("UFA_PACK_ROOT") or DEFAULT_PACK_ROOT)
        if workspace is None:
            raise ToolboxError("the toolbox needs a workspace folder for run folders and files")
        self.pack = SkillPack(root)
        self.workspace = Path(workspace)
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.host = ToolboxHost(self.pack, self.workspace, settings=settings, environ=environ)
        self.engine, self.splitter = engine, splitter
        self._method_picker, self._blocks_planner = method_picker, blocks_planner
        self._installed: Dict[Any, Dict[str, Any]] = {}

    # ---- pack, skills and lanes -------------------------------------------------------------------
    def prepare(self) -> Dict[str, Any]:
        """Check the pack, every skill version and every entry point before a run."""
        return self.pack.verify(refresh=True)

    def skills_report(self) -> Dict[str, Any]:
        return self.prepare()

    def skill_folder(self, skill: int) -> str:
        self.prepare()
        return self.pack.skill_folder(int(skill))

    def lane_report(self) -> Dict[str, Any]:
        return lane_report()

    def probes(self) -> Dict[str, Any]:
        return cloud_probes()

    # ---- the Convert & Flow sign-in state ---------------------------------------------------------
    def signin_state(self, snapshot: Any, *, auth_env: Optional[Mapping[str, str]] = None,
                     seed_runner: Any = None) -> Dict[str, Any]:
        """The sign-in state without any value; a missing or dead sign-in carries Skill 6's own
        plain instruction, asked in unattended mode so no browser is opened."""
        self.prepare()
        report = signin_report(snapshot)
        if report["state"] == "linked":
            report["instruction"] = None
            return report
        report["instruction"] = skill6_plain_instruction(
            self.pack, out_path=self.workspace / "auth-runtime" / "seed.json",
            auth_env=auth_env, seed_runner=seed_runner)
        return report

    # ---- page method picker and code block installation -------------------------------------------
    def _decide_method(self, code: str, page_spec: Optional[Mapping[str, Any]]) -> Dict[str, Any]:
        if self._method_picker is not None:
            return normalise_decision(self._method_picker(code, page_spec))
        return classify_with_pack(self.pack, code, page_spec)

    def _plan_blocks(self, code: str, page_key: str, existing_blocks: int) -> Any:
        if self._blocks_planner is not None:
            return self._blocks_planner(code, page_key, existing_blocks)
        return plan_with_pack(self.pack, code, page_key, existing_blocks)

    @staticmethod
    def _stopped(method: Optional[str], embed_refused: bool, message: str, *, engine_result: Any = None,
                 engine_called: bool = False) -> Dict[str, Any]:
        return {"state": "refused", "embed_refused": embed_refused, "method": method,
                "message": clip_plain(message), "blocks": [], "engine_result": engine_result,
                "engine_called": engine_called}

    def install_page(self, command: Any, code: Any, *, page_spec: Optional[Mapping[str, Any]] = None,
                     existing_blocks: int = 0) -> Dict[str, Any]:
        """Install one stored page revision's code as code blocks in Convert & Flow."""
        self.prepare()
        if not isinstance(command, dict) or command.get("action") != "page.install":
            action = command.get("action") if isinstance(command, dict) else type(command).__name__
            return self._stopped(None, False, f"The toolbox installs pages only through page.install; {action!r} is not sent.")
        inputs = command.get("inputs") if isinstance(command.get("inputs"), dict) else {}
        page_key = inputs.get("page_key")
        if not isinstance(page_key, str) or not page_key.strip():
            raise ToolboxError("page.install carries no page_key")
        if not isinstance(code, str) or not code.strip():
            return self._stopped(None, False, "The page code is empty, so nothing was installed.")
        if not isinstance(existing_blocks, int) or isinstance(existing_blocks, bool) or existing_blocks < 0:
            raise ToolboxError("existing_blocks must be a whole number")
        code_hash = hashlib.sha256(code.encode("utf-8")).hexdigest()
        cache_key = (command.get("client_id"), command.get("run_id"), page_key, inputs.get("version"),
                     inputs.get("revision"), inputs.get("page_id"), inputs.get("funnel_id"), code_hash,
                     existing_blocks)
        cached = self._installed.get(cache_key)
        if cached is not None:
            again = dict(cached)
            again["blocks"] = list(cached["blocks"])
            again["engine_called"] = False
            again["message"] = "Already installed on an earlier run; the second run added no code block again."
            return again

        try:
            decision = self._decide_method(code, page_spec)
        except PackError:
            raise
        except PageError as exc:
            return self._stopped(None, False, "The method picker could not decide the page: " + str(exc))
        method = decision["method"]
        embed_refused = method != "direct"
        refusal_line = plain_embed_reason(method, decision["signals"], page_key) if embed_refused else None

        try:
            plan = self._plan_blocks(code, page_key, existing_blocks)
            validate_block_plan(plan, code)
        except PackError:
            raise
        except Exception as exc:  # noqa: BLE001 - a page that cannot be split stops with a plain reason
            why = clip_plain(str(exc) or type(exc).__name__, 220)
            prefix = (refusal_line + " ") if refusal_line else ""
            return self._stopped(method, embed_refused, prefix + "The page was not installed: " + why)

        if self.engine is None:
            raise ToolboxError("install_page needs the engine's Skill 6 adapter attached")
        result = self.engine.handle(copy.deepcopy(command))
        if not isinstance(result, dict):
            raise ToolboxError("the engine's Skill 6 adapter returned no Result")
        state = result.get("state") or "failed"
        message = str(result.get("message") or "")
        if state == "done":
            details = result.get("details") if isinstance(result.get("details"), dict) else {}
            blocks = details.get("blocks")
            try:
                validate_installed_blocks(blocks)
            except PageError as exc:
                return {"state": "failed", "embed_refused": embed_refused, "method": method,
                        "message": clip_plain("The page's code blocks were not installed in section order: " + str(exc)),
                        "blocks": [], "engine_result": result, "engine_called": True}
            prefix = (refusal_line + " ") if refusal_line else ""
            outcome = {
                "state": "done",
                "embed_refused": embed_refused,
                "method": method,
                "message": clip_plain(prefix + f"Installed {len(blocks)} code block(s) in Convert & Flow "
                                       "in section order as a draft."),
                "blocks": copy.deepcopy(blocks),
                "engine_result": result,
                "engine_called": True,
            }
            self._installed[cache_key] = dict(outcome)
            return outcome
        why = message or f"the page install stopped ({state})"
        prefix = (refusal_line + " ") if refusal_line else ""
        return self._stopped(method, embed_refused, prefix + why, engine_result=result, engine_called=True)

    # ---- Skill 6's second version, a split, and publishing through the gates that hold them ------
    def _forward(self, handler: Any, command: Any, what: str) -> Dict[str, Any]:
        self.prepare()
        if not isinstance(command, dict):
            raise ToolboxError(f"{what} needs a command record")
        if handler is None:
            raise ToolboxError(f"{what} needs the engine's own module attached")
        result = handler.handle(copy.deepcopy(command))
        if not isinstance(result, dict):
            raise ToolboxError(f"the engine's module returned no Result for {what}")
        return result

    def publish(self, command: Any) -> Dict[str, Any]:
        """Ask the engine's Skill 6 adapter to publish; its publish gate and approval gate answer."""
        return self._forward(self.engine, command, "publish")

    def start_split(self, command: Any) -> Dict[str, Any]:
        """Start a split through the engine's own split module and its approval gate, unchanged."""
        return self._forward(self.splitter, command, "start a split")

    def second_version(self, command: Any, code: Any, *, page_spec: Optional[Mapping[str, Any]] = None,
                       existing_blocks: int = 0) -> Dict[str, Any]:
        """Install Skill 6's second version (version B) the same way as version A, through the
        engine's own page.install handler."""
        if not isinstance(command, dict) or command.get("action") != "page.install":
            raise ToolboxError("the second version is installed through a page.install command")
        inputs = command.get("inputs") if isinstance(command.get("inputs"), dict) else {}
        if inputs.get("version") != "B":
            raise ToolboxError("the second version is page.install version B")
        return self.install_page(command, code, page_spec=page_spec, existing_blocks=existing_blocks)
