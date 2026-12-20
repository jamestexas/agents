#!/usr/bin/env node
// fake-agent.mjs <agent-id> <cassette-directory> <run-directory>
// An explicit empty files list simulates a dead agent. Unknown IDs are errors.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { load, prepare, publish } from './cassette.mjs';

function main(args) {
  if (args.length !== 3) {
    console.error('usage: fake-agent.mjs <agent-id> <cassette-directory> <run-directory>');
    return 2;
  }
  const [id, directory, run] = args;
  try {
    const doc = load(directory);
    if (!doc.agents || !Object.hasOwn(doc.agents, id)) throw new Error(`unknown agent: ${id}`);
    const written = publish(prepare(directory, run, doc.agents[id].files));
    console.log(JSON.stringify({ agent: id, written }));
    return 0;
  } catch (error) {
    console.error(`fake-agent: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
