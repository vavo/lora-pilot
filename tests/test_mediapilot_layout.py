import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class MediaPilotLayoutTests(unittest.TestCase):
    def test_mediapilot_uses_full_pane_and_hides_copilot(self):
        index = (ROOT / "apps/Portal/static/index.html").read_text(encoding="utf-8")
        shell = (ROOT / "apps/Portal/static/css/shell.css").read_text(encoding="utf-8")
        main = (ROOT / "apps/Portal/static/js/main.js").read_text(encoding="utf-8")
        view = (ROOT / "apps/Portal/static/views/mediapilot.html").read_text(encoding="utf-8")

        self.assertIn("/css/shell.css", index)
        self.assertIn(".main.main--mediapilot { height:100vh;", shell)
        self.assertIn(".main.main--mediapilot #content { flex:1; min-height:0; padding:0; }", shell)
        self.assertIn('mainEl?.classList.toggle("main--mediapilot", disabled)', main)
        self.assertIn('const hidden = disabled || window.controlPilotSettings?.copilot_bubble === false', main)
        self.assertIn("fab.hidden = hidden", main)
        self.assertIn("drawer.hidden = hidden", main)
        self.assertIn('section === "mediapilot"', main)
        self.assertIn('view: "/views/mediapilot.html?v=20260905a"', main)
        self.assertRegex(index, r'src="/js/main\.js\?v=[^"]+"')
        self.assertIn("height: 100%;", view)
        self.assertNotIn("height: 100vh", view)
        self.assertNotIn("margin: -24px", view)
        self.assertNotIn("margin: -16px", view)


if __name__ == "__main__":
    unittest.main()
