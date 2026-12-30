// The finished Runs stage: epoch cards, samples, the compare route (lora-runs-done.js, lora-page.js, lora-flow-logic.js).
// Run from the repo root: node --test tests/test_runs_finished.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item, bases} = H;
const A = 'a'.repeat(32), RUN = 'c'.repeat(32), OLD = 'd'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const boot = () => { const B = H.boot(); B.ctx.formatBytes = n => n + ' B'; booted.push(B); return B; };
const run = (id, extra = {}) => ({id, status: 'succeeded', created_at: '2026-12-01T10:00:00', spec: {output_name: 'maya', profile: 'regular', family: 'sdxl'}, ...extra});
const arts = n => [...Array.from({length: n}, (_, i) => ({name: `maya-${String(i + 1).padStart(6, '0')}.safetensors`, size_bytes: 10})), {name: 'maya.safetensors', size_bytes: 10}];
const state = (status, images = [], extra = {}) => ({status, images, ...extra});
const img = (checkpoint, prompt_index) => ({checkpoint, prompt_index, url: `/proxy/comfy/view?filename=${checkpoint}-${prompt_index}`});
const text = B => B.root.textContent;
const buttonsNamed = (B, label) => B.root.findAll(n => n.tagName === 'BUTTON' && n.textContent === label);
const patchCalls = B => pending(B.calls, `/api/lora-library/${A}`, 'PATCH');
const samples = (B, id = RUN) => pending(B.calls, `/api/training/runs/${id}/samples`);

async function open(B, sub, {runs = [run(RUN)], detail = {artifacts: arts(3), timing: {elapsed_seconds: 720}}, chosen = false, extra = {}} = {}) {
  const route = {view: 'item', id: A, stage: 'train', ...(sub ? {sub} : {})};
  const shown = B.page.show(route, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  const ck = chosen ? {chosen: true, run_id: RUN, name: 'maya-000002.safetensors', file: 'x'} : {chosen: false, run_id: RUN, name: 'maya.safetensors'};
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {status: 'ready', checkpoint: ck, checkpoint_count: 4, run_count: runs.length, latest_run: runs[0], ...extra}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: bases});
  await shown; await settle();
  for (const c of pending(B.calls, '/api/training/runs?')) answer(c, {runs});
  await settle();
  for (const c of pending(B.calls, '/api/training/runs/').filter(c => !c.url.includes('samples') && !c.url.includes('?'))) answer(c, {...runs[0], comparison_unavailable: null, ...detail});
  await settle();
}

test('route: only train takes compare, others fall back', () => {
  const F = boot().ctx.loraFlowLogic;
  assert.deepEqual({...F.parseRoute(`#loras/${A}/train/compare`)}, {view: 'item', id: A, stage: 'train', sub: 'compare'});
  for (const hash of [`#loras/${A}/test/compare`, `#loras/${A}/train/other`, `#loras/${A}/train/compare/x`, `#loras/${A}/compare`]) assert.equal(F.parseRoute(hash).view, 'list', hash);
  assert.equal(F.routeHash(A, 'train', 'compare'), `#loras/${A}/train/compare`);
  assert.equal(F.routeHash(A, 'train'), `#loras/${A}/train`);
});

test('finished view shows the header, summary and the Make samples card', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  const t = text(B);
  assert.match(t, /Training finished/);
  assert.match(t, /Pick a checkpoint/);
  assert.match(t, /last checkpoint is not always the best/);
  assert.match(t, /4 checkpoints saved/);
  assert.match(t, /Took about 12 min/);
  assert.match(t, /Make 12 sample images/);
});

test('cards come newest first, with images and skeletons while the job runs; a missing time is omitted', async () => {
  const B = boot();
  await open(B, null, {detail: {artifacts: arts(2), timing: {elapsed_seconds: null}}});
  answer(samples(B)[0], state('running', [img('maya-000001.safetensors', 0)]));
  await settle();
  assert.doesNotMatch(text(B), /Took about|NaN/);
  const cards = B.root.findAll(n => /(^| )lw-ck( |$)/.test(n.className));
  assert.equal(cards.length, 3);
  assert.equal(cards[0].getAttribute('data-checkpoint'), 'maya.safetensors');
  assert.equal(B.root.findAll(n => n.tagName === 'IMG').length, 1);
  assert.ok(B.root.findAll(n => /lw-skel/.test(n.className)).length >= 5);
});

