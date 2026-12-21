#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {json} from './io.mjs';
import {step} from './steps.mjs';
function main([run,name]){
  try{if(!run||!name)throw new Error('usage: step.mjs <run> <step>');step(run,json(path.join(run,'state.json')).engine_config,name);return 0;}
  catch(e){console.error(e.message);return e.status===5?5:1;}
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
