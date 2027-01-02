# API Reference

_Last updated: 2026-11-08_

ControlPilot backend is a FastAPI app served on `PORTAL_PORT` (default `7878`). This reference covers first-party routes in ControlPilot and the internal Copilot sidecar. Upstream applications such as ComfyUI keep their own API contracts.

## Conventions

- Base URL: `http://localhost:7878`
- Request bodies use JSON unless a route specifies multipart fields or query parameters. Bodyless actions need no `{}` payload.
- Response format: JSON, except file downloads, images, static assets and proxy responses. Successful handlers normally return HTTP 200, including queued jobs; inspect their state fields for completion.
- OpenAPI schema: `GET /openapi.json`. Swagger UI and ReDoc are disabled. The schema describes typed inputs but omits middleware authentication, WebSockets, mounted apps and fields accepted through untyped dictionaries. The multi-method Comfy gateway currently shares operation IDs across methods, so normalize those IDs before generating a client.
- CORS: `CORS_ALLOWED_ORIGINS` is a comma-separated list, default `*`. `CORS_ALLOW_CREDENTIALS` defaults to false for the wildcard and true for an explicit origin list.
- `/api/*` responses receive no-cache headers after handler execution.
- `GET /healthz` returns `{"ok":true}` without authentication. It checks the Portal process, not GPU or downstream service readiness.
- Paths and filenames refer to the server/container filesystem. URL-encode path parameters and query values.

## Authentication and settings

ControlPilot defaults to password protection off. Once enabled, requests to `/api/*`, `/dpipe/*`, `/proxy/comfy/*` require the `controlpilot_session` cookie. Exceptions include ControlPilot login/status. The root frontend and `/openapi.json` remain outside this password gate. `/ws/comfy` checks the ControlPilot cookie separately.

Log in with `POST /api/settings/auth/login` and JSON `{"password":"..."}`; preserve the response cookie for subsequent requests. `GET /api/settings/auth/status` returns `enabled`, `authenticated` and `settings_damaged`. With protection disabled, it reports authenticated without a cookie. An invalid password or missing session on a protected route returns HTTP 401. When `controlpilot-settings.json` exists but cannot be read, `settings_damaged` is the repair message (else `null`), every protected route returns HTTP 401 with that message, and login returns HTTP 503 with it. Logout removes the caller's cookie. Changing the password invalidates cookies derived from the previous password.

There is no general ControlPilot bearer-token API. The optional Comfy token applies only to `/comfy/*` and `/comfy/ws`; it cannot authenticate Settings, training, model downloads or `/proxy/comfy/*`.

| Method | Path | Input and result |
|---|---|---|
| `GET` | `/api/settings` | Auth/secret-presence flags, `comfy_access`, theme/sidebar, shutdown defaults, Copilot defaults and Jupyter origin pattern; no stored secret values |
| `GET` | `/api/settings/auth/status` | Public login state |
| `POST` | `/api/settings/auth/login` | JSON `{"password":"..."}`; sets session cookie when protection is enabled |
| `POST` | `/api/settings/auth/logout` | No body; clears session cookie |
| `POST` | `/api/settings/password` | `{"enabled":true,"password":"..."}`; nonempty password required when enabling; `{"enabled":false}` removes protection |
| `POST` | `/api/settings/ui` | Required `theme` and `sidebar_compact`; `light`, `dark` or `system` (the default; it follows the device), and other values select `system`. Optional `notifications_bubble` and `copilot_bubble` booleans control the floating buttons; both default on, and omitted values preserve saved choices |
| `POST` | `/api/settings/shutdown-defaults` | `shutdown_mode`: `""`, `stop`, or `remove`; `hours`, `mins`, `secs` default to 0, 1, 0 and clamp to 0–99, 0–59, 0–59; saves defaults without scheduling |
| `POST` | `/api/settings/copilot-defaults` | Required `allow_all_urls` boolean |
| `POST` | `/api/settings/jupyter` | Optional `token` (omit/null preserves; empty clears), `allow_origin_pat` (defaults empty); saves values and restarts Jupyter |
| `POST` | `/api/settings/copilot/restart` | No body; restarts the sidecar after token/settings changes |
| `POST` | `/api/settings/comfy/protection` | `{"enabled":true}` or false; stops/starts ComfyUI when policy changes |
| `POST` | `/api/settings/comfy/token` | No body; generates/replaces token, returns plaintext `token` once with access status |
| `DELETE` | `/api/settings/comfy/token` | No body; revokes token without disabling protection |

Comfy policy/token changes require an enabled ControlPilot password, its session cookie, and an `Origin` header whose host (including port) matches `Host`. Missing password returns 422; rejected origin returns 403. Send the public origin when using a reverse proxy. The same rule applies to changing the ControlPilot password while Comfy protection is on; disable Comfy protection before removing that password (otherwise 409).

Comfy access status contains `enabled`, `token_set` and `gateway_path`. A protection change can return 503 after saving the policy if ComfyUI fails to restart; read Settings and service logs before retrying. Jupyter settings also persist before the restart attempt. See [Comfy access protection](../configuration/comfy-access.md) for the gateway setup.

## MCP transport and owner administration

MCP is a separate SDK endpoint at `/mcp`, absent from Portal OpenAPI. It uses scoped MCP bearer credentials and strict origin/host rules, independent of Portal cookies and wildcard CORS. `/mcp-artifacts/{artifact_id}` serves authorized private ZIP downloads with the same credential. See [MCP setup, tools and release gates](../configuration/mcp.md).

The Settings routes below also live outside Portal OpenAPI. They require an enabled ControlPilot password and authenticated owner cookie, except that status returns only `password_required: true`, `enabled: false` and the known `url` when no password is set. Mutations additionally require the current `password` in the JSON body, same `Origin`/Host (matching the configured origin when one exists), and `X-MCP-CSRF` from the status response. Bearer MCP credentials cannot administer connections. All responses are non-cacheable; requests are limited to 64 KiB.

| Method | Path | Input/result |
|---|---|---|
| `GET` | `/api/settings/mcp` | `password_required`, enabled/available/execution flags, endpoint, CSRF token, eligible objects/scopes, `read_scopes`, `execution_blockers`, `limits` (ceiling, budget and reserved bytes when available), connections without token digests, pending approval disclosures |
| `POST` | `/api/settings/mcp` | `password`, `enabled`; claim ledger ownership and change global access |
| `POST` | `/api/settings/mcp/budget` | `password` and positive integer `budget_bytes` between existing reservations and the deployment ceiling. Requires execution. |
| `POST` | `/api/settings/mcp/clients` | `password`, `label`, `scopes`, optional `datasets`, `runs`, `days` (1–30), `policy`, `enable` (default false); returns `id`, one-time `token` and `url`. `enable: true` enables MCP atomically with credential creation |
| `PATCH` | `/api/settings/mcp/clients/{client_id}` | Same grant fields; preserves identity/token, renews expiry and invalidates plans/queued authorization |
| `DELETE` | `/api/settings/mcp/clients/{client_id}` | `password`; permanently revoke connection |
| `POST` | `/api/settings/mcp/clients/{client_id}/rotate` | `password`; replace credential, returning the new `token` once |
| `POST` | `/api/settings/mcp/approvals/{plan_id}` | `password`, `approve`; approve/reject pending current plan |

