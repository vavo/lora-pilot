let dashboardScreen = null;
const DASHBOARD_POLL_MS = 8000;
const DASHBOARD_HUB_POLL_MS = 15000;
// What the hub shows now: the last answer of each API (null: not known) and the tray's running jobs.
const dashboardData = {telemetry: null, runpod: null, models: null, lastModels: null, runs: null, gallery: null, images: null, jobs: []};

window.stopDashboard = function () {
  dashboardScreen?.dispose();
  if (shutdownTimer) {
    clearInterval(shutdownTimer);
    shutdownTimer = null;
  }
};

window.initDashboard = async function (screen = window.createScreenLifecycle()) {
  dashboardScreen = screen;
  const status = document.getElementById("telemetry-status");
  const content = document.getElementById("telemetry-content");
  if (!status || !content) return;
  Object.assign(dashboardData, {telemetry: null, runpod: null, models: null, lastModels: null, runs: null, gallery: null, images: null, jobs: []});

  applyShutdownDefaults();
  bindShutdownInputs();

  status.textContent = "Loading telemetry...";
  content.classList.add("is-hidden");

  // "Running now" shares the jobs tray's feed: no second /api/activity poll.
  const onActivity = event => { dashboardData.jobs = event.detail?.items || []; renderDashboardRunning(); };
  dashboardData.jobs = window.workspaceStatus?.activeItems?.() || [];
  window.addEventListener?.("workspace-activity", onActivity);
  screen.onCleanup(() => window.removeEventListener?.("workspace-activity", onActivity));
  renderDashboardHub();

  screen.poll(refreshDashboardTelemetry, DASHBOARD_POLL_MS);
  screen.poll(() => refreshRunpod(screen), 60000);
  screen.poll(() => refreshDashboardHub(screen), DASHBOARD_HUB_POLL_MS);
};

/* ---------- Pure derivations (no DOM): the hub's wording and the Start here rule ---------- */
function dashboardGB(bytes) {
  const gb = bytes / 1024 ** 3;
  return gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1);
}

function dashboardUptime(seconds) {
  const minutes = Math.max(0, Math.floor(seconds / 60));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  if (days) return `${days} d ${hours} h`;
  return hours ? `${hours} h ${rest} min` : `${rest} min`;
}

// The five hardware cells. A missing value reads "Unavailable"; nothing is invented.
function dashboardHardware(telemetry, runpod) {
  const num = value => typeof value === "number" && Number.isFinite(value);
  const none = {v: "Unavailable", u: "", s: "", pct: null};
  const cells = {gpu: {...none}, vram: {...none}, use: {...none}, disk: {...none}, session: {...none}};
  if (!telemetry) return cells;
  const onPod = !!runpod?.enabled;
  const gpu = telemetry.gpus?.[0];
  if (!telemetry.gpus?.length) cells.gpu = {...none, v: "No GPU detected"};
  else if (gpu.name) cells.gpu = {v: gpu.name.replace(/^NVIDIA\s+/i, "").replace(/^GeForce\s+/i, ""), title: gpu.name, u: "", pct: null,
    s: num(gpu.mem_total) && gpu.mem_total > 0 ? `${Math.round(gpu.mem_total / 1024 ** 3)} GB · ${onPod ? "Runpod pod" : "this machine"}` : ""};
  if (gpu && num(gpu.mem_used) && num(gpu.mem_total) && gpu.mem_total > 0)
    cells.vram = {v: dashboardGB(gpu.mem_used), u: `/ ${Math.round(gpu.mem_total / 1024 ** 3)} GB`, s: "", pct: Math.min(100, gpu.mem_used / gpu.mem_total * 100)};
  if (gpu && num(gpu.util)) {
    const use = Math.min(100, Math.max(0, Math.round(gpu.util)));
    cells.use = {v: String(use), u: "%", s: "", pct: use};
  }
  const disk = telemetry.disks?.at(-1);
  // A configured capacity gives an estimate from the files under /workspace, as the status bar marks it.
  if (num(disk?.total) && disk.total > 0 && num(disk?.free))
    cells.disk = {v: `${disk.estimated === true ? "~" : ""}${dashboardGB(disk.free)}`, u: `/ ${dashboardGB(disk.total)} GB free`, s: "",
      title: disk.estimated === true ? "Estimated free space on /workspace: other writers to the volume are not counted" : "",
      pct: Math.min(100, Math.max(0, 100 - disk.free / disk.total * 100)), low: disk.free / disk.total < 0.1};
  // A RunPod network volume knows its size and this workspace's files, not its free space.
  else if (num(disk?.total) && disk.total > 0 && num(disk?.used))
    cells.disk = {v: dashboardGB(disk.used), u: `/ ${dashboardGB(disk.total)} GB used`, s: "",
      pct: Math.min(100, Math.max(0, disk.used / disk.total * 100))};
  if (num(telemetry.uptime_seconds)) {
    const up = dashboardUptime(telemetry.uptime_seconds);
    const rate = onPod && runpod.available && num(runpod.hourly_usd) ? ` · $${runpod.hourly_usd.toFixed(2)}/h` : "";
    cells.session = onPod && num(runpod.session_estimate_usd)
      ? {v: `$${runpod.session_estimate_usd.toFixed(2)}`, u: "", s: `Up ${up}${rate}`, pct: null}
      : {v: `Up ${up}`, u: "", s: "", pct: null};
  }
  return cells;
}

