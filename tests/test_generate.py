import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from apps.Portal.services import gpu_guard
from apps.Portal.services.activity import create_router as create_activity_router, wait_reason
from apps.Portal.services.generate import (FAMILIES, FAMILY_LABELS, Generator, create_router, generate_graph, lora_family,
                                             lora_triggers, with_triggers)
import test_guided_training
from comfy_queue_shapes import job as comfy_job, malformed_queues


def safetensors(path, metadata, keys=()):
    path.parent.mkdir(parents=True, exist_ok=True)
    header = {'__metadata__': metadata, **{key: {'dtype': 'F16', 'shape': [1], 'data_offsets': [0, 2]} for key in keys}}
    raw = json.dumps(header).encode()
    path.write_bytes(struct.pack('<Q', len(raw)) + raw + b'\0\0')


class FakeComfy:
    """ComfyUI v0.46.0 as Generate sees it: /prompt, /queue, /history, job cancel."""

    def __init__(self, registry, output):
        self.registry, self.output = registry, output
        self.prompts, self.running, self.pending, self.history = {}, [], [], {}
        self.down = self.timeout = self.lose_answer = False
        self.cancelled = []
        self.queue_answer = ()  # A tuple is never a queue answer here: build one from running and pending.

    def __call__(self, method, path, timeout=30, **kwargs):
        if self.down:
            raise ConnectionError('ComfyUI is not running')
        if self.timeout:
            raise TimeoutError('ComfyUI did not answer')
        if path == 'object_info':
            return self.registry
        if path == 'prompt':
            body = kwargs['json']
            self.prompts[body['prompt_id']] = body
            self.pending.append(body['prompt_id'])
            if self.lose_answer:
                raise TimeoutError('ComfyUI did not answer')
            return {'prompt_id': body['prompt_id'], 'number': len(self.prompts), 'node_errors': {}}
        if path == 'queue':
            if self.queue_answer != ():
                return self.queue_answer
            return {'queue_running': [[0, pid, {}, {}, []] for pid in self.running],
                    'queue_pending': [[1, pid, {}, {}, []] for pid in self.pending]}
        if path.startswith('history/'):
            pid = path.split('/', 1)[1]
            return {pid: self.history[pid]} if pid in self.history else {}
        if path.startswith('api/jobs/'):
            pid = path.split('/')[2]
            self.cancelled.append(pid)
            if pid in self.pending:
                self.pending.remove(pid)
            elif pid in self.running:
                self.running.remove(pid)
                self.history[pid] = {'status': {'status_str': 'error', 'completed': False,
                                                'messages': [['execution_interrupted', {}]]}, 'outputs': {}}
            return {'cancelled': True}
        raise AssertionError(path)

    def start(self, pid):
        self.pending.remove(pid)
        self.running.append(pid)

    def succeed(self, pid):
        self.running.remove(pid)
        prefix = self.prompts[pid]['prompt']['15']['inputs']['filename_prefix']
        target = self.output / (prefix + '_00001_.png')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b'\x89PNG fixture')
        self.history[pid] = {'status': {'status_str': 'success', 'completed': True, 'messages': []}, 'outputs': {
            '15': {'images': [{'filename': target.name, 'subfolder': str(target.parent.relative_to(self.output)), 'type': 'output'}]}}}

    def fail(self, pid, message):
        self.running.remove(pid)
        self.history[pid] = {'status': {'status_str': 'error', 'completed': False, 'messages': [
            ['execution_start', {}], ['execution_error', {'exception_message': message}]]}, 'outputs': {}}


class GenerateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.models = self.root / 'models'
        for relative in ['checkpoints/base.safetensors', 'checkpoints/v1-5-pruned-emaonly.safetensors',
                         'diffusion_models/flux1-dev.safetensors']:
            (self.models / relative).parent.mkdir(parents=True, exist_ok=True)
            (self.models / relative).write_bytes(b'x')
        safetensors(self.models / 'loras/style.safetensors', {'ss_base_model_version': 'sdxl_base_v1-0',
                    'ss_tag_frequency': json.dumps({'1_set': {'ohwx style': 30, 'portrait': 4}})})
        safetensors(self.models / 'loras/detail.safetensors', {'modelspec.architecture': 'stable-diffusion-xl-v1-base/lora',
                    'modelspec.trigger_phrase': 'fine detail'})
        safetensors(self.models / 'loras/flux.safetensors', {}, ['lora_unet_double_blocks_0_img_attn.lora_up.weight'])
        safetensors(self.models / 'loras/unknown.safetensors', {})
        (self.models / 'loras/broken.safetensors').write_bytes(b'not a header')
        registry = test_guided_training.ComparisonGraphTests().registry()
        registry['CheckpointLoaderSimple']['input']['required']['ckpt_name'] = [['base.safetensors', 'v1-5-pruned-emaonly.safetensors']]
        registry['LoraLoader']['input']['required']['lora_name'] = [[
            'style.safetensors', 'detail.safetensors', 'flux.safetensors', 'unknown.safetensors', 'broken.safetensors']]
        self.comfy = FakeComfy(registry, self.root / 'outputs/comfy')
        bases = {'sdxl': [dict(id='realvisxl-v5', label='RealVisXL v5', installed=True,
                               path=str(self.models / 'checkpoints/base.safetensors')),
                          dict(id='sdxl-base', label='SDXL 1.0 Base', installed=False,
                               path=str(self.models / 'checkpoints/missing.safetensors'))],
                 'sd15': [dict(id='sd15-base', label='SD 1.5 Base', installed=True,
                               path=str(self.models / 'checkpoints/v1-5-pruned-emaonly.safetensors'))],
                 'flux1': [dict(id='flux1-dev', label='FLUX.1 dev', installed=True,
                                path=str(self.models / 'diffusion_models/flux1-dev.safetensors'))]}
        self.generator = Generator(self.root, self.models, lambda family: bases.get(family, []))
        self.generator.comfy = self.comfy
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        gpu_guard.managed_conflicts = lambda: []
        app = FastAPI()
        app.include_router(create_router(self.generator))
        self.client = TestClient(app)

    def submit(self, **values):
        body = {**dict(family='sdxl', base_model='realvisxl-v5', prompt='a portrait', seed=7), **values}
        return self.client.post('/api/generate/jobs', json=body)

    def test_lora_chain_keeps_order_and_feeds_the_sampler(self):
        job = self.submit(loras=[dict(name='style.safetensors', strength=0.8), dict(name='detail.safetensors', strength=0.5)]).json()
        workflow = self.generator.get(job['id'])['workflow']
        self.assertEqual(workflow['100']['inputs']['model'], ['1', 0])
        self.assertEqual(workflow['101']['inputs']['model'], ['100', 0])
        self.assertEqual(workflow['101']['inputs']['clip'], ['100', 1])
        self.assertEqual(workflow['101']['inputs']['strength_model'], 0.5)
        self.assertEqual(workflow['13']['inputs']['model'], ['101', 0])
        self.assertEqual(workflow['10']['inputs']['clip'], ['101', 1])
        self.assertEqual(workflow['15']['inputs']['filename_prefix'], 'LoRA-Pilot/generate/' + job['id'])
        self.assertEqual(job['request']['final_prompt'], 'a portrait, ohwx style, fine detail')
        self.assertEqual(self.comfy.prompts[job['prompt_id']]['prompt'], workflow)
        self.assertEqual(job['status'], 'queued')

    def test_a_workflow_for_comfy_is_checked_but_not_sent(self):
        result = self.client.post('/api/generate/workflow', json=dict(family='sdxl', base_model='realvisxl-v5', prompt='a portrait',
                                  seed=7, loras=[dict(name='style.safetensors')])).json()
        self.assertEqual(result['workflow']['100']['inputs']['lora_name'], 'style.safetensors')
        self.assertEqual(result['final_prompt'], 'a portrait, ohwx style')
        self.assertEqual(self.comfy.prompts, {})
        self.assertEqual(self.generator.list(), [])
        refused = self.client.post('/api/generate/workflow', json=dict(family='flux1', base_model='flux1-dev', prompt='x',
                                   loras=[dict(name='style.safetensors')]))
        self.assertEqual(refused.status_code, 400)

    def test_family_defaults_and_flux_ignores_negative_and_cfg(self):
        sd15 = self.submit(family='sd15', base_model='sd15-base').json()
        self.assertEqual((sd15['request']['width'], sd15['request']['steps']), (512, 20))
        flux = self.submit(family='flux1', base_model='flux1-dev', negative='blurry', cfg=9,
                           loras=[dict(name='flux.safetensors')]).json()
        workflow = self.generator.get(flux['id'])['workflow']
        self.assertEqual(workflow['12']['class_type'], 'FluxGuidance')
        self.assertEqual(workflow['12']['inputs']['guidance'], 3.5)
        self.assertEqual(workflow['11']['inputs']['text'], '')
        self.assertEqual(workflow['13']['inputs']['cfg'], 1.0)
        self.assertEqual(workflow['5']['class_type'], 'EmptySD3LatentImage')
        sdxl = self.submit(negative='blurry', width=832, height=1216, steps=30, cfg=5.5, sampler='euler').json()
        workflow = self.generator.get(sdxl['id'])['workflow']
        self.assertEqual(workflow['11']['inputs']['text'], 'blurry')
        self.assertEqual((workflow['5']['inputs']['width'], workflow['5']['inputs']['height']), (832, 1216))
        self.assertEqual((workflow['13']['inputs']['steps'], workflow['13']['inputs']['cfg']), (30, 5.5))

    def test_bounds_and_unknown_choices_are_refused(self):
        for values in [dict(width=500), dict(width=4096), dict(steps=61), dict(seed=2**32), dict(prompt=''),
                       dict(loras=[dict(name='style.safetensors')] * 5), dict(loras=[dict(name='style.safetensors', strength=2)]),
                       dict(family='sd35_large')]:
            with self.subTest(values=values):
                body = {**dict(family='sdxl', base_model='realvisxl-v5', prompt='a portrait'), **values}
                self.assertEqual(self.client.post("/api/generate/jobs", json=body).status_code, 400)
        self.assertEqual(self.submit(base_model='sdxl-base').status_code, 400)  # Not installed.
        self.assertEqual(self.submit(sampler='not-a-sampler').status_code, 400)
        self.assertEqual(self.submit(loras=[dict(name='../outside.safetensors')]).status_code, 400)
        self.assertEqual(self.submit(loras=[dict(name='style.safetensors'), dict(name='style.safetensors')]).status_code, 400)
        self.assertEqual(self.comfy.prompts, {})

    def test_defaults_and_custom_sizes(self):
        sdxl = self.submit().json()['request']
        self.assertEqual((sdxl['cfg'], sdxl['sampler'], sdxl['scheduler']), (4.5, 'euler_ancestral', 'karras'))
        flux = self.submit(family='flux1', base_model='flux1-dev').json()['request']
        self.assertEqual((flux['sampler'], flux['scheduler']), ('euler', 'simple'))
        self.assertEqual(self.submit(width=320, height=1984).status_code, 200)
        for values in [dict(width=192), dict(width=2112), dict(width=1000), dict(width='wide'), dict(height=None, width=[1]), dict(cfg='x')]:
            with self.subTest(values=values):
                self.assertEqual(self.submit(**values).status_code, 400)
        sd15 = self.submit(family='sd15', base_model='sd15-base').json()['request']
        self.assertEqual((sd15['cfg'], sd15['sampler'], sd15['scheduler']), (4.5, 'euler_ancestral', 'karras'))
        for path in ('/api/generate/jobs', '/api/generate/workflow'):
            for kwargs in (dict(json=['not', 'an', 'object']), dict(json=None), dict(content=b'{bad', headers={'content-type': 'application/json'}),
                           dict(content=b'', headers={'content-type': 'application/json'})):
                with self.subTest(path=path, kwargs=kwargs):
                    self.assertEqual(self.client.post(path, **kwargs).status_code, 400)

    def test_a_lora_of_another_family_is_refused_and_an_unknown_one_warns(self):
        response = self.submit(loras=[dict(name='flux.safetensors')])
        self.assertEqual(response.status_code, 400)
        self.assertIn('made for FLUX.1, not SDXL', response.json()['detail'])
        job = self.submit(loras=[dict(name='unknown.safetensors'), dict(name='broken.safetensors')]).json()
        self.assertEqual(len(job['warnings']), 2)
        loras = {item['name']: item for item in self.client.get('/api/loras').json()['loras']}
        self.assertEqual(loras['style.safetensors']['family'], 'sdxl')
        self.assertEqual(loras['style.safetensors']['trigger_words'], ['ohwx style'])
        self.assertEqual(loras['flux.safetensors']['family'], 'flux1')
        self.assertIsNone(loras['broken.safetensors']['family'])

    def test_trigger_words_are_added_once(self):
        self.assertEqual(with_triggers('OHWX Style portrait', ['ohwx style']), 'OHWX Style portrait')
        self.assertEqual(with_triggers('ohwx stylesheet', ['ohwx style']), 'ohwx stylesheet, ohwx style')
        self.assertEqual(with_triggers('a', ['x', 'x', ' ']), 'a, x')
        job = self.submit(loras=[dict(name='style.safetensors', trigger=False)]).json()
        self.assertEqual(job['request']['final_prompt'], 'a portrait')

    def test_success_moves_the_image_out_of_the_gallery_folder(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        self.generator.refresh()
        self.assertEqual(self.client.get(f'/api/generate/jobs/{job["id"]}').json()['status'], 'running')
        self.generator.on_message({'type': 'progress', 'data': {'prompt_id': job['prompt_id'], 'node': '13', 'value': 9, 'max': 30}})
        self.generator.on_message({'type': 'progress', 'data': {'prompt_id': 'someone-else', 'node': '13', 'value': 1, 'max': 2}})
        current = self.client.get(f'/api/generate/jobs/{job["id"]}').json()
        self.assertEqual((current['step'], current['steps_total']), (9, 30))
        [item] = self.generator.activity()
        self.assertEqual((item['kind'], item['state'], item['progress'], item['detail']), ('generate', 'running', 30, 'Step 9 of 30'))
        self.assertNotIn('portrait', json.dumps(item))
        self.comfy.succeed(job['prompt_id'])
        self.generator.refresh()
        done = self.client.get(f'/api/generate/jobs/{job["id"]}').json()
        self.assertEqual(done['status'], 'succeeded')
        self.assertNotIn('step', done)
        self.assertEqual(self.client.get(done['image_url']).content, b'\x89PNG fixture')
        self.assertEqual(list((self.root / 'outputs/comfy').rglob('*.png')), [])
        saved = self.client.post(f'/api/generate/jobs/{job["id"]}/gallery').json()
        self.assertEqual(saved['gallery'], f'LoRA-Pilot/Generate/{job["id"]}.png')
        self.assertTrue((self.root / 'outputs/comfy' / saved['gallery']).is_file())
        self.assertEqual(self.client.get(done['image_url']).content, b'\x89PNG fixture')
        self.assertEqual(self.client.post(f'/api/generate/jobs/{job["id"]}/gallery').status_code, 409)

    def test_gallery_retry_adopts_image_after_record_save_failed(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        self.comfy.succeed(job['prompt_id'])
        self.generator.refresh()
        url = f'/api/generate/jobs/{job["id"]}/gallery'
        with patch.object(self.generator, 'save', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                self.client.post(url)
        saved = self.client.post(url)
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(self.client.get(saved.json()['image_url']).content, b'\x89PNG fixture')

    def test_comfy_errors_and_someone_elses_stop_end_the_job(self):
        first, second = self.submit().json(), self.submit().json()
        self.comfy.start(first['prompt_id'])
        self.comfy.fail(first['prompt_id'], 'CUDA out of memory')
        self.comfy.start(second['prompt_id'])
        self.comfy.running.remove(second['prompt_id'])
        self.comfy.history[second['prompt_id']] = {'status': {'status_str': 'error', 'messages': [['execution_interrupted', {}]]}}
        self.generator.refresh()
        first, second = self.generator.get(first['id']), self.generator.get(second['id'])
        self.assertEqual(first['status'], 'failed')
        self.assertIn('CUDA out of memory', first['error'])
        self.assertEqual((second['status'], second['error']), ('cancelled', 'Someone stopped this job in ComfyUI.'))

    def test_cancel_dequeues_or_interrupts_only_this_prompt(self):
        other = 'f' * 8 + '-0000-4000-8000-' + '0' * 12
        self.comfy.pending.append(other)
        queued, running = self.submit().json(), self.submit().json()
        self.comfy.start(running['prompt_id'])
        for job in (queued, running):
            self.assertEqual(self.client.post(f'/api/generate/jobs/{job["id"]}/cancel').json()['status'], 'stopping')
        self.generator.refresh()
        self.assertEqual(self.comfy.cancelled, [queued['prompt_id'], running['prompt_id']])
        self.assertIn(other, self.comfy.pending)
        for job in (queued, running):
            self.assertEqual(self.generator.get(job['id'])['status'], 'cancelled')
        self.assertEqual(self.client.post(f'/api/generate/jobs/{queued["id"]}/cancel').status_code, 409)

    def test_cancel_post_timeout_then_healthy_queue_allows_stop_again(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        real = self.generator.comfy
        def timeout_on_cancel(method, path, **kwargs):
            if path.startswith('api/jobs/'):
                raise TimeoutError('ComfyUI did not answer')
            return real(method, path, **kwargs)
        with patch.object(self.generator, 'comfy', timeout_on_cancel):
            self.assertEqual(self.client.post(f'/api/generate/jobs/{job["id"]}/cancel').status_code, 200)
        self.assertEqual(self.comfy.cancelled, [])
        self.generator.refresh()  # The queue is healthy and still lists the prompt as running.
        current = self.generator.get(job['id'])
        self.assertEqual(current['status'], 'running')
        self.assertIn('Stop it again', current['error'])
        self.generator.refresh()
        self.assertIn('Stop it again', self.generator.get(job['id'])['error'])
        self.assertEqual(self.client.post(f'/api/generate/jobs/{job["id"]}/cancel').json()['status'], 'stopping')
        self.assertEqual(self.comfy.cancelled, [job['prompt_id']])
        self.generator.refresh()
        self.assertEqual(self.generator.get(job['id'])['status'], 'cancelled')

    def test_restart_before_the_cancel_post_allows_stop_again_but_an_in_flight_post_keeps_stopping(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        saved = self.generator.get(job['id'])
        saved.update(status='stopping', cancel_requested=True)  # What a crash right before the POST leaves.
        self.generator.save(saved)
        self.generator.cancelling.add(job['id'])  # The POST is still in flight: do not revert.
        self.generator.refresh()
        self.assertEqual(self.generator.get(job['id'])['status'], 'stopping')
        self.generator.cancelling.clear()
        restarted = Generator(self.root, self.models, self.generator.base_models)
        restarted.comfy = self.comfy
        restarted.refresh()
        current = restarted.get(job['id'])
        self.assertEqual(current['status'], 'running')
        self.assertIn('Stop it again', current['error'])
        restarted.cancel(job['id'])
        self.assertEqual(self.comfy.cancelled, [job['prompt_id']])
        self.assertEqual(restarted.get(job['id'])['status'], 'stopping')
        restarted.refresh()
        self.assertEqual(restarted.get(job['id'])['status'], 'cancelled')

    def test_restart_after_the_image_move_finishes_the_job_from_the_job_folder(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        self.comfy.succeed(job['prompt_id'])
        for file in (self.root / 'outputs/comfy').rglob('*.png'):
            file.unlink()  # The move already happened, so the output folder is empty.
        (self.generator.directory(job['id']) / 'image.png').write_bytes(b'\x89PNG moved')
        restarted = Generator(self.root, self.models, self.generator.base_models)
        restarted.comfy = self.comfy
        restarted.refresh()
        done = restarted.get(job['id'])
        self.assertEqual((done['status'], done['image']), ('succeeded', 'image.png'))
        # ComfyUI is gone too: it is down, so there is no queue and no history.
        gone = self.submit().json()
        (self.generator.directory(gone['id']) / 'image.png').write_bytes(b'\x89PNG moved')
        self.comfy.down = True
        restarted = Generator(self.root, self.models, self.generator.base_models)
        restarted.comfy = self.comfy
        restarted.refresh()
        self.assertEqual(restarted.get(gone['id'])['status'], 'succeeded')
        # ComfyUI answers but knows nothing of the prompt.
        self.comfy.down = False
        again = self.submit().json()
        (self.generator.directory(again['id']) / 'image.png').write_bytes(b'\x89PNG moved')
        self.comfy.pending.clear()
        restarted = Generator(self.root, self.models, self.generator.base_models)
        restarted.comfy = self.comfy
        restarted.refresh()
        self.assertEqual(restarted.get(again['id'])['status'], 'succeeded')

    def test_comfy_restart_or_stop_never_leaves_a_job_running(self):
        lost, stopped = self.submit().json(), self.submit().json()
        self.comfy.start(lost['prompt_id'])
        self.generator.refresh()
        self.comfy.running.clear()  # ComfyUI restarted: queue and history are empty.
        self.generator.refresh()
        self.assertEqual(self.generator.get(lost['id'])['status'], 'interrupted')
        self.comfy.pending.clear()
        self.comfy.down = True
        self.generator.refresh()
        self.assertEqual(self.generator.get(stopped['id'])['status'], 'interrupted')
        self.assertIn('ComfyUI stopped', self.generator.get(stopped['id'])['error'])

    def test_a_slow_comfy_keeps_the_state_and_marks_it_stale(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        self.generator.refresh()
        self.assertFalse(self.client.get(f'/api/generate/jobs/{job["id"]}').json()['stale'])
        self.comfy.timeout = True
        self.generator.refresh()
        with patch('apps.Portal.services.generate.time.monotonic', return_value=self.generator.slow_since + 20):
            current = self.client.get(f'/api/generate/jobs/{job["id"]}').json()
        self.assertEqual((current['status'], current['stale']), ('running', True))
        self.comfy.timeout = False
        self.generator.refresh()
        self.assertFalse(self.client.get(f'/api/generate/jobs/{job["id"]}').json()['stale'])

    def test_a_malformed_queue_keeps_the_job_and_marks_it_stale(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        self.generator.refresh()
        for bad in malformed_queues():
            self.comfy.queue_answer = bad
            self.generator.slow_since = None
            self.generator.refresh()
            self.assertEqual(self.generator.get(job['id'])['status'], 'running', bad)
            self.assertIsNotNone(self.generator.slow_since, bad)
        self.comfy.queue_answer = {'queue_running': [comfy_job(job['prompt_id'])], 'queue_pending': []}
        self.generator.refresh()
        self.assertEqual(self.generator.get(job['id'])['status'], 'running')
        self.assertIsNone(self.generator.slow_since)

    def test_a_new_job_after_idle_time_is_not_stale(self):
        with patch('apps.Portal.services.generate.time.monotonic', return_value=10**9):
            job = self.submit().json()
        self.assertFalse(job['stale'])

    def test_cancel_of_a_job_that_just_ended_is_not_an_error(self):
        job = self.submit().json()
        def rejected(*args, **kwargs):
            raise HTTPException(400, 'gone')
        with patch.object(self.generator, 'comfy', rejected):
            self.assertEqual(self.client.post(f'/api/generate/jobs/{job["id"]}/cancel').status_code, 200)

    def test_a_failed_move_ends_only_that_job(self):
        first, second = self.submit().json(), self.submit().json()
        for job in (first, second):
            self.comfy.start(job['prompt_id'])
            self.comfy.succeed(job['prompt_id'])
        real = self.generator.collect
        def collect(job, files):
            if job['id'] == first['id']:
                raise OSError('disk full')
            return real(job, files)
        with patch.object(self.generator, 'collect', collect):
            self.generator.refresh()
        self.assertEqual(self.generator.get(first['id'])['status'], 'failed')
        self.assertEqual(self.generator.get(second['id'])['status'], 'succeeded')

    def test_portal_restart_recovers_from_comfy_history(self):
        job = self.submit().json()
        self.comfy.start(job['prompt_id'])
        self.comfy.succeed(job['prompt_id'])
        restarted = Generator(self.root, self.models, self.generator.base_models)
        restarted.comfy = self.comfy
        restarted.refresh()
        self.assertEqual(restarted.get(job['id'])['status'], 'succeeded')

    def test_a_lost_submit_answer_is_resolved_from_the_saved_prompt_id(self):
        self.comfy.lose_answer = True
        job = self.submit().json()
        self.assertEqual(job['status'], 'submitting')
        self.assertTrue(job['error'].startswith('ComfyUI did not answer'))
        self.comfy.lose_answer = False
        self.generator.refresh()
        self.assertEqual(self.generator.get(job['id'])['status'], 'queued')
        self.comfy.lose_answer, self.comfy.prompts = True, {}
        never = self.submit().json()
        self.comfy.pending.remove(never['prompt_id'])  # Not in ComfyUI yet: a busy ComfyUI may still take it.
        self.generator.refresh()
        self.assertEqual(self.generator.get(never['id'])['status'], 'submitting')
        with patch('apps.Portal.services.generate.SUBMIT_GRACE', 0):
            self.generator.refresh()
        self.assertEqual(self.generator.get(never['id'])['status'], 'failed')

    def test_cancel_of_an_unconfirmed_submit_still_waits_the_grace_period(self):
        self.comfy.lose_answer = True
        job = self.submit().json()
        self.comfy.pending.remove(job['prompt_id'])
        self.assertEqual(self.client.post(f'/api/generate/jobs/{job["id"]}/cancel').status_code, 200)
        self.generator.refresh()
        self.assertEqual(self.generator.get(job['id'])['status'], 'stopping')
        with patch('apps.Portal.services.generate.SUBMIT_GRACE', 0):
            self.generator.refresh()
        self.assertEqual(self.generator.get(job['id'])['status'], 'cancelled')

    def test_a_stopped_comfy_refuses_the_submit_and_one_click_gives_one_job(self):
        self.comfy.down = True
        response = self.submit(job_id='a' * 32)
        self.assertEqual(response.status_code, 503)
        self.comfy.down = False
        first = self.submit(job_id='b' * 32).json()
        again = self.submit(job_id='b' * 32).json()
        self.assertEqual(first['id'], again['id'])
        self.assertEqual(len(self.comfy.prompts), 1)

    def test_training_is_a_warning_not_a_block(self):
        gpu_guard.managed_conflicts = lambda: ['A guided training run is active.']
        job = self.submit().json()
        self.assertEqual(job['status'], 'queued')
        self.assertIn('Training is running', job['warnings'][0])

    def test_history_is_bounded_and_active_jobs_stay(self):
        with patch('apps.Portal.services.generate.HISTORY_LIMIT', 3):
            jobs = [self.submit().json() for _ in range(2)]
            for job in jobs[:1]:
                self.comfy.start(job['prompt_id'])
                self.comfy.succeed(job['prompt_id'])
            self.generator.refresh()
            for _ in range(3):
                job = self.submit().json()
                self.comfy.pending.remove(job['prompt_id'])
                self.comfy.history[job['prompt_id']] = {'status': {'status_str': 'error', 'messages': []}}
                self.generator.refresh()
            ids = [job['id'] for job in self.client.get('/api/generate/jobs').json()['jobs']]
        self.assertIn(jobs[1]['id'], ids)  # Still queued.
        self.assertNotIn(jobs[0]['id'], ids)
        self.assertLessEqual(len(ids), 4)

    def test_damaged_job_files_and_bad_ids_do_not_break_the_list(self):
        job = self.submit().json()
        (self.root / 'outputs/generate' / ('c' * 32)).mkdir()
        (self.root / 'outputs/generate' / ('c' * 32) / 'job.json').write_text('{')
        (self.root / 'outputs/generate' / ('e' * 32)).mkdir()
        (self.root / 'outputs/generate' / ('e' * 32) / 'job.json').write_text('{"id": "x"}')
        self.assertEqual([item['id'] for item in self.client.get('/api/generate/jobs').json()['jobs']], [job['id']])
        self.assertEqual(self.client.get('/api/generate/jobs/..%2F..%2Fetc').status_code, 404)
        self.assertEqual(self.client.get('/api/generate/jobs/' + 'd' * 32).status_code, 404)


class GraphAndFeedTests(unittest.TestCase):
    def test_graph_checks_every_lora_against_the_registry(self):
        registry = test_guided_training.ComparisonGraphTests().registry()
        request = dict(loras=[dict(name='missing.safetensors', strength=1)], width=1024, height=1024, final_prompt='p',
                       negative='', seed=1, steps=20, cfg=7, sampler='euler', scheduler='normal', guidance=None)
        with self.assertRaises(HTTPException):
            generate_graph('sdxl', {'pretrained_model_name_or_path': '/m/checkpoints/base.safetensors'}, request, registry, 'a' * 32)

    def test_a_whole_caption_is_not_a_trigger_word(self):
        # pixel-art-xl on Hugging Face reports its first caption as the most frequent tag.
        caption = json.dumps({'img': {'pixelbuildings128 a spider with red eyes': 1}})
        self.assertEqual(lora_triggers({'ss_tag_frequency': caption}), [])
        self.assertEqual(lora_triggers({'ss_tag_frequency': json.dumps({'1_x': {'ohwx': 3, 'a': 1}})}), ['ohwx'])
        self.assertEqual(lora_triggers({'ss_tag_frequency': 'not json'}), [])

    def test_lora_family_reads_metadata_then_key_names(self):
        self.assertEqual(lora_family({'ss_base_model_version': 'sd_v1'}, []), 'sd15')
        self.assertEqual(lora_family({}, ['lora_te2_text_model.weight']), 'sdxl')
        self.assertEqual(lora_family({}, ['lora_unet_down_blocks_0.weight']), 'sd15')
        self.assertIsNone(lora_family({}, []))

    def test_lora_family_tells_flux2_from_flux1(self):
        # FLUX.2 uses the same double_blocks key names as FLUX.1, so only the metadata can tell them apart.
        # AI Toolkit writes flux2, musubi-tuner flux_2_dev and Flux.2-dev, so the separators do not count.
        for name in ('flux2', 'flux_2_dev', 'flux_2_klein_4b', 'flux_2_klein_9b', 'FLUX.2', 'Flux.2-dev'):
            self.assertEqual(lora_family({'ss_base_model_version': name}, []), 'flux2', name)
        self.assertEqual(lora_family({'modelspec.architecture': 'Flux.2-dev'}, []), 'flux2')
        for name in ('flux1', 'flux-1-dev', 'Flux.1-dev'):
            self.assertEqual(lora_family({'ss_base_model_version': name, 'modelspec.architecture': name}, []), 'flux1', name)
        self.assertEqual(lora_family({}, ['diffusion_model.double_blocks.0.weight']), 'flux1')
        self.assertEqual(FAMILY_LABELS['flux2'], 'FLUX.2')
        self.assertNotIn('flux2', FAMILIES)  # Generate cannot run FLUX.2, so it offers no such base model.

    def test_the_feed_says_why_the_next_training_run_waits(self):
        self.assertEqual(wait_reason(['ComfyUI has running or queued generation jobs.']),
                         'Waiting: ComfyUI is making images. Training starts when its queue is empty.')
        self.assertIn('(+1 more)', wait_reason(['GPU workload: 1, python, 900', 'A guided training run is active.']))
        self.assertIsNone(wait_reason([]))

        class Training:
            root, lock, paused = Path('.'), __import__('threading').Lock(), False
            reason = ['ComfyUI has running or queued generation jobs.']
            start = staticmethod(lambda: None)
            logs = staticmethod(lambda run_id: [])
            list = staticmethod(lambda: [dict(id=i, status='queued', created_at=str(i), spec={'output_name': i}) for i in ('b', 'a')])

        class Downloads:
            list_jobs = staticmethod(lambda: {'jobs': []})

        app = FastAPI()
        broken = lambda: (_ for _ in ()).throw(OSError())
        app.include_router(create_activity_router(Training, Downloads, list, list, broken))
        data = TestClient(app).get('/api/activity').json()
        details = {item['run_id']: item['detail'] for item in data['items']}
        self.assertEqual(details['b'], None)
        self.assertTrue(details['a'].startswith('Waiting: ComfyUI is making images'))
        self.assertEqual(data['unavailable'], ['Image generation'])
        Training.paused = True
        data = TestClient(app).get('/api/activity').json()
        self.assertEqual({item['detail'] for item in data['items']}, {None})


if __name__ == '__main__':
    unittest.main()
