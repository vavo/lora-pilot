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
async function open({settings, answer, options = {families: [{base_models: [{id: 'realvisxl-v5', label: 'RealVisXL', installed: true}]}]}, hash = '#settings/general', runpod}) {
  const nodes = new Map(), get = id => { if (!nodes.has(id)) { const el = new Element(); el.id = id; nodes.set(id, el); } return nodes.get(id); };
  const radios = ['light', 'dark', 'system'].map(value => { const el = new Element(); el.value = value; return el; });
  const tabs = ['general', 'storage', 'keys', 'spending', 'access', 'mcp'].map(name => {
    const el = get('settings-tab-' + name); el.setAttribute('aria-controls', 'settings-panel-' + name); return el;
  });
  const sent = [], applied = [];
  const context = {
    window: {settingsReturnSection: null, applyControlPilotUiSettings: value => applied.push(value), applyCopilotDrawerDefaults: value => applied.push(value)},
    document: {getElementById: get, querySelector: () => null, querySelectorAll: selector => selector.includes('settings-theme') ? radios
      : selector.includes('settings-mcp-') ? [...fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8').matchAll(/id="(settings-mcp-[^"]+)"/g)].map(m => get(m[1])) : tabs},
    AbortController, URL, Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    location: {origin: 'http://localhost', hash},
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
  await context.window.initSettings();
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const change = async (id, set) => { const el = get(id); set(el); el.events.change(); await settle(); };
  const pick = async index => { radios.forEach((radio, i) => { radio.checked = i === index; }); radios[index].events.change(); await settle(); };
  return {get, radios, sent, applied, settle, change, tabs, pick};
}
const echo = (url, body) => body;
const base = {theme: 'light', sidebar_compact: false, notifications_bubble: true, copilot_bubble: true, copilot_allow_all_urls: false, comfy_access: {}, starting_base_model: null, spending_reminder_usd: null};
const deferred = () => { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); p.res = res; p.rej = rej; return p; };

test('burst theme, sidebar, model with out-of-order answers: last state wins, nothing lost', async () => {
  const waits = [];
  const page = await open({settings: base, answer: (url, body) => { const d = deferred(); waits.push([body, d]); return d; }});
  await page.pick(1);
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  await page.change('settings-start-model', el => { el.value = 'realvisxl-v5'; });
  assert.equal(waits.length, 1);
  waits[0][1].res(waits[0][0]); await page.settle(); await page.settle();
  assert.ok(waits.length >= 2);
  const last = waits[waits.length - 1];
  assert.equal(last[0].theme, 'dark'); assert.equal(last[0].sidebar_compact, true); assert.equal(last[0].starting_base_model, 'realvisxl-v5');
  last[1].res(last[0]); await page.settle(); await page.settle();
  assert.equal(waits.length, 2);
  assert.equal(page.get('settings-sidebar-compact').checked, true);
});

test('a save fails after a newer change: newer kept, older reverted', async () => {
  const waits = [];
  const page = await open({settings: base, answer: () => { const d = deferred(); waits.push(d); return d; }});
  await page.change('settings-notifications-bubble', el => { el.checked = false; });
  await page.change('settings-copilot-bubble', el => { el.checked = false; });
  waits[0].rej(new Error('boom')); await page.settle(); await page.settle();
  assert.equal(page.get('settings-notifications-bubble').checked, true);
  assert.equal(page.get('settings-copilot-bubble').checked, false);
  assert.ok(waits.length >= 2, 'newer change must still be saved');
});

test('failed save reverts, status says could not save', async () => {
  let n = 0;
  const page = await open({settings: base, answer: (u, b) => { if (n++ === 0) throw new Error('x'); return b; }});
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  assert.equal(page.get('settings-sidebar-compact').checked, false);
  assert.match(page.get('settings-ui-status').textContent, /Could not save/);
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  assert.equal(page.sent.at(-1)[1].sidebar_compact, true);
});

test('/api/settings read fails at load: controls disabled, nothing saved', async () => {
  const page = await open({settings: new Error('down'), answer: echo});
  for (const id of ['settings-sidebar-compact', 'settings-reminder-on', 'settings-reminder-usd', 'settings-notifications-bubble', 'settings-copilot-allow-urls'])
    assert.equal(page.get(id).disabled, true, id);
  const el = page.get('settings-sidebar-compact');
  el.checked = true; el.events.change && el.events.change(); await page.settle();
  assert.equal(page.sent.length, 0);
});

test('reminder: invalid amounts are not sent; valid are', async () => {
  const page = await open({settings: base, answer: echo});
  await page.change('settings-reminder-on', el => { el.checked = true; });
  for (const v of ['0', '-4', '', 'abc', '1e999']) await page.change('settings-reminder-usd', el => { el.value = v; });
  for (const [, b] of page.sent) if ('spending_reminder_usd' in b) assert.ok(b.spending_reminder_usd === null || (Number.isFinite(b.spending_reminder_usd) && b.spending_reminder_usd > 0), JSON.stringify(b));
  await page.change('settings-reminder-usd', el => { el.value = '12.5'; });
  assert.equal(page.sent.at(-1)[1].spending_reminder_usd, 12.5);
  await page.change('settings-reminder-on', el => { el.checked = false; });
  assert.equal(page.sent.at(-1)[1].spending_reminder_usd, null);
});

test('reminder invalid while on: other change keeps saved reminder', async () => {
  const page = await open({settings: {...base, spending_reminder_usd: 5}, answer: echo});
  await page.change('settings-reminder-usd', el => { el.value = ''; });
  await page.change('settings-sidebar-compact', el => { el.checked = true; });
  const b = page.sent.at(-1)[1];
  assert.ok(!('spending_reminder_usd' in b) || b.spending_reminder_usd === 5, JSON.stringify(b));
});

test('reminder save failure reverts reminder controls', async () => {
  const page = await open({settings: {...base, spending_reminder_usd: 5}, answer: () => { throw new Error('no'); }});
  await page.change('settings-reminder-usd', el => { el.value = '9'; });
  assert.equal(page.get('settings-reminder-usd').value, '5');
  assert.match(page.get('settings-reminder-status').textContent, /Could not save/);
});

test('late answer of older save does not overwrite newer theme', async () => {
  const waits = [];
  const page = await open({settings: base, answer: (u, b) => { const d = deferred(); waits.push([b, d]); return d; }});
  await page.pick(1); await page.pick(0);
  waits[0][1].res({...waits[0][0]}); await page.settle(); await page.settle();
  assert.equal(page.applied.map(a => a.theme).filter(Boolean).at(-1), 'light');
});

test('reminder: first on with default value 5 saves 5 only when valid', async () => {
  const page = await open({settings: base, answer: echo});
  page.get('settings-reminder-usd').value = '5';
  await page.change('settings-reminder-on', el => { el.checked = true; });
  assert.equal(page.sent.at(-1)[1].spending_reminder_usd, 5);
});
