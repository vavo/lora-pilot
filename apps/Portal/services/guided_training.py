"""Guided Kohya image-model recipes for the persistent training queue."""
import hashlib
import json
import os
import shutil
import subprocess
import tomllib
from pathlib import Path
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field

try:
    from ..dpipe_api import toml
except ImportError:
    from dpipe_api import toml
from .training_runs import under
from .lora_comparison import checkpoint_order
from .model_files import file_paths, valid_file

IMAGE_EXTENSIONS = {'.png', '.jpg', '.jpeg', '.webp', '.bmp'}
FLUX_MODELS = {
    'pretrained_model_name_or_path': ('flux1-dev', 'diffusion_models/flux1-dev.safetensors'),
    'ae': ('flux1-ae', 'vae/ae.safetensors'),
    'clip_l': ('flux-clip-l', 'text_encoders/clip_l.safetensors'),
    't5xxl': ('flux-t5xxl-fp16', 'text_encoders/t5xxl_fp16.safetensors'),
}


SD3_ENCODERS = {
    'clip_l': FLUX_MODELS['clip_l'],
    'clip_g': ('sd3-clip-g', 'text_encoders/clip_g.safetensors'),
    't5xxl': FLUX_MODELS['t5xxl'],
}
MODEL_FILES = {
    'anima': {
        'pretrained_model_name_or_path': ('anima-base', 'diffusion_models/anima-base-v1.0.safetensors'),
        'qwen3': ('anima-qwen3', 'text_encoders/qwen_3_06b_base.safetensors'),
        'vae': ('anima-vae', 'vae/qwen_image_vae.safetensors'),
    },
    'lumina2': {
        'pretrained_model_name_or_path': ('lumina2-base', 'diffusion_models/lumina_2_model_bf16.safetensors'),
        'gemma2': ('lumina2-gemma2', 'text_encoders/gemma_2_2b_fp16.safetensors'),
        'ae': FLUX_MODELS['ae'],
    },
    'hunyuan_image21': {
        'pretrained_model_name_or_path': ('hunyuanimage-2.1-training', 'diffusion_models/hunyuanimage2.1.safetensors'),
        'text_encoder': ('hunyuanimage-2.1-qwen-encoder', 'text_encoders/qwen_2.5_vl_7b.safetensors'),
        'byt5': ('hunyuanimage-2.1-byt5', 'text_encoders/byt5_small_glyphxl_fp16.safetensors'),
        'vae': ('hunyuanimage-2.1-comfy-vae', 'vae/hunyuan_image_2.1_vae_fp16.safetensors'),
    },
    'flux1': FLUX_MODELS,
    'sd15': {'pretrained_model_name_or_path': ('sd15-base', 'checkpoints/v1-5-pruned-emaonly.safetensors')},
    'sd35_medium': {
        'pretrained_model_name_or_path': ('sd3.5-medium', 'checkpoints/sd3.5_medium.safetensors'),
        **SD3_ENCODERS,
    },
    'sd35_large': {
        'pretrained_model_name_or_path': ('sd3.5-large', 'checkpoints/sd3.5_large.safetensors'),
        **SD3_ENCODERS,
    },
}
TRAINING_SCRIPTS = {'anima': 'anima_train_network.py', 'lumina2': 'lumina_train_network.py',
                    'hunyuan_image21': 'hunyuan_image_train_network.py', 'flux1': 'flux_train_network.py', 'sd15': 'train_network.py',
                    'sd35_medium': 'sd3_train_network.py', 'sd35_large': 'sd3_train_network.py'}
FAMILY_NOTES = {
    'anima': 'Anima uses its base weights, Qwen3 encoder and Qwen-Image VAE. Comparisons prepare a ComfyUI copy of each selected checkpoint.',
    'lumina2': 'Lumina-Image 2.0 uses full-size weights, Gemma 2 and the FLUX autoencoder. Accept google/gemma-2-2b access on Hugging Face and add your token in Settings for its tokenizer.',
    'hunyuan_image21': 'HunyuanImage 2.1 uses full-size weights, Qwen2.5-VL, byT5 and its image VAE. Block swapping needs substantial system memory. Comparisons prepare a ComfyUI copy of each selected checkpoint.',
    'sdxl': 'SDXL uses the selected checkpoint and your configured VAE with the existing Kohya profiles.',
    'flux1': 'FLUX.1 dev uses full-size weights, AE, CLIP-L and FP16 T5. Block swapping needs substantial system memory.',
    'sd15': 'SD 1.5 uses the selected checkpoint at 512-pixel resolution. A separate VAE is required for checkpoints without one.',
    'sd35_medium': 'SD 3.5 Medium uses full-size weights with the included VAE, CLIP-L, CLIP-G and FP16 T5. Allow substantial GPU and system memory.',
    'sd35_large': 'SD 3.5 Large uses full-size weights with the included VAE, CLIP-L, CLIP-G and FP16 T5. Block swapping needs substantial system memory.',
}


