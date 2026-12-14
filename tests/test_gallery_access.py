"""The Gallery keeps MediaPilot's access policy on upgrade (vavo, #40).

Three settings decide it: the ControlPilot password, the MediaPilot password and ComfyUI protection.
Each one is tested on its default value and on its other value.
"""
import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.Portal import app as portal
from apps.Portal.services import gallery_access

ROUTES = ['/api/gallery', '/api/gallery/counts', '/api/gallery/files/1', '/api/gallery/files/1/thumb',
          '/api/gallery/files/1/file', '/api/gallery/upscale']


class GalleryAccessTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / 'config').mkdir()
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop(gallery_access.KEY, None)
        for name, value in [('WORKSPACE_ROOT', self.root), ('CONFIG_DIR', self.root / 'config'),
                            ('CONTROLPILOT_SETTINGS_PATH', self.root / 'config/settings.json')]:
            patcher = patch.object(portal, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        opt = patch.object(gallery_access, 'env_files', lambda workspace: [Path(workspace) / 'apps/MediaPilot/.env'])
        opt.start()
        self.addCleanup(opt.stop)
        self.client = TestClient(portal.app)
        self.addCleanup(self.client.close)

    def mediapilot_env(self, text):
        path = self.root / 'apps/MediaPilot/.env'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def controlpilot_password(self):
        settings = portal._default_controlpilot_settings()
        settings.update(password_enabled=True, password_hash=portal._hash_controlpilot_password('cp-password'))
        portal._write_controlpilot_settings(settings)

    def comfy_protection(self, enabled):
        portal._save_comfy_policy({'enabled': enabled, 'token_hash': hashlib.sha256(b'comfy-token').hexdigest()})

    def statuses(self, **kwargs):
        return {route: self.client.get(route, **kwargs).status_code for route in ROUTES}

    def assert_locked(self, code=403):
        for route, status in self.statuses().items():
            self.assertEqual(status, code, route)

    def assert_open(self):
        for route, status in self.statuses().items():
            self.assertNotIn(status, (401, 403), route)

    # MediaPilot password: default (none) and set.

    def test_no_mediapilot_password_and_no_controlpilot_password_leaves_the_gallery_open(self):
        self.assert_open()
        self.assertEqual(self.client.get('/api/gallery/auth/status').json(), {'enabled': False, 'authenticated': True})

    def test_a_workspace_with_only_a_mediapilot_password_in_its_env_file_keeps_the_gallery_locked(self):
        self.mediapilot_env('MEDIAPILOT_OUTPUT_DIR=/workspace/outputs/comfy\nMEDIAPILOT_ACCESS_PASSWORD="old-secret"\n')
        self.assert_locked()
        self.assertEqual(self.client.get('/api/gallery').json()['gallery_locked'], True)
        self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': 'wrong'}).status_code, 403)
        self.assert_locked()
        self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': 'old-secret'}).status_code, 200)
        self.assert_open()
        self.assertTrue(self.client.get('/api/gallery/auth/status').json()['authenticated'])

    def test_a_mediapilot_password_in_the_environment_locks_the_gallery_and_wins_over_the_env_file(self):
        self.mediapilot_env('MEDIAPILOT_ACCESS_PASSWORD=file-secret\n')
        os.environ[gallery_access.KEY] = 'env-secret'
        self.assert_locked()
        self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': 'file-secret'}).status_code, 403)
        self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': 'env-secret'}).status_code, 200)
        self.assert_open()
        os.environ[gallery_access.KEY] = ''  # MediaPilot read an empty variable as no password.
        self.client.cookies.clear()
        self.assert_open()

    def test_the_env_file_is_read_as_python_dotenv_read_it(self):
        # Review finding: export, spaces around = and an inline comment lost or broke the password.
        for line, password in (('export MEDIAPILOT_ACCESS_PASSWORD=export-secret', 'export-secret'),
                               ('MEDIAPILOT_ACCESS_PASSWORD = spaced-secret', 'spaced-secret'),
                               ('MEDIAPILOT_ACCESS_PASSWORD=inline-secret # my note', 'inline-secret'),
                               ("MEDIAPILOT_ACCESS_PASSWORD='quoted # secret'", 'quoted # secret')):
            with self.subTest(line=line):
                self.client.cookies.clear()
                self.mediapilot_env(f'# MediaPilot\n{line}\n')
                self.assert_locked()
                self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': password}).status_code, 200)
                self.assert_open()

    def test_a_generate_image_saved_to_the_gallery_needs_the_gallery_password(self):
        # Review finding: /api/generate/jobs/{id}/image served the Gallery copy with the ControlPilot login only.
        jobs = {'saved': {'image': 'image.png', 'gallery': 'LoRA-Pilot/Generate/saved.png'}, 'kept': {'image': 'image.png'}}

        def get(job_id):
            if job_id not in jobs:
                raise portal.HTTPException(404, 'Job not found')
            return jobs[job_id]

        with patch.object(portal._generator, 'get', side_effect=get):
            os.environ[gallery_access.KEY] = 'secret'
            self.assertEqual(self.client.get('/api/generate/jobs/saved/image').status_code, 403)
            self.assertNotEqual(self.client.get('/api/generate/jobs/kept/image').status_code, 403)
            self.assertEqual(self.client.get('/api/generate/jobs/missing/image').status_code, 404)
            self.client.post('/api/gallery/auth/login', json={'password': 'secret'})
            self.assertNotEqual(self.client.get('/api/generate/jobs/saved/image').status_code, 403)
            os.environ.pop(gallery_access.KEY)
            self.client.cookies.clear()
            self.assertNotEqual(self.client.get('/api/generate/jobs/saved/image').status_code, 403)

    def test_a_placeholder_or_an_empty_mediapilot_password_is_no_password(self):
        for value in ('', 'changeme', '"password"', 'your_password_here'):
            with self.subTest(value=value):
                self.mediapilot_env(f'MEDIAPILOT_ACCESS_PASSWORD={value}\n')
                self.assert_open()

    def test_an_unreadable_mediapilot_env_file_keeps_the_gallery_locked(self):
        # vavo, #40: a read error read as an empty password and opened the Gallery.
        self.mediapilot_env('MEDIAPILOT_ACCESS_PASSWORD=secret\n')
        path = self.root / 'apps/MediaPilot/.env'
        for name, error in (('permission', PermissionError(13, 'Permission denied')), ('io', OSError(5, 'I/O error'))):
            with self.subTest(error=name), patch.object(gallery_access, 'open', side_effect=error, create=True):
                self.assert_locked()
                self.assertEqual(self.client.get('/api/gallery/auth/status').json(), {'enabled': True, 'authenticated': False})
                self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': 'secret'}).status_code, 503)
        path.write_bytes(b'MEDIAPILOT_ACCESS_PASSWORD=\xff\xfe\n')  # Not UTF-8: also a read error.
        self.assert_locked()
        path.write_text('MEDIAPILOT_ACCESS_PASSWORD=\n')  # Readable and empty: no password, as in MediaPilot.
        self.assert_open()
        path.unlink()  # No file at all: no password.
        self.assert_open()

    def test_a_session_cookie_holds_a_random_token_not_a_value_derived_from_the_password(self):
        os.environ[gallery_access.KEY] = 'secret'
        first = self.client.post('/api/gallery/auth/login', json={'password': 'secret'}).cookies[gallery_access.COOKIE]
        self.client.cookies.clear()
        second = self.client.post('/api/gallery/auth/login', json={'password': 'secret'}).cookies[gallery_access.COOKIE]
        self.assertNotEqual(first, second)
        self.assertNotIn('secret', first)
        self.client.cookies.clear()
        self.client.cookies.set(gallery_access.COOKIE, 'forged')
        self.assert_locked()
        self.client.cookies.set(gallery_access.COOKIE, first)
        self.assert_open()

    def test_a_changed_mediapilot_password_ends_the_old_session(self):
        os.environ[gallery_access.KEY] = 'first'
        self.client.post('/api/gallery/auth/login', json={'password': 'first'})
        self.assert_open()
        os.environ[gallery_access.KEY] = 'second'
        self.assert_locked()
        os.environ[gallery_access.KEY] = 'first'  # Changed back: the old session stays ended.
        self.assert_locked()
        self.client.post('/api/gallery/auth/login', json={'password': 'first'})
        old = self.client.cookies.get(gallery_access.COOKIE)
        os.environ[gallery_access.KEY] = 'second'
        with TestClient(portal.app) as other:  # Another browser, with no old cookie, sees the new password first.
            self.assertEqual(other.get('/api/gallery/auth/status').json()['authenticated'], False)
        os.environ[gallery_access.KEY] = 'first'
        self.client.cookies.set(gallery_access.COOKIE, old)
        self.assert_locked()

    def test_a_password_change_seen_first_by_login_ends_the_old_session(self):
        # vavo, #40: login() issued a new token without ending the sessions of the old password.
        os.environ[gallery_access.KEY] = 'first'
        self.client.post('/api/gallery/auth/login', json={'password': 'first'})
        old = self.client.cookies.get(gallery_access.COOKIE)
        os.environ[gallery_access.KEY] = 'second'
        with TestClient(portal.app) as other:  # The first request after the change is a login.
            self.assertEqual(other.post('/api/gallery/auth/login', json={'password': 'second'}).status_code, 200)
        os.environ[gallery_access.KEY] = 'first'  # Changed back: the old session stays ended.
        self.client.cookies.set(gallery_access.COOKIE, old)
        self.assert_locked()
        self.client.cookies.clear()
        self.client.post('/api/gallery/auth/login', json={'password': 'first'})
        old = self.client.cookies.get(gallery_access.COOKIE)
        os.environ[gallery_access.KEY] = 'second'
        with TestClient(portal.app) as other:  # A wrong login also sees the new password.
            self.assertEqual(other.post('/api/gallery/auth/login', json={'password': 'first'}).status_code, 403)
        os.environ[gallery_access.KEY] = 'first'
        self.client.cookies.set(gallery_access.COOKIE, old)
        self.assert_locked()

    def test_a_password_cleared_and_set_again_ends_the_old_session(self):
        for first_seen_by in ('status', 'login', 'gallery'):
            with self.subTest(first_seen_by=first_seen_by):
                self.client.cookies.clear()
                os.environ[gallery_access.KEY] = 'secret'
                self.client.post('/api/gallery/auth/login', json={'password': 'secret'})
                old = self.client.cookies.get(gallery_access.COOKIE)
                self.assert_open()
                os.environ[gallery_access.KEY] = ''  # Cleared on purpose: the Gallery is open to all.
                with TestClient(portal.app) as other:
                    if first_seen_by == 'status':
                        self.assertEqual(other.get('/api/gallery/auth/status').json(), {'enabled': False, 'authenticated': True})
                    elif first_seen_by == 'login':
                        self.assertEqual(other.post('/api/gallery/auth/login', json={'password': 'x'}).json(),
                                         {'enabled': False, 'authenticated': True})
                    else:
                        self.assertNotIn(other.get('/api/gallery/counts').status_code, (401, 403))
                os.environ[gallery_access.KEY] = 'secret'  # The same password comes back: the old session stays ended.
                self.client.cookies.set(gallery_access.COOKIE, old)
                self.assert_locked()

    def test_a_login_that_read_the_old_password_adds_no_session_after_a_change(self):
        # Breaking review: a login hashed the old password, a change ended the old sessions, then the login added one.
        import threading
        os.environ[gallery_access.KEY] = 'old'
        hashing, go_on, result = threading.Event(), threading.Event(), {}
        real = gallery_access.digest

        def slow_digest(password):
            if password == 'old' and not hashing.is_set():
                hashing.set()
                go_on.wait(5)
            return real(password)

        def login():
            with TestClient(portal.app) as client:
                result['response'] = client.post('/api/gallery/auth/login', json={'password': 'old'})
                result['cookie'] = client.cookies.get(gallery_access.COOKIE)
        with patch.object(gallery_access, 'digest', slow_digest):
            thread = threading.Thread(target=login)
            thread.start()
            self.assertTrue(hashing.wait(5))
            os.environ[gallery_access.KEY] = 'new'
            self.assertFalse(self.client.get('/api/gallery/auth/status').json()['authenticated'])
            go_on.set()
            thread.join(10)
        self.assertEqual(result['response'].status_code, 403)
        os.environ[gallery_access.KEY] = 'old'
        self.client.cookies.set(gallery_access.COOKIE, result['cookie'] or 'none')
        self.assert_locked()

    def test_concurrent_logins_at_the_session_cap_all_succeed(self):
        import threading
        os.environ[gallery_access.KEY] = 'secret'
        statuses = []
        with patch.object(gallery_access, 'MAX_SESSIONS', 3), patch.dict(gallery_access.SESSIONS, clear=True):
            def login():
                client = TestClient(portal.app)
                for _ in range(4):
                    statuses.append(client.post('/api/gallery/auth/login', json={'password': 'secret'}).status_code)
                client.close()
            threads = [threading.Thread(target=login) for _ in range(6)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
            self.assertLessEqual(len(gallery_access.SESSIONS), 3)
        self.assertEqual(statuses, [200] * 24)

    def test_the_auth_routes_and_other_api_routes_stay_reachable_while_the_gallery_is_locked(self):
        os.environ[gallery_access.KEY] = 'secret'
        self.assertEqual(self.client.get('/api/gallery/auth/status').json(), {'enabled': True, 'authenticated': False})
        self.assertNotEqual(self.client.get('/api/settings').status_code, 403)
        self.assertNotEqual(self.client.get('/api/gallery-other').status_code, 403)

    # ControlPilot password: default (off) and on.

    def test_the_controlpilot_password_comes_first_and_the_mediapilot_password_still_applies_after_it(self):
        self.controlpilot_password()
        self.assert_locked(401)
        self.assertEqual(self.client.post('/api/settings/auth/login', json={'password': 'cp-password'}).status_code, 200)
        self.assert_open()  # No MediaPilot password: the ControlPilot login is enough, as before.
        self.mediapilot_env('MEDIAPILOT_ACCESS_PASSWORD=old-secret\n')
        self.assert_locked(403)  # 403, not 401: the ControlPilot login gate stays closed.
        self.client.post('/api/gallery/auth/login', json={'password': 'old-secret'})
        self.assert_open()

    def test_the_gallery_login_needs_the_controlpilot_login_first(self):
        self.controlpilot_password()
        os.environ[gallery_access.KEY] = 'secret'
        self.assertEqual(self.client.post('/api/gallery/auth/login', json={'password': 'secret'}).status_code, 401)

    # ComfyUI protection: default (off) and on. It guards ComfyUI only and opens nothing in the Gallery.

    def test_comfy_protection_on_or_off_does_not_change_the_gallery_lock(self):
        os.environ[gallery_access.KEY] = 'secret'
        for enabled in (False, True):
            with self.subTest(protection=enabled):
                self.comfy_protection(enabled)
                self.assert_locked()
                bearer = {'Authorization': 'Bearer comfy-token'}
                for route, status in self.statuses(headers=bearer).items():
                    self.assertEqual(status, 403, f'{route} with the ComfyUI token')
        os.environ.pop(gallery_access.KEY)
        for enabled in (False, True):
            with self.subTest(protection=enabled, password=False):
                self.comfy_protection(enabled)
                self.assert_open()


if __name__ == '__main__':
    unittest.main()
