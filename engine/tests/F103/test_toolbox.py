"""F103 toolbox tests: standard library only, stand-in pack and stand-in browser, no network."""
from __future__ import annotations

import ast
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.toolbox import (  # noqa: E402
    BOX_LANES,
    MAX_BLOCK_BYTES,
    PackError,
    PageError,
    SignInError,
    SkillPack,
    Toolbox,
    ToolboxNotAvailable,
    browser_lane,
    choose_lane,
    lane_report,
    signin_report,
    validate_block_plan,
    validate_installed_blocks,
)
from engine.host.toolbox.pages import _duplicate_ids  # noqa: E402
import _minipack as mp  # noqa: E402

TOOLBOX_DIR = REPO_ROOT / "engine" / "host" / "toolbox"
HTML_STYLE = '<style id="shared-style">.page{color:#123456;font-family:Georgia,serif}</style>'
LIFTED = 10 ** 12


def section(ident, word, size=100_000, filler="a"):
    return '<section id="%s"><h2>%s</h2><p>%s</p></section>' % (ident, word, filler * size)


def block(text, place, name):
    data = text.encode("utf-8")
    return {"name": name, "place": place, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
            "code": text}


class World:
    def __init__(self, test, **pack_kwargs):
        temp = tempfile.TemporaryDirectory()
        test.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.pack_root = mp.write_pack(self.root / "pack", **pack_kwargs)
        self.workspace = self.root / "work"
        self.empty_home = self.root / "empty_home"
        self.pack = SkillPack(self.pack_root)
        self.blocks = self.pack.import_engine_module("ufa.adapters.skill06.blocks")
        self.method_picker = self.pack.load_skill_module(6, "tools/ghl_method.py")
        self.adapter = mp.StandInSkill6(self.blocks.plan_blocks, self.method_picker.classify_page_from_html)
        self.splitter = mp.StandInSplit()
        self.settings = {"PLANTED_SETTING": "planted-setting-value-xyz"}
        self.environ = {"PATH": "", "HOME": str(self.empty_home)}
        self.toolbox = self.make_toolbox()
        self.adapter.host = self.toolbox.host

    def make_toolbox(self, **kwargs):
        options = dict(engine=self.adapter, splitter=self.splitter, settings=self.settings, environ=self.environ)
        options.update(kwargs)
        return Toolbox(self.pack_root, self.workspace, **options)


def read_toolbox_sources():
    return {path.name: path.read_text(encoding="utf-8") for path in sorted(TOOLBOX_DIR.glob("*.py"))}


def imported_modules(source):
    names = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module.split(".")[0])
    return names


