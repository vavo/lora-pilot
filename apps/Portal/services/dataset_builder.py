"""Persistent, single-worker dataset creation. GPU execution stays in ComfyUI."""
import copy
import io
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from collections import Counter
from pathlib import Path
from typing import Literal

import httpx
from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from PIL import Image, ImageFilter, ImageOps, ImageStat
from pydantic import BaseModel, Field, ValidationError

from .comfy_access import internal_headers
from .dataset_generation import (CAPTION_MODEL, REFERENCE_MODELS, MODEL_FILES, MODEL_INFO, MODEL_SIZES, RECIPE_VERSION,
                                 reference_graph, shot_plan, validate_graph, variation_graph)
from .service_registry import local_url
from .tagpilot_local import model_ready
from .training_runs import now, write_json

log = logging.getLogger(__name__)
MAX_IMAGE = 32 * 1024 ** 2
ACTIVE = {'preparing', 'generating_reference', 'generating', 'checking', 'pausing'}
# Jobs-feed states: work runs, waits for the user, or is done.
ACTIVITY_STATE = {'reference_review': 'review', 'trial_review': 'review', 'review': 'review',
                  'paused': 'stopped', 'saved': 'succeeded', 'failed': 'failed'}


class BuildOptions(BaseModel):
    name: str = Field(pattern=r'^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')
    trigger: str = Field(pattern=r'^[A-Za-z][A-Za-z0-9_]{0,39}$')
    count: int = Field(default=30, ge=4, le=100)
    goal: Literal['identity', 'character'] = 'identity'
    vary_clothes: bool = True
    vary_hair: bool = False
    subject: Literal['person', 'character'] = 'person'
    style: Literal['photo', 'illustration'] = 'photo'


class BuildSpec(BuildOptions):
    source: Literal['prompt', 'photo'] = 'prompt'
    prompt: str = Field(default='', max_length=2000)
    lora_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')  # The LoRA this build belongs to.
    # The exact folder to fill, <repeats>_<name>: an empty dataset made on its own page. Without it the build makes 1_<name>.
    dataset: str | None = Field(default=None, pattern=r'^[0-9]{1,6}_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')


class ReferenceChoice(BaseModel):
    file: str


class ImageChoice(BaseModel):
    accepted: bool
    file: str | None = None


class ImageRevision(BaseModel):
    file: str | None = None


class FinishChoice(BaseModel):
    files: list[str] | None = Field(default=None, max_length=100)


def destination(spec):
    """The dataset folder a job saves into: its exact folder, or 1_<name> for a job that has none."""
    return spec.get('dataset') or '1_' + spec['name']


def safe_path(root, *parts):
    root = Path(root)
    path = root.joinpath(*parts)
    if not path.resolve().is_relative_to(root.resolve()):
        raise HTTPException(400, 'Path must stay in the dataset builder workspace')
    for entry in [path, *path.parents]:
        if entry.is_symlink():
            raise HTTPException(400, 'Symbolic links are not supported in dataset builder files')
        if entry == root:
            break
    return path


def save_image(data, destination):
    if len(data) > MAX_IMAGE:
        raise HTTPException(413, 'Choose an image smaller than 32 MB')
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > 40_000_000 or min(image.size) < 256:
                raise ValueError('size')
            image = ImageOps.exif_transpose(image).convert('RGB')
            image.thumbnail((1536, 1536))
            with open(destination, 'xb') as stream:
                image.save(stream, format='PNG')
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise HTTPException(400, 'Use a readable photo at least 256 px per side and below 40 megapixels') from exc


def image_checks(path):
    with Image.open(path) as image:
        gray = image.convert('L')
        thumb = list(gray.resize((9, 8)).getdata())
        bits = [thumb[row * 9 + col] > thumb[row * 9 + col + 1] for row in range(8) for col in range(8)]
        fingerprint = sum(int(bit) << i for i, bit in enumerate(bits))
        edges = gray.resize((256, 256)).filter(ImageFilter.FIND_EDGES).crop((2, 2, 254, 254))
        warnings = []
        if min(image.size) < 512:
            warnings.append('Small image: short side is below 512 px.')
        if ImageStat.Stat(edges).var[0] < 12:
            warnings.append('Possibly blurry or low-detail image; inspect it before keeping.')
        return fingerprint, warnings


