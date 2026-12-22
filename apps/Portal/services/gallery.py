"""Gallery index: every image and video in outputs/comfy and outputs/invoke, in SQLite with FTS5.

One background thread scans both folders at start and every 60 s, reads new or changed files and drops files that
are gone. Save to Gallery and finished upscales add their file at once. Files never move: likes, tags and
collections are rows in config/gallery/gallery.db. The first scan that reads every folder imports MediaPilot's likes,
and each MediaPilot folder becomes a collection, in one transaction that runs once. A liked or collected file that the
scan could not index yet (still written, unreadable) stays in import_pending, and later scans apply it once.
MediaPilot itself is no longer part of LoRA Pilot: the Gallery page replaced it.
"""
import base64
import io
import json
import logging
import os
import re
import shlex
import sqlite3
import subprocess
import tempfile
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import httpx
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, ValidationError
from starlette.background import BackgroundTask

from .comfy_access import internal_headers
from .comfy_queue import queue_jobs
from .gallery_metadata import GRAPH_LIMIT, model_name, parse_object, read_metadata
from .service_registry import local_url
from .training_runs import under

log = logging.getLogger(__name__)
IMAGE_EXTS = ('.png', '.jpg', '.jpeg', '.webp')
VIDEO_EXTS = ('.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi')
SOURCES = ('generate', 'lora_test', 'upscaled', 'comfy', 'invoke')
SCAN_EVERY = 60
YOUNG = 2  # Seconds: a file this new may still be written. The next scan reads it.
UNREADABLE_GRACE = 120  # Seconds an unreadable image gets to finish before it is listed as unreadable.
SUBMIT_GRACE = 120
BATCH = 500
MAX_IDS, MAX_DOWNLOAD, MAX_UPSCALE = 1000, 500, 50
MAX_DEPTH = 32
SKIP_DIRS = {'_thumbs'}
OWN_FOLDERS = {'LoRA-Pilot', 'mediapilot-upscaled'}  # Never a MediaPilot folder to import as a collection.
GENERATE_WORK = 'LoRA-Pilot/generate'  # Generate's own output folder: jobs move images out of it at once.
UPSCALE_PREFIX = 'LoRA-Pilot/Upscaled'
CLIENT_ID = 'controlpilot-gallery'
UPSCALE_WORKFLOW = {  # ImageScaleBy lanczos ×2, as MediaPilot's example. config/gallery/upscale-workflow.json overrides it.
    '1': {'class_type': 'LoadImage', 'inputs': {'image': '__INPUT_IMAGE__'}},
    '2': {'class_type': 'ImageScaleBy', 'inputs': {'image': ['1', 0], 'upscale_method': 'lanczos', 'scale_by': 2}},
    '3': {'class_type': 'SaveImage', 'inputs': {'images': ['2', 0], 'filename_prefix': '__OUTPUT_PREFIX__'}},
}
FTS_COLUMNS = ('prompt', 'negative', 'loras_text', 'model', 'sampler', 'scheduler', 'name', 'tags_text')
FIELDS = {'prompt': 'prompt', 'lora': 'loras_text', 'model': 'model', 'sampler': 'sampler', 'scheduler': 'scheduler',
          'tag': 'tags_text', 'name': 'name'}
NUMERIC = re.compile(r'^(steps|cfg|seed)\s*(<=|>=|=|:|<|>)\s*(-?\d+(?:\.\d+)?)$', re.IGNORECASE)
TEST_IMAGE = re.compile(r'LoRA-Pilot/[a-f0-9]{32}/[A-Za-z0-9][A-Za-z0-9_.-]{0,200}\.(?:png|jpe?g|webp)')
LABEL = re.compile(r'^[^\x00-\x1f\x7f]{1,100}$')
SCHEMA = f"""
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, folder TEXT NOT NULL,
  kind TEXT NOT NULL, source TEXT NOT NULL, origin_id TEXT, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL,
  readable INTEGER NOT NULL DEFAULT 1, width INTEGER, height INTEGER, model TEXT, prompt TEXT, negative TEXT,
  seed INTEGER, steps INTEGER, cfg REAL, sampler TEXT, scheduler TEXT, graph INTEGER NOT NULL DEFAULT 0,
  loras_text TEXT NOT NULL DEFAULT '', tags_text TEXT NOT NULL DEFAULT '', liked INTEGER NOT NULL DEFAULT 0,
  indexed_at REAL NOT NULL, UNIQUE (root, path));
CREATE INDEX IF NOT EXISTS files_newest ON files (mtime_ns, id);
CREATE INDEX IF NOT EXISTS files_name ON files (name COLLATE NOCASE, id);
CREATE INDEX IF NOT EXISTS files_source ON files (source);
CREATE TABLE IF NOT EXISTS file_loras (file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  name TEXT NOT NULL, strength REAL, PRIMARY KEY (file_id, name));
CREATE INDEX IF NOT EXISTS file_loras_name ON file_loras (name);
CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS file_tags (file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY (file_id, tag_id));
CREATE TABLE IF NOT EXISTS collections (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL, imported_from TEXT);
CREATE TABLE IF NOT EXISTS collection_files (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE, PRIMARY KEY (collection_id, file_id));
CREATE INDEX IF NOT EXISTS collection_files_file ON collection_files (file_id);
CREATE TABLE IF NOT EXISTS import_pending (root TEXT NOT NULL, path TEXT NOT NULL, collection_id INTEGER NOT NULL
  DEFAULT 0, PRIMARY KEY (root, path, collection_id));
CREATE TABLE IF NOT EXISTS upscales (id TEXT PRIMARY KEY, file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  name TEXT NOT NULL, prompt_id TEXT NOT NULL, status TEXT NOT NULL, error TEXT, unconfirmed INTEGER NOT NULL DEFAULT 0,
  output_id INTEGER REFERENCES files(id) ON DELETE SET NULL, created_at TEXT NOT NULL, finished_at TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5({', '.join(FTS_COLUMNS)}, content='files', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS files_fts_insert AFTER INSERT ON files BEGIN
  INSERT INTO files_fts (rowid, {', '.join(FTS_COLUMNS)}) VALUES (new.id, {', '.join('new.' + c for c in FTS_COLUMNS)}); END;
CREATE TRIGGER IF NOT EXISTS files_fts_delete AFTER DELETE ON files BEGIN
  INSERT INTO files_fts (files_fts, rowid, {', '.join(FTS_COLUMNS)}) VALUES ('delete', old.id, {', '.join('old.' + c for c in FTS_COLUMNS)}); END;
CREATE TRIGGER IF NOT EXISTS files_fts_update AFTER UPDATE OF {', '.join(FTS_COLUMNS)} ON files BEGIN
  INSERT INTO files_fts (files_fts, rowid, {', '.join(FTS_COLUMNS)}) VALUES ('delete', old.id, {', '.join('old.' + c for c in FTS_COLUMNS)});
  INSERT INTO files_fts (rowid, {', '.join(FTS_COLUMNS)}) VALUES (new.id, {', '.join('new.' + c for c in FTS_COLUMNS)}); END;
"""
# The nodes ControlPilot's Open in ComfyUI accepts. Keep it equal to allowedNodes in apps/ComfyPilot/web/comparison.js.
COMFY_NODES = frozenset({
    'CheckpointLoaderSimple', 'UNETLoader', 'DualCLIPLoader', 'VAELoader', 'LoraLoader', 'EmptyLatentImage',
    'EmptySD3LatentImage', 'CLIPTextEncode', 'FluxGuidance', 'KSampler', 'VAEDecode', 'SaveImage', 'CLIPLoader',
    'TripleCLIPLoader', 'ModelSamplingSD3', 'ModelSamplingAuraFlow', 'EmptyHunyuanImageLatent'})
