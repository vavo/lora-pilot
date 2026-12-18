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

  // "used by A, B and 122 more": the parts of one line. A part is a text or a LoRA {id, name}.
  // Users without an id are skipped. A user without a name shows as "A LoRA".
  function usedParts(list) {
    const users = (Array.isArray(list) ? list : []).filter(u => u && u.id).map(u => ({id: u.id, name: String(u.name || "").trim() || "A LoRA"}));
    const more = users.length - 2;
    if (users.length <= 2) return users.flatMap((u, i) => i ? [" and ", u] : [u]);
    return [users[0], ", ", users[1], ` and ${more} more`];
  }
  const usedText = parts => parts.map(p => typeof p === "string" ? p : p.name).join("");

  // "#loras", "#loras/new", "#loras/<id>", "#loras/<id>/<stage>", "#loras/<id>/train/compare". Anything else is the list.
  function parseRoute(hash) {
    const parts = String(hash || "").replace(/^#/, "").split("?")[0].split("/");
    if (parts[0] !== "loras") return {view: "list"};
    if (parts[1] === "new" && parts.length === 2) return {view: "new"};
    if (ID.test(parts[1] || "") && parts.length <= 4) {
      if (parts[2] && !STAGES.includes(parts[2])) return {view: "list"};
      if (parts.length === 4) return parts[2] === "train" && parts[3] === "compare" ? {view: "item", id: parts[1], stage: "train", sub: "compare"} : {view: "list"};
      return {view: "item", id: parts[1], stage: parts[2] || null};
    }
    return {view: "list"};
  }
  const routeHash = (id, stage, sub) => `#loras/${id}${stage ? `/${stage}` : ""}${stage && sub ? `/${sub}` : ""}`;

  const info = item => item.dataset_info || null;
  // dataset_info.error: the dataset list did not load. The dataset may be there; nothing says "not found".
  const datasetError = item => (item.dataset && info(item)?.error) || "";
  const hasImages = item => !!item.dataset && !!info(item) && !info(item).missing && !info(item).error && info(item).images > 0;
  const uncaptioned = item => hasImages(item) ? Math.max(0, info(item).images - info(item).captioned_images) : 0;
  // Train unlocks when every image has a caption.
  const captionsDone = item => hasImages(item) && info(item).captioned_images === info(item).images;
  const PHOTO_MIN = 10;
  // A LoRA asks for more photos only before its first run: one that has trained keeps its run and checkpoint steps.
  const hadRuns = item => runActive(item) || hasCheckpoint(item) || item.run_count > 0 || item.checkpoint_count > 0;
  const fewPhotos = item => Number.isFinite(info(item)?.images) && info(item).images < PHOTO_MIN && !hadRuns(item);
  const runActive = item => item.status === "training" || ACTIVE_RUN.includes(item.latest_run?.status);
  const hasCheckpoint = item => !!item.checkpoint && item.status !== "empty" && item.status !== "failed";
  const chosen = item => !!item.checkpoint?.chosen;
  const testActive = item => ACTIVE_TEST.includes(item.test?.status);

  // One object per stage: state is done | current | warn | todo | locked. text is the one-line status.
  // reason is why a stage is locked. todo means open to use, but not the next step.
  function stageStates(item) {
    const i = info(item);
    const out = {};
    if (builderOwns(item)) out.dataset = {state: BUILD_RUNNING.includes(item.builder.status) ? "working" : "current", text: buildStatusText(item.builder)};
    else if (item.builder?.error && !item.dataset) out.dataset = {state: "warn", text: item.builder.error};
    else if (!item.dataset) out.dataset = {state: "current", text: "No dataset yet"};
    else if (datasetError(item)) out.dataset = {state: "warn", text: datasetError(item)};
    else if (!i || i.missing) out.dataset = {state: "warn", text: "Dataset not found"};
    else if (!i.images) out.dataset = {state: "warn", text: "No images in it"};
    else if (fewPhotos(item)) out.dataset = {state: "warn", text: `${plural(i.images, "image", "images")}, add ${PHOTO_MIN - i.images}+`};
    else out.dataset = {state: "done", text: plural(i.images, "image", "images")};

    // A locked state has "to": the stage whose work unlocks it. The locked view and its button use it.
    if (!hasImages(item)) out.captions = {state: "locked", text: "Locked", reason: datasetError(item) || "Add a dataset with images first.", to: "dataset"};
    else if (fewPhotos(item)) out.captions = {state: "locked", text: "Locked", reason: `Add ${PHOTO_MIN - i.images} more ${PHOTO_MIN - i.images === 1 ? "image" : "images"} first.`, to: "dataset"};
    else if (captionsDone(item)) out.captions = {state: "done", text: `${i.captioned_images} captioned`};
    else if (i.captioned_images === 0) out.captions = {state: "current", text: "Ready to caption"};
    else out.captions = {state: "warn", text: `${uncaptioned(item)} without a caption`};

    const run = item.latest_run;
    // Too few images lock Runs too, even when every image has a caption. Same rule as Captions.
    if (hasImages(item) && fewPhotos(item)) out.train = {state: "locked", text: "Locked", reason: out.captions.reason, to: "dataset"};
    else if (!captionsDone(item) && !hasCheckpoint(item) && !runActive(item)) out.train = out.captions.state === "locked" ? {state: "locked", text: "Locked", reason: out.captions.reason, to: "dataset"} : {state: "locked", text: "Locked", reason: "Caption every image first.", to: "captions"};
    else if (runActive(item)) {
      const p = run?.progress;
      out.train = {state: "current", text: run?.status === "queued" ? "Waiting in the queue" : p != null ? `Training ${Math.round(p)}%` : "Starting training"};
    } else if (hasCheckpoint(item) && chosen(item)) out.train = {state: "done", text: "Checkpoint chosen"};
    else if (hasCheckpoint(item)) out.train = {state: "current", text: `${plural(item.checkpoint_count || 1, "checkpoint", "checkpoints")} · pick one`};
    else if (run?.status === "failed") out.train = {state: "warn", text: "Last run failed"};
    else if (run && ["stopped", "cancelled"].includes(run.status)) out.train = {state: "current", text: "Last run stopped"};
    else out.train = {state: "current", text: "Ready to start"};

    if (!hasCheckpoint(item)) out.test = {state: "locked", text: "Locked", reason: "Finish a run first.", to: "train"};
    else if (testActive(item)) out.test = {state: "current", text: "Testing…"};
    else if (item.test?.status === "succeeded") out.test = {state: "done", text: "Tested"};
    else if (item.test?.status === "failed" || item.test?.status === "unavailable") out.test = {state: "warn", text: "Last test failed"};
    else if (item.test?.status === "unreadable") out.test = {state: "warn", text: item.test.error || "The saved test did not load."};
    else out.test = {state: chosen(item) ? "current" : "todo", text: "Not tested yet"};
    // Images that are still being made hold back Captions and Runs, until the dataset is saved.
    if (builderOwns(item)) {
      out.captions = {state: "locked", text: "Locked", reason: "Finish making the images first. Then you can caption them.", to: "dataset"};
      if (!hasCheckpoint(item) && !runActive(item)) out.train = {state: "locked", text: "Locked", reason: "Finish making the images first. Then you can caption them.", to: "dataset"};
    }
    return out;
  }
  // The stage the user should work on now: the first current or warning stage, else the last.
  function currentStage(item) {
    const states = stageStates(item);
    return STAGES.find(s => ["current", "warn", "working"].includes(states[s].state)) || "test";
  }
  // The stage a LoRA page opens on when the route has none.
  const defaultStage = currentStage;

  // The one button of a list row. null when nothing is left to do or the LoRA is downloaded.
  function nextStep(item) {
    if (item.source !== "trained" || item.status === "deleting") return null;
    if (builderOwns(item)) return buildNext(item);
    if (item.builder?.error && !item.dataset) return {label: "Check the build", stage: "dataset"};
    if (datasetError(item)) return {label: "Check the dataset", stage: "dataset"};
    if (item.dataset && info(item) && !info(item).missing && !info(item).error && fewPhotos(item)) return {label: info(item).images ? `Add ${PHOTO_MIN - info(item).images} more ${PHOTO_MIN - info(item).images === 1 ? "photo" : "photos"}` : "Add photos", stage: "dataset"};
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
  // A percent from the run, 0..100. An odd value counts as no percent yet.
  const rowProgress = item => { if (!runActive(item)) return undefined; const p = item.latest_run?.progress; return typeof p === "number" && Number.isFinite(p) ? Math.max(0, Math.min(100, p)) : null; };

  // LoRAs that show on top of the list: a run that works, or images that are made. A bad answer pins nothing.
  const pinned = list => (Array.isArray(list) ? list : []).filter(i => i && i.source === "trained" && i.status !== "deleting" && (rowProgress(i) !== undefined || !!rowBuild(i)));
  // What a pinned card says. eta is "~12 min" only when the run gives remaining_seconds; nothing is invented.
  function pinInfo(item) {
    const percent = rowProgress(item);
    if (percent !== undefined) {
      const left = item.latest_run?.remaining_seconds;
      return {stage: percent == null ? "Starting training" : "Training", percent, eta: Number.isFinite(left) && left >= 1 ? `~${formatDuration(left)}` : ""};
    }
    const b = rowBuild(item);
    return {stage: b.text, percent: b.percent, eta: ""};
  }

  // ---- Checkpoint names ----
  // Guided training saves "name-step00000200.safetensors" every 200 steps; other trainers save
  // "name-000008.safetensors" per epoch. "name.safetensors" is the final file.
  const CHECKPOINT = /-(step)?(\d+)\.safetensors$/;
  // A checkpoint is an artifact {name, final} or a bare file name. The server marks the run's own output file
  // final: true, so "robot-1.safetensors" is the final file, not epoch 1. A bare name falls back to the name pattern.
  const ckName = a => String(typeof a === "object" && a !== null ? a.name : a);
  const isFinal = a => typeof a === "object" && a !== null && typeof a.final === "boolean" ? a.final : !CHECKPOINT.test(ckName(a));
  function checkpointLabel(a) {
    const m = isFinal(a) ? null : ckName(a).match(CHECKPOINT);
    return m ? `${m[1] ? "Step" : "Epoch"} ${Number(m[2])}` : "Final";
  }
  // Newest first, the final file on top: the same order as the server, which samples the last 16 of it reversed.
  function sortCheckpoints(artifacts) {
    const rank = a => { const m = isFinal(a) ? null : ckName(a).match(CHECKPOINT); return m ? Number(m[2]) : Infinity; };
    return [...artifacts].sort((a, b) => rank(b) - rank(a) || String(a.name).localeCompare(String(b.name)));
  }
  // Runs of this LoRA, oldest first, numbered from 1.
  function numberRuns(runs, outputName) {
    return runs.filter(r => r.spec?.output_name === outputName).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((r, i) => ({...r, number: i + 1}));
  }
  // ---- Finished run: checkpoint samples and the compare grid ----
  const SAMPLE_MAX = 16, CARD_MAX = 12;
  const SAMPLE_ACTIVE = ["submitting", "queued", "running"];
  // The newest run, when it succeeded and nothing is running. runs are newest first.
  const finishedRun = (runs, item) => {
    const run = (runs || [])[0];
    return run && run.status === "succeeded" && !(runs || []).some(r => ["queued", "running", "stopping"].includes(r.status)) && !runActive(item) ? run : null;
  };
  // "Took about 12 min", or "" when the run has no usable time.
  const tookText = detail => { const s = detail?.timing?.elapsed_seconds; return typeof s === "number" && Number.isFinite(s) && s >= 1 ? `Took about ${formatDuration(s)}` : ""; };
  const samplePrompts = trigger => ["portrait, soft window light", "standing in a garden", "full body, city street"].map(t => [trigger, t].filter(Boolean).join(", "));
  const sampleCheckpoints = artifacts => sortCheckpoints(artifacts).slice(0, SAMPLE_MAX);
  const sampleCount = artifacts => sampleCheckpoints(artifacts).length * 3;
  const samplesBody = trigger => ({prompts: samplePrompts(trigger), seed: 31337, strength: 0.9});
  // The three images of one checkpoint, by prompt number. A missing image is null.
  const sampleImages = (state, name, count = 3) => {
    const found = Array.isArray(state?.images) ? state.images : [];
    return Array.from({length: count}, (_, i) => found.find(m => m?.checkpoint === name && m.prompt_index === i && typeof m.url === "string") || null);
  };
  // An answer the page can draw: an object with a known string status.
  const SAMPLE_STATES = ["none", "submitting", "queued", "running", "succeeded", "failed", "unknown", "unavailable", "unreadable"];
  const samplesValid = state => !!state && typeof state === "object" && !Array.isArray(state) && SAMPLE_STATES.includes(state.status);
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


  // ---- Dataset build: images made from a description (the dataset builder job of a LoRA) ----
  // item.builder is null, {id, error}, or {id, status, phase, made, total, accepted, trial_approved}. A job has the same fields and more.
  const BUILD_RUNNING = ["preparing", "generating_reference", "generating", "checking", "pausing"];
  const BUILD_WAITING = ["reference_review", "trial_review", "review"];
  // The build owns the Dataset stage while it works or waits for you. A paused or failed one owns it only while the LoRA has no dataset.
  function builderOwns(item) {
    const b = item.builder;
    if (!b || b.error || b.status === "saved") return false;
    return BUILD_RUNNING.includes(b.status) || BUILD_WAITING.includes(b.status) || !item.dataset;
  }
  // Which page the Dataset stage shows for a job. Every status has one; an unknown one shows its message.
  function buildView(job) {
    const {status, phase} = job || {};
    switch (status) {
      case "failed": return "failed";
      case "saved": return "done";
      case "paused": return "paused";
      case "pausing": return "pausing";
      case "preparing": return "setup";
      case "generating_reference": return "takes-run";
      // A full job with no take yet is still making them. A list summary has no references field and says "pick a take".
      case "reference_review": return "references" in job && !(Array.isArray(job.references) && job.references.some(f => typeof f === "string" && f)) ? "takes-run" : "takes";
      case "trial_review": return "trial";
      case "review": return "review";
      case "generating": case "checking":
        return phase === "setup" ? "setup" : phase === "reference" ? "takes-run" : job.trial_approved === false ? "trial-run" : "making";
      default: return "unknown";
    }
  }
  const finite = v => Number.isFinite(v) ? v : null;
  // made and total from a summary or a job. null when the answer has no number: no text says "0 of 0".
  function buildNumbers(b) {
    const items = Array.isArray(b.items) ? b.items : null;
    return {made: finite(b.made) ?? (items ? items.filter(x => x && x.file).length : null), total: finite(b.total) ?? (items ? items.length : null)};
  }
  function buildStatusText(b) {
    const {made, total} = buildNumbers(b), known = made != null && total > 0;
    switch (buildView(b)) {
      case "setup": return "Setting up";
      case "takes-run": return "Making your takes";
      case "takes": return "Pick a take";
      case "trial-run": return "Making trial images";
      case "trial": return "Check 3 trial images";
      case "making": return known ? `Making ${made} of ${total}` : "Making images";
      case "pausing": return "Pausing…";
      case "paused": return known ? `Paused at ${made} of ${total}` : "Paused";
      case "review": return made != null ? `Review ${plural(made, "image", "images")}` : "Review images";
      case "failed": return "Build failed";
      case "done": return "Images saved";
      default: return "Building";
    }
  }
  function buildNext(item) {
    const b = item.builder, {made, total} = buildNumbers(b);
    const label = {setup: "Watch setup", "takes-run": "Watch your takes", takes: "Pick a take", "trial-run": "Watch the trial", trial: "Review 3 trial images", making: made != null && total > 0 ? `Making ${made} of ${total}` : "Making images",
      pausing: "Pausing…", paused: "Resume making images", review: made != null ? `Review ${plural(made, "image", "images")}` : "Review images", failed: "See what went wrong"}[buildView(b)] || "Open the build";
    // Work in progress is a quiet button; a step that waits for you is the primary one.
    return {label, stage: "dataset", quiet: BUILD_RUNNING.includes(b.status)};
  }
  // A row's bar while images are made. percent is null before the first image.
  function rowBuild(item) {
    const b = item.builder;
    if (!builderOwns(item) || !BUILD_RUNNING.includes(b.status) || b.status === "pausing") return undefined;
    const view = buildView(b), {made, total} = buildNumbers(b), limit = view === "trial-run" ? 3 : total;
    return {percent: (view === "making" || view === "trial-run") && made != null && limit > 0 ? Math.min(100, 100 * made / limit) : null, text: buildStatusText(b)};
  }
  // The list and the page poll a build that works or waits for you. A saved or user-less job needs no poll.
  // The short form of a job that a LoRA record shows (builder in GET /api/lora-library/{id}).
  const builderSummary = job => ({id: job.id, status: job.status, phase: job.phase, made: (job.items || []).filter(x => x.file).length, total: (job.items || []).length,
    accepted: job.accepted_count ?? 0, trial_approved: job.trial_approved});
  const buildRunning = item => !!item.builder && !item.builder.error && BUILD_RUNNING.includes(item.builder.status);
  // A job that is linked and not saved is read again, also after one read failed: the error heals when the job answers.
  const builderPolling = item => !!item.builder?.id && item.builder.status !== "saved";

  function buildCounts(job) {
    const items = job.items || [];
    const made = items.filter(x => x.file).length, total = items.length || job.spec?.count || 0;
    const making = job.busy_slot != null ? 1 : 0;
    return {total, made, making, left: Math.max(0, total - made - making), kept: items.filter(x => x.file && x.accepted).length};
  }
  // What Save sends: the server keeps an image when it is accepted and a check or you looked at it.
  const keptFiles = job => (job.items || []).filter(x => x.file && x.accepted && (x.review || x.user_reviewed)).map(x => x.file);
  // The three trial images to keep before the rest are made, and the ones to redo.
  const trialItems = job => (job.items || []).slice(0, 3);
  // "Looks right" keeps the trial images the check flagged, because that is your decision. It never overrides an image you excluded yourself.
  const trialToKeep = job => trialItems(job).filter(x => x.file && !x.accepted && !x.user_reviewed);
  const trialExcluded = job => trialItems(job).filter(x => x.file && !x.accepted && x.user_reviewed);
  function friendlyWarning(text) {
    const w = String(text || "");
    if (w.startsWith("Identity uncertain:")) return "The subject could not be matched with confidence. Compare it with your take before you keep it.";
    if (w.startsWith("Identity different:") || w.startsWith("Identity inconsistent:")) return "The check thinks this may be someone else. It is often wrong: compare it with your take and decide.";
    return w;
  }
  // The check said "different": a strong note on a kept image. The check is often wrong, so it never unticks.
  const checkSaysDifferent = x => x?.review?.identity === "different";
  const shotLabel = shot => { const t = String(shot || "").split(", ")[0].trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : ""; };

  // A job answer counts only for the job and the LoRA it was asked for.
  const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
  // A job answer with every list as a list and every item as an object. A broken field never throws on screen.
  function cleanJob(job) {
    if (!isObj(job)) return null;
    const items = (Array.isArray(job.items) ? job.items : []).map((x, i) => isObj(x)
      ? {...x, slot: Number.isInteger(x.slot) ? x.slot : i, warnings: Array.isArray(x.warnings) ? x.warnings.filter(w => typeof w === "string") : typeof x.warnings === "string" ? [x.warnings] : []}
      : {slot: i, warnings: []});
    return {...job, items, references: (Array.isArray(job.references) ? job.references : []).filter(f => typeof f === "string" && f),
      regenerate_slots: Array.isArray(job.regenerate_slots) ? job.regenerate_slots.filter(Number.isInteger) : [], busy_slot: Number.isInteger(job.busy_slot) ? job.busy_slot : null,
      spec: isObj(job.spec) ? job.spec : {}, message: typeof job.message === "string" ? job.message : ""};
  }
  const jobAnswerFor = (sent, job) => isObj(job) && typeof sent.jobId === "string" && sent.jobId !== "" && job.id === sent.jobId && (job.lora_id == null || job.lora_id === sent.loraId);

  // ---- Time left: from your own last images when there are some, else a typical image ----
  const TYPICAL_IMAGE_SECONDS = 240;
  const newPace = () => ({made: null, changedAt: null, samples: []});
  // One reading of a job (status, made, at in ms). A sample is the time between two readings that each saw a new image while it generated.
  function paceStep(pace, o) {
    let {changedAt, samples} = pace;
    if (o.status !== "generating") changedAt = null;
    else {
      if (changedAt != null && pace.made != null && o.made > pace.made) {
        const sec = (o.at - changedAt) / 1000 / (o.made - pace.made);
        if (sec >= 1 && sec < 3600) samples = [...samples, sec].slice(-5);
      }
      if (pace.made == null || o.made > pace.made || changedAt == null) changedAt = o.at;
    }
    return {made: o.made, changedAt, samples};
  }
  function imagePace(pace) {
    const s = [...(pace?.samples || [])].sort((a, b) => a - b);
    if (s.length >= 2) return {seconds: s[Math.floor(s.length / 2)], basis: `your last ${s.length + 1} images`};
    return {seconds: TYPICAL_IMAGE_SECONDS, basis: "a typical 4 min per image on an RTX 3090"};
  }
  // "~1 h 9 min" for this many images to go, with what the number is based on. text is "" with nothing to make.
  function buildEta(images, pace) {
    const p = imagePace(pace);
    return {text: images > 0 ? `~${formatDuration(images * p.seconds)}` : "", basis: p.basis, seconds: images * p.seconds};
  }
  // The local check of the trial images runs on the CPU: 23 s per image on a pod check (AMD EPYC, fp32). A slower CPU gets margin.
  const TYPICAL_CHECK_SECONDS = 60;
  const checkPace = job => {
    const s = job?.check?.seconds_per_image;
    return Number.isFinite(s) && s > 0 ? {seconds: s, basis: "the trial images checked so far"} : {seconds: TYPICAL_CHECK_SECONDS, basis: "a typical 1 min per image on a pod CPU"};
  };
  // "~13 min" for the checks still to run, while the job is checking. null when the answer has no usable count.
  function checkEta(job) {
    const c = job?.check;
    if (job?.status !== "checking" || !isObj(c) || !Number.isInteger(c.total) || !Number.isInteger(c.done) || c.total < 1 || c.done < 0) return null;
    const left = Math.max(0, c.total - c.done), p = checkPace(job);
    return {done: Math.min(c.done, c.total), total: c.total, text: left ? `~${formatDuration(left * p.seconds)}` : "", basis: p.basis};
  }
  // Redo of trial images: make them again, then check them again.
  function trialRedoEta(images, pace, job) {
    const make = buildEta(images, pace), check = checkPace(job);
    return {text: images > 0 ? `~${formatDuration(make.seconds + images * check.seconds)}` : "", basis: `${make.basis}, and ${check.basis} for the check`};
  }
  const staleText = (okAt, now) => okAt ? `Last update ${formatDuration((now - okAt) / 1000)} ago.` : "No update yet.";

  // ---- The job request ----
  const BUILD_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
  const countProblem = n => Number.isInteger(Number(n)) && Number(n) >= 4 && Number(n) <= 100 && String(n).trim() !== "" ? "" : "Use a whole number from 4 to 100.";
  const countNote = n => !countProblem(n) && Number(n) < PHOTO_MIN ? `Fewer than ${PHOTO_MIN} images rarely teach a LoRA well. You then add more photos before captions.` : "";
  const slugName = text => String(text || "").normalize("NFKD").replace(/[^\x00-\x7F]/g, "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "").slice(0, 60).toLowerCase();
  // The dataset name: the LoRA's output slug, then _2, _3 … while a dataset of that name exists. taken holds names without the "1_" prefix.
  function buildName(item, taken) {
    const base = BUILD_NAME.test(item.output_names?.[0] || "") ? item.output_names[0] : slugName(item.name) || "lora";
    const used = new Set(taken || []);
    let name = base, n = 2;
    while (used.has(name)) name = `${base.slice(0, 60)}_${n++}`;
    return name;
  }
  const TRIGGER_OK = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
  const buildTrigger = item => TRIGGER_OK.test(item.trigger || "") ? item.trigger : (() => { const t = String(item.name || "").replace(/[^A-Za-z0-9]/g, "").toLowerCase().replace(/^[0-9]+/, "").slice(0, 36); return t ? `${t}xp` : "subjectxp"; })();
  // A style LoRA has no "style" subject in the builder: it keeps the design like a character does.
  function buildBody(item, form, name) {
    return {name, trigger: buildTrigger(item), source: "prompt", prompt: String(form.prompt || "").trim(), count: Number(form.count),
      subject: item.kind === "person" || !item.kind ? "person" : "character", style: form.style === "illustration" ? "illustration" : "photo", lora_id: item.id};
  }
  // The server's text for a second build gets a plain reason first.
  // who: {name} of the LoRA that is making images now, when it is known.
  const buildErrorText = (text, who) => /already running/i.test(text)
    ? (who?.id === null && who.name ? `Only one build makes images at a time. ${who.name} is making its images now.`
      : who?.name ? `Only one LoRA makes images at a time. “${who.name}” is making its images now.` : `Only one LoRA makes images at a time. Another LoRA is making its images now. ${text}`) : text;
  // The trial images that can be made again: they have a file and one try left.
  const trialRedoable = job => trialItems(job).filter(x => x.file && !(x.attempts >= 3));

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
  // The Gallery path of a test image: "LoRA-Pilot/<run>/<file>" from its /proxy/comfy/view URL. "" for any other URL.
  function testImagePath(url, runId) {
    const raw = String(url || "");
    if (!raw.startsWith("/proxy/comfy/view?") || !ID.test(String(runId || ""))) return "";
    const q = new URLSearchParams(raw.slice(raw.indexOf("?") + 1));
    const file = q.get("filename") || "";
    if (q.get("type") !== "output" || q.get("subfolder") !== `LoRA-Pilot/${runId}` || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}\.(png|jpe?g|webp)$/.test(file)) return "";
    return `LoRA-Pilot/${runId}/${file}`;
  }
  // A locked Gallery answers 403 with gallery_locked: say where to unlock it.
  function gallerySaveError(text) {
    try { if (JSON.parse(text).gallery_locked === true) return "The Gallery is locked. Open the Gallery and type its password, then save again."; } catch (e) { /* plain text */ }
    try { const detail = JSON.parse(text).detail; if (typeof detail === "string") return detail; } catch (e) { /* plain text */ }
    return text || "The image was not saved.";
  }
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
  function checkCards(item, preflight, baseModels, gpu, error, pull) {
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
      const mine = base && !base.installed && pull && pull.name === base.id ? pull : null;
      cards.push(mine && ["running", "queued"].includes(mine.state)
        ? {id: "base", tone: "wait", title: "Downloading the base model…", text: `${base.label}${Number.isFinite(mine.progress_pct) ? ` · ${Math.round(mine.progress_pct)}%` : ""}`}
        : mine && mine.state === "error"
        ? {id: "base", tone: "warn", title: "The base model did not download", text: `${base.label}. ${mine.error || mine.last_line || "The download stopped."} Get it in Models.`}
        : missing.length || (base && !base.installed)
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
  const blank = v => v === undefined || String(v).trim() === "";
  const validNumber = (f, v) => /^\d+$/.test(String(v).trim()) && Number(v) >= f.min && Number(v) <= f.max;
  // edits: {key: text}. An empty field uses the preset, so only a typed value can be wrong.
  function hardwareProblems(family, edits) {
    const out = {};
    for (const f of hardwareFields(family)) if (!blank(edits?.[f.key]) && !validNumber(f, edits[f.key])) out[f.key] = `Use a whole number from ${f.min} to ${f.max}.`;
    return out;
  }
  // Every value the user typed goes into the run, also when it equals the suggestion:
  // the preset default can differ from the suggestion (TrainPilot sets the SDXL batch per preset).
  function hardwareBody(family, edits) {
    const out = {};
    for (const f of hardwareFields(family)) {
      const v = edits?.[f.key];
      if (!blank(v) && validNumber(f, v)) out[f.key] = Number(v);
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

  const approxTime = seconds => seconds > 0 ? `~${formatDuration(seconds)}` : "";
  const approxCost = usd => usd > 0 ? `~$${usd.toFixed(2)}` : "";
  const fmtBytes = bytes => {
    if (!(bytes > 0)) return "";
    const units = ["B", "KB", "MB", "GB", "TB"], i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const v = bytes / Math.pow(1024, i);
    return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  };
  // The download block of the generate form, from GET /preflight. Every number shows only when the answer has it:
  // a missing or odd field gives "not checked" or no row, never 0, NaN or $0.00.
  const DOWNLOAD_RATE = 50 * 1024 * 1024, DOWNLOAD_RATE_TEXT = "about 50 MB/s";
  const goodNum = n => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const bytesText = n => n === 0 ? "0 B" : fmtBytes(n);
  function preflightView(pf, o = {}) {
    if (!pf || !Array.isArray(pf.missing) || pf.missing.some(m => typeof m !== "string" || !m)) return {kind: "unchecked", text: "Not checked: the answer did not say which models are needed. You can still start.", rows: [], lines: []};
    const ids = pf.missing.filter((m, i, all) => all.indexOf(m) === i);
    const known = new Map((Array.isArray(pf.downloads) ? pf.downloads : []).filter(d => d && typeof d.id === "string").map(d => [d.id, d]));
    const rows = ids.map(id => { const d = known.get(id), ok = d && goodNum(d.bytes) && d.bytes > 0; return {name: typeof d?.name === "string" && d.name ? d.name : id, size: ok ? bytesText(d.bytes) : "size not checked", why: typeof d?.why === "string" ? d.why : "", bytes: ok ? d.bytes : null}; });
    const count = Number(o.count), lines = [], seconds = Number.isInteger(count) && count >= 1 && count <= 100 ? buildEta(count, o.pace) : null;
    const total = rows.length && rows.every(r => r.bytes) ? rows.reduce((sum, r) => sum + r.bytes, 0) : null;
    let dl = 0;
    if (rows.length) {
      if (total != null) {
        dl = total / DOWNLOAD_RATE;
        const free = goodNum(pf.free_bytes) ? pf.free_bytes : null, reason = typeof pf.free_error === "string" && pf.free_error ? ` ${pf.free_error}` : "";
        if (free == null) lines.push({label: "Free disk", text: `not checked.${reason}`});
        else if (free < total) lines.push({label: "Free disk", text: `${bytesText(free)} → not enough. The download needs ${bytesText(total)}. Free space in Storage first.`, tone: "bad"});
        else lines.push({label: "Free disk", text: `${bytesText(free)} before → ${bytesText(free - total)} after`});
        lines.push({label: "Download", text: `${dl >= 1 ? approxTime(dl) : "under a second"} at ${DOWNLOAD_RATE_TEXT} (a guess; your speed may differ)`});
      } else lines.push({label: "Free disk", text: "not checked. The size of a model is not known."});
    }
    if (seconds?.text) lines.push({label: `Then ${o.count} images`, text: `${seconds.text}, based on ${seconds.basis}`});
    // The cost shows only with both parts known and at least one cent; a part it leaves out is named.
    const hourly = typeof o.hourly_usd === "number" && Number.isFinite(o.hourly_usd) && o.hourly_usd >= 0.01 ? o.hourly_usd : null;
    const usd = hourly ? hourly * ((rows.length && total == null ? 0 : dl) + (seconds?.seconds || 0)) / 3600 : 0;
    const without = [rows.length && total == null ? "the download" : "", seconds ? "" : "the images"].filter(Boolean).join(" and ");
    if (usd >= 0.005) lines.push({label: "GPU cost", text: `${approxCost(usd)} on your pod at $${hourly.toFixed(2)} an hour${without ? `, without ${without}` : ""}`});
    if (!rows.length) return {kind: "ready", text: "The models for this are installed.", rows, lines};
    return {kind: "download", title: `${rows.length === 1 ? "1 download" : `${rows.length} downloads`}${total != null ? ` · ${bytesText(total)}` : ""}`, sub: "Once. Every LoRA after this reuses them. They download first when you start.", rows, lines};
  }
  // The download list while the first build sets up, from job.setup and job.setup_rate. null when the job has no usable list.
  // A row with an odd size or state gives no total and no time, never 0, NaN or a wrong sum.
  function setupView(job) {
    const list = Array.isArray(job?.setup) ? job.setup : null;
    if (!list || !list.length) return null;
    const states = ["waiting", "running", "done", "failed"];
    const rows = list.map(r => {
      const ok = r && goodNum(r.bytes) && r.bytes > 0, state = states.includes(r?.state) ? r.state : "waiting";
      const pct = state === "done" ? 100 : state === "running" && goodNum(r.pct) && r.pct <= 100 ? r.pct : 0;
      const got = ok ? r.bytes * pct / 100 : null;
      const size = state === "running" ? (ok ? `${bytesText(got)} / ${bytesText(r.bytes)}` : "size not checked") : `${ok ? bytesText(r.bytes) : "size not checked"} · ${{done: "Done", failed: "Failed", waiting: "waiting"}[state]}`;
      return {id: typeof r?.id === "string" ? r.id : "", name: typeof r?.name === "string" && r.name ? r.name : (typeof r?.id === "string" && r.id) || "A model", state, pct, size, bytes: ok ? r.bytes : null, got};
    });
    const known = rows.every(r => r.bytes != null), total = known ? rows.reduce((a, r) => a + r.bytes, 0) : null, got = known ? rows.reduce((a, r) => a + r.got, 0) : null;
    const measured = goodNum(job.setup_rate) && job.setup_rate > 0;
    const rate = measured ? job.setup_rate : DOWNLOAD_RATE, left = known ? total - got : null;
    const eta = left / rate >= 1 && !rows.some(r => r.state === "failed") ? {text: approxTime(left / rate), basis: measured ? "the download speed so far" : `${DOWNLOAD_RATE_TEXT}, a guess until the first download measures your speed`} : null;
    return {rows, total, got, pct: known && total > 0 ? Math.min(100, 100 * got / total) : null, title: known ? `${bytesText(got)} of ${bytesText(total)}` : `${plural(rows.filter(r => r.state === "done").length, "model", "models")} of ${rows.length} ready`, eta};
  }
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

  window.loraFlowLogic = {usedParts, usedText, pinned, pinInfo, cleanJob, trialRedoable, buildNumbers, builderOwns, builderSummary, buildRunning, buildView, buildStatusText, buildNext, rowBuild, builderPolling, buildCounts, keptFiles, trialItems, trialToKeep, trialExcluded, shotLabel, jobAnswerFor,
    newPace, paceStep, imagePace, buildEta, checkEta, trialRedoEta, staleText, countProblem, countNote, buildName, buildTrigger, buildBody, buildErrorText, slugName, friendlyWarning, checkSaysDifferent, BUILD_RUNNING, BUILD_WAITING, STAGES, STAGE_TITLES, PROFILES, FAMILIES, SUGGESTIONS, parseRoute, routeHash, stageStates, PHOTO_MIN, hadRuns, fewPhotos, currentStage, defaultStage, landingStage,
    nextStep, rowProgress, captionsDone, hasImages, datasetError, uncaptioned, runActive, hasCheckpoint, testActive, checkpointLabel, sortCheckpoints, numberRuns, SAMPLE_MAX, CARD_MAX, SAMPLE_ACTIVE, finishedRun, tookText, samplePrompts, sampleCheckpoints, sampleCount, samplesBody, sampleImages, samplesValid,
    profileLabel, runStatusText, runTone, formatDuration, runProgressText, createBody, startRunBody, pickBody, testBody, defaultPrompt,
    suggestionPrompt, testProblem, testImagePath, gallerySaveError, startBlockers, checkCards, HARDWARE, hardwareFields, hardwareProblems, hardwareBody, estimateBody, estimateKey,
    approxTime, approxCost, fmtBytes, preflightView, setupView, presetView, startLabel, estimateCards, estimateBlockers};
})();
