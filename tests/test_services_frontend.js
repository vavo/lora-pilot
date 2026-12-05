const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function page(fetchJson) {
  const nodes = new Map();
  const document = { getElementById: id => nodes.get(id) || null };
  const context = vm.createContext({ AbortController, console, document, fetchJson, setTimeout, clearTimeout, alert() {} });
  context.window = context;
  vm.runInContext(read('screen-lifecycle') + '\n' + read('services'), context);
  vm.runInContext('servicesScreen = createScreenLifecycle()', context);
  return { context, nodes, run: source => vm.runInContext(source, context) };
}
function element() {
  const classes = new Set();
  return { textContent: '', disabled: false, checked: false, classList: {
    add: (...names) => names.forEach(name => classes.add(name)),
    remove: (...names) => names.forEach(name => classes.delete(name)),
    toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
    contains: name => classes.has(name),
  } };
}

test('inline log loads 40 lines and a late response cannot overwrite a newer load', async () => {
  const requests = [], urls = [];
  const { context, nodes, run } = page(url => { urls.push(url); const request = deferred(); requests.push(request); return request.promise; });
  const preview = element();
  nodes.set('svc-log-preview-comfy', preview);
  const first = context.loadServiceLogPreview('comfy', run('servicesScreen.latest("log:comfy")'));
  const second = context.loadServiceLogPreview('comfy', run('servicesScreen.latest("log:comfy")'));
  assert.match(urls[0], /\/api\/services\/comfy\/log\?lines=40$/);
  requests[1].resolve({ log: '<script>new log stays text</script>' });
  await second;
  requests[0].resolve({ log: 'STALE COMFY LOG' });
  await first;
  assert.equal(preview.textContent, '<script>new log stays text</script>');
});

test('a service with no log file yet reads as empty, not as a failure', async () => {
  const { context, nodes, run } = page(async () => { throw Error('{"detail":"Log not found"}'); });
  const preview = element();
  nodes.set('svc-log-preview-invoke', preview);
  await context.loadServiceLogPreview('invoke', run('servicesScreen.latest("log:invoke")'));
  assert.equal(preview.textContent, 'No log output yet.');
});

test('an update continues tracking while its service detail is not mounted', () => {
  const { context, nodes, run } = page(async () => ({}));
  context.renderServiceUpdateStatus('comfy', { state: 'running', last_line: 'Installing' });
  const status = element(), button = element();
  nodes.set('svc-update-status-comfy', status);
  nodes.set('svc-update-comfy', button);
  nodes.set('svc-version-comfy', element());
  context.renderServiceVersion('comfy', { installed: 'old', latest: 'new', update_supported: true, update_available: true });
  assert.equal(button.disabled, true);
  run('renderServiceUpdateStatus("comfy", serviceUpdateStatuses.comfy)');
  assert.match(status.textContent, /Installing/);
  context.renderServiceUpdateStatus('comfy', { state: 'done', installed_after: 'new' });
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /new/);
});

test('auto-start survives changing service selection during save and prevents duplicate writes', async () => {
  const pending = deferred(); let calls = 0;
  const { context, nodes, run } = page(() => { calls++; return pending.promise; });
  run('servicesData = [{name:"comfy", autostart:false}]');
  const toggle = element(); toggle.checked = true;
  const saving = context.toggleServiceAutostart('comfy', toggle);
  await context.toggleServiceAutostart('comfy', toggle);
  assert.equal(calls, 1);
  const remountedToggle = element(); remountedToggle.disabled = true;
  nodes.set('svc-autostart-comfy', remountedToggle);
  pending.resolve({ status: 'ok' }); await saving;
  assert.equal(remountedToggle.checked, true);
  assert.equal(remountedToggle.disabled, false);
  assert.equal(run('servicesData[0].autostart'), true);
});

test('failed auto-start save restores the server value and releases the pending state', async () => {
  const { context, nodes, run } = page(async () => { throw Error('offline'); });
  run('servicesData = [{name:"comfy", autostart:false}]');
  const toggle = element(); toggle.checked = true; nodes.set('svc-autostart-comfy', toggle);
  await context.toggleServiceAutostart('comfy', toggle);
  assert.equal(toggle.checked, false); assert.equal(toggle.disabled, false);
  assert.equal(run('serviceAutostartPending.size'), 0);
});

test('state badge maps supervisor states and failed services read as errors', () => {
  const { run } = page(async () => ({}));
  assert.equal(run('stateBadge({state_raw:"STOPPED"}).cls'), 'stopped');
  assert.equal(run('stateBadge({state_raw:"FATAL"}).cls'), 'error');
  assert.equal(run('stateBadge({state_raw:"STARTING"}).cls'), 'starting');
});

const sample = [
  { name: 'controlpilot', state_raw: 'RUNNING', autostart: null, definition: { label: 'ControlPilot', category: null, port: 7878, capabilities: {} } },
  { name: 'invoke', state_raw: 'RUNNING', autostart: true, definition: { label: 'InvokeAI', category: 'inference', description: 'Images', capabilities: { open: true, update: true } } },
  { name: 'kohya', state_raw: 'FATAL', autostart: false, definition: { label: 'Kohya', category: 'training', description: 'Train', capabilities: { open: true } } },
  { name: 'jupyter', state_raw: 'STOPPED', autostart: false, definition: { label: 'JupyterLab', category: 'tools', description: 'Notebooks', capabilities: { open: true } } },
];
function rendered() {
  const root = { innerHTML: '', querySelectorAll: () => [] };
  const count = element();
  const t = page(async () => ({}));
  t.nodes.set('svc-groups', root); t.nodes.set('svc-count', count);
  t.context.serviceUrl = () => 'http://x';
  t.run('servicesData = ' + JSON.stringify(sample));
  return { ...t, root, count };
}

