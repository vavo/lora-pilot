// v6 N2: New LoRA base-model cards and the Generate LoRA tile grid.
// Run from the repo root: node --test tests/test_v6_n2.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');

// A small fake DOM. Removing the focused node from the tree drops focus, as a browser does.
function fakeDom() {
  const doc = {activeElement: null, byId: new Map()};
  const attached = el => { for (let x = el; x; x = x.parent) if (x === doc.body) return true; return false; };
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.listeners = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.style = {}; this._cls = new Set(); this.className = ''; }
    get classList() { const el = this; return { add: n => el._cls.add(n), remove: n => el._cls.delete(n), toggle: (n, on) => { on ? el._cls.add(n) : el._cls.delete(n); }, contains: n => el._cls.has(n) || el.className.split(' ').includes(n) }; }
    set id(v) { this._id = v; doc.byId.set(v, this); }
    get id() { return this._id; }
    append(...nodes) { for (const n of nodes) { if (typeof n === 'string') { this.textContent += n; continue; } n.parent = this; this.children.push(n); } }
    prepend(n) { n.parent = this; this.children.unshift(n); }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parent = null;
      this.children = [];
      this.append(...nodes);
      if (doc.activeElement && !attached(doc.activeElement)) doc.activeElement = doc.body;
    }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; }
    focus() { doc.activeElement = this; }
    click() { (this.listeners.click || []).forEach(fn => fn({target: this})); }
    fire(name, event = {}) { (this.listeners[name] || []).forEach(fn => fn({target: this, ...event})); }
  }
  doc.body = new El('body');
  doc.createElement = tag => new El(tag);
  doc.getElementById = id => doc.byId.get(id) || null;
  const ids = ['gen-page', 'gen-form', 'gen-loading', 'gen-error', 'gen-error-text', 'gen-empty', 'gen-empty-title', 'gen-empty-text', 'gen-empty-go', 'gen-note-dl', 'gen-note-train',
    'gen-note-comfy', 'gen-note-comfy-text', 'gen-start-comfy', 'gen-retry', 'gen-live', 'gen-stage', 'gen-hist-wrap', 'gen-hist', 'gen-hist-count'];
  for (const id of ids) { const el = new El('div'); el.id = id; doc.body.append(el); }
  return doc;
}
const walk = (node, fn) => { fn(node); node.children.forEach(c => walk(c, fn)); };
const find = (root, pred) => { let hit = null; walk(root, n => { if (!hit && pred(n)) hit = n; }); return hit; };
const findAll = (root, pred) => { const hits = []; walk(root, n => pred(n) && hits.push(n)); return hits; };
const byKey = (root, key) => find(root, n => n.dataset.key === key);
const textOf = node => [node.textContent || '', ...node.children.map(textOf)].join(' ');

