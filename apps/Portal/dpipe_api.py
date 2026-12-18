import json
import os
import secrets
import signal
import stat
import subprocess
import tempfile
import threading
import time

try:
    from .services import gpu_guard
    from .services.storage import parent_fd
except ImportError:
    from services import gpu_guard
    from services.storage import parent_fd
from collections import deque
from pathlib import Path
from typing import List, Optional, Union

try:
    import toml
except ImportError:
    try:
        import tomlkit as toml
    except ImportError:
        class _SimpleTomlDumper:
            @staticmethod
            def _format_value(v):
                if isinstance(v, bool):
                    return "true" if v else "false"
                if isinstance(v, (int, float)):
                    return str(v)
                if isinstance(v, str):
                    escaped = v.replace("\\", "\\\\").replace('"', '\\"')
                    return f'"{escaped}"'
                if isinstance(v, list):
                    items = ", ".join(
                        _SimpleTomlDumper._format_value(x) for x in v if x is not None
                    )
                    return f"[{items}]"
                return f'"{str(v)}"'

            @staticmethod
            def dumps(obj, prefix=""):
                lines = []
                tables = []
                table_arrays = []
                for k, v in obj.items():
                    if v is None:
                        continue
                    if isinstance(v, dict):
                        tables.append((k, v))
                    elif isinstance(v, list) and v and isinstance(v[0], dict):
                        table_arrays.append((k, v))
                    else:
                        lines.append(f"{k} = {_SimpleTomlDumper._format_value(v)}")
                for k, v in tables:
                    sub_prefix = f"{prefix}.{k}" if prefix else k
                    table_content = _SimpleTomlDumper.dumps(v, prefix=sub_prefix)
                    if table_content.strip():
                        lines.append(f"\n[{sub_prefix}]")
                        lines.append(table_content)
                for k, v in table_arrays:
                    sub_prefix = f"{prefix}.{k}" if prefix else k
                    for item in v:
                        lines.append(f"\n[[{sub_prefix}]]")
                        lines.append(_SimpleTomlDumper.dumps(item, prefix=sub_prefix))
                return "\n".join(lines).strip() + "\n"

            @classmethod
            def dump(cls, obj, f):
                f.write(cls.dumps(obj))

        toml = _SimpleTomlDumper()


def _clean_toml_dict(d: dict) -> dict:
    cleaned = {}
    for k, v in d.items():
        if v is None:
            continue
        if isinstance(v, dict):
            cleaned[k] = _clean_toml_dict(v)
        elif isinstance(v, list):
            cleaned[k] = [
                _clean_toml_dict(item) if isinstance(item, dict) else item
                for item in v
                if item is not None
            ]
        else:
            cleaned[k] = v
    return cleaned
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, validator

# Paths aligned with the runtime layout
WORKSPACE = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
MODEL_DIR = WORKSPACE / "models"
BASE_DATASET_DIR = WORKSPACE / "datasets"
OUTPUT_DIR = WORKSPACE / "outputs"
CONFIG_DIR = WORKSPACE / "configs"
DIFFPIPE_APP_DIR = Path(os.environ.get("DIFFPIPE_APP_DIR", WORKSPACE / "apps" / "diffusion-pipe"))
DIFFPIPE_REPO_DIR = Path(os.environ.get("DIFFPIPE_REPO_DIR", "/opt/pilot/repos/diffusion-pipe"))

# Deepspeed entrypoint from the shared core training stack.
DEEPSPEED_BIN = os.environ.get("DEEPSPEED_BIN", "/opt/venvs/core/bin/deepspeed")
NUM_GPUS = os.environ.get("NUM_GPUS", "1")
_LOCAL_PATH_ROOTS = (
    WORKSPACE.resolve(),
    Path("/opt").resolve(),
    Path(os.environ.get("HOME", "/root")).expanduser().resolve(),
)

router = APIRouter(prefix="/dpipe", tags=["diffusion-pipe"])

# Process/bookkeeping
_proc_lock = threading.Lock()
_start_lock = threading.Lock()
_procs: dict[int, subprocess.Popen] = {}
_logs: dict[int, deque[str]] = {}
_last_activity: dict = {}
_LOG_MAX = 2000


def _ensure_dirs():
    for p in [MODEL_DIR, BASE_DATASET_DIR, OUTPUT_DIR, CONFIG_DIR]:
        p.mkdir(parents=True, exist_ok=True)


