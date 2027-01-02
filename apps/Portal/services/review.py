"""Review pins: the API behind the pin-feedback overlay. LP_REVIEW=1 or the Settings switch turns it on.

Reviewers type a name (no passwords); the overlay sends it in the x-feedback-key header.
Comments live in one JSON file under the workspace, so they survive a pod stop. Agents read it
directly: cat $WORKSPACE_ROOT/review/comments.json.
"""
import json
import math
import os
import re
import secrets
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse

MAX_BODY = 16 * 1024
MAX_COMMENTS = 2000
MAX_REPLIES = 10000
STATUSES = ('open', 'resolved')
ID = r'[A-Za-z0-9_-]{1,32}'
NAME = re.compile(r'[A-Za-z0-9_-]{1,40}')
NO_STORE = {'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', 'Pragma': 'no-cache', 'Expires': '0',
            'CDN-Cache-Control': 'no-store'}
SCRIPTS = Path(__file__).resolve().parents[1] / 'review'
MENTION = re.compile(r'(?:^|[^\w@])@([a-z0-9_]{1,40})\b', re.IGNORECASE)


def enabled(environ=os.environ):
    return environ.get('LP_REVIEW', '').strip().lower() in {'1', 'true', 'yes', 'on'}


def _now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _new_id():
    return secrets.token_urlsafe(6)


def _is_str(value, maximum, minimum=0):
    # A lone surrogate (half an emoji) can't be saved as UTF-8: refuse it here, not with a 500 on write.
    return (isinstance(value, str) and minimum <= len(value) <= maximum
            and not re.search('[\ud800-\udfff]', value))


def _is_num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _note_ok(value):
    return _is_str(value, 2000, 1) and bool(value.strip())


def _bad(message):
    raise HTTPException(status_code=400, detail=message)


def validate_create(body):
    """A new comment's fields, unknown ones dropped, or 400. Mirrors pin-feedback's server.js."""
    if not isinstance(body, dict):
        _bad('body must be a JSON object')
    path = body.get('path')
    # A path like //host, or one with a backslash, would make the overlay's link leave this site.
    if (not _is_str(path, 500, 1) or path[0] not in '#/' or path.startswith('//') or '\\' in path
            or re.search(r'[\x00-\x1f\x7f]', path)):
        _bad('path must start with # or / and stay on this site (max 500)')
    for field, maximum in (('screen', 60), ('demo', 60), ('selector', 500), ('snippet', 200), ('sha', 64)):
        if not _is_str(body.get(field), maximum):
            _bad(f'{field} must be a string (max {maximum})')
    if not _note_ok(body.get('note')):
        _bad('note must be 1..2000 chars')
    url = body.get('url')
    if url is not None and (not _is_str(url, 1000) or not re.match(r'https?://', url)):
        _bad('url must be an http(s) URL (max 1000)')
    rect, viewport, point = body.get('rect'), body.get('viewport'), body.get('point')
    if not isinstance(rect, dict) or not all(_is_num(rect.get(k)) for k in 'xywh'):
        _bad('rect must be {x,y,w,h} numbers')
    if not isinstance(viewport, dict) or not all(_is_num(viewport.get(k)) for k in 'wh'):
        _bad('viewport must be {w,h} numbers')
    if point is not None and (not isinstance(point, dict)
                              or not all(_is_num(point.get(k)) and 0 <= point[k] <= 1 for k in 'xy')):
        _bad('point must be {x,y} fractions 0..1')
    value = {k: body[k] for k in ('path', 'screen', 'demo', 'selector', 'snippet', 'note', 'sha')}
    if url:
        value['url'] = url
    value['rect'] = {k: rect[k] for k in 'xywh'}
    if point is not None:
        value['point'] = {k: point[k] for k in 'xy'}
    value['viewport'] = {k: viewport[k] for k in 'wh'}
    return value


def _entry_ok(entry):
    return isinstance(entry, dict) and all(isinstance(entry.get(k), str) for k in ('id', 'author', 'note'))