class A1PackAndEntryPoints(unittest.TestCase):
    def test_a1_skills_entry_points_found_and_checked_with_no_openclaw_present(self):
        world = World(self)
        report = world.toolbox.prepare()
        self.assertEqual(("ultimate-funnel-ai", 1, "1.0.0"), (report["pack"], report["format"], report["version"]))
        self.assertEqual({6, 44, 71}, set(report["skills"]))
        expected_versions = {6: "v27.1.122", 44: "v2.1.55", 71: "1.3.43"}
        for number, version in expected_versions.items():
            info = report["skills"][number]
            self.assertEqual(version, info["version"])
            self.assertTrue(Path(info["folder"]).is_dir())
            self.assertTrue(str(Path(info["folder"])).startswith(str(world.pack_root.resolve())))
            for entry in info["entry_points"]:
                self.assertTrue((world.pack_root / entry).is_file(), entry)
                self.assertTrue(entry.startswith(info["relative_folder"] + "/"))
        self.assertIn("44-convert-and-flow-operator/tools/engine/caf", report["skills"][44]["entry_points"])
        self.assertIn("71-blackceo-signature-page/verify.sh", report["skills"][71]["entry_points"])
        self.assertEqual(report["skills"][6]["folder"], world.toolbox.host.skill_folder(6))
        self.assertEqual(report["skills"][44]["folder"], world.toolbox.host.skill_folder(44))
        self.assertEqual(report["skills"][71]["folder"], world.toolbox.host.skill_folder(71))
        self.assertIsNone(world.toolbox.host.skill_folder(99))
        # With an empty home folder and an empty PATH there is no folder, program or port to find:
        # entry points come from the pack only, and nothing in the toolbox opens a socket.
        self.assertFalse((world.empty_home / ".openclaw").exists())
        self.assertEqual([], list(world.empty_home.glob("*")))
        self.assertFalse((world.workspace / "home").exists())
        sources = read_toolbox_sources()
        forbidden = {"socket", "urllib", "http", "ssl", "ftplib", "smtplib", "requests", "httpx"}
        for name, source in sources.items():
            self.assertEqual(set(), imported_modules(source) & forbidden, name)

    def test_a1_missing_or_broken_entry_point_stops_before_use(self):
        cases = (
            ("missing", {"skip": ("71-blackceo-signature-page/verify.sh",)},
             "71-blackceo-signature-page/verify.sh"),
            ("broken python", {"overrides": {"71-blackceo-signature-page/scripts/write_intake.py": "def broken(:\n"}},
             "71-blackceo-signature-page/scripts/write_intake.py"),
            ("not a script", {"overrides": {"44-convert-and-flow-operator/tools/engine/caf": "exit 0\n"}},
             "44-convert-and-flow-operator/tools/engine/caf"),
            ("empty entry", {"overrides": {"06-ghl-install-pages/tools/ghl_auth.py": "\n"}},
             "06-ghl-install-pages/tools/ghl_auth.py"),
        )
        for label, kwargs, named in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                mp.write_pack(root / "pack", **kwargs)
                toolbox = Toolbox(root / "pack", root / "work", environ={"PATH": "", "HOME": str(root / "home")})
                with self.assertRaises(PackError) as caught:
                    toolbox.prepare()
                self.assertIn(named, str(caught.exception))
                self.assertEqual(named, caught.exception.file)


class A2ChangedPackFile(unittest.TestCase):
    def test_a2_changed_pack_file_stops_the_run_and_names_the_file(self):
        world = World(self)
        self.assertEqual("1.0.0", world.toolbox.prepare()["version"])
        rel = "44-convert-and-flow-operator/tools/bonus_access_decision.py"
        target = world.pack_root / rel
        target.write_bytes(target.read_bytes() + b"\n# changed after the check\n")
        with self.assertRaises(PackError) as caught:
            world.toolbox.start_split(mp.split_command(approval_refs=["approval-1"]))
        self.assertIn(rel, str(caught.exception))
        self.assertEqual(rel, caught.exception.file)
        self.assertEqual([], world.splitter.handled, "the run stopped before the engine was called")
        with self.assertRaises(PackError) as install_caught:
            world.toolbox.install_page(mp.install_command(), HTML_STYLE + section("alpha", "ALPHAONE"))
        self.assertIn(rel, str(install_caught.exception))
        self.assertEqual([], world.adapter.handled)

    def test_a2_missing_or_unexpected_pack_file_is_named(self):
        world = World(self)
        gone = "71-blackceo-signature-page/verify.sh"
        (world.pack_root / gone).unlink()
        with self.assertRaises(PackError) as caught:
            world.toolbox.prepare()
        self.assertIn(gone, str(caught.exception))
        self.assertEqual(gone, caught.exception.file)

        other = World(self)
        extra_rel = "06-ghl-install-pages/tools/not-in-the-pack.py"
        (other.pack_root / extra_rel).write_text("print('unexpected')\n", encoding="utf-8")
        with self.assertRaises(PackError) as extra_caught:
            other.toolbox.prepare()
        self.assertIn(extra_rel, str(extra_caught.exception))
        self.assertEqual(extra_rel, extra_caught.exception.file)


