import asyncio
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from apps.Portal.services import tagpilot_ai, tagpilot_local


class TagPilotLocalTests(unittest.TestCase):
    def test_local_provider_honors_shared_model_directory(self):
        self.assertEqual(tagpilot_local.model_directory({'MODELS_DIR': '/custom/models'}),
                         Path('/custom/models/text_encoders/Qwen3-VL-2B-Instruct'))

    def image_bytes(self):
        output = io.BytesIO()
        Image.new('RGB', (256, 256), 'red').save(output, 'PNG')
        return output.getvalue()

    def test_local_provider_uses_shared_offline_worker_without_key(self):
        directories = []
        def worker(command, **kwargs):
            directory = Path(command[2])
            directories.append(directory)
            self.assertEqual(Path(command[1]).name, 'tagpilot_local.py')
            self.assertEqual(kwargs['env']['HF_HUB_OFFLINE'], '1')
            self.assertEqual(kwargs['env']['TRANSFORMERS_OFFLINE'], '1')
            request = json.loads((directory / 'vision-request.json').read_text())
            self.assertEqual(request['mode'], 'text')
            self.assertIn('caption', request['prompt'])
            self.assertTrue((directory / 'image.png').is_file())
            (directory / 'vision-result.json').write_text(json.dumps({'image.png': {'text': 'A red image.'}}))
        with patch.object(tagpilot_local, 'model_ready', return_value=True), \
             patch.object(tagpilot_local.subprocess, 'run', side_effect=worker):
            result = asyncio.run(tagpilot_ai.generate(provider='local', mode='caption', prompt='',
                image_bytes=self.image_bytes(), mime_type='image/png', environ={}))
        self.assertEqual(result['text'], 'A red image.')
        self.assertEqual(result['provider'], 'local')
        self.assertTrue(all(not directory.exists() for directory in directories))

    def test_missing_weights_are_actionable_and_never_launch_worker(self):
        with patch.object(tagpilot_local, 'model_ready', return_value=False), \
             patch.object(tagpilot_local.subprocess, 'run') as worker:
            with self.assertRaisesRegex(ValueError, 'local captioner .Qwen3-VL. is not installed'):
                tagpilot_local.generate(self.image_bytes(), 'caption', {})
        worker.assert_not_called()
        with self.assertRaisesRegex(ValueError, 'does not use an API key'):
            tagpilot_ai.secret_name_for_provider('local')

    def test_worker_failure_has_no_cloud_fallback(self):
        with patch.object(tagpilot_local, 'model_ready', return_value=True), \
             patch.object(tagpilot_local.subprocess, 'run', side_effect=OSError('failure')):
            with self.assertRaisesRegex(tagpilot_ai.ProviderRequestError, 'no external API'):
                asyncio.run(tagpilot_ai.generate(provider='local', mode='tags', prompt='',
                    image_bytes=self.image_bytes(), mime_type='image/png', environ={}))

    def test_invalid_image_is_rejected_before_inference(self):
        with patch.object(tagpilot_local, 'model_ready', return_value=True), \
             patch.object(tagpilot_local.subprocess, 'run') as worker:
            with self.assertRaises(ValueError):
                tagpilot_local.generate(b'invalid', 'caption', {})
        worker.assert_not_called()


class BuilderCheckPromptTests(unittest.TestCase):
    def test_bf16_only_with_the_cpu_flags_and_fp32_when_unreadable(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            info = Path(folder) / 'cpuinfo'
            for text, expected in (('flags : fpu avx512f avx512_bf16', True), ('flags : amx_bf16 sse', True),
                                   ('flags : fpu avx2 avx512f', False), ('Features : bf16 asimd', False)):
                info.write_text(text)
                self.assertEqual(tagpilot_local.cpu_has_bf16(info), expected, text)
            info.write_bytes(b'\xff\xfe\x00 avx512_bf16')
            self.assertTrue(tagpilot_local.cpu_has_bf16(info))
            self.assertFalse(tagpilot_local.cpu_has_bf16(Path(folder) / 'missing'))

    def test_review_prompt_has_no_viewpoint_judgement_and_accepts_small_faces(self):
        item = {'shot': 'full-body view, front-left three-quarter view'}
        for subject in ('person', 'character'):
            for goal in ('identity', 'character'):
                prompt = tagpilot_local.review_prompt({'subject': subject, 'goal': goal}, item)
                self.assertNotIn('viewpoint', prompt)
                self.assertIn('"different" only when it is clearly another subject', prompt)
                self.assertIn(item['shot'], prompt)
        person = tagpilot_local.review_prompt({'subject': 'person', 'goal': 'identity'}, item)
        self.assertIn('A small face is normal', person)
        self.assertNotIn('face is hidden, too small', person)
        self.assertIn('Clothes, hairstyle, pose, camera angle and background are allowed to differ', person)
        self.assertIn('must also match', tagpilot_local.review_prompt({'subject': 'person', 'goal': 'character'}, item))
        self.assertIn('Do not require human skin', tagpilot_local.review_prompt({'subject': 'character', 'goal': 'identity'}, item))