# Standard single-file weights supported by the existing guided recipes.
BASE_MODELS = {
    'sdxl': {
        'sdxl-base': 'SDXL 1.0 Base', 'sdxl-base-0.9vae': 'SDXL 1.0 · original VAE',
        'realvisxl-v3': 'RealVisXL v3', 'realvisxl-v4': 'RealVisXL v4', 'realvisxl-v5': 'RealVisXL v5',
        'juggernaut-xl-v9': 'Juggernaut XL v9', 'pony-xl': 'Pony Diffusion XL v6',
        'cyberrealistic-xl-v10': 'CyberRealistic XL v10', 'analog-madness-xl': 'Analog Madness XL',
        'opendalle-xl': 'OpenDalle v1.1',
    },
    'sd15': {
        'sd15-base': 'SD 1.5 Base', 'realistic-vision': 'Realistic Vision v5.1',
        'realistic-vision-v6-sd15': 'Realistic Vision v6', 'epicrealism': 'epiCRealism',
        'rev-animated': 'Rev Animated v1.2.2', 'toonyou': 'ToonYou',
    },
    'flux1': {'flux1-dev': 'FLUX.1 dev'},
    'sd35_medium': {'sd3.5-medium': 'SD 3.5 Medium'},
    'sd35_large': {'sd3.5-large': 'SD 3.5 Large'},
}


def complete_checkpoint(path):
    try:
        if path.is_symlink():
            return False
        with path.open('rb') as stream:
            size = int.from_bytes(stream.read(8), 'little')
            if not 2 <= size <= 16 * 1024 * 1024:
                return False
            header = json.loads(stream.read(size))
        offsets = [value['data_offsets'][1] for key, value in header.items() if key != '__metadata__']
        return bool(offsets) and 8 + size + max(offsets) == path.stat().st_size
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError):
        return False


class HardwareOverrides(BaseModel):
    train_batch_size: int | None = Field(default=None, ge=1, le=8)
    gradient_accumulation_steps: int | None = Field(default=None, ge=1, le=16)
    network_dim: int | None = Field(default=None, ge=4, le=128)
    blocks_to_swap: int | None = Field(default=None, ge=0, le=35)


class TrainingRequest(BaseModel):
    dataset_name: str = Field(min_length=1, max_length=200)
    output_name: str = Field(pattern=r'^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$')
    family: Literal['sdxl', 'flux1', 'sd15', 'sd35_medium', 'sd35_large', 'anima', 'lumina2', 'hunyuan_image21'] = 'sdxl'
    profile: Literal['quick_test', 'regular', 'high_quality'] = 'regular'
    base_model: str = Field(default='', max_length=100, pattern=r'^[a-z0-9.-]*$')
    toml_path: str = ''
    source_run_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    hardware: HardwareOverrides = Field(default_factory=HardwareOverrides)


