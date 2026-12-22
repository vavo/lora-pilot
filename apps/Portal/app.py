#!/usr/bin/env python3
import base64
import configparser
import hashlib
import hmac
import importlib.util
import json
import logging
import math
import mimetypes
import os
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import threading
import tomllib
import uuid
import zipfile
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit
from typing import Any, List, Optional

from fastapi import Body, FastAPI, HTTPException, UploadFile, File, Form, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
import httpx

try:
    from .dpipe_api import router as dpipe_router  # type: ignore
except (ImportError, ValueError):
    try:
        from dpipe_api import router as dpipe_router  # type: ignore
    except ImportError:
        from apps.Portal.dpipe_api import router as dpipe_router  # type: ignore

try:
    from .services import models as models_service  # type: ignore
    from .services.models_api import create_router as create_models_router  # type: ignore
    from .services.runpod import create_router as create_runpod_router
    from .services import shutdown as shutdown_service  # type: ignore
    from .services import tagpilot_ai as tagpilot_ai_service  # type: ignore
    from .services.comfy import create_router as create_comfy_router  # type: ignore
    from .services.comfy_access import read_policy, token_matches  # type: ignore
    from .services.training_api import create_router as create_training_router
    from .services.diagnostics import create_router as create_diagnostics_router, installed_version as _installed_service_version, build_identity as _build_identity, git_release as _git_release
    from .services.activity import create_router as create_activity_router, progress as activity_progress
    from .services.model_downloads import ModelPullQueue
    from .services.storage import create_router as create_storage_router
    from .services.storage_capacity import workspace_capacity
    from .services import gpu_guard
    from .services.dataset_quality import review_dataset
    from .services.dataset_builder import create_router as create_dataset_builder_router
    from .services.generate import Generator, create_router as create_generate_router
    from .services.loras import LoraRecords, create_router as create_loras_router
    from .services.gallery import Gallery, create_router as create_gallery_router
    from .services import gallery_access, review
    from .services import service_registry, code_server, changelog
except (ImportError, ValueError):
    try:
        from services import models as models_service  # type: ignore
        from services.models_api import create_router as create_models_router  # type: ignore
        from services.runpod import create_router as create_runpod_router
        from services import shutdown as shutdown_service  # type: ignore
        from services import tagpilot_ai as tagpilot_ai_service  # type: ignore
        from services.comfy import create_router as create_comfy_router  # type: ignore
        from services.comfy_access import read_policy, token_matches  # type: ignore
        from services.training_api import create_router as create_training_router
        from services.diagnostics import create_router as create_diagnostics_router, installed_version as _installed_service_version, build_identity as _build_identity, git_release as _git_release
        from services.activity import create_router as create_activity_router, progress as activity_progress
        from services.model_downloads import ModelPullQueue
        from services.storage import create_router as create_storage_router
        from services.storage_capacity import workspace_capacity
        from services import gpu_guard
        from services.dataset_quality import review_dataset
        from services.dataset_builder import create_router as create_dataset_builder_router
        from services.generate import Generator, create_router as create_generate_router
        from services.loras import LoraRecords, create_router as create_loras_router
        from services.gallery import Gallery, create_router as create_gallery_router
        from services import gallery_access, review
        from services import service_registry, code_server, changelog
    except ImportError:
        from apps.Portal.services import models as models_service  # type: ignore
        from apps.Portal.services.models_api import create_router as create_models_router  # type: ignore
        from apps.Portal.services.runpod import create_router as create_runpod_router
        from apps.Portal.services import shutdown as shutdown_service  # type: ignore
        from apps.Portal.services import tagpilot_ai as tagpilot_ai_service  # type: ignore
        from apps.Portal.services.comfy import create_router as create_comfy_router  # type: ignore
        from apps.Portal.services.comfy_access import read_policy, token_matches  # type: ignore
        from apps.Portal.services.training_api import create_router as create_training_router
        from apps.Portal.services.diagnostics import create_router as create_diagnostics_router, installed_version as _installed_service_version, build_identity as _build_identity, git_release as _git_release
        from apps.Portal.services.activity import create_router as create_activity_router, progress as activity_progress
        from apps.Portal.services.model_downloads import ModelPullQueue
        from apps.Portal.services.storage import create_router as create_storage_router
        from apps.Portal.services.storage_capacity import workspace_capacity
        from apps.Portal.services import gpu_guard
        from apps.Portal.services.dataset_quality import review_dataset
        from apps.Portal.services.dataset_builder import create_router as create_dataset_builder_router
        from apps.Portal.services.generate import Generator, create_router as create_generate_router
        from apps.Portal.services.loras import LoraRecords, create_router as create_loras_router
        from apps.Portal.services.gallery import Gallery, create_router as create_gallery_router
        from apps.Portal.services import gallery_access, review
        from apps.Portal.services import service_registry, code_server, changelog

WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
MODELS_DIR = Path(os.environ.get("MODELS_DIR", WORKSPACE_ROOT / "models"))
CONFIG_DIR = WORKSPACE_ROOT / "config"
MANIFEST = Path(os.environ.get("MODELS_MANIFEST", CONFIG_DIR / "models.manifest"))
DEFAULT_MANIFEST = Path(os.environ.get("DEFAULT_MODELS_MANIFEST", "/opt/pilot/config/models.manifest.default"))
SUPERVISORCTL = shutil.which("supervisorctl") or "/usr/bin/supervisorctl"
 
CORS_ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.environ.get("CORS_ALLOWED_ORIGINS", "*").split(",")
    if origin.strip()
]
if not CORS_ALLOWED_ORIGINS:
    CORS_ALLOWED_ORIGINS = ["*"]

def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    raw = raw.strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on", "y"}


def _parse_int_env(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "").strip())
    except Exception:
        return default


def _parse_float_env(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "").strip())
    except Exception:
        return default


def _parse_cookie_samesite(value: str) -> str:
    lowered = (value or "").strip().lower()
    return lowered if lowered in {"lax", "strict", "none"} else "lax"


CORS_ALLOW_CREDENTIALS = _parse_bool_env(
    "CORS_ALLOW_CREDENTIALS",
    default=not (len(CORS_ALLOWED_ORIGINS) == 1 and CORS_ALLOWED_ORIGINS[0] == "*"),
)
CONTROLPILOT_COOKIE_SECURE = _parse_bool_env("CONTROLPILOT_COOKIE_SECURE", default=False)
CONTROLPILOT_COOKIE_SAMESITE = _parse_cookie_samesite(os.environ.get("CONTROLPILOT_COOKIE_SAMESITE", "lax"))
MODEL_PULL_TIMEOUT_SECONDS = max(1, _parse_int_env("MODEL_PULL_TIMEOUT_SECONDS", 1200))
SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS = max(1, _parse_int_env("SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS", 1200))
COPILOT_SIDECAR_TIMEOUT_SECONDS = max(1, _parse_int_env("COPILOT_SIDECAR_TIMEOUT_SECONDS", 60))
DATASET_UPLOAD_MAX_BYTES = _parse_int_env("DATASET_UPLOAD_MAX_BYTES", 700 * 1024 * 1024)
DATASET_IMAGE_MAX_BYTES = _parse_int_env("DATASET_IMAGE_MAX_BYTES", 32 * 1024 * 1024)
DATASET_IMAGE_MAX_FILES = max(1, _parse_int_env("DATASET_IMAGE_MAX_FILES", 200))
DATASET_ZIP_MAX_ENTRIES = max(1, _parse_int_env("DATASET_ZIP_MAX_ENTRIES", 10000))
DATASET_ZIP_MAX_TOTAL_BYTES = max(1, _parse_int_env("DATASET_ZIP_MAX_TOTAL_BYTES", 4 * 1024 * 1024 * 1024))
DATASET_ZIP_MAX_ENTRY_BYTES = max(1, _parse_int_env("DATASET_ZIP_MAX_ENTRY_BYTES", 2 * 1024 * 1024 * 1024))
DATASET_ZIP_MAX_COMPRESSION_RATIO = _parse_float_env("DATASET_ZIP_MAX_COMPRESSION_RATIO", 100.0)
_TAGPILOT_LOAD_DEFAULT_LIMIT = max(0, _parse_int_env("TAGPILOT_LOAD_DEFAULT_LIMIT", 0))
_TAGPILOT_LOAD_MAX_LIMIT = max(1, _parse_int_env("TAGPILOT_LOAD_MAX_LIMIT", 1000))
SERVICE_LOGS = service_registry.SERVICE_LOGS
DISPLAY_NAMES = {name: spec['display'] for name, spec in service_registry.SERVICES.items()}
_SUPERVISOR_ACTIONS = {
    "start": "start",
    "stop": "stop",
    "restart": "restart",
    "reread": "reread",
}
_SUPERVISOR_SERVICE_NAMES = {name: name for name in service_registry.SERVICES}
SERVICES = list(service_registry.SERVICES)
SERVICE_UPDATE_SPECS = service_registry.VERSION_SPECS
SERVICE_UPDATES_CONFIG_PATH = Path(
    os.environ.get("SERVICE_UPDATES_CONFIG_PATH", str(WORKSPACE_ROOT / "config" / "service-updates.toml"))
)
SERVICE_UPDATES_ROLLBACK_LOG_PATH = Path(
    os.environ.get("SERVICE_UPDATES_ROLLBACK_LOG_PATH", str(WORKSPACE_ROOT / "config" / "service-updates-rollback.jsonl"))
)
SERVICE_AUTOSTART_CONFIG_PATH = Path(
    os.environ.get("SERVICE_AUTOSTART_CONFIG_PATH", str(WORKSPACE_ROOT / "config" / "service-autostart.toml"))
)
TENSORBOARD_PORT = service_registry.service_port("diffpipe")
TENSORBOARD_ROOT = Path(os.environ.get("TENSORBOARD_ROOT_LOGDIR", str(WORKSPACE_ROOT / "logs" / "tensorboard")))
DIFFPIPE_LOGDIR = Path(os.environ.get("DIFFPIPE_LOGDIR", str(WORKSPACE_ROOT / "logs" / "diffusion-pipe")))
KOHYA_TENSORBOARD_PATH = Path(os.environ.get("KOHYA_TENSORBOARD_LOGDIR", str(WORKSPACE_ROOT / "outputs")))
AI_TOOLKIT_TENSORBOARD_PATH = Path(os.environ.get("AI_TOOLKIT_TENSORBOARD_LOGDIR", str(WORKSPACE_ROOT / "outputs" / "ai-toolkit")))
TRAINPILOT_TENSORBOARD_PATH = Path(os.environ.get("TRAINPILOT_TENSORBOARD_LOGDIR", str(WORKSPACE_ROOT / "logs" / "TrainPilot")))
CONTROLPILOT_SETTINGS_PATH = Path(
    os.environ.get("CONTROLPILOT_SETTINGS_PATH", str(WORKSPACE_ROOT / "config" / "controlpilot-settings.json"))
)
CONTROLPILOT_SESSION_COOKIE = "controlpilot_session"
TRAINPILOT_BIN = Path("/opt/pilot/apps/TrainPilot/trainpilot.sh")
TRAINPILOT_BUNDLED_TOML = Path("/opt/pilot/apps/TrainPilot/newlora.toml")
TRAINPILOT_PERSISTENT_TOML = WORKSPACE_ROOT / "config" / "trainpilot" / "newlora.toml"
_tp_lock = threading.RLock()
_dataset_upload_lock = threading.Lock()
_tp_proc: Optional[subprocess.Popen] = None
_tp_logs: deque[str] = deque(maxlen=4000)
_tp_output_dir: Optional[Path] = None
_tp_run_id: Optional[str] = None
_tp_exit_code: Optional[int] = None
_tp_output_baseline: dict[str, tuple[int, int]] = {}
_tp_moved_run_id: Optional[str] = None
_tp_run_details: dict = {}

_service_update_lock = threading.Lock()
_service_update_jobs: dict[str, "ServiceUpdateJob"] = {}
_SERVICE_UPDATE_TTL_SECONDS = 30 * 60
logger = logging.getLogger(__name__)


@dataclass
class ServiceUpdateJob:
    name: str
    operation: str = "update"
    state: str = "running"  # running | done | error
    target_version: Optional[str] = None
    pid: Optional[int] = None
    last_line: str = ""
    error: Optional[str] = None
    installed_before: Optional[str] = None
    installed_after: Optional[str] = None
    rollback_before: Optional[str] = None
    rollback_after: Optional[str] = None
    started_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    output_tail: deque[str] = field(default_factory=lambda: deque(maxlen=300))


def _cleanup_service_update_jobs(now: Optional[float] = None) -> None:
    ts = now if now is not None else time.time()
    with _service_update_lock:
        to_delete: list[str] = []
        for name, job in _service_update_jobs.items():
            if job.state in ("done", "error") and (ts - job.updated_at) > _SERVICE_UPDATE_TTL_SECONDS:
                to_delete.append(name)
        for name in to_delete:
            _service_update_jobs.pop(name, None)


def _service_update_job_to_dict(job: ServiceUpdateJob) -> dict:
    return {
        "name": job.name,
        "operation": job.operation,
        "state": job.state,
        "target_version": job.target_version,
        "pid": job.pid,
        "last_line": job.last_line,
        "error": job.error,
        "installed_before": job.installed_before,
        "installed_after": job.installed_after,
        "rollback_before": job.rollback_before,
        "rollback_after": job.rollback_after,
        "started_at": job.started_at,
        "updated_at": job.updated_at,
        "output_tail": list(job.output_tail),
    }


def _update_service_update_job(job: ServiceUpdateJob, line: str) -> None:
    line = (line or "").strip()
    if not line:
        return
    job.last_line = line
    job.updated_at = time.time()
    job.output_tail.append(line)


class ServiceEntry(BaseModel):
    name: str  # supervisor program name
    display: str
    state: str
    state_raw: str
    running: bool
    installed: bool = True
    autostart: Optional[bool] = None
    definition: dict = Field(default_factory=dict)


class ServiceAutostartRequest(BaseModel):
    enabled: bool


class ServiceVersionEntry(BaseModel):
    name: str
    display: str
    source: str
    update_supported: bool
    installed: Optional[str] = None
    latest: Optional[str] = None
    update_available: bool = False
    detail: Optional[str] = None
    commit: Optional[str] = None


class ServiceUpdateStartRequest(BaseModel):
    target_version: Optional[str] = None


class ControlPilotPasswordRequest(BaseModel):
    enabled: bool
    password: str = ""


class ComfyProtectionRequest(BaseModel):
    enabled: bool


class ControlPilotLoginRequest(BaseModel):
    password: str


class ControlPilotUiSettingsRequest(BaseModel):
    theme: str
    sidebar_compact: bool
    notifications_bubble: Optional[bool] = None
    copilot_bubble: Optional[bool] = None
    # A model id (string) or null. Any other type is a 400.
    starting_base_model: Any = None
    # A positive number of dollars or null (off). Any other type is a 400.
    spending_reminder_usd: Any = None


class ControlPilotShutdownDefaultsRequest(BaseModel):
    shutdown_mode: str = ""
    hours: int = 0
    mins: int = 1
    secs: int = 0


class ControlPilotCopilotDefaultsRequest(BaseModel):
    allow_all_urls: bool


class ControlPilotJupyterSettingsRequest(BaseModel):
    token: Optional[str] = None
    allow_origin_pat: str = ""


class TagPilotProviderKeyRequest(BaseModel):
    api_key: str = ""


SECRET_MASK = "**********"  # the UI shows this for a saved secret; it is never a value to store


class HfTokenRequest(BaseModel):
    token: Optional[str] = None


class DiskUsage(BaseModel):
    mount: str
    total: Optional[int]
    used: Optional[int]
    free: Optional[int]
    pct: Optional[int]
    alert: bool
    capacity_source: str = "filesystem"
    estimated: bool = False
    note: str = ""


class GPUInfo(BaseModel):
    index: int
    name: str
    util: Optional[int] = None
    mem_used: Optional[int] = None
    mem_total: Optional[int] = None


class Telemetry(BaseModel):
    host: str
    uptime_seconds: float
    load_avg: List[float]
    cpu_count: int
    mem_total: int
    mem_used: int
    mem_free: int
    disks: List[DiskUsage]
    gpus: List[GPUInfo]
    workspace_data_used_bytes: Optional[int] = None


THEME_CHOICES = {"light", "dark", "system"}


def _normalize_theme(value) -> str:
    theme = str(value or "").strip()
    return theme if theme in THEME_CHOICES else "system"


def _default_controlpilot_settings() -> dict:
    return {
        "password_enabled": False,
        "password_hash": "",
        "session_secret": secrets.token_hex(32),
        "theme": "system",
        "sidebar_compact": False,
        "starting_base_model": None,
        "notifications_bubble": True,
        "copilot_bubble": True,
        "shutdown_mode": "",
        "shutdown_default_hours": 0,
        "shutdown_default_mins": 1,
        "shutdown_default_secs": 0,
        "copilot_allow_all_urls": False,
        "spending_reminder_usd": None,
    }


def _valid_spending_reminder(value) -> bool:
    # The range check comes first: math.isfinite cannot convert a huge int and raises OverflowError.
    return type(value) in (int, float) and 0 < value <= 1_000_000 and math.isfinite(value)


