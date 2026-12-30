const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// The review overlay's modal handling, cut from pin-feedback.js and run against a small fake DOM.
const src = fs.readFileSync('apps/Portal/review/pin-feedback.js', 'utf8');
const cut = (from, to) => { const a = src.indexOf(from); const b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };

function node({tag = 'div', attrs = {}, text = '', kids = [], shown = true, modal = false, ours = false} = {}) {
  const el = {
    tagName: tag.toUpperCase(), id: attrs.id || '', textContent: text, innerText: text, kids, parentNode: null,
    getAttribute: name => attrs[name] ?? null,
    getClientRects: () => (shown ? [{}] : []),
    closest: sel => (ours && sel === '[data-feedback-host]' ? {} : null),
    matches: sel => sel === ':modal' && modal,
    querySelectorAll: sel => {
      const tags = sel.split(',').map(s => s.trim().split('[')[0]);
      const out = [];
      const walk = n => n.kids.forEach(k => { if (tags.includes(k.tagName.toLowerCase()) && (!sel.includes('[src]') || k.src)) out.push(k); walk(k); });
      walk(el);
      return out;
    },
    querySelector: sel => el.querySelectorAll(sel)[0] || null,
    appendChild: child => { child.parentNode = el; },
  };
  if (attrs.src) el.src = attrs.src;
  if (attrs.alt !== undefined) el.alt = attrs.alt;
  return el;
}

function overlay(open, byId = {}) {
  const body = node({tag: 'body'});
  const host = node();
  const ctx = vm.createContext({
    host,
    document: {
      body,
      getElementById: id => byId[id] || null,
      querySelectorAll: sel => (sel === 'dialog[open]' ? open.filter(m => m.tagName === 'DIALOG') : open),
    },
    decodeURIComponent,
    root: {addEventListener: () => {}},
    st: {mode: 'idle'},
    textOf: el => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
  });
  vm.runInContext(`${cut('const MODALS', '/* ---------- selectors')}${cut('let lastField', '\n\n  addEventListener("scroll"')}this.modalKey = modalKey; this.hostIn = hostIn;`, ctx);
  return {ctx, body, host};
}

test('no open modal: a pin belongs to the page itself', () => {
  assert.equal(overlay([]).ctx.modalKey(), '');
});

test('a pin in the Gallery viewer records the viewer and the image it shows', () => {
  const viewer = node({attrs: {'aria-modal': 'true', 'aria-label': 'Image viewer'},
    kids: [node({tag: 'img', attrs: {src: '/api/gallery/files/7/content?v=1', alt: 'img_2.png'}}), node({tag: 'h2', text: 'img_2.png'})]});
  assert.equal(overlay([viewer]).ctx.modalKey(), 'Image viewer · img_2.png');
});

test('a native dialog is named by its labelled title', () => {
  const title = node({tag: 'h2', text: 'Upload a dataset', attrs: {id: 'ds-modal-title'}});
  const dialog = node({tag: 'dialog', attrs: {'aria-labelledby': 'ds-modal-title'}, kids: [title], modal: true});
  assert.equal(overlay([dialog], {'ds-modal-title': title}).ctx.modalKey(), 'Upload a dataset');
});

test('an older div modal (.modal.show) is named by its .modal-title', () => {
  const title = node({tag: 'div', text: 'Service Log'});
  title.tagName = 'DIV';
  const modal = node({attrs: {id: 'svc-log-modal'}});
  modal.querySelector = sel => (sel.includes('.modal-title') ? title : null);
  modal.querySelectorAll = () => [];
  assert.equal(overlay([modal]).ctx.modalKey(), 'Service Log');
  assert.match(src, /const MODALS = "dialog\[open\], \[aria-modal='true'\], \.modal\.show"/);
});

test('the top open modal wins, and a hidden one or the overlay\'s own dialogs do not count', () => {
  const lower = node({attrs: {'aria-modal': 'true', 'aria-label': 'Image viewer'}});
  const upper = node({attrs: {'aria-modal': 'true', 'aria-label': 'Add tag'}});
  const hidden = node({attrs: {'aria-modal': 'true', 'aria-label': 'Crop image'}, shown: false});
  const ours = node({attrs: {'aria-modal': 'true', 'aria-label': 'New comment'}, ours: true});
  assert.equal(overlay([lower, upper, hidden, ours]).ctx.modalKey(), 'Add tag');
});

test('a long modal name stays within the 60 characters the review API accepts', () => {
  const dialog = node({attrs: {'aria-modal': 'true', 'aria-label': 'x'.repeat(50)}, kids: [node({tag: 'h3', text: 'y'.repeat(50)})]});
  assert.equal(overlay([dialog]).ctx.modalKey().length, 60);
});

test('a long name is cut by code point, never inside an emoji the server would refuse', () => {
  const dialog = node({attrs: {'aria-modal': 'true', 'aria-label': 'x'.repeat(59) + '\u{1F600} tail'}});
  const key = overlay([dialog]).ctx.modalKey();
  assert.equal(key, 'x'.repeat(59) + '\u{1F600}');
  assert.doesNotMatch(key, /[\ud800-\udbff](?![\udc00-\udfff])/);
});

test('the overlay moves into an open modal dialog and back to the body when it closes', () => {
  const dialog = node({tag: 'dialog', modal: true});
  const open = [dialog];
  const {ctx, body, host} = overlay(open);
  ctx.hostIn();
  assert.equal(host.parentNode, dialog);
  open.length = 0;
  ctx.hostIn();
  assert.equal(host.parentNode, body);
});

test('a non-modal open dialog (show(), not showModal()) leaves the overlay in the body', () => {
  const {ctx, body, host} = overlay([node({tag: 'dialog', modal: false})]);
  ctx.hostIn();
  assert.equal(host.parentNode, body);
});

test('the overlay sits above every full-screen view the page draws with z-index', () => {
  assert.match(src, /z-index:2147483647/);
});

test('the lock dialog text is a plain hint, not the .tip info-icon button', () => {
  const html = fs.readFileSync('apps/Portal/static/index.html', 'utf8');
  const gate = html.slice(html.indexOf('id="auth-gate"'), html.indexOf('id="auth-password"'));
  assert.match(gate, /class="hint">Enter the ControlPilot password to continue\./);
  assert.doesNotMatch(html, /class="tip[ "]/);
});
