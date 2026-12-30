// Review pin 19, every dataset: the x on a photo removes it at once, shared or not; unknown sharing still asks.
// Run from the repo root: node --test tests/test_dataset_pin19_shared.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const A = 'a'.repeat(32);
const dialog = B => B.ctx.document.body.find(n => n.tagName === 'DIALOG');

// Two datasets with different data: not used / used by one other LoRA; 19 vs 36 images; captioned vs not.
const SETS = [
  {name: '1_Lea-20-photo-dataset', n: 19, cap: 19, used: []},
  {name: '1_v6-tour-fox', n: 36, cap: 0, used: [{id: 'f'.repeat(32), name: 'Fox'}]},
];
const imgs = (n, cap) => Array.from({length: n}, (_, i) => ({file: `p${String(i).padStart(3, '0')}.jpg`, captioned: cap === n, size_bytes: 10}));

const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { (B.page || B.dp).hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });

// The LoRA page Dataset stage.
async function loraView(S, all) {
  const B = H.boot(); booted.push(B);
  B.ctx.FormData = class { append() {} };
  B.ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => B.calls.push({url, method: opts.method || 'GET', body: null, resolve, reject, signal: opts.signal}));
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: S.name, dataset_info: {name: S.name, images: S.n, captioned_images: S.cap, preview_files: [], missing: false}}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  for (const c of pending(B.calls, `/api/datasets/${S.name}/images`, 'GET')) answer(c, {name: S.name, total: S.n, images: imgs(S.n, S.cap)});
  for (const c of pending(B.calls, '/api/datasets', 'GET').filter(c => c.url === '/api/datasets')) answer(c, all ?? [{name: S.name, images: S.n, used_by: S.used}]);
  await settle();
  return B;
}

for (const S of SETS) {
  test(`pin 19, LoRA page, ${S.name} (${S.used.length ? 'shared' : 'unshared'}, ${S.n} images): x removes at once, no dialog`, async () => {
    const B = await loraView(S);
    assert.ok(document_has(B, 'lw-rm-1'));
    B.root.find(n => n.id === 'lw-rm-1').click(); await settle();
    assert.equal(dialog(B), null, 'no dialog for the x');
    assert.equal(pending(B.calls, `/api/datasets/${S.name}/images?file=p001.jpg`, 'DELETE').length, 1);
  });
}
function document_has(B, id) { return !!B.root.find(n => n.id === id); }

test('pin 19: Edit dataset on a shared dataset still asks with "Duplicate it first"', async () => {
  const B = await loraView(SETS[1]);
  B.root.find(n => n.id === 'lw-edit').click(); await settle();
  assert.match(dialog(B).textContent, /Duplicate it first/);
});

test('pin 19: when who uses the dataset is unknown, the x still asks first', async () => {
  for (const all of [[], [{name: SETS[1].name, images: 36}], [{name: SETS[1].name, images: 36, used_by: 'x'}]]) {
    const B = await loraView(SETS[1], all);
    B.root.find(n => n.id === 'lw-rm-0').click(); await settle();
    assert.ok(dialog(B), 'the x asks when sharing is unknown');
    assert.equal(pending(B.calls, `/api/datasets/${SETS[1].name}/images`, 'DELETE').length, 0);
  }
});

test('review P1: x while "Duplicate it first" copies the shared dataset sends no DELETE to the original', async () => {
  const S = SETS[1], B = await loraView(S);
  B.root.find(n => n.id === 'lw-edit').click(); await settle();
  dialog(B).find(n => n.tagName === 'BUTTON' && /Duplicate it first/.test(n.textContent)).click(); await settle();
  assert.equal(pending(B.calls, `/api/datasets/${S.name}/duplicate`, 'POST').length, 1, 'the copy is in flight');
  B.root.find(n => n.id === 'lw-rm-1').click(); await settle();
  assert.equal(pending(B.calls, `/api/datasets/${S.name}/images`, 'DELETE').length, 0, 'no photo leaves the dataset being copied');
  assert.match(B.root.textContent, /Wait for the copy to finish/);
});
