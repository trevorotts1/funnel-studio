"""PAGEWRITER: after the owner's yes, the page's words are written here, by Skill 71's own runner with the real page worker.

The pack, Skill 71's scripts and the page worker are the real ones. Played on this machine: the model's answers
(apps/web/tests/walk/page_author.py, over the worker's own HTTP request), the company's picture library, Google Fonts, and the
engine's store. There is no browser here, so every page.build ends at the page checks; test_client_page.py goes on from there.
Needs UFA_PACK_ARCHIVE, a pack with Skill 71 and the engine's page writer in it.
"""
from __future__ import annotations

import io
import itertools
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(REPO), str(REPO / "apps/web/tests/walk")]
import page_author  # noqa: E402

ARCHIVE = os.environ.get("UFA_PACK_ARCHIVE")
DESK = "86-ultimate-funnel-ai/ufa/adapters/skill71/desk.py"
FILES = ["copy/internal-manuscript.md", "copy/public-copy.md", "copy/copy-manifest.json", "font-action-plan/font-map.json",
         "font-action-plan/action-plan.md"]
GOOGLE_FONTS = {name: page_author.typeface(name, "/css2?family=Any")[0] for name in page_author.FONTS}
PICTURE_LIBRARY = f'''import io, urllib.request
def urlopen(url, *more, **given):
    host, _, path = str(url).removeprefix("https://").partition("/")
    if host in {page_author.FONTS!r}:
        if "Nobody" in path:
            raise OSError("Google Fonts has no such family")
        return io.BytesIO({GOOGLE_FONTS!r}[host])
    from PIL import Image
    kept = io.BytesIO()
    Image.new("RGB", (1600, 1000), "#b08d57").save(kept, "PNG")
    return io.BytesIO(kept.getvalue()) if url.startswith("https://storage.googleapis.com/") else real(url, *more, **given)
real, urllib.request.urlopen = urllib.request.urlopen, urlopen
'''


def ready():
    if not ARCHIVE:
        return False
    with tarfile.open(ARCHIVE) as pack:
        return DESK in pack.getnames()


