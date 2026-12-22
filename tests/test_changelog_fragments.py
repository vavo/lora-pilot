import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.Portal import app as portal
from apps.Portal.services import changelog

ROOT = Path(__file__).resolve().parents[1]
OLD = "Unreleased (Nov 1st 2026)\n\n- Old unreleased.\n\nv2.6 (October 9th 2026)\n\n- Release note.\n"


class RenderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        self.frag = self.tmp / "changelog.d"
        self.frag.mkdir()
        self.log = self.tmp / "CHANGELOG"

    def test_fragments_sorted_skip_readme(self):
        (self.frag / "b.md").write_text("- B\n")
        (self.frag / "a.md").write_text("- A\n  more\n\n")
        (self.frag / "README.md").write_text("anything\n")
        self.assertEqual(changelog.fragments(self.frag), ["- A\n  more", "- B"])

    def test_malformed_fragment_raises_with_name(self):
        (self.frag / "bad.md").write_text("- ok\nplain text\n")
        with self.assertRaisesRegex(ValueError, "bad.md"):
            changelog.fragments(self.frag)

    def test_render_inserts_after_unreleased(self):
        out = changelog.render(OLD, ["- New"])
        self.assertEqual(out, "Unreleased (Nov 1st 2026)\n\n- New\n\n- Old unreleased.\n\nv2.6 (October 9th 2026)\n\n- Release note.\n")

    def test_render_without_header_prepends(self):
        text = "v2.6 (October 9th 2026)\n\n- Release note.\n"
        self.assertEqual(changelog.render(text, ["- New"]), "Unreleased\n\n- New\n\n" + text)

    def test_render_no_entries_unchanged(self):
        self.assertEqual(changelog.render(OLD, []), OLD)

    def test_release_folds_renames_and_deletes(self):
        self.log.write_text(OLD)
        (self.frag / "a.md").write_text("- New\n")
        (self.frag / "README.md").write_text("keep\n")
        changelog.release("v2.7 (December 30th 2026)", self.log, self.frag)
        text = self.log.read_text()
        self.assertTrue(text.startswith("v2.7 (December 30th 2026)\n\n- New\n\n- Old unreleased.\n"))
        self.assertTrue(text.endswith("v2.6 (October 9th 2026)\n\n- Release note.\n"))
        self.assertEqual([p.name for p in self.frag.iterdir()], ["README.md"])

    def test_header_detection_on_real_changelog(self):
        lines = (ROOT / "CHANGELOG").read_text(encoding="utf-8").splitlines()
        headers = [l for l in lines if changelog.is_header(l)]
        self.assertTrue(headers[0].startswith("Unreleased"))
        self.assertEqual(sum(h.startswith("Unreleased") for h in headers), 1)
        for h in headers[1:]:
            self.assertRegex(h, r"^(v\d|Version \d)")
        self.assertIn("v2.2", headers)
        self.assertIn("Version 1.99", headers)


class CheckTests(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.repo, ignore_errors=True))
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@t")
        self.git("config", "user.name", "t")
        (self.repo / "CHANGELOG").write_text(OLD)
        (self.repo / "changelog.d").mkdir()
        (self.repo / "changelog.d" / "old.md").write_text("- Pending\n")
        self.commit("base")
        self.git("checkout", "-q", "-b", "pr")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, text=True).stdout

    def commit(self, msg):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", msg)

    def test_a_line_under_unreleased_fails(self):
        (self.repo / "CHANGELOG").write_text(OLD.replace("- Old unreleased.\n", "- Old unreleased.\n- Mine.\n"))
        self.commit("x")
        problems = changelog.check("main", "HEAD", self.repo)
        self.assertTrue(problems and "changelog.d/" in problems[0])
        self.assertIn("CHANGELOG:4", problems[0])

    def test_b_new_fragment_passes(self):
        (self.repo / "changelog.d" / "mine.md").write_text("- Mine\n")
        self.commit("x")
        self.assertEqual(changelog.check("main", "HEAD", self.repo), [])

    def test_malformed_fragment_fails(self):
        (self.repo / "changelog.d" / "mine.md").write_text("Mine\n")
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo))

    def test_c_release_fold_passes(self):
        (self.repo / "CHANGELOG").write_text(
            "v2.7 (December 30th 2026)\n\n- Pending\n\n- Old unreleased.\n\nv2.6 (October 9th 2026)\n\n- Release note.\n")
        (self.repo / "changelog.d" / "old.md").unlink()
        self.commit("release")
        self.assertEqual(changelog.check("main", "HEAD", self.repo), [])

    def test_d_fix_in_old_release_passes(self):
        (self.repo / "CHANGELOG").write_text(OLD.replace("- Release note.", "- Release note, fixed."))
        self.commit("typo")
        self.assertEqual(changelog.check("main", "HEAD", self.repo), [])

    def test_line_above_first_header_fails(self):
        (self.repo / "CHANGELOG").write_text("- Stray\n" + OLD)
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo))


class ApiTests(unittest.TestCase):
    def test_api_shows_fragments_and_survives_malformed(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        (tmp / "CHANGELOG").write_text(OLD)
        frag = tmp / "changelog.d"
        frag.mkdir()
        (frag / "a.md").write_text("- Fragment entry\n")
        client = TestClient(portal.app)
        self.addCleanup(client.close)
        patches = [
            patch.object(portal, "_controlpilot_request_authenticated", return_value=True),
            patch.object(portal, "CHANGELOG_PRIMARY", tmp / "CHANGELOG"),
            patch.object(portal, "CHANGELOG_FRAGMENTS_PRIMARY", tmp / "none"),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        content = client.get("/api/changelog").json()["content"]
        self.assertIn("Unreleased (Nov 1st 2026)\n\n- Fragment entry\n\n- Old unreleased.", content)
        (frag / "bad.md").write_text("junk\n")
        self.assertEqual(client.get("/api/changelog").json()["content"], OLD)


if __name__ == "__main__":
    unittest.main()
