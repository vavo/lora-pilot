const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');

// A small fake DOM. Removing the focused node from the tree drops focus, as a browser does.
function fakeDom() {
  const doc = {activeElement: null, byId: new Map(), listeners: {}};
  const attached = el => { for (let x = el; x; x = x.parent) if (x === doc.body) return true; return false; };
  class El {
    constructor(tag) { this.tag = tag; this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.listeners = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.style = {}; this._cls = new Set(); this.className = ''; }
    get classList() { const el = this; return { add: n => el._cls.add(n), remove: n => el._cls.delete(n), toggle: (n, on) => { on ? el._cls.add(n) : el._cls.delete(n); }, contains: n => el._cls.has(n) || el.className.split(' ').includes(n) }; }
    set id(v) { this._id = v; doc.byId.set(v, this); }
    get id() { return this._id; }
    append(...nodes) { for (const n of nodes) { if (typeof n === 'string') { this.textContent += n; continue; } n.parent = this; this.children.push(n); } }
    prepend(n) { n.parent = this; this.children.unshift(n); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; if (doc.activeElement && !attached(doc.activeElement)) doc.activeElement = doc.body; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parent = null;
      this.children = [];
      this.append(...nodes);
      if (doc.activeElement && !attached(doc.activeElement)) doc.activeElement = doc.body;
    }
    contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; }
    getAttribute(name) { return this.attrs[name]; }
    focus() { doc.activeElement = this; }
    select() { this.selected = true; }
    click(event = {}) { this.fire('click', event); }
    fire(name, event = {}) { (this.listeners[name] || []).forEach(fn => fn({target: this, preventDefault() {}, stopPropagation() {}, ...event})); }
  }
  doc.body = new El('body');
  doc.createElement = tag => new El(tag);
  doc.getElementById = id => doc.byId.get(id) || null;
  doc.addEventListener = (name, fn) => { (doc.listeners[name] ||= []).push(fn); };
  doc.removeEventListener = (name, fn) => { doc.listeners[name] = (doc.listeners[name] || []).filter(f => f !== fn); };
  doc.execCalls = [];
  doc.execCommand = name => { doc.execCalls.push({name, text: doc.activeElement?.value}); return true; };
  const ids = ['gal-page', 'gal-total', 'gal-search', 'gal-sort', 'gal-filters-btn', 'gal-notices', 'gal-rail', 'gal-scrim', 'gal-meta', 'gal-state', 'gal-gridwrap', 'gal-grid', 'gal-more', 'gal-load-more', 'gal-sentinel', 'gal-bar'];
  const page = new El('div'); page.id = 'gal-page'; doc.body.append(page);
  for (const id of ids.slice(1)) { const el = new El(id === 'gal-search' ? 'input' : id === 'gal-sort' ? 'select' : 'div'); el.id = id; page.append(el); }
  return doc;
}
const walk = (node, fn) => { fn(node); node.children.forEach(c => walk(c, fn)); };
const find = (root, pred) => { let hit = null; walk(root, n => { if (!hit && pred(n)) hit = n; }); return hit; };
const byKey = (root, key) => find(root, n => n.dataset.key === key);
const textOf = node => [node.textContent || '', ...node.children.map(textOf)].join(' ');

const item = (id, extra = {}) => ({id, name: `img_${id}.png`, kind: 'image', source: 'comfy', readable: true, liked: false, prompt: `prompt ${id}`, tags: [], collections: [], loras: [], mtime_ns: id * 1e9,
  file_url: `/api/gallery/files/${id}/file?v=${id}-1`, thumb_url: `/api/gallery/files/${id}/thumb?v=${id}-1`, ...extra});
const ITEMS = [1, 2, 3, 4, 5].map(i => item(i));
const COUNTS = {total: 5, sources: {generate: 2, lora_test: 0, upscaled: 0, comfy: 3, invoke: 0}, favourites: 0, not_liked: 5, videos: 0, collections: [{id: 7, name: 'Cabins', count: 2}], tags: [{name: 'robot', count: 2}], loras: [{name: 'a.safetensors', count: 3}],
  status: {scanning: false, mediapilot_import: null}};

