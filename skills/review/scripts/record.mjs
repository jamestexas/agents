#!/usr/bin/env node
// record.mjs — the agent-facing command for structured entries. An agent
// records each entry through it instead of writing its output file; code
// keeps storage, order and completeness (entries.mjs has the contract).
//
//   record.mjs <verb> <run> --agent <id>     the entry is one JSON object on stdin
//   record.mjs status <run> --agent <id>
//
// A call validates the entry against the run (the agent's assigned rows, the
// questions manifest, evidence paths, the merged candidates), appends one line
// to work/entries/<id>.jsonl, and prints `recorded <verb> <key>` and what is
// still open (`open: rows 3 and 5 still need a decision`, or `open: nothing`).
// A rejected call records nothing: each reason goes to stderr as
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
// Isolation: a call is scoped to one agent id. It reads the run's shared
// inputs and that agent's own entries, and prints nothing from another
// agent's. Exit 2 on usage (unknown verb, bad agent id, missing argument).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_ID, ALL_VERBS, VERBS, describeKey, entriesPath, openWork, roleOf, validate } from './entries.mjs';

const USAGE = 'usage: record.mjs <verb|status> <run> --agent <id>   (entry as JSON on stdin)';

const say = (open) => (open.length ? open.map((o) => `open: ${o}`).join('\n') : 'open: nothing; status will pass');

function main(argv) {
  const [verb, run, ...flags] = argv;
  const ai = flags.indexOf('--agent');
  const agent = ai >= 0 ? flags[ai + 1] : undefined;
  if (!verb || !run || run.startsWith('--') || agent === undefined) { console.error(USAGE); return 2; }
  if (verb !== 'status' && !ALL_VERBS.has(verb)) { console.error(`record: unknown verb ${verb}; verbs are ${[...ALL_VERBS].join(', ')}, status`); console.error(USAGE); return 2; }
  if (!AGENT_ID.test(agent)) { console.error(`record: agent id ${JSON.stringify(agent)} is not a name (lowercase letters, digits, single hyphens)`); return 2; }
  if (!fs.existsSync(run)) { console.error(`record: run ${run} does not exist`); return 2; }

  try {
    const role = roleOf(run, agent);
    if (!role) { console.error(`rejected: ${agent} has no role in this run (questions, refute, triage, or a reader in work/assignments.json)`); return 1; }

    if (verb === 'status') {
      const open = openWork(run, agent, role);
      console.log(open.length ? say(open) : 'complete');
      return open.length ? 1 : 0;
    }

    const allowed = [...VERBS[role], 'withdraw'];
    let entry;
    try { entry = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { return reject(run, agent, role, [`entry is not JSON: ${e.message}`]); }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return reject(run, agent, role, ['entry must be a JSON object']);
    if (!allowed.includes(verb)) return reject(run, agent, role, [`${agent} (${role}) records ${allowed.join(', ')}; not ${verb}`]);

    const v = validate(run, agent, role, verb, entry);
    if (v.errors) return reject(run, agent, role, v.errors);
    const file = entriesPath(run, agent);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ verb, key: v.key, entry })}\n`);
    const what = verb === 'withdraw' ? `withdrew ${entry.verb} ${describeKey(entry.verb, entry.key)}` : `recorded ${verb} ${describeKey(verb, v.key)}`;
    console.log(what.trimEnd());
    console.log(say(openWork(run, agent, role)));
    return 0;
  } catch (e) {
    console.error(`record: ${e.message}`);
    return 1;
  }
}

function reject(run, agent, role, errors) {
  for (const e of errors) console.error(`rejected: ${e}`);
  try { console.log(say(openWork(run, agent, role))); } catch { /* the reason is already printed */ }
  return 1;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
