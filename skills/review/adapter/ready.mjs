#!/usr/bin/env node
// ready.mjs <run> --agent <id> — a structured agent's last act.
// A passing status only says the required entries exist, and an agent reaches
// that while it is still recording. This is the agent saying it has finished,
// as writing its output file once at the end used to: when status passes it
// publishes work/entries-ready/<id>, which next and wait.mjs require together
// with status before the phase may close. A retry removes it with the entries.
// Prints what status prints. Exit 0 ready; 1 work still open; 2 usage.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {script,write,readyFile} from './io.mjs';
function main([run,flag,agent,...rest]){
  if(!run||flag!=='--agent'||!agent||rest.length){console.error('usage: ready.mjs <run> --agent <id>');return 2;}
  // status checks the id and its role first, so nothing is written for anyone else.
  const status=script('record.mjs',['status',run,'--agent',agent],{accept:[0,1,2]});
  process.stdout.write(status.stdout);process.stderr.write(status.stderr);
  if(status.status===0)write(readyFile(run,agent),'ready\n');
  return status.status;
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
