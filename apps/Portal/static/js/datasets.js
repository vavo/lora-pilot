let datasetsScreen = null;
let dsSelectedName = null;
let dsUploading = false;

window.initDatasets = async function (screen = window.createScreenLifecycle()) {
  datasetsScreen = screen;
  dsUploading = false;
  dsList = []; dsQuery = ""; dsMenu = null; dsRenaming = null; dsRenameError = ""; dsNote = ""; dsDel = null;
  wireLibrary(screen);
  wireUpload();
  // A job from the jobs tray opens the classic builder, so its fold opens first.
  if (window.pendingDatasetJob) document.getElementById("db-fold")?.setAttribute("open", "");
  window.initDatasetBuilder?.(screen);
  window.firstLora.init(screen);
  window.pendingDatasetsRoute = null;
  await applyDatasetsRoute();
};
window.stopDatasets = function () { window.datasetPage?.hide(); const dialog = document.getElementById("dl-new"); if (dialog?.open) dialog.close(); };

// Open a dataset route from anywhere: inside the section it adds a history entry, from another section it loads this one.
window.datasetsOpen = function (hash) {
  if (datasetsScreen?.active && document.getElementById("dp-root")) { if (location.hash === hash) applyDatasetsRoute(); else location.hash = hash; return; }
  window.pendingDatasetsRoute = hash;
  history.pushState(null, "", hash);  // loadSection keeps a "#datasets/…" hash. Back returns to the section before.
  window.loadSection("datasets");
};
// The list, or the page of one dataset (#datasets/<folder>, #datasets/<folder>/captions).
async function applyDatasetsRoute() {
  const screen = datasetsScreen, route = window.datasetPage?.parseRoute(location.hash);
  const library = document.getElementById("ds-library"), root = document.getElementById("dp-root");
  if (!screen?.active) return;
  if (!library || !root) { await loadDatasets(); return; }
  library.hidden = !!route; root.hidden = !route;
  if (!route) { window.datasetPage?.hide(); await loadDatasets(); return; }
  window.scrollTo(0, 0);
  await window.datasetPage.show(route, {screen, shared: window.lorasShared, go: (hash, replace) => { if (replace) { history.replaceState(null, "", hash); applyDatasetsRoute(); } else location.hash = hash; }});
}

let dsList = [], dsQuery = "", dsMenu = null, dsRenaming = null, dsRenameError = "", dsNote = "", dsDel = null;