The first authorized enable or client creation pins the current HTTPS origin when none is configured and activates MCP without a restart. An explicit `MCP_PUBLIC_URL` or detected RunPod origin cannot be overridden by the request. Creation defaults to leaving global enablement unchanged for API compatibility; the Settings UI sends `enable: true`. This field is not accepted on grant edits.

`policy` is `{ "enabled": false, "max_steps": 100, "max_seconds": 1800, "max_bytes": 8589934592 }` by default. Dataset builds always require owner approval. Enabled policies auto-approve training, comparison and export plans only within the connection's selected scopes, objects and bounds. Steps are 1–600, seconds 60–3600, bytes 1–34359738368. Grant changes require all fields that should remain selected. Disabling the ControlPilot password while MCP is enabled returns 409. Running work is preserved when MCP access is disabled or revoked.

## Workspace status API

`GET /api/build` returns `revision` and `built_at` from the image's embedded metadata. Missing or invalid fields are `null`. `GET /api/diagnostics` returns the build identity, allowlisted GPU and service fields, a collection timestamp and a plain-text `summary` suitable for copying. These endpoints use the same ControlPilot authentication policy as other API routes and do not contact remote version indexes.

`GET /api/activity` returns `items`, `paused` and `unavailable`. Each item identifies its kind, state, creation time, display label, optional progress percentage and destination section. Guided training entries also identify their run. Image jobs have kind `generate` and their job ID. An optional `detail` gives a short line: the step of a running image, or why the next queued training run waits. A source failure is reported in `unavailable` while other sources remain available. Responses exclude raw logs and configuration. Progress can be `null` when the source has not reported a usable percentage.

## Service Management API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/services` | Supervisor status for known services |
| `GET` | `/api/services/versions` | Installed/latest version metadata |
| `POST` | `/api/services/{name}/{action}` | `action`: `start`, `stop`, `restart` |
| `POST` | `/api/services/{name}/update/start` | Starts async update job |
| `POST` | `/api/services/{name}/install/start` | Installs optional code-server; no body |
| `GET` | `/api/services/{name}/update/status` | Update/install job state/tail |
| `POST` | `/api/services/{name}/settings/autostart` | Body: `{"enabled":true}` or `{"enabled":false}` |
| `GET` | `/api/services/{name}/log` | Query: `lines` (default `100`) |
| `GET` | `/api/tensorboard/status` | `port`, per-source `sources`, and `server` reachability/service state/start eligibility |
| `POST` | `/api/tensorboard/start` | No body; starts the DiffPipe service in TensorBoard-only mode; returns `{"status":"starting"}` |

Known service names are `jupyter`, `code-server`, `comfy`, `kohya`, `diffpipe`, `invoke`, `ai-toolkit`, `controlpilot` and `copilot`. These identifiers match Supervisor program names.

