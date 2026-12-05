import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {openStore} from './store.mjs';
import {Runtime} from './runtime.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const port=Number(process.env.METIS_PORT||8770),dataDir=path.resolve(process.env.METIS_DATA_DIR||path.join(root,'runtime/data'));
fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
const lock=path.join(dataDir,'service.lock');
if(fs.existsSync(lock)){
  const pid=Number(fs.readFileSync(lock,'utf8'));let active=true;
  try{process.kill(pid,0);}catch(e){if(e.code==='ESRCH')active=false;else throw e;}
  if(active)throw Error('Metis background service already owns this data directory.');
  fs.unlinkSync(lock);
}
fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
const release=()=>{if(fs.existsSync(lock)&&fs.readFileSync(lock,'utf8')===String(process.pid))fs.unlinkSync(lock);};
process.on('exit',release);
const store=await openStore(path.join(dataDir,'aotea.sqlite'));
const runtime=new Runtime(store,{dayMs:Number(process.env.METIS_DAY_MS||3000)});
const session=crypto.randomBytes(32).toString('hex');
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.wasm':'application/wasm','.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png'};
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
async function body(req){let data='';for await(const part of req){data+=part;if(Buffer.byteLength(data)>20000)throw Error('请求过大');}return JSON.parse(data||'{}');}
const server=http.createServer(async(req,res)=>{
  try{
    const hosts=[`127.0.0.1:${port}`,`localhost:${port}`];
    if(!hosts.includes(req.headers.host))return send(res,403,{error:'仅允许本机主项目地址'});
    const url=new URL(req.url,'http://'+req.headers.host);
    if(url.pathname.startsWith('/api/background')){
      if(req.headers.origin&&req.headers.origin!=='http://'+req.headers.host)return send(res,403,{error:'跨站请求已拒绝'});
      if(req.method==='GET'){
        if(url.pathname==='/api/background/session')return send(res,200,{token:session});
        if(url.pathname==='/api/background/state')return send(res,200,await runtime.serialize(()=>runtime.state()));
        if(url.pathname==='/api/background/export')return send(res,200,await runtime.serialize(()=>({...runtime.state(),synthetic:true,exported_at:new Date().toISOString()})));
        return send(res,404,{error:'接口不存在'});
      }
      if(req.method!=='POST')return send(res,405,{error:'方法不支持'});
      if(req.headers['x-metis-session']!==session||!req.headers['content-type']?.startsWith('application/json'))return send(res,403,{error:'会话已失效，请刷新后重新查看当前结果'});
      const input=await body(req);
      const result=await runtime.serialize(async()=>{
        if(url.pathname==='/api/background/start')return runtime.start();
        if(url.pathname==='/api/background/seen')return runtime.seen()??{ok:true};
        if(url.pathname==='/api/background/retry')return runtime.retry(input.id)??{ok:true};
        if(url.pathname==='/api/background/decision')return runtime.decide(input.id,input);
        throw Error('接口不存在');
      });send(res,200,result);return;
    }
    if(!['GET','HEAD'].includes(req.method))return send(res,405,{error:'方法不支持'});
    const name=decodeURIComponent(url.pathname)==='/'?'index.html':decodeURIComponent(url.pathname).slice(1);
    const file=path.resolve(root,'app',name),appDir=path.join(root,'app')+path.sep;
    if(!file.startsWith(appDir)||!fs.existsSync(file)||!fs.statSync(file).isFile())return send(res,404,{error:'文件不存在'});
    res.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});
    if(req.method==='HEAD')res.end();else fs.createReadStream(file).pipe(res);
  }catch(e){send(res,400,{error:e.message});}
});
server.on('error',e=>{console.error(e.message);process.exit(1);});
server.listen(port,'127.0.0.1',()=>console.log(`Metis background service: http://127.0.0.1:${port}/#autopilot (PID ${process.pid})`));
let queued=false;
const timer=setInterval(()=>{
  if(queued)return;queued=true;
  runtime.serialize(()=>runtime.tick()).catch(e=>{runtime.lastError=e.message;console.error(e.stack);}).finally(()=>queued=false);
},250);
async function stop(){clearInterval(timer);await runtime.serialize(()=>store.persist());server.close(()=>process.exit(0));}
process.once('SIGTERM',stop);process.once('SIGINT',stop);
