// Loads the real screen-lifecycle.js, lora-flow-logic.js, the LoRA stage files and lora-page.js with held fetches.
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {document} = require(require("node:path").resolve(__dirname, "runs_stage_fake_dom.js"));
const REPO = process.env.REPO || process.cwd();
const src = p => fs.readFileSync(path.join(REPO, 'apps/Portal/static', p), 'utf8');

function boot() {
  const calls = [];
  const ctx = {document, console, setTimeout, clearTimeout, AbortController, JSON, Promise, Object, Array, Number, String, Math, Date, Set, Map, Error, RegExp, URLSearchParams,
    history: {replaceState() {}}, location: {hash: ''}};
  ctx.window = ctx;
  ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => {
    const call = {url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, resolve, reject, signal: opts.signal};
    calls.push(call);
  });
  vm.createContext(ctx);
  vm.runInContext(src('js/screen-lifecycle.js'), ctx);
  vm.runInContext(src('js/lora-flow-logic.js'), ctx);
  vm.runInContext(src('js/lora-build-stage.js'), ctx);
  vm.runInContext(src('js/lora-photos-stage.js'), ctx);
  vm.runInContext(src('js/lora-runs-done.js'), ctx);
  vm.runInContext(src('js/lora-train-stage.js'), ctx);
  vm.runInContext(src('js/lora-test-stage.js'), ctx);
  vm.runInContext(src('js/lora-page.js'), ctx);
  document.body.replaceChildren();
  const rootEl = document.createElement('div'); rootEl.id = 'lw-root'; document.body.append(rootEl);
  const h = (tag, props = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (name === 'class') el.className = value;
      else if (name === 'text') el.textContent = value;
      else if (name === 'on') for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn);
      else if (['type', 'href', 'disabled', 'hidden', 'title', 'value', 'id', 'download'].includes(name)) el[name] = value;
      else el.setAttribute(name, value === true ? '' : String(value));
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  };
  const shared = {h, svg: () => h('span'), ICON: {}, errorText: e => String(e?.message || e), strip: () => h('div'), thumb: () => h('div'),
    canGenerate: () => false, hasFile: () => false, noDownloadReason: () => '', plural: (n, a, b) => `${n} ${n === 1 ? a : b}`, familyLabel: () => 'FLUX'};
  const screen = ctx.createScreenLifecycle();
  return {ctx, calls, screen, shared, root: rootEl, page: ctx.loraPage};
}
const tick = () => new Promise(r => setImmediate(r));
async function settle(n = 10) { for (let i = 0; i < n; i++) await tick(); }
const pending = (calls, url, method) => calls.filter(c => c.url.startsWith(url) && (!method || c.method === method) && !c.done);
function answer(call, value) { call.done = true; call.resolve(JSON.parse(JSON.stringify(value))); }

const GIB = 1024 ** 3;
const item = (id, extra = {}) => ({id, name: 'Maya ' + id.slice(0, 4), source: 'trained', status: 'empty', family: 'flux1', base_model: 'base-a', trigger: 'mayaxp',
  dataset: '1_ds', dataset_info: {images: 12, captioned_images: 12, preview_files: [], missing: false, name: '1_ds'}, output_names: ['maya'], runs: [], run_count: 0,
  checkpoint: null, checkpoint_count: 0, latest_run: null, test: null, ...extra});
const bases = [{id: 'base-a', label: 'A', installed: true}, {id: 'base-b', label: 'B', installed: true}];
const est = (seconds, extra = {}) => ({profile: 'regular', family: 'flux1', gpu: 'RTX 3090', hourly_usd: null,
  presets: Object.fromEntries(['quick_test', 'regular', 'high_quality'].map(p => [p, {steps: 1200, seconds, cost_usd: null, checkpoint_bytes: null, basis: 'b', reason: '', cost_reason: ''}])),
  disk: {free_bytes: 200 * GIB, launch_bytes: 2 * GIB, checkpoint_bytes: null, error: '', block: false, low: false},
  trigger: {trigger: 'mayaxp', captions: 3, with_trigger: 3, starts: 3, error: ''}, ...extra});

// Opens the Runs stage of a LoRA and answers the item, base-model, preflight and runs reads.
async function openRuns(B, id, extra = {}) {
  const shown = B.page.show({view: 'item', id, stage: 'train'}, {screen: B.screen, shared: B.shared, go() {}});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`)[0], item(id, extra));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: bases});
  await shown; await settle();
  for (const c of pending(B.calls, '/api/training/runs')) answer(c, {runs: []});
  for (const c of pending(B.calls, '/api/training/preflight')) answer(c, {missing: [], conflicts: []});
  await settle();
}
const startButton = B => B.root.find(n => n.id === 'lw-start');
const presetText = (B, profile) => { const p = B.root.find(n => n.getAttribute('data-profile') === profile); return p ? p.textContent : null; };
const field = (B, key) => B.root.find(n => n.id === `lw-hw-${key}`);
// Install before boot: the VM captures the timer functions when it starts.
function useTestClock(test) {
  let clock;
  test.beforeEach(t => {
    clock = t.mock.timers;
    clock.enable({apis: ['setTimeout', 'Date'], now: Date.now()});
  });
  return {tick: ms => clock.tick(ms)};
}

module.exports = {boot, settle, pending, answer, item, est, GIB, openRuns, startButton, presetText, field, bases, document, useTestClock};
