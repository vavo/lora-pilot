// The Dataset stage photo grid and "My photos" (lora-photos-stage.js, lora-page.js, lora-flow-logic.js).
// Run from the repo root: node --test tests/test_dataset_stage_photos.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, item} = H;
const A = 'a'.repeat(32), Bid = 'b'.repeat(32);
const booted = [];
test.afterEach(() => { for (const B of booted.splice(0)) { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); } });
function boot() {
  const B = H.boot(); booted.push(B); B.went = null;
  B.ctx.FormData = class { constructor() { this.m = []; } append(k, v) { this.m.push([k, v]); } };
  B.ctx.fetchJson = (url, opts = {}) => new Promise((resolve, reject) => {
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body || null;
    B.calls.push({url, method: opts.method || 'GET', body, resolve, reject, signal: opts.signal});
  });
  return B;
}
const imgs = n => Array.from({length: n}, (_, i) => ({file: `p${String(i).padStart(3, '0')}.jpg`, captioned: false, size_bytes: 10}));
const reject = (call, message) => { call.done = true; call.reject(new Error(message)); };
const ds = (n, used = []) => [{name: '1_ds', images: n, used_by: used}];
const find = (B, f) => B.root.find(f);
const byId = (B, id) => find(B, n => n.id === id);
const text = B => B.root.textContent;
const button = (B, label) => find(B, n => n.tagName === 'BUTTON' && n.textContent.trim() === label);
const dsList = B => pending(B.calls, '/api/datasets', 'GET').filter(c => c.url === '/api/datasets');
const fileInput = B => find(B, n => n.tagName === 'INPUT' && n.type === 'file');

async function open(B, o = {}) {
  const id = o.id || A, n = o.n ?? 3;
  const shown = B.page.show({view: 'item', id, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle();
  answer(pending(B.calls, `/api/lora-library/${id}`)[0], item(id, {dataset: '1_ds', dataset_info: {name: '1_ds', images: n, captioned_images: o.cap ?? 0, preview_files: [], missing: false}, ...o.item}));
  await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases});
  await shown; await settle();
  if (!o.hold) await answerLoad(B, o);
}
async function answerLoad(B, o = {}) {
  const n = o.n ?? 3;
  for (const c of pending(B.calls, '/api/datasets/1_ds/images', 'GET')) answer(c, o.list || {name: '1_ds', total: n, images: imgs(n)});
  for (const c of dsList(B)) answer(c, o.all || ds(n, o.used));
  await settle();
}
const removeBtn = (B, i) => byId(B, `lw-rm-${i}`);
const fileList = names => names.map(name => ({name}));
const choose = (B, names) => { const input = fileInput(B); input.files = fileList(names); input.dispatch('change'); };

test('few photos, used by this LoRA only: the photo grid with count pill, badge, Add photos and "Need N more"', async () => {
  const B = boot(); await open(B, {n: 3});
  const t = text(B);
  assert.match(t, /3 photos/); assert.match(t, /Add 7\+ more/); assert.match(t, /Add photos/); assert.match(t, /Need 7 more/); assert.match(t, /Drop or browse/);
  assert.equal(button(B, 'Need 7 more').disabled, true);
  assert.equal(fileInput(B).getAttribute('accept'), 'image/*');
  assert.ok(find(B, n => n.tagName === 'INPUT' && n.getAttribute('multiple') != null));
  assert.equal(B.root.findAll(n => /lw-tile/.test(n.className) && n.getAttribute('data-file')).length, 3);
});

test('reaching 10 photos turns "Need N more" into Continue: caption N; a full dataset shows the done grid with Edit dataset', async () => {
  const B = boot(); await open(B, {n: 9});
  assert.match(text(B), /Need 1 more/);
  choose(B, ['x.jpg']); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0], {added: [{file: 'x.jpg'}], rejected: [], total: 10}); await settle();
  assert.match(text(B), /Continue: caption 10/);
  assert.ok(find(B, n => n.tagName === 'A' && /captions$/.test(n.href)));
  const C = boot(); await open(C, {n: 30});
  assert.match(text(C), /30 kept/); assert.match(text(C), /Good size/); assert.match(text(C), /Caption 30 images/); assert.match(text(C), /Edit dataset/);
  assert.equal(C.root.findAll(n => n.getAttribute && n.getAttribute('data-file')).length, 30);
  assert.ok(removeBtn(C, 0), 'the done grid has the remove button too (review pin 19)');
});

