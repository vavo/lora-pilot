// Models page: the delete dialog for a model or a file. Loaded before models.js.
// models.js calls window.modelsDelete(core) once. It reads models and modelScreen through core, never a copy.
window.modelsDelete = function (core) {
  const {$, shown, andList, lower, typeKey, isBaseFile, element, button, modelBytes, errorText, fetchUsage, focusAction, message, refresh} = core;
  let deleting = null;
  const ADVICE = { active_run: "Cancel it or wait.", comfy_job: "Wait for it to finish or cancel it in ComfyUI.", download: "Wait for the download to finish." };
  // What the delete dialog says: one object, so a test can read it without a page.
  function deletePlan(target, ctx) {
    const model = target.kind === "model" ? ctx.models.find(m => m.name === target.value) : null;
    const file = target.kind === "file" ? (ctx.usage?.files || []).find(f => f.path === target.value) || null : null;
    const item = ctx.usage ? (model ? ctx.usage.models?.[model.name] : file) || { users: [], blockers: [] } : null;
    const name = model ? shown(model) : file ? file.name : target.value;
    const size = model ? model.size_bytes : file?.size_bytes || 0;
    const users = [], notes = [];
    if (item) {
      const family = item.users.filter(u => u.kind === "family").map(u => u.label);
      if (family.length) users.push(`Required by ${andList(family)}`);
      const needed = item.users.filter(u => u.kind === "base_model").map(u => u.label);
      if (needed.length) users.push(`Needed by ${andList(needed)}`);
      item.users.filter(u => u.kind !== "family" && u.kind !== "base_model").forEach(u => users.push(
        u.kind === "feature" ? `Used for ${lower(u.label)}` :
        u.kind === "shared_file" ? `Another catalog entry uses the same file: ${u.label.replace(/^Same file as /, "")}` : u.label));
      if (!users.length && !item.blockers.length) notes.push("Nothing we know of uses this file.");
    } else notes.push("We could not check what uses this file. Delete it only if you are sure.");
    const bases = ctx.models.filter(m => m.installed && typeKey(m) === "base").length +
      (ctx.usage?.files || []).filter(isBaseFile).length;
    if ((model && typeKey(model) === "base" && model.installed || file && isBaseFile(file)) && bases === 1) notes.push("It is your only base model, so Generate will ask for one again.");
    const blockers = (item?.blockers || []).map(b => `${b.label} ${ADVICE[b.kind] || "Wait, then delete."}`);
    // The server refuses the delete when it cannot read the ComfyUI queue, so this is a blocker.
    if (ctx.usage && !ctx.usage.comfy_checked) blockers.push("ComfyUI queue could not be checked, so a running image job may use this file. Try again, or stop ComfyUI in Services, then delete.");
    return { title: `Delete "${name}"?`, name, size, users, blockers, notes, canDelete: !!(model || file) && !blockers.length };
  }
  // ---- Delete dialog ----
  function renderDelete() {
    const dialog = $("models-delete-dialog"), body = $("models-delete-body");
    if (!deleting) return;
    const plan = deletePlan({ kind: deleting.kind, value: deleting.value }, { models: core.models, usage: deleting.usage });
    const again = dialog.contains(document.activeElement) ? document.activeElement.dataset?.modelAction : null;
    $("models-delete-title").textContent = plan.title;
    const parts = [];
    if (deleting.checking) parts.push(element("p", "models-note", "Checking what uses this file…"));
    else {
      parts.push(element("p", "", deleting.kind === "model"
        ? `This frees ${modelBytes(plan.size)}. You can download it again later.`
        : `This frees ${modelBytes(plan.size)}. No catalog entry owns this file, so you cannot download it again from here.`));
      if (plan.blockers.length) {
        const warn = element("div", "models-warn");
        warn.setAttribute("role", "alert");
        warn.append(element("strong", "", "You cannot delete this yet"));
        plan.blockers.forEach(text => warn.append(element("p", "", text)));
        parts.push(warn);
      }
      if (plan.users.length) {
        const users = element("ul", "models-users");
        plan.users.forEach(text => users.append(element("li", "", text)));
        parts.push(element("h4", "", "What uses it"), users);
      }
      plan.notes.forEach(text => parts.push(element("p", "models-note", text)));
    }
    if (deleting.error) { const err = element("p", "models-error", deleting.error); err.setAttribute("role", "alert"); parts.push(err); }
    const actions = element("div", "models-dialog-actions");
    const cancel = button("Cancel", "close-delete", "", "btn");
    const go = button(deleting.busy ? "Deleting…" : deleting.kind === "model" ? "Delete model" : "Delete file", "confirm-delete", "", "btn danger");
    go.disabled = deleting.checking || deleting.busy || !plan.canDelete;
    actions.append(cancel, go);
    body.replaceChildren(...parts, actions);
    if (!dialog.open) dialog.showModal();
    // The body was rebuilt: put focus back on the same action, or on Cancel.
    (again && !go.disabled || again === "close-delete" ? Array.from(actions.children).find(b => b.dataset.modelAction === again) : null)?.focus();
  }
  async function openDelete(kind, value, from) {
    const screen = core.modelScreen;
    // The dialog reads usage on its own, so a page refresh cannot hand it old or empty usage.
    const current = deleting = { kind, value, checking: true, busy: false, error: "", usage: undefined, opener: { action: kind === "model" ? "delete" : "delete-file", value, inDrawer: !!from?.closest("#models-detail") } };
    renderDelete();
    const next = await fetchUsage(screen, "delete-usage");
    if (!screen.active || deleting !== current) return;
    current.usage = next === undefined ? null : next;
    current.checking = false;
    renderDelete();
    $("models-delete-body").querySelector("[data-model-action=close-delete]")?.focus();
  }
  function closeDelete() {
    const dialog = $("models-delete-dialog");
    if (dialog?.open) dialog.close();
  }
  function afterDeleteClosed() {
    const opener = deleting?.opener;
    deleting = null;
    if (!$("models-page")) return;
    if (!opener) { $("models-title").focus({ preventScroll: true }); return; }
    if (!focusAction(opener, opener.inDrawer)) $("models-title").focus({ preventScroll: true });
  }
  async function confirmDelete() {
    const screen = core.modelScreen, current = deleting;
    if (!current || current.busy || current.checking) return;
    current.busy = true; current.error = ""; renderDelete();
    const plan = deletePlan({ kind: current.kind, value: current.value }, { models: core.models, usage: current.usage });
    try {
      if (current.kind === "model") await screen.json(`/api/models/${encodeURIComponent(current.value)}/delete`, { method: "POST" });
      else await screen.json("/api/models/files/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: current.value }) });
    } catch (error) {
      if (!screen.active || deleting !== current) return;
      current.busy = false; current.error = errorText(error);
      renderDelete();
      const next = await fetchUsage(screen, "delete-usage");
      if (screen.active && deleting === current && next !== undefined) { current.usage = next; renderDelete(); }
      return;
    }
    if (!screen.active) return;
    current.opener = null;  // the row is gone: focus goes to the page title
    closeDelete();
    message(`Deleted ${plan.name}.`);
    await refresh();
  }
  return {deletePlan, openDelete, closeDelete, afterDeleteClosed, confirmDelete, get deleting() { return deleting; }, set deleting(value) { deleting = value; }};
};
