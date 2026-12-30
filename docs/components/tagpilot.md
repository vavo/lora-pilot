# Caption images with TagPilot

_Last updated: 2026-12-23_

A training image tells the model what something looks like. Its caption helps explain what it is looking at. TagPilot brings those two parts together, so you can move from a folder of photos to a dataset you understand and trust.

In **Datasets**, open a dataset and choose **Captions** to edit its images and annotations in TagPilot. The jobs tray shows batch caption progress. For the full editor, open `#tagpilot` in ControlPilot or visit `/tagpilot/` directly.

## Start with the images you already have

Choose **Add photos** to select PNG, JPEG, or WebP images. You can include matching `.txt` files in the same selection; `portrait.jpg` and `portrait.txt` belong together. **Import dataset ZIP** adds an existing collection with its text files. Both actions add to the current session and skip images whose contents are already present.

In a dataset or LoRA’s **Captions** step, TagPilot saves each caption to the workspace after you pause typing. Wait for **All changes saved**. If a save fails, correct the problem shown and choose **Retry**. A warning can refer to another dataset you edited in the same session.

In the full editor, open a saved dataset with a URL such as `/tagpilot/?dataset=1_my_dataset`. Edits stay in the browser until you choose **Save to workspace**. Use this editor to crop images or export a ZIP.

The editor displays **50 images per page**. Page controls show the visible range and total image count. Moving between pages preserves your edits. Tag all, Caption all, trigger-word changes, the dataset tag viewer, saving, and exporting always operate on the complete collection.

## Give each image the right description

Every image has explicit **Tags** and **Caption** controls. These are two ways to edit the same annotation, rather than separate text files. Tags work well for concise descriptions such as clothing, lighting, or background. Caption mode gives you room for complete sentences.

Type a tag and press Enter or comma to add it. Remove a chip to delete that tag from the image. The **Dataset tag viewer** counts tags across images in tag mode; removing a tag there removes it from every tagged image after confirmation. Caption prose is not included in that frequency list.

The **Trigger word** field applies the chosen phrase across the dataset. Changing it replaces the previous trigger while keeping the remaining text. Use a distinctive phrase that you can later include in your generation prompt.

Choose **Preview image** for a larger view. Previous and Next buttons, or the left and right arrow keys, move through the entire dataset, including across page boundaries. Navigation stops at the first and last image. Escape closes the preview. **Crop** works from either the image row or the preview and uses the aspect ratio and output width chosen in TagPilot settings. The Captions stage of a LoRA has no Crop: it saves captions only, so use the full TagPilot page to crop.

**Remove image** removes an image from the editing session. **Clear tags/captions** clears annotations while preserving the current trigger word. **Reset all** discards the session’s images, annotations, dataset name, and trigger after confirmation. These actions do not immediately delete saved workspace files; saving the edited dataset replaces the saved collection.

## Let a model make the first pass

**Tag image** and **Caption image** process a single image. **Tag all** and **Caption all** open a dialog showing the selected model, image count, text limit, and trigger word before work begins.

Choose **Skip existing** to process only images with no text or just the trigger word. **Append** adds generated text to existing annotations. **Overwrite** replaces them. During processing, the dialog shows progress and a Stop control. Stopping prevents subsequent images from starting; an in-flight provider request can still finish.

TagPilot supports local Qwen3-VL, Gemini, Grok, OpenAI, Claude, and OpenAI-compatible vLLM endpoints for tags and captions. DeepDanbooru and WD1.4 provide additional tagging options. WD1.4 uses a Replicate API key. DeepDanbooru is the default for tagging unless you already chose a model. It needs no key and sends images to a public Hugging Face Space. TagPilot asks before the first upload and remembers your consent in this browser. Cancel to keep the images local.

For offline captions or tags, install `dataset-local-captioner` in **Models**, then select **Local Qwen3-VL (CPU, no API key)**. It uses the core environment, keeps images on this machine, and never falls back to a cloud provider. CPU inference may take minutes per image. The worker loads and releases the model per request and serializes access with the dataset builder's consistency checks to avoid overlapping model allocations. Missing weights and failed requests are reported; batch errors are not reported as successful completion.

**Datasets → Create a dataset → Continue to TagPilot** opens the accepted images here, carrying their trigger word and generation record. The local provider is selected for this session without overwriting your saved preferences. Captioning, tagging, text editing, batch controls and provider settings all remain in TagPilot; the builder only generates and reviews images.

