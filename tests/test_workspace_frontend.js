const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({window:{}, document:{}, Set, Map, Date});
for (const file of ['workspace-status', 'training-draft']) {
  vm.runInContext(fs.readFileSync(`apps/Portal/static/js/${file}.js`, 'utf8'), context);
}
function storage() {
  const values = new Map();
  return {getItem:key=>values.get(key) || null, setItem:(key,value)=>values.set(key,value), removeItem:key=>values.delete(key)};
}
const item = (state, id='job') => ({id, state, created_at:1});
test('activity reports transitions once and keeps state across navigation/refresh', () => {
  const store=storage();
  let tracker=context.createActivityTracker(store, ()=>2000);
  assert.equal(tracker.update([item('succeeded')]).length,0);
  assert.equal(tracker.update([item('running')]).length,0);
  tracker=context.createActivityTracker(store, ()=>3000);
  assert.equal(tracker.update([item('failed')]).length,1);
  assert.equal(tracker.update([item('failed')]).length,0);
  assert.equal(tracker.update([]).length,0);
  assert.equal(tracker.update([item('failed')]).length,0);
});
test('activity catches short tasks but does not announce historical completions', () => {
  const tracker=context.createActivityTracker(storage(), ()=>2000);
  assert.equal(tracker.update([{...item('succeeded'),created_at:3}]).length,1);
  assert.equal(tracker.update([item('failed','old')]).length,0);
});
test('malformed or blocked activity storage cannot disable activity', () => {
  const store=storage();store.setItem('lora-pilot.activity.v1', '{"seen":[null,2,"bad",["job","running"]]}');
  assert.equal(context.createActivityTracker(store,()=>2000).update([item('failed')]).length,1);
  const blocked={getItem(){throw Error('blocked')},setItem(){throw Error('blocked')}};
  const tracker=context.createActivityTracker(blocked,()=>2000);
  tracker.update([item('running')]);assert.equal(tracker.update([item('failed')]).length,1);
});
test('draft survives a new page, preserves deliberate empty values and excludes unrelated fields', () => {
  const store=storage();const draft=context.createTrainingDraft(store);
  draft.save({family:'flux1',profile:'high_quality',dataset_name:'portraits',output_name:'',source_run_id:'a'.repeat(32),token:'SECRET',toml_path:'/private'});
  const saved=context.createTrainingDraft(store).read();
  assert.equal(saved.output_name,'');assert.equal(saved.family,'flux1');assert.equal(saved.profile,'high_quality');
  assert.equal(saved.dataset_name,'portraits');assert.equal(saved.source_run_id,'a'.repeat(32));
  assert.equal(JSON.stringify(saved).includes('SECRET'),false);assert.equal('toml_path' in saved,false);
  draft.clear();assert.equal(draft.read(),null);
});
test('invalid drafts are not restored; storage failures are available to the UI', () => {
  const store=storage();const draft=context.createTrainingDraft(store);
  store.setItem('lora-pilot.training-draft.v1','{"version":2}');assert.equal(draft.read(),null);
  store.setItem('lora-pilot.training-draft.v1','{bad');assert.throws(()=>draft.read());
  const blocked=context.createTrainingDraft({getItem(){throw Error('blocked')},removeItem(){throw Error('blocked')}});
  assert.throws(()=>blocked.read());assert.throws(()=>blocked.clear());
});

