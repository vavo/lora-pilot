"""The comparison and MCP compare graphs stay byte-identical when graph() changes."""
import json
import unittest
from pathlib import Path

import test_guided_training
from apps.Portal.services.guided_training import MODEL_FILES
from apps.Portal.services.lora_comparison import ComparisonRequest, graph

def registry():
    r = test_guided_training.ComparisonGraphTests().registry()
    r['LoraLoader']['input']['required']['lora_name'] = [['trained.safetensors', 'epoch2.safetensors', 'ControlPilot-MCP/op/checkpoint.safetensors']]
    r['CheckpointLoaderSimple']['input']['required']['ckpt_name'] = [['base.safetensors', 'v1-5-pruned-emaonly.safetensors', 'sd3.5_medium.safetensors', 'sd3.5_large.safetensors', 'sd_xl_base_1.0.safetensors']]
    r['VAELoader']['input']['required']['vae_name'][0].append('sdxl_vae.safetensors')
    r['TripleCLIPLoader'] = {'input': {'required': {'clip_name1': [['clip_l.safetensors']], 'clip_name2': [['clip_g.safetensors']], 'clip_name3': [['t5xxl_fp16.safetensors']]}}}
    r['ModelSamplingSD3'] = {'input': {'required': {'model': ['MODEL'], 'shift': ['FLOAT']}}}
    return r

def cases():
    out = {}
    for family, files in MODEL_FILES.items():
        run = {'id': 'a' * 32, 'spec': {'family': family}, 'template': {k: '/workspace/models/' + rel for k, (_, rel) in files.items()}}
        out[family + ':one'] = (run, ComparisonRequest(prompt='portrait', seed=17, strength=0.8), 'trained.safetensors')
        out[family + ':two'] = (run, ComparisonRequest(prompt='portrait', seed=17), ['trained.safetensors', 'epoch2.safetensors'])
    sdxl = {'id': 'b' * 32, 'spec': {'family': 'sdxl'}, 'template': {'pretrained_model_name_or_path': '/workspace/models/checkpoints/base.safetensors'}}
    out['sdxl:plain'] = (sdxl, ComparisonRequest(prompt='p', seed=1), ['trained.safetensors'])
    out['sdxl:vae'] = (dict(sdxl, template=dict(sdxl['template'], vae='/workspace/models/vae/sdxl_vae.safetensors')), ComparisonRequest(prompt='p'), 'trained.safetensors')
    out['sdxl:vae-checkpoint'] = (dict(sdxl, template=dict(sdxl['template'], vae='/workspace/models/checkpoints/base.safetensors')), ComparisonRequest(prompt='p'), 'trained.safetensors')
    out['lumina2:system'] = (dict(id='c'*32, spec={'family':'lumina2'}, template=dict({k: '/workspace/models/' + rel for k, (_, rel) in MODEL_FILES['lumina2'].items()}, system_prompt='Custom.')), ComparisonRequest(prompt='p'), 'trained.safetensors')
    mcp = dict(id='op', spec={'family': 'sdxl'}, template={'pretrained_model_name_or_path': '/workspace/models/checkpoints/sd_xl_base_1.0.safetensors'})
    out['mcp:sdxl'] = (mcp, ComparisonRequest(artifact='checkpoint.safetensors', prompt='mcp prompt', seed=5, strength=0.7), 'ControlPilot-MCP/op/checkpoint.safetensors')
    return out


FIXTURE = Path(__file__).parent / 'fixtures/comparison_graphs.json'


class ComparisonSnapshotTests(unittest.TestCase):
    def test_all_families_and_the_mcp_graph_match_the_recorded_graphs(self):
        expected = json.loads(FIXTURE.read_text())
        self.assertEqual(sorted(expected), sorted(cases()))
        for key, (run, request, names) in cases().items():
            with self.subTest(key):
                actual = graph(run, request, names, registry())
                self.assertEqual(json.dumps(actual, sort_keys=True, separators=(',', ':')),
                                 json.dumps(expected[key], sort_keys=True, separators=(',', ':')))
