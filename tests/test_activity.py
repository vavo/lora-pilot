import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import activity
from apps.Portal.services.dataset_builder import DatasetBuilder


def write_job(root, job_id, status, phase='variations', items=(), mtime=0, **extra):
    directory = Path(root) / 'config' / 'dataset-builder' / job_id
    directory.mkdir(parents=True, exist_ok=True)
    job = dict(id=job_id, spec={'name': 'robot_' + job_id[:4], 'prompt': 'SECRET prompt', 'count': len(items) or 4},
               status=status, phase=phase, message='SECRET message', items=list(items), created_at='2026-12-05T10:00:00+00:00',
               trial_approved=True, **extra)
    path = directory / 'state.json'
    path.write_text(json.dumps(job))
    os.utime(path, (1_000_000 + mtime, 1_000_000 + mtime))


def feed(datasets):
    queue = Mock()
    queue.root.exists.return_value = False
    downloads = Mock()
    downloads.list_jobs.return_value = {'jobs': []}
    app = FastAPI()
    app.include_router(activity.create_router(queue, downloads, lambda: [], datasets))
    with TestClient(app) as client:
        return client.get('/api/activity').json()


class DatasetActivityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.builder = DatasetBuilder(self.tmp.name, Path(self.tmp.name) / 'models', downloads=Mock())

    def test_running_job_reports_progress_and_links_to_datasets_without_prompt_or_message(self):
        items = [dict(slot=i, file=f'image-{i}.png' if i < 3 else None) for i in range(4)]
        write_job(self.tmp.name, 'a' * 32, 'generating', items=items)
        self.builder.active_id = 'a' * 32
        data = feed(self.builder.activity)
        self.assertEqual(data['unavailable'], [])
        self.assertEqual(data['items'], [dict(id='dataset:' + 'a' * 32, kind='dataset', job_id='a' * 32, label='robot_aaaa',
                                              state='running', created_at='2026-12-05T10:00:00+00:00', progress=75,
                                              section='datasets', dataset='1_robot_aaaa')])
        self.assertNotIn('SECRET', json.dumps(data))

    def test_linked_job_opens_its_lora_and_an_unlinked_job_keeps_datasets(self):
        write_job(self.tmp.name, 'a' * 32, 'review', mtime=2, references=['r.png'])
        path = Path(self.tmp.name, 'config', 'dataset-builder', 'a' * 32, 'state.json')
        job = json.loads(path.read_text())
        job['spec']['lora_id'] = 'c' * 32
        path.write_text(json.dumps(job))
        write_job(self.tmp.name, 'b' * 32, 'review', mtime=1, references=['r.png'])
        items = {item['job_id']: item for item in self.builder.activity()}
        self.assertEqual((items['a' * 32]['section'], items['a' * 32]['lora_id']), ('loras', 'c' * 32))
        self.assertEqual(items['b' * 32]['section'], 'datasets')
        self.assertNotIn('lora_id', items['b' * 32])

    def test_trial_counts_only_the_three_trial_images(self):
        items = [dict(slot=i, file='x.png' if i == 0 else None) for i in range(10)]
        write_job(self.tmp.name, 'b' * 32, 'generating', items=items)
        Path(self.tmp.name, 'config', 'dataset-builder', 'b' * 32, 'state.json').write_text(json.dumps(dict(
            json.loads(Path(self.tmp.name, 'config', 'dataset-builder', 'b' * 32, 'state.json').read_text()),
            trial_approved=False)))
        self.builder.active_id = 'b' * 32
        self.assertEqual(self.builder.activity()[0]['progress'], 33)

    def test_states_map_to_the_feed_and_interrupted_jobs_stop(self):
        write_job(self.tmp.name, '1' * 32, 'saved', mtime=4)
        write_job(self.tmp.name, '2' * 32, 'review', mtime=3, references=['ref.png'])
        write_job(self.tmp.name, '3' * 32, 'failed', mtime=2)
        write_job(self.tmp.name, '4' * 32, 'generating', phase='setup', mtime=1)  # No worker owns it: a restart.
        states = [(item['label'], item['state'], item['progress']) for item in self.builder.activity()]
        self.assertEqual(states, [('robot_1111', 'succeeded', None), ('robot_2222', 'review', None),
                                  ('robot_3333', 'failed', None), ('robot_4444', 'stopped', None)])

    def test_pausing_job_is_stopping_and_a_new_job_waits_for_its_first_image(self):
        write_job(self.tmp.name, 'd' * 32, 'generating', mtime=2)
        write_job(self.tmp.name, 'e' * 32, 'reference_review', phase='reference', references=[], mtime=1)
        self.builder.active_id = 'd' * 32
        self.builder.stop.set()
        self.assertEqual([(item['job_id'][:1], item['state']) for item in self.builder.activity()], [('d', 'stopping')])

    def test_one_damaged_job_does_not_hide_the_others(self):
        write_job(self.tmp.name, 'f' * 32, 'saved', mtime=2)
        broken = Path(self.tmp.name, 'config', 'dataset-builder', '0' * 32)
        broken.mkdir(parents=True)
        (broken / 'state.json').write_text('{bad json')
        self.assertEqual([item['label'] for item in self.builder.activity()], ['robot_ffff'])

    def test_setup_and_regeneration_have_no_progress_count(self):
        write_job(self.tmp.name, 'c' * 32, 'preparing', phase='setup')
        self.builder.active_id = 'c' * 32
        self.assertEqual(self.builder.activity()[0]['progress'], None)

    def test_feed_is_bounded_and_newest_first(self):
        for index in range(25):
            write_job(self.tmp.name, f'{index:032x}', 'saved', mtime=index)
        items = self.builder.activity()
        self.assertEqual(len(items), 20)
        self.assertEqual(items[0]['job_id'], f'{24:032x}')

    def test_broken_dataset_source_keeps_the_other_sources(self):
        def broken():
            raise RuntimeError('SECRET')
        data = feed(broken)
        self.assertEqual(data['unavailable'], ['Dataset creation'])
        self.assertNotIn('SECRET', json.dumps(data))

    def test_no_builder_folder_is_an_empty_feed(self):
        self.assertEqual(self.builder.activity(), [])


if __name__ == '__main__':
    unittest.main()
