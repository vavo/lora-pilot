"""Checks of the harness itself: it must not touch files outside its temp workspace, and its waits must end.

vavo's review of #100: an inherited MODELS_DIR or MODELS_MANIFEST sent fake downloads into a real folder, and
the image wait never settled for an image that had already failed.
"""
import os
import shutil
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

import harness
from harness import BrowserTest, Server

# Every path variable that ControlPilot or its services read. Each one points at a real folder outside the run.
PATH_VARIABLES = (
    'MODELS_DIR', 'MODELS_MANIFEST', 'CONFIG_DIR', 'CONTROLPILOT_SETTINGS_PATH', 'GALLERY_DB_FILE', 'MEDIAPILOT_DB_FILE',
    'SERVICE_UPDATES_CONFIG_PATH', 'SERVICE_UPDATES_ROLLBACK_LOG_PATH', 'SERVICE_AUTOSTART_CONFIG_PATH',
    'SUPERVISOR_CONFIG_PATH', 'TENSORBOARD_ROOT_LOGDIR', 'DIFFPIPE_LOGDIR', 'DIFFPIPE_APP_DIR', 'DIFFPIPE_REPO_DIR',
    'KOHYA_TENSORBOARD_LOGDIR', 'AI_TOOLKIT_TENSORBOARD_LOGDIR', 'TRAINPILOT_TENSORBOARD_LOGDIR', 'DOCS_ROOT',
    'DEEPSPEED_BIN', 'HF_HOME', 'HF_TOKEN', 'RUNPOD_POD_ID', 'RUNPOD_API_KEY', 'COPILOT_SIDECAR_URL', 'MCP_PUBLIC_URL',
)


class ServerEnvironment(unittest.TestCase):
    def setUp(self):
        self.outside = Path(tempfile.mkdtemp(prefix='lp-e2e-outside-'))
        self.addCleanup(shutil.rmtree, self.outside, True)
        self.sentinel = self.outside / 'checkpoints' / 'RealVisXL_V5.0_fp16.safetensors'
        self.sentinel.parent.mkdir()
        self.sentinel.write_bytes(b'sentinel: a real model file')
        self.manifest = self.outside / 'models.manifest'
        self.manifest.write_text('# sentinel manifest\n')
        self.saved = {name: os.environ.get(name) for name in PATH_VARIABLES}
        self.addCleanup(self.restore)
        for name in PATH_VARIABLES:
            os.environ[name] = str(self.outside / name.lower())
        os.environ['MODELS_DIR'] = str(self.outside)
        os.environ['MODELS_MANIFEST'] = str(self.manifest)

    def restore(self):
        for name, value in self.saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    def test_no_path_from_the_parent_environment_reaches_the_server(self):
        server = Server()
        self.addCleanup(server.cleanup)
        for name in PATH_VARIABLES:
            value = server.env.get(name)
            self.assertTrue(value is None or str(self.outside) not in value, f'{name}={value} leaks into the server')
        self.assertEqual(server.env['MODELS_DIR'], str(server.workspace / 'models'))
        self.assertEqual(server.env['MODELS_MANIFEST'], str(server.workspace / 'config/models.manifest'))

    def test_a_fake_download_writes_only_inside_the_temp_workspace(self):
        server = Server().start()
        self.addCleanup(server.cleanup)
        self.addCleanup(server.stop)
        before = self.sentinel.read_bytes(), self.manifest.read_text()
        request = urllib.request.Request(server.url + '/api/models/realvisxl-v5/pull/start', method='POST')
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=10) as answer:
            self.assertLess(answer.status, 300)
        target = server.workspace / 'models/checkpoints/RealVisXL_V5.0_fp16.safetensors'
        deadline = time.monotonic() + 30
        while not target.is_file() and time.monotonic() < deadline:
            time.sleep(0.2)
        self.assertTrue(target.is_file(), 'The fake download did not write into the temp workspace')
        self.assertEqual((self.sentinel.read_bytes(), self.manifest.read_text()), before)
        self.assertEqual(sorted(p.name for p in self.outside.iterdir()), ['checkpoints', 'models.manifest'])


class FakePullTarget(unittest.TestCase):
    """The fake pull refuses a target outside the models folder before it creates or opens anything."""

    def test_a_target_outside_the_models_folder_is_refused_and_left_untouched(self):
        sys.path.insert(0, str(harness.FAKES))
        self.addCleanup(sys.path.remove, str(harness.FAKES))
        from fakes_target import safe_target  # noqa: E402  (the check of fakes/app.py, without the app)
        root = Path(tempfile.mkdtemp(prefix='lp-e2e-models-'))
        outside = Path(tempfile.mkdtemp(prefix='lp-e2e-outside-'))
        self.addCleanup(shutil.rmtree, root, True)
        self.addCleanup(shutil.rmtree, outside, True)
        sentinel = outside / 'real.safetensors'
        sentinel.write_bytes(b'sentinel')
        (root / 'checkpoints').mkdir()
        (root / 'checkpoints' / 'link').symlink_to(outside, target_is_directory=True)
        self.assertEqual(safe_target(root, root / 'checkpoints', 'a.safetensors'), (root / 'checkpoints/a.safetensors').resolve())
        for folder, name in [(outside, 'real.safetensors'), (root / 'checkpoints', '../../x.safetensors'),
                             (root / 'checkpoints/link', 'real.safetensors'), (root, '/etc/passwd')]:
            with self.assertRaises(ValueError, msg=f'{folder} / {name}'):
                safe_target(root, folder, name)
        self.assertEqual(sentinel.read_bytes(), b'sentinel')
        self.assertEqual([p.name for p in outside.iterdir()], ['real.safetensors'])


class ImageWait(BrowserTest):
    """wait_loaded must fail at once for a broken image and within its bound for one that never finishes."""

    def setUp(self):
        super().setUp()
        self.page.route('**/never.png', lambda route: None)  # Never answered: the image stays pending.

    def test_an_image_that_already_failed_fails_at_once(self):
        self.page.goto('/healthz')
        self.page.set_content('<img id="x" src="/missing-image.png">')
        self.page.wait_for_function('document.getElementById("x").complete')  # The error has fired already.
        started = time.monotonic()
        with self.assertRaisesRegex(Exception, 'failed to load'):
            self.wait_loaded(self.page.locator('#x'), timeout=30_000)
        self.assertLess(time.monotonic() - started, 5)

    def test_an_image_that_never_finishes_fails_within_the_bound(self):
        self.page.goto('/healthz')
        self.page.set_content('<img id="x" src="/never.png">', wait_until='domcontentloaded')
        started = time.monotonic()
        with self.assertRaises(Exception):
            self.wait_loaded(self.page.locator('#x'), timeout=2_000)
        self.assertLess(time.monotonic() - started, 10)

    def test_a_good_image_passes(self):
        self.page.goto('/healthz')
        self.page.set_content('<img id="x" src="/logo.svg">')
        self.wait_loaded(self.page.locator('#x'), timeout=10_000)
