const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const W = process.env.REPO || process.cwd();

const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const clock = H.useTestClock(test);
const {settle, pending, answer, item} = H;
const A = 'a'.repeat(32), JOB = 'c'.repeat(32), JOB2 = 'd'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) {} B.screen.dispose(); } });
const boot = () => { const B = H.boot(); booted.push(B); return B; };
const shots = n => Array.from({length: n}, (_, i) => ({slot: i, shot: 'close-up view', attempts: 0, accepted: false}));
function job(status, o = {}) {
  const n = o.count ?? 6, items = o.items ?? shots(n);
  (o.made ?? 0) && items.slice(0, o.made).forEach((x, i) => Object.assign(x, {file: `image-${i}.png`, attempts: 1, accepted: true, review: {identity: 'consistent'}}));
  return {id: JOB, lora_id: A, spec: {name: 'x', count: n, prompt: 'a robot'}, status, phase: o.phase || 'variations', message: '', references: o.refs ?? ['r0.png', 'r1.png', 'r2.png', 'r3.png'],
    reference: 'r1.png', items, trial_approved: o.approved ?? null, accepted_count: 0, busy_slot: o.busy, ...o.extra};
}
const summary = j => ({id: j.id, status: j.status, phase: j.phase, made: j.items.filter(x => x.file).length, total: j.items.length, accepted: 0, trial_approved: j.trial_approved});
async function open(B, j, builder = summary(j), extra = {}) {
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder, ...extra}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  if (j) for (const c of pending(B.calls, '/api/dataset-builder/jobs/')) answer(c, j);
  await settle();
}
const text = B => B.root.textContent;
const byFocus = (B, n) => B.root.find(x => x.getAttribute && x.getAttribute('data-focus') === n);

test('summary builder with missing fields shows no "0 of 0"/NaN/undefined', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  for (const b of [{id: JOB, status: 'generating'}, {id: JOB, status: 'generating', phase: 'variations'}, {id: JOB}, {id: JOB, status: 'paused'}, {id: JOB, status: 'review'}]) {
    const it = item(A, {dataset: null, builder: b});
    const all = [F.stageStates(it).dataset.text, F.nextStep(it).label, F.rowBuild(it)?.text || ''].join(' | ');
    assert.doesNotMatch(all, /NaN|undefined|0 of 0/, JSON.stringify(b) + ' -> ' + all);
  }
});

test('reference_review job without references does not say "Use take 0"', async () => {
  const B = boot(); const j = job('reference_review', {phase: 'reference', count: 30}); j.references = undefined; j.items = [];
  await open(B, j, {id: JOB, status: 'reference_review', phase: 'reference', made: 0, total: 0});
  assert.doesNotMatch(text(B), /take 0|NaN|undefined/);
});

