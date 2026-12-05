import {test} from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
for(const scenario of ['start','gates','approval-resume','chase','retry','replay','decision-idempotency','rejection','notification','persistence'])test('background: '+scenario,()=>{
 const r=spawnSync(process.execPath,[fileURLToPath(new URL('./scenario-runner.mjs',import.meta.url)),scenario],{encoding:'utf8',timeout:15000});assert.equal(r.status,0,r.stdout+r.stderr);
});
