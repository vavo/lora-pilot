/* Activity lives outside the page loader and survives section changes. */
function createActivityTracker(storage, now = Date.now) {
  const key = 'lora-pilot.activity.v1';
  const active = new Set(['queued', 'running', 'stopping']);
  const terminal = new Set(['succeeded', 'failed', 'stopped', 'cancelled', 'interrupted', 'review']);
  let saved;
  try { saved = JSON.parse(storage.getItem(key)); } catch {}
  let seen = new Map(Array.isArray(saved?.seen) ? saved.seen.filter(pair => Array.isArray(pair) && pair.length === 2 && pair.every(value => typeof value === 'string')).slice(-200) : []);
  const started = Number(saved?.started) || now();
  let notifications = Array.isArray(saved?.notifications) ? saved.notifications.filter(item =>
    item && typeof item.id === 'string' && typeof item.label === 'string' && terminal.has(item.state)).slice(-20) : [];
  const save = () => {
    try { storage.setItem(key, JSON.stringify({started, seen: [...seen], notifications})); } catch {}
  };
  return {
    update(items) {
      const notices = [];
      for (const item of items) {
        const before = seen.get(item.id);
        const created = typeof item.created_at === 'number' ? item.created_at * 1000 : Date.parse(item.created_at);
        if (terminal.has(item.state) && before !== item.state &&
            (active.has(before) || (!before && created >= started))) notices.push(item);
        seen.delete(item.id); seen.set(item.id, item.state);
      }
      seen = new Map([...seen].slice(-200));
      const at = now();
      notifications = [...notifications.filter(old => !notices.some(item => item.id === old.id)),
        ...notices.map(item => ({...item, unread:true, at}))].slice(-20);
      save();
      return notices;
    },
    get notifications() { return notifications; },
    markRead(id) {
      notifications.forEach(item => { if (!id || item.id === id) item.unread = false; });
      save();
    },
    dismiss(id) {
      notifications = id ? notifications.filter(item => item.id !== id) : [];
      save();
    },
    active,
  };
}

