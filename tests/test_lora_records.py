import hashlib
import json
import shutil
import struct
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import HTTPException

from apps.Portal.services import loras
from apps.Portal.services.loras import LoraRecords, record_id
from apps.Portal.services.training_runs import TrainingRuns


def safetensors(path, metadata=None):
    header = {'lora_unet_down_blocks.weight': {'dtype': 'F32', 'shape': [1], 'data_offsets': [0, 4]}}
    if metadata:
        header['__metadata__'] = metadata
    raw = json.dumps(header).encode()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(struct.pack('<Q', len(raw)) + raw + b'\0' * 4)


def digests(root, skip):
    return {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(root.rglob('*')) if p.is_file() and skip not in p.relative_to(root).as_posix()}


class Base(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name) / 'workspace'
        self.models = self.workspace / 'models'
        self.queue = TrainingRuns(self.workspace / 'config/training', lambda s, r, d: None, None, lambda: [])
        self.queue.root.mkdir(parents=True)
        self.jobs, self.comfy = [], {'queue_running': [], 'queue_pending': []}
        self.records = self.make()

    def make(self, **kwargs):
        return LoraRecords(self.workspace, self.models, self.queue, lambda: self.jobs,
                           lambda: self.comfy if not isinstance(self.comfy, Exception) else (_ for _ in ()).throw(self.comfy),
                           **kwargs)

    def add_run(self, name, status='succeeded', created='2026-01-01T00:00:00', dataset='1_foo', publish=False, files=('x',)):
        run_id = record_id('run', name + created)
        output = self.workspace / 'outputs' / f'{name}-{run_id}'
        output.mkdir(parents=True, exist_ok=True)
        directory = self.queue.root / run_id
        directory.mkdir()
        run = {'id': run_id, 'created_at': created, 'status': status, 'finished_at': created,
               'spec': {'output_name': name, 'dataset_name': dataset, 'family': 'sdxl', 'base_model': 'base'},
               'output_dir': str(output), 'dataset_fingerprint': 'fp-' + created, 'library_files': []}
        if status == 'succeeded':
            safetensors(output / f'{name}-000001.safetensors')
            safetensors(output / f'{name}.safetensors')
            if publish:
                rel = f'ControlPilot/{run_id}/{name}.safetensors'
                safetensors(self.models / 'loras' / rel)
                run['library_files'] = [rel]
        (directory / 'run.json').write_text(json.dumps(run))
        return run

    def seed(self):
        a = self.add_run('foo', created='2026-01-01T00:00:00', publish=True)
        b = self.add_run('foo', status='failed', created='2026-01-02T00:00:00')
        c = self.add_run('bar', created='2026-01-03T00:00:00', dataset='1_bar')
        safetensors(self.models / 'loras/foo.safetensors', {'modelspec.trigger_phrase': 'ohwx'})
        (self.models / 'loras/broken.safetensors').write_bytes(b'nope')
        (self.workspace / 'datasets/1_foo').mkdir(parents=True)
        (self.workspace / 'datasets/1_foo/generation.json').write_text(json.dumps({'spec': {'trigger': 'spec'}, 'preparation': {'trigger': 'prep'}}))
        return a, b, c

    def by_name(self, name):
        return next(r for r in self.records._load().values() if r['name'] == name and r['source'] == 'trained')

    def active_run(self, name='live'):
        return self.add_run(name, status='running', created='2026-02-01T00:00:00')


