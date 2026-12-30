// Step 5 cleanup: the old entry points to TrainPilot open the LoRA flow, and removed parts leave no reference.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = path => fs.readFileSync(`apps/Portal/static/${path}`, 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const A = 'a'.repeat(32), B = 'b'.repeat(32), RUN = 'c'.repeat(32);

// lorasTrain with a fake LoRA list. answer is the list, an Error, or a function that resolves later.
function setup(answer) {
  const calls = [];
  const window = {formatBytes: n => `${n} B`,
    fetchJson: async path => { calls.push(['fetch', path]); const value = typeof answer === 'function' ? await answer() : answer; if (value instanceof Error) throw value; return value; },
    loadSection: name => { calls.push(['section', name]); return Promise.resolve(true); }};
  const location = {hash: '#datasets'};
  vm.runInNewContext(file('js/lora-flow-logic.js'), {window});
  vm.runInNewContext(file('js/dom.js') + '\n' + file('js/loras.js'), {window, document: {}, setTimeout, CSS: {escape: s => s}, location, history: {replaceState() {}}, formatBytes: window.formatBytes});
  return {window, calls, location};
}
const lora = extra => ({id: A, name: 'Red robot', source: 'trained', status: 'ready', dataset: '1_red', runs: [RUN], ...extra});

test('Train on a dataset opens the Runs stage of the newest LoRA that uses it', async () => {
  const {window, calls} = setup({loras: [lora({id: B, dataset: '1_other', runs: []}), lora(), lora({id: 'd'.repeat(32)})]});
  await window.lorasTrain({dataset: '1_red'});
  assert.deepEqual(plain(calls), [['fetch', '/api/lora-library'], ['section', 'loras']]);
  assert.equal(window.pendingLorasRoute, `#loras/${A}/train`);
  assert.equal(window.pendingNewLoraDataset, undefined);
});

test('a dataset that no LoRA uses opens New LoRA with that dataset chosen', async () => {
  const {window} = setup({loras: [lora({source: 'downloaded', dataset: '1_new'}), lora({id: B, dataset: '1_new', status: 'deleting'})]});
  await window.lorasTrain({dataset: '1_new'});
  assert.equal(window.pendingLorasRoute, '#loras/new');
  assert.equal(window.pendingNewLoraDataset, '1_new');
});

test('a tray run opens the Runs stage of its LoRA; a run no LoRA lists opens classic guided training', async () => {
  let t = setup({loras: [lora({dataset: '1_x'})]});
  await t.window.lorasTrain({runId: RUN});
  assert.equal(t.window.pendingLorasRoute, `#loras/${A}/train`);
  t = setup({loras: [lora({runs: []})]});
  await t.window.lorasTrain({runId: RUN});
  assert.deepEqual(plain(t.calls.at(-1)), ['section', 'trainpilot']);
  assert.equal(t.window.pendingTrainingRun, RUN);
  assert.equal(t.window.pendingLorasRoute, undefined);
});

test('a LoRA list that does not load is an error on the LoRAs page, never "no LoRA" and never a new draft', async () => {
  for (const answer of [new Error('{"detail":"Records are locked"}'), {}]) {
    const {window} = setup(answer);
    await window.lorasTrain({dataset: '1_red'});
    if (answer instanceof Error) {
      assert.equal(window.pendingLorasRoute, '#loras');
      assert.match(window.pendingLorasNote, /Could not find the LoRA of the dataset “red”\. Records are locked/);
      assert.equal(window.pendingNewLoraDataset, undefined);
    } else {
      // An answer with no list is malformed: it must not count as "no LoRA" either.
      assert.equal(window.pendingLorasRoute, '#loras');
      assert.match(window.pendingLorasNote, /Could not find the LoRA/);
    }
  }
});

test('a late answer after the user opened another page, or clicked again, moves nobody', async () => {
  let release;
  const t = setup(() => new Promise(resolve => { release = resolve; }));
  const first = t.window.lorasTrain({dataset: '1_red'});
  t.location.hash = '#models';
  release({loras: [lora()]}); await first;
  assert.deepEqual(plain(t.calls), [['fetch', '/api/lora-library']]);
  const fail = setup(() => new Promise((_, reject) => { release = reject; }));
  const late = fail.window.lorasTrain({dataset: '1_red'});
  fail.location.hash = '#gallery';
  release(new Error('slow')); await late;
  assert.equal(fail.window.pendingLorasNote, undefined);
  const answers = [];
  const twice = setup(() => new Promise(resolve => answers.push(resolve)));
  const a = twice.window.lorasTrain({dataset: '1_red'}), b = twice.window.lorasTrain({dataset: '1_new'});
  answers[1]({loras: [lora()]}); await b;
  answers[0]({loras: [lora()]}); await a;
  assert.equal(twice.window.pendingNewLoraDataset, '1_new');
  assert.equal(twice.calls.filter(c => c[0] === 'section').length, 1);
});

