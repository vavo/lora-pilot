const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor() { this.value = ''; this.checked = false; this.dataset = {}; this.events = {}; this.attributes = {}; this.textContent = ''; this.replaced = 0; }
  addEventListener(name, callback) { this.events[name] = callback; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  focus() { this.focused = true; }
  replaceChildren() { this.replaced++; }
}

// The Settings screen with fake answers. `answer(url, body)` returns a value or a promise, or throws.
async function open({screen, settings, answer, options = {families: [{base_models: [{id: 'realvisxl-v5', label: 'RealVisXL', installed: true}]}]}, hash = '#settings/general', runpod, pinsOnPage = false}) {
  const nodes = new Map(), get = id => { if (!nodes.has(id)) { const el = new Element(); el.id = id; nodes.set(id, el); } return nodes.get(id); };
  const radios = ['light', 'dark', 'system'].map(value => { const el = new Element(); el.value = value; return el; });
  const tabs = ['general', 'storage', 'keys', 'spending', 'access', 'mcp'].map(name => {
    const el = get('settings-tab-' + name); el.setAttribute('aria-controls', 'settings-panel-' + name); return el;
  });
  const sent = [], applied = [], reloads = [];
  const context = {
    window: {settingsReturnSection: null, applyControlPilotUiSettings: value => applied.push(value), applyCopilotDrawerDefaults: value => applied.push(value)},
    document: {getElementById: get, querySelector: selector => selector.includes('/review/pin-feedback.js') && pinsOnPage ? {} : null, querySelectorAll: selector => selector.includes('settings-theme') ? radios
      : selector.includes('settings-mcp-') ? [...fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8').matchAll(/id="(settings-mcp-[^"]+)"/g)].map(m => get(m[1])) : tabs},
    AbortController, URL, Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    location: {origin: 'http://localhost', hash, reload: () => reloads.push(1)},
    fetchJson: async (url, init) => {
      if (init?.method) { const body = JSON.parse(init.body); sent.push([url, body]); return answer(url, body); }
      if (url === '/api/settings') { if (settings instanceof Error) throw settings; return settings; }
      if (url === '/api/generate/options') return options;
      if (url === '/api/runpod/status') { if (runpod instanceof Error) throw runpod; return runpod; }
      return {set: true};
    },
  };
  context.window.fetchJson = context.fetchJson;
  vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/screen-lifecycle.js', 'utf8'), context);
  vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/settings.js', 'utf8'), context);
  await context.window.initSettings(screen);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const change = async (id, set) => { const el = get(id); set(el); el.events.change(); await settle(); };
  const pick = async index => { radios.forEach((radio, i) => { radio.checked = i === index; }); radios[index].events.change(); await settle(); };
  return {get, radios, sent, applied, settle, change, tabs, pick, reloads};
}
const echo = (url, body) => body;
const base = {theme: 'light', sidebar_compact: false, notifications_bubble: true, copilot_bubble: true, copilot_allow_all_urls: false, comfy_access: {}, starting_base_model: null, spending_reminder_usd: null};

test('there is no Save button and no filler text on the page', () => {
  const html = fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8');
  assert.doesNotMatch(html, /Save preferences|settings-ui-save|Changes apply when you save/);
  for (const gone of [/Only what you might need/, /Help icons/, /Changes save as you make them/, /Pick what suits the room/, /Leave blank to keep/, /Saved token is hidden/, /settings-hf-reveal/])
    assert.doesNotMatch(html, gone);
  assert.match(html, /Create Hugging Face API token/);
});

test('each general toggle saves by itself on its default and its other value', async () => {
  const page = await open({settings: base, answer: echo});
  for (const [id, key, url] of [['settings-sidebar-compact', 'sidebar_compact', '/api/settings/ui'], ['settings-notifications-bubble', 'notifications_bubble', '/api/settings/ui'],
    ['settings-copilot-bubble', 'copilot_bubble', '/api/settings/ui'], ['settings-copilot-allow-urls', 'allow_all_urls', '/api/settings/copilot-defaults']]) {
    const start = page.get(id).checked;
    for (const value of [!start, start]) {
      await page.change(id, el => { el.checked = value; });
      const [sentUrl, body] = page.sent.at(-1);
      assert.equal(sentUrl, url);
      assert.equal(body[key], value, id);
    }
  }
  assert.equal(page.get('settings-ui-status').textContent, 'Saved.');
  await page.pick(1);
  assert.equal(page.sent.at(-1)[1].theme, 'dark');
  assert.equal(page.applied.some(value => value.theme === 'dark'), true);  // the theme applies at once
});

test('a failed save shows the error and puts the control back to the last saved value', async () => {
  const page = await open({settings: base, answer: () => { throw new Error('{"detail":"Disk full"}'); }});
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  assert.equal(page.get('settings-sidebar-compact').checked, false);
  assert.equal(page.get('settings-ui-status').textContent, 'Could not save: Disk full');
});

test('two quick changes lose neither: saves run one at a time and the last change wins', async () => {
  const gates = [];
  const page = await open({settings: base, answer: (url, body) => new Promise(resolve => gates.push(() => resolve(body)))});
  page.get('settings-sidebar-compact').checked = true; page.get('settings-sidebar-compact').events.change();
  page.get('settings-notifications-bubble').checked = false; page.get('settings-notifications-bubble').events.change();
  await page.settle();
  assert.equal(page.sent.length, 1);  // the second waits for the first
  gates.shift()(); await page.settle(); await page.settle();
  assert.equal(page.sent.length, 2);
  assert.deepEqual([page.sent[1][1].sidebar_compact, page.sent[1][1].notifications_bubble], [true, false]);
  gates.shift()(); await page.settle();
  assert.equal(page.get('settings-ui-status').textContent, 'Saved.');
});

test('a late save answer does not overwrite a newer choice', async () => {
  const gates = [];
  const page = await open({settings: base, answer: (url, body) => new Promise(resolve => gates.push(() => resolve({...body, status: 'ok'})))});
  await page.pick(1);   // dark: its save waits for an answer
  await page.pick(2);   // system: chosen before the first answer arrives
  page.applied.length = 0;
  assert.equal(page.sent.length, 1);
  gates.shift()(); await page.settle(); await page.settle();
  // The first answer describes an old state while a newer change waits: it is not applied.
  assert.equal(page.applied.some(value => value.status === 'ok' && value.theme === 'dark'), false);
  assert.equal(page.sent.length, 2);
  assert.equal(page.sent[1][1].theme, 'system');
  gates.shift()(); await page.settle();
  assert.equal(page.radios[2].checked, true);
  assert.equal(page.applied.at(-1).theme, 'system');
});

test('the starting model saves nothing while it is off, and its value when it is on', async () => {
  const off = await open({settings: {...base, starting_base_model: 'gone'}, options: {}, answer: echo});
  assert.equal(off.get('settings-start-model').disabled, true);
  await off.change('settings-sidebar-compact', el => { el.checked = true; });
  assert.equal('starting_base_model' in off.sent[0][1], false);
  const on = await open({settings: base, answer: echo});
  assert.equal(on.get('settings-start-model').disabled, false);
  await on.change('settings-start-model', el => { el.value = 'realvisxl-v5'; });
  assert.equal(on.sent.at(-1)[1].starting_base_model, 'realvisxl-v5');
});

test('focus stays: a save never rebuilds or focuses the control the person is using', async () => {
  const page = await open({settings: base, answer: echo});
  const select = page.get('settings-start-model'), before = select.replaced;
  await page.change('settings-start-model', el => { el.value = 'realvisxl-v5'; });
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  assert.equal(select.replaced, before);
  assert.equal(page.get('settings-sidebar-compact').focused, undefined);
});

test('when settings cannot be read the controls stay off, an error shows and nothing is saved', async () => {
  const page = await open({settings: new Error('{"detail":"Pod busy"}'), answer: echo});
  assert.match(page.get('settings-load-error').textContent, /Could not load settings: Pod busy/);
  assert.equal(page.get('settings-load-error').hidden, false);
  for (const id of ['settings-sidebar-compact', 'settings-notifications-bubble', 'settings-copilot-allow-urls', 'settings-reminder-on', 'settings-reminder-usd'])
    assert.equal(page.get(id).disabled, true, id);
  page.get('settings-sidebar-compact').events.change();
  await page.settle();
  assert.equal(page.sent.length, 0);
});

test('spending reminder: off by default, on with an amount, off again, and a bad amount sends nothing', async () => {
  const page = await open({settings: base, answer: echo});
  assert.equal(page.get('settings-reminder-on').checked, false);
  page.get('settings-reminder-usd').value = '5';
  await page.change('settings-reminder-on', el => { el.checked = true; });
  assert.equal(page.sent.at(-1)[1].spending_reminder_usd, 5);
  await page.change('settings-reminder-usd', el => { el.value = '7.5'; });
  assert.equal(page.sent.at(-1)[1].spending_reminder_usd, 7.5);
  page.sent.length = 0;
  for (const bad of ['', '-2', '0', 'abc']) {
    await page.change('settings-reminder-usd', el => { el.value = bad; });
    assert.match(page.get('settings-reminder-status').textContent, /Enter an amount above 0/);
  }
  assert.equal(page.sent.length, 0);
  await page.change('settings-reminder-on', el => { el.checked = false; });
  assert.equal(page.sent.at(-1)[1].spending_reminder_usd, null);
  const loaded = await open({settings: {...base, spending_reminder_usd: 12}, answer: echo});
  assert.equal(loaded.get('settings-reminder-on').checked, true);
  assert.equal(loaded.get('settings-reminder-usd').value, '12');
});

test('a failed reminder save shows its error and goes back to off', async () => {
  const page = await open({settings: base, answer: () => { throw new Error('{"detail":"nope"}'); }});
  page.get('settings-reminder-usd').value = '4';
  await page.change('settings-reminder-on', el => { el.checked = true; });
  assert.equal(page.get('settings-reminder-on').checked, false);
  assert.equal(page.get('settings-reminder-status').textContent, 'Could not save: nope');
});

test('Spending shows Last 7 days, and Not available when the week is missing or failed, never $0.00', async () => {
  const run = {enabled: true, available: true, hourly_usd: 0.44, session_estimate_usd: 1, billing: {available: true, total_usd: 3.18}};
  const ok = await open({settings: base, answer: echo, hash: '#settings/spending', runpod: {...run, billing_week: {available: true, total_usd: 21.4}}});
  assert.equal(ok.get('settings-spend-week').textContent, '$21.40');
  for (const billing_week of [undefined, {available: false, reason: 'forbidden'}]) {
    const page = await open({settings: base, answer: echo, hash: '#settings/spending', runpod: {...run, billing_week}});
    assert.equal(page.get('settings-spend-week').textContent, 'Not available');
  }
  const failed = await open({settings: base, answer: echo, hash: '#settings/spending', runpod: new Error('down')});
  assert.match(failed.get('settings-spend-empty').textContent, /Could not load spending details/);
  assert.equal(failed.get('settings-spend-rows').hidden, true);
  assert.doesNotMatch(failed.get('settings-spend-week').textContent, /\$/);
});

// The status bar
function statusBar(limit) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) {
      const el = {hidden: true, textContent: '', title: '', style: {}, classes: new Set(), querySelector: () => ({style: {}})};
      el.classList = {toggle: (name, on) => { if (on) el.classes.add(name); else el.classes.delete(name); }};
      nodes.set(id, el);
    }
    return nodes.get(id);
  };
  const responses = [];
  const context = {window: {controlPilotSettings: {spending_reminder_usd: limit}}, document: {hidden: false, getElementById: get},
    fetchJson: async () => { const next = responses.shift(); if (next instanceof Error) throw next; return next; },
    setTimeout: () => 1, clearTimeout() {}, Date, Number, Math};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/status-bar.js', 'utf8'), context);
  return {context, get, responses};
}
const telemetry = {uptime_seconds: 600, gpus: [], disks: []};
const poll = async bar => { bar.context.window.statusBar.start(); for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

test('status bar: the cost warns past the reminder and never when it is off or the cost is under it', async () => {
  for (const [limit, spent, over] of [[5, 6.2, true], [5, 4, false], [5, 5, false], [null, 99, false], [undefined, 99, false]]) {
    const bar = statusBar(limit);
    bar.responses.push({session_estimate_usd: spent}, telemetry);
    await poll(bar);
    const cost = bar.get('statusbar-cost');
    assert.equal(cost.classes.has('is-over'), over, JSON.stringify([limit, spent]));
    assert.equal(cost.title, over ? `Over your $${limit} reminder` : '');
  }
});

test('status bar: no reminder from old numbers after a failed poll, and none when the cost is unknown', async () => {
  const bar = statusBar(5);
  bar.responses.push({session_estimate_usd: 9}, telemetry);
  await poll(bar);
  assert.equal(bar.get('statusbar-cost').classes.has('is-over'), true);
  bar.responses.push(new Error('down'));  // the next telemetry read fails
  bar.context.window.statusBar.stop();
  bar.context.window.statusBar.start();
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(bar.get('statusbar-cost').classes.has('is-over'), false);
  const unknown = statusBar(5);
  unknown.responses.push(new Error('no runpod'), telemetry);
  await poll(unknown);
  assert.equal(unknown.get('statusbar-cost').classes.has('is-over'), false);
  assert.equal(unknown.get('statusbar-cost').hidden, true);
});

test('review: a failed sidebar save puts back only the sidebar, never the theme', async () => {
  const page = await open({settings: {...base, theme: 'dark'}, answer: () => { throw new Error('{"detail":"Disk full"}'); }});
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  const revert = page.applied.at(-1);
  assert.equal(revert.sidebar_compact, false);
  assert.equal('theme' in revert, false);
});

test('review: a change in another group while a save runs still applies the first answer', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const page = await open({settings: base, answer: async (url, body) => { if (url === '/api/settings/ui') await held; return body; }});
  await page.change('settings-copilot-bubble', el => { el.checked = false; });
  await page.change('settings-copilot-allow-urls', el => { el.checked = true; });
  release(); await page.settle(); await page.settle(); await page.settle();
  assert.equal(page.applied.some(value => value.copilot_bubble === false), true);
  assert.equal(page.applied.some(value => value.copilot_allow_all_urls === true), true);  // the key copilot-global.js reads
});