// The four workflow cards. A base model comes first on a fresh box. After that Generate leads, because most people generate.
// `start` names the card that gets "Start here". `order` is the card order. Only one card is primary.
// `lastModels` is the last good model list. One failed poll uses it for the order and the primary button, so they do not jump.
function dashboardHub({models, lastModels = null, runs, gallery, jobs = [], images = null}) {
  const basis = Array.isArray(models) ? models : lastModels;
  // Base and helper models, like the Models page: LoRAs are counted apart there.
  const ready = window.modelCount(models);
  const fresh = Array.isArray(basis) && !basis.some(m => m.installed && m.type === "checkpoint");
  const total = Number.isFinite(runs?.total) ? runs.total : null;
  const known = Array.isArray(basis);
  const start = fresh ? "models" : known && total === 0 ? "generate" : "";
  const primary = fresh ? "models" : "generate";
  const gb = bytes => `${(bytes / 1e9).toFixed(1)} GB`;

  const download = jobs.find(job => job.kind === "download" && job.state === "running");
  const suggested = Array.isArray(models) ? models.find(m => m.name === "realvisxl-v5" && m.expected_size_bytes) : null;
  const modelState = download ? `Downloading${Number.isFinite(download.progress) ? ` · ${Math.round(download.progress)}%` : ""}`
    : !Array.isArray(models) ? "Status unavailable"
    : ready.length ? `${ready.length} model${ready.length > 1 ? "s" : ""} ready · ${gb(ready.reduce((sum, m) => sum + (m.size_bytes || 0), 0))}`
    : `None yet${suggested ? ` · RealVisXL v5 is ${gb(suggested.expected_size_bytes)}` : ""}`;

  const running = jobs.filter(job => job.kind === "generate").length;
  const made = Number.isFinite(images) ? images : null;
  const generateState = running ? `${made === null ? "" : `${made} image${made === 1 ? "" : "s"} · `}${running} generating`
    : fresh ? "Get a base model first" : made === null ? "Ready when you are" : `${made} image${made === 1 ? "" : "s"}`;

  // Counts over the whole history from the API, never from the one page of runs it sent.
  const succeeded = Number.isFinite(runs?.succeeded_count) ? runs.succeeded_count : 0;
  const trainState = total === null ? "Status unavailable" : total === 0 ? "No training runs yet"
    : `${total} run${total > 1 ? "s" : ""}${runs.active_id ? " · 1 training" : ""}${succeeded ? ` · ${succeeded} succeeded` : ""}`;

  return {
    intro: fresh ? "Welcome. Nothing works without a base model, so start by getting one." : "Your GPU box at a glance, and where to go next.",
    start,
    order: fresh ? ["models", "generate", "train", "gallery"] : ["generate", "train", "gallery", "models"],
    generate: {state: generateState, cta: "Open Generate", primary: primary === "generate"},
    train: {state: trainState, cta: total === 0 ? "Train a LoRA" : "Open LoRAs", primary: primary === "train"},
    gallery: {state: Number.isFinite(gallery?.total) ? (gallery.total ? `${gallery.total.toLocaleString("en-US")} file${gallery.total === 1 ? "" : "s"}` : "No images yet") : "Status unavailable", cta: "Open gallery", primary: false},
    models: {state: modelState, cta: fresh ? "Get a base model" : "Open models", primary: primary === "models"},
  };
}