async function mount(overrides = {}, {hash = '#gallery', clipboard = false} = {}) {
  const doc = fakeDom();
  const calls = [], state = {fail: false, building: false};
  const answers = {list: () => ({items: ITEMS, next_cursor: null, total: 5}), counts: () => COUNTS, ...overrides};
  const fetchJson = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({url, method, body});
    const path = url.split('?')[0];
    if (state.fail) throw new Error('offline');
    if (state.building) throw new Error(JSON.stringify({detail: 'The Gallery index is starting. Try again in a moment.'}));
    const key = path === '/api/gallery' ? 'list' : path === '/api/gallery/counts' ? 'counts' : `${path}:${method}`;
    const answer = answers[key] ?? (/\/files\/\d+$/.test(path) ? () => ({...item(Number(path.split('/').pop())), has_graph: true}) : undefined);
    if (!answer) throw new Error('unexpected ' + key);
    return typeof answer === 'function' ? answer(body, url) : answer;
  };
  const confirms = [];
  const context = vm.createContext({document: doc, console, setTimeout, clearTimeout, queueMicrotask, AbortController, DOMException, URL, URLSearchParams, Intl, Number, Math, JSON, Date, Promise, RegExp, Set, Map,
    crypto: {getRandomValues: a => require('node:crypto').randomFillSync(a)}, confirm: msg => { confirms.push(msg); return true; },
    location: {hash}, history: {replaceState: (a, b, url) => { context.location.hash = url; }}, localStorage: {getItem: () => null, setItem() {}},
    addEventListener() {}, removeEventListener() {}, loadSection: name => { context.loaded = name; }});
  context.window = context;
  if (clipboard) context.navigator = {clipboard: {writeText: async text => { context.copied = text; }}};
  vm.runInContext(read('utils') + '\n' + read('dom') + '\n' + read('screen-lifecycle') + '\n' + read('gallery-lightbox') + '\n' + read('gallery'), context);
  context.fetchJson = fetchJson;
  const screen = context.createScreenLifecycle();
  screen.poll = () => {};
  await context.initGallery(screen);
  return {context, doc, calls, state, answers, confirms, page: context.galleryPage, screen};
}
const key = (k, target = {tagName: 'BODY'}, extra = {}) => ({key: k, target, preventDefault() {}, ...extra});

test('filters, search and sort round trip through the hash and back into the API query', async () => {
  const f = {q: 'lora:robot steps>20', library: 'favourites', lora: 'a.safetensors', collection: '7', tag: 'robot', sort: 'name'};
  const hash = (await mount()).page.buildHash(f);
  assert.match(hash, /^#gallery\?/);
  const t = await mount({}, {hash});
  assert.deepEqual({...t.page.state().f}, f);
  assert.deepEqual({...t.page.parseHash(t.page.buildHash(f))}, f);
  const query = new URLSearchParams(t.calls.find(c => c.url.startsWith('/api/gallery?')).url.split('?')[1]);
  assert.equal(query.get('q'), f.q); assert.equal(query.get('favourites'), 'true'); assert.equal(query.get('lora'), 'a.safetensors');
  assert.equal(query.get('collection'), '7'); assert.equal(query.get('tag'), 'robot'); assert.equal(query.get('sort'), 'name');
  assert.equal(t.page.buildHash({q: '', library: 'all', lora: '', collection: '', tag: '', sort: 'newest'}), '#gallery');
  assert.equal(t.page.parseHash('#gallery?source=nonsense&sort=x&collection=abc').library, 'all');
  assert.match(t.page.apiQuery({...f, library: 'not_liked'}), /not_liked=true/);
  assert.match(t.page.apiQuery({...f, library: 'video'}), /kind=video/);
  // A change is written to the hash and read again by a new mount.
  await t.page.setFilters({library: 'generate'});
  assert.match(t.context.location.hash, /source=generate/);
});

test('keyboard shortcuts never fire inside an input, a textarea or a select', async () => {
  const t = await mount();
  t.page.openLightbox(2);
  const lb = () => t.page.state().lb.id;
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    assert.equal(t.page.handleKey(key('ArrowRight', {tagName})), false);
    assert.equal(t.page.handleKey(key('Delete', {tagName})), false);
    assert.equal(t.page.handleKey(key(' ', {tagName})), false);
    assert.equal(t.page.handleKey(key('Escape', {tagName})), false);
  }
  assert.equal(lb(), 2);
  assert.equal(t.confirms.length, 0);
  assert.equal(t.page.handleKey(key('ArrowRight')), true);
  assert.equal(lb(), 3);
  assert.equal(t.page.handleKey(key('Escape')), true);
  assert.equal(t.page.state().lb, null);
});

test('Shift-click selects a range and a plain pick toggles', async () => {
  const t = await mount();
  const sel = () => [...t.page.state().sel].sort();
  t.page.select(2, 'toggle');
  t.page.select(4, 'range');
  assert.deepEqual(sel(), [2, 3, 4]);
  t.page.select(3, 'toggle');
  assert.deepEqual(sel(), [2, 4]);
  // Clicking the check box with Shift on the card does the same.
  const grid = t.page.refs().grid;
  byKey(grid, 'pick:1').fire('click', {shiftKey: false});
  byKey(grid, 'pick:5').fire('click', {shiftKey: true});
  assert.deepEqual(sel(), [1, 2, 3, 4, 5].filter(i => i !== 3 || true).sort().filter(i => [1, 2, 3, 4, 5].includes(i)));
  assert.equal(byKey(grid, 'pick:5').attrs['aria-pressed'], 'true');
});

