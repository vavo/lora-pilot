// Hosts TagPilot in an iframe. Messages follow the TagPilot host contract, version 1.
// mountTagpilot is shared by the #tagpilot page and the Captions stage of a LoRA.
// With a valid dataset it shows the embedded Captions step; otherwise the full app loads.
// next names TagPilot's train button, like "Continue to Runs".
// The embed saves captions by itself. It reports how many images are not saved yet (the unsaved() count, and onDirty).
// fit() true makes the frame as high as the TagPilot page, so only the ControlPilot page scrolls.
window.mountTagpilot = function (screen, {iframe, dataset, trigger = '', image, next, onTrain, onHeader, onDirty, fit}) {
  const origin = window.location.origin;
  const MAX_MESSAGE = 4096;
  const batchStates = new Set(['succeeded', 'failed', 'stopped']);
  trigger = String(trigger || '').slice(0, 200);
  const validName = name => typeof name === 'string' && name.length >= 1 && name.length <= 200 &&
    !/[\u0000-\u001f\u007f/\\]/.test(name) && name !== '.' && name !== '..';
  const embed = validName(dataset);
  const theme = () => document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const isInt = value => Number.isInteger(value) && value >= 0;
  const HEIGHT_MAX = 20000, DIRTY_MAX = 1000000;
  let ready = false, batch = null, unsaved = 0;

  const accept = event => {
    if (event.origin !== origin || event.source !== iframe.contentWindow || !screen.active) return null;
    const data = event.data;
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return null;
    try { if (JSON.stringify(data).length > MAX_MESSAGE) return null; } catch { return null; }
    return data;
  };
  const send = message => iframe.contentWindow?.postMessage(message, origin);
  const jobs = window.workspaceStatus;
  const endBatch = state => {
    if (!batch) return;
    jobs?.setLocal({...batch.item, state});
    batch = null;
  };
  const progressItem = (data, name) => {
    const percent = data.total > 0 ? Math.min(100, Math.round(data.done / data.total * 100)) : 0;
    return {id: `tagpilot:${name}`, kind: 'dataset', label: `Captions · ${name}`, state: 'running', progress: percent,
      detail: `${data.done} of ${data.total} images${data.state === 'paused' ? ' · paused' : ''}`};
  };
  const validBatch = data => typeof data.dataset === 'string' && data.dataset.length <= 200 &&
    isInt(data.done) && isInt(data.total) && isInt(data.failed);

  const receive = event => {
    const data = accept(event);
    if (!data) return;
    if (data.type === 'tagpilot:train') {
      if (typeof data.dataset !== 'string') return;
      onTrain(data.dataset);
      return;
    }
    if (!embed) return;
    if (data.type === 'tagpilot:ready') {
      ready = true;
      const message = {dataset, trigger};
      if (typeof next === 'string' && next) message.next = next.slice(0, 40);
      if (typeof image === 'string' && image && image.length <= 255) message.image = image;
      send({type: 'tagpilot:open', ...message});
    } else if (data.type === 'tagpilot:dirty') {
      if (!isInt(data.count) || data.count > DIRTY_MAX) return;
      unsaved = data.count;
      onDirty?.(unsaved);
    } else if (data.type === 'tagpilot:height') {
      if (!isInt(data.px) || !fit?.()) return;
      iframe.style.height = `${Math.min(data.px, HEIGHT_MAX)}px`;
    } else if (data.type === 'tagpilot:progress') {
      if (!validBatch(data) || (data.state !== 'running' && data.state !== 'paused')) return;
      const item = progressItem(data, data.dataset || dataset);
      batch = {item};
      jobs?.setLocal(item);
    } else if (data.type === 'tagpilot:done') {
      if (!validBatch(data) || !batchStates.has(data.state)) return;
      const item = progressItem(data, data.dataset || dataset);
      batch = {item};
      endBatch(data.state);
    }
  };
  window.addEventListener('message', receive);
  screen.onCleanup(() => {
    window.removeEventListener('message', receive);
    endBatch('interrupted');
  });

  if (!embed) { iframe.src = '/tagpilot/'; return {embed, unsaved: () => 0}; }

  // A reload of the frame ends a running batch. Progress only comes after ready, so a first load has none.
  iframe.addEventListener('load', () => endBatch('interrupted'));
  onHeader?.();
  const observer = new MutationObserver(() => { if (ready) send({type: 'tagpilot:theme', theme: theme()}); });
  observer.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
  screen.onCleanup(() => observer.disconnect());
  iframe.src = `/tagpilot/?${new URLSearchParams({embed: '1', theme: theme()})}`;
  return {embed, unsaved: () => unsaved};
};

// The #tagpilot page: one dataset from a hand-off, or the full app.
window.initTagpilot = function (screen) {
  const iframe = document.querySelector('iframe.tagpilot-frame');
  if (!iframe) return;
  const dataset = window.pendingTagDataset;
  const trigger = String(window.pendingTagTrigger || '').slice(0, 200);
  const image = window.pendingTagImage;
  window.pendingTagDataset = null;
  window.pendingTagImage = null;
  window.pendingTagTrigger = null;
  window.mountTagpilot(screen, {iframe, dataset, trigger, image,
    onTrain: name => window.lorasTrain({dataset: name}),
    onHeader: () => {
      document.getElementById('tagpilot-head').hidden = false;
      document.getElementById('tagpilot-crumb-name').textContent = dataset;
      document.getElementById('tagpilot-title').textContent = dataset;
      const triggerEl = document.getElementById('tagpilot-trigger');
      triggerEl.textContent = trigger ? `Trigger word: ${trigger}` : '';
      triggerEl.hidden = !trigger;
    }});
};
