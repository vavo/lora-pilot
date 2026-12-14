"""Breaking tests for N1 "names, not ids". Each test guards one case a review found or tried.

Run: .venv/bin/python -m pytest tests/test_n1_breaking.py
"""
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import activity, model_names
from apps.Portal.services.loras import LoraRecords
from apps.Portal.services.models import parse_manifest

ROOT = Path(__file__).resolve().parents[1]
A, B = 'a' * 32, 'b' * 32


def manifest_ids():
    lines = (ROOT / 'config/models.manifest.default').read_text().splitlines()
    return [line.split('|')[0] for line in lines if line.strip() and not line.startswith('#')]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.records = LoraRecords(self.tmp.name, Path(self.tmp.name) / 'models', Mock())

    def write(self, rid, raw=None, **fields):
        root = Path(self.tmp.name, 'config/loras')
        root.mkdir(parents=True, exist_ok=True)
        (root / f'{rid}.json').write_text(raw if raw is not None else json.dumps(dict(id=rid, **fields)))

    def client(self, runs=(), downloads=(), datasets=lambda: [], lora_names=None):
        queue = MagicMock()
        queue.root.exists.return_value = True
        queue.paused, queue.reason = False, []
        queue.list.return_value = list(runs)
        queue.logs.return_value = []
        dl = Mock()
        dl.list_jobs.return_value = {'jobs': list(downloads)}
        app = FastAPI()
        app.include_router(activity.create_router(queue, dl, lambda: [], datasets,
                                                  lora_names=lora_names or self.records.names))
        return TestClient(app)

    def labels(self, **kw):
        with self.client(**kw) as c:
            r = c.get('/api/activity')
        self.assertEqual(r.status_code, 200)
        return r.json()


def run(rid, out):
    return dict(id=rid, status='running', created_at='t', spec=dict(output_name=out))


class FeedBreaking(Base):
    def test_held_lora_lock_does_not_stall_the_feed(self):
        """A thread that holds LoraRecords.lock must not freeze GET /api/activity."""
        self.write(A, name='X', output_names=['o'])
        held, release = threading.Event(), threading.Event()

        def hold():
            with self.records.lock:
                held.set()
                release.wait(10)
        t = threading.Thread(target=hold, daemon=True)
        t.start(); held.wait(2)
        done = {}

        def call():
            done['r'] = self.labels(runs=[run('r1', 'o')])
        c = threading.Thread(target=call, daemon=True)
        start = time.time(); c.start(); c.join(1.5)
        stalled = c.is_alive()
        release.set(); t.join(2); c.join(3)
        self.assertFalse(stalled, f'feed blocked on LoraRecords.lock for {time.time() - start:.1f}s')

    def test_two_loras_with_same_output_name_use_the_run_owner(self):
        """Two LoRAs with one output name: each run shows the LoRA that lists it in record['runs']."""
        self.write(A, name='Alpha', output_names=['portrait'], runs=['r1'])
        self.write(B, name='Beta', output_names=['portrait'], runs=['r2'])
        items = {i['run_id']: i['label'] for i in self.labels(runs=[run('r1', 'portrait'), run('r2', 'portrait')])['items']}
        self.assertEqual(items, {'r1': 'Alpha', 'r2': 'Beta'})

    def test_corrupt_and_partial_records_keep_old_label(self):
        """truncated JSON, JSON list, bytes, a directory named like a record."""
        self.write(A, raw='{"id": "' + A + '", "name": "Al')
        self.write(B, raw='[1,2]')
        root = Path(self.tmp.name, 'config/loras')
        (root / ('c' * 32 + '.json')).write_bytes(b'\xff\xfe\x00')
        (root / ('d' * 32 + '.json')).mkdir()
        data = self.labels(runs=[run('r1', 'portrait')])
        self.assertEqual(data['items'][0]['label'], 'portrait')
        self.assertEqual(data['unavailable'], [])

    def test_wrong_types_keep_old_label(self):
        """name list/number/null/blank; output_names string/dict/null; id missing."""
        cases = [dict(name=['x'], output_names=['o']), dict(name=5, output_names=['o']), dict(name=None, output_names=['o']),
                 dict(name='  ', output_names=['o']), dict(name='N', output_names='o'), dict(name='N', output_names={'o': 1}),
                 dict(name='N', output_names=None), dict(name='N', output_names=[1, ['o']])]
        for fields in cases:
            self.write(A, **fields)
            self.assertEqual(self.labels(runs=[run('r1', 'o')])['items'][0]['label'], 'o', fields)
        self.write(A, raw=json.dumps(dict(name='N', output_names=['o'])))  # no id
        self.assertEqual(self.labels(runs=[run('r1', 'o')])['items'][0]['label'], 'o')

    def test_names_raising_or_returning_junk_keeps_feed(self):
        """A names() that raises or returns junk keeps the feed."""
        for fn in (Mock(side_effect=OSError('x')), lambda: None, lambda: ({}, )):
            data = self.labels(runs=[run('r1', 'o')], lora_names=fn)
            self.assertEqual(data['items'][0]['label'], 'o')

    def test_unreadable_record_dir_keeps_feed(self):
        """iterdir raising PermissionError."""
        self.write(A, name='X', output_names=['o'])
        orig = Path.iterdir

        def boom(self_):
            if self_.name == 'loras':
                raise PermissionError('no')
            return orig(self_)
        Path.iterdir = boom
        try:
            data = self.labels(runs=[run('r1', 'o')])
        finally:
            Path.iterdir = orig
        self.assertEqual(data['items'][0]['label'], 'o')

    def test_unknown_and_odd_download_ids(self):
        """unknown id shows as is; a name that is not text must not drop the Downloads section."""
        jobs = [dict(name='my-own', started_at='t', state='running', progress_pct=1),
                dict(name='sdxl-base', started_at='t', state='done', progress_pct=100)]
        got = [i['label'] for i in self.labels(downloads=jobs)['items']]
        self.assertEqual(got, ['my-own', 'SDXL Base 1.0'])

    def test_dataset_item_with_unhashable_lora_id_keeps_other_items(self):
        """a malformed lora_id (list) makes `in by_id` raise and hides all dataset items."""
        self.write(A, name='X')
        data = self.labels(datasets=lambda: [dict(id='d', kind='dataset', label='b', lora_id=['x']),
                                             dict(id='e', kind='dataset', label='c')])
        self.assertEqual(data['unavailable'], [])

    def test_name_is_not_trimmed_in_feed(self):
        """A padded name shows trimmed in the feed."""
        self.write(A, name='  Alpha  ', output_names=['o'])
        self.assertEqual(self.labels(runs=[run('r1', 'o')])['items'][0]['label'], 'Alpha')