test('the delete confirm names the real count, and a bulk action keeps the selection of files that remain', async () => {
  const t = await mount({'/api/gallery/delete:POST': body => ({deleted: [body.ids[0]], failed: [{id: body.ids[1], error: 'The file could not be deleted'}]})});
  const grid = t.page.refs().grid;
  t.page.select(1, 'toggle'); t.page.select(2, 'toggle'); t.page.select(3, 'toggle');
  const card3 = byKey(grid, 'open:3');
  card3.focus();
  await t.page.deleteFiles([...t.page.state().sel]);
  assert.equal(t.confirms[0], 'Delete 3 files from disk? This cannot be undone.');
  assert.deepEqual([...t.page.state().sel].sort(), [2, 3]);
  assert.deepEqual(t.page.state().items.map(i => i.id), [2, 3, 4, 5]);
  assert.equal(byKey(grid, 'open:3'), card3, 'the card is kept, not rebuilt');
  assert.equal(t.doc.activeElement, card3, 'focus stays on the card');
  assert.equal(byKey(grid, 'pick:2').attrs['aria-pressed'], 'true');
  assert.match(textOf(t.page.refs().notices), /1 file deleted\. 1 file could not be deleted/);
  assert.equal(t.confirms.length, 1);
  // Bulk like keeps the selection too.
  await t.page.bulkLike(true);
  assert.deepEqual([...t.page.state().sel].sort(), [2, 3]);
  assert.deepEqual(t.calls.find(c => c.url === '/api/gallery/like').body, {ids: [2, 3], liked: true});
});

test('an API failure marks the grid stale and keeps the files; the retry clears it; a building index says so', async () => {
  const t = await mount();
  assert.equal(t.page.state().stale, false);
  t.state.fail = true;
  await t.page.load(true);
  const s = t.page.state();
  assert.equal(s.stale, true);
  assert.equal(s.items.length, 5, 'the old files stay');
  assert.match(textOf(t.page.refs().notices), /did not answer/);
  assert.ok(t.page.refs().gridwrap.classList.contains('is-stale'));
  t.state.fail = false;
  await t.page.load(true);
  assert.equal(t.page.state().stale, false);
  assert.doesNotMatch(textOf(t.page.refs().notices), /did not answer/);
  // A fresh load that fails shows an error state, not an empty grid.
  t.state.fail = true;
  await t.page.load(false);
  assert.equal(t.page.state().phase, 'error');
  assert.match(textOf(t.page.refs().state), /could not load/);
  t.state.fail = false; t.state.building = true;
  await t.page.load(false);
  assert.equal(t.page.state().phase, 'building');
  assert.match(textOf(t.page.refs().state), /The Gallery is building its index…/);
  t.state.building = false;
  t.screen.dispose();
});

test('Open in ComfyUI hands off an allowed workflow and offers a download for a blocked one', async () => {
  const graph = {'1': {class_type: 'KSampler', inputs: {}}};
  const t = await mount({'/api/gallery/files/1/workflow:GET': {workflow: graph, allowed: true, reason: ''},
    '/api/gallery/files/2/workflow:GET': {workflow: graph, allowed: false, reason: 'This workflow uses nodes ControlPilot does not open automatically.'}});
  t.page.openLightbox(1);
  assert.equal(await t.page.openInComfy(t.page.state().items[0]), 'opened');
  const handoff = t.context.pendingComfyWorkflow;
  assert.deepEqual({...handoff.workflow}, graph);
  assert.equal(handoff.kind, 'gallery');
  assert.match(handoff.token, /^[a-f0-9]{32}$/);
  assert.equal(handoff.download, '/api/gallery/files/1/workflow?download=1');
  assert.equal(t.context.loaded, 'comfyui');
  t.context.pendingComfyWorkflow = null; t.context.loaded = null;
  t.page.state().lb.id = 2;
  assert.equal(await t.page.openInComfy(t.page.state().items[1]), 'download');
  assert.equal(t.context.pendingComfyWorkflow, null, 'no handoff');
  assert.equal(t.context.loaded, null);
  const panel = t.page.state().lb.panel;
  const link = byKey(panel, 'act:wfdl');
  assert.equal(link.href, '/api/gallery/files/2/workflow?download=1');
  assert.match(textOf(panel), /does not open automatically|does not open automatically/i);
  assert.equal(byKey(panel, 'act:comfy'), null, 'the Open button is gone');
});

