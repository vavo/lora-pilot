"""Native ComfyUI comparison graphs, checked against the running node registry."""
import re
from typing import Annotated
from pathlib import Path
from urllib.parse import urlencode

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints

from .comfy_access import internal_headers
from .service_registry import local_url


class ComparisonRequest(BaseModel):
    artifact: str | None = Field(default=None, min_length=1, max_length=200)
    all_checkpoints: bool = False
    prompt: str = Field(min_length=1, max_length=2000)
    seed: int = Field(default=31337, ge=0, le=2**32 - 1)
    strength: float = Field(default=1.0, ge=0, le=2)


class SamplesRequest(BaseModel):
    prompts: list[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]] = Field(min_length=1, max_length=3)
    seed: int = Field(default=31337, ge=0, le=2**32 - 1)
    strength: float = Field(default=0.9, ge=0, le=2)


def comfy(method, path, **kwargs):
    try:
        with httpx.Client(timeout=30, trust_env=False) as client:
            response = client.request(method, f'{local_url("comfy")}/{path}', headers=internal_headers(), **kwargs)
            if response.status_code >= 400:
                raise HTTPException(400, 'ComfyUI rejected the comparison: ' + response.text[:1000])
            return response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, 'ComfyUI is unavailable. Start it in Services and try again.')


def checkpoint_order(name):
    match = re.search(r'(?:-step|-)(\d+)\.safetensors$', name)
    return (0, int(match[1]), name) if match else (1, 0, name)



def comparison_unavailable(family):
    if family not in {'sdxl', 'sd15', 'sd35_medium', 'sd35_large', 'flux1', 'anima', 'lumina2', 'hunyuan_image21'}:
        return 'Built-in comparisons are not available for this model family.'
    return None

def node_adder(nodes, registry):
    """Return add(node_id, kind, **inputs): it checks each node and input against the live ComfyUI registry."""
    def unreadable():
        return HTTPException(503, 'ComfyUI sent an unreadable node list. Check Services and try again.')
    if not isinstance(registry, dict):
        raise unreadable()

    def add(node_id, kind, **inputs):
        if kind not in registry:
            raise HTTPException(400, f'ComfyUI node {kind} is unavailable. Check the installed ComfyUI version.')
        entry = registry[kind]
        definition = entry.get('input') if isinstance(entry, dict) else None
        if not isinstance(definition, dict):
            raise unreadable()
        required, optional = definition.get('required', {}), definition.get('optional', {})
        if not isinstance(required, dict) or not isinstance(optional, dict):
            raise unreadable()
        known = {**required, **optional}
        for key, value in inputs.items():
            if key not in known:
                raise HTTPException(400, f'ComfyUI node {kind} does not support {key}')
            if not isinstance(known[key], (list, tuple)) or not known[key]:
                raise unreadable()
            allowed = known[key][0]
            if isinstance(allowed, list) and value not in allowed:
                raise HTTPException(400, f'{kind}: {value} is unavailable. Refresh ComfyUI models or check the training base model.')
        nodes[node_id] = {'class_type': kind, 'inputs': inputs}
        return [node_id, 0]
    return add


