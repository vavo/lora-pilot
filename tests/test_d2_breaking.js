// D2 breaking tests for the Test stage "Use it". Run from the repo root: node --test tests/test_d2_breaking.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const RUN = 'c'.repeat(32), A = 'a'.repeat(32), B_ = 'b'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const boot = () => { const B = H.boot(); booted.push(B); B.ctx.randomHexId = () => 'f'.repeat(32); B.ctx.loadSection = n => { B.opened = n; }; return B; };
const view = (sub, file) => `/proxy/comfy/view?filename=${file}&subfolder=LoRA-Pilot%2F${sub}&type=output`;
const done = (n = 1, sub = RUN) => ({status: 'succeeded', images: [{label: 'Without LoRA', url: view(sub, `00${n}_00000_.png`)}, {label: 'With LoRA', url: view(sub, `00${n}_00001_.png`)}]});
const button = (B, id) => B.root.find(n => n.id === id);
const alerts = B => B.root.findAll(n => n.getAttribute && n.getAttribute('role') === 'alert');
const PREPARE = `/api/training/runs/${RUN}/comparison/prepare`;

async function openTest(B, id, state = done(), detail = {}) {
  const shown = B.page.show({view: 'item', id, stage: 'test'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`)[0], item(id, {status: 'ready', family: 'sdxl', checkpoint: {run_id: RUN, name: 'maya-000004.safetensors', file: `ControlPilot/${RUN}/maya-000004.safetensors`, chosen: true}, checkpoint_count: 2}));
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: []});
  await shown; await settle();
  answer(pending(B.calls, `/api/training/runs/${RUN}`, 'GET').find(c => c.url === `/api/training/runs/${RUN}`), {id: RUN, artifacts: [{name: 'maya-000004.safetensors'}, {name: 'maya.safetensors'}], comparison_unavailable: null, ...detail});
  await settle();
  answer(pending(B.calls, `/api/training/runs/${RUN}/comparison`, 'GET')[0], state);
  await settle();
}
// Click Generate and answer with a new finished test.
async function regenerate(B, state) {
  button(B, 'lw-generate').click(); await settle();
  answer(pending(B.calls, `/api/training/runs/${RUN}/comparison`, 'POST')[0], state); await settle();
}

test('state with images null / no url / empty / missing: the Use it card draws, Save is off', async () => {
  for (const state of [{status: 'succeeded', images: null}, {status: 'succeeded', images: [{label: 'With LoRA'}]}, {status: 'succeeded', images: []}, {status: 'succeeded'}]) {
    const B = boot();
    await openTest(B, A, state);
    assert.equal(button(B, 'lw-save-gallery').disabled, true, JSON.stringify(state));
  }
});

test('a null entry in images does not break the Use it card', async () => {
  const B = boot();
  await openTest(B, A, {status: 'succeeded', images: [null, {label: 'With LoRA', url: view(RUN, '001_00001_.png')}]});
  assert.ok(button(B, 'lw-save-gallery'));
});

test('flow logic: odd URLs and error texts', () => {
  const F = boot().ctx.loraFlowLogic;
  assert.equal(F.testImagePath(view(RUN, '001_00001_.png'), RUN), `LoRA-Pilot/${RUN}/001_00001_.png`);
  for (const url of [null, {}, 5, [], `/proxy/comfy/view?filename=a.png&filename=b.png&subfolder=LoRA-Pilot%2F${RUN}%2F..&type=output`,
    `/proxy/comfy/view?filename=a.PNG&subfolder=LoRA-Pilot%2F${RUN}&type=output`, `/proxy/comfy/view?filename=%E2%82%AC.png&subfolder=LoRA-Pilot%2F${RUN}&type=output`,
    `https://x/proxy/comfy/view?filename=a.png&subfolder=LoRA-Pilot%2F${RUN}&type=output`, `/proxy/comfy/view?filename=a.png&subfolder=LoRA-Pilot%2F${RUN}%2F&type=output`,
    `/proxy/comfy/view?filename=a.png%0A&subfolder=LoRA-Pilot%2F${RUN}&type=output`])
    assert.equal(F.testImagePath(url, RUN), '', String(url));
  assert.equal(F.testImagePath(view(RUN, 'a.png'), 'x'), '');
  assert.equal(F.testImagePath(view(RUN, 'a.png'), null), '');
  for (const t of ['null', '[]', '"x"', '{"detail":[{"msg":"bad"}]}', '', undefined, '{"detail":{"a":1}}', '[1]']) assert.equal(typeof F.gallerySaveError(t), 'string', String(t));
});

