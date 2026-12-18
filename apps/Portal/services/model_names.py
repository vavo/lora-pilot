"""Display names for the catalog ids in config/models.manifest.default.

The manifest format stays as it is (shell scripts read it). A user-added entry has no name here and shows its id.
"""

NAMES = {
    # SDXL
    'sdxl-base': 'SDXL Base 1.0', 'sdxl-base-0.9vae': 'SDXL 1.0 · original VAE',
    'sdxl-refiner': 'SDXL Refiner 1.0', 'sdxl-refiner-0.9vae': 'SDXL Refiner 1.0 · original VAE',
    'juggernaut-xl': 'Juggernaut XL', 'ragnarok-xl': 'Ragnarok XL', 'epicrealism-xl': 'epiCRealism XL',
    'realvisxl-v3': 'RealVisXL v3', 'realvisxl-v4': 'RealVisXL v4', 'realvisxl-v5': 'RealVisXL v5',
    'pony-xl': 'Pony Diffusion XL v6', 'dreamshaper-xl-v2-turbo': 'DreamShaper XL v2 Turbo',
    'juggernaut-xl-lightning': 'Juggernaut XL Lightning', 'juggernaut-xl-v9': 'Juggernaut XL v9',
    'cyberrealistic-xl-v10': 'CyberRealistic XL v10', 'analog-madness-xl': 'Analog Madness XL',
    'opendalle-xl': 'OpenDalle v1.1', 'sdxl-vae': 'SDXL VAE',
    # SD 1.5
    'sd15-base': 'SD 1.5 Base', 'realistic-vision': 'Realistic Vision v5.1',
    'realistic-vision-v6-sd15': 'Realistic Vision v6', 'epicrealism': 'epiCRealism',
    'rev-animated': 'Rev Animated v1.2.2', 'toonyou': 'ToonYou',
    'vae-ft-mse': 'SD 1.5 VAE (ft-MSE)', 'vae-ft-ema': 'SD 1.5 VAE (ft-EMA)',
    # SD 3 and 3.5
    'sd3-medium-fp8-allinone': 'SD 3 Medium (fp8, all in one)',
    'sd3.5-medium-fp8-allinone': 'SD 3.5 Medium (fp8, all in one)', 'sd3.5-medium': 'SD 3.5 Medium',
    'sd3-clip-g': 'SD 3 text encoder (CLIP-G)', 'sd3.5-large': 'SD 3.5 Large',
    'sd3.5-large-turbo': 'SD 3.5 Large Turbo',
    # FLUX
    'flux1-dev': 'FLUX.1 dev', 'flux1-ae': 'FLUX.1 VAE', 'flux1-kontext-dev': 'FLUX.1 Kontext dev',
    'flux1-fill-dev': 'FLUX.1 Fill dev', 'flux2-dev-fp8mixed': 'FLUX.2 dev (fp8)',
    'flux2-mistral-encoder-fp8': 'FLUX.2 text encoder (Mistral)', 'flux2-vae': 'FLUX.2 VAE',
    'flux2-turbo-lora': 'FLUX.2 Turbo LoRA', 'flux-clip-l': 'FLUX text encoder (CLIP-L)',
    'flux-t5xxl-fp16': 'FLUX text encoder (T5-XXL)', 'flux3-klein-base-int8-convrot': 'FLUX.3 Klein Base (int8)',
    'flux3-klein-base-bf16': 'FLUX.3 Klein Base (bf16)',
    # Ideogram, Lens, PixelDiT, PID
    'ideogram4-nvfp4': 'Ideogram 4 (nvfp4)', 'ideogram4-unconditional-nvfp4': 'Ideogram 4 unconditional (nvfp4)',
    'ideogram4-qwen3vl-8b-nvfp4': 'Ideogram 4 text encoder (Qwen3-VL 8B)',
    'lens-turbo-mxfp8': 'Lens Turbo (mxfp8)', 'lens-gpt-oss-20b-nvfp4': 'Lens text encoder (GPT-OSS 20B)',
    'pixeldit-1300m-1024px-mxfp8': 'PixelDiT 1.3B 1024px (mxfp8)', 'pixeldit-gemma-2-2b-fp8': 'PixelDiT text encoder (Gemma 2 2B)',
    'pid-flux2-1024-to-4096-mxfp8': 'PID FLUX.2 upscaler 1024 to 4096', 'pid-flux2-512-to-2048-mxfp8': 'PID FLUX.2 upscaler 512 to 2048',
    # Wan
    'wan2.1-t2v-1.3b': 'Wan 2.1 text to video 1.3B', 'wan2.1-t2v-14b': 'Wan 2.1 text to video 14B',
    'wan2.1-i2v-720p-14b': 'Wan 2.1 image to video 720p 14B', 'wan2.1-vae': 'Wan 2.1 VAE',
    'wan2.2-animate-14b': 'Wan 2.2 Animate 14B', 'wan2.2-ti2v-5b': 'Wan 2.2 text and image to video 5B',
    # HunyuanImage and HunyuanVideo
    'hunyuanimage-2.1-comfy-bf16': 'HunyuanImage 2.1 (bf16)', 'hunyuanimage-2.1-comfy-distilled-fp8': 'HunyuanImage 2.1 distilled (fp8)',
    'hunyuanimage-2.1-comfy-qwen-encoder-fp8': 'HunyuanImage 2.1 text encoder (Qwen, fp8)',
    'hunyuanimage-2.1-comfy-vae': 'HunyuanImage 2.1 VAE', 'hunyuanimage-3.0': 'HunyuanImage 3.0',
    'hunyuanimage-2.1-training': 'HunyuanImage 2.1 (training)',
    'hunyuanimage-2.1-qwen-encoder': 'HunyuanImage 2.1 text encoder (Qwen)',
    'hunyuanimage-2.1-byt5': 'HunyuanImage 2.1 text encoder (ByT5)',
    'hunyuan-video-720-fp8': 'HunyuanVideo 720p (fp8)', 'hunyuan-video-720': 'HunyuanVideo 720p',
    'hunyuan-video-vae': 'HunyuanVideo VAE',
    # ControlNet
    'controlnet-canny': 'ControlNet Canny', 'controlnet-depth': 'ControlNet Depth', 'controlnet-hed': 'ControlNet HED',
    'controlnet-mlsd': 'ControlNet MLSD', 'controlnet-normal': 'ControlNet Normal', 'controlnet-openpose': 'ControlNet OpenPose',
    'controlnet-scribble': 'ControlNet Scribble', 'controlnet-seg': 'ControlNet Segmentation',
    # Upscalers and face restore
    'realesrgan-4x': 'RealESRGAN x4', 'realesrgan-4x-anime': 'RealESRGAN x4 Anime', 'swin2sr-4x': 'Swin2SR x4',
    'gfpgan-v1.4': 'GFPGAN v1.4 (face restore)', 'realesrgan-2x': 'RealESRGAN x2', 'latent-sr': 'Latent upscaler',
    # Z-Image
    'z-image-turbo': 'Z-Image Turbo', 'z-image-qwen-encoder': 'Z-Image text encoder (Qwen)', 'z-image-ae': 'Z-Image VAE',
    # LTX 2.3
    'ltx-2.3-22b-dev-fp8': 'LTX 2.3 22B dev (fp8)', 'ltx-2.3-22b-distilled-fp8': 'LTX 2.3 22B distilled (fp8)',
    'ltx-2.3-22b-dev': 'LTX 2.3 22B dev', 'ltx-2.3-22b-distilled': 'LTX 2.3 22B distilled',
    'ltx-2.3-22b-distilled-1.1': 'LTX 2.3 22B distilled 1.1',
    'ltx-2.3-22b-distilled-lora-384': 'LTX 2.3 distilled LoRA 384',
    'ltx-2.3-22b-distilled-lora-384-1.1': 'LTX 2.3 distilled LoRA 384 (1.1)',
    'ltx-2.3-spatial-upscaler-x1.5-1.0': 'LTX 2.3 spatial upscaler x1.5', 'ltx-2.3-spatial-upscaler-x2-1.1': 'LTX 2.3 spatial upscaler x2',
    'ltx-2.3-temporal-upscaler-x2-1.0': 'LTX 2.3 temporal upscaler x2',
    # MiniMax H3
    'minimax-h3-fl2va-bf16': 'MiniMax H3 FL2VA (bf16)', 'minimax-h3-qwen3vl-32b-nvfp4': 'MiniMax H3 text encoder (Qwen3-VL 32B)',
    'minimax-h3-audio-vae': 'MiniMax H3 audio VAE', 'minimax-h3-video-vae': 'MiniMax H3 video VAE',
    'minimax-h3-fl2va-int8': 'MiniMax H3 FL2VA (int8)', 'minimax-h3-turbo-lora': 'MiniMax H3 Turbo LoRA',
    'minimax-h3-image-int8': 'MiniMax H3 Image (int8)', 'minimax-h3-image-vae': 'MiniMax H3 Image VAE',
    'minimax-h3-image-training-adapter': 'MiniMax H3 Image training adapter',
    # LTX 2.5
    'ltx-2.5-22b-distilled-transformer-bf16': 'LTX 2.5 22B distilled (bf16)', 'ltx-2.5-gemma4-12b-bf16': 'LTX 2.5 text encoder (Gemma 4 12B)',
    'ltx-2.5-gemma4-e2b-bf16': 'LTX 2.5 text encoder (Gemma 4 E2B)', 'ltx-2.5-video-vae-bf16': 'LTX 2.5 video VAE',
    'ltx-2.5-audio-vae-bf16': 'LTX 2.5 audio VAE', 'ltx-2.5-gemma4-e2b-int8': 'LTX 2.5 text encoder (Gemma 4 E2B, int8)',
    'ltx-2.5-distilled-int8': 'LTX 2.5 distilled (int8)', 'ltx-2.5-gemma4-12b-int8': 'LTX 2.5 text encoder (Gemma 4 12B, int8)',
    'ltx-2.5-spatial-upscaler': 'LTX 2.5 spatial upscaler',
    # Dataset tools and Qwen
    'dataset-qwen-edit': 'Qwen Image Edit 2511', 'dataset-local-captioner': 'Qwen3-VL captioner',
    'qwen-image-edit-2511': 'Qwen Image Edit 2511 (diffusers)', 'qwen3vl-4b-int8': 'Qwen3-VL 4B text encoder (int8)',
    'qwen-image-2.1-int8': 'Qwen Image 2.1 (int8)', 'qwen-image-2.1-turbo-int8': 'Qwen Image 2.1 Turbo (int8)',
    'qwen-image-2.1-qwen3vl-8b-int8': 'Qwen Image 2.1 text encoder (Qwen3-VL 8B)', 'qwen-image-2.1-vae': 'Qwen image decoder (VAE)',
    'qwen-image-2.1-turbo-training-adapter': 'Qwen Image 2.1 Turbo training adapter',
    # Text encoders
    'llava-llama-3-8b-text-encoder-tokenizer': 'LLaVA Llama 3 8B text encoder', 'clip-vit-large-patch14': 'CLIP ViT-L/14',
    't5-xxl': 'T5-XXL text encoder', 'clip-g': 'CLIP-G text encoder',
    # Anima, Lumina, Ming, Moss, others
    'anima-base': 'Anima Base', 'anima-qwen3': 'Anima text encoder (Qwen3)', 'anima-vae': 'Anima VAE',
    'lumina2-base': 'Lumina 2 Base', 'lumina2-gemma2': 'Lumina 2 text encoder (Gemma 2)',
    'ming-image-0.1-design-int8': 'Ming Image 0.1 Design (int8)', 'ming-image-ling-mini-2.0-int8': 'Ming Image text encoder (Ling Mini 2.0)',
    'ming-image-vae': 'Ming Image VAE', 'ming-image-training-adapter': 'Ming Image training adapter',
    'moss-image-base-int8': 'Moss Image Base (int8)', 'moss-image-sft-int8': 'Moss Image SFT (int8)',
    'moss-image-qwen3.5-9b-int8': 'Moss Image text encoder (Qwen3.5 9B)', 'moss-image-vae-small': 'Moss Image VAE (small)',
    'fibo2-dev-int8': 'Fibo 2 dev (int8)', 'iris3b-base': 'Iris 3B Base', 'iris3b-qwen3vl-4b-bf16': 'Iris 3B text encoder (Qwen3-VL 4B)',
    'p-h3-image-int8': 'P-H3 Image (int8)', 'p-h3-image-text-encoder-int8': 'P-H3 Image text encoder (int8)',
    'p-h3-image-vae': 'P-H3 Image VAE', 'p-h3-image-training-adapter': 'P-H3 Image training adapter',
    'fasth3-omni-int8': 'FastH3 Omni (int8)', 'fasth3-8step-v2-int8': 'FastH3 8-step v2 (int8)',
    'fasth3-omni-training-adapter': 'FastH3 Omni training adapter', 'fasth3-8step-v2-training-adapter': 'FastH3 8-step v2 training adapter',
    # YuE 2
    'yue2-3b-int8': 'YuE 2 3B (int8)', 'yue2-sheetsage2': 'YuE 2 SheetSage', 'yue2-semantic-head-v4': 'YuE 2 semantic head v4',
    'yue2-nar-lora-v4': 'YuE 2 NAR LoRA v4', 'yue2-mert-v2-fullsong': 'YuE 2 MERT v2 full song',
}

