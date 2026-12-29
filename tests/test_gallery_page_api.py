import json
import os
import re
import struct
import time
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import test_gallery_metadata as meta_helpers
from apps.Portal.services.gallery import COMFY_NODES, create_router
from apps.Portal.services.generate import Generator, generate_graph
from apps.Portal.services.guided_training import FLUX_MODELS
from test_gallery import HEX, Base, graph_text, png_bytes

ROOT = Path(__file__).resolve().parents[1]
BASES = {'sdxl': [dict(id='sdxl-base', label='SDXL base', path='/m/checkpoints/base.safetensors', installed=True)],
         'sd15': [dict(id='v1-5', label='SD 1.5', path='/m/checkpoints/v1-5-pruned-emaonly.safetensors', installed=False)],
         'flux1': []}


def write_lora(models, name):
    path = models / 'loras' / name
    path.parent.mkdir(parents=True, exist_ok=True)
    header = b'{}'
    path.write_bytes(struct.pack('<Q', len(header)) + header)


class PageApiBase(Base):
    def setUp(self):
        super().setUp()
        self.models = self.root / 'models'
        self.generator = Generator(self.root, self.models, lambda family: BASES.get(family, []))
        app = FastAPI()
        app.include_router(create_router(self.g, self.generator))
        self.client = TestClient(app)

    def index(self, name, text=None, **kwargs):
        self.png(name, text=text, **kwargs)
        self.g.step()
        return self.file_id(name)


class NotLikedTests(PageApiBase):
    def test_not_liked_filter_and_count(self):
        self.png('a.png')
        self.png('b.png', color=1)
        self.g.step()
        self.client.post('/api/gallery/like', json={'ids': [self.file_id('a.png')]})
        self.assertEqual(self.names(not_liked='true'), ['b.png'])
        self.assertEqual(self.names(favourites='true'), ['a.png'])
        counts = self.client.get('/api/gallery/counts').json()
        self.assertEqual((counts['favourites'], counts['not_liked']), (1, 1))

    def test_favourites_and_not_liked_together_give_400(self):
        response = self.client.get('/api/gallery', params={'favourites': 'true', 'not_liked': 'true'})
        self.assertEqual(response.status_code, 400)


class WorkflowTests(PageApiBase):
    def route(self, file_id, **params):
        return self.client.get(f'/api/gallery/files/{file_id}/workflow', params=params)

    def test_allowlist_equals_comparison_js(self):
        source = (ROOT / 'apps/ComfyPilot/web/comparison.js').read_text()
        block = re.search(r'allowedNodes = new Set\(\[(.*?)\]\)', source, re.S).group(1)
        self.assertEqual(set(re.findall(r"'([A-Za-z0-9]+)'", block)), set(COMFY_NODES))

    def test_generate_graphs_are_allowed(self):
        flux = {key: '/m/' + relative for key, (_, relative) in FLUX_MODELS.items()}
        configs = {'sdxl': {'pretrained_model_name_or_path': '/m/checkpoints/base.safetensors'},
                   'sd15': {'pretrained_model_name_or_path': '/m/checkpoints/v1-5-pruned-emaonly.safetensors'}, 'flux1': flux}
        for family, config in configs.items():
            with self.subTest(family):
                graph = generate_graph(family, config, meta_helpers.request(family), meta_helpers.registry(), 'a' * 32)
                self.assertTrue(any(node['class_type'] == 'LoraLoader' for node in graph.values()))
                file_id = self.index(f'{family}.png', {'prompt': json.dumps(graph)})
                body = self.route(file_id).json()
                self.assertEqual((body['allowed'], body['reason']), (True, None), body)
                self.assertEqual(body['workflow'], graph)

    def test_upscale_graph_is_not_allowed(self):
        graph = {'1': {'class_type': 'LoadImage', 'inputs': {'image': 'x.png'}},
                 '2': {'class_type': 'ImageScaleBy', 'inputs': {'image': ['1', 0], 'scale_by': 2}},
                 '3': {'class_type': 'SaveImage', 'inputs': {'images': ['2', 0]}}}
        body = self.route(self.index('up.png', {'prompt': json.dumps(graph)})).json()
        self.assertFalse(body['allowed'])
        self.assertIn('ImageScaleBy', body['reason'])
        self.assertIn('LoadImage', body['reason'])

    def test_no_graph_malformed_chunk_and_list_give_404(self):
        for name, text in (('plain.png', None), ('bad.png', {'prompt': '{"1": {'}), ('list.png', {'prompt': '[1, 2]'}),
                           ('a1111.png', {'parameters': 'a cat\nSteps: 20'}),
                           ('huge.png', {'prompt': '{"1": "' + 'x' * (2 * 1024 ** 2 + 10) + '"}'})):
            with self.subTest(name):
                self.assertEqual(self.route(self.index(name, text)).status_code, 404)

    def test_video_gives_404(self):
        (self.comfy_dir / 'v.mp4').write_bytes(b'video')
        os.utime(self.comfy_dir / 'v.mp4', (time.time() - 60,) * 2)
        self.g.step()
        self.assertEqual(self.route(self.file_id('v.mp4')).status_code, 404)

    def test_download_is_an_attachment_even_when_not_allowed(self):
        graph = {'1': {'class_type': 'LoadImage', 'inputs': {}}}
        file_id = self.index('my pic.png', {'prompt': json.dumps(graph)})
        response = self.route(file_id, download=1)
        self.assertEqual(response.status_code, 200)
        self.assertIn('attachment', response.headers['content-disposition'])
        self.assertIn('my_pic.workflow.json', response.headers['content-disposition'])
        self.assertEqual(response.json(), graph)

    def test_a_graph_over_the_size_limit_has_no_open_button_and_gives_404(self):
        nodes = json.loads(graph_text('fox'))
        nodes['3']['inputs']['text'] = 'x' * (2 * 1024 ** 2)  # A valid graph, larger than the limit.
        file_id = self.index('big.png', {'prompt': json.dumps(nodes)})
        self.assertFalse(self.client.get(f'/api/gallery/files/{file_id}').json()['has_graph'])
        self.assertEqual(self.route(file_id).status_code, 404)

    def test_more_than_512_nodes_are_not_allowed(self):
        graph = {str(i): {'class_type': 'CLIPTextEncode', 'inputs': {}} for i in range(513)}
        self.assertFalse(self.route(self.index('many.png', {'prompt': json.dumps(graph)})).json()['allowed'])


