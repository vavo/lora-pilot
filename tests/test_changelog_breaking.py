"""Breaking tests for changelog.d/ (review of b279c51..6c08f03).

Each test asserts the behaviour the feature should have. Tests marked
@finding fail on 6c08f03 and are expected failures; set
CHANGELOG_BREAKING_STRICT=1 to see them fail.
"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from apps.Portal.services import changelog

finding = (lambda f: f) if os.environ.get("CHANGELOG_BREAKING_STRICT") else unittest.expectedFailure
OLD = "Unreleased (Nov 1st 2026)\n\n- Old unreleased.\n\nv2.6 (October 9th 2026)\n\n- Release note.\n"


def tmpdir(case):
    path = Path(tempfile.mkdtemp())
    case.addCleanup(shutil.rmtree, path, ignore_errors=True)
    return path


class GitCase(unittest.TestCase):
    def setUp(self):
        self.repo = tmpdir(self)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@t")
        self.git("config", "user.name", "t")
        (self.repo / "CHANGELOG").write_text(OLD)
        (self.repo / "changelog.d").mkdir()
        (self.repo / "changelog.d" / "README.md").write_text("# readme\n")
        (self.repo / "changelog.d" / "other-pr.md").write_text("- Other PR\n")
        self.commit("base")
        self.git("checkout", "-q", "-b", "pr")

    def git(self, *args, cwd=None):
        return subprocess.run(["git", *args], cwd=cwd or self.repo, check=True, capture_output=True, text=True).stdout

    def commit(self, msg):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", msg)

    def add_under_unreleased(self, *lines):
        text = OLD.replace("- Old unreleased.\n", "- Old unreleased.\n" + "".join(l + "\n" for l in lines))
        (self.repo / "CHANGELOG").write_text(text)


class CheckDodges(GitCase):
    @finding
    def test_plain_text_line_under_unreleased_fails(self):
        self.add_under_unreleased("Datasets: a new entry without a dash.")
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo))

    @finding
    def test_star_bullet_under_unreleased_fails(self):
        self.add_under_unreleased("* Datasets: a star bullet.")
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo))

    @finding
    def test_new_header_above_entry_fails(self):
        self.add_under_unreleased("Fixes", "", "- Mine.")
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo))

    @finding
    def test_deleting_any_fragment_does_not_skip_check(self):
        self.add_under_unreleased("- Mine.")
        (self.repo / "changelog.d" / "other-pr.md").unlink()
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo))

    @finding
    def test_fragment_in_subfolder_is_rendered_or_refused(self):
        sub = self.repo / "changelog.d" / "team"
        sub.mkdir()
        (sub / "mine.md").write_text("- Mine in a sub-folder.\n")
        self.commit("x")
        passed = changelog.check("main", "HEAD", self.repo) == []
        shown = any("sub-folder" in e for e in changelog.fragments(self.repo / "changelog.d"))
        self.assertEqual(passed, shown, "check passes but render/release ignore the file")

    @finding
    def test_fragment_with_wrong_extension_is_refused(self):
        for name in ("mine.MD", "mine.txt", "mine.markdown"):
            (self.repo / "changelog.d" / name).write_text("- Mine.\n")
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo), "entries are silently lost at release")

    @finding
    def test_typo_fix_in_existing_unreleased_entry_passes(self):
        (self.repo / "CHANGELOG").write_text(OLD.replace("- Old unreleased.", "- Old unreleased, fixed typo."))
        self.commit("typo")
        self.assertEqual(changelog.check("main", "HEAD", self.repo), [])


    @finding
    def test_symlink_fragment_that_escapes_is_refused_by_check(self):
        # A target that starts with "- " passes _parse_fragment, because check reads the link text.
        d = self.repo / "changelog.d" / "- x"
        d.mkdir()
        (d / "keep").write_text("")
        (self.repo / "changelog.d" / "leak.md").symlink_to("- x/../../../../../../../../etc/hostname")
        self.commit("x")
        self.assertTrue(changelog.check("main", "HEAD", self.repo), "CI passes a fragment that reads /etc/hostname")

    def test_github_merge_ref_shallow_depth_2(self):
        # GitHub checks out refs/pull/N/merge: parent 1 = base tip, parent 2 = PR head.
        (self.repo / "changelog.d" / "mine.md").write_text("- Mine\n")
        self.commit("pr fragment")
        self.git("checkout", "-q", "main")
        (self.repo / "x.txt").write_text("main moved\n")
        self.commit("main moves")
        self.git("merge", "-q", "--no-ff", "-m", "merge", "pr")
        clone = tmpdir(self) / "c"
        self.git("clone", "-q", "--depth", "2", f"file://{self.repo}", str(clone))
        self.assertEqual(changelog.check("HEAD^1", "HEAD", clone), [])
        # And a bad PR is still caught in the shallow merge ref.
        self.git("checkout", "-q", "-b", "bad", "main~1")
        self.add_under_unreleased("- Bad.")
        self.commit("bad")
        self.git("checkout", "-q", "main")
        self.git("merge", "-q", "--no-ff", "-m", "merge bad", "bad")
        clone2 = tmpdir(self) / "c2"
        self.git("clone", "-q", "--depth", "2", f"file://{self.repo}", str(clone2))
        self.assertTrue(changelog.check("HEAD^1", "HEAD", clone2))

    def test_crlf_fragment_passes(self):
        (self.repo / "changelog.d" / "mine.md").write_bytes(b"- Mine\r\n  more\r\n")
        self.commit("x")
        self.assertEqual(changelog.check("main", "HEAD", self.repo), [])


class FragmentFiles(unittest.TestCase):
    def setUp(self):
        self.dir = tmpdir(self) / "changelog.d"
        self.dir.mkdir()

    @finding
    def test_utf8_bom_fragment_is_accepted(self):
        (self.dir / "win.md").write_bytes("\ufeff- Saved by a Windows editor\n".encode())
        self.assertEqual(changelog.fragments(self.dir), ["- Saved by a Windows editor"])

    def test_crlf_fragment_renders_without_cr(self):
        (self.dir / "a.md").write_bytes(b"- A\r\n  more\r\n")
        out = changelog.render(OLD, changelog.fragments(self.dir))
        self.assertNotIn("\r", out)

    def test_empty_and_readme_only(self):
        (self.dir / "README.md").write_text("free text\n")
        (self.dir / "empty.md").write_text("\n \n")
        self.assertEqual(changelog.fragments(self.dir), [])
        self.assertEqual(changelog.render(OLD, []), OLD)

    @finding
    def test_symlink_out_of_folder_is_refused(self):
        outside = tmpdir(self) / "secret.txt"
        outside.write_text("- secret token abc\n")
        (self.dir / "link.md").symlink_to(outside)
        self.assertNotIn("- secret token abc", changelog.fragments(self.dir))


class ReleaseSteps(unittest.TestCase):
    def setUp(self):
        root = tmpdir(self)
        self.log = root / "CHANGELOG"
        self.dir = root / "changelog.d"
        self.dir.mkdir()
        self.log.write_text(OLD)
        for n in ("a", "b", "c"):
            (self.dir / f"{n}.md").write_text(f"- Entry {n}\n")

    @finding
    def test_unlink_fails_mid_way_then_retry_equals_clean_run(self):
        real = Path.unlink
        calls = {"n": 0}

        def flaky(self, *a, **k):
            calls["n"] += 1
            if calls["n"] == 2:
                raise PermissionError("locked")
            return real(self, *a, **k)

        with patch.object(Path, "unlink", flaky):
            with self.assertRaises(PermissionError):
                changelog.release("v2.7", self.log, self.dir)
        try:
            changelog.release("v2.7", self.log, self.dir)
        except ValueError:
            pass
        text = self.log.read_text()
        self.assertEqual(text.count("v2.7"), 1, text)
        for n in ("a", "b", "c"):
            self.assertEqual(text.count(f"- Entry {n}"), 1, text)

    def test_release_twice_is_refused(self):
        changelog.release("v2.7", self.log, self.dir)
        before = self.log.read_text()
        with self.assertRaises(ValueError):
            changelog.release("v2.8", self.log, self.dir)
        self.assertEqual(self.log.read_text(), before)

    def test_release_without_unreleased_header(self):
        self.log.write_text("v2.6 (October 9th 2026)\n\n- Release note.\n")
        changelog.release("v2.7", self.log, self.dir)
        self.assertTrue(self.log.read_text().startswith("v2.7\n\n- Entry a\n- Entry b\n- Entry c\n\nv2.6"))

    def test_write_fails_keeps_fragments(self):
        with patch.object(Path, "write_text", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                changelog.release("v2.7", self.log, self.dir)
        self.assertEqual(len(list(self.dir.glob("*.md"))), 3)
        self.assertEqual(self.log.read_text(), OLD)


class ApiReads(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient
        from apps.Portal import app as portal
        root = tmpdir(self)
        (root / "CHANGELOG").write_text(OLD)
        self.dir = root / "changelog.d"
        self.dir.mkdir()
        self.client = TestClient(portal.app, raise_server_exceptions=False)
        self.addCleanup(self.client.close)
        for p in (
            patch.object(portal, "_controlpilot_request_authenticated", return_value=True),
            patch.object(portal, "CHANGELOG_PRIMARY", root / "CHANGELOG"),
            patch.object(portal, "CHANGELOG_FRAGMENTS_PRIMARY", self.dir),
        ):
            p.start()
            self.addCleanup(p.stop)

    @finding
    def test_unreadable_fragment_is_not_a_500(self):
        (self.dir / "a.md").write_text("- A\n")
        real = Path.read_text

        def locked(self, *a, **k):
            if self.name == "a.md":
                raise PermissionError("locked")
            return real(self, *a, **k)

        with patch.object(Path, "read_text", locked):
            r = self.client.get("/api/changelog")
        self.assertNotEqual(r.status_code, 500)

    @finding
    def test_one_bad_fragment_does_not_hide_the_others(self):
        (self.dir / "a.md").write_text("- Good entry\n")
        (self.dir / "b.md").write_bytes(b"\xff\xfe- bad bytes\n")
        r = self.client.get("/api/changelog")
        self.assertIn("- Good entry", r.json()["content"])


if __name__ == "__main__":
    unittest.main()