test('only a successful queue submission clears the unfinished draft', async () => {
  const store=storage();
  const nodes=new Map();
  const node=id=>{
    if (!nodes.has(id)) nodes.set(id,{value:'',textContent:'',hidden:false,reportValidity(){return true;},addEventListener(){},classList:{toggle(){}},replaceChildren(){},append(){}});
    return nodes.get(id);
  };
  const submitted={family:'sdxl',profile:'regular',dataset_name:'portraits',output_name:'Monday',source_run_id:null};
  context.createTrainingDraft(store).save(submitted);
  let rejectSubmission=true;
  const page=vm.createContext({URLSearchParams,AbortController,clearModelDownloadUI(){},window:{localStorage:store},document:{getElementById:node,querySelectorAll:()=>[],createElement:tag=>node(tag)},
    tpStarting:false,tpStatusKnown:true,tpDismissedRunId:null,
    setTimeout:()=>1,clearTimeout(){},normalizeOutputName:v=>v,updateEpochExample(){},updateTpSummary(){},syncTpActions(){},showTpError(){},
    ensureTrainpilotModelsPresent:async()=>true,
    fetchJson:async(path,options)=>{
      if(path==='/api/trainpilot/toml')return {path:'/tmp/config.toml'};
      if(path==='/api/training/preflight')return {missing:[],conflicts:[],warnings:['ComfyUI has running or queued generation jobs.']};
      if(path==='/api/training/runs' && options.method==='POST'){
        if(rejectSubmission)throw Error('queue unavailable');
        return {id:'a'.repeat(32)};
      }
      return {runs:[],paused:false,conflicts:[],active_id:null};
    },
  });
  page.window.fetchJson = page.fetchJson;
  page.window.reviewDataset = async () => true;
  for(const file of ['screen-lifecycle','training-draft','training-workspace'])vm.runInContext(fs.readFileSync(`apps/Portal/static/js/${file}.js`,'utf8'),page);
  await page.window.trainingWorkspace.init();
  assert.equal(node('tp-output').value,'Monday');
  await page.window.trainingWorkspace.preflight();
  assert.match(node('tp-check-service').textContent,/Ready to share the GPU with ComfyUI/);
  assert.match(node('tp-check-service').textContent,/Advisory: ComfyUI/);
  assert.doesNotMatch(node('tp-check-service').textContent,/queue will wait/);
  await page.window.trainingWorkspace.submit();
  assert.equal(context.createTrainingDraft(store).read().output_name,'Monday');
  rejectSubmission=false;
  page.window.reviewDataset = async () => false;
  await page.window.trainingWorkspace.submit();
  assert.equal(context.createTrainingDraft(store).read().output_name,'Monday');
  page.window.reviewDataset = async () => true;
  await page.window.trainingWorkspace.submit();
  assert.equal(context.createTrainingDraft(store).read(),null);
});

test('GPU overrides persist in drafts and exclude unsupported settings', () => {
  const store = storage(), draft = context.createTrainingDraft(store);
  draft.save({family:'flux1', profile:'quick_test', dataset_name:'robot', output_name:'Robot',
    hardware:{train_batch_size:2, network_dim:32, blocks_to_swap:0, api_key:'PRIVATE', gradient_accumulation_steps:99}});
  const saved = draft.read();
  assert.deepEqual(JSON.parse(JSON.stringify(saved.hardware)), {train_batch_size:2, network_dim:32, blocks_to_swap:0});
  assert.equal(JSON.stringify(saved).includes('PRIVATE'), false);
});

vm.runInContext(fs.readFileSync('apps/Portal/static/js/task-feedback.js','utf8'),context);
test('failure advice offers the correct action and leaves unknown failures unclassified',()=>{
  assert.equal(context.taskAdvice('CUDA out of memory').section,'trainpilot');
  assert.equal(context.taskAdvice('No space left on device').section,'storage');
  assert.equal(context.taskAdvice('403 Forbidden gated repo').section,'settings');
  assert.equal(context.taskAdvice('A required model was removed').section,'models');
  assert.equal(context.taskAdvice('No module named torch').section,'services');
  assert.equal(context.taskAdvice('Unexpected exit 7').section,undefined);
});
test('timing labels avoid estimates when the trainer has not reported one',()=>{
  assert.equal(context.trainingTimeLabel({stage:'Preparing caches',elapsed_seconds:70,remaining_seconds:null}),'Preparing caches · 1m 10s elapsed');
  assert.match(context.trainingTimeLabel({stage:'Training',elapsed_seconds:400,remaining_seconds:90}),/about 1m 30s remaining/);
});