Each `/api/services` entry retains `name`, `display`, `state`, `state_raw`, `running` and `autostart`. Its additional `definition` object contains `label`, resolved `port`, `role`, `description`, `icon`, `order` and `capabilities`. Capabilities identify browser access, update support, TensorBoard source/label and whether stopping the service disconnects ControlPilot. An invalid port is `null`; unknown or mismatched Supervisor output produces `UNKNOWN` with `running: false`. The public definition excludes launcher commands, repository paths and environment variable names. See the [shared registry contract](../configuration/supervisor.md#keeping-service-definitions-consistent).

`GET /api/services` also reports `installed` (boolean); code-server has `definition.capabilities.install: true`. When absent, starting/restarting it or enabling autostart returns 409.

`POST /api/services/code-server/install/start` starts an asynchronous installation of the pinned release. No request body is needed; clients cannot choose a download URL, command or version. Other known services return 400; unknown names return 404. Duplicate calls reuse the running job; an existing installation returns `state: "done"`. The route uses the same ControlPilot authentication as other service controls.

Poll `GET /api/services/code-server/update/status` for installation progress, using the existing service-job endpoint. Jobs include `operation: "install"` (normal updates use `"update"`), `state`, `last_line`, `error` and `installed_after`. A completed install does not start the service or change autostart. Job status is process-local: after a Portal restart refresh `/api/services` to discover installed files or retry an interrupted install.

Version listings return installed/latest metadata and `update_supported`; update start accepts optional `{"target_version":"..."}`. Image-managed Git services reject runtime updates with 400. Poll update status for `state`, `error`, `last_line` and `output_tail`; no recorded job returns `state: "idle"`. Service log responses contain `log` and `path`.

TensorBoard status groups event directories under `diffpipe`, `trainpilot`, `kohya` and `ai-toolkit`, with run-level loaded/recent flags. `/api/tensorboard/start` returns 409 if `DIFFPIPE_CONFIG` would launch training, or if the service is not stopped/exited/fatal. A successful start response does not prove the TensorBoard HTTP server is ready; poll status.

## Models API

`apps/Portal/services/models_api.py` owns the Models router and request validation.
`services/model_downloads.py` owns subprocess execution, progress parsing and the
process-local download queue. `app.py` supplies manifest/storage paths, the pull
timeout and a callback that reads the current Hugging Face token. Authentication
and cache headers remain Portal middleware. Each router has its own queue;
restarting Portal still clears queued jobs and recent activity.

### Backend ownership

| Module under `apps/Portal/services/` | Responsibility |
|---|---|
| `models_api.py` | Nine Models routes, request validation, installation plan checks, and HTTP error mapping |
| `model_downloads.py` | Job state, active-job reuse, subprocess output/progress, workflow sequencing, and deletion guards |
| `models.py` | Manifest parsing, installed-state checks, and model deletion |
| `model_files.py` | Canonical file destinations and legacy file handling |
| `model_install.py` | Bundled workflow requirements and installation preflight |

`ModelPullQueue` uses a lock around job registration and deletion guards. Workflow components run in sequence within one workflow worker; the queue does not impose a global download concurrency limit. Finished and failed jobs expire after ten minutes when cleanup runs. The blocking pull timeout defaults to 1,200 seconds; background pulls do not use that timeout.

Run the focused API and installation checks from the repository root using a Python environment with the Portal test dependencies:

```bash
python3 -m unittest discover -s tests -p 'test_models_api.py'
python3 -m unittest discover -s tests -p 'test_model_install.py'
```

### Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/models` | Parsed manifest entries |
| `POST` | `/api/models/{name}/pull` | Blocking model pull |
| `POST` | `/api/models/{name}/pull/start` | Starts background pull job |
| `GET` | `/api/models/{name}/pull/status` | Pull job status |
| `GET` | `/api/models/pulls` | Recent pull jobs |
| `POST` | `/api/models/{name}/delete` | Deletes mapped model files |
| `GET` | `/api/models/usage` | Who uses each model file; weight files the manifest does not know |
| `POST` | `/api/models/files/delete` | Deletes one unknown weight file |
| `GET` | `/api/models/requirements` | Files each base model needs (VAE, text encoders) |
| `POST` | `/api/models/{name}/get-missing` | Checks access and disk space, then queues the base model and its missing files |
| `GET` | `/api/models/workflows` | Bundled workflow requirements |
| `POST` | `/api/models/workflows/{workflow_id}/plan` | Reviews selected files, source access and storage |
| `POST` | `/api/models/workflows/{workflow_id}/install` | Revalidates the plan and queues missing files |
| `POST` | `/api/hf-token` | Set HF token (query or JSON body) |
| `GET` | `/api/hf-token` | Returns `{ "set": bool }` |

Model pull actions take no body. Blocking pull returns `status` and `output`; background start returns a job, and polling can return `state` values `idle`, `queued`, `running`, `done`, or `error`. Jobs include `name`, `pid`, nullable `progress_pct`, `last_line`, `error`, timestamps and `output_tail`. `/api/models/pulls` wraps the list in `jobs`. Delete returns `status` and `deleted`. It rejects with 409 an active download, a queued or running training run that needs the file, a ComfyUI job that names it, and a ComfyUI queue that could not be read (a stopped ComfyUI counts as no jobs). `/api/models/usage` returns `comfy_checked`, `models` (only names with `users` or `blockers`; each item has `kind`, `label` and, for runs, `run_id`) and `files` (`path`, `name`, `directory`, `size_bytes`, `modified`, `users`, `blockers`), plus `truncated` after 2000 files. A required file also lists every installed base model that needs it, as users of kind `base_model`. `/api/models/requirements` returns `requires`, a map from base model name to the names of the files it needs; an empty list means the checkpoint carries them. `/api/models/{name}/get-missing` returns `jobs` for the base model and each file that is not installed. It reuses a running or queued job, so a shared file downloads once, and it starts a failed file again. It returns 404 for an unknown name and 409, with nothing started, when a source denies access (the message names Settings → API keys), when the files need more space than is free, or when a required file is not in the catalog. `/api/models/files/delete` takes `{"path": "<path under models>"}`. It returns 400 for an absolute, hidden, symlinked or non-weight path, 404 for a missing file, and 409 when a catalog entry owns the file or something uses it.

Workflow plan accepts `{"optional":[]}` (optional file `name` values from the workflow catalog, not manifest model IDs). Inspect `files`, `can_install`, and `plan_id`; install requires the same selection plus `plan_id`. A stale/missing plan or failed checks returns 409. Success returns `jobs` and `installed_count`.

Set the Hugging Face token with JSON `{"token":"..."}`; empty clears it. The legacy `token` query parameter takes precedence when both are supplied. Prefer JSON to keep the token out of URLs.

## Generate API

These routes use ControlPilot's `/api/*` authentication. Native ComfyUI makes each image. Each job is a folder under `/workspace/outputs/generate/<id>/` with `job.json` and, when done, `image.png`. The newest 200 finished jobs stay; older ones are deleted. Images stay out of `outputs/comfy` until "Save to Gallery" moves one there.

| Method | Path | Input and result |
|---|---|---|
| `GET` | `/api/generate/options` | Per family (`sdxl`, `sd15`, `flux1`): defaults, base models with `installed`, missing text encoder or VAE IDs. Also the ComfyUI sampler and scheduler lists, or `comfy=false` when ComfyUI does not answer |
| `GET` | `/api/loras` | Every `.safetensors` file under `models/loras`: `name`, `label`, `size_bytes`, `family` (from the training run record, else the safetensors header, else `null`) and `trigger_words`. Only the header is read |
| `POST` | `/api/generate/jobs` | `family`, `base_model`, `prompt` (1–2,000 characters), optional `negative`, `loras` (at most 4: `name`, `strength` 0–1.5, `trigger`), `width`/`height` (256–2048, a multiple of 64), `steps` (4–60), `cfg` (1–15), `guidance` (FLUX.1, 1–10), `sampler`, `scheduler`, `seed` (0–2³²−1) and `job_id` (32 hex characters: a retried request with the same `job_id` returns the same job, also a failed one, so each new click needs a new `job_id`). Missing values use the family defaults. Returns the job |
| `POST` | `/api/generate/workflow` | The same input as a job. Returns `workflow` (ComfyUI API format), `final_prompt`, `seed` and `warnings` after the same checks, but sends nothing to ComfyUI and saves no job. "Open in ComfyUI" uses it |
| `GET` | `/api/generate/jobs` | All kept jobs, newest first |
| `GET` | `/api/generate/jobs/{id}` | One job. A running job has `step` and `steps_total`. `stale=true` means ComfyUI has not answered for 15 s |
| `POST` | `/api/generate/jobs/{id}/cancel` | Removes a waiting prompt from the ComfyUI queue or interrupts it only when it runs. Other ComfyUI work goes on |
| `GET` | `/api/generate/jobs/{id}/image` | The PNG of a finished job |
| `GET` | `/api/generate/jobs/{id}/workflow` | The ComfyUI API-format workflow of the job |
| `POST` | `/api/generate/jobs/{id}/gallery` | Moves the job image to `outputs/comfy/LoRA-Pilot/Generate/<id>.png`. Returns 409 if already saved or the destination conflicts; it does not overwrite a Gallery file. |
| `DELETE` | `/api/generate/jobs/{id}` | Deletes a finished job and its image |

Statuses are `submitting`, `queued`, `running`, `stopping`, `succeeded`, `failed`, `cancelled` and `interrupted`. ControlPilot chooses the ComfyUI `prompt_id` and saves it before the submission. A lost answer is resolved from ComfyUI's `/history` and `/queue`; the prompt is never sent twice. When ComfyUI restarts or stops, its jobs end as `interrupted`. A LoRA of another known family is refused; a LoRA of an unknown family adds a warning. FLUX.1 uses `FluxGuidance` and ignores the negative prompt and CFG. Trigger words are added to the prompt once, only when the prompt does not have them yet. A running training run adds a warning, not a block.

## Gallery API

These routes use ControlPilot's `/api/*` authentication. A MediaPilot password (`MEDIAPILOT_ACCESS_PASSWORD` in the environment or in `apps/MediaPilot/.env`, read like python-dotenv) still guards them after the ControlPilot login: without the Gallery session they answer 403 with `gallery_locked: true`. `GET /api/gallery/auth/status` and `POST /api/gallery/auth/login` (`password`) open that session; a ControlPilot restart ends it. A Generate image saved to the Gallery (`/api/generate/jobs/{id}/image`) needs the same session. ComfyUI protection does not change this. One SQLite index with FTS5, `/workspace/config/gallery/gallery.db` (WAL mode), lists every image and video under `/workspace/outputs/comfy` and `/workspace/outputs/invoke`. A background thread scans both folders at start and every 60 s and reads only new or changed files. Files never move: likes, tags and collections are rows in the index. Save to Gallery and a finished upscale add their file at once. The Gallery page of ControlPilot uses these routes. It replaced MediaPilot.

| Method | Path | Input and result |
|---|---|---|
| `GET` | `/api/gallery` | `q` (search), `source` (comma list of `generate`, `lora_test`, `upscaled`, `comfy`, `invoke`), `favourites`, `not_liked` (only files that are not liked; with `favourites` it gives 400), `lora`, `collection` (id), `tag`, `kind` (`image` or `video`), `sort` (`newest`, `oldest`, `name`), `cursor`, `limit` (1–200, default 60). Returns `items`, `next_cursor` (`null` on the last page) and `total` |
| `GET` | `/api/gallery/counts` | Counts for the filter rail: `total`, `sources`, `favourites`, `not_liked`, `videos`, `collections`, `tags`, `loras` (top 500), and `status` (scan state, skipped file names, folders that could not be read, the MediaPilot import) |
| `POST` | `/api/gallery/scan` | Starts a scan now |
| `GET` | `/api/gallery/files/{id}` | One file with its settings, `negative` and `has_graph` |
| `GET` | `/api/gallery/files/{id}/file` | The original file. 404 when it is gone from disk; 400 when its path now leads outside its media folder |
| `GET` | `/api/gallery/files/{id}/workflow` | The ComfyUI API graph from the `prompt` chunk of a PNG: `{workflow, allowed, reason}`. `allowed` is true only when every node type is one that `apps/ComfyPilot/web/comparison.js` opens (`allowedNodes`) and there are 1–512 nodes; `reason` says why not. With `download=1` it returns the same graph as the attachment `<file name>.workflow.json`, also when `allowed` is false. 404 when the file has no graph (a video, A1111 or InvokeAI file, a damaged or larger than 2 MB chunk) |
| `GET` | `/api/gallery/files/{id}/request` | The settings for Generate again: `{request, exact, missing}`. For a Generate file whose `outputs/generate/<id>/job.json` still exists, `request` is the saved request and `exact` is true. Else it is built from the indexed settings (prompt, negative, steps, CFG, seed, sampler, scheduler, size if valid, LoRAs matched by file name to the LoRA library, base model matched by file name to an installed base model), `exact` is false and `missing` lists what could not be matched. `request` is `null` when the file has no prompt |
| `GET` | `/api/gallery/files/{id}/thumb` | A cached WebP thumbnail made on first use, up to 600 px for images or 320 px for video first frames. Returns 422 if decoding fails. |
| `POST` | `/api/gallery/like` | `ids` (1–1000), `liked` |
| `POST` | `/api/gallery/save` | `path` of a LoRA test image, `LoRA-Pilot/<run id>/<image>` under `outputs/comfy` (other paths, `..` and symlinks give 400). Indexes the file now and marks it a favourite. Returns `id` and `liked`. 404 when the file is gone, 503 when the index cannot add it now |
| `POST` | `/api/gallery/tags` | `ids`, `add`, `remove` (tag names, 1–100 characters). A tag with no files is removed |
| `POST` | `/api/gallery/collections` | `name`. 409 when the name exists (case does not count) |
| `PATCH`, `DELETE` | `/api/gallery/collections/{id}` | Renames (`name`) or deletes a collection. The files stay |
| `POST` | `/api/gallery/collections/{id}/files` | `ids`, `remove` |
| `POST` | `/api/gallery/delete` | `ids`. Deletes each file from disk, then from the index. Returns `deleted` and `failed` |
| `POST` | `/api/gallery/download` | `ids` (at most 500). A ZIP; two files with one name get distinct names |
| `POST`, `GET` | `/api/gallery/upscale` | `ids` (at most 50 images). Sends each image through the upscale workflow in ComfyUI and returns the jobs; `GET` lists the newest 100. The result goes to `outputs/comfy/LoRA-Pilot/Upscaled/` |

Each item has `id`, `root`, `path`, `name`, `folder`, `kind`, `source`, `origin_id` (the Generate job or the LoRA test run), `mtime_ns`, `size`, `readable`, `width`, `height`, `model`, `prompt`, `seed`, `steps`, `cfg`, `sampler`, `scheduler`, `liked`, `loras` (every LoRA of the chain, in order, with `strength`), `tags`, `collections`, `file_url` and `thumb_url`. Both URLs end in `?v=<mtime_ns>-<size>`. With that version, `/file` and `/thumb` answer `Cache-Control: private, max-age=86400`, so the browser keeps them. When a ControlPilot or Gallery password is set, or the URL has no version, they answer `no-store` like the rest of `/api`.

Search keeps MediaPilot's syntax: free words, `prompt:`, `lora:`, `model:`, `sampler:`, `scheduler:`, `tag:` and `name:` with a word, and `steps`, `cfg` or `seed` with `=`, `<`, `>`, `<=` or `>=` (for example `lora:robot steps>20`). Words match from their start, and accents do not count.

Sources: `LoRA-Pilot/Generate/` is `generate`, `LoRA-Pilot/<run>/` is `lora_test`, `LoRA-Pilot/Upscaled/` and `mediapilot-upscaled/` are `upscaled`, `outputs/invoke` is `invoke`, and the rest is `comfy`. Generate's work folder `LoRA-Pilot/generate/` is not listed.

The scan skips links, hidden files, files younger than 2 s and file names that are not UTF-8 (counted in `status.skipped_names`). An image that cannot be read gets 2 minutes to finish, then shows with `readable=false`. A file is dropped only after a complete read of its folder, so a folder that cannot be read, or an unmounted media folder, keeps its rows. A renamed file keeps its id, like, tags and collections. A damaged `gallery.db` is moved aside as `gallery.db.damaged-<time>` and built again; its likes, tags and collections stay in that copy. A locked index answers 503. The MediaPilot import runs after the first scan that reads every folder. A liked or collected file that the scan could not index yet stays pending; a later scan applies it once, and a file that is gone from disk is dropped.

On the first complete scan, the index imports MediaPilot's likes from `/workspace/config/mediapilot/data.db` and makes one collection for each folder under `outputs/comfy` (except LoRA Pilot's own). The files stay where they are. The import is one transaction and runs once; a crash rolls it back and the next start runs it again.

