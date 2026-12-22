// No live browser, network, storage or password required. Run the production scripts
// with small DOM adapters to exercise rendering, role checks, queueing and refresh.
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read=file=>readFileSync(new URL('../public/'+file,import.meta.url),'utf8');
const page=read('index.html');
const ids=[...page.matchAll(/\sid="([^"]+)"/g)].map(m=>m[1]);
assert.equal(ids.length,new Set(ids).size,'Duplicate element ID');
assert.equal((page.match(/<th scope="col">/g)||[]).length,30);
assert.equal((page.match(/<col style=/g)||[]).length,30);
assert.equal((page.match(/id="kpi-card-/g)||[]).length,10);
const src=[...page.matchAll(/<script [^>]*src="\/([^?"]+)/g)].map(m=>m[1]);
for(const file of [page,...src.map(read)]){
  assert.ok(!/[\u{1F300}-\u{1FAFF}\uFE0F]/u.test(file),'Emoji remains in interface');
  for(const m of file.matchAll(/<use href="#(ki-[\w-]+)"/g))assert.ok(ids.includes(m[1]),m[1]);
}
const elements=new Map();
const store=new Map();
const recorded=[];
function el(id,tagName='DIV'){
  const classes=new Set();
  const attributes=new Map();
  const node={id,style:{},tagName,value:'',textContent:'',dataset:{},hidden:false,rows:[],children:[],listeners:{},
    innerHTML:'',classList:{add:(...keys)=>keys.forEach(k=>classes.add(k)),remove:k=>classes.delete(k),
      toggle(k,enabled){if(enabled)classes.add(k);else classes.delete(k);},contains:k=>classes.has(k)},
    addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);},
    removeAttribute(k){attributes.delete(k);},setAttribute(k,v){attributes.set(k,v);},getAttribute(k){return attributes.get(k);},
    append(...children){this.children.push(...children);},
    appendChild(child){this.children.push(child);if(child.id)elements.set(child.id,child);},
    replaceChildren(...children){this.children=children;this.textContent=children.map(v=>v.textContent||'').join('');},
    focus(){},remove(){},querySelector(){return null;},querySelectorAll(){return [];},
    closest(){return null;},click(){this.listeners.click?.forEach(fn=>fn.call(this,{target:this}));}
  };
  return node;
}
for(const id of ids)elements.set(id,el(id));
const get=id=>elements.get(id)||null;
const document={head:el('head'),body:el('body'),hidden:false,getElementById:get,addEventListener(){},
  createElement:tag=>el('',tag),createElementNS:(_,tag)=>el('',tag),
  createTextNode:textContent=>({textContent}),querySelector:()=>null,querySelectorAll:()=>[]};
const fixture=Array.from({length:28},(_,i)=>({id:'id'+i,opd:'OPD '+i,status:'Belum',
  assessment_status:'Proses Pengisian',structureProcessBreakdown:{value:2.5,source:'verified_evidence_only',
  totalParams:43,verifiedParams:20},parameterLevels:{},computedWorkbook:{values:{nilaiMaturitas:3,mri:2,iepk:3}},
  qaApipSummary:{total:5,evaluated:2,sum:1}}));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
let active=0,peak=0;
const sandbox={console,document,URLSearchParams,URL,AbortController,FormData,File,Blob,crypto,DOMException,performance,
  sessionStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
  localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},navigator:{onLine:true},CSS:{escape:x=>x},location:{search:'',protocol:'https:',host:'unit.invalid'},
  addEventListener(){},matchMedia:()=>({matches:true}),ResizeObserver:class{observe(){}},
  setInterval(){return 1;},clearInterval(){},setTimeout(){return 2;},clearTimeout(){},
  async fetch(input,opts){
    const url=new URL(input,'https://unit.invalid');
    const payload=typeof opts.body==='string'?JSON.parse(opts.body):Object.fromEntries(url.searchParams);
    const action=payload.action;
    recorded.push(payload);
    if(opts.body instanceof File){active++;peak=Math.max(active,peak);await delay(3);active--;return Response.json({status:'pending'});}
    if(action==='authMe')return Response.json({authenticated:false});
    if(action==='getYears')return Response.json(['2026']);
    if(action==='getData')return Response.json(payload.changedOpds?fixture.filter(x=>JSON.parse(payload.changedOpds).includes(x.id)):fixture);
    if(action==='getSubunsurData')return Response.json({});
    return Response.json({status:'success'});
  }};
sandbox.window=sandbox;
vm.createContext(sandbox);
const run=code=>vm.runInContext(code,sandbox);
for(const path of ['spip-extensions.js','preview-advanced.js','evidence-preview.js','dashboard.js','script.js','setda.js'])
  vm.runInContext(read(path),sandbox,{filename:path});
