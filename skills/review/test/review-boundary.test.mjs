// Black-box caller recovery: invoke the public driver, never implementation internals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adapter-recovery-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return {dir};
}
for(const phase of ['pending','questions','settle','refute','triage','teach'])for(const side of ['dispatch','closing'])test(`SIGKILL caller at ${phase}/${side} resumes at the boundary`,t=>{
  const {dir}=setup(t);
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'harness/drive.mjs'),'default',path.join(dir,'drive'),'--kill',`${phase}/${side}`],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(fs.readFileSync(path.join(dir,'drive/result.json')));
  assert.equal(result.killed,true);
  assert.equal(result.state.verdict,'REQUEST_CHANGES');
  assert.ok(Object.values(result.state.gates).every(v=>v==='ok'));
});