function trayPage(session=storage()) {
  const nodes=new Map(), timers=new Map(), listeners=new Map(), paths=[], opened=[];
  let activity=[{id:'job',kind:'training',state:'running',section:'dpipe',label:'Fixture training',created_at:1,progress:40}], timerId=0;
  const make=(tag='')=>{
    const el={tag,hidden:false,children:[],dataset:{},style:{},textContent:'',className:'',innerHTML:'',attributes:{},classes:new Set(),
      replaceChildren(...children){this.children=children;},append(...children){this.children.push(...children);},
      get firstChild(){return this.children[0];},focus(){this.focused=true;doc.activeElement=this;},
      querySelector(tag){const find=el=>el.children?.find(child=>child.tag===tag)||el.children?.map(find).find(Boolean);return find(this);},
      contains(target){return this===target||this.children.some(child=>child.contains?.(target));},
      setAttribute(key,value){this.attributes[key]=value;}};
    el.classList={add:name=>el.classes.add(name),remove:name=>el.classes.delete(name)};
    return el;
  };
  const get=id=>{if(!nodes.has(id))nodes.set(id,make(id));return nodes.get(id);};
  get('jobs-tray').hidden=true;
  get('jobs-tray').children=['jobs-tray-running','jobs-tray-notes','jobs-tray-recent'].map(get);
  const doc={activeElement:null,getElementById:get,createElement:make,addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)};
  const page=vm.createContext({window:{sessionStorage:session,loadSection:section=>opened.push(section)},Date,Math,Number,JSON,
    document:doc,
    setTimeout:(callback,delay)=>{timers.set(++timerId,{callback,delay});return timerId;},clearTimeout:id=>timers.delete(id),
    fetchJson:async path=>{paths.push(path);return {items:activity};},
  });
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/workspace-status.js','utf8'),page);
  const flat=el=>[el,...el.children.flatMap(child=>child.children?flat(child):[])];
  const rows=id=>get(id).children.filter(child=>child.className==='job');
  return {page,get,timers,listeners,paths,opened,rows,doc,setItems:items=>activity=items,
    texts:id=>flat(get(id)).map(el=>el.textContent).filter(Boolean),
    button:(row,cls)=>flat(row).find(el=>el.className===cls),
    transition:state=>{activity=[{...activity[0],state}];},
    // Runs only the activity poll, so a pending bar notice stays.
    poll:async()=>{for(const [id,timer] of [...timers])if(timer.callback.name!=='endFlash'){timers.delete(id);await timer.callback();}},
    start:async()=>{page.window.workspaceStatus.start();await new Promise(resolve=>setImmediate(resolve));}};
}

test('tray opens from the jobs summary with running jobs and progress, and closes on Esc and outside click', async()=>{
  const ui=trayPage();await ui.start();
  assert.equal(ui.get('jobs-tray').hidden,true);
  ui.get('statusbar-jobs').onclick();
  assert.equal(ui.get('jobs-tray').hidden,false);
  assert.equal(ui.get('statusbar-jobs').attributes['aria-expanded'],'true');
  assert.equal(ui.rows('jobs-tray-running')[0].children[0].focused,true,'focus moves into the tray');
  const [job]=ui.rows('jobs-tray-running');
  assert.ok(ui.texts('jobs-tray-running').includes('Fixture training'));
  assert.ok(ui.texts('jobs-tray-running').includes('40%'));
  assert.equal(ui.button(job,'job-bar').firstChild.style.width,'40%');
  assert.ok(ui.texts('jobs-tray-notes').includes('No notifications yet.'));
  ui.listeners.get('keydown')({key:'Escape'});
  assert.equal(ui.get('jobs-tray').hidden,true);
  assert.equal(ui.get('statusbar-jobs').focused,true);
  ui.get('statusbar-jobs').onclick();ui.listeners.get('pointerdown')({target:{}});
  assert.equal(ui.get('jobs-tray').hidden,true);
  ui.get('statusbar-jobs').onclick();ui.listeners.get('pointerdown')({target:ui.get('jobs-tray')});
  assert.equal(ui.get('jobs-tray').hidden,false);
  ui.get('statusbar-jobs').onclick();
  assert.equal(ui.get('jobs-tray').hidden,true);
});