test('rows show a version line; Update only for supported and available', () => {
  const { context, nodes, root, count } = rendered();
  context.renderServices();
  for (const name of ['invoke', 'kohya', 'jupyter']) {
    assert.match(root.innerHTML, new RegExp(`id="svc-version-${name}"`));
    nodes.set(`svc-version-${name}`, element()); nodes.set(`svc-update-${name}`, element());
    nodes.set(`svc-available-${name}`, element()); nodes.set(`svc-detail-${name}`, element());
  }
  context.renderServiceVersion('invoke', { installed: '6.1', latest: '6.2', update_supported: true, update_available: true, source: 'pip' });
  context.renderServiceVersion('kohya', { installed: 'commit abc', latest: 'commit def', update_supported: false, update_available: true, source: 'git', detail: 'Comes with the image' });
  context.renderServiceVersion('jupyter', { installed: null, latest: null, update_supported: false, update_available: false, detail: 'Comes with the image' });
  assert.equal(nodes.get('svc-update-invoke').classList.contains('is-hidden'), false);
  assert.equal(nodes.get('svc-update-invoke').textContent, 'Update to 6.2');
  assert.equal(nodes.get('svc-available-invoke').textContent, 'Update available: 6.2');
  assert.equal(nodes.get('svc-update-kohya').classList.contains('is-hidden'), true);
  assert.equal(nodes.get('svc-available-kohya').classList.contains('is-hidden'), true);
  assert.match(nodes.get('svc-detail-kohya').textContent, /Comes with the image/);
  assert.equal(nodes.get('svc-version-jupyter').textContent, 'Version unknown');
  assert.match(nodes.get('svc-detail-jupyter').textContent, /Comes with the image/);
});

test('groups render with category colours, a tip and an autostart switch per row', () => {
  const { context, root } = rendered();
  context.renderServices();
  const html = root.innerHTML;
  for (const cls of ['cat-train', 'cat-infer', 'cat-tool']) assert.match(html, new RegExp(cls));
  assert.match(html, /id="svc-autostart-invoke"[^>]*checked/);
  assert.doesNotMatch(html, /id="svc-autostart-kohya"[^>]*checked/);
  assert.match(html, /class="tip" aria-label="About Kohya" aria-describedby="tip-kohya"/);
  assert.match(html, /It can't be stopped from here\./);
  assert.match(html, /Stopped with an error/);
});

test('a running ComfyUI is a GPU-sharing note, never a block on training', () => {
  const { context, root, run } = rendered();
  context.renderServices();
  assert.doesNotMatch(root.innerHTML, /svc-note/, 'no note while ComfyUI is stopped');
  // Running but idle: training must not wait for the user to stop it.
  run('servicesData = ' + JSON.stringify([...sample, { name: 'comfy', state_raw: 'RUNNING', autostart: true,
    definition: { label: 'ComfyUI', category: 'inference', description: 'Graphs', capabilities: { open: true } } }]));
  context.renderServices();
  assert.match(root.innerHTML, /<b>ComfyUI is running and holds part of the GPU\.<\/b> Training still starts and shares the GPU/);
  assert.doesNotMatch(root.innerHTML, /can\\?'t start|until it\\?'s stopped/);
});

test('optional editor shows missing state and install progress, failure and retry', () => {
  const { context, nodes, run } = page(async () => ({}));
  const install = element(), status = element();
  nodes.set('svc-install-code-server', install);
  nodes.set('svc-update-status-code-server', status);
  assert.equal(run('stateBadge({installed:false, state_raw:"FATAL"}).label'), 'Not installed');
  context.renderServiceUpdateStatus('code-server', { operation: 'install', state: 'running', last_line: 'Downloading' });
  assert.equal(install.disabled, true);
  assert.match(status.textContent, /Installing: Downloading/);
  context.renderServiceUpdateStatus('code-server', { operation: 'install', state: 'error', error: '<b>offline</b>' });
  assert.equal(install.disabled, false);
  assert.equal(install.textContent, 'Retry installation');
  assert.equal(status.textContent, 'Installation failed: <b>offline</b>');
  context.renderServiceUpdateStatus('code-server', { operation: 'install', state: 'done' });
  assert.match(status.textContent, /Start when ready/);
});

test('duplicate install clicks dispatch once and a lost response allows an idempotent retry', async () => {
  const pending = deferred(); let calls = 0;
  const { context, nodes } = page(() => { calls++; return pending.promise; });
  nodes.set('svc-install-code-server', element());
  nodes.set('svc-update-status-code-server', element());
  const request = context.startServiceInstall('code-server');
  await context.startServiceInstall('code-server');
  assert.equal(calls, 1);
  pending.reject(Error('offline')); await request;
  assert.equal(nodes.get('svc-install-code-server').disabled, false);
  assert.match(nodes.get('svc-update-status-code-server').textContent, /Could not confirm/);
  await context.startServiceInstall('code-server');
  assert.equal(calls, 2);
});