const family = (id, label, defaults, models, missing = []) => ({id, label, defaults, missing, base_models: models});
const OPTIONS = {comfy: true, samplers: ['euler', 'dpmpp_2m'], schedulers: ['normal', 'karras'], families: [
  family('sdxl', 'SDXL', {width: 1024, height: 1024, steps: 30, cfg: 4.5, sampler: 'euler_ancestral', scheduler: 'karras', guidance: null, negative: true}, [{id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}]),
  family('sd15', 'SD 1.5', {width: 512, height: 512, steps: 25, cfg: 4.5, sampler: 'euler_ancestral', scheduler: 'karras', guidance: null, negative: true}, [{id: 'v1-5', label: 'SD 1.5', installed: true}]),
  family('flux1', 'FLUX.1', {width: 1024, height: 1024, steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple', guidance: 3.5, negative: false}, [{id: 'flux1-dev', label: 'FLUX.1 dev', installed: true}]),
]};
const LORAS = [
  {name: 'a-sdxl.safetensors', label: 'a-sdxl', family: 'sdxl', family_label: 'SDXL', trigger_words: ['axlword'], size_bytes: 1},
  {name: 'b-sd15.safetensors', label: 'b-sd15', family: 'sd15', family_label: 'SD 1.5', trigger_words: [], size_bytes: 1},
  {name: 'c-unknown.safetensors', label: 'c-unknown', family: null, family_label: null, trigger_words: [], size_bytes: 1},
];
const A = 'a'.repeat(32), B = 'b'.repeat(32);
const job = (extra = {}) => ({id: A, status: 'running', created_at: 't', finished_at: null, label: 'RealVisXL v5', warnings: [], error: null, image_url: null, gallery: null, step: 3, steps_total: 30, stale: false,
  request: {family: 'sdxl', base_model: 'realvisxl-v5', prompt: 'a fox, photo, natural light, sharp focus', negative: '', loras: [{name: 'a-sdxl.safetensors', strength: 0.8, trigger: true}], width: 1024, height: 1024, steps: 30, cfg: 7, guidance: null, sampler: 'euler', scheduler: 'normal', seed: 5, final_prompt: 'x'}, ...extra});

async function mount(overrides = {}, crypto = undefined) {
  const doc = fakeDom();
  const calls = [], answers = {library: [], jobs: [], comfy: {status: 'running'}, activity: {items: []}, options: structuredClone(OPTIONS), loras: {loras: LORAS}, ...overrides};
  const state = {failJobs: false};
  const fetchJson = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({url, method, body: opts.body ? JSON.parse(opts.body) : undefined});
    const key = url === '/api/lora-library' ? 'library' : url === '/api/generate/jobs' && method === 'GET' ? 'jobs' : url === '/api/comfy/status' ? 'comfy' : url === '/api/activity' ? 'activity'
      : url === '/api/generate/options' ? 'options' : url === '/api/loras' ? 'loras' : `${url}:${method}`;
    if (key === 'jobs' && state.failJobs) throw new Error('offline');
    const answer = answers[key];
    if (typeof answer === 'function') return answer(opts.body ? JSON.parse(opts.body) : undefined);
    if (key === 'jobs') return {jobs: answers.jobs};
    if (answer === undefined) throw new Error('unexpected ' + key);
    return answer;
  };
  const context = vm.createContext({document: doc, console, setTimeout, clearTimeout, AbortController, DOMException, URL, Intl, Number, Math, JSON, Date, Promise, RegExp,
    crypto: crypto || {getRandomValues: a => require('node:crypto').randomFillSync(a)}, confirm: () => true});
  context.window = context;
  vm.runInContext(read('utils') + '\n' + read('dom') + '\n' + read('screen-lifecycle') + '\n' + read('generate'), context);
  context.fetchJson = fetchJson; // utils.js defines the real one; the test replaces it.
  const screen = context.createScreenLifecycle();
  screen.poll = () => {}; // The tests call the refresh functions themselves.
  await context.initGenerate(screen);
  return {context, doc, calls, answers, state, page: context.generatePage};
}

// ---------- Generate: the LoRA tile grid ----------
const loraFiles = [
  {name: 'robot-a.safetensors', label: 'red_robot · SDXL', family: 'sdxl', family_label: 'SDXL', trigger_words: [], size_bytes: 1},
  {name: 'robot-b.safetensors', label: 'red_robot · Trigger: rdbt', family: 'sdxl', family_label: 'SDXL', trigger_words: ['rdbt'], size_bytes: 1},
  {name: 'dl.safetensors', label: 'dl', family: 'sdxl', family_label: 'SDXL', trigger_words: [], size_bytes: 1},
  {name: 'old-sd15.safetensors', label: 'old', family: 'sd15', family_label: 'SD 1.5', trigger_words: [], size_bytes: 1},
];
const record = (extra = {}) => ({id: 'r1', name: 'Red robot', source: 'trained', files: ['robot-a.safetensors', 'robot-b.safetensors'], checkpoint: {file: 'robot-b.safetensors'},
  dataset_info: {name: '1_robot', missing: false, preview_files: ['p1.jpg']}, ...extra});
const form = t => t.doc.getElementById('gen-form');
const tiles = t => findAll(form(t), n => n.tag === 'button' && (n.className || '').includes('gen-tile'));
const tileTitles = t => tiles(t).map(n => n.children[1].children[0].textContent);

test('two files of one library record give one tile; a click adds the record checkpoint file; another family has no tile', async () => {
  const t = await mount({loras: {loras: loraFiles}, library: {loras: [record(), {id: 'r2', name: 'Downloaded one', source: 'downloaded', files: ['dl.safetensors'], checkpoint: {file: 'dl.safetensors'}, dataset_info: null}]}});
  assert.deepEqual(tileTitles(t), ['No LoRA', 'Red robot', 'Downloaded one']);
  assert.match(textOf(form(t)), /Trained here/);
  assert.match(textOf(form(t)), /Downloaded/);
  assert.equal(tiles(t)[0].attrs['aria-pressed'], 'true');
  assert.ok(findAll(form(t), n => n.tag === 'img').some(i => i.src === '/api/datasets/1_robot/preview?file=p1.jpg'));
  assert.equal(findAll(form(t), n => n.tag === 'input' && n.placeholder === 'Or search all 2 LoRAs').length, 1);
  assert.equal(tiles(t)[1].title, 'Red robot', 'the full name is in the title');
  tiles(t)[1].click();
  assert.equal(JSON.stringify(t.page.state().form.chain.map(c => [c.name, c.strength])), JSON.stringify([['robot-b.safetensors', 1]]));
  assert.equal(tiles(t).length, 0, 'a chain shows rows and no grid');
});

test('a failed /api/lora-library still shows tiles from /api/loras, with letter tiles', async () => {
  const t = await mount({loras: {loras: loraFiles}, library: () => { throw new Error('offline'); }});
  assert.deepEqual(tileTitles(t), ['No LoRA', 'red_robot · SDXL', 'red_robot · Trigger: rdbt', 'dl']);
  assert.equal(findAll(form(t), n => n.tag === 'img').length, 0);
  assert.doesNotMatch(textOf(form(t)), /could not load|NaN|undefined/);
});

test('a library answer with no dataset_info, or files that are not a list, does not crash and shows a letter tile', async () => {
  const t = await mount({loras: {loras: loraFiles}, library: {loras: [record({dataset_info: undefined}), {id: 'r3', name: 'Odd', source: 'trained', files: 'x', checkpoint: {file: 'dl.safetensors'}}, null, 7]}});
  const names = tileTitles(t);
  assert.ok(names.includes('Red robot') && names.includes('Odd'), names.join());
  assert.equal(findAll(form(t), n => n.tag === 'img').length, 0);
  assert.ok(findAll(form(t), n => (n.className || '').includes('gen-tth') && n.children[0]?.textContent === 'R').length >= 1);
});

test('focus stays on the search and on a rebuilt tile after the grid re-renders', async () => {
  const t = await mount({loras: {loras: loraFiles}, library: {loras: [record()]}});
  const search = find(form(t), n => n.dataset.key === 'search');
  search.focus();
  search.value = 'robot'; search.fire('input');
  assert.equal(t.doc.activeElement, search);
  assert.equal(tiles(t).length, 0, 'typing shows the result list');
  search.value = ''; search.fire('input');
  assert.equal(t.doc.activeElement, search);
  assert.equal(tiles(t).length, 3);
  const tile = byKey(form(t), 'tile:robot-b.safetensors');
  tile.focus();
  t.page.syncForm();
  assert.equal(t.doc.activeElement, tile, 'same data: the tile is kept');
  t.page.state().library = [record({name: 'Red robot 2'})];
  t.page.syncForm();
  const again = byKey(form(t), 'tile:robot-b.safetensors');
  assert.notEqual(again, tile);
  assert.equal(t.doc.activeElement, again, 'focus follows the rebuilt tile');
});

test('the real /api/lora-library shape {loras: [...]} gives one tile with the record name and a thumbnail', async () => {
  const t = await mount({loras: {loras: loraFiles}, library: {loras: [record()]}});
  assert.equal(tileTitles(t).filter(n => /robot/i.test(n)).length, 1);
  assert.deepEqual(tileTitles(t), ['No LoRA', 'Red robot', 'dl']);
  assert.ok(findAll(form(t), n => n.tag === 'img').some(i => i.src === '/api/datasets/1_robot/preview?file=p1.jpg'));
  assert.match(textOf(form(t)), /Trained here/);
});

// ---------- New LoRA: base-model cards ----------
const R = require('node:path').resolve(__dirname, 'runs_stage_harness.js');
const HN = require(R);
const {settle, pending, answer} = HN;
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const SDXL = [{id: 'sdxl-base', label: 'SDXL base 1.0', installed: true}, {id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}, {id: 'juggernaut', label: 'Juggernaut', installed: true}];
async function openNew(models = SDXL, hold = false) {
  const B = HN.boot(); booted.push(B); B.went = null;
  B.ctx.FormData = class { append() {} };
  const shown = B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle();
  if (!hold) { if (models) answer(pending(B.calls, '/api/training/base-models')[0], {models}); else pending(B.calls, '/api/training/base-models')[0].reject(new Error('down')); }
  if (hold) { B.shown = shown; return B; }
  await shown; await settle();
  return B;
}
const nodeBy = (B, f) => B.root.find(f);
const card = (B, id) => nodeBy(B, n => n.getAttribute && n.getAttribute('data-base-card') === id);
const byId = (B, id) => nodeBy(B, n => n.id === id);
const sent = async (B, name = 'Maya') => {
  const nameIn = byId(B, 'lw-name'); nameIn.value = name; nameIn.dispatch('input'); await settle();
  byId(B, 'lw-create').click(); await settle();
  return pending(B.calls, '/api/lora-library', 'POST')[0]?.body;
};

test('New LoRA: two cards, Photo is the default and sends realvisxl-v5; the trigger input is inside Advanced', async () => {
  const B = await openNew();
  assert.equal(B.root.findAll(n => n.getAttribute && n.getAttribute('data-base-card')).length, 2);
  assert.equal(card(B, 'photo').getAttribute('aria-checked'), 'true');
  assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'false');
  assert.match(card(B, 'photo').textContent, /RealVisXL v5\. Best for people\./);
  assert.match(card(B, 'illustration').textContent, /SDXL base\. Best for drawn styles\./);
  const details = nodeBy(B, n => n.tagName === 'DETAILS');
  assert.ok(details.find(n => n.id === 'lw-trigger') && details.find(n => n.id === 'lw-model'));
  assert.equal(details.getAttribute('open'), null, 'closed by default');
  assert.equal(B.root.findAll(n => n.getAttribute && n.getAttribute('data-base')).length, 0, 'no card per checkpoint');
  assert.equal((await sent(B)).base_model, 'realvisxl-v5');
});