def _read_controlpilot_settings() -> dict:
    settings = _default_controlpilot_settings()
    if CONTROLPILOT_SETTINGS_PATH.exists():
        try:
            data = json.loads(CONTROLPILOT_SETTINGS_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                if isinstance(data.get("password_enabled"), bool):
                    settings["password_enabled"] = data["password_enabled"]
                if isinstance(data.get("password_hash"), str):
                    settings["password_hash"] = data["password_hash"].strip()
                if isinstance(data.get("session_secret"), str) and data["session_secret"].strip():
                    settings["session_secret"] = data["session_secret"].strip()
                if str(data.get("theme", "")).strip() in THEME_CHOICES:
                    settings["theme"] = str(data.get("theme")).strip()
                if isinstance(data.get("sidebar_compact"), bool):
                    settings["sidebar_compact"] = data["sidebar_compact"]
                if isinstance(data.get("starting_base_model"), str) and data["starting_base_model"].strip():
                    settings["starting_base_model"] = data["starting_base_model"].strip()
                for key in ("notifications_bubble", "copilot_bubble"):
                    if isinstance(data.get(key), bool):
                        settings[key] = data[key]
                if str(data.get("shutdown_mode", "")).strip() in {"", "stop", "remove"}:
                    settings["shutdown_mode"] = str(data.get("shutdown_mode")).strip()
                for key in ("shutdown_default_hours", "shutdown_default_mins", "shutdown_default_secs"):
                    try:
                        settings[key] = max(0, int(data.get(key, settings[key])))
                    except Exception:
                        pass
                if isinstance(data.get("copilot_allow_all_urls"), bool):
                    settings["copilot_allow_all_urls"] = data["copilot_allow_all_urls"]
                if _valid_spending_reminder(data.get("spending_reminder_usd")):
                    settings["spending_reminder_usd"] = data["spending_reminder_usd"]
        except Exception:
            pass
    return settings


def _write_private_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_file = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    payload = text.encode("utf-8")
    fd = -1
    try:
        fd = os.open(tmp_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        remaining = memoryview(payload)
        while remaining:
            # codeql[py/clear-text-storage-sensitive-data]
            written = os.write(fd, remaining)
            if written <= 0:
                raise OSError(f"failed to write {path.name}")
            remaining = remaining[written:]
        os.close(fd)
        fd = -1
        os.replace(tmp_file, path)
        os.chmod(path, 0o600)
    except Exception:
        if fd != -1:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp_file.unlink()
        except OSError:
            pass
        raise


def _write_controlpilot_settings(settings: dict) -> None:
    payload = _default_controlpilot_settings()
    payload["password_enabled"] = bool(settings.get("password_enabled", False))
    payload["password_hash"] = str(settings.get("password_hash", "") or "").strip()
    payload["session_secret"] = str(settings.get("session_secret", "") or "").strip() or secrets.token_hex(32)
    payload["theme"] = _normalize_theme(settings.get("theme"))
    payload["sidebar_compact"] = bool(settings.get("sidebar_compact", False))
    start = settings.get("starting_base_model")
    payload["starting_base_model"] = start.strip() if isinstance(start, str) and start.strip() else None
    for key in ("notifications_bubble", "copilot_bubble"):
        payload[key] = bool(settings.get(key, True))
    payload["shutdown_mode"] = str(settings.get("shutdown_mode", "") or "").strip() if str(settings.get("shutdown_mode", "") or "").strip() in {"", "stop", "remove"} else ""
    payload["shutdown_default_hours"] = max(0, int(settings.get("shutdown_default_hours", 0) or 0))
    payload["shutdown_default_mins"] = max(0, int(settings.get("shutdown_default_mins", 1) or 0))
    payload["shutdown_default_secs"] = max(0, int(settings.get("shutdown_default_secs", 0) or 0))
    payload["copilot_allow_all_urls"] = bool(settings.get("copilot_allow_all_urls", False))
    reminder = settings.get("spending_reminder_usd")
    payload["spending_reminder_usd"] = reminder if _valid_spending_reminder(reminder) else None
    _write_private_text(CONTROLPILOT_SETTINGS_PATH, json.dumps(payload, indent=2) + "\n")


def _merge_controlpilot_settings(updates: dict) -> dict:
    settings = _read_controlpilot_settings()
    settings.update(updates)
    _write_controlpilot_settings(settings)
    return settings


def _hash_controlpilot_password(password: str, *, salt_b64: Optional[str] = None) -> str:
    raw_password = (password or "").encode("utf-8")
    salt = base64.b64decode(salt_b64) if salt_b64 else os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", raw_password, salt, 200_000)
    return "pbkdf2_sha256$200000$%s$%s" % (
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(digest).decode("ascii"),
    )


def _verify_controlpilot_password(password: str, stored_hash: str) -> bool:
    try:
        algo, rounds, salt_b64, expected_b64 = (stored_hash or "").split("$", 3)
        if algo != "pbkdf2_sha256" or int(rounds) != 200_000:
            return False
        candidate = _hash_controlpilot_password(password, salt_b64=salt_b64)
        return hmac.compare_digest(candidate, stored_hash)
    except Exception:
        return False


def _controlpilot_session_value(settings: Optional[dict] = None) -> str:
    cfg = settings or _read_controlpilot_settings()
    session_secret = str(cfg.get("session_secret", "") or "")
    password_hash = str(cfg.get("password_hash", "") or "")
    msg = f"controlpilot:{password_hash}".encode("utf-8")
    return hmac.new(session_secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def _controlpilot_auth_enabled(settings: Optional[dict] = None) -> bool:
    cfg = settings or _read_controlpilot_settings()
    return bool(cfg.get("password_enabled")) and bool(str(cfg.get("password_hash", "") or "").strip())


def _controlpilot_request_authenticated(request: Request) -> bool:
    return _controlpilot_cookie_authenticated(request.cookies)


def _controlpilot_cookie_authenticated(cookies) -> bool:
    settings = _read_controlpilot_settings()
    if not _controlpilot_auth_enabled(settings):
        return True
    cookie = (cookies.get(CONTROLPILOT_SESSION_COOKIE) or "").strip()
    if not cookie:
        return False
    return hmac.compare_digest(cookie, _controlpilot_session_value(settings))


_comfy_access_lock = threading.Lock()


def _comfy_policy() -> dict:
    try:
        return read_policy(CONFIG_DIR / "comfy-access.json")
    except (OSError, ValueError):
        raise HTTPException(status_code=503, detail="Comfy access policy is unreadable; protection remains closed")


def _same_origin(request) -> bool:
    try:
        origin = urlsplit(request.headers.get("origin", ""))
    except ValueError:
        return False
    # Match the public Host even when HTTPS terminates at the RunPod proxy.
    return origin.scheme in {"http", "https"} and origin.netloc == request.headers.get("host", "")


def _comfy_gateway_authenticated(request) -> bool:
    try:
        policy = _comfy_policy()
    except HTTPException:
        return False
    if not policy["enabled"]:
        # Protection off: open to any caller, but a browser page on another site must not write.
        # The proxy strips Origin, so ComfyUI cannot check it. A request with no Origin (curl) passes.
        if "origin" in request.headers and (request.scope["type"] == "websocket" or request.method not in {"GET", "HEAD", "OPTIONS"}):
            return _same_origin(request)
        return True
    if token_matches(request.headers.get("authorization", ""), policy):
        return True
    if not _controlpilot_auth_enabled() or not _controlpilot_cookie_authenticated(request.cookies):
        return False
    if request.scope["type"] == "websocket" or request.method not in {"GET", "HEAD", "OPTIONS"}:
        return _same_origin(request)
    return request.headers.get("sec-fetch-site") != "cross-site"


def _comfy_access_status() -> dict:
    policy = _comfy_policy()
    return {"enabled": policy["enabled"], "token_set": bool(policy["token_hash"]), "gateway_path": "/comfy/"}


def _require_comfy_settings_access(request: Request) -> None:
    if not _controlpilot_auth_enabled():
        raise HTTPException(status_code=422, detail="Set a ControlPilot password first")
    if not _controlpilot_request_authenticated(request) or not _same_origin(request):
        raise HTTPException(status_code=403, detail="Use the signed-in ControlPilot Settings page")


def _save_comfy_policy(policy: dict) -> None:
    _write_private_text(CONFIG_DIR / "comfy-access.json", json.dumps(policy) + "\n")


def _read_secrets_env_lines() -> list[str]:
    secrets_file = CONFIG_DIR / "secrets.env"
    if not secrets_file.exists():
        return []
    try:
        return secrets_file.read_text(encoding="utf-8").splitlines()
    except Exception:
        return []


def _write_secrets_env_vars(updates: dict[str, Optional[str]]) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    secrets_file = CONFIG_DIR / "secrets.env"
    tmp_file = secrets_file.with_name(f".{secrets_file.name}.{os.getpid()}.tmp")
    existing = _read_secrets_env_lines()
    prefixes: list[str] = []
    for key in updates.keys():
        prefixes.append(f"export {key}=")
        prefixes.append(f"{key}=")
    remove_prefixes = tuple(prefixes)
    lines = [ln for ln in existing if not ln.startswith(remove_prefixes)]
    for key, value in updates.items():
        resolved = None if value is None else str(value)
        if resolved:
            os.environ[key] = resolved
            lines.append(f"export {key}={shlex.quote(resolved)}")
        else:
            os.environ.pop(key, None)
    if lines:
        payload = ("\n".join(lines) + "\n").encode("utf-8")
        fd = -1
        try:
            fd = os.open(tmp_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            remaining = memoryview(payload)
            while remaining:
                # codeql[py/clear-text-storage-sensitive-data]
                written = os.write(fd, remaining)
                if written <= 0:
                    raise OSError("failed to write secrets.env")
                remaining = remaining[written:]
            os.close(fd)
            fd = -1
            os.replace(tmp_file, secrets_file)
            os.chmod(secrets_file, 0o600)
        except Exception:
            if fd != -1:
                try:
                    os.close(fd)
                except OSError:
                    pass
            try:
                tmp_file.unlink()
            except OSError:
                pass
            raise
    elif secrets_file.exists():
        secrets_file.unlink()


def _read_secret_env_var(key: str) -> str:
    value = os.environ.get(key, "").strip()
    if value:
        return value
    for line in _read_secrets_env_lines():
        prefixes = (f"export {key}=", f"{key}=")
        if line.startswith(prefixes):
            return _normalize_env_value(line.split("=", 1)[-1])
    return ""


class DatasetEntry(BaseModel):
    name: str        # raw directory name
    display: str     # friendly name
    images: int      # number of image files found
    size_bytes: int
    has_tags: bool
    path: str
    captioned_images: int = 0
    preview_files: list[str] = []


class TrainPilotModelCheckRequest(BaseModel):
    toml_path: str = ""


def _controlpilot_cookie_kwargs() -> dict[str, object]:
    same_site = CONTROLPILOT_COOKIE_SAMESITE
    secure = bool(CONTROLPILOT_COOKIE_SECURE)
    if same_site == "none" and not secure:
        # Browsers reject SameSite=None without Secure.
        secure = True
    return {
        "httponly": True,
        "secure": secure,
        "samesite": same_site,
        "path": "/",
    }


def _toml_find_first_str(data, key: str) -> Optional[str]:
    if isinstance(data, dict):
        v = data.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
        for vv in data.values():
            found = _toml_find_first_str(vv, key)
            if found:
                return found
    elif isinstance(data, list):
        for vv in data:
            found = _toml_find_first_str(vv, key)
            if found:
                return found
    return None


def _is_local_path_value(value: str) -> bool:
    if not value:
        return False
    # Kohya configs can accept HF repo ids, which are not local filesystem paths.
    return value.startswith("/")


_dataset_list_lock = threading.Lock()
_dataset_list_cache: dict[str, object] = {"expires_at": 0.0, "entries": []}
_DATASET_LIST_TTL_SECONDS = 8.0
_DATASET_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}
_DATASET_TAG_EXTS = {".txt", ".caption"}
_DATASET_ROOT = WORKSPACE_ROOT / "datasets"
_DATASET_ZIP_ROOT = WORKSPACE_ROOT / "datasets" / "ZIPs"
_OUTPUT_ROOT = WORKSPACE_ROOT / "outputs"


def _dataset_caption_stem(filename: str) -> Optional[str]:
    """The image stem a caption file belongs to (a.txt, a.TXT, a.Caption), or None. The one rule for every caption read."""
    stem, ext = os.path.splitext(filename)
    return stem if ext.lower() in _DATASET_TAG_EXTS else None


def _scan_dataset_dir(dataset_dir: Path) -> DatasetEntry:
    images = 0
    size_bytes = 0
    has_tags = False
    image_stems = []
    caption_stems = set()
    preview_files = []
    stack = [dataset_dir]

    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        suffix = Path(entry.name).suffix.lower()
                        stat_result = entry.stat(follow_symlinks=False)
                        size_bytes += stat_result.st_size
                        if suffix in _DATASET_IMAGE_EXTS:
                            images += 1
                            relative = Path(entry.path).relative_to(dataset_dir)
                            image_stems.append(relative.with_suffix("").as_posix())
                            if len(preview_files) < 3:
                                preview_files.append(relative.as_posix())
                        elif _dataset_caption_stem(entry.name) is not None and stat_result.st_size > 0:
                            has_tags = True
                            relative = Path(entry.path).relative_to(dataset_dir)
                            caption_stems.add(relative.with_suffix("").as_posix())
                    except Exception:
                        continue
        except Exception:
            continue

    raw = dataset_dir.name
    trimmed = raw[2:] if raw.startswith("1_") else raw
    display = trimmed.replace("_", " ").strip().title() or raw
    return DatasetEntry(
        name=raw,
        display=display,
        images=images,
        size_bytes=size_bytes,
        has_tags=has_tags,
        path=str(dataset_dir),
        captioned_images=sum(stem in caption_stems for stem in image_stems),
        preview_files=preview_files,
    )


def _list_dataset_entries() -> List[DatasetEntry]:
    base = WORKSPACE_ROOT / "datasets"
    if not base.exists():
        return []

    now = time.monotonic()
    with _dataset_list_lock:
        expires_at = float(_dataset_list_cache.get("expires_at", 0.0) or 0.0)
        cached_entries = _dataset_list_cache.get("entries", [])
        if expires_at > now and isinstance(cached_entries, list):
            return list(cached_entries)

    dataset_dirs: list[Path] = []
    try:
        with os.scandir(base) as it:
            for entry in it:
                try:
                    if entry.is_dir(follow_symlinks=False) and entry.name.startswith("1_"):
                        dataset_dirs.append(Path(entry.path))
                except Exception:
                    continue
    except Exception:
        return []

    entries = [_scan_dataset_dir(d) for d in sorted(dataset_dirs)]

    with _dataset_list_lock:
        _dataset_list_cache["expires_at"] = time.monotonic() + _DATASET_LIST_TTL_SECONDS
        _dataset_list_cache["entries"] = list(entries)
    return entries


def _invalidate_dataset_list_cache() -> None:
    with _dataset_list_lock:
        _dataset_list_cache["expires_at"] = 0.0
        _dataset_list_cache["entries"] = []


class NoCacheStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        # Disable caching to avoid stale assets (esp. TagPilot embed)
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        # Cloudflare hints
        response.headers["Cloudflare-Cache-Status"] = "BYPASS"
        response.headers["CF-Cache-Status"] = "BYPASS"
        response.headers["CDN-Cache-Control"] = "no-store"
        return response


def _normalize_env_value(raw: str) -> str:
    value = (raw or "").strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        value = value[1:-1]
    return value.strip()


app = FastAPI(title="LoRA Pilot Portal", docs_url=None, redoc_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOWED_ORIGINS,
    allow_credentials=CORS_ALLOW_CREDENTIALS,
    allow_methods=["*"],
    allow_headers=["*"],
)
_model_downloads = ModelPullQueue(lambda: _read_secret_env_var("HF_TOKEN"), timeout=MODEL_PULL_TIMEOUT_SECONDS)
app.include_router(create_models_router(
    MANIFEST, DEFAULT_MANIFEST, MODELS_DIR, CONFIG_DIR,
    token_reader=lambda: _read_secret_env_var("HF_TOKEN"),
    pull_timeout=MODEL_PULL_TIMEOUT_SECONDS, queue=_model_downloads,
    runs=lambda: _training_queue.list(),
    lora_names=lambda: _lora_records.names(),
))
app.include_router(dpipe_router)
app.include_router(create_runpod_router(WORKSPACE_ROOT))
app.include_router(create_comfy_router(WORKSPACE_ROOT, auth_checker=_controlpilot_cookie_authenticated,
                                       gateway_checker=_comfy_gateway_authenticated, policy_reader=_comfy_policy))

# Copilot sidecar config
COPILOT_SIDECAR_URL = os.environ.get("COPILOT_SIDECAR_URL", "")

# No-cache headers for API responses (helps avoid stale data)
_CACHED_GALLERY_MEDIA = re.compile(r"/api/gallery/files/\d+/(thumb|file)")


def _keeps_cache_header(request, response):
    """A versioned Gallery image may stay in the browser cache, but only when no password guards it.
    With a password, a cached copy would still show after a logout or a password change."""
    return (bool(_CACHED_GALLERY_MEDIA.fullmatch(request.url.path)) and bool(request.query_params.get("v"))
            and response.status_code in (200, 206) and "max-age" in response.headers.get("Cache-Control", "")
            and not _controlpilot_auth_enabled() and gallery_access.read_password(WORKSPACE_ROOT) == "")


@app.middleware("http")
async def add_no_cache_headers(request: Request, call_next):
    response = await call_next(request)
    # A Gallery thumbnail or file URL carries ?v=<mtime>-<size>, so its route may set a long cache. Keep that header.
    if request.url.path.startswith("/api/") and not _keeps_cache_header(request, response):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        response.headers["Cloudflare-Cache-Status"] = "BYPASS"
        response.headers["CF-Cache-Status"] = "BYPASS"
        response.headers["CDN-Cache-Control"] = "no-store"
    return response


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/mediapilot")
@app.get("/mediapilot/{rest:path}")
def mediapilot_moved(rest: str = ""):
    # Old MediaPilot bookmarks open the Gallery page. The redirect leaks nothing, so it is public.
    return RedirectResponse(url="/#gallery", status_code=308)


@app.middleware("http")
async def controlpilot_auth_middleware(request: Request, call_next):
    path = request.url.path
    if path == "/healthz":
        return await call_next(request)

    protected_path = path.startswith(("/api/", "/dpipe/", "/proxy/comfy/"))
    if protected_path:
        public_api_paths = {
            "/api/settings/auth/status",
            "/api/settings/auth/login",
        }
        if path in public_api_paths:
            return await call_next(request)
        if not _controlpilot_request_authenticated(request):
            return JSONResponse(status_code=401, content={"detail": "ControlPilot password required"})
        # A MediaPilot password guarded the gallery before; it still does. 403, so the ControlPilot login stays closed.
        if gallery_access.guarded(path) and not gallery_access.authenticated(request.cookies, WORKSPACE_ROOT):
            return JSONResponse(status_code=403, content=gallery_access.LOCKED)
        # A Generate image saved to the Gallery is a Gallery file: the same password applies.
        job_image = re.fullmatch(r"/api/generate/jobs/([^/]+)/image", path)
        if job_image and not gallery_access.authenticated(request.cookies, WORKSPACE_ROOT):
            try:
                in_gallery = bool(_generator.get(job_image[1]).get("gallery"))
            except HTTPException:
                in_gallery = False
            if in_gallery:
                return JSONResponse(status_code=403, content=gallery_access.LOCKED)
    return await call_next(request)

README_PRIMARY = Path("/opt/pilot/README.md")
README_FALLBACK = Path("/workspace/README.md")
CHANGELOG_PRIMARY = Path("/opt/pilot/CHANGELOG")
CHANGELOG_FALLBACK = Path("/workspace/CHANGELOG")
CHANGELOG_FRAGMENTS_PRIMARY = Path("/opt/pilot/changelog.d")
DOCS_ROOT_PRIMARY = Path("/opt/pilot/docs")
DOCS_ROOT_FALLBACK = Path("/workspace/docs")
DOCS_ROOT_DEV = Path(__file__).resolve().parents[2] / "docs"
DOCS_ROOT_WORKSPACE_REPO = WORKSPACE_ROOT / "lora-pilot" / "docs"
DOCS_ROOT_CWD = Path.cwd() / "docs"
DOCS_ROOT_ENV = os.environ.get("DOCS_ROOT", "").strip()
DOCS_SITEMAP_PRIMARY = DOCS_ROOT_PRIMARY / "README.md"
DOCS_SITEMAP_FALLBACK = DOCS_ROOT_FALLBACK / "README.md"
DOCS_SITEMAP_DEV = DOCS_ROOT_DEV / "README.md"


def _docs_root_candidates() -> list[Path]:
    roots: list[Path] = []
    raw_candidates = [
        DOCS_ROOT_PRIMARY,
        DOCS_ROOT_FALLBACK,
        DOCS_ROOT_DEV,
        DOCS_ROOT_WORKSPACE_REPO,
        DOCS_ROOT_CWD,
    ]
    if DOCS_ROOT_ENV:
        raw_candidates.insert(0, Path(DOCS_ROOT_ENV))

    for candidate in raw_candidates:
        try:
            resolved = candidate.resolve()
        except Exception:
            continue
        if resolved.exists() and resolved.is_dir():
            if resolved not in roots:
                roots.append(resolved)
    return roots


def _build_docs_sitemap_fallback() -> str:
    root = next(iter(_docs_root_candidates()), None)
    if root is None:
        return (
            "# Documentation\n\n"
            "Docs sitemap was not found in this runtime image.\n\n"
            "- `docs/README.md`: Not found in runtime filesystem\n"
            "- Set `DOCS_ROOT` to a valid docs directory if you mount docs externally.\n"
            "- For bundled docs, use an image build that includes `docs/`.\n"
        )

    files = sorted(p for p in root.rglob("*.md") if p.is_file())
    lines = [
        "# Documentation",
        "",
        f"_Auto-generated sitemap from `{root}` because `docs/README.md` was not found._",
        "",
    ]
    for p in files:
        rel = p.relative_to(root).as_posix()
        title = p.stem.replace("-", " ").replace("_", " ").strip().title() or rel
        lines.append(f"- [{title}]({rel})")
    if len(lines) == 4:
        lines.append("- No markdown files found under resolved docs root.")
    return "\n".join(lines) + "\n"


def _validate_docs_relative_path(raw_path: str) -> Optional[PurePosixPath]:
    value = (raw_path or "").strip().replace("\\", "/")
    if not value:
        return None
    path = PurePosixPath(value)
    if path.is_absolute():
        return None
    if ".." in path.parts:
        return None
    if any(":" in part for part in path.parts):
        return None
    if path.suffix.lower() != ".md":
        return None
    return path

@app.get("/api/datasets")
def list_datasets():
    users = _lora_records.users_by_dataset()
    result = []
    for entry in _list_dataset_entries():
        try:
            modified = int(Path(entry.path).stat().st_mtime)
        except OSError:
            modified = 0
        result.append({**entry.model_dump(), "used_by": users.get(entry.name, []), "modified": modified})
    return result


@app.get("/api/datasets/{name}/quality")
def dataset_quality(name: str):
    return review_dataset(_resolve_existing_dataset_dir(name))


async def _copilot_sidecar_request(method: str, path: str, json_body: Optional[dict] = None):
    try:
        base = COPILOT_SIDECAR_URL or service_registry.local_url("copilot")
    except ValueError:
        raise HTTPException(status_code=503, detail="Invalid Copilot sidecar port")
    url = base.rstrip("/") + path
    try:
        timeout = httpx.Timeout(float(COPILOT_SIDECAR_TIMEOUT_SECONDS))
        if path == "/chat":
            execution_timeout = (json_body or {}).get("timeout_seconds")
            if execution_timeout is None:
                execution_timeout = max(1, _parse_int_env("COPILOT_TIMEOUT_SECONDS", 1800))
            if isinstance(execution_timeout, bool) or not isinstance(execution_timeout, int) or execution_timeout <= 0:
                raise HTTPException(status_code=422, detail="timeout_seconds must be a positive integer")
            timeout.read = max(timeout.read, execution_timeout + 15.0)
        async with httpx.AsyncClient(timeout=timeout) as client:
            res = await client.request(method, url, json=json_body)
        ct = res.headers.get("content-type", "")
        if "application/json" in ct:
            try:
                payload = res.json()
            except Exception:
                return JSONResponse(status_code=502, content={"detail": "Invalid JSON response from copilot sidecar"})
            return JSONResponse(status_code=res.status_code, content=payload)
        if res.status_code >= 400:
            body = (res.text or "").strip()
            if not body:
                body = f"copilot sidecar returned {res.status_code}"
            return JSONResponse(status_code=res.status_code, content={"detail": body})
        return JSONResponse(
            status_code=res.status_code,
            content={"detail": res.text if res.text else None},
        )
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="copilot sidecar timed out")
    except httpx.RequestError:
        raise HTTPException(status_code=503, detail="copilot sidecar request failed")


@app.get("/api/copilot/status")
async def copilot_status():
    try:
        return await _copilot_sidecar_request("GET", "/status")
    except HTTPException as exc:
        if exc.status_code in (503, 504):
            return JSONResponse(
                status_code=200,
                content={
                    "sidecar_reachable": False,
                    "copilot_in_path": False,
                    "detail": str(exc.detail),
                },
            )
        raise


@app.post("/api/copilot/chat")
async def copilot_chat(payload: dict):
    return await _copilot_sidecar_request("POST", "/chat", json_body=payload)


def _clean_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", name).strip("_-")
    return cleaned or "dataset"


def _resolve_under_root(root: Path, candidate: Path) -> Path:
    root_resolved = os.path.realpath(str(root))
    resolved = os.path.realpath(str(candidate))
    root_with_sep = os.path.join(root_resolved, "")
    if resolved != root_resolved and not resolved.startswith(root_with_sep):
        raise HTTPException(status_code=400, detail="Invalid path")
    return Path(resolved)


def _dataset_name_leaf(name: str) -> str:
    leaf = PurePosixPath((name or "").replace("\\", "/")).name.strip()
    if not leaf or leaf in {".", ".."}:
        raise HTTPException(status_code=400, detail="Invalid dataset name")
    return leaf


def _canonical_dataset_name(name: str) -> str:
    leaf = _dataset_name_leaf(name)
    normalized = leaf[2:] if leaf.startswith("1_") else leaf
    return f"1_{_clean_name(normalized)}"


def _dataset_dir(name: str) -> Path:
    base = _DATASET_ROOT
    base.mkdir(parents=True, exist_ok=True)
    safe_name = _canonical_dataset_name(name)
    return _resolve_under_root(base, base / safe_name)


def _dataset_zip_stems(name: str) -> list[str]:
    leaf = _dataset_name_leaf(name)
    unprefixed = leaf[2:] if leaf.startswith("1_") else leaf
    stems = [_clean_name(unprefixed), _clean_name(leaf)]
    return list(dict.fromkeys(stem for stem in stems if stem))


def _zipinfo_is_symlink(info: zipfile.ZipInfo) -> bool:
    mode = info.external_attr >> 16
    return stat.S_ISLNK(mode)


def _safe_zip_member_path(name: str) -> PurePosixPath:
    safe_name = name.replace("\\", "/")
    path = PurePosixPath(safe_name)
    if path.is_absolute():
        raise ValueError(f"unsafe absolute path in zip: {name}")
    if ".." in path.parts:
        raise ValueError(f"unsafe parent path in zip: {name}")
    if path.parts and ":" in path.parts[0]:
        raise ValueError(f"unsafe drive path in zip: {name}")
    return path


def _stream_upload_to_path(upload: UploadFile, destination: Path, *, max_bytes: int) -> int:
    total = 0
    with destination.open("wb") as out:
        while True:
            chunk = upload.file.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise HTTPException(status_code=413, detail=f"upload exceeds limit ({max_bytes} bytes)")
            out.write(chunk)
    return total


def _safe_extract_zip(
    zip_path: Path,
    dest_dir: Path,
    *,
    max_entries: int = DATASET_ZIP_MAX_ENTRIES,
    max_total_bytes: int = DATASET_ZIP_MAX_TOTAL_BYTES,
    max_entry_bytes: int = DATASET_ZIP_MAX_ENTRY_BYTES,
    max_ratio: float = DATASET_ZIP_MAX_COMPRESSION_RATIO,
) -> None:
    dest_dir = _safe_dataset_path(dest_dir)
    total_uncompressed = 0
    entries_seen = 0
    with zipfile.ZipFile(zip_path) as zf:
        if not zf.infolist():
            raise ValueError("zip archive is empty")
        for info in zf.infolist():
            entries_seen += 1
            if entries_seen > max_entries:
                raise ValueError(f"zip has too many entries (max {max_entries})")

            if not info.filename:
                continue
            if _zipinfo_is_symlink(info):
                raise ValueError(f"symlink not allowed in zip: {info.filename}")
            rel_path = _safe_zip_member_path(info.filename)
            if not rel_path.parts:
                continue
            if not info.is_dir():
                if info.file_size <= 0:
                    # Keep directory and explicit zero-byte entries out of ratio math.
                    pass
                elif info.file_size > max_entry_bytes:
                    raise ValueError(f"zip entry too large: {info.filename}")
                elif info.compress_size > 0 and (info.file_size / max(1, info.compress_size)) > max_ratio:
                    raise ValueError(f"zip entry compression ratio too high: {info.filename}")
                total_uncompressed += info.file_size
                if total_uncompressed > max_total_bytes:
                    raise ValueError(f"extracted zip would exceed {max_total_bytes} bytes")
            target = _safe_dataset_path(_resolve_under_root(dest_dir, dest_dir / Path(*rel_path.parts)))
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)


def _safe_upload_filename(name: str) -> str:
    base = Path(name or "").name
    base = base.replace("\\", "_").replace("/", "_").strip()
    if not base:
        base = "image.bin"
    return base


def _unique_child_path(parent: Path, filename: str) -> Path:
    candidate = parent / filename
    if not os.path.lexists(candidate):
        return candidate
    stem = Path(filename).stem
    suffix = Path(filename).suffix
    idx = 1
    while True:
        candidate = parent / f"{stem}_{idx}{suffix}"
        if not os.path.lexists(candidate):
            return candidate
        idx += 1


def _new_dataset_dir(leaf: str) -> Path:
    """A dataset folder name, resolved and checked inside the datasets root in one place, so CodeQL sees the check."""
    if len(leaf.encode("utf-8", "surrogatepass")) > 200:
        raise HTTPException(status_code=400, detail="The dataset name is too long")
    root = os.path.join(os.path.realpath(str(_DATASET_ROOT)), "")
    resolved = os.path.realpath(os.path.join(root, leaf))
    if not resolved.startswith(root) or os.path.dirname(resolved) != root.rstrip(os.sep):
        raise HTTPException(status_code=400, detail="Invalid dataset name")
    return Path(resolved)


def _safe_dataset_path(candidate: Path) -> Path:
    return _resolve_under_root(_DATASET_ROOT, candidate)


def _safe_dataset_zip_path(candidate: Path) -> Path:
    return _resolve_under_root(_DATASET_ZIP_ROOT, candidate)


def _safe_output_path(candidate: Path) -> Path:
    return _resolve_under_root(_OUTPUT_ROOT, candidate)


def _resolve_existing_dataset_dir(root) -> Path:
    dataset_root = _safe_dataset_path(_DATASET_ROOT)
    if isinstance(root, Path):
        requested_name = _safe_dataset_path(root).name
    else:
        requested_name = _dataset_name_leaf(str(root))
    candidates = [requested_name]
    canonical_name = _canonical_dataset_name(requested_name)
    if canonical_name not in candidates:
        candidates.append(canonical_name)
    try:
        entries = sorted(os.listdir(dataset_root))
    except OSError:
        raise HTTPException(status_code=404, detail="Dataset not found")
    for candidate_name in candidates:
        if not candidate_name.startswith("1_"):
            continue
        for entry_name in entries:
            if entry_name != candidate_name:
                continue
            entry = dataset_root / entry_name
            if entry.is_symlink():
                raise HTTPException(status_code=400, detail="Invalid dataset path")
            resolved = _safe_dataset_path(entry)
            if resolved.is_dir():
                return resolved
            break
    raise HTTPException(status_code=404, detail="Dataset not found")


def _iter_tensorboard_events(base: Path, *, max_depth: int = 8):
    try:
        root = base.resolve()
    except Exception:
        return []

    if not root.exists():
        return []

    if root.is_file():
        if root.name.startswith("events.out.tfevents."):
            try:
                return [(root, root.stat().st_mtime)]
            except Exception:
                return []
        return []

    results = []
    stack = [(root, 0)]
    while stack:
        current, depth = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if depth < max_depth:
                                stack.append((Path(entry.path), depth + 1))
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        if not entry.name.startswith("events.out.tfevents."):
                            continue
                        try:
                            results.append((Path(entry.path), entry.stat(follow_symlinks=False).st_mtime))
                        except Exception:
                            continue
                    except Exception:
                        continue
        except Exception:
            continue
    return results


def _latest_tensorboard_event(base: Path, *, max_depth: int = 8) -> Optional[tuple[Path, float]]:
    candidates = _iter_tensorboard_events(base, max_depth=max_depth)
    if not candidates:
        return None
    path, mtime = max(candidates, key=lambda item: item[1])
    return path, mtime


def _tensorboard_source_status(source: str, paths: list[Path], *, max_depth: int = 8,
                               excluded: list[Path] = ()) -> dict:
    runs = {}
    exclusions = [p.resolve() for p in excluded]
    for path in paths:
        root = path.resolve()
        alias = path.name if path.name.startswith("diffpipe-run-") else source
        for event, mtime in _iter_tensorboard_events(root, max_depth=max_depth):
            if any(event.is_relative_to(p) for p in exclusions):
                continue
            relative = event.parent.relative_to(root).as_posix()
            name = alias if relative == "." else f"{alias}/{relative}"
            if name not in runs or mtime > runs[name]["latest_mtime"]:
                runs[name] = {"name": name, "label": event.parent.name if relative == "." else relative,
                              "source": source, "path": str(event.parent),
                              "event_path": str(event), "latest_mtime": mtime,
                              "recent": time.time() - mtime < 120}
    ordered = sorted(runs.values(), key=lambda r: r["latest_mtime"], reverse=True)
    latest = ordered[0] if ordered else {}
    return {"source": source, "ready": bool(ordered), "runs": ordered[:50],
            "path": str(paths[0]) if paths else "",
            "event_path": latest.get("event_path"), "latest_mtime": latest.get("latest_mtime"),
            "reason": "Logs detected" if ordered else "No runs yet"}


def _iter_dataset_files(root: Path):
    dataset_root = _safe_dataset_path(_DATASET_ROOT)
    target_name = _resolve_existing_dataset_dir(root).name
    for dirpath, dirnames, filenames in os.walk(dataset_root, followlinks=False):
        current = _safe_dataset_path(Path(dirpath))
        try:
            relative = current.relative_to(dataset_root)
        except ValueError:
            dirnames[:] = []
            continue
        if not relative.parts:
            dirnames[:] = sorted(name for name in dirnames if name == target_name)
            continue
        if relative.parts[0] != target_name:
            dirnames[:] = []
            continue
        for name in sorted(filenames):
            try:
                yield _safe_dataset_path(current / name)
            except HTTPException:
                continue


def _write_dataset_zip(dataset_dir: Path, zip_path: Path) -> None:
    dataset_root = _safe_dataset_path(dataset_dir)
    safe_zip_path = _safe_dataset_zip_path(zip_path)
    with zipfile.ZipFile(safe_zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for p in _iter_dataset_files(dataset_root):
            zf.write(p, p.relative_to(dataset_root).as_posix())


@app.post("/api/datasets/create")
def create_dataset(payload: Any = Body(None)):
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="name is required")
    raw = payload.get("name", "")
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(status_code=400, detail="name is required")
    target = _new_dataset_dir(_canonical_dataset_name(raw.strip()))
    if target.exists():
        raise HTTPException(status_code=400, detail="dataset already exists")
    target = _safe_dataset_path(target)
    target.mkdir(parents=True, exist_ok=True)
    _invalidate_dataset_list_cache()
    return {"status": "created", "path": str(target)}


@app.post("/api/datasets/upload")
def upload_dataset(file: UploadFile = File(...)):
    zip_dir = WORKSPACE_ROOT / "datasets" / "ZIPs"
    target_dir = WORKSPACE_ROOT / "datasets"
    zip_dir = _safe_dataset_zip_path(zip_dir)
    target_dir = _safe_dataset_path(target_dir)
    zip_dir.mkdir(parents=True, exist_ok=True)
    target_dir.mkdir(parents=True, exist_ok=True)
    fname_stem = _clean_name(Path(file.filename or "dataset.zip").stem)
    fname = fname_stem + ".zip"
    dest = _safe_dataset_zip_path(zip_dir / fname)
    # Stage both files on the dataset filesystem before touching the current copy.
    with _dataset_upload_lock:
        staging = Path(tempfile.mkdtemp(prefix=".upload-", dir=zip_dir))
        staged_zip = staging / "upload.zip"
        staged_dataset = staging / "dataset"
        backup = staging / "previous"
        extract_dir = _safe_dataset_path(target_dir / f"1_{fname_stem}")
        preserve_staging = False
        promoted = False
        try:
            _stream_upload_to_path(file, staged_zip, max_bytes=DATASET_UPLOAD_MAX_BYTES)
            staged_dataset.mkdir()
            _safe_extract_zip(staged_zip, staged_dataset)
            if extract_dir.exists():
                os.replace(extract_dir, backup)
            try:
                os.replace(staged_dataset, extract_dir)
                promoted = True
                os.replace(staged_zip, dest)
            except Exception:
                try:
                    if promoted:
                        os.replace(extract_dir, staged_dataset)
                    if backup.exists():
                        os.replace(backup, extract_dir)
                except Exception:
                    preserve_staging = True
                    logger.exception("Dataset rollback failed; recovery files retained at %s", staging)
                raise
        except HTTPException:
            raise
        except (zipfile.BadZipFile, ValueError):
            raise HTTPException(status_code=400, detail="Invalid dataset ZIP archive")
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to upload dataset")
        finally:
            if not preserve_staging:
                shutil.rmtree(staging, ignore_errors=True)
    _invalidate_dataset_list_cache()
    return {"status": "uploaded", "zip": str(dest), "extracted_to": str(extract_dir)}


@app.get("/api/datasets/{name}/preview")
def dataset_preview(name: str, file: str):
    from io import BytesIO
    from PIL import Image, ImageOps, UnidentifiedImageError
    from fastapi.responses import Response

    root = _resolve_existing_dataset_dir(name)
    candidate = root / file
    # Check both containment and every component before opening user-controlled files.
    relative = Path(file)
    if relative.is_absolute() or ".." in relative.parts:
        raise HTTPException(status_code=400, detail="Invalid image path")
    for part in [candidate, *candidate.parents]:
        if part == root:
            break
        if part.is_symlink():
            raise HTTPException(status_code=400, detail="Invalid image path")
    target = _resolve_under_root(root, candidate)
    if target.suffix.lower() not in _DATASET_IMAGE_EXTS or not target.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    if target.stat().st_size > 32 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image too large for preview")
    try:
        with Image.open(target) as original:
            if original.width * original.height > 40_000_000:
                raise HTTPException(status_code=413, detail="Image too large for preview")
            original.thumbnail((180, 180))
            thumbnail = ImageOps.exif_transpose(original).convert("RGB")
            output = BytesIO()
            thumbnail.save(output, format="JPEG", quality=80)
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise HTTPException(status_code=422, detail="Image preview unavailable")
    return Response(output.getvalue(), media_type="image/jpeg", headers={
        "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff",
    })


_DATASET_BUSY_DETAIL = "A training run is using this dataset. Wait for it or stop it first."


def _dataset_captions_by_stem(filenames):
    captions = {}
    for filename in filenames:
        stem = _dataset_caption_stem(filename)
        if stem is not None:
            captions.setdefault(stem, []).append(filename)
    return captions


def _dataset_image_entries(root: Path) -> list:
    """Every image under the dataset (symlinks skipped), sorted by relative posix path."""
    entries = []

    def fail(error: OSError) -> None:
        raise error

    for current, dirnames, filenames in os.walk(root, followlinks=False, onerror=fail):
        dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(current, d))]
        captions = _dataset_captions_by_stem(filenames)
        for filename in filenames:
            path = os.path.join(current, filename)
            stem, suffix = os.path.splitext(filename)
            if suffix.lower() not in _DATASET_IMAGE_EXTS or os.path.islink(path):
                continue
            try:
                size = os.stat(path).st_size
            except OSError:
                continue
            captioned = False
            for caption_name in captions.get(stem, ()):
                caption = os.path.join(current, caption_name)
                if not os.path.islink(caption):
                    try:
                        captioned = captioned or os.stat(caption).st_size > 0
                    except OSError:
                        pass
            rel = Path(os.path.relpath(path, root)).as_posix()
            entries.append({"file": rel, "captioned": captioned, "size_bytes": size})
    entries.sort(key=lambda entry: entry["file"])
    return entries