def _deque_for(pid: int) -> deque[str]:
    if pid not in _logs:
        _logs[pid] = deque(maxlen=_LOG_MAX)
    return _logs[pid]


def _read_stream(proc: subprocess.Popen, pid: int):
    for raw in iter(proc.stdout.readline, b""):
        try:
            line = raw.decode("utf-8", errors="replace")
        except Exception:
            line = str(raw)
        with _proc_lock:
            _deque_for(pid).append(line.rstrip("\n"))
    proc.stdout.close()
    code = proc.wait()
    with _proc_lock:
        _procs.pop(pid, None)
        if _last_activity.get('pid') == pid and _last_activity.get('state') != 'stopped':
            _last_activity['state'] = 'succeeded' if code == 0 else 'failed'


def _resolve_diffpipe_dir() -> Path:
    app_train = DIFFPIPE_APP_DIR / "train.py"
    if DIFFPIPE_APP_DIR.exists() and app_train.exists():
        return DIFFPIPE_APP_DIR
    repo_train = DIFFPIPE_REPO_DIR / "train.py"
    if DIFFPIPE_REPO_DIR.exists() and repo_train.exists():
        return DIFFPIPE_REPO_DIR
    return DIFFPIPE_APP_DIR


def _path_is_within_root(candidate: Path, root: Path) -> bool:
    root_abs = os.path.realpath(str(root))
    candidate_abs = os.path.realpath(str(candidate))
    root_with_sep = os.path.join(root_abs, "")
    return candidate_abs == root_abs or candidate_abs.startswith(root_with_sep)


def _resolve_under_root(raw_value: str, *, root: Path, field: str) -> Path:
    raw = (raw_value or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail=f"{field} is required")
    root_abs = os.path.realpath(str(root))
    expanded = os.path.expandvars(os.path.expanduser(raw))
    if os.path.isabs(expanded):
        resolved = os.path.realpath(expanded)
    else:
        resolved = os.path.realpath(os.path.join(root_abs, expanded))
    if not _path_is_within_root(Path(resolved), Path(root_abs)):
        raise HTTPException(status_code=400, detail=f"{field} must stay within {root_abs}")
    return Path(resolved)


def _resolve_local_path(raw_value: str, *, field: str) -> Path:
    raw = (raw_value or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail=f"{field} is required")
    expanded = os.path.expandvars(os.path.expanduser(raw))
    if os.path.isabs(expanded):
        resolved = os.path.realpath(expanded)
    else:
        resolved = os.path.realpath(os.path.join(str(WORKSPACE), expanded))
    if not any(_path_is_within_root(Path(resolved), root) for root in _LOCAL_PATH_ROOTS):
        raise HTTPException(status_code=400, detail=f"{field} must stay within approved directories")
    return Path(resolved)


def _safe_exists(path: Path, *, field: str) -> bool:
    if not any(_path_is_within_root(path, root) for root in _LOCAL_PATH_ROOTS):
        raise HTTPException(status_code=400, detail=f"{field} must stay within approved directories")
    return path.exists()


def _resolve_deepspeed_bin() -> Path:
    binary = _resolve_local_path(DEEPSPEED_BIN, field="DEEPSPEED_BIN")
    if not binary.exists() or not binary.is_file():
        raise HTTPException(status_code=500, detail="deepspeed binary is unavailable")
    if not os.access(binary, os.X_OK):
        raise HTTPException(status_code=500, detail="deepspeed binary is not executable")
    return binary


def _resolve_training_model_path(raw_value: str, *, field: str) -> Path:
    return _resolve_local_path(raw_value, field=field)


def _materialize_training_config(content: bytes) -> Path:
    safe_cfg = OUTPUT_DIR.resolve() / "lp_training_config.toml"
    if safe_cfg.is_symlink():
        raise HTTPException(status_code=409, detail="Training config destination cannot be a symbolic link")
    # Replace the directory entry without writing through an existing link.
    tmp = tempfile.NamedTemporaryFile(dir=safe_cfg.parent, delete=False)
    try:
        with tmp:
            tmp.write(content)
        os.replace(tmp.name, safe_cfg)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return safe_cfg


