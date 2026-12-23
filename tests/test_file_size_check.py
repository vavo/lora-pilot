import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / ".github" / "scripts" / "file-size-check.py"
spec = importlib.util.spec_from_file_location("file_size_check", SCRIPT)
file_size_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(file_size_check)


class FileSizeCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name)
        # Build the environment from nothing: no GIT_DIR from a hook, no user git config.
        self.env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": self.tmp.name,
                    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        self.git("init", "-q")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True, env=self.env, capture_output=True)

    def write(self, name, lines, final_newline=True):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n" * lines if final_newline else "x\n" * (lines - 1) + "x")
        self.git("add", name)

    def check(self, ref=None, baseline=None, cwd=None):
        old = os.getcwd()
        os.chdir(cwd or self.repo)
        try:
            with mock.patch.dict(os.environ, self.env, clear=True):
                return file_size_check.check(ref, baseline or {})
        finally:
            os.chdir(old)

    def test_new_crossing_fails(self):
        self.write("a.py", 1000)
        self.assertEqual(self.check(), ([], [], []))
        self.write("a.py", 1001)
        errors, _, _ = self.check()
        self.assertEqual(len(errors), 1)
        self.assertIn("a.py: 1,001 lines", errors[0])
        self.assertIn("Split", errors[0])

    def test_last_line_without_final_newline_counts(self):
        self.write("a.py", 1001, final_newline=False)
        self.git("commit", "-qm", "big")
        for ref in (None, "HEAD"):
            errors, _, _ = self.check(ref)
            self.assertEqual(len(errors), 1, ref)
            self.assertIn("a.py: 1,001 lines", errors[0])

    def test_existing_file_growing_past_the_limit_fails(self):
        self.write("a.js", 1000)
        self.git("commit", "-qm", "at the limit")
        self.write("a.js", 1001)
        self.git("commit", "-qm", "grow")
        for ref in (None, "HEAD"):
            errors, warnings, _ = self.check(ref)
            self.assertEqual(len(errors), 1, ref)
            self.assertEqual(warnings, [])

    def test_test_files_only_warn(self):
        for name in ("tests/test_big.py", "tests/test_big.js", "tests/e2e/helper.py"):
            self.write(name, 1500)
        errors, warnings, _ = self.check()
        self.assertEqual(errors, [])
        self.assertEqual(len(warnings), 3)
        self.assertTrue(all(w.startswith("warning: ") for w in warnings))

    def test_test_names_outside_tests_fail(self):
        for name in ("apps/Portal/static/js/test_utils.js", "apps/X/tests/helper.py", "apps/tests_helpers.py"):
            self.write(name, 1500)
        errors, warnings, _ = self.check()
        self.assertEqual((len(errors), warnings), (3, []))

    def test_cr_line_endings_and_upper_case_extensions_count(self):
        (self.repo / "mac.js").write_bytes(b"x\r" * 1001)
        self.git("add", "mac.js")
        self.write("apps/BIG.PY", 1001)
        self.assertEqual(len(self.check()[0]), 2)

    def test_control_characters_in_names_are_escaped(self):
        self.write("tests/a\n::error title=x::injected.py", 1001)
        self.write("b\r::error::y.py", 1001)
        self.git("commit", "-qm", "names")
        for ref in (None, "HEAD"):
            run = subprocess.run([sys.executable, str(SCRIPT), *([ref] if ref else [])], cwd=self.repo,
                                 env={**self.env, "GITHUB_ACTIONS": "true"}, capture_output=True, text=True)
            self.assertEqual(run.returncode, 1, ref)
            self.assertIn("tests/a\\n::error", run.stdout)
            self.assertIn("b\\r::error", run.stdout)
            for line in run.stdout.splitlines():
                self.assertFalse(line.startswith("::error"), line)

    def test_baseline_growth_warns_and_shrink_notes(self):
        self.write("big.js", 1051)
        errors, warnings, _ = self.check(baseline={"big.js": 1050})
        self.assertEqual(errors, [])
        self.assertIn("the baseline is 1,050", warnings[0])
        self.write("big.js", 1049)
        self.assertEqual(self.check(baseline={"big.js": 1050})[:2], ([], []))
        self.assertIn("lower its entry to 1,049", self.check(baseline={"big.js": 1050})[2][0])
        self.write("big.js", 999)
        self.assertIn("remove its entry", self.check(baseline={"big.js": 1050})[2][0])

    def test_vendored_and_other_types_pass(self):
        self.write("apps/TagPilot/index.html", 5000)
        self.write("apps/Portal/static/vendor/x.js", 5000)
        self.write("lib.min.js", 5000)
        self.write("README.md", 2000)
        self.write("data.json", 2000)
        self.assertEqual(self.check(), ([], [], []))

    def test_ref_checks_the_commit_not_the_work_tree(self):
        self.write("a.py", 1001)
        self.git("commit", "-qm", "big")
        self.write("a.py", 10)
        self.assertEqual(self.check(), ([], [], []))
        self.assertEqual(len(self.check("HEAD")[0]), 1)

    def test_script_exit_code(self):
        self.write("a.py", 1001)
        run = subprocess.run([sys.executable, str(SCRIPT)], cwd=self.repo, env=self.env, capture_output=True, text=True)
        self.assertEqual(run.returncode, 1)
        self.assertIn("Split", run.stdout)
        self.write("a.py", 10)
        self.write("tests/test_a.py", 1001)
        run = subprocess.run([sys.executable, str(SCRIPT)], cwd=self.repo, env={**self.env, "GITHUB_ACTIONS": "true"}, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0)
        self.assertIn("::warning title=File size::warning: tests/test_a.py: 1,001 lines", run.stdout)
        run = subprocess.run([sys.executable, str(SCRIPT), "no-such-ref"], cwd=self.repo, env=self.env, capture_output=True, text=True)
        self.assertEqual(run.returncode, 1)
        self.assertIn("git failed", run.stderr)
        self.assertNotIn("Traceback", run.stderr)

    def test_ref_checks_unusual_names(self):
        for name in ("caf\u00e9.py", "tab\tname.js", "quote\"name.sh"):
            self.write(name, 1001)
        self.git("commit", "-qm", "big")
        self.assertEqual(len(self.check("HEAD")[0]), 3)
        self.assertEqual(len(self.check()[0]), 3)

    def test_subdirectory_uses_paths_from_the_root(self):
        self.write("tests/big.py", 1100)
        self.git("commit", "-qm", "big")
        for ref in (None, "HEAD"):
            self.assertEqual(self.check(ref, {"tests/big.py": 1100}, cwd=self.repo / "tests"), ([], [], []))

    def test_symlinks_and_deleted_files_are_skipped(self):
        self.write("real.txt", 1500)
        os.symlink("real.txt", self.repo / "link.py")
        self.git("add", "link.py")
        self.write("gone.py", 10)
        self.git("commit", "-qm", "files")
        (self.repo / "gone.py").unlink()
        self.assertEqual(self.check(), ([], [], []))
        self.assertEqual(self.check("HEAD"), ([], [], []))


if __name__ == "__main__":
    unittest.main()