The upscale workflow is MediaPilot's default (`ImageScaleBy`, lanczos, ×2). `/workspace/config/gallery/upscale-workflow.json` replaces it; it needs a `LoadImage` node and can use `__INPUT_IMAGE__` and `__OUTPUT_PREFIX__`. Upscales show in the jobs tray. Their statuses are `submitting`, `queued`, `running`, `succeeded`, `failed` and `interrupted`; as in Generate, ControlPilot chooses the `prompt_id`, so a lost answer is resolved from ComfyUI's `/queue` and `/history` and never sent twice.

## Dataset builder API

These routes use ControlPilot's existing `/api/*` authentication. Generation is asynchronous, with one process-local worker and persistent job state under `/workspace/config/dataset-builder`. Native ComfyUI handles image generation. TagPilot's offline core-venv CPU worker supplies consistency checks in review mode; caption/tag generation and editing belong to TagPilot.

| Method | Path | Input and result |
|---|---|---|
| `GET` | `/api/dataset-builder/preflight` | Query `source=prompt` (default) or `photo`, and `style=photo` (default) or `illustration`; checks the selected reference workflow and returns `ready`, missing model IDs, problems and recipe version. Does not start downloads |
| `GET` | `/api/dataset-builder/plan` | Query `count` (4–100, default 30), `subject`, `goal`, `vary_clothes`, `vary_hair`; returns framing/viewpoint counts and effective variation choices from the existing recipe, without creating a job or running inference; planned, not verified coverage |
| `GET` | `/api/dataset-builder/jobs` | Up to 100 most recently updated jobs |
| `POST` | `/api/dataset-builder/jobs` | Multipart `spec` JSON string and optional `photo`; returns saved job, not completion. `spec.lora_id` (32 lowercase hex) makes the job belong to that LoRA: 422 for a wrong form, 404 for an unknown LoRA, 409 when it is not trained or is being deleted. The job is saved first, then the record gets `builder_job`; a finished job sets the LoRA dataset. The job and the tray item carry `lora_id`, and the tray item has `section: loras` |
| `GET` | `/api/dataset-builder/jobs/{id}` | Job state, candidates, reviews, attempt counts and `accepted_count`; older jobs may retain caption drafts |
| `GET` | `/api/dataset-builder/jobs/{id}/images/{filename}` | PNG for a reference or current candidate belonging to the job |
| `POST` | `/api/dataset-builder/jobs/{id}/reference` | `{"file":"reference-0.png"}`; explicit reference approval starts three trial variations for new jobs |
| `POST` | `/api/dataset-builder/jobs/{id}/approve-trial` | Requires all three trials kept, no pending work, and `trial_approved=false`; starts remaining slots without replacing trials |
| `POST` | `/api/dataset-builder/jobs/{id}/pause` | Stops after the current image; never sends a global ComfyUI interrupt |
| `POST` | `/api/dataset-builder/jobs/{id}/resume` | Recovers pending work and retries unfinished generation/checks within attempt limits |
| `PATCH` | `/api/dataset-builder/jobs/{id}/images/{slot}` | Zero-based slot; `{"accepted":true,"file":"image-000-0.png"}`. Optional `file` guards against stale edits. Accepts unchecked/flagged images without another confirmation, records `user_reviewed=true` and preserves warnings. Manual decisions override checks and are allowed during other generation/review work |
| `POST` | `/api/dataset-builder/jobs/{id}/images/{slot}/regenerate` | Optional `{"file":"image-000-0.png"}` stale-image guard; queues only that shot behind current work; maximum three candidates per shot, no automatic retries. Duplicate regeneration and edits to the currently generating slot return 409. Keep/Exclude cancels a queued replacement that has not started |
| `POST` | `/api/dataset-builder/jobs/{id}/finish` | Requires at least one kept image with automated or explicit human review; exports only those images and trigger metadata. While active, freezes `finish_slots`, returns `finish_requested=true`/`pausing`, and saves after the current operation. Poll until `saved` with `dataset` and `exported_count`; does not launch training |