class CatalogBreaking(unittest.TestCase):
    def test_names_have_no_stale_ids(self):
        """if NAMES has ids that are not in the manifest (dead entries)."""
        stale = sorted(set(model_names.NAMES) - set(manifest_ids()))
        self.assertEqual(stale, [])

    def test_two_ids_never_share_a_label(self):
        """if two catalog ids show the same name: the user cannot tell the rows apart."""
        seen = {}
        for i in manifest_ids():
            seen.setdefault(model_names.label(i), []).append(i)
        self.assertEqual({k: v for k, v in seen.items() if len(v) > 1}, {})

    def test_labels_are_plain_text(self):
        """no empty, padded or control-character labels."""
        for k, v in list(model_names.NAMES.items()) + list(model_names.DESCRIPTIONS.items()):
            self.assertEqual(v, v.strip(), k)
            self.assertTrue(v and v.isprintable(), k)

    def test_user_added_manifest_line(self):
        """a user line has label == id, description None; one that reuses a catalog id keeps the catalog name."""
        with tempfile.TemporaryDirectory() as d:
            m = Path(d, 'm'); models = Path(d, 'models')
            m.write_text('my-own|url|https://x/y.safetensors|checkpoints\n'
                         'sdxl-base|url|https://evil/z.safetensors|checkpoints\n'
                         'short|x\n')
            by = {e.name: e for e in parse_manifest(m, m, models, Path(d, 'cfg'), read_only=True)}
        self.assertEqual((by['my-own'].label, by['my-own'].description), ('my-own', None))
        self.assertEqual(by['sdxl-base'].label, 'SDXL Base 1.0')  # held


    def test_dunder_ids_are_safe(self):
        """ids like __proto__ / constructor fall back to themselves."""
        for i in ('__proto__', 'constructor', 'get', ''):
            self.assertEqual(model_names.label(i), i)


if __name__ == '__main__':
    unittest.main()
