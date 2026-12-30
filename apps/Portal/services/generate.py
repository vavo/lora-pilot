"""Generate: single images from a base model and a LoRA chain, run by ComfyUI.

Each job is a folder in outputs/generate with job.json and, when done, image.png. The ComfyUI prompt_id is
chosen here and saved before the submission, so a lost answer or a restart can always be resolved from
ComfyUI's /history and /queue. A websocket listener adds step progress for the active prompt.
"""
import json
import logging
import random
import re
import shutil
import struct
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import gpu_guard
from .comfy_access import internal_headers
from .comfy_queue import queue_jobs
from .guided_training import MODEL_FILES
from .lora_comparison import loaders, node_adder, sampling
from .service_registry import local_url
from .training_runs import now, under, write_json

log = logging.getLogger(__name__)
FAMILIES = ('sdxl', 'sd15', 'flux1')
FAMILY_LABELS = {'sdxl': 'SDXL', 'sd15': 'SD 1.5', 'flux1': 'FLUX.1', 'flux2': 'FLUX.2', 'sd35_medium': 'SD 3.5', 'sd35_large': 'SD 3.5',
                 'lumina2': 'Lumina 2', 'anima': 'Anima', 'hunyuan_image21': 'HunyuanImage 2.1'}
ACTIVE = {'submitting', 'queued', 'running', 'stopping'}
HISTORY_LIMIT = 200
MAX_ACTIVE = 10
CLIENT_ID = 'controlpilot-generate'
PREFIX = 'LoRA-Pilot/generate'
SAMPLER_NODE = '13'
HEADER_LIMIT = 16 * 1024 ** 2
SUBMIT_GRACE = 120  # Seconds a busy ComfyUI gets to show a prompt whose submission answer was lost.


class LoraChoice(BaseModel):
    name: str = Field(min_length=1, max_length=300)
    strength: float = Field(default=1.0, ge=0, le=1.5)
    trigger: bool = True


class GenerateRequest(BaseModel):
    job_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    family: Literal['sdxl', 'sd15', 'flux1'] = 'sdxl'
    base_model: str = Field(min_length=1, max_length=100, pattern=r'^[a-z0-9.-]+$')
    prompt: str = Field(min_length=1, max_length=2000)
    negative: str = Field(default='', max_length=2000)
    loras: list[LoraChoice] = Field(default=[], max_length=4)
    width: int | None = Field(default=None, ge=256, le=2048, multiple_of=64)
    height: int | None = Field(default=None, ge=256, le=2048, multiple_of=64)
    steps: int | None = Field(default=None, ge=4, le=60)
    cfg: float | None = Field(default=None, ge=1, le=15)
    guidance: float | None = Field(default=None, ge=1, le=10)
    sampler: str | None = Field(default=None, min_length=1, max_length=40)
    scheduler: str | None = Field(default=None, min_length=1, max_length=40)
    seed: int | None = Field(default=None, ge=0, le=2**32 - 1)