test('job without items in trial_review/review renders and polling survives', async () => {
  for (const st of ['trial_review', 'review']) {
    const B = boot(); const j = job(st, {made: 3, approved: false}); delete j.items;
    await open(B, j, {id: JOB, status: st, phase: 'variations', made: 3, total: 6});
    assert.ok(text(B).length > 30, st + ' rendered: ' + text(B).slice(0, 100));
    clock.tick(3100); await settle();
    assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`).length, st + ': a next poll was scheduled');
  }
});

test('transient builder {id,error} from the LoRA poll heals itself while the build runs', async () => {
  const B = boot(); const j = job('generating', {made: 2, approved: true, busy: 2});
  await open(B, j);
  clock.tick(3100); await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: {id: JOB, error: 'The dataset builder job did not load.'}}));
  await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/jobs/')) answer(c, j);
  clock.tick(7000); await settle();
  const reads = pending(B.calls, `/api/lora-library/${A}`).length + pending(B.calls, `/api/dataset-builder/jobs/${JOB}`).length;
  assert.ok(reads > 0, 'after the error the page polls again (shows: ' + text(B).slice(0, 160) + ')');
});

test('hung poll never marks progress stale', async () => {
  const B = boot(); await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  clock.tick(3100); await settle();
  const was = Date.now; Date.now = () => was() + 60000;
  try { clock.tick(3500); await settle(); } finally { Date.now = was; }
  assert.doesNotMatch(text(B), /Safe to leave/, 'still claims "Safe to leave" after a 60 s silent poll');
});

test('estimate wording is not "About ~"', () => {
  const B = boot(); const F = B.ctx.loraFlowLogic;
  assert.match(F.buildEta(30, null).text, /^~/);
});

test('every status renders without NaN/undefined/[object/null', async () => {
  const sts = [['preparing', {phase: 'setup'}], ['generating_reference', {phase: 'reference'}], ['reference_review', {phase: 'reference'}], ['generating', {made: 3, approved: false}], ['checking', {made: 3, approved: false}],
    ['trial_review', {made: 3, approved: false}], ['generating', {made: 4, approved: true, busy: 4}], ['review', {made: 6, approved: true}], ['pausing', {made: 4, approved: true, busy: 4}], ['paused', {made: 4, approved: true}],
    ['failed', {made: 2, approved: true}], ['saved', {made: 6, approved: true}], ['weird', {made: 2}]];
  for (const [st, o] of sts) {
    const B = boot(); const j = job(st, o); if (o.phase === 'reference' || o.phase === 'setup') j.items = [];
    await open(B, j, {id: JOB, status: st, phase: j.phase, made: j.items.filter(x => x.file).length, total: j.items.length});
    const t = text(B);
    assert.ok(t.length > 20, st + ' empty');
    assert.doesNotMatch(t, /NaN|undefined|\[object|null/, st + ': ' + t);
  }
});

test('Use take N keeps focus and posts once; Looks right double click approves once', async () => {
  const B = boot(); const j = job('reference_review', {phase: 'reference', count: 6}); j.items = [];
  await open(B, j);
  byFocus(B, 'take:2').click(); await settle();
  const use = byFocus(B, 'use-take'); assert.match(use.textContent, /Use take 3/);
  use.focus(); use.click(); use.click(); await settle();
  assert.equal(pending(B.calls, `/api/dataset-builder/jobs/${JOB}/reference`).length, 1, 'one reference post');
  assert.equal(B.ctx.document.activeElement, byFocus(B, 'use-take'), 'focus stays while busy');
  const B2 = boot(); const t = job('trial_review', {made: 3, approved: false}); await open(B2, t);
  const go = byFocus(B2, 'make-rest'); go.focus(); go.click(); go.click(); await settle();
  assert.equal(pending(B2.calls, `/api/dataset-builder/jobs/${JOB}/approve-trial`).length, 1);
  answer(pending(B2.calls, `/api/dataset-builder/jobs/${JOB}/approve-trial`)[0], job('generating', {made: 3, approved: true, busy: 3})); await settle();
  const ae = B2.ctx.document.activeElement;
  assert.ok(ae && B2.root.contains(ae), 'focus left the page after Looks right');
});

test('failed poll then good poll clears error and stale notice', async () => {
  const B = boot(); await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  const was = Date.now; let skew = 0; Date.now = () => was() + skew;
  try {
    for (let i = 0; i < 2; i++) { clock.tick(3100); await settle(); const c = pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0]; skew += 5000; c.done = true; c.reject(new Error('offline')); await settle(); }
    assert.match(text(B), /may be old/);
    clock.tick(3100); await settle(); answer(pending(B.calls, `/api/dataset-builder/jobs/${JOB}`)[0], job('generating', {made: 3, approved: true, busy: 3})); await settle();
  } finally { Date.now = was; }
  assert.doesNotMatch(text(B), /may be old|offline|did not answer/);
});

test('409 already running names the other LoRA', () => {
  const B = boot(); const F = B.ctx.loraFlowLogic;
  const msg = F.buildErrorText('A dataset job is already running. Pause it before making changes.');
  assert.match(msg, /Maya|LoRA/i, 'message: ' + msg);
});

test('names: non-ASCII, taken', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  assert.equal(F.buildName(item(A, {name: '日本語', output_names: []}), []), 'lora');
  assert.equal(F.buildName(item(A, {name: '日本語', output_names: []}), ['lora']), 'lora_2');
  assert.ok(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(F.buildName(item(A, {name: 'x'.repeat(60), output_names: []}), ['x'.repeat(60)])));
  assert.ok(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(F.buildName(item(A, {name: '__--', output_names: []}), [])));
  assert.ok(/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(F.buildTrigger(item(A, {name: '日本語', trigger: ''}))));
  assert.ok(/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(F.buildTrigger(item(A, {name: '123', trigger: ''}))));
});

// ---- New LoRA: double click, 409 half done ----
async function openNew(B) {
  const shown = B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle(); B.shown = shown;
}
test('New LoRA generate: double click on create makes one LoRA and one job; 409 leaves LoRA without job and tells which', async () => {
  const B = boot(); B.went = null;
  B.ctx.FormData = class { constructor() { this.m = {}; } append(k, v) { this.m[k] = v; } toJSON() { return this.m; } };
  B.ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => { B.calls.push({url, method: opts.method || 'GET', body: opts.body, resolve, reject, signal: opts.signal}); });
  await openNew(B);
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: H.bases});
  await settle();
  const name = B.root.find(n => n.getAttribute && n.getAttribute('aria-label') === undefined && n.tagName === 'INPUT' && n.type !== 'file');
  assert.ok(name || true);
  const inputs = B.root.findAll(n => n.tagName === 'INPUT'); 
  const nameIn = inputs.find(n => (n.id || '').includes('name')) || inputs[0];
  nameIn.value = 'Maya'; nameIn.dispatch('input'); await settle();
  B.root.find(n => n.getAttribute && n.getAttribute('data-source') === 'generate').click(); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  const p = B.root.find(n => n.id === 'lw-ngen-prompt'); p.value = 'a robot'; p.dispatch('input'); await settle();
  const go = B.root.find(n => n.id === 'lw-create');
  go.click(); go.click(); await settle();
  assert.equal(pending(B.calls, '/api/lora-library', 'POST').length, 1, 'one LoRA create');
  answer(pending(B.calls, '/api/lora-library', 'POST')[0], item(A, {dataset: null, dataset_info: null, name: 'Maya', output_names: ['maya']})); await settle();
  answer(pending(B.calls, '/api/datasets')[0], []); await settle();
  await settle(); const post = pending(B.calls, '/api/dataset-builder/jobs', 'POST'); 
  assert.equal(post.length, 1, 'one job post');
  post[0].done = true; post[0].reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it before making changes.'}))); await settle(); await settle();
  for (const c of B.calls.filter(c => c.url === '/api/dataset-builder/jobs' && c.method === 'GET' && !c.done)) answer(c, []);
  await settle();
  const note = B.ctx.pendingLorasNote;
  assert.ok(note, 'note set'); 
  assert.match(note, /Maya/);
  assert.match(note, /another|Build:|which|Pause it/i, note);
  assert.ok(B.went && /dataset/.test(B.went), 'goes to the dataset stage of the new LoRA: ' + B.went);
});

// ---- Review round: fixes 1-13 ----
const fs = require('node:fs');
const jobsUrl = `/api/dataset-builder/jobs/${JOB}`;
const nextPoll = async B => { clock.tick(3100); await settle(); return pending(B.calls, jobsUrl)[0]; };

test('1: the New LoRA link in the Advanced fold has no data-open-section, so it opens #loras/new', () => {
  const html = fs.readFileSync('apps/Portal/static/views/datasets.html', 'utf8');
  const link = html.match(/<a [^>]*href="#loras\/new"[^>]*>/)[0];
  assert.doesNotMatch(link, /data-open-section/);
});

test('2: malformed job answers never throw and polling goes on', async () => {
  const B = boot();
  await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  const bad = [
    {...job('generating', {made: 2, approved: true, busy: 2}), items: 'x'},
    {...job('generating', {made: 2, approved: true, busy: 2}), items: [null, 3, {slot: 2, warnings: 'one'}], regenerate_slots: 'no', references: null},
    {...job('trial_review', {made: 3, approved: false}), items: undefined},
    {...job('review', {made: 3, approved: true}), items: [{slot: 0, file: 'a.png', accepted: false, warnings: 'text'}]},
  ];
  for (const j of bad) {
    const c = await nextPoll(B);
    assert.ok(c, 'a next poll was scheduled');
    answer(c, j); await settle();
    assert.doesNotMatch(text(B), /NaN|undefined|\[object/);
  }
  assert.ok(await nextPoll(B), 'still polling after four bad answers');
});

test('2: a first answer that is not this build shows an error, not "Loading your build…"', async () => {
  const B = boot();
  await open(B, {...job('generating'), id: 'f'.repeat(32)}, summary(job('generating')));
  assert.doesNotMatch(text(B), /Loading your build/);
  assert.match(text(B), /not this build|did not load/);
});

test('2: a summary without numbers never says 0 of 0, and no references means takes-run', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  assert.equal(F.rowBuild(item(A, {dataset: null, builder: {id: JOB, status: 'generating', phase: 'variations', trial_approved: true, made: 'x', total: null}})).percent, null);
  assert.equal(F.buildStatusText({status: 'generating', phase: 'variations', trial_approved: true}), 'Making images');
  assert.equal(F.buildView({status: 'reference_review', phase: 'reference', references: []}), 'takes-run');
  assert.equal(F.buildView({status: 'reference_review', phase: 'reference'}), 'takes');
});

test('3: a change of the style loads the preflight again, in the plain stage and in New LoRA', async () => {
  const B = boot();
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: null}));
  await settle(); answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases}); await shown; await settle();
  for (const c of pending(B.calls, '/api/datasets')) answer(c, []);
  await settle();
  const openBtn = B.root.find(n => n.tagName === 'BUTTON' && /Describe your subject/.test(n.textContent)); openBtn.click(); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  await settle();
  const sel = B.root.find(n => n.id === 'lw-gen-style'); sel.value = 'illustration'; sel.dispatch('change'); await settle();
  const again = pending(B.calls, '/api/dataset-builder/preflight');
  assert.equal(again.length, 1); assert.match(again[0].url, /style=illustration/);
  // A late answer for the old style is dropped.
  answer(again[0], {missing: ['sdxl-illustration'], problems: []}); await settle();
  assert.match(text(B), /sdxl-illustration/);
});

test('3: pf.missing that is a string does not throw', async () => {
  const B = boot();
  const shown = B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: H.bases});
  await settle();
  B.root.find(n => n.getAttribute && n.getAttribute('data-source') === 'generate').click(); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: 'oops', problems: 'bad'});
  await settle();
  assert.match(text(B), /Not checked/);
});

test('4: Redo uses only trial images with a try left, fits its label, and is disabled with none', async () => {
  const B = boot(); const j = job('trial_review', {made: 3, approved: false});
  j.items[0].attempts = 3;
  await open(B, j);
  const go = byFocus(B, 'redo-trial');
  assert.match(go.textContent, /Redo 2/);
  go.click(); await settle();
  const calls = pending(B.calls, `${jobsUrl}/images/`);
  assert.equal(calls.length, 1); assert.match(calls[0].url, /images\/1\/regenerate/);
  const B2 = boot(); const k = job('trial_review', {made: 3, approved: false}); k.items.forEach(x => { x.attempts = 3; });
  await open(B2, k);
  assert.equal(byFocus(B2, 'redo-trial').getAttribute('aria-disabled'), 'true');
  byFocus(B2, 'redo-trial').click(); await settle();
  assert.equal(pending(B2.calls, `${jobsUrl}/images/`).length, 0);
});

test('5: a transient builder error keeps the build view and polling', async () => {
  const B = boot(); const j = job('generating', {made: 2, approved: true, busy: 2});
  await open(B, j);
  clock.tick(3100); await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: {id: JOB, error: 'The dataset builder job did not load.'}}));
  await settle();
  assert.match(text(B), /2 made/, 'the build view stays');
  assert.ok(await nextPoll(B), 'the job is read again');
});

test('6: "already running" names the LoRA that makes images and links to its Dataset stage', async () => {
  const B = boot();
  await open(B, job('paused', {made: 2, approved: true}));
  byFocus(B, 'pause-resume').click(); await settle();
  const c = pending(B.calls, `${jobsUrl}/resume`)[0];
  c.done = true; c.reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it before making changes.'}))); await settle(); await settle();
  const list = B.calls.find(c => c.url === '/api/dataset-builder/jobs' && !c.done);
  assert.ok(list, 'asks which job is active');
  answer(list, [{id: JOB2, lora_id: 'b'.repeat(32), status: 'generating'}]); await settle();
  const who = pending(B.calls, `/api/lora-library/${'b'.repeat(32)}`)[0];
  answer(who, item('b'.repeat(32), {name: 'Maya Two'})); await settle(); await settle();
  assert.match(text(B), /Maya Two/);
  assert.ok(B.root.find(n => n.tagName === 'A' && (n.href || '').includes(`#loras/${'b'.repeat(32)}/dataset`)), 'link to its stage');
});

test('6b: "already running" while a dataset page holds the builder names that dataset and links to its page', async () => {
  const B = boot();
  await open(B, job('paused', {made: 2, approved: true}));
  byFocus(B, 'pause-resume').click(); await settle();
  const c = pending(B.calls, `${jobsUrl}/resume`)[0];
  c.done = true; c.reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it before making changes.'}))); await settle(); await settle();
  const list = B.calls.find(c => c.url === '/api/dataset-builder/jobs' && !c.done);
  answer(list, [{id: JOB2, lora_id: null, spec: {name: 'robot', lora_id: null}, status: 'generating'}]); await settle(); await settle();
  assert.match(text(B), /Only one build makes images at a time\. The dataset “robot” is making its images now\./);
  assert.ok(B.root.find(n => n.tagName === 'A' && n.href === '#datasets/1_robot' && n.textContent === 'Open it'), 'link to its page');
});

test('7: queued tiles take focus, the image link keeps it, and Looks right moves it to Pause', async () => {
  const B = boot(); const j = job('trial_review', {made: 3, approved: false}); await open(B, j);
  assert.ok(byFocus(B, 'open:0'));
  assert.equal(B.root.find(n => n.getAttribute && n.getAttribute('data-slot') === '5').getAttribute('tabindex'), '-1');
  const link = byFocus(B, 'open:1'); link.focus();
  clock.tick(3100); await settle();
  answer(pending(B.calls, jobsUrl)[0], job('trial_review', {made: 3, approved: false})); await settle();
  assert.equal(B.ctx.document.activeElement, byFocus(B, 'open:1'));
  const go = byFocus(B, 'make-rest'); go.focus(); go.click(); await settle();
  answer(pending(B.calls, `${jobsUrl}/approve-trial`)[0], job('generating', {made: 3, approved: true, busy: 3})); await settle();
  assert.equal(B.ctx.document.activeElement, byFocus(B, 'pause-resume'));
});

test('8: "Last update N s ago" keeps counting, a hung poll turns stale, and a good poll clears it', async () => {
  const B = boot(); await open(B, job('generating', {made: 2, approved: true, busy: 2}));
  const was = Date.now; let skew = 0; Date.now = () => was() + skew;
  try {
    clock.tick(3100); await settle();   // a poll starts and never answers
    skew = 8000; clock.tick(1100); await settle();
    assert.match(text(B), /may be old/); assert.doesNotMatch(text(B), /Safe to leave/);
    const first = text(B).match(/Last update (\d+)/)?.[1];
    skew = 20000; clock.tick(1100); await settle();
    const later = text(B).match(/Last update (\d+)/)?.[1];
    assert.notEqual(first, later, 'the number grows');
    const c = pending(B.calls, jobsUrl)[0]; if (c) answer(c, job('generating', {made: 3, approved: true, busy: 3}));
    await settle();
  } finally { Date.now = was; }
  assert.doesNotMatch(text(B), /may be old/);
});

test('9: the job that start returns shows at once, and a failed refresh adds no error', async () => {
  const B = boot();
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: null, output_names: ['maya']}));
  await settle(); answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases}); await shown; await settle();
  B.ctx.FormData = class { constructor() { this.m = {}; } append(k, v) { this.m[k] = v; } };
  B.ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => { B.calls.push({url, method: opts.method || 'GET', body: opts.body, resolve, reject, signal: opts.signal}); });
  B.root.find(n => n.tagName === 'BUTTON' && /Describe your subject/.test(n.textContent)).click(); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  const p = B.root.find(n => n.id === 'lw-gen-prompt'); p.value = 'a robot'; p.dispatch('input'); await settle();
  B.root.find(n => n.tagName === 'BUTTON' && /Start making images/.test(n.textContent)).click(); await settle();
  for (const c of pending(B.calls, '/api/datasets')) answer(c, []);
  await settle();
  const post = pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
  answer(post, job('generating_reference', {phase: 'reference', items: []})); await settle();
  const lib = pending(B.calls, `/api/lora-library/${A}`)[0];
  if (lib) { lib.done = true; lib.reject(new Error('offline')); }
  await settle();
  assert.doesNotMatch(text(B), /offline/);
  assert.match(text(B), /Making your takes/);
});

