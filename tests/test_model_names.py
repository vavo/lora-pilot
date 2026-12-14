import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import activity, model_names
from apps.Portal.services.loras import LoraRecords

ROOT = Path(__file__).resolve().parents[1]
LORA = 'a' * 32


def manifest_ids():
    lines = (ROOT / 'config/models.manifest.default').read_text().splitlines()
    return [line.split('|')[0] for line in lines if line.strip() and not line.startswith('#')]


class NameTableTests(unittest.TestCase):
    def test_every_manifest_id_has_a_name(self):
        ids = manifest_ids()
        self.assertGreater(len(ids), 100)
        self.assertEqual([i for i in ids if i not in model_names.NAMES], [])
        self.assertTrue(set(model_names.DESCRIPTIONS) <= set(ids))

    def test_unknown_id_shows_as_it_is(self):
        self.assertEqual(model_names.label('my-own-model'), 'my-own-model')
        self.assertEqual(model_names.label('realvisxl-v5'), 'RealVisXL v5')


class FeedNameTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.records = LoraRecords(self.tmp.name, Path(self.tmp.name) / 'models', Mock())

    def write(self, **fields):
        root = Path(self.tmp.name, 'config/loras')
        root.mkdir(parents=True, exist_ok=True)
        (root / f'{LORA}.json').write_text(fields.pop('raw', None) or json.dumps(dict(id=LORA, output_names=['stage_trained'], **fields)))

    def feed(self):
        queue = MagicMock()
        queue.root.exists.return_value = True
        queue.paused, queue.reason = False, []
        queue.list.return_value = [dict(id='r1', status='running', created_at='t', spec=dict(output_name='stage_trained'))]
        queue.logs.return_value = []
        downloads = Mock()
        downloads.list_jobs.return_value = {'jobs': [dict(name='dataset-local-captioner', started_at='t', state='running', progress_pct=5)]}
        datasets = lambda: [dict(id='dataset:x', kind='dataset', label='build_pausing', lora_id=LORA, state='running')]
        app = FastAPI()
        app.include_router(activity.create_router(queue, downloads, lambda: [], datasets, lora_names=lambda: self.records.names()))
        with TestClient(app) as client:
            response = client.get('/api/activity')
        self.assertEqual(response.status_code, 200)
        return {item['kind']: item['label'] for item in response.json()['items']}

    def test_training_download_and_linked_dataset_show_names(self):
        self.write(name='Stage portrait')
        self.assertEqual(self.feed(), {'training': 'Stage portrait', 'download': 'Qwen3-VL captioner', 'dataset': 'Stage portrait'})

    def test_missing_record_keeps_the_old_labels(self):
        self.assertEqual(self.feed(), {'training': 'stage_trained', 'download': 'Qwen3-VL captioner', 'dataset': 'build_pausing'})

    def test_corrupt_record_keeps_the_old_labels(self):
        self.write(raw='{not json')
        self.assertEqual(self.feed()['training'], 'stage_trained')

    def test_name_of_the_wrong_type_keeps_the_old_labels(self):
        for bad in (7, None, ['x'], '  '):
            self.write(name=bad)
            labels = self.feed()
            self.assertEqual((labels['training'], labels['dataset']), ('stage_trained', 'build_pausing'), bad)

    def test_failing_name_lookup_keeps_the_feed(self):
        self.records.names = Mock(side_effect=RuntimeError('boom'))
        self.assertEqual(self.feed()['training'], 'stage_trained')


class StyleTests(unittest.TestCase):
    def test_styles_only_name_catalog_bases_with_a_description(self):
        ids = manifest_ids()
        self.assertTrue(set(model_names.STYLES) <= set(ids))
        self.assertTrue(set(model_names.STYLES) <= set(model_names.DESCRIPTIONS))
        self.assertTrue(all(isinstance(v, str) and v for v in model_names.STYLES.values()))
        self.assertEqual(model_names.STYLES['realvisxl-v5'], 'Photo')
        self.assertEqual(model_names.STYLES['pony-xl'], 'Characters')

    def test_helper_descriptions_exist(self):
        self.assertEqual(model_names.DESCRIPTIONS['dataset-local-captioner'], 'Writes captions on your box, so no API key is needed.')
        self.assertIn('qwen-image-edit-2511', model_names.DESCRIPTIONS)
