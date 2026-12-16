const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function load() {
  const elements = new Map(), listeners = new Map();
  const make = id => ({id, textContent: '', hidden: false, dataset: {kicker: 'Get'}, style: {}, children: [],
    classList: {toggle() {}, add() {}, remove() {}}, append() {}, replaceChildren(...nodes) { this.children = nodes; },
    querySelector: () => make('inner'), setAttribute() {}, addEventListener() {}});
  const document = {getElementById: id => { if (!elements.has(id)) elements.set(id, make(id)); return elements.get(id); },
    createElement: () => make('new')};
  const requests = [];
  const window = {
    addEventListener: (name, fn) => { (listeners.get(name) || listeners.set(name, new Set()).get(name)).add(fn); },
    removeEventListener: (name, fn) => listeners.get(name)?.delete(fn),
    workspaceStatus: {activeItems: () => [], runningRow: job => ({row: job.label})},
    fetchJson: url => { requests.push(url); return new Promise(() => {}); }};
  const context = vm.createContext({document, Intl, Number, Math, console, setTimeout, clearTimeout, AbortController, DOMException, URL});
  Object.assign(context, window);
  context.window = context;
  for (const file of ['screen-lifecycle', 'dashboard']) vm.runInContext(fs.readFileSync(`apps/Portal/static/js/${file}.js`, 'utf8'), context);
  return {context, elements, listeners, requests, emit: items => [...(listeners.get('workspace-activity') || [])].forEach(fn => fn({detail: {items}}))};
}

const model = (name, type, size = 1e9, installed = true) => ({name, type, installed, size_bytes: size, expected_size_bytes: size});
// The API's page of runs, with its counts over the whole history.
const runs = (...statuses) => ({total: statuses.length, runs: statuses.map(status => ({status})),
  succeeded_count: statuses.filter(status => status === 'succeeded').length,
  active_id: statuses.includes('running') ? 'a'.repeat(32) : null});
const primaries = hub => ['generate', 'train', 'gallery', 'models'].filter(name => hub[name].primary);

test('Start here: a fresh box starts with Models', () => {
  const {context} = load();
  const hub = context.dashboardHub({models: [], runs: runs()});
  assert.equal(hub.start, 'models');
  assert.deepEqual(primaries(hub), ['models']);
  assert.equal(hub.models.cta, 'Get a base model');
  assert.match(hub.intro, /^Welcome\. Nothing works without a base model/);
  // A LoRA file alone is not a base model.
  assert.equal(context.dashboardHub({models: [model('x-lora', 'lora')], runs: runs()}).start, 'models');
});

test('Start here: a base model and no training runs points at Train a LoRA', () => {
  const {context} = load();
  const hub = context.dashboardHub({models: [model('base', 'checkpoint')], runs: runs()});
  assert.equal(hub.start, 'train');
  assert.deepEqual(primaries(hub), ['train']);
  assert.equal(hub.train.cta, 'Train a LoRA');
  assert.equal(hub.intro, 'Your GPU box at a glance, and where to go next.');
});

test('with a base model and runs there is no Start here and exactly one primary button', () => {
  const {context} = load();
  const hub = context.dashboardHub({models: [model('base', 'checkpoint')], runs: runs('running', 'succeeded', 'succeeded')});
  assert.equal(hub.start, '');
  assert.deepEqual(primaries(hub), ['train']);
  assert.equal(hub.train.state, '3 runs · 1 training · 2 succeeded');
  assert.equal(hub.train.cta, 'Open LoRAs');
});

test('the LoRAs card counts runs, and successes over the whole history', () => {
  const {context} = load();
  const base = [model('base', 'checkpoint')];
  assert.equal(context.dashboardHub({models: base, runs: runs()}).train.state, 'No training runs yet');
  // One failed run with no checkpoint is a run, not a LoRA.
  assert.equal(context.dashboardHub({models: base, runs: runs('failed')}).train.state, '1 run');
  // The API sends one page of 100 runs, but its counts cover all 250.
  const page = {total: 250, runs: Array(100).fill({status: 'failed'}), succeeded_count: 140, active_id: null};
  assert.equal(context.dashboardHub({models: base, runs: page}).train.state, '250 runs · 140 succeeded');
  // An older API without the count shows no success subtotal rather than one from a partial page.
  const old = {total: 250, runs: Array(100).fill({status: 'succeeded'})};
  assert.equal(context.dashboardHub({models: base, runs: old}).train.state, '250 runs');
});

