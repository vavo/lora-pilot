"""First run: captions started while the dataset setup still downloads the local captioner (v6 audit F4).

The answer names the download in words, never the raw catalog id, and no caption worker starts.
"""
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from apps.Portal import app as portal
from apps.Portal.services import tagpilot_local
from apps.Portal.services.dataset_builder import create_router


def png():
    output = io.BytesIO()
    Image.new('RGB', (64, 64), 'red').save(output, 'PNG')
    return output.getvalue()


class FirstRunCaptionerTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(portal.app)
        self.addCleanup(self.client.close)
        for name, value in [('model_ready', Mock(return_value=False))]:
            patcher = patch.object(tagpilot_local, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.worker = patch.object(tagpilot_local.subprocess, 'run')
        self.run_worker = self.worker.start()
        self.addCleanup(self.worker.stop)

    def caption(self, provider='local'):
        return self.client.post('/api/tagpilot/generate', data={'provider': provider, 'mode': 'caption'},
                                files={'image': ('a.png', png(), 'image/png')})

    def test_captions_wait_while_the_captioner_downloads(self):
        for state, pct, part in (('running', 40, '(40% done)'), ('queued', None, 'still downloading.')):
            with patch.object(portal._model_downloads, 'status', return_value={'state': state, 'progress_pct': pct}):
                response = self.caption()
            self.assertEqual(response.status_code, 409, response.text)
            detail = response.json()['detail']
            self.assertIn('captioner (Qwen3-VL) is still downloading', detail)
            self.assertIn(part, detail)
            self.assertNotIn('dataset-local-captioner', detail)
        self.run_worker.assert_not_called()

    def test_captions_wait_while_a_build_setup_has_the_captioner_still_to_download(self):
        # The setup downloads one model at a time: the captioner waits in its list, with no pull job yet.
        with patch.object(portal._model_downloads, 'status', return_value={'state': 'idle'}), \
             patch.object(portal._dataset_builder, 'setup_row', return_value={'id': 'dataset-local-captioner', 'state': 'waiting'}):
            response = self.caption()
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn('with the other image models', response.json()['detail'])
        self.run_worker.assert_not_called()

    def test_no_download_says_it_is_not_installed_in_words(self):
        with patch.object(portal._model_downloads, 'status', return_value={'state': 'idle'}), \
             patch.object(portal._dataset_builder, 'setup_row', return_value=None):
            response = self.caption()
        self.assertEqual(response.status_code, 400, response.text)
        self.assertTrue(response.json()['detail'].startswith('The local captioner (Qwen3-VL) is not installed.'))

    def test_a_failed_download_is_not_reported_as_downloading(self):
        with patch.object(portal._model_downloads, 'status', return_value={'state': 'error', 'progress_pct': 40}), \
             patch.object(portal._dataset_builder, 'setup_row', return_value=None):
            response = self.caption()
        self.assertEqual(response.status_code, 400)
        self.assertNotIn('downloading', response.json()['detail'])

    def test_the_captions_stage_reads_the_download_state(self):
        with patch.object(portal._model_downloads, 'status', return_value={'state': 'running', 'progress_pct': 100}):
            answer = self.client.get('/api/tagpilot/captioner').json()
        self.assertTrue(answer['downloading'])
        self.assertNotIn('100%', answer['text'])  # A pull at 100% still writes its files: no "100% done" while it runs.
        with patch.object(portal._model_downloads, 'status', return_value={'state': 'done'}), \
             patch.object(portal._dataset_builder, 'setup_row', return_value=None):
            self.assertEqual(self.client.get('/api/tagpilot/captioner').json(), {'installed': False, 'downloading': False, 'text': ''})
        with patch.object(tagpilot_local, 'model_ready', return_value=True), \
             patch.object(portal._model_downloads, 'status', return_value={'state': 'running'}):
            self.assertFalse(self.client.get('/api/tagpilot/captioner').json()['downloading'])

    def test_an_unreadable_models_folder_is_an_error_not_a_500(self):
        with patch.object(tagpilot_local, 'model_ready', side_effect=PermissionError(13, 'Permission denied')):
            for response in (self.client.get('/api/tagpilot/captioner'), self.caption()):
                self.assertEqual(response.status_code, 503, response.text)
                self.assertIn('could not be read', response.json()['detail'])
        self.run_worker.assert_not_called()

    def test_other_providers_are_not_held(self):
        with patch.object(portal._model_downloads, 'status', return_value={'state': 'running'}) as status:
            response = self.caption('openai')
        status.assert_not_called()
        self.assertNotEqual(response.status_code, 409)


class SetupRowsTests(unittest.TestCase):
    """The build's setup keeps one row per model, with its size and state (v6 audit F5)."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.downloads = Mock()
        router, self.builder = create_router(self.root, self.root / 'models', downloads=self.downloads)
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        for target, kwargs in ((self.builder, dict(attribute='require_ready')),):
            patcher = patch.object(target, kwargs['attribute'])
            patcher.start()
            self.addCleanup(patcher.stop)
        capacity = patch('apps.Portal.services.dataset_builder.shutil.disk_usage', return_value=Mock(free=64 * 1024 ** 3))
        capacity.start()
        self.addCleanup(capacity.stop)

    def start(self, missing):
        patcher = patch.object(self.builder, 'missing_models', return_value=missing)
        patcher.start()
        self.addCleanup(patcher.stop)
        response = self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(
            dict(name='portrait', trigger='ohwx', source='prompt', count=30, prompt='An orange robot'))})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()['id']

    def test_rows_name_each_model_and_end_done(self):
        self.downloads.start.return_value = {'state': 'done'}
        with patch.object(self.builder, 'generate'):
            job_id = self.start(['realvisxl-v5', 'dataset-local-captioner'])
            self.builder.thread.join(3)
        rows = self.builder.read(job_id)['setup']
        self.assertEqual([(r['id'], r['name'], r['state'], r['pct']) for r in rows],
                         [('realvisxl-v5', 'RealVisXL V5', 'done', 100), ('dataset-local-captioner', 'Qwen3-VL captioner', 'done', 100)])
        self.assertEqual(rows[1]['bytes'], 4266647442)

    def test_a_failed_download_marks_its_row_and_names_the_model(self):
        self.downloads.start.side_effect = [{'state': 'done'}, {'state': 'error'}]
        job_id = self.start(['realvisxl-v5', 'dataset-local-captioner'])
        self.builder.thread.join(3)
        job = self.builder.read(job_id)
        self.assertEqual([r['state'] for r in job['setup']], ['done', 'failed'])
        self.assertEqual(job['status'], 'failed')
        self.assertIn('Qwen3-VL captioner', job['message'])
        self.assertNotIn('dataset-local-captioner', job['message'])

    def test_progress_is_saved_and_the_captioner_row_is_waiting_meanwhile(self):
        release = threading.Event()
        polls = iter([{'state': 'running', 'progress_pct': 30}] * 3)
        def status(name):
            if release.is_set():
                return {'state': 'done', 'progress_pct': 100}
            return next(polls, {'state': 'running', 'progress_pct': 30})
        self.downloads.start.return_value = {'state': 'running', 'progress_pct': 0}
        self.downloads.status.side_effect = status
        with patch.object(self.builder, 'generate'):
            job_id = self.start(['realvisxl-v5', 'dataset-local-captioner'])
            for _ in range(50):
                rows = self.builder.read(job_id).get('setup') or []
                if rows and rows[0]['pct'] == 30:
                    break
                threading.Event().wait(0.1)
            self.assertEqual((rows[0]['state'], rows[0]['pct']), ('running', 30))
            self.assertEqual(self.builder.setup_row('dataset-local-captioner')['state'], 'waiting')
            release.set()
            self.builder.thread.join(5)
        self.assertIsNone(self.builder.setup_row('dataset-local-captioner'))

    def test_a_pause_keeps_the_rows_and_a_resume_lists_only_what_is_missing(self):
        self.downloads.start.side_effect = [{'state': 'done'}, {'state': 'running'}]
        self.downloads.status.return_value = {'state': 'running'}
        job_id = self.start(['realvisxl-v5', 'dataset-local-captioner'])
        for _ in range(50):
            if self.downloads.status.called:
                break
            threading.Event().wait(0.05)
        self.client.post(f'/api/dataset-builder/jobs/{job_id}/pause')
        self.builder.thread.join(3)
        job = self.builder.read(job_id)
        self.assertEqual(job['status'], 'paused')
        self.assertEqual([r['state'] for r in job['setup']], ['done', 'waiting'])
        self.downloads.start.side_effect = None
        self.downloads.start.return_value = {'state': 'done'}
        self.builder.missing_models.return_value = ['dataset-local-captioner']
        with patch.object(self.builder, 'generate'):
            self.assertEqual(self.client.post(f'/api/dataset-builder/jobs/{job_id}/resume').status_code, 200)
            self.builder.thread.join(3)
        self.assertEqual([r['id'] for r in self.builder.read(job_id)['setup']], ['dataset-local-captioner'])

    def test_a_restart_during_setup_leaves_no_row_running(self):
        job_id = 'a' * 32
        directory = self.builder.directory(job_id)
        directory.mkdir(parents=True)
        (directory / 'state.json').write_text(json.dumps(dict(
            id=job_id, status='preparing', phase='setup', message='', items=[], references=[], spec=dict(name='x'),
            setup=[dict(id='realvisxl-v5', state='done', pct=100), dict(id='anima-vae', state='running', pct=40)])))
        job = self.builder.read(job_id)
        self.assertEqual(job['status'], 'paused')
        self.assertEqual([r['state'] for r in job['setup']], ['done', 'waiting'])

    def test_a_download_that_ran_on_in_the_background_does_not_raise_the_speed(self):
        now = [0]  # The clock moves to 20 s with the first progress poll.
        answers = iter([{'state': 'running', 'progress_pct': 95}, {'state': 'done', 'progress_pct': 100}])
        def status(name):
            now[0] = 20
            return next(answers)
        self.downloads.start.return_value = {'state': 'running', 'progress_pct': 90}
        self.downloads.status.side_effect = status
        with patch('apps.Portal.services.dataset_builder.time.monotonic', side_effect=lambda: now[0]), \
             patch.object(self.builder.stop, 'wait', return_value=False), patch.object(self.builder, 'generate'):
            job_id = self.start(['realvisxl-v5'])
            self.builder.thread.join(3)
        rate = self.builder.read(job_id)['setup_rate']
        self.assertAlmostEqual(rate, 6938065488 * 0.10 / 20, delta=1)  # 90% to 100% in 20 s, not 100% of it.


if __name__ == '__main__':
    unittest.main()
