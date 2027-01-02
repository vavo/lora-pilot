- A guided training now stops as failed before it trains when a Hugging Face tokenizer is missing or incomplete.
  Before, Transformers 5 could load an almost empty tokenizer, and the run could report success with captions it did not learn.
  The check covers SDXL, SD 1.5, FLUX.1, SD 3.5 and HunyuanImage 2.1. The log names the tokenizer, the cache folder and what to do.
  SDXL again finds the tokenizer files that older images saved in the Hugging Face cache.
