const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/${name}`, 'utf8');
// The Models page: the two dialog files load before models.js, as in index.html.
const page = () => ['js/models-delete.js', 'js/models-install.js', 'js/models.js'].map(read).join('\n');
const document = { getElementById: () => null, querySelectorAll: () => [] };
const context = vm.createContext({ document, console });
context.window = context;
vm.runInContext(read('js/dom.js') + '\n' + read('js/model-catalog.js') + '\n' + page(), context);
const js = v => JSON.parse(JSON.stringify(v));  // the vm realm has its own Array prototype
const logic = context.modelsLogic;
const m = (name, type, extra = {}) => ({ name, type, subdir: type, source: 'x/' + name, installed: false, expected_size_bytes: 1000, category: 'OTHERS', ...extra });
const catalog = [
  m('sdxl-base', 'checkpoint', { category: 'SDXL', expected_size_bytes: 6e9 }),
  m('flux1-dev', 'checkpoint', { expected_size_bytes: 2e10 }),
  m('sdxl-vae', 'vae', { category: 'SDXL', expected_size_bytes: 300 }),
  m('realvisxl-v5', 'checkpoint', { category: 'SDXL', installed: true, size_bytes: 7e9 }),
  m('flux2-turbo-lora', 'lora', { installed: true, size_bytes: 2e9 }),
  m('sd3-clip-g', 'text_encoder', { installed: true, size_bytes: 1e9 }),
  m('esrgan', 'upscale', { installed: true, size_bytes: 6e7 }),
];
const all = { query: '', type: 'all', family: 'all', task: 'all', sort: 'rec' };

test('route and tabs are in the page and in main.js', () => {
  const html = read('views/models.html'), main = read('js/main.js');
  assert.match(html, /data-model-tab="installed"[^>]*aria-selected="true"/);
  assert.match(html, /data-model-tab="add"/);
  assert.doesNotMatch(html, /data-model-tab="(catalog|downloads)"/);
  assert.match(main, /section === "models" && location\.hash === "#models\/add"/);
  assert.match(read('js/models.js'), /#models\/add/);
});
test('installed items group into base, LoRA, helper and other files', () => {
  const g = js(logic.groupInstalled(catalog, [{ path: 'checkpoints/my.safetensors', name: 'my.safetensors', directory: 'checkpoints' }]));
  assert.deepEqual(g.base.map(e => e.model.name), ['realvisxl-v5']);
  assert.deepEqual(g.lora.map(e => e.model.name), ['flux2-turbo-lora']);
  assert.deepEqual(g.helper.map(e => e.model.name), ['esrgan', 'sd3-clip-g']);
  assert.equal(g.other[0].file.path, 'checkpoints/my.safetensors');
});
test('Add new filters by type, family and search, and sorts', () => {
  const names = o => js(logic.filterModels(catalog, { ...all, ...o }).map(x => x.name));
  assert.deepEqual(names({ type: 'vae' }), ['sdxl-vae']);
  assert.deepEqual(names({ type: 'upscaler' }), ['esrgan']);
  assert.deepEqual(names({ family: 'sdxl' }).sort(), ['realvisxl-v5', 'sdxl-base', 'sdxl-vae']);
  assert.deepEqual(names({ query: 'turbo-lora' }), ['flux2-turbo-lora']);
  assert.equal(names({ sort: 'small' })[0], 'sdxl-vae');
  assert.equal(names({ sort: 'large' })[0], 'flux1-dev');
  assert.equal(names({ sort: 'name' })[0], 'esrgan');
  assert.equal(names({ task: 'components' }).includes('esrgan'), true);
  assert.equal(logic.PAGE, 30);
});
test('Used by line reads from the usage users', () => {
  assert.equal(logic.usedByLine(undefined), 'Not used by anything we know of');
  assert.equal(logic.usedByLine({ users: [] }), 'Not used by anything we know of');
  assert.equal(logic.usedByLine({ users: [{ kind: 'family', label: 'FLUX.1 training' }, { kind: 'family', label: 'Lumina-Image 2.0 training' }] }),
    'Used by FLUX.1 training and Lumina-Image 2.0 training');
});
test('delete dialog lists blockers first and disables Delete', () => {
  const usage = { comfy_checked: true, models: { 'realvisxl-v5': { users: [{ kind: 'family', label: 'FLUX.1 training' }, { kind: 'training_run', label: 'LoRA "x" was trained on it' }],
    blockers: [{ kind: 'active_run', label: 'Training run "x" is queued and needs this file.' }] } }, files: [] };
  const plan = js(logic.deletePlan({ kind: 'model', value: 'realvisxl-v5' }, { models: catalog, usage }));
  assert.equal(plan.title, 'Delete "realvisxl-v5"?');
  assert.equal(plan.canDelete, false);
  assert.equal(plan.blockers[0], 'Training run "x" is queued and needs this file. Cancel it or wait.');
  assert.deepEqual(plan.users, ['Required by FLUX.1 training', 'LoRA "x" was trained on it']);
  assert.ok(plan.notes.some(n => /only base model/.test(n)));
});
test('an unchecked ComfyUI queue is a blocker, and shared files are named', () => {
  const usage = { comfy_checked: false, files: [], models: { 'sdxl-base': { blockers: [], users: [{ kind: 'shared_file', label: 'Same file as "sdxl-base-0.9vae"' }] } } };
  const plan = js(logic.deletePlan({ kind: 'model', value: 'sdxl-base' }, { models: catalog, usage }));
  assert.equal(plan.canDelete, false);
  assert.deepEqual(plan.users, ['Another catalog entry uses the same file: "sdxl-base-0.9vae"']);
  assert.deepEqual(plan.blockers, ['ComfyUI queue could not be checked, so a running image job may use this file. Try again, or stop ComfyUI in Services, then delete.']);
});
test('a missing usage API (404) means unknown, and Delete stays possible', () => {
  const plan = js(logic.deletePlan({ kind: 'model', value: 'flux2-turbo-lora' }, { models: catalog, usage: null }));
  assert.equal(plan.canDelete, true);
  assert.ok(plan.notes.some(n => /could not check what uses this file/.test(n)));
});
test('an unknown file is deleted by path, and a server 409 detail shows as text', () => {
  const usage = { comfy_checked: true, models: {}, files: [{ path: 'loras/a.safetensors', name: 'a.safetensors', directory: 'loras', size_bytes: 5, users: [], blockers: [] }] };
  const plan = js(logic.deletePlan({ kind: 'file', value: 'loras/a.safetensors' }, { models: catalog, usage }));
  assert.equal(plan.title, 'Delete "a.safetensors"?');
  assert.equal(plan.canDelete, true);
  assert.equal(logic.errorText(new Error('{"detail":"A model entry owns this file."}')), 'A model entry owns this file.');
});
test('the dialog is a <dialog> and the delete icon button has an aria-label', () => {
  assert.match(read('views/models.html'), /<dialog id="models-delete-dialog"/);
  assert.match(read('js/models.js'), /setAttribute\("aria-label", label\)/);
});

test('Details is keyed by the model name, so two models of one family have different keys', () => {
  const a = js(logic.detailsAction(catalog[0])), b = js(logic.detailsAction(catalog[3]));
  assert.equal(a.family, b.family);
  assert.notEqual(a.value, b.value);
  assert.equal(b.value, 'realvisxl-v5');
});
test('a failed status poll shows "Last known" and no frozen bar, in every list', () => {
  const job = { name: 'x', state: 'running', progress_pct: 40 };
  assert.deepEqual(js(logic.downloadView(job, false, false)), { busy: true, label: 'Downloading…', showBar: true, last: '' });
  assert.deepEqual(js(logic.downloadView(job, false, true)), { busy: true, label: 'Downloading…', showBar: false, last: 'Last known: downloading' });
  assert.equal(logic.downloadView({ state: 'queued' }, false, true).last, 'Last known: queued');
  assert.equal(logic.downloadView(undefined, false, false).busy, false);
  const source = read('js/models.js');
  assert.equal((source.match(/downloadView\(/g) || []).length >= 3, true);  // fileRow, addRow and the helper
});
test('coming back from Settings keeps the tab and family; a fresh visit resets them', () => {
  const prev = { tab: 'add', familyId: 'flux', selectedKey: 'flux1-dev' };
  assert.deepEqual(js(logic.startState(true, prev, '#models', false)), { ...prev, keep: true });
  assert.deepEqual(js(logic.startState(false, prev, '#models', false)), { tab: 'installed', familyId: null, selectedKey: null, keep: false });
  assert.equal(logic.startState(false, prev, '#models/add', false).tab, 'add');
  assert.equal(logic.startState(true, prev, '#models', true).tab, 'installed');
});
test('the truncated-files line shows only when the API says so', () => {
  assert.equal(logic.otherNote({ truncated: true }), 'Only the first 2000 unknown files are listed.');
  assert.equal(logic.otherNote({}), '');
  assert.equal(logic.otherNote(null), '');
});
test('a file in the models root reads as Other, a folder maps to its type', () => {
  assert.equal(logic.fileType({ path: 'loose.safetensors', directory: 'loose.safetensors' }), 'Other');
  assert.equal(logic.fileType({ path: 'loras/sd15/a.safetensors' }), 'LoRA');
  assert.equal(logic.fileType({ path: 'unknown_dir/a.pt' }), 'Other');
});

test('Required files: label, count and size count only what is missing and not downloading', () => {
  const GB = 1e9;
  const list = [
    m('fx', 'checkpoint', { expected_size_bytes: 10 * GB }), m('fx-vae', 'vae', { installed: true, size_bytes: GB }),
    m('fx-t5', 'text_encoder', { expected_size_bytes: 5 * GB }), m('fx-clip', 'text_encoder', { expected_size_bytes: 2 * GB }),
  ];
  const table = { fx: ['fx-vae', 'fx-t5', 'fx-clip'], sdxl: [] };
  const view = (l, jobs = [], start = new Set(), stale = false) => js(logic.requiredView('fx', table, l, jobs, start, stale));
  let v = view(list);
  assert.match(v.label, /^Get fx and 2 required files · /);
  assert.equal(v.count, 3); assert.equal(v.bytes, 17 * GB);
  v = view(list, [{ name: 'fx-t5', state: 'running', progress_pct: 40.4 }]);
  assert.equal(v.items.find(i => i.name === 'fx-t5').state, 'downloading');
  assert.equal(v.items.find(i => i.name === 'fx-t5').pct, 40);
  assert.equal(v.bytes, 12 * GB); assert.match(v.label, /^Get fx and 1 required file · /);
  v = view(list, [{ name: 'fx-t5', state: 'error', error: 'disk full' }]);
  const t5 = v.items.find(i => i.name === 'fx-t5');
  assert.equal(t5.state, 'failed'); assert.equal(t5.error, 'disk full'); assert.match(v.label, /^Get fx and 2 required files/);
  const withBase = list.map(x => x.name === 'fx' ? { ...x, installed: true, size_bytes: 1 } : x);
  v = view(withBase);
  assert.match(v.label, /^Get 2 missing files · /); assert.equal(v.count, 2);
  v = view(list, [{ name: 'fx-t5', state: 'running', progress_pct: 40 }], new Set(), true);
  assert.equal(v.items.find(i => i.name === 'fx-t5').pct, null);
  assert.equal(v.items.find(i => i.name === 'fx-t5').last, 'Last known: downloading');
  v = view(list.map(x => ({ ...x, installed: true, size_bytes: 1 })));
  assert.equal(v.label, ''); assert.equal(v.complete, true);
  assert.equal(js(logic.requiredView('sdxl', table, list, [], new Set(), false)).empty, true);
  assert.equal(logic.requiredView('nope', table, list, [], new Set(), false), null);
  assert.equal(logic.missingFileCount('fx', table, list), 2);
  assert.equal(logic.pickBase(list.slice(0, 1), undefined, 'x'), 'fx');
});
test('"Needed by" appears in the delete dialog and the Used by line', () => {
  const users = [{ kind: 'base_model', label: 'FLUX.1 dev' }, { kind: 'base_model', label: 'Lumina 2' }];
  const usage = { comfy_checked: true, files: [], models: { 'sd3-clip-g': { blockers: [], users } } };
  const plan = js(logic.deletePlan({ kind: 'model', value: 'sd3-clip-g' }, { models: catalog, usage }));
  assert.deepEqual(plan.users, ['Needed by FLUX.1 dev and Lumina 2']);
  assert.equal(logic.usedByLine({ users }), 'Needed by FLUX.1 dev and Lumina 2');
});

test('Add rows show names, say GB, and no model has a primary Get or a Recommended mark (review pin 4raq5BRM)', () => {
  assert.equal(logic.shown({ name: 'realvisxl-v5', label: 'RealVisXL v5' }), 'RealVisXL v5');
  assert.equal(logic.shown({ name: 'my-own' }), 'my-own');
  assert.equal(logic.addGetClass, undefined);
  assert.doesNotMatch(page(), /pill\("Recommended"|text: "Recommended"/);
  assert.equal(logic.modelBytes(6.9 * 1024 ** 3), '6.9 GB');
  assert.equal(logic.modelBytes(3 * 1024 ** 2), '3.0 MB');
  assert.doesNotMatch(page(), /GiB|MiB|KiB/);
});
test('a catalog name is searchable and the id still matches', () => {
  const cap = m('dataset-local-captioner', 'text_encoder', { label: 'Qwen3-VL captioner' });
  assert.equal(logic.filterModels([cap], { ...all, query: 'qwen3-vl' }).length, 1);
  assert.equal(logic.filterModels([cap], { ...all, query: 'local-captioner' }).length, 1);
  assert.equal(logic.filterModels([cap], { ...all, query: 'nothing' }).length, 0);
});

// ---- v6 rows: kind chips, plain descriptions, LoRAs with Generate ----
const lf = (path, users, extra = {}) => ({ path, name: path.split('/').pop(), directory: path.split('/')[0], size_bytes: 5, ...(users ? { users } : {}), ...extra });
const ROOT = '/ws/models';
test('LoRA files move from Other files into LoRAs with their own Generate name', () => {
  const files = [lf('loras/ControlPilot/a/red_robot.safetensors', [{ kind: 'training_run', label: 'Made by training run a' }]),
    lf('loras/ControlPilot/b/red_robot.safetensors', []), lf('loras/training_adapters/x.safetensors', []), lf('checkpoints/my.safetensors', [])];
  const g = js(logic.groupInstalled(catalog, files, ROOT));
  const mine = g.lora.filter(e => e.file);
  assert.deepEqual(mine.map(e => e.generate), ['ControlPilot/a/red_robot.safetensors', 'ControlPilot/b/red_robot.safetensors']);
  assert.deepEqual(g.other.map(e => e.file.path), ['loras/training_adapters/x.safetensors', 'checkpoints/my.safetensors']);
  assert.deepEqual(mine.map(e => logic.chipOf(e).text), ['Trained here', 'Downloaded']);
});
test('a catalog LoRA hands off its path under the loras folder', () => {
  const lora = m('flux2-turbo-lora', 'lora', { installed: true, size_bytes: 1, primary_path: `${ROOT}/loras/Flux2Turbo.safetensors` });
  const adapter = m('ad', 'lora', { installed: true, primary_path: `${ROOT}/loras/training_adapters/ad.safetensors` });
  const g = js(logic.groupInstalled([lora, adapter], [], ROOT));
  assert.deepEqual(g.lora.map(e => e.generate), [null, 'Flux2Turbo.safetensors']);
  assert.equal(logic.chipOf(g.lora[1]).text, 'Downloaded');
});
test('a path with .., an absolute path or a wrong type is never handed off', () => {
  ['../x.safetensors', 'a/../../x.safetensors', '/etc/x.safetensors', 'a//x.safetensors', 'a\\x.safetensors', 'x.txt', '', null, 5, 'training_adapters/x.safetensors']
    .forEach(p => assert.equal(logic.loraName(p), null, String(p)));
  assert.equal(logic.loraName('ControlPilot/r/x.safetensors'), 'ControlPilot/r/x.safetensors');
  const g = js(logic.groupInstalled([], [lf('loras/../evil.safetensors', [])], ROOT));
  assert.equal(g.lora[0].generate, null);
});
test('unreadable or missing usage never says Downloaded', () => {
  const g = js(logic.groupInstalled([], [lf('loras/a.safetensors', null)], ROOT));
  assert.equal(logic.chipOf(g.lora[0]), null);
  assert.equal(logic.chipOf({ file: lf('loras/a.safetensors', 'bad') }), null);
  assert.equal(logic.chipOf({ file: lf('loras/a.safetensors', []) }).text, 'Downloaded');
});
test('malformed answers do not crash grouping, chips or lines', () => {
  assert.doesNotThrow(() => logic.groupInstalled(null, null, ROOT));
  assert.doesNotThrow(() => logic.groupInstalled([null, m('x', 'lora', { installed: true, primary_path: 5 })], [null, {}, { path: 5 }], ROOT));
  assert.equal(js(logic.groupInstalled([m('x', 'lora', { installed: true })], [], ROOT)).lora[0].generate, null);
  assert.equal(logic.usedByLine({ users: 'oops' }), 'Not used by anything we know of');
  const bad = m('realvisxl-v4', 'checkpoint', { style: 7, description: 9 });
  assert.equal(logic.chipOf({ model: bad }).text, 'Base model');
  assert.ok(logic.describe(bad));
});
test('base rows show their style, also RealVisXL v5; other rows keep their type', () => {
  const chip = x => js(logic.chipOf({ model: x }));
  assert.deepEqual(chip(m('realvisxl-v5', 'checkpoint', { style: 'Photo' })), { text: 'Photo' });
  assert.equal(chip(m('pony-xl', 'checkpoint', { style: 'Characters' })).text, 'Characters');
  assert.equal(chip(m('flux1-dev', 'checkpoint', { style: null })).text, 'Base model');
  assert.equal(chip(m('sdxl-vae', 'vae')).text, 'VAE');
});
test('every installed row gets a plain line by type', () => {
  assert.equal(logic.describe(m('a', 'vae', { category: 'SDXL' })), "Turns the model's result into a picture you can see. For SDXL.");
  assert.equal(logic.describe(m('sd3-clip-g', 'text_encoder')), 'Reads your prompt for Components.'.replace('Components', js(context.modelFamilyFor(m('sd3-clip-g', 'text_encoder')).title)));
  assert.match(logic.describe(m('c', 'controlnet')), /steer the pose/);
  assert.match(logic.describe(m('u', 'upscale')), /bigger and sharper/);
  assert.match(logic.describe(m('l', 'lora')), /^A small add-on for .* models\.$/);
  assert.equal(logic.describe(m('d', 'text_encoder', { description: 'Writes captions on your box, so no API key is needed.' })), 'Writes captions on your box, so no API key is needed.');
});
test('Generate sets pendingGenerateLora and opens Generate', () => {
  const src = read('js/models.js');
  assert.match(src, /case "generate": \{[^}]*window\.pendingGenerateLora = name;\s*window\.loadSection\("generate"\)/s);
});
test('review: a LoRA an active run is making is Trained here, and a root with a slash still hands off', () => {
  const making = { path: 'loras/ControlPilot/r/new.safetensors', name: 'new.safetensors', directory: 'loras/ControlPilot/r', users: [], blockers: [{ kind: 'active_run', label: 'A run is making it' }] };
  assert.equal(logic.chipOf({ file: making }).text, 'Trained here');
  const lora = m('flux2-turbo-lora', 'lora', { installed: true, size_bytes: 1, primary_path: `${ROOT}/loras/Flux2Turbo.safetensors` });
  assert.equal(js(logic.groupInstalled([lora], [], `${ROOT}/`)).lora[0].generate, 'Flux2Turbo.safetensors');
});

test('Recommended sort starts with SDXL in manifest order (RealVisXL v5 is not pinned first), then FLUX and Qwen; video comes last', () => {
  const list = [m('ltx-2.5-dev', 'checkpoint', { expected_size_bytes: 39e9 }), m('minimax-h3-video', 'checkpoint'), m('qwen-image-vae', 'vae'), m('qwen-image-2', 'checkpoint'),
    m('flux1-ae', 'vae'), m('flux1-dev', 'checkpoint'), m('sdxl-vae', 'vae', { category: 'SDXL' }), m('sdxl-base', 'checkpoint', { category: 'SDXL' }), m('realvisxl-v5', 'checkpoint', { category: 'SDXL' })];
  const names = js(logic.filterModels(list, all).map(x => x.name));
  assert.deepEqual(names.slice(0, 7), ['sdxl-base', 'realvisxl-v5', 'sdxl-vae', 'flux1-dev', 'flux1-ae', 'qwen-image-2', 'qwen-image-vae']);
  assert.deepEqual(names.slice(7).sort(), ['ltx-2.5-dev', 'minimax-h3-video']);
  const many = [...Array(40)].map((_, i) => m(`sdxl-x${i}`, 'checkpoint', { category: 'SDXL' }));
  const page = js(logic.filterModels([m('ltx-2.5-dev', 'checkpoint'), ...many, m('realvisxl-v5', 'checkpoint', { category: 'SDXL' })], all).slice(0, logic.PAGE).map(x => x.name));
  assert.equal(page[0], 'sdxl-x0', 'RealVisXL v5 keeps its manifest place');
  assert.ok(!page.includes('ltx-2.5-dev'));
});
test('the Installed lede counts models, LoRAs and other files, and gives no number when usage is unknown', () => {
  const files = [{ path: 'loras/a.safetensors', directory: 'loras' }, { path: 'checkpoints/my.safetensors', directory: 'checkpoints' }];
  assert.equal(logic.ledeText(catalog, true, files), '3 models · 2 LoRAs · 1 other file');
  assert.equal(logic.ledeText(catalog, false, []), '3 models');
  assert.match(logic.ledeText([], true, []), /^Nothing downloaded yet/);
  assert.equal(logic.ledeText([], false, []), '');
});
test('Details opens the drawer on the current tab and Close puts focus back on the Details button', () => {
  const src = read('js/models.js');
  const details = src.match(/case "details":[\s\S]*?break;/)[0];
  assert.doesNotMatch(details, /tab = "add"|#models\/add/);
  assert.match(details, /detailsOpener = value/);
  assert.match(src, /const showDetail = !!familyId/);
  assert.match(src, /data-model-action=details\]"\)\)\.find\(b => b\.dataset\.modelValue === opener\)/);
});
test('every video family ranks after every image family in Recommended', () => {
  const families = js(context.window.modelFamilies);
  const list = families.map(f => m(f.match || f.id, 'checkpoint', { category: f.id === 'sdxl' ? 'SDXL' : 'OTHERS' })).filter(x => context.modelFamilyFor(x).task);
  const names = js(logic.filterModels(list, all).map(x => x.name));
  const task = n => context.modelFamilyFor(list.find(x => x.name === n)).task;
  const lastNonVideo = Math.max(...names.map((n, i) => task(n) === 'video' ? -1 : i)), firstVideo = names.findIndex(n => task(n) === 'video');
  assert.ok(firstVideo > lastNonVideo, names.join());
});
test('the drawer ignores the hidden search box on the Installed tab', () => {
  const src = read('js/models.js');
  assert.match(src, /\(tab !== "add" \|\| matchesQuery\(m, query\)\)/);
});
test('focusAction looks in the drawer first when focus came from it, and in the list otherwise', () => {
  const button = (where, log) => ({ dataset: { modelAction: 'delete', modelValue: 'x' }, focus: () => log.push(where) });
  const log = [];
  const scopes = { 'models-detail': { querySelectorAll: () => [button('drawer', log)] }, 'models-content': { querySelectorAll: () => [button('list', log)] } };
  const ctx = vm.createContext({ document: { getElementById: id => scopes[id] || null, querySelectorAll: () => [] }, console });
  ctx.window = ctx;
  vm.runInContext(read('js/dom.js') + '\n' + read('js/model-catalog.js') + '\n' + page(), ctx);
  const want = { action: 'delete', value: 'x' };
  ctx.modelsLogic.focusAction(want, true); ctx.modelsLogic.focusAction(want, false);
  assert.deepEqual(log, ['drawer', 'list']);
  scopes['models-detail'].querySelectorAll = () => [];
  assert.equal(ctx.modelsLogic.focusAction(want, true), true);
  scopes['models-content'].querySelectorAll = () => [];
  assert.equal(ctx.modelsLogic.focusAction(want, true), false);
});
test('detailsOpener survives a return from Settings and clears on select, missing and a gone opener', () => {
  const src = read('js/models.js');
  assert.match(src, /if \(!start\.keep\) detailsOpener = null;/);
  assert.match(src, /case "select": detailsOpener = null;/);
  assert.match(src, /case "missing": \{[^}]*detailsOpener = null;/);
  assert.match(src, /\(target \|\| \$\("models-title"\)\)\.focus/);
  assert.doesNotMatch(src, /loaded = false; usage = undefined; detailsOpener = null/);
});
test('the Installed badge shows the model number, and one shared rule counts models', () => {
  const src = read('js/models.js');
  assert.match(src, /installedSummary\(models, usageFiles\(\), modelsRoot\(\)\)\.models/);
  assert.equal(logic.installedSummary(catalog, []).models, js(context.modelCount(catalog)).length);
  assert.doesNotMatch(read('js/dashboard.js'), /type !== "lora"/);
});

test('the Disk card shows only with a reading, and Base models has no hint line (review pins 0jOeCY9h, JxC8P6DB)', () => {
  const src = read('js/models.js');
  assert.doesNotMatch(src, /Disk not checked"/);
  assert.match(src, /const view = storage \? diskView\(storage\) : null;\s*if \(!view\) return;/);
  assert.doesNotMatch(src, /What draws the picture"/);
  assert.match(src, /group\("Base models", "", /);
  assert.match(src, /if \(hint\) \{/);
});

test('errorText returns a string and falls back to the raw text', () => {
  assert.equal(logic.errorText(new Error('<html>Bad Gateway</html>')), '<html>Bad Gateway</html>');
  assert.equal(logic.errorText(new Error('')), 'Error');
  assert.equal(logic.errorText(new TypeError('Failed to fetch')), 'Failed to fetch');
  assert.equal(logic.errorText(new Error('{"detail":"x"}')), 'x');
  assert.equal(logic.errorText(new Error('{"detail":[{"msg":"a"},{"msg":"b"}]}')), 'a b');
});

test('the delete and install dialogs load from their own files before models.js', () => {
  const html = read('index.html'), at = name => html.indexOf(`<script src="/js/${name}"></script>`);
  assert.ok(at('model-catalog.js') >= 0 && at('model-catalog.js') < at('models-delete.js') && at('models-delete.js') < at('models-install.js') && at('models-install.js') < at('models.js'));
  const src = read('js/models.js');
  assert.doesNotMatch(src, /function (deletePlan|renderDelete|openDelete|closeDelete|afterDeleteClosed|confirmDelete|reviewInstallation|installWorkflow)\b/);
  assert.match(read('js/models-delete.js'), /^window\.modelsDelete = function \(core\) \{$/m);
  assert.match(read('js/models-install.js'), /^window\.modelsInstall = function \(core\) \{$/m);
});