test('done grid with captions complete says Go to Runs; a big set shows 120 and Show all', async () => {
  const B = boot(); await open(B, {n: 150, cap: 150, list: {name: '1_ds', total: 150, images: imgs(150).map(x => ({...x, captioned: true}))}});
  assert.match(text(B), /Go to Runs/);
  assert.equal(B.root.findAll(n => n.getAttribute && n.getAttribute('data-file')).length, 120);
  byId(B, 'lw-showall').click(); await settle();
  assert.equal(B.root.findAll(n => n.getAttribute && n.getAttribute('data-file')).length, 150);
});

test('a shared dataset: also used by links, and Edit asks first; Cancel changes nothing', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: A, name: 'Maya'}, {id: Bid, name: 'Other LoRA'}]});
  const link = find(B, n => n.tagName === 'A' && n.href === `#loras/${Bid}`);
  assert.ok(link && /Other LoRA/.test(link.textContent));
  byId(B, 'lw-edit').click(); await settle();
  const dialog = B.ctx.document.body.find(n => n.tagName === 'DIALOG');
  assert.ok(dialog && /Duplicate it first/.test(dialog.textContent) && /Edit anyway/.test(dialog.textContent) && /Cancel/.test(dialog.textContent));
  dialog.find(n => n.textContent === 'Cancel' && n.tagName === 'BUTTON').click(); await settle();
  assert.match(text(B), /30 kept/);
});

test('Duplicate it first: duplicate, PATCH the LoRA to the copy, then photo mode', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: A, name: 'Maya'}, {id: Bid, name: 'Other'}]});
  byId(B, 'lw-edit').click(); await settle();
  B.ctx.document.body.find(n => n.tagName === 'DIALOG').find(n => n.tagName === 'BUTTON' && /Duplicate/.test(n.textContent)).click(); await settle();
  const dup = pending(B.calls, '/api/datasets/1_ds/duplicate', 'POST')[0]; assert.ok(dup);
  answer(dup, {name: '1_ds_copy'}); await settle();
  const pat = pending(B.calls, `/api/lora-library/${A}`, 'PATCH')[0];
  assert.deepEqual(pat.body, {dataset: '1_ds_copy'});
  answer(pat, item(A, {dataset: '1_ds_copy', dataset_info: {name: '1_ds_copy', images: 30, captioned_images: 0, preview_files: [], missing: false}})); await settle();
  for (const c of pending(B.calls, '/api/datasets/1_ds_copy/images', 'GET')) answer(c, {name: '1_ds_copy', total: 30, images: imgs(30)});
  for (const c of dsList(B)) answer(c, [{name: '1_ds_copy', images: 30, used_by: [{id: A, name: 'Maya'}]}]);
  await settle();
  assert.match(text(B), /30 photos/); assert.ok(removeBtn(B, 0), 'photo mode has remove buttons');
});

test('late answers: a list that comes after the user opened another LoRA changes nothing', async () => {
  const B = boot(); await open(B, {n: 3, hold: true});
  const late = pending(B.calls, '/api/datasets/1_ds/images', 'GET')[0], lateAll = dsList(B)[0];
  const shown = B.page.show({view: 'item', id: Bid, stage: 'train'}, {screen: B.screen, shared: B.shared, go() {}}); await settle();
  assert.equal(late.signal.aborted, true, 'the old read is aborted');
  answer(late, {name: '1_ds', total: 2, images: imgs(2)}); answer(lateAll, ds(2)); await settle();
  assert.doesNotMatch(text(B), /photos/);
  answer(pending(B.calls, `/api/lora-library/${Bid}`)[0], item(Bid)); await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases}); await shown; await settle();
  assert.doesNotMatch(text(B), /Drop or browse/);
});

test('late answers: an upload answer after leaving the stage changes nothing', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, ['a.jpg']); await settle();
  const post = pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0]; assert.ok(post);
  B.page.hide(); await settle();
  assert.doesNotThrow(() => answer(post, {added: [{file: 'a.jpg'}], rejected: [], total: 4}));
  await settle();
  assert.equal(B.root.textContent, '');
});

