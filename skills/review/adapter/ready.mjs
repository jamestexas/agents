#!/usr/bin/env node
// ready.mjs <run> --ticket <ticket> — a structured agent's last act.
// A passing status only says the required entries exist, and an agent reaches
// that while it is still recording. This is the agent saying it has finished,
// as writing its output file once at the end used to: when status passes it
// adds the done line to the agent's own hand-in log, which next and wait.mjs
// require together with status before the phase may close.
//
// The caller is named by the ticket in its prompt (scripts/tickets.mjs), and
// the done line carries that ticket, so a replaced attempt's done line closes
// nothing, and neither does a file nobody's done call wrote. Once this exits 0
// the ticket is spent, and record.mjs refuses it. Running this again then
// changes nothing and gives the same answer. A replaced ticket, or one whose
// phase has closed, is refused. Prints what status prints. Exit 0 done; 1 work
// still open or the ticket refused; 2 usage.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {script} from './io.mjs';
import {resolve,sayDone} from '../scripts/tickets.mjs';
function main([run,flag,ticket,...rest]){
  if(!run||flag!=='--ticket'||!ticket||rest.length){console.error('usage: ready.mjs <run> --ticket <ticket>');return 2;}
  const t=resolve(run,ticket);
  if(t.refused&&t.why!=='done'){console.error(`rejected: ${t.refused}`);return 1;}
  const status=script('record.mjs',['status',run,'--agent',t.holder.agent],{accept:[0,1,2]});
  process.stdout.write(status.stdout);process.stderr.write(status.stderr);
  if(status.status===0)sayDone(run,t.holder);
  return status.status;
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
