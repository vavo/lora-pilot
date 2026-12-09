"""The shell keeps the v6 sidebar order, reaches every old page, and keeps primary buttons readable."""
import re
import unittest
from pathlib import Path


STATIC = Path(__file__).resolve().parents[1] / "apps" / "Portal" / "static"


def luminance(hex_colour):
    channels = [int(hex_colour[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    linear = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


class PortalShellTests(unittest.TestCase):
    def test_sidebar_order_and_every_section_reachable(self):
        index = (STATIC / "index.html").read_text(encoding="utf-8")
        main = (STATIC / "js" / "main.js").read_text(encoding="utf-8")
        nav = index[index.index('<nav class="nav"'):index.index("</nav>")]
        labels = re.findall(r'<span class="nav-label">([^<]+)</span>', nav)
        self.assertEqual(labels[:8], ["Dashboard", "Generate", "Models", "Datasets", "LoRAs", "Gallery", "Services", "Settings"])
        sections = set(re.findall(r'data-section="([a-z]+)"', nav))
        declared = set(re.search(r"const sections = \[([^\]]+)\]", main).group(1).replace('"', "").replace(" ", "").split(","))
        # The classic training form and the full TagPilot have no sidebar entry: Advanced training links the form,
        # Datasets has "Open TagPilot". "New LoRA" on the LoRAs page opens #loras/new, not the form.
        self.assertLessEqual(sections, declared)
        self.assertEqual(declared - sections, {"trainpilot", "tagpilot"})
        self.assertNotIn("Caption images", nav)
        self.assertIn('href="#trainpilot" data-open-section="trainpilot"', (STATIC / "views" / "dpipe.html").read_text(encoding="utf-8"))
        self.assertIn('id="ds-open-tagpilot" class="btn" href="#tagpilot" data-open-section="tagpilot"', (STATIC / "views" / "datasets.html").read_text(encoding="utf-8"))
        self.assertIn('href="#loras/new"', (STATIC / "views" / "loras.html").read_text(encoding="utf-8"))
        self.assertNotIn('href="#trainpilot"', (STATIC / "views" / "loras.html").read_text(encoding="utf-8"))
        self.assertTrue((STATIC / "views" / "generate.html").exists())

    def test_status_bar_and_theme_choices(self):
        index = (STATIC / "index.html").read_text(encoding="utf-8")
        for element in ("statusbar-jobs", "statusbar-up", "statusbar-gpu", "statusbar-disk", "jobs-tray", "copilot-fab"):
            self.assertIn(f'id="{element}"', index)
        self.assertEqual(re.findall(r'data-theme-choice="([a-z]+)"', index), ["light", "dark", "system"])
        self.assertIn("--bar-h:44px", (STATIC / "css" / "shell.css").read_text(encoding="utf-8"))

    def test_white_text_on_primary_meets_contrast_in_both_themes(self):
        tokens = (STATIC / "css" / "tokens.css").read_text(encoding="utf-8")
        for theme in tokens.split(':root[data-theme="dark"]'):
            for name in ("--primary", "--primary-h"):
                colour = re.search(name + r":#([0-9a-f]{6});", theme).group(1)
                self.assertGreaterEqual(1.05 / (luminance(colour) + 0.05), 4.5, (name, colour))


if __name__ == "__main__":
    unittest.main()
