// Gallery page: the lightbox, the full-screen image viewer, with its per-file actions. Loaded before gallery.js.
// gallery.js calls window.galleryLightbox(core) once. It reads and sets the page state through core.G and core.R, never a copy.
window.galleryLightbox = function (core) {
  const {h, btn, errorText, SOURCE_LABELS, num, baseName, dateText, icon, setText, toggle, childList, findKey, place, copyText, alive, post, say, loadMore, refreshAfterChange,
    indexOfId, guarded, applyLocal, deleteFiles, upscaleFiles, syncAll, handleKey} = core;
  // G and R change when the Gallery or a viewer opens and closes. A null check or an assignment uses core.G and core.R.
  const G = new Proxy({}, {get: (_, key) => core.G[key], set: (_, key, value) => { core.G[key] = value; return true; }});
  const R = new Proxy({}, {get: (_, key) => core.R[key]});
  /* ---------- Lightbox ---------- */
  const currentItem = () => G.lb && G.items.find(i => i.id === G.lb.id) || null;
  function columns() {
    const first = childList(R.grid)[0];
    if (!first) return 1;
    const top = first.offsetTop;
    const n = childList(R.grid).filter(c => c.offsetTop === top).length;
    return Math.max(1, n || 1);
  }
  function openLightbox(id) {
    if (!G.items.some(i => i.id === id)) return;
    const before = document.activeElement;
    const root = h("div", {class: "gal-lb", role: "dialog", "aria-modal": "true", "aria-label": "Image viewer"});
    const lb = G.lb = {id, root, before, zoom: false, detail: new Map(), wf: new Map(), req: new Map(), msgEl: h("p", {class: "gal-small gal-lb-msg", role: "status"})};
    lb.stage = h("div", {class: "gal-stage", tabindex: "-1", key: "stage"});
    lb.panel = h("aside", {class: "gal-panel", "aria-label": "Details"});
    lb.prev = h("button", {type: "button", class: "gal-nav gal-prev", key: "lb-prev", "aria-label": "Previous", on: {click: () => step(-1, true)}}, icon("prev"));
    lb.next = h("button", {type: "button", class: "gal-nav gal-next", key: "lb-next", "aria-label": "Next", on: {click: () => step(1, true)}}, icon("next"));
    lb.close = h("button", {type: "button", class: "gal-lb-close", key: "lb-close", "aria-label": "Close", on: {click: closeLightbox}}, icon("x"));
    lb.zoomBtn = h("button", {type: "button", class: "gal-lb-zoom", key: "lb-zoom", "aria-label": "Magnifier (M)", title: "Magnifier (M)", "aria-pressed": "false", on: {click: toggleZoom}}, icon("zoom"));
    lb.count = h("span", {class: "gal-lb-count"});
    root.append(h("div", {class: "gal-lb-main"}, lb.stage, lb.prev, lb.next, lb.close, lb.zoomBtn, lb.count), lb.panel);
    // Swipe on touch.
    let start = null;
    lb.stage.addEventListener("touchstart", e => { const t = e.touches?.[0]; start = t ? {x: t.clientX, y: t.clientY} : null; });
    lb.stage.addEventListener("touchend", e => {
      const t = e.changedTouches?.[0];
      if (!start || !t || lb.zoom) { start = null; return; }
      const dx = t.clientX - start.x, dy = t.clientY - start.y;
      start = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1, false);
    });
    lb.stage.addEventListener("mousemove", e => panZoom(e.clientX, e.clientY));
    lb.stage.addEventListener("touchmove", e => { const t = e.touches?.[0]; if (lb.zoom && t) panZoom(t.clientX, t.clientY); });
    R.page.append(root);
    document.body.classList.add?.("gal-lb-open");
    renderLightbox(true);
    lb.close.focus?.();
    if (!G.viewer) loadDetail(id);
  }
  function panZoom(x, y) {
    const lb = G.lb, img = lb?.media;
    if (!lb?.zoom || !img || img.tag === "video") return;
    const r = img.getBoundingClientRect?.();
    if (!r || !r.width) return;
    img.style.transformOrigin = `${Math.max(0, Math.min(100, (x - r.left) / r.width * 100))}% ${Math.max(0, Math.min(100, (y - r.top) / r.height * 100))}%`;
  }
  function toggleZoom() {
    const lb = G.lb, item = currentItem();
    if (!lb || !item || item.kind === "video") return;
    lb.zoom = !lb.zoom;
    toggle(lb.root, "zoomed", lb.zoom);
    lb.zoomBtn.setAttribute("aria-pressed", String(lb.zoom));
    if (lb.media?.style) lb.media.style.transformOrigin = "50% 50%";
  }
  function closeLightbox() {
    const lb = G.lb;
    if (!lb) return;
    lb.root.remove?.();
    document.body.classList.remove?.("gal-lb-open");
    stopLightboxMedia(lb);
    G.lb = null;
    if (G.viewer) { const back = G.viewer.back, off = G.viewer.off; off(); core.G = null; core.R = null; (back?.() || lb.before)?.focus?.({preventScroll: true}); return; }
    const key = `open:${lb.id}`;
    const target = findKey(R.grid, key);
    (target || lb.before)?.focus?.({preventScroll: true});
    target?.scrollIntoView?.({block: "nearest"});
  }
  /* A viewer over files that are not in the Gallery (the LoRA checkpoint samples). The same lightbox, with its own list.
     items: [{id, name, file_url, label}]. opts: {screen, index, back(): the element to focus on close}. No details, no delete. */
  function openViewer(items, opts = {}) {
    if (core.G || !items?.length || (opts.screen && !opts.screen.active)) return false;
    const screen = opts.screen, index = Math.min(Math.max(0, opts.index | 0), items.length - 1);
    const keys = event => handleKey(event);
    let unlink = null;
    const off = () => { document.removeEventListener("keydown", keys); unlink?.(); };
    core.G = {screen, items: items.map(i => ({kind: "image", readable: true, ...i})), next: null, total: items.length, counts: null, lb: null, dialog: null, sel: new Set(), cards: new Map(), gone: new Set(),
      viewer: {back: opts.back, off}};
    core.R = {page: document.body, grid: null};
    document.addEventListener("keydown", keys);
    unlink = screen?.onCleanup?.(() => { if (core.G?.viewer?.off === off) { stopLightboxMedia(G.lb); G.lb?.root.remove?.(); document.body.classList.remove?.("gal-lb-open"); core.G = null; core.R = null; } off(); }) || null;
    openLightbox(G.items[index].id);
    return true;
  }
  async function step(delta, refocus) {
    const lb = G.lb;
    if (!lb) return;
    let i = indexOfId(lb.id) + delta;
    if (i >= G.items.length && G.next) { await loadMore(); if (!G.lb) return; }
    if (i < 0 || i >= G.items.length) return;
    lb.id = G.items[i].id; lb.zoom = false; toggle(lb.root, "zoomed", false);
    lb.zoomBtn.setAttribute("aria-pressed", "false");
    renderLightbox(true);
    if (refocus) lb.stage.focus?.();
    if (!G.viewer) loadDetail(lb.id);
    G.cards.get(lb.id)?.el.scrollIntoView?.({block: "nearest"});
  }
  async function loadDetail(id) {
    const lb = G.lb;
    if (!lb || lb.detail.has(id)) return;
    lb.detail.set(id, {loading: true});
    try {
      const data = await G.screen.json(`/api/gallery/files/${id}`);
      if (!alive(core.G?.screen) && !core.G) return;
      lb.detail.set(id, data);
    } catch (error) { lb.detail.set(id, {failed: true}); }
    if (core.G?.lb === lb && lb.id === id) renderPanel();
  }
  function renderLightbox(media) {
    const lb = G.lb, item = currentItem();
    if (!lb) return;
    if (!item) { closeLightbox(); return; }
    const i = indexOfId(item.id);
    lb.prev.disabled = i <= 0;
    lb.next.disabled = i >= G.items.length - 1 && !G.next;
    setText(lb.count, `${i + 1} of ${num(G.total || G.items.length)}`);
    lb.zoomBtn.hidden = item.kind === "video";
    if (media || lb.shownId !== item.id) {
      lb.shownId = item.id;
      let node;
      if (item.readable === false) node = h("div", {class: "gal-lb-missing"}, icon("image"), h("p", {text: "This file cannot be read."}));
      else if (item.kind === "video") node = h("video", {src: item.file_url, controls: true, autoplay: true, playsInline: true, class: "gal-media", "aria-label": item.name});
      else node = h("img", {src: item.file_url, alt: item.prompt ? item.prompt.slice(0, 140) : item.name, class: "gal-media", draggable: false});
      if (item.kind === "image") node.addEventListener("error", () => { if (core.G?.lb === lb && lb.media === node) lb.stage.replaceChildren(h("div", {class: "gal-lb-missing"}, icon("image"), h("p", {text: "This file is not on disk any more."}))); });
      stopMedia(lb.media);
      lb.media = node;
      lb.stage.replaceChildren(node);
      preload(i);
    }
    renderPanel();
  }

  // Keep the images around the open one in the browser cache, so Next and Previous show at once.
  // Images that move out of range stop loading, so fast clicking never queues stale downloads.
  const PRELOAD = 4;
  function preload(i) {
    const lb = G.lb, keep = new Map();
    if (!lb || typeof Image !== "function") return;
    const old = lb.pre || new Map();
    for (let d = 1; d <= PRELOAD; d++) for (const j of [i + d, i - d]) {
      const item = G.items[j];
      if (!item || item.kind !== "image" || item.readable === false || !item.file_url) continue;
      let img = old.get(item.id);
      if (!img) { img = new Image(); img.decoding = "async"; img.src = item.file_url; }
      keep.set(item.id, img);
    }
    // The image now on screen loads from the same URL: keep its preload until it leaves the range.
    const open = G.items[i]?.id;
    if (old.has(open)) keep.set(open, old.get(open));
    old.forEach((img, id) => { if (!keep.has(id)) stopMedia(img); });
    lb.pre = keep;
  }
  // Stop a download or a video that is no longer shown. A detached element keeps loading otherwise.
  function stopMedia(node) {
    if (!node) return;
    if (node.tagName === "VIDEO") { node.pause?.(); node.removeAttribute?.("src"); node.load?.(); }
    else if (node.complete === false) node.src = "";
  }
  function stopLightboxMedia(lb) {
    if (!lb) return;
    stopMedia(lb.media);
    lb.pre?.forEach(stopMedia);
  }
  // Icon-only panel actions: the name goes to the aria-label and the tooltip.
  const dlLink = item => h("a", {class: "btn icon gal-act", href: item.file_url, download: item.name, key: "act:dl", "aria-label": "Download", title: "Download"}, icon("download"));
  const delBtn = item => h("button", {type: "button", class: "btn icon gal-act danger", key: "act:del", "aria-label": "Delete", title: "Delete", on: {click: () => deleteFiles([item.id])}}, icon("trash"));
  const row = (label, value) => value == null || value === "" ? null : h("div", {class: "gal-kv"}, h("dt", {text: label}), h("dd", {text: String(value)}));
  function renderPanel() {
    const lb = G.lb, item = currentItem();
    if (!lb || !item) return;
    if (G.viewer) {
      place(lb.panel, [h("div", {class: "gal-panel-head"}, h("h2", {text: item.label || item.name, title: item.name}), item.sub ? h("p", {class: "gal-small", text: item.sub}) : null),
        h("div", {class: "gal-actions gal-actions-2"}, dlLink(item)),
        item.prompt ? h("section", {class: "gal-sec"}, h("h3", {text: "Prompt"}), h("p", {class: "gal-prompt", text: item.prompt})) : null]);
      return;
    }
    const d = lb.detail.get(item.id) || {}, full = {...item, ...(d.loading || d.failed ? {} : d)};
    const typed = findKey(lb.panel, "tag-input")?.value || "";
    const wf = lb.wf.get(item.id), req = lb.req.get(item.id);
    const prompt = full.prompt;
    const collections = (G.counts?.collections || []);
    const mine = (full.collections || []).map(id => collections.find(c => c.id === id)).filter(Boolean);
    const addable = collections.filter(c => !(full.collections || []).includes(c.id));
    const sizeText = full.width && full.height ? `${full.width} × ${full.height}` : "";

    const actions = [];
    if (item.kind === "image") {
      actions.push(btn("Generate again", () => generateAgain(item), {class: "btn primary", key: "act:again", disabled: lb.busy === item.id}));
      if (d.has_graph !== false) {
        if (wf?.state === "download") {
          // Not allowed to open here: offer the file, with the reason.
        } else actions.push(btn(wf?.state === "checking" ? "Opening…" : "Open in ComfyUI", () => openInComfy(item), {key: "act:comfy", disabled: wf?.state === "checking" || d.loading}));
      }
    }
    const secondary = [
      btn(item.liked ? "Unlike" : "Like", () => likeOne(item), {class: "btn gal-act", key: "act:like", "aria-pressed": String(!!item.liked)}),
      dlLink(item),
    ];
    if (item.kind === "image") secondary.push(btn("Upscale", () => upscaleFiles([item]), {class: "btn gal-act", key: "act:up"}));
    secondary.push(delBtn(item));

    const notes = [];
    if (wf?.state === "download") {
      notes.push(h("div", {class: "gal-note", role: "status"}, h("span", {text: wf.reason || "This workflow uses nodes ControlPilot does not open automatically."}),
        h("a", {class: "btn", href: `/api/gallery/files/${item.id}/workflow?download=1`, download: "controlpilot-image.json", key: "act:wfdl", text: "Download workflow"})));
    }
    if (wf?.state === "error") notes.push(h("p", {class: "gal-small gal-err", role: "alert", text: wf.text}));
    if (req?.state === "none") notes.push(h("p", {class: "gal-small gal-err", role: "alert", text: req.text}));

    const tagInput = h("input", {class: "input", key: "tag-input", value: typed, "aria-label": "Add a tag", placeholder: "Add a tag", maxlength: "100", autocomplete: "off", on: {keydown: event => {
      if (event.key === "Enter") { event.preventDefault?.(); const v = tagInput.value.trim(); if (v) addTagOne(item, v); }
      if (event.key === "Escape") { event.stopPropagation?.(); lb.stage.focus?.(); }
    }}});
    const colSelect = h("select", {class: "select", key: "col-add", "aria-label": "Add to a collection", on: {change: () => { if (colSelect.value) collectOne(item, Number(colSelect.value), false); }}},
      h("option", {value: "", text: "Add to a collection…"}), addable.map(c => h("option", {value: String(c.id), text: c.name})));

    const settings = [row("Model", full.model), row("LoRAs", (full.loras || []).length ? full.loras.map(l => `${baseName(l.name)} · ${l.strength ?? "—"}`).join("\n") : ""),
      row("Seed", full.seed), row("Steps", full.steps), row("CFG", full.cfg), row("Sampler", full.sampler), row("Scheduler", full.scheduler), row("Size", sizeText),
      row("Date", dateText(full.mtime_ns)), row("Source", SOURCE_LABELS[full.source] || full.source), row("Path", full.path)].filter(Boolean);

    const nodes = [
      h("div", {class: "gal-panel-head"}, h("h2", {text: full.name || "File", title: full.name}), h("p", {class: "gal-small", text: [SOURCE_LABELS[full.source], dateText(full.mtime_ns)].filter(Boolean).join(" · ")})),
      h("div", {class: "gal-actions"}, actions), h("div", {class: "gal-actions gal-actions-2"}, secondary), ...notes, lb.msgEl,
      h("section", {class: "gal-sec"}, h("div", {class: "gal-sec-h"}, h("h3", {text: "Prompt"}), prompt ? btn(lb.copied ? "Copied" : "Copy prompt", () => copyPrompt(prompt), {class: "btn gal-quiet", key: "copy"}) : null),
        h("p", {class: `gal-prompt${prompt ? "" : " none"}`, text: prompt || (d.loading ? "Loading…" : "No prompt is saved in this file.")}),
        full.negative ? h("div", {class: "gal-neg"}, h("h3", {text: "Negative prompt"}), h("p", {class: "gal-prompt", text: full.negative})) : null),
      settings.length ? h("section", {class: "gal-sec"}, h("h3", {text: "Settings"}), h("dl", {class: "gal-kvs"}, settings)) : null,
      h("section", {class: "gal-sec"}, h("h3", {text: "Tags"}),
        (full.tags || []).length ? h("div", {class: "gal-tags"}, full.tags.map(t => h("span", {class: "gal-chip gal-chip-x"}, t, h("button", {type: "button", "aria-label": `Remove tag ${t}`, key: `tagx:${t}`, on: {click: () => removeTagOne(item, t)}}, icon("x"))))) : null,
        tagInput),
      h("section", {class: "gal-sec"}, h("h3", {text: "Collections"}),
        mine.length ? h("div", {class: "gal-tags"}, mine.map(c => h("span", {class: "gal-chip gal-chip-x"}, c.name, h("button", {type: "button", "aria-label": `Remove from ${c.name}`, key: `colx:${c.id}`, on: {click: () => collectOne(item, c.id, true)}}, icon("x"))))) : null,
        addable.length ? colSelect : (mine.length ? null : h("p", {class: "gal-small", text: "No collections yet. Make one in the filter list."}))),
    ].filter(Boolean);
    place(lb.panel, nodes);
  }

  // Per-file actions in the lightbox use the same endpoints with one id.
  async function likeOne(item) {
    if (G.busy) return;
    const liked = !item.liked;
    await guarded("like", async () => {
      await post("/api/gallery/like", {ids: [item.id], liked});
      applyLocal([item.id], {liked});
      refreshAfterChange();
    });
  }
  async function addTagOne(item, name) {
    await guarded("tags", async () => {
      await post("/api/gallery/tags", {ids: [item.id], add: [name], remove: []});
      item.tags = [...new Set([...(item.tags || []), name])].sort();
      const d = G.lb?.detail.get(item.id); if (d && d.tags) d.tags = item.tags;
      const input = findKey(G.lb?.panel || R.page, "tag-input"); if (input) input.value = "";
      syncAll(); if (G.lb) renderPanel();
      refreshAfterChange();
    });
  }
  async function removeTagOne(item, name) {
    await guarded("tags", async () => {
      await post("/api/gallery/tags", {ids: [item.id], add: [], remove: [name]});
      item.tags = (item.tags || []).filter(t => t !== name);
      const d = G.lb?.detail.get(item.id); if (d && d.tags) d.tags = item.tags;
      if (G.lb) renderPanel();
      refreshAfterChange();
    });
  }
  async function collectOne(item, id, remove) {
    await guarded("collect", async () => {
      await post(`/api/gallery/collections/${id}/files`, {ids: [item.id], remove});
      const set = new Set(item.collections || []);
      remove ? set.delete(id) : set.add(id);
      item.collections = [...set];
      const d = G.lb?.detail.get(item.id); if (d && d.collections) d.collections = item.collections;
      if (G.lb) renderPanel();
      await refreshAfterChange();
      if (G.lb) renderPanel();
    });
  }
  async function copyPrompt(text) {
    const ok = await copyText(text);
    if (!core.G?.lb) return ok;
    if (ok) {
      G.lb.copied = true; renderPanel();
      G.screen.timeout(() => { if (core.G?.lb) { G.lb.copied = false; renderPanel(); } }, 1600);
    } else say("The browser blocked copying. Select the prompt text and copy it by hand.", "err");
    return ok;
  }

  /* ---------- Hand-offs: Open in ComfyUI and Generate again ---------- */
  async function openInComfy(item) {
    const lb = G.lb, screen = G.screen;
    const store = lb ? lb.wf : new Map();
    store.set(item.id, {state: "checking"}); if (lb) renderPanel();
    try {
      const result = await screen.json(`/api/gallery/files/${item.id}/workflow`);
      if (!alive(screen)) return "gone";
      if (result?.allowed && result.workflow) {
        if (G.lb !== lb || lb?.id !== item.id) { store.delete(item.id); return "gone"; }  // The user moved on: don't leave the Gallery.
        window.pendingComfyWorkflow = {workflow: result.workflow, kind: "gallery", token: window.randomHexId(), download: `/api/gallery/files/${item.id}/workflow?download=1`};
        store.delete(item.id);
        window.loadSection("comfyui");
        return "opened";
      }
      store.set(item.id, {state: "download", reason: result?.reason || ""});
      if (core.G?.lb) renderPanel();
      return "download";
    } catch (error) {
      if (!alive(screen)) return "gone";
      const text = errorText(error);
      const d = lb?.detail.get(item.id);
      if (d && !d.loading && !d.failed) d.has_graph = false;
      store.set(item.id, d?.has_graph === false ? {state: "none"} : {state: "error", text: text.text});
      if (core.G?.lb) renderPanel();
      return "error";
    }
  }
  async function generateAgain(item) {
    const lb = G.lb, screen = G.screen;
    lb.busy = item.id; renderPanel();
    try {
      const result = await screen.json(`/api/gallery/files/${item.id}/request`);
      if (!alive(screen)) return "gone";
      if (lb.busy === item.id) lb.busy = false;  // A late answer for A leaves B's request busy.
      if (G.lb !== lb || lb.id !== item.id) { if (G.lb === lb) renderPanel(); return "gone"; }  // The user moved on: don't leave the Gallery.
      if (!result?.request) {
        lb.req.set(item.id, {state: "none", text: `Generate again is not possible. ${(result?.missing || []).join(" ") || "The file has no saved settings."}`});
        renderPanel();
        return "none";
      }
      window.pendingGenerateRequest = {request: result.request, missing: result.missing || []};
      window.loadSection("generate");
      return "opened";
    } catch (error) {
      if (!alive(screen)) return "gone";
      if (lb.busy === item.id) lb.busy = false;
      lb.req.set(item.id, {state: "none", text: errorText(error).text});
      renderPanel();
      return "error";
    }
  }

  return {currentItem, columns, openLightbox, closeLightbox, openViewer, step, loadDetail, renderLightbox, stopLightboxMedia, toggleZoom, likeOne, openInComfy, generateAgain};
};
