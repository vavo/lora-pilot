const sections = ["dashboard", "generate", "services", "models", "datasets", "loras", "gallery", "comfyui", "tagpilot", "trainpilot", "dpipe", "docs", "settings", "support"];
const viewCache = {};
let currentSection = null;
let activeScreen = null;
// "#settings/<tab>" opens Settings on that tab; "#storage" is the Storage tab of Settings.
// "#gallery?q=…" keeps its filters in the hash; the old "#mediapilot" opens the Gallery.
const hashSection = location.hash.slice(1).split(/[/?]/)[0].replace(/^mediapilot$/, "gallery");
const initialSection = new URLSearchParams(window.location.search).get("open") === "comfyui" ? "comfyui" : (hashSection === "storage" ? "settings" : sections.includes(hashSection) ? hashSection : "dashboard");
if (hashSection === "storage") window.pendingSettingsTab = "storage";
// "#loras/new" and "#loras/<id>/<stage>" are read by the LoRAs section once it mounts.
if (hashSection === "loras" && location.hash.length > "#loras".length) window.pendingLorasRoute = location.hash;
// "#datasets/<folder>[/captions]" is read by the Datasets section the same way.
if (hashSection === "datasets" && location.hash.length > "#datasets".length) window.pendingDatasetsRoute = location.hash;
let controlPilotUnlocked = false;
window.controlPilotSettings = window.controlPilotSettings || null;
const viewMap = {
  dashboard: { view: "/views/dashboard.html", init: screen => window.initDashboard && window.initDashboard(screen), stop: () => window.stopDashboard?.() },
  generate: { view: "/views/generate.html?v=20261206a", init: screen => window.initGenerate && window.initGenerate(screen), stop: () => window.stopGenerate?.() },
  services: { view: "/views/services.html", init: screen => window.initServices && window.initServices(screen), stop: () => window.stopServices?.() },
  models: { view: "/views/models.html?v=20261206a", init: screen => window.initModels && window.initModels(screen), stop: () => window.stopModels?.() },
  datasets: { view: "/views/datasets.html?v=20261211a", init: screen => window.initDatasets && window.initDatasets(screen), stop: () => window.stopDatasets?.() },
  loras: { view: "/views/loras.html?v=20261221a", init: screen => window.initLoras && window.initLoras(screen), stop: () => window.stopLoras?.() },
  gallery: { view: "/views/gallery.html?v=20261207a", init: screen => window.initGallery && window.initGallery(screen), stop: () => window.stopGallery?.() },
  comfyui: { view: "/views/comfyui.html", init: screen => window.initComfyUI && window.initComfyUI(screen), stop: () => window.stopComfyUI?.() },
  tagpilot: { view: "/views/tagpilot.html?v=20261207a", init: screen => window.initTagpilot && window.initTagpilot(screen) },
  trainpilot: { view: "/views/trainpilot.html", init: screen => window.initTrainpilot && window.initTrainpilot(screen), stop: () => window.stopTpLogPoll?.() },
  dpipe: { view: "/views/dpipe.html?v=20261208x", init: screen => window.initDpipe && window.initDpipe(screen), stop: () => window.stopDpipeLog?.() },
  docs: { view: "/views/docs.html", init: screen => window.initDocs && window.initDocs(screen) },
  settings: { view: "/views/settings.html?v=20261230a", init: screen => window.initSettings && window.initSettings(screen), stop: () => window.storagePage?.stop() },
  support: { view: "/views/support.html", init: screen => window.initSupport && window.initSupport(screen) },
};

const contentEl = document.getElementById("content");
const mainEl = document.querySelector(".main");
const sidebar = document.getElementById("sidebar");
const overlay = document.getElementById("overlay");
const burger = document.getElementById("burger");
const nav = document.getElementById("nav");
const themeToggle = document.getElementById("theme-toggle");
const sidebarCompactToggle = document.getElementById("sidebar-compact-toggle");
const authGate = document.getElementById("auth-gate");
const authPassword = document.getElementById("auth-password");
const authLoginBtn = document.getElementById("auth-login");
const authStatus = document.getElementById("auth-status");
const authHint = document.getElementById("auth-hint");

