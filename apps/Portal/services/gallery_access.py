"""The Gallery password: MediaPilot's access password, kept on upgrade.

MediaPilot read MEDIAPILOT_ACCESS_PASSWORD from the environment first, then from apps/MediaPilot/.env, and treated a
placeholder as no password. The Gallery reads the same places, so a workspace that set only a MediaPilot password keeps
a locked Gallery, also with the ControlPilot password off. The ControlPilot login still applies in front of it.
Sessions end when ControlPilot restarts, as in MediaPilot.
"""
import hashlib
import hmac
import os
import secrets
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

KEY = 'MEDIAPILOT_ACCESS_PASSWORD'
PLACEHOLDERS = {'changeme', 'your_password_here', 'replace-me', 'replace_me', 'password'}
COOKIE = 'gallery_session'
SESSION_KEY = secrets.token_bytes(32)
LOCKED = {'detail': 'Gallery password required', 'gallery_locked': True}


def env_files(workspace):
    return [Path(workspace) / 'apps/MediaPilot/.env', Path('/opt/pilot/apps/MediaPilot/.env')]


def clean(raw):
    value = (raw or '').strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        value = value[1:-1].strip()
    return '' if value.lower() in PLACEHOLDERS else value


def read_password(workspace):
    if KEY in os.environ:  # Also when empty: an empty value clears the password, as in MediaPilot.
        return clean(os.environ[KEY])
    for path in env_files(workspace):
        if not path.is_file():
            continue
        try:
            lines = path.read_text(encoding='utf-8').splitlines()
        except (OSError, UnicodeDecodeError):
            return ''  # MediaPilot could not read it either and ran without a password.
        for line in lines:
            if line.strip().startswith(KEY + '='):
                return clean(line.strip().split('=', 1)[1])
        return ''  # MediaPilot loaded the first .env it found.
    return ''


def session(password):
    return hmac.new(SESSION_KEY, b'gallery:' + password.encode('utf-8'), hashlib.sha256).hexdigest()


def authenticated(cookies, workspace):
    password = read_password(workspace)
    if not password:
        return True
    return hmac.compare_digest((cookies.get(COOKIE) or '').strip(), session(password))


def guarded(path):
    return (path == '/api/gallery' or path.startswith('/api/gallery/')) and not path.startswith('/api/gallery/auth/')


class Login(BaseModel):
    password: str


def create_router(workspace, cookie_kwargs):
    router = APIRouter(prefix='/api/gallery/auth')

    @router.get('/status')
    def status(request: Request):
        return {'enabled': bool(read_password(workspace())), 'authenticated': authenticated(request.cookies, workspace())}

    @router.post('/login')
    def login(body: Login):
        password = read_password(workspace())
        if not password:
            return {'enabled': False, 'authenticated': True}
        given = hashlib.sha256(body.password.encode('utf-8')).digest()
        if not hmac.compare_digest(given, hashlib.sha256(password.encode('utf-8')).digest()):
            raise HTTPException(403, 'Wrong Gallery password')
        response = JSONResponse({'enabled': True, 'authenticated': True})
        response.set_cookie(COOKIE, session(password), **cookie_kwargs())
        return response

    return router
