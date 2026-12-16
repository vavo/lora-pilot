(() => {
  // LoRAs section (v6): the list of trained and downloaded LoRAs, and the router for #loras/new and #loras/<id>/<stage>.
  // The LoRA page and New LoRA live in lora-page.js; this file shares its helpers, rename, download and delete with it.
  let L = null;
  const $ = id => document.getElementById(id);
  const STATUS = {training: ["Training", "run"], ready: ["Ready", "ok"], not_published: ["Not in library yet", "warn"], failed: ["Failed", "bad"], deleting: ["Deleting…", "warn"], empty: ["No checkpoint yet", ""]};

  // ---- Pure helpers (exported for tests as window.lorasLogic) ----
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const FAMILY_LABELS = {sdxl: "SDXL", sd15: "SD 1.5", flux1: "FLUX.1", sd35_medium: "SD 3.5 Medium", sd35_large: "SD 3.5 Large", anima: "Anima", lumina2: "Lumina-Image 2.0", hunyuan_image21: "HunyuanImage 2.1"};
  const familyLabel = lora => lora.family ? FAMILY_LABELS[lora.family] || lora.family : "";
  function metaParts(lora) {
    const parts = [];
    const fam = familyLabel(lora);
    if (fam) parts.push({text: fam});
    if (lora.trigger) parts.push({text: lora.trigger, mono: true, label: "Trigger word"});
    if (lora.checkpoint_count || lora.size_bytes) parts.push({text: `${plural(lora.checkpoint_count || 0, "checkpoint", "checkpoints")}${lora.size_bytes ? ` · ${window.formatBytes(lora.size_bytes)}` : ""}`});
    if (lora.dataset) parts.push({text: `Dataset ${lora.dataset.replace(/^\d+_/, "")}`});
    return parts;
  }
  const groupLoras = list => [
    {id: "trained", title: "Trained here", items: list.filter(l => l.source === "trained")},
    {id: "downloaded", title: "Downloaded", items: list.filter(l => l.source !== "trained")},
  ].filter(g => g.items.length);
  const canGenerate = lora => !!(lora.checkpoint && lora.checkpoint.file) && lora.status !== "deleting";
  const noDownloadReason = lora => lora.status === "training" ? "Wait for training to stop first." : "This LoRA has no checkpoint file yet.";
  const hasFile = lora => !!lora.checkpoint && lora.status !== "deleting" && lora.status !== "training" && lora.size_bytes > 0;
  // What the delete dialog says, as one object so a test can read it without a page.
  function deletePlan(lora, usage, error) {
    const removes = usage?.removes;
    const parts = [];
    if (removes) {
      if (removes.checkpoints) parts.push(`${plural(removes.checkpoints, "checkpoint", "checkpoints")} (${window.formatBytes(removes.size_bytes)})`);
      if (lora.source === "trained") parts.push("its training runs and settings");
    }
    const unchecked = !!usage && usage.comfy_checked === false;
    // An unreadable queue has its own box with a retry button, so its blocker line is not repeated.
    const blockers = (usage?.blockers || []).filter(b => !(unchecked && b.kind === "comfy_unavailable")).map(b => b.label);
    return {
      title: `Delete “${lora.name}”?`, removes: parts, dataset: usage?.dataset || null, blockers, unchecked, error: error || "",
      canDelete: !!usage && !blockers.length && !unchecked,
    };
  }
  function errorText(error) {
    const text = String(error?.message || error);
    try { const d = JSON.parse(text).detail; if (typeof d === "string") return d; if (Array.isArray(d)) return d.map(x => x.msg || x).join(" "); } catch (e) { /* plain text */ }
    return text;
  }
  window.lorasLogic = {metaParts, groupLoras, deletePlan, canGenerate, hasFile, familyLabel, errorText};

  // ---- DOM helpers ----
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (name === "class") el.className = value;
      else if (name === "text") el.textContent = value;
      else if (name === "on") for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn);
      else if (["type", "href", "disabled", "hidden", "title", "value", "id", "download"].includes(name)) el[name] = value;
      else el.setAttribute(name, value === true ? "" : String(value));
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  }
  const svg = path => { const s = h("span", {class: "lp-ico", "aria-hidden": "true"}); s.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`; return s; };
  const ICON = {
    more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
    edit: '<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/>',
    down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
    layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-9 9"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  };

  window.initLoras = async function (screen = window.createScreenLifecycle()) {
    const start = window.pendingLorasRoute || "#loras";
    window.pendingLorasRoute = null;
    // A note for a LoRA page stays for lora-page.js, which shows it once.
    const forList = window.loraFlowLogic.parseRoute(start).view === "list";
    L = {screen, loras: [], loaded: false, error: "", menu: null, renaming: null, renameError: "", note: forList && window.pendingLorasNote || "", del: null, route: null, writes: 0};
    if (forList) window.pendingLorasNote = null;
    $("lp-delete").addEventListener("close", () => { const opener = L?.del?.opener; if (L) L.del = null; opener?.isConnected && opener.focus(); });
    const onDoc = event => { if (L.menu && !event.target.closest?.(".lp-menuwrap")) closeMenu(false); };
    const onKey = event => { if (event.key === "Escape" && L.menu) { closeMenu(true); } };
    // Back and Forward away from a Captions stage with unsaved captions ask first. Cancel returns to the page.
    const onHash = () => {
      if (!/^#loras(\/|$)/.test(location.hash)) return;
      if (!window.loraPage?.confirmLeave(location.hash)) { history.pushState(null, "", L.hash); return; }
      applyRoute();
    };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", onHash);
    screen.onCleanup(() => { document.removeEventListener("click", onDoc); document.removeEventListener("keydown", onKey); window.removeEventListener("hashchange", onHash); });
    // A list that holds a training LoRA refreshes itself. It waits while a menu, a rename or a dialog is open.
    screen.poll(async () => {
      if (L.route?.view !== "list" || !L.loaded || L.menu || L.renaming || L.del || !L.loras.some(l => l.status === "training" || flow().buildRunning(l))) return;
      await load(true);
    }, 5000);
    history.replaceState(null, "", start);
    await applyRoute();
  };
  window.stopLoras = function () { const dialog = $("lp-delete"); if (dialog?.open) dialog.close(); window.loraPage?.hide(); L = null; };

  // Open a LoRA route from anywhere: inside the section it adds a history entry, from another section it loads this one.
  window.lorasOpen = function (hash) {
    if (L && L.screen.active) {
      // The section is open already, so initLoras does not run: the list takes a waiting note here.
      if (window.loraFlowLogic.parseRoute(hash).view === "list" && window.pendingLorasNote) { L.note = window.pendingLorasNote; window.pendingLorasNote = null; }
      if (location.hash === hash) applyRoute(); else location.hash = hash;
      return;
    }
    window.pendingLorasRoute = hash;
    window.loadSection("loras");
  };
  // Training from elsewhere (Datasets "Train", TagPilot "Continue to Runs" or "Save & train", a run in the jobs tray)
  // opens the Runs stage of the LoRA that owns the run, or of the newest LoRA on the dataset (the list is newest first).
  // With none, New LoRA opens with the dataset chosen. A locked Runs stage says which stage comes first.
  let trainSeq = 0;
  window.lorasTrain = async function ({dataset = "", runId = ""} = {}) {
    // A late answer moves nobody: the user opened another page, or clicked again, while the list loaded.
    const seq = ++trainSeq, from = location.hash;
    const stale = () => seq !== trainSeq || location.hash !== from;
    let loras;
    try {
      loras = (await window.fetchJson("/api/lora-library"))?.loras;
      if (!Array.isArray(loras)) throw new Error("The LoRA list answer has no list.");
    }
    catch (error) {
      if (stale()) return;
      // A failed read is not "no LoRA": the list says why, and nothing new is made.
      window.pendingLorasNote = `Could not find the LoRA ${dataset ? `of the dataset “${String(dataset).replace(/^\d+_/, "")}”` : "of this run"}. ${errorText(error)}`;
      window.lorasOpen("#loras");
      return;
    }
    if (stale()) return;
    // A malformed item (not an object, runs not a list) is skipped, never thrown on.
    const live = loras.filter(l => l && typeof l === "object" && l.source === "trained" && l.status !== "deleting");
    const owner = (runId && live.find(l => Array.isArray(l.runs) && l.runs.includes(runId))) || (dataset && live.find(l => l.dataset === dataset));
    if (owner) { window.lorasOpen(window.loraFlowLogic.routeHash(owner.id, "train")); return; }
    // A run that no LoRA lists yet still opens: classic guided training shows every run.
    if (runId) { window.pendingTrainingRun = runId; window.loadSection("trainpilot"); return; }
    window.pendingNewLoraDataset = dataset || null;
    window.lorasOpen("#loras/new");
  };

  async function applyRoute() {
    if (!L) return;
    const route = window.loraFlowLogic.parseRoute(location.hash);
    L.route = route;
    L.hash = location.hash;
    const listing = route.view === "list";
    $("lp-page").hidden = !listing;
    $("lw-root").hidden = listing;
    if (listing) { window.loraPage?.hide(); L.menu = null; render(); await load(); return; }
    window.scrollTo(0, 0);
    await window.loraPage.show(route, {screen: L.screen, shared, go: (hash, replace) => { if (replace) { history.replaceState(null, "", hash); applyRoute(); } else location.hash = hash; }});
  }

  async function load(quiet) {
    const screen = L.screen;
    L.error = "";
    if (!L.loaded && !quiet) render();
    const seq = L.writes;
    try {
      const data = await screen.json("/api/lora-library");
      if (seq !== L.writes) return;  // A rename answered while this list was read; the next poll reads again.
      L.loras = data.loras || [];
      L.loaded = true;
    } catch (error) {
      if (!screen.active) return;
      L.error = errorText(error);
    }
    render();
  }

  // ---- Page ----
  function render() {
    if (!L) return;
    const state = $("lp-state"), groups = $("lp-groups"), total = $("lp-total");
    if (!state) return;
    const active = document.activeElement, key = active?.dataset?.key;
    if (!L.loaded && !L.error) { state.replaceChildren(h("p", {class: "lp-note", text: "Loading your LoRAs…"})); groups.replaceChildren(); return; }
    if (L.error && !L.loaded) {
      state.replaceChildren(h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "Your LoRAs did not load."}), h("p", {text: L.error}), h("button", {type: "button", class: "btn", text: "Try again", on: {click: load}})));
      groups.replaceChildren(); return;
    }
    const notes = [];
    if (L.error) notes.push(h("p", {class: "lp-note lp-err", role: "alert", text: `The list could not refresh. ${L.error}`}));
    if (L.note) notes.push(h("p", {class: "lp-note", text: L.note}));
    state.replaceChildren(...notes);
    const size = L.loras.reduce((n, l) => n + (l.size_bytes || 0), 0);
    total.textContent = L.loras.length ? `${plural(L.loras.length, "LoRA", "LoRAs")} · ${window.formatBytes(size)}. Rename one, download its file, or use it in Generate.` : "Your trained and downloaded LoRAs, in one place.";
    if (!L.loras.length) {
      groups.replaceChildren(h("div", {class: "lp-empty"}, svg(ICON.layers), h("h2", {text: "No LoRAs yet"}),
        h("p", {text: "A LoRA teaches the base model one subject, like a person, a character or a style. Train one here, or download one in Models."}),
        h("div", {class: "lp-empty-actions"}, h("a", {class: "btn primary", href: "#loras/new", text: "Make your first LoRA"}), h("a", {class: "btn", href: "#models", "data-open-section": "models", text: "Browse models"}))));
      return;
    }
    const pins = flow().pinned(L.loras), pinIds = new Set(pins.map(l => l.id));
    // A failed refresh shows the note above; the pinned card says its numbers may be old.
    const pinBox = pins.length ? [h("section", {class: "lp-pins", "aria-label": "Running now"}, pins.map(pinCard))] : [];
    groups.replaceChildren(...pinBox, ...groupLoras(L.loras.filter(l => !pinIds.has(l.id))).map(g => h("section", {class: "lp-group", "aria-label": g.title},
      h("div", {class: "lp-grouphead"}, h("h2", {text: g.title}), h("span", {class: "lp-count", text: String(g.items.length)})),
      h("div", {class: "lp-card", role: "list"}, g.items.map(row)))));
    if (key) groups.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({preventScroll: true});
  }

  const flow = () => window.loraFlowLogic;
  // The stage strip. In a list row it links to each open stage. On the LoRA page it is the tab bar.
  function strip(lora, opts = {}) {
    const states = flow().stageStates(lora);
    const wrap = h("ol", {class: `lw-strip${opts.compact ? " is-compact" : ""}`, "aria-label": "LoRA stages"});
    flow().STAGES.forEach((id, n) => {
      const st = states[id], locked = st.state === "locked";
      const current = opts.current === id;
      const mark = h("span", {class: "lw-mark", "aria-hidden": "true"}, st.state === "done" ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>') : locked ? svg('<rect x="6" y="11" width="12" height="9" rx="2"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/>') : st.state === "warn" ? svg('<path d="M12 8v5M12 16.5v.01"/>') : st.state === "working" ? svg('<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>') : h("span", {text: String(n + 1)}));
      // Compact (list row): the mark sits in the label line, a thin bar under it, the text under the bar.
      const body = opts.compact ? h("span", {class: "lw-step-t"}, h("strong", {}, mark, h("span", {text: flow().STAGE_TITLES[id]})), h("span", {class: "lw-bar", "aria-hidden": "true"}, h("i", {})), h("small", {text: st.text}))
        : h("span", {class: "lw-step-t"}, h("strong", {text: flow().STAGE_TITLES[id]}), h("small", {text: st.text}));
      const cls = `lw-step is-${st.state}${current ? " is-here" : ""}`;
      const tip = locked ? st.reason : st.text;
      const step = locked ? h("span", {class: cls, "aria-disabled": "true", title: tip}, opts.compact ? null : mark, body)
        : h("a", {class: cls, href: flow().routeHash(lora.id, id), "aria-current": current ? "step" : null, title: tip, "data-stage": id, on: opts.onPick ? {click: event => { event.preventDefault(); opts.onPick(id); }} : {}}, opts.compact ? null : mark, body);
      wrap.append(h("li", {}, step));
    });
    return wrap;
  }
  function thumb(lora, size) {
    const initial = (lora.name.match(/[A-Za-z0-9]/) || ["L"])[0].toUpperCase();
    const letter = h("span", {text: initial});
    const box = h("div", {class: `lp-thumb${size ? ` lp-thumb-${size}` : ""}`, "aria-hidden": "true"}, svg(ICON.layers), letter);
    const file = lora.dataset_info?.preview_files?.[0];
    if (file && !lora.dataset_info.missing) {
      const img = h("img", {src: `/api/datasets/${encodeURIComponent(lora.dataset_info.name)}/preview?file=${encodeURIComponent(file)}`, alt: "", loading: "lazy", on: {error: () => img.remove()}});
      box.append(img);
    }
    return box;
  }

  function row(lora) {
    const [label, tone] = STATUS[lora.status] || [lora.status, ""];
    const renaming = L.renaming === lora.id;
    const trained = lora.source === "trained";
    const meta = h("div", {class: "lp-meta"});
    metaParts(lora).forEach((p, i) => { if (i) meta.append(h("span", {class: "lp-sep", "aria-hidden": "true", text: "·"})); meta.append(h("span", {class: p.mono ? "mono lp-trigger" : "", title: p.label, text: p.text})); });
    const busy = lora.status === "deleting";
    let title;
    if (renaming) {
      const input = h("input", {type: "text", class: "input lp-rename", value: lora.name, maxlength: "80", "aria-label": `New name for ${lora.name}`, "data-key": `name:${lora.id}`, on: {keydown: event => { if (event.key === "Enter") { event.preventDefault(); saveRename(lora, input.value); } else if (event.key === "Escape") { event.stopPropagation(); cancelRename(); } }}});
      const help = h("p", {class: lora.id && L.renameError ? "lp-hint lp-err" : "lp-hint", role: L.renameError ? "alert" : null, text: L.renameError || (lora.checkpoint ? `Only the name shown here changes. The file keeps its name: ${lora.checkpoint.file.split("/").pop()}.` : "Only the name shown here changes.")});
      title = h("div", {class: "lp-titleedit"}, h("div", {class: "lp-renamerow"}, input, h("button", {type: "button", class: "btn primary", text: "Save name", on: {click: () => saveRename(lora, input.value)}}), h("button", {type: "button", class: "btn lp-quiet", text: "Cancel", on: {click: cancelRename}})), help);
      setTimeout(() => { if (document.activeElement !== input && input.isConnected) { input.focus(); input.select?.(); } }, 0);
    } else title = trained && !busy ? h("a", {class: "lp-name lp-namelink", href: `#loras/${lora.id}`, text: lora.name}) : h("div", {class: "lp-name", text: lora.name});
    const next = trained && !busy ? flow().nextStep(lora) : null;
    const percent = trained ? flow().rowProgress(lora) : undefined;
    const building = trained && !busy ? flow().rowBuild(lora) : undefined;
    const main = h("div", {class: "lp-main"}, title, meta);
    if (trained && !busy) main.append(strip(lora, {compact: true}));
    if (percent !== undefined) main.append(h("div", {class: "lp-run"}, h("div", {class: "lp-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": percent == null ? null : String(Math.round(percent)), "aria-label": `Training ${lora.name}`}, h("span", {style: `width:${percent == null ? 4 : Math.max(2, Math.min(100, percent))}%`})), h("span", {class: "lp-run-t", text: percent == null ? "Starting training" : `Training ${Math.round(percent)}%`})));
    if (building) main.append(h("div", {class: "lp-run"}, h("div", {class: "lp-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": building.percent == null ? null : String(Math.round(building.percent)), "aria-label": `Making images for ${lora.name}`}, h("span", {style: `width:${building.percent == null ? 4 : Math.max(2, building.percent)}%`})), h("span", {class: "lp-run-t", text: building.text})));
    return h("div", {class: `lp-row${trained && !busy ? " is-flow" : ""}`, role: "listitem", "data-id": lora.id},
      thumb(lora),
      main,
      trained && !busy ? null : h("span", {class: `lp-status ${tone}`, text: label}),
      h("div", {class: "lp-actions"},
        next ? h("a", {class: `btn lp-next${next.stage === "test" || next.quiet || next.label === "Watch the run" ? "" : " primary"}`, href: flow().routeHash(lora.id, next.stage), "data-key": `next:${lora.id}`, text: next.label}) : null,
        canGenerate(lora) ? h("button", {type: "button", class: "btn lp-gen", "data-key": `gen:${lora.id}`, "aria-label": `Generate with ${lora.name}`, on: {click: () => generateWith(lora)}}, svg(ICON.spark), h("span", {class: "lp-gen-t", text: "Generate"})) : null,
        busy ? null : menu(lora)));
  }

  // A running LoRA on top of the list: stage, progress, a ~ETA when the run gives one.
  function pinCard(lora) {
    const info = flow().pinInfo(lora), next = flow().nextStep(lora), pct = info.percent;
    const meta = h("div", {class: "lp-meta"});
    metaParts(lora).forEach((p, i) => { if (i) meta.append(h("span", {class: "lp-sep", "aria-hidden": "true", text: "·"})); meta.append(h("span", {class: p.mono ? "mono lp-trigger" : "", title: p.label, text: p.text})); });
    const facts = [info.stage, pct != null ? `${Math.round(pct)}%` : "", info.eta].filter(Boolean).join(" · ");
    return h("div", {class: `lp-card lp-pin${L.error ? " is-stale" : ""}`, role: "group", "aria-label": `Running: ${lora.name}`, "data-id": lora.id},
      h("div", {class: "lp-pin-head"}, thumb(lora),
        h("div", {class: "lp-main"}, h("div", {class: "lp-pin-title"}, h("a", {class: "lp-name lp-namelink", href: `#loras/${lora.id}`, text: lora.name}), h("span", {class: "lp-pill", text: "Running"})), meta),
        next ? h("a", {class: "btn lp-next", href: flow().routeHash(lora.id, next.stage), "data-key": `next:${lora.id}`, text: next.label}) : null),
      strip(lora, {compact: true}),
      h("div", {class: "lp-run"}, h("div", {class: "lp-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": pct == null ? null : String(Math.round(pct)), "aria-label": `${info.stage} ${lora.name}`}, h("span", {style: `width:${pct == null ? 4 : Math.max(2, Math.min(100, pct))}%`})),
        h("span", {class: "lp-run-t", text: L.error ? `${facts} · may be out of date` : facts}), L.error ? null : h("span", {class: "lp-safe", text: "● Safe to leave"})));
  }

  function menu(lora) {
    const open = L.menu === lora.id;
    const has = hasFile(lora);
    const item = (cls, icon, text, onclick, props = {}) => h("button", {type: "button", role: "menuitem", class: `lp-item ${cls}`, ...props, on: {click: onclick}}, svg(icon), h("span", {}, text, props.reason ? h("small", {text: props.reason}) : null));
    const toggle = h("button", {type: "button", class: "btn lp-more", "data-key": `more:${lora.id}`, "aria-label": `More for ${lora.name}`, "aria-haspopup": "menu", "aria-expanded": String(open), on: {click: event => { event.stopPropagation(); L.menu = open ? null : lora.id; render(); if (L.menu) document.querySelector(".lp-menu .lp-item")?.focus(); }}}, svg(ICON.more));
    const popup = open ? h("div", {class: "lp-menu", role: "menu", "aria-label": `Actions for ${lora.name}`, on: {keydown: menuKeys}},
      item("", ICON.edit, "Rename", () => { closeMenu(false); L.renaming = lora.id; L.renameError = ""; render(); }),
      has ? item("", ICON.down, "Download .safetensors", () => { closeMenu(false); download(lora); })
        : item("lp-off", ICON.down, "Download .safetensors", () => {}, {"aria-disabled": "true", reason: noDownloadReason(lora)}),
      item("lp-bad", ICON.trash, "Delete…", () => { closeMenu(false); openDelete(lora, document.querySelector(`[data-key="more:${lora.id}"]`)); })) : null;
    return h("div", {class: "lp-menuwrap"}, toggle, popup);
  }
  function menuKeys(event) {
    const items = Array.from(event.currentTarget.querySelectorAll(".lp-item"));
    const i = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown") { event.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (event.key === "ArrowUp") { event.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (event.key === "Tab") closeMenu(true);
  }
  function closeMenu(refocus) {
    const id = L.menu;
    L.menu = null;
    render();
    if (refocus && id) document.querySelector(`[data-key="more:${id}"]`)?.focus();
  }

  // ---- Rename, download, generate ----
  function cancelRename() { const id = L.renaming; L.renaming = null; L.renameError = ""; render(); document.querySelector(`[data-id="${id}"] .lp-more`)?.focus(); }
  async function saveRename(lora, value) {
    const name = value.trim();
    if (!name) { L.renameError = "Type a name."; render(); return; }
    if (name === lora.name) { cancelRename(); return; }
    const screen = L.screen, list = L;
    list.writes++;
    try {
      const updated = await screen.json(`/api/lora-library/${encodeURIComponent(lora.id)}`, {method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})});
      list.writes++;
      if (!screen.active) return;
      Object.assign(L.loras.find(l => l.id === lora.id) || {}, updated);
      if (L.renaming !== lora.id) { render(); return; }  // A late answer leaves a rename started since for another LoRA open.
      L.renaming = null; L.renameError = ""; render();
      document.querySelector(`[data-id="${lora.id}"] .lp-more`)?.focus();
    } catch (error) {
      if (!screen.active || L.renaming !== lora.id) return;
      L.renameError = errorText(error); render();
    }
  }
  function download(lora) {
    const link = h("a", {href: `/api/lora-library/${encodeURIComponent(lora.id)}/download`, download: ""});
    document.body.append(link); link.click(); link.remove();
  }
  function generateWith(lora) {
    window.pendingGenerateLora = lora.checkpoint.file;
    window.loadSection("generate");
  }

  // ---- Delete dialog ----
  function renderDelete() {
    const dialog = $("lp-delete"), body = $("lp-delete-body"), d = L.del;
    if (!d) return;
    const plan = deletePlan(d.lora, d.usage, d.error);
    $("lp-delete-title").textContent = plan.title;
    const parts = [];
    if (d.checking) parts.push(h("p", {class: "lp-note", text: "Checking what this removes…"}));
    else if (!d.usage) parts.push(h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "We could not check this LoRA."}), h("p", {text: plan.error || "Try again."}), h("button", {type: "button", class: "btn", "data-act": "retry", text: "Try again", on: {click: check}})));
    else {
      if (plan.blockers.length) parts.push(h("div", {class: "lp-box lp-box-warn", role: "alert"}, h("strong", {text: "You cannot delete this yet"}), plan.blockers.map(t => h("p", {text: t}))));
      if (plan.unchecked) parts.push(h("div", {class: "lp-box lp-box-warn", role: "alert"}, h("strong", {text: "ComfyUI could not be checked."}), h("p", {text: "A running image job may use this LoRA. Try again, or stop ComfyUI in Services, then delete."}), h("button", {type: "button", class: "btn", "data-act": "retry", text: "Try again", on: {click: check}})));
      if (plan.removes.length) parts.push(h("div", {class: "lp-box lp-box-warn"}, h("strong", {text: "This removes:"}), h("ul", {}, plan.removes.map(t => h("li", {text: t})))));
      if (plan.dataset) parts.push(h("div", {class: "lp-box lp-box-ok"}, h("strong", {text: `The dataset stays: ${plan.dataset.replace(/^\d+_/, "")}`}), h("p", {text: "Its images and captions are kept, so you can train again. Images made with this LoRA stay in the Gallery."})));
      else if (d.lora.source !== "trained") parts.push(h("p", {class: "lp-note", text: "This deletes the downloaded file from your box. You can download it again later."}));
      parts.push(h("p", {class: "lp-note", text: "This can’t be undone."}));
    }
    if (d.error && d.usage) parts.push(h("p", {class: "lp-err", role: "alert", text: d.error}));
    const cancel = h("button", {type: "button", class: "btn", "data-act": "cancel", text: "Cancel", on: {click: () => dialog.close()}});
    const go = h("button", {type: "button", class: "btn danger lp-go", "data-act": "confirm", text: d.busy ? "Deleting…" : "Delete LoRA", disabled: d.checking || d.busy || !plan.canDelete, on: {click: confirmDelete}});
    body.replaceChildren(...parts, h("div", {class: "lp-dialog-actions"}, cancel, go));
  }
  async function check() {
    const d = L.del, screen = L.screen;
    d.checking = true; d.error = ""; renderDelete();
    try { d.usage = await screen.json(`/api/lora-library/${encodeURIComponent(d.lora.id)}/usage`); }
    catch (error) { if (!screen.active || L.del !== d) return; d.usage = null; d.error = errorText(error); }
    if (L.del !== d) return;
    d.checking = false; renderDelete();
    $("lp-delete-body").querySelector("[data-act=cancel]")?.focus();
  }
  function openDelete(lora, opener, after) {
    L.del = {lora, usage: null, checking: true, busy: false, error: "", opener, after};
    $("lp-delete").showModal();
    check();
  }
  async function confirmDelete() {
    const d = L.del, screen = L.screen;
    d.busy = true; d.error = ""; renderDelete();
    try {
      await screen.json(`/api/lora-library/${encodeURIComponent(d.lora.id)}`, {method: "DELETE"});
      if (!screen.active) return;
      L.note = `Deleted “${d.lora.name}”.`;
      L.loras = L.loras.filter(l => l.id !== d.lora.id);
      // A late answer closes only its own dialog, never one opened since for another LoRA.
      if (L.del === d) { d.opener = null; $("lp-delete").close(); }
      if (d.after) d.after(d.lora);  // The deleted LoRA's own page goes back to the list.
      render();
      load();
    } catch (error) {
      if (!screen.active || L.del !== d) return;
      d.busy = false; d.error = errorText(error); renderDelete();
    }
  }

  // What lora-page.js uses from this file.
  const shared = {h, svg, ICON, errorText, strip, thumb, download, generateWith, openDelete: (lora, opener, after) => openDelete(lora, opener, after), plural, familyLabel, metaParts, canGenerate, hasFile, noDownloadReason, STATUS};
  window.lorasShared = shared;
})();
