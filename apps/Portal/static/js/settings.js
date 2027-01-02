const SECRET_MASK = "**********";  // shown for a saved secret; the real value never reaches the browser

window.initSettings = async function (screen = window.createScreenLifecycle()) {
  const els = {
    passwordEnabled: document.getElementById("settings-password-enabled"),
    passwordInput: document.getElementById("settings-password"),
    passwordSave: document.getElementById("settings-password-save"),
    passwordStatus: document.getElementById("settings-password-status"),
    logout: document.getElementById("settings-logout"),
    hfInput: document.getElementById("settings-hf-token"),
    hfSave: document.getElementById("settings-hf-save"),
    hfClear: document.getElementById("settings-hf-clear"),
    hfStatus: document.getElementById("settings-hf-status"),
    copilotInput: document.getElementById("settings-copilot-token"),
    copilotSave: document.getElementById("settings-copilot-save"),
    copilotClear: document.getElementById("settings-copilot-clear"),
    copilotStatus: document.getElementById("settings-copilot-status"),
    themes: document.querySelectorAll('input[name="settings-theme"]'),
    sidebarCompact: document.getElementById("settings-sidebar-compact"),
    startModel: document.getElementById("settings-start-model"),
    notificationsBubble: document.getElementById("settings-notifications-bubble"),
    copilotBubble: document.getElementById("settings-copilot-bubble"),
    uiStatus: document.getElementById("settings-ui-status"),
    shutdownMode: document.getElementById("settings-shutdown-mode"),
    shutdownHours: document.getElementById("settings-shutdown-hours"),
    shutdownMins: document.getElementById("settings-shutdown-mins"),
    shutdownSecs: document.getElementById("settings-shutdown-secs"),
    shutdownSave: document.getElementById("settings-shutdown-save"),
    shutdownStatus: document.getElementById("settings-shutdown-status"),
    jupyterToken: document.getElementById("settings-jupyter-token"),
    jupyterOrigin: document.getElementById("settings-jupyter-origin"),
    jupyterSave: document.getElementById("settings-jupyter-save"),
    jupyterStatus: document.getElementById("settings-jupyter-status"),
    copilotAllowUrls: document.getElementById("settings-copilot-allow-urls"),
    reviewPins: document.getElementById("settings-review-pins"),
    reviewPinsNote: document.getElementById("settings-review-pins-note"),
    reminderOn: document.getElementById("settings-reminder-on"),
    reminderUsd: document.getElementById("settings-reminder-usd"),
    reminderStatus: document.getElementById("settings-reminder-status"),
  };

  const tabs = [...document.querySelectorAll('.settings-tabs [role="tab"]')];
  const tabName = tab => tab.id.slice("settings-tab-".length);
  const shown = new Set();
  let onMcpTabChange = () => {};
  // Data for a tab loads the first time the tab is shown, not on every Settings open.
  // Spending changes by the hour and its request can fail, so it loads again on every visit.
  function firstShown(name) {
    if (name === "spending") loadSpending();
    if (shown.has(name)) return;
    shown.add(name);
    if (name === "storage") window.storagePage?.init(screen.latest("storage"));
    if (name === "keys") loadProviders();
  }
  function selectTab(selected, { focus = false } = {}) {
    const name = tabName(selected);
    onMcpTabChange(name === "mcp");
    tabs.forEach(tab => {
      const active = tab === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
    });
    window.history?.replaceState(null, "", `#settings/${name}`);
    if (focus) selected.focus();
    // On a phone the tab row scrolls sideways; keep the selected tab in view.
    selected.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    firstShown(name);
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => selectTab(tab));
    tab.addEventListener("keydown", event => {
      let next;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = tabs.length - 1;
      if (next === undefined) return;
      event.preventDefault();
      selectTab(tabs[next], { focus: true });
    });
  });
  // Route: a pending tab (set by another page) wins, then #settings/<tab>, then General.
  const requestedTab = window.pendingSettingsTab || ((location.hash || "").match(/^#settings\/([a-z-]+)/) || [])[1];
  window.pendingSettingsTab = null;
  const initialTab = tabs.find(tab => tabName(tab) === requestedTab) || tabs[0];
  const back = document.getElementById("settings-back-models");
  back.hidden = window.settingsReturnSection !== "models";
  back.onclick = event => {
    event.preventDefault();
    window.returningToModels = true;
    window.loadSection("models");
  };
  window.settingsReturnSection = null;

  const comfy = Object.fromEntries(["enabled", "save", "status", "url", "generate", "revoke", "token-status", "token-result", "token", "copy", "example"].map(name => [name, document.getElementById(`settings-comfy-${name}`)]));

  function renderComfy(access, passwordEnabled) {
    comfy.enabled.checked = !!access.enabled;
    comfy.status.textContent = access.enabled ? "Protection enabled. Use the gateway URL." : "Protection off. Existing access is unchanged.";
    comfy.generate.textContent = access.token_set ? "Replace API token" : "Generate API token";
    comfy.revoke.disabled = !access.token_set;
    comfy["token-status"].textContent = access.token_set ? "API token configured." : "No API token configured.";
    comfy.url.value = new URL("/comfy/", location.origin).href;
    comfy.example.value = `curl -H "Authorization: Bearer $COMFY_API_TOKEN" "${comfy.url.value}system_stats"`;
    if (!passwordEnabled) comfy.status.textContent += " Set a ControlPilot password before enabling protection.";
  }

  function settingsError(error) {
    try { return JSON.parse(error.message).detail || error.message; }
    catch (_) { return error.message || String(error); }
  }

  async function updateComfy(url, method, body) {
    for (const key of ["save", "generate", "revoke"]) comfy[key].disabled = true;
    comfy["token-result"].hidden = true;
    comfy.token.value = "";
    comfy.status.textContent = "Applying…";
    try {
      const result = await screen.json(url, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      await refresh('comfy');
      if (result.token) {
        comfy.token.value = result.token;
        comfy["token-result"].hidden = false;
      }
    } catch (error) {
      if (!screen.active) return;
      // A failed service start can still leave the protection policy applied.
      try { await refresh('comfy'); } catch (_) { if (!screen.active) return; /* Preserve the original error. */ }
      comfy.status.textContent = settingsError(error);
    } finally {
      if (!screen.active) return;
      comfy.save.disabled = false;
      comfy.generate.disabled = false;
    }
  }

  comfy.save.addEventListener("click", () => updateComfy("/api/settings/comfy/protection", "POST", { enabled: comfy.enabled.checked }));
  comfy.generate.addEventListener("click", () => updateComfy("/api/settings/comfy/token", "POST"));
  comfy.revoke.addEventListener("click", () => updateComfy("/api/settings/comfy/token", "DELETE"));
  comfy.copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(comfy.token.value);
      comfy["token-status"].textContent = "Token copied.";
    } catch (_) {
      if (!screen.active) return;
      comfy.token.select();
      comfy["token-status"].textContent = "Token selected. Copy it manually.";
    }
  });

  async function refresh(section = 'all') {
    const updates = name => section === 'all' || section === name;
    const [settings, hf, copilot] = await Promise.all([
      screen.json("/api/settings"),
      screen.json("/api/hf-token"),
      screen.json("/api/copilot/token"),
    ]);
    screen.check();
    window.controlPilotSettings = settings || {};
    if (updates('comfy')) renderComfy(settings.comfy_access || {}, settings.password_enabled);
    if (updates('password') && els.passwordEnabled) els.passwordEnabled.checked = !!(settings && settings.password_enabled);
    if (updates('general')) els.themes.forEach(input => { input.checked = input.value === (["light", "dark"].includes(settings.theme) ? settings.theme : "system"); });
    if (updates('general') && els.sidebarCompact) els.sidebarCompact.checked = !!(settings && settings.sidebar_compact);
    // The model list asks ComfyUI and can take long: the rest of the page fills first, and Save leaves the setting alone until it is read.
    if (updates('general')) readSaved(settings);
    showReviewNote();  // after readSaved: it needs the switch and the password state
    if (updates('general') && els.startModel) fillStartModel(settings?.starting_base_model).catch(() => {});  // a closed screen ends it
    if (updates('general')) {
      els.notificationsBubble.checked = settings.notifications_bubble !== false;
      els.copilotBubble.checked = settings.copilot_bubble !== false;
    }
    if (updates('shutdown') && els.shutdownMode) els.shutdownMode.value = (settings && settings.shutdown_mode) || "";
    if (updates('shutdown') && els.shutdownHours) els.shutdownHours.value = String((settings && settings.shutdown_default_hours) ?? 0);
    if (updates('shutdown') && els.shutdownMins) els.shutdownMins.value = String((settings && settings.shutdown_default_mins) ?? 1);
    if (updates('shutdown') && els.shutdownSecs) els.shutdownSecs.value = String((settings && settings.shutdown_default_secs) ?? 0);
    if (updates('general') && els.copilotAllowUrls) els.copilotAllowUrls.checked = !!(settings && settings.copilot_allow_all_urls);
    if (updates('jupyter') && els.jupyterOrigin) els.jupyterOrigin.value = (settings && settings.jupyter_allow_origin_pat) || "";
    if (updates('password') && els.passwordInput) {
      els.passwordInput.value = "";
      els.passwordInput.placeholder = settings && settings.password_enabled
        ? SECRET_MASK
        : "Set ControlPilot password";
    }
    if (updates('hf') && els.hfInput) {
      els.hfInput.value = "";
      els.hfInput.placeholder = hf?.set ? SECRET_MASK : "Enter a token";
      document.getElementById("settings-hf-saved").textContent = hf?.set ? "Token saved" : "No token saved";
    }
    if (updates('copilot') && els.copilotInput) {
      els.copilotInput.value = "";
      els.copilotInput.placeholder = copilot && copilot.set ? SECRET_MASK : "COPILOT_GITHUB_TOKEN";
    }
    if (updates('jupyter') && els.jupyterToken) {
      els.jupyterToken.value = "";
      els.jupyterToken.placeholder = settings && settings.jupyter_token_set
        ? SECRET_MASK
        : "Leave empty to regenerate on restart";
    }
  }


  const providerNames = ["openai", "gemini", "grok"];
  const prov = (id, part) => document.getElementById(`settings-prov-${id}-${part}`);
  function renderProvider(id, configured) {
    const state = prov(id, "state");
    state.textContent = configured ? "Set" : "Not set";
    state.className = configured ? "pill ok" : "pill";
    prov(id, "input").value = "";
    prov(id, "input").placeholder = configured ? SECRET_MASK : "Paste a key";
    prov(id, "remove").disabled = !configured;
  }
  async function loadProviders() {
    try {
      const result = await screen.json("/api/tagpilot/providers");
      const configured = Object.fromEntries((result.providers || []).map(item => [item.id, !!item.configured]));
      providerNames.forEach(id => renderProvider(id, configured[id]));
    } catch (error) {
      if (!screen.active) return;
      providerNames.forEach(id => { prov(id, "state").textContent = "Unknown"; prov(id, "status").textContent = `Could not read key status: ${settingsError(error)}`; });
    }
  }
  async function saveProviderKey(id, clear) {
    const key = clear ? "" : prov(id, "input").value.trim();
    const status = prov(id, "status");
    if (!clear && key === SECRET_MASK) { prov(id, "input").value = ""; return; }
    if (!clear && !key) { status.textContent = "Enter a key."; prov(id, "input").focus(); return; }
    status.textContent = clear ? "Removing…" : "Saving…";
    try {
      const result = await screen.json(`/api/tagpilot/providers/${id}/key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: key }),
      });
      renderProvider(id, !!result.configured);
      status.textContent = clear ? "Key removed." : "Key saved.";
    } catch (error) {
      if (screen.active) status.textContent = settingsError(error);
    }
  }
  providerNames.forEach(id => {
    prov(id, "save").addEventListener("click", () => saveProviderKey(id, false));
    prov(id, "remove").addEventListener("click", () => saveProviderKey(id, true));
  });

  const usd = value => (Number.isFinite(value) ? `$${value.toFixed(2)}` : "Not available");
  let spendingRequest = 0;
  async function loadSpending() {
    const request = ++spendingRequest;
    const empty = document.getElementById("settings-spend-empty"), rows = document.getElementById("settings-spend-rows");
    const status = document.getElementById("settings-spend-status");
    const calm = message => { empty.textContent = message; empty.hidden = false; rows.hidden = true; status.textContent = ""; };
    try {
      const run = await screen.json("/api/runpod/status");
      if (request !== spendingRequest) return;
      if (!run.enabled) return calm("This workspace is not running on RunPod, so there is no hourly rate to show. If you use another host, check its billing page.");
      if (!run.available) return calm("RunPod did not return spending details right now. Try again later, or check your RunPod billing page.");
      document.getElementById("settings-spend-rate").textContent = Number.isFinite(run.hourly_usd) ? `${usd(run.hourly_usd)} per hour` : "Not available";
      document.getElementById("settings-spend-session").textContent = usd(run.session_estimate_usd);
      document.getElementById("settings-spend-today").textContent = run.billing?.available ? usd(run.billing.total_usd) : "Not available";
      document.getElementById("settings-spend-week").textContent = run.billing_week?.available ? usd(run.billing_week.total_usd) : "Not available";
      empty.hidden = true; rows.hidden = false;
      status.textContent = "The session figure is an estimate: hours on times the hourly rate.";
    } catch (error) {
      if (screen.active && request === spendingRequest) calm("Could not load spending details. Check that the pod service is running.");
    }
  }

  async function savePassword() {
    const enabled = !!els.passwordEnabled?.checked;
    const password = els.passwordInput?.value || "";
    if (els.passwordStatus) els.passwordStatus.textContent = "Saving...";
    try {
      await screen.json("/api/settings/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled, password }),
      });
      if (els.passwordStatus) {
        els.passwordStatus.textContent = enabled ? "Protection enabled." : "Protection disabled.";
      }
      await refresh('password');
    } catch (e) {
      if (!screen.active) return;
      if (els.passwordStatus) els.passwordStatus.textContent = settingsError(e);
    }
  }

  async function saveToken(url, inputEl, statusEl, successText, clear = false) {
    const token = clear ? "" : ((inputEl && inputEl.value) || "").trim();
    if (!clear && token === SECRET_MASK) { inputEl.value = ""; return false; }  // the mask is never a token
    if (!clear && !token) {
      if (statusEl) statusEl.textContent = "Enter a token.";
      inputEl?.focus();
      return false;
    }
    if (statusEl) statusEl.textContent = clear ? "Clearing..." : "Saving...";
    try {
      await screen.json(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (statusEl) statusEl.textContent = successText;
      return true;
    } catch (e) {
      if (!screen.active) return;
      if (statusEl) statusEl.textContent = e.message || String(e);
      return false;
    }
  }

  // Installed base models for the select. A saved model that is not installed now stays as its own option, so a save keeps it.
  async function fillStartModel(current) {
    let installed;
    const note = document.getElementById("settings-start-model-note");
    els.startModel.disabled = true;
    try {
      const options = await screen.json("/api/generate/options");
      if (!Array.isArray(options?.families) || !options.families.every(f => f && Array.isArray(f.base_models))) throw new Error("The model list was incomplete.");
      // The same families Generate can use: FLUX.1 only with all its files.
      installed = options.families.filter(f => !(f.id === "flux1" && f.missing?.length))
        .flatMap(f => f.base_models.filter(m => m && typeof m.id === "string" && m.installed).map(m => ({id: m.id, label: m.label || m.id})));
    } catch (error) {
      screen.check();  // not read: the select stays off, and Save leaves the saved value alone
      els.startModel.replaceChildren(new Option(typeof current === "string" && current ? current : "Automatic", ""));
      if (note) note.textContent = "The installed models could not be read. Your choice is kept.";
      return;
    }
    els.startModel.disabled = false;
    if (note) note.textContent = "";
    const gone = typeof current === "string" && current && !installed.some(m => m.id === current) ? [new Option(`${current} (not installed; Generate uses Automatic)`, current)] : [];
    els.startModel.replaceChildren(new Option("Automatic", ""), ...installed.map(m => new Option(m.label, m.id)), ...gone);
    els.startModel.value = typeof current === "string" && current ? current : "";
  }

  // Every general control saves when it changes. Saves run one at a time, and each one sends the
  // controls as they are when it starts, so the latest change wins and no change is lost.
  const autosaveControls = [...els.themes, els.sidebarCompact, els.startModel, els.notificationsBubble, els.copilotBubble,
    els.copilotAllowUrls, els.reviewPins, els.reminderOn, els.reminderUsd].filter(Boolean);
  let saved = null, saving = false, dirty = false;
  // Until the settings are read, a change would save defaults over the real values.
  autosaveControls.forEach(control => { control.disabled = true; });
  const uiKeys = ["theme", "sidebar_compact", "starting_base_model", "notifications_bubble", "copilot_bubble", "spending_reminder_usd"];
  const reminderAmount = () => {
    if (!els.reminderOn?.checked) return null;
    const value = els.reminderUsd.value.trim() === "" ? NaN : Number(els.reminderUsd.value);
    return Number.isFinite(value) && value > 0 ? value : undefined;  // undefined: not a valid amount, nothing to save
  };
  function readControls() {
    const now = {
      theme: [...els.themes].find(input => input.checked)?.value || "system",
      sidebar_compact: !!els.sidebarCompact?.checked,
      notifications_bubble: !!els.notificationsBubble.checked,
      copilot_bubble: !!els.copilotBubble.checked,
      allow_all_urls: !!els.copilotAllowUrls?.checked,
      review_pins: !!els.reviewPins?.checked,
    };
    // A select that was not read stays out of the request, so the saved model is kept.
    if (els.startModel && !els.startModel.disabled) now.starting_base_model = els.startModel.value || null;
    const reminder = reminderAmount();
    if (reminder !== undefined) now.spending_reminder_usd = reminder;
    return now;
  }
  function readSaved(settings) {
    saved = {
      theme: ["light", "dark"].includes(settings?.theme) ? settings.theme : "system",
      sidebar_compact: !!settings?.sidebar_compact,
      notifications_bubble: settings?.notifications_bubble !== false,
      copilot_bubble: settings?.copilot_bubble !== false,
      allow_all_urls: !!settings?.copilot_allow_all_urls,
      review_pins: settings?.review_pins === true || settings?.review_pins_env === true,
      starting_base_model: typeof settings?.starting_base_model === "string" && settings.starting_base_model ? settings.starting_base_model : null,
      spending_reminder_usd: Number.isFinite(settings?.spending_reminder_usd) && settings.spending_reminder_usd > 0 ? settings.spending_reminder_usd : null,
    };
    for (const control of autosaveControls) if (control !== els.startModel) control.disabled = false;
    // LP_REVIEW=1 keeps the pins on whatever the switch says, so the switch shows on and does not move.
    if (els.reviewPins) { els.reviewPins.checked = saved.review_pins; els.reviewPins.disabled = settings?.review_pins_env === true; }
    if (saved.spending_reminder_usd !== null) els.reminderUsd.value = String(saved.spending_reminder_usd);
    if (els.reminderOn) els.reminderOn.checked = saved.spending_reminder_usd !== null;
  }
  function showControl(key, value) {
    if (key === "theme") els.themes.forEach(input => { input.checked = input.value === value; });
    if (key === "sidebar_compact") els.sidebarCompact.checked = value;
    if (key === "notifications_bubble") els.notificationsBubble.checked = value;
    if (key === "copilot_bubble") els.copilotBubble.checked = value;
    if (key === "allow_all_urls") els.copilotAllowUrls.checked = value;
    if (key === "review_pins") { els.reviewPins.checked = value; showReviewNote(); }
    if (key === "starting_base_model") els.startModel.value = value || "";
    if (key === "spending_reminder_usd") { els.reminderOn.checked = value !== null; if (value !== null) els.reminderUsd.value = String(value); }
  }
  const saveGroups = [
    { url: "/api/settings/ui", keys: uiKeys, body: snap => Object.fromEntries(["theme", "sidebar_compact", "starting_base_model", "notifications_bubble", "copilot_bubble", "spending_reminder_usd"].filter(key => key in snap).map(key => [key, snap[key]])),
      apply: fields => { window.applyControlPilotUiSettings?.(fields); window.statusBar?.showReminder?.(); } },
    { url: "/api/settings/copilot-defaults", keys: ["allow_all_urls"], body: snap => ({ allow_all_urls: snap.allow_all_urls }),
      apply: fields => window.applyCopilotDrawerDefaults?.({ copilot_allow_all_urls: fields.allow_all_urls }) },
    // The server adds the Feedback button to each page it sends, so a saved change reloads this page once the saves end.
    { url: "/api/settings/review-pins", keys: ["review_pins"], body: snap => ({ enabled: snap.review_pins }),
      apply: fields => { reloadForPins = fields.review_pins !== pinsOnPage(); } },
  ];
  let reloadForPins = false;
  const pinsOnPage = () => !!document.querySelector('script[src^="/review/pin-feedback.js"]');
  function showReviewNote() {
    if (!els.reviewPinsNote) return;
    const cfg = window.controlPilotSettings || {};
    // Another tab, or a save that ended after the person left Settings, can leave this page out of step.
    const stale = !cfg.review_pins_env && saved && saved.review_pins === els.reviewPins.checked && saved.review_pins !== pinsOnPage();
    const open = !cfg.review_pins_env && els.reviewPins.checked && !cfg.password_enabled;
    els.reviewPinsNote.className = open && !stale ? "settings-warn" : "";
    els.reviewPinsNote.textContent = cfg.review_pins_env ? "On because LP_REVIEW=1 is set."
      : stale ? "Reload the page to apply it."
      : open ? "No password: anyone with this address can read and add comments." : "";
  }
  async function runSaves() {
    if (saving || !saved) return;
    saving = true;
    const failed = new Map();  // status line -> fields whose save failed; the error stays until they save
    try {
      while (dirty && screen.active) {
        dirty = false;
        const snap = readControls();
        for (const group of saveGroups) {
          const changed = group.keys.filter(key => key in snap && snap[key] !== saved[key]);
          if (!changed.length) continue;
          const status = changed.every(key => key === "spending_reminder_usd") ? els.reminderStatus : els.uiStatus;
          if (!failed.get(status)?.size) status.textContent = "Saving…";
          try {
            const res = await screen.json(group.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(group.body(snap)) });
            // The server's answer is what it stored; a field it leaves out was stored as sent.
            const keys = group.keys.filter(key => key in snap), now = readControls();
            for (const key of keys) saved[key] = res && key in res ? res[key] : snap[key];
            // Show and apply each saved field the person has not changed since; a newer choice waits for its own save.
            const current = keys.filter(key => now[key] === snap[key]);
            current.forEach(key => { if (saved[key] !== snap[key]) showControl(key, saved[key]); });
            if (current.length) group.apply(Object.fromEntries(current.map(key => [key, saved[key]])));
            changed.forEach(key => failed.get(status)?.delete(key));
            if (!failed.get(status)?.size) status.textContent = "Saved.";
          } catch (error) {
            if (!screen.active) return;
            // Put back what was not saved, unless the person already changed that control again.
            const now = readControls();
            const reverted = changed.filter(key => now[key] === snap[key]);
            reverted.forEach(key => showControl(key, saved[key]));
            if (reverted.length) group.apply(Object.fromEntries(reverted.map(key => [key, saved[key]])));
            status.textContent = `Could not save: ${settingsError(error)}`;
            if (!failed.has(status)) failed.set(status, new Set());
            changed.forEach(key => failed.get(status).add(key));
          }
        }
      }
    } finally {
      saving = false;
      // A reload would hide the error of another failed save: the note then asks for the reload.
      if (reloadForPins && screen.active && ![...failed.values()].some(keys => keys.size)) location.reload();
      else if (screen.active) showReviewNote();
    }
  }
  function changed() {
    if (!els.reminderOn?.checked || reminderAmount() !== undefined) els.reminderStatus.textContent = "";
    else els.reminderStatus.textContent = "Enter an amount above 0.";
    // Theme and sidebar apply at once; the save follows.
    window.applyControlPilotUiSettings?.({ theme: readControls().theme, sidebar_compact: !!els.sidebarCompact?.checked });
    showReviewNote();
    dirty = true;
    runSaves();
  }
  for (const control of autosaveControls) control.addEventListener("change", changed);

  async function saveShutdownDefaults() {
    if (els.shutdownStatus) els.shutdownStatus.textContent = "Saving...";
    try {
      await screen.json("/api/settings/shutdown-defaults", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shutdown_mode: els.shutdownMode?.value || "",
          hours: Number(els.shutdownHours?.value || 0),
          mins: Number(els.shutdownMins?.value || 0),
          secs: Number(els.shutdownSecs?.value || 0),
        }),
      });
      if (els.shutdownStatus) els.shutdownStatus.textContent = "Shutdown defaults saved.";
      if (typeof window.refreshControlPilotSettings === "function") {
        await refresh('shutdown');
      }
    } catch (e) {
      if (!screen.active) return;
      if (els.shutdownStatus) els.shutdownStatus.textContent = e.message || String(e);
    }
  }

  // clear: remove the token. Otherwise an empty field or the mask keeps the saved token (no token is sent).
  async function saveJupyterSettings(clear = false) {
    const typed = (els.jupyterToken?.value ?? "").trim();
    const body = { allow_origin_pat: els.jupyterOrigin?.value || "" };
    if (clear) body.token = "";
    else if (typed && typed !== SECRET_MASK) body.token = typed;
    if (els.jupyterStatus) els.jupyterStatus.textContent = "Saving and restarting Jupyter...";
    try {
      await screen.json("/api/settings/jupyter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (els.jupyterStatus) els.jupyterStatus.textContent = "Jupyter settings saved and service restarted.";
      await refresh('jupyter');
    } catch (e) {
      if (!screen.active) return;
      if (els.jupyterStatus) els.jupyterStatus.textContent = e.message || String(e);
    }
  }

  if (els.passwordSave && !els.passwordSave.dataset.bound) {
    els.passwordSave.dataset.bound = "1";
    els.passwordSave.addEventListener("click", savePassword);
  }
  if (els.logout && !els.logout.dataset.bound) {
    els.logout.dataset.bound = "1";
    els.logout.addEventListener("click", async () => {
      try {
        await screen.json("/api/settings/auth/logout", { method: "POST" });
      } catch (e) {
        if (!screen.active) return;
        // Ignore and show login either way.
      }
      if (typeof window.showControlPilotLogin === "function") {
        window.showControlPilotLogin("Logged out.");
      }
    });
  }
  if (els.hfSave && !els.hfSave.dataset.bound) {
    els.hfSave.dataset.bound = "1";
    els.hfSave.addEventListener("click", async () => {
      try {
        if (!await saveToken("/api/hf-token", els.hfInput, els.hfStatus, "HF_TOKEN saved.")) return;
        await refresh('hf');
      } catch (error) {
        if (screen.active) els.hfStatus.textContent = settingsError(error);
      }
    });
  }
  if (els.hfClear && !els.hfClear.dataset.bound) {
    els.hfClear.dataset.bound = "1";
    els.hfClear.addEventListener("click", async () => {
      try {
        if (!await saveToken("/api/hf-token", els.hfInput, els.hfStatus, "HF_TOKEN cleared.", true)) return;
        await refresh('hf');
      } catch (error) {
        if (screen.active) els.hfStatus.textContent = settingsError(error);
      }
    });
  }
  if (els.copilotSave && !els.copilotSave.dataset.bound) {
    els.copilotSave.dataset.bound = "1";
    els.copilotSave.addEventListener("click", async () => {
      try {
        if (!await saveToken("/api/copilot/token", els.copilotInput, els.copilotStatus, "Copilot token saved.")) return;
        await screen.json("/api/settings/copilot/restart", { method: "POST" });
        if (els.copilotStatus) els.copilotStatus.textContent = "Copilot token saved and sidecar restarted.";
        await refresh('copilot');
      } catch (error) {
        if (screen.active) els.copilotStatus.textContent = settingsError(error);
      }
    });
  }
  if (els.copilotClear && !els.copilotClear.dataset.bound) {
    els.copilotClear.dataset.bound = "1";
    els.copilotClear.addEventListener("click", async () => {
      try {
        if (!await saveToken("/api/copilot/token", els.copilotInput, els.copilotStatus, "Copilot token cleared.", true)) return;
        await screen.json("/api/settings/copilot/restart", { method: "POST" });
        if (els.copilotStatus) els.copilotStatus.textContent = "Copilot token cleared and sidecar restarted.";
        await refresh('copilot');
      } catch (error) {
        if (screen.active) els.copilotStatus.textContent = settingsError(error);
      }
    });
  }
  if (els.shutdownSave && !els.shutdownSave.dataset.bound) {
    els.shutdownSave.dataset.bound = "1";
    els.shutdownSave.addEventListener("click", saveShutdownDefaults);
  }
  if (els.jupyterSave && !els.jupyterSave.dataset.bound) {
    els.jupyterSave.dataset.bound = "1";
    els.jupyterSave.addEventListener("click", () => saveJupyterSettings(false));
    document.getElementById("settings-jupyter-clear")?.addEventListener("click", () => saveJupyterSettings(true));
  }

  const mcpElements = new Map([...document.querySelectorAll('[id^="settings-mcp-"]')].map(element => [element.id.slice('settings-mcp-'.length), element]));
  const mcp = name => mcpElements.get(name);
  let mcpCsrf = '';
  const mcpOrigin = new URL(location.origin);
  const mcpSecure = mcpOrigin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(mcpOrigin.hostname);
  let mcpEditing = null, mcpBusy = false, mcpTesting = false, mcpLoaded = false, mcpAvailable = false, mcpView = 0;
  const mcpSelected = name => [...mcp(name).querySelectorAll('input:checked')].map(input => input.value);
  function clearMcpSecrets() {
    for (const name of ['password', 'new-password', 'confirm-password', 'token', 'instructions']) mcp(name).value = '';
    mcp('token-result').hidden = true;
    mcp('test-result').textContent = '';
    mcp('test').disabled = true;
  }
  function mcpControls() {
    mcp('create').disabled = mcpBusy || !mcpAvailable || !mcpSecure;
    mcp('save').disabled = mcpBusy || !mcpSecure || !mcpCsrf || (!mcpAvailable && !mcp('enabled').checked);
    mcp('set-password').disabled = mcpBusy || !mcpSecure;
    mcp('apply-budget').disabled = mcp('create').disabled;
    mcp('test').disabled = mcpBusy || !mcpCsrf || mcpTesting || !mcp('token').value;
  }
  function mcpSetupText(token) {
    const common = `Add an MCP server named "lora-pilot" to this agent.
Transport: Streamable HTTP
URL: ${mcp('url').value}
Authorization header: Bearer ${token}
Keep this credential in private configuration. Do not echo it or commit it.
Connect and list the available tools.`;
    if (mcp('agent').value !== 'codex') return common;
    return common + `

For Codex, add this to ~/.codex/config.toml:
[mcp_servers.lora-pilot]
url = ${JSON.stringify(mcp('url').value)}
bearer_token_env_var = "LORA_PILOT_MCP_TOKEN"

Store the token above as LORA_PILOT_MCP_TOKEN in the environment that launches Codex.
Restart the MCP connection after configuring it. Use bearer authentication, not OAuth login.
List the tools, then call workspace_status if that permission is enabled. Report the actual result.`;
  }
  async function refreshMcpDiagnostics() {
    const request = screen.latest('mcp-diagnostics');
    try {
      const value = await request.json('/api/settings/mcp-diagnostics');
      request.check();
      mcp('diagnostics').replaceChildren();
      for (const item of value.checks || []) {
        const row = document.createElement('p'), title = document.createElement('strong');
        title.textContent = `${item.state === 'pass' ? 'Ready' : 'Needs attention'}: ${item.label}. `;
        row.append(title, document.createTextNode(item.message));
        mcp('diagnostics').append(row);
      }
      if (!mcpCsrf && value.execution_blockers?.length) {
        const row = document.createElement('p');
        row.textContent = 'Execution unavailable. ' + value.execution_blockers.join(' ');
        mcp('diagnostics').append(row);
      }
      if (value.build?.revision) {
        const build = document.createElement('p'); build.className = 'settings-note';
        build.textContent = `Running build ${value.build.revision.slice(0, 8)}`;
        mcp('diagnostics').append(build);
      }
    } catch (error) {
      if (request.active) mcp('diagnostics').textContent = `Could not check setup: ${settingsError(error)}`;
    }
  }
  const gib = 1024 ** 3;
  let readScopes = [];
  function accessMode(mode) {
    const read = mode === 'read';
    mcp('mode').value = mode;
    mcp('policy').hidden = mode !== 'autonomous';
    mcp('mode-note').textContent = read ? 'Inspect only the data you select.' :
      (mode === 'assisted' ? 'Review each plan before it runs.' : 'Automatically approve training, comparisons and exports within the limits below.') +
      ' Choose permissions below. Dataset builds always require approval. Cancellation and downloads take effect immediately if granted.';
    for (const input of mcp('scopes').querySelectorAll('input')) {
      input.disabled = read && !readScopes.includes(input.value);
      if (input.disabled) input.checked = false;
    }
  }
  mcp('mode').onchange = () => {
    accessMode(mcp('mode').value);
    mcp('permissions').open = true;
  };
  function showLimits(limits) {
    mcp('budget-panel').hidden = !limits;
    if (!limits) return;
    const input = mcp('budget');
    input.min = Math.max(1, limits.reserved) / gib;
    input.max = limits.ceiling / gib;
    input.value = limits.budget / gib;
    mcp('usage').textContent = (limits.reserved / gib).toFixed(2) + ' GiB reserved. Deployment limit ' + input.max + ' GiB.';
  }
  function resetMcpForm() {
    mcp('feedback').textContent = '';
    mcpEditing = null; mcp('form-title').textContent = 'New connection';
    mcp('create').textContent = 'Create connection'; mcp('cancel-edit').hidden = true;
    mcp('label').value = 'My agent'; accessMode('read');
    mcp('steps').value = '100'; mcp('seconds').value = '1800'; mcp('bytes').value = '8';
    for (const group of ['scopes', 'datasets', 'runs']) mcp(group).querySelectorAll('input').forEach(input => {
      input.checked = group === 'scopes' && readScopes.includes(input.value);
    });
  }
  const permissionLabels = {
    'workspace:read': 'Workspace status', 'datasets:inspect': 'Inspect selected datasets',
    'models:read': 'Model catalog', 'runs:read': 'Read selected runs', 'operations:read': 'Operation status',
    'datasets:create': 'Create approved datasets and review their generated images',
    'training:submit': 'Start approved training', 'training:cancel': 'Cancel selected runs',
    'comparison:submit': 'Generate approved comparisons', 'artifacts:export': 'Create approved exports',
    'artifacts:read': 'Download selected artifacts',
  };
  function mcpChoices(name, items) {
    const box = mcp(name), legend = box.querySelector('legend');
    const selected = mcpSelected(name);
    box.replaceChildren(legend);
    for (const [value, label] of items) {
      const row = document.createElement('label'), input = document.createElement('input');
      input.type = 'checkbox'; input.value = value; input.checked = selected.includes(value);
      row.append(input, document.createTextNode(` ${label}`));
      const line = document.createElement('div'); line.append(row); box.append(line);
    }
  }
  function mcpButton(label, action) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn secondary'; button.textContent = label;
    button.addEventListener('click', action); return button;
  }
  async function refreshMcp() {
    const request = screen.latest('mcp-settings');
    try {
      const value = await request.json('/api/settings/mcp');
      request.check();
      const recovered = !mcpCsrf && value.csrf && mcp('token').value;
      mcpCsrf = value.csrf || ''; mcpAvailable = !!value.available;
      mcp('password-setup').hidden = !value.password_required;
      mcp('ready').hidden = !!value.password_required;
      mcp('connection-form').hidden = !!value.password_required;
      mcp('enabled').checked = value.enabled; mcp('url').value = value.url || new URL('/mcp', location.origin).href;
      mcpControls();
      mcp('budget-panel').hidden = true;
      if (!mcpSecure) {
        mcp('password-setup').hidden = true; mcp('ready').hidden = true; mcp('connection-form').hidden = true;
        clearMcpSecrets(); mcp('status').textContent = 'Open ControlPilot over HTTPS to set up MCP securely.'; return;
      }
      if (value.password_required) {
        clearMcpSecrets(); mcpLoaded = false;
        mcp('clients').replaceChildren(); mcp('approvals').replaceChildren();
        mcp('status').textContent = 'Set a ControlPilot password to protect your MCP connections.';
        return;
      }
      if (recovered) {
        mcp('test-result').textContent = '';
        mcp('feedback').textContent = 'Connection ready. Copy the setup instructions below.';
      }
      readScopes = value.read_scopes || ['workspace:read', 'models:read', 'datasets:inspect', 'operations:read', 'runs:read'];
      mcp('assisted').disabled = mcp('autonomous').disabled = !value.execution_enabled;
      mcp('blocked').hidden = !!value.execution_enabled;
      mcp('reasons').textContent = (value.execution_blockers || []).join(' ');
      showLimits(value.limits);
      mcp('status').textContent = !value.available ? 'MCP is unavailable in this installation. Check the server configuration and logs.' : value.enabled ? `MCP enabled. ${value.execution_enabled ? 'Approved operations available.' : 'Read-only access.'}` : 'Ready to create a connection. MCP will be enabled when you create it.';
      mcpChoices('scopes', value.scopes.map(scope => [scope, permissionLabels[scope] || scope]));
      mcpChoices('datasets', value.datasets.map(name => [name, name]));
      mcpChoices('runs', value.runs.map(run => [run.id, run.name]));
      if (!mcpLoaded) { resetMcpForm(); mcpLoaded = true; }
      accessMode(value.execution_enabled ? mcp('mode').value : 'read');
      mcp('clients').replaceChildren();
      for (const client of value.clients) {
        const row = document.createElement('div'), description = document.createElement('p');
        description.textContent = `${client.label} — ${client.revoked ? 'Revoked' : `expires ${new Date(client.expires_at * 1000).toLocaleString()}`} — ${client.scopes.map(scope => permissionLabels[scope] || scope).join(', ')}`;
        row.append(description);
        if (!client.revoked) row.append(
          mcpButton('Edit grants', () => {
            if (mcpBusy) return;
            mcp('feedback').textContent = 'Saving renews expiry and invalidates pending approvals and queued work.';
            mcpEditing = client.id;
            mcp('form-title').textContent = `Edit ${client.label}`;
            mcp('create').textContent = 'Save connection'; mcp('cancel-edit').hidden = false;
            mcp('label').value = client.label;
            for (const [group, selected] of [['scopes', client.scopes], ['datasets', Object.values(client.datasets)], ['runs', client.runs]]) {
              mcp(group).querySelectorAll('input').forEach(input => { input.checked = selected.includes(input.value); });
            }
            const elevated = value.execution_enabled && client.scopes.some(scope => !readScopes.includes(scope));
            accessMode(elevated ? (client.policy.enabled ? 'autonomous' : 'assisted') : 'read');
            mcp('permissions').open = true;
            mcp('steps').value = client.policy.max_steps || 100;
            mcp('seconds').value = client.policy.max_seconds || 1800;
            mcp('bytes').value = (client.policy.max_bytes || 8 * 1024 ** 3) / 1024 ** 3;
            mcp('status').textContent = 'Changing grants invalidates pending approvals and queued work. Running jobs continue. Expiry will start again from this save.';
            mcp('form-title').scrollIntoView({block:'start'});
          }),
          mcpButton('Revoke', () => updateMcp(`/clients/${client.id}`, 'DELETE', {})),
          mcpButton('Rotate token', () => updateMcp(`/clients/${client.id}/rotate`, 'POST', {})));
        mcp('clients').append(row);
      }
      mcp('approvals').replaceChildren();
      if (!value.approvals.length) mcp('approvals').textContent = 'No pending approvals.';
      for (const approval of value.approvals) {
        const row = document.createElement('div'), description = document.createElement('pre');
        description.style.whiteSpace = 'pre-wrap';
        description.textContent = `${approval.kind} • ${value.clients.find(client => client.id === approval.principal)?.label || approval.principal}\n${JSON.stringify(approval.disclosure, null, 2)}`;
        row.append(description,
          mcpButton('Approve', () => updateMcp(`/approvals/${approval.id}`, 'POST', { approve: true })),
          mcpButton('Reject', () => updateMcp(`/approvals/${approval.id}`, 'POST', { approve: false })));
        mcp('approvals').append(row);
      }
    } catch (error) {
      if (request.active) {
        mcpCsrf = ''; mcpAvailable = false; mcpControls();
        mcp('status').textContent = `Could not load MCP settings: ${settingsError(error)}. Open Connection diagnostics for the next step.`;
      }
    }
    if (screen.active) await refreshMcpDiagnostics();
  }
  function mcpError(message, field, feedback = 'feedback') {
    mcp('status').textContent = mcp(feedback).textContent = message;
    if (field) {
      mcp(field).focus();
      mcp(field).scrollIntoView({block: 'center'});
    } else mcp(feedback).scrollIntoView({block: 'nearest'});
  }
  async function updateMcp(path, method, body) {
    if (mcpBusy || !mcpSecure) return;
    const password = mcp('password').value, view = mcpView;
    const feedback = path === '/budget' ? 'budget-status' : 'feedback';
    mcp(feedback).textContent = '';
    if (!password) return mcpError('Enter your current ControlPilot password to authorize this change.', 'password', feedback);
    if (!mcpCsrf) return mcpError('Refresh MCP settings before saving.', 'refresh', feedback);
    clearMcpSecrets();
    mcpBusy = true; mcpControls();
    try {
      const result = await screen.json('/api/settings/mcp' + path, { method,
        headers: { 'Content-Type': 'application/json', 'X-MCP-CSRF': mcpCsrf }, body: JSON.stringify({ ...body, password }) });
      await refreshMcp(); screen.check();
      if (body.scopes) resetMcpForm();
      mcp(feedback).textContent = !mcpCsrf ? 'Saved. Refresh MCP settings before testing or making more changes.' :
        path === '/budget' ? 'Budget saved.' : result.token ? 'Connection ready. Copy the setup instructions below.' : 'Saved.';
      if (result.token && view === mcpView) {
        if (result.url) mcp('url').value = result.url;
        mcp('token').value = result.token;
        mcp('instructions').value = mcpSetupText('[included when copied]');
        mcp('token-result').hidden = false;
        if (!mcpCsrf) mcp('test-result').textContent = mcp(feedback).textContent;
        mcp('token-result').scrollIntoView({block: 'nearest'});
      }
    } catch (error) {
      if (screen.active && view === mcpView) {
        const reason = String(settingsError(error));
        if (reason.includes('NOT_AUTHORIZED')) mcpError('NOT_AUTHORIZED. Check your password and connection diagnostics.', 'password', feedback);
        else mcpError(reason, null, feedback);
      }
    }
    finally { mcpBusy = false; if (screen.active) mcpControls(); }
  }
  mcpControls();
  mcp('save').onclick = () => updateMcp('', 'POST', { enabled: mcp('enabled').checked });
  mcp('apply-budget').onclick = () => {
    const input = mcp('budget');
    if (!input.checkValidity()) return mcpError('Enter a positive budget between the reserved amount and the deployment limit.', 'budget', 'budget-status');
    return updateMcp('/budget', 'POST', {budget_bytes: Math.round(Number(input.value) * gib)});
  };
  mcp('create').onclick = () => {
    const mode = mcp('mode').value;
    const scopes = mcpSelected('scopes').filter(scope => mode !== 'read' || readScopes.includes(scope));
    if (!mcp('label').value.trim()) return mcpError('Enter a connection name.', 'label');
    if (!scopes.length || (mode !== 'read' && scopes.every(scope => readScopes.includes(scope)))) {
      mcp('permissions').open = true;
      return mcpError(mode === 'read' ? 'Select a permission.' : 'Choose an operation or switch to Read-only.', 'mode');
    }
    const autonomous = mode === 'autonomous';
    if (autonomous && !scopes.some(scope => ['training:submit', 'comparison:submit', 'artifacts:export'].includes(scope))) {
      mcp('permissions').open = true;
      return mcpError('Select training, comparisons or exports for automatic approval, or choose Assisted.', 'mode');
    }
    for (const name of autonomous ? ['days', 'steps', 'seconds', 'bytes'] : ['days']) {
      const input = mcp(name);
      if (!input.value || input.validity?.valid === false) return mcpError('Enter a value within the allowed range.', name);
    }
    return updateMcp(mcpEditing ? '/clients/' + mcpEditing : '/clients', mcpEditing ? 'PATCH' : 'POST', {
      ...(mcpEditing ? {} : {enable: true}), label: mcp('label').value.trim(), scopes, datasets: mcpSelected('datasets'),
      runs: mcpSelected('runs'), days: Number(mcp('days').value),
      policy: autonomous ? {enabled: true, max_steps: Number(mcp('steps').value), max_seconds: Number(mcp('seconds').value),
        max_bytes: Number(mcp('bytes').value) * gib} : {enabled: false}});
  };
  mcp('cancel-edit').onclick = () => { if (!mcpBusy) resetMcpForm(); };
  mcp('refresh').onclick = refreshMcp;
  mcp('check').onclick = refreshMcpDiagnostics;
  mcp('agent').onchange = () => {
    if (mcp('token').value) mcp('instructions').value = mcpSetupText('[included when copied]');
  };
  mcp('test').onclick = async () => {
    const token = mcp('token').value, view = mcpView;
    if (!token || mcp('test').disabled || mcpBusy) return;
    mcpTesting = true; mcpControls();
    mcp('test-result').textContent = 'Testing the public MCP address…';
    const request = screen.latest('mcp-connection-test');
    try {
      const result = await request.json('/api/settings/mcp/test', {method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-MCP-CSRF': mcpCsrf}, body: JSON.stringify({token})});
      request.check();
      if (view === mcpView && mcp('token').value === token) mcp('test-result').textContent = result.message;
    } catch (error) {
      if (request.active && view === mcpView && mcp('token').value === token)
        mcp('test-result').textContent = `Connection test failed: ${settingsError(error)}`;
    } finally {
      mcpTesting = false;
      if (screen.active) mcpControls();
    }
  };
  mcp('set-password').onclick = async () => {
    if (mcpBusy || !mcpSecure) return;
    const password = mcp('new-password').value.trim(), view = mcpView;
    if (password.length < 8 || password !== mcp('confirm-password').value.trim()) {
      mcp('status').textContent = 'Enter matching passwords with at least 8 characters.'; return;
    }
    mcpBusy = true; mcpControls(); clearMcpSecrets();
    try {
      await screen.json('/api/settings/password', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({enabled: true, password})});
      await refreshMcp(); screen.check();
      els.passwordEnabled.checked = true;
      window.controlPilotSettings = {...window.controlPilotSettings, password_enabled: true};
      showReviewNote();
      if (view === mcpView && mcpCsrf) mcp('password').value = password;
    } catch (error) { if (screen.active) mcp('status').textContent = settingsError(error); }
    finally { mcpBusy = false; if (screen.active) mcpControls(); }
  };
  mcp('copy-setup').onclick = async () => {
    if (!mcp('token').value) return;
    const text = mcpSetupText(mcp('token').value), view = mcpView;
    try {
      await navigator.clipboard.writeText(text);
      if (screen.active && view === mcpView) mcp('status').textContent = 'Connection instructions copied. Paste them into your agent’s private setup.';
    } catch (_) {
      if (screen.active && view === mcpView) {
        mcp('instructions').value = text; mcp('instructions').select();
        mcp('status').textContent = 'Copy the selected instructions manually. They include your private token.';
      }
    }
  };
  mcp('copy').onclick = async () => {
    if (!mcp('token').value) return;
    const view = mcpView;
    try { await navigator.clipboard.writeText(mcp('token').value); }
    catch (_) { if (screen.active && view === mcpView) { mcp('token').select(); mcp('status').textContent = 'Copy the selected token manually.'; } }
  };
  mcp('examples').addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.textContent.trim());
      if (screen.active) mcp('status').textContent = 'Prompt copied. Paste it into your connected agent.';
    } catch (_) { if (screen.active) mcp('status').textContent = 'Clipboard unavailable. Select and copy the prompt text manually.'; }
  });
  onMcpTabChange = active => {
    if (active) refreshMcp();
    else { mcpView++; clearMcpSecrets(); }
  };
  screen.onCleanup(() => { mcpCsrf = ''; mcpView++; clearMcpSecrets(); });
  if (initialTab) selectTab(initialTab);

  try {
    await refresh();
  } catch (e) {
    if (!screen.active) return;
    const error = document.getElementById("settings-load-error");
    error.hidden = false;
    error.textContent = "Could not load settings: " + settingsError(e);
  }
};