MAX_COMFY_NODES = 512
REQUEST_OPTIONAL = ('negative', 'loras', 'width', 'height', 'steps', 'cfg', 'sampler', 'scheduler', 'seed')
LIST_COLUMNS = ('id', 'root', 'path', 'name', 'folder', 'kind', 'source', 'origin_id', 'mtime_ns', 'size', 'readable',
                'width', 'height', 'model', 'prompt', 'seed', 'steps', 'cfg', 'sampler', 'scheduler', 'liked')


def now():
    return datetime.now(timezone.utc).isoformat()


def classify(root, path):
    """Return (source, origin id) of a file from where it is."""
    if root == 'invoke':
        return 'invoke', None
    parts = path.split('/')
    if parts[0] == 'mediapilot-upscaled':
        return 'upscaled', None
    if parts[0] == 'LoRA-Pilot' and len(parts) > 2:
        if parts[1] == 'Generate':
            stem = Path(parts[-1]).stem
            return 'generate', stem if re.fullmatch(r'[a-f0-9]{32}', stem) else None
        if parts[1] == 'Upscaled':
            return 'upscaled', None
        return 'lora_test', parts[1]
    return 'comfy', None


def parse_search(raw):
    """MediaPilot's search syntax: words, field:value (prompt, lora, model, sampler, scheduler, tag, name) and
    steps/cfg/seed with =, <, >, <=, >=. Return (FTS5 query or None, [(column, operator, number)])."""
    try:
        tokens = shlex.split(raw or '')
    except ValueError:
        tokens = (raw or '').split()
    terms, numbers = [], []
    for token in tokens:
        if match := NUMERIC.match(token.strip()):
            field, operator, value = match.groups()
            numbers.append((field.lower(), '=' if operator == ':' else operator, float(value)))
            continue
        field, _, value = token.partition(':')
        column = FIELDS.get(field.strip().lower()) if value else None
        for word in re.findall(r'\w+', value if column else token):
            phrase = '"' + word.replace('"', '""') + '"*'
            terms.append(f'{column} : {phrase}' if column else phrase)
    return (' AND '.join(terms) or None), numbers


def encode_cursor(values):
    return base64.urlsafe_b64encode(json.dumps(values).encode()).decode().rstrip('=')


def decode_cursor(cursor):
    try:
        values = json.loads(base64.urlsafe_b64decode(cursor + '=' * (-len(cursor) % 4)))
    except (ValueError, TypeError):
        raise HTTPException(400, 'Invalid cursor')
    if (not isinstance(values, list) or len(values) != 2 or not isinstance(values[1], int)
            or not isinstance(values[0], (int, str)) or isinstance(values[0], bool)):
        raise HTTPException(400, 'Invalid cursor')
    return values


def label(value, what):
    value = (value or '').strip()
    if not LABEL.fullmatch(value):
        raise HTTPException(400, f'A {what} name has 1 to 100 characters and no control characters')
    return value


class Ids(BaseModel):
    ids: list[int] = Field(min_length=1, max_length=MAX_IDS)


class Like(Ids):
    liked: bool = True


class TagChange(Ids):
    add: list[str] = Field(default=[], max_length=20)
    remove: list[str] = Field(default=[], max_length=20)


class SavePath(BaseModel):
    path: str = Field(min_length=1, max_length=300)