test('an image with no graph shows neither Open in ComfyUI nor Download workflow', async () => {
  const t = await mount({'/api/gallery/files/3:GET': {...item(3), has_graph: false}});
  t.page.openLightbox(3);
  await new Promise(r => setTimeout(r, 0));
  const panel = t.page.state().lb.panel;
  assert.equal(byKey(panel, 'act:comfy'), null);
  assert.equal(byKey(panel, 'act:wfdl'), null);
  assert.ok(byKey(panel, 'act:again'));
});

test('Generate again leaves the request for the Generate page, or says why it cannot', async () => {
  const request = {family: 'sdxl', base_model: 'realvisxl-v5', prompt: 'a fox'};
  const t = await mount({'/api/gallery/files/1/request:GET': {request, exact: false, missing: ['LoRA x is not in the LoRA library']},
    '/api/gallery/files/2/request:GET': {request: null, exact: false, missing: ['The file has no prompt']}});
  t.page.openLightbox(1);
  assert.equal(await t.page.generateAgain(t.page.state().items[0]), 'opened');
  assert.deepEqual({...t.context.pendingGenerateRequest.request}, request);
  assert.deepEqual([...t.context.pendingGenerateRequest.missing], ['LoRA x is not in the LoRA library']);
  assert.equal(t.context.loaded, 'generate');
  t.context.loaded = null;
  t.page.state().lb.id = 2;
  assert.equal(await t.page.generateAgain(t.page.state().items[1]), 'none');
  assert.equal(t.context.loaded, null);
  assert.match(textOf(t.page.state().lb.panel), /The file has no prompt/);
});

test('Copy prompt works without navigator.clipboard, with a textarea and execCommand', async () => {
  const t = await mount();
  assert.equal(typeof t.context.navigator, 'undefined');
  assert.equal(await t.page.copyText('a red robot'), true);
  assert.deepEqual(t.doc.execCalls, [{name: 'copy', text: 'a red robot'}]);
  assert.equal(t.doc.body.children.some(c => c.tag === 'textarea'), false, 'the helper textarea is removed');
  // With a clipboard the API is used.
  const c = await mount({}, {clipboard: true});
  assert.equal(await c.page.copyText('x y'), true);
  assert.equal(c.context.copied, 'x y');
  assert.equal(c.doc.execCalls.length, 0);
});

test('Upscale is off with a reason for videos and for more than 50 images', async () => {
  const t = await mount();
  const {upscaleBlock} = t.page;
  assert.equal(upscaleBlock([item(1)]), '');
  assert.match(upscaleBlock([item(1), item(2, {kind: 'video'})]), /images only/);
  assert.match(upscaleBlock(Array.from({length: 51}, (_, i) => item(i))), /at most 50/);
});

test('gallery.js never uses crypto.randomUUID and never writes user text as HTML', () => {
  const source = read('gallery');
  assert.equal(/randomUUID/.test(source), false);
  assert.equal((source.match(/innerHTML/g) || []).length, 1, 'only the fixed icon markup');
});

test('gallery-lightbox.js never uses crypto.randomUUID and never writes user text as HTML', () => {
  const source = read('gallery-lightbox');
  assert.equal(/randomUUID/.test(source), false);
  assert.equal((source.match(/innerHTML/g) || []).length, 0);
});

test('a bulk tag or collection answer updates the ids that were sent, not a selection changed meanwhile', async () => {
  const gates = [];
  const later = answer => () => new Promise(resolve => gates.push(() => resolve(answer)));
  const t = await mount({'/api/gallery/tags:POST': later({updated: 2}), '/api/gallery/collections/7/files:POST': later({updated: 2})});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  // The lightbox caches the detail of 1, 2 and 3.
  t.page.openLightbox(1); await tick();
  t.page.handleKey(key('ArrowRight')); await tick();
  t.page.handleKey(key('ArrowRight')); await tick();
  const detail = t.page.state().lb.detail;
  assert.ok(detail.get(1).tags && detail.get(3).tags);
  const byId = id => t.page.state().items.find(i => i.id === id);
  const sel = ids => { t.page.state().sel.clear(); ids.forEach(id => t.page.select(id, 'toggle')); };

  sel([1, 2]);
  const tagging = t.page.bulkTags(['robot'], []);
  await tick();
  sel([3]); // The user picks another file before the answer comes.
  gates.shift()();
  await tagging;
  assert.deepEqual(t.calls.find(c => c.url === '/api/gallery/tags').body, {ids: [1, 2], add: ['robot'], remove: []});
  assert.deepEqual([byId(1).tags, byId(2).tags, byId(3).tags].map(x => [...x]), [['robot'], ['robot'], []]);
  assert.deepEqual([...detail.get(1).tags], ['robot'], 'the cached detail of a sent id changes');
  assert.deepEqual([...detail.get(3).tags], [], 'the cached detail of the new selection does not');

  sel([1, 2]);
  const collecting = t.page.bulkCollect('7', '', false);
  await tick();
  sel([3]);
  gates.shift()();
  await collecting;
  assert.deepEqual([byId(1).collections, byId(2).collections, byId(3).collections].map(x => [...x]), [[7], [7], []]);
  assert.deepEqual([...detail.get(1).collections], [7]);
  assert.deepEqual([...detail.get(3).collections], []);
});

