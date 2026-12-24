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
  // lora-train-stage.js and lora-test-stage.js hold the Train and Test stages. They read the page through this getter, never a copy.
  const {trainStage} = window.loraTrainStage({get P() { return P; }, send, fill, F, refresh, patch, confirmDialog, runsDone, bounded, startPull, getBases, defaultBase, PULL_LIVE});
  const {testStage} = window.loraTestStage({get P() { return P; }, send, fill, F, refresh});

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