def _save_config(config_dir: Path, filename: str, content: bytes) -> Path:
    # Pin the existing directory for the whole write. Never reopen it by request path.
    try:
        relative = config_dir.relative_to(CONFIG_DIR.resolve()) / filename
        with parent_fd(CONFIG_DIR, relative) as (directory, name):
            try:
                mode = os.stat(name, dir_fd=directory, follow_symlinks=False).st_mode
            except FileNotFoundError:
                pass
            else:
                if not stat.S_ISREG(mode):
                    raise HTTPException(400, "Invalid config destination")

            # Replace the entry instead of truncating an existing hard link.
            temporary = f".{filename}.{secrets.token_hex(12)}"
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(content)
                os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
            except BaseException:
                os.unlink(temporary, dir_fd=directory)
                raise
    except (ValueError, FileNotFoundError, NotADirectoryError):
        raise HTTPException(400, "Invalid config directory") from None
    return config_dir / filename


def create_dataset_config(
    dataset_path: Path,
    config_dir: Path,
    num_repeats: int,
    resolutions: list,
    enable_ar_bucket: bool,
    min_ar: float,
    max_ar: float,
    num_ar_buckets: int,
    frame_buckets: list,
    ar_buckets: Optional[list],
) -> Path:
    dataset_path = _resolve_under_root(str(dataset_path), root=BASE_DATASET_DIR, field="dataset_path")
    config_dir = _resolve_under_root(str(config_dir), root=CONFIG_DIR, field="config_dir")
    for p in (dataset_path, config_dir):
        if not p.exists():
            raise HTTPException(status_code=400, detail="Invalid dataset or config path")
        if not _path_is_within_root(p, BASE_DATASET_DIR) and p != config_dir:
            raise HTTPException(status_code=400, detail="Invalid dataset path")
        if not _path_is_within_root(config_dir, CONFIG_DIR):
            raise HTTPException(status_code=400, detail="Invalid config path")

    cfg = {
        "resolutions": resolutions,
        "enable_ar_bucket": enable_ar_bucket,
        "min_ar": min_ar,
        "max_ar": max_ar,
        "num_ar_buckets": num_ar_buckets,
        "frame_buckets": frame_buckets,
        "ar_buckets": ar_buckets,
        "directory": [{"path": str(dataset_path), "num_repeats": num_repeats}],
    }
    cfg = _clean_toml_dict(cfg)
    return _save_config(config_dir, "dataset_config.toml", toml.dumps(cfg).encode("utf-8"))


def create_training_config(
    output_dir: Path,
    config_dir: Path,
    dataset_config_path: Path,
    epochs: int,
    batch_size: int,
    gradient_accumulation_steps: int,
    gradient_clipping: float,
    warmup_steps: int,
    eval_every: int,
    eval_before_first_step: bool,
    eval_micro_batch_size_per_gpu: int,
    eval_gradient_accumulation_steps: int,
    save_every: int,
    checkpoint_every_n_minutes: int,
    activation_checkpointing: bool,
    partition_method: str,
    save_dtype: str,
    caching_batch_size: int,
    steps_per_print: int,
    video_clip_mode: str,
    transformer_path: str,
    vae_path: str,
    llm_path: str,
    clip_path: str,
    dtype: str,
    rank: int,
    only_double_blocks: bool,
    optimizer_type: str,
    lr: float,
    betas: list,
    weight_decay: float,
    eps: float,
    enable_wandb: bool,
    wandb_run_name: Optional[str],
    wandb_tracker_name: Optional[str],
    wandb_api_key: Optional[str],
) -> tuple[Path, bytes]:
    output_dir = _resolve_under_root(str(output_dir), root=OUTPUT_DIR, field="output_dir")
    config_dir = _resolve_under_root(str(config_dir), root=CONFIG_DIR, field="config_dir")
    dataset_config_path = _resolve_under_root(str(dataset_config_path), root=CONFIG_DIR, field="dataset config path")
    if not _path_is_within_root(output_dir, OUTPUT_DIR):
        raise HTTPException(status_code=400, detail="Invalid output dir")
    if not _path_is_within_root(config_dir, CONFIG_DIR):
        raise HTTPException(status_code=400, detail="Invalid config path")
    if not _path_is_within_root(dataset_config_path, config_dir):
        raise HTTPException(status_code=400, detail="Invalid dataset config path")

    num_gpus = int(NUM_GPUS)
    cfg = {
        "output_dir": str(output_dir),
        "dataset": str(dataset_config_path),
        "epochs": epochs,
        "micro_batch_size_per_gpu": batch_size,
        "gradient_accumulation_steps": gradient_accumulation_steps,
        "gradient_clipping": gradient_clipping,
        "warmup_steps": warmup_steps,
        "eval_every_n_epochs": eval_every,
        "eval_before_first_step": eval_before_first_step,
        "eval_micro_batch_size_per_gpu": eval_micro_batch_size_per_gpu,
        "eval_gradient_accumulation_steps": eval_gradient_accumulation_steps,
        "save_every_n_epochs": save_every,
        "checkpoint_every_n_minutes": checkpoint_every_n_minutes,
        "activation_checkpointing": activation_checkpointing,
        "partition_method": partition_method,
        "save_dtype": save_dtype,
        "caching_batch_size": caching_batch_size,
        "steps_per_print": steps_per_print,
        "video_clip_mode": video_clip_mode,
        "pipeline_stages": num_gpus,
        "model": {
            "type": "hunyuan-video",
            "transformer_path": transformer_path,
            "vae_path": vae_path,
            "llm_path": llm_path,
            "clip_path": clip_path,
            "dtype": dtype,
            "transformer_dtype": "float8",
            "timestep_sample_method": "logit_normal",
        },
        "adapter": {
            "type": "lora",
            "rank": rank,
            "dtype": dtype,
            "only_double_blocks": only_double_blocks,
        },
        "optimizer": {
            "type": optimizer_type,
            "lr": lr,
            "betas": betas,
            "weight_decay": weight_decay,
            "eps": eps,
        },
        "monitoring": {
            "log_dir": str(output_dir),
            "enable_wandb": enable_wandb,
            "wandb_run_name": wandb_run_name,
            "wandb_tracker_name": wandb_tracker_name,
            "wandb_api_key": wandb_api_key,
        },
    }
    cfg = _clean_toml_dict(cfg)
    content = toml.dumps(cfg).encode("utf-8")
    out = _save_config(config_dir, "training_config.toml", content)
    return out, content


