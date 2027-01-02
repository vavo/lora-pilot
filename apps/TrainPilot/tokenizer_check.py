"""Stop a Kohya training before it starts when a Hugging Face tokenizer is missing or incomplete.

Usage: python tokenizer_check.py FAMILY CONFIG.toml [-- TRAINING COMMAND...]

Transformers 5 can return a tokenizer with almost no tokens, without an error, when it can't get the files
(for example with HF_HUB_OFFLINE=1 and an empty cache). The training then learns from unknown tokens and
reports success. This check loads the tokenizers the way the pinned sd-scripts does, in the Kohya Python
with the training's environment. After a pass it replaces itself with the training command.
"""
import os
import sys
import tomllib

# The tokenizers that sd-scripts loads from the Hub for each family (library/strategy_*.py).
# Anima reads the tokenizer files that sd-scripts bundles. Lumina 2 (Gemma) and the byT5 tokenizer of
# HunyuanImage 2.1 load with AutoTokenizer, which raises an error when the files are missing.
# The last value is the size of the complete tokenizer. Without files, Transformers 5.17 gives 1 to 104 tokens.
# Qwen2.5-VL without tokenizer.json gives 151,644 tokens and no special tokens, so each size must be exact.
CLIP_L = ('CLIPTokenizer', 'openai/clip-vit-large-patch14', 49408)
CLIP_G = ('CLIPTokenizer', 'laion/CLIP-ViT-bigG-14-laion2B-39B-b160k', 49408)
T5_XXL = ('T5TokenizerFast', 'google/t5-v1_1-xxl', 32100)
QWEN_VL = ('Qwen2TokenizerFast', 'Qwen/Qwen2.5-VL-7B-Instruct', 151665)
TOKENIZERS = {
    'sd15': [CLIP_L], 'sdxl': [CLIP_L, CLIP_G], 'flux1': [CLIP_L, T5_XXL],
    'sd35_medium': [CLIP_L, CLIP_G, T5_XXL], 'sd35_large': [CLIP_L, CLIP_G, T5_XXL],
    'hunyuan_image21': [QWEN_VL],
}


def hub_settings():
    from huggingface_hub import constants
    return constants.HF_HUB_CACHE, constants.HF_HUB_OFFLINE


def settings(config):
    # sd-scripts merges the TOML sections into one level (library/args.py, read_config_from_file).
    merged = {}
    for key, value in config.items():
        merged.update(value if isinstance(value, dict) else {key: value})
    return merged


def check(family, config):
    import transformers

    cache_dir = settings(config).get('tokenizer_cache_dir')
    for name, repo, complete in TOKENIZERS.get(family, []):
        # sd-scripts reads a tokenizer that it saved to tokenizer_cache_dir before it asks the Hub.
        local = os.path.join(cache_dir, repo.replace('/', '_')) if cache_dir else None
        source = local if local and os.path.exists(local) else repo
        print(f'Checking the {repo} tokenizer.', flush=True)
        try:
            size = len(getattr(transformers, name).from_pretrained(source))
            problem = None if size >= complete else f'It has {size} tokens. The complete tokenizer has {complete}.'
        except Exception as error:
            problem = f'It did not load: {type(error).__name__}: {error}'
        if problem:
            cache, offline = hub_settings()
            if source == local:
                where, help_text = local, 'sd-scripts saved it there and reads it first. Delete this folder, then start the run again.'
            elif offline:
                where, help_text = cache, ('HF_HUB_OFFLINE or TRANSFORMERS_OFFLINE is on, so the files can not download. '
                                           'Turn it off, or copy the tokenizer into this cache.')
            else:
                where, help_text = cache, ('Make sure that the pod can reach huggingface.co, then start the run again. '
                                           'If Hugging Face limits your requests, add your token in Settings.')
            return (f'ERR: The training stopped before it started. The {repo} tokenizer files are missing or incomplete in {where}. '
                    f'{problem} {help_text}')
    return None


def main(argv):
    if len(argv) < 2 or (len(argv) > 2 and (argv[2] != '--' or len(argv) == 3)):
        sys.exit('Usage: tokenizer_check.py FAMILY CONFIG.toml [-- COMMAND...]')
    with open(argv[1], 'rb') as stream:
        config = tomllib.load(stream)
    error = check(argv[0], config)
    if error:
        print(error, file=sys.stderr, flush=True)
        sys.exit(2)
    if len(argv) > 2:
        os.execvp(argv[3], argv[3:])


if __name__ == '__main__':
    main(sys.argv[1:])