function dsPlural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }
function dsAgo(seconds) {
  if (!seconds) return "";
  const diff = Math.max(0, Date.now() / 1000 - seconds);
  const units = [[31536000, "year"], [2592000, "month"], [86400, "day"], [3600, "hour"], [60, "minute"]];
  for (const [size, name] of units) if (diff >= size) { const n = Math.floor(diff / size); return `${n} ${name}${n === 1 ? "" : "s"} ago`; }
  return "just now";
}
function dsEl(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (name === "class") el.className = value;
    else if (name === "text") el.textContent = value;
    else if (name === "on") for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn);
    else if (["type", "disabled", "hidden", "title", "value", "id", "src", "alt", "loading"].includes(name)) el[name] = value;
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
}
const DS_ICON = {
  more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
  tag: '<path d="M4 4h8l8 8-8 8-8-8z"/><circle cx="8.5" cy="8.5" r="1"/>',
  edit: '<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  train: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
};
function dsIcon(name) { const span = dsEl("span", { class: "lp-ico", "aria-hidden": "true" }); span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${DS_ICON[name]}</svg>`; return span; }
function dsErrorText(error) {
  const text = String(error?.message || error);
  try { const d = JSON.parse(text).detail; if (typeof d === "string") return d; } catch (e) { /* plain text */ }
  return text;
}
// What each LoRA line says, as plain text so a test can read it.
function datasetUsedLine(d) {
  const n = (d.used_by || []).length;
  return n ? `Used by ${dsPlural(n, "LoRA", "LoRAs")}` : "Not used";
}
function datasetMeta(d) {
  return [dsPlural(d.images || 0, "image", "images"), d.size_bytes ? formatBytes(d.size_bytes) : "", dsAgo(d.modified)].filter(Boolean).join(" · ");
}
// The next step of a dataset, as a pill in its row: a label and a tone for lp-status.
function datasetNextStep(d) {
  const n = d.images || 0, un = n - (d.captioned_images || 0);
  if (!n) return { text: "Add images", tone: "" };
  return un > 0 ? { text: `Caption ${un}`, tone: "warn" } : { text: "Captioned", tone: "ok" };
}
function datasetMatches(d, query) {
  const q = query.trim().toLowerCase();
  return !q || `${d.name} ${d.display || ""}`.toLowerCase().includes(q);
}
function datasetDeleteText(d) {
  const names = (d.used_by || []).map(x => x.name);
  return names.length ? `${dsPlural(names.length, "LoRA", "LoRAs")} used it: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. They keep their files.` : "No LoRA uses it.";
}
window.datasetsLogic = { datasetNextStep, datasetUsedLine, datasetMeta, datasetMatches, datasetDeleteText, dsAgo };

async function loadDatasets() {
  const screen = datasetsScreen.latest("list");
  if (!screen?.active) return;
  const status = document.getElementById("ds-status");
  if (!status) return;
  status.className = "dl-status";
  if (!dsList.length) status.textContent = "Loading datasets…";
  try {
    dsList = await screen.json("/api/datasets");
    status.textContent = "";
  } catch (e) {
    if (!screen.active) return;
    dsList = [];
    status.className = "dl-status err";
    status.replaceChildren(`Your datasets did not load. ${dsErrorText(e)} `, dsEl("button", { type: "button", class: "btn", text: "Try again", on: { click: loadDatasets } }));
  }
  renderDatasets();
}

function renderDatasets() {
  const list = document.getElementById("ds-list");
  if (!list) return;
  const total = dsList.reduce((n, d) => n + (d.size_bytes || 0), 0);
  const count = document.getElementById("ds-count");
  if (count) count.textContent = dsList.length ? `${dsPlural(dsList.length, "dataset", "datasets")} · ${formatBytes(total)}` : "Bring your images, or create a new collection for training.";
  const note = document.getElementById("ds-note");
  if (note) note.textContent = dsNote;
  const active = document.activeElement, key = active?.dataset?.key;
  const shown = dsList.filter(d => datasetMatches(d, dsQuery));
  if (!shown.length) {
    list.replaceChildren(dsEl("div", { class: "dl-empty", text: dsList.length ? "No dataset matches." : "Your datasets will appear here. Upload a ZIP or create an empty dataset to get started." }));
    return;
  }
  list.replaceChildren(...shown.map(datasetRow));
  if (key) list.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

function datasetRow(d) {
  const label = d.display || d.name;
  const thumbs = dsEl("div", { class: "dl-thumbs" });
  const files = (d.preview_files || []).slice(0, 4);
  files.forEach(file => {
    const img = dsEl("img", { alt: "", loading: "lazy", src: `/api/datasets/${encodeURIComponent(d.name)}/preview?file=${encodeURIComponent(file)}` });
    img.addEventListener("error", () => img.remove(), { once: true });
    thumbs.append(img);
  });
  if (!files.length) thumbs.append(dsEl("span", { class: "dl-ph" }));
  let info;
  if (dsRenaming === d.name) {
    const input = dsEl("input", { type: "text", class: "lp-rename", value: label, maxlength: "64", "aria-label": `New name for ${label}`, "data-key": `name:${d.name}`, on: { keydown: event => {
      if (event.key === "Enter") { event.preventDefault(); saveDatasetRename(d, input.value); }
      else if (event.key === "Escape") { event.stopPropagation(); dsRenaming = null; dsRenameError = ""; renderDatasets(); }
    } } });
    setTimeout(() => { if (input.isConnected && document.activeElement !== input) { input.focus(); input.select?.(); } }, 0);
    info = dsEl("div", { class: "dl-edit" },
      dsEl("div", { class: "dl-renamerow" }, input,
        dsEl("button", { type: "button", class: "btn primary", text: "Save name", on: { click: () => saveDatasetRename(d, input.value) } }),
        dsEl("button", { type: "button", class: "btn lp-quiet", text: "Cancel", on: { click: () => { dsRenaming = null; dsRenameError = ""; renderDatasets(); } } })),
      dsEl("p", { class: dsRenameError ? "lp-hint lp-err" : "lp-hint", role: dsRenameError ? "alert" : null, text: dsRenameError || "LoRAs trained on it keep their files and now show the new name." }));
  } else {
    info = dsEl("button", { type: "button", class: "dl-link", "data-key": `open:${d.name}`, "aria-label": `Open ${label}`, on: { click: () => { dsSelectedName = d.name; window.datasetsOpen(`#datasets/${encodeURIComponent(d.name)}`); } } },
      thumbs, dsEl("div", { style: "min-width:0" }, dsEl("div", { class: "dl-name", text: label }), dsEl("div", { class: "dl-meta", text: datasetMeta(d) })));
  }
  const names = (d.used_by || []).map(x => x.name);
  const used = dsEl("div", { class: `dl-used${names.length ? " is-used" : ""}`, title: names.join(", ") || null, text: datasetUsedLine(d) });
  // The next step of the dataset, as a pill. The row opens its page.
  const next = datasetNextStep(d);
  return dsEl("div", { class: "dl-row", role: "listitem", "data-name": d.name }, info, used, dsEl("div", { class: "dl-actions" }, dsEl("span", { class: `lp-status ${next.tone}`.trim(), "data-next": d.name, text: next.text }), datasetMenu(d, label)));
}

