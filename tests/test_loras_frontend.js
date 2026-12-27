const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = path => fs.readFileSync(`apps/Portal/static/${path}`, 'utf8');

function load(name) {
  const window = {formatBytes: n => `${n} B`};
  vm.runInNewContext(file('js/dom.js') + '\n' + file(`js/${name}.js`), {window, document: {}, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: window.formatBytes});
  return window;
}
const plain = value => JSON.parse(JSON.stringify(value));
const lora = (extra = {}) => ({id: 'a'.repeat(32), name: 'Red robot', source: 'trained', trigger: 'rdbt', family: 'sdxl', dataset: '1_red_robot', checkpoint: {run_id: 'r', name: 'x.safetensors', file: 'ControlPilot/r/x.safetensors'}, status: 'ready', size_bytes: 100, checkpoint_count: 3, ...extra});
const unpublished = {run_id: 'r', name: 'x', file: null};

test('the LoRAs page is wired into the shell, the sidebar and the Dashboard', () => {
  assert.match(file('js/main.js'), /"datasets", "loras", "gallery"/);
  assert.match(file('js/main.js'), /loras: \{ view: "\/views\/loras\.html/);
  const index = file('index.html');
  assert.match(index, /<a href="#loras" data-section="loras">[\s\S]*?Training<\/span>/);
  assert.match(index, /css\/loras\.css/);
  assert.match(index, /js\/loras\.js/);
  const dash = file('views/dashboard.html');
  assert.match(dash, /href="#loras" data-open-section="loras">Open Training/);
  assert.doesNotMatch(dash, /href="#trainpilot"/);
  assert.match(file('views/loras.html'), /<h1>Training<\/h1>[\s\S]*href="#loras\/new"[^>]*>New LoRA/);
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

// A small fake DOM for the delete dialog.
function fakeDom() {
  const doc = {activeElement: null, byId: new Map(), listeners: {}};
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.listeners = {}; this.textContent = ''; this.className = ''; this.disabled = false; this.open = false; }
    set id(v) { this._id = v; doc.byId.set(v, this); }
    get id() { return this._id; }
    get isConnected() { return true; }
    append(...nodes) { for (const n of nodes) { if (typeof n === 'string') { this.textContent += n; continue; } n.parent = this; this.children.push(n); } }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value; }
    querySelector() { return null; }
    focus() { doc.activeElement = this; }
    click() { (this.listeners.click || []).forEach(fn => fn({target: this, preventDefault() {}, stopPropagation() {}})); }
    showModal() { this.open = true; }
    close() { if (!this.open) return; this.open = false; (this.listeners.close || []).forEach(fn => fn({})); }
  }
  doc.body = new El('body');
  doc.createElement = tag => new El(tag);
  doc.getElementById = id => doc.byId.get(id) || null;
  doc.addEventListener = (name, fn) => { (doc.listeners[name] ||= []).push(fn); };
  doc.removeEventListener = () => {};
  doc.querySelector = () => null;
  for (const id of ['lp-state', 'lp-groups', 'lp-total', 'lp-delete', 'lp-delete-title', 'lp-delete-body']) { const el = new El('div'); el.id = id; doc.body.append(el); }
  return doc;
}
const walk = (node, fn) => { fn(node); node.children.forEach(c => walk(c, fn)); };
const find = (root, pred) => { let hit = null; walk(root, n => { if (!hit && pred(n)) hit = n; }); return hit; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a late Delete answer for one LoRA does not close the dialog opened since for another, and the list still refreshes', async () => {
  // vavo, #44 (the same case on the LoRAs page): delete A, dismiss the dialog, open Delete for B, then A answers.
  const doc = fakeDom();
  const a = lora({id: 'a'.repeat(32), name: 'A'}), b = lora({id: 'b'.repeat(32), name: 'B'});
  let list = [a, b], release, lists = 0;
  const usage = {removes: {checkpoints: 1, size_bytes: 5, runs: 1}, dataset: null, blockers: [], comfy_checked: true};
  const screen = {active: true, onCleanup() {}, poll() {}, json: async (url, options = {}) => {
    if (url === '/api/lora-library') { lists += 1; return {loras: list}; }
    if (url.endsWith('/usage')) return usage;
    if (options.method === 'DELETE') { await new Promise(resolve => { release = resolve; }); list = [b]; return {status: 'deleted'}; }
    throw new Error(url);
  }};
  const window = {formatBytes: n => `${n} B`, addEventListener() {}, removeEventListener() {}};
  const location = {hash: '#loras'};
  vm.runInNewContext(file('js/lora-flow-logic.js'), {window});
  vm.runInNewContext(file('js/dom.js') + '\n' + file('js/loras.js'), {window, document: doc, setTimeout, CSS: {escape: s => s}, location, history: {replaceState(_, __, hash) { location.hash = hash; }}, formatBytes: window.formatBytes});
  for (const id of ['lp-page', 'lw-root']) { const el = doc.createElement('div'); el.id = id; doc.body.append(el); }
  await window.initLoras(screen);
  const dialog = doc.getElementById('lp-delete'), body = doc.getElementById('lp-delete-body');
  const openDelete = async target => {
    find(doc.body, n => n.dataset.key === `more:${target.id}`).click();
    find(doc.body, n => n.attrs.role === 'menuitem' && find(n, x => x.textContent === 'Delete…')).click();
    await tick();
  };
  await openDelete(a);
  find(body, n => n.dataset.act === 'confirm').click();
  dialog.close();  // The user dismisses A's dialog while A is still deleting.
  await openDelete(b);
  assert.equal(dialog.open, true);
  assert.match(doc.getElementById('lp-delete-title').textContent, /B/);
  const before = lists;
  release();
  await tick(); await tick();
  assert.equal(dialog.open, true, "A's answer must not close B's dialog");
  assert.match(doc.getElementById('lp-delete-title').textContent, /B/);
  assert.equal(find(body, n => n.dataset.act === 'confirm').disabled, false);
  assert.ok(lists > before, 'the list refreshes after A is deleted');
  assert.equal(find(doc.getElementById('lp-groups'), n => n.dataset.id === a.id), null);
});

test('errorText returns a string and falls back to the raw text', () => {
  const {lorasLogic: L} = load('loras');
  assert.equal(L.errorText(new Error('<html>Bad Gateway</html>')), '<html>Bad Gateway</html>');
  assert.equal(L.errorText(new Error('')), 'Error');
  assert.equal(L.errorText(new TypeError('Failed to fetch')), 'Failed to fetch');
  assert.equal(L.errorText(new Error('{"detail":"x"}')), 'x');
  assert.equal(L.errorText(new Error('{"detail":[{"msg":"a"},{"msg":"b"}]}')), 'a b');
});
