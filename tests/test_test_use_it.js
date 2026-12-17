// D2, the Test stage "Use it": Save to Gallery and Open in ComfyUI, with held fetches.
// Run from the repo root: node --test tests/test_test_use_it.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const RUN = 'c'.repeat(32), OTHER = 'd'.repeat(32), A = 'a'.repeat(32), B_ = 'b'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* already hidden */ } B.screen.dispose(); } });
const boot = () => { const B = H.boot(); booted.push(B); B.ctx.randomHexId = () => 'f'.repeat(32); B.ctx.loadSection = name => { B.opened = name; }; return B; };
const view = (sub, file) => `/proxy/comfy/view?filename=${file}&subfolder=LoRA-Pilot%2F${sub}&type=output`;
const done = (sub = RUN) => ({status: 'succeeded', images: [{label: 'Without LoRA', url: view(sub, '000_00001_.png')}, {label: 'With LoRA', url: view(sub, '001_00001_.png')}]});
const button = (B, id) => B.root.find(n => n.id === id);
const alert = B => B.root.find(n => n.getAttribute && n.getAttribute('role') === 'alert');

async function openTest(B, id, state = done(), extra = {}, detail = {}) {
  const shown = B.page.show({view: 'item', id, stage: 'test'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`)[0], item(id, {status: 'ready', family: 'sdxl', checkpoint: {run_id: RUN, name: 'maya-000004.safetensors', file: `ControlPilot/${RUN}/maya-000004.safetensors`, chosen: true}, checkpoint_count: 2, ...extra}));
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: []});
  await shown; await settle();
  answer(pending(B.calls, `/api/training/runs/${RUN}`, 'GET').find(c => c.url === `/api/training/runs/${RUN}`), {id: RUN, artifacts: [{name: 'maya-000004.safetensors'}, {name: 'maya.safetensors'}], comparison_unavailable: null, ...detail});
  await settle();
  answer(pending(B.calls, `/api/training/runs/${RUN}/comparison`, 'GET')[0], state);
  await settle();
}

for (const result of [done(), {status: 'failed', images: []}]) {
  test(`Generate can run again after polling reports ${result.status}`, async () => {
    const B = boot(), url = `/api/training/runs/${RUN}/comparison`;
    let poll;
    B.ctx.setTimeout = (fn, delay) => { if (delay === 2500) poll = fn; };
    await openTest(B, A, {status: 'none', images: []});
    const generate = () => button(B, 'lw-generate');
    generate().click(); await settle();
    answer(pending(B.calls, url, 'POST')[0], {status: 'queued', images: []});
    await settle();
    const prompt = button(B, 'lw-prompt');
    const running = poll();
    answer(pending(B.calls, url, 'GET')[0], {status: 'running', images: []});
    await running;
    assert.equal(button(B, 'lw-prompt'), prompt);
    assert.equal(generate().disabled, true);
    assert.equal(generate().textContent, 'Generating…');

    const finished = poll();
    answer(pending(B.calls, url, 'GET')[0], result);
    await settle();
    pending(B.calls, `/api/lora-library/${A}`)[0].reject(new Error('Refresh failed'));
    await finished;
    assert.equal(generate().disabled, false);
    assert.equal(generate().textContent, 'Generate: same seed, with and without');
    generate().click(); await settle();
    assert.equal(pending(B.calls, url, 'POST').length, 1);
  });
}

test('flow logic: only an output image of this run in LoRA-Pilot/<run>/ is a Gallery path', () => {
  const B = boot();
  const F = B.ctx.loraFlowLogic;
  assert.equal(F.testImagePath(view(RUN, '001_00001_.png'), RUN), `LoRA-Pilot/${RUN}/001_00001_.png`);
  assert.equal(F.testImagePath(view(OTHER, '001_00001_.png'), RUN), '');
  assert.equal(F.testImagePath(view(RUN, '..%2Fx.png'), RUN), '');
  assert.equal(F.testImagePath(view(RUN, 'x.txt'), RUN), '');
  assert.equal(F.testImagePath(`/proxy/comfy/view?filename=a.png&subfolder=LoRA-Pilot%2F${RUN}&type=temp`, RUN), '');
  assert.equal(F.testImagePath('/api/datasets/x/preview?file=a.png', RUN), '');
  assert.equal(F.testImagePath(undefined, RUN), '');
  assert.match(F.gallerySaveError(JSON.stringify({detail: 'Gallery password required', gallery_locked: true})), /Gallery is locked/);
  assert.equal(F.gallerySaveError(JSON.stringify({detail: 'The test image is no longer on disk'})), 'The test image is no longer on disk');
});

test('Use it: Save to Gallery and Open in ComfyUI show; strength starts at 0.90', async () => {
  const B = boot();
  await openTest(B, A);
  assert.equal(button(B, 'lw-save-gallery').disabled, false);
  assert.ok(button(B, 'lw-open-comfy'));
  assert.equal(Number(B.root.find(n => n.id === 'lw-strength').value), 0.9);
});

test('Save to Gallery sends the image with the LoRA, then says Saved and links to the Gallery', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-save-gallery').click(); await settle();
  const call = pending(B.calls, '/api/gallery/save', 'POST')[0];
  assert.deepEqual(call.body, {path: `LoRA-Pilot/${RUN}/001_00001_.png`});
  answer(call, {id: 7, liked: true}); await settle();
  assert.equal(button(B, 'lw-save-gallery').disabled, true);
  assert.match(button(B, 'lw-save-gallery').textContent, /Saved to Gallery/);
  assert.ok(B.root.find(n => n.getAttribute && n.getAttribute('data-open-section') === 'gallery'));
});

test('Save to Gallery is off with no test, and off for a test image that is not a ComfyUI output of the run', async () => {
  let B = boot();
  await openTest(B, A, {status: 'none', images: []});
  assert.equal(button(B, 'lw-save-gallery').disabled, true);
  B = boot();
  await openTest(B, A, {status: 'succeeded', images: [{label: 'Without LoRA', url: '/api/datasets/d/preview?file=a.png'}, {label: 'With LoRA', url: '/api/datasets/d/preview?file=b.png'}]});
  assert.equal(button(B, 'lw-save-gallery').disabled, true);
  B = boot();
  await openTest(B, A, done(OTHER));
  assert.equal(button(B, 'lw-save-gallery').disabled, true);
});

test('a locked Gallery shows an error and keeps Save to Gallery on for a retry', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-save-gallery').click(); await settle();
  const call = pending(B.calls, '/api/gallery/save', 'POST')[0];
  call.done = true; call.reject(new Error(JSON.stringify({detail: 'Gallery password required', gallery_locked: true}))); await settle();
  assert.match(alert(B).textContent, /Gallery is locked.*password/);
  assert.equal(button(B, 'lw-save-gallery').disabled, false);
});

test('held: a save that answers after another LoRA opened writes nothing into it', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-save-gallery').click(); await settle();
  const late = pending(B.calls, '/api/gallery/save', 'POST')[0];
  await openTest(B, B_);
  late.done = true; late.reject(new Error('boom')); await settle();
  assert.equal(alert(B), null);
  assert.match(button(B, 'lw-save-gallery').textContent, /Save to Gallery/);
});

test('Open in ComfyUI prepares the same test graph and hands it to the ComfyUI page', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-open-comfy').click(); await settle();
  const call = pending(B.calls, `/api/training/runs/${RUN}/comparison/prepare`, 'POST')[0];
  assert.deepEqual(call.body, {artifact: 'maya-000004.safetensors', prompt: 'mayaxp, portrait, soft window light', seed: 31337, strength: 0.9});
  answer(call, {workflow: {'1': {class_type: 'CheckpointLoaderSimple', inputs: {}}}}); await settle();
  assert.equal(B.opened, 'comfyui');
  assert.equal(B.ctx.pendingComfyWorkflow.kind, 'comparison');
  assert.equal(B.ctx.pendingComfyWorkflow.download, `/api/training/runs/${RUN}/comparison/workflow`);
});

test('Open in ComfyUI: a failed prepare shows its error and does not leave the page', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-open-comfy').click(); await settle();
  const call = pending(B.calls, `/api/training/runs/${RUN}/comparison/prepare`, 'POST')[0];
  call.done = true; call.reject(new Error(JSON.stringify({detail: 'ComfyUI is unavailable. Start it in Services and try again.'}))); await settle();
  assert.equal(B.opened, undefined);
  assert.match(alert(B).textContent, /ComfyUI is unavailable/);
  assert.equal(button(B, 'lw-open-comfy').disabled, false);
});

test('held: a prepare that answers after the page changed opens nothing', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-open-comfy').click(); await settle();
  const late = pending(B.calls, `/api/training/runs/${RUN}/comparison/prepare`, 'POST')[0];
  await openTest(B, B_);
  answer(late, {workflow: {}}); await settle();
  assert.equal(B.opened, undefined);
  assert.equal(B.ctx.pendingComfyWorkflow, undefined);
});

test('a family with no built-in comparison hides Open in ComfyUI', async () => {
  const B = boot();
  await openTest(B, A, {status: 'none', images: []}, {}, {comparison_unavailable: 'Built-in comparisons are not available for this model family.'});
  assert.equal(button(B, 'lw-open-comfy'), null);
});

test('held: Open in ComfyUI, then another checkpoint is picked: the late graph opens nothing and the button works again', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-open-comfy').click(); await settle();
  const late = pending(B.calls, `/api/training/runs/${RUN}/comparison/prepare`, 'POST')[0];
  B.root.find(n => n.getAttribute && n.getAttribute('data-artifact') === 'maya.safetensors').click(); await settle();
  assert.equal(button(B, 'lw-open-comfy').disabled, false);
  answer(late, {workflow: {'1': {}}}); await settle();
  assert.equal(B.opened, undefined);
  assert.equal(B.ctx.pendingComfyWorkflow, undefined);
  button(B, 'lw-open-comfy').click(); await settle();
  assert.equal(pending(B.calls, `/api/training/runs/${RUN}/comparison/prepare`, 'POST')[0].body.artifact, 'maya.safetensors');
});

test('a prepare answer with no workflow object shows an error and stays on the page', async () => {
  for (const bad of [{}, {workflow: null}, {workflow: []}, null]) {
    const B = boot();
    await openTest(B, A);
    button(B, 'lw-open-comfy').click(); await settle();
    answer(pending(B.calls, `/api/training/runs/${RUN}/comparison/prepare`, 'POST')[0], bad); await settle();
    assert.equal(B.opened, undefined);
    assert.match(alert(B).textContent, /did not return a workflow/);
  }
});

// Found on the pod check: Open in ComfyUI leaves the page while the Test stage still loads. The late load must draw nothing.
test('held: a Test load that answers after the page was left draws nothing and throws nothing', async () => {
  const B = boot();
  const shown = B.page.show({view: 'item', id: A, stage: 'test'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {status: 'ready', family: 'sdxl', checkpoint: {run_id: RUN, name: 'maya.safetensors', file: `ControlPilot/${RUN}/maya.safetensors`, chosen: true}, checkpoint_count: 1}));
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: []});
  await shown; await settle();
  answer(pending(B.calls, `/api/training/runs/${RUN}`, 'GET').find(c => c.url === `/api/training/runs/${RUN}`), {id: RUN, artifacts: [{name: 'maya.safetensors'}], comparison_unavailable: null});
  await settle();
  assert.equal(pending(B.calls, `/api/training/runs/${RUN}/comparison`, 'GET').length, 1, 'the saved test is still loading');
  const errors = [];
  const onError = e => errors.push(String(e && e.stack || e));
  process.on('unhandledRejection', onError);
  try {
    B.page.hide();  // Open in ComfyUI: loadSection("comfyui") leaves the page now.
    answer(pending(B.calls, `/api/training/runs/${RUN}/comparison`, 'GET')[0], done());
    await settle(); await settle();
  } finally { process.off('unhandledRejection', onError); }
  assert.deepEqual(errors, []);
});
