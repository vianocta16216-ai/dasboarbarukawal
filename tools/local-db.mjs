// Test environment only. No external services, no credentials from .env.
import { DatabaseSync } from 'node:sqlite';
import { onRequest } from '../functions/myCloudinaryHandler.js';

export function localDb(users) {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE opd_data(id TEXT PRIMARY KEY,opd TEXT,year TEXT,sa REAL DEFAULT 0,
    nilai_struktur_proses REAL DEFAULT 0,nilai_maturitas REAL DEFAULT 0,nilai_kapabilitas_apip REAL DEFAULT 0,
    mri REAL DEFAULT 0,iepk REAL DEFAULT 0,evidence TEXT,qa_apip TEXT,rtp TEXT,status TEXT,subunsurs TEXT,
    kk_data TEXT); CREATE TABLE years(year TEXT PRIMARY KEY);`);
  const objects=new Map(), queued=[], notifications=[], pending=[];
  const counts={sql:0,outbox:0};
  function execute(query,method) {
    const statement=sqlite.prepare(query.sql);
    counts.sql++;
    if (/INSERT INTO drive_backup_jobs\(/i.test(query.sql)) counts.outbox++;
    if (method==='first') return statement.get(...query.args)||null;
    if (method==='all'||(method==='batch'&&statement.columns().length))
      return {results:statement.all(...query.args),success:true,meta:{changes:0}};
    return {results:[],success:true,meta:{changes:Number(statement.run(...query.args).changes)}};
  }
  const DB={
    prepare(sql) {
      return {sql,args:[],bind(...args){return {...this,args};},
        async first(){return execute(this,'first');},
        async all(){return execute(this,'all');},
        async run(){return execute(this,'run');}};
    },
    async batch(list) {
      sqlite.exec('BEGIN');
      try {
        const result=list.map(q=>execute(q,'batch'));
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {sqlite.exec('ROLLBACK');throw error;}
    }
  };
  const env={DB,KAWAL_SPIP_USERS_JSON:JSON.stringify(users),
    EVIDENCE_BUCKET:{
      async put(key,body) {
        const bytes=new Uint8Array(await new Response(body).arrayBuffer());
        objects.set(key,bytes);
        return {size:bytes.length};
      },
      async head(key){return objects.has(key)?{size:objects.get(key).length}:null;},
      async get(key){const b=objects.get(key);return b?{body:b,arrayBuffer:async()=>b.buffer}:null;},
      async delete(key){objects.delete(key);}
    },
    DRIVE_BACKUP_QUEUE:{async send(message){queued.push(message);}},
    REALTIME:{idFromName:n=>n,get:()=>({async fetch(request){
      notifications.push(await request.json()); return new Response('{}');
    }})}
  };
  const handle=request=>onRequest({request,env,waitUntil:job=>pending.push(job)});
  async function api(action,params={},session={},bytes) {
    const cookie=session.cookie||'', token=session.token||'';
    const query=bytes?'?'+new URLSearchParams({action,...params}):'';
    const request=new Request('https://local.test/myCloudinaryHandler'+query,{
      method:'POST', headers:{Cookie:cookie,'X-Kawal-Tab-Session':token,
        'CF-Connecting-IP':'127.0.0.1','Content-Type':bytes?'application/pdf':'application/json',
        ...(bytes?{'Content-Length':String(bytes.length)}:{})},
      body:bytes||JSON.stringify({action,...params})
    });
    const response=await handle(request);
    const data=await response.json();
    if (!response.ok) throw new Error(action+' '+response.status+' '+data.message);
    if (action==='login') return {cookie:response.headers.get('set-cookie').split(';')[0],token:data.tabSession,user:data.user};
    return data;
  }
  return {sqlite,handle,api,objects,queued,counts,notifications,pending};
}
