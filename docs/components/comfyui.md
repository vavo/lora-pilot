# ComfyUI

_Last updated: 2026-12-14_

On RunPod, run the shell commands below directly in the pod. Docker commands
are for a separate Docker Compose host; the Supervisor service name is
`comfy`, not `comfyui`.

ComfyUI is the node-based inference workbench in LoRA Pilot. It shows the generation pipeline directly: models load on the left, prompts and conditioning feed the middle, samplers turn latent noise into structure, and output nodes decode and save the result.

Use ComfyUI when the workflow matters as much as the prompt. It is the right surface for custom graph building, imported community workflows, ControlNet branches, LoRA experiments, image-to-image, inpainting, upscales, and many video model pipelines. If you are still choosing between text-to-image, image-to-image, text-to-video, and image-to-video, start with [Workflow Types](../getting-started/inference-101/workflow-types.md).

##  Overview

ComfyUI is powerful because it makes the invisible parts visible. You can see which checkpoint is loaded, which `CLIP` output feeds the prompt encoders, which latent source enters `KSampler`, which VAE decodes the result, and where the final image is saved. That visibility makes complex workflows possible. It also means weak wiring, missing models, and wrong-family files are easier to create if you skip the basics.

The practical path is to learn one small graph first, save it, then add complexity one branch at a time.

##  Quick Start

### Access ComfyUI

1. **Via ControlPilot**: Go to **Services → Inference → ComfyUI**. If the service is stopped, select **Start**. Once it shows **Running**, select **Open full tool** to open ComfyUI in a new tab. To stay in ControlPilot, select **Open ComfyUI** in the sidebar.
2. **Direct URL**: http://localhost:5555
3. **CLI**: `supervisorctl status comfy`

![Running ComfyUI service with the Open full tool button](../assets/images/controlpilot/controlpilot-comfyui.png)

### Password and API protection

Settings → ComfyUI Access can protect the UI and API using your ControlPilot
login and a separate API token. Protection is off by default. Enabling it
restarts ComfyUI and replaces direct public-port access with `/comfy/` on the
ControlPilot URL. See [ComfyUI access protection](../configuration/comfy-access.md).

### First Workflow

Your first graph should be plain text-to-image. Load a checkpoint, feed its `CLIP` output into positive and negative `CLIPTextEncode` nodes, create an `EmptyLatentImage`, connect everything into `KSampler`, decode the latent with `VAEDecode`, then save with `SaveImage`.

![ComfyUI workflow anatomy](../assets/images/learning-101/comfyui-workflow-anatomy.svg)

Before queueing, scan the graph from left to right. Required inputs should be connected, loader dropdowns should point to real files, the model family should match the workflow, and the seed behavior should match your goal. Fixed seed for testing. Random seed for exploration.

### Use Official Templates First

ComfyUI ships a Workflow Templates browser. Open it from the Templates icon in the sidebar or from `Workflow` -> `Browse Workflow Templates`. Templates cover natively supported model workflows and some custom-node examples, and they are the safest starting point when a model family uses unfamiliar loaders.

When a template loads, ComfyUI checks for required model files. In Comfy Desktop it can download missing model files for you. In other LoRA Pilot or self-hosted setups, use the template prompt as a shopping list, place the model files under the matching `/workspace/models` location, then select the files in the loader nodes.

### Pre-installed LTX2.5 and MiniMax H3 workflows

Open **Workflows → LoRA Pilot** for four official local-generation workflows:

- `video_ltx2_5_t2v.json` and `video_ltx2_5_i2v.json`
- `video_minimax_h3_t2v.json` and `video_minimax_h3_i2v.json`

All required nodes are native to the bundled ComfyUI 0.44.0. Download the model
files listed in each workflow's metadata and notes, then select your input image
for I2V. Weights are not included in the image, and these workflows do not use
paid partner/API nodes.

On first launch, the files are copied into
`/workspace/apps/comfy/user/default/workflows/LoRA Pilot`. Existing files are
preserved. The core dependency audit found no missing required packages on
either CUDA profile, including LTX2.5's `comfy-kitchen` decoder kernels;
NATTEN, FlashAttention and SageAttention are not required. GPU generation
still needs validation in a built container. See the
[compatibility report](../development/cuda-compatibility.md).

## 🖥️ Interface Guide

