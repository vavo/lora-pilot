const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// main.js's hashchange listener on a page that shows `current`. loadSection only records the section.
const main = fs.readFileSync('apps/Portal/static/js/main.js', 'utf8');
function page(current) {
  const listeners = [], loaded = [];
  const replaced = [], checked = [];
  const ctx = vm.createContext({URL, history: {replaceState: (a, b, hash) => { replaced.push(hash); ctx.location.hash = hash; }}, location: {hash: `#${current}`}, currentSection: current, loadSection: (section, options) => { loaded.push(section); if (options?.checked) checked.push(section); ctx.currentSection = section; }});
  ctx.window = ctx;
  ctx.addEventListener = (event, fn) => { if (event === 'hashchange') listeners.push(fn); };
  vm.runInContext(main.slice(0, main.indexOf('\n', main.indexOf('const sections'))), ctx);
  ctx.sections = vm.runInContext('sections', ctx);
  const start = main.indexOf('function sectionOfHash');
  vm.runInContext(main.slice(start, main.indexOf('\n});', start) + 4), ctx);
  const go = hash => { const oldURL = `http://x/${ctx.location.hash}`; ctx.location.hash = hash; listeners.forEach(fn => fn({oldURL, stopImmediatePropagation() {}})); };
  return {ctx, loaded, go, replaced, checked};
}

test('Back or a typed hash to another section opens that section', () => {
  for (const section of ['dashboard', 'generate', 'models', 'gallery', 'services', 'settings', 'docs']) {
    const {loaded, go} = page(section === 'dashboard' ? 'generate' : 'dashboard');
    go(`#${section}`);
    assert.deepEqual(loaded, [section], section);
  }
});

test('a deep link of a section opens it once, with its route kept', () => {
  const {ctx, loaded, go} = page('dashboard');
  go('#models/add');
  go('#settings/spending');
  go('#gallery?q=fox');
  assert.deepEqual(loaded, ['models', 'settings', 'gallery']);
  assert.equal(ctx.location.hash, '#gallery?q=fox');
});

test('#storage opens the Storage tab of Settings, #mediapilot the Gallery', () => {
  const {ctx, loaded, go} = page('dashboard');
  go('#storage');
  assert.equal(ctx.pendingSettingsTab, 'storage');
  go('#mediapilot');
  assert.deepEqual(loaded, ['settings', 'gallery']);
});

test('a hash inside the open section does not load it again', () => {
  const {loaded, go} = page('models');
  go('#models/add');
  go('#models');
  assert.deepEqual(loaded, []);
});

test('an unknown hash or an anchor changes nothing', () => {
  const {loaded, go} = page('dashboard');
  for (const hash of ['', '#', '#nope', '#__proto__', '#constructor', '#toString']) go(hash);
  assert.deepEqual(loaded, []);
});

test('#loras and #datasets routes still go through their sections', () => {
  const {ctx, loaded, go} = page('dashboard');
  go('#loras/abc/train');
  assert.equal(ctx.pendingLorasRoute, '#loras/abc/train');
  go('#loras');  // loras.js handles routes inside the section
  go('#datasets/1_robot/captions');
  assert.equal(ctx.pendingDatasetsRoute, '#datasets/1_robot/captions');
  assert.deepEqual(loaded, ['loras', 'datasets']);
  const fresh = page('dashboard');
  fresh.go('#datasets');
  assert.deepEqual(fresh.loaded, ['datasets']);
  assert.equal(fresh.ctx.pendingDatasetsRoute, undefined);
  let routed = 0;
  const open = page('datasets');
  open.ctx.datasetsRoute = () => routed++;
  open.go('#datasets');
  assert.equal(routed, 1);
  assert.deepEqual(open.loaded, []);
});

test('a move to another section adds one history entry; the first load adds none', () => {
  const body = main.slice(main.indexOf('async function loadSection'), main.indexOf('activeScreen?.dispose()'));
  assert.match(body, /if \(currentSection && sectionOfHash\(location\.hash\) !== section\) history\[sectionOfHash\(location\.hash\) \? "pushState" : "replaceState"\]\(null, "", `#\$\{section\}`\)/);
  // A dataset page opened from another section keeps the section before it in the history.
  assert.match(fs.readFileSync('apps/Portal/static/js/datasets.js', 'utf8'), /window\.datasetsOpen = [\s\S]*?history\.pushState\(null, "", hash\)/);
});

test('while LoRAs or Datasets still load, the newest hash is the route they open', () => {
  const {ctx, loaded, go} = page('dashboard');
  go('#loras/abc/train');
  go('#loras/def/captions');
  assert.equal(ctx.pendingLorasRoute, '#loras/def/captions');
  go('#datasets/1_robot');
  go('#datasets/10_robot/captions');
  assert.equal(ctx.pendingDatasetsRoute, '#datasets/10_robot/captions');
  assert.deepEqual(loaded, ['loras', 'datasets']);
});

test('a page that refuses to be left keeps the old hash and loads nothing (Back to #datasets, a typed hash)', () => {
  const {ctx, loaded, go, replaced} = page('loras');
  const asked = [];
  ctx.beforeSectionLeave = hash => { asked.push(hash); return false; };
  go('#datasets/x');
  go('#models');
  assert.deepEqual(loaded, []);
  assert.deepEqual(asked, ['#datasets/x', '#models']);
  assert.deepEqual(replaced, ['#loras', '#loras']);
});

test('a page that allows leaving lets the section load, already asked once', () => {
  const {ctx, loaded, go, checked} = page('loras');
  ctx.beforeSectionLeave = () => true;
  go('#models');
  go('#datasets/x');
  assert.deepEqual(loaded, ['models', 'datasets']);
  assert.deepEqual(checked, ['models', 'datasets']);
});

test('loadSection asks the page first, so Generate with this LoRA is covered too', () => {
  assert.match(main, /if \(currentSection && !checked && window\.beforeSectionLeave\?\.\(`#\$\{section\}`\) === false\) return false;/);
});
