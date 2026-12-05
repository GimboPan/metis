import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),dir=path.join(root,'runtime/data'),port=8770;
async function status(){try{const r=await fetch(`http://127.0.0.1:${port}/api/background/state`,{signal:AbortSignal.timeout(1200)});if(r.ok)return await r.json();}catch{}return null;}
const action=process.argv[2]||'start';
if(action==='stop'){
 const s=await status();if(!s){console.log('Metis 后台服务未运行。');process.exit(0);}
 const pid=Number(fs.readFileSync(path.join(dir,'service.lock'),'utf8'));
 if(s.service.pid!==pid)throw Error('服务身份不符；未停止任何进程。');
 process.kill(pid,'SIGTERM');console.log('Metis 后台服务已请求停止；数据保留。');
}else{
 let s=await status();
 if(!s){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});const log=fs.openSync(path.join(dir,'service.log'),'a',0o600);
  const child=spawn(process.execPath,[path.join(root,'server/main.mjs')],{cwd:root,detached:true,stdio:['ignore',log,log]});child.unref();fs.closeSync(log);
  for(let n=0;n<30&&!s;n++){await new Promise(r=>setTimeout(r,200));s=await status();}
 }
 if(!s){console.error('后台未启动，请查看 runtime/data/service.log。若 8770 被旧静态服务占用，请先停止该旧服务。');process.exit(1);}
 console.log(`Metis 后台运行中（PID ${s.service.pid}）。\nhttp://127.0.0.1:8770/#autopilot\n关闭浏览器或此终端后继续运行；Mac 关机时不运行。\n停止请运行“停止Metis后台.command”。`);
}
