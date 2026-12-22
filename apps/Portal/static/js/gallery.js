/* Gallery page (v6): one index of every image and video, on the Gallery API.
   - Filters, search and sort live in the hash (#gallery?q=fox&source=favourites) and in memory, so leaving and coming back keeps them.
   - The grid is patched, not rebuilt: a card is made once and keeps its element while it stays in the list.
   - A failed read never clears the grid. It marks the grid stale and says so.
   - Keys: place() style focus follows data-key, as on the Generate page. */
(() => {
  const LIBRARY = [
    {id: "all", label: "All", count: c => c.total},
    {id: "favourites", label: "Liked", count: c => c.favourites, always: true},
    {id: "not_liked", label: "Not liked", count: c => c.not_liked, always: true},
    {id: "generate", label: "Generated", count: c => c.sources?.generate},
    {id: "lora_test", label: "LoRA tests", count: c => c.sources?.lora_test},
    {id: "upscaled", label: "Upscaled", count: c => c.sources?.upscaled},
    {id: "comfy", label: "ComfyUI", count: c => c.sources?.comfy},
    {id: "invoke", label: "InvokeAI", count: c => c.sources?.invoke},
    {id: "video", label: "Videos", count: c => c.videos},
  ];
  const SOURCE_LABELS = {generate: "Generated", lora_test: "LoRA test", upscaled: "Upscaled", comfy: "ComfyUI", invoke: "InvokeAI"};
  const SORTS = ["newest", "oldest", "name"];
  const PAGE = 60, MAX_ZIP = 500, MAX_UPSCALE = 50, TAGS_SHOWN = 30;
  const JSON_HEADERS = {"Content-Type": "application/json"};
  const IMPORT_KEY = "gallery-import-note-dismissed";
  const DEFAULTS = {q: "", library: "all", lora: "", collection: "", tag: "", sort: "newest"};
  const SKELETONS = 18;
  let G = null, R = null;

  /* ---------- Pure helpers ---------- */
  const num = value => Number(value || 0).toLocaleString("en-US");
  const plural = (count, one, many) => `${num(count)} ${count === 1 ? one : many}`;
  const baseName = name => String(name || "").split("/").pop().replace(/\.safetensors$/, "");

  // "#gallery?q=fox&source=favourites&lora=x&collection=3&tag=y&sort=name" to a filter object. Unknown values fall back.
  function parseHash(hash) {
    const at = String(hash || "").indexOf("?");
    const p = new URLSearchParams(at < 0 ? "" : hash.slice(at + 1));
    const library = p.get("source");
    const sort = p.get("sort");
    const collection = p.get("collection") || "";
    return {q: p.get("q") || "", library: LIBRARY.some(l => l.id === library) ? library : "all", lora: p.get("lora") || "",
      collection: /^\d+$/.test(collection) ? collection : "", tag: p.get("tag") || "", sort: SORTS.includes(sort) ? sort : "newest"};
  }
  function buildHash(f) {
    const p = new URLSearchParams();
    if (f.q) p.set("q", f.q);
    if (f.library !== "all") p.set("source", f.library);
    if (f.lora) p.set("lora", f.lora);
    if (f.collection) p.set("collection", f.collection);
    if (f.tag) p.set("tag", f.tag);
    if (f.sort !== "newest") p.set("sort", f.sort);
    const text = String(p);
    return text ? `#gallery?${text}` : "#gallery";
  }
  // The query string of GET /api/gallery.
  function apiQuery(f, cursor, limit = PAGE) {
    const p = new URLSearchParams();
    if (f.q) p.set("q", f.q);
    if (f.library === "favourites") p.set("favourites", "true");
    else if (f.library === "not_liked") p.set("not_liked", "true");
    else if (f.library === "video") p.set("kind", "video");
    else if (f.library !== "all") p.set("source", f.library);
    if (f.lora) p.set("lora", f.lora);
    if (f.collection) p.set("collection", f.collection);
    if (f.tag) p.set("tag", f.tag);
    p.set("sort", f.sort);
    if (cursor) p.set("cursor", cursor);
    p.set("limit", String(limit));
    return String(p);
  }
  const isFiltered = f => !!(f.q || f.library !== "all" || f.lora || f.collection || f.tag);
  const filterCount = f => [f.library !== "all", f.lora, f.collection, f.tag].filter(Boolean).length;

  function errorText(error) {
    const raw = String(error?.message || error);
    try {
      const detail = JSON.parse(raw).detail;
      if (typeof detail === "string") return {text: detail, definite: true};
      if (Array.isArray(detail)) return {text: detail.map(item => item.msg).join(" "), definite: true};
    } catch { /* not an API answer */ }
    return {text: "ControlPilot did not answer. Check the connection and try again.", definite: false};
  }
  const isBuilding = error => /Gallery index/i.test(errorText(error).text);
  // A MediaPilot password from before the upgrade still guards the Gallery (403 with gallery_locked).
  const isLocked = error => { try { return JSON.parse(String(error?.message || error)).gallery_locked === true; } catch { return false; } };

  // Why Upscale is off for these files, or "".
  function upscaleBlock(files) {
    if (!files.length) return "";
    if (files.some(f => f.kind === "video")) return "Upscale works on images only. Remove the videos from the selection.";
    if (files.length > MAX_UPSCALE) return `Upscale takes at most ${MAX_UPSCALE} images at a time.`;
    return "";
  }
  const dateText = ns => { const d = new Date(Number(ns) / 1e6); return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-US", {dateStyle: "medium", timeStyle: "short"}); };

  /* ---------- DOM helpers (textContent only: file text never becomes HTML) ---------- */
  const PROPS = new Set(["id", "type", "href", "src", "alt", "value", "disabled", "hidden", "placeholder", "loading", "title", "checked", "autocomplete", "download", "muted", "loop", "controls", "autoplay", "playsInline", "rows", "draggable"]);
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
  const ICONS = {
    heart: '<path d="M12 20.5s-7.5-4.6-9.3-9.1C1.5 8.2 3.4 5 6.6 5c2 0 3.5 1.2 4.4 2.6h2C13.9 6.2 15.4 5 17.4 5c3.2 0 5.1 3.2 3.9 6.4-1.8 4.5-9.3 9.1-9.3 9.1z"/>',
    play: '<path d="M8 5.5v13l11-6.5z"/>',
    flask: '<path d="M9 3h6M10 3v6l-5.5 9.5A1.5 1.5 0 0 0 5.8 21h12.4a1.5 1.5 0 0 0 1.3-2.5L14 9V3"/>',
    up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    prev: '<path d="M15 5l-7 7 7 7"/>',
    next: '<path d="M9 5l7 7-7 7"/>',
    zoom: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5M11 8v6M8 11h6"/>',
    pencil: '<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/>',
    download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-9 9"/>',
  };
  function icon(name, filled) {
    const el = document.createElement("span");
    el.className = "gal-ico";
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = `<svg viewBox="0 0 24 24" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
    return el;
  }
  const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
  const toggle = (el, name, on) => el.classList.toggle(name, !!on);
  const childList = node => Array.from(node.children || []);
  function findKey(node, key) {
    if (node.dataset?.key === key) return node;
    for (const child of childList(node)) { const found = findKey(child, key); if (found) return found; }
    return null;
  }
  // Replace the children of a container and give focus back to the element with the same key.
  function place(container, nodes) {
    nodes = nodes.filter(Boolean);
    const active = document.activeElement, key = active?.dataset?.key;
    const inside = !!key && findKey(container, key) === active;
    container.replaceChildren(...nodes);
    if (!inside || document.activeElement === active) return;
    nodes.map(node => findKey(node, key)).find(Boolean)?.focus({preventScroll: true});
  }

  // navigator.clipboard is missing on plain HTTP (a LAN address): fall back to a hidden textarea.
  async function copyText(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(text); return true; } catch { /* use the fallback */ }
    }
    const before = document.activeElement;
    const area = h("textarea", {value: text, "aria-hidden": "true", class: "gal-copy-area"});
    document.body.append(area);
    area.focus?.();
    area.select?.();
    let ok = false;
    try { ok = !!document.execCommand?.("copy"); } catch { ok = false; }
    area.remove?.();
    before?.focus?.({preventScroll: true});
    return ok;
  }

  /* ---------- Requests ---------- */
  const alive = screen => G?.screen === screen && screen.active;
  const post = (url, body, method = "POST") => G.screen.json(url, {method, headers: JSON_HEADERS, body: JSON.stringify(body)});

  function say(text, kind = "info") {
    G.msg = text ? {text, kind} : null;
    renderNotices();
    if (G.lb) setText(G.lb.msgEl, text || "");
  }

  /* ---------- Loading ---------- */
  async function load(keep = false) {
    const screen = G.screen, token = ++G.token;
    if (!keep) { G.items = []; G.next = null; G.total = 0; G.phase = "loading"; G.stale = false; G.loadingMore = false; syncAll(); }
    clearTimeout(G.retryTimer);
    try {
      const data = await screen.json(`/api/gallery?${apiQuery(G.f)}`);
      if (!alive(screen) || token !== G.token) return;
      Object.assign(G, {items: data.items || [], next: data.next_cursor || null, total: data.total || 0, phase: "ready", stale: false, loadingMore: false});
      pruneSelection();
    } catch (error) {
      if (!alive(screen) || token !== G.token) return;
      G.loadingMore = false;
      if (isLocked(error)) { G.items = []; G.next = null; G.total = 0; G.sel.clear(); G.phase = "locked"; G.errorMsg = ""; }
      else if (G.items.length) { G.stale = true; }
      else {
        G.phase = isBuilding(error) ? "building" : "error";
        G.errorMsg = errorText(error).text;
        if (G.phase === "building") G.retryTimer = screen.timeout(() => { if (alive(screen)) load(false); }, 4000);
      }
    }
    syncAll();
    if (G.lb) renderLightbox();
  }
  async function loadMore() {
    if (!G.next || G.loadingMore || G.phase !== "ready") return false;
    const screen = G.screen, token = G.token, deletes = G.gone.size;
    G.loadingMore = true; syncMore();
    try {
      const data = await screen.json(`/api/gallery?${apiQuery(G.f, G.next)}`);
      if (!alive(screen) || token !== G.token) return false;
      const known = new Set(G.items.map(i => i.id));
      // A delete made while this page was on its way wins: its files stay gone, and the local total stays.
      G.items = G.items.concat((data.items || []).filter(i => !known.has(i.id) && !G.gone.has(i.id)));
      G.next = data.next_cursor || null; if (deletes === G.gone.size) G.total = data.total ?? G.total; G.stale = false;
    } catch (error) {
      if (!alive(screen) || token !== G.token) return false;
      G.stale = true;
    }
    G.loadingMore = false;
    syncAll();
    return true;
  }
  async function refreshCounts(quiet = true) {
    const screen = G.screen;
    try {
      const counts = await screen.json("/api/gallery/counts");
      if (!alive(screen)) return;
      const before = G.counts;
      G.counts = counts;
      if (!quiet && before && before.total !== counts.total) G.newFiles = true;
      if (quiet) G.newFiles = false;
      renderHead(); renderRail(); renderNotices(); syncMeta(); renderState();
    } catch (error) { /* The grid keeps its own stale state. */ }
  }
  const refreshAfterChange = () => refreshCounts(true);

  /* ---------- Filters ---------- */
  function setFilters(patch, reload = true) {
    G.f = {...G.f, ...patch};
    window.galleryFilters = {...G.f};
    window.history?.replaceState(null, "", buildHash(G.f));
    G.sel.clear(); G.anchor = null;
    if (R.search && R.search.value !== G.f.q) R.search.value = G.f.q;
    if (R.sort && R.sort.value !== G.f.sort) R.sort.value = G.f.sort;
    renderRail(); syncBar(); syncMeta();
    if (reload) return load(false);
  }
  const clearFilters = () => setFilters({q: "", library: "all", lora: "", collection: "", tag: ""});

  /* ---------- Selection ---------- */
  const indexOfId = id => G.items.findIndex(i => i.id === id);
  const selectedFiles = () => G.items.filter(i => G.sel.has(i.id));
  const allLiked = files => files.length > 0 && files.every(f => f.liked);
  function pruneSelection() {
    const present = new Set(G.items.map(i => i.id));
    for (const id of [...G.sel]) if (!present.has(id)) G.sel.delete(id);
    if (G.anchor != null && !present.has(G.anchor)) G.anchor = null;
  }
  function select(id, how) {
    if (how === "range" && G.anchor != null && indexOfId(G.anchor) >= 0) {
      const a = indexOfId(G.anchor), b = indexOfId(id);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) G.sel.add(G.items[i].id);
    } else {
      if (G.sel.has(id)) G.sel.delete(id); else G.sel.add(id);
      G.anchor = id;
    }
    syncSelection();
  }
  function selectAllShown() {
    const all = G.items.length > 0 && G.items.every(i => G.sel.has(i.id));
    if (all) G.sel.clear(); else G.items.forEach(i => G.sel.add(i.id));
    G.anchor = null;
    syncSelection();
  }
  const clearSelection = () => { G.sel.clear(); G.anchor = null; syncSelection(); };
  function syncSelection() {
    for (const [id, card] of G.cards) {
      const on = G.sel.has(id);
      toggle(card.el, "sel", on);
      card.pick.setAttribute("aria-pressed", String(on));
    }
    toggle(R.page, "has-sel", G.sel.size > 0);
    syncBar(); syncMeta();
  }

  /* ---------- Bulk actions ---------- */
  async function guarded(name, work) {
    if (G.busy) return;
    const screen = G.screen;
    G.busy = name; syncBar();
    try { await work(); }
    catch (error) { if (alive(screen)) say(errorText(error).text, "err"); }
    if (!alive(screen)) return;
    G.busy = ""; syncBar();
  }
  // After an action the list keeps its cards, the focus and the selection of files that still exist.
  function applyLocal(ids, patch) {
    const set = new Set(ids);
    for (const item of G.items) if (set.has(item.id)) Object.assign(item, patch);
    // A filter that no longer matches drops the file from the view.
    if ("liked" in patch && (G.f.library === "favourites" || G.f.library === "not_liked")) {
      const keep = G.f.library === "favourites" ? true : false;
      const before = G.items.length;
      G.items = G.items.filter(i => !set.has(i.id) || i.liked === keep);
      G.total = Math.max(0, G.total - (before - G.items.length));
    }
    pruneSelection();
    syncAll();
    if (G.lb) renderLightbox();
  }
  function bulkLike(liked) {
    const ids = [...G.sel];
    return guarded("like", async () => {
      await post("/api/gallery/like", {ids, liked});
      applyLocal(ids, {liked});
      say(`${plural(ids.length, "file", "files")} ${liked ? "liked" : "unliked"}.`);
      refreshAfterChange();
    });
  }
  function removeDeleted(done) {
    const gone = new Set(done);
    const lb = G.lb, wasAt = lb ? indexOfId(lb.id) : -1;
    G.items = G.items.filter(i => !gone.has(i.id));
    for (const id of gone) G.gone.add(id);
    G.total = Math.max(0, G.total - gone.size);
    for (const id of gone) G.sel.delete(id);
    pruneSelection();
    if (lb && gone.has(lb.id)) {
      const next = G.items[Math.min(wasAt, G.items.length - 1)];
      if (next) lb.id = next.id; else closeLightbox();
    }
    syncAll();
    if (G.lb) renderLightbox();
  }
  async function deleteFiles(ids) {
    if (!ids.length) return;
    if (!window.confirm?.(`Delete ${plural(ids.length, "file", "files")} from disk? This cannot be undone.`)) return;
    return guarded("delete", async () => {
      const result = await post("/api/gallery/delete", {ids});
      removeDeleted(result.deleted || []);
      const failed = result.failed || [];
      say(failed.length ? `${plural((result.deleted || []).length, "file", "files")} deleted. ${plural(failed.length, "file", "files")} could not be deleted: ${failed[0].error}` : `${plural((result.deleted || []).length, "file", "files")} deleted.`, failed.length ? "err" : "info");
      refreshAfterChange();
    });
  }
  // A bulk answer belongs to the ids that were sent. The selection can change while the request runs.
  function patchSent(ids, field, change) {
    const sent = new Set(ids);
    for (const item of G.items) if (sent.has(item.id)) item[field] = change(item[field]);
    for (const [id, d] of G.lb?.detail || []) if (sent.has(id) && d && Array.isArray(d[field])) d[field] = change(d[field]);
  }
  function bulkTags(add, remove) {
    const ids = [...G.sel];
    return guarded("tags", async () => {
      await post("/api/gallery/tags", {ids, add, remove});
      patchSent(ids, "tags", tags => [...new Set([...(tags || []).filter(t => !remove.includes(t)), ...add])].sort());
      say(add.length ? `Tag "${add[0]}" added to ${plural(ids.length, "file", "files")}.` : `Tag "${remove[0]}" removed from ${plural(ids.length, "file", "files")}.`);
      refreshAfterChange();
      if (G.lb) renderLightbox();
    });
  }
  function bulkCollect(collectionId, name, remove) {
    const ids = [...G.sel];
    return guarded("collect", async () => {
      let id = collectionId;
      if (!id) id = (await post("/api/gallery/collections", {name})).id;
      await post(`/api/gallery/collections/${id}/files`, {ids, remove});
      const label = name || G.counts?.collections?.find(c => String(c.id) === String(id))?.name || "the collection";
      say(`${plural(ids.length, "file", "files")} ${remove ? "removed from" : "added to"} ${label}.`);
      patchSent(ids, "collections", list => {
        const set = new Set(list || []);
        remove ? set.delete(Number(id)) : set.add(Number(id));
        return [...set];
      });
      await refreshAfterChange();
      if (G.lb) renderLightbox();
    });
  }
  function bulkDownload() {
    const ids = [...G.sel];
    if (ids.length > MAX_ZIP) { say(`A ZIP takes at most ${MAX_ZIP} files. Select fewer files.`, "err"); return; }
    return guarded("zip", async () => {
      say("Preparing the ZIP…");
      const response = await fetch("/api/gallery/download", {method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ids}), signal: G.screen.signal});
      if (!response.ok) {
        if (response.status === 401) window.showControlPilotLogin?.("ControlPilot password required");
        throw new Error(await response.text());
      }
      const url = URL.createObjectURL(await response.blob());
      const link = h("a", {href: url, download: "lora-pilot-gallery.zip"});
      document.body.append(link); link.click(); link.remove?.();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      say(`ZIP with ${plural(ids.length, "file", "files")} downloaded.`);
    });
  }
  function upscaleFiles(files) {
    const block = upscaleBlock(files);
    if (block) { say(block, "err"); return; }
    return guarded("upscale", async () => {
      const result = await post("/api/gallery/upscale", {ids: files.map(f => f.id)});
      say(`Upscale started for ${plural((result.jobs || []).length, "image", "images")}. Follow it in the jobs tray. The results show here when they are done.`);
    });
  }

  /* ---------- Grid ---------- */
  function makeCard(item) {
    const label = item.name || "file";
    const open = h("button", {type: "button", class: "gal-open", key: `open:${item.id}`, "aria-label": `Open ${label}`, on: {
      click: event => {
        if (event.shiftKey) { event.preventDefault?.(); select(item.id, "range"); }
        else if (event.ctrlKey || event.metaKey) { event.preventDefault?.(); select(item.id, "toggle"); }
        else openLightbox(item.id);
      },
      mouseenter: () => hoverPlay(card, item, true), mouseleave: () => hoverPlay(card, item, false), focus: () => {},
    }});
    const pick = h("button", {type: "button", class: "gal-pick", key: `pick:${item.id}`, role: "checkbox", "aria-label": `Select ${label}`, "aria-pressed": "false", on: {
      click: event => { event.stopPropagation?.(); select(item.id, event.shiftKey ? "range" : "toggle"); },
    }}, icon("check"));
    const heart = h("span", {class: "gal-badge gal-heart", title: "Liked"}, icon("heart", true));
    const el = h("div", {class: "gal-card", role: "listitem", "data-id": String(item.id)}, open, pick, heart);
    const card = {el, open, pick, heart, id: item.id, video: null};
    buildMedia(card, item);
    return card;
  }
  function placeholder(text) {
    return h("span", {class: "gal-ph"}, icon("image"), h("span", {text}));
  }
  function buildMedia(card, item) {
    const kids = [];
    if (item.readable === false) kids.push(placeholder("This file cannot be read"));
    else if (!item.thumb_url) kids.push(placeholder(item.kind === "video" ? "Video" : "No preview"));
    else {
      const img = h("img", {src: item.thumb_url, alt: "", loading: "lazy", draggable: false});
      img.addEventListener("error", () => card.open.replaceChildren(placeholder("No preview"), ...badges(item)));
      kids.push(img);
    }
    card.open.replaceChildren(...kids, ...badges(item));
  }
  function badges(item) {
    const out = [];
    if (item.kind === "video") out.push(h("span", {class: "gal-badge gal-b-video"}, icon("play", true), "Video"));
    if (item.source === "lora_test") out.push(h("span", {class: "gal-badge gal-b-test"}, icon("flask"), "Test"));
    if (item.source === "upscaled") out.push(h("span", {class: "gal-badge gal-b-up"}, icon("up"), "Upscaled"));
    return out;
  }
  // Videos preview muted on hover, on devices that hover.
  function hoverPlay(card, item, on) {
    if (item.kind !== "video" || item.readable === false || !window.matchMedia?.("(hover: hover)").matches) return;
    if (!on) { card.video?.remove?.(); card.video = null; return; }
    if (card.video) return;
    card.video = h("video", {src: item.file_url, muted: true, loop: true, autoplay: true, playsInline: true, class: "gal-hover-video", "aria-hidden": "true"});
    card.video.muted = true;
    card.open.prepend?.(card.video);
    card.video.play?.().catch?.(() => {});
  }
  function patchCard(card, item) {
    toggle(card.el, "liked", item.liked);
  }
  function renderGrid() {
    const grid = R.grid;
    if (G.phase === "loading" && !G.items.length) {
      G.cards.clear();
      grid.replaceChildren(...Array.from({length: SKELETONS}, () => h("div", {class: "gal-card gal-skel", "aria-hidden": "true"})));
      toggle(R.gridwrap, "is-loading", true);
      R.gridwrap.hidden = false;
      return;
    }
    toggle(R.gridwrap, "is-loading", false);
    R.gridwrap.hidden = !G.items.length;
    toggle(R.gridwrap, "is-stale", G.stale);
    const present = new Set(G.items.map(i => i.id));
    for (const id of [...G.cards.keys()]) if (!present.has(id)) G.cards.delete(id);
    const oldKids = childList(grid), oldIds = oldKids.map(k => Number(k.dataset?.id));
    const cards = G.items.map(item => {
      let card = G.cards.get(item.id);
      if (!card) { card = makeCard(item); G.cards.set(item.id, card); }
      patchCard(card, item);
      const on = G.sel.has(item.id);
      toggle(card.el, "sel", on);
      card.pick.setAttribute("aria-pressed", String(on));
      return card.el;
    });
    const prefix = oldKids.length > 0 && oldKids.length <= cards.length && oldIds.every((id, i) => id === G.items[i].id);
    if (prefix) { grid.append(...cards.slice(oldKids.length)); return; }
    const active = document.activeElement, key = active?.dataset?.key;
    const inside = !!key && oldKids.some(k => findKey(k, key) === active);
    const at = Math.max(0, oldIds.indexOf(Number(key?.split(":")[1])));
    grid.replaceChildren(...cards);
    if (!inside || document.activeElement === active) return;
    const same = key && cards.map(c => findKey(c, key)).find(Boolean);
    (same || (cards.length && findKey(cards[Math.min(at, cards.length - 1)], `open:${G.items[Math.min(at, cards.length - 1)].id}`)))?.focus({preventScroll: true});
  }
  function syncMore() {
    R.more.hidden = !(G.next && G.phase === "ready" && G.items.length);  // An empty page has its own Load more.
    R.loadMore.disabled = G.loadingMore;
    setText(R.loadMore, G.loadingMore ? "Loading…" : "Load more");
  }

  /* ---------- Page chrome: head, meta, notices, state ---------- */
  function renderHead() {
    const c = G.counts;
    setText(R.total, G.phase === "locked" ? "Locked" : !c ? "Loading…" : `${num(c.total)} ${c.total === 1 ? "file" : (c.videos ? "files" : "images")}${c.status?.scanning ? " · checking for new files…" : ""}`);
  }
  function syncMeta() {
    const shown = G.items.length;
    const all = G.items.length > 0 && G.items.every(i => G.sel.has(i.id));
    const text = G.phase === "ready" && G.total ? (G.total > shown ? `Showing ${num(shown)} of ${num(G.total)}` : `${plural(G.total, "file", "files")}`) + (isFiltered(G.f) ? " match" : "") : "";
    const kids = [h("span", {class: "gal-small", text})];
    if (G.newFiles) kids.push(btn("New files arrived. Refresh", () => { G.newFiles = false; refreshCounts(true); load(true); }, {class: "btn gal-quiet", key: "refresh"}));
    if (shown) kids.push(btn(all ? "Clear selection" : "Select all shown", selectAllShown, {class: "btn gal-quiet", key: "selall"}));
    place(R.meta, kids);
    const n = filterCount(G.f);
    setText(R.filtersBtn, n ? `Filters · ${n}` : "Filters");
  }
  function renderNotices() {
    const out = [];
    if (G.stale) out.push(h("div", {class: "gal-note warn", role: "status"}, h("span", {text: "The Gallery did not answer. The files below may be out of date."}), btn("Try again", () => load(true), {key: "retry"})));
    if (G.msg) out.push(h("div", {class: `gal-note${G.msg.kind === "err" ? " warn" : ""}`, role: "status"}, h("span", {text: G.msg.text}), btn("Dismiss", () => say(""), {class: "btn gal-quiet", key: "msg-x"})));
    const imported = G.counts?.status?.mediapilot_import;
    if (imported?.collections > 0 && !G.importDismissed) {
      out.push(h("div", {class: "gal-note", role: "status"}, h("span", {text: "Your MediaPilot folders are now collections. Files did not move."}),
        btn("Dismiss", () => { G.importDismissed = true; try { localStorage.setItem(IMPORT_KEY, "1"); } catch { /* private mode */ } renderNotices(); }, {class: "btn gal-quiet", key: "import-x"})));
    }
    place(R.notices, out);
  }
  function renderState() {
    const kids = [];
    const filtered = isFiltered(G.f);
    if (G.phase === "building") kids.push(stateCard("The Gallery is building its index…", "This takes a short while the first time. ControlPilot tries again by itself.", btn("Try again", () => load(false), {key: "retry"})));
    else if (G.phase === "locked") kids.push(G.lockCard ||= lockedCard()); // One card: a re-render keeps the typed password.
    else if (G.phase === "error") kids.push(stateCard("The Gallery could not load", G.errorMsg, btn("Try again", () => load(false), {key: "retry"})));
    // Empty only with no next page and no count above 0: after deleting every loaded file, more can still exist, also with a filter.
    else if (G.phase === "ready" && !G.items.length && G.next) kids.push(stateCard(filtered ? "More matches are on the next page" : "More files are on the next page", "", btn("Load more", () => loadMore(), {key: "more", class: "btn primary"})));
    else if (G.phase === "ready" && !G.items.length && G.total > 0) kids.push(stateCard("No files on this page", "Reload to see the rest.", btn("Reload", () => load(false), {key: "retry", class: "btn primary"})));
    else if (G.phase === "ready" && !G.items.length && !filtered) {
      kids.push(stateCard("No images yet", "Images and videos you make in Generate show up here. Files that ComfyUI saves show up too.", h("a", {class: "btn primary", href: "#generate", "data-open-section": "generate", text: "Go to Generate"})));
    } else if (G.phase === "ready" && !G.items.length) kids.push(stateCard("Nothing matches", "No file fits these filters.", btn("Clear filters", clearFilters, {key: "clear", class: "btn primary"})));
    if (G.phase !== "locked") G.lockCard = null;
    place(R.state, kids);
    R.state.hidden = !kids.length;
  }
  function lockedCard() {
    const input = h("input", {class: "input", type: "password", key: "unlock-input", "aria-label": "Gallery password", placeholder: "Gallery password", autocomplete: "current-password"});
    const note = h("p", {class: "gal-small", role: "alert"});
    let sending = false;
    const unlock = async () => {
      if (sending) return; // Enter twice sends one login.
      const screen = G.screen;
      sending = true;
      try { await post("/api/gallery/auth/login", {password: input.value}); }
      catch (error) {
        sending = false;
        if (!alive(screen)) return;
        setText(note, errorText(error).definite ? "That password is not right. Try again." : errorText(error).text);
        input.focus?.(); input.select?.();
        return;
      }
      if (!alive(screen)) return;
      await refreshCounts(true); load(false);
    };
    // A form: Enter in the field submits once, and password managers recognise it.
    return h("form", {class: "gal-card-state", key: "unlock-form", on: {submit: event => { event.preventDefault?.(); unlock(); }}},
      h("h2", {text: "The Gallery has a password"}),
      h("p", {text: "This workspace kept its MediaPilot password. Enter it to open the Gallery."}),
      h("div", {class: "gal-tags"}, input, h("button", {type: "submit", class: "btn primary", key: "unlock", text: "Open Gallery"})),
      note);
  }
  const stateCard = (title, text, action) => h("div", {class: "gal-card-state"}, h("h2", {text: title}), h("p", {text}), action);

  function syncAll() {
    renderGrid(); renderState(); renderNotices(); renderHead(); syncMeta(); syncMore(); syncBar();
    toggle(R.page, "has-sel", G.sel.size > 0);
  }

  /* ---------- Rail ---------- */
  function renderRail() {
    const c = G.counts, f = G.f;
    if (R.rail.contains?.(document.activeElement) && document.activeElement?.tag === "input") { G.railDirty = true; return; }
    G.railDirty = false;
    const rows = [];
    for (const row of LIBRARY) {
      const count = c ? row.count(c) : null;
      if (c && !row.always && row.id !== "all" && !count && f.library !== row.id) continue;
      rows.push(h("button", {type: "button", class: `gal-row${f.library === row.id ? " on" : ""}`, key: `lib:${row.id}`, "aria-pressed": String(f.library === row.id), on: {click: () => setFilters({library: row.id})}},
        h("span", {class: "gal-row-label", text: row.label}), h("span", {class: "gal-count", text: count == null ? "" : num(count)})));
    }
    const nodes = [h("h2", {class: "gal-rail-h", text: "Library"}), h("div", {class: "gal-rows"}, rows)];
    const loras = c?.loras || [];
    if (loras.length || f.lora) {
      const select = h("select", {class: "select", id: "gal-lora", key: "lora", "aria-label": "LoRA", on: {change: () => setFilters({lora: select.value})}},
        h("option", {value: "", text: "Any LoRA"}),
        (loras.some(l => l.name === f.lora) || !f.lora ? loras : [{name: f.lora, count: 0}, ...loras]).map(l => h("option", {value: l.name, text: `${baseName(l.name)} (${num(l.count)})`})));
      select.value = f.lora;
      nodes.push(h("h2", {class: "gal-rail-h", text: "LoRA"}), select);
    }
    nodes.push(h("h2", {class: "gal-rail-h", text: "Collections"}), collectionsBlock(c));
    const tags = [...(c?.tags || [])].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (tags.length || f.tag) {
      const shown = G.allTags ? tags : tags.slice(0, TAGS_SHOWN);
      const list = f.tag && !shown.some(t => t.name === f.tag) ? [{name: f.tag, count: 0}, ...shown] : shown;
      nodes.push(h("h2", {class: "gal-rail-h", text: "Tags"}),
        h("div", {class: "gal-tags"}, list.map(t => h("button", {type: "button", class: `gal-chip${f.tag === t.name ? " on" : ""}`, key: `tag:${t.name}`, "aria-pressed": String(f.tag === t.name),
          on: {click: () => setFilters({tag: f.tag === t.name ? "" : t.name})}}, t.name, h("span", {class: "gal-count", text: num(t.count)})))),
        tags.length > TAGS_SHOWN ? btn(G.allTags ? "Show fewer tags" : `Show all ${num(tags.length)} tags`, () => { G.allTags = !G.allTags; renderRail(); }, {class: "btn gal-quiet", key: "tags-more"}) : null);
    }
    nodes.unshift(h("div", {class: "gal-rail-top"}, h("strong", {text: "Filters"}), btn("Done", () => setRail(false), {class: "btn gal-rail-close", key: "rail-close"})));
    place(R.rail, nodes);
  }
  function collectionsBlock(c) {
    const list = c?.collections || [];
    const rows = list.map(col => {
      if (G.renaming === col.id) {
        const input = h("input", {class: "input", value: col.name, key: `ren:${col.id}`, "aria-label": `New name for ${col.name}`, on: {keydown: event => {
          if (event.key === "Enter") { event.preventDefault?.(); renameCollection(col, input.value); }
          if (event.key === "Escape") { event.stopPropagation?.(); G.renaming = null; renderRail(); }
        }}});
        queueMicrotask(() => input.focus?.());
        return h("div", {class: "gal-colrow"}, input, btn("Save", () => renameCollection(col, input.value), {class: "btn gal-quiet", key: `ren-ok:${col.id}`}));
      }
      const on = String(G.f.collection) === String(col.id);
      return h("div", {class: `gal-colrow${on ? " on" : ""}`},
        h("button", {type: "button", class: `gal-row${on ? " on" : ""}`, key: `col:${col.id}`, "aria-pressed": String(on), on: {click: () => setFilters({collection: on ? "" : String(col.id)})}},
          h("span", {class: "gal-row-label", text: col.name}), h("span", {class: "gal-count", text: num(col.count)})),
        h("button", {type: "button", class: "gal-iconbtn", key: `col-ren:${col.id}`, "aria-label": `Rename ${col.name}`, title: "Rename", on: {click: () => { G.renaming = col.id; renderRail(); }}}, icon("pencil")),
        h("button", {type: "button", class: "gal-iconbtn", key: `col-del:${col.id}`, "aria-label": `Delete ${col.name}`, title: "Delete collection", on: {click: () => deleteCollection(col)}}, icon("trash")));
    });
    const input = h("input", {class: "input", placeholder: "New collection", "aria-label": "New collection name", key: "newcol", maxlength: "100", value: G.newName || "",
      on: {input: () => { G.newName = input.value; }, keydown: event => { if (event.key === "Enter") { event.preventDefault?.(); createCollection(input.value); } }}});
    return h("div", {class: "gal-cols"}, rows.length ? h("div", {class: "gal-rows"}, rows) : h("p", {class: "gal-small", text: "No collections yet."}),
      h("div", {class: "gal-newcol"}, input, btn("Add", () => createCollection(input.value), {key: "newcol-add"})),
      G.colError ? h("p", {class: "gal-small gal-err", role: "alert", text: G.colError}) : null);
  }
  async function createCollection(name) {
    name = String(name || "").trim();
    if (!name) { G.colError = "Type a name first."; renderRail(); return; }
    const screen = G.screen;
    try { await post("/api/gallery/collections", {name}); if (!alive(screen)) return; G.newName = ""; G.colError = ""; await refreshCounts(true); }
    catch (error) { if (!alive(screen)) return; G.colError = errorText(error).text; renderRail(); }
  }
  async function renameCollection(col, name) {
    name = String(name || "").trim();
    if (!name || name === col.name) { G.renaming = null; renderRail(); return; }
    const screen = G.screen;
    // A late answer ends only its own rename, never one started since for another collection.
    const done = () => { if (G.renaming === col.id) G.renaming = null; };
    try { await post(`/api/gallery/collections/${col.id}`, {name}, "PATCH"); if (!alive(screen)) return; done(); G.colError = ""; await refreshCounts(true); }
    catch (error) {
      if (!alive(screen)) return;
      G.colError = `Could not rename “${col.name}”. ${errorText(error).text}`;  // Named, since another rename may be open now.
      done(); renderRail();
    }
  }
  async function deleteCollection(col) {
    if (!window.confirm?.(`Delete the collection "${col.name}"? The ${plural(col.count, "file", "files")} stay in the Gallery.`)) return;
    const screen = G.screen;
    try {
      await post(`/api/gallery/collections/${col.id}`, {}, "DELETE");
      if (!alive(screen)) return;
      G.colError = "";
      if (String(G.f.collection) === String(col.id)) await setFilters({collection: ""});
      await refreshCounts(true);
    } catch (error) { if (!alive(screen)) return; G.colError = errorText(error).text; renderRail(); }
  }
  function setRail(open) {
    G.railOpen = open;
    toggle(R.page, "rail-open", open);
    R.scrim.hidden = !open;
    R.filtersBtn.setAttribute("aria-expanded", String(open));
    if (open) findKey(R.rail, "rail-close")?.focus?.(); else if (document.activeElement?.dataset?.key === "rail-close") R.filtersBtn.focus?.();
  }

  /* ---------- Bulk bar ---------- */
  function buildBar() {
    const bar = R.bar, ref = G.bar = {};
    ref.count = h("span", {class: "gal-bar-count", "aria-live": "polite"});
    const b = (key, text, fn) => (ref[key] = btn(text, fn, {class: "btn gal-bar-btn", key: `bar:${key}`}));
    // An icon-only button: its name goes to the aria-label and the tooltip.
    const ib = (key, name, label, fn) => (ref[key] = h("button", {type: "button", class: "btn icon gal-bar-btn", key: `bar:${key}`, "aria-label": label, title: label, on: {click: fn}}, icon(name)));
    ref.reason = h("span", {class: "gal-bar-reason", id: "gal-bar-reason", role: "status"});
    const reasoned = (el, fn) => { el.addEventListener("click", event => { const r = el.getAttribute?.("data-reason") || el.attrs?.["data-reason"]; if (r) { event.stopImmediatePropagation?.(); say(r, "err"); } }); void fn; };
    bar.append(ref.count,
      h("div", {class: "gal-bar-actions"},
        b("like", "Like", () => bulkLike(!allLiked(selectedFiles()))),
        b("tag", "Tag…", () => tagDialog()), b("collect", "Add to collection…", () => collectDialog()),
        b("up", "Upscale", () => upscaleFiles(selectedFiles())),
        ib("zip", "download", "Download ZIP", bulkDownload), ib("del", "trash", "Delete", () => deleteFiles([...G.sel]))),
      btn("Clear", clearSelection, {class: "btn gal-bar-clear", key: "bar:clear"}));
    ref.del.classList.add("danger");
    void reasoned;
  }
  function syncBar() {
    const ref = G.bar;
    if (!ref) return;
    const n = G.sel.size, files = selectedFiles();
    if (!n && R.bar.contains?.(document.activeElement)) (G.cards.get(G.items[0]?.id)?.open || R.search).focus();
    R.bar.hidden = n === 0;
    setText(ref.count, `${n} selected`);
    const busy = !!G.busy;
    // Keep focus on Like while the request is pending. guarded() blocks repeat clicks.
    ref.like.setAttribute("aria-disabled", String(busy));
    for (const key of ["tag", "collect", "del"]) ref[key].disabled = busy;
    // One toggle: Unlike when every selected file is liked, else Like.
    const unlike = allLiked(files);
    setText(ref.like, unlike ? "Unlike" : "Like");
    ref.like.setAttribute("aria-pressed", String(unlike));
    const zipOff = n > MAX_ZIP, upReason = upscaleBlock(files);
    ref.zip.disabled = busy; ref.up.disabled = busy;
    const zipLabel = G.busy === "zip" ? "Preparing ZIP…" : "Download ZIP";
    ref.zip.title = zipOff ? `A ZIP takes at most ${MAX_ZIP} files.` : zipLabel;
    ref.zip.setAttribute("aria-label", zipLabel);
    ref.zip.setAttribute("aria-busy", String(G.busy === "zip"));
    ref.up.title = upReason;
    ref.zip.setAttribute("aria-disabled", String(zipOff)); ref.up.setAttribute("aria-disabled", String(!!upReason));
    setText(ref.reason, "");
  }

  /* ---------- Small dialogs (Tag…, Add to collection…) ---------- */
  function openDialog(title, body, actions) {
    closeDialog();
    const before = document.activeElement;
    const root = h("div", {class: "gal-dialog-wrap"}, h("div", {class: "gal-dialog", role: "dialog", "aria-modal": "true", "aria-label": title, on: {
      keydown: event => { if (event.key === "Escape") { event.stopPropagation?.(); closeDialog(); } },
    }}, h("h2", {text: title}), body, h("div", {class: "gal-dialog-actions"}, actions)));
    G.dialog = {root, before};
    R.page.append(root);
    findKey(root, "dlg-first")?.focus?.();
  }
  function closeDialog() {
    if (!G.dialog) return;
    G.dialog.root.remove?.();
    G.dialog.before?.focus?.({preventScroll: true});
    G.dialog = null;
  }
  function tagDialog() {
    const input = h("input", {class: "input", key: "dlg-first", "aria-label": "Tag name", placeholder: "Tag name", maxlength: "100", autocomplete: "off", on: {keydown: event => { if (event.key === "Enter") { event.preventDefault?.(); go(true); } }}});
    const quick = [...(G.counts?.tags || [])].sort((a, b) => b.count - a.count).slice(0, 12);
    const go = add => {
      const name = input.value.trim();
      if (!name) { input.focus?.(); return; }
      closeDialog(); bulkTags(add ? [name] : [], add ? [] : [name]);
    };
    openDialog(`Tag ${plural(G.sel.size, "file", "files")}`, h("div", {class: "gal-dialog-body"}, input,
      quick.length ? h("div", {class: "gal-tags"}, quick.map(t => h("button", {type: "button", class: "gal-chip", text: t.name, on: {click: () => { input.value = t.name; input.focus?.(); }}}))) : null),
      [btn("Cancel", closeDialog), btn("Remove tag", () => go(false)), btn("Add tag", () => go(true), {class: "btn primary"})]);
  }
  function collectDialog() {
    const list = G.counts?.collections || [];
    const select = h("select", {class: "select", key: "dlg-first", "aria-label": "Collection"}, h("option", {value: "", text: list.length ? "Choose a collection" : "No collections yet"}), list.map(c => h("option", {value: String(c.id), text: c.name})));
    const input = h("input", {class: "input", "aria-label": "Or a new collection name", placeholder: "Or type a new collection", maxlength: "100", autocomplete: "off"});
    const go = remove => {
      const name = input.value.trim();
      if (!remove && name) { closeDialog(); bulkCollect(null, name, false); return; }
      if (!select.value) { select.focus?.(); return; }
      closeDialog(); bulkCollect(select.value, "", remove);
    };
    openDialog(`Collect ${plural(G.sel.size, "file", "files")}`, h("div", {class: "gal-dialog-body"}, select, input),
      [btn("Cancel", closeDialog), btn("Remove from collection", () => go(true)), btn("Add to collection", () => go(false), {class: "btn primary"})]);
  }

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
    if (G.viewer) { const back = G.viewer.back, off = G.viewer.off; off(); G = null; R = null; (back?.() || lb.before)?.focus?.({preventScroll: true}); return; }
    const key = `open:${lb.id}`;
    const target = findKey(R.grid, key);
    (target || lb.before)?.focus?.({preventScroll: true});
    target?.scrollIntoView?.({block: "nearest"});
  }
  /* A viewer over files that are not in the Gallery (the LoRA checkpoint samples). The same lightbox, with its own list.
     items: [{id, name, file_url, label}]. opts: {screen, index, back(): the element to focus on close}. No details, no delete. */
  function openViewer(items, opts = {}) {
    if (G || !items?.length || (opts.screen && !opts.screen.active)) return false;
    const screen = opts.screen, index = Math.min(Math.max(0, opts.index | 0), items.length - 1);
    const keys = event => handleKey(event);
    let unlink = null;
    const off = () => { document.removeEventListener("keydown", keys); unlink?.(); };
    G = {screen, items: items.map(i => ({kind: "image", readable: true, ...i})), next: null, total: items.length, counts: null, lb: null, dialog: null, sel: new Set(), cards: new Map(), gone: new Set(),
      viewer: {back: opts.back, off}};
    R = {page: document.body, grid: null};
    document.addEventListener("keydown", keys);
    unlink = screen?.onCleanup?.(() => { if (G?.viewer?.off === off) { stopLightboxMedia(G.lb); G.lb?.root.remove?.(); document.body.classList.remove?.("gal-lb-open"); G = null; R = null; } off(); }) || null;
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
      if (!alive(G?.screen) && !G) return;
      lb.detail.set(id, data);
    } catch (error) { lb.detail.set(id, {failed: true}); }
    if (G?.lb === lb && lb.id === id) renderPanel();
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
      if (item.kind === "image") node.addEventListener("error", () => { if (G?.lb === lb && lb.media === node) lb.stage.replaceChildren(h("div", {class: "gal-lb-missing"}, icon("image"), h("p", {text: "This file is not on disk any more."}))); });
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
    if (!G?.lb) return ok;
    if (ok) {
      G.lb.copied = true; renderPanel();
      G.screen.timeout(() => { if (G?.lb) { G.lb.copied = false; renderPanel(); } }, 1600);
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
      if (G?.lb) renderPanel();
      return "download";
    } catch (error) {
      if (!alive(screen)) return "gone";
      const text = errorText(error);
      const d = lb?.detail.get(item.id);
      if (d && !d.loading && !d.failed) d.has_graph = false;
      store.set(item.id, d?.has_graph === false ? {state: "none"} : {state: "error", text: text.text});
      if (G?.lb) renderPanel();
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

  /* ---------- Keyboard ---------- */
  function handleKey(event) {
    if (!G) return false;
    const target = event.target, tag = String(target?.tagName || target?.tag || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) return false;
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    const key = event.key, done = () => { event.preventDefault?.(); return true; };
    if (G.dialog) { if (key === "Escape") { closeDialog(); return done(); } return false; }
    if (!G.lb) {
      if (key === "Escape" && G.railOpen) { setRail(false); return done(); }
      if (key === "Escape" && G.sel.size) { clearSelection(); return done(); }
      return false;
    }
    if (key === " " && tag === "button") return false; // A focused button takes Space itself.
    const item = currentItem();
    switch (key) {
      case "Escape": closeLightbox(); return done();
      case "ArrowLeft": step(-1, false); return done();
      case "ArrowRight": step(1, false); return done();
      case "ArrowUp": case "ArrowDown": {
        if (G.viewer) return done();
        const cols = columns(), at = indexOfId(G.lb.id), to = at + (key === "ArrowUp" ? -cols : cols);
        if (to >= 0 && (to < G.items.length || G.next)) {
          const lb = G.lb;
          (async () => {
            while (to >= G.items.length && G.next && G.lb === lb) if (!(await loadMore())) break;
            if (G.lb === lb && to < G.items.length) { lb.id = G.items[to].id; renderLightbox(true); loadDetail(lb.id); }
          })();
        }
        return done();
      }
      case " ": if (item && !G.viewer) likeOne(item); return done();
      case "Delete": if (item && !G.viewer) deleteFiles([item.id]); return done();
      case "m": case "M": toggleZoom(); return done();
      default: return false;
    }
  }

  /* ---------- Drag a rectangle on empty grid space (desktop) ---------- */
  function setupDrag(screen) {
    let drag = null;
    const start = event => {
      if (event.button !== 0 || event.pointerType === "touch" || G.lb || G.dialog) return;
      if (event.target !== R.grid && event.target !== R.gridwrap) return;
      drag = {x: event.clientX, y: event.clientY, base: new Set(event.ctrlKey || event.metaKey || event.shiftKey ? G.sel : []), box: null, moved: false};
    };
    const move = event => {
      if (!drag) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      if (!drag.box) { drag.box = h("div", {class: "gal-rubber", "aria-hidden": "true"}); R.page.append(drag.box); }
      const l = Math.min(drag.x, event.clientX), t = Math.min(drag.y, event.clientY), w = Math.abs(dx), hh = Math.abs(dy);
      Object.assign(drag.box.style, {left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${hh}px`});
      const next = new Set(drag.base);
      for (const [id, card] of G.cards) {
        const r = card.el.getBoundingClientRect?.();
        if (r && r.right > l && r.left < l + w && r.bottom > t && r.top < t + hh) next.add(id);
      }
      G.sel = next; syncSelection();
    };
    const end = () => { if (!drag) return; drag.box?.remove?.(); drag = null; };
    R.gridwrap.addEventListener("pointerdown", start);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    screen.onCleanup(() => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); });
  }

  /* ---------- Mount ---------- */
  window.initGallery = async function (screen = window.createScreenLifecycle()) {
    const el = id => document.getElementById(id);
    R = {page: el("gal-page"), total: el("gal-total"), search: el("gal-search"), sort: el("gal-sort"), filtersBtn: el("gal-filters-btn"), notices: el("gal-notices"),
      rail: el("gal-rail"), scrim: el("gal-scrim"), meta: el("gal-meta"), state: el("gal-state"), gridwrap: el("gal-gridwrap"), grid: el("gal-grid"),
      more: el("gal-more"), loadMore: el("gal-load-more"), sentinel: el("gal-sentinel"), bar: el("gal-bar")};
    if (!R.page || !R.grid) return;
    let dismissed = false;
    try { dismissed = !!localStorage.getItem(IMPORT_KEY); } catch { /* private mode */ }
    const hash = window.location?.hash || "";
    // "#gallery" alone brings back the filters of the last visit.
    const f = /^#gallery\?/.test(hash) ? parseHash(hash) : {...DEFAULTS, ...(window.galleryFilters || {})};
    G = {screen, f, items: [], next: null, total: 0, counts: null, phase: "loading", stale: false, errorMsg: "", loadingMore: false, token: 0, gone: new Set(), cards: new Map(), sel: new Set(), anchor: null,
      lb: null, dialog: null, msg: null, busy: "", newFiles: false, importDismissed: dismissed, allTags: false, renaming: null, newName: "", colError: "", railOpen: false, railDirty: false, retryTimer: null, bar: null};
    screen.onCleanup(() => { if (G?.screen === screen) { stopLightboxMedia(G.lb); document.body.classList.remove?.("gal-lb-open"); G = null; R = null; } });
    window.galleryFilters = {...f};
    window.history?.replaceState(null, "", buildHash(f));
    R.search.value = f.q; R.sort.value = f.sort;
    let timer = null;
    R.search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (G?.screen === screen && R.search.value.trim() !== G.f.q) setFilters({q: R.search.value.trim()}); }, 250);
    });
    R.search.addEventListener("keydown", event => { if (event.key === "Enter") { clearTimeout(timer); if (R.search.value.trim() !== G.f.q) setFilters({q: R.search.value.trim()}); } });
    screen.onCleanup(() => clearTimeout(timer));
    R.sort.addEventListener("change", () => setFilters({sort: R.sort.value}));
    R.filtersBtn.addEventListener("click", () => setRail(!G.railOpen));
    R.scrim.addEventListener("click", () => setRail(false));
    R.loadMore.addEventListener("click", () => loadMore());
    R.rail.addEventListener("focusout", () => { if (G?.railDirty) setTimeout(() => { if (G?.railDirty) renderRail(); }, 0); });
    buildBar();
    const keys = event => handleKey(event);
    document.addEventListener("keydown", keys);
    screen.onCleanup(() => document.removeEventListener("keydown", keys));
    if (typeof IntersectionObserver !== "undefined") {
      const io = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) loadMore(); }, {rootMargin: "700px 0px"});
      io.observe(R.sentinel);
      screen.onCleanup(() => io.disconnect());
    }
    setupDrag(screen);
    syncAll();
    renderRail();
    screen.poll(() => refreshCounts(false), 15000);
    await load(true);
  };
  window.stopGallery = () => { G = null; R = null; };
  window.galleryPage = {parseHash, buildHash, apiQuery, upscaleBlock, handleKey, copyText, select, setFilters, openLightbox, openViewer, openInComfy, generateAgain, deleteFiles, bulkLike, bulkTags, bulkCollect, renameCollection, load, loadMore, refreshCounts,
    state: () => G, refs: () => R};
})();