class ReviewStore:
    """One JSON file, read and replaced whole under a lock. A file that can't be read is an error, never empty."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()

    def _read(self):
        try:
            text = self.path.read_text(encoding='utf-8')
        except FileNotFoundError:
            return {'comments': []}
        except UnicodeDecodeError:
            raise HTTPException(status_code=503, detail='review store is not UTF-8; fix or move it')
        except OSError as e:
            raise HTTPException(status_code=503, detail=f'review store unreadable: {e.strerror or e}')
        try:
            data = json.loads(text)
        except ValueError:
            raise HTTPException(status_code=503, detail='review store is not valid JSON; fix or move it')
        if not isinstance(data, dict) or not isinstance(data.get('comments'), list):
            raise HTTPException(status_code=503, detail='review store has no comments list; fix or move it')
        if not all(_entry_ok(c) and isinstance(c.get('replies', []), list) and all(_entry_ok(r) for r in c.get('replies', []))
                   for c in data['comments']):
            raise HTTPException(status_code=503, detail='review store has a malformed comment; fix or move it')
        return data

    def _write(self, data):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix='.comments-', suffix='.tmp', dir=self.path.parent)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def read(self):
        with self.lock:
            return self._read()

    def change(self, fn):
        """Run fn(data) on a fresh read and save it; fn's return value is returned."""
        with self.lock:
            data = self._read()
            result = fn(data)
            try:
                self._write(data)
            except OSError as e:
                raise HTTPException(status_code=503, detail=f'review store not saved: {e.strerror or e}')
            return result


def _author(request: Request):
    name = unquote(request.headers.get('x-feedback-key', '')).strip()
    if not NAME.fullmatch(name):
        raise HTTPException(status_code=401, detail='type a name: 1 to 40 letters, digits, - or _')
    return name.lower()


async def _body(request: Request):
    raw = await request.body()
    if len(raw) > MAX_BODY:
        raise HTTPException(status_code=413, detail='body too large')
    try:
        return json.loads(raw, parse_constant=lambda c: _bad(f'{c} is not allowed'))
    except ValueError:
        _bad('invalid JSON')


def _mentions(text, authors):
    return sorted({m.lower() for m in MENTION.findall(text) if m.lower() in authors})


def _out(comment, authors):
    replies = [{**r, 'mentions': _mentions(r['note'], authors)} for r in comment.get('replies', [])]
    return {**comment, 'mentions': _mentions(comment['note'], authors), 'replies': replies,
            'unseen': False, 'mentioned': False}


def _authors(data, author):
    names = {author}
    for c in data['comments']:
        names.add(c.get('author', ''))
        names.update(r.get('author', '') for r in c.get('replies', []))
    return sorted(n for n in names if n)


def _find(data, comment_id):
    for c in data['comments']:
        if c.get('id') == comment_id:
            return c
    raise HTTPException(status_code=404, detail='unknown comment')


def _set_status(comment, status, sha):
    comment['status'] = status
    comment.pop('resolved', None)
    if status == 'resolved' and sha:
        comment['resolved'] = sha


def _check_status(body):
    if body.get('status') is not None and body['status'] not in STATUSES:
        _bad('status must be open or resolved')
    if body.get('sha') is not None and not _is_str(body['sha'], 64):
        _bad('sha must be a string (max 64)')


