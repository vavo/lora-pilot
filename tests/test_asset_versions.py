"""ControlPilot's index.html gets a content hash on each local script and stylesheet URL when the server serves it."""
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from apps.Portal.services.asset_versions import AssetVersions

STATIC = Path(__file__).resolve().parents[1] / "apps" / "Portal" / "static"


class AssetVersionsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "static"
        (self.root / "js").mkdir(parents=True)
        self.js = self.root / "js" / "app.js"
        self.js.write_text("one", encoding="utf-8")
        self.assets = AssetVersions(self.root)

    def page(self, body):
        (self.root / "index.html").write_text(body, encoding="utf-8")
        return self.assets.html()

    def test_changed_file_gets_a_new_token(self):
        before = self.assets.token("/js/app.js")
        stat = self.js.stat()
        self.js.write_text("owt", encoding="utf-8")  # The same size and mtime, as cp -p or rsync -a gives.
        os.utime(self.js, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        self.assertNotEqual(self.assets.token("/js/app.js"), before)

    def test_unchanged_file_keeps_its_token(self):
        first = self.assets.token("/js/app.js")
        self.assertRegex(first, r"^[0-9a-f]{12}$")
        self.assertEqual(self.assets.token("/js/app.js"), first)
        self.assertEqual(AssetVersions(self.root).token("/js/app.js"), first)  # The same content after a restart.

    def test_missing_file_keeps_the_page_and_drops_the_token(self):
        html = self.page('<script src="/js/gone.js?v=old"></script><script src="/js/app.js?v=old"></script>')
        self.assertIn('src="/js/gone.js"', html)
        self.assertRegex(html, r'src="/js/app\.js\?v=[0-9a-f]{12}"')
        self.assertEqual(self.assets.token("/js"), "")  # A folder, not a file.

    def test_path_outside_static_is_never_read(self):
        (self.base / "secret.js").write_text("secret", encoding="utf-8")
        (self.root / "js" / "link.js").symlink_to(self.base / "secret.js")
        read = mock.Mock(wraps=Path.read_bytes)
        with mock.patch.object(Path, "read_bytes", lambda p: read(p)):
            html = self.page('<script src="/../secret.js"></script><script src="/js/../../secret.js"></script>'
                             '<script src="/js/link.js"></script>')
        self.assertEqual(read.call_count, 0)
        self.assertNotIn("?v=", html)

    def test_only_local_script_and_stylesheet_urls_change(self):
        html = self.page('<script src="//cdn.example/js/app.js"></script><img src="/js/app.js.png">'
                         '<a href="#js/app.js">x</a><script src="https://example.com/js/app.js"></script>')
        self.assertNotIn("?v=", html)

    def test_page_is_not_cached(self):
        self.page('<link rel="stylesheet" href="/js/app.js">')
        response = self.assets.page()
        self.assertIn("no-store", response.headers["cache-control"])

    def test_shipped_index_has_no_hand_tokens_and_every_asset_gets_a_hash(self):
        index = (STATIC / "index.html").read_text(encoding="utf-8")
        self.assertNotIn("?v=", index, "The server adds the ?v= tokens. Do not write them in index.html.")
        urls = re.findall(r'\s(?:src|href)="(/[^"#]+\.(?:js|css))"', index)
        self.assertGreater(len(urls), 40)
        served = AssetVersions(STATIC).html()
        for url in urls:
            self.assertRegex(served, re.escape(url) + r'\?v=[0-9a-f]{12}"', url)


if __name__ == "__main__":
    unittest.main()