def _count_dataset_images(root: Path) -> list:
    try:
        return _dataset_image_entries(root)
    except OSError:
        raise HTTPException(status_code=500, detail="Could not read the dataset")


def _total_after_change(root: Path) -> Optional[int]:
    """The image count after a change that already happened. A failed read gives None, never a 500 that hides the change."""
    try:
        return len(_dataset_image_entries(root))
    except OSError:
        logger.warning("Could not count the images of %s after a change", root.name)
        return None


_DATASET_IMAGE_FORMATS = {
    ".png": {"PNG"}, ".jpg": {"JPEG", "MPO"}, ".jpeg": {"JPEG", "MPO"}, ".webp": {"WEBP"}, ".bmp": {"BMP"}, ".gif": {"GIF"},
}


@app.get("/api/datasets/{name}/images")
def list_dataset_images(name: str):
    root = _resolve_existing_dataset_dir(name)
    images = _count_dataset_images(root)
    return {"name": root.name, "total": len(images), "images": images}


def _save_dataset_image(root: Path, upload: UploadFile) -> str:
    """Save one upload into the dataset's top folder. Returns the relative name, or raises ValueError with the reason."""
    from PIL import Image

    client_name = _safe_upload_filename(upload.filename or "")
    if os.path.splitext(client_name)[1].lower() not in _DATASET_IMAGE_EXTS:
        raise ValueError("This file type is not a supported image.")
    fd, temp_name = tempfile.mkstemp(prefix=".upload-", suffix=".part", dir=root)
    temp_path = Path(temp_name)
    try:
        total = 0
        with os.fdopen(fd, "wb") as out:
            while True:
                chunk = upload.file.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > DATASET_IMAGE_MAX_BYTES:
                    raise ValueError(f"The image is larger than {DATASET_IMAGE_MAX_BYTES // (1024 * 1024) or 1} MB.")
                out.write(chunk)
        try:
            with Image.open(temp_path) as probe:
                image_format = probe.format
                probe.verify()
        except Exception:
            raise ValueError("The file is not a readable image.")
        extension = os.path.splitext(client_name)[1].lower()
        if image_format not in _DATASET_IMAGE_FORMATS[extension]:
            raise ValueError(f"The file content does not match its {extension} name.")
        destination = _safe_dataset_path(_unique_child_path(root, client_name))
        if destination.parent != root:
            raise ValueError("The file name is not valid.")
        os.replace(temp_path, destination)
        return destination.name
    except OSError:
        raise ValueError("The file could not be saved.")
    finally:
        temp_path.unlink(missing_ok=True)


