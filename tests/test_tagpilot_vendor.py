import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
TAGPILOT_DIR = ROOT / "apps" / "TagPilot"
SCRIPT = ROOT / "scripts" / "vendor-tagpilot.sh"


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True,
                          env={"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
                               "GIT_COMMITTER_EMAIL": "t@t", "PATH": "/usr/bin:/bin:/usr/local/bin"}).stdout.strip()


class VendoredTagPilotTests(unittest.TestCase):
    def test_only_the_three_vendor_files_exist(self):
        self.assertEqual(sorted(p.name for p in TAGPILOT_DIR.iterdir()), ["UPSTREAM", "index.html", "lora-pilot.json"])

    def test_index_matches_the_recorded_hash(self):
        upstream = dict(line.split("=", 1) for line in (TAGPILOT_DIR / "UPSTREAM").read_text().splitlines())
        digest = hashlib.sha256((TAGPILOT_DIR / "index.html").read_bytes()).hexdigest()
        self.assertEqual(digest, upstream["sha256"], "apps/TagPilot/index.html was edited; use scripts/vendor-tagpilot.sh")
        self.assertRegex(upstream["commit"], r"^[0-9a-f]{40}$")

    def test_host_file_is_served(self):
        from apps.Portal import app as portal

        response = TestClient(portal.app).get("/tagpilot/lora-pilot.json")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"host": "lora-pilot", "version": 1})


class VendorScriptTests(unittest.TestCase):
    def test_script_vendors_the_pinned_commit_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            repo = tmp / "fixture"
            repo.mkdir()
            git(repo, "init", "-q", "-b", "main")
            (repo / "tagpilot.html").write_text("first\n")
            (repo / "other.txt").write_text("x")
            git(repo, "add", ".")
            git(repo, "commit", "-q", "-m", "one")
            first = git(repo, "rev-parse", "HEAD")
            (repo / "tagpilot.html").write_text("second\n")
            git(repo, "commit", "-q", "-am", "two")

            # Run in a copy of the layout so the real apps/TagPilot stays untouched.
            (tmp / "scripts").mkdir()
            (tmp / "scripts" / "vendor-tagpilot.sh").write_text(SCRIPT.read_text())
            (tmp / "apps" / "TagPilot").mkdir(parents=True)
            (tmp / "apps" / "TagPilot" / "styles.css").write_text("old")
            run = lambda *args: subprocess.run(["bash", str(tmp / "scripts" / "vendor-tagpilot.sh"), *args],
                                               capture_output=True, text=True)

            result = run(first, str(repo))
            self.assertEqual(result.returncode, 0, result.stderr)
            out = tmp / "apps" / "TagPilot"
            self.assertEqual(sorted(p.name for p in out.iterdir()), ["UPSTREAM", "index.html", "lora-pilot.json"])
            self.assertEqual((out / "index.html").read_text(), "first\n")
            self.assertEqual(json.loads((out / "lora-pilot.json").read_text()), {"host": "lora-pilot", "version": 1})
            upstream = (out / "UPSTREAM").read_text()
            self.assertIn(f"commit={first}", upstream)
            digest = hashlib.sha256(b"first\n").hexdigest()
            self.assertIn(f"sha256={digest}", upstream)

            self.assertNotEqual(run("main", str(repo)).returncode, 0)
            missing = run("0" * 40, str(repo))
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("does not exist", missing.stderr)
            self.assertEqual((out / "index.html").read_text(), "first\n")
            # A failed run leaves no staging folders next to apps/TagPilot.
            self.assertEqual(sorted(p.name for p in (tmp / "apps").iterdir()), ["TagPilot"])

            # A pull request head that is on no branch is accepted, like an open vavo/TagPilot PR.
            git(repo, "checkout", "-q", "--detach")
            (repo / "tagpilot.html").write_text("pr\n")
            git(repo, "commit", "-q", "-am", "pr")
            pr_head = git(repo, "rev-parse", "HEAD")
            git(repo, "update-ref", "refs/pull/5/head", pr_head)
            result = run(pr_head, str(repo))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((out / "index.html").read_text(), "pr\n")

            # A commit that no branch, tag or pull request names is refused, even if the server stores it.
            git(repo, "update-ref", "-d", "refs/pull/5/head")
            unnamed = run(pr_head, str(repo))
            self.assertNotEqual(unnamed.returncode, 0)
            self.assertIn("does not exist", unnamed.stderr)

    def test_script_defaults_to_the_upstream_repo(self):
        self.assertIn('DEFAULT_REPO="https://github.com/vavo/TagPilot.git"', SCRIPT.read_text())
        upstream = dict(line.split("=", 1) for line in (TAGPILOT_DIR / "UPSTREAM").read_text().splitlines())
        self.assertEqual(upstream["repo"], "https://github.com/vavo/TagPilot.git")

    def test_script_keeps_the_old_copy_until_the_new_one_is_complete(self):
        text = SCRIPT.read_text()
        self.assertNotIn("-delete", text)
        swap = text.index('mv "${STAGE}" "${TARGET_DIR}"')
        self.assertLess(text.index('> "${STAGE}/UPSTREAM"'), swap, "every file is written before the swap")


if __name__ == "__main__":
    unittest.main()
