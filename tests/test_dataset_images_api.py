import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from apps.Portal import app as portal_app
from apps.Portal.services import datasets_api
from apps.Portal.services.loras import LoraRecords
from apps.Portal.services.training_runs import TrainingRuns


def png_bytes(color=(200, 10, 10)):
    buf = io.BytesIO()
    Image.new('RGB', (8, 8), color).save(buf, format='PNG')
    return buf.getvalue()


class DatasetImagesFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        workspace = Path(self.tmp.name)
        names = ('WORKSPACE_ROOT', '_OUTPUT_ROOT', '_lora_records')
        saved = {n: getattr(portal_app, n) for n in names}
        self.addCleanup(lambda: [setattr(portal_app, k, v) for k, v in saved.items()])
        moved = {n: getattr(datasets_api, n) for n in ('WORKSPACE_ROOT', '_DATASET_ROOT', '_DATASET_ZIP_ROOT')}
        self.addCleanup(lambda: [setattr(datasets_api, k, v) for k, v in moved.items()])
        portal_app.WORKSPACE_ROOT = datasets_api.WORKSPACE_ROOT = workspace
        datasets_api._DATASET_ROOT = workspace / 'datasets'
        datasets_api._DATASET_ZIP_ROOT = workspace / 'datasets/ZIPs'
        portal_app._OUTPUT_ROOT = workspace / 'outputs'
        queue = TrainingRuns(workspace / 'config/training', lambda s, r, d: None, None, lambda: [])
        queue.root.mkdir(parents=True)
        portal_app._lora_records = LoraRecords(workspace, workspace / 'models', queue)
        datasets_api._invalidate_dataset_list_cache()
        self.addCleanup(datasets_api._invalidate_dataset_list_cache)
        self.ds = workspace / 'datasets/1_foo'
        (self.ds / 'x').mkdir(parents=True)
        (self.ds / 'y').mkdir()
        (self.ds / 'x/a.png').write_bytes(png_bytes())
        (self.ds / 'x/a.txt').write_text('tag')
        (self.ds / 'y/a.png').write_bytes(png_bytes())
        self.outside = workspace / 'outside'
        self.outside.mkdir()
        (self.outside / 'o.png').write_bytes(png_bytes())
        self.client = TestClient(portal_app.app)
        self.url = '/api/datasets/1_foo/images'

    def busy(self):
        return patch.object(portal_app._lora_records, 'active_run_uses', return_value=True)

    def post(self, files):
        return self.client.post(self.url, files=files)

    def remove(self, file=None):
        return self.client.delete(self.url, params=None if file is None else {'file': file})