test('a finished job gets an unread badge and a short notice in the bar; unread survives a reload', async()=>{
  const session=storage(), first=trayPage(session);await first.start();
  first.transition('failed');await first.poll();
  assert.equal(first.get('statusbar-unread').textContent,'1');
  assert.equal(first.get('statusbar-unread').hidden,false);
  assert.match(first.get('statusbar-jobs').attributes['aria-label'],/1 unread/);
  assert.ok(first.get('statusbar-jobs').classes.has('is-flash'));
  assert.equal(first.get('statusbar-jobs-live').textContent,'Fixture training: Failed');
  const flash=[...first.timers.values()].find(timer=>timer.callback.name==='endFlash');
  assert.equal(flash.delay,5000);flash.callback();
  assert.equal(first.get('statusbar-jobs').classes.has('is-flash'),false);
  assert.equal(first.get('statusbar-unread').textContent,'1');
  const reloaded=trayPage(session);reloaded.transition('failed');await reloaded.start();
  assert.equal(reloaded.get('statusbar-unread').textContent,'1');
  assert.equal(reloaded.get('statusbar-jobs').classes.has('is-flash'),false);
  reloaded.get('statusbar-jobs').onclick();
  const [note]=reloaded.rows('jobs-tray-notes');
  assert.ok(reloaded.texts('jobs-tray-notes').includes('Failed'));
  assert.ok(reloaded.button(note,'job-unread'),'unread dot while the tray is open');
  reloaded.get('statusbar-jobs').onclick();
  assert.equal(reloaded.get('statusbar-unread').hidden,true);
  const readAgain=trayPage(session);readAgain.transition('failed');await readAgain.start();
  assert.equal(readAgain.get('statusbar-unread').hidden,true);
});

test('a notification links to its job, can be dismissed alone, and Clear all empties the list', async()=>{
  const ui=trayPage();await ui.start();
  ui.setItems([{id:'a',kind:'download',state:'running',section:'models',label:'FLUX.1 dev',created_at:1},
    {id:'dataset:'+'b'.repeat(32),kind:'dataset',job_id:'b'.repeat(32),state:'running',section:'datasets',label:'robot',created_at:1}]);
  await ui.poll();
  ui.setItems([{id:'a',kind:'download',state:'succeeded',section:'models',label:'FLUX.1 dev',created_at:1},
    {id:'dataset:'+'b'.repeat(32),kind:'dataset',job_id:'b'.repeat(32),state:'review',section:'datasets',label:'robot',created_at:1}]);
  await ui.poll();
  assert.equal(ui.get('statusbar-unread').textContent,'2');
  ui.get('statusbar-jobs').onclick();
  let notes=ui.rows('jobs-tray-notes');
  assert.equal(notes.length,2);
  assert.equal(ui.get('jobs-tray-clear').hidden,false);
  ui.button(notes[0],'job-open').onclick();
  assert.deepEqual(ui.opened,['datasets']);
  assert.equal(ui.page.window.pendingDatasetJob,'b'.repeat(32));
  assert.equal(ui.get('jobs-tray').hidden,true);
  ui.get('statusbar-jobs').onclick();
  notes=ui.rows('jobs-tray-notes');
  ui.button(notes[0],'job-dismiss').onclick();
  assert.equal(ui.rows('jobs-tray-notes').length,1);
  ui.button(ui.rows('jobs-tray-notes')[0],'job-open').onclick();
  assert.deepEqual(ui.opened,['datasets','models']);
  assert.equal(ui.page.window.pendingModelDownloads,true);
  ui.get('statusbar-jobs').onclick();ui.get('jobs-tray-clear').onclick();
  assert.equal(ui.rows('jobs-tray-notes').length,0);
  assert.equal(ui.get('jobs-tray-clear').hidden,true);
  assert.equal(ui.get('statusbar-unread').hidden,true);
});

test('a dataset build of a LoRA opens its Dataset stage; one without a LoRA opens Datasets', async()=>{
  const ui=trayPage();await ui.start();
  const lora='c'.repeat(32), hashes=[];
  ui.page.window.lorasOpen=hash=>hashes.push(hash);
  const items=state=>[{id:'dataset:'+'a'.repeat(32),job_id:'a'.repeat(32),lora_id:lora,section:'loras',label:'lora-build'},
    {id:'dataset:'+'b'.repeat(32),job_id:'b'.repeat(32),section:'datasets',label:'plain-build'},
    {id:'dataset:'+'d'.repeat(32),job_id:'d'.repeat(32),lora_id:'../x',section:'loras',label:'bad-build'},
    {id:'dataset:'+'e'.repeat(32),job_id:'e'.repeat(32),section:'datasets',dataset:'1_page build',label:'page-build'}]
    .map(i=>({...i,kind:'dataset',created_at:1,state}));
  ui.setItems(items('running'));await ui.poll();
  ui.setItems(items('review'));await ui.poll();
  const open=label=>{
    ui.get('statusbar-jobs').onclick();
    const row=ui.rows('jobs-tray-notes').find(r=>ui.texts('jobs-tray-notes').includes(label)&&r.children.length&&JSON.stringify(r.children.map(function t(c){return [c.textContent,(c.children||[]).map(t)];})).includes(label));
    ui.button(row,'job-open').onclick();
  };
  open('lora-build');
  assert.deepEqual(hashes,['#loras/'+lora+'/dataset']);
  assert.deepEqual(ui.opened,[]);
  open('plain-build');
  assert.deepEqual(ui.opened,['datasets']);
  open('bad-build');
  assert.deepEqual(hashes.length,1);
  assert.deepEqual(ui.opened,['datasets']);
  // A build that fills a dataset with no LoRA opens that dataset's page.
  const pages=[];ui.page.window.datasetsOpen=hash=>pages.push(hash);
  open('page-build');
  assert.deepEqual(pages,['#datasets/1_page%20build']);
  assert.deepEqual(ui.opened,['datasets']);
});

