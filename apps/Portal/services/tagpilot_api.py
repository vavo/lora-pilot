"""TagPilot's /api/tagpilot routes: load and save a dataset, caption one image, and the caption providers and their keys."""
import base64
import json
import mimetypes
import os
import re
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, Body, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from . import datasets_api, tagpilot_ai as tagpilot_ai_service
from .datasets_api import _parse_int_env, _dataset_caption_stem, _dataset_dir, _DATASET_IMAGE_EXTS, _dataset_zip_stems, _invalidate_dataset_list_cache, _iter_dataset_files, _resolve_existing_dataset_dir, _safe_dataset_path, _safe_dataset_zip_path, _safe_extract_zip, _safe_upload_filename, _stream_upload_to_path, _unique_child_path, _write_dataset_zip

WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT", "/workspace"))
router = APIRouter()
# Getters for the LoRA records, the training queue, the model downloads and the dataset builder,
# the secrets writer and the secret mask. create_router sets them.
_records = _queue = _downloads = _builder = _write_secrets_env_vars = SECRET_MASK = None
_TAGPILOT_LOAD_DEFAULT_LIMIT = max(0, _parse_int_env("TAGPILOT_LOAD_DEFAULT_LIMIT", 0))
_TAGPILOT_LOAD_MAX_LIMIT = max(1, _parse_int_env("TAGPILOT_LOAD_MAX_LIMIT", 1000))


class TagPilotProviderKeyRequest(BaseModel):
    api_key: str = ""


@router.get("/api/tagpilot/load")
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


@router.get("/api/tagpilot/providers")
def tagpilot_providers():
    return tagpilot_ai_service.provider_status(os.environ)


@router.post("/api/tagpilot/providers/{provider}/key")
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
    pull = _downloads().status("dataset-local-captioner")
    if pull.get("state") in ("queued", "running"):
        pct = pull.get("progress_pct")
        done = f" ({pct}% done)" if isinstance(pct, int) and 0 <= pct < 100 and pull.get("state") == "running" else ""
    elif _builder().setup_row("dataset-local-captioner"):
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


@router.get("/api/tagpilot/captioner")
def tagpilot_captioner():
    """The Captions stage reads this before you caption: downloading (with words) or not."""
    installed, text = _local_captioner_status()
    return {"installed": installed, "downloading": bool(text), "text": text}


@router.post("/api/tagpilot/generate")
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


@router.post("/api/tagpilot/save")
def tagpilot_save(name: str, file: UploadFile = File(...)):
    try:
        existing_target = _resolve_existing_dataset_dir(name)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        existing_target = None
    target = existing_target or _dataset_dir(name)
    dataset_root_resolved = os.path.realpath(str(datasets_api._DATASET_ROOT))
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
        _stream_upload_to_path(file, dest, max_bytes=datasets_api.DATASET_UPLOAD_MAX_BYTES)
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


@router.post("/api/tagpilot/save-item")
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
    dataset_root_resolved = os.path.realpath(str(datasets_api._DATASET_ROOT))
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


@router.post("/api/tagpilot/caption")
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
    with _queue().lock:
        if _records().active_run_uses(dataset_name):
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


def create_router(records, queue, downloads, builder, write_secrets, secret_mask):
    """The /api/tagpilot routes. records, queue, downloads and builder return the app's objects at call time."""
    global _records, _queue, _downloads, _builder, _write_secrets_env_vars, SECRET_MASK
    _records, _queue, _downloads, _builder = records, queue, downloads, builder
    _write_secrets_env_vars, SECRET_MASK = write_secrets, secret_mask
    return router
