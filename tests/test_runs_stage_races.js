// Breaking review of 4e4d1ef..8d1351f: the Runs stage in lora-page.js with held fetches.
// Run from the repo root: node --test tests/test_runs_stage_races.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, est, openRuns, startButton, presetText, field} = H;
const A = 'a'.repeat(32), B_ = 'b'.repeat(32);
const estCalls = B => pending(B.calls, '/api/training/estimate');
const recCalls = B => pending(B.calls, '/api/training/recommendation');
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* already hidden */ } B.screen.dispose(); } });
const boot = () => { const B = H.boot(); booted.push(B); return B; };
const sug = (extra = {}) => ({gpu: {name: 'RTX 3090', total_mib: 24576}, settings: {train_batch_size: 1, gradient_accumulation_steps: 1, network_dim: 32, blocks_to_swap: 18, ...extra}, measured: false});

test('held: an estimate for LoRA A that answers after LoRA B opens writes nothing into B', async () => {
  const B = boot();
  await openRuns(B, A);
  const late = estCalls(B)[0];
  await openRuns(B, B_);
  answer(late, est(11111));
  await settle();
  assert.doesNotMatch(presetText(B, 'regular'), /3 h 5 min/);
});

test('held: base model A -> B, the A answer arrives last and is dropped', async () => {
  const B = boot();
  await openRuns(B, A);
  for (const c of recCalls(B)) answer(c, sug());
  await settle();
  const first = estCalls(B)[0];
  const select = B.root.find(n => n.id === 'lw-base');
  select.value = 'base-b'; select.dispatch('change');
  await settle();
  const second = estCalls(B).find(c => c !== first);
  assert.equal(second.body.base_model, 'base-b');
  answer(second, est(600)); await settle();
  answer(first, est(7200)); await settle();
  assert.match(presetText(B, 'regular'), /~10 min/);
});

test('held: a preset click keeps the answer, and a late suggestion for the old preset is dropped', async () => {
  const B = boot();
  await openRuns(B, A);
  const oldRec = recCalls(B)[0];
  answer(estCalls(B)[0], est(600)); await settle();
  B.root.find(n => n.getAttribute('data-profile') === 'high_quality').click();
  await settle();
  assert.match(presetText(B, 'high_quality'), /~10 min/);
  answer(oldRec, sug({network_dim: 99})); await settle();
  assert.notEqual(field(B, 'network_dim').value, 99);
});

test('Advanced: a value typed before the suggestion loads leaves the estimate stuck on "Estimating…"', async () => {
  const B = boot();
  await openRuns(B, A);
  answer(estCalls(B)[0], est(600)); await settle();
  // The user picks another preset; its suggestion is still loading.
  B.root.find(n => n.getAttribute('data-profile') === 'high_quality').click();
  await settle();
  const rec = recCalls(B).find(c => c.body.profile === 'high_quality');
  // The user types rank 64 now.
  const input = field(B, 'network_dim'); input.value = '64'; input.dispatch('input');
  await new Promise(r => setTimeout(r, 350)); await settle();
  for (const c of estCalls(B)) answer(c, est(1200));
  await settle();
  assert.match(presetText(B, 'regular'), /~20 min/, 'the estimate for rank 64 shows');
  // The suggestion arrives: its rank is 64 too, so the field drops out of the body and the key changes.
  answer(rec, sug({network_dim: 64})); await settle();
  await new Promise(r => setTimeout(r, 350)); await settle();
  const text = presetText(B, 'regular');
  assert.doesNotMatch(text, /Estimating/, 'no new estimate is ever sent, so the card waits forever');
});