test('a running image shows its step, a waiting run its reason, and the row opens Generate', async()=>{
  const ui=trayPage();await ui.start();
  ui.setItems([{id:'generate:'+'c'.repeat(32),kind:'generate',job_id:'c'.repeat(32),state:'running',section:'generate',
      label:'Image · RealVisXL v5',created_at:1,progress:30,detail:'Step 9 of 30'},
    {id:'training:x',kind:'training',run_id:'d'.repeat(32),state:'queued',section:'trainpilot',label:'robot',created_at:1,
      progress:null,detail:'Waiting: ComfyUI is making images. Training starts when its queue is empty.'}]);
  await ui.poll();ui.get('statusbar-jobs').onclick();
  const texts=ui.texts('jobs-tray-running');
  assert.ok(texts.includes('Running · Step 9 of 30'));
  assert.ok(texts.includes('Queued · Waiting: ComfyUI is making images. Training starts when its queue is empty.'));
  ui.button(ui.rows('jobs-tray-running')[0],'job-open').onclick();
  assert.deepEqual(ui.opened,['generate']);
  assert.equal(ui.page.window.pendingGenerateJob,'c'.repeat(32));
  assert.equal(ui.page.window.pendingDatasetJob,undefined);
});

test('a guided training row opens the page of its LoRA; the old TrainPilot row keeps the classic page', async()=>{
  const ui=trayPage();await ui.start();
  const trained=[];ui.page.window.lorasTrain=arg=>trained.push(arg);
  ui.setItems([{id:'training:'+'d'.repeat(32),kind:'training',run_id:'d'.repeat(32),state:'running',section:'trainpilot',label:'robot',created_at:2,progress:10},
    {id:'legacy:1',kind:'training',state:'running',section:'trainpilot',label:'Legacy TrainPilot',created_at:1,progress:5}]);
  await ui.poll();ui.get('statusbar-jobs').onclick();
  ui.button(ui.rows('jobs-tray-running')[0],'job-open').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(trained)),[{runId:'d'.repeat(32)}]);
  assert.deepEqual(ui.opened,[]);
  assert.equal(ui.page.window.pendingTrainingRun,undefined);
  ui.get('statusbar-jobs').onclick();
  ui.button(ui.rows('jobs-tray-running')[1],'job-open').onclick();
  assert.deepEqual(ui.opened,['trainpilot']);
  assert.equal(trained.length,1);
});

test('open tray takes new notices without a flash; stop hides the tray and clears timers and listeners', async()=>{
  const ui=trayPage();await ui.start();ui.get('statusbar-jobs').onclick();
  ui.transition('succeeded');await ui.poll();
  assert.equal(ui.get('statusbar-jobs').classes.has('is-flash'),false);
  assert.ok(ui.texts('jobs-tray-notes').includes('Completed'));
  ui.page.window.workspaceStatus.stop();
  assert.equal(ui.get('jobs-tray').hidden,true);
  assert.equal(ui.timers.size,0);assert.equal(ui.listeners.size,0);
});