# One short sentence for the SDXL and SD 1.5 base checkpoints and for the dataset helpers. Other entries get a line by type in Models.
DESCRIPTIONS = {
    'realvisxl-v5': 'Realistic photos of people, places and things. The best first choice.',
    'realvisxl-v4': 'Photo model, a little softer and more natural than v5.',
    'realvisxl-v3': 'An older photo model. Use it when a LoRA was made for v3.',
    'sdxl-base': 'The plain reference model. Works with almost every SDXL LoRA.',
    'sdxl-base-0.9vae': 'The SDXL base with its original VAE.',
    'sdxl-refiner': 'Adds fine detail to an SDXL image in a second pass.',
    'sdxl-refiner-0.9vae': 'The SDXL refiner with its original VAE.',
    'juggernaut-xl-v9': 'Moody, cinematic photos with strong faces and lighting.',
    'juggernaut-xl': 'Moody, cinematic photos with strong faces and lighting.',
    'juggernaut-xl-lightning': 'The Juggernaut look in 4 steps, so images come back fast.',
    'ragnarok-xl': 'A general SDXL model for varied styles.',
    'epicrealism-xl': 'Clean, crisp realism. Good with portraits.',
    'pony-xl': 'Cartoon, anime and character art. Not for photos.',
    'dreamshaper-xl-v2-turbo': 'Creative photo or art in about 8 steps, so ideas come back several times faster.',
    'cyberrealistic-xl-v10': 'Realistic people with strong skin detail.',
    'analog-madness-xl': 'Film-photo look: grain, soft colours, old lenses.',
    'opendalle-xl': 'Follows prompts closely, good for scenes and objects.',
    'sd15-base': 'Small and old, 512 px images. For old LoRAs and weaker GPUs.',
    'realistic-vision': 'The classic photo model for SD 1.5. Small and quick.',
    'realistic-vision-v6-sd15': 'A newer photo model for SD 1.5.',
    'epicrealism': 'Natural, soft photos on the small SD 1.5 base.',
    'rev-animated': 'Stylised fantasy and game art.',
    'toonyou': 'Cartoon characters in a clean style.',
    'dataset-local-captioner': 'Writes captions on your box, so no API key is needed.',
    'dataset-qwen-edit': 'Makes the other images of your subject from the reference you pick.',
    'qwen-image-edit-2511': 'Makes the other images of your subject from the reference you pick.',
}

# The look of a base checkpoint, as one word for the chip in Models. An id with no word keeps its type pill.
STYLES = {
    'realvisxl-v5': 'Photo', 'realvisxl-v4': 'Photo', 'realvisxl-v3': 'Photo', 'epicrealism-xl': 'Photo',
    'cyberrealistic-xl-v10': 'Photo', 'realistic-vision': 'Photo', 'realistic-vision-v6-sd15': 'Photo', 'epicrealism': 'Photo',
    'sdxl-base': 'All-round', 'sdxl-base-0.9vae': 'All-round',
    'juggernaut-xl': 'Cinematic', 'juggernaut-xl-v9': 'Cinematic',
    'pony-xl': 'Characters',
    'dreamshaper-xl-v2-turbo': 'Fast', 'juggernaut-xl-lightning': 'Fast',
    'sd15-base': 'Small',
    'analog-madness-xl': 'Film',
    'rev-animated': 'Art', 'toonyou': 'Cartoon',
}


def label(model_id):
    """The shown name of a catalog id. An id with no name (a user-added entry) shows as it is."""
    return NAMES.get(model_id, model_id)
