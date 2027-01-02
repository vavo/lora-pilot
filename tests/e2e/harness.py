"""Start ControlPilot for one browser test and give it a Playwright page.

Local run (default): the real app from this checkout on a free port, with a new empty workspace and the fake
services of fakes/app.py. Nothing needs a GPU or the network.

LP_E2E_BASE_URL=http://host:port: the tests drive that running box instead (for example the pod check with the
real ComfyUI). Nothing local starts and nothing is seeded. The tests then make real downloads, generations and
trainings on that box, so use it only on a test pod.

Other switches:
- LP_E2E_PASSWORD: the ControlPilot password of the box at LP_E2E_BASE_URL, when it has one.
- LP_E2E_HEADED=1 shows the browser.
- LP_E2E_KEEP=1 keeps the temp workspace and prints its path.
- On a failure, a screenshot and the server log go to $LP_E2E_ARTIFACTS (default /tmp/lp-e2e-artifacts).
"""
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FAKES = Path(__file__).resolve().parent / 'fakes'
BASE_URL = os.environ.get('LP_E2E_BASE_URL', '').rstrip('/')
ARTIFACTS = Path(os.environ.get('LP_E2E_ARTIFACTS', tempfile.gettempdir() + '/lp-e2e-artifacts'))

try:
    from playwright.sync_api import sync_playwright
except ImportError:  # The normal unit-test run has no Playwright; the e2e job installs it.
    sync_playwright = None

STUBS = {
    # Every service reports RUNNING. Start, stop and restart only change that state.
    'supervisorctl': '''#!/bin/sh
s=$(dirname "$0")/../state
show() { st=$(cat "$s/$1" 2>/dev/null || echo RUNNING)
  if [ "$st" = RUNNING ]; then printf '%-25s RUNNING   pid 4242, uptime 1:02:03\\n' "$1"; else printf '%-25s STOPPED   Not started\\n' "$1"; fi; }
cmd=${1:-}; shift || true
case "$cmd" in
status) for n in "$@"; do show "$n"; done ;;
start|restart) for n in "$@"; do echo RUNNING > "$s/$n"; echo "$n: started"; done ;;
stop) for n in "$@"; do echo STOPPED > "$s/$n"; echo "$n: stopped"; done ;;
esac
exit 0
''',
    # One idle 24 GB GPU and no compute processes.
    'nvidia-smi': '''#!/bin/sh
case "$*" in
*query-gpu*) echo "0, NVIDIA RTX A5000 (e2e fake), 0, 0, 512, 24576" ;;
esac
exit 0
''',
}