test('a tray refresh keeps keyboard focus on the same job and action, with a fallback when the row goes', async()=>{
  const ui=trayPage();await ui.start();
  const job=(id,state,progress)=>({id,kind:'download',state,section:'models',label:'Model '+id,created_at:1,progress});
  ui.setItems([job('a','running',10),job('b','running',20),job('c','running',30)]);await ui.poll();
  ui.setItems([job('a','running',10),job('b','succeeded'),job('c','failed')]);await ui.poll();
  ui.get('statusbar-jobs').onclick();
  const running=ui.button(ui.rows('jobs-tray-running')[0],'job-open');running.focus();
  ui.setItems([job('a','running',55),job('b','succeeded'),job('c','failed')]);await ui.poll();
  const [refreshed]=ui.rows('jobs-tray-running');
  assert.notEqual(ui.button(refreshed,'job-open'),running,'the progress change rebuilt the row');
  assert.ok(ui.texts('jobs-tray-running').includes('55%'));
  assert.equal(ui.doc.activeElement,ui.button(refreshed,'job-open'),'focus stays on the running job');
  const [,second]=ui.rows('jobs-tray-notes');
  assert.match(ui.button(second,'job-dismiss').attributes['aria-label'],/Model b/);
  ui.button(second,'job-dismiss').focus();
  const realNow=Date.now;ui.page.Date.now=()=>realNow()+60000;
  try{await ui.poll();}finally{ui.page.Date.now=realNow;}
  assert.equal(ui.doc.activeElement,ui.button(ui.rows('jobs-tray-notes')[1],'job-dismiss'),'a minute boundary keeps the dismiss focus');
  ui.button(ui.rows('jobs-tray-notes')[0],'job-dismiss').focus();ui.doc.activeElement.onclick();
  assert.equal(ui.rows('jobs-tray-notes').length,1);
  assert.match(ui.doc.activeElement.attributes['aria-label'],/Dismiss Model b/,'focus moves to the next dismiss button');
  ui.setItems([job('a','succeeded'),job('b','succeeded'),job('c','failed')]);ui.button(ui.rows('jobs-tray-running')[0],'job-open').focus();
  await ui.poll();
  assert.equal(ui.doc.activeElement.className,'job-open');
  assert.match(ui.doc.activeElement.attributes['aria-label'],/Model a, Completed/,'a finished job keeps focus in its notification');
});

test('notification history is bounded, keeps one row per job and ignores corrupt stored entries',()=>{
  const session=storage();session.setItem('lora-pilot.activity.v1',JSON.stringify({notifications:[null,{},'bad']}));
  const tracker=context.createActivityTracker(session,()=>2000);
  assert.equal(tracker.notifications.length,0);
  tracker.update(Array.from({length:30},(_,i)=>({...item('failed',String(i)),label:'Model '+i,created_at:3})));
  assert.equal(tracker.notifications.length,20);
  tracker.update([{...item('running','29'),label:'Model 29'}]);tracker.update([{...item('succeeded','29'),label:'Model 29'}]);
  assert.equal(tracker.notifications.filter(notice=>notice.id==='29').length,1);
  tracker.markRead();
  assert.ok(tracker.notifications.every(notice=>!notice.unread));
  tracker.dismiss('29');assert.equal(tracker.notifications.length,19);
  tracker.dismiss();assert.equal(tracker.notifications.length,0);
});

test('turning off job notices stops the bar flash but keeps the unread count', async()=>{
  const ui=trayPage();
  ui.page.window.controlPilotSettings={notifications_bubble:false};
  await ui.start();
  ui.transition('failed');await ui.poll();
  assert.equal(ui.get('statusbar-jobs').classes.has('is-flash'),false);
  assert.equal(ui.get('statusbar-unread').textContent,'1');
});

test('tray times read as minutes, hours and days',()=>{
  assert.equal(context.formatAgo(1000,20000),'just now');
  assert.equal(context.formatAgo(0,12*60000),'12 min ago');
  assert.equal(context.formatAgo(0,3*3600000),'3 h ago');
  assert.equal(context.formatAgo(0,50*3600000),'2 d ago');
});

test('guided drafts retain each newly supported model family', () => {
  const draft = context.createTrainingDraft(storage());
  for (const family of ['sd15', 'sd35_medium', 'sd35_large', 'anima', 'lumina2', 'hunyuan_image21']) {
    draft.save({family, profile:'regular', dataset_name:'1_sample', output_name:'portrait'});
    assert.equal(draft.read().family, family);
  }
});