class DatasetImagesApiTests(DatasetImagesFixture):
    def test_list_nested_caption_per_folder_and_symlinks(self):
        (self.ds / 'link.png').symlink_to(self.outside / 'o.png')
        (self.ds / 'linkdir').symlink_to(self.outside, target_is_directory=True)
        body = self.client.get(self.url).json()
        self.assertEqual(body['name'], '1_foo')
        self.assertEqual(body['total'], 2)
        self.assertEqual([(i['file'], i['captioned']) for i in body['images']],
                         [('x/a.png', True), ('y/a.png', False)])
        self.assertGreater(body['images'][0]['size_bytes'], 0)

    def test_list_unknown_and_dotdot(self):
        self.assertEqual(self.client.get('/api/datasets/1_nope/images').status_code, 404)
        self.assertIn(self.client.get('/api/datasets/..%2F..%2Fx/images').status_code, (400, 404))
        self.assertIn(self.client.get('/api/datasets/../images').status_code, (400, 404))

    def test_add_accepts_images_and_rejects_the_rest(self):
        files = [('files', ('one.png', png_bytes(), 'image/png')),
                 ('files', ('two.png', png_bytes((1, 2, 3)), 'image/png')),
                 ('files', ('note.txt', b'hello', 'text/plain')),
                 ('files', ('fake.png', b'garbage bytes', 'image/png'))]
        res = self.post(files)
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(sorted(a['file'] for a in body['added']), ['one.png', 'two.png'])
        self.assertEqual(sorted(r['name'] for r in body['rejected']), ['fake.png', 'note.txt'])
        self.assertTrue(all(r['reason'] for r in body['rejected']))
        self.assertEqual(body['total'], 4)
        self.assertEqual(sorted(p.name for p in self.ds.iterdir()), ['one.png', 'two.png', 'x', 'y'])

    def test_add_same_name_twice_keeps_first(self):
        first = png_bytes((9, 9, 9))
        self.post([('files', ('p.png', first, 'image/png'))])
        res = self.post([('files', ('p.png', png_bytes((1, 1, 1)), 'image/png'))])
        self.assertEqual(res.json()['added'], [{'file': 'p_1.png'}])
        self.assertEqual((self.ds / 'p.png').read_bytes(), first)

    def test_add_conflict_and_empty_and_too_many(self):
        with self.busy():
            res = self.post([('files', ('p.png', png_bytes(), 'image/png'))])
        self.assertEqual(res.status_code, 409)
        self.assertFalse((self.ds / 'p.png').exists())
        self.assertEqual(self.client.post(self.url).status_code, 400)
        with patch.object(datasets_api, 'DATASET_IMAGE_MAX_FILES', 2):
            res = self.post([('files', (f'{i}.png', png_bytes(), 'image/png')) for i in range(3)])
        self.assertEqual(res.status_code, 400)

    def test_add_over_size_limit_is_rejected(self):
        with patch.object(datasets_api, 'DATASET_IMAGE_MAX_BYTES', 10):
            res = self.post([('files', ('big.png', png_bytes(), 'image/png'))])
        body = res.json()
        self.assertEqual((body['added'], len(body['rejected'])), ([], 1))
        self.assertFalse((self.ds / 'big.png').exists())
        self.assertEqual([p.name for p in self.ds.iterdir() if p.is_file()], [])

    def test_delete_removes_image_and_caption(self):
        res = self.remove('x/a.png')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {'removed': 'x/a.png', 'total': 1})
        self.assertFalse((self.ds / 'x/a.png').exists())
        self.assertFalse((self.ds / 'x/a.txt').exists())
        self.assertTrue((self.ds / 'y/a.png').exists())

    def test_mixed_case_caption_is_listed_and_removed_with_the_last_image(self):
        caption = self.ds / 'y/a.CaPtIoN'
        caption.write_text('robot')
        (self.ds / 'y/a.jpg').touch()
        photos = {item['file']: item for item in self.client.get(self.url).json()['images']}
        self.assertTrue(photos['y/a.png']['captioned'])
        self.assertEqual(self.remove('y/a.png').status_code, 200)
        self.assertTrue(caption.exists())
        self.assertEqual(self.remove('y/a.jpg').status_code, 200)
        self.assertFalse(caption.exists())
        self.assertTrue((self.ds / 'x/a.txt').exists())

    def test_delete_refuses_bad_paths(self):
        (self.ds / 'evil').symlink_to(self.outside, target_is_directory=True)
        (self.ds / 'x/c.txt').write_text('t')
        for bad in ('../x.png', '/etc/passwd', 'sub/../../x.png', 'evil/o.png', 'x/c.txt', '', None):
            self.assertEqual(self.remove(bad).status_code, 400, bad)
        self.assertTrue((self.outside / 'o.png').exists())

    def test_delete_missing_and_busy(self):
        self.assertEqual(self.remove('x/none.png').status_code, 404)
        with self.busy():
            self.assertEqual(self.remove('x/a.png').status_code, 409)
        self.assertTrue((self.ds / 'x/a.png').exists())

    def test_delete_caption_failure_is_500(self):
        real = os.unlink

        def fake(path, *args, **kwargs):
            if str(path).endswith('.txt'):
                raise OSError('nope')
            return real(path, *args, **kwargs)

        with patch.object(portal_app.os, 'unlink', fake):
            res = self.remove('x/a.png')
        self.assertEqual(res.status_code, 500)
        self.assertIn('caption', res.json()['detail'])

    @unittest.skipIf(hasattr(os, 'geteuid') and os.geteuid() == 0, 'root can read everything')
    def test_unreadable_folder_gives_500(self):
        (self.ds / 'y').chmod(0)
        self.addCleanup(lambda: (self.ds / 'y').chmod(0o755))
        res = self.client.get(self.url)
        self.assertEqual((res.status_code, res.json()['detail']), (500, 'Could not read the dataset'))

    def test_camera_mpo_jpeg_is_accepted(self):
        out = io.BytesIO()
        Image.new('RGB', (8, 8)).save(out, format='MPO', save_all=True, append_images=[Image.new('RGB', (8, 8))])
        res = self.post([('files', ('portrait.jpg', out.getvalue(), 'image/jpeg'))])
        self.assertEqual(([a['file'] for a in res.json()['added']], res.json()['rejected']), (['portrait.jpg'], []))

    def test_delete_removes_a_caption_link_never_its_target(self):
        (self.ds / 'x/a.txt').unlink()
        (self.ds / 'keep.txt').write_text('other caption')
        os.symlink(self.ds / 'keep.txt', self.ds / 'x/a.txt')
        self.assertEqual(self.remove('x/a.png').status_code, 200)
        self.assertFalse(os.path.lexists(self.ds / 'x/a.txt'))
        self.assertEqual((self.ds / 'keep.txt').read_text(), 'other caption')

    def test_default_size_limit_matches_preview(self):
        self.assertEqual(datasets_api.DATASET_IMAGE_MAX_BYTES, 32 * 1024 * 1024)

    def test_create_wrong_types_are_400(self):
        for payload in ({'name': ['a']}, {'name': {'a': 1}}, {'name': 5}, {'name': None}, ['a'], 'x'):
            res = self.client.post('/api/datasets/create', json=payload)
            self.assertEqual(res.status_code, 400, payload)


if __name__ == '__main__':
    unittest.main()