test('a Gallery locked by a kept MediaPilot password asks for it, and opens after the login', async () => {
  const locked = () => { throw new Error(JSON.stringify({detail: 'Gallery password required', gallery_locked: true})); };
  let open = false, tries = [];
  const t = await mount({
    list: () => open ? {items: ITEMS, next_cursor: null, total: 5} : locked(),
    counts: () => open ? COUNTS : locked(),
    '/api/gallery/auth/login:POST': body => { tries.push(body.password); if (body.password !== 'old-secret') throw new Error(JSON.stringify({detail: 'Wrong Gallery password'})); open = true; return {enabled: true, authenticated: true}; },
  });
  const state = t.page.refs().state;
  assert.equal(t.page.state().phase, 'locked');
  assert.match(textOf(state), /The Gallery has a password/);
  assert.equal(t.page.refs().total.textContent, 'Locked');
  const input = () => byKey(state, 'unlock-input');
  const form = byKey(state, 'unlock-form');
  input().value = 'wrong';
  form.fire('submit');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(textOf(state), /That password is not right/);
  assert.equal(t.page.state().phase, 'locked');
  form.fire('submit'); form.fire('submit'); // Enter twice while the answer is on its way.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(tries, ['wrong', 'wrong'], 'one login per answer');
  tries = ['wrong'];
  input().value = 'old-secret';
  t.page.load(true); // A re-render keeps the field and the typed text.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input().value, 'old-secret');
  form.fire('submit');
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(tries, ['wrong', 'old-secret']);
  assert.equal(t.page.state().phase, 'ready');
  assert.deepEqual(t.page.state().items.map(i => i.id), [1, 2, 3, 4, 5]);
  assert.equal(state.hidden, true);
});

test('a late Open in ComfyUI or Generate again answer does not leave the Gallery after the user moved to another image', async () => {
  // The vavo case: an answer updates only the item it was sent for.
  const graph = {'1': {class_type: 'KSampler', inputs: {}}};
  let release;
  const held = value => () => new Promise(resolve => { release = () => resolve(value); });
  const t = await mount({'/api/gallery/files/1/workflow:GET': held({workflow: graph, allowed: true, reason: ''})});
  t.page.openLightbox(1);
  const opening = t.page.openInComfy(t.page.state().items[0]);
  t.page.state().lb.id = 2;  // The user moved on to the next image.
  release();
  assert.equal(await opening, 'gone');
  assert.equal(t.context.loaded, undefined);
  assert.equal(t.context.pendingComfyWorkflow, undefined);
  t.answers['/api/gallery/files/1/request:GET'] = held({request: {prompt: 'a fox'}, missing: []});
  t.page.state().lb.id = 1;
  const again = t.page.generateAgain(t.page.state().items[0]);
  t.page.state().lb.id = 2;
  release();
  assert.equal(await again, 'gone');
  assert.equal(t.context.loaded, undefined);
  assert.equal(t.context.pendingGenerateRequest, undefined);
  assert.equal(t.page.state().lb.busy, false);
});

test('a late collection rename answer leaves a rename started since for another collection open', async () => {
  let release;
  const t = await mount({'/api/gallery/collections/7:PATCH': () => new Promise(resolve => { release = () => resolve({}); })});
  const col = {id: 7, name: 'Cabins', count: 2};
  const renaming = t.page.renameCollection(col, 'Huts');
  t.page.state().renaming = 8;  // The user starts renaming another collection.
  release();
  await renaming;
  assert.equal(t.page.state().renaming, 8);
  t.answers['/api/gallery/collections/7:PATCH'] = () => new Promise((_, reject) => { release = () => reject(new Error(JSON.stringify({detail: 'Name taken'}))); });
  const failing = t.page.renameCollection(col, 'Huts');
  t.page.state().renaming = 8;
  release();
  await failing;
  assert.equal(t.page.state().renaming, 8);
  assert.equal(t.page.state().colError, 'Could not rename “Cabins”. Name taken');
});