test('a failed read while the LoRAs page is open shows the error on that list, and leaves no note behind', async () => {
  const els = new Map();
  const el = id => { if (!els.has(id)) els.set(id, {id, hidden: false, children: [], listeners: {}, append(...k) { this.children.push(...k); }, replaceChildren(...k) { this.children = k; },
    addEventListener(name, fn) { this.listeners[name] = fn; }, setAttribute() {}, querySelector: () => null, querySelectorAll: () => []}); return els.get(id); };
  const make = tag => { const node = el(Symbol(tag)); node.tag = tag; node.classList = {add() {}, remove() {}, toggle() {}}; node.style = {}; return node; };
  const document = {getElementById: el, createElement: make, createTextNode: text => ({text}), addEventListener() {}, removeEventListener() {}, querySelector: () => null, activeElement: null};
  const location = {hash: '#loras'};
  let answer = {loras: []};
  const window = {formatBytes: n => `${n} B`, scrollTo() {}, fetchJson: async () => { if (answer instanceof Error) throw answer; return answer; },
    addEventListener() {}, removeEventListener() {}, loadSection: () => assert.fail('the open section must not reload'),
    createScreenLifecycle: () => ({active: true, onCleanup() {}, poll() {}, json: async () => window.fetchJson()})};
  vm.runInNewContext(file('js/lora-flow-logic.js'), {window});
  vm.runInNewContext(file('js/dom.js') + '\n' + file('js/loras.js'), {window, document, setTimeout, CSS: {escape: s => s}, location, history: {replaceState() {}}, formatBytes: window.formatBytes});
  await window.initLoras(window.createScreenLifecycle());
  answer = new Error('Records are locked');
  await window.lorasTrain({runId: RUN});
  const texts = []; const walk = n => { if (!n || typeof n !== 'object') return; if (n.textContent) texts.push(n.textContent); if (n.text) texts.push(n.text); (n.children || []).forEach(walk); };
  walk(el('lp-state'));
  assert.ok(texts.some(t => /Could not find the LoRA of this run\. Records are locked/.test(t)), JSON.stringify(texts));
  assert.equal(window.pendingLorasNote, null);
});

test('malformed items in the list are skipped, never thrown on, and never match by substring', async () => {
  const {window} = setup({loras: [null, 7, lora({runs: {0: RUN}}), lora({id: B, runs: `x${RUN}x`}), lora({id: 'd'.repeat(32), runs: 5, dataset: '1_red'})]});
  await window.lorasTrain({runId: RUN, dataset: '1_red'});
  // No item lists the run as a real list, so the dataset decides: the first good match.
  assert.equal(window.pendingLorasRoute, `#loras/${A}/train`);
  const run = setup({loras: [null, lora({runs: 'x' + RUN})]});
  await run.window.lorasTrain({runId: RUN});
  assert.equal(run.window.pendingTrainingRun, RUN);
});

test('New LoRA drops a chosen dataset that is gone from the library, and says so', () => {
  const page = file('js/lora-page.js');
  assert.match(page, /if \(S\.dataset && Array\.isArray\(S\.datasets\) && !S\.datasets\.some\(d => d\.name === S\.dataset\)\) \{\n\s*if \(S\.source === "existing"\) S\.error = `The dataset “\$\{S\.dataset\.replace\(\/\^\\d\+_\/, ""\)\}” is no longer in your library\. Choose another one\.`;\n\s*S\.dataset = "";/);
});

test('the new LoRA page takes the chosen dataset once', () => {
  const page = file('js/lora-page.js');
  assert.match(page, /const preset = window\.pendingNewLoraDataset;\n\s*window\.pendingNewLoraDataset = null;\n\s*if \(typeof preset === "string" && preset\) \{ S\.source = "existing"; S\.dataset = preset; loadDatasets\(\); \}/);
});

test('no entry point sends a dataset to the old form', () => {
  for (const name of ['datasets', 'tagpilot', 'workspace-status']) {
    assert.doesNotMatch(file(`js/${name}.js`), /pendingTrainDataset/, name);
  }
  assert.match(file('js/datasets.js'), /function openTrainingDataset\(name\) \{\n  window\.lorasTrain\(\{dataset: name\}\);\n\}/);
  assert.match(file('js/tagpilot.js'), /onTrain: name => window\.lorasTrain\(\{dataset: name\}\)/);
});

test('removed CSS rules have no user left', () => {
  const sources = ['index.html', ...fs.readdirSync('apps/Portal/static/js').map(f => `js/${f}`), ...fs.readdirSync('apps/Portal/static/views').map(f => `views/${f}`)].map(file)
    .concat(fs.readFileSync('apps/TagPilot/index.html', 'utf8')).join('\n');
  const css = fs.readdirSync('apps/Portal/static/css').map(f => file(`css/${f}`)).join('\n');
  for (const name of ['ds-table', 'ds-list-heading', 'ds-name', 'ds-previews', 'ds-caption-state', 'ds-actions', 'ds-next', 'settings-hf-heading', 'settings-hf-state',
    'hf-box', 'panel-header', 'panel-title', 'stack-sm', 'stack-md', 'grid-3', 'badge-dot', 'accent-ring', 'link-accent', 'page-hero', 'w-320', 'code-link',
    'fw-600', 'fw-700', 'text-12', 'text-13', 'text-center', 'text-right', 'gap-6', 'mt-6', 'mt-16', 'items-start', 'justify-between']) {
    const word = new RegExp(`(^|[^\\w-])${name}($|[^\\w-])`);
    assert.doesNotMatch(sources, word, `${name} is used`);
    assert.doesNotMatch(css, new RegExp(`[.#]${name}($|[^\\w-])`), `${name} is still styled`);
  }
  assert.doesNotMatch(css, /(^|\n)\.dot[ .{]/);
});
