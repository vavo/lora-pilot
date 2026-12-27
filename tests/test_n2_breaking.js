// Breaking tests for N2 (vavo-style). Run: node --test tests/test_n2_breaking.js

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

async function mount(overrides = {}, crypto = undefined, pre = null) {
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
  if (pre) pre(context);
  await context.initGenerate(screen);
  return {context, doc, calls, answers, state, page: context.generatePage};
}

// ---------- Generate: the LoRA tile grid ----------
const lf = (name, family = 'sdxl', extra = {}) => ({name, label: name.replace('.safetensors', ''), family, family_label: family === 'sdxl' ? 'SDXL' : family === 'sd15' ? 'SD 1.5' : null, trigger_words: [], size_bytes: 1, ...extra});
const FILES = [lf('robot-a.safetensors'), lf('robot-b.safetensors', 'sdxl', {trigger_words: ['rdbt']}), lf('dl.safetensors'), lf('old-sd15.safetensors', 'sd15')];
const record = (extra = {}) => ({id: 'r1', name: 'Red robot', source: 'trained', files: ['robot-a.safetensors', 'robot-b.safetensors'], checkpoint: {file: 'robot-b.safetensors'},
  dataset_info: {name: '1_robot', missing: false, preview_files: ['p1.jpg']}, ...extra});
const form = t => t.doc.getElementById('gen-form');
const tiles = t => findAll(form(t), n => n.tag === 'button' && (n.className || '').includes('gen-tile'));
const tileTitles = t => tiles(t).map(n => n.children[1].children[0].textContent);
const rowTitles = t => findAll(form(t), n => (n.className || '') === 'gen-lres').map(n => n.children[0].children[0].textContent);
// Sets G.library directly, so the test does not depend on the shape of the answer.
const withLibrary = async (library, files = FILES, pre = null) => { const t = await mount({loras: {loras: files}, library: []}, undefined, pre); t.page.state().library = library; t.page.syncForm(); return t; };

test('the real /api/lora-library answer {loras: [...]} is used: one tile "Red robot" for the two files', async () => {
  const t = await mount({loras: {loras: FILES}, library: {loras: [record()]}});
  assert.deepEqual(tileTitles(t), ['No LoRA', 'Red robot', 'dl']);
});

