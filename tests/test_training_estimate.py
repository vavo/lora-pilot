import os
import tempfile
import unittest
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import gpu_guard, runpod, training_estimate
from apps.Portal.services.training_api import create_router

GPU = dict(name='RTX 3090', total_mib=24576, used_mib=500)
Usage = namedtuple('Usage', 'total used free')


class EstimateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.dataset = self.root / 'datasets/1_maya'
        self.dataset.mkdir(parents=True)
        for name, caption in [('a', 'mayaxp, portrait'), ('b', 'a photo of mayaxp'), ('c', 'portrait, window light')]:
            (self.dataset / f'{name}.png').write_bytes(b'x' * 100)
            (self.dataset / f'{name}.txt').write_text(caption)
        self.addCleanup(setattr, gpu_guard, 'managed_conflicts', gpu_guard.managed_conflicts)
        router, self.queue = create_router(self.root, self.root / 'models', lambda name: self.dataset,
                                           lambda _: self.root / 'none.toml', lambda _: 'base', lambda: [])
        start = self.queue.start
        self.queue.start = lambda: start(background=False)
        self.addCleanup(self.queue.close)
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        self.body = dict(dataset_name='1_maya', output_name='maya', family='flux1', profile='regular', trigger='mayaxp')
        env = patch.dict(os.environ, {}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('RUNPOD_POD_ID', None)
        self.gpu = patch('apps.Portal.services.training_api.gpu_snapshot', return_value=GPU)
        self.gpu.start()
        self.addCleanup(self.gpu.stop)

    def past_run(self, profile='quick_test', seconds=1800, steps=600, hardware=None, gpu=GPU, status='succeeded', **extra):
        self.queue.start()
        run_id = os.urandom(16).hex()
        directory = self.queue.directory(run_id)
        directory.mkdir()
        output = self.root / 'outputs' / f'maya-{run_id}'
        output.mkdir(parents=True)
        (output / 'maya.safetensors').write_bytes(b'w' * 300)
        (output / 'maya-step00000200.safetensors').write_bytes(b'w' * 200)
        run = dict(id=run_id, created_at='2026-12-0%dT00:00:00+00:00' % (len(self.queue.list()) + 1), status=status,
                   spec=dict(family='flux1', profile=profile, output_name='maya', dataset_name='1_maya',
                             hardware=hardware or dict(train_batch_size=None, gradient_accumulation_steps=None,
                                                       network_dim=None, blocks_to_swap=None)),
                   output_dir=str(output),
                   performance=dict(gpu=gpu, samples=10, peak_device_mib=20000, elapsed_seconds=seconds,
                                    settings=dict(max_train_steps=steps)), **extra)
        self.queue.save(run)
        return run

    def estimate(self, **change):
        response = self.client.post('/api/training/estimate', json=dict(self.body, **change))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_no_past_runs_gives_no_number(self):
        data = self.estimate()
        for profile, steps in [('quick_test', 600), ('regular', 1200), ('high_quality', 2400)]:
            entry = data['presets'][profile]
            self.assertEqual(entry['steps'], steps)
            self.assertIsNone(entry['seconds'])
            self.assertIsNone(entry['cost_usd'])
            self.assertIn('No finished run', entry['reason'])

    def test_measured_run_gives_time_basis_and_scaled_presets(self):
        self.past_run('quick_test', seconds=1800, steps=600)
        data = self.estimate()
        fast, balanced, best = (data['presets'][p] for p in ('quick_test', 'regular', 'high_quality'))
        self.assertEqual(fast['seconds'], 1800)
        self.assertIn('Measured', fast['basis'])
        self.assertIn('RTX 3090', fast['basis'])
        self.assertEqual(fast['checkpoint_bytes'], 500)
        self.assertEqual(balanced['seconds'], 3600)
        self.assertEqual(best['seconds'], 7200)
        self.assertIn('Scaled', balanced['basis'])
        self.assertIsNone(fast['cost_usd'], 'not on a pod: no price, so no cost')
        self.assertIn('RunPod', fast['cost_reason'])

    def test_other_gpu_settings_or_failed_runs_are_not_evidence(self):
        self.past_run(gpu=dict(GPU, name='RTX 4090'))
        self.past_run(hardware=dict(train_batch_size=2))
        self.past_run(status='failed')
        self.past_run(recovery=dict(mode='state'))
        self.assertIsNone(self.estimate()['presets']['quick_test']['seconds'])
        # The same change in the request makes the matching run evidence again.
        self.assertEqual(self.estimate(hardware=dict(train_batch_size=2))['presets']['quick_test']['seconds'], 1800)

    def test_malformed_run_records_are_not_evidence_and_do_not_fail_the_answer(self):
        good = self.past_run()
        for broken in [dict(spec='flux1'), dict(performance='fast'), dict(performance=dict(gpu='RTX 3090', elapsed_seconds=60)),
                       dict(spec=dict(family='flux1', profile='quick_test', hardware='none')),
                       dict(performance=dict(gpu=GPU, elapsed_seconds=True, settings='x'))]:
            run = self.past_run()
            run.update(broken, created_at='2026-12-09T00:00:00+00:00')
            self.queue.save(run)
        data = self.estimate()
        self.assertEqual(data['presets']['quick_test']['seconds'], 1800)
        self.assertIn(good['spec']['output_name'], data['presets']['quick_test']['basis'])
        self.assertIn('another rank', data['presets']['regular']['basis'])

    def test_no_gpu_reading_gives_no_number(self):
        self.past_run()
        with patch('apps.Portal.services.training_api.gpu_snapshot', return_value=None):
            entry = self.estimate()['presets']['quick_test']
        self.assertIsNone(entry['seconds'])
        self.assertIn('GPU did not read', entry['reason'])

    def test_cost_uses_the_pod_price_and_a_failed_price_read_gives_no_cost(self):
        self.past_run(seconds=3600)
        with patch.object(runpod, 'pod_id', return_value='pod'), \
             patch.object(runpod.client, 'pod', return_value={'cost': 0.44}):
            data = self.estimate()
        self.assertEqual(data['hourly_usd'], 0.44)
        self.assertEqual(data['presets']['quick_test']['cost_usd'], 0.44)
        self.assertEqual(data['presets']['regular']['cost_usd'], 0.88)
        for failure in [runpod.RunpodError('unavailable', 'RunPod could not be reached.'), {'cost': None}, {'cost': 0}, {}]:
            kwargs = {'side_effect': failure} if isinstance(failure, Exception) else {'return_value': failure}
            with patch.object(runpod, 'pod_id', return_value='pod'), patch.object(runpod.client, 'pod', **kwargs):
                entry = self.estimate()['presets']['quick_test']
            self.assertEqual(entry['seconds'], 3600, 'the time stays known')
            self.assertIsNone(entry['cost_usd'], f'no cost, not $0, for {failure!r}')
            self.assertTrue(entry['cost_reason'])

    def test_failed_runs_read_gives_no_number(self):
        self.past_run()
        with patch.object(self.queue, 'list', side_effect=OSError('locked')):
            data = self.estimate()
        for entry in data['presets'].values():
            self.assertIsNone(entry['seconds'])
            self.assertIn('Past runs did not read', entry['reason'])

    def test_read_errors_log_the_details_and_answer_without_them(self):
        secret = '/workspace/private/run.json'
        self.queue.start()
        cases = [
            ('runs', patch.object(self.queue, 'list', side_effect=ValueError(f'bad record in {secret}'))),
            ('dataset', patch.object(Path, 'stat', side_effect=PermissionError(13, 'Permission denied', secret))),
            ('caption', patch.object(training_estimate, '_read_caption', side_effect=PermissionError(13, 'Permission denied', secret))),
        ]
        for name, failure in cases:
            training_estimate._TRIGGER_CACHE.clear()
            with self.subTest(name), failure, self.assertLogs('apps.Portal.services', 'ERROR') as logs:
                response = self.client.post('/api/training/estimate', json=self.body)
            self.assertEqual(response.status_code, 200)
            self.assertNotIn(secret, response.text)
            self.assertNotIn('Traceback', response.text)
            self.assertIn(secret, str(logs.records[0].exc_info[1]))
            self.assertIn('server log', response.text)

    def test_disk_blocks_only_below_the_launch_rule(self):
        self.past_run('regular', seconds=60, steps=1200)
        dataset_bytes = 3 * 100 + sum(len(p.read_text()) for p in self.dataset.glob('*.txt'))
        need = dataset_bytes + training_estimate.LAUNCH_MARGIN
        for free, block, low in [(need + 10 ** 9, False, False), (need + 100, False, True), (need - 1, True, True)]:
            with patch('shutil.disk_usage', return_value=Usage(0, 0, free)):
                disk = self.estimate()['disk']
            self.assertEqual((disk['block'], disk['low']), (block, low), free)
            self.assertEqual(disk['free_bytes'], free)
            self.assertEqual(disk['launch_bytes'], need)
            self.assertEqual(disk['checkpoint_bytes'], 500)

    def test_failed_disk_or_dataset_read_warns_and_does_not_block(self):
        with patch('shutil.disk_usage', side_effect=OSError(5, 'Input/output error')):
            disk = self.estimate()['disk']
        self.assertIsNone(disk['free_bytes'])
        self.assertFalse(disk['block'])
        self.assertIn('Input/output error', disk['error'])
        (self.dataset / 'a.png').unlink()
        (self.dataset / 'b.png').unlink()
        (self.dataset / 'c.png').unlink()
        data = self.estimate()
        self.assertFalse(data['disk']['block'])
        self.assertIn('no supported images', data['disk']['error'])
        self.assertIsNone(data['trigger']['captions'])
        self.assertIn('no supported images', data['trigger']['error'])

    def test_trigger_counts_captions_and_whole_words(self):
        trigger = self.estimate()['trigger']
        self.assertEqual((trigger['captions'], trigger['with_trigger'], trigger['starts']), (3, 2, 1))
        (self.dataset / 'c.txt').write_text('mayaxpx, MAYAXP portrait')
        self.assertEqual(self.estimate()['trigger']['with_trigger'], 3)
        self.assertIsNone(self.estimate(trigger='')['trigger'])

    def test_caption_file_is_used_without_txt_and_an_unreadable_caption_is_an_error(self):
        (self.dataset / 'c.txt').unlink()
        (self.dataset / 'c.caption').write_text('mayaxp')
        self.assertEqual(self.estimate()['trigger']['with_trigger'], 3)
        (self.dataset / 'a.txt').write_bytes(b'\xff\xfe mayaxp')
        trigger = self.estimate()['trigger']
        self.assertIsNone(trigger['with_trigger'])
        self.assertIsNone(trigger['captions'])
        self.assertIn('did not read', trigger['error'])

    def test_captions_match_the_image_in_the_same_folder(self):
        for name in 'abc':
            (self.dataset / f'{name}.png').unlink()
            (self.dataset / f'{name}.txt').unlink()
        (self.dataset / 'one').mkdir()
        (self.dataset / 'two').mkdir()
        (self.dataset / 'one/photo.png').write_bytes(b'x' * 100)
        (self.dataset / 'one/photo.txt').write_text('mayaxp, a photo')
        (self.dataset / 'one/photo.caption').write_text('no word here')  # .txt wins for this image only.
        (self.dataset / 'two/photo.png').write_bytes(b'x' * 100)
        (self.dataset / 'two/photo.caption').write_text('mayaxp portrait')
        trigger = self.estimate()['trigger']
        self.assertEqual(trigger['error'], '')
        self.assertEqual((trigger['captions'], trigger['with_trigger'], trigger['starts']), (2, 2, 2))
        (self.dataset / 'two/photo.caption').rename(self.dataset / 'two/photo.Caption')  # Launch copies it to .txt too.
        self.assertEqual(self.estimate()['trigger']['with_trigger'], 2)

    def test_sdxl_steps_come_only_from_a_past_run(self):
        data = self.estimate(family='sdxl')
        self.assertTrue(all(entry['steps'] is None for entry in data['presets'].values()))


if __name__ == '__main__':
    unittest.main()
