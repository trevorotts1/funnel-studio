"""F107-A4: every set of records the engine's own finish code can leave behind for a page's test, and how it reads.

The records in finish_records.json are not written by hand. This program runs the pack's real split and finish
code (ufa/experiments/native_split and ufa/experiments/finish) on the engine's own test stand-ins, through each
ending, and keeps what the store then holds. Both approval readers are tested on that file.

split.finish stores no record unless the stop is confirmed, so each split command here goes in through the pack's
real dispatcher (ufa/campaign/commands), which keeps the command and its result, and those rows are kept too:
`commands`, in the shape of the store's own `commands` table.

    python3 engine/tests/F107/finish_records.py <the engine's 86-ultimate-funnel-ai folder> <its commit> [--write]

Without --write it prints the file's content. test_engine_bridge.py runs it again when UFA_ENGINE_SOURCE names
that folder, and fails when the real code no longer writes what the file holds.
"""
from __future__ import annotations

import contextlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
KINDS = ("experiment", "split_run", "split_finish", "test_finish")
RUNNING, STOPPED, NOT_SETTLED = "running", "stopped", "not settled"


def cases(stack):
    """(name, how it reads, the engine store afterwards), one per ending."""
    import split_fixtures as fx                      # the engine's tests/F42
    import support                                   # the engine's tests/F45
    from ufa.campaign.commands.dispatcher import Dispatcher
    from ufa.core.contracts import records
    from ufa.core.contracts.interfaces import Refusal

    class Killed(BaseException):                     # not an Exception: no code catches it, as when the worker is killed
        pass

    class Test:                                      # World only asks its test to clean up after it
        addCleanup = staticmethod(stack.callback)

    run = {"experiment_id": fx.EXPERIMENT, "page_key": "solo", "page_ids": {"A": "page-1", "B": "page-2"},
           "allocation": "even", "control_traffic": 50, "variant_traffic": 50,
           "route": {"destination_id": "destination-1", "page_key": "solo"}, "started_at": fx.AT,
           "source": "convert_and_flow"}

    def split(action, back="done", *, stopped=None, **build):
        """One split command through the real dispatcher. `back` is the state that must come back, None when the
        worker is killed; `stopped` is what a done answer must say about the split."""
        parts = fx.build(**build)
        try:
            answer = Dispatcher(parts.store, parts.now, modules=[fx.split(parts)]).submit(
                fx.command(action, expected_revision=parts.experiment["revision"]))
        except Killed:
            answer = {"state": None, "details": {}}
        assert (answer["state"], answer["details"].get("stopped")) == (back, stopped), answer
        return parts.store

    def finish(back, *, stopped=None, capture=fx.CAPTURE, **skill06):
        """split.finish of a running even split. With the approved capture stored, Skill 6 is asked to stop it."""
        return split("split.finish", back, stopped=stopped, state="collecting", split_run=dict(run), capture=capture,
                     skill06=fx.FakeSkill06(**skill06))

    def skill06_says(answer):
        """What Skill 6 does with the one stop it is sent: an answer in a state, or an error raised."""
        def handle(child):
            if isinstance(answer, BaseException):
                raise answer
            return records.result_for(child, answer, "Skill 6 answered.", fx.AT, **more.get(answer, {}))
        more = {"refused": {"failure_code": "not_authorized", "recovery_action": "Confirm the account in Skill 6."},
                "done": {"details": {"objects": [{"kind": "page", "id": "page-9"}], "receipt": None, "by_hand": []}}}
        return {"fail_on": {"funnels.split_finish:stop_and_keep": handle}}

    def promote(*states, behavior="done", serve=None, capture=True, **inputs):
        """finish.end, the owner's yes and the decision, then finish.promote once; `states` is what must come back."""
        world = support.World(Test, capture=capture)
        assert world.ready()["state"] == "done"
        if callable(behavior):
            world.skill06.handle = behavior
        else:
            world.skill06.behavior = behavior
        if serve:
            world.serve(serve)
        try:
            answer = world.promote(**inputs)
        except RuntimeError:
            answer = {"state": "the worker died"}
        assert answer["state"] in states, answer
        return world

    def refuse(command):
        raise Refusal("Skill 6 refused the split finish.")

    def die(command):
        raise RuntimeError("the worker died while Skill 6 was stopping the split")

    yield "split.start started the even split", RUNNING, split("split.start", state="planned")
    yield "split.finish stopped the split", STOPPED, finish("done", stopped=True)
    yield "split.finish gave the by-hand step and stored nothing", RUNNING, finish("done", stopped=False, capture=None)
    # Before anything is sent: a refusal, here a test that is not running any more. The split it started still runs.
    yield "split.finish refused before anything was sent", RUNNING, split(
        "split.finish", "refused", state="closed_to_analysis", split_run=dict(run), capture=fx.CAPTURE)
    # Skill 6 was asked to stop the split. split.finish stores a record only when the stop is confirmed, so every
    # other ending is read from the stored command and its result.
    yield "split.finish: Skill 6 refused", RUNNING, finish("refused", **skill06_says("refused"))
    yield "split.finish: Skill 6 handed the stop back as a by-hand step", RUNNING, finish(
        "done", stopped=False, finish_by_hand=["End the split test in the step overview and keep the version."])
    yield "split.finish: Skill 6 gave no answer", NOT_SETTLED, finish("unknown", world="no_answer")
    yield "split.finish: Skill 6 answered failed", NOT_SETTLED, finish("failed", world="refuses")
    yield "split.finish: Skill 6 did not confirm the kept page", NOT_SETTLED, finish("failed", **skill06_says("done"))
    yield "split.finish: an error was raised while Skill 6 was stopping the split", NOT_SETTLED, finish(
        "unknown", **skill06_says(RuntimeError("the connection to Skill 6 broke")))
    yield "split.finish: the worker was killed while Skill 6 was stopping the split", NOT_SETTLED, finish(
        None, **skill06_says(Killed()))

    world = support.World(Test)
    assert world.ready()["state"] == "done"
    yield "finish.end closed the test to analysis", RUNNING, world.store
    yield "finish.promote stopped the split and verified the page", None, promote("done").store
    yield "finish.promote: Skill 6 answered failed", NOT_SETTLED, promote("failed", behavior="refuses").store
    yield "finish.promote: Skill 6 refused", RUNNING, promote("refused", behavior=refuse).store
    yield "finish.promote: no approved capture, by-hand steps given and nothing stored", RUNNING, promote(
        "waiting_on_owner", capture=False).store
    yield "finish.promote: the worker died while the stop was being sent", NOT_SETTLED, promote(
        "the worker died", behavior=die).store
    yield "finish.promote: Skill 6 gave no answer", NOT_SETTLED, promote("unknown", behavior="unknown").store
    yield "finish.promote: Skill 6 handed the stop to the owner by hand", NOT_SETTLED, promote(
        "waiting_on_owner", behavior="by_hand").store
    yield "finish.promote: the split was stopped but the page did not read back", NOT_SETTLED, promote(
        "failed", serve="A").store
    yield "finish.promote: Skill 6 did not confirm the kept page", NOT_SETTLED, promote(
        "failed", behavior="done_no_kept").store
    yield "finish.promote: the owner's by-hand stop did not read back", NOT_SETTLED, promote(
        "failed", serve="A", operator_confirmed=True).store

    world = promote("unknown", behavior="unknown")
    retry = world.promote(command_id="command-3", request_key="request-3")
    assert retry["state"] == "done", retry
    yield "finish.promote: no answer, then the live page settled it", None, world.store


