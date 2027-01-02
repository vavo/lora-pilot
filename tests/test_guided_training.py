import io
import json
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from apps.Portal.services.guided_training import GuidedTraining, FLUX_MODELS, MODEL_FILES, TRAINING_SCRIPTS
from apps.Portal.services.lora_comparison import ComparisonRequest, graph, result_images
from apps.Portal.services.training_api import create_router
from apps.Portal.services import gpu_guard, models as model_catalog


class GuidedTrainingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.models = self.root / 'models'
        self.dataset = self.root / 'datasets/1_sample'
        self.dataset.mkdir(parents=True)
        (self.dataset / 'a.png').write_bytes(b'image')
        (self.dataset / 'a.txt').write_text('a portrait')
        for _, relative in FLUX_MODELS.values():
            path = self.models / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture')
        self.ckpt = self.models / 'checkpoints/base.safetensors'
        self.ckpt.parent.mkdir()
        self.ckpt.write_bytes(b'fixture')
        self.config = self.root / 'base.toml'
        self.config.write_text(f'pretrained_model_name_or_path = "{self.ckpt}"\nvae = "{self.ckpt}"\n')
        self.resolve_dataset = Mock(return_value=self.dataset)
        self.recipe = GuidedTraining(self.root, self.models, self.resolve_dataset, lambda _: self.config, lambda _: 'base')
        self.spec = dict(dataset_name='1_sample', output_name='portrait', family='flux1', profile='quick_test')
        self.rid = 'a' * 32
        self.directory = self.root / 'config/training' / self.rid
        self.directory.mkdir(parents=True)

    def catalog(self):
        manifest = Path(__file__).resolve().parents[1] / 'config/models.manifest'
        entries = model_catalog.parse_manifest(manifest, manifest, self.models, self.root / 'config', read_only=True)
        # Small fixture weights retain real manifest identities and destinations.
        entries = [entry.model_copy(update={'expected_size_bytes': 7}) for entry in entries]
        self.recipe.model_entries = lambda: entries
        return entries

    def test_new_lora_lists_training_files_and_optional_captioner_before_dataset_exists(self):
        manifest = Path(__file__).resolve().parents[1] / 'config/models.manifest'
        entries = model_catalog.parse_manifest(manifest, manifest, self.models, self.root / 'config', read_only=True)
        bundled = manifest.parents[1] / 'apps/TrainPilot/newlora.toml'
        self.config.write_text(bundled.read_text().replace('/workspace/models', str(self.models)))
        def lookup(path):
            return model_catalog.model_name_for_expected_path(path, manifest, manifest, self.models, self.root / 'config')
        router, queue = create_router(self.root, self.models, self.resolve_dataset, lambda _: self.config,
                                     lookup, lambda: [],
                                     model_entries=lambda: entries)
        self.addCleanup(queue.close)
        app = FastAPI(); app.include_router(router)
        with TestClient(app) as client:
            url = '/api/training/model-requirements?family=sdxl&base_model='
            rows = client.get(url + 'sdxl-base').json()['items']
            self.assertEqual([(r['id'], r['size_bytes']) for r in rows], [
                ('sdxl-base', 6938078334), ('sdxl-base-0.9vae', 6938078334), ('dataset-local-captioner', 4266647442)])
            self.assertFalse(any(r['installed'] for r in rows))
            self.assertNotIn(str(self.root), str(rows))
            self.assertEqual(len(client.get(url + 'sdxl-base-0.9vae').json()['items']), 2)
            self.assertEqual(client.get(url + 'flux1-dev').status_code, 400)
            self.resolve_dataset.assert_not_called()

    def test_base_model_choices_filter_families_and_reject_unsafe_paths(self):
        entries = self.catalog()
        choices = self.recipe.base_models('sdxl')
        self.assertEqual(len(choices), 10)
        self.assertIn('realvisxl-v5', [item['id'] for item in choices])
        self.assertNotIn('sdxl-refiner', [item['id'] for item in choices])
        self.assertNotIn('juggernaut-xl-lightning', [item['id'] for item in choices])
        self.assertEqual(len(self.recipe.base_models('sd15')), 6)
        self.assertEqual([item['id'] for item in self.recipe.base_models('flux1')], ['flux1-dev'])
        for family, selected in [('sd15', 'pony-xl'), ('sdxl', 'sdxl-refiner'), ('flux1', 'flux1-fill-dev')]:
            with self.subTest(family=family, selected=selected), self.assertRaises(HTTPException):
                self.recipe.template(dict(self.spec, family=family, base_model=selected))
        entry = next(item for item in entries if item.name == 'realvisxl-v5')
        entry.subdir = '../outside'
        self.assertNotIn('realvisxl-v5', [item['id'] for item in self.recipe.base_models('sdxl')])

    def test_selected_checkpoint_download_checks_and_no_vae_dependencies(self):
        self.catalog()
        spec = dict(self.spec, family='sdxl', base_model='realvisxl-v5')
        path = Path(self.recipe.template(spec)['pretrained_model_name_or_path'])
        self.assertEqual(path.name, 'RealVisXL_V5.0_fp16.safetensors')
        self.assertEqual(self.recipe.requirements(spec)['missing'][0]['model_name'], 'realvisxl-v5')
        path.write_bytes(b'partial')
        self.assertEqual(self.recipe.requirements(spec)['missing'], [])
        path.write_bytes(b'x')
        self.assertEqual(self.recipe.requirements(spec)['missing'][0]['model_name'], 'realvisxl-v5')
        for selected in ('realistic-vision', 'realistic-vision-v6-sd15'):
            config = self.recipe.template(dict(self.spec, family='sd15', base_model=selected))
            self.assertTrue(config['vae'].endswith('/vae/vae-ft-mse/diffusion_pytorch_model.safetensors'))
            checks = self.recipe.requirements(dict(self.spec, family='sd15', base_model=selected), config)
            self.assertIn('vae', [item['key'] for item in checks['missing']])
        path.unlink()
        path.symlink_to(self.config)
        with self.assertRaises(HTTPException):
            self.recipe.template(spec)

    def test_selected_base_survives_queue_reuse_launch_and_comparison(self):
        entries = self.catalog()
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        router, queue = create_router(self.root, self.models, self.resolve_dataset, lambda _: self.config,
                                     lambda _: 'base', lambda: [], model_entries=lambda: entries)
        start = queue.start
        queue.start = lambda: start(background=False)
        self.addCleanup(queue.close)
        app = FastAPI(); app.include_router(router)
        spec = dict(self.spec, family='sdxl', base_model='pony-xl')
        path = Path(self.recipe.template(spec)['pretrained_model_name_or_path'])
        path.write_bytes(b'fixture')
        with TestClient(app) as client:
            choices = client.get('/api/training/base-models?family=sdxl').json()['models']
            self.assertTrue(next(item for item in choices if item['id'] == 'pony-xl')['installed'])
            self.assertTrue(all('path' not in item for item in choices))
            self.assertEqual(client.get('/api/training/base-models?family=unknown').status_code, 400)
            self.assertEqual(client.post('/api/training/preflight', json=spec).json()['missing'], [])
            response = client.post('/api/training/runs', json=spec)
            self.assertEqual(response.status_code, 200, response.text)
            rid = response.json()['id']
            run = queue.get(rid)
            self.assertEqual(run['spec']['base_model'], 'pony-xl')
            repeated = client.post(f'/api/training/runs/{rid}/repeat').json()
            reused = client.post('/api/training/runs', json=dict(spec, source_run_id=rid)).json()
            for identifier in (rid, repeated['id'], reused['id']):
                self.assertEqual(queue.get(identifier)['template']['pretrained_model_name_or_path'], str(path))
            changed = dict(spec, source_run_id=rid, base_model='realvisxl-v5')
            for endpoint in ('preflight', 'runs'):
                self.assertEqual(client.post('/api/training/' + endpoint, json=changed).status_code, 400)
            with patch('subprocess.Popen'):
                self.recipe.launch(run, io.BytesIO())
            effective = tomllib.loads((queue.directory(rid) / 'effective.toml').read_text())
            self.assertEqual(effective['pretrained_model_name_or_path'], str(path))
            registry = ComparisonGraphTests().registry()
            registry['CheckpointLoaderSimple']['input']['required']['ckpt_name'] = [[path.name, 'base.safetensors']]
            workflow = graph(run, ComparisonRequest(prompt='portrait'), 'trained.safetensors', registry)
            self.assertEqual(workflow['1']['inputs']['ckpt_name'], path.name)

    def checkpoint(self, path):
        header = json.dumps({'weight': {'dtype': 'U8', 'shape': [1], 'data_offsets': [0, 1]}}).encode()
        path.write_bytes(len(header).to_bytes(8, 'little') + header + b'x')

    def stopped_run(self, family='flux1'):
        run = self.recipe.prepare(dict(self.spec, family=family), self.rid, self.directory)
        run.update(id=self.rid, status='stopped')
        return run

    def state(self, output, step):
        path = output / f'portrait-step{step:08d}-state'
        path.mkdir()
        for name in ['optimizer.bin', 'scheduler.bin', 'random_states_0.pkl', 'model.safetensors']:
            (path / name).write_bytes(b'fixture')
        (path / 'train_state.json').write_text(json.dumps({'current_step': step}))
        return path

    def test_recovery_prefers_latest_complete_state_and_ignores_partial_saves(self):
        run = self.stopped_run()
        output = Path(run['output_dir'])
        saved = self.state(output, 200)
        incomplete = self.state(output, 400)
        (incomplete / 'optimizer.bin').unlink()
        self.checkpoint(output / 'portrait-step00000400.safetensors')
        recovery = self.recipe.recovery(run)
        self.assertEqual((recovery['mode'], recovery['step'], recovery['path']), ('state', 200, str(saved)))
        (saved / 'model.safetensors').unlink()
        self.assertEqual(self.recipe.recovery(run)['mode'], 'weights')

    def test_recovery_rejects_truncated_checkpoints_and_symlinked_state(self):
        run = self.stopped_run()
        output = Path(run['output_dir'])
        self.checkpoint(output / 'portrait-step00000002.safetensors')
        partial = output / 'portrait-step00000010.safetensors'
        self.checkpoint(partial)
        partial.write_bytes(partial.read_bytes()[:-1])
        state = self.state(output, 20)
        (state / 'optimizer.bin').unlink()
        (state / 'optimizer.bin').symlink_to(self.config)
        self.assertTrue(self.recipe.recovery(run)['path'].endswith('00000002.safetensors'))
        run['status'] = 'running'
        self.assertIsNone(self.recipe.recovery(run))

    def test_recovery_launch_passes_weights_or_state_for_both_families(self):
        kohya = self.root / 'kohya'
        (kohya / 'sd-scripts').mkdir(parents=True)
        (kohya / 'sd-scripts/flux_train_network.py').touch()
        run = self.stopped_run()
        checkpoint = Path(run['output_dir']) / 'portrait.safetensors'
        self.checkpoint(checkpoint)
        state = self.state(Path(run['output_dir']), 200)
        for family in ['sdxl', 'flux1']:
            for mode, source in [('weights', checkpoint), ('state', state)]:
                with self.subTest(family=family, mode=mode):
                    run['spec']['family'] = family
                    run['template'] = self.recipe.template(run['spec'])
                    run['recovery'] = dict(mode=mode, path=str(source))
                    with patch.dict('os.environ', KOHYA_ROOT=str(kohya)), patch('subprocess.Popen'):
                        self.recipe.launch(run, io.BytesIO())
                    effective = tomllib.loads((self.directory / 'effective.toml').read_text())
                    self.assertTrue(effective['save_state'])
                    self.assertEqual(effective['save_last_n_epochs_state'], 1)
                    self.assertEqual(effective['resume' if mode == 'state' else 'network_weights'], str(source))
                    if mode == 'state':
                        self.assertTrue(effective['skip_until_initial_step'])

    def test_resume_api_preserves_original_rejects_duplicates_and_changed_dataset(self):
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        router, queue = create_router(self.root, self.models, self.resolve_dataset, lambda _: self.config, lambda _: 'base', lambda: [])
        start = queue.start
        queue.start = lambda: start(background=False)
        self.addCleanup(queue.close)
        app = FastAPI(); app.include_router(router)
        with TestClient(app) as client:
            original = client.post('/api/training/runs', json=self.spec).json()
            rid = original['id']
            old = queue.get(rid); old['status'] = 'stopped'; queue.save(old)
            self.assertEqual(client.post(f'/api/training/runs/{rid}/resume').status_code, 409)
            checkpoint = Path(old['output_dir']) / 'portrait-step00000200.safetensors'
            self.checkpoint(checkpoint)
            response = client.post(f'/api/training/runs/{rid}/resume')
            self.assertEqual(response.status_code, 200, response.text)
            new = response.json()
            self.assertNotEqual(new['id'], rid)
            self.assertNotEqual(new['output_dir'], old['output_dir'])
            self.assertEqual(new['recovery']['mode'], 'weights')
            self.assertTrue(checkpoint.is_file())
            self.assertEqual(queue.get(rid)['status'], 'stopped')
            self.assertEqual(client.post(f'/api/training/runs/{rid}/resume').status_code, 409)
            queue.cancel(new['id'])
            (self.dataset / 'a.txt').write_text('different captions')
            self.assertEqual(client.post(f'/api/training/runs/{rid}/resume').status_code, 409)

    def test_new_model_profiles_launch_with_matching_weights_and_dataset_resolution(self):
        kohya = self.root / 'kohya'
        (kohya / 'sd-scripts').mkdir(parents=True)
        for family_index, family in enumerate(['sd15', 'sd35_medium', 'sd35_large'], 1):
            for _, relative in MODEL_FILES[family].values():
                path = self.models / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b'fixture')
            (kohya / 'sd-scripts' / TRAINING_SCRIPTS[family]).touch()
            for profile, steps, rank in [('quick_test', 600, 16), ('regular', 1200, 32), ('high_quality', 2400, 64)]:
                with self.subTest(family=family, profile=profile):
                    spec = dict(self.spec, family=family, profile=profile)
                    rid = f'{family_index * 10000 + steps:032x}'
                    directory = self.root / 'config/training' / rid
                    directory.mkdir()
                    run = self.recipe.prepare(spec, rid, directory)
                    run['id'] = rid
                    config = run['template']
                    self.assertEqual((config['max_train_steps'], config['network_dim']), (steps, rank))
                    self.assertEqual(config['network_module'], 'networks.lora' if family == 'sd15' else 'networks.lora_sd3')
                    self.assertNotIn('timestep_sampling', config)
                    self.assertNotIn('guidance_scale', config)
                    if family == 'sd15':
                        self.assertNotIn('cache_text_encoder_outputs', config)
                        self.assertNotIn('blocks_to_swap', config)
                    else:
                        self.assertTrue(config['cache_text_encoder_outputs'])
                        self.assertEqual(config['blocks_to_swap'], 16 if family == 'sd35_medium' else 32)
                    checkpoint = Path(run['output_dir']) / 'saved.safetensors'
                    self.checkpoint(checkpoint)
                    run['recovery'] = dict(mode='weights', path=str(checkpoint))
                    with patch.dict('os.environ', KOHYA_ROOT=str(kohya)), patch('subprocess.Popen') as launch:
                        self.recipe.launch(run, io.BytesIO())
                    self.assertEqual(launch.call_args.args[0][-3], str(kohya / 'sd-scripts' / TRAINING_SCRIPTS[family]))
                    effective = tomllib.loads((directory / 'effective.toml').read_text())
                    self.assertEqual(effective['network_weights'], str(checkpoint))
                    self.assertTrue(effective['save_state'])
                    dataset = tomllib.loads((directory / 'dataset.toml').read_text())['datasets'][0]
                    self.assertEqual(dataset['resolution'], 512 if family == 'sd15' else 1024)
                    self.assertTrue(Path(dataset['subsets'][0]['image_dir'], 'a.png').is_file())

    def test_image_family_recipes_launch_with_saved_state_and_correct_components(self):
        cases = {
            'anima': ('anima_train_network.py', 'networks.lora_anima', 1.0),
            'lumina2': ('lumina_train_network.py', 'networks.lora_lumina', 6.0),
            'hunyuan_image21': ('hunyuan_image_train_network.py', 'networks.lora_hunyuan_image', 5.0),
        }
        kohya = self.root / 'kohya/sd-scripts'
        kohya.mkdir(parents=True)
        for index, (family, (script, network, shift)) in enumerate(cases.items(), 1):
            for _, relative in MODEL_FILES[family].values():
                path = self.models / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b'fixture')
            (kohya / script).touch()
            for profile, steps, rank in [('quick_test', 600, 16), ('regular', 1200, 32), ('high_quality', 2400, 64)]:
                with self.subTest(family=family, profile=profile):
                    spec = dict(self.spec, family=family, profile=profile)
                    rid = f'{index * 10000 + steps:032x}'
                    directory = self.root / 'config/training' / rid
                    directory.mkdir()
                    run = self.recipe.prepare(spec, rid, directory)
                    run.update(id=rid, status='stopped')
                    config = run['template']
                    self.assertEqual((config['network_module'], config['discrete_flow_shift']), (network, shift))
                    self.assertEqual((config['max_train_steps'], config['network_dim']), (steps, rank))
                    self.assertEqual(config['mixed_precision'], 'bf16')
                    self.assertTrue(config['network_train_unet_only'])
                    self.assertTrue(config['cache_text_encoder_outputs_to_disk'])
                    self.assertNotIn('weighting_scheme', config)
                    state = self.state(Path(run['output_dir']), 200)
                    run['recovery'] = self.recipe.recovery(run)
                    with patch.dict('os.environ', KOHYA_ROOT=str(kohya.parent)), patch('subprocess.Popen') as launch:
                        self.recipe.launch(run, io.BytesIO())
                    self.assertEqual(launch.call_args.args[0][-3], str(kohya / script))
                    effective = tomllib.loads((directory / 'effective.toml').read_text())
                    self.assertEqual(effective['resume'], str(state))
                    self.assertTrue(effective['save_state'])
                    dataset = tomllib.loads((directory / 'dataset.toml').read_text())['datasets'][0]
                    self.assertEqual(dataset['resolution'], 1024)
                    self.assertTrue(Path(dataset['subsets'][0]['image_dir'], 'a.txt').is_file())
                    if family == 'anima':
                        self.assertTrue(config['vae_disable_cache'])
                        self.assertEqual(config['timestep_sampling'], 'sigmoid')
                    elif family == 'lumina2':
                        self.assertEqual(config['timestep_sampling'], 'nextdit_shift')
                        self.assertIn('high-quality images', config['system_prompt'])
                    else:
                        self.assertEqual(config['network_alpha'], 1)
                        self.assertEqual(config['blocks_to_swap'], 18)
                        self.assertEqual(config['attn_mode'], 'torch')

    def test_image_family_comparison_support_and_training_model_preflight(self):
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        router, queue = create_router(self.root, self.models, self.resolve_dataset, lambda _: self.config, lambda _: 'base', lambda: [])
        start = queue.start
        queue.start = lambda: start(background=False)
        self.addCleanup(queue.close)
        app = FastAPI(); app.include_router(router)
        with TestClient(app) as client:
            for family in ['anima', 'lumina2', 'hunyuan_image21']:
                spec = dict(self.spec, family=family)
                preflight = client.post('/api/training/preflight', json=spec)
                self.assertEqual(preflight.status_code, 200)
                self.assertTrue(preflight.json()['missing'])
                self.assertEqual(client.post('/api/training/runs', json=spec).status_code, 400)
                for _, relative in MODEL_FILES[family].values():
                    path = self.models / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(b'fixture')
                result = client.post('/api/training/runs', json=spec)
                self.assertEqual(result.status_code, 200, result.text)
                rid = result.json()['id']
                run = queue.get(rid)
                self.checkpoint(Path(run['output_dir']) / 'portrait.safetensors')
                run['status'] = 'succeeded'; queue.save(run)
                self.assertIsNone(client.get(f'/api/training/runs/{rid}').json()['comparison_unavailable'])
                with self.assertRaises(HTTPException):
                    graph(run, ComparisonRequest(prompt='portrait'), ['portrait.safetensors'], {})

    def test_hunyuan_swapping_is_editable_and_bounded(self):
        spec = dict(self.spec, family='hunyuan_image21', hardware={'blocks_to_swap': 19})
        with self.assertRaises(HTTPException) as error:
            self.recipe.prepare(spec, self.rid, self.directory)
        self.assertIn('18 swapped blocks', error.exception.detail)
        for _, relative in MODEL_FILES['hunyuan_image21'].values():
            path = self.models / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture')
        spec['hardware']['blocks_to_swap'] = 0
        run = self.recipe.prepare(spec, self.rid, self.directory)
        self.assertEqual(run['template']['blocks_to_swap'], 0)

    def test_guided_model_requirements_match_download_destinations(self):
        from test_models_manifest import manifest_entries, MANIFEST
        entries = manifest_entries(MANIFEST)
        for family, files in MODEL_FILES.items():
            requirements = self.recipe.requirements(dict(self.spec, family=family))
            self.assertEqual(len(requirements['items']), len(files))
            for item in requirements['items']:
                entry = entries[item['model_name']]
                filename = entry['source'].split(':', 1)[1].split('/')[-1]
                self.assertEqual(Path(item['value']), (self.models / entry['subdir'] / filename).resolve())
        checks = self.recipe.requirements(dict(self.spec, family='sd35_medium'))
        self.assertEqual({m['model_name'] for m in checks['missing']}, {'sd3.5-medium', 'sd3-clip-g'})
        with self.assertRaises(HTTPException):
            self.recipe.prepare(dict(self.spec, family='sd35_medium'), self.rid, self.directory)

    def test_new_family_saved_settings_keep_weights_and_apply_changed_profile(self):
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        router, queue = create_router(self.root, self.models, self.resolve_dataset, lambda _: self.config, lambda _: 'base', lambda: [])
        start = queue.start
        queue.start = lambda: start(background=False)
        self.addCleanup(queue.close)
        app = FastAPI(); app.include_router(router)
        with TestClient(app) as client:
            for family in ['sd15', 'sd35_medium', 'sd35_large', 'anima', 'lumina2', 'hunyuan_image21']:
                for _, relative in MODEL_FILES[family].values():
                    path = self.models / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(b'fixture')
                spec = dict(self.spec, family=family)
                original = client.post('/api/training/runs', json=spec)
                self.assertEqual(original.status_code, 200, original.text)
                saved = queue.get(original.json()['id'])
                saved['template']['learning_rate'] = 0.00002
                queue.save(saved)
                updated = client.post('/api/training/runs', json=dict(spec, source_run_id=saved['id'], profile='high_quality'))
                self.assertEqual(updated.status_code, 200, updated.text)
                config = queue.get(updated.json()['id'])['template']
                self.assertEqual(config['learning_rate'], 0.00002)
                self.assertEqual((config['max_train_steps'], config['network_dim']), (2400, 64))
                self.assertEqual(config['pretrained_model_name_or_path'], saved['template']['pretrained_model_name_or_path'])
                queue.cancel(updated.json()['id'])
                queue.cancel(saved['id'])

    def test_flux_uses_separate_reviewed_recipe_and_exact_encoders(self):
        template = self.recipe.template(self.spec)
        self.assertEqual(template['network_module'], 'networks.lora_flux')
        self.assertTrue(template['network_train_unet_only'])
        self.assertEqual(template['max_train_steps'], 600)
        self.assertEqual(template['blocks_to_swap'], 18)
        self.assertNotIn('sdxl', template)
        self.assertNotIn('shuffle_caption', template)
        self.assertEqual(self.recipe.requirements(self.spec)['missing'], [])
        (self.models / FLUX_MODELS['t5xxl'][1]).unlink()
        self.assertEqual(self.recipe.requirements(self.spec)['missing'][0]['model_name'], 'flux-t5xxl-fp16')

    def test_queued_run_keeps_template_and_detects_dataset_changes(self):
        run = self.recipe.prepare(self.spec, self.rid, self.directory)
        run['id'] = self.rid
        (self.dataset / 'a.txt').write_text('changed caption')
        with self.assertRaises(HTTPException) as error:
            self.recipe.launch(run, io.BytesIO())
        self.assertEqual(error.exception.status_code, 409)

    def test_flux_launch_uses_isolated_dataset_config_and_kohya_venv(self):
        run = self.recipe.prepare(self.spec, self.rid, self.directory)
        run['id'] = self.rid
        kohya = self.root / 'kohya'
        (kohya / 'sd-scripts').mkdir(parents=True)
        (kohya / 'sd-scripts/flux_train_network.py').touch()
        with patch.dict('os.environ', {'KOHYA_ROOT': str(kohya), 'HF_HUB_ENABLE_HF_TRANSFER': '1'}), patch('subprocess.Popen') as popen:
            self.recipe.launch(run, io.BytesIO())
        command = popen.call_args.args[0]
        self.assertEqual(command[:2], ['/opt/venvs/kohya/bin/python', '-u'])
        self.assertTrue(command[2].endswith('apps/TrainPilot/tokenizer_check.py'))
        self.assertEqual(command[3:6], ['flux1', str(self.directory / 'effective.toml'), '--'])
        self.assertEqual(command[6:8], ['/opt/venvs/kohya/bin/python', '-u'])
        self.assertIn('flux_train_network.py', command[8])
        config = tomllib.loads((self.directory / 'effective.toml').read_text())
        dataset = tomllib.loads((self.directory / 'dataset.toml').read_text())
        self.assertEqual(config['output_dir'], run['output_dir'])
        self.assertEqual(Path(config['logging_dir']).parent, self.root.resolve() / 'logs/TrainPilot')
        copied = Path(dataset['datasets'][0]['subsets'][0]['image_dir'])
        self.assertNotEqual(copied, self.dataset)
        self.assertEqual((copied / 'a.txt').read_text(), 'a portrait')
        self.assertTrue(popen.call_args.kwargs['start_new_session'])
        self.assertEqual(popen.call_args.kwargs['env']['HF_HUB_ENABLE_HF_TRANSFER'], '0')

    def test_dataset_symlinks_and_models_outside_root_are_rejected(self):
        (self.dataset / 'escape.png').symlink_to(self.config)
        with self.assertRaises(HTTPException):
            self.recipe.prepare(self.spec, self.rid, self.directory)
        with self.assertRaises(HTTPException):
            self.recipe.requirements(dict(self.spec, family='sdxl'), {'pretrained_model_name_or_path': '/etc/passwd'})

    def test_sdxl_launch_uses_private_config_and_dataset_without_changing_defaults(self):
        original = self.config.read_bytes()
        run = self.recipe.prepare(dict(self.spec, family='sdxl'), self.rid, self.directory)
        run['id'] = self.rid
        with patch('subprocess.Popen') as popen:
            self.recipe.launch(run, io.BytesIO())
        env = popen.call_args.kwargs['env']
        config = tomllib.loads(Path(env['TOML']).read_text())
        self.assertEqual(Path(env['DATASET_NAME']).resolve(), (self.directory / 'images').resolve())
        self.assertEqual(Path(config['train_data_dir']).resolve(), (self.directory / 'training-images').resolve())
        self.assertEqual(env['OUTPUT_NAME'], Path(run['output_dir']).name)
        self.assertEqual(env['PROFILE'], 'quick_test')
        self.assertEqual(self.config.read_bytes(), original)
        self.assertEqual((self.dataset / 'a.txt').read_text(), 'a portrait')

    def test_api_history_repeat_cancel_and_config_snapshot(self):
        old_check = gpu_guard.managed_conflicts
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', old_check)
        router, queue = create_router(self.root, self.models, self.resolve_dataset, lambda _: self.config, lambda _: 'base', lambda: [])
        start = queue.start
        queue.start = lambda: start(background=False)
        self.addCleanup(queue.close)
        app = FastAPI()
        app.include_router(router)
        with TestClient(app) as client:
            first = client.post('/api/training/runs', json=self.spec)
            self.assertEqual(first.status_code, 200, first.text)
            rid = first.json()['id']
            detail = client.get('/api/training/runs/' + rid).json()
            self.assertIn('networks.lora_flux', detail['config_text'])
            second = client.post(f'/api/training/runs/{rid}/repeat').json()
            self.assertNotEqual(second['id'], rid)
            self.assertNotEqual(second['output_dir'], detail['output_dir'])
            self.assertEqual(client.post(f'/api/training/runs/{rid}/cancel').json()['status'], 'cancelled')
            self.assertEqual(len(client.get('/api/training/runs').json()['runs']), 2)
            done = queue.get(second['id'])
            done['status'] = 'succeeded'
            queue.save(done)
            page = client.get('/api/training/runs?limit=1&status=cancelled').json()
            self.assertEqual((page['total'], len(page['runs'])), (1, 1))
            self.assertEqual(page['succeeded_count'], 1, 'counts every run, not the filtered page')
            self.assertEqual(client.post('/api/training/runs', json=dict(self.spec, output_name='../bad')).status_code, 422)