test('review: applyControlPilotUiSettings with only the sidebar keeps the theme (main.js)', () => {
  const main = fs.readFileSync('apps/Portal/static/js/main.js', 'utf8');
  const start = main.indexOf('window.applyControlPilotUiSettings = function');
  const themes = [];
  const ctx = vm.createContext({setTheme: value => themes.push(value), isDesktopLayout: () => false, setSidebarCompact() {}, setCopilotSectionVisibility() {}, currentSection: 'settings'});
  ctx.window = ctx; ctx.window.workspaceStatus = {applySettings() {}};
  vm.runInContext(main.slice(start, main.indexOf('\n};', start) + 3), ctx);
  ctx.applyControlPilotUiSettings({sidebar_compact: true});
  assert.deepEqual(themes, []);
  ctx.applyControlPilotUiSettings({theme: 'dark'});
  assert.deepEqual(themes, ['dark']);
});

test('review: a saved field still current is applied when a newer change in the same group is pending', async () => {
  const gates = [];
  const page = await open({settings: base, answer: (url, body) => new Promise((resolve, reject) => gates.push([() => resolve({...body, status: 'ok'}), reject]))});
  await page.change('settings-notifications-bubble', el => { el.checked = false; });  // POST 1 waits
  await page.pick(1);                                                                    // dark, while POST 1 waits
  gates.shift()[0](); await page.settle(); await page.settle();                          // POST 1 saves
  gates.shift()[1](new Error('{"detail":"Disk full"}')); await page.settle(); await page.settle();  // POST 2 (theme) fails
  assert.equal(page.radios[0].checked, true);                                            // the theme goes back to light
  assert.equal(page.get('settings-notifications-bubble').checked, false);
  assert.equal(page.applied.some(value => value.notifications_bubble === false), true);  // the bubble hides at once
  assert.equal(page.applied.at(-1).theme, 'light');
});

