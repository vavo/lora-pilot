"""LoRA records: one object per LoRA that links its dataset, caption set, runs, checkpoint and trigger word."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import threading
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from .activity import progress as log_progress
from .generate import lora_family, lora_triggers, safetensors_metadata
from .lora_comparison import checkpoint_order
from .model_usage import _comfy_strings, read_comfy_queue
from .training_runs import ACTIVE, now, under, write_json

log = logging.getLogger(__name__)
ID = re.compile(r'[a-f0-9]{32}')
RECORD_FILE = re.compile(r'([a-f0-9]{32})\.json')
JOB_ACTIVE = {'submitting', 'queued', 'running', 'stopping'}
VERSION = 1
KINDS = {'', 'person', 'character', 'style'}
FAMILIES = {'sdxl', 'flux1', 'sd15', 'sd35_medium', 'sd35_large', 'anima', 'lumina2', 'hunyuan_image21'}
TRIGGER = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,39}')
BASE_MODEL = re.compile(r'[a-z0-9.-]{0,100}')


def record_id(kind, key):
    return hashlib.sha256(f'{kind}:{key}'.encode()).hexdigest()[:32]


def dataset_key(name):
    name = str(name or '')
    return name[2:] if name.startswith('1_') else name


def iso(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat()


def output_slug(name):
    """A run output name from a shown name: letters, digits, _ and -, as TrainingRequest needs."""
    slug = re.sub(r'[^A-Za-z0-9_-]+', '_', unicodedata.normalize('NFKD', name).encode('ascii', 'ignore').decode()).strip('_-').lower()
    return slug[:60] or 'lora'


def check_name(name):
    if not isinstance(name, str):
        raise HTTPException(400, 'Name must be text')
    name = name.strip()
    if not 1 <= len(name) <= 80 or any(unicodedata.category(c).startswith('C') for c in name):
        raise HTTPException(400, 'Name must be 1 to 80 characters with no control characters')
    return name


def run_of_path(rel):
    parts = Path(rel).parts
    return parts[1] if len(parts) == 3 and parts[0] == 'ControlPilot' and ID.fullmatch(parts[1]) else None


class LoraRecords:
    def __init__(self, workspace, models, queue, generate_jobs=lambda: [], comfy_queue=read_comfy_queue,
                 owned_paths=lambda: set(), datasets=lambda: {}, publish=None,
                 builder=None, builder_links=lambda: {}):
        self.workspace, self.models = Path(workspace), Path(models)
        self.root = self.workspace / 'config/loras'
        self.folder = self.models / 'loras'
        self.queue, self.generate_jobs = queue, generate_jobs
        self.comfy_queue, self.owned_paths = comfy_queue, owned_paths
        # datasets() -> {dir name: {images, captioned_images, preview_files}}; publish(run_id, name) -> library path.
        self.datasets, self.publish = datasets, publish
        # builder(job id) -> job summary or raises; builder_links() -> {lora id: job id}. Both read files and take no lock.
        self.builder, self.builder_links = builder, builder_links
        self.lock = threading.RLock()

    # Store

    @property
    def marker(self):
        return self.root / 'migration.json'

    def _path(self, record_id_):
        return self.root / f'{record_id_}.json'

    def _save(self, record):
        self.root.mkdir(parents=True, exist_ok=True)
        write_json(self._path(record['id']), record)

    def _load(self):
        records = {}
        if self.root.is_dir():
            for path in sorted(self.root.iterdir()):
                match = RECORD_FILE.fullmatch(path.name)
                if not match or path.is_symlink():
                    continue
                try:
                    record = json.loads(path.read_text())
                    if not isinstance(record, dict) or record.get('id') != match[1]:
                        raise ValueError('wrong record id')
                    # A record with lists of the wrong type is unreadable too; it stays on disk untouched.
                    if not all(isinstance(record.get(key, []), list) and all(isinstance(item, str) for item in record.get(key, []))
                               for key in ('files', 'runs', 'output_names', 'delete_runs')):
                        raise ValueError('wrong record fields')
                    records[match[1]] = record
                except (OSError, ValueError):
                    log.warning('Skipping unreadable LoRA record %s', path.name)
        return records

    def names(self):
        """(by run id, by output name, by LoRA id) -> shown LoRA name, for the jobs feed and usage text.

        It takes no lock: records are written atomically, so a held lock (sync, a ComfyUI read) cannot stall a feed.
        """
        by_run, by_output, by_id = {}, {}, {}
        for record in self._load().values():
            name = record.get('name')
            if not isinstance(name, str) or not name.strip():
                continue
            name = name.strip()
            by_id[record['id']] = name
            by_run.update({run: name for run in record.get('runs') or []})
            by_output.update({output: name for output in record.get('output_names') or []})
        return by_run, by_output, by_id

    # Scanning

    def _library_files(self):
        found = set()
        if not self.folder.is_dir():
            return found
        for base, dirs, names in os.walk(self.folder, followlinks=False):
            dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(base, d))]
            for name in names:
                path = Path(base) / name
                if path.suffix.lower() != '.safetensors' or path.is_symlink() or not path.is_file():
                    continue
                try:
                    under(self.folder, path)
                except HTTPException:
                    continue
                found.add(path.relative_to(self.folder).as_posix())
        return found

    def _library_path(self, rel):
        """The file in models/loras, or None when it is missing, a link, or outside the folder."""
        try:
            path = self.folder / rel
            if path.is_symlink() or not path.is_file():
                return None
            return under(self.folder, path)
        except (HTTPException, OSError, ValueError):
            return None

    def _output_dir(self, run):
        try:
            output = Path(run['output_dir'])
            expected = self.workspace / 'outputs' / f"{(run.get('spec') or {}).get('output_name')}-{run['id']}"
            if os.path.realpath(output) != os.path.realpath(expected) or output.is_symlink():
                return None
            return under(self.workspace / 'outputs', output)
        except (HTTPException, KeyError, OSError, TypeError):
            return None

    def _run_artifacts(self, run):
        """name -> (library-relative path or None, absolute path). Library copies win over outputs."""
        found = {}
        output = self._output_dir(run)
        if output and output.is_dir():
            for path in output.glob('*.safetensors'):
                if not path.is_symlink() and path.is_file():
                    found[path.name] = (None, path)
        library = self.folder / 'ControlPilot' / run['id']
        if library.is_dir() and not library.is_symlink():
            for path in library.glob('*.safetensors'):
                rel = path.relative_to(self.folder).as_posix()
                if self._library_path(rel):
                    found[path.name] = (rel, path)
        return found

    def _checkpoint(self, group):
        latest = next((run for run in reversed(group) if run.get('status') == 'succeeded'), None)
        if not latest:
            return None
        found = self._run_artifacts(latest)
        if not found:
            return None
        spec = latest.get('spec') or {}
        finals = [name + '.safetensors' for name in (spec.get('output_name'), Path(str(latest.get('output_dir') or '')).name) if name]
        name = next((n for n in finals if n in found), None) or max(found, key=checkpoint_order)
        return {'run_id': latest['id'], 'name': name, 'file': found[name][0]}

    def _checkpoint_path(self, record):
        checkpoint = record.get('checkpoint')
        if not checkpoint:
            return None
        if checkpoint.get('file'):
            return self._library_path(checkpoint['file'])
        if checkpoint.get('run_id'):
            try:
                run = self.queue.get(checkpoint['run_id'])
            except HTTPException:
                return None
            return self._run_artifacts(run).get(checkpoint['name'], (None, None))[1]
        return None

    def _file_metadata(self, path):
        try:
            metadata, keys = safetensors_metadata(path)
            return lora_family(metadata, keys), (lora_triggers(metadata) or [''])[0]
        except (OSError, ValueError, TypeError):
            return None, ''

    def _dataset_trigger(self, dataset_name):
        for name in dict.fromkeys((str(dataset_name or ''), '1_' + dataset_key(dataset_name))):
            try:
                path = self.workspace / 'datasets' / name / 'generation.json'
                if not name or path.is_symlink() or not path.is_file():
                    continue
                data = json.loads(path.read_text())
                for section in ('preparation', 'spec'):
                    trigger = (data.get(section) or {}).get('trigger')
                    if isinstance(trigger, str) and trigger.strip():
                        return trigger.strip()
            except (OSError, ValueError, AttributeError):
                continue
        return ''

    def _trained_fields(self, group):
        latest = group[-1]
        spec = latest.get('spec') or {}
        dataset = spec.get('dataset_name') or None
        fingerprint = latest.get('dataset_fingerprint')
        return {'dataset': dataset,
                'caption_set': {'dataset': dataset, 'fingerprint': fingerprint, 'run_id': latest['id']} if dataset else None,
                'family': spec.get('family') or None, 'base_model': spec.get('base_model') or ''}

    def _trigger(self, record, group):
        trigger = self._dataset_trigger((group[-1].get('spec') or {}).get('dataset_name'))
        if not trigger:
            path = self._checkpoint_path(record)
            trigger = self._file_metadata(path)[1] if path else ''
        return trigger

    # Migration and adoption

    def _reconcile(self, refresh):
        runs = sorted(self.queue.list(), key=lambda r: (r['created_at'], r['id']))
        records = self._load()
        scanned = self._library_files()
        groups = {}
        for run in runs:
            groups.setdefault(str((run.get('spec') or {}).get('output_name') or run['id']), []).append(run)
        claimed = {f for record in records.values() for f in record.get('files') or []}
        for name, group in groups.items():
            ids = {run['id'] for run in group}
            listed = {f for run in group for f in run.get('library_files') or []}
            files = sorted(f for f in scanned if run_of_path(f) in ids or f in listed)
            claimed.update(files)
            existing = next((r for r in records.values() if name in r.get('output_names', [])), None)
            if existing is None:
                if self._path(record_id('trained', name)).exists():
                    continue  # An unreadable record keeps this id; never overwrite it.
                record = self._new_trained(name, group, files)
                self._save(record)
                records[record['id']] = record
            elif refresh and not existing.get('deleting'):
                self._refresh(existing, group, files)
        for rel in sorted(scanned - claimed):
            rid = record_id('file', rel)
            if rid in records or self._path(rid).exists():
                continue
            path = self._library_path(rel)
            if path is None:
                continue
            family, trigger = self._file_metadata(path)
            stamp = iso(path.stat().st_mtime)
            record = self._blank(rid, Path(rel).stem, 'downloaded', stamp)
            record.update(trigger=trigger, family=family, files=[rel], created_at=stamp, updated_at=stamp,
                          checkpoint={'run_id': None, 'name': Path(rel).name, 'file': rel})
            self._save(record)
            records[rid] = record

    @staticmethod
    def _blank(rid, name, source, stamp):
        return {'version': VERSION, 'id': rid, 'name': name, 'source': source, 'kind': '', 'trigger': '', 'family': None,
                'base_model': '', 'dataset': None, 'caption_set': None, 'runs': [], 'output_names': [], 'checkpoint': None,
                'files': [], 'deleting': False, 'created_at': stamp, 'updated_at': stamp}

    def _new_trained(self, name, group, files):
        record = self._blank(record_id('trained', name), name, 'trained', group[0]['created_at'])
        record.update(self._trained_fields(group), runs=[run['id'] for run in group], output_names=[name],
                      files=files, checkpoint=self._checkpoint(group),
                      updated_at=group[-1].get('finished_at') or group[-1]['created_at'])
        record['trigger'] = self._trigger(record, group)
        return record

    def _refresh(self, record, group, files):
        new = dict(record, runs=[run['id'] for run in group], files=sorted(set(record.get('files') or []) | set(files)))
        checkpoint = self._checkpoint(group)
        chosen = record.get('checkpoint') or {}
        ids = [run['id'] for run in group]
        # A checkpoint the user picked stays until a run succeeds after the pick, or until its file is gone.
        # succeeded_runs holds the runs that had succeeded at the pick. Older picks have none: a newer run then replaces them.
        if isinstance(chosen.get('succeeded_runs'), list):
            later = any(run.get('status') == 'succeeded' and run['id'] not in chosen['succeeded_runs'] for run in group)
        else:
            later = chosen.get('run_id') in ids and any(run.get('status') == 'succeeded' for run in group[ids.index(chosen['run_id']) + 1:])
        keep = chosen.get('chosen') and chosen.get('run_id') in ids and self._checkpoint_path(record) is not None and not later
        if checkpoint is not None and not keep:
            new['checkpoint'] = checkpoint
        if record.get('runs') != new['runs']:  # A new run: take its dataset, family and caption set.
            new.update(self._trained_fields(group))
        if not new.get('trigger'):
            new['trigger'] = self._trigger(new, group)
        if new != record:
            new['updated_at'] = now()
            self._save(new)
            record.clear()
            record.update(new)

    def migrate(self):
        with self.lock:
            if self.marker.exists():
                return
            self._reconcile(refresh=False)
            self.root.mkdir(parents=True, exist_ok=True)
            write_json(self.marker, {'version': VERSION, 'finished_at': now()})

    def sync(self):
        with self.lock:
            if self.marker.exists():
                self._reconcile(refresh=True)
            else:
                self.migrate()

    # Dataset rename journal and staging

    @property
    def journal(self):
        return self.root / 'dataset-rename.json'

    def begin_rename(self, old, new):
        with self.lock:
            if self.journal.exists():
                # An earlier rename kept its journal after a read error. Finish it first, never write over it.
                try:
                    self.recover_rename()
                except (OSError, ValueError, KeyError, TypeError):
                    raise HTTPException(409, 'An earlier dataset rename is not finished. Try again in a moment.') from None
            self.root.mkdir(parents=True, exist_ok=True)
            write_json(self.journal, {'old': old, 'new': new})

    def finish_rename(self):
        with self.lock:
            try:
                journal = json.loads(self.journal.read_text())
                old, new = journal['old'], journal['new']
            except FileNotFoundError:
                return
            except (OSError, ValueError, KeyError, TypeError):
                # Keep an unreadable journal: startup tries again, so the records still get the new dataset name.
                log.warning('Dataset rename journal %s cannot be read; kept for the next start', self.journal, exc_info=True)
                raise
            for record in self._load().values():
                updated = dict(record)
                if record.get('dataset') == old:
                    updated['dataset'] = new
                if isinstance(record.get('caption_set'), dict) and record['caption_set'].get('dataset') == old:
                    updated['caption_set'] = dict(record['caption_set'], dataset=new)
                if updated != record:
                    updated['updated_at'] = now()
                    self._save(updated)
            self.journal.unlink(missing_ok=True)

    def recover_rename(self):
        with self.lock:
            if not self.journal.exists():
                return
            journal = json.loads(self.journal.read_text())  # A read error keeps the journal for the next start.
            datasets = self.workspace / 'datasets'
            moved = (datasets / journal['new']).is_dir() and not (datasets / journal['old']).exists()
            if moved:
                self.finish_rename()
            else:
                self.journal.unlink(missing_ok=True)

    def cleanup_staging(self):
        datasets = self.workspace / 'datasets'
        if datasets.is_dir():
            for path in datasets.glob('.dup-*'):
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path, ignore_errors=True)

    def startup(self):
        # A failed step is logged, not fatal: the migration runs again on the next list.
        try:
            self.recover_rename()
        except Exception:
            log.exception('The dataset rename journal could not be finished; the next start tries again')
        try:
            self.cleanup_staging()
            self.migrate()
        except Exception:
            log.exception('LoRA records could not start; the next list tries again')

    # Reading

    def users_by_dataset(self):
        """dataset dir name -> [{id, name}]; reads the record files only, never writes."""
        users = {}
        with self.lock:
            for record in sorted(self._load().values(), key=lambda r: (r.get('created_at', ''), r['id'])):
                if record.get('dataset') and not record.get('deleting'):
                    users.setdefault(record['dataset'], []).append({'id': record['id'], 'name': record.get('name', '')})
        return users

    def active_run_uses(self, dataset):
        key = dataset_key(dataset)
        return any(run.get('status') in ACTIVE and dataset_key((run.get('spec') or {}).get('dataset_name')) == key
                   for run in self.queue.list())

    def _runs_by_id(self, record):
        found = {}
        for run_id in record.get('runs') or []:
            try:
                found[run_id] = self.queue.get(run_id)
            except HTTPException:
                continue
        return found

    def _artifacts(self, record, runs):
        found = {}
        for rel in record.get('files') or []:
            path = self._library_path(rel)
            if path:
                found[str(path)] = path.stat().st_size
        for run in runs.values():
            for _, path in self._run_artifacts(run).values():
                found[str(path)] = path.stat().st_size
        return found

    def _item(self, record, datasets=None):
        runs = self._runs_by_id(record)
        checkpoint = record.get('checkpoint')
        path = self._checkpoint_path(record)
        if record.get('deleting'):
            status = 'deleting'
        elif any(run.get('status') in ACTIVE for run in runs.values()):
            status = 'training'
        elif checkpoint and checkpoint.get('file') and path:
            status = 'ready'
        elif checkpoint and path:
            status = 'not_published'
        elif record['runs'] and runs.get(record['runs'][-1], {}).get('status') == 'failed':
            status = 'failed'
        else:
            status = 'empty'
        artifacts = self._artifacts(record, runs)
        latest = runs.get(record['runs'][-1]) if record.get('runs') else None
        return dict(record, status=status, size_bytes=path.stat().st_size if path else 0,
                    checkpoint_count=len(artifacts), run_count=len(record.get('runs') or []),
                    dataset_info=self._dataset_info(record, datasets), latest_run=self._run_summary(latest),
                    test=self._test(record), builder=self._builder_view(record))

    def _builder_view(self, record):
        job_id = record.get('builder_job')
        if not job_id or self.builder is None:
            return None
        try:
            job = self.builder(job_id)
            if job.get('lora_id') not in (None, record['id']):
                raise ValueError('The job belongs to another LoRA')
            return {k: job[k] for k in ('id', 'status', 'phase', 'made', 'total', 'accepted', 'trial_approved')}
        except Exception as error:
            if not (isinstance(error, HTTPException) and error.status_code == 404):
                log.warning('Dataset builder job %s is unreadable: %s', job_id, error)
            # An unreadable job must not look like "no job".
            return {'id': job_id, 'error': 'The dataset builder job did not load.'}

    def _repair(self, only=None):
        """The job file is the source of truth: relink a lost builder_job, and apply the dataset of a saved job once.
        Each job is read at most once. `only` limits the repair to one record."""
        if self.builder is None:
            return
        try:
            links = self.builder_links()
        except Exception:
            log.exception('Dataset builder jobs unavailable for LoRA records')
            links = {}
        jobs = {}

        def read(job_id, rid):
            if job_id not in jobs:
                try:
                    jobs[job_id] = self.builder(job_id)
                except Exception:
                    jobs[job_id] = None  # Shown by _builder_view; nothing to repair.
            job = jobs[job_id]
            return job if job and job.get('lora_id') in (None, rid) else None

        for rid, record in list(self._load().items()):
            if (only is not None and rid != only) or record.get('source') != 'trained' or record.get('deleting'):
                continue
            changed = {}
            current, newest = record.get('builder_job'), links.get(rid)
            if newest and newest != current:
                job = read(newest, rid)
                old = read(current, rid) if current else None
                # A crash after a second job was saved leaves the first one linked: the newer job wins.
                # Only a job created after the last builder_job choice relinks, so an older job that a read error
                # hid and showed again never undoes that choice.
                if (job and (not old or old.get('created_at', '') < job.get('created_at', ''))
                        and (not record.get('builder_chosen_at') or job.get('created_at', '') > record['builder_chosen_at'])):
                    changed['builder_job'] = newest
            job_id = changed.get('builder_job') or current
            job = read(job_id, rid) if job_id and record.get('builder_applied') != job_id else None
            if job and job['status'] == 'saved' and job.get('dataset'):
                try:
                    dataset = self._dataset_dir(job['dataset'])
                    if dataset != record.get('dataset'):
                        changed.update(dataset=dataset, caption_set=None)
                    changed['builder_applied'] = job_id
                except Exception:
                    pass
            if changed:
                self._save(dict(record, **changed, updated_at=now()))

    def apply_job_dataset(self, rid, job_id, dataset):
        """Set the dataset a finished build made, once per job: a later change of the dataset by the user stays."""
        with self.lock:
            record = self._record(rid)
            if record.get('deleting') or record.get('source') != 'trained' or record.get('builder_applied') == job_id:
                return
            self._save(dict(record, dataset=self._dataset_dir(dataset), caption_set=None, builder_applied=job_id, updated_at=now()))

    def _dataset_info(self, record, datasets):
        if not record.get('dataset'):
            return None
        try:
            if isinstance(datasets, Exception):  # list() read it once and logged the error.
                raise datasets
            entry = (self.datasets() if datasets is None else datasets).get(record['dataset'])
        except Exception as error:
            if error is not datasets:
                log.exception('Dataset list unavailable for LoRA records')
            # A read error is not a missing dataset: the page says so and does not ask for another one.
            return {'name': record['dataset'], 'missing': False, 'error': 'The dataset list did not load.', 'images': 0,
                    'captioned_images': 0, 'preview_files': []}
        if not entry:
            return {'name': record['dataset'], 'missing': True, 'images': 0, 'captioned_images': 0, 'preview_files': []}
        return {'name': record['dataset'], 'missing': False, 'images': entry.get('images', 0),
                'captioned_images': entry.get('captioned_images', 0), 'preview_files': list(entry.get('preview_files') or [])[:3]}

    def _run_summary(self, run):
        if not run:
            return None
        spec = run.get('spec') or {}
        summary = {key: run.get(key) for key in ('id', 'status', 'created_at', 'started_at', 'finished_at', 'error')}
        summary.update(profile=spec.get('profile'), family=spec.get('family'), progress=None)
        if run.get('status') == 'running':
            try:
                summary['progress'] = log_progress(self.queue.logs(run['id']))
            except (HTTPException, OSError):
                pass
        return summary

    def _test(self, record):
        """The saved LoRA test of the chosen checkpoint. Reads the file only; ComfyUI is not asked.
        None when there is no test of that checkpoint; status 'unreadable' when the file did not load."""
        checkpoint = record.get('checkpoint') or {}
        run_id = checkpoint.get('run_id')
        if not run_id:
            return None
        try:
            path = self.queue.directory(run_id) / 'comparison.json'
            if not path.exists() and not path.is_symlink():
                return None
            if path.is_symlink() or not path.is_file():
                raise ValueError('comparison.json is not a file')
            data = json.loads(path.read_text())
            artifact = (data.get('request') or {}).get('artifact')
            if artifact != checkpoint.get('name'):
                return None  # The saved test is of another checkpoint of this run.
            return {'run_id': run_id, 'status': data.get('status'), 'artifact': artifact,
                    'images': [i for i in data.get('images') or [] if isinstance(i, dict)][:8]}
        except (HTTPException, OSError, ValueError, AttributeError, TypeError) as error:
            log.warning('Saved LoRA test of run %s is unreadable: %s', run_id, error)
            return {'run_id': run_id, 'status': 'unreadable', 'error': 'The saved test did not load.', 'images': []}

    def list(self):
        self.sync()
        with self.lock:
            self._repair()
        try:
            datasets = self.datasets()
        except Exception as error:
            log.exception('Dataset list unavailable for LoRA records')
            datasets = error  # Each item then says the list did not load; none says "not found".
        with self.lock:
            records = sorted(self._load().values(), key=lambda r: (r.get('updated_at', ''), r['id']), reverse=True)
            return [self._item(record, datasets) for record in records]

    def _record(self, rid):
        record = self._load().get(rid) if ID.fullmatch(rid) else None
        if record is None:
            raise HTTPException(404, 'LoRA not found')
        return record

    def get(self, rid):
        self.sync()
        with self.lock:
            self._record(rid)
            self._repair(rid)
            return self._item(self._record(rid))

    def rename(self, rid, name):
        return self.update(rid, {'name': name})

    def _dataset_dir(self, name):
        if not isinstance(name, str) or not name or '/' in name or '\\' in name or name in {'.', '..'} or len(name.encode('utf-8', 'surrogatepass')) > 200:
            raise HTTPException(400, 'Choose a dataset from the list')
        path = self.workspace / 'datasets' / name
        if path.is_symlink() or not path.is_dir():
            raise HTTPException(404, 'Dataset not found')
        return name

    def _fields(self, payload, trained, rid=None):
        """The editable fields of a payload, checked. Unknown fields are refused, so a typo never passes silently."""
        allowed = {'name', 'kind', 'trigger', 'family', 'base_model', 'dataset', 'builder_job', 'checkpoint'}
        if not isinstance(payload, dict) or set(payload) - allowed:
            raise HTTPException(400, 'Unknown LoRA field: ' + ', '.join(sorted(set(payload) - allowed)) if isinstance(payload, dict) else 'Send an object')
        if not trained and set(payload) - {'name', 'kind', 'trigger'}:
            raise HTTPException(400, 'A downloaded LoRA has no dataset, runs or checkpoints to change')
        fields = {}
        if 'name' in payload:
            fields['name'] = check_name(payload['name'])
        if 'kind' in payload:
            if not isinstance(payload['kind'], str) or payload['kind'] not in KINDS:
                raise HTTPException(400, 'Kind must be person, character or style')
            fields['kind'] = payload['kind']
        if 'trigger' in payload:
            trigger = payload['trigger'].strip() if isinstance(payload['trigger'], str) else None
            if trigger is None or (trigger and not TRIGGER.fullmatch(trigger)):
                raise HTTPException(400, 'A trigger word starts with a letter and has up to 40 letters, digits or _')
            fields['trigger'] = trigger
        if 'family' in payload:
            if not isinstance(payload['family'], str) or payload['family'] not in FAMILIES:
                raise HTTPException(400, 'Unknown training model family')
            fields['family'] = payload['family']
        if 'base_model' in payload:
            if not isinstance(payload['base_model'], str) or not BASE_MODEL.fullmatch(payload['base_model']):
                raise HTTPException(400, 'Unknown base model')
            fields['base_model'] = payload['base_model']
        if 'dataset' in payload:
            fields['dataset'] = None if payload['dataset'] is None else self._dataset_dir(payload['dataset'])
        if 'builder_job' in payload:
            job = payload['builder_job']
            if job is not None and not (isinstance(job, str) and ID.fullmatch(job)):
                raise HTTPException(400, 'Unknown dataset builder job')
            if job is not None and self.builder is not None:
                try:
                    owner = self.builder(job).get('lora_id')
                except Exception:
                    owner = None  # A job that does not load cannot be checked; the record then shows its error.
                if owner not in (None, rid):
                    raise HTTPException(400, 'That dataset builder job belongs to another LoRA')
            fields['builder_job'] = job
        return fields

    def create(self, payload):
        """A new LoRA before its first run. Its runs join it through their output name, like migrated runs."""
        payload = dict(payload) if isinstance(payload, dict) else {}
        if 'checkpoint' in payload:
            raise HTTPException(400, 'A new LoRA has no checkpoint yet')
        payload.setdefault('family', 'sdxl')
        fields = self._fields(payload, trained=True)
        if 'name' not in fields:
            raise HTTPException(400, 'Name your LoRA')
        with self.lock:
            records = self._load()
            taken = {n for r in records.values() for n in r.get('output_names') or []}
            taken |= {str((run.get('spec') or {}).get('output_name') or '') for run in self.queue.list()}
            base = output_slug(fields['name'])
            slug, n = base, 2
            while slug in taken or self._path(record_id('trained', slug)).exists():
                slug, n = f'{base}_{n}', n + 1
            stamp = now()
            record = self._blank(record_id('trained', slug), fields['name'], 'trained', stamp)
            record.update(fields, output_names=[slug], builder_job=fields.get('builder_job'))
            if 'builder_job' in fields:
                record['builder_chosen_at'] = stamp
            self._save(record)
            return self._item(record)

    def update(self, rid, payload):
        with self.lock:
            record = self._record(rid)
            if record.get('deleting'):
                raise HTTPException(409, 'This LoRA is being deleted')
            fields = self._fields(payload, record.get('source') == 'trained', rid)
            if 'checkpoint' in payload:
                fields['checkpoint'] = self._choose(record, payload['checkpoint'])
                if fields['checkpoint']['file'] not in (record.get('files') or []):
                    fields['files'] = sorted(set(record.get('files') or []) | {fields['checkpoint']['file']})
            if 'dataset' in fields:
                # Apply any saved build first so recovery cannot overwrite this later choice.
                self._repair(rid)
                record = self._record(rid)
                if fields['dataset'] != record.get('dataset'):
                    fields['caption_set'] = None  # The caption set belongs to the old dataset.
            if 'builder_job' in fields:
                fields['builder_chosen_at'] = now()  # Only a job created after this time relinks in _repair.
            updated = dict(record, **fields)
            if updated != record:
                updated['updated_at'] = now()
                self._save(updated)
            return self._item(self._record(rid))

    def _choose(self, record, choice):
        """Publish one checkpoint of one of this LoRA's runs to models/loras and return it as the chosen checkpoint."""
        if not isinstance(choice, dict) or not isinstance(choice.get('run_id'), str) or not isinstance(choice.get('name'), str):
            raise HTTPException(400, 'Choose a checkpoint as {run_id, name}')
        if choice['run_id'] not in (record.get('runs') or []):
            raise HTTPException(400, 'That run does not belong to this LoRA')
        run = self.queue.get(choice['run_id'])
        if run.get('status') != 'succeeded':
            raise HTTPException(409, 'Choose a checkpoint of a finished run')
        if choice['name'] not in self._run_artifacts(run):
            raise HTTPException(404, 'Checkpoint not found')
        if self.publish is None:
            raise HTTPException(503, 'Checkpoints cannot be published here')
        # Lock order: self.lock (held by the caller), then the queue lock inside publish().
        rel = self.publish(run['id'], choice['name'])
        # Every run of this LoRA that succeeded before the pick, also one that sync() has not joined yet.
        names = set(record.get('output_names') or [])
        succeeded = sorted(r['id'] for r in self.queue.list() if r.get('status') == 'succeeded'
                           and ((r.get('spec') or {}).get('output_name') in names or r['id'] in (record.get('runs') or [])))
        return {'run_id': run['id'], 'name': choice['name'], 'file': rel, 'chosen': True, 'succeeded_runs': succeeded}

    def download(self, rid):
        self.sync()
        with self.lock:
            record = self._record(rid)
            runs = self._runs_by_id(record)
            if any(run.get('status') in ACTIVE for run in runs.values()):
                raise HTTPException(409, 'Wait for training to stop before downloading the checkpoint')
            path = self._checkpoint_path(record)
            if path is None:
                raise HTTPException(404, 'This LoRA has no checkpoint file')
            return path, record['checkpoint']['name']

    # Delete

    def _files(self, record):
        return [rel for rel in record.get('files') or [] if isinstance(rel, str)]

    def blockers(self, record):
        """What stops Delete. Reads ComfyUI over HTTP, so call it without holding a lock."""
        blockers = []
        for run in self._runs_by_id(record).values():
            if run.get('status') in ACTIVE:
                name = (run.get('spec') or {}).get('output_name', record['name'])
                blockers.append({'kind': 'active_run', 'label': f'Training run "{name}" is {run["status"]}. Stop it first.'})
        files = self._files(record)
        names = set(files)
        try:
            for job in self.generate_jobs():
                if job.get('status') not in JOB_ACTIVE:
                    continue
                used = {item.get('name') if isinstance(item, dict) else item
                        for item in (job.get('request') or {}).get('loras') or []}
                if used & names:
                    blockers.append({'kind': 'generate_job', 'label': 'An image job in Generate uses this LoRA. Wait for it to finish.'})
                    break
        except (OSError, AttributeError, TypeError):
            blockers.append({'kind': 'generate_unavailable', 'label': 'Could not check Generate jobs. Try again.'})
        comfy_checked = True
        if files:
            wanted = names | {Path(rel).name for rel in files}
            try:
                for state, values in _comfy_strings(self.comfy_queue()):
                    if wanted & values:
                        blockers.append({'kind': 'comfy_job', 'label': f'A ComfyUI job is {state} and uses this LoRA.'})
                        break
            except httpx.ConnectError:
                pass  # A stopped ComfyUI service has no jobs.
            except (httpx.HTTPError, OSError, ValueError, TypeError, KeyError, AttributeError):
                comfy_checked = False
                blockers.append({'kind': 'comfy_unavailable', 'label': "Could not check ComfyUI's queue. Try again."})
            try:
                owned = {os.path.realpath(p) for p in self.owned_paths()}
            except Exception:
                owned = set()
                blockers.append({'kind': 'models_unavailable', 'label': 'Could not read the Models list. Try again.'})
            # Models delete keeps the manifest line, so only a file that still exists blocks.
            if any(os.path.realpath(self.folder / rel) in owned and (self.folder / rel).exists() for rel in files):
                blockers.append({'kind': 'manifest', 'label': 'Remove it in Models.'})
        return blockers, comfy_checked

    def usage(self, rid):
        self.sync()
        with self.lock:
            record = self._record(rid)
            runs = self._runs_by_id(record)
            artifacts = self._artifacts(record, runs)
        blockers, checked = self.blockers(record)
        return {'removes': {'checkpoints': len(artifacts), 'size_bytes': sum(artifacts.values()), 'runs': len(runs)},
                'dataset': record.get('dataset'), 'blockers': blockers, 'comfy_checked': checked}

    def _delete_files(self, record):
        for rel in self._files(record):
            path = self.folder / rel
            try:
                if path.is_symlink() or not path.is_file():
                    continue
                under(self.folder, path)
                under(self.folder, path.parent)
            except HTTPException:
                continue
            try:
                path.unlink()
            except FileNotFoundError:
                continue  # Already removed. Any other error stops the delete, so the record and runs stay for a retry.
            parent = path.parent
            while parent != self.folder and parent.is_relative_to(self.folder):
                try:
                    parent.rmdir()
                except OSError:
                    break
                parent = parent.parent

    def _delete_runs(self, record):
        with self.queue.lock:
            for run_id in record.get('delete_runs') or record.get('runs') or []:
                try:
                    directory = self.queue.directory(run_id)
                except HTTPException:
                    continue
                if not directory.is_dir():
                    continue
                try:
                    run = self.queue.get(run_id)
                except HTTPException:
                    run = None  # An earlier try removed run.json but not the folder: the folder still goes.
                if run is not None and (run.get('spec') or {}).get('output_name') not in (record.get('output_names') or []) \
                        and run_id not in (record.get('runs') or []):
                    continue  # Never a run of another LoRA.
                output = self._output_dir(run) if run else None
                if output is not None and output.is_dir():
                    shutil.rmtree(output)
                # run.json goes last: a failed try keeps it, so sync() keeps the run in the record and a retry finds it.
                for child in directory.iterdir():
                    if child.name == 'run.json':
                        continue
                    if child.is_dir() and not child.is_symlink():
                        shutil.rmtree(child)
                    else:
                        child.unlink(missing_ok=True)
                (directory / 'run.json').unlink(missing_ok=True)
                directory.rmdir()

    def delete(self, rid):
        self.sync()
        with self.lock:
            record = self._record(rid)
        blockers, _ = self.blockers(record)  # The ComfyUI read happens before any lock.
        if blockers:
            raise HTTPException(409, blockers[0]['label'])
        with self.lock:
            record = self._record(rid)
            # A run can join this LoRA while ComfyUI is read. Runs join only in sync(), under self.lock,
            # so check again here. Lock order everywhere: self.lock first, then the queue lock.
            if not record.get('deleting') and any(run.get('status') in ACTIVE for run in self._runs_by_id(record).values()):
                raise HTTPException(409, 'A training run of this LoRA started. Stop it first.')
            # Keep every run id of the first try: sync() drops a run whose run.json a failed try already removed.
            record = dict(record, deleting=True, updated_at=now(),
                          delete_runs=list(dict.fromkeys((record.get('delete_runs') or []) + (record.get('runs') or []))))
            self._save(record)
            try:
                self._delete_files(record)
                self._delete_runs(record)
                self._path(rid).unlink(missing_ok=True)
            except (OSError, ValueError) as error:
                # Keep the record and its runs, and let the user try again. A crash keeps "deleting" instead.
                log.warning('LoRA delete %s stopped: %s', rid, error)
                try:
                    self._save(dict(record, deleting=False, updated_at=now()))
                except OSError:
                    log.warning('LoRA %s stays marked as deleting; a retry finishes it', rid, exc_info=True)
                raise HTTPException(500, 'Could not delete every file of this LoRA. It is kept; check the file permissions and try again.') from error
        return {'status': 'deleted', 'id': rid, 'dataset': record.get('dataset')}


def create_router(records):
    router = APIRouter(prefix='/api/lora-library')

    @router.get('')
    def list_loras():
        return {'loras': records.list()}

    @router.post('')
    def create_lora(payload: dict):
        return records.create(payload)

    @router.get('/{rid}')
    def get_lora(rid: str):
        return records.get(rid)

    @router.patch('/{rid}')
    def update_lora(rid: str, payload: dict):
        return records.update(rid, payload)

    @router.get('/{rid}/download')
    def download_lora(rid: str):
        path, name = records.download(rid)
        return FileResponse(path, media_type='application/octet-stream', filename=name)

    @router.get('/{rid}/usage')
    def lora_usage(rid: str):
        return records.usage(rid)

    @router.delete('/{rid}')
    def delete_lora(rid: str):
        return records.delete(rid)

    return router