### Main Components

#### Sidebar Panels
Current ComfyUI exposes the most useful working areas as side panels:

- **Queue / Workflow History**: active and past generations.
- **Node Library**: core nodes plus installed custom nodes.
- **Model Library**: model files found by ComfyUI.
- **Workflows**: locally saved user workflows.

If a model exists on disk but is missing from a loader dropdown, check the Model Library, the model folder, and the loader's expected model type before editing the graph.

#### Canvas Basics
Arrange workflows left to right: loaders on the left, processing in the middle, outputs on the right. Nodes have inputs on the left, editable settings in the center, and outputs on the right.

Connection colors and socket labels matter. A `MODEL` output cannot plug into an `IMAGE` input, and ComfyUI will reject incompatible links. One output can feed multiple inputs, so you can reuse the same `MODEL`, `CLIP`, `VAE`, seed, or image output when comparing branches.

Double-click empty canvas space to search nodes. It is faster than digging through menus once you know the node name. For complex graphs, use reroute points or native reroutes to keep wires readable; hiding all links may reduce clutter, but it makes learning and debugging harder.

#### Node States
Nodes are not just boxes with knobs. They show state while the workflow runs:

- **Normal**: ready to run.
- **Running**: currently executing.
- **Error**: a node input or setting failed validation or execution.
- **Missing**: the workflow references a node class that is not available locally.

Missing nodes split into two buckets. If a core node is missing, ComfyUI may be older than the workflow. If a custom node is missing, install the matching custom-node package, usually through ComfyUI Manager, then restart and reload the workflow.

#### Node Categories
- **Loaders**: Model, VAE, CLIP loaders
- **Conditioning**: Text encoding, prompt management
- **Sampling**: KSampler, custom samplers
- **Image**: Image processing, saving, loading
- **Utility**: Math, logic, control flow

#### Workflow Management
- **Save Workflow**: Save important workflows as JSON. Browser storage is not a backup.
- **Load Workflow**: Import JSON workflows, or drag a ComfyUI-generated PNG back onto the canvas to reload embedded workflow metadata.
- **Use Templates**: Prefer official Workflow Templates for new model families before importing random community graphs.
- **Queue Management**: Queue prompts with `Ctrl+Enter` / `Cmd+Enter`.
- **Versioning**: Save working milestones as `workflow-v1.json`, `workflow-v2-upscale.json`, etc. Overwriting the only good copy is how people invent unpaid archaeology.
- **Lightning Mode**: Fast execution without UI updates.

### Essential Nodes

#### Model Loading
```yaml
CheckpointLoader:
  - Loads base model (checkpoint)
  - Outputs: MODEL, CLIP, VAE

VAELoader:
  - Loads VAE separately
  - Output: VAE

CLIPTextEncode:
  - Encodes text prompts
  - Input: CLIP from CheckpointLoader
  - Output: CONDITIONING
```

#### Sampling
```yaml
KSampler:
  - Main sampling node
  - Inputs: MODEL, CONDITIONING, NEGATIVE_CONDITIONING, LATENT_IMAGE
  - Parameters: seed, steps, cfg, sampler_name, scheduler, denoise
  - Output: LATENT_IMAGE
```

Key KSampler fields:
- **Seed**: Controls the starting noise. Fix it while tuning prompts or settings; randomize it when exploring new compositions.
- **Steps**: Controls denoising passes. Start around 20-30 for classic SD workflows, then only increase when details still look unfinished.
- **CFG**: Controls prompt pressure. Classic SD/SDXL often starts around 6-8, while Flux workflows commonly use much lower CFG and separate guidance controls.
- **Scheduler / sampler**: Keep these fixed while learning. Changing sampler, scheduler, seed, prompt, and CFG together gives you a mystery, not a test.
- **Denoise**: Controls how much the sampler can change the starting latent. Use lower values for image-to-image and inpainting when you need to preserve the source.

#### Image Processing
```yaml
VAEDecode:
  - Decodes latent to image
  - Input: LATENT_IMAGE, VAE
  - Output: IMAGE

SaveImage:
  - Saves generated image
  - Input: IMAGE
  - Parameters: filename_prefix, output_path
```

##  Basic Workflow Templates

These are starting shapes, not sacred recipes. For the decision process behind them, see [Workflow Types](../getting-started/inference-101/workflow-types.md).

