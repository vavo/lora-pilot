"""PATCH /api/datasets/{name}: the rename the dataset page uses (inline edit of the name)."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.Portal import app as portal_app
from apps.Portal.services import datasets_api
from apps.Portal.services.loras import LoraRecords
from apps.Portal.services.training_runs import TrainingRuns


class DatasetRenameApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        workspace = Path(self.tmp.name)
        names = ('WORKSPACE_ROOT', '_OUTPUT_ROOT', '_lora_records')
        saved = {n: getattr(portal_app, n) for n in names}
        self.addCleanup(lambda: [setattr(portal_app, k, v) for k, v in saved.items()])
        moved = {n: getattr(datasets_api, n) for n in ('WORKSPACE_ROOT', '_DATASET_ROOT', '_DATASET_ZIP_ROOT')}
        self.addCleanup(lambda: [setattr(datasets_api, k, v) for k, v in moved.items()])
        portal_app.WORKSPACE_ROOT = datasets_api.WORKSPACE_ROOT = workspace
        datasets_api._DATASET_ROOT = workspace / 'datasets'
        datasets_api._DATASET_ZIP_ROOT = workspace / 'datasets/ZIPs'
        portal_app._OUTPUT_ROOT = workspace / 'outputs'
        queue = TrainingRuns(workspace / 'config/training', lambda s, r, d: None, None, lambda: [])
        queue.root.mkdir(parents=True)
        portal_app._lora_records = LoraRecords(workspace, workspace / 'models', queue)
        datasets_api._invalidate_dataset_list_cache()
        self.addCleanup(datasets_api._invalidate_dataset_list_cache)
        self.root = workspace / 'datasets'
        (self.root / '1_foo').mkdir(parents=True)
        (self.root / '1_taken').mkdir()
        self.outside = workspace / 'outside'
        self.outside.mkdir()
        self.client = TestClient(portal_app.app)

    def names(self):
        return sorted(p.name for p in self.root.iterdir() if p.name != 'ZIPs')

    def test_rename_moves_the_folder(self):
        r = self.client.patch('/api/datasets/1_foo', json={'name': 'Bar baz'})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(Path(r.json()['new_path']).name, '1_Bar_baz')
        self.assertEqual(self.names(), ['1_Bar_baz', '1_taken'])

    def test_wrong_json_types_answer_400(self):
        for body in ({}, {'name': 5}, {'name': None}, {'name': ['a']}, {'name': {'a': 1}}, {'name': '   '}):
            r = self.client.patch('/api/datasets/1_foo', json=body)
            self.assertEqual(r.status_code, 400, (body, r.text))
        self.assertEqual(self.names(), ['1_foo', '1_taken'])

    def test_paths_are_refused_and_nothing_leaves_the_root(self):
        for bad in ('../escape', '/etc/evil', '..', 'a/../../b', '../../outside/x'):
            r = self.client.patch('/api/datasets/1_foo', json={'name': bad})
            self.assertIn(r.status_code, (200, 400), (bad, r.text))
            self.assertEqual(list(self.outside.iterdir()), [], bad)
            if r.status_code == 200:
                new = Path(r.json()['new_path'])
                self.assertEqual(new.parent.resolve(), self.root.resolve(), bad)
                self.client.patch(f'/api/datasets/{new.name}', json={'name': 'foo'})
        for bad in ('..', '%2e%2e', '%2F..%2Fx'):
            r = self.client.patch(f'/api/datasets/{bad}', json={'name': 'ok'})
            self.assertIn(r.status_code, (400, 404, 405), (bad, r.text))
        self.assertTrue((self.root / '1_taken').is_dir())

    def test_a_symlink_source_is_refused(self):
        (self.root / '1_link').symlink_to(self.outside, target_is_directory=True)
        r = self.client.patch('/api/datasets/1_link', json={'name': 'moved'})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertTrue(self.outside.is_dir())
        self.assertTrue((self.root / '1_link').is_symlink())

    def test_a_link_as_the_target_name_counts_as_taken(self):
        (self.root / '1_link').symlink_to(self.outside, target_is_directory=True)
        r = self.client.patch('/api/datasets/1_foo', json={'name': 'link'})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertEqual(list(self.outside.iterdir()), [])

    def test_an_existing_name_is_refused(self):
        r = self.client.patch('/api/datasets/1_foo', json={'name': 'taken'})
        self.assertEqual(r.status_code, 400)
        self.assertIn('already exists', r.json()['detail'])
        self.assertEqual(self.names(), ['1_foo', '1_taken'])

    def test_a_missing_dataset_is_404(self):
        self.assertEqual(self.client.patch('/api/datasets/1_nope', json={'name': 'x'}).status_code, 404)

    def test_a_dataset_that_a_run_uses_is_refused_with_409(self):
        with patch.object(portal_app._lora_records, 'active_run_uses', return_value=True):
            r = self.client.patch('/api/datasets/1_foo', json={'name': 'other'})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(self.names(), ['1_foo', '1_taken'])


if __name__ == '__main__':
    unittest.main()
