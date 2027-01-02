const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`apps/Portal/static/js/${name}.js`, 'utf8');
function extract(name, start, end) {
  const text=read(name), a=text.indexOf(start), b=text.indexOf(end,a+start.length);
  assert.ok(a>=0 && b>a); return text.slice(a,b);
}
function lifecycle(page) {
  Object.assign(page, {AbortController, DOMException});
  page.window.fetchJson = page.fetchJson;
  vm.runInContext(read('screen-lifecycle'), page);
}
function dom() {
  const nodes=new Map();
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,{id,value:'',checked:false,disabled:false,dataset:{},handlers:{},textContent:'',
      addEventListener(event,handler){this.handlers[event]=handler;},setAttribute(){},focus(){},select(){},
      classList:{add(){},remove(){},toggle(){}},querySelectorAll:()=>[]});
    return nodes.get(id);
  };
  return {node,document:{getElementById:node,querySelector:()=>null,querySelectorAll:selector=>selector.includes('settings-mcp-')
    ? [...fs.readFileSync('apps/Portal/static/views/settings.html','utf8').matchAll(/id="(settings-mcp-[^"]+)"/g)].map(match=>node(match[1])) : []}};
}

test('the latest navigation wins even when older fetches finish later',async()=>{
  const pending={},links=['models','datasets'].map(name=>({name,classList:{remove(){},add(){page.highlight=name;}},removeAttribute(){},setAttribute(){}}));
  const page=vm.createContext({activeScreen:null,controlPilotUnlocked:true,contentEl:{innerHTML:'',querySelectorAll:()=>[]},currentSection:'dashboard',viewCache:{},
    viewMap:{models:{view:'models',init(){}},datasets:{view:'datasets',init(){}}},window:{stopDashboard(){},scrollTo(){}},
    document:{querySelectorAll:()=>links,querySelector:s=>links.find(l=>s.includes(l.name))},location:{hash:'#dashboard'},
    history:{replaceState(a,b,hash){page.hash=hash;page.location.hash=hash;},pushState(a,b,hash){page.pushed.push(hash);page.location.hash=hash;}},pushed:[],
    setCopilotSectionVisibility(){},closeSidebar(){},fetch:path=>new Promise(resolve=>pending[path]=resolve)});
  lifecycle(page);
  vm.runInContext(extract('main','const sections','\n'),page);
  vm.runInContext(extract('main','function sectionOfHash','\n}\n')+'\n}',page);
  vm.runInContext(extract('main','async function loadSection(section, {checked = false} = {}) {','\nfunction setCopilotSectionVisibility'),page);
  const first=page.loadSection('models'),last=page.loadSection('datasets');
  pending.datasets({ok:true,text:async()=>'DATASETS'});await last;
  pending.models({ok:true,text:async()=>'MODELS'});await first;
  assert.equal(page.contentEl.innerHTML,'DATASETS');assert.equal(page.hash,'#datasets');assert.equal(page.highlight,'datasets');
  // Each move adds one history entry, so Back returns through models to the dashboard.
  assert.deepEqual(page.pushed,['#models','#datasets']);
});

test('a route for a section the user left before it loaded does not open later',async()=>{
  const page=vm.createContext({activeScreen:null,controlPilotUnlocked:true,contentEl:{innerHTML:'',querySelectorAll:()=>[]},currentSection:'dashboard',viewCache:{},
    viewMap:{settings:{view:'settings',init(){}},loras:{view:'loras',init(){}},datasets:{view:'datasets',init(){}},models:{view:'models',init(){}}},
    window:{scrollTo(){}},document:{querySelectorAll:()=>[],querySelector:()=>null},location:{hash:'#dashboard'},
    history:{replaceState(a,b,hash){page.location.hash=hash;},pushState(a,b,hash){page.location.hash=hash;}},
    setCopilotSectionVisibility(){},closeSidebar(){},fetch:()=>new Promise(()=>{})});
  lifecycle(page);
  vm.runInContext(extract('main','const sections','\n'),page);
  vm.runInContext(extract('main','function sectionOfHash','\n}\n')+'\n}',page);
  vm.runInContext(extract('main','async function loadSection(section, {checked = false} = {}) {','\nfunction setCopilotSectionVisibility'),page);
  page.window.pendingSettingsTab='storage';page.window.pendingLorasRoute='#loras/abc/train';page.window.pendingDatasetsRoute='#datasets/1_robot';
  page.loadSection('models');
  assert.equal(page.window.pendingSettingsTab,null);assert.equal(page.window.pendingLorasRoute,null);assert.equal(page.window.pendingDatasetsRoute,null);
  page.window.pendingLorasRoute='#loras/abc/train';page.loadSection('loras');
  assert.equal(page.window.pendingLorasRoute,'#loras/abc/train');
});

test('an empty first hash is replaced, not kept as a Back stop',async()=>{
  const calls=[];
  const page=vm.createContext({activeScreen:null,controlPilotUnlocked:true,contentEl:{innerHTML:'',querySelectorAll:()=>[]},currentSection:'dashboard',viewCache:{},
    viewMap:{models:{view:'models',init(){}}},window:{scrollTo(){}},document:{querySelectorAll:()=>[],querySelector:()=>null},location:{hash:''},
    history:{replaceState(a,b,hash){calls.push(['replace',hash]);},pushState(a,b,hash){calls.push(['push',hash]);}},
    setCopilotSectionVisibility(){},closeSidebar(){},fetch:()=>new Promise(()=>{})});
  lifecycle(page);
  vm.runInContext(extract('main','const sections','\n'),page);
  vm.runInContext(extract('main','function sectionOfHash','\n}\n')+'\n}',page);
  vm.runInContext(extract('main','async function loadSection(section, {checked = false} = {}) {','\nfunction setCopilotSectionVisibility'),page);
  page.loadSection('models');
  assert.deepEqual(calls,[['replace','#models']]);
});

test('login loads saved settings before unlocking and opening a screen',async()=>{
  const calls=[];const page=vm.createContext({authPassword:{value:'fixture'},authLoginBtn:{},authStatus:{},currentSection:null,initialSection:'dashboard',controlPilotUnlocked:false,
    fetchJson:async()=>{calls.push('login');return{};},setAuthGateVisible:()=>calls.push('unlock'),initShutdownNotice(){},showDamagedSettings:async()=>false,loadSection:()=>calls.push('screen'),
    window:{workspaceStatus:{start(){}},statusBar:{start(){}},refreshControlPilotSettings:async()=>calls.push('settings')}});
  const body=extract('main','  authLoginBtn.addEventListener("click", async () => {','\n  });').replace('  authLoginBtn.addEventListener("click", async () => {','async function loginProbe(){')+'\n}';
  vm.runInContext(body,page);await page.loginProbe();assert.deepEqual(calls,['login','settings','unlock','screen']);
  page.window.refreshControlPilotSettings=async()=>{throw Error('Settings unavailable');};calls.length=0;
  await page.loginProbe();assert.deepEqual(calls,['login']);assert.match(page.authStatus.textContent,/Settings unavailable/);
  // A damaged settings file: the gate shows the repair message, not the raw login error.
  page.fetchJson=async()=>{throw Error('{"detail":"damaged"}');};page.showDamagedSettings=async()=>true;page.authStatus.textContent='';
  await page.loginProbe();assert.equal(page.authStatus.textContent,'Unlocking...');
});

test('the lock gate shows a damaged settings file without the password form',async()=>{
  const classes=new Set(),hint={textContent:''},status={textContent:''};
  const page=vm.createContext({controlPilotUnlocked:false,authGate:{classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name)},setAttribute(){}},authHint:hint,authStatus:status,
    authPassword:{focus(){},value:''},fetchJson:async url=>url==='/api/settings/auth/status'?{enabled:true,authenticated:false,settings_damaged:'Delete the file.'}:{}});
  vm.runInContext(extract('main','function setAuthGateVisible','\n}\n')+'\n}\n'+extract('main','async function showDamagedSettings','\n}\n')+'\n}',page);
  assert.equal(await page.showDamagedSettings(),true);
  assert.ok(classes.has('show')&&classes.has('damaged'));assert.equal(hint.textContent,'Delete the file.');
  page.setAuthGateVisible(true,'ControlPilot password required');
  assert.ok(!classes.has('damaged'));assert.equal(hint.textContent,'Enter the ControlPilot password to continue.');
});

