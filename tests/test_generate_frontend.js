const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');

// A small fake DOM. Removing the focused node from the tree drops focus, as a browser does.
function fakeDom() {
  const doc = {activeElement: null, byId: new Map()};
  const attached = el => { for (let x = el; x; x = x.parent) if (x === doc.body) return true; return false; };
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.listeners = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.style = {}; this._cls = new Set(); this.className = ''; }
    get classList() { const el = this; return { add: n => el._cls.add(n), remove: n => el._cls.delete(n), toggle: (n, on) => { on ? el._cls.add(n) : el._cls.delete(n); }, contains: n => el._cls.has(n) || el.className.split(' ').includes(n) }; }
    set id(v) { this._id = v; doc.byId.set(v, this); }
    get id() { return this._id; }
    append(...nodes) { for (const n of nodes) { if (typeof n === 'string') { this.textContent += n; continue; } n.parent = this; this.children.push(n); } }
    prepend(n) { n.parent = this; this.children.unshift(n); }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parent = null;
      this.children = [];
      this.append(...nodes);
      if (doc.activeElement && !attached(doc.activeElement)) doc.activeElement = doc.body;
    }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; }
    focus() { doc.activeElement = this; }
    click() { (this.listeners.click || []).forEach(fn => fn({target: this})); }
    fire(name, event = {}) { (this.listeners[name] || []).forEach(fn => fn({target: this, ...event})); }
  }
  doc.body = new El('body');
  doc.createElement = tag => new El(tag);
  doc.getElementById = id => doc.byId.get(id) || null;
  const ids = ['gen-page', 'gen-form', 'gen-loading', 'gen-error', 'gen-error-text', 'gen-empty', 'gen-empty-title', 'gen-empty-text', 'gen-empty-go', 'gen-note-dl', 'gen-note-train',
    'gen-note-comfy', 'gen-note-comfy-text', 'gen-start-comfy', 'gen-retry', 'gen-live', 'gen-stage', 'gen-hist-wrap', 'gen-hist', 'gen-hist-count'];
  for (const id of ids) { const el = new El('div'); el.id = id; doc.body.append(el); }
  return doc;
}
const walk = (node, fn) => { fn(node); node.children.forEach(c => walk(c, fn)); };
const find = (root, pred) => { let hit = null; walk(root, n => { if (!hit && pred(n)) hit = n; }); return hit; };
const findAll = (root, pred) => { const hits = []; walk(root, n => pred(n) && hits.push(n)); return hits; };
const byKey = (root, key) => find(root, n => n.dataset.key === key);
const textOf = node => [node.textContent || '', ...node.children.map(textOf)].join(' ');