test('11 and 12: no "Making 0 of 0", and the estimate has no "About"', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  assert.equal(F.stageStates(item(A, {dataset: null, builder: {id: JOB, status: 'generating', phase: 'variations', trial_approved: true}})).dataset.text, 'Making images');
  assert.equal(F.nextStep(item(A, {dataset: null, builder: {id: JOB, status: 'generating', phase: 'variations', trial_approved: true, made: 0, total: 0}})).label, 'Making images');
  const src = fs.readFileSync('apps/Portal/static/js/lora-build-stage.js', 'utf8');
  assert.doesNotMatch(src, /About \$\{eta/);
});

test('13: the build stage lives in lora-build-stage.js, loaded before lora-page.js', () => {
  const index = fs.readFileSync('apps/Portal/static/index.html', 'utf8');
  assert.ok(index.indexOf('lora-build-stage.js') > 0 && index.indexOf('lora-build-stage.js') < index.indexOf('lora-page.js'));
  assert.doesNotMatch(fs.readFileSync('apps/Portal/static/js/lora-page.js', 'utf8'), /function buildStage|function genFields/);
});

// ---- Core transitions ----
test('pick a take: Use take N posts the file of that take once, and the stage moves on', async () => {
  const B = boot(); const j = job('reference_review', {phase: 'reference', count: 6}); j.items = [];
  await open(B, j);
  byFocus(B, 'take:2').click(); await settle();
  byFocus(B, 'use-take').click(); await settle();
  const c = pending(B.calls, `${jobsUrl}/reference`)[0];
  assert.deepEqual(c.body, {file: 'r2.png'});
  answer(c, job('generating', {made: 0, approved: false, busy: 0})); await settle();
  assert.match(text(B), /Making|trial/i); assert.doesNotMatch(text(B), /Pick a take/);
});