function formatAgo(at, now = Date.now()) {
  const minutes = Number.isFinite(at) ? Math.floor(Math.max(0, now - at) / 60000) : 0;
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} d ago`;
}

/* The jobs tray: opens from the status bar's jobs summary and holds every job and notification. */
window.workspaceStatus = (() => {
  const $ = id => document.getElementById(id);
  let tracker, timer, flashTimer, epoch = 0, last = [], signature = '', statusMessage = '', flashText = '', buttons = [];
  let showFlash = true;
  const svg = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const icons = {
    training: svg('<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>'),
    download: svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
    dataset: svg('<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5"/><path d="M3 12c0 1.7 4 3 9 3s9-1.3 9-3"/>'),
    generate: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>'),
    ok: svg('<polyline points="20 6 9 17 4 12"/>'),
    bad: svg('<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'),
    info: svg('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
    close: svg('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
  };
  const stateLabel = {succeeded:'Completed', failed:'Failed', interrupted:'Interrupted', stopped:'Stopped', cancelled:'Cancelled',
    running:'Running', queued:'Queued', stopping:'Stopping', review:'Ready for your review'};
  const tone = {succeeded:'ok', review:'info', failed:'bad', interrupted:'warn', stopped:'warn', cancelled:'warn'};
  const isOpen = () => !$('jobs-tray').hidden;

  function applySettings(settings = {}) {
    showFlash = settings.notifications_bubble !== false;
    if (!showFlash) endFlash();
  }
  function endFlash() {
    clearTimeout(flashTimer); flashText = '';
    $('statusbar-jobs').classList.remove('is-flash');
    if (tracker) render(last, statusMessage);
  }
  function setOpen(open, focus = true) {
    $('jobs-tray').hidden = !open;
    $('statusbar-jobs').setAttribute('aria-expanded', String(open));
    if (open) { endFlash(); signature = ''; render(last, statusMessage); if (focus) $('jobs-tray').querySelector('button')?.focus({preventScroll:true}); }
    else { tracker.markRead(); render(last, statusMessage); }
    if (focus && !open) $('statusbar-jobs').focus({preventScroll:true});
  }
  function outsideClick(event) {
    if (isOpen() && !$('jobs-tray').contains(event.target) && !$('statusbar-jobs').contains(event.target)) setOpen(false, false);
  }
  function escapeTray(event) {
    if (event.key === 'Escape' && isOpen()) setOpen(false);
  }
  const text = (tag, value, className = '') => {
    const el = document.createElement(tag); el.textContent = value; el.className = className; return el;
  };
  function icon(kind, className = '') {
    const el = text('span', '', `job-ico ${className}`.trim()); el.innerHTML = icons[kind] || icons.info; return el;
  }
  function openTask(item) {
    if (!['trainpilot', 'dpipe', 'models', 'datasets', 'generate', 'loras'].includes(item.section)) return;
    if (item.section === 'loras') {
      // A dataset build of a LoRA opens the Dataset stage of that LoRA.
      if (!/^[a-f0-9]{32}$/.test(item.lora_id || '')) return;
      tracker.markRead(item.id); setOpen(false, false);
      const hash = `#loras/${item.lora_id}/dataset`;
      if (window.lorasOpen) window.lorasOpen(hash); else window.location.hash = hash;
      return;
    }
    // A dataset made on its own page opens that page.
    if (item.section === 'datasets' && typeof item.dataset === 'string' && /^[^\u0000-\u001f\u007f/\\]{1,200}$/.test(item.dataset) && item.dataset !== '.' && item.dataset !== '..') {
      tracker.markRead(item.id); setOpen(false, false);
      const hash = `#datasets/${encodeURIComponent(item.dataset)}`;
      if (window.datasetsOpen) window.datasetsOpen(hash); else window.location.hash = hash;
      return;
    }
    const runId = item.run_id && /^[a-f0-9]{32}$/.test(item.run_id) ? item.run_id : null;
    if (item.job_id && /^[a-f0-9]{32}$/.test(item.job_id)) window[item.section === 'generate' ? 'pendingGenerateJob' : 'pendingDatasetJob'] = item.job_id;
    if (item.section === 'models') window.pendingModelDownloads = true;
    tracker.markRead(item.id); setOpen(false, false);
    // A guided training run opens the page of its LoRA. The old TrainPilot run has no run_id and keeps the classic page.
    if (item.section === 'trainpilot' && runId && window.lorasTrain) { window.lorasTrain({runId}); return; }
    if (runId) window.pendingTrainingRun = runId;
    window.loadSection(item.section);
  }
  // A refresh rebuilds the rows, so each tray button records its list, job and action to take focus back.
  function track(button, list, id, action) {
    if (list) buttons.push({button, list, id, action});
    return button;
  }
  function keepFocus(before, focused) {
    const old = before.find(entry => entry.button === focused);
    if (!old) return;
    const index = before.filter(entry => entry.list === old.list && entry.action === old.action).indexOf(old);
    const peers = buttons.filter(entry => entry.list === old.list && entry.action === old.action);
    const next = buttons.find(entry => entry.list === old.list && entry.id === old.id && entry.action === old.action)
      || (old.action === 'open' && buttons.find(entry => entry.id === old.id && entry.action === 'open'))
      || peers[Math.min(index, peers.length - 1)] || buttons[0];
    (next?.button || $('workspace-diagnostics-open')).focus({preventScroll:true});
  }
  function row(item, list, {lead, side, meta, progress, unread, dismiss}) {
    const el = text('div', '', 'job');
    const open = track(text('button', '', 'job-open'), list, item.id, 'open'); open.type = 'button'; open.onclick = () => openTask(item);
    const name = text('span', item.label, 'job-name');
    if (unread) name.append(text('i', '', 'job-unread'));
    open.append(lead, name, text('span', side, 'job-side'), text('span', meta, 'job-meta'));
    if (progress !== undefined) {
      const bar = text('span', '', 'job-bar'); bar.append(text('i', ''));
      bar.firstChild.style.width = `${Math.min(100, Math.max(0, progress || 0))}%`;
      bar.hidden = progress === null; open.append(bar);
    }
    open.setAttribute('aria-label', `${item.label}, ${meta}${unread ? ', new' : ''}`);
    el.append(open);
    if (dismiss) {
      const close = track(text('button', '', 'job-dismiss'), list, item.id, 'dismiss'); close.type = 'button'; close.innerHTML = icons.close;
      close.setAttribute('aria-label', `Dismiss ${item.label}`); close.title = 'Dismiss';
      close.onclick = () => { tracker.dismiss(item.id); signature = ''; render(last, statusMessage); };
      el.append(close);
    }
    return el;
  }
  // One running job, as the tray and the Dashboard's "Running now" show it.
  function runningRow(item, list) {
    const progress = Number.isFinite(item.progress) ? item.progress : null;
    // A detail (step N of M, or why a queued run waits) replaces the generic hint.
    const detail = typeof item.detail === 'string' && item.detail ? item.detail : 'safe to leave';
    return row(item, list, {lead: icon(item.kind), side: progress === null ? '' : `${Math.round(progress)}%`,
      meta: `${stateLabel[item.state] || item.state} · ${detail}`, progress});
  }
  // Other screens read the same feed: no second poll.
  let activeItems = [];
  const local = new Map();
  function render(polled, message = '') {
    // Jobs that run in this page (see setLocal) show next to the server's jobs.
    const items = [...polled, ...local.values()];
    statusMessage = message;
    const notices = tracker.notifications;
    const active = items.filter(item => tracker.active.has(item.state));
    activeItems = active;
    window.dispatchEvent?.(new CustomEvent('workspace-activity', {detail: {items: active}}));
    window.statusBar?.setJobs(active, flashText || message);
    const unread = notices.filter(item => item.unread).length;
    $('statusbar-unread').textContent = String(unread);
    $('statusbar-unread').hidden = !unread;
    $('statusbar-jobs').setAttribute('aria-label', `Jobs and notifications${unread ? `, ${unread} unread` : ''}`);
    if (!isOpen()) return;
    const now = Date.now();
    const next = JSON.stringify([items, notices, message, Math.floor(now / 60000)]);
    if (signature === next) return;
    signature = next;
    const before = buttons, focused = document.activeElement;
    buttons = [];
    $('jobs-tray-message').textContent = message;
    $('jobs-tray-message').hidden = !message;
    const running = $('jobs-tray-running'); running.replaceChildren();
    if (!active.length) running.append(text('p', 'Nothing running. Training, images, downloads and dataset creation show up here.', 'jobs-tray-empty'));
    for (const item of active) running.append(runningRow(item, 'running'));
    const list = $('jobs-tray-notes'); list.replaceChildren();
    $('jobs-tray-clear').hidden = !notices.length;
    if (!notices.length) list.append(text('p', 'No notifications yet.', 'jobs-tray-empty'));
    for (const item of [...notices].reverse()) {
      list.append(row(item, 'notes', {lead: icon(tone[item.state] === 'warn' ? 'bad' : tone[item.state] || 'info', tone[item.state] || 'info'),
        side: formatAgo(item.at, now), meta: stateLabel[item.state] || item.state, unread: item.unread, dismiss: true}));
    }
    const recent = items.filter(item => !tracker.active.has(item.state) && !notices.some(note => note.id === item.id)).slice(0, 5);
    $('jobs-tray-recent-title').hidden = !recent.length;
    const older = $('jobs-tray-recent'); older.replaceChildren();
    for (const item of recent) older.append(row(item, 'recent', {lead: icon(item.kind), side: '', meta: stateLabel[item.state] || item.state}));
    keepFocus(before, focused);
  }
  function flash(notices) {
    const notice = notices[notices.length - 1];
    flashText = `${notice.label}: ${stateLabel[notice.state] || notice.state}${notices.length > 1 ? ` · ${notices.length - 1} more` : ''}`;
    $('statusbar-jobs').classList.add('is-flash');
    $('statusbar-jobs-live').textContent = flashText;
    clearTimeout(flashTimer); flashTimer = setTimeout(endFlash, 5000);
  }
  // A job that runs in this page only, such as captions made inside the TagPilot frame. No server call.
  function setLocal(item) {
    if (!tracker || !item || typeof item.id !== 'string') return;
    const entry = {created_at: Date.now() / 1000, ...item};
    if (tracker.active.has(entry.state)) local.set(entry.id, entry);
    else local.delete(entry.id);
    const incoming = tracker.update([entry]);
    if (incoming.length && showFlash && !isOpen()) flash(incoming);
    render(last, statusMessage);
  }
  function clearLocal(id) {
    if (!local.delete(id) || !tracker) return;
    render(last, statusMessage);
  }
  async function poll(generation) {
    try {
      const data = await fetchJson('/api/activity');
      if (generation !== epoch) return;
      if (!Array.isArray(data.items)) throw new Error('Invalid activity response');
      const unavailable = data.unavailable || [];
      const source = item => item.kind === 'download' ? 'Downloads' : item.kind === 'dataset' ? 'Dataset creation'
        : item.kind === 'generate' ? 'Image generation'
        : item.id.startsWith('training:') ? 'Guided training' : 'Other training';
      last = [...data.items, ...last.filter(item => unavailable.includes(source(item)))];
      const incoming = tracker.update(data.items);
      if (incoming.length && showFlash && !isOpen()) flash(incoming);
      render(last, unavailable.length ? `${unavailable.join(', ')} status unavailable · showing last known activity`
        : data.paused && last.some(item => item.state === 'queued' && item.kind === 'training') ? 'Training queue paused · open the tray for progress' : '');
    } catch {
      if (generation === epoch) render(last, 'Activity unavailable · retrying');
    } finally {
      if (generation === epoch) timer = setTimeout(() => poll(generation), 5000);
    }
  }
  async function showDiagnostics() {
    setOpen(false, false);
    const dialog = $('workspace-diagnostics');
    dialog.showModal(); $('diagnostics-copy').disabled = true;
    $('diagnostics-summary').value = 'Collecting local diagnostics…';
    $('diagnostics-status').textContent = '';
    try {
      const data = await fetchJson('/api/diagnostics');
      $('diagnostics-summary').value = data.summary;
      $('diagnostics-copy').disabled = false;
    } catch {
      $('diagnostics-summary').value = 'Diagnostics unavailable. Check the ControlPilot connection and try again.';
    }
  }
  function start() {
    stop();
    if (!tracker) {
      let storage;
      try { storage = window.sessionStorage; } catch { storage = {getItem:()=>null, setItem(){}}; }
      tracker = createActivityTracker(storage);
    }
    applySettings(window.controlPilotSettings || {});
    $('statusbar-jobs').onclick = () => setOpen(!isOpen());
    $('jobs-tray-clear').onclick = () => { tracker.dismiss(); signature = ''; render(last, statusMessage); };
    $('workspace-diagnostics-open').onclick = showDiagnostics;
    document.addEventListener('pointerdown', outsideClick);
    document.addEventListener('keydown', escapeTray);
    $('diagnostics-close').onclick = () => $('workspace-diagnostics').close();
    $('workspace-diagnostics').onclose = () => $('statusbar-jobs').focus({preventScroll:true});
    $('diagnostics-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText($('diagnostics-summary').value);
        $('diagnostics-status').textContent = 'Diagnostics copied.';
      } catch {
        $('diagnostics-summary').focus(); $('diagnostics-summary').select();
        $('diagnostics-status').textContent = 'Clipboard unavailable. The summary is selected for manual copying.';
      }
    };
    const generation = epoch;
    render(last);
    poll(generation);
  }
  function stop() {
    epoch++; clearTimeout(timer);
    clearTimeout(flashTimer); flashText = '';
    $('statusbar-jobs').classList.remove('is-flash');
    $('jobs-tray').hidden = true;
    $('statusbar-jobs').setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outsideClick);
    document.removeEventListener('keydown', escapeTray);
    if ($('workspace-diagnostics')?.open) $('workspace-diagnostics').close();
  }
  return {start, stop, applySettings, setLocal, clearLocal, runningRow, activeItems: () => activeItems};
})();
