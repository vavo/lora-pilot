// The dataset page #datasets/<folder> (dataset-page.js), on the photo grid and build stages shared with the LoRA page.
// Run from the repo root: node --test tests/test_dataset_page.js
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
async function answerGrid(B, n, cap, extra = {}) {
  for (const c of pending(B.calls, '/api/datasets/1_ds/images', 'GET')) answer(c, images(n, cap === n));
  for (const c of list(B)) answer(c, [row(n, cap, extra)]);
  await settle();
}

test('the route parse: the Images step, the Captions step, and a hash that is no dataset page', () => {
  const {parseRoute, hashOf} = boot().dp;
  assert.deepEqual({...parseRoute('#datasets/1_ds')}, {folder: '1_ds', step: 'images'});
  assert.deepEqual({...parseRoute('#datasets/1_a%20b/captions')}, {folder: '1_a b', step: 'captions'});
  for (const bad of ['#datasets', '#datasets/', '#datasets/1_ds/other', '#datasets/..', '#datasets/a%2Fb', '#loras/1_ds', '#datasets/1_ds/captions/x']) assert.equal(parseRoute(bad), null, bad);
  assert.equal(hashOf('1_ds', 'captions'), '#datasets/1_ds/captions');
});

test('an empty dataset with no build shows both ways and never mounts TagPilot; Captions is locked', async () => {
  const B = boot(); await mount(B, row(0, 0));
  const t = text(B);
  assert.match(t, /Add the images this dataset holds/); assert.match(t, /My photos/); assert.match(t, /Generate from a description/); assert.match(t, /Add images first/);
  assert.ok(button(B, 'Add photos')); assert.ok(button(B, 'Describe your subject'));
  assert.equal(B.tp.length, 0);
  assert.equal(byId(B, 'dp-step-captions'), null, 'a locked step is no link');
});

test('a dataset with images mounts the photo grid with no LoRA; its Caption link is #datasets/<f>/captions', async () => {
  const B = boot(); await mount(B, row(12, 0));
  await answerGrid(B, 12, 0);
  assert.doesNotMatch(text(B), /12 kept/, 'the head holds the counts');
  const link = find(B, n => n.tagName === 'A' && /^Caption 12/.test(n.textContent));
  assert.equal(link.href, '#datasets/1_ds/captions');
  assert.equal(B.tp.length, 0);
  assert.match(text(B), /12 without a caption/);
});

test('all captioned: the grid says "Use in a new LoRA" and the click opens New LoRA with this dataset', async () => {
  const B = boot(); await mount(B, row(12, 12));
  await answerGrid(B, 12, 12);
  assert.match(byId(B, 'dp-use').className, /primary/);
  assert.equal(find(B, n => n.tagName === 'A' && n.textContent === 'Use in a new LoRA'), null, 'Use in a new LoRA shows once, in the head');
  byId(B, 'dp-use').click();
  assert.deepEqual(B.opened.at(-1), ['#loras/new', '1_ds']);
});

test('a character dataset (a robot, a mascot) sends subject character, so the builder keeps its design and does not make a person (pod check)', async () => {
  const B = boot(); await mount(B, row(0, 0));
  button(B, 'Describe your subject').click(); await settle();
  const kind = byId(B, 'dp-gen-kind'); assert.equal(kind.value, 'person', 'a person is the default, as on New LoRA');
  kind.value = 'character'; kind.dispatch('change'); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.value = 'A friendly brass robot'; prompt.dispatch('input'); await settle();
  assert.equal(byId(B, 'dp-gen-kind').value, 'character', 'a redraw keeps the choice');
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle(); byId(B, 'dp-start').click(); await settle();
  const post = pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
  assert.equal(JSON.parse(post.body.m.find(([k]) => k === 'spec')[1]).subject, 'character');
});

