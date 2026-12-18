import hashlib
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from apps.Portal.services import model_downloads

try:
    from apps.Portal import app as portal
    from apps.Portal import dpipe_api as dpipe
    from apps.CopilotSidecar import app as copilot
except ModuleNotFoundError as exc:
    if exc.name not in {"fastapi", "httpx"}:
        raise
    portal = None


@unittest.skipIf(portal is None, "Portal test dependencies unavailable")
class DiffusionPipeRunTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        for name, suffix in [("WORKSPACE", ""), ("MODEL_DIR", "models"),
                             ("BASE_DATASET_DIR", "datasets"), ("OUTPUT_DIR", "outputs"),
                             ("CONFIG_DIR", "configs"), ("DIFFPIPE_APP_DIR", "app")]:
            self.stack.enter_context(patch.object(dpipe, name, self.root / suffix))
        self.stack.enter_context(patch.object(dpipe, "_LOCAL_PATH_ROOTS", (self.root,)))
        self.stack.enter_context(patch.object(dpipe, "_procs", {}))
        self.stack.enter_context(patch.object(dpipe, "_logs", {}))
        self.stack.enter_context(patch.object(dpipe, "_last_activity", {}))
        self.stack.enter_context(patch.object(dpipe, "_start_lock", threading.Lock()))
        dpipe._ensure_dirs()
        dpipe.DIFFPIPE_APP_DIR.mkdir()
        (dpipe.DIFFPIPE_APP_DIR / "train.py").touch()
        self.request = dpipe.TrainRequest(
            dataset_path=str(dpipe.BASE_DATASET_DIR), config_dir=str(dpipe.CONFIG_DIR),
            output_dir=str(dpipe.OUTPUT_DIR), transformer_path="models/transformer",
            vae_path="models/vae", llm_path="models/llm", clip_path="models/clip",
        )
        self.spawn = self.stack.enter_context(patch.object(
            dpipe.subprocess, "Popen", return_value=SimpleNamespace(pid=123)))
        self.stack.enter_context(patch.object(dpipe, "_read_stream"))
        self.stack.enter_context(patch.object(dpipe.gpu_guard, "conflicts", return_value=["GPU workload: ComfyUI, 32986 MiB"]))
        self.stack.enter_context(patch.object(dpipe.gpu_guard, "managed_conflicts", return_value=[]))

    def test_overlapping_starts_reserve_before_writing_configs(self):
        entered, release = threading.Event(), threading.Event()
        def resolve_binary():
            entered.set()
            if not release.wait(timeout=5):
                raise RuntimeError("test start was not released")
            return Path("/fake/deepspeed")
        with patch.object(dpipe, "_resolve_deepspeed_bin", side_effect=resolve_binary):
            with ThreadPoolExecutor(max_workers=1) as pool:
                first = pool.submit(dpipe.start_training, self.request)
                try:
                    self.assertTrue(entered.wait(timeout=5))
                    with self.assertRaises(dpipe.HTTPException) as error:
                        dpipe.start_training(self.request)
                    self.assertEqual(error.exception.status_code, 400)
                    self.assertFalse((dpipe.CONFIG_DIR / "training_config.toml").exists())
                finally:
                    release.set()
                self.assertEqual(first.result(timeout=5)["pid"], 123)
            with self.assertRaises(dpipe.HTTPException):
                dpipe.start_training(self.request)
        self.spawn.assert_called_once()

    def test_failed_start_releases_reservation(self):
        with patch.object(dpipe, "_resolve_deepspeed_bin", side_effect=RuntimeError("unavailable")):
            with self.assertRaises(RuntimeError):
                dpipe.start_training(self.request)
        with patch.object(dpipe, "_resolve_deepspeed_bin", return_value=Path("/fake/deepspeed")):
            self.assertEqual(dpipe.start_training(self.request)["pid"], 123)

    def test_launch_config_refuses_symlinks_before_start(self):
        target = dpipe.OUTPUT_DIR / "lp_training_config.toml"
        existing = self.root / "existing"
        existing.write_text("unchanged")
        for outside in (existing, self.root / "missing"):
            with self.subTest(path=outside):
                target.symlink_to(outside)
                with patch.object(dpipe, "_resolve_deepspeed_bin", return_value=Path("/fake/deepspeed")):
                    with self.assertRaises(dpipe.HTTPException) as error:
                        dpipe.start_training(self.request)
                self.assertEqual(error.exception.status_code, 409)
                self.spawn.assert_not_called()
                self.assertEqual(existing.read_text(), "unchanged")
                self.assertFalse((self.root / "missing").exists())
                target.unlink()

    def test_configs_require_an_existing_directory_under_configs(self):
        outside = self.root / 'configs-neighbor'
        outside.mkdir()
        (dpipe.CONFIG_DIR / 'escape').symlink_to(outside, target_is_directory=True)
        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')):
            for path in ('missing', '../configs-neighbor', str(outside), 'escape'):
                with self.subTest(path=path), self.assertRaises(dpipe.HTTPException) as error:
                    self.request.config_dir = path
                    dpipe.start_training(self.request)
                self.assertEqual(error.exception.status_code, 400)
        self.assertFalse((dpipe.CONFIG_DIR / 'missing').exists())
        self.assertEqual(list(outside.iterdir()), [])
        self.spawn.assert_not_called()

    def test_config_parent_changed_during_training_config_generation(self):
        parent = dpipe.CONFIG_DIR / 'project'
        (parent / 'run').mkdir(parents=True)
        self.request.config_dir = 'project/run'
        outside = self.root / 'elsewhere'
        outside.mkdir()
        clean = dpipe._clean_toml_dict

        def change_parent(config):
            result = clean(config)
            if 'monitoring' in config:
                parent.rename(dpipe.CONFIG_DIR / 'original')
                parent.symlink_to(outside, target_is_directory=True)
            return result

        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')), \
             patch.object(dpipe, '_clean_toml_dict', side_effect=change_parent):
            with self.assertRaises(dpipe.HTTPException) as error:
                dpipe.start_training(self.request)
        self.assertEqual(error.exception.status_code, 400)
        self.assertEqual(list(outside.iterdir()), [])
        self.spawn.assert_not_called()

    def test_nested_configs_replace_only_their_own_entries(self):
        folder = dpipe.CONFIG_DIR / 'project/run'
        folder.mkdir(parents=True)
        self.request.config_dir = 'project/run'
        original = self.root / 'existing'
        original.write_text('unchanged')
        for name in ('dataset_config.toml', 'training_config.toml'):
            (folder / name).hardlink_to(original)
        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')):
            result = dpipe.start_training(self.request)
        self.assertEqual(original.read_text(), 'unchanged')
        self.assertEqual(result['config'], str(folder.resolve() / 'training_config.toml'))
        self.assertIn('num_repeats', (folder / 'dataset_config.toml').read_text())
        self.assertIn(str(folder.resolve() / 'dataset_config.toml'), (folder / 'training_config.toml').read_text())

    def test_saved_config_cannot_redirect_to_another_config(self):
        other = dpipe.CONFIG_DIR / "other.toml"
        other.write_text("unchanged")
        for name in ("dataset_config.toml", "training_config.toml"):
            target = dpipe.CONFIG_DIR / name
            target.symlink_to(other)
            with self.subTest(name=name), patch.object(dpipe, "_resolve_deepspeed_bin", return_value=Path("/fake/deepspeed")):
                with self.assertRaises(dpipe.HTTPException) as error:
                    dpipe.start_training(self.request)
                self.assertEqual(error.exception.status_code, 400)
                self.spawn.assert_not_called()
                self.assertEqual(other.read_text(), "unchanged")
                target.unlink()

    def test_failed_config_replace_preserves_previous_file_and_removes_temporary(self):
        target = dpipe.CONFIG_DIR / "dataset_config.toml"
        target.write_text("original")
        with patch.object(dpipe, "_resolve_deepspeed_bin", return_value=Path("/fake/deepspeed")), \
             patch.object(dpipe.os, "replace", side_effect=OSError("write failed")):
            with self.assertRaises(OSError):
                dpipe.start_training(self.request)
        self.spawn.assert_not_called()
        self.assertEqual(list(dpipe.CONFIG_DIR.iterdir()), [target])
        self.assertEqual(target.read_text(), "original")

    def test_launch_uses_generated_config_even_if_saved_file_changes(self):
        create = dpipe.create_training_config
        generated = []

        def change_saved_config(**kwargs):
            result = create(**kwargs)
            saved = dpipe.CONFIG_DIR / "training_config.toml"
            generated.append(saved.read_bytes())
            saved.write_bytes(b"changed = true")
            return result

        with patch.object(dpipe, "create_training_config", side_effect=change_saved_config), \
                patch.object(dpipe, "_resolve_deepspeed_bin", return_value=Path("/fake/deepspeed")):
            response = dpipe.start_training(self.request)
        saved = dpipe.CONFIG_DIR / "training_config.toml"
        self.assertEqual(response["config"], str(saved.resolve()))
        self.assertEqual(saved.read_bytes(), b"changed = true")
        self.assertEqual((dpipe.OUTPUT_DIR / "lp_training_config.toml").read_bytes(), generated[0])

    def test_launch_config_replaces_only_its_own_entry(self):
        target = dpipe.OUTPUT_DIR / "lp_training_config.toml"
        self.assertEqual(dpipe._materialize_training_config(b"steps = 10"), target.resolve())
        other = self.root / "previous"
        other.hardlink_to(target)
        dpipe._materialize_training_config(b"steps = 20")
        self.assertEqual(target.read_text(), "steps = 20")
        self.assertEqual(other.read_text(), "steps = 10")

    def test_output_escape_is_rejected_before_tensorboard_registration(self):
        outside = self.root / 'outputs-neighbor'
        outside.mkdir()
        (dpipe.OUTPUT_DIR / 'escape').symlink_to(outside, target_is_directory=True)
        for value in ('../outputs-neighbor/run', str(outside / 'run'), 'escape/run'):
            with self.subTest(value=value):
                self.request.output_dir = value
                with self.assertRaises(dpipe.HTTPException) as error:
                    dpipe.start_training(self.request)
                self.assertEqual(error.exception.status_code, 400)
                self.assertFalse((outside / 'run').exists())
        self.spawn.assert_not_called()

    def test_output_symlink_changed_during_config_creation_is_rejected(self):
        outside = self.root / 'outside'
        outside.mkdir()
        parent = dpipe.OUTPUT_DIR / 'slot'
        parent.mkdir()
        self.request.output_dir = str(parent / 'run')
        original = dpipe.create_training_config

        def replace_parent(**kwargs):
            config = original(**kwargs)
            parent.rmdir()
            parent.symlink_to(outside, target_is_directory=True)
            return config

        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')), \
             patch.object(dpipe, 'create_training_config', side_effect=replace_parent):
            with self.assertRaises(dpipe.HTTPException) as error:
                dpipe.start_training(self.request)
        self.assertEqual(error.exception.status_code, 400)
        self.assertFalse((outside / 'run').exists())
        self.assertFalse((self.root / 'logs/tensorboard').exists())
        self.spawn.assert_not_called()

    def test_tensorboard_registration_preserves_nested_output_and_existing_alias(self):
        self.request.output_dir = 'nested/run'
        output = (dpipe.OUTPUT_DIR / self.request.output_dir).resolve()
        tb_root = self.root / 'custom-tensorboard'
        alias = tb_root / ('diffpipe-run-' + hashlib.sha256(str(output).encode()).hexdigest()[:12])
        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')), \
             patch.dict(os.environ, {'TENSORBOARD_ROOT_LOGDIR': str(tb_root)}):
            self.assertEqual(dpipe.start_training(self.request)['pid'], 123)
            self.assertTrue(output.is_dir())
            self.assertTrue(alias.is_symlink())
            self.assertEqual(alias.resolve(), output)
            dpipe._procs.clear()
            self.assertEqual(dpipe.start_training(self.request)['pid'], 123)
            self.assertEqual(alias.resolve(), output)

    def test_tensorboard_alias_conflicts_are_preserved(self):
        output = dpipe.OUTPUT_DIR.resolve()
        tb_root = self.root / 'logs/tensorboard'
        tb_root.mkdir(parents=True)
        alias = tb_root / ('diffpipe-run-' + hashlib.sha256(str(output).encode()).hexdigest()[:12])
        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')), \
             patch.dict(os.environ, {'TENSORBOARD_ROOT_LOGDIR': str(tb_root)}):
            for kind in ('file', 'symlink'):
                with self.subTest(kind=kind):
                    if kind == 'file':
                        alias.write_text('keep me')
                    else:
                        alias.symlink_to(self.root / 'different-output')
                    with self.assertRaises(dpipe.HTTPException) as error:
                        dpipe.start_training(self.request)
                    self.assertEqual(error.exception.status_code, 409)
                    if kind == 'file':
                        self.assertEqual(alias.read_text(), 'keep me')
                    else:
                        self.assertEqual(alias.readlink(), self.root / 'different-output')
                    alias.unlink()
        self.spawn.assert_not_called()

    def test_tensorboard_accepts_canonical_paths_within_output_root(self):
        output = (dpipe.OUTPUT_DIR / 'actual').resolve()
        output.mkdir()
        (dpipe.OUTPUT_DIR / 'inward').symlink_to(output, target_is_directory=True)
        with patch.object(dpipe, '_resolve_deepspeed_bin', return_value=Path('/fake/deepspeed')):
            for value in ('inward', 'nested/../actual', str(output)):
                with self.subTest(value=value):
                    dpipe._procs.clear()
                    self.request.output_dir = value
                    self.assertEqual(dpipe.start_training(self.request)['pid'], 123)
                    aliases = list((self.root / 'logs/tensorboard').glob('diffpipe-run-*'))
                    self.assertEqual(len(aliases), 1)
                    self.assertEqual(aliases[0].resolve(), output)

    def test_logs_expose_the_same_activity_state_as_the_global_indicator(self):
        dpipe._last_activity.update(state='running', pid=2)
        self.assertEqual(dpipe.training_logs()['activity']['state'], 'running')
        snapshot = dpipe.training_logs()['activity']
        dpipe._last_activity['state'] = 'failed'
        self.assertEqual(dpipe.training_logs()['activity']['state'], 'failed')
        self.assertEqual(snapshot['state'], 'running')

    def test_logs_follow_active_then_latest_completed_run(self):
        dpipe._logs.update({1: deque(["old"]), 2: deque(["current"])})
        dpipe._procs[2] = object()
        self.assertEqual(dpipe.training_logs(), {"pid": 2, "lines": ["current"], "activity": {}})
        self.assertEqual(dpipe.training_logs(pid=1)["lines"], ["old"])
        self.assertEqual(dpipe.training_logs(pid=999)["lines"], [])
        dpipe._procs.clear()
        self.assertEqual(dpipe.training_logs(), {"pid": 2, "lines": ["current"], "activity": {}})