class Name(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class Membership(Ids):
    remove: bool = False


class Gallery:
    def __init__(self, workspace, mediapilot_db=None):
        self.workspace = Path(workspace).resolve()
        self.roots = {'comfy': self.workspace / 'outputs/comfy', 'invoke': self.workspace / 'outputs/invoke'}
        self.db_path = Path(os.environ.get('GALLERY_DB_FILE') or self.workspace / 'config/gallery/gallery.db')
        self.thumbs = self.workspace / 'cache/gallery/thumbs'
        self.workflow_file = self.workspace / 'config/gallery/upscale-workflow.json'
        self.mediapilot_db = Path(mediapilot_db or os.environ.get('MEDIAPILOT_DB_FILE')
                                  or self.workspace / 'config/mediapilot/data.db')
        self.write_lock = threading.Lock()  # One writer; readers use WAL and never wait for it.
        self.scan_lock = threading.Lock()
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.thread = None
        self.ready = False
        self.state = dict(scanning=False, last_scan_at=None, last_scan_seconds=None, skipped_names=0,
                          unreadable_folders=[], error=None, rebuilt_at=None)
        self.found = None  # {root: {path: stat}} of the last scan that read every folder, for the import.
        self.slow_since = None
        self.busy_timeout = 10  # Seconds a reader or writer waits for a lock; a network volume can be slow.

    # Database

    def connect(self):
        db = sqlite3.connect(self.db_path, timeout=self.busy_timeout, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys = ON')
        return db

    def open(self):
        """Create or check the database. A file SQLite cannot read is moved aside and the index is built again."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            self.create()
        except sqlite3.OperationalError:
            raise  # Locked or busy: not damage. The caller retries.
        except sqlite3.DatabaseError as error:
            self.move_aside(error)
            self.create()
        self.ready = True

    def create(self):
        db = self.connect()
        try:
            # WAL lets the API read while the scan writes. A network volume without shared memory keeps rollback mode.
            db.execute('PRAGMA journal_mode = WAL')
            db.execute('PRAGMA synchronous = NORMAL')
            db.executescript(SCHEMA)
            if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
                raise sqlite3.DatabaseError('quick_check failed')
        finally:
            db.close()

    def move_aside(self, error):
        stamp = datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')
        log.error('Gallery index %s is damaged (%s). Moving it aside and building it again.', self.db_path, error)
        for suffix in ('', '-wal', '-shm'):
            path = Path(str(self.db_path) + suffix)
            if path.exists():
                path.replace(Path(f'{self.db_path}.damaged-{stamp}{suffix}'))
        self.state['rebuilt_at'] = now()  # Likes, tags and collections of the old file are not in the new index.
        self.ready = False

    @contextmanager
    def reading(self):
        if not self.ready:
            raise HTTPException(503, 'The Gallery index is starting. Try again in a moment.')
        try:
            db = self.connect()
        except sqlite3.Error:
            raise HTTPException(503, 'The Gallery index is unavailable. Try again in a moment.')
        try:
            yield db
        except sqlite3.OperationalError as error:
            if 'fts5' in str(error):
                raise HTTPException(400, 'The search could not be read. Remove special characters and try again.')
            raise HTTPException(503, 'The Gallery index is busy. Try again in a moment.')
        except sqlite3.IntegrityError:
            raise HTTPException(409, 'The Gallery changed at the same time. Try again.')
        except sqlite3.DatabaseError:
            self.ready = False
            self.wake.set()  # The scan thread checks the file and rebuilds it.
            raise HTTPException(503, 'The Gallery index is damaged and is built again. Try again in a minute.')
        finally:
            db.close()

    @contextmanager
    def writing(self):
        with self.write_lock, self.reading() as db:
            db.execute('BEGIN IMMEDIATE')
            try:
                yield db
            except BaseException:
                db.execute('ROLLBACK')
                raise
            db.execute('COMMIT')

    # Scan

    def walk(self, root):
        """Return ({path: (mtime_ns, size)}, folders that could not be read completely, names skipped)."""
        found, incomplete, skipped = {}, set(), 0
        stack = [('', root, 0)]
        while stack:
            relative, folder, depth = stack.pop()
            try:
                entries = list(os.scandir(folder))
            except OSError:
                incomplete.add(relative)
                continue
            for entry in entries:
                name = entry.name
                if name.startswith('.'):
                    continue
                try:
                    name.encode('utf-8')
                except UnicodeEncodeError:
                    skipped += 1  # SQLite and JSON need UTF-8. Rename the file to list it.
                    continue
                path = f'{relative}/{name}' if relative else name
                try:
                    if entry.is_symlink():
                        continue  # A link can point outside the media folder or into a loop.
                    if entry.is_dir(follow_symlinks=False):
                        if name in SKIP_DIRS or (root == self.roots['comfy'] and path == GENERATE_WORK):
                            continue
                        if depth >= MAX_DEPTH:
                            incomplete.add(path)
                            continue
                        stack.append((path, entry.path, depth + 1))
                    elif name.lower().endswith(IMAGE_EXTS + VIDEO_EXTS):
                        stat = entry.stat(follow_symlinks=False)
                        found[path] = (stat.st_mtime_ns, stat.st_size)
                except OSError:
                    continue  # Deleted while the scan ran.
        return found, incomplete, skipped

    def record(self, root, path, stat, extra=None):
        """Read one file. Return the row, or None when it should be read again by the next scan."""
        mtime_ns, size = stat
        kind = 'video' if path.lower().endswith(VIDEO_EXTS) else 'image'
        young = time.time() - mtime_ns / 1e9 < UNREADABLE_GRACE
        meta, readable = ({}, True) if kind == 'video' else read_metadata(self.roots[root] / path, verify=young)
        if not readable and (young or not (self.roots[root] / path).is_file()):
            return None  # Still being written, or deleted while the scan ran.
        meta.update(extra or {})
        source, origin = classify(root, path)
        loras = [item for item in meta.get('loras') or [] if isinstance(item, dict) and item.get('name')]
        folder, _, name = path.rpartition('/')
        return dict(root=root, path=path, name=name, folder=folder, kind=kind, source=source, origin_id=origin,
                    mtime_ns=mtime_ns, size=size, readable=int(readable), width=meta.get('width'),
                    height=meta.get('height'), model=meta.get('model'), prompt=meta.get('prompt'),
                    negative=meta.get('negative'), seed=meta.get('seed'), steps=meta.get('steps'), cfg=meta.get('cfg'),
                    sampler=meta.get('sampler'), scheduler=meta.get('scheduler'), graph=int(bool(meta.get('graph'))),
                    loras_text=' '.join(item['name'] for item in loras), loras=loras, indexed_at=time.time())

    def store(self, db, row, file_id=None):
        loras = row.pop('loras')
        columns = list(row)
        if file_id is not None:
            # The row may be gone (deleted meanwhile), or its new path indexed already (Save to Gallery during a rename).
            clash = db.execute('SELECT id FROM files WHERE root = ? AND path = ?', (row['root'], row['path'])).fetchone()
            if clash and clash[0] != file_id:
                file_id = None
            elif not db.execute(f'UPDATE files SET {", ".join(f"{c} = ?" for c in columns)} WHERE id = ?',
                                [row[c] for c in columns] + [file_id]).rowcount:
                file_id = None
        if file_id is None:
            file_id = db.execute(
                f'INSERT INTO files ({", ".join(columns)}) VALUES ({", ".join("?" * len(columns))}) '
                f'ON CONFLICT (root, path) DO UPDATE SET {", ".join(f"{c} = excluded.{c}" for c in columns)} '
                'RETURNING id', [row[c] for c in columns]).fetchone()[0]
        db.execute('DELETE FROM file_loras WHERE file_id = ?', (file_id,))
        db.executemany('INSERT OR IGNORE INTO file_loras (file_id, name, strength) VALUES (?, ?, ?)',
                       [(file_id, item['name'], item.get('strength')) for item in loras])
        return file_id

    def scan(self):
        """One full pass over both folders. Safe to run while files change: each step checks the disk again."""
        if not self.scan_lock.acquire(blocking=False):
            return False
        started = time.monotonic()
        self.state['scanning'] = True
        try:
            skipped, unreadable, seen = 0, [], {}
            for root_name, root in self.roots.items():
                if not root.is_dir():
                    continue  # A missing or unmounted folder must not empty the index.
                found, incomplete, names = self.walk(root)
                skipped += names
                unreadable += [f'{root_name}/{path}'.rstrip('/') for path in sorted(incomplete)]
                seen[root_name] = found
                self.sync(root_name, root, found, incomplete)
            self.found = None if unreadable else seen
            self.state.update(last_scan_at=now(), last_scan_seconds=round(time.monotonic() - started, 2),
                              skipped_names=skipped, unreadable_folders=unreadable[:20])
            return True
        finally:
            self.state['scanning'] = False
            self.scan_lock.release()

    def sync(self, root_name, root, found, incomplete):
        with self.reading() as db:
            known = {row['path']: row for row in db.execute(
                'SELECT id, path, mtime_ns, size FROM files WHERE root = ?', (root_name,))}
        cutoff = time.time_ns() - YOUNG * 10**9
        todo = [path for path, stat in found.items()
                if stat[0] < cutoff and (path not in known or (known[path]['mtime_ns'], known[path]['size']) != stat)]

        def kept(path):
            return any(path == folder or path.startswith(folder + '/') for folder in incomplete) or '' in incomplete

        gone = {path: row for path, row in known.items() if path not in found and not kept(path)}
        # A rename keeps mtime and size: move the row, so likes, tags and collections follow the file.
        moved, by_stat = {}, {}
        for path, row in gone.items():
            by_stat.setdefault((row['mtime_ns'], row['size']), []).append(row['id'])
        for path in todo:
            if path not in known and len(ids := by_stat.get(found[path], [])) == 1:
                moved[path] = ids.pop()
        for start in range(0, len(todo), BATCH):
            rows = []
            for path in todo[start:start + BATCH]:
                row = self.record(root_name, path, found[path])
                if row is not None:
                    rows.append((path, row))
            with self.writing() as db:
                for path, row in rows:
                    target = moved.get(path) or (known[path]['id'] if path in known else None)
                    self.store(db, row, target)
        renamed = set(moved.values())
        dropped = [row['id'] for path, row in gone.items() if row['id'] not in renamed and not os.path.lexists(root / path)]
        for start in range(0, len(dropped), BATCH):
            with self.writing() as db:
                db.executemany('DELETE FROM files WHERE id = ?', [(file_id,) for file_id in dropped[start:start + BATCH]])
            for file_id in dropped[start:start + BATCH]:
                self.drop_thumbs(file_id)

    def add(self, root_name, path, extra=None):
        """Index one file now (Save to Gallery, a finished upscale). Return its id, or None; the scan retries."""
        try:
            target = under(self.roots[root_name], self.roots[root_name] / path)
            stat = target.stat()
            row = self.record(root_name, target.relative_to(self.roots[root_name].resolve()).as_posix(),
                              (stat.st_mtime_ns, stat.st_size), extra)
            if row is None:
                return None
            with self.writing() as db:
                return self.store(db, row)
        except (OSError, HTTPException, sqlite3.Error):
            log.warning('Gallery could not index %s now; the next scan adds it', path, exc_info=True)
            return None

    # MediaPilot import

    def import_mediapilot(self):
        """Once: MediaPilot likes become favourites and each MediaPilot folder a collection. Files stay where they are.

        It runs in one transaction after a scan that read every folder. A crash rolls it back and the next start runs
        it again. Each liked or collected file on disk becomes one import_pending row. The import applies a row once its
        file is indexed and then deletes it (retry_import), so a like the user removes later never comes back.
        """
        found = self.found
        if found is None:
            return False  # The last scan missed a folder: wait for one that read them all.
        with self.reading() as db:
            if db.execute("SELECT 1 FROM meta WHERE key = 'mediapilot_import'").fetchone():
                return False
        likes, note = [], 'no MediaPilot database'
        if self.mediapilot_db.is_file():
            try:
                source = sqlite3.connect(f'file:{self.mediapilot_db}?mode=ro', uri=True, timeout=5)
                try:
                    likes = [row[0] for row in source.execute('SELECT filename FROM likes') if isinstance(row[0], str)]
                    note = f'{len(likes)} likes'
                finally:
                    source.close()
            except sqlite3.OperationalError as error:
                if 'locked' in str(error) or 'busy' in str(error):
                    raise  # MediaPilot writes right now: try again with the next scan.
                note = f'MediaPilot database unreadable: {error}'
            except sqlite3.DatabaseError as error:
                note = f'MediaPilot database unreadable: {error}'
        on_disk = set(self.folders())  # File I/O before the write lock: a network volume can be slow.
        with self.writing() as db:
            if db.execute("SELECT 1 FROM meta WHERE key = 'mediapilot_import'").fetchone():
                return False
            pending = set()
            comfy = found.get('comfy', {})
            for key in likes:
                prefix, _, path = key.partition('/')
                if prefix in ('output', 'invoke') and path:
                    pending.add(('comfy' if prefix == 'output' else 'invoke', path, 0))
                else:  # Older MediaPilot versions kept only the file name; it liked that name in every folder.
                    for root, paths in found.items():
                        pending.update((root, path, 0) for path in paths if path.rpartition('/')[2] == key)
            folders = sorted(on_disk | {row[0] for row in db.execute(
                "SELECT DISTINCT folder FROM files WHERE root = 'comfy' AND source = 'comfy' AND folder != ''")
                if row[0].split('/')[0] not in OWN_FOLDERS})
            for folder in folders:
                name = folder if LABEL.fullmatch(folder) else folder[:100]
                db.execute('INSERT OR IGNORE INTO collections (name, created_at, imported_from) VALUES (?, ?, ?)',
                           (name, now(), folder))
                collection = db.execute('SELECT id FROM collections WHERE name = ?', (name,)).fetchone()[0]
                pending.update(('comfy', path, collection) for path in comfy if path.rpartition('/')[0] == folder)
            db.executemany('INSERT OR IGNORE INTO import_pending (root, path, collection_id) VALUES (?, ?, ?)', pending)
            db.execute("INSERT INTO meta (key, value) VALUES ('mediapilot_import', ?)",
                       (json.dumps(dict(at=now(), note=note, collections=len(folders))),))
            self.apply_pending(db, found)
        return True

    def retry_import(self):
        """Apply the import rows whose file a later scan indexed. Rows of a file that is gone from disk are dropped."""
        found = self.found
        if found is None:
            return  # A folder could not be read: its files may still be there.
        with self.reading() as db:
            if not db.execute('SELECT 1 FROM import_pending LIMIT 1').fetchone():
                return
        with self.writing() as db:
            self.apply_pending(db, found)

    def apply_pending(self, db, found):
        for root, path, collection in db.execute('SELECT root, path, collection_id FROM import_pending').fetchall():
            row = db.execute('SELECT id FROM files WHERE root = ? AND path = ?', (root, path)).fetchone()
            if row is None and path in found.get(root, {}):
                continue  # On disk but not indexed yet (still written or unreadable): the next scan retries.
            if row is not None and collection:
                db.execute('INSERT OR IGNORE INTO collection_files (collection_id, file_id) SELECT id, ? FROM collections '
                           'WHERE id = ?', (row[0], collection))
            elif row is not None:
                db.execute('UPDATE files SET liked = 1 WHERE id = ?', (row[0],))
            db.execute('DELETE FROM import_pending WHERE root = ? AND path = ? AND collection_id = ?',
                       (root, path, collection))

    def folders(self):
        """MediaPilot's folders: every folder under outputs/comfy, also empty ones, except LoRA Pilot's own."""
        root, result = self.roots['comfy'], []
        for folder, names, _ in os.walk(root):
            relative = Path(folder).relative_to(root).as_posix()
            names[:] = [name for name in names if not name.startswith('.') and name not in SKIP_DIRS
                        and not os.path.islink(os.path.join(folder, name))
                        and not (relative == '.' and name in OWN_FOLDERS)
                        and relative.count('/') < MAX_DEPTH]
            if relative != '.':
                try:
                    relative.encode('utf-8')
                except UnicodeEncodeError:
                    continue
                result.append(relative)
        return result

    # Thread

    def step(self):
        if not self.ready:
            self.open()
        if self.scan() and not self.import_mediapilot():
            self.retry_import()

    def work(self):
        next_scan = 0.0
        while not self.stopping.is_set():
            try:
                if time.monotonic() >= next_scan or not self.ready:
                    self.step()
                    next_scan = time.monotonic() + SCAN_EVERY
                self.state['error'] = None if self.ready else self.state['error']
                busy = self.poll_upscales()
            except sqlite3.OperationalError as error:
                self.state['error'] = f'The Gallery index is busy: {error}'
                busy = True
            except sqlite3.DatabaseError as error:
                self.move_aside(error)
                busy = True
            except HTTPException as error:
                self.state['error'] = str(error.detail)
                busy = True
            except Exception as error:  # The thread must outlive one bad file or a full disk.
                log.exception('Gallery scan failed')
                self.state['error'] = f'The Gallery scan failed: {error}'
                busy = True
            self.wake.wait(3 if busy else min(SCAN_EVERY, max(1.0, next_scan - time.monotonic())))
            if self.wake.is_set():
                self.wake.clear()
                next_scan = 0.0 if self.state.pop('scan_requested', False) else next_scan

    def start(self):
        if self.thread is None:
            self.thread = threading.Thread(target=self.work, daemon=True, name='gallery-index')
            self.thread.start()

    def close(self):
        self.stopping.set()
        self.wake.set()

    def request_scan(self):
        self.state['scan_requested'] = True
        self.wake.set()

    # Reads

    def list(self, q='', source=None, favourites=False, not_liked=False, lora=None, collection=None, tag=None, kind=None,
             sort='newest', cursor=None, limit=60):
        where, params = [], []
        fts, numbers = parse_search(q)
        if fts:
            where.append('id IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)')
            params.append(fts)
        for column, operator, value in numbers:
            where.append(f'{column} {operator} ?')
            params.append(value)
        if source:
            sources = [item for item in source.split(',') if item]
            if any(item not in SOURCES for item in sources):
                raise HTTPException(400, 'Unknown source')
            where.append(f'source IN ({", ".join("?" * len(sources))})')
            params += sources
        if favourites and not_liked:
            raise HTTPException(400, 'Choose favourites or not liked, not both')
        if favourites:
            where.append('liked = 1')
        if not_liked:
            where.append('liked = 0')
        if lora:
            where.append('id IN (SELECT file_id FROM file_loras WHERE name = ?)')
            params.append(lora)
        if collection is not None:
            where.append('id IN (SELECT file_id FROM collection_files WHERE collection_id = ?)')
            params.append(collection)
        if tag:
            where.append('id IN (SELECT file_id FROM file_tags JOIN tags ON tags.id = tag_id WHERE tags.name = ?)')
            params.append(tag)
        if kind in ('image', 'video'):
            where.append('kind = ?')
            params.append(kind)
        filters, filter_params = list(where), list(params)
        order = {'newest': ('mtime_ns', 'DESC'), 'oldest': ('mtime_ns', 'ASC'), 'name': ('name', 'ASC')}.get(sort)
        if order is None:
            raise HTTPException(400, 'Sort is newest, oldest or name')
        column, direction = order
        collate = ' COLLATE NOCASE' if column == 'name' else ''
        if cursor:
            value, last = decode_cursor(cursor)
            if isinstance(value, str) != (column == 'name'):
                raise HTTPException(400, 'Invalid cursor')
            sign = '<' if direction == 'DESC' else '>'
            where.append(f'({column}{collate} {sign} ? OR ({column}{collate} = ? AND id {sign} ?))')
            params += [value, value, last]
        clause = (' WHERE ' + ' AND '.join(where)) if where else ''
        with self.reading() as db:
            rows = db.execute(f'SELECT {", ".join(LIST_COLUMNS)} FROM files{clause} '
                              f'ORDER BY {column}{collate} {direction}, id {direction} LIMIT ?', params + [limit + 1]).fetchall()
            total = db.execute('SELECT count(*) FROM files' + (' WHERE ' + ' AND '.join(filters) if filters else ''),
                               filter_params).fetchone()[0]
            items = [self.item(db, row) for row in rows[:limit]]
        next_cursor = encode_cursor([rows[limit - 1][column], rows[limit - 1]['id']]) if len(rows) > limit else None
        return {'items': items, 'next_cursor': next_cursor, 'total': total}

    def item(self, db, row, full=False):
        item = dict(row)
        item['loras'] = [dict(name=r['name'], strength=r['strength']) for r in db.execute(
            'SELECT name, strength FROM file_loras WHERE file_id = ? ORDER BY rowid', (row['id'],))]
        item['tags'] = [r[0] for r in db.execute(
            'SELECT tags.name FROM file_tags JOIN tags ON tags.id = tag_id WHERE file_id = ? ORDER BY tags.name', (row['id'],))]
        item['collections'] = [r[0] for r in db.execute(
            'SELECT collection_id FROM collection_files WHERE file_id = ?', (row['id'],))]
        item['liked'] = bool(item['liked'])
        item['readable'] = bool(item['readable'])
        item['file_url'] = f'/api/gallery/files/{row["id"]}/file?v={row["mtime_ns"]}-{row["size"]}'
        item['thumb_url'] = f'/api/gallery/files/{row["id"]}/thumb?v={row["mtime_ns"]}-{row["size"]}'
        return item

    def get(self, file_id):
        with self.reading() as db:
            row = db.execute('SELECT * FROM files WHERE id = ?', (file_id,)).fetchone()
            if row is None:
                raise HTTPException(404, 'This file is not in the Gallery')
            item = self.item(db, row)
            for key in ('graph', 'loras_text', 'tags_text', 'indexed_at'):
                item.pop(key)
            item['has_graph'] = bool(row['graph'])
            return item

    def path(self, file_id):
        with self.reading() as db:
            row = db.execute('SELECT root, path, kind, mtime_ns, size FROM files WHERE id = ?', (file_id,)).fetchone()
        if row is None:
            raise HTTPException(404, 'This file is not in the Gallery')
        path = under(self.roots[row['root']], self.roots[row['root']] / row['path'])  # A link out of the folder: 400.
        if not path.is_file():
            self.request_scan()
            raise HTTPException(404, 'The file is no longer on disk')
        return path, row

    def thumb(self, file_id):
        from PIL import Image
        path, row = self.path(file_id)
        target = self.thumbs / f'{file_id}-{row["mtime_ns"]}-{row["size"]}.webp'
        if not target.is_file():
            self.thumbs.mkdir(parents=True, exist_ok=True)
            try:
                source = self.video_frame(path) if row['kind'] == 'video' else path
                with Image.open(source) as image:
                    image.thumbnail((600, 600))
                    if image.mode not in ('RGB', 'RGBA'):
                        image = image.convert('RGBA')
                    with tempfile.TemporaryDirectory(dir=self.thumbs) as directory:
                        temporary = Path(directory) / target.name
                        image.save(temporary, 'WEBP', quality=80, method=4)
                        temporary.replace(target)
                self.drop_thumbs(file_id, keep=target)  # Thumbnails of the file's older versions.
            except Exception:
                raise HTTPException(422, 'This media file cannot be read')
        return target

    poster_workers = threading.BoundedSemaphore(2)

    def video_frame(self, path):
        with self.poster_workers:
            frame = subprocess.run([
                'ffmpeg', '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
                '-format_whitelist', 'mov,matroska,avi', '-threads', '1', '-i', str(path),
                '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=320:320:force_original_aspect_ratio=decrease',
                '-threads', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
            ], check=True, timeout=12, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        return io.BytesIO(frame.stdout)

    def drop_thumbs(self, file_id, keep=None):
        try:
            for thumb in self.thumbs.glob(f'{file_id}-*.webp'):
                if thumb != keep:
                    thumb.unlink(missing_ok=True)
        except OSError:
            log.warning('Gallery could not remove an old thumbnail of file %s', file_id)  # Only cache space.

    def counts(self):
        with self.reading() as db:
            sources = dict(db.execute('SELECT source, count(*) FROM files GROUP BY source').fetchall())
            result = dict(
                total=sum(sources.values()), sources={key: sources.get(key, 0) for key in SOURCES},
                favourites=db.execute('SELECT count(*) FROM files WHERE liked = 1').fetchone()[0],
                not_liked=db.execute('SELECT count(*) FROM files WHERE liked = 0').fetchone()[0],
                videos=db.execute("SELECT count(*) FROM files WHERE kind = 'video'").fetchone()[0],
                collections=[dict(row) for row in db.execute(
                    'SELECT c.id, c.name, c.imported_from, count(cf.file_id) AS count FROM collections c '
                    'LEFT JOIN collection_files cf ON cf.collection_id = c.id GROUP BY c.id ORDER BY c.name COLLATE NOCASE')],
                tags=[dict(row) for row in db.execute(
                    'SELECT t.name, count(ft.file_id) AS count FROM tags t LEFT JOIN file_tags ft ON ft.tag_id = t.id '
                    'GROUP BY t.id ORDER BY t.name COLLATE NOCASE')],
                loras=[dict(row) for row in db.execute(
                    'SELECT name, count(*) AS count FROM file_loras GROUP BY name ORDER BY count DESC, name LIMIT 500')])
            imported = db.execute("SELECT value FROM meta WHERE key = 'mediapilot_import'").fetchone()
        result['status'] = {key: value for key, value in self.state.items() if key != 'scan_requested'}
        result['status']['mediapilot_import'] = json.loads(imported[0]) if imported else None
        return result

    def file_graph(self, file_id):
        """The ComfyUI API graph in a PNG's prompt chunk, and its file. 404 when there is none."""
        from PIL import Image
        path, row = self.path(file_id)
        graph = None
        if row['kind'] == 'image':
            try:
                with Image.open(path) as image:
                    chunk = (image.info or {}).get('prompt') or (image.info or {}).get('Prompt')
                if isinstance(chunk, str) and len(chunk) <= GRAPH_LIMIT:
                    graph = parse_object(chunk)
            except Exception:
                graph = None
        if not graph:
            raise HTTPException(404, 'This file has no workflow')
        return graph, path

    def file_workflow(self, file_id, download=False):
        graph, path = self.file_graph(file_id)
        if download:
            safe = re.sub(r'[^A-Za-z0-9._-]', '_', path.stem)
            disposition = f"attachment; filename=\"{safe}.workflow.json\"; filename*=UTF-8''{quote(path.stem)}.workflow.json"
            return JSONResponse(graph, headers={'Content-Disposition': disposition})
        nodes = list(graph.values())
        reason = None
        if not 1 <= len(nodes) <= MAX_COMFY_NODES:
            reason = f'The workflow has {len(nodes)} nodes. ComfyUI opens 1 to {MAX_COMFY_NODES}.'
        else:
            other = sorted({str(node.get('class_type')) if isinstance(node, dict) else 'unknown' for node in nodes}
                           - COMFY_NODES)
            if other:
                reason = 'The workflow uses nodes that ControlPilot does not open: ' + ', '.join(other[:5]) + '.'
        return {'workflow': graph, 'allowed': reason is None, 'reason': reason}

    def saved_request(self, generator, row):
        """The request of a Generate job, when its job.json is still there and valid. Else None."""
        from .generate import GenerateRequest
        if row['source'] != 'generate' or not row['origin_id']:
            return None
        try:
            job = generator.get(row['origin_id'])
            fields = {key: value for key, value in job['request'].items() if key in GenerateRequest.model_fields}
            return GenerateRequest(**dict(fields, job_id=None)).model_dump(exclude={'job_id'})
        except (HTTPException, OSError, ValueError, TypeError, KeyError, AttributeError):
            return None  # A pruned or damaged job: build from the metadata.

    def request(self, file_id, generator):
        """The settings for Generate again: the saved Generate job, or a request built from the indexed metadata."""
        from .generate import FAMILIES, FAMILY_LABELS, GenerateRequest
        with self.reading() as db:
            row = db.execute('SELECT * FROM files WHERE id = ?', (file_id,)).fetchone()
            if row is None:
                raise HTTPException(404, 'This file is not in the Gallery')
            loras = [dict(name=r['name'], strength=r['strength']) for r in db.execute(
                'SELECT name, strength FROM file_loras WHERE file_id = ? ORDER BY rowid', (file_id,))]
        if generator is None:
            return {'request': None, 'exact': False, 'missing': ['Generate is not available']}
        if saved := self.saved_request(generator, row):
            return {'request': saved, 'exact': True, 'missing': []}
        if not row['prompt']:
            return {'request': None, 'exact': False, 'missing': ['The file has no prompt']}
        missing, family, base = [], None, ''
        library = {}
        for item in generator.loras():
            library.setdefault(item['label'], item)
            library.setdefault(item['label'].casefold(), item)
        chosen = []
        for lora in loras:
            item = library.get(lora['name']) or library.get(lora['name'].casefold())
            if item is None:
                missing.append(f'LoRA {lora["name"]} is not in the LoRA library')
            elif len(chosen) >= 4:
                missing.append(f'LoRA {lora["name"]} left out: Generate takes 4 LoRAs')
            else:
                chosen.append((item, lora['strength']))
        wanted = model_name(row['model'])
        if wanted:
            for name in FAMILIES:
                found = next((m for m in generator.base_models(name) if m['installed']
                              and Path(m['path']).stem.casefold() == wanted.casefold()), None)
                if found:
                    family, base = name, found['id']
                    break
            if not base:
                missing.append(f'Base model {wanted} is not installed')
        else:
            missing.append('The file does not name its base model')
        if family is None:  # Guess the family from the LoRAs, else SDXL.
            family = next((item['family'] for item, _ in chosen if item['family'] in FAMILIES), 'sdxl')
        for item, _ in chosen:
            if item['family'] and item['family'] != family:
                missing.append(f'LoRA {item["label"]} is made for {FAMILY_LABELS.get(item["family"], item["family"])}, '
                               f'not {FAMILY_LABELS[family]}')
        data = dict(family=family, base_model=base or 'x', prompt=row['prompt'], negative=row['negative'] or '',
                    loras=[dict(name=item['name'], strength=min(max(strength, 0), 1.5)) for item, strength in chosen],
                    width=row['width'], height=row['height'], steps=row['steps'], cfg=row['cfg'],
                    sampler=row['sampler'], scheduler=row['scheduler'], seed=row['seed'])
        for _ in range(len(REQUEST_OPTIONAL) + 1):
            try:
                valid = GenerateRequest(**data)
                break
            except ValidationError as error:
                bad = {err['loc'][0] for err in error.errors() if err['loc']}
                drop = bad & set(REQUEST_OPTIONAL)
                if not drop:
                    return {'request': None, 'exact': False, 'missing': missing + ['The prompt cannot be used']}
                for key in drop:
                    data[key] = [] if key == 'loras' else '' if key == 'negative' else None
        else:
            return {'request': None, 'exact': False, 'missing': missing}
        result = valid.model_dump(exclude={'job_id'})
        result['base_model'] = base
        return {'request': result, 'exact': False, 'missing': missing}

    # Writes

    def known(self, db, ids):
        ids = sorted(set(ids))
        found = [row[0] for row in db.execute(f'SELECT id FROM files WHERE id IN ({", ".join("?" * len(ids))})', ids)]
        if len(found) != len(ids):
            raise HTTPException(404, f'{len(ids) - len(found)} of the files are no longer in the Gallery. Refresh and try again.')
        return found

    def save_test(self, path):
        """Save to Gallery for a LoRA test image: index it and mark it a favourite in one step. Only LoRA-Pilot/<run>/<image>."""
        if not TEST_IMAGE.fullmatch(path):
            raise HTTPException(400, 'Only a LoRA test image can be saved here')
        root = self.roots['comfy']
        parts = path.split('/')
        # No link anywhere on the way: not the file, not the run folder, not LoRA-Pilot.
        if any((root.joinpath(*parts[:index])).is_symlink() for index in range(1, len(parts) + 1)):
            raise HTTPException(400, 'Path must stay within its workspace directory')
        target = under(root, root / path)
        if not target.is_file():
            raise HTTPException(404, 'The test image is no longer on disk')
        try:
            stat = target.stat()
            row = self.record('comfy', target.relative_to(root.resolve()).as_posix(), (stat.st_mtime_ns, stat.st_size))
            if row is None:
                raise HTTPException(503, 'The image is still being written. Try again in a minute.')
            if not row['readable']:
                raise HTTPException(422, 'The image cannot be read, so it was not saved. Generate the test again.')
            with self.writing() as db:
                file_id = self.store(db, row)
                db.execute('UPDATE files SET liked = 1 WHERE id = ?', (file_id,))
        except (OSError, sqlite3.Error):
            log.warning('Gallery could not save %s', path, exc_info=True)
            raise HTTPException(503, 'The Gallery could not add the image now. Try again in a minute.')
        return {'id': file_id, 'liked': True}

    def like(self, ids, liked):
        with self.writing() as db:
            ids = self.known(db, ids)
            db.executemany('UPDATE files SET liked = ? WHERE id = ?', [(int(liked), file_id) for file_id in ids])
        return {'updated': len(ids)}

    def tag(self, ids, add, remove):
        add, remove = [label(name, 'tag') for name in add], [label(name, 'tag') for name in remove]
        with self.writing() as db:
            ids = self.known(db, ids)
            for name in add:
                db.execute('INSERT OR IGNORE INTO tags (name) VALUES (?)', (name,))
                tag_id = db.execute('SELECT id FROM tags WHERE name = ?', (name,)).fetchone()[0]
                db.executemany('INSERT OR IGNORE INTO file_tags (file_id, tag_id) VALUES (?, ?)', [(i, tag_id) for i in ids])
            for name in remove:
                db.executemany('DELETE FROM file_tags WHERE file_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)',
                               [(i, name) for i in ids])
            db.execute('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM file_tags)')
            db.executemany("UPDATE files SET tags_text = (SELECT coalesce(group_concat(tags.name, ' '), '') FROM file_tags "
                           'JOIN tags ON tags.id = tag_id WHERE file_id = files.id) WHERE id = ?', [(i,) for i in ids])
        return {'updated': len(ids)}

    def create_collection(self, name):
        name = label(name, 'collection')
        with self.writing() as db:
            if db.execute('SELECT 1 FROM collections WHERE name = ?', (name,)).fetchone():
                raise HTTPException(409, 'A collection with this name already exists')
            collection = db.execute('INSERT INTO collections (name, created_at) VALUES (?, ?) RETURNING id',
                                    (name, now())).fetchone()[0]
        return {'id': collection, 'name': name}

    def rename_collection(self, collection, name):
        name = label(name, 'collection')
        with self.writing() as db:
            clash = db.execute('SELECT id FROM collections WHERE name = ?', (name,)).fetchone()
            if clash and clash[0] != collection:
                raise HTTPException(409, 'A collection with this name already exists')
            if not db.execute('UPDATE collections SET name = ? WHERE id = ?', (name, collection)).rowcount:
                raise HTTPException(404, 'Collection not found')
        return {'id': collection, 'name': name}

    def delete_collection(self, collection):
        with self.writing() as db:
            if not db.execute('DELETE FROM collections WHERE id = ?', (collection,)).rowcount:
                raise HTTPException(404, 'Collection not found')
        return {'deleted': collection}

    def collect(self, collection, ids, remove):
        with self.writing() as db:
            if not db.execute('SELECT 1 FROM collections WHERE id = ?', (collection,)).fetchone():
                raise HTTPException(404, 'Collection not found')
            ids = self.known(db, ids)
            sql = ('DELETE FROM collection_files WHERE collection_id = ? AND file_id = ?' if remove else
                   'INSERT OR IGNORE INTO collection_files (collection_id, file_id) VALUES (?, ?)')
            db.executemany(sql, [(collection, file_id) for file_id in ids])
        return {'updated': len(ids)}

    def delete(self, ids):
        """Remove each file from disk, then its row. A crash between the two leaves a row the next scan drops."""
        with self.reading() as db:
            rows = db.execute(f'SELECT id, root, path FROM files WHERE id IN ({", ".join("?" * len(set(ids)))})',
                              sorted(set(ids))).fetchall()
        deleted, failed = [], []
        for row in rows:
            try:
                root = self.roots[row['root']]
                # Check the folder, then unlink the entry itself: when the file became a link, only the link goes.
                path = under(root, (root / row['path']).parent) / Path(row['path']).name
                path.unlink(missing_ok=True)
                deleted.append(row['id'])
                self.drop_thumbs(row['id'])
            except (OSError, HTTPException) as error:
                failed.append({'id': row['id'], 'error': getattr(error, 'detail', None) or 'The file could not be deleted'})
        if deleted:
            with self.writing() as db:
                db.executemany('DELETE FROM files WHERE id = ?', [(file_id,) for file_id in deleted])
        return {'deleted': deleted, 'failed': failed}

    def download(self, ids):
        if len(set(ids)) > MAX_DOWNLOAD:
            raise HTTPException(400, f'Select at most {MAX_DOWNLOAD} files to download')
        handle = tempfile.NamedTemporaryFile(prefix='gallery-', suffix='.zip', delete=False)
        handle.close()
        names, added = set(), 0
        try:
            with zipfile.ZipFile(handle.name, 'w', compression=zipfile.ZIP_STORED) as archive:
                for file_id in sorted(set(ids)):
                    try:
                        path, row = self.path(file_id)
                    except HTTPException:
                        continue
                    name, number = path.name, 1
                    while name in names:  # Files with one name from two folders.
                        number += 1
                        name = f'{path.stem}-{number}{path.suffix}'
                    try:
                        archive.write(path, arcname=name)
                    except OSError:
                        continue  # Deleted after the check.
                    names.add(name)
                    added += 1
            if not added:
                raise HTTPException(404, 'None of the files are on disk')
        except BaseException:
            os.unlink(handle.name)
            raise
        stamp = datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')
        return FileResponse(handle.name, media_type='application/zip', filename=f'gallery-{stamp}.zip',
                            background=BackgroundTask(os.unlink, handle.name))

    # Upscale

    def comfy(self, method, path, timeout=30, **kwargs):
        try:
            headers = internal_headers()
        except (OSError, ValueError):
            raise HTTPException(400, 'ComfyUI protection is on, but ControlPilot has no password. Set one in Settings → Access.')
        try:
            with httpx.Client(timeout=timeout, trust_env=False) as client:
                response = client.request(method, f'{local_url("comfy")}/{path}', headers=headers, **kwargs)
        except httpx.ConnectError as error:
            raise ConnectionError('ComfyUI is not running') from error
        except httpx.HTTPError as error:
            raise TimeoutError('ComfyUI did not answer') from error
        if response.status_code >= 400:
            raise HTTPException(400, 'ComfyUI rejected the upscale: ' + response.text[:500])
        try:
            return response.json()
        except ValueError:
            raise TimeoutError('ComfyUI sent an invalid answer') from None

    def workflow(self):
        if not self.workflow_file.exists():
            return json.loads(json.dumps(UPSCALE_WORKFLOW))
        try:
            workflow = json.loads(self.workflow_file.read_text())
        except (OSError, ValueError) as error:
            raise HTTPException(400, f'{self.workflow_file.name} cannot be read: {error}')
        if not isinstance(workflow, dict) or not any(isinstance(node, dict) and node.get('class_type') == 'LoadImage'
                                                     for node in workflow.values()):
            raise HTTPException(400, f'{self.workflow_file.name} needs a LoadImage node')
        return workflow

    def upscale(self, ids):
        if len(set(ids)) > MAX_UPSCALE:
            raise HTTPException(400, f'Select at most {MAX_UPSCALE} images to upscale')
        template = json.dumps(self.workflow())
        with self.reading() as db:
            rows = [dict(row) for row in db.execute(
                f'SELECT id, root, path, name, kind FROM files WHERE id IN ({", ".join("?" * len(set(ids)))})', sorted(set(ids)))]
        jobs = []
        for row in rows:
            if row['kind'] != 'image':
                continue
            job = dict(id=uuid.uuid4().hex, file_id=row['id'], name=row['name'], prompt_id=str(uuid.uuid4()),
                       status='submitting', error=None, unconfirmed=0, created_at=now())
            with self.writing() as db:
                db.execute('INSERT INTO upscales (id, file_id, name, prompt_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                           (job['id'], job['file_id'], job['name'], job['prompt_id'], 'submitting', job['created_at']))
            self.submit(job, row, template)
            jobs.append(job)
        if not jobs:
            raise HTTPException(400, 'Select at least one image. Videos cannot be upscaled.')
        self.wake.set()
        return {'jobs': jobs}

    def submit(self, job, row, template):
        try:
            path = under(self.roots[row['root']], self.roots[row['root']] / row['path'])
            with path.open('rb') as stream:
                uploaded = self.comfy('POST', 'upload/image', files={'image': (f'gallery-{job["id"]}{path.suffix}', stream)},
                                      data={'type': 'input', 'overwrite': 'true'})
            if (not isinstance(uploaded, dict) or not isinstance(uploaded.get('name'), str) or not uploaded['name']
                    or not isinstance(uploaded.get('subfolder') or '', str)):
                raise HTTPException(400, 'ComfyUI did not confirm the image upload')
            name = '/'.join(part for part in (uploaded.get('subfolder') or '', uploaded['name']) if part)
            prefix = UPSCALE_PREFIX + '/' + (re.sub(r'[^A-Za-z0-9._-]+', '-', Path(row['name']).stem).strip('-') or 'image')
            # json.dumps escapes quotes and control characters; [1:-1] drops its outer quotes.
            graph = json.loads(template.replace('__INPUT_IMAGE__', json.dumps(name)[1:-1])
                               .replace('__OUTPUT_PREFIX__', prefix))
            for node in graph.values():
                if isinstance(node, dict) and node.get('class_type') == 'LoadImage':
                    node.setdefault('inputs', {})['image'] = name
            answer = self.comfy('POST', 'prompt', json={'prompt': graph, 'client_id': CLIENT_ID, 'prompt_id': job['prompt_id']})
            if not isinstance(answer, dict) or answer.get('prompt_id') != job['prompt_id'] or answer.get('node_errors'):
                raise HTTPException(400, 'ComfyUI could not check the upscale workflow')
            job['status'] = 'queued'
        except HTTPException as error:
            job.update(status='failed', error=str(error.detail))
        except ConnectionError:
            job.update(status='failed', error='ComfyUI is not running. Start it in Services and try again.')
        except TimeoutError:
            job.update(unconfirmed=1, error='ComfyUI did not answer. Checking whether it received the upscale.')
        except OSError:
            job.update(status='failed', error='The image could not be read')
        self.save_job(job)

    def save_job(self, job):
        finished = now() if job['status'] in ('succeeded', 'failed', 'interrupted') else None
        with self.writing() as db:
            db.execute('UPDATE upscales SET status = ?, error = ?, unconfirmed = ?, output_id = ?, finished_at = ? WHERE id = ?',
                       (job['status'], job['error'], job.get('unconfirmed', 0), job.get('output_id'), finished, job['id']))

    def poll_upscales(self):
        """Resolve active upscales from ComfyUI's queue and history. Return True while some are active."""
        if not self.ready:
            return False
        with self.reading() as db:
            jobs = [dict(row) for row in db.execute(
                "SELECT * FROM upscales WHERE status IN ('submitting', 'queued', 'running')")]
        if not jobs:
            self.slow_since = None
            return False
        try:
            queue = queue_jobs(self.comfy('GET', 'queue', timeout=10))
            entries = {job['prompt_id']: self.comfy('GET', 'history/' + job['prompt_id'], timeout=10) for job in jobs}
        except (ConnectionError, TimeoutError, HTTPException, ValueError):
            self.slow_since = self.slow_since or time.monotonic()
            return True  # Unknown is not failed: keep the jobs and ask again.
        self.slow_since = None
        running = {pid for state, pid, _ in queue if state == 'running'}
        waiting = {pid for state, pid, _ in queue if state == 'waiting'}
        for job in jobs:
            entry = entries[job['prompt_id']]
            entry = entry.get(job['prompt_id']) if isinstance(entry, dict) else None
            self.resolve(job, entry, running, waiting)
        return True

    def resolve(self, job, entry, running, waiting):
        if job['prompt_id'] in running | waiting and not entry:
            job.update(status='running' if job['prompt_id'] in running else 'queued', unconfirmed=0, error=None)
        elif not isinstance(entry, dict):
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(job['created_at'])).total_seconds()
            if job['status'] == 'submitting' and age < SUBMIT_GRACE:
                return
            job.update(status='failed' if job['status'] == 'submitting' else 'interrupted',
                       error='ComfyUI did not receive this upscale.' if job['status'] == 'submitting'
                       else 'ComfyUI no longer has this upscale. It restarted or someone removed the job.')
        else:
            status = entry.get('status') if isinstance(entry.get('status'), dict) else {}
            if status.get('status_str') == 'error':
                job.update(status='failed', error='ComfyUI could not upscale the image.')
            elif not status.get('completed', True):
                return
            else:
                outputs = entry.get('outputs') if isinstance(entry.get('outputs'), dict) else {}
                images = [item for node in outputs.values() if isinstance(node, dict)
                          for item in (node.get('images') if isinstance(node.get('images'), list) else [])
                          if isinstance(item, dict) and item.get('type', 'output') == 'output'
                          and isinstance(item.get('filename'), str)]
                output = None
                for item in images:
                    relative = '/'.join(part for part in (str(item.get('subfolder') or ''), item['filename']) if part)
                    if (output := self.add('comfy', relative)) is not None:
                        break
                if output is None and not images:
                    job.update(status='failed', error='ComfyUI finished without an image.')
                else:
                    job.update(status='succeeded', error=None, output_id=output)
        self.save_job(job)

    def activity(self):
        if not self.ready:
            return []
        with self.reading() as db:
            rows = db.execute('SELECT * FROM upscales ORDER BY created_at DESC LIMIT 20').fetchall()
        stale = self.slow_since is not None and time.monotonic() - self.slow_since > 15
        return [dict(id='upscale:' + row['id'], kind='upscale', label='Upscale · ' + row['name'],
                     state='queued' if row['status'] == 'submitting' else row['status'], created_at=row['created_at'],
                     section='gallery', progress=None, detail=row['error'],
                     stale=stale and row['status'] in ('submitting', 'queued', 'running')) for row in rows]

    def upscales(self):
        with self.reading() as db:
            return [dict(row) for row in db.execute('SELECT * FROM upscales ORDER BY created_at DESC LIMIT 100')]


def create_router(gallery, generator=None):
    router = APIRouter(prefix='/api/gallery')

    @router.get('')
    def files(q: str = Query('', max_length=500), source: str | None = None, favourites: bool = False,
              not_liked: bool = False, lora: str | None = None, collection: int | None = None, tag: str | None = None, kind: str | None = None,
              sort: str = 'newest', cursor: str | None = Query(None, max_length=1000), limit: int = Query(60, ge=1, le=200)):
        return gallery.list(q, source, favourites, not_liked, lora, collection, tag, kind, sort, cursor, limit)

    @router.get('/counts')
    def counts():
        return gallery.counts()

    @router.post('/scan')
    def scan():
        gallery.request_scan()
        return {'requested': True}

    @router.get('/files/{file_id}')
    def file(file_id: int):
        return gallery.get(file_id)

    @router.get('/files/{file_id}/file')
    def original(file_id: int):
        path, _ = gallery.path(file_id)
        # The page asks for /file?v=<mtime>, and a changed file gets a new URL, so the browser can keep it.
        return FileResponse(path, headers={'Cache-Control': 'private, max-age=86400'})

    @router.get('/files/{file_id}/workflow')
    def workflow(file_id: int, download: bool = False):
        return gallery.file_workflow(file_id, download)

    @router.get('/files/{file_id}/request')
    def request(file_id: int):
        return gallery.request(file_id, generator)

    @router.get('/files/{file_id}/thumb')
    def thumb(file_id: int):
        return FileResponse(gallery.thumb(file_id), media_type='image/webp', headers={'Cache-Control': 'private, max-age=86400'})

    @router.post('/save')
    def save(body: SavePath):
        return gallery.save_test(body.path)

    @router.post('/like')
    def like(body: Like):
        return gallery.like(body.ids, body.liked)

    @router.post('/tags')
    def tags(body: TagChange):
        return gallery.tag(body.ids, body.add, body.remove)

    @router.post('/collections')
    def create_collection(body: Name):
        return gallery.create_collection(body.name)

    @router.patch('/collections/{collection}')
    def rename_collection(collection: int, body: Name):
        return gallery.rename_collection(collection, body.name)

    @router.delete('/collections/{collection}')
    def delete_collection(collection: int):
        return gallery.delete_collection(collection)

    @router.post('/collections/{collection}/files')
    def collect(collection: int, body: Membership):
        return gallery.collect(collection, body.ids, body.remove)

    @router.post('/delete')
    def delete(body: Ids):
        return gallery.delete(body.ids)

    @router.post('/download')
    def download(body: Ids):
        return gallery.download(body.ids)

    @router.post('/upscale')
    def upscale(body: Ids):
        return gallery.upscale(body.ids)

    @router.get('/upscale')
    def upscales():
        return {'jobs': gallery.upscales()}

    return router