test('New LoRA: Illustration sends sdxl-base and the generate build style illustration; Photo sends photo', async () => {
  const B = await openNew();
  nodeBy(B, n => n.getAttribute && n.getAttribute('data-source') === 'generate').click(); await settle();
  assert.equal(pending(B.calls, '/api/dataset-builder/preflight').pop().url.includes('style=photo'), true);
  assert.equal(byId(B, 'lw-ngen-style'), null, 'the separate look select is hidden');
  card(B, 'illustration').click(); await settle();
  assert.ok(pending(B.calls, '/api/dataset-builder/preflight').pop().url.includes('style=illustration'));
  byId(B, 'lw-ngen-prompt').value = 'a fox'; byId(B, 'lw-ngen-prompt').dispatch('input'); await settle();
  const body = await sent(B);
  assert.equal(body.base_model, 'sdxl-base');
  const post = pending(B.calls, '/api/lora-library', 'POST')[0];
  B.ctx.FormData = class { append(k, v) { B.spec = JSON.parse(v); } };
  answer(post, {id: 'a'.repeat(32), name: 'Maya', output_names: ['maya'], kind: 'person', source: 'trained', status: 'empty', family: 'sdxl'}); await settle();
  for (const c of pending(B.calls, '/api/datasets', 'GET').filter(c => c.url === '/api/datasets')) answer(c, []);
  await settle();
  assert.equal(B.spec?.style, 'illustration');
});

