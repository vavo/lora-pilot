import asyncio
import unittest
from unittest.mock import patch

try:
    from apps.Portal import app as portal_app
    from apps.Portal.services import tagpilot_api
except ModuleNotFoundError as exc:
    if exc.name == "fastapi":
        portal_app = None
    else:
        raise


class PortalApiContractsTests(unittest.TestCase):
    def setUp(self):
        if portal_app is None:
            self.skipTest("FastAPI is not installed in this test environment")

    def test_set_hf_token_accepts_body_and_query(self):
        payload = portal_app.HfTokenRequest(token="  body-token ")
        with patch.object(portal_app, "_write_secrets_env_vars") as write_secrets:
            result = asyncio.run(portal_app.set_hf_token(payload=payload))
            self.assertEqual(result, {"status": "ok", "set": True})
            write_secrets.assert_called_once_with({"HF_TOKEN": "body-token"})

        with patch.object(portal_app, "_write_secrets_env_vars") as write_secrets:
            result = asyncio.run(portal_app.set_hf_token(token="query-token"))
            self.assertEqual(result, {"status": "ok", "set": True})
            write_secrets.assert_called_once_with({"HF_TOKEN": "query-token"})

    def test_masked_secret_never_replaces_a_saved_one(self):
        with patch.object(portal_app, "_write_secrets_env_vars") as write_secrets, \
                patch.object(portal_app, "_read_secret_env_var", return_value="real"):
            result = asyncio.run(portal_app.set_hf_token(payload=portal_app.HfTokenRequest(token="**********")))
            self.assertEqual(result, {"status": "ok", "set": True})
            result = portal_app.set_copilot_token({"token": "**********"})
            self.assertEqual(result, {"status": "ok", "set": True})
            write_secrets.assert_not_called()

    def test_masked_provider_key_and_jupyter_token_keep_the_saved_value(self):
        with patch.object(tagpilot_api, "_write_secrets_env_vars") as write_secrets, \
                patch.dict(portal_app.os.environ, {"OPENAI_API_KEY": "real"}):
            result = tagpilot_api.tagpilot_provider_key("openai", tagpilot_api.TagPilotProviderKeyRequest(api_key="**********"))
            self.assertEqual(result["configured"], True)
            self.assertEqual(portal_app.os.environ["OPENAI_API_KEY"], "real")
            write_secrets.assert_not_called()
        for token in ("**********", None):
            with patch.object(portal_app, "_write_secrets_env_vars") as write_secrets, \
                    patch.object(portal_app, "_run_supervisorctl"), \
                    patch.object(portal_app, "_read_secret_env_var", return_value="real"):
                portal_app.set_controlpilot_jupyter_settings(portal_app.ControlPilotJupyterSettingsRequest(token=token))
                self.assertNotIn("JUPYTER_TOKEN", write_secrets.call_args[0][0])
        with patch.object(portal_app, "_write_secrets_env_vars") as write_secrets, \
                patch.object(portal_app, "_run_supervisorctl"), \
                patch.object(portal_app, "_read_secret_env_var", return_value=""):
            portal_app.set_controlpilot_jupyter_settings(portal_app.ControlPilotJupyterSettingsRequest(token=""))
            self.assertIsNone(write_secrets.call_args[0][0]["JUPYTER_TOKEN"])

    def test_parse_bool_env_default_when_empty(self):
        key = "PORTAL_TEST_BOOL"
        old = portal_app.os.environ.get(key)
        try:
            portal_app.os.environ[key] = ""
            self.assertTrue(portal_app._parse_bool_env(key, True))
            self.assertFalse(portal_app._parse_bool_env(key, False))
            portal_app.os.environ[key] = "true"
            self.assertTrue(portal_app._parse_bool_env(key, False))
            portal_app.os.environ[key] = "0"
            self.assertFalse(portal_app._parse_bool_env(key, True))
        finally:
            if old is None:
                portal_app.os.environ.pop(key, None)
            else:
                portal_app.os.environ[key] = old

    def test_dpipe_toml_omits_none_values(self):
        from apps.Portal.dpipe_api import _clean_toml_dict, toml

        sample_cfg = {
            "resolutions": [512, 512],
            "enable_ar_bucket": False,
            "ar_buckets": None,
            "directory": [{"path": "/workspace/datasets/test", "num_repeats": 1}],
            "monitoring": {
                "wandb_run_name": None,
                "enable_wandb": False,
            },
        }

        cleaned = _clean_toml_dict(sample_cfg)
        self.assertNotIn("ar_buckets", cleaned)
        self.assertNotIn("wandb_run_name", cleaned["monitoring"])
        self.assertFalse(cleaned["monitoring"]["enable_wandb"])

        dumped = toml.dumps(sample_cfg)
        self.assertNotIn("ar_buckets", dumped)
        self.assertNotIn('ar_buckets = ""', dumped)
        self.assertNotIn("wandb_run_name", dumped)
        self.assertIn("enable_wandb = false", dumped)


if __name__ == "__main__":
    unittest.main()