class RequestTests(PageApiBase):
    def route(self, file_id):
        response = self.client.get(f'/api/gallery/files/{file_id}/request')
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def generated(self, text=None):
        directory = f'LoRA-Pilot/Generate/{HEX}.png'
        self.png(directory, text=text or {'prompt': graph_text('fox', model='gone', lora='missing')})
        self.g.step()
        return self.file_id(directory)

    def save_job(self, request):
        self.generator.directory(HEX).mkdir(parents=True)
        self.generator.save(dict(id=HEX, status='succeeded', created_at='2026-12-07T10:00:00+00:00', prompt_id='p',
                                 image='image.png', label='x', request=request, workflow={}, warnings=[], error=None))

    def test_exact_from_job_json(self):
        self.save_job(dict(family='sd15', base_model='v1-5', prompt='saved', negative='n', loras=[], width=512,
                           height=512, steps=20, cfg=7.0, sampler='euler', scheduler='normal', seed=5,
                           final_prompt='saved, trigger', job_id=HEX, guidance=None))
        body = self.route(self.generated())
        self.assertTrue(body['exact'])
        self.assertEqual((body['request']['prompt'], body['request']['seed'], body['missing']), ('saved', 5, []))
        self.assertNotIn('job_id', body['request'])

    def test_pruned_job_is_built_from_metadata_with_missing_things_listed(self):
        body = self.route(self.generated())
        self.assertFalse(body['exact'])
        self.assertEqual(body['request']['prompt'], 'fox')
        self.assertEqual((body['request']['steps'], body['request']['sampler'], body['request']['loras']), (20, 'euler', []))
        self.assertIn('Base model gone is not installed', body['missing'])
        self.assertIn('LoRA missing is not in the LoRA library', body['missing'])

    def test_installed_base_model_and_lora_are_mapped(self):
        write_lora(self.models, 'styles/mine.safetensors')
        text = {'prompt': graph_text('fox', model='base', lora='mine')}
        body = self.route(self.index('m.png', text))
        self.assertEqual(body['missing'], [])
        self.assertEqual((body['request']['family'], body['request']['base_model']), ('sdxl', 'sdxl-base'))
        self.assertEqual(body['request']['loras'], [dict(name='styles/mine.safetensors', strength=0.8, trigger=True)])

    def test_an_a1111_model_name_with_a_hash_maps_to_the_installed_base_model(self):
        parameters = 'fox\nSteps: 20, Sampler: Euler, CFG scale: 7, Seed: 1, Size: 512x512, Model: base.safetensors [31e35c80fc]'
        body = self.route(self.index('a1111.png', {'parameters': parameters}))
        self.assertEqual((body['request']['family'], body['request']['base_model']), ('sdxl', 'sdxl-base'))
        self.assertNotIn('Base model', ' '.join(body['missing']))

    def test_uninstalled_base_model_is_not_mapped(self):
        body = self.route(self.index('n.png', {'prompt': graph_text('fox', model='v1-5-pruned-emaonly')}))
        self.assertIn('Base model v1-5-pruned-emaonly is not installed', body['missing'])

    def test_size_that_is_not_a_multiple_of_64_is_dropped(self):
        body = self.route(self.index('s.png', {'prompt': graph_text('fox')}, size=(520, 512)))
        self.assertIsNone(body['request']['width'])
        self.assertEqual(body['request']['height'], 512)

    def test_no_prompt_gives_null(self):
        body = self.route(self.index('empty.png'))
        self.assertEqual((body['request'], body['exact']), (None, False))
        self.assertTrue(body['missing'])

    def test_a_damaged_job_json_falls_back_to_metadata(self):
        file_id = self.generated()
        (self.generator.directory(HEX)).mkdir(parents=True, exist_ok=True)
        (self.generator.directory(HEX) / 'job.json').write_text('{not json')
        body = self.route(file_id)
        self.assertEqual((body['exact'], body['request']['prompt']), (False, 'fox'))

    def test_unknown_file_gives_404(self):
        self.assertEqual(self.client.get('/api/gallery/files/999/request').status_code, 404)


