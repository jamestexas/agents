#!/usr/bin/env node
// Replay structured judgments through the public record CLI. Prose/evidence
// still use the file cassettes. No implementation imports, tokens or network.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
function main([id,fixture,run,shape='default']){
  const calls=JSON.parse(fs.readFileSync(fixture)).agents[id];
  if(!calls)throw new Error(`no entries cassette for ${id}`);
  for(const {verb,entry:original} of calls){
    const entry=structuredClone(original);
    if(shape==='reader-misses-twice'&&((verb==='disposition'&&entry.candidate===3)||(verb==='refute'&&entry.finding==='naming inconsistent')))continue;
    if(shape==='zero-candidates'&&verb==='decide')delete entry.candidate;
    const r=spawnSync(process.execPath,[path.resolve(import.meta.dirname,'../../scripts/record.mjs'),verb,run,'--agent',id],{input:JSON.stringify(entry),encoding:'utf8',env:process.env});
    if(r.status!==0)throw new Error(r.stderr);
  }
  // A finished agent says so, last: status passing is not completion.
  const ready=spawnSync(process.execPath,[path.resolve(import.meta.dirname,'../../adapter/ready.mjs'),run,'--agent',id],{encoding:'utf8',env:process.env});
  if(ready.status!==0)throw new Error(`${id} is not ready: ${ready.stdout}${ready.stderr}`);
  console.log(JSON.stringify({agent:id,recorded:calls.length}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))try{main(process.argv.slice(2));}catch(e){console.error(e.message);process.exitCode=1;}