function datasetMenu(d, label) {
  const open = dsMenu === d.name;
  const item = (cls, icon, text, onclick) => dsEl("button", { type: "button", role: "menuitem", class: `lp-item ${cls}`, on: { click: onclick } }, dsIcon(icon), dsEl("span", { text }));
  const close = () => { dsMenu = null; renderDatasets(); };
  const toggle = dsEl("button", { type: "button", class: "btn lp-more", "data-key": `more:${d.name}`, "aria-label": `More for ${label}`, "aria-haspopup": "menu", "aria-expanded": String(open),
    on: { click: event => { event.stopPropagation(); dsMenu = open ? null : d.name; renderDatasets(); if (dsMenu) document.querySelector(".dl-menu .lp-item")?.focus(); } } }, dsIcon("more"));
  const popup = open ? dsEl("div", { class: "dl-menu", role: "menu", "aria-label": `Actions for ${label}`, on: { keydown: event => {
    const items = Array.from(event.currentTarget.querySelectorAll(".lp-item")), i = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown") { event.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (event.key === "ArrowUp") { event.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (event.key === "Escape") { event.stopPropagation(); close(); document.querySelector(`[data-key="more:${d.name}"]`)?.focus(); }
    else if (event.key === "Tab") close();
  } } },
    item("", "tag", "Captions", () => { close(); dsSelectedName = d.name; window.datasetsOpen(`#datasets/${encodeURIComponent(d.name)}/captions`); }),
    item("", "check", "Check quality", () => { close(); window.reviewDataset(d.name, datasetsScreen); }),
    item("", "edit", "Rename", () => { dsMenu = null; dsRenaming = d.name; dsRenameError = ""; renderDatasets(); }),
    item("", "copy", "Duplicate", () => { close(); duplicateDataset(d); }),
    item("", "train", "Train", () => { close(); dsSelectedName = d.name; openTrainingDataset(d.name); }),
    item("lp-bad", "trash", "Delete…", () => { close(); openDatasetDelete(d, document.querySelector(`[data-key="more:${d.name}"]`)); })) : null;
  return dsEl("div", { class: "lp-menuwrap" }, toggle, popup);
}

