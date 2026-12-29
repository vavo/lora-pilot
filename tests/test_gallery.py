import base64
import io
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image
from PIL.PngImagePlugin import PngInfo

from apps.Portal.services import activity, gallery as gallery_module, gallery_upscale
from apps.Portal.services.gallery import Gallery, classify, create_router, encode_cursor, parse_search
from apps.Portal.services.generate import Generator, create_router as create_generate_router
from comfy_queue_shapes import malformed_queues

HEX = 'a1' * 16


def png_bytes(text=None, size=(4, 4), color=0):
    info = PngInfo()
    for key, value in (text or {}).items():
        info.add_text(key, value)
    buffer = io.BytesIO()
    Image.new('RGB', size, (color % 256, 0, 0)).save(buffer, 'PNG', pnginfo=info)
    return buffer.getvalue()


def graph_text(prompt='a robot', model='base', lora=None, sampler='euler', steps=20, cfg=7.0, seed=1):
    nodes = {'1': {'class_type': 'CheckpointLoaderSimple', 'inputs': {'ckpt_name': model + '.safetensors'}},
             '3': {'class_type': 'CLIPTextEncode', 'inputs': {'text': prompt, 'clip': ['1', 1]}}}
    source = ['1', 0]
    if lora:
        nodes['2'] = {'class_type': 'LoraLoader', 'inputs': {'model': ['1', 0], 'lora_name': lora + '.safetensors',
                                                              'strength_model': 0.8}}
        source = ['2', 0]
    nodes['13'] = {'class_type': 'KSampler', 'inputs': {'model': source, 'positive': ['3', 0], 'steps': steps, 'cfg': cfg,
                                                          'seed': seed, 'sampler_name': sampler, 'scheduler': 'normal'}}
    return json.dumps(nodes)


class Base(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for key in ('GALLERY_DB_FILE', 'MEDIAPILOT_DB_FILE', 'MEDIAPILOT_ACCESS_PASSWORD'):
            os.environ.pop(key, None)
        self.root = Path(temp.name).resolve()
        self.comfy_dir, self.invoke_dir = self.root / 'outputs/comfy', self.root / 'outputs/invoke'
        self.comfy_dir.mkdir(parents=True)
        self.invoke_dir.mkdir(parents=True)
        self.g = Gallery(self.root, mediapilot_db=self.root / 'mediapilot.db')
        self.g.open()
        app = FastAPI()
        app.include_router(create_router(self.g))
        self.client = TestClient(app)

    def png(self, relative, root='comfy', age=60, text=None, size=(4, 4), color=0, data=None):
        path = (self.comfy_dir if root == 'comfy' else self.invoke_dir) / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data if data is not None else png_bytes(text, size, color))
        stamp = time.time() - age
        os.utime(path, (stamp, stamp))
        return path

    def rows(self, where='1'):
        db = self.g.connect()
        try:
            return {(row['root'], row['path']): dict(row) for row in db.execute(f'SELECT * FROM files WHERE {where}')}
        finally:
            db.close()

    def query(self, sql, params=()):
        db = self.g.connect()
        try:
            return [tuple(row) for row in db.execute(sql, params)]
        finally:
            db.close()

    def file_id(self, path, root='comfy'):
        return self.rows()[(root, path)]['id']

    def names(self, **params):
        response = self.client.get('/api/gallery', params={'limit': 200, **params})
        self.assertEqual(response.status_code, 200, response.text)
        return sorted(item['name'] for item in response.json()['items'])


class DatabaseTests(Base):
    def test_fts5_is_available_with_the_gallery_tokenizer(self):
        db = sqlite3.connect(':memory:')
        db.execute("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='unicode61 remove_diacritics 2')")
        db.execute("INSERT INTO t VALUES ('café')")
        self.assertEqual(db.execute("SELECT count(*) FROM t WHERE t MATCH 'cafe'").fetchone()[0], 1)

    def test_open_creates_the_database_in_wal_mode(self):
        self.assertTrue(self.g.db_path.is_file())
        db = self.g.connect()
        self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
        db.close()

    def test_the_api_answers_503_before_open(self):
        fresh = Gallery(self.root / 'other')
        app = FastAPI()
        app.include_router(create_router(fresh))
        self.assertFalse(fresh.ready)
        self.assertEqual(TestClient(app).get('/api/gallery').status_code, 503)

    def test_a_corrupt_index_is_moved_aside_and_built_again(self):
        self.g.db_path.unlink()
        self.g.db_path.write_bytes(b'this is not a database' * 500)
        fresh = Gallery(self.root, mediapilot_db=self.root / 'mediapilot.db')
        self.png('a.png')
        fresh.step()
        self.assertEqual(len(list(self.g.db_path.parent.glob('gallery.db.damaged-*'))), 1)
        self.assertIsNotNone(fresh.state['rebuilt_at'])
        self.assertTrue(fresh.ready)
        db = fresh.connect()
        self.assertEqual(db.execute('SELECT path FROM files').fetchall()[0][0], 'a.png')
        db.close()

    def locked_index(self):
        # In WAL mode only an exclusive-locking connection blocks readers, like a volume that cannot share memory.
        other = sqlite3.connect(self.g.db_path, isolation_level=None)
        other.execute('PRAGMA locking_mode = EXCLUSIVE')
        other.execute('BEGIN IMMEDIATE')
        other.execute('CREATE TABLE IF NOT EXISTS lock_probe (x)')
        self.addCleanup(other.close)
        return other

    def test_a_locked_index_gives_503_for_reads_and_writes_then_recovers(self):
        self.png('a.png')
        self.g.step()
        file_id = self.file_id('a.png')
        self.g.busy_timeout = 0.2
        other = self.locked_index()
        self.assertEqual(self.client.get('/api/gallery').status_code, 503)
        self.assertEqual(self.client.post('/api/gallery/like', json={'ids': [file_id]}).status_code, 503)
        other.execute('ROLLBACK')
        other.close()
        self.assertEqual(self.client.get('/api/gallery').status_code, 200)
        self.assertEqual(self.client.post('/api/gallery/like', json={'ids': [file_id]}).status_code, 200)