test('a reload of a character build asks "Same character?", from the job spec (pod check)', async () => {
  const B = boot();
  const items = [0, 1, 2].map(i => ({slot: i, shot: 'Close-up view', file: `image-00${i}-0.png`, accepted: false, attempts: 1})).concat([{slot: 3, shot: 'Full-body view', attempts: 0}]);
  const job = {id: JOB, status: 'trial_review', spec: {name: 'ds', lora_id: null, subject: 'character'}, lora_id: null, trial_approved: false, items, references: ['reference-0.png'], reference: 'reference-0.png'};
  await mount(B, row(0, 0), [job]);
  answer(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET')[0], job); await settle();
  assert.match(text(B), /Same character\?/); assert.doesNotMatch(text(B), /Same person\?/);
});

test('Start sends a spec named for the dataset leaf with no lora_id, then shows the build', async () => {
  const B = boot(); await mount(B, row(0, 0));
  button(B, 'Describe your subject').click(); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.value = 'A woman with dark hair'; prompt.dispatch('input'); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle();
  const start = byId(B, 'dp-start'); assert.equal(start.disabled, false);
  start.click(); await settle();
  const post = pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
  const spec = JSON.parse(post.body.m.find(([k]) => k === 'spec')[1]);
  assert.equal(spec.name, 'ds'); assert.equal('lora_id' in spec, false); assert.equal(spec.subject, 'person'); assert.equal(spec.source, 'prompt'); assert.match(spec.trigger, /^[A-Za-z][A-Za-z0-9_]*$/);
  answer(post, {id: JOB, status: 'preparing', phase: 'reference', items: [], references: [], spec, lora_id: null}); await settle();
  assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length, 'the build stage reads its job');
  assert.equal(B.tp.length, 0);
});

test('a reload finds the unsaved job of this dataset from GET /jobs, not a LoRA job, a saved one or another dataset', async () => {
  const B = boot();
  const mk = (id, name, extra = {}) => ({id, status: 'trial_review', spec: {name, lora_id: null}, lora_id: null, created_at: '2026-12-11T10:00:00', items: [], ...extra});
  const jobs = [mk('1'.repeat(32), 'other'), mk('2'.repeat(32), 'ds', {status: 'saved'}), mk('3'.repeat(32), 'ds', {spec: {name: 'ds', lora_id: 'a'.repeat(32)}, lora_id: 'a'.repeat(32)}),
    mk('4'.repeat(32), 'ds', {created_at: '2026-12-11T09:00:00'}), mk(JOB, 'ds')];
  assert.equal(B.dp.ownJob(jobs, '1_ds').id, JOB);
  await mount(B, row(0, 0), jobs);
  assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length);
  assert.doesNotMatch(text(B), /Add the images this dataset holds/);
});

test('the pill text for 0, partial and all captioned; the Captions step mounts TagPilot for this dataset', async () => {
  const sandbox = {window: {formatBytes: n => String(n)}, document: {}, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: n => String(n)};
  vm.runInNewContext(src('js/datasets.js'), sandbox);
  const next = o => JSON.parse(JSON.stringify(sandbox.window.datasetsLogic.datasetNextStep(o)));
  assert.deepEqual(next({images: 0}), {text: 'Add images', tone: ''});
  assert.deepEqual(next({images: 5, captioned_images: 2}), {text: 'Caption 3', tone: 'warn'});
  assert.deepEqual(next({images: 5, captioned_images: 5}), {text: 'Captioned', tone: 'ok'});
  const B = boot(); await mount(B, row(5, 5), [], 'captions');
  assert.match(text(B), /5 of 5 captioned/);
  assert.equal(B.tp.length, 1); assert.equal(B.tp[0].dataset, '1_ds'); assert.equal(B.tp[0].trigger, '');
  B.tp[0].onTrain('1_ds'); assert.deepEqual(B.opened.at(-1), ['train', '1_ds']);
});

test('a failed /api/datasets load shows the error and Try again, never 0; Try again reads again', async () => {
  const B = boot();
  const shown = open(B, '1_ds'); await settle();
  const c = pending(B.calls, '/api/datasets')[0]; c.done = true; c.reject(new Error('boom')); await shown; await settle();
  assert.match(text(B), /did not load/); assert.match(text(B), /boom/); assert.doesNotMatch(text(B), /0 images|My photos/);
  byId(B, 'dp-retry').click(); await settle();
  answer(pending(B.calls, '/api/datasets')[0], [row(0, 0)]); await settle();
  answer(pending(B.calls, '/api/dataset-builder/jobs')[0], []); await settle();
  assert.match(text(B), /My photos/);
});

