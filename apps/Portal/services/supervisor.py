"""Supervisor control, service versions, service updates and autostart, and the /api/services routes."""
import configparser
import json
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import tomllib
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import code_server, service_registry
from .diagnostics import installed_version as _installed_service_version, build_identity as _build_identity, git_release as _git_release

WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
try:
    SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS = max(1, int(os.environ.get("SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS", "").strip()))
except Exception:
    SERVICE_UPDATE_COMMAND_TIMEOUT_SECONDS = 1200
SUPERVISORCTL = shutil.which("supervisorctl") or "/usr/bin/supervisorctl"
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
_service_update_lock = threading.Lock()
_service_update_jobs: dict[str, "ServiceUpdateJob"] = {}
_SERVICE_UPDATE_TTL_SECONDS = 30 * 60
logger = logging.getLogger(__name__)
_diagnostic_specs = {name: SERVICE_UPDATE_SPECS.get(name, {}) for name in SERVICES}
_diagnostic_specs.update({
    'controlpilot': {'kind': 'build'}, 'copilot': {'kind': 'build'},
    'jupyter': {'kind': 'pip', 'python_bin': '/opt/venvs/core/bin/python', 'package': 'jupyterlab'},
    'code-server': {'kind': 'code-server', 'workspace': str(WORKSPACE_ROOT)},
})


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
            Path(__file__).resolve().parents[3] / "supervisor" / "supervisord.conf",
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


def list_services():
    entries = []
    for svc in SERVICES:
        entries.append(supervisor_status(svc))
    return entries


def list_service_versions():
    entries: list[ServiceVersionEntry] = []
    for svc in SERVICES:
        entries.append(_service_version_entry(svc))
    return entries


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


def service_update_status(name: str):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    _cleanup_service_update_jobs()
    with _service_update_lock:
        job = _service_update_jobs.get(name)
        if not job:
            return {"name": name, "state": "idle"}
        return _service_update_job_to_dict(job)


def service_autostart(name: str, payload: ServiceAutostartRequest):
    if name not in SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    if name == "code-server" and payload.enabled and not code_server.binary(WORKSPACE_ROOT):
        raise HTTPException(status_code=409, detail="Install VS Code Server before enabling auto-start")
    autostart = _set_service_autostart(name, bool(payload.enabled))
    return {"status": "ok", "name": name, "autostart": autostart}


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


def updates_running() -> bool:
    with _service_update_lock:
        return any(job.state == 'running' for job in _service_update_jobs.values())


def create_router():
    router = APIRouter(prefix='/api/services')
    router.add_api_route('', list_services, methods=['GET'], response_model=List[ServiceEntry])
    router.add_api_route('/versions', list_service_versions, methods=['GET'], response_model=List[ServiceVersionEntry])
    router.add_api_route('/{name}/{action}', control_service, methods=['POST'])
    router.add_api_route('/{name}/install/start', service_install_start, methods=['POST'])
    router.add_api_route('/{name}/update/start', service_update_start, methods=['POST'])
    router.add_api_route('/{name}/update/status', service_update_status, methods=['GET'])
    router.add_api_route('/{name}/settings/autostart', service_autostart, methods=['POST'])
    router.add_api_route('/{name}/log', service_log, methods=['GET'])
    return router