test('a late Generate again answer for one image leaves the pending request for another busy', async () => {
  const held = {};
  const t = await mount({'/api/gallery/files/1/request:GET': () => new Promise(resolve => { held[1] = () => resolve({request: null, missing: []}); }),
    '/api/gallery/files/2/request:GET': () => new Promise(resolve => { held[2] = () => resolve({request: null, missing: []}); })});
  t.page.openLightbox(1);
  const first = t.page.generateAgain(t.page.state().items[0]);
  t.page.state().lb.id = 2;
  const second = t.page.generateAgain(t.page.state().items[1]);
  held[1]();
  await first;
  assert.equal(t.page.state().lb.busy, 2, "A's answer must not clear B's busy state");
  held[2]();
  await second;
  assert.equal(t.page.state().lb.busy, false);
});

const sample = n => Array.from({length: n}, (_, i) => ({id: `c${i}#1`, name: `x-${i}.png`, file_url: `/f/${i}.png`, label: `E${i} · prompt 1`, prompt: i % 2 ? undefined : 'p'}));
async function mountViewer() {
  const t = await mount();
  t.screen.dispose(); t.context.stopGallery();
  return t;
}

test('the viewer over a given list: arrows move, Delete, Space and Up/Down do nothing, Esc closes and gives focus back once', async () => {
  const t = await mountViewer(); const before = t.calls.length;
  const screen = t.context.createScreenLifecycle();
  let focused = 0;
  assert.equal(t.page.openViewer(sample(30), {screen, index: 5, back: () => ({focus() { focused++; }})}), true);
  assert.equal(t.page.state().lb.id, 'c5#1');
  for (const k of ['Delete', ' ', 'ArrowUp', 'ArrowDown']) t.page.handleKey(key(k));
  assert.equal(t.calls.length, before);
  assert.equal(t.confirms.length, 0);
  t.page.handleKey(key('ArrowRight')); assert.equal(t.page.state().lb.id, 'c6#1');
  t.page.handleKey(key('ArrowLeft')); assert.equal(t.page.state().lb.id, 'c5#1');
  t.page.handleKey(key('Escape'));
  assert.equal(t.page.state(), null);
  assert.equal(focused, 1);
  assert.equal(t.doc.listeners.keydown?.length || 0, 0);
});

test('the viewer: a disposed screen closes it, and a screen already gone is refused', async () => {
  const t = await mountViewer();
  const screen = t.context.createScreenLifecycle();
  t.context.Image = function () { this.complete = false; };
  t.page.openViewer(sample(3), {screen, index: 0});
  const pending = [...t.page.state().lb.pre.values()];
  assert.equal(pending.length, 2);
  screen.dispose();
  assert.ok(pending.every(img => img.src === ''), 'leaving the viewer stops pending downloads');
  assert.equal(t.doc.body.classList.contains('gal-lb-open'), false, 'the page under the viewer scrolls again');
  assert.equal(t.page.state(), null);
  assert.equal(t.doc.listeners.keydown?.length || 0, 0);
  assert.equal(t.page.openViewer(sample(3), {screen}), false);
  const next = t.context.createScreenLifecycle(); next.poll = () => {};
  await t.context.initGallery(next);
  assert.equal(t.page.state().viewer, undefined);
  assert.equal(t.page.state().items.length, 5);
});

test('the viewer: closing it unlinks its cleanup, an empty list and an open Gallery refuse, a missing file shows a note', async () => {
  const t = await mountViewer();
  assert.equal(t.page.openViewer([], {}), false);
  const screen = t.context.createScreenLifecycle();
  t.page.openViewer(sample(1), {screen, index: 99});
  const lb = t.page.state().lb;
  lb.media.fire('error');
  assert.match(textOf(lb.stage), /not on disk/);
  assert.equal(lb.prev.disabled, true);
  assert.equal(lb.next.disabled, true);
  assert.equal(t.page.handleKey(key(' ', {tagName: 'BUTTON'})), false, 'a focused button keeps Space');
  t.page.handleKey(key('Escape'));
  assert.equal(t.page.state(), null);
  screen.dispose();  // the cleanup was unlinked: nothing runs twice
  const gallery = await mount();
  assert.equal(gallery.page.openViewer(sample(2), {screen: gallery.screen}), false);
});