### Simple Text-to-Image
```
CheckpointLoader → CLIPTextEncode (positive) → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
EmptyLatentImage ─────────────────────────────↗
```

Build this graph until you can explain every wire. The checkpoint provides `MODEL`, `CLIP`, and `VAE`. The two prompt encoders produce positive and negative conditioning. `EmptyLatentImage` supplies the starting latent at a model-appropriate size. `KSampler` does the denoising work, `VAEDecode` turns latent output into pixels, and `SaveImage` writes the result with metadata.

Save this as your known-good starter workflow before adding LoRAs, ControlNet, upscalers, detailers, or video nodes.

### LoRA Workflow
```
CheckpointLoader → LoRALoader → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
```

### ControlNet Workflow
```
CheckpointLoader → ControlNetLoader → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
                 ↘ ControlNetApply ↗
```

### Image-to-Image
```
CheckpointLoader → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
LoadImage → VAEEncode ↗
```

##  Custom Nodes

### Pre-installed Custom Nodes

#### ComfyUI-Manager
- **Purpose**: Node management and installation
- **Features**: Browse, install, update custom nodes, and install missing nodes from loaded workflows
- **Access**: Available in ComfyUI interface

#### ComfyUI-Downloader
- **Purpose**: Model downloading and management
- **Features**: Download models from Hugging Face
- **Integration**: Works with LoRA Pilot model management

#### ComfyUI-GGUF

ComfyUI-GGUF provides the GGUF diffusion-model and text-encoder loaders used by quantized workflows. The image bundles commit `6ea2651e7df66d7585f6ffee804b20e92fb38b8a` and installs its requirements into ComfyUI's core Python environment. Model weights are downloaded separately.

#### VideoHelperSuite

VideoHelperSuite adds video loading, frame processing and video-combination nodes. The image bundles commit `775ae691ecbab6a6d09a2c186f95d130cf8a10d3`, with OpenCV `4.11.0.86` and imageio-ffmpeg `0.6.0`. These dependencies are installed even when Diffusion Pipe is excluded from the build. System FFmpeg is also included.

At startup, missing bundled extensions are copied into `/workspace/apps/comfy/custom_nodes`. Existing copies, symbolic links and folders with a `.disabled` suffix are preserved. A new image does not replace a workspace extension you have updated through Manager. A custom `COMFY_VENV_PATH` needs the same dependencies installed in that environment.

ControlNet preprocessor extensions remain optional installations through Manager.

#### Advanced Samplers
- **Purpose**: Enhanced sampling methods
- **Features**: DPM++, UniPC, custom samplers
- **Performance**: Better quality and speed

### Installing Additional Nodes

#### Via ComfyUI Manager
1. Open ComfyUI Manager
2. Click "Install Custom Nodes"
3. Browse or search for nodes
4. Click "Install" and restart ComfyUI

LoRA Pilot starts Manager through ComfyUI's current Extensions UI by default. Set `COMFY_MANAGER_LEGACY_UI=1` only if you need to force the old Manager UI.

LoRA Pilot starts Manager with `network_mode=personal_cloud` and `security_level=normal` so registry-listed node installs work from RunPod-style non-local pod URLs. Direct arbitrary Git URL installs and standalone pip installs remain opt-in through `COMFY_MANAGER_ALLOW_GIT_URL_INSTALL=true` and `COMFY_MANAGER_ALLOW_PIP_INSTALL=true`.

For red missing-node blocks in an imported workflow, use Manager's missing-node install flow, restart ComfyUI, then reload the workflow. If the workflow also references missing checkpoints, LoRAs, VAEs, or upscalers, install those models separately.

Imported workflows have more dependencies than their JSON file. A workflow may also need source images, masks, video/audio inputs, model files, custom nodes, and Python packages. Treat the workflow file as the recipe, not the whole meal.

#### Manual Installation
```bash
# Access container shell
bash

# Install custom node
cd /workspace/apps/comfy/custom_nodes
git clone <custom-node-repo-url>
supervisorctl restart comfy
```

##  Performance Optimization

### Memory Optimization

#### Model Loading
```yaml
# Use FP16 VAE for memory savings
VAELoader:
  vae_name: "sdxl_vae.safetensors"
  # Automatically uses FP16 when available
```

