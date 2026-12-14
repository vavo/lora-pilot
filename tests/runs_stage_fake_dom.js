// A small fake DOM: enough for lora-page.js to render the Runs stage in node.
class Node_ {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.parent = null; this.attrs = {}; this.listeners = {}; this._text = ''; this.className = ''; this.hidden = false; this.value = ''; this.disabled = false; this.id = ''; this.type = ''; this.href = ''; this.title = ''; this.download = ''; this.style = {}; }
  get childNodes() { return this.children; }
  get classList() { const el = this; return {toggle(c, on) { const s = new Set(el.className.split(' ').filter(Boolean)); (on ?? !s.has(c)) ? s.add(c) : s.delete(c); el.className = [...s].join(' '); }, contains: c => el.className.split(' ').includes(c), add(c) { this.toggle(c, true); }, remove(c) { this.toggle(c, false); }}; }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
  set innerHTML(v) { this._text = ''; this.children = []; }
  append(...kids) { for (const k of kids) { if (k == null) continue; const n = typeof k === 'string' ? k : k; if (typeof n !== 'string') { if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n); n.parent = this; } this.children.push(n); } }
  replaceChildren(...kids) { for (const c of this.children) if (typeof c !== 'string') c.parent = null; this.children = []; this._text = ''; this.append(...kids); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(e, fn) { (this.listeners[e] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(e, extra = {}) { const ev = {type: e, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...extra}; for (const fn of this.listeners[e] || []) fn(ev); }
  click() { this.dispatch('click'); }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  matches(sel) { return sel === 'input' ? this.tagName === 'INPUT' : false; }
  *walk() { yield this; for (const c of this.children) if (typeof c !== 'string') yield* c.walk(); }
  find(pred) { for (const n of this.walk()) if (pred(n)) return n; return null; }
  findAll(pred) { return [...this.walk()].filter(pred); }
  querySelector() { return null; }
  focus() { document.activeElement = this; }
  close() {} showModal() {}
  get isConnected() { let x = this; while (x.parent) x = x.parent; return x === document.body; }
}
const document = {body: new Node_('body'), activeElement: null, createElement: t => new Node_(t),
  getElementById(id) { return this.body.find(n => n.id === id); }, addEventListener() {}, removeEventListener() {}, querySelector() { return null; }};
module.exports = {Node_, document};