class GuidedTraining:
    def __init__(self, workspace, models, resolve_dataset, resolve_config, model_name, model_entries=lambda: []):
        self.workspace = Path(workspace).resolve()
        self.models = Path(models).resolve()
        self.resolve_dataset = resolve_dataset
        self.resolve_config = resolve_config
        self.model_name = model_name
        self.model_entries = model_entries

    def base_models(self, family):
        choices = []
        labels = BASE_MODELS.get(family, {})
        for entry in self.model_entries():
            if entry.name not in labels or entry.kind != 'hf_file':
                continue
            try:
                path, _ = file_paths(entry.kind, entry.source, entry.subdir, self.models)
                path = under(self.models, path)
                if path.suffix != '.safetensors':
                    continue
            except (ValueError, HTTPException):
                continue
            size = entry.expected_size_bytes if entry.size_is_exact else None
            choices.append(dict(id=entry.name, label=labels[entry.name], path=str(path),
                                installed=valid_file(path, size), size_bytes=size))
        return choices

    def with_base_model(self, spec, config):
        selected = spec.get('base_model')
        if not selected:
            return config
        choice = next((item for item in self.base_models(spec['family']) if item['id'] == selected), None)
        if not choice:
            raise HTTPException(400, 'Choose a compatible base model from the current catalog')
        config = dict(config, pretrained_model_name_or_path=choice['path'])
        if spec['family'] == 'sd15' and selected in {'realistic-vision', 'realistic-vision-v6-sd15'}:
            config['vae'] = str(self.models / 'vae/vae-ft-mse/diffusion_pytorch_model.safetensors')
        return config

    def recovery(self, run):
        if run['status'] not in {'stopped', 'failed', 'interrupted', 'cancelled'}:
            return None
        output = under(self.workspace / 'outputs', Path(run['output_dir']))
        states = []
        for path in output.glob('*-state'):
            if path.is_symlink() or not path.is_dir():
                continue
            files = list(path.rglob('*'))
            if any(p.is_symlink() for p in files):
                continue
            required = ['train_state.json', 'optimizer.bin', 'scheduler.bin', 'random_states_0.pkl']
            if not all((path / name).is_file() and (path / name).stat().st_size for name in required):
                continue
            if not any((path / name).is_file() and (path / name).stat().st_size for name in ['model.safetensors', 'pytorch_model.bin']):
                continue
            try:
                step = json.loads((path / 'train_state.json').read_text())['current_step']
                if type(step) is int and step > 0:
                    states.append((step, path))
            except (OSError, ValueError, KeyError, TypeError):
                continue
        if states:
            step, path = max(states, key=lambda item: item[0])
            return dict(mode='state', path=str(path), step=step, label='Resume training',
                        message=f'Resume from saved training state at step {step}. Work since that save is lost. A new run keeps the original files and logs intact.')
        checkpoints = [path for path in output.glob('*.safetensors') if complete_checkpoint(path)]
        if checkpoints:
            path = max(checkpoints, key=lambda p: (p.name in {run['spec']['output_name'] + '.safetensors', output.name + '.safetensors'}, checkpoint_order(p.name)))
            return dict(mode='weights', path=str(path), label='Continue from checkpoint',
                        message=f'Continue from {path.name} in a new run. The optimizer and learning-rate schedule restart, and the full selected training schedule runs again. Original files and logs are kept.')
        return None

    def template(self, spec):
        if spec['family'] in MODEL_FILES:
            family = spec['family']
            steps, rank = {'quick_test': (600, 16), 'regular': (1200, 32), 'high_quality': (2400, 64)}[spec['profile']]
            config = dict(
                **{key: str(self.models / relative) for key, (_, relative) in MODEL_FILES[family].items()},
                network_dim=rank, network_alpha=rank,
                network_train_unet_only=True, learning_rate=0.0001, optimizer_type='AdamW8bit',
                lr_scheduler='constant', train_batch_size=1, gradient_accumulation_steps=1, max_train_steps=steps,
                mixed_precision='bf16', save_precision='bf16', save_model_as='safetensors',
                save_every_n_steps=200, gradient_checkpointing=True, sdpa=True,
                cache_latents=True, cache_latents_to_disk=True,
                seed=31337, max_data_loader_n_workers=2,
            )
            if family == 'sd15':
                config.update(network_module='networks.lora', mixed_precision='fp16', save_precision='fp16')
            else:
                config.update(cache_text_encoder_outputs=True, cache_text_encoder_outputs_to_disk=True)
                if family == 'flux1':
                    config.update(network_module='networks.lora_flux', blocks_to_swap=18,
                                  guidance_scale=1.0, timestep_sampling='flux_shift', model_prediction_type='raw')
                elif family == 'anima':
                    config.update(network_module='networks.lora_anima', network_alpha=1, timestep_sampling='sigmoid',
                                  discrete_flow_shift=1.0, vae_chunk_size=64, vae_disable_cache=True)
                elif family == 'lumina2':
                    config.update(network_module='networks.lora_lumina', timestep_sampling='nextdit_shift',
                                  discrete_flow_shift=6.0, model_prediction_type='raw',
                                  system_prompt='You are an assistant designed to generate high-quality images based on user prompts.')
                elif family == 'hunyuan_image21':
                    config.update(network_module='networks.lora_hunyuan_image', network_alpha=1,
                                  attn_mode='torch', split_attn=True, model_prediction_type='raw',
                                  discrete_flow_shift=5.0, blocks_to_swap=18)
                else:
                    config.update(network_module='networks.lora_sd3', weighting_scheme='uniform',
                                  blocks_to_swap=16 if family == 'sd35_medium' else 32)
            return self.with_base_model(spec, config)
        path = self.resolve_config(spec.get('toml_path', ''))
        try:
            return self.with_base_model(spec, tomllib.loads(path.read_text()))
        except (OSError, ValueError):
            raise HTTPException(400, 'Training configuration is missing or invalid TOML')

    def requirements(self, spec, config=None):
        config = config if config is not None else self.template(spec)
        files = MODEL_FILES.get(spec['family'])
        keys = list(files) if files else ['pretrained_model_name_or_path', 'vae']
        if config.get('vae') and 'vae' not in keys:
            keys.append('vae')
        selected = next((item for item in self.base_models(spec['family'])
                         if item['id'] == spec.get('base_model')), None) if spec.get('base_model') else None
        items = []
        for key in keys:
            raw = config.get(key, '')
            path = under(self.models, Path(raw)) if raw else None
            exists = bool(path and path.is_file() and path.stat().st_size > 0)
            name = files[key][0] if files and key in files else self.model_name(path) if path else None
            if key == 'pretrained_model_name_or_path' and spec.get('base_model'):
                name = spec['base_model']
                if selected and str(path) == selected['path']:
                    exists = selected['installed']
            items.append(dict(kind=key, key=key, value=str(path) if path else '', exists=exists,
                              model_name=name, reason=None if exists else 'Required model file is missing'))
        return {'items': items, 'missing': [item for item in items if not item['exists']]}

    def dataset_files(self, dataset):
        files = []
        for base, directories, names in os.walk(dataset, followlinks=False):
            for name in directories + names:
                if (Path(base) / name).is_symlink():
                    raise HTTPException(400, 'Remove symlinks from the dataset before training')
            for name in names:
                path = Path(base) / name
                if path.suffix.lower() in IMAGE_EXTENSIONS | {'.txt', '.caption'}:
                    files.append(under(dataset, path))
        if not any(path.suffix.lower() in IMAGE_EXTENSIONS for path in files):
            raise HTTPException(400, 'The dataset has no supported images')
        return sorted(files)

    def fingerprint(self, dataset, files):
        rows = [(str(p.relative_to(dataset)), p.stat().st_size, p.stat().st_mtime_ns) for p in files]
        return hashlib.sha256(json.dumps(rows).encode()).hexdigest()

    def prepare(self, raw, run_id, directory):
        spec = TrainingRequest(**raw).model_dump()
        dataset = self.resolve_dataset(spec['dataset_name']).resolve()
        spec['dataset_name'] = dataset.name
        files = self.dataset_files(dataset)
        fingerprint = self.fingerprint(dataset, files)
        if raw.get('_expected_fingerprint') and fingerprint != raw['_expected_fingerprint']:
            raise HTTPException(409, 'The dataset changed while preparing recovery. Repeat the original run instead.')
        config = raw.get('_template') or self.template(spec)
        config = dict(config)
        if spec['family'] == 'hunyuan_image21' and (spec['hardware']['blocks_to_swap'] or 0) > 18:
            raise HTTPException(400, 'HunyuanImage 2.1 supports up to 18 swapped blocks in the guided recipe')
        config.update({key: value for key, value in spec['hardware'].items() if value is not None
                       and (key != 'blocks_to_swap' or spec['family'] in {'flux1', 'hunyuan_image21'})})
        if spec['hardware']['network_dim'] is not None:
            config['network_alpha'] = min(config.get('network_alpha', config['network_dim']), config['network_dim'])
        if raw.get('_recovery'):
            for key in ('resume', 'network_weights', 'initial_step', 'initial_epoch', 'skip_until_initial_step'):
                config.pop(key, None)
        requirements = self.requirements(spec, config)
        if requirements['missing']:
            raise HTTPException(400, 'Download the missing training models before adding this run')
        output = under(self.workspace / 'outputs', self.workspace / 'outputs' / f'{spec["output_name"]}-{run_id}')
        output.mkdir(parents=True, exist_ok=False)
        config_text = toml.dumps(config)
        (directory / 'template.toml').write_text(config_text)
        return dict(spec=spec, template=config, output_dir=str(output), dataset=str(dataset),
                    dataset_fingerprint=fingerprint, models=requirements['items'],
                    recovery=raw.get('_recovery'))

    def launch(self, run, stream):
        spec = TrainingRequest(**run['spec']).model_dump()
        directory = under(self.workspace, self.workspace / 'config/training' / run['id'])
        output = under(self.workspace / 'outputs', Path(run['output_dir']))
        dataset = self.resolve_dataset(spec['dataset_name']).resolve()
        files = self.dataset_files(dataset)
        if self.fingerprint(dataset, files) != run['dataset_fingerprint']:
            raise HTTPException(409, 'Dataset changed while queued. Use these settings to create a new run.')
        if self.requirements(spec, run['template'])['missing']:
            raise HTTPException(400, 'A required model was removed while this run was queued')
        size = sum(path.stat().st_size for path in files)
        if shutil.disk_usage(directory).free < size + 1024 ** 3:
            raise HTTPException(400, 'Not enough workspace space for the dataset copy and training output')
        images = under(directory, directory / 'images')
        images.mkdir(exist_ok=True)
        for source in files:
            relative = source.relative_to(dataset)
            target = under(images, images / relative)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
            if target.suffix.lower() == '.caption' and not target.with_suffix('.txt').exists():
                shutil.copy2(target, target.with_suffix('.txt'))
        config = dict(run['template'])
        if not config.get('save_every_n_steps'):
            config['save_every_n_steps'] = 200
        config.update(save_state=True, save_last_n_epochs_state=1,
                      save_last_n_steps_state=int(config['save_every_n_steps']))
        recovery = run.get('recovery')
        if recovery:
            original = Path(recovery['path'])
            source = under(self.workspace / 'outputs', original)
            if original.is_symlink():
                raise HTTPException(400, 'Training recovery path must not be a symlink')
            if not source.exists():
                raise HTTPException(409, 'The saved training state or checkpoint was removed. Repeat the original run to start again.')
            if recovery['mode'] == 'state':
                if any(p.is_symlink() for p in source.rglob('*')):
                    raise HTTPException(400, 'Training state must not contain symlinks')
                config.update(resume=str(source), skip_until_initial_step=True)
            else:
                if not complete_checkpoint(source):
                    raise HTTPException(409, 'The saved checkpoint is incomplete or changed. Choose another run.')
                config['network_weights'] = str(source)
        kohya = Path(os.environ.get('KOHYA_ROOT', '/opt/pilot/repos/kohya_ss'))
        python = os.environ.get('TRAINPILOT_PYTHON_BIN', '/opt/venvs/kohya/bin/python')
        env = os.environ.copy()
        env['PYTHONUNBUFFERED'] = '1'
        env['HF_HUB_ENABLE_HF_TRANSFER'] = '0'
        if spec['family'] in TRAINING_SCRIPTS:
            subsets = sorted({str((images / p.relative_to(dataset)).parent) for p in files if p.suffix.lower() in IMAGE_EXTENSIONS})
            dataset_config = directory / 'dataset.toml'
            dataset_config.write_text(toml.dumps({'datasets': [dict(resolution=512 if spec['family'] == 'sd15' else 1024, batch_size=config.get('train_batch_size', 1), enable_bucket=True,
                subsets=[dict(image_dir=path, num_repeats=1, caption_extension='.txt') for path in subsets])]}))
            config.update(dataset_config=str(dataset_config), output_dir=str(output), output_name=spec['output_name'],
                          logging_dir=str(self.workspace / 'logs/TrainPilot' / output.name), log_with='tensorboard')
            path = directory / 'effective.toml'
            path.write_text(toml.dumps(config))
            script = kohya / 'sd-scripts' / TRAINING_SCRIPTS[spec['family']]
            if not script.is_file():
                raise HTTPException(400, 'The selected Kohya training script is unavailable in this image')
            # The check runs in the started process, so a slow Hub never holds the queue, and Stop ends it.
            check = Path(__file__).resolve().parents[2] / 'TrainPilot/tokenizer_check.py'
            command = [python, '-u', str(check), spec['family'], str(path), '--',
                       python, '-u', str(script), '--config_file', str(path)]
            cwd = kohya
        else:
            # The existing SDXL wrapper applies its reviewed profile to this private copy.
            config.update(train_data_dir=str(directory / 'training-images'))
            path = directory / 'effective.toml'
            path.write_text(toml.dumps(config))
            bundled = Path(__file__).resolve().parents[2] / 'TrainPilot/trainpilot.sh'
            script = Path('/opt/pilot/apps/TrainPilot/trainpilot.sh')
            if not script.exists():
                script = bundled
            env.update(NO_CONFIRM='1', DATASET_NAME=str(images), OUTPUT_NAME=output.name,
                       PROFILE=spec['profile'], TOML=str(path), WORKSPACE_ROOT=str(self.workspace),
                       DATASET_ROOT=str(self.workspace / 'datasets'), OUTS_BASE=str(self.workspace / 'outputs'),
                       IMAGES_DIR=str(directory / 'training-images'), PYTHON_BIN=python)
            for key, value in spec['hardware'].items():
                if value is not None and key != 'blocks_to_swap':
                    env['TRAINPILOT_OVERRIDE_' + key.upper()] = str(value)
            command, cwd = [str(script)], script.parent
        return subprocess.Popen(command, cwd=cwd, stdout=stream, stderr=subprocess.STDOUT,
                                env=env, start_new_session=True)