test('the images list fails or has no images: an error with Try again, never "0 photos"; a good load clears it', async () => {
  const B = boot(); await open(B, {n: 3, hold: true});
  reject(pending(B.calls, '/api/datasets/1_ds/images', 'GET')[0], 'boom');
  answer(dsList(B)[0], ds(3)); await settle();
  assert.match(text(B), /did not load/); assert.match(text(B), /boom/); assert.doesNotMatch(text(B), /0 photos/);
  byId(B, 'lw-photos-retry').click(); await settle();
  await answerLoad(B, {n: 3, list: {name: '1_ds', total: 3}});
  assert.match(text(B), /did not load/); assert.doesNotMatch(text(B), /0 photos/);
  byId(B, 'lw-photos-retry').click(); await settle();
  await answerLoad(B, {n: 3});
  assert.doesNotMatch(text(B), /did not load/); assert.match(text(B), /3 photos/);
});

test('upload with some files rejected: added photos show, rejected ones are listed with the reason', async () => {
  const B = boot(); await open(B, {n: 3});
  choose(B, ['new.jpg', 'notes.txt']); await settle();
  const post = pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0];
  assert.deepEqual(post.body.m.map(x => x[0]), ['files', 'files']);
  answer(post, {added: [{file: 'new.jpg'}], rejected: [{name: 'notes.txt', reason: 'This file type is not a supported image.'}], total: 4}); await settle();
  assert.match(text(B), /4 photos/);
  assert.match(text(B), /notes\.txt: This file type is not a supported image\./);
  assert.ok(find(B, n => n.getAttribute && n.getAttribute('data-file') === 'new.jpg'));
});

for (const [label, message] of [['409', 'This dataset is used by a training run.'], ['500', 'Internal Server Error'], ['network', 'Failed to fetch']]) {
  test(`upload fails (${label}): the grid keeps its photos and shows the error`, async () => {
    const B = boot(); await open(B, {n: 3});
    choose(B, ['a.jpg']); await settle();
    reject(pending(B.calls, '/api/datasets/1_ds/images', 'POST')[0], message); await settle();
    assert.match(text(B), /3 photos/); assert.ok(text(B).includes(message));
    assert.ok(find(B, n => n.getAttribute && n.getAttribute('role') === 'alert'));
  });
  test(`remove fails (${label}): the grid keeps the photo and shows the error`, async () => {
    const B = boot(); await open(B, {n: 3});
    removeBtn(B, 1).click(); await settle();
    reject(pending(B.calls, '/api/datasets/1_ds/images?file=p001.jpg', 'DELETE')[0], message); await settle();
    assert.match(text(B), /3 photos/); assert.ok(find(B, n => n.getAttribute && n.getAttribute('data-file') === 'p001.jpg'));
    assert.match(text(B), /was not removed/); assert.ok(text(B).includes(message));
  });
}

test('focus after Remove goes to the next remove button, else the previous one, else the add tile', async () => {
  const B = boot(); await open(B, {n: 3});
  removeBtn(B, 1).click(); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds/images?file=p001.jpg', 'DELETE')[0], {removed: 'p001.jpg', total: 2}); await settle();
  assert.equal(B.ctx.document.activeElement.id, 'lw-rm-1');
  assert.equal(B.ctx.document.activeElement.getAttribute('data-file'), 'p002.jpg');
  removeBtn(B, 1).click(); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds/images?file=p002.jpg', 'DELETE')[0], {removed: 'p002.jpg', total: 1}); await settle();
  assert.equal(B.ctx.document.activeElement.id, 'lw-rm-0');
  removeBtn(B, 0).click(); await settle();
  answer(pending(B.calls, '/api/datasets/1_ds/images?file=p000.jpg', 'DELETE')[0], {removed: 'p000.jpg', total: 0}); await settle();
  assert.equal(B.ctx.document.activeElement.id, 'lw-add-tile');
});

test('double click on Remove and on Add sends one request', async () => {
  const B = boot(); await open(B, {n: 3});
  const rm = removeBtn(B, 0); rm.click(); rm.click(); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images?file=p000.jpg', 'DELETE').length, 1);
  answer(pending(B.calls, '/api/datasets/1_ds/images?file=p000.jpg', 'DELETE')[0], {removed: 'p000.jpg', total: 2}); await settle();
  choose(B, ['a.jpg']); choose(B, ['a.jpg']); await settle();
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images', 'POST').length, 1);
});