class Model(BaseHTTPRequestHandler):
    """The company's model: it may be told to stop answering, or to answer one request its own way."""

    def log_message(self, *args):
        return

    def do_POST(self):
        test, messages = self.server.test, json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"]
        test.asked.append(messages)
        text = test.play(messages) or page_author.answer(messages, test.pack)
        data = json.dumps(page_author.completion(text)).encode()
        self.send_response(503 if text == "gone" else 200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@unittest.skipUnless(ready(), "needs a pack whose engine writes pages (UFA_PACK_ARCHIVE)")
class PageWriter(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        cls.kept = tempfile.TemporaryDirectory(prefix="page-writer-")
        cls.addClassCleanup(cls.kept.cleanup)
        cls.pack, site = Path(cls.kept.name) / "pack", Path(cls.kept.name) / "site"
        with tarfile.open(ARCHIVE) as pack:
            pack.extractall(cls.pack, filter="data")
        site.mkdir()
        (site / "sitecustomize.py").write_text(PICTURE_LIBRARY)
        sys.path.insert(0, str(cls.pack / "86-ultimate-funnel-ai"))
        cls.addClassCleanup(sys.path.remove, str(cls.pack / "86-ultimate-funnel-ai"))
        cls.path = os.pathsep.join(map(str, (site, REPO, cls.pack / "86-ultimate-funnel-ai")))
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        from engine.host.compose import EngineHost
        from ufa.adapters.skill71 import Skill71Adapter
        from ufa.core.contracts import contract_tests, records, stand_ins

        self.server.test, self.asked, self.play = self, [], lambda messages: None
        connection = {"kind": "9router_style", "address": f"http://127.0.0.1:{self.server.server_address[1]}", "model": "walk-model"}
        self.enterContext(mock.patch.dict(os.environ, {
            "PYTHONPATH": self.path, "UFA_LOOK_CONNECTION": json.dumps(connection), "PLAYWRIGHT_BROWSERS_PATH": self.kept.name}))
        work = tempfile.TemporaryDirectory(prefix="page-writer-run-")
        self.addCleanup(work.cleanup)
        self.command = contract_tests.command("page.build")
        self.command["inputs"].update(page_kind="sales", ad_match_brief=None, form_id=None, picture_limit=0, picture_approval_id=None)
        self.company, self.run_id = self.command["client_id"], self.command["run_id"]
        self.host = EngineHost(company_id=None, pack_root=self.pack, workspace=work.name, sandbox=True)
        clock = stand_ins.Clock()
        self.store = stand_ins.StoreStandIn(host=self.host, now=clock, stage_reporter=stand_ins.StageReporterStandIn())
        self.adapter = Skill71Adapter(self.host, self.store, now=clock)
        offers = itertools.count(1)
        self.offer = lambda said: self.store.put("offer", records.new(
            "stored_record", client_id=self.company, workspace_id=self.command["workspace_id"], location_id=self.command["location_id"],
            run_id=self.run_id, kind="offer", record_id="offer-1", revision=next(offers), body={
                "name": "Evening Bread Class", "primary_action": "Register", "quality_outcome": "Attended", "terms": None,
                "restricted_category": None, "confirmed": True,
                "facts": [{"name": name, "value": value, "source": "the owner", "state": "confirmed"} for name, value in said.items()]}))
        self.folder = Path(self.host.run_folder(self.company, self.run_id))

    def wanted(self):
        """The files each writing request asked for, in their order."""
        return [re.findall(r"^- (\S+)$", messages[-1]["content"].rsplit("## Expected outputs", 1)[1], re.M)
                for messages in self.asked if messages[0]["content"].startswith("You are the page worker")]

    def answers(self, **other):
        self.offer({name: value.format(location=self.command["location_id"])
                    for name, value in {**page_author.ANSWERS, **page_author.EXTRA_ANSWERS, **other}.items() if value})

    def build(self):
        """page.build up to the page checks: the message of whatever stopped it, and the files asked for on the way."""
        self.asked.clear()
        answer = self.adapter.handle(self.command)
        # Which step stopped it: from engine 1.0.9 on it stands in the details, and the owner's message begins with the reason.
        self.stopped_by = (answer["details"] or {}).get("full_text") or answer["message"]
        return answer["message"], sum(self.wanted(), [])

    def wanted_with(self, words):
        return [m[-1]["content"].rsplit(words, 1)[1] for m in self.asked if words in m[-1]["content"]]

    def reviews(self):
        return [messages for messages in self.asked if messages[0]["content"].startswith("You are the independent reviewer")]

    def test_the_played_model_reads_a_sight_word_of_any_length(self):
        scripts, shown = next(self.pack.glob("71-*/scripts")), Path(self.kept.name) / "sight-test.png"
        for word in ("TMZAPX", "TMZAPXH"):  # six letters in the first engines, seven since
            with self.subTest(word=word):
                subprocess.run([sys.executable, "-c", "import sys, visual_check; visual_check.draw_word(*sys.argv[1:])", word, str(shown)],
                               cwd=scripts, check=True)
                self.assertEqual(page_author.letters_of(shown.read_bytes(), self.pack), word)

    def test_the_words_are_written_reviewed_apart_and_kept(self):
        self.answers()
        said, wanted = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        self.assertEqual(wanted, FILES)
        self.assertEqual(len(self.reviews()), 1, "Skill 71 has the words reviewed; the fonts have a check only")
        state = json.loads((self.folder / "private/state.json").read_text())
        self.assertEqual(sorted(state["closed_stages"] if "closed_stages" in state else state["stages"]), ["copy", "font-action-plan"], state)
        self.assertIn("Bake a good loaf at home every week", (self.folder / "responsive-html/index.html").read_text().replace("\xa0", " "))  # the last two words hold together
        self.assertNotIn("CLIENT_MUST_SUPPLY", (self.folder / "responsive-html/index.html").read_text())
        brand = json.loads(next((self.folder / "brand").glob("*.json")).read_text())
        self.assertEqual(brand["logo_only_colors"], {"black": "#3B2A1E", "white": "#FFFFFF"}, "the logo's colors are the client's answer")
        self.assertNotIn("composition_cues", brand, "no approved layout is shut out")
        page = (self.folder / "responsive-html/index.html").read_text()
        self.assertEqual(brand["palette_roles"], {"primary": "#3B2A1E", "background": ["#FFFFFF"], "text": "#3B2A1E"})
        self.assertIn("--sl-color-accent: #3B2A1E", page)
        for invented in page_author.INTAKE_COLOURS:
            self.assertNotIn(invented, (json.dumps(brand) + page).upper())
        self.assertRegex(page, r'<section data-treatment="band-light-field"[^>]*>\s*<div class="sl-offer-head[^>]*>\s*<div class="[^"]* sl-field-drawn"')
        self.assertEqual(self.build()[1], [], "the same page asked again writes nothing again")
        self.answers(offer_name="Evening Bread Class", audience="Grandparents who bake with children")
        self.assertEqual(self.build()[1], FILES, "other answers are another page")

    def test_nine_pictures_get_a_layout_that_shows_nine(self):
        if "pictures_short" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned engine chooses the layout without counting the pictures yet")
        nine = "\n".join(page_author.ANSWERS["page_pictures"].splitlines()[:9])
        # These readers get the Bold Stage direction, whose usual layout, Spotlight, shows ten.
        self.answers(audience="Ambitious speakers and performers who sell on stage at a conference, a summit or a workshop", page_pictures=nine)
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        record = json.loads((self.folder / "responsive-html/design-record.json").read_text())
        self.assertEqual((record["direction"], record["layout"]), ("bold-stage", "cover-story"), "Skill 71's own builder takes the layout with room")

    def test_a_page_is_asked_about_before_it_is_written(self):
        self.offer({})
        answer = self.adapter.handle(self.command)
        asked = [one["name"] for one in answer["details"]["questions"] if not one.get("optional")]
        self.assertEqual((answer["state"], asked), ("refused", list(page_author.ANSWERS)))
        self.answers(checkout_price="$197")
        self.assertIn("They must be the same", self.build()[0])
        self.answers(page_pictures="\n".join(f"https://www.example.com/somebody{n}.png A picture" for n in range(10)))
        self.assertIn("not in your own Convert & Flow media library", self.build()[0])
        self.answers()
        with mock.patch.dict(os.environ, {"UFA_LOOK_CONNECTION": ""}):
            self.assertIn("No AI model is chosen yet", self.build()[0])
        self.assertEqual(self.asked, [])

    def test_work_that_was_cut_off_goes_on_from_the_file_it_stopped_at(self):
        self.answers()
        self.play = lambda messages: "gone" if len(self.wanted()) > 1 else None
        said, wanted = self.build()
        self.assertEqual((set(wanted), self.stopped_by.startswith("the writing of the page refused")), (set(FILES[:2]), True), said)
        self.play = lambda messages: None
        self.assertEqual(self.build()[1], FILES[1:])

    def test_what_a_check_or_the_reviewer_refuses_goes_back_to_the_writer(self):
        self.answers()
        right = page_author.WORDS["1"]
        self.enterContext(mock.patch.dict(page_author.WORDS, {"1": ("Bread", "Evening Bread Class.", *right[2:])}))

        def play(messages):
            if "What is wrong with the files now" in messages[-1]["content"]:
                page_author.WORDS["1"] = right
                return json.dumps({"files": {name: page_author.WRITERS[name](messages[-1]["content"]) for name in FILES[:3]}})
            if len(self.reviews()) == 1 and messages in self.reviews():
                note = "The promise in section 1 is not the one the owner gave, so the reader is told something else."
                return page_author.review(messages, {"promise": {"score": 6, "note": note}})

        self.play = play
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        repairs = self.wanted_with("What is wrong with the files now")
        self.assertEqual(len(repairs), 2)
        self.assertIn("Section 1", repairs[0])
        self.assertIn("promise scored 6", repairs[1])
        self.assertEqual(len(self.reviews()), 2)

    def test_words_refused_by_the_review_are_written_and_reviewed_anew_when_the_owner_tries_again(self):
        from ufa.adapters.skill71 import adapter
        if not hasattr(adapter, "REVIEW_FAILED"):
            self.skipTest("the pinned engine keeps the old review yet")
        self.answers()
        note = "The promise in section 1 is not the one the owner gave, so the reader is told something else."

        def play(messages):
            if messages in self.reviews():
                return page_author.review(messages, {"promise": {"score": 6, "note": note}})

        self.play = play
        said, _ = self.build()
        if "review_message" in dir(adapter.skill71):
            self.assertEqual(said, f"No page was made: its words did not pass our own review. {note} Ask for the page again and the writer starts from these remarks.")
        else:
            self.assertTrue(self.stopped_by.startswith("the writing of the page refused"), said)
        self.assertEqual(len(self.reviews()), 2, "one return, as before")
        self.play = lambda messages: None
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        self.assertEqual(len(self.reviews()), 1, "the new words have a review of their own")
        self.assertIn("promise scored 6", self.wanted_with("What is wrong with the files now")[0])

    def test_a_step_that_stands_only_in_the_manuscript_goes_back_before_any_review(self):
        if "told_apart" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned pack's desk does not compare the three files yet")
        self.answers()
        right = page_author.WRITERS[FILES[0]]
        extra = lambda brief: right(brief).replace("\n## Section 12", f"\n{len(page_author.STEPS) + 1}. Print the plan.\n\n## Section 12")  # noqa: E731
        self.enterContext(mock.patch.dict(page_author.WRITERS, {FILES[0]: extra}))

        def play(messages):
            if "What is wrong with the files now" in messages[-1]["content"]:
                page_author.WRITERS[FILES[0]] = right
                return json.dumps({"files": {FILES[0]: right(messages[-1]["content"])}})

        self.play = play
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        repairs = self.wanted_with("What is wrong with the files now")
        self.assertEqual((len(repairs), len(self.reviews())), (1, 1), "the desk found it, so the review's one return is still there")
        self.assertIn("section 11, says 'Print the plan.', and copy/public-copy.md does not", repairs[0])

    def test_a_building_note_and_a_broken_scrap_go_back_to_the_writer_and_the_reviewer_reads_every_short_text(self):
        """Both lines stood under the buttons of real pages, past the review and past the look."""
        if "SMALL_TEXTS" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned pack's desk does not refuse these lines yet")
        self.answers()
        right = page_author.WORDS["1"], page_author.WORDS["2"]
        self.enterContext(mock.patch.dict(page_author.WORDS, {"1": (*right[0][:3], "No form; opens the checkout page."),
                                                              "2": (*right[1][:3], "Missed it; recording yours.")}))

        def play(messages):
            if "What is wrong with the files now" in messages[-1]["content"]:
                page_author.WORDS["1"], page_author.WORDS["2"] = right
                return json.dumps({"files": {name: page_author.WRITERS[name](messages[-1]["content"]) for name in FILES[:3]}})

        self.play = play
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        repairs = self.wanted_with("What is wrong with the files now")
        self.assertEqual(len(repairs), 1, "one return, and both lines are named in it")
        for words in ("'No form; opens the checkout page.' says how the page is built or works", "'Missed it; recording yours.' is two scraps"):
            self.assertIn(words, repairs[0])
        self.assertEqual(len(self.reviews()), 1)
        read = self.reviews()[0][-1]["content"]
        for words in ("- section 1, line under the button: One evening. One price.", "- section 6, headline: Who this class is for", "criterion named finished_words"):
            self.assertIn(words, read)

    def test_a_review_that_did_not_score_the_short_texts_is_asked_for_again(self):
        """Without it nobody sees that the lines under the buttons were not judged."""
        if "SMALL_TEXTS" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned pack's desk does not ask for this criterion yet")
        self.answers()

        def play(messages):
            if messages in self.reviews() and len(self.reviews()) == 1:
                note = "Read against the brief: the promise, the reader and the limits hold in the words on disk."
                return json.dumps({"criteria": {"clarity": {"score": 9, "note": note}}, "verdict": "pass", "defects": ""})

        self.play = play
        said, wanted = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        self.assertEqual((wanted, len(self.reviews())), (FILES, 2), "the reviewer is asked once more, the writer is not")
        self.assertRegex(self.reviews()[0][-1]["content"], r"(One of its criteria is|Its criteria are) named .*finished_words\.$")

    def test_a_criterion_left_out_is_asked_for_once_and_a_low_mark_stands(self):
        """The three points that ended one try of a real page were not asked for in the next."""
        if "def criteria" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned pack's desk does not name the criteria yet")
        self.answers()
        note = "The promise in section 1 is not the one the owner gave, so the reader is told something else."

        def play(messages):
            if messages in self.reviews() and len(self.reviews()) == 1:
                return json.dumps({"criteria": {"opening_promise": {"score": 6, "note": note}}, "verdict": "pass", "defects": ""})

        self.play = play
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        self.assertIn("These criteria have no score yet: felt_recognition, ", self.reviews()[1][-1]["content"])
        self.assertIn("opening_promise scored 6", self.wanted_with("What is wrong with the files now")[0], "the second answer gave it a 9")
        self.assertEqual(len(self.reviews()), 3, "the one return, and the review of the new words")

    def test_a_review_with_a_longer_name_for_the_short_texts_did_score_them(self):
        if "SMALL_TEXTS" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned pack's desk does not ask for this criterion yet")
        self.answers()

        def play(messages):
            if messages in self.reviews():
                note = "Every line under a button and every headline is a finished sentence for a visitor."
                scores = json.loads(page_author.review(messages, {"Finished Words (the short texts)": {"score": 9, "note": note}}))
                del scores["criteria"]["finished_words"]
                return json.dumps(scores)

        self.play = play
        said, _ = self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"), said)
        self.assertEqual(len(self.reviews()), 1, "the review counts, so it is not asked for again")

    def test_a_page_the_look_sent_back_is_not_lost_over_what_the_writer_does_not_choose(self):
        """The copy check asked a real writer for a button to a form, the page's builder refused that one, and the build ended."""
        if "def settle" not in (self.pack / DESK).read_text(encoding="utf-8"):
            self.skipTest("the pinned pack's desk does not set the intake's own fields again yet")
        self.answers()
        self.build()
        place = self.folder / "copy/copy-manifest.json"
        before = json.loads(place.read_text(encoding="utf-8"))
        link, asked = before["cta_destination"], []

        def play(messages):
            if "What is wrong with the files now" in messages[-1]["content"]:
                asked.append(messages[-1]["content"])
                drafted = {**json.loads(place.read_text(encoding="utf-8")), "cta_destination": "#sign-up", "offer_name": "Another Class"}
                drafted["ctas"] = [{**one, "handoff_type": "form_pop"} for one in drafted["ctas"]]
                public = (self.folder / FILES[1]).read_text(encoding="utf-8").replace(f"]({link})", "](#sign-up)")
                return json.dumps({"files": {FILES[1]: public, FILES[2]: json.dumps(drafted)}})

        self.play = play
        self.adapter._send_back(self.company, self.run_id, "The finished page was looked at and sent back.\n- The same photo stands twice.")
        self.adapter._write_words(self.host.skill_folder(71), self.company, self.run_id, self.folder)
        self.assertEqual(len(asked), 1, "one rewrite, for what the look named")
        self.assertIn("The same photo stands twice.", asked[0])
        after = json.loads(place.read_text(encoding="utf-8"))
        for name in ("cta_destination", "offer_name", "ctas"):
            self.assertEqual(after[name], before[name])
        self.assertNotIn("#sign-up", (self.folder / FILES[1]).read_text(encoding="utf-8"))

    def test_a_logo_without_a_colour_stops_the_page_with_the_question(self):
        self.answers(logo_colors="the usual ones")
        self.assertIn("I need the colors of your logo before this page can be made", self.build()[0])
        self.assertEqual(self.asked, [])

    def test_one_logo_colour_stops_the_page_and_asks_for_one_more(self):
        self.answers(logo_colors="#3B2A1E")
        self.assertIn("What is one more color of your logo?", self.build()[0])
        self.assertEqual(self.asked, [])

    def test_the_brands_colours_come_before_the_logos(self):
        self.answers(brand_colors="primary #7A1F3D, background #F5F0E8, text #1B2A4A")
        self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"))
        page = (self.folder / "responsive-html/index.html").read_text()
        for one in ("accent: #7A1F3D", "ground-dark: #1B2A4A", "ground-light: #F5F0E8"):
            self.assertIn(f"--sl-color-{one};", page)
        self.assertNotIn("#7A1F3D", json.dumps(self.asked), "no sentence is made from a color code")

    def test_the_brands_own_fonts_are_used_and_one_nobody_has_stops_the_page(self):
        self.answers(fonts="Playfair Display and Nobodys Face")
        self.assertIn("I could not get your font Nobodys Face from Google Fonts", self.build()[0])
        self.assertEqual(self.asked, [])
        self.answers(fonts="Playfair Display and Source Sans 3")
        said = self.build()[0]  # the stand-in still writes its own third font, Jost
        self.assertIn("Jost", said)
        self.assertIn('The client\'s brand names {"display": "Playfair Display", "body": "Source Sans 3", "accent": "Playfair Display"}',
                      json.dumps(self.asked).replace('\\"', '"'))

    def test_the_chosen_typeface_is_measured_and_one_nobody_has_goes_back_to_the_writer(self):
        from ufa.adapters.skill71 import desk
        self.answers()
        self.play = lambda messages: json.dumps({"files": {name: page_author.WRITERS[name](messages[-1]["content"]).replace("Source Sans 3", "Nobodys Face")
                                                           .replace("Source+Sans+3", "Nobodys+Face")
                                                           for name in FILES[3:4]}}) if len(self.wanted()) == 4 else None
        self.build()
        self.assertTrue(self.stopped_by.startswith("Skill 71's page checks refused"))
        self.assertIn("css2_request brings no typeface from Google Fonts", self.wanted_with("What is wrong with the files now")[0])
        body = json.loads((self.folder / "font-action-plan/font-map.json").read_text())["families"]["body"]
        self.assertEqual((body["family"], 0.35 < body["average_em"] < body["zero_em"] < 0.55), ("Source Sans 3", True), body)
        self.assertRegex((self.folder / "responsive-html/index.html").read_text(), r"--sl-measure-desktop: 5\d(\.\d)?ch;")
        played = lambda url, **_: io.BytesIO(page_author.typeface(*re.match("https://([^/]+)(.*)", url).groups())[0])  # noqa: E731
        with mock.patch.object(desk.urllib.request, "urlopen", played):
            at_work = desk.Desk(self.host.skill_folder(71), self.folder)
            self.assertEqual(at_work.face(), [])
            with mock.patch.object(desk, "PHONE_WIDTH", 200), mock.patch.object(desk, "PHONE_WIDTHS", {}):
                self.assertRegex(at_work.face()[0], r"the letters of the body family Source Sans 3 are too wide for section \d+ on a phone")

    def test_version_b_gets_its_own_reviewed_words(self):
        self.answers()
        self.build()
        words, approved = "page/solo/version-b-changes.json", "page/solo/version-b-approved-copy.md"
        self.asked.clear()
        self.command["inputs"].update(idea="B0", from_revision=1, reason="The other line speaks to time.")
        folder = Path(self.host.skill_folder(71))
        for _ in range(2):  # the second time nothing is asked
            self.adapter._version_b_words(folder, self.command, self.folder, words, approved)
            self.assertEqual((self.wanted(), len(self.reviews())), ([[words]], 1))
        self.assertIn("The smell of your own bread tonight", (self.folder / approved).read_text().replace("\xa0", " "))


if __name__ == "__main__":
    unittest.main()