test('Advanced: an input timer that fires after the page changed sends a stray estimate for the new LoRA', async () => {
  const B = boot();
  await openRuns(B, A);
  for (const c of [...estCalls(B), ...recCalls(B)]) answer(c, c.url.includes('estimate') ? est(600) : sug());
  await settle();
  const input = field(B, 'network_dim'); input.value = '64'; input.dispatch('input');
  // Within 300 ms the user opens LoRA B (a different dataset).
  const shown = B.page.show({view: 'item', id: B_, stage: 'train'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${B_}`)[0], H.item(B_, {dataset: '1_other', output_names: ['other']}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  const before = B.calls.filter(c => c.url === '/api/training/estimate').length;
  await new Promise(r => setTimeout(r, 350)); await settle();
  const stray = B.calls.filter(c => c.url === '/api/training/estimate').slice(before);
  assert.equal(stray.length, 0, 'the old stage timer must not send for the new page');
});

test('Advanced: an input timer that fires after the user left for the list throws', async () => {
  const B = boot();
  await openRuns(B, A);
  for (const c of [...estCalls(B), ...recCalls(B)]) answer(c, c.url.includes('estimate') ? est(600) : sug());
  await settle();
  const errors = [];
  const onRejection = e => errors.push(String(e));
  process.on('unhandledRejection', onRejection);
  const input = field(B, 'network_dim'); input.value = '64'; input.dispatch('input');
  B.page.hide();
  await new Promise(r => setTimeout(r, 350)); await settle();
  process.off('unhandledRejection', onRejection);
  assert.deepEqual(errors, []);
});

test('held: base A -> B -> A, the first A answer arrives last and replaces the newer A answer', async () => {
  const B = boot();
  await openRuns(B, A);
  const first = estCalls(B)[0];
  const select = () => B.root.find(n => n.id === 'lw-base');
  select().value = 'base-b'; select().dispatch('change'); await settle();
  select().value = 'base-a'; select().dispatch('change'); await settle();
  const third = estCalls(B).filter(c => c !== first && c.body.base_model === 'base-a')[0];
  answer(third, est(600, {disk: {free_bytes: 0.5 * H.GIB, launch_bytes: 2 * H.GIB, checkpoint_bytes: null, error: '', block: true, low: true}}));
  await settle();
  assert.equal(startButton(B).disabled, true, 'the newest answer blocks Start');
  answer(first, est(600)); await settle();
  assert.equal(startButton(B).disabled, true, 'an older answer for the same body must not undo the newer block');
});

test('untouched Advanced: the run body is the old body', async () => {
  const B = boot();
  await openRuns(B, A);
  for (const c of [...estCalls(B), ...recCalls(B)]) answer(c, c.url.includes('estimate') ? est(600) : sug());
  await settle();
  startButton(B).click(); await settle();
  const run = pending(B.calls, '/api/training/runs', 'POST')[0];
  assert.deepEqual(run.body, {dataset_name: '1_ds', output_name: 'maya', family: 'flux1', profile: 'regular', base_model: 'base-a'});
});

test('Advanced: a value equal to the shown suggestion is dropped, but the run then uses another value', () => {
  const vm = require('node:vm'), fs = require('node:fs');
  const w = {}; vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/lora-flow-logic.js', 'utf8'), {window: w});
  const L = w.loraFlowLogic;
  // recommendation('flux1', 'regular', [], 48 GB GPU) shows blocks_to_swap 0; guided_training.template sets 18.
  const shown = {train_batch_size: 1, gradient_accumulation_steps: 1, network_dim: 32, blocks_to_swap: 0};
  const body = L.startRunBody({dataset: '1_ds', output_names: ['maya'], family: 'flux1'}, {profile: 'regular', hardware: L.hardwareBody('flux1', {blocks_to_swap: '0'}, shown)});
  assert.deepEqual(JSON.parse(JSON.stringify(body.hardware)), {blocks_to_swap: 0}, 'without the field the run swaps 18 blocks');
});

// Pre-existing: checks() at 4e4d1ef has the same unguarded `S.pf = await send(...)`. Not new in this range.
test('held: a preflight for base A that answers after the switch to base B is dropped', async () => {
  const B = boot();
  const shown = B.page.show({view: 'item', id: A, stage: 'train'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], H.item(A));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  const oldPf = pending(B.calls, '/api/training/preflight')[0];
  const select = B.root.find(n => n.id === 'lw-base');
  select.value = 'base-b'; select.dispatch('change'); await settle();
  const newPf = pending(B.calls, '/api/training/preflight').find(c => c !== oldPf);
  answer(newPf, {missing: [], conflicts: []}); await settle();
  answer(oldPf, {missing: [{model_name: 'base-a-file'}], conflicts: []}); await settle();
  const text = B.root.textContent;
  assert.doesNotMatch(text, /base-a-file/);
});

test('a stage name that is not a stage (constructor, toString) opens the default stage, never a method by that name', async () => {
  for (const stage of ['constructor', 'toString', '__proto__']) {
    const B = boot();
    const shown = B.page.show({view: 'item', id: A, stage}, {screen: B.screen, shared: B.shared, go() {}});
    await settle();
    answer(pending(B.calls, `/api/lora-library/${A}`)[0], H.item(A));
    await settle();
    answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
    await shown; await settle();
    const host = B.root.find(n => n.id === 'lw-stage');
    assert.equal(host.getAttribute('data-stage'), B.ctx.loraFlowLogic.defaultStage(H.item(A)), stage);
  }
});