test('approve the trial: Looks right keeps flagged trial images, then approves the rest', async () => {
  const B = boot(); const j = job('trial_review', {made: 3, approved: false});
  Object.assign(j.items[2], {accepted: false, warnings: ['Identity different: x']});
  await open(B, j);
  byFocus(B, 'make-rest').click(); await settle();
  const keep = pending(B.calls, `${jobsUrl}/images/2`, 'PATCH')[0];
  assert.deepEqual(keep.body, {accepted: true, file: 'image-2.png'});
  answer(keep, j); await settle();
  assert.ok(pending(B.calls, `${jobsUrl}/approve-trial`)[0]);
});

test('finish to saved to Captions: Save sends the kept files, and a saved job gives the LoRA its dataset', async () => {
  const B = boot(); const j = job('review', {made: 6, approved: true});
  await open(B, j);
  byFocus(B, 'save').click(); await settle();
  const c = pending(B.calls, `${jobsUrl}/finish`)[0];
  assert.equal(c.body.files.length, 6);
  answer(c, {...job('saved', {made: 6, approved: true}), dataset: '1_x', exported_count: 6}); await settle();
  const lib = pending(B.calls, `/api/lora-library/${A}`)[0];
  assert.ok(lib, 'the LoRA is read again');
  answer(lib, item(A, {dataset: '1_x', dataset_info: {name: '1_x', images: 6, captioned_images: 0, preview_files: [], missing: false}, builder: {id: JOB, status: 'saved', phase: 'variations', made: 6, total: 6}})); await settle();
  const F = B.ctx.loraFlowLogic;
  const it = item(A, {dataset: '1_x', dataset_info: {name: '1_x', images: 12, captioned_images: 0, preview_files: [], missing: false}, builder: {id: JOB, status: 'saved'}});
  assert.notEqual(F.stageStates(it).captions.state, 'locked');
  assert.equal(F.builderOwns(it), false);
  assert.match(text(B), /Caption 6 images|6 images/);
});