@unittest.skipIf(portal is None, "Portal test dependencies unavailable")
class BackgroundOutputTests(unittest.TestCase):
    def test_download_reports_progress_before_eof_across_chunks(self):
        queue = model_downloads.ModelPullQueue(lambda: "")
        job = model_downloads.ModelPullJob(name="test-download")
        chunks = iter([b"Downloading 25%\r\nDownloading 7", b"5%\n", b""])
        def read(_size):
            chunk = next(chunks)
            if not chunk:
                self.assertEqual(job.progress_pct, 75)
                self.assertEqual(job.last_line, "Downloading 75%")
                self.assertEqual(len(job.output_tail), 2)
            return chunk
        stream = MagicMock()
        stream.read.side_effect = read
        proc = SimpleNamespace(pid=123, stdout=stream, wait=lambda: 0)
        with patch.object(model_downloads.subprocess, "Popen", return_value=proc):
            queue.run_job(job, ["fake-download"])
        self.assertEqual(job.state, "done", job.error)
        self.assertEqual(job.progress_pct, 100)

    def test_download_bounds_unterminated_output_and_preserves_error(self):
        queue = model_downloads.ModelPullQueue(lambda: "")
        job = model_downloads.ModelPullJob(name="test-download")
        proc = SimpleNamespace(pid=123, stdout=io.BytesIO(b"x" * 50000 + b"failure detail"), wait=lambda: 1)
        with patch.object(model_downloads.subprocess, "Popen", return_value=proc):
            queue.run_job(job, ["fake-download"])
        self.assertEqual(job.state, "error")
        self.assertLessEqual(len(job.last_line), 8192)
        self.assertTrue(job.error.endswith("failure detail"))

    def test_copilot_timeout_preserves_partial_output(self):
        for stdout, stderr in [(b"partial\xff", b"error\xff"), ("partial", "error"), (None, None)]:
            with self.subTest(stdout=stdout, stderr=stderr):
                failure = subprocess.TimeoutExpired(["copilot"], 1, output=stdout, stderr=stderr)
                with patch.object(copilot, "_copilot_bin", return_value="/fake/copilot"), \
                     patch.object(copilot, "_resolve_workspace_cwd", return_value=Path("/tmp")), \
                     patch.object(copilot, "_ensure_trusted_folder"), \
                     patch.object(copilot.subprocess, "run", side_effect=failure):
                    result = copilot.chat(copilot.ChatRequest(prompt="test", timeout_seconds=1))
                self.assertFalse(result.ok)
                self.assertEqual(result.returncode, 124)
                self.assertIsInstance(result.stdout, str)
                self.assertIn("Timed out after 1s", result.stderr)
                if stdout:
                    self.assertTrue(result.stdout.startswith("partial"))
                if stderr:
                    self.assertTrue(result.stderr.startswith("error"))


if __name__ == "__main__":
    unittest.main()
