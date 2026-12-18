// Breaking tests for the finished Runs view (D1). Run from the repo root: node --test tests/test_d1_breaking.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item, bases, document} = H;
const A = 'a'.repeat(32), B2 = 'b'.repeat(32), RUN = 'c'.repeat(32), OLD = 'd'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const boot = () => { const B = H.boot(); B.ctx.formatBytes = n => n + ' B'; booted.push(B); return B; };
const run = (id, extra = {}) => ({id, status: 'succeeded', created_at: '2026-12-01T10:00:00', spec: {output_name: 'maya', profile: 'regular', family: 'sdxl'}, ...extra});
const arts = n => [...Array.from({length: n}, (_, i) => ({name: `maya-${String(i + 1).padStart(6, '0')}.safetensors`, size_bytes: 10})), {name: 'maya.safetensors', size_bytes: 10}];
const state = (status, images = [], extra = {}) => ({status, images, ...extra});
const img = (checkpoint, prompt_index) => ({checkpoint, prompt_index, url: `/proxy/comfy/view?filename=${checkpoint}-${prompt_index}`});
const text = B => B.root.textContent;
const samples = (B, id = RUN) => pending(B.calls, `/api/training/runs/${id}/samples`, 'GET');
const reject = (call, message) => { call.done = true; call.reject(new Error(message)); };
const imgs = B => B.root.findAll(n => n.tagName === 'IMG').length;
const buttons = (B, label) => B.root.findAll(n => n.tagName === 'BUTTON' && n.textContent === label);

async function open(B, sub, {id = A, runs = [run(RUN)], detail = {artifacts: arts(3), timing: {elapsed_seconds: 720}}, chosen = false, ck} = {}) {
  const route = {view: 'item', id, stage: 'train', ...(sub ? {sub} : {})};
  const shown = B.page.show(route, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  const checkpoint = ck || (chosen ? {chosen: true, run_id: RUN, name: 'maya-000002.safetensors', file: 'x'} : {chosen: false, run_id: RUN, name: 'maya.safetensors'});
  answer(pending(B.calls, `/api/lora-library/${id}`)[0], item(id, {status: 'ready', checkpoint, checkpoint_count: 4, run_count: runs.length, latest_run: runs[0] || null}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: bases});
  await shown; await settle();
  for (const c of pending(B.calls, '/api/training/runs?')) answer(c, {runs});
  await settle();
  for (const c of pending(B.calls, '/api/training/runs/').filter(c => !c.url.includes('samples') && !c.url.includes('?'))) answer(c, {...(runs[0] || {}), comparison_unavailable: null, ...detail});
  await settle();
}

test('route: sub-routes that are not train/compare fall back to the list', () => {
  const F = boot().ctx.loraFlowLogic;
  for (const hash of [`#loras/${A}/test/compare`, `#loras/${A}/train/compare/x`, `#loras/${A}/train/compare/`, `#loras/${A}/train/Compare`, `#loras/${A}/train//compare`])
    assert.equal(F.parseRoute(hash).view, 'list', hash);
  assert.deepEqual({...F.parseRoute(`#loras/${A}/train/compare?x=1`)}, {view: 'item', id: A, stage: 'train', sub: 'compare'});
  assert.equal(F.routeHash(A, null, 'compare'), `#loras/${A}`);
});

test('sample helpers survive null images, null entries and a missing state', () => {
  const F = boot().ctx.loraFlowLogic;
  assert.deepEqual(F.sampleImages(null, 'x'), [null, null, null]);
  assert.deepEqual(F.sampleImages({images: null}, 'x'), [null, null, null]);
  assert.doesNotThrow(() => F.sampleImages({images: [null, {checkpoint: 'x', prompt_index: 1, url: 'u'}]}, 'x'));
  assert.equal(F.sampleCount([]), 0);
  assert.equal(F.sampleCount(arts(30)), 48);
  assert.equal(F.sampleCheckpoints(arts(30)).length, 16);
  assert.equal(F.sampleCheckpoints(arts(30))[0].name, 'maya.safetensors');
});

test('the 16 newest checkpoints match what the server keeps', () => {
  const F = boot().ctx.loraFlowLogic;
  const kept = F.sampleCheckpoints(arts(30)).map(a => a.name);
  assert.equal(kept[1], 'maya-000030.safetensors');
  assert.equal(kept[15], 'maya-000016.safetensors');
});

test('images: null in a samples answer does not break the view', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], {status: 'running', images: null});
  await settle();
  assert.match(text(B), /Training finished/);
  assert.doesNotMatch(text(B), /did not load/);
});