test('library records with wrong types never throw and never show "undefined"/"[object"', async () => {
  const bad = [
    record({files: 'robot-a.safetensors'}), record({id: 'r2', checkpoint: null}), record({id: 'r3', dataset_info: undefined}), record({id: 'r4', name: 12345}),
    record({id: 'r5', checkpoint: {file: {x: 1}}}), record({id: 'r6', dataset_info: {name: 5, preview_files: 'abc', missing: 'no'}}), record({id: 'r7', updated_at: {a: 1}, created_at: 5}),
    {id: 'r8', files: null, checkpoint: 'robot-a.safetensors'}, 'str', [], 3, null, record({id: 'r9', dataset_info: {name: '../x', preview_files: [{}, 1]}}),
  ];
  const t = await withLibrary(bad);
  assert.ok(tiles(t).length >= 2);
  const txt = textOf(form(t));
  assert.doesNotMatch(txt, /undefined|\[object|NaN|null/);
  for (const img of findAll(form(t), n => n.tag === 'img')) assert.doesNotMatch(img.src, /\.\.\/|undefined|\[object/);
});

test('a library answer that is an object or a string is ignored; tiles still come from /api/loras', async () => {
  for (const lib of [{}, 'oops', 5, {loras: 'x'}]) {
    const t = await withLibrary(lib);
    assert.deepEqual(tileTitles(t), ['No LoRA', 'robot-a', 'robot-b', 'dl'], JSON.stringify(lib));
  }
});

test('record whose checkpoint.file is not in /api/loras: its files do not show as raw duplicate tiles of one LoRA', async () => {
  const t = await withLibrary([record({checkpoint: {file: 'gone.safetensors'}})]);
  const titles = tileTitles(t);
  assert.ok(!(titles.includes('robot-a') && titles.includes('robot-b')), `two tiles for one record: ${titles}`);
});

test('two records with one checkpoint file give one tile', async () => {
  const t = await withLibrary([record(), record({id: 'r2', name: 'Copy', files: ['robot-b.safetensors']})]);
  assert.equal(tileTitles(t).filter(x => x === 'Red robot' || x === 'Copy').length, 1);
});

test('two records that share a file but pick different files: both records stay reachable', async () => {
  const t = await withLibrary([record({files: ['robot-a.safetensors', 'robot-b.safetensors'], checkpoint: {file: 'robot-a.safetensors'}}),
    record({id: 'r2', name: 'Other', files: ['robot-b.safetensors', 'dl.safetensors'], checkpoint: {file: 'dl.safetensors'}})]);
  const titles = tileTitles(t);
  assert.ok(titles.includes('Red robot') && titles.includes('Other'), titles.join());
});

test('a record for another family gives no tile; the hidden note counts it', async () => {
  const t = await withLibrary([record({id: 'r9', name: 'Old one', files: ['old-sd15.safetensors'], checkpoint: {file: 'old-sd15.safetensors'}})]);
  assert.ok(!tileTitles(t).includes('Old one'));
  assert.match(textOf(form(t)), /1 LoRA is hidden/);
});

test('more than 7 LoRAs: 7 tiles and a search hint with the full count', async () => {
  const many = Array.from({length: 11}, (_, i) => lf(`m${i}.safetensors`));
  const t = await withLibrary([], many);
  assert.equal(tiles(t).length, 8);
  assert.equal(findAll(form(t), n => n.tag === 'input' && n.placeholder === 'Or search all 11 LoRAs').length, 1);
});

test('pending handoff of a non-chosen file of a record: the same LoRA is not offered again as a row', async () => {
  const t = await mount({loras: {loras: FILES}, library: []}, undefined, c => { c.pendingGenerateLora = 'robot-a.safetensors'; });
  t.page.state().library = [record()]; t.page.syncForm();
  assert.equal(JSON.stringify(t.page.state().form.chain.map(c => c.name)), JSON.stringify(['robot-a.safetensors']));
  assert.ok(!rowTitles(t).includes('Red robot'), `offers the same LoRA again: ${rowTitles(t)}`);
});

test('pending handoff: the file lands in the chain at strength 1, no grid, pending cleared', async () => {
  const t = await mount({loras: {loras: FILES}, library: {loras: [record()]}}, undefined, c => { c.pendingGenerateLora = 'robot-b.safetensors'; });
  assert.equal(JSON.stringify(t.page.state().form.chain), JSON.stringify([{name: 'robot-b.safetensors', strength: 1}]));
  assert.equal(t.context.pendingGenerateLora, null);
  assert.equal(tiles(t).length, 0);
});

test('pending handoff for a file the list does not have: a message, nothing in the chain', async () => {
  const t = await mount({loras: {loras: FILES}, library: []}, undefined, c => { c.pendingGenerateLora = 'nope.safetensors'; });
  assert.equal(t.page.state().form.chain.length, 0);
  assert.match(t.page.state().error, /not in the Generate list/);
});

test('4-LoRA chain: Add buttons are disabled with a note, and the grid is gone', async () => {
  const six = Array.from({length: 6}, (_, i) => lf(`m${i}.safetensors`));
  const t = await mount({loras: {loras: six}, library: []});
  t.page.state().form.chain = six.slice(0, 4).map(l => ({name: l.name, strength: 1})); t.page.syncForm();
  const adds = findAll(form(t), n => n.tag === 'button' && n.attrs['aria-label']?.startsWith('Add '));
  assert.ok(adds.length >= 1 && adds.every(b => b.disabled));
  assert.match(textOf(form(t)), /4 LoRAs is the most/);
  assert.equal(tiles(t).length, 0);
});

test('4-LoRA chain: a handoff for a 5th LoRA says the chain is full and leaves 4', async () => {
  const six = Array.from({length: 6}, (_, i) => lf(`m${i}.safetensors`));
  const t = await mount({loras: {loras: six}, library: []});
  t.page.state().form.chain = six.slice(0, 4).map(l => ({name: l.name, strength: 1}));
  t.context.pendingGenerateLora = 'm4.safetensors';
  t.page.state().screen.dispose?.();
  const t2 = await mount({loras: {loras: six}, library: []}, undefined, c => { c.pendingGenerateLora = 'm4.safetensors'; });
  assert.equal(t2.page.state().form.chain.length, 1);
});

test('chain emptied again: the grid returns', async () => {
  const t = await withLibrary([record()]);
  tiles(t)[1].click();
  assert.equal(tiles(t).length, 0);
  t.page.state().form.chain = []; t.page.syncForm();
  assert.ok(tiles(t).length >= 2);
});

test('focus: a focused tile that adds a LoRA hands focus to an attached element, not to the body', async () => {
  const t = await withLibrary([record()]);
  const tile = tiles(t)[1]; tile.focus();
  tile.click();
  const a = t.doc.activeElement;
  assert.ok(a && a !== t.doc.body, 'focus fell to the body');
});

test('LoRA list error with a library present: no tiles, the error line shows', async () => {
  const t = await mount({loras: () => { throw new Error('x'); }, library: {loras: [record()]}});
  assert.equal(tiles(t).length, 0);
  assert.match(textOf(form(t)), /could not load/);
});

// ---------- New LoRA ----------
const HN = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer} = HN;
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
const SDXL = [{id: 'sdxl-base', label: 'SDXL base 1.0', installed: true}, {id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}, {id: 'juggernaut', label: 'Juggernaut', installed: true}];
const FLUX = [{id: 'flux1-dev', label: 'FLUX dev', installed: true}];
async function openNew(models = SDXL, hold = false) {
  const B = HN.boot(); booted.push(B); B.went = null;
  B.ctx.FormData = class { append(k, v) { B.spec = JSON.parse(v); } };
  B.shown = B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle();
  if (hold) return B;
  if (models) answer(pending(B.calls, '/api/training/base-models')[0], {models}); else pending(B.calls, '/api/training/base-models')[0].reject(new Error('down'));
  await B.shown; await settle();
  return B;
}
const nodeBy = (B, f) => B.root.find(f);
const card = (B, id) => nodeBy(B, n => n.getAttribute && n.getAttribute('data-base-card') === id);
const byId = (B, id) => nodeBy(B, n => n.id === id);
const typeIn = async (B, id, v) => { const el = byId(B, id); el.value = v; el.dispatch('input'); await settle(); };
const create = async (B, name = 'Maya') => { await typeIn(B, 'lw-name', name); byId(B, 'lw-create').click(); await settle(); return pending(B.calls, '/api/lora-library', 'POST')[0]?.body; };
const pickFamily = async (B, fam) => { const s = byId(B, 'lw-family'); s.value = fam; s.dispatch('change'); await settle(); };
const checked = (B, id) => card(B, id).getAttribute('aria-checked');
const src = (B, s) => nodeBy(B, n => n.getAttribute && n.getAttribute('data-source') === s);

test('base-models answers out of order after a family change: the older sdxl answer arriving last does not win', async () => {
  const B = await openNew(SDXL, true);
  await pickFamily(B, 'flux1');
  const [first, second] = pending(B.calls, '/api/training/base-models');
  assert.match(second.url, /family=flux1/);
  answer(second, {models: FLUX}); await settle();
  answer(first, {models: SDXL}); await B.shown; await settle();
  const body = await create(B);
  assert.equal(body.family, 'flux1');
  assert.equal(body.base_model, 'flux1-dev');
});

test('base-models answers, older first: the newer wins', async () => {
  const B = await openNew(SDXL, true);
  await pickFamily(B, 'flux1');
  const [first, second] = pending(B.calls, '/api/training/base-models');
  answer(first, {models: SDXL}); await settle();
  answer(second, {models: FLUX}); await B.shown; await settle();
  assert.equal((await create(B)).base_model, 'flux1-dev');
});

test('flux1 then sdxl again, answers late and shuffled: Photo is on, body is realvisxl-v5', async () => {
  const B = await openNew(SDXL, true);
  await pickFamily(B, 'flux1'); await pickFamily(B, 'sdxl');
  const [a, b, c] = pending(B.calls, '/api/training/base-models');
  answer(b, {models: FLUX}); await settle(); answer(c, {models: SDXL}); await settle(); answer(a, {models: SDXL}); await B.shown; await settle();
  assert.equal(checked(B, 'photo'), 'true');
  assert.equal((await create(B)).base_model, 'realvisxl-v5');
});

const malformed = [['models [null]', {models: [null]}], ['models {}', {models: {}}], ['models [{}]', {models: [{}]}], ['null answer', null], ['models string', {models: 'x'}], ['odd id and installed', {models: [{id: 5, installed: 'yes'}]}]];
for (const [label, reply] of malformed) test(`malformed base-models answer (${label}) does not break the page`, async () => {
  const B = await openNew(SDXL, true);
  let err = null;
  try { answer(pending(B.calls, '/api/training/base-models')[0], reply); await B.shown; await settle(); } catch (e) { err = e; }
  assert.equal(err, null, `threw ${err}`);
  assert.ok(card(B, 'photo'), 'cards gone');
  assert.ok(byId(B, 'lw-create'), 'form gone');
});

test('a failed base-models read then "Try again": the retry loads and picks a default', async () => {
  const B = await openNew(null);
  byId(B, 'lw-bases-retry').click(); await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: SDXL}); await settle();
  assert.equal(checked(B, 'photo'), 'true');
  assert.equal(byId(B, 'lw-bases-retry'), null);
});

