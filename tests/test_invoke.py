"""Exercise the launcher with a disposable workspace and no InvokeAI installation."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = (Path(__file__).resolve().parents[1] / 'scripts/invoke.sh').read_text()


class InvokeModelMigrationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.old = self.root / 'apps/invoke/models'
        self.shared = self.root / 'models'
        self.old.mkdir(parents=True)
        self.shared.mkdir()
        (self.root / 'invokeai-config').symlink_to('/usr/bin/false')
        (self.root / 'invokeai-web').symlink_to('/usr/bin/true')

    def launch(self):
        env = dict(WORKSPACE_ROOT=str(self.root), PATH=f'{self.root}:{os.defpath}')
        script = SCRIPT.replace('source /opt/venvs/invoke/bin/activate', ':')
        return subprocess.run(['bash', '-c', script], env=env, text=True, capture_output=True)

    def test_migrate_once_including_hidden_files(self):
        (self.old / '.index').write_text('index')
        (self.old / 'model weights').write_text('weights')
        for _ in range(2):
            result = self.launch()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(self.old.is_symlink())
            self.assertEqual(self.old.resolve(), self.shared)
            self.assertEqual((self.shared / '.index').read_text(), 'index')
            self.assertEqual((self.shared / 'model weights').read_text(), 'weights')

    def test_overlapping_directories_stop_before_any_move(self):
        (self.old / 'a').write_text('first')
        for base, name in [(self.old, 'unique'), (self.shared, 'existing')]:
            (base / 'checkpoints').mkdir()
            (base / 'checkpoints' / name).write_text(name)
        result = self.launch()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('checkpoints', result.stderr)
        self.assertFalse(self.old.is_symlink())
        self.assertEqual((self.old / 'a').read_text(), 'first')
        self.assertEqual((self.old / 'checkpoints/unique').read_text(), 'unique')
        self.assertEqual((self.shared / 'checkpoints/existing').read_text(), 'existing')

    def test_file_and_dangling_link_collisions(self):
        (self.old / 'model').write_text('old')
        target = self.shared / 'model'
        target.write_text('shared')
        self.assertNotEqual(self.launch().returncode, 0)
        self.assertEqual(target.read_text(), 'shared')
        target.unlink()
        target.symlink_to('missing')
        self.assertNotEqual(self.launch().returncode, 0)
        self.assertTrue(target.is_symlink())
        self.assertEqual((self.old / 'model').read_text(), 'old')

    def test_failed_or_silently_skipped_move_preserves_source_for_retry(self):
        (self.old / 'weights').write_text('data')
        move = self.root / 'mv'
        for command in ('false', 'true'):
            move.symlink_to(f'/usr/bin/{command}')
            self.assertNotEqual(self.launch().returncode, 0)
            self.assertFalse(self.old.is_symlink())
            self.assertEqual((self.old / 'weights').read_text(), 'data')
            move.unlink()
        self.assertEqual(self.launch().returncode, 0)
        self.assertEqual((self.shared / 'weights').read_text(), 'data')
