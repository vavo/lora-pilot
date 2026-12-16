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
  assert.match(main, /if \(currentSection && !checked && window\.beforeSectionLeave\?\.\(`#\$\{section\}`\) === false\) \{/);
});

test('the real hook from lora-page.js survives main.js (script order of index.html): sidebar, typed #models and #loras/<other> ask', () => {
  const html = fs.readFileSync('apps/Portal/static/index.html', 'utf8');
  const order = [...html.matchAll(/<script src="\/js\/([a-z-]+\.js)/g)].map(m => m[1]);
  assert.ok(order.indexOf('lora-page.js') < order.indexOf('main.js'), 'lora-page.js loads before main.js');
  const lora = fs.readFileSync('apps/Portal/static/js/lora-page.js', 'utf8');
  // main.js is run second, after lora-page.js has set the hook, with the page on its Captions stage and 2 unsaved captions.
  const hook = lora.slice(lora.indexOf('  function leaving(hash)'), lora.indexOf('  window.loraPage = {show, hide};'));
  const {ctx, loaded, go, replaced} = page('loras');
  let asked = 0;
  const run = code => vm.runInContext(code, ctx);
  ctx.confirm = () => { asked++; return false; };
  ctx.P = {stage: 'captions', unsaved: () => 2, item: {id: 'abc'}};
  ctx.F = () => ({parseRoute: h => { const m = /^#loras\/(\w+)\/(\w+)/.exec(h); return m ? {view: 'item', id: m[1], stage: m[2]} : {view: 'list'}; }});
  ctx.window.confirm = ctx.confirm;
  run(hook.replace('window.beforeSectionLeave', 'window.beforeSectionLeave'));
  // the order of index.html: the hook is set first, then main.js runs and must not erase it
  const mainText = main.slice(main.indexOf('// A page may refuse to be left'));
  assert.doesNotMatch(main, /window\.beforeSectionLeave\s*=\s*null/);
  assert.equal(typeof ctx.window.beforeSectionLeave, 'function');
  go('#models');
  go('#loras/other/captions');
  assert.equal(asked, 2);
  assert.deepEqual(loaded, []);
  assert.deepEqual(replaced, ['#loras', '#loras']);
  assert.equal(ctx.window.beforeSectionLeave('#models'), false, 'a sidebar click goes through loadSection, which asks the same hook');
  assert.equal(asked, 3);
  assert.ok(mainText.length > 0);
});

test('a refused loadSection clears the one-shot hand-offs, so a later visit does not use them', async () => {
  const names = ['pendingGenerateLora', 'pendingTrainingRun', 'pendingGenerateJob', 'pendingDatasetJob'];
  const ctx = vm.createContext({sectionOfHash: () => 'loras', location: {hash: '#loras'}, history: {pushState() {}, replaceState() {}}, controlPilotUnlocked: true, contentEl: {}, currentSection: 'loras', viewMap: {models: {}}});
  ctx.window = ctx;
  const start = main.indexOf('async function loadSection');
  vm.runInContext(main.slice(start, main.indexOf('\n  activeScreen?.dispose();', start)) + '\n  return true;\n}', ctx);
  let answer = false;
  ctx.beforeSectionLeave = () => answer;
  for (const name of names) ctx[name] = `${name}-value`;
  assert.equal(await ctx.loadSection('models'), false);
  for (const name of names) assert.equal(ctx[name], null, `${name} is cleared`);
  // when the user agrees, nothing is cleared here: the section reads them
  answer = true;
  for (const name of names) ctx[name] = 'keep';
  assert.equal(await ctx.loadSection('models'), true);
  for (const name of names) assert.equal(ctx[name], 'keep');
});
