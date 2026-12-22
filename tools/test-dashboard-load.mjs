// Node.js 24. Uses the application handler, WebCrypto, in-memory SQLite and
// isolated R2 / Queue / notification doubles. Never sends data to live services.
import assert from 'node:assert/strict';
import {localDb} from './local-db.mjs';

const year='2026';
const count=120;
const operators=Array.from({length:count},(_,i)=>({
  role:'opd',username:'op_test_'+i,password:'Test-only-spip-'+i,
  opdIds:['test-'+(i%20)]
}));
const staff=['admin','auditor','ppupd','irban','bpkp'].map(role=>({
  role,username:role+'_test',password:'Only-for-testing-'+role
}));
const {api,sqlite,objects,queued,notifications,pending,counts}=localDb([...operators,...staff]);
const login=({username,password})=>api('login',{username,password});
const admin=await login(staff[0]);
const master=await api('getData',{year},admin);
assert.ok(master.length>0);
for(let i=0;i<20;i++){
  sqlite.prepare('INSERT INTO opd_data(id,year,opd,subunsurs,status,rtp) VALUES(?,?,?,?,?,?)')
    .run('test-'+i,year,'UNIT UJI '+i,'{}','Belum','Belum');
}
const sessions=await Promise.all(operators.map(login));
assert.equal(new Set(sessions.map(s=>s.token)).size,count);
for(const [i,s] of sessions.entries()){
  assert.equal(s.user.username,operators[i].username);
  assert.equal(s.user.role,'opd');
}
const format='dashboard-v2';
const read=(session,ids)=>api('getData',{format,year,...(ids?{changedOpds:JSON.stringify(ids)}:{})},session);
for(const account of staff) {
  const session=account.role==='admin'?admin:await login(account);
  assert.equal(session.user.role,account.role);
  const all=await read(session);
  assert.ok(all.length>0);
  const single=await read(session,[all[0].id]);
  assert.equal(single.length,1);
  assert.deepEqual(single[0],all[0]);
}
const upload=(session,opdId,i)=>{
  const bytes=Buffer.alloc(256*1024,i+1);
  const metadata={opdId,year,fileName:'file-'+i+'.pdf',uploadId:'test-upload-'+i,fileType:'application/pdf'};
  if(i<20) return api('uploadFile',{...metadata,sourceModel:'workbook',targetCode:'T1',grade:'B',level:4,
    evidenceKey:'T1|1.1|1.1.1|B',paramId:'1.1.1',subunsur:'1.1'},session,bytes);
  return api('uploadRtpEvidence',{...metadata,opdName:'UNIT UJI '+(i%20),folderName:'Evidence RTP'},session,bytes);
};
const work=async(session,i)=>{
  const opdId=operators[i].opdIds[0];
  if(i<40) {
    const result=await upload(session,opdId,i);
    assert.equal(result.r2Saved,true,JSON.stringify(result).slice(0,140));
    assert.ok(result.r2Key && objects.has(result.r2Key));
    assert.equal(objects.get(result.r2Key)[1000],i+1);
  } else if(i<80) {
    const field=i<60?'status':'rtp';
    const res=await api('saveField',{year,opdId,field,value:'Selesai'},session);
    assert.equal(res.status,'success');
  } else {
    const data=await read(session,i<100?[opdId,'test-'+((i+1)%20)]:null);
    assert.deepEqual(data.map(r=>r.id),[opdId]);
  }
};
const mixed=await Promise.allSettled(sessions.map(work));
const failed=mixed.filter(r=>r.status==='rejected');
if(failed.length)console.error(failed[0].reason);
assert.equal(failed.length,0);
await Promise.all(pending);
assert.equal(objects.size,40);
assert.equal(queued.length,40);
assert.equal(counts.outbox,40);
assert.equal(sqlite.prepare('SELECT count(*) n FROM drive_backup_jobs WHERE r2_ready=1').get().n,40);
assert.equal(notifications.filter(r=>r.action==='uploadWorkbookEvidence').length,20);
const persisted=await Promise.all(sessions.map(s=>read(s)));
for(const [i,records] of persisted.entries()){
  assert.equal(records.length,1);
  const [row]=records;
  assert.equal(row.id,operators[i].opdIds[0]);
  assert.equal(row.rtp,'Selesai');
  assert.equal(row.status,'Selesai');
  assert.equal(row.rtpEvidence.length,1);
  assert.equal(row.rtpEvidence[0].uploadId,'test-upload-'+(20+i%20));
  assert.equal(row.workbookEvidenceSummary.totalFiles,1);
}
assert.deepEqual(await read(sessions[0],['test-1']),[]);
await assert.rejects(api('saveField',{year,opdId:'test-1',field:'status',value:'Belum'},sessions[0]),/403/);
await assert.rejects(read(admin,[]),/400/);
await assert.rejects(read(admin,Array(25).fill('test-2')),/400/);
const all=await api('getData',{year},admin);
const compact=await read(admin);
const selected=await read(admin,['test-1']);
for(const row of compact){
  const record=all.find(r=>r.id===row.id);
  for(const key of Object.keys(row))assert.deepEqual(row[key],record[key],key);
}
assert.deepEqual(selected[0],compact.find(row=>row.id==='test-1'));
const bytes=data=>Buffer.byteLength(JSON.stringify(data));
console.log(JSON.stringify({test:'local handler + SQLite / fake R2, Queue, realtime',sessions:count,
  uploads:40,updates:40,reads:40,failed:failed.length,confirmedOutbox:counts.outbox,
  verifiedByReadingBack:persisted.length,roles:6,fullRows:all.length,
  fullBytes:bytes(all),compactBytes:bytes(compact),oneRowBytes:bytes(selected)},null,2));

// A second burst: six operators in each of 20 units add different evidence files
// for the same parameter, without touching the first burst's files.
const burst=await Promise.allSettled(sessions.map((session,i)=>{
  const body=Buffer.alloc(256*1024,120+i);
  const opdId=operators[i].opdIds[0];
  return api('uploadFile',{opdId,year,fileName:'burst-'+i+'.pdf',uploadId:'burst-'+i,
    fileType:'application/pdf',sourceModel:'workbook',targetCode:'T1',grade:'B',level:4,
    evidenceKey:'T1|1.1|1.1.1|B',paramId:'1.1.1',subunsur:'1.1'},session,body);
}));
await Promise.all(pending);
for(const [i,result] of burst.entries()){
  if(result.status==='rejected')throw result.reason;
  assert.equal(result.value.r2Saved,true);
  assert.equal(objects.get(result.value.r2Key)?.[1000],120+i,'Distinct R2 content');
}
assert.equal(objects.size,40+count);
assert.equal(queued.length,40+count);
assert.equal(counts.outbox,40+count);
const verified=await Promise.all(sessions.map(s=>read(s)));
for(const [i,[row]] of verified.entries()){
  assert.equal(row.id,operators[i].opdIds[0]);
  assert.equal(row.workbookEvidenceSummary.totalFiles,7);
  assert.equal(row.rtpEvidence.length,1);
  assert.equal(row.status,'Selesai');
  assert.equal(row.rtp,'Selesai');
}
console.log('PASS: second local burst, 120 concurrent 256 KiB uploads for one parameter in 20 OPDs. 160 objects and outbox rows retained across both phases.');