let shutdownNoticeCountdownTimer = null;
let shutdownNoticePollTimer = null;

function closeSidebar() {
  sidebar?.classList.remove("open");
  overlay?.classList.remove("show");
  document.body.classList.remove("navigation-open");
  burger?.setAttribute("aria-expanded", "false");
}

const systemDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
let themePreference = "system";

// preference is "light", "dark" or "system"; the page shows the resolved light or dark mode.
function setTheme(preference) {
  themePreference = preference === "light" || preference === "dark" ? preference : "system";
  // Render first: embedded pages read the parent's data-theme when the storage key changes.
  renderTheme();
  // TagPilot reads this key too, so it holds only an explicit light or dark choice.
  try {
    if (themePreference === "system") localStorage.removeItem("theme");
    else localStorage.setItem("theme", themePreference);
  } catch (e) {}
  document.querySelectorAll('input[name="settings-theme"]').forEach(input => {
    input.checked = input.value === themePreference;
  });
  if (themeToggle) {
    themeToggle.querySelectorAll("[data-theme-choice]").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === themePreference));
    });
  }
}

// Shows the saved preference without touching the Settings form, so an unsaved choice there stays.
function renderTheme() {
  const mode = themePreference === "system" ? (systemDark?.matches ? "dark" : "light") : themePreference;
  document.documentElement.setAttribute("data-theme", mode);
}

function isDesktopLayout() {
  return !window.matchMedia || !window.matchMedia("(max-width: 768px)").matches;
}

function updateSidebarNavTooltips() {
  const links = nav?.querySelectorAll("a");
  if (!links) return;
  const compact = !!sidebar?.classList.contains("compact") && isDesktopLayout();
  links.forEach((link) => {
    const label = link.querySelector(".nav-label")?.textContent?.trim() || "";
    if (!label) {
      link.removeAttribute("title");
      link.removeAttribute("aria-label");
      return;
    }
    if (compact) {
      link.setAttribute("title", label);
      link.setAttribute("aria-label", label);
    } else {
      link.removeAttribute("title");
      link.removeAttribute("aria-label");
    }
  });
}

function setSidebarCompact(compact) {
  if (!sidebar || !isDesktopLayout()) return;
  sidebar.classList.toggle("compact", compact);
  const compactSetting = document.getElementById("settings-sidebar-compact");
  if (compactSetting) compactSetting.checked = compact;
  updateSidebarNavTooltips();
  if (sidebarCompactToggle) {
    sidebarCompactToggle.title = compact ? "Expand sidebar" : "Collapse sidebar";
    sidebarCompactToggle.setAttribute("aria-label", sidebarCompactToggle.title);
  }
}

window.applyControlPilotUiSettings = function (settings = {}) {
  if (settings && typeof settings === "object") {
    window.controlPilotSettings = {
      ...(window.controlPilotSettings || {}),
      ...settings,
    };
  }
  // A partial update (only the sidebar) leaves the theme as it is.
  if (!settings || typeof settings !== "object" || "theme" in settings) setTheme(settings && settings.theme);
  if (typeof settings?.sidebar_compact === "boolean" && isDesktopLayout()) {
    setSidebarCompact(!!settings.sidebar_compact);
  }
  setCopilotSectionVisibility(currentSection);
  window.workspaceStatus.applySettings(window.controlPilotSettings);
};

window.refreshControlPilotSettings = async function () {
  const settings = await fetchJson("/api/settings");
  window.controlPilotSettings = settings || {};
  window.applyControlPilotUiSettings(window.controlPilotSettings);
  if (typeof window.applyCopilotDrawerDefaults === "function") {
    window.applyCopilotDrawerDefaults(window.controlPilotSettings);
  }
  return window.controlPilotSettings;
};