test('a late damaged answer must not lock the page again after a good login',async()=>{
  const classes=new Set(),answers=[];
  const page=vm.createContext({controlPilotUnlocked:true,activeScreen:null,currentSection:'dashboard',initialSection:'dashboard',initShutdownNotice(){},loadSection(){},
    authGate:{classList:{toggle:(n,on)=>on?classes.add(n):classes.delete(n)},setAttribute(){}},authHint:{},authStatus:{},authPassword:{focus(){},value:'pw'},authLoginBtn:{},
    window:{workspaceStatus:{start(){},stop(){}},statusBar:{start(){},stop(){}},refreshControlPilotSettings:async()=>{}},
    fetchJson:url=>url.endsWith('/status')?new Promise(r=>answers.push(r)):Promise.resolve({})});
  vm.runInContext(extract('main','function setAuthGateVisible','\n}\n')+'\n}\n'+extract('main','window.showControlPilotLogin','\n};\n')+'\n};\n'+extract('main','async function showDamagedSettings','\n}\n')+'\n}\n'+
    extract('main','  authLoginBtn.addEventListener("click", async () => {','\n  });').replace('  authLoginBtn.addEventListener("click", async () => {','async function login(){')+'\n}',page);
  page.window.showControlPilotLogin();          // a 401; its status request is slow
  await page.login();                            // file is fine again: the user signs in
  assert.ok(!classes.has('show'));assert.equal(page.controlPilotUnlocked,true);
  answers[0]({settings_damaged:'Delete the file.'});await new Promise(r=>setImmediate(r));
  assert.ok(!classes.has('show'),'gate is shown again over an unlocked page: '+[...classes]);
});