#### Batch Processing
```yaml
# Increase batch size for efficiency
KSampler:
  batch_size: 1  # Raise only after the workflow is stable and VRAM allows
```

#### Memory Management
```yaml
# Automatic memory management
# ComfyUI automatically manages VRAM
# Prefer quantized/FP8 models when large models exhaust VRAM
```

Practical VRAM triage:
- Reduce batch size to 1.
- Test at a smaller latent size, then upscale later.
- Restart ComfyUI after swapping large checkpoints or adding several custom nodes.
- Prefer FP8 or other quantized model variants when the model family supports them.
- Avoid queueing several heavy prompts while debugging memory pressure.

### Speed Optimization

#### Lightning Mode
- **Purpose**: Fast execution without UI updates
- **Use**: For batch processing
- **Access**: Menu → "Lightning Mode"

#### Efficient Workflows
- **Minimize Nodes**: Reduce unnecessary nodes
- **Reuse Components**: Share nodes across workflows
- **Batch Processing**: Queue multiple prompts

#### Model Selection
```yaml
# Use optimized models
# FLUX.1 Schnell for speed
# SDXL Turbo for fast generation
# FP16 versions when available
```

##  Advanced Features

### Workflow Automation

#### API Format
ComfyUI workflows can be saved as API format for automation:

```json
{
  "3": {
    "inputs": {
      "ckpt_name": "sdxl_base.safetensors"
    },
    "class_type": "CheckpointLoaderSimple"
  },
  "4": {
    "inputs": {
      "text": "a beautiful landscape",
      "clip": ["3", 1]
    },
    "class_type": "CLIPTextEncode"
  }
}
```

Useful direct ComfyUI API routes in LoRA Pilot:

| Route | Purpose |
|---|---|
| `GET /system_stats` | Check Python, device, and VRAM information. |
| `GET /models` | List model folder types known to ComfyUI. |
| `GET /models/{folder}` | List models in one folder type, such as checkpoints or LoRAs. |
| `GET /object_info` | Inspect available node classes, inputs, defaults, and allowed values. |
| `POST /prompt` | Submit an API-format workflow to the execution queue. |
| `GET /history/{prompt_id}` | Retrieve outputs and execution history for one queued prompt. |
| `GET /queue` | Inspect the current queue. |
| `POST /interrupt` | Stop the current workflow execution. |
| `POST /free` | Ask ComfyUI to unload models and free memory. |
| `WS /ws` | Receive live execution, progress, cache, and error updates. |

For production-ish integrations, combine `POST /prompt`, `WS /ws`, and `GET /history/{prompt_id}`. Fire-and-forget queue submission is fine for quick tests, but it is thin evidence when debugging.

#### Batch Processing
```python
# Python script for batch processing
import json
import requests

# Load workflow
with open('workflow.json', 'r') as f:
    workflow = json.load(f)

# Batch prompts
prompts = [
    "a beautiful landscape",
    "a city at night",
    "a portrait of a person"
]

# Process each prompt
for prompt in prompts:
    workflow["4"]["inputs"]["text"] = prompt
    response = requests.post('http://localhost:5555/prompt', json={"prompt": workflow})
    print(f"Queued: {prompt}")
```

### Custom Node Development

#### Node Structure
```python
# Custom node example
class MyCustomNode:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "input_image": ("IMAGE",),
                "strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 2.0})
            }
        }
    
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "process_image"
    
    def process_image(self, input_image, strength):
        # Process image
        return (output_image,)
```

#### Node Registration
```python
# Register custom node
NODE_CLASS_MAPPINGS = {
    "MyCustomNode": MyCustomNode
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "MyCustomNode": "My Custom Node"
}
```

##  Workflow Examples

### Portrait Photography
```
CheckpointLoader (SDXL) → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
                 ↘ LoRALoader (portrait LoRA) ↗
```

### Art Style Transfer
```
CheckpointLoader → ControlNetLoader → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
                 ↘ ControlNetApply (style) ↗
LoadImage → ControlNetPreprocessor ↗
```

### Batch Character Design
```
CheckpointLoader → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
                 ↘ LoRALoader (character LoRA) ↗
RandomPrompt → CLIPTextEncode ↗
```