test('base model choices survive drafts without accepting paths or unrelated fields', () => {
  const store = storage(), draft = context.createTrainingDraft(store);
  const spec = {family:'sdxl', profile:'regular', dataset_name:'portraits', output_name:'Portrait'};
  draft.save({...spec, base_model:'realvisxl-v5'});
  assert.equal(context.createTrainingDraft(store).read().base_model, 'realvisxl-v5');
  draft.save({...spec, base_model:'/outside/model.safetensors'});
  assert.equal(draft.read().base_model, '');
  draft.save(spec);
  assert.equal(draft.read().base_model, '');
});

function statusBarPage(responses) {
  const nodes=new Map(), timers=[];
  const get=id=>{
    if(!nodes.has(id)){const meter={style:{}};nodes.set(id,{hidden:false,textContent:'',title:'',style:{},classes:new Set(),
      classList:{toggle(name,on){on?this.owner.classes.add(name):this.owner.classes.delete(name);}},querySelector:()=>meter,meter});
      nodes.get(id).classList.owner=nodes.get(id);}
    return nodes.get(id);
  };
  const page=vm.createContext({window:{},document:{getElementById:get,hidden:false},Date,Math,Number,
    setTimeout:fn=>timers.push(fn),clearTimeout(){},fetchJson:async path=>{if(responses[path] instanceof Error)throw responses[path];return responses[path];}});
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/status-bar.js','utf8'),page);
  return {bar:page.window.statusBar,get,timers,page};
}

test('status bar shows uptime with spend, GPU use and free disk from existing APIs', async()=>{
  const gb=1024**3, ui=statusBarPage({
    '/api/runpod/status':{enabled:true,available:true,session_estimate_usd:1.184},
    '/api/telemetry':{uptime_seconds:9240,gpus:[{name:'RTX 3090',util:96.4}],disks:[{total:500*gb,free:198*gb},{total:400*gb,free:20*gb}]}});
  ui.bar.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.get('statusbar-up-value').textContent,'2 h 34 min');
  assert.equal(ui.get('statusbar-cost').hidden,false);
  assert.equal(ui.get('statusbar-cost-value').textContent,'$1.18');
  assert.equal(ui.get('statusbar-gpu-value').textContent,'96%');
  assert.equal(ui.get('statusbar-gpu').meter.style.width,'96%');
  assert.equal(ui.get('statusbar-disk-value').textContent,'20.0 / 400 GB');
  assert.ok(ui.get('statusbar-disk').classes.has('is-low'));
  assert.equal(ui.timers.length,1);
});

test('status bar hides spend outside RunPod and the GPU without one', async()=>{
  const ui=statusBarPage({'/api/runpod/status':{enabled:false},'/api/telemetry':{uptime_seconds:59,gpus:[{name:'GPU',util:null}],disks:[{total:1024,free:null}]}});
  ui.bar.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.get('statusbar-up-value').textContent,'0 min');
  assert.equal(ui.get('statusbar-cost').hidden,true);
  assert.equal(ui.get('statusbar-gpu').hidden,true);
  assert.equal(ui.get('statusbar-disk').hidden,true);
});

test('status bar shows used of total when only a RunPod network volume size is known', async()=>{
  const gb=1024**3, ui=statusBarPage({'/api/runpod/status':{enabled:true},'/api/telemetry':{uptime_seconds:59,gpus:[],disks:[{total:100*gb,used:25*gb,free:null,capacity_source:'runpod'}]}});
  ui.bar.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.get('statusbar-disk').hidden,false);
  assert.equal(ui.get('statusbar-disk-value').textContent,'25.0 / 100 GB used');
});

test('status bar marks configured-capacity free space as estimated', async()=>{
  const gb=1024**3, ui=statusBarPage({'/api/runpod/status':{enabled:false},
    '/api/telemetry':{uptime_seconds:60,gpus:[],disks:[{total:50*gb,free:30*gb},{total:200*gb,free:150*gb,used:50*gb,capacity_source:'configured',estimated:true}]}});
  ui.bar.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.get('statusbar-disk').hidden,false);
  assert.equal(ui.get('statusbar-disk-value').textContent,'~150 / 200 GB');
  assert.match(ui.get('statusbar-disk').title,/Estimated free space/);
});