/* ---------- Hub rendering ---------- */
function renderDashboardHardware() {
  const cells = dashboardHardware(dashboardData.telemetry, dashboardData.runpod);
  for (const [name, cell] of Object.entries(cells)) {
    const value = document.getElementById(`dash-hw-${name}`);
    if (!value) continue;
    value.textContent = cell.v;
    if (cell.title) value.title = cell.title; else value.removeAttribute?.("title");
    if (cell.u) { const unit = document.createElement("small"); unit.textContent = ` ${cell.u}`; value.append(unit); }
    const sub = document.getElementById(`dash-hw-${name}-sub`);
    if (sub) sub.textContent = cell.s;
    const meter = document.getElementById(`dash-hw-${name}-bar`);
    if (!meter) continue;
    meter.hidden = cell.pct === null;
    meter.classList.toggle("low", !!cell.low);
    if (cell.pct !== null) meter.querySelector("i").style.width = `${cell.pct}%`;
  }
}

function renderDashboardHub() {
  const hub = dashboardHub(dashboardData);
  const intro = document.getElementById("dash-intro");
  if (intro) intro.textContent = hub.intro;
  hub.order.forEach((name, index) => {
    const card = document.getElementById(`dash-card-${name}`);
    if (!card) return;
    // Move a card only when its place changed, so the poll keeps the focus.
    const box = card.parentNode;
    if (box && box.children[index] !== card) box.insertBefore(card, box.children[index] || null);
    const start = hub.start === name;
    card.classList.toggle("rec", start);
    card.querySelector(".n").textContent = start ? "Start here" : card.dataset.kicker;
    card.querySelector(".st").textContent = hub[name].state;
    const button = card.querySelector(".btn");
    button.textContent = hub[name].cta;
    button.classList.toggle("primary", hub[name].primary);
  });
}

function renderDashboardRunning() {
  const list = document.getElementById("dash-running");
  if (!list) return;
  const jobs = dashboardData.jobs;
  // The tray sends its jobs every poll; rebuild only on a change so focus and the live region stay calm.
  const signature = JSON.stringify(jobs);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  const title = document.getElementById("dash-running-title");
  if (title) title.textContent = jobs.length ? "Running now" : "Nothing running";
  const count = document.getElementById("dash-running-count");
  if (count) { count.hidden = !jobs.length; count.textContent = `${jobs.length} job${jobs.length === 1 ? "" : "s"}`; }
  if (jobs.length && window.workspaceStatus?.runningRow) list.replaceChildren(...jobs.map(job => window.workspaceStatus.runningRow(job)));
  else {
    const empty = document.createElement("p");
    empty.className = "dash-empty";
    empty.textContent = "Downloads, dataset creation and training show up here and in the bar above.";
    list.replaceChildren(empty);
  }
  renderDashboardHub();
}

async function refreshDashboardHub(screen) {
  const read = url => screen.json(url).catch(error => { screen.check(); return null; });
  const [models, runs, gallery, made] = await Promise.all([read("/api/models"), read("/api/training/runs?limit=100"), read("/api/gallery/counts"), read("/api/generate/jobs")]);
  screen.check();
  // Images in Generate's history; null when the list did not load.
  const images = Array.isArray(made?.jobs) ? made.jobs.filter(job => job.status === "succeeded").length : null;
  Object.assign(dashboardData, {models: Array.isArray(models) ? models : null, runs, gallery, images});
  if (Array.isArray(models)) dashboardData.lastModels = models;
  renderDashboardHub();
}

async function refreshRunpod(screen) {
  try {
    const data = await screen.json("/api/runpod/status");
    screen.check();
    dashboardData.runpod = data.enabled ? data : null;
  } catch (error) {
    if (!screen.active) return;
    dashboardData.runpod = null;
  }
  renderDashboardHardware();
}

function applyShutdownDefaults() {
  const settings = window.controlPilotSettings || {};
  const hoursEl = document.getElementById("shutdown-hours");
  const minsEl = document.getElementById("shutdown-mins");
  const secsEl = document.getElementById("shutdown-secs");
  if (hoursEl) hoursEl.value = String(settings.shutdown_default_hours ?? 0);
  if (minsEl) minsEl.value = String(settings.shutdown_default_mins ?? 1);
  if (secsEl) secsEl.value = String(settings.shutdown_default_secs ?? 0);
}

