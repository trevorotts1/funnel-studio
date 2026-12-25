"""F104-A5: a job that ends without success says whether Skill 6's stored sign-in is dead, in an exit of its own."""
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO))

from engine.api import command  # noqa: E402
from engine.host import compose  # noqa: E402

TOKEN = "GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN"


class DeadSignIn(unittest.TestCase):
    def ended(self, engine_exit, skill6_exit, skill_said="STOP_AUTH_CONTEXT: the stored sign-in opened no account"):
        """The sandbox's entry, with an engine that ends with one code after a skill said this, and a Skill 6 sign-in that ends with the other."""
        hosts = []

        def make_dispatcher(company_id, host):
            hosts.append(host)
            return types.SimpleNamespace(store=None, refuse=None)

        def run_main(argv, compose):
            compose()
            hosts[0].run_child([sys.executable, "-c", "import sys; print(sys.argv[1], file=sys.stderr)", skill_said])
            return engine_exit

        with tempfile.TemporaryDirectory() as folder:
            tools = Path(folder, "tools")
            tools.mkdir()
            (tools / "seed-ghl-auth.py").write_text(f"import os, sys\nprint('an-id-token')\nsys.exit(int(os.environ['{TOKEN}']))\n")
            commands = types.ModuleType("ufa.campaign.commands")
            commands.run = types.SimpleNamespace(main=run_main)
            with mock.patch.dict(sys.modules, {"ufa.campaign.commands": commands}), \
                    mock.patch.dict("os.environ", {TOKEN: str(skill6_exit)}), \
                    mock.patch.object(command, "engine_imports"), mock.patch.object(command, "make_dispatcher", make_dispatcher), \
                    mock.patch.object(command, "pack_root", return_value=folder), \
                    mock.patch.object(compose.EngineHost, "skill_folder", return_value=folder):
                return compose.main(["--client", "company-a", "--run", "run-a", "--action", "page.install"])

    def test_only_a_dead_token_gives_the_exit_the_app_reads(self):
        self.assertEqual([self.ended(3, 3), self.ended(4, 3)], [compose.SIGN_IN_OVER] * 2)
        self.assertEqual(self.ended(3, 0), 3)  # the engine's own "refused"
        self.assertEqual(self.ended(4, 2), 4)  # no answer from the sign-in service says nothing about the token
        self.assertEqual(self.ended(0, 3), 0)  # the work is done
        for said in ("Error: Firebase refresh token is set but token refresh failed.", "ghl_auth.AuthBridgeError: REFUSE (P4): token mint FAILED"):
            self.assertEqual(self.ended(4, 3, said), compose.SIGN_IN_OVER, said)
        app = (REPO / "apps/web/src/lib/sandbox.ts").read_text(encoding="utf-8")
        self.assertIn(f"SIGN_IN_OVER_EXIT_CODE = {compose.SIGN_IN_OVER};", app)

    def test_a_command_refused_for_its_own_reason_keeps_it_while_the_token_is_dead(self):
        for said in ("This page is not in the campaign.", "The page now waits as a draft."):
            self.assertEqual(self.ended(3, 3, said), 3, said)


if __name__ == "__main__":
    unittest.main()
