"""Which other model files each base model needs before it can make an image."""
from .guided_training import BASE_MODELS, FLUX_MODELS, MODEL_FILES, SD3_ENCODERS

BASE_KEY = 'pretrained_model_name_or_path'
FLUX1 = [name for key, (name, _) in FLUX_MODELS.items() if key != BASE_KEY]
FLUX3 = ['qwen3vl-4b-int8', 'flux2-vae']
QWEN_IMAGE = ['qwen-image-2.1-qwen3vl-8b-int8', 'qwen-image-2.1-vae']
HUNYUAN_COMFY = ['hunyuanimage-2.1-comfy-qwen-encoder-fp8', 'hunyuanimage-2.1-byt5', 'hunyuanimage-2.1-comfy-vae']
MOSS = ['moss-image-qwen3.5-9b-int8', 'moss-image-vae-small']
# Base models that LoRA Pilot does not train. Training families come from MODEL_FILES.
OTHER_BASES = {
    'flux1-kontext-dev': FLUX1, 'flux1-fill-dev': FLUX1,
    'flux2-dev-fp8mixed': ['flux2-mistral-encoder-fp8', 'flux2-vae'],
    'flux3-klein-base-int8-convrot': FLUX3, 'flux3-klein-base-bf16': FLUX3, 'fibo2-dev-int8': FLUX3,
    'sd3.5-large-turbo': [name for name, _ in SD3_ENCODERS.values()],
    'z-image-turbo': ['z-image-qwen-encoder', 'z-image-ae'],
    'qwen-image-2.1-int8': QWEN_IMAGE, 'qwen-image-2.1-turbo-int8': QWEN_IMAGE,
    'hunyuanimage-2.1-comfy-bf16': HUNYUAN_COMFY, 'hunyuanimage-2.1-comfy-distilled-fp8': HUNYUAN_COMFY,
    'ming-image-0.1-design-int8': ['ming-image-ling-mini-2.0-int8', 'ming-image-vae'],
    'moss-image-base-int8': MOSS, 'moss-image-sft-int8': MOSS,
    'p-h3-image-int8': ['p-h3-image-text-encoder-int8', 'p-h3-image-vae'],
    'minimax-h3-image-int8': ['minimax-h3-qwen3vl-32b-nvfp4', 'minimax-h3-image-vae'],
    'iris3b-base': ['iris3b-qwen3vl-4b-bf16'],
}

NO_VAE_SD15 = ('realistic-vision', 'realistic-vision-v6-sd15')


def table() -> dict[str, list[str]]:
    """Map each known base model to the files it needs. An empty list means it needs nothing else."""
    result = {}
    for family, files in MODEL_FILES.items():
        needed = [name for key, (name, _) in files.items() if key != BASE_KEY]
        for base in [files[BASE_KEY][0], *BASE_MODELS.get(family, {})]:
            result[base] = needed
    for base in BASE_MODELS['sdxl']:
        result[base] = []  # SDXL checkpoints carry their VAE and text encoders.
    for base in NO_VAE_SD15:
        result[base] = [*result.get(base, []), 'vae-ft-mse']  # These checkpoints have no VAE. Guided training supplies this one.
    return {**result, **OTHER_BASES}


def needed_by() -> dict[str, list[str]]:
    """Map each required file to the base models that need it."""
    users: dict[str, list[str]] = {}
    for base, files in table().items():
        for name in files:
            users.setdefault(name, []).append(base)
    return users