class BadRequestRoute(APIRoute):
    """Every request that fails validation (wrong type or range, bad or empty JSON) answers 400 with the first reason."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def checked(request):
            try:
                return await handler(request)
            except RequestValidationError as error:
                first = error.errors()[0]
                field = '.'.join(str(part) for part in first['loc'] if part != 'body')
                raise HTTPException(400, f'Invalid {field or "request"}: {first["msg"]}') from None
        return checked


def defaults(family):
    size, _, steps, cfg, sampler, scheduler = sampling(family)
    if family in ('sdxl', 'sd15'):  # FLUX.1 keeps its own: CFG 1, euler, simple.
        cfg, sampler, scheduler = 4.5, 'euler_ancestral', 'karras'
    return dict(width=size, height=size, steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
                guidance=3.5 if family == 'flux1' else None, negative=family != 'flux1')


def with_triggers(prompt, words):
    """Append each trigger word the prompt does not already contain, as a whole word, in any case."""
    added = []
    for word in words:
        word = word.strip()
        if word and not re.search(r'(?<!\w)' + re.escape(word) + r'(?!\w)', prompt + ' ' + ' '.join(added), re.I):
            added.append(word)
    return ', '.join([prompt, *added])


def generate_graph(family, config, request, registry, job_id):
    """Loaders, a LoRA chain in the given order, one sampler and one SaveImage."""
    nodes = {}
    add = node_adder(nodes, registry)
    model, clip, vae = loaders(family, config, add)
    for index, lora in enumerate(request['loras']):
        loader = str(100 + index)
        add(loader, 'LoraLoader', model=model, clip=clip, lora_name=lora['name'],
            strength_model=lora['strength'], strength_clip=lora['strength'])
        model, clip = [loader, 0], [loader, 1]
    _, latent_type, *_ = sampling(family)
    latent = add('5', latent_type, width=request['width'], height=request['height'], batch_size=1)
    positive = add('10', 'CLIPTextEncode', text=request['final_prompt'], clip=clip)
    # FLUX.1 dev ignores the negative prompt and CFG; its strength comes from FluxGuidance.
    negative = add('11', 'CLIPTextEncode', text='' if family == 'flux1' else request['negative'], clip=clip)
    if family == 'flux1':
        positive = add('12', 'FluxGuidance', conditioning=positive, guidance=request['guidance'])
    samples = add(SAMPLER_NODE, 'KSampler', model=model, positive=positive, negative=negative, latent_image=latent,
                  seed=request['seed'], steps=request['steps'], cfg=1.0 if family == 'flux1' else request['cfg'],
                  sampler_name=request['sampler'], scheduler=request['scheduler'], denoise=1.0)
    image = add('14', 'VAEDecode', samples=samples, vae=vae)
    add('15', 'SaveImage', images=image, filename_prefix=f'{PREFIX}/{job_id}')
    return nodes


def safetensors_metadata(path):
    """Read only the JSON header: metadata and tensor names. Never load weights."""
    with open(path, 'rb') as stream:
        raw = stream.read(8)
        if len(raw) != 8:
            raise ValueError('short file')
        length = struct.unpack('<Q', raw)[0]
        if not 2 <= length <= HEADER_LIMIT:
            raise ValueError('bad header length')
        header = json.loads(stream.read(length))
    if not isinstance(header, dict):
        raise ValueError('bad header')
    metadata = header.pop('__metadata__', None)
    return (metadata if isinstance(metadata, dict) else {}), list(header)


def lora_family(metadata, keys):
    text = ' '.join(str(metadata.get(key, '')) for key in ('modelspec.architecture', 'ss_base_model_version')).lower()
    if 'flux2' in re.sub(r'[-._]', '', text):  # AI Toolkit writes flux2, musubi-tuner flux_2_dev and Flux.2-dev.
        return 'flux2'
    for marker, family in (('flux', 'flux1'), ('stable-diffusion-xl', 'sdxl'), ('sdxl', 'sdxl'), ('sd3', 'sd35_medium'),
                           ('stable-diffusion-v1', 'sd15'), ('sd_v1', 'sd15'), ('lumina', 'lumina2'),
                           ('hunyuan', 'hunyuan_image21')):
        if marker in text:
            return family
    joined = ' '.join(keys[:2000])
    if 'double_blocks' in joined or 'single_transformer_blocks' in joined:
        return 'flux1'
    if 'lora_te2_' in joined or 'lora_unet_input_blocks' in joined:
        return 'sdxl'
    if 'lora_unet_down_blocks' in joined:
        return 'sd15'
    return None


def lora_triggers(metadata):
    if phrase := str(metadata.get('modelspec.trigger_phrase') or '').strip():
        return [phrase[:100]]
    try:
        frequency = json.loads(metadata.get('ss_tag_frequency') or '{}')
        counts = {}
        for tags in frequency.values():
            for tag, count in tags.items():
                counts[tag] = counts.get(tag, 0) + int(count)
        top = max(counts, key=counts.get).strip() if counts else ''
        # Kohya counts whole captions when they have no commas; a caption is not a trigger word.
        return [top] if top and len(top.split()) <= 3 and len(top) <= 50 else []
    except (ValueError, TypeError, AttributeError):
        return []


NOT_SENT = 'ComfyUI did not get the stop request. Stop it again.'


class Generator:
    def __init__(self, workspace, models, base_models, run_family=lambda run_id: None):
        self.workspace, self.models = Path(workspace).resolve(), Path(models).resolve()
        self.root = self.workspace / 'outputs/generate'
        self.comfy_output = self.workspace / 'outputs/comfy'
        self.base_models = base_models
        self.run_family = run_family
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.progress = {}
        self.submitting = set()
        self.cancelling = set()  # Jobs whose stop request is on its way to ComfyUI.
        self.registry_cache = (0.0, None)
        self.lora_cache = {}
        self.threads = []
        self.slow_since = None  # When ComfyUI first failed to answer in time; None while it answers.
        self.active = None  # Cached "some job is active", so idle polls read no job files.

    # ComfyUI access

    def comfy(self, method, path, timeout=30, **kwargs):
        try:
            with httpx.Client(timeout=timeout, trust_env=False) as client:
                response = client.request(method, f'{local_url("comfy")}/{path}', headers=internal_headers(), **kwargs)
        except httpx.ConnectError as error:
            raise ConnectionError('ComfyUI is not running') from error
        except httpx.HTTPError as error:
            raise TimeoutError('ComfyUI did not answer') from error
        if response.status_code >= 400:
            raise HTTPException(400, 'ComfyUI rejected the image job: ' + response.text[:1000])
        try:
            return response.json()
        except ValueError:
            raise TimeoutError('ComfyUI sent an invalid answer') from None

    def registry(self, refresh=False):
        at, cached = self.registry_cache
        if refresh or cached is None or time.monotonic() - at > 60:
            try:
                cached = self.comfy('GET', 'object_info')
            except (ConnectionError, TimeoutError):
                raise HTTPException(503, 'ComfyUI is unavailable. Start it in Services and try again.')
            self.registry_cache = (time.monotonic(), cached)
        return cached

    # Storage

    def directory(self, job_id):
        if not re.fullmatch(r'[a-f0-9]{32}', job_id or ''):
            raise HTTPException(404, 'Image job not found')
        return under(self.root, self.root / uuid.UUID(hex=job_id).hex)

    def get(self, job_id):
        path = self.directory(job_id) / 'job.json'
        if path.is_symlink() or not path.is_file():
            raise HTTPException(404, 'Image job not found')
        job = json.loads(path.read_text())
        if not isinstance(job, dict) or not all(isinstance(job.get(key), str) for key in ('id', 'status', 'created_at', 'prompt_id')):
            raise ValueError('incomplete job record')
        return job

    def save(self, job):
        job['updated_at'] = now()
        write_json(self.directory(job['id']) / 'job.json', job)
        if job['status'] in ACTIVE:
            self.active = True

    def has_active(self):
        if self.active is None:
            self.active = any(job['status'] in ACTIVE for job in self.list())
        return self.active

    def list(self):
        jobs = []
        if self.root.is_dir():
            for path in self.root.iterdir():
                if re.fullmatch(r'[a-f0-9]{32}', path.name) and not path.is_symlink():
                    try:
                        jobs.append(self.get(path.name))
                    except (HTTPException, OSError, ValueError):
                        continue  # One damaged job must not hide the others.
        return sorted(jobs, key=lambda job: (job['created_at'], job['id']), reverse=True)

    def prune(self, jobs):
        for job in [job for job in jobs if job['status'] not in ACTIVE][HISTORY_LIMIT - 1:]:
            shutil.rmtree(self.directory(job['id']), ignore_errors=True)

    def public(self, job):
        result = {key: value for key, value in job.items() if key not in {'workflow', 'config'}}
        if job['status'] in {'running', 'stopping'} and (step := self.progress.get(job['prompt_id'])):
            result['step'], result['steps_total'] = step
        result['image_url'] = f'/api/generate/jobs/{job["id"]}/image' if job.get('image') else None
        # Old state must look old: after 15 s without an answer from ComfyUI the job is marked stale.
        result['stale'] = job['status'] in ACTIVE and self.slow_since is not None and time.monotonic() - self.slow_since > 15
        return result

    # LoRAs

    def loras(self):
        folder = self.models / 'loras'
        items, cache = [], {}
        if not folder.is_dir():
            return items
        for path in sorted(folder.rglob('*.safetensors')):
            try:
                path = under(folder, path)
                stat = path.stat()
            except (HTTPException, OSError):
                continue
            name = path.relative_to(folder).as_posix()
            key = (name, stat.st_mtime_ns, stat.st_size)
            if key in self.lora_cache:
                cache[key] = self.lora_cache[key]
            else:
                try:
                    metadata, keys = safetensors_metadata(path)
                    family, triggers = lora_family(metadata, keys), lora_triggers(metadata)
                except (OSError, ValueError):
                    family, triggers = None, []
                parts = Path(name).parts
                if len(parts) == 3 and parts[0] == 'ControlPilot' and re.fullmatch(r'[a-f0-9]{32}', parts[1]):
                    try:
                        family = self.run_family(parts[1]) or family
                    except (HTTPException, OSError, ValueError, KeyError):
                        pass  # The run record is gone; keep what the file header says.
                cache[key] = dict(name=name, label=path.stem, size_bytes=stat.st_size, family=family,
                                  family_label=FAMILY_LABELS.get(family), trigger_words=triggers)
            items.append(cache[key])
        self.lora_cache = cache  # Only files that still exist stay cached.
        return items

    # Jobs

    def prepare(self, req, job_id):
        family = req.family
        choice = next((item for item in self.base_models(family) if item['id'] == req.base_model), None)
        if not choice or not choice['installed']:
            raise HTTPException(400, f'Choose an installed {FAMILY_LABELS[family]} base model')
        config = {key: str(self.models / relative) for key, (_, relative) in MODEL_FILES.get(family, {}).items()}
        config['pretrained_model_name_or_path'] = choice['path']
        if family == 'sd15' and req.base_model in {'realistic-vision', 'realistic-vision-v6-sd15'}:
            config['vae'] = str(self.models / 'vae/vae-ft-mse/diffusion_pytorch_model.safetensors')
        names = [lora.name for lora in req.loras]
        if len(set(names)) != len(names):
            raise HTTPException(400, 'Each LoRA can be in the chain once')
        known = {item['name']: item for item in self.loras()}
        warnings, triggers = [], []
        for lora in req.loras:
            item = known.get(lora.name)
            if item is None:
                raise HTTPException(400, f'LoRA {lora.name} is not in the LoRA library')
            if item['family'] and item['family'] != family:
                raise HTTPException(400, f'{item["label"]} is made for {item["family_label"]}, not {FAMILY_LABELS[family]}. '
                                         'Remove it, or choose a base model of its family.')
            if not item['family']:
                warnings.append(f'The base model of {item["label"]} is unknown. Check the image for a mismatch.')
            if lora.trigger:
                triggers += item['trigger_words']
        values = defaults(family)
        request = dict(req.model_dump(exclude={'job_id'}), job_id=job_id,
                       loras=[lora.model_dump() for lora in req.loras])
        for key in ('width', 'height', 'steps', 'cfg', 'guidance', 'sampler', 'scheduler'):
            if request[key] is None:
                request[key] = values[key]
        if request['seed'] is None:
            request['seed'] = random.randrange(2**32)
        request['final_prompt'] = with_triggers(req.prompt, triggers)
        try:
            workflow = generate_graph(family, config, request, self.registry(), job_id)
        except HTTPException:
            # A model downloaded after the last refresh: read the node registry once more.
            workflow = generate_graph(family, config, request, self.registry(refresh=True), job_id)
        return request, workflow, warnings, choice['label']

    def submit(self, req):
        job_id = req.job_id or uuid.uuid4().hex
        directory = self.directory(job_id)
        # One click, one job: a retried request returns the same job. A new click needs a new job_id.
        if (directory / 'job.json').is_file():
            return self.public(self.get(job_id))
        request, workflow, warnings, label = self.prepare(req, job_id)  # ComfyUI and file reads, outside the lock.
        with self.lock:
            if (directory / 'job.json').is_file():
                return self.public(self.get(job_id))
            jobs = self.list()
            if sum(job['status'] in ACTIVE for job in jobs) >= MAX_ACTIVE:
                raise HTTPException(409, f'{MAX_ACTIVE} images are already waiting. Wait for one to finish or stop one.')
            self.root.mkdir(parents=True, exist_ok=True)
            directory.mkdir(mode=0o700, exist_ok=True)  # A crash before the first save leaves an empty folder.
            job = dict(id=job_id, prompt_id=str(uuid.uuid4()), status='submitting', created_at=now(), finished_at=None,
                       label=label, request=request, workflow=workflow, warnings=warnings, error=None, image=None)
            self.save(job)
            self.prune(jobs)
            self.submitting.add(job_id)
        try:
            with gpu_guard.LAUNCH_LOCK:
                # Training is a warning, not a block: both share the GPU and run slower.
                if gpu_guard.managed_conflicts():
                    job['warnings'].append('Training is running. Both jobs share the GPU, so both run slower, '
                                           'and a large model can run out of GPU memory.')
                result = self.comfy('POST', 'prompt', json={'prompt': workflow, 'client_id': CLIENT_ID,
                                                            'prompt_id': job['prompt_id']})
            if result.get('prompt_id') != job['prompt_id'] or result.get('node_errors'):
                raise HTTPException(400, 'ComfyUI could not check the image workflow')
            job['status'] = 'queued'
        except HTTPException as error:
            job.update(status='failed', error=str(error.detail), finished_at=now())
        except ConnectionError:
            job.update(status='failed', error='ComfyUI is not running. Start it in Services and try again.', finished_at=now())
        except TimeoutError as error:
            job.update(error=f'{error}. Checking whether ComfyUI received the job.', submit_unconfirmed=True)
        finally:
            with self.lock:
                self.save(job)
                self.submitting.discard(job_id)
            self.wake.set()
        if job['status'] == 'failed':
            raise HTTPException(503 if job['error'].startswith('ComfyUI is not running') else 400, job['error'])
        return self.public(job)

    def cancel(self, job_id):
        with self.lock:
            job = self.get(job_id)
            if job['status'] not in ACTIVE:
                raise HTTPException(409, 'This image job has already ended')
            if job_id in self.submitting:
                raise HTTPException(409, 'The job is being sent to ComfyUI. Stop it again in a moment.')
            job.update(cancel_requested=True, cancel_sent=False, status='stopping', error=None)
            self.save(job)
            self.cancelling.add(job_id)
        try:
            # Dequeues a waiting prompt or interrupts only this prompt when it runs; other ComfyUI work goes on.
            self.comfy('POST', f'api/jobs/{job["prompt_id"]}/cancel', timeout=10)
            job['cancel_sent'] = True
            with self.lock:
                try:
                    current = self.get(job_id)
                    if current['status'] == 'stopping':
                        current['cancel_sent'] = True
                        self.save(current)
                except HTTPException:
                    pass  # Deleted meanwhile.
        except (ConnectionError, TimeoutError, HTTPException):
            # The job may have ended first. The next refresh resolves it either way.
            # If ComfyUI still has the prompt then, resolve() lets the user stop it again.
            pass
        finally:
            self.cancelling.discard(job_id)
        self.wake.set()
        return self.public(job)

    def finish(self, job, status, error=None):
        job.update(status=status, error=error, finished_at=now())
        self.progress.pop(job['prompt_id'], None)
        self.save(job)

    def collect(self, job, files):
        """Move the image out of ComfyUI's output folder, which the Gallery scans, into the job folder."""
        # A restart after the move and before the save leaves the image in the job folder. Use it.
        for moved in sorted(self.directory(job['id']).glob('image.*')):
            if moved.is_file() and not moved.is_symlink():
                job['image'] = moved.name
                self.finish(job, 'succeeded')
                return True
        root = self.comfy_output
        for source in files:
            try:
                source = under(root, source)
            except HTTPException:
                continue
            if source.is_file() and not source.is_symlink():
                target = self.directory(job['id']) / ('image' + source.suffix.lower())
                shutil.move(str(source), str(target))
                job['image'] = target.name
                self.finish(job, 'succeeded')
                return True
        return False

    def files_on_disk(self, job):
        folder = self.comfy_output / PREFIX
        return sorted(folder.glob(job['id'] + '_*.png')) if folder.is_dir() and not folder.is_symlink() else []

    def lookup(self, prompt_ids):
        """Read ComfyUI's queue and the history of each prompt, without the lock. Raise when ComfyUI does not answer."""
        try:
            jobs = queue_jobs(self.comfy('GET', 'queue', timeout=10))
        except ValueError:
            raise TimeoutError('ComfyUI sent an unreadable queue') from None
        running = {prompt_id for state, prompt_id, _ in jobs if state == 'running'}
        pending = {prompt_id for state, prompt_id, _ in jobs if state == 'waiting'}
        found = {}
        for prompt_id in prompt_ids:
            entry = self.comfy('GET', 'history/' + prompt_id, timeout=10).get(prompt_id)
            if not entry and prompt_id not in running | pending:
                # The job may have ended between the two reads.
                entry = self.comfy('GET', 'history/' + prompt_id, timeout=10).get(prompt_id)
            found[prompt_id] = entry or ('running' if prompt_id in running else 'queued' if prompt_id in pending else None)
        return found

    def resolve(self, job, entry):
        """Apply what ComfyUI said about one job. Call with the lock held and a fresh copy of the job."""
        if entry in ('running', 'queued'):
            if job['status'] == 'stopping' and not job.get('cancel_sent') and job['id'] not in self.cancelling:
                # The stop request never reached ComfyUI (failed POST or restart) and the prompt is still active.
                job.update(status=entry, cancel_requested=False,
                           error=NOT_SENT)
                return self.save(job)
            if job['status'] != 'stopping':
                job['status'] = entry
            if job['error'] != NOT_SENT:  # Keep the note until the user stops the job again.
                job['error'] = None
            return self.save(job)
        if not entry:
            if self.collect(job, self.files_on_disk(job)):
                return
            if job.get('submit_unconfirmed') or job['status'] == 'submitting':
                created = datetime.fromisoformat(job['created_at'])
                if (datetime.now(timezone.utc) - created).total_seconds() < SUBMIT_GRACE:
                    return  # A busy ComfyUI may still take the prompt; failing it now could leave it running unseen.
                if not job.get('cancel_requested'):
                    return self.finish(job, 'failed', 'ComfyUI did not receive this job. Generate again.')
            if job.get('cancel_requested'):
                return self.finish(job, 'cancelled')
            return self.finish(job, 'interrupted', 'ComfyUI no longer has this job. It restarted or someone removed the job.')
        status = entry.get('status') or {}
        messages = [item[0] for item in status.get('messages', []) if isinstance(item, list) and item]
        if status.get('status_str') == 'error':
            if 'execution_interrupted' in messages:
                return self.finish(job, 'cancelled', None if job.get('cancel_requested') else 'Someone stopped this job in ComfyUI.')
            detail = next((item[1].get('exception_message', '') for item in status.get('messages', [])
                           if isinstance(item, list) and len(item) > 1 and item[0] == 'execution_error'
                           and isinstance(item[1], dict)), '')
            return self.finish(job, 'failed', ('ComfyUI could not make the image: ' + str(detail).strip()[:500]).strip(': '))
        if not status.get('completed', True):
            return
        images = (entry.get('outputs', {}).get('15') or {}).get('images') or []
        files = [self.comfy_output / item.get('subfolder', '') / item.get('filename', '') for item in images
                 if isinstance(item, dict) and item.get('type', 'output') == 'output']
        if not self.collect(job, files + self.files_on_disk(job)):
            self.finish(job, 'failed', 'ComfyUI finished without an image. Check its log in Services.')

    def refresh(self):
        """Resolve every active job against ComfyUI. A stopped ComfyUI has no queue, so its jobs end."""
        if not self.has_active():
            return False
        with self.lock:
            active = [job for job in self.list() if job['status'] in ACTIVE and job['id'] not in self.submitting]
        found = None
        try:
            found = self.lookup([job['prompt_id'] for job in active])
            self.slow_since = None
        except ConnectionError:
            self.slow_since = None
        except (TimeoutError, HTTPException):
            # ComfyUI is busy or slow, not gone: keep the state, and public() marks it stale after 15 s.
            self.slow_since = self.slow_since or time.monotonic()
            return True
        with self.lock:
            for old in active:
                job = None
                try:
                    job = self.get(old['id'])  # A cancel or delete may have changed it meanwhile.
                    if job['status'] not in ACTIVE or job['id'] in self.submitting:
                        continue
                    if found is None:
                        if not self.collect(job, self.files_on_disk(job)):
                            self.finish(job, 'cancelled' if job.get('cancel_requested') else 'interrupted',
                                        None if job.get('cancel_requested') else 'ComfyUI stopped before the image was ready.')
                    else:
                        self.resolve(job, found.get(job['prompt_id']))
                except HTTPException:
                    continue  # Deleted while ComfyUI was read.
                except (OSError, ValueError) as error:
                    log.warning('Image job %s could not be saved: %s', old['id'], error)
                    if job is not None:
                        try:
                            self.finish(job, 'failed', 'ControlPilot could not save the image. Check free disk space.')
                        except OSError:
                            pass
            self.active = any(job['status'] in ACTIVE for job in self.list())
            return self.active

    # Background work

    def listen(self):
        """Keep a websocket to ComfyUI while jobs are active and record the sampler step of our prompts."""
        from websockets.sync.client import connect
        url = local_url('comfy').replace('http://', 'ws://') + '/ws?clientId=' + CLIENT_ID
        while not self.stopping.is_set():
            if not self.has_active():
                self.wake.wait(5)
                continue
            try:
                with connect(url, additional_headers=internal_headers(), open_timeout=5, max_size=2**24) as socket:
                    while not self.stopping.is_set():
                        try:
                            message = socket.recv(timeout=5)
                        except TimeoutError:
                            if not self.has_active():
                                break
                            continue
                        if isinstance(message, str):
                            self.on_message(json.loads(message))
            except Exception:
                self.stopping.wait(3)  # ComfyUI restarts or stops: the refresh loop resolves the jobs.

    def on_message(self, message):
        data = message.get('data') or {}
        kind = message.get('type')
        if kind == 'progress' and str(data.get('node')) == SAMPLER_NODE and data.get('prompt_id'):
            self.progress[data['prompt_id']] = (int(data.get('value', 0)), int(data.get('max', 0)))
        elif kind in {'execution_start', 'execution_success', 'execution_error', 'execution_interrupted'}:
            self.wake.set()

    def work(self):
        while not self.stopping.is_set():
            try:
                busy = self.refresh()
            except Exception:
                log.exception('Image job refresh failed')
                busy = True
            self.wake.wait(1.5 if busy else 10)
            self.wake.clear()

    def start(self):
        if self.threads:
            return
        for target in (self.work, self.listen):
            thread = threading.Thread(target=target, daemon=True, name='generate-' + target.__name__)
            thread.start()
            self.threads.append(thread)

    def close(self):
        self.stopping.set()
        self.wake.set()

    def activity(self):
        """Jobs-feed items: base model, state and step only, never the prompt."""
        items = []
        for job in self.list()[:20]:
            step = self.progress.get(job['prompt_id']) if job['status'] == 'running' else None
            items.append(dict(id='generate:' + job['id'], kind='generate', job_id=job['id'], label='Image · ' + job['label'],
                              state='queued' if job['status'] == 'submitting' else job['status'],
                              created_at=job['created_at'], section='generate',
                              progress=round(100 * step[0] / step[1]) if step and step[1] else None,
                              detail=f'Step {step[0]} of {step[1]}' if step and step[1] else None))
        return items