test('double click on Save sends one request', async () => {
  const B = boot();
  await openTest(B, A);
  const b = button(B, 'lw-save-gallery'); b.click(); b.click(); await settle();
  assert.equal(pending(B.calls, '/api/gallery/save', 'POST').length, 1);
});

test('double click on Open in ComfyUI sends one prepare', async () => {
  const B = boot();
  await openTest(B, A);
  const b = button(B, 'lw-open-comfy'); b.click(); b.click(); await settle();
  assert.equal(pending(B.calls, PREPARE, 'POST').length, 1);
});

test('Saved mark does not stick to a new image: late save of the old image, then a new test', async () => {
  const B = boot();
  await openTest(B, A, done(1));
  button(B, 'lw-save-gallery').click(); await settle();
  const late = pending(B.calls, '/api/gallery/save', 'POST')[0];
  await regenerate(B, done(2));
  answer(late, {id: 1, liked: true}); await settle();
  const b = button(B, 'lw-save-gallery');
  assert.doesNotMatch(b.textContent, /Saved to Gallery/);
  assert.equal(b.disabled, false, 'the new image can be saved');
});

test('a save error of the old image is not shown under a new test image', async () => {
  const B = boot();
  await openTest(B, A, done(1));
  button(B, 'lw-save-gallery').click(); await settle();
  const late = pending(B.calls, '/api/gallery/save', 'POST')[0];
  await regenerate(B, done(2));
  late.done = true; late.reject(new Error(JSON.stringify({detail: 'The test image is no longer on disk'}))); await settle();
  assert.equal(alerts(B).length, 0);
});

test('an old save error is cleared when a new test finishes', async () => {
  const B = boot();
  await openTest(B, A, done(1));
  button(B, 'lw-save-gallery').click(); await settle();
  const c = pending(B.calls, '/api/gallery/save', 'POST')[0];
  c.done = true; c.reject(new Error(JSON.stringify({detail: 'no longer on disk'}))); await settle();
  assert.equal(alerts(B).length, 1);
  await regenerate(B, done(2));
  assert.equal(alerts(B).length, 0, 'stale save error stays under the new image');
});

test('while a save of image 1 is in flight, the new image 2 can be saved', async () => {
  const B = boot();
  await openTest(B, A, done(1));
  button(B, 'lw-save-gallery').click(); await settle();
  await regenerate(B, done(2));
  assert.equal(button(B, 'lw-save-gallery').disabled, false, 'Save stays disabled for the new image until the old answer arrives');
});

test('a save that answers after switching LoRA marks nothing in the new page', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-save-gallery').click(); await settle();
  const late = pending(B.calls, '/api/gallery/save', 'POST')[0];
  await openTest(B, B_);
  answer(late, {id: 1, liked: true}); await settle();
  assert.doesNotMatch(button(B, 'lw-save-gallery').textContent, /Saved/);
});

