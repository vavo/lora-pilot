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

test('the Datasets library shows usage, a menu and a delete that names the LoRAs', () => {
  const {datasetsLogic: D} = load('datasets');
  const d = {name: '1_robot', display: 'Robot', images: 12, size_bytes: 2048, modified: 0, used_by: [{id: '1', name: 'Red robot'}, {id: '2', name: 'Blue robot'}]};
  assert.equal(D.datasetUsedLine(d), 'Used by 2 LoRAs');
  assert.equal(D.datasetUsedLine({...d, used_by: [{id: '1', name: 'A'}]}), 'Used by 1 LoRA');
  assert.equal(D.datasetUsedLine({...d, used_by: []}), 'Not used');
  assert.equal(D.datasetMeta(d), '12 images · 2048 B');
  assert.match(D.datasetDeleteText(d), /2 LoRAs used it: Red robot, Blue robot\. They keep their files\./);
  assert.equal(D.datasetDeleteText({used_by: []}), 'No LoRA uses it.');
  assert.equal(D.datasetMatches(d, 'ROB'), true);
  assert.equal(D.datasetMatches(d, 'zzz'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(D.datasetNextStep({images: 0}))), {text: 'Add images', tone: ''});
  assert.equal(D.dsAgo(Date.now() / 1000 - 3 * 86400), '3 days ago');
  const js = file('js/datasets.js');
  for (const text of ['"Captions"', '"Rename"', '"Duplicate"', '"Train"', '"Delete…"', '/duplicate`']) assert.ok(js.includes(text), text);
  assert.match(js, /function openTagpilotDataset\(name, image = '', fromBuilder = false\) \{\n(?:  .*\n)*?  window\.pendingTagDataset = name;/);
  const html = file('views/datasets.html');
  assert.match(html, /<h1>Datasets<\/h1>/);
  for (const id of ['ds-search', 'ds-new', 'db-open', 'ds-upload-open', 'dataset-builder', 'first-lora-guide', 'dp-root', 'dl-new']) assert.ok(html.includes(`id="${id}"`), id);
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
  for (const id of ['ds-status', 'ds-list', 'ds-count', 'ds-note', 'dl-delete', 'dl-delete-title', 'dl-delete-body']) { const el = new El('div'); el.id = id; doc.body.append(el); }
  return doc;
}
const walk = (node, fn) => { fn(node); node.children.forEach(c => walk(c, fn)); };
const find = (root, pred) => { let hit = null; walk(root, n => { if (!hit && pred(n)) hit = n; }); return hit; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a late Delete answer for dataset A does not close the dialog opened since for B, and the list still refreshes', async () => {
  // vavo, #44: delete A, dismiss the dialog, open Delete for B, then A answers.
  const doc = fakeDom();
  const a = {name: '1_alpha', display: 'Alpha', images: 2, size_bytes: 1, used_by: []}, b = {name: '1_beta', display: 'Beta', images: 3, size_bytes: 1, used_by: []};
  let list = [a, b], release, lists = 0;
  const screen = {active: true, onCleanup() {}, latest() { return screen; }, json: async (url, options = {}) => {
    if (url === '/api/datasets') { lists += 1; return list; }
    if (options.method === 'DELETE') { await new Promise(resolve => { release = resolve; }); list = [b]; return {status: 'deleted'}; }
    throw new Error(url);
  }};
  const window = {formatBytes: n => `${n} B`, firstLora: {init() {}}};
  vm.runInNewContext(file('js/datasets.js'), {window, document: doc, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: window.formatBytes});
  await window.initDatasets(screen);
  const dialog = doc.getElementById('dl-delete'), body = doc.getElementById('dl-delete-body'), title = doc.getElementById('dl-delete-title');
  const openDelete = target => {
    find(doc.body, n => n.dataset.key === `more:${target.name}`).click();
    find(doc.body, n => n.attrs.role === 'menuitem' && find(n, x => x.textContent === 'Delete…')).click();
  };
  openDelete(a);
  find(body, n => n.dataset.act === 'confirm').click();
  dialog.close();  // The user dismisses A's dialog while A is still deleting.
  openDelete(b);
  assert.equal(dialog.open, true);
  assert.match(title.textContent, /Beta/);
  const before = lists;
  release();
  await tick(); await tick();
  assert.equal(dialog.open, true, "A's answer must not close B's dialog");
  assert.match(title.textContent, /Beta/);
  assert.equal(find(body, n => n.dataset.act === 'confirm').disabled, false);
  assert.ok(lists > before, 'the list refreshes after A is deleted');
  assert.equal(find(doc.getElementById('ds-list'), n => n.attrs['data-name'] === a.name), null);
  assert.match(doc.getElementById('ds-note').textContent, /Deleted Alpha/);
});

test('a row opens its dataset page with a next-step pill; New dataset asks for a name in a dialog and opens the new page', async () => {
  const doc = fakeDom();
  const empty = {name: '1_empty', display: 'Empty', images: 0, size_bytes: 0, used_by: []}, part = {name: '1_part', display: 'Part', images: 4, captioned_images: 1, size_bytes: 1, used_by: []}, full = {name: '1_full', display: 'Full', images: 4, captioned_images: 4, size_bytes: 1, used_by: []};
  const posts = [];
  const screen = {active: true, onCleanup() {}, latest() { return screen; }, json: async (url, o = {}) => {
    if (url === '/api/datasets') return [empty, part, full];
    if (url === '/api/datasets/create') { posts.push(JSON.parse(o.body)); return {path: '/workspace/datasets/1_brand'}; }
    throw new Error(url);
  }};
  const window = {formatBytes: n => `${n} B`, firstLora: {init() {}}};
  const opened = [];
  for (const id of ['ds-new', 'dl-new-form', 'dl-new-cancel', 'dl-new-create', 'dl-new-error']) { const el = doc.createElement('div'); el.id = id; doc.body.append(el); }
  const dialog = doc.createElement('dialog'); dialog.id = 'dl-new'; doc.body.append(dialog);
  const name = doc.createElement('input'); name.id = 'dl-new-name'; doc.body.append(name);
  vm.runInNewContext(file('js/datasets.js'), {window, document: doc, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: window.formatBytes});
  await window.initDatasets(screen);
  window.datasetsOpen = hash => opened.push(hash);
  const pill = n => find(doc.getElementById('ds-list'), x => x.attrs['data-next'] === n);
  assert.equal(pill('1_empty').textContent, 'Add images'); assert.equal(pill('1_empty').className, 'lp-status');
  assert.equal(pill('1_part').textContent, 'Caption 3'); assert.match(pill('1_part').className, /warn/);
  assert.equal(pill('1_full').textContent, 'Captioned'); assert.match(pill('1_full').className, /ok/);
  assert.equal(find(doc.getElementById('ds-list'), n => n.dataset.key && n.dataset.key.startsWith('use:')), null, 'no Use in a new LoRA button in a row');
  find(doc.getElementById('ds-list'), n => n.dataset.key === 'open:1_part').click();
  assert.deepEqual(opened.pop(), '#datasets/1_part');
  doc.getElementById('ds-new').click();
  assert.equal(dialog.open, true);
  name.value = 'brand';
  doc.getElementById('dl-new-form').listeners.submit[0]({preventDefault() {}});
  await tick(); await tick();
  assert.deepEqual(posts, [{name: 'brand'}]);
  assert.deepEqual(opened.pop(), '#datasets/1_brand');
  assert.equal(dialog.open, false);
});