test('an older damaged answer after a newer good one must leave the password form',async()=>{
  const c=new Set(),q=[];const page=vm.createContext({controlPilotUnlocked:true,activeScreen:null,authGate:{classList:{toggle:(n,on)=>on?c.add(n):c.delete(n)},setAttribute(){}},authHint:{},authStatus:{},authPassword:{focus(){}},window:{workspaceStatus:{stop(){}},statusBar:{stop(){}}},fetchJson:()=>new Promise(r=>q.push(r))});
  vm.runInContext(extract('main','function setAuthGateVisible','\n}\n')+'\n}\n'+extract('main','window.showControlPilotLogin','\n};\n')+'\n};\n'+extract('main','async function showDamagedSettings','\n}\n')+'\n}',page);
  page.window.showControlPilotLogin();page.window.showControlPilotLogin();
  q[1]({settings_damaged:null});await new Promise(setImmediate);q[0]({settings_damaged:'Delete'});await new Promise(setImmediate);
  assert.deepEqual([...c],['show']);});

test('saving a credential or shutdown defaults preserves edits in other settings groups',async()=>{
  const {node,document}=dom();const themes=[{value:'dark',checked:false,addEventListener(){}},{value:'light',checked:true,addEventListener(){}}];const query=document.querySelectorAll;document.querySelectorAll=s=>s.includes('settings-theme')?themes:query(s);
  const page=vm.createContext({window:{refreshControlPilotSettings(){throw Error('Must not reset appearance');}},document,URL,location:{origin:'http://localhost'},
    fetchJson:async path=>path==='/api/settings'?{theme:'light',shutdown_default_hours:0,comfy_access:{}}:{set:true}});
  lifecycle(page);
  vm.runInContext(read('settings'),page);await page.window.initSettings();
  themes[0].checked=true;themes[1].checked=false;node('settings-shutdown-hours').value='6';node('settings-copilot-token').value='unfinished';node('settings-hf-token').value='fixture';
  await node('settings-hf-save').handlers.click();assert.equal(node('settings-hf-token').value,'');
  assert.equal(node('settings-copilot-token').value,'unfinished');assert.equal(node('settings-shutdown-hours').value,'6');assert.equal(themes[0].checked,true);
  await node('settings-shutdown-save').handlers.click();assert.equal(themes[0].checked,true);assert.equal(node('settings-copilot-token').value,'unfinished');
});

