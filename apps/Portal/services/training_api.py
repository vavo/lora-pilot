"""ControlPilot history, queue and LoRA comparison endpoints."""
import json
import logging
import filecmp
import os
import shutil
import stat
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel, Field

from . import gpu_guard, tagpilot_local
from .comfy_queue import queue_jobs
from .training_timing import timing
from .guided_training import GuidedTraining, TrainingRequest, FAMILY_NOTES
from .lora_comparison import ComparisonRequest, checkpoint_order, comparison_outputs, comparison_unavailable, comfy, graph, result_images, SamplesRequest, samples_graph, sample_images, MAX_SAMPLE_CHECKPOINTS
from .lora_conversion import comparison_loras
from .training_runs import TrainingRuns, under, write_json, now
from .experiment_export import ExportRequest, export_plan, build_archive, preview_token
from .training_performance import gpu_snapshot, recommendation
from . import training_estimate
from .first_lora import create_router as create_first_lora_router

log = logging.getLogger(__name__)


class QueueRequest(BaseModel):
    paused: bool


class EstimateRequest(TrainingRequest):
    # loras.py can take the trigger from modelspec.trigger_phrase, which is longer than a typed trigger.
    trigger: str = Field(default='', max_length=200)


class LibraryRequest(BaseModel):
    action: Literal['copy', 'move'] = 'copy'


