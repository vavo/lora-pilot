// The download list while a build sets up (lora-flow-logic.js setupView, v6 audit F5).
// Run from the repo root: node --test tests/test_setup_view.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const window = {};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../apps/Portal/static/js/lora-flow-logic.js'), 'utf8'), {window});
const {setupView} = window.loraFlowLogic;
const GB = 1024 ** 3;
const job = (o = {}) => ({setup: [
  {id: 'dataset-qwen-edit', name: 'Qwen Image Edit 2511', bytes: 20 * GB, state: 'done', pct: 100},
  {id: 'realvisxl-v5', name: 'RealVisXL V5', bytes: 10 * GB, state: 'running', pct: 50},
  {id: 'dataset-local-captioner', name: 'Qwen3-VL captioner', bytes: 4 * GB, state: 'waiting', pct: 0}], ...o});

test('one row per model with its size and state, a total and the time left with its basis', () => {
  const v = setupView(job());
  assert.deepEqual(v.rows.map(r => [r.name, r.size]), [['Qwen Image Edit 2511', '20 GB · Done'], ['RealVisXL V5', '5.0 GB / 10 GB'], ['Qwen3-VL captioner', '4.0 GB · waiting']]);
  assert.equal(v.title, '25 GB of 34 GB');
  assert.equal(Math.round(v.pct), 74);
  assert.match(v.eta.text, /^~\d+ min$/);
  assert.match(v.eta.basis, /a guess/);
});

test('a measured speed replaces the guess', () => {
  const v = setupView(job({setup_rate: 9 * GB / 600}));
  assert.equal(v.eta.text, '~10 min');
  assert.equal(v.eta.basis, 'the download speed so far');
});

test('no list, an empty list or a wrong type gives null', () => {
  for (const j of [null, {}, {setup: []}, {setup: 'x'}, {setup: {}}]) assert.equal(setupView(j), null);
});

test('an odd row gives no total and no time: never 0, NaN or a wrong sum', () => {
  for (const bad of [null, 'x', -1, NaN, Infinity, '10']) {
    const v = setupView(job({setup: [...job().setup.slice(0, 2), {id: 'x', name: 'X', bytes: bad, state: 'waiting'}]}));
    assert.equal(v.total, null);
    assert.equal(v.eta, null);
    assert.equal(v.pct, null);
    assert.equal(v.title, '1 model of 3 ready');
    assert.equal(v.rows[2].size, 'size not checked · waiting');
    assert.doesNotMatch(JSON.stringify(v), /NaN|Infinity/);
  }
});

test('odd states, progress and names fall back to safe text', () => {
  const v = setupView({setup: [{id: 'a', bytes: GB, state: 'weird', pct: 50}, {id: 'b', name: '', bytes: GB, state: 'running', pct: 900}, {bytes: GB, state: 'waiting'}], setup_rate: -5});
  assert.deepEqual(v.rows.map(r => [r.name, r.state, r.pct]), [['a', 'waiting', 0], ['b', 'running', 0], ['A model', 'waiting', 0]]);
  assert.match(v.eta.basis, /a guess/);
  const withNull = setupView({setup: [{id: 'a', bytes: GB, state: 'done'}, null]});
  assert.deepEqual(withNull.rows.map(r => [r.name, r.size]), [['a', '1.0 GB · Done'], ['A model', 'size not checked · waiting']]);
  assert.equal(withNull.eta, null);
});

test('all done shows no time left', () => {
  const v = setupView({setup: job().setup.map(r => ({...r, state: 'done'}))});
  assert.equal(v.eta, null);
  assert.equal(v.pct, 100);
});

test('a failed row shows no time left', () => {
  const v = setupView(job({setup: job().setup.map((r, i) => i === 1 ? {...r, state: 'failed'} : r)}));
  assert.equal(v.eta, null);
  assert.equal(v.rows[1].size, '10 GB · Failed');
});

test('a few bytes left show no "~0 s left"', () => {
  const v = setupView({setup: [{id: 'a', name: 'A', bytes: 1000, state: 'running', pct: 99}]});
  assert.equal(v.eta, null);
});