test('review: the same field changed twice applies only the last saved value, and a failed revert applies the saved value', async () => {
  const gates = [];
  const page = await open({settings: base, answer: (url, body) => new Promise((resolve, reject) => gates.push([() => resolve(body), reject]))});
  await page.change('settings-notifications-bubble', el => { el.checked = false; });
  await page.change('settings-notifications-bubble', el => { el.checked = true; });
  gates.shift()[0](); await page.settle(); await page.settle();  // false is saved, but the box already says true
  assert.equal(page.applied.some(value => value.notifications_bubble === false), false);
  gates.shift()[1](new Error('{"detail":"Disk full"}')); await page.settle(); await page.settle();  // true fails
  assert.equal(page.get('settings-notifications-bubble').checked, false);  // back to what the server has
  assert.equal(page.applied.at(-1).notifications_bubble, false);           // and the page follows it
});

// Save orders: each control, the applied value and the server agree after every order of answers.
async function gatedOpen(screen) {
  const gates = [];
  const server = {...base};
  const page = await open({screen, settings: base, answer: (url, body) => new Promise((resolve, reject) => gates.push({url, body,
    ok: res => { if (url === '/api/settings/ui') Object.assign(server, body); else server.copilot_allow_all_urls = body.allow_all_urls; resolve(res ?? body); },
    fail: () => reject(new Error('{"detail":"Disk full"}'))}))});
  return {page, gates, server};
}
const lastApplied = (page, key) => { for (let i = page.applied.length - 1; i >= 0; i--) if (key in page.applied[i]) return page.applied[i][key]; return undefined; };
const settleAll = async page => { for (let i = 0; i < 6; i++) await page.settle(); };
const theme = page => ['light', 'dark', 'system'][page.radios.findIndex(r => r.checked)];
function invariants(page, server, label) {
  assert.equal(page.get('settings-notifications-bubble').checked, server.notifications_bubble, label + ' notif control vs server');
  assert.equal(page.get('settings-sidebar-compact').checked, server.sidebar_compact, label + ' sidebar control vs server');
  assert.equal(page.get('settings-copilot-allow-urls').checked, server.copilot_allow_all_urls, label + ' urls control vs server');
  assert.equal(theme(page), server.theme, label + ' theme control vs server');
  const n = lastApplied(page, 'notifications_bubble'); if (n !== undefined) assert.equal(n, page.get('settings-notifications-bubble').checked, label + ' notif applied');
  const s = lastApplied(page, 'sidebar_compact'); if (s !== undefined) assert.equal(s, page.get('settings-sidebar-compact').checked, label + ' sidebar applied');
  const t = lastApplied(page, 'theme'); if (t !== undefined) assert.equal(t, theme(page), label + ' theme applied');
  const u = lastApplied(page, 'copilot_allow_all_urls'); if (u !== undefined) assert.equal(u, page.get('settings-copilot-allow-urls').checked, label + ' urls applied');
}
const drain = async (page, gates, pick) => { let i = 0; while (gates.length) { const g = gates.shift(); pick(g, i++) ? g.fail() : g.ok(); await settleAll(page); } };