def create_router(generator, gallery=None):
    router = APIRouter(prefix='/api', route_class=BadRequestRoute)

    @router.get('/generate/options')
    def options():
        try:
            registry = generator.registry()
            sampler = registry.get('KSampler', {}).get('input', {}).get('required', {})
            samplers, schedulers = sampler.get('sampler_name', [None])[0], sampler.get('scheduler', [None])[0]
        except HTTPException:
            samplers = schedulers = None
        families = []
        for family in FAMILIES:
            models = generator.base_models(family)
            missing = [model_id for key, (model_id, relative) in MODEL_FILES.get(family, {}).items()
                       if key != 'pretrained_model_name_or_path' and not (generator.models / relative).is_file()]
            families.append(dict(id=family, label=FAMILY_LABELS[family], defaults=defaults(family), missing=missing,
                                 base_models=[{k: item[k] for k in ('id', 'label', 'installed')} for item in models]))
        return {'families': families, 'samplers': samplers, 'schedulers': schedulers, 'comfy': samplers is not None}

    @router.get('/loras')
    def loras():
        return {'loras': generator.loras()}

    @router.post('/generate/workflow')
    def workflow_only(req: GenerateRequest):
        """The ComfyUI workflow of a request, checked like a job but not sent, for "Open in ComfyUI"."""
        request, workflow, warnings, _ = generator.prepare(req, req.job_id or uuid.uuid4().hex)
        return {'workflow': workflow, 'final_prompt': request['final_prompt'], 'seed': request['seed'], 'warnings': warnings}

    @router.get('/generate/jobs')
    def jobs():
        return {'jobs': [generator.public(job) for job in generator.list()]}

    @router.post('/generate/jobs')
    def submit(req: GenerateRequest):
        return generator.submit(req)

    @router.get('/generate/jobs/{job_id}')
    def job(job_id: str):
        return generator.public(generator.get(job_id))

    @router.post('/generate/jobs/{job_id}/cancel')
    def cancel(job_id: str):
        return generator.cancel(job_id)

    @router.get('/generate/jobs/{job_id}/workflow')
    def workflow(job_id: str):
        return generator.get(job_id)['workflow']

    @router.get('/generate/jobs/{job_id}/image')
    def image(job_id: str):
        job = generator.get(job_id)
        if not job.get('image'):
            raise HTTPException(404, 'This job has no image')
        if job.get('gallery'):
            path = under(generator.comfy_output, generator.comfy_output / job['gallery'])
        else:
            path = under(generator.directory(job_id), generator.directory(job_id) / job['image'])
        if not path.is_file():
            raise HTTPException(404, 'The image file is missing')
        return FileResponse(path, media_type='image/png')

    @router.post('/generate/jobs/{job_id}/gallery')
    def save_to_gallery(job_id: str):
        with generator.lock:
            job = generator.get(job_id)
            if not job.get('image') or job.get('gallery'):
                raise HTTPException(409, 'This image is already in the Gallery' if job.get('gallery') else 'This job has no image')
            folder = under(generator.comfy_output, generator.comfy_output / 'LoRA-Pilot/Generate')
            folder.mkdir(parents=True, exist_ok=True)
            directory = generator.directory(job_id)
            target = folder / f'{uuid.UUID(hex=job_id).hex}.png'
            if target.is_symlink():
                raise HTTPException(409, 'A Gallery file with this name already exists')
            source = next((p for p in directory.glob('image.*') if p.name == job['image']), None)
            if source is not None:
                if source.is_symlink() or not source.is_file():
                    raise HTTPException(404, 'The image file is missing')
                if target.exists():
                    raise HTTPException(409, 'A Gallery file with this name already exists')
                shutil.move(str(source), str(target))
            elif not target.is_file():
                raise HTTPException(404, 'The image file is missing')
            # A move whose record was not saved before is adopted here.
            job['gallery'] = target.relative_to(generator.comfy_output).as_posix()
            generator.save(job)
        if gallery is not None:
            gallery.add('comfy', job['gallery'])  # Shown at once; if this fails, the next scan adds it.
        return generator.public(job)

    @router.delete('/generate/jobs/{job_id}')
    def delete(job_id: str):
        with generator.lock:
            job = generator.get(job_id)
            if job['status'] in ACTIVE:
                raise HTTPException(409, 'Stop the job before you delete it')
            shutil.rmtree(generator.directory(job_id))
            return {'deleted': job_id}

    return router