test('New LoRA: an Advanced pick of another model selects no card and is sent; the trigger still validates', async () => {
  const B = await openNew();
  const sel = byId(B, 'lw-model'); sel.value = 'juggernaut'; sel.dispatch('change'); await settle();
  assert.equal(card(B, 'photo').getAttribute('aria-checked'), 'false');
  assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'false');
  assert.equal(nodeBy(B, n => n.tagName === 'DETAILS').getAttribute('open') != null || nodeBy(B, n => n.tagName === 'DETAILS').open === true, true, 'open for a model no card has');
  const t = byId(B, 'lw-trigger'); t.value = '9bad'; t.dispatch('input'); await settle();
  assert.equal(byId(B, 'lw-create').disabled, true);
  t.value = 'mayaxp'; t.dispatch('input'); await settle();
  assert.equal((await sent(B)).base_model, 'juggernaut');
});

test('New LoRA: RealVisXL missing selects Illustration; a card whose model is not in the catalog is disabled; neither installed selects another model', async () => {
  let B = await openNew([{id: 'realvisxl-v5', label: 'RV', installed: false}, {id: 'sdxl-base', label: 'SDXL', installed: true}]);
  assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'true');
  assert.match(card(B, 'photo').textContent, /Downloads when you create/);
  B = await openNew([{id: 'sdxl-base', label: 'SDXL', installed: true}]);
  assert.equal(card(B, 'photo').disabled, true);
  B = await openNew([{id: 'realvisxl-v5', label: 'RV', installed: false}, {id: 'sdxl-base', label: 'SDXL', installed: false}, {id: 'other', label: 'Other', installed: true}]);
  assert.equal(card(B, 'photo').getAttribute('aria-checked'), 'false'); assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'false');
  assert.equal((await sent(B)).base_model, 'other');
});