def loaders(family, config, add):
    """Add the base model, text encoder and VAE nodes of a family. Return (model, clip, vae)."""
    flux = family == 'flux1'
    sd3 = family in {'sd35_medium', 'sd35_large'}

    def model_name(key, folder):
        value = config.get(key)
        if not isinstance(value, str) or not value.strip():
            raise HTTPException(400, f'The training run does not record its {key}. Start a new run to compare it.')
        path = Path(value)
        parts = path.parts
        try:
            return Path(*parts[parts.index(folder) + 1:]).as_posix()
        except ValueError:
            raise HTTPException(400, f'The training {key} must be available in ComfyUI’s {folder} folder')

    if family in {'anima', 'lumina2', 'hunyuan_image21'}:
        model = add('1', 'UNETLoader', unet_name=model_name('pretrained_model_name_or_path', 'diffusion_models'), weight_dtype='default')
        if family == 'hunyuan_image21':
            clip = add('2', 'DualCLIPLoader', clip_name1=model_name('text_encoder', 'text_encoders'),
                       clip_name2=model_name('byt5', 'text_encoders'), type='hunyuan_image')
        else:
            clip = add('2', 'CLIPLoader', clip_name=model_name('qwen3' if family == 'anima' else 'gemma2', 'text_encoders'),
                       type='stable_diffusion' if family == 'anima' else 'lumina2')
        vae = add('3', 'VAELoader', vae_name=model_name('ae' if family == 'lumina2' else 'vae', 'vae'))
        if family == 'lumina2':
            model = add('6', 'ModelSamplingAuraFlow', model=model, shift=6.0)
    elif flux:
        model = add('1', 'UNETLoader', unet_name=model_name('pretrained_model_name_or_path', 'diffusion_models'), weight_dtype='default')
        clip = add('2', 'DualCLIPLoader', clip_name1=model_name('clip_l', 'text_encoders'), clip_name2=model_name('t5xxl', 'text_encoders'), type='flux')
        vae = add('3', 'VAELoader', vae_name=model_name('ae', 'vae'))
    else:
        model = add('1', 'CheckpointLoaderSimple', ckpt_name=model_name('pretrained_model_name_or_path', 'checkpoints'))
        clip, vae = ['1', 1], ['1', 2]
        if sd3:
            clip = add('2', 'TripleCLIPLoader', clip_name1=model_name('clip_l', 'text_encoders'),
                       clip_name2=model_name('clip_g', 'text_encoders'), clip_name3=model_name('t5xxl', 'text_encoders'))
            model = add('6', 'ModelSamplingSD3', model=model, shift=3.0)
        if config.get('vae'):
            if 'checkpoints' in Path(str(config['vae'])).parts:
                add('3', 'CheckpointLoaderSimple', ckpt_name=model_name('vae', 'checkpoints'))
                vae = ['3', 2]
            else:
                vae = add('3', 'VAELoader', vae_name=model_name('vae', 'vae'))
    return model, clip, vae


def sampling(family):
    """Family defaults: (size, latent node, steps, cfg, sampler, scheduler)."""
    flux = family == 'flux1'
    sd3 = family in {'sd35_medium', 'sd35_large'}
    size = 512 if family == 'sd15' else 2048 if family == 'hunyuan_image21' else 1024
    latent_type = 'EmptyLatentImage'
    if flux or sd3 or family == 'lumina2':
        latent_type = 'EmptySD3LatentImage'
    if family == 'hunyuan_image21':
        latent_type = 'EmptyHunyuanImageLatent'
    steps, cfg, sampler, scheduler = {
        'anima': (30, 4.0, 'euler', 'simple'),
        'lumina2': (25, 4.0, 'res_multistep', 'simple'),
        'hunyuan_image21': (20, 3.5, 'euler', 'simple'),
    }.get(family, (20, 1.0 if flux else 4.5 if sd3 else 7.0,
                   'euler' if flux or sd3 else 'dpmpp_2m', 'simple' if flux or sd3 else 'normal'))
    return size, latent_type, steps, cfg, sampler, scheduler


def lumina_prompt(config, text):
    system = config.get('system_prompt')
    return (system if isinstance(system, str) else 'You are an assistant designed to generate superior images with the superior degree of image-text alignment based on textual prompts or user prompts.') + ' <Prompt Start> ' + text


def graph(run, request, lora_name, registry):
    nodes = {}
    config = run.get('template') if isinstance(run.get('template'), dict) else {}
    family = run['spec']['family']
    if reason := comparison_unavailable(family):
        raise HTTPException(400, reason)
    add = node_adder(nodes, registry)
    model, clip, vae = loaders(family, config, add)
    size, latent_type, steps, cfg, sampler, scheduler = sampling(family)
    latent = add('5', latent_type, width=size, height=size, batch_size=1)
    names = [lora_name] if isinstance(lora_name, str) else lora_name
    for index, name in enumerate([None, *names]):
        base = 10 + index * 10
        branch_model, branch_clip = model, clip
        label = 'Without LoRA' if name is None else Path(name).name
        if name is not None:
            loader = '4' if index == 1 else str(base + 6)
            branch_model = add(loader, 'LoraLoader', model=model, clip=clip, lora_name=name,
                               strength_model=request.strength, strength_clip=request.strength)
            branch_clip = [loader, 1]
        text = request.prompt
        if family == 'lumina2':
            text = lumina_prompt(config, text)
        positive = add(str(base), 'CLIPTextEncode', text=text, clip=branch_clip)
        negative = add(str(base + 1), 'CLIPTextEncode', text='', clip=branch_clip)
        if family == 'flux1':
            positive = add(str(base + 2), 'FluxGuidance', conditioning=positive, guidance=3.5)
        samples = add(str(base + 3), 'KSampler', model=branch_model, positive=positive, negative=negative,
                      latent_image=latent, seed=request.seed, steps=steps, cfg=cfg,
                      sampler_name=sampler, scheduler=scheduler, denoise=1.0)
        image = add(str(base + 4), 'VAEDecode', samples=samples, vae=vae)
        add(str(base + 5), 'SaveImage', images=image, filename_prefix=f'LoRA-Pilot/{run["id"]}/{index:03d}')
        nodes[str(base + 5)]['_meta'] = {'title': label}
    return nodes