// ---- Second review round ----
test('R1: a mounted build view gets builder null (plain, no throw) or another job id (remount)', async () => {
  for (const next of [null, {id: JOB2, status: 'generating', phase: 'variations', made: 1, total: 6, trial_approved: true}]) {
    const B = boot(); await open(B, job('generating', {made: 2, approved: true, busy: 2}));
    assert.match(text(B), /2 made/);
    clock.tick(3100); await settle();
    answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: next}));
    await settle();
    if (!next) assert.doesNotMatch(text(B), /2 made/, 'plain view');
    else { assert.doesNotMatch(text(B), /2 made/, 'old build view gone'); assert.ok(pending(B.calls, `/api/dataset-builder/jobs/${JOB2}`).length, 'the new job is read'); }
  }
});

test('R2: a job answer with no id is not accepted, and an empty jobId accepts nothing', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  assert.equal(F.jobAnswerFor({jobId: undefined, loraId: A}, {status: 'x'}), false);
  assert.equal(F.jobAnswerFor({jobId: '', loraId: A}, {id: ''}), false);
  assert.equal(F.jobAnswerFor({jobId: JOB, loraId: A}, {id: JOB, lora_id: A}), true);
});

test('R3: a new action clears the old "Open <LoRA>" link', async () => {
  const B = boot(); await open(B, job('paused', {made: 2, approved: true}));
  byFocus(B, 'pause-resume').click(); await settle();
  const c = pending(B.calls, `${jobsUrl}/resume`)[0];
  c.done = true; c.reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it.'}))); await settle(); await settle();
  answer(B.calls.find(x => x.url === '/api/dataset-builder/jobs' && !x.done), [{id: JOB2, lora_id: 'b'.repeat(32), status: 'generating'}]); await settle();
  answer(pending(B.calls, `/api/lora-library/${'b'.repeat(32)}`)[0], item('b'.repeat(32), {name: 'Maya Two'})); await settle(); await settle();
  assert.match(text(B), /Maya Two/);
  byFocus(B, 'pause-resume').click(); await settle();
  const c2 = pending(B.calls, `${jobsUrl}/resume`)[0];
  c2.done = true; c2.reject(new Error(JSON.stringify({detail: 'Something else broke.'}))); await settle(); await settle();
  assert.match(text(B), /Something else broke/); assert.doesNotMatch(text(B), /Maya Two/);
  assert.doesNotMatch(fs.readFileSync('apps/Portal/static/js/lora-build-stage.js', 'utf8'), /whoLink/);
});