# Variables that the server may take from the parent: the interpreter and locale, nothing that names a path or a secret.
INHERITED = ('LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'CI', 'E2E_PULL_SECONDS')


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class Server:
    """The app in a subprocess: a workspace in a temp folder, fake binaries first on PATH."""

    def __init__(self, env=None):
        self.dir = Path(tempfile.mkdtemp(prefix='lp-e2e-'))
        self.workspace = self.dir / 'workspace'
        for path in (self.workspace, self.dir / 'bin', self.dir / 'state'):
            path.mkdir(parents=True)
        for name, body in STUBS.items():
            (self.dir / 'bin' / name).write_text(body)
            (self.dir / 'bin' / name).chmod(0o755)
        # Two free ports next to each other are not guaranteed; pick each one on its own.
        self.port, comfy_port = free_port(), free_port()
        self.url = f'http://127.0.0.1:{self.port}'
        # Training: the Portal starts this fake script, with this Python, like it starts Kohya.
        kohya = self.dir / 'kohya'
        (kohya / 'sd-scripts').mkdir(parents=True)
        shutil.copy(FAKES / 'fake_trainer.py', kohya / 'sd-scripts/train_network.py')  # The SD 1.5 script.
        (self.dir / 'kohya-site').mkdir()
        shutil.copy(FAKES / 'fake_transformers.py', self.dir / 'kohya-site/transformers.py')  # For the tokenizer check.
        # The server gets only these variables. Nothing from the parent environment, so a path such as MODELS_DIR
        # or HF_TOKEN set on this machine can never point the run at real files or a real account.
        inherited = {key: os.environ[key] for key in INHERITED if key in os.environ}
        ws = self.workspace
        self.env = {**inherited, 'PATH': f'{self.dir / "bin"}:{os.environ["PATH"]}',
                    'WORKSPACE_ROOT': str(ws), 'MODELS_DIR': str(ws / 'models'),
                    'MODELS_MANIFEST': str(ws / 'config/models.manifest'),
                    'DEFAULT_MODELS_MANIFEST': str(REPO / 'config/models.manifest.default'),
                    'KOHYA_ROOT': str(kohya), 'TRAINPILOT_PYTHON_BIN': sys.executable, 'HOME': str(self.dir / 'home'), 'HF_HOME': str(self.dir / 'home/hf'),
                    'COMFY_PORT': str(comfy_port), 'CP_PREVIEW_STEP_SECONDS': '0.05', 'PYTHONUNBUFFERED': '1', **(env or {})}
        self.proc = None

    def start(self):
        self.log = open(self.dir / 'server.log', 'wb')
        self.proc = subprocess.Popen(
            [sys.executable, '-m', 'uvicorn', 'app:app', '--app-dir', str(FAKES), '--host', '127.0.0.1',
             '--port', str(self.port), '--log-level', 'warning'],
            cwd=REPO, env={**self.env, 'PYTHONPATH': f'{REPO}:{self.dir / "kohya-site"}', 'LP_E2E_EXIT_WITH_PARENT': '1'},
            stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                break
            try:
                # No proxy: a HTTP_PROXY in the shell must not stand between the harness and 127.0.0.1.
                with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(self.url + '/healthz', timeout=2):
                    return self
            except OSError:
                time.sleep(0.2)
        self.stop()
        log = (self.dir / 'server.log').read_text()[-4000:]
        self.cleanup()
        raise RuntimeError('ControlPilot did not start:\n' + log)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(10)
        if self.proc and self.proc.stdin:
            self.proc.stdin.close()
        if getattr(self, 'log', None):
            self.log.close()

    def cleanup(self):
        if os.environ.get('LP_E2E_KEEP') == '1':
            print(f'\nLP_E2E_KEEP: workspace kept in {self.dir}', file=sys.stderr)
        else:
            shutil.rmtree(self.dir, ignore_errors=True)


@unittest.skipIf(sync_playwright is None, 'Playwright is not installed (pip install playwright, then playwright install chromium)')
class BrowserTest(unittest.TestCase):
    """One server and one browser per test class; a new page per test."""

    server = None
    local = not BASE_URL

    @classmethod
    def setUpClass(cls):
        # Each resource registers its own cleanup at once: tearDownClass does not run when setUpClass fails,
        # and a crashed browser must not keep the server alive.
        if cls.local:
            server = Server()
            cls.addClassCleanup(server.cleanup)
            cls.addClassCleanup(server.stop)
            cls.seed(server.workspace)
            cls.server = server.start()
            cls.base_url = cls.server.url
        else:
            cls.base_url = BASE_URL
        cls.pw = sync_playwright().start()
        cls.addClassCleanup(cls.pw.stop)
        # Keep the Chromium sandbox on. GitHub's Ubuntu runners block the user namespaces that it needs,
        # so CI (a throwaway VM that opens only this app) uses the headless shell without it.
        ci = os.environ.get('CI') == 'true'
        cls.browser = cls.pw.chromium.launch(headless=os.environ.get('LP_E2E_HEADED') != '1',
                                             channel=None if ci else 'chromium', chromium_sandbox=not ci)
        cls.addClassCleanup(cls.browser.close)

    # Playwright turns off the browser cache while a route is set. A test that measures the cache sets this False,
    # and must check that no request left 127.0.0.1.
    block_offsite = True

    @classmethod
    def seed(cls, workspace):
        """Put files into the empty local workspace before the server starts. A real box is never seeded."""

    def setUp(self):
        self.context = self.browser.new_context(base_url=self.base_url, viewport={'width': 1440, 'height': 900})
        self.context.set_default_timeout(15_000)
        password = os.environ.get('LP_E2E_PASSWORD')
        if password and not self.local:
            # A real box with a ControlPilot password: log in once; the session cookie stays in this context.
            answer = self.context.request.post('/api/settings/auth/login', data={'password': password})
            self.assertTrue(answer.ok, f'Login to {self.base_url} failed: {answer.status}')
        self.addCleanup(self.context.close)
        if self.local and self.block_offsite:
            # No network in the local run. TagPilot loads JSZip and Cropper from a CDN with blocking script tags;
            # a slow CDN would leave its frame empty. These paths use neither, so the requests fail at once.
            self.context.route(re.compile(r'^https?://(?!127\.0\.0\.1[:/])'), lambda route: route.abort())
        self.page = self.context.new_page()
        self.errors = []
        self.watch_errors(self.page)

    def watch_errors(self, page):
        """Record each uncaught JavaScript error of this page. A test that opens another tab calls it for that tab."""
        page.on('pageerror', lambda error: self.errors.append(str(error)))

    def run(self, result=None):
        # Count failures before and after: tearDown cannot see this test's outcome on Python 3.11+.
        result = result or self.defaultTestResult()
        self._failures_before = len(result.failures) + len(result.errors)
        self._result = result
        return super().run(result)

    def tearDown(self):
        result = self._result
        if len(result.failures) + len(result.errors) > self._failures_before:
            ARTIFACTS.mkdir(parents=True, exist_ok=True)
            name = self.id().rsplit('.', 2)[-2] + '.' + self._testMethodName
            try:
                self.page.screenshot(path=str(ARTIFACTS / f'{name}.png'), full_page=True)
            except Exception:
                pass
            if self.server:
                shutil.copy(self.server.dir / 'server.log', ARTIFACTS / f'{name}.server.log')

    def assert_no_page_errors(self):
        self.assertEqual(self.errors, [], 'The page threw uncaught JavaScript errors')

    def require_local(self, why):
        if not self.local:
            self.skipTest(f'Needs the local fake services: {why}')

    def generate(self, prompt, timeout):
        """Press Generate and wait for the image of this job, not an older image that the stage still shows."""
        page = self.page
        page.locator('#gen-prompt').fill(prompt)
        with page.expect_response(lambda r: r.request.method == 'POST' and r.url.endswith('/api/generate/jobs')) as answer:
            page.locator('#gen-go').click()
        self.assertTrue(answer.value.ok, f'POST /api/generate/jobs answered {answer.value.status}')
        job = answer.value.json()['id']
        image = page.locator(f'#gen-stage .gen-frame img[src="/api/generate/jobs/{job}/image"]')
        self.wait_loaded(image, timeout)
        self.assertIn(prompt, page.locator('#gen-stage .gen-p').inner_text())
        return job, image

    def wait_loaded(self, image, timeout=None):
        """The image is decoded, not only in the DOM. A broken image fails at once; a pending one within timeout.

        complete with naturalWidth 0 means the browser gave up on it (an error, or not an image). Playwright's
        wait_for_function polls with a timeout, so a load that never ends cannot hang the run.
        """
        image.wait_for(timeout=timeout)
        handle = image.element_handle(timeout=timeout)
        state = self.page.wait_for_function(
            'img => img.complete ? (img.naturalWidth > 0 ? "loaded" : "broken") : false', arg=handle,
            timeout=timeout if timeout is not None else 15_000).json_value()
        if state != 'loaded':
            raise AssertionError(f'The image failed to load: {handle.get_attribute("src")}')

    def get_model(self, name, label, timeout):
        """Install a catalog model through the Models page, unless it is installed already.

        The Add new models tab lists every model, so this works on a fresh box and on a box with other models.
        """
        page = self.page
        page.goto('/#models')
        page.locator('#models-tab-add').click()
        page.locator('#models-search').fill(label)
        row = page.locator('#models-panel .models-row').filter(
            has=page.locator(f'button[data-model-action="select"][data-model-value="{name}"]'))
        row.wait_for()
        # Get, or Retry after a failed download. A download that already runs shows a disabled button: wait for it.
        get = row.locator('button[data-model-action="download"]:not([disabled])')
        if get.count():
            get.click()
        row.get_by_text('Installed', exact=True).wait_for(timeout=timeout)
