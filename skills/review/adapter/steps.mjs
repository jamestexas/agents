import fs from 'node:fs';
import path from 'node:path';
import {splitCells} from '../scripts/cells.mjs';
import {skill,read,json,write,writeJSON,command,script,state} from './io.mjs';
import {issue} from '../scripts/tickets.mjs';
export function readers(run){
  const rows=(read(path.join(run,'work/ledger.phase2.bak'))??read(path.join(run,'work/ledger.md'))??'').split('\n').filter(l=>/^\|\s*\d+\s*\|/.test(l));
  const groups=['git','probes','pr'].map(type=>({id:`reader-${type}`,type,rows:[]}));
  const cap=Math.max(1,Math.ceil(rows.length/Math.min(3,rows.length)));
  for(const row of rows){
    const cell=splitCells(row)[2];const types=[...cell.matchAll(/\b(git|probes|pr)\//g)].map(m=>m[1]);
    if(!types.length)types.push('git');
    let choices=groups.filter(g=>types.includes(g.type)&&g.rows.length<cap);
    if(!choices.length)choices=groups.filter(g=>g.rows.length<cap);
    choices.sort((a,b)=>a.rows.length-b.rows.length||groups.indexOf(a)-groups.indexOf(b));choices[0].rows.push(row);
  }
  return groups.filter(g=>g.rows.length);
}
export function preparePrompt(run,c,agent,template,{phase,attempt}){
  const s=json(path.join(run,'state.json'));const meta=json(path.join(run,'work/engine-meta.json'))??{};
  const manifest=json(path.join(run,'work/questions-manifest.json'));
  const bindings={EVIDENCE:path.join(run,'evidence'),WORK:path.join(run,'work'),RUN:run,
    AUTHORSHIP:meta.authorship??'peer',CONTEXT:c.context,POLICY:c.hud&&fs.existsSync(path.join(c.hud,'review-policy.md'))?path.join(c.hud,'review-policy.md'):'(none)',
    OUT:path.join(c.prdir,'explain.md'),MODE:s.mode,MAX_QUESTIONS:manifest?.budget,THREADS:'(none)',
    OPERATOR:read(path.join(run,'operator.md'))??'(none)',MANIFEST:JSON.stringify(manifest,null,2),
    CANDIDATES:read(path.join(run,'work/candidates.md'))??'',READER:agent.id,
    ROWS:(json(path.join(run,'work/readers.json'))??[]).find(g=>g.id===agent.id)?.rows.join('\n')??''};
  let text=read(path.join(skill,'prompts',`${template}.md`));
  text=text.replace(/\{\{([A-Z_]+)\}\}/g,(_,key)=>{if(bindings[key]===undefined)throw new Error(`unbound ${key}`);return String(bindings[key]);});
  if(['questions','reader','refute','triage'].includes(template)){
    const schemas={
      questions:'ledger-row: row (key), question, sources (manifest source_id list), settled_by. Do not put source marks in question text.',
      reader:'decide: row (key), decision, candidate (optional; omit for clean rows). claim: id (key; '+agent.id+'-<n>), class, kind (behavior|text|history), text, source, row, unobservable/unavailable (optional). Claims and decisions use only assigned rows.',
      refute:'refute: finding (candidate number or title; key is candidate number), verdict, why. claim: id (key; refute-<n>), class, kind (behavior|text|history), text, source, row, unobservable/unavailable (optional).',
      triage:'disposition: candidate (number/key), disposition, reason. finding: title (key), tag, file_line, blast, rows, claims, could_block (Questions only), dimension, audience (optional reviewer), raised_in, not_raised_in. dimension: dimension (key), result, evidence. shape: shape (key is shape).'
    };
    // One ticket for this agent's attempt. Its commands carry it in place of
    // the agent's name, and issuing it here replaces the attempt before.
    const ticket=issue(run,{agent:agent.id,phase,attempt});
    const values={AGENT:agent.id,RUN:run,SCHEMA:schemas[template],PHASE_PROMPT:text,
      RECORD_ARGV:JSON.stringify([process.execPath,path.join(skill,'scripts/record.mjs'),'VERB',run,'--ticket',ticket]),
      READY_ARGV:JSON.stringify([process.execPath,path.join(skill,'adapter/ready.mjs'),run,'--ticket',ticket])};
    text=read(path.join(skill,'adapter/prompts/entries.md')).replace(/\{\{([A-Z_]+)\}\}/g,(_,k)=>{if(values[k]===undefined)throw new Error(`unbound ${k}`);return values[k];});
  }
  write(path.join(run,agent.prompt_file),text);
}
export function step(run,c,name){
  const w=f=>path.join(run,'work',f);const s=json(path.join(run,'state.json'));
  switch(name){
    case 'evidence-ready': {
      if(read(path.join(run,'evidence.exit'))?.trim()!=='0')throw new Error('evidence failed; see evidence.log');
      if(!json(path.join(run,'evidence/manifest.json')))throw new Error('missing evidence manifest');
      write(path.join(run,'operator.md'),c.operator||'(none)\n');
      const viewer=command(['gh','api','user','--jq','.login'],{accept:[0,1,99,null]}).stdout.trim();
      const author=json(path.join(run,'evidence/pr/context.json'))?.pr?.author;
      writeJSON(w('engine-meta.json'),{viewer,authorship:viewer&&author===viewer?'own':'peer'});break;
    }
    case 'init': {
      const resolved=JSON.parse(script('mode.mjs',[run,...c.flags]).stdout);
      state(run,'init',`mode=${resolved.mode}`,`flags=${c.flags.join(',')}`,`viewer=${json(w('engine-meta.json')).viewer}`);break;
    }
    case 'questions-open':state(run,'phase','questions');script('questions-manifest.mjs',[run]);break;
    case 'questions-close': {
      const rows=(read(w('ledger.md'))??'').split('\n').filter(l=>/^\|\s*\d+\s*\|/.test(l)).map(splitCells);
      if(!rows.length||rows.some(r=>!r[2]?.trim()||r[3]?.trim()))throw new Error('questions ledger must have settlers and empty decisions');
      state(run,'output','questions');break;
    }
    case 'settle-open': {
      state(run,'phase','settle');const groups=readers(run);writeJSON(w('readers.json'),groups);
      writeJSON(w('assignments.json'),{version:1,readers:Object.fromEntries(groups.map(g=>[g.id,g.rows.map(row=>Number(splitCells(row)[0]))]))});break;
    }
    case 'settle-close': {
      for(const g of json(w('readers.json')))script('render-entries.mjs',[run,'--agent',g.id]);
      // The merge counts the rows two readers answered; that count is the
      // conflict signal, not the word appearing in a question. A report
      // without the count stops too, rather than pass conflicts on unseen.
      const conflicts=script('merge-decisions.mjs',[run]).stdout.match(/\b(\d+) conflict\(s\)/)?.[1];
      if(conflicts!=='0')throw new Error('conflict resolution is not yet supported; Q05 needs its separate regression/fix');
      state(run,'output','settle');break;
    }
    case 'early':script('early-signal.mjs',[run]);break;
    case 'passthrough':script('passthrough.mjs',[run,s.mode==='default'?'zero':s.mode]);break;
    case 'refute-open':case 'triage-open':case 'teach-open':state(run,'phase',name.split('-')[0]);break;
    case 'refute-close':script('merge-decisions.mjs',[run]);state(run,'output','refute');break;
    case 'triage-close':state(run,'output','triage');script('postable.mjs',[run]);break;
    case 'teach-close':state(run,'output','teach');break;
    case 'render': {
      script('render.mjs',[run,'--title',`PR ${s.pr} — ${s.title??''}`,'--out',c.note]);
      const check=script('check.mjs',[run],{accept:[0,1]});write(w('check.txt'),check.stdout);writeJSON(w('engine-check.json'),{exit:check.status});break;
    }
    case 'finish':state(run,'finish',`note=${c.note}`);break;
    case 'focus': {
      if(fs.existsSync(path.join(c.prdir,'explain.md'))){
        const r=script('focus-map.mjs',[c.prdir,'--run',run],{accept:[0,1]});write(w('focus-status.txt'),r.status===0?'ok\n':r.stderr);
      }else{
        command(['bash',path.join(skill,'scripts/review-evidence.sh'),'--cleanup',run],{accept:[0,1,null]});
        write(w('focus-status.txt'),'No focus map: explain wrote no output.\n');
      }break;
    }
    case 'handover':handover(run,c);break;
    default:throw new Error(`unknown mechanical step ${name}`);
  }
}
export function handover(run,c,reason){
  const s=json(path.join(run,'state.json'));const work=f=>read(path.join(run,'work',f))??'';
  const classified=json(path.join(run,'work/postable.json'));
  const findings=json(path.join(run,'work/findings.json'))??[];
  const focus=read(path.join(c.prdir,'focus.md'))??'';
  const lines=[reason?`Stopped: ${reason}`:`${s.verdict??'No verdict'} — ${c.pr}`,work('summary.md').split('\n').find(l=>l.startsWith('**Verdict**'))??'',
    focus.match(/## Look here first\n([\s\S]*?)(?=\n## |$)/)?.[1]?.trim()??work('focus-status.txt').trim(),
    ...findings.map(f=>`- [${f.tag}] ${f.title} — ${f.file_line}`)];
  for(const [key,title] of [['reviewer','For you only'],['already_raised','Already raised']])if(classified?.[key]?.length)lines.push(title,...classified[key].map(f=>`- ${f.title??f.finding?.title} ${f.raised_in??''}`));
  const operator=(read(path.join(run,'work/ledger.md'))??'').split('\n').filter(l=>/^\|\s*\d+\s*\|/.test(l)&&l.includes('(operator)'));
  if(operator.length)lines.push('Operator questions',...operator);
  lines.push(work('check.txt').trim());
  for(const probe of json(path.join(run,'evidence/manifest.json'))?.probes??[])if(probe.status==='UNAVAILABLE')lines.push(`UNAVAILABLE: ${probe.name}`);
  lines.push(`Review: ${c.note}`,`Explain: ${path.join(c.prdir,'explain.md')}`,`Focus: ${path.join(c.prdir,'focus.md')}`,`Destination: ${c.hud?'HUD project':'temporary scratch; not retained'}`);
  write(path.join(run,'work/handover.md'),lines.filter(Boolean).join('\n\n')+'\n');
  if(c.hud&&!reason){
    const p=path.join(c.hud,'log.md');const text=read(p)??'';const line=`- Review ${c.pr}: ${s.verdict} (${c.note}) <!-- ${c.run_id} -->`;
    if(!text.includes(`<!-- ${c.run_id} -->`))write(p,text+(text&&!text.endsWith('\n')?'\n':'')+line+'\n');
  }
}