class A3LaneReport(unittest.TestCase):
    def test_a3_lane_report_never_offers_a_box_lane(self):
        report = lane_report()
        self.assertEqual({"lane": "cloud_browser", "label": "cloud browser"}, report["browser"])
        self.assertEqual({"lane": "cloud_browser"}, browser_lane())
        self.assertEqual(["cloud_browser"], report["offered"])
        self.assertEqual(["openclaw_extension", "agent_browser"], [entry["lane"] for entry in report["box_lanes"]])
        box_names = {entry["lane"] for entry in BOX_LANES}
        self.assertEqual(box_names, set(report["not_available"]))
        for entry in report["box_lanes"]:
            self.assertIs(False, entry["available"])
            self.assertEqual("not available", entry["state"])
            self.assertNotIn(entry["lane"], report["offered"])
        self.assertEqual("cloud browser", report["browser"]["label"])
        lanes = report["probes"]["lanes"]
        self.assertIs(True, lanes["playwright"]["available"])
        for lane in ("openclaw_extension", "agent_browser", "computer_use"):
            self.assertIs(False, lanes[lane]["available"])
        for offered in report["offered"]:
            self.assertNotIn(offered, box_names)
        self.assertEqual("cloud_browser", choose_lane())
        self.assertEqual("cloud_browser", choose_lane("cloud_browser"))
        self.assertEqual("cloud_browser", choose_lane("playwright"))
        from engine.host.toolbox import LaneError
        for lane in ("openclaw_extension", "agent_browser", "OpenClaw Chrome extension", "agent-browser", "other"):
            with self.subTest(lane=lane), self.assertRaises(LaneError):
                choose_lane(lane)


class A4SignIn(unittest.TestCase):
    def test_a4_missing_signin_gives_skill6_instruction_and_no_browser_opens(self):
        world = World(self)
        log = world.root / "auth.log"
        before = set(sys.modules)
        report = world.toolbox.signin_state({"state": "not_linked", "last_worked_at": None, "note": None},
                                            auth_env={"MINIPACK_AUTH_LOG": str(log)})
        self.assertEqual("not_linked", report["state"])
        self.assertIs(False, report["linked"])
        self.assertEqual(mp.SKILL6_AUTH_MESSAGE, report["instruction"])
        records = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual([{"night": "1", "has_token": False, "seed_code": None}], records)
        self.assertTrue((world.workspace / "auth-runtime").is_dir(), "the auth side file stays outside the pack")
        added = [name for name in set(sys.modules) - before
                 if "playwright" in name or "browser_manager" in name or name.startswith("skill6_")]
        self.assertEqual([], added, "no browser module was loaded")

    def test_a4_dead_signin_gives_skill6_instruction_and_no_value_or_browser(self):
        world = World(self)
        log = world.root / "auth-dead.log"
        planted = "planted-refresh-value-9f3a"
        seeds = []

        def dead_seed(session, out, env):
            seeds.append((session, str(out)))
            return 3

        report = world.toolbox.signin_state(
            {"state": "needs_attention", "last_worked_at": "2026-12-22T14:10:00Z", "note": "Sign in again."},
            auth_env={"MINIPACK_AUTH_LOG": str(log), "GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN": planted},
            seed_runner=dead_seed)
        self.assertEqual("needs_attention", report["state"])
        self.assertIs(False, report["linked"])
        self.assertEqual(mp.SKILL6_AUTH_MESSAGE, report["instruction"])
        self.assertEqual(1, len(seeds))
        records = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual([{"night": "1", "has_token": True, "seed_code": 3}], records)
        self.assertNotIn(planted, json.dumps(report))
        self.assertNotIn(planted, log.read_text(encoding="utf-8"))
        self.assertFalse(any("playwright" in name or "browser_manager" in name for name in sys.modules))

    def test_a4_linked_signin_needs_no_instruction_and_a_value_field_is_refused(self):
        world = World(self)
        log = world.root / "auth-linked.log"
        report = world.toolbox.signin_state({"state": "linked", "last_worked_at": "2026-12-22T14:10:00Z", "note": None},
                                            auth_env={"MINIPACK_AUTH_LOG": str(log)})
        self.assertEqual({"state": "linked", "linked": True, "last_worked_at": "2026-12-22T14:10:00Z", "note": None,
                          "instruction": None}, report)
        self.assertFalse(log.exists(), "a linked sign-in asks Skill 6 nothing")
        planted = "planted-token-value-7c2d"
        for bad in ({"state": "linked", "last_worked_at": None, "note": None, "token": planted},
                    {"state": "needs_attention", "last_worked_at": None, "note": None, "refresh_token": planted}):
            with self.subTest(bad=sorted(bad)), self.assertRaises(SignInError) as caught:
                world.toolbox.signin_state(bad)
            self.assertNotIn(planted, str(caught.exception))
        with self.assertRaises(SignInError):
            signin_report({"state": "unknown", "last_worked_at": None, "note": None})
        with self.assertRaises(SignInError):
            signin_report({"state": "linked", "last_worked_at": "yesterday", "note": None})


