import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TAGPILOT_HTML = ROOT / "apps" / "TagPilot" / "index.html"
DATASETS_JS = ROOT / "apps" / "Portal" / "static" / "js" / "datasets.js"


class TagPilotFrontendSecurityTests(unittest.TestCase):
    def test_provider_keys_are_not_persisted_in_browser_storage(self):
        text = TAGPILOT_HTML.read_text(encoding="utf-8")

        self.assertNotIn("getProviderKeyStorageName", text)
        self.assertNotRegex(text, re.compile(r"localStorage\.(?:getItem|setItem)\([^)]*ApiKey"))
        self.assertNotRegex(text, re.compile(r"localStorage\.setItem\([^,]+,\s*apiKeyInputs"))

    def test_dataset_list_does_not_render_api_values_as_html(self):
        text = DATASETS_JS.read_text(encoding="utf-8")

        self.assertNotIn("tr.innerHTML", text)
        self.assertIn("anchor.textContent = d.display || d.name", text)
        self.assertIn("button.dataset[action] = datasetName", text)


if __name__ == "__main__":
    unittest.main()
