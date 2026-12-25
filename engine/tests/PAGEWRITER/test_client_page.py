"""PAGEWRITER: one client from the plan to two drafts, with no file of Skill 71 laid by the test.

The agent asks what the page still needs, the owner answers and says yes twice, and four page jobs run through the worker's
own entry as in engine/tests/REALPUBLISH: the page is written, reviewed, put together, checked and looked at as version A,
again as version B, and both go into Convert & Flow as drafts. The first page job is cut off on the way and goes on.
Played, besides what REALPUBLISH plays: what the model writes and sees, and the pictures of the company's media library
(apps/web/tests/walk/page_author.py). Needs what REALPUBLISH needs, and a pack whose engine writes pages.
"""
from __future__ import annotations

import json
import sys
import tarfile
import time
import unittest
from unittest import mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / "REALPUBLISH"), str(HERE.parents[2] / "apps/web/tests/walk")]
import page_author  # noqa: E402
import test_real_publish as real  # noqa: E402

join, MODEL, LIBRARY = real.join, "model.example.test", "storage.googleapis.com"
DESK = "86-ultimate-funnel-ai/ufa/adapters/skill71/desk.py"


def writes_pages():
    with tarfile.open(join.ARCHIVE) as pack:
        return DESK in pack.getnames()


@unittest.skipUnless(join.ARCHIVE, "needs a pack (UFA_PACK_ARCHIVE)")
class EnginePack(unittest.TestCase):
    """Not skipped where the rest of this file is: an engine that writes no page may never look like a green check."""

    def test_the_engine_pack_writes_pages(self):
        self.assertTrue(writes_pages(), f"no client would get a page: the engine pack has no {DESK}. Move engine/pin.json to an onboarding "
                                        "commit that has it")


class Outside(real.Played):
    def answer(self, body):
        host, path = self.headers["Host"].split(":")[0], self.path.split("?")[0]
        if host == LIBRARY:
            return self.say(*page_author.picture(path))
        if host in page_author.FONTS:
            return self.say(*page_author.typeface(host, self.path))
        if host != MODEL:
            return super().answer(body)
        messages = json.loads(body)["messages"]
        self.test.model_asked.append(messages)
        while self.test.silent and self.test.silent(messages):  # an answer that does not come before the job's time is over
            time.sleep(1)
        self.say(page_author.completion(page_author.answer(messages, self.test.image / "pack")))