async function persistUiSettings() {
  try {
    const payload = {
      theme: themePreference,
      sidebar_compact: !!sidebar?.classList.contains("compact"),
    };
    const res = await fetchJson("/api/settings/ui", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    window.controlPilotSettings = {
      ...(window.controlPilotSettings || {}),
      ...res,
    };
  } catch (e) {
    // Ignore save failures; UI state already changed locally.
  }
}

async function loadSection(section, {checked = false} = {}) {
  if (!controlPilotUnlocked) return;
  if (!contentEl) return;
  if (section === "storage") { window.pendingSettingsTab = "storage"; section = "settings"; }
  if (section === "mediapilot") section = "gallery";
  if (typeof section !== "string" || !Object.hasOwn(viewMap, section)) section = "dashboard";
  // One place every way out passes: a page can ask the user first. A hash change has asked already (checked).
  if (currentSection && !checked && window.beforeSectionLeave?.(`#${section}`) === false) {
    // The user stayed. A hand-off that was set for the section they did not open must not fire on a later visit.
    for (const name of ["pendingGenerateLora", "pendingTrainingRun", "pendingGenerateJob", "pendingDatasetJob"]) window[name] = null;
    return false;
  }
  // A move to another section adds a history entry, so Back and Forward return to it. The first page load adds none,
  // and a hash that names no section (an empty one on the first load) is replaced, so Back never stops on it.
  if (currentSection && sectionOfHash(location.hash) !== section) history[sectionOfHash(location.hash) ? "pushState" : "replaceState"](null, "", `#${section}`);
  // A route for a section that the user left before it loaded must not open later.
  if (section !== "settings") window.pendingSettingsTab = null;
  if (section !== "loras") window.pendingLorasRoute = null;
  if (section !== "datasets") window.pendingDatasetsRoute = null;
  activeScreen?.dispose();
  const screen = window.createScreenLifecycle();
  activeScreen = screen;
  currentSection = section;
  screen.onCleanup(() => viewMap[section].stop?.());
  setCopilotSectionVisibility(section);
  document.querySelectorAll(".nav a").forEach(a => { a.classList.remove("active"); a.removeAttribute("aria-current"); });
  const active = document.querySelector(`.nav a[data-section="${section}"]`);
  if (active) { active.classList.add("active"); active.setAttribute("aria-current", "page"); }
  closeSidebar();
  try {
    if (!viewCache[section]) {
      const html = await screen.text(viewMap[section].view);
      viewCache[section] = html;
    }
  } catch (error) {
    if (screen.active && controlPilotUnlocked) {
      const message = document.createElement("div");
      message.className = "card";
      message.textContent = `Could not load ${section}. Select the page again to retry.`;
      contentEl.replaceChildren(message);
    }
    return;
  }
  if (!screen.active || !controlPilotUnlocked) return;
  contentEl.innerHTML = viewCache[section];
  // run initializer
  currentSection = section;
  // Keep a "#settings/<tab>", "#models/add" or "#gallery?…" deep link until that page reads it.
  history.replaceState(null, "", (section === "settings" && location.hash.startsWith("#settings/")) || (section === "models" && location.hash === "#models/add") || (section === "gallery" && /^#gallery\?/.test(location.hash)) || (section === "loras" && /^#loras\//.test(location.hash)) || (section === "datasets" && window.pendingDatasetsRoute) ? location.hash : `#${section}`);
  window.scrollTo(0, 0);
  try {
    await viewMap[section].init(screen);
  } catch (error) {
    if (screen.active) contentEl.textContent = `Could not initialize ${section}: ${error.message || error}`;
    screen.dispose();
    return false;
  }
  if (!screen.active) return;
  // A successful mount is also the completion signal for navigation actions.
  contentEl.querySelectorAll("[data-nav-icon]").forEach(target => {
    const icon = document.querySelector(`.nav [data-section="${target.dataset.navIcon}"] .nav-icon`);
    if (icon) target.replaceChildren(icon.cloneNode(true));
  });
  return screen.active;
}

// The Copilot button needs the setting on and the Copilot service running (copilot-global.js sets copilotRunning).
function setCopilotSectionVisibility() {
  const hidden = window.controlPilotSettings?.copilot_bubble === false;
  const fab = document.getElementById("copilot-fab");
  const drawer = document.getElementById("copilot-drawer");

  if (fab) {
    // Hidden until both the settings and the status are read, so it never flashes when the setting is off.
    const off = hidden || !window.controlPilotSettings || window.copilotRunning !== true;
    // The drawer stays open when Copilot stops (it has Start), so focus on the hidden button moves to Start, or else to the theme buttons beside it.
    if (off && document.activeElement === fab) (drawer?.classList.contains("open") ? document.getElementById("copilot-drawer-start") : document.querySelector("#theme-toggle button"))?.focus?.();
    fab.hidden = off;
    fab.classList.toggle("is-hidden", off);
  }
  if (drawer) {
    if (hidden) drawer.classList.remove("open");
    drawer.hidden = hidden;
    drawer.classList.toggle("is-hidden", hidden);
  }
}

contentEl?.addEventListener("click", async event => {
  const control = event.target.closest("[data-open-section]");
  if (!control) return;
  event.preventDefault();
  const mounted = await loadSection(control.dataset.openSection);
  if (mounted && control.dataset.openBuilder !== undefined) { document.getElementById('db-fold')?.setAttribute('open', ''); document.getElementById('db-open')?.click(); }
});

// The section that a hash names, or null. "#storage" is Settings, "#mediapilot" is the Gallery.
function sectionOfHash(hash) {
  const name = String(hash || "").slice(1).split(/[/?]/)[0].replace(/^mediapilot$/, "gallery");
  return name === "storage" ? "settings" : sections.includes(name) ? name : null;
}

// Back, Forward, a bookmark or a typed hash: open the section that the hash names.
// #loras/… and #datasets/… open that page of the section.
// A page may refuse to be left: window.beforeSectionLeave (set by that page, never reset here) answers false. The old hash returns.
window.addEventListener("hashchange", event => {
  if (window.beforeSectionLeave?.(location.hash) === false) {
    history.replaceState(null, "", new URL(event.oldURL).hash || `#${currentSection}`);
    event.stopImmediatePropagation();
    return;
  }
  const loadChecked = name => loadSection(name, {checked: true});
  const section = sectionOfHash(location.hash);
  if (!section) return;
  // While the LoRAs or Datasets section still loads, its route is not read yet: the newest hash replaces it.
  if (section === "loras") { if (currentSection !== "loras") { window.pendingLorasRoute = location.hash; loadChecked("loras"); } else if (window.pendingLorasRoute) window.pendingLorasRoute = location.hash; return; }
  if (section === "datasets") {
    if (currentSection !== "datasets") { if (location.hash !== "#datasets") window.pendingDatasetsRoute = location.hash; loadChecked("datasets"); }
    else if (window.pendingDatasetsRoute) window.pendingDatasetsRoute = location.hash;
    else window.datasetsRoute?.();
    return;
  }
  if (section === currentSection) return;
  if (location.hash === "#storage") window.pendingSettingsTab = "storage";
  loadChecked(section);
});

// expose for other modules
window.loadSection = loadSection;

// damaged: the server's repair message for a damaged settings file. No password can unlock it then.
function setAuthGateVisible(visible, message = "", damaged = "") {
  if (!authGate) return;
  authGate.classList.toggle("show", visible);
  authGate.classList.toggle("damaged", !!damaged);
  if (authHint) authHint.textContent = damaged || "Enter the ControlPilot password to continue.";
  authGate.setAttribute("aria-hidden", visible ? "false" : "true");
  if (authStatus) authStatus.textContent = message || "";
  if (visible) {
    authPassword?.focus();
  } else if (authPassword) {
    authPassword.value = "";
  }
}

window.showControlPilotLogin = function (message = "ControlPilot password required") {
  controlPilotUnlocked = false;
  activeScreen?.dispose();
  window.workspaceStatus.stop();
  window.statusBar.stop();
  setAuthGateVisible(true, message);
  showDamagedSettings();
};

async function showDamagedSettings() {
  const check = showDamagedSettings.latest = (showDamagedSettings.latest || 0) + 1;
  const status = await fetchJson("/api/settings/auth/status").catch(() => null);
  // Only the newest answer counts, and none covers a page that a login unlocked meanwhile.
  if (check !== showDamagedSettings.latest) return false;
  if (status?.settings_damaged && !controlPilotUnlocked) setAuthGateVisible(true, "", status.settings_damaged);
  return !!status?.settings_damaged;
}

async function initControlPilotAuth() {
  try {
    const status = await fetchJson("/api/settings/auth/status");
    const enabled = !!(status && status.enabled);
    const authenticated = !!(status && status.authenticated);
    controlPilotUnlocked = !enabled || authenticated;
    setAuthGateVisible(enabled && !authenticated, "", status?.settings_damaged || "");
    return controlPilotUnlocked;
  } catch (e) {
    controlPilotUnlocked = true;
    setAuthGateVisible(false);
    return true;
  }
}

function formatHMS(totalSeconds) {
  const s = Math.max(0, totalSeconds | 0);
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const hh = String(Math.min(99, hours)).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function setShutdownNoticeVisible(visible) {
  const wrap = document.getElementById("shutdown-notice");
  if (!wrap) return;
  wrap.style.display = visible ? "flex" : "none";
}

function setShutdownNoticeTime(secondsRemaining) {
  const el = document.getElementById("shutdown-notice-time");
  if (!el) return;
  el.textContent = formatHMS(secondsRemaining);
}

function stopShutdownNoticeCountdown() {
  if (shutdownNoticeCountdownTimer) clearInterval(shutdownNoticeCountdownTimer);
  shutdownNoticeCountdownTimer = null;
}

function startShutdownNoticeCountdown(initialSeconds) {
  stopShutdownNoticeCountdown();
  const start = Date.now();
  const initial = Math.max(0, initialSeconds | 0);
  setShutdownNoticeTime(initial);
  shutdownNoticeCountdownTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - start) / 1000);
    const remaining = Math.max(0, initial - elapsed);
    setShutdownNoticeTime(remaining);
    if (remaining <= 0) stopShutdownNoticeCountdown();
  }, 1000);
}