test('the photo stage uses no secure-context API (plain HTTP on a LAN IP)', () => {
  const fs = require('node:fs');
  for (const f of ['lora-photos-stage.js', 'lora-page.js']) assert.doesNotMatch(fs.readFileSync(`apps/Portal/static/js/${f}`, 'utf8'), /crypto\.randomUUID|crypto\.subtle|navigator\.clipboard|showOpenFilePicker/);
});

async function openNew(B, name = 'Maya') {
  const shown = B.page.show({view: 'new'}, {screen: B.screen, shared: B.shared, go: h => { B.went = h; }});
  await settle();
  for (const c of pending(B.calls, '/api/training/base-models')) answer(c, {models: H.bases});
  await shown; await settle();
  const nameIn = byId(B, 'lw-name');
  nameIn.value = name; nameIn.dispatch('input'); await settle();
}
const source = (B, id) => find(B, n => n.getAttribute && n.getAttribute('data-source') === id);

test('New LoRA: sources come in v6 order and "My photos" says "Upload what you have."', async () => {
  const B = boot(); await openNew(B);
  const order = B.root.findAll(n => n.getAttribute && n.getAttribute('data-source')).map(n => n.getAttribute('data-source'));
  assert.deepEqual(order, ['generate', 'photos', 'existing']);
  assert.match(source(B, 'photos').textContent, /Upload what you have\./);
  source(B, 'photos').click(); await settle();
  assert.ok(byId(B, 'lw-zip-link'), 'the ZIP stays as a quiet link');
  assert.match(text(B), /10 at least/);
});

test('New LoRA My photos: LoRA, then empty dataset named from the LoRA, then PATCH, then the Dataset stage', async () => {
  const B = boot(); await openNew(B);
  source(B, 'photos').click(); await settle();
  const go = byId(B, 'lw-create'); go.click(); go.click(); await settle();
  assert.equal(pending(B.calls, '/api/lora-library', 'POST').length, 1);
  answer(pending(B.calls, '/api/lora-library', 'POST')[0], item(A, {name: 'Maya', output_names: ['maya'], dataset: null, dataset_info: null})); await settle();
  answer(dsList(B)[0], [{name: '1_maya'}]); await settle();
  const create = pending(B.calls, '/api/datasets/create', 'POST')[0];
  assert.deepEqual(create.body, {name: 'maya_2'});
  answer(create, {status: 'created', path: '/workspace/datasets/1_maya_2'}); await settle();
  const pat = pending(B.calls, `/api/lora-library/${A}`, 'PATCH')[0];
  assert.deepEqual(pat.body, {dataset: '1_maya_2'});
  assert.equal(B.went, null, 'not opened before the link is made');
  answer(pat, item(A)); await settle();
  assert.equal(B.went, `#loras/${A}/dataset`);
});

test('New LoRA My photos: the dataset create fails after the LoRA exists: the Dataset stage opens with the reason', async () => {
  const B = boot(); await openNew(B);
  source(B, 'photos').click(); await settle();
  byId(B, 'lw-create').click(); await settle();
  answer(pending(B.calls, '/api/lora-library', 'POST')[0], item(A, {name: 'Maya', output_names: ['maya'], dataset: null, dataset_info: null})); await settle();
  answer(dsList(B)[0], []); await settle();
  reject(pending(B.calls, '/api/datasets/create', 'POST')[0], 'disk is full'); await settle();
  assert.equal(B.went, `#loras/${A}/dataset`);
  assert.match(B.ctx.pendingLorasNote, /Maya/); assert.match(B.ctx.pendingLorasNote, /disk is full/); assert.match(B.ctx.pendingLorasNote, /try again/i);
});

