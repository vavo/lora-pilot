import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from apps.Portal import app as portal_app
from apps.Portal.services import datasets_api
from apps.Portal.services.loras import LoraRecords, record_id
from apps.Portal.services.training_runs import TrainingRuns


class DatasetLibraryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        workspace = Path(self.tmp.name)
        self.workspace = workspace
        self.saved = {name: getattr(portal_app, name) for name in ('WORKSPACE_ROOT', '_OUTPUT_ROOT', '_lora_records')}
        self.addCleanup(lambda: [setattr(portal_app, k, v) for k, v in self.saved.items()])
        moved = {name: getattr(datasets_api, name) for name in ('WORKSPACE_ROOT', '_DATASET_ROOT', '_DATASET_ZIP_ROOT')}
        self.addCleanup(lambda: [setattr(datasets_api, k, v) for k, v in moved.items()])
        portal_app.WORKSPACE_ROOT = datasets_api.WORKSPACE_ROOT = workspace
        datasets_api._DATASET_ROOT = workspace / 'datasets'
        datasets_api._DATASET_ZIP_ROOT = workspace / 'datasets/ZIPs'
        portal_app._OUTPUT_ROOT = workspace / 'outputs'
        self.queue = TrainingRuns(workspace / 'config/training', lambda s, r, d: None, None, lambda: [])
        self.queue.root.mkdir(parents=True)
        self.records = LoraRecords(workspace, workspace / 'models', self.queue)
        portal_app._lora_records = self.records
        datasets_api._invalidate_dataset_list_cache()
        self.addCleanup(datasets_api._invalidate_dataset_list_cache)
        self.foo = workspace / 'datasets/1_foo'
        (self.foo / 'sub').mkdir(parents=True)
        (self.foo / 'a.png').write_bytes(b'png')
        (self.foo / 'a.txt').write_text('tag')
        (self.foo / 'sub/b.txt').write_text('deep')
        (self.foo / 'link.txt').symlink_to('a.txt')

    def add_run(self, name, status, dataset='1_foo'):
        run_id = record_id('run', name + status)
        (self.queue.root / run_id).mkdir()
        run = {'id': run_id, 'created_at': '2026-01-01', 'status': status,
               'spec': {'output_name': name, 'dataset_name': dataset, 'family': 'sdxl'},
               'output_dir': str(self.workspace / 'outputs' / f'{name}-{run_id}'), 'dataset_fingerprint': 'fp'}
        (self.queue.root / run_id / 'run.json').write_text(json.dumps(run))

    def test_list_shows_used_by_and_modified(self):
        self.add_run('foo', 'succeeded')
        self.records.migrate()
        (self.workspace / 'datasets/1_other').mkdir()
        entries = {e['name']: e for e in datasets_api.list_datasets()}
        self.assertEqual(entries['1_foo']['used_by'], [{'id': record_id('trained', 'foo'), 'name': 'foo'}])
        self.assertEqual(entries['1_other']['used_by'], [])
        self.assertEqual(entries['1_foo']['modified'], int(self.foo.stat().st_mtime))
        self.assertEqual(entries['1_foo']['images'], 1)

    def test_rename_refused_during_active_run_and_updates_records_otherwise(self):
        self.add_run('foo', 'running')
        with self.assertRaises(HTTPException) as caught:
            datasets_api.rename_dataset('1_foo', {'name': 'bar'})
        self.assertEqual(caught.exception.status_code, 409)
        self.assertTrue(self.foo.is_dir())
        self.assertFalse(self.records.journal.exists())
        (self.queue.root / record_id('run', 'foorunning') / 'run.json').write_text(
            json.dumps(dict(self.queue.list()[0], status='succeeded')))
        self.records.migrate()
        datasets_api.rename_dataset('1_foo', {'name': 'bar'})
        record = self.records._load()[record_id('trained', 'foo')]
        self.assertEqual((record['dataset'], record['caption_set']['dataset']), ('1_bar', '1_bar'))
        self.assertFalse(self.records.journal.exists())
        self.assertEqual(self.queue.list()[0]['spec']['dataset_name'], '1_foo')  # history stays as it was

    def test_rename_crash_after_move_is_finished_at_startup(self):
        self.add_run('foo', 'succeeded')
        self.records.migrate()
        with patch.object(LoraRecords, 'finish_rename', side_effect=OSError('crash')):
            with self.assertRaises(HTTPException):
                datasets_api.rename_dataset('1_foo', {'name': 'bar'})
        self.assertTrue(self.records.journal.exists())
        self.assertEqual(self.records._load()[record_id('trained', 'foo')]['dataset'], '1_foo')
        LoraRecords(self.workspace, self.workspace / 'models', self.queue).startup()
        record = self.records._load()[record_id('trained', 'foo')]
        self.assertEqual((record['dataset'], record['caption_set']['dataset']), ('1_bar', '1_bar'))
        self.assertFalse(self.records.journal.exists())

    def test_journal_is_dropped_when_the_move_did_not_happen(self):
        self.add_run('foo', 'succeeded')
        self.records.migrate()
        self.records.begin_rename('1_foo', '1_bar')
        self.records.startup()
        self.assertFalse(self.records.journal.exists())
        self.assertEqual(self.records._load()[record_id('trained', 'foo')]['dataset'], '1_foo')

    def test_duplicate_copies_every_file_and_avoids_collisions(self):
        first = datasets_api.duplicate_dataset('1_foo', None)
        self.assertEqual(first, {'status': 'duplicated', 'name': '1_foo_copy'})
        copy = self.workspace / 'datasets/1_foo_copy'
        self.assertEqual({p.relative_to(copy).as_posix() for p in copy.rglob('*')},
                         {p.relative_to(self.foo).as_posix() for p in self.foo.rglob('*')})
        self.assertTrue((copy / 'link.txt').is_symlink())
        self.assertEqual((copy / 'sub/b.txt').read_text(), 'deep')
        self.assertEqual(datasets_api.duplicate_dataset('1_foo', {})['name'], '1_foo_copy_2')
        self.assertEqual(datasets_api.duplicate_dataset('1_foo', {'name': 'mine'})['name'], '1_mine')
        with self.assertRaises(HTTPException) as caught:
            datasets_api.duplicate_dataset('1_foo', {'name': 'mine'})
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual([p.name for p in (self.workspace / 'datasets').glob('.dup-*')], [])
        self.assertNotIn('.dup', ' '.join(e['name'] for e in datasets_api.list_datasets()))

    def test_rename_and_duplicate_stay_directly_in_the_datasets_folder(self):
        outside = self.workspace / 'outside'
        outside.mkdir()
        (self.workspace / 'datasets/1_escape').symlink_to(outside)
        (self.workspace / 'datasets/1_nested').symlink_to(self.foo / 'sub')
        for name in ('escape', '1_nested', '../../escape'):
            for call in (lambda: datasets_api.rename_dataset('1_foo', {'name': name}),
                         lambda: datasets_api.duplicate_dataset('1_foo', {'name': name})):
                with self.assertRaises(HTTPException) as caught:
                    call()
                self.assertEqual(caught.exception.status_code, 400, name)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertTrue(self.foo.is_dir())
        self.assertEqual(datasets_api.rename_dataset('1_foo', {'name': '../x/bar'})['new_path'],
                         str((self.workspace / 'datasets/1_bar').resolve()))

    def test_create_rename_and_duplicate_refuse_a_name_that_is_not_text(self):
        for value in (['bar'], {'a': 1}, 5):
            for call in (lambda: datasets_api.rename_dataset('1_foo', {'name': value}),
                         lambda: datasets_api.duplicate_dataset('1_foo', {'name': value})):
                with self.subTest(value=value), self.assertRaises(HTTPException) as caught:
                    call()
                self.assertEqual(caught.exception.status_code, 400)
            with self.subTest(create=value), self.assertRaises(HTTPException) as caught:
                datasets_api.create_dataset({'name': value})
            self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(sorted(p.name for p in (self.workspace / 'datasets').iterdir()), ['1_foo'])

    def test_long_names_and_a_link_to_the_source_are_refused(self):
        for name in ('x' * 300, '1_' + 'y' * 254):
            for call in (lambda: datasets_api.rename_dataset('1_foo', {'name': name}),
                         lambda: datasets_api.duplicate_dataset('1_foo', {'name': name})):
                with self.subTest(name=name[:3]), self.assertRaises(HTTPException) as caught:
                    call()
                self.assertEqual(caught.exception.status_code, 400)
        with self.assertRaises(HTTPException) as caught:
            datasets_api.create_dataset({'name': 'x' * 300})
        self.assertEqual(caught.exception.status_code, 400)
        (self.workspace / 'datasets' / ('1_' + 'z' * 196)).mkdir()
        self.assertEqual(datasets_api.duplicate_dataset('1_' + 'z' * 196, {})['name'], '1_' + 'z' * 180 + '_copy')
        for value in (0, False, []):
            with self.subTest(value=value), self.assertRaises(HTTPException) as caught:
                datasets_api.duplicate_dataset('1_foo', {'name': value})
            self.assertEqual(caught.exception.status_code, 400)
        (self.workspace / 'datasets/1_evil').symlink_to('1_foo')
        zips = self.workspace / 'datasets/ZIPs'
        zips.mkdir()
        (zips / 'foo.zip').write_bytes(b'zip')
        with self.assertRaises(HTTPException) as caught:
            datasets_api.rename_dataset('1_foo', {'name': 'evil'})
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual([p.name for p in zips.iterdir()], ['foo.zip'])
        self.assertTrue(self.foo.is_dir())

    def test_duplicate_refuses_when_disk_is_short(self):
        usage = type('U', (), {'free': 10, 'total': 1, 'used': 1})
        with patch.object(portal_app.shutil, 'disk_usage', return_value=usage):
            with self.assertRaises(HTTPException) as caught:
                datasets_api.duplicate_dataset('1_foo', None)
        self.assertEqual(caught.exception.status_code, 507)
        self.assertFalse((self.workspace / 'datasets/1_foo_copy').exists())

    def test_startup_removes_leftover_staging_dirs(self):
        leftover = self.workspace / 'datasets/.dup-abc'
        (leftover / 'x').mkdir(parents=True)
        self.records.startup()
        self.assertFalse(leftover.exists())
        self.assertTrue(self.foo.is_dir())

    def test_delete_refused_during_active_run(self):
        self.add_run('foo', 'queued')
        with self.assertRaises(HTTPException) as caught:
            datasets_api.delete_dataset('1_foo')
        self.assertEqual(caught.exception.status_code, 409)
        self.assertTrue(self.foo.is_dir())
        (self.queue.root / record_id('run', 'fooqueued') / 'run.json').unlink()
        self.assertEqual(datasets_api.delete_dataset('1_foo')['status'], 'deleted')


if __name__ == '__main__':
    unittest.main()