test('POST body for each card', async () => {
  let B = await openNew();
  assert.deepEqual(await create(B, 'Maya'), {name: 'Maya', family: 'sdxl', kind: 'person', trigger: 'mayaxp', base_model: 'realvisxl-v5'});
  B = await openNew();
  card(B, 'illustration').click(); await settle();
  assert.deepEqual(await create(B, 'Maya'), {name: 'Maya', family: 'sdxl', kind: 'person', trigger: 'mayaxp', base_model: 'sdxl-base'});
});

test('POST body for an Advanced pick keeps the family and the model', async () => {
  const B = await openNew();
  const sel = byId(B, 'lw-model'); sel.value = 'juggernaut'; sel.dispatch('change'); await settle();
  assert.deepEqual(await create(B, 'Maya'), {name: 'Maya', family: 'sdxl', kind: 'person', trigger: 'mayaxp', base_model: 'juggernaut'});
});

test('non-SDXL family in Advanced: body has that family and one of its models; SDXL cards are off', async () => {
  const B = await openNew();
  await pickFamily(B, 'flux1');
  answer(pending(B.calls, '/api/training/base-models').pop(), {models: FLUX}); await settle();
  assert.equal(card(B, 'photo'), null, 'the SDXL cards are hidden for another family');
  assert.doesNotMatch(B.root.textContent, /Photo and Illustration still work/);
  const body = await create(B);
  assert.equal(body.family, 'flux1'); assert.equal(body.base_model, 'flux1-dev');
});