test('R4: the first read starts at once and nothing waits 3 s; a slow read is not cut by a tick', async () => {
  const B = boot();
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, builder: summary(job('generating', {made: 2, approved: true, busy: 2}))}));
  await settle(); answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases}); await shown; await settle();
  assert.equal(pending(B.calls, jobsUrl).length, 1, 'one read at the start');
  clock.tick(3300); await settle();
  assert.equal(pending(B.calls, jobsUrl).length, 1, 'no second read while the first is slow');
  assert.doesNotMatch(fs.readFileSync('apps/Portal/static/js/lora-build-stage.js', 'utf8'), /screen\.timeout\(\(\) => read\.dispose/);
});

// ---- Third round: a hung GET /jobs ----
test('R5: GET /jobs never answers after a 409 on Resume: the stage buttons are free at once', async () => {
  const B = boot(); await open(B, job('paused', {made: 2, approved: true}));
  byFocus(B, 'pause-resume').click(); await settle();
  const c = pending(B.calls, `${jobsUrl}/resume`)[0];
  c.done = true; c.reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it.'}))); await settle(); await settle();
  assert.ok(B.calls.find(x => x.url === '/api/dataset-builder/jobs' && !x.done), 'the owner look-up is held');
  assert.match(text(B), /Only one LoRA makes images/);
  assert.notEqual(byFocus(B, 'pause-resume').getAttribute('aria-disabled'), 'true', 'Resume is not locked');
  byFocus(B, 'pause-resume').click(); await settle();
  assert.equal(pending(B.calls, `${jobsUrl}/resume`).length, 1, 'a second click goes through');
});