class A5GatesAndHostingSearch(unittest.TestCase):
    def test_a5_publish_gate_and_approval_gate_are_reached_unchanged(self):
        world = World(self)
        refused_publish = mp.publish_command(approval_refs=[])
        answer = world.toolbox.publish(refused_publish)
        self.assertEqual(("refused", "not_authorized"), (answer["state"], answer["failure_code"]))
        self.assertIn("owner's yes", answer["message"])
        self.assertEqual([refused_publish], world.adapter.handled, "the command reached the gate unchanged")
        allowed_publish = mp.publish_command(approval_refs=["approval-1"])
        answer = world.toolbox.publish(allowed_publish)
        self.assertEqual("done", answer["state"])
        self.assertEqual(allowed_publish, world.adapter.handled[-1])

        refused_split = mp.split_command(approval_refs=[])
        answer = world.toolbox.start_split(refused_split)
        self.assertEqual(("refused", "not_authorized"), (answer["state"], answer["failure_code"]))
        self.assertEqual([refused_split], world.splitter.handled)
        allowed_split = mp.split_command(approval_refs=["approval-1"])
        answer = world.toolbox.start_split(allowed_split)
        self.assertEqual("done", answer["state"])
        self.assertEqual(allowed_split, world.splitter.handled[-1])

        html_b = HTML_STYLE + section("beta", "BETASECOND", 1000)
        mp.seed_revision(world.toolbox.host, "company_demo_a", "run_f103", html_b, version="B")
        second = mp.install_command(command_id="cmd_second", version="B", revision=1, page_id="page-2",
                                    approval_refs=["approval-1"])
        outcome = world.toolbox.second_version(second, html_b)
        self.assertEqual("done", outcome["state"], outcome["message"])
        self.assertEqual(second, world.adapter.handled[-1], "the second version reached page.install unchanged")

    def test_a5_no_call_to_any_hosting_service_exists_in_the_toolbox(self):
        sources = read_toolbox_sources()
        forbidden_words = [
            "ver" + "cel", "net" + "lify", "cloud" + "flare", "hero" + "ku", "pages." + "dev",
            "render." + "com", "github." + "io", "url" + "open", "requ" + "ests", "htt" + "px",
            "http." + "client", "sock" + "et", "http://", "https://",
        ]
        network_modules = {"socket", "urllib", "http", "ssl", "ftplib", "smtplib", "requests", "httpx"}
        for name, source in sources.items():
            lower = source.lower()
            for word in forbidden_words:
                self.assertNotIn(word, lower, "%s mentions %r" % (name, word))
            self.assertEqual(set(), imported_modules(source) & network_modules, name)