function advancedPage() {
  const {node,document}=dom(),requests=[];let finish;
  const page=vm.createContext({window:{},document,localStorage:{setItem(){}},setTimeout:()=>1,clearTimeout(){},
    refreshDpipeTensorBoardStatus:async()=>{},confirm:()=>false,fetchJson:async(path,options)=>{
      requests.push([path,JSON.parse(options.body)]);
      if(path.endsWith('validate'))return new Promise(resolve=>finish=resolve);
      return{};
    }});
  lifecycle(page);
  vm.runInContext(read('dpipe'),page);
  vm.runInContext('dpScreen = window.createScreenLifecycle()', page);
  return {page,node,requests,finish:()=>finish({missing:[]})};
}
test('advanced training submits a single captured configuration and suppresses duplicate starts',async()=>{
  const {page,node,requests,finish}=advancedPage();node('dp-dataset').value='dataset-A';node('dp-transformer').value='model-A';
  const started=page.window.startDpipe();assert.equal(node('dp-start').disabled,true);
  node('dp-dataset').value='dataset-B';node('dp-transformer').value='model-B';await page.window.startDpipe();finish();await started;
  assert.equal(requests.length,2);assert.equal(requests[1][1].dataset_path,'dataset-A');assert.equal(requests[1][1].transformer_path,'model-A');assert.equal(node('dp-start').disabled,false);
});
test('leaving advanced training during validation prevents a later launch',async()=>{
  const {page,requests,finish}=advancedPage();const started=page.window.startDpipe();page.window.stopDpipeLog();finish();await started;assert.equal(requests.length,1);
});
test('advanced training renders running and terminal state with matching actions',()=>{
  const {page,node}=advancedPage();page.renderDpipeState({state:'running'});assert.equal(node('dp-start').disabled,true);assert.equal(node('dp-stop').disabled,false);
  page.renderDpipeState({state:'failed'});assert.match(node('dp-status').textContent,/failed/);assert.equal(node('dp-start').disabled,false);assert.equal(node('dp-stop').disabled,true);
  page.renderDpipeState({state:'succeeded'});assert.match(node('dp-status').textContent,/completed/);
});

test('lost download jobs fail with recovery guidance instead of polling forever',async()=>{
  const page=vm.createContext({window:{addEventListener(){}},document:{},confirm:()=>true,alert(){},setTimeout,clearTimeout,DOMException,
    fetchJson:async path=>path.endsWith('preflight')?{missing:[{model_name:'fixture'}]}:{state:'idle'}});
  lifecycle(page);
  vm.runInContext(read('trainpilot'),page);
  vm.runInContext('tpScreen = window.createScreenLifecycle()', page);page.setModelDownloadUI=()=>{};
  await assert.rejects(page.ensureTrainpilotModelsPresent({},new AbortController().signal),/Download status was lost/);
});
test('cancelling training preparation interrupts the polling delay',async()=>{
  const page=vm.createContext({window:{addEventListener(){}},document:{},setTimeout,clearTimeout,DOMException});vm.runInContext(read('trainpilot'),page);
  const controller=new AbortController(),waiting=page.waitForModelPoll(30000,controller.signal);controller.abort();await assert.rejects(waiting,{name:'AbortError'});
});
test('JSON API helper rejects invalid content and accepts explicit no-content responses',async()=>{
  let response;const page=vm.createContext({window:{},fetch:async()=>response});vm.runInContext(read('utils'),page);
  for(const [mime,text] of [['text/html','<html>proxy</html>'],['application/json','{broken'],['application/json','']]){
    response={ok:true,status:200,headers:{get:()=>mime},text:async()=>text};await assert.rejects(page.window.fetchJson('/api/test'));
  }
  response={ok:true,status:204};assert.equal(await page.window.fetchJson('/api/test'),null);
  response={ok:true,status:200,headers:{get:()=> 'application/problem+json; charset=utf-8'},text:async()=>'{"ok":true}'};
  assert.equal((await page.window.fetchJson('/api/test')).ok,true);
});