test('an images array with a null entry does not break the view', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], {status: 'running', images: [null]});
  await settle();
  assert.match(text(B), /Training finished/);
});

test('a null samples answer is not "Loading" forever', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], null);
  await settle();
  assert.doesNotMatch(text(B), /Loading samples/);
});

test('an answer without a status is not drawn as samples', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], {});
  await settle();
  assert.match(text(B), /did not load|did not finish|No samples yet/);
});

test('a samples answer after switching to another LoRA is dropped', async () => {
  const B = boot();
  await open(B);
  const late = samples(B)[0];
  await open(B, null, {id: B2, runs: [run(OLD)]});
  answer(late, state('succeeded', [img('maya.safetensors', 0)]));
  await settle();
  assert.equal(imgs(B), 0);
  assert.ok(samples(B, OLD).length >= 1);
});

test('a late samples answer after leaving the route does not draw', async () => {
  const B = boot();
  await open(B, 'compare');
  const late = samples(B)[0];
  B.page.hide();
  answer(late, state('succeeded', [img('maya.safetensors', 0)]));
  await settle();
  assert.equal(imgs(B), 0);
});

test('a failed POST then a server-side failed job shows the job error and Retry', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  B.root.find(n => n.id === 'lw-make-samples').click();
  await settle();
  const post = pending(B.calls, `/api/training/runs/${RUN}/samples`, 'POST')[0];
  assert.equal(post.body.prompts.length, 3);
  reject(post, '503 down');
  await settle();
  answer(samples(B)[0], state('failed', [], {error: 'ComfyUI could not validate the samples workflow'}));
  await settle();
  assert.match(text(B), /could not validate/);
  assert.equal(buttons(B, 'Retry').length, 1);
});

test('a failed POST with a failed GET still shows a way out and the reason', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  B.root.find(n => n.id === 'lw-make-samples').click();
  await settle();
  reject(pending(B.calls, `/api/training/runs/${RUN}/samples`, 'POST')[0], '409 busy');
  await settle();
  reject(samples(B)[0], 'net');
  await settle();
  assert.match(text(B), /did not load/);
  assert.equal(buttons(B, 'Retry').length, 1);
  assert.match(text(B), /busy/);
});

test('a failed POST keeps its message while the server says none', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  B.root.find(n => n.id === 'lw-make-samples').click();
  await settle();
  reject(pending(B.calls, `/api/training/runs/${RUN}/samples`, 'POST')[0], 'Samples need a successful training run');
  await settle();
  answer(samples(B)[0], state('none'));
  await settle();
  assert.match(text(B), /Samples need a successful/);
  assert.ok(B.root.find(n => n.id === 'lw-make-samples'));
});

test('a failed Reset shows its reason', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('unknown', [], {error: 'unconfirmed'}));
  await settle();
  buttons(B, 'Reset')[0].click();
  await settle();
  reject(pending(B.calls, `/api/training/runs/${RUN}/samples/reset`, 'POST')[0], 'Wait until the ComfyUI queue is empty');
  await settle();
  assert.match(text(B), /Wait until the ComfyUI queue is empty/);
});

test('double click on Make sends one POST', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  const b = B.root.find(n => n.id === 'lw-make-samples');
  b.click(); b.click();
  await settle();
  assert.equal(pending(B.calls, `/api/training/runs/${RUN}/samples`, 'POST').length, 1);
});

test('polling: a failed poll keeps polling and a later answer recovers', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('running', []));
  await settle();
  await new Promise(r => setTimeout(r, 2700));
  const poll = samples(B)[0];
  assert.ok(poll, 'no poll after 2.5 s');
  reject(poll, 'net');
  await settle();
  assert.match(text(B), /did not load/);
  await new Promise(r => setTimeout(r, 2700));
  const again = samples(B)[0];
  assert.ok(again, 'polling stopped after one failed read');
  answer(again, state('succeeded', [img('maya.safetensors', 0)]));
  await settle();
  assert.doesNotMatch(text(B), /did not load/);
  assert.equal(imgs(B), 1);
});

test('compare route with no finished run does not show the grid or read samples', async () => {
  const B = boot();
  await open(B, 'compare', {runs: [run(RUN, {status: 'running'})]});
  assert.doesNotMatch(text(B), /Compare checkpoints/);
  assert.equal(samples(B).length, 0);
  const C = boot();
  await open(C, 'compare', {runs: []});
  assert.doesNotMatch(text(C), /Compare checkpoints/);
  assert.equal(samples(C).length, 0);
});

