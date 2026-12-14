import json
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from comfy_queue_shapes import job as comfy_job

import test_training_comparison_api
Base = test_training_comparison_api.TrainingComparisonApiTests

PROMPTS = ['a, portrait', 'a, garden', 'a, street']


class RunsFinishedTests(unittest.TestCase):
    def setUp(self):
        Base.setUp(self)
        self.names = [f'example-{n:06d}.safetensors' for n in range(1, 19)]
        for name in self.names:
            self.artifact.with_name(name).write_bytes(name.encode())
        self.library = [f'ControlPilot/{self.run["id"]}/{n}' for n in self.names[-15:]] + [self.library_name]
        self.registry['LoraLoader']['input']['required']['lora_name'] = [self.library]
        self.sent = []

    def remote(self, method, path, **kwargs):
        if path == 'object_info':
            return self.registry
        if path.startswith('history/'):
            return {}
        if path == 'queue':
            return {'queue_running': [comfy_job('job')], 'queue_pending': []}
        self.sent.append(kwargs['json']['prompt'])
        return {'prompt_id': 'job'}

    def post(self, **body):
        with patch('apps.Portal.services.training_api.comfy', side_effect=self.remote):
            return self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS, **body))

    def test_graph_branches_loras_nodes_and_separate_state(self):
        response = self.post()
        self.assertEqual(response.status_code, 200, response.text)
        graph = self.sent[0]
        loaders = [n for n in graph.values() if n['class_type'] == 'LoraLoader']
        self.assertEqual(len(loaders), 3 * 16)
        self.assertEqual(len(loaders) , len([n for n in graph.values() if n['class_type'] == 'SaveImage']))
        self.assertLessEqual(len(graph), 512)
        self.assertEqual({n['inputs']['lora_name'] for n in loaders}, set(self.library))
        self.assertNotIn(self.names[2] + '"', json.dumps(graph))
        saves = [n for n in graph.values() if n['class_type'] == 'SaveImage']
        self.assertTrue(all(n['inputs']['filename_prefix'].startswith(f'LoRA-Pilot/{self.run["id"]}/samples/') for n in saves))
        self.assertTrue(all(n['_meta']['title'] for n in saves))
        directory = self.queue.directory(self.run['id'])
        self.assertTrue((directory / 'samples.json').exists())
        self.assertFalse((directory / 'comparison.json').exists())
        self.assertNotIn('outputs', response.json())
        self.assertEqual(self.client.get(self.prefix + '/comparison').json()['status'], 'none')

    def test_second_post_is_refused_and_results_map_to_checkpoints(self):
        self.post()
        self.assertEqual(self.post().status_code, 409)
        outputs = json.loads((self.queue.directory(self.run['id']) / 'samples.json').read_text())['outputs']
        history = {'job': {'status': {'completed': True}, 'outputs': {
            o['node_id']: {'images': [{'filename': o['node_id'] + '.png'}]} for o in outputs}}}
        with patch('apps.Portal.services.training_api.comfy', return_value=history):
            result = self.client.get(self.prefix + '/samples').json()
        self.assertEqual(result['status'], 'succeeded')
        self.assertEqual(len(result['images']), 48)
        self.assertEqual(result['images'][0]['checkpoint'], self.names[3])
        self.assertTrue(result['images'][0]['url'].startswith('/proxy/comfy/view?'))
        with patch('apps.Portal.services.training_api.comfy', return_value={'queue_running': [], 'queue_pending': []}):
            self.assertEqual(self.client.post(self.prefix + '/samples/reset').status_code, 200)

    def test_history_without_outputs_fails_with_a_message(self):
        self.post()
        with patch('apps.Portal.services.training_api.comfy', return_value={'job': {'status': {'completed': True}}}):
            result = self.client.get(self.prefix + '/samples')
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()['status'], 'failed')
        self.assertTrue(result.json()['error'])

    def test_comfy_timeout_is_unknown_and_503(self):
        def down(method, path, **kwargs):
            if path == 'object_info':
                return self.registry
            raise HTTPException(503, 'ComfyUI is unavailable.')
        with patch('apps.Portal.services.training_api.comfy', side_effect=down):
            response = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
        self.assertEqual(response.status_code, 503)
        self.assertEqual(self.client.get(self.prefix + '/samples').json()['status'], 'unknown')
        self.assertEqual(self.post().status_code, 409)

    def test_missing_base_model_is_400_for_comparison_and_samples(self):
        self.run['template'] = {}
        self.queue.save(self.run)
        with patch('apps.Portal.services.training_api.comfy', side_effect=self.remote):
            self.assertEqual(self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS)).status_code, 400)
            response = self.client.post(self.prefix + '/comparison', json=self.request)
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn('does not record', response.json()['detail'])

    def test_wrong_types_and_inactive_runs(self):
        for body in [dict(prompts='x'), dict(prompts=[1]), dict(prompts=PROMPTS, seed=None),
                     dict(prompts=PROMPTS, strength=[]), dict(prompts=[]), dict(prompts=['a'] * 4),
                     dict(prompts=[''])]:
            response = self.client.post(self.prefix + '/samples', json=body)
            self.assertIn(response.status_code, range(400, 500), body)
        self.run['status'] = 'failed'
        self.queue.save(self.run)
        self.assertEqual(self.post().status_code, 400)


if __name__ == '__main__':
    unittest.main()
