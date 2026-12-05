"""Design tokens load first, the theme is set before first paint, and the old blue accent is gone."""
import re
import unittest
from pathlib import Path


STATIC = Path(__file__).resolve().parents[1] / "apps" / "Portal" / "static"


class PortalThemeTokensTests(unittest.TestCase):
    def test_tokens_load_first_and_theme_is_set_before_paint(self):
        index = (STATIC / "index.html").read_text(encoding="utf-8")
        head = index[:index.index("</head>")]
        script = head.index('localStorage.getItem("theme")')
        self.assertIn("prefers-color-scheme: dark", head[script:])
        stylesheets = re.findall(r'<link rel="stylesheet" href="([^"]+)"', head)
        self.assertTrue(stylesheets[0].startswith("/css/tokens.css"), stylesheets)
        self.assertLess(script, head.index("<link rel=\"stylesheet\""))

    def test_tokens_define_both_themes(self):
        tokens = (STATIC / "css" / "tokens.css").read_text(encoding="utf-8")
        light, dark = tokens.split(':root[data-theme="dark"]')
        for name in ("--bg", "--card", "--text", "--line", "--primary", "--accent", "--ok", "--bad"):
            self.assertIn(f"{name}:", light)
            self.assertIn(f"{name}:", dark)
        for old_name in ("--border", "--status", "--journey-accent", "--accent-gradient"):
            self.assertIn(f"{old_name}:", light)

    def test_old_blue_accent_is_gone(self):
        blues = re.compile(r"#(2563eb|3b82f6|1d4ed8|60a5fa)\b", re.IGNORECASE)
        for path in STATIC.rglob("*"):
            if path.suffix in {".css", ".html", ".js"} and "vendor" not in path.parts:
                self.assertIsNone(blues.search(path.read_text(encoding="utf-8")), path)


if __name__ == "__main__":
    unittest.main()