class TrainRequest(BaseModel):
    dataset_path: str
    config_dir: str
    output_dir: str
    epochs: int = 1000
    batch_size: int = 1
    lr: float = Field(2e-5, alias="learning_rate")
    save_every: int = 2
    eval_every: int = 1
    rank: int = 32
    dtype: str = "bfloat16"
    transformer_path: str
    vae_path: str
    llm_path: str
    clip_path: str
    optimizer_type: str = "adamw_optimi"
    betas: Union[str, list] = "[0.9, 0.99]"
    weight_decay: float = 0.01
    eps: float = 1e-8
    gradient_accumulation_steps: int = 4
    num_repeats: int = 10
    resolutions_input: str = "[512]"
    enable_ar_bucket: bool = True
    min_ar: float = 0.5
    max_ar: float = 2.0
    num_ar_buckets: int = 7
    ar_buckets: Optional[str] = ""
    frame_buckets: str = "[1, 33]"
    gradient_clipping: float = 1.0
    warmup_steps: int = 100
    eval_before_first_step: bool = True
    eval_micro_batch_size_per_gpu: int = 1
    eval_gradient_accumulation_steps: int = 1
    checkpoint_every_n_minutes: int = 120
    activation_checkpointing: bool = True
    partition_method: str = "parameters"
    save_dtype: str = "bfloat16"
    caching_batch_size: int = 1
    steps_per_print: int = 1
    video_clip_mode: str = "single_middle"
    resume_from_checkpoint: bool = False
    only_double_blocks: bool = False
    enable_wandb: bool = False
    wandb_run_name: Optional[str] = None
    wandb_tracker_name: Optional[str] = None
    wandb_api_key: Optional[str] = None

    @validator("betas")
    def _parse_betas(cls, v):
        if isinstance(v, list):
            return v
        try:
            parsed = json.loads(v)
            if not isinstance(parsed, list):
                raise ValueError
            return parsed
        except Exception:
            raise ValueError("betas must be a JSON list, e.g. [0.9, 0.99]")

    @validator("resolutions_input")
    def _parse_resolutions(cls, v):
        try:
            parsed = json.loads(v)
            if not isinstance(parsed, list):
                raise ValueError
            return v
        except Exception:
            raise ValueError("resolutions_input must be JSON, e.g. [512] or [[512,512]]")

    @validator("frame_buckets")
    def _parse_frames(cls, v):
        try:
            parsed = json.loads(v)
            if not isinstance(parsed, list):
                raise ValueError
            return v
        except Exception:
            raise ValueError("frame_buckets must be JSON list, e.g. [1,33]")

    @validator("ar_buckets")
    def _parse_ar(cls, v):
        if not v:
            return ""
        try:
            parsed = json.loads(v)
            if not isinstance(parsed, list):
                raise ValueError
            return v
        except Exception:
            raise ValueError("ar_buckets must be JSON list or empty string")

    @validator("dtype", "save_dtype", "video_clip_mode", "partition_method", "optimizer_type")
    def _validate_tokenish_fields(cls, v):
        value = (v or "").strip()
        if not value or any(ch.isspace() for ch in value):
            raise ValueError("invalid value")
        return value