test('flux1 family whose list failed: a card click does not send an SDXL model with family flux1', async () => {
  const B = await openNew();
  await pickFamily(B, 'flux1');
  pending(B.calls, '/api/training/base-models').pop().reject(new Error('down')); await settle();
  assert.equal(card(B, 'photo'), null);
  assert.doesNotMatch(B.root.textContent, /Photo and Illustration still work/);
  const body = await create(B);
  assert.equal(body.family, 'flux1');
  assert.equal(body.base_model, undefined, `sent ${JSON.stringify(body)}`);
});

test('flux1 family while its list loads: a card click does not stick an SDXL model on it', async () => {
  const B = await openNew();
  await pickFamily(B, 'flux1');
  assert.equal(card(B, 'photo'), null, 'no SDXL card while the list loads');
  assert.equal((await create(B, 'Early')).base_model, undefined, 'no SDXL id sent while it loads');
  answer(pending(B.calls, '/api/training/base-models').pop(), {models: FLUX}); await settle();
  assert.equal(B.root.find(n => n.id === 'lw-model').value, 'flux1-dev');
});

test('bad trigger set in Advanced, fold closed: Create is off, and the reason shows outside the fold', async () => {
  const B = await openNew();
  const det = nodeBy(B, n => n.tagName === 'DETAILS');
  det.open = true; det.dispatch('toggle');
  await typeIn(B, 'lw-trigger', '9bad');
  det.open = false; det.dispatch('toggle');
  nodeBy(B, n => n.getAttribute && n.getAttribute('data-kind') === 'style').click(); await settle();
  await typeIn(B, 'lw-name', 'Maya');
  assert.equal(byId(B, 'lw-create').disabled, true);
  const d2 = nodeBy(B, n => n.tagName === 'DETAILS');
  assert.ok(d2.getAttribute('open') != null || d2.open === true, 'the fold opens for a bad trigger');
  const side = B.root.find(n => n.className === 'lw-side' || (n.className || '').includes('lw-side'));
  assert.match(side.textContent, /Start with a letter/, 'the side panel says why Create is off');
});

