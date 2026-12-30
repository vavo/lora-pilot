"""Third round: check_unsaved_build and the put-back mkdir."""
import json
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
from test_dataset_builder import DatasetBuilderFixture, photo_bytes  # noqa: E402


class Vavo3(DatasetBuilderFixture):
    def post_job(self, name='character'):
        return self.client.post('/api/dataset-builder/jobs', data={'spec': json.dumps(dict(name=name, trigger='ohwx', source='photo', count=4))},
                                files={'photo': ('p.jpg', photo_bytes(), 'image/jpeg')})

    def other_state(self, content):
        d = self.builder.root / ('f' * 32); d.mkdir(parents=True); (d / 'state.json').write_text(content)
        return d

    def test_state_that_is_a_list_null_or_number_gives_409_not_500(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        for content in ('[]', 'null', '5', '"x"', '{"spec": 5}', '{"spec": {"name": ["a"]}}', '{"spec": null}'):
            d = self.other_state(content)
            r = self.post_job()
            self.assertIn(r.status_code, (200, 409), f'{content}: {r.status_code} {r.text[:80]}')
            (d / 'state.json').unlink(); d.rmdir()
            for p in self.builder.root.iterdir():
                if p.name != 'f' * 32:
                    for q in p.rglob('*'):
                        pass
            # reset: remove jobs made by an accepted create
            for p in list(self.builder.root.iterdir()):
                import shutil; shutil.rmtree(p)

    def test_state_with_invalid_utf8_gives_409(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        d = self.builder.root / ('e' * 32); d.mkdir(parents=True); (d / 'state.json').write_bytes(b'\xff\xfe\x00')
        self.assertEqual(self.post_job().status_code, 409)

    def test_state_json_that_is_a_directory_gives_409(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        d = self.builder.root / ('d' * 32); (d / 'state.json').mkdir(parents=True)
        self.assertEqual(self.post_job().status_code, 409)

    def test_a_damaged_job_of_another_name_does_not_block_a_folder_with_no_existing_dataset(self):
        self.other_state('{broken')
        self.assertEqual(self.post_job().status_code, 200)

    def test_saved_job_of_the_same_name_does_not_block_a_new_empty_folder(self):
        (self.root / 'datasets/1_character').mkdir(parents=True)
        d = self.other_state(json.dumps({'spec': {'name': 'character'}, 'status': 'saved'}))
        self.assertEqual(self.post_job().status_code, 200)

    def test_put_back_mkdir_fails_and_the_job_still_saves_later_into_a_new_folder(self):
        target = self.root / 'datasets/1_character'; target.mkdir(parents=True)
        job = self.prepare_review(self.create())
        real = os.rename
        calls = []
        def failing(a, b):
            calls.append(1); raise OSError('crash')
        orig = type(target).mkdir
        def mk(self_, *a, **k):
            if str(self_).endswith('datasets/1_character'): raise PermissionError('no')
            return orig(self_, *a, **k)
        with patch('apps.Portal.services.dataset_builder.os.rename', side_effect=failing), patch.object(type(target), 'mkdir', mk):
            with self.assertRaises(OSError) as ctx:
                self.builder.finish(self.builder.read(job['id']))
        self.assertIn('crash', str(ctx.exception))
        r = self.client.post(f'/api/dataset-builder/jobs/{job["id"]}/finish')
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotEqual(self.builder.read(job['id'])['status'], 'failed')

if __name__ == '__main__':
    unittest.main()
