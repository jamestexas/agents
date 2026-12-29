#!/usr/bin/env node
// record.mjs — the agent-facing command for structured entries. An agent
// records each entry through it instead of writing its output file; code
// keeps storage, order and completeness. Which verbs there are, who may
// record them, how an entry is checked and what is still owed come from the
// run's contract (hand-in.mjs says what a contract is and which one a run is
// held to). Nothing here knows what a review is.
//
//   record.mjs <verb> <run> --ticket <ticket>   the entry is one JSON object on stdin
//   record.mjs <verb> <run> --agent <id>        the same, in a run that issues no tickets
//   record.mjs status <run> --ticket <ticket> | --agent <id>
//
// Who is calling: in a run review.mjs drives, the caller is named by the
// ticket in its own prompt (tickets.mjs), never by a name it passes. A ticket
// that is not the newest issued to its agent, whose agent has said it is done,
// or whose phase has closed is refused, and so is a name in place of one. A
// run that issues no tickets (this command driven by hand, or by its own
// tests) takes `--agent`, as before. `status` writes nothing, so it also takes
// a name anywhere (the driver asks that way) and still answers a ticket whose
// agent has said it is done.
//
// A ticket is checked when the call starts, and the entry may be a long time
// arriving. Nothing is held between that check and the write, so in a run that
// issues tickets the call looks again once its line is in the log, and answers
// for where the line landed. A line after the agent's done line is not read,
// and neither is one under a ticket that was replaced meanwhile: that call is
// rejected, though its line stays in the log, where nothing reads it. A call
// that prints `recorded` or `withdrew` wrote a line that is part of what its
// attempt hands in.
//
// A call checks the entry against the run as the contract says, appends one
// line to work/entries/<id>.jsonl, and prints `recorded <verb> <key>` and what
// is still open (one `open: ...` line for each thing owed, or `open: nothing`).
// A call rejected for its entry records nothing: each reason goes to stderr as
// `rejected: ...`, the open work to stdout, exit 1. `withdraw` takes
// {"verb", "key"} and removes an entry from the render; a newer entry for the
// same key replaces the older. History is never rewritten.
//
// `status` prints `complete` and exits 0 when the agent's required entries are
// all there; otherwise it prints each `open:` line and exits 1. It says the
// entries are complete, not that the agent has stopped recording, so a phase
// closes on the agent's own last step (adapter/ready.mjs) over a passing
// status. Together those stand in for an output file existing.
//
// Isolation: a call is scoped to one agent. It reads the run's shared inputs
// and that agent's own entries, and prints nothing from another agent's. A
// refused ticket is told why and nothing else. Exit 2 on usage (unknown verb,
// bad agent id, missing argument, both or neither of --ticket and --agent).
// Exit 1, with nothing recorded, when the run's contract cannot be loaded.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_ID, allVerbs, contractFor, describeKey, entriesPath, validateWithdrawal } from './hand-in.mjs';
import { handInOne, resolve, takesTickets, unread } from './tickets.mjs';

const USAGE = [
  'usage: record.mjs <verb> <run> --ticket <ticket>   (entry as JSON on stdin)',
  '       record.mjs <verb> <run> --agent <id>        (a run that issues no tickets)',
  '       record.mjs status <run> --ticket <ticket> | --agent <id>',
].join('\n');

const say = (open) => (open.length ? open.map((o) => `open: ${o}`).join('\n') : 'open: nothing; status will pass');

async function main(argv) {
  const [verb, run, ...flags] = argv;
  const flag = (name) => { const i = flags.indexOf(name); return i >= 0 ? flags[i + 1] : undefined; };
  let agent = flag('--agent');
  const ticket = flag('--ticket');
  if (!verb || !run || run.startsWith('--') || (agent === undefined) === (ticket === undefined)) { console.error(USAGE); return 2; }
  let contract;
  try { contract = await contractFor(run); } catch (e) { console.error(`record: ${e.message}`); return 1; }
  const verbs = allVerbs(contract);
  if (verb !== 'status' && !verbs.has(verb)) { console.error(`record: unknown verb ${verb}; verbs are ${[...verbs].join(', ')}, status`); console.error(USAGE); return 2; }
  if (agent !== undefined && !AGENT_ID.test(agent)) { console.error(`record: agent id ${JSON.stringify(agent)} is not a name (lowercase letters, digits, single hyphens)`); return 2; }
  if (!fs.existsSync(run)) { console.error(`record: run ${run} does not exist`); return 2; }

  try {
    // Who holds the ticket, in a run that issues them.
    let holder;
    if (ticket !== undefined) {
      const t = resolve(run, ticket);
      if (t.refused && !(verb === 'status' && t.why === 'done')) { console.error(`rejected: ${t.refused}`); return 1; }
      holder = t.holder;
      agent = holder.agent;
    } else if (verb !== 'status' && takesTickets(run)) {
      console.error('rejected: this run takes a ticket, not an agent name; run the record command from your prompt exactly as it is written there');
      return 1;
    }
    const role = contract.roleOf(run, agent);
    if (!role) { console.error(`rejected: ${agent} has no role in this run${contract.ROLES ? ` (${contract.ROLES})` : ''}`); return 1; }

    if (verb === 'status') {
      const open = contract.openWork(run, agent, role);
      console.log(open.length ? say(open) : 'complete');
      return open.length ? 1 : 0;
    }

    const owes = () => contract.openWork(run, agent, role);
    const allowed = [...contract.VERBS[role], 'withdraw'];
    let entry;
    try { entry = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { return reject(owes, [`entry is not JSON: ${e.message}`]); }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return reject(owes, ['entry must be a JSON object']);
    if (!allowed.includes(verb)) return reject(owes, [`${agent} (${role}) records ${allowed.join(', ')}; not ${verb}`]);

    // Every role can withdraw, so that check is the recorder's; the rest are the contract's.
    const v = verb === 'withdraw' ? validateWithdrawal(contract, run, agent, role, entry) : contract.validate(run, agent, role, verb, entry);
    if (v.errors) return reject(owes, v.errors);
    const stored = { verb, key: v.key, entry };
    if (holder) {
      // The ticket was good when this call was checked, and the entry may have
      // been a long time arriving. Nothing is held between that check and this
      // write, so look again now that the line is in the log, and answer for
      // where it landed: never "recorded" for a line that is not read.
      const late = unread(run, ticket, handInOne(run, holder, stored));
      if (late) { console.error(`rejected: ${late}`); return 1; }
    } else {
      const file = entriesPath(run, agent);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(stored)}\n`);
    }
    const what = verb === 'withdraw' ? `withdrew ${entry.verb} ${describeKey(contract, entry.verb, entry.key)}` : `recorded ${verb} ${describeKey(contract, verb, v.key)}`;
    console.log(what.trimEnd());
    console.log(say(owes()));
    return 0;
  } catch (e) {
    console.error(`record: ${e.message}`);
    return 1;
  }
}

function reject(owes, errors) {
  for (const e of errors) console.error(`rejected: ${e}`);
  try { console.log(say(owes())); } catch { /* the reason is already printed */ }
  return 1;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
