"""The legacy TrainPilot runner: one trainpilot.sh process, its logs and LoRA files, its TOML, and the /api/trainpilot routes."""
import os
import secrets
import shutil
import signal
import subprocess
import threading
import tomllib
from collections import deque
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from . import gpu_guard, models as models_service
from .datasets_api import _clean_name, _resolve_under_root

WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
router = APIRouter()
# The models folder, the manifests and the config folder. create_router sets them.
MODELS_DIR = MANIFEST = DEFAULT_MANIFEST = CONFIG_DIR = None
TRAINPILOT_BIN = Path("/opt/pilot/apps/TrainPilot/trainpilot.sh")
TRAINPILOT_BUNDLED_TOML = Path("/opt/pilot/apps/TrainPilot/newlora.toml")
TRAINPILOT_PERSISTENT_TOML = WORKSPACE_ROOT / "config" / "trainpilot" / "newlora.toml"
_tp_lock = threading.RLock()
_tp_proc: Optional[subprocess.Popen] = None
_tp_logs: deque[str] = deque(maxlen=4000)
_tp_output_dir: Optional[Path] = None
_tp_run_id: Optional[str] = None
_tp_exit_code: Optional[int] = None
_tp_output_baseline: dict[str, tuple[int, int]] = {}
_tp_moved_run_id: Optional[str] = None
_tp_run_details: dict = {}


_OUTPUT_ROOT = WORKSPACE_ROOT / "outputs"


class TrainPilotModelCheckRequest(BaseModel):
    toml_path: str = ""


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


def _safe_output_path(candidate: Path) -> Path:
    return _resolve_under_root(_OUTPUT_ROOT, candidate)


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


@router.post("/api/trainpilot/start")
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


@router.post("/api/trainpilot/stop")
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


@router.post("/api/trainpilot/move-loras")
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


@router.post("/api/trainpilot/model-check")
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


@router.get("/api/trainpilot/logs")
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


@router.get("/api/trainpilot/toml")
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


@router.post("/api/trainpilot/toml")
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


def create_router(models_dir, manifest, default_manifest, config_dir):
    """The /api/trainpilot routes. They use the app's models folder, manifests and config folder."""
    global MODELS_DIR, MANIFEST, DEFAULT_MANIFEST, CONFIG_DIR
    MODELS_DIR, MANIFEST, DEFAULT_MANIFEST, CONFIG_DIR = models_dir, manifest, default_manifest, config_dir
    return router