class A6MethodPickerRefusal(unittest.TestCase):
    def _install(self, world, html, *, page_key, page_spec=None, page_id=None):
        mp.seed_revision(world.toolbox.host, "company_demo_a", "run_f103", html, page_key=page_key, version="A", revision=1)
        command = mp.install_command(command_id="cmd_" + page_key, page_key=page_key, version="A", revision=1,
                                     page_id=page_id)
        return world.toolbox.install_page(command, html, page_spec=page_spec)

    def test_a6_over_256kb_page_is_installed_as_blocks_and_embed_answer_is_refused(self):
        world = World(self)
        html = HTML_STYLE + section("s1", "FIRSTPART", 150_000, "a") + section("s2", "SECONDPART", 150_000, "b")
        self.assertGreater(len(html.encode("utf-8")), 256 * 1024)
        outcome = self._install(world, html, page_key="bigpage")
        self.assertEqual("done", outcome["state"], outcome["message"])
        self.assertIs(True, outcome["embed_refused"])
        self.assertEqual(mp.EMBED_METHOD, outcome["method"])
        self.assertEqual([1, 2], [block["place"] for block in outcome["blocks"]])
        self.assertIn("never embeds an outside page", outcome["message"])
        self.assertEqual(["page.install"], [command["action"] for command in world.adapter.handled])
        page = next(iter(world.adapter.pages.values()))
        codes = [block["code"] for block in page["blocks"]]
        self.assertEqual(html, "".join(codes))
        self.assertIn(HTML_STYLE, codes[0])
        self.assertLess("".join(codes).find("FIRSTPART"), "".join(codes).find("SECONDPART"))
        self.assertIn("FIRSTPART", codes[0])
        self.assertIn("SECONDPART", codes[1])
        self.assertNotIn("<iframe", "".join(codes).lower())
        for block in page["blocks"]:
            self.assertLessEqual(len(block["code"].encode("utf-8")), MAX_BLOCK_BYTES)

    def test_a6_outside_framework_page_stops_with_a_plain_reason_and_no_embed(self):
        world = World(self)
        html = ('<section id="fw"><h2>OUTSIDE TOOL</h2><p>copy</p>'
                '<script src="https://cdn.example.test/react.production.min.js"></script></section>')
        outcome = self._install(world, html, page_key="fwpage")
        self.assertEqual("refused", outcome["state"])
        self.assertIs(True, outcome["embed_refused"])
        self.assertEqual(mp.EMBED_METHOD, outcome["method"])
        self.assertEqual([], outcome["blocks"])
        self.assertIs(True, outcome["engine_called"])
        self.assertIn("outside script framework", outcome["message"])
        self.assertIn("never embeds an outside page", outcome["message"])
        self.assertEqual(["page.install"], [command["action"] for command in world.adapter.handled])
        self.assertEqual({}, world.adapter.pages, "no page and no embed were written")
        self.assertEqual([], world.adapter.append_calls)

    def test_a6_marked_advanced_page_refuses_embed_and_installs_blocks_or_stops_plain(self):
        world = World(self)
        html = '<section id="adv"><h2>ADVANCED PAGE</h2><p>short copy</p></section>'
        outcome = self._install(world, html, page_key="advpage", page_spec={"complexity": "advanced"})
        self.assertIn(outcome["state"], ("done", "refused"))
        self.assertIs(True, outcome["embed_refused"])
        self.assertEqual(mp.EMBED_METHOD, outcome["method"])
        self.assertIn("never embeds an outside page", outcome["message"])
        self.assertEqual(["page.install"], [command["action"] for command in world.adapter.handled])
        if outcome["state"] == "done":
            self.assertIn("marked advanced", outcome["message"])
            self.assertEqual([1], [block["place"] for block in outcome["blocks"]])
            page = next(iter(world.adapter.pages.values()))
            self.assertNotIn("<iframe", page["blocks"][0]["code"].lower())
        else:
            self.assertEqual({}, world.adapter.pages)

    def test_a6_unsplittable_over_256kb_page_stops_with_a_plain_reason(self):
        world = World(self)
        html = HTML_STYLE + section("one", "ONEBIGPART", 300_000, "c")
        outcome = self._install(world, html, page_key="unsplit")
        self.assertEqual("refused", outcome["state"])
        self.assertIs(True, outcome["embed_refused"])
        self.assertIs(False, outcome["engine_called"])
        self.assertEqual([], outcome["blocks"])
        self.assertIn("over 256 KB", outcome["message"])
        self.assertIn("was not installed", outcome["message"])
        self.assertEqual([], world.adapter.handled)
        self.assertEqual({}, world.adapter.pages)


