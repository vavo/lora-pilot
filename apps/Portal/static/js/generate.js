/* Generate page (v6): prompt, base model, up to 4 LoRAs, one image at a time through the Generate API.
   Re-render rules:
   - The form is built once. A user action patches it by key; a poll never touches it except two status notes and the Generate button.
   - A poll patches the stage and the history strip. The stage is rebuilt only when the shown job or its phase changes.
   - place() puts new children into a container and gives focus back to the element with the same data-key. */
(() => {
  const FAMILIES = ["sdxl", "sd15", "flux1"];
  const STYLES = [
    {id: "none", label: "No style", text: ""},
    {id: "photo", label: "Photo", text: "photo, natural light, sharp focus"},
    {id: "cine", label: "Cinematic", text: "cinematic still, dramatic lighting, film grain"},
    {id: "illus", label: "Illustration", text: "digital illustration, clean lines, vivid colors"},
    {id: "paint", label: "Painting", text: "oil painting, soft brushwork"},
  ];
  const IDEAS = ["A cozy cabin in the snow", "A red fox in tall grass", "A neon street in the rain"];
  const SHAPES = {
    sd15: {square: [512, 512], portrait: [512, 768], landscape: [768, 512]},
    other: {square: [1024, 1024], portrait: [832, 1216], landscape: [1216, 832]},
  };
  const SHAPE_LABELS = {square: "Square", portrait: "Portrait", landscape: "Landscape", custom: "Custom"};
  const SIZE_MIN = 256, SIZE_MAX = 2048;
  const ACTIVE = new Set(["submitting", "queued", "running", "stopping"]);
  const MAX_SEED = 2 ** 32 - 1;
  const JSON_HEADERS = {"Content-Type": "application/json"};
  let G = null, R = null, tipCount = 0;

  /* ---------- Pure helpers ---------- */
  const isActive = job => ACTIVE.has(job.status);
  const shapesOf = family => SHAPES[family === "sd15" ? "sd15" : "other"];
  const familyOf = (state, id) => state.options?.families.find(f => f.id === id) || null;
  const selectable = family => !!family && FAMILIES.includes(family.id) && family.base_models.some(m => m.installed) && !(family.id === "flux1" && family.missing.length);
  const firstSelectable = state => {
    const list = (state.options?.families || []).filter(selectable);
    return list.find(f => f.id === "sdxl") || list[0] || null;
  };
  // The first pick: the saved starting base model when it is installed in a usable family, else null (today's default).
  const startingPick = (state, id) => {
    if (typeof id !== "string" || !id) return null;
    for (const family of (state.options?.families || []).filter(selectable)) {
      if (family.base_models.some(m => m.id === id && m.installed)) return {family, model: id};
    }
    return null;
  };
  const newJobId = () => window.randomHexId();
  const styleOf = id => STYLES.find(s => s.id === id) || STYLES[0];
  const loraName = (state, name) => state.loras.find(l => l.name === name)?.label || name.split("/").pop().replace(/\.safetensors$/, "");

  // One entry per LoRA for the picker. Two checkpoint files of one library record give one entry: the record's chosen file.
  // When the chosen file is not in /api/loras, the first file of the record that is there stands for it.
  // A file with no record keeps an entry of its own. A bad library answer is ignored: every file then has its own entry.
  // entry.files holds every file of the LoRA that /api/loras lists, so a chain or a handoff of any of them counts.
  function loraEntries(state) {
    const records = (Array.isArray(state.library) ? state.library : []).filter(r => r && typeof r === "object");
    const byName = new Map(state.loras.map(l => [l.name, l]));
    const picks = new Map(), covered = new Set();
    for (const r of records) {
      const listed = [r.checkpoint?.file, ...(Array.isArray(r.files) ? r.files : [])].filter(f => typeof f === "string" && byName.has(f));
      if (!listed.length) continue;
      const files = [...new Set(listed)];
      files.forEach(f => covered.add(f));
      const own = typeof r.checkpoint?.file === "string" && byName.has(r.checkpoint.file) ? r.checkpoint.file : files[0];
      if (!picks.has(own)) picks.set(own, {record: r, files});
    }
    const out = [];
    for (const l of state.loras) {
      const hit = picks.get(l.name);
      if (!hit && covered.has(l.name)) continue;
      const r = hit?.record || null;
      out.push({lora: l, record: r, files: hit ? hit.files : [l.name], title: (r && typeof r.name === "string" && r.name) || l.label,
        note: r ? (r.source === "trained" ? "Trained here" : r.source === "downloaded" ? "Downloaded" : (l.family_label || "")) : (l.family_label || "Base model unknown"),
        stamp: typeof (r?.updated_at || r?.created_at) === "string" ? (r.updated_at || r.created_at) : ""});
    }
    // Newest first when the records say when; the order of the list otherwise.
    return out.map((e, i) => [e, i]).sort((a, b) => (b[0].stamp < a[0].stamp ? -1 : b[0].stamp > a[0].stamp ? 1 : 0) || a[1] - b[1]).map(x => x[0]);
  }
  // The name a chain row shows: the record's name when the file belongs to a record, as its tile does.
  const chainTitle = (state, name) => loraEntries(state).find(e => e.record && e.files.includes(name))?.title || loraName(state, name);
  function loraThumb(entry) {
    const info = entry.record?.dataset_info, file = Array.isArray(info?.preview_files) ? info.preview_files[0] : "";
    const initial = ((entry.title || "").match(/[A-Za-z0-9]/) || ["L"])[0].toUpperCase();
    const box = h("span", {class: "gen-tth", "aria-hidden": "true"}, h("span", {text: initial}));
    if (typeof file === "string" && file && info?.name && !info.missing) {
      const img = h("img", {src: `/api/datasets/${encodeURIComponent(info.name)}/preview?file=${encodeURIComponent(file)}`, alt: "", loading: "lazy"});
      img.addEventListener("error", () => img.remove?.());
      box.append(img);
    }
    return box;
  }

  // Mirrors Generator.with_triggers in the API: add each trigger word the prompt does not have as a whole word.
  function finalPrompt(prompt, words) {
    const added = [];
    for (let word of words) {
      word = word.trim();
      const text = `${prompt} ${added.join(" ")}`;
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (word && !new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(text)) added.push(word);
    }
    return [prompt, ...added].join(", ");
  }
  // Style is hidden for now: nothing is added, and a reused prompt keeps its words in the box.
  const sentPrompt = form => form.prompt.trim();
  function chainWords(state) {
    return state.form.chain.flatMap(c => state.loras.find(l => l.name === c.name)?.trigger_words || []);
  }
  const previewPrompt = state => finalPrompt(sentPrompt(state.form), chainWords(state));
  // A request prompt ends with its style text: split it so "Reuse settings" restores the style chip.
  function splitStyle(prompt) {
    for (const style of STYLES.filter(s => s.text)) {
      if (prompt.endsWith(`, ${style.text}`)) return {text: prompt.slice(0, -style.text.length - 2), style: style.id};
    }
    return {text: prompt, style: "none"};
  }

  function formProblem(state) {
    const form = state.form, int = value => /^-?\d+$/.test(String(value).trim());
    const range = (value, lo, hi) => String(value).trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= lo && Number(value) <= hi;
    if (sentPrompt(form).length > 2000) return "The prompt is too long. Keep it under 2000 characters.";
    if (!int(form.steps) || !range(form.steps, 4, 60)) return "Steps must be a whole number from 4 to 60.";
    if (form.family === "flux1") { if (!range(form.guidance, 1, 10)) return "Guidance must be from 1 to 10."; }
    else if (!range(form.cfg, 1, 15)) return "CFG must be from 1 to 15.";
    if (form.shape === "custom") for (const [name, value] of [["Width", form.w], ["Height", form.h]]) {
      if (!int(value) || Number(value) < SIZE_MIN || Number(value) > SIZE_MAX || Number(value) % 64) return `${name} must be a multiple of 64, from ${SIZE_MIN} to ${SIZE_MAX}.`;
    }
    if (String(form.seed).trim() !== "" && (!int(form.seed) || Number(form.seed) < 0 || Number(form.seed) > MAX_SEED)) return "Seed must be a whole number from 0 to 4294967295, or empty.";
    return null;
  }
  // The reason Generate is off, or null. A running training is never a reason.
  function blocker(state) {
    if (state.submitting) return "Sending to ComfyUI…";
    if (!state.form.prompt.trim()) return true; // Off with no note: the empty box and the ideas say what to do.
    if (comfyDown(state)) return "ComfyUI is not running. Start it to generate.";
    return formProblem(state);
  }
  const comfyDown = state => state.options?.comfy === false || ["stopped", "error"].includes(state.comfy);

  // The JSON body of POST /generate/jobs and /generate/workflow. An empty seed is omitted.
  function requestBody(state, jobId) {
    const f = state.form, flux = f.family === "flux1";
    const body = {job_id: jobId, family: f.family, base_model: f.model, prompt: sentPrompt(f),
      loras: f.chain.map(c => ({name: c.name, strength: Number(c.strength), trigger: true})),
      width: Number(f.w), height: Number(f.h), steps: Number(f.steps)};
    if (flux) body.guidance = Number(f.guidance);
    else { body.cfg = Number(f.cfg); body.negative = f.negative; }
    if (f.sampler) body.sampler = f.sampler;
    if (f.scheduler) body.scheduler = f.scheduler;
    if (String(f.seed).trim() !== "") body.seed = Number(f.seed);
    return body;
  }

  function resetDefaults(state, family) {
    const d = family.defaults, f = state.form, sizes = shapesOf(family.id);
    Object.assign(f, {family: family.id, shape: "square", w: sizes.square[0], h: sizes.square[1], steps: d.steps, cfg: d.cfg,
      guidance: d.guidance ?? 3.5, sampler: d.sampler, scheduler: d.scheduler, negative: ""});
  }
  // Choosing a base model of another family resets the values and drops LoRAs of the old family.
  function selectModel(state, familyId, modelId) {
    const family = familyOf(state, familyId);
    if (!selectable(family) || !family.base_models.some(m => m.id === modelId && m.installed)) return false;
    const f = state.form;
    if (f.family !== familyId) {
      resetDefaults(state, family);
      const dropped = [];
      f.chain = f.chain.filter(c => {
        const lora = state.loras.find(l => l.name === c.name);
        if (!lora?.family || lora.family === familyId) return true;
        dropped.push(`${lora.label} (made for ${lora.family_label || lora.family})`);
        return false;
      });
      state.dropped = dropped.length ? `Removed ${dropped.join(", ")}: it does not fit ${family.label}.` : "";
    }
    f.model = modelId;
    return true;
  }
  function chooseShape(state, shape) {
    const f = state.form;
    f.shape = shape;
    if (shape !== "custom") [f.w, f.h] = shapesOf(f.family)[shape];
  }
  function applyRequest(state, req, keepSeed) {
    if (!selectModel(state, req.family, req.base_model)) return false;
    const f = state.form;
    Object.assign(f, {prompt: req.prompt || "", style: "none", steps: req.steps, cfg: req.cfg ?? f.cfg, guidance: req.guidance ?? f.guidance,
      sampler: req.sampler || f.sampler, scheduler: req.scheduler || f.scheduler, negative: req.negative || "",
      seed: keepSeed && req.seed != null ? String(req.seed) : "", w: req.width ?? f.w, h: req.height ?? f.h,
      chain: (req.loras || []).map(l => ({name: l.name, strength: l.strength}))});
    f.shape = req.width == null || req.height == null ? "square" : Object.entries(shapesOf(f.family)).find(([, [w, h]]) => w === f.w && h === f.h)?.[0] || "custom";
    state.dropped = "";
    return true;
  }

  // Old progress must look old: ComfyUI did not answer (job.stale) or ControlPilot did not answer two polls in a row.
  const isStale = (state, job) => !!job && isActive(job) && (job.stale === true || state.pollFailures >= 2);
  // What the stage shows: the picked job, else the newest active job, else the newest job.
  function stageModel(state) {
    const active = state.jobs.find(isActive) || null;
    const picked = state.selected && state.jobs.find(j => j.id === state.selected);
    const job = picked || active || state.jobs[0] || null;
    return {job, active, stale: isStale(state, job), activeStale: isStale(state, active),
      banner: !!active && !!job && job.id !== active.id};
  }
  const stepText = job => job.status === "running" && job.steps_total ? `Step ${job.step || 0} of ${job.steps_total}` : "";
  function phaseText(job) {
    if (job.status === "stopping") return "Stopping…";
    if (job.status === "submitting") return "Sending to ComfyUI…";
    if (job.status === "queued") return "Waiting in the ComfyUI queue";
    return stepText(job) || "Starting…";
  }
  function staleText(job) {
    const last = job.status === "running" && job.steps_total ? `The last known step was ${job.step || 0} of ${job.steps_total}.` : "The last known state was: waiting in the queue.";
    return `${job.stale === true ? "No answer from ComfyUI" : "No answer from ControlPilot"} for a while. ${last}`;
  }
  function endText(job) {
    if (job.status === "cancelled") return "You stopped this image.";
    if (job.status === "interrupted") return "ComfyUI or ControlPilot restarted before this image was done.";
    return job.error || "ComfyUI could not make this image.";
  }
  const liveLine = (job, stale) => !job ? "" : stale ? (job.stale === true ? "No answer from ComfyUI." : "No answer from ControlPilot.") : {
    submitting: "Sending to ComfyUI.", queued: "Waiting in the ComfyUI queue.", running: "Making your image.", stopping: "Stopping.",
    succeeded: "Image ready.", failed: "The image failed.", cancelled: "The image was stopped.", interrupted: "The image was interrupted."}[job.status] || "";
  function errorText(error) {
    const raw = String(error?.message || error);
    try {
      const detail = JSON.parse(raw).detail;
      if (typeof detail === "string") return {text: detail, definite: true};
      if (Array.isArray(detail)) return {text: detail.map(item => item.msg).join(" "), definite: true};
    } catch { /* not an API answer */ }
    return {text: "ControlPilot did not answer. Check the connection and try again.", definite: false};
  }

  /* ---------- Small DOM helpers (textContent only: user text never becomes HTML) ---------- */
  const PROPS = new Set(["id", "type", "href", "src", "alt", "value", "disabled", "hidden", "min", "max", "step", "rows", "placeholder", "loading", "title", "htmlFor", "checked", "autocomplete"]);
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (name === "class") el.className = value;
      else if (name === "text") el.textContent = value;
      else if (name === "key") el.dataset.key = value;
      else if (name === "on") for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn);
      else if (PROPS.has(name)) el[name] = value;
      else el.setAttribute(name, value === true ? "" : String(value));
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  }
  const btn = (text, onclick, props = {}) => h("button", {type: "button", class: "btn", ...props, text, on: {click: onclick}});
  const children = node => Array.from(node.children || []);
  function findKey(node, key) {
    if (node.dataset?.key === key) return node;
    for (const child of children(node)) { const found = findKey(child, key); if (found) return found; }
    return null;
  }
  const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
  const setValue = (el, value) => { if (el && el.value !== String(value)) el.value = String(value); };
  const toggle = (el, name, on) => el.classList.toggle(name, !!on);
  function place(container, nodes, fallbackKey) {
    const active = document.activeElement, key = active?.dataset?.key;
    const inside = !!key && findKey(container, key) === active;
    container.replaceChildren(...nodes);
    if (!inside || document.activeElement === active) return;
    const target = nodes.map(node => findKey(node, key)).find(Boolean) || (fallbackKey && findKey(R.root, fallbackKey));
    target?.focus({preventScroll: true});
  }
  function tip(label, text) {
    const id = `gen-tip-${++tipCount}`;
    return h("span", {class: "tipw"}, h("button", {type: "button", class: "tip", "aria-label": `About ${label}`, "aria-describedby": id}),
      h("span", {class: "tipp", id, role: "tooltip", text}));
  }
  const pill = (text, cls = "") => h("span", {class: `gen-pill ${cls}`.trim(), text});

  /* ---------- Form: built once ---------- */
  function buildForm() {
    const f = G.form, ref = R.f = {};
    const textarea = ref.prompt = h("textarea", {id: "gen-prompt", rows: 3, "aria-describedby": "gen-go-note", placeholder: "e.g. a cozy cabin in a snowy forest at dusk", on: {
      input: () => { f.prompt = textarea.value; syncForm(); },
      keydown: event => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); submit(); } },
    }});
    ref.ideas = h("div", {class: "gen-chips gen-ideas"}, h("span", {class: "gen-small", text: "Try:"}),
      IDEAS.map(idea => h("button", {type: "button", class: "gen-chip", text: idea, on: {click: () => { f.prompt = idea; syncForm(); textarea.focus(); }}})));
    ref.go = h("button", {id: "gen-go", type: "button", class: "btn primary gen-go", text: "Generate", on: {click: () => submit()}});
    ref.goNote = h("p", {id: "gen-go-note", class: "gen-small gen-go-note"});
    ref.dropped = h("p", {class: "gen-small gen-dropped", role: "status", hidden: true});
    ref.chain = h("div", {class: "gen-chain"});
    ref.grid = h("div", {class: "gen-lgrid", role: "group", "aria-label": "LoRAs"});
    ref.search = h("input", {type: "search", class: "input", placeholder: "Search your LoRAs", "aria-label": "Search LoRAs", key: "search", autocomplete: "off", on: {input: () => { G.search = ref.search.value; syncLoras(); }}});
    ref.results = h("div", {class: "gen-results", role: "list"});
    ref.count = h("p", {class: "gen-small gen-count", hidden: true});
    ref.picker = h("div", {class: "gen-picker"}, ref.count, ref.grid, ref.search, ref.results);
    ref.trigger = h("p", {class: "gen-small gen-hint", hidden: true});
    ref.shapes = Object.keys(SHAPE_LABELS).map(shape => h("button", {type: "button", class: "gen-opt", key: `shape:${shape}`, on: {click: () => { chooseShape(G, shape); syncForm(); }}},
      h("b", {text: SHAPE_LABELS[shape]}), h("span", {text: ""})));
    const dim = (field, label) => {
      const input = h("input", {type: "number", class: "input", id: `gen-${field}`, min: SIZE_MIN, max: SIZE_MAX, step: 64, on: {input: () => { f[field] = input.value; syncForm(); }}});
      return {input, node: h("div", {class: "gen-dim"}, h("label", {class: "gen-small", htmlFor: `gen-${field}`, text: label}), input)};
    };
    ref.cw = dim("w", "Width");
    ref.ch = dim("h", "Height");
    ref.custom = h("div", {class: "gen-custom", hidden: true}, ref.cw.node,
      h("button", {type: "button", class: "btn gen-swap", "aria-label": "Swap width and height", text: "⇄", on: {click: () => { [f.w, f.h] = [f.h, f.w]; syncForm(); }}}), ref.ch.node);
    ref.size = h("p", {class: "gen-small gen-hint"});
    ref.styles = STYLES.map(style => h("button", {type: "button", class: "gen-chip", text: style.label, key: `style:${style.id}`, on: {click: () => { f.style = style.id; syncForm(); }}}));
    // Advanced
    ref.models = h("div", {class: "gen-models"});
    const field = (id, label, input, text, wrap) => ref[wrap] = h("div", {class: "gen-fld"}, h("label", {htmlFor: id}, label, text ? tip(label, text) : null), input);
    ref.steps = h("input", {id: "gen-steps", type: "number", class: "input", min: 4, max: 60, on: {input: () => { f.steps = ref.steps.value; syncForm(); }}});
    ref.cfg = h("input", {id: "gen-cfg", type: "number", class: "input", min: 1, max: 15, step: 0.5, on: {input: () => { f.cfg = ref.cfg.value; syncForm(); }}});
    ref.guidance = h("input", {id: "gen-guidance", type: "number", class: "input", min: 1, max: 10, step: 0.5, on: {input: () => { f.guidance = ref.guidance.value; syncForm(); }}});
    ref.negative = h("textarea", {id: "gen-negative", rows: 2, class: "input", placeholder: "e.g. blurry, extra fingers", on: {input: () => { f.negative = ref.negative.value; syncForm(); }}});
    ref.sampler = h("select", {id: "gen-sampler", class: "select", on: {change: () => { f.sampler = ref.sampler.value; syncForm(); }}});
    ref.scheduler = h("select", {id: "gen-scheduler", class: "select", on: {change: () => { f.scheduler = ref.scheduler.value; syncForm(); }}});
    ref.seed = h("input", {id: "gen-seed", type: "number", class: "input", min: 0, max: MAX_SEED, placeholder: "Random", on: {input: () => { f.seed = ref.seed.value; syncForm(); }}});
    ref.final = h("div", {class: "gen-final mono"});
    ref.adv = h("details", {class: "gen-fold"},
      h("summary", {}, "Advanced", ref.summary = h("span", {class: "gen-sumline"})),
      h("div", {class: "gen-in"},
        h("div", {}, h("div", {class: "gen-label", text: "Base model"}, tip("Base model", "The model that draws the picture. Only installed models of SDXL and FLUX.1 are listed. Changing the family resets the values below.")), ref.models),
        h("div", {class: "gen-grid"},
          field("gen-steps", "Steps", ref.steps, "How many refinement passes. More is slower, and only a little better past about 30.", "stepsF"),
          field("gen-cfg", "CFG", ref.cfg, "How closely the picture follows your words. 3 to 6 is a good range.", "cfgF"),
          field("gen-guidance", "Guidance", ref.guidance, "How closely FLUX.1 follows your words. The default 3.5 suits most images.", "guidanceF"),
          field("gen-seed", "Seed", ref.seed, "A number that fixes the random start. The same seed and settings give the same picture. Leave it empty for a new one each time.", "seedF"),
          field("gen-sampler", "Sampler", ref.sampler, "The method that draws the picture. Change it only to compare looks.", "samplerF"),
          field("gen-scheduler", "Scheduler", ref.scheduler, "How the passes are spread over the steps. The default is a safe pick.", "schedulerF")),
        field("gen-negative", "Negative prompt", ref.negative, "Words for what you do not want to see. FLUX.1 does not use it.", "negativeF"),
        h("div", {}, h("div", {class: "gen-small", text: "What is sent to ComfyUI"}), ref.final)));
    ref.comfyBtn = btn("Open in ComfyUI", () => openFormInComfy(), {class: "btn gen-comfy"});
    ref.comfyNote = h("span", {class: "gen-small", role: "status"});
    const group = (title, text, body, extra) => h("div", {class: "gen-sec"}, h("div", {class: "gen-label"}, title, text ? tip(title, text) : null, extra || null), body);
    R.form.replaceChildren(
      h("div", {class: "gen-sec"}, h("label", {class: "gen-label", htmlFor: "gen-prompt"}, "What do you want to see?", tip("the prompt", "Describe the picture in plain words: who or what, where, and the light. Short is fine.")), textarea, ref.ideas),
      h("div", {class: "gen-sec gen-act"}, ref.go, ref.goNote, R.trainNote),
      group("LoRA", "A LoRA is a small add-on that gives the image one look or subject, like your trained character. Trigger words are added to your prompt for you.", h("div", {}, ref.dropped, ref.chain, ref.picker, ref.trigger), h("span", {class: "gen-opt-label", text: " · optional"})),
      group("Shape", "The width and height of the picture. Portrait suits people, landscape suits scenes. Custom lets you pick exact sizes in steps of 64.", h("div", {}, h("div", {class: "gen-opts", role: "group", "aria-label": "Shape"}, ref.shapes), ref.custom, ref.size)),
      h("div", {class: "gen-sec"}, ref.adv),
      h("div", {class: "gen-sec gen-cf"}, ref.comfyBtn, ref.comfyNote));
  }

  // Patch every form node from state. Containers rebuild only when their signature changes.
  function syncForm() {
    if (!R.f || !G.options) return;
    const f = G.form, ref = R.f, flux = f.family === "flux1", family = familyOf(G, f.family);
    setValue(ref.prompt, f.prompt);
    ref.ideas.hidden = !!f.prompt.trim();
    const sizes = shapesOf(f.family);
    ref.shapes.forEach((el, i) => {
      const shape = Object.keys(SHAPE_LABELS)[i], on = f.shape === shape, size = shape === "custom" ? [f.w, f.h] : sizes[shape];
      toggle(el, "sel", on); el.setAttribute("aria-pressed", String(on));
      setText(el.children[1], `${size[0]} × ${size[1]}`);
    });
    ref.custom.hidden = f.shape !== "custom";
    setValue(ref.cw.input, f.w); setValue(ref.ch.input, f.h);
    const mp = (Number(f.w) * Number(f.h) || 0) / 1048576;
    setText(ref.size, `${f.w} × ${f.h} px · ${mp.toFixed(1)} megapixels${f.shape === "custom" ? ` · multiples of 64, from ${SIZE_MIN} to ${SIZE_MAX}.` : ""}${mp > 1.6 ? " Big sizes take longer, and SDXL can repeat subjects." : ""}`);
    ref.styles.forEach((el, i) => { const on = f.style === STYLES[i].id; toggle(el, "on", on); el.setAttribute("aria-pressed", String(on)); });
    // Advanced values
    setValue(ref.steps, f.steps); setValue(ref.cfg, f.cfg); setValue(ref.guidance, f.guidance); setValue(ref.negative, f.negative); setValue(ref.seed, f.seed);
    ref.cfgF.hidden = flux; ref.negativeF.hidden = flux; ref.guidanceF.hidden = !flux;
    for (const [select, list, value] of [[ref.sampler, G.options.samplers, f.sampler], [ref.scheduler, G.options.schedulers, f.scheduler]]) {
      const names = list?.length ? [...list] : [value];
      if (value && !names.includes(value)) names.push(value);
      if (select.dataset.names !== JSON.stringify(names)) {
        select.dataset.names = JSON.stringify(names);
        place(select, names.map(name => h("option", {value: name, text: name})));
      }
      setValue(select, value);
    }
    const model = family?.base_models.find(m => m.id === f.model);
    setText(ref.summary, `${model?.label || f.model} · ${f.steps} steps`);
    setText(ref.final, previewPrompt(G) || "Your prompt, with the trigger words added");
    const modelSig = JSON.stringify([G.options.families.map(x => [x.id, x.missing, x.base_models]), f.model]);
    if (ref.models.dataset.sig !== modelSig) { ref.models.dataset.sig = modelSig; place(ref.models, modelGroups()); }
    syncLoras();
    syncStatus();
  }

  function modelGroups() {
    // SD 1.5 is never suggested: its group shows only when a base model of it is installed.
    return G.options.families.filter(x => FAMILIES.includes(x.id) && (x.id !== "sd15" || x.base_models.some(m => m.installed))).map(family => {
      const installed = family.base_models.filter(m => m.installed);
      let body;
      if (!installed.length) body = h("p", {class: "gen-small gen-why"}, `No ${family.label} base model is installed. `, h("a", {href: "#models", "data-open-section": "models", text: "Get one in Models"}), ".");
      else if (family.id === "flux1" && family.missing.length) body = h("p", {class: "gen-small gen-why"}, `FLUX.1 also needs ${family.missing.join(", ")}. `, h("a", {href: "#models", "data-open-section": "models", text: "Get it in Models"}), ".");
      else body = h("div", {class: "gen-opts gen-opts-tight", role: "group", "aria-label": `${family.label} base models`}, installed.map(m => {
        const on = G.form.model === m.id;
        return h("button", {type: "button", class: `gen-opt${on ? " sel" : ""}`, key: `bm:${m.id}`, "aria-pressed": String(on), on: {click: () => { selectModel(G, family.id, m.id); syncForm(); }}}, h("b", {text: m.label}));
      }));
      return h("div", {class: "gen-mgroup"}, h("div", {class: "gen-small gen-mhead", text: family.label}), body);
    });
  }

  // The LoRA chain, the search results and their hints. Rebuilt only when their signature changes.
  function syncLoras() {
    const f = G.form, ref = R.f, chain = f.chain;
    setText(ref.dropped, G.dropped); ref.dropped.hidden = !G.dropped;
    const chainSig = JSON.stringify([chain.map(c => [c.name, chainTitle(G, c.name)]), G.loras.map(l => [l.name, l.family])]);
    if (ref.chain.dataset.sig !== chainSig) {
      ref.chain.dataset.sig = chainSig;
      place(ref.chain, chain.map(c => {
        const lora = G.loras.find(l => l.name === c.name);
        const out = h("output", {text: Number(c.strength).toFixed(2)});
        const slider = h("input", {type: "range", min: 0, max: 1.5, step: 0.05, value: String(c.strength), key: `str:${c.name}`, "aria-label": `Strength of ${chainTitle(G, c.name)}`, on: {input: () => { c.strength = Number(slider.value); setText(out, c.strength.toFixed(2)); }}});
        return h("div", {class: "gen-lchain"},
          h("div", {class: "gen-lhead"}, h("div", {class: "gen-lname"}, h("b", {text: chainTitle(G, c.name)}), h("span", {class: "gen-small", text: lora ? (lora.family_label || "Base model unknown") : "Not in your LoRA list"})),
            h("button", {type: "button", class: "gen-x", key: `rm:${c.name}`, "aria-label": `Remove ${chainTitle(G, c.name)}`, text: "×", on: {click: () => { f.chain = f.chain.filter(x => x !== c); syncForm(); }}})),
          h("div", {class: "gen-srow"}, h("span", {class: "gen-small", text: "Strength"}), slider, out));
      }), "search");
    }
    const q = G.search.trim().toLowerCase(), names = new Set(chain.map(c => c.name));
    const all = loraEntries(G), fit = all.filter(e => !e.lora.family || e.lora.family === f.family);
    const pool = fit.filter(e => !e.files.some(x => names.has(x)));
    const hits = q ? pool.filter(e => `${e.title} ${e.lora.label} ${e.lora.name} ${(e.lora.trigger_words || []).join(" ")}`.toLowerCase().includes(q)) : pool;
    const hidden = all.length - fit.length, full = chain.length >= 4;
    // With no LoRA in the chain and nothing typed, the picker is a tile grid. Typing shows the result list; a chain shows up to 4 rows to add.
    const grid = !chain.length && !q, limit = chain.length ? 4 : 5;
    const note = grid ? `Or search all ${fit.length} LoRAs` : chain.length ? "Search to add another LoRA" : "Search your LoRAs";
    ref.count.hidden = !chain.length;
    setText(ref.count, `${chain.length} of 4 LoRAs used${full || !pool.length ? "" : ". Add another below."}`);
    if (ref.search.placeholder !== note) ref.search.placeholder = note;
    ref.search.setAttribute("aria-label", note);
    const tiles = grid && !G.lorasError ? pool.slice(0, 7) : [];
    const gridSig = JSON.stringify([grid && !G.lorasError, tiles.map(e => [e.lora.name, e.title, e.note, e.record?.dataset_info?.preview_files?.[0] || ""]), !chain.length]);
    if (ref.grid.dataset.sig !== gridSig) {
      ref.grid.dataset.sig = gridSig;
      const tile = (key, label, sub, pressed, thumb, onClick) => h("button", {type: "button", class: `gen-tile${pressed ? " sel" : ""}`, key: `tile:${key}`, title: label, "aria-pressed": String(pressed), on: {click: onClick}},
        thumb, h("span", {class: "gen-tname"}, h("b", {text: label}), h("span", {class: "gen-small", text: sub})));
      const none = tile("none", "No LoRA", "Just the base model", !chain.length, h("span", {class: "gen-tth gen-tth-none", "aria-hidden": "true", text: "∅"}), () => {});
      place(ref.grid, grid && !G.lorasError ? [none, ...tiles.map(e => tile(e.lora.name, e.title, e.note, false, loraThumb(e), () => { f.chain.push({name: e.lora.name, strength: 1}); G.search = ""; ref.search.value = ""; syncForm(); ref.search.focus({preventScroll: true}); }))] : [], "search");
    }
    ref.grid.hidden = !(grid && !G.lorasError);
    const resSig = JSON.stringify([grid, hits.slice(0, limit).map(e => [e.lora.name, e.title, e.note]), hits.length, hidden, full, G.lorasError, G.loras.length]);
    if (ref.results.dataset.sig !== resSig) {
      ref.results.dataset.sig = resSig;
      const rows = grid && !G.lorasError ? [] : hits.slice(0, limit).map(e => h("div", {class: "gen-lres", role: "listitem"},
        h("div", {class: "gen-lname"}, h("b", {text: e.title}), h("span", {class: "gen-small", text: e.lora.family ? (e.lora.trigger_words?.length ? `Trigger: ${e.lora.trigger_words.join(", ")}` : e.note) : "Base model unknown"})),
        h("button", {type: "button", class: "btn", key: `add:${e.lora.name}`, text: "Add", disabled: full, "aria-label": `Add ${e.title}`, on: {click: () => { f.chain.push({name: e.lora.name, strength: 1}); G.search = ""; ref.search.value = ""; syncForm(); ref.search.focus({preventScroll: true}); }}})));
      const notes = [G.lorasError ? "The LoRA list could not load." : !G.loras.length ? "No LoRAs yet. LoRAs you train or download show here."
        : !hits.length ? (q ? "No LoRA matches." : chain.length ? "No more LoRAs for this base model." : "") : hits.length > limit && (q || chain.length) ? `Showing ${limit} of ${hits.length}. Keep typing to narrow it.` : "",
        hidden ? `${hidden} LoRA${hidden === 1 ? " is" : "s are"} hidden: made for another model family.` : "", full ? "4 LoRAs is the most Generate uses at once." : ""].filter(Boolean);
      place(ref.results, [...rows, ...notes.map(n => h("p", {class: "gen-small gen-note-line", text: n}))], "search");
    }
    const words = chainWords(G);
    ref.trigger.hidden = !chain.length;
    setText(ref.trigger, words.length ? `Trigger words are added for you: ${words.join(", ")}.` : "Trigger words are added for you when a LoRA has them.");
  }

  // Poll-safe: only the two notes, the Generate button and its reason change.
  function syncStatus() {
    if (!R.f) return;
    const reason = blocker(G), f = R.f;
    f.go.setAttribute("aria-disabled", String(!!reason));
    setText(f.go, G.submitting ? "Sending…" : "Generate");
    setText(f.goNote, G.error || (reason === true ? "" : reason) || "1 image. Press Ctrl+Enter to generate.");
    toggle(f.goNote, "err", !!G.error);
    R.trainNote.hidden = !G.training;
    const down = comfyDown(G);
    R.comfyNote.hidden = !down;
    setText(R.comfyText, G.starting ? "Starting ComfyUI… this takes a short while." : "ComfyUI is not running. Generate needs it.");
    R.comfyStart.setAttribute("aria-disabled", String(G.starting));
    setText(R.comfyStart, G.starting ? "Starting…" : "Start ComfyUI");
  }

  /* ---------- Page states ---------- */
  function renderPage(patchForm = true) {
    const ready = !!G.options, family = firstSelectable(G);
    R.loading.hidden = ready || !!G.optionsError;
    R.error.hidden = !G.optionsError;
    setText(R.errorText, G.optionsError);
    const usable = ready && !!family;
    R.empty.hidden = !(ready && !family);
    R.form.hidden = !usable;
    if (ready && !family) {
      const fam = G.options.families, flux = fam.find(x => x.id === "flux1");
      const dl = G.download, fluxOnly = flux?.base_models.some(m => m.installed) && flux.missing.length;
      setText(R.emptyTitle, dl ? `Downloading ${dl.label}${Number.isFinite(dl.progress) ? ` · ${Math.round(dl.progress)}%` : ""}` : "Get a base model first");
      // A LoRA from the LoRAs page waits for the base model; say so, so it is not lost silently.
      const waiting = window.pendingGenerateLora ? " Your LoRA goes into the chain when a base model is installed." : "";
      setText(R.emptyText, (dl ? "Generate is ready when the download ends. You can leave this page." : fluxOnly
        ? `FLUX.1 also needs ${flux.missing.join(", ")}. Get it on the Models page, or pick a base model of another family.`
        : "Generate needs a base model: SDXL or FLUX.1. Download one on the Models page.") + waiting);
      setText(R.emptyGo, dl ? "Open Models" : "Get a base model");
    }
    if (usable && !G.form.model) {
      const start = startingPick(G, G.startModel);
      if (start) selectModel(G, start.family.id, start.model);
      else selectModel(G, family.id, family.base_models.find(m => m.installed).id);
      if (G.pending) { G.pending(); G.pending = null; }
    }
    // The chosen model can vanish (deleted file): pick again.
    if (usable && !selectable(familyOf(G, G.form.family))) { G.form.model = ""; return renderPage(patchForm); }
    R.dl.hidden = !(G.download && usable);
    if (G.download) setText(R.dl, `Downloading ${G.download.label}${Number.isFinite(G.download.progress) ? ` · ${Math.round(G.download.progress)}%` : ""}. It shows under Base model when it is done.`);
    if (usable && patchForm) syncForm(); else syncStatus();
    renderJobs();
  }

  /* ---------- Stage ---------- */
  function renderJobs() {
    if (!R.stage) return;
    renderStage(); renderHistory();
    const m = stageModel(G);
    setText(R.live, G.error || liveLine(m.job, m.stale));
  }
  const frameStyle = req => `aspect-ratio:${req?.width || 1} / ${req?.height || 1}`;
  const phaseOf = job => !job ? "empty" : isActive(job) ? "live" : job.status === "succeeded" ? "done" : "end";

  function renderStage() {
    const m = stageModel(G), key = `${m.job?.id || ""}:${phaseOf(m.job)}`, ref = R.s;
    // Banner: stays in place; only its text and visibility change.
    ref.banner.hidden = !m.banner;
    if (m.banner) setText(ref.banner, `Next image · ${m.activeStale ? "no answer for a while" : stepText(m.active) || phaseText(m.active)} · Watch`);
    if (R.stage.dataset.key !== key) {
      R.stage.dataset.key = key;
      const built = !m.job ? buildEmpty() : isActive(m.job) ? buildLive(m.job) : buildEnd(m.job);
      ref.cur = built;
      place(ref.body, [built.node], "primary");
    }
    patchStage(ref.cur, m);
  }
  function buildEmpty() {
    const f = G.form, size = f.w && f.h ? {width: f.w, height: f.h} : null;
    return {kind: "empty", node: h("div", {class: "gen-card gen-stage"}, h("div", {class: "gen-sh"}, h("b", {text: "Your image appears here"})),
      h("div", {class: "gen-frame empty", style: frameStyle(size)}, h("div", {class: "gen-ph"}, h("span", {text: "Describe your image in the form, then press Generate."}))))};
  }
  function pillsFor(job) {
    const r = job.request;
    return h("div", {class: "gen-pills"}, pill(job.label || r.base_model), r.loras.map(l => pill(`${loraName(G, l.name)} · ${Number(l.strength).toFixed(2)}`, "lora")),
      pill(`${r.width} × ${r.height}`), pill(`seed ${r.seed}`));
  }
  function promptOf(job) { return splitStyle(job.request.prompt || "").text; }

  function buildLive(job) {
    const ref = {kind: "live", id: job.id};
    ref.title = h("b", {text: "Making your image"});
    ref.stop = h("button", {type: "button", class: "btn", key: "primary", text: "Stop", on: {click: () => stopJob(job.id)}});
    ref.step = h("span", {class: "gen-step-text"});
    ref.fill = h("i", {});
    ref.bar = h("div", {class: "gen-bar"}, ref.fill);
    ref.err = h("p", {class: "gen-inline-err", role: "alert", hidden: true});
    ref.node = h("div", {class: "gen-card gen-stage"}, h("div", {class: "gen-sh"}, ref.title, h("span", {class: "gen-sp"}), ref.stop),
      h("div", {class: "gen-frame busy", style: frameStyle(job.request)}, h("div", {class: "gen-prog"}, ref.step, ref.bar)),
      ref.err, h("div", {class: "gen-meta"}, h("p", {class: "gen-p", text: promptOf(job)}), pillsFor(job)));
    return ref;
  }
  function buildEnd(job) {
    const ref = {kind: phaseOf(job), id: job.id}, done = job.status === "succeeded";
    ref.err = h("p", {class: "gen-inline-err", role: "alert", hidden: true});
    ref.save = h("button", {type: "button", class: "btn primary", key: "primary", on: {click: () => saveJob(job.id)}});
    ref.warns = h("ul", {class: "gen-warns"}, (job.warnings || []).map(w => h("li", {text: w})));
    ref.warns.hidden = !(job.warnings || []).length;
    const actions = h("div", {class: "gen-acts"},
      done ? ref.save : btn("Try again", () => again(job), {class: "btn primary", key: "primary"}),
      done ? btn("Generate again", () => again(job)) : null,
      btn("Reuse settings", () => reuse(job)),
      btn("Open in ComfyUI", () => openJobInComfy(job)),
      btn("Delete", () => deleteJob(job), {class: "btn danger"}));
    ref.node = h("div", {class: "gen-card gen-stage"},
      done ? h("div", {class: "gen-frame", style: frameStyle(job.request)}, h("img", {src: job.image_url, alt: promptOf(job) || "Generated image"}))
        : h("div", {class: "gen-frame empty fail", style: frameStyle(job.request)}, h("div", {class: "gen-ph"}, h("b", {text: job.status === "failed" ? "The image failed" : job.status === "cancelled" ? "Stopped" : "Interrupted"}), h("span", {text: endText(job)}))),
      ref.warns, ref.err, h("div", {class: "gen-meta"}, h("p", {class: "gen-p", text: promptOf(job)}), pillsFor(job)), actions);
    return ref;
  }
  function patchStage(ref, m) {
    const job = m.job;
    if (!ref || !job || ref.id !== job.id) return;
    const err = G.stageError?.id === job.id ? G.stageError.text : "";
    if (ref.err) { setText(ref.err, err); ref.err.hidden = !err; }
    if (ref.kind === "live") {
      const total = job.steps_total, pct = job.status === "running" && total ? Math.min(100, (job.step || 0) / total * 100) : 0;
      setText(ref.step, m.stale ? staleText(job) : phaseText(job));
      toggle(ref.step, "stale", m.stale);
      toggle(ref.bar, "stale", m.stale); toggle(ref.bar, "wait", !m.stale && !pct);
      ref.fill.style.width = `${pct}%`;
      ref.stop.setAttribute("aria-disabled", String(job.status === "stopping" || G.busy.has(`stop:${job.id}`)));
    } else if (ref.kind === "done") {
      const saved = !!job.gallery, busy = G.busy.has(`save:${job.id}`);
      setText(ref.save, saved ? "Saved to Gallery" : busy ? "Saving…" : "Save to Gallery");
      ref.save.setAttribute("aria-disabled", String(saved || busy)); ref.save.setAttribute("aria-pressed", String(saved));
    }
  }

  /* ---------- History strip ---------- */
  function renderHistory() {
    const jobs = [...G.jobs.filter(isActive), ...G.jobs.filter(j => !isActive(j))].slice(0, 60), shown = stageModel(G).job;
    const stale = job => isStale(G, job);
    R.histWrap.hidden = !jobs.length;
    setText(R.histCount, `${G.jobs.length} image${G.jobs.length === 1 ? "" : "s"} · select one to open it`);
    const ids = jobs.map(j => j.id).join(",");
    for (const [id] of R.thumbs) if (!jobs.some(j => j.id === id)) R.thumbs.delete(id);
    for (const job of jobs) {
      let t = R.thumbs.get(job.id);
      if (!t) {
        t = {img: null, badge: h("span", {class: "gen-badge"})};
        t.btn = h("button", {type: "button", class: "gen-th", key: `th:${job.id}`, on: {click: () => { G.selected = job.id; G.stageError = null; renderJobs(); }}}, t.badge);
        R.thumbs.set(job.id, t);
      }
      t.job = job;
      const on = shown?.id === job.id, label = promptOf(job);
      toggle(t.btn, "on", on); t.btn.setAttribute("aria-pressed", String(on));
      toggle(t.btn, "live", isActive(job));
      t.btn.setAttribute("aria-label", `${stale(job) ? "Image in progress, no answer for a while" : isActive(job) ? "Image in progress" : "Open image"}: ${label}`);
      toggle(t.badge, "stale", stale(job));
      if (job.image_url && !t.img) { t.img = h("img", {src: job.image_url, alt: "", loading: "lazy"}); t.btn.prepend(t.img); }
      setText(t.badge, stale(job) ? "?" : job.status === "running" && job.steps_total ? `${job.step || 0}/${job.steps_total}` : isActive(job) ? "Queued"
        : job.status === "succeeded" ? (job.gallery ? "✓" : "") : "!");
      t.badge.hidden = !t.badge.textContent;
      toggle(t.badge, "ok", job.status === "succeeded"); toggle(t.badge, "bad", ["failed", "interrupted", "cancelled"].includes(job.status));
    }
    if (R.hist.dataset.ids !== ids) { R.hist.dataset.ids = ids; place(R.hist, jobs.map(j => R.thumbs.get(j.id).btn)); }
  }

  /* ---------- Actions ---------- */
  const post = (url, body) => G.screen.json(url, {method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body ?? {})});
  const upsert = job => { const i = G.jobs.findIndex(j => j.id === job.id); if (i < 0) G.jobs.unshift(job); else G.jobs[i] = job; };

  async function submit() {
    if (G.submitting || blocker(G)) return;
    const screen = G.screen;
    // One click, one job: a quick retry of the same click and body keeps the job_id. After a minute a click is new.
    const probe = JSON.stringify(requestBody(G, ""));
    if (!G.click || G.click.sig !== probe || Date.now() - G.click.at > 60000) G.click = {id: newJobId(), sig: probe, at: Date.now()};
    G.submitting = true; G.error = ""; syncStatus();
    try {
      const job = await post("/api/generate/jobs", requestBody(G, G.click.id));
      G.click = null; G.selected = null; G.stageError = null;
      upsert(job);
      G.posted = {job, at: Date.now()};
      G.at.jobs = 0;
    } catch (error) {
      if (!screen.active) return;
      const {text, definite} = errorText(error);
      if (definite) G.click = null;
      G.error = text;
    }
    G.submitting = false;
    renderJobs(); syncStatus();
  }
  async function jobAction(key, job, run) {
    if (G.busy.has(key)) return;
    const screen = G.screen;
    G.busy.add(key); G.stageError = null; renderJobs();
    try { await run(); }
    catch (error) {
      if (!screen.active) return;
      G.stageError = {id: job.id, text: errorText(error).text};
      if (/409/.test(String(error?.message)) || errorText(error).definite) G.at.jobs = 0;
    }
    G.busy.delete(key);
    renderJobs();
  }
  const jobOf = id => G.jobs.find(j => j.id === id);
  const stopJob = id => jobOf(id)?.status === "stopping" ? null : jobAction(`stop:${id}`, {id}, async () => upsert(await post(`/api/generate/jobs/${id}/cancel`)));
  const saveJob = id => jobOf(id)?.gallery ? null : jobAction(`save:${id}`, {id}, async () => upsert(await post(`/api/generate/jobs/${id}/gallery`)));
  function deleteJob(job) {
    if (!window.confirm?.("Delete this image? It is gone for good.")) return;
    return jobAction(`delete:${job.id}`, job, async () => {
      await G.screen.json(`/api/generate/jobs/${job.id}`, {method: "DELETE"});
      G.jobs = G.jobs.filter(j => j.id !== job.id);
      if (G.selected === job.id) G.selected = null;
    });
  }
  function reuse(job, keepSeed = true) {
    if (!applyRequest(G, job.request, keepSeed)) { G.stageError = {id: job.id, text: "That base model is not installed any more. Pick another one under Advanced."}; renderJobs(); return false; }
    syncForm(); renderJobs();
    return true;
  }
  function again(job) { if (reuse(job, false)) submit(); }
  async function openInComfy(getWorkflow, download) {
    try {
      const workflow = await getWorkflow();
      window.pendingComfyWorkflow = {workflow, kind: "generate", token: window.randomHexId(), ...(download ? {download} : {})};
      window.loadSection("comfyui");
    } catch (error) { if (G?.screen.active) { G.error = errorText(error).text; renderJobs(); syncStatus(); } }
  }
  const openJobInComfy = job => openInComfy(() => G.screen.json(`/api/generate/jobs/${job.id}/workflow`), `/api/generate/jobs/${job.id}/workflow`);
  async function openFormInComfy() {
    if (!G.form.prompt.trim()) { G.error = "Describe what you want to see first."; syncStatus(); return; }
    G.error = ""; setText(R.f.comfyNote, "Preparing the workflow…");
    await openInComfy(async () => (await post("/api/generate/workflow", requestBody(G, newJobId()))).workflow);
    if (G?.screen.active) setText(R.f.comfyNote, "");
  }
  async function startComfy() {
    if (G.starting) return;
    const screen = G.screen;
    G.starting = true; G.error = ""; syncStatus();
    try { await post("/api/services/comfy/start"); G.at.ctx = 0; }
    catch (error) { if (!screen.active) return; G.starting = false; G.error = `ComfyUI did not start. ${errorText(error).text}`; }
    syncStatus();
  }

  /* ---------- Loading and polling ---------- */
  async function refreshJobs(screen) {
    const started = G.at.jobs = Date.now();
    try {
      const data = await screen.json("/api/generate/jobs");
      G.jobs = data.jobs || []; G.pollFailures = 0;
      // A poll sent before a new job's POST answered does not know that job yet: keep it.
      if (G.posted && started < G.posted.at && !G.jobs.some(j => j.id === G.posted.job.id)) G.jobs.unshift(G.posted.job);
    } catch (error) {
      if (!screen.active) return;
      G.pollFailures += 1;
    }
    if (screen.active && G.screen === screen) { renderJobs(); syncStatus(); }
  }
  async function refreshContext(screen) {
    G.at.ctx = Date.now();
    let reload = false;
    const [comfy, activity] = await Promise.allSettled([screen.json("/api/comfy/status"), screen.json("/api/activity")]);
    if (!screen.active || G.screen !== screen) return;
    if (comfy.status === "fulfilled") {
      const status = comfy.value?.status || "unknown", was = G.comfy;
      G.comfy = status;
      if (status === "running") G.starting = false;
      if (status === "running" && (was !== "running" || G.options?.comfy === false)) { await loadOptions(screen); reload = true; }
    }
    if (activity.status === "fulfilled") {
      const items = activity.value?.items || [];
      G.training = items.some(i => i.kind === "training" && i.state === "running");
      const dl = items.find(i => i.kind === "download" && i.state === "running"), was = G.download;
      G.download = dl ? {label: dl.label, progress: dl.progress} : null;
      // A finished download can be a new base model, text encoder or LoRA: read both lists again.
      if (was && !dl) { await Promise.all([loadOptions(screen), loadLoras(screen)]); reload = true; }
    }
    if (screen.active && G.screen === screen) renderPage(reload);
  }
  async function loadOptions(screen) {
    try {
      const options = await screen.json("/api/generate/options");
      G.options = options; G.optionsError = "";
    } catch (error) {
      if (!screen.active) return;
      if (!G.options) G.optionsError = `The model list did not load. ${errorText(error).definite ? errorText(error).text : "Check that ControlPilot is running, then try again."}`;
    }
  }
  // Settings → General "Starting base model". A failed read means no preference.
  async function loadStartModel(screen) {
    const settings = await screen.json("/api/settings").catch(() => { screen.check(); return null; });
    G.startModel = typeof settings?.starting_base_model === "string" ? settings.starting_base_model : null;
  }
  async function loadLoras(screen) {
    // The library only adds names and thumbnails: when it fails, the tiles come from /api/loras alone.
    const [loras, library] = await Promise.all([screen.json("/api/loras").catch(() => { screen.check(); return null; }), screen.json("/api/lora-library").catch(() => null)]);
    if (loras || !G.loras.length) { G.loras = Array.isArray(loras?.loras) ? loras.loras : []; G.lorasError = !loras; }
    if (Array.isArray(library?.loras)) G.library = library.loras;
  }
  async function loadAll(screen) {
    G.optionsError = ""; renderPage();
    await Promise.all([loadOptions(screen), loadLoras(screen), loadStartModel(screen)]);
    screen.check();
    renderPage();
    takePendingRequest();
    takePendingLora();
    await Promise.all([refreshJobs(screen), refreshContext(screen)]);
  }
  // "Generate again" in the Gallery leaves {request, missing}. Fill the form, show what is missing, never submit.
  function takePendingRequest() {
    const pending = window.pendingGenerateRequest;
    if (!pending || !G.options || !G.form.model) return;
    window.pendingGenerateRequest = null;
    const notes = (pending.missing || []).map(text => /[.!?]$/.test(text) ? text : `${text}.`);
    if (pending.request && applyRequest(G, pending.request, true)) { syncForm(); R.f.prompt.focus?.(); }
    else if (pending.request) {
      // The base model is not installed: keep the prompt, so the words are not lost.
      Object.assign(G.form, {prompt: pending.request.prompt || "", style: "none"});
      syncForm();
      if (!notes.length) notes.push("The base model of this image is not installed. Pick another one under Advanced.");
    }
    G.error = notes.join(" ");
    syncStatus();
  }

  // "Generate with it" on the LoRAs page leaves the LoRA's file name. Add it to the chain at strength 1, never submit.
  function takePendingLora() {
    const file = window.pendingGenerateLora;
    // With no base model the LoRA waits; the empty state names it (see renderPage).
    if (!file || !G.options || !G.form.model) return;
    window.pendingGenerateLora = null;
    const lora = G.loras.find(l => l.name === file);
    const say = text => { G.error = text; syncStatus(); };
    if (!lora) return say("This LoRA is not in the Generate list yet. Open Models to check that its file is installed.");
    if (lora.family && lora.family !== G.form.family) {
      const family = familyOf(G, lora.family), base = selectable(family) && family.base_models.find(m => m.installed);
      if (!base) return say(`${lora.label} is made for ${lora.family_label || lora.family}. Install a ${lora.family_label || lora.family} base model in Models to use it.`);
      selectModel(G, family.id, base.id);
    }
    if (G.form.chain.some(c => c.name === lora.name)) return syncForm();
    if (G.form.chain.length >= 4) return say("The LoRA chain is full. Remove one, then add this LoRA.");
    G.form.chain.push({name: lora.name, strength: 1});
    G.error = "";
    syncForm(); syncStatus();
  }

  window.initGenerate = async function (screen = window.createScreenLifecycle()) {
    G = {screen, options: null, optionsError: "", loras: [], library: null, lorasError: false, jobs: [], pollFailures: 0, posted: null, selected: null, comfy: "unknown",
      starting: false, training: false, download: null, submitting: false, click: null, busy: new Set(), error: "", dropped: "", search: "",
      stageError: null, at: {jobs: Date.now(), ctx: Date.now()}, pending: null,
      form: {family: "", model: "", prompt: "", style: "none", shape: "square", w: 1024, h: 1024, steps: 30, cfg: 4.5, guidance: 3.5, negative: "", sampler: "", scheduler: "", seed: "", chain: []}};
    const el = id => document.getElementById(id);
    R = {root: el("gen-page"), form: el("gen-form"), loading: el("gen-loading"), error: el("gen-error"), errorText: el("gen-error-text"),
      empty: el("gen-empty"), emptyTitle: el("gen-empty-title"), emptyText: el("gen-empty-text"), emptyGo: el("gen-empty-go"),
      dl: el("gen-note-dl"), trainNote: el("gen-note-train"), comfyNote: el("gen-note-comfy"), comfyText: el("gen-note-comfy-text"), comfyStart: el("gen-start-comfy"),
      live: el("gen-live"), stage: el("gen-stage"), histWrap: el("gen-hist-wrap"), hist: el("gen-hist"), histCount: el("gen-hist-count"), thumbs: new Map()};
    if (!R.root || !R.form || !R.stage) return;
    screen.onCleanup(() => { if (G?.screen === screen) { G = null; R = null; } });
    const pendingJob = window.pendingGenerateJob;
    if (pendingJob) { G.selected = pendingJob; window.pendingGenerateJob = null; }
    R.s = {banner: h("button", {type: "button", class: "gen-banner", key: "banner", hidden: true, on: {click: () => { G.selected = null; renderJobs(); }}}), body: h("div", {})};
    R.stage.replaceChildren(R.s.banner, R.s.body);
    R.comfyStart.addEventListener("click", startComfy);
    el("gen-retry").addEventListener("click", () => loadAll(screen));
    buildForm();
    // An old error must not hide the current reason: any edit of the form clears it.
    const edited = event => { if (G?.error && event.target !== R.f.go && event.target !== R.f.comfyBtn) { G.error = ""; syncStatus(); } };
    for (const name of ["input", "change", "click"]) R.form.addEventListener(name, edited);
    // One tick every 1.5 s. A task runs when its own interval is due: jobs 1.5 s while one is active, else 10 s.
    screen.poll(async () => {
      if (G?.screen !== screen) return;
      const now = Date.now(), wait = G.jobs.some(isActive) ? 1500 : 10000, ctxWait = G.starting || comfyDown(G) ? 3000 : 10000;
      const tasks = [];
      if (now - G.at.jobs >= wait - 200) tasks.push(refreshJobs(screen));
      if (now - G.at.ctx >= ctxWait - 200) tasks.push(refreshContext(screen));
      await Promise.all(tasks);
    }, 1500);
    await loadAll(screen);
  };
  window.stopGenerate = () => { G = null; R = null; };
  window.generatePage = {startingPick, requestBody, stageModel, selectModel, applyRequest, finalPrompt, formProblem, blocker, splitStyle, errorText,
    refreshJobs: () => refreshJobs(G.screen), refreshContext: () => refreshContext(G.screen), submit, state: () => G, refs: () => R, syncForm, renderPage};
})();
