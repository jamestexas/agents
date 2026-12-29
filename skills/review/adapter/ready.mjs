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
// nothing, and neither does a file nobody's done call wrote. The done line
// closes the agent's log: what was handed in before it is what is read, and
// the ticket is spent, so record.mjs refuses it. Running this again then
// changes nothing and gives the same answer. A replaced ticket, or one whose
// phase has closed, is refused.
//
// Prints what status prints, asked of the log as it closed: "complete" here
// means the phase will take these entries. A call that slipped in beside this
// one is either in the closed log or not read at all, and if it left the
// closed log failing status this says so: the attempt cannot finish.
// Exit 0 done; 1 work still open or the ticket refused; 2 usage.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {script} from './io.mjs';
import {resolve,sayDone} from '../scripts/tickets.mjs';
function main([run,flag,ticket,...rest]){
  if(!run||flag!=='--ticket'||!ticket||rest.length){console.error('usage: ready.mjs <run> --ticket <ticket>');return 2;}
  const t=resolve(run,ticket);
  if(t.refused&&t.why!=='done'){console.error(`rejected: ${t.refused}`);return 1;}
  const ask=()=>script('record.mjs',['status',run,'--ticket',ticket],{accept:[0,1,2]});
  const say=r=>{process.stdout.write(r.stdout);process.stderr.write(r.stderr);return r.status;};
  // Open work is the agent's to finish, and closes nothing.
  if(t.why!=='done'){const open=ask();if(open.status!==0)return say(open);sayDone(run,t.holder);}
  // The answer is for the log as it closed, whoever closed it and whenever.
  const closed=ask();
  if(closed.status!==0&&/^open: /m.test(closed.stdout))closed.stderr+=`rejected: ${t.holder.agent} said it is done over entries that do not pass, and nothing more is accepted from it. This attempt cannot finish and will be replaced. Stop here\n`;
  return say(closed);
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
