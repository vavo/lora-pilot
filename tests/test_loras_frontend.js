const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = path => fs.readFileSync(`apps/Portal/static/${path}`, 'utf8');

function load(name) {
  const window = {formatBytes: n => `${n} B`};
  vm.runInNewContext(file(`js/${name}.js`), {window, document: {}, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: window.formatBytes});
  return window;
}
const plain = value => JSON.parse(JSON.stringify(value));
const lora = (extra = {}) => ({id: 'a'.repeat(32), name: 'Red robot', source: 'trained', trigger: 'rdbt', family: 'sdxl', dataset: '1_red_robot', checkpoint: {run_id: 'r', name: 'x.safetensors', file: 'ControlPilot/r/x.safetensors'}, status: 'ready', size_bytes: 100, checkpoint_count: 3, ...extra});
const unpublished = {run_id: 'r', name: 'x', file: null};

test('the LoRAs page is wired into the shell, the sidebar and the Dashboard', () => {
  assert.match(file('js/main.js'), /"datasets", "loras", "gallery"/);
  assert.match(file('js/main.js'), /loras: \{ view: "\/views\/loras\.html/);
  const index = file('index.html');
  assert.match(index, /<a href="#loras" data-section="loras">[\s\S]*?LoRAs<\/span>/);
  assert.match(index, /css\/loras\.css/);
  assert.match(index, /js\/loras\.js/);
  const dash = file('views/dashboard.html');
  assert.match(dash, /href="#loras" data-open-section="loras">Open LoRAs/);
  assert.doesNotMatch(dash, /href="#trainpilot"/);
  assert.match(file('views/loras.html'), /<h1>LoRAs<\/h1>[\s\S]*href="#loras\/new"[^>]*>New LoRA/);
});

test('rows are grouped, with family, trigger, checkpoints and dataset in the meta line', () => {
  const {lorasLogic: L} = load('loras');
  const groups = L.groupLoras([lora(), lora({id: 'b'.repeat(32), source: 'downloaded', trigger: '', dataset: null})]);
  assert.deepEqual(plain(groups.map(g => [g.id, g.items.length])), [['trained', 1], ['downloaded', 1]]);
  assert.deepEqual(plain(L.metaParts(lora()).map(p => p.text)), ['SDXL', 'rdbt', '3 checkpoints · 100 B', 'Dataset red_robot']);
  assert.equal(L.metaParts(lora()).find(p => p.text === 'rdbt').mono, true);
  assert.deepEqual(plain(L.metaParts(lora({source: 'downloaded', trigger: '', dataset: null, family: null, checkpoint_count: 1})).map(p => p.text)), ['1 checkpoint · 100 B']);
});

test('Generate needs a published file, and Download needs a file on disk', () => {
  const {lorasLogic: L} = load('loras');
  assert.equal(L.canGenerate(lora()), true);
  assert.equal(L.canGenerate(lora({status: 'not_published', checkpoint: unpublished})), false);
  assert.equal(L.canGenerate(lora({checkpoint: null, status: 'empty'})), false);
  assert.equal(L.hasFile(lora({status: 'not_published', checkpoint: unpublished})), true);
  assert.equal(L.hasFile(lora({status: 'training'})), false);
  assert.equal(L.hasFile(lora({checkpoint: null, size_bytes: 0})), false);
});

test('the delete plan lists what goes, what stays and what blocks', () => {
  const {lorasLogic: L} = load('loras');
  const usage = {removes: {checkpoints: 3, size_bytes: 300, runs: 1}, dataset: '1_red_robot', blockers: [], comfy_checked: true};
  const plan = L.deletePlan(lora(), usage);
  assert.equal(plan.title, 'Delete “Red robot”?');
  assert.deepEqual(plain(plan.removes), ['3 checkpoints (300 B)', 'its training runs and settings']);
  assert.equal(plan.dataset, '1_red_robot');
  assert.equal(plan.canDelete, true);
  const blocked = L.deletePlan(lora(), {...usage, blockers: [{kind: 'active_run', label: 'A training run is active.'}]});
  assert.deepEqual(plain(blocked.blockers), ['A training run is active.']);
  assert.equal(blocked.canDelete, false);
  const unchecked = L.deletePlan(lora(), {...usage, comfy_checked: false, blockers: [{kind: 'comfy_unavailable', label: 'x'}]});
  assert.equal(unchecked.unchecked, true);
  assert.deepEqual(plain(unchecked.blockers), []);
  assert.equal(unchecked.canDelete, false);
  assert.equal(L.deletePlan(lora(), null).canDelete, false);
  assert.equal(L.deletePlan(lora({source: 'downloaded'}), {...usage, removes: {checkpoints: 1, size_bytes: 5, runs: 0}}).removes.length, 1);
});

test('server errors show their detail', () => {
  const {lorasLogic: L} = load('loras');
  assert.equal(L.errorText(new Error('{"detail":"A training run is using it."}')), 'A training run is using it.');
  assert.equal(L.errorText(new Error('plain')), 'plain');
});

test('the page sends the right requests and hands the file to Generate', () => {
  const js = file('js/loras.js');
  assert.match(js, /\/api\/lora-library"/);
  assert.match(js, /method: "PATCH"/);
  assert.match(js, /\/download`/);
  assert.match(js, /\/usage`/);
  assert.match(js, /method: "DELETE"/);
  assert.match(js, /window\.pendingGenerateLora = lora\.checkpoint\.file;\s*window\.loadSection\("generate"\)/);
  assert.match(js, /The file keeps its name/);
  assert.match(js, /Try again/);
  assert.doesNotMatch(js, /randomUUID/);
});

test('Generate takes a pending LoRA and never submits', () => {
  const js = file('js/generate.js');
  const body = js.slice(js.indexOf('function takePendingLora'), js.indexOf('window.initGenerate'));
  assert.match(body, /G\.loras\.find\(l => l\.name === file\)/);
  assert.match(body, /chain\.push\(\{name: lora\.name, strength: 1\}\)/);
  assert.match(body, /Install a/);
  assert.match(body, /if \(!file \|\| !G\.options \|\| !G\.form\.model\) return;/);
  assert.doesNotMatch(body, /submit|postJob/);
  assert.match(js, /takePendingRequest\(\);\n\s*takePendingLora\(\);/);
  // With no base model the page shows its empty state, and that state names the waiting LoRA.
  assert.match(js, /const waiting = window\.pendingGenerateLora \? " Your LoRA goes into the chain when a base model is installed\." : "";/);
  assert.match(js, /setText\(R\.emptyText, \([\s\S]*?\) \+ waiting\)/);
});
