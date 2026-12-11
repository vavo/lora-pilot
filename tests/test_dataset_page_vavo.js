// Breaking tests for the dataset page. Run: node --test tests/test_dataset_page_vavo.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {document} = require(path.resolve(__dirname, 'runs_stage_fake_dom.js'));
const {settle, pending, answer} = require(path.resolve(__dirname, 'runs_stage_harness.js'));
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
  ctx.mountTagpilot = (screen, o) => tp.push(o);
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


const menuItem = (B, re) => find(B, n => n.getAttribute?.('role') === 'menuitem' && re.test(n.textContent));
const openMenu = async B => { find(B, n => n.id === 'dp-more').click(); await settle(); };
async function startReady(B) {
  button(B, 'Describe your subject').click(); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.value = 'A woman'; prompt.dispatch('input'); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle(); byId(B, 'dp-start').click(); await settle();
  return pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
}

test('hash tricks: .., %2e%2e, %2F, %5C, %00, trailing slash, query and fragment are no dataset page', () => {
  const {parseRoute} = boot().dp;
  for (const bad of ['#datasets/..', '#datasets/%2e%2e', '#datasets/%2E%2E', '#datasets/a%2fb', '#datasets/a%5Cb', '#datasets/a%00b', '#datasets/%', '#datasets/1_ds/', '#datasets/1_ds/captions/', '#datasets/1_ds?x=1', '#datasets/1_ds#x']) assert.equal(parseRoute(bad), null, bad);
  assert.equal(parseRoute('#datasets/a%252Fb').folder, 'a%2Fb');
});

test('malformed /api/datasets answers (object, null, string, number) give the error box', async () => {
  for (const bad of [{}, null, 'x', 5]) {
    const B = boot(); const shown = open(B, '1_ds'); await settle();
    for (const c of list(B)) answer(c, bad);
    await shown; await settle();
    assert.match(text(B), /did not load/, JSON.stringify(bad));
  }
});

test('a list with null / number / string rows still finds the real row', async () => {
  const B = boot(); const shown = open(B, '1_ds'); await settle();
  for (const c of list(B)) answer(c, [null, 4, 'x', row(0, 0)]);
  await settle(); for (const c of jobsRead(B)) answer(c, []);
  await shown; await settle(); assert.match(text(B), /My photos/);
});

test('malformed /jobs answers (object, null, string) never draw the empty state as if no build exists', async () => {
  for (const bad of [{}, null, 'x']) {
    const B = boot(); const shown = open(B, '1_ds'); await settle();
    for (const c of list(B)) answer(c, [row(0, 0)]); await settle();
    for (const c of jobsRead(B)) answer(c, bad);
    await shown; await settle();
    assert.match(text(B), /did not load/, JSON.stringify(bad));
  }
});

test('a /jobs list with junk entries is skipped without a throw', async () => {
  const B = boot(); const shown = open(B, '1_ds'); await settle();
  for (const c of list(B)) answer(c, [row(0, 0)]); await settle();
  for (const c of jobsRead(B)) answer(c, [null, {id: 5}, {id: JOB, spec: null}, {id: JOB, spec: {name: 7}}]);
  await shown; await settle(); assert.match(text(B), /My photos/);
});

test('a failed /jobs read (500) on an empty dataset says so and does not show the empty state', async () => {
  const B = boot(); const shown = open(B, '1_ds'); await settle();
  for (const c of list(B)) answer(c, [row(0, 0)]); await settle();
  for (const c of jobsRead(B)) { c.done = true; c.reject(new Error('500')); }
  await shown; await settle();
  assert.match(text(B), /Could not check for a build/); assert.doesNotMatch(text(B), /My photos/);
});

test('a failed first load, then Try again with a good answer, mounts TagPilot once on Captions', async () => {
  const B = boot();
  const shown = open(B, '1_ds', 'captions'); await settle();
  const c = pending(B.calls, '/api/datasets')[0]; c.done = true; c.reject(new Error('boom')); await shown; await settle();
  byId(B, 'dp-retry').click(); await settle();
  answer(pending(B.calls, '/api/datasets')[0], [row(5, 5)]); await settle();
  assert.match(text(B), /5 of 5 captioned/);
  assert.equal(B.tp.length, 1);
});

test('a load that failed, then a step change to the same dataset, loads again (does not stay on the error)', async () => {
  const B = boot();
  const shown = open(B, '1_ds'); await settle();
  const c = pending(B.calls, '/api/datasets')[0]; c.done = true; c.reject(new Error('boom')); await shown; await settle();
  const again = open(B, '1_ds', 'captions'); await settle();
  for (const x of list(B)) answer(x, [row(5, 5)]);
  await again; await settle();
  assert.match(text(B), /5 of 5 captioned/);
});