@app.post("/api/datasets/{name}/images")
def add_dataset_images(name: str, files: List[UploadFile] = File(default=[])):
    if not files:
        raise HTTPException(status_code=400, detail="No files were sent")
    if len(files) > DATASET_IMAGE_MAX_FILES:
        raise HTTPException(status_code=400, detail=f"Send at most {DATASET_IMAGE_MAX_FILES} files at a time")
    root = _resolve_existing_dataset_dir(name)
    added, rejected = [], []
    with _training_queue.lock:
        if _lora_records.active_run_uses(root.name):
            raise HTTPException(status_code=409, detail=_DATASET_BUSY_DETAIL)
        try:
            for upload in files:
                try:
                    added.append({"file": _save_dataset_image(root, upload)})
                except ValueError as exc:
                    rejected.append({"name": upload.filename or "", "reason": str(exc)})
                except HTTPException:
                    rejected.append({"name": upload.filename or "", "reason": "The file name is not valid."})
        finally:
            _invalidate_dataset_list_cache()
        total = _total_after_change(root)
    return {"added": added, "rejected": rejected, "total": total}


@app.delete("/api/datasets/{name}/images")
def remove_dataset_image(name: str, file: str = ""):
    if not file:
        raise HTTPException(status_code=400, detail="file is required")
    root = _resolve_existing_dataset_dir(name)
    relative = Path(file)
    if relative.is_absolute() or ".." in relative.parts or "\0" in file:
        raise HTTPException(status_code=400, detail="Invalid image path")
    candidate = root / file
    for part in [candidate, *candidate.parents]:
        if part == root:
            break
        if part.is_symlink():
            raise HTTPException(status_code=400, detail="Invalid image path")
    # Resolved and checked inside the dataset in one place, so CodeQL sees the check.
    root_prefix = os.path.join(os.path.realpath(str(root)), "")
    resolved = os.path.realpath(os.path.join(root_prefix, file))
    if not resolved.startswith(root_prefix):
        raise HTTPException(status_code=400, detail="Invalid image path")
    target = Path(resolved)
    if target.suffix.lower() not in _DATASET_IMAGE_EXTS:
        raise HTTPException(status_code=400, detail="Invalid image path")
    with _training_queue.lock:
        if _lora_records.active_run_uses(root.name):
            raise HTTPException(status_code=409, detail=_DATASET_BUSY_DETAIL)
        if not os.path.isfile(resolved):
            raise HTTPException(status_code=404, detail="Image not found")
        try:
            os.unlink(resolved)
        except OSError:
            raise HTTPException(status_code=500, detail="Could not remove the image")
        try:
            folder, stem = os.path.dirname(resolved), os.path.splitext(os.path.basename(resolved))[0]
            siblings = os.listdir(folder)
            shares_caption = any(
                entry != os.path.basename(resolved) and os.path.splitext(entry)[1].lower() in _DATASET_IMAGE_EXTS and os.path.splitext(entry)[0] == stem
                for entry in siblings
            )
            for caption_name in () if shares_caption else _dataset_captions_by_stem(siblings).get(stem, ()):
                # The link itself goes, never a file it points to.
                caption = os.path.normpath(os.path.join(folder, caption_name))
                if caption.startswith(root_prefix) and (os.path.islink(caption) or os.path.isfile(caption)):
                    os.unlink(caption)
        except OSError:
            raise HTTPException(status_code=500, detail="The image was removed, but its caption file could not be removed")
        finally:
            _invalidate_dataset_list_cache()
        total = _total_after_change(root)
    return {"removed": Path(os.path.relpath(resolved, root_prefix)).as_posix(), "total": total}


@app.delete("/api/datasets/{name}")
def delete_dataset(name: str):
    target = _resolve_existing_dataset_dir(name)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Dataset not found")
    # The queue lock keeps a new run from taking the dataset between the check and the delete.
    with _training_queue.lock:
        if _lora_records.active_run_uses(target.name):
            raise HTTPException(status_code=409, detail="A training run is using this dataset. Wait for it or stop it first.")
        try:
            shutil.rmtree(target)
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to delete dataset")
    # Best-effort cleanup of any corresponding ZIP
    zip_dir = _safe_dataset_zip_path(WORKSPACE_ROOT / "datasets" / "ZIPs")
    for stem in _dataset_zip_stems(name):
        candidate = zip_dir / f"{stem}.zip"
        safe_candidate = _safe_dataset_zip_path(candidate)
        if safe_candidate.exists():
            try:
                safe_candidate.unlink()
            except Exception:
                pass
    _invalidate_dataset_list_cache()
    return {"status": "deleted", "path": str(target)}


@app.patch("/api/datasets/{name}")
def rename_dataset(name: str, payload: dict):
    """Rename a dataset directory"""
    new_name = payload.get("name", "")
    if not isinstance(new_name, str) or not new_name.strip():
        raise HTTPException(status_code=400, detail="new name is required")
    new_name = new_name.strip()

    source = _resolve_existing_dataset_dir(name)
    target = _new_dataset_dir(_canonical_dataset_name(new_name))

    if not source.exists():
        raise HTTPException(status_code=404, detail="Dataset not found")

    if target.exists() and target != source:
        raise HTTPException(status_code=400, detail="Dataset with new name already exists")
    if target == source and _canonical_dataset_name(new_name) != source.name:
        raise HTTPException(status_code=400, detail="Dataset with new name already exists")  # A link to this dataset.

    try:
        # The queue lock keeps a new run from taking the dataset between the check and the move.
        # The journal lets startup finish the LoRA records after a crash.
        # Lock order everywhere: LoRA records first, then the training queue.
        with _lora_records.lock, _training_queue.lock:
            if _lora_records.active_run_uses(source.name):
                raise HTTPException(status_code=409, detail="A training run is using this dataset. Wait for it or stop it first.")
            _lora_records.begin_rename(source.name, target.name)
            source.rename(target)
            _lora_records.finish_rename()

        # Update any corresponding ZIP files
        zip_dir = _safe_dataset_zip_path(WORKSPACE_ROOT / "datasets" / "ZIPs")
        new_stem = _dataset_zip_stems(new_name)[0]

        for old_stem in _dataset_zip_stems(name):
            old_zip = zip_dir / f"{old_stem}.zip"
            safe_old = _safe_dataset_zip_path(old_zip)
            if safe_old.exists():
                safe_new = _safe_dataset_zip_path(zip_dir / f"{new_stem}.zip")
                try:
                    safe_old.rename(safe_new)
                except Exception:
                    pass  # Best effort
        _invalidate_dataset_list_cache()
        return {"status": "renamed", "old_path": str(source), "new_path": str(target)}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Failed to rename dataset")


@app.post("/api/datasets/{name}/duplicate")
def duplicate_dataset(name: str, payload: Optional[dict] = None):
    source = _resolve_existing_dataset_dir(name)
    requested = (payload or {}).get("name")
    requested = "" if requested is None else requested
    if not isinstance(requested, str):
        raise HTTPException(status_code=400, detail="The dataset name must be text")
    requested = requested.strip()
    base_name = _clean_name(requested[2:] if requested.startswith("1_") else requested) if requested else _clean_name(source.name[2:])[:180] + "_copy"
    target, number = _new_dataset_dir(f"1_{base_name}"), 2
    while not requested and target.exists():
        target = _new_dataset_dir(f"1_{base_name}_{number}")
        number += 1
    if target.exists():
        raise HTTPException(status_code=409, detail="A dataset with this name already exists")
    size = sum(f.stat().st_size for f in source.rglob("*") if f.is_file() and not f.is_symlink())
    if shutil.disk_usage(_DATASET_ROOT).free < size + 1024 ** 3:
        raise HTTPException(status_code=507, detail="Not enough free disk space to copy this dataset")
    staging = _DATASET_ROOT / f".dup-{uuid.uuid4().hex}"
    try:
        shutil.copytree(source, staging, symlinks=True)
        if target.exists():
            raise HTTPException(status_code=409, detail="A dataset with this name already exists")
        os.rename(staging, target)
    except HTTPException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise HTTPException(status_code=500, detail="Failed to duplicate dataset")
    _invalidate_dataset_list_cache()
    return {"status": "duplicated", "name": target.name}


@app.get("/api/tagpilot/load")
def tagpilot_load(name: str, offset: int = 0, limit: int = _TAGPILOT_LOAD_DEFAULT_LIMIT):
    target = _resolve_existing_dataset_dir(name)
    if not target.exists() or not target.is_dir():
        raise HTTPException(status_code=404, detail="Dataset not found")
    allowed = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".txt", ".caption"}
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset must be >= 0")
    if limit < 0:
        raise HTTPException(status_code=400, detail="limit must be >= 0")
    if limit > 0:
        limit = min(limit, _TAGPILOT_LOAD_MAX_LIMIT)
    files = []
    total = 0
    selected = 0
    for p in _iter_dataset_files(target):
        if p.suffix.lower() not in allowed:
            continue
        if total < offset:
            total += 1
            continue
        if limit > 0 and selected >= limit:
            total += 1
            continue
        rel = p.relative_to(target).as_posix()
        mime = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        try:
            data = p.read_bytes()
            b64 = base64.b64encode(data).decode("utf-8")
        except Exception:
            continue
        files.append({"name": rel, "mime": mime, "b64": b64})
        selected += 1
        total += 1
    generation = None
    metadata = _safe_dataset_path(target / 'generation.json')
    if metadata.is_file() and not metadata.is_symlink() and metadata.stat().st_size <= 1024 * 1024:
        try:
            generation = json.loads(metadata.read_text())
        except (ValueError, OSError):
            pass
    return {
        "name": target.name,
        "files": files,
        "generation": generation,
        "offset": offset,
        "limit": limit,
        "total": total,
        "returned": len(files),
    }


@app.get("/api/tagpilot/providers")
def tagpilot_providers():
    return tagpilot_ai_service.provider_status(os.environ)


