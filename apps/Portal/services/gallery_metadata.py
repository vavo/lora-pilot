"""Read generation settings from an image file: ComfyUI graphs, A1111 parameters, InvokeAI sd-metadata, EXIF.

Moved from MediaPilot (extract_metadata, extract_comfy_metadata) and extended: every LoRA of a chain, the base model,
the seed, the negative prompt and prompts behind FluxGuidance. Nothing here raises on a malformed file.
"""
import json
import re

from PIL import Image

GRAPH_LIMIT = 2 * 1024 ** 2  # Characters of one graph chunk. A larger chunk counts as no workflow.
TEXT_LIMIT = 20000  # Characters kept of one prompt; a huge text chunk must not fill the index.
LORA_PROMPT = re.compile(r'<lora:([^>:]+)(?::(-?[0-9.]+))?>', re.IGNORECASE)
PARAMETER = {key: re.compile(pattern, re.IGNORECASE) for key, pattern in {
    'steps': r'Steps: (\d+)', 'cfg': r'CFG scale: ([0-9.]+)', 'sampler': r'Sampler: ([^,\n]+)',
    'scheduler': r'Schedule(?:r| type): ([^,\n]+)', 'seed': r'Seed: (\d+)', 'model': r'Model: ([^,\n]+)'}.items()}
SAMPLERS = {'ksampler', 'ksampleradvanced', 'samplercustom', 'samplercustomadvanced'}
MODEL_LOADERS = {'checkpointloadersimple': 'ckpt_name', 'checkpointloader': 'ckpt_name', 'unetloader': 'unet_name',
                 'unetloadergguf': 'unet_name', 'diffusersloader': 'model_path'}