class ScanTests(Base):
    @unittest.skipUnless(shutil.which('ffmpeg'), 'requires FFmpeg')
    def test_video_poster_cache_and_replacement(self):
        path = self.comfy_dir / 'clip.mp4'
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x32',
                        '-frames:v', '1', str(path)], check=True)
        os.utime(path, (1700000000, 1700000000))
        self.g.step()
        url = self.client.get('/api/gallery').json()['items'][0]['thumb_url']
        first = self.client.get(url)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(Image.open(io.BytesIO(first.content)).format, 'WEBP')
        with patch.object(self.g, 'video_frame', side_effect=AssertionError('unexpected extraction')):
            self.assertEqual(self.client.get(url).content, first.content)
        self.png('clip.mp4', data=b'invalid video')
        self.g.step()
        self.assertEqual(self.client.get(url).status_code, 422)

    def test_classify(self):
        self.assertEqual(classify('comfy', f'LoRA-Pilot/Generate/{HEX}.png'), ('generate', HEX))
        self.assertEqual(classify('comfy', 'LoRA-Pilot/Generate/not-a-job.png'), ('generate', None))
        self.assertEqual(classify('comfy', 'LoRA-Pilot/run7/000_00001_.png'), ('lora_test', 'run7'))
        self.assertEqual(classify('comfy', 'mediapilot-upscaled/x.png'), ('upscaled', None))
        self.assertEqual(classify('comfy', 'LoRA-Pilot/Upscaled/x.png'), ('upscaled', None))
        self.assertEqual(classify('invoke', 'a/b.png'), ('invoke', None))
        self.assertEqual(classify('comfy', 'sub/x.png'), ('comfy', None))

    def test_scan_indexes_both_roots_and_classifies_each_file(self):
        for relative in ['a.png', 'sub/deep/b.png', f'LoRA-Pilot/Generate/{HEX}.png', 'LoRA-Pilot/run1/000_00001_.png',
                         'mediapilot-upscaled/x.png', 'LoRA-Pilot/Upscaled/y.png',
                         'LoRA-Pilot/generate/work.png', '_thumbs/t.png', '.hidden/h.png']:
            self.png(relative)
        self.png('i.png', 'invoke')
        (self.comfy_dir / 'clip.mp4').write_bytes(b'not really a video')
        os.utime(self.comfy_dir / 'clip.mp4', (time.time() - 60,) * 2)
        self.g.step()
        found = {path: (row['source'], row['origin_id'], row['kind']) for (root, path), row in self.rows().items()
                 if root == 'comfy'}
        self.assertEqual(found, {
            'a.png': ('comfy', None, 'image'), 'sub/deep/b.png': ('comfy', None, 'image'),
            f'LoRA-Pilot/Generate/{HEX}.png': ('generate', HEX, 'image'),
            'LoRA-Pilot/run1/000_00001_.png': ('lora_test', 'run1', 'image'),
            'mediapilot-upscaled/x.png': ('upscaled', None, 'image'), 'LoRA-Pilot/Upscaled/y.png': ('upscaled', None, 'image'),
            'clip.mp4': ('comfy', None, 'video')})
        self.assertEqual({path: row['source'] for (root, path), row in self.rows().items() if root == 'invoke'},
                         {'i.png': 'invoke'})

    def test_a_file_written_now_waits_for_the_next_scan(self):
        self.png('fresh.png', age=0)
        self.g.step()
        self.assertEqual(self.rows(), {})
        stamp = time.time() - 30
        os.utime(self.comfy_dir / 'fresh.png', (stamp, stamp))
        self.g.scan()
        self.assertEqual([path for _, path in self.rows()], ['fresh.png'])

    def test_a_half_written_png_is_skipped_then_listed_unreadable_then_read_when_complete(self):
        whole = png_bytes({'parameters': 'a cat\nSteps: 9'}, size=(100, 100))
        path = self.png('half.png', data=whole[:20], age=10)
        self.g.step()
        self.assertEqual(self.rows(), {}, 'younger than UNREADABLE_GRACE: read again later')
        stamp = time.time() - 300
        os.utime(path, (stamp, stamp))
        self.g.scan()
        [row] = self.rows().values()
        self.assertEqual(row['readable'], 0)
        first_id = row['id']
        path.write_bytes(whole)  # The writer finishes: mtime and size change.
        stamp = time.time() - 20
        os.utime(path, (stamp, stamp))
        self.g.scan()
        [row] = self.rows().values()
        self.assertEqual((row['id'], row['readable'], row['steps'], row['prompt']), (first_id, 1, 9, 'a cat'))

    def test_a_file_deleted_between_walk_and_sync_leaves_no_row_and_no_crash(self):
        gone = self.png('gone.png')
        self.png('kept.png', color=9)
        found, incomplete, _ = self.g.walk(self.comfy_dir)
        gone.unlink()
        with patch.object(Gallery, 'walk', return_value=(found, incomplete, 0)):
            self.g.scan()
        self.assertEqual([path for _, path in self.rows()], ['kept.png'])

    def test_a_file_deleted_between_scans_loses_its_row(self):
        self.png('a.png')
        self.png('b.png', color=9)
        self.g.step()
        (self.comfy_dir / 'a.png').unlink()
        self.g.scan()
        self.assertEqual([path for _, path in self.rows()], ['b.png'])

    @unittest.skipIf(os.geteuid() == 0, 'root reads every folder')
    def test_an_unreadable_folder_keeps_its_rows_and_is_reported(self):
        self.png('locked/a.png')
        self.png('open/b.png', color=9)
        self.g.step()
        folder = self.comfy_dir / 'locked'
        folder.chmod(0)
        self.addCleanup(folder.chmod, 0o755)
        self.g.scan()
        self.assertEqual(sorted(path for _, path in self.rows()), ['locked/a.png', 'open/b.png'])
        self.assertEqual(self.g.state['unreadable_folders'], ['comfy/locked'])

    def test_a_missing_root_does_not_delete_its_rows(self):
        self.png('i.png', 'invoke')
        self.png('c.png')
        self.g.step()
        (self.invoke_dir / 'i.png').unlink()
        self.invoke_dir.rmdir()
        self.g.scan()
        self.assertEqual(sorted(root for root, _ in self.rows()), ['comfy', 'invoke'])

    def test_a_rename_keeps_id_like_tags_and_collections(self):
        self.png('a.png')
        self.g.step()
        file_id = self.file_id('a.png')
        self.g.like([file_id], True)
        self.g.tag([file_id], ['keep'], [])
        collection = self.g.create_collection('Mine')['id']
        self.g.collect(collection, [file_id], False)
        (self.comfy_dir / 'moved').mkdir()
        os.rename(self.comfy_dir / 'a.png', self.comfy_dir / 'moved/b.png')
        self.g.scan()
        self.assertEqual(list(self.rows()), [('comfy', 'moved/b.png')])
        item = self.g.get(file_id)
        self.assertEqual((item['path'], item['liked'], item['tags'], item['collections']),
                         ('moved/b.png', True, ['keep'], [collection]))

    def rename_race(self, during_record):
        self.png('a.png')
        self.g.step()
        file_id = self.file_id('a.png')
        os.rename(self.comfy_dir / 'a.png', self.comfy_dir / 'b.png')
        real, calls = self.g.record, []

        def record(root, path, stat, extra=None):
            if not calls:
                calls.append(path)
                during_record(file_id)
            return real(root, path, stat, extra)

        with patch.object(self.g, 'record', side_effect=record):
            self.g.scan()
        self.g.scan()
        return file_id

    def test_a_rename_onto_a_path_that_add_indexed_meanwhile_does_not_fail_the_scan(self):
        # Save to Gallery indexes b.png between the walk and the sync: the moved row would collide with it.
        self.rename_race(lambda file_id: self.assertIsNotNone(self.g.add('comfy', 'b.png')))
        self.assertEqual(list(self.rows()), [('comfy', 'b.png')])

    def test_a_row_deleted_between_sync_steps_is_inserted_again(self):
        def delete_row(file_id):
            with self.g.writing() as db:
                db.execute('DELETE FROM files WHERE id = ?', (file_id,))

        self.rename_race(delete_row)
        self.assertEqual(list(self.rows()), [('comfy', 'b.png')])


class PathSafetyTests(Base):
    def test_links_to_outside_files_and_directory_loops_are_not_indexed(self):
        outside = Path(self.root / 'outside.png')
        outside.write_bytes(png_bytes())
        os.symlink(outside, self.comfy_dir / 'link.png')
        os.symlink(self.comfy_dir, self.comfy_dir / 'loop')
        os.symlink(self.root, self.comfy_dir / 'toroot')
        self.png('real.png')
        self.g.step()
        self.assertEqual([path for _, path in self.rows()], ['real.png'])

    def test_a_row_whose_file_became_a_link_outside_the_media_root_gives_400(self):
        path = self.png('a.png')
        self.g.step()
        file_id = self.file_id('a.png')
        outside = self.root / 'secret.png'
        outside.write_bytes(png_bytes())
        path.unlink()
        os.symlink(outside, path)
        self.assertEqual(self.client.get(f'/api/gallery/files/{file_id}/file').status_code, 400)
        self.assertEqual(self.client.get(f'/api/gallery/files/{file_id}/thumb').status_code, 400)

    def test_ids_and_cursors_cannot_name_a_path(self):
        self.png('a.png')
        self.g.step()
        self.assertEqual(self.client.get('/api/gallery/files/abc/file').status_code, 422)
        self.assertEqual(self.client.get('/api/gallery/files/..%2f..%2fetc%2fpasswd/file').status_code, 404)
        evil = base64.urlsafe_b64encode(json.dumps(['../../etc/passwd', 1]).encode()).decode()
        self.assertEqual(self.client.get('/api/gallery', params={'cursor': evil}).status_code, 400)
        self.assertEqual(self.client.get('/api/gallery', params={'cursor': evil, 'sort': 'name'}).status_code, 200)