@app.post("/api/tagpilot/providers/{provider}/key")
def tagpilot_provider_key(provider: str, payload: TagPilotProviderKeyRequest):
    try:
        provider_id = tagpilot_ai_service.normalize_provider(provider)
        secret_name = tagpilot_ai_service.secret_name_for_provider(provider_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    api_key = (payload.api_key or "").strip()
    if api_key == SECRET_MASK:
        return {"status": "ok", "provider": provider_id, "configured": bool((os.environ.get(secret_name) or "").strip())}
    _write_secrets_env_vars({secret_name: api_key or None})
    if api_key:
        os.environ[secret_name] = api_key
    else:
        os.environ.pop(secret_name, None)
    return {"status": "ok", "provider": provider_id, "configured": bool(api_key)}


def _local_captioner_status():
    """Return local readiness and the message for any download in progress."""
    try:
        if tagpilot_ai_service.tagpilot_local.model_ready(tagpilot_ai_service.tagpilot_local.model_directory(os.environ)):
            return True, ""
    except OSError as exc:  # An unreadable models folder is an error, never "installed" or "not downloading".
        raise HTTPException(status_code=503, detail="The captioner files could not be read: " + (exc.strerror or exc.__class__.__name__)) from exc
    pull = _model_downloads.status("dataset-local-captioner")
    if pull.get("state") in ("queued", "running"):
        pct = pull.get("progress_pct")
        done = f" ({pct}% done)" if isinstance(pct, int) and 0 <= pct < 100 and pull.get("state") == "running" else ""
    elif _dataset_builder.setup_row("dataset-local-captioner"):
        done = " with the other image models"  # Queued in a build's setup, after the models before it.
    else:
        return False, ""
    return False, f"The captioner (Qwen3-VL) is still downloading{done}. Captions can start when it is ready. You can leave this page."


def _local_captioner_waits(provider):
    """A first run downloads the local captioner in setup. Until it is on disk, captions wait and say so."""
    if (provider or "").strip().lower() != "local":
        return
    _, text = _local_captioner_status()
    if text:
        raise HTTPException(status_code=409, detail=text)


@app.get("/api/tagpilot/captioner")
def tagpilot_captioner():
    """The Captions stage reads this before you caption: downloading (with words) or not."""
    installed, text = _local_captioner_status()
    return {"installed": installed, "downloading": bool(text), "text": text}


@app.post("/api/tagpilot/generate")
async def tagpilot_generate(
    image: UploadFile = File(...),
    provider: str = Form(...),
    mode: str = Form("tags"),
    prompt: str = Form(""),
):
    _local_captioner_waits(provider)
    try:
        image_bytes = await image.read()
        mime_type = tagpilot_ai_service.normalize_image_mime_type(
            image.content_type or "",
            image_bytes,
            image.filename or "",
        )
        return await tagpilot_ai_service.generate(
            provider=provider,
            mode=mode,
            prompt=prompt,
            image_bytes=image_bytes,
            mime_type=mime_type,
            environ=os.environ,
        )
    except tagpilot_ai_service.MissingProviderKey as e:
        raise HTTPException(status_code=400, detail=str(e))
    except tagpilot_ai_service.ProviderRequestError as e:
        raise HTTPException(status_code=tagpilot_ai_service.PROVIDER_ERROR_STATUS_CODE, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/tagpilot/save")
def tagpilot_save(name: str, file: UploadFile = File(...)):
    try:
        existing_target = _resolve_existing_dataset_dir(name)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        existing_target = None
    target = existing_target or _dataset_dir(name)
    dataset_root_resolved = os.path.realpath(str(_DATASET_ROOT))
    target_resolved = os.path.realpath(str(target))
    if not target_resolved.startswith(os.path.join(dataset_root_resolved, "")):
        raise HTTPException(status_code=400, detail="Invalid dataset path")
    dataset_root = Path(dataset_root_resolved)
    target = Path(target_resolved)
    if target.parent != dataset_root:
        raise HTTPException(status_code=400, detail="Invalid dataset path")
    zip_dir = WORKSPACE_ROOT / "datasets" / "ZIPs"
    zip_dir = _safe_dataset_zip_path(zip_dir)
    zip_dir.mkdir(parents=True, exist_ok=True)
    fname = _dataset_zip_stems(name)[0] + ".zip"
    dest = _safe_dataset_zip_path(zip_dir / fname)
    staging_dir = None
    try:
        _stream_upload_to_path(file, dest, max_bytes=DATASET_UPLOAD_MAX_BYTES)
        staging_dir = Path(tempfile.mkdtemp(prefix=".tagpilot-", dir=dataset_root))
        _safe_extract_zip(dest, staging_dir)
        if existing_target is not None:
            shutil.rmtree(existing_target)
        if target.is_symlink():
            raise HTTPException(status_code=400, detail="Invalid dataset path")
        os.replace(staging_dir, target)
        staging_dir = None
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Failed to save dataset archive")
    finally:
        if staging_dir is not None:
            shutil.rmtree(staging_dir, ignore_errors=True)
    _invalidate_dataset_list_cache()
    return {"status": "saved", "name": target.name, "path": str(target), "zip": str(dest)}


@app.post("/api/tagpilot/save-item")
def tagpilot_save_item(
    name: str,
    file: UploadFile = File(...),
    tags: str = Form(""),
    reset: bool = Form(False),
    done: bool = Form(False),
):
    existing_target = None
    try:
        existing_target = _resolve_existing_dataset_dir(name)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
    target = existing_target or _dataset_dir(name)
    dataset_root_resolved = os.path.realpath(str(_DATASET_ROOT))
    target_resolved = os.path.realpath(str(target))
    if not target_resolved.startswith(os.path.join(dataset_root_resolved, "")):
        raise HTTPException(status_code=400, detail="Invalid dataset path")
    dataset_root = Path(dataset_root_resolved)
    target = Path(target_resolved)
    if target.parent != dataset_root:
        raise HTTPException(status_code=400, detail="Invalid dataset path")
    zip_dir = WORKSPACE_ROOT / "datasets" / "ZIPs"
    zip_dir = _safe_dataset_zip_path(zip_dir)
    zip_dir.mkdir(parents=True, exist_ok=True)

    if reset:
        if existing_target is not None:
            shutil.rmtree(existing_target, ignore_errors=True)
        target.mkdir(parents=True, exist_ok=True)
    elif existing_target is None:
        target.mkdir(parents=True, exist_ok=True)

    safe_name = _safe_upload_filename(file.filename or "")
    dst_img = _unique_child_path(target, safe_name)
    dst_txt = _safe_dataset_path(dst_img.with_suffix(".txt"))
    dst_img = _safe_dataset_path(dst_img)
    zip_path = _safe_dataset_zip_path(zip_dir / f"{_dataset_zip_stems(name)[0]}.zip")

    try:
        with dst_img.open("wb") as f:
            shutil.copyfileobj(file.file, f)
        dst_txt.write_text(tags or "", encoding="utf-8")
        if done:
            _write_dataset_zip(target, zip_path)
    except Exception:
        raise HTTPException(status_code=500, detail="Failed to save tagged item")
    _invalidate_dataset_list_cache()

    payload = {
        "status": "saved-item",
        "path": str(target),
        "file": dst_img.name,
        "done": bool(done),
    }
    if done:
        payload["zip"] = str(zip_path)
    return payload


_TAGPILOT_CAPTION_MAX = 10000


def _tagpilot_caption_paths(dataset: str, image: str):
    """The image file, checked inside the dataset folder. No `..`, no absolute path, no symlink."""
    dataset_dir = _resolve_existing_dataset_dir(dataset)
    if (not image or len(image) > 255 or image.startswith("/") or "\\" in image or re.search(r"[\x00-\x1f\x7f]", image)
            or any(part in ("", ".", "..") for part in image.split("/"))):
        raise HTTPException(status_code=400, detail="Invalid image path")
    if os.path.splitext(image)[1].lower() not in _DATASET_IMAGE_EXTS:
        raise HTTPException(status_code=400, detail="Invalid image path")
    root = os.path.join(os.path.realpath(str(dataset_dir)), "")
    joined = os.path.join(root, image)
    resolved = os.path.realpath(joined)
    if not resolved.startswith(root) or resolved != os.path.normpath(joined):
        raise HTTPException(status_code=400, detail="Invalid image path")
    if not os.path.isfile(resolved):
        raise HTTPException(status_code=404, detail="Image not found")
    return resolved


@app.post("/api/tagpilot/caption")
def tagpilot_caption(payload: dict = Body(...)):
    """Write the caption of one image next to it, so TagPilot can save each edit by itself."""
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="The body must be a JSON object")
    dataset, image, text = payload.get("dataset"), payload.get("image"), payload.get("text")
    if isinstance(dataset, str) and ("/" in dataset or "\\" in dataset or dataset in ("", ".", "..")):
        raise HTTPException(status_code=400, detail="Invalid dataset name")
    if not isinstance(dataset, str) or not isinstance(image, str) or not isinstance(text, str):
        raise HTTPException(status_code=400, detail="dataset, image and text must be strings")
    if len(text) > _TAGPILOT_CAPTION_MAX:
        raise HTTPException(status_code=400, detail=f"The caption is longer than {_TAGPILOT_CAPTION_MAX} characters")
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        raise HTTPException(status_code=400, detail="The caption has a character that cannot be saved")
    image_path = _tagpilot_caption_paths(dataset, image)
    folder, stem = os.path.split(os.path.splitext(image_path)[0])
    # Like the image add and delete routes: a queued or running training holds the dataset.
    dataset_name = _resolve_existing_dataset_dir(dataset).name
    with _training_queue.lock:
        if _lora_records.active_run_uses(dataset_name):
            raise HTTPException(status_code=409, detail="A training run is using this dataset, so its captions cannot change now. Wait for it or stop it first.")
        _tagpilot_write_caption(folder, stem, text, image_path)
    _invalidate_dataset_list_cache()
    return {"status": "saved-caption", "image": image, "empty": not text.strip()}


def _tagpilot_write_caption(folder: str, stem: str, text: str, image_path: str) -> None:
    try:
        siblings = os.listdir(folder)
    except OSError:
        raise HTTPException(status_code=500, detail="Failed to save the caption")
    # Two images with one stem share one caption file. A caption for either would be wrong for the other.
    # The same rule as delete_dataset_image (shares_caption).
    for entry in sorted(siblings):
        entry_stem, entry_ext = os.path.splitext(entry)
        if entry != os.path.basename(image_path) and entry_ext.lower() in _DATASET_IMAGE_EXTS and entry_stem == stem:
            raise HTTPException(status_code=409, detail=f"{os.path.basename(image_path)} and {entry} share the caption file {stem}.txt")
    # Every sidecar of this stem in any letter case (a.TXT, a.Caption): the dataset count reads them all.
    sidecars = [os.path.join(folder, name) for name in siblings if _dataset_caption_stem(name) == stem]
    sidecar = os.path.join(folder, stem + ".txt")
    try:
        if text.strip():
            fd, temp = tempfile.mkstemp(dir=folder, prefix=".caption-", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(text)
                os.replace(temp, sidecar)
            finally:
                if os.path.lexists(temp):
                    os.unlink(temp)
            target = os.path.basename(sidecar)
            names = os.listdir(folder)
            if target not in names:
                # A case-insensitive filesystem (macOS, Windows) kept the old spelling, a.TXT, for the new caption.
                # Two renames give the entry the name a.txt; one rename that changes only the case may do nothing.
                alias = next((name for name in names if name.lower() == target.lower()), None)
                if alias is None:
                    raise OSError(f"{target} is missing after the save")
                fd, temp = tempfile.mkstemp(dir=folder, prefix=".caption-", suffix=".tmp")
                os.close(fd)
                try:
                    os.replace(os.path.join(folder, alias), temp)
                except OSError:
                    os.unlink(temp)
                    raise
                try:
                    os.replace(temp, sidecar)
                except OSError:
                    os.replace(temp, os.path.join(folder, alias))
                    raise
                names = os.listdir(folder)
            # The one file that holds the caption now is a.txt; an old copy in another case or kind goes.
            for name in names:
                if name != target and _dataset_caption_stem(name) == stem:
                    os.unlink(os.path.join(folder, name))
        else:
            for path in sidecars:
                if os.path.lexists(path):
                    os.unlink(path)
    except OSError:
        raise HTTPException(status_code=500, detail="Failed to save the caption")


@app.post("/api/hf-token")
async def set_hf_token(payload: Optional[HfTokenRequest] = None, token: Optional[str] = None):
    # Keep both request-body and legacy query-param support for callers.
    token_from_payload = payload.token if payload is not None else None
    value = token if token is not None else token_from_payload
    if value is None:
        value = ""
    token_value = str(value).strip()
    if token_value == SECRET_MASK:
        return {"status": "ok", "set": bool(_read_secret_env_var("HF_TOKEN"))}
    _write_secrets_env_vars({"HF_TOKEN": token_value or None})
    return {"status": "ok", "set": bool(token_value)}


@app.get("/api/hf-token")
def get_hf_token_status():
    token = _read_secret_env_var("HF_TOKEN")
    return {"set": bool(token)}


@app.get("/api/copilot/token")
def get_copilot_token_status():
    token = _read_secret_env_var("COPILOT_GITHUB_TOKEN")
    if not token:
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
        token = token.strip()
    return {"set": bool(token)}


@app.get("/api/settings")
def get_controlpilot_settings(request: Request):
    settings = _read_controlpilot_settings()
    return {
        "password_enabled": _controlpilot_auth_enabled(),
        "authenticated": _controlpilot_request_authenticated(request),
        "comfy_access": _comfy_access_status(),
        "hf_token_set": bool(_read_secret_env_var("HF_TOKEN")),
        "copilot_token_set": bool(_read_secret_env_var("COPILOT_GITHUB_TOKEN")),
        "theme": settings.get("theme", "system"),
        "sidebar_compact": bool(settings.get("sidebar_compact", False)),
        "starting_base_model": settings.get("starting_base_model"),
        "notifications_bubble": settings["notifications_bubble"],
        "copilot_bubble": settings["copilot_bubble"],
        "shutdown_mode": str(settings.get("shutdown_mode", "") or ""),
        "shutdown_default_hours": int(settings.get("shutdown_default_hours", 0) or 0),
        "shutdown_default_mins": int(settings.get("shutdown_default_mins", 1) or 0),
        "shutdown_default_secs": int(settings.get("shutdown_default_secs", 0) or 0),
        "copilot_allow_all_urls": bool(settings.get("copilot_allow_all_urls", False)),
        "spending_reminder_usd": settings.get("spending_reminder_usd"),
        "jupyter_token_set": bool(_read_secret_env_var("JUPYTER_TOKEN")),
        "jupyter_allow_origin_pat": _read_secret_env_var("JUPYTER_ALLOW_ORIGIN_PAT"),
    }


@app.get("/api/settings/auth/status")
def get_controlpilot_auth_status(request: Request):
    return {
        "enabled": _controlpilot_auth_enabled(),
        "authenticated": _controlpilot_request_authenticated(request),
    }


@app.post("/api/settings/auth/login")
def controlpilot_login(payload: ControlPilotLoginRequest):
    settings = _read_controlpilot_settings()
    if not _controlpilot_auth_enabled(settings):
        return {"status": "ok", "enabled": False, "authenticated": True}
    if not _verify_controlpilot_password(payload.password, str(settings.get("password_hash", ""))):
        raise HTTPException(status_code=401, detail="Invalid password")
    response = JSONResponse({"status": "ok", "enabled": True, "authenticated": True})
    response.set_cookie(
        CONTROLPILOT_SESSION_COOKIE,
        _controlpilot_session_value(settings),
        **_controlpilot_cookie_kwargs(),
    )
    return response


@app.post("/api/settings/auth/logout")
def controlpilot_logout():
    response = JSONResponse({"status": "ok"})
    response.delete_cookie(CONTROLPILOT_SESSION_COOKIE, path="/")
    return response


@app.post("/api/settings/password")
def set_controlpilot_password(request: Request, payload: ControlPilotPasswordRequest):
    if not payload.enabled:
        try:
            if _mcp_runtime.store.read()['enabled']:
                raise HTTPException(status_code=409, detail="Disable MCP before removing the ControlPilot password")
        except FileNotFoundError:
            pass
    with _comfy_access_lock:
        if _comfy_policy()["enabled"]:
            _require_comfy_settings_access(request)
            if not payload.enabled:
                raise HTTPException(status_code=409, detail="Disable ComfyUI protection before removing the ControlPilot password")
        settings = _read_controlpilot_settings()
        enabled = bool(payload.enabled)
        raw_password = (payload.password or "").strip()
        if enabled and raw_password in ("", SECRET_MASK):
            if _controlpilot_auth_enabled(settings):
                return JSONResponse({"status": "ok", "password_enabled": True})
            raise HTTPException(status_code=422, detail="Password is required when protection is enabled")
        settings["password_enabled"] = enabled
        if enabled:
            settings["password_hash"] = _hash_controlpilot_password(raw_password)
        else:
            settings["password_hash"] = ""
        settings["session_secret"] = settings.get("session_secret") or secrets.token_hex(32)
        _write_controlpilot_settings(settings)
        response = JSONResponse({"status": "ok", "password_enabled": enabled})
        if enabled:
            response.set_cookie(
                CONTROLPILOT_SESSION_COOKIE,
                _controlpilot_session_value(settings),
                **_controlpilot_cookie_kwargs(),
            )
        else:
            response.delete_cookie(CONTROLPILOT_SESSION_COOKIE, path="/")
        return response


@app.post("/api/settings/comfy/protection")
def set_comfy_protection(request: Request, payload: ComfyProtectionRequest):
    with _comfy_access_lock:
        _require_comfy_settings_access(request)
        policy = _comfy_policy()
        if policy["enabled"] == payload.enabled:
            return _comfy_access_status()
        # Stop before committing the policy so a success never leaves the old public listener running.
        state = supervisor_status("comfy").state
        if state not in {"STOPPED", "EXITED", "FATAL"}:
            try:
                _run_supervisorctl("stop", "comfy", timeout=60)
            except (RuntimeError, HTTPException) as exc:
                raise HTTPException(status_code=503, detail="Could not stop ComfyUI; protection was not changed") from exc
        policy["enabled"] = payload.enabled
        _save_comfy_policy(policy)
        try:
            _run_supervisorctl("start", "comfy", timeout=60)
        except (RuntimeError, HTTPException) as exc:
            raise HTTPException(status_code=503, detail="Access policy saved, but ComfyUI did not start. Check its service logs; policy remains applied") from exc
        return _comfy_access_status()


@app.post("/api/settings/comfy/token")
def generate_comfy_token(request: Request):
    with _comfy_access_lock:
        _require_comfy_settings_access(request)
        policy = _comfy_policy()
        token = secrets.token_urlsafe(32)
        policy["token_hash"] = hashlib.sha256(token.encode()).hexdigest()
        _save_comfy_policy(policy)
        return JSONResponse({**_comfy_access_status(), "token": token}, headers={"Cache-Control": "no-store"})


@app.delete("/api/settings/comfy/token")
def revoke_comfy_token(request: Request):
    with _comfy_access_lock:
        _require_comfy_settings_access(request)
        policy = _comfy_policy()
        policy["token_hash"] = ""
        _save_comfy_policy(policy)
        return _comfy_access_status()


@app.post("/api/settings/ui")
def set_controlpilot_ui_settings(payload: ControlPilotUiSettingsRequest):
    theme = _normalize_theme(payload.theme)
    updates = {
        "theme": theme,
        "sidebar_compact": bool(payload.sidebar_compact),
    }
    for key in ("notifications_bubble", "copilot_bubble"):
        value = getattr(payload, key)
        if value is not None:
            updates[key] = value
    start = payload.starting_base_model
    if "starting_base_model" in payload.model_fields_set:
        if start is not None and not (isinstance(start, str) and len(start.strip()) <= 200):
            raise HTTPException(status_code=400, detail="starting_base_model must be a model id or null")
        updates["starting_base_model"] = start.strip() or None if isinstance(start, str) else None
    if "spending_reminder_usd" in payload.model_fields_set:
        reminder = payload.spending_reminder_usd
        if reminder is not None and not _valid_spending_reminder(reminder):
            raise HTTPException(status_code=400, detail="spending_reminder_usd must be a positive number or null")
        updates["spending_reminder_usd"] = reminder
    settings = _merge_controlpilot_settings(updates)
    return {"status": "ok", **{key: settings[key] for key in (
        "theme", "sidebar_compact", "starting_base_model", "notifications_bubble", "copilot_bubble", "spending_reminder_usd")}}


@app.post("/api/settings/shutdown-defaults")
def set_controlpilot_shutdown_defaults(payload: ControlPilotShutdownDefaultsRequest):
    mode = str(payload.shutdown_mode or "").strip().lower()
    if mode not in {"", "stop", "remove"}:
        raise HTTPException(status_code=422, detail="shutdown_mode must be empty, stop, or remove")
    hours = max(0, min(99, int(payload.hours)))
    mins = max(0, min(59, int(payload.mins)))
    secs = max(0, min(59, int(payload.secs)))
    settings = _merge_controlpilot_settings({
        "shutdown_mode": mode,
        "shutdown_default_hours": hours,
        "shutdown_default_mins": mins,
        "shutdown_default_secs": secs,
    })
    return {
        "status": "ok",
        "shutdown_mode": settings["shutdown_mode"],
        "hours": settings["shutdown_default_hours"],
        "mins": settings["shutdown_default_mins"],
        "secs": settings["shutdown_default_secs"],
    }


@app.post("/api/settings/copilot-defaults")
def set_controlpilot_copilot_defaults(payload: ControlPilotCopilotDefaultsRequest):
    settings = _merge_controlpilot_settings({"copilot_allow_all_urls": bool(payload.allow_all_urls)})
    return {"status": "ok", "allow_all_urls": settings["copilot_allow_all_urls"]}


@app.post("/api/settings/jupyter")
def set_controlpilot_jupyter_settings(payload: ControlPilotJupyterSettingsRequest):
    token = None if payload.token is None else str(payload.token).strip()
    if token == SECRET_MASK:
        token = None  # the mask is never a token: keep the saved one
    allow_origin_pat = str(payload.allow_origin_pat or "").strip()
    updates = {"JUPYTER_ALLOW_ORIGIN_PAT": allow_origin_pat or None}
    if token is not None:
        updates["JUPYTER_TOKEN"] = token or None
    _write_secrets_env_vars(updates)
    try:
        _run_supervisorctl("restart", "jupyter", timeout=30)
    except HTTPException:
        raise
    except Exception:
        logger.exception("Failed to restart jupyter via supervisorctl")
        raise HTTPException(status_code=500, detail="Failed to restart Jupyter")
    return {
        "status": "ok",
        "jupyter_token_set": bool(_read_secret_env_var("JUPYTER_TOKEN")),
        "jupyter_allow_origin_pat": _read_secret_env_var("JUPYTER_ALLOW_ORIGIN_PAT"),
    }


@app.post("/api/copilot/token")
def set_copilot_token(payload: dict):
    token = None
    if isinstance(payload, dict):
        token = payload.get("token")
    if token is None:
        raise HTTPException(status_code=422, detail="token is required")
    token = str(token).strip()
    if token == SECRET_MASK:
        return {"status": "ok", "set": bool(_read_secret_env_var("COPILOT_GITHUB_TOKEN"))}
    _write_secrets_env_vars({"COPILOT_GITHUB_TOKEN": token or None})
    return {"status": "ok", "set": bool(token)}


@app.post("/api/settings/copilot/restart")
def restart_copilot_sidecar():
    try:
        _run_supervisorctl("restart", "copilot", timeout=30)
    except HTTPException:
        raise
    except Exception:
        logger.exception("Failed to restart copilot via supervisorctl")
        raise HTTPException(status_code=500, detail="Failed to restart Copilot sidecar")
    return {"status": "ok"}


def _run_cmd_capture(cmd: list[str], timeout: int = 30) -> str:
    try:
        result = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as e:
        raise RuntimeError(f"Timeout running command: {' '.join(cmd)}") from e
    except FileNotFoundError as e:
        raise RuntimeError(f"Command not found: {cmd[0]}") from e
    out = (result.stdout or "").strip()
    if result.returncode != 0:
        raise RuntimeError(out or f"Command failed ({result.returncode}): {' '.join(cmd)}")
    return out


def _run_supervisorctl(action: str, name: Optional[str] = None, *, timeout: int = 20) -> str:
    if not SUPERVISORCTL:
        raise HTTPException(status_code=500, detail="supervisorctl not found")
    safe_action = _SUPERVISOR_ACTIONS.get(action)
    if safe_action is None:
        raise HTTPException(status_code=400, detail="Invalid supervisor action")
    cmd = [SUPERVISORCTL, safe_action]
    if name:
        safe_name = _SUPERVISOR_SERVICE_NAMES.get(name)
        if safe_name is None:
            raise HTTPException(status_code=400, detail="Invalid supervisor service")
        cmd.append(safe_name)
    return _run_cmd_capture(cmd, timeout=timeout)


def _default_service_updates_config() -> dict:
    return {
        "enabled": False,
        "restart_after_update": True,
        "services": {
            "invoke": {"auto_update": False, "target_version": ""},
        },
    }


def _toml_quote(v: str) -> str:
    return '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'


def _service_updates_config_to_toml(cfg: dict) -> str:
    lines: list[str] = []
    lines.append(f"enabled = {'true' if bool(cfg.get('enabled', False)) else 'false'}")
    lines.append(f"restart_after_update = {'true' if bool(cfg.get('restart_after_update', True)) else 'false'}")
    services = cfg.get("services", {})
    if not isinstance(services, dict):
        services = {}
    for name in sorted(services.keys()):
        svc = services.get(name) or {}
        if not isinstance(svc, dict):
            continue
        lines.append("")
        lines.append(f"[services.{_toml_quote(name)}]")
        lines.append(f"auto_update = {'true' if bool(svc.get('auto_update', False)) else 'false'}")
        target_version = str(svc.get("target_version", "") or "").strip()
        target_ref = str(svc.get("target_ref", "") or "").strip()
        if target_version:
            lines.append(f"target_version = {_toml_quote(target_version)}")
        if target_ref:
            lines.append(f"target_ref = {_toml_quote(target_ref)}")
    lines.append("")
    return "\n".join(lines)


def _read_service_updates_config() -> dict:
    cfg = _default_service_updates_config()
    path = SERVICE_UPDATES_CONFIG_PATH
    if not path.exists():
        return cfg
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return cfg
    if isinstance(data, dict):
        cfg["enabled"] = bool(data.get("enabled", cfg["enabled"]))
        cfg["restart_after_update"] = bool(data.get("restart_after_update", cfg["restart_after_update"]))
        services = data.get("services")
        if isinstance(services, dict):
            for name, values in services.items():
                if not isinstance(values, dict):
                    continue
                bucket = cfg["services"].setdefault(name, {})
                bucket["auto_update"] = bool(values.get("auto_update", bucket.get("auto_update", False)))
                tv = values.get("target_version")
                tr = values.get("target_ref")
                if isinstance(tv, str):
                    bucket["target_version"] = tv.strip()
                if isinstance(tr, str):
                    bucket["target_ref"] = tr.strip()
    return cfg


def _write_service_updates_config(cfg: dict) -> None:
    SERVICE_UPDATES_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    SERVICE_UPDATES_CONFIG_PATH.write_text(_service_updates_config_to_toml(cfg), encoding="utf-8")


def _persist_service_update_desired_state(name: str, target: Optional[str]) -> None:
    spec = SERVICE_UPDATE_SPECS.get(name)
    if not spec:
        return
    cfg = _read_service_updates_config()
    cfg["enabled"] = True
    services = cfg.setdefault("services", {})
    bucket = services.setdefault(name, {})
    bucket["auto_update"] = True
    kind = spec.get("kind", "")
    resolved = (target or "").strip()
    if kind == "pip":
        bucket["target_version"] = resolved
        bucket.pop("target_ref", None)
    elif kind == "git":
        bucket["target_ref"] = resolved or str(bucket.get("target_ref", "") or "").strip()
        bucket.pop("target_version", None)
    _write_service_updates_config(cfg)


def _service_rollback_marker(name: str) -> Optional[str]:
    spec = SERVICE_UPDATE_SPECS.get(name)
    if not spec:
        return None
    kind = spec.get("kind", "")
    if kind == "pip":
        python_bin = spec.get("python_bin", "")
        package = spec.get("package", "")
        if not python_bin or not package:
            return None
        return _pip_installed_version(python_bin, package)
    if kind == "git":
        repo_dir = Path(spec.get("repo_dir", ""))
        if not repo_dir.exists():
            return None
        return _git_local_sha(repo_dir)
    return None


def _append_service_rollback_entry(
    name: str,
    state: str,
    target: Optional[str],
    rollback_before: Optional[str],
    rollback_after: Optional[str],
    error: Optional[str] = None,
    reason: str = "update",
) -> None:
    spec = SERVICE_UPDATE_SPECS.get(name, {})
    payload = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "service": name,
        "kind": spec.get("kind", "unknown"),
        "reason": reason,
        "state": state,
        "target": target,
        "before": rollback_before,
        "after": rollback_after,
    }
    if error:
        payload["error"] = str(error)
    SERVICE_UPDATES_ROLLBACK_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with SERVICE_UPDATES_ROLLBACK_LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(json.dumps(payload, ensure_ascii=True) + "\n")


def _pip_installed_version(python_bin: str, package: str) -> Optional[str]:
    if not Path(python_bin).exists():
        return None
    code = (
        "import importlib.metadata as m\n"
        f"print(m.version({package!r}))\n"
    )
    try:
        out = _run_cmd_capture([python_bin, "-c", code], timeout=12)
        return out.strip() or None
    except Exception:
        return None


def _pip_latest_version(python_bin: str, package: str) -> Optional[str]:
    if not Path(python_bin).exists():
        return None
    out = _run_cmd_capture([python_bin, "-m", "pip", "index", "versions", package], timeout=35)
    match = re.search(r"Available versions:\\s*(.+)", out)
    if not match:
        return None
    versions = [v.strip() for v in match.group(1).split(",") if v.strip()]
    return versions[0] if versions else None


def _git_local_sha(repo: Path) -> Optional[str]:
    try:
        return _run_cmd_capture(["git", "-C", str(repo), "rev-parse", "HEAD"], timeout=10)
    except Exception:
        return None


def _service_version_entry(name: str) -> ServiceVersionEntry:
    display = DISPLAY_NAMES.get(name, name)
    if name == "code-server":
        executable = code_server.binary(WORKSPACE_ROOT)
        detail = f"Optional workspace install: {code_server.VERSION}"
        if executable:
            detail = "Existing system installation" if executable == code_server.SYSTEM_BINARY else "Installed in workspace"
        return ServiceVersionEntry(
            name=name, display=display, source="optional", update_supported=False,
            installed=_installed_service_version({'kind': 'code-server', 'binary': str(executable)}) if executable else None,
            detail=detail,
        )
    spec = SERVICE_UPDATE_SPECS.get(name)
    if not spec:
        # Not updatable here; still show the version the image shipped (see _diagnostic_specs).
        image_spec = _diagnostic_specs.get(name, {})
        if image_spec.get("kind") == "build":
            revision = _build_identity()["revision"]
            installed = f"build {revision[:7]}" if revision else None
        else:
            installed = _installed_service_version(image_spec) if image_spec else None
        return ServiceVersionEntry(
            name=name,
            display=display,
            source="image",
            update_supported=False,
            installed=installed,
        )

    kind = spec.get("kind", "unknown")
    if kind == "pip":
        python_bin = spec.get("python_bin", "")
        package = spec.get("package", "")
        if not python_bin or not package:
            return ServiceVersionEntry(
                name=name,
                display=display,
                source="pip",
                update_supported=False,
                detail="Invalid update spec",
            )
        installed = _pip_installed_version(python_bin, package)
        latest = None
        detail = None
        try:
            latest = _pip_latest_version(python_bin, package)
        except Exception:
            logger.exception("Failed to check latest pip version for %s", name)
            detail = "Latest version check failed"
        update_available = bool(installed and latest and installed != latest)
        return ServiceVersionEntry(
            name=name,
            display=display,
            source="pip",
            update_supported=Path(python_bin).exists(),
            installed=installed,
            latest=latest,
            update_available=update_available,
            detail=detail,
        )

    if kind == "git":
        repo_dir = Path(spec.get("repo_dir", ""))
        if not repo_dir.exists():
            return ServiceVersionEntry(
                name=name,
                display=display,
                source="git",
                update_supported=False,
            )
        installed, commit = _git_release(repo_dir)
        return ServiceVersionEntry(
            name=name,
            display=display,
            source="git",
            update_supported=False,
            installed=installed,
            latest=None,
            update_available=False,
            commit=commit,
        )

    return ServiceVersionEntry(
        name=name,
        display=display,
        source=kind,
        update_supported=False,
        detail="Unknown update spec",
    )


def _service_update_commands(name: str, target_version: Optional[str]) -> tuple[list[list[str]], Optional[str]]:
    spec = SERVICE_UPDATE_SPECS.get(name)
    if not spec:
        raise RuntimeError("Updates are not supported for this service")
    kind = spec.get("kind", "unknown")

    if kind == "pip":
        python_bin = spec.get("python_bin", "")
        package = spec.get("package", "")
        if not python_bin or not package:
            raise RuntimeError("Invalid pip service update spec")
        resolved_target = (target_version or "").strip()
        if not resolved_target:
            info = _service_version_entry(name)
            resolved_target = (info.latest or "").strip()
        pkg_ref = f"{package}=={resolved_target}" if resolved_target else package
        return [[python_bin, "-m", "pip", "install", "--no-cache-dir", "--upgrade", pkg_ref]], resolved_target or None

    raise RuntimeError(f"Unsupported update kind: {kind}")


def _run_service_update_cmd(job: ServiceUpdateJob, cmd: list[str]) -> None:
    _update_service_update_job(job, f"$ {' '.join(cmd)}")
    try:
        result = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as e:
        raise RuntimeError(f"Update command timed out ({SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS}s): {' '.join(cmd)}") from e
    except FileNotFoundError as e:
        raise RuntimeError(f"Command not found: {cmd[0]}") from e
    except Exception as e:
        raise RuntimeError(f"Failed to run command {' '.join(cmd)}: {str(e)}") from e
    job.updated_at = time.time()
    for line in (result.stdout or "").splitlines():
        _update_service_update_job(job, line)
    if result.returncode != 0:
        raise RuntimeError(f"Command failed ({result.returncode}): {' '.join(cmd)}")


def _run_service_update_job(job: ServiceUpdateJob) -> None:
    rollback_logged = False
    try:
        job.rollback_before = _service_rollback_marker(job.name)
        commands, resolved_target = _service_update_commands(job.name, job.target_version)
        if resolved_target:
            job.target_version = resolved_target

        for cmd in commands:
            _run_service_update_cmd(job, cmd)

        cfg = _read_service_updates_config()
        restart_after_update = bool(cfg.get("restart_after_update", True))
        try:
            running = supervisor_status(job.name).running
        except Exception:
            running = False
        if running and restart_after_update and SUPERVISORCTL:
            _update_service_update_job(job, "Restarting service to apply update...")
            _run_service_update_cmd(job, [SUPERVISORCTL, "restart", job.name])

        current = _service_version_entry(job.name)
        job.installed_after = current.installed
        job.rollback_after = _service_rollback_marker(job.name)
        if current.installed:
            _update_service_update_job(job, f"Installed version: {current.installed}")

        _persist_service_update_desired_state(job.name, job.target_version)
        _append_service_rollback_entry(
            name=job.name,
            state="done",
            target=job.target_version,
            rollback_before=job.rollback_before,
            rollback_after=job.rollback_after,
        )
        rollback_logged = True
        job.state = "done"
        job.updated_at = time.time()
    except Exception as e:
        job.state = "error"
        job.error = str(e)
        if not job.rollback_after:
            job.rollback_after = _service_rollback_marker(job.name)
        if not rollback_logged:
            try:
                _append_service_rollback_entry(
                    name=job.name,
                    state="error",
                    target=job.target_version,
                    rollback_before=job.rollback_before,
                    rollback_after=job.rollback_after,
                    error=str(e),
                )
            except Exception:
                pass
        job.updated_at = time.time()
    finally:
        job.pid = None
        with _service_update_lock:
            _service_update_jobs[job.name] = job


def supervisor_status(name: str) -> ServiceEntry:
    if not SUPERVISORCTL:
        raise HTTPException(status_code=500, detail="supervisorctl not found")
    try:
        out = subprocess.check_output([SUPERVISORCTL, "status", name], text=True)
    except subprocess.CalledProcessError as e:
        out = e.output or ""
    # Expected format: "name                       RUNNING   pid ...\n"
    state_raw = service_registry.supervisor_state(name, out)
    state_upper = state_raw.upper()
    running = state_upper in ("RUNNING",)
    display = DISPLAY_NAMES.get(name, name)
    return ServiceEntry(
        name=name,
        display=display,
        state=state_upper,
        state_raw=state_raw,
        running=running,
        installed=name != "code-server" or code_server.binary(WORKSPACE_ROOT) is not None,
        autostart=_read_service_autostart(name),
        definition=service_registry.public_definition(name),
    )


def _supervisor_config_path() -> Optional[Path]:
    candidates: list[Path] = []
    env_path = os.environ.get("SUPERVISOR_CONFIG_PATH", "").strip()
    if env_path:
        candidates.append(Path(env_path))
    candidates.extend(
        [
            Path("/etc/supervisor/supervisord.conf"),
            Path("/opt/pilot/supervisor/supervisord.conf"),
            Path(__file__).resolve().parents[2] / "supervisor" / "supervisord.conf",
        ]
    )
    for path in candidates:
        try:
            if path.exists():
                return path
        except Exception:
            continue
    return None


def _read_service_autostart(name: str) -> Optional[bool]:
    if name == "code-server" and not code_server.binary(WORKSPACE_ROOT):
        return False
    try:
        if SERVICE_AUTOSTART_CONFIG_PATH.exists():
            with SERVICE_AUTOSTART_CONFIG_PATH.open("rb") as f:
                data = tomllib.load(f)
            svc = (data.get("services") or {}).get(name, {})
            if isinstance(svc, dict) and "autostart" in svc:
                return bool(svc.get("autostart"))
    except Exception:
        pass

    conf_path = _supervisor_config_path()
    if not conf_path:
        return None
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str  # preserve option case
    try:
        parser.read(conf_path)
    except Exception:
        return None
    section = f"program:{name}"
    if not parser.has_section(section):
        return None
    if not parser.has_option(section, "autostart"):
        return None
    try:
        return parser.getboolean(section, "autostart")
    except Exception:
        raw = parser.get(section, "autostart", fallback="").strip().lower()
        if raw in ("true", "1", "yes", "on"):
            return True
        if raw in ("false", "0", "no", "off"):
            return False
        return None


def _set_service_autostart(name: str, enabled: bool) -> Optional[bool]:
    persisted: dict = {"services": {}}
    try:
        if SERVICE_AUTOSTART_CONFIG_PATH.exists():
            with SERVICE_AUTOSTART_CONFIG_PATH.open("rb") as f:
                existing = tomllib.load(f)
            if isinstance(existing, dict):
                persisted["services"] = dict(existing.get("services") or {})
    except Exception:
        persisted = {"services": {}}

    bucket = persisted["services"].get(name)
    if not isinstance(bucket, dict):
        bucket = {}
    bucket["autostart"] = bool(enabled)
    persisted["services"][name] = bucket

    lines = ["[services]"]
    for svc_name in SERVICES:
        svc_bucket = persisted["services"].get(svc_name)
        if not isinstance(svc_bucket, dict):
            continue
        autostart_value = "true" if bool(svc_bucket.get("autostart", True)) else "false"
        lines.append(f'["services"."{svc_name}"]')
        lines.append(f"autostart = {autostart_value}")
        lines.append("")
    SERVICE_AUTOSTART_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    try:
        SERVICE_AUTOSTART_CONFIG_PATH.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
    except Exception:
        logger.exception("Failed to write service autostart config")
        raise HTTPException(status_code=500, detail="Failed to write autostart config")

    conf_path = _supervisor_config_path()
    if not conf_path:
        raise HTTPException(status_code=500, detail="Supervisor config not found")
    parser = configparser.ConfigParser(interpolation=None)
    parser.optionxform = str
    try:
        parser.read(conf_path)
    except Exception:
        logger.exception("Failed to read supervisor config")
        raise HTTPException(status_code=500, detail="Failed to read supervisor config")

    section = f"program:{name}"
    if not parser.has_section(section):
        raise HTTPException(status_code=404, detail=f"Service section not found in supervisor config: {name}")
    parser.set(section, "autostart", "true" if enabled else "false")

    try:
        with conf_path.open("w", encoding="utf-8") as f:
            parser.write(f)
    except Exception:
        logger.exception("Failed to write supervisor config")
        raise HTTPException(status_code=500, detail="Failed to write supervisor config")

    # Best effort: ask supervisor to re-read changed config.
    try:
        _run_supervisorctl("reread", timeout=20)
    except Exception:
        # Autostart flag is primarily for next boot; ignore reread failures.
        pass
    return _read_service_autostart(name)


@app.get("/api/services", response_model=List[ServiceEntry])
def list_services():
    entries = []
    for svc in SERVICES:
        entries.append(supervisor_status(svc))
    return entries


@app.get("/api/services/versions", response_model=List[ServiceVersionEntry])
def list_service_versions():
    entries: list[ServiceVersionEntry] = []
    for svc in SERVICES:
        entries.append(_service_version_entry(svc))
    return entries


@app.post("/api/services/{name}/{action}")
def control_service(name: str, action: str):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    if action not in ("start", "stop", "restart"):
        raise HTTPException(status_code=400, detail="Bad action")
    if name == "code-server" and action != "stop" and not code_server.binary(WORKSPACE_ROOT):
        raise HTTPException(status_code=409, detail="Install VS Code Server from Services first")
    try:
        _run_supervisorctl(action, name, timeout=30)
        return {"status": "ok"}
    except HTTPException:
        raise
    except Exception:
        logger.exception("Failed to %s service %s via supervisorctl", action, name)
        raise HTTPException(status_code=500, detail=f"Failed to {action} service")


def _run_code_server_install(job: ServiceUpdateJob) -> None:
    try:
        job.installed_after = code_server.install(
            WORKSPACE_ROOT, lambda line: _update_service_update_job(job, line))
        job.state = "done"
    except Exception as exc:
        # Network errors can contain signed download URLs; expose only our own
        # bounded messages, never third-party exception strings.
        job.error = str(exc) if isinstance(exc, code_server.InstallError) else "Installation failed. Check connectivity and free workspace space, then retry."
        job.state = "error"
    finally:
        job.updated_at = time.time()


@app.post("/api/services/{name}/install/start")
def service_install_start(name: str):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    if name != "code-server":
        raise HTTPException(status_code=400, detail="Installation is not supported for this service")
    _cleanup_service_update_jobs()
    with _service_update_lock:
        existing = _service_update_jobs.get(name)
        if existing and existing.state == "running":
            return _service_update_job_to_dict(existing)
        if code_server.binary(WORKSPACE_ROOT):
            return {"name": name, "operation": "install", "state": "done", "last_line": "Already installed"}
        job = ServiceUpdateJob(name=name, operation="install", target_version=code_server.VERSION)
        _service_update_jobs[name] = job
        try:
            threading.Thread(target=_run_code_server_install, args=(job,), daemon=True).start()
        except RuntimeError:
            job.state = "error"
            job.error = "Could not start installation. Retry from Services."
        return _service_update_job_to_dict(job)


@app.post("/api/services/{name}/update/start")
def service_update_start(name: str, payload: Optional[ServiceUpdateStartRequest] = None):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    if name not in SERVICE_UPDATE_SPECS:
        raise HTTPException(status_code=400, detail="Updates are not supported for this service")
    spec = SERVICE_UPDATE_SPECS.get(name) or {}
    if spec.get("kind") == "git":
        raise HTTPException(status_code=400, detail="This service is managed by the image build; rebuild to update it")

    _cleanup_service_update_jobs()
    target_version = (payload.target_version if payload else None) or None
    target_version = target_version.strip() if isinstance(target_version, str) else None
    if not target_version:
        cfg = _read_service_updates_config()
        svc_cfg = (cfg.get("services") or {}).get(name, {})
        if isinstance(svc_cfg, dict):
            spec = SERVICE_UPDATE_SPECS.get(name, {})
            kind = spec.get("kind", "")
            if kind == "pip":
                tv = svc_cfg.get("target_version")
                if isinstance(tv, str) and tv.strip():
                    target_version = tv.strip()
            elif kind == "git":
                tr = svc_cfg.get("target_ref")
                if isinstance(tr, str) and tr.strip():
                    target_version = tr.strip()

    with _service_update_lock:
        existing = _service_update_jobs.get(name)
        if existing and existing.state == "running":
            return _service_update_job_to_dict(existing)
        before = _service_version_entry(name).installed
        job = ServiceUpdateJob(name=name, target_version=target_version, installed_before=before)
        _service_update_jobs[name] = job

    threading.Thread(target=_run_service_update_job, args=(job,), daemon=True).start()
    return _service_update_job_to_dict(job)


@app.get("/api/services/{name}/update/status")
def service_update_status(name: str):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    _cleanup_service_update_jobs()
    with _service_update_lock:
        job = _service_update_jobs.get(name)
        if not job:
            return {"name": name, "state": "idle"}
        return _service_update_job_to_dict(job)


@app.post("/api/services/{name}/settings/autostart")
def service_autostart(name: str, payload: ServiceAutostartRequest):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    if name == "code-server" and payload.enabled and not code_server.binary(WORKSPACE_ROOT):
        raise HTTPException(status_code=409, detail="Install VS Code Server before enabling auto-start")
    autostart = _set_service_autostart(name, bool(payload.enabled))
    return {"status": "ok", "name": name, "autostart": autostart}


@app.get("/api/services/{name}/log")
def service_log(name: str, lines: int = 100):
    if name not in SERVICE_LOGS:
        raise HTTPException(status_code=404, detail="Unknown service")
    out_log, err_log = SERVICE_LOGS[name]
    out_path = Path(out_log)
    err_path = Path(err_log)
    candidates = [p for p in (out_path, err_path) if p.exists()]
    if not candidates:
        raise HTTPException(status_code=404, detail="Log not found")
    if len(candidates) == 2:
        try:
            if err_path.stat().st_size == 0 and out_path.stat().st_size > 0:
                path = out_path
            else:
                path = max(candidates, key=lambda p: p.stat().st_mtime)
        except Exception:
            path = err_path if err_path.exists() else out_path
    else:
        path = candidates[0]
    try:
        content = subprocess.check_output(["tail", "-n", str(lines), str(path)], text=True)
    except subprocess.CalledProcessError:
        try:
            file_lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
            content = "\n".join(file_lines[-lines:]) + "\n"
        except Exception:
            content = path.read_text()[-5000:]
    return {"log": content, "path": str(path)}


@app.get("/api/tensorboard/status")
def tensorboard_status():
    registered = sorted(TENSORBOARD_ROOT.glob("diffpipe-run-*"))
    registered = [p for p in registered if p.is_symlink() and
                  p.resolve().is_relative_to((WORKSPACE_ROOT / "outputs").resolve())]
    roots = {
        "diffpipe": [DIFFPIPE_LOGDIR, *registered],
        "trainpilot": [TRAINPILOT_TENSORBOARD_PATH],
        "kohya": [KOHYA_TENSORBOARD_PATH],
        "ai-toolkit": [AI_TOOLKIT_TENSORBOARD_PATH],
    }
    sources = {}
    for source, paths in roots.items():
        # Legacy Kohya logs may live anywhere under outputs. Exclude other trainers.
        excluded = [p for owner, entries in roots.items() if owner != source
                    for p in entries if any(p.resolve().is_relative_to(root.resolve())
                                            for root in paths)]
        sources[source] = _tensorboard_source_status(source, paths, excluded=excluded)
    try:
        response = httpx.get(f"http://127.0.0.1:{TENSORBOARD_PORT}/data/runs", timeout=2,
                             follow_redirects=False)
        response.raise_for_status()
        loaded = response.json()
        reachable = isinstance(loaded, list) and all(isinstance(r, str) for r in loaded)
    except (httpx.HTTPError, ValueError):
        loaded, reachable = [], False
    try:
        state = supervisor_status("diffpipe").state.upper()
    except (HTTPException, OSError):
        state = "UNKNOWN"
    can_start = not reachable and state in {"STOPPED", "EXITED", "FATAL"} and not os.environ.get("DIFFPIPE_CONFIG")
    for source in sources.values():
        for run in source["runs"]:
            run["loaded"] = reachable and run["name"] in loaded
    return {"port": TENSORBOARD_PORT, "sources": sources,
            "server": {"reachable": reachable, "service_state": state, "can_start": can_start,
                       "reason": "Server reachable" if reachable else
                       ("Server stopped" if can_start else "TensorBoard is not reachable.")}}


@app.post("/api/tensorboard/start")
def start_tensorboard():
    if os.environ.get("DIFFPIPE_CONFIG"):
        raise HTTPException(status_code=409, detail="DiffPipe is configured to train on start. Start it from Services.")
    state = supervisor_status("diffpipe").state.upper()
    if state not in {"STOPPED", "EXITED", "FATAL"}:
        raise HTTPException(status_code=409, detail="DiffPipe is already running or changing state. Check its logs.")
    _run_supervisorctl("start", "diffpipe")
    return {"status": "starting"}


@app.post("/api/shutdown/schedule")
def schedule_shutdown_endpoint(request: shutdown_service.ShutdownRequest):
    """Schedule a shutdown"""
    shutdown_service.schedule_shutdown(request)
    return {"status": "scheduled", "message": f"Shutdown scheduled in {request.value} {request.unit}"}


@app.post("/api/shutdown/cancel")
def cancel_shutdown_endpoint():
    """Cancel the scheduled shutdown"""
    shutdown_service.cancel_shutdown()
    return {"status": "cancelled", "message": "Shutdown cancelled"}


@app.get("/api/shutdown/status", response_model=shutdown_service.ShutdownStatus)
def shutdown_status_endpoint():
    """Get the current shutdown status"""
    return shutdown_service.get_shutdown_status()


def get_meminfo():
    meminfo = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                key, val = line.split(":", 1)
                meminfo[key.strip()] = int(val.strip().split()[0]) * 1024
    except FileNotFoundError:
        pass
    total = meminfo.get("MemTotal", 0)
    free = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
    used = max(total - free, 0)
    return total, used, free


# --- tiny cache at module scope (top-level) ---
_WS_DU_CACHE = {"ts": 0.0, "val": None}
_WS_DU_CACHE_SECONDS = int(os.environ.get("WORKSPACE_DU_CACHE_SECONDS", "30"))
_WS_DU_TIMEOUT_SECONDS = float(os.environ.get("WORKSPACE_DU_TIMEOUT_SECONDS", "2.5"))


def _du_bytes(path: str) -> int:
    """
    Fast-ish: try GNU du first, then BusyBox-ish du, then a slow Python fallback.
    Returns total apparent bytes under `path`.
    """
    # Try GNU coreutils: du -sb
    for cmd in (["du", "-sb", path], ["du", "-sB1", path]):
        try:
            p = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                check=True,
                timeout=_WS_DU_TIMEOUT_SECONDS,
            )
            # output: "<bytes>\t<path>"
            tok = (p.stdout.strip().split() or ["0"])[0]
            return int(tok)
        except Exception:
            pass

    # Avoid Python os.walk fallback here: it can lock up telemetry on very large workspaces.
    raise RuntimeError("du failed or timed out")


