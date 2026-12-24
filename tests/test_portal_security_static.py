import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PORTAL_APP = ROOT / "apps" / "Portal" / "app.py"
DATASETS_API = ROOT / "apps" / "Portal" / "services" / "datasets_api.py"
TAGPILOT_API = ROOT / "apps" / "Portal" / "services" / "tagpilot_api.py"
LEGACY_TRAINPILOT = ROOT / "apps" / "Portal" / "services" / "legacy_trainpilot.py"
COPILOT_SIDECAR_APP = ROOT / "apps" / "CopilotSidecar" / "app.py"


class PortalSecurityStaticTests(unittest.TestCase):
    def test_secret_env_writer_uses_secure_atomic_write(self):
        text = PORTAL_APP.read_text(encoding="utf-8")
        match = re.search(r"def _write_secrets_env_vars\(.*?^def _read_secret_env_var", text, re.S | re.M)
        self.assertIsNotNone(match)
        writer = match.group(0)

        self.assertNotIn("write_text", writer)
        self.assertIn("os.open", writer)
        self.assertIn("0o600", writer)
        self.assertIn("os.replace", writer)

    def test_controlpilot_settings_writer_uses_private_atomic_write(self):
        text = PORTAL_APP.read_text(encoding="utf-8")
        helper = re.search(r"def _write_private_text\(.*?^def _write_controlpilot_settings", text, re.S | re.M)
        self.assertIsNotNone(helper)
        writer = re.search(r"def _write_controlpilot_settings\(.*?^def _merge_controlpilot_settings", text, re.S | re.M)
        self.assertIsNotNone(writer)

        helper_text = helper.group(0)
        writer_text = writer.group(0)
        self.assertNotIn("CONTROLPILOT_SETTINGS_PATH.write_text", writer_text)
        self.assertIn("_write_private_text(CONTROLPILOT_SETTINGS_PATH", writer_text)
        self.assertIn("os.open", helper_text)
        self.assertIn("0o600", helper_text)
        self.assertIn("os.replace", helper_text)
        self.assertIn("os.chmod", helper_text)

    def test_copilot_sidecar_config_writer_uses_private_atomic_write(self):
        text = COPILOT_SIDECAR_APP.read_text(encoding="utf-8")
        helper = re.search(r"def _write_private_text\(.*?^def _ensure_trusted_folder", text, re.S | re.M)
        self.assertIsNotNone(helper)
        writer = re.search(r"def _ensure_trusted_folder\(.*?^def _resolve_workspace_cwd", text, re.S | re.M)
        self.assertIsNotNone(writer)

        helper_text = helper.group(0)
        writer_text = writer.group(0)
        self.assertNotIn("cfg_path.write_text", writer_text)
        self.assertIn("_write_private_text(cfg_path", writer_text)
        self.assertIn("os.open", helper_text)
        self.assertIn("0o600", helper_text)
        self.assertIn("os.replace", helper_text)
        self.assertIn("os.chmod", helper_text)

    def test_dataset_file_iterator_resolves_existing_dataset_before_walk(self):
        text = DATASETS_API.read_text(encoding="utf-8")
        match = re.search(r"def _iter_dataset_files\(.*?^def _write_dataset_zip", text, re.S | re.M)
        self.assertIsNotNone(match)
        iterator = match.group(0)
        resolver = re.search(r"def _resolve_existing_dataset_dir\(.*?^def _iter_dataset_files", text, re.S | re.M)
        self.assertIsNotNone(resolver)

        self.assertIn("entries = sorted(os.listdir(dataset_root))", resolver.group(0))
        self.assertIn("dataset_root = _safe_dataset_path(_DATASET_ROOT)", iterator)
        self.assertIn("target_name = _resolve_existing_dataset_dir(root).name", iterator)
        self.assertIn("os.walk(dataset_root, followlinks=False)", iterator)
        self.assertNotIn("os.walk(dataset_dir", iterator)
        self.assertNotIn("os.scandir", iterator)

    def test_tagpilot_save_checks_canonical_dataset_root_at_file_sinks(self):
        text = TAGPILOT_API.read_text(encoding="utf-8")
        route = re.search(r"def tagpilot_save\(.*?^def tagpilot_save_item", text, re.S | re.M)
        self.assertIsNotNone(route)
        route_text = route.group(0)

        self.assertIn("dataset_root_resolved = os.path.realpath(str(datasets_api._DATASET_ROOT))", route_text)
        self.assertIn("target_resolved = os.path.realpath(str(target))", route_text)
        self.assertIn('target_resolved.startswith(os.path.join(dataset_root_resolved, ""))', route_text)
        self.assertIn("target.parent != dataset_root", route_text)
        self.assertIn("existing_target = _resolve_existing_dataset_dir(name)", route_text)
        self.assertIn("shutil.rmtree(existing_target", route_text)
        self.assertIn("tempfile.mkdtemp", route_text)
        self.assertIn("os.replace(staging_dir, target)", route_text)
        self.assertNotIn("shutil.rmtree(target", route_text)
        self.assertNotIn("target.mkdir", route_text)

    def test_trainpilot_artifact_paths_come_from_output_directory_entries(self):
        text = LEGACY_TRAINPILOT.read_text(encoding="utf-8")
        helper = re.search(r"def _tp_output_artifacts\(.*?^def _tp_lora_artifacts", text, re.S | re.M)
        self.assertIsNotNone(helper)
        helper_text = helper.group(0)

        self.assertIn("os.scandir(output_root)", helper_text)
        self.assertIn("os.scandir(output_entry.path)", helper_text)
        self.assertIn("Path(artifact_entry.path)", helper_text)

    def test_supervisor_commands_use_literal_allowlists(self):
        text = (ROOT / "apps" / "Portal" / "services" / "supervisor.py").read_text(encoding="utf-8")
        helper = re.search(r"def _run_supervisorctl\(.*?^def _default_service_updates_config", text, re.S | re.M)
        self.assertIsNotNone(helper)
        helper_text = helper.group(0)

        self.assertIn('safe_action = _SUPERVISOR_ACTIONS.get(action)', helper_text)
        self.assertIn('safe_name = _SUPERVISOR_SERVICE_NAMES.get(name)', helper_text)
        self.assertIn('cmd = [SUPERVISORCTL, safe_action]', helper_text)

    def test_controlpilot_auth_covers_non_api_control_routes(self):
        app_text = PORTAL_APP.read_text(encoding="utf-8")
        comfy_text = (ROOT / "apps" / "Portal" / "services" / "comfy.py").read_text(encoding="utf-8")
        self.assertIn('path.startswith(("/api/", "/dpipe/", "/proxy/comfy/"))', app_text)
        self.assertIn('auth_checker=_controlpilot_cookie_authenticated', app_text)
        self.assertIn('websocket.close(code=4401', comfy_text)

    def test_removed_copilot_view_is_not_a_second_ui(self):
        index = (ROOT / "apps" / "Portal" / "static" / "index.html").read_text(encoding="utf-8")
        self.assertNotIn('/js/copilot.js', index)
        self.assertFalse((ROOT / "apps" / "Portal" / "static" / "js" / "copilot.js").exists())
        self.assertFalse((ROOT / "apps" / "Portal" / "static" / "views" / "copilot.html").exists())


if __name__ == "__main__":
    unittest.main()
