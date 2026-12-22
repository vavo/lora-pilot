// LoRA page (v6, L2): New LoRA and one page per LoRA with its four stages. Mounted by loras.js on #loras/new and #loras/<id>/<stage>.
// Pure rules live in lora-flow-logic.js. The list, rename, download and delete live in loras.js (window.lorasShared).
(() => {
  let P = null;
  const F = () => window.loraFlowLogic;
  const $json = {"Content-Type": "application/json"};
  const send = (screen, url, method, body) => screen.json(url, {method, headers: $json, body: JSON.stringify(body)});
  // replaceChildren writes the text "null" for a null child; this drops it.
  const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k != null && k !== false));
  const dsLabel = name => String(name || "").replace(/^\d+_/, "");
  // lora-build-stage.js holds the generate form and the build view. It reads the page through this getter, never a copy.
  const {genState, loadPreflight, genFields, genReady, startBuild, buildStage} = window.loraBuildStage({get P() { return P; }, send, fill, dsLabel, setItem, refresh, F});
  // lora-runs-done.js holds the finished view of the Runs stage: checkpoint samples and the compare grid.
  const {controller: runsDone} = window.loraRunsDone({get P() { return P; }, send, F});
  const previewUrl = (dataset, file) => `/api/datasets/${encodeURIComponent(dataset)}/preview?file=${encodeURIComponent(file)}`;
  // lora-photos-stage.js holds the photo grid of the Dataset stage and the "My photos" dataset.
  const {photosView, makeOwnDataset} = window.loraPhotosStage({get P() { return P; }, send, fill, dsLabel, previewUrl, refresh, F});
  const ago = iso => {
    const t = Date.parse(iso || "");
    if (!t) return "";
    const s = Math.max(0, (Date.now() - t) / 1000);
    for (const [size, name] of [[31536000, "year"], [2592000, "month"], [86400, "day"], [3600, "hour"], [60, "minute"]]) if (s >= size) { const n = Math.floor(s / size); return `${n} ${name}${n === 1 ? "" : "s"} ago`; }
    return "just now";
  };
  // The last line of a run's log: the real reason when the run has no error text.
  const lastLine = detail => [...(detail?.lines || [])].reverse().find(l => String(l).trim() && String(l).length < 300) || "";
  const KIND_LABELS = {person: "Person", character: "Character", style: "Style"};
  const KINDS = [["person", "Person", "A real face or a likeness"], ["character", "Character", "A creature, robot, mascot"], ["style", "Style", "A look across many subjects"]];
  const TRIGGER = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

  // One call with an end: after ms the request is dropped and the error says so. A page that is left drops it too.
  async function bounded(screen, key, ms, url, options) {
    const read = screen.latest(key);
    let timer;
    const end = new Promise((_, reject) => { timer = setTimeout(() => { read.dispose(); reject(new Error("ControlPilot did not answer in time.")); }, ms); });
    try { return await Promise.race([read.json(url, options), end]); }
    finally { clearTimeout(timer); }
  }
  const PULL_LIVE = ["running", "queued"];
  async function startPull(screen, id) {
    const job = await bounded(screen, "pull-" + id, 15000, `/api/models/${encodeURIComponent(id)}/pull/start`, {method: "POST", headers: $json, body: "{}"});
    if (!PULL_LIVE.includes(job?.state) && job?.state !== "done") throw new Error(job?.error || job?.last_line || "The download did not start.");
    return job;
  }
  async function getBases(screen, family) {
    try { return ((await screen.json(`/api/training/base-models?family=${encodeURIComponent(family || "sdxl")}`)).models || []).filter(m => m && typeof m === "object").map((m, i) => [m, i]).sort((a, b) => (b[0].installed - a[0].installed) || (a[1] - b[1])).map(x => x[0]); } catch (error) { return null; }
  }
  // The two v6 cards of New LoRA. Each one sets the base model and the look of the generated takes.
  const BASE_CARDS = [{id: "photo", base: "realvisxl-v5", style: "photo", title: "Photo", text: "SDXL · RealVisXL v5. Best for people."},
    {id: "illustration", base: "sdxl-base", style: "illustration", title: "Illustration", text: "SDXL base. Best for drawn styles."}];
  const defaultBase = bases => (bases || []).find(b => b.installed) || (bases || [])[0] || null;

  // A confirm dialog in the L1 dialog style. Resolves true or false.
  function confirmDialog(title, text, ok, danger) {
    const {h} = P.sh;
    return new Promise(resolve => {
      const dialog = h("dialog", {class: "lp-dialog", "aria-label": title});
      let open = true, unlink = null;
      const done = value => { if (!open) return; open = false; unlink?.(); dialog.close(); dialog.remove(); resolve(value); };
      unlink = P.screen.onCleanup(() => done(false));  // The page hides: the dialog closes and confirms nothing.
      dialog.addEventListener("cancel", event => { event.preventDefault(); done(false); });
      dialog.append(h("h3", {text: title}), h("p", {class: "lp-note", text}),
        h("div", {class: "lp-dialog-actions"}, h("button", {type: "button", class: "btn", text: "Cancel", on: {click: () => done(false)}}), h("button", {type: "button", class: `btn ${danger ? "danger" : "primary"}`, text: ok, on: {click: () => done(true)}})));
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  function hide() {
    if (!P) return;
    P.screen.dispose();
    P.root?.replaceChildren();
    P = null;
  }

  async function show(route, ctx) {
    hide();
    const screen = ctx.screen.latest("lora-page");
    P = {ctx, sh: ctx.shared, screen, route, root: document.getElementById("lw-root"), item: null, bases: null, stage: null, view: null, menu: false, renaming: false, renameError: "", last: "", writes: 0, note: window.pendingLorasNote || "", noteLink: window.pendingLorasNoteLink || null};
    window.pendingLorasNote = null; window.pendingLorasNoteLink = null;
    const {h} = P.sh;
    fill(P.root, h("p", {class: "lp-note", text: "Loading…"}));
    if (route.view === "new") return renderNew();
    let item;
    try {
      [item, P.bases] = await Promise.all([screen.json(`/api/lora-library/${route.id}`), Promise.resolve(null)]);
    } catch (error) {
      if (!screen.active) return;
      fill(P.root, crumb("LoRA"), h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "This LoRA did not load."}), h("p", {text: P.sh.errorText(error)}), h("a", {class: "btn", href: "#loras", text: "Back to Training"})));
      return;
    }
    if (!screen.active) return;
    if (item.source !== "trained") { ctx.go("#loras", true); return; }
    P.item = item;
    P.bases = await getBases(screen, item.family);
    if (!screen.active) return;
    renderItem();
  }

  const crumb = name => { const {h} = P.sh; return h("nav", {class: "lw-crumb", "aria-label": "Breadcrumb"}, h("a", {href: "#loras", text: "Training"}), h("span", {"aria-hidden": "true", text: "›"}), h("span", {text: name})); };

  // ---- LoRA page ----
  // A fixed switch, not a lookup by the route's name: a name from the URL never picks the function to call.
  function stageView(stage) {
    switch (stage) {
      case "dataset": return datasetStage();
      case "captions": return captionsStage();
      case "train": return trainStage();
      case "test": return testStage();
      default: throw new Error(`Unknown stage: ${stage}`);
    }
  }

  function renderItem() {
    const {h} = P.sh, item = P.item;
    const stage = F().STAGES.includes(P.route.stage) ? P.route.stage : F().defaultStage(item);
    P.stage = stage;
    if (stage !== P.route.stage) history.replaceState(null, "", F().routeHash(item.id, stage));
    P.top = h("div", {class: "lw-top"});
    P.host = h("div", {class: "lw-stage", id: "lw-stage", "data-stage": stage});
    fill(P.root, P.top, P.host);
    renderTop();
    if (P.note) { P.host.append(h("div", {class: "lp-box lp-box-err", role: "alert"}, h("p", {}, P.note, P.noteLink ? [" ", h("a", {href: P.noteLink.href, text: P.noteLink.text})] : null))); P.note = ""; }
    const st = F().stageStates(item)[stage];
    if (st.state === "locked") {
      const to = st.to || F().defaultStage(item);
      P.host.append(h("div", {class: "lw-locked"}, P.sh.svg('<rect x="6" y="11" width="12" height="9" rx="2"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/>'), h("h2", {text: `${F().STAGE_TITLES[stage]} is locked`}), h("p", {text: st.reason}),
        h("a", {class: "btn primary", href: F().routeHash(item.id, to), text: `Go to ${F().STAGE_TITLES[to]}`})));
      return;
    }
    P.view = stageView(stage);
    P.host.append(P.view.el);
    P.view.start?.();
    P.screen.poll(async () => {
      if (!P || P.busy || !(F().runActive(P.item) || stage === "captions" || F().testActive(P.item) || F().builderPolling(P.item))) return;
      await refresh();
    }, 3000);
  }

  // The stage switched between "images are being made" and the plain dataset view: build it again.
  function remountStage() {
    if (!P?.host || !P.view) return;
    P.view.stop?.();
    P.view = stageView(P.stage);
    P.host.replaceChildren(P.view.el);
    P.view.start?.();
  }

  // A GET that started before a write and answers after it holds old data: it is dropped. The next poll reads again.
  async function refresh() {
    const page = P, seq = page.writes;
    const item = await page.screen.json(`/api/lora-library/${page.item.id}`);
    if (P !== page || page.writes !== seq) return false;
    setItem(item);
    return true;
  }
  async function write(fn) {
    const page = P;
    page.writes++;
    try { return await fn(); } finally { page.writes++; }
  }
  function setItem(item) {
    const key = JSON.stringify(item);
    if (key === P.last) return;
    P.last = key;
    P.item = item;
    renderTop();
    P.view?.update?.(item);
  }

  function renderTop() {
    const {h, svg, ICON} = P.sh, item = P.item;
    const meta = h("div", {class: "lw-meta"});
    const bits = [];
    if (item.kind) bits.push({text: KIND_LABELS[item.kind] || item.kind});
    const fam = P.sh.familyLabel(item), base = (P.bases || []).find(b => b.id === item.base_model);
    if (fam || item.base_model) bits.push({text: [fam, base ? base.label : item.base_model].filter(Boolean).join(" · ")});
    if (item.trigger) bits.push({text: `trigger ${item.trigger}`, mono: true});
    bits.forEach((b, i) => { if (i) meta.append(h("span", {class: "lp-sep", "aria-hidden": "true", text: "·"})); meta.append(h("span", {class: b.mono ? "mono" : "", text: b.text})); });
    let title;
    if (P.renaming) {
      const input = h("input", {type: "text", class: "input lp-rename", value: item.name, maxlength: "80", "aria-label": "New name"});
      const save = () => saveName(input.value);
      input.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); save(); } else if (event.key === "Escape") { P.renaming = false; renderTop(); } });
      title = h("div", {class: "lp-titleedit"}, h("div", {class: "lp-renamerow"}, input, h("button", {type: "button", class: "btn primary", text: "Save name", on: {click: save}}), h("button", {type: "button", class: "btn lp-quiet", text: "Cancel", on: {click: () => { P.renaming = false; renderTop(); }}})),
        h("p", {class: P.renameError ? "lp-hint lp-err" : "lp-hint", role: P.renameError ? "alert" : null, text: P.renameError || "Only the name shown here changes."}));
      setTimeout(() => { if (input.isConnected) { input.focus(); input.select(); } }, 0);
    } else title = h("h1", {text: item.name});
    const gen = P.sh.canGenerate(item) ? h("button", {type: "button", class: "btn", on: {click: () => P.sh.generateWith(item)}}, svg(ICON.spark), h("span", {text: "Generate with this LoRA"})) : null;
    const menuItem = (cls, icon, text, onclick, props = {}) => h("button", {type: "button", role: "menuitem", class: `lp-item ${cls}`, ...props, on: {click: onclick}}, svg(icon), h("span", {}, text, props.reason ? h("small", {text: props.reason}) : null));
    const toggle = h("button", {type: "button", class: "btn lp-more", "aria-label": `More for ${item.name}`, "aria-haspopup": "menu", "aria-expanded": String(P.menu), on: {click: event => { event.stopPropagation(); P.menu = !P.menu; renderTop(); if (P.menu) P.top.querySelector(".lp-menu .lp-item")?.focus(); }}}, svg(ICON.more));
    const popup = P.menu ? h("div", {class: "lp-menu", role: "menu", "aria-label": `Actions for ${item.name}`, on: {keydown: event => { if (event.key === "Escape") { P.menu = false; renderTop(); P.top.querySelector(".lp-more")?.focus(); } }}},
      menuItem("", ICON.edit, "Rename", () => { P.menu = false; P.renaming = true; P.renameError = ""; renderTop(); }),
      P.sh.hasFile(item) ? menuItem("", ICON.down, "Download .safetensors", () => { P.menu = false; renderTop(); P.sh.download(item); })
        : menuItem("lp-off", ICON.down, "Download .safetensors", () => {}, {"aria-disabled": "true", reason: P.sh.noDownloadReason(item)}),
      menuItem("lp-bad", ICON.trash, "Delete…", () => { P.menu = false; renderTop(); P.sh.openDelete(item, P.top.querySelector(".lp-more"), () => { if (P?.item?.id === item.id) P.ctx.go("#loras", true); }); })) : null;
    const states = F().stageStates(item), here = states[P.stage];
    fill(P.top, crumb(item.name),
      h("div", {class: "lw-head"}, P.sh.thumb(item, "lg"), h("div", {class: "lw-title"}, title, meta), h("div", {class: "lw-head-actions"}, gen, h("div", {class: "lp-menuwrap"}, toggle, popup))),
      P.sh.strip(item, {current: P.stage}),
      here ? h("p", {class: "lw-strip-now", text: `${F().STAGE_TITLES[P.stage]} · ${here.text}`}) : null);
    if (!P.docBound) {
      P.docBound = true;
      const onDoc = event => { if (P?.menu && !event.target.closest?.(".lp-menuwrap")) { P.menu = false; renderTop(); } };
      document.addEventListener("click", onDoc);
      P.screen.onCleanup(() => document.removeEventListener("click", onDoc));
    }
  }

  async function saveName(value) {
    const page = P;  // An answer for an older page must not write into the page shown now.
    const name = value.trim();
    if (!name) { P.renameError = "Type a name."; renderTop(); return; }
    if (name === P.item.name) { P.renaming = false; renderTop(); return; }
    try { const item = await write(() => send(page.screen, `/api/lora-library/${page.item.id}`, "PATCH", {name})); if (P !== page) return; P.renaming = false; P.renameError = ""; setItem(item); renderTop(); }
    catch (error) { if (P !== page || !page.screen.active) return; P.renameError = P.sh.errorText(error); renderTop(); }
  }
  async function patch(body, id = P.item.id) {
    const page = P;
    const item = await write(() => send(page.screen, `/api/lora-library/${id}`, "PATCH", body));
    if (P === page && page.item.id === id) setItem(item);
    return item;
  }

  // ---- Dataset stage ----
  // Images being made from a description show the build; every other state shows the plain dataset view.
  const datasetMode = it => F().builderOwns(it) ? `build:${it.builder.id}` : "plain";
  function datasetStage() {
    const mode = datasetMode(P.item), jobId = P.item.builder?.id;
    const view = mode === "plain" ? plainDatasetStage() : buildStage(P.item.builder.id);
    const update = view.update;
    // A build view stays while its job is linked and not saved, also when one summary read failed: the job read heals it.
    const same = it => mode === "plain" ? datasetMode(it) === "plain" : !!jobId && it.builder?.id === jobId && it.builder.status !== "saved" && (datasetMode(it) === mode || !!it.builder.error);
    return {...view, update: it => { if (!same(it)) remountStage(); else update?.(it); }};
  }
  function plainDatasetStage() {
    const page = P;  // An answer for an older page must not write into the page shown now.
    const {h, svg} = P.sh, item = P.item;
    // A dataset list that did not load opens no picker: the dataset can still be there.
    const needsPick = it => !it.dataset || (!it.dataset_info?.error && !!it.dataset_info?.missing);
    const S = {list: null, error: "", status: "", busy: false, picking: needsPick(item), gen: null, photos: null, edit: false};
    const el = h("section", {class: "lw-card", "aria-label": "Dataset"});
    const hasPhotos = () => !!P.item.dataset && !!P.item.dataset_info && !P.item.dataset_info.missing && !P.item.dataset_info.error;
    // One photo view per dataset name; it keeps its grid while the item refreshes.
    function photos() {
      if (S.photos && S.photos.name !== P.item.dataset) { S.photos.stop(); S.photos = null; }
      if (!S.photos) {
        const edit = S.edit; S.edit = false;
        S.photos = photosView({dataset: P.item.dataset, edit, onChange: () => { S.picking = true; draw(); if (!S.list) loadList(); },
          switchTo: async name => { S.edit = true; try { await patch({dataset: name}); } catch (error) { S.edit = false; throw error; } }});
        Promise.resolve().then(() => S.photos?.start());
      }
      return S.photos.el;
    }
    async function myPhotos() {
      if (S.busy) return;
      const id = P.item.id;
      S.busy = true; S.error = ""; S.status = "Making your photo dataset…"; draw();
      try {
        const made = await write(() => makeOwnDataset(page, P.item));
        if (P !== page || !page.screen.active || P.item.id !== id) return;
        S.busy = false; S.status = ""; S.picking = false; S.edit = true;
        setItem(made.item); draw();
      } catch (error) { if (P !== page || !page.screen.active) return; S.busy = false; S.status = ""; S.error = `The photo dataset was not made. ${P.sh.errorText(error)}`; draw(); }
    }

    async function choose(name) {
      if (S.busy) return;
      const page = P, id = P.item.id;
      if (item.run_count > 0 && name !== P.item.dataset) {
        const ok = await confirmDialog("Change the dataset?", `This LoRA has ${P.sh.plural(P.item.run_count, "run", "runs")}. They keep their files. The next run trains on “${dsLabel(name)}”.`, "Change dataset");
        if (!ok || P !== page || !page.screen.active) return;
      }
      S.busy = true; S.error = ""; draw();
      try {
        const updated = await patch({dataset: name}, id);
        if (P !== page || !page.screen.active) return;
        P.ctx.go(F().routeHash(updated.id, F().currentStage(updated)));
        if (F().currentStage(updated) === "dataset") { S.picking = false; S.busy = false; draw(); }
      } catch (error) { if (P !== page || !page.screen.active) return; S.error = P.sh.errorText(error); S.busy = false; draw(); }
    }
    async function upload(file) {
      if (!file || S.busy) return;
      S.busy = true; S.error = ""; S.status = "Uploading and unpacking your ZIP…"; draw();
      try {
        const body = new FormData();
        body.append("file", file);
        const res = await fetch("/api/datasets/upload", {method: "POST", body, signal: P.screen.signal});
        const text = await res.text();
        if (!res.ok) { let msg = text; try { msg = JSON.parse(text).detail || text; } catch (e) { /* plain text */ } throw new Error(msg); }
        const name = String(JSON.parse(text).extracted_to || "").split("/").filter(Boolean).pop();
        if (!name) throw new Error("The ZIP was unpacked, but its dataset has no name.");
        S.busy = false; S.status = "";
        await choose(name);
      } catch (error) { if (P !== page || !page.screen.active) return; S.busy = false; S.status = ""; S.error = `Upload failed. ${P.sh.errorText(error)}`; draw(); }
    }
    function openGen() { S.gen = genState(); draw(); loadPreflight(S.gen, page, draw); document.getElementById("lw-gen-prompt")?.focus(); }
    async function startGen() {
      if (S.busy || !genReady(S.gen)) return;
      const id = P.item.id;
      S.busy = true; S.error = ""; S.status = "Starting your build…"; draw();
      try {
        const made = await startBuild(page, P.item, S.gen);
        if (P !== page || !page.screen.active || P.item.id !== id) return;
        S.busy = false; S.status = "";
        // The job answer is the truth now: the stage shows it at once, and a failed LoRA read after it shows no error.
        if (F().jobAnswerFor({jobId: made?.id, loraId: id}, made)) setItem({...P.item, builder: F().builderSummary(F().cleanJob(made))});
        await refresh().catch(() => {});
        if (P === page && page.screen.active && datasetMode(P.item) === "plain") draw();
      } catch (error) { if (P !== page || !page.screen.active) return; S.busy = false; S.status = ""; S.error = P.sh.errorText(error); draw(); }
    }
    async function loadList() {
      S.listError = ""; try { const list = await P.screen.json("/api/datasets"); if (!Array.isArray(list)) throw new Error("The answer is not a list."); S.list = list; } catch (error) { if (P !== page || !page.screen.active) return; S.listError = `Your datasets did not load. ${P.sh.errorText(error)}`; S.list = null; }
      draw();
    }
    function current() {
      const info = P.item.dataset_info;
      if (P.item.builder?.error && !P.item.dataset) return h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "Your image build did not load."}), h("p", {text: P.item.builder.error}), h("p", {class: "lw-faint", text: "The images may still be there. Try again, or choose another dataset."}),
        h("button", {type: "button", class: "btn", text: "Try again", on: {click: async () => { const page = P; S.error = ""; try { await refresh(); } catch (error) { if (P !== page || !page.screen.active) return; S.error = P.sh.errorText(error); } if (P === page) draw(); }}}));
      if (!P.item.dataset) return h("div", {class: "lw-empty"}, h("h2", {text: "Add the images this LoRA learns from"}), h("p", {text: "Add your own photos, pick a dataset you already have, or generate images from a description."}));
      if (info?.error) return h("div", {class: "lp-box lp-box-warn", role: "alert"}, h("strong", {text: info.error}), h("p", {text: `The dataset “${dsLabel(P.item.dataset)}” can still be there. Try again.`}),
        h("button", {type: "button", class: "btn", text: "Try again", on: {click: async () => { const page = P; S.error = ""; try { await refresh(); } catch (error) { if (P !== page || !page.screen.active) return; S.error = P.sh.errorText(error); }
          if (P !== page) return; S.picking = needsPick(P.item); draw(); if (S.picking && !S.list) loadList(); }}}));
      if (!info || info.missing) return h("div", {class: "lp-box lp-box-warn", role: "alert"}, h("strong", {text: `The dataset “${dsLabel(P.item.dataset)}” was not found.`}), h("p", {text: "It may have been renamed or deleted. Choose another dataset."}));
      return photos();
    }
    function picker() {
      const rows = (S.list || []).map(d => h("div", {class: "lw-ds", "data-dataset": d.name},
        h("div", {class: "dl-thumbs"}, (d.preview_files || []).slice(0, 2).map(f => h("img", {src: previewUrl(d.name, f), alt: "", loading: "lazy"}))),
        h("div", {class: "lw-ds-t"}, h("strong", {text: dsLabel(d.name)}), h("small", {text: `${P.sh.plural(d.images || 0, "image", "images")} · ${d.captioned_images || 0} captioned${(d.used_by || []).length ? ` · used by ${P.sh.plural(d.used_by.length, "LoRA", "LoRAs")}` : ""}`})),
        d.name === P.item.dataset ? h("span", {class: "lp-status ok", text: "Current"}) : h("button", {type: "button", class: "btn", text: "Use this dataset", disabled: S.busy, "aria-label": `Use dataset ${dsLabel(d.name)}`, on: {click: () => choose(d.name)}})));
      const file = h("input", {type: "file", accept: ".zip,application/zip", class: "lw-file", hidden: true, on: {change: event => upload(event.target.files[0])}});
      return h("div", {class: "lw-pick"},
        h("div", {class: "lw-pick-head"}, h("h2", {text: item.dataset ? "Change the dataset" : "Choose images"}), P.item.dataset && P.item.dataset_info && !P.item.dataset_info.missing ? h("button", {type: "button", class: "btn lp-quiet", text: "Cancel", on: {click: () => { S.picking = false; draw(); }}}) : null),
        h("div", {class: "lw-ways"},
          h("div", {class: "lw-way"}, h("strong", {text: "My photos"}), h("p", {text: "Upload what you have. You add and check the photos here."}), h("button", {type: "button", class: "btn", id: "lw-myphotos", "aria-disabled": S.busy ? "true" : null, text: "Add my photos", on: {click: myPhotos}})),
          h("div", {class: "lw-way"}, h("strong", {text: "Upload a ZIP"}), h("p", {text: "Images, and optional .txt captions with the same names."}), file, h("button", {type: "button", class: "btn", disabled: S.busy, text: "Choose a ZIP", on: {click: () => file.click()}})),
          h("div", {class: "lw-way"}, h("strong", {text: "Generate from a description"}), h("p", {text: "We make the images, here. You pick a look and watch them come in."}), S.gen ? null : h("button", {type: "button", class: "btn", disabled: S.busy, text: "Describe your subject", on: {click: openGen}}))),
        S.gen ? h("div", {class: "lw-way lw-way-gen"}, genFields(S.gen, "lw-gen", draw), h("div", {class: "lw-actions"}, h("button", {type: "button", class: "btn primary", disabled: S.busy || !genReady(S.gen), text: S.busy ? "Starting…" : "Start making images", on: {click: startGen}}),
          h("button", {type: "button", class: "btn lp-quiet", disabled: S.busy, text: "Cancel", on: {click: () => { S.gen = null; draw(); }}}))) : null,
        S.status ? h("p", {class: "lp-note", role: "status", text: S.status}) : null,
        h("h3", {class: "lw-sub", text: "Or use a dataset you have"}),
        S.listError ? h("div", {class: "lp-box lp-box-err", role: "alert"}, h("p", {text: S.listError}), h("button", {type: "button", class: "btn", text: "Try again", on: {click: () => { S.listError = ""; draw(); loadList(); }}})) : S.list == null ? h("p", {class: "lp-note", text: "Loading your datasets…"}) : S.list.length ? h("div", {class: "lw-dslist"}, rows) : h("p", {class: "lp-note", text: "You have no datasets yet. Upload a ZIP or generate one."}));
    }
    function draw() {
      const spot = el.contains(document.activeElement) ? document.activeElement.id : "", at = document.activeElement?.selectionStart;
      fill(el, current(), S.picking ? picker() : null, S.error ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null);
      const again = spot && document.getElementById(spot);
      if (again) { again.focus({preventScroll: true}); try { if (at != null) again.setSelectionRange(at, at); } catch (e) { /* not a text field */ } }
    }
    draw();
    return {el, start: () => { if (S.picking) loadList(); }, update: () => { if (S.photos && S.photos.name !== P.item.dataset) draw(); else if (!S.busy && !S.picking && !S.photos) draw(); else S.photos?.update(); }, stop: () => S.photos?.stop()};
  }

  // ---- Captions stage: TagPilot in the page ----
  function captionsStage() {
    const page = P;  // An answer for an older page must not write into the page shown now.
    const {h} = P.sh, item = P.item;
    const note = h("div", {class: "lw-cap-bar"});
    const iframe = h("iframe", {class: "lw-tp", title: "Captions — TagPilot"});
    const el = h("section", {class: "lw-card lw-card-flush", "aria-label": "Captions"}, note, iframe);
    let extra = "", failed = "", waiting = "", asking = false;
    let missing = false, starting = false, pullError = "";
    async function getCaptioner() {
      if (starting) return;
      starting = true; pullError = ""; bar();
      try { await startPull(page.screen, "dataset-local-captioner"); }
      catch (error) { pullError = page.sh.errorText(error); }
      if (P !== page || !page.screen.active) return;
      starting = false; bar(); await captioner();
    }
    // A first run may still download the local captioner. The bar says so; captioning waits for it.
    async function captioner() {
      if (asking) return;
      asking = true;
      try {
        const a = await page.screen.json("/api/tagpilot/captioner");
        if (P !== page || !page.screen.active) return;
        const next = a && a.downloading === true && typeof a.text === "string" ? a.text : "";
        const offer = a?.installed === false && !a.downloading;
        if (next !== waiting || offer !== missing) { waiting = next; missing = offer; bar(); }
      } catch (error) {
        // An old "still downloading" must not stay as if current. The caption request still answers with the words.
        if (P === page && page.screen.active && waiting) { waiting = ""; bar(); }
      }
      finally { asking = false; }
    }
    function bar() {
      note.hidden = false;
      const done = F().captionsDone(P.item);
      if (waiting && !done) { fill(note, h("div", {class: "lw-cap-t", role: "status"}, h("strong", {text: waiting.split(". ")[0] + "."}), h("small", {text: "Captions can start when it is ready. You can leave this page."})), h("span", {class: "lw-cap-wait", text: "Runs are locked"})); return; }
      if (failed) { fill(note, h("div", {class: "lw-cap-t", role: "alert"}, h("strong", {text: "Could not check the captions."}), h("small", {text: failed})), h("span", {class: "lw-cap-wait", text: "Runs are locked"})); return; }
      // TagPilot shows the counts and "Continue to Runs" itself. The bar only says why Runs did not open.
      if (missing && !done && !extra) {
        fill(note, h("div", {class: "lw-cap-t"}, h("strong", {text: "Local captions use Qwen3-VL"}),
          h("small", {text: pullError || "You can also write captions yourself or use another provider."})),
          h("button", {type: "button", class: "btn", disabled: starting, text: starting ? "Starting…" : "Download captioner", on: {click: getCaptioner}}));
        return;
      }
      note.hidden = !extra;
      if (extra) fill(note, h("div", {class: "lw-cap-t", role: "alert"}, h("strong", {text: extra}), h("small", {text: "Runs unlock when every image has a caption."})), h("span", {class: "lw-cap-wait", text: "Runs are locked"}));
    }
    bar();
    // A poll that finds every image captioned clears an old "still has no caption".
    return {el, update: () => { failed = ""; if (F().captionsDone(P.item)) extra = ""; bar(); }, start: () => {
      captioner();
      page.screen.poll(async () => { if (P === page && page.screen.active && !F().captionsDone(P.item)) await captioner(); }, 3000);
      const narrow = window.matchMedia?.("(max-width:768px)") || {matches: false};
      narrow.addEventListener?.("change", () => { if (!narrow.matches) iframe.style.height = ""; });
      const mounted = window.mountTagpilot(P.screen, {iframe, dataset: item.dataset, trigger: item.trigger, next: "Continue to Runs",
        fit: () => narrow.matches,
        onTrain: async () => {
          const page = P;
          failed = ""; extra = "";
          let fresh;
          try { fresh = await refresh(); } catch (error) { if (P !== page || !page.screen.active) return; failed = P.sh.errorText(error); P.last = ""; bar(); return; }
          if (P !== page || !fresh) return;  // A dropped answer is old; the next poll reads again.
          if (F().captionsDone(P.item)) P.ctx.go(F().routeHash(P.item.id, "train"));
          else { extra = `${P.sh.plural(F().uncaptioned(P.item), "image still has", "images still have")} no caption.`; bar(); }
        }});
      page.unsaved = mounted.unsaved;
    }};
  }

  // ---- Train stage ----
  function trainStage() {
    const page = P;  // An answer for an older page must not write into the page shown now.
    const {h, svg} = P.sh;
    const S = {profile: "regular", base: P.item.base_model || "", bases: P.bases || [], pf: null, pfError: "", gpu: null, runs: null, runsError: "", details: {}, open: {}, error: "", msg: "", starting: false, lastKey: "",
      est: null, estFor: "", estError: "", estErrorFor: "", hw: {}, sug: null, sugNote: "", timer: 0, estSeq: 0, estSent: "", pfSeq: 0, pull: null, pullSeq: 0};
    if (!S.base) S.base = (defaultBase(S.bases) || {}).id || "";
    const startEl = h("div", {class: "lw-start"}), activeEl = h("div", {class: "lw-active"}), runsEl = h("div", {class: "lw-runs"});
    const el = h("div", {class: "lw-train"}, activeEl, startEl, runsEl);
    const done = runsDone({page, redraw: () => drawAll(), pick: (run, art) => pick(run, art), testIt: (run, art) => testIt(run, art)});
    const finishedRun = () => F().finishedRun(S.runs, item());
    const item = () => P.item;
    const family = () => item().family || "sdxl";
    const hardware = () => F().hardwareBody(family(), S.hw);
    const problems = () => F().hardwareProblems(family(), S.hw);
    const spec = () => F().startRunBody({...item(), base_model: S.base}, {profile: S.profile, base_model: S.base, hardware: hardware()});
    const estBody = () => F().estimateBody({...item(), base_model: S.base}, {profile: S.profile, base_model: S.base, hardware: hardware()});
    const estKey = () => F().estimateKey(estBody());
    // The estimate state for the card now on screen. An answer counts only when it was asked for the same body.
    const estState = () => Object.keys(problems()).length ? "invalid" : S.estErrorFor === estKey() && S.estError ? "error" : S.est && S.estFor === estKey() ? "ok" : "pending";
    async function estimate() {
      const page = P;
      if (Object.keys(problems()).length || !F().captionsDone(item())) return;
      // The same body can be asked twice (base A, B, A): only the newest answer counts.
      const key = estKey(), body = estBody(), seq = ++S.estSeq;
      S.estSent = key;
      try {
        const answer = await send(P.screen, "/api/training/estimate", "POST", body);
        if (P !== page || !page.screen.active || key !== estKey() || seq !== S.estSeq) return;
        S.est = answer; S.estFor = key; S.estError = ""; S.estErrorFor = "";
      } catch (error) {
        if (P !== page || !page.screen.active || key !== estKey() || seq !== S.estSeq) return;
        S.est = null; S.estFor = ""; S.estError = P.sh.errorText(error); S.estErrorFor = key;
      }
      drawStart();
    }
    async function suggest() {
      const page = P, profile = S.profile, base = S.base;
      if (!F().captionsDone(item())) return;
      try {
        const out = await send(P.screen, "/api/training/recommendation", "POST", F().startRunBody({...item(), base_model: base}, {profile, base_model: base}));
        if (P !== page || !page.screen.active || profile !== S.profile || base !== S.base) return;
        S.gpu = out.gpu; S.sug = out.settings; S.sugNote = out.measured ? "Suggested from a run measured on this GPU." : "Suggested for this GPU.";
      } catch (e) { if (P !== page || !page.screen.active) return; S.sug = null; S.sugNote = ""; }
      drawAdvanced(); drawStart();
    }
    const advBox = h("details", {class: "lw-adv"});
    const advInputs = {}, advErrors = {};
    function buildAdvanced() {
      const fields = F().hardwareFields(family());
      const note = h("p", {class: "lw-adv-note"}), reset = h("button", {type: "button", class: "btn lp-quiet", text: "Reset", hidden: true, on: {click: () => { S.hw = {}; drawAdvanced(); drawStart(); estimate(); }}});
      advBox.noteEl = note; advBox.resetEl = reset;
      advBox.append(h("summary", {}, "Advanced"), h("div", {class: "lw-adv-b"},
        h("div", {class: "lw-adv-f"}, fields.map(f => {
          const id = `lw-hw-${f.key}`;
          const input = h("input", {class: "lw-input", id, type: "number", inputmode: "numeric", min: String(f.min), max: String(f.max), step: "1", "aria-describedby": `${id}-e`, on: {input: () => {
            S.hw[f.key] = input.value; drawAdvanced(); drawStart(); clearTimeout(S.timer); S.timer = page.screen.timeout(estimate, 300); }}});
          const err = h("small", {class: "lp-err", id: `${id}-e`, role: "alert"});
          advInputs[f.key] = input; advErrors[f.key] = err;
          return h("div", {class: "lw-field lw-adv-i"}, h("label", {for: id, class: "lw-label"}, f.label, h("span", {class: "tipw"}, h("button", {type: "button", class: "tip", "aria-label": `About ${f.label}`, "aria-describedby": `${id}-t`}), h("span", {class: "tipp", id: `${id}-t`, role: "tooltip", text: f.tip}))), input, err);
        })), note, reset));
    }
    function drawAdvanced() {
      const bad = problems();
      for (const f of F().hardwareFields(family())) {
        const input = advInputs[f.key];
        // The suggestion is a hint, never a value: an empty field runs with the preset's own setting.
        if (S.hw[f.key] === undefined) input.value = "";
        input.placeholder = S.sug?.[f.key] != null ? `${S.sug[f.key]} suggested` : "Preset";
        input.setAttribute("aria-invalid", bad[f.key] ? "true" : "false");
        advErrors[f.key].textContent = bad[f.key] || "";
      }
      const custom = Object.keys(hardware()).length > 0;
      advBox.noteEl.textContent = custom ? "Your values make a custom run. Empty fields use the preset." : S.sug ? `Empty fields use the preset. ${S.sugNote} Type a value to make a custom run.` : "Empty fields use the preset. Suggested values did not load.";
      advBox.resetEl.hidden = !Object.values(S.hw).some(v => String(v).trim() !== "");
      advBox.classList.toggle("is-custom", custom);
    }
    buildAdvanced();
    const activeRun = () => (S.runs || []).find(r => ["queued", "running", "stopping"].includes(r.status));

    // The running download of the base model, from GET /api/models/pulls. A failed read means no download is shown.
    // The newest job of the base model, any state. null: no job, or the read failed or timed out.
    async function basePull(id) {
      if (!id || (S.bases || []).find(b => b.id === id)?.installed !== false) return null;
      try {
        const jobs = (await bounded(page.screen, "base-pull", 8000, "/api/models/pulls")).jobs;
        return (Array.isArray(jobs) ? jobs : []).find(j => j && typeof j === "object" && j.name === id) || null;
      } catch (error) { return null; }
    }
    const pullLive = () => !!S.pull && PULL_LIVE.includes(S.pull.state);
    // Reads the pull again. When it ended, the base models are read again and the checks run again, so Start unlocks.
    async function pullTick() {
      const seq = ++S.pullSeq, base = S.base, was = pullLive();
      const job = await basePull(base);
      if (P !== page || !page.screen.active || seq !== S.pullSeq || base !== S.base) return;
      const same = JSON.stringify(job) === JSON.stringify(S.pull);
      S.pull = job;
      if (was && (!job || job.state === "done")) {
        const fresh = await getBases(page.screen, item().family);
        if (P !== page || !page.screen.active || base !== S.base) return;
        if (fresh) S.bases = fresh;
        drawStart(); checks(); return;
      }
      if (!same) drawStart();
    }
    let pulling = "", pullMessage = "";
    async function getRequired(id) {
      if (pulling) return;
      pulling = id; pullMessage = ""; drawStart();
      try {
        let job = await startPull(page.screen, id);
        while (PULL_LIVE.includes(job.state)) {
          if (P !== page || !page.screen.active) return;
          pullMessage = `Downloading ${id}${Number.isFinite(job.progress_pct) ? " · " + job.progress_pct + "%" : "…"}`;
          drawStart();
          await new Promise(resolve => page.screen.timeout(resolve, 3000));
          job = await bounded(page.screen, "required-pull", 8000, `/api/models/${encodeURIComponent(id)}/pull/status`);
        }
        if (job.state !== "done") throw new Error(job.error || job.last_line || "Download stopped. Try again.");
        pullMessage = "";
        if (P !== page || !page.screen.active) return;
        const bases = await getBases(page.screen, family());
        if (bases) S.bases = bases;
      } catch (error) { pullMessage = page.sh.errorText(error); }
      if (P !== page || !page.screen.active) return;
      pulling = ""; checks(); estimate(); drawStart();
    }
    async function checks() {
      if (!F().captionsDone(item())) return;
      const seq = ++S.pfSeq;  // A preflight for an older base model must not show on the new one.
      try {
        const pf = await send(P.screen, "/api/training/preflight", "POST", spec());
        if (P !== page || !page.screen.active || seq !== S.pfSeq) return;
        S.pf = pf; S.pfError = "";
      } catch (error) { if (P !== page || !page.screen.active || seq !== S.pfSeq) return; S.pf = null; S.pfError = P.sh.errorText(error); S.pull = null; }
      drawStart();
      suggest();
      if (S.pf) pullTick();
    }
    async function loadRuns() {
      try {
        const out = item().output_names[0];
        const all = (await P.screen.json(`/api/training/runs?search=${encodeURIComponent(out)}&limit=100`)).runs || [];
        S.runs = F().numberRuns(all, out).reverse(); S.runsError = "";
        const act = S.runs.find(r => ["queued", "running", "stopping"].includes(r.status));
        const open = S.runs.find(r => r.status === "succeeded");
        const failed = S.runs.find(r => r.status === "failed" && !r.error);
        for (const run of [failed, act, open && S.open[open.id] !== false ? open : null, ...S.runs.filter(r => S.open[r.id])]) if (run && (run === act || !S.details[run.id])) await loadDetail(run.id);
      } catch (error) { if (P !== page || !page.screen.active) return; S.runsError = P.sh.errorText(error); if (!S.runs) S.runs = []; }
      if (P !== page || !page.screen.active) return;
      drawAll();
    }
    async function loadDetail(id) {
      try { S.details[id] = await P.screen.json(`/api/training/runs/${id}`); } catch (error) { if (P !== page || !page.screen.active) return; S.details[id] = {error: P.sh.errorText(error)}; }
    }

    function presets() {
      const state = estState();
      return h("div", {class: "lw-presets", role: "radiogroup", "aria-label": "Preset"}, F().PROFILES.map(p => {
        const on = S.profile === p.id, v = F().presetView(p.id, S.est, state, S.estError);
        const pick = () => { if (S.profile === p.id) return; S.profile = p.id; S.sug = null; drawAdvanced(); drawStart(); suggest(); };
        const tipId = `lw-pt-${p.id}`;
        return h("div", {role: "radio", tabindex: "0", class: `lw-preset${on ? " is-on" : ""}`, "aria-checked": String(on), "data-profile": p.id, on: {click: pick, keydown: e => { if (e.target === e.currentTarget && (e.key === " " || e.key === "Enter")) { e.preventDefault(); pick(); } }}},
          h("div", {class: "lw-preset-n"}, h("strong", {text: p.label}), p.badge ? h("span", {class: "lw-badge", text: p.badge}) : null),
          v.time ? h("div", {class: "lw-preset-t", text: v.time}) : h("div", {class: "lw-preset-q", text: v.quiet}),
          v.detail ? h("small", {class: "lw-preset-d", text: v.detail}) : null,
          h("small", {text: p.note}),
          v.tip ? h("span", {class: "tipw lw-preset-i", on: {click: e => e.stopPropagation(), keydown: e => e.stopPropagation()}}, h("button", {type: "button", class: "tip", "aria-label": `About the ${p.label} estimate`, "aria-describedby": tipId}), h("span", {class: "tipp", id: tipId, role: "tooltip", text: v.tip})) : null);
      }));
    }
    function baseSelect() {
      if (!S.bases.length) return null;
      const select = h("select", {class: "lw-select", id: "lw-base", "aria-label": "Base model", on: {change: () => { S.base = select.value; S.pf = null; S.pull = null; S.pullSeq++; S.sug = null; drawAdvanced(); drawStart(); checks(); estimate(); }}},
        S.bases.map(b => h("option", {value: b.id, text: `${b.label}${b.installed ? "" : " (not installed)"}`, selected: b.id === S.base})));
      select.value = S.base;
      return h("div", {class: "lw-field"}, h("label", {for: "lw-base", class: "lw-label", text: "Base model"}), select);
    }
    function drawStart() {
      const it = item();
      if (!F().captionsDone(it) && !F().hasCheckpoint(it)) { startEl.replaceChildren(); return; }
      if (activeRun() || F().runActive(it)) { startEl.replaceChildren(); return; }
      if (finishedRun() && !S.showStart) {
        fill(startEl, h("div", {class: "lw-sechead"}, h("h2", {text: "Start another run"}), h("button", {type: "button", class: "btn", id: "lw-start-another", text: "Start another run", on: {click: () => { S.showStart = true; drawStart(); document.getElementById("lw-start")?.focus(); }}})));
        return;
      }
      const state = estState();
      const order = {gpu: 0, base: 1, captions: 2, trigger: 3, disk: 4};
      const estCards = F().estimateCards(it, state === "ok" ? S.est : null, state === "error" ? S.estError : "", S.profile);
      const cards = [...F().checkCards({...it, base_model: S.base}, S.pf, S.bases, S.gpu, S.pfError, S.pull), ...(state === "invalid" ? [] : estCards)].sort((a, b) => order[a.id] - order[b.id]);
      const missing = (S.pf?.missing || []).map(m => m.model_name);
      const downloads = [...new Set(missing)].filter(id => id && !(id === S.base && pullLive()));
      const estBlock = F().estimateBlockers(state === "ok" ? S.est : null, problems());
      const blockers = [...F().startBlockers({...it, base_model: S.base}, S.pf, S.bases), ...estBlock];
      const view = F().presetView(S.profile, S.est, state, S.estError);
      const focus = document.activeElement, spot = advBox.contains(focus) && focus.matches("input") ? [focus.id, focus.selectionStart] : null;
      const failed = it.latest_run?.status === "failed";
      const start = h("button", {type: "button", class: "btn primary lw-go", id: "lw-start", disabled: S.starting || estBlock.length > 0 || (blockers.length > 0 && !S.pfError && !!S.pf), text: S.starting ? "Starting…" : F().startLabel(S.profile, view), on: {click: startRun}});
      fill(startEl, 
        h("div", {class: "lw-sechead"}, h("h2", {text: (S.runs || []).length ? "Start another run" : "Start a run"}), start),
        presets(), advBox, baseSelect(),
        h("div", {class: "lw-checks-h"}, h("h3", {class: "lw-sub", text: "Before it starts"}), h("span", {class: "lw-faint", text: S.pf ? "checked just now" : ""})),
        h("div", {class: "lw-checks"}, cards.map(c => h("div", {class: `lw-check is-${c.tone}`, "data-check": c.id}, h("span", {class: "lw-check-i", "aria-hidden": "true"}, c.tone === "ok" ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>') : c.tone === "warn" ? svg('<path d="M12 8v5M12 16.5v.01"/>') : svg('<circle cx="12" cy="12" r="3"/>')), h("div", {}, h("strong", {text: c.title}), h("p", {}, c.word ? h("span", {class: "mono", text: c.word}) : null, c.word ? " " : "", c.text))))),
        ...downloads.map(id =>
          h("button", {type: "button", class: "btn", text: `Download ${id}`, disabled: !!pulling, on: {click: () => getRequired(id)}})),
        pullMessage ? h("p", {class: "lp-note", role: "status", text: pullMessage}) : null,
        blockers.length && (S.pf || estBlock.length) ? h("p", {class: "lw-why", text: blockers.join(" ")}) : null,
        S.error ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null,
        failed && !S.error ? null : null);
      if (spot) { const input = document.getElementById(spot[0]); if (input) { input.focus(); try { input.setSelectionRange(spot[1], spot[1]); } catch (e) { /* number inputs have no selection */ } } }
    }
    async function startRun() {
      if (S.starting) return;
      S.starting = true; S.error = ""; drawStart();
      try {
        await send(P.screen, "/api/training/runs", "POST", spec());
        S.starting = false; S.runs = null;
        await refresh();
        await loadRuns();
      } catch (error) { if (P !== page || !page.screen.active) return; S.starting = false; S.error = P.sh.errorText(error); drawStart(); }
    }
    async function stopRun(run) {
      const page = P;
      const ok = await confirmDialog("Stop this run?", "Checkpoints that are saved stay in your workspace.", "Stop run", true);
      if (!ok || P !== page || !page.screen.active) return;
      try { await send(P.screen, `/api/training/runs/${run.id}/cancel`, "POST", {}); await refresh(); await loadRuns(); }
      catch (error) { if (P !== page || !page.screen.active) return; S.error = P.sh.errorText(error); drawAll(); }
    }
    async function pick(run, art) {
      S.msg = ""; S.error = "";
      try { await patch(F().pickBody(run.id, art.name)); S.msg = `“${F().checkpointLabel(art)}” of run ${run.number} is now the checkpoint of this LoRA.`; }
      catch (error) { if (P !== page || !page.screen.active) return; S.error = P.sh.errorText(error); }
      drawAll();
    }
    function testIt(run, art) {
      P.testPick = {run_id: run.id, name: art.name};
      window.loraTestPick = P.testPick;
      P.ctx.go(F().routeHash(P.item.id, "test"));
    }

    function runCard(run) {
      const detail = S.details[run.id], it = item();
      const active = ["queued", "running", "stopping"].includes(run.status);
      const arts = F().sortCheckpoints(detail?.artifacts || []);
      // The finished view shows the newest run's checkpoints already: its row stays closed until opened.
      const isOpen = S.open[run.id] ?? (run.status === "succeeded" && run === (S.runs || []).find(r => r.status === "succeeded") && run !== finishedRun());
      const head = h("div", {class: "lw-run-h"},
        h("span", {class: `lp-status ${F().runTone(run)}`, text: F().runStatusText(run)}),
        h("div", {class: "lw-run-t"}, h("strong", {text: `Run ${run.number} · ${F().profileLabel(run.spec?.profile)}`}),
          h("small", {text: [run.status === "succeeded" ? `${P.sh.plural(arts.length || 0, "checkpoint", "checkpoints")}` : "", run.finished_at ? ago(run.finished_at) : run.created_at ? `started ${ago(run.created_at)}` : ""].filter(Boolean).join(" · ")})),
        active ? h("button", {type: "button", class: "btn", text: "Stop", "aria-label": `Stop run ${run.number}`, on: {click: () => stopRun(run)}}) : null,
        run.status === "succeeded" ? h("button", {type: "button", class: "btn", "aria-expanded": String(isOpen), text: isOpen ? "Hide checkpoints" : "Checkpoints", on: {click: async () => { S.open[run.id] = !isOpen; if (!isOpen && !S.details[run.id]) { drawAll(); await loadDetail(run.id); } drawAll(); }}}) : null);
      const body = [];
      if (active) {
        const pct = run.progress ?? (it.latest_run?.id === run.id ? it.latest_run.progress : null);
        body.push(h("div", {class: "lp-run"}, h("div", {class: "lp-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": pct == null ? null : String(Math.round(pct)), "aria-label": `Run ${run.number} progress`}, h("span", {style: `width:${pct == null ? 4 : Math.max(2, Math.min(100, pct))}%`})),
          h("span", {class: "lp-run-t", text: F().runProgressText({...run, progress: pct}, detail)})));
      }
      if (run.status === "failed") body.push(h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "This run failed."}), h("p", {text: run.error || lastLine(detail) || "The trainer stopped with an error."}), h("p", {class: "lw-faint", text: "Check the captions and the base model, then start again."})));
      if (run.status === "succeeded" && isOpen) {
        if (!detail) body.push(h("p", {class: "lp-note", text: "Loading checkpoints…"}));
        else if (detail.error) body.push(h("p", {class: "lp-err", role: "alert", text: detail.error}));
        else if (!arts.length) body.push(h("p", {class: "lp-note", text: "This run left no checkpoint files."}));
        else body.push(h("ul", {class: "lw-cps"}, arts.map(art => {
          const chosen = it.checkpoint?.chosen && it.checkpoint.run_id === run.id && it.checkpoint.name === art.name;
          return h("li", {class: `lw-cp${chosen ? " is-chosen" : ""}`, "data-checkpoint": art.name},
            h("div", {class: "lw-cp-t"}, h("strong", {text: F().checkpointLabel(art)}), chosen ? h("span", {class: "lp-status ok", text: "Chosen"}) : null, h("small", {class: "mono", text: `${art.name} · ${window.formatBytes(art.size_bytes)}`})),
            h("div", {class: "lw-cp-a"}, chosen ? null : h("button", {type: "button", class: "btn", text: "Use this checkpoint", "aria-label": `Use ${F().checkpointLabel(art)} of run ${run.number}`, on: {click: () => pick(run, art)}}),
              detail.comparison_unavailable ? null : h("button", {type: "button", class: "btn", text: "Test this checkpoint", "aria-label": `Test ${F().checkpointLabel(art)} of run ${run.number}`, on: {click: () => testIt(run, art)}})));
        })));
      }
      return h("div", {class: "lw-run", "data-run": run.id}, head, body);
    }
    function drawRuns() {
      const done = (S.runs || []).find(r => r.status === "succeeded");
      fill(runsEl, 
        h("h2", {class: "lw-runs-h", text: "Runs"}),
        S.msg ? h("div", {class: "lp-box lp-box-ok", role: "status", text: S.msg}) : null,
        S.error && !startEl.childNodes.length ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null,
        S.runs == null ? h("p", {class: "lp-note", text: "Loading runs…"}) : S.runsError ? h("p", {class: "lp-err", role: "alert", text: S.runsError}) : !S.runs.length ? h("p", {class: "lp-note", text: "No runs yet. Your first run shows here."}) : h("div", {class: "lw-runlist"}, S.runs.map(runCard)),
        done && !item().checkpoint?.chosen ? h("p", {class: "lp-note", text: "Pick the checkpoint you like best. Test it first if you are not sure."}) : null);
    }
    function drawAll() {
      if (P !== page || !page.screen.active) return;
      const focus = document.activeElement, spot = el.contains(focus) ? [focus.id, focus.getAttribute?.("data-focus")] : [];
      const wrap = el.querySelector?.(".lw-cmpwrap"), scroll = wrap ? wrap.scrollLeft : 0;
      const fin = finishedRun(), detail = fin && S.details[fin.id];
      done.setRun(fin);
      // A failed "Use this checkpoint" shows here: the start form, when open, shows its own S.error.
      const err = S.error && !S.showStart ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null;
      const body = !detail ? h("p", {class: "lp-note", text: "Loading checkpoints…"}) : detail.error ? h("p", {class: "lp-err", role: "alert", text: detail.error}) : null;
      if (!fin) { fill(el, activeEl, startEl, runsEl); activeEl.replaceChildren(); drawStart(); drawRuns(); }
      else if (P.route.sub === "compare") { fill(el, activeEl); fill(activeEl, err, body || done.compare(fin, detail)); }
      else { fill(el, activeEl, runsEl, startEl); fill(activeEl, err, body || done.finished(fin, detail)); drawStart(); drawRuns(); }
      const again = (spot[0] && document.getElementById(spot[0])) || (spot[1] && el.querySelector?.(`[data-focus="${spot[1]}"]`));
      if (again && again !== document.activeElement) again.focus({preventScroll: true});
      const fresh = el.querySelector?.(".lw-cmpwrap");
      if (fresh && scroll) fresh.scrollLeft = scroll;
    }
    return {el, start: () => { drawAdvanced(); drawAll(); checks(); estimate(); loadRuns(); P.screen.poll(() => done.poll(), 2500); P.screen.poll(() => pullLive() ? pullTick() : null, 3000); }, update: it => {
      const key = `${it.latest_run?.id}:${it.latest_run?.status}:${it.latest_run?.progress}:${it.checkpoint?.name}:${it.checkpoint?.chosen}`;
      if (key !== S.lastKey) { S.lastKey = key; if (!S.starting) loadRuns(); }
      // A new item can change the estimate body (its trigger word, family or dataset): ask again for the new one.
      if (S.estSent !== estKey()) estimate();
    }};
  }

  // ---- Test stage ----
  function testStage() {
    const page = P;  // An answer for an older page must not write into the page shown now.
    const {h, svg} = P.sh;
    const cp = P.testPick || window.loraTestPick || null;
    window.loraTestPick = null;
    const base = P.item.checkpoint || {};
    const runId = cp?.run_id || base.run_id;
    const S = {detail: null, error: "", artifact: cp?.name || base.name || "", prompt: F().defaultPrompt(P.item.trigger, "portrait, soft window light"), seed: 31337, strength: 0.9, state: {status: "none", images: []}, stateError: "", writes: 0, busy: false, msg: "",
      saving: {}, saved: {}, opening: false, openSeq: 0, useMsg: ""};
    const el = h("div", {class: "lw-test"});
    const formEl = h("section", {class: "lw-card lw-form", "aria-label": "Test settings"}), outEl = h("div", {class: "lw-out"});
    el.append(formEl, outEl);
    const api = path => `/api/training/runs/${runId}/comparison${path || ""}`;
    const active = () => ["submitting", "queued", "running"].includes(S.state.status);

    async function load() {
      try {
        S.detail = await P.screen.json(`/api/training/runs/${runId}`);
        const names = (S.detail.artifacts || []).map(a => a.name);
        if (!names.includes(S.artifact)) S.artifact = F().sortCheckpoints(S.detail.artifacts || [])[0]?.name || "";
      } catch (error) { if (P !== page || !page.screen.active) return; S.error = P.sh.errorText(error); }
      await loadState();
      drawAll();
    }
    // The saved test. A read error shows with Retry, never as "No test yet". A read that started before a write is dropped.
    async function loadState() {
      const seq = S.writes;
      try { const next = await P.screen.json(api()); if (seq === S.writes) { S.state = next; S.stateError = ""; } }
      catch (error) { if (P !== page || !page.screen.active) return; if (seq === S.writes) S.stateError = `The saved test did not load. ${P.sh.errorText(error)}`; }
    }
    async function generate() {
      const body = {artifact: S.artifact, prompt: S.prompt, seed: S.seed, strength: S.strength};
      const problem = F().testProblem(body);
      if (problem) { S.msg = problem; drawAll(); return; }
      S.busy = true; S.msg = ""; S.useMsg = ""; S.error = ""; S.stateError = ""; S.state = {status: "submitting", images: []}; S.writes++; drawAll();
      try { S.state = await send(P.screen, api(), "POST", F().testBody(body)); }
      catch (error) { if (P !== page || !page.screen.active) return; S.state = {status: "failed", images: [], error: P.sh.errorText(error)}; }
      S.writes++; S.busy = false; drawAll();
    }
    async function poll() {
      if (!P || !active() || S.busy) return;
      const seq = S.writes;
      try {
        const next = await P.screen.json(api()); if (seq !== S.writes) return;
        if (P !== page) return;
        S.state = next;
        if (active()) return drawOut();
        drawAll();
        await refresh().catch(() => {});
      } catch (error) { /* try again on the next tick */ }
    }
    async function reset() {
      S.writes++; S.useMsg = "";
      try { S.state = await send(P.screen, api("/reset"), "POST", {}); S.msg = ""; S.stateError = ""; }
      catch (error) { if (P !== page || !page.screen.active) return; S.msg = P.sh.errorText(error); }
      S.writes++; drawAll();
    }

    // Save to Gallery: the image with the LoRA, when ComfyUI wrote it into this run's output folder.
    const savable = () => S.state.status === "succeeded" ? F().testImagePath((S.state.images || []).filter(i => i && i.label !== "Without LoRA").pop()?.url, runId) : "";
    async function saveToGallery() {
      const path = savable();
      if (!path || S.saving[path] || S.saved[path]) return;
      S.saving[path] = true; S.useMsg = ""; drawOut();
      try { await send(P.screen, "/api/gallery/save", "POST", {path}); if (P !== page || !page.screen.active) return; S.saved[path] = true; }
      // An error for an image that a new test replaced is not shown under the new one.
      catch (error) { if (P !== page || !page.screen.active) return; if (path === savable()) S.useMsg = F().gallerySaveError(String(error?.message || error)); }
      delete S.saving[path]; drawOut();
    }
    // Open in ComfyUI: the same graph as Test, prepared on the server, loaded into ComfyUI without queueing it.
    async function openInComfy() {
      const body = {artifact: S.artifact, prompt: S.prompt, seed: S.seed, strength: S.strength};
      const problem = F().testProblem(body);
      if (problem) { S.useMsg = problem; drawOut(); return; }
      if (S.opening) return;
      const seq = ++S.openSeq;
      S.opening = true; S.useMsg = ""; drawOut();
      try {
        const result = await send(P.screen, api("/prepare"), "POST", F().testBody(body));
        // Another checkpoint was picked meanwhile: this graph is for the old one, so nothing opens.
        if (P !== page || !page.screen.active || seq !== S.openSeq) return;
        if (!result || typeof result.workflow !== "object" || result.workflow === null || Array.isArray(result.workflow)) throw new Error("ControlPilot did not return a workflow. Try again.");
        window.pendingComfyWorkflow = {workflow: result.workflow, kind: "comparison", download: api("/workflow"), token: window.randomHexId()};
        window.loadSection("comfyui");
      } catch (error) { if (P !== page || !page.screen.active || seq !== S.openSeq) return; S.useMsg = P.sh.errorText(error); }
      S.opening = false;
      if (P === page && page.screen.active) drawOut();
    }

    function drawForm() {
      const arts = F().sortCheckpoints(S.detail?.artifacts || []);
      const prompt = h("textarea", {class: "lw-input lw-prompt", rows: "3", id: "lw-prompt", maxlength: "2000", "aria-label": "Prompt", on: {input: () => { S.prompt = prompt.value; }}});
      prompt.value = S.prompt;
      const seed = h("input", {type: "number", class: "lw-input", id: "lw-seed", min: "0", max: "4294967295", step: "1", "aria-label": "Seed", on: {input: () => { S.seed = seed.value; }}});
      seed.value = S.seed;
      const out = h("output", {class: "lw-strength-v", text: Number(S.strength).toFixed(2)});
      const range = h("input", {type: "range", min: "0", max: "2", step: "0.05", id: "lw-strength", "aria-label": "Strength", on: {input: () => { S.strength = Number(range.value); out.textContent = S.strength.toFixed(2); }}});
      range.value = S.strength;
      const unavailable = S.detail?.comparison_unavailable;
      const go = h("button", {type: "button", class: "btn primary lw-go", id: "lw-generate", disabled: S.busy || active() || !!unavailable || !S.artifact, text: active() || S.busy ? "Generating…" : "Generate: same seed, with and without", on: {click: generate}});
      fill(formEl, 
        h("div", {class: "lw-field"}, h("span", {class: "lw-label", text: "Checkpoint"}), !S.detail ? h("p", {class: "lp-note", text: S.error || "Loading checkpoints…"}) : h("div", {class: "lw-chips", role: "radiogroup", "aria-label": "Checkpoint"}, arts.map(a => {
          const on = S.artifact === a.name, chosen = base.chosen && base.run_id === runId && base.name === a.name;
          return h("button", {type: "button", role: "radio", class: `lw-chip${on ? " is-on" : ""}`, "aria-checked": String(on), "data-artifact": a.name, title: a.name, on: {click: () => { S.artifact = a.name; if (S.opening) { S.openSeq++; S.opening = false; drawOut(); } drawForm(); }}}, h("strong", {text: F().checkpointLabel(a).replace(/^(Epoch|Step) /, "")}), h("small", {text: chosen ? "Chosen" : F().checkpointLabel(a) === "Final" ? "Last" : F().checkpointLabel(a).split(" ")[0]}));
        }))),
        h("div", {class: "lw-field"}, h("label", {for: "lw-prompt", class: "lw-label", text: "Prompt"}), prompt,
          h("div", {class: "lw-sugg"}, F().SUGGESTIONS.map(s => h("button", {type: "button", class: "lw-sg", text: s, on: {click: () => { S.prompt = F().suggestionPrompt(P.item.trigger, s); drawForm(); }}})))),
        h("div", {class: "lw-row2"}, h("div", {class: "lw-field"}, h("label", {for: "lw-seed", class: "lw-label", text: "Seed"}), h("div", {class: "lw-seedrow"}, seed, h("button", {type: "button", class: "btn", text: "New seed", on: {click: () => { S.seed = Math.floor(Math.random() * 4294967295); drawForm(); }}}))),
          h("div", {class: "lw-field"}, h("div", {class: "lw-strength-h"}, h("label", {for: "lw-strength", class: "lw-label", text: "Strength"}), out), range, h("small", {class: "lw-faint", text: "1.0 is full. Lower it if faces look burnt."}))),
        unavailable ? h("div", {class: "lp-box lp-box-warn", role: "status", text: unavailable}) : null,
        S.msg ? h("p", {class: "lp-err", role: "alert", text: S.msg}) : null,
        go);
    }
    function drawOut() {
      const st = S.state, it = P.item;
      let main;
      if (S.stateError) main = h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "The test result is not known."}), h("p", {text: S.stateError}),
        h("button", {type: "button", class: "btn", text: "Retry", on: {click: async () => { S.stateError = ""; drawOut(); await loadState(); drawAll(); }}}));
      else if (st.status === "succeeded" && st.images?.length) {
        const shown = st.images.filter(img => img && typeof img.url === "string");
        const labelOf = img => typeof img.label === "string" && img.label ? img.label : "Test image";
        const items = shown.map((img, n) => ({id: `test#${n}`, name: `${labelOf(img).replace(/\s+/g, "-")}-${n + 1}.png`, file_url: img.url, label: labelOf(img)}));
        // The Gallery viewer opens over the test images. Without it (the Gallery page is open), the link opens the file.
        const view = n => event => {
          const link = event.currentTarget;
          const ok = window.galleryPage?.openViewer?.(items, {screen: P.screen, index: n, back: () => link.isConnected ? link : document.querySelectorAll(".lw-fig a")[n] || document.querySelector(".lw-fig a")});
          if (ok) event.preventDefault();
        };
        main = h("div", {class: "lw-result"}, h("div", {class: "lw-pair"}, shown.map((img, n) => h("figure", {class: "lw-fig"}, h("a", {href: img.url, on: {click: view(n)}}, h("img", {src: img.url, alt: img.label || "Test image"})), h("figcaption", {text: img.label || ""})))),
          h("p", {class: "lw-faint", text: "Same seed and prompt. Only the LoRA differs."}));
      }
      else if (active()) main = h("div", {class: "lw-wait", role: "status"}, h("div", {class: "lw-pair"}, [0, 1].map(() => h("div", {class: "lw-skel"}))), h("p", {text: st.status === "queued" ? "Waiting in the ComfyUI queue…" : st.status === "running" ? "Generating both images…" : "Sending to ComfyUI…"}));
      else if (st.status === "failed" || st.status === "unavailable" || st.status === "unknown") main = h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "The test did not finish."}), h("p", {text: st.error || "ComfyUI did not return the images."}),
        h("button", {type: "button", class: "btn", text: "Try again", on: {click: () => st.status === "failed" ? generate() : reset()}}));
      else main = h("div", {class: "lw-empty lw-empty-box"}, h("h2", {text: "No test yet"}), h("p", {text: "Generate once to see the base model next to your LoRA."}));
      const path = savable(), saved = !!(path && S.saved[path]);
      const unavailable = S.detail?.comparison_unavailable;
      const save = h("button", {type: "button", class: "btn", id: "lw-save-gallery", disabled: !path || !!S.saving[path] || saved, "aria-pressed": saved ? "true" : null,
        title: path ? null : "Generate a test first", on: {click: saveToGallery}}, P.sh.svg(saved ? '<path d="M5 12.5l4.5 4.5L19 7.5"/>' : P.sh.ICON.image), h("span", {text: saved ? "Saved to Gallery" : S.saving[path] ? "Saving…" : "Save to Gallery"}));
      const comfy = unavailable ? null : h("button", {type: "button", class: "btn", id: "lw-open-comfy", disabled: S.opening || !S.artifact,
        on: {click: openInComfy}}, P.sh.svg(P.sh.ICON.external), h("span", {text: S.opening ? "Preparing…" : "Open in ComfyUI with this LoRA loaded"}));
      const use = h("section", {class: "lw-card lw-use", "aria-label": "Use it"}, h("h2", {text: "Use it"}),
        h("div", {class: "lw-actions"}, save, P.sh.canGenerate(it) ? h("button", {type: "button", class: "btn primary", on: {click: () => P.sh.generateWith(it)}}, P.sh.svg(P.sh.ICON.spark), h("span", {text: "Generate with this LoRA"})) : null,
          comfy, P.sh.hasFile(it) ? h("button", {type: "button", class: "btn", on: {click: () => P.sh.download(it)}}, P.sh.svg(P.sh.ICON.down), h("span", {text: "Download LoRA file"})) : null),
        S.useMsg ? h("p", {class: "lp-err", role: "alert", text: S.useMsg}) : saved ? h("p", {class: "lw-faint", role: "status"}, "The image is in your Gallery, under Liked. ", h("a", {href: "#gallery", "data-open-section": "gallery", text: "Open Gallery"})) : null,
        !P.sh.canGenerate(it) ? h("p", {class: "lp-note", text: "This checkpoint is not in your LoRA library yet. Use it in Runs first."}) : it.checkpoint?.file ? h("p", {class: "lw-faint mono", text: it.checkpoint.file.split("/").pop()}) : null);
      const focused = outEl.contains(document.activeElement) ? document.activeElement.id : "";
      fill(outEl, main, use);
      if (focused) document.getElementById(focused)?.focus();
    }
    // A load or Retry can end after the page was left (Open in ComfyUI leaves it at once): then nothing draws.
    function drawAll() { if (P !== page || !page.screen.active) return; drawForm(); drawOut(); }
    return {el, start: () => { drawAll(); load(); P.screen.poll(poll, 2500); }, update: () => drawOut()};
  }

  // ---- New LoRA ----
  async function renderNew() {
    const {h, svg} = P.sh, screen = P.screen;
    const S = {name: "", kind: "person", trigger: "", triggerEdited: false, family: "sdxl", bases: null, basesFailed: false, baseSeq: 0, baseTouched: false, advOpen: false, base: BASE_CARDS[0].base, source: "", datasets: null, dataset: "", file: null, busy: false, error: "", status: "", gen: genState()};
    const page = P, root = P.root;
    const slugTrigger = name => { const t = name.replace(/[^A-Za-z0-9]/g, "").toLowerCase().replace(/^[0-9]+/, "").slice(0, 36); return t ? `${t}xp` : ""; };
    const nameBad = () => !S.name.trim() ? "Type a name." : S.name.trim().length > 80 ? "Use up to 80 characters." : "";
    const triggerBad = () => S.trigger && !TRIGGER.test(S.trigger) ? "Start with a letter. Use letters, digits and _ only. Up to 40 characters." : "";
    const baseOf = () => (S.bases || []).find(b => b.id === S.base);
    const canCreate = () => !S.busy && !nameBad() && !triggerBad() && (S.source !== "existing" || (S.dataset && Array.isArray(S.datasets))) && (S.source !== "upload" || S.file) && (S.source !== "generate" || genReady(S.gen));
    const mount = h("div", {class: "lw-new"});
    fill(root, crumb("New LoRA"), h("header", {class: "lw-newhead"}, h("h1", {text: "New LoRA"}), h("p", {class: "lp-sub", text: "Three questions. Then you land on its page, one stage at a time."})), mount);

    // A card sets the base model and the look of the takes together. The look decides which models the first build needs.
    let requirements = null, requirementSeq = 0;
    async function loadRequirements() {
      const seq = ++requirementSeq;
      requirements = null;
      try {
        const data = await screen.json(`/api/training/model-requirements?family=${encodeURIComponent(S.family)}&base_model=${encodeURIComponent(S.base)}`);
        if (seq !== requirementSeq || !screen.active) return;
        requirements = Array.isArray(data?.items) ? data.items : [];
      } catch (error) {
        if (seq !== requirementSeq || !screen.active) return;
        requirements = [];
      }
      refreshSide();
    }
    function setBase(id) {
      S.base = id;
      loadRequirements();
      const card = BASE_CARDS.find(c => c.base === id);
      if (card && S.gen.style !== card.style) { S.gen.style = card.style; if (S.source === "generate") loadPreflight(S.gen, page, draw); }
    }
    function defaultChoice(bases) {
      if (S.family !== "sdxl") return (defaultBase(bases) || {}).id || "";
      const has = (c, installed) => bases.some(b => b.id === c.base && (!installed || b.installed));
      const card = BASE_CARDS.find(c => has(c, true));
      if (card) return card.base;
      const other = bases.find(b => b.installed);
      if (other) return other.id;
      return (BASE_CARDS.find(c => has(c, false)) || {}).base || (defaultBase(bases) || {}).id || "";
    }
    // The cards are SDXL only. Another family has no card: no SDXL model id and no hidden Illustration style goes with it.
    function setFamily(family) {
      S.family = family; S.baseTouched = false;
      setBase(family === "sdxl" ? BASE_CARDS[0].base : "");
      if (family !== "sdxl" && S.gen.style !== "photo") { S.gen.style = "photo"; if (S.source === "generate") loadPreflight(S.gen, page, draw); }
    }
    async function loadBases() {
      const seq = ++S.baseSeq;
      S.bases = null; S.basesFailed = false; draw();
      const bases = await getBases(screen, S.family);
      // A late answer for an older family never replaces a newer read. It never overwrites a model the user chose.
      if (!screen.active || seq !== S.baseSeq) return;
      S.basesFailed = bases == null; S.bases = bases || [];
      if (S.basesFailed && !S.baseTouched) loadRequirements();
      if (!S.basesFailed && (!S.baseTouched || (S.base && !S.bases.some(b => b.id === S.base)))) setBase(defaultChoice(S.bases));
      draw();
    }
    async function loadDatasets() {
      S.datasetsError = ""; try { S.datasets = await screen.json("/api/datasets"); } catch (error) { if (!screen.active) return; S.datasets = null; S.datasetsError = `Your datasets did not load. ${P.sh.errorText(error)}`; }
      if (!screen.active) return;
      // A chosen dataset that was deleted or renamed meanwhile is not kept: Create would only fail.
      if (S.dataset && Array.isArray(S.datasets) && !S.datasets.some(d => d.name === S.dataset)) {
        if (S.source === "existing") S.error = `The dataset “${S.dataset.replace(/^\d+_/, "")}” is no longer in your library. Choose another one.`;
        S.dataset = "";
      }
      draw();
    }
    async function create() {
      if (!canCreate()) return;
      S.busy = true; S.error = ""; draw();
      let dataset = S.source === "existing" ? S.dataset : "";
      try {
        if (S.source === "upload") {
          S.status = "Uploading and unpacking your ZIP…"; draw();
          const body = new FormData(); body.append("file", S.file);
          const res = await fetch("/api/datasets/upload", {method: "POST", body, signal: screen.signal});
          const text = await res.text();
          if (!res.ok) { let msg = text; try { msg = JSON.parse(text).detail || text; } catch (e) { /* plain text */ } throw new Error(`Upload failed. ${msg}`); }
          dataset = String(JSON.parse(text).extracted_to || "").split("/").filter(Boolean).pop() || "";
        }
        S.status = "Creating your LoRA…"; draw();
        const base = baseOf();
        const item = await send(screen, "/api/lora-library", "POST", F().createBody({name: S.name, kind: S.kind, trigger: S.trigger, family: S.family, base_model: S.base, dataset}));
        // The LoRA exists now. A base model that is not installed starts to download. A failed start is a note, not a stop.
        let pullNote = "";
        if (base && base.installed === false) {
          S.status = "Starting the base model download…"; draw();
          let why = "";
          try {
            await startPull(screen, base.id);
          } catch (error) { why = P?.sh ? P.sh.errorText(error) : String(error); }
          if (P !== page || !screen.active) return;
          if (why) pullNote = `The base model “${base.label}” did not start to download. ${why} Download it in Models before you train.`;
        }
        if (S.source === "generate") {
          // The LoRA exists now. When the build does not start, its Dataset stage opens with the reason and the form to try again.
          S.status = "Starting your build…"; draw();
          try { await startBuild(page, item, S.gen); }
          catch (error) {
            if (P !== page || !screen.active) return;
            window.pendingLorasNote = `Your LoRA “${item.name}” was made, but its images did not start. ${P.sh.errorText(error)}${pullNote ? ` ${pullNote}` : ""}`;
            P.ctx.go(F().routeHash(item.id, "dataset")); return;
          }
          if (P !== page || !screen.active) return;
          if (pullNote) window.pendingLorasNote = pullNote;
          P.ctx.go(F().routeHash(item.id, "dataset"));
          return;
        }
        if (S.source === "photos") {
          // The LoRA exists now. Without its dataset, the Dataset stage opens with the reason and "My photos" to try again.
          S.status = "Making your photo dataset…"; draw();
          try { await makeOwnDataset(page, item); }
          catch (error) {
            if (P !== page || !screen.active) return;
            window.pendingLorasNote = `Your LoRA “${item.name}” was made, but its photo dataset was not. ${P.sh.errorText(error)} Choose “Add my photos” to try again.${pullNote ? ` ${pullNote}` : ""}`;
          }
          if (P !== page || !screen.active) return;
          if (pullNote && !window.pendingLorasNote) window.pendingLorasNote = pullNote;
          P.ctx.go(F().routeHash(item.id, "dataset"));
          return;
        }
        if (pullNote) window.pendingLorasNote = pullNote;
        P.ctx.go(F().routeHash(item.id, F().landingStage(item)));
      } catch (error) { if (!screen.active) return; S.busy = false; S.status = ""; S.error = P.sh.errorText(error); draw(); }
    }

    function kindCards() {
      return h("div", {class: "lw-cards lw-cards-3", role: "radiogroup", "aria-label": "What are you making?"}, KINDS.map(([id, label, text]) => h("button", {type: "button", role: "radio", class: `lw-opt${S.kind === id ? " is-on" : ""}`, "aria-checked": String(S.kind === id), "data-kind": id, on: {click: () => { S.kind = id; draw(); }}}, h("strong", {text: label}), h("small", {text}))));
    }
    function sourceCards() {
      const opt = (id, label, text) => h("button", {type: "button", role: "radio", class: `lw-opt${S.source === id ? " is-on" : ""}`, "aria-checked": String(S.source === id), "data-source": id, on: {click: () => { S.source = S.source === id ? "" : id; if (S.source === "existing" && !S.datasets) loadDatasets(); if (S.source === "generate" && !S.gen.pf && !S.gen.pfError) loadPreflight(S.gen, page, draw); draw(); }}}, h("strong", {text: label}), h("small", {text}));
      const detail = S.source === "existing" ? (S.datasetsError ? h("div", {class: "lp-box lp-box-err", role: "alert"}, h("p", {text: S.datasetsError}), h("button", {type: "button", class: "btn", text: "Try again", on: {click: () => { S.datasetsError = ""; draw(); loadDatasets(); }}})) : S.datasets == null ? h("p", {class: "lp-note", text: "Loading your datasets…"}) : !S.datasets.length ? h("p", {class: "lp-note", text: "You have no datasets yet. Upload a ZIP or generate one."}) : (() => {
        const sel = h("select", {class: "lw-select", id: "lw-dataset", "aria-label": "Dataset", on: {change: () => { S.dataset = sel.value; S.error = ""; draw(); }}}, h("option", {value: "", text: "Choose a dataset…"}), S.datasets.map(d => h("option", {value: d.name, text: `${dsLabel(d.name)} · ${P.sh.plural(d.images || 0, "image", "images")}`})));
        sel.value = S.dataset;
        // An empty dataset has nothing to train on yet: add photos to it on the next screen, or have images made instead.
        const empty = S.dataset && S.datasets.find(d => d.name === S.dataset)?.images === 0;
        return empty ? h("div", {}, sel, h("div", {class: "lw-dropzone", id: "lw-empty-ds"}, h("p", {class: "lp-note", text: `“${dsLabel(S.dataset)}” has no images yet. You add your photos to it on the next screen.`}),
          h("button", {type: "button", class: "btn", id: "lw-empty-gen", text: "Generate from a description instead", on: {click: () => { S.source = "generate"; S.dataset = ""; if (!S.gen.pf && !S.gen.pfError) loadPreflight(S.gen, page, draw); draw(); document.getElementById("lw-ngen-prompt")?.focus(); }}}))) : sel;
      })()) : S.source === "photos" ? h("div", {class: "lw-dropzone"}, h("p", {class: "lp-note", text: "You add and check your photos on the next screen. 20–40 photos of one subject work best (10 at least)."}),
        h("button", {type: "button", class: "btn lp-quiet", id: "lw-zip-link", text: "I have a ZIP instead", on: {click: () => { S.source = "upload"; draw(); }}})) : S.source === "upload" ? (() => {
        const file = h("input", {type: "file", accept: ".zip,application/zip", hidden: true, on: {change: event => { S.file = event.target.files[0] || null; draw(); }}});
        return h("div", {class: "lw-fileline"}, file, h("button", {type: "button", class: "btn", text: S.file ? "Choose another ZIP" : "Choose a ZIP", on: {click: () => file.click()}}), h("span", {class: "lp-note", text: S.file ? S.file.name : "Images, and optional .txt captions with the same names."}), h("button", {type: "button", class: "btn lp-quiet", text: "Use my photos instead", on: {click: () => { S.source = "photos"; S.file = null; draw(); }}}));
      })() : S.source === "generate" ? genFields(S.gen, "lw-ngen", draw, {noStyle: true}) : null;
      return h("div", {}, h("div", {class: "lw-cards lw-cards-3", role: "radiogroup", "aria-label": "Where do the images come from?"}, opt("generate", "Generate from a description", "We make them. About 4 min each."), opt("photos", "My photos", "Upload what you have."), opt("existing", "An existing dataset", "Reuse one from your library.")), detail ? h("div", {class: "lw-source-detail"}, detail) : null,
        !S.source ? h("p", {class: "lw-faint", text: "Not sure yet? Skip this. You choose the images on the next screen."}) : null);
    }
    function baseBlock() {
      const famSel = h("select", {class: "lw-select", id: "lw-family", "aria-label": "Model family", on: {change: () => { setFamily(famSel.value); loadBases(); }}}, F().FAMILIES.map(([id, label]) => h("option", {value: id, text: label})));
      famSel.value = S.family;
      const known = id => (S.bases || []).find(b => b.id === id);
      const cards = S.family !== "sdxl" ? null : h("div", {class: "lw-cards lw-cards-2", role: "radiogroup", "aria-label": "Base model"}, BASE_CARDS.map(c => {
        const b = known(c.base), off = !S.basesFailed && S.bases != null && !b, on = S.base === c.base;
        return h("button", {type: "button", role: "radio", class: `lw-opt${on ? " is-on" : ""}`, "aria-checked": String(on), "data-base-card": c.id, id: `lw-base-${c.id}`, disabled: off, on: {click: () => { S.baseTouched = true; setBase(c.base); draw(); }}},
          h("strong", {text: c.title}), h("small", {text: c.text}), h("small", {text: off ? "Not in the catalog." : b ? (b.installed === true ? "Installed" : b.installed === false ? `Downloads when you create${b.size_bytes ? ` · ${window.formatBytes(b.size_bytes)}` : ""}` : "Checked when you create") : ""}));
      }));
      const sel = h("select", {class: "lw-select", id: "lw-model", "aria-label": "Model", on: {change: () => { S.baseTouched = true; setBase(sel.value); draw(); }}},
        (S.bases || []).some(b => b.id === S.base) ? null : h("option", {value: S.base, text: S.base ? S.base : "Choose a model…"}),
        (S.bases || []).map(b => h("option", {value: b.id, text: `${b.label}${b.installed ? "" : " (not installed)"}${b.size_bytes ? ` · ${window.formatBytes(b.size_bytes)}` : ""}`})));
      sel.value = S.base;
      const odd = S.base && !BASE_CARDS.some(c => c.base === S.base);
      const trigger = h("input", {type: "text", class: "lw-input mono", id: "lw-trigger", maxlength: "40", placeholder: "e.g. mayaxp", autocomplete: "off", spellcheck: "false", "aria-label": "Trigger word", on: {input: () => { S.trigger = trigger.value.trim(); S.triggerEdited = true; refreshSide(); }}});
      trigger.value = S.trigger;
      const fold = h("details", {class: "lw-fold", open: S.advOpen || odd || S.family !== "sdxl" || !!triggerBad(), on: {toggle: () => { S.advOpen = !!fold.open; }}},
        h("summary", {text: "Advanced"}),
        h("div", {class: "lw-fold-in"},
          h("div", {class: "lw-field lw-field-s"}, h("label", {class: "lw-label", for: "lw-family", text: "Model family"}), famSel),
          S.bases == null ? h("p", {class: "lp-note", text: "Loading base models…"}) : S.basesFailed ? h("div", {}, h("p", {class: "lp-note", role: "status", text: "The model list did not load. ControlPilot checks the model when you create."}), h("button", {type: "button", class: "btn", id: "lw-bases-retry", text: "Try again", on: {click: () => { loadBases(); }}}))
            : !S.bases.length ? h("p", {class: "lp-note", text: "This family has no base model in the catalog yet."}) : h("div", {class: "lw-field"}, h("label", {class: "lw-label", for: "lw-model", text: "Model"}), sel),
          h("div", {class: "lw-field"}, h("label", {class: "lw-label", for: "lw-trigger", text: "Trigger word"}), trigger, h("small", {class: triggerBad() ? "lp-err" : "lw-faint", text: triggerBad() || "A rare word that calls your LoRA in a prompt. We suggest one."}))));
      return h("div", {}, cards, S.basesFailed && S.family === "sdxl" ? h("p", {class: "lp-note", role: "status", text: "The model list did not load. Photo and Illustration still work."}) : null, fold);
    }
    function preflight() {
      const base = baseOf();
      const line = (tone, title, text) => h("li", {class: `lw-pf is-${tone}`}, h("span", {class: "lw-check-i", "aria-hidden": "true"}, tone === "ok" ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>') : tone === "warn" ? svg('<path d="M12 8v5M12 16.5v.01"/>') : svg('<circle cx="12" cy="12" r="3"/>')), h("div", {}, h("strong", {text: title}), h("p", {text})));
      const ds = S.source === "existing" && S.dataset ? dsLabel(S.dataset) : S.source === "upload" && S.file ? S.file.name : S.source === "photos" ? "Your photos, added on the next screen" : S.source === "generate" ? `${S.gen.count || "?"} images, made for you` : "";
      const size = m => m.size_bytes ? " · " + window.formatBytes(m.size_bytes) : " · Size unknown";
      const extras = requirements?.filter(m => !base || m.key !== "pretrained_model_name_or_path");
      return h("aside", {class: "lw-card lw-side", "aria-label": "Before you start"}, h("p", {class: "lw-faint", text: "Before we start"}), h("h2", {text: "What we know"}),
        h("ul", {class: "lw-pfs"},
          S.bases == null ? line("wait", "Checking base models…", "") : S.basesFailed ? line("wait", "Base model", "The model list did not load. ControlPilot checks it when you create.") : !base ? line("warn", "No base model", "Install one in Models before you train.")
            : base.installed === true ? line("ok", "Base model is installed", base.label + size(base)) : base.installed !== false ? line("wait", "Base model", `${base.label}. Checked when you create.`) : line("wait", "Base model downloads when you create", `${base.label}${base.size_bytes ? ` · ${window.formatBytes(base.size_bytes)}` : ""}`),
          !requirements ? line("wait", "Checking model requirements…", "") : !requirements.length ? line("warn", "Model requirements unavailable", "Check the model files before training.") : null,
          ...(extras || []).map(m => line(m.installed ? "ok" : "wait",
            m.key === "captioner" ? "Local captions · Qwen3-VL" : m.key === "vae" ? "Training VAE" : "Training model",
            `${m.id || m.key}${size(m)} · ${m.installed ? "Installed" : m.key === "captioner" ? "Optional download in Captions" : m.id ? "Download in Runs" : "Missing from catalog"}`)),
          ds ? line("ok", "Images", ds) : line("wait", "Images", "Choose them on the next screen."),
          triggerBad() ? line("warn", "Trigger word", triggerBad()) : S.trigger ? line("ok", "Trigger word", S.trigger) : line("wait", "Trigger word", "Optional. You can set it later.")),
        S.error ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null,
        S.status ? h("p", {class: "lp-note", role: "status", text: S.status}) : null,
        h("button", {type: "button", class: "btn primary lw-go", id: "lw-create", disabled: !canCreate(), text: S.busy ? "Creating…" : nameBad() ? "Name your LoRA to start" : S.source === "generate" ? "Create LoRA and make images" : "Create LoRA", on: {click: create}}));
    }
    function draw() {
      const active = document.activeElement, id = active?.id, pos = active?.selectionStart;
      const name = h("input", {type: "text", class: "lw-input", id: "lw-name", maxlength: "80", placeholder: "e.g. Maya portrait", autocomplete: "off", "aria-label": "Name", on: {input: () => { S.name = name.value; if (!S.triggerEdited) { S.trigger = slugTrigger(S.name); const t = document.getElementById("lw-trigger"); if (t) t.value = S.trigger; } refreshSide(); }}});
      name.value = S.name;
      const form = h("div", {class: "lw-card lw-formcard"},
        h("section", {class: "lw-q"}, h("h2", {}, h("span", {class: "lw-n", text: "1"}), "What are you making?"), name, kindCards()),
        h("section", {class: "lw-q"}, h("h2", {}, h("span", {class: "lw-n", text: "2"}), "Where do the images come from?"), sourceCards()),
        h("section", {class: "lw-q"}, h("h2", {}, h("span", {class: "lw-n", text: "3"}), "Base model"), baseBlock()));
      fill(mount, form, h("div", {class: "lw-sidewrap"}, preflight()));
      if (id) { const again = document.getElementById(id); if (again) { again.focus({preventScroll: true}); try { if (pos != null) again.setSelectionRange(pos, pos); } catch (e) { /* not a text field */ } } }
    }
    function refreshSide() {
      const side = mount.querySelector(".lw-sidewrap");
      side?.replaceChildren(preflight());
      const help = mount.querySelector("#lw-trigger + small");
      if (help) { help.className = triggerBad() ? "lp-err" : "lw-faint"; help.textContent = triggerBad() || "A rare word that calls your LoRA in a prompt. We suggest one."; }
    }
    // A dataset from Datasets "Train" or TagPilot's hand-off is chosen already.
    const preset = window.pendingNewLoraDataset;
    window.pendingNewLoraDataset = null;
    if (typeof preset === "string" && preset) { S.source = "existing"; S.dataset = preset; loadDatasets(); }
    draw();
    document.getElementById("lw-name")?.focus({preventScroll: true});
    await loadBases();
  }

  // Leaving the Captions stage with captions TagPilot has not saved yet asks first. A normal user never sees it.
  function leaving(hash) {
    if (!P || P.stage !== "captions" || !(P.unsaved?.() > 0)) return false;
    const to = F().parseRoute(hash);
    return !(to.view === "item" && to.id === P.item.id && to.stage === "captions");
  }
  function confirmLeave(hash) { return !leaving(hash) || window.confirm("Some captions are not saved yet. Leave anyway?"); }
  // main.js asks this before any move to another section or LoRA page: sidebar, Back, links, Generate.
  window.beforeSectionLeave = hash => confirmLeave(hash);

  window.loraPage = {show, hide};
})();
