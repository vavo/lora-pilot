"""Datasets on disk: names, safe paths, the list cache, ZIP upload and extract, images and captions, and the /api/datasets routes."""
import logging
import os
import re
import shutil
import stat
import tempfile
import threading
import time
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, List, Optional

from fastapi import APIRouter, Body, File, HTTPException, UploadFile
from pydantic import BaseModel

from .dataset_quality import review_dataset

WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
logger = logging.getLogger(__name__)
router = APIRouter()
_records = _queue = None  # Getters for the LoRA records and the training queue; create_router sets them.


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


DATASET_UPLOAD_MAX_BYTES = _parse_int_env("DATASET_UPLOAD_MAX_BYTES", 700 * 1024 * 1024)
DATASET_IMAGE_MAX_BYTES = _parse_int_env("DATASET_IMAGE_MAX_BYTES", 32 * 1024 * 1024)
DATASET_IMAGE_MAX_FILES = max(1, _parse_int_env("DATASET_IMAGE_MAX_FILES", 200))
DATASET_ZIP_MAX_ENTRIES = max(1, _parse_int_env("DATASET_ZIP_MAX_ENTRIES", 10000))
DATASET_ZIP_MAX_TOTAL_BYTES = max(1, _parse_int_env("DATASET_ZIP_MAX_TOTAL_BYTES", 4 * 1024 * 1024 * 1024))
DATASET_ZIP_MAX_ENTRY_BYTES = max(1, _parse_int_env("DATASET_ZIP_MAX_ENTRY_BYTES", 2 * 1024 * 1024 * 1024))
DATASET_ZIP_MAX_COMPRESSION_RATIO = _parse_float_env("DATASET_ZIP_MAX_COMPRESSION_RATIO", 100.0)
_dataset_upload_lock = threading.Lock()


class DatasetEntry(BaseModel):
    name: str        # raw directory name
    display: str     # friendly name
    images: int      # number of image files found
    size_bytes: int
    has_tags: bool
    path: str
    captioned_images: int = 0
    preview_files: list[str] = []


_dataset_list_lock = threading.Lock()
_dataset_list_cache: dict[str, object] = {"expires_at": 0.0, "entries": []}
_DATASET_LIST_TTL_SECONDS = 8.0
_DATASET_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}
_DATASET_TAG_EXTS = {".txt", ".caption"}
_DATASET_ROOT = WORKSPACE_ROOT / "datasets"
_DATASET_ZIP_ROOT = WORKSPACE_ROOT / "datasets" / "ZIPs"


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


@router.get("/api/datasets")
def list_datasets():
    users = _records().users_by_dataset()
    result = []
    for entry in _list_dataset_entries():
        try:
            modified = int(Path(entry.path).stat().st_mtime)
        except OSError:
            modified = 0
        result.append({**entry.model_dump(), "used_by": users.get(entry.name, []), "modified": modified})
    return result


@router.get("/api/datasets/{name}/quality")
def dataset_quality(name: str):
    return review_dataset(_resolve_existing_dataset_dir(name))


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


@router.post("/api/datasets/create")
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


@router.post("/api/datasets/upload")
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


@router.get("/api/datasets/{name}/preview")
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
    # Resolved and checked inside the dataset in one place, so CodeQL sees the check.
    root_real = os.path.realpath(str(root))
    resolved = os.path.realpath(str(candidate))
    if resolved == root_real:
        raise HTTPException(status_code=404, detail="Image not found")
    if not resolved.startswith(os.path.join(root_real, "")):
        raise HTTPException(status_code=400, detail="Invalid path")
    target = Path(resolved)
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


@router.get("/api/datasets/{name}/images")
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


@router.post("/api/datasets/{name}/images")
def add_dataset_images(name: str, files: List[UploadFile] = File(default=[])):
    if not files:
        raise HTTPException(status_code=400, detail="No files were sent")
    if len(files) > DATASET_IMAGE_MAX_FILES:
        raise HTTPException(status_code=400, detail=f"Send at most {DATASET_IMAGE_MAX_FILES} files at a time")
    root = _resolve_existing_dataset_dir(name)
    added, rejected = [], []
    with _queue().lock:
        if _records().active_run_uses(root.name):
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


@router.delete("/api/datasets/{name}/images")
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
    with _queue().lock:
        if _records().active_run_uses(root.name):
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


@router.delete("/api/datasets/{name}")
def delete_dataset(name: str):
    target = _resolve_existing_dataset_dir(name)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Dataset not found")
    # The queue lock keeps a new run from taking the dataset between the check and the delete.
    with _queue().lock:
        if _records().active_run_uses(target.name):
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


@router.patch("/api/datasets/{name}")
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
        with _records().lock, _queue().lock:
            if _records().active_run_uses(source.name):
                raise HTTPException(status_code=409, detail="A training run is using this dataset. Wait for it or stop it first.")
            _records().begin_rename(source.name, target.name)
            source.rename(target)
            _records().finish_rename()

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


@router.post("/api/datasets/{name}/duplicate")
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


def create_router(records, queue):
    """The /api/datasets routes. records and queue return the app's LoRA records and training queue at call time."""
    global _records, _queue
    _records, _queue = records, queue
    return router
