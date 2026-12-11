"""vavo's review of #55: a build fills its exact folder. 1_robot and 10_robot both have the name robot."""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from test_dataset_builder import DatasetBuilderTests as Base, photo_bytes  # noqa: E402


class ExactFolder(Base):
    def post(self, **spec):
        spec = {'name': 'robot', 'trigger': 'ohwx', 'source': 'photo', 'count': 4, **spec}
        return self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(spec)}, files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})

    def finish(self, job):
        return self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')

    def test_a_build_into_10_robot_saves_into_10_robot_not_1_robot(self):
        one, ten = self.root / 'datasets/1_robot', self.root / 'datasets/10_robot'
        one.mkdir(parents=True); ten.mkdir()
        r = self.post(dataset='10_robot'); self.assertEqual(r.status_code, 200, r.text)
        job = self.prepare_review(r.json())
        result = self.finish(job)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()['dataset'], '10_robot')
        self.assertEqual(len(list(ten.glob('*.png'))), 4)
        self.assertEqual(list(one.iterdir()), [], '1_robot stays empty')
        item = next(x for x in self.builder.activity() if x['job_id'] == job['id'])
        self.assertEqual(item['dataset'], '10_robot', 'the tray opens the folder the build fills')

    def test_an_unsaved_1_robot_build_does_not_block_a_build_into_10_robot_and_the_reverse(self):
        (self.root / 'datasets/1_robot').mkdir(parents=True); (self.root / 'datasets/10_robot').mkdir()
        first = self.post(); self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json()['spec']['dataset'], None)
        # The same folder is still blocked: one build per empty dataset.
        self.assertEqual(self.post(dataset='1_robot').status_code, 409)
        self.assertEqual(self.post().status_code, 409)
        self.assertEqual(self.post(dataset='10_robot').status_code, 200)
        self.assertEqual(self.post(dataset='10_robot').status_code, 409)

    def test_an_unsaved_10_robot_build_does_not_block_a_build_into_1_robot(self):
        (self.root / 'datasets/1_robot').mkdir(parents=True); (self.root / 'datasets/10_robot').mkdir()
        self.assertEqual(self.post(dataset='10_robot').status_code, 200)
        self.assertEqual(self.post(dataset='1_robot').status_code, 200)

    def test_an_explicit_folder_must_exist_and_end_with_the_name(self):
        self.assertEqual(self.post(dataset='10_robot').status_code, 409, 'a folder that is gone is not made again')
        self.assertFalse((self.root / 'datasets/10_robot').exists())
        (self.root / 'datasets/10_robot').mkdir(parents=True)
        self.assertEqual(self.post(name='other', dataset='10_robot').status_code, 400)
        for bad in ('robot', '../10_robot', '10_robot/x', '/abs', 'x_robot', '10_', 5, ['10_robot'], {}):
            self.assertEqual(self.post(dataset=bad).status_code, 422, bad)
        self.assertFalse(self.builder.root.exists() and any(self.builder.root.iterdir()))

    def test_finish_does_not_make_a_deleted_or_renamed_folder_again(self):
        ten = self.root / 'datasets/10_robot'; ten.mkdir(parents=True)
        job = self.prepare_review(self.post(dataset='10_robot').json())
        ten.rename(self.root / 'datasets/10_other')
        result = self.finish(job)
        self.assertEqual(result.status_code, 409, result.text)
        self.assertFalse(ten.exists())
        self.assertEqual(list((self.root / 'datasets/10_other').iterdir()), [])
        self.assertNotEqual(self.builder.read(job['id'])['status'], 'saved')
        ten.mkdir()  # The folder is back: the same job saves.
        self.assertEqual(self.finish(job).status_code, 200)

    def test_a_lora_build_with_a_folder_is_refused(self):
        (self.root / 'datasets/10_robot').mkdir(parents=True)
        self.assertEqual(self.post(dataset='10_robot', lora_id='a' * 32).status_code, 400)
        self.assertFalse(self.builder.root.exists() and any(self.builder.root.iterdir()))

    def test_10_robot_with_images_is_refused(self):
        ten = self.root / 'datasets/10_robot'; ten.mkdir(parents=True); (ten / 'a.png').write_bytes(photo_bytes())
        self.assertEqual(self.post(dataset='10_robot').status_code, 409)

    def test_a_symlinked_folder_is_refused(self):
        (self.root / 'outside').mkdir()
        (self.root / 'datasets').mkdir(); (self.root / 'datasets/10_robot').symlink_to(self.root / 'outside')
        self.assertNotEqual(self.post(dataset='10_robot').status_code, 200)

    def test_an_old_job_without_a_folder_still_saves_into_1_name(self):
        job = self.prepare_review(self.create())
        self.assertIsNone(job['spec']['dataset'])
        stored = self.builder.read(job['id']); stored['spec'].pop('dataset'); self.builder.save(stored)
        result = self.finish(job)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()['dataset'], '1_character')


del Base  # Its tests run once, from test_dataset_builder.py.

if __name__ == '__main__':
    unittest.main()