const family = (id, label, defaults, models, missing = []) => ({id, label, defaults, missing, base_models: models});
const OPTIONS = {comfy: true, samplers: ['euler', 'euler_ancestral', 'dpmpp_2m'], schedulers: ['normal', 'karras'], families: [
  family('sdxl', 'SDXL', {width: 1024, height: 1024, steps: 30, cfg: 4.5, sampler: 'euler_ancestral', scheduler: 'karras', guidance: null, negative: true}, [{id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}]),
  family('sd15', 'SD 1.5', {width: 512, height: 512, steps: 25, cfg: 4.5, sampler: 'euler_ancestral', scheduler: 'karras', guidance: null, negative: true}, [{id: 'v1-5', label: 'SD 1.5', installed: true}]),
  family('flux1', 'FLUX.1', {width: 1024, height: 1024, steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple', guidance: 3.5, negative: false}, [{id: 'flux1-dev', label: 'FLUX.1 dev', installed: true}]),
]};
const LORAS = [
  {name: 'a-sdxl.safetensors', label: 'a-sdxl', family: 'sdxl', family_label: 'SDXL', trigger_words: ['axlword'], size_bytes: 1},
  {name: 'b-sd15.safetensors', label: 'b-sd15', family: 'sd15', family_label: 'SD 1.5', trigger_words: [], size_bytes: 1},
  {name: 'c-unknown.safetensors', label: 'c-unknown', family: null, family_label: null, trigger_words: [], size_bytes: 1},
];
const A = 'a'.repeat(32), B = 'b'.repeat(32);
const job = (extra = {}) => ({id: A, status: 'running', created_at: 't', finished_at: null, label: 'RealVisXL v5', warnings: [], error: null, image_url: null, gallery: null, step: 3, steps_total: 30, stale: false,
  request: {family: 'sdxl', base_model: 'realvisxl-v5', prompt: 'a fox, photo, natural light, sharp focus', negative: '', loras: [{name: 'a-sdxl.safetensors', strength: 0.8, trigger: true}], width: 1024, height: 1024, steps: 30, cfg: 7, guidance: null, sampler: 'euler', scheduler: 'normal', seed: 5, final_prompt: 'x'}, ...extra});

async function mount(overrides = {}, crypto = undefined) {
  const doc = fakeDom();
  const calls = [], answers = {library: {loras: []}, jobs: [], comfy: {status: 'running'}, activity: {items: []}, options: structuredClone(OPTIONS), loras: {loras: LORAS}, '/api/settings:GET': {}, ...overrides};
  const state = {failJobs: false};
  const fetchJson = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({url, method, body: opts.body ? JSON.parse(opts.body) : undefined});
    const key = url === '/api/lora-library' ? 'library' : url === '/api/generate/jobs' && method === 'GET' ? 'jobs' : url === '/api/comfy/status' ? 'comfy' : url === '/api/activity' ? 'activity'
      : url === '/api/generate/options' ? 'options' : url === '/api/loras' ? 'loras' : `${url}:${method}`;
    if (key === 'jobs' && state.failJobs) throw new Error('offline');
    const answer = answers[key];
    if (typeof answer === 'function') return answer(opts.body ? JSON.parse(opts.body) : undefined);
    if (key === 'jobs') return {jobs: answers.jobs};
    if (answer === undefined) throw new Error('unexpected ' + key);
    return answer;
  };
  const context = vm.createContext({document: doc, console, setTimeout, clearTimeout, AbortController, DOMException, URL, Intl, Number, Math, JSON, Date, Promise, RegExp,
    crypto: crypto || {getRandomValues: a => require('node:crypto').randomFillSync(a)}, confirm: () => true});
  context.window = context;
  vm.runInContext(read('utils') + '\n' + read('dom') + '\n' + read('screen-lifecycle') + '\n' + read('generate'), context);
  context.fetchJson = fetchJson; // utils.js defines the real one; the test replaces it.
  const screen = context.createScreenLifecycle();
  screen.poll = () => {}; // The tests call the refresh functions themselves.
  await context.initGenerate(screen);
  return {context, doc, calls, answers, state, page: context.generatePage};
}
const type = (t, text) => { const p = t.doc.getElementById('gen-prompt'); p.value = text; p.fire('input'); return p; };

test('a poll with a new step patches the stage and keeps focus on the prompt and on Stop', async () => {
  const t = await mount({jobs: [job()]});
  const prompt = type(t, 'half typed text'), stage = t.doc.getElementById('gen-stage');
  prompt.focus();
  const stop = byKey(stage, 'primary'), hist = t.doc.getElementById('gen-hist');
  assert.match(textOf(stage), /Step 3 of 30/);
  const thumb = byKey(hist, `th:${A}`), formChildren = [...t.doc.getElementById('gen-form').children];
  t.answers.jobs = [job({step: 12})];
  await t.page.refreshJobs();
  assert.equal(t.doc.activeElement, prompt);
  assert.equal(prompt.value, 'half typed text');
  assert.equal(byKey(stage, 'primary'), stop, 'Stop is the same element');
  assert.match(textOf(stage), /Step 12 of 30/);
  assert.equal(byKey(hist, `th:${A}`), thumb, 'the strip is not rebuilt');
  assert.deepEqual(t.doc.getElementById('gen-form').children, formChildren, 'the form is not rebuilt');
  stop.focus();
  t.answers.jobs = [job({step: 20})];
  await t.page.refreshJobs();
  assert.equal(t.doc.activeElement, stop);
  assert.match(textOf(stage), /Step 20 of 30/);
  // A new job id list rebuilds the strip. Focus on a thumbnail follows its key.
  thumb.focus();
  t.answers.jobs = [job({step: 21}), job({id: B, status: 'succeeded', image_url: '/img'})];
  await t.page.refreshJobs();
  assert.equal(t.doc.activeElement, byKey(hist, `th:${A}`));
  assert.equal(hist.children.length, 2);
  assert.equal(findAll(hist, n => n.tag === 'img')[0].loading, 'lazy');
});

test('a stale job and a failed poll both read as stale, never as a live bar', async () => {
  const t = await mount({jobs: [job()]});
  const stage = t.doc.getElementById('gen-stage');
  assert.doesNotMatch(textOf(stage), /No answer/);
  t.answers.jobs = [job({stale: true, step: 7})];
  await t.page.refreshJobs();
  assert.match(textOf(stage), /No answer from ComfyUI for a while\. The last known step was 7 of 30\./);
  assert.ok(find(stage, n => n.classList.contains('gen-bar')).classList.contains('stale'));
  assert.match(t.doc.getElementById('gen-live').textContent, /No answer/);
  t.answers.jobs = [job({step: 9})];
  await t.page.refreshJobs();
  assert.doesNotMatch(textOf(stage), /No answer/);
  // One failed poll may be a blip; two in a row keep the last known job and mark it stale.
  t.state.failJobs = true;
  await t.page.refreshJobs();
  assert.doesNotMatch(textOf(stage), /No answer/);
  await t.page.refreshJobs();
  assert.match(textOf(stage), /No answer from ControlPilot for a while\. The last known step was 9 of 30\./);
  t.state.failJobs = false;
  await t.page.refreshJobs();
  assert.doesNotMatch(textOf(stage), /No answer/);
});

test('switching family drops incompatible LoRAs, says so, and resets the defaults', async () => {
  const t = await mount();
  const s = t.page.state();
  s.form.chain = [{name: 'a-sdxl.safetensors', strength: 1}, {name: 'c-unknown.safetensors', strength: 1}];
  s.form.steps = 44; s.form.cfg = 11;
  assert.equal(t.page.selectModel(s, 'sd15', 'v1-5'), true);
  assert.deepEqual(s.form.chain.map(c => c.name), ['c-unknown.safetensors']);
  assert.match(s.dropped, /Removed a-sdxl \(made for SDXL\)/);
  assert.equal(s.form.steps, 25);
  assert.equal(s.form.cfg, 4.5);
  assert.deepEqual([s.form.w, s.form.h], [512, 512]);
  t.page.syncForm();
  assert.match(textOf(t.doc.getElementById('gen-form')), /Removed a-sdxl/);
  t.page.selectModel(s, 'sdxl', 'realvisxl-v5');
  assert.deepEqual([s.form.w, s.form.h], [1024, 1024]);
  s.options.families[2].missing = ['t5xxl'];
  assert.equal(t.page.selectModel(s, 'flux1', 'flux1-dev'), false, 'FLUX.1 is not selectable without its text encoders');
});

test('submit sends one job_id per click, omits an empty seed, and FLUX has no cfg or negative', async () => {
  const posted = [];
  const t = await mount({'/api/generate/jobs:POST': body => { posted.push(body); return job({id: body.job_id, status: 'queued'}); }});
  type(t, 'a fox');
  t.page.state().form.negative = 'blur';
  const go = t.doc.getElementById('gen-go');
  go.click(); go.click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(posted.length, 1, 'a second click while the POST runs sends nothing');
  const body = posted[0];
  assert.match(body.job_id, /^[a-f0-9]{32}$/);
  assert.equal('seed' in body, false);
  assert.equal(body.cfg, 4.5); assert.equal(body.negative, 'blur'); assert.equal(body.prompt, 'a fox');
  await t.page.submit();
  assert.notEqual(posted[1].job_id, body.job_id, 'a new click makes a new id');
  // A send without an answer keeps the id for the retry of the same click.
  const fails = [];
  const r = await mount({'/api/generate/jobs:POST': b => { fails.push(b); throw new Error('connection lost'); }});
  type(r, 'a cat');
  await r.page.submit(); await r.page.submit();
  assert.equal(fails[0].job_id, fails[1].job_id);
  // FLUX with a seed.
  const s = t.page.state();
  t.page.selectModel(s, 'flux1', 'flux1-dev');
  s.form.seed = '42'; s.form.negative = 'ignored';
  const flux = t.page.requestBody(s, 'c'.repeat(32));
  assert.equal(flux.seed, 42); assert.equal(flux.guidance, 3.5);
  assert.equal('cfg' in flux, false); assert.equal('negative' in flux, false);
  assert.equal(flux.family, 'flux1');
});

test('a running training gives a note and Generate stays enabled', async () => {
  const t = await mount({activity: {items: [{kind: 'training', state: 'running', label: 'x'}]}});
  type(t, 'a fox');
  const note = t.doc.getElementById('gen-note-train');
  assert.equal(note.hidden, false);
  // The note text is static in the view; the page only shows or hides it.
  assert.match(fs.readFileSync('apps/Portal/static/views/generate.html', 'utf8'), /id="gen-note-train"[^>]*>A training run uses this GPU too\. Both run slower, and a large model can run out of GPU memory\./);
  assert.equal(t.doc.getElementById('gen-go').attrs['aria-disabled'], 'false');
  assert.equal(t.page.blocker(t.page.state()), null);
});

test('ComfyUI stopped disables Generate with the reason; user text is never HTML', async () => {
  const t = await mount({comfy: {status: 'stopped'}, jobs: [job({status: 'failed', error: '<img src=x onerror=alert(1)>', request: {...job().request, prompt: '<b>bold</b>'}})]});
  type(t, 'a fox');
  // aria-disabled, not disabled: a focused button keeps focus.
  assert.equal(t.doc.getElementById('gen-go').attrs['aria-disabled'], 'true');
  assert.equal(t.doc.getElementById('gen-note-comfy').hidden, false);
  assert.match(t.doc.getElementById('gen-go-note').textContent, /ComfyUI is not running/);
  const stage = t.doc.getElementById('gen-stage');
  assert.match(textOf(stage), /<img src=x onerror=alert\(1\)>/);
  assert.equal(findAll(stage, n => n.tag === 'img').length, 0);
  assert.match(textOf(stage), /Try again/);
});

test('browsing history while a job runs shows the banner that returns to it', async () => {
  const t = await mount({jobs: [job(), job({id: B, status: 'succeeded', image_url: '/img/b'})]});
  const stage = t.doc.getElementById('gen-stage');
  assert.equal(byKey(stage, 'banner').hidden, true);
  byKey(t.doc.getElementById('gen-hist'), `th:${B}`).click();
  assert.equal(byKey(stage, 'banner').hidden, false);
  assert.match(byKey(stage, 'banner').textContent, /Next image · Step 3 of 30 · Watch/);
  // Old progress looks old in the banner and in the badge too.
  t.state.failJobs = true;
  await t.page.refreshJobs(); await t.page.refreshJobs();
  assert.match(byKey(stage, 'banner').textContent, /Next image · no answer for a while · Watch/);
  assert.equal(find(byKey(t.doc.getElementById('gen-hist'), `th:${A}`), n => n.classList.contains('gen-badge')).textContent, '?');
  t.state.failJobs = false;
  await t.page.refreshJobs();
  assert.match(byKey(stage, 'banner').textContent, /Step 3 of 30/);
  byKey(stage, 'banner').click();
  assert.equal(byKey(stage, 'banner').hidden, true);
  assert.match(textOf(stage), /Stop/);
});

test('Reuse settings keeps the full prompt in the box, with no hidden style, and restores the LoRA chain', async () => {
  const t = await mount();
  const s = t.page.state();
  assert.equal(t.page.applyRequest(s, job().request, true), true);
  assert.equal(s.form.prompt, 'a fox, photo, natural light, sharp focus');
  assert.equal(s.form.style, 'none');
  assert.equal(JSON.stringify(s.form.chain), JSON.stringify([{name: 'a-sdxl.safetensors', strength: 0.8}]));
  assert.equal(s.form.seed, '5');
  s.form.prompt += ' at dusk';
  assert.equal(t.page.requestBody(s, 'x').prompt, 'a fox, photo, natural light, sharp focus at dusk');
});

test('Reuse with no width or height (Gallery drops odd sizes) keeps the current size', async () => {
  const t = await mount();
  const s = t.page.state();
  const req = job().request;
  assert.equal(t.page.applyRequest(s, {...req, width: null, height: null}, false), true);
  assert.deepEqual([s.form.w, s.form.h, s.form.shape], [1024, 1024, 'square']);
  assert.equal(t.page.formProblem(s), null);
});

test('the page has no Video control, links other families to ComfyUI, and the dashboard card is live', () => {
  const html = fs.readFileSync('apps/Portal/static/views/generate.html', 'utf8');
  assert.doesNotMatch(html, /video/i);
  assert.match(html, /Other model families: <a[^>]*href="#comfyui"/);
  assert.doesNotMatch(read('dashboard'), /Coming soon/);
});

test('a finished download reloads the base models and LoRAs, so the new model shows', async () => {
  const empty = structuredClone(OPTIONS);
  empty.families.forEach(f => f.base_models.forEach(m => { m.installed = false; }));
  const t = await mount({options: empty, activity: {items: [{kind: 'download', state: 'running', label: 'RealVisXL v5', progress: 40}]}});
  assert.equal(t.doc.getElementById('gen-empty').hidden, false);
  assert.match(t.doc.getElementById('gen-empty-title').textContent, /Downloading RealVisXL v5 · 40%/);
  t.answers.options = structuredClone(OPTIONS);
  t.answers.activity = {items: []};
  await t.page.refreshContext();
  assert.equal(t.doc.getElementById('gen-empty').hidden, true);
  assert.equal(t.doc.getElementById('gen-form').hidden, false);
  assert.equal(t.page.state().form.model, 'realvisxl-v5');
});

test('API errors show their reason, start a new click, and an edit clears them', async () => {
  let n = 0;
  const posted = [];
  const t = await mount({'/api/generate/jobs:POST': body => { posted.push(body); n += 1;
    if (n === 1) throw new Error(JSON.stringify({detail: '10 images are already waiting. Wait for one to finish or stop one.'}));
    return job({id: body.job_id, status: 'queued'}); }});
  const prompt = type(t, 'a fox');
  await t.page.submit();
  assert.match(t.doc.getElementById('gen-go-note').textContent, /10 images are already waiting/);
  prompt.value = 'a red fox'; prompt.fire('input');
  t.doc.getElementById('gen-form').fire('input', {target: prompt});
  assert.doesNotMatch(t.doc.getElementById('gen-go-note').textContent, /already waiting/);
  await t.page.submit();
  assert.notEqual(posted[0].job_id, posted[1].job_id, 'an answered error ends the click');
  // A poll that started before the POST answered does not drop the new job.
  assert.ok(t.page.state().jobs.some(j => j.id === posted[1].job_id));
});

test('on plain HTTP without crypto.randomUUID, Generate still posts a 32-hex job id and the handoff token is 32-hex', async () => {
  // A LAN address over HTTP has getRandomValues but no randomUUID.
  const bare = {getRandomValues: a => require('node:crypto').randomFillSync(a)};
  assert.equal(bare.randomUUID, undefined);
  const posted = [];
  const t = await mount({'/api/generate/jobs:POST': body => { posted.push(body); return job({id: body.job_id, status: 'queued'}); }}, bare);
  type(t, 'a fox');
  await t.page.submit();
  assert.equal(posted.length, 1);
  assert.match(posted[0].job_id, /^[a-f0-9]{32}$/);
  await t.page.submit();
  assert.notEqual(posted[1].job_id, posted[0].job_id);
  // The handoff to ComfyUI makes its token the same way.
  t.context.loadSection = () => {};
  t.answers['/api/generate/jobs/' + A + '/workflow:GET'] = {nodes: []};
  assert.match(t.context.randomHexId(), /^[a-f0-9]{32}$/);
});

test('defaults come from the family, the Style row and the SD 1.5 suggestion are gone, and Custom takes typed sizes', async () => {
  const t = await mount();
  const s = t.page.state();
  assert.deepEqual([s.form.sampler, s.form.scheduler, s.form.cfg], ['euler_ancestral', 'karras', 4.5]);
  t.page.selectModel(s, 'flux1', 'flux1-dev');
  assert.deepEqual([s.form.sampler, s.form.scheduler], ['euler', 'simple']);
  t.page.selectModel(s, 'sdxl', 'realvisxl-v5');
  t.page.syncForm();
  assert.doesNotMatch(textOf(t.doc.getElementById('gen-form')), /No style|Cinematic|Describe what you want to see to start/);
  assert.equal(t.page.blocker(s), true);
  s.form.prompt = 'a fox';
  s.form.shape = 'custom'; s.form.w = '1000'; s.form.h = '768';
  assert.match(t.page.formProblem(s), /Width must be a multiple of 64, from 256 to 2048/);
  s.form.w = '640';
  assert.equal(t.page.formProblem(s), null);
  assert.deepEqual([t.page.requestBody(s, 'x').width, t.page.requestBody(s, 'x').height], [640, 768]);
  s.form.h = '4096';
  assert.match(t.page.formProblem(s), /Height must be/);
});

test('after the first LoRA, a visible control adds a second and the count shows', async () => {
  const t = await mount();
  const s = t.page.state();
  t.page.syncForm();
  byKey(t.doc.getElementById('gen-form'), 'tile:a-sdxl.safetensors').click();
  assert.equal(s.form.chain.length, 1);
  let form = t.doc.getElementById('gen-form');
  assert.match(textOf(form), /1 of 4 LoRAs used/);
  const search = find(form, n => n.attrs?.['aria-label'] === 'Search to add another LoRA');
  assert.ok(search, 'the search field says it adds another LoRA');
  byKey(form, 'add:c-unknown.safetensors').click();
  assert.equal(s.form.chain.map(c => c.name).join(), 'a-sdxl.safetensors,c-unknown.safetensors');
  assert.match(textOf(t.doc.getElementById('gen-form')), /2 of 4 LoRAs used/);
});

test('the form says "Prompt", and has no "What is sent to ComfyUI" preview and no Open in ComfyUI button (review pins SyEca4wY, tpI5pz_J, 59whDqcA)', () => {
  const src = fs.readFileSync('apps/Portal/static/js/generate.js', 'utf8');
  assert.match(src, /htmlFor: "gen-prompt"\}, "Prompt", tip\(/);
  assert.doesNotMatch(src, /What do you want to see\?|What is sent to ComfyUI|trigger words added|openFormInComfy|\/api\/generate\/workflow/);
  // The history card keeps its own Open in ComfyUI for a finished job.
  assert.match(src, /btn\("Open in ComfyUI", \(\) => openJobInComfy\(job\)\)/);
});

test('errorText returns {text, definite} and keeps its fixed fallback', async () => {
  const {errorText} = (await mount()).page;
  const FALLBACK = {text: 'ControlPilot did not answer. Check the connection and try again.', definite: false};
  const plain = v => JSON.parse(JSON.stringify(v));
  for (const error of [new Error('<html>Bad Gateway</html>'), new Error(''), new TypeError('Failed to fetch'), 'offline']) assert.deepEqual(plain(errorText(error)), FALLBACK);
  assert.deepEqual(plain(errorText(new Error('{"detail":"x"}'))), {text: 'x', definite: true});
  assert.deepEqual(plain(errorText(new Error('{"detail":[{"msg":"a"},{"msg":"b"}]}'))), {text: 'a b', definite: true});
});
