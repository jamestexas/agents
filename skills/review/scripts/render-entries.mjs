#!/usr/bin/env node
// render-entries.mjs <run> --agent <id> — the output files of one agent's
// structured entries, as the run's contract renders them (hand-in.mjs says
// which contract that is), so the scripts that read those files read what
// they always read. Writes only that agent's files, each through a temporary
// sibling and a rename, and prints one JSON line:
// {"agent", "written": [run-relative paths], "removed"?: [paths]}.
// Deterministic: the same entries always render the same bytes. It renders
// what is recorded; whether that is complete is `record.mjs status`'s answer,
// asked first.
//
// Exit 1 when the agent has no role in the run, its inputs are missing or
// the run's contract cannot be loaded; 2 on usage. This is the orchestrator's
// command, not an agent's.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_ID, contractFor } from './hand-in.mjs';

async function main(argv) {
  const [run, ...flags] = argv;
  const ai = flags.indexOf('--agent');
  const agent = ai >= 0 ? flags[ai + 1] : undefined;
  if (!run || run.startsWith('--') || !agent || !AGENT_ID.test(agent)) { console.error('usage: render-entries.mjs <run> --agent <id>'); return 2; }
  try {
    const contract = await contractFor(run);
    const role = contract.roleOf(run, agent);
    if (!role) { console.error(`render-entries: ${agent} has no role in this run`); return 1; }
    const files = contract.render(run, agent, role);
    for (const [rel, text] of files) {
      const out = path.join(run, rel);
      if (text === null) { fs.rmSync(out, { force: true }); continue; }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const tmp = `${out}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, out);
    }
    const written = files.filter(([, text]) => text !== null).map(([rel]) => rel);
    const removed = files.filter(([, text]) => text === null).map(([rel]) => rel);
    console.log(JSON.stringify({ agent, written, ...(removed.length ? { removed } : {}) }));
    return 0;
  } catch (e) {
    console.error(`render-entries: ${e.message}`);
    return 1;
  }
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