def create_router(workspace, models, resolve_dataset, resolve_config, model_name, legacy_conflicts, invalidate_datasets=lambda: None, model_entries=lambda: []):
    router = APIRouter(prefix='/api/training')
    workspace, models = Path(workspace).resolve(), Path(models).resolve()
    recipe = GuidedTraining(workspace, models, resolve_dataset, resolve_config, model_name, model_entries)
    queue = TrainingRuns(under(workspace, workspace / 'config/training'), recipe.prepare, recipe.launch,
                         legacy_conflicts)
    router.include_router(create_first_lora_router(workspace, queue, recipe, invalidate_datasets))
    queue.base_models = recipe.base_models  # Generate offers the same installed base models.

    def managed_conflicts():
        reasons = legacy_conflicts()
        if queue.proc and queue.proc.poll() is None:
            reasons.append('A guided training run is active.')
        if queue.owner:
            reasons.extend(queue.orphan_conflicts())
        return reasons

    gpu_guard.managed_conflicts = managed_conflicts

    def ready():
        queue.start()

    def artifact_paths(run):
        output = under(workspace / 'outputs', Path(run['output_dir']))
        library = under(models, models / 'loras/ControlPilot' / run['id'])
        paths = {}
        for name in run.get('library_files', []):
            path = library / Path(name).name
            if name == path.relative_to(models / 'loras').as_posix() and not path.is_symlink() and path.is_file():
                paths[path.name] = under(library, path)
        for path in output.glob('*.safetensors'):
            if not path.is_symlink() and path.is_file():
                paths[path.name] = under(output, path)
        return paths

    def artifacts(run):
        paths = artifact_paths(run)
        final_names = {run['spec']['output_name'] + '.safetensors', Path(run['output_dir']).name + '.safetensors'}
        # final marks the run's own output file, so a name like robot-1.safetensors is never read as epoch 1.
        return [dict(name=name, size_bytes=paths[name].stat().st_size,
                     in_output=paths[name].parent == Path(run['output_dir']), final=name in final_names)
                for name in sorted(paths, key=lambda name: (name in final_names, checkpoint_order(name)))]

    def public(run, detail=False):
        data = {key: value for key, value in run.items() if key not in {'template', 'dataset_fingerprint', 'process_identity'}}
        recovery = recipe.recovery(run)
        data['recovery_option'] = {key: value for key, value in recovery.items() if key != 'path'} if recovery else None
        data['comparison_unavailable'] = comparison_unavailable(run['spec']['family'])
        if detail:
            data['library_destination'] = str(models / 'loras/ControlPilot' / run['id'])
            data['comparison_workflow'] = (queue.directory(run['id']) / 'comparison-workflow.json').is_file()
            data['artifacts'] = artifacts(run)
            data['lines'] = queue.logs(run['id'])
            log = queue.directory(run['id']) / 'run.log'
            data['timing'] = timing(run, data['lines'], log.stat().st_mtime if log.is_file() else None)
            data['config_text'] = under(queue.directory(run['id']), queue.directory(run['id']) / 'template.toml').read_text()
            output = under(workspace / 'outputs', Path(run['output_dir']))
            effective = output / f'{output.name}.toml' if run['spec']['family'] == 'sdxl' else queue.directory(run['id']) / 'effective.toml'
            effective = under(workspace, effective)
            if effective.is_file():
                data['effective_config'] = effective.read_text()
        return data

    @router.on_event('startup')
    def recover():
        if queue.root.exists():
            ready()

    @router.on_event('shutdown')
    def close():
        queue.close()

    @router.get('/runs')
    def list_runs(search: str = Query('', max_length=200), family: str = '', status: str = '',
                  offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
        ready()
        with queue.lock:
            runs = queue.list()
            term = search.strip().casefold()
            matching = [run for run in runs if (not family or run['spec']['family'] == family)
                        and (not status or run['status'] == status)
                        and (not term or term in (run['spec']['output_name'] + ' ' + run['spec']['dataset_name']).casefold())]
            return {'runs': [public(run) for run in matching[offset:offset + limit]], 'paused': queue.paused,
                    'conflicts': queue.reason, 'active_id': queue.current, 'total': len(matching),
                    'queued_count': sum(run['status'] == 'queued' for run in runs),
                    'succeeded_count': sum(run['status'] == 'succeeded' for run in runs)}

    @router.get('/runs/{run_id}/artifacts/{filename}')
    def download_artifact(run_id: str, filename: str):
        ready()
        with queue.lock:
            run = queue.get(run_id)
            if run['status'] in {'queued', 'running', 'stopping'}:
                raise HTTPException(409, 'Wait for training to stop before downloading a checkpoint')
            selected = next((item for item in artifacts(run) if item['name'] == filename), None)
            if not selected:
                raise HTTPException(404, 'Checkpoint not found')
            filename = selected['name']
            path = artifact_paths(run)[filename]
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                raise HTTPException(404, 'Checkpoint unavailable')
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                os.close(fd)
                raise HTTPException(400, 'Checkpoint must be a regular file')
            stream = os.fdopen(fd, 'rb')
        def chunks():
            try:
                while data := stream.read(1024 * 1024):
                    yield data
            finally:
                stream.close()
        from urllib.parse import quote
        return StreamingResponse(chunks(), background=BackgroundTask(stream.close), media_type='application/octet-stream', headers={
            'Content-Length': str(info.st_size), 'Content-Disposition': "attachment; filename*=UTF-8''" + quote(filename, safe='')})

    @router.get('/base-models')
    def base_models(family: str = 'sdxl'):
        if family not in FAMILY_NOTES:
            raise HTTPException(400, 'Unknown training model family')
        return {'models': [{key: value for key, value in item.items() if key != 'path'}
                           for item in recipe.base_models(family)]}

    @router.get('/model-requirements')
    def model_requirements(family: str = 'sdxl', base_model: str = ''):
        if family not in FAMILY_NOTES:
            raise HTTPException(400, 'Unknown training model family')
        checks = recipe.requirements(dict(family=family, base_model=base_model, profile='regular'))
        catalog = {entry.name: entry for entry in model_entries()}
        rows = []
        seen = set()
        for item in checks['items']:
            if item['value'] and item['value'] in seen:
                continue
            seen.add(item['value'])
            entry = catalog.get(item['model_name'])
            rows.append(dict(key=item['key'], id=item['model_name'], installed=item['exists'],
                             size_bytes=entry.expected_size_bytes if entry else None))
        captioner = catalog.get('dataset-local-captioner')
        rows.append(dict(key='captioner', id='dataset-local-captioner',
                         installed=tagpilot_local.model_ready(recipe.models / 'text_encoders' / tagpilot_local.MODEL_NAME),
                         size_bytes=captioner.expected_size_bytes if captioner else None))
        return {'items': rows}

    @router.post('/preflight')
    def preflight(req: TrainingRequest):
        config = None
        if req.source_run_id:
            ready()
            old = queue.get(req.source_run_id)
            if req.base_model != old['spec'].get('base_model', ''):
                raise HTTPException(400, 'Clear the saved configuration before changing the base model')
            if old['spec']['family'] != req.family:
                raise HTTPException(400, 'Saved configuration belongs to a different model family')
            config = old['template']
        checks = recipe.requirements(req.model_dump(), config)
        return dict(checks, conflicts=managed_conflicts(), warnings=gpu_guard.conflicts(),
                    note=FAMILY_NOTES[req.family])

    @router.post('/recommendation')
    def hardware_recommendation(req: TrainingRequest):
        ready()
        return recommendation(req.family, req.profile, queue.list(), gpu_snapshot())

    @router.post('/estimate')
    def estimate(req: EstimateRequest):
        """Per-preset time and cost, free disk and the trigger word in captions. Each part fails alone."""
        ready()
        try:
            dataset = recipe.resolve_dataset(req.dataset_name).resolve()
            files = recipe.dataset_files(dataset)
            dataset_bytes, dataset_error = sum(path.stat().st_size for path in files), ''
            fingerprint = recipe.fingerprint(dataset, files)
        except HTTPException as error:
            dataset, files, dataset_bytes, fingerprint = None, [], None, None
            dataset_error = error.detail
        except OSError:
            # The OS message names server paths: it goes to the log, the page gets a plain reason.
            log.exception('Estimate: the dataset did not read')
            dataset, files, dataset_bytes, fingerprint = None, [], None, None
            dataset_error = 'a file is unreadable. The server log has the details.'
        gpu = gpu_snapshot()
        rate, rate_reason = training_estimate.hourly_rate()
        hardware = req.hardware.model_dump()
        try:
            runs, runs_error = queue.list(), ''
        except (OSError, ValueError, KeyError, TypeError, AttributeError, HTTPException):
            # A run.json that is not a run record must not take the disk and trigger parts down too.
            log.exception('Estimate: past runs did not read')
            runs, runs_error = [], 'a run record is unreadable or broken. The server log has the details.'
        presets = training_estimate.presets(req.family, hardware, runs, gpu, rate, rate_reason, workspace, fingerprint)
        if runs_error:
            for entry in presets.values():
                entry.update(seconds=None, cost_usd=None, checkpoint_bytes=None, basis='',
                             reason=f'Past runs did not read: {runs_error}')
        disk = training_estimate.disk(queue.root, dataset_bytes, presets[req.profile]['checkpoint_bytes'], dataset_error)
        if req.trigger.strip() and dataset is None:
            trigger = dict(trigger=req.trigger.strip(), captions=None, with_trigger=None, starts=None,
                           error=f'The dataset did not read: {dataset_error}')
        else:
            trigger = training_estimate.trigger(dataset, files, req.trigger.strip(), fingerprint)
        return dict(profile=req.profile, family=req.family, gpu=gpu['name'] if gpu else None, hourly_usd=rate,
                    presets=presets, disk=disk, trigger=trigger)

    @router.post('/runs')
    def submit(req: TrainingRequest):
        ready()
        spec = req.model_dump()
        if req.source_run_id:
            old = queue.get(req.source_run_id)
            if req.base_model != old['spec'].get('base_model', ''):
                raise HTTPException(400, 'Clear the saved configuration before changing the base model')
            if old['spec']['family'] != req.family:
                raise HTTPException(400, 'Saved configuration belongs to a different model family')
            spec['_template'] = dict(old['template'])
            if req.family != 'sdxl' and req.profile != old['spec']['profile']:
                profile = recipe.template(spec)
                for key in ('network_dim', 'network_alpha', 'max_train_steps'):
                    spec['_template'][key] = profile[key]
        return public(queue.submit(spec))

    @router.post('/queue')
    def set_queue(req: QueueRequest):
        ready()
        queue.set_paused(req.paused)
        return {'paused': queue.paused}

    @router.get('/runs/{run_id}')
    def get_run(run_id: str):
        ready()
        with queue.lock:
            return public(queue.get(run_id), detail=True)

    @router.post('/runs/{run_id}/cancel')
    def cancel_run(run_id: str):
        ready()
        return public(queue.cancel(run_id))

    @router.post('/runs/{run_id}/repeat')
    def repeat_run(run_id: str):
        ready()
        with queue.lock:
            old = queue.get(run_id)
            return public(queue.submit(dict(old['spec'], _template=old['template'])))

    @router.post('/runs/{run_id}/resume')
    def resume_run(run_id: str):
        ready()
        with gpu_guard.LAUNCH_LOCK, queue.lock:
            old = queue.get(run_id)
            if queue.orphan_conflicts():
                raise HTTPException(409, 'An interrupted training process is still running. Stop it before resuming.')
            if any(run.get('recovery', {}).get('source_run_id') == run_id and run['status'] in {'queued', 'running', 'stopping'}
                   for run in queue.list() if run.get('recovery')):
                raise HTTPException(409, 'This run already has a queued or active continuation')
            recovery = recipe.recovery(old)
            if not recovery:
                raise HTTPException(409, 'No saved training state or checkpoint is available. Use Repeat run to start again.')
            dataset = recipe.resolve_dataset(old['spec']['dataset_name']).resolve()
            if recipe.fingerprint(dataset, recipe.dataset_files(dataset)) != old['dataset_fingerprint']:
                raise HTTPException(409, 'The dataset changed. Use Repeat run to train with the current dataset.')
            recovery['source_run_id'] = run_id
            return public(queue.submit(dict(old['spec'], _template=old['template'], _recovery=recovery,
                                            _expected_fingerprint=old['dataset_fingerprint'])))

    def publish_lora(run, name):
        selected = next((item for item in artifacts(run) if item['name'] == name), None)
        if selected is None or run['status'] != 'succeeded':
            raise HTTPException(400, 'Select a saved artifact from a successful training run')
        filename = selected['name']
        source = artifact_paths(run)[filename]
        target_dir = under(models, models / 'loras' / 'ControlPilot' / run['id'])
        target_dir.mkdir(parents=True, exist_ok=True)
        target = under(target_dir, target_dir / filename)
        if target.exists():
            # Never overwrite a user-edited library copy.
            if not filecmp.cmp(target, source, shallow=False):
                raise HTTPException(409, 'A different LoRA already exists in the library destination')
        else:
            temporary = target_dir / (filename + '.partial')
            created = False
            try:
                with temporary.open('xb') as dest:
                    created = True
                    with source.open('rb') as src:
                        shutil.copyfileobj(src, dest)
                os.link(temporary, target)
            except FileExistsError:
                raise HTTPException(409, 'LoRA library destination already exists; retry after checking it')
            finally:
                if created:
                    temporary.unlink(missing_ok=True)
        name = target.relative_to(models / 'loras').as_posix()
        run['library_files'] = sorted(set(run.get('library_files', []) + [name]))
        queue.save(run)
        return name

    def publish_checkpoint(run_id, name):
        ready()
        with queue.lock:
            return publish_lora(queue.get(run_id), name)

    queue.publish = publish_checkpoint  # The LoRA record publishes the checkpoint the user picks.

    @router.post('/runs/{run_id}/library')
    def publish_run(run_id: str, req: LibraryRequest = LibraryRequest()):
        ready()
        with queue.lock:
            run = queue.get(run_id)
            names = [publish_lora(run, item['name']) for item in artifacts(run)]
            if not names:
                raise HTTPException(400, 'No trained files are available')
            run['library_files'] = names
            queue.save(run)
            # Copy and validate every destination before removing any originals.
            if req.action == 'move':
                for item in artifacts(run):
                    if item['in_output']:
                        artifact_paths(run)[item['name']].unlink()
            return {'files': names, 'action': req.action, 'destination': str(models / 'loras/ControlPilot' / run_id)}

    def comparison_file(run_id):
        return under(queue.directory(run_id), queue.directory(run_id) / 'comparison.json')

    def package_plan(run_id, request):
        ready()
        run = queue.get(run_id)
        path = comparison_file(run_id)
        comparison = json.loads(path.read_text()) if path.exists() else {}
        return export_plan(workspace, models, queue.directory(run_id), run, artifact_paths(run), request, comparison)

    @router.post('/runs/{run_id}/export/preview')
    def preview_export(run_id: str, req: ExportRequest):
        files, metadata = package_plan(run_id, req)
        return dict(files=[dict(name=name, size_bytes=size) for _, _, name, size in files]
                          + [dict(name='experiment.json'), dict(name='README.md')], metadata=metadata,
                    token=preview_token(files, metadata))

    @router.get('/runs/{run_id}/export')
    def download_export(run_id: str, artifact: str = Query(max_length=255),
                        token: str = Query(min_length=64, max_length=64),
                        trigger_words: str = Query('', max_length=500), sample_prompt: str = Query('', max_length=4000),
                        images: list[int] = Query(default=[], max_length=65)):
        req = ExportRequest(artifact=artifact, trigger_words=trigger_words, sample_prompt=sample_prompt, images=images)
        files, metadata = package_plan(run_id, req)
        if token != preview_token(files, metadata):
            raise HTTPException(409, 'The package changed. Preview it again before downloading.')
        stream = build_archive(queue.directory(run_id), files, metadata)
        def chunks():
            try:
                while data := stream.read(1024 * 1024):
                    yield data
            finally:
                stream.close()
        return StreamingResponse(chunks(), media_type='application/zip', background=BackgroundTask(stream.close),
                                 headers={'Content-Disposition': 'attachment; filename="lora-experiment.zip"'})

    @router.post('/runs/{run_id}/comparison/prepare')
    def prepare_comparison(run_id: str, req: ComparisonRequest):
        ready()
        with queue.lock:
            run = queue.get(run_id)
            if reason := comparison_unavailable(run['spec']['family']):
                raise HTTPException(400, reason)
            selected = [item['name'] for item in artifacts(run)] if req.all_checkpoints else [req.artifact]
            if not selected or any(name is None for name in selected):
                raise HTTPException(400, 'Select a checkpoint or compare all checkpoints')
            if len(selected) > 64:
                raise HTTPException(400, 'Compare a single checkpoint for runs with more than 64 saved files')
            names = [publish_lora(run, name) for name in selected]
            names = comparison_loras(models, run, names)
            # Refresh after publishing: loader dropdowns are the runtime source of truth.
            registry = comfy('GET', 'object_info')
            prompt = graph(run, req, names, registry)
            path = under(queue.directory(run_id), queue.directory(run_id) / 'comparison-workflow.json')
            write_json(path, prompt)
            return {'workflow': prompt}

    @router.get('/runs/{run_id}/comparison/workflow')
    def get_workflow(run_id: str):
        ready()
        queue.get(run_id)
        path = under(queue.directory(run_id), queue.directory(run_id) / 'comparison-workflow.json')
        if not path.exists():
            raise HTTPException(404, 'Prepare a comparison first')
        return JSONResponse(json.loads(path.read_text()), headers={'Content-Disposition': 'attachment; filename="lora-comparison.json"'})

    def comfy_queue():
        try:
            return queue_jobs(comfy('GET', 'queue'))
        except ValueError:
            raise HTTPException(503, 'ComfyUI sent an unreadable queue. Check Services and try again.')

    @router.get('/runs/{run_id}/comparison')
    def comparison_status(run_id: str):
        ready()
        with queue.lock:
            queue.get(run_id)
            path = comparison_file(run_id)
            if not path.exists():
                return {'status': 'none', 'images': []}
            data = json.loads(path.read_text())
            if data['status'] not in {'queued', 'running'}:
                return data
            history = comfy('GET', 'history/' + data['prompt_id']).get(data['prompt_id'])
            if history:
                data['images'] = result_images(history, data.get('outputs'))
                expected_count = len(data.get('outputs', [])) or 2
                status = history.get('status', {})
                if status.get('status_str') == 'error':
                    data.update(status='failed', error='ComfyUI generation failed. Inspect its execution log.')
                elif status.get('completed'):
                    data.update(status='succeeded' if len(data['images']) == expected_count else 'failed')
                    if len(data['images']) != expected_count:
                        data['error'] = 'ComfyUI completed without all comparison images.'
            else:
                jobs = comfy_queue()
                running = [prompt_id for state, prompt_id, _ in jobs if state == 'running']
                pending = [prompt_id for state, prompt_id, _ in jobs if state == 'waiting']
                data['status'] = 'running' if data['prompt_id'] in running else 'queued' if data['prompt_id'] in pending else 'unavailable'
                if data['status'] == 'unavailable':
                    data['error'] = 'ComfyUI no longer has this job. Check its history before generating again.'
            write_json(path, data)
            return data

    @router.post('/runs/{run_id}/comparison/reset')
    def reset_comparison(run_id: str):
        ready()
        with queue.lock:
            queue.get(run_id)
            if comfy_queue():
                raise HTTPException(409, 'Wait until the ComfyUI queue is empty before resetting an unconfirmed comparison')
            state = {'status': 'none', 'images': []}
            write_json(comparison_file(run_id), state)
            return state

    @router.post('/runs/{run_id}/comparison')
    def generate_comparison(run_id: str, req: ComparisonRequest):
        ready()
        with gpu_guard.LAUNCH_LOCK, queue.lock:
            current = comparison_status(run_id)
            if current['status'] in {'queued', 'running', 'submitting', 'unknown'}:
                raise HTTPException(409, 'A comparison is active or its submission is unconfirmed. Check ComfyUI before retrying.')
            prompt = prepare_comparison(run_id, req)['workflow']
            state = dict(status='submitting', created_at=now(), request=req.model_dump(), images=[],
                         outputs=comparison_outputs(prompt))
            write_json(comparison_file(run_id), state)
            try:
                result = comfy('POST', 'prompt', json={'prompt': prompt, 'client_id': 'controlpilot-' + run_id})
                if not result.get('prompt_id') or result.get('node_errors'):
                    raise HTTPException(400, 'ComfyUI could not validate the comparison workflow')
                state.update(status='queued', prompt_id=result['prompt_id'])
            except HTTPException as error:
                state.update(status='unknown' if error.status_code == 503 else 'failed', error=str(error.detail))
                write_json(comparison_file(run_id), state)
                raise
            write_json(comparison_file(run_id), state)
            return state

    def samples_file(run_id):
        # The folder is checked; the file itself is not resolved, so a symlink stays visible to load_samples.
        return under(queue.directory(run_id), queue.directory(run_id)) / 'samples.json'

    def public_samples(data):
        return {key: value for key, value in data.items() if key not in {'outputs', 'prompt_id'}}

    @router.get('/runs/{run_id}/samples')
    def samples_status(run_id: str):
        return public_samples(read_samples(run_id))

    UNREADABLE = {'status': 'unreadable', 'images': [],
                  'error': 'The saved samples record cannot be read. Reset it, then make the samples again.'}
    SAMPLE_STATES = {'submitting', 'queued', 'running', 'succeeded', 'failed', 'unknown', 'unavailable', 'none'}

    def load_samples(path):
        """The saved record, {'status': 'none'} when there is none, or a copy of UNREADABLE. Never reads through a symlink."""
        if path.is_symlink():
            return dict(UNREADABLE)
        if not path.exists():
            return {'status': 'none', 'images': []}
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            return dict(UNREADABLE)
        if not isinstance(data, dict) or data.get('status') not in SAMPLE_STATES:
            return dict(UNREADABLE)
        if data['status'] in {'queued', 'running'} and not (isinstance(data.get('prompt_id'), str) and data['prompt_id']
                                                            and isinstance(data.get('outputs'), list)):
            return dict(UNREADABLE)
        if not isinstance(data.get('images'), list):
            data['images'] = []
        return data

    def save_samples(path, data, quiet=False):
        try:
            write_json(path, data)
        except OSError:
            if not quiet:
                raise
            log.exception('Could not save %s', path)

    def read_samples(run_id):
        ready()
        with queue.lock:
            queue.get(run_id)
            path = samples_file(run_id)
            data = load_samples(path)
            if data['status'] == 'submitting':
                # No request is in flight while we hold the lock: the server stopped during the submission.
                data.update(status='unknown', error='The server stopped while it sent the samples to ComfyUI. Check ComfyUI, then reset.')
                save_samples(path, data, quiet=True)
                return data
            if data['status'] not in {'queued', 'running'}:
                return data
            history = comfy('GET', 'history/' + data['prompt_id'])
            history = history.get(data['prompt_id']) if isinstance(history, dict) else None
            if history is not None and not isinstance(history, dict):
                data.update(status='failed', error='ComfyUI sent an unreadable history. Reset, then make the samples again.')
            elif history:
                data['images'] = sample_images(history, data['outputs'])
                status = history.get('status') if isinstance(history.get('status'), dict) else {}
                if status.get('status_str') == 'error':
                    data.update(status='failed', error='ComfyUI generation failed. Inspect its execution log.')
                elif status.get('completed'):
                    if len(data['images']) == len(data['outputs']):
                        data['status'] = 'succeeded'
                    else:
                        data.update(status='failed', error='ComfyUI completed without all sample images.')
            else:
                jobs = comfy_queue()
                running = [prompt_id for state, prompt_id, _ in jobs if state == 'running']
                pending = [prompt_id for state, prompt_id, _ in jobs if state == 'waiting']
                data['status'] = 'running' if data['prompt_id'] in running else 'queued' if data['prompt_id'] in pending else 'unavailable'
                if data['status'] == 'unavailable':
                    data['error'] = 'ComfyUI no longer has this job. Check its history before making samples again.'
            save_samples(path, data, quiet=True)
            return data

    @router.post('/runs/{run_id}/samples/reset')
    def reset_samples(run_id: str):
        ready()
        with queue.lock:
            queue.get(run_id)
            if comfy_queue():
                raise HTTPException(409, 'Wait until the ComfyUI queue is empty before resetting unconfirmed samples')
            state = {'status': 'none', 'images': []}
            write_json(samples_file(run_id), state)
            return state

    @router.post('/runs/{run_id}/samples')
    def make_samples(run_id: str, req: SamplesRequest):
        ready()
        with gpu_guard.LAUNCH_LOCK, queue.lock:
            run = queue.get(run_id)
            if run['status'] != 'succeeded':
                raise HTTPException(400, 'Samples need a successful training run')
            if reason := comparison_unavailable(run['spec']['family']):
                raise HTTPException(400, reason)
            current = read_samples(run_id)
            if current['status'] == 'unreadable':
                raise HTTPException(409, current['error'])
            if current['status'] in {'queued', 'running', 'submitting', 'unknown'}:
                raise HTTPException(409, 'Samples are being made or their submission is unconfirmed. Check ComfyUI before retrying.')
            labels = [item['name'] for item in artifacts(run)][-MAX_SAMPLE_CHECKPOINTS:]
            if not labels:
                raise HTTPException(400, 'No trained files are available')
            try:
                names = comparison_loras(models, run, [publish_lora(run, name) for name in labels])
            except OSError as error:
                raise HTTPException(409, f'A checkpoint could not be copied into the LoRA library ({error.strerror or type(error).__name__}). Check the disk and try again.')
            prompt, outputs = samples_graph(run, req, names, labels, comfy('GET', 'object_info'))
            state = dict(status='submitting', created_at=now(), request=req.model_dump(), images=[], outputs=outputs)
            write_json(samples_file(run_id), state)
            try:
                result = comfy('POST', 'prompt', json={'prompt': prompt, 'client_id': 'controlpilot-' + run_id})
                if not isinstance(result, dict):
                    raise HTTPException(503, 'ComfyUI sent an unreadable answer. Check ComfyUI, then reset.')
                if not isinstance(result.get('prompt_id'), str) or not result['prompt_id'] or result.get('node_errors'):
                    raise HTTPException(400, 'ComfyUI could not validate the samples workflow')
                state.update(status='queued', prompt_id=result['prompt_id'])
            except HTTPException as error:
                state.update(status='unknown' if error.status_code == 503 else 'failed', error=str(error.detail))
                save_samples(samples_file(run_id), state, quiet=True)
                raise
            write_json(samples_file(run_id), state)
            return public_samples(state)

    return router, queue
