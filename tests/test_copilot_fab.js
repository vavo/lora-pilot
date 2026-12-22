const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/${name}`, 'utf8');

// The Copilot button in the status bar shows only while the Copilot service runs (review pin sa9dQ2XD), on every page.
function page({settings = {}, answers}) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {id, hidden: false, disabled: false, textContent: '', placeholder: '', value: '', listeners: {}, attrs: {},
      cls: new Set(), get classList() { const c = this.cls; return {add: n => c.add(n), remove: n => c.delete(n), toggle: (n, on) => on ? c.add(n) : c.delete(n), contains: n => c.has(n)}; },
      addEventListener(name, fn) { this.listeners[name] = fn; }, setAttribute(k, v) { this.attrs[k] = v; }, focus() { doc.activeElement = this; }});
    return nodes.get(id);
  };
  const calls = [];
  const doc = {activeElement: null, getElementById: node, querySelector: sel => sel === '#theme-toggle button' ? node('theme-light') : null};
  const ctx = vm.createContext({console, setTimeout, setInterval: () => 0, alert() {}, CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o?.detail; } },
    document: doc});
  const listeners = {};
  ctx.window = ctx;
  ctx.addEventListener = (name, fn) => { listeners[name] = fn; };
  ctx.dispatchEvent = event => listeners[event.type]?.(event);
  ctx.controlPilotSettings = settings;
  ctx.fetchJson = async url => { calls.push(url); const a = answers.shift(); if (a instanceof Error) throw a; return a; };
  const main = read('js/main.js');
  const start = main.indexOf('function setCopilotSectionVisibility'), end = main.indexOf('\n}\n', start) + 3;
  vm.runInContext(main.slice(start, end), ctx);
  vm.runInContext(read('js/copilot-global.js'), ctx);
  return {ctx, doc, node, fab: node('copilot-fab'), drawer: node('copilot-drawer'), calls};
}
const tick = () => new Promise(r => setTimeout(r, 0));

test('the Copilot button starts hidden and shows only when the sidecar answers', async () => {
  assert.match(read('index.html'), /<button id="copilot-fab"[^>]* hidden/);
  // The sidecar's own /status has no sidecar_reachable field; only ControlPilot's 503 fallback sets it to false.
  const p = page({answers: [{copilot_in_path: true, copilot_path: '/usr/bin/copilot'}]});
  await tick();
  assert.equal(p.fab.hidden, false);
  assert.equal(p.ctx.copilotRunning, true);
});

test('a stopped sidecar hides the button; the setting off hides it while it runs', async () => {
  const stopped = page({answers: [{sidecar_reachable: false, copilot_in_path: false}]});
  await tick();
  assert.equal(stopped.fab.hidden, true);
  const off = page({settings: {copilot_bubble: false}, answers: [{sidecar_reachable: true, copilot_in_path: true}]});
  await tick();
  assert.equal(off.fab.hidden, true);
});

test('a failed status read keeps the last known state; Stop on Services hides the button at once', async () => {
  const p = page({answers: [{sidecar_reachable: true, copilot_in_path: true}, new Error('network'), {sidecar_reachable: true}]});
  await tick();
  assert.equal(p.fab.hidden, false);
  p.ctx.dispatchEvent(new p.ctx.CustomEvent('focus'));  // a poll that fails
  await tick();
  assert.equal(p.fab.hidden, false, 'one lost poll does not hide the button');
  p.ctx.dispatchEvent(new p.ctx.CustomEvent('copilot-service-action', {detail: 'stop'}));
  assert.equal(p.fab.hidden, true);
  p.ctx.dispatchEvent(new p.ctx.CustomEvent('copilot-service-action', {detail: 'start'}));
  await tick();
  assert.equal(p.fab.hidden, false);
});

test('the button waits for the settings: no flash while they load, also with the setting off', async () => {
  const p = page({settings: null, answers: [{copilot_in_path: true}]});
  await tick();
  assert.equal(p.fab.hidden, true, 'settings not read yet');
  p.ctx.controlPilotSettings = {copilot_bubble: true};
  p.ctx.setCopilotSectionVisibility();
  assert.equal(p.fab.hidden, false);
});

test('when Copilot stops, focus on the button moves to the open drawer Start, or to the theme buttons (breaking review)', async () => {
  const p = page({answers: [{copilot_in_path: true}, {copilot_in_path: true}]});
  await tick();
  p.fab.focus(); p.fab.listeners.click(); await tick();
  assert.ok(p.drawer.classList.contains('open'));
  p.ctx.dispatchEvent(new p.ctx.CustomEvent('copilot-service-action', {detail: 'stop'}));
  assert.equal(p.fab.hidden, true);
  assert.equal(p.doc.activeElement, p.node('copilot-drawer-start'));
  assert.ok(p.drawer.classList.contains('open'), 'the drawer stays open with its Start button');
  const q = page({answers: [{copilot_in_path: true}]});
  await tick();
  q.fab.focus();
  q.ctx.dispatchEvent(new q.ctx.CustomEvent('copilot-service-action', {detail: 'stop'}));
  assert.equal(q.doc.activeElement, q.node('theme-light'));
});
