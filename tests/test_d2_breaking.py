"""D2 breaking tests: POST /api/gallery/save."""
import os
import sqlite3
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from test_gallery import Base, png_bytes

RUN = 'c' * 32


class SaveBreaking(Base):
    def post(self, body):
        from fastapi.testclient import TestClient
        return TestClient(self.client.app, raise_server_exceptions=False).post('/api/gallery/save', json=body)

    def test_json_types_and_extra_values(self):
        for value in (['a'], {'a': 1}, 3, 3.5, True, None, '', 'x' * 301):
            with self.subTest(value=value):
                self.assertIn(self.post({'path': value}).status_code, (400, 422))
        for raw in (b'[]', b'null', b'"x"', b'{', b''):
            with self.subTest(raw=raw):
                r = self.client.post('/api/gallery/save', content=raw, headers={'content-type': 'application/json'})
                self.assertIn(r.status_code, (400, 422))

    def test_odd_paths_are_refused(self):
        self.png(f'LoRA-Pilot/{RUN}/ok.png')
        unicode_run = '\u0661' * 32
        bad = [f'LoRA-Pilot/{RUN}/../{RUN}/ok.png', f'LoRA-Pilot/{RUN}/%2e%2e/x.png', f'LoRA-Pilot//{RUN}/ok.png',
               f'LoRA-Pilot/{RUN}/ok.png/', f'/LoRA-Pilot/{RUN}/ok.png', str(self.comfy_dir / f'LoRA-Pilot/{RUN}/ok.png'),
               f'LoRA-Pilot/{RUN}/ok.PNG', f'LoRA-Pilot/{RUN}/\u00e9.png', f'LoRA-Pilot/{RUN}/\uff0e\uff0e.png',
               f'LoRA-Pilot/{RUN}/ok.png\x00', f'LoRA-Pilot/{RUN}\\ok.png', f'LoRA-Pilot/{unicode_run}/ok.png',
               f'LoRA-Pilot/{RUN}/ok.png ', f' LoRA-Pilot/{RUN}/ok.png', f'LoRA-Pilot/{RUN}/ok.png\r\n']
        for path in bad:
            with self.subTest(path=path):
                self.assertIn(self.post({'path': path}).status_code, (400, 422))
        self.assertEqual(self.names(), [])

    def test_unicode_names_that_exist_are_refused(self):
        self.png(f'LoRA-Pilot/{RUN}/\u00e9\u4e2d.png')
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/\u00e9\u4e2d.png'}).status_code, 400)

    def test_symlinked_file_to_inside_root_is_refused(self):
        real = self.png('private/secret.png')
        folder = self.comfy_dir / 'LoRA-Pilot' / RUN
        folder.mkdir(parents=True)
        (folder / 'a.png').symlink_to(real)
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/a.png'}).status_code, 400)
        self.assertEqual(self.names(), [])

    def test_symlinked_run_folder_inside_root_is_refused(self):
        """The run folder is a link to another folder of outputs/comfy: nothing outside LoRA-Pilot/<run>/ may be indexed or liked."""
        self.png('private/secret.png')
        (self.comfy_dir / 'LoRA-Pilot').mkdir(parents=True)
        (self.comfy_dir / 'LoRA-Pilot' / RUN).symlink_to(self.comfy_dir / 'private', target_is_directory=True)
        r = self.post({'path': f'LoRA-Pilot/{RUN}/secret.png'})
        self.assertIn(r.status_code, (400, 404), r.text)
        self.assertEqual(self.names(favourites='true'), [])

    def test_symlinked_run_folder_outside_root_is_refused(self):
        outside = self.root / 'out'
        outside.mkdir()
        (outside / 'x.png').write_bytes(png_bytes())
        (self.comfy_dir / 'LoRA-Pilot').mkdir(parents=True)
        (self.comfy_dir / 'LoRA-Pilot' / RUN).symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/x.png'}).status_code, 400)
        self.assertEqual(self.names(), [])

    def test_symlinked_LoRA_Pilot_folder_is_refused(self):
        outside = self.root / 'out' / RUN
        outside.mkdir(parents=True)
        (outside / 'x.png').write_bytes(png_bytes())
        (self.comfy_dir / 'LoRA-Pilot').symlink_to(self.root / 'out', target_is_directory=True)
        self.assertIn(self.post({'path': f'LoRA-Pilot/{RUN}/x.png'}).status_code, (400, 404))
        self.assertEqual(self.names(), [])

    def test_directory_named_like_an_image(self):
        (self.comfy_dir / f'LoRA-Pilot/{RUN}/d.png').mkdir(parents=True)
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/d.png'}).status_code, 404)

    def test_file_deleted_between_check_and_index(self):
        self.png(f'LoRA-Pilot/{RUN}/a.png')
        real = self.g.record
        def record(*a, **k):
            (self.comfy_dir / f'LoRA-Pilot/{RUN}/a.png').unlink()
            return real(*a, **k)
        with patch.object(self.g, 'record', record):
            r = self.post({'path': f'LoRA-Pilot/{RUN}/a.png'})
        self.assertIn(r.status_code, (404, 503), r.text)
        self.assertEqual(self.names(favourites='true'), [])

    def test_a_failed_index_and_like_step_is_not_success_and_retry_works(self):
        # The index and the like are one transaction: a failure leaves no row and no favourite.
        self.png(f'LoRA-Pilot/{RUN}/a.png')
        with patch.object(self.g, 'store', side_effect=sqlite3.OperationalError('locked')):
            r = self.post({'path': f'LoRA-Pilot/{RUN}/a.png'})
        self.assertNotEqual(r.status_code, 200)
        self.assertEqual(self.names(favourites='true'), [])
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/a.png'}).status_code, 200)
        self.assertEqual(self.names(favourites='true'), ['a.png'])

    def test_unreadable_image_is_not_saved_as_a_favourite(self):
        if os.geteuid() == 0:
            self.skipTest('root reads everything')
        p = self.png(f'LoRA-Pilot/{RUN}/a.png', age=3600)
        p.chmod(0)
        try:
            r = self.post({'path': f'LoRA-Pilot/{RUN}/a.png'})
        finally:
            p.chmod(0o600)
        self.assertNotEqual(r.status_code, 200, r.text)

    def test_corrupt_old_image_is_not_saved_as_a_favourite(self):
        self.png(f'LoRA-Pilot/{RUN}/a.png', age=3600, data=b'not a png')
        r = self.post({'path': f'LoRA-Pilot/{RUN}/a.png'})
        self.assertNotEqual(r.status_code, 200, r.text)

    def test_same_name_in_two_runs_are_two_rows(self):
        other = 'd' * 32
        self.png(f'LoRA-Pilot/{RUN}/001_00001_.png', color=1)
        self.png(f'LoRA-Pilot/{other}/001_00001_.png', color=2)
        a = self.post({'path': f'LoRA-Pilot/{RUN}/001_00001_.png'}).json()['id']
        b = self.post({'path': f'LoRA-Pilot/{other}/001_00001_.png'}).json()['id']
        self.assertNotEqual(a, b)

    def test_concurrent_double_save_one_row(self):
        from concurrent.futures import ThreadPoolExecutor
        self.png(f'LoRA-Pilot/{RUN}/a.png')
        with ThreadPoolExecutor(4) as pool:
            codes = list(pool.map(lambda _: self.post({'path': f'LoRA-Pilot/{RUN}/a.png'}).status_code, range(6)))
        self.assertEqual(set(codes), {200})
        self.assertEqual(self.names(), ['a.png'])


class SaveWithPassword(unittest.TestCase):
    def test_password_on_and_off(self):
        from fastapi.testclient import TestClient
        from apps.Portal import app as portal
        from apps.Portal.services import gallery_access
        client = TestClient(portal.app)
        with patch.dict(os.environ, {gallery_access.KEY: 'secret'}):
            for body in ({'path': 'x'}, {'path': ['x']}, {}):
                r = client.post('/api/gallery/save', json=body)
                self.assertEqual(r.status_code, 403, body)
        with patch.dict(os.environ):
            os.environ.pop(gallery_access.KEY, None)
            r = client.post('/api/gallery/save', json={'path': 'x'})
            self.assertEqual(r.status_code, 400)


if __name__ == '__main__':
    unittest.main()
