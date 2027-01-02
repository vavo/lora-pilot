"""Read controlpilot-settings.json so that a damaged file keeps ControlPilot locked.

A missing file is a new pod: no password yet. A file that exists but cannot be read, is not a JSON object,
or has password fields that no save writes, is damaged. Then no request gets in and no save replaces the file.
"""
import base64
import binascii
import json
from pathlib import Path

from fastapi import HTTPException


class Damaged(HTTPException):
    """The settings file exists but is not usable. The detail tells how to repair it, without file content."""

    def __init__(self, path: Path):
        super().__init__(status_code=503, detail=message(path))


def message(path: Path) -> str:
    return (f"ControlPilot is locked because it cannot read its settings file:\n{path}\n\n"
            "Reload this page first. If it stays locked, the file is damaged. To repair it, delete this file in the pod's "
            "terminal, reload this page and set a new password in Settings. Your images, models and trainings are not changed.")


def _password_fields_valid(data: dict) -> bool:
    enabled, password_hash = data.get("password_enabled", False), data.get("password_hash", "")
    if type(enabled) is not bool or not isinstance(password_hash, str):
        return False
    if not enabled:
        return not password_hash.strip()
    secret = data.get("session_secret")
    if not (isinstance(secret, str) and secret.strip().isascii() and secret.strip() and password_hash.isascii()):
        return False
    parts = password_hash.strip().split("$")
    try:  # The form that _hash_controlpilot_password writes: pbkdf2_sha256$200000$<16-byte salt>$<32-byte digest>.
        return (len(parts) == 4 and parts[:2] == ["pbkdf2_sha256", "200000"]
                and len(base64.b64decode(parts[2], validate=True)) == 16 and len(base64.b64decode(parts[3], validate=True)) == 32)
    except binascii.Error:
        return False


def load(path: Path):
    """Return the saved settings as a dict, or None when the file does not exist. Raise Damaged for any other fault."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        if path.is_symlink():  # A link to a volume that is not there is not a new pod.
            raise Damaged(path) from None
        return None
    except (OSError, ValueError, RecursionError):
        raise Damaged(path) from None
    if not isinstance(data, dict) or not _password_fields_valid(data):
        raise Damaged(path)
    return data


def problem(path: Path):
    """Return the repair message when the file is damaged, else None."""
    try:
        load(path)
    except Damaged as error:
        return error.detail
    return None
