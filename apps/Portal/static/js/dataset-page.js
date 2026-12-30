// Dataset page (#datasets/<folder> and #datasets/<folder>/captions): two steps, Images and Captions, for a dataset with no LoRA.
// datasets.js mounts it. It reuses the photo grid (lora-photos-stage.js) and the build from a description (lora-build-stage.js)
// through the same core object the LoRA page gives them: a page state in P, with an item that has no id.
(() => {
  let P = null;
  let focusTitleFor = null;  // The folder whose title takes focus after a rename: the page remounts under the new name.
  const F = () => window.loraFlowLogic;
  const enc = encodeURIComponent;
  const $json = {"Content-Type": "application/json"};
  const send = (screen, url, method, body) => screen.json(url, {method, headers: $json, body: JSON.stringify(body)});
  // replaceChildren writes the text "null" for a null child; this drops it.
  const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k != null && k !== false));
  const dsLabel = name => String(name || "").replace(/^\d+_/, "");
  const previewUrl = (dataset, file) => `/api/datasets/${enc(dataset)}/preview?file=${enc(file)}`;
  const MIN = window.loraFlowLogic.PHOTO_MIN;
  const BUILD_FOLDER = /^[0-9]{1,6}_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;  // BuildSpec.dataset on the server: <repeats>_<name>.
  // The folder a job saves into: its exact folder, or 1_<name> for a job that has none (destination() on the server).
  const jobFolder = spec => typeof spec?.dataset === "string" ? spec.dataset : typeof spec?.name === "string" ? `1_${spec.name}` : null;
  const ICON = {
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>', lock: '<rect x="6" y="11" width="12" height="9" rx="2"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/>', warn: '<path d="M12 8v5M12 16.5v.01"/>', busy: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
    edit: '<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/>', copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    quality: '<path d="M5 12.5l4.5 4.5L19 7.5"/>', trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>', more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'};

  // "#datasets/<folder>" is the Images step, "#datasets/<folder>/captions" the Captions step. Anything else is the list.
  function parseRoute(hash) {
    const m = /^#datasets\/([^/?#]+)(?:\/(captions))?$/.exec(String(hash || ""));
    if (!m) return null;
    let folder;
    try { folder = decodeURIComponent(m[1]); } catch (error) { return null; }
    if (!folder || folder === "." || folder === ".." || /[\u0000-\u001f\u007f/\\]/.test(folder)) return null;
    return {folder, step: m[2] || "images"};
  }
  const hashOf = (folder, step) => `#datasets/${enc(folder)}${step === "captions" ? "/captions" : ""}`;

  // A dataset's job from GET /jobs: the newest one that saves into exactly this folder, is not a LoRA's and is not saved yet.
  // 10_robot never takes the job of 1_robot: both have the name robot.
  function ownJob(jobs, folder) {
    return jobs.filter(j => j && typeof j === "object" && typeof j.id === "string" && jobFolder(j.spec) === folder && j.spec.lora_id == null && j.lora_id == null && j.status !== "saved")
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))[0] || null;
  }

  // What the build stage needs from its host: the spec of a job that fills this dataset, and the page after it saves.
  const core = {get P() { return P; }, send, fill, dsLabel, previewUrl, F, refresh: () => P ? load() : Promise.resolve(), setItem: item => { if (P) { P.item = item; renderStrip(); } },
    // The build carries the exact folder, so it fills this dataset and no other of the same name.
    buildSpec: g => ({name: dsLabel(P.folder), dataset: P.folder, trigger: F().buildTrigger({name: dsLabel(P.folder), trigger: ""}), source: "prompt", prompt: String(g.prompt || "").trim(), count: Number(g.count), subject: g.kind === "character" ? "character" : "person", style: g.style === "illustration" ? "illustration" : "photo"})};
  const {genState, loadPreflight, genFields, genReady, startBuild, buildStage, activeBuilder} = window.loraBuildStage(core);
  const {photosView} = window.loraPhotosStage(core);

  const live = page => P === page && page.screen.active;
  const images = () => P?.row?.images || 0;
  const captioned = () => P?.row?.captioned_images || 0;
  const allDone = () => images() > 0 && captioned() === images();
  const build = () => P.item.builder || (P.job ? F().builderSummary(F().cleanJob(P.job)) : null);

  function hide() {
    if (!P) return;
    P.view?.stop?.();
    P.screen.dispose();
    P.root?.replaceChildren();
    P = null;
  }

  async function show(route, ctx) {
    // A step change on the same dataset keeps its data.
    if (P && P.folder === route.folder && P.row && !P.loadError && P.screen.active) { P.step = route.step; P.menu = false; renderStep(); return; }
    hide();
    const screen = ctx.screen.latest("dataset-page");
    P = {ctx, sh: ctx.shared, screen, folder: route.folder, step: route.step, root: document.getElementById("dp-root"), item: {id: null, kind: "person", name: dsLabel(route.folder), builder: null}, writes: 0,
      focusTitle: (() => { const t = focusTitleFor; focusTitleFor = null; return t; })(), row: null, job: null, loadError: "", seq: 0, view: null, menu: false, renaming: false, renameError: "", note: "", noteError: "", noteHref: "", stripSig: "", countError: ""};
    const page = P;
    fill(page.root, crumb(dsLabel(page.folder)), page.sh.h("p", {class: "lp-note", role: "status", text: "Loading…"}));
    const onDoc = event => { if (live(page) && page.menu && !event.target.closest?.(".lp-menuwrap")) { page.menu = false; renderHead(); } };
    document.addEventListener("click", onDoc);
    screen.onCleanup(() => document.removeEventListener("click", onDoc));
    // The Captions step reads the counts every 3 s.
    screen.poll(async () => { if (live(page) && page.step === "captions" && page.row) await refreshCounts(); }, 3000);
    await load();
  }

  const crumb = name => { const {h} = P.sh; return h("nav", {class: "lw-crumb", "aria-label": "Breadcrumb"}, h("a", {href: "#datasets", text: "Datasets"}), h("span", {"aria-hidden": "true", text: "›"}), h("span", {text: name})); };

  // The dataset row from GET /api/datasets, and the job that fills it when it has no images. A late answer for another page is dropped.
  async function load() {
    const page = P, seq = ++page.seq;
    const read = page.screen.latest("dataset-load");
    page.loadError = "";
    try {
      const list = await read.json("/api/datasets");
      if (!Array.isArray(list)) throw new Error("The dataset list is incomplete.");
      const row = list.find(d => d && typeof d === "object" && d.name === page.folder) || null;
      let job = null;
      // An empty folder, or none yet (a classic build, or a save that stopped before the move), can have a build that fills it.
      if (!(row?.images > 0)) {
        let jobs;
        try { jobs = await read.json("/api/dataset-builder/jobs"); if (!Array.isArray(jobs)) throw new Error("The answer is not a list."); }
        catch (error) { if (!read.active) throw error; throw new Error(`Could not check for a build that is making images. ${page.sh.errorText(error)}`); }
        job = ownJob(jobs, page.folder);
      }
      if (!live(page) || seq !== page.seq) return;
      // A build with no folder yet shows as an empty dataset, so its page can resume and save it.
      page.row = row || (job ? {name: page.folder, display: dsLabel(page.folder), images: 0, captioned_images: 0, used_by: [], preview_files: [], pending: true} : null);
      page.job = job; page.item = {...page.item, kind: job?.spec?.subject === "character" ? "character" : "person", builder: null}; page.missing = !page.row;
    } catch (error) {
      if (!live(page) || seq !== page.seq || !read.active) return;
      page.loadError = page.sh.errorText(error);
    }
    renderAll();
  }
  // Only the counts: a poll or a photo added. It never remounts the step.
  async function refreshCounts() {
    const page = P, read = page.screen.latest("dataset-counts");
    try {
      const list = await read.json("/api/datasets");
      if (!Array.isArray(list)) throw new Error("The dataset list is incomplete.");
      const row = list.find(d => d && typeof d === "object" && d.name === page.folder);
      if (!live(page) || !read.active) return;
      if (!row) throw new Error("The dataset is not in the list.");
      page.row = row; page.countError = "";
    } catch (error) {
      if (!live(page) || !read.active) return;
      page.countError = page.sh.errorText(error);
    }
    renderMeta(); renderStrip(); page.view?.update?.(); renderNotes();
  }

  // ---- Header ----
  function renderAll() {
    const {h} = P.sh;
    if (P.loadError || P.missing) { P.view?.stop?.(); P.view = null; }
    if (P.loadError) {
      fill(P.root, crumb(dsLabel(P.folder)), h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "This dataset did not load."}), h("p", {text: P.loadError}),
        h("button", {type: "button", class: "btn", id: "dp-retry", text: "Try again", on: {click: () => { fill(P.root, crumb(dsLabel(P.folder)), h("p", {class: "lp-note", role: "status", text: "Loading…"})); load(); }}})));
      return;
    }
    if (P.missing) {
      fill(P.root, crumb(dsLabel(P.folder)), h("div", {class: "lw-locked"}, h("h2", {text: "That dataset isn't here"}), h("p", {text: "It may have been renamed or deleted."}), h("a", {class: "btn primary", href: "#datasets", text: "Back to Datasets"})));
      return;
    }
    P.top = h("div", {class: "lw-top"});
    P.headEl = h("div", {class: "lw-head"});
    P.stripEl = h("div", {class: "dp-strip"});
    P.noteEl = h("div", {class: "dp-notes"});
    P.host = h("div", {class: "lw-stage", id: "dp-stage"});
    fill(P.top, crumb(P.row.display || dsLabel(P.folder)), P.headEl, P.stripEl);
    fill(P.root, P.top, P.noteEl, P.host);
    P.stripSig = "";
    renderHead(); renderStrip(); renderNotes();
    renderStep();
  }
  function usedLine() {
    const {h} = P.sh, flow = window.loraFlowLogic, parts = flow.usedParts(P.row.used_by);
    return parts.length ? h("span", {}, "used by ", parts.map(p => typeof p === "string" ? p : h("a", {href: `#loras/${p.id}`, text: p.name}))) : h("span", {text: "not used"});
  }
  function renderMeta() {
    if (!P.metaEl) return;
    const {h} = P.sh, bits = [h("span", {text: P.sh.plural(images(), "image", "images")}), h("span", {text: `${captioned()} captioned`}), usedLine()];
    fill(P.metaEl, bits.flatMap((b, i) => [i ? h("span", {class: "lp-sep", "aria-hidden": "true", text: "·"}) : null, b]));
    P.useBtn?.classList.toggle("primary", allDone());
  }
  function useInNewLora() { window.pendingNewLoraDataset = P.folder; window.lorasOpen("#loras/new"); }
  function renderHead() {
    const {h, svg} = P.sh, page = P, row = P.row, label = row.display || dsLabel(P.folder);
    P.metaEl = h("div", {class: "lw-meta"});
    let title;
    if (P.renaming) {
      const input = h("input", {type: "text", class: "input lp-rename", id: "dp-rename", value: page.renameDraft ?? label, maxlength: "64", "aria-label": "Dataset name", on: {input: () => { page.renameDraft = input.value; page.renameFailed = null; if (page.renameError) { page.renameError = ""; page.headEl.querySelector(".lp-titleedit .lp-err")?.remove(); } }}});
      const stop = () => { page.renaming = false; page.renameDraft = null; page.renameError = ""; page.focusTitle = page.folder; renderHead(); };
      input.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); rename(input.value); } else if (event.key === "Escape") { event.preventDefault(); if (!page.renameBusy) stop(); } });
      // Leaving the field saves. A removed field (Esc, a save) has renaming false already, and an empty one cancels.
      input.addEventListener("blur", () => { if (!page.renaming || page.renameBusy || !input.isConnected) return; if (page.renameFailed === input.value) return; if (input.value.trim()) rename(input.value); else stop(); });
      title = h("div", {class: "lp-titleedit"}, input, page.renameError ? h("p", {class: "lp-hint lp-err", role: "alert", text: page.renameError}) : null);
      setTimeout(() => { if (input.isConnected) { input.focus(); input.select?.(); } }, 0);
    } else {
      const startRename = () => { if (page.row.pending) return; page.menu = false; page.renaming = true; page.renameError = ""; page.renameDraft = null; renderHead(); };
      title = h("div", {class: "lp-titlerow"}, h("h1", {id: "dp-title", tabindex: "-1", on: {click: startRename}, text: label}),
        row.pending ? null : h("button", {type: "button", class: "btn lp-quiet lp-pencil", id: "dp-rename-btn", "aria-label": `Rename ${label}`, title: "Rename", on: {click: startRename}}, svg(ICON.edit)));
    }
    const item = (cls, icon, text, onclick) => h("button", {type: "button", role: "menuitem", class: `lp-item ${cls}`, on: {click: onclick}}, svg(ICON[icon]), h("span", {text}));
    const toggle = h("button", {type: "button", class: "btn lp-more", id: "dp-more", "aria-label": `More for ${label}`, "aria-haspopup": "menu", "aria-expanded": String(page.menu), on: {click: event => { event.stopPropagation(); page.menu = !page.menu; renderHead(); if (page.menu) page.headEl.querySelector(".lp-menu .lp-item")?.focus(); }}}, svg(ICON.more));
    const close = () => { page.menu = false; renderHead(); };
    const popup = page.menu ? h("div", {class: "lp-menu", role: "menu", "aria-label": `Actions for ${label}`, on: {keydown: event => { if (event.key === "Escape") { close(); page.headEl.querySelector(".lp-more")?.focus(); } }}},
      item("", "edit", "Rename", () => { page.menu = false; page.renaming = true; page.renameError = ""; page.renameDraft = null; renderHead(); }),
      item("", "copy", "Duplicate", () => { close(); duplicate(); }),
      item("", "quality", "Check quality", () => { close(); window.reviewDataset(page.folder, page.screen); }),
      item("lp-bad", "trash", "Delete…", () => { close(); window.openDatasetDelete(page.row, page.headEl.querySelector(".lp-more"), () => { if (P === page) page.ctx.go("#datasets", true); }); })) : null;
    P.useBtn = h("button", {type: "button", class: `btn${allDone() ? " primary" : ""}`, id: "dp-use", text: "Use in a new LoRA", on: {click: useInNewLora}});
    fill(P.headEl, P.sh.thumb({name: label, dataset_info: {name: P.folder, preview_files: row.preview_files || [], missing: false}}, "lg"), h("div", {class: "lw-title"}, title, P.metaEl),
      // A dataset whose folder its build has not saved yet has nothing to rename, copy, delete or train on.
      row.pending ? null : h("div", {class: "lw-head-actions"}, P.useBtn, h("div", {class: "lp-menuwrap"}, toggle, popup)));
    renderMeta();
    if (page.focusTitle === page.folder && !page.renaming) { page.focusTitle = null; document.getElementById("dp-title")?.focus({preventScroll: true}); }
  }
  function renderNotes() {
    const {h} = P.sh;
    if (P.noteEl) fill(P.noteEl, P.noteError ? h("p", {class: "lp-err", role: "alert", text: P.noteError}) : null, P.note ? h("p", {class: "lp-note", role: "status"}, P.note, P.noteHref ? [" ", h("a", {href: P.noteHref, text: "Open it"})] : null) : null,
      P.countError ? h("p", {class: "lp-note", role: "status", text: `The counts may be old. ${P.countError}`}) : null);
  }
  async function rename(value) {
    const page = P, name = value.trim();
    if (page.renameBusy) return;
    page.renameDraft = value;
    if (!name) { page.renameError = "Type a name."; renderHead(); return; }
    if (name === (page.row.display || dsLabel(page.folder))) { page.renaming = false; page.renameDraft = null; page.focusTitle = page.folder; renderHead(); return; }
    page.renameBusy = true;
    try {
      const out = await send(page.screen, `/api/datasets/${enc(page.folder)}`, "PATCH", {name});
      if (!live(page)) return;
      const next = String(out?.new_path || "").split("/").filter(Boolean).pop();
      if (!next || !parseRoute(hashOf(next))) throw new Error("The new name was not sent back.");
      page.renaming = false; page.renameDraft = null; page.renameFailed = null;
      // The name normalized to the same folder: the page stays, so it redraws here and takes focus.
      if (next === page.folder) { page.focusTitle = page.folder; renderHead(); return; }
      focusTitleFor = next;
      page.ctx.go(hashOf(next, page.step), true);
    } catch (error) { if (!live(page)) return; page.renameError = page.sh.errorText(error); page.renameFailed = value; renderHead(); }
    finally { page.renameBusy = false; }
  }
  async function duplicate() {
    const page = P;
    if (page.duplicating) return;
    page.duplicating = true;
    page.note = "Duplicating…"; page.noteHref = ""; page.noteError = ""; renderNotes();
    try {
      const copy = await send(page.screen, `/api/datasets/${enc(page.folder)}/duplicate`, "POST", {});
      if (!live(page)) return;
      if (typeof copy?.name !== "string" || !copy.name) throw new Error("The copy has no name.");
      page.note = `Duplicated as ${dsLabel(copy.name)}.`; page.noteHref = hashOf(copy.name); renderNotes();
    } catch (error) { if (!live(page)) return; page.note = ""; page.noteError = `Could not duplicate. ${page.sh.errorText(error)}`; renderNotes(); }
    finally { page.duplicating = false; }
  }

  // ---- The two steps ----
  function steps() {
    const b = build(), n = images(), un = n - captioned();
    let first;
    if (n === 0 && b) first = {state: F().BUILD_RUNNING.includes(b.status) ? "working" : "current", text: F().buildStatusText(b)};
    else if (n === 0) first = {state: "warn", text: "Add images"};
    else first = n < MIN ? {state: "warn", text: `${MIN} images at least`} : {state: "done", text: "Done"};
    const second = n === 0 ? {state: "locked", text: "Add images first"} : un === 0 ? {state: "done", text: "Done"} : {state: "warn", text: `${un} without a caption`};
    return [["images", "Images", first], ["captions", "Captions", second]];
  }
  function renderStrip() {
    if (!P?.stripEl) return;
    const list = steps(), sig = JSON.stringify([list, P.step]);
    if (sig === P.stripSig) return;
    P.stripSig = sig;
    const {h, svg} = P.sh, spot = P.stripEl.contains(document.activeElement) ? document.activeElement.id : "";
    const wrap = h("ol", {class: "lw-strip lw-strip-2", "aria-label": "Dataset steps"});
    list.forEach(([id, title, st], i) => {
      const locked = st.state === "locked", here = P.step === id;
      const mark = h("span", {class: "lw-mark", "aria-hidden": "true"}, st.state === "done" ? svg(ICON.check) : locked ? svg(ICON.lock) : st.state === "warn" ? svg(ICON.warn) : st.state === "working" ? svg(ICON.busy) : h("span", {text: String(i + 1)}));
      const body = h("span", {class: "lw-step-t"}, h("strong", {text: title}), h("small", {text: st.text}));
      const cls = `lw-step is-${st.state}${here ? " is-here" : ""}`;
      wrap.append(h("li", {}, locked ? h("span", {class: cls, "aria-disabled": "true", title: st.text}, mark, body)
        : h("a", {class: cls, id: `dp-step-${id}`, href: hashOf(P.folder, id), "aria-current": here ? "step" : null, title: st.text}, mark, body)));
    });
    const now = list.find(([id]) => id === P.step);
    fill(P.stripEl, wrap, now ? h("p", {class: "lw-strip-now", text: `${now[1]} · ${now[2].text}`}) : null);
    if (spot) document.getElementById(spot)?.focus({preventScroll: true});
  }
  function renderStep() {
    P.view?.stop?.(); P.view = null;
    if (P.step === "captions" && images() === 0) { P.step = "images"; history.replaceState(null, "", hashOf(P.folder)); }
    P.view = P.step === "captions" ? captionsView() : imagesView();
    P.host.replaceChildren(P.view.el);
    renderStrip();
    P.view.start?.();
  }

  // The Captions step: the TagPilot iframe and the count bar. onTrain goes to the LoRA that trains on this dataset, or New LoRA.
  function captionsView() {
    const page = P, {h} = P.sh;
    const note = h("div", {class: "lw-cap-bar"});
    const iframe = h("iframe", {class: "lw-tp", title: "Captions — TagPilot"});
    const el = h("section", {class: "lw-card lw-card-flush", "aria-label": "Captions"}, note, iframe);
    let tp = null, barSig = "";  // Per mount: a new bar element starts empty, so it draws once even when the counts are the same.
    function bar() {
      const n = images(), c = captioned(), sig = `${n}:${c}:${page.countError}`;
      if (sig === barSig) return;
      barSig = sig;
      const done = allDone();
      fill(note, h("div", {class: "lw-cap-t"}, h("strong", {text: `${c} of ${n} captioned`}), h("small", {text: done ? "Every image has a caption." : `${page.sh.plural(n - c, "image has", "images have")} no caption yet.`})),
        null);
    }
    bar();
    return {el, update: bar, stop: () => tp?.dispose(), start: () => {
      tp = page.screen.latest("dataset-tagpilot");
      window.mountTagpilot(tp, {iframe, dataset: page.folder, trigger: "", onTrain: () => window.lorasTrain({dataset: page.folder})});
    }};
  }

  // The Images step: a build, the photo grid, or the empty state with two ways to add images.
  function imagesView() {
    const page = P, {h} = P.sh;
    if (images() === 0 && page.job) return buildStage(page.job.id);
    const el = h("section", {class: "lw-card", "aria-label": "Images"});
    const S = {way: "", gen: null, busy: false, error: "", status: "", photos: null, who: null};
    function photos(mode) {
      return photosView({dataset: page.folder, edit: true, mode, switchTo: async name => { page.ctx.go(hashOf(name)); },
        next: step => step === "captions" ? hashOf(page.folder, "captions") : "#loras/new", open: step => { if (step === "train") { useInNewLora(); return true; } return false; },
        trainText: "Use in a new LoRA", key: () => `${images()}:${captioned()}`, changed: refreshCounts});
    }
    function mount(view) { S.photos = view; draw(); return view.start(); }
    function draw() {
      if (S.photos) { fill(el, S.photos.el); return; }
      const spot = el.contains(document.activeElement) ? document.activeElement.id : "", at = document.activeElement?.selectionStart;
      const file = h("button", {type: "button", class: "btn", id: "dp-myphotos", text: "Add photos", on: {click: addPhotos}});
      fill(el, h("div", {class: "lw-empty"}, h("h2", {text: "Add the images this dataset holds"}), h("p", {text: "Add your own photos, or generate images from a description. Then you caption them."})),
        h("div", {class: "lw-ways"},
          h("div", {class: "lw-way"}, h("strong", {text: "My photos"}), h("p", {text: "Upload what you have. You add and check the photos here."}), file),
          h("div", {class: "lw-way"}, h("strong", {text: "Generate from a description"}), h("p", {text: "We make the images, here. You pick a look and watch them come in."}),
            // The builder saves into <repeats>_<name>, and its name takes letters, digits, _ and - only: another folder cannot be filled.
            !BUILD_FOLDER.test(page.folder) ? h("p", {class: "lp-note", id: "dp-gen-name", text: "To generate images into it, rename this dataset to letters, digits, _ and - only."})
              : S.gen ? null : h("button", {type: "button", class: "btn", id: "dp-describe", disabled: S.busy, text: "Describe your subject", on: {click: openGen}}))),
        S.gen ? h("div", {class: "lw-way lw-way-gen"}, kindField(S.gen), genFields(S.gen, "dp-gen", draw), h("div", {class: "lw-actions"}, h("button", {type: "button", class: "btn primary", id: "dp-start", disabled: S.busy || !genReady(S.gen), text: S.busy ? "Starting…" : "Start making images", on: {click: startGen}}),
          h("button", {type: "button", class: "btn lp-quiet", disabled: S.busy, text: "Cancel", on: {click: () => { S.gen = null; draw(); }}}))) : null,
        S.status ? h("p", {class: "lp-note", role: "status", text: S.status}) : null,
        S.error ? h("p", {class: "lp-err", role: "alert"}, S.error, S.who ? [" ", h("a", {href: S.who.href || F().routeHash(S.who.id, "dataset"), text: S.who.id === null ? "Open it" : `Open ${S.who.name}`})] : null) : null);
      const again = spot && document.getElementById(spot);
      if (again) { again.focus({preventScroll: true}); try { if (at != null) again.setSelectionRange(at, at); } catch (e) { /* not a text field */ } }
    }
    // The file picker needs the click that asked for it: it opens as soon as the grid has loaded.
    async function addPhotos() {
      const view = photos("photos");
      await mount(view);
      if (live(page) && S.photos === view) view.pick();
    }
    // A dataset has no LoRA kind: the builder needs to know if it keeps a person's face or a character's design.
    function kindField(g) {
      const sel = h("select", {class: "lw-select", id: "dp-gen-kind", on: {change: () => { g.kind = sel.value; P.item.kind = g.kind; }}},
        h("option", {value: "person", text: "A person"}), h("option", {value: "character", text: "A character: a creature, robot, mascot"}));
      sel.value = g.kind;
      return h("div", {class: "lw-field lw-field-first"}, h("label", {class: "lw-label", for: "dp-gen-kind", text: "What is it?"}), sel);
    }
    function openGen() { S.gen = Object.assign(genState(), {kind: "person"}); P.item.kind = "person"; draw(); loadPreflight(S.gen, page, draw); document.getElementById("dp-gen-prompt")?.focus(); }
    async function startGen() {
      if (S.busy || !genReady(S.gen)) return;
      S.busy = true; S.error = ""; S.status = "Starting your build…"; draw();
      try {
        const made = await startBuild(page, null, S.gen);
        if (!live(page)) return;
        if (!F().jobAnswerFor({jobId: made?.id, loraId: null}, made)) throw new Error("ControlPilot sent an answer that is not this build.");
        page.job = F().cleanJob(made);
        renderStep();
      } catch (error) {
        if (!live(page)) return;
        S.busy = false; S.status = ""; S.error = page.sh.errorText(error); S.who = null; draw();
        // One build at a time: say whose build holds the builder, with a link, once it is known.
        if (/makes images at a time/i.test(S.error)) {
          const shown = S.error;
          activeBuilder(page).then(who => { if (live(page) && who && S.error === shown) { S.error = F().buildErrorText("already running", who); S.who = who; draw(); } });
        }
      }
    }
    if (images() > 0) { S.photos = photos("done"); }
    draw();
    return {el, start: () => S.photos?.start(), stop: () => S.photos?.stop(), update: () => S.photos?.update()};
  }

  window.datasetPage = {show, hide, parseRoute, hashOf, ownJob, jobFolder};
})();