async function saveDatasetRename(d, value) {
  const name = value.trim(), screen = datasetsScreen;
  if (!name) { dsRenameError = "Type a name."; renderDatasets(); return; }
  if (name === (d.display || d.name)) { dsRenaming = null; renderDatasets(); return; }
  try {
    await screen.json(`/api/datasets/${encodeURIComponent(d.name)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    dsRenaming = null; dsRenameError = "";
    if (dsSelectedName === d.name) dsSelectedName = null;
    await loadDatasets();
  } catch (e) {
    if (!screen.active) return;
    dsRenameError = dsErrorText(e); renderDatasets();
  }
}

async function duplicateDataset(d) {
  const screen = datasetsScreen;
  dsNote = `Duplicating ${d.display || d.name}…`; renderDatasets();
  try {
    const copy = await screen.json(`/api/datasets/${encodeURIComponent(d.name)}/duplicate`, { method: "POST" });
    dsNote = `Duplicated as ${copy.name}.`;
    await loadDatasets();
  } catch (e) {
    if (!screen.active) return;
    dsNote = `Could not duplicate. ${dsErrorText(e)}`; renderDatasets();
  }
}

function renderDatasetDelete() {
  const dialog = document.getElementById("dl-delete"), body = document.getElementById("dl-delete-body");
  if (!dsDel || !dialog) return;
  document.getElementById("dl-delete-title").textContent = `Delete “${dsDel.d.display || dsDel.d.name}”?`;
  const parts = [dsEl("p", { text: `This removes its ${dsPlural(dsDel.d.images || 0, "image", "images")} and captions from your box. ${datasetDeleteText(dsDel.d)}` }), dsEl("p", { text: "This can’t be undone." })];
  if (dsDel.error) parts.push(dsEl("p", { class: "lp-err", role: "alert", text: dsDel.error }));
  body.replaceChildren(...parts, dsEl("div", { class: "lp-dialog-actions" },
    dsEl("button", { type: "button", class: "btn", "data-act": "cancel", text: "Cancel", on: { click: () => dialog.close() } }),
    dsEl("button", { type: "button", class: "btn danger", "data-act": "confirm", text: dsDel.busy ? "Deleting…" : "Delete dataset", disabled: dsDel.busy, on: { click: confirmDatasetDelete } })));
}
function openDatasetDelete(d, opener, after) {
  dsDel = { d, opener, busy: false, error: "", after };
  renderDatasetDelete();
  const dialog = document.getElementById("dl-delete");
  dialog.showModal();
  dialog.querySelector("[data-act=cancel]")?.focus();
}
async function confirmDatasetDelete() {
  const state = dsDel, screen = datasetsScreen;
  state.busy = true; state.error = ""; renderDatasetDelete();
  try {
    await screen.json(`/api/datasets/${encodeURIComponent(state.d.name)}`, { method: "DELETE" });
    if (!screen.active) return;
    dsNote = `Deleted ${state.d.display || state.d.name}.`;
    if (dsSelectedName === state.d.name) dsSelectedName = null;
    // A late answer closes only its own dialog, never one opened since for another dataset.
    if (dsDel === state) { state.opener = null; document.getElementById("dl-delete").close(); }
    // The dataset's own page goes back to the list, which then reads again.
    if (state.after) { state.after(); return; }
    await loadDatasets();
  } catch (e) {
    if (!screen.active || dsDel !== state) return;
    state.busy = false; state.error = dsErrorText(e); renderDatasetDelete();
  }
}

// New dataset: a name in a small dialog, then the page of the new dataset.
function openNewDataset() {
  const dialog = document.getElementById("dl-new"), input = document.getElementById("dl-new-name");
  if (!dialog || !input) return;
  input.value = "";
  document.getElementById("dl-new-error").textContent = "";
  dialog.showModal();
  input.focus();
}
async function createDataset(event) {
  event?.preventDefault();
  const screen = datasetsScreen, dialog = document.getElementById("dl-new"), error = document.getElementById("dl-new-error"), submit = document.getElementById("dl-new-create");
  const name = document.getElementById("dl-new-name").value.trim();
  if (!name) { error.textContent = "Type a name."; return; }
  if (submit.disabled) return;
  submit.disabled = true; error.textContent = "";
  try {
    const created = await screen.json("/api/datasets/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    const folder = String(created?.path || "").split("/").filter(Boolean).pop();
    if (!folder) throw new Error("The dataset was made, but its answer has no name.");
    if (!screen.active) return;
    dialog.close();
    window.datasetsOpen(`#datasets/${encodeURIComponent(folder)}`);
  } catch (e) {
    if (!screen.active) return;
    error.textContent = dsErrorText(e);
  } finally { submit.disabled = false; }
}

async function uploadDatasetFile(file) {
  const screen = datasetsScreen;
  if (!screen?.active) return;
  const status = document.getElementById("ds-upload-status");
  const bar = document.getElementById("ds-upload-bar");
  if (bar) bar.style.width = "0%";
  if (!file) {
    if (status) status.textContent = "Select a ZIP first.";
    return;
  }
  if (dsUploading) return;
  dsUploading = true;
  const input = document.getElementById("ds-zip");
  if (input) input.disabled = true;
  if (status) status.textContent = "Uploading...";
  const fd = new FormData();
  fd.append("file", file);
  try {
    const response = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const unlink = screen.onCleanup(() => xhr.abort());
      xhr.onloadend = unlink;
      xhr.onabort = () => reject(new DOMException('Screen left', 'AbortError'));
      xhr.open("POST", "/api/datasets/upload");
      xhr.upload.onprogress = (e) => {
        if (!screen.active) return;
        if (e.lengthComputable && bar) {
          const pct = Math.round((e.loaded / e.total) * 100);
          bar.style.width = `${pct}%`;
          if (status) status.textContent = pct === 100 ? "Upload received. Unpacking your dataset…" : `Uploading… ${pct}%`;
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.responseText);
        else reject(xhr.responseText || xhr.statusText);
      };
      xhr.onerror = () => reject("Upload failed");
      xhr.send(fd);
    });
    screen.check();
    const uploaded = JSON.parse(response);
    dsSelectedName = uploaded.extracted_to?.split("/").pop();
    if (status) status.textContent = "Uploaded.";
    dsUploading = false;
    closeUploadModal();
    await loadDatasets();
    if (!screen.active) return;
  } catch (e) {
    if (!screen.active) return;
    let message = e.message || String(e);
    try { message = JSON.parse(message).detail || message; } catch {}
    if (status) status.textContent = `Upload failed: ${message}. Choose a ZIP to retry.`;
  } finally {
    if (!screen.active) return;
    dsUploading = false;
    if (input) input.disabled = false;
  }
}

