// Breaking tests for the photo stage. Run: node --test tests/test_dataset_stage_photos_vavo.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const A = 'a'.repeat(32), Bid = 'b'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) {} B.screen.dispose(); } });
function boot() {
  const B = H.boot(); B.ctx.document.activeElement = null; booted.push(B); B.went = null;
  B.ctx.FormData = class { constructor() { this.m = []; } append(k, v) { this.m.push([k, v]); } };
  B.ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => {
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body || null;
    B.calls.push({url, method: opts.method || 'GET', body, resolve, reject, signal: opts.signal});
  });
  return B;
}
const imgs = n => Array.from({length: n}, (_, i) => ({file: `p${String(i).padStart(3, '0')}.jpg`, captioned: false, size_bytes: 10}));
const rej = (call, message) => { call.done = true; call.reject(new Error(message)); };
const find = (B, f) => B.root.find(f);
const byId = (B, id) => find(B, n => n.id === id);
const text = B => B.root.textContent;
const dsList = B => pending(B.calls, '/api/datasets', 'GET').filter(c => c.url === '/api/datasets');
const fileInput = B => find(B, n => n.tagName === 'INPUT' && n.type === 'file');
async function open(B, o = {}) {
  const n = o.n ?? 3;
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: '1_ds', dataset_info: {name: '1_ds', images: n, captioned_images: 0, preview_files: [], missing: false}}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  if (!o.hold) {
    for (const c of pending(B.calls, '/api/datasets/1_ds/images', 'GET')) answer(c, o.list || {name: '1_ds', total: n, images: imgs(n)});
    for (const c of dsList(B)) answer(c, o.all || [{name: '1_ds', images: n, used_by: o.used || []}]);
    await settle();
  }
}
const choose = (B, names) => { const i = fileInput(B); i.files = names.map(name => ({name})); i.dispatch('change'); };
async function openNew(B) {
  const shown = B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: H.bases});
  await shown; await settle();
  const n = byId(B, 'lw-name'); n.value = 'Maya'; n.dispatch('input'); await settle();
}
const source = (B, id) => find(B, n => n.getAttribute && n.getAttribute('data-source') === id);
const makeLora = async B => {
  source(B, 'photos').click(); await settle();
  byId(B, 'lw-create').click(); await settle();
  answer(pending(B.calls, '/api/lora-library', 'POST')[0], item(A, {name: 'Maya', output_names: ['maya'], dataset: null, dataset_info: null})); await settle();
};
const act = B => B.ctx.document.activeElement;
const dlg = B => B.ctx.document.body.find(n => n.tagName === 'DIALOG');
const dbtn = (B, re) => dlg(B).find(n => n.tagName === 'BUTTON' && re.test(n.textContent));

test('used_by unknown and fewer than 10 photos: the grid opens in photo mode with remove buttons and no warning', async () => {
  const B = boot(); await open(B, {n: 3, all: [{name: '1_ds', images: 3}]});
  assert.equal(byId(B, 'lw-rm-0'), null, 'unknown sharing, yet photos can be removed without asking');
});

test('Edit with unknown used_by: Edit anyway opens photo mode and focuses Add photos', async () => {
  const B = boot(); await open(B, {n: 30, all: [{name: '1_ds', images: 30}]});
  byId(B, 'lw-edit').click(); await settle();
  dbtn(B, /Edit anyway/).click(); await settle();
  assert.ok(byId(B, 'lw-rm-0')); assert.equal(act(B).id, 'lw-add');
});

test('Edit cancel returns focus to Edit dataset', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: Bid, name: 'Other'}]});
  byId(B, 'lw-edit').click(); await settle();
  dbtn(B, /^Cancel$/).click(); await settle();
  assert.equal(act(B).id, 'lw-edit');
});

test('Show all in the done grid focuses tile 120', async () => {
  const B = boot(); await open(B, {n: 150, cap: 150, list: {name: '1_ds', total: 150, images: imgs(150).map(x => ({...x, captioned: true}))}});
  byId(B, 'lw-showall').click(); await settle();
  assert.equal(act(B).id, 'lw-tile-120');
});

test('a "Wait for the removal" note does not stay after the removal finishes', async () => {
  const B = boot(); await open(B, {n: 3});
  byId(B, 'lw-rm-0').click(); await settle();
  byId(B, 'lw-add').click(); await settle();
  assert.match(text(B), /Wait for the removal/);
  answer(pending(B.calls, '/api/datasets/1_ds/images?file=p000.jpg', 'DELETE')[0], {removed: 'p000.jpg', total: 2}); await settle();
  assert.doesNotMatch(text(B), /Wait for the removal/, 'stale note after the removal ended');
});

test('a "Wait for the upload" note does not stay after the upload finishes', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, ['a.jpg']); await settle();
  byId(B, 'lw-rm-0').click(); await settle();
  assert.match(text(B), /Wait for the upload/);
  answer(pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0], {added: [{file: 'a.jpg'}], rejected: [], total: 4}); await settle();
  assert.doesNotMatch(text(B), /Wait for the upload/, 'stale note after the upload ended');
});

test('Duplicate fails with the Edit button: the failed copy keeps the focus on Edit', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: Bid, name: 'Other'}]});
  byId(B, 'lw-edit').click(); await settle();
  dbtn(B, /Duplicate/).click(); await settle();
  rej(pending(B.calls, '/api/datasets/1_ds/duplicate', 'POST')[0], 'full'); await settle();
  assert.equal(act(B).id, 'lw-edit');
});

test('an empty dataset in done mode (0 photos): Edit dataset is offered and works', async () => {
  const B = boot(); await open(B, {n: 0, list: {name: '1_ds', total: 0, images: []}, used: [{id: Bid, name: 'Other'}]});
  assert.ok(byId(B, 'lw-edit'));
});

test('flow rules: a LoRA with finished runs and checkpoints but no chosen one is not told to add photos', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const info = {name: '1_ds', images: 6, captioned_images: 6, preview_files: [], missing: false};
  for (const st of ['queued', 'running', 'starting', 'paused']) {
    const it = item(A, {status: 'training', latest_run: {status: st}, dataset_info: info});
    assert.equal(F.nextStep(it).label === 'Add 4 more photos', false, st);
  }
  const failed = item(A, {status: 'failed', latest_run: {status: 'failed'}, dataset_info: info});
  assert.equal(F.nextStep(failed).label, 'Add 4 more photos');
  const published = item(A, {status: 'published', checkpoint: {file: 'x', name: 'x', chosen: true}, dataset_info: info});
  assert.notEqual(F.nextStep(published)?.label, 'Add 4 more photos');
  assert.equal(F.stageStates(published).dataset.state, 'done');
  const withRuns = item(A, {status: 'empty', runs: ['r1'], run_count: 1, checkpoint_count: 2, checkpoint: null, dataset_info: info});
  assert.notEqual(F.nextStep(withRuns).label, 'Add 4 more photos', 'a LoRA with finished runs and checkpoints but no chosen one');
});
