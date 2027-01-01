// Review-specific adapter. The planner remains ignorant of these names/files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {plan} from '../engine/plan.mjs';
import {loadDefinition,jobs} from '../engine/definition.mjs';
import {skill,read,json,write,command,script,state,events,record,finished} from './io.mjs';
import {preparePrompt,handover} from './steps.mjs';
import {openStore} from '../scripts/tickets.mjs';
import {namesContract} from '../scripts/hand-in.mjs';
const stop=reason=>({action:'stop',reason});
// One reading of the arguments. With `bare`, a number that comes before any
// word of the operator's own text is the PR, of the clone's own repository.
function scan(args,bare) {
  const c={version:1,flags:[],mode:'default',repo_dir:process.cwd(),operator:'',project:null};
  const words=[];
  for(let i=0;i<args.length;i++){
    let a=args[i];
    if(a==='full')a='--default'; if(a==='fast')a='--fast';
    if(['--fast','--light','--default'].includes(a)){c.flags.push(a);c.mode=a.slice(2);continue;}
    if(['--repo-dir','--project','--ask-file'].includes(a)){
      const v=args[++i];if(!v || v.startsWith('--'))throw new Error(`${a} needs a value`);
      c[a.slice(2).replaceAll('-','_')]=v;continue;
    }
    if(a.startsWith('--'))throw new Error(`${a}: not supported by stage 1a; use the old procedure`);
    const m=a.match(/^([^/#\s]+\/[^#\s]+)#(\d+)$/)??a.match(/^https:\/\/github.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/);
    if(m){if(c.pr)throw new Error('several PRs require stage 1b');c.repo=m[1];c.number=Number(m[2]);c.pr=`${c.repo}#${c.number}`;}
    else if(bare&&/^\d+$/.test(a)&&(c.number!==undefined||!words.length)){
      // A second number may be another PR or a word of the question, and
      // nothing here can tell which. Named in full, the PR leaves no doubt.
      if(c.number!==undefined)throw new Error(`PR ${c.number} and a second number (${a}): several PRs require stage 1b; if ${a} belongs to the question, name the PR as owner/repo#${c.number}`);
      // Past this a number is no longer exact, and would name another PR.
      if(!Number.isSafeInteger(Number(a)))throw new Error(`${a} is too large to be a PR number`);
      c.repo=null;c.number=Number(a);c.pr=null;
    }
    else words.push(a);
  }
  return {c,words};
}
function parse(args) {
  // First as the arguments have always been read: with a PR named in full,
  // a number is a word of the operator's and nothing about it changes. Only
  // when no PR is named that way does a number get to name one.
  let r=scan(args,false);
  if(!r.c.pr)r=scan(args,true);
  const {c,words}=r;
  if(c.number===undefined)throw new Error('stage 1a needs a PR: N before any other word, owner/repo#N, or a GitHub PR URL');
  if(c.flags.length>1)throw new Error('conflicting explicit mode flags');
  c.repo_dir=fs.realpathSync(c.repo_dir);
  if(!c.pr){
    // Which repository that is, is review-evidence.sh's rule for `--pr N`:
    // the clone's upstream remote, else origin. Both ask scripts/pr-repo.sh.
    const named=`name the PR as owner/repo#${c.number}`;
    const asked=command(['bash',path.join(skill,'scripts/pr-repo.sh'),c.repo_dir],{accept:[0,1]});
    // Exit 1 covers a clone with neither remote, a directory that is no
    // repository, and a git that will not read it. The reason claims no more.
    if(asked.status!==0)throw new Error(`PR ${c.number}: git gave no upstream or origin remote for ${c.repo_dir}; ${named}, or pass --repo-dir with its clone`);
    // The helper cuts any URL to its last two segments. Only what
    // elsewhere.mjs and gh take as a repository goes on from here. The URL is
    // not repeated in the reason: it can hold a password.
    const repo=asked.stdout.replace(/\n$/,'');
    if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))throw new Error(`PR ${c.number}: the upstream or origin remote of ${c.repo_dir} does not end in owner/repo; ${named}`);
    c.repo=repo;c.pr=`${repo}#${c.number}`;
  }
  c.operator=words.join(' ')+(c.ask_file ? `${words.length?'\n':''}${fs.readFileSync(c.ask_file,'utf8')}`:'');
  return c;
}
function destinations(c){
  const hud=process.env.HUD_ROOT || (fs.existsSync(path.join(os.homedir(),'hud'))?path.join(os.homedir(),'hud'):null);
  c.hud=hud?path.resolve(hud):null;
  if(c.project && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(c.project)||c.project==='inbox'))throw new Error('invalid project');
  let project=c.project;
  if(c.hud){
    const projects=path.join(c.hud,'projects'); const names=fs.existsSync(projects)?fs.readdirSync(projects).sort():[];
    const result=command(['gh','pr','view',String(c.number),'-R',c.repo,'--json','files','--jq','.files[].path'],{accept:[0,1,99,null]});
    const files=(result.status===0?result.stdout:'').trim().split('\n').filter(Boolean);
    const matches=names.filter(n=>{const text=read(path.join(projects,n,'CONTEXT.md'));return text&&(text.includes(c.repo)||files.some(f=>text.includes(f)));});
    if(matches.length>1&&!project)throw new Error(`CONTEXT.md tie (${matches.join(', ')}); supply --project`);
    if(matches.length===1)project=matches[0];
    if(!project)project=names.find(n=>n!=='inbox'&&!fs.existsSync(path.join(projects,n,'CONTEXT.md'))&&files.some(f=>f.split('/')[0]===n))??'reviews';
    c.prdir=path.join(projects,project,'prs',`PR-${c.number}`);c.run=path.join(c.prdir,'raw');
    c.context=fs.existsSync(path.join(projects,project,'CONTEXT.md'))?path.join(projects,project,'CONTEXT.md'):'(none)';
  }else{
    c.prdir=path.join(os.tmpdir(),`${c.repo.replace('/','-')}-review`,`PR-${c.number}`);
    c.run=path.join(os.tmpdir(),'review',`${c.repo.replace('/','-')}-${c.number}`);c.context='(none)';
  }
  c.note=path.join(c.prdir,'review.md');
  for(const root of [c.repo_dir,path.resolve(skill,'../..')])if(c.run===root||c.run.startsWith(root+path.sep))throw new Error('review artifacts must be outside the reviewed and agents repositories');
}
export function start(args){
  let c;try{c=parse(args);destinations(c);}catch(e){return stop(e.message);}
  const old=json(path.join(c.run,'state.json'));
  if(old&&!old.engine_config)return stop('pre-engine run: continue under the old procedure');
  if(old?.ended){
    const head=command(['gh','pr','view',String(c.number),'-R',c.repo,'--json','headRefOid','--jq','.headRefOid'],{accept:[0,1,99,null]}).stdout.trim();
    const reused=script('prior-context.mjs',[c.run,'reuse',head],{accept:[0,1]});
    if(reused.status===0){
      handover(c.run,old.engine_config);
      write(path.join(c.run,'work/handover.md'),`No new review ran. ${reused.stdout.trim()}\n\n${read(path.join(c.run,'work/handover.md'))}`);
      return {action:'done',run:c.run,handover_file:'work/handover.md'};
    }
    // Starting over after a run that produced no review has no reviewed
    // sequence yet either; say which run this is rather than call it a re-review.
    return stop(['failed','abandoned'].includes(old.phase)
      ?`the last run here ${old.phase} (${old.failed??old.abandoned}); starting over after it requires stage 1b; use the old procedure`
      :'re-review requires stage 1b; use the old procedure');
  }
  if(!old){
    const head=command(['gh','pr','view',String(c.number),'-R',c.repo,'--json','headRefOid','--jq','.headRefOid'],{accept:[0,1,99,null]}).stdout.trim();
    if(head)script('prior-context.mjs',[c.run,'reuse',head],{accept:[0,1]});
    // A failed optional read-only store lookup is not a gate.
    const elsewhere=script('elsewhere.mjs',[c.pr],{accept:[0,1]});
    let found=[];try{found=JSON.parse(elsewhere.stdout);}catch{}
    if(found.length)return stop(`already reviewed elsewhere: ${JSON.stringify(found)}; use the old procedure with --again`);
  }
  try{state(c.run,'init','--pending','--new',`pr=${c.pr}`,`mode=${old?.mode??c.mode}`);}
  catch(e){
    // state.mjs refuses to start over a run that is open and not yet stale.
    // Its own caller starting again gets the current action: that call is no
    // replay of the pending one once auto-light has changed the mode. Any
    // other caller stands down with state.mjs's reason.
    const live=json(path.join(c.run,'state.json'));
    if(e.status!==1||!live?.engine_config||live.ended)throw e;
    if(live.owner?.session_id&&live.owner.session_id!==process.env.CLAUDE_CODE_SESSION_ID)return stop(e.message.replace(/^state\.mjs: /,'').trim());
    return next(c.run);
  }
  if(!json(path.join(c.run,'state.json'))?.engine_config){
    c.run_id=randomUUID();record(c.run,'engine-start',c);
    fs.rmSync(path.join(c.run,'evidence.exit'),{force:true});
  }
  return next(c.run);
}
export function next(directory){
  const run=path.resolve(directory),s=json(path.join(run,'state.json'));
  if(!s?.engine_config)return stop('pre-engine run: continue under the old procedure');
  const c=s.engine_config;
  if(['failed','abandoned'].includes(s.phase))return {...stop(s.failed??s.abandoned),run,handover_file:'work/handover.md'};
  if(s.owner?.session_id && process.env.CLAUDE_CODE_SESSION_ID!==s.owner.session_id)return stop('run belongs to another session; use start for existing stale takeover');
  // A review names no contract: its entries are held to this skill's own. The
  // recorder obeys a run that names one, so nothing is dispatched under that.
  if(namesContract(run))return stop('work/contract.json names a contract for this run, and a review names none; remove that file, then run next again');
  // A run driven from here takes tickets from before its first dispatch:
  // record.mjs refuses a name once the store exists.
  openStore(run);
  // The planner's cursor is an index into the phases selected below, so a
  // condition may only add or drop phases the cursor has not reached when it
  // is decided. fast is fixed at start. bypass is decided by init (auto-light)
  // and at the latest by settle-close (zero candidates): later phases only.
  const source=json(path.join(skill,'adapter/definition.json')),fast=c.mode==='fast';
  const decided=source.phases.findIndex(p=>p.name==='settle-close');
  if(decided<0||source.phases.some((p,i)=>i<=decided&&[p.when,p.unless].includes('bypass')))throw new Error('definition: bypass may only select phases after settle-close');
  let result;
  for(let count=0;count<100;count++){
    const current=json(path.join(run,'state.json'));
    const bypass=fast||current.mode==='light'||current.outputs?.settle?.rows===0;
    const conditions={fast,bypass};
    const selected=source.phases.filter(p=>(!p.when||conditions[p.when])&&(!p.unless||!conditions[p.unless]));
    const definition={version:1,phases:selected.map(p=>{
      if(p.step)return {name:p.name,kind:'command',argv:[process.execPath,path.join(skill,'adapter/step.mjs'),run,p.step]};
      if(p.join)return {name:p.name,kind:'join',task:p.join};
      const common={name:p.name,budget_s:p.budget_s,retries:p.retries,timeout:p.timeout,...(p.sidecar?{sidecar:true,clock:p.clock}:{})};
      if(p.exec)return {...common,kind:'exec',argv:['bash',path.join(skill,'scripts/review-evidence.sh'),'--pr',c.pr,'--repo-dir',c.repo_dir,'--out',run],files:p.files,owned:p.files};
      const assignments=p.fanout?(json(path.join(run,'work/readers.json'))??[{id:'reader-git'}]):[{id:p.name}];
      return {...common,kind:'task',agents:assignments.map(g=>{
        const files=p.fanout?[`work/decisions/${g.id}.md`]:p.files;
        const owned=p.fanout?[...files,`work/claims/${g.id}.jsonl`]:[...(p.owned??files)];
        // A phase the definition marks `records` is structured: its agents
        // record entries under the contract, as the role named there.
        const structured=Boolean(p.records);
        // A structured agent hands in through its log, and the log is what
        // completes it: not by existing, but once the agent has said it is
        // done under its ticket and the entries pass status (finished).
        const handIn=`work/entries/${g.id}.jsonl`;
        if(structured)owned.push(handIn);
        return {id:g.id,prompt_file:`work/prompts/${g.id}.md`,model:null,effort:null,files:structured?[handIn]:files,owned};
      })};
    })};
    // The planner loads files; a call that only waits leaves this one as it is.
    const file=path.join(run,'work/engine-definition.json'),text=JSON.stringify(definition,null,2)+'\n';
    if(read(file)!==text)write(file,text);
    const d=loadDefinition([file]);const log=events(run);
    const files=[];
    for(const p of d.phases.filter(p=>['task','exec'].includes(p.kind))){
      // Only an emitted phase may complete. A structured agent completes by
      // its own ready step over entries that pass status: leftover markdown
      // is no substitute, and neither is status passing while it still records.
      if(current.engine?.tasks?.[p.name]?.status!=='running')continue;
      for(const j of jobs(p))for(const f of j.files){
        if(f.startsWith('work/entries/')){
          if(finished(run,j.id)){script('render-entries.mjs',[run,'--agent',j.id]);files.push(f);}
        }else if(f==='work/explain.ready'?fs.existsSync(path.join(c.prdir,'explain.md')):fs.existsSync(path.join(run,f)))files.push(f);
      }
    }
    const takeover=log.filter(e=>e.op==='resume').at(-1);
    const proposal=plan(d,{version:1,run_id:c.run_id,now:process.env.REVIEW_NOW??new Date().toISOString(),events:log,files,...(result?{result}:{}),...(takeover?{resume_id:takeover.id}: {})});
    const a={...proposal.action,run};
    if(a.action==='dispatch'){
      const {template,records}=selected.find(p=>p.name===a.phase);
      for(const agent of a.agents){
        const model=JSON.parse(script('stage-models.mjs',[a.phase==='settle'?'settle':a.phase]).stdout);
        agent.model=model.model;agent.effort=model.effort;
        preparePrompt(run,c,agent,template,{phase:a.phase,attempt:a.attempt,records});
      }
    }
    for(const prep of proposal.prepare)for(const f of prep.remove)fs.rmSync(path.join(run,f),{force:true,recursive:true});
    for(const event of proposal.append)record(run,'engine',event.data);
    if(a.action==='command'){
      const r=command(a.argv,{accept:[0,1,5]});
      if(r.status!==0){
        const reason=r.status===5?'the head moved':r.stderr.trim();
        state(run,r.status===5?'abandon':'fail',`reason=${reason}`);
        handover(run,c,reason);return {...stop(reason),run,handover_file:'work/handover.md'};
      }
      result={phase:a.phase,exit_code:r.status};continue;
    }
    if(a.action==='exec')Object.assign(a,{stdout_file:path.join(run,'evidence.log'),stderr_to_stdout:true,completion:{file:path.join(run,'evidence.exit'),content:'process exit code plus newline'}});
    if(a.action==='wait'&&a.files.some(f=>f.startsWith('work/entries/'))){
      const phase=d.phases.find(p=>p.name===a.phase);
      a.argv=[process.execPath,path.join(skill,'adapter/wait.mjs'),run,String(a.max_s),...phase.agents.map(j=>j.id)];
      a.files=phase.agents.flatMap(j=>j.owned.filter(f=>!f.startsWith('work/entries/')));
    }
    if(a.action==='wait')a.files=a.files.map(f=>f==='work/explain.ready'?path.join(c.prdir,'explain.md'):f);
    if(a.action==='stop'){
      const reason=`${a.phase??a.reason.split(':')[0]}-no-output`;
      if(!json(path.join(run,'state.json')).ended)state(run,'fail',`reason=${reason}`);
      handover(run,c,reason);a.reason=reason;
    }
    if(['done','stop'].includes(a.action))a.handover_file='work/handover.md';
    return a;
  }
  throw new Error('mechanical step limit exceeded');
}
