// Models page: the workflow install dialog (#models-install-dialog). Loaded before models.js.
// models.js calls window.modelsInstall(core) once. It reads modelScreen, workflows and jobs through core, never a copy.
window.modelsInstall = function (core) {
  const {$, element, button, badge, link, modelBytes, families, setTab, message} = core;
  let reviewPlan = null, reviewOptional = [], installing = false;
  async function reviewInstallation(workflowId) {
    if (installing) return;
    const screen = core.modelScreen.latest("review");
    reviewPlan = null;
    const dialog = $("models-install-dialog"), body = $("models-install-body");
    if (!dialog.open) dialog.showModal();
    body.replaceChildren(element("p", "models-note", "Checking source access, file sizes and available storage…"));
    try {
      const plan = await screen.json(`/api/models/workflows/${encodeURIComponent(workflowId)}/plan`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optional: reviewOptional }),
      });
      if (!screen.active || !dialog.open) return;
      reviewPlan = plan;
      const workflow = core.workflows.find(w => w.id === workflowId);
      body.replaceChildren(element("h4", "", `${families().find(f => f.id === workflow.family).title} · ${plan.title}`));
      workflow.files.filter(f => f.optional).forEach(file => {
        const label = element("label", "models-optional-choice");
        const input = element("input"); input.type = "checkbox"; input.checked = reviewOptional.includes(file.name);
        input.onchange = () => { reviewOptional = input.checked ? [file.name] : []; reviewInstallation(workflowId); };
        label.append(input, document.createTextNode("Include optional prompt enhancer")); body.append(label);
      });
      body.append(element("p", "models-note", `${plan.installed_count} installed files reused · Up to ${modelBytes(plan.download_bytes)} to download`));
      plan.disks.forEach(d => body.append(element("p", "models-note", `${modelBytes(d.free_bytes)} free · ${modelBytes(d.required_bytes)} additional space required on ${d.path}`)));
      plan.files.forEach(file => {
        const row = element("div", "models-plan-file");
        row.append(element("strong", "", file.name), badge(file.state === "installed" ? "Installed · reuse" : file.error ? "Check failed" : "Download", file.state === "installed" ? "installed" : "missing"));
        row.append(element("p", "models-note", `${file.optional ? "Optional" : "Required"} · ${modelBytes(file.size_bytes || 0)} · ${file.state === "installed" ? "Local file found" : file.access || "Access unverified"}`));
        row.append(element("code", "models-path", file.path), link("View source / license", file.url.replace("/resolve/main/", "/blob/main/")));
        if (file.legacy_path) row.append(element("p", "models-note", "An older local copy will be verified and reused if it matches. It will be preserved."));
        if (file.error) row.append(element("p", "models-error", file.error));
        body.append(row);
      });
      plan.errors.filter(error => error.startsWith("Insufficient")).forEach(error => body.append(element("p", "models-error", error)));
      body.append(element("p", "models-note", `Hugging Face token: ${plan.token_configured ? "configured" : "not configured"}. Each missing file must pass source access checks.`), button("Access settings", "settings", "", "models-text-button"));
      const start = button(plan.download_bytes ? "Download missing files" : plan.can_install ? "All files installed" : "Resolve installation checks", "install-workflow", workflowId, "btn primary models-review");
      start.disabled = !plan.can_install || !plan.download_bytes;
      body.append(start, button("Recheck installation", "recheck-workflow", workflowId, "models-text-button"));
    } catch (error) {
      if (!screen.active) return;
      if (!screen.active || !dialog.open) return;
      body.replaceChildren(element("p", "models-error", `Could not review installation: ${error.message || error}`), button("Retry checks", "recheck-workflow", workflowId));
    }
  }
  async function installWorkflow(control) {
    if (!reviewPlan?.can_install || installing) return;
    installing = true;
    const screen = core.modelScreen;
    const plan = reviewPlan, optional = [...reviewOptional];
    $("models-install-body").querySelectorAll("button,input").forEach(node => { node.disabled = true; });
    control.disabled = true; control.textContent = "Checking and starting…";
    try {
      const result = await screen.json(`/api/models/workflows/${encodeURIComponent(plan.workflow_id)}/install`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optional, plan_id: plan.plan_id }),
      });
      if (!screen.active) return;
      core.jobs = core.jobs.filter(j => !result.jobs.some(next => next.name === j.name)).concat(result.jobs);
      $("models-install-dialog").close();
      setTab("installed"); message(result.jobs.length ? "Missing files queued. Existing downloads are reused." : "All workflow files are already installed.");
    } catch (error) {
      if (!screen.active) return;
      if (!screen.active) return;
      $("models-install-body").querySelectorAll("button,input").forEach(node => { node.disabled = false; });
      control.disabled = true;
      control.textContent = "Review required";
      $("models-install-body").append(element("p", "models-error", `Could not start: ${error.message || error}. Recheck installation to retry.`));
    } finally { if (screen.active) installing = false; }
  }
  return {reviewInstallation, installWorkflow, get installing() { return installing; }, set installing(value) { installing = value; }, get reviewOptional() { return reviewOptional; }, set reviewOptional(value) { reviewOptional = value; }};
};
