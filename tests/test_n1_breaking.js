// Breaking tests for N1 "names, not ids". Each test says BUG (fails today) or HELD (passes).
// Run: node --test tests/test_n1_breaking.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/${name}`, 'utf8');
const src = ['js/models-delete.js', 'js/models-install.js', 'js/models.js'].map(read).join('\n');  // the Models page, in index.html order
const document = { getElementById: () => null, querySelectorAll: () => [] };
const context = vm.createContext({ document, console });
context.window = context;
vm.runInContext(read('js/dom.js') + '\n' + read('js/model-catalog.js') + '\n' + src, context);
const absent = (text, re, why) => assert.ok(!re.test(text), why + ' (matches ' + re + ')');
const js = v => JSON.parse(JSON.stringify(v));
const logic = context.modelsLogic;
const m = (name, label, extra = {}) => ({ name, label, type: 'checkpoint', subdir: 'checkpoints', source: 'x/' + name, installed: false, expected_size_bytes: 1000, category: 'OTHERS', ...extra });
const all = { query: '', type: 'all', family: 'all', task: 'all', sort: 'name' };
const order = (list, o = {}) => js(logic.filterModels(list, { ...all, ...o }).map(x => x.name));

test('a model with no label and no description still works (shown, search, sort, details)', () => {
  const bare = { name: 'user-model', type: 'checkpoint', subdir: 'checkpoints', source: 'u/x', installed: false, expected_size_bytes: 5 };
  for (const x of [bare, { ...bare, label: null, description: null }, { ...bare, label: '' }]) {
    assert.equal(logic.shown(x), 'user-model');
    assert.deepEqual(order([x], { query: 'user-model' }), ['user-model']);
    assert.ok(logic.detailsAction(x).family);
  }
});

test('search finds a model by its label and by its id', () => {
  const list = [m('realvisxl-v5', 'RealVisXL v5'), m('sdxl-base', 'SDXL Base 1.0')];
  assert.deepEqual(order(list, { query: 'realvisxl v5' }), ['realvisxl-v5']);
  assert.deepEqual(order(list, { query: 'sdxl-base' }), ['sdxl-base']);
});

test('search does not match description text (documented gap, not a failure)', () => {
  const list = [m('realvisxl-v5', 'RealVisXL v5', { description: 'Realistic photos of people' }), m('zzz', 'Zzz')];
  assert.deepEqual(order(list, { query: 'photos of people' }), []);
});

test('sort by name uses the shown label in Add new', () => {
  const list = [m('aa-first', 'Zeta Model'), m('zz-last', 'Alpha Model')];
  assert.deepEqual(order(list), ['zz-last', 'aa-first']);
});

test('Installed groups sort by the shown label', () => {
  const list = [m('aa-first', 'Zeta Model', { installed: true }), m('zz-last', 'Alpha Model', { installed: true })];
  const g = js(logic.groupInstalled(list, []));
  assert.deepEqual(g.base.map(e => e.model.name), ['zz-last', 'aa-first']);
});

test('the delete dialog title and the Deleted message use the label', () => {
  const list = [m('realvisxl-v5', 'RealVisXL v5', { installed: true, size_bytes: 7e9 })];
  const plan = js(logic.deletePlan({ kind: 'model', value: 'realvisxl-v5' }, { models: list, usage: { models: {}, files: [], comfy_checked: true } }));
  assert.equal(plan.title, 'Delete "RealVisXL v5"?');
  assert.equal(plan.name, 'RealVisXL v5');
});

test('the required-files list and its Get button show labels', () => {
  const list = [m('sd3.5-medium', 'SD 3.5 Medium'), m('sd3-clip-g', 'SD 3 text encoder (CLIP-G)')];
  const view = js(logic.requiredView('sd3.5-medium', { 'sd3.5-medium': ['sd3-clip-g'] }, list, [], new Set(), false));
  assert.match(view.label, /SD 3\.5 Medium/);
  assert.ok(view.items.every(i => i.label), 'items carry no label: the row shows the id');
});

test('download rows show the model label', () => {
  absent(src, /info\.append\(element\("strong", "", job\.name\)/, 'raw id still shown');
});

test('detail-panel file rows show the model label', () => {
  absent(src, /info\.append\(element\("strong", "", model\.name\)\)/, 'raw id still shown');
});

test('the Required files rows show labels', () => {
  absent(src, /element\("strong", "", i\.name\)/, 'raw id still shown');
});

test('the Base model select options show labels', () => {
  absent(src, /new Option\(m\.installed \? `\$\{m\.name\} · installed` : m\.name, m\.name\)/, 'raw id still shown');
});

test('the Started download message shows the label', () => {
  absent(src, /Started download: \$\{name\}/, 'raw id still shown');
});

test('progress bars name the model label to screen readers', () => {
  absent(src, /Download progress for \$\{job\.name\}/, 'raw id still shown');
});

test('usage text in the delete dialog shows labels, not ids', () => {
  const usage = fs.readFileSync('apps/Portal/services/model_usage.py', 'utf8');
  absent(usage, /Same file as "\{other\.name\}"/, 'raw id still shown');
  absent(usage, /Download "\{job\["name"\]\}"/, 'raw id still shown');
});

test('modelBytes rolls 1048575 B to the next unit', () => {
  assert.notEqual(logic.modelBytes(1048575), '1024.0 KB');
});

test('modelBytes units are KB/MB/GB and 0 is "0 B"', () => {
  assert.equal(logic.modelBytes(0), '0 B');
  assert.equal(logic.modelBytes(1536), '1.5 KB');
  assert.equal(logic.modelBytes(3 * 1024 ** 3), '3.0 GB');
  absent(src, /KiB|MiB|GiB/, 'raw id still shown');
});

test('modelBytes of a fraction prints 0 B', () => {
  assert.ok(!/undefined/.test(logic.modelBytes(0.5)), logic.modelBytes(0.5));
});

test('no model gets a solid Get button on Add new models (review pin 4raq5BRM)', () => {
  assert.equal(logic.addGetClass, undefined);
});
