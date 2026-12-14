"""Breaking review of 4e4d1ef..8d1351f: POST /api/training/estimate. Each test forces one failure."""
import json
import os
import subprocess
import tempfile
import time
import unittest
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import gpu_guard, runpod, training_estimate
from apps.Portal.services.guided_training import GuidedTraining, MODEL_FILES
from apps.Portal.services.training_api import create_router
from apps.Portal.services.training_performance import recommendation

REPO = Path(__file__).resolve().parents[1]
GPU = dict(name='RTX 3090', total_mib=24576, used_mib=500)
Usage = namedtuple('Usage', 'total used free')
NO_HW = dict(train_batch_size=None, gradient_accumulation_steps=None, network_dim=None, blocks_to_swap=None)


class Base(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.dataset = self.root / 'datasets/1_maya'
        self.dataset.mkdir(parents=True)
        for name in 'abc':
            (self.dataset / f'{name}.png').write_bytes(b'x' * 100)
            (self.dataset / f'{name}.txt').write_text('mayaxp, portrait')
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        router, self.queue = create_router(self.root, self.root / 'models', lambda name: self.dataset,
                                           lambda _: self.root / 'none.toml', lambda _: 'base', lambda: [])
        start = self.queue.start
        self.queue.start = lambda: start(background=False)
        self.addCleanup(self.queue.close)
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app, raise_server_exceptions=os.environ.get("VAVO_RAISE") == "1")
        self.body = dict(dataset_name='1_maya', output_name='maya', family='flux1', profile='regular', trigger='mayaxp')
        env = patch.dict(os.environ, {}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('RUNPOD_POD_ID', None)
        gpu = patch('apps.Portal.services.training_api.gpu_snapshot', return_value=GPU)
        gpu.start()
        self.addCleanup(gpu.stop)

    def past_run(self, profile='quick_test', seconds=1800, steps=600, family='flux1', **extra):
        self.queue.start()
        run_id = os.urandom(16).hex()
        self.queue.directory(run_id).mkdir()
        output = self.root / 'outputs' / f'maya-{run_id}'
        output.mkdir(parents=True)
        (output / 'maya.safetensors').write_bytes(b'w' * 300)
        run = dict(id=run_id, created_at='2026-12-0%dT00:00:00+00:00' % (len(self.queue.list()) + 1), status='succeeded',
                   spec=dict(family=family, profile=profile, output_name='maya', dataset_name='1_maya', hardware=dict(NO_HW)),
                   output_dir=str(output),
                   performance=dict(gpu=GPU, samples=10, peak_device_mib=20000, elapsed_seconds=seconds,
                                    settings=dict(max_train_steps=steps)))
        run.update(extra)
        self.queue.save(run)
        return run

    def post(self, **change):
        return self.client.post('/api/training/estimate', json=dict(self.body, **change))


class OddRunRecords(Base):
    """A run record with odd values must not take the disk and trigger checks down with it."""

    def check_parts_survive(self, label):
        response = self.post()
        self.assertEqual(response.status_code, 200, f'{label}: {response.status_code} {response.text[:200]}')
        data = response.json()
        self.assertIsNotNone(data['disk']['free_bytes'], label)
        self.assertEqual(data['trigger']['with_trigger'], 3, label)

    def test_performance_is_a_string(self):
        self.past_run(performance='fast')
        self.check_parts_survive('performance="fast"')

    def test_performance_gpu_is_a_string(self):
        self.past_run(performance=dict(gpu='RTX 3090', elapsed_seconds=100, settings=dict(max_train_steps=600)))
        self.check_parts_survive('performance.gpu="RTX 3090"')

    def test_spec_hardware_is_a_list(self):
        self.past_run(spec=dict(family='flux1', profile='quick_test', output_name='maya', hardware=[]))
        self.check_parts_survive('spec.hardware=[]')

    def test_settings_is_a_list(self):
        self.past_run(performance=dict(gpu=GPU, elapsed_seconds=100, settings=[600]))
        self.check_parts_survive('performance.settings=[600]')

    def test_corrupt_run_json_not_an_object(self):
        self.queue.start()
        run_id = os.urandom(16).hex()
        self.queue.directory(run_id).mkdir()
        (self.queue.directory(run_id) / 'run.json').write_text('[]')
        self.check_parts_survive('run.json = []')

    def test_run_json_without_created_at(self):
        self.queue.start()
        run_id = os.urandom(16).hex()
        self.queue.directory(run_id).mkdir()
        (self.queue.directory(run_id) / 'run.json').write_text(json.dumps(dict(id=run_id, status='succeeded')))
        self.check_parts_survive('run.json without created_at')

    # Held cases: they must give no number, never 0.
    def test_odd_elapsed_values_give_no_number(self):
        for value in ['1800', -5, 0, True, 1800.5, None, float('inf') if False else 10 ** 30 * 0]:
            with self.subTest(value=value):
                for path in self.queue.root.glob('*/run.json'):
                    path.unlink()
                self.past_run(performance=dict(gpu=GPU, elapsed_seconds=value, settings=dict(max_train_steps=600)))
                data = self.post().json()
                self.assertTrue(all(e['seconds'] is None for e in data['presets'].values()), value)

    def test_odd_steps_do_not_scale(self):
        for value in ['600', -1, 0, True, None]:
            with self.subTest(value=value):
                for path in self.queue.root.glob('*/run.json'):
                    path.unlink()
                self.past_run(profile='quick_test', performance=dict(gpu=GPU, elapsed_seconds=100, settings=dict(max_train_steps=value)))
                data = self.post().json()
                self.assertEqual(data['presets']['quick_test']['seconds'], 100)
                self.assertIsNone(data['presets']['regular']['seconds'], value)

    def test_missing_spec_hardware_counts_as_no_overrides(self):
        self.past_run(spec=dict(family='flux1', profile='quick_test', output_name='maya'))
        self.assertEqual(self.post().json()['presets']['quick_test']['seconds'], 1800)
        self.assertIsNone(self.post(hardware=dict(network_dim=64)).json()['presets']['quick_test']['seconds'])

    def test_locked_run_json_gives_no_number(self):
        self.past_run()
        original = Path.read_text
        def locked(path, *a, **k):
            if path.name == 'run.json':
                raise PermissionError(13, 'Permission denied')
            return original(path, *a, **k)
        with patch.object(Path, 'read_text', locked):
            data = self.post().json()
        self.assertTrue(all(e['seconds'] is None and 'did not read' in e['reason'] for e in data['presets'].values()))
        self.assertIsNotNone(data['disk']['free_bytes'])

    def test_corrupt_run_json_gives_no_number(self):
        run = self.past_run()
        (self.queue.directory(run['id']) / 'run.json').write_text('{"id": ')
        data = self.post().json()
        self.assertTrue(all(e['seconds'] is None for e in data['presets'].values()))


class Price(Base):
    def test_runpod_timeout_gives_no_cost(self):
        self.past_run(seconds=3600)
        def boom(request):
            raise httpx.ReadTimeout('slow', request=request)
        client = runpod.RunpodClient(transport=httpx.MockTransport(boom))
        with patch.dict(os.environ, {'RUNPOD_POD_ID': 'pod1', 'RUNPOD_API_KEY': 'k'}), patch.object(runpod, 'client', client):
            data = self.post().json()
        entry = data['presets']['quick_test']
        self.assertEqual(entry['seconds'], 3600)
        self.assertIsNone(entry['cost_usd'])
        self.assertTrue(entry['cost_reason'])

    def test_malformed_prices_give_no_cost(self):
        self.past_run(seconds=3600)
        for cost in ['0.44', True, -1, float('nan'), {'usd': 1}, [0.44], None]:
            with self.subTest(cost=cost), patch.object(runpod, 'pod_id', return_value='pod'), \
                    patch.object(runpod.client, 'pod', return_value={'cost': cost}):
                response = self.post()
                self.assertEqual(response.status_code, 200)
                self.assertIsNone(response.json()['presets']['quick_test']['cost_usd'])

    def test_huge_price_does_not_break_the_answer(self):
        self.past_run(seconds=7200)
        with patch.object(runpod, 'pod_id', return_value='pod'), patch.object(runpod.client, 'pod', return_value={'cost': 1e308}):
            response = self.post()
        self.assertEqual(response.status_code, 200, f'{response.status_code} {response.text[:120]}')


class Disk(Base):
    def test_disk_usage_oserror_never_blocks(self):
        with patch('shutil.disk_usage', side_effect=PermissionError(13, 'Permission denied')):
            disk = self.post().json()['disk']
        self.assertIsNone(disk['free_bytes'])
        self.assertFalse(disk['block'])

    def test_block_matches_the_launch_rule_exactly(self):
        size = sum(p.stat().st_size for p in self.dataset.iterdir())
        for free, block in [(size + 1024 ** 3 - 1, True), (size + 1024 ** 3, False)]:
            with patch('shutil.disk_usage', return_value=Usage(0, 0, free)):
                self.assertEqual(self.post().json()['disk']['block'], block, free)

    def test_dataset_with_symlink_never_blocks(self):
        (self.dataset / 'link.png').symlink_to(self.dataset / 'a.png')
        with patch('shutil.disk_usage', return_value=Usage(0, 0, 0)):
            data = self.post().json()
        self.assertFalse(data['disk']['block'])
        self.assertIn('symlink', data['disk']['error'])
        self.assertIsNone(data['trigger']['captions'])

    def test_zero_image_dataset(self):
        for path in self.dataset.glob('*.png'):
            path.unlink()
        data = self.post().json()
        self.assertFalse(data['disk']['block'])
        self.assertIsNone(data['disk']['free_bytes'] and data['disk'].get('launch_bytes'))
        self.assertIsNone(data['trigger']['with_trigger'])

    def test_unreadable_dataset_stat_is_an_error_not_zero(self):
        original = Path.stat
        def stat(path, *a, **k):
            if path.suffix == '.png' and not k.get('follow_symlinks', True) is False and path.parent == self.dataset and 'b' in path.name:
                raise PermissionError(13, 'Permission denied')
            return original(path, *a, **k)
        with patch.object(Path, 'stat', stat):
            data = self.post().json()
        self.assertFalse(data['disk']['block'])
        self.assertIsNone(data['disk'].get('launch_bytes'))


class Trigger(Base):
    def test_unreadable_caption_is_an_error(self):
        (self.dataset / 'b.txt').chmod(0)
        self.addCleanup((self.dataset / 'b.txt').chmod, 0o644)
        if os.access(self.dataset / 'b.txt', os.R_OK):
            self.skipTest('running as root')
        trigger = self.post().json()['trigger']
        self.assertIsNone(trigger['captions'])
        self.assertIn('did not read', trigger['error'])

    def test_regex_characters_in_the_trigger(self):
        for word, caption, hit in [('c++', 'c++ style, portrait', 1), ('maya.xp', 'mayaXxp portrait', 0), ('maya.xp', 'maya.xp portrait', 1),
                                   ('[x]', '[x] portrait', 1), ('a|b', 'a portrait', 0), ('\\d', '7 portrait', 0), ('(maya', '(maya portrait', 1),
                                   ('.*', 'anything', 0)]:
            with self.subTest(word=word, caption=caption):
                for name in 'abc':
                    (self.dataset / f'{name}.txt').write_text(caption)
                response = self.post(trigger=word)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['trigger']['with_trigger'], 3 * hit)

    def test_long_trigger_from_metadata_does_not_kill_the_estimate(self):
        # loras.py takes the trigger from generation.json or modelspec.trigger_phrase (up to 100 characters).
        word = 'photo of a woman named maya in the style of an old film camera'
        response = self.post(trigger=word)
        self.assertEqual(response.status_code, 200, f'{response.status_code}: the disk and time parts are lost too')

    def test_trigger_never_blocks(self):
        for name in 'abc':
            (self.dataset / f'{name}.txt').write_text('portrait')
        data = self.post().json()
        self.assertEqual(data['trigger']['with_trigger'], 0)
        self.assertFalse(data['disk']['block'])


