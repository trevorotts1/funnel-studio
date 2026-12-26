"""The cloud host of the pinned engine and the connected parts of one turn.

`EngineHost` is the engine's host in the cloud: its store is the worker connection of one company,
its files are that company's own run folders, and no message leaves through it.  In the Vercel
function Skills 6 and 71 are not there, and Skill 44 only reads lists of the account there (read_here), so any
other command that reaches for one becomes a heavy job;
the sandbox runs that job with this file as its entry:

    python3 -m engine.host.compose --client <id> --run <id> --action <name> --inputs-file <json>
                                   [--target-file <json>] [--approval <id>] [--origin <tag>]

which is the engine's own `ufa.campaign.commands.run`, on the cloud store instead of a box's file.
"""
from __future__ import annotations

import hashlib
import importlib
import json
import os
import re
import shlex
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Mapping, Optional, Sequence

from engine.host.approvals import cloud_approvals_module
from engine.host.conductor import ConductorError
from engine.host.conductor.conductor import one_line
from engine.host.crash import log_crash
from engine.host.models import ModelConnections
from engine.host.models.records import MemoryStore, new_state
from engine.host.page_models import words_for
from engine.host.pageworker import load_route, look, runner_env
from engine.host.runner.files import FileNotThere, RunnerFilesError, SupabaseStorageFiles
from engine.host.runner.runner import HOME_ASK
from engine.host.store_conn import CloudStoreHost, install_cloud_dialect
from engine.host.toolbox import SkillPack, ToolboxHost
from engine.host.webpage import own_page_reader, page_reader

FILES_BUCKET = "company-files"  # the name lib/sandbox.ts hands every job
CONNECTION_FIELDS = ("connection_id", "company_id", "connection_name", "kind", "address", "key_name")
CHAT_REF = re.compile(r"^studio:([0-9a-fA-F-]{36})$")
WORDS_FILE = re.compile(r"\b(draft_file|scores_file)=([\w./-]+)(?: inside the run folder\.)?\s*$")  # how the engine names a session's one file
NO_MODEL = "No AI model is chosen yet, or it cannot write pages. Choose one in Connections."
WIRE_FORMATS = {"9router_style": "openai_chat", "provider_style": "anthropic_messages"}
# Never offered to the agent: it decides no approval, and an owner who writes here is in the app already, where opening the
# campaign only starts a cloud computer to say that the app is not turned on.
NOT_OFFERED = ("approval.act", "campaign.open_workspace")
PLAN_BUILDS = ("page.build", "pages.plan", "page_set.build", "page.build_version_b")  # these make pages of a plan, so the agent needs the owner's yes to it
PAGE_BUILDS = {"page.build": "A", "page.build_version_b": "B"}  # each makes this version of one page, which the owner's card names
WHOLE_PAGES = ("page.build", "page_set.build", "page.build_version_b")  # the chosen model writes and looks at these
JOB_LINE = "This takes a while, so it is being worked on now."
WORK_FOR_THE_AGENT = "Ask the agent to do it with this yes."  # the engine's own words (own_actions.py), known to lib/job-runner.ts too
YES_IS_KEPT = "You said yes, and the agent does this next."
PAGE_KEY = ("The page's short name only, such as solo. Never the full id run-...:solo:A: the campaign and the version are added to it "
            "by themselves.")
PAGE_ID = "The page's full id with its campaign and version, such as run-...:solo:A. Never the short name alone."
MOST_CAMPAIGNS = 30  # shortcut: a new chat is told only the newest by name, a list command when companies have more
ACCOUNT_SETTINGS = ("GOHIGHLEVEL_API_KEY", "GOHIGHLEVEL_LOCATION_ID")  # what Skill 44 needs to read a list; the sign-in is not among them
HOME_SECONDS = 300  # how long finished files may take on their way home: 25 MB took under half a minute
READ_SECONDS = 60  # a list that takes longer is read in the sandbox
SIGN_IN_OVER = 77  # the job's exit when the sign-in is dead; lib/sandbox.ts reads it (3 is the engine's own "refused")
# How Skill 6 (its STOP_AUTH, or its AuthBridgeError in words) and Skill 44 say that the stored sign-in stopped them.
SIGN_IN_REFUSED = re.compile(r"STOP_AUTH|AuthBridgeError|session-expired|refresh token|Firebase token", re.IGNORECASE)


class NeedsSandbox(BaseException):
    """A command reached for something only the sandbox has.  Not an Exception, so the engine's own
    catch-all cannot record it as an unknown outcome; the engine rolls its open write back."""


