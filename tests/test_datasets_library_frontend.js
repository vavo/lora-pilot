const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = path => fs.readFileSync(`apps/Portal/static/${path}`, 'utf8');

function load(name) {
  const window = {formatBytes: n => `${n} B`};
  vm.runInNewContext(file(`js/${name}.js`), {window, document: {}, setTimeout, CSS: {escape: s => s}, location: {}, formatBytes: window.formatBytes});
  return window;
}

test('the Datasets library shows usage, a menu and a delete that names the LoRAs', () => {
  const {datasetsLogic: D} = load('datasets');
  const d = {name: '1_robot', display: 'Robot', images: 12, size_bytes: 2048, modified: 0, used_by: [{id: '1', name: 'Red robot'}, {id: '2', name: 'Blue robot'}]};
  assert.equal(D.datasetUsedLine(d), 'Used by 2 LoRAs');
  assert.equal(D.datasetUsedLine({...d, used_by: [{id: '1', name: 'A'}]}), 'Used by 1 LoRA');
  assert.equal(D.datasetUsedLine({...d, used_by: []}), 'Not used');
  assert.equal(D.datasetMeta(d), '12 images · 2048 B');
  assert.match(D.datasetDeleteText(d), /2 LoRAs used it: Red robot, Blue robot\. They keep their files\./);
  assert.equal(D.datasetDeleteText({used_by: []}), 'No LoRA uses it.');
  assert.equal(D.datasetMatches(d, 'ROB'), true);
  assert.equal(D.datasetMatches(d, 'zzz'), false);
  assert.equal(D.dsAgo(Date.now() / 1000 - 3 * 86400), '3 days ago');
  const js = file('js/datasets.js');
  for (const text of ['"Captions"', '"Rename"', '"Duplicate"', '"Train"', '"Delete…"', '/duplicate`']) assert.ok(js.includes(text), text);
  assert.match(js, /function openTagpilotDataset\(name, image = '', fromBuilder = false\) \{\n(?:  .*\n)*?  window\.pendingTagDataset = name;/);
  const html = file('views/datasets.html');
  assert.match(html, /<h1>Datasets<\/h1>/);
  for (const id of ['ds-search', 'ds-new', 'db-open', 'ds-upload-open', 'dataset-builder', 'first-lora-guide']) assert.ok(html.includes(`id="${id}"`), id);
});