class Families(Base):
    """Preset steps must equal the steps guided_training.py writes for each family."""

    def test_each_family_steps_match_the_recipe(self):
        recipe = GuidedTraining(self.root, self.root / 'models', lambda n: self.dataset, lambda p: self.root / 'x.toml', lambda p: 'm')
        for family in ['flux1', 'sd15', 'sd35_medium', 'sd35_large', 'anima', 'lumina2', 'hunyuan_image21']:
            for profile in ['quick_test', 'regular', 'high_quality']:
                with self.subTest(family=family, profile=profile):
                    template = recipe.template(dict(family=family, profile=profile, base_model=''))
                    self.assertEqual(training_estimate.preset_steps(family, profile), template['max_train_steps'])
        self.assertEqual(set(MODEL_FILES) | {'sdxl'}, {'sdxl', 'flux1', 'sd15', 'sd35_medium', 'sd35_large', 'anima', 'lumina2', 'hunyuan_image21'})

    def trainpilot_steps(self, profile, images, batch, ga, max_epochs, train_steps):
        """The step count trainpilot.sh writes for an SDXL run (helpers.sh math)."""
        script = f'''source {REPO}/apps/TrainPilot/helpers.sh
MAX_REPEATS_CAP=${{MAX_REPEATS_CAP:-100}}
steps={train_steps}; (( {images} > 80 )) && steps=$((steps + steps / 3))
reps=$(compute_repeats {profile} {images})
read -r _a _b cap < <(epoch_caps {images} "$reps" {batch} {ga} {max_epochs})
(( steps > cap )) && steps=$cap
echo $steps'''
        return int(subprocess.run(['bash', '-c', script], capture_output=True, text=True, check=True).stdout.split()[-1])

    def test_sdxl_measured_time_on_a_small_dataset_is_not_reused_for_a_big_one(self):
        # A past SDXL Fast run on 10 images: trainpilot clamps it to the epoch cap.
        small = self.trainpilot_steps('quick_test', 10, 1, 2, 12, 600)
        self.past_run('quick_test', seconds=300, steps=small, family='sdxl')
        # The new dataset has 200 images.
        for i in range(200):
            (self.dataset / f'img{i:03}.png').write_bytes(b'x')
        big = self.trainpilot_steps('quick_test', 203, 1, 2, 12, 600)
        entry = self.post(family='sdxl', profile='quick_test').json()['presets']['quick_test']
        self.assertTrue(entry['seconds'] is None or entry['steps'] == big,
                        f'estimate shows {entry["seconds"]} s for {entry["steps"]} steps; the run trains {big} steps')


