import json, tempfile, unittest, os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
import httpx
from fastapi.testclient import TestClient
from apps.Portal import app as portal
from apps.Portal.services import runpod


class Reminder(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory(); self.addCleanup(self.t.cleanup)
        self.path = Path(self.t.name) / 's.json'
        p = patch.object(portal, 'CONTROLPILOT_SETTINGS_PATH', self.path); p.start(); self.addCleanup(p.stop)

    def post(self, c, raw):
        return c.post('/api/settings/ui', content=raw, headers={'Content-Type': 'application/json'})

    def test_bad_values_are_400_or_422(self):
        with TestClient(portal.app, raise_server_exceptions=False) as c:
            for raw in ['[1]', '{"a":1}', '"5"', 'true', 'false', '0', '-1', 'NaN', 'Infinity', '-Infinity', '1e999', '1e7', '1' + '0' * 400, '0.0']:
                with self.subTest(raw=raw):
                    r = self.post(c, '{"theme":"light","sidebar_compact":false,"spending_reminder_usd": %s}' % raw)
                    self.assertIn(r.status_code, (400, 422), r.text)

    def test_good_values(self):
        with TestClient(portal.app) as c:
            for raw, exp in [('5', 5), ('0.01', 0.01), ('1000000', 1000000), ('null', None)]:
                r = self.post(c, '{"theme":"light","sidebar_compact":false,"spending_reminder_usd": %s}' % raw)
                self.assertEqual(r.status_code, 200, r.text)
                self.assertEqual(c.get('/api/settings').json()['spending_reminder_usd'], exp)

    def test_omitted_keeps_saved(self):
        with TestClient(portal.app) as c:
            self.post(c, '{"theme":"light","sidebar_compact":false,"spending_reminder_usd": 7.5}')
            self.post(c, '{"theme":"dark","sidebar_compact":true}')
            self.assertEqual(c.get('/api/settings').json()['spending_reminder_usd'], 7.5)
            c.post('/api/settings/copilot-defaults', json={'allow_all_urls': True})
            c.post('/api/settings/shutdown-defaults', json={'shutdown_mode': 'stop', 'hours': 1, 'mins': 1, 'secs': 0})
            self.assertEqual(c.get('/api/settings').json()['spending_reminder_usd'], 7.5)

    def test_corrupt_file_values(self):
        for bad in ['"x"', '[1]', '{}', 'true', '-3', '0', '1e999', 'NaN', 'Infinity', '10' + '0' * 400, 'null']:
            with self.subTest(bad=bad):
                self.path.write_text('{"theme":"dark","spending_reminder_usd": %s}' % bad)
                with TestClient(portal.app, raise_server_exceptions=False) as c:
                    r = c.get('/api/settings')
                    self.assertEqual(r.status_code, 200, r.text)
                    self.assertIsNone(r.json()['spending_reminder_usd'])
                    self.assertEqual(r.json()['theme'], 'dark')
                    r = self.post(c, '{"theme":"light","sidebar_compact":false}')
                    self.assertEqual(r.status_code, 200, r.text)

    def test_unreadable_file_stays_locked(self):
        self.path.write_bytes(b'\xff\xfe{')
        with TestClient(portal.app, raise_server_exceptions=False) as c:
            self.assertEqual(c.get('/api/settings').status_code, 401)
            self.assertEqual(self.post(c, '{"theme":"light","sidebar_compact":false}').status_code, 401)
        self.assertEqual(self.path.read_bytes(), b'\xff\xfe{')


class Week(unittest.TestCase):
    def run_with(self, handler):
        with patch.dict(os.environ, {'RUNPOD_POD_ID': 'p', 'RUNPOD_API_KEY': 'k'}, clear=True), \
             patch.object(runpod, 'client', runpod.RunpodClient(httpx.MockTransport(handler))):
            return runpod.billing_week('p')

    def test_partial(self):
        for totals in [{'totalAmount': 3}, {}, None, {'totalAmount': 'x', 'gpuAmount': 1, 'cpuAmount': 1, 'diskAmount': 1},
                       {'totalAmount': -1, 'gpuAmount': 1, 'cpuAmount': 1, 'diskAmount': 1}]:
            with self.subTest(totals=totals):
                r = self.run_with(lambda req: httpx.Response(200, json={'metadata': {'totals': totals}}))
                self.assertFalse(r['available']); self.assertNotIn('total_usd', r)

    def test_shapes_and_errors(self):
        for resp in [httpx.Response(200, json=[]), httpx.Response(200, json={'metadata': []}), httpx.Response(200, text='nope'),
                     httpx.Response(403, json={}), httpx.Response(500)]:
            with self.subTest(resp=resp.status_code):
                r = self.run_with(lambda req, resp=resp: resp)
                self.assertFalse(r['available'])

    def test_timeout(self):
        def h(req): raise httpx.ReadTimeout('t')
        r = self.run_with(h); self.assertFalse(r['available'])

    def test_cache_key_differs_from_today(self):
        seen = []
        def h(req):
            seen.append(req.url.params['startTime'])
            return httpx.Response(200, json={'metadata': {'totals': {'totalAmount': 1, 'gpuAmount': 1, 'cpuAmount': 0, 'diskAmount': 0}}})
        with patch.dict(os.environ, {'RUNPOD_POD_ID': 'p', 'RUNPOD_API_KEY': 'k'}, clear=True), \
             patch.object(runpod, 'client', runpod.RunpodClient(httpx.MockTransport(h))):
            a = runpod.billing_today('p'); b = runpod.billing_week('p')
        self.assertEqual(len(set(seen)), 2); self.assertEqual(a['available'], b['available'])

if __name__ == '__main__': unittest.main()