test('the lightbox preloads 4 images before and after the open one, and stops the ones that leave the range', async () => {
  const many = Array.from({length: 20}, (_, i) => item(i + 1));
  const t = await mount({list: () => ({items: many, next_cursor: null, total: 20})});
  const made = [];
  t.context.Image = function () { this.complete = false; this._src = ''; made.push(this);
    Object.defineProperty(this, 'src', {get: () => this._src, set: v => { this._src = v; }}); };
  const live = () => made.filter(i => i._src).map(i => Number(i._src.split('/')[4])).sort((a, b) => a - b);
  t.page.openLightbox(10);
  assert.deepEqual(live(), [6, 7, 8, 9, 11, 12, 13, 14]);
  // Next keeps the preload of the image it opens (11) loading, adds one at the far end and stops the one that fell out (6).
  const before = made.length;
  assert.equal(t.page.handleKey(key('ArrowRight')), true);
  assert.deepEqual(live(), [7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(made.length - before, 2);
  const six = made.find(i => i._src === '' && i !== undefined);
  assert.ok(six, 'the preload that left the range is stopped');
  // Ten quick Nexts never leave more than 9 downloads running (8 around the image, and the image).
  for (let n = 0; n < 10; n++) t.page.handleKey(key('ArrowRight'));
  assert.ok(live().length <= 9, String(live()));
  // The image that was on screen stops when the viewer moves on.
  const shown = t.page.state().lb.media;
  shown.complete = false;  // Still downloading.
  t.page.handleKey(key('ArrowLeft'));
  assert.equal(shown.src, '', 'the outgoing image download is stopped');
  // Close stops what is still loading.
  t.page.handleKey(key('Escape'));
  assert.deepEqual(live(), []);
});

test('the bulk bar has one Like toggle and icon buttons for ZIP and Delete (review pins zKZKxvXO, XZ7kXqMG, lumaXqCJ)', async () => {
  const t = await mount({'/api/gallery/like:POST': () => ({ok: true})});
  const bar = t.doc.getElementById('gal-bar');
  assert.equal(byKey(bar, 'bar:unlike'), null, 'no separate Unlike button');
  const like = byKey(bar, 'bar:like');
  t.page.select(1, 'toggle'); t.page.select(2, 'toggle');
  assert.equal(like.textContent, 'Like');
  assert.equal(like.attrs['aria-pressed'], 'false');
  await t.page.bulkLike(true);
  assert.equal(like.textContent, 'Unlike', 'all selected files are liked now');
  assert.equal(like.attrs['aria-pressed'], 'true');
  like.click();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(t.calls.filter(c => c.url === '/api/gallery/like').at(-1).body, {ids: [1, 2], liked: false}, 'the toggle unlikes');
  // A mixed selection offers Like.
  await t.page.bulkLike(true);
  t.page.select(3, 'toggle');
  assert.equal(like.textContent, 'Like');
  for (const [key, label] of [['bar:zip', 'Download ZIP'], ['bar:del', 'Delete']]) {
    const b = byKey(bar, key);
    assert.equal(b.textContent, '', `${label} shows only an icon`);
    assert.equal(b.attrs['aria-label'], label);
    assert.equal(b.title, label);
  }
  assert.ok(!/Favourite/.test(textOf(t.doc.body)), 'no Favourite text left');
});

test('the Download ZIP icon says why it is off past the limit and marks the preparing state', async () => {
  const t = await mount();
  const bar = t.doc.getElementById('gal-bar');
  const zip = byKey(bar, 'bar:zip');
  t.page.select(1, 'toggle');
  assert.equal(zip.attrs['aria-busy'], 'false');
  const state = t.page.state();
  state.busy = 'zip'; t.page.select(2, 'toggle');
  assert.equal(zip.attrs['aria-busy'], 'true');
  assert.equal(zip.attrs['aria-label'], 'Preparing ZIP…');
  state.busy = null;
  for (let i = 100; i < 600; i++) state.sel.add(i);
  t.page.select(3, 'toggle');
  assert.equal(zip.attrs['aria-disabled'], 'true');
  assert.match(zip.title, /A ZIP takes at most \d+ files\./);
});

test('Unlike keeps keyboard focus until it can move to the remaining card or Gallery search', async () => {
  const liked = [1, 2, 3].map(i => item(i, {liked: true}));
  const t = await mount({list: () => ({items: liked, next_cursor: null, total: 3}), '/api/gallery/like:POST': () => ({ok: true})}, {hash: '#gallery?source=favourites'});
  const bar = t.doc.getElementById('gal-bar'), like = byKey(bar, 'bar:like');
  t.page.select(1, 'toggle'); t.page.select(2, 'toggle');
  assert.equal(like.textContent, 'Unlike');
  like.focus(); like.click(); like.click();
  assert.ok(!like.disabled, 'native disabling drops focus before the response arrives');
  assert.equal(like.attrs['aria-disabled'], 'true');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(t.calls.filter(c => c.url === '/api/gallery/like').length, 1);
  assert.deepEqual(t.page.state().items.map(i => i.id), [3]);
  assert.equal(bar.hidden, true);
  assert.equal(t.doc.activeElement, byKey(t.doc.body, 'open:3'));
  t.page.select(3, 'toggle');
  assert.equal(like.attrs['aria-disabled'], 'false');
  like.focus(); like.click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(t.doc.activeElement, t.doc.getElementById('gal-search'));
});

test('the viewer panel has icon buttons for Download and Delete, and Delete still deletes (review pins XZ7kXqMG, lumaXqCJ)', async () => {
  const t = await mount({'/api/gallery/delete:POST': () => ({ok: true})});
  t.page.openLightbox(1);
  const panel = t.doc.body;
  const dl = byKey(panel, 'act:dl'), del = byKey(panel, 'act:del');
  for (const [b, label] of [[dl, 'Download'], [del, 'Delete']]) {
    assert.ok(b, label);
    assert.equal(b.textContent, '', `${label} shows only an icon`);
    assert.equal(b.attrs['aria-label'], label);
    assert.equal(b.title, label);
  }
  assert.match(del.className, /danger/);
  del.click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(t.confirms.length, 1, 'Delete asks first');
});

test('the load error text keeps its fixed fallback and shows the API detail', async () => {
  const FALLBACK = 'ControlPilot did not answer. Check the connection and try again.';
  const t = await mount({list: () => ({items: [], next_cursor: null, total: 0})});
  const shown = async error => { t.answers.list = () => { throw error; }; await t.page.load(false); return t.page.state(); };
  for (const error of [new Error('<html>Bad Gateway</html>'), new Error(''), new TypeError('Failed to fetch')]) {
    const s = await shown(error);
    assert.equal(s.phase, 'error');
    assert.equal(s.errorMsg, FALLBACK, error.message);
  }
  assert.equal((await shown(new Error('{"detail":"Disk is full."}'))).errorMsg, 'Disk is full.');
  assert.equal((await shown(new Error('{"detail":[{"msg":"too long"},{"msg":"bad"}]}'))).errorMsg, 'too long bad');
  assert.equal((await shown(new Error('{"detail":"The Gallery index is starting."}'))).phase, 'building');
  t.screen.dispose();
});

// main.js's own loadSection, so the cleanups run in the order the app registers them.
async function mountThroughMain() {
  const t = await mount();
  t.screen.dispose(); t.context.stopGallery();
  const main = fs.readFileSync('apps/Portal/static/js/main.js', 'utf8');
  const fn = name => { const start = main.indexOf(`function ${name}(`); return main.slice(start, main.indexOf('\n}\n', start) + 3); };
  Object.assign(t.doc, {querySelector: () => null, querySelectorAll: () => []});
  Object.assign(t.context.history, {pushState: (a, b, url) => { t.context.location.hash = url; }});
  Object.assign(t.context, {scrollTo() {}, closeSidebar() {}, setCopilotSectionVisibility() {}, contentEl: Object.assign(t.doc.createElement('div'), {querySelectorAll: () => []})});
  vm.runInContext(main.slice(0, main.indexOf('\nconst contentEl')).replace('let controlPilotUnlocked = false;', 'let controlPilotUnlocked = true;') + '\n' + fn('sectionOfHash') + 'async ' + fn('loadSection') + 'window.loadSection = loadSection;', t.context);
  vm.runInContext('viewCache.gallery = viewCache.dashboard = "<div></div>";', t.context);
  await t.context.loadSection('gallery');
  return t;
}

test('leaving the Gallery with the viewer open frees the page scroll and stops the video', async t0 => {
  const t = await mountThroughMain();
  t0.after(() => vm.runInContext('activeScreen?.dispose()', t.context));
  const page = t.page;
  page.state().items[1] = item(2, {kind: 'video'});
  page.openLightbox(2);
  const video = page.state().lb.media;
  let paused = 0; video.pause = () => { paused++; };
  assert.equal(t.doc.body.classList.contains('gal-lb-open'), true);
  await t.context.loadSection('dashboard');
  assert.equal(page.state(), null);
  assert.equal(t.doc.body.classList.contains('gal-lb-open'), false, 'the next page can scroll');
  assert.equal(paused, 1, 'the video stops');
});

test('disposing the Gallery for login removes the viewer without replacing the page', async t0 => {
  const t = await mountThroughMain();
  t0.after(() => vm.runInContext('activeScreen?.dispose()', t.context));
  t.page.openLightbox(1);
  const viewer = t.page.state().lb.root;
  assert.ok(t.doc.body.contains(viewer));
  // Session expiry disposes the screen but leaves the Gallery behind the login form.
  vm.runInContext('activeScreen.dispose()', t.context);
  assert.equal(t.doc.body.contains(viewer), false, 'the viewer must not cover the login form');
  assert.equal(t.doc.body.classList.contains('gal-lb-open'), false);
});