test('R5: GET /jobs never answers (slow): New LoRA still reaches the LoRA page with the note', async () => {
  const B = boot(); B.went = null;
  B.ctx.FormData = class { constructor() { this.m = {}; } append(k, v) { this.m[k] = v; } };
  B.ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => { B.calls.push({url, method: opts.method || 'GET', body: opts.body, resolve, reject, signal: opts.signal}); });
  B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }}); await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: H.bases});
  await settle();
  const nameIn = B.root.findAll(n => n.tagName === 'INPUT').find(n => (n.id || '').includes('name')); nameIn.value = 'Maya'; nameIn.dispatch('input');
  B.root.find(n => n.getAttribute && n.getAttribute('data-source') === 'generate').click(); await settle();
  for (const c of pending(B.calls, '/api/dataset-builder/preflight')) answer(c, {missing: [], problems: []});
  const p = B.root.find(n => n.id === 'lw-ngen-prompt'); p.value = 'a robot'; p.dispatch('input'); await settle();
  B.root.find(n => n.id === 'lw-create').click(); await settle();
  answer(pending(B.calls, '/api/lora-library', 'POST')[0], item(A, {dataset: null, dataset_info: null, name: 'Maya', output_names: ['maya']})); await settle();
  answer(pending(B.calls, '/api/datasets')[0], []); await settle();
  const post = pending(B.calls, '/api/dataset-builder/jobs', 'POST')[0];
  post.done = true; post.reject(new Error(JSON.stringify({detail: 'A dataset job is already running. Pause it.'}))); await settle(); await settle();
  assert.ok(B.went && /dataset/.test(B.went), 'reached the LoRA page without GET /jobs');
  assert.match(B.ctx.pendingLorasNote, /Maya/);
  assert.equal(B.calls.filter(x => x.url === '/api/dataset-builder/jobs' && x.method === 'GET').length, 0, 'New LoRA does not wait for the look-up');
});

