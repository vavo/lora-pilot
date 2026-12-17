// The Dataset stage while images are made from a description (lora-page.js buildStage, lora-flow-logic.js build rules).
// Run from the repo root: node --test tests/test_dataset_stage_build.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const A = 'a'.repeat(32), B_ = 'b'.repeat(32), JOB = 'c'.repeat(32), JOB2 = 'd'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const boot = () => { const B = H.boot(); booted.push(B); return B; };
const L = () => booted[0].ctx.loraFlowLogic;

const shots = n => Array.from({length: n}, (_, i) => ({slot: i, shot: 'close-up view, front view', attempts: 0, accepted: false}));
function job(status, o = {}) {
  const n = o.count ?? 6, items = o.items ?? shots(n);
  (o.made ?? 0) && items.slice(0, o.made).forEach((x, i) => Object.assign(x, {file: `image-${i}.png`, attempts: 1, accepted: o.accepted ? o.accepted.includes(i) : true, review: {identity: 'consistent'}}));
  return {id: o.id || JOB, lora_id: o.lora || A, spec: {name: 'x', count: n, prompt: 'a robot'}, status, phase: o.phase || 'variations', message: o.message || '', references: o.refs ?? ['r0.png', 'r1.png', 'r2.png', 'r3.png'],
    reference: 'r1.png', items, trial_approved: o.approved ?? null, accepted_count: 0, busy_slot: o.busy, ...o.extra};
}
const summary = j => ({id: j.id, status: j.status, phase: j.phase, made: j.items.filter(x => x.file).length, total: j.items.length, accepted: 0, trial_approved: j.trial_approved});
async function open(B, j, lora = A) {
  const shown = B.page.show({view: 'item', id: lora, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${lora}`)[0], item(lora, {dataset: null, dataset_info: null, builder: summary(j)}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/jobs/')) answer(c, j);
  await settle();
}
const text = B => B.root.textContent;
const find = (B, f) => B.root.find(f);
const byFocus = (B, name) => find(B, n => n.getAttribute && n.getAttribute('data-focus') === name);

test('each status maps to its view', () => {
  const B = boot(), v = j => B.ctx.loraFlowLogic.buildView(j);
  assert.equal(v({status: 'preparing', phase: 'setup'}), 'setup');
  assert.equal(v({status: 'generating', phase: 'setup'}), 'setup');
  assert.equal(v({status: 'generating_reference', phase: 'reference'}), 'takes-run');
  assert.equal(v({status: 'reference_review', phase: 'reference', references: ['a']}), 'takes');
  assert.equal(v({status: 'reference_review', phase: 'reference', references: []}), 'takes-run');
  assert.equal(v({status: 'generating', phase: 'variations', trial_approved: false}), 'trial-run');
  assert.equal(v({status: 'checking', phase: 'variations', trial_approved: false}), 'trial-run');
  assert.equal(v({status: 'trial_review', phase: 'variations'}), 'trial');
  assert.equal(v({status: 'generating', phase: 'variations', trial_approved: true}), 'making');
  assert.equal(v({status: 'pausing'}), 'pausing');
  assert.equal(v({status: 'paused'}), 'paused');
  assert.equal(v({status: 'review'}), 'review');
  assert.equal(v({status: 'failed'}), 'failed');
  assert.equal(v({status: 'saved'}), 'done');
  assert.equal(v({status: 'odd'}), 'unknown');
});

test('while a build runs the Dataset stage is working and Captions stays locked until it is saved', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const lora = b => item(A, {dataset: null, dataset_info: null, builder: b});
  const running = F.stageStates(lora({id: JOB, status: 'generating', phase: 'variations', made: 12, total: 30, trial_approved: true}));
  assert.equal(running.dataset.state, 'working');
  assert.equal(running.dataset.text, 'Making 12 of 30');
  assert.equal(running.captions.state, 'locked');
  assert.equal(running.train.state, 'locked');
  assert.equal(F.stageStates(lora({id: JOB, status: 'trial_review', phase: 'variations', made: 3, total: 30, trial_approved: false})).dataset.state, 'current');
  assert.equal(F.stageStates(lora({id: JOB, status: 'paused', phase: 'variations', made: 13, total: 30, trial_approved: true})).captions.state, 'locked');
  // A saved build gives the LoRA its dataset: Captions opens.
  const saved = F.stageStates(item(A, {dataset_info: {images: 12, captioned_images: 12, preview_files: [], missing: false, name: '1_ds'}, builder: {id: JOB, status: 'saved', phase: 'variations', made: 3, total: 3}}));
  assert.notEqual(saved.captions.state, 'locked');
  // A paused build of a LoRA that has its own dataset does not hold it back.
  assert.equal(F.builderOwns(item(A, {builder: {id: JOB, status: 'paused'}})), false);
  // An unreadable job shows its error, never "no job".
  const err = F.stageStates(item(A, {dataset: null, dataset_info: null, builder: {id: JOB, error: 'The dataset builder job did not load.'}}));
  assert.equal(err.dataset.state, 'warn');
  assert.equal(err.dataset.text, 'The dataset builder job did not load.');
});

test('the list row says what to do next from the builder summary', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const next = b => F.nextStep(item(A, {dataset: null, dataset_info: null, builder: b}));
  assert.equal(next({id: JOB, status: 'trial_review', phase: 'variations', made: 3, total: 30}).label, 'Review 3 trial images');
  assert.equal(next({id: JOB, status: 'generating', phase: 'variations', made: 12, total: 30, trial_approved: true}).label, 'Making 12 of 30');
  assert.equal(next({id: JOB, status: 'paused', phase: 'variations', made: 12, total: 30}).label, 'Resume making images');
  assert.equal(next({id: JOB, error: 'x'}).label, 'Check the build');
});

test('an estimate shows ~ and says what it is based on', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const typical = F.buildEta(27, F.newPace());
  assert.match(typical.text, /^~/); assert.match(typical.basis, /typical 4 min per image/);
  let pace = F.newPace();
  for (const [made, at] of [[1, 0], [2, 60000], [3, 120000], [4, 180000]]) pace = F.paceStep(pace, {status: 'generating', made, at});
  const own = F.buildEta(10, pace);
  assert.equal(own.seconds, 600); assert.match(own.basis, /your last 4 images/);
  assert.equal(F.buildEta(0, pace).text, '');
});

test('the dataset name comes from the output name and gets a suffix when taken; the body links the LoRA', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const it = item(A, {output_names: ['maya_portrait'], kind: 'person', trigger: 'mayaxp'});
  assert.equal(F.buildName(it, []), 'maya_portrait');
  assert.equal(F.buildName(it, ['maya_portrait', 'maya_portrait_2']), 'maya_portrait_3');
  const body = F.buildBody(it, {prompt: ' a robot ', count: '30', style: 'photo'}, 'maya_portrait');
  assert.deepEqual(JSON.parse(JSON.stringify(body)), {name: 'maya_portrait', trigger: 'mayaxp', source: 'prompt', prompt: 'a robot', count: 30, subject: 'person', style: 'photo', lora_id: A});
  assert.equal(F.buildBody({...it, kind: 'style'}, {prompt: 'x', count: 30}, 'n').subject, 'character');
  assert.ok(F.countProblem('3') && F.countProblem('101') && F.countProblem('') && !F.countProblem('30'));
});

test('a late job answer for another job or LoRA is dropped', async () => {
  const B = boot();
  await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  assert.match(text(B), /2 made/);
  // The page polls: hold the answer, then answer with another job's data.
  B.screen.dispose();
  const B2 = boot();
  await open(B2, job('generating', {made: 2, approved: true, busy: 2}));
  await new Promise(r => setTimeout(r, 3100)); await settle();
  const poll = pending(B2.calls, `/api/dataset-builder/jobs/${JOB}`)[0];
  assert.ok(poll);
  answer(poll, job('generating', {made: 5, approved: true, busy: 5, id: JOB2}));
  await settle();
  assert.match(text(B2), /2 made/); assert.doesNotMatch(text(B2), /5 made/);
  await new Promise(r => setTimeout(r, 3100)); await settle();
  answer(pending(B2.calls, `/api/dataset-builder/jobs/${JOB}`)[0], job('generating', {made: 5, approved: true, busy: 5, lora: B_}));
  await settle();
  assert.doesNotMatch(text(B2), /5 made/);
});

test('an answer for LoRA A that arrives after LoRA B opens writes nothing into B', async () => {
  const B = boot();
  await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  await new Promise(r => setTimeout(r, 3100)); await settle();
  const late = pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0];
  await open(B, job('trial_review', {made: 3, approved: false, count: 6, id: JOB2, lora: B_}), B_);
  answer(late, job('generating', {made: 5, approved: true, busy: 5}));
  await settle();
  assert.doesNotMatch(text(B), /5 made/);
  assert.match(text(B), /Same person\?|Same character\?/);
});

test('focus stays on Pause or Resume and on the same tile after a re-render', async () => {
  const B = boot();
  await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  const pause = byFocus(B, 'pause-resume');
  assert.ok(pause); pause.focus();
  await new Promise(r => setTimeout(r, 3100)); await settle();
  answer(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0], job('generating', {made: 3, approved: true, busy: 3}));
  await settle();
  const again = byFocus(B, 'pause-resume');
  assert.ok(again && again !== pause, 'the control was drawn again');
  assert.equal(B.ctx.document.activeElement, again);
  // Same tile control after a re-render.
  const keep = byFocus(B, 'keep:1'); keep.focus();
  await new Promise(r => setTimeout(r, 3100)); await settle();
  answer(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0], job('generating', {made: 4, approved: true, busy: 4}));
  await settle();
  assert.equal(B.ctx.document.activeElement, byFocus(B, 'keep:1'));
});

test('after failed polls the old progress is marked as old', async () => {
  const B = boot();
  await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  assert.doesNotMatch(text(B), /may be old/);
  for (let i = 0; i < 3; i++) {
    await new Promise(r => setTimeout(r, i ? 3100 : 3100)); await settle();
    const c = pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0];
    if (c) { c.done = true; c.reject(new Error('offline')); }
    await settle();
    if (i == 0) assert.doesNotMatch(text(B), /Making 12/);
  }
  const was = Date.now; Date.now = () => was() + 20000;
  try { await new Promise(r => setTimeout(r, 3100)); await settle(); const c = pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0]; if (c) { c.done = true; c.reject(new Error('offline')); } await settle(); } finally { Date.now = was; }
  assert.match(text(B), /may be old/);
  assert.match(text(B), /Trying again/);
});

test('a failed first read shows an error and Try again, never an empty stage', async () => {
  const B = boot();
  const j = job('generating', {made: 2, approved: true, busy: 2});
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: summary(j)}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  const c = pending(B.calls, '/api/dataset-builder/jobs/')[0]; c.done = true; c.reject(new Error('Offline'));
  await settle();
  assert.match(text(B), /did not load/); assert.match(text(B), /Offline/);
  assert.ok(byFocus(B, 'retry'));
});

test('a 409 on Resume shows the server text', async () => {
  const B = boot();
  await open(B, job('paused', {made: 2, approved: true}));
  byFocus(B, 'pause-resume').click();
  await settle();
  const c = pending(B.calls, `/api/dataset-builder/jobs/${JOB}/resume`)[0];
  assert.ok(c); c.done = true; c.reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it before making changes.'})));
  await settle(); await settle();
  for (const c of B.calls.filter(c => c.url === '/api/dataset-builder/jobs' && c.method === 'GET' && !c.done)) answer(c, []);
  await settle();
  assert.match(text(B), /Only one LoRA makes images/);
});

test('the trial check says which image it checks and a ~ time left with its basis', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const checking = check => job('checking', {made: 3, approved: false, extra: {check}});
  const first = F.checkEta(checking({done: 0, total: 3}));
  assert.equal(first.done, 0); assert.equal(first.total, 3);
  assert.match(first.text, /^~/); assert.match(first.basis, /typical 1 min per image on a pod CPU/);
  const measured = F.checkEta(checking({done: 2, total: 3, seconds_per_image: 300}));
  assert.equal(measured.text, '~5 min'); assert.match(measured.basis, /checked so far/);
  // A malformed or missing count shows no time, never NaN or 0.
  for (const check of [undefined, null, [], {done: '1', total: 3}, {done: 1}, {done: 0, total: 0}, {done: -1, total: 3}]) assert.equal(F.checkEta(checking(check)), null);
  assert.equal(F.checkEta(job('generating', {made: 2, approved: false, extra: {check: {done: 0, total: 3}}})), null);
  assert.equal(F.checkEta(checking({done: 3, total: 3})).text, '');
  // A redo of trial images makes them again, then checks them again.
  const redo = F.trialRedoEta(3, F.newPace(), checking({done: 3, total: 3, seconds_per_image: 300}));
  assert.equal(redo.text, '~27 min'); assert.match(redo.basis, /typical 4 min.*for the check/);
});

test('the checking trial shows "Checking N of M" and the check time left', async () => {
  const B = boot();
  await open(B, job('checking', {made: 3, approved: false, extra: {check: {done: 1, total: 3, seconds_per_image: 360}}}));
  assert.match(text(B), /Checking 2 of 3/);
  assert.match(text(B), /~12 min left/);
});

test('a flagged trial image keeps its colour; only an image you left out is greyed', async () => {
  const B = boot();
  const j = job('trial_review', {made: 3, approved: false, accepted: [0, 1]});
  // The check never unticks: "different" stays kept with a strong note, and you decide.
  Object.assign(j.items[0], {review: {identity: 'different', issues: []}, warnings: ['Identity different: compare with the reference before keeping.']});
  j.items[1].warnings = ['extra person in the background'];
  j.items[2].user_reviewed = true;
  await open(B, j);
  const tile = i => find(B, n => n.getAttribute && n.getAttribute('data-slot') === String(i) && n.className.includes('lw-tile'));
  assert.deepEqual([0, 1, 2].map(i => tile(i).className.includes('is-out')), [false, false, true]);
  assert.match(tile(0).textContent, /May be someone else/);
  assert.ok(tile(0).find(n => n.className === 'tk warn'), 'the kept image shows the warning mark, not the tick');
  assert.match(tile(1).textContent, /A note from the check/);
  // In the final review it counts as one to look at; after you keep it yourself, the note goes away.
  const B2 = boot(); const r = job('review', {made: 3, approved: true});
  Object.assign(r.items[0], {review: {identity: 'different', issues: []}, warnings: ['Identity different: x']});
  await open(B2, r);
  assert.match(text(B2), /1 to look at/); assert.match(text(B2), /Save 3 images/);
  const B3 = boot(); r.items[0].user_reviewed = true; await open(B3, r);
  assert.doesNotMatch(text(B3), /May be someone else|to look at/);
});

test('a check with no usable count shows no time; the Redo tip names the check time', async () => {
  const B = boot();
  await open(B, job('checking', {made: 2, approved: false, extra: {check: 'broken'}}));
  assert.doesNotMatch(text(B), /left/);
  const B2 = boot();
  await open(B2, job('trial_review', {made: 3, approved: false}), A);
  assert.match(text(B2), /Redo is an estimate from .* for the check/);
});
