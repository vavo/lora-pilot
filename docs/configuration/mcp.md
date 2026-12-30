# Connect an assistant with MCP

_Documentation updated: 2026-12-30._

LoRA Pilot provides Streamable HTTP at `/mcp`, using the official Python SDK `mcp==2.3.0`. It starts disabled. Each connection has its own expiring bearer token, permissions, and selected datasets/runs. A ControlPilot browser cookie, Comfy token or Hugging Face token cannot authenticate MCP.

This version supports private clients that can send an `Authorization: Bearer …` header. OAuth discovery/login, a stdio bridge, model installation, recovery, shell access and deletion tools are not implemented. Do not configure an OAuth-only connector against this endpoint. Before enabling writes, check the [execution limits](#execution-release-gates-and-limits).

## Enable read access

Open **Settings → MCP** on an image containing this implementation. If ControlPilot has no password, the page asks you to set and confirm one. Otherwise enter your current ControlPilot password. Name the connection, select the datasets and runs it may inspect, and choose **Create connection**. This enables MCP and creates the credential together. The five read permissions are selected by default; no datasets or existing runs are shared until you select them. Write permissions remain behind the deployment gates below.

Under **Copy this into your agent to set up the connection**, choose **Copy setup instructions**. The copied text includes the endpoint, Streamable HTTP transport and private bearer credential. Paste it into a trusted agent's private setup. The preview hides the token; the copy button includes it. Manual connection details are available underneath for clients that need separate URL/header fields. The credential is shown only at creation or rotation; rotate it from **Connections** if you need fresh instructions later.

Choose **Codex** to include its `config.toml` entry and the `LORA_PILOT_MCP_TOKEN` environment variable setup. Codex must inherit that variable when it starts. Restart its MCP connection after changing the configuration, then ask it to list the tools and call `workspace_status`. This connection uses a bearer token, so an OAuth sign-in is not needed.

**Connection diagnostics → Check setup** checks the configured address, proxy and HTTPS handling, MCP runtime and saved connection records. These owner-only checks remain available when an address mismatch blocks the normal MCP settings. They do not expose credentials or change permissions. After creating or rotating a connection, **Test public connection** uses that token to discover tools through the public endpoint and read workspace status when permitted. This tests the pod's route through its public proxy; the Codex tool call verifies the client's own route.

The **Try one of these** buttons copy four prompts:

- Check my LoRA Pilot workspace and tell me whether the training queue is paused.
- Review the datasets I shared for missing captions, duplicate images and small images.
- Which models are installed, and which catalog entries still need downloading?
- Summarize the training runs I shared and their saved checkpoints.

Keep the copied credential out of shared conversations, URLs, committed configuration and logs. The setup instruction asks the agent to store it privately and avoid echoing it; your agent's handling and retention still matter. Settings does not save tokens in browser storage and clears displayed credentials on changes or navigation. Read permission authorizes disclosure to the connected client; revocation cannot erase data it already received.

### Choose access for a connection

In **Settings → MCP**, enter your ControlPilot password. For an existing connection, select **Connections → Edit grants**. Choose an access mode, open **Permissions**, and select just the operations and data the agent needs. Use **Save connection** or **Create connection**. Changing modes never selects a new operation for you.

| Mode | What the agent can do |
| --- | --- |
| Read-only (default) | Inspect the selected data and workspace information. Switching back clears write and download grants. |
| Assisted | Propose training, comparisons, exports or dataset builds. Review each plan under **Pending approvals**. |
| Autonomous | Automatically approve selected training, comparison and export plans within the configured limits. Larger requests go to **Pending approvals**. |

Dataset Builder always requires approval for each build. Downloads and cancellation take effect immediately when granted. Cancellation can lose work since the last checkpoint.

If the other modes are disabled, expand **Why is execution unavailable?** and review the [deployment checks](#execution-release-gates-and-limits). A password alone cannot enable execution on a read-only deployment.

If you see setup instructions followed by a refresh error, keep the page open and use **Refresh** on the MCP panel. This recovers the session check for **Test public connection** without creating another token. Reloading the browser clears the one-time instructions.

### LoRA Pilot agent skill

The bundled **lora-pilot** skill helps agents review dataset quality counts, check installed model components, prepare and monitor supported training, compare checkpoints, and suggest prompts and inference settings for the exact model variant. Its references cover SD, SDXL, FLUX, Qwen, Z-Image, Anima, Lumina, HunyuanImage, Chroma, HiDream and other image families, plus Wan, HunyuanVideo, LTX and MiniMax H3 video workflows. Base, distilled, Turbo and editing variants have separate guidance.

Copy the complete [`apps/Portal/mcp_server/skills/lora-pilot` directory](https://github.com/vavo/lora-pilot/tree/main/apps/Portal/mcp_server/skills/lora-pilot) into your agent's skill directory. For Codex, use `~/.codex/skills/lora-pilot`, including `SKILL.md`, `agents/` and `references/`. Restart Codex to discover it, then ask: “Use $lora-pilot to review my shared dataset and help choose a prompt and comparison plan.” Keep connection credentials in the client's private MCP configuration, outside the skill.

Agents that can read MCP resources can use the same guidance without installing files. With `workspace:read`, read `lorapilot://skills/lora-pilot`; it links to the workflow, image-model, video-model and inference references exposed by that build. Older images will not list the skill resources until upgraded. The skill does not create a connection, expand grants or enable write gates. General inference settings are recommendations; MCP supports approved Dataset Builder jobs and fixed SDXL training and comparison recipes. Use ControlPilot or ComfyUI for broader inference.

### Automatic address setup

RunPod deployments derive the HTTPS address from their server-side `RUNPOD_POD_ID` and `PORTAL_PORT` (default `7878`). This uses the [documented RunPod HTTPS proxy format](https://docs.runpod.io/pods/configuration/expose-ports). Other deployments save the current HTTPS origin when the signed-in owner first creates a connection or enables MCP with their password. This activates the existing MCP transport without restarting ControlPilot. Loopback HTTP is supported for development.

`MCP_PUBLIC_URL` is an optional explicit override: use an exact HTTPS origin such as `https://pilot.example.com`, without `/mcp`, queries or credentials. Priority is explicit override, detected RunPod address, then saved origin. Invalid configuration fails closed; a browser request cannot replace a configured origin. For a domain migration, set the override and restart ControlPilot rather than deleting its ledger.

A custom HTTPS proxy must preserve Host and Authorization, forward the original scheme, and serve MCP without redirects. Uvicorn must trust only the actual proxy peer via `FORWARDED_ALLOW_IPS`; never use `*` on a publicly reachable backend. Pass that variable explicitly through your deployment override when needed. RunPod's detected HTTPS proxy is allowed to terminate TLS before the pod; this exception is restricted to the exact detected address and is disabled when `RUNPOD_TCP_PORT_<PORTAL_PORT>` reports a raw TCP mapping. Do not expose ControlPilot through raw TCP alongside the HTTPS proxy. Other public requests seen as plaintext HTTP are refused; spoofed forwarding headers do not establish trust.

If RunPod rewrites Host to an internal shared-network IPv4 address and port, ControlPilot accepts it only from a known proxy peer with a single matching public `X-Forwarded-Host` and `X-Forwarded-Proto: https`. The RunPod launcher preserves the socket peer. The image recognizes three previously observed peers (`100.64.1.64,100.64.1.67,100.64.1.68`). For a new shared-network peer, ControlPilot sends a one-use challenge over HTTPS to the detected pod's own `/mcp/proxy-check` endpoint. Only the socket address that delivers the challenge is verified, for ten minutes in memory. The request carries no credentials and follows no redirects. Discovery is bounded to four rounds per minute, each up to eight requests or four seconds. If verification fails, the request stays blocked.

For a fixed list, set `MCP_RUNPOD_PROXY_PEERS` in the RunPod template and restart ControlPilot. This replaces the defaults and disables discovery. Specify all verified ingress IPs for both external and pod-to-public requests. Do not add client addresses or shared ranges. If the pod cannot reach its own HTTPS address or the two routes use different peers, use this explicit list.

On a fresh RunPod, ControlPilot uses the workspace ledger when the volume supports a private directory. If the empty `/workspace/config/mcp` directory cannot provide private permissions, read-only MCP uses `/var/lib/lorapilot-mcp/config/mcp` inside the container. Connections survive a ControlPilot restart. Replacing the container clears those connections and their audit history. Existing workspace records and deployments with `MCP_EXECUTION_ENABLED=1` require private workspace storage.

One configured origin is accepted. Browser `Origin: null` and foreign origins are refused; authenticated clients without Origin are supported. MCP has its own boundary and does not inherit Portal's wildcard CORS. Protect other exposed service ports separately.

## Choose permissions

| Scope | Available access |
|---|---|
| `workspace:read` | MCP/queue state and the MCP guide; GPU availability is currently unknown (`null`) |
| `datasets:inspect` | Names/opaque handles of selected datasets, bounded image/caption quality counts; no file contents |
| `models:read` | Bundled catalog identifiers, installed status and size; no downloads or filesystem paths |
| `runs:read` | Selected run summaries and checkpoint handles; no raw configuration, logs or image previews |
| `operations:read` | Operations created by this connection, including retry/unknown status |
| `datasets:create` | Create a new dataset from a prompt, preview generated candidates and save a reviewed selection. Requires `datasets:inspect`, `operations:read` and explicit approval for each build |
| `training:submit` | Approved SDXL quick-test plans; requires all five read scopes above |
| `training:cancel` | Cancel selected managed runs; requires `runs:read` and `operations:read` |
| `comparison:submit` | Approved fixed baseline/LoRA comparison; requires `runs:read`, `models:read`, `operations:read` |
| `artifacts:export` | Create an approved private archive; requires `runs:read`, `operations:read` |
| `artifacts:read` | Download its own created artifacts for currently granted runs; also requires `operations:read` |

The last six scopes appear only when execution gates are enabled. Existing runs and datasets are explicitly selected; future datasets are not automatically shared. A newly created MCP training run is added to its creator's run grant. Grants are authorization to named workspace objects, not a multi-user filesystem sandbox.

**Edit grants** preserves the connection identity/token, renews its expiry, and invalidates outstanding plans and queued authorization. Unchanged dataset selections keep their handles. **Rotate token** invalidates the old token while preserving grants and operation identity. **Revoke** is permanent for that connection. Expiry is 1–30 days; an expired connection can be renewed by editing, but a revoked connection cannot.

Every Settings mutation requires the current owner password, session, same origin and CSRF token. Removing the ControlPilot password is blocked while MCP is enabled. The offline bootstrap below is the trusted administrator alternative.

## Tools and operation flow

Read tools: `workspace_status`, `datasets_list`, `dataset_review`, `models_list`, `runs_list`, `run_get`, `operation_get`. Lists support `limit` (1–100) and opaque `cursor`. Cursors become invalid after relevant grants or list contents change. Resources include `lorapilot://docs/mcp` and authorized `lorapilot://runs/{run_id}/summary` reads.

When execution is enabled, call `training_plan`, `comparison_plan` or `export_plan` with the returned dataset, run and checkpoint handles. Each plan records content hashes and expires after ten minutes. In **Settings → MCP → Pending approvals**, the owner reviews the selected data, resource limits and export disclosure, then approves or rejects with their password. Use **Refresh** to see new plans.

After approval, call `training_start`, `comparison_start` or `export_create` with the approved `plan_id` and a fresh lowercase UUIDv4 `request_id`. Save that request ID before sending. Poll `operation_get` with the returned `operation_id`, respecting `next_poll_after_ms`. Repeating the same request ID and payload returns the original operation; changing its payload is rejected.

A plan consumes its approval once. On a timeout, retry the same request; never invent a new ID to bypass an uncertain outcome. States are `accepted`, `dispatching`, `running`, `succeeded`, `failed`, `cancelled`, and `unknown`. A successful tool response can describe queued or failed work: inspect `state` and `error`. Errors expose safe codes, not provider responses or stack traces.

An owner can choose **Autonomous** for a connection's selected write scopes and objects. Each plan is auto-approved only within its step, wall-time and byte limits; larger plans return to explicit approval. This policy permits repeated operations within the total deployment storage budget. It is not a monetary or daily spending cap. Cancellation is controlled by its separate scope and can lose progress since the last checkpoint.

### Create a dataset with MCP

Choose **Assisted** or **Autonomous**, then enable **Create approved datasets and review their generated images** under **Settings → MCP → Connections → Edit grants**. Keep **Inspect selected datasets** and **Operation status** enabled. No existing dataset needs to be shared. This permission is off by default and subject to the [execution gates](#execution-release-gates-and-limits). Even in Autonomous mode, the owner approves each build, including disclosure of the generated previews to the connection.

Start ComfyUI and install the [Dataset Builder models](../user-guide/dataset-preparation.md#models-and-runtime-requirements) first. A missing model returns `MODELS_MISSING` during planning. The MCP recipe accepts a description and a new name. It cannot upload a photo, fill an existing folder, target a LoRA record, download weights or start training.

1. Call `dataset_build_plan` with a name, trigger and prompt. For example, use `{"name":"botanist","trigger":"qzbotanist","prompt":"A botanist in a greenhouse, denim shirt, soft daylight","count":30}`. The count is 4–100. The defaults are a photo of a person, with varied clothing and fixed hair. The tool schema includes illustration, character and variation options.
2. Review the prompt, count, four references, storage reservation and disclosure under **Pending approvals**. After approval, call `dataset_build_start` with the plan ID and a fresh UUIDv4 request ID. Keep the returned **build operation ID**. Poll `operation_get` at the returned interval. A running build can be waiting for review.
3. At each review, use `dataset_build_preview` with the build's `operation_id`, current `revision` and a zero-based `index`. Only this connection's current generated candidates are available as JPEG thumbnails up to 448 pixels. Inspect the images before deciding. The `flagged` indices identify advisory warnings.
4. Call `dataset_build_advance` with the build's `operation_id`, current `revision`, a fresh `request_id`, `action` and `indices` from the table below. Each decision returns a separate operation. Check its result, then keep polling the original build. Reuse the same ID and arguments for transport retries. For `PLAN_STALE`, fetch the latest build and review it again.

| Build stage | Action | Indices |
|---|---|---|
| `reference_review` | `choose_reference` | One reference, e.g. `[2]` |
| `trial_review` | `approve_trial` | `[0,1,2]` after reviewing all three |
| `trial_review` or `review` | `save` | A nonempty selection, e.g. `[0,2]` |

The three trials count toward the requested total. A save publishes just the selected PNGs and provenance to `1_<name>`. Verify the original operation reports `succeeded`, `stage=saved`, `dataset` and `exported_count`. Open TagPilot for captions. Share the saved folder explicitly to enable later inspection. For pauses, regeneration or interrupted jobs, open **Datasets → Saved creation jobs**. An agent cannot undo a manual exclusion.

### Training, comparisons and exports

The training recipe is SDXL `quick_test`, rank 16, AdamW, up to 600 steps and 3,600 seconds, using the owner-installed `models/checkpoints/sd_xl_base_1.0.safetensors`. It uses private verified dataset copies and fixed trainer configuration. Source dataset, snapshots, configuration and model changes before launch block execution. No arbitrary TOML, imports, commands, URLs or environment overrides are accepted.

Comparison supports MCP recipe-v1 SDXL runs with a valid terminal checkpoint. It generates two images at 20 steps with a fixed graph; publication uses a unique no-clobber LoRA directory. It never starts ComfyUI or downloads missing models. An accepted provider request with a lost response becomes `unknown`, never an automatic second submission.

Exports contain the selected checkpoint tensor data, minimal `experiment.json`, a README, and up to two explicitly selected comparison images. Trainer checkpoint metadata and image metadata are stripped from copies. Original datasets, captions, logs, optimizer state and credentials are excluded. Trained weights themselves can retain training information; export is not anonymization.

The result's `artifact_id` identifies `GET /mcp-artifacts/{artifact_id}` on the same origin. Download using the same connection's bearer header and `artifacts:read` grant. The archive expires after 24 hours; URLs contain no credentials, range requests are refused, and revocation/expiry is checked during streaming. The original checkpoint is not modified.

## Execution release gates and limits

| Variable | Default | Meaning |
|---|---|---|
| `MCP_PUBLIC_URL` | empty | Optional exact public HTTPS origin override; otherwise detect RunPod or save the owner-confirmed origin |
| `MCP_EXECUTION_ENABLED` | `0` | Operator opts into write tools |
| `MCP_STORAGE_VERIFIED` | `0` | Operator has verified locks, atomic replace, file/directory fsync and permissions on the actual volume |
| `MCP_GPU_VERIFIED` | `0` | Operator has completed the disposable target-image training/comparison/cancellation checks |
| `MCP_WRITE_BUDGET_BYTES` | `0` | Explicit total budget for MCP allocations; zero refuses allocations |

Set the three flags to `1` only after verifying your deployment. Set a positive storage ceiling in bytes, for example `21474836480` for 20 GiB. Restart ControlPilot. With these prerequisites in place, startup checks a temporary directory beside the ledger for private access, hard links, atomic replacement, file and directory sync, and conflicting locks. A separate process checks that PyTorch in the training environment can see a CUDA device with memory. A failure keeps execution disabled. These probes cannot certify cross-host locking, durability after a crash or a successful training run.

Under **Workspace storage budget**, enter a positive total in GiB, enter the owner password and select **Save budget**. The budget applies across connections and persists in the ledger. It cannot exceed the deployment ceiling or drop below existing reservations. The smaller of the saved budget and the current deployment ceiling applies. Autonomous limits default to 100 training steps, 1,800 seconds and 8 GiB per operation. They govern automatic approval and cannot override the shared budget.

The process reserves estimated bytes before acceptance, also checks reported filesystem space, and leaves a 1 GiB reserve. Reservations include private copies and persist even after failed/finished operations. They cannot guarantee provider quota or account for unrelated writers. A running training watchdog checks elapsed time, output growth and free space, and signals only a verified process group. A Portal crash or storage failure can prevent that watchdog from stopping work. The fixed comparison has bounded images/steps but no guaranteed wall-time cancellation.

Other bounds: 64 KiB request, 256 KiB tool/resource response, 60 authenticated requests/minute per connection, 120/minute per peer, 30 mutation calls/minute, 32 concurrent RPCs, four shared blocking workers for tools and run resources, one preparation worker, two artifact streams globally and one per connection. Rotating a token does not give that connection another stream slot. Each blocked artifact send (including headers and completion) times out after 30 seconds, closes the file and releases the slot; this is not a total download deadline. Dataset inspection accepts at most 5,000 entries, depth 16, 256 MiB total, 32 MiB per file and 40 million pixels per image, with a 30-second scan deadline. Oversized data is rejected, not silently skipped.

The private ledger is `/workspace/config/mcp/state.json` (0600, private 0700 directory). New work is bounded to 8 MiB, with an additional 64 KiB reserved for owner controls and recovery of accepted operations, including ledgers already at the old limit. Other caps are 100 connections, 256 live plans, 2,048 operation tombstones and 1,000 recent audit entries. Under reserve pressure, the oldest audit entries roll off while the newest entry is retained; operation tombstones are never evicted. Unchanged retries and shrinking transactions remain available above the work limit. Expired plans are pruned when a new plan is created. There is no automatic artifact/cache cleanup or reservation release yet. Hitting a work bound refuses new growth; it does not delete user data or forget replay identities.

## Disable, recover and bootstrap

Disable MCP in Settings to reject new access and invalidate pending/queued authorization. Running training/comparison work continues; cancel it through the existing owner interface after inspecting status. Revocation and grant edits also leave running work intact. Restart invalidates unused plans and marks interrupted acceptance/dispatch records `unknown`. Known training-run linkage can reconcile terminal results; unknown provider outcomes need manual owner investigation. There is no MCP reset/retry/reconciliation tool.

Preserve the ledger and operation records when investigating. Do not delete `config/mcp` to clear a conflict or reclaim capacity: that discards revocation and replay history. Do not restore an older ledger over current state. Stop Portal, retain a consistent private backup, inspect the linked run/provider queue and partial files, and keep uncertain work disabled. A versioned maintenance/reconciliation workflow is still a release follow-up.

For headless read-only bootstrap, stop Portal first and run from the repository/image root with its core Python:

```bash
python -m apps.Portal.mcp_server.cli --workspace /workspace create-read-client \
  --label 'My private client' --dataset '1_my-dataset' --days 7
```

For headless deployments outside RunPod, provide `MCP_PUBLIC_URL` when restarting Portal if no origin has previously been saved. The command verifies selected objects, acquires exclusive ownership, creates a read-only connection and enables MCP. It prints the credential once; protect that terminal output. Repeat `--dataset` or `--run` to grant other existing objects. It refuses a live Portal owner and never enables write tools. Restart Portal afterward. For emergency offline disable:

```bash
python -m apps.Portal.mcp_server.cli --workspace /workspace disable
```

Use a single Portal process per workspace. A second owner fails closed. No path here changes the container's other services or promises isolation from a trusted workspace administrator/root process.