`spec` fields: `name` (1–64 letters/numbers/underscores/hyphens, starts alphanumeric), `trigger` (1–40 letters/numbers/underscores, starts with a letter), `source` (`prompt` default or `photo`), `prompt` (up to 2,000 characters; required for prompt input), `count` (4–100, default 30), `subject` (`person` default or `character` for non-human), `style` (`photo` default or `illustration`, used only for generated references), `goal` (`identity` default or `character` for a fixed look), `vary_clothes` (default true), and `vary_hair` (default false). Non-human subjects and fixed-look mode ignore clothing/hair variation flags. Images are decoded, EXIF-normalized and saved as RGB PNG with a maximum 1,536-pixel long edge.

For `source=prompt`, Photo references use `realvisxl-v5` at 896 × 1152, `dpmpp_sde`/`karras`, 30 steps and CFG 7. Illustration references use `sdxl-base` at 768 × 1024, `dpmpp_2m`/`normal`, 30 steps and CFG 7. Setup downloads the selected checkpoint through the shared Models queue and reuses complete installed weights. `source=photo` needs neither reference checkpoint. Qwen variation and local-check dependencies apply to both sources; their workflows are unchanged.

Missing models are downloaded through the shared Models queue before reference review or generation. Statuses are `preparing`, `generating_reference`, `reference_review`, `generating`, `checking`, `pausing`, `paused`, `trial_review`, `review`, `failed`, and `saved`. New jobs persist `trial_approved=false`; resume cannot bypass trial approval. Older jobs without this field retain their original progress and recipe. Interrupted active jobs report paused after a restart. No prompt is silently resubmitted when the original HTTP outcome is uncertain. A ComfyUI prompt can be polled for an hour per resume; the local review batch has a two-hour timeout. `failed` is resumable when its underlying dependency is fixed. Saved jobs are immutable; finishing the same saved job is idempotent. Existing unrelated datasets and symlink paths are rejected.

The UI requires human contact-sheet confirmation before calling `finish` and sends `{"files":["image-000-0.png"]}` to freeze the exact displayed selection. Stale filenames return 409; omitting `files` selects all currently kept images. API clients must provide their own review step. Automated acceptance is heuristic, not a guarantee of identity or training quality. Accepting an image through `PATCH` counts as human review even without local check results; no `confirm_unchecked` field is needed. Saved jobs, stale filenames and edits to a slot being regenerated remain protected. Export retains older caption drafts but creates no placeholder sidecars. Captioning stays in TagPilot.

## Dataset + TagPilot API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/datasets` | Lists dataset dirs (`/workspace/datasets/1_*`) with image counts, caption coverage, and preview paths |
| `GET` | `/api/datasets/{name}/preview` | Required query `file`: relative image path; returns a bounded JPEG thumbnail |
| `POST` | `/api/datasets/create` | Body: `{"name":"..."}` |
| `POST` | `/api/datasets/upload` | Multipart `file` zip upload + extract |
| `DELETE` | `/api/datasets/{name}` | Deletes dataset + best-effort zip cleanup |
| `PATCH` | `/api/datasets/{name}` | Body: `{"name":"new_name"}` |
| `GET` | `/api/tagpilot/load` | Query: required `name`, optional `offset` and `limit`; returns base64 files |
| `POST` | `/api/tagpilot/caption` | Embedded autosave. JSON strings `dataset`, `image` and `text`. Blank text removes the caption. Returns 409 if training is using the dataset. |
| `GET` | `/api/tagpilot/captioner` | Local captioner status: `installed`, `downloading` and `text`. |
| `POST` | `/api/tagpilot/save` | Query `name` + multipart `file` |
| `POST` | `/api/tagpilot/save-item` | Required query `name` plus multipart fields below |
| `GET` | `/api/tagpilot/providers` | Provider status for local Qwen3-VL/Gemini/Grok/OpenAI; local configured means weights are installed; does not expose secret values |
| `POST` | `/api/tagpilot/providers/{provider}/key` | Saves or clears the provider key in `/workspace/config/secrets.env` |
| `POST` | `/api/tagpilot/generate` | Multipart image input; generates tags or a caption through local Qwen3-VL/Gemini/Grok/OpenAI |

Dataset entries retain `name`, `display`, `images`, `size_bytes`, `has_tags`, and `path`, and add `captioned_images` and `preview_files`. Caption coverage counts images with a matching nonempty `.txt` or `.caption` file in the same directory. `preview_files` contains up to three relative image paths; URL-encode the dataset name and query value when requesting a preview.

The preview route preserves aspect ratio within 180 by 180 pixels and returns `image/jpeg`. It rejects absolute paths, traversal, symbolic links, non-image files, inputs larger than 32 MiB, and images above 40 million pixels. The handler sets private cache headers, but Portal middleware overrides them with API no-store headers. Previews follow ControlPilot's authentication policy.

Dataset create normalizes names to `1_<name>` and returns `status`/`path`; an existing name returns 400. ZIP upload derives the dataset name from the archive filename and replaces an existing dataset of that name. TagPilot ZIP save also replaces the dataset contents. Default archive limits are 700 MiB uploaded, 10,000 members, 4 GiB extracted total, 2 GiB per member and a 100:1 compression ratio; configuration can override them. Invalid archive paths/symlinks are rejected. Dataset deletion removes its directory and attempts to remove matching ZIPs.

TagPilot load returns `name`, `files`, `generation`, `offset`, `limit`, `total`, and `returned`; each file has `name`, `mime` and `b64`. `generation` contains the dataset's `generation.json` record when available (bounded to 1 MiB), otherwise null. TagPilot includes it in save/export archives, adding `preparation.trigger` and `preparation.formats` without changing the original generation spec. ZIP save returns `status`, canonical `name`, `path` and `zip`. Offset defaults to 0. Limit defaults to `TAGPILOT_LOAD_DEFAULT_LIMIT` (0, meaning all files); positive limits cap at `TAGPILOT_LOAD_MAX_LIMIT` (1,000). Negative pagination values return 400.