test('status bar marks a RunPod pod volume estimate the same way', async()=>{
  const gb=1024**3, ui=statusBarPage({'/api/runpod/status':{enabled:true},
    '/api/telemetry':{uptime_seconds:60,gpus:[],disks:[{total:100*gb,used:40*gb,free:60*gb,capacity_source:'runpod',estimated:true}]}});
  ui.bar.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.get('statusbar-disk-value').textContent,'~60.0 / 100 GB');
});

test('status bar marks readings stale after a failed poll and restores them on recovery', async()=>{
  const gb=1024**3, responses={'/api/runpod/status':{enabled:true,available:true,session_estimate_usd:2},
    '/api/telemetry':{uptime_seconds:600,gpus:[{name:'GPU',util:40}],disks:[{total:100*gb,free:60*gb}]}};
  const ui=statusBarPage(responses), tick=()=>new Promise(resolve=>setImmediate(resolve));
  ui.bar.start();await tick();
  assert.equal(ui.get('statusbar-stale').hidden,true);
  assert.equal(ui.get('statusbar-readiness').classes.has('is-stale'),false);
  responses['/api/telemetry']=new Error('offline');
  ui.timers.shift()();await tick();
  assert.equal(ui.get('statusbar-stale').hidden,false);
  assert.ok(ui.get('statusbar-readiness').classes.has('is-stale'));
  assert.equal(ui.get('statusbar-gpu-value').textContent,'40%');
  responses['/api/telemetry']={uptime_seconds:615,gpus:[{name:'GPU',util:85}],disks:[{total:100*gb,free:55*gb}]};
  ui.timers.shift()();await tick();
  assert.equal(ui.get('statusbar-stale').hidden,true);
  assert.equal(ui.get('statusbar-readiness').classes.has('is-stale'),false);
  assert.equal(ui.get('statusbar-gpu-value').textContent,'85%');
  assert.equal(ui.get('statusbar-disk-value').textContent,'55.0 / 100 GB');
});

test('status bar summarises active jobs from the activity feed', ()=>{
  const ui=statusBarPage({});
  ui.bar.setJobs([]);
  assert.equal(ui.get('statusbar-jobs-label').textContent,'No jobs running');
  assert.equal(ui.get('statusbar-jobs-bar').hidden,true);
  ui.bar.setJobs([{label:'Maya portrait',state:'running',progress:68}]);
  assert.equal(ui.get('statusbar-jobs-label').textContent,'Maya portrait');
  assert.equal(ui.get('statusbar-jobs-pct').textContent,'68%');
  assert.ok(ui.get('statusbar-jobs').classes.has('is-busy'));
  ui.bar.setJobs([{label:'Queued run',state:'queued'},{label:'Model download',state:'running',progress:10}]);
  assert.equal(ui.get('statusbar-jobs-label').textContent,'2 jobs · Model download');
  assert.equal(ui.get('statusbar-jobs-bar').hidden,true);
  ui.bar.setJobs([],'Activity unavailable · retrying');
  assert.equal(ui.get('statusbar-jobs-label').textContent,'Activity unavailable · retrying');
});

test('local jobs show in the tray feed and end without a server call', () => {
  const els = new Map();
  const el = id => { if (!els.has(id)) els.set(id, {hidden:true, textContent:'', setAttribute(){}, classList:{add(){}, remove(){}}, replaceChildren(){}, append(){}}); return els.get(id); };
  const seen = [];
  const ctx = vm.createContext({window:{statusBar:{setJobs:items=>seen.push(items)}, sessionStorage:storage(), dispatchEvent(){}}, document:{getElementById:el, addEventListener(){}, removeEventListener(){}},
    CustomEvent:class{}, fetchJson:async()=>({items:[]}), Set, Map, Date, JSON, Math, Number, Array, setTimeout(){return 0;}, clearTimeout(){}});
  vm.runInContext(fs.readFileSync('apps/Portal/static/js/workspace-status.js','utf8'), ctx);
  ctx.window.workspaceStatus.start();
  const status = ctx.window.workspaceStatus;
  status.setLocal({id:'tagpilot:a', kind:'dataset', label:'Captions · a', state:'running', progress:10});
  assert.equal(seen.at(-1).length, 1);
  assert.equal(seen.at(-1)[0].label, 'Captions · a');
  status.setLocal({id:'tagpilot:a', kind:'dataset', label:'Captions · a', state:'succeeded', progress:100});
  assert.equal(seen.at(-1).length, 0);
  status.stop();
});