test('a failed samples read shows an error and Retry, not "no samples"', async () => {
  const B = boot();
  await open(B);
  samples(B)[0].reject(new Error('boom'));
  await settle();
  assert.match(text(B), /did not load/);
  assert.doesNotMatch(text(B), /Make \d+ sample images/);
});

test('a failed job shows its error with Retry', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('failed', [], {error: 'ComfyUI generation failed.'}));
  await settle();
  assert.match(text(B), /ComfyUI generation failed/);
  assert.ok(B.root.find(n => n.tagName === 'BUTTON' && n.textContent === 'Retry'));
});

test('a samples answer for an older page does not draw', async () => {
  const B = boot();
  await open(B);
  const late = samples(B)[0];
  B.page.hide();
  answer(late, state('succeeded', [img('maya.safetensors', 0)]));
  await settle();
  assert.equal(B.root.findAll(n => n.tagName === 'IMG').length, 0);
});

test('compare grid: epochs are rows (oldest first), prompts are columns, one Use button per row, chosen is disabled', async () => {
  const B = boot();
  await open(B, 'compare', {chosen: true});
  const names = arts(3).map(a => a.name);
  answer(samples(B)[0], state('succeeded', names.flatMap(n => [0, 1, 2].map(i => img(n, i))), {request: {prompts: ['a', 'b', 'c']}}));
  await settle();
  const t = text(B);
  assert.match(t, /Compare checkpoints/);
  assert.match(t, /Back to the run/);
  const cols = B.root.findAll(n => n.tagName === 'TH' && n.getAttribute('scope') === 'col').map(n => n.textContent);
  assert.match(cols.join('|'), /Prompt 1a\|Prompt 2b\|Prompt 3c/);
  const rows = B.root.findAll(n => n.tagName === 'TH' && n.getAttribute('scope') === 'row').map(n => n.textContent);
  assert.equal(rows.length, 4);
  assert.match(rows[0], /Epoch 1/);
  assert.match(rows[rows.length - 1], /Final/);
  const use = B.root.findAll(n => n.tagName === 'BUTTON' && /Chosen|Use this/.test(n.textContent) && n.parent?.tagName === 'TH');
  assert.equal(use.length, 4);
  assert.equal(use.filter(b => b.disabled).length, 1);
  assert.match(t, /Test Epoch 2/);
  assert.equal(B.root.findAll(n => n.tagName === 'IMG').length, 12);
  assert.equal(B.root.findAll(n => n.tagName === 'A' && n.getAttribute('target')).length, 0);
});

test('a sample thumbnail opens the Gallery viewer over the run samples, not a new window', async () => {
  for (const sub of [null, 'compare']) {
    const B = boot();
    const opened = [];
    B.ctx.galleryPage = {openViewer: (items, o) => { opened.push({items, o}); return true; }};
    await open(B, sub);
    const names = arts(3).map(a => a.name);
    answer(samples(B)[0], state('succeeded', names.flatMap(n => [0, 1, 2].map(i => img(n, i)))));
    await settle();
    const links = B.root.findAll(n => n.tagName === 'A' && n.getAttribute('data-sample'));
    assert.ok(links.length >= 9, sub);
    assert.equal(links.some(n => n.getAttribute('target')), false);
    let prevented = false;
    links[4].dispatch('click', {preventDefault() { prevented = true; }});
    assert.equal(prevented, true, 'the link does not navigate');
    assert.equal(opened.length, 1);
    const {items, o} = opened[0];
    assert.equal(items[o.index].id, links[4].getAttribute('data-sample'));
    assert.match(items[o.index].label, /prompt/);
    assert.equal(new Set(items.map(i => i.id)).size, items.length);
    assert.equal(typeof o.back, 'function');
    assert.equal(o.back(), links[4], 'focus returns to the thumbnail');
  }
});

test('compare grid without samples offers Make samples', async () => {
  const B = boot();
  await open(B, 'compare');
  answer(samples(B)[0], state('none'));
  await settle();
  assert.ok(B.root.find(n => n.id === 'lw-make-samples'));
});

test('compare without samples lists every checkpoint with Use buttons, and Use picks it', async () => {
  const B = boot();
  await open(B, 'compare');
  answer(samples(B)[0], state('none'));
  await settle();
  assert.ok(B.root.find(n => n.id === 'lw-make-samples'), 'making samples stays offered');
  assert.equal(B.root.findAll(n => /(^| )lw-ck( |$)/.test(n.className)).length, 4);
  const use = buttonsNamed(B, 'Use this checkpoint');
  assert.equal(use.length, 4);
  assert.equal(buttonsNamed(B, 'Test this checkpoint').length, 4);
  use[1].click(); await settle();
  assert.equal(patchCalls(B).length, 1);
  assert.match(JSON.stringify(patchCalls(B)[0].body), /safetensors/);
});

