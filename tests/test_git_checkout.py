import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/build/lib/git_checkout.sh'


def git(*args, cwd=None):
    return subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', *args], cwd=cwd,
                          check=True, capture_output=True, text=True).stdout.strip()


class GitCheckoutTagTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.work = root / 'work'
        self.work.mkdir()
        git('init', '-q', cwd=self.work)
        git('commit', '-q', '--allow-empty', '-m', 'one', cwd=self.work)
        git('tag', '-a', 'v1.2.3', '-m', 'v', cwd=self.work)
        self.tagged = git('rev-parse', 'HEAD', cwd=self.work)
        git('commit', '-q', '--allow-empty', '-m', 'two', cwd=self.work)
        self.head = git('rev-parse', 'HEAD', cwd=self.work)
        self.url = f'file://{self.work}'
        self.dest = root / 'dest'

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self, ref):
        subprocess.run(['bash', str(SCRIPT), self.url, str(self.dest), ref], check=True, capture_output=True)

    def test_a_tag_ref_keeps_its_tag_for_describe(self):
        self.run_script('v1.2.3')
        self.assertEqual(git('rev-parse', 'HEAD', cwd=self.dest), self.tagged)
        self.assertEqual(git('describe', '--tags', '--abbrev=0', cwd=self.dest), 'v1.2.3')

    def test_a_tag_on_the_default_tip_is_still_fetched(self):
        git('tag', '-a', 'v2.0.0', '-m', 'v', cwd=self.work)
        self.run_script('v2.0.0')
        self.assertEqual(git('rev-parse', 'HEAD', cwd=self.dest), self.head)
        self.assertEqual(git('describe', '--tags', '--abbrev=0', cwd=self.dest), 'v2.0.0')

    def test_a_commit_ref_still_checks_out(self):
        self.run_script(self.tagged)
        self.assertEqual(git('rev-parse', 'HEAD', cwd=self.dest), self.tagged)


if __name__ == '__main__':
    unittest.main()