test('New LoRA: a base-models answer that arrives after the user picked a card does not overwrite the pick', async () => {
  const B = await openNew(SDXL, true);
  card(B, 'illustration').click(); await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: SDXL}); await B.shown; await settle();
  assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'true');
  assert.equal((await sent(B)).base_model, 'sdxl-base');
});

test('New LoRA: the base-models read fails: the cards still show and Create works, with a clear message', async () => {
  const B = await openNew(null);
  assert.equal(B.root.findAll(n => n.getAttribute && n.getAttribute('data-base-card')).length, 2);
  assert.match(B.root.textContent, /model list did not load/);
  assert.equal(card(B, 'photo').getAttribute('aria-checked'), 'true');
  assert.equal((await sent(B)).base_model, 'realvisxl-v5');
});

// ---------- Review round ----------
test('New LoRA: with neither card model in the list and none installed, no card is selected and the first listed model is used', async () => {
  const B = await openNew([{id: 'juggernaut', label: 'Juggernaut', installed: false}]);
  assert.equal(card(B, 'photo').getAttribute('aria-checked'), 'false');
  assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'false');
  assert.equal((await sent(B)).base_model, 'juggernaut');
});

test('New LoRA: only the Illustration model is listed (not installed): Illustration is the pick, never Photo', async () => {
  const B = await openNew([{id: 'sdxl-base', label: 'SDXL', installed: false}]);
  assert.equal(card(B, 'illustration').getAttribute('aria-checked'), 'true');
  assert.equal(card(B, 'photo').disabled, true);
});

