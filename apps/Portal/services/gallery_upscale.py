"""The Gallery's upscale queue: it sends images to ComfyUI and follows each job to its output.

Gallery inherits UpscaleQueue. These methods use the Gallery's index (reading, writing, add, ready, wake, roots),
its workflow_file and its slow_since.
"""
import json
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import httpx
from fastapi import HTTPException

from .comfy_access import internal_headers
from .comfy_queue import queue_jobs
from .service_registry import local_url
from .training_runs import now, under

SUBMIT_GRACE = 120
MAX_UPSCALE = 50
UPSCALE_PREFIX = 'LoRA-Pilot/Upscaled'
CLIENT_ID = 'controlpilot-gallery'
UPSCALE_WORKFLOW = {  # ImageScaleBy lanczos ×2, as MediaPilot's example. config/gallery/upscale-workflow.json overrides it.
    '1': {'class_type': 'LoadImage', 'inputs': {'image': '__INPUT_IMAGE__'}},
    '2': {'class_type': 'ImageScaleBy', 'inputs': {'image': ['1', 0], 'upscale_method': 'lanczos', 'scale_by': 2}},
    '3': {'class_type': 'SaveImage', 'inputs': {'images': ['2', 0], 'filename_prefix': '__OUTPUT_PREFIX__'}},
}