def create_router(store_path: Path) -> APIRouter:
    store = ReviewStore(store_path)
    router = APIRouter(prefix='/api/review')

    @router.get('')
    def list_comments(request: Request):
        author = _author(request)
        data = store.read()
        authors = _authors(data, author)
        return {'author': author, 'authors': authors, 'comments': [_out(c, authors) for c in data['comments']]}

    @router.post('')
    async def create_comment(request: Request):
        author = _author(request)
        value = validate_create(await _body(request))

        def add(data):
            if len(data['comments']) >= MAX_COMMENTS:
                _bad('comment limit reached')
            comment = {**value, 'id': _new_id(), 'author': author, 'at': _now(), 'status': 'open', 'replies': []}
            data['comments'].append(comment)
            return _out(comment, _authors(data, author))

        return JSONResponse(status_code=201, content={'comment': store.change(add)})

    @router.post('/seen')
    async def seen(request: Request):
        # The overlay marks comments seen; this server keeps no per-person read state.
        _author(request)
        return {'ok': True}

    @router.post('/{comment_id}/replies')
    async def reply(comment_id: str, request: Request):
        author = _author(request)
        if not re.fullmatch(ID, comment_id):
            raise HTTPException(status_code=404, detail='unknown comment')
        body = await _body(request)
        if not isinstance(body, dict) or not _note_ok(body.get('note')):
            _bad('note must be 1..2000 chars')
        _check_status(body)

        def add(data):
            comment = _find(data, comment_id)
            if sum(len(c.get('replies', [])) for c in data['comments']) >= MAX_REPLIES:
                _bad('reply limit reached')
            comment.setdefault('replies', []).append({'id': _new_id(), 'at': _now(), 'author': author, 'note': body['note']})
            if body.get('status'):
                _set_status(comment, body['status'], body.get('sha'))
            return _out(comment, _authors(data, author))

        return JSONResponse(status_code=201, content={'comment': store.change(add)})

    @router.patch('/{comment_id}')
    async def patch_comment(comment_id: str, request: Request):
        author = _author(request)
        if not re.fullmatch(ID, comment_id):
            raise HTTPException(status_code=404, detail='unknown comment')
        body = await _body(request)
        if not isinstance(body, dict):
            _bad('body must be a JSON object')
        if 'note' in body and 'status' in body:
            _bad('send note or status, not both')
        if 'note' in body:
            if not _note_ok(body['note']):
                _bad('note must be 1..2000 chars')
        elif body.get('status') not in STATUSES:
            _bad('status must be open or resolved')
        _check_status(body)

        def edit(data):
            comment = _find(data, comment_id)
            if 'note' in body:
                if comment.get('author') != author:
                    raise HTTPException(status_code=403, detail='you can only edit your own comments')
                comment['note'] = body['note']
                comment['edited'] = _now()
            else:
                _set_status(comment, body['status'], body.get('sha'))
            return _out(comment, _authors(data, author))

        return {'comment': store.change(edit)}

    @router.patch('/{comment_id}/replies/{reply_id}')
    async def patch_reply(comment_id: str, reply_id: str, request: Request):
        author = _author(request)
        if not re.fullmatch(ID, comment_id) or not re.fullmatch(ID, reply_id):
            raise HTTPException(status_code=404, detail='unknown reply')
        body = await _body(request)
        if not isinstance(body, dict) or not _note_ok(body.get('note')):
            _bad('note must be 1..2000 chars')

        def edit(data):
            comment = _find(data, comment_id)
            found = next((r for r in comment.get('replies', []) if r.get('id') == reply_id), None)
            if found is None:
                raise HTTPException(status_code=404, detail='unknown reply')
            if found.get('author') != author:
                raise HTTPException(status_code=403, detail='you can only edit your own replies')
            found['note'] = body['note']
            found['edited'] = _now()
            return _out(comment, _authors(data, author))

        return {'comment': store.change(edit)}

    return router


def add_routes(app, store_path: Path, is_on, portal_html, tagpilot_index):
    """Add the overlay to every ControlPilot and TagPilot page, and its API. is_on() is asked on each request,
    so the Settings switch needs no restart. Off, the API and scripts answer 404 and the pages come as they are."""
    def require_on():
        if not is_on():
            raise HTTPException(status_code=404, detail='Not Found')

    app.include_router(create_router(store_path), dependencies=[Depends(require_on)])

    def script(name):
        def serve():
            require_on()
            return FileResponse(SCRIPTS / name, media_type='text/javascript', headers=NO_STORE)
        return serve

    def page(html, right=12, hooks=''):
        if not is_on():
            return HTMLResponse(html, headers=NO_STORE)
        # TagPilot runs in an iframe on the #tagpilot page; its dock sits left of ControlPilot's own.
        tag = hooks + ('<script src="/review/pin-feedback.js?v=20261221a" data-endpoint="/api/review" '
                       f'data-auth="name" data-list="off" data-right="{right}" defer></script>')
        head, sep, tail = html.rpartition('</body>')
        return HTMLResponse(head + tag + sep + tail if sep else html + tag, headers=NO_STORE)

    def portal_page():
        return page(portal_html(), hooks='<script src="/review/controlpilot-hooks.js?v=20261211a" defer></script>')

    def tagpilot_page():
        try:
            return page(tagpilot_index().read_text(encoding='utf-8'), right=150)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail='Not Found')

    for url, endpoint in (('/review/pin-feedback.js', script('pin-feedback.js')),
                          ('/review/controlpilot-hooks.js', script('controlpilot-hooks.js')),
                          ('/', portal_page), ('/index.html', portal_page),
                          ('/tagpilot/', tagpilot_page), ('/tagpilot/index.html', tagpilot_page)):
        app.add_api_route(url, endpoint, methods=['GET'], include_in_schema=False)