Provider-key writes take JSON `{"api_key":"..."}`; empty clears the key. Generation defaults to `mode=tags` and an empty prompt. It returns text, not a generated image.

`/api/tagpilot/save-item` multipart fields:

- `file`
- `tags` (optional)
- `reset` (default false; true deletes the existing dataset before writing this item)
- `done` (default false; true also rebuilds the dataset ZIP)

Item save writes a matching `.txt` caption and returns `status`, `path`, `file` and `done`, plus `zip` on finalization. Duplicate filenames receive a unique suffix.

`/api/tagpilot/generate` multipart fields:

- `image`
- `provider`: `local`, `gemini`, `grok`, or `openai`
- `mode`: `tags` or `caption`
- `prompt` (optional)

Successful responses return:

```json
{"text":"tag, caption, or provider output","provider":"openai","model":"gpt-5.4-mini"}
```

Missing provider keys and invalid inputs return `400`. Provider failures return JSON `424` responses so reverse proxies do not convert provider errors into generic gateway pages. `local` requires `dataset-local-captioner`, not an API key. It runs offline on CPU in the core venv, sharing a process lock with builder checks. Each image request has a 30-minute timeout including any lock wait, accepts up to 32 MiB/40 megapixels, and releases its model process afterward. It never falls back to a cloud provider.

## Copilot API (through ControlPilot)

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/copilot/status` | Sidecar reachability + status |
| `POST` | `/api/copilot/chat` | Pass-through to sidecar `/chat` |
| `GET` | `/api/copilot/token` | Returns `{ "set": bool }` |
| `POST` | `/api/copilot/token` | Body: `{"token":"..."}` (empty clears) |

Sidecar URL is configured by `COPILOT_SIDECAR_URL` (default `http://127.0.0.1:7879`).

## Persistent guided training API

`GET /api/datasets/{name}/quality` returns `complete`, `images`, finding counts and relative file findings without modifying the dataset. Scans are bounded and incomplete results are explicit.

`GET /api/training/first-lora` returns guide progress. `GET /api/training/first-lora/preview` returns the bundled sample PNG. `POST /api/training/first-lora/install` installs the bundled sample without overwriting existing files; `POST /api/training/first-lora/reviewed` records explicit review of the current dataset fingerprint. The guide uses the existing training and comparison APIs.

`POST /api/training/recommendation` accepts the training request and returns GPU capacity, suggested settings and optional evidence from a matching successful run. Training requests accept an optional `hardware` object containing `train_batch_size`, `gradient_accumulation_steps`, `network_dim` and FLUX-only `blocks_to_swap`. New run records can include sampled `performance` data. Missing measurements do not block training.

`POST /api/training/runs/{id}/export/preview` accepts `artifact`, `trigger_words`, `sample_prompt` and optional comparison-image indices in `images`. It returns a file list, manifest and preview token. `GET /api/training/runs/{id}/export` accepts the same fields as query parameters, repeated `images` parameters and the token, and streams a ZIP. A changed package returns HTTP 409 and requires a fresh preview.

The guided interface uses `/api/training`. These routes follow ControlPilot authentication and persist run records under the workspace. The legacy SDXL API remains available separately below.

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/api/training/model-requirements?family=sdxl&base_model=sdxl-base` | Lists distinct training files and the optional local captioner before dataset creation. Each item includes its role (`key`), catalog ID, installation status and expected size in bytes when known. |
| `GET` | `/api/training/base-models?family=sdxl` | Lists compatible catalog IDs, labels, installation status and expected sizes for the selected family. |
| `POST` | `/api/training/preflight` | Checks recipe model files and reports detected GPU conflicts. |
| `GET` | `/api/training/runs` | Returns filtered, paginated run summaries, total matches, queued count, pause state, conflicts, and active run ID. |
| `POST` | `/api/training/runs` | Saves a configuration snapshot and queues a uniquely identified run. |
| `POST` | `/api/training/queue` | Accepts `{"paused":true}` or `false`; pausing does not stop current work. |
| `GET` | `/api/training/runs/{id}` | Returns status, artifacts, timing, saved configuration, effective configuration when available, and up to 500 recent log lines. |
| `POST` | `/api/training/runs/{id}/cancel` | Cancels a queued run or stops a currently managed process. |
| `POST` | `/api/training/runs/{id}/repeat` | No body; queues a new run using saved configuration and the current dataset. |
| `POST` | `/api/training/runs/{id}/resume` | No body; queues a continuation from saved state or weights when `recovery_option` is available. |
| `POST` | `/api/training/runs/{id}/library` | Copies successful artifacts by default; `{"action":"move"}` removes originals after all library destinations are verified. Moved files remain accessible through the run. |
| `POST` | `/api/training/runs/{id}/comparison/prepare` | Publishes selected or all checkpoints, checks live ComfyUI nodes/models, and saves the comparison graph without queueing it. |
| `GET` | `/api/training/runs/{id}/comparison/workflow` | Downloads the prepared API-format workflow JSON. |
| `POST` | `/api/training/runs/{id}/comparison` | Prepares and submits the baseline plus requested checkpoints to ComfyUI. |
| `GET` | `/api/training/runs/{id}/comparison` | Returns persisted comparison state and result image URLs. |
| `POST` | `/api/training/runs/{id}/comparison/reset` | Explicitly resets comparison tracking only when the ComfyUI queue is empty. |
| `POST` | `/api/training/runs/{id}/samples` | Makes one ComfyUI job with 1–3 `prompts` (1–2000 characters each), `seed` (0–4294967295, default 31337) and `strength` (0–2, default 0.9) for the newest 16 checkpoints of a successful run. It limits the graph to 512 nodes. State is in `samples.json`, apart from `comparison.json`. An active or unconfirmed job gives HTTP 409. |
| `GET` | `/api/training/runs/{id}/samples` | Returns `{status, request, images: [{checkpoint, prompt_index, url}], error?}`. Status is `none`, `submitting`, `queued`, `running`, `succeeded`, `failed`, `unknown` or `unavailable`. |
| `POST` | `/api/training/runs/{id}/samples/reset` | Resets sample tracking only when the ComfyUI queue is empty. |

The run listing accepts `search` (LoRA or dataset name, up to 200 characters), `family`, `status`, `offset`, and `limit` (default 50, maximum 100). Filtering happens before pagination. `total` counts matching records, while `queued_count` counts all queued runs independently of the filters. Run detail includes `timing.stage`, `elapsed_seconds`, and `remaining_seconds`; unavailable durations are null.

`GET /api/training/runs/{id}/artifacts/{filename}` streams an eligible checkpoint as an attachment. Queued or active runs return HTTP 409; missing or linked checkpoints are excluded. The endpoint does not move or publish the file.

Preflight and run creation accept `dataset_name`, `output_name`, `family`, `profile`, and optional `toml_path` and `base_model`. `base_model` is a compatible catalog ID returned by `/api/training/base-models`; an empty or omitted value preserves the configured recipe default. Unsupported or cross-family IDs are rejected. Supported families are `sdxl`, `flux1`, `sd15`, `sd35_medium`, and `sd35_large`; profiles are `quick_test`, `regular`, and `high_quality`. `output_name` begins with an ASCII letter or digit and contains at most 80 letters, digits, underscores, or hyphens. Optional `source_run_id` selects a saved configuration from the same family and base-model selection; the chosen profile is applied to the new run. Clear `source_run_id` before changing `base_model`.

Only `dataset_name` and `output_name` are required; `family` defaults to `sdxl`, `profile` to `regular`, and `toml_path` to empty. Hardware override ranges are batch size 1–8, accumulation 1–16, network dimension 4–128 and blocks to swap 0–35.

Run creation returns the record with its 32-character hexadecimal `id`. Status values include `queued`, `running`, `stopping`, `succeeded`, `failed`, `stopped`, `cancelled` and `interrupted`. Each run has a separate output directory. The queue accepts at most 50 active or waiting runs and returns HTTP 409 when full. Missing models fail before queueing. A dataset changed since queueing fails at launch, with an explanation saved in the record. After a restart, interrupted processes are not automatically resumed and pending dispatch remains paused. Only one ControlPilot worker can own the queue for a workspace.

Run detail exposes nullable `recovery_option`. Resume creates a new run from complete saved optimizer/training state, or from an available checkpoint with a fresh optimizer and full training schedule. An unchanged dataset is required. Missing recovery data, an existing active continuation, an orphan process, or dataset changes return 409. Repeat starts fresh using the current dataset instead.

Comparison requests contain `prompt` and either `artifact` for one checkpoint or `all_checkpoints: true` for every saved checkpoint, with optional `seed` and `strength`. All-checkpoint comparisons support up to 64 saved files and return images in baseline, training checkpoint, then final-file order, with filename labels. Seeds range from zero to `4294967295`; strength ranges from zero to two. A successful training record and saved artifact are required. Active managed training and duplicate or unconfirmed comparison submissions return HTTP 409. A lost submission response is persisted as `unknown`, requiring inspection and an explicit reset before retrying. Resetting tracking does not cancel a ComfyUI job or remove its outputs.

## Reviewed storage cleanup API

`GET /api/storage` returns category sizes, workspace filesystem capacity, warnings, and eligible cleanup candidates. Candidates have opaque IDs, display labels, file counts, logical sizes, and estimated reclaimable sizes. Only private files from terminal guided runs are eligible. The scan ignores linked files and protects original datasets, shared models, and run history.

`POST /api/storage/preview` accepts `{"ids":["candidate-id"]}` with one to 200 unique candidate IDs. It checks workload status and the current selection, then returns a review token, selected items, file count, and estimated reclaimable bytes. The token expires after five minutes and exists only in the current ControlPilot process.

After the user explicitly confirms the review, `POST /api/storage/cleanup` accepts `{"token":"review-token"}`. It consumes the token once and repeats workload, selection, and file identity checks before removal. Stale previews, changed files, or workload conflicts return HTTP 409. A successful response reports `complete`, `removed_files`, `estimated_reclaimed_bytes`, and a message. If a filesystem change or removal error occurs partway through, `complete` is false and the counts describe only files already removed; scan again before retrying. Cleanup is permanent and preserves run records, original datasets, and shared model files. These routes use the same authentication as the rest of ControlPilot.

## Legacy TrainPilot API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/trainpilot/start` | Starts TrainPilot subprocess |
| `POST` | `/api/trainpilot/stop` | Stops TrainPilot subprocess |
| `POST` | `/api/trainpilot/model-check` | Checks TOML-referenced checkpoint/VAE paths |
| `GET` | `/api/trainpilot/logs` | Combined logs, process state, current-run metadata, and LoRA artifacts |
| `POST` | `/api/trainpilot/move-loras` | Body: `{"run_id":"..."}`; moves eligible files into the shared LoRA directory |
| `GET` | `/api/trainpilot/toml` | Returns `content` and `path` for the default TOML |
| `POST` | `/api/trainpilot/toml` | JSON `{"content":"..."}`; validates syntax and overwrites the default TOML; returns `status` and `path` |

