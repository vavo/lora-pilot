// vavo on #55: a dataset build matches its exact folder. 1_robot and 10_robot both have the name robot. Run: node --test tests/test_dataset_page_folder.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {document} = require(path.resolve(__dirname, 'runs_stage_fake_dom.js'));
const {settle, pending, answer, useTestClock} = require(path.resolve(__dirname, 'runs_stage_harness.js'));
useTestClock(test);
const src = p => fs.readFileSync(path.resolve(__dirname, '..', 'apps/Portal/static', p), 'utf8');
const JOB = 'c'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.dp.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });

function boot() {
  const calls = [], tp = [], opened = [];
  const ctx = {document, console, setTimeout, clearTimeout, AbortController, JSON, Promise, Object, Array, Number, String, Math, Date, Set, Map, Error, RegExp, encodeURIComponent, decodeURIComponent,
    history: {replaceState() {}}, location: {hash: ''}};
  ctx.window = ctx;
  ctx.FormData = class { constructor() { this.m = []; } append(k, v) { this.m.push([k, v]); } };
  ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => {
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body || null;
    calls.push({url, method: opts.method || 'GET', body, resolve, reject, signal: opts.signal});
  });
  ctx.mountTagpilot = (screen, o) => { tp.push(o); return {embed: true, unsaved: () => 0}; };
  ctx.lorasOpen = hash => opened.push([hash, ctx.pendingNewLoraDataset]);
  ctx.lorasTrain = o => opened.push(['train', o.dataset]);
  vm.createContext(ctx);
  for (const f of ['screen-lifecycle', 'lora-flow-logic', 'lora-build-stage', 'lora-photos-stage', 'dataset-page']) vm.runInContext(src(`js/${f}.js`), ctx);
  document.body.replaceChildren();
  const root = document.createElement('div'); root.id = 'dp-root'; document.body.append(root);
  const h = (tag, props = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (name === 'class') el.className = value;
      else if (name === 'text') el.textContent = value;
      else if (name === 'on') for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn);
      else if (['type', 'href', 'disabled', 'hidden', 'title', 'value', 'id'].includes(name)) el[name] = value;
      else el.setAttribute(name, value === true ? '' : String(value));
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  };
  const shared = {h, svg: () => h('span'), errorText: e => String(e?.message || e), thumb: () => h('div'), plural: (n, a, b) => `${n} ${n === 1 ? a : b}`};
  const screen = ctx.createScreenLifecycle();
  const B = {ctx, calls, tp, opened, screen, shared, root, dp: ctx.datasetPage, went: []};
  B.go = (hash, replace) => B.went.push([hash, !!replace]);
  booted.push(B);
  return B;
}
const row = (n, cap, extra = {}) => ({name: '1_ds', display: 'ds', images: n, captioned_images: cap, used_by: [], preview_files: [], size_bytes: 1, ...extra});
const find = (B, f) => B.root.find(f);
const text = B => B.root.textContent;
const button = (B, label) => find(B, n => n.tagName === 'BUTTON' && n.textContent.trim() === label);
const byId = (B, id) => find(B, n => n.id === id);
const list = B => pending(B.calls, '/api/datasets', 'GET').filter(c => c.url === '/api/datasets');
const jobsRead = B => pending(B.calls, '/api/dataset-builder/jobs', 'GET').filter(c => c.url === '/api/dataset-builder/jobs');
const open = (B, folder, step = 'images') => B.dp.show({folder, step}, {screen: B.screen, shared: B.shared, go: B.go});
async function mount(B, rowData, jobs = [], step = "images", folder = "1_ds") {
  const shown = open(B, folder, step);
  await settle();
  for (const c of list(B)) answer(c, rowData === null ? [] : [rowData]);
  await settle();
  for (const c of jobsRead(B)) answer(c, jobs);
  await shown; await settle();
}

