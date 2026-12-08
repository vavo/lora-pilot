const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = path => fs.readFileSync(`apps/Portal/static/${path}`, 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

const window = {};
vm.runInNewContext(file('js/lora-flow-logic.js'), {window});
const L = window.loraFlowLogic;
const id = 'a'.repeat(32);
const full = {images: 12, captioned_images: 12, preview_files: ['a.png'], missing: false, name: '1_ds'};
const item = (extra = {}) => ({id, name: 'Maya', source: 'trained', status: 'empty', family: 'sdxl', base_model: 'realvisxl-v5', trigger: 'mayaxp',
  dataset: '1_ds', dataset_info: full, output_names: ['maya'], runs: [], run_count: 0, checkpoint: null, checkpoint_count: 0, latest_run: null, test: null, ...extra});
const state = (it, stage) => plain(L.stageStates(it)[stage]);
const checkpoint = (extra = {}) => ({run_id: 'r', name: 'maya-000008.safetensors', file: 'ControlPilot/r/maya-000008.safetensors', ...extra});

test('routes: list, new, a LoRA and its stages; anything else is the list', () => {
  assert.deepEqual(plain(L.parseRoute('#loras')), {view: 'list'});
  assert.deepEqual(plain(L.parseRoute('')), {view: 'list'});
  assert.deepEqual(plain(L.parseRoute('#loras/new')), {view: 'new'});
  assert.deepEqual(plain(L.parseRoute(`#loras/${id}`)), {view: 'item', id, stage: null});
  for (const stage of ['dataset', 'captions', 'train', 'test']) assert.deepEqual(plain(L.parseRoute(`#loras/${id}/${stage}`)), {view: 'item', id, stage});
  assert.deepEqual(plain(L.parseRoute(`#loras/${id}/runs`)), {view: 'list'});
  assert.deepEqual(plain(L.parseRoute('#loras/nope')), {view: 'list'});
  assert.deepEqual(plain(L.parseRoute(`#loras/${id}/test/extra`)), {view: 'list'});
  assert.deepEqual(plain(L.parseRoute('#datasets')), {view: 'list'});
  assert.equal(L.routeHash(id, 'train'), `#loras/${id}/train`);
});

test('dataset stage: none, missing, empty, and with images', () => {
  assert.deepEqual(state(item({dataset: null, dataset_info: null}), 'dataset'), {state: 'current', text: 'No dataset yet'});
  assert.equal(state(item({dataset_info: {...full, missing: true, images: 0}}), 'dataset').state, 'warn');
  assert.equal(state(item({dataset_info: {...full, images: 0, captioned_images: 0}}), 'dataset').text, 'No images in it');
  assert.deepEqual(state(item(), 'dataset'), {state: 'done', text: '12 images'});
  assert.equal(state(item({dataset_info: {...full, images: 1, captioned_images: 1}}), 'dataset').text, '1 image');
});

test('captions stage: locked, ready, partly done, done', () => {
  const none = item({dataset: null, dataset_info: null});
  assert.equal(state(none, 'captions').state, 'locked');
  assert.equal(state(none, 'captions').reason, 'Add a dataset with images first.');
  assert.deepEqual(state(item({dataset_info: {...full, captioned_images: 0}}), 'captions'), {state: 'current', text: 'Ready to caption'});
  assert.deepEqual(state(item({dataset_info: {...full, captioned_images: 11}}), 'captions'), {state: 'warn', text: '1 without a caption'});
  assert.deepEqual(state(item(), 'captions'), {state: 'done', text: '12 captioned'});
});

test('the Captions done rule: every image has a caption, and there is at least one image', () => {
  assert.equal(L.captionsDone(item()), true);
  assert.equal(L.captionsDone(item({dataset_info: {...full, captioned_images: 11}})), false);
  assert.equal(L.captionsDone(item({dataset_info: {...full, images: 0, captioned_images: 0}})), false);
  assert.equal(L.captionsDone(item({dataset_info: {...full, missing: true}})), false);
  assert.equal(L.captionsDone(item({dataset: null, dataset_info: null})), false);
});

test('train stage: locked, ready, training, waiting, failed, pick one, chosen', () => {
  const partial = item({dataset_info: {...full, captioned_images: 3}});
  assert.deepEqual(state(partial, 'train'), {state: 'locked', text: 'Locked', reason: 'Caption every image first.'});
  assert.deepEqual(state(item(), 'train'), {state: 'current', text: 'Ready to start'});
  assert.equal(state(item({status: 'training', latest_run: {status: 'running', progress: 69}}), 'train').text, 'Training 69%');
  assert.equal(state(item({status: 'training', latest_run: {status: 'running', progress: null}}), 'train').text, 'Starting training');
  assert.equal(state(item({status: 'training', latest_run: {status: 'queued'}}), 'train').text, 'Waiting in the queue');
  assert.deepEqual(state(item({status: 'failed', latest_run: {status: 'failed'}}), 'train'), {state: 'warn', text: 'Last run failed'});
  assert.deepEqual(state(item({status: 'not_published', checkpoint: checkpoint({file: null}), checkpoint_count: 6}), 'train'), {state: 'current', text: '6 checkpoints · pick one'});
  assert.deepEqual(state(item({status: 'ready', checkpoint: checkpoint({chosen: true}), checkpoint_count: 6}), 'train'), {state: 'done', text: 'Checkpoint chosen'});
  // Captions lost after training: the checkpoint keeps Train open.
  assert.equal(state(item({status: 'ready', checkpoint: checkpoint(), dataset_info: {...full, captioned_images: 3}}), 'train').state, 'current');
});

test('test stage: locked, not tested, chosen, running, done, failed', () => {
  assert.deepEqual(state(item(), 'test'), {state: 'locked', text: 'Locked', reason: 'Finish a run first.'});
  const ready = {status: 'ready', checkpoint: checkpoint()};
  assert.deepEqual(state(item(ready), 'test'), {state: 'todo', text: 'Not tested yet'});
  assert.equal(state(item({...ready, checkpoint: checkpoint({chosen: true})}), 'test').state, 'current');
  assert.equal(state(item({...ready, test: {status: 'running'}}), 'test').text, 'Testing…');
  assert.deepEqual(state(item({...ready, test: {status: 'succeeded'}}), 'test'), {state: 'done', text: 'Tested'});
  assert.equal(state(item({...ready, test: {status: 'failed'}}), 'test').state, 'warn');
});

test('the page opens on the stage that needs the user', () => {
  assert.equal(L.defaultStage(item({dataset: null, dataset_info: null})), 'dataset');
  assert.equal(L.defaultStage(item({dataset_info: {...full, captioned_images: 0}})), 'captions');
  assert.equal(L.defaultStage(item()), 'train');
  assert.equal(L.defaultStage(item({status: 'ready', checkpoint: checkpoint({chosen: true}), test: {status: 'succeeded'}})), 'test');
  assert.equal(L.landingStage(item({dataset_info: {...full, captioned_images: 5}})), 'captions');
});

test('the next-step button of a row', () => {
  const next = it => plain(L.nextStep(it));
  assert.deepEqual(next(item({dataset: null, dataset_info: null})), {label: 'Add a dataset', stage: 'dataset'});
  assert.deepEqual(next(item({dataset_info: {...full, images: 0, captioned_images: 0}})), {label: 'Add a dataset', stage: 'dataset'});
  assert.deepEqual(next(item({dataset_info: {...full, captioned_images: 7}})), {label: 'Caption 5 images', stage: 'captions'});
  assert.deepEqual(next(item({dataset_info: {...full, captioned_images: 11}})), {label: 'Caption 1 image', stage: 'captions'});
  assert.deepEqual(next(item()), {label: 'Start a run', stage: 'train'});
  assert.deepEqual(next(item({status: 'failed', latest_run: {status: 'failed'}})), {label: 'Try again', stage: 'train'});
  assert.deepEqual(next(item({status: 'training', latest_run: {status: 'running', progress: 5}})), {label: 'Watch the run', stage: 'train'});
  assert.deepEqual(next(item({status: 'not_published', checkpoint: checkpoint({file: null})})), {label: 'Pick a checkpoint', stage: 'train'});
  assert.deepEqual(next(item({status: 'ready', checkpoint: checkpoint({chosen: true})})), {label: 'Test it', stage: 'test'});
  assert.equal(L.nextStep(item({status: 'ready', checkpoint: checkpoint({chosen: true}), test: {status: 'succeeded'}})), null);
  assert.equal(L.nextStep(item({source: 'downloaded', dataset: null, dataset_info: null})), null);
  assert.equal(L.nextStep(item({status: 'deleting'})), null);
});

test('row progress shows only for an active run', () => {
  assert.equal(L.rowProgress(item({status: 'training', latest_run: {status: 'running', progress: 40}})), 40);
  assert.equal(L.rowProgress(item({status: 'training', latest_run: {status: 'running', progress: null}})), null);
  assert.equal(L.rowProgress(item()), undefined);
});

test('request bodies', () => {
  assert.deepEqual(plain(L.createBody({name: ' Maya ', kind: 'person', trigger: ' mayaxp ', family: 'sdxl', base_model: 'realvisxl-v5', dataset: '1_ds'})),
    {name: 'Maya', family: 'sdxl', kind: 'person', trigger: 'mayaxp', base_model: 'realvisxl-v5', dataset: '1_ds'});
  assert.deepEqual(plain(L.createBody({name: 'Maya', trigger: ' ', base_model: '', dataset: ''})), {name: 'Maya', family: 'sdxl'});
  assert.deepEqual(plain(L.startRunBody(item(), {profile: 'quick_test', base_model: 'realvisxl-v5'})),
    {dataset_name: '1_ds', output_name: 'maya', family: 'sdxl', profile: 'quick_test', base_model: 'realvisxl-v5'});
  assert.equal(L.startRunBody(item(), {}).profile, 'regular');
  assert.deepEqual(plain(L.pickBody('r', 'x.safetensors')), {checkpoint: {run_id: 'r', name: 'x.safetensors'}});
  assert.deepEqual(plain(L.testBody({artifact: 'x.safetensors', prompt: ' mayaxp, portrait ', seed: '42', strength: '0.9'})),
    {artifact: 'x.safetensors', prompt: 'mayaxp, portrait', seed: 42, strength: 0.9});
  assert.equal(L.testBody({artifact: 'x', prompt: 'p', seed: -5, strength: 9}).seed, 0);
  assert.equal(L.testBody({artifact: 'x', prompt: 'p', seed: 1, strength: 9}).strength, 2);
});

test('the test form checks its input and starts from the trigger word', () => {
  assert.equal(L.defaultPrompt('mayaxp', 'portrait, soft window light'), 'mayaxp, portrait, soft window light');
  assert.equal(L.defaultPrompt('', 'portrait'), 'portrait');
  assert.equal(L.suggestionPrompt('mayaxp', 'Close-up, looking at the camera'), 'mayaxp, close-up, looking at the camera');
  assert.equal(L.testProblem({prompt: ' ', artifact: 'x', strength: 1}), 'Type a prompt.');
  assert.equal(L.testProblem({prompt: 'p', artifact: '', strength: 1}), 'Pick a checkpoint.');
  assert.equal(L.testProblem({prompt: 'p', artifact: 'x', strength: 3}), 'Strength is between 0 and 2.');
  assert.equal(L.testProblem({prompt: 'p', artifact: 'x', strength: 1}), '');
});

test('checkpoint labels and order, run numbers, durations', () => {
  assert.equal(L.checkpointLabel('maya-000008.safetensors'), 'Epoch 8');
  assert.equal(L.checkpointLabel('maya.safetensors'), 'Final');
  // The names guided training writes on a real run (pod check, 2026-12-08): one every 200 steps.
  assert.equal(L.checkpointLabel('l2_fox-step00000400.safetensors'), 'Step 400');
  assert.deepEqual(plain(L.sortCheckpoints([{name: 'f-step00000200.safetensors'}, {name: 'f.safetensors'}, {name: 'f-step00000600.safetensors'}, {name: 'f-step00000400.safetensors'}]).map(a => a.name)),
    ['f.safetensors', 'f-step00000600.safetensors', 'f-step00000400.safetensors', 'f-step00000200.safetensors']);
  const names = L.sortCheckpoints([{name: 'm-000002.safetensors'}, {name: 'm.safetensors'}, {name: 'm-000010.safetensors'}]).map(a => a.name);
  assert.deepEqual(plain(names), ['m.safetensors', 'm-000010.safetensors', 'm-000002.safetensors']);
  const runs = L.numberRuns([{id: 'b', created_at: '2026-12-02', spec: {output_name: 'maya'}}, {id: 'a', created_at: '2026-12-01', spec: {output_name: 'maya'}}, {id: 'x', created_at: '2026-12-01', spec: {output_name: 'other'}}], 'maya');
  assert.deepEqual(plain(runs.map(r => [r.id, r.number])), [['a', 1], ['b', 2]]);
  assert.equal(L.formatDuration(45), '45 s');
  assert.equal(L.formatDuration(9000), '2 h 30 min');
  assert.equal(L.profileLabel('quick_test'), 'Fast');
  assert.equal(L.profileLabel('high_quality'), 'Best');
  assert.equal(L.runProgressText({status: 'running', progress: 69}, {timing: {stage: 'Training', remaining_seconds: 720}}), 'Training 69% · about 12 min left');
  assert.equal(L.runProgressText({status: 'running', progress: null}, {timing: {stage: 'Starting trainer', elapsed_seconds: 30}}), 'Starting trainer · 30 s so far');
});

test('Start is blocked until captions are done, and while a run is active or a file is missing', () => {
  const bases = [{id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}];
  assert.deepEqual(plain(L.startBlockers(item(), {missing: []}, bases)), []);
  assert.deepEqual(plain(L.startBlockers(item({dataset_info: {...full, captioned_images: 1}}), {missing: []}, bases)), ['Caption every image first.']);
  assert.deepEqual(plain(L.startBlockers(item({status: 'training', latest_run: {status: 'running'}}), {missing: []}, bases)), ['A run is active.']);
  assert.deepEqual(plain(L.startBlockers(item(), {missing: []}, [{...bases[0], installed: false}])), ['The base model is not installed.']);
  assert.match(L.startBlockers(item(), {missing: [{key: 'vae'}]}, bases)[0], /1 model file is missing/);
});

test('check cards say only what is known', () => {
  const bases = [{id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}];
  const ids = cards => plain(cards.map(c => `${c.id}:${c.tone}`));
  assert.deepEqual(ids(L.checkCards(item(), {missing: [], conflicts: []}, bases, null)), ['gpu:ok', 'base:ok', 'captions:ok', 'trigger:ok']);
  assert.deepEqual(ids(L.checkCards(item({trigger: ''}), {missing: [{model_name: 'sdxl-vae'}], conflicts: ['ComfyUI is busy.']}, bases, null)), ['gpu:warn', 'base:warn', 'captions:ok']);
  assert.deepEqual(ids(L.checkCards(item(), null, bases, null, 'No config')), ['gpu:warn', 'captions:ok', 'trigger:ok']);
  assert.deepEqual(ids(L.checkCards(item(), null, bases, null)), ['gpu:wait', 'captions:ok', 'trigger:ok']);
  assert.match(L.checkCards(item(), {missing: [{model_name: 'sdxl-vae'}]}, bases)[1].text, /sdxl-vae/);
});

test('wiring: files in index.html, section routing, New LoRA links, dataset hand-off', () => {
  const index = file('index.html');
  assert.match(index, /js\/lora-flow-logic\.js\?v=/);
  assert.match(index, /js\/lora-page\.js\?v=/);
  assert.ok(index.indexOf('lora-flow-logic.js') < index.indexOf('/js/loras.js'), 'the logic loads before the section');
  assert.ok(index.indexOf('/js/loras.js') < index.indexOf('lora-page.js'));
  const list = file('js/loras.js');
  assert.match(list, /href: "#loras\/new"/);
  assert.doesNotMatch(list, /#trainpilot/);
  assert.doesNotMatch(file('views/loras.html'), /#trainpilot/);
  assert.match(file('views/loras.html'), /id="lw-root"/);
  const main = file('js/main.js');
  assert.match(main, /pendingLorasRoute/);
  assert.match(main, /section === "loras" && \/\^#loras\\\//);
  // The builder hand-off: openTagpilotDataset checks pendingLoraReturn first.
  const datasets = file('js/datasets.js');
  assert.ok(datasets.indexOf('pendingLoraReturn') < datasets.indexOf('window.pendingTagDataset = name'));
  assert.match(datasets, /window\.lorasReturn\(back, name\)/);
  assert.match(file('js/lora-page.js'), /window\.pendingLoraReturn = \{id: P\.item\.id/);
  // Only the builder's save uses the hand-off; Captions on a library row never does, and leaving Datasets drops it.
  assert.match(datasets, /const back = fromBuilder && window\.pendingLoraReturn;/);
  assert.match(datasets, /screen\.onCleanup\(\(\) => \{ window\.pendingLoraReturn = null; \}\)/);
  const builder = file('js/dataset-builder.js');
  assert.equal((builder.match(/openTagpilotDataset\([^)]*, '', true\)/g) || []).length, 3);
  // The Captions stage uses the shared TagPilot mount, and its train message means Done.
  assert.match(file('js/lora-page.js'), /window\.mountTagpilot\(P\.screen/);
  assert.match(file('js/tagpilot.js'), /window\.mountTagpilot = function/);
  // No secure-context-only APIs.
  for (const name of ['lora-page', 'lora-flow-logic', 'loras']) assert.doesNotMatch(file(`js/${name}.js`), /crypto\.randomUUID/);
});

test('the Train stage sends the run body and the checkpoint body through the API paths of the backend', () => {
  const page = file('js/lora-page.js');
  assert.match(page, /"\/api\/training\/runs", "POST", spec\(\)/);
  assert.match(page, /"\/api\/training\/preflight", "POST"/);
  assert.match(page, /\/api\/training\/runs\/\$\{run\.id\}\/cancel/);
  assert.match(page, /patch\(F\(\)\.pickBody\(run\.id, art\.name\)\)/);
  assert.match(page, /\/api\/training\/runs\/\$\{runId\}\/comparison/);
});

test('New LoRA offers every family that guided training accepts, with the same names', () => {
  const families = L.FAMILIES.map(f => f[0]);
  const py = fs.readFileSync("apps/Portal/services/guided_training.py", "utf8");
  const accepted = py.match(/family: Literal\[([^\]]+)\]/)[1].match(/'([a-z0-9_]+)'/g).map(x => x.slice(1, -1));
  assert.deepEqual([...families].sort(), [...accepted].sort());
  const labels = file('js/loras.js');
  for (const id of accepted) assert.match(labels, new RegExp(`${id}: "`));
});

test('a late Delete answer leaves the LoRA page only while it still shows the deleted LoRA', () => {
  // vavo, #44 (the same case): the Delete answer for A must not move the user away from a page opened since.
  const page = file('js/lora-page.js');
  assert.match(page, /openDelete\(item, [^;]*\(\) => \{ if \(P\?\.item\?\.id === item\.id\) P\.ctx\.go\("#loras", true\); \}\)/);
});

test('an answer for an older LoRA page never writes into the page shown now', () => {
  // The vavo case: each catch checks the page that sent the request, not the page that is open now.
  const page = file('js/lora-page.js');
  assert.doesNotMatch(page, /if \(!P\?\.screen\.active\) return;/);
  assert.equal((page.match(/P !== page \|\| !page\.screen\.active\) return;/g) || []).length, 19);
  assert.doesNotMatch(page, /if \(!ok \|\| !P\) return;/, 'a confirm dialog checks the page it was opened on');
});

test('a dataset list that does not load shows the error and Try again, never "You have no datasets yet"', () => {
  const page = file('js/lora-page.js');
  assert.doesNotMatch(page, /S\.list = \[\];|S\.datasets = \[\];/);
  assert.match(page, /S\.listError = `Your datasets did not load\. \$\{P\.sh\.errorText\(error\)\}`; S\.list = null;/);
  assert.match(page, /S\.datasets = null; S\.datasetsError = `Your datasets did not load\./);
  assert.ok(page.indexOf('S.listError ? h("div"') < page.indexOf('You have no datasets yet. Upload a ZIP or build one."}));'));
});

test('a dataset list that did not load is a warning with its reason, never "not found", and opens no picker', () => {
  const failed = item({dataset_info: {name: '1_ds', missing: false, error: 'The dataset list did not load.', images: 0, captioned_images: 0, preview_files: []}});
  assert.deepEqual(state(failed, 'dataset'), {state: 'warn', text: 'The dataset list did not load.'});
  assert.equal(state(failed, 'captions').reason, 'The dataset list did not load.');
  assert.equal(state(failed, 'train').reason, 'The dataset list did not load.');
  assert.equal(L.hasImages(failed), false);
  assert.deepEqual(plain(L.nextStep(failed)), {label: 'Check the dataset', stage: 'dataset'});
  const page = file('js/lora-page.js');
  assert.match(page, /const needsPick = it => !it\.dataset \|\| \(!it\.dataset_info\?\.error && /);
  assert.ok(page.indexOf('if (info?.error) return') < page.indexOf('was not found.'), 'the error shows before the not-found box');
});

test('an unreadable saved test is a warning, never "Not tested yet" or "Tested"', () => {
  const it = item({status: 'ready', checkpoint: checkpoint({chosen: true}), test: {status: 'unreadable', error: 'The saved test did not load.', images: []}});
  assert.deepEqual(state(it, 'test'), {state: 'warn', text: 'The saved test did not load.'});
  assert.deepEqual(plain(L.nextStep(it)), {label: 'Check the test', stage: 'test'});
});

test('Test stage: a comparison GET that fails shows the error and Retry, not "No test yet"', () => {
  const page = file('js/lora-page.js');
  assert.match(page, /S\.stateError = `The saved test did not load\. \$\{P\.sh\.errorText\(error\)\}`/);
  assert.match(page, /if \(S\.stateError\) main = h\("div", \{class: "lp-box lp-box-err", role: "alert"\}[^]*?text: "Retry"/);
  assert.ok(page.indexOf('if (S.stateError) main') < page.indexOf('h("h2", {text: "No test yet"})'));
});

test('Captions Done: a refresh that fails says "Could not check the captions." and stops', () => {
  const page = file('js/lora-page.js');
  assert.match(page, /catch \(error\) \{ if \(P !== page \|\| !page\.screen\.active\) return; failed = P\.sh\.errorText\(error\); P\.last = ""; bar\(\); return; \}/);
  assert.match(page, /if \(failed\) \{ fill\(note, .*"Could not check the captions\."/);
});

test('confirm dialogs: a write goes to the LoRA of the click, and a hidden page closes the dialog', () => {
  const page = file('js/lora-page.js');
  assert.match(page, /unlink = P\.screen\.onCleanup\(\(\) => done\(false\)\)/);
  const choose = page.slice(page.indexOf('async function choose('), page.indexOf('async function upload('));
  assert.match(choose, /const page = P, id = P\.item\.id;\n.*\n.*await confirmDialog[^\n]*\n\s*if \(!ok \|\| P !== page \|\| !page\.screen\.active\) return;/);
  assert.match(choose, /await patch\(\{dataset: name\}, id\)/);
  const stop = page.slice(page.indexOf('async function stopRun('), page.indexOf('async function pick('));
  assert.match(stop, /const page = P;\n.*await confirmDialog[^\n]*\n\s*if \(!ok \|\| P !== page \|\| !page\.screen\.active\) return;/);
  // Every confirm is followed by the same check.
  assert.equal((page.match(/await confirmDialog\(/g) || []).length, (page.match(/if \(!ok \|\| P !== page \|\| !page\.screen\.active\) return;/g) || []).length);
});

test('a read that started before a write never undoes the write on screen', async () => {
  const page = file('js/lora-page.js');
  // Run the real refresh/write/setItem of lora-page.js with a held GET and a PATCH.
  const src = page.slice(page.indexOf('  async function refresh()'), page.indexOf('  function renderTop()'));
  const shown = [];
  const P = {item: {id: 'x', v: 0}, last: '', writes: 0, view: {update: it => shown.push(it.v)}, screen: {}};
  const fn = new Function('P', 'renderTop', `${src}; return {refresh, write, setItem};`)(P, () => {});
  let answer;
  P.screen.json = () => new Promise(resolve => { answer = resolve; });
  const read = fn.refresh();
  await fn.write(async () => { fn.setItem({id: 'x', v: 2}); });
  answer({id: 'x', v: 1});
  assert.equal(await read, false);
  assert.deepEqual(shown, [2]);
  // A read after the write is shown.
  const next = fn.refresh(); answer({id: 'x', v: 3});
  assert.equal(await next, true);
  assert.deepEqual(shown, [2, 3]);
  // The rename, the pick and the Test poll use the same rule.
  assert.match(page, /await write\(\(\) => send\(page\.screen, `\/api\/lora-library\/\$\{page\.item\.id\}`, "PATCH", \{name\}\)\)/);
  assert.match(page, /const item = await write\(\(\) => send\(page\.screen, `\/api\/lora-library\/\$\{id\}`, "PATCH", body\)\)/);
  assert.match(page, /const next = await P\.screen\.json\(api\(\)\); if \(seq !== S\.writes\) return;/);
  const list = file('js/loras.js');
  assert.match(list, /if \(seq !== L\.writes\) return;/);
  assert.match(list, /list\.writes\+\+;\n\s*try \{\n\s*const updated = await screen\.json/);
});

test('builder hand-off: a failed PATCH opens the Dataset stage, and the LoRA page shows the note once', () => {
  const list = file('js/loras.js');
  assert.match(list, /catch \(error\) \{ stage = "dataset"; window\.pendingLorasNote = `The dataset .* was saved, but it could not be added to the LoRA\./);
  assert.match(list, /window\.lorasOpen\(window\.loraFlowLogic\.routeHash\(back\.id, stage\)\)/);
  assert.match(list, /if \(forList\) window\.pendingLorasNote = null;/);
  const page = file('js/lora-page.js');
  assert.match(page, /note: window\.pendingLorasNote \|\| ""\};\n\s*window\.pendingLorasNote = null;/);
  assert.match(page, /if \(P\.note\) \{ P\.host\.append\(.*P\.note = ""; \}/);
});