test('breaking: three quick changes, every success/failure order of the queued saves', async () => {
  for (let mask = 0; mask < 8; mask++) {
    const {page, gates, server} = await gatedOpen();
    await page.change('settings-notifications-bubble', el => { el.checked = false; });
    await page.pick(1);
    await page.change('settings-sidebar-compact', el => { el.checked = true; });
    await drain(page, gates, (g, i) => (mask >> (i % 3)) & 1);
    invariants(page, server, 'mask ' + mask);
  }
});

test('breaking: reject before success and success before reject', async () => {
  for (const order of [['fail', 'ok'], ['ok', 'fail'], ['fail', 'fail'], ['ok', 'ok']]) {
    const {page, gates, server} = await gatedOpen();
    await page.change('settings-sidebar-compact', el => { el.checked = true; });
    await page.change('settings-notifications-bubble', el => { el.checked = false; });
    for (const how of order) { const g = gates.shift(); g[how](); await settleAll(page); }
    await drain(page, gates, () => false);
    invariants(page, server, order.join());
  }
});

test('breaking: same field off/on/off with every answer pattern', async () => {
  for (let mask = 0; mask < 8; mask++) {
    const {page, gates, server} = await gatedOpen();
    const box = 'settings-notifications-bubble';
    await page.change(box, el => { el.checked = false; });
    await page.change(box, el => { el.checked = true; });
    await page.change(box, el => { el.checked = false; });
    await drain(page, gates, (g, i) => (mask >> (i % 3)) & 1);
    invariants(page, server, 'mask ' + mask);
  }
});