class OldMediaPilotLinkTests(unittest.TestCase):
    @staticmethod
    def restore_app(first):
        import sys
        import apps.Portal
        if first is None:
            sys.modules.pop('apps.Portal.app', None)
            vars(apps.Portal).pop('app', None)
        else:
            sys.modules['apps.Portal.app'] = apps.Portal.app = first

    def test_old_links_redirect_to_the_gallery_and_old_env_still_boots(self):
        import importlib
        import sys
        old = {'MEDIAPILOT_ACCESS_PASSWORD': 'secret', 'MEDIAPILOT_OUTPUT_DIR': './data/output',
               'MEDIAPILOT_DB_FILE': './data/data.db', 'MEDIAPILOT_ALLOW_ORIGINS': '*', 'MEDIAPILOT_SYNC_ON_BOOT': '1'}
        with patch.dict(os.environ, old), tempfile.TemporaryDirectory() as workspace:
            os.environ['WORKSPACE_ROOT'] = workspace
            from apps.Portal.services import datasets_api, legacy_trainpilot, tagpilot_api, telemetry
            # The new app sets the routers' getters to itself. Put back the first app and its getters for the other tests:
            # a later `from apps.Portal import app` must not build a third app that takes the getters again.
            self.addCleanup(setattr, datasets_api, '_records', datasets_api._records)
            self.addCleanup(setattr, datasets_api, '_queue', datasets_api._queue)
            for name in ('_records', '_queue', '_downloads', '_builder', '_write_secrets_env_vars', 'SECRET_MASK'):
                self.addCleanup(setattr, tagpilot_api, name, getattr(tagpilot_api, name))
            for name in ('MODELS_DIR', 'MANIFEST', 'DEFAULT_MANIFEST', 'CONFIG_DIR'):
                self.addCleanup(setattr, legacy_trainpilot, name, getattr(legacy_trainpilot, name))
            for name in ('WORKSPACE_ROOT', 'CONFIG_DIR', '_telemetry_history_file'):
                self.addCleanup(setattr, telemetry, name, getattr(telemetry, name))
            first = sys.modules.pop('apps.Portal.app', None)
            self.addCleanup(self.restore_app, first)
            portal = importlib.import_module('apps.Portal.app')
            client = TestClient(portal.app)
            for path in ('/mediapilot', '/mediapilot/', '/mediapilot/x/y'):
                with self.subTest(path):
                    response = client.get(path, follow_redirects=False)
                    self.assertEqual((response.status_code, response.headers['location']), (308, '/#gallery'))
            self.assertEqual(client.get('/api/mediapilot/status').status_code, 404)


if __name__ == '__main__':
    unittest.main()
