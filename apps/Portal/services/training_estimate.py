"""Time, cost, disk and trigger-word checks for the guided presets, from local evidence only.

Every part says what it is based on. Missing data and failed reads give None with a reason, never 0.
"""
import logging
import math
import os
import re
import shutil
from pathlib import Path

from fastapi import HTTPException

from . import runpod
from .guided_training import IMAGE_EXTENSIONS, MODEL_FILES
from .training_runs import under

log = logging.getLogger(__name__)

PROFILES = ('quick_test', 'regular', 'high_quality')
# guided_training.launch refuses a run when free space is below the dataset copy plus this margin.
LAUNCH_MARGIN = 1024 ** 3
MAX_SECONDS = 30 * 24 * 3600


def preset_steps(family, profile):
    """Steps of the guided recipe. SDXL goes through the TrainPilot wrapper, which sets steps from the dataset."""
    if family not in MODEL_FILES:
        return None
    return {'quick_test': 600, 'regular': 1200, 'high_quality': 2400}[profile]


def hourly_rate():
    """The pod's $/h: (rate, None), (None, reason) when it is not known."""
    if not runpod.pod_id():
        return None, 'Not on a RunPod pod, so there is no hourly price.'
    try:
        pod = runpod.client.pod(runpod.pod_id())
    except runpod.RunpodError as error:
        return None, f'The pod price did not load: {error}'
    except (AttributeError, TypeError, ValueError):
        return None, 'The pod price did not load.'
    rate = runpod.amount(pod.get('cost')) if isinstance(pod, dict) else None
    if not rate:
        return None, 'RunPod did not report the pod price.'
    return rate, None


def _dict(value):
    return value if isinstance(value, dict) else {}


def _measured(run, family, hardware, gpu_name):
    """A run counts as evidence only when every field it needs has the right type."""
    run = _dict(run)
    performance, spec = _dict(run.get('performance')), _dict(run.get('spec'))
    elapsed = performance.get('elapsed_seconds')
    # A real run takes between 1 s and 30 days; anything else is a broken record, not evidence.
    return (run.get('status') == 'succeeded' and not run.get('recovery')
            and spec.get('family') == family
            and isinstance(spec.get('hardware', {}), dict)
            and {k: v for k, v in _dict(spec.get('hardware')).items() if v is not None} == hardware
            and _dict(performance.get('gpu')).get('name') == gpu_name
            and type(elapsed) is int and 0 < elapsed <= MAX_SECONDS)


def _run_steps(run):
    steps = _dict(_dict(_dict(run).get('performance')).get('settings')).get('max_train_steps')
    return steps if type(steps) is int and 0 < steps <= 10 ** 7 else None


def checkpoint_bytes(run, workspace):
    """Bytes of the .safetensors files a run left. None when they can not be read."""
    try:
        output = under(Path(workspace) / 'outputs', Path(run['output_dir']))
        files = [path for path in output.glob('*.safetensors') if not path.is_symlink() and path.is_file()]
        total = sum(path.stat().st_size for path in files)
        return total if files else None
    except (OSError, KeyError, TypeError, ValueError, HTTPException):
        return None


def presets(family, hardware, runs, gpu, rate, rate_reason, workspace, fingerprint=None):
    """One entry per preset: steps, seconds, cost_usd, checkpoint_bytes and the basis of each number.

    SDXL runs go through the TrainPilot wrapper, which sets the steps from the image count.
    So an SDXL time counts only when the past run trained this same dataset (same fingerprint).
    """
    hardware = {k: v for k, v in (hardware or {}).items() if v is not None}
    result = {}
    measured = [run for run in runs if gpu and _measured(run, family, hardware, gpu['name'])
                and (family in MODEL_FILES or (fingerprint and run.get('dataset_fingerprint') == fingerprint))]
    for profile in PROFILES:
        steps = preset_steps(family, profile)
        entry = dict(steps=steps, seconds=None, cost_usd=None, checkpoint_bytes=None, basis='', reason='', cost_reason='')
        same = next((run for run in measured if run['spec'].get('profile') == profile), None)
        if same:
            entry['seconds'] = same['performance']['elapsed_seconds']
            entry['steps'] = steps or _run_steps(same)
            entry['checkpoint_bytes'] = checkpoint_bytes(same, workspace)
            entry['basis'] = f'Measured: {same["spec"].get("output_name") or "a run"} took this on {gpu["name"]}.'
        elif steps:
            # Same family, GPU and settings at another step count: time per step stays about the same.
            other = next((run for run in measured if _run_steps(run)), None)
            scaled = round(other['performance']['elapsed_seconds'] * steps / _run_steps(other)) if other else 0
            if scaled >= 1:  # Never report 0 s: a value below one second is no estimate.
                entry['seconds'] = scaled
                # The presets also change the rank, so this is a rough time per step, and the basis says so.
                entry['basis'] = (f'Scaled by steps from {other["spec"].get("output_name") or "a run"}: '
                                  f'{_run_steps(other)} steps on {gpu["name"]}. '
                                  'This preset also uses another rank, so the real time can differ.')
        if entry['seconds'] is None:
            entry['reason'] = ('The GPU did not read, so past runs can not be compared.' if not gpu
                               else f'No finished run of this dataset with these settings on {gpu["name"]} yet.' if family not in MODEL_FILES
                               else f'No finished run of this model family with these settings on {gpu["name"]} yet.')
        elif rate and math.isfinite(entry['seconds'] / 3600 * rate):
            entry['cost_usd'] = round(entry['seconds'] / 3600 * rate, 2)
        else:
            entry['cost_reason'] = rate_reason or 'RunPod reported a price that can not be used.'
        result[profile] = entry
    return result


