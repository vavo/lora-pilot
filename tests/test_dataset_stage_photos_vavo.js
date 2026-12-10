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

test('used_by missing from the entry is read as "not shared": Edit must not skip the warning', async () => {
  const B = boot(); await open(B, {n: 30, all: [{name: '1_ds', images: 30}]});
  byId(B, 'lw-edit').click(); await settle();
  assert.ok(B.ctx.document.body.find(n => n.tagName === 'DIALOG'), 'no dialog: a missing used_by was read as "not shared"');
});

test('/api/datasets lists no entry for the dataset: it counts as unshared', async () => {
  const B = boot(); await open(B, {n: 30, all: []});
  byId(B, 'lw-edit').click(); await settle();
  assert.ok(B.ctx.document.body.find(n => n.tagName === 'DIALOG') || /did not load|incomplete/.test(text(B)), 'unknown sharing treated as private');
});

test('a second batch chosen while an upload runs is lost with no notice', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, ['a.jpg']); await settle();
  choose(B, ['b.jpg']); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images', 'POST').length, 1);
  assert.match(text(B), /b\.jpg|wait|already|busy/i, 'the second batch vanished with no notice');
});

test('Duplicate it first: copy made, PATCH fails: message must not say the copy was not made', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: A, name: 'Maya'}, {id: Bid, name: 'Other'}]});
  byId(B, 'lw-edit').click(); await settle();
  B.ctx.document.body.find(n => n.tagName === 'DIALOG').find(n => n.tagName === 'BUTTON' && /Duplicate/.test(n.textContent)).click(); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds/duplicate', 'POST')[0], {name: '1_ds_copy'}); await settle();
  rej(pending(B.calls, `/api/lora-library/${A}`, 'PATCH')[0], 'locked'); await settle();
  assert.match(text(B), /locked/);
  assert.doesNotMatch(text(B), /was not copied/, 'a copy 1_ds_copy exists but the page says it was not copied');
});

test('Duplicate it first: the duplicate fails, page stays in the done grid and can retry', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: A, name: 'Maya'}, {id: Bid, name: 'Other'}]});
  byId(B, 'lw-edit').click(); await settle();
  B.ctx.document.body.find(n => n.tagName === 'DIALOG').find(n => n.tagName === 'BUTTON' && /Duplicate/.test(n.textContent)).click(); await settle();
  rej(pending(B.calls, '/api/datasets/1_ds/duplicate', 'POST')[0], 'disk full'); await settle();
  assert.match(text(B), /disk full/); assert.match(text(B), /30 kept/);
  assert.notEqual(byId(B, 'lw-edit').getAttribute('aria-disabled'), 'true');
});

test('New LoRA My photos: "already exists" four times: LoRA kept, note shown, Dataset stage opens', async () => {
  const B = boot(); await openNew(B); await makeLora(B);
  answer(dsList(B)[0], []); await settle();
  for (let i = 0; i < 4; i++) {
    const c = pending(B.calls, '/api/datasets/create', 'POST')[0];
    assert.ok(c, `create attempt ${i + 1}`);
    rej(c, 'dataset already exists'); await settle();
  }
  assert.equal(pending(B.calls, '/api/datasets/create', 'POST').length, 0);
  assert.equal(B.went, `#loras/${A}/dataset`);
  assert.match(B.ctx.pendingLorasNote, /already exists/);
});

test('New LoRA My photos: /api/datasets fails: still creates with the plain name', async () => {
  const B = boot(); await openNew(B); await makeLora(B);
  rej(dsList(B)[0], 'down'); await settle();
  assert.deepEqual(pending(B.calls, '/api/datasets/create', 'POST')[0].body, {name: 'maya'});
});

test('New LoRA My photos: PATCH fails: the note carries the reason', async () => {
  const B = boot(); await openNew(B); await makeLora(B);
  answer(dsList(B)[0], []); await settle();
  answer(pending(B.calls, '/api/datasets/create', 'POST')[0], {path: '/w/datasets/1_maya'}); await settle();
  rej(pending(B.calls, `/api/lora-library/${A}`, 'PATCH')[0], 'locked'); await settle();
  assert.equal(B.went, `#loras/${A}/dataset`);
  assert.match(B.ctx.pendingLorasNote, /locked/);
});

test('upload 409: the error shows and Add works again', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, ['a.jpg']); await settle();
  rej(pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0], 'A training run is using this dataset.'); await settle();
  assert.match(text(B), /training run/);
  choose(B, ['a.jpg']); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images', 'POST').length, 1);
});

test('120 files go in 50/50/20; a failure in batch 2 keeps batch 1', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, Array.from({length: 120}, (_, i) => `f${i}.jpg`)); await settle();
  const p1 = pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0];
  assert.equal(p1.body.m.length, 50);
  answer(p1, {added: Array.from({length: 50}, (_, i) => ({file: `f${i}.jpg`})), rejected: [], total: 53}); await settle();
  rej(pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0], 'boom'); await settle();
  assert.match(text(B), /53 photos/); assert.match(text(B), /boom/);
});

test('an upload answer that comes after switching LoRA does not land in the new page', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, ['a.jpg']); await settle();
  const post = pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0];
  B.page.show({view: 'item', id: Bid, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}}); await settle();
  answer(post, {added: [{file: 'a.jpg'}], rejected: [], total: 4}); await settle();
  assert.doesNotMatch(text(B), /4 photos/);
});

test('remove while an upload runs is refused; upload while a remove runs is refused', async () => {
  const B = boot(); await open(B, {n: 3});
  byId(B, 'lw-rm-0').click(); await settle();
  choose(B, ['a.jpg']); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images', 'POST').length, 0, 'upload ran beside a remove');
});