await delay(1);
run("sessionStorage.setItem(TAB_SESSION_KEY,'test-only'); currentYear='2026';retryIndexedDbUploads=()=>{};");
get('opdListView').classList.add('hidden');
get('dashboardView').classList.add('hidden');
await run("finishLogin({role:'admin',username:'test'})");
assert.equal(run('rows.length'),28);
assert.equal(get('tableBody').innerHTML,'','No rendering hidden table at login');
assert.equal(get('kpiStrukturProses').textContent,'2.50');
assert.equal(get('kpiQaApip').textContent,'20.00%');
run('showOpdList()');
const allRows=get('tableBody').innerHTML;
assert.equal((allRows.match(/<tr /g)||[]).length,28);
assert.equal((allRows.match(/<td[ >]/g)||[]).length,28*30);
assert.equal((allRows.match(/data-risk-kind=/g)||[]).length,28*6);
assert.equal(get('btnOpdListNav').getAttribute('aria-current'),'page');
assert.ok(allRows.includes('ki-folder')&&allRows.includes('ki-shield')&&allRows.includes('ki-upload'));
for(const role of ['admin','auditor','ppupd','opd','irban','bpkp']){
  sandbox.role=role;
  const html=run('currentUser.role=role; dashboardRowHtml(rows[0],0)');
  assert.equal(html.includes('class="del-btn"'),role==='admin');
  assert.equal(html.includes('class="btn-edit-name"'),role==='admin');
  assert.equal(/data-field="assessmentStatus" disabled/.test(html),!['admin','irban'].includes(role));
  assert.equal(/data-field="status" disabled/.test(html),!['admin','auditor','opd'].includes(role));
}
get('tableBody').rows=fixture.map(r=>({hidden:false,cells:[{},{textContent:r.opd}]}));
get('opdSearch').value='oPd 23';
run('filterOpdList()');
assert.equal(get('tableBody').rows.filter(r=>!r.hidden).length,1);
assert.equal(run('rows.length'),28);
get('opdSearch').value='';run('filterOpdList()');
assert.equal(get('tableBody').rows.filter(r=>!r.hidden).length,28);
run("currentUser.role='admin'; showDashboard(); setDashboardMode('bpkp')");
assert.equal(get('kpi-card-1').style.display,'none');
run("setDashboardMode('internal')");
assert.equal(get('kpi-card-1').style.display,'');
const before=recorded.length;
run("for(let i=0;i<300;i++)scheduleRealtimeRefresh('saveField','id'+(i%3));realtimeRefreshTimer=null");
await run('flushDashboardRefresh()');
assert.equal(recorded.length,before+1);
assert.equal(recorded.at(-1).action,'getData');
assert.deepEqual(JSON.parse(recorded.at(-1).changedOpds),['id0','id1','id2']);
document.activeElement=el('note','TEXTAREA');
await run("scheduleRealtimeRefresh('saveField','id1');flushDashboardRefresh()");
assert.equal(recorded.length,before+1,'A focused form must not trigger a refresh');
document.activeElement=null;
await run('flushDashboardRefresh()');
assert.equal(recorded.length,before+2);
const jobs=run(`Array.from({length:12},(_,i)=>callServer('uploadFile',{__binaryFile:new File(['x'],'test.pdf'),uploadId:String(i)}))`);
await run("callServer('saveField',{field:'status',value:'Proses',year:2026,opdId:'id1'})");
assert.equal(active,2,'normal saves must not wait on the upload queue');
await Promise.all(jobs);
assert.equal(peak,2);
assert.equal(active,0);
assert.equal(recorded.filter(r=>r.action==='uploadFile').length,12);
console.log('PASS: app init, 28 rows × 30 columns, 10 cards, six roles, search, official mode, 300 events → one request, editing guard and two upload slots.');

run(`queueOfflineSave('saveField',{opdId:'id0',year:'2026',field:'rtp',value:'Selesai'});
currentUser.username='other';loadOfflineQueue();`);
assert.equal(run('offlineSaveQueue.length'),0,'A pending edit must not appear in another account.');
run("currentUser.username='test';loadOfflineQueue();");
assert.equal(run('offlineSaveQueue.length'),1);
await run('flushOfflineSaves()');
assert.equal(run('offlineSaveQueue.length'),0);
run("realtimeConnectingYear='2026';closeRealtimeSocket()");
assert.equal(run('realtimeConnectingYear'),null);
console.log('PASS: account-specific offline edits, reconnect after logout.');

// Keep the two quick edits in order and remove the per-field lock after success.
const control=el('field','SELECT');
control.dataset={id:'id1',field:'status'};control.parentNode=el('cell');control.closest=()=>control;
const tableBody=get('tableBody');
const saveCount=recorded.length;
for(const value of ['Proses','Selesai']){
  control.value=value;
  for (const handler of tableBody.listeners.change) handler({target:control});
}
await run("Promise.all([...fieldWrites.values()].map(item=>item.job))");
assert.deepEqual(recorded.slice(saveCount).filter(x=>x.action==='saveField').map(x=>x.value),['Proses','Selesai']);
assert.equal(run('fieldWrites.size'),0);

// A realtime change in one visible row must preserve unrelated controls.
const makeRow=(id,opd)=>({dataset:{opd:id},cells:[{textContent:''},{textContent:opd}],hidden:false,
  replaceWith(other){tableBody.rows[tableBody.rows.indexOf(this)]=other;}});
tableBody.rows=run('rows.map(row=>({id:row.id,opd:row.opd}))').map(({id,opd})=>makeRow(id,opd));
tableBody.children=tableBody.rows;
tableBody.insertBefore=(node,other)=>{
  const list=tableBody.rows,index=list.indexOf(node);
  if(index!==-1)list.splice(index,1);
  list.splice(other?list.indexOf(other):list.length,0,node);
};
const create=document.createElement;
document.createElement=tag=>tag!=='template'?create(tag):{
  content:{},
  set innerHTML(html){
    const id=html.match(/data-opd="([^"]+)"/)[1];
    this.content.firstElementChild=makeRow(id,fixture.find(row=>row.id===id).opd);
  }
};
const originals=new Map(tableBody.rows.map(node=>[node.dataset.opd,node]));
get('opdListView').classList.remove('hidden');
run("rows.reverse();render(new Set(['id2']))");
assert.equal(tableBody.rows.length,28);
for(const [i,node] of tableBody.rows.entries()){
  assert.equal(node.cells[0].textContent,String(i+1));
  assert.equal(node.dataset.opd,run('rows['+i+'].id'));
  assert.equal(originals.get(node.dataset.opd)===node,node.dataset.opd!=='id2');
}
console.log('PASS: ordered rapid saves and visible row replacement with 27 unchanged nodes.');