test('a late Settings refresh cannot replace preferences from a new visit', async()=>{
  const {document}=dom();let finish;const old=new Promise(resolve=>finish=resolve);
  const page=vm.createContext({window:{},document,URL,location:{origin:'http://localhost'},fetchJson:path=>path==='/api/settings'?old:Promise.resolve({set:true})});
  lifecycle(page);vm.runInContext(read('settings'),page);
  const first=page.window.createScreenLifecycle(), pending=page.window.initSettings(first);
  first.dispose();page.window.fetchJson=async path=>path==='/api/settings'?{theme:'dark',comfy_access:{}}:{set:true};
  await page.window.initSettings(page.window.createScreenLifecycle());
  finish({theme:'light',comfy_access:{}});await pending;
  assert.equal(page.window.controlPilotSettings.theme,'dark');
});

test('view-load errors render a text card and unsupported route names use Dashboard',async()=>{
  for (const requested of ['models','<img src=x onerror=alert(1)>','%3Csvg%20onload=alert(1)%3E','__proto__','constructor']) {
    let rendered, requestedView;
    const content={querySelectorAll:()=>[],replaceChildren(node){rendered=node;}};
    Object.defineProperty(content,'innerHTML',{set(){assert.fail('Failure messages must never use an HTML sink');}});
    const page=vm.createContext({activeScreen:null,controlPilotUnlocked:true,contentEl:content,currentSection:null,viewCache:{},
      viewMap:{dashboard:{view:'/views/dashboard.html',init(){}},models:{view:'/views/models.html',init(){}}},
      window:{scrollTo(){}},document:{querySelectorAll:()=>[],querySelector:()=>null,createElement:()=>({})},
      history:{replaceState(){}},setCopilotSectionVisibility(){},closeSidebar(){},
      fetch:async path=>{requestedView=path;throw Error('<svg onload=alert(1)>');}});
    lifecycle(page);
    vm.runInContext(extract('main','async function loadSection(section, {checked = false} = {}) {','\nfunction setCopilotSectionVisibility'),page);
    await page.loadSection(requested);
    const route=requested==='models'?'models':'dashboard';
    assert.equal(requestedView,`/views/${route}.html`);
    assert.equal(rendered.className,'card');
    assert.equal(rendered.textContent,`Could not load ${route}. Select the page again to retry.`);
  }
});

test('View run opens configuration and logs for queued runs without starting another run',async()=>{
  const {node,document}=dom();let focused=false,scrolled=false,refreshed=false;
  const details={open:false,scrollIntoView(){scrolled=true;},querySelector:()=>({focus(){focused=true;}})};
  node('tp-run-config').closest=()=>details;
  const page=vm.createContext({document,$:node,trainingScreen:{active:true},preferSetup:true,selected:null,
    comparisonError:'old error',tpDismissedRunId:'previous',refresh(){refreshed=true;},
    api(){assert.fail('Viewing a run must not mutate the training queue');}});
  vm.runInContext(extract('training-workspace','  async function historyAction(event) {','\n  async function stopRun()'),page);
  const control={dataset:{runAction:'view',runId:'queued-run'},disabled:false};
  await page.historyAction({target:{closest:()=>control}});
  assert.equal(page.selected,'queued-run');assert.equal(page.preferSetup,false);
  assert.equal(details.open,true);assert.equal(node('tp-diagnostics').open,true);
  assert.ok(focused && scrolled && refreshed);assert.equal(control.disabled,false);
  assert.match(node('tp-run-config').textContent,/Loading/);
});

