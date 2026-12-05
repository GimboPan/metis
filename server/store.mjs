import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';

// One process owns the same business engine used by the browser. Each committed
// snapshot replaces a real SQLite file atomically; no browser storage is read.
export async function openStore(file) {
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const require=createRequire(import.meta.url),init=require('../app/vendor/sql-wasm.js');
  globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../app/vendor/sql-wasm.wasm',import.meta.url))});
  const key='metis2:aotea:normal:v1';
  let lastSaved=fs.existsSync(file)?fs.readFileSync(file):null;
  globalThis.localStorage={
    getItem(k){if(k==='metis2:mode:v1')return 'normal';return k===key&&fs.existsSync(file)?fs.readFileSync(file).toString('base64'):null;},
    setItem(k,v){
      if(k==='metis2:mode:v1')return;
      if(k!==key)throw Error('Background store cannot switch browser data branches.');
      const bytes=Buffer.from(v,'base64');if(lastSaved?.equals(bytes))return;
      const temp=file+'.tmp',fd=fs.openSync(temp,'w',0o600);
      try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      fs.renameSync(temp,file);
      lastSaved=bytes;
    },
    removeItem(){throw Error('Background data cannot be reset through the browser engine.');}
  };
  // A fresh Aotea seed invokes resetDb before any data exists.
  const remove=globalThis.localStorage.removeItem;
  globalThis.localStorage.removeItem=()=>{if(fs.existsSync(file))throw Error('Refusing to erase a saved background world.');};
  const {Engine}=await import('../app/engine.js');
  await Engine.init({world:'aotea'});
  globalThis.localStorage.removeItem=remove;
  const db=await import('../app/lib/db.js');
  return {Engine,...db};
}