class A7CodeBlocks(unittest.TestCase):
    def test_a7_blocks_in_order_style_first_unique_ids_version_b_and_second_run(self):
        world = World(self)
        html_a = HTML_STYLE + section("alpha", "ALPHAONE", 100_000, "a") + section("beta", "BETATWO", 100_000, "b") + \
            section("gamma", "GAMMATHREE", 100_000, "c")
        mp.seed_revision(world.toolbox.host, "company_demo_a", "run_f103", html_a, page_key="solo", version="A", revision=1)
        first_cmd = mp.install_command(command_id="cmd_a1", page_key="solo", version="A", revision=1, page_id=None)
        first = world.toolbox.install_page(first_cmd, html_a)
        self.assertEqual("done", first["state"], first["message"])
        self.assertEqual([1, 2, 3], [block["place"] for block in first["blocks"]])
        self.assertEqual(3, len({block["name"] for block in first["blocks"]}))
        page_a = world.adapter.pages["page-1"]
        codes = [block["code"] for block in page_a["blocks"]]
        self.assertEqual(html_a, "".join(codes))
        self.assertIn(HTML_STYLE, codes[0])
        joined_a = "".join(codes)
        self.assertLess(joined_a.find("ALPHAONE"), joined_a.find("BETATWO"))
        self.assertLess(joined_a.find("BETATWO"), joined_a.find("GAMMATHREE"))
        self.assertEqual([], _duplicate_ids(joined_a))
        for block in page_a["blocks"]:
            self.assertLessEqual(len(block["code"].encode("utf-8")), MAX_BLOCK_BYTES)
        self.assertEqual(["solo-b01", "solo-b02", "solo-b03"], [call["name"] for call in world.adapter.append_calls])

        # A second run (now naming the page) reaches the adapter, which reuses every unchanged block.
        second_cmd = mp.install_command(command_id="cmd_a2", page_key="solo", version="A", revision=1, page_id="page-1")
        second = world.toolbox.install_page(second_cmd, html_a)
        self.assertEqual("done", second["state"], second["message"])
        self.assertIs(True, second["engine_called"])
        self.assertEqual(3, len(world.adapter.append_calls), "a second run adds no block twice")
        self.assertEqual(3, len(world.adapter.pages["page-1"]["blocks"]))
        self.assertEqual([block["sha256"] for block in first["blocks"]], [block["sha256"] for block in second["blocks"]])
        # The very same run again is answered from the toolbox without calling the adapter at all.
        third = world.toolbox.install_page(second_cmd, html_a)
        self.assertIs(False, third["engine_called"])
        self.assertEqual(3, len(world.adapter.append_calls))
        self.assertEqual(3, len(world.adapter.pages["page-1"]["blocks"]))
        # A fresh toolbox (a new job process) also adds no block twice: the adapter reuses by digest.
        world.adapter.host = world.toolbox.host
        fresh = world.make_toolbox(engine=world.adapter, splitter=world.splitter)
        fourth = fresh.install_page(second_cmd, html_a)
        self.assertEqual("done", fourth["state"])
        self.assertIs(True, fourth["engine_called"])
        self.assertEqual(3, len(world.adapter.append_calls))
        self.assertEqual(3, len(world.adapter.pages["page-1"]["blocks"]))

        # Version B is installed the same way on its own page.
        html_b = HTML_STYLE + section("delta", "DELTAONE", 100_000, "d") + section("epsilon", "EPSILONTWO", 100_000, "e")
        mp.seed_revision(world.toolbox.host, "company_demo_a", "run_f103", html_b, page_key="solo", version="B", revision=1)
        cmd_b = mp.install_command(command_id="cmd_b1", page_key="solo", version="B", revision=1, page_id="page-2",
                                   funnel_id="funnel-1")
        version_b = world.toolbox.second_version(cmd_b, html_b)
        self.assertEqual("done", version_b["state"], version_b["message"])
        self.assertEqual([1, 2], [block["place"] for block in version_b["blocks"]])
        self.assertEqual(cmd_b, world.adapter.handled[-1])
        page_b = world.adapter.pages["page-2"]
        codes_b = [block["code"] for block in page_b["blocks"]]
        self.assertEqual(html_b, "".join(codes_b))
        self.assertIn(HTML_STYLE, codes_b[0])
        joined_b = "".join(codes_b)
        self.assertLess(joined_b.find("DELTAONE"), joined_b.find("EPSILONTWO"))
        self.assertEqual([], _duplicate_ids(joined_b))
        self.assertEqual(3, len(world.adapter.pages["page-1"]["blocks"]), "version A's page is untouched")
        appends_after_b = len(world.adapter.append_calls)
        self.assertEqual(5, appends_after_b)
        again_b = world.make_toolbox(engine=world.adapter, splitter=world.splitter).second_version(cmd_b, html_b)
        self.assertEqual("done", again_b["state"])
        self.assertEqual(appends_after_b, len(world.adapter.append_calls), "a second version B run adds no block twice")
        self.assertEqual(2, len(world.adapter.pages["page-2"]["blocks"]))

    def test_a7_duplicate_id_across_blocks_stops_with_a_plain_reason_before_installing(self):
        world = World(self)
        html = (HTML_STYLE + '<section id="one"><h2>ONEPART</h2><p>first</p></section>'
                '<section id="two"><h2>TWOPART</h2><p>second</p><div id="one">same id again</div></section>')
        mp.seed_revision(world.toolbox.host, "company_demo_a", "run_f103", html, page_key="dupe", version="A", revision=1)
        outcome = world.toolbox.install_page(mp.install_command(command_id="cmd_dupe", page_key="dupe"), html)
        self.assertEqual("refused", outcome["state"])
        self.assertIs(False, outcome["engine_called"])
        self.assertEqual([], outcome["blocks"])
        self.assertIn("used more than once", outcome["message"])
        self.assertIn("'one'", outcome["message"])
        self.assertEqual([], world.adapter.handled)

    def test_a7_validator_refuses_style_late_out_of_order_repeated_names_and_big_block(self):
        early = '<section id="a"><h2>AAA</h2><p>one</p></section>'
        late = '<style>.x{color:red}</style><section id="b"><h2>BBB</h2><p>two</p></section>'
        style_late_html = early + late
        plan = {"page_key": "p", "blocks": [block(early, 1, "p-b01"), block(late, 2, "p-b02")]}
        with self.assertRaises(PageError) as caught:
            validate_block_plan(plan, style_late_html)
        self.assertIn("shared style must be in the first block", str(caught.exception))

        swapped = {"page_key": "p", "blocks": [dict(block(early, 1, "p-b01"), place=2), dict(block(late, 2, "p-b02"), place=1)]}
        with self.assertRaises(PageError) as caught:
            validate_block_plan(swapped, style_late_html)
        self.assertIn("out of section order", str(caught.exception))

        repeated = {"page_key": "p", "blocks": [block(early, 1, "p-b01"), block(late, 2, "p-b01")]}
        with self.assertRaises(PageError) as caught:
            validate_block_plan(repeated, style_late_html)
        self.assertIn("appears twice", str(caught.exception))

        big = "<section id='big'><h2>BIG</h2><p>" + "z" * (MAX_BLOCK_BYTES + 10) + "</p></section>"
        with self.assertRaises(PageError) as caught:
            validate_block_plan({"blocks": [block(big, 1, "p-b01")]}, big)
        self.assertIn("over 256 KB", str(caught.exception))

        first_dup = '<section id="same"><h2>ONE</h2></section>'
        second_dup = '<section id="same"><h2>TWO</h2></section>'
        with self.assertRaises(PageError) as caught:
            validate_block_plan({"blocks": [block(first_dup, 1, "p-b01"), block(second_dup, 2, "p-b02")]},
                                first_dup + second_dup)
        self.assertIn("'same' is used more than once", str(caught.exception))

        with self.assertRaises(PageError):
            validate_installed_blocks([{"name": "p-b02", "place": 2, "bytes": 10, "sha256": "a" * 64},
                                       {"name": "p-b01", "place": 1, "bytes": 10, "sha256": "b" * 64}])
        with self.assertRaises(PageError):
            validate_installed_blocks([{"name": "p-b01", "place": 1, "bytes": 10, "sha256": "a" * 64},
                                       {"name": "p-b01", "place": 2, "bytes": 10, "sha256": "b" * 64}])

    def test_a7_a_planner_that_puts_style_late_is_refused_by_the_toolbox_before_install(self):
        world = World(self)
        html = '<section id="a"><h2>AAA</h2><p>one</p></section><style>.x{}</style>'
        first = html[:html.index("<style")]
        second = html[html.index("<style"):]

        def bad_planner(code, page_key, existing_blocks):
            return {"page_key": page_key, "blocks": [block(first, 1, "solo-b01"), block(second, 2, "solo-b02")]}

        toolbox = world.make_toolbox(blocks_planner=bad_planner)
        mp.seed_revision(toolbox.host, "company_demo_a", "run_f103", html, page_key="late", version="A", revision=1)
        outcome = toolbox.install_page(mp.install_command(command_id="cmd_late", page_key="late"), html)
        self.assertEqual("refused", outcome["state"])
        self.assertIs(False, outcome["engine_called"])
        self.assertIn("shared style must be in the first block", outcome["message"])
        self.assertEqual([], world.adapter.handled)


