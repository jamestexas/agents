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
test('a failed engine run is not restarted here: start stops, names the failure and leaves the run alone',t=>{
  const {dir}=setup(t);const destination=path.join(dir,'drive');
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'harness/drive.mjs'),'questions-no-output',destination],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(fs.readFileSync(path.join(destination,'result.json')));
  assert.equal(result.state.phase,'failed');
  const before=fs.readFileSync(path.join(result.run,'events.jsonl'),'utf8');
  const env={HOME:path.join(destination,'home'),HUD_ROOT:path.join(destination,'hud'),PATH:path.join(destination,'bin'),FAKE_HEAD:'a'.repeat(40)};
  const again=spawnSync(process.execPath,[cli,'start','example/replay#1'],{encoding:'utf8',env,cwd:path.join(destination,'clone')});
  assert.equal(again.status,0,again.stderr);
  const action=JSON.parse(again.stdout);
  assert.equal(action.action,'stop');
  assert.match(action.reason,/failed \(questions-no-output\).*old procedure/);
  assert.equal(fs.readFileSync(path.join(result.run,'events.jsonl'),'utf8'),before);
});
test('start on a live run hands its owner the current action; another session stands down',t=>{
  const {env,call}=setup(t);Object.assign(env,{CLAUDE_CODE_SESSION_ID:'session-a',CLAUDE_PID:'4242'});
  const a=JSON.parse(call(['start','example/replay#1']));
  const log=()=>fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8');
  call([path.join(import.meta.dirname,'fixtures/cassettes/default'),a.run],0,path.join(import.meta.dirname,'harness/fake-evidence.mjs'));
  // One markdown file: with no mode flag, init resolves auto-light, so the
  // run's mode no longer matches what its pending call recorded.
  for(const f of ['files','pack-files'])fs.writeFileSync(path.join(a.run,'evidence/git',f),'notes.md\n');
  assert.equal(JSON.parse(call(['next',a.run])).phase,'explain');
  assert.equal(JSON.parse(call(['next',a.run])).phase,'questions');
  const state=JSON.parse(fs.readFileSync(path.join(a.run,'state.json')));
  assert.deepEqual([state.mode,state.mode_auto],['light',true]);
  const before=log();
  const again=JSON.parse(call(['start','example/replay#1']));
  assert.deepEqual([again.action,again.phase,again.run],['wait','questions',a.run]);
  assert.equal(log(),before,'starting again dispatches nothing');
  Object.assign(env,{CLAUDE_CODE_SESSION_ID:'session-b',CLAUDE_PID:'4343'});
  const other=JSON.parse(call(['start','example/replay#1']));
  assert.equal(other.action,'stop');
  assert.match(other.reason,/holds a run still open at questions/);
  assert.equal(log(),before,'a second session changes nothing');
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
  call([a.run,'--agent','questions'],0,path.resolve(import.meta.dirname,'../adapter/ready.mjs'));
  const settle=JSON.parse(call(['next',a.run]));assert.equal(settle.phase,'settle');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.run,'work/assignments.json'))),fixture.assignments);
});
// Drive a fresh run to its questions dispatch and hand back what an agent has.
function atQuestions(t){
  const ctx=setup(t);const {call}=ctx;
  const a=JSON.parse(call(['start','example/replay#1']));
  call([path.join(import.meta.dirname,'fixtures/cassettes/default'),a.run],0,path.join(import.meta.dirname,'harness/fake-evidence.mjs'));
  assert.equal(JSON.parse(call(['next',a.run])).phase,'explain');
  const dispatch=JSON.parse(call(['next',a.run]));assert.equal(dispatch.phase,'questions');
  const fixture=JSON.parse(fs.readFileSync(path.join(import.meta.dirname,'fixtures/entries/default.json')));
  const recordCLI=path.resolve(import.meta.dirname,'../scripts/record.mjs');
  const record=(agent,{verb,entry},code=0)=>call([verb,a.run,'--agent',agent],code,recordCLI,JSON.stringify(entry));
  const status=(agent,code)=>call(['status',a.run,'--agent',agent],code,recordCLI);
  // The agent's only source for its commands is the prompt it was handed.
  const argvs=agent=>fs.readFileSync(path.join(a.run,`work/prompts/${agent}.md`),'utf8').split('\n')
    .flatMap(line=>{try{const v=JSON.parse(line);return Array.isArray(v)?[v]:[];}catch{return [];}});
  const ready=(agent,code=0)=>{
    const argv=argvs(agent).find(v=>path.basename(v[1]??'')==='ready.mjs');
    assert.ok(argv,`${agent}'s prompt carries a ready argv`);
    assert.equal(argv[0],process.execPath);
    return call(argv.slice(2),code,argv[1]);
  };
  const next=()=>JSON.parse(call(['next',a.run]));
  const wait=(code,...agents)=>call([a.run,'0',...agents],code,path.resolve(import.meta.dirname,'../adapter/wait.mjs'));
  const ledgerRows=()=>(fs.existsSync(path.join(a.run,'work/ledger.md'))?fs.readFileSync(path.join(a.run,'work/ledger.md'),'utf8'):'').split('\n').filter(l=>/^\|\s*\d+\s*\|/.test(l)).length;
  return {...ctx,run:a.run,dispatch,fixture,record,status,ready,next,wait,ledgerRows,argvs};
}
test('a structured phase closes on the agent\'s ready step, not when status first passes',t=>{
  const {run,fixture,record,status,ready,next,wait,ledgerRows}=atQuestions(t);
  const rows=fixture.agents.questions;
  // Rows 1-4 cite every required source with no gap, so status already
  // passes while the agent still has rows 5 and 6 to record.
  for(const row of rows.slice(0,4))record('questions',row);
  status('questions',0);
  const early=next();
  assert.equal(early.action,'wait','status passing mid-stream is not completion');
  assert.equal(early.phase,'questions');
  wait(3,'questions');
  assert.equal(ledgerRows(),0,'nothing is rendered before the agent is finished');
  for(const row of rows.slice(4))record('questions',row);
  assert.match(ready('questions'),/complete/);
  wait(0,'questions');
  const settle=next();
  assert.equal(settle.action,'dispatch');assert.equal(settle.phase,'settle');
  assert.equal(ledgerRows(),rows.length,'every recorded row reaches the ledger');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run,'work/assignments.json'))),fixture.assignments);
});
test('ready refuses open work, and a stray marker cannot stand in for complete entries',t=>{
  const {run,fixture,record,ready,next,wait}=atQuestions(t);
  const marker=path.join(run,'work/entries-ready/questions');
  record('questions',fixture.agents.questions[0]);
  assert.match(ready('questions',1),/open: /);
  assert.ok(!fs.existsSync(marker),'no marker while work is open');
  fs.mkdirSync(path.dirname(marker),{recursive:true});fs.writeFileSync(marker,'');
  wait(3,'questions');
  assert.equal(next().action,'wait');
  fs.rmSync(marker);
  for(const row of fixture.agents.questions.slice(1))record('questions',row);
  ready('questions');
  assert.ok(fs.existsSync(marker));
  // A withdrawal after ready reopens the work: the marker alone is not enough.
  record('questions',{verb:'withdraw',entry:{verb:'ledger-row',key:2}});
  wait(3,'questions');
  assert.equal(next().action,'wait');
});
test('ready is scoped to one agent of the run and writes nothing for anyone else',t=>{
  const {run,argvs,call}=atQuestions(t);
  const cli=argvs('questions').find(v=>path.basename(v[1]??'')==='ready.mjs')?.[1];
  assert.ok(cli,'the prompt carries a ready argv');
  for(const [args,code] of [[[run,'--agent','../escape'],2],[[run,'--agent','nobody'],1],[[run],2],[[run,'--agent','questions','extra'],2]])call(args,code,cli);
  assert.ok(!fs.existsSync(path.join(run,'work/entries-ready')));
  assert.ok(!fs.existsSync(path.join(run,'work/escape')));
});
// Settle through to its close: every reader records its fixture entries and readies.
function settled(t,{question}={}){
  const ctx=atQuestions(t);const {fixture,record,ready,next,call,run}=ctx;
  for(const [i,row] of fixture.agents.questions.entries())record('questions',i===0&&question?{...row,entry:{...row.entry,question}}:row);
  ready('questions');
  const settle=next();assert.equal(settle.phase,'settle');
  for(const {id} of settle.agents)call([id,path.join(import.meta.dirname,'fixtures/entries/default.json'),run],0,path.join(import.meta.dirname,'harness/fake-entries.mjs'));
  return ctx;
}
test('a question that only mentions a conflict does not stop the run',t=>{
  const {run,next}=settled(t,{question:'Does the old merge conflict: marker survive the new guard?'});
  const refute=next();
  assert.deepEqual([refute.action,refute.phase],['dispatch','refute'],refute.reason);
  assert.match(fs.readFileSync(path.join(run,'work/ledger.md'),'utf8'),/conflict: marker/);
});
test('a row two readers answered still stops: conflict resolution is not implemented',t=>{
  const {run,next}=settled(t);
  // A second answer to row 1, as merge-decisions reads any reader's file.
  fs.mkdirSync(path.join(run,'work/decisions'),{recursive:true});
  fs.writeFileSync(path.join(run,'work/decisions/reader-other.md'),'| 1 | No — `git/diff.patch` hunk 1 shows the opposite order. |\n');
  const stopped=next();
  assert.equal(stopped.action,'stop');assert.match(stopped.reason,/conflict resolution is not yet supported/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run,'state.json'))).phase,'failed');
  assert.match(fs.readFileSync(path.join(run,'work/ledger.md'),'utf8'),/\| conflict: /);
});
for(const [label,owner] of [['no recorded owner',{}],['the same session and process',{CLAUDE_CODE_SESSION_ID:'session-a',CLAUDE_PID:'4242'}]])
test(`every stale takeover re-dispatches missing work, a second one in the same phase included (${label})`,t=>{
  const {env,call}=setup(t);Object.assign(env,owner);
  const cassette=path.join(import.meta.dirname,'fixtures/cassettes/default');
  const a=JSON.parse(call(['start','example/replay#1']));
  const log=()=>fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8');
  call([cassette,a.run],0,path.join(import.meta.dirname,'harness/fake-evidence.mjs'));
  assert.equal(JSON.parse(call(['next',a.run])).phase,'explain');
  // Explain finishes, so questions is the only work a takeover can find missing.
  call(['explain',cassette,a.run],0,path.join(import.meta.dirname,'harness/fake-agent.mjs'));
  const first=JSON.parse(call(['next',a.run]));
  assert.deepEqual([first.action,first.phase,first.attempt],['dispatch','questions',1]);
  // Stale at once instead of sleeping. Each caller then dies before launching
  // what it was handed: same phase, same idle minutes, same owner every time.
  env.REVIEW_STALE_MINUTES='-1';
  for(const attempt of [2,3]){
    const taken=JSON.parse(call(['start','example/replay#1']));
    assert.deepEqual([taken.action,taken.phase,taken.attempt],['dispatch','questions',attempt],`takeover ${attempt-1}`);
    const before=log();
    assert.equal(JSON.parse(call(['next',a.run])).action,'wait','one dispatch per takeover');
    assert.equal(log(),before);
  }
  const resumes=log().trim().split('\n').map(JSON.parse).filter(e=>e.op==='resume');
  assert.equal(resumes.length,2,'each takeover is its own event');
  assert.equal(new Set(resumes.map(e=>e.id)).size,2);
});
test('structured wait is bounded, touches heartbeat, and never mistakes markdown for status',t=>{
  const {dir,call}=setup(t);const a=JSON.parse(call(['start','example/replay#1']));
  const wait=path.resolve(import.meta.dirname,'../adapter/wait.mjs');
  call([a.run,'0','questions'],3,wait);
  assert.ok(fs.existsSync(path.join(a.run,'heartbeat')));
  call([a.run,'541','questions'],1,wait);
});
