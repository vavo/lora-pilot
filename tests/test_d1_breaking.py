"""Breaking tests for the samples API (D1) and the missing base-model key (F16). Run with PYTHONPATH=tests:."""
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from comfy_queue_shapes import job as comfy_job

import test_runs_finished as base
from test_runs_finished import PROMPTS, RunsFinishedTests
from apps.Portal.services.guided_training import MODEL_FILES
from apps.Portal.services.lora_comparison import SamplesRequest, samples_graph

API = 'apps.Portal.services.training_api.comfy'
IDLE = {'queue_running': [], 'queue_pending': []}


from fastapi.testclient import TestClient


def TestClientNoRaise(app):
    return TestClient(app, raise_server_exceptions=False)


class D1Breaking(unittest.TestCase):
    setUp = RunsFinishedTests.setUp
    remote = RunsFinishedTests.remote
    post = RunsFinishedTests.post

    def samples_path(self):
        return self.queue.directory(self.run['id']) / 'samples.json'

    def write_state(self, **state):
        self.samples_path().write_text(json.dumps(state))

    def get(self, answer):
        with patch(API, side_effect=answer if callable(answer) else None, return_value=None if callable(answer) else answer):
            return self.client.get(self.prefix + '/samples')

    def submitted(self):
        self.assertEqual(self.post().status_code, 200)
        return json.loads(self.samples_path().read_text())

    # ---- ComfyUI answers ----
    def test_history_error_status(self):
        self.submitted()
        r = self.get({'job': {'status': {'status_str': 'error'}, 'outputs': {}}})
        self.assertEqual(r.json()['status'], 'failed')

    def test_history_fewer_images_than_outputs(self):
        outputs = self.submitted()['outputs']
        history = {'job': {'status': {'completed': True}, 'outputs': {o['node_id']: {'images': [{'filename': 'x.png'}]} for o in outputs[:-1]}}}
        r = self.get(history)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()['status'], 'failed')
        self.assertEqual(len(r.json()['images']), len(outputs) - 1)

    def test_history_outputs_null_is_not_a_500(self):
        self.submitted()
        r = self.get({'job': {'status': {'completed': True}, 'outputs': None}})
        self.assertLess(r.status_code, 500, r.text)

    def test_history_image_without_filename_is_not_a_500(self):
        outputs = self.submitted()['outputs']
        r = self.get({'job': {'status': {'completed': True}, 'outputs': {outputs[0]['node_id']: {'images': [{}]}}}})
        self.assertLess(r.status_code, 500, r.text)

    def test_history_job_value_null_falls_back_to_queue(self):
        self.submitted()
        def answer(method, path, **kw):
            return {'job': None} if path.startswith('history/') else {'queue_running': [comfy_job('job')], 'queue_pending': []}
        self.assertEqual(self.get(answer).json()['status'], 'running')

    def test_history_job_gone_is_unavailable_with_reset(self):
        self.submitted()
        def answer(method, path, **kw):
            return {} if path.startswith('history/') else IDLE
        self.assertEqual(self.get(answer).json()['status'], 'unavailable')
        with patch(API, return_value=IDLE):
            self.assertEqual(self.client.post(self.prefix + '/samples/reset').status_code, 200)
        self.assertEqual(self.client.get(self.prefix + '/samples').json()['status'], 'none')

    def test_get_with_comfy_down_keeps_the_record(self):
        self.submitted()
        def down(method, path, **kw):
            raise HTTPException(503, 'down')
        self.assertEqual(self.get(down).status_code, 503)
        self.assertEqual(json.loads(self.samples_path().read_text())['status'], 'queued')

    def test_prompt_answer_without_prompt_id_is_failed_and_retryable(self):
        def answer(method, path, **kw):
            return self.registry if path == 'object_info' else {}
        with patch(API, side_effect=answer):
            r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
        self.assertEqual(r.status_code, 400)
        self.assertEqual(json.loads(self.samples_path().read_text())['status'], 'failed')
        self.assertEqual(self.post().status_code, 200)

    def test_node_errors_is_failed(self):
        def answer(method, path, **kw):
            return self.registry if path == 'object_info' else {'prompt_id': 'j', 'node_errors': {'4': 'bad'}}
        with patch(API, side_effect=answer):
            r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
        self.assertEqual(r.status_code, 400)
        self.assertEqual(json.loads(self.samples_path().read_text())['status'], 'failed')

    def test_prompt_answer_not_an_object_is_not_a_500(self):
        def answer(method, path, **kw):
            return self.registry if path == 'object_info' else ['x']
        with patch(API, side_effect=answer):
            r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
        self.assertEqual(r.status_code, 503, r.text)  # unknown: the job may have started
        self.assertEqual(json.loads(self.samples_path().read_text())['status'], 'unknown')

    def test_malformed_object_info_is_not_a_500(self):
        for registry in (None, [], 'x', {'LoraLoader': 'x'}, {'LoraLoader': {'input': {'required': {'lora_name': []}}}}):
            def answer(method, path, registry=registry, **kw):
                return registry if path == 'object_info' else {'prompt_id': 'j'}
            with patch(API, side_effect=answer):
                r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
            self.assertIn(r.status_code, (400, 503), f'{registry!r}: {r.text}')  # 503 for an unreadable node list

    def test_object_info_timeout_before_submit_leaves_no_state_file(self):
        def down(method, path, **kw):
            raise HTTPException(503, 'down')
        with patch(API, side_effect=down):
            r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
        self.assertEqual(r.status_code, 503)
        self.assertFalse(self.samples_path().exists())

    # ---- crash and corrupt state ----
    def test_crash_while_submitting_blocks_post_and_shows_in_get(self):
        self.write_state(status='submitting', images=[], outputs=[])
        self.assertEqual(self.client.get(self.prefix + '/samples').json()['status'], 'unknown')  # a submitting record on disk is a crashed submission
        self.assertEqual(self.post().status_code, 409)
        with patch(API, return_value=IDLE):
            self.assertEqual(self.client.post(self.prefix + '/samples/reset').status_code, 200)

    def test_corrupt_samples_json_is_not_a_500_and_not_none(self):
        for text in ('{not json', '', '[]', '"x"', '{}', '{"status": "queued"}', '{"status": null}'):
            self.samples_path().write_text(text)
            r = self.client.get(self.prefix + '/samples')
            self.assertLess(r.status_code, 500, f'{text!r} -> {r.status_code} {r.text}')
            if r.status_code == 200:
                self.assertNotEqual(r.json().get('status'), 'none', text)

    def test_corrupt_samples_json_can_be_reset(self):
        self.samples_path().write_text('{not json')
        with patch(API, return_value=IDLE):
            self.assertEqual(self.client.post(self.prefix + '/samples/reset').status_code, 200)

    def test_post_over_corrupt_samples_json_is_not_a_500(self):
        self.samples_path().write_text('{not json')
        r = self.post()
        self.assertLess(r.status_code, 500, r.text)

    def test_unreadable_samples_json_is_not_a_500(self):
        self.samples_path().write_text('{"status":"failed","images":[]}')
        real = Path.read_text
        def fail(path, *a, **k):
            if path.name == 'samples.json':
                raise PermissionError('locked')
            return real(path, *a, **k)
        with patch.object(Path, 'read_text', fail):
            r = self.client.get(self.prefix + '/samples')
        self.assertLess(r.status_code, 500, r.text)

    def test_state_write_failure_after_submit_is_reported(self):
        # POST reached ComfyUI, then the write of "queued" fails: the record must stay "submitting".
        calls = {'n': 0}
        import apps.Portal.services.training_api as api
        real = api.write_json
        def flaky(path, value):
            if path.name == 'samples.json':
                calls['n'] += 1
                if calls['n'] == 2:
                    raise PermissionError('disk')
            return real(path, value)
        with patch.object(api, 'write_json', flaky), patch(API, side_effect=self.remote):
            try:
                r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
                code = r.status_code
            except PermissionError:
                code = 500
        self.assertEqual(json.loads(self.samples_path().read_text())['status'], 'submitting')
        self.assertEqual(self.post().status_code, 409)

    def test_samples_json_symlink_out_of_the_run_folder_is_refused(self):
        outside = self.root / 'outside.json'
        outside.write_text('{"status":"failed","images":[]}')
        self.samples_path().symlink_to(outside)
        # Review rule: a symlink is an unreadable record (never read through, never 'none'), with Reset as the way out.
        self.assertEqual(self.client.get(self.prefix + '/samples').json()['status'], 'unreadable')
        self.assertEqual(self.post().status_code, 409)

    def test_unknown_run_is_404_and_traversal_is_refused(self):
        for rid in ('f' * 32, '..', '%2e%2e', 'a/../b'):
            self.assertIn(self.client.get(f'/api/training/runs/{rid}/samples').status_code, (400, 404, 422), rid)
            with patch(API, return_value=IDLE):
                self.assertIn(self.client.post(f'/api/training/runs/{rid}/samples/reset').status_code, (400, 404, 422), rid)

    # ---- run and checkpoints ----
    def test_not_succeeded_runs_are_refused(self):
        for status in ('queued', 'running', 'failed', 'stopped', 'cancelled'):
            self.run['status'] = status
            self.queue.save(self.run)
            self.assertEqual(self.post().status_code, 400, status)
        self.assertFalse(self.samples_path().exists())

    def test_zero_checkpoints_is_400(self):
        for path in Path(self.run['output_dir']).glob('*.safetensors'):
            path.unlink()
        self.assertEqual(self.post().status_code, 400)
        self.assertFalse(self.samples_path().exists())

    def test_seventeen_plus_checkpoints_keep_newest_in_order(self):
        outputs = self.submitted()['outputs']
        order = []
        for item in outputs:
            if item['checkpoint'] not in order:
                order.append(item['checkpoint'])
        self.assertEqual(len(order), 16)
        self.assertEqual(order[-1], 'example.safetensors')
        self.assertEqual(order[:-1], self.names[3:])
        self.assertEqual([o['prompt_index'] for o in outputs[:3]], [0, 1, 2])
        self.assertEqual(len({o['label'] for o in outputs}), 48)

    def test_images_order_matches_prompts_for_each_checkpoint(self):
        outputs = self.submitted()['outputs']
        history = {'job': {'status': {'completed': True}, 'outputs': {o['node_id']: {'images': [{'filename': f"{o['checkpoint']}-{o['prompt_index']}.png"}]} for o in reversed(outputs)}}}
        images = self.get(history).json()['images']
        for image in images:
            self.assertIn(f"{image['checkpoint']}-{image['prompt_index']}.png", image['url'].replace('%2D', '-'))

    def test_publish_failure_in_the_middle_reports_and_retries(self):
        import apps.Portal.services.training_api as api
        real = os.link
        count = {'n': 0}
        def flaky(src, dst, *a, **k):
            count['n'] += 1
            if count['n'] == 3:
                raise PermissionError('link')
            return real(src, dst, *a, **k)
        with patch.object(os, 'link', flaky), patch(API, side_effect=self.remote):
            try:
                r = self.client.post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
                code = r.status_code
            except PermissionError:
                code = 500
        self.assertFalse(self.samples_path().exists())
        self.assertFalse(list(Path(self.models, 'loras/ControlPilot', self.run['id']).glob('*.partial')))
        self.assertEqual(self.post().status_code, 200)

    def test_publish_failure_is_an_error_not_a_crash(self):
        real = os.link
        def flaky(src, dst, *a, **k):
            raise PermissionError('link')
        with patch.object(os, 'link', flaky), patch(API, side_effect=self.remote):
            r = TestClientNoRaise(self.client.app).post(self.prefix + '/samples', json=dict(prompts=PROMPTS))
        self.assertLess(r.status_code, 500, 'a failed publish must be a reported error, not a 500')

    def test_changed_library_copy_is_409_not_500(self):
        target = Path(self.models, 'loras/ControlPilot', self.run['id'])
        target.mkdir(parents=True)
        (target / self.names[17]).write_bytes(b'edited by the user')
        self.assertEqual(self.post().status_code, 409)

    # ---- families ----
    def family_run(self, family):
        self.run['spec']['family'] = family
        files = MODEL_FILES.get(family, {})
        self.run['template'] = {k: '/workspace/models/' + rel for k, (_, rel) in files.items()} if files else {
            'pretrained_model_name_or_path': str(self.models / 'checkpoints/base.safetensors')}
        self.queue.save(self.run)

    def test_families_build_one_graph(self):
        for family in ('sdxl', 'sd15', 'flux1', 'lumina2'):
            run = {'id': 'a' * 32, 'spec': {'family': family}, 'template': {k: '/workspace/models/' + rel for k, (_, rel) in MODEL_FILES.get(family, {}).items()} or {'pretrained_model_name_or_path': '/m/checkpoints/base.safetensors'}}
            reg = __import__('test_guided_training').ComparisonGraphTests().registry()
            reg['LoraLoader']['input']['required']['lora_name'] = [['a.safetensors', 'b.safetensors']]
            if family == 'sd15':
                reg['CheckpointLoaderSimple']['input']['required']['ckpt_name'] = [[Path(run['template']['pretrained_model_name_or_path']).name]]
            nodes, outputs = samples_graph(run, SamplesRequest(prompts=PROMPTS), ['a.safetensors', 'b.safetensors'], ['A', 'B'], reg)
            self.assertEqual(len(outputs), 6, family)
            self.assertEqual(sum(n['class_type'] == 'LoraLoader' for n in nodes.values()), 6, family)
            if family == 'flux1':
                self.assertEqual(sum(n['class_type'] == 'FluxGuidance' for n in nodes.values()), 6)
            if family == 'lumina2':
                self.assertTrue(all('<Prompt Start>' in n['inputs']['text'] for n in nodes.values() if n['class_type'] == 'CLIPTextEncode' and n['inputs']['text']))

    def test_unavailable_family_is_400_and_leaves_no_state(self):
        self.run['spec']['family'] = 'sd3_unknown'
        self.queue.save(self.run)
        self.assertEqual(self.post().status_code, 400)
        self.assertFalse(self.samples_path().exists())

    def test_missing_template_key_per_family_is_400(self):
        for family in ('sdxl', 'sd15', 'flux1', 'lumina2', 'sd35_medium'):  # anima/hunyuan: the converter runs first, see the conversion test
            self.family_run(family)
            for broken in ({}, {'pretrained_model_name_or_path': None}, {'pretrained_model_name_or_path': 5}, {'pretrained_model_name_or_path': ['x']}):
                self.run['template'] = broken
                self.queue.save(self.run)
                r = self.post()
                self.assertEqual(r.status_code, 400, f'{family} {broken}: {r.text}')
            self.run['template'] = None
            self.queue.save(self.run)
            self.assertEqual(self.post().status_code, 400, family)
            self.assertFalse(self.samples_path().exists(), family)

    def test_missing_secondary_key_is_400(self):
        self.family_run('flux1')
        del self.run['template']['t5xxl']
        self.queue.save(self.run)
        r = self.post()
        self.assertEqual(r.status_code, 400, r.text)

    def test_conversion_family_without_converter_is_503_and_no_state(self):
        self.family_run('anima')
        with patch.dict(os.environ, {'KOHYA_ROOT': str(self.root / 'nope')}):
            r = self.post()
        self.assertIn(r.status_code, (400, 503), r.text)
        self.assertFalse(self.samples_path().exists())

    # ---- request types ----
    def test_wrong_json_types_are_422(self):
        bad = [None, True, 1, 'x', [], {}]
        bodies = []
        for v in bad:
            bodies.append(dict(prompts=v))
        for v in [None, 'x', [], {}, 1.5, -1, 2**32, 'NaN']:
            bodies.append(dict(prompts=PROMPTS, seed=v))
        for v in [None, 'x', [], {}, -1, 3]:
            bodies.append(dict(prompts=PROMPTS, strength=v))
        for v in [None, True, 1, [], {}, ['a'], '', 'x' * 2001]:
            bodies.append(dict(prompts=[v, 'b', 'c']))
        bodies += [dict(prompts=['a'] * 4), dict(prompts=[])]
        for body in bodies:
            r = self.client.post(self.prefix + '/samples', json=body)
            self.assertEqual(r.status_code, 422, f'{body!r}: {r.status_code}')
        self.assertFalse(self.samples_path().exists())
        for raw in ('[]', 'null', '1', 'not json'):
            r = self.client.post(self.prefix + '/samples', content=raw, headers={'content-type': 'application/json'})
            self.assertEqual(r.status_code, 422, raw)

    def test_whitespace_only_prompt_is_refused(self):
        r = self.client.post(self.prefix + '/samples', json=dict(prompts=['   ', 'b', 'c']))
        self.assertEqual(r.status_code, 422)

    def test_limit_values_are_accepted(self):
        for body in (dict(prompts=['x' * 2000]), dict(prompts=PROMPTS, seed=0, strength=0), dict(prompts=PROMPTS, seed=2**32 - 1, strength=2)):
            self.samples_path().unlink(missing_ok=True)
            self.assertEqual(self.client.post(self.prefix + '/samples', json=body).status_code if False else self.postbody(body), 200, body)

    def postbody(self, body):
        with patch(API, side_effect=self.remote):
            return self.client.post(self.prefix + '/samples', json=body).status_code

    def test_two_prompts_make_two_per_checkpoint(self):
        self.assertEqual(self.postbody(dict(prompts=['a', 'b'])), 200)
        self.assertEqual(len(json.loads(self.samples_path().read_text())['outputs']), 32)

    def test_reset_refused_while_queue_busy_keeps_record(self):
        self.submitted()
        with patch(API, return_value={'queue_running': [comfy_job('job')], 'queue_pending': []}):
            self.assertEqual(self.client.post(self.prefix + '/samples/reset').status_code, 409)
        self.assertEqual(json.loads(self.samples_path().read_text())['status'], 'queued')

    def test_reset_with_unreadable_queue_is_503(self):
        self.submitted()
        with patch(API, return_value='garbage'):
            r = self.client.post(self.prefix + '/samples/reset')
        self.assertIn(r.status_code, (503, 409), r.text)

    def test_comparison_state_is_untouched(self):
        self.submitted()
        self.assertFalse((self.queue.directory(self.run['id']) / 'comparison.json').exists())


if __name__ == '__main__':
    unittest.main()
