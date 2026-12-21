#!/usr/bin/env node
// Bounded foreground wait for structured status. Budgets/retries belong to next.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {script} from './io.mjs';
async function main([run,seconds,...agents]) {
  const max=Number(seconds);
  if(!run||!agents.length||!Number.isFinite(max)||max<0||max>540)throw new Error('usage: wait.mjs <run> <0..540 seconds> <agent> ...');
  const end=Date.now()+max*1000;
  for(;;){
    fs.writeFileSync(path.join(run,'heartbeat'),'');
    if(agents.every(id=>script('record.mjs',['status',run,'--agent',id],{accept:[0,1]}).status===0))return 0;
    if(Date.now()>=end)return 3;
    await new Promise(resolve=>setTimeout(resolve,Math.min(2000,end-Date.now())));
  }
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))main(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(e=>{console.error(e.message);process.exitCode=1;});