class MigrationTests(Base):
    def test_migration_builds_records_and_touches_no_file(self):
        a, b, c = self.seed()
        before = digests(self.workspace, 'config/loras/')
        self.records.migrate()
        self.assertEqual(digests(self.workspace, 'config/loras/'), before)
        records = self.records._load()
        self.assertEqual(len(records), 4)
        self.assertTrue(self.records.marker.exists())
        foo = self.by_name('foo')
        self.assertEqual(foo['id'], record_id('trained', 'foo'))
        self.assertEqual(foo['runs'], [a['id'], b['id']])
        self.assertEqual(foo['dataset'], '1_foo')
        self.assertEqual(foo['trigger'], 'prep')
        self.assertEqual(foo['caption_set'], {'dataset': '1_foo', 'fingerprint': 'fp-2026-01-02T00:00:00', 'run_id': b['id']})
        self.assertEqual(foo['files'], [f'ControlPilot/{a["id"]}/foo.safetensors'])
        self.assertEqual(foo['checkpoint'], {'run_id': a['id'], 'name': 'foo.safetensors', 'file': f'ControlPilot/{a["id"]}/foo.safetensors'})
        self.assertEqual(self.by_name('bar')['checkpoint'], {'run_id': c['id'], 'name': 'bar.safetensors', 'file': None})
        file_record = records[record_id('file', 'foo.safetensors')]
        self.assertEqual((file_record['source'], file_record['trigger'], file_record['family']), ('downloaded', 'ohwx', 'sd15'))
        broken = records[record_id('file', 'broken.safetensors')]
        self.assertEqual((broken['family'], broken['trigger']), (None, ''))

    def test_crash_in_the_middle_then_rerun_keeps_everything(self):
        self.seed()
        real, calls = loras.write_json, []

        def failing(path, value):
            if path.parent == self.records.root and path.name != 'migration.json' and calls:
                raise OSError('disk full')
            calls.append(path)
            real(path, value)
        with patch.object(loras, 'write_json', failing), self.assertRaises(OSError):
            self.records.migrate()
        self.assertFalse(self.records.marker.exists())
        self.assertEqual(len(self.records._load()), 1)
        self.records.migrate()
        self.assertEqual(len(self.records._load()), 4)
        self.assertTrue(self.records.marker.exists())
        record = self.by_name('bar')
        self.records.rename(record['id'], 'Renamed')
        mtimes = {p.name: p.stat().st_mtime_ns for p in self.records.root.iterdir()}
        self.records.migrate()
        self.records.sync()
        self.assertEqual(self.by_name('Renamed')['id'], record['id'])
        self.assertEqual({p.name: p.stat().st_mtime_ns for p in self.records.root.iterdir()}, mtimes)

    def test_corrupted_record_is_skipped_and_kept(self):
        self.seed()
        self.records.root.mkdir(parents=True)
        bad = self.records.root / (record_id('trained', 'bar') + '.json')
        bad.write_bytes(b'{not json')
        (self.records.root / 'notes.json').write_text('{}')
        self.records.migrate()
        self.records.sync()
        self.assertEqual(bad.read_bytes(), b'{not json')
        self.assertEqual(len(self.records.list()), 3)

    def test_record_with_wrong_field_types_is_skipped_and_kept(self):
        self.seed()
        self.records.migrate()
        bad = self.records.root / ('b' * 32 + '.json')
        raw = json.dumps({'id': 'b' * 32, 'name': 'bad', 'files': [{'name': 'a'}], 'runs': [1]})
        bad.write_text(raw)
        self.assertNotIn('b' * 32, {item['id'] for item in self.records.list()})
        self.records.users_by_dataset()
        self.assertEqual(bad.read_text(), raw)

    def test_adoption_of_new_run_and_new_file(self):
        self.seed()
        self.records.migrate()
        new = self.add_run('foo', created='2026-03-01T00:00:00', dataset='1_other')
        safetensors(self.models / 'loras/style/new.safetensors')
        items = self.records.list()
        foo = next(i for i in items if i['id'] == record_id('trained', 'foo'))
        self.assertEqual(foo['runs'][-1], new['id'])
        self.assertEqual(foo['dataset'], '1_other')
        self.assertEqual(foo['name'], 'foo')
        self.assertEqual(foo['trigger'], 'prep')
        self.assertEqual(sum(i['name'] == 'foo' and i['source'] == 'trained' for i in items), 1)
        added = next(i for i in items if i['name'] == 'new')
        self.assertEqual((added['source'], added['files']), ('downloaded', ['style/new.safetensors']))
        self.assertEqual(len(items), 5)