async function refreshDashboardTelemetry() {
  const screen = dashboardScreen;
  if (!screen?.active) return;
  const status = document.getElementById("telemetry-status");
  const content = document.getElementById("telemetry-content");
  if (!status || !content) return;

  try {
    const [data, history] = await Promise.all([
      screen.json("/api/telemetry"),
      screen.json("/api/telemetry/history").catch(() => null),
    ]);
    screen.check();

    dashboardData.telemetry = data;
    renderDashboardHardware();
    const hostEl = document.getElementById("t-host");
    const uptimeEl = document.getElementById("t-uptime");
    if (hostEl) hostEl.textContent = data.host || "n/a";
    if (uptimeEl) uptimeEl.textContent = formatUptime(data.uptime_seconds || 0);

    const cpuPct = clampPct(((data.load_avg?.[0] || 0) / (data.cpu_count || 1)) * 100);
    const cpuBar = document.getElementById("cpu-bar");
    const cpuLbl = document.getElementById("cpu-label");
    if (cpuBar) cpuBar.style.width = `${cpuPct}%`;
    if (cpuLbl) cpuLbl.textContent = `${cpuPct}% of ${data.cpu_count || 1} cores (load ${(data.load_avg?.[0] || 0).toFixed(2)})`;

    const memPct = pct(data.mem_used, data.mem_total);
    const memBar = document.getElementById("mem-bar");
    const memLbl = document.getElementById("mem-label");
    if (memBar) memBar.style.width = `${memPct}%`;
    if (memLbl) memLbl.textContent = `${formatBytes(data.mem_used)} / ${formatBytes(data.mem_total)} (${memPct}%)`;

    renderGpuCards(data.gpus || []);
    renderDisks(data);
    renderTelemetryHistory(history);

    status.textContent = "";
    content.classList.remove("is-hidden");
  } catch (e) {
    if (!screen.active) return;
    status.textContent = `Telemetry unavailable: ${e.message || e}`;
    dashboardData.telemetry = null;
    renderDashboardHardware();
    renderTelemetryFallback();
    content.classList.remove("is-hidden");
  }
  await updateShutdownStatus();
}

function renderGpuCards(gpus) {
  const gpuWrap = document.getElementById("gpu-bars");
  if (!gpuWrap) return;
  gpuWrap.innerHTML = "";

  if (!gpus.length) {
    const empty = document.createElement("div");
    empty.className = "dash-metric-box";
    empty.innerHTML = `<div class="dash-metric-title">GPU</div><div class="dash-metric-value">No GPU detected</div>`;
    gpuWrap.appendChild(empty);
    return;
  }

  gpus.forEach((g) => {
    const util = clampPct(g.util ?? 0);
    const memPct = pct(g.mem_used, g.mem_total);
    const div = document.createElement("div");
    div.className = "dash-gpu-item";
    div.innerHTML = `
      <div class="dash-gpu-head">
        <div class="dash-gpu-title"></div>
        <div class="dash-gpu-pill">${util}% util</div>
      </div>
      <div class="dash-gpu-row">
        <div class="dash-gpu-util">
          <div class="dash-gpu-label">Compute</div>
          <div class="bar-wrap"><div class="bar-fill gpu-util-bar"></div></div>
          <div class="dash-gpu-value">${util}%</div>
        </div>
        <div class="dash-gpu-mem">
          <div class="dash-gpu-label">Memory</div>
          <div class="bar-wrap"><div class="bar-fill gpu-mem-bar"></div></div>
          <div class="dash-gpu-value">${formatBytes(g.mem_used)} / ${formatBytes(g.mem_total)} (${memPct}%)</div>
        </div>
      </div>
    `;
    div.querySelector(".dash-gpu-title").textContent = `GPU ${g.index}: ${g.name}`;
    const utilBar = div.querySelector(".gpu-util-bar");
    const memBar = div.querySelector(".gpu-mem-bar");
    if (utilBar) utilBar.style.width = `${util}%`;
    if (memBar) memBar.style.width = `${memPct}%`;
    gpuWrap.appendChild(div);
  });
}

