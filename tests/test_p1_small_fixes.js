const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');

// A small fake DOM: enough for the Gallery state card and the LoRA strip.
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.className = ''; this.textContent = ''; this.listeners = {}; this.style = {}; this.hidden = false; this.parent = null; }
  get classList() { const el = this; return {add() {}, remove() {}, toggle() {}, contains: n => el.className.split(' ').includes(n)}; }
  set id(v) { this._id = v; El.ids.set(v, this); }
  get id() { return this._id; }
  append(...nodes) { for (const n of nodes) { if (typeof n === 'string') this.textContent += n; else { n.parent = this; this.children.push(n); } } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {}
  contains() { return false; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  setAttribute(name, value) { this.attrs[name] = value; }
  getAttribute(name) { return this.attrs[name]; }
  focus() {}
}
El.ids = new Map();
const walk = (node, fn) => { fn(node); node.children.forEach(c => walk(c, fn)); };
const textOf = node => [node.textContent || '', ...node.children.map(textOf)].join(' ').replace(/\s+/g, ' ').trim();
const findAll = (root, pred) => { const out = []; walk(root, n => { if (pred(n)) out.push(n); }); return out; };
const plain = v => JSON.parse(JSON.stringify(v));
const has = (node, cls) => node.className.split(' ').includes(cls);
const fakeDocument = () => {
  El.ids = new Map();
  const doc = {activeElement: null, body: new El('body'), createElement: tag => new El(tag), getElementById: id => El.ids.get(id) || null, addEventListener() {}, removeEventListener() {}};
  const page = new El('div'); page.id = 'gal-page';
  for (const id of ['gal-total', 'gal-search', 'gal-sort', 'gal-filters-btn', 'gal-notices', 'gal-rail', 'gal-scrim', 'gal-meta', 'gal-state', 'gal-gridwrap', 'gal-grid', 'gal-more', 'gal-load-more', 'gal-sentinel', 'gal-bar']) { const el = new El('div'); el.id = id; page.append(el); }
  doc.body.append(page);
  return doc;
};

async function mountGallery(answers, hash = '#gallery') {
  const doc = fakeDocument();
  const fetchJson = async url => {
    const path = url.split('?')[0];
    const key = path === '/api/gallery' ? 'list' : path === '/api/gallery/counts' ? 'counts' : path;
    if (!answers[key]) throw new Error('unexpected ' + key);
    return answers[key](url);
  };
  const context = vm.createContext({document: doc, console, setTimeout, clearTimeout, queueMicrotask, AbortController, DOMException, URL, URLSearchParams, Intl, Number, Math, JSON, Date, Promise, RegExp, Set, Map,
    crypto: {getRandomValues: a => require('node:crypto').randomFillSync(a)}, confirm: () => true, location: {hash}, history: {replaceState() {}}, localStorage: {getItem: () => null, setItem() {}},
    addEventListener() {}, removeEventListener() {}, loadSection() {}});
  context.window = context;
  vm.runInContext(read('utils') + '\n' + read('dom') + '\n' + read('screen-lifecycle') + '\n' + read('gallery-lightbox') + '\n' + read('gallery'), context);
  context.fetchJson = fetchJson;
  const screen = context.createScreenLifecycle();
  screen.poll = () => {};
  await context.initGallery(screen);
  return {doc, context, state: El.ids.get('gal-state')};
}
const EMPTY = {items: [], next_cursor: null, total: 0};

test('F6: an unfiltered empty Gallery says "No images yet", also when the counts did not arrive', async () => {
  const noCounts = await mountGallery({list: () => EMPTY, counts: () => { throw new Error('offline'); }});
  assert.match(textOf(noCounts.state), /No images yet/);
  assert.match(textOf(noCounts.state), /Go to Generate/);
  assert.doesNotMatch(textOf(noCounts.state), /Nothing matches|Clear filters/);
  const withCounts = await mountGallery({list: () => EMPTY, counts: () => ({total: 0, sources: {}, collections: [], tags: [], loras: [], status: {}})});
  assert.match(textOf(withCounts.state), /No images yet/);
});

test('F6: an empty page with more files (a next page, or a total above 0) never says "No images yet"', async () => {
  const counts = () => { throw new Error('offline'); };
  const next = await mountGallery({list: () => ({items: [], next_cursor: 'c', total: 5}), counts});
  assert.doesNotMatch(textOf(next.state), /No images yet|Go to Generate/);
  assert.match(textOf(next.state), /Load more/);
  const total = await mountGallery({list: () => ({items: [], next_cursor: null, total: 7}), counts});
  assert.doesNotMatch(textOf(total.state), /No images yet|Go to Generate/);
  assert.match(textOf(total.state), /Reload/);
});

test('F6: deleting the last files of a page ends on "No images yet" when nothing is left', async () => {
  const t = await mountGallery({list: () => ({items: [{id: 1, name: 'a.png', kind: 'image'}], next_cursor: null, total: 1}), counts: () => ({total: 0, sources: {}, collections: [], tags: [], loras: [], status: {}})});
  const G = t.context.galleryPage;
  const S = G.state(); S.items = []; S.total = 0;
  await G.refreshCounts(true);
  assert.match(textOf(t.state), /No images yet/);
});

test('F6: a filtered empty Gallery says "Nothing matches"', async () => {
  const t = await mountGallery({list: () => EMPTY, counts: () => { throw new Error('offline'); }}, '#gallery?q=robot');
  assert.match(textOf(t.state), /Nothing matches/);
  assert.match(textOf(t.state), /Clear filters/);
  assert.doesNotMatch(textOf(t.state), /No images yet/);
});

test('F6: deleting the last loaded match of a filtered page keeps Load more and the filter', async () => {
  const urls = [];
  let page = 0;
  const t = await mountGallery({
    list: url => { urls.push(url); return page++ ? {items: [{id: 2, name: 'b.png', kind: 'image'}], next_cursor: null, total: 5} : {items: [{id: 1, name: 'a.png', kind: 'image'}], next_cursor: 'c', total: 6}; },
    counts: () => ({total: 9, sources: {}, collections: [], tags: [], loras: [], status: {}}),
    '/api/gallery/delete': () => ({deleted: [1], failed: []})}, '#gallery?q=robot');
  const G = t.context.galleryPage;
  await G.deleteFiles([1]);
  await G.refreshCounts(true);
  assert.equal(G.state().total, 5);
  assert.equal(G.state().next, 'c');
  assert.match(textOf(t.state), /Load more/);
  assert.doesNotMatch(textOf(t.state), /Nothing matches|No images yet/);
  const button = findAll(t.state, n => n.tag === 'button' && /Load more/.test(textOf(n)))[0];
  for (const fn of button.listeners.click) await fn({});
  await new Promise(r => setTimeout(r, 0));
  const last = new URL(urls.at(-1), 'http://x');
  assert.equal(last.searchParams.get('q'), 'robot');
  assert.equal(last.searchParams.get('cursor'), 'c');
  assert.deepEqual(plain(G.state().items.map(i => i.id)), [2]);
  assert.match(textOf(t.state), /^$/);
});

test('F6: an empty page with a cursor offers Load more with or without a filter; without a cursor it keeps its own card', async () => {
  const counts = () => { throw new Error('offline'); };
  const cases = [
    ['#gallery', 'c', 4, /More files are on the next page.*Load more/, /No images yet|Nothing matches/],
    ['#gallery?q=robot', 'c', 4, /More matches are on the next page.*Load more/, /No images yet|Nothing matches/],
    ['#gallery', null, 0, /No images yet/, /Load more|Nothing matches/],
    ['#gallery?q=robot', null, 0, /Nothing matches.*Clear filters/, /Load more|No images yet/],
    ['#gallery?q=robot', null, 3, /Reload/, /Load more|No images yet|Nothing matches/],
  ];
  for (const [hash, next, total, yes, no] of cases) {
    const t = await mountGallery({list: () => ({items: [], next_cursor: next, total}), counts}, hash);
    assert.match(textOf(t.state), yes, `${hash} ${next}`);
    assert.doesNotMatch(textOf(t.state), no, `${hash} ${next}`);
    assert.equal(El.ids.get('gal-more').hidden, true, 'one Load more only');
  }
});

test('F6: a Load more answer that arrives after a delete does not bring the deleted file back', async () => {
  let n = 0, release;
  const t = await mountGallery({
    list: () => (++n === 1 ? {items: [{id: 1, name: 'a.png', kind: 'image'}], next_cursor: 'c', total: 6} : new Promise(r => { release = r; })),
    counts: () => { throw new Error('offline'); },
    '/api/gallery/delete': () => ({deleted: [1], failed: []})}, '#gallery?q=robot');
  const G = t.context.galleryPage;
  const more = G.loadMore();
  await G.deleteFiles([1]);
  release({items: [{id: 1, name: 'a.png', kind: 'image'}, {id: 2, name: 'b.png', kind: 'image'}], next_cursor: null, total: 6});
  await more;
  assert.deepEqual(plain(G.state().items.map(i => i.id)), [2]);
  assert.equal(G.state().total, 5);
});

const flowWindow = {};
vm.runInNewContext(read('lora-flow-logic'), {window: flowWindow});
const flow = flowWindow.loraFlowLogic;
const users = n => Array.from({length: n}, (_, i) => ({id: String(i + 1), name: `L${i + 1}`}));

test('F9: used by shows two names, then a count of the whole list', () => {
  const line = list => flow.usedText(flow.usedParts(list));
  assert.equal(line([]), '');
  assert.equal(line(users(1)), 'L1');
  assert.equal(line(users(2)), 'L1 and L2');
  assert.equal(line(users(3)), 'L1, L2 and 1 more');
  assert.equal(line(users(124)), 'L1, L2 and 122 more');
  // Only the first two are links; the count is text.
  const parts = flow.usedParts(users(124));
  assert.deepEqual(plain(parts.filter(p => typeof p !== 'string').map(p => p.id)), ['1', '2']);
  assert.equal(parts.length, 4);
});

test('F9: a user without a name shows "A LoRA"; a user without an id and a bad list are skipped', () => {
  assert.equal(flow.usedText(flow.usedParts([{id: 'x'}, {id: 'y', name: '  '}])), 'A LoRA and A LoRA');
  assert.equal(flow.usedText(flow.usedParts([null, {name: 'no id'}, {id: '1', name: 'A'}])), 'A');
  for (const bad of [null, undefined, 'x', {}]) assert.deepEqual(plain(flow.usedParts(bad)), []);
});

test('F13: a compact list-row strip has 4 columns, each with a bar and a sub-line; the page strip has no bar', () => {
  const window = {formatBytes: n => `${n}`, loraFlowLogic: flow};
  vm.runInNewContext(read('dom') + '\n' + read('loras'), {window, document: {createElement: tag => new El(tag)}, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: window.formatBytes});
  const item = {id: 'a'.repeat(32), name: 'L', source: 'trained', status: 'ready', dataset: 'd', checkpoint_count: 0,
    dataset_info: {name: 'd', images: 12, captioned_images: 12, preview_files: []}};
  const compact = window.lorasShared.strip(item, {compact: true});
  assert.ok(has(compact, 'is-compact'));
  const cols = compact.children;
  assert.equal(cols.length, 4);
  assert.deepEqual(cols.map(li => textOf(findAll(li, n => n.tag === 'strong')[0].children.at(-1))), ['Dataset', 'Captions', 'Runs', 'Test']);
  for (const li of cols) {
    assert.equal(findAll(li, n => has(n, 'lw-bar')).length, 1);
    assert.equal(findAll(li, n => n.tag === 'small').length, 1);
  }
  assert.match(textOf(cols[0]), /12 images/);
  assert.match(textOf(cols[1]), /12 captioned/);
  assert.match(cols[3].children[0].className, /is-locked/);
  const tabs = window.lorasShared.strip(item, {});
  assert.equal(findAll(tabs, n => has(n, 'lw-bar')).length, 0);
});