class DeleteTests(Base):
    def setUp(self):
        super().setUp()
        self.seed()
        self.records.migrate()
        self.foo = self.by_name('foo')
        self.file = self.foo['files'][0]

    def assertBlocked(self, text):
        with self.assertRaises(HTTPException) as caught:
            self.records.delete(self.foo['id'])
        self.assertEqual(caught.exception.status_code, 409)
        self.assertIn(text, caught.exception.detail)
        self.assertTrue(self.records._path(self.foo['id']).exists())

    def graph(self, value):
        return {'queue_running': [[0, 'p', {'1': {'inputs': {'lora_name': value}}}]], 'queue_pending': []}

    def test_active_run_blocks(self):
        run = self.add_run('foo', status='running', created='2026-04-01T00:00:00')
        self.records.sync()
        self.assertBlocked('running')
        self.assertEqual(run['status'], 'running')

    def test_generate_job_blocks(self):
        self.jobs = [{'status': 'running', 'request': {'loras': [{'name': self.file, 'strength': 1}]}}]
        self.assertBlocked('Generate')
        self.jobs = [{'status': 'succeeded', 'request': {'loras': [{'name': self.file}]}}]
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')

    def test_comfy_job_blocks(self):
        self.comfy = self.graph(self.file)
        self.assertBlocked('ComfyUI job')

    def test_comfy_failures_fail_closed(self):
        for bad in (httpx.ReadTimeout('slow'), {'queue_running': []}, {'queue_running': [[0, 'p', None]], 'queue_pending': []},
                    {'queue_running': [], 'queue_pending': [[0, 'p', {'1': {'inputs': {}}}], [1]]}):
            self.comfy = bad
            self.assertBlocked("Could not check ComfyUI's queue. Try again.")
            self.assertFalse(self.records.usage(self.foo['id'])['comfy_checked'])

    def test_connection_refused_is_not_a_blocker(self):
        self.comfy = httpx.ConnectError('refused')
        usage = self.records.usage(self.foo['id'])
        self.assertEqual(usage['blockers'], [])
        self.assertTrue(usage['comfy_checked'])
        self.assertEqual(usage['removes']['runs'], 2)
        self.assertEqual(usage['dataset'], '1_foo')
        self.records.delete(self.foo['id'])

    def test_manifest_owned_file_blocks(self):
        self.records = self.make(owned_paths=lambda: {str(self.models / 'loras' / self.file)})
        self.assertBlocked('Remove it in Models.')

    def test_manifest_blocker_ends_when_models_deleted_the_file(self):
        # Models delete removes the file but keeps the manifest line; the record must stay deletable.
        self.records = self.make(owned_paths=lambda: {str(self.models / 'loras' / self.file)})
        (self.models / 'loras' / self.file).unlink()
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')

    def test_run_adopted_during_the_comfy_read_is_not_deleted(self):
        holder = {}

        def stale_then_adopt(records, record):
            holder['run'] = self.add_run('foo', status='running', created='2026-06-01T00:00:00')
            self.records.sync()  # A concurrent GET adopts the new active run.
            return [], True  # blockers() saw the older record.
        with patch.object(LoraRecords, 'blockers', stale_then_adopt), self.assertRaises(HTTPException) as caught:
            self.records.delete(self.foo['id'])
        self.assertEqual(caught.exception.status_code, 409)
        run = holder['run']
        self.assertTrue((self.queue.root / run['id']).exists())
        self.assertTrue((self.workspace / 'outputs' / f'foo-{run["id"]}').exists())
        self.assertTrue((self.models / 'loras' / self.file).exists())
        self.assertFalse(self.records._load()[self.foo['id']]['deleting'])

    def test_delete_removes_files_runs_and_keeps_dataset(self):
        run_ids = self.foo['runs']
        self.records.delete(self.foo['id'])
        self.assertFalse(self.records._path(self.foo['id']).exists())
        self.assertFalse((self.models / 'loras' / self.file).exists())
        for run_id in run_ids:
            self.assertFalse((self.queue.root / run_id).exists())
        self.assertEqual([p.name for p in (self.workspace / 'outputs').iterdir()].__len__(), 1)  # bar's output stays
        self.assertTrue((self.models / 'loras/foo.safetensors').exists())
        self.assertTrue((self.workspace / 'datasets/1_foo/generation.json').exists())
        self.assertTrue((self.queue.root / self.by_name('bar')['runs'][0]).exists())

    def test_a_published_weight_that_cannot_be_removed_keeps_the_record_and_runs(self):
        # vavo, #43: unlink raised PermissionError, but the run and the record were removed and delete said "deleted".
        weight = self.models / 'loras' / self.file
        real_unlink = Path.unlink

        def unlink(path, *args, **kwargs):
            if path == weight:
                raise PermissionError(13, 'Permission denied')
            return real_unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', unlink), self.assertRaises(HTTPException) as caught:
            self.records.delete(self.foo['id'])
        self.assertEqual(caught.exception.status_code, 500)
        self.assertTrue(weight.exists())
        self.assertTrue(self.records._path(self.foo['id']).exists())
        for run_id in self.foo['runs']:
            self.assertTrue((self.queue.root / run_id).exists())
        item = self.records.get(self.foo['id'])
        self.assertFalse(item['deleting'])  # The user can try again.
        self.assertNotEqual(item['status'], 'deleting')
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')  # The retry works.
        self.assertFalse(weight.exists())
        self.assertFalse(self.records._path(self.foo['id']).exists())

    def test_a_run_folder_that_cannot_be_removed_keeps_the_record(self):
        with patch.object(shutil, 'rmtree', side_effect=PermissionError(13, 'Permission denied')), \
                self.assertRaises(HTTPException):
            self.records.delete(self.foo['id'])
        self.assertTrue(self.records._path(self.foo['id']).exists())
        self.assertFalse(self.records.get(self.foo['id'])['deleting'])
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')

    def test_a_partly_removed_run_folder_keeps_its_run_and_a_retry_removes_it(self):
        # Breaking review: a failed try removed run.json, so sync() dropped the run and the retry left its folder.
        run_dir = self.queue.root / self.foo['runs'][0]
        real_rmtree = shutil.rmtree

        (run_dir / 'logs').mkdir(exist_ok=True)
        (run_dir / 'logs/train.log').write_text('log')

        failed = []

        def rmtree(path, *args, **kwargs):
            # A partial rmtree: the files under the path go, then a permission error stops it once.
            if not failed and Path(path).is_relative_to(run_dir):
                failed.append(path)
                for file in sorted(Path(path).rglob('*'), key=lambda p: p.name != 'run.json'):
                    if file.is_file():
                        file.unlink()
                raise PermissionError(13, 'Permission denied')
            return real_rmtree(path, *args, **kwargs)

        with patch.object(shutil, 'rmtree', rmtree), self.assertRaises(HTTPException):
            self.records.delete(self.foo['id'])
        self.assertTrue(self.records._path(self.foo['id']).exists())
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')
        self.assertFalse(run_dir.exists())

    def test_a_run_folder_that_cannot_be_removed_after_its_run_json_is_still_removed_by_a_retry(self):
        # Breaking review: rmdir failed after run.json was gone; sync() dropped the run and the retry left the folder.
        run_dir = self.queue.root / self.foo['runs'][0]
        real_rmdir = Path.rmdir

        def rmdir(path, *args, **kwargs):
            if path == run_dir:
                raise PermissionError(13, 'Permission denied')
            return real_rmdir(path, *args, **kwargs)

        with patch.object(Path, 'rmdir', rmdir), self.assertRaises(HTTPException):
            self.records.delete(self.foo['id'])
        self.assertFalse((run_dir / 'run.json').exists())
        self.records.sync()
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')
        self.assertFalse(run_dir.exists())

    def test_a_record_file_that_cannot_be_removed_fails_the_delete(self):
        real_unlink = Path.unlink
        record = self.records._path(self.foo['id'])

        def unlink(path, *args, **kwargs):
            if path == record:
                raise PermissionError(13, 'Permission denied')
            return real_unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', unlink), self.assertRaises(HTTPException) as caught:
            self.records.delete(self.foo['id'])
        self.assertEqual(caught.exception.status_code, 500)
        self.assertFalse(self.records._load()[self.foo['id']]['deleting'])
        self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')

    def test_a_weight_that_is_already_gone_counts_as_removed(self):
        # The file goes away between the check and the unlink: that still counts as removed.
        weight = self.models / 'loras' / self.file
        real_unlink = Path.unlink

        def unlink(path, *args, **kwargs):
            if path == weight:
                real_unlink(path)
                raise FileNotFoundError(2, 'No such file')
            return real_unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', unlink):
            self.assertEqual(self.records.delete(self.foo['id'])['status'], 'deleted')
        self.assertFalse(self.records._path(self.foo['id']).exists())

    def test_crash_after_files_leaves_deleting_record_and_second_delete_finishes(self):
        with patch.object(LoraRecords, '_delete_runs', side_effect=RuntimeError('crash')), self.assertRaises(RuntimeError):
            self.records.delete(self.foo['id'])
        item = self.records.get(self.foo['id'])
        self.assertTrue(item['deleting'])
        self.assertEqual(item['status'], 'deleting')
        self.assertFalse((self.models / 'loras' / self.file).exists())
        self.records.sync()
        self.assertTrue(self.records.get(self.foo['id'])['deleting'])
        self.records.delete(self.foo['id'])
        self.assertFalse(self.records._path(self.foo['id']).exists())
        self.assertFalse((self.queue.root / self.foo['runs'][0]).exists())
        self.assertTrue((self.workspace / 'datasets/1_foo').is_dir())


    def test_delete_and_dataset_rename_do_not_deadlock(self):
        # Dataset rename and delete take the records lock, then the queue lock (sync() lists runs). Same order in both.
        import threading
        inside, done = threading.Event(), []

        def rename():
            with self.records.lock, self.queue.lock:
                inside.set()
                time.sleep(0.2)
                self.records.begin_rename('1_foo', '1_new')
                self.records.finish_rename()
            done.append('rename')

        def delete():
            inside.wait(2)
            self.records.delete(self.foo['id'])
            done.append('delete')
        threads = [threading.Thread(target=rename, daemon=True), threading.Thread(target=delete, daemon=True)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
        self.assertEqual(sorted(done), ['delete', 'rename'])

    def test_an_unreadable_rename_journal_is_kept_and_a_later_start_finishes_the_rename(self):
        # A read error is not "nothing to do": the journal stays, so the records still get the new dataset name.
        self.records.begin_rename('1_foo', '1_new')
        (self.workspace / 'datasets/1_foo').rename(self.workspace / 'datasets/1_new')
        real_read = Path.read_text

        def read_text(path, *args, **kwargs):
            if path == self.records.journal:
                raise PermissionError(13, 'Permission denied')
            return real_read(path, *args, **kwargs)

        with patch.object(Path, 'read_text', read_text):
            self.records.startup()
            with self.assertRaises(PermissionError):
                self.records.finish_rename()
        self.assertTrue(self.records.journal.exists())
        self.assertEqual(self.records._load()[self.foo['id']]['dataset'], '1_foo')
        self.records.startup()
        self.assertFalse(self.records.journal.exists())
        self.assertEqual(self.records._load()[self.foo['id']]['dataset'], '1_new')

    def test_a_kept_rename_journal_is_finished_before_the_next_rename_starts(self):
        # Breaking review: a second rename wrote over a kept journal, so the first rename never reached the records.
        self.records.begin_rename('1_foo', '1_new')
        (self.workspace / 'datasets/1_foo').rename(self.workspace / 'datasets/1_new')
        real_read = Path.read_text
        journal = self.records.journal

        def read_text(path, *args, **kwargs):
            if path == journal:
                raise PermissionError(13, 'Permission denied')
            return real_read(path, *args, **kwargs)

        with patch.object(Path, 'read_text', read_text):
            with self.assertRaises(PermissionError):
                self.records.finish_rename()
            with self.assertRaises(HTTPException) as caught:  # Still unreadable: the next rename waits.
                self.records.begin_rename('1_other', '1_else')
            self.assertEqual(caught.exception.status_code, 409)
        self.records.begin_rename('1_other', '1_else')  # Readable again: the first rename finishes first.
        self.assertEqual(self.records._load()[self.foo['id']]['dataset'], '1_new')
        self.assertEqual(json.loads(journal.read_text()), {'old': '1_other', 'new': '1_else'})

class RecordApiTests(Base):
    def setUp(self):
        super().setUp()
        self.seed()
        self.records.migrate()

    def test_rename_validates_and_keeps_files(self):
        foo = self.by_name('foo')
        for bad in ('', '   ', 'x' * 81, 'a\nb', 'a\x00b', 5, None):
            with self.assertRaises(HTTPException) as caught:
                self.records.rename(foo['id'], bad)
            self.assertEqual(caught.exception.status_code, 400)
        item = self.records.rename(foo['id'], '  My LoRA  ')
        self.assertEqual(item['name'], 'My LoRA')
        self.assertEqual(item['files'], foo['files'])
        self.assertTrue((self.models / 'loras' / foo['files'][0]).exists())
        with self.assertRaises(HTTPException) as caught:
            self.records.rename('0' * 32, 'x')
        self.assertEqual(caught.exception.status_code, 404)

    def test_item_status_and_counts(self):
        items = {i['name']: i for i in self.records.list() if i['source'] == 'trained'}
        self.assertEqual(items['foo']['status'], 'ready')
        self.assertEqual(items['bar']['status'], 'not_published')
        self.assertEqual(items['foo']['run_count'], 2)
        self.assertEqual(items['bar']['checkpoint_count'], 2)
        self.assertGreater(items['foo']['size_bytes'], 0)

    def test_download_returns_bytes_and_conflicts_while_active(self):
        foo = self.by_name('foo')
        path, name = self.records.download(foo['id'])
        self.assertEqual(path.read_bytes(), (self.models / 'loras' / foo['files'][0]).read_bytes())
        self.assertEqual(name, 'foo.safetensors')
        bar = self.by_name('bar')
        self.assertEqual(self.records.download(bar['id'])[0].parent, self.workspace / 'outputs' / Path(self.queue.get(bar['runs'][0])['output_dir']).name)
        self.add_run('foo', status='running', created='2026-05-01T00:00:00')
        with self.assertRaises(HTTPException) as caught:
            self.records.download(foo['id'])
        self.assertEqual(caught.exception.status_code, 409)
        empty = self.records._record(record_id('file', 'broken.safetensors'))
        self.assertEqual(self.records.download(empty['id'])[1], 'broken.safetensors')

    def test_router_wiring(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        app = FastAPI()
        app.include_router(loras.create_router(self.records))
        client = TestClient(app)
        listing = client.get('/api/lora-library').json()['loras']
        self.assertEqual(len(listing), 4)
        foo = next(i for i in listing if i['id'] == record_id('trained', 'foo'))
        self.assertEqual(client.get(f'/api/lora-library/{foo["id"]}/download').content,
                         (self.models / 'loras' / foo['files'][0]).read_bytes())
        self.assertEqual(client.patch(f'/api/lora-library/{foo["id"]}', json={'name': ''}).status_code, 400)
        self.assertEqual(client.get(f'/api/lora-library/{foo["id"]}/usage').json()['removes']['runs'], 2)
        self.assertEqual(client.delete(f'/api/lora-library/{foo["id"]}').status_code, 200)
        self.assertEqual(client.get(f'/api/lora-library/{foo["id"]}').status_code, 404)


class WorkflowTests(Base):
    """L2: New LoRA, the editable fields and the checkpoint the user picks."""

    def setUp(self):
        super().setUp()
        self.published = []
        self.records = self.make(datasets=lambda: {'1_foo': {'images': 3, 'captioned_images': 2, 'preview_files': ['a.png', 'b.png', 'c.png', 'd.png']}},
                                 publish=self.publish)
        self.seed()
        self.records.migrate()
        self.foo = self.by_name('foo')

    def publish(self, run_id, name):
        rel = f'ControlPilot/{run_id}/{name}'
        source = Path(self.queue.get(run_id)['output_dir']) / name
        target = self.models / 'loras' / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(source.read_bytes())
        self.published.append(rel)
        return rel

    def test_create_makes_a_draft_that_adopts_its_first_run(self):
        item = self.records.create({'name': 'Foo', 'kind': 'person', 'trigger': 'fooxp', 'dataset': '1_foo'})
        self.assertEqual((item['source'], item['kind'], item['trigger'], item['family'], item['status']), ('trained', 'person', 'fooxp', 'sdxl', 'empty'))
        self.assertEqual(item['output_names'], ['foo_2'])  # "foo" is taken by the migrated runs.
        self.assertEqual(item['dataset_info'], {'name': '1_foo', 'missing': False, 'images': 3, 'captioned_images': 2, 'preview_files': ['a.png', 'b.png', 'c.png']})
        run = self.add_run('foo_2', status='running', created='2026-04-01T00:00:00')
        adopted = self.records.get(item['id'])
        self.assertEqual((adopted['runs'], adopted['status'], adopted['trigger'], adopted['kind']), ([run['id']], 'training', 'fooxp', 'person'))
        self.assertEqual(adopted['latest_run']['status'], 'running')
        self.assertEqual(sum(r['name'] == 'Foo' for r in self.records.list()), 1)

    def test_create_and_update_refuse_bad_fields(self):
        for payload in ({}, {'name': ''}, {'name': 'x', 'kind': 'robot'}, {'name': 'x', 'trigger': '1abc'},
                        {'name': 'x', 'dataset': '../etc'}, {'name': 'x', 'dataset': '1_none'}, {'name': 'x', 'colour': 'red'},
                        {'name': 'x', 'family': 'sd9'}, {'name': 'x', 'checkpoint': {'run_id': 'a', 'name': 'b'}}):
            with self.subTest(payload=payload), self.assertRaises(HTTPException):
                self.records.create(payload)
        downloaded = self.records._record(record_id('file', 'foo.safetensors'))
        with self.assertRaises(HTTPException):
            self.records.update(downloaded['id'], {'dataset': '1_foo'})
        self.assertEqual(self.records.update(downloaded['id'], {'trigger': 'ohwx2'})['trigger'], 'ohwx2')

    def test_a_new_dataset_drops_the_old_caption_set(self):
        (self.workspace / 'datasets/1_bar').mkdir(parents=True)
        self.assertIsNotNone(self.foo['caption_set'])
        item = self.records.update(self.foo['id'], {'dataset': '1_bar'})
        self.assertEqual((item['dataset'], item['caption_set']), ('1_bar', None))
        self.assertEqual(item['dataset_info']['missing'], True)  # 1_bar is not in the dataset list.

    def test_pick_a_checkpoint_publishes_it_and_keeps_it_over_sync(self):
        a = self.foo['runs'][0]
        item = self.records.update(self.foo['id'], {'checkpoint': {'run_id': a, 'name': 'foo-000001.safetensors'}})
        rel = f'ControlPilot/{a}/foo-000001.safetensors'
        self.assertEqual(item['checkpoint'], {'run_id': a, 'name': 'foo-000001.safetensors', 'file': rel, 'chosen': True, 'succeeded_runs': [a]})
        self.assertIn(rel, item['files'])
        self.assertEqual(item['status'], 'ready')
        self.records.sync()
        self.assertEqual(self.records.get(self.foo['id'])['checkpoint']['name'], 'foo-000001.safetensors')
        # A newer successful run replaces the pick with that run's final file.
        new = self.add_run('foo', created='2026-06-01T00:00:00')
        self.assertEqual(self.records.get(self.foo['id'])['checkpoint'], {'run_id': new['id'], 'name': 'foo.safetensors', 'file': None})

    def test_a_pick_of_an_older_run_stays_until_a_run_succeeds_after_the_pick(self):
        a = self.foo['runs'][0]
        self.add_run('foo', created='2026-06-01T00:00:00')  # It succeeded before the pick.
        self.records.sync()
        self.records.update(self.foo['id'], {'checkpoint': {'run_id': a, 'name': 'foo-000001.safetensors'}})
        self.records.sync()
        self.assertEqual(self.records.get(self.foo['id'])['checkpoint']['name'], 'foo-000001.safetensors')
        # A run that succeeds after the pick replaces it.
        newer = self.add_run('foo', created='2026-07-01T00:00:00')
        self.assertEqual(self.records.get(self.foo['id'])['checkpoint']['run_id'], newer['id'])
        # A pick saved before succeeded_runs existed keeps the old rule: a newer succeeded run replaces it.
        record = self.records._record(self.foo['id'])
        self.records._save(dict(record, checkpoint={'run_id': a, 'name': 'foo-000001.safetensors', 'file': f'ControlPilot/{a}/foo-000001.safetensors', 'chosen': True}))
        self.assertEqual(self.records.get(self.foo['id'])['checkpoint']['run_id'], newer['id'])

    def test_a_pick_whose_file_is_gone_falls_back(self):
        a = self.foo['runs'][0]
        self.records.update(self.foo['id'], {'checkpoint': {'run_id': a, 'name': 'foo-000001.safetensors'}})
        (self.models / 'loras' / f'ControlPilot/{a}/foo-000001.safetensors').unlink()
        self.assertEqual(self.records.get(self.foo['id'])['checkpoint']['name'], 'foo.safetensors')

    def test_pick_refuses_other_runs_failed_runs_and_unknown_files(self):
        failed, other = self.foo['runs'][1], self.by_name('bar')['runs'][0]
        for choice, code in (({'run_id': other, 'name': 'bar.safetensors'}, 400), ({'run_id': failed, 'name': 'x'}, 409),
                             ({'run_id': self.foo['runs'][0], 'name': '../x.safetensors'}, 404), ('foo', 400)):
            with self.subTest(choice=choice), self.assertRaises(HTTPException) as caught:
                self.records.update(self.foo['id'], {'checkpoint': choice})
            self.assertEqual(caught.exception.status_code, code)
        self.assertEqual(self.published, [])

    def test_crash_after_publish_before_the_record_is_saved_then_retry(self):
        a = self.foo['runs'][0]
        with patch.object(loras, 'write_json', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.records.update(self.foo['id'], {'checkpoint': {'run_id': a, 'name': 'foo-000001.safetensors'}})
        self.assertNotEqual(self.records.get(self.foo['id'])['checkpoint']['name'], 'foo-000001.safetensors')
        item = self.records.update(self.foo['id'], {'checkpoint': {'run_id': a, 'name': 'foo-000001.safetensors'}})
        self.assertEqual(item['checkpoint']['name'], 'foo-000001.safetensors')

    def test_list_survives_a_failing_dataset_list_and_reads_the_saved_test(self):
        self.records.datasets = lambda: (_ for _ in ()).throw(OSError('disk'))
        a = self.foo['runs'][0]
        (self.queue.root / a / 'comparison.json').write_text(json.dumps({'status': 'succeeded', 'request': {'artifact': 'foo.safetensors'},
                                                                          'images': [{'label': 'Without LoRA', 'url': '/x'}, 'bad']}))
        item = next(i for i in self.records.list() if i['id'] == self.foo['id'])
        # A read error is not "not found": the item says the list did not load.
        self.assertEqual(item['dataset_info'], {'name': '1_foo', 'missing': False, 'error': 'The dataset list did not load.', 'images': 0, 'captioned_images': 0, 'preview_files': []})
        self.assertEqual(self.records.get(self.foo['id'])['dataset_info']['error'], 'The dataset list did not load.')
        self.assertEqual(item['test'], {'run_id': a, 'status': 'succeeded', 'artifact': 'foo.safetensors', 'images': [{'label': 'Without LoRA', 'url': '/x'}]})
        # A file that does not load is not "No test yet".
        (self.queue.root / a / 'comparison.json').write_text('{broken')
        self.assertEqual(self.records.get(self.foo['id'])['test'], {'run_id': a, 'status': 'unreadable', 'error': 'The saved test did not load.', 'images': []})
        (self.queue.root / a / 'comparison.json').unlink()
        self.assertIsNone(self.records.get(self.foo['id'])['test'])

    def test_a_saved_test_of_another_checkpoint_is_not_the_test_of_the_lora(self):
        a = self.foo['runs'][0]
        self.assertEqual(self.foo['checkpoint']['name'], 'foo.safetensors')
        (self.queue.root / a / 'comparison.json').write_text(json.dumps({'status': 'succeeded', 'request': {'artifact': 'foo-000001.safetensors'}, 'images': [{'url': '/x'}]}))
        self.assertIsNone(self.records.get(self.foo['id'])['test'])
        self.records.update(self.foo['id'], {'checkpoint': {'run_id': a, 'name': 'foo-000001.safetensors'}})
        self.assertEqual(self.records.get(self.foo['id'])['test']['status'], 'succeeded')

    def test_router_create_and_patch(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        app = FastAPI()
        app.include_router(loras.create_router(self.records))
        client = TestClient(app)
        made = client.post('/api/lora-library', json={'name': 'Cat character', 'kind': 'character', 'trigger': 'ctchr'})
        self.assertEqual(made.status_code, 200)
        self.assertEqual(made.json()['output_names'], ['cat_character'])
        rid = made.json()['id']
        self.assertEqual(client.patch(f'/api/lora-library/{rid}', json={'dataset': '1_foo'}).json()['dataset'], '1_foo')
        self.assertEqual(client.patch(f'/api/lora-library/{rid}', json={'nope': 1}).status_code, 400)

    def test_router_refuses_wrong_field_types_on_post_and_patch(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        app = FastAPI()
        app.include_router(loras.create_router(self.records))
        client = TestClient(app, raise_server_exceptions=False)
        before = len(self.records.list())
        for field, value in (('kind', ['person']), ('kind', {'a': 1}), ('family', {'sdxl': 1}), ('family', ['sdxl']),
                             ('name', ['x']), ('trigger', {'a': 1}), ('base_model', ['x']), ('dataset', ['1_foo']),
                             ('builder_job', {'a': 1}), ('checkpoint', ['a', 'b']), ('dataset', 'ü' * 200)):
            with self.subTest(field=field, value=value):
                made = client.post('/api/lora-library', json={'name': 'Typed', field: value} if field != 'name' else {field: value})
                self.assertEqual(made.status_code, 400, made.text)
                changed = client.patch(f'/api/lora-library/{self.foo["id"]}', json={field: value})
                self.assertEqual(changed.status_code, 400, changed.text)
        self.assertEqual(len(self.records.list()), before)
        self.assertEqual(client.post('/api/lora-library', json=['name']).status_code, 422)


if __name__ == '__main__':
    unittest.main()