def workspace_data_used_bytes(path: str) -> Optional[int]:
    """
    Cached du result to keep /api/telemetry from turning into a space heater.
    """
    now = time.time()
    if _WS_DU_CACHE["val"] is not None and (now - _WS_DU_CACHE["ts"]) < _WS_DU_CACHE_SECONDS:
        return int(_WS_DU_CACHE["val"])
    try:
        val = _du_bytes(path)
        _WS_DU_CACHE["ts"] = now
        _WS_DU_CACHE["val"] = val
        return int(val)
    except Exception:
        # Preserve an unavailable measurement instead of reporting an empty workspace.
        if _WS_DU_CACHE["val"] is not None:
            return int(_WS_DU_CACHE["val"])
        return None

def disk_usage(path: str) -> DiskUsage:
    # Ask df about the path itself. This preserves a distinct /workspace
    # network/volume mount instead of resolving it to the container root.
    try:
        out = subprocess.check_output(["df", "-kP", path], text=True).strip().splitlines()
        if len(out) >= 2:
            parts = out[1].split()
            size = int(parts[1]) * 1024
            used = int(parts[2]) * 1024
            free = int(parts[3]) * 1024
            pct = int((used / size) * 100) if size else 0
            return DiskUsage(mount=path, total=size, used=used, free=free, pct=pct, alert=pct >= 80)
    except Exception:
        pass
    st = shutil.disk_usage(path)
    pct = int((st.used / st.total) * 100) if st.total else 0
    return DiskUsage(mount=path, total=st.total, used=st.used, free=st.free, pct=pct, alert=pct >= 80)


