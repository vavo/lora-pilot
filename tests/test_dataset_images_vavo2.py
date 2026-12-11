import io
import os
import unittest
from unittest.mock import patch

from PIL import Image

from tests.test_dataset_images_api import DatasetImagesApiTests as Base, png_bytes, portal_app


def fmt(format, **kw):
    buf = io.BytesIO()
    Image.new('RGB', (8, 8), (5, 6, 7)).save(buf, format=format, **kw)
    return buf.getvalue()


def mpo():
    buf = io.BytesIO()
    a = Image.new('RGB', (8, 8), (1, 2, 3))
    a.save(buf, format='MPO', save_all=True, append_images=[Image.new('RGB', (8, 8), (9, 9, 9))])
    return buf.getvalue()


class Round2(Base):
    def test_mpo_named_jpg_is_accepted(self):
        data = mpo()
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.format, 'MPO')
        res = self.post([('files', ('phone.jpg', data, 'image/jpeg'))])
        self.assertEqual(res.json()['rejected'], [], 'a phone MPO photo named .jpg is refused')

    def test_valid_formats_are_accepted(self):
        files = [('files', ('a.webp', fmt('WEBP'), 'image/webp')), ('files', ('b.bmp', fmt('BMP'), 'image/bmp')),
                 ('files', ('c.jpeg', fmt('JPEG'), 'image/jpeg')), ('files', ('d.gif', fmt('GIF'), 'image/gif')),
                 ('files', ('E.PNG', fmt('PNG'), 'image/png'))]
        body = self.post(files).json()
        self.assertEqual(body['rejected'], [])

    def test_mismatch_jpg_png_rejected(self):
        body = self.post([('files', ('x.jpg', fmt('PNG'), 'image/jpeg'))]).json()
        self.assertEqual(body['added'], [])

    def test_shared_caption_mixed_case_and_caption_ext(self):
        (self.ds / 'x/b.png').write_bytes(png_bytes()); (self.ds / 'x/b.caption').write_text('t')
        (self.ds / 'x/B.jpg').write_bytes(png_bytes())  # other stem on a case-sensitive disk
        self.remove('x/b.png')
        self.assertFalse((self.ds / 'x/b.caption').exists())  # B.jpg does not use b.caption
        (self.ds / 'x/c.png').write_bytes(png_bytes()); (self.ds / 'x/c.caption').write_text('t')
        (self.ds / 'x/c.webp').write_bytes(png_bytes())
        self.remove('x/c.png')
        self.assertTrue((self.ds / 'x/c.caption').exists())

    def _unreadable(self):
        real = os.scandir
        def fake(path='.'):
            if str(path).endswith('/y'):
                raise PermissionError(13, 'denied', str(path))
            return real(path)
        return patch('os.scandir', fake)

    def test_unreadable_folder_gives_500_on_all_three(self):
        with self._unreadable():
            self.assertEqual(self.client.get(self.url).status_code, 500)

    def test_delete_with_unreadable_folder_after_unlink_still_tells_the_truth(self):
        with self._unreadable():
            res = self.remove('x/a.png')
        gone = not (self.ds / 'x/a.png').exists()
        self.assertFalse(gone and res.status_code == 500, 'the file is gone but the answer is 500 (the page keeps the tile)')

    def test_post_with_unreadable_folder_after_save_still_tells_the_truth(self):
        with self._unreadable():
            res = self.post([('files', ('n.png', png_bytes(), 'image/png'))])
        saved = (self.ds / 'n.png').exists()
        self.assertFalse(saved and res.status_code == 500, 'the file is saved but the answer is 500')


del Base
if __name__ == '__main__':
    unittest.main()
