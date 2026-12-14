const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const tick = () => new Promise(r => setImmediate(r));

function barPage(responses, settings) {
  const nodes = new Map(), timers = [];
  const get = id => { if (!nodes.has(id)) { const meter = {style: {}}; const n = {hidden: false, textContent: '', title: '', style: {}, classes: new Set(),
    classList: {toggle(name, on) { on ? n.classes.add(name) : n.classes.delete(name); }}, querySelector: () => meter, meter}; nodes.set(id, n); } return nodes.get(id); };
  const win = {controlPilotSettings: settings};
  const page = vm.createContext({window: win, document: {getElementById: get, hidden: false}, Date, Math, Number,
    setTimeout: fn => timers.push(fn), clearTimeout() {}, fetchJson: async p => { const r = responses[p]; if (typeof r === 'function') return r(); if (r instanceof Error) throw r; return r; }});
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/status-bar.js', 'utf8'), page);
  return {bar: win.statusBar, get, timers, win};
}
const tel = {uptime_seconds: 60, gpus: [], disks: []};

test('over the reminder: warn class; at the limit: not; stale after failed poll: cleared; fresh poll: back', async () => {
  let fail = false;
  const ui = barPage({'/api/runpod/status': {enabled: true, session_estimate_usd: 6}, '/api/telemetry': () => { if (fail) throw new Error('x'); return tel; }}, {spending_reminder_usd: 5});
  ui.bar.start(); await tick();
  assert.ok(ui.get('statusbar-cost').classes.has('is-over'));
  fail = true; await ui.timers.shift()(); await tick();
  assert.ok(!ui.get('statusbar-cost').classes.has('is-over'), 'stale must not warn');
  assert.equal(ui.get('statusbar-cost').title, '');
  fail = false; await ui.timers.shift()(); await tick();
  assert.ok(ui.get('statusbar-cost').classes.has('is-over'));
});

test('limit equal, reminder off, bad limits, unknown cost: never warn', async () => {
  for (const [limit, spent] of [[6, 6], [null, 6], [undefined, 6], ['5', 6], [0, 6], [-1, 6], [NaN, 6], [5, null], [5, undefined], [5, 'x'], [Infinity, 6]]) {
    const ui = barPage({'/api/runpod/status': {enabled: true, session_estimate_usd: spent}, '/api/telemetry': tel}, {spending_reminder_usd: limit});
    ui.bar.start(); await tick();
    assert.ok(!ui.get('statusbar-cost').classes.has('is-over'), `${limit}/${spent}`);
  }
});

test('runpod poll returns null (failed) after being over: no stale number kept to warn', async () => {
  let n = 0;
  const ui = barPage({'/api/runpod/status': () => { if (n++) throw new Error('x'); return {enabled: true, session_estimate_usd: 9}; }, '/api/telemetry': tel}, {spending_reminder_usd: 5});
  ui.bar.start(); await tick();
  assert.ok(ui.get('statusbar-cost').classes.has('is-over'));
  ui.win.statusBar.stop; // new poll after >60s
  const realNow = Date.now; Date.now = () => realNow() + 120000;
  try { await ui.timers.shift()(); await tick(); } finally { Date.now = realNow; }
  assert.equal(ui.get('statusbar-cost').hidden, true);
  assert.ok(!ui.get('statusbar-cost').classes.has('is-over'));
});

test('showReminder without controlPilotSettings (null) does not throw', async () => {
  const ui = barPage({'/api/runpod/status': {enabled: true, session_estimate_usd: 9}, '/api/telemetry': tel}, null);
  ui.bar.start(); await tick(); ui.bar.showReminder();
});

