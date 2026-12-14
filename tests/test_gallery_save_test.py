"""D2: Save to Gallery for a LoRA test image (POST /api/gallery/save)."""
import os
import sqlite3
import unittest
from unittest.mock import patch

from test_gallery import Base, png_bytes

from apps.Portal import app as portal
from apps.Portal.services import gallery_access

RUN = 'c' * 32


class SaveTestImageTests(Base):
    def post(self, body):
        return self.client.post('/api/gallery/save', json=body)

    def test_a_test_image_is_indexed_at_once_as_a_favourite(self):
        self.png(f'LoRA-Pilot/{RUN}/001_00001_.png')
        response = self.post({'path': f'LoRA-Pilot/{RUN}/001_00001_.png'})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()['liked'])
        self.assertEqual(self.names(favourites='true'), ['001_00001_.png'])
        self.assertEqual(self.names(source='lora_test'), ['001_00001_.png'])

    def test_saving_twice_keeps_one_row(self):
        self.png(f'LoRA-Pilot/{RUN}/001_00001_.png')
        first = self.post({'path': f'LoRA-Pilot/{RUN}/001_00001_.png'}).json()['id']
        self.g.step()
        second = self.post({'path': f'LoRA-Pilot/{RUN}/001_00001_.png'}).json()['id']
        self.assertEqual(first, second)
        self.assertEqual(self.names(), ['001_00001_.png'])

    def test_only_a_test_image_path_is_accepted(self):
        self.png('a.png')
        self.png(f'LoRA-Pilot/Generate/{"a1" * 16}.png')
        self.png(f'LoRA-Pilot/{RUN}/sub/x.png')
        bad = ['a.png', f'LoRA-Pilot/Generate/{"a1" * 16}.png', f'LoRA-Pilot/{RUN}/sub/x.png', f'LoRA-Pilot/{RUN}/../a.png',
               f'/etc/passwd', f'LoRA-Pilot/{RUN}/x.txt', f'LoRA-Pilot/{RUN.upper()}/x.png', f'LoRA-Pilot/{RUN}/.x.png',
               f'LoRA-Pilot/{RUN}/x.png\n']
        for path in bad:
            with self.subTest(path=path):
                self.assertEqual(self.post({'path': path}).status_code, 400)
        self.assertEqual(self.names(favourites='true'), [])

    def test_a_symlink_out_of_the_output_folder_is_refused(self):
        outside = self.root / 'secret.png'
        outside.write_bytes(png_bytes())
        folder = self.comfy_dir / 'LoRA-Pilot' / RUN
        folder.mkdir(parents=True)
        (folder / 'link.png').symlink_to(outside)
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/link.png'}).status_code, 400)
        (folder.parent / ('e' * 32)).symlink_to(self.root, target_is_directory=True)
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{"e" * 32}/secret.png'}).status_code, 400)
        self.assertEqual(self.names(), [])

    def test_a_run_folder_linked_to_another_folder_inside_the_outputs_is_refused(self):
        self.png('other/x.png')
        (self.comfy_dir / 'LoRA-Pilot').mkdir()
        (self.comfy_dir / 'LoRA-Pilot' / RUN).symlink_to(self.comfy_dir / 'other', target_is_directory=True)
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/x.png'}).status_code, 400)

    def test_a_missing_image_gives_404(self):
        self.assertEqual(self.post({'path': f'LoRA-Pilot/{RUN}/gone.png'}).status_code, 404)

    def test_an_index_that_fails_reports_an_error_and_marks_nothing(self):
        self.png(f'LoRA-Pilot/{RUN}/001_00001_.png')
        with patch.object(self.g, 'store', side_effect=sqlite3.OperationalError('database is locked')):
            response = self.post({'path': f'LoRA-Pilot/{RUN}/001_00001_.png'})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(self.names(favourites='true'), [])

    def test_wrong_json_types_give_4xx_not_500(self):
        for body in ({'path': ['a']}, {'path': {'a': 1}}, {'path': 3}, {'path': None}, {}, {'path': ''}, {'path': 'x' * 301}):
            with self.subTest(body=body):
                self.assertIn(self.post(body).status_code, (400, 422))


class SaveNeedsTheGalleryPasswordTests(unittest.TestCase):
    def test_save_is_a_guarded_gallery_route(self):
        self.assertTrue(gallery_access.guarded('/api/gallery/save'))

    def test_a_locked_gallery_refuses_the_save(self):
        from fastapi.testclient import TestClient
        with patch.dict(os.environ, {gallery_access.KEY: 'secret'}):
            response = TestClient(portal.app).post('/api/gallery/save', json={'path': f'LoRA-Pilot/{RUN}/x.png'})
        self.assertEqual(response.status_code, 403)
        self.assertTrue(response.json()['gallery_locked'])


if __name__ == '__main__':
    unittest.main()
