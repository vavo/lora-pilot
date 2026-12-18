"""Exercise the real MCP transport and Dataset Builder, substituting only local compute."""
import asyncio
import base64
import io
import uuid
from unittest.mock import Mock, patch

import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from PIL import Image
from pydantic import ValidationError

from test_mcp_access import Workspace
from test_mcp_operations import Immediate
from apps.Portal.mcp_server.files import Rejected
from apps.Portal.mcp_server.operations import Execution, GIB
from apps.Portal.services.dataset_builder import DatasetBuilder


class BuildTests(Workspace):
    def setUp(self):
        super().setUp()
        self.store.claim()
        self.builder = DatasetBuilder(self.root, self.root / 'models', downloads=Mock())
        self.addCleanup(self.builder.close)
        self.builder.missing_models = Mock(return_value=[])
        self.builder.require_ready = Mock()
        self.builder.request = Mock(return_value={'name': 'fixture.png'})
        self.builder.review = Mock()
        def generate(job, graph, filename):
            Image.new('RGB', (512, 640), 'blue').save(self.builder.directory(job['id']) / filename)
        self.builder.generate = Mock(side_effect=generate)
        self.facade.writes = True
        self.execution = Execution(self.facade, 32 * GIB, builder=self.builder)
        self.execution.pool.shutdown()
        self.execution.pool = Immediate()
        self.addCleanup(self.execution.close)
        self.scopes = ['datasets:create', 'operations:read', 'datasets:inspect']
        self.writer, self.key = self.store.create_client('Builder', self.scopes, [], [], policy={'enabled': True})
        self.spec = dict(name='student', trigger='stud', count=4, prompt='University student')
        self.enterContext(patch('apps.Portal.mcp_server.operations.gpu_guard.conflicts', return_value=[]))
        self.enterContext(patch('apps.Portal.mcp_server.operations.gpu_guard.managed_conflicts', return_value=[]))
        self.enterContext(patch('shutil.disk_usage', return_value=Mock(free=64 * GIB)))

    def start(self):
        plan = self.facade.call(self.writer, 'dataset_build_plan', self.spec)
        self.store.approve(plan['id'], True)
        request = dict(plan_id=plan['id'], request_id=str(uuid.uuid4()))
        op = self.facade.call(self.writer, 'dataset_build_start', request)
        self.builder.thread.join(5)
        return self.facade.call(self.writer, 'operation_get', dict(operation_id=op['operation_id']))

    def test_sdk_build_from_prompt_through_publication(self):
        async def build(client):
            async def call(tool, **args):
                response = await client.call_tool(tool, args)
                self.assertFalse(response.is_error, response.content)
                return response.structured_content
            self.assertEqual({t.name for t in (await client.list_tools()).tools if t.name.startswith('dataset_build')},
                {'dataset_build_plan', 'dataset_build_start', 'dataset_build_preview', 'dataset_build_advance'})
            plan = await call('dataset_build_plan', **self.spec)
            self.assertEqual(plan['state'], 'pending')
            request = dict(plan_id=plan['id'], request_id=str(uuid.uuid4()))
            denied = await client.call_tool('dataset_build_start', request)
            self.assertEqual(denied.structured_content['error']['code'], 'APPROVAL_REQUIRED')
            self.builder.generate.assert_not_called()
            self.store.approve(plan['id'], True)
            op = await call('dataset_build_start', **request)
            handle = op['operation_id']
            self.assertEqual((await call('dataset_build_start', **request))['operation_id'], handle)
            for stage, action, indices in [('reference_review', 'choose_reference', [2]),
                                           ('trial_review', 'approve_trial', [0, 1, 2]),
                                           ('review', 'save', [1, 3])]:
                self.builder.thread.join(5)
                progress = await call('operation_get', operation_id=handle)
                self.assertEqual(progress['result']['stage'], stage)
                review = dict(operation_id=handle, revision=progress['result']['revision'])
                preview = await client.call_tool('dataset_build_preview', dict(review, index=indices[0]))
                self.assertFalse(preview.is_error, preview.content[0].type)
                with Image.open(io.BytesIO(base64.b64decode(preview.content[0].data))) as image:
                    self.assertEqual(image.format, 'JPEG')
                    self.assertLessEqual(max(image.size), 448)
                args = dict(review, action=action, indices=indices, request_id=str(uuid.uuid4()))
                step = await call('dataset_build_advance', **args)
                self.assertEqual(step['state'], 'succeeded', step)
                self.assertEqual(step, await call('dataset_build_advance', **args))
            finished = await call('operation_get', operation_id=handle)
            self.assertEqual(finished['state'], 'succeeded')
            self.assertEqual(finished['result']['exported_count'], 2)
            self.assertEqual(sorted(p.name for p in (self.root / 'datasets/1_student').iterdir()),
                             ['002.png', '004.png', 'generation.json'])
            self.assertEqual(self.builder.generate.call_count, 8)
            self.builder.downloads.start.assert_not_called()

        async def run():
            await self.runtime.start()
            try:
                async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=self.app()),
                        headers={'Authorization': 'Bearer ' + self.key}) as http:
                    async with Client(streamable_http_client(self.runtime.origin + '/mcp', http_client=http)) as client:
                        await build(client)
            finally:
                await self.runtime.stop()
        asyncio.run(run())

    def test_scope_limits_and_no_downloads(self):
        with self.assertRaises(Rejected):
            self.facade.call(self.a, 'dataset_build_plan', self.spec)
        for change in [dict(source='photo'), dict(dataset='1_private'), dict(name='../escape'),
                       dict(count=101), dict(lora_id='0' * 32), dict(vary_hair='false')]:
            with self.subTest(change=change), self.assertRaises(ValidationError):
                self.facade.call(self.writer, 'dataset_build_plan', {**self.spec, **change})
        for change in [dict(name='private'), dict(prompt='  ')]:
            with self.assertRaises(Rejected):
                self.facade.call(self.writer, 'dataset_build_plan', {**self.spec, **change})
        self.builder.missing_models.return_value = ['realvisxl-v5']
        with self.assertRaisesRegex(Rejected, 'MODELS_MISSING'):
            self.facade.call(self.writer, 'dataset_build_plan', self.spec)
        self.builder.missing_models.return_value = []
        self.execution.budget = 1
        with self.assertRaisesRegex(Rejected, 'LIMIT_EXCEEDED'):
            self.facade.call(self.writer, 'dataset_build_plan', self.spec)
        self.facade.writes = False
        self.assertFalse(self.facade.allowed(self.store.principal(self.writer), 'dataset_build_preview'))
        self.builder.downloads.start.assert_not_called()

    def test_foreign_stale_and_revoked_decisions_do_not_continue(self):
        status = self.start()
        args = dict(operation_id=status['operation_id'], revision=status['result']['revision'])
        other, _ = self.store.create_client('Other', self.scopes, [], [])
        with self.assertRaises(Rejected):
            self.facade.call(other, 'dataset_build_preview', dict(args, index=0))
        step = dict(args, action='choose_reference', indices=[1], request_id=str(uuid.uuid4()))
        with self.assertRaises(Rejected):
            self.facade.call(other, 'dataset_build_advance', step)
        for changes, error in [(dict(revision='0'*64), 'PLAN_STALE'), (dict(indices=[-1]), 'INVALID_INPUT'),
                               (dict(action='save'), 'INVALID_INPUT')]:
            result = self.facade.call(self.writer, 'dataset_build_advance',
                                      {**step, **changes, 'request_id': str(uuid.uuid4())})
            self.assertEqual(result['error'], error)
        self.store.change_client(self.writer, 'Updated', self.scopes, [], [], 1, {})
        with self.assertRaises(Rejected):
            self.facade.call(self.writer, 'dataset_build_advance', step)
        with self.assertRaises(Rejected):
            self.facade.call(self.writer, 'dataset_build_preview', dict(args, index=0))
        self.assertEqual(self.builder.generate.call_count, 4)

    def test_agent_cannot_reverse_owner_exclusion_or_replace_existing_folder(self):
        status = self.start()
        handle = status['operation_id']
        def advance(stage, action, indices):
            return self.facade.call(self.writer, 'dataset_build_advance', dict(operation_id=handle,
                revision=stage['result']['revision'], action=action, indices=indices, request_id=str(uuid.uuid4())))
        self.assertEqual(advance(status, 'choose_reference', [0])['state'], 'succeeded')
        self.builder.thread.join(5)
        job = self.builder.read(self.store.operation(self.writer, handle)['job_id'])
        job['items'][0].update(accepted=False, user_reviewed=True)
        self.builder.save(job)
        trial = self.facade.call(self.writer, 'operation_get', dict(operation_id=handle))
        self.assertEqual(advance(trial, 'approve_trial', [0, 1, 2])['error'], 'CONFLICT')
        self.assertEqual(advance(trial, 'save', [0])['error'], 'CONFLICT')
        target = self.root / 'datasets/1_student'
        target.mkdir()
        self.assertEqual(advance(trial, 'save', [1])['error'], 'CONFLICT')
        self.assertFalse(list(target.iterdir()))

    def test_model_removed_after_approval_does_not_trigger_download(self):
        plan = self.facade.call(self.writer, 'dataset_build_plan', self.spec)
        self.store.approve(plan['id'], True)
        self.builder.missing_models.return_value = ['realvisxl-v5']
        op = self.facade.call(self.writer, 'dataset_build_start', dict(plan_id=plan['id'], request_id=str(uuid.uuid4())))
        self.assertEqual(op['state'], 'failed')
        self.builder.downloads.start.assert_not_called()
