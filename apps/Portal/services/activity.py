"""Compact job state for the page-independent activity indicator."""
import re

from fastapi import APIRouter

from .model_names import label as model_label


def progress(lines):
    for line in reversed(lines):
        # Bound regex work and numeric conversion on trainer-controlled log records.
        if len(line) > 1024:
            continue
        if 'steps' not in line:
            continue
        match = re.search(r'(\d{1,3})%\|', line)
        if match:
            return min(100, int(match[1]))
        match = re.search(r'(?<!\d)(\d{1,12})\s{0,16}/\s{0,16}(\d{1,12})(?!\d)', line)
        if match and int(match[2]):
            return min(100, round(100 * int(match[1]) / int(match[2])))
    return None


def wait_reason(reasons):
    """One short line on why the next queued training run does not start."""
    if not isinstance(reasons, list) or not reasons or not isinstance(reasons[0], str):
        return None
    first = reasons[0]
    if first.startswith('ComfyUI has running or queued'):
        first = 'ComfyUI is making images. Training starts when its queue is empty.'
    elif first.startswith('GPU workload:'):
        first = 'Another program uses the GPU. Training starts when it ends.'
    return 'Waiting: ' + first + (f' (+{len(reasons) - 1} more)' if len(reasons) > 1 else '')


def create_router(training, downloads, other_training, datasets=list, generate=list, upscale=list, lora_names=lambda: ({}, {}, {})):
    router = APIRouter()

    @router.get('/api/activity')
    def activity():
        items, unavailable = [], []
        paused = False
        try:
            by_run, by_output, by_id = lora_names()
        except Exception:
            by_run, by_output, by_id = {}, {}, {}  # No LoRA names: the feed keeps its old labels.
        try:
            if training.root.exists():
                training.start()
                with training.lock:
                    paused = training.paused
                    reason = None if paused else wait_reason(training.reason)
                    runs = training.list()
                    queued = [run['id'] for run in runs if run['status'] == 'queued']
                    next_run = queued[-1] if queued and not any(run['status'] in {'running', 'stopping'} for run in runs) else None
                    active = {'queued', 'running', 'stopping'}
                    visible = [run for run in runs if run['status'] in active]
                    visible += [run for run in runs if run['status'] not in active][:100]
                    for run in visible:
                        items.append(dict(id='training:' + run['id'], kind='training', run_id=run['id'],
                            label=by_run.get(run['id']) or by_output.get(run['spec']['output_name'], run['spec']['output_name']), state=run['status'], created_at=run['created_at'],
                            progress=progress(training.logs(run['id'])) if run['status'] == 'running' else None,
                            detail=reason if run['id'] == next_run else None, section='trainpilot'))
        except Exception:
            unavailable.append('Guided training')
        try:
            for job in downloads.list_jobs()['jobs']:
                items.append(dict(id=f'download:{job["name"]}:{job["started_at"]}', kind='download',
                    label=model_label(job['name']), state={'done': 'succeeded', 'error': 'failed'}.get(job['state'], job['state']),
                    created_at=job['started_at'], progress=job['progress_pct'], section='models'))
        except Exception:
            unavailable.append('Downloads')
        try:
            for item in datasets():
                if isinstance(item.get('lora_id'), str) and item['lora_id'] in by_id:
                    item = dict(item, label=by_id[item['lora_id']])
                items.append(item)
        except Exception:
            unavailable.append('Dataset creation')
        try:
            items.extend(generate())
        except Exception:
            unavailable.append('Image generation')
        try:
            items.extend(upscale())
        except Exception:
            unavailable.append('Upscale')
        try:
            items.extend(other_training())
        except Exception:
            unavailable.append('Other training')
        return {'items': items, 'paused': paused, 'unavailable': unavailable}

    return router
