"""ControlPilot telemetry: memory, disks, GPUs, the CPU and GPU history sampler, and the /api/telemetry routes."""
import json
import os
import re
import shutil
import subprocess
import threading
import time
from collections import deque
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .storage_capacity import workspace_capacity

WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
CONFIG_DIR = WORKSPACE_ROOT / "config"
router = APIRouter()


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


@router.on_event("startup")
def _start_telemetry_history() -> None:
    global _telemetry_history_started
    if _telemetry_history_started:
        return
    _telemetry_history_started = True
    t = threading.Thread(target=_telemetry_history_sampler, daemon=True)
    t.start()


@router.get("/api/telemetry", response_model=Telemetry)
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


@router.get("/api/telemetry/history")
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


def create_router(workspace_root, config_dir):
    """The /api/telemetry routes and the history sampler. They use the app's workspace and config folder."""
    global WORKSPACE_ROOT, CONFIG_DIR, _telemetry_history_file
    WORKSPACE_ROOT, CONFIG_DIR = workspace_root, config_dir
    _telemetry_history_file = CONFIG_DIR / "telemetry_history.jsonl"
    return router
