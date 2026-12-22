(() => {
  const PAGE = 30;
  let models = [], jobs = [], workflows = [], usage, loaded = false;  // usage: undefined while loading, null when it could not be read
  const selectedWorkflows = new Map();
  let reviewPlan = null, reviewOptional = [], installing = false;
  let tab = "installed", task = "all", query = "", familyFilter = "all", typeFilter = "all", sort = "rec", familyId = null, selectedKey = null, visible = PAGE;
  let storage;  // undefined while loading, null when it could not be read
  let detailsOpener = null, modelScreen = null, statusUnavailable = false, deleting = null;
  let requires = {};  // base model name -> required file names; a name that is missing means unknown
  const basePick = new Map(), gettingMissing = new Set(), missingErrors = new Map();
  const starting = new Set();
  const $ = id => document.getElementById(id);
  const families = () => window.modelFamilies;
  const members = family => models.filter(m => window.modelFamilyFor(m).id === family.id || family.components?.includes(m.name));
  const shown = m => m.label || m.name;
  const RECOMMENDED = "realvisxl-v5";
  const nameOf = name => { const model = models.find(m => m.name === name); return model ? shown(model) : name; };
  const jobFor = name => jobs.find(j => j.name === name);
  const BUSY = ["running", "queued"];

  // ---- Pure helpers (also exported for tests as window.modelsLogic) ----
  const TYPES = [["base", "Base model"], ["lora", "LoRA"], ["vae", "VAE"], ["text_encoder", "Text encoder"], ["controlnet", "ControlNet"], ["upscaler", "Upscaler"], ["other", "Other"]];
  const TYPE_OF = { checkpoint: "base", diffusers: "base", lora: "lora", vae: "vae", text_encoder: "text_encoder", controlnet: "controlnet", upscale: "upscaler", latent_upscale: "upscaler", face_restoration: "upscaler" };
  const typeKey = m => TYPE_OF[m.type] || "other";
  const typeLabel = m => TYPES.find(t => t[0] === typeKey(m))[1];
  const sizeOf = m => (m.installed ? m.size_bytes : m.expected_size_bytes) || 0;
  const BASE_DIRS = ["checkpoints", "diffusion_models"];
  // First choices for a beginner: SDXL, then FLUX and Qwen. Other image families follow, and video families (large files) come last.
  const FEATURED = ["sdxl", "flux", "qwen"];
  const FIRST_MODELS = [RECOMMENDED];
  const familiesOf = m => { const own = window.modelFamilyFor(m); return window.modelFamilies.filter(f => f.id === own.id || f.components?.includes(m.name)); };
  const taskMatches = (f, value) => value === "all" || f.task === value || (value === "editing" && f.editing) || (value === "training" && f.training);
  function matchesQuery(m, text) {
    if (!text) return true;
    const family = window.modelFamilyFor(m);
    return [m.name, m.label || "", m.source, m.subdir, typeLabel(m), family.title, family.task, family.summary, ...family.tags].some(v => String(v).toLowerCase().includes(text));
  }
  // The Add new list: filter, then sort. Sorting is stable, so ties keep the manifest order.
  function filterModels(list, o) {
    const rank = m => {
      if (FIRST_MODELS.includes(m.name)) return -1;
      const family = window.modelFamilyFor(m), i = FEATURED.indexOf(family.id);
      return i >= 0 ? i : family.task === "video" ? FEATURED.length + 1 : FEATURED.length;
    };
    const out = list.filter(m => matchesQuery(m, o.query) && (o.type === "all" || typeKey(m) === o.type) &&
      (o.family === "all" || familiesOf(m).some(f => f.id === o.family)) && (o.task === "all" || familiesOf(m).some(f => taskMatches(f, o.task))));
    const bySize = (a, b) => (sizeOf(a) || Infinity) - (sizeOf(b) || Infinity);
    if (o.sort === "small") out.sort(bySize);
    else if (o.sort === "large") out.sort((a, b) => sizeOf(b) - sizeOf(a));
    else if (o.sort === "name") out.sort((a, b) => shown(a).localeCompare(shown(b)));
    else out.sort((a, b) => rank(a) - rank(b) || (typeKey(b) === "base") - (typeKey(a) === "base"));
    return out;
  }
  // The name Generate takes for a LoRA file: its path under the loras folder. Anything else (a ".." part, an absolute path, a training adapter) gives null.
  function loraName(rel) {
    if (typeof rel !== "string" || !/\.safetensors$/.test(rel) || rel.includes("\\") || rel.startsWith("/")) return null;
    const parts = rel.split("/");
    return parts.some(p => !p || p === "." || p === "..") || parts[0] === "training_adapters" ? null : rel;
  }
  const fileLoraName = file => typeof file.path === "string" && file.path.startsWith("loras/") ? loraName(file.path.slice(6)) : null;
  const modelLoraName = (model, root) => (root = typeof root === "string" ? root.replace(/\/+$/, "") : "") && typeof model.primary_path === "string" && model.primary_path.startsWith(`${root}/loras/`) ? loraName(model.primary_path.slice(root.length + 7)) : null;
  const isLoraFile = file => { const dir = typeof file.directory === "string" ? file.directory : String(file.path).split("/")[0]; return dir === "loras" || dir.startsWith("loras/"); };
  function groupInstalled(list, files, root = "") {
    const group = { base: [], lora: [], helper: [], other: [] };
    (Array.isArray(list) ? list : []).filter(m => m && m.installed).sort((a, b) => shown(a).localeCompare(shown(b))).forEach(m => {
      const type = typeKey(m);
      group[type === "base" ? "base" : type === "lora" ? "lora" : "helper"].push(type === "lora" ? { model: m, generate: modelLoraName(m, root) } : { model: m });
    });
    (Array.isArray(files) ? files : []).filter(file => file && typeof file.path === "string").forEach(file =>
      isLoraFile(file) && !/^loras\/training_adapters\//.test(file.path) ? group.lora.push({ file, generate: fileLoraName(file) }) : group.other.push({ file }));
    return group;
  }
  // The same fact for the Models page and the Dashboard: base and helper models from the catalog, then LoRAs, then other files.
  function installedSummary(list, files, root = "") {
    const group = groupInstalled(list, files, root);
    return { models: window.modelCount(list).length, loras: group.lora.length, other: group.other.length };
  }
  // Without a readable file list the LoRA and other-file counts are unknown, so the line gives the model count only.
  function ledeText(list, usageKnown, files, root = "") {
    const sum = installedSummary(list, usageKnown ? files : [], root);
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    if (!usageKnown) return sum.models ? plural(sum.models, "model", "models") : "";
    const total = sum.models + sum.loras + sum.other;
    if (!total) return "Nothing downloaded yet. Everything starts with a base model.";
    return [plural(sum.models, "model", "models"), plural(sum.loras, "LoRA", "LoRAs"), ...(sum.other ? [plural(sum.other, "other file", "other files")] : [])].join(" · ");
  }
  // The chip after a name: a base model shows its look ("Recommended" for the first choice), a LoRA shows where it came from.
  // A LoRA file with no readable usage gets no chip, so nothing is called "Downloaded" by guess.
  function chipOf(entry) {
    const model = entry.model;
    if (model) {
      if (typeKey(model) === "lora") return { text: "Downloaded" };
      if (typeKey(model) !== "base") return { text: typeLabel(model) };
      if (model.name === RECOMMENDED) return { text: "Recommended", accent: true };
      return { text: typeof model.style === "string" && model.style ? model.style : typeLabel(model) };
    }
    if (!isLoraFile(entry.file) || !Array.isArray(entry.file.users)) return isLoraFile(entry.file) ? null : { text: fileType(entry.file) };
    const made = [...entry.file.users, ...(Array.isArray(entry.file.blockers) ? entry.file.blockers : [])].some(u => u?.kind === "training_run" || u?.kind === "active_run");
    return { text: made ? "Trained here" : "Downloaded" };
  }
  const LINES = { vae: f => `Turns the model's result into a picture you can see. For ${f}.`, text_encoder: f => `Reads your prompt for ${f}.`,
    controlnet: () => "Lets a reference image steer the pose, outline or depth.", upscaler: () => "Makes a finished image bigger and sharper.", lora: f => `A small add-on for ${f} models.` };
  function describe(model) {
    if (typeof model.description === "string" && model.description) return model.description;
    const family = window.modelFamilyFor(model).title;
    return LINES[typeKey(model)]?.(family) || family;
  }
  const andList = a => a.length > 1 ? `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}` : a[0] || "";
  const lower = text => text.charAt(0).toLowerCase() + text.slice(1);
  function splitUsers(users) {
    const used = [], extra = [], needed = [];
    users.forEach(u => {
      if (u.kind === "base_model") { needed.push(u.label); return; }
      const trained = /^(.*) was trained on it$/.exec(u.label);
      if (u.kind === "family") used.push(u.label);
      else if (u.kind === "feature") used.push(lower(u.label));
      else if (u.kind === "workflow") used.push(u.label.replace(/ requires it$/, ""));
      else if (u.kind === "training_run" && trained) used.push(trained[1]);
      else extra.push(u.label);
    });
    return { used, extra, needed };
  }
  function usedByLine(item) {
    if (!item) return "Not used by anything we know of";
    const { used, extra, needed } = splitUsers(Array.isArray(item.users) ? item.users : []);
    const shown = used.length > 3 ? [...used.slice(0, 3), `${used.length - 3} more`] : used;
    const parts = [...(shown.length ? [`Used by ${andList(shown)}`] : []), ...(needed.length ? [`Needed by ${andList(needed)}`] : []), ...extra];
    return parts.join(". ") || "Not used by anything we know of";
  }
  const ADVICE = { active_run: "Cancel it or wait.", comfy_job: "Wait for it to finish or cancel it in ComfyUI.", download: "Wait for the download to finish." };
  // What the delete dialog says: one object, so a test can read it without a page.
  function deletePlan(target, ctx) {
    const model = target.kind === "model" ? ctx.models.find(m => m.name === target.value) : null;
    const file = target.kind === "file" ? (ctx.usage?.files || []).find(f => f.path === target.value) || null : null;
    const item = ctx.usage ? (model ? ctx.usage.models?.[model.name] : file) || { users: [], blockers: [] } : null;
    const name = model ? shown(model) : file ? file.name : target.value;
    const size = model ? model.size_bytes : file?.size_bytes || 0;
    const users = [], notes = [];
    if (item) {
      const family = item.users.filter(u => u.kind === "family").map(u => u.label);
      if (family.length) users.push(`Required by ${andList(family)}`);
      const needed = item.users.filter(u => u.kind === "base_model").map(u => u.label);
      if (needed.length) users.push(`Needed by ${andList(needed)}`);
      item.users.filter(u => u.kind !== "family" && u.kind !== "base_model").forEach(u => users.push(
        u.kind === "feature" ? `Used for ${lower(u.label)}` :
        u.kind === "shared_file" ? `Another catalog entry uses the same file: ${u.label.replace(/^Same file as /, "")}` : u.label));
      if (!users.length && !item.blockers.length) notes.push("Nothing we know of uses this file.");
    } else notes.push("We could not check what uses this file. Delete it only if you are sure.");
    const bases = ctx.models.filter(m => m.installed && typeKey(m) === "base").length +
      (ctx.usage?.files || []).filter(isBaseFile).length;
    if ((model && typeKey(model) === "base" && model.installed || file && isBaseFile(file)) && bases === 1) notes.push("It is your only base model, so Generate will ask for one again.");
    const blockers = (item?.blockers || []).map(b => `${b.label} ${ADVICE[b.kind] || "Wait, then delete."}`);
    // The server refuses the delete when it cannot read the ComfyUI queue, so this is a blocker.
    if (ctx.usage && !ctx.usage.comfy_checked) blockers.push("ComfyUI queue could not be checked, so a running image job may use this file. Try again, or stop ComfyUI in Services, then delete.");
    return { title: `Delete "${name}"?`, name, size, users, blockers, notes, canDelete: !!(model || file) && !blockers.length };
  }
  function errorText(error) {
    const text = String(error?.message || error);
    try { const detail = JSON.parse(text).detail; if (typeof detail === "string") return detail; if (Array.isArray(detail)) return detail.map(d => d.msg || d).join(" "); } catch (e) { /* plain text */ }
    return text;
  }
  // A path with one part is a file in the models root: it has no folder, so its type is "Other" on purpose.
  const fileDir = file => file.path.includes("/") ? file.path.split("/")[0] : "";
  const fileType = file => DIR_TYPE[fileDir(file)] || "Other";
  const isBaseFile = file => BASE_DIRS.includes(fileDir(file));
  const otherNote = u => u?.truncated ? "Only the first 2000 unknown files are listed." : "";
  // Details is keyed by the model name, like every other row action; the family travels in its own field.
  const detailsAction = model => ({ value: model.name, family: window.modelFamilyFor(model).id });
  // A job that is queued or running is "last known" only while the status poll is failing: show no frozen bar.
  function downloadView(job, starting, stale) {
    const busy = !!starting || BUSY.includes(job?.state);
    return { busy, label: starting ? "Starting…" : job?.state === "queued" ? "Queued…" : "Downloading…",
      showBar: busy && !!job && !stale, last: busy && !!job && stale ? `Last known: ${job.state === "queued" ? "queued" : "downloading"}` : "" };
  }
  // The files a base model needs, each with its own state, and the one action that gets all that is missing.
  // A file is "downloading" while a job runs or starts, and is then not counted again.
  function requiredView(baseName, table, list, jobList, startingNames, stale) {
    const names = table?.[baseName];
    if (!names) return null;
    const item = (name, isBase) => {
      const model = list.find(m => m.name === name), job = jobList.find(j => j.name === name);
      const view = downloadView(job, startingNames.has(name), stale);
      const state = model?.installed ? "installed" : view.busy ? "downloading" : job?.state === "error" ? "failed" : "missing";
      return { name, label: model ? shown(model) : name, isBase, state, size: model ? sizeOf(model) : 0, last: view.last, wait: view.label.replace("…", ""),
        pct: state === "downloading" && view.showBar && typeof job.progress_pct === "number" ? Math.round(Math.max(0, Math.min(100, job.progress_pct))) : null,
        error: state === "failed" ? job.error || job.last_line || "Download failed. Get it again when ready." : "" };
    };
    const items = [item(baseName, true), ...names.map(n => item(n, false))];
    const todo = items.filter(i => i.state === "missing" || i.state === "failed");
    const files = todo.filter(i => !i.isBase).length, baseTodo = todo.some(i => i.isBase);
    const bytes = todo.reduce((sum, i) => sum + i.size, 0), busy = items.some(i => i.state === "downloading");
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const tail = bytes ? ` · ${modelBytes(bytes)}` : "";
    const label = baseTodo ? (files ? `Get ${items[0].label} and ${plural(files, "required file")}${tail}` : `Get ${items[0].label}${tail}`) :
      todo.length ? `Get ${plural(todo.length, "missing file")}${tail}` : busy ? "Downloading…" : "";
    return { items, count: todo.length, bytes, label, busy, empty: names.length === 0, complete: !todo.length && !busy };
  }
  // How many required files of a base model are not installed (for the pill on the Installed tab).
  const missingFileCount = (baseName, table, list) => (table?.[baseName] || []).filter(n => !list.find(m => m.name === n)?.installed).length;
  // Default base model of a family detail: the one clicked, else the first installed, else the first.
  function pickBase(bases, picked, clicked) {
    const names = bases.map(m => m.name);
    return [picked, clicked].find(n => names.includes(n)) || bases.find(m => m.installed)?.name || names[0];
  }
  // Where the page opens. Coming back from Settings keeps the tab, the family and the filters.
  function startState(returning, prev, hash, pendingDownloads) {
    if (pendingDownloads) return { tab: "installed", familyId: null, selectedKey: null, keep: false };
    if (returning) return { tab: prev.tab, familyId: prev.familyId, selectedKey: prev.selectedKey, keep: true };
    return { tab: /^#models\/add\b/.test(hash) ? "add" : "installed", familyId: null, selectedKey: null, keep: false };
  }
  // The Disk card from GET /api/storage. null means "not checked": a failed read, or a missing total or free number. Never 0 GB.
  function diskView(storage) {
    const d = storage?.disk, num = v => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
    const total = num(d?.total), free = num(d?.free);
    if (!total || free == null || free > total || !Array.isArray(storage.categories)) return null;
    const parts = storage.categories.filter(c => c && ["Models", "Datasets", "Outputs"].includes(c.name));
    if (parts.length !== 3 || parts.some(c => num(c.size_bytes) == null)) return null;  // a part not read: no wrong split
    const sum = names => parts.filter(c => names.includes(c.name)).reduce((n, c) => n + c.size_bytes, 0);
    const used = total - free, models = Math.min(sum(["Models"]), used), mine = Math.min(sum(["Datasets", "Outputs"]), used - models);
    const pct = n => Math.round(1000 * n / total) / 10;
    const note = d.estimated === true ? (typeof d.note === "string" && d.note ? d.note : "The total is an estimate.") : "";
    return { total, free, estimated: d.estimated === true, note, models, mine, system: used - models - mine, pct: { models: pct(models), mine: pct(mine), system: pct(used - models - mine) } };
  }
  window.modelsLogic = { loraName, chipOf, describe, diskView, modelBytes, addGetClass: m => m.name === RECOMMENDED ? "btn primary" : "btn", shown, fileType, otherNote, detailsAction, downloadView, requiredView, missingFileCount, pickBase, startState, typeKey, filterModels, groupInstalled, installedSummary, ledeText, focusAction, usedByLine, deletePlan, errorText, PAGE };

  function modelBytes(bytes) {
    if (!(bytes >= 1)) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let index = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
    if (index < 4 && Number((bytes / 1024 ** index).toFixed(index ? 1 : 0)) >= 1024) index += 1;
    return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function button(label, action, value, className = "btn ghost") {
    const node = element("button", className, label);
    node.type = "button";
    node.dataset.modelAction = action;
    node.dataset.modelValue = value;
    return node;
  }
  function link(label, url) {
    const node = element("a", "models-text-button", label);
    const safe = window.sanitizeHttpUrl(url);
    if (safe) { node.href = safe; node.target = "_blank"; node.rel = "noopener noreferrer"; }
    return node;
  }
  function message(text, error = false) {
    const node = $("models-message");
    if (!node) return;
    node.className = error ? "models-error" : "models-note";
    node.textContent = text;
  }
  function workflowFor(family) {
    return workflows.find(w => w.id === (selectedWorkflows.get(family.id) || family.workflow?.replace(".json", "")));
  }
  function requirements(family) {
    return (workflowFor(family)?.files || []).map(file => ({
      ...file,
      model: models.find(m => m.kind === "hf_file" && m.subdir === file.directory && m.source === file.url.replace("https://huggingface.co/", "").replace("/resolve/main/", ":")),
    }));
  }
  function badge(label, state) { return element("span", `models-badge models-badge--${state}`, label); }
  function icon(section = "models") {
    const node = document.querySelector(`.nav [data-section="${section}"] .nav-icon`).cloneNode(true);
    node.className = "models-icon";
    return node;
  }
  function chevron() {
    const node = $("sidebar-compact-toggle").querySelector("svg").cloneNode(true);
    node.classList.add("models-chevron");
    node.setAttribute("aria-hidden", "true");
    return node;
  }
  function progress(job) {
    const bar = element("progress", "models-progress");
    bar.max = 100;
    bar.setAttribute("aria-label", `Download progress for ${job.label || nameOf(job.name)}`);
    if (typeof job.progress_pct === "number") bar.value = Math.max(0, Math.min(100, job.progress_pct));
    return bar;
  }
  function fileRow(model) {
    const row = element("div", "models-file-row");
    const info = element("div", "models-file-info");
    info.append(element("strong", "", shown(model)));
    const size = model.installed ? model.size_bytes : model.expected_size_bytes;
    info.append(element("small", "", `${model.type.replaceAll("_", " ")} · ${size ? `${model.installed ? "" : "Estimated "}${modelBytes(size)}` : "Size unknown"} · ${model.installed ? "Installed" : "Not installed"}`));
    const details = element("details");
    details.dataset.modelDetails = model.name;
    details.append(element("summary", "", "File details"));
    details.append(element("code", "models-path", model.primary_path || model.target_path));
    details.append(link("View source", model.info_url));
    if (model.installed) details.append(button("Copy path", "copy", model.name, "models-text-button"));
    info.append(details);
    const actions = element("div", "models-file-actions");
    const job = jobFor(model.name);
    const view = downloadView(job, starting.has(model.name), statusUnavailable);
    if (view.busy) {
      const pending = button(view.label, "download", model.name);
      pending.disabled = true;
      actions.append(pending);
      if (view.showBar) info.append(progress(job));
      if (view.last) info.append(element("small", "", view.last));
    } else if (model.installed) {
      actions.append(button("Delete…", "delete", model.name));
    } else {
      actions.append(button(job?.state === "error" ? "Retry download" : "Download", "download", model.name, "btn primary"));
    }
    if (job?.state === "error") info.append(taskError(job.error || job.last_line || "Download failed. Retry when ready."));
    row.append(info, actions);
    return row;
  }
  const TRASH = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
  const DIR_TYPE = { checkpoints: "Base model", diffusion_models: "Base model", loras: "LoRA", vae: "VAE", text_encoders: "Text encoder", controlnet: "ControlNet", upscale_models: "Upscaler" };
  // The same files groupInstalled lists, so the count and the rows agree.
  const usageFiles = () => (Array.isArray(usage?.files) ? usage.files : []).filter(file => file && typeof file.path === "string");
  const installedCount = () => models.filter(m => m.installed).length + usageFiles().length;
  const pill = (label, className = "") => element("span", `pill ${className}`.trim(), label);
  function iconButton(label, action, value) {
    const node = button("", action, value, "models-icon-button");
    node.innerHTML = TRASH;
    node.setAttribute("aria-label", label);
    node.title = label;
    return node;
  }
  function tip(id, label, text) {
    const wrap = element("span", "tipw"), trigger = element("button", "tip"), body = element("span", "tipp", text);
    trigger.type = "button"; trigger.setAttribute("aria-label", `About ${label}`); trigger.setAttribute("aria-describedby", id);
    body.id = id; body.setAttribute("role", "tooltip");
    wrap.append(trigger, body);
    return wrap;
  }
  function modelsRoot() {
    const first = models.find(m => m.target_path && m.subdir && m.target_path.endsWith(`/${m.subdir}`));
    return first ? first.target_path.slice(0, -first.subdir.length - 1) : "";
  }
  function installedRow(entry) {
    const model = entry.model, file = entry.file;
    const row = element("li", "models-row");
    const info = element("div", "models-row-info"), title = element("div", "models-row-name");
    const key = model ? model.name : file.path;
    const chip = chipOf(entry);
    title.append(element("strong", "", model ? shown(model) : file.name));
    if (chip) title.append(pill(chip.text, chip.accent ? "models-pill-accent" : ""));
    const lacking = model && typeKey(model) === "base" ? missingFileCount(model.name, requires, models) : 0;
    if (lacking) { const miss = button(`Missing ${lacking} file${lacking === 1 ? "" : "s"}`, "missing", model.name, "pill models-pill-missing"); miss.title = "Show the files this model needs"; title.append(miss); }
    const facts = [];
    if (model) facts.push(describe(model));
    else facts.push(file.path);
    facts.push(modelBytes(model ? model.size_bytes : file.size_bytes));
    if (file?.modified) facts.push(`Added ${new Date(file.modified * 1000).toLocaleDateString()}`);
    const item = model ? usage?.models?.[model.name] || { users: [], blockers: [] } : file;
    const used = element("div", "models-row-used", usage === undefined ? "Checking what uses this file…" : usage ? usedByLine(item) : "What uses this file is not known right now");
    info.append(title, element("div", "models-row-facts", facts.join(" · ")), used);
    const actions = element("div", "models-row-actions");
    if (model) { const d = detailsAction(model), details = button("Details", "details", d.value, "models-link"); details.dataset.modelFamily = d.family; actions.append(details); }
    if (entry.generate) { const gen = button("Generate", "generate", entry.generate, "btn"); gen.setAttribute("aria-label", `Generate with ${shown(model || file)}`); actions.append(gen); }
    actions.append(button("Copy path", "copy", key, "models-link"), iconButton(`Delete ${model ? shown(model) : file.name}`, model ? "delete" : "delete-file", key));
    row.append(info, actions);
    return row;
  }
  function group(title, hint, tipText, entries, id, note = "", hintLink = null) {
    const section = element("section", "models-group");
    const head = element("div", "models-group-head"), heading = element("h2", "", title);
    heading.append(tip(`models-tip-${id}`, title, tipText));
    const hintNode = element("span", "models-group-hint", hintLink ? `${entries.length} file${entries.length === 1 ? "" : "s"} · ${hint} ` : `${hint} · ${entries.length}`);
    if (hintLink) { const a = element("a", "models-text-button", hintLink); a.href = "#loras"; a.dataset.openSection = "loras"; hintNode.append(a); }
    head.append(heading, hintNode);
    const list = element("ul", "models-rows");
    entries.forEach(entry => list.append(installedRow(entry)));
    section.append(head, list);
    if (note) section.append(element("p", "models-note", note));
    return section;
  }
  function visibleJobs() { return jobs.filter(j => BUSY.includes(j.state) || j.state === "error"); }
  function renderDownloads(container) {
    const list = visibleJobs();
    if (!list.length) return;
    const card = element("section", `models-downloads card${statusUnavailable ? " is-stale" : ""}`);
    card.setAttribute("aria-label", "Downloads");
    const head = element("div", "models-group-head");
    head.append(element("h2", "", "Downloads"));
    if (statusUnavailable) head.append(element("span", "models-stale", "Out of date. Retrying…"));
    card.append(head);
    const labels = { queued: "Queued", running: "Downloading", error: "Download failed" };
    list.forEach(job => {
      const row = element("div", "models-job");
      const info = element("div", "models-file-info");
      info.append(element("strong", "", nameOf(job.name)), element("small", "", statusUnavailable && job.state !== "error" ? "Last known: " + labels[job.state].toLowerCase() : labels[job.state]));
      if (BUSY.includes(job.state) && !statusUnavailable) info.append(progress(job));
      if (job.state === "error") info.append(taskError(job.error || job.last_line || "Download failed. Retry when ready."));
      row.append(info);
      if (job.state === "error" && models.some(m => m.name === job.name)) row.append(button("Retry", "download", job.name, "btn"));
      card.append(row);
    });
    container.append(card);
  }
  function renderDisk(container) {
    const view = storage === undefined ? undefined : diskView(storage);
    if (view === undefined) return;
    const card = element("section", "card models-disk");
    const head = element("div", "models-disk-head");
    head.append(element("strong", "", "Disk"), element("span", "models-note", view ? `${view.estimated ? "~" : ""}${modelBytes(view.free)} free of ${view.estimated ? "~" : ""}${modelBytes(view.total)}` : "Disk not checked"));
    card.append(head);
    if (view) {
      const bar = element("div", "models-disk-bar");
      bar.setAttribute("role", "img"); bar.setAttribute("aria-label", "Disk use");
      for (const key of ["models", "mine", "system"]) { const part = element("i", `models-disk-${key}`); part.style.width = `${view.pct[key]}%`; bar.append(part); }
      const legend = element("div", "models-disk-legend");
      [["models", "Models", view.models], ["mine", "Your files (datasets, outputs)", view.mine], ["system", "System and other", view.system]].forEach(([key, label, bytes]) => {
        const item = element("span", "", ""); item.append(element("i", `models-disk-${key}`), `${label} ${modelBytes(bytes)}`); legend.append(item);
      });
      card.append(bar, legend);
      if (view.note) card.append(element("p", "models-note", view.note));
    }
    container.append(card);
  }
  function renderInstalled(container) {
    renderDisk(container);
    const files = usageFiles();
    const groups = groupInstalled(models, files, modelsRoot());
    const none = !installedCount();
    if (none && !visibleJobs().length) {
      const target = models.find(m => m.name === RECOMMENDED);
      const hero = element("section", "models-hero card");
      hero.append(element("span", "models-eyebrow", "Start here"), element("h2", "", "Get your first base model"),
        element("p", "", "A base model is what draws every picture. A LoRA is trained on one. Get one now and you can make images in minutes."));
      const row = element("div", "models-hero-actions");
      if (target) row.append(button(`Get ${shown(target)} · ${modelBytes(sizeOf(target))}`, "download", target.name, "btn primary"));
      row.append(element("span", "models-note", "You can leave this page while it downloads."));
      hero.append(row);
      container.append(hero);
      const others = ["sdxl-base", "juggernaut-xl-v9", "sd15-base"].map(n => models.find(m => m.name === n)).filter(Boolean);
      if (others.length) {
        const section = element("section", "models-group");
        section.append(element("div", "models-group-head", ""));
        section.firstChild.append(element("h2", "", "Or pick another"));
        const cards = element("div", "models-cards");
        others.forEach(m => {
          const card = element("div", "card models-card");
          card.append(element("strong", "", shown(m)), element("small", "", m.description || window.modelFamilyFor(m).summary), element("small", "", modelBytes(sizeOf(m))), button("Get this model", "download", m.name, "btn"));
          cards.append(card);
        });
        section.append(cards);
        container.append(section);
      }
    }
    if (groups.base.length) container.append(group("Base models", "What draws the picture", "A base model is what draws the picture. A LoRA only works with base models of the same family.", groups.base, "base"));
    if (groups.lora.length) container.append(group("LoRAs", "make new ones in", "A LoRA is a small add-on that teaches a base model one subject or look.", groups.lora, "lora", "", "Training"));
    if (groups.helper.length) container.append(group("Helper files and add-ons", "VAEs, text encoders, ControlNets and upscalers", "Helper files are parts that a base model or a workflow needs. Delete one only if you do not use the models that need it.", groups.helper, "helper"));
    if (groups.other.length) container.append(group("Other files", "Not in the catalog", "These files are on the disk but no catalog entry owns them. Nothing here is downloaded again for you.", groups.other, "other", otherNote(usage)));
    const cta = element("section", "models-cta card");
    const copy = element("div");
    copy.append(element("strong", "", "Looking for something else?"), element("p", "models-note", `${models.length} models are ready to get: base models, LoRAs, VAEs, ControlNets and upscalers.`));
    cta.append(copy, button("Add new models", "tab", "add", "btn"));
    container.append(cta);
  }
  function addRow(m) {
    const row = element("li", "models-row");
    const info = element("div", "models-row-info"), title = element("div", "models-row-name");
    const name = button(shown(m), "select", m.name, "models-name-button");
    name.setAttribute("aria-pressed", String(selectedKey === m.name));
    name.setAttribute("aria-controls", "models-detail");
    title.append(name, pill(typeLabel(m), typeKey(m) === "base" ? "ok" : ""));
    if (m.name === RECOMMENDED) title.append(pill("Recommended", "ok"));
    const family = window.modelFamilyFor(m);
    info.append(title, element("div", "models-row-facts", m.description || `${family.title} · ${family.summary}`));
    const job = jobFor(m.name);
    const view = downloadView(job, starting.has(m.name), statusUnavailable), busy = view.busy;
    if (view.showBar) info.append(progress(job));
    if (view.last) info.append(element("div", "models-row-used", view.last));
    if (job?.state === "error") info.append(element("div", "models-row-used", "Download failed. Retry when ready."));
    const size = sizeOf(m);
    const side = element("div", "models-row-side");
    side.append(element("span", "models-size", size ? modelBytes(size) : "Size unknown"));
    const actions = element("div", "models-row-actions");
    if (m.installed) actions.append(pill("Installed", "ok"));
    else if (busy) { const pending = button(view.label, "download", m.name, "btn"); pending.disabled = true; actions.append(pending); }
    else actions.append(button(job?.state === "error" ? "Retry" : "Get", "download", m.name, window.modelsLogic.addGetClass(m)));
    side.append(actions);
    row.append(info, side);
    return row;
  }
  const filtersOn = () => !!query || typeFilter !== "all" || task !== "all" || familyFilter !== "all";
  function renderAdd(container) {
    const list = filterModels(models, { query, type: typeFilter, family: familyFilter, task, sort });
    const shown = list.slice(0, visible);
    $("models-count").textContent = list.length ? `Showing ${shown.length} of ${list.length} models${list.length < models.length ? ` · ${models.length} in all` : ""}` : "No models match";
    $("models-clear").hidden = !filtersOn();
    if (task === "training") container.append(element("p", "models-note", "Choose a variant your trainer supports."));
    if (!list.length) {
      const empty = element("div", "models-empty");
      empty.append(element("p", "", "No models match. Try fewer filters or another word."), button("Clear filters", "clear", "", "btn"));
      container.append(empty);
      return;
    }
    const ul = element("ul", "models-rows card");
    shown.forEach(m => ul.append(addRow(m)));
    container.append(ul);
    if (shown.length < list.length) container.append(button(`Show ${Math.min(PAGE, list.length - shown.length)} more`, "more", "", "btn models-more"));
  }
  function setTab(next, focus) {
    if (next !== tab) { familyId = null; selectedKey = null; detailsOpener = null; }
    tab = next;
    window.history?.replaceState(null, "", tab === "add" ? "#models/add" : "#models");
    render();
    if (focus) document.querySelector(`[data-model-tab="${tab}"]`)?.focus();
  }
  // Put focus on the button for an action. With the drawer open over a list, the same model has buttons in both: look in the place the focus came from first.
  function focusAction(want, drawerFirst) {
    const scopes = [$("models-detail"), $("models-content")];
    if (!drawerFirst) scopes.reverse();
    for (const scope of scopes) {
      const target = Array.from(scope.querySelectorAll("[data-model-action]")).find(b => b.dataset.modelAction === want.action && b.dataset.modelValue === want.value);
      if (target) { target.focus({ preventScroll: true }); return true; }
    }
    return false;
  }
  function render() {
    if (!$("models-page")) return;
    const expanded = new Map(Array.from(document.querySelectorAll("details[data-model-details]")).map(d => [d.dataset.modelDetails, d.open]));
    const active = document.activeElement;
    const focus = active?.dataset?.modelAction ? { action: active.dataset.modelAction, value: active.dataset.modelValue, inDrawer: !!active.closest("#models-detail") } : null;
    const adding = tab === "add";
    document.querySelectorAll("[data-model-tab]").forEach(b => {
      const on = b.dataset.modelTab === tab;
      b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
    });
    $("models-tab-installed-count").textContent = loaded && usage ? String(installedSummary(models, usageFiles(), modelsRoot()).models) : "";
    $("models-tab-add-count").textContent = loaded ? String(models.length) : "";
    $("models-panel").setAttribute("aria-labelledby", `models-tab-${tab}`);
    $("models-controls").hidden = !adding;
    $("models-lede").textContent = !loaded ? "" : ledeText(models, !!usage, usageFiles(), modelsRoot());
    document.querySelectorAll("[data-type-chip]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.typeChip === typeFilter)));
    const downloads = $("models-downloads"), content = $("models-content");
    downloads.replaceChildren(); content.replaceChildren();
    if (!adding && loaded) renderDownloads(downloads);
    if (loaded) (adding ? renderAdd : renderInstalled)(content);
    const showDetail = !!familyId && models.length > 0;
    $("models-workspace").classList.toggle("models-workspace--detail", showDetail);
    $("models-detail").hidden = !showDetail;
    if (showDetail) renderDetail();
    document.querySelectorAll("details[data-model-details]").forEach(d => { if (expanded.has(d.dataset.modelDetails)) d.open = expanded.get(d.dataset.modelDetails); });
    if (focus) {
      focusAction(focus, focus.inDrawer);
    }
  }
  // ---- Delete dialog ----
  function renderDelete() {
    const dialog = $("models-delete-dialog"), body = $("models-delete-body");
    if (!deleting) return;
    const plan = deletePlan({ kind: deleting.kind, value: deleting.value }, { models, usage: deleting.usage });
    const again = dialog.contains(document.activeElement) ? document.activeElement.dataset?.modelAction : null;
    $("models-delete-title").textContent = plan.title;
    const parts = [];
    if (deleting.checking) parts.push(element("p", "models-note", "Checking what uses this file…"));
    else {
      parts.push(element("p", "", deleting.kind === "model"
        ? `This frees ${modelBytes(plan.size)}. You can download it again later.`
        : `This frees ${modelBytes(plan.size)}. No catalog entry owns this file, so you cannot download it again from here.`));
      if (plan.blockers.length) {
        const warn = element("div", "models-warn");
        warn.setAttribute("role", "alert");
        warn.append(element("strong", "", "You cannot delete this yet"));
        plan.blockers.forEach(text => warn.append(element("p", "", text)));
        parts.push(warn);
      }
      if (plan.users.length) {
        const users = element("ul", "models-users");
        plan.users.forEach(text => users.append(element("li", "", text)));
        parts.push(element("h4", "", "What uses it"), users);
      }
      plan.notes.forEach(text => parts.push(element("p", "models-note", text)));
    }
    if (deleting.error) { const err = element("p", "models-error", deleting.error); err.setAttribute("role", "alert"); parts.push(err); }
    const actions = element("div", "models-dialog-actions");
    const cancel = button("Cancel", "close-delete", "", "btn");
    const go = button(deleting.busy ? "Deleting…" : deleting.kind === "model" ? "Delete model" : "Delete file", "confirm-delete", "", "btn danger");
    go.disabled = deleting.checking || deleting.busy || !plan.canDelete;
    actions.append(cancel, go);
    body.replaceChildren(...parts, actions);
    if (!dialog.open) dialog.showModal();
    // The body was rebuilt: put focus back on the same action, or on Cancel.
    (again && !go.disabled || again === "close-delete" ? Array.from(actions.children).find(b => b.dataset.modelAction === again) : null)?.focus();
  }
  async function openDelete(kind, value, from) {
    const screen = modelScreen;
    // The dialog reads usage on its own, so a page refresh cannot hand it old or empty usage.
    const current = deleting = { kind, value, checking: true, busy: false, error: "", usage: undefined, opener: { action: kind === "model" ? "delete" : "delete-file", value, inDrawer: !!from?.closest("#models-detail") } };
    renderDelete();
    const next = await fetchUsage(screen, "delete-usage");
    if (!screen.active || deleting !== current) return;
    current.usage = next === undefined ? null : next;
    current.checking = false;
    renderDelete();
    $("models-delete-body").querySelector("[data-model-action=close-delete]")?.focus();
  }
  function closeDelete() {
    const dialog = $("models-delete-dialog");
    if (dialog?.open) dialog.close();
  }
  function afterDeleteClosed() {
    const opener = deleting?.opener;
    deleting = null;
    if (!$("models-page")) return;
    if (!opener) { $("models-title").focus({ preventScroll: true }); return; }
    if (!focusAction(opener, opener.inDrawer)) $("models-title").focus({ preventScroll: true });
  }
  async function confirmDelete() {
    const screen = modelScreen, current = deleting;
    if (!current || current.busy || current.checking) return;
    current.busy = true; current.error = ""; renderDelete();
    const plan = deletePlan({ kind: current.kind, value: current.value }, { models, usage: current.usage });
    try {
      if (current.kind === "model") await screen.json(`/api/models/${encodeURIComponent(current.value)}/delete`, { method: "POST" });
      else await screen.json("/api/models/files/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: current.value }) });
    } catch (error) {
      if (!screen.active || deleting !== current) return;
      current.busy = false; current.error = errorText(error);
      renderDelete();
      const next = await fetchUsage(screen, "delete-usage");
      if (screen.active && deleting === current && next !== undefined) { current.usage = next; renderDelete(); }
      return;
    }
    if (!screen.active) return;
    current.opener = null;  // the row is gone: focus goes to the page title
    closeDelete();
    message(`Deleted ${plan.name}.`);
    await refresh();
  }
  // Resolves to the usage, null when it could not be read (the API is missing or failed), or undefined when a newer read replaced this one.
  async function fetchUsage(screen, key) {
    const read = screen.latest(key);
    try { const next = await read.json("/api/models/usage"); return read.active ? next : undefined; }
    catch (error) { return read.active ? null : undefined; }
  }
  async function loadUsage(screen) {
    const next = await fetchUsage(screen, "usage");
    if (next !== undefined && screen.active) usage = next;
  }
  function renderDetail() {
    const family = families().find(f => f.id === familyId);
    if (!family) return;
    $("models-detail-title").textContent = family.title;
    $("models-detail-subtitle").textContent = family.tags.join(" · ");
    const body = $("models-detail-body");
    const changedFamily = body.dataset.family !== familyId;
    body.dataset.family = familyId;
    body.replaceChildren(element("p", "models-detail-description", family.description));
    const choices = workflows.filter(w => w.family === family.id);
    if (choices.length) {
      const label = element("label", "models-workflow-choice", "Workflow");
      const select = element("select");
      select.setAttribute("aria-label", "Workflow variant");
      choices.forEach(w => select.add(new Option(w.title, w.id)));
      select.value = workflowFor(family).id;
      select.onchange = () => { selectedWorkflows.set(family.id, select.value); render(); };
      label.append(select); body.append(label);
    }
    renderBaseNeeds(body, family);
    const refs = requirements(family);
    if (refs.length) {
      body.append(element("h4", "", "Required files"));
      const groups = new Map();
      refs.filter(ref => !ref.optional).forEach(ref => {
        if (!groups.has(ref.directory)) groups.set(ref.directory, []);
        groups.get(ref.directory).push(ref);
      });
      const labels = { diffusion_models: "Diffusion model", text_encoders: "Text encoder", vae: "Video + audio VAEs", latent_upscale_models: "Spatial upscaler", loras: "Turbo LoRA" };
      const groupList = element("div", "models-requirements");
      const groupOrder = ["diffusion_models", "text_encoders", "vae", "latent_upscale_models", "loras"];
      Array.from(groups).sort((a, b) => groupOrder.indexOf(a[0]) - groupOrder.indexOf(b[0])).forEach(([directory, files]) => {
        const details = element("details", "models-requirement");
        details.dataset.modelDetails = `${family.id}:${directory}`;
        const heading = element("summary");
        const installed = files.every(ref => ref.model?.installed);
        heading.append(icon(directory === "text_encoders" ? "settings" : "models"), element("span", "models-requirement-title", labels[directory] || directory), badge(installed ? "Installed" : "Missing", installed ? "installed" : "missing"), chevron());
        details.append(heading);
        files.forEach(ref => details.append(requirementRow(ref)));
        groupList.append(details);
      });
      body.append(groupList);
      const optional = refs.filter(ref => ref.optional);
      if (optional.length) {
        const details = element("details", "models-optional");
        details.dataset.modelDetails = `${family.id}:optional`;
        details.append(element("summary", "", "Optional · Prompt enhancer"));
        optional.forEach(ref => details.append(requirementRow(ref)));
        body.append(details);
      }
    }
    const requiredNames = new Set(refs.map(r => r.model?.name));
    const variants = members(family).filter(m => !requiredNames.has(m.name) && (tab !== "add" || matchesQuery(m, query)));
    if (variants.length) {
      const section = element("details", "models-variants");
      section.dataset.modelDetails = `${family.id}:variants`;
      section.open = !refs.length;
      section.append(element("summary", "", refs.length ? "Other variants and components" : "Models and components"));
      section.append(element("p", "models-note", "Choose a checkpoint variant and its required components."));
      variants.forEach(m => section.append(fileRow(m)));
      body.append(section);
    }
    const access = element("div", "models-access");
    access.append(element("strong", "", "Hugging Face access"), element("p", "models-note", "Some sources require access approval and a token. Review the source if a download fails."), button("Access settings", "settings", "", "models-text-button"));
    body.append(access);
    if (refs.length) {
      body.append(button("Review installation", "review", family.id, "btn primary models-review"));
      body.append(element("p", "models-count", "Review missing files before downloading."));
      body.append(link("Workflow instructions", `https://github.com/Comfy-Org/workflow_templates/blob/785127914ff0f5bddb38c5fbe20c96912e564d9b/templates/${workflowFor(family).id}.json`));
    }
    body.append(element("p", "models-note", "Installed means files were found. Generation has not been verified."));
    if (changedFamily) body.scrollTop = 0;
  }
  const STATE_LABEL = { installed: "Installed", missing: "Missing", failed: "Failed", downloading: "Downloading" };
  function renderBaseNeeds(body, family) {
    const bases = members(family).filter(m => typeKey(m) === "base" && requires[m.name]);
    if (!bases.length) return;
    const baseName = pickBase(bases, basePick.get(family.id), selectedKey);
    const view = requiredView(baseName, requires, models, jobs, starting, statusUnavailable);
    const block = element("section", "models-needs");
    block.setAttribute("aria-label", "Required files");
    block.append(element("h4", "", "Required files"));
    if (bases.length > 1) {
      const label = element("label", "models-workflow-choice", "Base model");
      const select = element("select");
      select.setAttribute("aria-label", "Base model");
      select.dataset.modelAction = "base-pick"; select.dataset.modelValue = family.id;
      bases.forEach(m => select.add(new Option(m.installed ? `${shown(m)} · installed` : shown(m), m.name)));
      select.value = baseName;
      select.onchange = () => { basePick.set(family.id, select.value); missingErrors.delete(select.value); render(); };
      label.append(select); block.append(label);
    }
    if (view.empty) {
      block.append(element("p", "models-note", "Nothing else needed. The VAE and text encoders are built into this model."));
      body.append(block);
      return;
    }
    const list = element("ul", "models-needs-list");
    view.items.forEach(i => {
      const row = element("li", "models-need");
      const head = element("div", "models-need-head");
      head.append(element("strong", "", i.label), element("span", "models-need-size", i.size ? modelBytes(i.size) : ""));
      const state = i.state === "downloading" ? (i.pct != null ? `Downloading ${i.pct}%` : i.last || i.wait) : STATE_LABEL[i.state];
      head.append(badge(state, i.state === "installed" ? "installed" : i.state === "failed" ? "failed" : i.state === "downloading" ? "pending" : "missing"));
      row.append(head);
      if (i.isBase) row.append(element("small", "", "Base model"));
      if (i.pct != null) row.append(progress({ name: i.name, label: i.label, progress_pct: i.pct }));
      if (i.error) row.append(element("p", "models-error", i.error));
      list.append(row);
    });
    block.append(list);
    const error = missingErrors.get(baseName);
    if (view.label) {
      const go = button(gettingMissing.has(baseName) ? "Starting…" : view.label, "get-missing", baseName, "btn primary models-review");
      if (gettingMissing.has(baseName) || !view.count) go.setAttribute("aria-disabled", "true");  // stays focusable, so a re-render keeps focus
      block.append(go);
    } else if (view.complete) block.append(element("p", "models-note", "All installed. Nothing else to get."));
    if (error) {
      const err = element("p", "models-error", error); err.setAttribute("role", "alert");
      block.append(err);
      if (/API keys/.test(error)) block.append(button("Open API keys", "settings", "", "models-text-button"));
    }
    body.append(block);
  }
  async function getMissing(name) {
    const screen = modelScreen;
    if (gettingMissing.has(name)) return;
    gettingMissing.add(name); missingErrors.delete(name); render();
    try {
      const result = await screen.json(`/api/models/${encodeURIComponent(name)}/get-missing`, { method: "POST" });
      jobs = jobs.filter(j => !result.jobs.some(next => next.name === j.name)).concat(result.jobs);
    } catch (error) { if (!screen.active) return; missingErrors.set(name, errorText(error)); }
    finally { if (screen.active) { gettingMissing.delete(name); render(); } }
  }
  function requirementRow(ref) {
    if (ref.model) return fileRow(ref.model);
    const row = element("div", "models-file-row");
    const info = element("div", "models-file-info");
    info.append(element("strong", "", ref.name), element("small", "", "Not in catalog"));
    row.append(info, link("Get from source", ref.url));
    return row;
  }
  async function reviewInstallation(workflowId) {
    if (installing) return;
    const screen = modelScreen.latest("review");
    reviewPlan = null;
    const dialog = $("models-install-dialog"), body = $("models-install-body");
    if (!dialog.open) dialog.showModal();
    body.replaceChildren(element("p", "models-note", "Checking source access, file sizes and available storage…"));
    try {
      const plan = await screen.json(`/api/models/workflows/${encodeURIComponent(workflowId)}/plan`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optional: reviewOptional }),
      });
      if (!screen.active || !dialog.open) return;
      reviewPlan = plan;
      const workflow = workflows.find(w => w.id === workflowId);
      body.replaceChildren(element("h4", "", `${families().find(f => f.id === workflow.family).title} · ${plan.title}`));
      workflow.files.filter(f => f.optional).forEach(file => {
        const label = element("label", "models-optional-choice");
        const input = element("input"); input.type = "checkbox"; input.checked = reviewOptional.includes(file.name);
        input.onchange = () => { reviewOptional = input.checked ? [file.name] : []; reviewInstallation(workflowId); };
        label.append(input, document.createTextNode("Include optional prompt enhancer")); body.append(label);
      });
      body.append(element("p", "models-note", `${plan.installed_count} installed files reused · Up to ${modelBytes(plan.download_bytes)} to download`));
      plan.disks.forEach(d => body.append(element("p", "models-note", `${modelBytes(d.free_bytes)} free · ${modelBytes(d.required_bytes)} additional space required on ${d.path}`)));
      plan.files.forEach(file => {
        const row = element("div", "models-plan-file");
        row.append(element("strong", "", file.name), badge(file.state === "installed" ? "Installed · reuse" : file.error ? "Check failed" : "Download", file.state === "installed" ? "installed" : "missing"));
        row.append(element("p", "models-note", `${file.optional ? "Optional" : "Required"} · ${modelBytes(file.size_bytes || 0)} · ${file.state === "installed" ? "Local file found" : file.access || "Access unverified"}`));
        row.append(element("code", "models-path", file.path), link("View source / license", file.url.replace("/resolve/main/", "/blob/main/")));
        if (file.legacy_path) row.append(element("p", "models-note", "An older local copy will be verified and reused if it matches. It will be preserved."));
        if (file.error) row.append(element("p", "models-error", file.error));
        body.append(row);
      });
      plan.errors.filter(error => error.startsWith("Insufficient")).forEach(error => body.append(element("p", "models-error", error)));
      body.append(element("p", "models-note", `Hugging Face token: ${plan.token_configured ? "configured" : "not configured"}. Each missing file must pass source access checks.`), button("Access settings", "settings", "", "models-text-button"));
      const start = button(plan.download_bytes ? "Download missing files" : plan.can_install ? "All files installed" : "Resolve installation checks", "install-workflow", workflowId, "btn primary models-review");
      start.disabled = !plan.can_install || !plan.download_bytes;
      body.append(start, button("Recheck installation", "recheck-workflow", workflowId, "models-text-button"));
    } catch (error) {
      if (!screen.active) return;
      if (!screen.active || !dialog.open) return;
      body.replaceChildren(element("p", "models-error", `Could not review installation: ${error.message || error}`), button("Retry checks", "recheck-workflow", workflowId));
    }
  }
  async function installWorkflow(control) {
    if (!reviewPlan?.can_install || installing) return;
    installing = true;
    const screen = modelScreen;
    const plan = reviewPlan, optional = [...reviewOptional];
    $("models-install-body").querySelectorAll("button,input").forEach(node => { node.disabled = true; });
    control.disabled = true; control.textContent = "Checking and starting…";
    try {
      const result = await screen.json(`/api/models/workflows/${encodeURIComponent(plan.workflow_id)}/install`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optional, plan_id: plan.plan_id }),
      });
      if (!screen.active) return;
      jobs = jobs.filter(j => !result.jobs.some(next => next.name === j.name)).concat(result.jobs);
      $("models-install-dialog").close();
      setTab("installed"); message(result.jobs.length ? "Missing files queued. Existing downloads are reused." : "All workflow files are already installed.");
    } catch (error) {
      if (!screen.active) return;
      if (!screen.active) return;
      $("models-install-body").querySelectorAll("button,input").forEach(node => { node.disabled = false; });
      control.disabled = true;
      control.textContent = "Review required";
      $("models-install-body").append(element("p", "models-error", `Could not start: ${error.message || error}. Recheck installation to retry.`));
    } finally { if (screen.active) installing = false; }
  }
  async function refresh() {
    const screen = modelScreen.latest("catalog");
    try {
      const [list, activity, catalog, table] = await Promise.all([screen.json("/api/models"), screen.json("/api/models/pulls"), screen.json("/api/models/workflows"),
        screen.json("/api/models/requirements").catch(() => null)]);  // unknown requirements show nothing
      if (!screen.active || !$("models-page")) return;
      requires = table?.requires || {}; models = list; jobs = activity.jobs || []; workflows = catalog.workflows || []; loaded = true;
      statusUnavailable = false;
      message(""); render();
      // Usage is a second read: a 404 or a failure means "unknown", not a broken page.
      await loadUsage(modelScreen);
      if (screen.active && $("models-page")) render();
      // The disk scan is slow and optional: it runs on its own, so download polls never wait for it. A failure shows "Disk not checked".
      const read = modelScreen.latest("storage");
      read.json("/api/storage").then(next => { if (read.active) storage = next; }, () => { if (read.active) storage = null; })
        .then(() => { if (screen.active && read.active && $("models-page")) render(); });
    } catch (error) { if (!screen.active) return; message(`Could not load models: ${error.message || error}`, true); }
  }
  async function poll(screen) {
    if (!screen.active || !$("models-page")) return;
    try {
      const activity = await screen.json("/api/models/pulls");
      if (!screen.active) return;
      const wasStale = statusUnavailable;
      if (wasStale) { statusUnavailable = false; message(""); }
      const next = activity.jobs || [];
      if (!models.length) await refresh();
      if (!screen.active) return;
      if (JSON.stringify(next) !== JSON.stringify(jobs)) {
        const completed = next.some(j => j.state === "done" && jobFor(j.name)?.state !== "done");
        jobs = next;
        if (completed) await refresh(); else render();
      } else if (wasStale) render();
    } catch (error) {
      if (!screen.active) return;
      statusUnavailable = true;
      message(`Download status unavailable: ${errorText(error)}. Retrying…`, true);
      render();
    }
  }
  async function download(name) {
    const screen = modelScreen;
    if (starting.has(name) || BUSY.includes(jobFor(name)?.state)) return;
    starting.add(name); render();
    try {
      const job = await screen.json(`/api/models/${encodeURIComponent(name)}/pull/start`, { method: "POST" });
      jobs = jobs.filter(j => j.name !== name).concat(job);
      message(`Started download: ${nameOf(name)}`);
    } catch (error) { if (!screen.active) return; message(`Download could not start: ${errorText(error)}`, true); }
    finally { if (screen.active) { starting.delete(name); render(); } }
  }
  function openFamily(id, key) {
    familyId = id; selectedKey = key || null;
    basePick.delete(id);
    message("");
    render();
    if (window.matchMedia("(max-width: 1000px)").matches) $("models-detail").scrollIntoView({ block: "start", behavior: "smooth" });
  }
  async function action(event) {
    const screen = modelScreen;
    const control = event.target.closest("button[data-model-action]");
    if (!control) return;
    const value = control.dataset.modelValue;
    switch (control.dataset.modelAction) {
      case "tab": setTab(value); break;
      case "select": detailsOpener = null; openFamily(window.modelFamilyFor(models.find(m => m.name === value)).id, value); break;
      case "details":
        detailsOpener = value;
        openFamily(control.dataset.modelFamily, null);
        $("models-detail-close").focus({ preventScroll: true });
        break;
      case "clear": query = ""; typeFilter = "all"; task = "all"; familyFilter = "all"; visible = PAGE; syncControls(); render(); break;
      case "more": visible += PAGE; render(); break;
      case "review":
        reviewOptional = [];
        await reviewInstallation(workflowFor(families().find(f => f.id === value)).id);
        break;
      case "install-workflow": await installWorkflow(control); break;
      case "close-review": modelScreen.latest("review").dispose(); $("models-install-dialog").close(); break;
      case "recheck-workflow": await reviewInstallation(value); break;
      case "settings":
        $("models-install-dialog").close();
        window.pendingSettingsTab = "keys";
        window.settingsReturnSection = "models";
        window.loadSection("settings");
        break;
      case "generate": {
        const name = loraName(value);
        if (!name) break;
        window.pendingGenerateLora = name;
        window.loadSection("generate");
        break;
      }
      case "download": await download(value); break;
      case "get-missing": if (control.getAttribute("aria-disabled") !== "true") await getMissing(value); break;
      case "missing": {
        const model = models.find(m => m.name === value);
        detailsOpener = null;
        tab = "add"; window.history?.replaceState(null, "", "#models/add");
        openFamily(window.modelFamilyFor(model).id, value);
        $("models-detail-close").focus({ preventScroll: true });
        break;
      }
      case "copy":
        try {
          const model = models.find(m => m.name === value);
          const path = model ? (model.primary_path || model.target_path) : `${modelsRoot()}/${value}`;
          await navigator.clipboard.writeText(path);
          control.textContent = "Copied";
        } catch (error) { if (!screen.active) return; control.textContent = "Copy unavailable"; }
        break;
      case "delete": await openDelete("model", value, control); break;
      case "delete-file": await openDelete("file", value, control); break;
      case "close-delete": closeDelete(); break;
      case "confirm-delete": await confirmDelete(); break;
    }
  }
  function syncControls() {
    $("models-search").value = query;
    $("models-task-filter").value = task;
    $("models-family-filter").value = familyFilter;
    $("models-sort").value = sort;
  }
  window.stopModels = function () { modelScreen?.dispose(); $("models-install-dialog")?.close(); closeDelete(); };
  window.initModels = async function (screen = window.createScreenLifecycle()) {
    modelScreen = screen;
    installing = false; starting.clear(); deleting = null; requires = {}; basePick.clear(); gettingMissing.clear(); missingErrors.clear(); loaded = false; usage = undefined; storage = undefined; statusUnavailable = false;
    const start = startState(window.returningToModels, { tab, familyId, selectedKey }, location.hash, window.pendingModelDownloads);
    window.pendingModelDownloads = false; window.returningToModels = false;
    if (!start.keep) detailsOpener = null;
    tab = start.tab; familyId = start.familyId; selectedKey = start.selectedKey;
    if (!start.keep) visible = PAGE;
    window.history?.replaceState(null, "", tab === "add" ? "#models/add" : "#models");
    $("models-page").addEventListener("click", action);
    $("models-detail-close").onclick = () => {
      const selected = selectedKey, opener = detailsOpener;
      familyId = null; selectedKey = null; detailsOpener = null; render();
      const target = opener ? Array.from($("models-content").querySelectorAll("[data-model-action=details]")).find(b => b.dataset.modelValue === opener)
        : Array.from($("models-content").querySelectorAll("[data-model-action]")).find(b => b.dataset.modelValue === selected);
      (target || $("models-title")).focus({ preventScroll: true });
    };
    $("models-delete-dialog").addEventListener("close", afterDeleteClosed);
    $("models-family-filter").replaceChildren(new Option("All families", "all"));
    families().forEach(f => $("models-family-filter").add(new Option(f.title, f.id)));
    syncControls();
    const refilter = () => { visible = PAGE; render(); };
    $("models-task-filter").onchange = event => { task = event.target.value; refilter(); };
    $("models-family-filter").onchange = event => { familyFilter = event.target.value; refilter(); };
    $("models-sort").onchange = event => { sort = event.target.value; refilter(); };
    $("models-search").addEventListener("input", event => { query = event.target.value.trim().toLowerCase(); refilter(); });
    document.querySelectorAll("[data-type-chip]").forEach(b => b.onclick = () => { typeFilter = b.dataset.typeChip; refilter(); });
    const tabs = Array.from(document.querySelectorAll("[data-model-tab]"));
    tabs.forEach((b, i) => {
      b.onclick = () => setTab(b.dataset.modelTab);
      b.onkeydown = event => {
        const next = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault(); setTab(tabs[next].dataset.modelTab, true);
      };
    });
    render();
    message("Loading models…");
    await refresh();
    if (screen.active) screen.poll(() => poll(screen), 2500);
  };
})();
