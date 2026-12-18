const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
  const elements = new Map();
  const document = {getElementById(id) {
    if (!elements.has(id)) elements.set(id, {hidden: true, textContent: '', append() {}, classList: {toggle() {}}, querySelector: () => ({style: {}})});
    return elements.get(id);
  }};
  document.createElement = () => ({append() {}});
  const context = vm.createContext({window: {}, document, Intl, Number, Math});
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/model-catalog.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/dashboard.js', 'utf8'), context);
  return {context, elements, document};
}

test('This session shows the RunPod estimate and rate, or only uptime off RunPod', () => {
  const {context} = setup();
  const telemetry = {uptime_seconds: 9240, gpus: [{name: 'RTX 3090', mem_used: 2 * 1024 ** 3, mem_total: 24 * 1024 ** 3, util: 40}]};
  const pod = context.dashboardHardware(telemetry, {enabled: true, available: true, hourly_usd: 0.46, session_estimate_usd: 1.18});
  assert.equal(pod.session.v, '$1.18');
  assert.equal(pod.session.s, 'Up 2 h 34 min · $0.46/h');
  assert.equal(pod.gpu.s, '24 GB · Runpod pod');
  assert.equal(pod.gpu.v, 'RTX 3090');
  const named = context.dashboardHardware({gpus: [{name: 'NVIDIA GeForce RTX 3060 Laptop GPU'}]}, null).gpu;
  assert.equal(named.v, 'RTX 3060 Laptop GPU');
  assert.equal(named.title, 'NVIDIA GeForce RTX 3060 Laptop GPU');
  assert.equal(context.dashboardHardware({gpus: [{name: 'A100'}]}, null).gpu.v, 'A100');
  const local = context.dashboardHardware(telemetry, null);
  assert.equal(local.session.v, 'Up 2 h 34 min');
  assert.equal(local.session.s, '');
  assert.equal(local.gpu.s, '24 GB · this machine');
  const noEstimate = context.dashboardHardware(telemetry, {enabled: true, available: false, session_estimate_usd: null});
  assert.equal(noEstimate.session.v, 'Up 2 h 34 min');
});

test('hardware cells say Unavailable when the API omits a value and invent nothing', () => {
  const {context} = setup();
  const empty = context.dashboardHardware({gpus: [], disks: []}, null);
  assert.equal(empty.gpu.v, 'No GPU detected');
  for (const name of ['vram', 'use', 'disk', 'session']) assert.equal(empty[name].v, 'Unavailable');
  const gpuOnlyName = context.dashboardHardware({gpus: [{name: 'A'}], disks: [{total: 100, free: 40}]}, null);
  assert.equal(gpuOnlyName.vram.v, 'Unavailable');
  assert.equal(gpuOnlyName.use.v, 'Unavailable');
  assert.equal(gpuOnlyName.disk.pct, 60);
  assert.equal(context.dashboardHardware(null, null).gpu.v, 'Unavailable');
  const network = context.dashboardHardware({gpus: [], disks: [{total: 100 * 1024 ** 3, used: 25 * 1024 ** 3, free: null, capacity_source: 'runpod'}]}, null).disk;
  assert.deepEqual([network.v, network.u, network.pct], ['25.0', '/ 100 GB used', 25]);
});

test('storage meters distinguish measured workspace use from free space', () => {
  const context = vm.createContext({});
  context.window = context;
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/utils.js', 'utf8'), context);
  const label = {}, fill = {style: {}}, meter = {dataset: {}, setAttribute(key,value) { this[key]=value; }, querySelector: () => fill};
  const gb = 1024 ** 3;
  context.renderStorageUsage(label, meter, {total: 100*gb, used: 52*gb, free: null, capacity_source: 'runpod'});
  assert.equal(fill.style.width, '52%');
  assert.equal(label.textContent, '52 GB of 100 GB in workspace');
  assert.doesNotMatch(label.textContent, /free/);
  assert.match(meter['aria-label'], /52% of capacity/);
  context.renderStorageUsage(label, meter, {total: 100*gb, used: 52*gb, free: 48*gb});
  assert.equal(label.textContent, '48 GB free of 100 GB');
  assert.equal(fill.style.width, '52%');
});

test('storage meters handle zero, full, and missing capacity without inventing usage', () => {
  const context = vm.createContext({});
  context.window = context;
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/utils.js', 'utf8'), context);
  const label = {}, fill = {style: {}}, meter = {dataset: {}, setAttribute(key,value) { this[key]=value; }, querySelector: () => fill};
  context.renderStorageUsage(label, meter, {total: 100, used: 0});
  assert.equal(fill.style.width, '0%');
  assert.equal(meter.dataset.state, 'normal');
  assert.match(label.textContent, /^0 B/);
  context.renderStorageUsage(label, meter, {total: 100, used: 120});
  assert.equal(fill.style.width, '100%');
  assert.equal(meter.dataset.state, 'full');
  for (const disk of [{used: 52}, {total: 100}, null]) {
    context.renderStorageUsage(label, meter, disk);
    assert.equal(meter.dataset.state, 'unknown');
    assert.equal(fill.style.width, '0%');
    assert.doesNotMatch(meter['aria-label'], /%/);
  }
});

test('a non-RunPod answer or a failed request clears the estimate and stale navigation cannot update it', async () => {
  const {context, document} = setup();
  const cell = id => document.getElementById(id);
  vm.runInContext('dashboardData', context).telemetry = {uptime_seconds: 60, gpus: []};
  await context.refreshRunpod({active: true, json: async () => ({enabled: false}), check() {}});
  assert.equal(vm.runInContext('dashboardData', context).runpod, null);
  await context.refreshRunpod({active: true, json: async () => ({enabled: true, session_estimate_usd: 2}), check() {}});
  assert.equal(cell('dash-hw-session').textContent, '$2.00');
  await context.refreshRunpod({active: false, json: async () => ({enabled: true}), check() {throw Error('disposed');}});
  assert.equal(cell('dash-hw-session').textContent, '$2.00');
});
