let servicesScreen = null;
const serviceVersions = {};
const serviceUpdatePollers = {};

window.initServices = async function (screen = window.createScreenLifecycle()) {
  servicesScreen = screen;
  servicesData = [];
  for (const cache of [serviceVersions, serviceUpdateStatuses]) Object.keys(cache).forEach(key => delete cache[key]);
  serviceActions.clear();
  serviceAutostartPending.clear();
  serviceLogOpen.clear();
  pendingServiceFocus = null;
  screen.onCleanup(() => {
    for (const name of Object.keys(serviceUpdatePollers)) stopServiceUpdatePolling(name);
  });
  await loadServices();
};

let servicesData = [];
const serviceUpdateStatuses = {};
const serviceActions = new Set();
const serviceAutostartPending = new Set();
const serviceLogOpen = new Map();
let pendingServiceFocus = null;

const SERVICE_GROUPS = [
  { key: "training", cls: "cat-train", title: "Training", text: "Tools that teach a model your subject from your images.", icon: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>' },
  { key: "inference", cls: "cat-infer", title: "Inference", text: "Tools that make images from a prompt.", icon: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>' },
  { key: "tools", cls: "cat-tool", title: "Tools", text: "Helpers for your files and code.", icon: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>' },
  { key: "optional", cls: "cat-tool", title: "Optional", text: "Extra tools you can leave alone. VS Code installs on demand into your workspace.", icon: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>' },
];
const OPTIONAL_SERVICES = new Set(["code-server", "copilot", "invoke"]);
const serviceGroupOf = svc => SERVICE_GROUPS.find(group => group.key === (OPTIONAL_SERVICES.has(svc.name) ? "optional" : svc.definition?.category));
const SERVICE_ICONS = {
  start: '<polygon points="5 3 19 12 5 21 5 3"/>',
  restart: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  stop: '<rect x="4" y="4" width="16" height="16" rx="2"/>',
  open: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  tensorboard: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
};
function serviceIconButton(kind, label, attrs = "") {
  return `<button class="btn icon" type="button" aria-label="${label}" title="${label}" ${attrs}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SERVICE_ICONS[kind]}</svg></button>`;
}
const SERVICE_TIPS = {
  controlpilot: "This panel itself. It is always on, because stopping it would lock you out.",
  kohya: "A LoRA trainer with all its settings visible. Guided training in LoRA Pilot uses it for you, so you only open this to tune things by hand.",
  "ai-toolkit": "A second trainer. Pick it when you want to train a Flux or other newer model that Kohya handles less well.",
  diffpipe: "A trainer for very large models, including video. You rarely need it for a first LoRA.",
  comfy: "The engine behind Generate and LoRA tests. Open it to build your own node graphs.",
  invoke: "A different image generator with a canvas for painting over and fixing parts of a picture.",
  jupyter: "A file browser, terminal and notebooks on your box. Useful for moving files or running a script.",
  "code-server": "VS Code in your browser, to edit captions, configs and scripts right on the box.",
  copilot: "An AI helper in a sidebar that can answer questions about your box. Needs a GitHub token.",
};
const SERVICE_VERSION_TIP = "The version of this tool installed on your box. Updating downloads the new one and restarts the tool. Your files and settings stay.";
const SERVICE_AUTOSTART_TIP = "When on, this tool starts by itself whenever the pod or computer restarts. Leave it off for tools you rarely use: they hold memory while they run.";

function serviceEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function serviceInfo(svc) {
  return svc.definition || { label: svc.display || svc.name, role: "Workspace service", description: "Manage this workspace service." };
}

function stateBadge(svc) {
  if (svc.installed === false) return { cls: "stopped", raw: "NOT_INSTALLED", label: "Not installed" };
  const raw = (svc.state_raw || "UNKNOWN").toUpperCase();
  const cls = raw === "RUNNING" ? "running" : ["STARTING", "STOPPING"].includes(raw) ? "starting" : ["FATAL", "BACKOFF"].includes(raw) ? "error" : "stopped";
  const label = raw === "FATAL" || raw === "BACKOFF" ? "Error" : raw.charAt(0) + raw.slice(1).toLowerCase();
  return { cls, raw, label };
}

function serviceTip(id, label, text) {
  return `<span class="tipw"><button type="button" class="tip" aria-label="About ${serviceEscape(label)}" aria-describedby="${id}"></button><span class="tipp" id="${id}" role="tooltip">${serviceEscape(text)}</span></span>`;
}

function serviceRowHTML(svc, group) {
  const info = serviceInfo(svc), badge = stateBadge(svc), domId = serviceDomId(svc.name);
  const running = badge.raw === "RUNNING", starting = badge.raw === "STARTING", stopping = badge.raw === "STOPPING", error = badge.cls === "error";
  const missing = svc.installed === false;
  const busy = serviceActions.has(svc.name);
  const installing = serviceUpdateStatuses[svc.name]?.state === "running";
  const url = running ? serviceUrl(svc.name) : null;
  const tbSource = serviceTensorBoardSource(svc.name);
  const tip = serviceTip(`tip-${domId}`, info.label, SERVICE_TIPS[svc.name] || info.description || info.role);
  const state = `<span class="svc-state ${badge.cls}">${starting ? "Starting…" : stopping ? "Stopping…" : serviceEscape(badge.label)}</span>`;
  if (!group) {
    const port = servicePortLabel(svc.name);
    return `<div class="svc" data-service="${serviceEscape(svc.name)}"><div><div class="svc-name"><strong>${serviceEscape(info.label)}</strong>${tip}${state}</div><p class="svc-desc">This panel. It can't be stopped from here.</p></div><div class="svc-actions">${port ? `<span class="svc-desc">Port ${serviceEscape(port.slice(1))}</span>` : ""}</div></div>`;
  }
  const desc = missing ? "Optional download, about 235 MB. It stays in your workspace. Installing does not start the editor." : info.description;
  const buttons = [];
  if (missing && info.capabilities?.install) buttons.push(`<button class="btn primary" type="button" id="svc-install-${domId}" data-install ${installing ? "disabled" : ""}>${installing ? "Installing…" : "Install VS Code"}</button>`);
  if (!missing && !running && !starting && !stopping && !error) buttons.push(serviceIconButton("start", "Start", `data-action="start" ${busy ? "disabled" : ""}`));
  if (running || error) buttons.push(serviceIconButton("restart", "Restart", `data-action="restart" ${busy ? "disabled" : ""}`));
  if (running || starting) buttons.push(serviceIconButton("stop", "Stop", `data-action="stop" ${busy ? "disabled" : ""}`));
  if (url) buttons.push(`<a class="btn icon" href="${serviceEscape(url)}" target="_blank" rel="noopener noreferrer" aria-label="Open full tool" title="Open full tool"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SERVICE_ICONS.open}</svg></a>`);
  if (tbSource) buttons.push(serviceIconButton("tensorboard", "Open TensorBoard", "data-tensorboard"));
  const autoOff = missing || typeof svc.autostart !== "boolean" || serviceAutostartPending.has(svc.name);
  const name = url ? `<a class="svc-open" href="${serviceEscape(url)}" target="_blank" rel="noopener"><strong>${serviceEscape(info.label)}</strong></a>` : `<strong>${serviceEscape(info.label)}</strong>`;
  return `<div class="svc ${group.cls}${error ? " is-err" : ""}" data-service="${serviceEscape(svc.name)}">
    <div><div class="svc-name"><span class="cico" title="${group.title}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${group.icon}</svg></span>${name}${tip}${state}</div>
      <p class="svc-desc">${serviceEscape(desc)}</p>${error ? '<p class="svc-err">Stopped with an error. Restart usually fixes it. The log says why.</p>' : ""}
      ${tbSource ? `<span class="svc-tb-status" id="svc-tensorboard-status-${domId}"></span>` : ""}</div>
    <div class="svc-actions">${buttons.join("")}</div>
    ${missing ? "" : `<div class="svc-meta"><div class="svc-ver"><span class="svc-vl">Version${serviceTip(`tip-ver-${domId}`, "Version", SERVICE_VERSION_TIP)}</span><span id="svc-version-${domId}">Checking…</span><span class="svc-desc" id="svc-detail-${domId}"></span><span class="svc-pill is-hidden" id="svc-available-${domId}"></span><button class="btn is-hidden" id="svc-update-${domId}" type="button" data-update>Update</button></div>
      <div class="svc-auto"><label for="svc-autostart-${domId}">Start after reboot</label>${serviceTip(`tip-auto-${domId}`, "Start after reboot", SERVICE_AUTOSTART_TIP)}<input id="svc-autostart-${domId}" class="svc-switch" type="checkbox" role="switch" ${svc.autostart === true ? "checked" : ""} ${autoOff ? "disabled" : ""}></div></div>`}
    <p class="svc-ustatus is-hidden" id="svc-update-status-${domId}" role="status"></p>
    ${missing ? "" : `<details class="svc-log" data-log><summary>Log</summary><div class="svc-log-body"><pre class="svc-log-pre mono" id="svc-log-preview-${domId}">Loading log…</pre><button class="svc-link" type="button" data-fulllog>Open the full log</button></div></details>`}
  </div>`;
}

function updateServiceCount() {
  const el = document.getElementById("svc-count");
  if (!el) return;
  const n = Object.values(serviceVersions).filter(info => info && info.update_supported && info.update_available).length;
  el.textContent = `${n} update${n === 1 ? "" : "s"} available`;
  el.classList.toggle("is-hidden", n === 0);
}

function renderServices() {
  const root = document.getElementById("svc-groups");
  if (!root) return;
  const focused = document.activeElement?.closest?.("[data-service]") && document.activeElement.closest("button[data-action], button[data-tensorboard]");
  if (focused) pendingServiceFocus = [focused.closest("[data-service]").dataset.service, focused.dataset.action ? `[data-action="${focused.dataset.action}"]` : "[data-tensorboard]"];
  const panel = servicesData.find(svc => !svc.definition?.category);
  const sections = SERVICE_GROUPS.map(group => {
    const rows = servicesData.filter(svc => serviceGroupOf(svc) === group);
    if (!rows.length) return "";
    return `<div class="svc-sec ${group.cls}"><h2><span class="cico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${group.icon}</svg></span>${group.title}${serviceTip(`tip-group-${group.key}`, group.title, group.text)}</h2></div><div class="svc-card">${rows.map(svc => serviceRowHTML(svc, group)).join("")}</div>`;
  }).join("");
  root.innerHTML = `${panel ? `<div class="svc-card">${serviceRowHTML(panel, null)}</div>` : ""}${sections}`;
  root.querySelectorAll("[data-service]").forEach(row => {
    const name = row.dataset.service;
    row.querySelectorAll("[data-action]").forEach(button => button.onclick = () => serviceAction(name, button.dataset.action));
    const install = row.querySelector("[data-install]");
    if (install) install.onclick = () => startServiceInstall(name);
    const update = row.querySelector("[data-update]");
    if (update) update.onclick = () => startServiceUpdate(name);
    const toggle = row.querySelector(".svc-switch");
    if (toggle) toggle.onchange = event => toggleServiceAutostart(name, event.target);
    const tb = row.querySelector("[data-tensorboard]");
    if (tb) { tb.onclick = () => openServiceTensorBoard(name) }
    const full = row.querySelector("[data-fulllog]");
    if (full) full.onclick = () => viewServiceLog(name);
    const log = row.querySelector("details[data-log]");
    if (log) {
      const svc = servicesData.find(item => item.name === name);
      // A log the user opened or closed keeps that state; an error row opens its log once.
      if (serviceLogOpen.get(name) ?? stateBadge(svc).cls === "error") log.open = true;
      log.ontoggle = () => { serviceLogOpen.set(name, log.open); if (log.open) loadServiceLogPreview(name, servicesScreen.latest(`log:${name}`)); };
      if (log.open) loadServiceLogPreview(name, servicesScreen.latest(`log:${name}`));
    }
  });
  servicesData.forEach(svc => {
    if (Object.hasOwn(serviceVersions, svc.name)) renderServiceVersion(svc.name, serviceVersions[svc.name]);
    if (serviceUpdateStatuses[svc.name]) renderServiceUpdateStatus(svc.name, serviceUpdateStatuses[svc.name]);
  });
  updateServiceCount();
  if (pendingServiceFocus) {
    // The busy render disables the button, so keep the key until the action ends and the button is enabled again.
    const [name, selector] = pendingServiceFocus;
    const target = root.querySelector?.(`[data-service="${CSS.escape(name)}"] ${selector}`);
    if (target && !target.disabled) { target.focus(); pendingServiceFocus = null; }
    else if (!serviceActions.has(name)) pendingServiceFocus = null;
  }
}

async function loadServiceLogPreview(name, scope) {
  const preview = document.getElementById(`svc-log-preview-${serviceDomId(name)}`);
  if (!preview) return;
  try {
    const result = await scope.json(`/api/services/${encodeURIComponent(name)}/log?lines=40`);
    preview.textContent = result.log || "No log output yet.";
  } catch (error) {
    if (scope.active) preview.textContent = /Log not found/.test(error.message || "") ? "No log output yet." : "Log unavailable. Close and open it to retry.";
  }
}

function servicePortLabel(name) {
  const port = window.serviceDefinitions?.[name]?.port;
  return port ? `:${port}` : "";
}

function serviceTensorBoardSource(name) {
  return window.serviceDefinitions?.[name]?.capabilities?.tensorboard || "";
}

function serviceDisplayLabel(name) {
  const info = window.serviceDefinitions?.[name];
  return info?.capabilities?.tensorboard_label || info?.label || name;
}

function serviceDomId(name) {
  return String(name || "").replace(/[^a-zA-Z0-9_-]/g, "-");
}

function renderServiceVersion(name, info) {
  const domId = serviceDomId(name);
  const versionEl = document.getElementById(`svc-version-${domId}`);
  const buttonEl = document.getElementById(`svc-update-${domId}`);
  const pillEl = document.getElementById(`svc-available-${domId}`);
  const detailEl = document.getElementById(`svc-detail-${domId}`);
  const canUpdate = !!(info && info.update_supported && info.update_available);
  updateServiceCount();
  if (!versionEl || info === undefined) return;
  versionEl.textContent = info?.installed || "Version unknown";
  if (info?.commit) versionEl.title = `Commit ${info.commit}`; else versionEl.removeAttribute?.("title");
  versionEl.classList.toggle("mono", !!info?.installed);
  if (detailEl) detailEl.textContent = !canUpdate && info?.detail ? `· ${info.detail}` : "";
  if (pillEl) {
    pillEl.textContent = canUpdate ? `Update available: ${info.latest || "newer version"}` : "";
    pillEl.classList.toggle("is-hidden", !canUpdate);
  }
  if (!buttonEl) return;
  if (canUpdate) {
    buttonEl.textContent = `Update to ${info.latest || "latest"}`;
    buttonEl.classList.remove("is-hidden");
    buttonEl.disabled = serviceUpdateStatuses[name]?.state === "running";
  } else {
    buttonEl.classList.add("is-hidden");
    buttonEl.disabled = false;
  }
}

function renderServiceUpdateStatus(name, status) {
  if (status) serviceUpdateStatuses[name] = status;
  const installation = status?.operation === "install";
  const installButton = document.getElementById(`svc-install-${serviceDomId(name)}`);
  if (installButton && status) {
    installButton.disabled = status.state === "running";
    installButton.textContent = status.state === "running" ? "Installing…" : status.state === "error" ? "Retry installation" : "Install VS Code";
  }
  const domId = serviceDomId(name);
  const statusEl = document.getElementById(`svc-update-status-${domId}`);
  const buttonEl = document.getElementById(`svc-update-${domId}`);
  if (!statusEl || !status) return;
  const setButton = disabled => { if (buttonEl) buttonEl.disabled = disabled; };

  statusEl.classList.remove("is-hidden", "ok", "error", "running");
  if (status.state === "running") {
    const line = (status.last_line || "").trim();
    statusEl.textContent = line ? `${installation ? "Installing" : "Updating"}: ${line}` : installation ? "Installing…" : "Updating…";
    statusEl.classList.add("running");
    setButton(true);
    return;
  }
  if (status.state === "done") {
    statusEl.textContent = installation ? "Installed. Use Start when ready." : status.installed_after ? `Updated: ${status.installed_after}` : "Update finished";
    statusEl.classList.add("ok");
    setButton(false);
    return;
  }
  if (status.state === "error") {
    const msg = status.error || status.last_line || "unknown error";
    statusEl.textContent = `${installation ? "Installation" : "Update"} failed: ${msg}`;
    statusEl.classList.add("error");
    setButton(false);
    return;
  }
  statusEl.classList.add("is-hidden");
  statusEl.textContent = "";
  setButton(false);
}

async function fetchServiceUpdateStatus(name, screen = servicesScreen) {
  if (!screen?.active) return;
  try {
    return await screen.json(`/api/services/${encodeURIComponent(name)}/update/status`);
  } catch (e) {
    if (!screen.active) return;
    return null;
  }
}

function stopServiceUpdatePolling(name) {
  const poller = serviceUpdatePollers[name];
  if (!poller) return;
  poller.dispose();
  delete serviceUpdatePollers[name];
}

async function startServiceUpdatePolling(name) {
  const screen = servicesScreen;
  if (!screen?.active || serviceUpdatePollers[name]) return;
  const polling = screen.latest(`update:${name}`);
  serviceUpdatePollers[name] = polling;
  polling.poll(async () => {
    try {
      const status = await polling.json(`/api/services/${encodeURIComponent(name)}/update/status`);
      renderServiceUpdateStatus(name, status);
      if (status.state !== "running") {
        stopServiceUpdatePolling(name);
        if (status.state === "done" && screen.active) await loadServices();
      }
    } catch (error) {
      // A transient status failure must not stop watching a server-side update.
      if (polling.active) renderServiceUpdateStatus(name, {...serviceUpdateStatuses[name], state: "running", last_line: "Status unavailable; retrying…"});
    }
  }, 2000);
}

window.stopServices = function () { servicesScreen?.dispose(); };

async function loadServiceVersions(services, screen) {
  if (!screen?.active) return;
  try {
    const versions = await screen.json("/api/services/versions");
    const byName = {};
    versions.forEach(info => {
      byName[info.name] = info;
      serviceVersions[info.name] = info;
    });
    services.forEach(svc => renderServiceVersion(svc.name, byName[svc.name] || null));

    const supported = services.filter(svc => svc.definition?.capabilities?.install || !!(byName[svc.name] && byName[svc.name].update_supported));
    const statuses = await Promise.all(supported.map(svc => fetchServiceUpdateStatus(svc.name, screen)));
    screen.check();
    statuses.forEach((status, index) => {
      const serviceName = supported[index].name;
      if (!status) return;
      renderServiceUpdateStatus(serviceName, status);
      if (status.state === "running") {
        startServiceUpdatePolling(serviceName).catch(() => {});
      }
    });
  } catch (e) {
    if (!screen.active) return;
    services.forEach(svc => { serviceVersions[svc.name] = null; renderServiceVersion(svc.name, null); });
  }
}

async function loadServices() {
  const screen = servicesScreen.latest("list");
  const status = document.getElementById("svc-status");
  const refresh = document.getElementById("svc-refresh");
  if (!status) return;
  status.textContent = "Loading services…";
  refresh.disabled = true;
  try {
    const data = await screen.json("/api/services");
    window.serviceDefinitions = Object.fromEntries(data.map(svc => [svc.name, svc.definition]));
    servicesData = data.sort((a, b) => (a.definition?.order ?? 99) - (b.definition?.order ?? 99));
    renderServices();
    status.textContent = "";
    await loadServiceVersions(data, screen);
  } catch (e) {
    if (!screen.active) return;
    let message = e.message || String(e);
    try { message = JSON.parse(message).detail || message; } catch (_) {}
    status.textContent = `Could not refresh services: ${message}. Try Refresh.`;
  } finally {
    if (screen.active) refresh.disabled = false;
  }
}

window.serviceAction = async function (name, action) {
  const screen = servicesScreen;
  if (!screen?.active || serviceActions.has(name)) return;
  serviceActions.add(name);
  renderServices();
  try {
    await screen.json(`/api/services/${encodeURIComponent(name)}/${action}`, { method: "POST" });
    if (name === "copilot") window.dispatchEvent(new CustomEvent("copilot-service-action", { detail: action }));
    serviceActions.delete(name);
    await loadServices();
  } catch (e) {
    if (!screen.active) return;
    alert(`Service action failed: ${e.message || e}`);
  } finally {
    if (screen.active) {
      serviceActions.delete(name);
      renderServices();
    }
  }
};

window.startServiceInstall = async function (name) {
  const screen = servicesScreen;
  if (!screen?.active || serviceUpdateStatuses[name]?.state === "running") return;
  renderServiceUpdateStatus(name, { operation: "install", state: "running" });
  try {
    const status = await screen.json(`/api/services/${encodeURIComponent(name)}/install/start`, { method: "POST" });
    renderServiceUpdateStatus(name, status);
    if (status.state === "running") await startServiceUpdatePolling(name);
    else if (status.state === "done") await loadServices();
  } catch (error) {
    if (!screen.active) return;
    renderServiceUpdateStatus(name, { operation: "install", state: "error", error: "Could not confirm installation. Retry to check its status." });
  }
};

window.startServiceUpdate = async function (name) {
  const screen = servicesScreen;
  if (!screen?.active) return;
  const info = serviceVersions[name] || null;
  const domId = serviceDomId(name);
  const buttonEl = document.getElementById(`svc-update-${domId}`);
  if (!buttonEl || serviceUpdateStatuses[name]?.state === "running") return;

  buttonEl.disabled = true;
  renderServiceUpdateStatus(name, { state: "running", last_line: "Starting update..." });
  try {
    const payload = {};
    if (info && info.source === "pip" && info.latest) payload.target_version = info.latest;
    const result = await screen.json(`/api/services/${encodeURIComponent(name)}/update/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    renderServiceUpdateStatus(name, result);
    await startServiceUpdatePolling(name);
    if (!screen.active) return;
  } catch (e) {
    if (!screen.active) return;
    renderServiceUpdateStatus(name, { state: "error", error: e.message || String(e) });
    alert(`Failed to start update: ${e.message || e}`);
    buttonEl.disabled = false;
  }
};

window.toggleServiceAutostart = async function (name, toggle) {
  const screen = servicesScreen;
  if (!screen?.active) return;
  if (!toggle || serviceAutostartPending.has(name)) return;
  serviceAutostartPending.add(name);
  const enabled = !!toggle.checked;
  toggle.disabled = true;
  try {
    await screen.json(`/api/services/${encodeURIComponent(name)}/settings/autostart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    const svc = servicesData.find(item => item.name === name);
    if (svc) svc.autostart = enabled;
  } catch (e) {
    if (!screen.active) return;
    toggle.checked = !enabled;
    alert(`Failed to update auto-start: ${e.message || e}`);
  } finally {
    if (!screen.active) return;
    serviceAutostartPending.delete(name);
    const current = document.getElementById(`svc-autostart-${serviceDomId(name)}`);
    if (current) { current.checked = servicesData.find(item => item.name === name)?.autostart === true; current.disabled = false; }
  }
};

window.viewServiceLog = async function (name) {
  if (!servicesScreen?.active) return;
  const screen = servicesScreen.latest("modal-log");
  try {
    const res = await screen.json(`/api/services/${encodeURIComponent(name)}/log?lines=200`);
    const modal = document.getElementById("svc-log-modal");
    const title = document.getElementById("svc-log-title");
    const content = document.getElementById("svc-log-content");
    if (title) title.textContent = `Service Log: ${name} (${res.path})`;
    if (content) content.textContent = res.log || "";
    if (modal) modal.classList.add("show");
  } catch (e) {
    if (!screen.active) return;
    alert(`Failed to load log: ${e.message || e}`);
  }
};

window.openServiceTensorBoard = async function (name) {
  const screen = servicesScreen;
  if (!screen?.active) return;
  const source = serviceTensorBoardSource(name);
  if (!source) return;
  const domId = serviceDomId(name);
  const statusEl = document.getElementById(`svc-tensorboard-status-${domId}`);
  const setStatus = (msg) => {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
  };
  try {
    await window.openTensorBoard(source, {
      screen,
      label: serviceDisplayLabel(name),
      onError: setStatus,
      allowUnavailable: false,
    });
    setStatus("TensorBoard: opening...");
  } catch (e) {
    if (!screen.active) return;
    setStatus(`TensorBoard: ${e.message || e}`);
  }
};

window.closeServiceLog = function (evt) {
  if (evt && evt.target) {
    const t = evt.target;
    const isBackdrop = t.id === "svc-log-modal";
    const isCloseBtn = t.classList && t.classList.contains("modal-close");
    if (!isBackdrop && !isCloseBtn) return;
  }
  const modal = document.getElementById("svc-log-modal");
  if (modal) modal.classList.remove("show");
};