def get_gpus() -> List[GPUInfo]:
    gpus: List[GPUInfo] = []

    def _parse_metric(value: str) -> Optional[int]:
        s = (value or "").strip()
        if not s or s.lower() in {"n/a", "[n/a]", "not supported", "[not supported]"}:
            return None
        m = re.search(r"-?\d+", s)
        if not m:
            return None
        try:
            return int(m.group(0))
        except Exception:
            return None

    candidates = [
        shutil.which("nvidia-smi"),
        "/usr/bin/nvidia-smi",
        "/usr/local/bin/nvidia-smi",
    ]
    candidates = [c for c in candidates if c]
    for exe in candidates:
        try:
            out = subprocess.check_output(
                [
                    exe,
                    "--query-gpu=index,name,utilization.gpu,utilization.memory,memory.used,memory.total",
                    "--format=csv,noheader,nounits",
                ],
                text=True,
            )
            for line in out.strip().splitlines():
                parts = [p.strip() for p in line.split(",")]
                if len(parts) >= 6:
                    index = _parse_metric(parts[0])
                    util_gpu = _parse_metric(parts[2])
                    util_mem = _parse_metric(parts[3])
                    mem_used_mb = _parse_metric(parts[4])
                    mem_total_mb = _parse_metric(parts[5])
                    if index is None:
                        continue

                    # Some drivers/backends report 0 or N/A for GPU util while memory util is available.
                    util = util_gpu if util_gpu is not None else util_mem
                    if (util is None or util <= 0) and util_mem is not None and util_mem > 0:
                        util = util_mem
                    if util is None:
                        util = 0

                    gpus.append(
                        GPUInfo(
                            index=index,
                            name=parts[1],
                            util=max(0, min(100, util)),
                            mem_used=max(0, mem_used_mb or 0) * 1024 * 1024,
                            mem_total=max(0, mem_total_mb or 0) * 1024 * 1024,
                        )
                    )
            if gpus:
                break
        except Exception:
            continue
    return gpus


_telemetry_history_lock = threading.Lock()
_telemetry_history_points: deque[dict] = deque()
_telemetry_history_started = False
_telemetry_history_file = CONFIG_DIR / "telemetry_history.jsonl"
_telemetry_history_sample_seconds = max(5, int(os.environ.get("TELEMETRY_HISTORY_SAMPLE_SECONDS", "30")))
_telemetry_history_max_seconds = max(60, int(os.environ.get("TELEMETRY_HISTORY_MAX_SECONDS", str(24 * 3600))))
_telemetry_history_last_compact_ts = 0.0
_telemetry_history_compact_interval_seconds = max(
    60, int(os.environ.get("TELEMETRY_HISTORY_COMPACT_SECONDS", "600"))
)


def _cpu_pct_from_load(load_avg: List[float], cpu_count: int) -> int:
    if not cpu_count:
        return 0
    try:
        return int(min(100, max(0, round(((load_avg[0] if load_avg else 0.0) / cpu_count) * 100))))
    except Exception:
        return 0


def _telemetry_history_prune(now: float) -> bool:
    changed = False
    cutoff = now - float(_telemetry_history_max_seconds)
    while _telemetry_history_points and float(_telemetry_history_points[0].get("ts", 0.0)) < cutoff:
        _telemetry_history_points.popleft()
        changed = True
    return changed


def _telemetry_history_load_from_disk() -> None:
    if not _telemetry_history_file.exists():
        return
    try:
        now = time.time()
        points: list[dict] = []
        for raw in _telemetry_history_file.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if not isinstance(obj, dict) or "ts" not in obj:
                continue
            try:
                ts = float(obj["ts"])
            except Exception:
                continue
            if ts < (now - float(_telemetry_history_max_seconds)):
                continue
            points.append(obj)
        points.sort(key=lambda p: float(p.get("ts", 0.0)))
        with _telemetry_history_lock:
            _telemetry_history_points.clear()
            _telemetry_history_points.extend(points)
            _telemetry_history_prune(now)
    except Exception:
        # Best-effort: ignore corrupt history files.
        return


def _telemetry_history_write_all() -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    tmp = _telemetry_history_file.with_suffix(".jsonl.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        for p in _telemetry_history_points:
            try:
                f.write(json.dumps(p, separators=(",", ":"), ensure_ascii=False) + "\n")
            except Exception:
                continue
    tmp.replace(_telemetry_history_file)


def _telemetry_history_append(point: dict) -> None:
    global _telemetry_history_last_compact_ts
    now = time.time()
    with _telemetry_history_lock:
        _telemetry_history_points.append(point)
        pruned = _telemetry_history_prune(now)
        do_compact = pruned or (now - _telemetry_history_last_compact_ts) >= _telemetry_history_compact_interval_seconds

        # Append first for durability; compact (rewrite) periodically.
        try:
            CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            with _telemetry_history_file.open("a", encoding="utf-8") as f:
                f.write(json.dumps(point, separators=(",", ":"), ensure_ascii=False) + "\n")
        except Exception:
            pass

        if do_compact:
            try:
                _telemetry_history_write_all()
                _telemetry_history_last_compact_ts = now
            except Exception:
                pass


def _collect_cpu_gpu_history_point() -> dict:
    ts = time.time()
    load_avg = list(os.getloadavg()) if hasattr(os, "getloadavg") else [0.0, 0.0, 0.0]
    cpu_count = os.cpu_count() or 1
    cpu_pct = _cpu_pct_from_load(load_avg, cpu_count)

    gpus = []
    for g in get_gpus():
        mem_pct = int(min(100, max(0, round((g.mem_used / g.mem_total) * 100)))) if g.mem_total else 0
        gpus.append(
            {
                "index": g.index,
                "name": g.name,
                "util": g.util if g.util is not None else 0,
                "mem_used": g.mem_used if g.mem_used is not None else 0,
                "mem_total": g.mem_total if g.mem_total is not None else 0,
                "mem_pct": mem_pct,
            }
        )
    return {
        "ts": ts,
        "cpu": {"load_avg": load_avg, "cpu_count": cpu_count, "pct": cpu_pct},
        "gpus": gpus,
    }


def _telemetry_history_sampler() -> None:
    # Load once, then sample forever (best-effort).
    _telemetry_history_load_from_disk()
    next_ts = time.time()
    while True:
        now = time.time()
        if now < next_ts:
            time.sleep(min(1.0, next_ts - now))
            continue
        next_ts = now + float(_telemetry_history_sample_seconds)
        try:
            point = _collect_cpu_gpu_history_point()
            _telemetry_history_append(point)
        except Exception:
            # Never kill the sampler.
            continue


@app.on_event("startup")
def _start_telemetry_history() -> None:
    global _telemetry_history_started
    if _telemetry_history_started:
        return
    _telemetry_history_started = True
    t = threading.Thread(target=_telemetry_history_sampler, daemon=True)
    t.start()


@app.get("/api/telemetry", response_model=Telemetry)
def telemetry():
    host = os.environ.get("RUNPOD_POD_ID") or os.environ.get("RUNPOD_HOST_ID") or os.uname().nodename

    # Container uptime: derive from host uptime minus PID 1 start time
    uptime_seconds = 0.0
    try:
        with open("/proc/uptime") as f:
            host_uptime = float(f.read().split()[0])
        with open("/proc/1/stat") as f:
            stat = f.read().split()
            start_ticks = float(stat[21])
        hz = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
        start_secs = start_ticks / hz
        uptime_seconds = max(host_uptime - start_secs, 0.0)
    except Exception:
        uptime_seconds = 0.0

    load_avg = list(os.getloadavg()) if hasattr(os, "getloadavg") else [0.0, 0.0, 0.0]
    cpu_count = os.cpu_count() or 1

    # Try cgroup (container) memory first
    mem_total = mem_used = mem_free = 0
    cgroup_cur = Path("/sys/fs/cgroup/memory.current")
    cgroup_max = Path("/sys/fs/cgroup/memory.max")
    if cgroup_cur.exists():
        try:
            mem_used = int(cgroup_cur.read_text().strip())
            max_txt = cgroup_max.read_text().strip() if cgroup_max.exists() else "max"
            if max_txt != "max":
                mem_total = int(max_txt)
            else:
                mem_total, _, _ = get_meminfo()
            mem_free = max(mem_total - mem_used, 0)
        except Exception:
            mem_total, mem_used, mem_free = get_meminfo()
    else:
        mem_total, mem_used, mem_free = get_meminfo()

    root_du = disk_usage("/")
    disks = [root_du]

    # Read the mount itself; shared filesystem totals are filtered below.
    try:
        WORKSPACE_ROOT.mkdir(parents=True, exist_ok=True)
        disks.append(disk_usage(str(WORKSPACE_ROOT)))
    except Exception:
        disks.append(
            DiskUsage(
                mount=str(WORKSPACE_ROOT),
                total=None,
                used=None,
                free=None,
                pct=None,
                alert=False,
            )
        )


    # NEW: how much data is actually stored under /workspace (du), cached
    ws_path = str(WORKSPACE_ROOT)
    try:
        ws_data_used = workspace_data_used_bytes(ws_path)
    except Exception:
        ws_data_used = None

    disks[-1] = DiskUsage(**workspace_capacity(ws_path, disks[-1].model_dump(), ws_data_used))

    gpus = get_gpus()
    return Telemetry(
        host=host,
        uptime_seconds=uptime_seconds,
        load_avg=load_avg,
        cpu_count=cpu_count,
        mem_total=mem_total,
        mem_used=mem_used,
        mem_free=mem_free,
        disks=disks,
        gpus=gpus,
        workspace_data_used_bytes=ws_data_used,  # <-- NEW
    )


@app.get("/api/telemetry/history")
def telemetry_history(max_seconds: int = 0):
    """
    Time-series telemetry for charts (backend-retained).

    - Retention is capped by TELEMETRY_HISTORY_MAX_SECONDS (default 24h).
    - Default response returns *all retained points* (so the UI can choose the window based on availability).
    - Use `max_seconds` to request only the last N seconds.
    """
    now = time.time()
    with _telemetry_history_lock:
        _telemetry_history_prune(now)
        pts = list(_telemetry_history_points)

    if not pts:
        return {
            "sample_seconds": _telemetry_history_sample_seconds,
            "retention_seconds": _telemetry_history_max_seconds,
            "available_seconds": 0,
            "from_ts": None,
            "to_ts": None,
            "points": [],
        }

    to_ts = float(pts[-1].get("ts", now))
    if max_seconds and max_seconds > 0:
        cutoff = to_ts - float(max_seconds)
        pts = [p for p in pts if float(p.get("ts", 0.0)) >= cutoff]

    from_ts = float(pts[0].get("ts", to_ts))
    return {
        "sample_seconds": _telemetry_history_sample_seconds,
        "retention_seconds": _telemetry_history_max_seconds,
        "available_seconds": max(0.0, to_ts - from_ts),
        "from_ts": from_ts,
        "to_ts": to_ts,
        "points": pts,
    }


# ---------------- TrainPilot (web) ----------------
class TrainPilotRequest(BaseModel):
    dataset_name: str
    output_name: str
    profile: str = "regular"
    toml_path: str = ""


class TrainPilotMoveRequest(BaseModel):
    run_id: str


def _tp_output_artifacts(output_dir: Path) -> list[Path]:
    output_root = _safe_output_path(_OUTPUT_ROOT)
    selected_name = output_dir.name
    try:
        output_entries = sorted(os.scandir(output_root), key=lambda entry: entry.name.lower())
    except OSError:
        return []
    for output_entry in output_entries:
        if output_entry.name != selected_name:
            continue
        if output_entry.is_symlink() or not output_entry.is_dir(follow_symlinks=False):
            return []
        try:
            artifact_entries = sorted(os.scandir(output_entry.path), key=lambda entry: entry.name.lower())
        except OSError:
            return []
        artifacts = []
        for artifact_entry in artifact_entries:
            if not artifact_entry.name.endswith(".safetensors"):
                continue
            if artifact_entry.is_symlink() or not artifact_entry.is_file(follow_symlinks=False):
                continue
            try:
                artifacts.append(_safe_output_path(Path(artifact_entry.path)))
            except HTTPException:
                continue
        return artifacts
    return []


def _tp_lora_artifacts() -> list[Path]:
    if _tp_exit_code != 0 or not _tp_output_dir:
        return []
    artifacts = []
    for safe_candidate in _tp_output_artifacts(_tp_output_dir):
        try:
            stat_result = safe_candidate.stat()
        except OSError:
            continue
        signature = (stat_result.st_size, stat_result.st_mtime_ns)
        if _tp_output_baseline.get(safe_candidate.name) != signature:
            artifacts.append(safe_candidate)
    return sorted(artifacts, key=lambda path: path.name.lower())


def _tp_reader(proc: subprocess.Popen):
    global _tp_proc
    global _tp_exit_code
    for raw in iter(proc.stdout.readline, b""):
        try:
            line = raw.decode("utf-8", errors="replace")
        except Exception:
            line = str(raw)
        with _tp_lock:
            if _tp_proc is proc:
                _tp_logs.append(line.rstrip("\n"))
    proc.stdout.close()
    exit_code = proc.wait()
    with _tp_lock:
        if _tp_proc is proc:
            _tp_exit_code = exit_code
            _tp_run_details["finished_at"] = datetime.now(timezone.utc).isoformat()
            _tp_proc = None


def _ensure_trainpilot_toml() -> Path:
    TRAINPILOT_PERSISTENT_TOML.parent.mkdir(parents=True, exist_ok=True)
    if TRAINPILOT_PERSISTENT_TOML.exists():
        return TRAINPILOT_PERSISTENT_TOML
    if TRAINPILOT_BUNDLED_TOML.exists():
        shutil.copy2(TRAINPILOT_BUNDLED_TOML, TRAINPILOT_PERSISTENT_TOML)
        return TRAINPILOT_PERSISTENT_TOML
    raise HTTPException(status_code=500, detail="Bundled TrainPilot TOML not found")


def _resolve_trainpilot_toml_path(raw_path: str = "") -> Path:
    raw = (raw_path or "").strip()
    if not raw:
        return _ensure_trainpilot_toml()
    candidate = Path(os.path.expandvars(os.path.expanduser(raw)))
    if candidate == TRAINPILOT_BUNDLED_TOML:
        candidate = _ensure_trainpilot_toml()
    elif not candidate.is_absolute():
        candidate = WORKSPACE_ROOT / candidate
    candidate = _resolve_under_root(WORKSPACE_ROOT, candidate)
    if candidate.suffix.lower() != ".toml":
        raise HTTPException(status_code=400, detail="TrainPilot config must be a TOML file")
    return candidate


@app.post("/api/trainpilot/start")
def trainpilot_start(req: TrainPilotRequest):
    if not gpu_guard.LAUNCH_LOCK.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="Another GPU job is starting")
    try:
        blockers = gpu_guard.managed_conflicts()
        if blockers:
            raise HTTPException(status_code=409, detail=" ".join(blockers))
        if not _tp_lock.acquire(blocking=False):
            raise HTTPException(status_code=409, detail="TrainPilot is busy")
        try:
            return _trainpilot_start(req)
        finally:
            _tp_lock.release()
    finally:
        gpu_guard.LAUNCH_LOCK.release()


def _trainpilot_start(req: TrainPilotRequest):
    global _tp_proc
    global _tp_output_dir
    global _tp_run_id
    global _tp_exit_code
    global _tp_output_baseline
    global _tp_moved_run_id
    if _tp_proc and _tp_proc.poll() is None:
        raise HTTPException(status_code=400, detail="TrainPilot already running")
    if not TRAINPILOT_BIN.exists():
        raise HTTPException(status_code=500, detail=f"TrainPilot script not found at {TRAINPILOT_BIN}")
    if not os.access(TRAINPILOT_BIN, os.X_OK):
        raise HTTPException(status_code=500, detail=f"TrainPilot script not executable: {TRAINPILOT_BIN}")
    ds_raw = req.dataset_name.strip()
    if not ds_raw:
        raise HTTPException(status_code=400, detail="dataset_name is required")
    ds_name = _clean_name(PurePosixPath(ds_raw.replace("\\", "/")).name)
    out_name = _clean_name(req.output_name.strip() or ds_name)
    output_dir = _resolve_under_root(WORKSPACE_ROOT / "outputs", WORKSPACE_ROOT / "outputs" / out_name)
    output_baseline = {}
    for safe_candidate in _tp_output_artifacts(output_dir):
        try:
            stat_result = safe_candidate.stat()
        except OSError:
            continue
        output_baseline[safe_candidate.name] = (stat_result.st_size, stat_result.st_mtime_ns)
    profile = req.profile.strip() or "regular"
    if profile not in ("quick_test", "regular", "high_quality"):
        raise HTTPException(status_code=400, detail="Invalid profile")
    toml_path = _resolve_trainpilot_toml_path(req.toml_path)
    if not toml_path.exists():
        raise HTTPException(status_code=400, detail="TOML not found")
    
    # Add debugging info to logs
    _tp_logs.append(f"=== Starting TrainPilot at {datetime.now().isoformat()} ===")
    _tp_logs.append(f"Dataset: {ds_name} (from {ds_raw})")
    _tp_logs.append(f"Output: {out_name}")
    _tp_logs.append(f"Profile: {profile}")
    _tp_logs.append(f"TOML: {toml_path}")
    _tp_logs.append(f"Script: {TRAINPILOT_BIN}")
    
    env = os.environ.copy()
    env.update(
        {
          "NO_CONFIRM": "1",
          "DATASET_NAME": ds_name,
          "OUTPUT_NAME": out_name,
          "PROFILE": profile,
          "TOML": str(toml_path),
          "WORKSPACE_ROOT": str(WORKSPACE_ROOT),
        }
    )
    try:
        proc = subprocess.Popen(
            [str(TRAINPILOT_BIN)],
            cwd=TRAINPILOT_BIN.parent,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            start_new_session=True,
        )
        _tp_logs.append(f"TrainPilot process started with PID: {proc.pid}")
    except Exception:
        _tp_logs.append("Failed to start TrainPilot")
        raise HTTPException(status_code=500, detail="Failed to start TrainPilot")
    _tp_run_details.clear()
    _tp_run_details.update(dataset=ds_name, output_name=out_name, profile=profile,
                           started_at=datetime.now(timezone.utc).isoformat(), stopped=False)
    _tp_output_dir = output_dir
    _tp_output_baseline = output_baseline
    _tp_run_id = secrets.token_urlsafe(12)
    _tp_exit_code = None
    _tp_moved_run_id = None
    _tp_proc = proc
    _tp_logs.clear()  # Clear startup logs, start fresh for process output
    _tp_logs.append(f"=== TrainPilot process started (PID: {proc.pid}) ===")
    threading.Thread(target=_tp_reader, args=(proc,), daemon=True).start()
    return {"status": "started", "pid": proc.pid, "run_id": _tp_run_id}


@app.post("/api/trainpilot/stop")
def trainpilot_stop():
    with _tp_lock:
        return _trainpilot_stop()


