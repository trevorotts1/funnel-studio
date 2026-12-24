"""F107 approval tests: standard library only, memory stores, stand-in passes, no network."""
from __future__ import annotations

import copy
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.approvals import (  # noqa: E402
    ApprovalError,
    CloudApprovals,
    MemoryApprovalStore,
    MemoryPassVerifier,
    MemoryPublishSource,
    approval_display,
    time_text,
)

APP = "https://app.example.test"
COMPANY_A = "company_demo_a"
COMPANY_B = "company_demo_b"
OWNER_A = "owner_demo_a"
MEMBER_A = "member_demo_a"
OWNER_B = "owner_demo_b"
SUPPORT_A = "support_demo_a"
LOCATION = "location_demo"
RUN = "run_demo_1"
T0 = datetime(2026, 12, 23, 12, 0, 0, tzinfo=timezone.utc)


class Clock:
    def __init__(self, moment=T0):
        self.moment = moment

    def __call__(self):
        return self.moment


def plan_request(**patch):
    request = {
        "kind": "plan_build",
        "action": "campaign.build",
        "object": {"kind": "campaign", "id": RUN},
        "plan": "Build the campaign for solo owners.",
        "audience": "Solo owners",
        "amount": None,
        "expires_at": "2026-12-23T14:30:00Z",
        "undo": "No page has gone live; the draft stays as it is.",
    }
    request.update(patch)
    return request


def publish_request(**patch):
    request = {
        "kind": "publish",
        "action": "page.publish",
        "object": {"kind": "page", "id": "run_demo_1:solo:A", "revision": 3},
        "plan": "Publish the page for solo owners, both versions, with an even split.",
        "audience": "Solo owners who clicked the ad",
        "amount": None,
        "expires_at": "2026-12-23T14:30:00Z",
        "undo": "The page goes back to a draft and the live page is restored.",
    }
    request.update(patch)
    return request


def stored_pages():
    return [
        {
            "page_id": "run_demo_1:solo",
            "page_name": "Solo owners page",
            "address": "https://www.example.com/solo",
            "split": "Even split, 50 percent each",
            "versions": [
                {
                    "version": "A",
                    "version_name": "Version A",
                    "look": "passed",
                    "look_lines": [],
                    "narrow_picture_ref": "media_page_a_phone",
                    "wide_picture_ref": "media_page_a_desktop",
                    "measured_checks": [
                        {"check_name": "Page checks", "passed": True, "detail": None},
                        {"check_name": "Contrast", "passed": True, "detail": None},
                    ],
                },
                {
                    "version": "B",
                    "version_name": "Version B",
                    "look": "round 2 of 3",
                    "look_lines": ["Second look passed after one repair."],
                    "narrow_picture_ref": "media_page_b_phone",
                    "wide_picture_ref": "media_page_b_desktop",
                    "measured_checks": [{"check_name": "Page checks", "passed": True, "detail": None}],
                },
            ],
        },
        {
            "page_id": "run_demo_1:main",
            "page_name": "Main page",
            "address": "https://www.example.com/class",
            "split": None,
            "versions": [
                {
                    "version": "A",
                    "version_name": "Version A",
                    "look": "passed",
                    "look_lines": [],
                    "narrow_picture_ref": None,
                    "wide_picture_ref": None,
                    "measured_checks": [],
                }
            ],
        },
    ]


def make_pass(pass_id, owner=OWNER_A, company=COMPANY_A, issued=T0, box="box_a"):
    return {
        "company_id": company,
        "owner_id": owner,
        "pass_id": pass_id,
        "issued_at": time_text(issued),
        "expires_at": time_text(issued + timedelta(seconds=60)),
        "audience": APP,
        "box_id": box,
        "signature": f"sig_{pass_id}",
    }


def build_world(with_pages=True):
    clock = Clock()
    store = MemoryApprovalStore(now=clock)
    source = MemoryPublishSource()
    if with_pages:
        source.seed(COMPANY_A, LOCATION, RUN, stored_pages())
        source.seed(COMPANY_B, LOCATION, RUN, stored_pages())
    pass_verifier = MemoryPassVerifier(audience=APP)
    owners = {(COMPANY_A, OWNER_A), (COMPANY_B, OWNER_B)}
    runs = []

    def action_runner(record):
        runs.append(record)

    service = CloudApprovals(
        store,
        publish_source=source,
        action_runner=action_runner,
        pass_verifier=pass_verifier,
        is_owner=lambda company, user: (company, user) in owners,
        now=clock,
    )
    return clock, store, source, pass_verifier, runs, service


