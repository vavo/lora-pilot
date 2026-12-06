# CUDA environments and bundled video workflows

Image pins as of 2026-12-07. Build with `make build CUDA_PROFILE=cu130` (default) or
`make build CUDA_PROFILE=cu128`. The Makefile selects matching NVIDIA base,
NVCC package and PyTorch wheel index. Passing only `CUDA_PROFILE` to a raw
`docker build` does not select the other arguments; mismatches fail the build.

| App | Pinned version | Environment | GPU stack |
| --- | --- | --- | --- |
| ComfyUI | 0.47.0 | core | Torch 2.11.0 / vision 0.26.0 / audio 2.11.0 / xFormers 0.0.35, selected CUDA profile |
| Kohya | 26.0.0 | kohya | Same GPU versions, independently installed |
| AI Toolkit | e811eda3e4ab1684542eafc63ad3648d8dc532d9 | ai-toolkit | Same GPU versions, independently installed |
| InvokeAI | 7.0.0 | invoke | Python 3.12; Torch 2.13.0 / vision 0.28.0 on cu130, Torch 2.11.0 / vision 0.26.0 on cu128; xFormers 0.0.35 |

[ComfyUI 0.47.0](https://github.com/Comfy-Org/ComfyUI/releases/tag/v0.47.0) is installed with the separately pinned Manager 4.5, matching upstream.
[InvokeAI 7.0.0](https://pypi.org/project/InvokeAI/7.0.0/) requires Diffusers 0.43.0.

Kohya preserves upstream Diffusers 0.32.2, Transformers 4.54.1 and Hub 0.34.3;
Gradio stays in the supported 5.x family. Its startup no longer installs
Transformers into core. TrainPilot launches the Kohya interpreter.

AI Toolkit preserves its upstream Git-pinned Diffusers, Transformers 5.5.3,
PEFT 0.18.1, Hub 1.23.0 and TorchCodec 0.15.0. The image adjusts TorchAO to
[0.17.0](https://github.com/pytorch/ao/releases/tag/v0.17.0) for Torch 2.11.
Native builds also probe the TorchAO
APIs used by Toolkit and the TorchCodec decoder import.

InvokeAI and AI Toolkit no longer inherit core site-packages. This increases
image size but isolates their CUDA libraries and conflicting Python packages.
Each service runs `pip check` after installation; core is checked after all
app installers have finished.

## Pre-installed ComfyUI workflows

Open **Workflows → LoRA Pilot** after starting ComfyUI:

- `video_ltx2_5_t2v.json`
- `video_ltx2_5_i2v.json`
- `video_minimax_h3_t2v.json`
- `video_minimax_h3_i2v.json`

These are the unmodified official local-generation editor workflows from
[Comfy-Org/workflow_templates](https://github.com/Comfy-Org/workflow_templates/tree/785127914ff0f5bddb38c5fbe20c96912e564d9b/templates).
All required node classes are native to ComfyUI 0.34.0; no additional video
custom-node repositories are needed. The bundled frontend supports their
subgraphs. Source revision, file hashes and upstream license live alongside
the JSON in `config/comfy-workflows`.

The first launch seeds `/workspace/apps/comfy/user/default/workflows/LoRA Pilot`.
Existing files are preserved, including user edits. Model weights are not baked
into the image: use each workflow's model download metadata and setup notes,
and supply your own image for I2V. These are local model workflows, not paid
partner/API nodes. Existing user-installed custom nodes remain user-managed;
the image seeds Downloader, GGUF and VideoHelperSuite. LoRA Pilot supplies its own comparison handoff from the image.

## September 2026 core video dependency audit

The source audit traced 363 local ComfyUI modules from the LTX2.5/MiniMax H3
nodes, VAEs, text encoders and video output paths. All 35 required external
packages were present in the resolved core dependency sets for cu128 and cu130.

| Path | Required packages covered |
| --- | --- |
| Sampling and tensors | Torch 2.11.0, torchvision 0.26.0, torchaudio 2.11.0, xFormers 0.0.35, Triton 3.6.0, torchsde |
| Gemma/Qwen text encoding | Transformers 5.11.0, tokenizers, SentencePiece, safetensors |
| LTX2.5 decoder | comfy-kitchen 0.2.31, including `na3d` and `rms_rope_`; comfy-aimdo 0.4.15 |
| Audio/video and image processing | PyAV, TorchAudio, Pillow, NumPy, SciPy, einops |

NATTEN is replaced by ComfyUI's `comfy_kitchen.na3d` implementation.
FlashAttention and SageAttention are optional alternatives, not requirements
for these four workflows. No additional core packages were needed after the
audit. This is source and dependency-resolution evidence; it is not an import
or generation test of an installed `/opt/venvs/core`.

## Validation and remaining runtime check

On December 7, Linux x86-64 dependency resolution passed on both CUDA profiles for ComfyUI, its bundled nodes, Manager, JupyterLab and Diffusion Pipe on Python 3.11, and separately for InvokeAI 7 on Python 3.12. The AI Toolkit UI patch applied to commit `e811eda`. GPU execution and a full Docker build remain unverified for these pins.

For the November 23 ComfyUI 0.46.0 / Manager 4.4.2 update, Linux Python 3.12
dependency resolution passed on both CUDA indexes with the existing core pins
and JupyterLab (226 packages each). AI Toolkit 0.13.43 keeps the previous pin’s
requirements files unchanged, and its existing UI build patch still applies.
These checks do not establish a successful container build or GPU run.

At the September audit pins, Linux dependency resolution passed for ComfyUI/core (including Diffusion Pipe), Kohya and AI Toolkit on
both CUDA indexes, and InvokeAI on its CUDA 12.8 index. Workflow hashes,
subgraph links and native node coverage were checked against the pinned
ComfyUI source. These checks do not prove a Docker build or GPU generation.

The development host's Docker daemon was unavailable during this update.
After building on an NVIDIA host, run `/opt/pilot/gpu-smoke-test.sh` inside
each profile's image. It requires a real GPU and checks every installed venv,
CUDA matmul, cuDNN Conv3d and xFormers attention, plus service-specific imports.
Then load and run each workflow with its downloaded models. Full image build,
service UI startup and end-to-end video output remain to be verified there.