## Set defaults once, then concentrate on the dataset

**TagPilot settings** opens a dedicated settings screen inside Caption images. Tagging and captioning have independent provider choices, limits, and system prompts. Crop settings control aspect ratio and width. The same screen exposes DeepDanbooru and WD1.4 thresholds, provider credentials, and the vLLM connection.

For vLLM or another OpenAI-compatible endpoint, enter the server URL and the exact model identifier it serves. Base URLs, `/v1`, and `/v1/chat/completions` URLs are accepted. Model presets fill the identifier field, which remains editable.

Choose **Save settings** to apply changes. Cancel, Close, or Back to Caption images discards unsaved settings changes without losing your dataset edits. Non-secret preferences persist in this browser. API keys entered in TagPilot remain only in the current page’s memory and are not written to browser storage; reloading the page clears them. Gemini, Grok, and OpenAI can also use credentials configured through ControlPilot’s server-side settings.

## Save a dataset you can train with

The **Dataset name** determines the ZIP filename and workspace save destination. **Export ZIP** downloads the complete collection with matching text files. **Save to workspace** writes the dataset beneath `/workspace/datasets`, using the existing `1_<name>` convention, and produces a ZIP copy under `/workspace/datasets/ZIPs`.

Changing the name before saving creates or updates that destination. It does not rename or remove a previously saved folder. Use the Datasets page when you need to manage the saved folder itself.

On plain HTTP outside localhost, browser drafts are off. The **Captions** step still saves captions to the workspace. In the full editor, choose **Save to workspace** or **Export ZIP** before leaving.

On HTTPS or localhost, the full editor and the embedded **Captions** step keep separate browser drafts. The full editor keeps your images and edits. The embedded editor keeps unfinished batches and captions that failed to save. After a reload, choose **Restore draft** to retry failed saves. TagPilot skips missing images and checks for newer workspace captions. If it finds a conflict, **OK** keeps the workspace text and discards the conflicting edits. **Cancel** leaves the draft intact.

For a batch, wait for **Browser draft saved** before leaving. After a refresh, choose **Restore draft**, then **Resume unfinished images**. Completed images are not processed again, including in Append mode. A failed request pauses the batch. Fix the provider problem and resume. The interrupted image may need another request, so a cloud provider could charge for that retry. Re-enter any page-only API key after reloading.

Recovery is local to this browser and ControlPilot address. Captioning stops when you close the page. Only one tab can own each draft at a time. Storage failures are shown and stop a batch before another image starts. **Continue without recovery** explicitly switches to a page-only session if storage is unavailable; keep that page open until you save or export. Clearing site data, private browsing, or moving to a different pod address can lose the draft. **Save to workspace** or **Export ZIP** remains the durable handoff; browser drafts never replace saved dataset files automatically.

Inside ControlPilot, **Save & open guided training** saves first and opens the same dataset in training only after success. Every image must have a caption or tags beyond the trigger word. Generated datasets retain `generation.json`, including the original generation record and preparation metadata for the edited trigger and annotation modes, in both the workspace and ZIP. Returning through the builder reopens these saved edits; it does not regenerate captions.

## Integration and troubleshooting

ControlPilot serves TagPilot through its existing port, normally 7878. Loading uses `GET /api/tagpilot/load`; workspace saving and exporting share the same ZIP creation logic. Saving uses `POST /api/tagpilot/save`, which validates the complete archive before replacing the dataset. Large collections require browser memory for the archive and are subject to the configured archive limits. The item-save endpoint remains for existing API clients. Local generation uses `POST /api/tagpilot/generate`, which also supports server-configured Gemini, Grok and OpenAI providers and returns provider failures as structured API errors.

If loading or saving fails, check the ControlPilot service log and available workspace storage. If generation fails, check the selected provider, its credentials and quota, and the model’s availability to that account. For vLLM, also check that the endpoint is reachable and the model identifier matches the running server.

A provider smoke test is available inside the image as `/opt/pilot/tagpilot-provider-smoke.py --require-all`. It sends a tiny test image to configured OpenAI, Gemini, and Grok providers. Run it directly inside a RunPod pod. For a local checkout, the equivalent script is `scripts/tagpilot-provider-smoke.py`.

Continue with [Datasets 101](../getting-started/datasets-101/README.md), [training workflows](../user-guide/training-workflows.md), or [TrainPilot](trainpilot.md).