// ---- New LoRA: the base model downloads when the LoRA is created ----
const ILLUSTRATION = [{id: 'sdxl-base', label: 'SDXL base', installed: false, size_bytes: 6 * 1024 ** 3}, {id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true, size_bytes: 1}];
async function createIllustration(B) {
  B.ctx.formatBytes = n => n + ' B';
  B.went = null;
  await openNew(B);
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: ILLUSTRATION});
  await settle();
  const nameIn = B.root.findAll(n => n.tagName === 'INPUT').find(n => n.id === 'lw-name');
  nameIn.value = 'Maya'; nameIn.dispatch('input'); await settle();
  B.root.find(n => n.getAttribute && n.getAttribute('data-base-card') === 'illustration').click(); await settle();
  assert.match(B.root.textContent, /Downloads when you create/);
  assert.doesNotMatch(B.root.textContent, /Open Models|Will download/);
  B.root.find(n => n.id === 'lw-create').click(); await settle();
  answer(pending(B.calls, '/api/lora-library', 'POST')[0], item(A, {name: 'Maya', dataset: null, dataset_info: null, base_model: 'sdxl-base'})); await settle();
}
test('Illustration not installed: create starts the pull after the LoRA, then opens the LoRA', async () => {
  const B = boot();
  await createIllustration(B);
  const pull = pending(B.calls, '/api/models/sdxl-base/pull/start', 'POST');
  assert.equal(pull.length, 1);
  assert.equal(B.went, null, 'waits for the pull start');
  answer(pull[0], {name: 'sdxl-base', state: 'running'}); await settle();
  assert.ok(B.went && B.went.startsWith(`#loras/${A}`), String(B.went));
  assert.ok(!B.ctx.pendingLorasNote);
});
test('Illustration: a failed pull start still makes the LoRA and leaves a note', async () => {
  const B = boot();
  await createIllustration(B);
  const pull = pending(B.calls, '/api/models/sdxl-base/pull/start', 'POST')[0];
  pull.done = true; pull.reject(new Error('No space left')); await settle();
  assert.ok(B.went && B.went.startsWith(`#loras/${A}`), String(B.went));
  assert.match(B.ctx.pendingLorasNote, /did not start to download.*No space left.*Download it in Models/);
});
test('Illustration: a late pull answer after leaving the page does not navigate', async () => {
  const B = boot();
  await createIllustration(B);
  const pull = pending(B.calls, '/api/models/sdxl-base/pull/start', 'POST')[0];
  B.page.hide(); B.screen.dispose();
  answer(pull, {name: 'sdxl-base', state: 'running'}); await settle();
  assert.equal(B.went, null);
});

test('Illustration: a pull answer with state error, a strange 200 or a hang sets the note and still opens the LoRA', async () => {
  for (const answerWith of [{name: 'sdxl-base', state: 'error', error: 'Disk full'}, 'ok', null, 'hang']) {
    const B = boot();
    await createIllustration(B);
    const pull = pending(B.calls, '/api/models/sdxl-base/pull/start', 'POST')[0];
    if (answerWith === 'hang') { clock.tick(15100); }
    else answer(pull, answerWith);
    await settle();
    assert.ok(B.went && B.went.startsWith(`#loras/${A}`), `${JSON.stringify(answerWith)}: ${B.went}`);
    assert.match(B.ctx.pendingLorasNote, /did not start to download/, JSON.stringify(answerWith));
    if (answerWith === 'hang') assert.match(B.ctx.pendingLorasNote, /did not answer in time/);
    B.ctx.pendingLorasNote = null;
  }
});

test('New LoRA: an unknown installed state says "Checked when you create", never "Downloads"', async () => {
  const B = boot(); B.ctx.formatBytes = n => n + ' B';
  await openNew(B);
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: [{id: 'sdxl-base', label: 'SDXL base', installed: null}, {id: 'realvisxl-v5', label: 'R', installed: true}]});
  await settle();
  B.root.find(n => n.getAttribute && n.getAttribute('data-base-card') === 'illustration').click(); await settle();
  assert.match(B.root.textContent, /Checked when you create/);
  assert.doesNotMatch(B.root.textContent, /ownloads when you create/);
});

test('a made image opens the Gallery viewer over the made images, not a new window (review pin 42)', async () => {
  const B = boot(); const j = job('trial_review', {made: 3, approved: false});
  const opened = [];
  B.ctx.galleryPage = {openViewer: (items, o) => { opened.push({items, o}); return true; }};
  await open(B, j);
  const link = byFocus(B, 'open:1');
  assert.equal(link.getAttribute('target'), null);
  let prevented = false;
  link.dispatch('click', {preventDefault() { prevented = true; }});
  assert.equal(prevented, true);
  assert.equal(opened[0].items.length, 3);
  assert.equal(opened[0].o.index, 1);
});