`/api/trainpilot/start` body:

```json
{
  "dataset_name": "1_my_dataset",
  "output_name": "my_run",
  "profile": "regular",
  "toml_path": "/workspace/config/trainpilot/newlora.toml"
}
```

The profile values are `quick_test` (Quick test), `regular` (Balanced), and `high_quality` (Extended).

The logs response retains `lines`, `running`, `run_id`, `exit_code`, `lora_files`, and `move_available`. It also returns `moved`, `run`, `output_dir`, `lora_destination`, and `artifacts`. Each artifact contains `name` and `size_bytes`. Run metadata includes the dataset, output name, profile, start time, stop state, and finish time when available. After a move, the response retains the moved files' names and sizes for the result screen.

Use the current `run_id` when calling the move endpoint. A stale run ID or an existing destination filename returns HTTP 409. The handler only selects new or changed `.safetensors` files from the successful run's output directory. It returns the moved filenames and destination on success. This is a move, so the source files leave the output directory.

This legacy API keeps training state in one ControlPilot process; restarting it clears that metadata while preserving output files. The current guided interface uses the persistent API above instead. Legacy start requests retain their payload and response shapes but now reject detected GPU conflicts with HTTP 409. Legacy runs are not imported into the persistent history automatically.

## Diffusion Pipe API

Routes are mounted with `/dpipe` prefix.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/dpipe/train/validate` | Validates configured model paths exist |
| `POST` | `/dpipe/train/start` | Writes configs + launches DeepSpeed training |
| `POST` | `/dpipe/train/stop` | Stops tracked training process |
| `GET` | `/dpipe/train/logs` | Returns in-memory log tail |

Required input fields for `/dpipe/train/start` include:

- `dataset_path`
- `config_dir`
- `output_dir`
- `transformer_path`
- `vae_path`
- `llm_path`
- `clip_path`

Send `learning_rate` in JSON (default `0.00002`); `lr` is the Python attribute name, not a supported request key. Additional defaults include `epochs=1000`, `batch_size=1`, `rank=32`, `gradient_accumulation_steps=4`, `num_repeats=10`, `save_every=2`, and `eval_every=1`. See `TrainRequest` in `/openapi.json` for the full option list.

`resolutions_input`, `frame_buckets` and nonempty `ar_buckets` are JSON-encoded **strings**, for example `"[512]"`, `"[1, 33]"` and `"[0.5, 1, 2]"`. `betas` accepts either a list or a JSON-encoded list. Dataset/config/output paths must stay within `/workspace/datasets`, `/workspace/configs` (plural), and `/workspace/outputs`, respectively, adjusted by `WORKSPACE_ROOT`. Model validation accepts local paths beneath the workspace, `/opt`, or the service user's home.

Validate takes just the four model-path fields and returns `{"ok":true,"missing":[]}` or `ok:false` with missing field/path entries. Start returns `status`, `pid` and the generated config path. Stop accepts an optional **query** `pid`; logs accepts query `pid` and `limit` (default 500) and returns `pid`, `lines`, and `activity`. An untracked stop returns `status: "noop"`. Process/log bookkeeping is in memory; restarting Portal clears it. A second start returns 400 while another DiffPipe run is starting/running, and detected managed-training conflicts return 409.

## Comfy Integration API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/comfy/status` | Comfy reachability probe |
| `GET` | `/api/comfy/latest-image` | Latest generated image metadata |
| `GET` | `/proxy/comfy/{path:path}` | HTTP proxy to Comfy |
| `WS` | `/ws/comfy` | Preview WebSocket bridge using `clientId=portal_preview`; ControlPilot cookie policy |
| `GET` | `/comfy` | Redirects to `/comfy/` |
| `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` | `/comfy/{path:path}` | Full streaming ComfyUI gateway; preserves query strings and upstream status/content |
| `WS` | `/comfy/ws` | Full WebSocket gateway; forwards the caller's query string |