def build(engine, commit):
    for folder in (engine, engine / "tests" / "F42", engine / "tests" / "F45"):
        sys.path.insert(0, str(folder))
    found = []
    with contextlib.ExitStack() as stack:
        for name, reads, store in cases(stack):
            records = [{"kind": kind, "record": record} for kind in KINDS
                       for record in store.find("client-a", kind, run_id="run-a")]
            # The stand-in store keeps its command log in the order it was written; the real table numbers it (seq).
            commands = [{"client_id": client_id, "request_key": key, "seq": seq, "run_id": json.loads(kept["command"])["run_id"],
                         "command_text": kept["command"], "result_text": kept["result"],
                         "result_state": json.loads(kept["result"])["state"] if kept["result"] else None}
                        for seq, ((client_id, key), kept) in enumerate(store._state["commands"].items(), 1)]
            # A promoted test is over: its experiment is verified and no test is open on the page any more.
            promoted = any(row["kind"] == "experiment" and row["record"]["state"] == "verified" for row in records)
            reads = reads or (STOPPED if promoted else "the promotion did not verify")
            found.append({"name": name, "reads": reads, "records": records, "commands": commands})
    return {"engine_commit": commit, "company_id": "client-a", "location_id": "location-a", "run_id": "run-a",
            "page_key": "solo", "cases": found}


if __name__ == "__main__":
    text = json.dumps(build(Path(sys.argv[1]).resolve(), sys.argv[2]), indent=1, sort_keys=True) + "\n"
    if "--write" in sys.argv:
        (HERE / "finish_records.json").write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)
