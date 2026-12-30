const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');
const plain = v => JSON.parse(JSON.stringify(v));

const flowWindow = {};
vm.runInNewContext(read('lora-flow-logic'), {window: flowWindow});
const flow = flowWindow.loraFlowLogic;
const lora = (extra = {}) => ({id: 'a'.repeat(32), name: 'L', source: 'trained', status: 'draft', dataset: 'd', ...extra});

test('pinned LoRAs: a running run or a running build; none for a bad answer', () => {
  const run = lora({id: 'r', status: 'training', latest_run: {status: 'running', progress: 40, remaining_seconds: 720}});
  const build = lora({id: 'b', builder: {id: 'j', status: 'generating', phase: 'main', made: 3, total: 10, trial_approved: true}});
  const paused = lora({id: 'p', builder: {id: 'j', status: 'paused', made: 3, total: 10}});
  const idle = lora({id: 'i'});
  const downloaded = lora({id: 'd', source: 'downloaded', status: 'training'});
  assert.deepEqual(plain(flow.pinned([idle, build, paused, run, downloaded])).map(l => l.id), ['b', 'r']);
  for (const bad of [undefined, null, {}, 'x', [null, 3]]) assert.deepEqual(plain(flow.pinned(bad)), []);
  assert.deepEqual(plain(flow.pinInfo(run)), {stage: 'Training', percent: 40, eta: '~12 min'});
  assert.equal(flow.pinInfo(lora({status: 'training', latest_run: {status: 'running', progress: null}})).eta, '');
  assert.equal(flow.pinInfo(lora({status: 'training', latest_run: {status: 'running', progress: 5, remaining_seconds: 'soon'}})).eta, '');
  assert.equal(flow.pinInfo(build).stage, 'Making 3 of 10');
});

const modelsWindow = {formatBytes: n => `${n}`};
vm.runInNewContext(read('dom') + '\n' + read('model-catalog') + '\n' + read('models-delete') + '\n' + read('models-install') + '\n' + read('models'), {window: modelsWindow, document: {getElementById: () => null, querySelectorAll: () => []}, console});
const G = 1024 ** 3;
test('disk card numbers; a missing field or failed read is "not checked", never 0 or NaN', () => {
  const {diskView} = modelsWindow.modelsLogic;
  const storage = {categories: [{name: 'Models', size_bytes: 40 * G}, {name: 'Datasets', size_bytes: 5 * G}, {name: 'Outputs', size_bytes: 5 * G}, {name: 'Caches', size_bytes: G}],
    disk: {total: 100 * G, free: 40 * G, used: 60 * G, estimated: true, note: ''}};
  const v = plain(diskView(storage));
  assert.equal(v.total, 100 * G); assert.equal(v.free, 40 * G); assert.equal(v.estimated, true);
  assert.deepEqual([v.models, v.mine, v.system], [40 * G, 10 * G, 10 * G]);
  assert.deepEqual(v.pct, {models: 40, mine: 10, system: 10});
  assert.equal(diskView({...storage, disk: {...storage.disk, estimated: false}}).estimated, false);
  const bad = [null, undefined, {}, {categories: []}, {categories: [], disk: {}}, {...storage, disk: {total: 100 * G, free: null}}, {...storage, disk: {total: 0, free: 0}},
    {...storage, disk: {total: NaN, free: 1}}, {...storage, disk: {total: 100, free: 200}}, {disk: storage.disk}, {...storage, categories: 'x'}, {...storage, categories: []}];
  for (const b of bad) assert.equal(diskView(b), null, JSON.stringify(b));
  // A part that was not read gives "not checked", not a wrong split; a null entry does not throw.
  for (const categories of [[{name: 'Models', size_bytes: 'x'}, {name: 'Datasets'}], storage.categories.filter(c => c.name !== 'Models')])
    assert.equal(diskView({...storage, categories}), null);
  assert.equal(diskView({...storage, categories: [null, 7, ...storage.categories]}).models, 40 * G);
  assert.match(diskView(storage).note, /estimate/);
  assert.equal(diskView({...storage, disk: {...storage.disk, estimated: true, note: 'From the volume size.'}}).note, 'From the volume size.');
  assert.equal(diskView({...storage, disk: {...storage.disk, estimated: false}}).note, '');
});

test("Generate's first pick: the saved model when installed, else today's default", () => {
  const ctx = {document: {getElementById: () => null}, console, setTimeout, clearTimeout};
  ctx.window = ctx;
  vm.runInNewContext(read('utils') + '\n' + read('dom') + '\n' + read('screen-lifecycle') + '\n' + read('generate'), ctx);
  const fam = (id, models, missing = []) => ({id, label: id, missing, base_models: models.map(([m, installed]) => ({id: m, label: m, installed}))});
  const state = {options: {families: [fam('sdxl', [['realvisxl-v5', true], ['sdxl-base', false]]), fam('sd15', [['v1-5', true]]), fam('flux1', [['flux1-dev', true]], ['flux-t5'])]}};
  const pick = id => { const p = ctx.generatePage.startingPick(state, id); return p && [p.family.id, p.model]; };
  assert.deepEqual(pick('v1-5'), ['sd15', 'v1-5']);
  assert.deepEqual(pick('realvisxl-v5'), ['sdxl', 'realvisxl-v5']);
  for (const id of ['sdxl-base', 'flux1-dev', 'gone', '', null, undefined, 7, ['v1-5'], {}]) assert.equal(pick(id), null, String(id));
});

test('pinned progress is a percent 0..100; an odd value or 0 s left shows no number', () => {
  const at = latest_run => flow.pinInfo(lora({status: 'training', latest_run: {status: 'running', ...latest_run}}));
  for (const progress of ['abc', NaN, Infinity, {}, null]) assert.equal(at({progress}).percent, null);
  assert.equal(at({progress: 150}).percent, 100); assert.equal(at({progress: -5}).percent, 0);
  assert.equal(at({progress: 50, remaining_seconds: 0}).eta, '');
});

test('a stale pinned card drops "Safe to leave"; a saved starting model that is not installed survives a save', () => {
  const loras = read('loras'), settings = read('settings');
  assert.match(loras, /L\.error \? null : h\("span", \{class: "lp-safe"/);
  assert.match(settings, /\(not installed; Generate uses Automatic\)/);
  assert.match(settings, /els\.startModel\.value = typeof current === "string" && current \? current : ""/);
});
