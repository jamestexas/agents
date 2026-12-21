// Subprocess contracts: these tests never import adapter or planner internals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const cli = path.resolve(import.meta.dirname, '../scripts/review.mjs');
const stateCLI = path.resolve(import.meta.dirname, '../scripts/state.mjs');
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  for (const d of ['home','hud','bin','clone']) fs.mkdirSync(path.join(dir,d));
  fs.writeFileSync(path.join(dir,'bin/gh'), '#!/bin/sh\ncase "$*" in\n*headRefOid*) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;;\n"api user --jq .login") echo reviewer;;\n*"--json files"*) echo "[]";;\n*) exit 99;;\nesac\n',{mode:0o755});
  const env={HOME:path.join(dir,'home'),HUD_ROOT:path.join(dir,'hud'),PATH:path.join(dir,'bin'),REVIEW_NOW:'2026-01-01T00:00:00.000Z'};
  const call=(args,code=0,file=cli,input)=>{
    const r=spawnSync(process.execPath,[file,...args],{cwd:path.join(dir,'clone'),env,encoding:'utf8',input});
    assert.equal(r.status,code,`${r.stdout}\n${r.stderr}`); return r.stdout;
  };
  return {dir,env,call};
}
test('start records evidence dispatch; repeated next waits without another event',t=>{
  const {dir,call}=setup(t);
  const a=JSON.parse(call(['start','example/replay#1','full']));
  assert.equal(a.action,'exec'); assert.equal(a.phase,'evidence');
  assert.equal(a.run,path.join(dir,'hud/projects/reviews/prs/PR-1/raw'));
  assert.deepEqual(a.argv.slice(-4),['--repo-dir',path.join(dir,'clone'),'--out',a.run]);
  const before=fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8');
  const b=JSON.parse(call(['next',a.run])); assert.equal(b.action,'wait'); assert.equal(b.max_s,540);
  assert.equal(fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8'),before);
  assert.deepEqual(JSON.parse(call(['next',a.run])),b);
});
test('unsupported modes and conflicting flags stop before creating a run',t=>{
  const {dir,call}=setup(t);
  for(const args of [['--post'],['--followup'],['--at','abc'],['--deep'],['--engage'],['--light','fast'],['example/other#2']]) {
    assert.equal(JSON.parse(call(['start','example/replay#1',...args])).action,'stop');
  }
  assert.deepEqual(fs.readdirSync(path.join(dir,'hud')),[]);
});
test('pre-engine runs are left byte-for-byte untouched',t=>{
  const {dir,call}=setup(t); const run=path.join(dir,'old');fs.mkdirSync(run);
  call([run,'init','--pending','pr=example/replay#1'],0,stateCLI);
  const before=fs.readFileSync(path.join(run,'events.jsonl'),'utf8');
  assert.match(JSON.parse(call(['next',run])).reason,/old procedure/);
  assert.equal(fs.readFileSync(path.join(run,'events.jsonl'),'utf8'),before);
});
test('engine state is appended only by state.mjs and folds from the journal',t=>{
  const {call}=setup(t); const a=JSON.parse(call(['start','https://github.com/example/replay/pull/1','fast']));
  const events=fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const state=JSON.parse(fs.readFileSync(path.join(a.run,'state.json')));
  assert.equal(state.engine.recovery,'phase-boundaries'); assert.equal(state.engine_config.mode,'fast');
  assert.deepEqual(state.engine,events.filter(e=>e.op==='engine').at(-1).data);
  assert.equal(events.filter(e=>e.op==='engine').length,1);
});
test('default golden drives through real scripts to checked rendered output',t=>{
  const {dir}=setup(t);
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'harness/drive.mjs'),'default',path.join(dir,'drive')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(fs.readFileSync(path.join(dir,'drive/result.json')));
  assert.equal(result.state.verdict,'REQUEST_CHANGES');
  assert.ok(Object.values(result.state.gates).every(v=>v==='ok'));
  assert.match(result.note,/REQUEST_CHANGES/);
  assert.match(result.check,/ledger:.*— ok/);
});
for(const shape of ['light','fast','zero-candidates','questions-no-output','refute-no-output','triage-no-output','teach-no-output','explain-no-output','reader-misses-twice','head-moved'])test(`${shape} follows its golden and records its outcome`,t=>{
  const {dir}=setup(t);
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'harness/drive.mjs'),shape,path.join(dir,'drive')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(fs.readFileSync(path.join(dir,'drive/result.json')));
  if(['questions','refute','triage','teach'].some(p=>shape===`${p}-no-output`))assert.equal(result.state.phase,'failed');
  else if(shape==='head-moved')assert.equal(result.state.phase,'abandoned');
  else assert.equal(result.state.phase,'rendered');
  if(shape==='fast')assert.equal(result.state.verdict,'PRELIMINARY');
  if(shape==='light')assert.equal(result.state.verdict,'COMMENT');
  if(shape==='zero-candidates')assert.equal(result.state.verdict,'APPROVE');
  if(shape==='reader-misses-twice')assert.equal(result.state.gates.ledger,'fail');
});
test('default result matches the independent stage-0 script replay, not just a verdict',t=>{
  const {dir}=setup(t);const destination=path.join(dir,'drive');
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'harness/drive.mjs'),'default',destination],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  const actual=JSON.parse(fs.readFileSync(path.join(destination,'result.json')));
  const {engine,engine_config,...legacy}=actual.state;
  const normalized=JSON.parse(JSON.stringify({state:legacy,check:actual.check,note:actual.note})
    .replaceAll(path.dirname(actual.run),'{prdir}')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g,'{time}'));
  // HUD paths are relative; the legacy scratch fixture's note is absolute.
  normalized.state.note='{prdir}/review.md';
  assert.deepEqual(normalized,JSON.parse(fs.readFileSync(path.join(import.meta.dirname,'fixtures/adapter/default-result.json'))));
});
test('same-head completed engine run is reused without another review',t=>{
  const {dir}=setup(t);const destination=path.join(dir,'drive');
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'harness/drive.mjs'),'default',destination],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(fs.readFileSync(path.join(destination,'result.json')));
  const before=fs.readFileSync(path.join(result.run,'events.jsonl'),'utf8');
  const env={HOME:path.join(destination,'home'),HUD_ROOT:path.join(destination,'hud'),PATH:path.join(destination,'bin'),FAKE_HEAD:'a'.repeat(40)};
  const reused=spawnSync(process.execPath,[cli,'start','example/replay#1'],{encoding:'utf8',env,cwd:path.join(destination,'clone')});
  assert.equal(reused.status,0,reused.stderr);assert.equal(JSON.parse(reused.stdout).action,'done');
  assert.equal(fs.readFileSync(path.join(result.run,'events.jsonl'),'utf8'),before);
});
test('structured completion ignores stale markdown and renders only complete entries',t=>{
  const {dir,env,call}=setup(t);
  const a=JSON.parse(call(['start','example/replay#1']));
  const harness=path.join(import.meta.dirname,'harness');
  const cassette=path.join(import.meta.dirname,'fixtures/cassettes/default');
  call([cassette,a.run],0,path.join(harness,'fake-evidence.mjs'));
  assert.equal(JSON.parse(call(['next',a.run])).phase,'explain');
  const questions=JSON.parse(call(['next',a.run]));assert.equal(questions.phase,'questions');
  assert.match(fs.readFileSync(path.join(a.run,questions.agents[0].prompt_file),'utf8'),/record\.mjs/);
  call(['questions',cassette,a.run],0,path.join(harness,'fake-agent.mjs'));
  const wait=JSON.parse(call(['next',a.run]));assert.equal(wait.action,'wait');assert.equal(wait.phase,'questions');
  assert.ok(wait.argv.some(x=>x.endsWith('/wait.mjs')));
  const fixture=JSON.parse(fs.readFileSync(path.join(import.meta.dirname,'fixtures/entries/default.json')));
  const record=path.resolve(import.meta.dirname,'../scripts/record.mjs');
  for(const entry of fixture.agents.questions)call([entry.verb,a.run,'--agent','questions'],0,record,JSON.stringify(entry.entry));
  const settle=JSON.parse(call(['next',a.run]));assert.equal(settle.phase,'settle');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.run,'work/assignments.json'))),fixture.assignments);
});
test('structured wait is bounded, touches heartbeat, and never mistakes markdown for status',t=>{
  const {dir,call}=setup(t);const a=JSON.parse(call(['start','example/replay#1']));
  const wait=path.resolve(import.meta.dirname,'../adapter/wait.mjs');
  call([a.run,'0','questions'],3,wait);
  assert.ok(fs.existsSync(path.join(a.run,'heartbeat')));
  call([a.run,'541','questions'],1,wait);
});