test('Comfy workflow stays pending until its own frame confirms loading and listeners are cleaned up',()=>{
  const {node,document}=dom(), listeners={}, cleanups=[], timers=[];
  const handoff={kind:'comparison',download:'/api/training/runs/'+'a'.repeat(32)+'/comparison/workflow',token:'handoff-token',workflow:{}};
  const frame=node('comfy-iframe');frame.src='https://example.test/comfy/';frame.contentWindow={};
  const page=vm.createContext({URL,URLSearchParams,document,window:{pendingComfyWorkflow:handoff,
    addEventListener(type,fn){listeners[type]=fn;},removeEventListener(type,fn){assert.equal(listeners[type],fn);delete listeners[type];}},
    screen:{onCleanup(fn){cleanups.push(fn);},timeout(fn){timers.push(fn);}},iframeEl:frame});
  vm.runInContext(extract('comfyui','const COMFY_HANDOFF_LIMIT','\nfunction isComfyViewMounted'),page);
  vm.runInContext(extract('comfyui','  const handoff = window.pendingComfyWorkflow;','\n  const toggleBtn'),page);
  const event={source:frame.contentWindow,origin:'https://example.test',data:{type:'controlpilot-workflow',token:'handoff-token',error:null}};
  listeners.message({...event,source:{}});
  listeners.message({...event,origin:'https://untrusted.test'});
  listeners.message({...event,data:{...event.data,token:'old-handoff'}});
  assert.equal(page.window.pendingComfyWorkflow,handoff);
  listeners.message(event);
  assert.equal(page.window.pendingComfyWorkflow,null);
  assert.match(node('comfy-workflow-message').textContent,/workflow is loaded/);
  timers[0]();assert.match(node('comfy-workflow-message').textContent,/workflow is loaded/);
  cleanups[0]();assert.equal(listeners.message,undefined);
  assert.equal(node('comfy-workflow-download').href,handoff.download);
});

test('a Generate workflow too large for the URL keeps only the download link',()=>{
  const {node,document}=dom(), cleanups=[], revoked=[];
  const handoff={kind:'generate',token:'t',workflow:{'1':{class_type:'CLIPTextEncode',inputs:{text:'x'.repeat(1000001)}}}};
  const frame=node('comfy-iframe');frame.src='https://example.test/comfy/';
  const page=vm.createContext({URL:{createObjectURL:()=>'blob:workflow',revokeObjectURL:url=>revoked.push(url)},Blob,URLSearchParams,document,
    window:{pendingComfyWorkflow:handoff,addEventListener(){},removeEventListener(){}},
    screen:{onCleanup(fn){cleanups.push(fn);},timeout(){}},iframeEl:frame});
  vm.runInContext(extract('comfyui','const COMFY_HANDOFF_LIMIT','\nfunction isComfyViewMounted'),page);
  vm.runInContext(extract('comfyui','  const handoff = window.pendingComfyWorkflow;','\n  const toggleBtn'),page);
  assert.equal(page.window.pendingComfyWorkflow,null);
  assert.match(node('comfy-workflow-message').textContent,/too large/);
  assert.equal(node('comfy-workflow-download').href,'blob:workflow');
  assert.equal(node('comfy-workflow-download').download,'controlpilot-image.json');
  cleanups.forEach(fn=>fn());assert.deepEqual(revoked,['blob:workflow']);
});

function themePage(systemIsDark) {
  const listeners=[],storage=new Map(),radios=['system','light','dark'].map(value=>({value,checked:false})),root={attrs:{},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k];}};
  const page=vm.createContext({window:{},document:{documentElement:root,querySelectorAll:s=>s.includes('settings-theme')?radios:[]},logoImg:null,topLogo:null,themeToggle:null,
    localStorage:{getItem:k=>storage.has(k)?storage.get(k):null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}});
  page.window.matchMedia=()=>({matches:systemIsDark,addEventListener:(e,h)=>listeners.push(h)});
  vm.runInContext(extract('main','const systemDark =','\nfunction isDesktopLayout()'),page);
  vm.runInContext(extract('main','systemDark?.addEventListener?.("change"','\n\n// Init theme'),page);
  return {page,root,radios,storage,systemChange(dark){vm.runInContext('systemDark',page).matches=dark;listeners.forEach(h=>h());}};
}

test('an OS appearance change keeps an unsaved Settings theme choice',()=>{
  const {page,root,radios,systemChange}=themePage(false);
  page.setTheme('system');assert.equal(root.attrs['data-theme'],'light');
  radios.forEach(r=>r.checked=r.value==='light');
  systemChange(true);
  assert.equal(root.attrs['data-theme'],'dark');
  assert.deepEqual(radios.filter(r=>r.checked).map(r=>r.value),['light']);
});
