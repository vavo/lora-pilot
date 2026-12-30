"""The real ControlPilot app with fake services around it, for the browser tests in tests/e2e.

Nothing here uses a GPU or the network:
- ComfyUI: fake_comfy.py on COMFY_PORT runs image jobs and writes flat-colour PNGs.
- Model downloads: a pull writes a sparse file of the manifest size in about E2E_PULL_SECONDS.
- Source checks: every source answers its catalog size.
- supervisorctl and nvidia-smi: shell stubs that harness.py puts first on PATH.
- Training: a fake trainer (fake_trainer.py) through KOHYA_ROOT and TRAINPILOT_PYTHON_BIN.
"""
import os
import sys
import threading
import time
from pathlib import Path

from apps.Portal import app as portal
from apps.Portal.services import model_downloads, model_install, models as models_service

import fake_comfy
from fakes_target import safe_target

app = portal.app
PULL_SECONDS = float(os.environ.get('E2E_PULL_SECONDS', '1'))


def entry(match):
    return next(e for e in models_service.parse_manifest(portal.MANIFEST, portal.DEFAULT_MANIFEST, portal.MODELS_DIR,
                                                          portal.CONFIG_DIR) if match(e))


def fake_pull(self, job, cmd):
    name = cmd[-1]
    try:
        target_entry = entry(lambda e: e.name == name)
        job.state = 'running'
        for pct in range(0, 101, 25):
            model_downloads.update_job(job, f'{pct}% {name}')
            time.sleep(PULL_SECONDS / 5)
        # Check the target before anything is created: it must be inside this run's models folder.
        name_on_disk = Path(target_entry.source.split(':', 1)[1]).name
        target = safe_target(portal.MODELS_DIR, target_entry.target_path, name_on_disk)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('wb') as handle:
            handle.truncate(target_entry.expected_size_bytes or 1)  # Sparse: the exact size, no disk use.
        job.state, job.progress_pct = 'done', 100
    except Exception as error:  # The real run_job reports errors on the job, so the UI shows them.
        job.state, job.error = 'error', f'Fake pull failed: {error}'
    finally:
        job.updated_at = time.time()
        with self.lock:
            self.jobs[job.name] = job


def fake_source(source, token):
    found = entry(lambda e: e.source == source)
    return {'size_bytes': found.expected_size_bytes, 'access': 'Verified'}


model_downloads.ModelPullQueue.run_job = fake_pull
model_install.check_source = fake_source
fake_comfy.serve(int(os.environ['COMFY_PORT']))
if not fake_comfy.state.listener.server.started:  # Port taken: fail at start, not later in Generate.
    raise RuntimeError(f"The fake ComfyUI could not listen on port {os.environ['COMFY_PORT']}")


def exit_with_parent():
    """harness.py holds our stdin open. It closes when the test runner ends, also on a kill: then stop too."""
    sys.stdin.buffer.read()
    os._exit(0)


if os.environ.get('LP_E2E_EXIT_WITH_PARENT') == '1':
    threading.Thread(target=exit_with_parent, daemon=True, name='e2e-parent-watch').start()