test('an unknown folder says "That dataset isn\'t here" with Back to Datasets', async () => {
  const B = boot(); await mount(B, null);
  assert.match(text(B), /That dataset isn't here/); assert.ok(find(B, n => n.tagName === 'A' && n.textContent === 'Back to Datasets' && n.href === '#datasets'));
});

test('a late answer for another dataset does not draw', async () => {
  const B = boot();
  const first = open(B, '1_old'); await settle();
  const stale = pending(B.calls, '/api/datasets')[0];
  const second = open(B, '1_ds'); await settle();
  answer(stale, [row(7, 7, {name: '1_old', display: 'old'})]); await settle();
  assert.doesNotMatch(text(B), /7 images/);
  for (const c of list(B)) answer(c, [row(0, 0)]);
  await settle();
  for (const c of jobsRead(B)) answer(c, []);
  await first.catch(() => {}); await second; await settle();
  assert.match(text(B), /My photos/); assert.doesNotMatch(text(B), /\bold\b/);
});

test('Captions, then Images, then Captions again on the same dataset draws the count bar again (review P1)', async () => {
  const B = boot(); await mount(B, row(5, 5), [], 'captions');
  assert.match(text(B), /5 of 5 captioned/);
  await B.dp.show({folder: '1_ds', step: 'images'}, {screen: B.screen, shared: B.shared, go: B.go}); await settle();
  await B.dp.show({folder: '1_ds', step: 'captions'}, {screen: B.screen, shared: B.shared, go: B.go}); await settle();
  assert.match(text(B), /5 of 5 captioned/);
  assert.equal(byId(B, 'dp-cap-use'), null, 'the head holds Use in a new LoRA');
});

test('a folder that is not there yet but has an unsaved build (classic build, a save that stopped) shows the build, not "isn\'t here" (review P1)', async () => {
  const B = boot();
  const job = {id: JOB, status: 'review', spec: {name: 'ds', lora_id: null}, lora_id: null, created_at: '2026-12-11T10:00:00', items: []};
  await mount(B, null, [job]);
  assert.doesNotMatch(text(B), /isn't here/);
  assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length, 'the build stage reads its job');
  const B2 = boot(); await mount(B2, null, []);
  assert.match(text(B2), /That dataset isn't here/);
});

test('a second build while one runs names who holds the builder, with a link (review P2)', async () => {
  const B = boot(); await mount(B, row(0, 0));
  button(B, 'Describe your subject').click(); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.value = 'A woman'; prompt.dispatch('input'); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle(); byId(B, 'dp-start').click(); await settle();
  const post = pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
  post.done = true; post.reject(new Error('A dataset job is already running. Pause it before making changes.')); await settle();
  assert.match(text(B), /Only one LoRA makes images at a time/);
  const read = pending(B.calls, '/api/dataset-builder/jobs', 'GET').filter(c => c.url === '/api/dataset-builder/jobs').at(-1);
  answer(read, [{id: '9'.repeat(32), status: 'generating', spec: {name: 'robot', lora_id: null}, lora_id: null}]); await settle();
  assert.match(text(B), /Only one build makes images at a time\. The dataset “robot” is making its images now\./);
  assert.equal(find(B, n => n.tagName === 'A' && n.textContent === 'Open it').href, '#datasets/1_robot');
});

test('pin 18: click the title or the pencil, type, Enter saves with a PATCH; Esc cancels; a failure keeps the old name and shows the error', async () => {
  const B = boot(); await mount(B, row(0, 0));
  assert.ok(byId(B, 'dp-rename-btn'), 'the pencil icon button');
  byId(B, 'dp-title').click(); await settle();
  let input = find(B, n => n.tagName === 'INPUT');
  input.value = 'new'; input.dispatch('input'); input.dispatch('keydown', {key: 'Escape'}); await settle();
  assert.equal(find(B, n => n.tagName === 'INPUT'), null, 'Esc cancels');
  assert.equal(pending(B.calls, '/api/datasets/1_ds', 'PATCH').length, 0);
  assert.match(byId(B, 'dp-title').textContent, /ds/);
  byId(B, 'dp-rename-btn').click(); await settle();
  input = find(B, n => n.tagName === 'INPUT'); input.value = 'new';
  input.dispatch('keydown', {key: 'Enter'}); await settle();
  const p = pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0];
  assert.deepEqual(p.body, {name: 'new'});
  p.done = true; p.reject(new Error('Dataset with new name already exists')); await settle();
  assert.match(text(B), /already exists/);
  assert.equal(find(B, n => n.tagName === 'INPUT').value, 'new');
  input = find(B, n => n.tagName === 'INPUT'); input.dispatch('keydown', {key: 'Escape'}); await settle();
  assert.match(byId(B, 'dp-title').textContent, /ds/, 'the old name stays');
  assert.deepEqual(B.went, []);
});

test('pin 18: blur saves the new name; an unchanged name sends nothing', async () => {
  const B = boot(); await mount(B, row(0, 0));
  byId(B, 'dp-rename-btn').click(); await settle();
  let input = find(B, n => n.tagName === 'INPUT');
  input.dispatch('blur'); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds', 'PATCH').length, 0);
  byId(B, 'dp-rename-btn').click(); await settle();
  input = find(B, n => n.tagName === 'INPUT'); input.value = 'fresh'; input.dispatch('blur'); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0], {new_path: '/w/datasets/1_fresh'}); await settle();
  assert.deepEqual(B.went.at(-1), ['#datasets/1_fresh', true]);
});

