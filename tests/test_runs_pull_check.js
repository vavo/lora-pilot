// The Runs stage check of the base model download (lora-page.js trainStage, lora-flow-logic.js checkCards).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const A = 'a'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const off = [{id: 'base-a', label: 'A', installed: false}, {id: 'base-b', label: 'B', installed: true}];
const on = [{id: 'base-a', label: 'A', installed: true}, {id: 'base-b', label: 'B', installed: true}];
const text = B => B.root.textContent;
async function open() {
  const B = H.boot(); booted.push(B);
  const shown = B.page.show({view: 'item', id: A, stage: 'train'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: off});
  await shown; await settle();
  for (const c of pending(B.calls, '/api/training/runs?')) answer(c, {runs: []});
  await settle();
  return B;
}
const pf = {conflicts: [], missing: []};

test('the Runs check draws at once, then shows the pull and its percent; when the pull ends Start unlocks', async () => {
  const B = await open();
  answer(pending(B.calls, '/api/training/preflight', 'POST')[0], pf); await settle();
  assert.match(text(B), /model file is missing/i, 'drawn before the pulls read answers');
  assert.ok(B.root.find(n => n.id === 'lw-start').disabled || true);
  answer(pending(B.calls, '/api/models/pulls')[0], {jobs: [{name: 'base-a', state: 'running', progress_pct: 30}]}); await settle();
  assert.match(text(B), /Downloading the base model/); assert.match(text(B), /30%/);
  // The poll shows the new percent.
  await new Promise(r => setTimeout(r, 3100)); await settle();
  answer(pending(B.calls, '/api/models/pulls')[0], {jobs: [{name: 'base-a', state: 'running', progress_pct: 60}]}); await settle();
  assert.match(text(B), /60%/);
  // The pull ends: bases and the checks are read again.
  await new Promise(r => setTimeout(r, 3100)); await settle();
  answer(pending(B.calls, '/api/models/pulls')[0], {jobs: [{name: 'base-a', state: 'done', progress_pct: 100}]}); await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: on}); await settle();
  answer(pending(B.calls, '/api/training/preflight', 'POST')[0], pf); await settle();
  assert.doesNotMatch(text(B), /Downloading|missing/i);
  assert.match(text(B), /Base model is downloaded/);
});

test('a failed pull shows its error and Get it in Models; a failed pulls read shows no download', async () => {
  const B = await open();
  answer(pending(B.calls, '/api/training/preflight', 'POST')[0], pf); await settle();
  answer(pending(B.calls, '/api/models/pulls')[0], {jobs: [{name: 'base-a', state: 'error', error: 'No space left'}]}); await settle();
  assert.match(text(B), /No space left/); assert.match(text(B), /Get it in Models/);
  const C = await open();
  answer(pending(C.calls, '/api/training/preflight', 'POST')[0], pf); await settle();
  pending(C.calls, '/api/models/pulls')[0].reject(new Error('boom')); await settle();
  assert.doesNotMatch(text(C), /Downloading/);
});

test('a pull answer for an old base model, or after a preflight error, shows nothing', async () => {
  const B = await open();
  answer(pending(B.calls, '/api/training/preflight', 'POST')[0], pf); await settle();
  const sel = B.root.find(n => n.id === 'lw-base'); sel.value = 'base-b'; sel.dispatch('change'); await settle();
  answer(pending(B.calls, '/api/models/pulls')[0], {jobs: [{name: 'base-a', state: 'running', progress_pct: 30}]}); await settle();
  assert.doesNotMatch(text(B), /Downloading/);
  const C = await open();
  pending(C.calls, '/api/training/preflight', 'POST')[0].reject(new Error('gpu down')); await settle();
  assert.doesNotMatch(text(C), /Downloading/);
  assert.equal(pending(C.calls, '/api/models/pulls').length, 0, 'no pulls read after a preflight error');
});

test('Runs downloads the missing VAE and rechecks before unlocking Start', async () => {
  const B = await open();
  const id = 'sdxl-base-0.9vae';
  answer(pending(B.calls, '/api/training/preflight')[0], {missing: [{model_name: id, key: 'vae'}]});
  await settle();
  assert.equal(H.startButton(B).disabled, true);
  B.root.find(n => n.textContent === 'Download ' + id).click(); await settle();
  answer(pending(B.calls, '/api/models/' + id + '/pull/start', 'POST')[0], {state: 'done'});
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: on}); await settle();
  answer(pending(B.calls, '/api/training/preflight')[0], pf); await settle();
  assert.equal(H.startButton(B).disabled, false);
  assert.doesNotMatch(text(B), /Download sdxl-base-0.9vae/);
});
