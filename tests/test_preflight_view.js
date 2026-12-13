// The download block of the generate form (lora-flow-logic.js preflightView).
// Run from the repo root: node --test tests/test_preflight_view.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const window = {};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../apps/Portal/static/js/lora-flow-logic.js'), 'utf8'), {window});
const {preflightView} = window.loraFlowLogic;
const GB = 1024 ** 3;
const answer = (o = {}) => ({missing: ['a', 'b'], downloads: [{id: 'a', name: 'Model A', bytes: 20 * GB, why: 'Makes images.'}, {id: 'b', name: 'Model B', bytes: 10 * GB, why: 'Reads text.'}],
  download_bytes: 30 * GB, free_bytes: 100 * GB, free_error: null, ...o});
const line = (v, label) => v.lines.find(l => l.label.startsWith(label))?.text;
const everything = v => JSON.stringify(v);

test('totals, free disk before and after, times with their basis, cost', () => {
  const v = preflightView(answer(), {count: 30, hourly_usd: 0.44});
  assert.equal(v.kind, 'download');
  assert.equal(v.title, '2 downloads · 30 GB');
  assert.deepEqual(v.rows.map(r => [r.name, r.size, r.why]), [['Model A', '20 GB', 'Makes images.'], ['Model B', '10 GB', 'Reads text.']]);
  assert.equal(line(v, 'Free disk'), '100 GB before → 70 GB after');
  assert.match(line(v, 'Download'), /^~10 min at about 50 MB\/s/);
  assert.match(line(v, 'Then 30 images'), /^~2 h, based on a typical 4 min per image/);
  assert.match(line(v, 'GPU cost'), /^~\$0\.96 on your pod at \$0\.44/);
});

test('a disk too small says so', () => {
  assert.match(line(preflightView(answer({free_bytes: 5 * GB}), {count: 30}), 'Free disk'), /not enough/);
});

test('missing or odd fields say "not checked" and show no 0, NaN or $0.00', () => {
  for (const bad of [answer({free_bytes: undefined}), answer({free_bytes: null, free_error: 'The disk could not be read: I/O error'}), answer({free_bytes: 'x'})]) {
    const v = preflightView(bad, {count: 30, hourly_usd: null});
    assert.match(line(v, 'Free disk'), /^not checked/);
    assert.ok(!v.lines.some(l => l.label === 'GPU cost'));
    assert.doesNotMatch(everything(v), /NaN|undefined|\$0\.00|\b0 B/);
  }
  assert.match(line(preflightView(answer({free_bytes: null, free_error: 'The disk could not be read: I/O error'}), {}), 'Free disk'), /I\/O error/);
  for (const hourly of [0, null, undefined, NaN, 'x', -1]) {
    assert.ok(!preflightView(answer(), {count: 30, hourly_usd: hourly}).lines.some(l => l.label === 'GPU cost'));
  }
  for (const bad of [null, {}, {missing: 'oops'}, {missing: {a: 1}}]) {
    const v = preflightView(bad, {count: 30});
    assert.equal(v.kind, 'unchecked'); assert.match(v.text, /^Not checked/);
  }
  const noSize = preflightView(answer({downloads: undefined}), {count: 30});
  assert.equal(noSize.rows[0].name, 'a'); assert.equal(noSize.rows[0].size, 'size not checked');
  assert.doesNotMatch(noSize.title, /GB/);
  assert.doesNotMatch(everything(noSize), /NaN|undefined/);
});

test('nothing missing says the models are installed', () => {
  const v = preflightView({missing: [], problems: []}, {count: 30});
  assert.equal(v.kind, 'ready'); assert.equal(v.text, 'The models for this are installed.');
});

test('a count change re-renders the times', () => {
  assert.match(line(preflightView(answer(), {count: 12}), 'Then 12 images'), /^~48 min/);
  assert.ok(!preflightView(answer(), {count: 0}).lines.some(l => l.label.startsWith('Then')));
});

test('an odd count or a repeated id never gives Infinity or a double count', () => {
  for (const count of [Infinity, 1e9, 101, 2.5, -3, 'x']) {
    const v = preflightView(answer(), {count, hourly_usd: 1});
    assert.ok(!v.lines.some(l => l.label.startsWith('Then')));
    assert.doesNotMatch(everything(v), /Infinity|NaN/);
  }
  const twice = preflightView({...answer(), missing: ['a', 'a']}, {count: 30});
  assert.equal(twice.rows.length, 1);
});

test('a list with a non-string or empty id is "not checked", never "installed"', () => {
  for (const missing of [[{id: 'a'}], [null], [123], ['']]) {
    const v = preflightView({...answer(), missing}, {count: 30});
    assert.equal(v.kind, 'unchecked'); assert.match(v.text, /^Not checked/);
  }
});

test('the GPU cost never shows $0.00 and names a part it leaves out', () => {
  const small = {missing: ['v'], downloads: [{id: 'v', name: 'VAE', bytes: 253806246, why: 'x'}], free_bytes: 100 * GB};
  assert.ok(!preflightView(small, {count: 0, hourly_usd: 0.44}).lines.some(l => l.label === 'GPU cost'));
  assert.ok(!preflightView(answer(), {count: 30, hourly_usd: 0.004}).lines.some(l => l.label === 'GPU cost'));
  assert.match(line(preflightView(answer(), {count: 0, hourly_usd: 0.44}), 'GPU cost'), /without the images$/);
  for (const v of [preflightView(small, {count: 0, hourly_usd: 0.44}), preflightView(answer(), {count: 30, hourly_usd: 0.004})]) assert.doesNotMatch(JSON.stringify(v), /\$0\.00/);
});
