"""Breaking tests for the dataset builder's empty-folder finish/create. Run: python -m pytest tests/test_dataset_builder_vavo.py"""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
from test_dataset_builder import DatasetBuilderFixture, photo_bytes  # noqa: E402

MOD = 'apps.Portal.services.dataset_builder'


class Vavo(DatasetBuilderFixture):
    def test_create_over_a_dataset_that_is_a_symlink_is_refused(self):
        outside = self.root / 'outside'; outside.mkdir()
        (self.root / 'datasets').mkdir()
        (self.root / 'datasets/1_character').symlink_to(outside, target_is_directory=True)
        import json
        r = self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name='character', trigger='ohwx', source='photo', count=4))},
                             files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})
        self.assertIn(r.status_code, (400, 409), r.text)

    def test_create_over_a_regular_file_of_that_name_is_refused(self):
        (self.root / 'datasets').mkdir()
        (self.root / 'datasets/1_character').write_text('x')
        import json
        r = self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name='character', trigger='ohwx', source='photo', count=4))},
                             files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})
        self.assertEqual(r.status_code, 409, r.text)

    def test_create_over_an_unreadable_folder_is_refused(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        import json
        with patch.object(Path, 'iterdir', side_effect=PermissionError('denied')):
            r = self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name='character', trigger='ohwx', source='photo', count=4))},
                                 files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})
        self.assertEqual(r.status_code, 409, r.text)

    def test_finish_with_an_unreadable_folder_keeps_it_and_the_job(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        with patch.object(Path, 'iterdir', side_effect=PermissionError('denied')):
            r = self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')
        self.assertIn(r.status_code, (409, 500), r.text)
        self.assertTrue(target.is_dir())
        self.assertNotEqual(self.builder.read(job['id'])['status'], 'saved')

    def test_finish_when_rmdir_fails_with_permission_error_reports_and_keeps_the_job(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        with patch.object(Path, 'rmdir', side_effect=PermissionError('denied')):
            r = self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')
        self.assertEqual(r.status_code, 409, r.text)
        self.assertTrue(target.is_dir())
        self.assertNotEqual(self.builder.read(job['id'])['status'], 'saved')

    def test_finish_rename_fails_once_puts_the_empty_dataset_back(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        with patch(MOD + '.os.rename', side_effect=OSError('crash')):
            with self.assertRaises(OSError):
                self.builder.finish(self.builder.read(job['id']))
        # The user's empty dataset is gone after a failed move: the page would say "isn't here". The folder must come back.
        self.assertTrue(target.exists(), 'the empty dataset vanished and was not restored after the move failed')

    def test_two_jobs_for_one_empty_dataset_the_second_is_refused_at_start(self):
        import json
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        first = self.prepare_review(self.create())
        r = self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name='character', trigger='ohwx', source='photo', count=4))},
                             files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn('not saved yet', r.json()['detail'])
        self.assertEqual(self.client.post(f'/api/dataset-builder/jobs/{first["id"]}/finish').status_code, 200)
        self.assertEqual(len(list(target.glob('*.png'))), 4)

    def test_finish_when_the_folder_has_a_hidden_file(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        (target / '.DS_Store').write_text('x')  # Finder adds it; the Datasets list counts 0 images
        import json
        r = self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name='character', trigger='ohwx', source='photo', count=4))},
                             files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})
        self.assertEqual(r.status_code, 200, 'a folder with no images but a .DS_Store is refused as "has images": ' + r.text[:90])

    def test_activity_dataset_value_is_a_plain_folder_name(self):
        job = self.prepare_review(self.create())
        item = next(x for x in self.builder.activity() if x['job_id'] == job['id'])
        self.assertNotIn('/', item['dataset'])

if __name__ == '__main__':
    unittest.main()
