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
  // A whole argv as given, for the calls whose refusal a test reads.
  const exec=(argv,input)=>spawnSync(argv[0],argv.slice(1),{cwd:path.join(dir,'clone'),env,encoding:'utf8',input});
  return {dir,env,call,exec};
}
// The agent's only source for its commands is the prompt it was handed.
const promptArgvs=(run,agent)=>fs.readFileSync(path.join(run,`work/prompts/${agent}.md`),'utf8').split('\n')
  .flatMap(line=>{try{const v=JSON.parse(line);return Array.isArray(v)?[v]:[];}catch{return [];}});
function commands(run,agent){
  const of=name=>{
    const argv=promptArgvs(run,agent).find(v=>path.basename(v[1]??'')===name);
    assert.ok(argv,`${agent}'s prompt carries a ${name} argv`);
    assert.equal(argv[0],process.execPath);
    return argv;
  };
  return {record:of('record.mjs'),ready:of('ready.mjs')};
}
const withVerb=(argv,verb)=>argv.map(x=>x==='VERB'?verb:x);
const later=(iso,seconds)=>new Date(Date.parse(iso)+seconds*1000).toISOString();
const entriesFixture=path.join(import.meta.dirname,'fixtures/entries/default.json');
const fakeEntries=path.join(import.meta.dirname,'harness/fake-entries.mjs');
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
  const fixture=JSON.parse(fs.readFileSync(entriesFixture));
  // The agent records and finishes through the commands in its own prompt.
  call(['questions',entriesFixture,a.run],0,fakeEntries);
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
  const fixture=JSON.parse(fs.readFileSync(entriesFixture));
  const recordCLI=path.resolve(import.meta.dirname,'../scripts/record.mjs');
  // An agent's calls are the argvs in its prompt as it stands now; a test that
  // needs an earlier attempt's commands keeps what `cmds` returned then.
  const cmds=agent=>commands(a.run,agent);
  const recordWith=(argv,{verb,entry},code=0)=>{const v=withVerb(argv,verb);return call(v.slice(2),code,v[1],JSON.stringify(entry));};
  const record=(agent,entry,code=0)=>recordWith(cmds(agent).record,entry,code);
  const ready=(agent,code=0)=>{const argv=cmds(agent).ready;return call(argv.slice(2),code,argv[1]);};
  // The adapter's own read; it names the agent, as wait.mjs does.
  const status=(agent,code)=>call(['status',a.run,'--agent',agent],code,recordCLI);
  const next=()=>JSON.parse(call(['next',a.run]));
  const wait=(code,...agents)=>call([a.run,'0',...agents],code,path.resolve(import.meta.dirname,'../adapter/wait.mjs'));
  const ledgerRows=()=>(fs.existsSync(path.join(a.run,'work/ledger.md'))?fs.readFileSync(path.join(a.run,'work/ledger.md'),'utf8'):'').split('\n').filter(l=>/^\|\s*\d+\s*\|/.test(l)).length;
  return {...ctx,run:a.run,dispatch,fixture,record,recordWith,status,ready,next,wait,ledgerRows,cmds};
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
test('ready refuses open work, and nothing but the agent\'s own done call says it is done',t=>{
  const {run,fixture,record,ready,next,wait}=atQuestions(t);
  const rows=fixture.agents.questions,log=path.join(run,'work/entries/questions.jsonl');
  const lines=()=>fs.readFileSync(log,'utf8').split('\n').filter(Boolean);
  record('questions',rows[0]);
  assert.match(ready('questions',1),/open: /);
  assert.equal(lines().length,1,'nothing says done while work is open');
  // A done line that no ticket of the agent's wrote says nothing: a bare one,
  // one under a ticket this run never issued, and the marker file this step
  // used to write are all in place here.
  fs.appendFileSync(log,`{"done":true}\n{"done":true,"ticket":"${'0'.repeat(16)}"}\n`);
  fs.mkdirSync(path.join(run,'work/entries-ready'),{recursive:true});fs.writeFileSync(path.join(run,'work/entries-ready/questions'),'ready\n');
  for(const row of rows.slice(1))record('questions',row);
  // Status passes now, and the agent has not said it is done.
  wait(3,'questions');
  assert.equal(next().action,'wait','only the agent\'s own done call closes its phase');
  // The bytes a withdrawal writes, kept for later.
  record('questions',{verb:'withdraw',entry:{verb:'ledger-row',key:2}});
  const withdrawal=lines().at(-1);
  record('questions',rows[1]);
  ready('questions');
  wait(0,'questions');
  // Having said done is not enough alone either. A withdrawal that was checked
  // before the done call and lands after it leaves the entries failing status,
  // and that keeps the phase open.
  fs.appendFileSync(log,`${withdrawal}\n`);
  wait(3,'questions');
  assert.equal(next().action,'wait');
});
test('the done call takes the ticket from the prompt and nothing else, and writes nothing when refused',t=>{
  const {run,cmds,exec}=atQuestions(t);
  const ready=cmds('questions').ready;const [node,cli]=ready;
  for(const [args,code] of [
    [[run,'--agent','questions'],2],          // a name is not a ticket
    [[run,'--ticket','../escape'],1],
    [[run,'--ticket','0'.repeat(16)],1],      // well formed, never issued
    [[run],2],
    [[...ready.slice(2),'extra'],2],
  ]){const r=exec([node,cli,...args]);assert.equal(r.status,code,`${args.slice(1).join(' ')}: ${r.stdout}${r.stderr}`);}
  assert.ok(!fs.existsSync(path.join(run,'work/entries')),'no refused call wrote a done line');
  assert.ok(!fs.existsSync(path.join(run,'work/escape')));
  assert.deepEqual(ready.slice(2,4),[run,'--ticket'],'the prompt\'s done command carries a ticket');
});
// The three gaps the ticket closes (docs/stage1-proposals.md): the name was the
// caller's word, nothing closed after "done", and a retry's predecessor could
// still write (Q16). Each call below was accepted before.
test('a driven run takes tickets from its start: a name is refused before any agent is dispatched',t=>{
  const {call,exec}=setup(t);
  const a=JSON.parse(call(['start','example/replay#1']));
  const row=JSON.parse(fs.readFileSync(entriesFixture)).agents.questions[0].entry;
  const r=exec([process.execPath,path.resolve(import.meta.dirname,'../scripts/record.mjs'),'ledger-row',a.run,'--agent','questions'],JSON.stringify(row));
  assert.equal(r.status,1,r.stdout+r.stderr);
  assert.match(r.stderr,/rejected: this run takes a ticket, not an agent name/);
  assert.ok(!fs.existsSync(path.join(a.run,'work/entries')));
});
test('a recording call is tied to the ticket in the caller\'s own prompt, not to a name it passes',t=>{
  const {run,fixture,record,ready,next,cmds,exec}=atQuestions(t);
  for(const row of fixture.agents.questions)record('questions',row);
  ready('questions');
  const settle=next();assert.equal(settle.phase,'settle');
  const git=cmds('reader-git'),pr=cmds('reader-pr');
  const say=JSON.stringify(fixture.agents['reader-pr'].find(c=>c.verb==='decide'&&c.entry.row===6).entry);
  // Under its own command reader-git cannot answer reader-pr's row...
  const own=exec(withVerb(git.record,'decide'),say);
  assert.equal(own.status,1);assert.match(own.stderr,/row 6 is not assigned to reader-git/);
  // ...and it cannot borrow reader-pr's name instead.
  const named=exec([git.record[0],git.record[1],'decide',run,'--agent','reader-pr'],say);
  assert.equal(named.status,1,`a name in place of the ticket: ${named.stdout}${named.stderr}`);
  assert.match(named.stderr,/rejected: .*ticket/);
  // A ticket nobody was issued is refused too, and the refusal says what to do.
  const forged=exec([git.record[0],git.record[1],'decide',run,'--ticket','0'.repeat(16)],say);
  assert.equal(forged.status,1,forged.stdout+forged.stderr);
  assert.match(forged.stderr,/rejected: .*not a ticket this run issued.*exactly/);
  assert.ok(!fs.existsSync(path.join(run,'work/entries/reader-pr.jsonl')),'nothing was recorded for reader-pr');
  // reader-pr's own command records the same entry.
  assert.match(exec(withVerb(pr.record,'decide'),say).stdout,/recorded decide row 6/);
  const tickets=settle.agents.map(({id})=>{
    const c=cmds(id);
    assert.deepEqual([c.record.at(-2),c.ready.at(-2)],['--ticket','--ticket'],`${id}'s commands carry a ticket`);
    assert.equal(c.record.at(-1),c.ready.at(-1),`${id} has one ticket for both commands`);
    assert.ok(!c.record.includes('--agent')&&!c.ready.includes('--agent'));
    return c.record.at(-1);
  });
  assert.equal(new Set(tickets).size,settle.agents.length,'each reader has its own ticket');
});
test('after an agent says it is done its ticket is spent: nothing more is recorded or withdrawn',t=>{
  const {run,fixture,record,ready,next,cmds,exec}=atQuestions(t);
  const rows=fixture.agents.questions;
  for(const row of rows)record('questions',row);
  assert.match(ready('questions'),/complete/);
  const entries=path.join(run,'work/entries/questions.jsonl');
  const before=fs.readFileSync(entries,'utf8');
  const mine=cmds('questions');
  for(const [verb,entry] of [['ledger-row',{...rows[0].entry,question:'Changed after done?'}],['withdraw',{verb:'ledger-row',key:2}]]){
    const r=exec(withVerb(mine.record,verb),JSON.stringify(entry));
    assert.equal(r.status,1,`${verb} after done: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr,/rejected: .*done/);
    assert.equal(r.stdout,'','a spent ticket is told nothing about the entries');
  }
  // Saying done again changes nothing and gets the same answer, and so does asking.
  for(const argv of [mine.ready,withVerb(mine.record,'status')]){
    const again=exec(argv);
    assert.equal(again.status,0,again.stderr);assert.match(again.stdout,/complete/);
  }
  assert.equal(fs.readFileSync(entries,'utf8'),before,'the log is as it was handed in');
  const settle=next();assert.deepEqual([settle.action,settle.phase],['dispatch','settle']);
  assert.doesNotMatch(fs.readFileSync(path.join(run,'work/ledger.md'),'utf8'),/Changed after done/);
});
test('a retry replaces the ticket: the old attempt\'s calls are refused and only the new attempt\'s are read',t=>{
  const {run,env,fixture,next,cmds,exec,recordWith,ledgerRows}=atQuestions(t);
  const rows=fixture.agents.questions,old=cmds('questions');
  recordWith(old.record,rows[0]);               // attempt 1 got one row in, then went quiet
  env.REVIEW_NOW=later(env.REVIEW_NOW,1801);
  const retry=next();assert.deepEqual([retry.action,retry.phase,retry.attempt],['dispatch','questions',2]);
  const entries=path.join(run,'work/entries/questions.jsonl');
  assert.ok(!fs.existsSync(entries),'the retry starts from nothing');
  // The old attempt wakes up and carries on with the command it was handed.
  const late=exec(withVerb(old.record,'ledger-row'),JSON.stringify(rows[1].entry));
  assert.equal(late.status,1,`the replaced attempt's call: ${late.stdout}${late.stderr}`);
  assert.match(late.stderr,/rejected: .*replaced/);
  for(const argv of [old.ready,withVerb(old.record,'status')]){
    const r=exec(argv);
    assert.equal(r.status,1,r.stdout+r.stderr);assert.match(r.stderr,/rejected: .*replaced/);
    assert.equal(r.stdout,'','a replaced ticket is told nothing about the new attempt');
  }
  assert.ok(!fs.existsSync(entries),'it wrote nothing');
  const now=cmds('questions');
  assert.notDeepEqual(now.record,old.record,'the retry is handed a command of its own');
  for(const row of rows)recordWith(now.record,row);
  assert.equal(exec(now.ready).status,0);
  const settle=next();assert.deepEqual([settle.action,settle.phase],['dispatch','settle']);
  assert.equal(ledgerRows(),rows.length);
});
test('what a replaced attempt writes after the retry cleared its log is not read, and its done line closes nothing',t=>{
  const {run,env,fixture,next,wait,cmds,exec,recordWith,ledgerRows}=atQuestions(t);
  const rows=fixture.agents.questions,old=cmds('questions');
  const entries=path.join(run,'work/entries/questions.jsonl');
  // Attempt 1 records every row, marked so it can be told apart, and says it is done...
  for(const row of rows)recordWith(old.record,{...row,entry:{...row.entry,question:`STALE ${row.entry.question}`}});
  assert.equal(exec(old.ready).status,0);
  // ...but none of it has reached the run yet: these are the bytes its calls
  // write, held back the way a slow call is.
  const late=fs.readFileSync(entries,'utf8');
  assert.match(late,/"done":true/);
  fs.rmSync(entries);
  env.REVIEW_NOW=later(env.REVIEW_NOW,1801);
  const retry=next();assert.deepEqual([retry.action,retry.phase,retry.attempt],['dispatch','questions',2]);
  // They land now, after the clean-up before the retry: the late writer of Q16.
  fs.mkdirSync(path.dirname(entries),{recursive:true});fs.appendFileSync(entries,late);
  wait(3,'questions');
  assert.equal(next().action,'wait','a replaced attempt cannot close the retry\'s phase');
  // The retry asks four questions where the first attempt asked six. Status
  // passes on its four, and the only done line is still the replaced attempt's.
  const now=cmds('questions');
  for(const row of rows.slice(0,4))recordWith(now.record,row);
  wait(3,'questions');
  assert.equal(next().action,'wait','the retry has not said it is done');
  assert.equal(exec(now.ready).status,0);
  const settle=next();assert.deepEqual([settle.action,settle.phase],['dispatch','settle']);
  assert.equal(ledgerRows(),4,'the ledger is the retry\'s, with none of the replaced attempt\'s rows');
  assert.doesNotMatch(fs.readFileSync(path.join(run,'work/ledger.md'),'utf8'),/STALE/);
});
test('once a phase has closed, a ticket issued for it is refused',t=>{
  const {run,env,fixture,record,ready,next,cmds,exec,recordWith,call}=atQuestions(t);
  for(const row of fixture.agents.questions)record('questions',row);
  ready('questions');
  const settle=next();assert.equal(settle.phase,'settle');
  for(const id of ['reader-git','reader-probes'])call([id,entriesFixture,run],0,fakeEntries);
  // reader-pr misses twice, and the second miss closes settle with gaps.
  env.REVIEW_NOW=later(env.REVIEW_NOW,2701);
  const retry=next();assert.deepEqual([retry.action,retry.phase,retry.agents.map(a=>a.id)],['dispatch','settle',['reader-pr']]);
  const pr=cmds('reader-pr');
  const [first,second]=fixture.agents['reader-pr'].filter(c=>c.verb==='decide');
  recordWith(pr.record,first);                  // one row in time; it never says done
  env.REVIEW_NOW=later(env.REVIEW_NOW,2701);
  const after=next();assert.deepEqual([after.action,after.phase],['dispatch','refute'],after.reason);
  const entries=path.join(run,'work/entries/reader-pr.jsonl'),before=fs.readFileSync(entries,'utf8');
  const late=exec(withVerb(pr.record,'decide'),JSON.stringify(second.entry));
  assert.equal(late.status,1,`a call after settle closed: ${late.stdout}${late.stderr}`);
  assert.match(late.stderr,/rejected: .*settle.*closed/);
  assert.equal(fs.readFileSync(entries,'utf8'),before);
  const lateDone=exec(pr.ready);
  assert.equal(lateDone.status,1,lateDone.stdout+lateDone.stderr);assert.match(lateDone.stderr,/rejected: .*settle.*closed/);
  assert.equal(fs.readFileSync(entries,'utf8'),before,'and it is not marked done');
});
test('once the run has stopped, a ticket for the phase it stopped in is refused',t=>{
  const {run,env,fixture,next,cmds,exec}=atQuestions(t);
  // questions misses twice; it is required, so the run stops there.
  env.REVIEW_NOW=later(env.REVIEW_NOW,1801);
  assert.deepEqual([next().action,cmds('questions').record.at(-2)],['dispatch','--ticket']);
  const mine=cmds('questions');
  env.REVIEW_NOW=later(env.REVIEW_NOW,1801);
  const stopped=next();assert.deepEqual([stopped.action,stopped.reason],['stop','questions-no-output']);
  // The planner never closed the phase: it ended the run with the phase open.
  assert.equal(JSON.parse(fs.readFileSync(path.join(run,'state.json'))).engine.tasks.questions.status,'running');
  for(const argv of [withVerb(mine.record,'ledger-row'),mine.ready]){
    const r=exec(argv,JSON.stringify(fixture.agents.questions[0].entry));
    assert.equal(r.status,1,`a call after the run stopped: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr,/rejected: the run has ended/);
  }
  assert.ok(!fs.existsSync(path.join(run,'work/entries/questions.jsonl')));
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
