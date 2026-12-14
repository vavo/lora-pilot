"""Tell who uses each model file, and list weight files that the manifest does not know."""
from __future__ import annotations

import os
import re
from collections.abc import Callable
from pathlib import Path

import httpx

from . import models as models_service
from .comfy_access import internal_headers
from .comfy_queue import queue_jobs
from .dataset_generation import MODEL_FILES as DATASET_FILES, REFERENCE_MODELS
from .guided_training import MODEL_FILES as TRAINING_FILES
from .model_files import file_paths
from .model_install import catalog
from .model_names import label as model_label
from .model_requirements import needed_by
from .service_registry import local_url

WEIGHT_SUFFIXES = {".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".sft"}
MAX_FILES = 2000
ACTIVE_RUN = {"queued", "running", "stopping"}
FAMILY_LABELS = {
    "anima": "Anima", "lumina2": "Lumina-Image 2.0", "hunyuan_image21": "HunyuanImage 2.1",
    "flux1": "FLUX.1", "sd15": "SD 1.5", "sd35_medium": "SD 3.5 Medium", "sd35_large": "SD 3.5 Large",
}
WORKFLOW_FAMILIES = {"ltx25": "LTX-2.5", "minimax": "MiniMax"}
ADVICE = {
    "active_run": "Cancel it or wait, then delete.",
    "comfy_job": "Wait for it to finish or cancel it in ComfyUI, then delete.",
    "download": "Wait for the download to finish, then delete.",
}
RUN_FOLDER = re.compile(r"[a-f0-9]{32}")


class UsedError(Exception):
    pass


def read_comfy_queue() -> dict:
    with httpx.Client(timeout=2, trust_env=False) as client:
        response = client.get(f'{local_url("comfy")}/queue', headers=internal_headers())
        response.raise_for_status()
        return response.json()


def _comfy_strings(queue: dict) -> list[tuple[str, set[str]]]:
    # queue_jobs raises on a malformed reply, so the check counts as unavailable and Delete refuses.
    return [(state, {value for node in prompt.values() for value in node["inputs"].values() if isinstance(value, str)})
            for state, _, prompt in queue_jobs(queue)]


def _run_name(run: dict) -> str:
    return str((run.get("spec") or {}).get("output_name") or run.get("id") or "unnamed")


class Usage:
    def __init__(self, entries, models_dir: Path, runs: list[dict], comfy_queue: Callable[[], dict], pulls: list[dict], lora_names=None):
        self.by_run, self.by_output = self._lora_names(lora_names)
        self.entries, self.models_dir = entries, Path(models_dir)
        self.real_root = Path(os.path.realpath(self.models_dir))
        self.runs = {run.get("id"): run for run in runs}
        self.pulls = [job for job in pulls if job.get("state") in ("running", "queued")]
        self.comfy_checked, self.comfy_jobs = True, []
        try:
            self.comfy_jobs = _comfy_strings(comfy_queue())
        except httpx.ConnectError:
            pass  # A stopped ComfyUI service has no jobs.
        except (httpx.HTTPError, OSError, ValueError, TypeError, KeyError, AttributeError):
            self.comfy_checked = False
        self.owned = {entry.name: models_service.owned_files(entry, self.models_dir) for entry in entries}
        self.owned_paths = {os.path.normpath(p) for paths in self.owned.values() for p in paths}
        self.run_names: dict[str, list[dict]] = {}
        self.run_paths: dict[str, list[dict]] = {}
        for run in runs:
            names = {item.get("model_name") for item in run.get("models") or [] if isinstance(item, dict)}
            names.add((run.get("spec") or {}).get("base_model"))
            for name in names - {None, ""}:
                self.run_names.setdefault(name, []).append(run)
            values = [item.get("value") for item in run.get("models") or [] if isinstance(item, dict)]
            values += list((run.get("template") or {}).values())
            for value in values:
                if isinstance(value, str) and os.path.isabs(value):
                    self.run_paths.setdefault(os.path.realpath(value), []).append(run)
        self.families: dict[str, list[str]] = {}
        for family, files in TRAINING_FILES.items():
            for name, _ in files.values():
                self.families.setdefault(name, []).append(FAMILY_LABELS.get(family, family))
        installed = {entry.name for entry in entries if entry.installed}
        self.needing = needed_by()
        self.bases = {name: [base for base in bases if base in installed] for name, bases in self.needing.items()}
        self.pulling = {job.get("name") for job in self.pulls}
        self.features: dict[str, list[str]] = {}
        for name, _ in DATASET_FILES.values():
            self.features.setdefault(name, []).append("Dataset images")
        for name, _ in REFERENCE_MODELS.values():
            self.features.setdefault(name, []).append("Dataset images")
        self.features["dataset-local-captioner"] = ["Local captions"]
        self.workflows: dict[tuple, list[str]] = {}
        for flow in catalog():
            for ref in flow["files"]:
                key = (ref["directory"], ref["url"].replace("https://huggingface.co/", "").replace("/resolve/main/", ":"))
                self.workflows.setdefault(key, []).append(
                    f'{WORKFLOW_FAMILIES.get(flow["family"], flow["family"])} · {flow["title"]} workflow')
        self.by_canonical: dict[str, list] = {}
        for entry in entries:
            if entry.kind in ("hf_file", "url"):
                canonical = os.path.normpath(self.owned[entry.name][0])
                self.by_canonical.setdefault(canonical, []).append(entry)

    @staticmethod
    def _lora_names(lora_names):
        try:
            by_run, by_output, _ = lora_names() if lora_names else ({}, {}, {})
            return dict(by_run), dict(by_output)
        except Exception:
            return {}, {}  # Without LoRA names the text keeps the output name.

    def _run_label(self, run: dict) -> str:
        return self.by_run.get(run.get("id")) or self.by_output.get((run.get("spec") or {}).get("output_name")) or _run_name(run)

    def _real(self, path: Path) -> str:
        return str(self.real_root / Path(os.path.normpath(path)).relative_to(os.path.normpath(self.models_dir)))

    def _runs(self, names, paths, users, blockers, made_by=None):
        found: dict = {}
        for name in names:
            for run in self.run_names.get(name, []):
                found[run.get("id")] = run
        for path in paths:
            for run in self.run_paths.get(self._real(path), []):
                found[run.get("id")] = run
        for run_id, run in found.items():
            out, status = self._run_label(run), run.get("status")
            if status in ACTIVE_RUN:
                blockers.append({"kind": "active_run", "run_id": run_id,
                                 "label": f'Training run "{out}" is {status} and needs this file.'})
            else:
                users.append({"kind": "training_run", "run_id": run_id,
                              "label": f'LoRA "{out}" was trained on it'})
        if made_by and made_by.get("id"):
            out = self._run_label(made_by)
            if made_by.get("status") in ACTIVE_RUN:
                blockers.append({"kind": "active_run", "run_id": made_by["id"],
                                 "label": f'Training run "{out}" is {made_by["status"]} and still makes this file.'})
            else:
                users.append({"kind": "training_run", "run_id": made_by["id"], "label": f"Made by training run {out}"})

    def _comfy(self, paths, blockers):
        wanted = set()
        for path in paths:
            parts = Path(os.path.normpath(path)).relative_to(os.path.normpath(self.models_dir)).parts
            wanted.add(parts[-1])
            if len(parts) > 1:
                wanted.add("/".join(parts[1:]))
            # A DiffusersLoader names the repository folder, so match each folder above the file.
            # Skip the category folder alone (such as "diffusers"): it is too generic.
            for end in range(2, len(parts)):
                for name in ("/".join(parts[1:end]), "/".join(parts[:end])):
                    wanted.update((name, name + "/"))
        for state, values in self.comfy_jobs:
            if wanted & values:
                blockers.append({"kind": "comfy_job", "label": f"A ComfyUI job is {state} and uses this file."})
                return

    def for_entry(self, entry, ignore_own_download: bool = False) -> dict:
        users: list[dict] = []
        blockers: list[dict] = []
        group = [entry]
        if entry.kind in ("hf_file", "url"):
            group = self.by_canonical[os.path.normpath(self.owned[entry.name][0])]
        names = [item.name for item in group]
        paths = [path for item in group for path in self.owned[item.name]]
        self._runs(names, paths, users, blockers)
        self._comfy(paths, blockers)
        for job in self.pulls:
            if job.get("name") in names and not (ignore_own_download and job.get("name") == entry.name):
                blockers.append({"kind": "download", "label": f'Download "{model_label(job["name"])}" is {job["state"]} and uses the same file.'})
        for name in names:
            users += [{"kind": "family", "label": f"{label} training"} for label in self.families.get(name, [])]
            users += [{"kind": "base_model", "label": model_label(base)} for base in self.bases.get(name, [])]
            for base in self.needing.get(name, []):
                if base in self.pulling:
                    blockers.append({"kind": "download", "label": f'Download "{model_label(base)}" is running and needs this file.'})
            users += [{"kind": "feature", "label": label} for label in dict.fromkeys(self.features.get(name, []))]
        if entry.kind == "hf_file":
            for label in self.workflows.get((entry.subdir, entry.source), []):
                users.append({"kind": "workflow", "label": f"{label} requires it"})
        users += [{"kind": "shared_file", "label": f'Same file as "{other.label or other.name}"'} for other in group if other is not entry]
        return {"users": users, "blockers": blockers}

    def for_file(self, path: Path) -> dict:
        users: list[dict] = []
        blockers: list[dict] = []
        parts = Path(os.path.normpath(path)).relative_to(os.path.normpath(self.models_dir)).parts
        made_by = None
        if len(parts) == 4 and parts[0] == "loras" and parts[1] == "ControlPilot" and RUN_FOLDER.fullmatch(parts[2]):
            made_by = self.runs.get(parts[2])
        self._runs([], [path], users, blockers, made_by)
        self._comfy([path], blockers)
        return {"users": users, "blockers": blockers}

    def unknown_files(self) -> tuple[list[dict], bool]:
        found, truncated = [], False
        for base, dirs, names in os.walk(self.models_dir, followlinks=False):
            dirs[:] = sorted(d for d in dirs if not d.startswith(".") and not os.path.islink(os.path.join(base, d)))
            for name in sorted(names):
                path = Path(base) / name
                if name.startswith(".") or path.suffix.lower() not in WEIGHT_SUFFIXES or path.is_symlink():
                    continue
                if os.path.normpath(path) in self.owned_paths:
                    continue
                if len(found) >= MAX_FILES:
                    return found, True
                try:
                    stat = path.stat()
                except OSError:
                    continue
                relative = path.relative_to(self.models_dir)
                found.append({"path": relative.as_posix(), "name": name, "directory": relative.parts[0],
                              "size_bytes": stat.st_size, "modified": int(stat.st_mtime), **self.for_file(path)})
        return found, truncated


def usage_report(entries, models_dir: Path, runs: list[dict], comfy_queue: Callable[[], dict], pulls: list[dict], lora_names=None) -> dict:
    usage = Usage(entries, models_dir, runs, comfy_queue, pulls, lora_names)
    models = {}
    for entry in entries:
        item = usage.for_entry(entry)
        if item["users"] or item["blockers"]:
            models[entry.name] = item
    files, truncated = usage.unknown_files()
    report = {"comfy_checked": usage.comfy_checked, "models": models, "files": files}
    if truncated:
        report["truncated"] = True
    return report


def blocker_message(blockers: list[dict]) -> str:
    first = blockers[0]
    return f'{first["label"]} {ADVICE.get(first["kind"], "Wait, then delete.")}'