test('breaking: both groups, one fails', async () => {
  for (const failUrl of ['/api/settings/ui', '/api/settings/copilot-defaults']) {
    const {page, gates, server} = await gatedOpen();
    await page.change('settings-copilot-allow-urls', el => { el.checked = true; });
    await page.change('settings-notifications-bubble', el => { el.checked = false; });
    await page.pick(1);
    await drain(page, gates, g => g.url === failUrl);
    invariants(page, server, failUrl);
  }
});

test('breaking: random interleavings keep controls, applied values and server in step', async () => {
  let seed = 12345; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  for (let run = 0; run < 300; run++) {
    const {page, gates, server} = await gatedOpen();
    const log = [];
    for (let step = 0; step < 8; step++) {
      const a = rnd(6);
      if (a === 0) { const v = !!rnd(2); log.push('notif ' + v); await page.change('settings-notifications-bubble', el => { el.checked = v; }); }
      else if (a === 1) { const v = rnd(3); log.push('theme ' + v); await page.pick(v); }
      else if (a === 2) { const v = !!rnd(2); log.push('side ' + v); await page.change('settings-sidebar-compact', el => { el.checked = v; }); }
      else if (a === 3) { const v = !!rnd(2); log.push('urls ' + v); await page.change('settings-copilot-allow-urls', el => { el.checked = v; }); }
      else if (gates.length) { const ok = rnd(2); log.push(ok ? 'ok' : 'fail'); const g = gates.shift(); ok ? g.ok() : g.fail(); await settleAll(page); }
    }
    await drain(page, gates, () => { const f = rnd(2); log.push(f ? 'fail' : 'ok'); return f; });
    try { invariants(page, server, 'run ' + run); } catch (e) { e.message += '\nSEQUENCE: ' + log.join(' | '); throw e; }
  }
});

