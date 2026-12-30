// LoRA page (v6): the photo grid of the Dataset stage, and the "My photos" dataset. Loaded before lora-page.js.
// lora-page.js calls window.loraPhotosStage(core) with its page state. It reads the page through core.P, never a copy.
// No secure-context API here: the page also runs over plain HTTP on a LAN address.
window.loraPhotosStage = function (core) {
  const {send, fill, dsLabel, previewUrl, F} = core;
  const cur = () => core.P;
  const MIN = core.F().PHOTO_MIN, LIMIT = 120, BATCH = 50;
  const ICON = {
    plus: '<path d="M12 5v14M5 12h14"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>', upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>', check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>', edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>', copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>'};
  const sizeBadge = (n, own) => n < MIN ? {tone: "warn", text: `Add ${MIN - n}+ more`} : n < 20 ? {tone: "", text: own ? "20–40 is best" : `${n} images · 20–40 is best`} : {tone: "ok", text: "Good size"};
  const enc = encodeURIComponent;

  // An empty dataset for a LoRA, named from the LoRA, linked to it. Returns {name, item}. A name in use gets _2, _3 …
  async function makeOwnDataset(page, item) {
    let taken = [];
    try { const list = await page.screen.json("/api/datasets"); if (Array.isArray(list)) taken = list.map(d => dsLabel(d.name)); } catch (error) { /* the server still refuses a name in use */ }
    let name = F().buildName(item, taken), made = null;
    for (let attempt = 0; ; attempt++) {
      try { made = await send(page.screen, "/api/datasets/create", "POST", {name}); break; }
      catch (error) {
        if (attempt < 3 && /already exists/i.test(page.sh.errorText(error))) { taken.push(name); name = F().buildName(item, taken); continue; }
        throw error;
      }
    }
    const dir = String(made?.path || "").split("/").filter(Boolean).pop() || `1_${name}`;
    const updated = await send(page.screen, `/api/lora-library/${item.id}`, "PATCH", {dataset: dir});
    return {name: dir, item: updated};
  }

  // The shared-dataset warning (v6): resolves "cancel", "copy" or "edit".
  function editChoice(name, others) {
    const {h, svg} = cur().sh;
    return new Promise(resolve => {
      const dialog = h("dialog", {class: "lp-dialog", "aria-label": "Edit dataset"});
      let open = true, unlink = null;
      const done = value => { if (!open) return; open = false; unlink?.(); dialog.close(); dialog.remove(); resolve(value); };
      unlink = cur().screen.onCleanup(() => done("cancel"));
      dialog.addEventListener("cancel", event => { event.preventDefault(); done("cancel"); });
      const who = window.loraFlowLogic.usedText(window.loraFlowLogic.usedParts(others));
      dialog.append(h("h3", {text: `Edit “${dsLabel(name)}”?`}),
        who ? h("p", {class: "lp-note"}, "This dataset is also used by ", h("strong", {text: who}), ". Changes show up there too the next time it trains. LoRAs that are already trained keep their snapshot.")
          : h("p", {class: "lp-note", text: "We could not tell if other LoRAs use this dataset. If they do, changes show up there too the next time it trains."}),
        h("div", {class: "lp-dialog-actions"}, h("button", {type: "button", class: "btn", text: "Cancel", on: {click: () => done("cancel")}}),
          h("button", {type: "button", class: "btn", on: {click: () => done("copy")}}, svg(ICON.copy), h("span", {text: "Duplicate it first"})),
          h("button", {type: "button", class: "btn primary", text: "Edit anyway", on: {click: () => done("edit")}})));
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  // The photos of one dataset. o: {dataset, edit, onChange, switchTo(name)}. One view per dataset name.
  // A host with no LoRA (the dataset page) also passes: next(step) the href of a step, open(step) a click on it (true when it handled it), changed() after an add or remove,
  // key() what its counts look like, mode "done" to start in the done grid, trainText the label of the last step. The LoRA page passes none of them.
  function photosView(o) {
    const page = cur(), name = o.dataset, loraId = page.item.id, {h, svg, plural} = page.sh;
    const nextHref = step => o.next ? o.next(step) : F().routeHash(loraId, step);
    const nextLink = (step, text, cls = "btn primary") => h("a", {class: cls, href: nextHref(step), text, on: o.open ? {click: event => { if (o.open(step)) event.preventDefault(); }} : {}});
    const changed = () => (o.changed ? o.changed() : core.refresh()).catch(() => {});
    const keyOf = () => o.key ? o.key() : `${F().captionsDone(page.item)}:${F().uncaptioned(page.item)}`;
    const S = {images: null, used: null, usedError: "", mode: "", error: "", seq: 0, adding: false, removing: new Set(), editing: null, busy: "", actionError: "", waitNote: "", rejected: [], showAll: false, key: "", drag: false};
    let dead = false;
    const live = () => !dead && cur() === page && page.screen.active && page.item.id === loraId;
    const base = `/api/datasets/${enc(name)}/images`;
    const el = h("div", {class: "lw-photos"});
    const input = h("input", {type: "file", accept: "image/*", multiple: "", hidden: true, class: "lw-file", id: "lw-photo-input", "aria-label": "Choose photos", on: {change: () => { const files = [...(input.files || [])]; input.value = ""; upload(files); }}});
    const others = () => (S.used || []).filter(u => u && u.id !== loraId);
    const count = () => (S.images || []).length;
    const working = () => S.adding || S.removing.size > 0 || !!S.busy;
    // A photo, upload or remove asked for while another one runs is not dropped without a word.
    // A note while work runs; draw() drops it once the work is over.
    function waitNote() { S.waitNote = S.adding ? "Wait for the upload to finish." : S.busy ? "Wait for the copy to finish." : "Wait for the removal to finish."; draw(); }

    async function load() {
      const seq = ++S.seq;
      S.error = ""; draw();
      try {
        const [list, all] = await Promise.all([page.screen.json(base), page.screen.json("/api/datasets")]);
        if (!live() || seq !== S.seq) return;
        if (!Array.isArray(list?.images) || !list.images.every(x => x && typeof x === "object" && typeof x.file === "string" && x.file)) throw new Error("The answer has no photo list.");
        if (!Array.isArray(all)) throw new Error("The dataset list is incomplete.");
        // Who else uses this dataset decides if Edit asks first: an unknown answer is an error, never "not shared".
        const entry = all.find(d => d && d.name === name);
        S.images = list.images; S.used = Array.isArray(entry?.used_by) ? entry.used_by : null;
        S.usedError = S.used ? "" : "The dataset list did not say who else uses this dataset.";
        if (!S.mode) S.mode = o.mode ? o.mode : o.edit || (S.used && others().length === 0 && S.images.length < MIN) ? "photos" : "done";
      } catch (error) { if (!live() || seq !== S.seq) return; S.error = page.sh.errorText(error); if (S.images && S.usedError) S.usedError = `It did not load again. ${S.error}`; }
      draw();
    }
    async function upload(files) {
      if (!files.length || !S.images || S.mode !== "photos") return;
      if (working()) { waitNote(); return; }
      S.adding = true; S.actionError = ""; S.rejected = []; draw();
      const rejected = [];
      let added = 0;
      try {
        for (let i = 0; i < files.length; i += BATCH) {
          const body = new FormData();
          for (const file of files.slice(i, i + BATCH)) body.append("files", file);
          const out = await page.screen.json(base, {method: "POST", body});
          if (!live()) return;
          if (!Array.isArray(out?.added) || !Array.isArray(out?.rejected)) throw new Error("The answer did not say which photos were added.");
          const have = new Set(S.images.map(x => x.file));
          const fresh = out.added.filter(x => x && typeof x.file === "string" && x.file && !have.has(x.file)).map(x => ({file: x.file, captioned: false, size_bytes: 0}));
          S.images = [...S.images, ...fresh].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
          added += fresh.length;
          rejected.push(...out.rejected);
        }
      } catch (error) { if (!live()) return; S.actionError = `Not every photo was added. ${page.sh.errorText(error)}`; }
      S.adding = false; S.rejected = rejected; draw();
      if (added) changed();
    }
    async function remove(file) {
      if (S.removing.has(file)) return;
      // A photo never leaves a dataset while it is copied: "Duplicate it first" copies the dataset as it is.
      if (S.adding || S.busy) { waitNote(); return; }
      // Outside edit mode a photo leaves at once, shared or not. Only an unknown use (S.used null) asks first, as Edit dataset does.
      if (S.mode !== "photos" && !S.used) {
        await edit();
        if (!live() || S.mode !== "photos" || S.removing.has(file)) return;
      }
      S.removing.add(file); S.actionError = ""; draw();
      try {
        await page.screen.json(`${base}?file=${enc(file)}`, {method: "DELETE"});
        if (!live()) return;
        const at = S.images.findIndex(x => x.file === file);
        S.images = S.images.filter(x => x.file !== file);
        S.removing.delete(file);
        // Focus moves to the next photo's remove button, else the one before it, else the add tile.
        draw(S.images[at] ? `lw-rm-${at}` : S.images[at - 1] ? `lw-rm-${at - 1}` : "lw-edit");
        changed();
      } catch (error) { if (!live()) return; S.removing.delete(file); S.actionError = `“${file}” was not removed. ${page.sh.errorText(error)}`; draw(); }
    }
    // One choice dialog at a time: a second click while it is open waits for the same answer.
    function edit() { return S.editing || (S.editing = editNow().finally(() => { S.editing = null; })); }
    async function editNow() {
      if (S.busy) return;
      const others_ = others();
      if (others_.length || !S.used) {
        const choice = await editChoice(name, others_);
        if (!live()) return;
        if (choice === "cancel") { draw("lw-edit"); return; }
        if (choice === "copy") {
          S.busy = "copy"; S.actionError = ""; draw();
          let copy;
          try {
            copy = await send(page.screen, `/api/datasets/${enc(name)}/duplicate`, "POST", {});
            if (!live()) return;
            if (typeof copy?.name !== "string" || !copy.name) throw new Error("The copy has no name.");
          } catch (error) { if (!live()) return; S.busy = ""; S.actionError = `The dataset was not copied. ${page.sh.errorText(error)}`; draw("lw-edit"); return; }
          try { await o.switchTo(copy.name); }
          catch (error) { if (!live()) return; S.busy = ""; S.actionError = `The copy “${dsLabel(copy.name)}” was made, but this LoRA was not switched to it. ${page.sh.errorText(error)}`; draw("lw-edit"); }
          return;
        }
      }
      S.mode = "photos"; draw("lw-add");
    }

    function badge(n) { const b = sizeBadge(n, !!o.next); return h("span", {class: `lp-status ${b.tone}`.trim(), text: b.text}); }
    function notices() {
      return [S.usedError ? h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "Could not tell if other LoRAs use this dataset."}), h("p", {text: `${S.usedError} Edit asks first until it loads.`}),
          h("button", {type: "button", class: "btn", id: "lw-photos-retry", text: "Try again", on: {click: load}})) : null,
        S.actionError ? h("p", {class: "lp-err", role: "alert", text: S.actionError}) : null,
        S.waitNote ? h("p", {class: "lp-note", role: "status", text: S.waitNote}) : null,
        S.rejected.length ? h("div", {class: "lp-box lp-box-warn", role: "status"}, h("strong", {text: `${plural(S.rejected.length, "file was", "files were")} not added.`}),
          h("ul", {}, S.rejected.map(r => h("li", {text: `${r.name || "A file"}: ${r.reason || "Not accepted."}`}))),
          h("button", {type: "button", class: "btn lp-quiet", text: "Dismiss", on: {click: () => { S.rejected = []; draw("lw-add"); }}})) : null];
    }
    function tile(x, i, photos) {
      const rm = h("button", {type: "button", class: "lw-x", id: `lw-rm-${i}`, "data-file": photos ? x.file : null, "aria-label": `Remove photo ${i + 1}`, "aria-disabled": S.removing.has(x.file) ? "true" : null, on: {click: () => remove(x.file)}}, svg(ICON.x));
      return h("div", {class: `lw-tile${S.removing.has(x.file) ? " is-out" : ""}`, id: `lw-tile-${i}`, tabindex: photos ? null : "-1", "data-file": x.file, title: x.file},
        h("div", {class: "lw-im"}, h("img", {src: previewUrl(name, x.file), alt: `Photo ${i + 1}`, loading: "lazy"}), !photos && x.captioned ? h("span", {class: "tk", title: "Captioned"}, svg(ICON.check)) : null, rm),
        h("div", {class: "lw-cap"}, h("span", {class: "lw-cap-n", text: String(i + 1)})));
    }
    function line() {
      const parts = window.loraFlowLogic.usedParts(others());
      // The dataset page shows the name and who uses it in its head: its line keeps only the actions.
      return h("div", {class: "lw-libq"}, o.next ? null : svg(ICON.db), o.next ? null : h("strong", {text: dsLabel(name), title: dsLabel(name)}),
        parts.length && !o.next ? h("span", {}, "· also used by ", parts.map(p => typeof p === "string" ? p : h("a", {href: `#loras/${p.id}`, text: p.name}))) : null,
        h("span", {class: "lw-sp"}),
        o.onChange ? h("button", {type: "button", class: "btn lp-quiet", text: "Change dataset", on: {click: o.onChange}}) : null,
        S.mode === "done" ? h("button", {type: "button", class: "btn lp-quiet", id: "lw-edit", "aria-disabled": S.busy ? "true" : null, on: {click: edit}}, svg(ICON.edit), h("span", {text: S.busy ? "Copying…" : "Edit dataset"})) : null);
    }
    function body() {
      if (!S.images) {
        return S.error ? h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "Your photos did not load."}), h("p", {text: S.error}), h("p", {class: "lw-faint", text: "The photos may still be there. Try again."}),
          h("button", {type: "button", class: "btn", id: "lw-photos-retry", text: "Try again", on: {click: load}})) : h("p", {class: "lp-note", role: "status", text: "Loading photos…"});
      }
      const n = count(), photos = S.mode === "photos", shown = S.showAll ? S.images : S.images.slice(0, LIMIT);
      let head;
      if (photos) {
        const cont = n < MIN ? h("button", {type: "button", class: "btn primary", disabled: true, text: `Need ${MIN - n} more`}) : nextLink("captions", `Continue: caption ${n}`);
        head = h("div", {class: "lw-shead"}, h("span", {class: `lp-status ${n < MIN ? "warn" : "ok"}`, text: plural(n, "photo", "photos")}), badge(n), h("span", {class: "lw-sp"}),
          n > 0 && (o.edit || n >= MIN) ? h("button", {type: "button", class: "btn lp-quiet", text: "Done", on: {click: () => { S.mode = "done"; draw("lw-edit"); }}}) : null,
          h("button", {type: "button", class: "btn", id: "lw-add", "aria-disabled": working() ? "true" : null, on: {click: () => { if (working()) waitNote(); else input.click(); }}}, svg(ICON.upload), h("span", {text: S.adding ? "Adding…" : "Add photos"})), cont);
      } else {
        // The counts come from the photos on screen, not from the LoRA's older dataset_info.
        const un = S.images.filter(x => !x.captioned).length, done = n > 0 && un === 0;
        // On the LoRA page, Captions and Runs stay locked below 10 images. The way on is to add photos, never a link that loops back.
        const few = !o.next && n > 0 && n < MIN && !F().hadRuns(page.item);
        const more = h("button", {type: "button", class: "btn primary", id: "lw-add-more", text: `Add ${MIN - n} more`, on: {click: edit}});
        // The dataset page shows the counts and "Use in a new LoRA" in its head: the grid repeats neither.
        const own = !!o.next;
        head = h("div", {class: "lw-shead"}, own && n ? null : h("span", {class: `lp-status ${n ? "ok" : "warn"}`, text: n ? `${n} kept` : "No photos"}), badge(n), h("span", {class: "lw-sp"}),
          few ? more : n && !(own && done) ? nextLink(done ? "train" : "captions", done ? o.trainText || "Go to Runs" : `Caption ${plural(un, "image", "images")}`) : null);
      }
      const tiles = shown.map((x, i) => tile(x, i, photos));
      if (photos) tiles.push(h("button", {type: "button", class: "lw-tile q lw-addt", id: "lw-add-tile", "aria-label": "Add photos", "aria-disabled": working() ? "true" : null, on: {click: () => { if (working()) waitNote(); else input.click(); }}},
        h("span", {class: "lw-im"}, svg(ICON.plus)), h("span", {class: "lw-cap"}, h("span", {class: "lw-cap-n", text: "Drop or browse"}))));
      const grid = h("div", {class: `lw-bgrid lw-pgrid${S.drag ? " is-drag" : ""}`, role: "list", "aria-label": "Photos", "aria-busy": working() ? "true" : null, on: photos ? {
        dragover: e => { e.preventDefault(); if (!S.drag) { S.drag = true; grid.classList.add("is-drag"); } },
        dragleave: () => { S.drag = false; grid.classList.remove("is-drag"); },
        drop: e => { e.preventDefault(); S.drag = false; grid.classList.remove("is-drag"); upload([...(e.dataTransfer?.files || [])]); }} : {}}, tiles);
      return h("div", {}, head, notices(), n || photos ? grid : h("p", {class: "lp-note", text: "This dataset has no images."}),
        S.images.length > shown.length ? h("button", {type: "button", class: "btn lw-showall", id: "lw-showall", text: `Show all ${n}`, on: {click: () => { S.showAll = true; draw(S.mode === "photos" ? `lw-rm-${LIMIT}` : `lw-tile-${LIMIT}`); }}}) : null,
        photos && n === 0 ? h("p", {class: "lw-drop", text: "Drop photos here, or use Add photos. 20–40 photos of one subject work best (10 at least)."}) : null,
        line());
    }
    function draw(focusId) {
      const spot = el.contains(document.activeElement) ? document.activeElement.id : "";
      S.key = keyOf();
      if (!working()) S.waitNote = "";
      fill(el, input, body());
      const want = focusId || spot, target = want ? document.getElementById(want) || (focusId ? document.getElementById("lw-add-tile") || document.getElementById("lw-edit") : null) : null;
      target?.focus({preventScroll: true});
    }
    draw();
    return {el, name, start: load, stop: () => { dead = true; }, pick: () => { if (S.images && S.mode === "photos" && !working()) input.click(); },
      update: () => { if (S.images && S.key !== keyOf()) draw(); }};
  }
  return {photosView, makeOwnDataset};
};