test('compare route for a failed newest run does not show samples', async () => {
  const B = boot();
  await open(B, 'compare', {runs: [run(RUN, {status: 'failed'}), run(OLD)]});
  assert.doesNotMatch(text(B), /Compare checkpoints/);
});

test('a chosen checkpoint of another run is not marked chosen here', async () => {
  const B = boot();
  await open(B, 'compare', {ck: {chosen: true, run_id: OLD, name: 'maya-000002.safetensors', file: 'x'}});
  answer(samples(B)[0], state('succeeded', arts(3).flatMap(a => [0, 1, 2].map(i => img(a.name, i))), {request: {prompts: ['a', 'b', 'c']}}));
  await settle();
  assert.doesNotMatch(text(B), /Chosen/);
  assert.equal(B.root.findAll(n => n.tagName === 'BUTTON' && n.disabled).length, 0);
});

test('compare grid with 30 checkpoints shows the same 16 the server made', async () => {
  const B = boot();
  await open(B, 'compare', {detail: {artifacts: arts(30)}});
  const names = B.ctx.loraFlowLogic.sampleCheckpoints(arts(30)).map(a => a.name);
  answer(samples(B)[0], state('succeeded', names.flatMap(n => [0, 1, 2].map(i => img(n, i))), {request: {prompts: ['a', 'b', 'c']}}));
  await settle();
  const heads = B.root.findAll(n => n.tagName === 'TH' && n.getAttribute('scope') === 'col');
  assert.equal(heads.length, 16);
  assert.match(heads[0].textContent, /Epoch 16/);
  assert.match(heads[15].textContent, /Final/);
});

test('compare grid follows the request prompt count (2 prompts)', async () => {
  const B = boot();
  await open(B, 'compare');
  answer(samples(B)[0], state('succeeded', arts(3).flatMap(a => [0, 1].map(i => img(a.name, i))), {request: {prompts: ['one', 'two']}}));
  await settle();
  assert.equal(imgs(B), 8);
});

test('compare grid: a request with prompts null, a number or a string does not throw', async () => {
  for (const request of [{prompts: null}, {prompts: 3}, {prompts: 'abc'}, null]) {
    const B = boot();
    await open(B, 'compare');
    answer(samples(B)[0], state('succeeded', [], {request}));
    await settle();
    assert.match(text(B), /Compare checkpoints/, JSON.stringify(request));
  }
});

test('comparison_unavailable family hides the Test buttons', async () => {
  const B = boot();
  await open(B, null, {detail: {artifacts: arts(2), comparison_unavailable: 'No.'}});
  answer(samples(B)[0], state('none'));
  await settle();
  assert.equal(B.root.findAll(n => n.tagName === 'BUTTON' && /^Test /.test(n.textContent)).length, 0);
});

test('comparison_unavailable family: Make samples is not offered (the server refuses it)', async () => {
  const B = boot();
  await open(B, null, {detail: {artifacts: arts(2), comparison_unavailable: 'Built-in comparisons are not available for this model family.'}});
  answer(samples(B)[0], state('none'));
  await settle();
  assert.ok(!B.root.find(n => n.id === 'lw-make-samples'), 'a button that always ends in a 400');
});

test('Start another run reveals the form and moves focus into it', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  const go = B.root.find(n => n.id === 'lw-start-another');
  assert.ok(go);
  go.click();
  await settle();
  assert.ok(B.root.find(n => n.id === 'lw-start'), 'start button missing');
  assert.equal(document.activeElement && document.activeElement.id, 'lw-start');
});

test('Start another run: focus stays after a poll redraw', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('running'));
  await settle();
  B.root.find(n => n.id === 'lw-start-another').click();
  await settle();
  await new Promise(r => setTimeout(r, 2700));
  answer(samples(B)[0], state('running', [img('maya.safetensors', 0)]));
  await settle();
  assert.equal(document.activeElement && document.activeElement.id, 'lw-start');
});

test('the form state of "Start another run" does not leak to another LoRA', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  B.root.find(n => n.id === 'lw-start-another').click();
  await settle();
  B.page.hide();
  await open(B, null, {id: B2, runs: [run(OLD)]});
  answer(samples(B, OLD)[0], state('none'));
  await settle();
  assert.ok(B.root.find(n => n.id === 'lw-start-another'), 'the form state leaked to another LoRA');
});
