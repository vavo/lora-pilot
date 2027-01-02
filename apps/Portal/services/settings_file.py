"""Read controlpilot-settings.json so that a damaged file keeps ControlPilot locked.

A missing file is a new pod: no password yet. A file that exists but cannot be read, is not a JSON object,
or has password fields that no save writes, is damaged. Then no request gets in and no save replaces the file.
"""
import json
from pathlib import Path

from fastapi import HTTPException


class Damaged(HTTPException):
    """The settings file exists but is not usable. The detail tells how to repair it, without file content."""

    def __init__(self, path: Path):
        super().__init__(status_code=503, detail=message(path))


def message(path: Path) -> str:
    return (f"ControlPilot is locked because its settings file is damaged:\n{path}\n\n"
            "To repair it, delete this file in the pod's terminal, reload this page and set a new password in Settings. "
            "Your images, models and trainings are not changed.")


def _password_fields_valid(data: dict) -> bool:
    enabled, password_hash = data.get("password_enabled", False), data.get("password_hash", "")
    if type(enabled) is not bool or not isinstance(password_hash, str):
        return False
    if not enabled:
        return not password_hash.strip()
    algo, _, rest = password_hash.strip().partition("$")
    secret = data.get("session_secret")
    return algo == "pbkdf2_sha256" and rest.count("$") == 2 and isinstance(secret, str) and bool(secret.strip())


def load(path: Path):
    """Return the saved settings as a dict, or None when the file does not exist. Raise Damaged for any other fault."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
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