@unittest.skipUnless(real.ready() and writes_pages(), "needs what engine/tests/REALPUBLISH needs, and a pack whose engine writes pages")
class ClientPage(real.RealPublish):
    MORE = (MODEL, LIBRARY, *page_author.FONTS)
    locals().update({name: None for name in dir(real.RealPublish) if name.startswith("test_")})  # its helpers, not its tests

    @classmethod
    def setUpClass(cls):
        with mock.patch.object(real, "Played", Outside):
            super().setUpClass()
        cls.base_env["UFA_LOOK_CONNECTION"] = json.dumps({"kind": "9router_style", "address": f"https://{MODEL}/v1", "model": "walk-model"})

    def setUp(self):
        self.model_asked, self.silent = [], None
        super().setUp()
        self.enterContext(mock.patch.object(Outside, "test", self))

    def agent_sends(self, turn, run_id, name, inputs):
        """One turn of the app's agent that sends one command; the engine's answer as the model is given it."""
        join.StandInModel.script[:] = [(name, inputs), "I have sent it."]
        status, outcome = self.turn(turn, run_id=run_id)
        self.assertEqual(status, 200, outcome)
        if outcome.get("long_job_id"):  # the turn ends there: the job goes on without it
            return {"state": "running"}
        return json.loads(join.StandInModel.asked[-1]["messages"][-1]["content"]) if outcome["state"] == "done" else outcome

    def owner_says_yes(self):
        [(approval_id, request)] = self.sql("SELECT approval_id, request FROM public.approvals WHERE company_id = %s AND status = 'pending'", self.company)
        self.sql("UPDATE public.approvals SET status = 'approved', decided_by = %s::jsonb, decided_at = now(), decided_in = 'app' "
                 "WHERE approval_id = %s", json.dumps({"kind": "owner", "id": "owner-1"}), approval_id)
        return request

    def page(self, run_id, version):
        return self.store.get(self.company, "page_revision", f"{run_id}:solo:{version}")

    def work(self, turn, run_id, name, inputs, state="done"):
        """The agent sends one page command, and its job runs in a sandbox of its own."""
        sent = self.agent_sends(turn, run_id, name, inputs)
        self.assertEqual(sent["state"], "running", sent)
        job_id, login, done = self.carry_out(run_id)
        self.finish(job_id, login)
        answer = self.answered(name.replace("__", "."), done)
        self.assertEqual(answer["state"], state, answer)
        return answer

    def test_a_page_goes_from_the_owners_answers_to_two_drafts(self):
        run_id = self.start()
        soon = (real.datetime.now(real.timezone.utc) + real.timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        plan = {"request": {"kind": "plan_build", "action": "page.build", "object": {"kind": "page", "id": f"{run_id}:solo:A"},
                            "plan": "One sales page for the evening bread class.", "audience": "Busy parents", "amount": None, "expires_at": soon,
                            "undo": "Nothing is live yet."}}
        # Before any yes: what the page still needs is asked.
        told = self.agent_sends("turn-plan", run_id, "approval__ask", plan)
        self.assertEqual((told["state"], self.sql("SELECT 1 FROM public.approvals WHERE company_id = %s", self.company)), ("refused", []), told)
        needed = [one["name"] for one in told["details"]["questions"] if not one.get("optional")]
        self.assertEqual(sorted(needed), sorted(page_author.ANSWERS))
        said = {name: value.format(location="location-a") for name, value in page_author.ANSWERS.items()}
        pictures = said.pop("page_pictures")
        said["logo_picture"] = pictures.split()[0].replace("bread1", "logo")
        for number, some in enumerate((said, {"page_pictures": pictures})):
            answers = {"answers": [{"name": name, "value": value} for name, value in some.items()]}
            self.agent_sends(f"turn-ask-{number}", run_id, "offer__answer", answers)
            self.assertIn(json.dumps(next(iter(some.values()))), self.owner_says_yes()["plan"], "the owner reads the exact words")
            self.assertEqual(self.agent_sends(f"turn-answer-{number}", run_id, "offer__answer", answers)["state"], "done")

        self.agent_sends("turn-plan-2", run_id, "approval__ask", plan)
        self.owner_says_yes()
        build = {"page_key": "solo", "page_kind": "sales", "promise_id": "promise-1", "offer_revision": 1, "design_system": 2,
                 "visitor_temperature": "cold", "ad_match_brief": None, "form_id": None, "picture_limit": 0, "picture_approval_id": None}
        sent = self.agent_sends("turn-build", run_id, "page__build", build)
        self.assertEqual(sent["state"], "running", sent)

        # The time of the first computer ends while the second file is written. The first is with the company's files by then.
        first, second = "copy/internal-manuscript.md", "copy/public-copy.md"
        wants = lambda messages: ["", *str(messages[-1]["content"]).split("## Expected outputs")[1:]][-1].split("\n")  # noqa: E731, a review has no such part
        self.silent = lambda messages: f"- {second}" in wants(messages)

        def first_file_is_home():
            end = time.time() + 180
            while (self.company, run_id, first) not in self.files.kept:
                self.assertLess(time.time(), end, "the first file never reached the company's files")
                time.sleep(1)

        job_id, login, _ = self.carry_out(run_id, until=first_file_is_home)
        self.silent = None
        self.sql("SELECT public.app_close_job_logins(%s)", login.name)
        self.sql("UPDATE public.jobs SET state = 'queued' WHERE id = %s", job_id)
        self.model_asked.clear()
        job_id, login, done = self.carry_out(run_id)
        self.finish(job_id, login)
        built = self.answered("page.build", done)
        self.assertEqual(built["state"], "done", built)
        self.assertEqual([m for m in self.model_asked if f"- {first}" in wants(m)], [], "the second computer went on; it did not start again")
        self.assertEqual(self.page(run_id, "A")["body"]["look_receipt"]["status"], "passed")

        b = {"page_key": "solo", "from_revision": 1, "idea": "B0", "reason": "The other line speaks to time, not money.",
             "number_to_move": "registration", "picture_approval_id": None}
        self.agent_sends("turn-plan-b", run_id, "approval__ask", {"request": {
            **plan["request"], "action": "page.build_version_b", "object": {"kind": "page", "id": f"{run_id}:solo:B"}, "plan": "Version B changes only the angle of the offer, in the words of the opening, "
            "one statement and the form headline. The writer chooses the words."}})
        self.owner_says_yes()
        self.work("turn-b", run_id, "page__build_version_b", b)
        self.assertEqual(self.page(run_id, "B")["body"]["look_receipt"]["status"], "passed")

        funnel = None
        for version, words in (("A", "Bake a good loaf at home every week"), ("B", "The smell of your own bread tonight")):
            self.work(f"turn-in-{version}", run_id, "page__install", {
                "page_key": "solo", "version": version, "revision": 1, "funnel_id": funnel, "funnel_name": None if funnel else "Bread class",
                "page_id": None, "page_name": f"Bread class {version}", "path": f"/bread-{version.lower()}", "chooser_file": None, "seo": {
                    "title": f"Evening Bread Class {version}", "description": "Bake your own bread in one evening.", "author": "Walk Bakery",
                    "keywords": ["evening bread class", "starter jar", "recipe card"], "canonical": f"https://www.example.com/bread-{version.lower()}"}})
            made = self.store.get(self.company, "skill06_install", f"{run_id}:solo:{version}:r1")["body"]
            funnel = made["funnel_id"]
            html = "".join(block["html"] for block in self.state["pages"][made["page_id"]]["blocks"]).replace("\xa0", " ").replace("&nbsp;", " ")  # the last two words of a line hold together
            for one in (words, said["business_name"], said["offer_name"], said["checkout_url"], "msgsndr/location-a/media/bread", "msgsndr/location-a/media/logo"):
                self.assertIn(one, html)
            self.assertNotIn(said["price"], html, "Skill 71 keeps the price on the checkout page")
            self.assertIn("--sl-color-accent: #3B2A1E", html, "the page is painted in the colors of the client's logo")
            for invented in page_author.INTAKE_COLOURS:
                self.assertNotIn(invented, html.upper(), "a color the client never gave")
        self.assertEqual([page["name"] for page in self.state["pages"].values()], ["Bread class A", "Bread class B"])
        self.assertEqual(self.store.find(self.company, "skill06_publish"), [])


if __name__ == "__main__":
    unittest.main()