function renderDisks(data) {
  const tbody = document.getElementById("disk-body");
  if (!tbody) return;
  tbody.innerHTML = "";

  if (typeof data.workspace_data_used_bytes === "number" && data.disks?.at(-1)?.capacity_source !== "unknown" && data.disks?.at(-1)?.capacity_source !== "configured" && data.disks?.at(-1)?.capacity_source !== "runpod") {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>/workspace (data)</td>
      <td>${formatBytes(data.workspace_data_used_bytes)}</td>
      <td class="dash-disk-meta">data used</td>
    `;
    tbody.appendChild(tr);
  }

  (data.disks || []).forEach((d) => {
    const tr = document.createElement("tr");
    const mount = document.createElement("td");
    mount.textContent = d.mount;
    const usage = document.createElement("td");
    const detail = document.createElement("td");
    detail.className = "dash-disk-meta";
    const meter = document.createElement("div");
    meter.className = "storage-meter";
    meter.append(document.createElement("i"));
    renderStorageUsage(usage, meter, d);
    detail.append(meter);
    tr.append(mount, usage, detail);
    tbody.appendChild(tr);
  });
}

function renderTelemetryHistory(history) {
  const cpuChart = document.getElementById("cpu-history-chart");
  const gpuChart = document.getElementById("gpu-history-chart");
  const windowLabel = document.getElementById("history-window-label");
  const gpuLabel = document.getElementById("gpu-history-label");
  const points = Array.isArray(history?.points) ? history.points : [];
  const availableSeconds = Number(history?.available_seconds || 0);
  const windowText = availableSeconds > 0 ? `Window: ${formatHistoryWindow(availableSeconds)}` : "No history yet";
  if (windowLabel) windowLabel.textContent = windowText;
  if (gpuLabel) gpuLabel.textContent = windowText;

  if (!points.length) {
    renderEmptyChart(cpuChart);
    renderEmptyChart(gpuChart);
    return;
  }

  const cpuSeries = points.map((p) => {
    if (Number.isFinite(p?.cpu?.pct)) return clampPct(p.cpu.pct);
    return clampPct(((p?.cpu?.load_avg?.[0] || 0) / (p?.cpu?.cpu_count || 1)) * 100);
  });
  const gpuSeries = points.map((p) => {
    const gpus = Array.isArray(p?.gpus) ? p.gpus : [];
    if (!gpus.length) return 0;
    return clampPct(Math.max(...gpus.map((g) => Number(g?.util || 0))));
  });

  renderLineChart(cpuChart, cpuSeries, {
    lineColor: "#38bdf8",
    fillFrom: "rgba(56,189,248,0.38)",
    fillTo: "rgba(56,189,248,0.03)",
  });
  renderLineChart(gpuChart, gpuSeries, {
    lineColor: "#fb923c",
    fillFrom: "rgba(251,146,60,0.40)",
    fillTo: "rgba(251,146,60,0.03)",
  });
}

function renderLineChart(svg, series, colors) {
  if (!svg) return;
  const values = (Array.isArray(series) ? series : []).map(clampPct);
  if (!values.length) {
    renderEmptyChart(svg);
    return;
  }

  const width = 400;
  const height = 112;
  const pad = 8;
  const graphWidth = width - pad * 2;
  const graphHeight = height - pad * 2;
  const count = values.length;

  const coords = values.map((v, idx) => {
    const x = pad + (count > 1 ? (idx / (count - 1)) * graphWidth : graphWidth / 2);
    const y = pad + ((100 - v) / 100) * graphHeight;
    return { x, y };
  });
  const points = coords.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ");
  const baselineY = (height - pad).toFixed(2);
  const area = `${coords[0].x.toFixed(2)},${baselineY} ${points} ${coords[coords.length - 1].x.toFixed(2)},${baselineY}`;
  const gradId = `${svg.id}-fill`;
  const latest = values[values.length - 1];
  const gridY = [25, 50, 75].map((mark) => {
    const y = (pad + ((100 - mark) / 100) * graphHeight).toFixed(2);
    return `<line x1="${pad}" y1="${y}" x2="${width - pad}" y2="${y}" stroke="rgba(148,163,184,0.25)" stroke-width="1"/>`;
  }).join("");

  svg.innerHTML = `
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${colors.fillFrom}"></stop>
        <stop offset="100%" stop-color="${colors.fillTo}"></stop>
      </linearGradient>
    </defs>
    ${gridY}
    <polygon points="${area}" fill="url(#${gradId})"></polygon>
    <polyline points="${points}" fill="none" stroke="${colors.lineColor}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"></polyline>
    <circle cx="${coords[coords.length - 1].x.toFixed(2)}" cy="${coords[coords.length - 1].y.toFixed(2)}" r="3" fill="${colors.lineColor}"></circle>
    <text x="${width - pad - 2}" y="${pad + 11}" text-anchor="end" fill="${colors.lineColor}" font-size="11" font-weight="700">${latest}%</text>
  `;
}

function renderEmptyChart(svg) {
  if (!svg) return;
  svg.innerHTML = `
    <rect x="0" y="0" width="400" height="112" fill="transparent"></rect>
    <text x="200" y="59" text-anchor="middle" fill="var(--muted)" font-size="12">Collecting telemetry...</text>
  `;
}

function renderTelemetryFallback() {
  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  setText("t-host", "n/a");
  setText("t-uptime", "n/a");
  const cpuBar = document.getElementById("cpu-bar");
  const cpuLbl = document.getElementById("cpu-label");
  const memBar = document.getElementById("mem-bar");
  const memLbl = document.getElementById("mem-label");
  const gpuWrap = document.getElementById("gpu-bars");
  const windowLabel = document.getElementById("history-window-label");
  const gpuLabel = document.getElementById("gpu-history-label");
  if (windowLabel) windowLabel.textContent = "Telemetry unavailable";
  if (gpuLabel) gpuLabel.textContent = "Telemetry unavailable";
  if (gpuWrap) gpuWrap.innerHTML = `<div class="dash-metric-box"><div class="dash-metric-title">GPU</div><div class="dash-metric-value">Telemetry unavailable</div></div>`;
  renderEmptyChart(document.getElementById("cpu-history-chart"));
  renderEmptyChart(document.getElementById("gpu-history-chart"));
  if (cpuBar) cpuBar.style.width = "0%";
  if (cpuLbl) cpuLbl.textContent = "Telemetry unavailable";
  if (memBar) memBar.style.width = "0%";
  if (memLbl) memLbl.textContent = "Telemetry unavailable";
}

function pct(used, total) {
  if (!total) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

function formatUptime(sec) {
  const d = Math.floor(sec / 86400); sec %= 86400;
  const h = Math.floor(sec / 3600); sec %= 3600;
  const m = Math.floor(sec / 60);
  return `${d}d ${h}h ${m}m`;
}

function formatHistoryWindow(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 120) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 48) return remM ? `${h}h ${remM}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH ? `${d}d ${remH}h` : `${d}d`;
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// Shutdown scheduler functionality
let shutdownTimer = null;

function clampInt(v, min, max) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function pad2(n) {
  const x = Math.max(0, Math.min(99, n | 0));
  return String(x).padStart(2, "0");
}

function setShutdownScheduledUI(isScheduled) {
  const picker = document.getElementById("shutdown-picker");
  const countdown = document.getElementById("shutdown-countdown-box");
  const scheduleBtn = document.getElementById("schedule-shutdown-btn");
  const cancelBtn = document.getElementById("cancel-shutdown-btn");
  if (picker) picker.classList.toggle("is-hidden", isScheduled);
  if (countdown) countdown.classList.toggle("is-hidden", !isScheduled);
  if (scheduleBtn) scheduleBtn.classList.toggle("is-hidden", isScheduled);
  if (cancelBtn) cancelBtn.classList.toggle("is-hidden", !isScheduled);
}

function setCountdownDigits(totalSeconds) {
  const hh = document.getElementById("shutdown-hh");
  const mm = document.getElementById("shutdown-mm");
  const ss = document.getElementById("shutdown-ss");
  if (!hh || !mm || !ss) return;
  const s = Math.max(0, totalSeconds | 0);
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  hh.textContent = pad2(Math.min(99, hours));
  mm.textContent = pad2(minutes);
  ss.textContent = pad2(secs);
}

async function scheduleShutdown() {
  const screen = dashboardScreen;
  if (!screen?.active) return;
  const hoursEl = document.getElementById("shutdown-hours");
  const minsEl = document.getElementById("shutdown-mins");
  const secsEl = document.getElementById("shutdown-secs");

  if (!hoursEl || !minsEl || !secsEl) return;

  const hours = clampInt(hoursEl.value, 0, 99);
  const mins = clampInt(minsEl.value, 0, 59);
  const secs = clampInt(secsEl.value, 0, 59);
  const totalSeconds = (hours * 3600) + (mins * 60) + secs;

  if (totalSeconds < 1) {
    alert("Set a countdown greater than 0 seconds.");
    return;
  }
  
  try {
    const response = await screen.json('/api/shutdown/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: totalSeconds, unit: "seconds" })
    });
    
    if (response.status === 'scheduled') {
      updateShutdownStatus();
    }
  } catch (error) {
    if (!screen.active) return;
    alert('Failed to schedule shutdown: ' + error.message);
  }
}

async function cancelShutdown() {
  const screen = dashboardScreen;
  if (!screen?.active) return;
  try {
    const response = await screen.json('/api/shutdown/cancel', {
      method: 'POST'
    });
    
    if (response.status === 'cancelled') {
      if (shutdownTimer) {
        clearInterval(shutdownTimer);
        shutdownTimer = null;
      }
      updateShutdownStatus();
    }
  } catch (error) {
    if (!screen.active) return;
    alert('Failed to cancel shutdown: ' + error.message);
  }
}

async function updateShutdownStatus() {
  const screen = dashboardScreen;
  if (!screen?.active) return;
  try {
    const status = await screen.json('/api/shutdown/status');
    const summary = document.getElementById("dash-shutdown-summary");
    if (summary) summary.textContent = status.error ? "Shutdown failed — view details" : status.scheduled ? `Scheduled for ${status.shutdown_time || "later"}` : "No shutdown scheduled";
    if (status.error) document.getElementById("shutdown-details")?.setAttribute("open", "");
    const subtitle = document.querySelector(".shutdown-subtitle");
    const mode = status.action === "terminate" ? "remove" : status.action || window.controlPilotSettings?.shutdown_mode;
    if (subtitle) subtitle.textContent = status.notice || (mode === "stop" ? "Stop the pod at the scheduled time" : mode === "remove" ? "Terminate the pod at the scheduled time" : "Auto selects stop or terminate from the workspace storage mount.");
    if (summary && status.state === "requested") summary.textContent = status.action ? "Shutdown requested — confirm in RunPod" : "Shutdown requested";
    if (summary && status.state === "executing") summary.textContent = "Requesting shutdown…";
    const timeSpan = document.getElementById('shutdown-time');
    const meta = document.getElementById("shutdown-meta");
    const errorEl = document.getElementById("shutdown-error");
    if (errorEl) {
      errorEl.textContent = status.error || "";
      errorEl.classList.toggle("is-hidden", !status.error);
    }
    if (!timeSpan) return;
    
    if (status.scheduled) {
      setShutdownScheduledUI(true);
      timeSpan.textContent = status.shutdown_time || 'Unknown';
      if (meta) meta.classList.remove("is-hidden");
      
      // Store the initial time and start countdown
      const startTime = Date.now();
      const initialRemaining = status.time_remaining || 0;
      
      // Start countdown timer
      if (shutdownTimer) clearInterval(shutdownTimer);
      shutdownTimer = setInterval(() => {
        const elapsed = Math.floor((Date.now() - startTime) / 1000);
        const currentRemaining = Math.max(0, initialRemaining - elapsed);
        updateCountdown(currentRemaining);
      }, 1000);
      const countdown = shutdownTimer;
      screen.onCleanup(() => clearInterval(countdown));

      updateCountdown(initialRemaining);
    } else {
      setShutdownScheduledUI(false);
      if (meta) meta.classList.add("is-hidden");
      if (shutdownTimer) {
        clearInterval(shutdownTimer);
        shutdownTimer = null;
      }
    }
    
  } catch (error) {

    if (!screen.active) return;
    const summary = document.getElementById("dash-shutdown-summary");
    if (summary) summary.textContent = "Schedule unavailable";
  }
}

function updateCountdown(seconds) {
  if (seconds <= 0) {
    setCountdownDigits(0);
    if (shutdownTimer) {
      clearInterval(shutdownTimer);
      shutdownTimer = null;
    }
    return;
  }

  setCountdownDigits(seconds);
}

function bindShutdownInputs() {
  const hoursEl = document.getElementById("shutdown-hours");
  const minsEl = document.getElementById("shutdown-mins");
  const secsEl = document.getElementById("shutdown-secs");
  if (!hoursEl || !minsEl || !secsEl) return;
  if (hoursEl.dataset.bound) return;
  hoursEl.dataset.bound = "1";

  const normalize = () => {
    hoursEl.value = String(clampInt(hoursEl.value, 0, 99));
    minsEl.value = String(clampInt(minsEl.value, 0, 59));
    secsEl.value = String(clampInt(secsEl.value, 0, 59));
  };

  [hoursEl, minsEl, secsEl].forEach(el => {
    el.addEventListener("blur", normalize);
    el.addEventListener("change", normalize);
  });
}
