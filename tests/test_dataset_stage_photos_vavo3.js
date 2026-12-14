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
  const B = H.boot(); booted.push(B); B.went = null;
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

test('/api/datasets fails with a preset: error with Try again, never "has no images"', async () => {
  const B = boot(); B.ctx.window.pendingNewLoraDataset = '1_empty';
  await openNew(B);
  for (const c of dsList(B)) rej(c, 'down'); await settle();
  assert.match(text(B), /did not load/); assert.doesNotMatch(text(B), /has no images/);
  assert.ok(find(B, n => n.tagName === 'BUTTON' && n.textContent === 'Try again'));
  assert.ok(byId(B, 'lw-create').disabled, 'Create must wait for the list when a preset is waiting');
});