class ComparisonGraphTests(unittest.TestCase):
    def registry(self):
        # Node contracts from pinned ComfyUI v0.34.0. Model dropdowns are supplied at runtime.
        schemas = {
            'CheckpointLoaderSimple': dict(ckpt_name=['base.safetensors']),
            'UNETLoader': dict(unet_name=['flux1-dev.safetensors', 'anima-base-v1.0.safetensors', 'lumina_2_model_bf16.safetensors', 'hunyuanimage2.1.safetensors'], weight_dtype=['default']),
            'DualCLIPLoader': dict(clip_name1=['clip_l.safetensors', 'qwen_2.5_vl_7b.safetensors'], clip_name2=['t5xxl_fp16.safetensors', 'byt5_small_glyphxl_fp16.safetensors'], type=['flux', 'hunyuan_image']),
            'CLIPLoader': dict(clip_name=['qwen_3_06b_base.safetensors', 'gemma_2_2b_fp16.safetensors'], type=['stable_diffusion', 'lumina2']),
            'VAELoader': dict(vae_name=['ae.safetensors', 'qwen_image_vae.safetensors', 'hunyuan_image_2.1_vae_fp16.safetensors']),
            'LoraLoader': dict(model='MODEL', clip='CLIP', lora_name=['trained.safetensors'], strength_model='FLOAT', strength_clip='FLOAT'),
            'EmptyLatentImage': dict(width='INT', height='INT', batch_size='INT'),
            'EmptySD3LatentImage': dict(width='INT', height='INT', batch_size='INT'),
            'EmptyHunyuanImageLatent': dict(width='INT', height='INT', batch_size='INT'),
            'ModelSamplingAuraFlow': dict(model='MODEL', shift='FLOAT'),
            'CLIPTextEncode': dict(text='STRING', clip='CLIP'),
            'FluxGuidance': dict(conditioning='CONDITIONING', guidance='FLOAT'),
            'KSampler': dict(model='MODEL', positive='CONDITIONING', negative='CONDITIONING', latent_image='LATENT', seed='INT', steps='INT', cfg='FLOAT', sampler_name=['euler', 'euler_ancestral', 'dpmpp_2m', 'res_multistep'], scheduler=['simple', 'normal', 'karras'], denoise='FLOAT'),
            'VAEDecode': dict(samples='LATENT', vae='VAE'),
            'SaveImage': dict(images='IMAGE', filename_prefix='STRING'),
        }
        return {kind: {'input': {'required': {k: [v] for k, v in values.items()}}} for kind, values in schemas.items()}

    def run_record(self, family):
        config = {key: '/workspace/models/' + relative for key, (_, relative) in FLUX_MODELS.items()}
        if family == 'sdxl':
            config = {'pretrained_model_name_or_path': '/workspace/models/checkpoints/base.safetensors'}
        return {'id': 'a' * 32, 'spec': {'family': family}, 'template': config}

    def test_comparisons_use_same_prompt_seed_and_base_with_distinct_lora_branch(self):
        for family in ['sdxl', 'flux1']:
            with self.subTest(family=family):
                workflow = graph(self.run_record(family), ComparisonRequest(artifact='trained.safetensors', prompt='a portrait', seed=42), 'trained.safetensors', self.registry())
                self.assertEqual(workflow['13']['inputs']['seed'], workflow['23']['inputs']['seed'])
                self.assertEqual(workflow['10']['inputs']['text'], workflow['20']['inputs']['text'])
                self.assertEqual(workflow['13']['inputs']['model'], ['1', 0])
                self.assertEqual(workflow['23']['inputs']['model'], ['4', 0])
                self.assertEqual(workflow['4']['inputs']['model'], ['1', 0])
                self.assertEqual(workflow['5']['class_type'], 'EmptySD3LatentImage' if family == 'flux1' else 'EmptyLatentImage')

    def test_new_model_comparisons_match_training_components(self):
        for family in ['sd15', 'sd35_medium', 'sd35_large']:
            with self.subTest(family=family):
                run = {'id': 'a' * 32, 'spec': {'family': family}, 'template': {
                    key: '/workspace/models/' + relative for key, (_, relative) in MODEL_FILES[family].items()}}
                registry = self.registry()
                checkpoint = Path(run['template']['pretrained_model_name_or_path']).name
                registry['CheckpointLoaderSimple']['input']['required']['ckpt_name'] = [[checkpoint]]
                registry['TripleCLIPLoader'] = {'input': {'required': {
                    'clip_name1': [['clip_l.safetensors']], 'clip_name2': [['clip_g.safetensors']],
                    'clip_name3': [['t5xxl_fp16.safetensors']]}}}
                registry['ModelSamplingSD3'] = {'input': {'required': {'model': ['MODEL'], 'shift': ['FLOAT']}}}
                workflow = graph(run, ComparisonRequest(prompt='portrait', seed=7), ['trained.safetensors'], registry)
                self.assertEqual(workflow['13']['inputs']['seed'], workflow['23']['inputs']['seed'])
                self.assertEqual(workflow['4']['inputs']['model'], workflow['13']['inputs']['model'])
                self.assertEqual(workflow['5']['inputs']['width'], 512 if family == 'sd15' else 1024)
                self.assertEqual(workflow['5']['class_type'], 'EmptyLatentImage' if family == 'sd15' else 'EmptySD3LatentImage')
                if family != 'sd15':
                    self.assertEqual(workflow['2']['class_type'], 'TripleCLIPLoader')
                    self.assertEqual(workflow['4']['inputs']['model'], ['6', 0])
                    self.assertEqual(workflow['6']['inputs']['model'], ['1', 0])
                    del registry['TripleCLIPLoader']
                    with self.assertRaises(HTTPException):
                        graph(run, ComparisonRequest(prompt='portrait'), 'trained.safetensors', registry)

    def test_anima_lumina_and_hunyuan_comparisons_use_native_components(self):
        expected = {
            'anima': ('CLIPLoader', 'EmptyLatentImage', 1024, 4.0),
            'lumina2': ('CLIPLoader', 'EmptySD3LatentImage', 1024, 4.0),
            'hunyuan_image21': ('DualCLIPLoader', 'EmptyHunyuanImageLatent', 2048, 3.5),
        }
        for family, (loader, latent, size, cfg) in expected.items():
            with self.subTest(family=family):
                run = {'id': 'a' * 32, 'spec': {'family': family}, 'template': {
                    key: '/workspace/models/' + relative for key, (_, relative) in MODEL_FILES[family].items()}}
                registry = self.registry()
                registry['LoraLoader']['input']['required']['lora_name'][0].append('epoch2.safetensors')
                workflow = graph(run, ComparisonRequest(prompt='portrait', seed=17),
                                 ['trained.safetensors', 'epoch2.safetensors'], registry)
                self.assertEqual(workflow['2']['class_type'], loader)
                self.assertEqual(workflow['5']['class_type'], latent)
                self.assertEqual(workflow['5']['inputs']['width'], size)
                self.assertEqual(workflow['1']['inputs']['unet_name'], Path(run['template']['pretrained_model_name_or_path']).name)
                self.assertEqual({workflow[str(n)]['inputs']['seed'] for n in [13, 23, 33]}, {17})
                self.assertEqual({workflow[str(n)]['inputs']['cfg'] for n in [13, 23, 33]}, {cfg})
                self.assertEqual(workflow['10']['inputs']['text'], workflow['20']['inputs']['text'])
                if family == 'lumina2':
                    self.assertEqual(workflow['6']['inputs']['shift'], 6.0)
                    self.assertIn('<Prompt Start> portrait', workflow['10']['inputs']['text'])
                    self.assertEqual(workflow['4']['inputs']['model'], ['6', 0])
                if family == 'hunyuan_image21':
                    self.assertEqual(workflow['2']['inputs']['type'], 'hunyuan_image')
                    self.assertEqual(workflow['2']['inputs']['clip_name2'], 'byt5_small_glyphxl_fp16.safetensors')
                del registry[loader]
                with self.assertRaises(HTTPException):
                    graph(run, ComparisonRequest(prompt='portrait'), 'trained.safetensors', registry)

    def test_missing_nodes_or_unavailable_models_prevent_submission(self):
        registry = self.registry()
        del registry['LoraLoader']
        request = ComparisonRequest(artifact='trained.safetensors', prompt='portrait')
        with self.assertRaises(HTTPException):
            graph(self.run_record('sdxl'), request, 'trained.safetensors', registry)
        with self.assertRaises(HTTPException):
            graph(self.run_record('sdxl'), request, 'missing.safetensors', self.registry())

    def test_images_use_only_known_outputs_and_encoded_proxy_urls(self):
        images = result_images({'outputs': {'15': {'images': [{'filename': 'a & b.png', 'subfolder': 'test'}]}, '25': {'images': [{'filename': 'c.png'}]}}})
        self.assertEqual([item['label'] for item in images], ['Without LoRA', 'With LoRA'])
        self.assertIn('a+%26+b.png', images[0]['url'])
