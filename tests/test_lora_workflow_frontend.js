const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = path => fs.readFileSync(`apps/Portal/static/${path}`, 'utf8');
// The LoRA page and its Train and Test stages. A moved stage compares the real page object: cur() !== page.
const stages = () => ['js/lora-page.js', 'js/lora-train-stage.js', 'js/lora-test-stage.js'].map(file).join('\n');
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
  // Below 10 images the step warns like v6 ("8 images, add 2+"), and Captions stays locked.
  assert.deepEqual(state(item({dataset_info: {...full, images: 1, captioned_images: 1}}), 'dataset'), {state: 'warn', text: '1 image, add 9+'});
  assert.equal(state(item({dataset_info: {...full, images: 8, captioned_images: 0}}), 'captions').state, 'locked');
  assert.equal(state(item({dataset_info: {...full, images: 10, captioned_images: 10}}), 'dataset').state, 'done');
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
  assert.deepEqual(state(partial, 'train'), {state: 'locked', text: 'Locked', reason: 'Caption every image first.', to: 'captions'});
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
  assert.deepEqual(state(item(), 'test'), {state: 'locked', text: 'Locked', reason: 'Finish a run first.', to: 'train'});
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
  assert.deepEqual(next(item({dataset_info: {...full, images: 0, captioned_images: 0}})), {label: 'Add photos', stage: 'dataset'});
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
  assert.deepEqual(ids(L.checkCards(item(), {missing: [], conflicts: []}, bases, null)), ['gpu:ok', 'base:ok', 'captions:ok']);
  assert.deepEqual(ids(L.checkCards(item({trigger: ''}), {missing: [{model_name: 'sdxl-vae'}], conflicts: ['ComfyUI is busy.']}, bases, null)), ['gpu:warn', 'base:warn', 'captions:ok']);
  assert.deepEqual(ids(L.checkCards(item(), null, bases, null, 'No config')), ['gpu:warn', 'captions:ok']);
  assert.deepEqual(ids(L.checkCards(item(), null, bases, null)), ['gpu:wait', 'captions:ok']);
  assert.match(L.checkCards(item(), {missing: [{model_name: 'sdxl-vae'}]}, bases)[1].text, /sdxl-vae/);
});