async function cancelShutdownFromNotice() {
  try {
    await fetchJson("/api/shutdown/cancel", { method: "POST" });
    // UI will refresh on next poll, but hide immediately for responsiveness.
    setShutdownNoticeVisible(false);
    stopShutdownNoticeCountdown();
  } catch (e) {
    alert(`Failed to cancel shutdown: ${e.message || e}`);
  }
}

async function initShutdownNotice() {
  const wrap = document.getElementById("shutdown-notice");
  const btnCancel = document.getElementById("shutdown-notice-cancel");
  const btnView = document.getElementById("shutdown-notice-view");
  if (!wrap || !btnCancel || !btnView) return;

  if (!btnCancel.dataset.bound) {
    btnCancel.dataset.bound = "1";
    btnCancel.addEventListener("click", () => {
      if (!confirm(btnCancel.dataset.failed === "true" ? "Dismiss the shutdown error?" : "Cancel the scheduled shutdown?")) return;
      cancelShutdownFromNotice();
    });
  }

  if (!btnView.dataset.bound) {
    btnView.dataset.bound = "1";
    btnView.addEventListener("click", () => {
      if (window.loadSection) window.loadSection("dashboard");
    });
  }

  const poll = async () => {
    try {
      const st = await fetchJson("/api/shutdown/status");
      const failed = !!(st && st.error);
      const label = wrap.querySelector(".label");
      if (label) label.textContent = failed ? "Shutdown failed" : "Shutdown in";
      const timeEl = document.getElementById("shutdown-notice-time");
      if (timeEl) timeEl.hidden = failed;
      btnCancel.textContent = failed ? "Dismiss" : "Cancel";
      btnCancel.dataset.failed = String(failed);
      if (failed) {
        setShutdownNoticeVisible(true);
        stopShutdownNoticeCountdown();
      } else if (st && st.scheduled) {
        setShutdownNoticeVisible(true);
        const seconds = st.time_remaining || 0;
        startShutdownNoticeCountdown(seconds);
      } else {
        setShutdownNoticeVisible(false);
        stopShutdownNoticeCountdown();
      }
    } catch (e) {
      // Ignore transient errors; keep last known UI.
    }
  };

  // Avoid duplicate poll loops.
  if (shutdownNoticePollTimer) clearInterval(shutdownNoticePollTimer);
  await poll();
  shutdownNoticePollTimer = setInterval(poll, 10_000);
}