test('the Dataset stage of a LoRA with no dataset offers My photos; it makes and links the dataset, then shows photo mode', async () => {
  const B = boot();
  const shown = B.page.show({view: 'item', id: A, stage: 'dataset'}, {screen: B.screen, shared: B.shared, go() {}}); await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`)[0], item(A, {dataset: null, dataset_info: null, output_names: ['maya'], name: 'Maya'})); await settle();
  answer(pending(B.calls, '/api/training/base-models')[0], {models: H.bases}); await shown; await settle();
  for (const c of dsList(B)) answer(c, []); await settle();
  const b = byId(B, 'lw-myphotos'); b.click(); b.click(); await settle();
  for (const c of dsList(B)) answer(c, []); await settle();
  assert.equal(pending(B.calls, '/api/datasets/create', 'POST').length, 1);
  answer(pending(B.calls, '/api/datasets/create', 'POST')[0], {path: '/workspace/datasets/1_maya'}); await settle();
  answer(pending(B.calls, `/api/lora-library/${A}`, 'PATCH')[0], item(A, {dataset: '1_maya', dataset_info: {name: '1_maya', images: 0, captioned_images: 0, preview_files: [], missing: false}})); await settle();
  for (const c of pending(B.calls, '/api/datasets/1_maya/images', 'GET')) answer(c, {name: '1_maya', total: 0, images: []});
  for (const c of dsList(B)) answer(c, [{name: '1_maya', images: 0, used_by: []}]);
  await settle();
  assert.match(text(B), /0 photos/); assert.match(text(B), /Need 10 more/);
});

test('nextStep says "Add N more photos" for a dataset with 0-9 images', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const step = n => F.nextStep(item(A, {dataset_info: {name: '1_ds', images: n, captioned_images: 0, preview_files: [], missing: false}}));
  assert.equal(step(3).label, 'Add 7 more photos');
  assert.equal(step(9).label, 'Add 1 more photo');
  assert.equal(step(0).label, 'Add photos');
  assert.equal(step(3).stage, 'dataset');
  assert.equal(step(12).label, 'Caption 12 images');
});

test('the new script is loaded in index.html before lora-page.js', () => {
  const html = require('node:fs').readFileSync('apps/Portal/static/index.html', 'utf8');
  assert.ok(html.indexOf('lora-photos-stage.js') > 0 && html.indexOf('lora-photos-stage.js') < html.indexOf('lora-page.js'));
});

test('used_by missing, or no entry for the dataset: an alert with Try again, and Edit asks first, never "not shared"', async () => {
  for (const [n, all] of [[30, [{name: '1_ds', images: 30}]], [30, []], [3, [{name: '1_ds', images: 3}]], [3, []]]) {
    const B = boot(); await open(B, {n, all});
    // A small dataset of unknown sharing opens in the done grid, never straight into photo editing.
    byId(B, 'lw-rm-0').click(); await settle();
    assert.ok(B.ctx.document.body.find(n => n.tagName === 'DIALOG'), `a remove of unknown sharing asks first (n=${n})`);
    assert.equal(pending(B.calls, '/api/datasets/1_ds/images', 'DELETE').length, 0);
    B.ctx.document.body.find(n => n.tagName === 'DIALOG').find(n => n.tagName === 'BUTTON' && /Cancel/.test(n.textContent)).click(); await settle();
    assert.match(text(B), /Could not tell if other LoRAs use/); assert.ok(byId(B, 'lw-photos-retry'));
    byId(B, 'lw-edit').click(); await settle();
    assert.ok(B.ctx.document.body.find(n => n.tagName === 'DIALOG'), 'Edit asked first');
  }
});

test('an empty dataset in done mode shows Edit dataset, no "Done" and no green "0 kept"', async () => {
  const B = boot(); await open(B, {n: 0, used: [{id: Bid, name: 'Other'}], item: {dataset_info: {name: '1_ds', images: 0, captioned_images: 0, preview_files: [], missing: false}}});
  assert.ok(byId(B, 'lw-edit'), 'a way out of the empty done grid');
  assert.doesNotMatch(text(B), /0 kept/);
  byId(B, 'lw-edit').click(); await settle();
  B.ctx.document.body.find(n => n.tagName === 'DIALOG').find(n => n.tagName === 'BUTTON' && n.textContent === 'Edit anyway').click(); await settle();
  assert.equal(B.ctx.document.activeElement.id, 'lw-add');
  assert.equal(button(B, 'Done'), null);
});

test('the done primary counts from the photos on screen, not from the older LoRA item', async () => {
  const some = imgs(12).map((x, i) => ({...x, captioned: i < 9}));
  const B = boot(); await open(B, {n: 12, cap: 12, list: {name: '1_ds', total: 12, images: some}});
  assert.match(text(B), /Caption 3 images/); assert.doesNotMatch(text(B), /Go to Runs/);
  const all = imgs(12).map(x => ({...x, captioned: true}));
  const C = boot(); await open(C, {n: 12, cap: 0, list: {name: '1_ds', total: 12, images: all}});
  assert.match(text(C), /Go to Runs/);
});

test('few images: Add N more photos and the warn state apply only with no run and no checkpoint', () => {
  const B = boot(), F = B.ctx.loraFlowLogic;
  const info = {name: '1_ds', images: 6, captioned_images: 6, preview_files: [], missing: false};
  const idle = item(A, {dataset_info: info});
  assert.equal(F.nextStep(idle).label, 'Add 4 more photos');
  assert.equal(F.stageStates(idle).dataset.state, 'warn');
  const training = item(A, {status: 'training', latest_run: {status: 'running', progress: 5}, dataset_info: info});
  assert.equal(F.nextStep(training).label, 'Watch the run');
  assert.equal(F.stageStates(training).dataset.state, 'done');
  const trained = item(A, {status: 'not_published', checkpoint: {file: null, name: 'x', chosen: false}, checkpoint_count: 1, dataset_info: info});
  assert.equal(F.nextStep(trained).label, 'Pick a checkpoint');
  assert.equal(F.stageStates(trained).dataset.state, 'done');
  const odd = item(A, {dataset_info: {...info, images: undefined}});
  assert.notEqual(F.nextStep(odd)?.label, 'Add NaN more photos');
});

test('New LoRA from an empty dataset (Datasets "Use in a new LoRA"): it says photos go in next, and offers Generate instead', async () => {
  const B = boot();
  B.ctx.window.pendingNewLoraDataset = '1_empty';
  await openNew(B);
  for (const c of dsList(B)) answer(c, [{name: '1_empty', images: 0, used_by: []}, {name: '1_full', images: 12, used_by: []}]);
  await settle();
  assert.equal(source(B, 'existing').getAttribute('aria-checked'), 'true');
  assert.match(text(B), /“empty” has no images yet/);
  byId(B, 'lw-empty-gen').click(); await settle();
  assert.equal(source(B, 'generate').getAttribute('aria-checked'), 'true');
  assert.equal(B.ctx.document.activeElement?.id, 'lw-ngen-prompt', 'focus moves to the description');
  // A dataset with images shows no note.
  source(B, 'existing').click(); await settle();
  const sel = byId(B, 'lw-dataset'); sel.value = '1_full'; sel.dispatch('change'); await settle();
  assert.equal(byId(B, 'lw-empty-ds'), null);
});

test('done grid below 10 images shows "Add N more", never a link to the locked Captions stage', async () => {
  const B = boot(); await open(B, {n: 8, item: {run_count: 0}, all: ds(8, [{id: A, name: 'Maya'}, {id: Bid, name: 'Other'}])});
  assert.match(text(B), /8 kept/);
  assert.ok(byId(B, 'lw-add-more') && /Add 2 more/.test(byId(B, 'lw-add-more').textContent));
  assert.equal(find(B, n => n.tagName === 'A' && /captions$|train$/.test(n.href || '')), null);
  const C = boot(); await open(C, {n: 12});
  assert.equal(byId(C, 'lw-add-more'), null);
  assert.match(text(C), /Caption 12 images/);
  // A LoRA that has trained keeps its link.
  const D = boot(); await open(D, {n: 8, item: {run_count: 2}, all: ds(8, [{id: A, name: 'Maya'}, {id: Bid, name: 'Other'}])});
  assert.equal(byId(D, 'lw-add-more'), null);
});

test('pin 19: in the done grid of a dataset no other LoRA uses, the leave-out button works at once and sends the same DELETE', async () => {
  const B = boot(); await open(B, {n: 30});
  assert.equal(byId(B, 'lw-rm-1').getAttribute('aria-label'), 'Remove photo 2');
  byId(B, 'lw-rm-1').click(); await settle();
  assert.equal(B.ctx.document.body.find(n => n.tagName === 'DIALOG'), null, 'no question for an unshared dataset');
  assert.equal(pending(B.calls, '/api/datasets/1_ds/images?file=p001.jpg', 'DELETE').length, 1);
});

test('review: a double click on × in a shared dataset opens one dialog, and a second tile is not removed twice', async () => {
  const B = boot(); await open(B, {n: 30, used: [{id: 'x', name: 'Other'}]});
  byId(B, 'lw-rm-1').click(); byId(B, 'lw-rm-1').click(); await settle();
  assert.equal(B.ctx.document.body.findAll(n => n.tagName === 'DIALOG').length, 1);
});
