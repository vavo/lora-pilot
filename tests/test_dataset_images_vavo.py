import os
import io
import struct
import zlib
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from tests.test_dataset_images_api import DatasetImagesApiTests as Base, png_bytes, portal_app


def bomb_png(w, h):
    def chunk(t, d):
        c = struct.pack('>I', len(d)) + t + d
        return c + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    raw = zlib.compress(b'\0' * (w + 1) * 4)  # only 4 rows; claims h rows
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 0, 0, 0, 0))
            + chunk(b'IDAT', raw) + chunk(b'IEND', b''))


class VavoImages(Base):
    def test_dangling_symlink_name_does_not_abort_the_batch(self):
        (self.ds / 'dang.png').symlink_to(self.outside / 'new.png')
        res = self.post([('files', ('ok.png', png_bytes(), 'image/png')),
                         ('files', ('dang.png', png_bytes(), 'image/png')),
                         ('files', ('ok2.png', png_bytes(), 'image/png'))])
        self.assertEqual(res.status_code, 200, res.text)
        self.assertFalse((self.outside / 'new.png').exists())

    def test_names_with_slashes_and_nul_stay_in_top_folder(self):
        res = self.post([('files', ('../../evil.png', png_bytes(), 'image/png')),
                         ('files', ('a\\b.png', png_bytes(), 'image/png')),
                         ('files', ('sub/dir/c.png', png_bytes(), 'image/png')),
                         ('files', ('n\x00x.png', png_bytes(), 'image/png'))])
        self.assertEqual(res.status_code, 200, res.text)
        self.assertFalse((self.ds.parent / 'evil.png').exists())
        self.assertFalse((self.ds.parent.parent / 'evil.png').exists())
        self.assertEqual([p for p in self.ds.rglob('*') if p.name.startswith('.upload')], [])

    def test_two_same_names_in_one_request(self):
        res = self.post([('files', ('p.png', png_bytes((1, 1, 1)), 'image/png')),
                         ('files', ('p.png', png_bytes((2, 2, 2)), 'image/png'))])
        self.assertEqual(sorted(a['file'] for a in res.json()['added']), ['p.png', 'p_1.png'])

    def test_201_files(self):
        res = self.post([('files', (f'{i}.png', png_bytes(), 'image/png')) for i in range(201)])
        self.assertEqual(res.status_code, 400)
        self.assertEqual([p.name for p in self.ds.iterdir() if p.is_file()], [])

    def test_bomb_and_truncated_are_rejected_without_leftovers(self):
        good = png_bytes()
        res = self.post([('files', ('bomb.png', bomb_png(60000, 60000), 'image/png')),
                         ('files', ('trunc.png', good[:len(good) // 2], 'image/png')),
                         ('files', ('empty.png', b'', 'image/png'))])
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body['added'], [], body)
        self.assertEqual([p.name for p in self.ds.iterdir() if p.is_file()], [])

    def test_gif_named_png_is_not_stored_as_png(self):
        buf = io.BytesIO()
        Image.new('P', (4, 4)).save(buf, format='GIF')
        res = self.post([('files', ('g.png', buf.getvalue(), 'image/png'))])
        self.assertEqual(res.json()['added'], [], 'a GIF is stored under a .png name')

    def test_dataset_name_symlink(self):
        link = self.ds.parent / '1_link'
        link.symlink_to(self.ds, target_is_directory=True)
        self.assertEqual(self.client.get('/api/datasets/1_link/images').status_code, 400)
        self.assertEqual(self.client.post('/api/datasets/1_link/images',
                                          files=[('files', ('a.png', png_bytes(), 'image/png'))]).status_code, 400)
        self.assertEqual(self.client.delete('/api/datasets/1_link/images', params={'file': 'x/a.png'}).status_code, 400)

    def test_delete_encoded_dotdot_and_nul(self):
        for raw in ('%2e%2e/x.png', 'x/%2e%2e/%2e%2e/x.png', 'x%00/a.png', '%2fetc/a.png', 'x/a.png%00'):
            res = self.client.delete(self.url + '?file=' + raw)
            self.assertIn(res.status_code, (400, 404), (raw, res.status_code))
        self.assertTrue((self.ds / 'x/a.png').exists())

    def test_delete_symlink_leaf_and_dangling(self):
        (self.ds / 'l.png').symlink_to(self.outside / 'o.png')
        self.assertEqual(self.remove('l.png').status_code, 400)
        self.assertTrue((self.outside / 'o.png').exists())
        (self.ds / 'd.png').symlink_to(self.outside / 'none.png')
        self.assertIn(self.remove('d.png').status_code, (400, 404))

    def test_delete_keeps_caption_when_a_sibling_image_shares_it(self):
        (self.ds / 'x/a.jpg').write_bytes(png_bytes())
        self.remove('x/a.png')
        caps = {i['file']: i['captioned'] for i in self.client.get(self.url).json()['images']}
        self.assertTrue(caps.get('x/a.jpg'), 'the caption of x/a.jpg was deleted with x/a.png')

    def test_delete_last_photo(self):
        self.remove('x/a.png')
        res = self.remove('y/a.png')
        self.assertEqual(res.json()['total'], 0)
        self.assertEqual(self.client.get(self.url).json()['images'], [])

    def test_delete_unlink_oserror_keeps_listing_honest(self):
        real = os.unlink
        def fake(p, *a, **k):
            if str(p).endswith(os.path.join('y', 'a.png')):
                raise PermissionError('x')
            return real(p, *a, **k)
        with patch.object(portal_app.os, 'unlink', fake):
            self.assertEqual(self.remove('y/a.png').status_code, 500)
        self.assertTrue((self.ds / 'y/a.png').exists())

    def test_upload_into_a_folder_with_unreadable_state_busy_check_is_before_write(self):
        with self.busy():
            res = self.post([('files', ('p.png', png_bytes(), 'image/png'))])
        self.assertEqual(res.status_code, 409)
        self.assertEqual([p.name for p in self.ds.iterdir() if p.is_file()], [])

    def test_long_name(self):
        res = self.post([('files', ('a' * 300 + '.png', png_bytes(), 'image/png'))])
        self.assertEqual(res.status_code, 200, res.text)

    def test_list_total_matches_after_non_image_junk(self):
        (self.ds / 'x/notes.md').write_text('hi')
        (self.ds / '.hidden.png').write_bytes(png_bytes())
        self.assertEqual(self.client.get(self.url).json()['total'], 3)


del Base
if __name__ == '__main__':
    unittest.main()