class AdvancedDefaults(unittest.TestCase):
    """The fold shows the GPU suggestion only as a placeholder. A typed value always reaches the run,
    also when it equals the suggestion, because the preset default can differ (SDXL batch, FLUX blocks)."""

    def test_a_suggestion_differs_from_the_preset_so_the_ui_never_drops_a_typed_value(self):
        gpu = dict(name='GPU', total_mib=49152, used_mib=0)
        recipe = GuidedTraining('/tmp', '/tmp', lambda n: None, lambda p: None, lambda p: 'm')
        suggested = recommendation('flux1', 'regular', [], gpu)['settings']['blocks_to_swap']
        self.assertNotEqual(suggested, recipe.template(dict(family='flux1', profile='regular', base_model=''))['blocks_to_swap'])
        logic = (Path(__file__).resolve().parents[1] / 'apps/Portal/static/js/lora-flow-logic.js').read_text()
        self.assertIn('function hardwareBody(family, edits) {', logic)


class BigDataset(Base):
    def test_estimate_time_for_a_big_dataset(self):
        for i in range(2000):
            (self.dataset / f'i{i:04}.png').write_bytes(b'x')
            (self.dataset / f'i{i:04}.txt').write_text('mayaxp, portrait, window light')
        self.post()
        # An unchanged dataset is not read again: the caption count comes from the cache.
        with patch('pathlib.Path.read_text', side_effect=AssertionError('caption read again')):
            response = self.post()
        self.assertEqual(response.json()['trigger']['captions'], 2003)
        # A changed caption is read again.
        (self.dataset / 'i0000.txt').write_text('portrait only, a longer caption now')
        self.assertEqual(self.post().json()['trigger']['with_trigger'], 2002)


if __name__ == '__main__':
    unittest.main()
