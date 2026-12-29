"""F99-A4 in the sandbox: the look is taken by a model that can see, or stops with "no model here can see pictures".

The model is a stand-in on this machine that reads what the picture shows.  The seeing rows run the real Skill 71 of the
pinned pack (UFA_PACK_ARCHIVE) and need Pillow, as the worker image has.
"""
import base64
import contextlib
import importlib.util
import io
import json
import os
import sys
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[3]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))
from engine.host.compose import EngineHost  # noqa: E402
from engine.host.models import sight, wire  # noqa: E402
from engine.host.pageworker import look  # noqa: E402

ARCHIVE = os.environ.get("UFA_PACK_ARCHIVE")
NO_SIGHT = "no model here can see pictures"
NOTE = "In section 1 the heading and the button line up and every word is easy to read."
NO_PLACE = "The heading and the button line up and every word is easy to read."


class Cut(Exception):
    """The stand-in model fails this request, as a model connection that breaks in the second look."""


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        return

    def do_POST(self):
        content = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"][0]["content"]
        try:
            said = self.server.see(content) if self.server.see else "I see words but no picture."
        except Cut:
            self.send_response(503)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        data = json.dumps({"choices": [{"message": {"role": "assistant", "content": said}, "finish_reason": "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Look(unittest.TestCase):
    def setUp(self):
        self.model = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        self.model.see = None
        threading.Thread(target=self.model.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(self.model.server_close)
        self.addCleanup(self.model.shutdown)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.enterContext(mock.patch.dict(os.environ, {"PYTHONPATH": str(REPO), "UFA_LOOK_CONNECTION": json.dumps(
            {"kind": "9router_style", "address": f"http://127.0.0.1:{self.model.server_address[1]}/v1", "model": "look-setting"})}))

    def host(self, pack):
        host = EngineHost(company_id="company-a", pack_root=pack, workspace=self.root / "work", sandbox=True)
        self.look = Path(host.base_host.run_folder("company-a", "run-a")) / "look"
        self.look.mkdir()
        return host

    def test_a_blind_model_stops_both_looks_before_anything_is_scored(self):
        host = self.host(self.root)
        worker = host.start_skill71_worker("company-a", "run-a", "reviewer", f"Score the page.\nlook_dir={self.look}")
        self.assertEqual((worker["state"], worker["session_id"]), ("unavailable", None))
        self.assertTrue(worker["line"].startswith(NO_SIGHT), worker)
        # The program does not exist: had it been started, the answer would be another one.
        answer = host.run_child([sys.executable, str(self.root / "visual_repair.py"), str(self.look)])
        self.assertNotIn(answer["exit_code"], (0, 1), "the engine reads 0 and 1 as a look that was taken")
        self.assertTrue(answer["output"].startswith(NO_SIGHT), answer)
        self.assertEqual(list(self.look.iterdir()), [])

    def test_one_misread_word_does_not_end_the_look_before_it_starts_and_a_second_one_does(self):
        said = []
        self.model.see = lambda content: said.append(1) or ("METAL" if len(said) == self.right else "METL")
        with mock.patch.object(sight, "make_code_word", return_value="METAL"):
            for self.right, tries, ends in ((1, 1, False), (2, 2, False), (3, 2, True)):
                said.clear()
                self.assertEqual((bool(look.stopped()), len(said)), (ends, tries))

    def test_the_look_has_the_writers_room_and_time_and_less_where_a_model_allows_less(self):
        rooms, post = [], wire._post_json

        def allows_64000(url, headers, body, timeout):
            rooms.append((body["max_tokens"], timeout))
            if body["max_tokens"] > 64000:  # as Claude Haiku 4.5 and Opus 4.5 answer
                raise wire._BadRequest()
            return post(url, headers, body, timeout)

        _, connection, model = look._connected()
        with mock.patch.object(wire, "_post_json", allows_64000):
            self.assertEqual(look._ask(connection, model, [{"type": "text", "text": "Look."}]), "I see words but no picture.")
        self.assertEqual(rooms, [(65536, 300), (32768, 300)])

    def test_a_whole_page_picture_is_labelled_a_layout_overview_not_for_reading(self):
        from engine.host.pageworker.look import ASK, OVERVIEW_NOTE, _picture_text

        self.assertIn("layout overviews only", ASK)
        for role in ("full-390", "full-1440"):
            said = _picture_text(role)
            self.assertEqual(said[0]["text"], f"Picture {role}:")
            self.assertIn(OVERVIEW_NOTE, [part["text"] for part in said])
        for role in ("first-390", "full-390-part-01", "form-390", "full-1440-part-02"):
            self.assertEqual(len(_picture_text(role)), 1, role)

    def test_an_unknown_automatic_fail_is_refused_in_words_when_a_standard_entry_has_no_id(self):
        """Skill 71's scripts are stand-ins here: only the refusal of the model's answer is looked at."""
        scripts, folder = self.root / "scripts", self.root / "run/private/visual-check/look-only"
        scripts.mkdir()
        folder.mkdir(parents=True)
        for name in ("visual_check.py", "write_review.py"):
            (scripts / name).write_text("", encoding="utf-8")
        standard = {"lines": [], "places": ["hero"], "pass_rule": {"each": 7}, "automatic_fails": [{"id": "garbled_word"}, {"name": "no id here"}]}
        (folder / "packet.json").write_text(json.dumps({
            "standard": standard, "lines_to_score": ["one_action"], "open_form": "not pictured", "conversion_plan": None, "ad_match": None,
            "pictures": [], "sight_test": {"path": "word.png"}, "builder_session": "the-builder"}), encoding="utf-8")
        asked = []

        def answer(_connection, _model, content):
            asked.append(content[-1]["text"] if content[-1]["type"] == "text" else "")
            return json.dumps({"scores": {"one_action": {"score": 9, "note": NOTE}}, "automatic_failures": ["none"], "automatic_notes": {}})

        said = io.StringIO()
        with mock.patch.object(look, "_ask", answer), mock.patch.object(look, "_picture", return_value={"type": "image"}), \
                mock.patch.object(sys, "path", list(sys.path)), mock.patch.dict(sys.modules), contextlib.redirect_stderr(said):
            sys.modules.pop("visual_check", None)
            self.assertEqual(look.main([str(self.root / "run"), "look-only", str(scripts)]), 1)
        self.assertEqual(said.getvalue().strip(), "the model named an automatic failure that is not in the standard: none")
        self.assertIn("(garbled_word): none.", asked[-1])

    @unittest.skipUnless(importlib.util.find_spec("PIL"), "needs Pillow")
    def test_an_open_form_is_shown_at_its_own_size_and_a_whole_page_as_before(self):
        """The form stands over the first screen of a page many screens tall: scaled whole, it was 36 and 155 pixels wide."""
        from PIL import Image

        def shown(size, first_screen=None):
            Image.new("RGB", size, "white").save(self.root / "page.png")
            return Image.open(io.BytesIO(base64.b64decode(look._picture(self.root / "page.png", first_screen)["data"]))).size

        self.assertEqual(shown((390, 21864), (390, 844)), (390, 844))
        self.assertEqual(shown((1440, 18553), (1440, 900)), (1440, 900))
        self.assertEqual(shown((780, 9000), (390, 844)), (780, 1688), "a picture at twice the page's width")
        self.assertEqual(shown((390, 700), (390, 844)), (390, 700), "a page shorter than the screen")
        self.assertEqual([shown((390, 844), (390, 844)), shown((780, 1688), (390, 844))], [(390, 844), (780, 1688)], "Skill 71 cut it already")
        self.assertEqual(shown((390, 21864)), (36, 2000))

    @unittest.skipUnless(ARCHIVE and importlib.util.find_spec("PIL"), "needs the pinned pack and Pillow")
    def test_a_model_that_sees_takes_both_looks_with_the_real_skill_71(self):
        from PIL import Image

        with tarfile.open(ARCHIVE) as pack:
            pack.extractall(self.root / "pack", filter="data")
        skill = next((self.root / "pack").rglob("visual_check.py")).parents[1]
        letters = json.loads((skill / "assets/visual-standards/sight-test/letters.json").read_text(encoding="utf-8"))
        shown, sizes, words, told, self.misread = [], [], [], [], ()
        self.extra = self.missing = self.garbled = ()
        self.said, self.slips, self.reasons_asked = "{}", 0, 0
        self.cut_looks, self.no_list, self.look_scores = (), (), {}
        self.unknown, self.auto_fix, self.auto_asked = {}, [], 0
        self.auto_fix_missing = self.auto_fix_extra = False

        def see(content):
            pictures = [part["image_url"]["url"].split(",", 1)[1] for part in content if part["type"] == "image_url"]
            if pictures[0] == base64.b64encode(sight.make_code_picture_png("METAL")).decode():
                return "METAL"
            if len(pictures) == 1:  # Skill 71's own sight test, drawn in 18 pixel squares
                grey = Image.open(io.BytesIO(base64.b64decode(pictures[0]))).convert("L")
                rows = [["".join("1" if grey.getpixel(((2 + 6 * i + x) * 18 + 9, (2 + y) * 18 + 9)) < 128 else "0" for x in range(5))
                         for y in range(7)] for i in range((grey.width // 18 - 3) // 6)]
                words.append("".join(next(letter for letter, shape in letters.items() if shape == row) for row in rows))
                return self.said.format("QQQQQQQ" if len(words) in self.misread else words[-1])
            if content[-1].get("text", "").startswith("You gave these scores: "):
                self.reasons_asked += 1
                refused = json.loads(content[-1]["text"].split("\n\n")[1].split("refused: ", 1)[1])
                if self.reasons_asked <= self.slips:
                    return json.dumps({line: NO_PLACE for line in refused})
                return json.dumps(dict.fromkeys(refused, NOTE) if self.reasons_asked % 2 else {"scores": {line: {"score": 1, "note": NOTE} for line in refused}})
            if content[-1].get("text", "").startswith("You answered: "):
                self.assertIn("missing: none; not asked for: ad_match.", content[-1]["text"])
                told.append(content[-1]["text"])
            if content[-1].get("text", "").startswith("Your answer named automatic failures not in "):
                self.auto_asked += 1
                brief = json.loads(content[0]["text"].split("\n\n", 1)[1])
                fixed = {line: {"score": self.score, "note": NOTE} for line in brief["lines_to_score"]}
                fixed[brief["lines_to_score"][0]]["note"] = "The heading and the button line up and every word is easy to read."
                if self.auto_fix_missing:
                    fixed.pop("one_action")
                if self.auto_fix_extra:
                    fixed["ad_match"] = {"score": 10, "note": NOTE}
                return json.dumps({"scores": fixed, "automatic_failures": self.auto_fix, "automatic_notes": {}})
            if len(shown) + 1 in self.cut_looks:
                raise Cut()
            shown.append(len(pictures))
            roles = [part["text"][8:-1] for part in content if part["type"] == "text" and part["text"].startswith("Picture ")]
            sizes.append({role: Image.open(io.BytesIO(base64.b64decode(one))).size for role, one in zip(roles, pictures, strict=True)})
            brief = json.loads(content[0]["text"].split("\n\n", 1)[1])
            scores = {line: {"score": self.look_scores.get(len(shown), self.score), "note": NOTE} for line in brief["lines_to_score"]}
            scores[brief["lines_to_score"][0]]["note"] = "The heading and the button line up and every word is easy to read."  # it names no place
            if len(shown) in self.extra:
                scores["ad_match"] = {"score": 10, "note": NOTE}
            if len(shown) in self.missing:
                scores.pop("one_action")
            seen = self.unknown.get(len(shown), ["garbled_word"] if len(shown) in self.garbled else [])
            answer = {"scores": scores, "automatic_notes": dict.fromkeys(seen, "Section 2 says 'loaff'.")}
            if len(shown) not in self.no_list:
                answer["automatic_failures"] = seen
            return json.dumps(answer)

        self.model.see, self.score = see, 9
        self.enterContext(mock.patch.object(sight, "make_code_word", return_value="METAL"))
        host = self.host(skill.parent)
        for width in (390, 1440):
            Image.new("RGB", (width, 2600), "white").save(self.look / f"{width}.png")
        writer, _ = host._page_worker()
        self.assertGreaterEqual(int(writer[writer.index("--max-tokens") + 1]), 65536, "a model that thinks used up to 56,821 for one file")
        named = [f"--picture={kind}-{width}={width}.png" for kind in ("full", "form") for width in (390, 1440)]
        script = str(skill / "scripts/visual_check.py")
        result = self.look / "private/visual-check/look-only/result.json"

        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        worker = host.start_skill71_worker("company-a", "run-a", "reviewer", f"Score the page.\nlook_dir={self.look}")
        self.assertEqual(worker["state"], "started", worker)
        self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["status"], "passed")

        (self.look / "intake.json").write_text('{"design_system": 2}', encoding="utf-8")
        looked = host.run_child([sys.executable, str(skill / "scripts/visual_repair.py"), str(self.look), "--look-only",
                                 "--builder-session", "the-builder", *named])
        self.assertEqual(looked["exit_code"], 0, looked)
        self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["status"], "passed")
        self.assertEqual(len(shown), 4, "two looks each time")
        self.assertGreater(min(shown), 4, "every picture of the packet is shown")
        for size in sizes:
            self.assertEqual((size["form-390"], size["form-1440"]), ((390, 844), (1440, 900)), "the open form's own screen, not the whole page")
            self.assertEqual(size["full-390"], (300, 2000), "the whole page as before")

        # One misread word brings a second reviewer with a new word, once; a second one ends the look with no score.
        if "def new_word" in Path(script).read_text(encoding="utf-8"):  # Skill 71 1.3.51
            for wrong, ended in (((1,), (0, "passed")), ((1, 2), (1, "no_sight"))):
                words.clear()
                self.misread = wrong
                looked = host.run_child([sys.executable, str(skill / "scripts/visual_repair.py"), str(self.look), "--look-only",
                                         "--builder-session", "the-builder", *named])
                self.assertEqual((looked["exit_code"], json.loads(result.read_text(encoding="utf-8"))["status"]), ended, looked)
                self.assertEqual((len(words), len(set(words))), (2, 2))
            self.misread = ()

        # What the app's own gate reads as the word is the word for Skill 71 too; another letter still is not.
        def sight_word(wrong=()):
            words.clear()
            self.misread = wrong
            packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
            self.assertEqual(packet["exit_code"], 0, packet)
            return host.start_skill71_worker("company-a", "run-a", "reviewer", f"Score the page.\nlook_dir={self.look}")["state"]

        for self.said in ("{}.", '"{}"', "**{}**", "`{}`.\n"):
            self.assertEqual((sight_word(), sight_word(wrong=(1,))), ("started", "unavailable"), self.said)
        self.said, self.misread = "{}", ()

        # One line too many is said to the same reviewer once; a missing line stays a refusal, and what was seen once was seen.
        def looked():
            shown.clear(), told.clear()
            packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
            self.assertEqual(packet["exit_code"], 0, packet)
            state = host.start_skill71_worker("company-a", "run-a", "reviewer", f"Score the page.\nlook_dir={self.look}")
            host.run_child([sys.executable, script, "verify", str(self.look), "--look-only"])
            return state["state"], json.loads(result.read_text(encoding="utf-8")), len(shown), len(told)

        self.extra = (2,)
        state, ended, asked, again = looked()
        self.assertEqual((state, ended["status"], ended["averages"], asked, again), ("started", "passed", {"1": 9, "2": 9}, 3, 1), ended)
        self.garbled = (2,)
        state, ended, asked, again = looked()
        self.assertEqual((ended["status"], ended["automatic_fails"], asked), ("failed", [{"look": 2, "fail": "garbled_word"}], 3), ended)
        self.extra, self.garbled = (2, 3), ()
        state, ended, asked, again = looked()
        self.assertEqual((ended["status"], asked, again), ("refused", 3, 1), "asked once more, never twice")
        self.extra, self.missing = (2,), (3,)
        self.assertEqual((looked()[0], looked()[1]["status"]), ("unavailable", "refused"), "the second answer is taken as it is, and no score from the first")
        for self.extra in ((), (2,)):
            self.missing = (2,)
            state, ended, asked, again = looked()
            self.assertEqual((state, ended["status"], asked, again), ("unavailable", "refused", 2, 0), "a missing line is not asked for again")
        self.extra = self.missing = ()

        # Reasons Skill 71 refused, and nothing else: the reader writes those again, and no mark, defect or picture test is taken anew.
        reviews = self.look / "private/reviews/look-only"
        self.garbled = (2,)
        looked()
        self.garbled = ()
        before = {name: json.loads((reviews / f"visual-check-{name}.review.json").read_text(encoding="utf-8")) for name in (1, 2)}
        line, other = list(before[2]["criteria"])[:2]
        bad = json.loads(json.dumps(before[2]))
        bad["criteria"][line]["note"] = NO_PLACE
        bad["specific_defects"].insert(0, f"{line}: {NO_PLACE}")
        (reviews / "visual-check-2.review.json").write_text(json.dumps(bad), encoding="utf-8")
        result.write_text(json.dumps({"status": "refused", "notes_to_write_again": {"visual-check-2": {line: "its reason names no place"}}}), encoding="utf-8")
        shown.clear(), words.clear()
        with mock.patch.dict(os.environ, {"SKILL71_REVIEWER_TASK": "reasons", "OPENCLAW_SESSION_ID": bad["reviewer_session"]}), \
                mock.patch.object(sys, "path", list(sys.path)):
            self.assertEqual(look.main([str(self.look), "look-only", str(skill / "scripts")]), 0)
        after = {name: json.loads((reviews / f"visual-check-{name}.review.json").read_text(encoding="utf-8")) for name in (1, 2)}
        self.assertEqual((shown, words, after[1]), ([], [], before[1]), "no new look and no new picture test")
        self.assertEqual({name: one["score"] for name, one in after[2]["criteria"].items()}, {name: one["score"] for name, one in bad["criteria"].items()})
        self.assertEqual((after[2]["criteria"][line]["note"], after[2]["criteria"][other]["note"]), (NOTE, before[2]["criteria"][other]["note"]))
        self.assertEqual((after[2]["verdict"], after[2]["automatic_failures"], after[2]["specific_defects"]),
                         ("fail", ["garbled_word"], [f"{line}: {NOTE}", *bad["specific_defects"][1:]]))

        # The whole way: a reader that names no place twice is asked once more by Skill 71, and then the page stays refused.
        if "notes_to_write_again" in Path(script).read_text(encoding="utf-8"):  # Skill 71 1.3.54
            for self.slips, ended in ((2, (0, "passed")), (4, (1, "refused"))):  # each look asks once by itself, and Skill 71 once for both
                self.reasons_asked = 0
                shown.clear()
                run = host.run_child([sys.executable, str(skill / "scripts/visual_repair.py"), str(self.look), "--look-only",
                                      "--builder-session", "the-builder", *named])
                self.assertEqual((run["exit_code"], json.loads(result.read_text(encoding="utf-8"))["status"]), ended, run)
                self.assertEqual((len(shown), self.reasons_asked), (2, 4), "the pictures are scored once")

        # A model that fails in the middle of the second look: a fresh reviewer finishes only that look; the first marks stay.
        def take(session):
            return host.run_child([sys.executable, "-m", "engine.host.pageworker.look", str(self.look), "look-only", str(skill / "scripts")],
                                  environment={"UFA_LOOK_CONNECTION": os.environ["UFA_LOOK_CONNECTION"], "OPENCLAW_SESSION_ID": session})

        self.slips = 0
        for old in reviews.glob("visual-check-*.review.json"):
            old.unlink()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        shown.clear(), words.clear()
        self.cut_looks = (2,)
        cut = take("look-session-one")
        self.assertEqual(cut["exit_code"], 1, cut)
        self.cut_looks = ()
        first = (reviews / "visual-check-1.review.json").read_bytes()
        self.assertFalse((reviews / "visual-check-2.review.json").exists(), "look 2 never came")
        seen = (len(shown), len(words))
        fresh = take("look-session-two")
        self.assertEqual(fresh["exit_code"], 0, fresh)
        self.assertEqual((reviews / "visual-check-1.review.json").read_bytes(), first, "the first look's marks stay as they were")
        second = json.loads((reviews / "visual-check-2.review.json").read_text(encoding="utf-8"))
        self.assertEqual((second["reviewer_session"], {one["score"] for one in second["criteria"].values()}), ("look-session-two", {9}))
        self.assertEqual((len(shown) - seen[0], len(words) - seen[1]), (1, 1), "only the missing look, by a fresh reviewer")
        self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["status"], "passed")

        # A model that fails in the third look: a fresh reviewer takes only the third look; the two looks stand.
        self.look_scores = {1: 6, 2: 10, 3: 9}
        for old in reviews.glob("visual-check-*.review.json"):
            old.unlink()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        shown.clear()
        self.cut_looks = (3,)
        cut = take("look-session-one")
        self.assertEqual(cut["exit_code"], 1, cut)
        self.cut_looks = ()
        two = {n: (reviews / f"visual-check-{n}.review.json").read_bytes() for n in (1, 2)}
        self.assertFalse((reviews / "visual-check-3.review.json").exists(), "look 3 never came")
        self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["status"], "third_look_needed")
        fresh = take("look-session-two")
        self.assertEqual(fresh["exit_code"], 0, fresh)
        self.assertEqual({n: (reviews / f"visual-check-{n}.review.json").read_bytes() for n in (1, 2)}, two,
                         "looks 1 and 2 stay as they were written")
        third = json.loads((reviews / "visual-check-3.review.json").read_text(encoding="utf-8"))
        self.assertEqual((third["reviewer_session"], {one["score"] for one in third["criteria"].values()}),
                         ("look-session-two", {9}))
        self.assertEqual(len(shown), 3, "the two looks and the third once: none is taken twice")
        verified = host.run_child([sys.executable, script, "verify", str(self.look), "--look-only"])
        ended = json.loads(result.read_text(encoding="utf-8"))
        self.assertEqual((verified["exit_code"], ended["status"], ended["counted"]), (0, "passed", [3]), ended)
        self.look_scores = {}

        # An answer without its list of automatic failures says so, after the first answer and after a second ask alike.
        self.slips, self.extra, self.missing = 0, (), ()
        for self.no_list, expected in (((1,), "look-no-list-1"), ((3,), "look-no-list-2")):
            self.extra = (2,) if self.no_list == (3,) else ()
            for old in reviews.glob("visual-check-*.review.json"):
                old.unlink()
            shown.clear()
            packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
            self.assertEqual(packet["exit_code"], 0, packet)
            said = take(expected)
            self.assertEqual(said["exit_code"], 1, said)
            self.assertIn("the model left out its list of automatic failures", said["error_output"])
        self.extra = self.no_list = ()
        self.missing = (1,)
        shown.clear()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        said = take("look-no-score")
        self.assertEqual(said["exit_code"], 1, said)
        self.assertIn("the model did not score every line of the look", said["error_output"])
        self.missing = ()

        # An automatic fail under a name that is not in the standard is asked again, and a name repeated is refused.
        self.slips, self.extra, self.missing, self.no_list = 0, (), (), ()
        for self.unknown, self.auto_fix, expected in (
                ({1: ["none"]}, [], 0), ({1: ["none"]}, ["none"], 1)):
            self.auto_asked = 0
            for old in reviews.glob("visual-check-*.review.json"):
                old.unlink()
            shown.clear()
            packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
            self.assertEqual(packet["exit_code"], 0, packet)
            said = take("look-unknown-name")
            self.assertEqual((said["exit_code"], self.auto_asked), (expected, 1), said)
            if expected == 0:
                self.assertEqual(json.loads((reviews / "visual-check-1.review.json").read_text(encoding="utf-8"))["automatic_failures"], [])
                self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["status"], "passed")
            else:
                self.assertIn("the model named an automatic failure that is not in the standard: none", said["error_output"])
        # A missing line with an unknown name is refused as a missing line alone: no re-ask is made.
        self.unknown, self.auto_fix, self.extra, self.missing = {1: ["none"]}, [], (), (1,)
        self.auto_asked = 0
        for old in reviews.glob("visual-check-*.review.json"):
            old.unlink()
        shown.clear()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        said = take("look-unknown-and-missing")
        self.assertEqual((said["exit_code"], self.auto_asked), (1, 0), said)
        self.assertIn("the model did not score every line of the look", said["error_output"])
        self.missing = ()

        # An extra line with an unknown name makes one re-ask only, the unknown one; its clean answer is accepted.
        self.unknown, self.auto_fix, self.extra = {1: ["none"]}, [], (1,)
        self.auto_asked = 0
        for old in reviews.glob("visual-check-*.review.json"):
            old.unlink()
        shown.clear(), told.clear()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        said = take("look-unknown-and-extra")
        self.assertEqual((said["exit_code"], self.auto_asked, len(told)), (0, 1, 0), said)
        self.assertEqual(json.loads(result.read_text(encoding="utf-8"))["status"], "passed")

        # The unknown re-ask itself returns an extra line: no second re-ask, so write_review refuses it.
        self.unknown, self.auto_fix, self.extra, self.auto_fix_extra = {1: ["none"]}, [], (), True
        self.auto_asked = 0
        for old in reviews.glob("visual-check-*.review.json"):
            old.unlink()
        shown.clear(), told.clear()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        said = take("look-unknown-reask-extra")
        self.assertEqual((said["exit_code"], self.auto_asked, len(told)), (1, 1, 0), said)
        self.assertIn("not asked for: ad_match", said["error_output"])
        self.auto_fix_extra = False

        # The unknown re-ask itself returns a missing line: refused as a missing line, not asked again.
        self.unknown, self.auto_fix, self.auto_fix_missing = {1: ["none"]}, [], True
        self.auto_asked = 0
        for old in reviews.glob("visual-check-*.review.json"):
            old.unlink()
        shown.clear()
        packet = host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        self.assertEqual(packet["exit_code"], 0, packet)
        said = take("look-unknown-reask-missing")
        self.assertEqual((said["exit_code"], self.auto_asked), (1, 1), said)
        self.assertIn("the model did not score every line of the look", said["error_output"])
        self.unknown, self.auto_fix, self.auto_fix_missing = {}, [], False

        # The average is Skill 71's to judge, over the whole page: the reviewer refuses no page for it, and Skill 71 still does.
        self.score = 8
        host.run_child([sys.executable, script, "packet", str(self.look), "--look-only", "--builder-session", "the-builder", *named])
        host.start_skill71_worker("company-a", "run-a", "reviewer", f"Score the page.\nlook_dir={self.look}")
        refused = json.loads(result.read_text(encoding="utf-8"))
        self.assertEqual((refused["status"], refused["reasons"]),
                         ("failed", [f"look {number}: the average is 8, needs 8.5" for number in (1, 2)]))


if __name__ == "__main__":
    unittest.main()
