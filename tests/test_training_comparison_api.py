import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from apps.Portal.services import gpu_guard
from apps.Portal.services.training_api import create_router
import test_guided_training
from test_lora_conversion import converter_environment, checkpoint
from comfy_queue_shapes import job as comfy_job, malformed_queues


class TrainingComparisonApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.models = self.root / 'separate-model-library'
        base = self.models / 'checkpoints/base.safetensors'
        base.parent.mkdir(parents=True)
        base.write_bytes(b'base fixture')
        dataset = self.root / 'datasets/1_example'
        dataset.mkdir(parents=True)
        (dataset / 'a.png').write_bytes(b'image fixture')
        self.config = self.root / 'base.toml'
        self.config.write_text(f'pretrained_model_name_or_path = "{base}"\nvae = "{base}"\n')
        self.spec = dict(dataset_name='1_example', output_name='example', family='sdxl', profile='regular')
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        self.legacy_conflicts = Mock(return_value=[])
        router, self.queue = create_router(self.root, self.models, lambda _: dataset,
            lambda _: self.config, lambda _: 'base', self.legacy_conflicts)
        start = self.queue.start
        self.queue.start = lambda: start(background=False)
        self.addCleanup(self.queue.close)
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.run = self.client.post('/api/training/runs', json=self.spec).json()
        self.run = self.queue.get(self.run['id'])
        self.run['status'] = 'succeeded'
        self.queue.save(self.run)
        self.artifact = Path(self.run['output_dir']) / 'example.safetensors'
        self.artifact.write_bytes(b'lora fixture')
        self.prefix = '/api/training/runs/' + self.run['id']
        self.request = dict(artifact=self.artifact.name, prompt='portrait of example_person', seed=42)
        self.registry = test_guided_training.ComparisonGraphTests().registry()
        self.library_name = f'ControlPilot/{self.run["id"]}/{self.artifact.name}'
        self.registry['LoraLoader']['input']['required']['lora_name'] = [[self.library_name]]

    def test_checkpoint_download_is_contained_and_refuses_active_runs(self):
        response = self.client.get(self.prefix + '/artifacts/' + self.artifact.name)
        self.assertEqual(response.content, b'lora fixture')
        self.assertIn('attachment;', response.headers['content-disposition'])
        outside = self.root / 'outside.safetensors'
        outside.write_bytes(b'private')
        (self.artifact.parent / 'link.safetensors').symlink_to(outside)
        self.assertEqual(self.client.get(self.prefix + '/artifacts/link.safetensors').status_code, 404)
        self.assertEqual(self.client.get(self.prefix + '/artifacts/%2E%2E%2Foutside.safetensors').status_code, 404)
        self.run['status'] = 'running'
        self.queue.save(self.run)
        self.assertEqual(self.client.get(self.prefix + '/artifacts/' + self.artifact.name).status_code, 409)

    def test_history_search_filters_and_pagination_include_older_runs(self):
        for index in range(105):
            run = dict(self.run, id=f'{index:032x}', spec=dict(self.spec, output_name=f'portrait-{index}', family='flux1'))
            directory = self.queue.directory(run['id'])
            directory.mkdir(exist_ok=True)
            self.queue.save(run)
        result = self.client.get('/api/training/runs?search=portrait&family=flux1&status=succeeded&offset=100').json()
        self.assertEqual(result['total'], 105)
        self.assertEqual(len(result['runs']), 5)
        self.assertEqual(self.client.get('/api/training/runs?search=not-found').json()['total'], 0)
        self.assertEqual(self.client.get('/api/training/runs?offset=-1').status_code, 422)

    def test_library_copy_keeps_originals_and_refuses_collisions(self):
        result = self.client.post(self.prefix + '/library')
        self.assertEqual(result.status_code, 200, result.text)
        target = self.models / 'loras' / self.library_name
        self.assertEqual(target.read_bytes(), self.artifact.read_bytes())
        self.assertTrue(self.artifact.exists())
        detail = self.client.get(self.prefix).json()
        self.assertEqual(detail['library_destination'], str(target.parent))
        self.assertEqual(self.client.post(self.prefix + '/library').status_code, 200)
        target.write_bytes(b'user-edited copy')
        self.assertEqual(self.client.post(self.prefix + '/library').status_code, 409)
        self.assertEqual(target.read_bytes(), b'user-edited copy')

    def test_existing_partial_file_is_not_deleted(self):
        partial = self.models / 'loras' / (self.library_name + '.partial')
        partial.parent.mkdir(parents=True)
        partial.write_bytes(b'incomplete user copy')
        self.assertEqual(self.client.post(self.prefix + '/library').status_code, 409)
        self.assertEqual(partial.read_bytes(), b'incomplete user copy')

    def test_move_keeps_downloads_comparisons_and_history_available(self):
        with patch('apps.Portal.services.training_api.comfy', return_value=self.registry):
            response = self.client.post(self.prefix + '/library', json={'action': 'move'})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertFalse(self.artifact.exists())
            detail = self.client.get(self.prefix).json()
            self.assertEqual(detail['artifacts'][0]['name'], self.artifact.name)
            self.assertFalse(detail['artifacts'][0]['in_output'])
            self.assertEqual(self.client.get(self.prefix + '/artifacts/' + self.artifact.name).content, b'lora fixture')
            self.assertEqual(self.client.post(self.prefix + '/comparison/prepare', json=self.request).status_code, 200)
            self.assertEqual(self.client.post(self.prefix + '/library', json={'action': 'move'}).status_code, 200)

    def test_move_does_not_remove_any_original_when_a_destination_conflicts(self):
        second = self.artifact.with_name('example-000001.safetensors')
        second.write_bytes(b'epoch')
        target = self.models / 'loras' / self.library_name
        target.parent.mkdir(parents=True)
        target.write_bytes(b'keep user file')
        response = self.client.post(self.prefix + '/library', json={'action': 'move'})
        self.assertEqual(response.status_code, 409)
        self.assertTrue(second.exists())
        self.assertTrue(self.artifact.exists())
        self.assertEqual(target.read_bytes(), b'keep user file')

    def test_moved_library_symlink_is_not_served_or_used_for_comparison(self):
        self.client.post(self.prefix + '/library', json={'action': 'move'})
        target = self.models / 'loras' / self.library_name
        target.unlink()
        target.symlink_to(self.config)
        self.assertEqual(self.client.get(self.prefix + '/artifacts/' + self.artifact.name).status_code, 404)
        self.assertEqual(self.client.post(self.prefix + '/comparison/prepare', json=self.request).status_code, 400)

    def test_all_checkpoints_have_independent_branches_and_labeled_ordered_results(self):
        names = ['example-000010.safetensors', 'example-000002.safetensors', self.artifact.name]
        for name in names[:-1]:
            self.artifact.with_name(name).write_bytes(name.encode())
        library = [f'ControlPilot/{self.run["id"]}/{name}' for name in names]
        self.registry['LoraLoader']['input']['required']['lora_name'] = [library]
        request = dict(prompt='portrait', seed=123, all_checkpoints=True)
        def remote(method, path, **kwargs):
            if path == 'object_info':
                return self.registry
            self.workflow = kwargs['json']['prompt']
            return {'prompt_id': 'grid'}
        with patch('apps.Portal.services.training_api.comfy', side_effect=remote):
            response = self.client.post(self.prefix + '/comparison', json=request)
        self.assertEqual(response.status_code, 200, response.text)
        loaders = [node for node in self.workflow.values() if node['class_type'] == 'LoraLoader']
        self.assertEqual([node['inputs']['lora_name'] for node in loaders], [library[1], library[0], library[2]])
        for node in loaders:
            self.assertEqual(node['inputs']['model'], ['1', 0])
        samplers = [node for node in self.workflow.values() if node['class_type'] == 'KSampler']
        self.assertEqual(len(samplers), 4)
        self.assertEqual({node['inputs']['seed'] for node in samplers}, {123})
        outputs = {key: {'images': [{'filename': key + '.png'}]} for key in ('15', '25', '35', '45')}
        history = {'grid': {'status': {'completed': True}, 'outputs': outputs}}
        with patch('apps.Portal.services.training_api.comfy', return_value=history):
            result = self.client.get(self.prefix + '/comparison').json()
        self.assertEqual(result['status'], 'succeeded')
        self.assertEqual([image['label'] for image in result['images']],
                         ['Without LoRA', names[1], names[0], names[2]])

    def test_comparison_rejects_traversal_and_symlinked_artifacts(self):
        secret = self.root / 'outside.safetensors'
        secret.write_bytes(b'outside the run')
        (self.artifact.parent / 'linked.safetensors').symlink_to(secret)
        with patch('apps.Portal.services.training_api.comfy') as remote:
            for name in ('../outside.safetensors', str(secret), 'linked.safetensors'):
                response = self.client.post(self.prefix + '/comparison/prepare', json=dict(self.request, artifact=name))
                self.assertEqual(response.status_code, 400, response.text)
            remote.assert_not_called()
        self.assertEqual(secret.read_bytes(), b'outside the run')

    def test_new_families_prepare_native_grids_and_keep_training_checkpoints(self):
        environment = converter_environment(self.root)
        names = ['example-step00000400.safetensors', 'example-step00000200.safetensors', 'example.safetensors']
        for name in names:
            checkpoint(self.artifact.parent / name)
        before = {name: (self.artifact.parent / name).read_bytes() for name in names}
        for family in ['anima', 'lumina2', 'hunyuan_image21']:
            self.run['spec']['family'] = family
            self.run['template'] = {key: str(self.models / relative)
                                    for key, (_, relative) in test_guided_training.MODEL_FILES[family].items()}
            self.queue.save(self.run)
            def remote(method, path, **kwargs):
                if path == 'object_info':
                    self.registry['LoraLoader']['input']['required']['lora_name'][0] = [
                        path.relative_to(self.models / 'loras').as_posix()
                        for path in (self.models / 'loras').rglob('*.safetensors')]
                    return self.registry
                self.workflow = kwargs['json']['prompt']
                return {'prompt_id': 'family-grid'}
            with patch.dict('os.environ', environment), patch('apps.Portal.services.training_api.comfy', side_effect=remote):
                response = self.client.post(self.prefix + '/comparison/prepare',
                                            json=dict(prompt='portrait', seed=123, all_checkpoints=True))
            self.assertEqual(response.status_code, 200, response.text)
            workflow = response.json()['workflow']
            self.assertEqual([node['_meta']['title'] for node in workflow.values() if node['class_type'] == 'SaveImage'],
                             ['Without LoRA', names[1], names[0], names[2]])
            loras = [node['inputs']['lora_name'] for node in workflow.values() if node['class_type'] == 'LoraLoader']
            self.assertEqual(all('/comfy/' in name for name in loras), family != 'lumina2')
            self.assertIsNone(self.client.get(self.prefix).json()['comparison_unavailable'])
        self.assertEqual(before, {name: (self.artifact.parent / name).read_bytes() for name in names})

    def test_generation_persists_results_and_rejects_duplicate_submission(self):
        def comfy(method, path, **kwargs):
            if path == 'object_info':
                return self.registry
            if path == 'prompt':
                self.assertEqual(kwargs['json']['prompt']['13']['inputs']['seed'], 42)
                return {'prompt_id': 'job-1'}
            if path == 'history/job-1':
                return {}
            return {'queue_running': [], 'queue_pending': [[0, 'job-1', {}, {}, []]]}
        with patch('apps.Portal.services.training_api.comfy', side_effect=comfy):
            result = self.client.post(self.prefix + '/comparison', json=self.request)
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(result.json()['status'], 'queued')
            self.assertEqual(self.client.post(self.prefix + '/comparison', json=self.request).status_code, 409)
            self.assertEqual(self.client.get(self.prefix + '/comparison/workflow').status_code, 200)
        history = {'job-1': {'status': {'completed': True}, 'outputs': {
            '15': {'images': [{'filename': 'before.png'}]}, '25': {'images': [{'filename': 'after.png'}]}}}}
        with patch('apps.Portal.services.training_api.comfy', return_value=history) as remote:
            result = self.client.get(self.prefix + '/comparison').json()
            self.assertEqual(result['status'], 'succeeded')
            self.assertEqual(len(result['images']), 2)
            self.client.get(self.prefix + '/comparison')
            remote.assert_called_once()

    def test_unconfirmed_submission_requires_explicit_reset_with_empty_queue(self):
        def comfy(method, path, **kwargs):
            if path == 'object_info':
                return self.registry
            raise HTTPException(503, 'Connection lost after submission')
        with patch('apps.Portal.services.training_api.comfy', side_effect=comfy):
            self.assertEqual(self.client.post(self.prefix + '/comparison', json=self.request).status_code, 503)
            self.assertEqual(self.client.get(self.prefix + '/comparison').json()['status'], 'unknown')
            self.assertEqual(self.client.post(self.prefix + '/comparison', json=self.request).status_code, 409)
        with patch('apps.Portal.services.training_api.comfy', return_value={'queue_running': [[0, 'job-1', {}, {}, []]], 'queue_pending': []}):
            self.assertEqual(self.client.post(self.prefix + '/comparison/reset').status_code, 409)
        with patch('apps.Portal.services.training_api.comfy', return_value={'queue_running': [], 'queue_pending': []}):
            self.assertEqual(self.client.post(self.prefix + '/comparison/reset').json()['status'], 'none')

    def queued_comparison(self):
        path = self.queue.directory(self.run['id']) / 'comparison.json'
        path.write_text(json.dumps({'status': 'queued', 'prompt_id': 'job-1', 'images': [], 'outputs': []}))
        return path

    def test_malformed_or_slow_queue_keeps_a_queued_comparison_and_blocks_reset(self):
        path = self.queued_comparison()
        answers = list(malformed_queues()) + [HTTPException(503, 'ComfyUI is unavailable')]
        for bad in answers:
            def comfy(method, path, **kwargs):
                if path.startswith('history/'):
                    return {}
                if isinstance(bad, Exception):
                    raise bad
                return bad
            with patch('apps.Portal.services.training_api.comfy', side_effect=comfy):
                self.assertEqual(self.client.get(self.prefix + '/comparison').status_code, 503, bad)
                self.assertEqual(self.client.post(self.prefix + '/comparison', json=self.request).status_code, 503, bad)
                self.assertEqual(self.client.post(self.prefix + '/comparison/reset').status_code, 503, bad)
            self.assertEqual(json.loads(path.read_text())['status'], 'queued', bad)
        good = {'queue_running': [], 'queue_pending': [comfy_job('job-1')]}
        with patch('apps.Portal.services.training_api.comfy', side_effect=lambda m, p, **k: {} if p.startswith('history/') else good):
            self.assertEqual(self.client.get(self.prefix + '/comparison').json()['status'], 'queued')
            self.assertEqual(self.client.post(self.prefix + '/comparison/reset').status_code, 409)

    def test_comparison_can_generate_during_managed_training(self):
        self.queue.proc = Mock()
        self.queue.proc.poll.return_value = None
        self.addCleanup(setattr, self.queue, 'proc', None)
        def remote(method, path, **kwargs):
            return self.registry if path == 'object_info' else {'prompt_id': 'concurrent'}
        with patch('apps.Portal.services.training_api.comfy', side_effect=remote):
            result = self.client.post(self.prefix + '/comparison', json=self.request)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()['prompt_id'], 'concurrent')

    def test_gpu_occupancy_is_advisory_and_does_not_block_serial_dispatch(self):
        warnings = ['GPU workload: 12, python, 32986', 'ComfyUI has running or queued generation jobs.']
        process = Mock(pid=99999999)
        process.poll.return_value = None
        with patch.object(gpu_guard, 'conflicts', return_value=warnings), patch.object(self.queue, 'launch', return_value=process) as launch:
            preflight = self.client.post('/api/training/preflight', json=self.spec).json()
            self.assertEqual(preflight['conflicts'], [])
            self.assertEqual(preflight['warnings'], warnings)
            first = self.client.post('/api/training/runs', json=self.spec).json()
            second = self.client.post('/api/training/runs', json=self.spec).json()
            self.queue.tick()
            self.queue.tick()
            self.assertEqual(self.queue.get(first['id'])['status'], 'running')
            self.assertEqual(self.queue.get(second['id'])['status'], 'queued')
            launch.assert_called_once()
            preflight = self.client.post('/api/training/preflight', json=self.spec).json()
            self.assertEqual(preflight['conflicts'], ['A guided training run is active.'])
            self.assertEqual(preflight['warnings'], warnings)

    def test_managed_trainer_still_blocks_dispatch(self):
        run = self.client.post('/api/training/runs', json=self.spec).json()
        self.legacy_conflicts.return_value = ['Diffusion Pipe training is active.']
        with patch.object(self.queue, 'launch') as launch:
            self.queue.tick()
            launch.assert_not_called()
            self.assertEqual(self.queue.get(run['id'])['status'], 'queued')

    def test_sdxl_use_settings_and_repeat_keep_saved_configuration(self):
        original = self.config.read_text()
        self.config.write_text('invalid changed defaults')
        saved = self.client.post('/api/training/runs', json=dict(self.spec, source_run_id=self.run['id']))
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(self.client.get('/api/training/runs/' + saved.json()['id']).json()['config_text'], original)
        self.assertEqual(self.client.post(self.prefix + '/repeat').status_code, 200)
        mismatch = self.client.post('/api/training/runs', json=dict(self.spec, family='flux1', source_run_id=self.run['id']))
        self.assertEqual(mismatch.status_code, 400)