async function startReady(B) {
  button(B, 'Describe your subject').click(); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.value = 'A woman'; prompt.dispatch('input'); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle(); byId(B, 'dp-start').click(); await settle();
  return pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
}
const robot = (folder, extra = {}) => row(0, 0, {name: folder, display: 'Robot', ...extra});
// A paused standalone job made by the old builder, or by this page for 1_robot: it saves into 1_robot.
const paused = (spec = {}) => ({id: JOB, status: 'paused', spec: {name: 'robot', lora_id: null, ...spec}, lora_id: null, created_at: '2026-12-11T10:00:00', items: [], references: []});

test('ownJob matches the exact folder: a 1_robot job is not the job of 10_robot, and a 10_robot job is not the job of 1_robot', () => {
  const {ownJob, jobFolder} = boot().dp;
  assert.equal(ownJob([paused()], '1_robot').id, JOB);
  assert.equal(ownJob([paused()], '10_robot'), null);
  assert.equal(ownJob([paused({dataset: '10_robot'})], '10_robot').id, JOB);
  assert.equal(ownJob([paused({dataset: '10_robot'})], '1_robot'), null);
  assert.equal(jobFolder({name: 'robot'}), '1_robot'); assert.equal(jobFolder({name: 'robot', dataset: null}), '1_robot');
  for (const spec of [null, {}, {name: 5}, {dataset: 7, name: 5}]) assert.equal(jobFolder(spec), null);
});

test('opening 10_robot with a paused 1_robot job does not resume it: the page offers a new build', async () => {
  const B = boot(); await mount(B, robot('10_robot'), [paused()], 'images', '10_robot');
  assert.equal(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length, 0, 'the 1_robot job is not read');
  assert.match(text(B), /Add the images this dataset holds/);
});

test('opening 1_robot with that paused job resumes it', async () => {
  const B = boot(); await mount(B, robot('1_robot'), [paused()], 'images', '1_robot');
  assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length);
});

test('opening 10_robot resumes its own job, also with an older 1_robot job in the list', async () => {
  const B = boot();
  const own = {...paused({dataset: '10_robot'}), id: 'd'.repeat(32), created_at: '2026-12-11T09:00:00'};
  await mount(B, robot('10_robot'), [paused(), own], 'images', '10_robot');
  assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${own.id}`, 'GET').length);
  assert.equal(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length, 0);
});

test('a new build on 10_robot and on 1_robot sends the exact folder with the name', async () => {
  for (const folder of ['10_robot', '1_robot']) {
    const B = boot(); await mount(B, robot(folder), [paused({dataset: folder === '1_robot' ? '10_robot' : undefined})], 'images', folder);
    const post = await startReady(B);
    const spec = JSON.parse(post.body.m.find(([k]) => k === 'spec')[1]);
    assert.equal(spec.dataset, folder); assert.equal(spec.name, 'robot');
    B.dp.hide(); B.screen.dispose(); booted.splice(booted.indexOf(B), 1);
  }
});

test('a folder the builder cannot fill (no <repeats>_ prefix, or a space) offers a rename, not Generate', async () => {
  for (const folder of ['robot', '1_my robot']) {
    const B = boot(); await mount(B, robot(folder), [], 'images', folder);
    assert.ok(byId(B, 'dp-gen-name'), folder); assert.ok(!button(B, 'Describe your subject'));
    B.dp.hide(); B.screen.dispose(); booted.splice(booted.indexOf(B), 1);
  }
});

test('the "already running" link opens the exact folder of the running dataset job', async () => {
  const B = boot(); await mount(B, robot('1_robot'), [], 'images', '1_robot');
  const post = await startReady(B);
  post.done = true; post.reject(new Error('A dataset job is already running. Pause it before making changes.')); await settle();
  for (const c of jobsRead(B)) answer(c, [{...paused({dataset: '10_robot'}), status: 'generating'}]);
  await settle();
  const a = find(B, n => n.tagName === 'A' && /Open/.test(n.textContent));
  assert.equal(a.href, '#datasets/10_robot');
});
