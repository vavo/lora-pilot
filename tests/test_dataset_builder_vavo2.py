"""Second round of breaking tests for the dataset builder: hidden entries, a damaged job file, the one-build rule."""
import json
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
from test_dataset_builder import DatasetBuilderFixture, photo_bytes  # noqa: E402

MOD = 'apps.Portal.services.dataset_builder'


class Vavo2(DatasetBuilderFixture):
    def post_job(self):
        return self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name='character', trigger='ohwx', source='photo', count=4))},
                                files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})

    def test_hidden_symlink_is_not_removed_and_its_target_survives(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        keep = self.root / 'keep.txt'; keep.write_text('x')
        job = self.prepare_review(self.create())
        (target / '.link').symlink_to(keep)
        r = self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')
        self.assertEqual(r.status_code, 409, r.text)
        self.assertTrue(keep.exists()); self.assertTrue((target / '.link').is_symlink())

    def test_hidden_directory_is_not_removed(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        (target / '.cache').mkdir(); (target / '.cache/a').write_text('x')
        r = self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual((target / '.cache/a').read_text(), 'x')

    def test_hidden_file_unlink_fails_reports_409_and_keeps_job(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        (target / '.DS_Store').write_text('x')
        with patch('pathlib.Path.unlink', side_effect=PermissionError('no')):
            r = self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')
        self.assertEqual(r.status_code, 409, r.text)
        self.assertTrue(target.is_dir())
        self.assertNotEqual(self.builder.read(job['id'])['status'], 'saved')

    def test_hidden_file_removed_then_rename_fails_gives_back_a_folder(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        (target / '.DS_Store').write_text('x')
        with patch(MOD + '.os.rename', side_effect=OSError('crash')):
            with self.assertRaises(OSError):
                self.builder.finish(self.builder.read(job['id']))
        self.assertTrue(target.is_dir())
        self.assertEqual(self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish').status_code, 200)

    def test_rename_fails_and_mkdir_back_also_fails_still_reports_the_rename_error(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        from pathlib import Path as _P
        orig = _P.mkdir
        def mkdir(self_, *a, **k):  # Only putting the dataset back fails; the staging folder is made as usual.
            if self_ == target:
                raise PermissionError('no')
            return orig(self_, *a, **k)
        with patch(MOD + '.os.rename', side_effect=OSError('crash')), patch('pathlib.Path.mkdir', mkdir):
            with self.assertRaises(OSError) as ctx:
                self.builder.finish(self.builder.read(job['id']))
        self.assertIn('crash', str(ctx.exception))

    def test_damaged_job_file_does_not_let_a_second_build_into_the_same_empty_folder(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        first = self.create()
        (self.builder.directory(first['id']) / 'state.json').write_text('{broken')
        r = self.post_job()
        self.assertEqual(r.status_code, 409, 'the damaged first build is invisible to the check, so a second build starts: ' + r.text[:80])

    def test_job_file_missing_spec_does_not_break_create(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        first = self.create()
        path = self.builder.directory(first['id']) / 'state.json'
        data = json.loads(path.read_text()); data.pop('spec'); path.write_text(json.dumps(data))
        r = self.post_job()
        self.assertNotEqual(r.status_code, 500, r.text[:120])

    def test_create_refuses_a_second_build_when_the_first_is_failed_or_stopped_too(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        first = self.create()
        job = self.builder.read(first['id']); job['status'] = 'failed'; self.builder.save(job)
        r = self.post_job()
        # A failed build is still unsaved: the page offers no way to discard it, so this name is stuck unless the job can be retried.
        self.assertEqual(r.status_code, 409)

    def test_create_with_no_folder_yet_is_allowed_twice_but_only_one_can_save(self):
        a = self.prepare_review(self.create()); b = self.prepare_review(self.create())
        self.assertEqual(self.client.post(f'/api/dataset-builder/jobs/{a["id"]}/finish').status_code, 200)
        self.assertEqual(self.client.post(f'/api/dataset-builder/jobs/{b["id"]}/finish').status_code, 409)

if __name__ == '__main__':
    unittest.main()