def _trainpilot_stop():
    global _tp_proc
    if not _tp_proc or _tp_proc.poll() is not None:
        _tp_proc = None
        return {"status": "noop"}
    _tp_run_details["stopped"] = True
    try:
        os.killpg(os.getpgid(_tp_proc.pid), signal.SIGTERM)
        _tp_proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(os.getpgid(_tp_proc.pid), signal.SIGKILL)
        _tp_proc.wait()
    except ProcessLookupError:
        pass
    finally:
        _tp_proc = None
    return {"status": "stopped"}


@app.post("/api/trainpilot/move-loras")
def trainpilot_move_loras(req: TrainPilotMoveRequest):
    with _tp_lock:
        return _trainpilot_move_loras(req)


def _trainpilot_move_loras(req: TrainPilotMoveRequest):
    global _tp_moved_run_id
    if not _tp_run_id or req.run_id != _tp_run_id:
        raise HTTPException(status_code=409, detail="Training run is no longer current")
    artifacts = _tp_lora_artifacts()
    if not artifacts:
        raise HTTPException(status_code=400, detail="No new LoRA files are available to move")
    destination = _resolve_under_root(MODELS_DIR, MODELS_DIR / "loras")
    targets = [destination / artifact.name for artifact in artifacts]
    duplicate_names = {target.name for target in targets if sum(item.name == target.name for item in targets) > 1}
    if duplicate_names:
        raise HTTPException(status_code=409, detail=f"Duplicate LoRA filename: {sorted(duplicate_names)[0]}")
    conflicts = [target.name for target in targets if target.exists() or target.is_symlink()]
    if conflicts:
        raise HTTPException(status_code=409, detail=f"LoRA already exists in models: {conflicts[0]}")
    file_details = [{"name": artifact.name, "size_bytes": artifact.stat().st_size} for artifact in artifacts]
    destination.mkdir(parents=True, exist_ok=True)
    for artifact, target in zip(artifacts, targets):
        shutil.move(str(artifact), str(target))
    _tp_moved_run_id = _tp_run_id
    _tp_run_details["moved_files"] = file_details
    return {"status": "moved", "files": [target.name for target in targets], "destination": str(destination)}


@app.post("/api/trainpilot/model-check")
def trainpilot_model_check(req: TrainPilotModelCheckRequest):
    """
    Parse the selected TrainPilot TOML and check that checkpoint + VAE files exist.
    If they are missing and can be mapped to a manifest entry, return the model name
    so the UI can offer to download with progress.
    """
    toml_path = _resolve_trainpilot_toml_path(req.toml_path)
    if not toml_path.exists():
        raise HTTPException(status_code=404, detail="TOML not found")

    try:
        raw = toml_path.read_bytes()
        data = tomllib.loads(raw.decode("utf-8", errors="replace"))
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Failed to parse TOML: {str(e)}")

    ckpt = _toml_find_first_str(data, "pretrained_model_name_or_path")
    vae = _toml_find_first_str(data, "vae")

    def check_one(kind: str, key: str, value: Optional[str]) -> dict:
        if not value:
            return {
                "kind": kind,
                "key": key,
                "value": "",
                "is_local_path": False,
                "exists": False,
                "model_name": None,
                "reason": f"Missing `{key}` in TOML",
            }
        if not _is_local_path_value(value):
            return {
                "kind": kind,
                "key": key,
                "value": value,
                "is_local_path": False,
                "exists": False,
                "model_name": None,
                "reason": "Not a local file path",
            }
        p = _resolve_under_root(WORKSPACE_ROOT, Path(value))
        exists = p.exists()
        model_name = None
        if not exists:
            try:
                model_name = models_service.model_name_for_expected_path(
                    p,
                    MANIFEST,
                    DEFAULT_MANIFEST,
                    MODELS_DIR,
                    CONFIG_DIR,
                )
            except Exception:
                model_name = None
        return {
            "kind": kind,
            "key": key,
            "value": value,
            "is_local_path": True,
            "exists": bool(exists),
            "model_name": model_name,
            "reason": None if exists else "File not found",
        }

    items = [
        check_one("checkpoint", "pretrained_model_name_or_path", ckpt),
        check_one("vae", "vae", vae),
    ]
    missing = [it for it in items if not it.get("exists")]
    return {"toml_path": toml_path.name, "items": items, "missing": missing}


@app.get("/api/trainpilot/logs")
def trainpilot_logs(limit: int = 500):
    with _tp_lock:
        return _trainpilot_logs(limit)


def _trainpilot_logs(limit: int = 500):
    """Get combined logs from TrainPilot process and Kohya training logs."""
    lines = []
    running = False
    
    # Add initial status
    lines.append(f"--- TrainPilot logs endpoint called at {datetime.now().isoformat()} ---")
    
    # Check TrainPilot process status
    global _tp_proc
    if _tp_proc:
        if _tp_proc.poll() is None:
            running = True
            lines.append(f"--- TrainPilot process running (PID: {_tp_proc.pid}) ---")
        else:
            lines.append(f"--- TrainPilot process finished (exit code: {_tp_proc.poll()}) ---")
    else:
        lines.append("--- No TrainPilot process running ---")
    
    # Add TrainPilot process logs
    tp_logs = list(_tp_logs)
    if tp_logs:
        lines.append(f"--- TrainPilot process logs ({len(tp_logs)} lines) ---")
        lines.extend(tp_logs)
    else:
        lines.append("--- No TrainPilot process logs available ---")
    
    # Also try to read the latest Kohya training log file
    try:
        outs_base = Path("/workspace/outputs")
        if not outs_base.exists():
            lines.append("--- No training outputs directory found at /workspace/outputs ---")
        elif _tp_output_dir:
            output_dir = _tp_output_dir
            log_file = _safe_output_path(output_dir / "_logs" / "train.log")
            lines.append(f"--- Current output dir: {output_dir} ---")
            if log_file.exists():
                stat_info = log_file.stat()
                lines.append(f"--- Log file exists, size: {stat_info.st_size} bytes, modified: {datetime.fromtimestamp(stat_info.st_mtime)} ---")
                with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
                    kohya_lines = f.readlines()
                    if kohya_lines:
                        lines.append(f"--- Kohya training logs from {output_dir.name} ({len(kohya_lines)} lines) ---")
                        lines.extend([line.rstrip() for line in kohya_lines[-100:]])
            else:
                lines.append(f"--- Log file not found for current run: {log_file} ---")
        else:
            # Find the most recent TrainPilot-style output directory.
            lines.append(f"--- Checking outputs directory: {outs_base} ---")
            output_dirs = []
            for d in outs_base.iterdir():
                if not d.is_dir():
                    continue
                log_file = _safe_output_path(d / "_logs" / "train.log")
                if log_file.exists():
                    output_dirs.append(_safe_output_path(d))
            lines.append(f"--- Found {len(output_dirs)} TrainPilot output directories ---")
            output_dirs.sort(
                key=lambda x: _safe_output_path(x / "_logs" / "train.log").stat().st_mtime,
                reverse=True,
            )
            for i, output_dir in enumerate(output_dirs[:3]):
                lines.append(f"--- Checking output dir {i+1}: {output_dir.name} ---")
                log_file = _safe_output_path(output_dir / "_logs" / "train.log")
                try:
                    stat_info = log_file.stat()
                    lines.append(f"--- Log file exists, size: {stat_info.st_size} bytes, modified: {datetime.fromtimestamp(stat_info.st_mtime)} ---")
                    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
                        kohya_lines = f.readlines()
                        if kohya_lines:
                            lines.append(f"--- Kohya training logs from {output_dir.name} ({len(kohya_lines)} lines) ---")
                            lines.extend([line.rstrip() for line in kohya_lines[-100:]])
                            break
                except Exception as e:
                    lines.append(f"--- Error reading Kohya logs from {output_dir.name} ---")
                    continue
    except Exception:
        lines.append("--- Error accessing training outputs ---")
    
    # Always return a valid response, even if empty
    artifacts = _tp_lora_artifacts()
    file_details = []
    for path in artifacts:
        try:
            file_details.append({"name": path.name, "size_bytes": path.stat().st_size})
        except OSError:
            continue
    return {
        "lines": lines[-limit:],
        "running": running,
        "run_id": _tp_run_id,
        "exit_code": _tp_exit_code,
        "lora_files": [path.name for path in artifacts],
        "move_available": bool(artifacts) and _tp_moved_run_id != _tp_run_id,
        "moved": bool(_tp_run_id) and _tp_moved_run_id == _tp_run_id,
        "run": dict(_tp_run_details) if _tp_run_id else {},
        "output_dir": str(_tp_output_dir) if _tp_output_dir else None,
        "lora_destination": str(MODELS_DIR / "loras"),
        "artifacts": (_tp_run_details.get("moved_files", []) if _tp_run_id and _tp_moved_run_id == _tp_run_id
                      else file_details),
    }


@app.get("/api/trainpilot/toml")
def get_trainpilot_toml():
    """Get the current TrainPilot TOML configuration content."""
    toml_path = _ensure_trainpilot_toml()
    
    if not toml_path.exists():
        raise HTTPException(status_code=404, detail="TOML configuration file not found")
    
    try:
        content = toml_path.read_text(encoding="utf-8")
        return {"content": content, "path": str(toml_path)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error reading TOML file: {str(e)}")


@app.post("/api/trainpilot/toml")
async def save_trainpilot_toml(request: Request):
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    content = ""
    if isinstance(payload, dict):
        content = str(payload.get("content") or "")
    if not content.strip():
        raise HTTPException(status_code=422, detail="TOML content is required")
    try:
        tomllib.loads(content)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid TOML: {str(e)}")
    toml_path = _ensure_trainpilot_toml()
    try:
        toml_path.write_text(content.rstrip() + "\n", encoding="utf-8")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error saving TOML file: {str(e)}")
    return {"status": "ok", "path": str(toml_path)}


@app.get("/api/docs")
def get_docs():
    if README_PRIMARY.exists():
        return {"content": README_PRIMARY.read_text(encoding="utf-8"), "source": "README.md"}
    if README_FALLBACK.exists():
        return {"content": README_FALLBACK.read_text(encoding="utf-8"), "source": "README.md"}
    raise HTTPException(status_code=404, detail="README not found")


@app.get("/api/changelog")
def get_changelog():
    for path in (CHANGELOG_PRIMARY, CHANGELOG_FALLBACK):
        if not path.exists():
            continue
        content = path.read_text(encoding="utf-8")
        fragment_dir = CHANGELOG_FRAGMENTS_PRIMARY if CHANGELOG_FRAGMENTS_PRIMARY.is_dir() else path.parent / "changelog.d"
        try:
            content = changelog.render(content, changelog.fragments(fragment_dir))
        except ValueError:
            pass
        return {"content": content, "source": "CHANGELOG"}
    raise HTTPException(status_code=404, detail="CHANGELOG not found")


@app.get("/api/docs/sitemap")
def get_docs_sitemap():
    for root in _docs_root_candidates():
        candidate = root / "README.md"
        if candidate.exists():
            return {"content": candidate.read_text(encoding="utf-8"), "source": "docs/README.md"}
    return {"content": _build_docs_sitemap_fallback(), "source": "docs/README.md"}


@app.get("/api/docs/file")
def get_docs_file(path: str):
    rel_path = _validate_docs_relative_path(path)
    if rel_path is None:
        raise HTTPException(status_code=400, detail="Invalid docs path")

    for root in _docs_root_candidates():
        candidate = (root / Path(*rel_path.parts)).resolve()
        try:
            if os.path.commonpath([str(root), str(candidate)]) != str(root):
                continue
        except Exception:
            continue
        if candidate.exists() and candidate.is_file():
            source = f"docs/{rel_path.as_posix()}"
            return {"content": candidate.read_text(encoding="utf-8"), "source": source}

    raise HTTPException(status_code=404, detail="Requested docs file not found")


@app.get("/api/docs/assets/{path:path}")
def get_docs_asset(path: str):
    rel_path = PurePosixPath(path.replace("\\", "/"))
    if (rel_path.is_absolute() or ".." in rel_path.parts
            or any(":" in part or "\x00" in part for part in rel_path.parts)
            or rel_path.suffix.lower() not in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"}):
        raise HTTPException(status_code=400, detail="Invalid docs asset path")
    for root in _docs_root_candidates():
        assets = (root / "assets").resolve()
        candidate = (assets / rel_path).resolve()
        if not assets.is_relative_to(root.resolve()) or not candidate.is_relative_to(assets):
            continue
        if candidate.is_file():
            return FileResponse(candidate, headers={
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            })
    raise HTTPException(status_code=404, detail="Requested docs asset not found")


def _legacy_training_conflicts():
    reasons = []
    if _tp_proc and _tp_proc.poll() is None:
        reasons.append("A legacy TrainPilot run is active.")
    # Diffusion Pipe's public API can also start a GPU job in this process.
    try:
        from . import dpipe_api
    except ImportError:
        import dpipe_api
    with dpipe_api._proc_lock:
        if any(proc.poll() is None for proc in dpipe_api._procs.values()):
            reasons.append("Diffusion Pipe training is active.")
    return reasons


_training_router, _training_queue = create_training_router(
    WORKSPACE_ROOT, MODELS_DIR, _resolve_existing_dataset_dir, _resolve_trainpilot_toml_path,
    lambda path: models_service.model_name_for_expected_path(path, MANIFEST, DEFAULT_MANIFEST, MODELS_DIR, CONFIG_DIR),
    _legacy_training_conflicts,
    _invalidate_dataset_list_cache,
    model_entries=lambda: models_service.parse_manifest(
        MANIFEST if MANIFEST.exists() else DEFAULT_MANIFEST, DEFAULT_MANIFEST, MODELS_DIR, CONFIG_DIR, read_only=True),
)
app.include_router(_training_router)

_dataset_builder_router, _dataset_builder = create_dataset_builder_router(
    WORKSPACE_ROOT, MODELS_DIR, _invalidate_dataset_list_cache, downloads=_model_downloads,
    loras=lambda: _lora_records)
app.include_router(_dataset_builder_router)


def _other_training_activity():
    items = []
    with _tp_lock:
        if _tp_run_id:
            running = _tp_proc is not None and _tp_proc.poll() is None
            state = 'running' if running else 'stopped' if _tp_run_details.get('stopped') else 'succeeded' if _tp_exit_code == 0 else 'failed'
            items.append(dict(id='legacy:' + _tp_run_id, kind='training', label='Legacy TrainPilot',
                state=state, created_at=_tp_run_details.get('started_at'),
                progress=activity_progress(list(_tp_logs)) if running else None, section='trainpilot'))
    try:
        from . import dpipe_api
    except ImportError:
        import dpipe_api
    with dpipe_api._proc_lock:
        if dpipe_api._last_activity:
            item = dict(dpipe_api._last_activity)
            item['progress'] = activity_progress(list(dpipe_api._logs.get(item.pop('pid'), ())))
            items.append(item)
    return items


_diagnostic_specs = {name: SERVICE_UPDATE_SPECS.get(name, {}) for name in SERVICES}
_diagnostic_specs.update({
    'controlpilot': {'kind': 'build'}, 'copilot': {'kind': 'build'},
    'jupyter': {'kind': 'pip', 'python_bin': '/opt/venvs/core/bin/python', 'package': 'jupyterlab'},
    'code-server': {'kind': 'code-server', 'workspace': str(WORKSPACE_ROOT)},
})
app.include_router(create_diagnostics_router(get_gpus, _diagnostic_specs, SUPERVISORCTL))
_generator = Generator(WORKSPACE_ROOT, MODELS_DIR, _training_queue.base_models,
                       lambda run_id: _training_queue.get(run_id)['spec']['family'])
_gallery = Gallery(WORKSPACE_ROOT)
app.include_router(create_generate_router(_generator, _gallery))
_lora_records = LoraRecords(WORKSPACE_ROOT, MODELS_DIR, _training_queue, lambda: _generator.list(),
                            owned_paths=lambda: {str(p) for e in models_service.parse_manifest(
                                MANIFEST if MANIFEST.exists() else DEFAULT_MANIFEST, DEFAULT_MANIFEST, MODELS_DIR, CONFIG_DIR, read_only=True)
                                for p in models_service.owned_files(e, MODELS_DIR)},
                            datasets=lambda: {e.name: e.model_dump() for e in _list_dataset_entries()},
                            publish=lambda run_id, name: _training_queue.publish(run_id, name),
                            builder=_dataset_builder.lora_summary, builder_links=_dataset_builder.lora_links)
app.include_router(create_loras_router(_lora_records))


@app.on_event("startup")
def _start_lora_records() -> None:
    _lora_records.startup()
app.include_router(create_gallery_router(_gallery, _generator))
app.include_router(gallery_access.create_router(lambda: WORKSPACE_ROOT, _controlpilot_cookie_kwargs))


@app.on_event("startup")
def _start_generator() -> None:
    _generator.start()
    _gallery.start()


@app.on_event("shutdown")
def _stop_generator() -> None:
    _generator.close()
    _gallery.close()


app.include_router(create_activity_router(_training_queue, _model_downloads, _other_training_activity,
                                          _dataset_builder.activity, _generator.activity, _gallery.activity,
                                          lora_names=_lora_records.names))


def _storage_conflicts():
    with _service_update_lock:
        updates = any(job.state == 'running' for job in _service_update_jobs.values())
    return _legacy_training_conflicts() + gpu_guard.conflicts() + (['Service update in progress'] if updates else [])


app.include_router(create_storage_router(WORKSPACE_ROOT, MODELS_DIR, _training_queue, _model_downloads, _storage_conflicts, workspace_data_used_bytes))

try:
    from .mcp_server.integration import install as install_mcp
except ImportError:
    from mcp_server.integration import install as install_mcp

_mcp_runtime = install_mcp(app, WORKSPACE_ROOT, MODELS_DIR, _training_queue,
    _controlpilot_auth_enabled, _controlpilot_request_authenticated, _controlpilot_session_value,
    lambda password: _verify_controlpilot_password(password, str(_read_controlpilot_settings().get('password_hash', ''))))



# Static assets
static_dir = Path(__file__).parent / "static"
tagpilot_dir = WORKSPACE_ROOT / "apps" / "TagPilot"
if not tagpilot_dir.exists():
    for fallback_tagpilot in (Path("/opt/pilot/apps/TagPilot"), Path(__file__).resolve().parents[1] / "TagPilot"):
        if fallback_tagpilot.exists():
            tagpilot_dir = fallback_tagpilot
            break

# Dev review pins (LP_REVIEW=1): the pin-feedback overlay on every ControlPilot and TagPilot page.
# Off, none of these routes exist and the pages are served as they are.
if review.enabled():
    app.include_router(review.create_router(WORKSPACE_ROOT / "review" / "comments.json"))

    def _review_page(index: Path, right: int = 12, hooks: str = ""):
        # TagPilot runs in an iframe on the #tagpilot page; its dock sits left of ControlPilot's own.
        tag = hooks + ('<script src="/review/pin-feedback.js?v=20261221a" data-endpoint="/api/review" '
                       f'data-auth="name" data-list="off" data-right="{right}" defer></script>')
        html = index.read_text(encoding="utf-8")
        head, sep, tail = html.rpartition("</body>")
        return HTMLResponse(head + tag + sep + tail if sep else html + tag, headers={"Cache-Control": "no-store"})

    @app.get("/review/pin-feedback.js")
    def review_overlay():
        return FileResponse(Path(__file__).parent / "review" / "pin-feedback.js", media_type="text/javascript",
                            headers={"Cache-Control": "no-store"})

    @app.get("/review/controlpilot-hooks.js")
    def review_hooks():
        return FileResponse(Path(__file__).parent / "review" / "controlpilot-hooks.js", media_type="text/javascript",
                            headers={"Cache-Control": "no-store"})

    @app.get("/", include_in_schema=False)
    @app.get("/index.html", include_in_schema=False)
    def review_portal_page():
        return _review_page(static_dir / "index.html",
                            hooks='<script src="/review/controlpilot-hooks.js?v=20261211a" defer></script>')

    @app.get("/tagpilot/", include_in_schema=False)
    @app.get("/tagpilot/index.html", include_in_schema=False)
    def review_tagpilot_page():
        return _review_page(tagpilot_dir / "index.html", right=150)

# Mount TagPilot assets under /tagpilot (served by the same app/port)
app.mount("/tagpilot", NoCacheStaticFiles(directory=tagpilot_dir, html=True), name="tagpilot")
app.mount("/", NoCacheStaticFiles(directory=static_dir, html=True), name="static")