class NameTests(Base):
    def test_unicode_and_odd_names_are_indexed_and_found(self):
        odd = ['café ünï 日本.png', 'with space.png', 'quo"te\'s.png', 'hash#1.png', 'pct%20.png', '-dash.png']
        for index, name in enumerate(odd):
            self.png(name, color=index, text={'parameters': 'a café scene'} if index == 0 else None)
        self.g.step()
        self.assertEqual(sorted(path for _, path in self.rows()), sorted(odd))
        self.assertEqual(self.names(q='cafe'), ['café ünï 日本.png'])
        self.assertEqual(self.names(q='日本'), ['café ünï 日本.png'])
        for name in odd:
            file_id = self.file_id(name)
            self.assertEqual(self.client.get(f'/api/gallery/files/{file_id}/file').status_code, 200, name)
            self.assertEqual(self.client.get(f'/api/gallery/files/{file_id}/thumb').status_code, 200, name)

    def test_a_name_that_is_not_utf8_is_skipped_and_counted(self):
        self.png('good.png')
        with open(os.fsencode(self.comfy_dir) + b'/bad\xff.png', 'wb') as stream:
            stream.write(png_bytes())
        os.utime(os.fsencode(self.comfy_dir) + b'/bad\xff.png', (time.time() - 60,) * 2)
        self.g.step()
        self.assertEqual([path for _, path in self.rows()], ['good.png'])
        self.assertEqual(self.g.state['skipped_names'], 1)


class ImportTests(Base):
    def mediapilot(self, path=None, likes=(), tags=()):
        path = path or self.root / 'mediapilot.db'
        db = sqlite3.connect(path)
        db.execute('CREATE TABLE likes (filename TEXT PRIMARY KEY)')
        db.execute('CREATE TABLE tags (filename TEXT PRIMARY KEY, folder TEXT NOT NULL)')
        db.executemany('INSERT INTO likes VALUES (?)', [(key,) for key in likes])
        db.executemany('INSERT INTO tags VALUES (?, ?)', tags)
        db.commit()
        db.close()
        return path

    def library(self):
        self.png('Faces/a.png')
        self.png('c.png', color=2)
        self.png('Other/d.png', color=3)
        self.png('b.png', 'invoke', color=4)
        self.png(f'LoRA-Pilot/Generate/{HEX}.png', color=5)
        (self.comfy_dir / 'Empty').mkdir()
        self.mediapilot(likes=['output/Faces/a.png', 'invoke/b.png', 'c.png'], tags=[('output/Faces/a.png', 'Faces')])

    def state(self):
        liked = sorted(path for (root, path), row in self.rows().items() if row['liked'])
        collections = {name: sorted(self.query(
            'SELECT f.path FROM collection_files cf JOIN files f ON f.id = cf.file_id WHERE cf.collection_id = ?', (cid,)))
            for cid, name in self.query('SELECT id, name FROM collections')}
        return liked, {name: [path for (path,) in paths] for name, paths in collections.items()}

    def test_legacy_likes_across_roots_and_reserved_folder_names(self):
        for path in ('same.mp4', 'InvokeAI/same.mp4', '_root/same.mp4', '_latest/same.mp4'):
            self.png(path, data=b'video')
        self.png('same.mp4', 'invoke', data=b'video')
        self.mediapilot(likes=['same.mp4'])
        self.g.step()
        self.assertEqual(len(self.state()[0]), 5)
        self.g.like([self.file_id('InvokeAI/same.mp4')], False)
        self.assertTrue(self.rows()[('invoke', 'same.mp4')]['liked'])
        self.assertEqual(len(self.state()[0]), 4)

    def test_import_sets_likes_and_makes_collections_without_moving_files(self):
        self.library()
        self.g.step()
        liked, collections = self.state()
        self.assertEqual(liked, ['Faces/a.png', 'b.png', 'c.png'])
        self.assertEqual(collections, {'Faces': ['Faces/a.png'], 'Empty': [], 'Other': ['Other/d.png']})
        self.assertTrue((self.comfy_dir / 'Faces/a.png').is_file())
        self.assertNotIn('LoRA-Pilot', collections)
        self.assertEqual(self.query("SELECT count(*) FROM meta WHERE key = 'mediapilot_import'"), [(1,)])

    def test_import_runs_once_and_a_new_gallery_on_the_same_database_adds_nothing(self):
        self.library()
        self.g.step()
        before = self.state()
        self.g.step()
        second = Gallery(self.root, mediapilot_db=self.root / 'mediapilot.db')
        second.step()
        self.assertEqual(self.state(), before)
        self.assertEqual(self.query('SELECT count(*) FROM collections'), [(3,)])
        self.assertEqual(self.query("SELECT count(*) FROM meta WHERE key = 'mediapilot_import'"), [(1,)])

    def test_a_like_removed_after_the_import_stays_removed_after_a_restart(self):
        self.library()
        self.g.step()
        self.g.like([self.file_id('c.png')], False)
        Gallery(self.root, mediapilot_db=self.root / 'mediapilot.db').step()
        self.assertNotIn('c.png', self.state()[0])

    # BUG gallery.py import_mediapilot: a file directly in outputs/comfy/LoRA-Pilot has source "comfy" and folder
    # "LoRA-Pilot", so the folder query turns LoRA Pilot's own folder into a collection.
    def test_a_loose_file_in_the_lora_pilot_folder_does_not_make_a_collection(self):
        self.png('LoRA-Pilot/loose.png')
        self.g.step()
        self.assertNotIn('LoRA-Pilot', self.state()[1])

    def test_a_crash_in_the_middle_of_the_import_rolls_everything_back(self):
        self.library()
        self.g.scan()
        with patch.object(gallery_module, 'now', side_effect=[gallery_module.now(), RuntimeError('crash')]):
            with self.assertRaises(RuntimeError):
                self.g.import_mediapilot()
        self.assertEqual(self.state(), ([], {}))
        self.assertEqual(self.query('SELECT count(*) FROM meta'), [(0,)])
        self.assertTrue(self.g.import_mediapilot())
        clean = self.state()
        self.assertEqual(clean[0], ['Faces/a.png', 'b.png', 'c.png'])
        self.assertEqual(sorted(clean[1]), ['Empty', 'Faces', 'Other'])

    def test_a_locked_mediapilot_database_is_retried_later(self):
        self.library()
        self.g.scan()
        other = sqlite3.connect(self.root / 'mediapilot.db', isolation_level=None)
        other.execute('BEGIN EXCLUSIVE')
        self.addCleanup(other.close)
        real = sqlite3.connect

        def quick(*args, **kwargs):
            if 'mode=ro' in str(args[0]):
                kwargs['timeout'] = 0.1
            return real(*args, **kwargs)

        with patch.object(sqlite3, 'connect', side_effect=quick):
            with self.assertRaises(sqlite3.OperationalError):
                self.g.import_mediapilot()
        self.assertEqual(self.query('SELECT count(*) FROM meta'), [(0,)])
        other.execute('ROLLBACK')
        self.assertTrue(self.g.import_mediapilot())
        self.assertIn('c.png', self.state()[0])

    def test_a_corrupt_mediapilot_database_is_noted_and_the_import_finishes(self):
        self.library()
        (self.root / 'mediapilot.db').write_bytes(os.urandom(4096))
        self.g.step()
        note = self.g.counts()['status']['mediapilot_import']['note']
        self.assertIn('unreadable', note)
        self.assertEqual(self.state()[0], [])
        self.assertIn('Faces', self.state()[1])

    def test_the_import_does_not_depend_on_the_mediapilot_password(self):
        self.library()
        for password in (None, '', 'secret'):
            with self.subTest(password=password):
                if password is None:
                    os.environ.pop('MEDIAPILOT_ACCESS_PASSWORD', None)
                else:
                    os.environ['MEDIAPILOT_ACCESS_PASSWORD'] = password
                with self.g.writing() as db:
                    db.execute('DELETE FROM meta')
                    db.execute('DELETE FROM collections')
                    db.execute('UPDATE files SET liked = 0')
                self.g.scan()
                self.assertTrue(self.g.import_mediapilot())
                self.assertEqual(self.state()[0], ['Faces/a.png', 'b.png', 'c.png'])

    # Review finding (vavo, #40): a liked Faces/a.png in the young-file window lost its like and its collection.
    def young_library(self):
        self.png('c.png', color=2)
        self.png('Faces/a.png', age=0)  # Written now: the scan leaves it for the next pass.
        self.mediapilot(likes=['output/Faces/a.png', 'c.png'])

    def age(self, relative):
        stamp = time.time() - 60
        os.utime(self.comfy_dir / relative, (stamp, stamp))

    def test_a_liked_file_in_the_young_window_keeps_its_like_and_collection_after_the_next_scan(self):
        self.young_library()
        self.g.step()
        self.assertNotIn(('comfy', 'Faces/a.png'), self.rows())
        self.assertEqual(self.state(), (['c.png'], {'Faces': []}))
        self.assertEqual(self.query('SELECT count(*) FROM import_pending'), [(2,)])
        self.age('Faces/a.png')
        self.g.step()
        self.assertEqual(self.state(), (['Faces/a.png', 'c.png'], {'Faces': ['Faces/a.png']}))
        self.assertEqual(self.query('SELECT count(*) FROM import_pending'), [(0,)])

    def test_a_restart_between_the_scans_keeps_the_pending_import(self):
        self.young_library()
        self.g.step()
        self.age('Faces/a.png')
        restarted = Gallery(self.root, mediapilot_db=self.root / 'mediapilot.db')
        restarted.step()
        self.assertEqual(self.state(), (['Faces/a.png', 'c.png'], {'Faces': ['Faces/a.png']}))
        self.assertEqual(self.query("SELECT count(*) FROM meta WHERE key = 'mediapilot_import'"), [(1,)])

    def test_a_like_removed_after_the_retry_does_not_come_back(self):
        self.young_library()
        self.g.step()
        self.age('Faces/a.png')
        self.g.step()
        self.g.like([self.file_id('Faces/a.png')], False)
        self.g.collect(self.query("SELECT id FROM collections WHERE name = 'Faces'")[0][0], [self.file_id('Faces/a.png')], True)
        self.g.step()
        Gallery(self.root, mediapilot_db=self.root / 'mediapilot.db').step()
        self.assertEqual(self.state(), (['c.png'], {'Faces': []}))

    def test_a_pending_file_deleted_from_disk_is_dropped_and_a_deleted_collection_is_not_made_again(self):
        self.young_library()
        self.png('Faces/b.png', age=0, color=5)
        self.g.step()
        (self.comfy_dir / 'Faces/a.png').unlink()
        self.g.delete_collection(self.query("SELECT id FROM collections WHERE name = 'Faces'")[0][0])
        self.age('Faces/b.png')
        self.g.step()
        self.assertEqual(self.state(), (['c.png'], {}))
        self.assertEqual(self.query('SELECT count(*) FROM import_pending'), [(0,)])

    def test_a_scan_that_cannot_read_a_folder_defers_the_import(self):
        self.png('Faces/a.png')
        self.png('c.png', color=2)
        self.mediapilot(likes=['output/Faces/a.png', 'c.png'])
        real = os.scandir

        def blocked(path):
            if str(path).endswith('Faces'):
                raise PermissionError('no access')
            return real(path)

        with patch.object(gallery_module.os, 'scandir', side_effect=blocked):
            self.g.step()
        self.assertEqual(self.query("SELECT count(*) FROM meta WHERE key = 'mediapilot_import'"), [(0,)])
        self.assertEqual(self.state(), ([], {}))
        self.g.step()
        self.assertEqual(self.state(), (['Faces/a.png', 'c.png'], {'Faces': ['Faces/a.png']}))


