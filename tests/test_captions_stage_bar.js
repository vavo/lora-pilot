// The Captions stage bar after TagPilot's "Continue to Runs": it says why Runs did not open, and goes away once every image has a caption.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {boot, settle, pending, answer, item} = require('./runs_stage_harness.js');

const partial = {images: 12, captioned_images: 11, preview_files: [], missing: false, name: '1_ds'};
const full = {images: 12, captioned_images: 12, preview_files: [], missing: false, name: '1_ds'};
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* already hidden */ } B.screen.dispose(); } });

async function openCaptions(id) {
  const B = boot();
  booted.push(B);
  B.mounts = [];
  B.ctx.mountTagpilot = (screen, opts) => { B.mounts.push(opts); return {embed: true, unsaved: () => 0}; };
  const shown = B.page.show({view: 'item', id, stage: 'captions'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`)[0], item(id, {dataset_info: partial}));
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: []});
  await shown; await settle();
  return B;
}
const bar = B => B.root.find(n => n.className === 'lw-cap-bar');

test('the stage names TagPilot\'s button "Continue to Runs", and the bar is hidden until it has something to say', async () => {
  const B = await openCaptions('a'.repeat(32));
  assert.equal(B.mounts.at(-1).next, 'Continue to Runs');
  assert.equal(bar(B).hidden, true);
});

test('"still has no caption" after Continue to Runs goes away when a later read finds every image captioned', async () => {
  const id = 'b'.repeat(32);
  const B = await openCaptions(id);
  const train = B.mounts.at(-1).onTrain();
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`).at(-1), item(id, {dataset_info: partial, name: 'again'}));
  await train; await settle();
  assert.equal(bar(B).hidden, false);
  assert.match(bar(B).textContent, /1 image still has no caption/);
  // The user captions the last image. The next item read (a poll or another train try) sees it.
  const again = B.mounts.at(-1).onTrain();
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`).at(-1), item(id, {dataset_info: full}));
  await again; await settle();
  assert.equal(bar(B).hidden, true, 'no stale "Runs are locked" once every image has a caption');
});

test('the captioner download status stays visible alongside the editor', async () => {
  const B = await openCaptions('c'.repeat(32));
  answer(pending(B.calls, '/api/tagpilot/captioner')[0], {downloading: true, text: 'The captioner is still downloading.'});
  await settle();
  assert.equal(bar(B).hidden, false);
  assert.match(bar(B).textContent, /still downloading/);
  assert.equal(B.mounts.at(-1).next, 'Continue to Runs');
});

test('Captions offers a missing local captioner and follows its download without remounting', async () => {
  const B = await openCaptions('d'.repeat(32));
  answer(pending(B.calls, '/api/tagpilot/captioner')[0], {installed: false, downloading: false});
  await settle();
  bar(B).find(n => n.textContent === 'Download captioner').click(); await settle();
  answer(pending(B.calls, '/api/models/dataset-local-captioner/pull/start', 'POST')[0], {state: 'running'});
  await settle();
  answer(pending(B.calls, '/api/tagpilot/captioner')[0], {downloading: true, text: 'Downloading Qwen3-VL.'});
  await settle();
  assert.match(bar(B).textContent, /Downloading Qwen3-VL/);
  assert.equal(B.mounts.length, 1);
});
