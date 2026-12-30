"""Execution checks and owner limits use the real workspace and owner routes."""
import os
from unittest.mock import patch
import subprocess

from starlette.testclient import TestClient

from apps.Portal.mcp_server import readiness
from apps.Portal.mcp_server.files import Rejected
from apps.Portal.mcp_server.operations import Execution, GIB
from test_mcp_access import Workspace


class ReadinessTests(Workspace):
    def test_checks_fail_closed_and_leave_ledger_untouched(self):
        before = self.store.read()
        with patch.dict(os.environ, {}, clear=True), patch.object(readiness, 'gpu_ready') as gpu:
            self.assertEqual(len(readiness.readiness(self.store.files)[1]), 4)
            gpu.assert_not_called()
            os.environ.update(MCP_GPU_VERIFIED='1', MCP_STORAGE_VERIFIED='1', MCP_EXECUTION_ENABLED='1',
                              MCP_WRITE_BUDGET_BYTES=str(GIB))
            gpu.return_value = True
            self.assertEqual(readiness.readiness(self.store.files), (GIB, []))
            gpu.return_value = False
            self.assertIn('CUDA', readiness.readiness(self.store.files)[1][0])
            with patch.object(self.store.files, 'write', side_effect=OSError):
                self.assertIn('private', readiness.readiness(self.store.files)[1][0])
        self.assertEqual(self.store.read(), before)
        self.assertFalse(list((self.root / 'config').glob('.mcp-check-*')))

    def test_gpu_probe_has_a_timeout_and_fails_closed(self):
        with patch.object(subprocess, 'run', side_effect=subprocess.TimeoutExpired('python', 15)) as run:
            self.assertFalse(readiness.gpu_ready())
            self.assertEqual(run.call_args.kwargs['timeout'], 15)
        with patch.object(subprocess, 'run', side_effect=FileNotFoundError):
            self.assertFalse(readiness.gpu_ready())

    def test_owner_budget_cannot_exceed_deployment_or_undercut_reservations(self):
        self.runtime.setup_sdk()
        url = '/api/settings/mcp'
        with TestClient(self.app(), base_url='http://127.0.0.1:7878', raise_server_exceptions=False) as client:
            client.cookies.set('owner', 'session')
            headers = {'Origin': 'http://127.0.0.1:7878', 'X-MCP-CSRF': client.get(url).json()['csrf']}

            def save(amount, password='correct'):
                return client.post(url + '/budget', headers=headers, json=dict(password=password, budget_bytes=amount))

            self.assertEqual(save(GIB).status_code, 409)
            self.facade.writes = True
            execution = Execution(self.facade, 8 * GIB)
            self.addCleanup(execution.close)
            self.assertEqual(save(GIB, 'wrong').status_code, 403)
            self.assertEqual(save(9 * GIB).status_code, 409)
            self.assertEqual(save(4 * GIB).status_code, 200)
            self.assertEqual(client.get(url).json()['limits'], dict(ceiling=8 * GIB, budget=4 * GIB, reserved=0))
            with self.assertRaisesRegex(Rejected, 'LIMIT_EXCEEDED'):
                execution.capacity(5 * GIB)
            with self.store.transaction() as data:
                data['operations']['test'] = dict(id='test', payload=dict(allocation_bytes=2 * GIB))
            self.assertEqual(save(GIB).status_code, 409)
            self.assertEqual(self.store.read()['budget_bytes'], 4 * GIB)