def parse_object(value):
    if isinstance(value, dict):
        return value
    if not isinstance(value, (str, bytes)):
        return None
    text = value.strip() if isinstance(value, str) else value.decode('utf-8', 'replace').strip()
    if not text.startswith('{'):
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def number(value, kind=float):
    if isinstance(value, bool):
        return None
    try:
        result = kind(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return result if result == result and abs(result) < 2**63 else None  # Not NaN, fits SQLite.


def text(value):
    return value.strip()[:TEXT_LIMIT] if isinstance(value, str) and value.strip() else None


def model_name(value):
    if not isinstance(value, str) or not value.strip():
        return None
    name = value.strip().replace('\\', '/').rsplit('/', 1)[-1]
    name = re.sub(r'\s*\[[0-9a-fA-F]{6,}\]$', '', name)  # A1111 writes "model.safetensors [hash]".
    for suffix in ('.safetensors', '.ckpt', '.gguf', '.pt', '.bin'):
        if name.lower().endswith(suffix):
            return name[:-len(suffix)]
    return name


def comfy_metadata(raw):
    """Settings from a ComfyUI API-format prompt graph."""
    graph = parse_object(raw)
    nodes = {str(key): node for key, node in (graph or {}).items()
             if isinstance(node, dict) and isinstance(node.get('inputs', {}), dict)}
    if not nodes:
        return {}

    def kind(node):
        return str(node.get('class_type', '')).lower()

    def ref(value):
        return nodes.get(str(value[0])) if isinstance(value, list) and value else None

    def prompt_of(node, depth=0):
        # Follow conditioning through FluxGuidance and similar nodes back to the text encoder.
        if node is None or depth > 10:
            return None
        inputs = node.get('inputs', {})
        if kind(node).startswith('cliptextencode'):
            return text(inputs.get('text')) or text(inputs.get('text_g')) or text(inputs.get('clip_l'))
        for key in ('conditioning', 'positive', 'conditioning_to', 'conditioning_1'):
            if key in inputs:
                return prompt_of(ref(inputs[key]), depth + 1)
        return None

    result = {}
    sampler = next((node for node in nodes.values() if kind(node) in SAMPLERS), None)
    if sampler:
        inputs = sampler['inputs']
        values = dict(steps=number(inputs.get('steps'), int), cfg=number(inputs.get('cfg')),
                      seed=number(inputs.get('seed', inputs.get('noise_seed')), int),
                      sampler=text(inputs.get('sampler_name')), scheduler=text(inputs.get('scheduler')),
                      prompt=prompt_of(ref(inputs.get('positive'))), negative=prompt_of(ref(inputs.get('negative'))))
        result.update({key: value for key, value in values.items() if value is not None})
    if 'prompt' not in result:
        for node in nodes.values():
            title = str((node.get('_meta') or {}).get('title', '')).lower() if isinstance(node.get('_meta'), dict) else ''
            if kind(node) == 'cliptextencode' and 'negative' not in title and (found := text(node['inputs'].get('text'))):
                result['prompt'] = found
                break

    # The LoRA chain in order: from the sampler's model input back to the loader, then any other LoRA node.
    chain, seen, node, depth = [], set(), ref((sampler or {}).get('inputs', {}).get('model')), 0
    while node is not None and depth < 50:
        if 'lora' in kind(node):
            chain.append(node)
        node, depth = ref(node['inputs'].get('model')), depth + 1
    chain = chain[::-1] + [node for node in nodes.values() if 'lora' in kind(node) and node not in chain]
    loras = []
    for node in chain:
        name = model_name(node['inputs'].get('lora_name'))
        if name and name not in seen:
            seen.add(name)
            strength = number(node['inputs'].get('strength_model', node['inputs'].get('strength')))
            loras.append({'name': name, 'strength': 1.0 if strength is None else strength})
    if loras:
        result['loras'] = loras
    for node in nodes.values():
        key = MODEL_LOADERS.get(kind(node))
        if key and (name := model_name(node['inputs'].get(key))):
            result['model'] = name
            break
    # Open in ComfyUI reads at most GRAPH_LIMIT characters, so a larger graph does not count.
    result['graph'] = not isinstance(raw, (str, bytes)) or len(raw) <= GRAPH_LIMIT
    return result


def parameters_metadata(block):
    """Settings from an A1111-style "parameters" text block."""
    result = {}
    prompt, _, rest = block.partition('\nNegative prompt:')
    for key, pattern in PARAMETER.items():
        if match := pattern.search(block):
            value = match.group(1).strip()
            result[key] = number(value, int) if key in {'steps', 'seed'} else number(value) if key == 'cfg' else value
    lines = prompt.split('\nSteps:')[0]
    result['prompt'] = text(lines)
    if rest:
        result['negative'] = text(rest.split('\nSteps:')[0])
    return {key: value for key, value in result.items() if value is not None}


def read_metadata(path, verify=True):
    """Return (metadata, readable). readable is False when the image could not be opened, e.g. half-written."""
    meta = {}
    try:
        # open() reads only the header. verify() reads every chunk to the end without decoding the pixels,
        # so a file that ComfyUI is still writing counts as unreadable. Pillow needs it right after open().
        # The scan skips it for older files: only a new file can still be in the middle of a write.
        if verify:
            with Image.open(path) as image:
                image.verify()
        with Image.open(path) as image:
            meta['width'], meta['height'] = image.size
            info = image.info or {}
            comfy = comfy_metadata(info.get('prompt') or info.get('Prompt'))
            invoke = parse_object(info.get('sd-metadata') or info.get('invokeai_metadata'))
            block = next((info[key] for key in ('parameters', 'Description', 'prompt', 'Prompt')
                          if isinstance(info.get(key), str) and info[key].strip() and parse_object(info[key]) is None), None)
            if block is None and invoke is None and not comfy:
                try:
                    description = image.getexif().get(270)
                    block = description if isinstance(description, str) else None
                except Exception:
                    block = None
    except Exception:
        return {}, False
    if block:
        meta.update(parameters_metadata(block))
    if invoke:
        image = invoke.get('image') if isinstance(invoke.get('image'), dict) else invoke
        prompt = image.get('prompt', invoke.get('positive_prompt'))
        if isinstance(prompt, list) and prompt and isinstance(prompt[0], dict):
            prompt = prompt[0].get('prompt')
        values = dict(prompt=text(prompt), negative=text(invoke.get('negative_prompt')),
                      steps=number(image.get('steps'), int), cfg=number(image.get('cfg_scale')),
                      seed=number(image.get('seed'), int), sampler=text(image.get('sampler')),
                      model=model_name((invoke.get('model') or {}).get('name') if isinstance(invoke.get('model'), dict)
                                       else invoke.get('model_weights')))
        meta.update({key: value for key, value in values.items() if value is not None})
    meta.update(comfy)  # The graph is the most exact source.
    if not meta.get('loras') and meta.get('prompt'):
        loras = {}
        for name, strength in LORA_PROMPT.findall(meta['prompt']):
            loras.setdefault(model_name(name), number(strength) if strength else 1.0)
        meta['loras'] = [{'name': name, 'strength': 1.0 if value is None else value} for name, value in loras.items() if name]
    return meta, True