window.uploadDataset = async function () {
  const screen = datasetsScreen;
  if (!screen?.active) return;
  const fileInput = document.getElementById("ds-zip");
  if (!fileInput || !fileInput.files || !fileInput.files.length) return;
  const file = fileInput.files[0];
  await uploadDatasetFile(file);
};

window.openUploadModal = function () {
  const modal = document.getElementById("ds-modal");
  if (modal) { modal.classList.add("show"); modal.showModal(); }
};

window.closeUploadModal = function (evt) {
  if (dsUploading) return;
  if (evt && evt.target && evt.target.id !== "ds-modal" && !evt.target.closest(".modal-close")) return;
  const modal = document.getElementById("ds-modal");
  if (modal) { modal.classList.remove("show"); modal.close(); }
  document.getElementById("ds-upload-open")?.focus();
  const status = document.getElementById("ds-upload-status");
  if (status) status.textContent = "";
  const inp = document.getElementById("ds-zip");
  if (inp) inp.value = "";
  const bar = document.getElementById("ds-upload-bar");
  if (bar) bar.style.width = "0%";
};

function tagpilotUrl(datasetName) {
  return `${window.location.origin}/tagpilot/?dataset=${encodeURIComponent(datasetName)}`;
}

function openTagpilotDataset(name, image = '', fromBuilder = false) {
  window.pendingTagDataset = name;
  window.pendingTagImage = image;
  window.pendingTagTrigger = window.firstLora?.current?.dataset === name ? window.firstLora.current.trigger_word : '';
  if (window.loadSection) window.loadSection("tagpilot");
  else window.location.href = tagpilotUrl(name);
}

function wireUpload() {
  const modal = document.getElementById("ds-modal");
  modal?.addEventListener("cancel", event => {
    event.preventDefault();
    closeUploadModal();
  });
  const input = document.getElementById("ds-zip");
  const dz = document.getElementById("ds-dropzone");
  if (input) {
    input.addEventListener("change", () => {
      if (input.files && input.files.length) uploadDatasetFile(input.files[0]);
    });
  }
  if (dz) {
    ["dragenter", "dragover"].forEach(ev => dz.addEventListener(ev, e => {
      e.preventDefault();
      dz.style.borderColor = "var(--accent)";
    }));
    ["dragleave", "drop"].forEach(ev => dz.addEventListener(ev, e => {
      e.preventDefault();
      dz.style.borderColor = "var(--border)";
    }));
    dz.addEventListener("drop", e => {
      const files = e.dataTransfer?.files;
      if (files && files.length) uploadDatasetFile(files[0]);
    });
  }
}

function openTrainingDataset(name) {
  window.lorasTrain({dataset: name});
}

function wireLibrary(screen) {
  const search = document.getElementById("ds-search");
  search?.addEventListener("input", () => { dsQuery = search.value; renderDatasets(); });
  document.getElementById("ds-new")?.addEventListener("click", openNewDataset);
  document.getElementById("dl-new-form")?.addEventListener("submit", createDataset);
  document.getElementById("dl-new-cancel")?.addEventListener("click", () => document.getElementById("dl-new")?.close());
  document.getElementById("dl-delete")?.addEventListener("close", () => { const opener = dsDel?.opener; dsDel = null; opener?.isConnected && opener.focus(); });
  const onDoc = event => { if (dsMenu && !event.target.closest?.(".lp-menuwrap")) { dsMenu = null; renderDatasets(); } };
  document.addEventListener("click", onDoc);
  screen.onCleanup(() => { document.removeEventListener("click", onDoc); const dialog = document.getElementById("dl-delete"); if (dialog?.open) dialog.close(); });
}

// Back and Forward inside the section: main.js calls this on a hash change.
window.datasetsRoute = () => applyDatasetsRoute();
window.openDatasetDelete = openDatasetDelete;
