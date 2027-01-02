import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from apps.Portal.services.guided_training import FLUX_MODELS, GuidedTraining

# Stand-ins for the Kohya Python's packages. They copy the two facts of Transformers 5.17 and Hub 1.32 that
# the check depends on: the cache is HF_HUB_CACHE or $HF_HOME/hub (never TRANSFORMERS_CACHE), and a
# tokenizer without its files loads with almost no tokens and no error.
HUB = '''import os
HF_HUB_CACHE = os.environ.get("HF_HUB_CACHE") or os.path.join(os.environ["HF_HOME"], "hub")
HF_HUB_OFFLINE = any(os.environ.get(name, "").upper() in {"1", "ON", "YES", "TRUE"} for name in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"))
'''
TRANSFORMERS = '''import os
from pathlib import Path
from huggingface_hub import constants

class Tokenizer:
    def __init__(self, size):
        self.size = size
    def __len__(self):
        return self.size
    @classmethod
    def from_pretrained(cls, name, **kwargs):
        if os.environ.get("FAKE_HUB_ERROR"):
            raise OSError(os.environ["FAKE_HUB_ERROR"])
        path = Path(name) if os.path.isdir(name) else Path(constants.HF_HUB_CACHE) / ("models--" + name.replace("/", "--"))
        with open(os.environ["FAKE_LOADS"], "a") as stream:
            stream.write(name + "\\n")
        size = path / "size"
        return cls(int(size.read_text()) if size.is_file() else 2)

CLIPTokenizer = T5TokenizerFast = Qwen2TokenizerFast = Tokenizer
'''
TRAINER = '''import sys
from pathlib import Path
Path(sys.argv[0]).with_name("trained").write_text(" ".join(sys.argv[1:]))
'''
FULL = {'openai/clip-vit-large-patch14': 49408, 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k': 49408,
        'google/t5-v1_1-xxl': 32100}


class TokenizerCheckTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        site = self.root / 'site'
        (site / 'huggingface_hub').mkdir(parents=True)
        (site / 'huggingface_hub/__init__.py').write_text('')
        (site / 'huggingface_hub/constants.py').write_text(HUB)
        (site / 'transformers.py').write_text(TRANSFORMERS)
        self.kohya = self.root / 'kohya'
        (self.kohya / 'sd-scripts').mkdir(parents=True)
        (self.kohya / 'sd-scripts/flux_train_network.py').write_text(TRAINER)
        self.hf_home = self.root / 'hf'
        self.loads = self.root / 'loads.txt'
        # Only the variables the check and the launchers read: nothing from this machine's Hugging Face setup.
        self.env = {'PATH': os.environ['PATH'], 'HOME': str(self.root / 'home'), 'PYTHONPATH': str(site),
                    'HF_HOME': str(self.hf_home), 'KOHYA_ROOT': str(self.kohya), 'TRAINPILOT_PYTHON_BIN': sys.executable,
                    'ACCELERATE_CONFIG_FILE': str(self.root / 'accelerate.yaml'), 'FAKE_LOADS': str(self.loads)}
        self.models = self.root / 'models'
        for _, relative in FLUX_MODELS.values():
            path = self.models / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture')
        self.dataset = self.root / 'datasets/1_sample'
        self.dataset.mkdir(parents=True)
        (self.dataset / 'a.png').write_bytes(b'image')
        (self.dataset / 'a.txt').write_text('a portrait')
        config = self.root / 'base.toml'
        weights = self.models / FLUX_MODELS['clip_l'][1]
        config.write_text(f'pretrained_model_name_or_path = "{weights}"\nvae = "{weights}"\n')
        self.runs = 0
        self.recipe = GuidedTraining(self.root, self.models, Mock(return_value=self.dataset), lambda _: config, lambda _: 'base')

    def cache(self, root, repos):
        for repo in repos:
            folder = root / ('models--' + repo.replace('/', '--'))
            folder.mkdir(parents=True)
            (folder / 'size').write_text(str(FULL[repo]))

    def run_training(self, family, **env):
        self.runs += 1
        run_id = f'{self.runs:032x}'
        directory = self.root / 'config/training' / run_id
        directory.mkdir(parents=True)
        run = self.recipe.prepare(dict(dataset_name='1_sample', output_name='portrait', family=family, profile='quick_test'),
                                  run_id, directory)
        run['id'] = run_id
        log = directory / 'run.log'
        with patch.dict('os.environ', {**self.env, **env}, clear=True), log.open('wb') as stream:
            code = self.recipe.launch(run, stream).wait(60)
        return code, log.read_text(), (self.kohya / 'sd-scripts/trained').exists()

    def test_flux_run_stops_before_training_when_the_cache_is_empty(self):
        code, log, trained = self.run_training('flux1', HF_HUB_OFFLINE='1')
        self.assertEqual(code, 2, log)
        self.assertFalse(trained)
        self.assertIn('The openai/clip-vit-large-patch14 tokenizer files are missing or incomplete in '
                      + str(self.hf_home / 'hub'), log)
        self.assertIn('It has 2 tokens.', log)
        self.assertIn('HF_HUB_OFFLINE or TRANSFORMERS_OFFLINE is on', log)

    def test_offline_advice_also_follows_transformers_offline(self):
        code, log, trained = self.run_training('flux1', TRANSFORMERS_OFFLINE='1')
        self.assertEqual(code, 2, log)
        self.assertIn('HF_HUB_OFFLINE or TRANSFORMERS_OFFLINE is on', log)
        self.assertNotIn('huggingface.co', log)

    def test_python_without_a_folder_is_found_on_path_like_popen(self):
        self.cache(self.hf_home / 'hub', ['openai/clip-vit-large-patch14', 'google/t5-v1_1-xxl'])
        python = Path(sys.executable)
        code, log, trained = self.run_training('flux1', TRAINPILOT_PYTHON_BIN=python.name,
                                               PATH=f'{python.parent}:{os.environ["PATH"]}')
        self.assertEqual(code, 0, log)
        self.assertTrue(trained)

    def test_qwen_tokenizer_without_its_special_tokens_stops_hunyuan(self):
        # Without tokenizer.json, Transformers 5.17 builds Qwen2.5-VL from vocab.json: 151,644 tokens, no special tokens.
        folder = self.hf_home / 'hub/models--Qwen--Qwen2.5-VL-7B-Instruct'
        folder.mkdir(parents=True)
        (folder / 'size').write_text('151644')
        config = self.root / 'effective.toml'
        config.write_text('')
        check = Path(__file__).resolve().parents[1] / 'apps/TrainPilot/tokenizer_check.py'
        result = subprocess.run([sys.executable, str(check), 'hunyuan_image21', str(config)],
                                env={**self.env, 'HF_HUB_OFFLINE': '1'}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('It has 151644 tokens. The complete tokenizer has 151665.', result.stderr)

    def test_flux_run_trains_with_complete_tokenizers(self):
        self.cache(self.hf_home / 'hub', ['openai/clip-vit-large-patch14', 'google/t5-v1_1-xxl'])
        code, log, trained = self.run_training('flux1', HF_HUB_OFFLINE='1')
        self.assertEqual(code, 0, log)
        self.assertTrue(trained)
        self.assertIn('--config_file', (self.kohya / 'sd-scripts/trained').read_text())
        self.assertEqual(self.loads.read_text().split(), ['openai/clip-vit-large-patch14', 'google/t5-v1_1-xxl'])

    def test_flux_run_stops_when_a_tokenizer_does_not_load(self):
        self.cache(self.hf_home / 'hub', ['openai/clip-vit-large-patch14', 'google/t5-v1_1-xxl'])
        code, log, trained = self.run_training('flux1', FAKE_HUB_ERROR='429 Too Many Requests')
        self.assertEqual(code, 2, log)
        self.assertFalse(trained)
        self.assertIn('It did not load: OSError: 429 Too Many Requests', log)
        self.assertIn('Make sure that the pod can reach huggingface.co', log)

    def test_tokenizer_cache_dir_is_read_first_like_sd_scripts(self):
        cache = self.root / 'tokenizers'
        for repo in ('openai/clip-vit-large-patch14', 'google/t5-v1_1-xxl'):
            (cache / repo.replace('/', '_')).mkdir(parents=True)
            (cache / repo.replace('/', '_') / 'size').write_text(str(FULL[repo]))
        config = self.root / 'effective.toml'
        config.write_text(f'tokenizer_cache_dir = "{cache}"\n')
        env = {**self.env, 'HF_HUB_OFFLINE': '1'}
        check = Path(__file__).resolve().parents[1] / 'apps/TrainPilot/tokenizer_check.py'
        result = subprocess.run([sys.executable, str(check), 'flux1', str(config)], env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.loads.read_text().split(), [str(cache / 'openai_clip-vit-large-patch14'), str(cache / 'google_t5-v1_1-xxl')])

    def test_bad_tokenizer_in_a_relative_tokenizer_cache_dir_in_a_section_stops_the_run(self):
        # sd-scripts merges TOML sections and runs in KOHYA_ROOT, and it reads a saved tokenizer before the Hub.
        self.cache(self.hf_home / 'hub', ['openai/clip-vit-large-patch14', 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k'])
        saved = self.kohya / 'tokenizers/openai_clip-vit-large-patch14'
        saved.mkdir(parents=True)
        (saved / 'size').write_text('2')
        result = self.run_sdxl_check('[model]\ntokenizer_cache_dir = "tokenizers"\n', HF_HUB_OFFLINE='1')
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn(f'missing or incomplete in tokenizers/openai_clip-vit-large-patch14. It has 2 tokens.', result.stderr)
        self.assertIn('Delete this folder, then start the run again.', result.stderr)

    def run_sdxl_check(self, toml='', **env):
        # trainpilot.sh needs /workspace for its logs, so run its environment setup and its check line alone.
        apps = Path(__file__).resolve().parents[1] / 'apps/TrainPilot'
        line = next(line for line in (apps / 'trainpilot.sh').read_text().splitlines() if 'tokenizer_check.py' in line)
        config = self.root / 'effective.toml'
        config.write_text(toml)
        return subprocess.run(['bash', '-c', 'set -euo pipefail\nsource "$SCRIPT_DIR/helpers.sh"\nprepare_env\n' + line + '\necho checked'],
                              # In the image, helpers.sh sets HF_HOME and TRANSFORMERS_CACHE to the same folder.
                              env={**self.env, 'TRANSFORMERS_CACHE': str(self.hf_home), 'SCRIPT_DIR': str(apps), 'COPIED_TOML': str(config), 'PYTHON_BIN': sys.executable,
                                   'DATASET_ROOT': str(self.root / 'datasets'), 'OUTS_BASE': str(self.root / 'outputs'), **env},
                              capture_output=True, text=True)

    def test_sdxl_check_finds_tokenizers_that_older_images_saved(self):
        # Older images set TRANSFORMERS_CACHE to $HF_HOME, so their files are in $HF_HOME, not in $HF_HOME/hub.
        self.cache(self.hf_home, ['openai/clip-vit-large-patch14', 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k'])
        result = self.run_sdxl_check(HF_HUB_OFFLINE='1')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('checked', result.stdout)
        self.assertEqual(self.loads.read_text().split(), ['openai/clip-vit-large-patch14', 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k'])
        # The Hub cache gets a real copy of each old folder. The old files stay where they were.
        for repo in ('models--openai--clip-vit-large-patch14', 'models--laion--CLIP-ViT-bigG-14-laion2B-39B-b160k'):
            self.assertFalse((self.hf_home / 'hub' / repo).is_symlink())
            self.assertEqual((self.hf_home / 'hub' / repo / 'size').read_text(), (self.hf_home / repo / 'size').read_text())
        self.assertEqual(sorted(path.name for path in (self.hf_home / 'hub').iterdir()),
                         ['models--laion--CLIP-ViT-bigG-14-laion2B-39B-b160k', 'models--openai--clip-vit-large-patch14'])

    def test_sdxl_check_uses_the_hub_cache_first_and_the_old_folder_for_what_it_lacks(self):
        self.cache(self.hf_home / 'hub', ['openai/clip-vit-large-patch14'])
        (self.hf_home / 'hub/models--openai--clip-vit-large-patch14/newer').write_text('')
        self.cache(self.hf_home, ['openai/clip-vit-large-patch14', 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k'])
        result = self.run_sdxl_check(HF_HUB_OFFLINE='1')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.hf_home / 'hub/models--openai--clip-vit-large-patch14/newer').is_file())
        self.assertTrue((self.hf_home / 'hub/models--laion--CLIP-ViT-bigG-14-laion2B-39B-b160k/size').is_file())
        self.assertTrue((self.hf_home / 'models--laion--CLIP-ViT-bigG-14-laion2B-39B-b160k/size').is_file())

    def test_sdxl_check_passes_with_tokenizers_in_the_hub_cache(self):
        self.cache(self.hf_home / 'hub', ['openai/clip-vit-large-patch14', 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k'])
        result = self.run_sdxl_check(HF_HUB_OFFLINE='1')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('checked', result.stdout)
        self.assertFalse(any(path.is_symlink() for path in (self.hf_home / 'hub').iterdir()))

    def test_sdxl_check_stops_the_script_when_the_cache_is_empty(self):
        result = self.run_sdxl_check(HF_HUB_OFFLINE='1')
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertNotIn('checked', result.stdout)
        self.assertIn('The openai/clip-vit-large-patch14 tokenizer files are missing or incomplete in '
                      + str(self.hf_home / 'hub') + '.', result.stderr)

if __name__ == '__main__':
    unittest.main()