MAX_SAMPLE_CHECKPOINTS = 16
MAX_NODES = 512


def samples_graph(run, request, names, labels, registry):
    """One graph: for each LoRA file and prompt, a LoraLoader to SaveImage branch on shared base loaders.
    Return (nodes, outputs) where outputs lists each SaveImage node with its checkpoint and prompt index."""
    nodes = {}
    config = run.get('template') if isinstance(run.get('template'), dict) else {}
    family = run['spec']['family']
    if reason := comparison_unavailable(family):
        raise HTTPException(400, reason)
    add = node_adder(nodes, registry)
    model, clip, vae = loaders(family, config, add)
    size, latent_type, steps, cfg, sampler, scheduler = sampling(family)
    latent = add('5', latent_type, width=size, height=size, batch_size=1)
    outputs = []
    for ci, name in enumerate(names):
        for pi, prompt in enumerate(request.prompts):
            base = 100 + (ci * len(request.prompts) + pi) * 10
            loader = add(str(base + 6), 'LoraLoader', model=model, clip=clip, lora_name=name,
                         strength_model=request.strength, strength_clip=request.strength)
            branch_clip = [str(base + 6), 1]
            text = lumina_prompt(config, prompt) if family == 'lumina2' else prompt
            positive = add(str(base), 'CLIPTextEncode', text=text, clip=branch_clip)
            negative = add(str(base + 1), 'CLIPTextEncode', text='', clip=branch_clip)
            if family == 'flux1':
                positive = add(str(base + 2), 'FluxGuidance', conditioning=positive, guidance=3.5)
            latents = add(str(base + 3), 'KSampler', model=loader, positive=positive, negative=negative,
                          latent_image=latent, seed=request.seed, steps=steps, cfg=cfg,
                          sampler_name=sampler, scheduler=scheduler, denoise=1.0)
            image = add(str(base + 4), 'VAEDecode', samples=latents, vae=vae)
            add(str(base + 5), 'SaveImage', images=image,
                filename_prefix=f'LoRA-Pilot/{run["id"]}/samples/{ci:02d}-{pi}')
            label = f'{labels[ci]} #{pi + 1}'
            nodes[str(base + 5)]['_meta'] = {'title': label}
            outputs.append(dict(node_id=str(base + 5), checkpoint=labels[ci], prompt_index=pi, label=label))
    if len(nodes) > MAX_NODES:
        raise HTTPException(400, 'The sample graph is too large. Use fewer prompts.')
    return nodes, outputs


def sample_images(history, outputs):
    found = result_images(history, outputs)
    urls = {item['label']: item['url'] for item in found}
    return [dict(checkpoint=item['checkpoint'], prompt_index=item['prompt_index'], url=urls[item['label']])
            for item in outputs if item['label'] in urls]


def comparison_outputs(workflow):
    return [dict(node_id=node_id, label=node['_meta']['title'])
            for node_id, node in workflow.items() if node['class_type'] == 'SaveImage']


def result_images(history, expected=None):
    images = []
    expected = expected or [dict(node_id='15', label='Without LoRA'), dict(node_id='25', label='With LoRA')]
    all_outputs = history.get('outputs') if isinstance(history, dict) else None
    if not isinstance(all_outputs, dict):
        return images
    for entry in expected:
        node = all_outputs.get(entry['node_id'])
        found = node.get('images') if isinstance(node, dict) else None
        item = found[0] if isinstance(found, list) and found else None
        if isinstance(item, dict) and isinstance(item.get('filename'), str) and item['filename']:
            images.append(dict(label=entry['label'], url='/proxy/comfy/view?' + urlencode({
                'filename': item['filename'], 'subfolder': str(item.get('subfolder') or ''), 'type': 'output'})))
    return images
