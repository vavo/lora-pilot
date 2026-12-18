const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// main.js's own hashchange listener plus the review hooks, on a page that shows `current`.
function page(current) {
  const listeners = [], loaded = [];
  const ctx = vm.createContext({
    location: {hash: `#${current}`}, CSS: {escape: s => s}, sections: ['dashboard', 'generate', 'models', 'datasets', 'loras', 'gallery', 'settings'],
    document: {querySelector: sel => sel.includes(`data-section="${ctx.currentSection}"`) ? {} : null},
    currentSection: current,
    loadSection: section => { loaded.push(section); ctx.currentSection = section; },
  });
  ctx.window = ctx;
  ctx.addEventListener = (event, fn) => { if (event === 'hashchange') listeners.push(fn); };
  const main = fs.readFileSync('apps/Portal/static/js/main.js', 'utf8');
  const start = main.indexOf('function sectionOfHash');
  vm.runInContext(main.slice(start, main.indexOf('\n});', start) + 4), ctx);
  vm.runInContext(fs.readFileSync('apps/Portal/review/controlpilot-hooks.js', 'utf8'), ctx);
  const go = hash => { ctx.location.hash = hash; listeners.forEach(fn => fn()); };
  return {ctx, loaded, go};
}

test('a pin on the bare #loras list opens the LoRAs section from the dashboard', () => {
  const {loaded, go} = page('dashboard');
  go('#loras');
  assert.deepEqual(loaded, ['loras']);
});

test('a pin on a #loras/ subroute opens the LoRAs section once, through main.js', () => {
  const {ctx, loaded, go} = page('dashboard');
  go('#loras/abc/train');
  assert.deepEqual(loaded, ['loras']);
  assert.equal(ctx.pendingLorasRoute, '#loras/abc/train');
});

test('a pin on #loras while the LoRAs section shows leaves it to loras.js', () => {
  const {loaded, go} = page('loras');
  go('#loras');
  assert.deepEqual(loaded, []);
});

test('a pin on another section still opens it', () => {
  const {loaded, go} = page('loras');
  go('#models');
  assert.deepEqual(loaded, ['models']);
});

test('aliases and pages without a sidebar link load once', () => {
  for (const [hash, section] of [['#storage', 'settings'], ['#mediapilot', 'gallery']]) {
    const {loaded, go} = page('dashboard');
    go(hash);
    assert.deepEqual(loaded, [section], hash);
  }
});

test('an unknown hash keeps the page', () => {
  const {loaded, go} = page('models');
  go('#nope');
  assert.deepEqual(loaded, []);
});