test('wiring: files in index.html, section routing, New LoRA links, dataset hand-off', () => {
  const index = file('index.html');
  assert.match(index, /js\/lora-flow-logic\.js"/);
  assert.match(index, /js\/lora-page\.js"/);
  assert.ok(index.indexOf('lora-flow-logic.js') < index.indexOf('/js/loras.js'), 'the logic loads before the section');
  assert.ok(index.indexOf('/js/loras.js') < index.indexOf('lora-page.js'));
  // The Train and Test stages live in their own files, loaded before lora-page.js calls them.
  for (const f of ['lora-train-stage.js', 'lora-test-stage.js']) assert.ok(index.indexOf(`/js/${f}"`) > 0 && index.indexOf(`/js/${f}"`) < index.indexOf('lora-page.js'), f);
  assert.doesNotMatch(file('js/lora-page.js'), /function trainStage|function testStage/);
  const list = file('js/loras.js');
  assert.match(list, /href: "#loras\/new"/);
  assert.doesNotMatch(list, /#trainpilot/);
  assert.doesNotMatch(file('views/loras.html'), /#trainpilot/);
  assert.match(file('views/loras.html'), /id="lw-root"/);
  const main = file('js/main.js');
  assert.match(main, /pendingLorasRoute/);
  assert.match(main, /section === "loras" && \/\^#loras\\\//);
  // The old hand-off is gone: a LoRA never leaves its page to build images.
  const datasets = file('js/datasets.js');
  for (const name of ['pendingLoraReturn', 'lorasReturn']) for (const f of ['js/datasets.js', 'js/loras.js', 'js/lora-page.js', 'js/main.js']) assert.doesNotMatch(file(f), new RegExp(name), `${name} in ${f}`);
  assert.doesNotMatch(file('js/lora-page.js'), /loadSection\("datasets"\)/);
  const builder = file('js/dataset-builder.js');
  assert.equal((builder.match(/openTagpilotDataset\([^)]*, '', true\)/g) || []).length, 3);
  // The Captions stage uses the shared TagPilot mount, and its train message means Done.
  assert.match(file('js/lora-page.js'), /window\.mountTagpilot\(P\.screen/);
  assert.match(file('js/tagpilot.js'), /window\.mountTagpilot = function/);
  // No secure-context-only APIs.
  for (const name of ['lora-page', 'lora-train-stage', 'lora-test-stage', 'lora-flow-logic', 'loras']) assert.doesNotMatch(file(`js/${name}.js`), /crypto\.randomUUID/);
});

test('the Train stage sends the run body and the checkpoint body through the API paths of the backend', () => {
  const page = stages();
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
  const page = stages();
  assert.doesNotMatch(page, /if \(!P\?\.screen\.active\) return;/);
  assert.equal((page.match(/(?:P|cur\(\)) !== page \|\| !page\.screen\.active[^;]*return;/g) || []).length, 43);
  // In a moved stage P is a Proxy, so "P !== page" is always true: it must use cur().
  for (const f of ['js/lora-train-stage.js', 'js/lora-test-stage.js']) assert.doesNotMatch(file(f), /\bP [!=]== page|const page = P\b|!P\b(?![.?])/, f);
  assert.doesNotMatch(page, /if \(!ok \|\| !(?:P|cur\(\))\) return;/, 'a confirm dialog checks the page it was opened on');
});

test('a dataset list that does not load shows the error and Try again, never "You have no datasets yet"', () => {
  const page = file('js/lora-page.js');
  assert.doesNotMatch(page, /S\.list = \[\];|S\.datasets = \[\];/);
  assert.match(page, /S\.listError = `Your datasets did not load\. \$\{P\.sh\.errorText\(error\)\}`; S\.list = null;/);
  assert.match(page, /S\.datasets = null; S\.datasetsError = `Your datasets did not load\./);
  assert.ok(page.indexOf('S.listError ? h("div"') < page.indexOf('You have no datasets yet. Upload a ZIP or generate one."}));'));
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
  const page = file('js/lora-test-stage.js');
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
  const train = file('js/lora-train-stage.js');
  const stop = train.slice(train.indexOf('async function stopRun('), train.indexOf('async function pick('));
  assert.match(stop, /const page = cur\(\);\n.*await confirmDialog[^\n]*\n\s*if \(!ok \|\| cur\(\) !== page \|\| !page\.screen\.active\) return;/);
  // Every confirm is followed by the same check.
  const all = stages();
  assert.equal((all.match(/await confirmDialog\(/g) || []).length, (all.match(/if \(!ok \|\| (?:P|cur\(\)) !== page \|\| !page\.screen\.active\) return;/g) || []).length);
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
  assert.match(file('js/lora-test-stage.js'), /const next = await P\.screen\.json\(api\(\)\); if \(seq !== S\.writes\) return;/);
  const list = file('js/loras.js');
  assert.match(list, /if \(seq !== L\.writes\) return;/);
  assert.match(list, /list\.writes\+\+;\n\s*try \{\n\s*const updated = await screen\.json/);
});

test('a note for the LoRA page shows once', () => {
  const list = file('js/loras.js');
  assert.match(list, /if \(forList\) window\.pendingLorasNote = null;/);
  const page = file('js/lora-page.js');
  assert.match(page, /note: window\.pendingLorasNote \|\| ""[^\n]*\n\s*window\.pendingLorasNote = null;/);
  assert.match(page, /if \(P\.note\) \{ P\.host\.append\(.*P\.note = ""; \}/);
});

// ---- Runs stage: estimate, Advanced, late answers ----
const GIB = 1024 ** 3;
const preset = (extra = {}) => ({steps: 1200, seconds: 4500, cost_usd: 0.58, checkpoint_bytes: GIB, basis: 'Measured: maya took this on RTX 3090.', reason: '', cost_reason: '', ...extra});
const answer = (extra = {}) => ({profile: 'regular', family: 'sdxl', gpu: 'RTX 3090', hourly_usd: 0.44,
  presets: {quick_test: preset(), regular: preset({seconds: 9000, cost_usd: 1.15}), high_quality: preset({seconds: null, cost_usd: null, basis: '', reason: 'No finished run yet.'})},
  disk: {free_bytes: 200 * GIB, launch_bytes: 2 * GIB, checkpoint_bytes: GIB, error: '', block: false, low: false},
  trigger: {trigger: 'mayaxp', captions: 12, with_trigger: 12, starts: 12, error: ''}, ...extra});
const cardIds = cards => plain(cards).map(c => `${c.id}:${c.tone}`);

test('a preset shows time and cost only when the answer has them, never ~0', () => {
  const ok = L.presetView('regular', answer(), 'ok');
  assert.equal(ok.time, '~2 h 30 min');
  assert.equal(ok.detail, '~$1.15 on this pod · 1,200 steps');
  assert.equal(L.startLabel('regular', ok), 'Start Balanced run · ~2 h 30 min');
  const none = L.presetView('high_quality', answer(), 'ok');
  assert.equal(none.time, ''); assert.equal(none.quiet, 'No time estimate yet'); assert.equal(none.tip, 'No finished run yet.');
  assert.equal(L.startLabel('high_quality', none), 'Start Best run');
  const noCost = answer(); noCost.presets.regular.cost_usd = null; noCost.presets.regular.cost_reason = 'Not on a RunPod pod.';
  const v = L.presetView('regular', noCost, 'ok');
  assert.equal(v.time, '~2 h 30 min'); assert.doesNotMatch(v.detail, /\$/); assert.match(v.tip, /Not on a RunPod pod/);
  const zero = answer(); zero.presets.regular.seconds = 0; zero.presets.regular.cost_usd = 0;
  assert.doesNotMatch(JSON.stringify(L.presetView('regular', zero, 'ok')), /~0/);
  for (const state of ['pending', 'invalid', 'error']) assert.equal(L.presetView('regular', answer(), state, 'boom').time, '');
  assert.equal(L.presetView('regular', null, 'error', 'boom').tip, 'boom');
});

test('a failed read gives a warn card with no number and never blocks Start', () => {
  const bad = answer({disk: {free_bytes: null, error: 'Free space did not read: x', block: false}, trigger: {trigger: 'mayaxp', captions: null, with_trigger: null, starts: null, error: 'A caption did not read: y'}});
  assert.deepEqual(cardIds(L.estimateCards(item(), bad, '', 'regular')), ['disk:warn', 'trigger:warn']);
  const cards = plain(L.estimateCards(item(), bad, '', 'regular'));
  assert.match(cards[0].text, /did not read/); assert.equal(cards[1].title, 'Captions not checked');
  assert.deepEqual(cardIds(L.estimateCards(item(), null, 'Network down', 'regular')), ['disk:warn', 'trigger:warn']);
  assert.deepEqual(plain(L.estimateBlockers(bad, {})), []);
  assert.deepEqual(plain(L.estimateBlockers(null, {})), []);
});

test('disk block blocks Start, low only warns, and the card uses the selected preset', () => {
  const block = answer({disk: {free_bytes: GIB, launch_bytes: 3 * GIB, checkpoint_bytes: GIB, error: '', block: true, low: true}});
  assert.equal(plain(L.estimateCards(item(), block, '', 'regular'))[0].tone, 'bad');
  assert.match(L.estimateCards(item(), block, '', 'regular')[0].text, /refuse/);
  assert.equal(L.estimateBlockers(block, {}).length, 1);
  const low = answer({disk: {free_bytes: 2.5 * GIB, launch_bytes: 2 * GIB, checkpoint_bytes: GIB, error: '', block: false, low: true}});
  assert.equal(plain(L.estimateCards(item(), low, '', 'regular'))[0].tone, 'warn');
  assert.deepEqual(plain(L.estimateBlockers(low, {})), []);
  const ok = plain(L.estimateCards(item(), answer(), '', 'regular'))[0];
  assert.equal(ok.title, 'Disk has room'); assert.equal(ok.text, 'About 1.0 GB for checkpoints; 200 GB free.');
  const none = answer(); none.presets.regular.checkpoint_bytes = null;
  assert.equal(plain(L.estimateCards(item(), none, '', 'regular'))[0].text, '200 GB free.');
});

test('trigger card: none, in every caption, missing in some, never blocks', () => {
  assert.deepEqual(cardIds(L.estimateCards(item({trigger: ''}), answer({trigger: null}), '', 'regular')), ['disk:ok']);
  const every = plain(L.estimateCards(item(), answer(), '', 'regular'))[1];
  assert.equal(every.title, 'Trigger word is in captions'); assert.equal(every.word, 'mayaxp'); assert.equal(every.text, 'starts every caption.');
  const some = answer(); some.trigger.starts = 5;
  assert.equal(plain(L.estimateCards(item(), some, '', 'regular'))[1].text, 'is in every caption.');
  const miss = answer(); miss.trigger.with_trigger = 9;
  const card = plain(L.estimateCards(item(), miss, '', 'regular'))[1];
  assert.equal(card.tone, 'warn'); assert.equal(card.title, 'Trigger word missing in 3 captions');
  assert.deepEqual(plain(L.estimateBlockers(miss, {})), []);
});

test('late answer: it counts only for the same body; a preset click keeps it', () => {
  const body = (o = {}) => L.estimateBody(item(), {profile: 'regular', base_model: 'realvisxl-v5', ...o});
  const key = L.estimateKey(body());
  assert.equal(body().trigger, 'mayaxp');
  assert.equal(key, L.estimateKey(body({profile: 'quick_test'})));
  assert.notEqual(key, L.estimateKey(body({base_model: 'other'})));
  assert.notEqual(key, L.estimateKey(body({hardware: {network_dim: 64}})));
  const page = file('js/lora-train-stage.js');
  assert.match(page, /if \(cur\(\) !== page \|\| !page\.screen\.active \|\| key !== estKey\(\) \|\| seq !== S\.estSeq\) return;/);
  assert.match(page, /"\/api\/training\/estimate"/);
});

test('Advanced: untouched sends today\'s body, a change adds only that field, out of range fails', () => {
  const plainBody = {dataset_name: '1_ds', output_name: 'maya', family: 'sdxl', profile: 'regular', base_model: 'realvisxl-v5'};
  assert.deepEqual(plain(L.startRunBody(item(), {profile: 'regular', hardware: L.hardwareBody('sdxl', {})})), plainBody);
  assert.deepEqual(plain(L.startRunBody(item(), {profile: 'regular', hardware: L.hardwareBody('sdxl', {network_dim: '', train_batch_size: ' '})})), plainBody, 'an emptied field uses the preset');
  assert.deepEqual(plain(L.hardwareProblems('sdxl', {network_dim: ''})), {}, 'an emptied field does not block Start');
  assert.deepEqual(plain(L.startRunBody(item(), {profile: 'regular', hardware: L.hardwareBody('sdxl', {network_dim: '64'})})), {...plainBody, hardware: {network_dim: 64}});
  // Review P1: SDXL Fast runs with batch 1 while the GPU suggestion says 2. A typed 2 must reach the run.
  assert.deepEqual(plain(L.hardwareBody('sdxl', {train_batch_size: '2'})), {train_batch_size: 2});
  assert.equal(L.hardwareBody.length, 2, 'the suggestion never decides what the run gets');
  assert.deepEqual(Object.keys(L.hardwareProblems('sdxl', {network_dim: '3', train_batch_size: '9', gradient_accumulation_steps: '1.5'})).sort(), ['gradient_accumulation_steps', 'network_dim', 'train_batch_size']);
  assert.deepEqual(plain(L.hardwareProblems('sdxl', {network_dim: '4', train_batch_size: '8'})), {});
  assert.deepEqual(plain(L.hardwareProblems('sdxl', {blocks_to_swap: '99'})), {});
  assert.deepEqual(plain(Object.keys(L.hardwareProblems('hunyuan_image21', {blocks_to_swap: '19'}))), ['blocks_to_swap']);
  assert.deepEqual(plain(Object.keys(L.hardwareProblems('flux1', {blocks_to_swap: '36'}))), ['blocks_to_swap']);
  assert.deepEqual(plain(L.hardwareProblems('flux1', {blocks_to_swap: '35'})), {});
  assert.equal(L.estimateBlockers(null, {network_dim: 'x'}).length, 1);
  assert.deepEqual(plain(L.hardwareFields('sdxl').map(f => f.key)), ['train_batch_size', 'gradient_accumulation_steps', 'network_dim']);
});

test('a locked stage names the stage that unlocks it, and the list row says the same', () => {
  const img = (n, c, extra = {}) => item({dataset_info: {...full, images: n, captioned_images: c}, ...extra});
  const few = img(8, 0);
  assert.deepEqual(state(few, 'captions'), {state: 'locked', text: 'Locked', reason: 'Add 2 more images first.', to: 'dataset'});
  assert.deepEqual(state(few, 'train'), {state: 'locked', text: 'Locked', reason: 'Add 2 more images first.', to: 'dataset'});
  assert.deepEqual(plain(L.nextStep(few)), {label: 'Add 2 more photos', stage: 'dataset'});
  assert.equal(state(img(9, 0), 'captions').reason, 'Add 1 more image first.');
  const uncaptioned = img(12, 0);
  assert.equal(state(uncaptioned, 'train').to, 'captions');
  assert.equal(L.nextStep(uncaptioned).stage, 'captions');
  assert.equal(state(item({dataset: null, dataset_info: null}), 'train').to, 'dataset');
  assert.equal(state(item({dataset: null, dataset_info: null}), 'test').to, 'train');
  // Boundary: 9 locks, 10 and 11 do not.
  assert.equal(state(img(9, 0), 'captions').state, 'locked');
  assert.equal(state(img(10, 0), 'captions').state, 'current');
  assert.equal(state(img(11, 0), 'captions').state, 'current');
  // A LoRA that already has a checkpoint or a run is not locked out.
  assert.equal(state(img(9, 9, {status: 'ready', checkpoint: checkpoint()}), 'captions').state, 'done');
  assert.equal(state(img(9, 0, {run_count: 1}), 'captions').state, 'current');
});

test('the Runs check says Downloading while a pull of the base model runs', () => {
  const it = item(), bases = [{id: 'base-a', label: 'A', installed: false}];
  const pf = {conflicts: [], missing: []};
  const card = pull => L.checkCards({...it, base_model: 'base-a'}, pf, bases, null, '', pull).find(c => c.id === 'base');
  assert.equal(card(null).title, 'A model file is missing');
  const run = {name: 'base-a', state: 'running', progress_pct: 41.6};
  assert.equal(card(run).title, 'Downloading the base model…');
  assert.match(card(run).text, /42%/);
  // A pull of another model, or a pull that ended, is not "Downloading".
  assert.equal(card({...run, name: 'other'}).title, 'A model file is missing');
  assert.equal(card({...run, state: 'done'}).title, 'A model file is missing');
  const failed = card({...run, state: 'error', error: 'No space left'});
  assert.equal(failed.title, 'The base model did not download');
  assert.match(failed.text, /No space left.*Get it in Models/);
});

test('too few images lock Runs even when every image has a caption, unless the LoRA has runs', () => {
  const few = item({dataset_info: {...full, images: 8, captioned_images: 8}});
  assert.deepEqual(state(few, 'train'), {state: 'locked', text: 'Locked', reason: 'Add 2 more images first.', to: 'dataset'});
  assert.equal(state(item({dataset_info: {...full, images: 10, captioned_images: 10}}), 'train').state, 'current');
  assert.equal(state(item({dataset_info: {...full, images: 8, captioned_images: 8}, run_count: 1}), 'train').state, 'current');
  assert.equal(state(item({dataset_info: {...full, images: 8, captioned_images: 8}, status: 'training', latest_run: {status: 'running'}}), 'train').state, 'current');
  assert.equal(L.PHOTO_MIN, 10);
  assert.match(L.countNote(6), /add more photos before captions/);
});

test('the next step says "1 more photo" in the singular', () => {
  assert.equal(L.nextStep(item({dataset_info: {...full, images: 9, captioned_images: 9}})).label, 'Add 1 more photo');
  assert.equal(L.nextStep(item({dataset_info: {...full, images: 8, captioned_images: 8}})).label, 'Add 2 more photos');
});