test('pin 21: the head holds the counts and Use in a new LoRA once; the grid and the strip repeat neither', async () => {
  const B = boot(); await mount(B, row(12, 12));
  await answerGrid(B, 12, 12);
  const t = text(B);
  assert.equal((t.match(/12 images/g) || []).length, 1);
  assert.equal((t.match(/12 captioned/g) || []).length, 1);
  assert.equal((t.match(/Use in a new LoRA/g) || []).length, 1);
  assert.equal((t.match(/ds/g) || []).length, 2, "the name shows in the breadcrumb and the title only");
});

test('review: after a failed rename, blur with the same draft sends nothing; typing clears the error', async () => {
  const B = boot(); await mount(B, row(0, 0));
  byId(B, 'dp-rename-btn').click(); await settle();
  let input = find(B, n => n.tagName === 'INPUT'); input.value = 'new';
  input.dispatch('keydown', {key: 'Enter'}); await settle();
  const p = pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0]; p.done = true; p.reject(new Error('exists')); await settle();
  input = find(B, n => n.tagName === 'INPUT'); input.dispatch('blur'); await settle();
  assert.equal(B.calls.filter(c => c.method === 'PATCH').length, 1, 'no second PATCH');
  assert.match(text(B), /exists/);
});

test('review: a rename that normalizes to the same folder redraws the head with the title focused', async () => {
  const B = boot(); await mount(B, row(0, 0));
  byId(B, 'dp-rename-btn').click(); await settle();
  const input = find(B, n => n.tagName === 'INPUT'); input.value = 'ds!';
  input.dispatch('keydown', {key: 'Enter'}); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0], {new_path: '/w/datasets/1_ds'}); await settle();
  assert.equal(find(B, n => n.tagName === 'INPUT'), null);
  assert.deepEqual(B.went, []);
});

test('review: Esc during an in-flight rename keeps the input', async () => {
  const B = boot(); await mount(B, row(0, 0));
  byId(B, 'dp-rename-btn').click(); await settle();
  const input = find(B, n => n.tagName === 'INPUT'); input.value = 'new';
  input.dispatch('keydown', {key: 'Enter'}); await settle();
  input.dispatch('keydown', {key: 'Escape'}); await settle();
  assert.ok(find(B, n => n.tagName === 'INPUT'));
  answer(pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0], {new_path: '/w/datasets/1_new'}); await settle();
  assert.deepEqual(B.went.at(-1), ['#datasets/1_new', true]);
});

test('pin 19, dataset page: the x removes a photo at once on every dataset, shared or not, with no dialog', async () => {
  // Two datasets with different data (the folder is always 1_ds in this harness).
  for (const [n, cap, used_by] of [[19, 19, []], [36, 0, [{id: 'f'.repeat(32), name: 'Fox'}]]]) {
    const B = boot(); await mount(B, row(n, cap, {used_by}));
    await answerGrid(B, n, cap, {used_by});
    byId(B, 'lw-rm-1').click(); await settle();
    assert.equal(B.ctx.document.body.find(x => x.tagName === 'DIALOG'), null, `no dialog (n=${n})`);
    assert.equal(pending(B.calls, '/api/datasets/1_ds/images?file=p1.jpg', 'DELETE').length, 1, `n=${n}`);
  }
});

test('pin 19, dataset page: when the used-by list is not an array, the x still asks first', async () => {
  const B = boot(); await mount(B, row(19, 19, {used_by: null}));
  await answerGrid(B, 19, 19, {used_by: null});
  byId(B, 'lw-rm-1').click(); await settle();
  assert.ok(B.ctx.document.body.find(x => x.tagName === 'DIALOG'), 'asks when sharing is unknown');
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images?file=p1.jpg', 'DELETE').length, 0);
});