test('prepare: an answer without a workflow does not open ComfyUI with nothing', async () => {
  for (const reply of [{}, {workflow: null}, null, {workflow: 'x'}, {workflow: []}]) {
    const B = boot();
    await openTest(B, A);
    button(B, 'lw-open-comfy').click(); await settle();
    answer(pending(B.calls, PREPARE, 'POST')[0], reply); await settle();
    const wf = B.ctx.pendingComfyWorkflow;
    assert.ok(B.opened !== 'comfyui' || (wf && wf.workflow && typeof wf.workflow === 'object' && !Array.isArray(wf.workflow)), `opened ComfyUI with ${JSON.stringify(reply)}`);
  }
});

test('prepare errors (400, 503, timeout, empty) show a message, keep the page and re-enable the button', async () => {
  for (const err of [new Error(JSON.stringify({detail: 'Built-in comparisons are not available'})), new Error('ComfyUI is unavailable'), Object.assign(new Error('timeout'), {name: 'AbortError'}), new Error('')]) {
    const B = boot();
    await openTest(B, A);
    button(B, 'lw-open-comfy').click(); await settle();
    const c = pending(B.calls, PREPARE, 'POST')[0];
    c.done = true; c.reject(err); await settle();
    assert.equal(B.opened, undefined);
    assert.equal(button(B, 'lw-open-comfy').disabled, false);
    assert.equal(alerts(B).length, 1, String(err.message));
    assert.ok(alerts(B)[0].textContent.length > 0, 'an empty error message shows an empty alert');
  }
});

test('prepare with an empty prompt is refused before any request', async () => {
  const B = boot();
  await openTest(B, A);
  const ta = B.root.find(n => n.id === 'lw-prompt'); ta.value = '   '; ta.dispatch('input');
  button(B, 'lw-open-comfy').click(); await settle();
  assert.equal(pending(B.calls, PREPARE, 'POST').length, 0);
  assert.equal(alerts(B).length, 1);
});

test('Open in ComfyUI button is not stuck after a success', async () => {
  const B = boot();
  await openTest(B, A);
  button(B, 'lw-open-comfy').click(); await settle();
  answer(pending(B.calls, PREPARE, 'POST')[0], {workflow: {'1': {}}}); await settle();
  assert.equal(B.opened, 'comfyui');
  assert.equal(button(B, 'lw-open-comfy').disabled, false);
});

test('a test image opens the Gallery viewer over both test images, not a new window (review pin 42)', async () => {
  const B = boot();
  const opened = [];
  B.ctx.galleryPage = {openViewer: (items, o) => { opened.push({items, o}); return true; }};
  await openTest(B, A);
  const links = B.root.findAll(n => n.className === 'lw-fig').map(f => f.find(n => n.tagName === 'A'));
  assert.equal(links.length, 2);
  assert.equal(links.some(n => n.getAttribute('target')), false, 'no target=_blank');
  let prevented = false;
  links[1].dispatch('click', {preventDefault() { prevented = true; }});
  assert.equal(prevented, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].items.length, 2);
  assert.equal(opened[0].o.index, 1);
  assert.equal(opened[0].items[1].file_url, links[1].href);
  // Without the Gallery viewer, the link still opens the file.
  B.ctx.galleryPage = {openViewer: () => false};
  prevented = false;
  links[0].dispatch('click', {preventDefault() { prevented = true; }});
  assert.equal(prevented, false);
});

test('a test image label that is not text still shows the result and opens the viewer (breaking review)', async () => {
  for (const label of [7, {a: 1}, ['x'], true, null]) {
    const B = boot();
    const opened = [];
    B.ctx.galleryPage = {openViewer: items => { opened.push(items); return true; }};
    const st = done(); st.images = st.images.map(img => ({...img, label}));
    await openTest(B, A, st);
    const links = B.root.findAll(n => n.className === 'lw-fig').map(f => f.find(n => n.tagName === 'A'));
    assert.equal(links.length, 2, `label ${JSON.stringify(label)}`);
    links[0].dispatch('click', {preventDefault() {}});
    assert.deepEqual(opened[0].map(i => i.name), ['Test-image-1.png', 'Test-image-2.png']);
  }
});