class ImportLockTests(Base):
    def test_the_import_reads_the_folders_before_it_takes_the_write_lock(self):
        # Review finding: the folder walk ran inside the write transaction, which blocks writers on a slow volume.
        (self.comfy_dir / 'Faces').mkdir()
        self.g.scan()
        seen = []
        real = self.g.folders

        def folders():
            seen.append(self.g.write_lock.locked())
            return real()

        with patch.object(self.g, 'folders', side_effect=folders):
            self.assertTrue(self.g.import_mediapilot())
        self.assertEqual(seen, [False])


class SearchApiTests(Base):
    def setUp(self):
        super().setUp()
        self.png(f'LoRA-Pilot/Generate/{HEX}.png', age=50, text={'prompt': graph_text('a red robot', 'sdxlbase', 'robotstyle', 'euler', 30, 7.0, 5)}, color=1)
        self.png('cat.png', age=40, text={'prompt': graph_text('a blue cat', 'dreamshaper', 'catlora', 'dpmpp_2m', 10, 5.0, 6)}, color=2)
        self.png('LoRA-Pilot/run1/000_00001_.png', age=30, text={'prompt': graph_text('robot cat hybrid', 'sdxlbase', None, 'ddim', 20, 8.0, 7)}, color=3)
        (self.comfy_dir / 'clip.mp4').write_bytes(b'video')
        os.utime(self.comfy_dir / 'clip.mp4', (time.time() - 20,) * 2)
        self.g.step()
        self.generated, self.cat, self.hybrid = f'{HEX}.png', 'cat.png', '000_00001_.png'

    def test_search_syntax(self):
        cases = {
            'prompt:robot': [self.generated, self.hybrid], 'lora:robotstyle': [self.generated], 'model:dreamshaper': [self.cat],
            'sampler:euler': [self.generated], 'steps>20': [self.generated], 'cfg<=7': [self.cat, self.generated],
            'seed=5': [self.generated], 'robot cat': [self.hybrid], 'robot': [self.generated, self.hybrid],
            '"blue cat"': [self.cat], 'robot "cat': [self.hybrid], 'steps>=20 steps<30': [self.hybrid], 'seed:6': [self.cat],
        }
        for query, expected in cases.items():
            with self.subTest(query=query):
                self.assertEqual(self.names(q=query), sorted(expected))

    def test_tag_search_and_filter(self):
        self.g.tag([self.file_id(self.cat)], ['Moody'], [])
        self.assertEqual(self.names(q='tag:moody'), [self.cat])
        self.assertEqual(self.names(tag='moody'), [self.cat])

    def test_fts_operators_in_user_text_never_give_500(self):
        for query in ['AND', 'OR', 'NOT', 'NEAR', 'robot AND', 'NEAR(robot cat)', '*', 'rob*', '"', "'", '(', ')', 'a:b:c', '-', '^', 'prompt:',
                      'prompt:"', ':', 'robot OR cat', '{prompt}:x', 'steps>', 'seed=99999999999999999999999', '\\']:
            with self.subTest(query=query):
                response = self.client.get('/api/gallery', params={'q': query})
                self.assertEqual(response.status_code, 200, response.text)

    def test_parse_search_quotes_every_word(self):
        self.assertEqual(parse_search('AND NEAR'), ('"AND"* AND "NEAR"*', []))
        self.assertEqual(parse_search('steps>20 seed:5'), (None, [('steps', '>', 20.0), ('seed', '=', 5.0)]))
        self.assertEqual(parse_search(''), (None, []))

    def test_filters(self):
        self.assertEqual(self.names(source='generate,lora_test'), sorted([self.generated, self.hybrid]))
        self.assertEqual(self.names(source='comfy'), ['cat.png', 'clip.mp4'])
        self.assertEqual(self.names(kind='video'), ['clip.mp4'])
        self.assertEqual(self.names(kind='image'), sorted([self.generated, self.cat, self.hybrid]))
        self.assertEqual(self.names(lora='catlora'), [self.cat])
        self.g.like([self.file_id('LoRA-Pilot/run1/000_00001_.png')], True)
        self.assertEqual(self.names(favourites='true'), [self.hybrid])
        collection = self.g.create_collection('Set')['id']
        self.g.collect(collection, [self.file_id('cat.png')], False)
        self.assertEqual(self.names(collection=collection), [self.cat])
        self.assertEqual(self.names(collection=collection, q='cat', kind='image'), [self.cat])

    def test_bad_arguments_give_400(self):
        base = '/api/gallery'
        good = encode_cursor([1, 1])
        for params in [{'sort': 'random'}, {'cursor': 'not-a-cursor'}, {'cursor': base64.urlsafe_b64encode(b'{"a":1}').decode()},
                       {'cursor': base64.urlsafe_b64encode(b'[1, "x"]').decode()}, {'cursor': base64.urlsafe_b64encode(b'[true, 1]').decode()},
                       {'cursor': good, 'sort': 'name'}, {'cursor': encode_cursor(['x', 1]), 'sort': 'newest'},
                       {'source': 'bogus'}, {'source': 'generate,bogus'}]:
            with self.subTest(params=params):
                self.assertEqual(self.client.get(base, params=params).status_code, 400)


