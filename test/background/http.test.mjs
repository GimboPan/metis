import {test} from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawn} from 'node:child_process';import {once} from 'node:events';import {fileURLToPath} from 'node:url';
test('persistent HTTP service advances without a browser, resumes approvals after restart and enforces local mutation boundary',{timeout:30000},async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'metis-http-test-')),port=18770+process.pid%500,url='http://127.0.0.1:'+port;
 let child,logs='';const start=()=>{child=spawn(process.execPath,[fileURLToPath(new URL('../../server/main.mjs',import.meta.url))],{env:{...process.env,METIS_PORT:String(port),METIS_DATA_DIR:dir,METIS_DAY_MS:'100'},stdio:['ignore','pipe','pipe']});child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);};
 const read=async()=>{const r=await fetch(url+'/api/background/state');if(!r.ok)throw Error(await r.text());return r.json();};
 const sleep=n=>new Promise(r=>setTimeout(r,n));
 async function ready(){for(let i=0;i<60;i++){try{return await read();}catch{if(child.exitCode!=null)throw Error(logs);await sleep(50);}}throw Error(logs||'Server timeout');}
 async function stop(){if(child.exitCode==null){const exit=once(child,'exit');child.kill('SIGTERM');await exit;}}
 try{
  start();await ready();
  let token=(await(await fetch(url+'/api/background/session')).json()).token;
  const post=(route,data={},t=token,extra={})=>fetch(url+'/api/background/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Metis-Session':t,...extra},body:JSON.stringify(data)});
  assert.equal((await post('start',{},'wrong')).status,403);
  assert.equal((await post('start',{},token,{Origin:'https://unrelated.example'})).status,403);
  assert.equal((await fetch(url+'/runtime/data/aotea.sqlite')).status,404);
  assert.equal((await post('start')).status,200);
  // No browser, polling or next-step calls during this interval.
  await sleep(2100);
  let s=await read();assert.equal(s.alerts.filter(a=>a.action_type.startsWith('approve_')).length,2);
  assert.equal(s.lines.find(l=>l.po_id==='PO-26047').received_qty,350);assert.equal(s.outbox.filter(o=>o.kind==='reminder'&&o.status==='sent').length,1);
  assert(s.notifications.length>=2);const pid=s.service.pid,runId=s.run.id;
  await stop();start();s=await ready();assert.notEqual(s.service.pid,pid);assert.equal(s.run.id,runId);
  assert.equal((await post('seen')).status,403); // pre-restart session cannot approve
  token=(await(await fetch(url+'/api/background/session')).json()).token;
  for(const a of s.alerts.filter(a=>a.action_type.startsWith('approve_'))){
   const data={id:a.id,choice:'approve',request_id:'http-'+a.id};assert.equal((await post('decision',data)).status,200);assert.equal((await post('decision',data)).status,200);
  }
  await sleep(4000);s=await read();assert.equal(s.run.status,'received');assert(s.lines.every(l=>l.received_qty===l.qty_ordered));assert(s.outbox.every(o=>o.status==='sent'&&o.provider_receipt));assert.equal(s.jobs.filter(j=>j.status==='failed').length,0);
  const exported=await(await fetch(url+'/api/background/export')).json();assert(exported.synthetic);assert.equal(exported.run.id,runId);
  assert.equal((await post('seen')).status,200);assert.equal((await read()).notifications.filter(n=>!n.seen_wall).length,0);
  assert.equal(s.logs.filter(x=>x.kind==='human_decision').length,2);
 }finally{await stop();fs.rmSync(dir,{recursive:true,force:true});}
});
