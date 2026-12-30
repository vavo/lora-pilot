// TagPilot settings page and default model: the vendored page is checked from its source.
// Run from the repo root: node --test tests/test_tagpilot_settings.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('apps/TagPilot/index.html', 'utf8');
const fn = name => { const m = new RegExp(`function ${name}\\(\\) \\{[\\s\\S]*?\\n        \\}`).exec(html); assert.ok(m, name); return m[0]; };

test('the settings page has a close (×) icon button wired to closeSettings', () => {
  assert.match(html, /<button type="button" id="closeSettings" class="icon-button" aria-label="Close settings"[^>]*>\s*<span class="icon" aria-hidden="true" style="--icon:var\(--i-x\)">/);
  assert.match(html, /closeSettingsBtn\.addEventListener\('click', closeSettings\)/);
});

test('Esc closes the settings page; there is no outside-click close (the embed has no outside area)', () => {
  assert.match(html, /else if \(settingsModal\.style\.display === 'block'\) closeSettings\(\);/);
  assert.doesNotMatch(html, /e\.target === settingsModal/);
});

test('in the embed the settings header (with the × and the title) stays visible; only the workspace header is hidden', () => {
  const rule = /^html\.embed \.workspace \.page-header([^{]*)\{ display: none; \}/m.exec(html);
  assert.ok(rule, 'hide rule');
  assert.doesNotMatch(rule[1], /\.page-header/);
  assert.doesNotMatch(html, /html\.embed \.page-header/);
});

function savedModel(store, session = null) {
  const ctx = {sessionTagModel: session, localStorage: {getItem: k => store[k] ?? null}, TAG_MODEL_IDS: ['local', 'gemini', 'deepdanbooru', 'wd14']};
  ctx.isTagModel = m => ctx.TAG_MODEL_IDS.includes(m);
  vm.createContext(ctx);
  vm.runInContext(fn('getSavedTagModel'), ctx);
  return vm.runInContext('getSavedTagModel()', ctx);
}

test('DeepDanbooru is the default tag model; a saved choice stays', () => {
  assert.equal(savedModel({}), 'deepdanbooru');
  assert.equal(savedModel({tagModel: 'gemini'}), 'gemini');
  assert.equal(savedModel({selectedModel: 'wd14'}), 'wd14');
  assert.equal(savedModel({tagModel: 'nonsense'}), 'deepdanbooru');
});