class PagingTests(Base):
    def test_every_sort_walks_every_file_once_in_order(self):
        for index in range(250):
            folder = 'LoRA-Pilot/run1' if index % 5 == 0 else f'd{index % 3}'
            name = f'{"Xx"[(index // 3) % 2]}{index // 3:03d}.png'
            self.png(f'{folder}/{name}', age=100 + index // 5, color=index)  # Groups of five share one mtime.
        self.g.step()
        self.assertEqual(len(self.rows()), 250)
        by_id = {row['id']: row for row in self.rows().values()}
        orders = {'newest': lambda row: (-row['mtime_ns'], -row['id']), 'oldest': lambda row: (row['mtime_ns'], row['id']),
                  'name': lambda row: (row['name'].lower(), row['id'])}
        for sort, key in orders.items():
            with self.subTest(sort=sort):
                expected = [row['id'] for row in sorted(by_id.values(), key=key)]
                seen, cursor = [], None
                while True:
                    page = self.client.get('/api/gallery', params={'sort': sort, 'limit': 37, 'cursor': cursor or ''}).json()
                    seen += [item['id'] for item in page['items']]
                    self.assertEqual(page['total'], 250)
                    cursor = page['next_cursor']
                    if not cursor:
                        break
                self.assertEqual(seen, expected)

    def test_a_file_added_between_pages_does_not_repeat_or_skip_files_in_newest_order(self):
        for index in range(100):
            self.png(f'f{index:03d}.png', age=100 + index // 4, color=index)
        self.g.step()
        first = self.client.get('/api/gallery', params={'limit': 37}).json()
        self.png('new.png', age=1, color=200)
        self.assertIsNotNone(self.g.add('comfy', 'new.png'))
        seen, cursor = [item['id'] for item in first['items']], first['next_cursor']
        while cursor:
            page = self.client.get('/api/gallery', params={'limit': 37, 'cursor': cursor}).json()
            seen += [item['id'] for item in page['items']]
            cursor = page['next_cursor']
        self.assertEqual(len(seen), 100)
        self.assertEqual(len(set(seen)), 100)
        self.assertNotIn(self.file_id('new.png'), seen)

    def test_total_is_the_filtered_count_on_every_page(self):
        for index in range(30):
            self.png(f'{"LoRA-Pilot/run1" if index < 12 else "other"}/f{index}.png', age=100 + index, color=index)
        self.g.step()
        first = self.client.get('/api/gallery', params={'source': 'lora_test', 'limit': 5}).json()
        second = self.client.get('/api/gallery', params={'source': 'lora_test', 'limit': 5, 'cursor': first['next_cursor']}).json()
        self.assertEqual((first['total'], second['total']), (12, 12))
        self.assertEqual(self.client.get('/api/gallery', params={'q': 'nomatchatall'}).json()['total'], 0)


class WriteTests(Base):
    def setUp(self):
        super().setUp()
        for index, name in enumerate(['a.png', 'b.png', 'c.png']):
            self.png(name, color=index, text={'parameters': f'prompt {name}'})
        self.g.step()
        self.ids = [self.file_id(name) for name in ('a.png', 'b.png', 'c.png')]

    def post(self, path, **body):
        return self.client.post('/api/gallery' + path, json=body)

    def test_like_and_unlike(self):
        self.assertEqual(self.post('/like', ids=self.ids[:2]).json(), {'updated': 2})
        self.assertEqual(self.names(favourites='true'), ['a.png', 'b.png'])
        self.post('/like', ids=[self.ids[0]], liked=False)
        self.assertEqual(self.names(favourites='true'), ['b.png'])

    def test_tags_are_searchable_until_removed_and_unused_tags_are_deleted(self):
        self.assertEqual(self.post('/tags', ids=self.ids[:2], add=['Sunset']).status_code, 200)
        self.assertEqual(self.names(q='tag:sunset'), ['a.png', 'b.png'])
        self.assertEqual(self.client.get('/api/gallery/counts').json()['tags'], [{'name': 'Sunset', 'count': 2}])
        self.post('/tags', ids=[self.ids[0]], remove=['sunset'])
        self.assertEqual(self.names(q='tag:sunset'), ['b.png'])
        self.post('/tags', ids=[self.ids[1]], remove=['Sunset'])
        self.assertEqual(self.names(q='tag:sunset'), [])
        self.assertEqual(self.client.get('/api/gallery/counts').json()['tags'], [])

    def test_collections_create_rename_delete_and_membership(self):
        created = self.post('/collections', name='Faces')
        self.assertEqual(created.status_code, 200)
        collection = created.json()['id']
        self.assertEqual(self.post('/collections', name='faces').status_code, 409)
        other = self.post('/collections', name='Other').json()['id']
        self.assertEqual(self.client.patch(f'/api/gallery/collections/{collection}', json={'name': 'OTHER'}).status_code, 409)
        self.assertEqual(self.client.patch(f'/api/gallery/collections/{collection}', json={'name': 'FACES'}).status_code, 200)
        self.assertEqual(self.client.patch('/api/gallery/collections/9999', json={'name': 'x'}).status_code, 404)
        self.post(f'/collections/{collection}/files', ids=self.ids[:2])
        self.assertEqual(self.names(collection=collection), ['a.png', 'b.png'])
        self.post(f'/collections/{collection}/files', ids=[self.ids[0]], remove=True)
        self.assertEqual(self.names(collection=collection), ['b.png'])
        self.assertEqual(self.client.delete(f'/api/gallery/collections/{collection}').status_code, 200)
        self.assertEqual(self.client.delete(f'/api/gallery/collections/{collection}').status_code, 404)
        self.assertEqual(self.names(collection=collection), [])
        self.assertEqual(self.post(f'/collections/{collection}/files', ids=self.ids).status_code, 404)
        self.assertEqual(self.post(f'/collections/{other}/files', ids=[self.ids[0], 99999]).status_code, 404)

    def test_ids_that_are_gone_give_404_and_change_nothing(self):
        for path, body in [('/like', dict(ids=[self.ids[0], 99999])), ('/tags', dict(ids=[99999], add=['x']))]:
            self.assertEqual(self.post(path, **body).status_code, 404, path)
        self.assertEqual(self.names(favourites='true'), [])
        self.assertEqual(self.client.get('/api/gallery/counts').json()['tags'], [])
        self.assertEqual(self.client.get('/api/gallery/files/99999').status_code, 404)

    def test_labels_with_control_characters_or_no_text_give_400(self):
        for name in ['bad\nname', 'tab\there', '\x00', '   ', 'x' * 101]:
            with self.subTest(name=name):
                self.assertIn(self.post('/collections', name=name).status_code, (400, 422))
                self.assertIn(self.post('/tags', ids=self.ids[:1], add=[name]).status_code, (400, 422))
        self.assertEqual(self.client.get('/api/gallery/counts').json()['collections'], [])


class DeleteTests(Base):
    def setUp(self):
        super().setUp()
        self.png('a.png', text={'parameters': 'x'})
        self.png('b.png', color=9)
        self.g.step()
        self.a = self.file_id('a.png')

    def test_delete_removes_file_row_and_thumbnail(self):
        self.assertEqual(self.client.get(f'/api/gallery/files/{self.a}/thumb').status_code, 200)
        self.assertEqual(len(list(self.g.thumbs.glob(f'{self.a}-*.webp'))), 1)
        answer = self.client.post('/api/gallery/delete', json={'ids': [self.a]}).json()
        self.assertEqual(answer, {'deleted': [self.a], 'failed': []})
        self.assertFalse((self.comfy_dir / 'a.png').exists())
        self.assertEqual(list(self.g.thumbs.glob(f'{self.a}-*.webp')), [])
        self.assertEqual([path for _, path in self.rows()], ['b.png'])

    def test_a_crash_between_unlink_and_row_delete_is_repaired_by_the_next_scan(self):
        with patch.object(self.g, 'writing', side_effect=RuntimeError('crash')):
            with self.assertRaises(RuntimeError):
                self.g.delete([self.a])
        self.assertFalse((self.comfy_dir / 'a.png').exists())
        self.assertIn(('comfy', 'a.png'), self.rows())
        self.g.scan()
        self.assertEqual([path for _, path in self.rows()], ['b.png'])

    def test_a_failed_unlink_keeps_the_row_and_the_next_scan_keeps_it(self):
        with patch.object(Path, 'unlink', side_effect=OSError('denied')):
            answer = self.g.delete([self.a])
        self.assertEqual(answer['deleted'], [])
        self.assertEqual([item['id'] for item in answer['failed']], [self.a])
        self.assertTrue((self.comfy_dir / 'a.png').exists())
        self.g.scan()
        self.assertIn(('comfy', 'a.png'), self.rows())


    def test_deleting_a_file_that_became_a_link_removes_only_the_link(self):
        # Review finding: delete followed the link and removed another indexed file.
        b = self.comfy_dir / 'b.png'
        before = b.read_bytes()
        (self.comfy_dir / 'a.png').unlink()
        (self.comfy_dir / 'a.png').symlink_to(b)
        answer = self.client.post('/api/gallery/delete', json={'ids': [self.a]}).json()
        self.assertEqual(answer, {'deleted': [self.a], 'failed': []})
        self.assertFalse(os.path.lexists(self.comfy_dir / 'a.png'))
        self.assertEqual(b.read_bytes(), before)

    def test_a_dropped_or_changed_file_leaves_no_thumbnail(self):
        self.assertEqual(self.client.get(f'/api/gallery/files/{self.a}/thumb').status_code, 200)
        self.png('a.png', text={'parameters': 'y'}, size=(6, 6), age=30)
        self.g.scan()
        self.assertEqual(self.client.get(f'/api/gallery/files/{self.a}/thumb?v=2').status_code, 200)
        self.assertEqual(len(list(self.g.thumbs.glob(f'{self.a}-*.webp'))), 1)
        (self.comfy_dir / 'a.png').unlink()
        self.g.scan()
        self.assertEqual(list(self.g.thumbs.glob(f'{self.a}-*.webp')), [])


class DownloadAndThumbTests(Base):
    def test_two_files_with_one_name_get_distinct_names_in_the_zip(self):
        self.png('d1/same.png', color=1)
        self.png('d2/same.png', color=2)
        self.g.step()
        ids = [row['id'] for row in self.rows().values()]
        response = self.client.post('/api/gallery/download', json={'ids': ids})
        self.assertEqual(response.status_code, 200)
        archive = zipfile.ZipFile(io.BytesIO(response.content))
        self.assertEqual(sorted(archive.namelist()), ['same-2.png', 'same.png'])
        self.assertNotEqual(archive.read('same.png'), archive.read('same-2.png'))

    def test_more_than_500_ids_give_400_and_no_files_on_disk_give_404(self):
        self.assertEqual(self.client.post('/api/gallery/download', json={'ids': list(range(1, 502))}).status_code, 400)
        self.assertEqual(self.client.post('/api/gallery/download', json={'ids': [1, 2]}).status_code, 404)
        self.png('a.png')
        self.g.step()
        file_id = self.file_id('a.png')
        (self.comfy_dir / 'a.png').unlink()
        self.assertEqual(self.client.post('/api/gallery/download', json={'ids': [file_id]}).status_code, 404)

    def test_a_thumbnail_is_made_once_as_webp_and_cached_by_mtime(self):
        path = self.png('a.png', size=(900, 700))
        self.g.step()
        file_id = self.file_id('a.png')
        first = self.client.get(f'/api/gallery/files/{file_id}/thumb')
        self.assertEqual((first.status_code, first.headers['content-type']), (200, 'image/webp'))
        self.assertEqual(Image.open(io.BytesIO(first.content)).format, 'WEBP')
        with patch('PIL.Image.open', side_effect=AssertionError('thumbnail made twice')):
            self.assertEqual(self.client.get(f'/api/gallery/files/{file_id}/thumb').content, first.content)
        path.write_bytes(png_bytes(size=(900, 700), color=77))
        os.utime(path, (time.time() - 30,) * 2)
        self.g.scan()
        self.assertEqual(self.client.get(f'/api/gallery/files/{file_id}/thumb').status_code, 200)
        self.assertEqual(len(list(self.g.thumbs.glob(f'{file_id}-*.webp'))), 1)  # The old version's thumbnail is removed.

    def test_unreadable_images_and_videos_return_a_decode_error(self):
        self.png('broken.png', data=png_bytes(size=(100, 100))[:20], age=300)
        (self.comfy_dir / 'v.mp4').write_bytes(b'video')
        os.utime(self.comfy_dir / 'v.mp4', (time.time() - 60,) * 2)
        self.g.step()
        self.assertEqual(self.rows("path = 'broken.png'")[('comfy', 'broken.png')]['readable'], 0)
        self.assertEqual(self.client.get(f'/api/gallery/files/{self.file_id("broken.png")}/thumb').status_code, 422)
        self.assertEqual(self.client.get(f'/api/gallery/files/{self.file_id("v.mp4")}/thumb').status_code, 422)


class SaveToGalleryTests(Base):
    def setUp(self):
        super().setUp()
        self.generator = Generator(self.root, self.root / 'models', lambda family: [])
        app = FastAPI()
        app.include_router(create_generate_router(self.generator, self.g))
        self.save_client = TestClient(app)

    def job(self, image_bytes, job_id=HEX):
        directory = self.generator.directory(job_id)
        directory.mkdir(parents=True)
        (directory / 'image.png').write_bytes(image_bytes)
        self.generator.save(dict(id=job_id, status='succeeded', created_at='2026-12-07T10:00:00+00:00', prompt_id='p',
                                 image='image.png', label='x', request={}, workflow={}, warnings=[], error=None))
        return job_id

    def saved(self, job_id):
        response = self.save_client.post(f'/api/generate/jobs/{job_id}/gallery')
        self.assertEqual(response.status_code, 200, response.text)
        return self.client.get('/api/gallery', params={'source': 'generate'}).json()['items']

    def test_a_real_png_is_listed_at_once_with_the_job_id_as_origin(self):
        [item] = self.saved(self.job(png_bytes({'parameters': 'saved prompt'})))
        self.assertEqual((item['origin_id'], item['source'], item['prompt']), (HEX, 'generate', 'saved prompt'))

    def test_an_image_that_cannot_be_read_yet_is_added_by_the_next_scan(self):
        self.assertEqual(self.saved(self.job(b'\x89PNG fixture')), [])
        target = self.comfy_dir / f'LoRA-Pilot/Generate/{HEX}.png'
        os.utime(target, (time.time() - 300,) * 2)
        self.g.scan()
        [item] = self.client.get('/api/gallery', params={'source': 'generate'}).json()['items']
        self.assertEqual((item['origin_id'], item['readable']), (HEX, False))

    def test_a_failing_index_does_not_fail_the_save_and_the_next_scan_adds_the_file(self):
        job_id = self.job(png_bytes())
        with patch.object(self.g, 'writing', side_effect=sqlite3.OperationalError('locked')):
            self.assertEqual(self.saved(job_id), [])
        os.utime(self.comfy_dir / f'LoRA-Pilot/Generate/{HEX}.png', (time.time() - 30,) * 2)
        self.g.scan()
        [item] = self.client.get('/api/gallery', params={'source': 'generate'}).json()['items']
        self.assertEqual(item['origin_id'], HEX)


class FakeUpscaleComfy:
    """ComfyUI as the Gallery's upscale sees it: upload, prompt, queue, history."""

    def __init__(self, output):
        self.output = output
        self.calls, self.prompts, self.history = [], {}, {}
        self.queue = {'queue_running': [], 'queue_pending': []}
        self.down = self.prompt_timeout = False
        self.upload = {'name': 'x.png'}
        self.prompt_answer = None

    def __call__(self, method, path, timeout=30, **kwargs):
        self.calls.append((method, path))
        if self.down:
            raise ConnectionError('ComfyUI is not running')
        if path == 'upload/image':
            return self.upload
        if path == 'prompt':
            if self.prompt_timeout:
                self.prompts[kwargs['json']['prompt_id']] = kwargs['json']
                raise TimeoutError('ComfyUI did not answer')
            body = kwargs['json']
            self.prompts[body['prompt_id']] = body
            return {'prompt_id': body['prompt_id'], 'node_errors': {}} if self.prompt_answer is None else self.prompt_answer
        if path == 'queue':
            return self.queue
        if path.startswith('history/'):
            pid = path.split('/', 1)[1]
            return {pid: self.history[pid]} if pid in self.history else {}
        raise AssertionError(path)

    def finish(self, pid, name='src_00001_.png'):
        target = self.output / 'LoRA-Pilot/Upscaled' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(png_bytes(size=(8, 8)))
        self.history[pid] = {'status': {'status_str': 'success', 'completed': True}, 'outputs': {
            '3': {'images': [{'filename': name, 'subfolder': 'LoRA-Pilot/Upscaled', 'type': 'output'}]}}}


class UpscaleTests(Base):
    def setUp(self):
        super().setUp()
        self.png('src.png', text={'parameters': 'SECRET prompt text'})
        self.png('clip.mp4', data=b'video')
        self.g.step()
        self.src = self.file_id('src.png')
        self.fake = FakeUpscaleComfy(self.comfy_dir)
        self.g.comfy = self.fake

    def start(self):
        [job] = self.g.upscale([self.src])['jobs']
        return job

    def status(self, job):
        return [row for row in self.g.upscales() if row['id'] == job['id']][0]

    def test_success_indexes_the_output_as_upscaled(self):
        job = self.start()
        self.assertEqual(job['status'], 'queued')
        sent = self.fake.prompts[job['prompt_id']]['prompt']
        self.assertEqual(sent['1']['inputs']['image'], 'x.png')
        self.assertEqual(sent['3']['inputs']['filename_prefix'], 'LoRA-Pilot/Upscaled/src')
        self.fake.finish(job['prompt_id'])
        self.assertTrue(self.g.poll_upscales())
        row = self.status(job)
        self.assertEqual(row['status'], 'succeeded')
        output = self.g.get(row['output_id'])
        self.assertEqual((output['source'], output['path']), ('upscaled', 'LoRA-Pilot/Upscaled/src_00001_.png'))
        self.assertFalse(self.g.poll_upscales())

    def test_a_lost_prompt_answer_stays_unconfirmed_then_fails_when_comfy_never_saw_it(self):
        self.fake.prompt_timeout = True
        job = self.start()
        self.fake.prompts.clear()
        self.assertEqual((job['status'], job['unconfirmed']), ('submitting', 1))
        self.g.poll_upscales()
        self.assertEqual(self.status(job)['status'], 'submitting')  # Inside SUBMIT_GRACE.
        with patch.object(gallery_upscale, 'SUBMIT_GRACE', 0):
            self.g.poll_upscales()
        self.assertEqual(self.status(job)['status'], 'failed')

    def test_a_lost_prompt_answer_is_resolved_when_comfy_has_the_job(self):
        self.fake.prompt_timeout = True
        job = self.start()
        self.fake.queue = {'queue_running': [], 'queue_pending': [[1, job['prompt_id'], {}, {}, []]]}
        self.g.poll_upscales()
        self.assertEqual(self.status(job)['status'], 'queued')

    def test_a_prompt_answer_without_prompt_id_fails_at_once(self):
        self.fake.prompt_answer = {}
        self.assertEqual(self.start()['status'], 'failed')

    def test_comfy_down_fails_at_once(self):
        self.fake.down = True
        job = self.start()
        self.assertEqual(job['status'], 'failed')
        self.assertIn('not running', job['error'])

    def test_history_without_outputs_or_with_an_error_fails(self):
        for entry, expected in [({'status': {'status_str': 'success', 'completed': True}, 'outputs': {}}, 'finished without an image'),
                                ({'status': {'status_str': 'error', 'completed': False}, 'outputs': {}}, 'could not upscale')]:
            with self.subTest(expected=expected):
                job = self.start()
                self.fake.history[job['prompt_id']] = entry
                self.g.poll_upscales()
                row = self.status(job)
                self.assertEqual(row['status'], 'failed')
                self.assertIn(expected, row['error'])

    def test_a_malformed_queue_answer_keeps_the_job_state(self):
        job = self.start()
        for shape in malformed_queues():
            self.fake.queue = shape
            self.assertTrue(self.g.poll_upscales())
            self.assertEqual(self.status(job)['status'], 'queued', shape)

    def test_a_queued_job_that_comfy_forgot_is_interrupted(self):
        job = self.start()
        self.g.poll_upscales()
        self.assertEqual(self.status(job)['status'], 'interrupted')

    def test_videos_and_too_many_ids_are_refused(self):
        clip = self.file_id('clip.mp4')
        self.assertEqual(self.client.post('/api/gallery/upscale', json={'ids': [clip]}).status_code, 400)
        self.assertEqual(self.client.post('/api/gallery/upscale', json={'ids': list(range(1, 52))}).status_code, 400)
        self.assertEqual(self.fake.calls, [])
        mixed = self.client.post('/api/gallery/upscale', json={'ids': [clip, self.src]}).json()
        self.assertEqual(len(mixed['jobs']), 1)

    def test_a_bad_custom_workflow_gives_400(self):
        self.g.workflow_file.parent.mkdir(parents=True, exist_ok=True)
        for content in ['not json', '[]', '{"1": {"class_type": "SaveImage", "inputs": {}}}', '{"1": 5}']:
            with self.subTest(content=content):
                self.g.workflow_file.write_text(content)
                self.assertEqual(self.client.post('/api/gallery/upscale', json={'ids': [self.src]}).status_code, 400)
        self.assertEqual(self.fake.calls, [])

    def test_the_activity_feed_lists_upscales_without_any_prompt_text(self):
        job = self.start()
        [item] = self.g.activity()
        self.assertEqual((item['kind'], item['state'], item['label']), ('upscale', 'queued', 'Upscale · src.png'))
        self.assertNotIn('SECRET', json.dumps(item) + json.dumps(self.fake.prompts[job['prompt_id']]))
        queue = Mock()
        queue.root.exists.return_value = False
        downloads = Mock()
        downloads.list_jobs.return_value = {'jobs': []}
        app = FastAPI()
        app.include_router(activity.create_router(queue, downloads, lambda: [], upscale=self.g.activity))
        feed = TestClient(app).get('/api/activity').json()
        self.assertEqual([entry['kind'] for entry in feed['items']], ['upscale'])
        self.assertEqual(feed['unavailable'], [])


    def test_a_malformed_upload_answer_fails_the_job_cleanly(self):
        # Review finding: a wrong-typed subfolder or a control character in the name gave a 500.
        for answer in ({'name': 'x.png', 'subfolder': 123}, {'name': 123}, {'name': ''}, [], None):
            with self.subTest(answer=answer):
                self.fake.upload = answer
                job = self.start()
                self.assertEqual(job['status'], 'failed')
                self.assertEqual(self.status(job)['error'], 'ComfyUI did not confirm the image upload')
        self.fake.upload = {'name': 'line\nbreak "quoted".png', 'subfolder': 'sub'}
        job = self.start()
        self.assertEqual(job['status'], 'queued')
        self.assertEqual(self.fake.prompts[job['prompt_id']]['prompt']['1']['inputs']['image'], 'sub/line\nbreak "quoted".png')


class ComfyAccessTests(Base):
    def call(self, headers, handler):
        real = httpx.Client
        seen = []

        def respond(request):
            seen.append(request)
            return handler(request)

        def client(**kwargs):
            return real(transport=httpx.MockTransport(respond), **kwargs)

        with patch.object(gallery_upscale, 'internal_headers', return_value=headers), patch.object(httpx, 'Client', side_effect=client):
            return self.g.comfy('GET', 'queue'), seen

    def test_the_internal_header_is_sent_only_when_comfy_protection_is_on(self):
        answer, seen = self.call({'X-LoRA-Pilot-Comfy-Internal': 'tok'}, lambda request: httpx.Response(200, json={'ok': 1}))
        self.assertEqual((answer, seen[0].headers['X-LoRA-Pilot-Comfy-Internal']), ({'ok': 1}, 'tok'))
        _, seen = self.call({}, lambda request: httpx.Response(200, json={}))
        self.assertNotIn('X-LoRA-Pilot-Comfy-Internal', seen[0].headers)

    def test_protection_on_without_a_controlpilot_password_is_a_clear_400(self):
        # Review finding: internal_headers() raises ValueError, which gave a 500.
        with patch.object(gallery_upscale, 'internal_headers', side_effect=ValueError('no password')):
            with self.assertRaises(HTTPException) as caught:
                self.g.comfy('GET', 'queue')
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn('Settings', caught.exception.detail)

    def test_transport_and_answer_errors_are_mapped(self):
        def raises(error):
            def handler(request):
                raise error
            return handler

        cases = [(raises(httpx.ConnectError('refused')), ConnectionError), (raises(httpx.ReadTimeout('slow')), TimeoutError),
                 (lambda request: httpx.Response(200, content=b'not json'), TimeoutError),
                 (lambda request: httpx.Response(404, text='nope'), HTTPException),
                 (lambda request: httpx.Response(500, text='boom'), HTTPException)]
        for handler, expected in cases:
            with self.subTest(expected=expected.__name__):
                with self.assertRaises(expected):
                    self.call({}, handler)


class ScaleTests(Base):
    def test_search_stays_fast_at_50000_rows(self):
        # The 50,000 rows are inserted straight into the index: no files exist for them. They exercise search speed only.
        words = ['robot', 'cat', 'portrait', 'sunset', 'castle', 'forest', 'dragon', 'city', 'ocean', 'garden', 'night', 'storm']
        started = time.perf_counter()
        for batch in range(50):
            with self.g.writing() as db:
                for index in range(batch * 1000, batch * 1000 + 1000):
                    prompt = ' '.join(words[(index * step) % len(words)] + str(index % 97) for step in (1, 5, 7)) + f' masterpiece {words[index % 12]}'
                    lora = [dict(name=f'xstyle{index % 40}', strength=0.8)] if index % 3 == 0 else []
                    self.g.store(db, dict(
                        root='comfy', path=f'f{index % 200}/img{index}.png', name=f'img{index}.png', folder=f'f{index % 200}',
                        kind='image', source='comfy', origin_id=None, mtime_ns=1_700_000_000_000_000_000 + index * 10**9,
                        size=1000, readable=1, width=512, height=512, model='base', prompt=prompt, negative='blurry',
                        seed=index, steps=10 + index % 40, cfg=7.0, sampler='euler', scheduler='normal', graph=1,
                        loras_text=' '.join(item['name'] for item in lora), loras=lora, indexed_at=time.time()))
        insert_seconds = time.perf_counter() - started
        self.assertEqual(self.query('SELECT count(*) FROM files'), [(50000,)])
        [(deep_mtime, deep_id)] = self.query('SELECT mtime_ns, id FROM files ORDER BY mtime_ns DESC, id DESC LIMIT 1 OFFSET 40000')
        timings = {}
        for label, call in {
                'search robot': lambda: self.g.list('robot0', limit=60),
                'search lora:x steps>20': lambda: self.g.list('lora:x steps>20', limit=60),
                'deep cursor page': lambda: self.g.list(cursor=encode_cursor([deep_mtime, deep_id]), limit=60)}.items():
            call()  # Warm the page cache like a browser that already has the page open.
            started = time.perf_counter()
            result = call()
            timings[label] = time.perf_counter() - started
            self.assertTrue(result['items'], label)
            self.assertLess(timings[label], 0.3, label)
        print(f'\nGALLERY SCALE: insert 50000 rows {insert_seconds:.1f}s; ' +
              '; '.join(f'{label} {seconds * 1000:.0f} ms' for label, seconds in timings.items()))

    def test_a_first_scan_of_5000_real_files_is_measured(self):
        scan_root = self.comfy_dir / 'scan'
        scan_root.mkdir()
        data = png_bytes({'parameters': 'a tiny file'})
        stamp = time.time() - 60
        for index in range(5000):
            folder = scan_root / f'd{index % 50}'
            folder.mkdir(exist_ok=True)
            path = folder / f'f{index}.png'
            path.write_bytes(data)
            os.utime(path, (stamp, stamp))
        started = time.perf_counter()
        self.g.scan()
        seconds = time.perf_counter() - started
        self.assertEqual(self.query("SELECT count(*) FROM files WHERE path LIKE 'scan/%'"), [(5000,)])
        print(f'GALLERY SCALE: first scan of 5000 real PNG files {seconds:.1f}s (state: {self.g.state["last_scan_seconds"]}s)')
        self.assertLess(seconds, 30)


if __name__ == '__main__':
    unittest.main()


class BrowserCacheTests(Base):
    """A second visit to the Gallery must not download the thumbnails again (vavo, pin 32).

    The /api middleware sets no-store on every answer. The thumb and file routes carry ?v=<mtime>, so they keep their own cache header.
    """
    def setUp(self):
        super().setUp()
        from apps.Portal import app as portal
        self.portal = portal
        for name, value in (('_controlpilot_auth_enabled', lambda *a: False), ('WORKSPACE_ROOT', self.root)):
            patcher = patch.object(portal, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        os.environ['MEDIAPILOT_ACCESS_PASSWORD'] = ''
        app = FastAPI()
        app.middleware('http')(portal.add_no_cache_headers)
        app.include_router(create_router(self.g))
        self.client = TestClient(app)
        self.png('a.png')
        self.g.step()
        self.item = self.client.get('/api/gallery').json()['items'][0]

    def test_thumb_and_file_keep_a_browser_cache_behind_the_api_middleware(self):
        for url in (self.item['thumb_url'], self.item['file_url']):
            self.assertRegex(url, r'\?v=\d+-\d+$')  # mtime and size: a same-time replacement gets a new URL too.
            response = self.client.get(url)
            self.assertEqual(response.status_code, 200, url)
            self.assertEqual(response.headers['cache-control'], 'private, max-age=86400', url)
            self.assertNotIn('pragma', response.headers)

    def test_a_changed_file_gets_a_new_url(self):
        path = self.comfy_dir / 'a.png'
        self.png('a.png', color=3, age=5)
        self.g.step()
        item = self.client.get('/api/gallery').json()['items'][0]
        self.assertNotEqual(item['thumb_url'], self.item['thumb_url'])
        self.assertNotEqual(item['file_url'], self.item['file_url'])
        self.assertTrue(path.is_file())

    def test_other_api_answers_and_errors_stay_uncached(self):
        self.assertIn('no-store', self.client.get('/api/gallery').headers['cache-control'])
        self.assertIn('no-store', self.client.get('/api/gallery/files/999/thumb').headers['cache-control'])
        self.assertIn('no-store', self.client.get('/api/gallery/files/999/file').headers['cache-control'])

    def assert_uncached(self, url):
        self.assertIn('no-store', self.client.get(url).headers['cache-control'], url)

    def test_with_a_password_nothing_stays_in_the_browser_cache(self):
        # A cached copy would still show after a logout or a password change.
        with patch.object(self.portal, '_controlpilot_auth_enabled', lambda *a: True):
            self.assert_uncached(self.item['thumb_url'])
            self.assert_uncached(self.item['file_url'])
        os.environ['MEDIAPILOT_ACCESS_PASSWORD'] = 'gallery-secret'
        self.assert_uncached(self.item['thumb_url'])
        self.assert_uncached(self.item['file_url'])

    def test_an_unreadable_gallery_password_file_counts_as_a_password(self):
        os.environ.pop('MEDIAPILOT_ACCESS_PASSWORD', None)
        with patch('apps.Portal.services.gallery_access.read_password', lambda workspace: None):
            self.assert_uncached(self.item['thumb_url'])

    def test_a_url_without_a_version_is_not_cached(self):
        self.assert_uncached(self.item['thumb_url'].split('?')[0])
        self.assert_uncached(self.item['file_url'].split('?')[0])