class GpuGuardTests(unittest.TestCase):
    def test_gpu_processes_and_comfy_jobs_are_reported_for_warnings_and_cleanup(self):
        response = Mock()
        response.json.return_value = {'queue_running': [[0, 'generation', {}, {}, []]], 'queue_pending': []}
        with patch('subprocess.run', return_value=Mock(returncode=0, stdout='12, python, 4096\n')), patch('httpx.Client') as client:
            client.return_value.__enter__.return_value.get.return_value = response
            reasons = gpu_guard.conflicts()
        self.assertTrue(any('4096' in reason for reason in reasons))
        self.assertTrue(any('ComfyUI' in reason for reason in reasons))

    def test_unknown_gpu_is_reported_but_stopped_comfy_and_empty_gpu_are_not(self):
        with patch('subprocess.run', return_value=Mock(returncode=0, stdout='')) as gpu, patch('httpx.Client') as client:
            client.return_value.__enter__.return_value.get.side_effect = httpx.ConnectError('stopped')
            self.assertEqual(gpu_guard.conflicts(), [])
            gpu.side_effect = subprocess.TimeoutExpired('nvidia-smi', 5)
            self.assertTrue(gpu_guard.conflicts())

    def test_malformed_or_slow_comfy_queue_is_reported_as_unavailable(self):
        def reasons(answer):
            response = Mock()
            if isinstance(answer, Exception):
                response.raise_for_status.side_effect = answer
            response.json.return_value = answer
            with patch('subprocess.run', return_value=Mock(returncode=0, stdout='')), patch('httpx.Client') as client:
                client.return_value.__enter__.return_value.get.return_value = response
                return gpu_guard.conflicts()
        for bad in list(malformed_queues()) + [httpx.ReadTimeout('slow')]:
            self.assertEqual(reasons(bad), ['ComfyUI queue status unavailable. Check Services.'], bad)
        self.assertEqual(reasons({'queue_running': [], 'queue_pending': []}), [])
        self.assertEqual(reasons({'queue_running': [], 'queue_pending': [comfy_job('p')]}),
                         ['ComfyUI has running or queued generation jobs.'])
        self.assertEqual(reasons(httpx.ConnectError('stopped')), [])
