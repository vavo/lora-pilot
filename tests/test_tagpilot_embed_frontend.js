const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const origin = 'https://pilot.test';
function setup({dataset = 'portraits', trigger = 'ohwx', theme = 'light'} = {}) {
  const frameWindow = {sent: [], postMessage(message, target) { this.sent.push([message, target]); }};
  const frame = {contentWindow: frameWindow, listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; }};
  const els = new Map();
  const get = id => { if (!els.has(id)) els.set(id, {hidden: true, textContent: ''}); return els.get(id); };
  const handlers = {}, opened = [], local = [];
  let observe; const cleanups = [];
  const screen = {active: true, onCleanup: fn => { cleanups.push(fn); }};
  const html = {getAttribute: () => theme};
  const context = vm.createContext({
    JSON, URLSearchParams, Number, String, Object,
    MutationObserver: class { constructor(fn) { observe = fn; } observe() {} disconnect() {} },
    document: {documentElement: html, getElementById: get, querySelector: () => frame},
    window: {location: {origin}, pendingTagDataset: dataset, pendingTagTrigger: trigger, pendingTagImage: 'a.png',
      addEventListener: (name, fn) => { handlers[name] = fn; }, removeEventListener: name => { delete handlers[name]; },
      loadSection: name => opened.push(name), lorasTrain: arg => opened.push(['train', arg.dataset]), workspaceStatus: {setLocal: item => local.push(item)}},
  });
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/tagpilot.js', 'utf8'), context);
  context.window.initTagpilot(screen);
  const send = (data, extra = {}) => handlers.message({origin, source: frameWindow, data, ...extra});
  return {frame, frameWindow, handlers, opened, local, send, get, context, screen, cleanup: () => cleanups.forEach(fn => fn()), observe: () => observe(), html};
}
const progress = (extra = {}) => ({type: 'tagpilot:progress', dataset: 'portraits', done: 2, total: 8, failed: 0, state: 'running', ...extra});

test('a dataset loads the embed page with the current theme and shows a native header', () => {
  const t = setup({theme: 'dark'});
  assert.equal(t.frame.src, '/tagpilot/?embed=1&theme=dark');
  assert.equal(t.get('tagpilot-title').textContent, 'portraits');
  assert.equal(t.get('tagpilot-trigger').textContent, 'Trigger word: ohwx');
  assert.equal(t.get('tagpilot-head').hidden, false);
});

test('without a dataset the full app loads and no header shows', () => {
  const t = setup({dataset: null});
  assert.equal(t.frame.src, '/tagpilot/');
  assert.equal(t.get('tagpilot-head').hidden, true);
  t.send({type: 'tagpilot:ready', version: 1});
  assert.equal(t.frameWindow.sent.length, 0);
});

test('tagpilot:open is sent only after ready, to the page origin', () => {
  const t = setup();
  assert.equal(t.frameWindow.sent.length, 0);
  t.send({type: 'tagpilot:ready', version: 1});
  assert.equal(t.frameWindow.sent.length, 1);
  const [message, target] = t.frameWindow.sent[0];
  assert.equal(target, origin);
  assert.deepEqual({...message}, {type: 'tagpilot:open', dataset: 'portraits', trigger: 'ohwx', image: 'a.png'});
});

test('theme changes are forwarded after ready', () => {
  const t = setup();
  t.observe();
  assert.equal(t.frameWindow.sent.length, 0);
  t.send({type: 'tagpilot:ready', version: 1});
  t.observe();
  assert.equal(t.frameWindow.sent.at(-1)[0].type, 'tagpilot:theme');
  assert.equal(t.frameWindow.sent.at(-1)[1], origin);
});

test('wrong origin, wrong window, unknown type and oversize messages are ignored', () => {
  const t = setup();
  t.send(progress(), {origin: 'https://evil.test'});
  t.send(progress(), {source: {}});
  t.send({type: 'tagpilot:other'});
  t.send(progress({dataset: 'x'.repeat(5000)}));
  t.send('tagpilot:progress');
  t.send({type: 'tagpilot:ready'}, {origin: 'https://evil.test'});
  assert.equal(t.local.length, 0);
  assert.equal(t.frameWindow.sent.length, 0);
});

test('progress with bad fields is ignored', () => {
  const t = setup();
  for (const bad of [{done: -1}, {done: 1.5}, {total: '8'}, {failed: null}, {state: 'weird'}, {dataset: 7}]) t.send(progress(bad));
  t.send({type: 'tagpilot:done', dataset: 'portraits', done: 1, total: 1, failed: 0, state: 'running'});
  assert.equal(t.local.length, 0);
});

test('progress makes a tray item and done ends it', () => {
  const t = setup();
  t.send(progress());
  assert.deepEqual({...t.local[0]}, {id: 'tagpilot:portraits', kind: 'dataset', label: 'Captions · portraits',
    state: 'running', progress: 25, detail: '2 of 8 images'});
  t.send(progress({done: 4}));
  assert.equal(t.local[1].progress, 50);
  t.send({type: 'tagpilot:done', dataset: 'portraits', done: 8, total: 8, failed: 0, state: 'succeeded'});
  assert.equal(t.local.at(-1).state, 'succeeded');
  assert.equal(t.local.at(-1).progress, 100);
  const count = t.local.length;
  t.cleanup();
  assert.equal(t.local.length, count);
});