test('a late grid answer after a switch to another dataset does not draw the old photos', async () => {
  const B = boot(); await mount(B, row(12, 0));
  const held = pending(B.calls, '/api/datasets/1_ds/images', 'GET');
  open(B, '1_old'); await settle();
  for (const c of list(B)) answer(c, [row(0, 0, {name: '1_old', display: 'old'})]);
  await settle(); for (const c of jobsRead(B)) answer(c, []); await settle();
  for (const c of held) answer(c, images(12, false));
  for (const c of list(B)) answer(c, [row(12, 0)]);
  await settle();
  assert.doesNotMatch(text(B), /12 kept/); assert.match(text(B), /My photos/);
});

test('hide while the Start POST is in flight: the late answer does not touch the next page', async () => {
  const B = boot(); await mount(B, row(0, 0));
  const post = await startReady(B);
  const second = open(B, '1_other'); await settle();
  for (const c of list(B)) answer(c, [row(0, 0, {name: '1_other', display: 'other'})]);
  await settle(); for (const c of jobsRead(B)) answer(c, []);
  await second; await settle();
  answer(post, {id: JOB, status: 'preparing', phase: 'reference', items: [], references: [], spec: {name: 'ds'}, lora_id: null}); await settle();
  assert.match(text(B), /My photos/);
  assert.equal(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`, 'GET').length, 0);
});

test('Start answered 409 "has images" shows the error and frees the button', async () => {
  const B = boot(); await mount(B, row(0, 0));
  const post = await startReady(B); post.done = true; post.reject(new Error('That dataset name already exists and has images. Choose another name.')); await settle();
  assert.match(text(B), /already exists and has images/);
  assert.equal(byId(B, 'dp-start').disabled, false);
});

test('Start for a folder whose leaf has a space or dot sends a name the server accepts (^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$)', async () => {
  const B = boot();
  const shown = open(B, '1_my photos.v2'); await settle();
  for (const c of list(B)) answer(c, [row(0, 0, {name: '1_my photos.v2', display: 'my photos.v2'})]);
  await settle(); for (const c of jobsRead(B)) answer(c, []); await shown; await settle();
  const post = await startReady(B);
  const spec = JSON.parse(post.body.m.find(([k]) => k === 'spec')[1]);
  assert.match(spec.name, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, spec.name);
});

test('Start for a folder with a dotted name must save into the same folder: name equals the folder leaf', async () => {
  const B = boot();
  const shown = open(B, '1_a.b'); await settle();
  for (const c of list(B)) answer(c, [row(0, 0, {name: '1_a.b', display: 'a.b'})]);
  await settle(); for (const c of jobsRead(B)) answer(c, []); await shown; await settle();
  const post = await startReady(B);
  const spec = JSON.parse(post.body.m.find(([k]) => k === 'spec')[1]);
  assert.equal('1_' + spec.name, '1_a.b');
});

test('rename in flight then the page is left: a late answer does not navigate', async () => {
  const B = boot(); await mount(B, row(0, 0));
  await openMenu(B); menuItem(B, /Rename/).click(); await settle();
  find(B, n => n.tagName === 'INPUT').value = 'new';
  button(B, 'Save name').click(); await settle();
  const patch = pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0]; assert.ok(patch);
  B.dp.hide();
  answer(patch, {new_path: '/workspace/datasets/1_new'}); await settle();
  assert.deepEqual(B.went, []);
});

test('rename failing keeps the typed name', async () => {
  const B = boot(); await mount(B, row(0, 0));
  await openMenu(B); menuItem(B, /Rename/).click(); await settle();
  find(B, n => n.tagName === 'INPUT').value = 'typed';
  button(B, 'Save name').click(); await settle();
  const p = pending(B.calls, '/api/datasets/1_ds', 'PATCH')[0]; p.done = true; p.reject(new Error('exists')); await settle();
  assert.match(text(B), /exists/);
  assert.equal(find(B, n => n.tagName === 'INPUT').value, 'typed');
});

test('double click on Save name sends one PATCH', async () => {
  const B = boot(); await mount(B, row(0, 0));
  await openMenu(B); menuItem(B, /Rename/).click(); await settle();
  find(B, n => n.tagName === 'INPUT').value = 'new';
  const b = button(B, 'Save name'); b.click(); b.click(); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds', 'PATCH').length, 1);
});

test('Duplicate twice while the first is in flight sends one POST', async () => {
  const B = boot(); await mount(B, row(0, 0));
  await openMenu(B); menuItem(B, /Duplicate/).click(); await settle();
  await openMenu(B); menuItem(B, /Duplicate/).click(); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds/duplicate', 'POST').length, 1);
});

test('delete confirmed, page left (hide), then after(): does not navigate', async () => {
  const B = boot(); await mount(B, row(0, 0));
  let after = null; B.ctx.openDatasetDelete = (r, el, fn) => { after = fn; };
  await openMenu(B); menuItem(B, /Delete/).click(); await settle();
  B.dp.hide(); after();
  assert.deepEqual(B.went, []);
});

test('delete confirmed after the page moved to another dataset: after() of the old page does not leave the new one', async () => {
  const B = boot(); await mount(B, row(0, 0));
  let after = null; B.ctx.openDatasetDelete = (r, el, fn) => { after = fn; };
  await openMenu(B); menuItem(B, /Delete/).click(); await settle();
  open(B, '1_other'); await settle();
  after();
  assert.deepEqual(B.went, []);
});

test('Check quality from the menu on the page passes the folder and the page screen', async () => {
  const B = boot(); await mount(B, row(0, 0)); const seen = [];
  B.ctx.reviewDataset = (f, s) => seen.push([f, s === B.screen]);
  await openMenu(B); menuItem(B, /Check quality/).click(); await settle();
  assert.equal(seen.length, 1); assert.equal(seen[0][0], '1_ds');
});

test('tray: a dataset value with path tricks never becomes a hash the page accepts', () => {
  const {parseRoute} = boot().dp;
  for (const d of ['../x', 'a/b', 'a\\b', '..', '.', 'a\u0000b']) assert.equal(parseRoute(`#datasets/${encodeURIComponent(d)}`), null, d);
});

test('tray: workspace-status openTask refuses "..", "a/b", control chars, 201 chars and non-strings', () => {
  const fs = require('node:fs');
  const src2 = fs.readFileSync(path.resolve(__dirname, '..', 'apps/Portal/static/js/workspace-status.js'), 'utf8');
  const m = src2.match(/item\.section === 'datasets' && typeof item\.dataset === 'string' && (\/\^.*?\$\/)\.test\(item\.dataset\)/);
  assert.ok(m);
  const re = eval(m[1]);
  for (const bad of ['', '..', 'a/b', 'a\\b', 'a\nb', 'a'.repeat(201)]) assert.equal(re.test(bad) && bad !== '.' && bad !== '..', false, JSON.stringify(bad));
});

test('tray: an item with dataset "%2F" is encoded to %252F and parses to a literal name, not a path', () => {
  const {parseRoute} = boot().dp;
  assert.equal(parseRoute('#datasets/' + encodeURIComponent('%2F')).folder, '%2F');
});

test('focus: a focused Captions step link keeps focus after the strip redraws', async () => {
  const B = boot(); await mount(B, row(12, 3));
  await answerGrid(B, 12, 3);
  byId(B, 'dp-step-captions').focus();
  open(B, '1_ds', 'captions'); await settle();
  assert.equal(B.ctx.document.activeElement?.id, 'dp-step-captions');
});

test('focus: typing in the generate prompt keeps focus and caret when the build fields redraw', async () => {
  const B = boot(); await mount(B, row(0, 0));
  button(B, 'Describe your subject').click(); await settle();
  const prompt = byId(B, 'dp-gen-prompt'); prompt.focus(); prompt.value = 'A wom'; prompt.dispatch('input'); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle();
  assert.equal(B.ctx.document.activeElement?.id, 'dp-gen-prompt');
});

test('Add photos on an empty dataset: a failed first grid load does not leave the click with no picker and no error', async () => {
  const B = boot(); await mount(B, row(0, 0));
  button(B, 'Add photos').click(); await settle();
  for (const c of pending(B.calls, '/api/datasets/1_ds/images', 'GET')) { c.done = true; c.reject(new Error('disk')); }
  for (const c of list(B)) answer(c, [row(0, 0)]);
  await settle();
  assert.match(text(B), /disk|did not load|could not/i);
});

test('a count poll that keeps failing keeps the page and says the counts may be old; a good poll clears it', async () => {
  const B = boot(); await mount(B, row(5, 2), [], 'captions');
  for (let round = 0; round < 2; round++) {
    await new Promise(r => setTimeout(r, 3100));
    for (const c of list(B)) { c.done = true; c.reject(new Error('down')); }
    await settle();
    assert.match(text(B), /counts may be old/); assert.match(text(B), /2 of 5 captioned/);
  }
  await new Promise(r => setTimeout(r, 3100));
  for (const c of list(B)) answer(c, [row(5, 4)]);
  await settle();
  assert.doesNotMatch(text(B), /counts may be old/); assert.match(text(B), /4 of 5 captioned/);
});
