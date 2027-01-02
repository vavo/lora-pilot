"""A damaged controlpilot-settings.json keeps ControlPilot locked, through the real app and its middleware."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

try:
    from fastapi.testclient import TestClient
    from apps.Portal import app as portal
except ModuleNotFoundError as exc:
    if exc.name not in {"fastapi", "httpx"}:
        raise
    portal = None

ORIGIN = {"Origin": "http://testserver"}


def damages(intact: bytes):
    """Each kind of damage: (name, function that damages the settings path)."""
    def write(data):
        return lambda path: path.write_bytes(data)

    def fields(**changes):
        data = json.loads(intact)
        for key, value in changes.items():
            if value is ...:
                data.pop(key)
            else:
                data[key] = value
        return write(json.dumps(data).encode())

    def folder(path):
        path.unlink()
        path.mkdir()

    return [
        ("empty", write(b"")),
        ("cut off", write(intact[: len(intact) // 2])),
        ("not JSON", write(b"not json")),
        ("not UTF-8", write(b"\xff\xfe{}")),
        ("a list", write(b"[]")),
        ("null", write(b"null")),
        ("too deep", write(b"[" * 100_000)),
        ("no read permission", lambda path: path.chmod(0)),
        ("a folder", folder),
        ("password on, no hash", fields(password_hash="")),
        ("password on, hash not a string", fields(password_hash=12)),
        ("password on, hash unknown", fields(password_hash="plain-text")),
        ("password on, no session secret", fields(session_secret=...)),
        ("password switch not a bool", fields(password_enabled="true")),
        ("password off, hash kept", fields(password_enabled=False)),
        ("hash without a switch", fields(password_enabled=...)),
        ("hash cut off", fields(password_hash=json.loads(intact)["password_hash"][:-10])),
        ("hash with other rounds", fields(password_hash=json.loads(intact)["password_hash"].replace("$200000$", "$2$"))),
        ("hash fields empty", fields(password_hash="pbkdf2_sha256$$$")),
        ("session secret not ASCII", fields(session_secret="\ud800")),
        ("a link to nothing", lambda path: (path.unlink(), path.symlink_to(path.with_name("gone.json")))),
    ]


@unittest.skipIf(portal is None, "Portal test dependencies unavailable")
class DamagedSettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.config = Path(self.tmp.name) / "config"
        self.config.mkdir()
        self.path = self.config / "controlpilot-settings.json"
        env = patch.dict(os.environ, {"WORKSPACE_ROOT": self.tmp.name, "CONTROLPILOT_SETTINGS_PATH": str(self.path)})
        env.start()
        self.addCleanup(env.stop)
        for name, value in [("CONFIG_DIR", self.config), ("CONTROLPILOT_SETTINGS_PATH", self.path)]:
            patcher = patch.object(portal, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.owner = TestClient(portal.app)
        self.stranger = TestClient(portal.app)
        for client in (self.owner, self.stranger):
            self.addCleanup(client.close)

    def set_password(self, password="test-password"):
        response = self.owner.post("/api/settings/password", json={"enabled": True, "password": password}, headers=ORIGIN)
        self.assertEqual(response.status_code, 200, response.text)
        return self.path.read_bytes()

    def restore(self):
        if self.path.is_symlink():
            self.path.unlink()
        elif self.path.is_dir():
            self.path.rmdir()
        elif self.path.exists():
            self.path.chmod(0o600)

    def assert_locked(self, client):
        message = client.get("/api/settings/auth/status").json()
        self.assertEqual((message["enabled"], message["authenticated"]), (True, False))
        self.assertIn(str(self.path), message["settings_damaged"])
        self.assertIn("Reload this page first", message["settings_damaged"])
        self.assertIn("delete this file", message["settings_damaged"])
        for method, url, body in [("get", "/api/settings", None), ("get", "/api/gallery/files", None),
                                  ("post", "/api/settings/ui", {"theme": "dark", "sidebar_compact": True}),
                                  ("post", "/api/settings/password", {"enabled": False}),
                                  ("post", "/api/settings/password", {"enabled": True, "password": "new"})]:
            response = client.request(method, url, json=body, headers=ORIGIN)
            self.assertEqual(response.status_code, 401, (method, url))
            self.assertEqual(response.json()["detail"], message["settings_damaged"])
        response = client.post("/api/settings/auth/login", json={"password": "test-password"})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"], message["settings_damaged"])
        self.assertNotIn("set-cookie", response.headers)
        with self.assertRaises(Exception):
            with client.websocket_connect("/ws/comfy"):
                pass
        self.assertTrue(portal._controlpilot_auth_enabled())
        self.assertFalse(portal._keeps_cache_header(_Request("/api/gallery/files/1/thumb"), _Response()))

    def test_each_damage_locks_owner_and_stranger_and_keeps_the_file(self):
        intact = self.set_password()
        for name, damage in damages(intact):
            if name == "no read permission" and os.geteuid() == 0:
                continue  # root reads the file anyway
            with self.subTest(damage=name):
                self.path.write_bytes(intact)
                damage(self.path)
                before = self.path.read_bytes() if self.path.is_file() and os.access(self.path, os.R_OK) else None
                try:
                    for client in (self.owner, self.stranger):
                        self.assert_locked(client)
                    if before is not None:
                        self.assertEqual(self.path.read_bytes(), before)
                    self.assertEqual(self.owner.get("/healthz").status_code, 200)
                finally:
                    self.restore()
        self.path.write_bytes(intact)
        self.assertEqual(self.owner.get("/api/settings").status_code, 200)  # Readable again: no restart needed.
        self.assertEqual(self.stranger.get("/api/settings").status_code, 401)

    def test_the_page_still_loads_to_show_the_lock_message(self):
        self.set_password()
        self.path.write_bytes(b"")
        for flag in ("0", "1"):
            with self.subTest(LP_REVIEW=flag), patch.dict(os.environ, {"LP_REVIEW": flag}):
                for url in ("/", "/index.html"):
                    response = self.stranger.get(url)
                    self.assertEqual(response.status_code, 200, url)
                    self.assertIn('id="auth-hint"', response.text)
                    self.assertNotIn("/review/pin-feedback.js", response.text)
                self.assertEqual(self.stranger.get("/review/pin-feedback.js").status_code, 404)
                self.assertEqual(self.stranger.get("/api/review").status_code, 401)

    def test_a_stranger_message_holds_no_file_content(self):
        intact = self.set_password()
        self.path.write_bytes(intact[: len(intact) - 20])
        text = json.dumps(self.stranger.get("/api/settings/auth/status").json())
        for value in json.loads(intact).values():
            if isinstance(value, str) and value:
                self.assertNotIn(value, text)

    def test_missing_intact_and_older_files_work_as_before(self):
        self.assertEqual(self.stranger.get("/api/settings").status_code, 200)  # A new pod: no password yet.
        self.assertIsNone(self.stranger.get("/api/settings/auth/status").json()["settings_damaged"])
        self.path.write_text(json.dumps({"theme": 5, "sidebar_compact": "yes"}))
        self.assertEqual(self.stranger.get("/api/settings").json()["theme"], "system")
        self.path.write_text(json.dumps({"password_enabled": False, "password_hash": "", "session_secret": "s",
                                         "theme": "dark"}))
        self.assertEqual(self.stranger.get("/api/settings").json()["theme"], "dark")
        intact = self.set_password()
        self.assertEqual(self.stranger.get("/api/settings").status_code, 401)
        self.assertEqual(self.stranger.get("/api/settings").json()["detail"], "ControlPilot password required")
        self.assertEqual(self.owner.get("/api/settings").status_code, 200)
        older = json.loads(intact)
        for key in ("spending_reminder_usd", "copilot_allow_all_urls", "starting_base_model", "copilot_bubble"):
            older.pop(key)
        older["theme"] = ["dark"]
        self.path.write_text(json.dumps(older))
        self.assertEqual(self.owner.get("/api/settings").status_code, 200)
        self.assertEqual(self.stranger.post("/api/settings/auth/login", json={"password": "wrong"}).status_code, 401)
        self.assertEqual(self.stranger.post("/api/settings/auth/login", json={"password": "test-password"}).status_code, 200)

    def test_saves_at_the_same_time_never_damage_the_file(self):
        """Two saves open their temp files before either writes; the longer one writes first."""
        import threading
        self.set_password()
        opened, replaced, long_written = threading.Barrier(2), threading.Barrier(2), threading.Event()
        real_open, real_write, real_replace = os.open, os.write, os.replace

        def open_(path, *args, **kwargs):
            fd = real_open(path, *args, **kwargs)
            if str(path).endswith(".tmp"):
                opened.wait(5)
            return fd

        def write(fd, data):
            if b"x" * 150 in bytes(data):
                written = real_write(fd, data)
                long_written.set()
                return written
            long_written.wait(5)
            return real_write(fd, data)

        def replace(*args):
            replaced.wait(5)
            return real_replace(*args)

        saves = [("/api/settings/ui", {"theme": "dark", "sidebar_compact": True, "starting_base_model": "x" * 150}),
                 ("/api/settings/shutdown-defaults", {"shutdown_mode": "stop", "hours": 1, "mins": 1, "secs": 1})]
        clients = [TestClient(portal.app, raise_server_exceptions=False, cookies=self.owner.cookies) for _ in saves]
        threads = [threading.Thread(target=client.post, args=save[:1], kwargs={"json": save[1]})
                   for client, save in zip(clients, saves)]
        with patch.object(portal.os, "open", open_), patch.object(portal.os, "write", write), \
                patch.object(portal.os, "replace", replace):
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
        self.assertIsNone(self.stranger.get("/api/settings/auth/status").json()["settings_damaged"])
        self.assertEqual(self.owner.get("/api/settings").status_code, 200)

    def test_delete_the_file_then_set_a_new_password(self):
        self.set_password()
        self.path.write_bytes(b"{")
        self.path.unlink()
        self.assertEqual(self.stranger.get("/api/settings").status_code, 200)
        self.set_password("new-password")
        self.assertEqual(self.stranger.get("/api/settings").status_code, 401)
        self.assertEqual(self.owner.get("/api/settings").status_code, 200)

    def test_repair_works_with_comfy_protection_on(self):
        self.set_password()
        portal._save_comfy_policy({"enabled": True, "token_hash": hashlib.sha256(b"token").hexdigest()})
        self.path.unlink()
        response = self.stranger.post("/api/settings/password", json={"enabled": True, "password": "x"},
                                      headers={"Origin": "https://evil.example"})
        self.assertEqual(response.status_code, 403)
        response = self.owner.post("/api/settings/password", json={"enabled": False}, headers=ORIGIN)
        self.assertEqual(response.status_code, 409)
        self.set_password("new-password")
        self.assertTrue(portal._comfy_policy()["enabled"])
        self.assertEqual(self.owner.get("/api/settings").status_code, 200)

    def test_repair_works_with_mcp_on(self):
        self.set_password()
        self.path.unlink()
        with patch.object(portal._mcp_runtime.store, "read", return_value={"enabled": True, "clients": {}, "plans": {}}):
            self.set_password("new-password")
            self.assertEqual(self.owner.post("/api/settings/password", json={"enabled": False}, headers=ORIGIN).status_code, 409)

    def test_mcp_settings_refuse_a_damaged_file(self):
        self.set_password()
        self.path.write_bytes(b"")
        with patch.object(portal._mcp_runtime.store, "read", return_value={"enabled": True, "clients": {}, "plans": {}}):
            client = TestClient(portal.app, raise_server_exceptions=False, cookies=self.owner.cookies)
            self.addCleanup(client.close)
            response = client.get("/api/settings/mcp")
        self.assertEqual(response.status_code, 403)
        self.assertNotIn("csrf", response.text)


class _Request:
    def __init__(self, path):
        self.url = type("Url", (), {"path": path})()
        self.query_params = {"v": "1"}


class _Response:
    status_code = 200
    headers = {"Cache-Control": "max-age=60"}


if __name__ == "__main__":
    unittest.main()
