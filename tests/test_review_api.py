"""Dev review pins (LP_REVIEW=1): the comment API, its store, and the switch that keeps it out of user builds."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import review

REPO = Path(__file__).resolve().parents[1]


def comment(**fields):
    body = {'path': '/#gallery', 'screen': '', 'demo': '', 'selector': 'body > main', 'snippet': 'Gallery',
            'note': 'Too much padding', 'sha': '', 'rect': {'x': 1, 'y': 2, 'w': 3, 'h': 4},
            'viewport': {'w': 1440, 'h': 900}, 'url': 'http://10.0.0.5:7878/#gallery'}
    body.update(fields)
    return body


class ReviewApiTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Path(tmp.name) / 'review' / 'comments.json'
        app = FastAPI()
        app.include_router(review.create_router(self.store))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def call(self, method, path='', body=None, name='maros'):
        headers = {'x-feedback-key': name} if name is not None else {}
        return self.client.request(method, '/api/review' + path, headers=headers,
                                   content=None if body is None else json.dumps(body))

    def create(self, name='maros', **fields):
        res = self.call('POST', '', comment(**fields), name=name)
        self.assertEqual(res.status_code, 201, res.text)
        return res.json()['comment']

    def test_comment_reply_resolve_and_edit_survive_a_new_store(self):
        c = self.create()
        res = self.call('POST', f'/{c["id"]}/replies', {'note': 'Fixed in abc', 'status': 'resolved', 'sha': 'abc'}, name='vavo')
        self.assertEqual(res.status_code, 201, res.text)
        self.assertEqual(res.json()['comment']['status'], 'resolved')
        self.assertEqual(self.call('PATCH', f'/{c["id"]}', {'note': 'Less padding'}).status_code, 200)
        self.assertEqual(self.call('PATCH', f'/{c["id"]}', {'status': 'open'}, name='vavo').json()['comment']['status'], 'open')
        reply_id = res.json()['comment']['replies'][0]['id']
        self.assertEqual(self.call('PATCH', f'/{c["id"]}/replies/{reply_id}', {'note': 'Fixed'}, name='vavo').status_code, 200)

        on_disk = json.loads(self.store.read_text())['comments'][0]
        self.assertEqual((on_disk['note'], on_disk['author'], on_disk['status']), ('Less padding', 'maros', 'open'))
        self.assertEqual(on_disk['replies'][0]['note'], 'Fixed')
        self.assertNotIn('resolved', on_disk)

        listed = self.call('GET', name='Vavo').json()
        self.assertEqual(listed['author'], 'vavo')
        self.assertEqual(listed['authors'], ['maros', 'vavo'])
        self.assertEqual([x['id'] for x in listed['comments']], [c['id']])

    def test_unknown_fields_are_dropped(self):
        c = self.create(author='mallory', id='x', status='resolved', extra='y')
        self.assertEqual((c['author'], c['status']), ('maros', 'open'))
        self.assertNotIn('extra', json.loads(self.store.read_text())['comments'][0])

    def test_a_name_is_required_and_checked(self):
        for name in (None, '', '   ', 'a b', 'x' * 41, '../etc', '<b>'):
            with self.subTest(name=name):
                self.assertEqual(self.call('GET', name=name).status_code, 401)
        self.assertEqual(self.call('GET', name='Ma%72os').json()['author'], 'maros')  # the overlay URI-encodes it

    def test_wrong_json_types_answer_400(self):
        wrong = [[], {}, 1, None, True, 'x']
        fields = ['path', 'screen', 'demo', 'selector', 'snippet', 'note', 'sha', 'url', 'rect', 'viewport', 'point']
        for field in fields:
            for value in wrong:
                if field in ('url', 'point') and value is None:
                    continue  # optional
                if value == 'x' and field not in ('path', 'url', 'rect', 'viewport', 'point'):
                    continue  # a string is right for the string fields
                with self.subTest(field=field, value=value):
                    self.assertEqual(self.call('POST', '', comment(**{field: value})).status_code, 400)
        for value in [[], 1, None, 'x', True]:
            with self.subTest(body=value):
                self.assertEqual(self.call('POST', '', value).status_code, 400)
        c = self.create()
        for body in ([], None, 1, {'note': []}, {'note': None}, {'note': ''}, {'status': 'done'}, {'status': []},
                     {'status': 'resolved', 'sha': 1}, {}, {'note': 'x', 'status': 'resolved'}):
            with self.subTest(patch=body):
                self.assertEqual(self.call('PATCH', f'/{c["id"]}', body).status_code, 400)
            with self.subTest(reply=body):
                if body == {'note': 'x', 'status': 'resolved'}:
                    continue  # a reply may resolve
                if body == {'status': 'resolved', 'sha': 1}:
                    body = {'note': 'ok', 'status': 'resolved', 'sha': 1}
                self.assertEqual(self.call('POST', f'/{c["id"]}/replies', body).status_code, 400)
        for raw in ('{', 'NaN', '{"note": NaN}'):
            with self.subTest(raw=raw):
                res = self.client.post('/api/review', headers={'x-feedback-key': 'maros'}, content=raw)
                self.assertEqual(res.status_code, 400)
        for field in ('rect', 'viewport'):
            with self.subTest(nested=field):
                self.assertEqual(self.call('POST', '', comment(**{field: {'x': 'a', 'y': 1, 'w': 1, 'h': None}})).status_code, 400)
        self.assertEqual(self.call('POST', '', comment(point={'x': 2, 'y': 0})).status_code, 400)

    def test_half_an_emoji_answers_400_not_500(self):
        # A client cut inside a surrogate pair; json.dumps sends it as a lone \\ud83d escape.
        for field in ('screen', 'note', 'snippet'):
            with self.subTest(field=field):
                body = json.dumps(comment(**{field: 'ok \ud83d'})).encode()
                res = self.client.post('/api/review', content=body,
                                       headers={'x-feedback-key': 'maros', 'content-type': 'application/json'})
                self.assertEqual(res.status_code, 400)
        self.assertEqual(self.call('POST', '', comment(screen='Image viewer \U0001F600')).status_code, 201)

    def test_links_and_paths_cannot_carry_script(self):
        self.assertEqual(self.call('POST', '', comment(url='javascript:alert(1)')).status_code, 400)
        self.assertEqual(self.call('POST', '', comment(path='javascript:alert(1)')).status_code, 400)
        for path in ('//evil.example/x', '/\\evil.example/x', '/a\\b', '/\t/evil.example/x', '/\n/evil.example'):
            with self.subTest(path=path):
                self.assertEqual(self.call('POST', '', comment(path=path)).status_code, 400)
        c = self.create(note='<img src=x onerror=alert(1)>')
        self.assertEqual(c['note'], '<img src=x onerror=alert(1)>')  # stored as text; the overlay escapes it

    def test_unknown_ids_404_and_others_edits_403(self):
        c = self.create()
        self.assertEqual(self.call('PATCH', '/nope', {'status': 'open'}).status_code, 404)
        self.assertEqual(self.call('POST', '/nope/replies', {'note': 'x'}).status_code, 404)
        self.assertEqual(self.call('PATCH', f'/{c["id"]}/replies/nope', {'note': 'x'}).status_code, 404)
        self.assertEqual(self.call('PATCH', '/' + 'a' * 33, {'status': 'open'}).status_code, 404)
        self.assertEqual(self.call('PATCH', f'/{c["id"]}', {'note': 'mine now'}, name='vavo').status_code, 403)
        reply = self.call('POST', f'/{c["id"]}/replies', {'note': 'x'}).json()['comment']['replies'][0]
        self.assertEqual(self.call('PATCH', f'/{c["id"]}/replies/{reply["id"]}', {'note': 'y'}, name='vavo').status_code, 403)
        self.assertEqual(json.loads(self.store.read_text())['comments'][0]['note'], 'Too much padding')

    def test_a_store_that_cannot_be_read_is_an_error_and_stays_as_it_is(self):
        self.store.parent.mkdir(parents=True)
        bad = ['{"comments": [', '[]', '{"comments": {}}', '{}', '{"comments": [1]}', '{"comments": [{"id": "a"}]}',
               '{"comments": [{"id": "a", "author": "m", "note": 5}]}',
               '{"comments": [{"id": "a", "author": "m", "note": "x", "replies": "no"}]}',
               '{"comments": [{"id": "a", "author": "m", "note": "x", "replies": [1]}]}']
        for text in bad:
            with self.subTest(text=text):
                self.store.write_text(text)
                self.assertEqual(self.call('GET').status_code, 503)
                self.assertEqual(self.call('POST', '', comment()).status_code, 503)
                self.assertEqual(self.store.read_text(), text)
        self.store.write_bytes(b'{"comments": [\xff]}')
        self.assertEqual(self.call('GET').status_code, 503)
        self.store.write_text('{"comments": []}')
        with patch.object(Path, 'read_text', side_effect=PermissionError(13, 'Permission denied')):
            self.assertEqual(self.call('GET').status_code, 503)

    def test_a_failed_save_reports_an_error_and_keeps_the_old_file(self):
        self.create()
        before = self.store.read_text()
        with patch.object(review.os, 'replace', side_effect=OSError(28, 'No space left on device')):
            res = self.call('POST', '', comment(note='second'))
        self.assertEqual(res.status_code, 503)
        self.assertEqual(self.store.read_text(), before)
        self.assertEqual([p.name for p in self.store.parent.iterdir()], ['comments.json'])  # no temp file left

    def test_concurrent_writes_keep_every_comment(self):
        errors = []

        def post(i):
            res = self.call('POST', '', comment(note=f'note {i}'), name=f'r{i % 3}')
            if res.status_code != 201:
                errors.append(res.text)

        threads = [threading.Thread(target=post, args=(i,)) for i in range(40)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        notes = sorted(c['note'] for c in json.loads(self.store.read_text())['comments'])
        self.assertEqual(notes, sorted(f'note {i}' for i in range(40)))

    def test_store_path_is_fixed(self):
        self.create(path='/../../etc/passwd', selector='../../x')
        self.assertEqual([p.name for p in self.store.parent.iterdir()], ['comments.json'])


APP_PROBE = r'''
import json, re, sys
from fastapi.testclient import TestClient
from apps.Portal import app as portal
c = TestClient(portal.app)
out = {}
for path in ("/", "/index.html", "/tagpilot/", "/review/pin-feedback.js", "/review/controlpilot-hooks.js", "/api/review"):
    r = c.get(path, headers={"x-feedback-key": "maros"})
    out[path] = [r.status_code, "/review/pin-feedback.js" in r.text and "<script" in r.text]
out["hashed"] = [bool(re.search(r'src="/js/main\.js\?v=[0-9a-f]{12}"', c.get(p).text)) for p in ("/", "/index.html")]
print(json.dumps(out))
'''


class ReviewSwitchTests(unittest.TestCase):
    """The switch is read when ControlPilot starts, so each value runs in its own process."""

    def probe(self, value):
        with tempfile.TemporaryDirectory() as ws:
            env = {k: v for k, v in os.environ.items() if k != 'LP_REVIEW'}
            env.update(WORKSPACE_ROOT=ws, CONTROLPILOT_SETTINGS_PATH=str(Path(ws) / 'settings.json'))
            if value is not None:
                env['LP_REVIEW'] = value
            run = subprocess.run([sys.executable, '-c', APP_PROBE], cwd=REPO, env=env, capture_output=True,
                                 text=True, timeout=120)
            self.assertEqual(run.returncode, 0, run.stderr[-2000:])
            return json.loads(run.stdout.strip().splitlines()[-1]), Path(ws)

    def test_off_by_default_and_when_zero(self):
        for value in (None, '0', ''):
            with self.subTest(value=value):
                out, ws = self.probe(value)
                self.assertEqual(out['/'], [200, False])
                self.assertEqual(out['/tagpilot/'][1], False)
                self.assertEqual(out['/review/pin-feedback.js'][0], 404)
                self.assertEqual(out['/review/controlpilot-hooks.js'][0], 404)
                self.assertIn(out['/api/review'][0], (404, 405))
                self.assertFalse((ws / 'review').exists())
                self.assertEqual(out['hashed'], [True, True])

    def test_on_adds_the_overlay_to_both_apps(self):
        out, _ = self.probe('1')
        self.assertEqual(out['/'], [200, True])
        self.assertEqual(out['/index.html'], [200, True])
        self.assertEqual(out['/tagpilot/'], [200, True])
        self.assertEqual(out['/review/pin-feedback.js'][0], 200)
        self.assertEqual(out['/review/controlpilot-hooks.js'][0], 200)
        self.assertEqual(out['/api/review'][0], 200)
        self.assertEqual(out['hashed'], [True, True])


if __name__ == '__main__':
    unittest.main()
