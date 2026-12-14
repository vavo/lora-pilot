/* The 44 px status bar: jobs summary, uptime with spend, GPU use and free disk. */
function formatBarUptime(seconds) {
  const minutes = Math.max(0, Math.floor((Number(seconds) || 0) / 60));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  if (days) return `${days} d ${hours} h`;
  return hours ? `${hours} h ${rest} min` : `${rest} min`;
}

function formatBarGB(bytes) {
  const gb = (Number(bytes) || 0) / 1024 ** 3;
  return gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1);
}

window.statusBar = (() => {
  const $ = id => document.getElementById(id);
  let timer = null, epoch = 0, lastRunpod = 0, runpod = null, stale = false;

  function setJobs(active, message = '') {
    const label = $('statusbar-jobs-label'), bar = $('statusbar-jobs-bar');
    if (!label || !bar) return;
    const running = active.filter(item => item.state !== 'queued');
    const lead = running[0] || active[0];
    const progress = active.length === 1 && Number.isFinite(lead?.progress) ? lead.progress : null;
    label.textContent = message || (!active.length ? 'No jobs running'
      : active.length === 1 ? lead.label : `${active.length} jobs · ${lead.label}`);
    $('statusbar-jobs').classList.toggle('is-busy', !!active.length);
    bar.hidden = progress === null;
    if (progress !== null) bar.querySelector('i').style.width = `${Math.min(100, Math.max(0, progress))}%`;
    $('statusbar-jobs-pct').textContent = progress === null ? '' : `${Math.round(progress)}%`;
  }

  function render(telemetry) {
    const up = $('statusbar-up'), gpu = $('statusbar-gpu'), disk = $('statusbar-disk');
    if (!up || !gpu || !disk) return;
    const spent = Number.isFinite(runpod?.session_estimate_usd) ? runpod.session_estimate_usd : null;
    $('statusbar-up-value').textContent = formatBarUptime(telemetry.uptime_seconds);
    $('statusbar-cost').hidden = spent === null;
    if (spent !== null) $('statusbar-cost-value').textContent = `$${spent.toFixed(2)}`;
    showReminder();
    up.hidden = false;
    up.title = spent === null ? 'Time since the box started' : 'Time since the pod started, and what it cost so far';

    const card = telemetry.gpus?.[0];
    gpu.hidden = !Number.isFinite(card?.util);
    if (!gpu.hidden) {
      const use = Math.min(100, Math.max(0, Math.round(card.util)));
      $('statusbar-gpu-value').textContent = `${use}%`;
      gpu.querySelector('.statusbar-meter i').style.width = `${use}%`;
      gpu.title = `GPU use · ${card.name || 'GPU'}`;
    }

    const volume = telemetry.disks?.at(-1);
    const sized = Number(volume?.total) > 0;
    const free = sized && Number.isFinite(volume?.free), used = sized && !free && Number.isFinite(volume?.used);
    // Estimated free space subtracts only the files under /workspace; other volume writers can use more.
    const estimated = free && volume.estimated === true;
    disk.hidden = !free && !used;
    if (free) $('statusbar-disk-value').textContent = `${estimated ? '~' : ''}${formatBarGB(volume.free)} / ${formatBarGB(volume.total)} GB`;
    // A RunPod network volume knows its size and this workspace's files, not its free space.
    if (used) $('statusbar-disk-value').textContent = `${formatBarGB(volume.used)} / ${formatBarGB(volume.total)} GB used`;
    disk.title = used ? 'Workspace files on /workspace'
      : estimated ? 'Estimated free space on /workspace: other writers to the volume are not counted' : 'Free space on /workspace';
    disk.classList.toggle('is-low', free && volume.free / volume.total < 0.1);
  }

  // A quiet note: the cost turns warn-coloured past the reminder. Only a current reading counts,
  // never a number kept from before a failed poll. It stops nothing.
  function showReminder() {
    const cost = $('statusbar-cost');
    if (!cost) return;
    const limit = window.controlPilotSettings?.spending_reminder_usd;
    const spent = runpod?.session_estimate_usd;
    const over = !stale && Number.isFinite(limit) && limit > 0 && Number.isFinite(spent) && spent > limit;
    cost.classList.toggle('is-over', over);
    cost.title = over ? `Over your $${limit} reminder` : '';
  }

  function setStale(value) {
    stale = value;
    showReminder();
    const readiness = $('statusbar-readiness'), note = $('statusbar-stale');
    if (!readiness || !note) return;
    readiness.classList.toggle('is-stale', value);
    note.hidden = !value;
  }

  async function poll(generation) {
    try {
      if (!document.hidden) {
        if (Date.now() - lastRunpod > 60000) {
          lastRunpod = Date.now();
          runpod = await fetchJson('/api/runpod/status').catch(() => null);
          if (generation !== epoch) return;
        }
        const telemetry = await fetchJson('/api/telemetry');
        if (generation === epoch) {
          render(telemetry);
          setStale(false);
        }
      }
    } catch {
      // Keep the last values but mark them out of date; the next poll retries.
      if (generation === epoch && $('statusbar-up')?.hidden === false) setStale(true);
    } finally {
      if (generation === epoch) timer = setTimeout(() => poll(generation), 15000);
    }
  }

  function start() {
    stop();
    lastRunpod = 0;
    poll(epoch);
  }

  function stop() {
    epoch++;
    clearTimeout(timer);
  }

  return {start, stop, setJobs, showReminder};
})();
