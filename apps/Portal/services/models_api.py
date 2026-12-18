"""Models HTTP API. Paths and secret access are supplied by the Portal host."""
import os
import re
import shutil
import stat
import sys
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import model_downloads, model_install, model_requirements, model_usage, models as models_service
from .model_downloads import DownloadActiveError, ModelPullQueue


class FileDeleteRequest(BaseModel):
    path: str


class WorkflowInstallRequest(BaseModel):
    optional: List[str] = []
    plan_id: Optional[str] = None


def _normalize_model_name(name: str) -> str:
    raw = (name or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="model name is required")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", raw):
        raise HTTPException(status_code=400, detail="invalid model name")
    return raw


def _resolve_model_name(raw: str, entries: list[models_service.ModelEntry]) -> str:
    normalized = _normalize_model_name(raw)
    for entry in entries:
        if entry.name == normalized:
            return entry.name
    raise HTTPException(status_code=404, detail="Unknown model")


@contextmanager
def _model_file(root: Path, relative: Path):
    """Keep the selected parent directory open through the usage checks and unlink."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        path = root
        try:
            parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close, parent)
            for index, component in enumerate(relative.parts):
                name = next((entry for entry in os.listdir(parent) if entry == component), None)
                if name is None:
                    raise FileNotFoundError
                path = path / name
                mode = os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode
                if stat.S_ISLNK(mode):
                    raise HTTPException(400, "Invalid model file path")
                if index == len(relative.parts) - 1:
                    if not stat.S_ISREG(mode):
                        raise FileNotFoundError
                else:
                    parent = os.open(name, flags, dir_fd=parent)
                    stack.callback(os.close, parent)
        except (FileNotFoundError, NotADirectoryError):
            raise HTTPException(404, "Model file not found") from None
        yield path, parent, name


def create_router(
    manifest: Path,
    default_manifest: Path,
    models_dir: Path,
    config_dir: Path,
    token_reader: Callable[[], str],
    pull_timeout: int = 1200,
    queue: Optional[ModelPullQueue] = None,
    runs: Callable[[], list] = lambda: [],
    comfy_queue: Optional[Callable[[], dict]] = None,
    lora_names: Callable[[], tuple] = lambda: ({}, {}, {}),
) -> APIRouter:
    router = APIRouter()
    if queue is None:
        queue = ModelPullQueue(token_reader, timeout=pull_timeout)

    @router.get("/api/models", response_model=List[models_service.ModelEntry])
    def list_models():
        return models_service.parse_manifest(
            manifest,
            default_manifest,
            models_dir,
            config_dir,
        )

    def comfy_snapshot():
        """Read the ComfyUI queue once, outside the download lock; replay the answer or the error."""
        try:
            answer = (comfy_queue or model_usage.read_comfy_queue)()
        except Exception as exc:
            error = exc

            def replay():
                raise error
            return replay
        return lambda: answer

    def usage_for(entries, comfy, pulls=None):
        if pulls is None:
            pulls = queue.list_jobs()["jobs"]
        usage = model_usage.Usage(entries, models_dir, runs(), comfy, pulls, lora_names)
        if not usage.comfy_checked:
            raise HTTPException(status_code=409, detail="The ComfyUI queue could not be checked, so a running image job may use this file. "
                                                        "Try again, or stop ComfyUI in Services, then delete.")
        return usage

    @router.get("/api/models/usage")
    def model_usage_report():
        return model_usage.usage_report(list_models(), models_dir, runs(),
                                        comfy_queue or model_usage.read_comfy_queue, queue.list_jobs()["jobs"], lora_names)

    @router.post("/api/models/files/delete")
    def delete_unknown_file(payload: FileDeleteRequest):
        relative = Path(payload.path or "")
        if (not payload.path or relative.is_absolute() or ".." in relative.parts or "\\" in payload.path
                or any(part.startswith(".") for part in relative.parts)
                or relative.suffix.lower() not in model_usage.WEIGHT_SUFFIXES):
            raise HTTPException(status_code=400, detail="Invalid model file path")
        with _model_file(models_dir, relative) as (path, parent, name):
            entries = list_models()
            usage = usage_for(entries, comfy_snapshot())
            if os.path.normpath(path) in usage.owned_paths:
                raise HTTPException(status_code=409, detail="A model entry owns this file. Use the manifest entry to remove it.")
            blockers = usage.for_file(path)["blockers"]
            if blockers:
                raise HTTPException(status_code=409, detail=model_usage.blocker_message(blockers))
            try:
                os.unlink(name, dir_fd=parent)
            except FileNotFoundError:
                raise HTTPException(404, "Model file not found") from None
        return {"status": "ok", "deleted": 1}

    @router.get("/api/models/workflows")
    def model_workflows():
        return {"workflows": model_install.catalog()}

    @router.post("/api/models/workflows/{workflow_id}/plan")
    def plan_model_workflow(workflow_id: str, payload: WorkflowInstallRequest):
        try:
            return model_install.installation_plan(
                workflow_id, payload.optional, list_models(), models_dir, token_reader())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @router.post("/api/models/workflows/{workflow_id}/install")
    def install_model_workflow(workflow_id: str, payload: WorkflowInstallRequest):
        plan = plan_model_workflow(workflow_id, payload)
        if not payload.plan_id or payload.plan_id != plan["plan_id"]:
            raise HTTPException(status_code=409, detail="Installation plan changed. Review installation again.")
        if not plan["can_install"]:
            raise HTTPException(status_code=409, detail="Installation checks failed. Review installation again.")
        names = [item["model_name"] for item in plan["files"] if item["state"] != "installed"]
        jobs = queue.start_workflow(names, lambda name: any(m.name == name and m.installed for m in list_models()))
        return {"jobs": jobs, "installed_count": plan["installed_count"]}

    @router.get("/api/models/requirements")
    def model_requirements_table():
        return {"requires": model_requirements.table()}

    @router.post("/api/models/{name}/get-missing")
    def get_missing(name: str):
        """Download a base model and the files it needs. Files that are installed or downloading are not started again."""
        entries = list_models()
        model_name = _resolve_model_name(name, entries)
        by_name = {entry.name: entry for entry in entries}
        wanted = [model_name, *model_requirements.table().get(model_name, [])]
        unknown = [item for item in wanted if item not in by_name]
        if unknown:
            raise HTTPException(status_code=409, detail=f"{', '.join(unknown)} is not in the model catalog. Restore the default manifest entries first.")
        busy = {job["name"] for job in queue.list_jobs()["jobs"] if job["state"] in ("running", "queued")}
        missing = [by_name[item] for item in wanted if not by_name[item].installed]
        new = [entry for entry in missing if entry.name not in busy]
        token = token_reader()
        checked = [entry for entry in new if entry.kind == "hf_file"]
        with ThreadPoolExecutor(max_workers=4) as pool:
            checks = dict(zip([entry.name for entry in checked], pool.map(lambda e: model_install.check_source(e.source, token), checked)))
        errors = [f"{name}: {check['error']}" for name, check in checks.items() if check.get("error")]
        errors += [f"{entry.name}: {model_install.SIZE_CHANGED}" for entry in checked
                   if model_install.size_changed(entry.size_is_exact, entry.expected_size_bytes, checks[entry.name].get("size_bytes"))]
        if errors:
            raise HTTPException(status_code=409, detail=" ".join(errors))
        # The size the source reports wins; the manifest size is the fallback.
        need = sum(checks.get(entry.name, {}).get("size_bytes") or entry.expected_size_bytes or 0 for entry in new)
        free = shutil.disk_usage(models_dir if models_dir.exists() else models_dir.parent).free
        if need > free:
            raise HTTPException(status_code=409, detail=f"Not enough free disk space: the missing files need {need / 1024 ** 3:.1f} GiB "
                                                        f"and {free / 1024 ** 3:.1f} GiB is free. Delete models you do not use, then try again.")
        jobs = queue.start_workflow([entry.name for entry in missing],
                                    lambda item: any(m.name == item and m.installed for m in list_models()))
        return {"jobs": jobs}

    @router.post("/api/models/{name}/pull")
    def pull_model(name: str):
        models_service.ensure_manifest(manifest, default_manifest, models_dir, config_dir)
        entries = models_service.parse_manifest(manifest, default_manifest, models_dir, config_dir)
        model_name = _resolve_model_name(name, entries)
        cmd = ["/opt/pilot/get-models.sh", "pull", model_name]
        print(f"[models] pull start name={model_name} cmd={' '.join(cmd)}", file=sys.stderr)
        try:
            output = queue.run_command(cmd)
            tail = output[-4000:] if len(output) > 4000 else output
            print(f"[models] pull ok name={name} output_tail={tail!r}", file=sys.stderr)
            return {"status": "ok", "output": output}
        except Exception as e:
            output = str(e)
            tail = output[-4000:] if len(output) > 4000 else output
            print(f"[models] pull failed name={name} output_tail={tail!r}", file=sys.stderr)
            raise HTTPException(status_code=500, detail="Model pull failed")

    @router.post("/api/models/{name}/pull/start")
    def pull_model_start(name: str):
        """Start a model pull in the background (used by UI for progress updates)."""
        queue.cleanup()
        models_service.ensure_manifest(manifest, default_manifest, models_dir, config_dir)
        entries = models_service.parse_manifest(manifest, default_manifest, models_dir, config_dir)
        model_name = _resolve_model_name(name, entries)

        return queue.start(model_name, job_key=name)

    @router.get("/api/models/{name}/pull/status")
    def pull_model_status(name: str):
        return queue.status(name)

    @router.get("/api/models/pulls")
    def list_model_pulls():
        """List recent model pull jobs (running + recently completed/failed)."""
        return queue.list_jobs()

    @router.post("/api/models/{name}/delete")
    def delete_model(name: str):
        models_service.ensure_manifest(manifest, default_manifest, models_dir, config_dir)
        entries = models_service.parse_manifest(manifest, default_manifest, models_dir, config_dir)
        entry = next((item for item in entries if item.name == name), None)

        comfy = comfy_snapshot() if entry else None  # The HTTP call runs before the queue lock is held.

        def delete_unused() -> int:
            if entry:
                # Runs and downloads are read under the lock, so one that starts now still blocks.
                pulls = [model_downloads.job_to_dict(job) for job in queue.jobs.values()]
                usage = usage_for(entries, comfy, pulls)
                blockers = usage.for_entry(entry, ignore_own_download=True)["blockers"]
                if blockers:
                    raise model_usage.UsedError(model_usage.blocker_message(blockers))
            return models_service.delete_model(name, manifest, models_dir)

        try:
            deleted = queue.delete_when_idle(name, delete_unused)
        except model_usage.UsedError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        except DownloadActiveError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        except KeyError:
            raise HTTPException(status_code=404, detail="Unknown model")
        return {"status": "ok", "deleted": deleted}

    return router