class UpscaleQueue:
    def comfy(self, method, path, timeout=30, **kwargs):
        try:
            headers = internal_headers()
        except (OSError, ValueError):
            raise HTTPException(400, 'ComfyUI protection is on, but ControlPilot has no password. Set one in Settings → Access.')
        try:
            with httpx.Client(timeout=timeout, trust_env=False) as client:
                response = client.request(method, f'{local_url("comfy")}/{path}', headers=headers, **kwargs)
        except httpx.ConnectError as error:
            raise ConnectionError('ComfyUI is not running') from error
        except httpx.HTTPError as error:
            raise TimeoutError('ComfyUI did not answer') from error
        if response.status_code >= 400:
            raise HTTPException(400, 'ComfyUI rejected the upscale: ' + response.text[:500])
        try:
            return response.json()
        except ValueError:
            raise TimeoutError('ComfyUI sent an invalid answer') from None

    def workflow(self):
        if not self.workflow_file.exists():
            return json.loads(json.dumps(UPSCALE_WORKFLOW))
        try:
            workflow = json.loads(self.workflow_file.read_text())
        except (OSError, ValueError) as error:
            raise HTTPException(400, f'{self.workflow_file.name} cannot be read: {error}')
        if not isinstance(workflow, dict) or not any(isinstance(node, dict) and node.get('class_type') == 'LoadImage'
                                                     for node in workflow.values()):
            raise HTTPException(400, f'{self.workflow_file.name} needs a LoadImage node')
        return workflow

    def upscale(self, ids):
        if len(set(ids)) > MAX_UPSCALE:
            raise HTTPException(400, f'Select at most {MAX_UPSCALE} images to upscale')
        template = json.dumps(self.workflow())
        with self.reading() as db:
            rows = [dict(row) for row in db.execute(
                f'SELECT id, root, path, name, kind FROM files WHERE id IN ({", ".join("?" * len(set(ids)))})', sorted(set(ids)))]
        jobs = []
        for row in rows:
            if row['kind'] != 'image':
                continue
            job = dict(id=uuid.uuid4().hex, file_id=row['id'], name=row['name'], prompt_id=str(uuid.uuid4()),
                       status='submitting', error=None, unconfirmed=0, created_at=now())
            with self.writing() as db:
                db.execute('INSERT INTO upscales (id, file_id, name, prompt_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                           (job['id'], job['file_id'], job['name'], job['prompt_id'], 'submitting', job['created_at']))
            self.submit(job, row, template)
            jobs.append(job)
        if not jobs:
            raise HTTPException(400, 'Select at least one image. Videos cannot be upscaled.')
        self.wake.set()
        return {'jobs': jobs}

    def submit(self, job, row, template):
        try:
            path = under(self.roots[row['root']], self.roots[row['root']] / row['path'])
            with path.open('rb') as stream:
                uploaded = self.comfy('POST', 'upload/image', files={'image': (f'gallery-{job["id"]}{path.suffix}', stream)},
                                      data={'type': 'input', 'overwrite': 'true'})
            if (not isinstance(uploaded, dict) or not isinstance(uploaded.get('name'), str) or not uploaded['name']
                    or not isinstance(uploaded.get('subfolder') or '', str)):
                raise HTTPException(400, 'ComfyUI did not confirm the image upload')
            name = '/'.join(part for part in (uploaded.get('subfolder') or '', uploaded['name']) if part)
            prefix = UPSCALE_PREFIX + '/' + (re.sub(r'[^A-Za-z0-9._-]+', '-', Path(row['name']).stem).strip('-') or 'image')
            # json.dumps escapes quotes and control characters; [1:-1] drops its outer quotes.
            graph = json.loads(template.replace('__INPUT_IMAGE__', json.dumps(name)[1:-1])
                               .replace('__OUTPUT_PREFIX__', prefix))
            for node in graph.values():
                if isinstance(node, dict) and node.get('class_type') == 'LoadImage':
                    node.setdefault('inputs', {})['image'] = name
            answer = self.comfy('POST', 'prompt', json={'prompt': graph, 'client_id': CLIENT_ID, 'prompt_id': job['prompt_id']})
            if not isinstance(answer, dict) or answer.get('prompt_id') != job['prompt_id'] or answer.get('node_errors'):
                raise HTTPException(400, 'ComfyUI could not check the upscale workflow')
            job['status'] = 'queued'
        except HTTPException as error:
            job.update(status='failed', error=str(error.detail))
        except ConnectionError:
            job.update(status='failed', error='ComfyUI is not running. Start it in Services and try again.')
        except TimeoutError:
            job.update(unconfirmed=1, error='ComfyUI did not answer. Checking whether it received the upscale.')
        except OSError:
            job.update(status='failed', error='The image could not be read')
        self.save_job(job)

    def save_job(self, job):
        finished = now() if job['status'] in ('succeeded', 'failed', 'interrupted') else None
        with self.writing() as db:
            db.execute('UPDATE upscales SET status = ?, error = ?, unconfirmed = ?, output_id = ?, finished_at = ? WHERE id = ?',
                       (job['status'], job['error'], job.get('unconfirmed', 0), job.get('output_id'), finished, job['id']))

    def poll_upscales(self):
        """Resolve active upscales from ComfyUI's queue and history. Return True while some are active."""
        if not self.ready:
            return False
        with self.reading() as db:
            jobs = [dict(row) for row in db.execute(
                "SELECT * FROM upscales WHERE status IN ('submitting', 'queued', 'running')")]
        if not jobs:
            self.slow_since = None
            return False
        try:
            queue = queue_jobs(self.comfy('GET', 'queue', timeout=10))
            entries = {job['prompt_id']: self.comfy('GET', 'history/' + job['prompt_id'], timeout=10) for job in jobs}
        except (ConnectionError, TimeoutError, HTTPException, ValueError):
            self.slow_since = self.slow_since or time.monotonic()
            return True  # Unknown is not failed: keep the jobs and ask again.
        self.slow_since = None
        running = {pid for state, pid, _ in queue if state == 'running'}
        waiting = {pid for state, pid, _ in queue if state == 'waiting'}
        for job in jobs:
            entry = entries[job['prompt_id']]
            entry = entry.get(job['prompt_id']) if isinstance(entry, dict) else None
            self.resolve(job, entry, running, waiting)
        return True

    def resolve(self, job, entry, running, waiting):
        if job['prompt_id'] in running | waiting and not entry:
            job.update(status='running' if job['prompt_id'] in running else 'queued', unconfirmed=0, error=None)
        elif not isinstance(entry, dict):
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(job['created_at'])).total_seconds()
            if job['status'] == 'submitting' and age < SUBMIT_GRACE:
                return
            job.update(status='failed' if job['status'] == 'submitting' else 'interrupted',
                       error='ComfyUI did not receive this upscale.' if job['status'] == 'submitting'
                       else 'ComfyUI no longer has this upscale. It restarted or someone removed the job.')
        else:
            status = entry.get('status') if isinstance(entry.get('status'), dict) else {}
            if status.get('status_str') == 'error':
                job.update(status='failed', error='ComfyUI could not upscale the image.')
            elif not status.get('completed', True):
                return
            else:
                outputs = entry.get('outputs') if isinstance(entry.get('outputs'), dict) else {}
                images = [item for node in outputs.values() if isinstance(node, dict)
                          for item in (node.get('images') if isinstance(node.get('images'), list) else [])
                          if isinstance(item, dict) and item.get('type', 'output') == 'output'
                          and isinstance(item.get('filename'), str)]
                output = None
                for item in images:
                    relative = '/'.join(part for part in (str(item.get('subfolder') or ''), item['filename']) if part)
                    if (output := self.add('comfy', relative)) is not None:
                        break
                if output is None and not images:
                    job.update(status='failed', error='ComfyUI finished without an image.')
                else:
                    job.update(status='succeeded', error=None, output_id=output)
        self.save_job(job)

    def activity(self):
        if not self.ready:
            return []
        with self.reading() as db:
            rows = db.execute('SELECT * FROM upscales ORDER BY created_at DESC LIMIT 20').fetchall()
        stale = self.slow_since is not None and time.monotonic() - self.slow_since > 15
        return [dict(id='upscale:' + row['id'], kind='upscale', label='Upscale · ' + row['name'],
                     state='queued' if row['status'] == 'submitting' else row['status'], created_at=row['created_at'],
                     section='gallery', progress=None, detail=row['error'],
                     stale=stale and row['status'] in ('submitting', 'queued', 'running')) for row in rows]

    def upscales(self):
        with self.reading() as db:
            return [dict(row) for row in db.execute('SELECT * FROM upscales ORDER BY created_at DESC LIMIT 100')]