test('leaving the screen or reloading the frame during a batch ends the item as interrupted', () => {
  let t = setup();
  t.send(progress());
  t.cleanup();
  assert.equal(t.local.at(-1).state, 'interrupted');
  assert.equal(t.handlers.message, undefined);
  t = setup();
  t.send(progress());
  t.frame.listeners.load();
  assert.equal(t.local.at(-1).state, 'interrupted');
});

test('dataset names are never set as HTML', () => {
  const source = fs.readFileSync('apps/Portal/static/js/tagpilot.js', 'utf8');
  assert.equal(source.includes('innerHTML'), false);
  const t = setup({dataset: '<img src=x onerror=alert(1)>'});
  assert.equal(t.get('tagpilot-title').textContent, '<img src=x onerror=alert(1)>');
});

test('invalid dataset names open the full app', () => {
  for (const name of ['a/b', 'a\\b', '..', '.', '', 'a\nb', 'x'.repeat(201)]) assert.equal(setup({dataset: name}).frame.src, '/tagpilot/');
});

test('ControlPilot accepts the train handoff only from its active same-origin TagPilot frame', () => {
  const t = setup();
  const event = {type: 'tagpilot:train', dataset: '1_generated'};
  t.send(event, {origin: 'https://other.test'}); t.send(event, {source: {}});
  assert.equal(t.opened.length, 0);
  t.send(event);
  assert.deepEqual(JSON.parse(JSON.stringify(t.opened)), [['train', '1_generated']]);
  t.screen.active = false; t.send(event);
  assert.equal(t.opened.length, 1);
});

test('the full app from Datasets "Open TagPilot" (no dataset, no embed=1) keeps the train handoff', () => {
  const t = setup({dataset: null});
  assert.equal(t.frame.src, '/tagpilot/');
  t.send({type: 'tagpilot:train', dataset: 'portraits'});
  assert.deepEqual(JSON.parse(JSON.stringify(t.opened)), [['train', 'portraits']]);
  const html = fs.readFileSync('apps/TagPilot/index.html', 'utf8');
  // The vendored page shows the button in any same-origin parent frame, not only in embed mode.
  assert.match(html, /saveTrainingButton\.hidden = !\(this\.active && this\.sameOriginParent\(\)\)/);
  assert.match(html, /saveTrainingButton\.addEventListener\('click', \(\) => handleSaveToWorkspace\(true\)\)/);
});

test('mountTagpilot serves the page and a stage: the train message goes to the caller, not to the page route', () => {
  const t = setup();
  const calls = [];
  const iframe = {contentWindow: t.frameWindow, addEventListener() {}};
  const result = t.context.window.mountTagpilot(t.screen, {iframe, dataset: 'stage_ds', trigger: 'rdbt', onTrain: name => calls.push(name)});
  assert.equal(result.embed, true);
  assert.equal(iframe.src, '/tagpilot/?embed=1&theme=light');
  t.send({type: 'tagpilot:train', dataset: 'stage_ds'});
  assert.deepEqual(calls, ['stage_ds']);
  assert.equal(t.opened.length, 0, 'the stage mount never opens the old training page');
});

test('the Captions stage names the TagPilot train button "Continue to Runs"; the #tagpilot page sends no name', () => {
  const t = setup();
  t.send({type: 'tagpilot:ready', version: 1});
  assert.equal('next' in t.frameWindow.sent[0][0], false, 'the page route keeps TagPilot\'s own "Save & train"');
  const stage = setup();
  const iframe = {contentWindow: stage.frameWindow, addEventListener() {}};
  stage.frameWindow.sent.length = 0;
  stage.context.window.mountTagpilot(stage.screen, {iframe, dataset: 'stage_ds', trigger: 'rdbt', next: 'Continue to Runs', onTrain() {}});
  stage.send({type: 'tagpilot:ready', version: 1});
  assert.deepEqual({...stage.frameWindow.sent.at(-1)[0]}, {type: 'tagpilot:open', dataset: 'stage_ds', trigger: 'rdbt', next: 'Continue to Runs'});
  assert.match(fs.readFileSync('apps/Portal/static/js/lora-page.js', 'utf8'), /next: "Continue to Runs"/);
});

test('the vendored TagPilot has the caption editor and no "open guided training" label', () => {
  const html = fs.readFileSync('apps/TagPilot/index.html', 'utf8');
  assert.doesNotMatch(html, /open guided training/);
  for (const id of ['embed-tools', 'embed-trigger-toggle', 'embed-trigger-undo', 'embed-select-all', 'embed-bulk', 'embed-count']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /isButtonLabel\(data\.next\)/);
});
