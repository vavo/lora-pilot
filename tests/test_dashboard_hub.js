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
const runs = (...statuses) => ({total: statuses.length, runs: statuses.map(status => ({status}))});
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
  assert.equal(hub.train.state, '3 LoRAs · 1 training · 2 trained');
  assert.equal(hub.train.cta, 'Open LoRAs');
});

test('card state lines use real numbers only', () => {
  const {context} = load();
  const fresh = context.dashboardHub({models: [model('realvisxl-v5', 'checkpoint', 6938065488, false)], runs: runs(), gallery: {available: true}});
  assert.equal(fresh.models.state, 'None yet · RealVisXL v5 is 6.9 GB');
  assert.equal(fresh.gallery.state, 'Images and videos from this box');
  assert.equal(context.dashboardHub({models: [], runs: runs(), gallery: {available: false}}).models.state, 'None yet');
  assert.equal(context.dashboardHub({models: [], runs: runs(), gallery: {available: false}}).gallery.state, 'Gallery unavailable');
  const ready = context.dashboardHub({models: [model('a', 'checkpoint', 2e9), model('b', 'lora', 5e8), model('c', 'vae', 1e9, false)], runs: runs()});
  assert.equal(ready.models.state, '2 models ready · 2.5 GB');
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