test('breaking: no stale error when the failed control was changed back before the answer', async () => {
  const {page, gates} = await gatedOpen();
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  await page.change('settings-sidebar-compact', el => { el.checked = false; });
  gates.shift().fail(); await settleAll(page);
  await drain(page, gates, () => false);
  assert.doesNotMatch(page.get('settings-ui-status').textContent, /Saving/);
});

test('breaking: an error from one save is not wiped by the next save of another field', async () => {
  const {page, gates} = await gatedOpen();
  await page.change('settings-notifications-bubble', el => { el.checked = false; });
  await page.pick(1);
  gates.shift().fail(); await settleAll(page);
  gates.shift().ok(); await settleAll(page);
  assert.match(page.get('settings-ui-status').textContent, /Could not save/);
});

test('breaking: a server answer with a missing field', async () => {
  const {page, gates} = await gatedOpen();
  await page.change('settings-notifications-bubble', el => { el.checked = false; });
  gates.shift().ok({theme: 'light'});
  await settleAll(page);
  assert.equal(lastApplied(page, 'notifications_bubble'), false);
});

test('breaking: a server answer with another value than sent', async () => {
  const {page, gates} = await gatedOpen();
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  gates.shift().ok({sidebar_compact: false});
  await settleAll(page);
  assert.equal(page.get('settings-sidebar-compact').checked, lastApplied(page, 'sidebar_compact'));
});

