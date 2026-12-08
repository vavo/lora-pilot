// LoRA workflow (v6, L2): the pure rules behind the LoRA page, its stage strip and the LoRAs list.
// No DOM here. Tests read this file as window.loraFlowLogic.
(() => {
  const STAGES = ["dataset", "captions", "train", "test"];
  const STAGE_TITLES = {dataset: "Dataset", captions: "Captions", train: "Runs", test: "Test"};
  const PROFILES = [
    {id: "quick_test", label: "Fast", note: "Good for a first try"},
    {id: "regular", label: "Balanced", note: "Best for most LoRAs", badge: "Recommended"},
    {id: "high_quality", label: "Best", note: "Most detail, longest wait"},
  ];
  const ACTIVE_RUN = ["queued", "running", "stopping"];
  const ACTIVE_TEST = ["submitting", "queued", "running"];
  const ID = /^[a-f0-9]{32}$/;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // "#loras", "#loras/new", "#loras/<id>", "#loras/<id>/<stage>". Anything else is the list.
  function parseRoute(hash) {
    const parts = String(hash || "").replace(/^#/, "").split("?")[0].split("/");
    if (parts[0] !== "loras") return {view: "list"};
    if (parts[1] === "new" && parts.length === 2) return {view: "new"};
    if (ID.test(parts[1] || "") && parts.length <= 3) {
      if (parts[2] && !STAGES.includes(parts[2])) return {view: "list"};
      return {view: "item", id: parts[1], stage: parts[2] || null};
    }
    return {view: "list"};
  }
  const routeHash = (id, stage) => `#loras/${id}${stage ? `/${stage}` : ""}`;

  const info = item => item.dataset_info || null;
  // dataset_info.error: the dataset list did not load. The dataset may be there; nothing says "not found".
  const datasetError = item => (item.dataset && info(item)?.error) || "";
  const hasImages = item => !!item.dataset && !!info(item) && !info(item).missing && !info(item).error && info(item).images > 0;
  const uncaptioned = item => hasImages(item) ? Math.max(0, info(item).images - info(item).captioned_images) : 0;
  // Train unlocks when every image has a caption.
  const captionsDone = item => hasImages(item) && info(item).captioned_images === info(item).images;
  const runActive = item => item.status === "training" || ACTIVE_RUN.includes(item.latest_run?.status);
  const hasCheckpoint = item => !!item.checkpoint && item.status !== "empty" && item.status !== "failed";
  const chosen = item => !!item.checkpoint?.chosen;
  const testActive = item => ACTIVE_TEST.includes(item.test?.status);

  // One object per stage: state is done | current | warn | todo | locked. text is the one-line status.
  // reason is why a stage is locked. todo means open to use, but not the next step.
  function stageStates(item) {
    const i = info(item);
    const out = {};
    if (!item.dataset) out.dataset = {state: "current", text: "No dataset yet"};
    else if (datasetError(item)) out.dataset = {state: "warn", text: datasetError(item)};
    else if (!i || i.missing) out.dataset = {state: "warn", text: "Dataset not found"};
    else if (!i.images) out.dataset = {state: "warn", text: "No images in it"};
    else out.dataset = {state: "done", text: plural(i.images, "image", "images")};

    if (!hasImages(item)) out.captions = {state: "locked", text: "Locked", reason: datasetError(item) || "Add a dataset with images first."};
    else if (captionsDone(item)) out.captions = {state: "done", text: `${i.captioned_images} captioned`};
    else if (i.captioned_images === 0) out.captions = {state: "current", text: "Ready to caption"};
    else out.captions = {state: "warn", text: `${uncaptioned(item)} without a caption`};

    const run = item.latest_run;
    if (!captionsDone(item) && !hasCheckpoint(item) && !runActive(item)) out.train = {state: "locked", text: "Locked", reason: datasetError(item) || "Caption every image first."};
    else if (runActive(item)) {
      const p = run?.progress;
      out.train = {state: "current", text: run?.status === "queued" ? "Waiting in the queue" : p != null ? `Training ${Math.round(p)}%` : "Starting training"};
    } else if (hasCheckpoint(item) && chosen(item)) out.train = {state: "done", text: "Checkpoint chosen"};
    else if (hasCheckpoint(item)) out.train = {state: "current", text: `${plural(item.checkpoint_count || 1, "checkpoint", "checkpoints")} · pick one`};
    else if (run?.status === "failed") out.train = {state: "warn", text: "Last run failed"};
    else if (run && ["stopped", "cancelled"].includes(run.status)) out.train = {state: "current", text: "Last run stopped"};
    else out.train = {state: "current", text: "Ready to start"};

    if (!hasCheckpoint(item)) out.test = {state: "locked", text: "Locked", reason: "Finish a run first."};
    else if (testActive(item)) out.test = {state: "current", text: "Testing…"};
    else if (item.test?.status === "succeeded") out.test = {state: "done", text: "Tested"};
    else if (item.test?.status === "failed" || item.test?.status === "unavailable") out.test = {state: "warn", text: "Last test failed"};
    else if (item.test?.status === "unreadable") out.test = {state: "warn", text: item.test.error || "The saved test did not load."};
    else out.test = {state: chosen(item) ? "current" : "todo", text: "Not tested yet"};
    return out;
  }
  // The stage the user should work on now: the first current or warning stage, else the last.
  function currentStage(item) {
    const states = stageStates(item);
    return STAGES.find(s => states[s].state === "current" || states[s].state === "warn") || "test";
  }
  // The stage a LoRA page opens on when the route has none.
  const defaultStage = currentStage;

  // The one button of a list row. null when nothing is left to do or the LoRA is downloaded.
  function nextStep(item) {
    if (item.source !== "trained" || item.status === "deleting") return null;
    if (datasetError(item)) return {label: "Check the dataset", stage: "dataset"};
    if (!item.dataset || !hasImages(item)) return {label: "Add a dataset", stage: "dataset"};
    if (!captionsDone(item)) { const n = uncaptioned(item); return {label: `Caption ${plural(n, "image", "images")}`, stage: "captions"}; }
    if (runActive(item)) return {label: "Watch the run", stage: "train"};
    if (!hasCheckpoint(item)) return {label: item.status === "failed" ? "Try again" : "Start a run", stage: "train"};
    if (!chosen(item)) return {label: "Pick a checkpoint", stage: "train"};
    if (item.test?.status === "unreadable") return {label: "Check the test", stage: "test"};
    if (item.test?.status !== "succeeded") return {label: "Test it", stage: "test"};
    return null;
  }

  // Run progress for a list row: a 0-100 number, or null when the run has no number yet.
  const rowProgress = item => runActive(item) ? (item.latest_run?.progress ?? null) : undefined;

  // ---- Checkpoint names ----
  // Guided training saves "name-step00000200.safetensors" every 200 steps; other trainers save
  // "name-000008.safetensors" per epoch. "name.safetensors" is the final file.
  const CHECKPOINT = /-(step)?(\d+)\.safetensors$/;
  function checkpointLabel(name) {
    const m = String(name).match(CHECKPOINT);
    return m ? `${m[1] ? "Step" : "Epoch"} ${Number(m[2])}` : "Final";
  }
  // Newest first, the final file on top.
  function sortCheckpoints(artifacts) {
    const rank = a => { const m = String(a.name).match(CHECKPOINT); return m ? Number(m[2]) : Infinity; };
    return [...artifacts].sort((a, b) => rank(b) - rank(a) || String(a.name).localeCompare(String(b.name)));
  }
  // Runs of this LoRA, oldest first, numbered from 1.
  function numberRuns(runs, outputName) {
    return runs.filter(r => r.spec?.output_name === outputName).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((r, i) => ({...r, number: i + 1}));
  }
  const profileLabel = id => (PROFILES.find(p => p.id === id) || {label: "Custom"}).label;
  const runStatusText = run => ({queued: "Waiting", running: "Running", stopping: "Stopping", succeeded: "Finished", failed: "Failed", stopped: "Stopped", cancelled: "Stopped"}[run.status] || run.status);
  const runTone = run => ({queued: "run", running: "run", stopping: "warn", succeeded: "ok", failed: "bad"}[run.status] || "");
  function formatDuration(seconds) {
    if (seconds == null || !(seconds >= 0)) return "";
    const s = Math.round(seconds);
    if (s < 60) return `${s} s`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h} h ${r} min` : `${h} h`;
  }
  // "Training 69% · about 12 min left" from a run detail. Nothing is invented: no estimate, no time.
  function runProgressText(run, detail) {
    const t = detail?.timing;
    const parts = [];
    if (run.status === "queued") return "Waiting for the GPU";
    parts.push(t?.stage && t.stage !== "running" ? t.stage : "Training");
    const p = run.progress ?? detail?.progress;
    if (p != null) parts[0] = `${parts[0]} ${Math.round(p)}%`;
    if (t?.remaining_seconds != null) parts.push(`about ${formatDuration(t.remaining_seconds)} left`);
    else if (t?.elapsed_seconds != null) parts.push(`${formatDuration(t.elapsed_seconds)} so far`);
    return parts.join(" · ");
  }

  // ---- Request bodies ----
  const FAMILIES = [["sdxl", "SDXL"], ["sd15", "SD 1.5"], ["flux1", "FLUX.1"], ["sd35_medium", "SD 3.5 Medium"], ["sd35_large", "SD 3.5 Large"], ["anima", "Anima"], ["lumina2", "Lumina-Image 2.0"], ["hunyuan_image21", "HunyuanImage 2.1"]];
  function createBody(f) {
    const body = {name: String(f.name || "").trim(), family: f.family || "sdxl"};
    if (f.kind) body.kind = f.kind;
    if (String(f.trigger || "").trim()) body.trigger = f.trigger.trim();
    if (f.base_model) body.base_model = f.base_model;
    if (f.dataset) body.dataset = f.dataset;
    return body;
  }
  // opts.hardware holds only the settings the user changed. Without any, the body is the same as it always was.
  function startRunBody(item, opts) {
    const body = {dataset_name: item.dataset, output_name: item.output_names[0], family: item.family || "sdxl", profile: opts.profile || "regular", base_model: opts.base_model ?? item.base_model ?? ""};
    if (opts.hardware && Object.keys(opts.hardware).length) body.hardware = {...opts.hardware};
    return body;
  }
  const pickBody = (run_id, name) => ({checkpoint: {run_id, name}});
  const testBody = t => ({artifact: t.artifact, prompt: String(t.prompt || "").trim(), seed: Math.max(0, Math.floor(Number(t.seed) || 0)), strength: Math.min(2, Math.max(0, Number(t.strength)))});
  const defaultPrompt = (trigger, text) => [trigger, text].filter(Boolean).join(", ");
  const SUGGESTIONS = ["Portrait, soft window light", "Standing in a garden, golden hour", "Close-up, looking at the camera", "Walking on a city street, film grain"];
  const suggestionPrompt = (trigger, text) => defaultPrompt(trigger, text.charAt(0).toLowerCase() + text.slice(1));
  const testProblem = t => !String(t.prompt || "").trim() ? "Type a prompt." : !t.artifact ? "Pick a checkpoint." : !(Number(t.strength) >= 0 && Number(t.strength) <= 2) ? "Strength is between 0 and 2." : "";

  // The stage a new LoRA opens on.
  const landingStage = currentStage;

  // What the Train stage may start. reasons: why Start is off.
  function startBlockers(item, preflight, baseModels) {
    const out = [];
    if (!captionsDone(item)) out.push("Caption every image first.");
    if (runActive(item)) out.push("A run is active.");
    const base = (baseModels || []).find(m => m.id === item.base_model);
    if (item.base_model && base && !base.installed) out.push("The base model is not installed.");
    else if (preflight?.missing?.length) out.push(`${plural(preflight.missing.length, "model file is", "model files are")} missing. Download it in Models.`);
    return out;
  }
  // The small check cards above Start. Each one: {id, tone: ok|warn|wait, title, text}.
  function checkCards(item, preflight, baseModels, gpu, error) {
    const cards = [];
    if (error) cards.push({id: "gpu", tone: "warn", title: "Checks did not load", text: error});
    else if (!preflight) cards.push({id: "gpu", tone: "wait", title: "Checking the GPU…", text: ""});
    else {
      const conflicts = preflight.conflicts || [];
      cards.push(conflicts.length ? {id: "gpu", tone: "warn", title: "GPU is busy", text: `The run will wait. ${conflicts.join(" ")}`}
        : {id: "gpu", tone: "ok", title: "GPU is free", text: gpu?.name ? `${gpu.name}${gpu.total_mib ? ` · ${Math.round(gpu.total_mib / 1024)} GB` : ""}` : "Ready to share with ComfyUI."});
      const base = (baseModels || []).find(m => m.id === item.base_model);
      const missing = preflight.missing || [];
      const names = missing.map(m => m.model_name || m.key).filter(Boolean);
      cards.push(missing.length || (base && !base.installed)
        ? {id: "base", tone: "warn", title: "A model file is missing", text: `${names.length ? names.join(", ") : base?.label || "A required file"}. Download it in Models.`}
        : {id: "base", tone: "ok", title: "Base model is downloaded", text: base?.label || "Required model files found"});
    }
    const i = info(item);
    cards.push(captionsDone(item) ? {id: "captions", tone: "ok", title: `${i.captioned_images} of ${i.images} images captioned`, text: "Every image has a caption."}
      : {id: "captions", tone: "warn", title: "Captions are not done", text: hasImages(item) ? `${uncaptioned(item)} without a caption.` : "Add a dataset first."});
    return cards;
  }

  // ---- Advanced settings: the hardware overrides of a run (HardwareOverrides in guided_training.py) ----
  const HARDWARE = [
    {key: "train_batch_size", label: "Batch size", min: 1, max: 8, tip: "Images the GPU trains on at once. A bigger batch is faster and needs more GPU memory."},
    {key: "gradient_accumulation_steps", label: "Gradient accumulation", min: 1, max: 16, tip: "Small batches added up before each update. It acts like a bigger batch without more GPU memory."},
    {key: "network_dim", label: "Rank", min: 4, max: 128, tip: "The size of the LoRA. A higher rank can learn more detail. The file is bigger."},
    {key: "blocks_to_swap", label: "Blocks to swap", min: 0, max: 35, families: ["flux1", "hunyuan_image21"], tip: "Model blocks kept in system memory to save GPU memory. More blocks use less GPU memory and run slower."},
  ];
  const hardwareFields = family => HARDWARE.filter(f => !f.families || f.families.includes(family))
    .map(f => ({...f, max: f.key === "blocks_to_swap" && family === "hunyuan_image21" ? 18 : f.max}));
  const validNumber = (f, v) => /^\d+$/.test(String(v).trim()) && Number(v) >= f.min && Number(v) <= f.max;
  // edits: {key: text}. Only a field the user typed in can be wrong.
  function hardwareProblems(family, edits) {
    const out = {};
    for (const f of hardwareFields(family)) if (edits?.[f.key] !== undefined && !validNumber(f, edits[f.key])) out[f.key] = `Use a whole number from ${f.min} to ${f.max}.`;
    return out;
  }
  // Only a field that differs from the suggested value goes into the run.
  function hardwareBody(family, edits, suggested) {
    const out = {};
    for (const f of hardwareFields(family)) {
      const v = edits?.[f.key];
      if (v === undefined || !validNumber(f, v)) continue;
      if (suggested?.[f.key] !== undefined && Number(v) === suggested[f.key]) continue;
      out[f.key] = Number(v);
    }
    return out;
  }

  // ---- Estimate: time, cost, free disk and the trigger word (POST /api/training/estimate) ----
  const estimateBody = (item, opts) => {
    const body = startRunBody(item, opts);
    if (String(item.trigger || "").trim()) body.trigger = item.trigger.trim();
    return body;
  };
  // The answer covers every preset, so the profile is not part of the key.
  const sorted = (key, value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value;
  function estimateKey(body) { const {profile, ...rest} = body; return JSON.stringify(rest, sorted); }
  const estimateIsCurrent = (sentKey, currentKey) => sentKey === currentKey;

  const approxTime = seconds => seconds > 0 ? `~${formatDuration(seconds)}` : "";
  const approxCost = usd => usd > 0 ? `~$${usd.toFixed(2)}` : "";
  const fmtBytes = bytes => {
    if (!(bytes > 0)) return "";
    const units = ["B", "KB", "MB", "GB", "TB"], i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const v = bytes / Math.pow(1024, i);
    return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  };
  const stepsText = n => n > 0 ? `${n.toLocaleString("en-US")} steps` : "";
  // What one preset card shows. state: ok (answer fits the form) | pending | invalid | error.
  // A number shows only when the answer has it. tip: where the number comes from, or why it is missing.
  function presetView(profile, estimate, state, errorText) {
    const p = state === "ok" ? estimate?.presets?.[profile] : null;
    const time = approxTime(p?.seconds), cost = time ? approxCost(p.cost_usd) : "";
    const steps = stepsText(p?.steps);
    const detail = [cost ? `${cost} on this pod` : "", steps].filter(Boolean).join(" · ");
    if (time) return {time, detail, quiet: "", tip: [p.basis, cost ? "" : p.cost_reason].filter(Boolean).join(" ")};
    const quiet = {pending: "Estimating…", invalid: "Fix the Advanced settings first", error: "No time estimate yet"}[state] || "No time estimate yet";
    const tip = state === "error" ? (errorText || "The estimate did not load.") : state === "ok" ? (p?.reason || "") : "";
    return {time: "", detail: steps, quiet, tip};
  }
  const startLabel = (profile, view) => `Start ${profileLabel(profile)} run${view?.time ? ` · ${view.time}` : ""}`;

  // The disk card and the trigger card. estimate: the last answer, or null. error: why there is none.
  // Disk low is worked out here from the selected preset, so a preset click needs no new request.
  function estimateCards(item, estimate, error, profile) {
    const cards = [];
    const wait = (id, title) => ({id, tone: "wait", title, text: ""});
    const d = estimate?.disk, ckpt = estimate?.presets?.[profile]?.checkpoint_bytes ?? null;
    if (error) cards.push({id: "disk", tone: "warn", title: "Free space not checked", text: error});
    else if (!estimate) cards.push(wait("disk", "Checking free space…"));
    else if (d.error || d.free_bytes == null) cards.push({id: "disk", tone: "warn", title: "Free space not checked", text: d.error || "The free space did not read."});
    else if (d.block) cards.push({id: "disk", tone: "bad", title: "Not enough free disk", text: `The trainer will refuse this run. It needs ${fmtBytes(d.launch_bytes)} free; ${fmtBytes(d.free_bytes)} is free.`});
    else if (d.free_bytes < d.launch_bytes + (ckpt || 0)) cards.push({id: "disk", tone: "warn", title: "Disk is getting full", text: `${ckpt ? `About ${fmtBytes(ckpt)} for checkpoints; ` : ""}${fmtBytes(d.free_bytes)} free. The run may fill the disk.`});
    else cards.push({id: "disk", tone: "ok", title: "Disk has room", text: `${ckpt ? `About ${fmtBytes(ckpt)} for checkpoints; ` : ""}${fmtBytes(d.free_bytes)} free.`});
    const word = String(item.trigger || "").trim(), t = estimate?.trigger;
    if (!word) return cards;
    if (error) cards.push({id: "trigger", tone: "warn", title: "Captions not checked", text: error});
    else if (!estimate) cards.push(wait("trigger", "Checking captions…"));
    else if (!t) return cards;
    else if (t.error || t.captions == null) cards.push({id: "trigger", tone: "warn", title: "Captions not checked", text: t.error || "The captions did not read."});
    else if (t.captions > 0 && t.with_trigger === t.captions) cards.push({id: "trigger", tone: "ok", title: "Trigger word is in captions", word: t.trigger, text: t.starts === t.captions ? "starts every caption." : "is in every caption."});
    else {
      const n = t.captions - t.with_trigger;
      cards.push({id: "trigger", tone: "warn", title: t.captions ? `Trigger word missing in ${plural(n, "caption", "captions")}` : "No captions to check", text: t.captions ? `Add ${t.trigger} to them in Captions, or the LoRA may not learn it.` : "Caption every image first."});
    }
    return cards;
  }
  // Only the disk block and a bad Advanced field stop Start. A failed read never does.
  function estimateBlockers(estimate, problems) {
    const out = [];
    if (Object.keys(problems || {}).length) out.push("Fix the Advanced settings.");
    if (estimate?.disk?.block && !estimate.disk.error) out.push("The disk has too little free space. The trainer will refuse this run.");
    return out;
  }

  window.loraFlowLogic = {STAGES, STAGE_TITLES, PROFILES, FAMILIES, SUGGESTIONS, parseRoute, routeHash, stageStates, currentStage, defaultStage, landingStage,
    nextStep, rowProgress, captionsDone, hasImages, datasetError, uncaptioned, runActive, hasCheckpoint, testActive, checkpointLabel, sortCheckpoints, numberRuns,
    profileLabel, runStatusText, runTone, formatDuration, runProgressText, createBody, startRunBody, pickBody, testBody, defaultPrompt,
    suggestionPrompt, testProblem, startBlockers, checkCards, HARDWARE, hardwareFields, hardwareProblems, hardwareBody, estimateBody, estimateKey, estimateIsCurrent,
    approxTime, approxCost, fmtBytes, presetView, startLabel, estimateCards, estimateBlockers};
})();