class ApprovalRecordsTests(unittest.TestCase):
    # ---- F107-A1 ---------------------------------------------------------------------------------
    def test_f107_a1_one_request_makes_one_record_and_one_waiting_row(self):
        clock, store, _source, _verifier, _runs, service = build_world()
        record = service.ask(
            COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_demo_1",
        )
        self.assertEqual(record["approval_id"], "approval_demo_1")
        self.assertEqual(record["status"], "pending")
        self.assertIsNone(record["decided_by"])
        self.assertIsNone(record["decided_at"])
        self.assertIsNone(record["decided_in"])
        self.assertEqual(record["company_id"], COMPANY_A)
        self.assertEqual(record["publish_detail"], {"pages": [stored_pages()[0]]})
        self.assertEqual(len(service.list_all(COMPANY_A)), 1)
        waiting = service.waiting_on_you(COMPANY_A)
        self.assertEqual(len(waiting), 1)
        self.assertEqual(waiting[0]["approval_id"], "approval_demo_1")
        self.assertEqual(waiting[0]["status"], "pending")
        self.assertEqual(waiting[0]["request"], publish_request())
        self.assertEqual(waiting[0]["created_at"], "2026-12-23T12:00:00Z")

        # Same request again: same record, no second waiting row.
        again = service.ask(COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_demo_1")
        self.assertEqual(again, record)
        self.assertEqual(len(store.list_all(COMPANY_A)), 1)
        self.assertEqual(len(service.waiting_on_you(COMPANY_A)), 1)

        # A request key names one approval id: asking twice makes one record.
        first = service.ask(COMPANY_A, LOCATION, RUN, plan_request(), request_key="plan-req-1")
        second = service.ask(COMPANY_A, LOCATION, RUN, plan_request(), request_key="plan-req-1")
        self.assertTrue(first["approval_id"].startswith("apr_"))
        self.assertEqual(second["approval_id"], first["approval_id"])
        self.assertEqual(len(service.list_all(COMPANY_A)), 2)
        self.assertEqual(len(service.waiting_on_you(COMPANY_A)), 2)

        # Changed content under the same id is a conflict and writes nothing.
        with self.assertRaises(ApprovalError) as caught:
            service.ask(
                COMPANY_A, LOCATION, RUN, publish_request(plan="A different plan under the same approval id."),
                approval_id="approval_demo_1",
            )
        self.assertEqual((caught.exception.code, caught.exception.status), ("conflict", 409))
        self.assertEqual(len(store.list_all(COMPANY_A)), 2)
        self.assertEqual(len(service.waiting_on_you(COMPANY_A)), 2)

        # Support cannot ask; company B never sees company A's rows.
        with self.assertRaises(ApprovalError) as refused:
            service.ask(COMPANY_A, LOCATION, RUN, plan_request(), request_key="support-ask", actor_kind="support")
        self.assertEqual((refused.exception.code, refused.exception.status), ("not_allowed", 403))
        self.assertEqual(service.list_all(COMPANY_B), [])
        self.assertEqual(service.waiting_on_you(COMPANY_B), [])

        # An expired request or a bad amount is refused and writes nothing.
        with self.assertRaises(ApprovalError) as expired:
            service.ask(COMPANY_A, LOCATION, RUN, publish_request(expires_at="2026-12-23T11:59:59Z"), approval_id="approval_expired")
        self.assertEqual((expired.exception.code, expired.exception.status), ("approval_expired", 400))
        with self.assertRaises(ApprovalError) as bad_amount:
            service.ask(
                COMPANY_A, LOCATION, RUN, plan_request(amount={"amount_minor": 500, "currency": "USD"}),
                approval_id="approval_bad_amount",
            )
        self.assertEqual((bad_amount.exception.code, bad_amount.exception.status), ("bad_request", 400))
        self.assertIsNone(store.get(COMPANY_A, "approval_expired"))
        self.assertIsNone(store.get(COMPANY_A, "approval_bad_amount"))
        clock.moment = T0 + timedelta(seconds=1)

    # ---- F107-A2 ---------------------------------------------------------------------------------
    def test_f107_a2_app_then_mirror_second_gets_first_and_action_runs_once(self):
        clock, store, _source, verifier, runs, service = build_world()
        service.ask(COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_demo_1")

        first = service.decide(COMPANY_A, "approval_demo_1", "approve", {"kind": "owner", "id": OWNER_A})
        self.assertFalse(first.replayed)
        self.assertTrue(first.action_ran)
        self.assertEqual(first.approval["status"], "approved")
        self.assertEqual(first.approval["decided_by"], {"kind": "owner", "id": OWNER_A})
        self.assertEqual(first.approval["decided_at"], "2026-12-23T12:00:00Z")
        self.assertEqual(first.approval["decided_in"], "app")
        self.assertEqual(len(runs), 1)
        self.assertEqual(service.waiting_on_you(COMPANY_A), [])

        # Decided again from the app with another choice: the first decision comes back.
        clock.moment = T0 + timedelta(seconds=20)
        again = service.decide(COMPANY_A, "approval_demo_1", "decline", {"kind": "owner", "id": OWNER_A})
        self.assertTrue(again.replayed)
        self.assertFalse(again.action_ran)
        self.assertEqual(again.approval, first.approval)
        self.assertEqual(len(runs), 1)

        # Decided from the mirror with a fresh pass: same first decision back.
        clock.moment = T0 + timedelta(seconds=30)
        pass_value = verifier.add_pass(make_pass("pass_mirror_1", issued=clock.moment))
        mirror = service.mirror_decide(COMPANY_A, "approval_demo_1", "decline", pass_value, request_key="mirror-key-1")
        self.assertTrue(mirror.replayed)
        self.assertEqual(mirror.approval, first.approval)
        self.assertEqual(mirror.approval["decided_in"], "app")
        self.assertEqual(len(runs), 1, "the approved action still ran once")
        self.assertEqual(store.get(COMPANY_A, "approval_demo_1")["status"], "approved")

        # The same pass again is refused: every decision needs a fresh pass.
        with self.assertRaises(ApprovalError) as reused:
            service.mirror_decide(COMPANY_A, "approval_demo_1", "approve", pass_value)
        self.assertEqual((reused.exception.code, reused.exception.status), ("pass_used", 409))
        self.assertEqual(len(runs), 1)

    def test_f107_a2_mirror_then_app_and_decline_runs_no_action(self):
        clock, _store, _source, verifier, runs, service = build_world()
        service.ask(COMPANY_A, LOCATION, RUN, plan_request(), approval_id="approval_mirror_first")
        pass_value = verifier.add_pass(make_pass("pass_mirror_2", issued=clock.moment))
        mirror = service.mirror_decide(COMPANY_A, "approval_mirror_first", "approve", pass_value, request_key="mirror-key-2")
        self.assertFalse(mirror.replayed)
        self.assertTrue(mirror.action_ran)
        self.assertEqual(mirror.approval["status"], "approved")
        self.assertEqual(mirror.approval["decided_in"], "command_center")
        self.assertEqual(len(runs), 1)

        app = service.decide(COMPANY_A, "approval_mirror_first", "decline", {"kind": "owner", "id": OWNER_A})
        self.assertTrue(app.replayed)
        self.assertFalse(app.action_ran)
        self.assertEqual(app.approval, mirror.approval)
        self.assertEqual(len(runs), 1)

        service.ask(COMPANY_A, LOCATION, RUN, plan_request(), approval_id="approval_declined")
        decline_pass = verifier.add_pass(make_pass("pass_mirror_3", issued=clock.moment))
        declined = service.mirror_decide(COMPANY_A, "approval_declined", "decline", decline_pass)
        self.assertEqual(declined.approval["status"], "changes_requested")
        self.assertFalse(declined.action_ran)
        self.assertEqual(len(runs), 1)
        app_after = service.decide(COMPANY_A, "approval_declined", "approve", {"kind": "owner", "id": OWNER_A})
        self.assertTrue(app_after.replayed)
        self.assertEqual(app_after.approval["status"], "changes_requested")
        self.assertEqual(len(runs), 1)

    def test_f107_a2_two_decisions_at_once_have_one_winner_and_one_action(self):
        _clock, _store, _source, _verifier, runs, service = build_world()
        service.ask(COMPANY_A, LOCATION, RUN, plan_request(), approval_id="approval_race")
        start = threading.Barrier(2)

        def decide_once(decided_in):
            start.wait(timeout=5)
            return service.decide(
                COMPANY_A, "approval_race", "approve", {"kind": "owner", "id": OWNER_A}, decided_in=decided_in,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(decide_once, ["app", "command_center"]))
        self.assertEqual(sorted(result.replayed for result in results), [False, True])
        self.assertEqual(len(runs), 1)
        self.assertEqual(service.read(COMPANY_A, "approval_race")["status"], "approved")

    # ---- F107-A3 ---------------------------------------------------------------------------------
    def test_f107_a3_member_support_agent_worker_refused_and_only_owner_decides(self):
        clock, store, _source, verifier, runs, service = build_world()
        service.ask(COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_demo_1")
        for kind, actor_id in (
            ("member", MEMBER_A), ("support", SUPPORT_A), ("agent", "agent_demo"), ("worker", "worker_demo"),
        ):
            with self.assertRaises(ApprovalError) as caught:
                service.decide(COMPANY_A, "approval_demo_1", "approve", {"kind": kind, "id": actor_id})
            self.assertEqual((caught.exception.code, caught.exception.status), ("owner_only", 403))
        self.assertEqual(runs, [])
        self.assertEqual(store.get(COMPANY_A, "approval_demo_1")["status"], "pending")
        self.assertEqual(len(service.waiting_on_you(COMPANY_A)), 1)

        # An owner id that is not this company's owner membership is refused too.
        with self.assertRaises(ApprovalError) as stranger:
            service.decide(COMPANY_A, "approval_demo_1", "approve", {"kind": "owner", "id": OWNER_B})
        self.assertEqual((stranger.exception.code, stranger.exception.status), ("owner_only", 403))

        # A pass for a member is refused; late, changed and replayed passes are refused.
        member_pass = verifier.add_pass(make_pass("pass_member", owner=MEMBER_A, issued=clock.moment))
        with self.assertRaises(ApprovalError) as member:
            service.mirror_decide(COMPANY_A, "approval_demo_1", "approve", member_pass)
        self.assertEqual((member.exception.code, member.exception.status), ("owner_only", 403))

        late_clock = T0 + timedelta(seconds=61)
        late_pass = verifier.add_pass(make_pass("pass_late", issued=T0))
        clock.moment = late_clock
        with self.assertRaises(ApprovalError) as late:
            service.mirror_decide(COMPANY_A, "approval_demo_1", "approve", late_pass)
        self.assertEqual((late.exception.code, late.exception.status), ("pass_late", 401))

        clock.moment = T0
        good = verifier.add_pass(make_pass("pass_changed", issued=T0))
        changed = copy.deepcopy(good)
        changed["signature"] = "sig_other"
        with self.assertRaises(ApprovalError) as wrong_sig:
            service.mirror_decide(COMPANY_A, "approval_demo_1", "approve", changed)
        self.assertEqual((wrong_sig.exception.code, wrong_sig.exception.status), ("pass_wrong_signature", 401))

        pass_b = verifier.add_pass(make_pass("pass_company_b", owner=OWNER_B, company=COMPANY_B, issued=T0, box="box_b"))
        with self.assertRaises(ApprovalError) as wrong_company:
            service.mirror_decide(COMPANY_A, "approval_demo_1", "approve", pass_b)
        self.assertEqual((wrong_company.exception.code, wrong_company.exception.status), ("wrong_company", 403))

        self.assertEqual(store.get(COMPANY_A, "approval_demo_1")["status"], "pending")
        self.assertEqual(runs, [])

    def test_f107_a3_database_wall_keeps_worker_out_of_decisions(self):
        sql = (REPO_ROOT / "supabase" / "migrations" / "0002_walls.sql").read_text(encoding="utf-8")
        self.assertIn(
            "create policy approvals_owner_decide on public.approvals for update to authenticated "
            "using (company_id = public.app_company_id() and public.app_role() = 'owner')",
            sql,
        )
        self.assertIn(
            "create policy approvals_worker_ask on public.approvals for insert to worker with check "
            "(company_id = public.worker_company_id() and status = 'pending' "
            "and decided_by is null and decided_at is null and decided_in is null)",
            sql,
        )
        self.assertIn("grant select, insert on public.approvals to worker;", sql)
        self.assertNotIn("create policy approvals_worker_update", sql)
        self.assertNotIn("update on public.approvals to worker", sql)

    # ---- F107-A4 ---------------------------------------------------------------------------------
    def test_f107_a4_publish_detail_and_shown_words_come_from_stored_records(self):
        _clock, store, source, _verifier, _runs, service = build_world()
        stored = stored_pages()
        record = service.ask(COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_publish")
        self.assertEqual(record["publish_detail"], {"pages": [stored[0]]})

        # The engine reads the frozen shape (client id, no publish detail); the
        # detail and the shown words come from the stored approval record alone.
        engine_record = service.read(COMPANY_A, "approval_publish")
        self.assertEqual(engine_record["client_id"], COMPANY_A)
        self.assertEqual(engine_record["approval_id"], "approval_publish")
        self.assertNotIn("company_id", engine_record)
        self.assertNotIn("publish_detail", engine_record)
        self.assertEqual(service.detail(COMPANY_A, "approval_publish"), {"pages": [stored[0]]})
        display = service.display(COMPANY_A, "approval_publish")
        self.assertEqual(display["pages"], [stored[0]])
        self.assertEqual(display["target"], "page run_demo_1:solo:A, revision 3")
        self.assertIn(
            "Goes live: Solo owners page (run_demo_1:solo) at https://www.example.com/solo. "
            "Split: Even split, 50 percent each.",
            display["goes_live"],
        )
        self.assertIn(
            "Version B (Version B): Look: round 2 of 3 - Second look passed after one repair.",
            display["goes_live"],
        )
        self.assertIn("Pictures: phone media_page_b_phone, desktop media_page_b_desktop.", display["goes_live"])
        self.assertIn("Check Contrast: Passed.", display["goes_live"])
        self.assertEqual(approval_display(record), display)

        # Changing the source later changes nothing stored or shown.
        later_pages = stored_pages()
        later_pages[0]["address"] = "https://www.example.com/changed"
        source.seed(COMPANY_A, LOCATION, RUN, later_pages)
        self.assertEqual(service.detail(COMPANY_A, "approval_publish"), {"pages": [stored[0]]})
        self.assertEqual(service.display(COMPANY_A, "approval_publish")["pages"], [stored[0]])

        # A caller cannot supply publish_detail; missing or malformed stored pages refuse the ask.
        with self.assertRaises(ApprovalError) as extra:
            service.ask(
                COMPANY_A, LOCATION, RUN, publish_request(publish_detail={"pages": stored}),
                approval_id="approval_claimed_detail",
            )
        self.assertEqual((extra.exception.code, extra.exception.status), ("bad_request", 400))

        _clock2, store2, source2, _verifier2, _runs2, service2 = build_world(with_pages=False)
        with self.assertRaises(ApprovalError) as missing:
            service2.ask(COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_missing_records")
        self.assertEqual((missing.exception.code, missing.exception.status), ("publish_records_missing", 409))
        bad_pages = stored_pages()
        bad_pages[0]["address"] = "not-an-address"
        source2.seed(COMPANY_A, LOCATION, RUN, bad_pages)
        with self.assertRaises(ApprovalError) as bad:
            service2.ask(COMPANY_A, LOCATION, RUN, publish_request(), approval_id="approval_bad_records")
        self.assertEqual((bad.exception.code, bad.exception.status), ("publish_records_missing", 409))
        self.assertEqual(store2.list_all(COMPANY_A), [])
        self.assertEqual(store2.list_waiting(COMPANY_A), [])

        # A non-publish approval carries no publish detail and shows none.
        plan = service.ask(COMPANY_A, LOCATION, RUN, plan_request(), approval_id="approval_plan")
        self.assertIsNone(plan["publish_detail"])
        self.assertIsNone(service.detail(COMPANY_A, "approval_plan"))
        plan_display = service.display(COMPANY_A, "approval_plan")
        self.assertEqual(plan_display["pages"], [])
        self.assertEqual(plan_display["goes_live"], [])
        self.assertEqual(store.get(COMPANY_A, "approval_plan")["approval_id"], "approval_plan")

    def test_f107_a4_publish_records_for_another_page_are_refused(self):
        _clock, _store, _source, _verifier, _runs, service = build_world()
        with self.assertRaises(ApprovalError) as missing_page:
            service.ask(
                COMPANY_A, LOCATION, RUN,
                publish_request(object={"kind": "page", "id": "run_demo_1:missing:A", "revision": 1}),
                approval_id="approval_missing_page",
            )
        self.assertEqual((missing_page.exception.code, missing_page.exception.status), ("publish_records_missing", 409))
        self.assertEqual(service.list_all(COMPANY_A), [])


if __name__ == "__main__":
    unittest.main()
