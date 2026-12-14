import io
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image
from PIL.PngImagePlugin import PngInfo

from apps.Portal.services.generate import generate_graph
from apps.Portal.services.gallery_metadata import TEXT_LIMIT, comfy_metadata, parameters_metadata, read_metadata
from apps.Portal.services.guided_training import FLUX_MODELS
from apps.Portal.services.lora_comparison import ComparisonRequest, graph as comparison_graph
import test_guided_training

LORAS = [('one.safetensors', 0.9), ('two.safetensors', 0.5), ('three.safetensors', 0.25), ('four.safetensors', 1.0)]


def registry():
    value = test_guided_training.ComparisonGraphTests().registry()
    value['CheckpointLoaderSimple']['input']['required']['ckpt_name'] = [['base.safetensors', 'v1-5-pruned-emaonly.safetensors']]
    value['LoraLoader']['input']['required']['lora_name'] = [[name for name, _ in LORAS] + ['trained.safetensors']]
    return value


def request(family):
    flux = family == 'flux1'
    return dict(loras=[dict(name=name, strength=strength) for name, strength in LORAS], width=512, height=512,
                steps=23, cfg=6.5, guidance=3.5, sampler='dpmpp_2m', scheduler='normal', seed=424242,
                final_prompt='a red fox, ohwx', negative='' if flux else 'blurry, lowres')


def write_png(path, text=None, size=(8, 6)):
    info = PngInfo()
    for key, value in (text or {}).items():
        info.add_text(key, value)
    Image.new('RGB', size).save(path, pnginfo=info)
    return path


class MetadataTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def read(self, text=None, name='x.png'):
        return read_metadata(write_png(self.dir / name, text))

    def graph_meta(self, family, config):
        graph = generate_graph(family, config, request(family), registry(), 'a' * 32)
        meta, readable = self.read({'prompt': json.dumps(graph)})
        self.assertTrue(readable)
        return meta

    def assert_generate_meta(self, meta, model, negative):
        self.assertEqual(meta['model'], model)
        self.assertEqual(meta['loras'], [dict(name=name[:-len('.safetensors')], strength=strength) for name, strength in LORAS])
        self.assertEqual(meta['prompt'], 'a red fox, ohwx')
        self.assertEqual(meta.get('negative'), negative)
        self.assertEqual((meta['seed'], meta['steps'], meta['sampler'], meta['scheduler']), (424242, 23, 'dpmpp_2m', 'normal'))
        self.assertEqual((meta['width'], meta['height']), (8, 6))
        self.assertTrue(meta['graph'])

    def test_generate_sdxl_graph_with_four_loras_in_order(self):
        meta = self.graph_meta('sdxl', {'pretrained_model_name_or_path': '/m/checkpoints/base.safetensors'})
        self.assert_generate_meta(meta, 'base', 'blurry, lowres')
        self.assertEqual(meta['cfg'], 6.5)

    def test_generate_sd15_graph_with_four_loras_in_order(self):
        meta = self.graph_meta('sd15', {'pretrained_model_name_or_path': '/m/checkpoints/v1-5-pruned-emaonly.safetensors'})
        self.assert_generate_meta(meta, 'v1-5-pruned-emaonly', 'blurry, lowres')

    def test_generate_flux_graph_reads_prompt_through_flux_guidance(self):
        config = {key: '/m/' + relative for key, (_, relative) in FLUX_MODELS.items()}
        graph = generate_graph('flux1', config, request('flux1'), registry(), 'a' * 32)
        self.assertEqual(graph['13']['inputs']['positive'], ['12', 0])  # The sampler reads FluxGuidance, not the encoder.
        meta = self.graph_meta('flux1', config)
        self.assert_generate_meta(meta, 'flux1-dev', None)  # FLUX ignores the negative prompt: empty text is no negative.
        self.assertEqual(meta['cfg'], 1.0)

    def test_lora_comparison_graph_yields_its_lora(self):
        run = {'id': 'a' * 32, 'spec': {'family': 'sdxl'},
               'template': {'pretrained_model_name_or_path': '/m/checkpoints/base.safetensors'}}
        graph = comparison_graph(run, ComparisonRequest(artifact='trained.safetensors', prompt='a portrait', seed=42, strength=0.6),
                                 'trained.safetensors', registry())
        meta, readable = self.read({'prompt': json.dumps(graph)})
        self.assertTrue(readable)
        self.assertEqual(meta['model'], 'base')
        self.assertEqual(meta['prompt'], 'a portrait')
        self.assertIn(dict(name='trained', strength=0.6), meta['loras'])

    def test_a1111_parameters_block(self):
        block = ('a cat <lora:catstyle:0.7> sitting\nNegative prompt: blurry, bad hands\n'
                 'Steps: 28, Sampler: Euler a, CFG scale: 7.5, Seed: 1234, Size: 512x512, Model: dreamshaper_8')
        meta, readable = self.read({'parameters': block})
        self.assertTrue(readable)
        self.assertEqual((meta['steps'], meta['sampler'], meta['cfg'], meta['seed'], meta['model']),
                         (28, 'Euler a', 7.5, 1234, 'dreamshaper_8'))
        self.assertEqual(meta['negative'], 'blurry, bad hands')
        self.assertEqual(meta['prompt'], 'a cat <lora:catstyle:0.7> sitting')
        self.assertEqual(meta['loras'], [dict(name='catstyle', strength=0.7)])
        self.assertEqual(parameters_metadata('only a prompt'), {'prompt': 'only a prompt'})

    def test_invokeai_sd_metadata(self):
        invoke = {'model': 'stable diffusion', 'model_weights': 'sd-1.5.safetensors',
                  'image': {'prompt': [{'prompt': 'a boat', 'weight': 1}], 'steps': 30, 'cfg_scale': 8.0, 'seed': 99,
                            'sampler': 'k_euler'}}
        meta, _ = self.read({'sd-metadata': json.dumps(invoke)})
        self.assertEqual((meta['prompt'], meta['steps'], meta['cfg'], meta['seed'], meta['sampler'], meta['model']),
                         ('a boat', 30, 8.0, 99, 'k_euler', 'sd-1.5'))

    def test_a_prompt_chunk_that_is_not_json_is_read_as_text(self):
        meta, readable = self.read({'prompt': 'not { json'})
        self.assertTrue(readable)
        self.assertEqual(meta['prompt'], 'not { json')

    def test_malformed_graphs_never_raise(self):
        cases = {
            'list': '[1, 2, 3]', 'dict of non-dicts': '{"1": 5, "2": "x", "3": null}', 'empty': '{}',
            'inputs not a dict': '{"1": {"class_type": "KSampler", "inputs": [1, 2]}}',
            'inputs null': '{"1": {"class_type": "KSampler", "inputs": null}}',
            'no sampler': '{"1": {"class_type": "CLIPTextEncode", "inputs": {"text": "only text"}}}',
            'nan and huge': '{"1": {"class_type": "KSampler", "inputs": {"steps": NaN, "cfg": Infinity, "seed": 1e400, '
                            '"noise_seed": 99999999999999999999999}}}',
            'bad refs': '{"1": {"class_type": "KSampler", "inputs": {"model": [], "positive": ["x"], "negative": 5}}}',
        }
        for name, raw in cases.items():
            with self.subTest(name):
                comfy_metadata(raw)
                self.assertEqual(self.read({'prompt': raw})[1], True)

    def test_graph_without_a_sampler_still_gives_its_prompt(self):
        meta = comfy_metadata('{"1": {"class_type": "CLIPTextEncode", "inputs": {"text": "only text"}}}')
        self.assertEqual(meta['prompt'], 'only text')
        self.assertNotIn('steps', meta)

    def test_nan_and_huge_numbers_are_dropped(self):
        meta = comfy_metadata('{"1": {"class_type": "KSampler", "inputs": {"steps": NaN, "cfg": Infinity, "seed": 99999999999999999999999}}}')
        self.assertEqual({key: meta.get(key) for key in ('steps', 'cfg', 'seed')}, {'steps': None, 'cfg': None, 'seed': None})

    def test_a_model_reference_cycle_terminates(self):
        graph = {'1': {'class_type': 'KSampler', 'inputs': {'model': ['2', 0], 'positive': ['3', 0]}},
                 '2': {'class_type': 'LoraLoader', 'inputs': {'model': ['2', 0], 'lora_name': 'loop.safetensors'}},
                 '3': {'class_type': 'FluxGuidance', 'inputs': {'conditioning': ['3', 0]}}}
        meta = comfy_metadata(json.dumps(graph))
        self.assertEqual(meta['loras'], [dict(name='loop', strength=1.0)])
        self.assertNotIn('prompt', meta)

    def test_a_huge_text_chunk_is_cut_to_the_limit(self):
        graph = {'1': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'x' * (5 * 1024 ** 2)}}}
        meta, readable = self.read({'prompt': json.dumps(graph)})
        self.assertTrue(readable)
        self.assertEqual(len(meta['prompt']), TEXT_LIMIT)
        meta, _ = self.read({'parameters': 'y' * (5 * 1024 ** 2)}, 'big.png')
        self.assertEqual(len(meta['prompt']), TEXT_LIMIT)

    def test_a_png_cut_inside_its_header_is_unreadable(self):
        path = write_png(self.dir / 'whole.png', {'parameters': 'a cat'}, size=(200, 200))
        cut = self.dir / 'cut.png'
        cut.write_bytes(path.read_bytes()[:20])
        self.assertEqual(read_metadata(cut), ({}, False))

    # BUG gallery_metadata.py read_metadata: Image.open reads only the header chunks and never loads or verifies the
    # pixel data, so a PNG cut in the middle of its image data is reported readable (True) with its text chunks.
    # A half-written file is then indexed as readable at once instead of waiting for UNREADABLE_GRACE.
    def test_a_png_cut_inside_its_image_data_is_unreadable(self):
        path = write_png(self.dir / 'whole.png', {'parameters': 'a cat'}, size=(200, 200))
        data = path.read_bytes()
        cut = self.dir / 'cut.png'
        cut.write_bytes(data[:len(data) // 2])
        self.assertEqual(read_metadata(cut), ({}, False))

    def test_a_missing_file_is_unreadable(self):
        self.assertEqual(read_metadata(self.dir / 'none.png'), ({}, False))

    def test_a_jpeg_with_exif_description_gives_the_prompt(self):
        image = Image.new('RGB', (10, 10))
        exif = Image.Exif()
        exif[270] = 'a jpeg cat\nNegative prompt: dog\nSteps: 12, Sampler: Euler'
        path = self.dir / 'x.jpg'
        image.save(path, exif=exif)
        meta, readable = read_metadata(path)
        self.assertTrue(readable)
        self.assertEqual((meta['prompt'], meta['negative'], meta['steps'], meta['sampler']), ('a jpeg cat', 'dog', 12, 'Euler'))


if __name__ == '__main__':
    unittest.main()