class TrainValidateRequest(BaseModel):
    transformer_path: str
    vae_path: str
    llm_path: str
    clip_path: str


@router.post("/train/validate")
def validate_training_paths(req: TrainValidateRequest):
    missing = []
    checks = {
        "transformer_path": req.transformer_path,
        "vae_path": req.vae_path,
        "llm_path": req.llm_path,
        "clip_path": req.clip_path,
    }
    for key, value in checks.items():
        path = _resolve_local_path(value, field=key)
        if not _safe_exists(path, field=key):
            missing.append({"field": key, "path": value})
    return {"ok": len(missing) == 0, "missing": missing}

def _ensure_single_run():
    with _proc_lock:
        if _procs:
            raise HTTPException(status_code=400, detail="A training process is already running.")


@router.post("/train/start")
def start_training(req: TrainRequest):
    if not _start_lock.acquire(blocking=False):
        raise HTTPException(status_code=400, detail="A training process is already starting.")
    try:
        with gpu_guard.LAUNCH_LOCK:
            _ensure_single_run()
            blockers = gpu_guard.managed_conflicts()
            if blockers:
                raise HTTPException(status_code=409, detail=" ".join(blockers))
            return _start_training(req)
    finally:
        _start_lock.release()


def _start_training(req: TrainRequest):
    _ensure_dirs()
    _ensure_single_run()

    ds_path = _resolve_under_root(req.dataset_path, root=BASE_DATASET_DIR, field="dataset_path")
    cfg_dir = _resolve_under_root(req.config_dir, root=CONFIG_DIR, field="config_dir")
    out_dir = _resolve_under_root(req.output_dir, root=OUTPUT_DIR, field="output_dir")
    if not _safe_exists(ds_path, field="dataset_path"):
        raise HTTPException(status_code=400, detail="dataset_path does not exist")
    deepspeed_bin = _resolve_deepspeed_bin()
    run_dir = _resolve_diffpipe_dir()
    if not run_dir.exists():
        raise HTTPException(status_code=500, detail=f"Diffusion-pipe dir missing: {run_dir}")
    if not (run_dir / "train.py").exists():
        raise HTTPException(status_code=500, detail=f"train.py not found in: {run_dir}")
    try:
        resolutions = json.loads(req.resolutions_input)
        frames = json.loads(req.frame_buckets)
        arb = json.loads(req.ar_buckets) if req.ar_buckets else None
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid JSON in resolutions/frame/ar buckets: {e}")

    transformer_path = _resolve_training_model_path(req.transformer_path, field="transformer_path")
    vae_path = _resolve_training_model_path(req.vae_path, field="vae_path")
    llm_path = _resolve_training_model_path(req.llm_path, field="llm_path")
    clip_path = _resolve_training_model_path(req.clip_path, field="clip_path")

    dataset_cfg = create_dataset_config(
        ds_path,
        cfg_dir,
        num_repeats=req.num_repeats,
        resolutions=resolutions,
        enable_ar_bucket=req.enable_ar_bucket,
        min_ar=req.min_ar,
        max_ar=req.max_ar,
        num_ar_buckets=req.num_ar_buckets,
        frame_buckets=frames,
        ar_buckets=arb,
    )
    training_cfg, training_content = create_training_config(
        output_dir=out_dir,
        config_dir=cfg_dir,
        dataset_config_path=dataset_cfg,
        epochs=req.epochs,
        batch_size=req.batch_size,
        gradient_accumulation_steps=req.gradient_accumulation_steps,
        gradient_clipping=req.gradient_clipping,
        warmup_steps=req.warmup_steps,
        eval_every=req.eval_every,
        eval_before_first_step=req.eval_before_first_step,
        eval_micro_batch_size_per_gpu=req.eval_micro_batch_size_per_gpu,
        eval_gradient_accumulation_steps=req.eval_gradient_accumulation_steps,
        save_every=req.save_every,
        checkpoint_every_n_minutes=req.checkpoint_every_n_minutes,
        activation_checkpointing=req.activation_checkpointing,
        partition_method=req.partition_method,
        save_dtype=req.save_dtype,
        caching_batch_size=req.caching_batch_size,
        steps_per_print=req.steps_per_print,
        video_clip_mode=req.video_clip_mode,
        transformer_path=str(transformer_path),
        vae_path=str(vae_path),
        llm_path=str(llm_path),
        clip_path=str(clip_path),
        dtype=req.dtype,
        rank=req.rank,
        only_double_blocks=req.only_double_blocks,
        optimizer_type=req.optimizer_type,
        lr=req.lr,
        betas=req._parse_betas(req.betas),
        weight_decay=req.weight_decay,
        eps=req.eps,
        enable_wandb=req.enable_wandb,
        wandb_run_name=req.wandb_run_name,
        wandb_tracker_name=req.wandb_tracker_name,
        wandb_api_key=req.wandb_api_key,
    )

    # Register the actual output root with the shared TensorBoard log tree.
    import hashlib
    output_root = os.path.realpath(str(OUTPUT_DIR))
    output_path = os.path.realpath(str(out_dir))
    if output_path != output_root and not output_path.startswith(os.path.join(output_root, "")):
        raise HTTPException(status_code=400, detail=f"output_dir must stay within {output_root}")
    out_dir = Path(output_path)
    tb_root = Path(os.environ.get("TENSORBOARD_ROOT_LOGDIR", str(WORKSPACE / "logs" / "tensorboard")))
    tb_root.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    alias = tb_root / ("diffpipe-run-" + hashlib.sha256(str(out_dir).encode()).hexdigest()[:12])
    if not alias.is_symlink() and alias.exists():
        raise HTTPException(status_code=409, detail="TensorBoard run alias is occupied by a real directory/file")
    if alias.is_symlink() and alias.resolve() != out_dir:
        raise HTTPException(status_code=409, detail="TensorBoard run alias points to a different output directory")
    if not alias.is_symlink():
        alias.symlink_to(out_dir, target_is_directory=True)

    safe_training_cfg = _materialize_training_config(training_content)
    cmd = [
        str(deepspeed_bin),
        f"--num_gpus={NUM_GPUS}",
        "train.py",
        "--deepspeed",
        "--config",
        str(safe_training_cfg),
    ]
    if req.resume_from_checkpoint:
        cmd.append("--resume_from_checkpoint")

    try:
        proc = subprocess.Popen(
            cmd,
            cwd=run_dir,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            preexec_fn=os.setsid,
        )
    except FileNotFoundError:
        raise HTTPException(status_code=500, detail="deepspeed binary is unavailable")
    except Exception:
        raise HTTPException(status_code=500, detail="Unable to start diffusion-pipe training")

    pid = proc.pid
    with _proc_lock:
        _procs[pid] = proc
        started = time.time()
        _last_activity.clear()
        _last_activity.update(id=f'dpipe:{pid}:{started}', kind='training', label='Diffusion Pipe',
                              state='running', created_at=started, pid=pid, section='dpipe')
        _logs.pop(pid, None)
        _deque_for(pid)
    threading.Thread(target=_read_stream, args=(proc, pid), daemon=True).start()
    return {"status": "started", "pid": pid, "config": str(training_cfg)}


@router.post("/train/stop")
def stop_training(pid: Optional[int] = None):
    with _proc_lock:
        if pid is None:
            if not _procs:
                return {"status": "noop", "detail": "No training process tracked."}
            pid = next(iter(_procs))
        proc = _procs.get(pid)
    if proc is None:
        return {"status": "noop", "detail": "Process not found."}
    if proc.poll() is not None:
        with _proc_lock:
            _procs.pop(pid, None)
        return {"status": "stopped", "detail": "Process already exited."}
    try:
        with _proc_lock:
            if _last_activity.get('pid') == pid:
                _last_activity['state'] = 'stopped'
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            proc.wait()
    finally:
        with _proc_lock:
            _procs.pop(pid, None)
    return {"status": "stopped", "pid": pid}


@router.get("/train/logs")
def training_logs(pid: Optional[int] = None, limit: int = 500):
    with _proc_lock:
        if pid is None:
            if not _procs and not _logs:
                return {"pid": None, "lines": [], "activity": dict(_last_activity)}
            pid = next(reversed(_procs)) if _procs else next(reversed(_logs))
        lines = list(_logs.get(pid, ()))[-limit:]
        activity = dict(_last_activity)
    return {"pid": pid, "lines": lines, "activity": activity}