test('the disk cell marks estimated free space with ~ and a tooltip', () => {
  const {context} = load();
  const gb = 1024 ** 3;
  const measured = context.dashboardHardware({disks: [{total: 200 * gb, free: 150 * gb}]}, null).disk;
  assert.equal(measured.v, '150');
  assert.equal(measured.title, '');
  const estimated = context.dashboardHardware({disks: [{total: 50 * gb, free: 30 * gb},
    {total: 200 * gb, free: 150 * gb, used: 50 * gb, capacity_source: 'configured', estimated: true}]}, null).disk;
  assert.equal(estimated.v, '~150');
  assert.equal(estimated.u, '/ 200 GB free');
  assert.match(estimated.title, /Estimated free space/);
});

test('card state lines use real numbers only', () => {
  const {context} = load();
  const fresh = context.dashboardHub({models: [model('realvisxl-v5', 'checkpoint', 6938065488, false)], runs: runs(), gallery: {total: 1234}});
  assert.equal(fresh.models.state, 'None yet · RealVisXL v5 is 6.9 GB');
  assert.equal(fresh.gallery.state, '1,234 files');
  assert.equal(context.dashboardHub({models: [], runs: runs(), gallery: null}).models.state, 'None yet');
  assert.equal(context.dashboardHub({models: [], runs: runs(), gallery: null}).gallery.state, 'Status unavailable');
  const ready = context.dashboardHub({models: [model('a', 'checkpoint', 2e9), model('b', 'lora', 5e8), model('c', 'vae', 1e9, false)], runs: runs()});
  // LoRAs are not counted as models here; the Models page counts them apart.
  assert.equal(ready.models.state, '1 model ready · 2.0 GB');
  const busy = context.dashboardHub({models: [], runs: runs(), jobs: [{kind: 'download', state: 'running', progress: 41.6}]});
  assert.equal(busy.models.state, 'Downloading · 42%');
  assert.equal(context.dashboardHub({models: null, runs: null}).start, '');
});

test('Running now renders from the tray hook without a request of its own and stops after dispose', async () => {
  const {context, elements, listeners, requests, emit} = load();
  const screen = context.createScreenLifecycle();
  await context.initDashboard(screen);
  assert.equal(requests.some(url => url.includes('/api/activity')), false);
  assert.equal(listeners.get('workspace-activity').size, 1);
  emit([{id: 'training:1', kind: 'training', label: 'Maya portrait', state: 'running', progress: 68}]);
  assert.equal(elements.get('dash-running-title').textContent, 'Running now');
  assert.equal(elements.get('dash-running-count').textContent, '1 job');
  assert.deepEqual(elements.get('dash-running').children, [{row: 'Maya portrait'}]);
  emit([]);
  assert.equal(elements.get('dash-running-title').textContent, 'Nothing running');
  assert.match(elements.get('dash-running').children[0].textContent, /show up here and in the bar above/);
  screen.dispose();
  assert.equal(listeners.get('workspace-activity').size, 0);
  emit([{id: 'x', kind: 'training', label: 'Late', state: 'running'}]);
  assert.equal(elements.get('dash-running-title').textContent, 'Nothing running');
  assert.equal(requests.some(url => url.includes('/api/activity')), false);
});

test('the Dashboard and the Models page count the same models from the same list', () => {
  const {context} = load();
  const list = [model('a', 'checkpoint', 2e9), model('v', 'vae', 1e9), model('l', 'lora', 5e8), model('n', 'checkpoint', 1e9, false)];
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/model-catalog.js', 'utf8') + fs.readFileSync('apps/Portal/static/js/models.js', 'utf8'), context);
  const page = context.modelsLogic.installedSummary(list, [{path: 'checkpoints/x.safetensors'}]);
  assert.equal(page.models, 2);
  assert.equal(context.dashboardHub({models: list, runs: runs()}).models.state, `${page.models} models ready · 3.0 GB`);
  assert.equal(context.modelsLogic.ledeText(list, true, [{path: 'checkpoints/x.safetensors'}]), '2 models · 1 LoRA · 1 other file');
});

test('a failed models request shows no count on the Dashboard', () => {
  const {context} = load();
  assert.equal(context.dashboardHub({models: null, runs: runs()}).models.state, 'Status unavailable');
});