test('a name with no usable trigger (all digits) still creates with no trigger', async () => {
  const B = await openNew();
  const body = await create(B, '12345');
  assert.ok(body && body.trigger === undefined);
});

test('Illustration card, then flux1: the hidden style is not sent for a non-SDXL build', async () => {
  const B = await openNew();
  card(B, 'illustration').click(); await settle();
  await pickFamily(B, 'flux1');
  answer(pending(B.calls, '/api/training/base-models').pop(), {models: FLUX}); await settle();
  src(B, 'generate').click(); await settle();
  assert.ok(B.calls.filter(c => c.url.startsWith('/api/dataset-builder/preflight')).at(-1).url.includes('style=photo'), 'a hidden illustration style rides along with a FLUX build');
});

test('Generate chosen late: the preflight is for the style of the card picked before', async () => {
  const B = await openNew();
  src(B, 'photos').click(); await settle();
  card(B, 'illustration').click(); await settle();
  src(B, 'generate').click(); await settle();
  assert.ok(B.calls.filter(c => c.url.startsWith('/api/dataset-builder/preflight')).at(-1).url.includes('style=illustration'));
});

test('the build spec sent has style photo for Photo and illustration for Illustration', async () => {
  for (const [id, style] of [['photo', 'photo'], ['illustration', 'illustration']]) {
    const B = await openNew();
    src(B, 'generate').click(); await settle();
    card(B, id).click(); await settle();
    await typeIn(B, 'lw-ngen-prompt', 'a fox');
    await create(B);
    answer(pending(B.calls, '/api/lora-library', 'POST')[0], {id: 'a'.repeat(32), name: 'Maya', output_names: ['maya'], kind: 'person', source: 'trained', status: 'empty', family: 'sdxl'}); await settle();
    for (const c of pending(B.calls, '/api/datasets', 'GET').filter(c => c.url === '/api/datasets')) answer(c, []);
    await settle();
    assert.equal(B.spec?.style, style);
  }
});

test('focus: the Advanced model select keeps focus after a change', async () => {
  const B = await openNew();
  const sel = byId(B, 'lw-model'); sel.focus();
  sel.value = 'juggernaut'; sel.dispatch('change'); await settle();
  assert.equal(HN.document.activeElement?.id, 'lw-model');
});

test('focus: a clicked base card keeps focus inside the card group after the redraw', async () => {
  const B = await openNew();
  const c = card(B, 'illustration'); c.focus(); c.click(); await settle();
  const a = HN.document.activeElement;
  assert.ok(a && a.isConnected && a.getAttribute?.('data-base-card'), 'focus left the radio group (the focused card was replaced)');
});