def disk(directory, dataset_bytes, checkpoint_bytes_needed, dataset_error=''):
    """Free space where guided training writes. block is True only when launch will surely refuse the run."""
    try:
        free = shutil.disk_usage(directory).free
    except OSError as error:
        return dict(free_bytes=None, error=f'Free space did not read: {error.strerror or "an OS error"}', block=False)
    if dataset_bytes is None:
        return dict(free_bytes=free, error=f'The dataset did not read: {dataset_error}' if dataset_error else 'The dataset size did not read.', block=False)
    need = dataset_bytes + LAUNCH_MARGIN
    return dict(free_bytes=free, launch_bytes=need, checkpoint_bytes=checkpoint_bytes_needed, error='',
                block=free < need,
                low=free < need + (checkpoint_bytes_needed or 0))


def _has_word(text, word):
    return re.search(r'(?<![\w])' + re.escape(word) + r'(?![\w])', text, re.I) is not None


_TRIGGER_CACHE = {}


def trigger(dataset, files, word, fingerprint=None):
    """How many captioned images name the trigger word. The trainer reads .txt, or .caption when no .txt exists.

    A result is kept per dataset fingerprint (paths, sizes, mtimes), so an unchanged dataset is not read again.
    A failed read is never kept.
    """
    if not word:
        return None
    key = (str(dataset), fingerprint, word)
    if fingerprint and key in _TRIGGER_CACHE:
        return dict(_TRIGGER_CACHE[key], trigger=word)
    result = _count_trigger(dataset, files, word)
    if fingerprint and not result['error']:
        if len(_TRIGGER_CACHE) >= 32:
            _TRIGGER_CACHE.clear()
        _TRIGGER_CACHE[key] = result
    return result


def _read_caption(dataset, caption):
    """Read one caption with no symlink anywhere: a file swapped for a link after the listing is refused."""
    path = under(dataset, caption)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        return stream.read(1024 * 1024).decode('utf-8', errors='strict').strip()


def _count_trigger(dataset, files, word):
    images = [path for path in files if path.suffix.lower() in IMAGE_EXTENSIONS]
    paths = set(files)  # Full paths: photo.txt in one folder is not the caption of photo.png in another.
    others = {}
    for path in sorted(paths):
        if path.suffix.lower() == '.caption':
            others.setdefault(path.with_suffix(''), path)
    captions = with_word = starts = 0
    try:
        for image in images:
            # The trainer reads <stem>.txt, and launch copies a .caption in any case to .txt when that is missing.
            caption = image.with_suffix('.txt') if image.with_suffix('.txt') in paths else others.get(image.with_suffix(''))
            if caption is None:
                continue
            text = _read_caption(dataset, caption)
            captions += 1
            if _has_word(text, word):
                with_word += 1
                starts += re.match(r'\W*' + re.escape(word) + r'(?![\w])', text, re.I) is not None
    except HTTPException as error:
        return dict(trigger=word, captions=None, with_trigger=None, starts=None, error=f'A caption did not read: {error.detail}')
    except (OSError, UnicodeError):
        log.exception('Estimate: a caption did not read')
        return dict(trigger=word, captions=None, with_trigger=None, starts=None,
                    error='A caption did not read: it is unreadable or not UTF-8 text. The server log has the details.')
    return dict(trigger=word, captions=captions, with_trigger=with_word, starts=starts, error='')
