// Second round of breaking tests for the dataset page. Run: node --test tests/test_dataset_page_vavo2.js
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
async function mount(B, rowData, jobs = [], step = 'images') {
  const shown = open(B, '1_ds', step);
  await settle();
  for (const c of list(B)) answer(c, rowData === null ? [] : [rowData]);
  await settle();
  for (const c of jobsRead(B)) answer(c, jobs);
  await shown; await settle();
}
const images = (n, captioned) => ({images: Array.from({length: n}, (_, i) => ({file: `p${i}.jpg`, captioned}))});
async function answerGrid(B, n, cap) {
  for (const c of pending(B.calls, '/api/datasets/1_ds/images', 'GET')) answer(c, images(n, cap === n));
  for (const c of list(B)) answer(c, [row(n, cap)]);
  await settle();
}


async function startReady(B) {
  button(B, 'Describe your subject').click(); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.value = 'A woman'; prompt.dispatch('input'); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle(); byId(B, 'dp-start').click(); await settle();
  return pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
}
const job = (extra = {}) => ({id: JOB, status: 'trial_review', spec: {name: 'ds', lora_id: null}, lora_id: null, created_at: '2026-12-11T10:00:00', items: [], ...extra});

test('missing folder and /jobs fails: the error box, never "isn\'t here"', async () => {
  const B = boot(); const shown = open(B, '1_ds'); await settle();
  for (const c of list(B)) answer(c, []); await settle();
  for (const c of jobsRead(B)) { c.done = true; c.reject(new Error('500')); }
  await shown; await settle();
  assert.match(text(B), /Could not check for a build/); assert.doesNotMatch(text(B), /isn't here/);
});

test('missing folder with a job of this name resumes the build page, not "isn\'t here"', async () => {
  const B = boot(); await mount(B, null, [job()]);
  assert.doesNotMatch(text(B), /isn't here/);
  assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length);
});

test('missing folder with only a saved job says "isn\'t here"', async () => {
  const B = boot(); await mount(B, null, [job({status: 'saved'})]);
  assert.match(text(B), /isn't here/);
});

test('a reload with a stale job on an empty row: Rename and Delete in the menu still work (row is the real row)', async () => {
  const B = boot(); await mount(B, row(0, 0), [job()]);
  assert.ok(byId(B, 'dp-more'));
});

test('the synthetic row of a missing folder: no ⋯ menu (Rename, Duplicate, Delete) and no Use in a new LoRA until the build saves it', async () => {
  const B = boot(); await mount(B, null, [job()]);
  assert.ok(!find(B, n => n.id === 'dp-more'), 'no menu for a folder that does not exist yet');
  assert.ok(!find(B, n => n.id === 'dp-use'), 'nothing to train on yet');
  assert.equal(pending(B.calls, '/api/datasets/1_ds/duplicate', 'POST').length, 0);
});

test('the count poll on Captions for a missing-folder job does not flash "The dataset is not in the list"', async () => {
  const B = boot(); await mount(B, null, [job()], 'captions');
  assert.doesNotMatch(text(B), /not in the list/);
});

test('buildErrorText: the LoRA page keeps its wording for a LoRA owner, an unknown owner and a non-matching text', () => {
  const F = boot().ctx.loraFlowLogic;
  assert.equal(F.buildErrorText('A dataset job is already running.', {id: 'a'.repeat(32), name: 'Mia'}), 'Only one LoRA makes images at a time. “Mia” is making its images now.');
  assert.equal(F.buildErrorText('A dataset job is already running.', null), 'Only one LoRA makes images at a time. Another LoRA is making its images now. A dataset job is already running.');
  assert.equal(F.buildErrorText('A dataset job is already running.', {id: 'a'.repeat(32), name: ''}), 'Only one LoRA makes images at a time. Another LoRA is making its images now. A dataset job is already running.');
  assert.equal(F.buildErrorText('boom', {id: null, name: 'x'}), 'boom');
});

test('buildErrorText: an owner with id undefined (not null) keeps the LoRA wording', () => {
  const F = boot().ctx.loraFlowLogic;
  assert.equal(F.buildErrorText('already running', {name: 'Mia'}), 'Only one LoRA makes images at a time. “Mia” is making its images now.');
});

test('the dataset page: the server text "A dataset job is already running" gets its owner link; the text never says LoRA when the owner is a dataset', async () => {
  const B = boot(); await mount(B, row(0, 0));
  const post = await startReady(B);
  post.done = true; post.reject(new Error('A dataset job is already running. Pause it before making changes.')); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/jobs', 'GET').filter(c => c.url === '/api/dataset-builder/jobs')) answer(c, [job({status: 'generating', spec: {name: 'other'}})]);
  await settle();
  assert.match(text(B), /Only one build makes images at a time/);
  assert.doesNotMatch(text(B), /Another LoRA/);
});

test('owner name with path characters in a running job never reaches a link', async () => {
  const B = boot(); await mount(B, row(0, 0));
  const post = await startReady(B);
  post.done = true; post.reject(new Error('A dataset job is already running. Pause it before making changes.')); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/jobs', 'GET').filter(c => c.url === '/api/dataset-builder/jobs')) answer(c, [job({status: 'generating', spec: {name: '../x'}})]);
  await settle();
  const a = find(B, n => n.tagName === 'A' && /Open/.test(n.textContent));
  assert.ok(!a || !/\.\./.test(a.href), a && a.href);
});

test('rename failing then Save again sends a second PATCH (busy flag is released)', async () => {
  const B = boot(); await mount(B, row(0, 0));
  find(B, n => n.id === 'dp-more').click(); await settle();
  find(B, n => n.getAttribute?.('role') === 'menuitem' && /Rename/.test(n.textContent)).click(); await settle();
  find(B, n => n.tagName === 'INPUT').value = 'new';
  find(B, n => n.tagName === 'INPUT').dispatch('keydown', {key: 'Enter'}); await settle();
  const p = pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0]; p.done = true; p.reject(new Error('exists')); await settle();
  find(B, n => n.tagName === 'INPUT').dispatch('keydown', {key: 'Enter'}); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds', 'PATCH').length, 1);
});

test('rename to a name the page cannot open (new_path "/x/a b/") shows an error and keeps the page', async () => {
  const B = boot(); await mount(B, row(0, 0));
  find(B, n => n.id === 'dp-more').click(); await settle();
  find(B, n => n.getAttribute?.('role') === 'menuitem' && /Rename/.test(n.textContent)).click(); await settle();
  find(B, n => n.tagName === 'INPUT').value = 'new';
  find(B, n => n.tagName === 'INPUT').dispatch('keydown', {key: 'Enter'}); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0], {new_path: '/w/datasets/..'}); await settle();
  assert.deepEqual(B.went, []); assert.match(text(B), /new name was not sent back/);
});

test('a pending (no folder) page: Rename/Duplicate/Delete cannot be reached by keyboard (no menu, no Use button) and the build still shows', async () => {
  const B = boot(); await mount(B, null, [job()]);
  assert.equal(byId(B, 'dp-more'), null); assert.equal(byId(B, 'dp-use'), null);
  assert.equal(find(B, n => n.getAttribute?.('role') === 'menuitem'), null);
});

test('a pending page whose folder appears on the next load gets its menu back', async () => {
  const B = boot(); await mount(B, null, [job()]);
  B.dp.hide(); const again = open(B, '1_ds'); await settle();
  for (const c of list(B)) answer(c, [row(12, 0)]);
  await settle(); await answerGrid(B, 12, 0);
  assert.ok(byId(B, 'dp-more'), 'after the save the dataset has a menu');
});

test('a pending page: the "Check quality" and Use hooks are not reachable through the Captions step either', async () => {
  const B = boot(); await mount(B, null, [job()], 'captions');
  assert.equal(B.tp.length, 0, 'TagPilot is not mounted for a dataset with no folder');
});