// ---- storage rows
function storagePage(categories, extra = {}) {
  const nodes = new Map();
  class El { constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.textContent = ''; this.className = ''; this.disabled = false; this.value = ''; this.open = false; }
    append(...c) { this.children.push(...c); } replaceChildren(...c) { this.children = c; } setAttribute(k, v) { this.attributes[k] = v; } close() { this.open = false; } showModal() { this.open = true; } }
  const get = id => { if (!nodes.has(id)) { const e = new El('x'); e.id = id; nodes.set(id, e); } return nodes.get(id); };
  const data = {disk: {}, warnings: [], categories, candidates: [{id: 'c1', label: 'Run A ckpt', category: 'Checkpoint', file_count: 2, size_bytes: 2048, reclaim_bytes: 1024}], ...extra};
  const calls = [];
  const lifecycle = {latest: () => ({active: true, json: async (url, init) => { calls.push([url, init && init.body]); if (url.endsWith('/preview')) return {token: 't', file_count: 2, reclaim_bytes: 1024, items: [{label: 'Run A ckpt', file_count: 2, size_bytes: 2048}]}; if (url.endsWith('/cleanup')) return {message: 'ok', removed_files: 2, estimated_reclaimed_bytes: 1024}; return data; }}), dispose() {}};
  const ctx = {window: {}, document: {getElementById: get, createElement: t => new El(t)}, formatBytes: b => `${b}B`, renderStorageUsage() {}, taskError: m => ({err: m})};
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/storage.js', 'utf8'), ctx);
  return {ctx, get, calls, lifecycle, El};
}

test('storage rows: missing category, unknown category, null size, link per known name', async () => {
  const p = storagePage([{name: 'Models', size_bytes: 5}, {name: 'Mystery', size_bytes: 7}, {name: 'Outputs', size_bytes: 0}, {name: 'Datasets'}]);
  p.ctx.window.storagePage.init(p.lifecycle); await tick(); await tick();
  const rows = p.get('storage-categories').children;
  assert.equal(rows.length, 4);
  const links = rows.map(r => r.children.filter(c => c.tag === 'a').map(a => a.href));
  assert.deepEqual(links, [['#models'], [], ['#gallery'], ['#datasets']]);
  assert.equal(p.get('storage-error').children.length, 0, 'no error shown');
});

test('storage rows: empty categories list and categories not an array', async () => {
  const p = storagePage([]);
  p.ctx.window.storagePage.init(p.lifecycle); await tick(); await tick();
  assert.equal(p.get('storage-categories').children.length, 0);
  const q = storagePage(null);
  q.ctx.window.storagePage.init(q.lifecycle); await tick(); await tick();
  assert.equal(q.get('storage-scan').disabled, false, 'scan button re-enabled after a bad answer');
});

test('cleanup selection, review and remove still work inside the fold', async () => {
  const p = storagePage([{name: 'Models', size_bytes: 5}]);
  p.ctx.window.storagePage.init(p.lifecycle); await tick(); await tick();
  const item = p.get('storage-items').children[0]; const check = item.children[0];
  check.checked = true; check.onchange();
  assert.match(p.get('storage-selected').textContent, /1 item selected/);
  assert.equal(p.get('storage-review').disabled, false);
  await p.get('storage-review').onclick(); await tick();
  assert.ok(p.get('storage-review-dialog').open);
  p.get('storage-confirm-check').checked = true; p.get('storage-confirm-check').onchange();
  assert.equal(p.get('storage-confirm').disabled, false);
  await p.get('storage-confirm').onclick(); await tick(); await tick();
  assert.ok(p.calls.some(c => c[0].endsWith('/cleanup')));
  assert.equal(p.get('storage-review-dialog').open, false);
});

test('HTML: every id storage.js uses exists exactly once, and the fold holds the cleanup controls', () => {
  const html = fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8');
  const js = fs.readFileSync('apps/Portal/static/js/storage.js', 'utf8');
  for (const id of new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map(m => m[1])))
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, id);
  const fold = html.slice(html.indexOf('id="storage-fold"'), html.indexOf('</details>', html.indexOf('id="storage-fold"')));
  for (const id of ['storage-search', 'storage-filter', 'storage-items', 'storage-review', 'storage-selected']) assert.ok(fold.includes(`id="${id}"`), id);
  assert.ok(!html.slice(html.indexOf('id="storage-fold"')).split('</details>')[0].includes('<details'), 'no nested details');
});