test('New LoRA: a list with null and non-object entries does not crash', async () => {
  const B = await openNew([null, 5, 'x', ...SDXL]);
  assert.equal(card(B, 'photo').getAttribute('aria-checked'), 'true');
});

test('New LoRA: a bad trigger shows a warning in the side panel and opens the fold', async () => {
  const B = await openNew();
  const t = byId(B, 'lw-trigger'); t.value = '9bad'; t.dispatch('input'); nodeBy(B, n => n.getAttribute && n.getAttribute('data-kind') === 'style').click(); await settle(); // a redraw: the fake DOM has no querySelector for the live side refresh
  assert.match(nodeBy(B, n => (n.className || '').includes('lw-side')).textContent, /Start with a letter/);
  assert.ok(nodeBy(B, n => n.tagName === 'DETAILS').getAttribute('open') != null || nodeBy(B, n => n.tagName === 'DETAILS').open === true);
});

test('New LoRA: the cards have stable ids', async () => {
  const B = await openNew();
  assert.ok(byId(B, 'lw-base-photo') && byId(B, 'lw-base-illustration'));
});

test('Generate: a chain row shows the record name; the hidden note counts LoRAs, not files; a handoff file keeps its LoRA out of the add list', async () => {
  const files = [...loraFiles, {name: 'old2.safetensors', label: 'old2', family: 'sd15', family_label: 'SD 1.5', trigger_words: [], size_bytes: 1}];
  const lib = [record(), {id: 'r9', name: 'Old', source: 'trained', files: ['old-sd15.safetensors', 'old2.safetensors'], checkpoint: {file: 'old-sd15.safetensors'}}];
  const t = await mount({loras: {loras: files}, library: {loras: lib}});
  assert.match(textOf(form(t)), /1 LoRA is hidden/);
  t.page.state().form.chain = [{name: 'robot-a.safetensors', strength: 1}]; t.page.syncForm();
  const rows = findAll(form(t), n => (n.className || '') === 'gen-lchain');
  assert.match(textOf(rows[0]), /Red robot/);
  assert.doesNotMatch(textOf(form(t)).replace(textOf(rows[0]), ''), /Red robot/, 'not offered again');
});

test('the history strip CSS keeps .gen-th; the tile thumbnail uses .gen-tth', () => {
  const css = require('node:fs').readFileSync('apps/Portal/static/css/generate.css', 'utf8');
  assert.match(css, /\.gen-th \{ padding:0; border:2px solid transparent/);
  assert.doesNotMatch(css, /\.gen-th \{ position:relative; flex:none/);
  assert.match(css, /\.gen-tth \{ position:relative; flex:none/);
});

test('New LoRA lists the selected recipe and ignores a late answer for a previous card', async () => {
  const B = await openNew();
  B.ctx.formatBytes = n => n + ' bytes';
  const mount = B.root.find(n => n.className === 'lw-new');
  mount.querySelector = sel => mount.find(n => n.className === sel.slice(1));
  card(B, 'illustration').click(); await settle();
  const [photo, illustration] = pending(B.calls, '/api/training/model-requirements');
  assert.match(illustration.url, /base_model=sdxl-base$/);
  answer(illustration, {items: [{key: 'vae', id: 'sdxl-base-0.9vae', size_bytes: 6938078334},
    {key: 'captioner', id: 'dataset-local-captioner', size_bytes: 4266647442}]});
  await settle();
  answer(photo, {items: []}); await settle();
  assert.match(B.root.textContent, /sdxl-base-0.9vae · 6938078334 bytes/);
  assert.match(B.root.textContent, /dataset-local-captioner · 4266647442 bytes/);
});