### Iterative Refinement
```
CheckpointLoader → CLIPTextEncode → KSampler → VAEDecode → SaveImage
                 ↘ CLIPTextEncode (negative) ↗
                 ↘ ImageUpscale ↗
LoadImage → VAEEncode → KSampler ↗
```

##  Troubleshooting

### Common Issues

#### Model Loading Errors
```bash
# Problem: Model not found
# Solution: Check model path
ls /workspace/models/stable-diffusion/

# Download missing model
models pull sdxl-base
```

#### Out of Memory
```bash
# Problem: CUDA out of memory
# Solutions:
1. Use smaller batch size
2. Use FP16 models
3. Enable memory management
4. Close other applications
```

For large modern models, also try FP8/quantized variants before assuming the workflow is broken.

#### Node Errors
```bash
# Problem: Custom node not working
# Solutions:
1. Restart ComfyUI
2. Check node installation
3. Update custom node
4. Check for conflicts
```

#### Black, Flat, or Washed-Out Output
```bash
# Fast checks:
1. Confirm VAE Decode is connected to the checkpoint VAE or the intended external VAE
2. Check the model card for baked-in VAE guidance
3. Use the correct VAE family, e.g. SDXL VAE for SDXL and ae.safetensors for Flux
4. Restart ComfyUI after changing VAE/model files
```

#### Imported Workflow Fails Validation
```bash
# Common causes:
1. Missing checkpoint, LoRA, VAE, or upscale model
2. Missing custom node package
3. Node changed after a ComfyUI/custom-node update
4. Workflow uses settings from a different model family
```

Match the model family first. An SDXL workflow wants SDXL-size latents and SDXL checkpoints; a Flux workflow wants Flux models and Flux-appropriate guidance.

If the workflow came from an official template and the template is missing, update ComfyUI first. Desktop and Cloud releases can lag behind the newest self-hosted or nightly nodes, so a missing core node is not always your model folder's fault.

### Debug Commands

#### Check Service Status
```bash
# Check ComfyUI status
supervisorctl status comfy

# View logs
supervisorctl tail -100 comfy
```

#### Test Model Loading
```bash
# Test model access
python -c "
import torch
from diffusers import StableDiffusionPipeline
pipe = StableDiffusionPipeline.from_pretrained('/workspace/models/stable-diffusion-xl-base-1.0')
print('✅ Model loads successfully')
"
```

##  Integration with LoRA Pilot

### Model Integration
- **Shared Models**: Access all LoRA Pilot models
- **Automatic Discovery**: Models appear in dropdown
- **Version Control**: Track model versions

### Workspace Integration
- **Output Directory**: `/workspace/outputs/comfy/`
- **Input Directory**: `/workspace/datasets/`
- **Custom Nodes**: Stored in `/workspace/apps/comfy/custom_nodes/`

### Service Management
- **ControlPilot**: Start/stop/restart ComfyUI
- **Log Access**: View logs through ControlPilot
- **Resource Monitoring**: Track GPU and memory usage

##  Best Practices

### Workflow Design
1. **Modular Design**: Create reusable workflow components.
2. **Clear Layout**: Keep loaders left, samplers center, outputs right.
3. **Clear Naming**: Use descriptive node and group names.
4. **Documentation**: Add notes to complex workflows.
5. **Version Control**: Save workflow versions.
6. **Small Tests**: Build from a known-good text-to-image chain before adding ControlNet, LoRAs, upscalers, or face/detailer nodes.

### Performance Optimization
1. **Batch Processing**: Queue multiple prompts
2. **Lightning Mode**: Use for batch jobs
3. **Model Selection**: Choose appropriate models
4. **Memory Management**: Monitor VRAM usage

### Quality Improvement
1. **Prompt Engineering**: Craft clear prompts and keep negative prompts focused.
2. **Parameter Tuning**: Change one parameter at a time with a fixed seed.
3. **Model-Specific Defaults**: Check the model card before trusting generic CFG, step, and resolution advice.
4. **Workflow Metadata**: Drag a saved PNG back into ComfyUI to recover the exact workflow and settings.
5. **Iterative Refinement**: Compare outputs side by side and keep the seed, model, LoRA weights, sampler, scheduler, CFG, steps, and resolution with the final image.

---

## 📝 Feedback

Was this helpful? [Suggest improvements on GitHub Discussions](https://github.com/vavo/lora-pilot/discussions/categories/documentation-feedback)