// Event wiring
if (burger) {
  burger.addEventListener("click", () => {
    sidebar?.classList.toggle("open");
    overlay?.classList.toggle("show");
    const open = !!sidebar?.classList.contains("open");
    document.body.classList.toggle("navigation-open", open);
    burger.setAttribute("aria-expanded", String(open));
  });
}
if (overlay) overlay.addEventListener("click", closeSidebar);
if (sidebar) {
  sidebar.querySelectorAll("a[data-section]").forEach(a => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      const target = a.dataset.section;
      if (target) loadSection(target);
    });
  });
}
if (themeToggle) {
  themeToggle.addEventListener("click", event => {
    const choice = event.target.closest("[data-theme-choice]");
    if (!choice) return;
    setTheme(choice.dataset.themeChoice);
    persistUiSettings();
  });
}
if (sidebarCompactToggle) {
  sidebarCompactToggle.addEventListener("click", () => {
    const compact = sidebar?.classList.contains("compact");
    setSidebarCompact(!compact);
    persistUiSettings();
  });
}
if (authLoginBtn && !authLoginBtn.dataset.bound) {
  authLoginBtn.dataset.bound = "1";
  authLoginBtn.addEventListener("click", async () => {
    const password = authPassword?.value || "";
    if (!password.trim()) {
      if (authStatus) authStatus.textContent = "Enter the password.";
      authPassword?.focus();
      return;
    }
    authLoginBtn.disabled = true;
    if (authStatus) authStatus.textContent = "Unlocking...";
    try {
      await fetchJson("/api/settings/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      await window.refreshControlPilotSettings();
      controlPilotUnlocked = true;
      setAuthGateVisible(false);
      window.workspaceStatus.start();
      window.statusBar.start();
      initShutdownNotice();
      loadSection(currentSection || initialSection);
    } catch (e) {
      if (!await showDamagedSettings() && authStatus) authStatus.textContent = e.message || String(e);
    } finally {
      authLoginBtn.disabled = false;
    }
  });
}
if (authPassword && !authPassword.dataset.bound) {
  authPassword.dataset.bound = "1";
  authPassword.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      authLoginBtn?.click();
    }
  });
}
window.addEventListener("resize", updateSidebarNavTooltips);
systemDark?.addEventListener?.("change", () => {
  if (themePreference === "system") renderTheme();
});

// Init theme & default section
(async function init() {
  let savedTheme = null;
  try { savedTheme = localStorage.getItem("theme"); } catch (e) {}
  setTheme(savedTheme);
  updateSidebarNavTooltips();
  const unlocked = await initControlPilotAuth();
  if (!unlocked) return;
  await window.refreshControlPilotSettings();
  window.workspaceStatus.start();
  window.statusBar.start();
  initShutdownNotice();
  loadSection(initialSection);
})();