let lateFetch = () => { throw new Error('no page'); };
test('breaking: the screen closes mid-save, then the save fails or succeeds', async () => {
  for (const how of ['ok', 'fail']) {
    const lifecycle = (() => { const ctx = {AbortController}; ctx.window = ctx; ctx.fetchJson = (...a) => lateFetch(...a); ctx.window.fetchJson = ctx.fetchJson; vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/screen-lifecycle.js', 'utf8'), ctx); return ctx.window.createScreenLifecycle(); })();
    const gates = [];
    lateFetch = async (url, init) => init?.method ? new Promise((resolve, reject) => gates.push({ok: () => resolve({}), fail: () => reject(new Error('Disk full'))})) : url === '/api/settings' ? base : url === '/api/generate/options' ? {families: []} : {set: true};
    const page = await open({screen: lifecycle, settings: base, answer: () => ({})});
    await page.change('settings-notifications-bubble', el => { el.checked = false; });
    await page.pick(1);
    const n = page.applied.length;
    lifecycle.dispose();
    assert.equal(gates.length, 1, how + ': one POST pending');
    gates.shift()[how](); await settleAll(page);
    assert.equal(gates.length, 0, how + ': no further POST after the screen closed');
    assert.equal(page.applied.length, n, how + ': nothing applied after close');
  }
});

test('an error clears when the failed field saves on a retry in the same run', async () => {
  const {page, gates} = await gatedOpen();
  await page.change('settings-notifications-bubble', el => { el.checked = false; });
  await page.pick(1);
  gates.shift().fail(); await settleAll(page);                                   // notifications fails and goes back on
  await page.change('settings-notifications-bubble', el => { el.checked = false; });  // retry while the theme save waits
  gates.shift().ok(); await settleAll(page);                                     // theme saves: the error stays
  assert.match(page.get('settings-ui-status').textContent, /Could not save/);
  gates.shift().ok(); await settleAll(page);                                     // the retry saves
  assert.equal(page.get('settings-ui-status').textContent, 'Saved.');
});

test('Feedback button: off by default, a saved change reloads the page once, and a failed save puts it back', async () => {
  const page = await open({settings: base, answer: (url, body) => ({status: 'ok', review_pins: body.enabled})});
  const sw = page.get('settings-review-pins'), note = page.get('settings-review-pins-note');
  assert.deepEqual([sw.checked, sw.disabled, note.textContent], [false, false, '']);
  await page.change('settings-review-pins', el => { el.checked = true; });
  assert.deepEqual(page.sent.at(-1), ['/api/settings/review-pins', {enabled: true}]);
  assert.equal(page.reloads.length, 1);
  // Without a password, the open address is the one warning.
  assert.equal(note.textContent, 'No password: anyone with this address can read and add comments.');
  assert.equal(note.className, 'settings-warn');

  const failed = await open({settings: base, answer: () => { throw new Error('{"detail":"Disk full"}'); }});
  await failed.change('settings-review-pins', el => { el.checked = true; });
  assert.equal(failed.get('settings-review-pins').checked, false);
  assert.equal(failed.get('settings-review-pins-note').textContent, '');
  assert.equal(failed.get('settings-ui-status').textContent, 'Could not save: Disk full');
  assert.equal(failed.reloads.length, 0);
});

test('Feedback button: on then off before the first answer ends where the page is, so no reload', async () => {
  const gates = [];
  const page = await open({settings: base, answer: (url, body) => new Promise(resolve => gates.push(() => resolve({review_pins: body.enabled})))});
  page.get('settings-review-pins').checked = true; page.get('settings-review-pins').events.change();
  page.get('settings-review-pins').checked = false; page.get('settings-review-pins').events.change();
  await page.settle();
  gates.shift()(); await page.settle(); await page.settle();
  gates.shift()(); await page.settle();
  assert.deepEqual(page.sent.map(([, body]) => body.enabled), [true, false]);
  assert.equal(page.reloads.length, 0);
  // A page that shows the pins reloads when they are turned off.
  const shown = await open({settings: {...base, review_pins: true}, pinsOnPage: true, answer: (url, body) => ({review_pins: body.enabled})});
  assert.equal(shown.get('settings-review-pins').checked, true);
  await shown.change('settings-review-pins', el => { el.checked = false; });
  assert.equal(shown.reloads.length, 1);
});

test('Feedback button: LP_REVIEW keeps it on and locked, a password removes the warning, an older file reads as off', async () => {
  const env = await open({settings: {...base, review_pins: false, review_pins_env: true}, answer: echo});
  assert.deepEqual([env.get('settings-review-pins').checked, env.get('settings-review-pins').disabled], [true, true]);
  assert.equal(env.get('settings-review-pins-note').textContent, 'On because LP_REVIEW=1 is set.');
  const guarded = await open({settings: {...base, review_pins: true, password_enabled: true}, pinsOnPage: true, answer: echo});
  assert.equal(guarded.get('settings-review-pins-note').textContent, '');
  const older = await open({settings: base, answer: echo});  // no review_pins field
  assert.equal(older.get('settings-review-pins').checked, false);
  await older.change('settings-sidebar-compact', el => { el.checked = true; });
  assert.equal(older.sent.some(([url]) => url === '/api/settings/review-pins'), false);
});

test('Feedback button: a page out of step with the saved switch asks for a reload, and a failed save elsewhere stops the automatic one', async () => {
  // Another tab turned it on, or the save ended after the person left Settings: this page has no pins.
  const stale = await open({settings: {...base, review_pins: true}, answer: echo});
  assert.equal(stale.get('settings-review-pins-note').textContent, 'Reload the page to apply it.');
  assert.equal(stale.reloads.length, 0);
  const gates = [];
  const page = await open({settings: base, answer: (url, body) => new Promise((resolve, reject) => gates.push([url, body, resolve, reject]))});
  page.get('settings-sidebar-compact').checked = true; page.get('settings-sidebar-compact').events.change();
  await page.settle();
  page.get('settings-review-pins').checked = true; page.get('settings-review-pins').events.change();
  gates.shift()[3](new Error('{"detail":"Disk full"}')); await page.settle(); await page.settle();
  const [url, body, resolve] = gates.shift();
  assert.equal(url, '/api/settings/review-pins');
  resolve({review_pins: body.enabled}); await page.settle(); await page.settle();
  assert.equal(page.reloads.length, 0);
  assert.equal(page.get('settings-ui-status').textContent, 'Could not save: Disk full');
  assert.equal(page.get('settings-review-pins-note').textContent, 'Reload the page to apply it.');
});
