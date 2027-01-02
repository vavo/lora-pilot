"""A fake Transformers for the browser tests: each tokenizer loads complete, with no files and no network.

The harness puts it on the trainer's path as `transformers`, for apps/TrainPilot/tokenizer_check.py.
"""


class Tokenizer:
    @classmethod
    def from_pretrained(cls, name, **kwargs):
        return cls()

    def __len__(self):
        return 49408


CLIPTokenizer = T5TokenizerFast = Qwen2TokenizerFast = Tokenizer