// ---- review round ----

test('a failed "Use this checkpoint" shows its reason in the finished view and in the compare view', async () => {
  for (const sub of [null, 'compare']) {
    const B = boot();
    await open(B, sub);
    answer(samples(B)[0], state('succeeded', []));
    await settle();
    buttonsNamed(B, sub ? 'Use this' : 'Use this checkpoint')[0].click();
    await settle();
    patchCalls(B)[0].reject(new Error('Disk is read only'));
    await settle();
    assert.match(text(B), /Disk is read only/, String(sub));
  }
});

test('a failed Reset shows its reason inside the error box and cannot be pressed twice', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('unknown', [], {error: 'unconfirmed'}));
  await settle();
  const reset = buttonsNamed(B, 'Reset')[0];
  reset.click(); reset.click();
  await settle();
  assert.equal(pending(B.calls, `/api/training/runs/${RUN}/samples/reset`, 'POST').length, 1);
  pending(B.calls, `/api/training/runs/${RUN}/samples/reset`, 'POST')[0].reject(new Error('Wait until the queue is empty'));
  await settle();
  const box = B.root.find(n => /lp-box-err/.test(n.className));
  assert.match(box.textContent, /Wait until the queue is empty/);
});

test('an unreadable samples record shows its error with Reset, not "no samples"', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('unreadable', [], {error: 'The saved samples record cannot be read.'}));
  await settle();
  assert.match(text(B), /cannot be read/);
  assert.equal(buttonsNamed(B, 'Reset').length, 1);
  assert.doesNotMatch(text(B), /Make \d+ sample images/);
});

test('a make answer that arrives after leaving the page writes nothing', async () => {
  const B = boot();
  await open(B);
  answer(samples(B)[0], state('none'));
  await settle();
  B.root.find(n => n.id === 'lw-make-samples').click();
  await settle();
  const post = pending(B.calls, `/api/training/runs/${RUN}/samples`, 'POST')[0];
  B.page.hide();
  answer(post, state('queued', []));
  await settle();
  assert.equal(B.root.findAll(n => n.tagName === 'IMG').length, 0);
});

// vavo's review of #64: output_name robot-1, 18 numbered checkpoints and robot-1.safetensors.
// The server marks the final file (final: true), samples it plus the newest 15, and the page must show the same 16.
test('a final file with a numeric suffix is Final, and the grid shows the same 16 checkpoints as the server', async () => {
  const B = boot();
  const nums = Array.from({length: 18}, (_, i) => ({name: `robot-1-${String(i + 1).padStart(6, '0')}.safetensors`, size_bytes: 10, final: false}));
  const artifacts = [...nums, {name: 'robot-1.safetensors', size_bytes: 10, final: true}];
  const runs = [run(RUN, {spec: {output_name: 'robot-1', profile: 'regular', family: 'sdxl'}})];
  await open(B, 'compare', {runs, detail: {artifacts, timing: {elapsed_seconds: 720}}, extra: {output_names: ['robot-1']}});
  const served = ['robot-1.safetensors', ...nums.slice(3).map(a => a.name)];  // the server's 16: epochs 4-18 and the final file
  answer(samples(B)[0], state('succeeded', served.flatMap(n => [0, 1, 2].map(i => img(n, i))), {request: {prompts: ['a', 'b', 'c']}}));
  await settle();
  const F = B.ctx.loraFlowLogic;
  assert.equal(JSON.stringify(F.sampleCheckpoints(artifacts).map(a => a.name).sort()), JSON.stringify([...served].sort()));
  assert.equal(F.checkpointLabel(artifacts[18]), 'Final');
  const heads = B.root.findAll(n => n.tagName === 'TH' && n.getAttribute('scope') === 'row').map(n => n.textContent);
  assert.equal(heads.length, 16);
  assert.match(heads[0], /^Epoch 4/);
  assert.match(heads[heads.length - 1], /^Final/);
  assert.ok(!heads.some(h => /^Epoch (1|2|3)\b/.test(h)), heads.join('|'));
  assert.equal(B.root.findAll(n => n.tagName === 'IMG').length, 48);
});
