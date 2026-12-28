"""page_models: measured families match through a provider prefix, a version tag and an Ollama cloud tag."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.page_models import words_for  # noqa: E402


class TestPageModels(unittest.TestCase):
    def test_flash_family_counted_as_proven_through_its_tags(self):
        for model in ("deepseek/deepseek-flash", "ollama/deepseek-v4.1-flash:cloud",
                      "ollama/deepseek-v4.1-flash:0813-cloud", "openrouter/deepseek/deepseek-v4.1-flash"):
            self.assertEqual(words_for(model), (True, None), model)

    def test_pro_family_refused_through_its_tags(self):
        for model in ("deepseek/deepseek-v4-pro", "ds/DeepSeek-V4-Pro", "ollama/deepseek-v4-pro:cloud"):
            may_start, words = words_for(model)
            self.assertFalse(may_start, model)
            self.assertIn("cannot see pictures", words)

    def test_unmeasured_model_goes_on_and_is_called_unproven(self):
        may_start, words = words_for("some/other-model")
        self.assertTrue(may_start)
        self.assertIn("some/other-model, is not proven for pages yet", words)


if __name__ == "__main__":
    unittest.main()
