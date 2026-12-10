"""The Gallery password: MediaPilot's access password, kept on upgrade.

MediaPilot read MEDIAPILOT_ACCESS_PASSWORD from the environment first, then from apps/MediaPilot/.env (python-dotenv),
and treated a
placeholder as no password. The Gallery reads the same places, so a workspace that set only a MediaPilot password keeps
a locked Gallery, also with the ControlPilot password off. The ControlPilot login still applies in front of it.
Sessions end when ControlPilot restarts, as in MediaPilot.
"""
import hashlib
import hmac
import os
import secrets
import threading
from functools import lru_cache
from pathlib import Path

from dotenv import dotenv_values
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

KEY = 'MEDIAPILOT_ACCESS_PASSWORD'
PLACEHOLDERS = {'changeme', 'your_password_here', 'replace-me', 'replace_me', 'password'}
COOKIE = 'gallery_session'
SALT = secrets.token_bytes(16)
SESSIONS = {}  # Random session token -> digest of the password it logged in with.
MAX_SESSIONS = 1000
SESSIONS_LOCK = threading.Lock()
LOCKED = {'detail': 'Gallery password required', 'gallery_locked': True}


def env_files(workspace):
    return [Path(workspace) / 'apps/MediaPilot/.env', Path('/opt/pilot/apps/MediaPilot/.env')]


def clean(raw):
    value = (raw or '').strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        value = value[1:-1].strip()
    return '' if value.lower() in PLACEHOLDERS else value


def read_password(workspace):
    """The password, '' for no password, or None when an env file exists but cannot be read (the Gallery stays locked)."""
    if KEY in os.environ:  # Also when empty: an empty value clears the password, as in MediaPilot.
        return clean(os.environ[KEY])
    for path in env_files(workspace):
        try:
            with open(path, encoding='utf-8') as stream:
                # python-dotenv, as MediaPilot read it: export, quotes, spaces around = and inline comments.
                return clean(dotenv_values(stream=stream).get(KEY))
        except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
            continue
        except (OSError, UnicodeDecodeError):
            return None
    return ''


def digest(password):
    return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), SALT, 200_000)


stored_digest = lru_cache(maxsize=4)(digest)  # Each Gallery request checks the session; hash the stored password once.


def current_password(workspace):
    """Read the password and end the sessions of any other one. Call it with SESSIONS_LOCK held.

    Both routes call it, and the read, the cleanup and the caller's use of SESSIONS form one step, so a request that
    read an older password can neither add a session for it nor end a session of the newer one.
    Returns (password, digest). An empty password ends every session, so none comes back with the old password.
    An unreadable file (None) keeps the sessions: the Gallery stays locked, and the next read decides.
    """
    password = read_password(workspace)
    if password is None:
        return None, None
    expected = stored_digest(password) if password else None
    for key in [key for key, value in SESSIONS.items() if expected is None or not hmac.compare_digest(value, expected)]:
        del SESSIONS[key]
    return password, expected


def authenticated(cookies, workspace):
    token = (cookies.get(COOKIE) or '').strip()
    with SESSIONS_LOCK:
        password, expected = current_password(workspace)
        held = SESSIONS.get(token, b'')
    if password is None:
        return False
    if not password:
        return True
    return bool(held) and hmac.compare_digest(held, expected)


def guarded(path):
    return (path == '/api/gallery' or path.startswith('/api/gallery/')) and not path.startswith('/api/gallery/auth/')


class Login(BaseModel):
    password: str


def create_router(workspace, cookie_kwargs):
    router = APIRouter(prefix='/api/gallery/auth')

    @router.get('/status')
    def status(request: Request):
        password = read_password(workspace())
        return {'enabled': password != '', 'authenticated': authenticated(request.cookies, workspace())}

    @router.post('/login')
    def login(body: Login):
        given = digest(body.password)  # Slow on purpose; hash it before the lock.
        token = secrets.token_urlsafe(32)
        with SESSIONS_LOCK:
            password, expected = current_password(workspace())
            if password and hmac.compare_digest(given, expected):
                SESSIONS[token] = expected
                while len(SESSIONS) > MAX_SESSIONS:
                    SESSIONS.pop(next(iter(SESSIONS)))
        if password is None:
            raise HTTPException(503, 'The Gallery password file cannot be read')
        if not password:
            return {'enabled': False, 'authenticated': True}
        if not hmac.compare_digest(given, expected):
            raise HTTPException(403, 'Wrong Gallery password')
        response = JSONResponse({'enabled': True, 'authenticated': True})
        response.set_cookie(COOKIE, token, **cookie_kwargs())
        return response

    return router