The full gateway is public when Comfy protection is off. When on, use a ControlPilot cookie or `Authorization: Bearer <Comfy token>`. Cookie-authenticated writes and WebSockets also require a matching `Origin`; bearer-token requests do not. Unauthenticated HTTP calls return 401 (HTML requests to the gateway root redirect to ControlPilot); rejected WebSocket authentication uses close code 4401. Gateway HTTP connection failures return 502. The read-only `/proxy/comfy/{path:path}` route remains subject to ControlPilot authentication regardless of Comfy protection.

## Telemetry + Shutdown API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/telemetry` | Host/container/GPU snapshot |
| `GET` | `/api/telemetry/history` | Query: `max_seconds` (0/default returns all retained samples; positive values select the recent window) |
| `GET` | `/api/runpod/status` | Selected current-pod fields, workspace allocation and optional UTC-day billing; credentials stay on the backend |
| `POST` | `/api/shutdown/schedule` | Body: `{"value":30,"unit":"minutes"}` |
| `POST` | `/api/shutdown/cancel` | Cancels pending shutdown |
| `GET` | `/api/shutdown/status` | Pending schedule state |

RunPod status returns `enabled: false` outside a pod. On RunPod, `available` describes pod access; `storage.available` and `billing.available` independently describe optional features. Missing permissions return sanitized reason codes and messages. Cost fields distinguish `hourly_usd`, `session_estimate_usd` and `billing.total_usd`. No raw provider response or credential is returned. Successful pod reads are cached for 60 seconds, while allocation and billing reads are cached for 300 seconds.

Shutdown status includes the captured RunPod `action` and its storage `notice`. Scheduling reads the current pod before accepting the timer. Execution rechecks eligibility and sends one v2 action request without automatic retries. An accepted request is reported as `requested`, not proof that the pod has stopped.

Shutdown `unit` must be one of:

- `seconds`
- `minutes`
- `hours`
- `days`

## Docs + Embedded App Status API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/docs` | Returns top-level README content |
| `GET` | `/api/changelog` | Returns CHANGELOG content |
| `GET` | `/api/docs/sitemap` | Returns `docs/README.md` |
| `GET` | `/api/docs/file` | Query: `path` (safe relative `.md` only); returns `content` and `source` |
| `GET` | `/api/docs/assets/{path:path}` | Streams an image beneath `docs/assets`; path excludes the `assets/` prefix |

`/api/docs/file` rejects:

- absolute paths
- traversal (`..`)
- non-`.md` targets

Docs content routes return JSON with `content` and `source`. Assets accept PNG, JPEG, GIF, WebP and SVG; invalid paths/types return 400 and missing files return 404.

## Old MediaPilot links

`GET /mediapilot` and `GET /mediapilot/<path>` answer `308` with `Location: /#gallery`, so an old bookmark opens the Gallery. These redirects need no login.

## Copilot Sidecar API (Internal Service)

Default base URL: `http://127.0.0.1:7879`. The sidecar has no authentication middleware; keep it internal and use the authenticated `/api/copilot/*` Portal routes for clients. Its schema is `GET /openapi.json`; Swagger/ReDoc are disabled.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | Simple health check |
| `GET` | `/status` | Copilot CLI/config/runtime status |
| `POST` | `/chat` | Executes `copilot` with the prompt piped on stdin |

`/chat` body fields:

- `prompt` (required)
- `cwd` (must be under `/workspace`)
- `allow_all_tools` (default `true`)
- `allow_all_paths` (default `true`)
- `allow_all_urls` (default `false`)
- `timeout_seconds` (positive integer; defaults to `COPILOT_TIMEOUT_SECONDS`, normally 1,800)

Chat returns `ok`, `returncode`, `duration_seconds`, `stdout`, `stderr` and `command`. A CLI failure still returns HTTP 200 with `ok:false`; a CLI timeout returns `returncode:124`. Missing CLI returns 503. Portal-to-sidecar transport timeouts return 504. Portal status reports an unreachable sidecar as HTTP 200 with `sidecar_reachable:false`; clients must inspect the payload.

## Error Patterns

FastAPI errors normally use `{"detail":"message"}`; validation errors put a structured list in `detail`. Some proxies and bulk operations return other shapes, described above.

- `400`: invalid action or payload values
- `401`: missing session or invalid credentials
- `403`: rejected same-origin Settings request
- `404`: unknown resource/service/model or missing file
- `409`: busy workload, stale review token/plan, or conflicting resource state
- `413`: upload or dataset-preview size limits exceeded
- `422`: missing/invalid typed input or required settings
- `424`: TagPilot provider failure
- `500`: subprocess/runtime failures
- `502`, `503`, `504`: upstream, service availability or timeout failures

## Quick Smoke Calls

These read-only calls use the default local base URL. Use the public HTTPS origin for a remote deployment. If password protection is off, omit the login and cookie options.

```bash
BASE_URL=http://localhost:7878
curl --fail-with-body -sS "$BASE_URL/healthz"
curl --fail-with-body -sS "$BASE_URL/api/settings/auth/status"

# With protection enabled, supply the password from a local JSON file.
# login.json contains {"password":"your ControlPilot password"}.
COOKIE_JAR=$(mktemp)
chmod 600 "$COOKIE_JAR"
curl --fail-with-body -sS -c "$COOKIE_JAR" \
  -H 'Content-Type: application/json' --data-binary @login.json \
  "$BASE_URL/api/settings/auth/login"
curl --fail-with-body -sS -b "$COOKIE_JAR" "$BASE_URL/api/services"
curl --fail-with-body -sS -b "$COOKIE_JAR" "$BASE_URL/api/models"
curl --fail-with-body -sS -b "$COOKIE_JAR" "$BASE_URL/api/telemetry"
curl --fail-with-body -sS -b "$COOKIE_JAR" --get \
  --data-urlencode 'path=development/api-reference.md' "$BASE_URL/api/docs/file"
```

Optional checks for an existing dataset; these do not start training:

```bash
curl --fail-with-body -sS -b "$COOKIE_JAR" \
  "$BASE_URL/api/datasets/1_my_dataset/quality"
curl --fail-with-body -sS -b "$COOKIE_JAR" \
  -H 'Content-Type: application/json' \
  -d '{"dataset_name":"1_my_dataset","output_name":"my_run","family":"sdxl","profile":"quick_test"}' \
  "$BASE_URL/api/training/preflight"
```

Create `1_my_dataset` and install its required models first. Preflight returns checks and conflicts; inspect them before posting the same payload to `/api/training/runs`. After the calls, remove the temporary cookie jar with `rm -f "$COOKIE_JAR"`.

## Related

- [Debugging](debugging.md)
- [Supervisor](../configuration/supervisor.md)
- [Environment Variables](../configuration/environment-variables.md)
- [Documentation Home](../README.md)

---

---

## 📝 Feedback

Was this helpful? [Suggest improvements on GitHub Discussions](https://github.com/vavo/lora-pilot/discussions/categories/documentation-feedback)