def digest(*parts: Any) -> str:
    return hashlib.sha256(json.dumps(parts, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:32]


def company_files() -> Optional[SupabaseStorageFiles]:
    """The company files bucket, or None where no server key is set (tests, and the sandbox, whose runner carries files)."""
    url = os.environ.get("NEXT_PUBLIC_SUPABASE_URL") or os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_SECRET_KEY")
    return SupabaseStorageFiles(url, FILES_BUCKET, key) if url and key else None


class EngineHost(CloudStoreHost):
    """The engine's host in the cloud, for one company."""

    move_side = "app"  # a campaign moved in from the box is this side's to write (F116)

    def __init__(self, *, dsn: Optional[str] = None, company_id: Optional[str] = None, pack_root: Any = "",
                 workspace: Any = None, sandbox: bool = False, files: Any = None) -> None:
        self._folder = None if workspace is not None else tempfile.TemporaryDirectory(prefix="ufa-engine-")
        super().__init__(dsn=dsn, company_id=company_id, base_host=ToolboxHost(
            SkillPack(pack_root), workspace if workspace is not None else self._folder.name))
        self.sandbox, self.files, self.composed = sandbox, files, False
        self.sign_in_refused = False  # a skill said in this process that the sign-in stopped it
        self.account: Dict[str, str] = {}  # the account's id and key, for this one turn
        self.reading, self.could_not_read = False, False  # a list of the account is being read here, without a sandbox
        self.unsent = False  # the engine kept a file here that only the runner can send home
        self.writes_pages = True  # Skill 71's writing stages get their worker from here (_page_worker)

    def store_connection(self) -> Any:
        install_cloud_dialect()  # the engine writes its own database's words until it is told this one is PostgreSQL
        return super().store_connection()

    def _only_in_sandbox(self) -> None:
        if self.composed and not self.sandbox:
            raise NeedsSandbox()

    def skill_44(self) -> Optional[str]:
        """Skill 44 as scripts/prepare-engine.mjs put it beside the engine; its digest was checked there."""
        folder = Path(importlib.import_module("ufa.adapters.skill44").__file__).parents[4] / "44-convert-and-flow-operator"
        return str(folder) if folder.is_dir() else None

    def skill_folder(self, skill: int) -> Optional[str]:
        if self.reading and skill == 44:
            return self.skill_44()
        self._only_in_sandbox()
        return self.base_host.skill_folder(skill) if self.sandbox else None

    def _read_child(self, argv: Sequence[str], **given: Any) -> Dict[str, Any]:
        given["environment"] = {**(given.get("environment") or {}), "PYTHONPATH": os.pathsep.join(path for path in sys.path if path),
                                "PATH": os.pathsep.join((str(Path(sys.executable).parent), os.environ.get("PATH", "/usr/bin:/bin")))}
        answer = ToolboxHost(self.base_host.pack, self.base_host.workspace, settings=self.account).run_child(
            argv, **{**given, "timeout_seconds": READ_SECONDS})
        self.could_not_read = answer["timed_out"] or answer["exit_code"] in (126, 127) or "No module named" in answer["error_output"]
        return answer

    def run_child(self, argv: Sequence[str], **given: Any) -> Dict[str, Any]:
        if self.reading:
            return self._read_child(argv, **given)
        self._only_in_sandbox()
        if self.sandbox and len(argv) > 1 and Path(str(argv[1])).name == "visual_repair.py":  # Skill 71's look
            stopped = look.stopped()
            if stopped:
                return {"exit_code": 3, "output": stopped, "error_output": "", "timed_out": False}
            reviewer = f"{shlex.quote(sys.executable)} -m engine.host.pageworker.look {{run_dir}} {{stage}} "
            given["environment"] = {**(given.get("environment") or {}), **self._look_settings(),
                                    "SKILL71_REVIEWER_CMD": reviewer + shlex.quote(str(Path(str(argv[1])).parent))}
        if self.sandbox and len(argv) > 1 and Path(str(argv[1])).name == "swarm_runner.py":  # Skill 71's writing stages
            if self._route() is None:
                return {"exit_code": 3, "output": NO_MODEL, "error_output": "", "timed_out": False}
            desk = Path(importlib.import_module("ufa.adapters.skill71").__file__).with_name("desk.py")
            command, settings = self._page_worker("--desk", str(desk))
            given["environment"] = {**(given.get("environment") or {}), **settings, "SKILL71_RUNTIME": "generic-shell",
                                    "SKILL71_WORKER_CMD": shlex.join(command) + " --run {run_dir} --stage {stage} --item {item} --kind {kind} "
                                                                                "--brief {brief} --note {note}"}
        answer = self.base_host.run_child(argv, **given)
        self.sign_in_refused |= bool(SIGN_IN_REFUSED.search(answer["output"] + answer["error_output"]))
        return answer

    @staticmethod
    def _look_settings() -> Dict[str, str]:
        return {look.CONNECTION: os.environ.get("UFA_LOOK_CONNECTION", "")}

    @staticmethod
    def _route() -> Optional[Dict[str, Any]]:
        """The company's chosen model as the page worker's route.  It names no key: that is added at the sandbox's firewall."""
        try:
            chosen = json.loads(os.environ.get("UFA_LOOK_CONNECTION") or "{}")
            return {"address": chosen["address"], "wire_format": WIRE_FORMATS[chosen["kind"]], "model": chosen["model"]}
        except (ValueError, KeyError, TypeError):
            return None

    def _page_worker(self, *more: str) -> Any:
        """The page worker's command (F102), and the settings Skill 71's runner is started with, so that its receipts say that one
        model wrote and reviewed."""
        kept = self.base_host.workspace / "page-worker-route.json"  # beside the run folders: no page and no company file carries it
        kept.write_text(json.dumps(self._route()), encoding="utf-8")
        command = [sys.executable, "-m", "engine.host.pageworker", "--writer-route", str(kept), "--skill-root", str(self.base_host.skill_folder(71)),
                   "--max-tokens", "65536", "--timeout", "300", *more]  # a model that thinks used up to 56,821 for one file
        return command, runner_env({}, load_route(kept, "page_writer"))

    def start_skill71_worker(self, client_id: str, run_id: str, role: str, instructions: str) -> Dict[str, Any]:
        self._only_in_sandbox()
        if not self.sandbox:
            return {"session_id": None, "state": "unavailable", "line": "No page worker is connected to this command."}
        words = WORDS_FILE.search(instructions)
        if words and self._route() is None:
            return {"session_id": None, "state": "unavailable", "line": NO_MODEL}
        if words:
            return self._words_session(client_id, run_id, role, instructions, words.group(2))
        if role != "reviewer":
            return {"session_id": None, "state": "unavailable", "line": "The page worker was given no file to write."}
        stopped = look.stopped()
        if stopped:
            return {"session_id": None, "state": "unavailable", "line": stopped}
        # The look of one step page (ufa/adapters/skill49/look.py) names its folder on the last line and reads the scores at once.
        folder = Path(instructions.rpartition("look_dir=")[2].strip()).resolve()
        if not folder.is_relative_to(Path(self.base_host.run_folder(client_id, run_id)).resolve()):
            return {"session_id": None, "state": "unavailable", "line": "The reviewer was given no look folder of this run."}
        session = f"ufa-look-{uuid.uuid4().hex}"
        done = self.base_host.run_child(
            [sys.executable, "-m", "engine.host.pageworker.look", str(folder), "look-only",
             str(Path(self.base_host.skill_folder(71)) / "scripts")],
            environment={**self._look_settings(), "OPENCLAW_SESSION_ID": session}, folder=str(folder), timeout_seconds=900)
        if done["exit_code"] != 0:
            said = done["error_output"].strip().splitlines() or ["The reviewer did not finish the look."]
            return {"session_id": None, "state": "unavailable", "line": said[-1][:300]}
        return {"session_id": session, "state": "started", "line": "The reviewer looked at the page."}

    def _words_session(self, client_id: str, run_id: str, role: str, instructions: str, file: str) -> Dict[str, Any]:
        """One page worker session outside Skill 71's swarm runner: a builder writes `draft_file`, a reviewer scores into `scores_file`."""
        run, session = Path(self.base_host.run_folder(client_id, run_id)), f"ufa-words-{uuid.uuid4().hex}"
        brief, note = run / "private" / "briefs" / f"{session}.md", run / "private" / "notes" / f"{session}.md"
        writes = role == "builder"
        for folder in (brief.parent, note.parent):
            folder.mkdir(parents=True, exist_ok=True)
        brief.write_text(instructions + (f"\n\n## Expected outputs\n\n- {file}\n" if writes else "\n"), encoding="utf-8")
        command, settings = self._page_worker()
        done = self.base_host.run_child(
            [*command, "--run", str(run), "--stage", "words", "--item", "stage", "--kind", "work" if writes else "review",
             "--brief", str(brief), "--note", str(note), "--session-id", session], environment=settings, folder=str(run), timeout_seconds=600)
        if done["exit_code"] != 0:
            said = done["error_output"].strip().splitlines() or ["The page worker did not finish."]
            return {"session_id": None, "state": "unavailable", "line": said[-1][:300]}
        if not writes:
            self.keep_file(client_id, run_id, file, Path(f"{note}.scores.json").read_bytes())
        return {"session_id": session, "state": "started", "line": "The words are written." if writes else "The words are reviewed."}

    def model_connection(self, role: str) -> None:
        return None

    def message_owner(self, client_id: str, text: str, *, message_key: str) -> Dict[str, Any]:
        return {"message_key": message_key, "state": "unavailable", "line": "The owner reads this in the app."}

    def send_event(self, event: Mapping[str, Any]) -> Dict[str, Any]:
        return {"state": "sent", "line": "Stored."}  # the app's screens read the stored event itself

    def keep_file(self, client_id: str, run_id: str, path: str, content: bytes) -> str:
        kept = self.base_host.keep_file(client_id, run_id, path, content)
        self.unsent |= self.files is None
        if self.files is not None:
            try:
                self.files.send_run_changes(client_id, run_id, [(kept.split("/", 3)[3], bytes(content))])
            except RunnerFilesError as why:
                raise self.base_host._unavailable(str(why)) from None
        return kept

    def fetch_file(self, client_id: str, run_id: str, path: str) -> bytes:
        inside = self.base_host._inside(client_id, run_id, path)
        if self.files is not None and not (self.base_host.workspace / inside).is_file():
            try:
                return self.files.fetch_file(client_id, run_id, inside.split("/", 3)[3])
            except RunnerFilesError as why:
                raise self.base_host._unavailable(str(why)) from None
        return self.base_host.fetch_file(client_id, run_id, path)

    def files_home(self) -> None:
        """Have the runner send every finished file of this run to the company's files now, and wait until they are there."""
        ask = os.environ.get(HOME_ASK)
        if not ask or not self.unsent:
            return
        token, half, answer = uuid.uuid4().hex, Path(f"{ask}.asking"), Path(f"{ask}.answer")
        half.write_text(token, encoding="utf-8")
        half.replace(ask)
        until, said = time.monotonic() + HOME_SECONDS, ""
        while not said.startswith(token) and time.monotonic() < until:
            time.sleep(0.1)
            said = answer.read_text(encoding="utf-8") if answer.is_file() else ""
        if said != f"{token} home":
            raise self.base_host._unavailable("The work is done, but its files could not be put with your company's files, so nothing was "
                                              "recorded. Ask for it again in a few minutes: it goes on from what is done.")
        self.unsent = False


def owner_words(host: Any, site: str) -> List[str]:
    """The owner's own messages that name this site. A choice picked from a question card is not the owner's writing."""
    if host.sandbox:
        return []  # a page job's database login cannot read the chats
    return [row[0] for row in rows(host, """
        SELECT t.text FROM public.turns t
        WHERE t.company_id = %s::uuid AND t.role = 'owner' AND strpos(lower(t.text), %s) > 0 AND NOT EXISTS (
            SELECT 1 FROM events e
            WHERE e.client_id = t.company_id::text AND strpos(lower(e.text), %s) > 0 AND e.text::jsonb ->> 'event_type' = 'question'
              AND (e.text::jsonb ->> 'occurred_at')::timestamptz <= t.created_at
              AND e.text::jsonb #> '{body,payload,questions}'
                  @> jsonb_build_array(jsonb_build_object('choices', jsonb_build_array(jsonb_build_object('label', t.text)))))""",
                                   (host.connector.company_id, site, site))]


def composed_dispatcher(host: Any, clock: Any) -> Any:
    """The dispatcher of the pack's own composition, with the one Funnel Studio approval record in place of
    the box's; None for a pack made before it had a composition."""
    try:
        composition = importlib.import_module("ufa.studio.composition")
    except ModuleNotFoundError as exc:
        if exc.name not in ("ufa", "ufa.studio", "ufa.studio.composition"):
            raise
        return None
    engine = composition.compose(host, now=clock, page_fetch=page_reader(lambda site: owner_words(host, site)),
                                 page_read=own_page_reader(lambda: [account["domain"] for account in engine.store.find(
                                     host.connector.company_id, "binding") if account["domain"]]))
    dispatcher, box = engine.dispatcher, engine.approvals
    bridge = cloud_approvals_module(host, now=clock, inner=box)
    for part in vars(engine).values():
        if getattr(part, "approvals", None) is box:
            part.approvals = bridge
    engine.approvals = dispatcher.modules["approvals"] = bridge
    dispatcher._handlers["approval.ask"] = bridge.handle
    engine.authority.check = only_after_the_last_stop(host, bridge, engine.authority.check)
    box._read = lambda client_id, approval_id: cloud_yes(bridge, client_id, approval_id)
    dispatcher.engine = engine  # it holds the scheduler, which the timed work asks
    host.begun = note_begun(engine.store)
    files_before_the_record(host, engine.store)
    only_work_that_is_not_over(host, engine.store)
    host.composed = True  # from here on a call for a skill comes from a command
    match_page = dispatcher._handlers["ads.match_page"]

    def match_page_here(command: Mapping[str, Any]) -> Any:
        """A page is read only here, never in the sandbox, so the ad account's skill is simply not known to this command."""
        before, host.composed = host.composed, False
        try:
            return match_page(command)
        finally:
            host.composed = before

    dispatcher._handlers["ads.match_page"] = match_page_here
    read = dispatcher._handlers["records.read"]

    def read_here(command: Mapping[str, Any]) -> Any:
        """A list of the account needs its key, but no browser and no sign-in: it is read inside the turn, not in line behind a build.
        One workflow needs the sign-in, so it stays the sandbox's; so does a read this place cannot do. Reading twice changes nothing."""
        if host.sandbox or command["inputs"]["what"] == "workflow" or not host.skill_44() or not all(map(host.account.get, ACCOUNT_SETTINGS)):
            return read(command)
        host.reading, host.could_not_read = True, False
        try:
            result = read(command)
        finally:
            host.reading = False
        if host.could_not_read:
            raise NeedsSandbox()
        return result

    dispatcher._handlers["records.read"] = read_here
    act = dispatcher._handlers["approval.act"]

    def act_or_leave_it_to_the_agent(command: Mapping[str, Any]) -> Any:
        """A yes that leaves inputs open is work for the agent. Nothing failed, so the owner's step does not say so."""
        result = act(command)
        if result["recovery_action"] != WORK_FOR_THE_AGENT:
            return result
        # `by_hand` is the engine's own word for a refusal after which the next move is only somebody else's: its step waits.
        return {**result, "message": YES_IS_KEPT, "details": {**result["details"], "by_hand": True, "why": result["message"]}}

    dispatcher._handlers["approval.act"] = act_or_leave_it_to_the_agent
    answer_of = dispatcher._answer_of

    def keep_the_by_hand_step(command: Mapping[str, Any], inner: Mapping[str, Any], message: Any, details: Any) -> Any:
        """A yes whose action waits for the owner's own click is not a failure: the pack's dispatcher marks a refused step
        whose `details.by_hand` is set as waiting (dispatcher._ended), and its `_answer_of` drops the inner details. Carry it back."""
        result = answer_of(command, inner, message, details)
        found = inner.get("details") if isinstance(inner, Mapping) else None
        by_hand = found.get("by_hand") if isinstance(found, Mapping) and inner.get("state") == "refused" else None
        return {**result, "details": {**result["details"], "by_hand": by_hand}} if by_hand and result["state"] == "refused" else result

    dispatcher._answer_of = keep_the_by_hand_step
    save = dispatcher._handlers["destination.save"]

    def save_then_picture(command: Mapping[str, Any]) -> Any:
        """A page placed here and never made has no picture (F80-A5): a page job takes it, and the page is placed either way."""
        result = save(command)
        if result["state"] == "done" and "page.picture" in dispatcher._handlers:
            try:
                queue_placed_pictures(host, engine.store, command, result["object_refs"][0])
            except Exception:  # noqa: BLE001  the page is placed; without a picture its screen says so
                pass
        return result

    if not host.sandbox:
        dispatcher._handlers["destination.save"] = save_then_picture
    dispatcher._handlers.update({name: crash_logged(name, handler) for name, handler in dispatcher._handlers.items()})
    return dispatcher


def crash_logged(name: str, handler: Any) -> Any:
    """The engine answers a handler's crash with 'It stopped half way' and drops the reason: it goes to the server log first."""
    from ufa.core.contracts.interfaces import Refusal  # type: ignore

    def run(command: Mapping[str, Any]) -> Any:
        try:
            return handler(command)
        except Refusal:
            raise
        except Exception as why:
            log_crash(f"the engine's {name}", why)
            raise
    return run


def cloud_yes(bridge: Any, client_id: str, approval_id: str) -> Any:
    """What the box's gate copies read: the one cloud approval, and that yes in the words the write gate compares."""
    from ufa.adapters.approvals.adapter import plan_sha256  # type: ignore

    approval = bridge.read(client_id, approval_id)
    if approval is None:
        return None, None
    if yes_is_used(bridge.approvals.store.host, approval):  # one yes is one time; the app's own door says the same
        approval = {**approval, "status": "superseded"}
    request, answers = approval["request"], approval["request"].get("plan_answers")
    return approval, {
        "approval_id": approval_id, "action": request["action"], "object_key": request["object"]["id"],
        "plan_sha256": plan_sha256(client_id, approval["location_id"], approval["run_id"], request),
        "scope": [f"publish:{answers['publish']}", f"reentry:{answers['reentry']}"] if answers else None}


def last_stop(host: Any, client_id: str, run_id: str) -> str:
    """When the owner last stopped this campaign, or "". The app's Stop button counts from its press, before the engine has carried it out."""
    asked = [("SELECT max(result_text::jsonb ->> 'observed_at') FROM commands WHERE client_id = %s AND run_id = %s "
              "AND command_text::jsonb ->> 'action' = 'campaign.stop'")]
    if not host.sandbox:  # a job's own login does not read the list of jobs, and a stopped job has no login any more
        asked.append("SELECT to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') FROM public.jobs "
                     "WHERE company_id = %s::uuid AND run_id = %s AND kind = 'light' AND starts_with(request_key, 'stop_')")
    return max(rows(host, sql, (client_id, run_id))[0][0] or "" for sql in asked)


def only_after_the_last_stop(host: Any, bridge: Any, check: Any) -> Any:
    """The engine's one check of a yes, for every action that needs one: a yes from before the owner's Stop no longer counts.
    One that was carried out by then still says that this was the owner's word: a page that is live stays the owner's page."""
    from ufa.core.contracts.interfaces import NotAuthorized  # type: ignore

    def checked(command: Mapping[str, Any], kind: str, object_ref: Mapping[str, Any], **more: Any) -> Any:
        refs = command.get("approval_refs")
        given = {ref: bridge.read(command["client_id"], ref) for ref in refs} if isinstance(refs, list) else {}
        stopped = last_stop(host, command["client_id"], command["run_id"]) if any(given.values()) else ""
        left = [ref for ref, yes in given.items()
                if not (yes and yes["decided_at"] and yes["decided_at"] <= stopped) or yes_is_used(host, yes)]
        if given and not left:
            raise NotAuthorized("the owner pressed Stop after this yes, so it no longer counts; ask for a new one")
        return check({**command, "approval_refs": left} if given else command, kind, object_ref, **more)
    return checked


def yes_is_used(host: Any, approval: Mapping[str, Any]) -> bool:
    """The action this yes names is done with it."""
    done = rows(host, "SELECT command_text FROM commands WHERE client_id = %s AND run_id = %s AND result_state = 'done'",
                (approval["client_id"], approval["run_id"]))
    return any(command["action"] == approval["request"]["action"] and approval["approval_id"] in command["approval_refs"]
               for command in (json.loads(text) for (text,) in done))


def files_before_the_record(host: Any, store: Any) -> None:
    """A page is recorded only when its files are home. The engine saved "built, look passed" while they were still on a computer whose time
    ran out, so the owner had a page nobody could open. They go before the write opens, because the write holds the company's one lock."""
    transaction, put = store.transaction, store.put

    @contextmanager
    def files_first(client_id: str, **more: Any) -> Any:
        try:
            host.files_home()
        except Exception as why:  # work that records no page goes on; put() below asks once more and refuses
            if getattr(why, "code", None) != "unavailable":
                raise
        with transaction(client_id, **more) as opened:
            yield opened

    def put_a_page_last(kind: str, record: Mapping[str, Any]) -> Any:
        if kind == "page_revision":
            host.files_home()
        return put(kind, record)

    store.transaction, store.put = files_first, put_a_page_last


def only_work_that_is_not_over(host: Any, store: Any) -> None:
    """The sandbox answers under a key of its own, so a command whose job is over still reads `running`, and the owner's Stop card named
    pages that were finished long before."""
    if host.sandbox:  # a job's own login does not read the list of jobs
        return
    open_commands = store.open_commands

    def not_over(client_id: str, run_id: str) -> List[Any]:
        over = {key for (key,) in rows(host, "SELECT c.request_key FROM commands c JOIN public.jobs j ON j.company_id::text = c.client_id "
                                             "AND j.id::text = c.result_text::jsonb -> 'details' ->> 'job_id' WHERE c.client_id = %s "
                                             "AND c.run_id = %s AND c.result_state = 'running' AND j.state IN ('done', 'failed')", (client_id, run_id))}
        return [command for command in open_commands(client_id, run_id) if command["request_key"] not in over]

    store.open_commands = not_over


def note_begun(store: Any) -> List[Any]:
    """The commands and due steps this store began, in their order, so a hand-over can take back the inner ones."""
    begun: List[Any] = []
    begin, claim = store.begin_command, store.claim_job

    def begin_command(command: Mapping[str, Any]) -> Any:
        earlier = begin(command)
        if earlier is None:
            begun.append(("command", command["request_key"], None))
        return earlier

    def claim_job(client_id: str, runner: str, *given: Any, **more: Any) -> Any:
        job = claim(client_id, runner, *given, **more)
        if job:
            begun.append(("step", job["job_id"], runner))
        return job

    store.begin_command, store.claim_job = begin_command, claim_job
    return begun


# ---- heavy work -------------------------------------------------------------------------------------------
def rows(host: Any, sql: str, params: Sequence[Any]) -> List[Any]:
    connection = host.store_connection()
    try:
        return connection.execute(sql, params).fetchall()
    finally:
        connection.close()


def queue_heavy(host: Any, company_id: str, run_id: str, name: str, inputs: Mapping[str, Any], origin: Mapping[str, Any], *,
                request_key: str, target: Optional[Mapping[str, Any]] = None, approvals: Sequence[str] = ()) -> str:
    """One heavy job row for this command; the same request key gives the same row."""
    key = "heavy:" + digest(company_id, request_key)
    ref = str((origin or {}).get("ref") or "")
    chat = CHAT_REF.match(ref)
    command = ["python3", "-m", "engine.host.compose", "--client", company_id, "--run", run_id, "--action", name]
    # The runner brings the run folder into the sandbox, so the inputs travel as files of the run.
    for option, value in (("--inputs-file", dict(inputs)), ("--target-file", target)):
        if value is not None:
            path = f"commands/{key[6:]}{option[1:-5]}.json"
            host.keep_file(company_id, run_id, path, json.dumps(value, ensure_ascii=False).encode("utf-8"))
            command += [option, path]
    for approval in approvals:
        command += ["--approval", approval]
    if ref:
        command += ["--origin", ref]
    rows(host, "INSERT INTO public.jobs (company_id, kind, request_key, chat_id, run_id, payload) "
               "VALUES (%s::uuid, 'heavy', %s, %s::uuid, %s, %s::jsonb) ON CONFLICT (company_id, request_key) DO NOTHING RETURNING id",
         (company_id, key, chat.group(1) if chat else None, run_id,
          json.dumps({"company_id": company_id, "command": command})))
    return str(rows(host, "SELECT id FROM public.jobs WHERE company_id = %s::uuid AND request_key = %s", (company_id, key))[0][0])


def stop_builds(host: Any, company_id: str, origin: Mapping[str, Any]) -> None:
    """The owner's Stop, asked in the chat, for the heavy jobs of this one chat: as lib/jobs.ts requestJobStop does it."""
    chat = CHAT_REF.match(str((origin or {}).get("ref") or ""))
    if chat:
        rows(host, "UPDATE public.jobs SET stop_requested = true, updated_at = now(), "
                   "waiting_on = CASE WHEN state = 'running' THEN waiting_on END, reason = CASE WHEN state = 'running' THEN reason END, "
                   "lease_expires_at = CASE WHEN state = 'running' THEN lease_expires_at END, "
                   "state = CASE WHEN state = 'running' THEN state ELSE 'stopped' END "
                   "WHERE company_id = %s::uuid AND chat_id = %s::uuid AND kind = 'heavy' AND state IN ('queued', 'running', 'waiting') "
                   "RETURNING id", (company_id, chat.group(1)))


def queue_placed_pictures(host: Any, store: Any, command: Mapping[str, Any], saved: Mapping[str, Any]) -> None:
    """One page job for the pages with an address that nobody made here. It carries no address: the engine reads the stored one."""
    client_id, run_id = command["client_id"], command["run_id"]
    if any(page["address"] and not any(store.get(client_id, "page_revision", f"{run_id}:{page['page_key']}:{version['version']}")
                                       for version in page["versions"]) for page in command["inputs"]["pages"]):
        queue_heavy(host, client_id, run_id, "page.picture", {"destination_id": saved["id"]}, {},
                    request_key=f"placed-picture:{saved['id']}:{saved['revision']}")


def take_back_inner(dispatcher: Any, command: Mapping[str, Any]) -> None:
    """The sandbox does the whole command again, so what it began inside itself and did not finish must be free again."""
    store, client_id, begun = dispatcher.store, command["client_id"], dispatcher.host.begun
    for kind, key, runner in begun[begun.index(("command", command["request_key"], None)) + 1:]:
        if kind == "command":
            rows(dispatcher.host, "DELETE FROM commands WHERE client_id = %s AND request_key = %s AND result_text IS NULL RETURNING seq",
                 (client_id, key))
        elif any(job["job_id"] == key and (job["state"], job["runner"]) == ("running", runner)
                 for job in store.jobs(client_id, command["run_id"])):
            store.finish_job(client_id, key, runner, "waiting")
            store.wake_job(client_id, key)


def queue_for_sandbox(dispatcher: Any, command: Mapping[str, Any]) -> Dict[str, Any]:
    """The Result of a command that raised NeedsSandbox: it is a heavy job now, and answers `running`."""
    from ufa.core.contracts import records  # type: ignore

    take_back_inner(dispatcher, command)
    job_id = queue_heavy(dispatcher.host, command["client_id"], command["run_id"], command["action"], command["inputs"],
                         command.get("origin") or {}, request_key=command["request_key"], target=command["target"],
                         approvals=command["approval_refs"])
    return dispatcher.store.finish_command(records.result_for(
        command, "running", JOB_LINE, records.time_text(dispatcher.now()), details={"job_id": job_id}))


# ---- the engine as the agent sees it ------------------------------------------------------------------------
def _plain_schema(schema: Any, file: str, depth: int = 0) -> Any:
    """The input shape with the pack's own references written out: a model provider cannot follow them."""
    from ufa.core.contracts import validate  # type: ignore

    if isinstance(schema, list):
        return [_plain_schema(item, file, depth) for item in schema]
    if not isinstance(schema, dict):
        return schema
    plain = {key: _plain_schema(value, file, depth) for key, value in schema.items() if key != "$ref"}
    if "$ref" in schema:
        found, where = validate.resolve(schema["$ref"], file) if depth < 8 else ({}, file)
        plain = {**_plain_schema(found, where, depth + 1), **plain}
    return plain


def _page_answers() -> str:
    """The names the page writer reads the owner's answers under, from its own list, so the agent uses them the first time."""
    from ufa.adapters.skill71 import writing  # type: ignore

    asked = [(name, text, "") for name, text in (*writing.QUESTIONS, writing.picture_question("long-form"))]
    asked += [(name, text, " (only when the page sells something)") for name, text in writing.SALES_QUESTIONS]
    asked += [(name, text, " (optional)") for name, text in writing.OPTIONAL_QUESTIONS]
    return ("What the owner said, each under its exact name. The page writer reads these names and no others:\n"
            + "\n".join(f"{name}{when}: {text}" for name, text, when in asked))


class EngineBridge:
    """`registry()` and `run_command()` over the engine's dispatcher, and `emit()` over its store, for one turn."""

    def __init__(self, dispatcher: Any, request: Mapping[str, Any]) -> None:
        self.dispatcher, self.store = dispatcher, dispatcher.store
        self.company_id = request["company_id"]
        self.turn = (self.company_id, request.get("chat_id"), request.get("turn_id") or request.get("job_id"))
        self.new_run = "run-" + digest(*self.turn)[:24]
        self.asked: Dict[str, int] = {}
        origin = f"studio:{request.get('chat_id')}"
        mine = [c["run_id"] for c in self.store.find(self.company_id, "campaign")
                if (c.get("origin") or {}).get("ref") == origin]
        self.run_id = request.get("run_id") or (mine[-1] if mine else self.new_run)
        chosen = chosen_connection(request.get("model_connections") or [])
        self.model_can, self.model_words = words_for(chosen and chosen.get("model"))

    def registry(self) -> List[Dict[str, Any]]:
        d = self.dispatcher
        tools = [{"name": name, "description": d.words(name), "input_schema": _plain_schema(d._inputs[name], "actions.json")}
                 for name in d._handlers if name not in NOT_OFFERED]
        for tool in tools:
            named = tool["input_schema"].get("properties", {})
            if tool["name"] == "offer.answer":
                named["answers"]["description"] = _page_answers()
            for name, words in (("page_key", PAGE_KEY), ("page", PAGE_ID)):
                if name in named:
                    named[name]["description"] = words
        return tools

    def page_state(self) -> str:
        """Which pages of this campaign are live, from the records a publish leaves, so the agent does not guess. With no campaign in
        hand: what the company has on record, so a new chat is never taken for a company with nothing."""
        campaigns = {one["run_id"]: one for one in self.store.find(self.company_id, "campaign")}
        live = self.live()
        here = ", ".join(f"{key} version {version}" for run_id, key, version in live if run_id == self.run_id)
        said = f"Live in this campaign now: {here or 'nothing'}." if self.run_id in campaigns else self.on_record(campaigns, live)
        told = f"\nBefore you ask the owner anything about a new page, say this once in this chat: {self.model_words}" if self.model_words else ""
        return (f"{said} Call no other page or version live, and do not write that one stays live, "
                f"unless a command's result says it was published.{told}")

    def live(self) -> List[Any]:
        """(campaign, page, version) of every page of this company that a publish left live."""
        live = {(record["run_id"], record["body"].get("page_key"), record["body"].get("version"))
                for record in self.store.find(self.company_id, "skill06_publish") if record["body"].get("published") is True}
        live |= {(record["run_id"], page["page_key"], version["version"]) for record in self.store.find(self.company_id, "destination")
                 for page in record["pages"] if page["state"] == "published" for version in page["versions"] if version["page_id"]}
        return sorted(live, key=str)

    def on_record(self, campaigns: Mapping[str, Any], live: Sequence[Any]) -> str:
        """This company's campaigns and their pages; ready means what the app's own page list means by it (apps/web/src/lib/lists.ts)."""
        if not campaigns:
            return "The company's records were read just now: it has no campaign and no page yet."
        pages: Dict[str, List[str]] = {}
        for one in sorted(self.store.find(self.company_id, "page_revision"), key=lambda one: one["record_id"]):
            body = one["body"]
            passed = (body.get("look_receipt") or {}).get("status") == "passed" and body.get("needs_look") is False
            word = "live" if (one["run_id"], body["page_key"], body["version"]) in live else "ready" if passed else "not ready"
            pages.setdefault(one["run_id"], []).append(f"{body['page_key']} version {body['version']} is {word}")
        told = [f"- {one_line(one.get('offer_name') or one.get('goal') or run_id, 120)}: {', '.join(pages.get(run_id) or ['no page yet'])}."
                for run_id, one in campaigns.items()]
        more = f"\n- and {len(told) - MOST_CAMPAIGNS} older campaigns." if len(told) > MOST_CAMPAIGNS else ""
        return ("This chat has no campaign yet, but the company has these on record, read just now:\n" + "\n".join(told[-MOST_CAMPAIGNS:]) + more
                + "\nAsked what there is or what was made, answer from this list, and never say that there is nothing. Each is worked on in its "
                "own chat, not in this one.\n")

    def model_first(self, name: str, inputs: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Before the owner's yes and before a cloud computer: a model known to fail stops here, an unproven one is named on the yes."""
        request = inputs.get("request") if name == "approval.ask" and isinstance(inputs.get("request"), Mapping) else {}
        if not self.model_words or (request.get("action") or name) not in WHOLE_PAGES:
            return None
        if not self.model_can:
            return {"state": "refused", "failure_code": "missing_prerequisite", "details": {}, "message": f"{self.model_words} Nothing was started.",
                    "recovery_action": "Tell the owner these words now. The answers are kept."}
        if isinstance(request.get("plan"), str) and len(request["plan"]) + len(self.model_words) < 2500:  # the contract's longest plan
            inputs["request"] = {**request, "plan": f"{request['plan']} {self.model_words}"}
        return None

    def wrong_page(self, name: str, inputs: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
        """A page that is not stored is refused here, before a cloud computer starts only to say so; and so is a card for one page that
        does not name it, because the owner's yes covers the page on the card and no other."""
        request = inputs.get("request") if name == "approval.ask" and isinstance(inputs.get("request"), Mapping) else {}
        if request.get("kind") == "plan_build" and request.get("action") in PAGE_BUILDS:
            thing, version = request.get("object"), PAGE_BUILDS[request["action"]]
            named = re.fullmatch(rf"{re.escape(self.run_id)}:[^:]+:{version}", str(thing.get("id"))) if isinstance(thing, Mapping) else None
            if not named or thing.get("kind") != "page":
                return {"state": "refused", "failure_code": "invalid_input", "details": {},
                        "message": "Nothing was asked: the card does not name the page, and a yes covers only the page its card names.",
                        "recovery_action": f"Ask again with object {self._page_words(request['action'])}."}
            return None
        key, revision = inputs.get("page_key"), inputs.get("revision", inputs.get("from_revision"))
        if not isinstance(key, str):
            return None
        version = inputs.get("version", "A")
        full_id = ":" in key
        if not full_id and type(revision) is not int:
            return None
        page = None if full_id else self.store.get(self.company_id, "page_revision", f"{self.run_id}:{key}:{version}", revision=revision)
        if page:
            return self.never_came_home(page)
        stored = sorted(f"{one['body']['page_key']} (version {one['body']['version']}, revision {one['revision']})"
                        for one in self.store.find(self.company_id, "page_revision", run_id=self.run_id))
        what = (f"page_key {key} is a full id, and {name} takes the short name." if full_id
                else f"This campaign has no page {key}, version {version}, at revision {revision}.")
        return {"state": "refused", "failure_code": "invalid_input" if full_id else "missing_prerequisite", "details": {},
                "message": f"{what} Nothing was started.",
                "recovery_action": f"The pages of this campaign are: {', '.join(stored)}. Send the short name, the version and the revision."
                if stored else "No page of this campaign is stored yet: build one first, under a short name such as solo."}

    def never_came_home(self, page: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
        """A page on record whose file is nowhere counts as not built: nothing can be done with it, and it is built again."""
        files, body = self.dispatcher.host.files, page["body"]
        if files is None:
            return None
        inside = body["html_file"].split("/", 3)[3]
        try:
            files.fetch_file(self.company_id, self.run_id, inside)
            return None
        except FileNotThere:
            pass
        except RunnerFilesError:  # the files do not answer: the command itself says so
            return None
        action = "page_set.build" if inside.startswith("page-set/") else "page.build" if body["version"] == "A" else "page.build_version_b"
        target = {"kind": "page", "id": page["record_id"]} if action in PAGE_BUILDS else {"kind": "campaign", "id": self.run_id}
        yes = self.with_yes({**self.scope(self.run_id), "action": action, "inputs": None, "approval_refs": [], "target": target})["approval_refs"]
        return {"state": "refused", "failure_code": "missing_prerequisite", "details": {},
                "message": "This page is not there yet: the work on it was cut off before its files were kept, so it counts as not built. "
                           "Its words are kept.",
                "recovery_action": (f"The owner's yes to it still stands: send {action} now, with all its inputs as that yes says them, and tell the "
                                    "owner that the page is being made again from what is done." if yes else
                                    f"Ask the owner with approval.ask for a yes to {action}, then send it. Check or change nothing before.")}

    def _page_words(self, action: str) -> str:
        return f"kind page and id {self.run_id}:<page_key>:{PAGE_BUILDS[action]}, with the page_key you will send to {action}"

    def scope(self, run_id: str) -> Dict[str, str]:
        found = self.store.get(self.company_id, "campaign", run_id) or self.binding() or {}
        return {"client_id": self.company_id, "workspace_id": found.get("workspace_id", self.company_id),
                "location_id": found.get("location_id", "not-connected"), "run_id": run_id}

    def binding(self) -> Optional[Dict[str, Any]]:
        found = self.store.find(self.company_id, "binding")
        return found[0] if len(found) == 1 else None

    def run_command(self, name: str, inputs: Mapping[str, Any], *, origin: Mapping[str, Any]) -> Dict[str, Any]:
        result = self._run_command(name, inputs, origin=origin)
        if name == "campaign.stop" and result["state"] == "done":
            stop_builds(self.dispatcher.host, self.company_id, origin)
        return self.with_what_is_left(result)

    def with_what_is_left(self, result: Dict[str, Any]) -> Dict[str, Any]:
        """An ask for a yes also says which inputs that yes will not settle: with any left, the agent sends the command itself."""
        details = result["details"]
        if details.get("status") != "pending" or not details.get("approval_id"):
            return result
        request = self.dispatcher.modules["approvals"].read(self.company_id, details["approval_id"])["request"]
        known = request["action"] in self.dispatcher._inputs
        left = self.dispatcher._inputs_of_a_yes(self.company_id, self.run_id, request)[1] if known else []
        return {**result, "details": {**details, "left": left}}

    def with_yes(self, command: Dict[str, Any]) -> Dict[str, Any]:
        """The command with the owner's yes to it, as phase one's agent gives it with --approval.

        One yes carries one command: the request key is the one approval.act makes from that yes, so the store itself
        refuses the yes to any other command. A newer ask that is open or declined outweighs an older yes. A yes to build a page is
        for the page its card names, and one from before the owner's last Stop is none (only_after_the_last_stop)."""
        from ufa.campaign.commands import events  # type: ignore
        from ufa.core.contracts import records  # type: ignore
        from ufa.core.contracts.interfaces import NotAuthorized  # type: ignore

        asked_as, winner = command["action"], command["action"] == "finish.promote"
        if winner:  # finish.py checks the yes to a winner as the yes to end that split: this test, at its present revision
            asked_as, test = "split.finish", {**command["target"], "revision": command["expected_revision"]}
        found: Dict[str, Any] = {}  # the approval kind -> (the yes, the request key made from it), or None
        for approval in reversed(self.dispatcher.modules["approvals"].approvals.list_all(self.company_id)):
            request, approval_id = approval["request"], approval["approval_id"]
            kind, thing = request["kind"], request["object"]
            if (kind in found or (command["action"] in PLAN_BUILDS and kind != "plan_build")
                    or (approval["run_id"], request["action"]) != (command["run_id"], asked_as) or (winner and thing != test)
                    or ((thing["kind"] == command["target"]["kind"] or command["action"] in PAGE_BUILDS)
                        and (thing["kind"], thing["id"]) != (command["target"]["kind"], command["target"]["id"]))):
                continue
            if approval["status"] != "approved":
                found[kind] = None
                continue
            try:
                self.dispatcher.authority.check({**command, "action": asked_as, "approval_refs": [approval_id]}, kind, thing, amount=request["amount"])
            except NotAuthorized:  # it has run out, or the owner stopped the campaign after it
                continue
            first = key = f"yes:{events.digest(approval_id)}"
            tries, kept = 1, self._kept(key)
            while kept and kept[1] == "refused":  # nothing was done with it, so the yes is still good
                key, tries = f"{first}:{tries}", tries + 1
                kept = self._kept(key)
            if kept and kept[1] == "stopped":  # what this yes began was stopped, and only a new yes starts it again
                continue
            if not kept or records.decode("command", kept[0])["inputs"] == command["inputs"]:
                found[kind] = (approval_id, key)
        given = {kind: yes for kind, yes in found.items() if yes}
        if not given:
            return command
        key = next(iter(given.values()))[1]
        return {**command, "command_id": "command:" + digest(key), "request_key": key, "approval_refs": [yes[0] for yes in given.values()]}

    def build_first(self, page: Any) -> Optional[Dict[str, Any]]:
        """The answer to page.check while the owner's yes to building that page stands unused: agents measured the page in
        place of building it, and the turn ended with nothing built. This starts nothing itself.

        A yes that ever started a build, or that is older than a build of that page that was not refused, is not pointed at:
        the owner is asked first."""
        key = str(page).removeprefix(f"{self.run_id}:").split(":")[0]
        for action, version in (("page.build", "A"), ("page.build_version_b", "B")):
            build = {**self.scope(self.run_id), "action": action, "inputs": None, "approval_refs": [],
                     "target": {"kind": "page", "id": f"{self.run_id}:{key}:{version}"}}
            for approval_id in self.with_yes(build)["approval_refs"]:
                approval = self.dispatcher.modules["approvals"].read(self.company_id, approval_id)
                if approval["request"]["kind"] != "plan_build" or rows(
                        self.dispatcher.host,
                        "SELECT 1 FROM commands c WHERE c.client_id = %s AND c.run_id = %s AND c.result_state IS DISTINCT FROM 'refused' AND ("
                        "c.command_text::jsonb -> 'approval_refs' @> to_jsonb(%s::text) OR ("
                        "c.command_text::jsonb ->> 'action' = %s AND c.command_text::jsonb -> 'target' ->> 'kind' = 'page' "
                        "AND c.command_text::jsonb -> 'target' ->> 'id' = %s AND c.result_text::jsonb ->> 'observed_at' >= %s))",
                        (self.company_id, self.run_id, approval_id, action, build["target"]["id"], approval["decided_at"])):
                    continue
                return {"state": "refused", "failure_code": "missing_prerequisite", "details": {},
                        "message": f"Nothing was checked. The owner's yes to {action} is there and unused, and that build is not started yet.",
                        "recovery_action": f"Send {action} now, with all its inputs as the owner's yes says them. Nothing has to be looked up "
                                           "first" + ("; promise_id is the page_key when no promise is known." if version == "A" else ".")}
        return None

    def _kept(self, request_key: str) -> Any:
        """What the store holds for a request: (the command, the state of its Result), or None.  A plan build that built
        nothing, and a publish or a winner that did not carry out its yes, are `refused`; one whose job was stopped is `stopped`."""
        kept = rows(self.dispatcher.host, "SELECT command_text, result_state FROM commands WHERE client_id = %s AND request_key = %s",
                    (self.company_id, request_key))
        if not kept:
            return None
        text, state = kept[0]
        action = json.loads(text)["action"]
        if (action, state) == ("finish.promote", "waiting_on_owner"):  # it only handed out the clicks that end the split
            state = "refused"
        # The sandbox answers under a key of its own, so work whose job is over still reads `running` here.
        if state == "running" and action in (*PLAN_BUILDS, "page.publish", "finish.promote"):
            job_id = (self.store.result_of(self.company_id, request_key)["details"] or {}).get("job_id")
            job = job_id and rows(self.dispatcher.host, "SELECT state FROM public.jobs WHERE company_id = %s::uuid AND id = %s::uuid",
                                  (self.company_id, job_id))
            # A publish that carried its yes out never comes this far: with_yes has already passed that used yes over.
            # A winner that was made final has a new revision of its test, and that yes was to the old one.
            over = ("failed",) if action in PLAN_BUILDS else ("done", "failed")
            if job and job[0][0] in (*over, "stopped"):
                state = "stopped" if job[0][0] == "stopped" else "refused"
        return text, state

    def _run_command(self, name: str, inputs: Mapping[str, Any], *, origin: Mapping[str, Any]) -> Dict[str, Any]:
        from ufa.campaign.commands.dispatcher import present_revision, target_of  # type: ignore
        from ufa.core.contracts import records  # type: ignore

        if name == "pages.plan":  # page.build takes null for what a page does not have, and the agent sends the same here
            inputs = {key: value for key, value in inputs.items() if value not in (None, "")}
        if name == "campaign.start" and self.store.get(self.company_id, "campaign", self.run_id):
            self.run_id = self.new_run
        inputs = dict(inputs)
        first = self.build_first(inputs.get("page_key")) if name == "page.check" else None
        if first:
            return first
        asked = digest(self.run_id, name, inputs)
        earlier = {"state": "refused"}
        while earlier and earlier["state"] == "refused":  # a turn that goes on counts from 1 again, and a refused command did nothing
            self.asked[asked] = self.asked.get(asked, 0) + 1
            request_key = "turn:" + digest(*self.turn, asked, self.asked[asked])
            # A turn cut off after the command and before its Result was kept asks again under the same key.
            earlier = self.store.result_of(self.company_id, request_key)
        if earlier and earlier["state"] != "waiting_on_owner":  # this one may have the owner's yes by now
            return earlier
        try:
            wrong = self.model_first(name, inputs) or self.wrong_page(name, inputs)
            if wrong:
                return wrong
            # The engine reads every `request` as an ask for a yes; the one of audiences.propose is the owner's words.
            named = inputs if isinstance(inputs.get("request"), Mapping) else {key: value for key, value in inputs.items() if key != "request"}
            target = ({"kind": "page", "id": inputs["page"]} if "page" in inputs else
                      {"kind": "experiment", "id": inputs["experiment_id"]} if name.startswith("finish.") else target_of(name, self.run_id, named))
            binding = self.binding()
            command = records.new(
                "command", **self.scope(self.run_id), command_id="command:" + digest(request_key), request_key=request_key,
                source_channel="chat", principal={"kind": "agent", "id": "studio-agent"},
                binding_id=binding["binding_id"] if binding else "not-found", action=name, target=target,
                expected_revision=present_revision(self.store, self.company_id, target), inputs=inputs, approval_refs=[],
                origin=dict(origin))
            plain, command = command, self.with_yes(command)
            asked = self.page_questions(command)
            if asked:
                return asked
            if name in PLAN_BUILDS and not command["approval_refs"]:
                return {"state": "refused", "failure_code": "not_authorized", "details": {},
                        "message": f"Nothing is built: there is no unused yes from the owner to this page plan for {name}. A yes works once, "
                                   "for what its card names, and no longer after a Stop.",
                        "recovery_action": f"Ask with approval.ask: kind plan_build, action {name}, object "
                                           f"{self._page_words(name) if name in PAGE_BUILDS else 'this campaign'}, and the plan in plain "
                                           "words. After the owner's yes, send this command again."}
            result = self.store.result_of(self.company_id, command["request_key"]) or self.dispatcher.submit(command)
            if name in PLAN_BUILDS and result["state"] == "running":
                job_id = (result.get("details") or {}).get("job_id")
                job = job_id and rows(self.dispatcher.host, "SELECT state FROM public.jobs WHERE company_id = %s::uuid AND id = %s::uuid",
                                      (self.company_id, job_id))
                if job and job[0][0] == "done":
                    return {"state": "refused", "failure_code": "not_authorized", "details": {},
                            "message": f"Nothing was started: {name} was already built with this yes. A yes works once, "
                                       "and building it again needs a new yes from the owner.",
                            "recovery_action": f"Tell the owner what is built. To send {name} again, ask with approval.ask for a new yes."}
            if result["failure_code"] != "not_authorized" or command is plain or name in PLAN_BUILDS:
                return result
            # The yes was for other words, so it does not count here: the same command without it is a new question.
            key = "turn:" + digest(request_key, command["approval_refs"])
            command = {**plain, "command_id": "command:" + digest(key), "request_key": key}
            asked = self.store.result_of(self.company_id, key) or self.dispatcher.submit(command)
            return asked if asked["state"] == "waiting_on_owner" else result
        except NeedsSandbox:
            return queue_for_sandbox(self.dispatcher, command)
        except (KeyError, records.ContractError) as why:  # the model named the inputs wrongly; it is told and may ask again
            return {"state": "refused", "failure_code": "invalid_input", "details": {},
                    "message": f"The inputs of {name} are not right: {why}", "recovery_action": "Put the inputs right, then ask again."}

    def page_questions(self, command: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
        """What the owner is asked before the yes to a page, so that no yes is given to a page that cannot be written yet."""
        if command["action"] != "approval.ask":
            return None
        request = command["inputs"]["request"]
        page_part = self.dispatcher.modules.get("skill71")
        if (request.get("kind"), request.get("action")) != ("plan_build", "page.build") or not hasattr(page_part, "page_questions"):
            return None
        asked = page_part.page_questions(command["client_id"], command["run_id"])
        return asked and {"state": "refused", "failure_code": asked["code"], "details": asked["details"], "message": asked["message"],
                          "recovery_action": asked["recovery"]}

    def queue_long_work(self, name: str, inputs: Mapping[str, Any], origin: Mapping[str, Any]) -> str:
        """For a command that answers `running` and names no job of its own."""
        return queue_heavy(self.dispatcher.host, self.company_id, self.run_id, name, inputs, origin,
                           request_key="turn:" + digest(*self.turn, self.run_id, name, dict(inputs)))

    def emit(self, event: Mapping[str, Any]) -> Dict[str, Any]:
        """Keep one of the turn's own events as a named event: the engine's card contract has no place for a chat's question."""
        common = {"event_id": event["event_id"], "occurred_at": event["occurred_at"], "origin": event["origin"]}
        run_id = event.get("run_id") or self.run_id
        if event["event_type"] == "card":
            event_type, fields = "question", ("chat_id", "turn_id", "created_at", "kind", "card_kind", "record", "title", "state",
                                              "content", "payload", "pictures", "next_actions")
        else:
            event_type, fields = event["event_type"], ("chat_id", "turn_id", "role", "text", "created_at")
        return emit_event(self.store, "named_event", {**self.scope(run_id), **common, "event_type": event_type,
                                                      "body": {key: event[key] for key in fields}})


def emit_event(store: Any, kind: str, event: Mapping[str, Any]) -> Dict[str, Any]:
    from ufa.core.contracts import records  # type: ignore
    from ufa.core.contracts.interfaces import Conflict  # type: ignore

    try:
        return store.emit(records.new(kind, **event))
    except Conflict:  # the ids are made from what is said, so this is the same event sent again
        return dict(event)


def emit_named(dispatcher: Any, company_id: str, event_type: str, body: Mapping[str, Any], *, run_id: Optional[str] = None,
               origin: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """One named event of the app (an approval asked or decided), kept through the engine's own store."""
    from ufa.core.contracts import records  # type: ignore

    inner = next((value for value in body.values() if isinstance(value, Mapping) and value.get("run_id")), {})
    bridge = EngineBridge(dispatcher, {"company_id": company_id, "run_id": run_id or inner.get("run_id") or "run-none"})
    origin = origin or inner.get("origin") or (inner.get("request") or {}).get("origin")
    return emit_event(dispatcher.store, "named_event", {
        **bridge.scope(bridge.run_id), "event_id": f"{event_type}:{digest(event_type, body)}",
        "occurred_at": records.time_text(dispatcher.now()), "event_type": event_type, "body": dict(body),
        **({"origin": dict(origin)} if origin else {})})


def connect_account(dispatcher: Any, company_id: str, account: Mapping[str, Any]) -> Dict[str, Any]:
    """Keep the company's one account (the engine's binding record) as Convert & Flow itself confirmed it. The same
    account again brings the record up to date; another account is refused, because the campaigns live in this one."""
    from ufa.core.contracts import records, tables, validate  # type: ignore

    store, at = dispatcher.store, records.time_text(dispatcher.now())
    said = {field: " ".join(str(account.get(field) or "").split()) for field in ("location_name", "domain", "timezone", "currency", "preview_host")}
    said["domain"] = re.sub(r"^https?://|[/?#:].*$", "", said["domain"].lower())
    shapes = validate.load("binding.json")["properties"]
    said = {field: value for field, value in said.items() if value and field in shapes and not validate.problems(value, shapes[field], "binding.json")}
    with store.transaction(company_id):
        held = store.find(company_id, "binding")
        kept = next((one for one in held if one["location_id"] == account["location_id"]), None)
        if held and kept is None:
            return {"state": "refused", "message": f"Your campaigns are connected to another Convert & Flow account "
                                                   f"({held[0]['location_name']}). One company has one account, so this one was not linked."}
        # An account that names no time zone or currency gets the engine's own: UTC and USD.
        first = {"client_id": company_id, "workspace_id": company_id, "location_id": account["location_id"],
                 "binding_id": f"binding-{account['location_id']}", "location_name": account["location_id"], "brand_id": company_id,
                 "ad_workspace_id": None, "ad_account_id": None, "channel": None, "domain": None, "page_id": None, "dataset_id": None,
                 "permitted_operations": sorted(tables.actions()), "identity_ref": "funnel-studio", "timezone": "UTC", "currency": "USD"}
        binding = store.put("binding", {"schema_version": records.SCHEMA_VERSION, **(kept or first), **said,
                                        "revision": kept["revision"] + 1 if kept else 1, "last_confirmed_at": at})
    return {"state": "done", "binding_id": binding["binding_id"], "revision": binding["revision"]}


# ---- the parts of one turn ------------------------------------------------------------------------------------
class AgentModel(ModelConnections):
    """F99's connections, with the engine's dotted command names in the form every provider accepts."""

    def turn(self, company_id, role, messages, tools=(), *, max_tokens=65536):
        names = {tool["name"].replace(".", "__"): tool["name"] for tool in tools}
        said = [{**m, "tool_calls": [{**c, "name": c["name"].replace(".", "__")} for c in m["tool_calls"]]}
                if m.get("tool_calls") else m for m in messages]
        answer = super().turn(company_id, role, said, [{**t, "name": t["name"].replace(".", "__")} for t in tools],
                              max_tokens=max_tokens)
        for call in answer.get("tool_calls") or []:
            call["name"] = names.get(call.get("name"), call.get("name"))
        return answer


def chosen_connection(connections: Any) -> Any:
    return next((row for row in connections if row.get("chosen")), connections[0] if len(connections) == 1 else None)


def model_connections(company_id: str, connections: Any, secrets: Any, models: Any = None) -> AgentModel:
    """The company's connections as the app sent them with this one request; nothing of them is kept."""
    if not isinstance(connections, list) or not all(isinstance(row, Mapping) for row in connections):
        raise ConductorError("the request carries no model connection list")
    state = new_state(company_id)
    for row in connections:
        state["connections"][row.get("connection_id")] = {field: row.get(field) for field in CONNECTION_FIELDS}
    chosen = chosen_connection(connections)
    if chosen is not None:
        state["chosen_connection_id"] = chosen.get("connection_id")
        if chosen.get("model"):
            state["models"]["agent"] = chosen["model"]
    state["models"].update(models if isinstance(models, Mapping) else {})
    store = MemoryStore()
    store.save(company_id, state)
    held = dict(secrets) if isinstance(secrets, Mapping) else {}
    return AgentModel(store, secret_reader=held.get, timeout=300)


class TurnStates:
    """The conductor's turn state in `public.turn_states`, so a turn cut off is carried on by the next process."""

    def __init__(self, host: Any, company_id: str) -> None:
        self.host, self.company_id = host, company_id

    def load(self, key: str) -> Optional[Mapping[str, Any]]:
        found = rows(self.host, "SELECT state FROM public.turn_states WHERE company_id = %s::uuid AND state_key = %s",
                     (self.company_id, key))
        if not found:
            return None
        state = found[0][0]
        return json.loads(state) if isinstance(state, str) else state

    def save(self, key: str, state: Mapping[str, Any]) -> None:
        rows(self.host, "INSERT INTO public.turn_states (company_id, state_key, state) VALUES (%s::uuid, %s, %s::jsonb) "
                        "ON CONFLICT (company_id, state_key) DO UPDATE SET state = excluded.state, updated_at = now() RETURNING state_key",
             (self.company_id, key, json.dumps(state)))


def build_turn_deps(request: Mapping[str, Any]) -> Dict[str, Any]:
    """The model, the engine, the event sink, the kept state and the heavy queue of one turn."""
    from engine.api.command import make_dispatcher

    company_id = request.get("company_id") if isinstance(request, Mapping) else None
    if not isinstance(company_id, str) or not company_id:
        raise ConductorError("the turn names no company")
    model = model_connections(company_id, request.get("model_connections"), request.get("secrets"), request.get("models"))
    dispatcher = make_dispatcher(company_id=company_id)
    account = request.get("account") if isinstance(request.get("account"), Mapping) else {}
    dispatcher.host.account = {name: account[name] for name in ACCOUNT_SETTINGS if isinstance(account.get(name), str)}
    bridge = EngineBridge(dispatcher, request)
    return {"model": model, "engine": bridge, "emit": bridge.emit, "state_store": TurnStates(dispatcher.host, company_id),
            "queue_long_work": bridge.queue_long_work}


# ---- the sandbox's entry ----------------------------------------------------------------------------------------
def sign_in_is_over(host: Any) -> bool:
    """Skill 6's own sign-in step, asked alone: it ends with 3 only when the stored token is revoked or expired."""
    folder = host.skill_folder(6)
    return bool(folder) and host.run_child(
        [sys.executable, str(Path(folder) / "tools/seed-ghl-auth.py")],
        optional_settings=("GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN",), timeout_seconds=90)["exit_code"] == 3


def main(argv: Sequence[str]) -> int:
    from engine.api.command import engine_imports, make_dispatcher, pack_root

    argv = list(argv)
    origin = None
    if "--origin" in argv:
        at = argv.index("--origin")
        origin = {"door": "app", "ref": argv[at + 1]}
        del argv[at:at + 2]
    company_id, run_id = argv[argv.index("--client") + 1], argv[argv.index("--run") + 1]
    engine_imports()
    from ufa.campaign.commands import run  # type: ignore

    with tempfile.TemporaryDirectory(prefix="ufa-engine-") as workspace:
        # The runner's working folder is this run's folder: what the engine keeps there goes back to the company's files.
        parts = [value.replace(":", "+") for value in (company_id, run_id)]
        (Path(workspace) / "runs" / parts[0]).mkdir(parents=True)
        (Path(workspace) / "runs" / parts[0] / parts[1]).symlink_to(Path.cwd(), target_is_directory=True)
        host = EngineHost(company_id=company_id, pack_root=pack_root(), workspace=workspace, sandbox=True)

        answers: List[Mapping[str, Any]] = []

        def compose() -> SimpleNamespace:
            made = make_dispatcher(company_id=company_id, host=host)

            def send(command: Mapping[str, Any]) -> Mapping[str, Any]:
                answers.append(made.submit({**command, "origin": origin} if origin else command))
                return answers[-1]

            # This is the app's own engine: its door is this dispatcher, and it hands nothing on to the app.
            here = SimpleNamespace(submit=send, refuse=made.refuse, as_result=lambda command, answer: answer, app_on=lambda *_, **__: False)
            return SimpleNamespace(store=made.store, dispatcher=here, door=here)

        ended = run.main(argv, compose=compose)
        if ended and answers:
            print(answers[-1]["message"], file=sys.stderr)  # the runner makes this the job's reason
        # A command that failed for a reason of its own keeps that reason, also while the sign-in is dead.
        return SIGN_IN_OVER if ended and host.sign_in_refused and sign_in_is_over(host) else ended


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
