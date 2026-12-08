(() => {
  // LoRAs page (v6): one list of trained and downloaded LoRAs. Rename, download, delete, go to Generate.
  let L = null;
  const $ = id => document.getElementById(id);
  const STATUS = {training: ["Training", "run"], ready: ["Ready", "ok"], not_published: ["Not in library yet", "warn"], failed: ["Failed", "bad"], deleting: ["Deleting…", "warn"], empty: ["No checkpoint yet", ""]};

  // ---- Pure helpers (exported for tests as window.lorasLogic) ----
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const FAMILY_LABELS = {sdxl: "SDXL", sd15: "SD 1.5", flux1: "FLUX.1", sd35_medium: "SD 3.5", lumina2: "Lumina 2", hunyuan_image21: "HunyuanImage 2.1"};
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
  };

  window.initLoras = async function (screen = window.createScreenLifecycle()) {
    L = {screen, loras: [], loaded: false, error: "", menu: null, renaming: null, renameError: "", note: "", del: null};
    $("lp-delete").addEventListener("close", () => { const opener = L?.del?.opener; if (L) L.del = null; opener?.isConnected && opener.focus(); });
    const onDoc = event => { if (L.menu && !event.target.closest?.(".lp-menuwrap")) closeMenu(false); };
    const onKey = event => { if (event.key === "Escape" && L.menu) { closeMenu(true); } };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onKey);
    screen.onCleanup(() => { document.removeEventListener("click", onDoc); document.removeEventListener("keydown", onKey); });
    render();
    await load();
  };
  window.stopLoras = function () { const dialog = $("lp-delete"); if (dialog?.open) dialog.close(); L = null; };

  async function load() {
    const screen = L.screen;
    L.error = "";
    if (!L.loaded) render();
    try {
      const data = await screen.json("/api/lora-library");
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
        h("div", {class: "lp-empty-actions"}, h("a", {class: "btn primary", href: "#trainpilot", "data-open-section": "trainpilot", text: "Make your first LoRA"}), h("a", {class: "btn", href: "#models", "data-open-section": "models", text: "Browse models"}))));
      return;
    }
    groups.replaceChildren(...groupLoras(L.loras).map(g => h("section", {class: "lp-group", "aria-label": g.title},
      h("div", {class: "lp-grouphead"}, h("h2", {text: g.title}), h("span", {class: "lp-count", text: String(g.items.length)})),
      h("div", {class: "lp-card", role: "list"}, g.items.map(row)))));
    if (key) groups.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({preventScroll: true});
  }

  function row(lora) {
    const [label, tone] = STATUS[lora.status] || [lora.status, ""];
    const renaming = L.renaming === lora.id;
    const initial = (lora.name.match(/[A-Za-z0-9]/) || ["L"])[0].toUpperCase();
    const meta = h("div", {class: "lp-meta"});
    metaParts(lora).forEach((p, i) => { if (i) meta.append(h("span", {class: "lp-sep", "aria-hidden": "true", text: "·"})); meta.append(h("span", {class: p.mono ? "mono lp-trigger" : "", title: p.label, text: p.text})); });
    const busy = lora.status === "deleting";
    let title;
    if (renaming) {
      const input = h("input", {type: "text", class: "input lp-rename", value: lora.name, maxlength: "80", "aria-label": `New name for ${lora.name}`, "data-key": `name:${lora.id}`, on: {keydown: event => { if (event.key === "Enter") { event.preventDefault(); saveRename(lora, input.value); } else if (event.key === "Escape") { event.stopPropagation(); cancelRename(); } }}});
      const help = h("p", {class: lora.id && L.renameError ? "lp-hint lp-err" : "lp-hint", role: L.renameError ? "alert" : null, text: L.renameError || (lora.checkpoint ? `Only the name shown here changes. The file keeps its name: ${lora.checkpoint.file.split("/").pop()}.` : "Only the name shown here changes.")});
      title = h("div", {class: "lp-titleedit"}, h("div", {class: "lp-renamerow"}, input, h("button", {type: "button", class: "btn primary", text: "Save name", on: {click: () => saveRename(lora, input.value)}}), h("button", {type: "button", class: "btn lp-quiet", text: "Cancel", on: {click: cancelRename}})), help);
      setTimeout(() => { if (document.activeElement !== input && input.isConnected) { input.focus(); input.select?.(); } }, 0);
    } else title = h("div", {class: "lp-name", text: lora.name});
    return h("div", {class: "lp-row", role: "listitem", "data-id": lora.id},
      h("div", {class: "lp-thumb", "aria-hidden": "true"}, svg(ICON.layers), h("span", {text: initial})),
      h("div", {class: "lp-main"}, title, meta),
      h("span", {class: `lp-status ${tone}`, text: label}),
      h("div", {class: "lp-actions"},
        canGenerate(lora) ? h("button", {type: "button", class: "btn lp-gen", "data-key": `gen:${lora.id}`, "aria-label": `Generate with ${lora.name}`, on: {click: () => generateWith(lora)}}, svg(ICON.spark), h("span", {class: "lp-gen-t", text: "Generate"})) : null,
        busy ? null : menu(lora)));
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
    const screen = L.screen;
    try {
      const updated = await screen.json(`/api/lora-library/${encodeURIComponent(lora.id)}`, {method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})});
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
  function openDelete(lora, opener) {
    L.del = {lora, usage: null, checking: true, busy: false, error: "", opener};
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
      render();
      load();
    } catch (error) {
      if (!screen.active || L.del !== d) return;
      d.busy = false; d.error = errorText(error); renderDelete();
    }
  }
})();
