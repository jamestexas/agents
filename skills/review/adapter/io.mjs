import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
export const skill = path.resolve(import.meta.dirname,'..');
export const read = p => fs.existsSync(p) ? fs.readFileSync(p,'utf8') : null;
export const json = p => {const t=read(p); return t===null ? null : JSON.parse(t);};
export function write(p,text) {
  fs.mkdirSync(path.dirname(p),{recursive:true}); const tmp=`${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp,text); fs.renameSync(tmp,p);
}
export const writeJSON=(p,value)=>write(p,JSON.stringify(value,null,2)+'\n');
export function command(argv,{input,accept=[0]}={}) {
  if(process.env.REVIEW_TRACE_FILE)fs.appendFileSync(process.env.REVIEW_TRACE_FILE,JSON.stringify(argv)+'\n');
  const r=spawnSync(argv[0],argv.slice(1),{encoding:'utf8',input,maxBuffer:64*1024*1024});
  if(!accept.includes(r.status)) { const e=new Error(`${path.basename(argv[1]??argv[0])}: ${r.stderr||r.error?.message||r.stdout||`exit ${r.status}`}`);e.status=r.status;throw e; }
  return r;
}
export const script=(name,args,options)=>command([process.execPath,path.join(skill,'scripts',name),...args],options);
export const state=(run,...args)=>script('state.mjs',[run,...args]);
export const events=run=>(read(path.join(run,'events.jsonl'))??'').split('\n').filter(Boolean).map(JSON.parse);
export function record(run,op,value){script('state.mjs',[run,op],{input:JSON.stringify(value)});}
// A structured agent has finished when it said so (ready.mjs) and its entries
// still pass status. Status alone passes mid-stream; the marker alone could be
// stale. Neither rendered markdown nor either half stands in for both.
export const readyFile=(run,agent)=>path.join(run,'work/entries-ready',agent);
export const finished=(run,agent)=>fs.existsSync(readyFile(run,agent))&&script('record.mjs',['status',run,'--agent',agent],{accept:[0,1]}).status===0;
