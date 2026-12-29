"""File boundaries for the legacy TrainPilot launcher and log viewer."""
import subprocess
import tempfile
import unittest
from collections import deque
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from apps.Portal.services import legacy_trainpilot as tp


class TrainPilotPaths(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "workspace"
        self.run_dir = self.root / "outputs" / "run"
        (self.run_dir / "_logs").mkdir(parents=True)
        self.log = self.run_dir / "_logs" / "train.log"
        self.config = self.root / "config" / "trainpilot" / "newlora.toml"
        self.config.parent.mkdir(parents=True)
        self.bundled = self.root.parent / "bundled.toml"
        self.bundled.write_text('vae = "example/model"')
        state = patch.multiple(
            tp, WORKSPACE_ROOT=self.root, _OUTPUT_ROOT=self.run_dir.parent, MODELS_DIR=self.root / "models",
            TRAINPILOT_PERSISTENT_TOML=self.config, TRAINPILOT_BUNDLED_TOML=self.bundled,
            TRAINPILOT_BIN=Path("/bin/sh"), _tp_output_dir=self.run_dir, _tp_proc=None, _tp_exit_code=None,
            _tp_logs=deque(), _tp_run_details={}, _tp_run_id=None, _tp_output_baseline={}, _tp_moved_run_id=None,
        )
        state.start()
        self.addCleanup(state.stop)

    def check(self, path):
        return tp.trainpilot_model_check(tp.TrainPilotModelCheckRequest(toml_path=str(path)))

    def test_default_bundled_and_nested_custom_configs(self):
        for path in ("", self.bundled, self.config, self.config.relative_to(self.root)):
            with self.subTest(path=path):
                self.assertEqual(self.check(path)["items"][1]["value"], "example/model")
        custom = self.root / "custom.toml"
        custom.write_text('vae = "local/other"')
        self.assertEqual(self.check(custom.name)["items"][1]["value"], "local/other")

    def test_invalid_configs_never_launch(self):
        link = self.root / "alias.toml"
        link.symlink_to(self.bundled)
        directory = self.root / "folder.toml"
        directory.mkdir()
        with patch.object(tp.subprocess, "Popen") as launch:
            for path, status in [(link, 400), ("../bundled.toml", 400), ("other.txt", 400),
                                 ("missing.toml", 404), (directory, 400)]:
                with self.subTest(path=path):
                    with self.assertRaises(HTTPException) as error:
                        self.check(path)
                    self.assertEqual(error.exception.status_code, status)
                    req = tp.TrainPilotRequest(dataset_name="sample", output_name="run", toml_path=str(path))
                    with self.assertRaises(HTTPException) as error:
                        tp._trainpilot_start(req)
                    self.assertEqual(error.exception.status_code, 400)
            launch.assert_not_called()

    def test_launcher_copies_the_verified_config_even_if_the_name_changes(self):
        self.config.write_text("steps = 12")
        request = tp.TrainPilotRequest(dataset_name="sample", output_name="run", toml_path=str(self.config))
        popen = subprocess.Popen

        def launch(args, **kwargs):
            self.config.rename(self.root / "original.toml")
            self.config.write_text("steps = 99")
            return popen(["/bin/bash", "-c", 'test -f "$TOML" && cp "$TOML" "$WORKSPACE_ROOT/copied.toml"'], **kwargs)

        with patch.object(tp.subprocess, "Popen", side_effect=launch), patch.object(tp, "_tp_reader"):
            tp._trainpilot_start(request)
            with tp._tp_proc as proc:
                self.assertEqual(proc.wait(timeout=5), 0)
        self.assertEqual((self.root / "copied.toml").read_text(), "steps = 12")

    def test_linked_run_is_not_used_to_start_training(self):
        (self.run_dir.parent / "alias").symlink_to(self.run_dir, target_is_directory=True)
        with patch.object(tp.subprocess, "Popen") as launch, self.assertRaises(HTTPException) as error:
            tp._trainpilot_start(tp.TrainPilotRequest(dataset_name="sample", output_name="alias"))
        self.assertEqual(error.exception.status_code, 400)
        launch.assert_not_called()

    def test_linked_default_is_rejected_before_read(self):
        self.config.symlink_to(self.bundled)
        with self.assertRaises(HTTPException):
            self.check("")
        with self.assertRaises(HTTPException):
            tp.get_trainpilot_toml()

    def test_current_and_recent_logs_use_configured_outputs(self):
        self.log.write_text("training in progress\n")
        for run in (self.run_dir, None):
            with self.subTest(run=run), patch.object(tp, "_tp_output_dir", run):
                self.assertIn("training in progress", tp.trainpilot_logs()["lines"])

    def test_current_log_does_not_fall_back_to_another_run(self):
        other = self.run_dir.parent / "other" / "_logs"
        other.mkdir(parents=True)
        (other / "train.log").write_text("other run\n")
        self.assertNotIn("other run", tp.trainpilot_logs()["lines"])
        with patch.object(tp, "_tp_output_dir", None):
            self.assertIn("other run", tp.trainpilot_logs()["lines"])

    def test_log_links_are_skipped_even_between_runs(self):
        other = self.run_dir.parent / "other"
        other.mkdir()
        (other / "train.log").write_text("other run\n")
        self.log.symlink_to(other / "train.log")
        self.assertNotIn("other run", tp.trainpilot_logs()["lines"])
        self.log.unlink()
        self.log.parent.rmdir()
        self.log.parent.symlink_to(other, target_is_directory=True)
        for run in (self.run_dir, None):
            with self.subTest(run=run), patch.object(tp, "_tp_output_dir", run):
                self.assertNotIn("other run", tp.trainpilot_logs()["lines"])
