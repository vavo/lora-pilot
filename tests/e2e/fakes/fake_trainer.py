"""A fake Kohya training script for the browser tests. No GPU and no torch.

The Portal starts it like the real one: python -u <script> --config_file effective.toml.
It reads the config, prints progress lines in the tqdm format the Portal parses, and writes a small but valid
safetensors LoRA to output_dir at each save step and at the end.
"""
import argparse
import json
import struct
import sys
import time
import tomllib
from pathlib import Path

TENSOR = 'lora_unet_down_blocks_0_attentions_0_proj_in.lora_down.weight'


def write_lora(path, name):
    header = {
        '__metadata__': {'ss_base_model_version': 'sd_v1', 'ss_network_module': 'networks.lora',
                         'ss_output_name': name, 'ss_network_dim': '16'},
        TENSOR: {'dtype': 'F16', 'shape': [1, 1], 'data_offsets': [0, 2]},
    }
    raw = json.dumps(header).encode()
    path.write_bytes(struct.pack('<Q', len(raw)) + raw + b'\0\0')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config_file', required=True)
    config = tomllib.loads(Path(parser.parse_args().config_file).read_text())
    images = sum(len(subset_files(subset['image_dir']))
                 for dataset in tomllib.loads(Path(config['dataset_config']).read_text())['datasets']
                 for subset in dataset['subsets'])
    if not images:
        sys.exit('The fake trainer found no captioned images.')
    output, name = Path(config['output_dir']), config['output_name']
    total, every = int(config['max_train_steps']), int(config['save_every_n_steps'])
    print(f'found {images} captioned images; training {total} steps', flush=True)
    started = time.monotonic()
    for step in range(1, total + 1):
        if step % 20 == 0 or step == total:
            elapsed, remaining = int(time.monotonic() - started), int((total - step) * 0.01)
            print(f'steps: {100 * step // total:3d}%|####| {step}/{total} [{elapsed // 60:02d}:{elapsed % 60:02d}'
                  f'<{remaining // 60:02d}:{remaining % 60:02d}, 50.00it/s, avr_loss=0.1]', flush=True)
        time.sleep(0.005)
        if step % every == 0:  # Like Kohya: also at the last step, beside the final file.
            write_lora(output / f'{name}-step{step:08d}.safetensors', name)
    write_lora(output / f'{name}.safetensors', name)
    print('model saved.', flush=True)


def subset_files(image_dir):
    """Image files that have a caption file next to them."""
    return [p for p in Path(image_dir).iterdir() if p.suffix == '.png' and p.with_suffix('.txt').read_text().strip()]


if __name__ == '__main__':
    main()
