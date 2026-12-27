#!/usr/bin/env node
// Replay structured judgments as a real agent must: through the two commands
// its own prompt carries, the record argv for each entry and the ready argv
// last. Nothing here knows how a call is tied to the agent; the prompt does.
// Prose/evidence still use the file cassettes. No implementation imports,
// tokens or network.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
function main([id,fixture,run,shape='default']){
  const calls=JSON.parse(fs.readFileSync(fixture)).agents[id];
  if(!calls)throw new Error(`no entries cassette for ${id}`);
  const argvs=fs.readFileSync(path.join(run,'work/prompts',`${id}.md`),'utf8').split('\n')
    .flatMap(line=>{try{const v=JSON.parse(line);return Array.isArray(v)?[v]:[];}catch{return [];}});
  const command=name=>{
    const argv=argvs.find(v=>path.basename(v[1]??'')===name);
    if(!argv)throw new Error(`${id}'s prompt carries no ${name} argv`);
    return argv;
  };
  const record=command('record.mjs'),ready=command('ready.mjs');
  for(const {verb,entry:original} of calls){
    const entry=structuredClone(original);
    if(shape==='reader-misses-twice'&&((verb==='disposition'&&entry.candidate===3)||(verb==='refute'&&entry.finding==='naming inconsistent')))continue;
    if(shape==='zero-candidates'&&verb==='decide')delete entry.candidate;
    const r=spawnSync(record[0],record.slice(1).map(x=>x==='VERB'?verb:x),{input:JSON.stringify(entry),encoding:'utf8',env:process.env});
    if(r.status!==0)throw new Error(r.stderr);
  }
  // A finished agent says so, last: status passing is not completion.
  const done=spawnSync(ready[0],ready.slice(1),{encoding:'utf8',env:process.env});
  if(done.status!==0)throw new Error(`${id} is not ready: ${done.stdout}${done.stderr}`);
  console.log(JSON.stringify({agent:id,recorded:calls.length}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))try{main(process.argv.slice(2));}catch(e){console.error(e.message);process.exitCode=1;}
