#!/usr/bin/env python3
"""F95 check for one pinned pack: verify it, unpack it outside the repository, and run the pack's
own store tests through the cloud connection against the throwaway database.

Engine-pin.yml runs this with the real pinned pack and a throwaway PostgreSQL.
F95's own offline tests run the same script with a synthetic stand-in pack and
the fake driver (fakepg).  When the real engine store is present, a fixed-company
wall test also runs through the engine's own Store: two companies write and
read at the same time and never see each other's records.
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
import re
import shutil
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Optional

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
for _path in (str(REPO_ROOT), str(HERE)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from engine import fetch_pack  # noqa: E402


def _is_real_engine(engine_dir: Path) -> bool:
    return (engine_dir / "ufa" / "core" / "store" / "__init__.py").is_file() and (
        engine_dir / "ufa" / "core" / "contracts" / "stand_ins.py"
    ).is_file()


def _install_engine(engine_dir: Path):
    if str(engine_dir) not in sys.path:
        sys.path.insert(0, str(engine_dir))
    store_module = importlib.import_module("ufa.core.store")
    from engine.host.store_conn import install_cloud_dialect

    install_cloud_dialect(store_module)
    return store_module


def _run_pack_store_tests(tests_dir: Path) -> unittest.result.TestResult:
    loader = unittest.TestLoader()
    suite = loader.discover(str(tests_dir), pattern="test_*.py", top_level_dir=str(tests_dir))
    runner = unittest.TextTestRunner(verbosity=2)
    return runner.run(suite)


def _run_engine_wall(schema: str, cloud_fixture) -> None:
    """The wall test, run through the pinned engine's own Store with fixed-company cloud connections."""
    from ufa.core.contracts import contract_tests, stand_ins

    store_module = importlib.import_module("ufa.core.store")
    Store = store_module.Store
    from engine.host.store_conn import CloudStoreConnector, CloudStoreHost

    worker_dsn = os.environ.get("UFA_CLOUD_TEST_DSN") or "fake://worker"
    driver = cloud_fixture._driver()

    def host_for(company: Optional[str]) -> CloudStoreHost:
        connector = CloudStoreConnector(
            worker_dsn, schema=schema, company_id=company, dynamic_company=False, driver=driver, connect_timeout=10,
        )
        return CloudStoreHost(connector=connector)

    store_a = Store(host=host_for("company-a"), now=stand_ins.Clock())
    store_b = Store(host=host_for("company-b"), now=stand_ins.Clock())
    campaign_a = contract_tests.example("campaign", client_id="company-a")
    campaign_b = contract_tests.example("campaign", client_id="company-b")
    store_a.put("campaign", campaign_a)
    store_b.put("campaign", campaign_b)
    assert store_a.get("company-a", "campaign", "run-a") == campaign_a
    assert store_b.get("company-b", "campaign", "run-a") == campaign_b
    assert store_a.get("company-b", "campaign", "run-a") is None, "company A read company B's campaign"
    assert store_b.get("company-a", "campaign", "run-a") is None, "company B read company A's campaign"
    assert store_a.find("company-b", "campaign") == [], "company A listed company B's campaigns"
    assert store_b.find("company-a", "campaign") == [], "company B listed company A's campaigns"

    event_a = contract_tests.example("step_event", client_id="company-a", event_id="event-a")
    event_b = contract_tests.example("step_event", client_id="company-b", event_id="event-b")
    store_a.emit(event_a)
    store_b.emit(event_b)
    assert store_a.events("company-a", "run-a") == [event_a]
    assert store_b.events("company-b", "run-a") == [event_b]
    assert store_a.events("company-b", "run-a") == [], "company A read company B's events"

    cross = contract_tests.example("campaign", client_id="company-b", run_id="run-cross")
    refused = False
    try:
        store_a.put("campaign", cross)
    except Exception:
        refused = True
    assert refused, "company A wrote a campaign named for company B"
    assert store_b.get("company-b", "campaign", "run-cross") is None, "a refused cross write left a row"

    raw_a = host_for("company-a").store_connection()
    try:
        rows = raw_a.execute("SELECT COUNT(*) FROM records WHERE client_id = %s", ("company-b",)).fetchone()[0]
        assert rows == 0, "company A's connection read company B's records directly"
    finally:
        raw_a.close()

    none = cloud_fixture.no_company_connection(schema)
    try:
        for table in ("records", "events", "jobs", "leases", "commands"):
            count = none.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            assert count == 0, f"a worker connection with no company read {count} rows from {table}"
    finally:
        none.close()

    # Two companies using the engine at the same time: each writes and reads only its own revision.
    barrier = threading.Barrier(2)
    errors = []

    def write_and_read(company: str, revision: int) -> None:
        try:
            store = Store(host=host_for(company), now=stand_ins.Clock())
            record = contract_tests.example("campaign", client_id=company, revision=revision, offer_revision=revision)
            barrier.wait(10)
            store.put("campaign", record)
            got = store.get(company, "campaign", "run-a")
            assert got == record, f"{company} did not read back its own revision"
            other = "company-b" if company == "company-a" else "company-a"
            assert store.get(other, "campaign", "run-a") != record, f"{company} saw the other company's revision"
        except BaseException as exc:  # reported by the main thread below
            errors.append(exc)

    threads = [
        threading.Thread(target=write_and_read, args=("company-a", 2), daemon=True),
        threading.Thread(target=write_and_read, args=("company-b", 2), daemon=True),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    assert not any(thread.is_alive() for thread in threads), "a company's engine call hung"
    assert not errors, f"concurrent two-company engine calls failed: {errors[0]!r}"


def _check_link_builder(engine_dir: Path) -> None:
    """F108-A4: no ad link, split test or redirect points at the app's address. The pinned engine's one
    link builder must be there, name no address or app setting, and hand out only each page's own address."""
    source = (engine_dir / "ufa" / "campaign" / "routes" / "rules.py").read_text(encoding="utf-8")
    assert "def links_for(" in source, "the pack has no link builder"
    found = re.search(r"https?://|APP_ADDRESS|APP_URL|STUDIO|environ|getenv", source)
    assert found is None, f"the link builder names an address or a setting: {found and found.group(0)}"

    from ufa.campaign.routes import rules
    from ufa.core.contracts import contract_tests

    destination = contract_tests.example("destination")
    pages = {page["page_key"]: page["address"] for page in destination["pages"]}
    links = rules.links_for(destination)
    assert links, "the link builder made no link"
    for link in links:
        own = pages[link["page_key"]]
        assert link["address"] in (own, f"{own}?aud={link['audience_tag']}"), f"a link leaves its page's own address: {link}"


def _run_app_join(schema: str, cloud_fixture) -> None:
    """The pinned engine's app composition stands on this host: its store, its commands and its approvals."""
    from engine.host.approvals import CloudApprovals, CloudApprovalsModule, MemoryApprovalStore
    from engine.host.store_conn import CloudStoreConnector, CloudStoreHost
    from ufa.adapters.approvals.adapter import plan_sha256
    from ufa.core.contracts import contract_tests, stand_ins
    from ufa.studio.composition import compose

    company, clock = "company-a", stand_ins.Clock()
    host = CloudStoreHost(connector=CloudStoreConnector(
        os.environ.get("UFA_CLOUD_TEST_DSN") or "fake://worker", schema=schema, company_id=company,
        dynamic_company=False, driver=cloud_fixture._driver(), connect_timeout=10,
    ), base_host=SimpleNamespace(send_event=lambda event: {"state": "sent", "line": "Stored."}))
    records_store = MemoryApprovalStore(now=clock)
    bridge = CloudApprovalsModule(CloudApprovals(records_store, now=clock), now=clock)
    engine = compose(host, now=clock, approvals=bridge)
    assert type(engine).__module__ == "ufa.campaign.composition.engine", "the pack has only the small stand-in engine"
    assert engine.skill44.authority.approvals is bridge, "Skill 44 does not ask the Funnel Studio approval"

    scope = {"client_id": company, "run_id": "run-a"}
    read = contract_tests.example("command", action="page.block_map", inputs={"page": "run-a:solo"},
                                  target={"kind": "page", "id": "run-a:solo"}, command_id="join-1",
                                  request_key="join-1", **scope)
    answer = engine.dispatcher.submit(read)
    assert answer["state"] == "refused" and answer["failure_code"] != "unsupported", f"page.block_map answered {answer}"

    request = {
        "kind": "plan_build", "action": "follow_up.draft", "object": {"kind": "campaign", "id": "run-a"},
        "plan": "Draft the follow-up.", "audience": "Solo owners", "amount": None, "expires_at": "2099-01-01T00:00:00Z",
        "undo": "The draft is removed.", "plan_answers": {"publish": "DRAFT", "reentry": "ONCE"},
    }
    ask = contract_tests.example("command", action="approval.ask", inputs={"request": request},
                                 target=request["object"], command_id="join-2", request_key="join-2",
                                 expected_revision=2, **scope)  # the wall check above left this campaign at revision 2
    asked = engine.dispatcher.submit(ask)
    assert asked["state"] == "done", f"approval.ask answered {asked}"
    approval_id = asked["details"]["approval_id"]
    records_store.decide(company, approval_id, "approved", {"kind": "owner", "id": "owner-a"},
                         "2026-01-01T00:00:00Z", "app")
    yes = bridge.read_for_write_gate(company, "run-a", approval_id)
    assert yes["plan_sha256"] == plan_sha256(company, ask["location_id"], "run-a", request), "the yes is bound to another plan"
    assert yes["scope"] == ["publish:DRAFT", "reentry:ONCE"], yes["scope"]


def run(pin_path: Path, source: Optional[str], *, fake: bool, dsn: Optional[str], admin_dsn: Optional[str]) -> int:
    os.environ["UFA_STORE_TEST_DB"] = "cloud"
    if fake:
        os.environ["UFA_CLOUD_TEST_FAKE"] = "1"
        os.environ.setdefault("UFA_CLOUD_TEST_DSN", "fake://worker")
    else:
        os.environ.pop("UFA_CLOUD_TEST_FAKE", None)
        if dsn:
            os.environ["UFA_CLOUD_TEST_DSN"] = dsn
        if admin_dsn:
            os.environ["UFA_CLOUD_TEST_ADMIN_DSN"] = admin_dsn
    if not fake and not os.environ.get("UFA_CLOUD_TEST_DSN"):
        print("pack_checks: error: no throwaway database address (set UFA_CLOUD_TEST_DSN or pass --fake)", file=sys.stderr)
        return 2

    result = fetch_pack.fetch_pack(pin_path, dest=None, source=source)
    root = Path(result["root"])
    engine_dir = root / "86-ultimate-funnel-ai"
    tests_dir = engine_dir / "tests" / "F04"
    real_engine = _is_real_engine(engine_dir)
    summary = {
        "root": str(root), "version": result["version"], "commit": result["commit"],
        "sha256": result["sha256"], "real_engine": real_engine,
    }
    try:
        if real_engine:
            _install_engine(engine_dir)
        else:
            if str(engine_dir) not in sys.path:
                sys.path.insert(0, str(engine_dir))
        import cloud_fixture  # after the environment is set, so DATABASE is "cloud"

        sys.modules["store_fixture"] = cloud_fixture
        if not tests_dir.is_dir():
            print(f"pack_checks: error: the pack has no tests/F04 folder at {tests_dir}", file=sys.stderr)
            return 1
        test_result = _run_pack_store_tests(tests_dir)
        summary.update({"tests_run": test_result.testsRun, "failures": len(test_result.failures), "errors": len(test_result.errors)})
        ok = test_result.wasSuccessful()
        if not fake:
            _check_link_builder(engine_dir)
            summary["link_builder"] = True
        if real_engine:
            schema = cloud_fixture.new_path()
            _run_engine_wall(schema, cloud_fixture)
            summary["engine_wall"] = True
            _run_app_join(schema, cloud_fixture)
            summary["app_join"] = True
        print(json.dumps(summary, sort_keys=True))
        return 0 if ok else 1
    except Exception as exc:
        print(f"pack_checks: error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    finally:
        if root.parent.name.startswith("ufa-pack-"):
            shutil.rmtree(root.parent, ignore_errors=True)


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description="Verify the pinned pack and run its store tests through the cloud connection.")
    parser.add_argument("--pin", default=str(REPO_ROOT / "engine" / "pin.json"))
    parser.add_argument("--source", default=None, help="archive path or URL (default: the release asset or UFA_PACK_SOURCE)")
    parser.add_argument("--dsn", default=None, help="worker PostgreSQL address for the throwaway database")
    parser.add_argument("--admin-dsn", default=None, help="throwaway database owner address for test schemas")
    parser.add_argument("--fake", action="store_true", help="use the offline fake driver instead of PostgreSQL")
    args = parser.parse_args(argv)
    source = args.source or os.environ.get("UFA_PACK_SOURCE")
    try:
        return run(Path(args.pin), source, fake=args.fake, dsn=args.dsn, admin_dsn=args.admin_dsn)
    except fetch_pack.PackError as exc:
        print(f"pack_checks: error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