class HostChildTests(unittest.TestCase):
    def test_host_run_child_uses_clean_home_redacts_named_settings_and_times_out(self):
        world = World(self)
        script = "import os; print(os.environ.get('PLANTED_SETTING','')); print(os.environ.get('HOME',''))"
        result = world.toolbox.host.run_child([sys.executable, "-c", script],
                                              optional_settings=("PLANTED_SETTING",),
                                              folder=str(world.workspace))
        self.assertEqual(0, result["exit_code"], result["error_output"])
        self.assertIs(False, result["timed_out"])
        self.assertNotIn("planted-setting-value-xyz", result["output"])
        self.assertIn("[hidden]", result["output"])
        self.assertIn(str(world.workspace / "home"), result["output"])
        with self.assertRaises(ToolboxNotAvailable) as caught:
            world.toolbox.host.run_child([sys.executable, "-c", "pass"], settings=("MISSING_SETTING",))
        self.assertIn("MISSING_SETTING", str(caught.exception))
        slow = world.toolbox.host.run_child([sys.executable, "-c", "import time; time.sleep(2)"], timeout_seconds=0.05)
        self.assertIs(True, slow["timed_out"])

    def test_host_uses_the_packs_own_not_available_class_when_the_engine_defines_one(self):
        saved = {name: module for name, module in list(sys.modules.items())
                 if name == "ufa" or name.startswith("ufa.")}
        for name in saved:
            sys.modules.pop(name, None)
        extra = mp.ENGINE_INTERFACES + "class NotAvailable(Refusal):\n    code = 'unavailable'\n"
        try:
            world = World(self, overrides={"86-ultimate-funnel-ai/ufa/core/contracts/interfaces.py": extra})
            with self.assertRaises(Exception) as caught:
                world.toolbox.host.run_child([sys.executable, "-c", "pass"], settings=("MISSING_SETTING",))
            self.assertEqual("NotAvailable", type(caught.exception).__name__)
            self.assertEqual("unavailable", getattr(caught.exception, "code", None))
            self.assertIn("MISSING_SETTING", str(caught.exception))
        finally:
            for name in [key for key in sys.modules if key == "ufa" or key.startswith("ufa.")]:
                sys.modules.pop(name, None)
            sys.modules.update(saved)


if __name__ == "__main__":
    unittest.main()
