#!/usr/bin/env node
// A token-free outside actor. No implementation imports; only CLI and files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const here=import.meta.dirname;
const cli=path.resolve(here,'../../scripts/review.mjs');
const invoke=(file,args,env,cwd)=>{
  const r=spawnSync(process.execPath,[file,...args],{encoding:'utf8',env,cwd,timeout:30000});
  assert.equal(r.status,0,`${file}: ${r.stdout}\n${r.stderr}`);return r.stdout;
};
function main(args){
  const [shape,destination]=args;
  const resume=shape.match(/^resume-([a-z]+)(?:-(dispatch|closing))?$/);let resumed=false;
  const killAt=args[2]==='--kill'?args[3]:null;let killed=false;
  if(!shape||!destination)throw new Error('usage: drive.mjs <shape> <temporary-directory>');
  const dir=path.resolve(destination);fs.mkdirSync(dir,{recursive:true});
  for(const name of ['home','hud','bin','clone'])fs.mkdirSync(path.join(dir,name),{recursive:true});
  fs.symlinkSync('/bin/gzip',path.join(dir,'bin/gzip'));
  fs.writeFileSync(path.join(dir,'bin/gh'),'#!/bin/sh\ncase "$*" in\n*headRefOid*) echo "$FAKE_HEAD";;\n"api user --jq .login") echo reviewer;;\n*"--json files"*) echo svc/handler.go;;\n*) exit 99;;\nesac\n',{mode:0o755});
  const env={HOME:path.join(dir,'home'),HUD_ROOT:path.join(dir,'hud'),PATH:path.join(dir,'bin'),REVIEW_NOW:'2026-01-01T00:00:00.000Z',FAKE_HEAD:'a'.repeat(40),REVIEW_TRACE_FILE:path.join(dir,'commands.jsonl')};
  const cassette=path.join(dir,'cassette');
  fs.cpSync(path.resolve(here,'../fixtures/cassettes/default'),cassette,{recursive:true});
  const variants=JSON.parse(fs.readFileSync(path.resolve(here,'../fixtures/cassettes/variants.json')));
  for(const [file,text] of Object.entries(variants[shape]??{}))fs.writeFileSync(path.join(cassette,file),text);
  const dead=shape==='reader-misses-twice'?'reader-pr':shape.endsWith('-no-output')?shape.replace('-no-output',''):null;
  const fake=id=>{
    if(id!==dead&&['questions','reader-git','reader-probes','reader-pr','refute','triage'].includes(id))
      return invoke(path.join(here,'fake-entries.mjs'),[id,path.resolve(here,'../fixtures/entries/default.json'),a.run,shape],env,dir);
    return invoke(path.join(here,'fake-agent.mjs'),[id===dead?'dead':id,cassette,a.run],env,dir);
  };
  const calls=[];const mode=['light','fast'].includes(shape)?[`--${shape}`]:[];
  let a=JSON.parse(invoke(cli,['start','example/replay#1',...mode],env,path.join(dir,'clone')));
  for(let i=0;i<150;i++){
    if(resume&&!resumed&&((resume[1]==='pending'&&a.phase==='evidence')||(resume[1]==='evidence'&&a.phase==='questions')||(resume[2]&&resume[1]===a.phase))){
      const phase=resume[1];
      if(shape==='resume-settle-dispatch')fake('reader-git');
      if(resume[2]==='closing')for(const agent of a.agents)fake(agent.id);
      if(phase==='evidence'){
        // Fixture at the boundary after evidence init, before questions opens.
        // Keep the actual recorded prefix and rebuild state with its writer.
        const file=path.join(a.run,'events.jsonl');const log=fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
        const prefix=log.slice(0,log.findIndex(e=>e.op==='phase'&&e.data.name==='questions'));
        fs.writeFileSync(file,prefix.map(e=>JSON.stringify(e)).join('\n')+'\n');
        const checkpoint=prefix.filter(e=>e.op==='engine').at(-1).data;
        const folded=spawnSync(process.execPath,[path.resolve(here,'../../scripts/state.mjs'),a.run,'engine'],{input:JSON.stringify(checkpoint),encoding:'utf8',env});
        assert.equal(folded.status,0,folded.stderr);
      }
      fs.rmSync(path.join(path.dirname(a.run),'explain.md'),{force:true});
      env.REVIEW_STALE_MINUTES='-1';
      a=JSON.parse(invoke(cli,['start','example/replay#1',...mode],env,path.join(dir,'clone')));
      delete env.REVIEW_STALE_MINUTES;calls.length=0;resumed=true;
      assert.ok(['exec','dispatch'].includes(a.action),`takeover returned ${a.action}`);
    }
    if(resume&&!resumed&&['rendered','posted'].includes(resume[1])&&a.action==='done'){
      if(resume[1]==='posted')invoke(path.resolve(here,'../../scripts/state.mjs'),[a.run,'posted','url=https://example.invalid/review/1','state=CHANGES_REQUESTED'],env,dir);
      a=JSON.parse(invoke(cli,['start','example/replay#1',...mode],env,path.join(dir,'clone')));
      calls.length=0;resumed=true;
    }
    const targetPhase=a.phase==='evidence'?'pending':a.phase;
    if(!killed&&killAt?.split('/')[0]===targetPhase&&['exec','dispatch'].includes(a.action)){
      const side=killAt.split('/')[1];
      if(side==='closing'){
        // This caller launched what it was handed, and that work finished.
        calls.push(a);
        if(a.action==='exec')invoke(path.join(here,'fake-evidence.mjs'),[cassette,a.run],env,dir);
        else for(const agent of a.agents)fake(agent.id);
      }
      // The caller dies holding whatever this next returned, and the action
      // dies with it: nothing below reads it back. Nothing stronger than a
      // phase-boundary crash is injected into the adapter's internal writes.
      const r=spawnSync(process.execPath,[path.join(here,'boundary.mjs'),cli,'next',a.run],{env,encoding:'utf8',cwd:dir});
      assert.equal(r.signal,'SIGKILL',r.stderr);killed=true;
      // A new caller has the PR reference and nothing else. Existing
      // stale-takeover rule, no sleep and no new lock/receipt.
      env.REVIEW_STALE_MINUTES='-1';
      a=JSON.parse(invoke(cli,['start','example/replay#1',...mode],env,path.join(dir,'clone')));
      delete env.REVIEW_STALE_MINUTES;
      // The takeover itself hands over the lost work. A wait here would only
      // reach the same end later, through the budget's retry.
      assert.ok(['exec','dispatch','done'].includes(a.action),`takeover returned ${a.action}`);
    }
    calls.push(a);
    if(['done','stop'].includes(a.action))break;
    if(['exec','dispatch'].includes(a.action)){
      const before=fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8');
      const repeated=JSON.parse(invoke(cli,['next',a.run],env,dir));
      // Sidecar emission advances to the foreground. Repeat checking belongs
      // to foreground waits; the explain action is independent work.
      if(a.phase!=='explain'){
        assert.equal(repeated.action,'wait');
        assert.equal(fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8'),before);
      }else { // Keep the foreground action returned by this call for the driver.
        for(const agent of a.agents)fake(agent.id);
        a=repeated.action==='wait'&&dead!=='explain'?JSON.parse(invoke(cli,['next',a.run],env,dir)):repeated;continue;
      }
      if(a.action==='exec')invoke(path.join(here,'fake-evidence.mjs'),[cassette,a.run],env,dir);
      else for(const agent of a.agents)fake(agent.id);
    }else if(a.action==='wait'){
      assert.ok(a.max_s>0&&a.max_s<=540);
      const before=fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8');
      assert.deepEqual(JSON.parse(invoke(cli,['next',a.run],env,dir)),a);
      assert.equal(fs.readFileSync(path.join(a.run,'events.jsonl'),'utf8'),before);
      env.REVIEW_NOW=new Date(Date.parse(env.REVIEW_NOW)+a.max_s*1000).toISOString();
    }
    if(shape==='head-moved'&&a.phase==='settle')env.FAKE_HEAD='b'.repeat(40);
    a=JSON.parse(invoke(cli,['next',a.run],env,dir));
  }
  assert.ok(['done','stop'].includes(a.action),JSON.stringify(a));
  if(resume)assert.equal(resumed,true,'resume fixture reached its phase');
  const golden=JSON.parse(fs.readFileSync(path.resolve(here,`../fixtures/sequences/${shape}.json`)));
  const expected=golden.transcript.filter(r=>r.action&&r.action.action!=='wait').map(r=>r.action.action==='dispatch'?{action:'dispatch',agents:r.action.agents.map(({id,model,effort,prompt_file})=>({id,model,effort,prompt_file}))}:{action:r.action.action});
  const actual=calls.filter(a=>a.action!=='wait').map(a=>a.action==='dispatch'?{action:'dispatch',agents:a.agents.map(({id,model,effort,prompt_file})=>({id,model,effort,prompt_file}))}:{action:a.action});
  // `calls` holds only actions a caller acted on, so a kill must leave the
  // golden's launches intact: none repeated, none skipped. The one exception
  // is the old rule that a run stale in pending is abandoned and started
  // again (resume-pending.json), which runs finished evidence a second time.
  if(killAt==='pending/closing')expected.unshift(expected[0]);
  assert.deepEqual(actual,expected);
  if(!killAt&&['default','light','fast','zero-candidates'].includes(shape)){
    const normalize=argv=>argv.map(v=>v===process.execPath?'node':v.replaceAll(a.run,'{run}').replaceAll(path.dirname(a.run),'{prdir}').replaceAll(path.resolve(here,'../..'),'{skill}').replaceAll(path.join(dir,'clone'),'{clone}'))
      .filter(v=>v!=='flags=').map(v=>v.startsWith('flags=')?'flags={mode}':v==='note={prdir}/review.md'?'note={note}':v);
    const observed=fs.readFileSync(env.REVIEW_TRACE_FILE,'utf8').trim().split('\n').map(JSON.parse).map(normalize);
    const names=new Set(['prior-context.mjs','elsewhere.mjs','mode.mjs','stage-models.mjs','questions-manifest.mjs','merge-decisions.mjs','early-signal.mjs','passthrough.mjs','postable.mjs','render.mjs','check.mjs','focus-map.mjs']);
    const keep=argv=>names.has(path.basename(argv[1]??'')) || (path.basename(argv[1]??'')==='state.mjs'&& !['engine','engine-start'].includes(argv[3]));
    const actualCommands=observed.filter(keep);
    const expectedCommands=golden.transcript.filter(r=>r.command).map(r=>normalize(r.command.argv)).filter(keep);
    // Live head is a value, not an invocation-policy difference.
    for(const argv of actualCommands)if(argv[1]?.endsWith('/prior-context.mjs'))argv[4]='{head}';
    for(const argv of [...actualCommands,...expectedCommands])if(argv[1]?.endsWith('/state.mjs')&&argv[3]==='init'&&argv[4]!=='--pending')argv.splice(4,argv.length-4,...argv.slice(4).sort());
    assert.deepEqual(actualCommands,expectedCommands,'mechanical commands in golden order');
  }
  const state=JSON.parse(fs.readFileSync(path.join(a.run,'state.json')));
  assert.equal(state.phase,shape==='resume-posted'?'posted':shape==='head-moved'?'abandoned':dead&&dead!=='reader-pr'&&dead!=='explain'?'failed':'rendered');
  const result={shape,killed,run:a.run,actions:actual,state,check:fs.existsSync(path.join(a.run,'work/check.txt'))?fs.readFileSync(path.join(a.run,'work/check.txt'),'utf8'):null,note:fs.existsSync(path.join(a.run,'../review.md'))?fs.readFileSync(path.join(a.run,'../review.md'),'utf8'):null};
  fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({shape,run:a.run,actions:actual.length,verdict:state.verdict}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))try{main(process.argv.slice(2));}catch(e){console.error(e.stack);process.exitCode=1;}