class DatasetBuilder:
    def __init__(self, workspace, models, invalidate=lambda: None, *, downloads, loras=lambda: None):
        self.downloads = downloads
        self.loras = loras  # Late-bound: returns the LoraRecords, or None while it is not built.
        self.workspace, self.models = Path(workspace), Path(models)
        self.root = safe_path(self.workspace, 'config', 'dataset-builder')
        self.invalidate = invalidate
        self.lock = threading.RLock()
        self.thread = None
        self.stop = threading.Event()
        self.closing = threading.Event()
        self.vision_process = None
        self.active_id = None
        self.active_job = None

    def close(self):
        self.closing.set()
        self.stop.set()
        proc = self.vision_process
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=5)

    def directory(self, job_id):
        if not re.fullmatch(r'[a-f0-9]{32}', job_id):
            raise HTTPException(404, 'Dataset creation job not found')
        return safe_path(self.workspace, 'config', 'dataset-builder', job_id)

    def read(self, job_id):
        path = safe_path(self.directory(job_id), 'state.json')
        if not path.is_file():
            raise HTTPException(404, 'Dataset creation job not found')
        data = json.loads(path.read_text())
        if data['status'] in ACTIVE and self.active_id != job_id:
            data['status'] = 'paused'
            data['message'] = 'Interrupted by a restart. Resume to recover the saved work.'
            for row in data.get('setup') or []:
                if isinstance(row, dict) and row.get('state') == 'running':
                    row['state'] = 'waiting'  # No download runs for it after a restart.
            data.pop('busy_slot', None)
            if data.pop('finish_requested', False):
                data.pop('finish_slots', None)
                data['message'] = 'Saving was interrupted. Review your kept images, then save them to TagPilot again.'
        return data

    def recent(self, limit=100):
        with self.lock:
            entries = sorted(self.root.glob('*/state.json'), key=lambda p: p.stat().st_mtime, reverse=True)[:limit]
            jobs = []
            for path in entries:
                try:
                    jobs.append(self.read(path.parent.name))
                except (HTTPException, OSError, ValueError, KeyError):
                    continue  # One damaged job must not hide the others.
            return jobs

    def activity(self):
        """Jobs-feed items: names, states and progress only, never prompts or messages."""
        items = []
        for job in self.recent(20):
            if job['status'] == 'reference_review' and not job['references']:
                continue  # Nothing made yet: the user is on the page that created it.
            state = ('stopping' if self.stop.is_set() or job.get('finish_requested') else 'running') if job['status'] in ACTIVE \
                else ACTIVITY_STATE.get(job['status'], 'stopped')
            # Progress counts images made in this pass; setup, references and regenerations have no count.
            total = job['items'][:3 if job.get('trial_approved') is False else None]
            made = sum(bool(x.get('file')) for x in total)
            progress = (min(100, round(100 * made / len(total))) if state == 'running' and total
                        and job['phase'] == 'variations' and not job.get('regenerate_slots') else None)
            item = dict(id='dataset:' + job['id'], kind='dataset', job_id=job['id'], label=job['spec']['name'],
                        state=state, created_at=job['created_at'], progress=progress, section='datasets',
                        dataset=destination(job['spec']))  # The tray opens the page of the dataset it fills.
            if job['spec'].get('lora_id'):
                item.update(lora_id=job['spec']['lora_id'], section='loras')  # The tray opens the LoRA page.
            items.append(item)
        return items

    def lora_summary(self, job_id):
        """What the LoRA records show of a linked job. Takes no lock: LoraRecords calls it under its own lock."""
        job = self.read(job_id)
        return dict(id=job_id, status=job['status'], phase=job['phase'], made=sum(bool(x.get('file')) for x in job['items']),
                    total=len(job['items']), accepted=sum(bool(x.get('accepted')) for x in job['items']),
                    trial_approved=job.get('trial_approved'), dataset=job.get('dataset'),
                    lora_id=job['spec'].get('lora_id'), created_at=str(job.get('created_at') or ''))

    def lora_links(self):
        """{lora id: id of its newest job by created_at} from the job files, for a record that lost its link. Takes no lock."""
        found = {}
        for path in self.root.glob('*/state.json'):
            if path.is_symlink() or path.parent.is_symlink():
                continue  # No read follows a link out of the builder folder.
            try:
                job = json.loads(path.read_text())
                lora_id, created = job['spec'].get('lora_id'), str(job.get('created_at') or '')
            except (OSError, ValueError, KeyError, AttributeError, TypeError):
                continue
            if not (isinstance(lora_id, str) and re.fullmatch(r'[a-f0-9]{32}', lora_id) and re.fullmatch(r'[a-f0-9]{32}', path.parent.name)):
                continue
            if lora_id not in found or (created, path.parent.name) > found[lora_id]:
                found[lora_id] = (created, path.parent.name)
        return {lora_id: name for lora_id, (_, name) in found.items()}

    def check_unsaved_build(self, folder):
        """409 when a build into this dataset folder is not saved yet. A job file that does not read blocks too: it may be that build."""
        for path in self.root.glob('*/state.json') if self.root.exists() else []:
            try:
                job = json.loads(path.read_text())
                spec, status = job.get('spec'), job.get('status')
            except (OSError, ValueError, AttributeError):
                raise HTTPException(409, 'A saved build could not be read, so this dataset may already have one. Check Datasets and try again.') from None
            if isinstance(spec, dict) and isinstance(spec.get('name'), str) and destination(spec) == folder and status != 'saved':
                raise HTTPException(409, 'That dataset name is in use by a build that is not saved yet. Open that build to finish it.')

    def check_lora(self, lora_id):
        records = self.loras()
        if records is None:
            raise HTTPException(409, 'The LoRA library is not ready. Try again in a moment.')
        record = records.get(lora_id)  # 404 when the LoRA does not exist.
        if record.get('source') != 'trained' or record.get('status') == 'deleting':
            raise HTTPException(409, 'Choose a LoRA that you trained and that is not being deleted.')
        return records

    def link_lora(self, job):
        """Link a saved job to its LoRA. A failure only logs: the job file stays the source of truth and the next read repairs the record."""
        lora_id = job['spec'].get('lora_id')
        if not lora_id or self.loras() is None:
            return
        try:
            self.loras().apply_job_dataset(lora_id, job['id'], job['dataset'])
        except Exception:
            log.exception('Could not set the dataset of LoRA %s after building it', lora_id)

    def setup_row(self, name):
        """The setup row of a model that the running build still has to download, or None."""
        with self.lock:
            job = self.active_job
            if not job or job.get('phase') != 'setup' or not (self.thread and self.thread.is_alive()):
                return None
            return next((dict(row) for row in job.get('setup') or [] if row.get('id') == name and row.get('state') in ('waiting', 'running')), None)

    def save(self, job):
        with self.lock:
            job['updated_at'] = now()
            write_json(safe_path(self.directory(job['id']), 'state.json'), job)

    def public(self, job):
        result = copy.deepcopy(job)
        result['accepted_count'] = sum(bool(x.get('accepted')) for x in job['items'])
        result['lora_id'] = job['spec'].get('lora_id')
        if job.get('finish_requested'):
            result.update(status='pausing', message='Finishing the current operation, then saving only your kept images.')
        elif self.stop.is_set() and self.active_id == job['id'] and job['status'] in ACTIVE:
            result.update(status='pausing', message='Pausing setup.' if job['phase'] == 'setup' else 'Pausing after the current image. Other ComfyUI jobs will not be interrupted.')
        return result

    def request(self, method, path, **kwargs):
        try:
            with httpx.Client(timeout=30, trust_env=False) as client:
                response = client.request(method, local_url('comfy') + '/' + path,
                                          headers=internal_headers(), **kwargs)
                if 400 <= response.status_code < 500:
                    raise HTTPException(409, 'ComfyUI rejected the dataset job. Check its logs in Services.')
                response.raise_for_status()
                return response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(503, 'ComfyUI is unavailable. Start it in Services and retry.') from exc

    def missing_models(self, source, style='photo'):
        missing = []
        for name, (folder, filename) in MODEL_FILES.items():
            path = self.models / folder / filename
            if not path.is_file() or path.stat().st_size != MODEL_SIZES[name]:
                missing.append(name)
        caption = self.models / 'text_encoders' / CAPTION_MODEL
        if not model_ready(caption):
            missing.append('dataset-local-captioner')
        name, filename = REFERENCE_MODELS[style]
        checkpoint = self.models / 'checkpoints' / filename
        if source == 'prompt' and (not checkpoint.is_file() or checkpoint.stat().st_size != MODEL_SIZES[name]):
            missing.append(name)
        return missing

    def preflight(self, source, style='photo'):
        missing = self.missing_models(source, style)
        problems = []
        if missing:
            problems.append('Install missing models in Models: ' + ', '.join(missing))
        try:
            registry = self.request('GET', 'object_info')
            validate_graph(variation_graph('reference.png', 'test', 1, 'test'), registry)
            if source == 'prompt':
                validate_graph(reference_graph('test', 1, 'test', style), registry)
        except HTTPException as exc:
            problems.append(str(exc.detail))
        downloads = [dict(id=name, name=MODEL_INFO[name][0], bytes=MODEL_SIZES[name], why=MODEL_INFO[name][1]) for name in missing]
        free_bytes, free_error = None, None
        try:
            free_bytes = shutil.disk_usage(self.models if self.models.exists() else self.workspace).free
        except OSError as exc:
            free_error = 'The disk could not be read: ' + (exc.strerror or exc.__class__.__name__)
        return dict(ready=not problems, missing=missing, downloads=downloads,
                    download_bytes=sum(d['bytes'] for d in downloads), free_bytes=free_bytes, free_error=free_error,
                    problems=problems, recipe=RECIPE_VERSION,
                    captioning='Caption and tag the accepted images in TagPilot using local Qwen3-VL on CPU.')

    def require_ready(self, source, style='photo'):
        result = self.preflight(source, style)
        if not result['ready']:
            raise HTTPException(409, 'Generation is not ready. Check that ComfyUI is running in Services and retry.' if not result['missing']
                                else 'The downloaded models are incomplete. Check storage and retry setup.')

    def idle(self, job=None):
        if self.thread and self.thread.is_alive():
            raise HTTPException(409, 'A dataset job is already running. Pause it before making changes.')
        if job and job['status'] == 'saved':
            raise HTTPException(409, 'This dataset is already saved. Create a new job for another version.')

    def create(self, spec, photo, *, allow_downloads=True):
        with self.lock:
            self.idle()
            if spec.dataset and spec.lora_id:
                raise HTTPException(400, 'A LoRA build names its own dataset. Send no dataset folder with a LoRA.')
            records = self.check_lora(spec.lora_id) if spec.lora_id else None
            target = safe_path(self.workspace, 'datasets', destination(spec.model_dump()))
            if spec.dataset and spec.dataset.split('_', 1)[1] != spec.name:
                raise HTTPException(400, 'The dataset folder must end with the dataset name.')
            if spec.dataset and not target.exists():
                raise HTTPException(409, 'That dataset is not here any more. Open Datasets and try again.')
            if target.exists() and not self.empty_dataset(target):
                raise HTTPException(409, 'That dataset name already exists and has images. Choose another name.')
            # An empty dataset gets one build: a second could never save, because the first fills the folder.
            if target.exists():
                self.check_unsaved_build(target.name)
            if spec.source == 'prompt' and not spec.prompt.strip():
                raise HTTPException(400, 'Describe the character you want to create')
            if spec.source == 'photo' and not photo:
                raise HTTPException(400, 'Choose a reference photo')
            missing = self.missing_models(spec.source, spec.style)
            if missing and not allow_downloads:
                raise HTTPException(409, 'Install missing models before starting this job.')
            if missing:
                weight_bytes = sum(MODEL_SIZES[name] for name in missing)
                if shutil.disk_usage(self.models if self.models.exists() else self.workspace).free < weight_bytes:
                    raise HTTPException(409, 'Not enough space for the first model download. Free space in Storage and try again.')
            else:
                self.require_ready(spec.source, spec.style)
            if shutil.disk_usage(self.workspace).free < (spec.count * 12 + 200) * 1024 ** 2:
                raise HTTPException(409, 'Not enough workspace space for this dataset. Free space in Storage.')
            job_id = uuid.uuid4().hex
            directory = self.directory(job_id)
            directory.mkdir(parents=True, mode=0o700)
            job = dict(id=job_id, spec=spec.model_dump(), status='reference_review', phase='reference',
                       message='Choose the reference to use for every variation.', references=[], reference=None,
                       items=[], pending=None, trial_approved=False, created_at=now(), recipe=RECIPE_VERSION)
            if spec.source == 'photo':
                save_image(photo, safe_path(directory, 'reference-upload.png'))
                job['references'] = ['reference-upload.png']
            if missing:
                job['phase'] = 'setup'
            self.save(job)
            if records:  # The job is saved first. When this write fails, the next LoRA read links it from spec.lora_id.
                try:
                    records.update(spec.lora_id, {'builder_job': job_id})
                except Exception:
                    log.exception('Could not link dataset job %s to LoRA %s', job_id, spec.lora_id)
            if missing or spec.source == 'prompt':
                self.start(job)
            return self.public(job)

    def approve(self, job_id, filename):
        with self.lock:
            job = self.read(job_id)
            self.idle(job)
            if job['phase'] != 'reference' or filename not in job['references'] or job.get('pending'):
                raise HTTPException(409, 'Choose an available reference after generation finishes')
            self.require_ready('photo')
            job['reference'] = filename
            job['phase'] = 'variations'
            job['items'] = shot_plan(job['spec']['count'], job['spec']['goal'], job['spec']['vary_clothes'],
                                     job['spec']['vary_hair'], job['spec'].get('subject', 'person'))
            self.start(job)
            return self.public(job)

    def approve_trial(self, job_id):
        with self.lock:
            job = self.read(job_id)
            self.idle(job)
            if job.get('trial_approved') is not False or job.get('pending') or job.get('regenerate_slots') or len(job['items']) < 3 or any(
                    not x.get('file') or not x.get('accepted') for x in job['items'][:3]):
                raise HTTPException(409, 'Keep all three trial images before creating the rest.')
            self.require_ready('photo')
            job['trial_approved'] = True
            self.start(job)
            return self.public(job)

    def start(self, job, fill_missing=True):
        self.idle(job)
        if self.closing.is_set():
            raise HTTPException(503, 'ControlPilot is restarting. Try again after it reconnects.')
        self.stop.clear()
        self.active_id = job['id']
        self.active_job = job
        job['fill_missing'] = fill_missing
        job['status'] = 'generating_reference' if job['phase'] == 'reference' else 'generating'
        job['message'] = 'Queued for generation. You can leave this page and return later.'
        if job['phase'] == 'setup':
            job.update(status='preparing', message='Preparing your first reference. You can leave this page.')
        self.save(job)
        self.thread = threading.Thread(target=self.work, args=(job,), daemon=True)
        self.thread.start()

    def generate(self, job, graph, filename):
        directory = self.directory(job['id'])
        target = safe_path(directory, filename)
        if target.is_file():
            with Image.open(target) as image:
                image.verify()
            return  # Recover a completed download if Portal stopped before recording it in state.json.
        pending = job.get('pending')
        if pending and pending['file'] != filename:
            raise RuntimeError('A previous image is still pending. Resume that image first.')
        if not pending:
            validate_graph(graph, self.request('GET', 'object_info'), uploaded=True)
            write_json(safe_path(directory, filename + '.workflow.json'), graph)
            # Save intent before submission; a lost HTTP response must not silently resubmit paid GPU work.
            job['pending'] = dict(file=filename, prompt_id=None)
            self.save(job)
            try:
                result = self.request('POST', 'prompt', json={'prompt': graph, 'client_id': job['id']})
            except HTTPException as exc:
                if exc.status_code == 409:  # A definite rejection is safe to retry; timeouts are not.
                    job['pending'] = None
                    self.save(job)
                raise
            if not isinstance(result.get('prompt_id'), str) or not result['prompt_id']:
                raise RuntimeError('ComfyUI submission outcome is unknown. Check its queue before starting a new dataset job.')
            job['pending']['prompt_id'] = result['prompt_id']
            self.save(job)
        prompt_id = job['pending']['prompt_id']
        if not prompt_id:
            raise RuntimeError('ComfyUI submission outcome is unknown. Check its queue before starting a new dataset job.')
        deadline = time.monotonic() + 3600
        while time.monotonic() < deadline:
            if self.closing.is_set():
                raise RuntimeError('ControlPilot restarted. Resume to recover the pending ComfyUI image.')
            history = self.request('GET', f'history/{prompt_id}').get(prompt_id)
            if history:
                if history.get('status', {}).get('status_str') == 'error':
                    for item in job['items']:
                        if filename == f'image-{item["slot"]:03d}-{item["attempts"]}.png':
                            item['attempts'] += 1
                            break
                    job['pending'] = None
                    self.save(job)
                    raise RuntimeError('ComfyUI generation failed. Check its logs, then resume.')
                images = [image for out in history.get('outputs', {}).values() for image in out.get('images', [])]
                if images:
                    image = images[0]
                    with httpx.Client(timeout=60, trust_env=False) as client:
                        with client.stream('GET', local_url('comfy') + '/view', headers=internal_headers(),
                                           params={key: image.get(key, '') for key in ('filename', 'subfolder', 'type')}) as response:
                            response.raise_for_status()
                            data = bytearray()
                            for chunk in response.iter_bytes():
                                data.extend(chunk)
                                if len(data) > MAX_IMAGE:
                                    raise RuntimeError('Generated image exceeded the size limit')
                    if not target.exists():
                        temporary = safe_path(directory, filename + '.download')
                        if temporary.exists():
                            temporary.unlink()
                        save_image(bytes(data), temporary)
                        os.replace(temporary, target)
                    return
            self.closing.wait(2)
        raise RuntimeError('ComfyUI is still pending after one hour. Resume later to recover the same image.')

    def review(self, job):
        directory = self.directory(job['id'])
        with self.lock:
            items = [dict(x) for x in job['items'] if x.get('file') and not x.get('review') and not x.get('user_reviewed')]
        if not items:
            return
        if job.get('trial_approved') is not False:
            # Only the trial gets the slow local identity check; you approved the look with "Looks right".
            return self.apply_checks(job, items, {item['file']: dict(identity='not_checked', issues=[]) for item in items})
        total = len(items)
        with self.lock:  # Request handlers read and save the same job.
            job['check'] = dict(job.get('check') or {}, done=0, total=total)
            job['status'], job['message'] = 'checking', f'Checking trial image 1 of {total} on the CPU.'
            self.save(job)
        write_json(safe_path(directory, 'vision-request.json'), dict(reference=job['reference'], goal=job['spec']['goal'],
                   subject=job['spec'].get('subject', 'person'), items=items))
        result_path = safe_path(directory, 'vision-result.json')
        write_json(result_path, {})
        core = Path('/opt/venvs/core/bin/python')
        python = str(core) if core.exists() else sys.executable
        log_path = safe_path(directory, 'vision.log')
        with os.fdopen(os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), 'w') as log:
            proc = subprocess.Popen([python, str(Path(__file__).with_name('tagpilot_local.py')), str(directory),
                                     str(self.models / 'text_encoders' / CAPTION_MODEL)], stdout=log, stderr=log,
                                    env={**os.environ, 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'})
            self.vision_process = proc
            started = time.monotonic()
            deadline = started + 7200
            try:
                while proc.poll() is None:
                    if self.stop.wait(1) or time.monotonic() > deadline:
                        proc.terminate()
                        break
                    self.check_progress(job, result_path, started)
                proc.wait(timeout=15)
                self.check_progress(job, result_path, started)  # The last image can end between two polls.
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                self.vision_process = None
        self.apply_checks(job, items, json.loads(result_path.read_text()))

    def check_progress(self, job, result_path, started):
        """Count the checks the worker wrote so far and how long each took, for the page's time left."""
        try:
            results = json.loads(result_path.read_text())
        except (OSError, ValueError):
            return  # The worker replaces the file atomically; a failed read waits for the next second.
        if not isinstance(results, dict):
            return
        done = len(results)
        with self.lock:
            check = job['check']
            if done <= check['done']:
                return
            check.update(done=done, seconds_per_image=round((time.monotonic() - started) / done))
            if done < check['total']:
                job['message'] = f'Checking trial image {done + 1} of {check["total"]} on the CPU.'
            self.save(job)

    def apply_checks(self, job, items, results):
        directory = self.directory(job['id'])
        with self.lock:
            for snapshot in items:
                item = job['items'][snapshot['slot']]
                if (item.get('user_reviewed') or item.get('agent_reviewed') or item.get('file') != snapshot['file']
                        or item['slot'] in job.get('regenerate_slots', [])):
                    continue
                result = results.get(item['file'])
                if not result or 'error' in result:
                    item['warnings'] = ['Automatic checks unavailable. Compare with the reference and decide yourself.']
                    continue
                fingerprint, warnings = image_checks(safe_path(directory, item['file']))
                for other in job['items']:
                    if other is not item and 'fingerprint' in other and (fingerprint ^ other['fingerprint']).bit_count() <= 3:
                        warnings.append('Very similar to another image; check that it adds useful variation.')
                        break
                item['fingerprint'] = fingerprint
                if result['identity'] in ('different', 'uncertain'):
                    warnings.append('Identity ' + result['identity'] + ': compare with the reference before keeping.')
                warnings.extend(result['issues'])
                # The small local model is a hint only: on a pod check it called three images of one person "different".
                # No verdict unticks an image; the page shows the findings and you decide.
                item.update(review=result, warnings=warnings, accepted=True)
            self.save(job)

    def work(self, job):
        try:
            directory = self.directory(job['id'])
            if job['phase'] == 'setup':
                source = job['spec']['source']
                style = job['spec'].get('style', 'photo')
                missing = self.missing_models(source, style)
                # One row per model for the page: name, size and state. A resume starts a new list from what is still missing.
                job['setup'] = [dict(id=name, name=MODEL_INFO[name][0], bytes=MODEL_SIZES[name], state='waiting', pct=0) for name in missing]
                job.pop('setup_rate', None)
                started, fetched = time.monotonic(), 0
                for index, (name, row) in enumerate(zip(missing, job['setup']), 1):
                    if self.stop.is_set():
                        raise RuntimeError('Setup paused. Resume when you are ready.')
                    job['message'] = f'Downloading {row["name"]} ({index} of {len(missing)}). You can leave this page.'
                    row['state'] = 'running'
                    self.save(job)
                    pull = self.downloads.start(name, name)
                    # A download that ran on in the background after a pause is not this setup's speed.
                    base = pull.get('progress_pct') if isinstance(pull.get('progress_pct'), int) else 0
                    fetched -= row['bytes'] * max(0, min(100, base)) / 100
                    while pull['state'] in ('queued', 'running'):
                        if self.stop.wait(1):
                            row['state'] = 'waiting'
                            raise RuntimeError('Setup paused. The current download can finish in the background.')
                        pull = self.downloads.status(name)
                        pct = pull.get('progress_pct')
                        if isinstance(pct, int) and 0 <= pct <= 100 and pct != row['pct']:
                            row['pct'] = pct
                            elapsed = time.monotonic() - started
                            # The speed so far in this setup, for the time left. Too early a number is noise.
                            if elapsed >= 10:
                                job['setup_rate'] = round((fetched + row['bytes'] * pct / 100) / elapsed)
                            self.save(job)
                    if pull['state'] != 'done':
                        row['state'] = 'failed'
                        raise RuntimeError(f'The download of {row["name"]} failed. Check free storage and your connection, then resume.')
                    row.update(state='done', pct=100)
                    fetched += row['bytes']
                self.require_ready(source, style)
                job.update(phase='reference', status='generating_reference', message='Creating reference candidates.')
                self.save(job)
            if job['phase'] == 'reference':
                for index in range(len(job['references']), 4 if job['spec']['source'] == 'prompt' else 1):
                    if self.stop.is_set():
                        break
                    filename = f'reference-{index}.png'
                    self.generate(job, reference_graph(job['spec']['prompt'], int(job['id'][:8], 16) + index,
                                                       f'DatasetBuilder/{job["id"]}/{filename[:-4]}', job['spec'].get('style', 'photo')), filename)
                    job['references'].append(filename)
                    job['pending'] = None
                    self.save(job)
                job['status'] = 'paused' if self.stop.is_set() else 'reference_review'
                job['message'] = 'Choose the reference to use for every variation.'
            else:
                reference = safe_path(directory, job['reference'])
                with open(reference, 'rb') as stream:
                    upload = self.request('POST', 'upload/image', files={'image': (f'{job["id"]}.png', stream, 'image/png')},
                                          data={'type': 'input', 'subfolder': 'dataset-builder', 'overwrite': 'true'})
                image_name = '/'.join(filter(None, [upload.get('subfolder'), upload['name']]))
                limit = 3 if job.get('trial_approved') is False else len(job['items'])
                while True:
                    while not self.stop.is_set():
                        with self.lock:
                            queue = job.setdefault('regenerate_slots', [])
                            pending = job.get('pending')
                            item = next((x for x in job['items'] if pending and
                                         pending['file'] == f'image-{x["slot"]:03d}-{x["attempts"]}.png'), None)
                            if item is None and queue:
                                item = job['items'][queue[0]]
                            if item is None and job.get('fill_missing', True):
                                item = next((x for x in job['items'][:limit] if not x.get('file') and x['attempts'] < 3), None)
                            if item is None:
                                break
                            if item['attempts'] >= 3:
                                raise RuntimeError('Three attempts used for this image. Review it or start a new dataset.')
                            filename = f'image-{item["slot"]:03d}-{item["attempts"]}.png'
                            seed = int(job['id'][:8], 16) + item['slot'] * 10 + item['attempts']
                            job['busy_slot'] = item['slot']
                            kind = 'trial image' if job.get('trial_approved') is False else 'image'
                            job['status'], job['message'] = 'generating', f'Creating {kind} {item["slot"] + 1} of {limit} (attempt {item["attempts"] + 1}/3). You can review finished images now.'
                            self.save(job)
                        self.generate(job, variation_graph(image_name, item['prompt'], seed,
                                                            f'DatasetBuilder/{job["id"]}/{filename[:-4]}'), filename)
                        with self.lock:
                            item.pop('fingerprint', None)
                            item.update(file=filename, attempts=item['attempts'] + 1, review=None, accepted=False,
                                        caption='', warnings=[], user_reviewed=False, seed=seed)
                            item.pop('agent_reviewed', None)
                            job['pending'] = None
                            job.pop('busy_slot', None)
                            if item['slot'] in queue:
                                queue.remove(item['slot'])
                            self.save(job)
                    if not self.stop.is_set():
                        try:
                            self.review(job)
                        except (OSError, RuntimeError, ValueError):
                            with self.lock:
                                for item in job['items']:
                                    if item.get('file') and not item.get('review') and not item.get('user_reviewed'):
                                        item['warnings'] = ['Automatic checks unavailable. Compare with the reference and decide yourself.']
                    with self.lock:
                        if job.get('regenerate_slots') and not self.stop.is_set():
                            continue
                        if self.stop.is_set():
                            job.update(status='paused', message='Paused. You can review finished images or resume.')
                        elif job.get('trial_approved') is False:
                            job.update(status='trial_review', message='Review your three trial images. Keep the ones you like or regenerate, then approve the rest.')
                        else:
                            job.update(status='review', message='Review your images. Automatic checks are suggestions; your choices decide what is kept.')
                        self.save(job)
                        break
        except Exception as exc:
            job['status'] = 'paused' if self.stop.is_set() else 'failed'
            job['message'] = str(exc.detail) if isinstance(exc, HTTPException) else str(exc)
        finally:
            with self.lock:
                job.pop('busy_slot', None)
                self.active_id = None
                self.active_job = None
                if job.pop('finish_requested', False):
                    try:
                        self.finish(job, from_worker=True)
                    except Exception as exc:
                        job.update(status='failed', message='Could not save your selection: ' + (
                            str(exc.detail) if isinstance(exc, HTTPException) else str(exc)))
                self.save(job)

    def finish(self, job, from_worker=False, files=None):
        if not from_worker:
            self.idle()
            job.pop('finish_slots', None)
        if job['status'] == 'saved':
            return self.public(job)
        kept = [x for x in job['items'] if x.get('file') and x.get('accepted') and (x.get('review') or x.get('user_reviewed') or x.get('agent_reviewed'))
                and x['slot'] in job.get('finish_slots', [x['slot']])]
        if files is not None:
            if set(files) - {x['file'] for x in kept}:
                raise HTTPException(409, 'Your selection changed. Review the latest images before saving.')
            kept = [x for x in kept if x['file'] in files]
        if not kept:
            raise HTTPException(409, 'Keep at least one image before opening TagPilot.')
        job['exported_slots'] = [x['slot'] for x in kept]
        directory = self.directory(job['id'])
        datasets = safe_path(self.workspace, 'datasets')
        datasets.mkdir(parents=True, exist_ok=True)
        name = destination(job['spec'])
        target = safe_path(datasets, name)
        if job['spec'].get('dataset') and not target.exists():
            # A build for a dataset page fills that folder only. A renamed or deleted dataset is not made again.
            raise HTTPException(409, 'The dataset of this build was renamed or deleted. Its images are kept here.')
        if target.exists():
            # Recover a crash after publication but before the job state was saved.
            try:
                metadata = safe_path(target, 'generation.json')
                published = json.loads(metadata.read_text()) if metadata.is_file() else {}
            except (ValueError, OSError):
                published = {}
            matches = (published.get('id') == job['id'] and published.get('items') == job['items']
                       and published.get('exported_slots', job['exported_slots']) == job['exported_slots'])
            for item in kept if matches else []:
                basename = f'{item["slot"] + 1:03d}'
                photo = safe_path(target, basename + '.png')
                caption = safe_path(target, basename + '.txt')
                draft = (item.get('caption') or '').strip()
                matches = (matches and photo.is_file()
                           and photo.read_bytes() == safe_path(directory, item['file']).read_bytes()
                           and (caption.is_file() and caption.read_text() == draft + '\n' if draft else not caption.exists()))
            if not matches and not self.empty_dataset(target):
                raise HTTPException(409, 'That dataset name already exists. Rename it in Datasets before saving this version.')
            if matches:
                return self.mark_saved(job, name)
        staging = safe_path(directory, 'export')
        staging.mkdir(exist_ok=True)
        for item in job['items']:
            basename = f'{item["slot"] + 1:03d}'
            if item['slot'] not in job['exported_slots']:
                for extension in ('.png', '.txt'):
                    safe_path(staging, basename + extension).unlink(missing_ok=True)
                continue
            source = safe_path(directory, item['file'])
            shutil.copyfile(source, safe_path(staging, basename + '.png'))
            # Preserve drafts from older jobs; new jobs are captioned only in TagPilot.
            caption = safe_path(staging, basename + '.txt')
            if (item.get('caption') or '').strip():
                caption.write_text(item['caption'].strip() + '\n')
            else:
                caption.unlink(missing_ok=True)
        write_json(safe_path(staging, 'generation.json'), job)
        # Atomic publication within /workspace: incomplete jobs never appear as training datasets.
        # An empty dataset of this name (made on its own page to hold these images) is replaced; rmdir fails when a file came in meanwhile.
        replaced = target.exists()
        if replaced:
            try:
                if not self.empty_dataset(target):
                    raise OSError
                for entry in target.iterdir():  # Each entry is checked again: a photo that came in meanwhile stops the save.
                    if not self.os_metadata(entry):
                        raise OSError
                    entry.unlink()
                target.rmdir()
            except OSError:
                raise HTTPException(409, 'That dataset has images now. Rename it in Datasets before saving this version.') from None
        try:
            os.rename(staging, target)
        except OSError:
            if replaced:
                try:
                    target.mkdir(exist_ok=True)  # The empty dataset comes back, so its page still shows it and Save can try again.
                except OSError:
                    log.exception('Could not put back the empty dataset %s after a failed save', name)
            raise
        return self.mark_saved(job, name)

    @staticmethod
    def os_metadata(entry):
        """A file the OS leaves in a folder (.DS_Store, ._name): not a photo, and not an upload in progress (.upload-*.part)."""
        return (entry.name == '.DS_Store' or entry.name.startswith('._')) and entry.is_file() and not entry.is_symlink()

    @classmethod
    def empty_dataset(cls, target):
        """A real folder (no link) that holds nothing but OS metadata files. A read error is not empty."""
        try:
            return target.is_dir() and not target.is_symlink() and all(cls.os_metadata(entry) for entry in target.iterdir())
        except OSError:
            return False

    def mark_saved(self, job, name):
        job.update(status='saved', dataset=name, exported_count=len(job['exported_slots']),
                   message=f'{len(job["exported_slots"])} kept images saved. Open TagPilot to caption, tag and prepare for training.')
        self.save(job)
        self.invalidate()
        self.link_lora(job)
        return self.public(job)


def create_router(workspace, models, invalidate=lambda: None, *, downloads, loras=lambda: None):
    builder = DatasetBuilder(workspace, models, invalidate, downloads=downloads, loras=loras)
    router = APIRouter(prefix='/api/dataset-builder')
    router.add_event_handler('shutdown', builder.close)

    @router.get('/preflight')
    def preflight(source: Literal['prompt', 'photo'] = 'prompt', style: Literal['photo', 'illustration'] = 'photo'):
        return builder.preflight(source, style)

    @router.get('/plan')
    def plan(count: int = Query(30, ge=4, le=100), goal: Literal['identity', 'character'] = 'identity',
             vary_clothes: bool = True, vary_hair: bool = False, subject: Literal['person', 'character'] = 'person'):
        shots = shot_plan(count, goal, vary_clothes, vary_hair, subject)
        return {'count': count,
                'framing': dict(Counter(item['shot'].split(', ', 1)[0] for item in shots)),
                'angles': dict(Counter(item['shot'].split(', ', 1)[1] for item in shots)),
                'subject': subject,
                'vary_clothes': subject == 'person' and goal == 'identity' and vary_clothes,
                'vary_hair': subject == 'person' and goal == 'identity' and vary_hair}

    @router.get('/jobs')
    def jobs():
        with builder.lock:
            return [builder.public(job) for job in builder.recent()]

    @router.post('/jobs')
    def create(spec: str = Form(...), photo: UploadFile | None = File(None)):
        try:
            options = BuildSpec.model_validate_json(spec)
        except ValidationError as exc:
            if any(e['loc'] == ('dataset',) for e in exc.errors()):
                raise HTTPException(422, 'The dataset folder must be a number, _ and a name of letters, digits, _ and -.') from exc
            if any(e['loc'] == ('lora_id',) for e in exc.errors()):
                raise HTTPException(422, 'The LoRA id must be 32 lowercase letters or digits.') from exc
            raise HTTPException(422, 'Use a short dataset name and trigger word with letters, numbers or underscores, and 4–100 images.') from exc
        data = photo.file.read(MAX_IMAGE + 1) if photo else None
        return builder.create(options, data)

    @router.get('/jobs/{job_id}')
    def get(job_id: str):
        with builder.lock:
            return builder.public(builder.read(job_id))

    @router.get('/jobs/{job_id}/images/{filename}')
    def image(job_id: str, filename: str):
        with builder.lock:
            job = builder.read(job_id)
            names = job['references'] + [x['file'] for x in job['items'] if x.get('file')]
            if filename not in names:
                raise HTTPException(404, 'Image not found')
            return FileResponse(safe_path(builder.directory(job_id), filename), media_type='image/png')

    @router.post('/jobs/{job_id}/reference')
    def approve(job_id: str, choice: ReferenceChoice):
        return builder.approve(job_id, choice.file)

    @router.post('/jobs/{job_id}/approve-trial')
    def approve_trial(job_id: str):
        return builder.approve_trial(job_id)

    @router.post('/jobs/{job_id}/resume')
    def resume(job_id: str):
        with builder.lock:
            job = builder.read(job_id)
            builder.idle(job)
            if job['status'] in ('reference_review', 'saved'):
                raise HTTPException(409, 'Choose your reference or create a new dataset.')
            if job['phase'] != 'setup':
                builder.require_ready(job['spec']['source'] if job['phase'] == 'reference' else 'photo',
                                      job['spec'].get('style', 'photo'))
            job.pop('retry_slots', None)
            builder.start(job)
            return builder.public(job)

    @router.post('/jobs/{job_id}/pause')
    def pause(job_id: str):
        with builder.lock:
            if builder.active_id != job_id:
                raise HTTPException(409, 'This job is not running')
            builder.stop.set()
            return {'message': builder.public(builder.read(job_id))['message']}

    def editable_item(job_id, slot, filename):
        job = builder.active_job if builder.active_id == job_id else builder.read(job_id)
        if job.get('finish_requested'):
            raise HTTPException(409, 'Saving your selected images. Wait for TagPilot to open.')
        if job is not builder.active_job or job['status'] not in ACTIVE:
            builder.idle(job)
        if job['status'] == 'saved' or slot < 0 or slot >= len(job['items']):
            raise HTTPException(409, 'This image cannot be changed.')
        item = job['items'][slot]
        if not item.get('file'):
            raise HTTPException(409, 'Wait for this image to finish.')
        if filename is not None and filename != item['file']:
            raise HTTPException(409, 'This image changed. Review the latest version first.')
        if job.get('busy_slot') == slot:
            raise HTTPException(409, 'This image is being regenerated. Other images can still be reviewed.')
        return job, item

    @router.patch('/jobs/{job_id}/images/{slot}')
    def choose(job_id: str, slot: int, choice: ImageChoice):
        with builder.lock:
            job, item = editable_item(job_id, slot, choice.file)
            if slot in job.get('regenerate_slots', []):
                job['regenerate_slots'].remove(slot)
            item.update(accepted=choice.accepted, user_reviewed=True)
            builder.save(job)
            return builder.public(job)

    @router.post('/jobs/{job_id}/images/{slot}/regenerate')
    def regenerate(job_id: str, slot: int, choice: ImageRevision = ImageRevision()):
        with builder.lock:
            job, item = editable_item(job_id, slot, choice.file)
            if slot in job.get('regenerate_slots', []):
                raise HTTPException(409, 'Regeneration is already queued. Resume if this job is paused.')
            if item['attempts'] >= 3:
                raise HTTPException(409, 'Three attempts used for this shot. Review the last image or start a new job with a better reference.')
            if job.get('trial_approved') is False and slot >= 3:
                raise HTTPException(409, 'Approve your three trial images first.')
            if job is not builder.active_job:
                if job.get('pending'):
                    raise HTTPException(409, 'Resume the pending image before regenerating another.')
                builder.require_ready('photo')
            item['accepted'] = False
            job.setdefault('regenerate_slots', []).append(slot)
            if job is builder.active_job:
                builder.save(job)
            else:
                builder.start(job, fill_missing=False)
            return builder.public(job)

    @router.post('/jobs/{job_id}/finish')
    def finish(job_id: str, choice: FinishChoice = FinishChoice()):
        with builder.lock:
            if builder.active_id == job_id and builder.active_job is not None:
                job = builder.active_job
                kept = [x for x in job['items'] if x.get('file') and x.get('accepted')]
                if choice.files is not None:
                    if set(choice.files) - {x['file'] for x in kept}:
                        raise HTTPException(409, 'Your selection changed. Review the latest images before saving.')
                    kept = [x for x in kept if x['file'] in choice.files]
                if not kept:
                    raise HTTPException(409, 'Keep at least one image before opening TagPilot.')
                job['finish_requested'] = True
                job['finish_slots'] = [x['slot'] for x in kept]
                builder.stop.set()
                job['message'] = 'Finishing the current operation, then saving only your kept images.'
                builder.save(job)
                return builder.public(job)
            return builder.finish(builder.read(job_id), files=choice.files)

    return router, builder
